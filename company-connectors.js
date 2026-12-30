'use strict';
// company-connectors.js — Official OAuth/API Company Connectors & Signed Inbound Webhooks (design/126).
//
// ZERO `fs`, ZERO `child_process`, ZERO browser-scraping hacks!
// Uses ONLY official REST/GraphQL/OAuth2 APIs and cryptographically verified webhooks:
//   - Slack App (Official): Bot OAuth (`xoxb-`), public/selected channel & thread polling,
//     Events API webhook (`X-Slack-Signature` + 5-min replay guard + `url_verification`),
//     and `chat.postMessage` approval/summary posting.
//   - GitHub App / Org API (Official): Org/repo issues, PRs, comments, reviews, CI failures,
//     plus `X-Hub-Signature-256` timing-safe HMAC webhook verification.
//   - Google Workspace (Official OAuth2 & Service Account RS256 JWT): Shared team Gmail inbox,
//     shared Calendar events, shared Drive change feed, plus reusable personal OAuth2 helpers.
//   - Microsoft 365 (Official Graph OAuth2): Shared mailbox & calendar messages.
//   - Linear (Official GraphQL API + `Linear-Signature` HMAC webhook).
//   - Jira (Official REST API + HMAC-SHA256 webhook).

const crypto = require('node:crypto');
const S = require('./signals.js');
const D = require('./signal-dedupe.js');
const OAuthBroker = require('./anywhere/oauth-broker.js');

const COMPANY_CONNECTOR_KINDS = Object.freeze([
  'slack',
  'github',
  'google_workspace',
  'microsoft_365',
  'linear',
  'jira',
]);
const COMPANY_CONNECTOR_KIND_SET = new Set(COMPANY_CONNECTOR_KINDS);

const KIND_ALIASES = Object.freeze({
  google: 'google_workspace',
  gworkspace: 'google_workspace',
  gmail: 'google_workspace',
  microsoft: 'microsoft_365',
  m365: 'microsoft_365',
  o365: 'microsoft_365',
  outlook: 'microsoft_365',
});

// Secret fields persisted ONLY in the hub's AES-256-GCM vault (NEVER plaintext JSON or API replies).
const COMPANY_SECRET_KEYS = Object.freeze([
  'botToken',
  'signingSecret',
  'token',
  'webhookSecret',
  'apiKey',
  'apiToken',
  'accessToken',
  'refreshToken',
  'clientSecret',
  'privateKey',
  'serviceAccountKey',
]);
const COMPANY_SECRET_KEY_SET = new Set(COMPANY_SECRET_KEYS);

const WEBHOOK_REPLAY_WINDOW_SEC = 300; // 5-minute replay guard

function normalizeCompanyConnectorKind(raw) {
  const k = S.cleanStr(raw || '', 40).toLowerCase();
  const mapped = KIND_ALIASES[k] || k;
  if (!COMPANY_CONNECTOR_KIND_SET.has(mapped)) {
    throw S.fail(`Unsupported company connector kind: ${raw || '(empty)'}. Supported: ${COMPANY_CONNECTOR_KINDS.join(', ')}`);
  }
  return mapped;
}

function maskSecretValue(raw) {
  const s = String(raw || '');
  if (!s) return '';
  if (s.length <= 8) return '••••••••';
  return '••••' + s.slice(-4);
}

function isMaskedPlaceholder(v) {
  return typeof v === 'string' && v.startsWith('••••');
}

// Split incoming connector config into { publicConfig, secretUpdates, clearSecrets }.
function splitConnectorConfigSecrets(rawConfig = {}) {
  const publicConfig = {};
  const secretUpdates = {};
  const clearSecrets = [];
  const cfg = rawConfig && typeof rawConfig === 'object' ? rawConfig : {};
  for (const [k, v] of Object.entries(cfg)) {
    if (k.endsWith('Set') && COMPANY_SECRET_KEY_SET.has(k.slice(0, -3))) continue;
    if (COMPANY_SECRET_KEY_SET.has(k)) {
      if (v === null) {
        clearSecrets.push(k);
      } else if (typeof v === 'string' && v.trim() && !isMaskedPlaceholder(v)) {
        secretUpdates[k] = v.trim();
      }
      // Empty string or masked placeholder keeps existing vault value untouched
    } else {
      publicConfig[k] = v;
    }
  }
  return { publicConfig, secretUpdates, clearSecrets };
}

function normalizeGroups(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const g of raw) {
    const s = String(g || '').trim().toLowerCase().replace(/[^a-z0-9_.-]/g, '').slice(0, 48);
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

function normalizeProjectMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = S.cleanStr(k, 160).toLowerCase();
    const val = S.cleanStr(v, 120);
    if (key && val) out[key] = val;
  }
  return out;
}

function normalizeChannelGroups(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = S.cleanStr(k, 160).toLowerCase();
    const groups = normalizeGroups(Array.isArray(v) ? v : String(v || '').split(','));
    if (key && groups.length) out[key] = groups;
  }
  return out;
}

function mapToTeamProject(connector, { channelOrRepo = '', signal = null, projectNames = [] } = {}) {
  const cfg = (connector && connector.config) || {};
  const map = normalizeProjectMap(cfg.projectMap);
  const candidates = [
    channelOrRepo,
    String(channelOrRepo || '').replace(/^#/, ''),
    '#' + String(channelOrRepo || '').replace(/^#/, ''),
    signal && signal.channel,
    signal && signal.raw && signal.raw.repo,
    signal && signal.raw && signal.raw.channelId,
    signal && signal.raw && signal.raw.teamKey,
    signal && signal.raw && signal.raw.projectKey,
    signal && signal.account,
  ].filter(Boolean).map(s => String(s).trim().toLowerCase());

  for (const c of candidates) {
    if (map[c]) return [map[c]];
  }
  // Wildcard prefix matching in projectMap (e.g. "acme/*": "core")
  for (const [pat, proj] of Object.entries(map)) {
    if (!pat.includes('*')) continue;
    const escaped = pat.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    try {
      const re = new RegExp('^' + escaped + '$', 'i');
      if (candidates.some(c => re.test(c))) return [proj];
    } catch {}
  }
  if (signal && Array.isArray(projectNames) && projectNames.length) {
    const struct = S.matchStructuredProjects(signal, { projectNames });
    if (struct.length) return struct;
  }
  if (connector && connector.defaultProject) return [connector.defaultProject];
  return [];
}

function resolveAllowedGroups(connector, { channelOrRepo = '', channelId = '' } = {}) {
  const cfg = (connector && connector.config) || {};
  const overrides = normalizeChannelGroups(cfg.channelGroups);
  const keys = [
    channelOrRepo,
    String(channelOrRepo || '').replace(/^#/, ''),
    '#' + String(channelOrRepo || '').replace(/^#/, ''),
    channelId,
  ].filter(Boolean).map(s => String(s).trim().toLowerCase());
  for (const k of keys) {
    if (overrides[k] && overrides[k].length) return [...overrides[k]];
  }
  return normalizeGroups(connector && connector.allowedGroups);
}

// ---- Timing-Safe HMAC & Replay Protection ----------------------------------

function timingSafeStrEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function getHeader(headers, name) {
  if (!headers || typeof headers !== 'object') return '';
  const want = String(name || '').toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (String(k).toLowerCase() === want) {
      return Array.isArray(v) ? String(v[0] || '') : String(v || '');
    }
  }
  return '';
}

function verifySlackSignature({ signingSecret, headers, rawBody, nowMs = Date.now(), maxSkewSec = WEBHOOK_REPLAY_WINDOW_SEC } = {}) {
  const secret = String(signingSecret || '').trim();
  if (!secret) return { ok: false, reason: 'Slack signing secret is not configured.' };
  const sig = getHeader(headers, 'x-slack-signature').trim();
  const tsRaw = getHeader(headers, 'x-slack-request-timestamp').trim();
  if (!sig || !tsRaw) return { ok: false, reason: 'Missing X-Slack-Signature or X-Slack-Request-Timestamp header.' };
  if (!/^\d+$/.test(tsRaw)) return { ok: false, reason: 'Invalid X-Slack-Request-Timestamp header.' };
  const tsSec = Number(tsRaw);
  const nowSec = Math.floor(nowMs / 1000);
  if (Math.abs(nowSec - tsSec) > maxSkewSec) {
    return { ok: false, reason: 'Slack webhook timestamp outside 5-minute replay window.', replayRejected: true };
  }
  const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || '');
  const base = `v0:${tsRaw}:${bodyStr}`;
  const expected = 'v0=' + crypto.createHmac('sha256', secret).update(base, 'utf8').digest('hex');
  if (!timingSafeStrEqual(sig, expected)) {
    return { ok: false, reason: 'Invalid Slack HMAC signature.' };
  }
  return { ok: true, tsSec };
}

function verifyGithubSignature({ webhookSecret, headers, rawBody } = {}) {
  const secret = String(webhookSecret || '').trim();
  if (!secret) return { ok: false, reason: 'GitHub webhook secret is not configured.' };
  const sig = getHeader(headers, 'x-hub-signature-256').trim();
  if (!sig || !sig.startsWith('sha256=')) {
    return { ok: false, reason: 'Missing or malformed X-Hub-Signature-256 header.' };
  }
  const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody || ''), 'utf8');
  const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(bodyBuf).digest('hex');
  if (!timingSafeStrEqual(sig.toLowerCase(), expected.toLowerCase())) {
    return { ok: false, reason: 'Invalid GitHub webhook signature.' };
  }
  return { ok: true, deliveryId: getHeader(headers, 'x-github-delivery').trim() };
}

function verifyLinearSignature({ webhookSecret, headers, rawBody, nowMs = Date.now(), maxSkewSec = WEBHOOK_REPLAY_WINDOW_SEC } = {}) {
  const secret = String(webhookSecret || '').trim();
  if (!secret) return { ok: false, reason: 'Linear webhook secret is not configured.' };
  const rawSig = getHeader(headers, 'linear-signature').trim();
  if (!rawSig) return { ok: false, reason: 'Missing Linear-Signature header.' };
  const sig = rawSig.toLowerCase().replace(/^sha256=/, '');
  const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody || ''), 'utf8');
  const expected = crypto.createHmac('sha256', secret).update(bodyBuf).digest('hex');
  if (!timingSafeStrEqual(sig, expected)) {
    return { ok: false, reason: 'Invalid Linear HMAC signature.' };
  }
  // Linear payloads carry `webhookTimestamp` (ms epoch) — enforce replay guard when present
  try {
    const parsed = JSON.parse(bodyBuf.toString('utf8'));
    if (parsed && parsed.webhookTimestamp != null) {
      const tsMs = Number(parsed.webhookTimestamp);
      if (!Number.isFinite(tsMs) || Math.abs(nowMs - tsMs) > maxSkewSec * 1000) {
        return { ok: false, reason: 'Linear webhookTimestamp outside 5-minute replay window.', replayRejected: true };
      }
    }
  } catch {}
  return { ok: true };
}

function verifyJiraSignature({ webhookSecret, headers, rawBody } = {}) {
  const secret = String(webhookSecret || '').trim();
  if (!secret) return { ok: false, reason: 'Jira webhook secret is not configured.' };
  const rawSig = (getHeader(headers, 'x-hub-signature') || getHeader(headers, 'x-jira-signature') || '').trim();
  if (!rawSig) return { ok: false, reason: 'Missing Jira webhook signature header.' };
  const sig = rawSig.toLowerCase().replace(/^sha256=/, '');
  const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody || ''), 'utf8');
  const expected = crypto.createHmac('sha256', secret).update(bodyBuf).digest('hex');
  if (!timingSafeStrEqual(sig, expected)) {
    return { ok: false, reason: 'Invalid Jira HMAC signature.' };
  }
  return { ok: true };
}

