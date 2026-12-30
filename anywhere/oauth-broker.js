#!/usr/bin/env node
'use strict';
// anywhere/oauth-broker.js — Rockfrog Stateless One-Click OAuth Broker (auth.rockfrog.ai, design/130).
//
// Strictly ZERO external npm dependencies and ZERO persistent storage:
//   - Imports ONLY Node built-ins: `node:http`, `node:https`, `node:crypto`.
//   - NEVER imports `fs` or `child_process`; writes ZERO files to disk.
//   - NEVER persists tokens, authorization codes, state, or customer metadata.
//   - NEVER logs query strings, OAuth codes, states, envelopes, or token bodies.
//
// Cryptographic Zero-Storage Handoff Flow:
//   1. Hub generates an ephemeral X25519 keypair + random `nonce` (10-min TTL in Hub memory)
//      and redirects the admin browser to:
//        GET /start/<provider>?return_to=<hubCallbackUrl>&hub_pub=<b64url>&nonce=<nonce>
//   2. Broker validates `return_to` (open-redirect proof), `hub_pub` (32-byte X25519 key),
//      and `nonce`, wraps `{ v, provider, return_to, hub_pub, nonce, iat, exp, jti }`
//      (plus stateless AES-256-GCM-wrapped PKCE verifier for Google / M365) inside an
//      HMAC-SHA256 signed `state` token (10-min TTL via `OAUTH_BROKER_STATE_SECRET`),
//      and redirects the browser to the upstream provider's OAuth authorize URL.
//   3. On `GET /callback/<provider>?code=...&state=...`, Broker verifies the signed `state`
//      + TTL + provider binding, exchanges `code` with the upstream provider using Rockfrog's
//      env-configured client secret, IMMEDIATELY encrypts the token payload to `hub_pub`
//      using ephemeral X25519 ECDH + HKDF-SHA256 + AES-256-GCM (AAD = `provider|nonce|return_to`),
//      zeroes local secret buffers, stores NOTHING, and redirects the browser back to:
//        `<return_to>#envelope=<base64url>`
//      Using the `#` URL fragment ensures encrypted envelopes never hit HTTP server or proxy logs.
//   4. For expiring OAuth tokens (Google Workspace, Microsoft 365), `POST /refresh/<provider>`
//      performs the same zero-storage exchange for `grant_type=refresh_token` and returns an
//      X25519/AES-256-GCM encrypted envelope (`AAD = refresh|provider|nonce`).

const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');

const ENVELOPE_VERSION = 1;
const ENVELOPE_ALG = 'X25519-HKDF-SHA256-AES256GCM';
const STATE_VERSION = 1;
const STATE_TTL_SEC = 600; // 10 minutes
const CALLBACK_PATH_SUFFIX = '/api/team/connectors/oauth/callback';
const MAX_RETURN_TO_LEN = 2048;
const MAX_STATE_LEN = 4096;
const MAX_UPSTREAM_BODY_BYTES = 256 * 1024;
const MAX_REFRESH_BODY_BYTES = 16 * 1024;
const UPSTREAM_TIMEOUT_MS = 15000;
const RATE_MAP_MAX = 4096;

// ASN.1 SubjectPublicKeyInfo header for raw 32-byte X25519 public keys (RFC 8410).
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const ALL_ZERO_32 = Buffer.alloc(32, 0);

const NONCE_RE = /^[A-Za-z0-9_-]{16,128}$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

const SUPPORTED_PROVIDERS = Object.freeze([
  'slack',
  'github',
  'google_workspace',
  'microsoft_365',
]);
const SUPPORTED_PROVIDER_SET = new Set(SUPPORTED_PROVIDERS);

// Official provider specifications. Client IDs and Secrets are ALWAYS read from env vars.
const PROVIDER_SPECS = Object.freeze({
  slack: Object.freeze({
    id: 'slack',
    label: 'Slack',
    clientIdEnv: 'ROCKFROG_SLACK_CLIENT_ID',
    clientSecretEnv: 'ROCKFROG_SLACK_CLIENT_SECRET',
    authorizeUrl: 'https://slack.com/oauth/v2/authorize',
    tokenUrl: 'https://slack.com/api/oauth.v2.access',
    // Strictly Bot OAuth scopes for public & invited private channels ONLY — NEVER DM scopes (im:read / mpim:read)!
    scopes: ['channels:read', 'channels:history', 'groups:read', 'groups:history', 'chat:write'],
    scopeSep: ',',
    usePkce: false,
    note: 'Public & invited private channels only — never personal DMs',
  }),
  github: Object.freeze({
    id: 'github',
    label: 'GitHub',
    clientIdEnv: 'ROCKFROG_GITHUB_CLIENT_ID',
    clientSecretEnv: 'ROCKFROG_GITHUB_CLIENT_SECRET',
    authorizeUrl: 'https://github.com/login/oauth/authorize',
    tokenUrl: 'https://github.com/login/oauth/access_token',
    scopes: ['repo', 'read:org'],
    readonlyScopes: ['public_repo', 'read:org'],
    scopeSep: ',',
    usePkce: false,
    note: 'Organizations, repositories, issues, PRs & CI runs',
  }),
  google_workspace: Object.freeze({
    id: 'google_workspace',
    label: 'Google Workspace',
    clientIdEnv: 'ROCKFROG_GOOGLE_CLIENT_ID',
    clientSecretEnv: 'ROCKFROG_GOOGLE_CLIENT_SECRET',
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    // Strictly read-only scopes + access_type=offline&prompt=consent to mint Refresh Token
    scopes: [
      'https://www.googleapis.com/auth/gmail.readonly',
      'https://www.googleapis.com/auth/calendar.readonly',
      'https://www.googleapis.com/auth/drive.readonly',
    ],
    scopeSep: ' ',
    usePkce: true,
    note: 'Read-only Gmail, Calendar & Drive with automatic Refresh Token',
  }),
  microsoft_365: Object.freeze({
    id: 'microsoft_365',
    label: 'Microsoft 365',
    clientIdEnv: 'ROCKFROG_M365_CLIENT_ID',
    clientSecretEnv: 'ROCKFROG_M365_CLIENT_SECRET',
    tenantEnv: 'ROCKFROG_M365_TENANT',
    authorizeUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    tokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    scopes: ['offline_access', 'Mail.Read', 'Calendars.Read', 'Files.Read.All'],
    scopeSep: ' ',
    usePkce: true,
    note: 'Read-only Mail, Calendar & Files with automatic Refresh Token',
  }),
});

