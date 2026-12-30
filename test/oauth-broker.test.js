'use strict';
// End-to-end & security tests for Rockfrog Stateless One-Click OAuth Broker (design/130):
//   1. Pure X25519 + HKDF-SHA256 + AES-256-GCM cryptography & tampering rejection
//   2. Broker state HMAC, 10-min TTL expiry, provider mix-up, open-redirect return_to prevention,
//      strict least-privilege scopes (no Slack DMs, Google offline Refresh Token + PKCE S256)
//   3. Full E2E mocked upstream OAuth flow for ALL 4 providers (slack, github, google_workspace
//      with Refresh Token, microsoft_365 with Refresh Token) through `anywhere/oauth-broker.js`
//      -> encrypted `#envelope=` -> Hub `/api/team/connectors/oauth/complete` -> AES-256-GCM vault
//      + stateless refresh via `POST /refresh/<provider>` + live connector test
//   4. Hub security: wrong hub_pub / tampered ciphertext (400), replay of used nonce (409),
//      CSRF Origin mismatch / missing Origin (403), cross-site fetch vs top-level navigate,
//      member & guest RBAC (403), scrubbed audit log, and zero files written by broker!

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const OAuthBroker = require('../anywhere/oauth-broker.js');
const CC = require('../company-connectors.js');
const platform = require('../platform.js');
const { createTeamSignalsStore } = require('../team-signals-store.js');
const { chromiumAvailable } = require('./helpers/chromium.js');
const { viewerBrowser } = require('./helpers/viewer-browser.js');

async function startMockServer(handler) {
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    let json = null;
    try { json = raw ? JSON.parse(raw) : null; } catch {}
    const form = new URLSearchParams(raw);
    await handler(req, res, { raw, json, form });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  return {
    baseUrl: `http://127.0.0.1:${srv.address().port}`,
    close: () => new Promise(r => {
      srv.close(r);
      if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
    }),
  };
}

async function waitHealth(base, timeoutMs = 20000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try {
      const r = await fetch(base + '/health');
      if (r.ok) return;
    } catch {}
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error('Hub server did not become healthy');
}

async function reqJson(base, authHeaders, route, { method = 'GET', body = null, headers = {}, omitOrigin = false } = {}) {
  const hdrs = {
    ...(omitOrigin ? {} : { Origin: base }),
    ...authHeaders,
    ...(body !== null ? { 'Content-Type': 'application/json' } : {}),
    ...headers,
  };
  const r = await fetch(base + route, {
    method,
    redirect: 'manual',
    headers: hdrs,
    body: body !== null ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  });
  const text = await r.text();
  let data = null;
  try { data = JSON.parse(text); } catch {}
  return { status: r.status, data, text, headers: r.headers };
}

async function redeemInviteCookie(base, inviteLink) {
  const linkPath = inviteLink.startsWith('http')
    ? new URL(inviteLink).pathname + new URL(inviteLink).search
    : inviteLink;
  const r = await fetch(base + linkPath, { redirect: 'manual' });
  const cookie = (r.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(cookie, 'invite link must return session cookie');
  return { Cookie: cookie };
}

function flipBase64UrlByte(b64) {
  const buf = Buffer.from(b64, 'base64url');
  buf[0] ^= 0xff;
  return buf.toString('base64url');
}

// ============================================================================
// 1. Static Zero-Deps / Zero-FS Audit & X25519/AES-256-GCM Unit Tests
// ============================================================================

test('anywhere/oauth-broker.js imports ONLY node:http, node:https, node:crypto (zero fs/child_process/npm deps)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'anywhere', 'oauth-broker.js'), 'utf8');
  const requires = [...src.matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g)].map(m => m[1]);
  assert.deepEqual(requires.sort(), ['node:crypto', 'node:http', 'node:https']);
});

test('X25519 + HKDF-SHA256 + AES-256-GCM envelope: round-trip, wrong key, tampered ct/tag/aad/provider all rejected', () => {
  const hubA = OAuthBroker.generateEphemeralX25519KeyPair();
  const hubB = OAuthBroker.generateEphemeralX25519KeyPair();
  const nonce = crypto.randomBytes(24).toString('base64url');
  const returnTo = 'https://hub.example.com/api/team/connectors/oauth/callback';
  const aad = `google_workspace|${nonce}|${returnTo}`;
  const payload = {
    provider: 'google_workspace',
    accessToken: 'ya29.test_access_token_1234',
    refreshToken: '1//0g_test_refresh_token_5678',
    expiresIn: 3600,
  };

  const envelopeB64 = OAuthBroker.encryptTokenEnvelope({
    hubPubB64: hubA.publicKeyB64,
    provider: 'google_workspace',
    nonce,
    aad,
    payload,
  });

  // Plaintext tokens MUST NOT appear in raw envelope
  assert.ok(!envelopeB64.includes('ya29.'));
  assert.ok(!Buffer.from(envelopeB64, 'base64url').toString('utf8').includes('ya29.'));
  assert.ok(!Buffer.from(envelopeB64, 'base64url').toString('utf8').includes('1//0g_'));

  // Valid decryption with matching Hub private key + AAD
  const decrypted = OAuthBroker.decryptTokenEnvelope({
    envelopeB64,
    privateKey: hubA.privateKey,
    hubPubB64: hubA.publicKeyB64,
    expectedProvider: 'google_workspace',
    expectedNonce: nonce,
    expectedAad: aad,
  });
  assert.deepEqual(decrypted, payload);

  // Wrong Hub private key (wrong hub_pub) MUST fail
  assert.throws(() => OAuthBroker.decryptTokenEnvelope({
    envelopeB64,
    privateKey: hubB.privateKey,
    expectedProvider: 'google_workspace',
    expectedNonce: nonce,
    expectedAad: aad,
  }));

  // Wrong AAD (e.g. different return_to) MUST fail
  assert.throws(() => OAuthBroker.decryptTokenEnvelope({
    envelopeB64,
    privateKey: hubA.privateKey,
    expectedProvider: 'google_workspace',
    expectedNonce: nonce,
    expectedAad: `google_workspace|${nonce}|https://other.example.com/api/team/connectors/oauth/callback`,
  }));

  // Tampered ciphertext, tag, iv, salt, and epk MUST all fail
  const parsed = OAuthBroker.parseEnvelopeHeader(envelopeB64);
  for (const field of ['ct', 'tag', 'iv', 'salt', 'epk']) {
    const tampered = { ...parsed, [field]: flipBase64UrlByte(parsed[field]) };
    const badEnv = Buffer.from(JSON.stringify(tampered), 'utf8').toString('base64url');
    assert.throws(() => OAuthBroker.decryptTokenEnvelope({
      envelopeB64: badEnv,
      privateKey: hubA.privateKey,
      expectedProvider: 'google_workspace',
      expectedNonce: nonce,
      expectedAad: aad,
    }), `tampered ${field} must fail decryption`);
  }

  // All-zero X25519 public key MUST be rejected
  assert.throws(() => OAuthBroker.decodeX25519PublicKey(Buffer.alloc(32, 0).toString('base64url')));
});

