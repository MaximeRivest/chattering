'use strict';
// Project Dev Secrets Vault — per-project encrypted (AES-256-GCM), 0600 Hub
// store for standardized cloud project environments (design/121).
//
// Security invariants:
//   - Values are write-only over the HTTP API: list/set/remove return ONLY
//     secret names, masked placeholders, and metadata — NEVER plaintext.
//   - Every secret is encrypted at rest with a fresh 96-bit IV and AAD bound
//     to `(projectId, secretName)` so ciphertext cannot be transplanted across
//     projects or keys.
//   - Master key lives in `DATA_DIR/project-envs/vault.key` (0600) or via
//     `CHATTERING_ENV_VAULT_KEY` (64 hex chars for KMS/systemd credentials).
//   - Secret names are strictly validated to forbid overriding PATH, LD_PRELOAD,
//     NODE_OPTIONS, or CHATTERING_* control-plane credentials.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { validateSecretName, maskSecretValue } = require('./project-env.js');

const VAULT_VERSION = 1;
const MAX_SECRET_VALUE_BYTES = 64 * 1024;
const MAX_SECRETS_PER_PROJECT = 128;

function normalizeProjectKey(projectId) {
  const s = String(projectId || '').trim();
  if (!s || s.includes('\0') || s.length > 200) {
    throw Object.assign(new Error('Valid projectId is required for project secrets.'), { status: 400 });
  }
  return s;
}

function parseHexKey(hex) {
  const clean = String(hex || '').trim();
  if (!/^[0-9a-f]{64}$/i.test(clean)) return null;
  return Buffer.from(clean, 'hex');
}