// ---- Polite Rate-Limit-Aware HTTP Client -----------------------------------

function parseRetryAfterMs(headerVal, maxDelayMs = 5000) {
  const s = String(headerVal || '').trim();
  if (!s) return Math.min(1000, maxDelayMs);
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    return Math.max(0, Math.min(maxDelayMs, Math.round(Number(s) * 1000)));
  }
  const dateMs = Date.parse(s);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, Math.min(maxDelayMs, dateMs - Date.now()));
  }
  return Math.min(1000, maxDelayMs);
}

function isBlockedMetadataHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if ([
    '169.254.169.254', '169.254.170.2', '169.254.169.253',
    '100.100.100.200', 'metadata.google.internal', 'metadata.goog',
    'metadata.azure.internal', 'fd00:ec2::254',
  ].includes(h)) return true;
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(h) || /^::ffff:169\.254\./.test(h) || /^::ffff:a9fe:/.test(h) || /^fe[89ab][0-9a-f]:/.test(h)) return true;
  return false;
}

function assertSafeConnectorUrl(rawUrl, { expectedOrigin = null } = {}) {
  let u;
  try { u = new URL(String(rawUrl || '').trim()); } catch {
    throw Object.assign(new Error('Invalid connector API URL.'), { status: 400, code: 'INVALID_CONNECTOR_URL' });
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw Object.assign(new Error(`Disallowed connector URL scheme "${u.protocol}".`), { status: 400, code: 'SSRF_BLOCKED' });
  }
  if (u.username || u.password) {
    throw Object.assign(new Error('Connector URL must not contain embedded credentials.'), { status: 400, code: 'INVALID_CONNECTOR_URL' });
  }
  if (isBlockedMetadataHost(u.hostname)) {
    throw Object.assign(new Error(`Blocked connector target address "${u.hostname}" (cloud metadata / link-local).`), { status: 400, code: 'SSRF_BLOCKED' });
  }
  if (expectedOrigin && u.origin !== expectedOrigin) {
    throw Object.assign(
      new Error(`Refusing cross-origin pagination/API URL "${u.origin}" (expected "${expectedOrigin}").`),
      { status: 403, code: 'CROSS_ORIGIN_BLOCKED' }
    );
  }
  return u;
}

async function apiFetch(url, {
  method = 'GET',
  headers = {},
  body = null,
  timeoutMs = 20000,
  maxRetries = 2,
  maxRetryDelayMs = 5000,
  expectedOrigin = null,
  fetchImpl = globalThis.fetch,
  sleepImpl = ms => new Promise(r => setTimeout(r, ms)),
} = {}) {
  assertSafeConnectorUrl(url, { expectedOrigin });
  let attempt = 0;
  let rateLimitedCount = 0;
  while (true) {
    const res = await fetchImpl(url, {
      method,
      redirect: 'manual',
      headers: {
        'User-Agent': 'Chattering-Team-Connectors/1.0',
        Accept: 'application/json',
        ...headers,
      },
      body: body != null ? (typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (res && (res.type === 'opaqueredirect' || (Number(res.status) >= 300 && Number(res.status) < 400))) {
      const safeUrl = String(url).split('?')[0];
      throw Object.assign(
        new Error(`${safeUrl} answered HTTP ${res.status || 302} redirect; redirects are disabled to prevent token exfiltration and SSRF.`),
        { status: 502, code: 'REDIRECT_BLOCKED' }
      );
    }

    if ((res.status === 429 || res.status === 503) && attempt < maxRetries) {
      rateLimitedCount++;
      attempt++;
      const delayMs = parseRetryAfterMs(res.headers && res.headers.get && res.headers.get('retry-after'), maxRetryDelayMs);
      if (delayMs > 0) await sleepImpl(delayMs);
      continue;
    }

    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch {}

    if (!res.ok) {
      const errDetail = (json && (json.message || json.error_description || (typeof json.error === 'string' ? json.error : json.error && json.error.message)))
        || text.slice(0, 200)
        || `HTTP ${res.status}`;
      // Strip URL query strings so sensitive query params never appear in error messages
      const safeUrl = String(url).split('?')[0];
      throw Object.assign(new Error(`${safeUrl} failed (${res.status}): ${errDetail}`), {
        status: res.status,
        rateLimited: res.status === 429,
        retryAfter: res.headers && res.headers.get ? res.headers.get('retry-after') : null,
      });
    }

    return { data: json, headers: res.headers, status: res.status, rateLimitedCount };
  }
}

// ---- Reusable OAuth2 & Google Service Account RS256 Helpers ----------------

function buildGoogleOAuthAuthorizeUrl({
  clientId,
  redirectUri,
  scopes = [
    'https://www.googleapis.com/auth/gmail.readonly',
    'https://www.googleapis.com/auth/calendar.readonly',
    'https://www.googleapis.com/auth/drive.metadata.readonly',
  ],
  state = '',
  loginHint = '',
  authorizeEndpoint = 'https://accounts.google.com/o/oauth2/v2/auth',
} = {}) {
  if (!clientId || !redirectUri) throw S.fail('clientId and redirectUri are required for Google OAuth');
  const qs = new URLSearchParams({
    client_id: String(clientId),
    redirect_uri: String(redirectUri),
    response_type: 'code',
    access_type: 'offline',
    prompt: 'consent',
    scope: (Array.isArray(scopes) ? scopes : [scopes]).join(' '),
    ...(state ? { state: String(state) } : {}),
    ...(loginHint ? { login_hint: String(loginHint) } : {}),
  });
  return `${authorizeEndpoint}?${qs.toString()}`;
}

async function exchangeOAuthCode({
  tokenUri,
  clientId,
  clientSecret,
  code,
  redirectUri,
  fetchOpts = {},
} = {}) {
  if (!tokenUri || !clientId || !clientSecret || !code || !redirectUri) {
    throw S.fail('tokenUri, clientId, clientSecret, code, and redirectUri are required');
  }
  const { data } = await apiFetch(tokenUri, {
    ...fetchOpts,
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: String(clientId),
      client_secret: String(clientSecret),
      code: String(code),
      redirect_uri: String(redirectUri),
    }).toString(),
  });
  return {
    accessToken: String((data && data.access_token) || ''),
    refreshToken: String((data && data.refresh_token) || ''),
    expiresIn: Number((data && data.expires_in) || 3600),
    scope: String((data && data.scope) || ''),
    tokenType: String((data && data.token_type) || 'Bearer'),
  };
}

async function refreshOAuthToken({
  tokenUri,
  clientId,
  clientSecret,
  refreshToken,
  scope = '',
  fetchOpts = {},
} = {}) {
  const form = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: String(clientId),
    client_secret: String(clientSecret),
    refresh_token: String(refreshToken),
  });
  if (scope) form.set('scope', String(scope));
  const { data } = await apiFetch(tokenUri, {
    ...fetchOpts,
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  });
  if (!data || !data.access_token) throw new Error('OAuth token refresh returned no access_token');
  return {
    accessToken: String(data.access_token),
    expiresAt: Date.now() + Math.max(60, Number(data.expires_in) || 3600) * 1000,
  };
}

async function fetchClientCredentialsToken({
  tokenUri,
  clientId,
  clientSecret,
  scope = 'https://graph.microsoft.com/.default',
  fetchOpts = {},
} = {}) {
  const { data } = await apiFetch(tokenUri, {
    ...fetchOpts,
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: String(clientId),
      client_secret: String(clientSecret),
      scope: String(scope),
    }).toString(),
  });
  if (!data || !data.access_token) throw new Error('OAuth client_credentials grant returned no access_token');
  return {
    accessToken: String(data.access_token),
    expiresAt: Date.now() + Math.max(60, Number(data.expires_in) || 3600) * 1000,
  };
}

function base64UrlJson(obj) {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}

function mintGoogleServiceAccountJwt({
  serviceAccountEmail,
  privateKeyPem,
  scopes,
  subjectEmail = '',
  tokenUri = 'https://oauth2.googleapis.com/token',
  nowSec = Math.floor(Date.now() / 1000),
} = {}) {
  const header = base64UrlJson({ alg: 'RS256', typ: 'JWT' });
  const claim = base64UrlJson({
    iss: String(serviceAccountEmail),
    scope: (Array.isArray(scopes) ? scopes : [scopes]).join(' '),
    aud: String(tokenUri),
    iat: nowSec,
    exp: nowSec + 3600,
    ...(subjectEmail ? { sub: String(subjectEmail) } : {}),
  });
  const signingInput = `${header}.${claim}`;
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(signingInput, 'utf8');
  const signature = signer.sign(String(privateKeyPem)).toString('base64url');
  return `${signingInput}.${signature}`;
}

function isAccessTokenFresh(secrets, cfg) {
  if (!secrets || !secrets.accessToken) return false;
  if (!cfg || !cfg.accessTokenExpiresAt) return true;
  const expMs = Date.parse(String(cfg.accessTokenExpiresAt));
  if (!Number.isFinite(expMs)) return true;
  return expMs > Date.now() + 60 * 1000;
}

async function refreshViaOAuthBroker({
  brokerUrl,
  provider,
  refreshToken,
  scope = '',
  fetchOpts = {},
} = {}) {
  const base = String(brokerUrl || '').trim().replace(/\/+$/, '');
  if (!base || !provider || !refreshToken) {
    throw new Error('brokerUrl, provider, and refreshToken are required for stateless OAuth broker refresh.');
  }
  const ephem = OAuthBroker.generateEphemeralX25519KeyPair();
  const nonce = crypto.randomBytes(24).toString('base64url');
  const { data } = await apiFetch(`${base}/refresh/${encodeURIComponent(provider)}`, {
    ...fetchOpts,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: {
      refresh_token: String(refreshToken),
      hub_pub: ephem.publicKeyB64,
      nonce,
      ...(scope ? { scope: String(scope) } : {}),
    },
  });
  if (!data || !data.envelope) {
    throw new Error('OAuth broker refresh returned no encrypted envelope.');
  }
  const payload = OAuthBroker.decryptTokenEnvelope({
    envelopeB64: data.envelope,
    privateKey: ephem.privateKey,
    hubPubB64: ephem.publicKeyB64,
    expectedProvider: provider,
    expectedNonce: nonce,
    expectedAad: `refresh|${provider}|${nonce}`,
  });
  if (!payload || !payload.accessToken) {
    throw new Error('Decrypted OAuth broker refresh payload contained no accessToken.');
  }
  const expiresIn = Number(payload.expiresIn) || 3600;
  return {
    accessToken: String(payload.accessToken),
    refreshToken: payload.refreshToken ? String(payload.refreshToken) : '',
    expiresAt: Date.now() + Math.max(60, expiresIn) * 1000,
    scope: String(payload.scope || ''),
  };
}

