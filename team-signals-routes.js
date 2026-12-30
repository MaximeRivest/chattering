'use strict';
// team-signals-routes.js — Modular HTTP API & Cryptographically Signed Webhook Router (design/126).
//
// ZERO `fs` and ZERO `child_process` touches (100% disk-ratchet clean).
// Wired cleanly into `server.js` and classified in `policy.js`:
//   - Before sign-in (cryptographically signed HMAC + replay guard BEFORE parsing/trusting):
//       POST /api/webhooks/slack[/:connectorId]
//       POST /api/webhooks/github[/:connectorId]
//       POST /api/webhooks/linear[/:connectorId]
//   - Authenticated (member minimum; guests & walled accounts denied):
//       /api/team-signals, /api/team-signals/*
//       /api/team-connectors, /api/team-connectors/* (GET masked for members; mutations/test/poll admin-only!)
//       /api/team-systems, /api/team-systems/* (project owners & admins manage; authorized approvers decide!)

//   - Owner-only Stateless One-Click OAuth Broker Client (design/130):
//       GET  /api/team/connectors/oauth/providers
//       POST /api/team/connectors/oauth/start
//       GET  /api/team/connectors/oauth/callback
//       POST /api/team/connectors/oauth/complete

const crypto = require('node:crypto');
const S = require('./signals.js');
const CC = require('./company-connectors.js');
const TSE = require('./team-systems-engine.js');
const OAuthBroker = require('./anywhere/oauth-broker.js');

const MAX_JSON_BYTES = 512 * 1024;
const MAX_WEBHOOK_BYTES = 1024 * 1024;
const WEBHOOK_RATE_MAP_MAX = 4096;
const OAUTH_PENDING_TTL_MS = 10 * 60 * 1000; // 10 minutes, single-use
const OAUTH_PENDING_MAX = 512;
const OAUTH_CONSUMED_MAX = 4096;
const DEFAULT_OAUTH_BROKER_URL = 'https://auth.rockfrog.ai';
const OAUTH_EXTRA_CONFIG_ALLOWLIST = new Set([
  'org', 'repos', 'sharedEmail', 'mailbox', 'tenantId', 'calendarIds', 'channelIds',
  'apiBase', 'gmailApiBase', 'calendarApiBase', 'driveApiBase', 'graphApiBase',
  'projectMap', 'channelGroups', 'watchGmail', 'watchCalendar', 'watchDrive', 'watchMail',
]);

function clientIpOf(req) {
  const raw = (req && req.socket && req.socket.remoteAddress) || 'unknown';
  return String(raw).replace(/^::ffff:/, '');
}

function createWindowLimiter({ max, windowMs }) {
  const buckets = new Map();
  return function hit(key, nowMs = Date.now(), { peekOnly = false } = {}) {
    const k = String(key || 'unknown');
    if (buckets.size > WEBHOOK_RATE_MAP_MAX && !buckets.has(k)) {
      for (const [bk, arr] of buckets.entries()) {
        const fresh = arr.filter(ts => nowMs - ts < windowMs);
        if (fresh.length) buckets.set(bk, fresh);
        else buckets.delete(bk);
      }
      if (buckets.size > WEBHOOK_RATE_MAP_MAX) {
        const oldest = buckets.keys().next().value;
        if (oldest !== undefined) buckets.delete(oldest);
      }
    }
    const prev = buckets.get(k) || [];
    const recent = prev.filter(ts => nowMs - ts < windowMs);
    if (recent.length >= max) {
      buckets.set(k, recent);
      return false;
    }
    if (!peekOnly) recent.push(nowMs);
    buckets.set(k, recent);
    return true;
  };
}

function safeDecodeParam(raw) {
  try { return decodeURIComponent(String(raw || '')); } catch {
    throw Object.assign(new Error('Malformed URL parameter.'), { status: 400 });
  }
}

function readRawBody(req, maxBytes = MAX_JSON_BYTES) {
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
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJsonBody(req, maxBytes = MAX_JSON_BYTES) {
  const buf = await readRawBody(req, maxBytes);
  const text = buf.toString('utf8').trim();
  if (!text) return {};
  try { return JSON.parse(text); }
  catch { throw Object.assign(new Error('Invalid JSON body.'), { status: 400 }); }
}

function sendJson(res, status, data) {
  if (res.writableEnded) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(data));
}

function userIdOf(identity) {
  return (identity && identity.user && identity.user.id) ? String(identity.user.id) : 'owner';
}

function deriveRequestOrigin(req) {
  const host = String((req && req.headers && req.headers.host) || '').trim();
  if (!host) return '';
  const fwdProto = String((req && req.headers && req.headers['x-forwarded-proto']) || '').split(',')[0].trim().toLowerCase();
  const proto = (fwdProto === 'https' || fwdProto === 'http')
    ? fwdProto
    : (req && req.socket && req.socket.encrypted ? 'https' : 'http');
  try {
    return new URL(`${proto}://${host}`).origin;
  } catch {
    return '';
  }
}

function safeOriginOf(rawUrl) {
  try {
    return rawUrl ? new URL(String(rawUrl)).origin : '';
  } catch {
    return '';
  }
}

function renderOAuthCallbackHtml(cspNonce) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>Completing Rockfrog OAuth…</title>
<style>
  :root { color-scheme: light dark; }
  body {
    margin: 0; padding: 32px 20px;
    font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    display: flex; align-items: center; justify-content: center; min-height: 100vh;
    box-sizing: border-box;
    background: Canvas; color: CanvasText;
  }
  .card {
    max-width: 460px; width: 100%; padding: 20px 22px;
    border: 1px solid GrayText; border-radius: 10px;
  }
  h1 { margin: 0 0 8px; font-size: 16px; }
  p { margin: 0 0 12px; opacity: 0.85; word-break: break-word; }
  .err { font-weight: 600; }
  a.btn {
    display: inline-block; padding: 7px 14px; border-radius: 7px;
    border: 1px solid currentColor; color: inherit; text-decoration: none; font-weight: 600;
  }
</style>
</head>
<body>
<div class="card">
  <h1 id="title">Securing your company connector…</h1>
  <p id="status">Decrypting OAuth envelope inside your Hub vault.</p>
  <p id="actions" style="display:none"><a class="btn" href="/#systems">Return to Company Connectors</a></p>