const SECURITY_HEADERS = Object.freeze({
  'Cache-Control': 'no-store, max-age=0',
  Pragma: 'no-cache',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Permissions-Policy': 'interest-cohort=()',
});

const BLOCKED_METADATA_HOSTS = new Set([
  '169.254.169.254',
  '169.254.170.2',
  '169.254.169.253',
  '100.100.100.200',
  'metadata.google.internal',
  'metadata.goog',
  'metadata.azure.internal',
  'fd00:ec2::254',
]);

// ============================================================================
// Pure X25519 + HKDF-SHA256 + AES-256-GCM Cryptographic Primitives
// ============================================================================

function exportX25519PublicRaw(publicKey) {
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  if (!Buffer.isBuffer(spki) || spki.length !== 44 || !spki.subarray(0, 12).equals(X25519_SPKI_PREFIX)) {
    throw new Error('Unexpected X25519 SPKI key format.');
  }
  return Buffer.from(spki.subarray(12));
}

function generateEphemeralX25519KeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  const publicKeyRaw = exportX25519PublicRaw(publicKey);
  return {
    publicKey,
    privateKey,
    publicKeyRaw,
    publicKeyB64: publicKeyRaw.toString('base64url'),
  };
}

function decodeX25519PublicKey(b64) {
  const s = String(b64 || '').trim();
  if (!s || s.length > 64 || !BASE64URL_RE.test(s)) {
    throw new Error('Malformed X25519 public key encoding.');
  }
  const raw = Buffer.from(s, 'base64url');
  if (raw.length !== 32) {
    throw new Error('X25519 public key must be exactly 32 bytes.');
  }
  if (crypto.timingSafeEqual(raw, ALL_ZERO_32)) {
    throw new Error('Rejected all-zero X25519 public key.');
  }
  const spki = Buffer.concat([X25519_SPKI_PREFIX, raw]);
  const publicKey = crypto.createPublicKey({ key: spki, format: 'der', type: 'spki' });
  return { publicKey, raw };
}

function deriveEnvelopeAesKey({ sharedSecret, salt, ephemPubRaw, hubPubRaw, aadStr }) {
  if (!Buffer.isBuffer(sharedSecret) || sharedSecret.length !== 32 || crypto.timingSafeEqual(sharedSecret, ALL_ZERO_32)) {
    throw new Error('Rejected degenerate X25519 shared secret.');
  }
  const info = Buffer.concat([
    Buffer.from('rockfrog-oauth-broker:v1:', 'utf8'),
    ephemPubRaw,
    hubPubRaw,
    Buffer.from(String(aadStr || ''), 'utf8'),
  ]);
  return Buffer.from(crypto.hkdfSync('sha256', sharedSecret, salt, info, 32));
}

function encryptTokenEnvelope({ hubPubB64, provider, nonce, aad, payload }) {
  const hubKey = decodeX25519PublicKey(hubPubB64);
  const ephem = generateEphemeralX25519KeyPair();
  const aadStr = String(aad || '');
  if (!aadStr) throw new Error('AAD is required for envelope encryption.');

  let sharedSecret = null;
  let aesKey = null;
  let plaintextBuf = null;
  try {
    sharedSecret = crypto.diffieHellman({
      privateKey: ephem.privateKey,
      publicKey: hubKey.publicKey,
    });
    const salt = crypto.randomBytes(16);
    const iv = crypto.randomBytes(12);
    aesKey = deriveEnvelopeAesKey({
      sharedSecret,
      salt,
      ephemPubRaw: ephem.publicKeyRaw,
      hubPubRaw: hubKey.raw,
      aadStr,
    });

    plaintextBuf = Buffer.from(JSON.stringify(payload), 'utf8');
    const cipher = crypto.createCipheriv('aes-256-gcm', aesKey, iv);
    cipher.setAAD(Buffer.from(aadStr, 'utf8'));
    const ct = Buffer.concat([cipher.update(plaintextBuf), cipher.final()]);
    const tag = cipher.getAuthTag();

    const envelopeObj = {
      v: ENVELOPE_VERSION,
      alg: ENVELOPE_ALG,
      provider: String(provider || ''),
      nonce: String(nonce || ''),
      epk: ephem.publicKeyB64,
      salt: salt.toString('base64url'),
      iv: iv.toString('base64url'),
      tag: tag.toString('base64url'),
      ct: ct.toString('base64url'),
    };
    return Buffer.from(JSON.stringify(envelopeObj), 'utf8').toString('base64url');
  } finally {
    if (sharedSecret) sharedSecret.fill(0);
    if (aesKey) aesKey.fill(0);
    if (plaintextBuf) plaintextBuf.fill(0);
  }
}

function parseEnvelopeHeader(envelopeB64) {
  const s = String(envelopeB64 || '').trim();
  if (!s || s.length > 64 * 1024 || !BASE64URL_RE.test(s)) {
    throw new Error('Malformed encrypted OAuth envelope.');
  }
  let obj;
  try {
    obj = JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));
  } catch {
    throw new Error('Unparseable encrypted OAuth envelope.');
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error('Invalid OAuth envelope structure.');
  }
  if (obj.v !== ENVELOPE_VERSION || obj.alg !== ENVELOPE_ALG) {
    throw new Error('Unsupported OAuth envelope version or algorithm.');
  }
  if (!SUPPORTED_PROVIDER_SET.has(String(obj.provider || ''))) {
    throw new Error('Unknown provider in OAuth envelope.');
  }
  if (!validateNonce(obj.nonce)) {
    throw new Error('Invalid nonce in OAuth envelope.');
  }
  for (const f of ['epk', 'salt', 'iv', 'tag', 'ct']) {
    if (typeof obj[f] !== 'string' || !obj[f] || !BASE64URL_RE.test(obj[f])) {
      throw new Error(`Missing or malformed envelope field: ${f}`);
    }
  }
  return obj;
}