async function resolveGoogleAccessToken(connector, secrets, opts = {}) {
  const cfg = connector.config || {};
  const tokenUri = String(cfg.tokenUri || 'https://oauth2.googleapis.com/token').trim();
  const fetchOpts = opts.fetchOpts || {};
  if (isAccessTokenFresh(secrets, cfg)) return String(secrets.accessToken);

  if (secrets.refreshToken && cfg.clientId && secrets.clientSecret) {
    const r = await refreshOAuthToken({
      tokenUri,
      clientId: cfg.clientId,
      clientSecret: secrets.clientSecret,
      refreshToken: secrets.refreshToken,
      fetchOpts,
    });
    if (typeof opts.onTokenRefreshed === 'function') {
      try { opts.onTokenRefreshed(r); } catch {}
    }
    return r.accessToken;
  }

  if (secrets.refreshToken && cfg.oauthBrokerUrl) {
    const r = await refreshViaOAuthBroker({
      brokerUrl: cfg.oauthBrokerUrl,
      provider: 'google_workspace',
      refreshToken: secrets.refreshToken,
      fetchOpts,
    });
    if (typeof opts.onTokenRefreshed === 'function') {
      try { opts.onTokenRefreshed(r); } catch {}
    }
    return r.accessToken;
  }

  if (secrets.accessToken) return String(secrets.accessToken);

  let saEmail = String(cfg.serviceAccountEmail || '').trim();
  let saKey = String(secrets.privateKey || '').trim();
  if (secrets.serviceAccountKey) {
    try {
      const parsed = JSON.parse(secrets.serviceAccountKey);
      if (!saEmail && parsed.client_email) saEmail = String(parsed.client_email);
      if (!saKey && parsed.private_key) saKey = String(parsed.private_key);
    } catch {}
  }
  if (saEmail && saKey) {
    const scopes = Array.isArray(cfg.scopes) && cfg.scopes.length
      ? cfg.scopes
      : [
          'https://www.googleapis.com/auth/gmail.readonly',
          'https://www.googleapis.com/auth/calendar.readonly',
          'https://www.googleapis.com/auth/drive.metadata.readonly',
        ];
    const assertion = mintGoogleServiceAccountJwt({
      serviceAccountEmail: saEmail,
      privateKeyPem: saKey,
      scopes,
      subjectEmail: cfg.sharedEmail || cfg.subjectEmail || '',
      tokenUri,
    });
    const { data } = await apiFetch(tokenUri, {
      ...fetchOpts,
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }).toString(),
    });
    if (!data || !data.access_token) throw new Error('Google Service Account token exchange returned no access_token');
    return String(data.access_token);
  }
  throw new Error('Google Workspace connector requires OAuth (accessToken or refreshToken + clientId + clientSecret / Rockfrog OAuth broker) or Service Account credentials.');
}

async function resolveMicrosoftAccessToken(connector, secrets, opts = {}) {
  const cfg = connector.config || {};
  const tenant = String(cfg.tenantId || 'common').trim();
  const tokenUri = String(cfg.tokenUri || `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`).trim();
  const fetchOpts = opts.fetchOpts || {};
  if (isAccessTokenFresh(secrets, cfg)) return String(secrets.accessToken);
  if (secrets.refreshToken && cfg.clientId && secrets.clientSecret) {
    const r = await refreshOAuthToken({
      tokenUri,
      clientId: cfg.clientId,
      clientSecret: secrets.clientSecret,
      refreshToken: secrets.refreshToken,
      scope: cfg.scope || 'https://graph.microsoft.com/Mail.Read https://graph.microsoft.com/Calendars.Read offline_access',
      fetchOpts,
    });
    if (typeof opts.onTokenRefreshed === 'function') {
      try { opts.onTokenRefreshed(r); } catch {}
    }
    return r.accessToken;
  }
  if (secrets.refreshToken && cfg.oauthBrokerUrl) {
    const r = await refreshViaOAuthBroker({
      brokerUrl: cfg.oauthBrokerUrl,
      provider: 'microsoft_365',
      refreshToken: secrets.refreshToken,
      scope: cfg.scope || 'offline_access Mail.Read Calendars.Read Files.Read.All',
      fetchOpts,
    });
    if (typeof opts.onTokenRefreshed === 'function') {
      try { opts.onTokenRefreshed(r); } catch {}
    }
    return r.accessToken;
  }
  if (secrets.accessToken) return String(secrets.accessToken);
  if (cfg.clientId && secrets.clientSecret) {
    const r = await fetchClientCredentialsToken({
      tokenUri,
      clientId: cfg.clientId,
      clientSecret: secrets.clientSecret,
      scope: cfg.scope || 'https://graph.microsoft.com/.default',
      fetchOpts,
    });
    return r.accessToken;
  }
  throw new Error('Microsoft 365 connector requires accessToken, OAuth refreshToken, or clientId + clientSecret.');
}

// ---- Helper to Build Standardized Team Signal Envelopes --------------------

function makeTeamSignal(connector, rawSig, { projectNames = [] } = {}) {
  const channelOrRepo = S.cleanStr(rawSig.channelOrRepo || rawSig.channel || '', 240);
  const channelId = S.cleanStr((rawSig.raw && (rawSig.raw.channelId || rawSig.raw.channel_id)) || '', 120);
  const projects = Array.isArray(rawSig.projects) && rawSig.projects.length
    ? rawSig.projects
    : mapToTeamProject(connector, { channelOrRepo, signal: rawSig, projectNames });
  const allowedGroups = Array.isArray(rawSig.allowedGroups) && rawSig.allowedGroups.length
    ? normalizeGroups(rawSig.allowedGroups)
    : resolveAllowedGroups(connector, { channelOrRepo, channelId });
  const trust = rawSig.trust === 'trusted' ? 'trusted' : (connector && connector.defaultTrust === 'trusted' ? 'trusted' : 'external');

  const sig = {
    ...rawSig,
    scope: 'team',
    connectorId: connector.id,
    channelOrRepo,
    project: projects[0] || '',
    projects,
    allowedGroups,
    trust,
  };
  sig.dedupeKey = D.canonicalDedupeKey(sig);
  return sig;
}

// ============================================================================
// 1. OFFICIAL SLACK APP CONNECTOR (Bot OAuth + Events API + chat.postMessage)
// ============================================================================

async function slackCall(apiBase, method, botToken, { params = {}, body = null, fetchOpts = {} } = {}) {
  const base = String(apiBase || 'https://slack.com/api').replace(/\/+$/, '');
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params || {})) {
    if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
  }
  const url = `${base}/${method}${qs.toString() ? '?' + qs.toString() : ''}`;
  const res = await apiFetch(url, {
    ...fetchOpts,
    method: body ? 'POST' : 'GET',
    headers: {
      Authorization: `Bearer ${botToken}`,
      ...(body ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
    },
    body: body || null,
  });
  const data = res.data;
  if (!data || !data.ok) {
    throw new Error(`Slack ${method} error: ${(data && data.error) || 'unknown'}`);
  }
  return { data, rateLimitedCount: res.rateLimitedCount };
}

async function testSlack(connector, secrets, opts = {}) {
  const started = Date.now();
  const botToken = String(secrets.botToken || secrets.token || '').trim();
  if (!botToken) throw new Error('Slack App connector requires a Bot Token (xoxb-…).');
  const cfg = connector.config || {};
  const { data } = await slackCall(cfg.apiBase, 'auth.test', botToken, { fetchOpts: opts.fetchOpts });
  return {
    ok: true,
    provider: 'slack',
    account: data.team || connector.account || 'slack',
    details: {
      teamId: data.team_id || '',
      team: data.team || '',
      botUserId: data.user_id || '',
      botId: data.bot_id || '',
      url: data.url || '',
      webhookSigned: Boolean(secrets.signingSecret),
    },
    ms: Date.now() - started,
  };
}

