'use strict';
// ai-services-secrets.js — hub-owned encrypted 0600 secrets store for cloud AI
// service provider API keys (design/123).
//
// Keys are encrypted at rest with AES-256-GCM using a 32-byte hub master key
// (`DATA_DIR/ai-services.key`, mode 0600, or `CHATTERING_SECRETS_KEY` env var).
// Plaintext API keys are NEVER written to settings.json and NEVER returned by
// any HTTP endpoint — callers only expose `{ configured, source, hint }`.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { maskSecret } = require('./ai-service-providers.js');

const ALLOWED_SLOTS = Object.freeze(['stt', 'tts', 'semantic', 'diarization', 'openai', 'deepgram', 'elevenlabs']);
const ALGO = 'aes-256-gcm';

function deriveMasterKey(raw) {
  return crypto.createHash('sha256').update(String(raw)).digest();
}

function createSecretsStore({ dataDir, env = process.env } = {}) {
  const dir = path.resolve(String(dataDir || '.'));
  const keyFile = path.join(dir, 'ai-services.key');
  const secretsFile = path.join(dir, 'ai-services-secrets.json');

  // hub-own: hub encryption key for AI service provider secrets (0600)
  function readOrCreateMasterKey(createIfMissing) {
    const envSecret = env && String(env.CHATTERING_SECRETS_KEY || '').trim();
    if (envSecret) return deriveMasterKey(envSecret);
    try {
      const hex = fs.readFileSync(keyFile, 'utf8').trim();
      const buf = Buffer.from(hex, 'hex');
      if (buf.length === 32) return buf;
    } catch {}
    if (!createIfMissing) return null;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const key = crypto.randomBytes(32);
    const tmp = keyFile + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, key.toString('hex') + '\n', { mode: 0o600 });
    fs.renameSync(tmp, keyFile);
    try { fs.chmodSync(keyFile, 0o600); } catch {}
    return key;
  }

  function encryptPayload(obj, key) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv(ALGO, key, iv);
    const plain = Buffer.from(JSON.stringify(obj), 'utf8');
    const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      v: 1,
      alg: ALGO,
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      data: enc.toString('base64'),
    };
  }

  function decryptPayload(blob, key) {
    if (!blob || blob.v !== 1 || blob.alg !== ALGO || !key) return {};
    try {
      const iv = Buffer.from(String(blob.iv || ''), 'base64');
      const tag = Buffer.from(String(blob.tag || ''), 'base64');
      const data = Buffer.from(String(blob.data || ''), 'base64');
      const decipher = crypto.createDecipheriv(ALGO, key, iv);
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
      const parsed = JSON.parse(plain);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  // hub-own: read hub encrypted AI service provider secrets store (0600)
  function loadAll() {
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(secretsFile, 'utf8'));
    } catch {
      return {};
    }
    const key = readOrCreateMasterKey(false);
    const decrypted = decryptPayload(raw, key);
    const out = {};
    for (const slot of ALLOWED_SLOTS) {
      if (typeof decrypted[slot] === 'string' && decrypted[slot].trim()) {
        out[slot] = decrypted[slot].trim();
      }
    }
    return out;
  }

  // hub-own: write hub encrypted AI service provider secrets store atomically (0600)
  function saveAll(map) {
    const clean = {};
    for (const slot of ALLOWED_SLOTS) {
      if (typeof map[slot] === 'string' && map[slot].trim()) {
        clean[slot] = map[slot].trim();
      }
    }
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const key = readOrCreateMasterKey(true);
    const envelope = encryptPayload(clean, key);
    const tmp = secretsFile + '.' + process.pid + '.' + crypto.randomBytes(4).toString('hex') + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(envelope, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, secretsFile);
    try { fs.chmodSync(secretsFile, 0o600); } catch {}
    return clean;
  }

  function getSecret(slot) {
    if (!ALLOWED_SLOTS.includes(slot)) return '';
    return loadAll()[slot] || '';
  }

  function setSecret(slot, value) {
    if (!ALLOWED_SLOTS.includes(slot)) throw new Error('unknown secret slot: ' + slot);
    const cur = loadAll();
    const cleaned = String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]/g, '').trim();
    if (!cleaned) delete cur[slot];
    else cur[slot] = cleaned;
    saveAll(cur);
    return maskSecret(cleaned);
  }

  function updateSecrets(patch) {
    if (!patch || typeof patch !== 'object') return maskedSummary();
    const cur = loadAll();
    let changed = false;
    for (const [slot, val] of Object.entries(patch)) {
      if (!ALLOWED_SLOTS.includes(slot)) continue;
      if (val === undefined) continue;
      const cleaned = val === null ? '' : String(val).replace(/[\u0000-\u001f\u007f]/g, '').trim();
      if (!cleaned) {
        if (slot in cur) { delete cur[slot]; changed = true; }
      } else {
        cur[slot] = cleaned;
        changed = true;
      }
    }
    if (changed) saveAll(cur);
    return maskedSummary();
  }

  function maskedSummary() {
    const cur = loadAll();
    const out = {};
    for (const slot of ALLOWED_SLOTS) {
      out[slot] = maskSecret(cur[slot] || '');
    }
    return out;
  }

  return {
    getSecret,
    getAllSecrets: loadAll,
    setSecret,
    updateSecrets,
    maskedSummary,
    filePath: secretsFile,
    keyPath: keyFile,
  };
}

module.exports = {
  ALLOWED_SLOTS,
  createSecretsStore,
};