function createProjectEnvVault({ dataDir, masterKeyHex = null } = {}) {
  if (!dataDir) {
    throw new Error('createProjectEnvVault requires dataDir.');
  }
  const vaultDir = path.join(path.resolve(dataDir), 'project-envs');
  const keyFile = path.join(vaultDir, 'vault.key');
  const storeFile = path.join(vaultDir, 'secrets.enc.json');
  let cachedKey = null;

  // hub-own: create private hub directory for encrypted project dev secrets vault
  function ensureVaultDir() {
    fs.mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(vaultDir, 0o700); } catch {}
  }

  // hub-own: load or generate the hub's 0600 AES-256 master key for the project secrets vault
  function loadMasterKey() {
    if (cachedKey) return cachedKey;
    const fromArg = parseHexKey(masterKeyHex || process.env.CHATTERING_ENV_VAULT_KEY || '');
    if (fromArg) {
      cachedKey = fromArg;
      return cachedKey;
    }
    ensureVaultDir();
    try {
      const existing = parseHexKey(fs.readFileSync(keyFile, 'utf8'));
      if (existing) {
        cachedKey = existing;
        return cachedKey;
      }
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    const generated = crypto.randomBytes(32);
    try {
      fs.writeFileSync(keyFile, generated.toString('hex') + '\n', { mode: 0o600, flag: 'wx' });
      cachedKey = generated;
      return cachedKey;
    } catch (e) {
      if (e.code === 'EEXIST') {
        const existing = parseHexKey(fs.readFileSync(keyFile, 'utf8'));
        if (existing) {
          cachedKey = existing;
          return cachedKey;
        }
      }
      throw e;
    }
  }

  // hub-own: read hub-owned encrypted project secrets store from DATA_DIR
  function readStore() {
    try {
      const raw = fs.readFileSync(storeFile, 'utf8');
      const parsed = raw.trim() ? JSON.parse(raw) : null;
      if (parsed && typeof parsed === 'object' && parsed.projects && typeof parsed.projects === 'object') {
        return parsed;
      }
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    return { version: VAULT_VERSION, projects: {} };
  }

  // hub-own: atomically write hub-owned encrypted project secrets store with 0600 permissions
  function writeStore(store) {
    ensureVaultDir();
    const payload = JSON.stringify({
      version: VAULT_VERSION,
      updatedAt: new Date().toISOString(),
      projects: store.projects || {},
    }, null, 2) + '\n';
    const tmp = `${storeFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, payload, { mode: 0o600 });
    fs.renameSync(tmp, storeFile);
    try { fs.chmodSync(storeFile, 0o600); } catch {}
  }

  function aadFor(projectId, name) {
    return Buffer.from(`chattering-project-env-secret:v1:${projectId}:${name}`, 'utf8');
  }

  function encryptSecret(projectId, name, plaintext) {
    const key = loadMasterKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(aadFor(projectId, name));
    const ct = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      alg: 'aes-256-gcm',
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ct: ct.toString('base64'),
    };
  }

  function decryptSecret(projectId, name, record) {
    if (!record || record.alg !== 'aes-256-gcm' || !record.iv || !record.tag || !record.ct) {
      throw new Error(`Corrupt vault record for ${projectId}:${name}.`);
    }
    const key = loadMasterKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(record.iv, 'base64'));
    decipher.setAAD(aadFor(projectId, name));
    decipher.setAuthTag(Buffer.from(record.tag, 'base64'));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(record.ct, 'base64')),
      decipher.final(),
    ]);
    return plain.toString('utf8');
  }

  function toPublicMetadata(name, entry) {
    return {
      name,
      hasValue: true,
      masked: entry.masked || '••••••••',
      updatedAt: entry.updatedAt || null,
      updatedBy: entry.updatedBy || null,
    };
  }

  function list(projectId) {
    const pid = normalizeProjectKey(projectId);
    const store = readStore();
    const proj = store.projects[pid] || {};
    return Object.keys(proj)
      .sort()
      .map(name => toPublicMetadata(name, proj[name]));
  }

  function set(projectId, rawName, rawValue, { updatedBy = null } = {}) {
    const pid = normalizeProjectKey(projectId);
    const nameCheck = validateSecretName(rawName);
    if (!nameCheck.ok) {
      throw Object.assign(new Error(nameCheck.error), { status: 400, code: 'INVALID_SECRET_NAME' });
    }
    if (typeof rawValue !== 'string' || !rawValue.length) {
      throw Object.assign(new Error('Secret value must be a non-empty string.'), { status: 400, code: 'INVALID_SECRET_VALUE' });
    }
    if (rawValue.includes('\0') || rawValue.includes('\n') || rawValue.includes('\r')) {
      throw Object.assign(new Error('Secret value cannot contain NUL or newline characters.'), { status: 400, code: 'INVALID_SECRET_VALUE' });
    }
    if (Buffer.byteLength(rawValue, 'utf8') > MAX_SECRET_VALUE_BYTES) {
      throw Object.assign(new Error(`Secret value exceeds maximum length (${MAX_SECRET_VALUE_BYTES} bytes).`), { status: 400, code: 'SECRET_TOO_LARGE' });
    }

    const store = readStore();
    const proj = store.projects[pid] && typeof store.projects[pid] === 'object' ? { ...store.projects[pid] } : {};
    if (!proj[nameCheck.name] && Object.keys(proj).length >= MAX_SECRETS_PER_PROJECT) {
      throw Object.assign(new Error(`Project secret limit reached (${MAX_SECRETS_PER_PROJECT}).`), { status: 400 });
    }

    const enc = encryptSecret(pid, nameCheck.name, rawValue);
    const now = new Date().toISOString();
    proj[nameCheck.name] = {
      ...enc,
      masked: maskSecretValue(rawValue),
      updatedAt: now,
      updatedBy: updatedBy ? String(updatedBy) : null,
    };
    store.projects[pid] = proj;
    writeStore(store);
    return toPublicMetadata(nameCheck.name, proj[nameCheck.name]);
  }

  function setMany(projectId, entries, opts = {}) {
    const listEntries = Array.isArray(entries)
      ? entries
      : (entries && typeof entries === 'object' ? Object.entries(entries).map(([name, value]) => ({ name, value })) : []);
    const results = [];
    for (const item of listEntries) {
      if (!item) continue;
      results.push(set(projectId, item.name, item.value, opts));
    }
    return results;
  }

  function remove(projectId, rawName) {
    const pid = normalizeProjectKey(projectId);
    const nameCheck = validateSecretName(rawName);
    if (!nameCheck.ok) {
      throw Object.assign(new Error(nameCheck.error), { status: 400, code: 'INVALID_SECRET_NAME' });
    }
    const store = readStore();
    const proj = store.projects[pid];
    if (!proj || !Object.prototype.hasOwnProperty.call(proj, nameCheck.name)) {
      return { removed: false, name: nameCheck.name };
    }
    delete proj[nameCheck.name];
    if (!Object.keys(proj).length) delete store.projects[pid];
    writeStore(store);
    return { removed: true, name: nameCheck.name };
  }

  function statusForRequired(projectId, requiredSecrets = []) {
    const configured = list(projectId);
    const byName = new Map(configured.map(c => [c.name, c]));
    const required = (Array.isArray(requiredSecrets) ? requiredSecrets : []).map(name => ({
      name,
      configured: byName.has(name),
      masked: byName.has(name) ? byName.get(name).masked : null,
      updatedAt: byName.has(name) ? byName.get(name).updatedAt : null,
    }));
    const missing = required.filter(r => !r.configured).map(r => r.name);
    return { configured, required, missing };
  }

  // Internal server-only secret resolution for runtime injection at workspace start/exec.
  // NEVER return the result of this function from any HTTP route!
  function resolveForRuntime(projectId, requiredSecrets = []) {
    const pid = normalizeProjectKey(projectId);
    const store = readStore();
    const proj = store.projects[pid] || {};
    const secrets = {};
    for (const name of Object.keys(proj).sort()) {
      const check = validateSecretName(name);
      if (!check.ok) continue;
      secrets[name] = decryptSecret(pid, name, proj[name]);
    }
    const missingRequired = (Array.isArray(requiredSecrets) ? requiredSecrets : [])
      .filter(name => !Object.prototype.hasOwnProperty.call(secrets, name));
    return { secrets, missingRequired };
  }

  return {
    vaultDir,
    keyFile,
    storeFile,
    list,
    set,
    setMany,
    remove,
    statusForRequired,
    resolveForRuntime,
  };
}

module.exports = {
  createProjectEnvVault,
};