async function pollSlack(connector, secrets, cursor = {}, opts = {}) {
  const botToken = String(secrets.botToken || secrets.token || '').trim();
  if (!botToken) throw new Error('Slack App connector requires a Bot Token (xoxb-…).');
  const cfg = connector.config || {};
  const apiBase = cfg.apiBase || 'https://slack.com/api';
  const fetchOpts = opts.fetchOpts || {};
  const maxPages = Math.max(1, Math.min(10, Number(cfg.maxPages) || 3));
  let rateLimitedCount = 0;

  const authRes = await slackCall(apiBase, 'auth.test', botToken, { fetchOpts });
  rateLimitedCount += authRes.rateLimitedCount;
  const auth = authRes.data;
  const teamId = String(auth.team_id || cfg.teamId || connector.account || 'slack');
  const teamName = String(auth.team || connector.account || teamId);
  const teamUrl = String(auth.url || 'https://app.slack.com/').replace(/\/+$/, '');

  // STRICT PRIVACY WALL: Company Slack connector ONLY lists public_channel / private_channel
  // where the bot was explicitly invited — NEVER personal DMs (`im` / `mpim`)!
  let channels = [];
  if (Array.isArray(cfg.channelIds) && cfg.channelIds.length) {
    const mapNames = (cursor.channelNames && typeof cursor.channelNames === 'object') ? cursor.channelNames : {};
    channels = cfg.channelIds
      .map(id => String(id || '').trim())
      .filter(id => id && !id.toUpperCase().startsWith('D')) // refuse DM channel IDs explicitly (case-insensitive)
      .map(id => ({ id, name: mapNames[id] || id }));
  } else {
    let pageCursor = '';
    for (let page = 0; page < maxPages; page++) {
      const listedRes = await slackCall(apiBase, 'conversations.list', botToken, {
        params: {
          types: 'public_channel,private_channel',
          exclude_archived: 'true',
          limit: 100,
          ...(pageCursor ? { cursor: pageCursor } : {}),
        },
        fetchOpts,
      });
      rateLimitedCount += listedRes.rateLimitedCount;
      const batch = (listedRes.data.channels || []).filter(c => c && c.id && !c.is_im && !c.is_mpim && c.is_member !== false);
      channels.push(...batch);
      pageCursor = (listedRes.data.response_metadata && listedRes.data.response_metadata.next_cursor) || '';
      if (!pageCursor || channels.length >= 40) break;
    }
    channels = channels.slice(0, 40);
  }

  const userNames = { ...(cursor.userNames || {}) };
  async function resolveUser(uid) {
    if (!uid) return 'Slack';
    if (userNames[uid]) return userNames[uid];
    try {
      const infoRes = await slackCall(apiBase, 'users.info', botToken, { params: { user: uid }, fetchOpts });
      rateLimitedCount += infoRes.rateLimitedCount;
      const u = infoRes.data.user || {};
      const name = u.real_name || u.profile?.display_name || u.name || uid;
      userNames[uid] = name;
      return name;
    } catch {
      return uid;
    }
  }

  const channelCursors = { ...(cursor.channels || {}) };
  const threadCursors = { ...(cursor.threads || {}) };
  const channelNames = { ...(cursor.channelNames || {}) };
  const signals = [];
  const includeThreads = cfg.includeThreads !== false;

  for (const ch of channels) {
    if (ch.name) channelNames[ch.id] = ch.name;
    const chLabel = ch.name ? (ch.name.startsWith('#') ? ch.name : `#${ch.name}`) : ch.id;
    const oldest = channelCursors[ch.id] || String(Math.floor(Date.now() / 1000) - 24 * 3600);
    let latestTs = oldest;
    let nextPage = '';
    const collected = [];

    for (let page = 0; page < maxPages; page++) {
      let histRes;
      try {
        histRes = await slackCall(apiBase, 'conversations.history', botToken, {
          params: {
            channel: ch.id,
            oldest,
            limit: 50,
            ...(nextPage ? { cursor: nextPage } : {}),
          },
          fetchOpts,
        });
        rateLimitedCount += histRes.rateLimitedCount;
      } catch {
        break;
      }
      const batch = Array.isArray(histRes.data.messages) ? histRes.data.messages : [];
      collected.push(...batch);
      nextPage = (histRes.data.response_metadata && histRes.data.response_metadata.next_cursor) || '';
      if (!nextPage) break;
    }

    collected.reverse();
    for (const m of collected) {
      if (!m || !m.ts) continue;
      if (Number(m.ts) > Number(latestTs)) latestTs = m.ts;
      if (m.ts === oldest) continue;
      if (m.subtype && ['channel_join', 'channel_leave', 'message_deleted'].includes(m.subtype)) continue;
      const text = String(m.text || '').trim();
      if (!text && !(m.files && m.files.length)) continue;

      const senderName = m.user ? await resolveUser(m.user) : (m.username || (m.bot_profile && m.bot_profile.name) || 'Slack');
      const normTs = D.normalizeSlackTs(m.ts) || String(m.ts);
      const tsCompact = normTs.replace('.', '');
      signals.push(makeTeamSignal(connector, {
        source: 'slack',
        account: teamName,
        ts: Number(m.ts) * 1000,
        sender: senderName,
        senderId: m.user || m.bot_id || '',
        channel: `${teamName} · ${chLabel}`,
        channelOrRepo: chLabel,
        threadId: `slack:${teamId}:${ch.id}:${D.normalizeSlackTs(m.thread_ts || m.ts) || m.ts}`,
        title: `${senderName} in ${chLabel}: ${text.slice(0, 90) || '(attachment)'}`,
        body: text,
        url: `${teamUrl}/archives/${ch.id}/p${tsCompact}`,
        attachments: (m.files || []).map(f => ({
          name: f.name || f.title || 'file',
          mime: f.mimetype || '',
          size: Number(f.size) || null,
          url: f.permalink || '',
        })),
        raw: {
          teamId,
          team: teamName,
          channelId: ch.id,
          channelName: ch.name || '',
          channelType: ch.is_private ? 'group' : 'channel',
          ts: normTs,
          threadTs: m.thread_ts ? (D.normalizeSlackTs(m.thread_ts) || m.thread_ts) : null,
          botId: m.bot_id || null,
        },
      }, { projectNames: opts.projectNames }));

      // Poll thread replies incrementally (preserving distinct replies via unique message ts!)
      if (includeThreads && Number(m.reply_count) > 0) {
        const threadKey = `${ch.id}:${m.ts}`;
        const replyOldest = threadCursors[threadKey] || m.ts;
        try {
          const repRes = await slackCall(apiBase, 'conversations.replies', botToken, {
            params: { channel: ch.id, ts: m.ts, oldest: replyOldest, limit: 50 },
            fetchOpts,
          });
          rateLimitedCount += repRes.rateLimitedCount;
          let latestReply = replyOldest;
          for (const rep of (repRes.data.messages || [])) {
            if (!rep || !rep.ts || rep.ts === m.ts || rep.ts === replyOldest) continue;
            if (Number(rep.ts) > Number(latestReply)) latestReply = rep.ts;
            const rText = String(rep.text || '').trim();
            if (!rText) continue;
            const rSender = rep.user ? await resolveUser(rep.user) : (rep.username || 'Slack');
            const rNormTs = D.normalizeSlackTs(rep.ts) || String(rep.ts);
            signals.push(makeTeamSignal(connector, {
              source: 'slack',
              account: teamName,
              ts: Number(rep.ts) * 1000,
              sender: rSender,
              senderId: rep.user || rep.bot_id || '',
              channel: `${teamName} · ${chLabel}`,
              channelOrRepo: chLabel,
              threadId: `slack:${teamId}:${ch.id}:${normTs}`,
              title: `${rSender} replied in ${chLabel}: ${rText.slice(0, 85)}`,
              body: rText,
              url: `${teamUrl}/archives/${ch.id}/p${rNormTs.replace('.', '')}?thread_ts=${normTs}&cid=${ch.id}`,
              raw: {
                teamId,
                team: teamName,
                channelId: ch.id,
                channelName: ch.name || '',
                channelType: ch.is_private ? 'group' : 'channel',
                ts: rNormTs,
                threadTs: normTs,
                isReply: true,
              },
            }, { projectNames: opts.projectNames }));
          }
          threadCursors[threadKey] = latestReply;
        } catch {}
      }
    }
    channelCursors[ch.id] = latestTs;
  }

  return {
    signals,
    rateLimited: rateLimitedCount > 0,
    nextCursor: {
      ...cursor,
      teamId,
      teamName,
      channels: channelCursors,
      threads: Object.fromEntries(Object.entries(threadCursors).slice(-300)),
      channelNames,
      userNames: Object.fromEntries(Object.entries(userNames).slice(-300)),
      lastPolledAt: new Date().toISOString(),
      status: 'ok',
      lastCount: signals.length,
    },
  };
}

function handleSlackWebhook(connector, secrets, { headers, rawBody, nowMs = Date.now(), projectNames = [] } = {}) {
  const sigCheck = verifySlackSignature({
    signingSecret: secrets.signingSecret,
    headers,
    rawBody,
    nowMs,
  });
  if (!sigCheck.ok) {
    return { ok: false, status: 401, error: sigCheck.reason, replayRejected: Boolean(sigCheck.replayRejected) };
  }
  const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || '');
  let payload;
  try { payload = JSON.parse(bodyStr); } catch {
    return { ok: false, status: 400, error: 'Invalid Slack JSON payload.' };
  }

  if (payload && payload.type === 'url_verification') {
    return {
      ok: true,
      status: 200,
      responseBody: { challenge: String(payload.challenge || '') },
      signals: [],
    };
  }

  if (!payload || payload.type !== 'event_callback' || !payload.event) {
    return { ok: true, status: 200, responseBody: { ok: true, ignored: true }, signals: [] };
  }

  const ev = payload.event;
  // HARD PRIVACY WALL: Never ingest personal DMs (`im` / `mpim` / `D*`) into shared team lane!
  const chType = String(ev.channel_type || '').trim().toLowerCase();
  const chId = String(ev.channel || (ev.message && ev.message.channel) || '').trim();
  if (chType === 'im' || chType === 'mpim' || chType.includes('im') || chId.toUpperCase().startsWith('D')) {
    return { ok: true, status: 200, responseBody: { ok: true, ignored: 'private_dm_blocked' }, signals: [] };
  }
  if (!['message', 'app_mention'].includes(ev.type)) {
    return { ok: true, status: 200, responseBody: { ok: true, ignored: ev.type }, signals: [] };
  }
  if (ev.subtype && ['message_deleted', 'channel_join', 'channel_leave'].includes(ev.subtype)) {
    return { ok: true, status: 200, responseBody: { ok: true, ignored: ev.subtype }, signals: [] };
  }

  const msg = ev.subtype === 'message_changed' && ev.message ? ev.message : ev;
  const text = String(msg.text || '').trim();
  if (!text && !(msg.files && msg.files.length)) {
    return { ok: true, status: 200, responseBody: { ok: true, ignored: 'empty' }, signals: [] };
  }
  const teamId = String(payload.team_id || (connector.config && connector.config.teamId) || connector.account || 'slack');
  const teamName = connector.account || teamId;
  const chNames = (connector.cursor && connector.cursor.channelNames) || {};
  const chName = chNames[chId] || chId;
  const chLabel = chName.startsWith('#') || chName === chId ? chName : `#${chName}`;
  const normTs = D.normalizeSlackTs(msg.ts || ev.event_ts) || String(msg.ts || ev.event_ts || '');
  const sender = msg.username || msg.user || 'Slack';

  const sig = makeTeamSignal(connector, {
    source: 'slack',
    account: teamName,
    ts: Number(normTs) ? Number(normTs) * 1000 : nowMs,
    sender,
    senderId: msg.user || msg.bot_id || '',
    channel: `${teamName} · ${chLabel}`,
    channelOrRepo: chLabel,
    threadId: `slack:${teamId}:${chId}:${D.normalizeSlackTs(msg.thread_ts || normTs) || normTs}`,
    title: `${sender} in ${chLabel}: ${text.slice(0, 90)}`,
    body: text,
    url: normTs ? `https://app.slack.com/archives/${chId}/p${normTs.replace('.', '')}` : '',
    raw: {
      teamId,
      team: teamName,
      channelId: chId,
      channelType: chType || 'channel',
      ts: normTs,
      threadTs: msg.thread_ts ? (D.normalizeSlackTs(msg.thread_ts) || msg.thread_ts) : null,
      eventId: payload.event_id || null,
      via: 'webhook',
    },
  }, { projectNames });

  return { ok: true, status: 200, responseBody: { ok: true }, signals: [sig] };
}

async function postSlackMessage(connector, secrets, { channel, text, threadTs = null, blocks = null } = {}, opts = {}) {
  const botToken = String(secrets.botToken || secrets.token || '').trim();
  if (!botToken) throw new Error('Slack Bot Token is required to post messages.');
  const targetChannel = String(channel || (connector && connector.config && connector.config.defaultNotifyChannel) || '').trim();
  if (!targetChannel) throw new Error('Target Slack channel is required.');
  const apiBase = (connector && connector.config && connector.config.apiBase) || 'https://slack.com/api';
  const payload = {
    channel: targetChannel,
    text: String(text || '').slice(0, 3500),
    ...(threadTs ? { thread_ts: String(threadTs) } : {}),
    ...(Array.isArray(blocks) && blocks.length ? { blocks } : {}),
  };
  const { data } = await slackCall(apiBase, 'chat.postMessage', botToken, {
    body: payload,
    fetchOpts: opts.fetchOpts,
  });
  return { ok: true, channel: data.channel || targetChannel, ts: data.ts || '' };
}

// ============================================================================
// 2. OFFICIAL GITHUB APP / ORG API CONNECTOR
// ============================================================================

function parseLinkNext(linkHeader) {
  const s = String(linkHeader || '');
  const m = /<([^>]+)>;\s*rel="next"/i.exec(s);
  return m ? m[1] : '';
}

async function githubCall(apiBase, endpoint, token, { fetchOpts = {} } = {}) {
  const base = String(apiBase || 'https://api.github.com').replace(/\/+$/, '');
  const baseOrigin = assertSafeConnectorUrl(base).origin;
  const isFullUrl = endpoint.startsWith('http://') || endpoint.startsWith('https://');
  const url = isFullUrl
    ? endpoint
    : `${base}/${endpoint.replace(/^\/+/, '')}`;
  return apiFetch(url, {
    ...fetchOpts,
    expectedOrigin: isFullUrl ? baseOrigin : null,
    headers: {
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      Accept: 'application/vnd.github+json',
    },
  });
}

async function testGithub(connector, secrets, opts = {}) {
  const started = Date.now();
  const token = String(secrets.token || '').trim();
  if (!token) throw new Error('GitHub Org/App connector requires an API token.');
  const cfg = connector.config || {};
  const endpoint = cfg.org ? `orgs/${encodeURIComponent(cfg.org)}` : 'user';
  const { data } = await githubCall(cfg.apiBase, endpoint, token, { fetchOpts: opts.fetchOpts });
  return {
    ok: true,
    provider: 'github',
    account: (data && data.login) || cfg.org || connector.account || 'github',
    details: {
      login: data && data.login,
      org: cfg.org || null,
      webhookSigned: Boolean(secrets.webhookSecret),
    },
    ms: Date.now() - started,
  };
}