function decryptTokenEnvelope({
  envelopeB64,
  privateKey,
  hubPubB64 = null,
  expectedProvider = null,
  expectedNonce = null,
  expectedAad,
}) {
  const envObj = parseEnvelopeHeader(envelopeB64);
  if (expectedProvider && envObj.provider !== expectedProvider) {
    throw new Error('OAuth envelope provider mismatch.');
  }
  if (expectedNonce && envObj.nonce !== expectedNonce) {
    throw new Error('OAuth envelope nonce mismatch.');
  }
  const aadStr = String(expectedAad || '');
  if (!aadStr) throw new Error('expectedAad is required for envelope decryption.');

  const ephemKey = decodeX25519PublicKey(envObj.epk);
  const derivedHubPubObj = crypto.createPublicKey(privateKey);
  const hubPubRaw = exportX25519PublicRaw(derivedHubPubObj);
  if (hubPubB64) {
    const expectedPub = decodeX25519PublicKey(hubPubB64);
    if (!crypto.timingSafeEqual(hubPubRaw, expectedPub.raw)) {
      throw new Error('Hub X25519 keypair mismatch.');
    }
  }

  const salt = Buffer.from(envObj.salt, 'base64url');
  const iv = Buffer.from(envObj.iv, 'base64url');
  const tag = Buffer.from(envObj.tag, 'base64url');
  const ct = Buffer.from(envObj.ct, 'base64url');
  if (salt.length !== 16 || iv.length !== 12 || tag.length !== 16 || ct.length === 0) {
    throw new Error('Invalid cryptographic parameter lengths in OAuth envelope.');
  }

  let sharedSecret = null;
  let aesKey = null;
  let plainBuf = null;
  try {
    sharedSecret = crypto.diffieHellman({
      privateKey,
      publicKey: ephemKey.publicKey,
    });
    aesKey = deriveEnvelopeAesKey({
      sharedSecret,
      salt,
      ephemPubRaw: ephemKey.raw,
      hubPubRaw,
      aadStr,
    });

    const decipher = crypto.createDecipheriv('aes-256-gcm', aesKey, iv);
    decipher.setAAD(Buffer.from(aadStr, 'utf8'));
    decipher.setAuthTag(tag);
    plainBuf = Buffer.concat([decipher.update(ct), decipher.final()]);
    const parsed = JSON.parse(plainBuf.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Decrypted OAuth payload is not a JSON object.');
    }
    return parsed;
  } finally {
    if (sharedSecret) sharedSecret.fill(0);
    if (aesKey) aesKey.fill(0);
    if (plainBuf) plainBuf.fill(0);
  }
}

// ============================================================================
// Validation, Open-Redirect Prevention & Signed Stateless State Token
// ============================================================================

function validateNonce(raw) {
  return typeof raw === 'string' && NONCE_RE.test(raw);
}

function isBlockedHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (BLOCKED_METADATA_HOSTS.has(h)) return true;
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(h) || /^::ffff:169\.254\./.test(h) || /^::ffff:a9fe:/.test(h) || /^fe[89ab][0-9a-f]:/.test(h)) {
    return true;
  }
  return false;
}

function hostMatchesAllowlist(hostname, allowedHosts = []) {
  if (!Array.isArray(allowedHosts) || !allowedHosts.length) return true;
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  for (const rawRule of allowedHosts) {
    const rule = String(rawRule || '').trim().toLowerCase();
    if (!rule) continue;
    if (rule.startsWith('.')) {
      const suffix = rule;
      const bare = rule.slice(1);
      if (h === bare || h.endsWith(suffix)) return true;
    } else if (h === rule) {
      return true;
    }
  }
  return false;
}

function validateReturnTo(rawUrl, { allowedHosts = [] } = {}) {
  const raw = String(rawUrl || '').trim();
  if (!raw || raw.length > MAX_RETURN_TO_LEN) {
    return { ok: false, error: 'Missing or overly long return_to URL.' };
  }
  if (/[\x00-\x1f\x7f\\\s]/.test(raw)) {
    return { ok: false, error: 'return_to URL contains forbidden whitespace, backslash, or control characters.' };
  }
  let u;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, error: 'Invalid return_to URL.' };
  }
  if (u.username || u.password) {
    return { ok: false, error: 'return_to URL must not contain embedded credentials.' };
  }
  if (u.search || u.hash || raw.includes('?') || raw.includes('#')) {
    return { ok: false, error: 'return_to URL must not contain query parameters or fragments.' };
  }

  const hostLower = u.hostname.toLowerCase();
  const isLoopbackHttp = u.protocol === 'http:' && (hostLower === '127.0.0.1' || hostLower === 'localhost' || hostLower === '[::1]');
  if (u.protocol !== 'https:' && !isLoopbackHttp) {
    return { ok: false, error: 'return_to must use https:// (or http://127.0.0.1 / http://localhost for local development).' };
  }
  if (isBlockedHost(hostLower)) {
    return { ok: false, error: 'return_to points to a disallowed metadata or link-local address.' };
  }
  if (!hostMatchesAllowlist(hostLower, allowedHosts)) {
    return { ok: false, error: 'return_to hostname is not in the broker allowed-return-hosts policy.' };
  }

  // Extract raw path from input string to reject percent-encoded slashes/dots or duplicate slashes.
  const schemeEnd = raw.indexOf('://');
  const pathStart = raw.indexOf('/', schemeEnd + 3);
  const rawPath = pathStart >= 0 ? raw.slice(pathStart) : '/';
  if (rawPath.includes('//') || rawPath.includes('..') || /%(?:2f|2e|5c|00)/i.test(rawPath)) {
    return { ok: false, error: 'return_to path contains forbidden traversal or encoded-slash sequences.' };
  }
  if (rawPath !== u.pathname) {
    return { ok: false, error: 'return_to path must already be in canonical form.' };
  }
  if (u.pathname !== CALLBACK_PATH_SUFFIX && !u.pathname.endsWith(CALLBACK_PATH_SUFFIX)) {
    return { ok: false, error: `return_to path must end in ${CALLBACK_PATH_SUFFIX}.` };
  }
  return { ok: true, url: u.href, origin: u.origin };
}