</div>
<script nonce="${cspNonce}">
(async function () {
  'use strict';
  const titleEl = document.getElementById('title');
  const statusEl = document.getElementById('status');
  const actionsEl = document.getElementById('actions');
  function notifyOpener(msg) {
    try {
      if (window.opener && !window.opener.closed) {
        window.opener.postMessage({ type: 'chattering-oauth-result', ...msg }, window.location.origin);
      }
    } catch {}
  }
  function showError(msg) {
    titleEl.textContent = 'Connection did not complete';
    statusEl.className = 'err';
    statusEl.textContent = msg || 'OAuth authorization failed.';
    actionsEl.style.display = '';
    notifyOpener({ ok: false, error: msg || 'OAuth authorization failed.' });
  }
  const rawHash = String(window.location.hash || '').replace(/^#/, '');
  // Immediately scrub encrypted envelope from browser URL & history.
  try { window.history.replaceState(null, '', window.location.pathname); } catch {}
  const params = new URLSearchParams(rawHash);
  const err = params.get('error');
  if (err) {
    const desc = params.get('error_description') || err;
    showError(desc);
    return;
  }
  const envelope = params.get('envelope');
  if (!envelope) {
    showError('Missing encrypted OAuth envelope in callback fragment. Please start again from Company Connectors.');
    return;
  }
  try {
    const resp = await fetch('/api/team/connectors/oauth/complete', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ envelope }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data.ok) {
      showError(data.error || ('Hub rejected OAuth completion (' + resp.status + ').'));
      return;
    }
    const name = (data.connector && data.connector.name) || 'Company connector';
    titleEl.textContent = 'Connected ' + name;
    statusEl.textContent = 'Encrypted and stored in your Hub AES-256-GCM vault. Returning to Chattering…';
    notifyOpener({ ok: true, connector: data.connector });
    if (window.opener && !window.opener.closed) {
      setTimeout(() => { try { window.close(); } catch {} }, 450);
    } else {
      setTimeout(() => { window.location.replace('/#systems'); }, 500);
    }
  } catch (e) {
    showError((e && e.message) || 'Network error while completing OAuth connection.');
  }
})();
</script>
</body>
</html>`;
}

function createTeamSignalsRoutes({
  store,
  engine,
  isOwnerTier = id => Boolean(id && ['console', 'owner', 'admin'].includes(id.tier)),
  isProjectOwner = () => false,
  canSeeProject = () => true,
  listProjectsFor = () => [],
  listGroups = () => [],
  removeTeamSignalIndex = null,
  broadcast = null,
  webhookRateMaxPerMin = 120,
  webhookAuthFailMaxPer5Min = 25,
  getOAuthBrokerUrl = () => String(process.env.CHATTERING_OAUTH_BROKER_URL || DEFAULT_OAUTH_BROKER_URL).trim(),
  getEffectivePublicUrl = () => '',
  oauthFetchImpl = null,
  oauthNowMs = () => Date.now(),
} = {}) {
  if (!store || !engine) throw new Error('createTeamSignalsRoutes requires store and engine.');

  const allowWebhookReq = createWindowLimiter({ max: webhookRateMaxPerMin, windowMs: 60 * 1000 });
  const allowWebhookFail = createWindowLimiter({ max: webhookAuthFailMaxPer5Min, windowMs: 5 * 60 * 1000 });

  // Ephemeral in-memory Hub OAuth session store (private keys NEVER touch disk).
  const oauthPending = new Map();        // nonce -> { stateId, nonce, provider, actorId, privateKey, hubPubB64, returnTo, brokerUrl, ... }
  const oauthConsumedNonces = new Map(); // nonce -> retainUntilMs (ensures replay returns 409 Conflict)
  let oauthProviderCache = null;         // { brokerUrl, fetchedAtMs, data }

  function pruneOAuthMaps(now = oauthNowMs()) {
    for (const [k, rec] of oauthPending.entries()) {
      if (now > rec.expiresAtMs) oauthPending.delete(k);
    }
    for (const [k, until] of oauthConsumedNonces.entries()) {
      if (now > until) oauthConsumedNonces.delete(k);
    }
    while (oauthPending.size >= OAUTH_PENDING_MAX) {
      const oldest = oauthPending.keys().next().value;
      if (oldest === undefined) break;
      oauthPending.delete(oldest);
    }
    while (oauthConsumedNonces.size >= OAUTH_CONSUMED_MAX) {
      const oldest = oauthConsumedNonces.keys().next().value;
      if (oldest === undefined) break;
      oauthConsumedNonces.delete(oldest);
    }
  }

  function resolveBrokerUrl() {
    const raw = typeof getOAuthBrokerUrl === 'function' ? String(getOAuthBrokerUrl() || '').trim() : '';
    const url = (raw || DEFAULT_OAUTH_BROKER_URL).replace(/\/+$/, '');
    CC.assertSafeConnectorUrl(url);
    return url;
  }

  function allowedHubOrigins(req) {
    const out = new Set();
    const reqOrigin = deriveRequestOrigin(req);
    if (reqOrigin) out.add(reqOrigin);
    const pub = typeof getEffectivePublicUrl === 'function' ? safeOriginOf(getEffectivePublicUrl()) : '';
    if (pub) out.add(pub);
    return out;
  }

  function assertSameOriginCsrf(req, identity) {
    const originHeader = String((req && req.headers && req.headers.origin) || '').trim();
    const allowed = allowedHubOrigins(req);
    if (originHeader) {
      let parsedOrigin = '';
      try {
        const u = new URL(originHeader);
        parsedOrigin = u.origin;
      } catch {
        throw Object.assign(new Error('Invalid Origin header.'), { status: 403, code: 'CSRF_ORIGIN_MISMATCH' });
      }
      if (!parsedOrigin || parsedOrigin === 'null' || !allowed.has(parsedOrigin)) {
        throw Object.assign(new Error('Cross-origin request rejected (CSRF Origin mismatch).'), { status: 403, code: 'CSRF_ORIGIN_MISMATCH' });
      }
      return;
    }
    // Browsers always send Origin on same-origin POST; reject cookie-authenticated POSTs lacking Origin.
    if (!identity || identity.via !== 'bearer') {
      throw Object.assign(new Error('Missing Origin header on OAuth request (CSRF protection).'), { status: 403, code: 'CSRF_ORIGIN_MISSING' });
    }
  }

  function resolveHubCallbackUrl(req) {
    const reqOrigin = deriveRequestOrigin(req);
    const pubUrl = typeof getEffectivePublicUrl === 'function' ? String(getEffectivePublicUrl() || '').trim().replace(/\/+$/, '') : '';
    const pubOrigin = safeOriginOf(pubUrl);

    let chosenBase = '';
    if (pubOrigin && reqOrigin) {
      try {
        const pubHost = new URL(pubOrigin).hostname.toLowerCase();
        const reqHost = new URL(reqOrigin).hostname.toLowerCase();
        // If accessed via the public hostname behind TLS-terminating proxy, prefer publicUrl (https://).
        if (pubHost === reqHost) chosenBase = pubUrl;
      } catch {}
    }
    if (!chosenBase && reqOrigin) chosenBase = reqOrigin;
    if (!chosenBase && pubUrl) chosenBase = pubUrl;
    if (!chosenBase) {
      throw Object.assign(new Error('Could not determine Hub origin for OAuth callback URL.'), { status: 400, code: 'INVALID_RETURN_TO' });
    }
    const candidate = `${chosenBase.replace(/\/+$/, '')}${OAuthBroker.CALLBACK_PATH_SUFFIX}`;
    const check = OAuthBroker.validateReturnTo(candidate);
    if (!check.ok) {
      throw Object.assign(
        new Error(`Hub callback URL "${candidate}" cannot be used with Rockfrog OAuth: ${check.error} Configure HTTPS (CHATTERING_PUBLIC_URL) or access via localhost.`),
        { status: 400, code: 'INVALID_RETURN_TO' }
      );
    }
    return check.url;
  }

  function sanitizeExtraConfig(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const [k, v] of Object.entries(raw)) {
      if (CC.COMPANY_SECRET_KEY_SET.has(k)) continue;
      if (!OAUTH_EXTRA_CONFIG_ALLOWLIST.has(k)) continue;
      out[k] = v;
    }
    return out;
  }

  function buildConnectorFromOAuthPayload(entry, payload) {
    const kind = entry.provider;
    const existing = entry.connectorId ? store.getConnector(entry.connectorId) : null;
    const extra = entry.extraConfig || {};
    const expiresIn = Number(payload.expiresIn);
    const accessTokenExpiresAt = Number.isFinite(expiresIn) && expiresIn > 0
      ? new Date(oauthNowMs() + expiresIn * 1000).toISOString()
      : undefined;

    const basePublic = {
      ...extra,
      oauthVia: 'rockfrog_broker',
      oauthBrokerUrl: entry.brokerUrl,
      oauthScope: String(payload.scope || ''),
      oauthConnectedAt: new Date(oauthNowMs()).toISOString(),
      ...(accessTokenExpiresAt ? { accessTokenExpiresAt } : {}),
    };

    let account = String(payload.account || '').trim();
    let defaultName = kind;
    const config = { ...basePublic };

    if (kind === 'slack') {
      const botToken = String(payload.botToken || payload.accessToken || '').trim();
      if (!botToken) throw Object.assign(new Error('OAuth payload missing Slack bot token.'), { status: 400 });
      config.botToken = botToken;
      if (payload.refreshToken) config.refreshToken = String(payload.refreshToken);
      if (payload.meta && payload.meta.teamId) config.teamId = String(payload.meta.teamId);
      if (payload.meta && payload.meta.botUserId) config.botUserId = String(payload.meta.botUserId);
      if (payload.meta && payload.meta.appId) config.appId = String(payload.meta.appId);
      account = account || (payload.meta && payload.meta.teamName) || 'slack';
      defaultName = account && account !== 'slack' ? `${account} Slack` : 'Slack App';
    } else if (kind === 'github') {
      const token = String(payload.token || payload.accessToken || '').trim();
      if (!token) throw Object.assign(new Error('OAuth payload missing GitHub token.'), { status: 400 });
      config.token = token;
      if (payload.refreshToken) config.refreshToken = String(payload.refreshToken);
      config.scopeMode = entry.scopeMode === 'readonly' ? 'readonly' : 'default';
      account = account || String(extra.org || '').trim() || 'github';
      defaultName = account && account !== 'github' ? `${account} GitHub` : 'GitHub';
    } else if (kind === 'google_workspace') {
      const accessToken = String(payload.accessToken || '').trim();
      if (!accessToken) throw Object.assign(new Error('OAuth payload missing Google access token.'), { status: 400 });
      config.accessToken = accessToken;
      if (payload.refreshToken) config.refreshToken = String(payload.refreshToken);
      const sharedEmail = String(extra.sharedEmail || account || '').trim();
      if (sharedEmail) config.sharedEmail = sharedEmail;
      if (config.watchGmail === undefined) config.watchGmail = true;
      if (config.watchCalendar === undefined) config.watchCalendar = true;
      if (config.watchDrive === undefined) config.watchDrive = true;
      account = sharedEmail || 'google_workspace';
      defaultName = sharedEmail ? `Google Workspace (${sharedEmail})` : 'Google Workspace';
    } else if (kind === 'microsoft_365') {
      const accessToken = String(payload.accessToken || '').trim();
      if (!accessToken) throw Object.assign(new Error('OAuth payload missing Microsoft 365 access token.'), { status: 400 });
      config.accessToken = accessToken;
      if (payload.refreshToken) config.refreshToken = String(payload.refreshToken);
      config.tenantId = String(extra.tenantId || (payload.meta && payload.meta.tenantId) || 'common').trim();
      const mailbox = String(extra.mailbox || account || 'me').trim();
      config.mailbox = mailbox;
      if (config.watchMail === undefined) config.watchMail = true;
      if (config.watchCalendar === undefined) config.watchCalendar = true;
      account = mailbox !== 'me' ? mailbox : (account || 'microsoft_365');
      defaultName = account && account !== 'microsoft_365' ? `Microsoft 365 (${account})` : 'Microsoft 365';
    } else {
      throw Object.assign(new Error(`Unsupported OAuth provider: ${kind}`), { status: 400 });
    }

    return {
      ...(existing ? { id: existing.id } : {}),
      kind,
      name: entry.connectorName || (existing && existing.name) || defaultName,
      account: account || (existing && existing.account) || kind,
      defaultProject: entry.defaultProject !== undefined ? entry.defaultProject : (existing ? existing.defaultProject : null),
      allowedGroups: entry.allowedGroups !== undefined ? entry.allowedGroups : (existing ? existing.allowedGroups : []),
      enabled: existing ? existing.enabled : true,
      config,
    };
  }

  async function probeOAuthBrokerProviders(brokerUrl, { forceRefresh = false } = {}) {
    const now = oauthNowMs();
    const isLoopback = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(brokerUrl);
    if (!forceRefresh && !isLoopback && oauthProviderCache && oauthProviderCache.brokerUrl === brokerUrl && (now - oauthProviderCache.fetchedAtMs) < 15000) {
      return oauthProviderCache.data;
    }

    const fetchFn = oauthFetchImpl || globalThis.fetch;
    let reachable = false;
    let brokerError = null;
    let healthProviders = {};
    try {
      const r = await fetchFn(`${brokerUrl}/healthz`, {
        method: 'GET',
        redirect: 'manual',
        headers: { Accept: 'application/json', 'User-Agent': 'Chattering-Hub-OAuth/1.0' },
        signal: AbortSignal.timeout(3500),
      });
      if (r.ok) {
        const json = await r.json().catch(() => null);
        if (json && json.ok === true && json.providers && typeof json.providers === 'object') {
          reachable = true;
          healthProviders = json.providers;
        } else {
          brokerError = 'Broker /healthz returned unexpected payload.';
        }
      } else {
        brokerError = `Broker answered HTTP ${r.status}.`;
      }
    } catch (e) {
      brokerError = (e && e.message) ? String(e.message).slice(0, 140) : 'Broker unreachable';
    }

    const providers = OAuthBroker.SUPPORTED_PROVIDERS.map(id => {
      const spec = OAuthBroker.PROVIDER_SPECS[id];
      return {
        kind: id,
        label: spec.label,
        available: Boolean(reachable && healthProviders[id] === true),
        scopes: [...spec.scopes],
        ...(spec.readonlyScopes ? { readonlyScopes: [...spec.readonlyScopes] } : {}),
        note: spec.note,
      };
    });

    const data = {
      ok: true,
      brokerUrl,
      brokerReachable: reachable,
      ...(brokerError ? { brokerError } : {}),
      providers,
    };
    if (!isLoopback) {
      oauthProviderCache = { brokerUrl, fetchedAtMs: now, data };
    }
    return data;
  }

  // ---- Owner-Only Stateless OAuth Broker Routes (design/130) ---------------

  async function handleOAuthRequest(req, res, u, identity, clientIp = '') {
    const method = String(req.method || 'GET').toUpperCase();
    const pathname = u.pathname;
    const uid = userIdOf(identity);
    const ip = clientIp || clientIpOf(req);

    if (isGuestOrWalled(identity) || !isOwnerTier(identity)) {
      return sendJson(res, 403, { error: 'Only administrators can connect or configure company OAuth connectors.' });
    }

    try {
      if (pathname === '/api/team/connectors/oauth/providers' && method === 'GET') {
        const brokerUrl = resolveBrokerUrl();
        const forceRefresh = u.searchParams.get('refresh') === '1';
        const info = await probeOAuthBrokerProviders(brokerUrl, { forceRefresh });
        return sendJson(res, 200, info);
      }

      if (pathname === '/api/team/connectors/oauth/start' && method === 'POST') {
        assertSameOriginCsrf(req, identity);
        pruneOAuthMaps();
        const body = await readJsonBody(req);
        const rawKind = String(body.kind || body.provider || '').trim().toLowerCase();
        let kind;
        try {
          kind = CC.normalizeCompanyConnectorKind(rawKind);
        } catch {
          kind = rawKind;
        }
        if (!OAuthBroker.SUPPORTED_PROVIDER_SET.has(kind)) {
          return sendJson(res, 400, {
            error: `One-click OAuth is not available for "${rawKind || '(empty)'}". Supported: ${OAuthBroker.SUPPORTED_PROVIDERS.join(', ')}.`,
            code: 'OAUTH_UNSUPPORTED_PROVIDER',
          });
        }

        const brokerUrl = resolveBrokerUrl();
        const returnTo = resolveHubCallbackUrl(req);
        const keyPair = OAuthBroker.generateEphemeralX25519KeyPair();
        const nonce = crypto.randomBytes(24).toString('base64url');
        const stateId = 'oauth_' + crypto.randomBytes(12).toString('hex');
        const now = oauthNowMs();
        const expiresAtMs = now + OAUTH_PENDING_TTL_MS;
        const scopeMode = String(body.scopeMode || 'default').trim().toLowerCase() === 'readonly' ? 'readonly' : 'default';

        const pendingEntry = {
          stateId,
          nonce,
          provider: kind,
          actorId: uid,
          privateKey: keyPair.privateKey,
          hubPubB64: keyPair.publicKeyB64,
          returnTo,
          brokerUrl,
          connectorId: body.connectorId ? S.cleanStr(body.connectorId, 80) : null,
          connectorName: body.connectorName !== undefined
            ? S.cleanStr(body.connectorName, 120)
            : (body.name !== undefined ? S.cleanStr(body.name, 120) : ''),
          defaultProject: body.defaultProject !== undefined ? (S.cleanStr(body.defaultProject || '', 120) || null) : undefined,
          allowedGroups: body.allowedGroups !== undefined ? CC.normalizeGroups(body.allowedGroups) : undefined,
          scopeMode,
          extraConfig: sanitizeExtraConfig(body.config),
          createdAtMs: now,
          expiresAtMs,
          failCount: 0,
        };
        oauthPending.set(nonce, pendingEntry);

        const qs = new URLSearchParams({
          return_to: returnTo,
          hub_pub: keyPair.publicKeyB64,
          nonce,
        });
        if (kind === 'github' && scopeMode === 'readonly') {
          qs.set('scope_mode', 'readonly');
        }
        const authorizeUrl = `${brokerUrl}/start/${encodeURIComponent(kind)}?${qs.toString()}`;

        engine.audit({
          action: 'team_connector.oauth_started',
          actorId: uid,
          actorName: (identity && identity.user && identity.user.name) || '',
          targetType: 'team_connector',
          targetId: pendingEntry.connectorId || stateId,
          ip,
          ok: true,
          detail: {
            kind,
            stateId,
            brokerOrigin: safeOriginOf(brokerUrl),
            scopeMode,
          },
        });

        return sendJson(res, 200, {
          ok: true,
          provider: kind,
          stateId,
          nonce,
          authorizeUrl,
          returnTo,
          expiresAt: new Date(expiresAtMs).toISOString(),
        });
      }

      if (pathname === '/api/team/connectors/oauth/callback' && method === 'GET') {
        const cspNonce = crypto.randomBytes(16).toString('base64');
        const html = renderOAuthCallbackHtml(cspNonce);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store, max-age=0',
          Pragma: 'no-cache',
          'Referrer-Policy': 'no-referrer',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${cspNonce}'; style-src 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
        });
        return res.end(html);
      }

      if (pathname === '/api/team/connectors/oauth/complete' && method === 'POST') {
        assertSameOriginCsrf(req, identity);
        pruneOAuthMaps();
        const body = await readJsonBody(req);
        const envelopeB64 = String(body.envelope || '').trim();
        if (!envelopeB64) {
          return sendJson(res, 400, { error: 'Missing encrypted OAuth envelope.', code: 'OAUTH_ENVELOPE_MISSING' });
        }

        let header;
        try {
          header = OAuthBroker.parseEnvelopeHeader(envelopeB64);
        } catch (e) {
          return sendJson(res, 400, { error: e.message, code: 'OAUTH_ENVELOPE_INVALID' });
        }

        if (oauthConsumedNonces.has(header.nonce)) {
          return sendJson(res, 409, {
            error: 'This OAuth authorization has already been completed (nonce replay rejected).',
            code: 'OAUTH_NONCE_REPLAY',
          });
        }

        const entry = oauthPending.get(header.nonce);
        if (!entry) {
          return sendJson(res, 400, {
            error: 'Unknown or expired OAuth session. Start connecting again from Company Connectors.',
            code: 'OAUTH_SESSION_UNKNOWN',
          });
        }

        const now = oauthNowMs();
        if (now > entry.expiresAtMs) {
          oauthPending.delete(header.nonce);
          return sendJson(res, 410, {
            error: 'OAuth session expired (10-minute TTL). Please try connecting again.',
            code: 'OAUTH_SESSION_EXPIRED',
          });
        }

        if (entry.actorId !== uid) {
          return sendJson(res, 403, {
            error: 'This OAuth authorization belongs to a different administrator session.',
            code: 'OAUTH_ACTOR_MISMATCH',
          });
        }

        if (entry.provider !== header.provider) {
          return sendJson(res, 400, {
            error: 'OAuth envelope provider does not match the initiated flow.',
            code: 'OAUTH_PROVIDER_MISMATCH',
          });
        }

        let payload;
        try {
          const expectedAad = `${entry.provider}|${entry.nonce}|${entry.returnTo}`;
          payload = OAuthBroker.decryptTokenEnvelope({
            envelopeB64,
            privateKey: entry.privateKey,
            hubPubB64: entry.hubPubB64,
            expectedProvider: entry.provider,
            expectedNonce: entry.nonce,
            expectedAad,
          });
        } catch {
          entry.failCount = (entry.failCount || 0) + 1;
          if (entry.failCount >= 3) {
            oauthPending.delete(entry.nonce);
            oauthConsumedNonces.set(entry.nonce, entry.expiresAtMs + OAUTH_PENDING_TTL_MS);
          }
          return sendJson(res, 400, {
            error: 'Failed to decrypt or authenticate OAuth envelope (wrong key or tampered ciphertext).',
            code: 'OAUTH_ENVELOPE_INVALID',
          });
        }

        // Single-use consumption: immediately drop ephemeral private key and record consumed nonce.
        oauthPending.delete(entry.nonce);
        oauthConsumedNonces.set(entry.nonce, Math.max(entry.expiresAtMs, now) + OAUTH_PENDING_TTL_MS);

        const connectorInput = buildConnectorFromOAuthPayload(entry, payload);
        const saved = store.saveConnector(connectorInput, { updatedBy: uid });

        engine.audit({
          action: 'team_connector.oauth_connected',
          actorId: uid,
          actorName: (identity && identity.user && identity.user.name) || '',
          targetType: 'team_connector',
          targetId: saved.id,
          ip,
          ok: true,
          connectorId: saved.id,
          kind: saved.kind,
          name: saved.name,
          detail: {
            kind: saved.kind,
            name: saved.name,
            account: saved.account,
            authMethod: 'rockfrog_oauth_broker',
            brokerOrigin: safeOriginOf(entry.brokerUrl),
            offlineRefresh: Boolean(payload.refreshToken),
            scope: String(payload.scope || ''),
          },
          extraSecrets: [
            payload.accessToken,
            payload.botToken,
            payload.token,
            payload.refreshToken,
          ].filter(Boolean),
        });

        if (typeof broadcast === 'function') {
          broadcast({ type: 'team-signals', action: 'connectors' });
        }

        return sendJson(res, 200, { ok: true, connector: saved });
      }

      return sendJson(res, 404, { error: `Unknown OAuth route: ${method} ${pathname}` });
    } catch (err) {
      return sendJson(res, err.status || 500, {
        error: (err && err.message) || 'OAuth error',
        code: (err && err.code) || null,
      });
    }
  }

  function isGuestOrWalled(identity) {
    return !identity || !identity.user || Boolean(identity.user.disabled)
      || identity.user.scope === 'guest' || identity.user.walled === true;
  }

  function visibilityOpts(identity) {
    return { identity, isOwnerTier, canSeeProject };
  }

  function canSeeSystem(identity, sys) {
    if (!sys || isGuestOrWalled(identity)) return false;
    if (isOwnerTier(identity)) return true;
    const groups = CC.normalizeGroups(sys.allowedGroups || []);
    if (groups.length) {
      const ug = new Set(CC.normalizeGroups((identity.user && identity.user.groups) || []));
      if (!groups.some(g => ug.has(g))) return false;
    }
    if (sys.project) {
      try { return Boolean(canSeeProject(identity, sys.project)); } catch { return false; }
    }
    return true;
  }

  function canManageSystem(identity, project) {
    if (isGuestOrWalled(identity)) return false;
    if (isOwnerTier(identity)) return true;
    if (project) {
      try { return Boolean(isProjectOwner(identity, project)); } catch { return false; }
    }
    return false;
  }

  function canDecideApproval(identity, appr) {
    if (!appr || isGuestOrWalled(identity)) return false;
    if (isOwnerTier(identity)) return true;
    if (appr.project) {
      try { if (isProjectOwner(identity, appr.project)) return true; } catch {}
    }
    const uid = userIdOf(identity);
    if (Array.isArray(appr.approverUserIds) && appr.approverUserIds.includes(uid)) return true;
    const ug = new Set(CC.normalizeGroups((identity.user && identity.user.groups) || []));
    return Array.isArray(appr.approverGroups) && appr.approverGroups.some(g => ug.has(g));
  }

  function canSeeApproval(identity, appr) {
    if (!appr || isGuestOrWalled(identity)) return false;
    if (isOwnerTier(identity)) return true;
    if (canDecideApproval(identity, appr)) return true;
    if (appr.project && !canSeeProject(identity, appr.project)) return false;
    const sys = appr.systemSlug ? store.getTeamSystem(appr.systemSlug) : null;
    if (sys) return canSeeSystem(identity, sys);
    return !appr.approverGroups || appr.approverGroups.length === 0;
  }

  // ---- Before-Sign-In Cryptographically Signed Inbound Webhooks ------------

  async function handleWebhookRequest(req, res, u) {
    const method = String(req.method || 'GET').toUpperCase();
    if (method !== 'POST') {
      return sendJson(res, 405, { error: 'Webhooks require POST.' });
    }
    const m = /^\/api\/webhooks\/(slack|github|linear)(?:\/([^/]+))?\/?$/.exec(u.pathname);
    if (!m) {
      return sendJson(res, 404, { error: 'Unknown webhook provider.' });
    }
    const ip = clientIpOf(req);
    if (!allowWebhookReq(ip) || !allowWebhookFail(ip, Date.now(), { peekOnly: true })) {
      return sendJson(res, 429, { error: 'Too many webhook requests from this address; slow down and retry.' });
    }
    const provider = m[1];
    let connectorId = null;
    try { connectorId = m[2] ? safeDecodeParam(m[2]) : null; } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
    try {
      const rawBody = await readRawBody(req, MAX_WEBHOOK_BYTES);
      const out = await engine.handleWebhook(provider, {
        connectorId,
        headers: req.headers,
        rawBody,
      });
      if (!out.ok && (out.status === 401 || !out.status)) {
        allowWebhookFail(ip);
      }
      return sendJson(res, out.status || (out.ok ? 200 : 401), out.body || { ok: out.ok });
    } catch (err) {
      return sendJson(res, err.status || 500, { error: (err && err.message) || 'Webhook error' });
    }
  }

  // ---- Authenticated Team Signals / Connectors / Systems Routes ------------

  async function handleRequest(req, res, u, identity, clientIp = '') {
    if (u.pathname.startsWith('/api/team/connectors/oauth/')) {
      return handleOAuthRequest(req, res, u, identity, clientIp);
    }
    const method = String(req.method || 'GET').toUpperCase();
    const pathname = u.pathname;
    const uid = userIdOf(identity);
    const admin = Boolean(isOwnerTier(identity));

    if (isGuestOrWalled(identity)) {
      return sendJson(res, 403, { error: 'Team signals, connectors, and automations are not available to guests.' });
    }

    try {
      // =====================================================================
      // 1. /api/team-signals
      // =====================================================================
      if (pathname === '/api/team-signals' && method === 'GET') {
        const vis = visibilityOpts(identity);
        const items = store.listTeamSignals({
          source: u.searchParams.get('source') || undefined,
          project: u.searchParams.get('project') || undefined,
          connectorId: u.searchParams.get('connectorId') || undefined,
          channelOrRepo: u.searchParams.get('channel') || undefined,
          trust: u.searchParams.get('trust') || undefined,
          since: u.searchParams.get('since') || undefined,
          until: u.searchParams.get('until') || undefined,
          q: u.searchParams.get('q') || undefined,
          includeArchived: u.searchParams.get('includeArchived') === '1',
          compact: u.searchParams.get('compact') === '1',
          limit: Number(u.searchParams.get('limit')) || 80,
          offset: Number(u.searchParams.get('offset')) || 0,
        }, vis);
        const stats = store.teamSignalStats(vis);
        return sendJson(res, 200, {
          scope: 'team',
          items,
          stats,
          canAdmin: admin,
          projects: typeof listProjectsFor === 'function' ? listProjectsFor(identity) : [],
          groups: typeof listGroups === 'function' ? listGroups() : [],
        });
      }

      if (pathname === '/api/team-signals/item' && method === 'GET') {
        const id = u.searchParams.get('id') || '';
        const item = store.getTeamSignal(id);
        if (!item) return sendJson(res, 404, { error: 'Team signal not found.' });
        if (!store.canSeeTeamSignal(identity, item, visibilityOpts(identity))) {
          return sendJson(res, 403, { error: 'You do not have permission to view this team signal.' });
        }
        return sendJson(res, 200, { scope: 'team', item });
      }

      if (pathname === '/api/team-signals/project' && method === 'GET') {
        const project = u.searchParams.get('project') || '';
        if (!project) return sendJson(res, 400, { error: 'project query parameter is required.' });
        if (!admin && !canSeeProject(identity, project)) {
          return sendJson(res, 403, { error: 'You do not have access to this project.' });
        }
        const out = store.getTeamSignalsForProject(project, {
          since: u.searchParams.get('since') || null,
          limit: Number(u.searchParams.get('limit')) || 30,
          identity,
          isOwnerTier,
          canSeeProject,
        });
        return sendJson(res, 200, { scope: 'team', ...out });
      }

      if (pathname === '/api/team-signals/compact' && method === 'POST') {
        if (!admin) {
          return sendJson(res, 403, { error: 'Only administrators can compact or deduplicate team signals.' });
        }
        const body = await readJsonBody(req);
        const result = await store.compactDuplicates({
          dryRun: Boolean(body.dryRun),
          windowMs: body.windowMs ? Number(body.windowMs) : undefined,
        });
        if (!result.dryRun && typeof removeTeamSignalIndex === 'function') {
          for (const g of (result.merged || [])) {
            for (const rid of (g.removedIds || [])) {
              try { removeTeamSignalIndex(rid); } catch {}
            }
          }
        }
        engine.audit({
          action: 'team_signals.compacted',
          actorId: uid,
          dryRun: result.dryRun,
          scanned: result.scanned,
          duplicateGroups: result.duplicateGroups,
          removed: result.removed,
        });
        if (!result.dryRun && result.removed > 0 && typeof broadcast === 'function') {
          broadcast({ type: 'team-signals', action: 'compacted', removed: result.removed });
        }
        return sendJson(res, 200, { ok: true, ...result });
      }

      if (pathname === '/api/team-signals/archive' && method === 'POST') {
        const body = await readJsonBody(req);
        const item = store.getTeamSignal(String(body.id || ''));
        if (!item) return sendJson(res, 404, { error: 'Team signal not found.' });
        if (!canManageSystem(identity, item.project)) {
          return sendJson(res, 403, { error: 'Only project owners or administrators can archive team signals.' });
        }
        const updated = store.updateTeamSignal(item.id, { archived: body.archived !== false });
        if (typeof broadcast === 'function') {
          broadcast({ type: 'team-signals', action: 'updated', project: item.project || undefined });
        }
        return sendJson(res, 200, { ok: true, item: updated });
      }

      if (pathname === '/api/team-signals/ingest' && method === 'POST') {
        if (!admin) {
          return sendJson(res, 403, { error: 'Only administrators can directly ingest team signals.' });
        }
        const body = await readJsonBody(req);
        const items = Array.isArray(body.items) ? body.items : (body.signal ? [body.signal] : [body]);
        const out = await engine.ingestTeamSignals(items, { skipSystems: body.skipSystems === true });
        return sendJson(res, 200, { ok: true, ...out });
      }

      // =====================================================================
      // 2. /api/team-connectors
      // =====================================================================
      if (pathname === '/api/team-connectors' && method === 'GET') {
        const connectors = store.listConnectors();
        return sendJson(res, 200, {
          scope: 'team',
          connectors,
          kinds: CC.COMPANY_CONNECTOR_KINDS,
          webhookBase: {
            slack: '/api/webhooks/slack',
            github: '/api/webhooks/github',
            linear: '/api/webhooks/linear',
          },
          canAdmin: admin,
        });
      }

      if (pathname === '/api/team-connectors' || pathname.startsWith('/api/team-connectors/')) {
        if (!admin) {
          return sendJson(res, 403, { error: 'Only administrators can configure, test, or poll company connectors.' });
        }

        if (pathname === '/api/team-connectors' && (method === 'POST' || method === 'PUT')) {
          const body = await readJsonBody(req);
          const existed = Boolean(body.id && store.getConnectorWithSecrets(body.id));
          const saved = store.saveConnector(body, { updatedBy: uid });
          engine.audit({
            action: existed ? 'team_connector.updated' : 'team_connector.created',
            actorId: uid,
            connectorId: saved.id,
            kind: saved.kind,
            name: saved.name,
          });
          if (typeof broadcast === 'function') broadcast({ type: 'team-signals', action: 'connectors' });
          return sendJson(res, existed ? 200 : 201, { ok: true, connector: saved });
        }

        if (pathname === '/api/team-connectors/test' && method === 'POST') {
          const body = await readJsonBody(req);
          const resTest = await engine.testConnector(body.id && !body.config ? String(body.id) : body, { actorId: uid });
          return sendJson(res, 200, { ok: true, result: resTest });
        }

        if (pathname === '/api/team-connectors/poll' && method === 'POST') {
          const body = await readJsonBody(req);
          const out = await engine.pollConnector(String(body.id || ''), { actorId: uid });
          return sendJson(res, 200, out);
        }

        if (pathname === '/api/team-connectors/delete' && method === 'POST') {
          const body = await readJsonBody(req);
          const out = store.deleteConnector(String(body.id || ''));
          engine.audit({ action: 'team_connector.deleted', actorId: uid, connectorId: out.id });
          if (typeof broadcast === 'function') broadcast({ type: 'team-signals', action: 'connectors' });
          return sendJson(res, 200, { ok: true, ...out });
        }

        const cm = /^\/api\/team-connectors\/([^/]+)(?:\/(test|poll))?$/.exec(pathname);
        if (cm) {
          const conId = decodeURIComponent(cm[1]);
          const action = cm[2] || '';
          if (!action && method === 'GET') {
            const conn = store.getConnector(conId);
            if (!conn) return sendJson(res, 404, { error: 'Company connector not found.' });
            return sendJson(res, 200, { connector: conn });
          }
          if (!action && (method === 'PUT' || method === 'POST')) {
            const body = await readJsonBody(req);
            const saved = store.saveConnector({ ...body, id: conId }, { updatedBy: uid });
            engine.audit({ action: 'team_connector.updated', actorId: uid, connectorId: saved.id, kind: saved.kind });
            if (typeof broadcast === 'function') broadcast({ type: 'team-signals', action: 'connectors' });
            return sendJson(res, 200, { ok: true, connector: saved });
          }
          if (!action && method === 'DELETE') {
            const out = store.deleteConnector(conId);
            engine.audit({ action: 'team_connector.deleted', actorId: uid, connectorId: conId });
            if (typeof broadcast === 'function') broadcast({ type: 'team-signals', action: 'connectors' });
            return sendJson(res, 200, { ok: true, ...out });
          }
          if (action === 'test' && method === 'POST') {
            const resTest = await engine.testConnector(conId, { actorId: uid });
            return sendJson(res, 200, { ok: true, result: resTest });
          }
          if (action === 'poll' && method === 'POST') {
            const out = await engine.pollConnector(conId, { actorId: uid });
            return sendJson(res, 200, out);
          }
        }
      }

      // =====================================================================
      // 3. /api/team-systems
      // =====================================================================
      if (pathname === '/api/team-systems' && method === 'GET') {
        const allSystems = store.listTeamSystems().filter(s => canSeeSystem(identity, s)).map(s => ({
          ...s,
          canManage: canManageSystem(identity, s.project),
        }));
        const allApprovals = store.listTeamApprovals({ limit: 50 }).filter(a => canSeeApproval(identity, a))
          .map(a => ({ ...a, canDecide: canDecideApproval(identity, a) }));
        return sendJson(res, 200, {
          scope: 'team',
          systems: allSystems,
          approvals: allApprovals,
          canAdmin: admin,
          projects: typeof listProjectsFor === 'function' ? listProjectsFor(identity) : [],
          groups: typeof listGroups === 'function' ? listGroups() : [],
        });
      }

      if (pathname === '/api/team-systems/approvals' && method === 'GET') {
        const status = u.searchParams.get('status') || null;
        const approvals = store.listTeamApprovals({ status, limit: 80 }).filter(a => canSeeApproval(identity, a))
          .map(a => ({ ...a, canDecide: canDecideApproval(identity, a) }));
        return sendJson(res, 200, { approvals });
      }

      const apprM = /^\/api\/team-systems\/approvals\/([^/]+)\/decide$/.exec(pathname);
      if (apprM && method === 'POST') {
        const apprId = safeDecodeParam(apprM[1]);
        const appr = store.getTeamApproval(apprId);
        if (!appr) return sendJson(res, 404, { error: 'Approval request not found.' });
        const body = await readJsonBody(req);
        const decided = await engine.decideApproval(identity, apprId, {
          decision: String(body.decision || ''),
          note: String(body.note || ''),
        }, {
          isAdmin: admin,
          isProjectOwner: Boolean(appr.project && isProjectOwner(identity, appr.project)),
        });
        return sendJson(res, 200, { ok: true, approval: decided });
      }

      if (pathname === '/api/team-systems' && method === 'POST') {
        const body = await readJsonBody(req);
        const existing = body.slug || body.id ? store.getTeamSystem(body.slug || body.id) : null;
        const targetProject = body.project !== undefined ? (body.project || null) : (existing && existing.project) || null;
        // Check management rights on BOTH existing.project (prevents cross-project takeover!)
        // AND targetProject (prevents reassigning an automation onto another team's project!).
        if ((existing && !canManageSystem(identity, existing.project)) || !canManageSystem(identity, targetProject)) {
          return sendJson(res, 403, { error: 'Only project owners or administrators can create or edit team automations.' });
        }
        const normalized = TSE.normalizeTeamSystem(body, existing, { isAdmin: admin });
        if (normalized.execution.allowExternalFull && admin) {
          normalized.execution.allowExternalFullApprovedBy = uid;
        }
        const saved = store.saveTeamSystem(normalized, { updatedBy: uid });
        engine.audit({
          action: existing ? 'team_system.updated' : 'team_system.created',
          actorId: uid,
          systemId: saved.id,
          systemSlug: saved.slug,
          project: saved.project,
        });
        if (normalized.execution.allowExternalFull && (!existing || !(existing.execution && existing.execution.allowExternalFull))) {
          engine.audit({
            action: 'team_system.external_full_override',
            actorId: uid,
            systemId: saved.id,
            systemSlug: saved.slug,
            justification: normalized.execution.allowExternalFullJustification,
          });
        }
        if (typeof broadcast === 'function') {
          broadcast({ type: 'team-systems', action: 'saved', project: saved.project || undefined, slug: saved.slug });
        }
        return sendJson(res, existing ? 200 : 201, { ok: true, system: saved });
      }

      if (pathname === '/api/team-systems/toggle' && method === 'POST') {
        const body = await readJsonBody(req);
        const existing = store.getTeamSystem(String(body.slug || body.id || ''));
        if (!existing) return sendJson(res, 404, { error: 'Team automation not found.' });
        if (!canManageSystem(identity, existing.project)) {
          return sendJson(res, 403, { error: 'Only project owners or administrators can toggle this team automation.' });
        }
        const normalized = TSE.normalizeTeamSystem(
          { ...existing, enabled: body.enabled !== undefined ? Boolean(body.enabled) : !existing.enabled },
          existing,
          { isAdmin: admin }
        );
        const saved = store.saveTeamSystem(normalized, { updatedBy: uid });
        engine.audit({ action: 'team_system.toggled', actorId: uid, systemSlug: saved.slug, enabled: saved.enabled });
        if (typeof broadcast === 'function') {
          broadcast({ type: 'team-systems', action: 'saved', project: saved.project || undefined, slug: saved.slug });
        }
        return sendJson(res, 200, { ok: true, system: saved });
      }

      if (pathname === '/api/team-systems/delete' && method === 'POST') {
        const body = await readJsonBody(req);
        const existing = store.getTeamSystem(String(body.slug || body.id || ''));
        if (!existing) return sendJson(res, 404, { error: 'Team automation not found.' });
        if (!canManageSystem(identity, existing.project)) {
          return sendJson(res, 403, { error: 'Only project owners or administrators can delete this team automation.' });
        }
        const out = store.deleteTeamSystem(existing.slug);
        engine.audit({ action: 'team_system.deleted', actorId: uid, systemSlug: existing.slug, project: existing.project });
        if (typeof broadcast === 'function') {
          broadcast({ type: 'team-systems', action: 'deleted', project: existing.project || undefined, slug: existing.slug });
        }
        return sendJson(res, 200, { ok: true, ...out });
      }

      if (pathname === '/api/team-systems/run' && method === 'POST') {
        const body = await readJsonBody(req);
        const existing = store.getTeamSystem(String(body.slug || body.id || ''));
        if (!existing) return sendJson(res, 404, { error: 'Team automation not found.' });
        if (!canManageSystem(identity, existing.project)) {
          return sendJson(res, 403, { error: 'Only project owners or administrators can trigger this team automation.' });
        }
        const sig = body.signalId ? store.getTeamSignal(String(body.signalId)) : null;
        if (body.signalId && (!sig || !store.canSeeTeamSignal(identity, sig, visibilityOpts(identity)))) {
          return sendJson(res, 403, { error: 'You do not have permission to trigger a run with that team signal.' });
        }
        const run = await engine.fireTeamSystem(existing, {
          triggerKind: sig ? 'signal' : 'manual',
          signal: sig || null,
          dedupeKey: sig ? sig.dedupeKey : `manual:${Date.now()}`,
        }, { actorIdentity: identity });
        return sendJson(res, 200, { ok: true, run });
      }

      const sm = /^\/api\/team-systems\/([^/]+)(?:\/(toggle|run))?$/.exec(pathname);
      if (sm) {
        const slug = safeDecodeParam(sm[1]);
        const action = sm[2] || '';
        const existing = store.getTeamSystem(slug);
        if (!existing) return sendJson(res, 404, { error: 'Team automation not found.' });

        if (!action && method === 'GET') {
          if (!canSeeSystem(identity, existing)) {
            return sendJson(res, 403, { error: 'You do not have permission to view this team automation.' });
          }
          return sendJson(res, 200, {
            system: { ...existing, canManage: canManageSystem(identity, existing.project) },
          });
        }

        if (!canManageSystem(identity, existing.project)) {
          return sendJson(res, 403, { error: 'Only project owners or administrators can manage this team automation.' });
        }

        if (!action && (method === 'PUT' || method === 'POST')) {
          const body = await readJsonBody(req);
          const nextProj = body.project !== undefined ? (body.project || null) : existing.project;
          if (!canManageSystem(identity, nextProj)) {
            return sendJson(res, 403, { error: 'Only project owners or administrators can assign this team automation to that project.' });
          }
          const normalized = TSE.normalizeTeamSystem({ ...body, slug: existing.slug }, existing, { isAdmin: admin });
          if (normalized.execution.allowExternalFull && admin) {
            normalized.execution.allowExternalFullApprovedBy = uid;
          }
          const saved = store.saveTeamSystem(normalized, { updatedBy: uid });
          engine.audit({ action: 'team_system.updated', actorId: uid, systemId: saved.id, systemSlug: saved.slug });
          if (normalized.execution.allowExternalFull && !(existing.execution && existing.execution.allowExternalFull)) {
            engine.audit({
              action: 'team_system.external_full_override',
              actorId: uid,
              systemId: saved.id,
              systemSlug: saved.slug,
              justification: normalized.execution.allowExternalFullJustification,
            });
          }
          if (typeof broadcast === 'function') {
            broadcast({ type: 'team-systems', action: 'saved', project: saved.project || undefined, slug: saved.slug });
          }
          return sendJson(res, 200, { ok: true, system: saved });
        }

        if (!action && method === 'DELETE') {
          const out = store.deleteTeamSystem(existing.slug);
          engine.audit({ action: 'team_system.deleted', actorId: uid, systemSlug: existing.slug });
          if (typeof broadcast === 'function') {
            broadcast({ type: 'team-systems', action: 'deleted', project: existing.project || undefined, slug: existing.slug });
          }
          return sendJson(res, 200, { ok: true, ...out });
        }

        if (action === 'toggle' && method === 'POST') {
          const body = await readJsonBody(req);
          const normalized = TSE.normalizeTeamSystem(
            { ...existing, enabled: body.enabled !== undefined ? Boolean(body.enabled) : !existing.enabled },
            existing,
            { isAdmin: admin }
          );
          const saved = store.saveTeamSystem(normalized, { updatedBy: uid });
          engine.audit({ action: 'team_system.toggled', actorId: uid, systemSlug: saved.slug, enabled: saved.enabled });
          if (typeof broadcast === 'function') {
            broadcast({ type: 'team-systems', action: 'saved', project: saved.project || undefined, slug: saved.slug });
          }
          return sendJson(res, 200, { ok: true, system: saved });
        }

        if (action === 'run' && method === 'POST') {
          const body = await readJsonBody(req);
          const sig = body.signalId ? store.getTeamSignal(String(body.signalId)) : null;
          if (body.signalId && (!sig || !store.canSeeTeamSignal(identity, sig, visibilityOpts(identity)))) {
            return sendJson(res, 403, { error: 'You do not have permission to trigger a run with that team signal.' });
          }
          const run = await engine.fireTeamSystem(existing, {
            triggerKind: sig ? 'signal' : 'manual',
            signal: sig || null,
            dedupeKey: sig ? sig.dedupeKey : `manual:${Date.now()}`,
          }, { actorIdentity: identity });
          return sendJson(res, 200, { ok: true, run });
        }
      }

      return sendJson(res, 404, { error: `Unknown team signals route: ${method} ${pathname}` });
    } catch (err) {
      return sendJson(res, err.status || 500, {
        error: (err && err.message) || 'Internal error',
        code: (err && err.code) || null,
      });
    }
  }

  return {
    handleWebhookRequest,
    handleOAuthRequest,
    handleRequest,
  };
}

module.exports = {
  createTeamSignalsRoutes,
};