async function pollGithub(connector, secrets, cursor = {}, opts = {}) {
  const token = String(secrets.token || '').trim();
  if (!token) throw new Error('GitHub Org/App connector requires an API token.');
  const cfg = connector.config || {};
  const apiBase = cfg.apiBase || 'https://api.github.com';
  const fetchOpts = opts.fetchOpts || {};
  const lookbackHours = Math.max(1, Math.min(720, Number(cfg.initialLookbackHours) || 48));
  const since = cursor.lastPolledAt || new Date(Date.now() - lookbackHours * 3600 * 1000).toISOString();
  const maxPages = Math.max(1, Math.min(5, Number(cfg.maxPages) || 2));
  let rateLimitedCount = 0;

  let repos = Array.isArray(cfg.repos) ? cfg.repos.map(r => String(r || '').trim()).filter(Boolean) : [];
  if (!repos.length && cfg.org) {
    let nextUrl = `orgs/${encodeURIComponent(cfg.org)}/repos?sort=pushed&per_page=30`;
    for (let p = 0; p < maxPages && nextUrl; p++) {
      const r = await githubCall(apiBase, nextUrl, token, { fetchOpts });
      rateLimitedCount += r.rateLimitedCount;
      for (const item of (Array.isArray(r.data) ? r.data : [])) {
        if (item && item.full_name && !item.archived) repos.push(item.full_name);
      }
      nextUrl = parseLinkNext(r.headers && r.headers.get && r.headers.get('link'));
    }
    repos = [...new Set(repos)].slice(0, 30);
  }

  const signals = [];
  const watchIssues = cfg.watchIssues !== false;
  const watchPrs = cfg.watchPrs !== false;
  const watchComments = cfg.watchComments !== false;
  const watchCi = cfg.watchCiFailures !== false;

  for (const repo of repos) {
    if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) continue;

    if (watchIssues || watchPrs) {
      let nextUrl = `repos/${repo}/issues?state=all&sort=updated&direction=desc&per_page=30&since=${encodeURIComponent(since)}`;
      for (let p = 0; p < maxPages && nextUrl; p++) {
        let res;
        try { res = await githubCall(apiBase, nextUrl, token, { fetchOpts }); } catch { break; }
        rateLimitedCount += res.rateLimitedCount;
        for (const it of (Array.isArray(res.data) ? res.data : [])) {
          if (!it || !it.number) continue;
          const isPr = Boolean(it.pull_request);
          if (isPr && !watchPrs) continue;
          if (!isPr && !watchIssues) continue;
          const author = (it.user && it.user.login) || 'github';
          signals.push(makeTeamSignal(connector, {
            source: 'github',
            account: cfg.org || connector.account || 'github',
            ts: it.updated_at || it.created_at || new Date().toISOString(),
            sender: author,
            senderId: author,
            channel: repo,
            channelOrRepo: repo,
            threadId: `github:${repo}:${isPr ? 'pr' : 'issue'}:${it.number}`,
            title: `${isPr ? 'PR' : 'Issue'} #${it.number} (${repo}): ${it.title || ''}`,
            body: String(it.body || '').slice(0, 8000),
            url: it.html_url || `https://github.com/${repo}/${isPr ? 'pull' : 'issues'}/${it.number}`,
            raw: {
              githubKind: isPr ? 'pr' : 'issue',
              repo,
              number: it.number,
              state: it.state || 'open',
              labels: (it.labels || []).map(l => (typeof l === 'string' ? l : l && l.name)).filter(Boolean),
            },
          }, { projectNames: opts.projectNames }));
        }
        nextUrl = parseLinkNext(res.headers && res.headers.get && res.headers.get('link'));
      }
    }

    if (watchComments) {
      try {
        const res = await githubCall(apiBase, `repos/${repo}/issues/comments?sort=updated&direction=desc&per_page=25&since=${encodeURIComponent(since)}`, token, { fetchOpts });
        rateLimitedCount += res.rateLimitedCount;
        for (const c of (Array.isArray(res.data) ? res.data : [])) {
          if (!c || !c.id) continue;
          const author = (c.user && c.user.login) || 'github';
          const numM = /\/issues\/(\d+)$/.exec(String(c.issue_url || ''));
          const num = numM ? Number(numM[1]) : null;
          signals.push(makeTeamSignal(connector, {
            source: 'github',
            account: cfg.org || connector.account || 'github',
            ts: c.updated_at || c.created_at || new Date().toISOString(),
            sender: author,
            senderId: author,
            channel: repo,
            channelOrRepo: repo,
            threadId: num ? `github:${repo}:issue:${num}` : `github:${repo}:comment:${c.id}`,
            title: `Comment by @${author} on ${repo}${num ? ' #' + num : ''}`,
            body: String(c.body || '').slice(0, 8000),
            url: c.html_url || '',
            raw: { githubKind: 'comment', repo, commentId: c.id, number: num },
          }, { projectNames: opts.projectNames }));
        }
      } catch {}
    }

    if (watchCi) {
      try {
        const res = await githubCall(apiBase, `repos/${repo}/actions/runs?status=failure&per_page=10`, token, { fetchOpts });
        rateLimitedCount += res.rateLimitedCount;
        const runs = (res.data && Array.isArray(res.data.workflow_runs)) ? res.data.workflow_runs : [];
        for (const run of runs) {
          if (!run || !run.id) continue;
          if (run.updated_at && run.updated_at < since) continue;
          const actor = (run.actor && run.actor.login) || 'github-actions';
          signals.push(makeTeamSignal(connector, {
            source: 'github',
            account: cfg.org || connector.account || 'github',
            ts: run.updated_at || run.created_at || new Date().toISOString(),
            sender: actor,
            senderId: actor,
            channel: repo,
            channelOrRepo: repo,
            threadId: `github:${repo}:ci:${run.head_branch || run.id}`,
            title: `CI failed: ${run.name || 'workflow'} on ${repo} (${run.head_branch || '?'})`,
            body: `Repository: ${repo}\nWorkflow: ${run.name || ''}\nBranch: ${run.head_branch || ''}\nCommit: ${(run.head_commit && run.head_commit.message) || run.head_sha || ''}`,
            url: run.html_url || `https://github.com/${repo}/actions/runs/${run.id}`,
            raw: {
              githubKind: 'ci_failure',
              repo,
              runId: run.id,
              runAttempt: run.run_attempt || 1,
              branch: run.head_branch || '',
              sha: run.head_sha || '',
              conclusion: run.conclusion || 'failure',
            },
          }, { projectNames: opts.projectNames }));
        }
      } catch {}
    }
  }

  return {
    signals,
    rateLimited: rateLimitedCount > 0,
    nextCursor: {
      ...cursor,
      repos,
      lastPolledAt: new Date().toISOString(),
      status: 'ok',
      lastCount: signals.length,
    },
  };
}

function handleGithubWebhook(connector, secrets, { headers, rawBody, projectNames = [] } = {}) {
  const sigCheck = verifyGithubSignature({
    webhookSecret: secrets.webhookSecret,
    headers,
    rawBody,
  });
  if (!sigCheck.ok) {
    return { ok: false, status: 401, error: sigCheck.reason };
  }
  const event = getHeader(headers, 'x-github-event').trim().toLowerCase();
  const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || '');
  let p;
  try { p = JSON.parse(bodyStr); } catch {
    return { ok: false, status: 400, error: 'Invalid GitHub webhook JSON.' };
  }

  if (event === 'ping') {
    return { ok: true, status: 200, responseBody: { ok: true, pong: true }, signals: [] };
  }

  const repo = (p.repository && p.repository.full_name) || '';
  const sender = (p.sender && p.sender.login) || 'github';
  const signals = [];

  if (event === 'issues' && p.issue) {
    signals.push(makeTeamSignal(connector, {
      source: 'github',
      account: (connector.config && connector.config.org) || connector.account || 'github',
      ts: p.issue.updated_at || p.issue.created_at || new Date().toISOString(),
      sender,
      senderId: sender,
      channel: repo,
      channelOrRepo: repo,
      threadId: `github:${repo}:issue:${p.issue.number}`,
      title: `Issue #${p.issue.number} (${repo}): ${p.issue.title || ''}`,
      body: String(p.issue.body || '').slice(0, 8000),
      url: p.issue.html_url || '',
      raw: { githubKind: 'issue', action: p.action || '', repo, number: p.issue.number, via: 'webhook' },
    }, { projectNames }));
  } else if (event === 'pull_request' && p.pull_request) {
    const pr = p.pull_request;
    signals.push(makeTeamSignal(connector, {
      source: 'github',
      account: (connector.config && connector.config.org) || connector.account || 'github',
      ts: pr.updated_at || pr.created_at || new Date().toISOString(),
      sender,
      senderId: sender,
      channel: repo,
      channelOrRepo: repo,
      threadId: `github:${repo}:pr:${pr.number}`,
      title: `PR #${pr.number} (${repo}): ${pr.title || ''}`,
      body: String(pr.body || '').slice(0, 8000),
      url: pr.html_url || '',
      raw: { githubKind: 'pr', action: p.action || '', repo, number: pr.number, state: pr.state || '', via: 'webhook' },
    }, { projectNames }));
  } else if (event === 'issue_comment' && p.comment && p.issue) {
    signals.push(makeTeamSignal(connector, {
      source: 'github',
      account: (connector.config && connector.config.org) || connector.account || 'github',
      ts: p.comment.updated_at || p.comment.created_at || new Date().toISOString(),
      sender,
      senderId: sender,
      channel: repo,
      channelOrRepo: repo,
      threadId: `github:${repo}:${p.issue.pull_request ? 'pr' : 'issue'}:${p.issue.number}`,
      title: `Comment by @${sender} on ${repo} #${p.issue.number}: ${p.issue.title || ''}`,
      body: String(p.comment.body || '').slice(0, 8000),
      url: p.comment.html_url || '',
      raw: { githubKind: 'comment', repo, number: p.issue.number, commentId: p.comment.id, via: 'webhook' },
    }, { projectNames }));
  } else if (event === 'pull_request_review' && p.review && p.pull_request) {
    signals.push(makeTeamSignal(connector, {
      source: 'github',
      account: (connector.config && connector.config.org) || connector.account || 'github',
      ts: p.review.submitted_at || new Date().toISOString(),
      sender,
      senderId: sender,
      channel: repo,
      channelOrRepo: repo,
      threadId: `github:${repo}:pr:${p.pull_request.number}`,
      title: `PR #${p.pull_request.number} review (${p.review.state || 'reviewed'}) by @${sender}`,
      body: String(p.review.body || `Review state: ${p.review.state || ''}`).slice(0, 8000),
      url: p.review.html_url || p.pull_request.html_url || '',
      raw: { githubKind: 'review', repo, number: p.pull_request.number, reviewId: p.review.id, state: p.review.state, via: 'webhook' },
    }, { projectNames }));
  } else if (event === 'workflow_run' && p.workflow_run && p.workflow_run.conclusion === 'failure') {
    const run = p.workflow_run;
    signals.push(makeTeamSignal(connector, {
      source: 'github',
      account: (connector.config && connector.config.org) || connector.account || 'github',
      ts: run.updated_at || run.created_at || new Date().toISOString(),
      sender,
      senderId: sender,
      channel: repo,
      channelOrRepo: repo,
      threadId: `github:${repo}:ci:${run.head_branch || run.id}`,
      title: `CI failed: ${run.name || 'workflow'} on ${repo} (${run.head_branch || '?'})`,
      body: `Repository: ${repo}\nWorkflow: ${run.name || ''}\nBranch: ${run.head_branch || ''}\nCommit: ${(run.head_commit && run.head_commit.message) || run.head_sha || ''}`,
      url: run.html_url || '',
      raw: { githubKind: 'ci_failure', repo, runId: run.id, runAttempt: run.run_attempt || 1, branch: run.head_branch || '', via: 'webhook' },
    }, { projectNames }));
  }

  return { ok: true, status: 200, responseBody: { ok: true, event, deliveryId: sigCheck.deliveryId }, signals };
}