function hmacStateSignature(payloadB64, secret) {
  return crypto
    .createHmac('sha256', String(secret))
    .update('rockfrog-oauth-state:v1:' + payloadB64, 'utf8')
    .digest();
}

function wrapStatelessPkce(verifier, secret) {
  const key = Buffer.from(crypto.hkdfSync('sha256', Buffer.from(String(secret), 'utf8'), Buffer.alloc(16, 0), Buffer.from('rockfrog-oauth-pkce:v1', 'utf8'), 32));
  try {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const ct = Buffer.concat([cipher.update(String(verifier), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${iv.toString('base64url')}.${tag.toString('base64url')}.${ct.toString('base64url')}`;
  } finally {
    key.fill(0);
  }
}

function unwrapStatelessPkce(wrapped, secret) {
  if (!wrapped || typeof wrapped !== 'string') return '';
  const parts = wrapped.split('.');
  if (parts.length !== 3) throw new Error('Malformed PKCE block.');
  const key = Buffer.from(crypto.hkdfSync('sha256', Buffer.from(String(secret), 'utf8'), Buffer.alloc(16, 0), Buffer.from('rockfrog-oauth-pkce:v1', 'utf8'), 32));
  try {
    const iv = Buffer.from(parts[0], 'base64url');
    const tag = Buffer.from(parts[1], 'base64url');
    const ct = Buffer.from(parts[2], 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  } finally {
    key.fill(0);
  }
}

function signStateToken(payloadObj, secret) {
  if (!secret || String(secret).length < 16) {
    throw new Error('OAUTH_BROKER_STATE_SECRET must be at least 16 characters.');
  }
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const sigB64 = hmacStateSignature(payloadB64, secret).toString('base64url');
  return `${payloadB64}.${sigB64}`;
}

function verifyStateToken(stateStr, secret, { expectedProvider = null, nowSec = Math.floor(Date.now() / 1000), allowedHosts = [] } = {}) {
  const s = String(stateStr || '').trim();
  if (!s || s.length > MAX_STATE_LEN) {
    return { ok: false, code: 'STATE_MALFORMED', error: 'Missing or malformed OAuth state token.' };
  }
  const dot = s.indexOf('.');
  if (dot <= 0 || s.indexOf('.', dot + 1) !== -1) {
    return { ok: false, code: 'STATE_MALFORMED', error: 'Malformed OAuth state format.' };
  }
  const payloadB64 = s.slice(0, dot);
  const sigB64 = s.slice(dot + 1);
  if (!BASE64URL_RE.test(payloadB64) || !BASE64URL_RE.test(sigB64)) {
    return { ok: false, code: 'STATE_MALFORMED', error: 'Malformed OAuth state encoding.' };
  }

  const presentedSig = Buffer.from(sigB64, 'base64url');
  const expectedSig = hmacStateSignature(payloadB64, secret);
  if (presentedSig.length !== expectedSig.length || !crypto.timingSafeEqual(presentedSig, expectedSig)) {
    return { ok: false, code: 'STATE_INVALID_SIGNATURE', error: 'Invalid OAuth state signature.' };
  }

  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, code: 'STATE_MALFORMED', error: 'Corrupt OAuth state payload.' };
  }
  if (!payload || typeof payload !== 'object' || payload.v !== STATE_VERSION) {
    return { ok: false, code: 'STATE_MALFORMED', error: 'Unsupported OAuth state version.' };
  }
  if (!SUPPORTED_PROVIDER_SET.has(String(payload.provider || ''))) {
    return { ok: false, code: 'STATE_PROVIDER_INVALID', error: 'Invalid provider in OAuth state.' };
  }
  if (expectedProvider && payload.provider !== expectedProvider) {
    return { ok: false, code: 'STATE_PROVIDER_MISMATCH', error: 'OAuth state provider does not match callback route.' };
  }
  const exp = Number(payload.exp);
  const iat = Number(payload.iat);
  if (!Number.isFinite(exp) || nowSec > exp) {
    return { ok: false, code: 'STATE_EXPIRED', error: 'OAuth state token has expired (10-minute TTL).' };
  }
  if (Number.isFinite(iat) && (iat > nowSec + 60 || exp - iat > STATE_TTL_SEC + 10)) {
    return { ok: false, code: 'STATE_EXPIRED', error: 'OAuth state timestamp is outside valid TTL bounds.' };
  }
  if (!validateNonce(payload.nonce)) {
    return { ok: false, code: 'STATE_INVALID_NONCE', error: 'Invalid nonce in OAuth state.' };
  }
  try {
    decodeX25519PublicKey(payload.hub_pub);
  } catch {
    return { ok: false, code: 'STATE_INVALID_HUB_KEY', error: 'Invalid hub_pub key in OAuth state.' };
  }
  const ret = validateReturnTo(payload.return_to, { allowedHosts });
  if (!ret.ok) {
    return { ok: false, code: 'STATE_INVALID_RETURN_TO', error: ret.error };
  }
  return { ok: true, payload: { ...payload, return_to: ret.url } };
}

// ============================================================================
// Zero-Dependency HTTP/HTTPS Upstream Exchange Client
// ============================================================================

function postFormUpstream(rawUrl, formFields, { timeoutMs = UPSTREAM_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(String(rawUrl)); } catch {
      return reject(new Error('Invalid upstream OAuth token URL.'));
    }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') {
      return reject(new Error('Unsupported upstream OAuth URL scheme.'));
    }
    if (isBlockedHost(u.hostname)) {
      return reject(new Error('Blocked upstream OAuth metadata address.'));
    }

    const bodyStr = new URLSearchParams(formFields).toString();
    const bodyBuf = Buffer.from(bodyStr, 'utf8');
    const mod = u.protocol === 'https:' ? https : http;

    const req = mod.request({
      protocol: u.protocol,
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': bodyBuf.length,
        Accept: 'application/json',
        'User-Agent': 'Rockfrog-OAuth-Broker/1.0',
      },
      timeout: timeoutMs,
    }, res => {
      const status = Number(res.statusCode || 0);
      if (status >= 300 && status < 400) {
        res.resume();
        return reject(new Error(`Upstream OAuth endpoint returned unexpected redirect (${status}).`));
      }
      const chunks = [];
      let total = 0;
      res.on('data', chunk => {
        total += chunk.length;
        if (total > MAX_UPSTREAM_BODY_BYTES) {
          req.destroy();
          reject(new Error('Upstream OAuth token response exceeded maximum size.'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        const rawBuf = Buffer.concat(chunks);
        const text = rawBuf.toString('utf8');
        rawBuf.fill(0);
        let data = null;
        try {
          data = text ? JSON.parse(text) : {};
        } catch {
          // GitHub fallback if Accept: application/json was ignored by a mock/proxy
          if (text.includes('=') && !text.trim().startsWith('<')) {
            data = Object.fromEntries(new URLSearchParams(text));
          } else {
            data = { raw: text.slice(0, 120) };
          }
        }
        resolve({ status, data });
      });
      res.on('error', reject);
    });

    req.on('timeout', () => {
      bodyBuf.fill(0);
      req.destroy(new Error('Upstream OAuth token exchange timed out.'));
    });
    req.on('error', err => {
      bodyBuf.fill(0);
      reject(err);
    });
    req.write(bodyBuf, () => {
      bodyBuf.fill(0);
    });
    req.end();
  });
}

function decodeJwtEmailHint(idToken) {
  try {
    const parts = String(idToken || '').split('.');
    if (parts.length !== 3) return '';
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return String((claims && (claims.email || claims.preferred_username || claims.upn)) || '').trim();
  } catch {
    return '';
  }
}

// ============================================================================
// In-Memory Bounded Per-IP Sliding-Window Rate Limiter (Zero Storage)
// ============================================================================

function createRateLimiter({ max = 60, windowMs = 60 * 1000 } = {}) {
  const buckets = new Map();
  return function allow(key, nowMs = Date.now()) {
    const k = String(key || 'unknown');
    if (buckets.size >= RATE_MAP_MAX && !buckets.has(k)) {
      for (const [bk, arr] of buckets.entries()) {
        const fresh = arr.filter(ts => nowMs - ts < windowMs);
        if (fresh.length) buckets.set(bk, fresh);
        else buckets.delete(bk);
      }
      if (buckets.size >= RATE_MAP_MAX) {
        const oldest = buckets.keys().next().value;
        if (oldest !== undefined) buckets.delete(oldest);
      }
    }
    const recent = (buckets.get(k) || []).filter(ts => nowMs - ts < windowMs);
    if (recent.length >= max) {
      buckets.set(k, recent);
      return false;
    }
    recent.push(nowMs);
    buckets.set(k, recent);
    return true;
  };
}

// ============================================================================
// Stateless OAuth Broker Factory
// ============================================================================

function createOAuthBroker({
  env = process.env,
  providersOverride = null,
  nowMs = () => Date.now(),
  rateLimitPerMin = 60,
  trustProxy = null,
  allowEphemeralStateSecret = false,
  log = (...args) => console.error('[oauth-broker]', ...args),
} = {}) {
  const e = env || {};
  const isTrustProxy = trustProxy !== null ? Boolean(trustProxy) : String(e.TRUST_PROXY || '') === '1';
  const publicUrl = String(e.OAUTH_BROKER_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  const allowedHosts = String(e.OAUTH_BROKER_ALLOWED_RETURN_HOSTS || '')
    .split(/[\s,]+/)
    .map(s => s.trim())
    .filter(Boolean);

  let stateSecret = String(e.OAUTH_BROKER_STATE_SECRET || '').trim();
  if (!stateSecret) {
    if (!allowEphemeralStateSecret && String(e.NODE_ENV || '').toLowerCase() === 'production') {
      throw new Error('OAUTH_BROKER_STATE_SECRET is required in production.');
    }
    stateSecret = crypto.randomBytes(32).toString('base64url');
  } else if (stateSecret.length < 16) {
    throw new Error('OAUTH_BROKER_STATE_SECRET must be at least 16 characters.');
  }

  function resolveProviderConfig(providerId) {
    const spec = PROVIDER_SPECS[providerId];
    if (!spec) return null;
    const ov = (providersOverride && providersOverride[providerId]) || {};
    const clientId = String(ov.clientId !== undefined ? ov.clientId : (e[spec.clientIdEnv] || '')).trim();
    const clientSecret = String(ov.clientSecret !== undefined ? ov.clientSecret : (e[spec.clientSecretEnv] || '')).trim();
    const tenant = providerId === 'microsoft_365'
      ? String(ov.tenant || e[spec.tenantEnv] || 'common').trim() || 'common'
      : '';
    const defaultAuthorizeUrl = providerId === 'microsoft_365'
      ? `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/authorize`
      : spec.authorizeUrl;
    const defaultTokenUrl = providerId === 'microsoft_365'
      ? `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`
      : spec.tokenUrl;
    return {
      ...spec,
      clientId,
      clientSecret,
      tenant,
      configured: Boolean(clientId && clientSecret),
      authorizeUrl: String(ov.authorizeUrl || defaultAuthorizeUrl).trim(),
      tokenUrl: String(ov.tokenUrl || defaultTokenUrl).trim(),
    };
  }

  function providerStatus() {
    const out = {};
    for (const id of SUPPORTED_PROVIDERS) {
      out[id] = Boolean(resolveProviderConfig(id)?.configured);
    }
    return out;
  }

  function clientIpOf(req) {
    const remote = String((req && req.socket && req.socket.remoteAddress) || 'unknown').replace(/^::ffff:/, '');
    if (isTrustProxy && (remote === '127.0.0.1' || remote === '::1')) {
      const fwd = String((req.headers && req.headers['x-forwarded-for']) || '').split(',')[0].trim();
      if (fwd) return fwd.replace(/^::ffff:/, '');
    }
    return remote;
  }

  function brokerOriginOf(req) {
    if (publicUrl) {
      try { return new URL(publicUrl).origin; } catch {}
    }
    const host = String((req.headers && req.headers.host) || '127.0.0.1').trim();
    const fwdProto = isTrustProxy
      ? String((req.headers && req.headers['x-forwarded-proto']) || '').split(',')[0].trim().toLowerCase()
      : '';
    const proto = (fwdProto === 'https' || fwdProto === 'http')
      ? fwdProto
      : (req.socket && req.socket.encrypted ? 'https' : 'http');
    return `${proto}://${host}`;
  }

  function sendJson(res, status, data) {
    if (res.writableEnded) return;
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      ...SECURITY_HEADERS,
    });
    res.end(JSON.stringify(data));
  }

  function sendRedirect(res, location) {
    if (res.writableEnded) return;
    res.writeHead(302, {
      Location: location,
      ...SECURITY_HEADERS,
    });
    res.end();
  }

  function readJsonBody(req, maxBytes = MAX_REFRESH_BODY_BYTES) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      req.on('data', chunk => {
        total += chunk.length;
        if (total > maxBytes) {
          req.destroy();
          reject(Object.assign(new Error('Request body too large.'), { status: 413 }));
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        const buf = Buffer.concat(chunks);
        const text = buf.toString('utf8').trim();
        buf.fill(0);
        if (!text) return resolve({});
        try { resolve(JSON.parse(text)); }
        catch { reject(Object.assign(new Error('Invalid JSON body.'), { status: 400 })); }
      });
      req.on('error', reject);
    });
  }

  const allowIp = createRateLimiter({ max: Math.max(5, Number(rateLimitPerMin) || 60), windowMs: 60 * 1000 });

  function buildAuthorizeUrl(cfg, { callbackUri, state, scopeMode, codeChallenge }) {
    const qs = new URLSearchParams();
    qs.set('client_id', cfg.clientId);
    qs.set('redirect_uri', callbackUri);
    qs.set('state', state);

    if (cfg.id === 'slack') {
      qs.set('scope', cfg.scopes.join(cfg.scopeSep));
    } else if (cfg.id === 'github') {
      const scopes = scopeMode === 'readonly' && Array.isArray(cfg.readonlyScopes) ? cfg.readonlyScopes : cfg.scopes;
      qs.set('scope', scopes.join(cfg.scopeSep));
    } else if (cfg.id === 'google_workspace') {
      qs.set('response_type', 'code');
      qs.set('access_type', 'offline');
      qs.set('prompt', 'consent');
      qs.set('include_granted_scopes', 'true');
      qs.set('scope', cfg.scopes.join(cfg.scopeSep));
      if (codeChallenge) {
        qs.set('code_challenge', codeChallenge);
        qs.set('code_challenge_method', 'S256');
      }
    } else if (cfg.id === 'microsoft_365') {
      qs.set('response_type', 'code');
      qs.set('response_mode', 'query');
      qs.set('prompt', 'consent');
      qs.set('scope', cfg.scopes.join(cfg.scopeSep));
      if (codeChallenge) {
        qs.set('code_challenge', codeChallenge);
        qs.set('code_challenge_method', 'S256');
      }
    }
    return `${cfg.authorizeUrl}?${qs.toString()}`;
  }

  function normalizeExchangedTokens(cfg, data, { scopeMode = 'default' } = {}) {
    if (!data || typeof data !== 'object') {
      throw new Error('Upstream OAuth provider returned an empty response.');
    }

    if (cfg.id === 'slack') {
      if (data.ok !== true || !data.access_token) {
        throw new Error(`Slack OAuth error: ${String(data.error || 'missing_access_token')}`);
      }
      const teamName = String((data.team && data.team.name) || '').trim();
      const teamId = String((data.team && data.team.id) || '').trim();
      return {
        provider: 'slack',
        botToken: String(data.access_token),
        accessToken: String(data.access_token),
        refreshToken: data.refresh_token ? String(data.refresh_token) : '',
        expiresIn: Number.isFinite(Number(data.expires_in)) ? Number(data.expires_in) : null,
        scope: String(data.scope || ''),
        tokenType: String(data.token_type || 'bot'),
        account: teamName || teamId || 'slack',
        meta: {
          teamId,
          teamName,
          botUserId: String(data.bot_user_id || ''),
          appId: String(data.app_id || ''),
        },
      };
    }

    if (cfg.id === 'github') {
      if (data.error || !data.access_token) {
        throw new Error(`GitHub OAuth error: ${String(data.error_description || data.error || 'missing_access_token')}`);
      }
      return {
        provider: 'github',
        token: String(data.access_token),
        accessToken: String(data.access_token),
        refreshToken: data.refresh_token ? String(data.refresh_token) : '',
        expiresIn: Number.isFinite(Number(data.expires_in)) ? Number(data.expires_in) : null,
        scope: String(data.scope || ''),
        tokenType: String(data.token_type || 'bearer'),
        account: '',
        meta: {
          scopeMode: scopeMode === 'readonly' ? 'readonly' : 'default',
        },
      };
    }

    if (cfg.id === 'google_workspace') {
      if (data.error || !data.access_token) {
        throw new Error(`Google OAuth error: ${String(data.error_description || data.error || 'missing_access_token')}`);
      }
      const emailHint = decodeJwtEmailHint(data.id_token);
      return {
        provider: 'google_workspace',
        accessToken: String(data.access_token),
        refreshToken: data.refresh_token ? String(data.refresh_token) : '',
        expiresIn: Number.isFinite(Number(data.expires_in)) ? Number(data.expires_in) : 3600,
        scope: String(data.scope || ''),
        tokenType: String(data.token_type || 'Bearer'),
        account: emailHint,
        meta: {
          email: emailHint || undefined,
        },
      };
    }

    if (cfg.id === 'microsoft_365') {
      if (data.error || !data.access_token) {
        throw new Error(`Microsoft 365 OAuth error: ${String(data.error_description || data.error || 'missing_access_token')}`);
      }
      const emailHint = decodeJwtEmailHint(data.id_token);
      return {
        provider: 'microsoft_365',
        accessToken: String(data.access_token),
        refreshToken: data.refresh_token ? String(data.refresh_token) : '',
        expiresIn: Number.isFinite(Number(data.expires_in)) ? Number(data.expires_in) : 3600,
        scope: String(data.scope || ''),
        tokenType: String(data.token_type || 'Bearer'),
        account: emailHint,
        meta: {
          tenantId: cfg.tenant || 'common',
          email: emailHint || undefined,
        },
      };
    }

    throw new Error(`Unsupported provider: ${cfg.id}`);
  }

  async function handleRequest(req, res) {
    const method = String(req.method || 'GET').toUpperCase();
    let u;
    try {
      const rawUrl = String(req.url || '/');
      u = new URL('http://broker' + (rawUrl.startsWith('/') ? rawUrl : '/' + rawUrl));
    } catch {
      return sendJson(res, 400, { error: 'Malformed request URL.' });
    }

    // 1. Health & Provider Availability Check (never exposes secrets)
    if (u.pathname === '/healthz' && (method === 'GET' || method === 'HEAD')) {
      const body = {
        ok: true,
        stateless: true,
        storage: 'none',
        providers: providerStatus(),
      };
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        ...SECURITY_HEADERS,
      });
      return res.end(method === 'HEAD' ? undefined : JSON.stringify(body));
    }

    const ip = clientIpOf(req);
    if (!allowIp(ip, nowMs())) {
      return sendJson(res, 429, { error: 'Rate limit exceeded. Slow down and retry.' });
    }

    // 2. GET /start/<provider>?return_to=...&hub_pub=...&nonce=...[&scope_mode=readonly]
    const startMatch = /^\/start\/([a-z0-9_]+)$/.exec(u.pathname);
    if (startMatch && method === 'GET') {
      const providerId = startMatch[1];
      const cfg = resolveProviderConfig(providerId);
      if (!cfg) {
        return sendJson(res, 404, { error: `Unknown OAuth provider: ${providerId}` });
      }
      if (!cfg.configured) {
        return sendJson(res, 503, { error: `Provider "${providerId}" is not configured on this broker.` });
      }

      const retCheck = validateReturnTo(u.searchParams.get('return_to') || '', { allowedHosts });
      if (!retCheck.ok) {
        return sendJson(res, 400, { error: retCheck.error, code: 'INVALID_RETURN_TO' });
      }
      const hubPub = String(u.searchParams.get('hub_pub') || '').trim();
      try {
        decodeX25519PublicKey(hubPub);
      } catch (e) {
        return sendJson(res, 400, { error: e.message, code: 'INVALID_HUB_PUB' });
      }
      const nonce = String(u.searchParams.get('nonce') || '').trim();
      if (!validateNonce(nonce)) {
        return sendJson(res, 400, { error: 'Invalid or missing nonce (expected 16-128 base64url chars).', code: 'INVALID_NONCE' });
      }

      const rawScopeMode = String(u.searchParams.get('scope_mode') || 'default').trim().toLowerCase();
      const scopeMode = rawScopeMode === 'readonly' ? 'readonly' : 'default';

      const iat = Math.floor(nowMs() / 1000);
      const exp = iat + STATE_TTL_SEC;
      let codeChallenge = '';
      let wrappedPkce = '';
      if (cfg.usePkce) {
        const verifier = crypto.randomBytes(32).toString('base64url');
        codeChallenge = crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url');
        wrappedPkce = wrapStatelessPkce(verifier, stateSecret);
      }

      const statePayload = {
        v: STATE_VERSION,
        provider: providerId,
        return_to: retCheck.url,
        hub_pub: hubPub,
        nonce,
        scope_mode: scopeMode,
        iat,
        exp,
        jti: crypto.randomBytes(12).toString('base64url'),
        ...(wrappedPkce ? { pkce: wrappedPkce } : {}),
      };
      const signedState = signStateToken(statePayload, stateSecret);
      const callbackUri = `${brokerOriginOf(req)}/callback/${encodeURIComponent(providerId)}`;
      const authorizeUrl = buildAuthorizeUrl(cfg, {
        callbackUri,
        state: signedState,
        scopeMode,
        codeChallenge,
      });
      return sendRedirect(res, authorizeUrl);
    }

    // 3. GET /callback/<provider>?code=...&state=...
    const cbMatch = /^\/callback\/([a-z0-9_]+)$/.exec(u.pathname);
    if (cbMatch && method === 'GET') {
      const providerId = cbMatch[1];
      const cfg = resolveProviderConfig(providerId);
      if (!cfg) {
        return sendJson(res, 404, { error: `Unknown OAuth provider: ${providerId}` });
      }
      if (!cfg.configured) {
        return sendJson(res, 503, { error: `Provider "${providerId}" is not configured on this broker.` });
      }

      // ALWAYS verify signed state + TTL + return_to BEFORE trusting anything or redirecting!
      const stateCheck = verifyStateToken(u.searchParams.get('state') || '', stateSecret, {
        expectedProvider: providerId,
        nowSec: Math.floor(nowMs() / 1000),
        allowedHosts,
      });
      if (!stateCheck.ok) {
        return sendJson(res, 400, { error: stateCheck.error, code: stateCheck.code });
      }
      const st = stateCheck.payload;

      const upstreamErr = String(u.searchParams.get('error') || '').trim();
      if (upstreamErr) {
        const desc = String(u.searchParams.get('error_description') || upstreamErr).slice(0, 300);
        const frag = new URLSearchParams({
          error: upstreamErr.slice(0, 80),
          error_description: desc,
          provider: providerId,
          nonce: st.nonce,
        }).toString();
        return sendRedirect(res, `${st.return_to}#${frag}`);
      }

      const code = String(u.searchParams.get('code') || '').trim();
      if (!code || code.length > 4096) {
        return sendJson(res, 400, { error: 'Missing or invalid authorization code.', code: 'MISSING_CODE' });
      }

      const callbackUri = `${brokerOriginOf(req)}/callback/${encodeURIComponent(providerId)}`;
      const form = {
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret,
        code,
        redirect_uri: callbackUri,
      };
      if (providerId === 'google_workspace' || providerId === 'microsoft_365') {
        form.grant_type = 'authorization_code';
        if (providerId === 'microsoft_365') {
          form.scope = cfg.scopes.join(cfg.scopeSep);
        }
        if (st.pkce) {
          try {
            form.code_verifier = unwrapStatelessPkce(st.pkce, stateSecret);
          } catch {
            return sendJson(res, 400, { error: 'Corrupt PKCE state.', code: 'STATE_MALFORMED' });
          }
        }
      }

      let exchanged;
      try {
        const upstream = await postFormUpstream(cfg.tokenUrl, form);
        if (upstream.status < 200 || upstream.status >= 300) {
          const msg = (upstream.data && (upstream.data.error_description || upstream.data.error)) || `HTTP ${upstream.status}`;
          throw new Error(`Upstream token exchange failed (${upstream.status}): ${String(msg).slice(0, 160)}`);
        }
        exchanged = normalizeExchangedTokens(cfg, upstream.data, { scopeMode: st.scope_mode });
      } catch (err) {
        const frag = new URLSearchParams({
          error: 'token_exchange_failed',
          error_description: String((err && err.message) || 'Upstream token exchange failed.').slice(0, 300),
          provider: providerId,
          nonce: st.nonce,
        }).toString();
        return sendRedirect(res, `${st.return_to}#${frag}`);
      }

      // Immediately encrypt tokens to the requesting Hub's ephemeral X25519 public key.
      // AAD binds provider + nonce + return_to so ciphertext cannot be replayed across contexts.
      const aad = `${providerId}|${st.nonce}|${st.return_to}`;
      const envelopeB64 = encryptTokenEnvelope({
        hubPubB64: st.hub_pub,
        provider: providerId,
        nonce: st.nonce,
        aad,
        payload: exchanged,
      });

      return sendRedirect(res, `${st.return_to}#envelope=${envelopeB64}`);
    }

    // 4. POST /refresh/<provider> — Stateless encrypted token refresh for expiring OAuth tokens
    const refMatch = /^\/refresh\/([a-z0-9_]+)$/.exec(u.pathname);
    if (refMatch && method === 'POST') {
      const providerId = refMatch[1];
      const cfg = resolveProviderConfig(providerId);
      if (!cfg) {
        return sendJson(res, 404, { error: `Unknown OAuth provider: ${providerId}` });
      }
      if (!cfg.configured) {
        return sendJson(res, 503, { error: `Provider "${providerId}" is not configured on this broker.` });
      }

      let body;
      try {
        body = await readJsonBody(req, MAX_REFRESH_BODY_BYTES);
      } catch (e) {
        return sendJson(res, e.status || 400, { error: e.message });
      }
      const refreshToken = String(body.refresh_token || '').trim();
      const hubPub = String(body.hub_pub || '').trim();
      const nonce = String(body.nonce || '').trim();
      if (!refreshToken || refreshToken.length > 8192) {
        return sendJson(res, 400, { error: 'refresh_token is required.' });
      }
      if (!validateNonce(nonce)) {
        return sendJson(res, 400, { error: 'Valid nonce (16-128 base64url chars) is required.' });
      }
      try {
        decodeX25519PublicKey(hubPub);
      } catch (e) {
        return sendJson(res, 400, { error: e.message });
      }

      const form = {
        grant_type: 'refresh_token',
        client_id: cfg.clientId,
        client_secret: cfg.clientSecret,
        refresh_token: refreshToken,
      };
      if (providerId === 'microsoft_365') {
        form.scope = String(body.scope || cfg.scopes.join(cfg.scopeSep));
      }

      try {
        const upstream = await postFormUpstream(cfg.tokenUrl, form);
        if (upstream.status < 200 || upstream.status >= 300) {
          const msg = (upstream.data && (upstream.data.error_description || upstream.data.error)) || `HTTP ${upstream.status}`;
          return sendJson(res, 502, { error: `Upstream refresh failed: ${String(msg).slice(0, 160)}` });
        }
        const normalized = normalizeExchangedTokens(cfg, upstream.data);
        const aad = `refresh|${providerId}|${nonce}`;
        const envelopeB64 = encryptTokenEnvelope({
          hubPubB64: hubPub,
          provider: providerId,
          nonce,
          aad,
          payload: normalized,
        });
        return sendJson(res, 200, { ok: true, envelope: envelopeB64 });
      } catch (e) {
        return sendJson(res, 502, { error: String((e && e.message) || 'Upstream refresh error.').slice(0, 200) });
      }
    }

    return sendJson(res, 404, { error: 'Not found.' });
  }

  const server = http.createServer((req, res) => {
    Promise.resolve(handleRequest(req, res)).catch(() => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'Internal broker error.' });
      } else {
        try { res.end(); } catch {}
      }
    });
  });
  server.requestTimeout = 20000;
  server.headersTimeout = 10000;
  server.keepAliveTimeout = 5000;

  function listen(port = Number(e.PORT || 8792), host = String(e.HOST || '127.0.0.1')) {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.removeListener('error', reject);
        const addr = server.address();
        resolve({
          host: addr.address,
          port: addr.port,
          url: `http://${addr.address === '::' ? '127.0.0.1' : addr.address}:${addr.port}`,
        });
      });
    });
  }

  function close() {
    return new Promise(resolve => {
      server.close(() => resolve());
      if (typeof server.closeIdleConnections === 'function') {
        server.closeIdleConnections();
      }
    });
  }

  return {
    server,
    handleRequest,
    listen,
    close,
    providerStatus,
    log,
  };
}

