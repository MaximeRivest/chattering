'use strict';
// ai-gateway-vault.js — Hub-owned 0600 AES-256-GCM vault for Company AI Gateway
// provider keys and Per-Person Tool Credentials (design/125).
//
// Security invariants:
//   - Master key lives in `DATA_DIR/ai-gateway/vault.key` (0600) or via
//     `CHATTERING_AI_GATEWAY_KEY` (64 hex chars for KMS / systemd LoadCredential).
//   - Every secret is encrypted with AES-256-GCM, a fresh 96-bit IV, and strict
//     AAD binding:
//       * Company providers: `chattering-ai-gateway:v1:company:<providerId>`
//       * Per-person tools:  `chattering-ai-gateway:v1:person:<userId>:<toolKind>:<credId>`
//     Ciphertext transplanted across providers, across users, or across tool kinds
//     fails GCM authentication unconditionally.
//   - Strictly write-only HTTP surface: public methods return ONLY masked metadata
//     (`{ id, kind, label, configured, hint, keyVersion, updatedAt }`), NEVER plaintext.
//   - Ironclad personal tool privacy: no admin/cross-user decryption API exists.
//     Runtime env injection resolves ONLY the run owner's own credentials.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const {
  maskSecret,
  validateToolCredentialInput,
  buildToolEnvFromCredentials,
} = require('./ai-gateway.js');

const VAULT_VERSION = 1;
const MAX_SECRET_BYTES = 16 * 1024;
const MAX_TOOL_CREDS_PER_PERSON = 64;
const PROVIDER_ID_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/;
const USER_ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const CRED_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

function parseHexKey(hex) {
  const clean = String(hex || '').trim();
  if (!clean) return null;
  if (!/^[0-9a-f]{64}$/i.test(clean)) {
    throw Object.assign(
      new Error('CHATTERING_AI_GATEWAY_KEY must be exactly 64 hexadecimal characters (32 bytes).'),
      { status: 500, code: 'INVALID_VAULT_KEY' }
    );
  }
  return Buffer.from(clean, 'hex');
}

function normalizeProviderId(providerId) {
  const id = String(providerId || '').trim().toLowerCase();
  if (!PROVIDER_ID_RE.test(id)) {
    throw Object.assign(new Error('Invalid providerId for AI gateway vault.'), { status: 400, code: 'INVALID_PROVIDER_ID' });
  }
  return id;
}

function normalizeUserId(userId) {
  const uid = String(userId || '').trim();
  if (!USER_ID_RE.test(uid)) {
    throw Object.assign(new Error('Valid userId is required for personal tool credentials.'), { status: 400, code: 'INVALID_USER_ID' });
  }
  return uid;
}

function normalizeCredId(credId) {
  const id = String(credId || '').trim();
  if (!CRED_ID_RE.test(id)) {
    throw Object.assign(new Error('Invalid credential id.'), { status: 400, code: 'INVALID_CRED_ID' });
  }
  return id;
}

function companyAad(providerId) {
  return Buffer.from(`chattering-ai-gateway:v1:company:${providerId}`, 'utf8');
}

function personToolAad(userId, toolKind, credId) {
  return Buffer.from(`chattering-ai-gateway:v1:person:${userId}:${toolKind}:${credId}`, 'utf8');
}

function encryptWithKey(key, aadBuf, plaintext) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aadBuf);
  const ct = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    alg: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ct: ct.toString('base64'),
  };
}

function decryptWithKey(key, aadBuf, record, label = 'vault record') {
  if (!record || record.alg !== 'aes-256-gcm' || !record.iv || !record.tag || !record.ct) {
    throw Object.assign(new Error(`Corrupt encrypted ${label}.`), { status: 500, code: 'VAULT_CORRUPT' });
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(record.iv, 'base64'));
  decipher.setAAD(aadBuf);
  decipher.setAuthTag(Buffer.from(record.tag, 'base64'));
  const plain = Buffer.concat([
    decipher.update(Buffer.from(record.ct, 'base64')),
    decipher.final(),
  ]);
  return plain.toString('utf8');
}