// ============================================================================
// 3. OFFICIAL GOOGLE WORKSPACE CONNECTOR (Shared Gmail + Calendar + Drive)
// ============================================================================

function extractGmailBody(payload) {
  if (!payload) return '';
  if (payload.mimeType === 'text/plain' && payload.body && payload.body.data) {
    return Buffer.from(payload.body.data, 'base64url').toString('utf8');
  }
  if (Array.isArray(payload.parts)) {
    for (const p of payload.parts) {
      const t = extractGmailBody(p);
      if (t) return t;
    }
    for (const p of payload.parts) {
      if (p.mimeType === 'text/html' && p.body && p.body.data) {
        return S.stripHtmlToText(Buffer.from(p.body.data, 'base64url').toString('utf8'));
      }
    }
  }
  if (payload.mimeType === 'text/html' && payload.body && payload.body.data) {
    return S.stripHtmlToText(Buffer.from(payload.body.data, 'base64url').toString('utf8'));
  }
  return '';
}

async function testGoogleWorkspace(connector, secrets, opts = {}) {
  const started = Date.now();
  const token = await resolveGoogleAccessToken(connector, secrets, opts);
  const cfg = connector.config || {};
  const gmailBase = String(cfg.gmailApiBase || 'https://gmail.googleapis.com').replace(/\/+$/, '');
  const { data } = await apiFetch(`${gmailBase}/gmail/v1/users/me/profile`, {
    ...(opts.fetchOpts || {}),
    headers: { Authorization: `Bearer ${token}` },
  });
  return {
    ok: true,
    provider: 'google_workspace',
    account: (data && data.emailAddress) || cfg.sharedEmail || connector.account || 'google_workspace',
    details: {
      emailAddress: data && data.emailAddress,
      messagesTotal: data && data.messagesTotal,
    },
    ms: Date.now() - started,
  };
}

async function pollGoogleWorkspace(connector, secrets, cursor = {}, opts = {}) {
  const token = await resolveGoogleAccessToken(connector, secrets, opts);
  const cfg = connector.config || {};
  const fetchOpts = opts.fetchOpts || {};
  const authHeader = { Authorization: `Bearer ${token}` };
  const signals = [];
  let rateLimitedCount = 0;

  const sharedEmail = String(cfg.sharedEmail || connector.account || 'team@workspace').trim();
  const watchGmail = cfg.watchGmail !== false;
  const watchCalendar = cfg.watchCalendar !== false;
  const watchDrive = Boolean(cfg.watchDrive);
  const seenGmailIds = new Set(Array.isArray(cursor.seenGmailIds) ? cursor.seenGmailIds : []);
  let drivePageToken = cursor.drivePageToken || '';

  // 3a. Shared Team Inbox (Gmail API)
  if (watchGmail) {
    const gmailBase = String(cfg.gmailApiBase || 'https://gmail.googleapis.com').replace(/\/+$/, '');
    const q = String(cfg.gmailQuery || 'in:inbox').trim();
    let pageToken = '';
    const maxPages = Math.max(1, Math.min(4, Number(cfg.maxPages) || 2));
    for (let page = 0; page < maxPages; page++) {
      const qs = new URLSearchParams({ maxResults: '25', q, ...(pageToken ? { pageToken } : {}) });
      const listRes = await apiFetch(`${gmailBase}/gmail/v1/users/me/messages?${qs.toString()}`, {
        ...fetchOpts,
        headers: authHeader,
      });
      rateLimitedCount += listRes.rateLimitedCount;
      const refs = Array.isArray(listRes.data && listRes.data.messages) ? listRes.data.messages : [];
      for (const ref of refs) {
        if (!ref || !ref.id || seenGmailIds.has(ref.id)) continue;
        const msgRes = await apiFetch(`${gmailBase}/gmail/v1/users/me/messages/${encodeURIComponent(ref.id)}?format=full`, {
          ...fetchOpts,
          headers: authHeader,
        });
        rateLimitedCount += msgRes.rateLimitedCount;
        const msg = msgRes.data || {};
        const hdrs = {};
        for (const h of ((msg.payload && msg.payload.headers) || [])) {
          if (h && h.name) hdrs[h.name.toLowerCase()] = h.value || '';
        }
        const fromRaw = hdrs.from || 'Unknown';
        const fromEmail = (/<([^>]+)>/.exec(fromRaw)?.[1] || fromRaw).trim().toLowerCase();
        const body = extractGmailBody(msg.payload) || msg.snippet || '';
        signals.push(makeTeamSignal(connector, {
          source: 'email',
          account: sharedEmail,
          ts: msg.internalDate ? Number(msg.internalDate) : new Date().toISOString(),
          sender: fromRaw,
          senderId: fromEmail,
          channel: `${sharedEmail} · INBOX`,
          channelOrRepo: sharedEmail,
          threadId: `email:${sharedEmail}:${msg.threadId || msg.id}`,
          title: hdrs.subject || '(no subject)',
          body,
          url: `https://mail.google.com/mail/u/0/#all/${msg.threadId || msg.id}`,
          raw: {
            gmailId: msg.id,
            messageId: hdrs['message-id'] || '',
            threadId: msg.threadId || msg.id,
            to: hdrs.to || '',
            cc: hdrs.cc || '',
            labelIds: msg.labelIds || [],
          },
        }, { projectNames: opts.projectNames }));
        seenGmailIds.add(ref.id);
      }
      pageToken = (listRes.data && listRes.data.nextPageToken) || '';
      if (!pageToken) break;
    }
  }

  // 3b. Shared Team Calendar
  if (watchCalendar && (Array.isArray(cfg.calendarIds) ? cfg.calendarIds.length > 0 : cfg.watchCalendar === true)) {
    const calBase = String(cfg.calendarApiBase || 'https://www.googleapis.com/calendar/v3').replace(/\/+$/, '');
    const calIds = Array.isArray(cfg.calendarIds) && cfg.calendarIds.length ? cfg.calendarIds : ['primary'];
    const timeMin = new Date(Date.now() - 12 * 3600 * 1000).toISOString();
    const timeMax = new Date(Date.now() + 7 * 86400 * 1000).toISOString();
    for (const calId of calIds.slice(0, 6)) {
      try {
        const qs = new URLSearchParams({ singleEvents: 'true', orderBy: 'startTime', timeMin, timeMax, maxResults: '30' });
        const calRes = await apiFetch(`${calBase}/calendars/${encodeURIComponent(calId)}/events?${qs.toString()}`, {
          ...fetchOpts,
          headers: authHeader,
        });
        rateLimitedCount += calRes.rateLimitedCount;
        for (const ev of (Array.isArray(calRes.data && calRes.data.items) ? calRes.data.items : [])) {
          if (!ev || !ev.id || ev.status === 'cancelled') continue;
          const start = (ev.start && (ev.start.dateTime || ev.start.date)) || new Date().toISOString();
          const end = (ev.end && (ev.end.dateTime || ev.end.date)) || '';
          const organizer = (ev.organizer && (ev.organizer.displayName || ev.organizer.email)) || calId;
          signals.push(makeTeamSignal(connector, {
            source: 'calendar',
            account: sharedEmail,
            ts: start,
            sender: organizer,
            senderId: (ev.organizer && ev.organizer.email) || '',
            channel: `Calendar · ${calId}`,
            channelOrRepo: calId,
            threadId: `calendar:${calId}:${ev.id}`,
            title: `${ev.summary || '(untitled event)'} (${start})`,
            body: [ev.description || '', ev.location ? `Location: ${ev.location}` : '', end ? `Ends: ${end}` : ''].filter(Boolean).join('\n'),
            url: ev.htmlLink || '',
            raw: { calendarId: calId, eventId: ev.id, iCalUID: ev.iCalUID || '', start, end },
          }, { projectNames: opts.projectNames }));
        }
      } catch {}
    }
  }

  // 3c. Shared Drive Change Feed
  if (watchDrive) {
    const driveBase = String(cfg.driveApiBase || 'https://www.googleapis.com/drive/v3').replace(/\/+$/, '');
    try {
      if (!drivePageToken) {
        const stRes = await apiFetch(`${driveBase}/changes/startPageToken`, { ...fetchOpts, headers: authHeader });
        rateLimitedCount += stRes.rateLimitedCount;
        drivePageToken = (stRes.data && stRes.data.startPageToken) || '1';
      }
      const qs = new URLSearchParams({
        pageToken: String(drivePageToken),
        pageSize: '30',
        fields: 'nextPageToken,newStartPageToken,changes(fileId,time,removed,file(id,name,mimeType,webViewLink,modifiedTime,lastModifyingUser))',
      });
      const chRes = await apiFetch(`${driveBase}/changes?${qs.toString()}`, { ...fetchOpts, headers: authHeader });
      rateLimitedCount += chRes.rateLimitedCount;
      for (const ch of (Array.isArray(chRes.data && chRes.data.changes) ? chRes.data.changes : [])) {
        if (!ch || ch.removed || !ch.file) continue;
        const f = ch.file;
        const editor = (f.lastModifyingUser && (f.lastModifyingUser.displayName || f.lastModifyingUser.emailAddress)) || 'Drive';
        signals.push(makeTeamSignal(connector, {
          source: 'drive',
          account: sharedEmail,
          ts: f.modifiedTime || ch.time || new Date().toISOString(),
          sender: editor,
          senderId: (f.lastModifyingUser && f.lastModifyingUser.emailAddress) || '',
          channel: 'Google Drive',
          channelOrRepo: f.name || f.id,
          threadId: `drive:${f.id}`,
          title: `Drive updated: ${f.name || f.id}`,
          body: `File: ${f.name || f.id}\nType: ${f.mimeType || ''}\nModified by: ${editor}`,
          url: f.webViewLink || '',
          raw: { fileId: f.id, mimeType: f.mimeType || '', modifiedTime: f.modifiedTime || ch.time || '' },
        }, { projectNames: opts.projectNames }));
      }
      if (chRes.data && (chRes.data.newStartPageToken || chRes.data.nextPageToken)) {
        drivePageToken = chRes.data.newStartPageToken || chRes.data.nextPageToken;
      }
    } catch {}
  }

  return {
    signals,
    rateLimited: rateLimitedCount > 0,
    nextCursor: {
      ...cursor,
      seenGmailIds: [...seenGmailIds].slice(-500),
      drivePageToken,
      lastPolledAt: new Date().toISOString(),
      status: 'ok',
      lastCount: signals.length,
    },
  };
}

// ============================================================================
// 4. OFFICIAL MICROSOFT 365 CONNECTOR (Microsoft Graph Shared Mailbox & Calendar)
// ============================================================================