// ============================================================================
// 2. Broker Security Tests: Open Redirect, State Tampering, TTL Expiry, Mix-Up
// ============================================================================

test('Broker security: open-redirect return_to, tampered state, expired state, provider mix-up, and /healthz secret-free', async () => {
  let fakeNowMs = 1760000000000;
  const stateSecret = 'super-secret-broker-hmac-key-for-testing-only-64-chars-abcdef1234';
  const broker = OAuthBroker.createOAuthBroker({
    nowMs: () => fakeNowMs,
    env: {
      OAUTH_BROKER_STATE_SECRET: stateSecret,
      ROCKFROG_SLACK_CLIENT_ID: 'slack_cid_secret_check',
      ROCKFROG_SLACK_CLIENT_SECRET: 'slack_csec_never_expose',
      ROCKFROG_GITHUB_CLIENT_ID: 'gh_cid_secret_check',
      ROCKFROG_GITHUB_CLIENT_SECRET: 'gh_csec_never_expose',
      ROCKFROG_GOOGLE_CLIENT_ID: 'google_cid_secret_check',
      ROCKFROG_GOOGLE_CLIENT_SECRET: 'google_csec_never_expose',
      // microsoft_365 intentionally unconfigured here to verify /healthz bool reporting
    },
  });
  const info = await broker.listen(0, '127.0.0.1');

  try {
    // /healthz reports booleans only — NEVER secrets
    const hz = await fetch(`${info.url}/healthz`);
    assert.equal(hz.status, 200);
    const hzText = await hz.text();
    const hzJson = JSON.parse(hzText);
    assert.equal(hzJson.ok, true);
    assert.equal(hzJson.stateless, true);
    assert.equal(hzJson.storage, 'none');
    assert.deepEqual(hzJson.providers, {
      slack: true,
      github: true,
      google_workspace: true,
      microsoft_365: false,
    });
    for (const secret of [stateSecret, 'slack_cid_secret_check', 'slack_csec_never_expose', 'gh_csec_never_expose', 'google_csec_never_expose']) {
      assert.ok(!hzText.includes(secret), `/healthz must never expose ${secret}`);
    }

    const hubKey = OAuthBroker.generateEphemeralX25519KeyPair();
    const nonce = crypto.randomBytes(24).toString('base64url');

    // Open-redirect return_to payloads MUST all be rejected with 400 (no Location redirect!)
    const badReturnTos = [
      'http://evil.example.com/api/team/connectors/oauth/callback',
      'https://evil.example.com/phish',
      'https://evil.example.com/api/team/connectors/oauth/callback?next=https://evil.com',
      'https://evil.example.com/api/team/connectors/oauth/callback#frag',
      'javascript:alert(1)//api/team/connectors/oauth/callback',
      'data:text/html,/api/team/connectors/oauth/callback',
      'https://user:pass@hub.example.com/api/team/connectors/oauth/callback',
      'https://169.254.169.254/api/team/connectors/oauth/callback',
      'https://metadata.google.internal/api/team/connectors/oauth/callback',
      'https://hub.example.com/foo/..%2fapi/team/connectors/oauth/callback',
      'https://hub.example.com//api/team/connectors/oauth/callback',
      'http://localhost.evil.com/api/team/connectors/oauth/callback',
      'http://127.0.0.1.evil.com/api/team/connectors/oauth/callback',
    ];
    for (const bad of badReturnTos) {
      const qs = new URLSearchParams({ return_to: bad, hub_pub: hubKey.publicKeyB64, nonce });
      const r = await fetch(`${info.url}/start/slack?${qs.toString()}`, { redirect: 'manual' });
      assert.equal(r.status, 400, `open-redirect return_to must be rejected: ${bad}`);
      assert.equal(r.headers.get('location'), null, `rejected return_to must not redirect: ${bad}`);
    }

    // Valid start returns 302 to upstream with exact least-privilege scopes & signed state
    const validReturnTo = 'https://hub.acme.example/api/team/connectors/oauth/callback';
    const startSlack = await fetch(
      `${info.url}/start/slack?${new URLSearchParams({ return_to: validReturnTo, hub_pub: hubKey.publicKeyB64, nonce })}`,
      { redirect: 'manual' }
    );
    assert.equal(startSlack.status, 302);
    const slackLoc = new URL(startSlack.headers.get('location'));
    assert.equal(slackLoc.origin, 'https://slack.com');
    assert.equal(slackLoc.searchParams.get('scope'), 'channels:read,channels:history,groups:read,groups:history,chat:write');
    assert.ok(!slackLoc.searchParams.get('scope').includes('im:'), 'Slack scopes must NEVER include DM scopes');
    assert.equal(slackLoc.searchParams.get('user_scope'), null, 'Slack must not request user_scope');

    const validState = slackLoc.searchParams.get('state');
    assert.ok(validState && validState.includes('.'));

    // Tampered state payload -> rejected 400 (no redirect)
    const [pB64, sigB64] = validState.split('.');
    const decodedPayload = JSON.parse(Buffer.from(pB64, 'base64url').toString('utf8'));
    decodedPayload.return_to = 'https://attacker.example/api/team/connectors/oauth/callback';
    const tamperedState = `${Buffer.from(JSON.stringify(decodedPayload)).toString('base64url')}.${sigB64}`;
    const rTampered = await fetch(
      `${info.url}/callback/slack?${new URLSearchParams({ code: 'abc', state: tamperedState })}`,
      { redirect: 'manual' }
    );
    assert.equal(rTampered.status, 400);
    assert.equal(rTampered.headers.get('location'), null);

    // Tampered state on upstream error MUST NOT redirect
    const rErrTampered = await fetch(
      `${info.url}/callback/slack?${new URLSearchParams({ error: 'access_denied', state: tamperedState })}`,
      { redirect: 'manual' }
    );
    assert.equal(rErrTampered.status, 400);
    assert.equal(rErrTampered.headers.get('location'), null);

    // Valid state on upstream error redirects safely to verified return_to#error=...
    const rErrValid = await fetch(
      `${info.url}/callback/slack?${new URLSearchParams({ error: 'access_denied', error_description: 'User cancelled', state: validState })}`,
      { redirect: 'manual' }
    );
    assert.equal(rErrValid.status, 302);
    const errLoc = rErrValid.headers.get('location');
    assert.ok(errLoc.startsWith(validReturnTo + '#'));
    assert.match(errLoc, /error=access_denied/);

    // Provider mix-up (Slack state sent to /callback/github) -> rejected 400
    const rMixup = await fetch(
      `${info.url}/callback/github?${new URLSearchParams({ code: 'abc', state: validState })}`,
      { redirect: 'manual' }
    );
    assert.equal(rMixup.status, 400);
    assert.equal(rMixup.headers.get('location'), null);

    // Expired state (>10 minutes) -> rejected 400
    fakeNowMs += 11 * 60 * 1000;
    const rExpired = await fetch(
      `${info.url}/callback/slack?${new URLSearchParams({ code: 'abc', state: validState })}`,
      { redirect: 'manual' }
    );
    assert.equal(rExpired.status, 400);
    const expData = await rExpired.json();
    assert.equal(expData.code, 'STATE_EXPIRED');

    // Unconfigured provider returns 503
    const rUnconf = await fetch(
      `${info.url}/start/microsoft_365?${new URLSearchParams({ return_to: validReturnTo, hub_pub: hubKey.publicKeyB64, nonce })}`,
      { redirect: 'manual' }
    );
    assert.equal(rUnconf.status, 503);

    // Google authorize URL enforces access_type=offline, prompt=consent, read-only scopes & PKCE S256
    const startGoogle = await fetch(
      `${info.url}/start/google_workspace?${new URLSearchParams({ return_to: validReturnTo, hub_pub: hubKey.publicKeyB64, nonce })}`,
      { redirect: 'manual' }
    );
    assert.equal(startGoogle.status, 302);
    const gLoc = new URL(startGoogle.headers.get('location'));
    assert.equal(gLoc.searchParams.get('access_type'), 'offline');
    assert.equal(gLoc.searchParams.get('prompt'), 'consent');
    assert.equal(gLoc.searchParams.get('code_challenge_method'), 'S256');
    assert.ok(gLoc.searchParams.get('code_challenge'));
    assert.equal(
      gLoc.searchParams.get('scope'),
      'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/drive.readonly'
    );

    // GitHub scope_mode=readonly requests public_repo,read:org
    const startGhRo = await fetch(
      `${info.url}/start/github?${new URLSearchParams({ return_to: validReturnTo, hub_pub: hubKey.publicKeyB64, nonce, scope_mode: 'readonly' })}`,
      { redirect: 'manual' }
    );
    assert.equal(startGhRo.status, 302);
    const ghRoLoc = new URL(startGhRo.headers.get('location'));
    assert.equal(ghRoLoc.searchParams.get('scope'), 'public_repo,read:org');
  } finally {
    await broker.close();
  }
});

