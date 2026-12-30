'use strict';
// Comprehensive tests for Hosted app.rockfrog.ai Mode (design/134):
//   1. hostedUserEnv(userId) 5-harness isolation (Pi, Claude, Codex, AGY, Muse),
//      Hub secret scrubbing, 0700 dirs, symlink-escape guards, and allowlist/email rules.
//   2. Full server E2E with real PKCE S256 mock Google OIDC + mock GitHub OAuth2:
//      - Public /login page (Google + GitHub buttons) & unauthenticated redirect
//      - User A (Google) & User B (GitHub) self-signup as `member` (never `owner`)
//      - Replay protection, unverified email rejection, waitlist/invite-only gate
//      - Strict cross-user AI subscription isolation (API keys & native CLI OAuth flow)
//      - Owner-only RBAC (403), multi-tenant user/conversation/workspace isolation
//      - Zero-lock-in workspace & conversation export (excluding secrets)
//   3. Real headless Chromium E2E:
//      - Hosted /login page + clicking "Continue with Google" in the real browser
//      - In-app "Connect Your Subscriptions & Devices" panel (home + Settings → AI accounts)
//      - Live API key save -> Connected ✓, Phone QR, "Connect my laptop" -> compute nodes
//      - Crisp rendering in Light, Dark, and Binary E-Ink with zero console/API errors

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const { homeEnv } = require('./helpers/home-env.js');
const { chromiumAvailable, chromiumBinary, CHROMIUM_TEST_FLAGS } = require('./helpers/chromium.js');
const { stopAndRemove } = require('./helpers/cleanup.js');

const hostedUserEnvLib = require('../hosted-user-env.js');
const hostedAuthLib = require('../hosted-auth.js');
const usersLib = require('../users.js');

const REPO_ROOT = path.join(__dirname, '..');

async function freePort() {
  const s = net.createServer();
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  const port = s.address().port;
  await new Promise(r => s.close(r));
  return port;
}

// ---- Local mock Google OIDC IdP (real RS256 JWKS + PKCE S256) ----------------
async function createMockGoogleOidc() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'g1', use: 'sig', alg: 'RS256' };
  const codes = new Map();
  const state = {
    issuer: '',
    clientId: 'google-test-client',
    clientSecret: 'google-test-secret',
    user: { sub: 'google-sub-alice', email: 'alice@example.com', email_verified: true, name: 'Alice Chen' },
  };
  const signJwt = payload => {
    const h = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'g1', typ: 'JWT' })).toString('base64url');
    const b = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = crypto.sign('sha256', Buffer.from(`${h}.${b}`), privateKey).toString('base64url');
    return `${h}.${b}.${sig}`;
  };
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, state.issuer);
    res.setHeader('Content-Type', 'application/json');
    if (u.pathname === '/.well-known/openid-configuration') {
      return res.end(JSON.stringify({
        issuer: state.issuer,
        authorization_endpoint: state.issuer + '/authorize',
        token_endpoint: state.issuer + '/token',
        jwks_uri: state.issuer + '/jwks',
      }));
    }
    if (u.pathname === '/jwks') return res.end(JSON.stringify({ keys: [jwk] }));
    if (u.pathname === '/authorize') {
      const code = crypto.randomBytes(10).toString('hex');
      codes.set(code, {
        nonce: u.searchParams.get('nonce'),
        challenge: u.searchParams.get('code_challenge'),
        method: u.searchParams.get('code_challenge_method'),
        clientId: u.searchParams.get('client_id'),
        redirectUri: u.searchParams.get('redirect_uri'),
        user: { ...state.user },
      });
      res.writeHead(302, {
        Location: `${u.searchParams.get('redirect_uri')}?code=${code}&state=${encodeURIComponent(u.searchParams.get('state') || '')}`,
      });
      return res.end();
    }
    if (u.pathname === '/token') {
      let body = '';
      for await (const c of req) body += c;
      const f = new URLSearchParams(body);
      const saved = codes.get(f.get('code'));
      codes.delete(f.get('code'));
      const basic = Buffer.from(String(req.headers.authorization || '').replace(/^Basic /, ''), 'base64').toString();
      const pkceOk = saved
        && saved.method === 'S256'
        && crypto.createHash('sha256').update(f.get('code_verifier') || '').digest('base64url') === saved.challenge
        && f.get('redirect_uri') === saved.redirectUri;
      if (!pkceOk || basic !== `${state.clientId}:${state.clientSecret}`) {
        res.statusCode = 400;
        return res.end(JSON.stringify({ error: 'invalid_grant' }));
      }
      const now = Math.floor(Date.now() / 1000);
      const idToken = signJwt({
        iss: state.issuer,
        aud: state.clientId,
        iat: now,
        exp: now + 300,
        nonce: saved.nonce,
        ...saved.user,
      });
      return res.end(JSON.stringify({ id_token: idToken, access_token: 'mock-g-at', token_type: 'Bearer' }));
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: 'not found' }));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  state.issuer = 'http://127.0.0.1:' + server.address().port;
  state.close = () => new Promise(r => server.close(r));
  return state;
}

// ---- Local mock GitHub OAuth2 server -----------------------------------------
async function createMockGithubOAuth() {
  const codes = new Map();
  const tokens = new Map();
  const state = {
    baseUrl: '',
    clientId: 'github-test-client',
    clientSecret: 'github-test-secret',
    user: { id: 42001, login: 'bobdev', name: 'Bob Builder', email: null },
    emails: [
      { email: 'bob-secondary@example.com', primary: false, verified: true },
      { email: 'bob@example.com', primary: true, verified: true },
    ],
  };
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, state.baseUrl);
    if (u.pathname === '/login/oauth/authorize') {
      const code = crypto.randomBytes(10).toString('hex');
      codes.set(code, {
        clientId: u.searchParams.get('client_id'),
        redirectUri: u.searchParams.get('redirect_uri'),
        user: { ...state.user },
        emails: state.emails.map(e => ({ ...e })),
      });
      res.writeHead(302, {
        Location: `${u.searchParams.get('redirect_uri')}?code=${code}&state=${encodeURIComponent(u.searchParams.get('state') || '')}`,
      });
      return res.end();
    }
    res.setHeader('Content-Type', 'application/json');
    if (u.pathname === '/login/oauth/access_token') {
      let body = '';
      for await (const c of req) body += c;
      const f = new URLSearchParams(body);
      const saved = codes.get(f.get('code'));
      codes.delete(f.get('code'));
      if (!saved || f.get('client_id') !== state.clientId || f.get('client_secret') !== state.clientSecret) {
        res.statusCode = 400;
        return res.end(JSON.stringify({ error: 'bad_verification_code' }));
      }
      const accessToken = 'gho_' + crypto.randomBytes(12).toString('hex');
      tokens.set(accessToken, saved);
      return res.end(JSON.stringify({ access_token: accessToken, token_type: 'bearer', scope: 'read:user,user:email' }));
    }
    const auth = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const tokData = tokens.get(auth);
    if (!tokData) {
      res.statusCode = 401;
      return res.end(JSON.stringify({ message: 'Bad credentials' }));
    }
    if (u.pathname === '/api/user') return res.end(JSON.stringify(tokData.user));
    if (u.pathname === '/api/user/emails') return res.end(JSON.stringify(tokData.emails));
    res.statusCode = 404;
    res.end(JSON.stringify({ message: 'Not Found' }));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  state.baseUrl = 'http://127.0.0.1:' + server.address().port;
  state.close = () => new Promise(r => server.close(r));
  return state;
}