async function testMicrosoft365(connector, secrets, opts = {}) {
  const started = Date.now();
  const token = await resolveMicrosoftAccessToken(connector, secrets, opts);
  const cfg = connector.config || {};
  const graphBase = String(cfg.graphApiBase || 'https://graph.microsoft.com/v1.0').replace(/\/+$/, '');
  const mailbox = String(cfg.mailbox || 'me').trim();
  const userPath = mailbox === 'me' ? 'me' : `users/${encodeURIComponent(mailbox)}`;
  const { data } = await apiFetch(`${graphBase}/${userPath}`, {
    ...(opts.fetchOpts || {}),
    headers: { Authorization: `Bearer ${token}` },
  });
  return {
    ok: true,
    provider: 'microsoft_365',
    account: (data && (data.mail || data.userPrincipalName)) || mailbox,
    details: {
      displayName: data && data.displayName,
      mailbox: (data && (data.mail || data.userPrincipalName)) || mailbox,
    },
    ms: Date.now() - started,
  };
}

async function pollMicrosoft365(connector, secrets, cursor = {}, opts = {}) {
  const token = await resolveMicrosoftAccessToken(connector, secrets, opts);
  const cfg = connector.config || {};
  const fetchOpts = opts.fetchOpts || {};
  const authHeader = { Authorization: `Bearer ${token}` };
  const graphBase = String(cfg.graphApiBase || 'https://graph.microsoft.com/v1.0').replace(/\/+$/, '');
  const mailbox = String(cfg.mailbox || connector.account || 'me').trim();
  const userPath = mailbox === 'me' ? 'me' : `users/${encodeURIComponent(mailbox)}`;
  const signals = [];
  let rateLimitedCount = 0;

  if (cfg.watchMail !== false) {
    const graphOrigin = assertSafeConnectorUrl(graphBase).origin;
    let nextUrl = `${graphBase}/${userPath}/mailFolders/inbox/messages?$top=25&$orderby=receivedDateTime%20desc`;
    const maxPages = Math.max(1, Math.min(4, Number(cfg.maxPages) || 2));
    for (let p = 0; p < maxPages && nextUrl; p++) {
      const res = await apiFetch(nextUrl, { ...fetchOpts, expectedOrigin: graphOrigin, headers: authHeader });
      rateLimitedCount += res.rateLimitedCount;
      for (const m of (Array.isArray(res.data && res.data.value) ? res.data.value : [])) {
        if (!m || !m.id) continue;
        const fromAddr = (m.from && m.from.emailAddress && m.from.emailAddress.address) || '';
        const fromName = (m.from && m.from.emailAddress && m.from.emailAddress.name) || fromAddr || 'Unknown';
        const bodyContent = m.body && m.body.content
          ? (String(m.body.contentType || '').toLowerCase() === 'html' ? S.stripHtmlToText(m.body.content) : String(m.body.content))
          : String(m.bodyPreview || '');
        signals.push(makeTeamSignal(connector, {
          source: 'email',
          account: mailbox,
          ts: m.receivedDateTime || new Date().toISOString(),
          sender: fromAddr ? `${fromName} <${fromAddr}>` : fromName,
          senderId: fromAddr.toLowerCase(),
          channel: `${mailbox} · INBOX`,
          channelOrRepo: mailbox,
          threadId: `msgraph:${mailbox}:${m.conversationId || m.id}`,
          title: m.subject || '(no subject)',
          body: bodyContent,
          url: m.webLink || '',
          raw: {
            graphId: m.id,
            internetMessageId: m.internetMessageId || '',
            conversationId: m.conversationId || '',
          },
        }, { projectNames: opts.projectNames }));
      }
      nextUrl = (res.data && res.data['@odata.nextLink']) || '';
    }
  }

  if (cfg.watchCalendar) {
    try {
      const startIso = new Date(Date.now() - 12 * 3600 * 1000).toISOString();
      const endIso = new Date(Date.now() + 7 * 86400 * 1000).toISOString();
      const url = `${graphBase}/${userPath}/calendarView?startDateTime=${encodeURIComponent(startIso)}&endDateTime=${encodeURIComponent(endIso)}&$top=25`;
      const res = await apiFetch(url, { ...fetchOpts, headers: authHeader });
      rateLimitedCount += res.rateLimitedCount;
      for (const ev of (Array.isArray(res.data && res.data.value) ? res.data.value : [])) {
        if (!ev || !ev.id) continue;
        const start = (ev.start && ev.start.dateTime) || new Date().toISOString();
        const orgEmail = (ev.organizer && ev.organizer.emailAddress && ev.organizer.emailAddress.address) || '';
        const orgName = (ev.organizer && ev.organizer.emailAddress && ev.organizer.emailAddress.name) || orgEmail || mailbox;
        signals.push(makeTeamSignal(connector, {
          source: 'calendar',
          account: mailbox,
          ts: start,
          sender: orgName,
          senderId: orgEmail.toLowerCase(),
          channel: `M365 Calendar · ${mailbox}`,
          channelOrRepo: mailbox,
          threadId: `msgraph:cal:${ev.id}`,
          title: `${ev.subject || '(untitled event)'} (${start})`,
          body: String(ev.bodyPreview || ''),
          url: ev.webLink || '',
          raw: { calendarId: mailbox, eventId: ev.id, iCalUID: ev.iCalUId || '', start },
        }, { projectNames: opts.projectNames }));
      }
    } catch {}
  }

  return {
    signals,
    rateLimited: rateLimitedCount > 0,
    nextCursor: {
      ...cursor,
      lastPolledAt: new Date().toISOString(),
      status: 'ok',
      lastCount: signals.length,
    },
  };
}

// ============================================================================
// 5. OFFICIAL LINEAR CONNECTOR (GraphQL API + Signed Webhook)
// ============================================================================

async function linearGraphql(apiUrl, apiKey, query, variables = {}, { fetchOpts = {} } = {}) {
  const url = String(apiUrl || 'https://api.linear.app/graphql').trim();
  const authVal = apiKey.startsWith('Bearer ') || apiKey.startsWith('lin_api_') ? apiKey : `Bearer ${apiKey}`;
  const res = await apiFetch(url, {
    ...fetchOpts,
    method: 'POST',
    headers: {
      Authorization: authVal,
      'Content-Type': 'application/json',
    },
    body: { query, variables },
  });
  if (res.data && Array.isArray(res.data.errors) && res.data.errors.length) {
    throw new Error(`Linear GraphQL error: ${res.data.errors[0].message || 'query failed'}`);
  }
  return { data: (res.data && res.data.data) || {}, rateLimitedCount: res.rateLimitedCount };
}

async function testLinear(connector, secrets, opts = {}) {
  const started = Date.now();
  const apiKey = String(secrets.apiKey || secrets.accessToken || '').trim();
  if (!apiKey) throw new Error('Linear connector requires an API key or OAuth token.');
  const cfg = connector.config || {};
  const { data } = await linearGraphql(
    cfg.apiUrl,
    apiKey,
    'query TestConnection { viewer { id name email } organization { id name urlKey } }',
    {},
    { fetchOpts: opts.fetchOpts }
  );
  return {
    ok: true,
    provider: 'linear',
    account: (data.organization && data.organization.name) || connector.account || 'linear',
    details: {
      viewer: data.viewer && data.viewer.name,
      organization: data.organization && data.organization.name,
      webhookSigned: Boolean(secrets.webhookSecret),
    },
    ms: Date.now() - started,
  };
}

async function pollLinear(connector, secrets, cursor = {}, opts = {}) {
  const apiKey = String(secrets.apiKey || secrets.accessToken || '').trim();
  if (!apiKey) throw new Error('Linear connector requires an API key or OAuth token.');
  const cfg = connector.config || {};
  const fetchOpts = opts.fetchOpts || {};
  const lookbackHours = Math.max(1, Math.min(720, Number(cfg.initialLookbackHours) || 72));
  const since = cursor.lastPolledAt || new Date(Date.now() - lookbackHours * 3600 * 1000).toISOString();
  const teamKeys = Array.isArray(cfg.teamKeys) ? cfg.teamKeys.map(k => String(k).trim().toUpperCase()).filter(Boolean) : [];
  const maxPages = Math.max(1, Math.min(4, Number(cfg.maxPages) || 2));
  let after = null;
  let rateLimitedCount = 0;
  const signals = [];

  const query = `query PollIssues($after: String, $since: DateTimeOrDuration!) {
    issues(first: 40, after: $after, filter: { updatedAt: { gte: $since } }) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id identifier title description url updatedAt createdAt priority
        state { name type }
        team { key name }
        creator { name email }
        comments(first: 10) {
          nodes { id body createdAt url user { name email } }
        }
      }
    }
  }`;

  for (let p = 0; p < maxPages; p++) {
    const res = await linearGraphql(cfg.apiUrl, apiKey, query, { after, since }, { fetchOpts });
    rateLimitedCount += res.rateLimitedCount;
    const issues = res.data && res.data.issues;
    const nodes = (issues && Array.isArray(issues.nodes)) ? issues.nodes : [];
    for (const it of nodes) {
      if (!it || !it.id) continue;
      const tKey = (it.team && it.team.key) || 'LINEAR';
      if (teamKeys.length && !teamKeys.includes(tKey.toUpperCase())) continue;
      const sender = (it.creator && it.creator.name) || 'Linear';
      const stateName = (it.state && it.state.name) || '';
      signals.push(makeTeamSignal(connector, {
        source: 'linear',
        account: connector.account || tKey,
        ts: it.updatedAt || it.createdAt || new Date().toISOString(),
        sender,
        senderId: (it.creator && it.creator.email) || '',
        channel: `Linear · ${tKey}`,
        channelOrRepo: tKey,
        threadId: `linear:${it.identifier || it.id}`,
        title: `${it.identifier || it.id}: ${it.title || ''}${stateName ? ` [${stateName}]` : ''}`,
        body: String(it.description || '').slice(0, 8000),
        url: it.url || '',
        raw: { issueId: it.id, identifier: it.identifier || '', teamKey: tKey, state: stateName, priority: it.priority },
      }, { projectNames: opts.projectNames }));

      for (const c of ((it.comments && it.comments.nodes) || [])) {
        if (!c || !c.id || !c.body) continue;
        if (c.createdAt && c.createdAt < since) continue;
        const cSender = (c.user && c.user.name) || 'Linear';
        signals.push(makeTeamSignal(connector, {
          source: 'linear',
          account: connector.account || tKey,
          ts: c.createdAt || it.updatedAt || new Date().toISOString(),
          sender: cSender,
          senderId: (c.user && c.user.email) || '',
          channel: `Linear · ${tKey}`,
          channelOrRepo: tKey,
          threadId: `linear:${it.identifier || it.id}`,
          title: `Comment on ${it.identifier || it.id} by ${cSender}`,
          body: String(c.body || '').slice(0, 8000),
          url: c.url || (it.url ? `${it.url}#comment-${c.id}` : ''),
          raw: { issueId: it.id, identifier: it.identifier || '', teamKey: tKey, commentId: c.id },
        }, { projectNames: opts.projectNames }));
      }
    }
    const pageInfo = issues && issues.pageInfo;
    if (!pageInfo || !pageInfo.hasNextPage || !pageInfo.endCursor) break;
    after = pageInfo.endCursor;
  }

  return {
    signals,
    rateLimited: rateLimitedCount > 0,
    nextCursor: {
      ...cursor,
      lastPolledAt: new Date().toISOString(),
      status: 'ok',
      lastCount: signals.length,
    },
  };
}