// ============================================================================
// 3. Full End-to-End Flow: All 4 Providers + Stateless Refresh + Security + RBAC
// ============================================================================

test('Full E2E: all 4 providers through broker -> X25519 envelope -> Hub vault, replay 409, tampered 400, CSRF 403, RBAC 403, zero broker disk writes', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-oauth-e2e-'));
  const home = path.join(tmp, 'home');
  const xdgConfig = path.join(tmp, 'config');
  const xdgData = path.join(tmp, 'data');
  const xdgCache = path.join(tmp, 'cache');
  const xdgState = path.join(tmp, 'state');
  const brokerCwd = path.join(tmp, 'broker-empty-dir');
  for (const d of [home, xdgConfig, xdgData, xdgCache, xdgState, brokerCwd]) {
    fs.mkdirSync(d, { recursive: true });
  }

  // Secret token fixtures (verified absent from API replies, SQLite, plaintext vault, and audit log)
  const SECRETS = {
    slackBot: 'xoxb-rockfrog-e2e-slack-bot-secret-9001',
    ghToken: 'gho_rockfrog_e2e_github_secret_9002',
    googleAccess: 'ya29.rockfrog_e2e_google_access_9003',
    googleAccessRefreshed: 'ya29.rockfrog_e2e_google_refreshed_9004',
    googleRefresh: '1//0g_rockfrog_e2e_google_refresh_9005',
    m365Access: 'eyJ_m365_rockfrog_e2e_access_9006',
    m365AccessRefreshed: 'eyJ_m365_rockfrog_e2e_refreshed_9007',
    m365Refresh: '0.AX_rockfrog_e2e_m365_refresh_9008',
    m365RefreshRotated: '0.AX_rockfrog_e2e_m365_rotated_9009',
  };

  // Track PKCE challenges issued by broker so mock upstream verifies real S256 PKCE!
  const issuedChallenges = new Map();
  const refreshHits = [];

  const mockUpstream = await startMockServer((req, res, { form }) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    res.setHeader('Content-Type', 'application/json');

    // ---- OAuth Token Exchanges ----
    if (u.pathname === '/slack/oauth.v2.access') {
      assert.equal(form.get('client_id'), 'rf_slack_cid');
      assert.equal(form.get('client_secret'), 'rf_slack_csec');
      assert.equal(form.get('code'), 'code_slack_ok');
      return res.end(JSON.stringify({
        ok: true,
        access_token: SECRETS.slackBot,
        token_type: 'bot',
        scope: 'channels:read,channels:history,groups:read,groups:history,chat:write',
        bot_user_id: 'U_RF_BOT',
        app_id: 'A_RF_APP',
        team: { id: 'T_BIGSPIN', name: 'Bigspin' },
      }));
    }

    if (u.pathname === '/github/access_token') {
      assert.equal(form.get('client_id'), 'rf_gh_cid');
      assert.equal(form.get('client_secret'), 'rf_gh_csec');
      assert.equal(form.get('code'), 'code_github_ok');
      return res.end(JSON.stringify({
        access_token: SECRETS.ghToken,
        token_type: 'bearer',
        scope: 'public_repo,read:org',
      }));
    }

    if (u.pathname === '/google/token') {
      assert.equal(form.get('client_id'), 'rf_google_cid');
      assert.equal(form.get('client_secret'), 'rf_google_csec');
      const grantType = form.get('grant_type');
      if (grantType === 'authorization_code') {
        assert.equal(form.get('code'), 'code_google_ok');
        const verifier = form.get('code_verifier');
        assert.ok(verifier, 'Google token exchange must include PKCE code_verifier');
        const expectedChallenge = issuedChallenges.get('google_workspace');
        const actualChallenge = crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url');
        assert.equal(actualChallenge, expectedChallenge, 'Google PKCE S256 verifier must match authorize code_challenge');
        const idPayload = Buffer.from(JSON.stringify({ email: 'ops@bigspin.test' })).toString('base64url');
        return res.end(JSON.stringify({
          access_token: SECRETS.googleAccess,
          refresh_token: SECRETS.googleRefresh,
          expires_in: 3600,
          token_type: 'Bearer',
          scope: 'https://www.googleapis.com/auth/gmail.readonly https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/drive.readonly',
          id_token: `eyJhbGciOiJub25lIn0.${idPayload}.sig`,
        }));
      }
      if (grantType === 'refresh_token') {
        assert.equal(form.get('refresh_token'), SECRETS.googleRefresh);
        refreshHits.push('google_workspace');
        return res.end(JSON.stringify({
          access_token: SECRETS.googleAccessRefreshed,
          expires_in: 3600,
          token_type: 'Bearer',
          scope: 'https://www.googleapis.com/auth/gmail.readonly',
        }));
      }
    }

    if (u.pathname === '/m365/token') {
      assert.equal(form.get('client_id'), 'rf_m365_cid');
      assert.equal(form.get('client_secret'), 'rf_m365_csec');
      const grantType = form.get('grant_type');
      if (grantType === 'authorization_code') {
        assert.equal(form.get('code'), 'code_m365_ok');
        const verifier = form.get('code_verifier');
        assert.ok(verifier, 'M365 token exchange must include PKCE code_verifier');
        const expectedChallenge = issuedChallenges.get('microsoft_365');
        const actualChallenge = crypto.createHash('sha256').update(verifier, 'ascii').digest('base64url');
        assert.equal(actualChallenge, expectedChallenge, 'M365 PKCE S256 verifier must match authorize code_challenge');
        const idPayload = Buffer.from(JSON.stringify({ preferred_username: 'team@bigspin.onmicrosoft.com' })).toString('base64url');
        return res.end(JSON.stringify({
          access_token: SECRETS.m365Access,
          refresh_token: SECRETS.m365Refresh,
          expires_in: 3600,
          token_type: 'Bearer',
          scope: 'offline_access Mail.Read Calendars.Read Files.Read.All',
          id_token: `eyJhbGciOiJub25lIn0.${idPayload}.sig`,
        }));
      }
      if (grantType === 'refresh_token') {
        assert.equal(form.get('refresh_token'), SECRETS.m365Refresh);
        refreshHits.push('microsoft_365');
        return res.end(JSON.stringify({
          access_token: SECRETS.m365AccessRefreshed,
          refresh_token: SECRETS.m365RefreshRotated,
          expires_in: 3600,
          token_type: 'Bearer',
          scope: 'offline_access Mail.Read Calendars.Read Files.Read.All',
        }));
      }
    }

    // ---- Live Connector Test APIs ----
    if (u.pathname === '/slack/api/auth.test') {
      assert.equal(req.headers.authorization, `Bearer ${SECRETS.slackBot}`);
      return res.end(JSON.stringify({ ok: true, team_id: 'T_BIGSPIN', team: 'Bigspin', user_id: 'U_RF_BOT' }));
    }
    if (u.pathname === '/github/api/user') {
      assert.equal(req.headers.authorization, `Bearer ${SECRETS.ghToken}`);
      return res.end(JSON.stringify({ login: 'bigspin-bot' }));
    }
    if (u.pathname === '/google/gmail/v1/users/me/profile') {
      assert.ok(
        req.headers.authorization === `Bearer ${SECRETS.googleAccess}` || req.headers.authorization === `Bearer ${SECRETS.googleAccessRefreshed}`,
        'unexpected Google auth header'
      );
      return res.end(JSON.stringify({ emailAddress: 'ops@bigspin.test', messagesTotal: 42 }));
    }
    if (u.pathname === '/m365/graph/me' || u.pathname.startsWith('/m365/graph/users/')) {
      assert.ok(
        req.headers.authorization === `Bearer ${SECRETS.m365Access}` || req.headers.authorization === `Bearer ${SECRETS.m365AccessRefreshed}`,
        'unexpected M365 auth header'
      );
      return res.end(JSON.stringify({ displayName: 'Bigspin Team', mail: 'team@bigspin.onmicrosoft.com' }));
    }

    res.statusCode = 404;
    res.end(JSON.stringify({ error: 'mock_not_found', path: u.pathname }));
  });

  // Start real stateless OAuth broker wired to mock upstream token endpoints
  const broker = OAuthBroker.createOAuthBroker({
    env: {
      OAUTH_BROKER_STATE_SECRET: 'e2e-stateless-broker-hmac-secret-1234567890abcdef',
      ROCKFROG_SLACK_CLIENT_ID: 'rf_slack_cid',
      ROCKFROG_SLACK_CLIENT_SECRET: 'rf_slack_csec',
      ROCKFROG_GITHUB_CLIENT_ID: 'rf_gh_cid',
      ROCKFROG_GITHUB_CLIENT_SECRET: 'rf_gh_csec',
      ROCKFROG_GOOGLE_CLIENT_ID: 'rf_google_cid',
      ROCKFROG_GOOGLE_CLIENT_SECRET: 'rf_google_csec',
      ROCKFROG_M365_CLIENT_ID: 'rf_m365_cid',
      ROCKFROG_M365_CLIENT_SECRET: 'rf_m365_csec',
    },
    providersOverride: {
      slack: { authorizeUrl: `${mockUpstream.baseUrl}/slack/authorize`, tokenUrl: `${mockUpstream.baseUrl}/slack/oauth.v2.access` },
      github: { authorizeUrl: `${mockUpstream.baseUrl}/github/authorize`, tokenUrl: `${mockUpstream.baseUrl}/github/access_token` },
      google_workspace: { authorizeUrl: `${mockUpstream.baseUrl}/google/authorize`, tokenUrl: `${mockUpstream.baseUrl}/google/token` },
      microsoft_365: { authorizeUrl: `${mockUpstream.baseUrl}/m365/authorize`, tokenUrl: `${mockUpstream.baseUrl}/m365/token` },
    },
  });
  const brokerInfo = await broker.listen(0, '127.0.0.1');

  // Spawn real Chattering Hub server pointing at our local broker
  const hubPort = 18600 + Math.floor(Math.random() * 1200);
  const hubBase = `http://127.0.0.1:${hubPort}`;
  const ownerToken = 'test-oauth-broker-owner-tok';
  const cleanEnv = { ...process.env };
  for (const k of Object.keys(cleanEnv)) {
    if (k.startsWith('CHATTERING_') || k === 'PI_DELEGATION_ROOT') delete cleanEnv[k];
  }
  const hubEnv = {
    ...cleanEnv,
    HOME: home,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_DATA_HOME: xdgData,
    XDG_CACHE_HOME: xdgCache,
    XDG_STATE_HOME: xdgState,
    CHATTERING_DATA_DIR: xdgData,
    PORT: String(hubPort),
    CHATTERING_TOKEN: ownerToken,
    CHATTERING_OAUTH_BROKER_URL: brokerInfo.url,
    CHATTERING_HOST: '',
    CHATTERING_LAN: '',
    CHATTERING_PUBLIC_URL: '',
    CHATTERING_TLS_PORT: '0',
    CHATTERING_PREVIEW_PORT: '0',
    CHATTERING_PREVIEW_TLS_PORT: '0',
    CHATTERING_NO_SYNC: '1',
    CHATTERING_NO_WATCH: '1',
    CHATTERING_DISABLE_DELEGATION_CALLBACKS: '1',
    CHATTERING_DISABLE_SYSTEMS: '1',
  };
  const hubDataDir = platform.appDirs(hubEnv, home).data;
  const hubProc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: hubEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let hubLogs = '';
  hubProc.stdout.on('data', d => { hubLogs += d.toString(); });
  hubProc.stderr.on('data', d => { hubLogs += d.toString(); });

  // Also spawn a standalone broker child process inside `brokerCwd` to prove zero disk writes!
  const standaloneBrokerPort = 19850 + Math.floor(Math.random() * 900);
  const standaloneProc = spawn(process.execPath, [path.join(__dirname, '..', 'anywhere', 'oauth-broker.js')], {
    cwd: brokerCwd,
    env: {
      PATH: process.env.PATH,
      HOME: brokerCwd,
      TMPDIR: brokerCwd,
      PORT: String(standaloneBrokerPort),
      HOST: '127.0.0.1',
      OAUTH_BROKER_STATE_SECRET: 'standalone-zero-disk-secret-1234567890abcdef',
      ROCKFROG_SLACK_CLIENT_ID: 'standalone_cid',
      ROCKFROG_SLACK_CLIENT_SECRET: 'standalone_csec',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await waitHealth(hubBase);
    const ownerAuth = { Authorization: 'Bearer ' + ownerToken };

    // Wait for standalone broker too and hit it to prove zero files written
    const standaloneUrl = `http://127.0.0.1:${standaloneBrokerPort}`;
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`${standaloneUrl}/healthz`);
        if (r.ok) break;
      } catch {}
      await new Promise(r => setTimeout(r, 100));
    }
    const sbHz = await fetch(`${standaloneUrl}/healthz`).then(r => r.json());
    assert.equal(sbHz.ok, true);
    assert.equal(sbHz.providers.slack, true);
    assert.equal(sbHz.providers.github, false);
    const sbStart = await fetch(
      `${standaloneUrl}/start/slack?${new URLSearchParams({
        return_to: `${hubBase}/api/team/connectors/oauth/callback`,
        hub_pub: OAuthBroker.generateEphemeralX25519KeyPair().publicKeyB64,
        nonce: crypto.randomBytes(24).toString('base64url'),
      })}`,
      { redirect: 'manual' }
    );
    assert.equal(sbStart.status, 302);
    assert.deepEqual(fs.readdirSync(brokerCwd), [], 'Standalone OAuth broker MUST write zero files to disk');

    // 1. Hub GET /api/team/connectors/oauth/providers reports all 4 available
    const provRes = await reqJson(hubBase, ownerAuth, '/api/team/connectors/oauth/providers');
    assert.equal(provRes.status, 200, provRes.text + '\n' + hubLogs);
    assert.equal(provRes.data.brokerReachable, true);
    assert.equal(provRes.data.providers.length, 4);
    for (const p of provRes.data.providers) {
      assert.equal(p.available, true, `provider ${p.kind} must report available`);
    }

    // Helper: run a full real browser-equivalent OAuth round-trip for a provider
    async function runFullProviderOAuth({ kind, code, scopeMode, extraConfig }) {
      const startRes = await reqJson(hubBase, ownerAuth, '/api/team/connectors/oauth/start', {
        method: 'POST',
        body: {
          kind,
          ...(scopeMode ? { scopeMode } : {}),
          ...(extraConfig ? { config: extraConfig } : {}),
        },
      });
      assert.equal(startRes.status, 200, `${kind} start failed: ${startRes.text}`);
      assert.ok(startRes.data.authorizeUrl.startsWith(`${brokerInfo.url}/start/${kind}?`));
      assert.ok(startRes.data.stateId.startsWith('oauth_'));

      // Step 2: Browser visits broker /start/<kind> -> 302 to upstream authorize URL
      const brokerStart = await fetch(startRes.data.authorizeUrl, { redirect: 'manual' });
      assert.equal(brokerStart.status, 302, `${kind} broker /start must redirect to upstream`);
      const upstreamAuthUrl = new URL(brokerStart.headers.get('location'));
      const state = upstreamAuthUrl.searchParams.get('state');
      assert.ok(state, `${kind} upstream authorize URL must carry signed state`);
      if (upstreamAuthUrl.searchParams.get('code_challenge')) {
        issuedChallenges.set(kind, upstreamAuthUrl.searchParams.get('code_challenge'));
      }

      // Step 3: Upstream redirects browser back to broker /callback/<kind>?code=...&state=...
      const brokerCb = await fetch(
        `${brokerInfo.url}/callback/${kind}?${new URLSearchParams({ code, state })}`,
        { redirect: 'manual' }
      );
      assert.equal(brokerCb.status, 302, `${kind} broker /callback must redirect back to Hub`);
      const hubLanding = brokerCb.headers.get('location');
      assert.ok(hubLanding.startsWith(`${hubBase}/api/team/connectors/oauth/callback#envelope=`),
        `${kind} redirect MUST deliver encrypted envelope in #fragment (never query string): ${hubLanding}`);
      const envelope = new URLSearchParams(hubLanding.split('#')[1]).get('envelope');
      assert.ok(envelope);

      // Step 4: Browser lands on Hub GET /api/team/connectors/oauth/callback -> HTML bridge page
      const cbPage = await fetch(`${hubBase}/api/team/connectors/oauth/callback`, {
        headers: { ...ownerAuth },
      });
      assert.equal(cbPage.status, 200);
      assert.match(cbPage.headers.get('content-type') || '', /text\/html/);
      assert.match(cbPage.headers.get('content-security-policy') || '', /script-src 'nonce-/);
      const html = await cbPage.text();
      assert.match(html, /\/api\/team\/connectors\/oauth\/complete/);

      // Step 5: Callback page POSTs { envelope } same-origin to /api/team/connectors/oauth/complete
      const completeRes = await reqJson(hubBase, ownerAuth, '/api/team/connectors/oauth/complete', {
        method: 'POST',
        body: { envelope },
      });
      assert.equal(completeRes.status, 200, `${kind} complete failed: ${completeRes.text}`);
      assert.equal(completeRes.data.ok, true);
      assert.equal(completeRes.data.connector.kind, kind);
      return { connector: completeRes.data.connector, envelope, startData: startRes.data, completeText: completeRes.text };
    }

    // ---- Run all 4 providers end-to-end ----
    const slackRun = await runFullProviderOAuth({
      kind: 'slack',
      code: 'code_slack_ok',
      extraConfig: { apiBase: `${mockUpstream.baseUrl}/slack/api` },
    });
    assert.equal(slackRun.connector.config.botTokenSet, true);
    assert.equal(slackRun.connector.config.oauthVia, 'rockfrog_broker');
    assert.ok(!slackRun.completeText.includes(SECRETS.slackBot), 'Slack bot token must be masked in response');

    const ghRun = await runFullProviderOAuth({
      kind: 'github',
      code: 'code_github_ok',
      scopeMode: 'readonly',
      extraConfig: { apiBase: `${mockUpstream.baseUrl}/github/api` },
    });
    assert.equal(ghRun.connector.config.tokenSet, true);
    assert.equal(ghRun.connector.config.scopeMode, 'readonly');
    assert.ok(!ghRun.completeText.includes(SECRETS.ghToken), 'GitHub token must be masked in response');

    const googleRun = await runFullProviderOAuth({
      kind: 'google_workspace',
      code: 'code_google_ok',
      extraConfig: { gmailApiBase: `${mockUpstream.baseUrl}/google` },
    });
    assert.equal(googleRun.connector.config.accessTokenSet, true);
    assert.equal(googleRun.connector.config.refreshTokenSet, true, 'Google Workspace MUST persist Refresh Token');
    assert.ok(!googleRun.completeText.includes(SECRETS.googleAccess));
    assert.ok(!googleRun.completeText.includes(SECRETS.googleRefresh));

    const m365Run = await runFullProviderOAuth({
      kind: 'microsoft_365',
      code: 'code_m365_ok',
      extraConfig: { graphApiBase: `${mockUpstream.baseUrl}/m365/graph` },
    });
    assert.equal(m365Run.connector.config.accessTokenSet, true);
    assert.equal(m365Run.connector.config.refreshTokenSet, true, 'Microsoft 365 MUST persist Refresh Token');
    assert.ok(!m365Run.completeText.includes(SECRETS.m365Access));
    assert.ok(!m365Run.completeText.includes(SECRETS.m365Refresh));

    // ---- Test all 4 connected connectors live via Hub /api/team-connectors/:id/test ----
    for (const [label, con] of [
      ['slack', slackRun.connector],
      ['github', ghRun.connector],
      ['google_workspace', googleRun.connector],
      ['microsoft_365', m365Run.connector],
    ]) {
      const probe = await reqJson(hubBase, ownerAuth, `/api/team-connectors/${con.id}/test`, { method: 'POST', body: {} });
      assert.equal(probe.status, 200, `${label} live test failed: ${probe.text}`);
      assert.equal(probe.data.result.ok, true);
    }

    // ---- Verify encrypted vault on disk holds real decrypted tokens & zero plaintext ----
    const vaultStore = createTeamSignalsStore({ dataDir: hubDataDir });
    try {
      const gWithSec = vaultStore.getConnectorWithSecrets(googleRun.connector.id);
      assert.equal(gWithSec.secrets.accessToken, SECRETS.googleAccess);
      assert.equal(gWithSec.secrets.refreshToken, SECRETS.googleRefresh);
      const mWithSec = vaultStore.getConnectorWithSecrets(m365Run.connector.id);
      assert.equal(mWithSec.secrets.accessToken, SECRETS.m365Access);
      assert.equal(mWithSec.secrets.refreshToken, SECRETS.m365Refresh);

      // Verify zero plaintext in vault JSON & SQLite
      const encRaw = fs.readFileSync(vaultStore.vault.storeFile, 'utf8');
      const sqlRaw = fs.readFileSync(vaultStore.dbPath);
      for (const secVal of Object.values(SECRETS)) {
        assert.ok(!encRaw.includes(secVal), `vault file must not contain plaintext ${secVal}`);
        assert.ok(!sqlRaw.includes(Buffer.from(secVal)), `SQLite must not contain plaintext ${secVal}`);
      }

      // ---- Verify stateless token refresh via broker when access token is expired! ----
      const expiredGoogleCon = {
        ...gWithSec.connector,
        config: { ...gWithSec.connector.config, accessTokenExpiresAt: new Date(Date.now() - 120000).toISOString() },
      };
      let googleRefreshedRec = null;
      const gProbe = await CC.testCompanyConnector(expiredGoogleCon, gWithSec.secrets, {
        onTokenRefreshed: r => { googleRefreshedRec = r; },
      });
      assert.equal(gProbe.ok, true);
      assert.equal(googleRefreshedRec.accessToken, SECRETS.googleAccessRefreshed);

      const expiredM365Con = {
        ...mWithSec.connector,
        config: { ...mWithSec.connector.config, accessTokenExpiresAt: new Date(Date.now() - 120000).toISOString() },
      };
      let m365RefreshedRec = null;
      const mProbe = await CC.testCompanyConnector(expiredM365Con, mWithSec.secrets, {
        onTokenRefreshed: r => { m365RefreshedRec = r; },
      });
      assert.equal(mProbe.ok, true);
      assert.equal(m365RefreshedRec.accessToken, SECRETS.m365AccessRefreshed);
      assert.equal(m365RefreshedRec.refreshToken, SECRETS.m365RefreshRotated);
      assert.deepEqual(refreshHits, ['google_workspace', 'microsoft_365']);
    } finally {
      vaultStore.close();
    }

    // ---- Security: Replay of used nonce MUST return 409 Conflict ----
    const replayRes = await reqJson(hubBase, ownerAuth, '/api/team/connectors/oauth/complete', {
      method: 'POST',
      body: { envelope: slackRun.envelope },
    });
    assert.equal(replayRes.status, 409, `replaying used nonce must return 409, got ${replayRes.status}: ${replayRes.text}`);
    assert.equal(replayRes.data.code, 'OAUTH_NONCE_REPLAY');

    // ---- Security: Wrong hub_pub & tampered ciphertext MUST return 400 ----
    const freshStart = await reqJson(hubBase, ownerAuth, '/api/team/connectors/oauth/start', {
      method: 'POST',
      body: { kind: 'slack' },
    });
    assert.equal(freshStart.status, 200);
    const wrongKey = OAuthBroker.generateEphemeralX25519KeyPair();
    const wrongKeyEnv = OAuthBroker.encryptTokenEnvelope({
      hubPubB64: wrongKey.publicKeyB64,
      provider: 'slack',
      nonce: freshStart.data.nonce,
      aad: `slack|${freshStart.data.nonce}|${freshStart.data.returnTo}`,
      payload: { provider: 'slack', botToken: 'xoxb-wrong-key' },
    });
    const wrongKeyRes = await reqJson(hubBase, ownerAuth, '/api/team/connectors/oauth/complete', {
      method: 'POST',
      body: { envelope: wrongKeyEnv },
    });
    assert.equal(wrongKeyRes.status, 400, 'envelope encrypted for wrong hub_pub must fail with 400');

    // Tampered ciphertext for the real hub_pub
    const realHubPub = new URL(freshStart.data.authorizeUrl).searchParams.get('hub_pub');
    const validEnvForTamper = OAuthBroker.encryptTokenEnvelope({
      hubPubB64: realHubPub,
      provider: 'slack',
      nonce: freshStart.data.nonce,
      aad: `slack|${freshStart.data.nonce}|${freshStart.data.returnTo}`,
      payload: { provider: 'slack', botToken: 'xoxb-will-tamper' },
    });
    const parsedEnv = OAuthBroker.parseEnvelopeHeader(validEnvForTamper);
    parsedEnv.ct = flipBase64UrlByte(parsedEnv.ct);
    const tamperedEnv = Buffer.from(JSON.stringify(parsedEnv), 'utf8').toString('base64url');
    const tamperedRes = await reqJson(hubBase, ownerAuth, '/api/team/connectors/oauth/complete', {
      method: 'POST',
      body: { envelope: tamperedEnv },
    });
    assert.equal(tamperedRes.status, 400, 'tampered ciphertext must be rejected with 400');

    // ---- Security: CSRF Origin mismatch & Cookie POST without Origin MUST return 403 ----
    const csrfBadOrigin = await reqJson(hubBase, ownerAuth, '/api/team/connectors/oauth/complete', {
      method: 'POST',
      headers: { Origin: 'https://evil.example.com' },
      body: { envelope: slackRun.envelope },
    });
    assert.equal(csrfBadOrigin.status, 403, 'cross-origin POST /complete must be rejected with 403');

    // Obtain real owner session cookie via /login to verify cookie-auth CSRF & Fetch Metadata guards
    const loginRes = await fetch(`${hubBase}/login`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: ownerToken }).toString(),
    });
    const ownerCookie = (loginRes.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(ownerCookie, 'owner login must yield session cookie');

    const csrfMissingOrigin = await reqJson(hubBase, { Cookie: ownerCookie }, '/api/team/connectors/oauth/complete', {
      method: 'POST',
      omitOrigin: true,
      body: { envelope: slackRun.envelope },
    });
    assert.equal(csrfMissingOrigin.status, 403, 'cookie-auth POST /complete without Origin must be rejected with 403');

    // Real browser cross-site top-level navigation to GET /callback is allowed, while cross-site CORS fetch is blocked!
    // Use raw node:http so undici fetch() does not overwrite Sec-Fetch-Mode to 'cors'.
    const rawHttpGet = (urlStr, hdrs) => new Promise((resolve, reject) => {
      const u = new URL(urlStr);
      const req = http.request({
        hostname: u.hostname,
        port: u.port,
        path: u.pathname + u.search,
        method: 'GET',
        headers: hdrs,
      }, res => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode }));
      });
      req.on('error', reject);
      req.end();
    });

    const navOk = await rawHttpGet(`${hubBase}/api/team/connectors/oauth/callback`, {
      Cookie: ownerCookie,
      'Sec-Fetch-Site': 'cross-site',
      'Sec-Fetch-Mode': 'navigate',
      'Sec-Fetch-Dest': 'document',
    });
    assert.equal(navOk.status, 200, 'top-level OAuth redirect navigation to GET /callback must succeed');

    const corsBlocked = await rawHttpGet(`${hubBase}/api/team/connectors/oauth/callback`, {
      Cookie: ownerCookie,
      'Sec-Fetch-Site': 'cross-site',
      'Sec-Fetch-Mode': 'cors',
      'Sec-Fetch-Dest': 'empty',
    });
    assert.equal(corsBlocked.status, 403, 'cross-site fetch() to GET /callback must be refused');

    // ---- Security: Member & Guest RBAC (403 on ALL 4 OAuth endpoints) ----
    const addMember = await reqJson(hubBase, ownerAuth, '/api/users/add', {
      method: 'POST',
      body: { name: 'Dev Member', role: 'member', groups: ['engineering'] },
    });
    assert.equal(addMember.status, 200, addMember.text);
    const memberCookie = await redeemInviteCookie(hubBase, addMember.data.inviteLink);

    const addGuest = await reqJson(hubBase, ownerAuth, '/api/users/add', {
      method: 'POST',
      body: { name: 'External Guest', role: 'member' },
    });
    assert.equal(addGuest.status, 200, addGuest.text);
    const setGuest = await reqJson(hubBase, ownerAuth, '/api/users/update', {
      method: 'POST',
      body: { id: addGuest.data.user.id, scope: 'guest' },
    });
    assert.equal(setGuest.status, 200, setGuest.text);
    assert.equal(setGuest.data.user.scope, 'guest');
    const guestCookie = await redeemInviteCookie(hubBase, addGuest.data.inviteLink);

    for (const [roleName, authHdr] of [['member', memberCookie], ['guest', guestCookie]]) {
      const rProv = await reqJson(hubBase, authHdr, '/api/team/connectors/oauth/providers');
      assert.equal(rProv.status, 403, `${roleName} must get 403 on GET /oauth/providers`);

      const rStart = await reqJson(hubBase, authHdr, '/api/team/connectors/oauth/start', {
        method: 'POST',
        body: { kind: 'slack' },
      });
      assert.equal(rStart.status, 403, `${roleName} must get 403 on POST /oauth/start`);

      const rCb = await reqJson(hubBase, authHdr, '/api/team/connectors/oauth/callback');
      assert.equal(rCb.status, 403, `${roleName} must get 403 on GET /oauth/callback`);

      const rComp = await reqJson(hubBase, authHdr, '/api/team/connectors/oauth/complete', {
        method: 'POST',
        body: { envelope: slackRun.envelope },
      });
      assert.equal(rComp.status, 403, `${roleName} must get 403 on POST /oauth/complete`);
    }

    // ---- Audit Log Verification: scrubbed `team_connector.oauth_connected` records ----
    const auditRes = await reqJson(hubBase, ownerAuth, '/api/team/audit?action=team_connector.oauth_connected');
    assert.equal(auditRes.status, 200, auditRes.text);
    assert.equal(auditRes.data.entries.length, 4, 'audit log must record all 4 oauth_connected events');
    const googleAudit = auditRes.data.entries.find(e => e.detail && e.detail.kind === 'google_workspace');
    assert.ok(googleAudit && googleAudit.detail.offlineRefresh === true, 'Google audit entry must note offlineRefresh=true');
    const auditFileRaw = fs.readFileSync(path.join(hubDataDir, 'audit-log.jsonl'), 'utf8');
    for (const secVal of Object.values(SECRETS)) {
      assert.ok(!auditFileRaw.includes(secVal), `audit-log.jsonl must never contain secret ${secVal}`);
    }

    // Final check: standalone broker STILL wrote zero files
    assert.deepEqual(fs.readdirSync(brokerCwd), [], 'OAuth broker must write ZERO files to disk');
  } finally {
    try { hubProc.kill('SIGTERM'); } catch {}
    try { standaloneProc.kill('SIGTERM'); } catch {}
    await new Promise(r => setTimeout(r, 250));
    try { hubProc.kill('SIGKILL'); } catch {}
    try { standaloneProc.kill('SIGKILL'); } catch {}
    await broker.close();
    await mockUpstream.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// 4. Real Chromium Browser E2E: UI + Full Redirect Chain + Light/Dark/E-Ink
// ============================================================================

test('Real Chromium E2E: 1-click Rockfrog OAuth UI, full browser redirect + #envelope= callback completion, BYO section & Binary E-Ink theme', { skip: !chromiumAvailable() }, async t => {
  const mockSlackTok = 'xoxb-chromium-e2e-real-browser-token-7777';
  const mockUpstream = await startMockServer((req, res, { form }) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/slack/authorize') {
      const redirectUri = u.searchParams.get('redirect_uri');
      const state = u.searchParams.get('state');
      res.writeHead(302, { Location: `${redirectUri}?code=chromium_slack_code&state=${encodeURIComponent(state)}` });
      return res.end();
    }
    if (u.pathname === '/slack/oauth.v2.access') {
      assert.equal(form.get('code'), 'chromium_slack_code');
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({
        ok: true,
        access_token: mockSlackTok,
        token_type: 'bot',
        scope: 'channels:read,channels:history,groups:read,groups:history,chat:write',
        bot_user_id: 'U_CHR',
        app_id: 'A_CHR',
        team: { id: 'T_CHR', name: 'RocketTeam' },
      }));
    }
    res.statusCode = 404;
    res.end('{}');
  });

  const broker = OAuthBroker.createOAuthBroker({
    env: {
      OAUTH_BROKER_STATE_SECRET: 'chromium-browser-e2e-state-secret-1234567890abcdef',
      ROCKFROG_SLACK_CLIENT_ID: 'chr_slack_cid',
      ROCKFROG_SLACK_CLIENT_SECRET: 'chr_slack_csec',
      ROCKFROG_GITHUB_CLIENT_ID: 'chr_gh_cid',
      ROCKFROG_GITHUB_CLIENT_SECRET: 'chr_gh_csec',
      ROCKFROG_GOOGLE_CLIENT_ID: 'chr_g_cid',
      ROCKFROG_GOOGLE_CLIENT_SECRET: 'chr_g_csec',
      ROCKFROG_M365_CLIENT_ID: 'chr_m_cid',
      ROCKFROG_M365_CLIENT_SECRET: 'chr_m_csec',
    },
    providersOverride: {
      slack: { authorizeUrl: `${mockUpstream.baseUrl}/slack/authorize`, tokenUrl: `${mockUpstream.baseUrl}/slack/oauth.v2.access` },
    },
  });
  const brokerInfo = await broker.listen(0, '127.0.0.1');
  const vb = await viewerBrowser(t, {
    env: {
      CHATTERING_DISABLE_SYSTEMS: '1',
      CHATTERING_OAUTH_BROKER_URL: brokerInfo.url,
    },
  });
  t.after(async () => {
    if (typeof broker.server.closeAllConnections === 'function') broker.server.closeAllConnections();
    await broker.close();
    await mockUpstream.close();
  });

  await vb.until(`!!document.querySelector('#sideSystems')`, 'Systems rail button exists');
  await vb.evaluate(`document.querySelector('#sideSystems').click()`);
  await vb.until(`!!document.querySelector('[data-ts-lane="team"]')`, 'Team lane switcher renders');
  await vb.evaluate(`document.querySelector('[data-ts-lane="team"]').click()`);
  await vb.until(`!!document.querySelector('[data-ts-tab="team-connectors"]')`, 'Company Connectors tab renders');
  await vb.evaluate(`document.querySelector('[data-ts-tab="team-connectors"]').click()`);
  await vb.until(`!!document.querySelector('[data-ts-oauth-panel="1"]')`, '1-click Rockfrog OAuth panel renders');

  // Verify all 4 1-click buttons appear ABOVE collapsible BYO details section
  const uiCheck = await vb.evaluate(`(() => {
    const panel = document.querySelector('[data-ts-oauth-panel="1"]');
    const byo = document.querySelector('[data-ts-byo-details="1"]');
    const kinds = [...panel.querySelectorAll('[data-ts-oauth-kind]')].map(el => el.dataset.tsOauthKind);
    const btnLabels = [...panel.querySelectorAll('button[data-ts-act="oauth-connect"]')].map(b => b.textContent.trim());
    const summary = byo ? byo.querySelector('summary').textContent.trim() : '';
    const above = !!(panel && byo && (panel.compareDocumentPosition(byo) & Node.DOCUMENT_POSITION_FOLLOWING));
    const byoOpenInitially = !!(byo && byo.open);
    return { kinds, btnLabels, summary, above, byoOpenInitially };
  })()`);
  assert.deepEqual(uiCheck.kinds, ['slack', 'github', 'google_workspace', 'microsoft_365']);
  assert.ok(uiCheck.btnLabels.every(l => l.includes('Connect with Rockfrog (1-click)')));
  assert.match(uiCheck.summary, /bring your own OAuth app/i);
  assert.equal(uiCheck.above, true, '1-click panel must sit above collapsible BYO section');
  assert.equal(uiCheck.byoOpenInitially, false, 'BYO section is collapsed when broker is reachable');

  // Expanding BYO section exposes all 6 manual connector buttons
  await vb.evaluate(`document.querySelector('[data-ts-byo-details="1"] summary').click()`);
  const byoKinds = await vb.evaluate(`
    [...document.querySelectorAll('[data-ts-byo-details="1"] button[data-ts-act="new-connector"]')].map(b => b.dataset.kind)
  `);
  assert.deepEqual(byoKinds, ['slack', 'github', 'google_workspace', 'microsoft_365', 'linear', 'jira']);

  // Verify crisp contrast & zero errors across Light, Dark, and strictly Binary E-Ink theme modes
  for (const mode of ['light', 'dark', 'binary']) {
    await vb.evaluate(`document.documentElement.setAttribute('data-theme-mode', ${JSON.stringify(mode)})`);
    const panelRect = await vb.evaluate(`(() => {
      const r = document.querySelector('[data-ts-oauth-panel="1"]').getBoundingClientRect();
      return { width: r.width, height: r.height };
    })()`);
    assert.ok(panelRect.width > 100 && panelRect.height > 60, `OAuth panel must render visibly in ${mode} theme`);
  }

  // Trigger REAL full-browser OAuth redirect chain (force fallback from popup -> full-tab navigation)
  await vb.evaluate(`
    window.__beforeOAuth = 1;
    window.open = () => null;
    document.querySelector('[data-ts-oauth-kind="slack"] button[data-ts-act="oauth-connect"]').click();
  `);

  // Chromium follows: Broker /start/slack -> Mock Slack /authorize -> Broker /callback/slack ->
  // Hub /api/team/connectors/oauth/callback#envelope=... -> callback CSP-nonce script scrubs hash
  // and POSTs { envelope } same-origin to /complete -> redirects back to /#systems!
  await vb.until(
    `!window.__beforeOAuth && window.location.pathname === '/' && !!document.querySelector('#sideSystems')`,
    'Browser returns to Hub after real OAuth redirect + callback completion'
  );

  // Confirm no encrypted envelope leaked into final URL hash
  const finalHash = await vb.evaluate(`window.location.hash`);
  assert.ok(!finalHash.includes('envelope='), 'URL hash must not retain encrypted envelope');

  // Re-open Team -> Company Connectors and verify RocketTeam Slack was saved & masked!
  await vb.evaluate(`document.querySelector('#sideSystems').click()`);
  await vb.until(`!!document.querySelector('[data-ts-lane="team"]')`, 'Team lane button ready');
  await vb.evaluate(`document.querySelector('[data-ts-lane="team"]').click()`);
  await vb.until(`!!document.querySelector('[data-ts-tab="team-connectors"]')`, 'Connectors tab ready');
  await vb.evaluate(`document.querySelector('[data-ts-tab="team-connectors"]').click()`);
  await vb.until(`!!document.querySelector('[data-ts-con-id]')`, 'Connected Slack card appears after 1-click OAuth');

  const cardText = await vb.evaluate(`document.querySelector('[data-ts-con-id]').textContent || ''`);
  assert.match(cardText, /RocketTeam Slack/);
  assert.match(cardText, /Rockfrog OAuth/);
  assert.ok(!cardText.includes(mockSlackTok), 'Browser UI must NEVER show plaintext OAuth token');
  assert.deepEqual(vb.exceptions || [], [], 'Zero uncaught browser exceptions');
});