// ---- Mock Codex CLI for testing per-user native OAuth isolation --------------
function createMockCodexCli(binDir, envDumpFile) {
  fs.mkdirSync(binDir, { recursive: true });
  const scriptPath = path.join(binDir, 'mock-codex');
  const script = `#!${process.execPath}
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === '--version') {
  console.log('codex 0.99.0-hosted-test');
  process.exit(0);
}
if (args[0] === 'login') {
  fs.writeFileSync(${JSON.stringify(envDumpFile)}, JSON.stringify({
    HOME: process.env.HOME || '',
    CODEX_HOME: process.env.CODEX_HOME || '',
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR || '',
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR || '',
    XDG_DATA_HOME: process.env.XDG_DATA_HOME || '',
    OPENAI_API_KEY: process.env.OPENAI_API_KEY || null,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY || null,
    CHATTERING_TOKEN: process.env.CHATTERING_TOKEN || null,
    CHATTERING_GOOGLE_CLIENT_SECRET: process.env.CHATTERING_GOOGLE_CLIENT_SECRET || null,
  }, null, 2));
  console.log('Open this URL in your browser: https://auth.openai.example/device');
  console.log('Enter code: ABCD-EFGH');
  setTimeout(() => {
    const dir = process.env.CODEX_HOME || path.join(process.env.HOME || '', '.codex');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: { access_token: 'mock-codex-oauth-token', id_token: 'mock-id' },
    }), { mode: 0o600 });
    console.log('Successfully logged in!');
    process.exit(0);
  }, 350);
  return;
}
console.log('ok');
`;
  fs.writeFileSync(scriptPath, script, { mode: 0o755 });
  fs.chmodSync(scriptPath, 0o755);
  return scriptPath;
}

// ---- Minimal CDP helper for real headless Chromium testing -------------------
async function launchChromiumCdp(t, startUrl) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-hosted-chrome-'));
  const proc = spawn(chromiumBinary(), [
    ...CHROMIUM_TEST_FLAGS,
    `--user-data-dir=${userDataDir}`,
    '--remote-debugging-port=0',
    '--window-size=1280,900',
    startUrl,
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  proc.stderr.on('data', b => { stderr += b; });
  t.after(async () => {
    try { proc.kill('SIGTERM'); } catch {}
    await new Promise(r => setTimeout(r, 150));
    try { proc.kill('SIGKILL'); } catch {}
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  });

  // Wait for DevTools listening URL on stderr
  let wsBase = '';
  for (let i = 0; i < 100; i++) {
    const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
    if (m) { wsBase = m[1]; break; }
    await new Promise(r => setTimeout(r, 50));
  }
  assert.ok(wsBase, 'Chromium DevTools failed to start: ' + stderr.slice(-500));
  const debugOrigin = wsBase.replace(/^ws:/, 'http:').replace(/\/devtools\/.*$/, '');

  // Find the page target
  let pageWsUrl = '';
  for (let i = 0; i < 60; i++) {
    try {
      const list = await (await fetch(debugOrigin + '/json/list')).json();
      const page = list.find(x => x.type === 'page' && x.webSocketDebuggerUrl);
      if (page) { pageWsUrl = page.webSocketDebuggerUrl; break; }
    } catch {}
    await new Promise(r => setTimeout(r, 50));
  }
  assert.ok(pageWsUrl, 'Could not find Chromium page target');

  const ws = new WebSocket(pageWsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  t.after(() => { try { ws.close(); } catch {} });

  let nextId = 1;
  const pending = new Map();
  const listeners = new Set();
  ws.addEventListener('message', ev => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else resolve(msg.result);
    } else if (msg.method) {
      for (const fn of listeners) fn(msg);
    }
  });

  const command = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async expr => {
    const r = await command('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) {
      throw new Error('Browser eval exception: ' + (r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    }
    return r.result ? r.result.value : undefined;
  };
  const until = async (expr, label, timeoutMs = 15000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        const v = await evaluate(`Boolean(${expr})`);
        if (v) return true;
      } catch {}
      await new Promise(r => setTimeout(r, 100));
    }
    throw new Error(`Timed out waiting for: ${label}`);
  };
  const onEvent = fn => { listeners.add(fn); return () => listeners.delete(fn); };

  await command('Page.enable');
  await command('Runtime.enable');
  await command('Network.enable');
  await command('Log.enable');

  return { command, evaluate, until, onEvent };
}

// =============================================================================
// 1. Unit Tests: 5-Harness Env Isolation, Scrubbing, Symlink Guard & Waitlist
// =============================================================================