function handleLinearWebhook(connector, secrets, { headers, rawBody, nowMs = Date.now(), projectNames = [] } = {}) {
  const sigCheck = verifyLinearSignature({
    webhookSecret: secrets.webhookSecret,
    headers,
    rawBody,
    nowMs,
  });
  if (!sigCheck.ok) {
    return { ok: false, status: 401, error: sigCheck.reason, replayRejected: Boolean(sigCheck.replayRejected) };
  }
  const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || '');
  let p;
  try { p = JSON.parse(bodyStr); } catch {
    return { ok: false, status: 400, error: 'Invalid Linear webhook JSON.' };
  }
  const type = String(p.type || '');
  const d = p.data || {};
  const signals = [];

  if (type === 'Issue' && d.id) {
    const teamKey = (d.team && d.team.key) || (String(d.identifier || '').split('-')[0]) || 'LINEAR';
    const stateName = (d.state && d.state.name) || '';
    const sender = (d.creator && d.creator.name) || (p.actor && p.actor.name) || 'Linear';
    signals.push(makeTeamSignal(connector, {
      source: 'linear',
      account: connector.account || teamKey,
      ts: d.updatedAt || d.createdAt || new Date(nowMs).toISOString(),
      sender,
      senderId: (d.creator && d.creator.email) || '',
      channel: `Linear · ${teamKey}`,
      channelOrRepo: teamKey,
      threadId: `linear:${d.identifier || d.id}`,
      title: `${d.identifier || d.id}: ${d.title || ''}${stateName ? ` [${stateName}]` : ''}`,
      body: String(d.description || '').slice(0, 8000),
      url: p.url || d.url || '',
      raw: { issueId: d.id, identifier: d.identifier || '', teamKey, state: stateName, action: p.action || '', via: 'webhook' },
    }, { projectNames }));
  } else if (type === 'Comment' && d.id) {
    const issue = d.issue || {};
    const teamKey = (issue.team && issue.team.key) || (String(issue.identifier || '').split('-')[0]) || 'LINEAR';
    const sender = (d.user && d.user.name) || (p.actor && p.actor.name) || 'Linear';
    signals.push(makeTeamSignal(connector, {
      source: 'linear',
      account: connector.account || teamKey,
      ts: d.updatedAt || d.createdAt || new Date(nowMs).toISOString(),
      sender,
      senderId: (d.user && d.user.email) || '',
      channel: `Linear · ${teamKey}`,
      channelOrRepo: teamKey,
      threadId: `linear:${issue.identifier || d.issueId || d.id}`,
      title: `Comment on ${issue.identifier || d.issueId || 'issue'} by ${sender}`,
      body: String(d.body || '').slice(0, 8000),
      url: p.url || d.url || '',
      raw: { issueId: d.issueId || issue.id || '', identifier: issue.identifier || '', teamKey, commentId: d.id, via: 'webhook' },
    }, { projectNames }));
  }

  return { ok: true, status: 200, responseBody: { ok: true }, signals };
}

// ============================================================================
// 6. OFFICIAL JIRA CONNECTOR (REST API + Signed Webhook)
// ============================================================================

function jiraAuthHeaders(connector, secrets) {
  const cfg = connector.config || {};
  if (secrets.accessToken) return { Authorization: `Bearer ${secrets.accessToken}` };
  if (cfg.email && (secrets.apiToken || secrets.apiKey)) {
    const basic = Buffer.from(`${cfg.email}:${secrets.apiToken || secrets.apiKey}`).toString('base64');
    return { Authorization: `Basic ${basic}` };
  }
  throw new Error('Jira connector requires accessToken OR email + apiToken.');
}

async function testJira(connector, secrets, opts = {}) {
  const started = Date.now();
  const cfg = connector.config || {};
  const apiBase = String(cfg.apiBase || '').replace(/\/+$/, '');
  if (!apiBase) throw new Error('Jira connector requires apiBase (e.g. https://company.atlassian.net).');
  const { data } = await apiFetch(`${apiBase}/rest/api/3/myself`, {
    ...(opts.fetchOpts || {}),
    headers: jiraAuthHeaders(connector, secrets),
  });
  return {
    ok: true,
    provider: 'jira',
    account: (data && (data.emailAddress || data.displayName)) || connector.account || 'jira',
    details: { displayName: data && data.displayName, webhookSigned: Boolean(secrets.webhookSecret) },
    ms: Date.now() - started,
  };
}

async function pollJira(connector, secrets, cursor = {}, opts = {}) {
  const cfg = connector.config || {};
  const apiBase = String(cfg.apiBase || '').replace(/\/+$/, '');
  if (!apiBase) throw new Error('Jira connector requires apiBase.');
  const fetchOpts = opts.fetchOpts || {};
  const jql = String(cfg.jql || 'updated >= -48h ORDER BY updated DESC').trim();
  const res = await apiFetch(`${apiBase}/rest/api/3/search/jql?jql=${encodeURIComponent(jql)}&maxResults=30&fields=summary,description,status,reporter,project,updated,created`, {
    ...fetchOpts,
    headers: jiraAuthHeaders(connector, secrets),
  });
  const issues = Array.isArray(res.data && res.data.issues) ? res.data.issues : [];
  const signals = [];
  for (const it of issues) {
    if (!it || !it.key) continue;
    const f = it.fields || {};
    const projKey = (f.project && f.project.key) || it.key.split('-')[0] || 'JIRA';
    const sender = (f.reporter && f.reporter.displayName) || 'Jira';
    const body = typeof f.description === 'string' ? f.description : JSON.stringify(f.description || '').slice(0, 4000);
    signals.push(makeTeamSignal(connector, {
      source: 'jira',
      account: connector.account || projKey,
      ts: f.updated || f.created || new Date().toISOString(),
      sender,
      senderId: (f.reporter && f.reporter.emailAddress) || '',
      channel: `Jira · ${projKey}`,
      channelOrRepo: projKey,
      threadId: `jira:${it.key}`,
      title: `${it.key}: ${f.summary || ''}${f.status && f.status.name ? ` [${f.status.name}]` : ''}`,
      body,
      url: `${apiBase}/browse/${it.key}`,
      raw: { issueKey: it.key, issueId: it.id, projectKey: projKey, status: f.status && f.status.name },
    }, { projectNames: opts.projectNames }));
  }
  return {
    signals,
    rateLimited: res.rateLimitedCount > 0,
    nextCursor: { ...cursor, lastPolledAt: new Date().toISOString(), status: 'ok', lastCount: signals.length },
  };
}

function handleJiraWebhook(connector, secrets, { headers, rawBody, projectNames = [] } = {}) {
  const sigCheck = verifyJiraSignature({ webhookSecret: secrets.webhookSecret, headers, rawBody });
  if (!sigCheck.ok) return { ok: false, status: 401, error: sigCheck.reason };
  const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || '');
  let p;
  try { p = JSON.parse(bodyStr); } catch {
    return { ok: false, status: 400, error: 'Invalid Jira webhook JSON.' };
  }
  const issue = p.issue || {};
  if (!issue.key) return { ok: true, status: 200, responseBody: { ok: true, ignored: true }, signals: [] };
  const f = issue.fields || {};
  const projKey = (f.project && f.project.key) || issue.key.split('-')[0] || 'JIRA';
  const comment = p.comment || null;
  const sender = (comment && comment.author && comment.author.displayName) || (p.user && p.user.displayName) || 'Jira';
  const sig = makeTeamSignal(connector, {
    source: 'jira',
    account: connector.account || projKey,
    ts: (comment && comment.updated) || f.updated || new Date().toISOString(),
    sender,
    channel: `Jira · ${projKey}`,
    channelOrRepo: projKey,
    threadId: `jira:${issue.key}`,
    title: comment ? `Comment on ${issue.key} by ${sender}` : `${issue.key}: ${f.summary || ''}`,
    body: comment ? String(comment.body || '') : String(typeof f.description === 'string' ? f.description : ''),
    url: `${String((connector.config && connector.config.apiBase) || '').replace(/\/+$/, '')}/browse/${issue.key}`,
    raw: { issueKey: issue.key, issueId: issue.id, projectKey: projKey, ...(comment ? { commentId: comment.id } : {}), via: 'webhook' },
  }, { projectNames });
  return { ok: true, status: 200, responseBody: { ok: true }, signals: [sig] };
}

// ============================================================================
// UNIFIED COMPANY CONNECTOR DISPATCHER
// ============================================================================

async function testCompanyConnector(connector, secrets = {}, opts = {}) {
  const kind = normalizeCompanyConnectorKind(connector && connector.kind);
  switch (kind) {
    case 'slack': return testSlack(connector, secrets, opts);
    case 'github': return testGithub(connector, secrets, opts);
    case 'google_workspace': return testGoogleWorkspace(connector, secrets, opts);
    case 'microsoft_365': return testMicrosoft365(connector, secrets, opts);
    case 'linear': return testLinear(connector, secrets, opts);
    case 'jira': return testJira(connector, secrets, opts);
    default: throw S.fail(`Unsupported company connector kind: ${kind}`);
  }
}

async function pollCompanyConnector(connector, secrets = {}, cursor = {}, opts = {}) {
  const kind = normalizeCompanyConnectorKind(connector && connector.kind);
  switch (kind) {
    case 'slack': return pollSlack(connector, secrets, cursor, opts);
    case 'github': return pollGithub(connector, secrets, cursor, opts);
    case 'google_workspace': return pollGoogleWorkspace(connector, secrets, cursor, opts);
    case 'microsoft_365': return pollMicrosoft365(connector, secrets, cursor, opts);
    case 'linear': return pollLinear(connector, secrets, cursor, opts);
    case 'jira': return pollJira(connector, secrets, cursor, opts);
    default: throw S.fail(`Unsupported company connector kind: ${kind}`);
  }
}

function handleCompanyWebhook(provider, connector, secrets = {}, reqCtx = {}) {
  const kind = normalizeCompanyConnectorKind(provider);
  switch (kind) {
    case 'slack': return handleSlackWebhook(connector, secrets, reqCtx);
    case 'github': return handleGithubWebhook(connector, secrets, reqCtx);
    case 'linear': return handleLinearWebhook(connector, secrets, reqCtx);
    case 'jira': return handleJiraWebhook(connector, secrets, reqCtx);
    default: return { ok: false, status: 404, error: `Webhooks are not supported for provider: ${kind}` };
  }
}

module.exports = {
  COMPANY_CONNECTOR_KINDS,
  COMPANY_CONNECTOR_KIND_SET,
  COMPANY_SECRET_KEYS,
  COMPANY_SECRET_KEY_SET,
  WEBHOOK_REPLAY_WINDOW_SEC,
  normalizeCompanyConnectorKind,
  maskSecretValue,
  isMaskedPlaceholder,
  splitConnectorConfigSecrets,
  normalizeGroups,
  normalizeProjectMap,
  normalizeChannelGroups,
  mapToTeamProject,
  resolveAllowedGroups,
  verifySlackSignature,
  verifyGithubSignature,
  verifyLinearSignature,
  verifyJiraSignature,
  apiFetch,
  assertSafeConnectorUrl,
  buildGoogleOAuthAuthorizeUrl,
  exchangeOAuthCode,
  refreshOAuthToken,
  refreshViaOAuthBroker,
  fetchClientCredentialsToken,
  mintGoogleServiceAccountJwt,
  postSlackMessage,
  testCompanyConnector,
  pollCompanyConnector,
  handleCompanyWebhook,
};