if (require.main === module) {
  const broker = createOAuthBroker({ env: process.env });
  const port = Number(process.env.PORT || 8792);
  const host = String(process.env.HOST || '127.0.0.1');
  broker.listen(port, host).then(info => {
    const st = broker.providerStatus();
    const summary = SUPPORTED_PROVIDERS.map(p => `${p}=${st[p] ? 'on' : 'off'}`).join(' ');
    console.log(`[oauth-broker] listening on ${info.url} (stateless, zero-storage; ${summary})`);
  }).catch(err => {
    console.error('[oauth-broker] fatal startup error:', err.message);
    process.exit(1);
  });
  const stop = () => broker.close().then(() => process.exit(0));
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

module.exports = {
  ENVELOPE_VERSION,
  ENVELOPE_ALG,
  STATE_VERSION,
  STATE_TTL_SEC,
  CALLBACK_PATH_SUFFIX,
  SUPPORTED_PROVIDERS,
  SUPPORTED_PROVIDER_SET,
  PROVIDER_SPECS,
  generateEphemeralX25519KeyPair,
  decodeX25519PublicKey,
  encryptTokenEnvelope,
  parseEnvelopeHeader,
  decryptTokenEnvelope,
  validateReturnTo,
  validateNonce,
  signStateToken,
  verifyStateToken,
  createOAuthBroker,
};