test('hostedUserEnv isolates all 5 harnesses (Pi, Claude, Codex, AGY, Muse), scrubs Hub secrets, enforces 0700 & blocks symlink escapes', () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'hosted-env-unit-'));
  try {
    const userA = 'u_alice123456';
    const userB = 'u_bob987654';
    const baseEnv = {
      PATH: '/usr/bin:/bin',
      OPENAI_API_KEY: 'sk-hub-openai-secret',
      ANTHROPIC_API_KEY: 'sk-ant-hub-secret',
      GEMINI_API_KEY: 'AIza-hub-secret',
      OPENROUTER_API_KEY: 'sk-or-hub-secret',
      CHATTERING_TOKEN: 'hub-owner-token',
      CHATTERING_GOOGLE_CLIENT_SECRET: 'g-secret',
      CHATTERING_GITHUB_CLIENT_SECRET: 'gh-secret',
      CHATTERING_ENV_VAULT_KEY: 'vault-master',
      CHATTERING_SECRETS_KEY: 'secrets-master',
      CHATTERING_AI_GATEWAY_KEY: 'gw-master',
      CHATTERING_CONNECTORS_KEY: 'conn-master',
      GOOGLE_APPLICATION_CREDENTIALS: '/etc/hub/gcp.json',
      LANG: 'en_US.UTF-8',
    };

    const envA = hostedUserEnvLib.hostedUserEnv(userA, { dataDir: tmpData, baseEnv });
    const envB = hostedUserEnvLib.hostedUserEnv(userB, { dataDir: tmpData, baseEnv });
    const pathsA = hostedUserEnvLib.hostedUserPaths(tmpData, userA);
    const pathsB = hostedUserEnvLib.hostedUserPaths(tmpData, userB);

    // 1. All 5 harnesses map strictly inside userA's isolated home
    assert.equal(envA.HOME, pathsA.home);
    assert.equal(envA.XDG_CONFIG_HOME, pathsA.xdgConfig);
    assert.equal(envA.XDG_DATA_HOME, pathsA.xdgData);
    assert.equal(envA.XDG_CACHE_HOME, pathsA.xdgCache);
    assert.equal(envA.PI_CODING_AGENT_DIR, pathsA.piAgentDir);     // Pi
    assert.equal(envA.PI_AGENT_DIR, pathsA.piAgentDir);            // Pi
    assert.equal(envA.CLAUDE_CONFIG_DIR, pathsA.claudeConfigDir);  // Claude Code
    assert.equal(envA.CODEX_HOME, pathsA.codexHome);               // OpenAI Codex
    assert.equal(path.join(envA.HOME, '.gemini', 'antigravity-cli'), pathsA.agyHome); // Antigravity inherits HOME
    assert.equal(path.join(envA.XDG_DATA_HOME, 'muse'), pathsA.museDataDir);          // Meta Muse inherits XDG_DATA_HOME
    assert.equal(envA.CHATTERING_HOSTED_USER_ID, userA);
    assert.equal(envA.CHATTERING_HOSTED_WORKSPACE, pathsA.workspace);

    // 2. Disjoint paths between User A and User B
    assert.notEqual(envA.HOME, envB.HOME);
    assert.notEqual(envA.PI_CODING_AGENT_DIR, envB.PI_CODING_AGENT_DIR);
    assert.notEqual(envA.CLAUDE_CONFIG_DIR, envB.CLAUDE_CONFIG_DIR);
    assert.notEqual(envA.CODEX_HOME, envB.CODEX_HOME);
    assert.notEqual(pathsA.workspace, pathsB.workspace);

    // 3. Hub secrets are completely scrubbed
    for (const secretKey of [
      'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY',
      'CHATTERING_TOKEN', 'CHATTERING_GOOGLE_CLIENT_SECRET', 'CHATTERING_GITHUB_CLIENT_SECRET',
      'CHATTERING_ENV_VAULT_KEY', 'CHATTERING_SECRETS_KEY', 'CHATTERING_AI_GATEWAY_KEY',
      'CHATTERING_CONNECTORS_KEY', 'GOOGLE_APPLICATION_CREDENTIALS',
    ]) {
      assert.equal(envA[secretKey], undefined, `Hub secret ${secretKey} must be scrubbed`);
    }
    assert.equal(envA.LANG, 'en_US.UTF-8', 'non-secret locale env preserved');

    // 4. 0700 permissions on POSIX + starter README created
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(pathsA.root).mode & 0o777, 0o700);
      assert.equal(fs.statSync(pathsA.home).mode & 0o777, 0o700);
      assert.equal(fs.statSync(pathsA.workspace).mode & 0o777, 0o700);
      assert.equal(fs.statSync(pathsA.piAgentDir).mode & 0o777, 0o700);
    }
    assert.ok(fs.existsSync(path.join(pathsA.workspace, 'README.md')));

    // 5. Invalid userId rejected
    for (const bad of ['', '../escape', 'a/b', 'u with space', '.hidden', 'a'.repeat(80)]) {
      assert.throws(() => hostedUserEnvLib.assertValidHostedUserId(bad), /Invalid hosted user/);
    }

    // 6. Workspace boundary & symlink escape guard
    const okFile = path.join(pathsA.workspace, 'hello.txt');
    fs.writeFileSync(okFile, 'hi');
    assert.equal(hostedUserEnvLib.isInsideHostedWorkspace(tmpData, userA, okFile), true);
    assert.equal(hostedUserEnvLib.isInsideHostedWorkspace(tmpData, userA, pathsB.workspace), false);
    assert.equal(hostedUserEnvLib.isInsideHostedWorkspace(tmpData, userA, path.join(pathsA.workspace, '..', 'home')), false);
    const evilLink = path.join(pathsA.workspace, 'escape-link');
    fs.symlinkSync(pathsB.workspace, evilLink);
    assert.equal(hostedUserEnvLib.isInsideHostedWorkspace(tmpData, userA, evilLink), false, 'symlink escape rejected');
    assert.equal(hostedUserEnvLib.isInsideHostedWorkspace(tmpData, userA, path.join(evilLink, 'README.md')), false, 'path through symlink escape rejected');
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true });
  }
});