function createAiGatewayVault({ dataDir, masterKeyHex = null, env = process.env } = {}) {
  if (!dataDir) {
    throw new Error('createAiGatewayVault requires dataDir.');
  }
  const vaultDir = path.join(path.resolve(dataDir), 'ai-gateway');
  const keyFile = path.join(vaultDir, 'vault.key');
  const providersFile = path.join(vaultDir, 'providers.enc.json');
  const toolCredsFile = path.join(vaultDir, 'tool-creds.enc.json');

  let cachedKey = null;

  // hub-own: create private 0700 hub directory for Company AI Gateway encrypted vault
  function ensureVaultDir() {
    fs.mkdirSync(vaultDir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(vaultDir, 0o700); } catch {}
  }

  // hub-own: load or create 0600 32-byte AES-256 master key for Company AI Gateway vault
  function loadMasterKey() {
    if (cachedKey) return cachedKey;
    const explicit = masterKeyHex || (env && env.CHATTERING_AI_GATEWAY_KEY) || '';
    if (String(explicit).trim()) {
      cachedKey = parseHexKey(explicit);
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
      try { fs.chmodSync(keyFile, 0o600); } catch {}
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

  const jsonReadCache = new Map(); // file -> { sig, data }

  // hub-own: atomically persist hub-owned 0600 encrypted JSON vault file under DATA_DIR/ai-gateway
  function writeJsonAtomic0600(file, payloadObj) {
    ensureVaultDir();
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payloadObj, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
    try { fs.chmodSync(file, 0o600); } catch {}
    jsonReadCache.delete(file);
  }

  // hub-own: read hub-owned encrypted JSON vault store from DATA_DIR/ai-gateway
  function readJsonFile(file, fallback) {
    try {
      const st = fs.statSync(file);
      const sig = `${st.ino}:${st.size}:${st.mtimeMs}`;
      const hit = jsonReadCache.get(file);
      if (hit && hit.sig === sig) {
        return structuredClone(hit.data);
      }
      const raw = fs.readFileSync(file, 'utf8');
      const parsed = raw.trim() ? JSON.parse(raw) : null;
      if (parsed && typeof parsed === 'object') {
        jsonReadCache.set(file, { sig, data: parsed });
        return structuredClone(parsed);
      }
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      jsonReadCache.delete(file);
    }
    return fallback;
  }

  function readProvidersStore() {
    const data = readJsonFile(providersFile, { version: VAULT_VERSION, masterKeyVersion: 1, providers: {} });
    if (!data.providers || typeof data.providers !== 'object') data.providers = {};
    if (!Number.isInteger(data.masterKeyVersion)) data.masterKeyVersion = 1;
    return data;
  }

  function writeProvidersStore(store) {
    writeJsonAtomic0600(providersFile, {
      version: VAULT_VERSION,
      masterKeyVersion: store.masterKeyVersion || 1,
      updatedAt: new Date().toISOString(),
      providers: store.providers || {},
    });
  }

  function readToolCredsStore() {
    const data = readJsonFile(toolCredsFile, { version: VAULT_VERSION, masterKeyVersion: 1, people: {} });
    if (!data.people || typeof data.people !== 'object') data.people = {};
    if (!Number.isInteger(data.masterKeyVersion)) data.masterKeyVersion = 1;
    return data;
  }

  function writeToolCredsStore(store) {
    writeJsonAtomic0600(toolCredsFile, {
      version: VAULT_VERSION,
      masterKeyVersion: store.masterKeyVersion || 1,
      updatedAt: new Date().toISOString(),
      people: store.people || {},
    });
  }

  // ---- Company AI Provider Secrets (Write-Only Public Surface) ------------

  function toPublicProviderSecret(id, entry) {
    if (!entry) {
      return {
        id,
        kind: 'company-provider',
        label: id,
        configured: false,
        hint: '',
        keyVersion: 0,
        updatedAt: null,
        updatedBy: null,
      };
    }
    return {
      id,
      kind: 'company-provider',
      label: entry.label || id,
      configured: true,
      hint: entry.hint || '••••',
      keyVersion: Number(entry.keyVersion) || 1,
      updatedAt: entry.updatedAt || null,
      updatedBy: entry.updatedBy || null,
    };
  }

  function listProviderSecrets() {
    const store = readProvidersStore();
    return Object.keys(store.providers)
      .sort()
      .map(id => toPublicProviderSecret(id, store.providers[id]));
  }

  function getProviderSecretMeta(providerId) {
    const id = normalizeProviderId(providerId);
    const store = readProvidersStore();
    return toPublicProviderSecret(id, store.providers[id] || null);
  }

  function setProviderSecret(providerId, rawSecret, { label = '', updatedBy = null } = {}) {
    const id = normalizeProviderId(providerId);
    if (typeof rawSecret !== 'string' || !rawSecret.trim()) {
      throw Object.assign(new Error('Provider API key must be a non-empty string.'), { status: 400, code: 'INVALID_SECRET' });
    }
    const secret = rawSecret.trim();
    if (/[\0\r\n]/.test(secret)) {
      throw Object.assign(new Error('Provider API key must not contain NUL or newline characters.'), { status: 400, code: 'INVALID_SECRET' });
    }
    if (Buffer.byteLength(secret, 'utf8') > MAX_SECRET_BYTES) {
      throw Object.assign(new Error(`Provider API key exceeds maximum size (${MAX_SECRET_BYTES} bytes).`), { status: 400, code: 'SECRET_TOO_LARGE' });
    }

    const key = loadMasterKey();
    const store = readProvidersStore();
    const prev = store.providers[id];
    const nextVersion = prev && Number.isInteger(prev.keyVersion) ? prev.keyVersion + 1 : 1;
    const enc = encryptWithKey(key, companyAad(id), secret);
    const mask = maskSecret(secret);
    const now = new Date().toISOString();
    store.providers[id] = {
      ...enc,
      label: String(label || (prev && prev.label) || id).trim().slice(0, 80) || id,
      hint: mask.hint,
      keyVersion: nextVersion,
      updatedAt: now,
      updatedBy: updatedBy ? String(updatedBy) : null,
    };
    writeProvidersStore(store);
    return toPublicProviderSecret(id, store.providers[id]);
  }

  function deleteProviderSecret(providerId) {
    const id = normalizeProviderId(providerId);
    const store = readProvidersStore();
    if (!Object.prototype.hasOwnProperty.call(store.providers, id)) {
      return { removed: false, id };
    }
    delete store.providers[id];
    writeProvidersStore(store);
    return { removed: true, id };
  }

  // INTERNAL ONLY: used exclusively by ai-gateway-proxy.js in memory when
  // swapping `cgw_...` placeholders for the real upstream key.
  // NEVER return the result of this function from any HTTP route!
  function resolveProviderSecret(providerId) {
    const id = normalizeProviderId(providerId);
    const store = readProvidersStore();
    const rec = store.providers[id];
    if (!rec) return null;
    const key = loadMasterKey();
    return decryptWithKey(key, companyAad(id), rec, `company provider "${id}"`);
  }

  // ---- Per-Person Tool Credentials Vault (Strictly Caller-Isolated) -------

  function toPublicToolCredential(credId, entry) {
    return {
      id: credId,
      kind: entry.kind,
      label: entry.label || entry.kind,
      configured: true,
      hint: entry.kind === 'git-identity' ? '' : (entry.hint || '••••'),
      keyVersion: Number(entry.keyVersion) || 1,
      meta: entry.meta && typeof entry.meta === 'object' ? { ...entry.meta } : {},
      updatedAt: entry.updatedAt || null,
    };
  }

  function listToolCredentials(callerUserId) {
    const uid = normalizeUserId(callerUserId);
    const store = readToolCredsStore();
    const mine = store.people[uid] || {};
    return Object.keys(mine)
      .sort()
      .map(id => toPublicToolCredential(id, mine[id]));
  }

  function setToolCredential(callerUserId, input = {}) {
    const uid = normalizeUserId(callerUserId);
    const store = readToolCredsStore();
    const mine = store.people[uid] && typeof store.people[uid] === 'object' ? { ...store.people[uid] } : {};

    const requestedId = input.id ? normalizeCredId(input.id) : null;
    const existing = requestedId && mine[requestedId] ? mine[requestedId] : null;
    const effectiveKind = String(input.kind || (existing && existing.kind) || '').trim().toLowerCase();

    // Allow metadata-only update of an existing secret credential without re-typing secret
    const isMetaOnlyUpdate = Boolean(existing && effectiveKind === existing.kind && effectiveKind !== 'git-identity' && (input.secret === undefined || input.secret === null || input.secret === ''));

    const validated = validateToolCredentialInput({
      kind: effectiveKind,
      label: input.label !== undefined ? input.label : (existing && existing.label) || '',
      secret: isMetaOnlyUpdate ? 'placeholder-kept-from-existing' : input.secret,
      meta: input.meta !== undefined ? input.meta : (existing && existing.meta) || {},
    });
    if (!validated.ok) {
      throw Object.assign(new Error(validated.error), { status: 400, code: 'INVALID_TOOL_CREDENTIAL' });
    }

    // For single-slot kinds (`git-identity`), reuse deterministic id if not explicitly provided
    const credId = requestedId
      || (validated.kind === 'git-identity' ? 'git-identity' : `tc_${crypto.randomBytes(6).toString('hex')}`);

    if (!mine[credId] && Object.keys(mine).length >= MAX_TOOL_CREDS_PER_PERSON) {
      throw Object.assign(
        new Error(`Personal tool credentials limit reached (${MAX_TOOL_CREDS_PER_PERSON}).`),
        { status: 400, code: 'TOOL_CRED_LIMIT' }
      );
    }

    const now = new Date().toISOString();
    const prev = mine[credId];
    const nextVersion = prev && Number.isInteger(prev.keyVersion)
      ? (isMetaOnlyUpdate ? prev.keyVersion : prev.keyVersion + 1)
      : 1;

    let encPayload = null;
    let hint = '';
    if (validated.kind === 'git-identity') {
      // Encrypt even git-identity metadata envelope for uniform AAD integrity protection
      const key = loadMasterKey();
      encPayload = encryptWithKey(key, personToolAad(uid, validated.kind, credId), JSON.stringify(validated.meta));
    } else if (isMetaOnlyUpdate && prev) {
      encPayload = { alg: prev.alg, iv: prev.iv, tag: prev.tag, ct: prev.ct };
      hint = prev.hint || '••••';
    } else {
      const key = loadMasterKey();
      encPayload = encryptWithKey(key, personToolAad(uid, validated.kind, credId), validated.secret);
      hint = maskSecret(validated.secret).hint;
    }

    mine[credId] = {
      ...encPayload,
      kind: validated.kind,
      label: validated.label,
      hint,
      keyVersion: nextVersion,
      meta: validated.meta,
      updatedAt: now,
    };
    store.people[uid] = mine;
    writeToolCredsStore(store);
    return toPublicToolCredential(credId, mine[credId]);
  }

  function deleteToolCredential(callerUserId, credId) {
    const uid = normalizeUserId(callerUserId);
    const cid = normalizeCredId(credId);
    const store = readToolCredsStore();
    const mine = store.people[uid];
    if (!mine || !Object.prototype.hasOwnProperty.call(mine, cid)) {
      return { removed: false, id: cid };
    }
    delete mine[cid];
    if (!Object.keys(mine).length) delete store.people[uid];
    writeToolCredsStore(store);
    return { removed: true, id: cid };
  }

  function purgeUserToolCredentials(userId) {
    const uid = normalizeUserId(userId);
    const store = readToolCredsStore();
    if (!store.people[uid]) return { purged: 0 };
    const count = Object.keys(store.people[uid]).length;
    delete store.people[uid];
    writeToolCredsStore(store);
    return { purged: count };
  }

  // INTERNAL ONLY: resolves ONLY `runOwnerUserId`'s own personal tool
  // credentials into a safe env map for injection into that person's own
  // isolated agent / cloud-workspace process.
  // NEVER expose via any HTTP route — not even to Hub admins!
  function resolveToolEnvForRun(runOwnerUserId) {
    const uid = normalizeUserId(runOwnerUserId);
    const store = readToolCredsStore();
    const mine = store.people[uid];
    if (!mine || typeof mine !== 'object') return {};
    const key = loadMasterKey();
    const decrypted = [];
    for (const cid of Object.keys(mine).sort()) {
      const rec = mine[cid];
      if (!rec || !rec.kind) continue;
      if (rec.kind === 'git-identity') {
        const metaJson = decryptWithKey(key, personToolAad(uid, rec.kind, cid), rec, `tool credential "${cid}"`);
        let meta = rec.meta || {};
        try { meta = JSON.parse(metaJson); } catch {}
        decrypted.push({ id: cid, kind: rec.kind, secret: '', meta });
      } else {
        const secret = decryptWithKey(key, personToolAad(uid, rec.kind, cid), rec, `tool credential "${cid}"`);
        decrypted.push({ id: cid, kind: rec.kind, secret, meta: rec.meta || {} });
      }
    }
    return buildToolEnvFromCredentials(decrypted);
  }

  // ---- Master Key Rotation ------------------------------------------------

  // hub-own: rotate hub-owned 0600 AES-256 master key and re-encrypt all vault entries atomically
  function rotateMasterKey(newKeyHex = null) {
    const oldKey = loadMasterKey();
    const newKey = newKeyHex ? parseHexKey(newKeyHex) : crypto.randomBytes(32);

    const pStore = readProvidersStore();
    const tStore = readToolCredsStore();

    // 1. Decrypt and re-encrypt all company provider secrets with fresh IVs
    const nextProviders = {};
    for (const [id, rec] of Object.entries(pStore.providers)) {
      const plain = decryptWithKey(oldKey, companyAad(id), rec, `company provider "${id}"`);
      const enc = encryptWithKey(newKey, companyAad(id), plain);
      nextProviders[id] = { ...rec, ...enc };
    }

    // 2. Decrypt and re-encrypt all per-person tool credentials with fresh IVs
    const nextPeople = {};
    for (const [uid, mine] of Object.entries(tStore.people)) {
      nextPeople[uid] = {};
      for (const [cid, rec] of Object.entries(mine || {})) {
        const plain = decryptWithKey(oldKey, personToolAad(uid, rec.kind, cid), rec, `tool credential "${cid}"`);
        const enc = encryptWithKey(newKey, personToolAad(uid, rec.kind, cid), plain);
        nextPeople[uid][cid] = { ...rec, ...enc };
      }
    }

    const nextVersion = Math.max(pStore.masterKeyVersion || 1, tStore.masterKeyVersion || 1) + 1;
    pStore.providers = nextProviders;
    pStore.masterKeyVersion = nextVersion;
    tStore.people = nextPeople;
    tStore.masterKeyVersion = nextVersion;

    // Persist key file first only when file-backed (not env-pinned)
    const envPinned = Boolean((masterKeyHex || (env && env.CHATTERING_AI_GATEWAY_KEY) || '').trim());
    if (!envPinned) {
      ensureVaultDir();
      const tmpKey = `${keyFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      fs.writeFileSync(tmpKey, newKey.toString('hex') + '\n', { mode: 0o600 });
      fs.renameSync(tmpKey, keyFile);
      try { fs.chmodSync(keyFile, 0o600); } catch {}
    }

    writeProvidersStore(pStore);
    writeToolCredsStore(tStore);
    cachedKey = newKey;
    return {
      ok: true,
      masterKeyVersion: nextVersion,
      providersRotated: Object.keys(nextProviders).length,
      peopleRotated: Object.keys(nextPeople).length,
    };
  }

  return {
    vaultDir,
    keyFile,
    providersFile,
    toolCredsFile,
    // Company AI providers
    listProviderSecrets,
    getProviderSecretMeta,
    setProviderSecret,
    deleteProviderSecret,
    resolveProviderSecret,
    // Per-person tool credentials (strictly caller-isolated)
    listToolCredentials,
    setToolCredential,
    deleteToolCredential,
    purgeUserToolCredentials,
    resolveToolEnvForRun,
    // Key lifecycle
    rotateMasterKey,
  };
}

module.exports = {
  createAiGatewayVault,
  companyAad,
  personToolAad,
};