test('hosted-auth: allowlist, GitHub primary verified email, and invite-only admission (never owner)', () => {
  // Email allowlist rules
  assert.equal(hostedAuthLib.emailMatchesAllowlist('alice@acme.com', []), false);
  assert.equal(hostedAuthLib.emailMatchesAllowlist('alice@acme.com', ['alice@acme.com']), true);
  assert.equal(hostedAuthLib.emailMatchesAllowlist('ALICE@ACME.COM', ['@acme.com']), true);
  assert.equal(hostedAuthLib.emailMatchesAllowlist('alice@evil.com', ['@acme.com']), false);
  assert.equal(hostedAuthLib.emailMatchesAllowlist('alice@evilacme.com', ['@acme.com']), false);

  // GitHub email picker
  assert.equal(hostedAuthLib.pickGithubPrimaryVerifiedEmail([
    { email: 'unverified@x.com', primary: true, verified: false },
    { email: 'ok@x.com', primary: false, verified: true },
  ]), 'ok@x.com');
  assert.equal(hostedAuthLib.pickGithubPrimaryVerifiedEmail([
    { email: 'only-unverified@x.com', primary: true, verified: false },
  ]), null);

  // Waitlist & invite-only gate with real users roster
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hosted-admit-unit-'));
  try {
    const roster = usersLib.createRoster({ ownerName: 'Hub' });
    const dataDir = path.join(tmp, 'data');
    const ensureWorkspace = uid => hostedUserEnvLib.ensureHostedUserDirs(dataDir, uid);

    // Allowlisted signup succeeds as member
    const cfgAllow = hostedAuthLib.hostedAppConfig({
      CHATTERING_HOSTED_APP: '1',
      CHATTERING_HOSTED_ALLOWED_EMAILS: 'alice@rockfrog.ai,@partner.test',
    });
    const r1 = hostedAuthLib.admitHostedUser({
      roster, config: cfgAllow, usersLib, ensureWorkspace,
      claim: {
        provider: 'google', iss: 'https://accounts.google.com', sub: 'g-1',
        email: 'alice@rockfrog.ai', emailVerified: true, name: 'Alice',
      },
    });
    assert.equal(r1.created, true);
    assert.equal(r1.user.role, 'member');
    assert.ok(fs.existsSync(r1.workspace.home));

    // Non-allowlisted email rejected with 403
    assert.throws(() => hostedAuthLib.admitHostedUser({
      roster, config: cfgAllow, usersLib, ensureWorkspace,
      claim: {
        provider: 'google', iss: 'https://accounts.google.com', sub: 'g-2',
        email: 'stranger@other.com', emailVerified: true, name: 'Stranger',
      },
    }), err => err && err.status === 403);

    // Invite-only blocks brand-new signups, while existing Alice still signs in
    const cfgInviteOnly = hostedAuthLib.hostedAppConfig({
      CHATTERING_HOSTED_APP: '1',
      CHATTERING_HOSTED_INVITE_ONLY: '1',
    });
    assert.throws(() => hostedAuthLib.admitHostedUser({
      roster, config: cfgInviteOnly, usersLib, ensureWorkspace,
      claim: {
        provider: 'github', iss: 'https://github.com', sub: 'gh-99',
        email: 'newbie@example.com', emailVerified: true, name: 'Newbie',
      },
    }), err => err && err.status === 403);

    const rExisting = hostedAuthLib.admitHostedUser({
      roster, config: cfgInviteOnly, usersLib, ensureWorkspace,
      claim: {
        provider: 'google', iss: 'https://accounts.google.com', sub: 'g-1',
        email: 'alice@rockfrog.ai', emailVerified: true, name: 'Alice',
      },
    });
    assert.equal(rExisting.created, false);
    assert.equal(rExisting.user.id, r1.user.id);
    assert.equal(rExisting.user.role, 'member');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// =============================================================================
// 2 & 3. Full Hosted Server E2E + Real Headless Chromium UI E2E
// =============================================================================

test('Hosted App E2E: Google & GitHub self-signup, strict cross-user AI isolation, RBAC, export, and Chromium UI (Light/Dark/E-Ink)', { timeout: 90000 }, async t => {
  const google = await createMockGoogleOidc();
  const github = await createMockGithubOAuth();
  t.after(() => google.close());
  t.after(() => github.close());

  const homeBase = path.join(os.homedir(), '.cache', 'chattering-test-homes');
  fs.mkdirSync(homeBase, { recursive: true });
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(homeBase, 'hosted-app-')));
  const dataDir = path.join(home, 'data');
  const mockBinDir = path.join(home, 'mock-bin');
  const codexEnvDump = path.join(home, 'codex-env-dump.json');
  const mockCodexPath = createMockCodexCli(mockBinDir, codexEnvDump);
  const hubPiAgentDir = path.join(home, '.pi', 'agent');
  fs.mkdirSync(path.join(hubPiAgentDir, 'sessions'), { recursive: true });

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  let serverLog = '';

  const child = spawn(process.execPath, ['server.js'], {
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      ...homeEnv(home),
      PORT: String(port),
      CHATTERING_HOST: '127.0.0.1',
      CHATTERING_TLS_PORT: '0',
      CHATTERING_PREVIEW_PORT: '0',
      CHATTERING_PREVIEW_TLS_PORT: '0',
      CHATTERING_PUBLIC_URL: base,
      CHATTERING_LAN: '',
      CHATTERING_TOKEN: 'hub-owner-test-token',
      CHATTERING_NO_WATCH: '1',
      CHATTERING_NO_SYNC: '1',
      CHATTERING_NO_LEDGER: '1',
      CHATTERING_DISABLE_DELEGATION_CALLBACKS: '1',
      CHATTERING_DATA_DIR: dataDir,
      CHATTERING_CACHE_DIR: path.join(home, 'cache'),
      CHATTERING_CHECKPOINT_DIR: path.join(home, 'checkpoints'),
      CHATTERING_DELEGATION_ROOT: path.join(home, 'delegations'),
      PI_CODING_AGENT_DIR: hubPiAgentDir,
      PI_AGENT_DIR: hubPiAgentDir,
      // Hosted App mode & OAuth test upstreams (zero hardcoded production secrets)
      CHATTERING_HOSTED_APP: '1',
      CHATTERING_GOOGLE_CLIENT_ID: google.clientId,
      CHATTERING_GOOGLE_CLIENT_SECRET: google.clientSecret,
      CHATTERING_GOOGLE_ISSUER: google.issuer,
      CHATTERING_GITHUB_CLIENT_ID: github.clientId,
      CHATTERING_GITHUB_CLIENT_SECRET: github.clientSecret,
      CHATTERING_GITHUB_AUTHORIZE_URL: github.baseUrl + '/login/oauth/authorize',
      CHATTERING_GITHUB_TOKEN_URL: github.baseUrl + '/login/oauth/access_token',
      CHATTERING_GITHUB_API_BASE: github.baseUrl + '/api',
      CHATTERING_CODEX: mockCodexPath,
      // Deliberate Hub-level dummy secrets to prove they NEVER leak into hosted user runs
      OPENAI_API_KEY: 'sk-hub-secret-must-not-leak',
      ANTHROPIC_API_KEY: 'sk-ant-hub-secret-must-not-leak',
    },
  });
  child.stdout.on('data', b => { serverLog += b; });
  child.stderr.on('data', b => { serverLog += b; });
  t.after(() => stopAndRemove(child, home));

  // Wait for /health
  let healthy = false;
  for (let i = 0; i < 150; i++) {
    try {
      const r = await fetch(base + '/health');
      if (r.ok) { healthy = true; break; }
    } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  assert.ok(healthy, 'Hosted server failed to start:\n' + serverLog.slice(-2000));

  const apiCall = async (cookie, method, urlPath, body) => {
    const headers = { Origin: base };
    if (cookie) headers.Cookie = cookie;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(base + urlPath, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: 'manual',
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch {}
    return { status: res.status, headers: res.headers, text, data };
  };

  // Helper to complete a server-side OAuth redirect walk
  const oauthWalk = async startPath => {
    const r1 = await fetch(base + startPath, { redirect: 'manual' });
    assert.equal(r1.status, 302, `${startPath} should redirect to IdP: ${await r1.text()}`);
    const idpUrl = r1.headers.get('location');
    const r2 = await fetch(idpUrl, { redirect: 'manual' });
    assert.equal(r2.status, 302, `IdP should redirect back to callback`);
    const cbUrl = r2.headers.get('location');
    const r3 = await fetch(cbUrl, { redirect: 'manual' });
    return { res: r3, cbUrl };
  };

  // ---------------------------------------------------------------------------
  // A. Public /login page & unauthenticated redirect
  // ---------------------------------------------------------------------------
  const rootUnauth = await fetch(base + '/', { redirect: 'manual' });
  assert.equal(rootUnauth.status, 302, 'unauthenticated GET / redirects to /login');
  assert.match(rootUnauth.headers.get('location') || '', /^\/login/);

  const loginRes = await fetch(base + '/login');
  assert.equal(loginRes.status, 200);
  const loginHtml = await loginRes.text();
  assert.match(loginHtml, /Continue with Google/);
  assert.match(loginHtml, /Continue with GitHub/);
  assert.match(loginHtml, /href="\/auth\/google/);
  assert.match(loginHtml, /href="\/auth\/github/);

  // ---------------------------------------------------------------------------
  // B. User A signs up with Google OIDC -> member, isolated dirs, replay blocked
  // ---------------------------------------------------------------------------
  const { res: gDone, cbUrl: gCbUrl } = await oauthWalk('/auth/google?next=/');
  assert.equal(gDone.status, 302, 'Google callback should sign in and redirect');
  const cookieA = (gDone.headers.get('set-cookie') || '').split(';')[0];
  assert.match(cookieA, /^chattering_[0-9a-f]{8}=/, 'sets installation-scoped cookie');

  // Replaying the exact same Google callback state MUST be rejected
  const gReplay = await fetch(gCbUrl, { redirect: 'manual' });
  assert.ok(gReplay.status === 400 || gReplay.status === 403, `replayed OAuth callback state must be refused, got ${gReplay.status}`);

  // Unverified Google email MUST be rejected
  google.user = { sub: 'google-unverified', email: 'fake@example.com', email_verified: false, name: 'Fake' };
  const { res: gUnver } = await oauthWalk('/auth/google');
  assert.equal(gUnver.status, 403, 'unverified Google email must be rejected');
  google.user = { sub: 'google-sub-alice', email: 'alice@example.com', email_verified: true, name: 'Alice Chen' };

  // Re-signing in as Alice returns the exact same user (no duplicates)
  const { res: gAgain } = await oauthWalk('/auth/google');
  assert.equal(gAgain.status, 302);

  const settingsA = await apiCall(cookieA, 'GET', '/api/settings');
  assert.equal(settingsA.status, 200);
  assert.equal(settingsA.data.hostedApp, true);
  assert.equal(settingsA.data.me.role, 'member', 'Google self-signup MUST be member, never owner');
  assert.equal(settingsA.data.canEditSettings, false);
  const userAId = settingsA.data.me.id;
  const pathsA = hostedUserEnvLib.hostedUserPaths(dataDir, userAId);
  assert.equal(settingsA.data.hostedWorkspace, pathsA.workspace);
  assert.ok(fs.existsSync(pathsA.home), 'User A isolated home created');
  assert.ok(fs.existsSync(path.join(pathsA.workspace, 'README.md')), 'User A starter workspace created');

  // ---------------------------------------------------------------------------
  // C. User B signs up with GitHub OAuth2 -> member, isolated dirs
  // ---------------------------------------------------------------------------
  const { res: ghDone } = await oauthWalk('/auth/github?next=/');
  assert.equal(ghDone.status, 302, 'GitHub callback should sign in and redirect');
  const cookieB = (ghDone.headers.get('set-cookie') || '').split(';')[0];
  assert.match(cookieB, /^chattering_[0-9a-f]{8}=/);

  // Unverified GitHub email MUST be rejected
  github.user = { id: 99999, login: 'unver', name: 'Unver', email: null };
  github.emails = [{ email: 'unver@example.com', primary: true, verified: false }];
  const { res: ghUnver } = await oauthWalk('/auth/github');
  assert.equal(ghUnver.status, 403, 'unverified GitHub email must be rejected');

  const settingsB = await apiCall(cookieB, 'GET', '/api/settings');
  assert.equal(settingsB.status, 200);
  assert.equal(settingsB.data.me.role, 'member', 'GitHub self-signup MUST be member, never owner');
  const userBId = settingsB.data.me.id;
  assert.notEqual(userAId, userBId);
  const pathsB = hostedUserEnvLib.hostedUserPaths(dataDir, userBId);
  assert.ok(fs.existsSync(pathsB.home), 'User B isolated home created');
  assert.ok(fs.existsSync(pathsB.workspace), 'User B isolated workspace created');

  // ---------------------------------------------------------------------------
  // D. Strict cross-user AI subscription isolation (API keys & native CLI OAuth)
  // ---------------------------------------------------------------------------
  const secretOpenAI = 'sk-proj-alice-secret-key-1234567890';
  const secretAnthropic = 'sk-ant-api03-alice-secret-9876543210';

  const saveOai = await apiCall(cookieA, 'POST', '/api/hosted/ai-accounts/api-key', {
    provider: 'openai',
    apiKey: secretOpenAI,
  });
  assert.equal(saveOai.status, 200, saveOai.text);
  assert.equal(saveOai.data.ok, true);
  assert.ok(!saveOai.text.includes(secretOpenAI), 'API response MUST NEVER echo plaintext API key');

  const saveAnt = await apiCall(cookieA, 'POST', '/api/hosted/ai-accounts/api-key', {
    provider: 'anthropic',
    apiKey: secretAnthropic,
  });
  assert.equal(saveAnt.status, 200, saveAnt.text);
  assert.ok(!saveAnt.text.includes(secretAnthropic), 'API response MUST NEVER echo plaintext Anthropic key');

  // Verify User A's isolated auth.json (0600) and Hub's own auth.json untouched
  const authFileA = path.join(pathsA.piAgentDir, 'auth.json');
  assert.ok(fs.existsSync(authFileA), 'User A auth.json written inside isolated home');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(authFileA).mode & 0o777, 0o600, 'auth.json MUST be mode 0600');
  }
  const hubAuthPath = path.join(hubPiAgentDir, 'auth.json');
  const hubAuthContent = fs.existsSync(hubAuthPath) ? fs.readFileSync(hubAuthPath, 'utf8') : '';
  assert.ok(!hubAuthContent.includes(secretOpenAI) && !hubAuthContent.includes(secretAnthropic), 'Hub owner auth.json MUST NEVER receive hosted user credentials');

  // User A sees OpenAI + Anthropic configured with masked hints ONLY
  const cardOf = (statusData, id) => (statusData.providers || []).find(p => p.id === id);
  const statusA = await apiCall(cookieA, 'GET', '/api/hosted/ai-accounts');
  assert.equal(statusA.status, 200);
  assert.equal(cardOf(statusA.data, 'openai').configured, true);
  assert.equal(cardOf(statusA.data, 'anthropic').configured, true);
  assert.equal(cardOf(statusA.data, 'agy').configured, false);
  assert.equal(cardOf(statusA.data, 'muse').configured, false);
  assert.match(cardOf(statusA.data, 'openai').hint, /7890$/);
  assert.ok(!statusA.text.includes(secretOpenAI), 'status response MUST NEVER contain plaintext key');
  assert.ok(!statusA.text.includes(secretAnthropic), 'status response MUST NEVER contain plaintext key');

  // User B sees configured: false for EVERY provider (including Hub's env keys!)
  const statusB = await apiCall(cookieB, 'GET', '/api/hosted/ai-accounts');
  assert.equal(statusB.status, 200);
  for (const p of ['openai', 'anthropic', 'agy', 'muse']) {
    assert.equal(cardOf(statusB.data, p).configured, false, `User B must NOT see ${p} configured`);
  }
  assert.equal(statusB.data.apiKeys.openrouter.configured, false);

  // User B deleting openai does NOT touch User A's credential
  const delB = await apiCall(cookieB, 'DELETE', '/api/hosted/ai-accounts/openai');
  assert.equal(delB.status, 200);
  const statusAAfterDelB = await apiCall(cookieA, 'GET', '/api/hosted/ai-accounts');
  assert.equal(cardOf(statusAAfterDelB.data, 'openai').configured, true, 'User B delete MUST NOT affect User A');

  // User A launches native Codex subscription OAuth inside User A's isolated hostedUserEnv
  const oauthStart = await apiCall(cookieA, 'POST', '/api/hosted/ai-accounts/oauth/start', { provider: 'openai' });
  assert.equal(oauthStart.status, 200, oauthStart.text);
  const flowId = oauthStart.data.flow.id;
  assert.ok(flowId, 'OAuth flow ID returned');

  // User B attempting to read or cancel User A's OAuth flow gets 404!
  const crossFlowRead = await apiCall(cookieB, 'GET', '/api/hosted/ai-accounts/oauth/status?id=' + encodeURIComponent(flowId));
  assert.equal(crossFlowRead.status, 404, 'User B MUST NOT read User A OAuth flow');
  const crossFlowCancel = await apiCall(cookieB, 'POST', '/api/hosted/ai-accounts/oauth/cancel', { id: flowId });
  assert.equal(crossFlowCancel.status, 404, 'User B MUST NOT cancel User A OAuth flow');

  // Poll until User A's mocked Codex OAuth finishes & surfaces URL + device code
  let finalFlow = null;
  let sawUrl = false;
  let sawCode = false;
  for (let i = 0; i < 60; i++) {
    const poll = await apiCall(cookieA, 'GET', '/api/hosted/ai-accounts/oauth/status?id=' + encodeURIComponent(flowId));
    assert.equal(poll.status, 200);
    if (poll.data.flow.url) sawUrl = true;
    if (poll.data.flow.userCode === 'ABCD-EFGH') sawCode = true;
    if (['done', 'error', 'cancelled'].includes(poll.data.flow.status)) {
      finalFlow = poll.data.flow;
      break;
    }
    await new Promise(r => setTimeout(r, 80));
  }
  assert.ok(finalFlow && finalFlow.status === 'done', 'Codex OAuth flow finished: ' + JSON.stringify(finalFlow));
  assert.ok(sawUrl, 'OAuth flow surfaced login URL');
  assert.ok(sawCode, 'OAuth flow surfaced device code');

  // Inspect the exact env the mocked Codex process received
  const dump = JSON.parse(fs.readFileSync(codexEnvDump, 'utf8'));
  assert.equal(dump.HOME, pathsA.home, 'OAuth child HOME isolated to User A');
  assert.equal(dump.CODEX_HOME, pathsA.codexHome, 'OAuth child CODEX_HOME isolated to User A');
  assert.equal(dump.PI_CODING_AGENT_DIR, pathsA.piAgentDir, 'OAuth child PI_CODING_AGENT_DIR isolated to User A');
  assert.equal(dump.CLAUDE_CONFIG_DIR, pathsA.claudeConfigDir, 'OAuth child CLAUDE_CONFIG_DIR isolated to User A');
  assert.equal(dump.XDG_DATA_HOME, pathsA.xdgData, 'OAuth child XDG_DATA_HOME isolated to User A');
  assert.equal(dump.OPENAI_API_KEY, null, 'Hub OPENAI_API_KEY scrubbed from OAuth child');
  assert.equal(dump.ANTHROPIC_API_KEY, null, 'Hub ANTHROPIC_API_KEY scrubbed from OAuth child');
  assert.equal(dump.CHATTERING_TOKEN, null, 'Hub CHATTERING_TOKEN scrubbed from OAuth child');
  assert.equal(dump.CHATTERING_GOOGLE_CLIENT_SECRET, null, 'Hub OAuth secret scrubbed from OAuth child');

  // User A sees Codex subscription + API key connected ('both'); User B still sees false!
  const statusAAfterCodex = await apiCall(cookieA, 'GET', '/api/hosted/ai-accounts');
  assert.equal(cardOf(statusAAfterCodex.data, 'openai').configured, true);
  assert.equal(cardOf(statusAAfterCodex.data, 'openai').method, 'both');
  const statusBAfterCodex = await apiCall(cookieB, 'GET', '/api/hosted/ai-accounts');
  assert.equal(cardOf(statusBAfterCodex.data, 'openai').configured, false);

  // User A deletes OpenAI credentials cleanly
  const delA = await apiCall(cookieA, 'DELETE', '/api/hosted/ai-accounts/openai');
  assert.equal(delA.status, 200);
  assert.equal(cardOf(delA.data.status, 'openai').configured, false);

  // ---------------------------------------------------------------------------
  // E. Owner-only RBAC (403) + Multi-Tenant Privacy + Zero-Lock-In Export
  // ---------------------------------------------------------------------------
  for (const [cookie, label] of [[cookieA, 'User A'], [cookieB, 'User B']]) {
    for (const [m, p, b] of [
      ['PUT', '/api/settings', { theme: 'dark' }],
      ['GET', '/api/ai', undefined],
      ['POST', '/api/invites', { role: 'member' }],
      ['GET', '/api/accounts', undefined],
      ['GET', '/api/harnesses/catalog', undefined],
    ]) {
      const r = await apiCall(cookie, m, p, b);
      assert.equal(r.status, 403, `${label} must get 403 on owner route ${m} ${p}, got ${r.status}`);
    }
  }

  // Multi-tenant user list privacy: Alice only sees Alice; Bob only sees Bob
  const usersA = await apiCall(cookieA, 'GET', '/api/users');
  assert.equal(usersA.status, 200);
  assert.equal(usersA.data.users.length, 1);
  assert.equal(usersA.data.users[0].id, userAId);
  const usersB = await apiCall(cookieB, 'GET', '/api/users');
  assert.equal(usersB.status, 200);
  assert.equal(usersB.data.users.length, 1);
  assert.equal(usersB.data.users[0].id, userBId);

  // User A creates a v2 conversation (defaults to User A's isolated workspace!) & writes a workspace file
  const secretFileA = path.join(pathsA.workspace, 'alice-plan.md');
  fs.writeFileSync(secretFileA, '# Alice Private Roadmap\n');
  const convARes = await apiCall(cookieA, 'POST', '/api/v2/conversations', { title: 'Alice Cloud Chat' });
  assert.equal(convARes.status, 201, convARes.text);
  const convA = convARes.data.conversation;
  assert.equal(convA.cwd, pathsA.workspace, 'Hosted v2 conversation defaults to user isolated workspace');

  // User B CANNOT list or read User A's conversation or workspace file!
  const convsB = await apiCall(cookieB, 'GET', '/api/v2/conversations');
  assert.equal(convsB.status, 200);
  assert.equal((convsB.data.conversations || []).some(c => c.id === convA.id), false, 'User B must not see User A conversation in list');
  const crossConvB = await apiCall(cookieB, 'GET', '/api/v2/conversations/' + encodeURIComponent(convA.id));
  assert.equal(crossConvB.status, 403, 'User B must get 403 opening User A conversation');
  // User A CAN read their own workspace file via v2 Hands worker (proves local:<uid> worker runs cleanly)
  const ownFileA = await apiCall(cookieA, 'GET', `/api/v2/files/read?cwd=${encodeURIComponent(pathsA.workspace)}&path=alice-plan.md`);
  assert.equal(ownFileA.status, 200, 'User A can read own workspace file: ' + ownFileA.text);
  assert.match(ownFileA.data.file.content || '', /Alice Private Roadmap/);

  // User B CANNOT read User A's workspace file via v2 or v1 file routes!
  const crossFileB = await apiCall(cookieB, 'GET', `/api/v2/files/read?cwd=${encodeURIComponent(pathsA.workspace)}&path=alice-plan.md`);
  assert.equal(crossFileB.status, 403, 'User B must get 403 reading User A workspace file via v2');
  const crossFileV1B = await apiCall(cookieB, 'GET', `/api/file/read?path=${encodeURIComponent(secretFileA)}`);
  assert.equal(crossFileV1B.status, 403, 'User B must get 403 reading User A workspace file via v1');

  // Zero-lock-in export: User A gets ONLY User A's workspace & conversation, zero credentials
  const exportA = await apiCall(cookieA, 'GET', '/api/hosted/export');
  assert.equal(exportA.status, 200);
  assert.equal(exportA.data.credentialsIncluded, false);
  assert.equal(exportA.data.user.id, userAId);
  assert.ok(exportA.data.workspace.files.some(f => f.path === 'alice-plan.md'), 'export includes Alice file');
  assert.ok(exportA.data.conversations.some(c => c.conversation && c.conversation.id === convA.id), 'export includes Alice conversation');
  assert.ok(!exportA.text.includes(secretAnthropic), 'export MUST NEVER contain saved API keys');

  // User B's export does NOT contain Alice's file or conversation
  const exportB = await apiCall(cookieB, 'GET', '/api/hosted/export');
  assert.equal(exportB.status, 200);
  assert.equal(exportB.data.workspace.files.some(f => f.path === 'alice-plan.md'), false);
  assert.equal(exportB.data.conversations.some(c => c.conversation && c.conversation.id === convA.id), false);

  // ---------------------------------------------------------------------------
  // F. Real Headless Chromium UI E2E (Light, Dark, Binary E-Ink, zero errors)
  // ---------------------------------------------------------------------------
  if (!chromiumAvailable()) return;

  // Fresh Google user for the browser E2E so they land on the brand-new Hosted home view!
  google.user = { sub: 'google-sub-browser', email: 'claire@example.com', email_verified: true, name: 'Claire Park' };

  const cdp = await launchChromiumCdp(t, base + '/');
  const consoleErrors = [];
  const pageErrors = [];
  const failedApi = [];
  const reqUrls = new Map();
  // /_chattering/here is an intentional optional local Anywhere link-proxy probe (same as startup-ui-e2e.test.js).
  const isExpectedOptionalProbe = url => /\/_chattering\/(here|update)(\?|$)/.test(String(url || ''));

  cdp.onEvent(m => {
    if (m.method === 'Runtime.exceptionThrown') {
      pageErrors.push(m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text || 'exception');
    }
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      consoleErrors.push((m.params.args || []).map(a => a.value || a.description || '').join(' '));
    }
    if (m.method === 'Log.entryAdded' && m.params.entry && m.params.entry.level === 'error') {
      if (!isExpectedOptionalProbe(m.params.entry.url)) {
        consoleErrors.push(`${m.params.entry.text || 'log error'}${m.params.entry.url ? ' (' + m.params.entry.url + ')' : ''}`);
      }
    }
    if (m.method === 'Network.requestWillBeSent') {
      reqUrls.set(m.params.requestId, m.params.request.url);
    }
    if (m.method === 'Network.responseReceived') {
      const url = m.params.response.url || reqUrls.get(m.params.requestId) || '';
      const status = m.params.response.status;
      if (status >= 400 && !isExpectedOptionalProbe(url)) {
        failedApi.push({ url, status });
      }
    }
  });

  // 1. Verify /login page rendered cleanly with Google + GitHub buttons across Light, Dark, and Binary E-Ink
  await cdp.until(`document.querySelector('[data-hosted-auth="google"]') && document.querySelector('[data-hosted-auth="github"]')`, 'Hosted /login shows Google and GitHub buttons');
  const loginCheck = await cdp.evaluate(`(() => ({
    pathname: location.pathname,
    googleText: document.querySelector('[data-hosted-auth="google"]').textContent.trim(),
    githubText: document.querySelector('[data-hosted-auth="github"]').textContent.trim(),
  }))()`);
  assert.equal(loginCheck.pathname, '/login');
  assert.match(loginCheck.googleText, /Continue with Google/);
  assert.match(loginCheck.githubText, /Continue with GitHub/);

  for (const [mode, setup] of [
    ['light', () => cdp.command('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] })],
    ['dark', () => cdp.command('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] })],
    ['eink', () => cdp.evaluate(`document.documentElement.dataset.theme = 'eink'; document.documentElement.dataset.themeMode = 'binary';`)],
  ]) {
    await setup();
    const lp = await cdp.evaluate(`(() => {
      const main = document.querySelector('main[data-hosted-login="1"]');
      const g = document.querySelector('[data-hosted-auth="google"]');
      const gh = document.querySelector('[data-hosted-auth="github"]');
      return {
        mainBorder: getComputedStyle(main).borderTopWidth,
        gBg: getComputedStyle(g).backgroundColor,
        gColor: getComputedStyle(g).color,
        ghW: Math.round(gh.getBoundingClientRect().width),
      };
    })()`);
    assert.ok(lp.ghW >= 200, `/login GitHub button visible in ${mode}`);
    assert.notEqual(lp.gBg, lp.gColor, `/login Google button readable contrast in ${mode}`);
    if (mode === 'eink') assert.equal(lp.mainBorder, '2px', '/login Binary E-Ink uses crisp 2px border');
  }
  await cdp.command('Emulation.setEmulatedMedia', { features: [] });
  await cdp.evaluate(`delete document.documentElement.dataset.theme; delete document.documentElement.dataset.themeMode;`);

  // 2. Click "Continue with Google" in real Chromium -> follow OIDC flow -> land inside Chattering!
  await cdp.evaluate(`document.querySelector('[data-hosted-auth="google"]').click()`);
  await cdp.until(`location.pathname === '/' && document.querySelector('[data-hosted-hub="1"]')`, 'signed in via Google OIDC and rendered Hosted Subscriptions & Devices panel');

  // 3. Verify all 4 AI subscription cards + QR SVG + laptop + company hub + export controls render
  await cdp.until(`document.querySelector('[data-hosted-provider="openai"]') && document.querySelector('[data-hosted-provider="anthropic"]') && document.querySelector('[data-hosted-provider="agy"]') && document.querySelector('[data-hosted-provider="muse"]') && document.querySelector('.hh-qr-box svg') && document.querySelector('[data-hh-connect-laptop]') && document.querySelector('[data-hh-add-hub]') && document.querySelector('[data-hh-export]')`, 'all 4 AI cards, live mobile QR SVG, and zero-lock-in controls rendered');

  // 4. Save an OpenAI API key right in the browser UI -> confirms live "Connected ✓" badge!
  await cdp.evaluate(`document.querySelector('[data-hh-key-toggle="openai"]').click()`);
  await cdp.until(`document.querySelector('[data-hh-key-input="openai"]')`, 'inline OpenAI API key input opened');
  await cdp.evaluate(`(() => {
    const inp = document.querySelector('[data-hh-key-input="openai"]');
    inp.value = 'sk-browser-claire-key-4444';
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('[data-hh-key-save="openai"]').click();
  })()`);
  await cdp.until(`document.querySelector('[data-hosted-provider="openai"] [data-hh-connected="1"]')`, 'OpenAI card transitioned live to Connected ✓');
  const cardText = await cdp.evaluate(`document.querySelector('[data-hosted-provider="openai"]').textContent`);
  assert.match(cardText, /Connected ✓/);
  assert.match(cardText, /4444/);
  assert.ok(!cardText.includes('sk-browser-claire-key-4444'), 'plaintext key never shown in DOM');

  // 5. Verify Light, Dark, and Binary E-Ink theme rendering (contrast, QR quiet-zone, E-Ink borders)
  for (const [themeId, expectedMode] of [['rockfrog-light', 'color'], ['rockfrog-dark', 'color'], ['eink', 'binary']]) {
    await cdp.evaluate(`selectTheme(${JSON.stringify(themeId)})`);
    await cdp.until(`document.documentElement.dataset.theme === ${JSON.stringify(themeId)}`, `switched to ${themeId}`);
    const probe = await cdp.evaluate(`(() => {
      const card = document.querySelector('[data-hosted-provider="openai"]');
      const btn = document.querySelector('.hh-btn.primary');
      const qr = document.querySelector('.hh-qr-box');
      const csCard = getComputedStyle(card);
      const csBtn = getComputedStyle(btn);
      const csQr = getComputedStyle(qr);
      const rect = card.getBoundingClientRect();
      return {
        mode: document.documentElement.dataset.themeMode || '',
        w: Math.round(rect.width),
        h: Math.round(rect.height),
        cardBorder: csCard.borderTopWidth,
        btnBg: csBtn.backgroundColor,
        btnColor: csBtn.color,
        qrBg: csQr.backgroundColor,
      };
    })()`);
    assert.equal(probe.mode, expectedMode, `theme ${themeId} mode`);
    assert.ok(probe.w >= 200 && probe.h >= 80, `card visible in ${themeId}: ${JSON.stringify(probe)}`);
    assert.notEqual(probe.btnBg, probe.btnColor, `primary button readable contrast in ${themeId}`);
    assert.equal(probe.qrBg, 'rgb(255, 255, 255)', `QR box keeps pure white quiet-zone in ${themeId}`);
    if (themeId === 'eink') {
      assert.ok(parseFloat(probe.cardBorder) >= 1.5, `Binary E-Ink uses crisp border, got ${probe.cardBorder}`);
    }
  }
  await cdp.evaluate(`selectTheme('rockfrog-light')`);

  // 6. Click "Connect my laptop" -> navigates to Settings → compute nodes
  await cdp.evaluate(`document.querySelector('[data-hh-connect-laptop]').click()`);
  await cdp.until(`settingsOpen && settingsPane === 'compute'`, 'Connect my laptop navigated to Settings → compute nodes');

  // 7. Switch to Settings → AI accounts -> mounts Hosted panel with ZERO owner-readonly banner
  await cdp.evaluate(`showSettingsPane('ai')`);
  await cdp.until(`document.querySelector('#hostedHubSettingsHost [data-hosted-hub="1"]')`, 'Settings → AI accounts mounted HostedHubUI');
  const hasReadonly = await cdp.evaluate(`Boolean(document.querySelector('.settings-pane .set-readonly'))`);
  assert.equal(hasReadonly, false, 'Settings → AI accounts in Hosted App mode must NOT show owner-readonly banner');

  // 8. Assert zero console errors, zero uncaught page exceptions, zero failed HTTP calls!
  assert.deepEqual(failedApi, [], 'zero failed HTTP responses');
  assert.deepEqual(pageErrors, [], 'zero uncaught browser exceptions');
  assert.deepEqual(consoleErrors, [], 'zero browser console errors');
});
