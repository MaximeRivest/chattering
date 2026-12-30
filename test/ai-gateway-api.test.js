'use strict';
// Real server.js E2E integration tests for Mission 3:
// Company AI Gateway, Budgets, Circuit Breakers & Per-Person Tool Credentials Vault (design/125).
//
// Proves against a live isolated Chattering server:
//   - Static assets (/ai-gateway-ui.js, /ai-gateway.css) served with 200 OK
//   - Owner manages pooled company providers, masked write-only vault, live upstream probe,
//     budgets, billing policy, and circuit breakers; settings.json never stores plaintext keys
//   - RBAC: member denied all admin /api/ai-gateway/* mutations & reads (403);
//     member allowed GET /api/ai-gateway/my-standing (own standing only);
//     guest denied both /api/ai-gateway/my-standing and /api/tool-credentials (403)
//   - Ironclad Per-Person Tool Credentials isolation: Bob stores his GitHub PAT & git identity;
//     neither Alice NOR the Hub Owner/Admin can view, enumerate, overwrite, or delete Bob's
//     personal tool credentials!
//   - recordAuditEvent callback receives structured audit records for Mission 2 integration.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const gw = require('../ai-gateway.js');
const { createAiGatewayVault } = require('../ai-gateway-vault.js');
const { createAiGatewayProxy } = require('../ai-gateway-proxy.js');
const { createAiGatewayRoutes } = require('../ai-gateway-routes.js');

function listenMock(handler) {
  return new Promise(resolve => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => resolve({
      srv,
      url: `http://127.0.0.1:${srv.address().port}`,
      close: () => new Promise(r => {
        if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
        srv.close(r);
      }),
    }));
  });
}

async function reqJson(base, route, { method = 'GET', body = null, headers = {} } = {}) {
  const r = await fetch(base + route, {
    method,
    headers: {
      Origin: base,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let data = null;
  try { data = JSON.parse(text); } catch {}
  return { status: r.status, data, text };
}

async function waitHealth(base, timeoutMs = 20000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try { if ((await fetch(base + '/health')).ok) return; } catch {}
    await new Promise(r => setTimeout(r, 120));
  }
  throw new Error('server did not become healthy in time');
}

test('Real server.js E2E: Company AI Gateway RBAC, write-only vault, probe, and personal tool credentials isolation', { timeout: 60000 }, async t => {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-gw-api-e2e-')));
  const ANT_KEY = 'sk-ant-company-pooled-secret-9988';
  const BOB_GH_PAT = 'ghp_BobStrictlyPrivateToken9999';
  const BOB_GH_ROT = 'ghp_BobRotatedPrivateToken1111';

  const antMock = await listenMock((req, res) => {
    if (req.headers['x-api-key'] !== ANT_KEY) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'invalid x-api-key' } }));
    }
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: 'claude-sonnet-4-6' }, { id: 'claude-opus-4-7' }] }));
    }
    res.writeHead(404);
    res.end('{}');
  });

  const port = 19100 + Math.floor(Math.random() * 900);
  const base = `http://127.0.0.1:${port}`;
  const ownerToken = 'm3-owner-test-token';
  const ownerHdrs = { Authorization: 'Bearer ' + ownerToken };

  const cleanEnv = { ...process.env };
  for (const k of Object.keys(cleanEnv)) {
    if (k.startsWith('CHATTERING_') || k === 'PI_DELEGATION_ROOT') delete cleanEnv[k];
  }
  require('./helpers/first-run.js').answerFirstRun(tmp);

  const env = {
    ...cleanEnv,
    ...require('./helpers/home-env.js').homeEnv(tmp),
    PORT: String(port),
    CHATTERING_TOKEN: ownerToken,
    CHATTERING_HOST: '127.0.0.1',
    CHATTERING_LAN: '',
    CHATTERING_PUBLIC_URL: '',
    CHATTERING_TLS_PORT: '0',
    CHATTERING_PREVIEW_PORT: '0',
    CHATTERING_PREVIEW_TLS_PORT: '0',
    CHATTERING_NO_SYNC: '1',
    CHATTERING_NO_WATCH: '1',
    CHATTERING_DISABLE_DELEGATION_CALLBACKS: '1',
  };

  const srvProc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  srvProc.stderr.on('data', d => { stderr += d; });

  t.after(async () => {
    try { srvProc.kill('SIGTERM'); } catch {}
    await new Promise(resolve => {
      const killTimer = setTimeout(() => { try { srvProc.kill('SIGKILL'); } catch {} resolve(); }, 3000);
      srvProc.once('exit', () => { clearTimeout(killTimer); resolve(); });
    });
    await antMock.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  await waitHealth(base);

  // 1. Static UI assets served cleanly
  const uiJs = await fetch(base + '/ai-gateway-ui.js', { headers: ownerHdrs });
  assert.equal(uiJs.status, 200);
  const uiCss = await fetch(base + '/ai-gateway.css', { headers: ownerHdrs });
  assert.equal(uiCss.status, 200);

  // 2. Create real Bob (member), Alice (member), and Eve (guest) on the live server
  const tokenFromInvite = link => new URL(link).searchParams.get('token');
  const addBob = await reqJson(base, '/api/users/add', { method: 'POST', headers: ownerHdrs, body: { name: 'Bob', role: 'member', groups: ['engineering'] } });
  assert.equal(addBob.status, 200, `addBob failed: ${addBob.text} ${stderr}`);
  const bobId = addBob.data.user.id;
  const bobHdrs = { Authorization: 'Bearer ' + tokenFromInvite(addBob.data.inviteLink) };

  const addAlice = await reqJson(base, '/api/users/add', { method: 'POST', headers: ownerHdrs, body: { name: 'Alice', role: 'member', groups: ['engineering'] } });
  const aliceId = addAlice.data.user.id;
  const aliceHdrs = { Authorization: 'Bearer ' + tokenFromInvite(addAlice.data.inviteLink) };

  const addEve = await reqJson(base, '/api/users/add', { method: 'POST', headers: ownerHdrs, body: { name: 'Eve', role: 'member' } });
  const updEve = await reqJson(base, '/api/users/update', { method: 'POST', headers: ownerHdrs, body: { id: addEve.data.user.id, scope: 'guest' } });
  assert.equal(updEve.status, 200);
  assert.equal(updEve.data.user.scope, 'guest');
  const eveHdrs = { Authorization: 'Bearer ' + tokenFromInvite(addEve.data.inviteLink) };

  // 3. Owner adds pooled Anthropic provider with real key; verify write-only masking & zero secret in settings.json
  const saveProv = await reqJson(base, '/api/ai-gateway/providers', {
    method: 'POST',
    headers: ownerHdrs,
    body: {
      id: 'anthropic',
      type: 'anthropic',
      label: 'Company Anthropic',
      baseUrl: antMock.url,
      defaultModel: 'claude-sonnet-4-6',
      apiKey: ANT_KEY,
    },
  });
  assert.equal(saveProv.status, 200, saveProv.text);
  assert.equal(saveProv.data.provider.secret.configured, true);
  assert.equal(saveProv.data.provider.secret.hint, '...9988');
  assert.equal(saveProv.data.provider.secret.keyVersion, 1);
  assert.equal(saveProv.text.includes(ANT_KEY), false, 'HTTP response must NEVER echo plaintext API key');

  // Verify settings.json on disk NEVER contains the API key
  const settingsFile = path.join(require('./helpers/home-env.js').appDir(tmp, 'config'), 'settings.json');
  const rawSettings = fs.readFileSync(settingsFile, 'utf8');
  assert.equal(rawSettings.includes(ANT_KEY), false, 'settings.json must NEVER contain plaintext company API key');

  // 4. Owner runs live connectivity probe against stand-in Anthropic upstream
  const probe = await reqJson(base, '/api/ai-gateway/providers/anthropic/test', {
    method: 'POST',
    headers: ownerHdrs,
    body: {},
  });
  assert.equal(probe.status, 200, probe.text);
  assert.equal(probe.data.ok, true);
  assert.equal(probe.data.modelCount, 2);
  assert.equal(probe.text.includes(ANT_KEY), false);

  // 5. Owner sets billing policy (hybrid), multi-dimensional budgets & circuit breakers
  const setBudgets = await reqJson(base, '/api/ai-gateway/budgets', {
    method: 'PUT',
    headers: ownerHdrs,
    body: {
      billingPolicy: { defaultMode: 'hybrid', allowedProviders: ['anthropic'] },
      budgets: {
        company: { dailyUsd: 500, monthlyUsd: 5000 },
        defaultPerson: { dailyUsd: 25, monthlyUsd: 250 },
        groups: { engineering: { dailyUsd: 200, monthlyUsd: 2000 } },
      },
      circuitBreakers: { enabled: true, softWarnPct: 80, maxRunUsd: 12, maxRunRequests: 80 },
    },
  });
  assert.equal(setBudgets.status, 200, setBudgets.text);
  assert.equal(setBudgets.data.budgets.company.dailyUsd, 500);
  assert.equal(setBudgets.data.billingPolicy.defaultMode, 'hybrid');

  // 6. RBAC: Member (Bob) DENIED all admin gateway endpoints; ALLOWED GET /api/ai-gateway/my-standing
  for (const [m, route, body] of [
    ['GET', '/api/ai-gateway', null],
    ['GET', '/api/ai-gateway/providers', null],
    ['POST', '/api/ai-gateway/providers', { id: 'evil', type: 'openai', baseUrl: 'http://127.0.0.1:9' }],
    ['PUT', '/api/ai-gateway/budgets', { budgets: {} }],
    ['GET', '/api/ai-gateway/spend', null],
    ['GET', '/api/ai-gateway/circuit-breakers', null],
    ['POST', '/api/ai-gateway/grants/revoke', { grantId: 'g_123' }],
  ]) {
    const r = await reqJson(base, route, { method: m, headers: bobHdrs, body });
    assert.equal(r.status, 403, `member must get 403 on ${m} ${route}, got ${r.status}`);
  }

  const bobStanding = await reqJson(base, '/api/ai-gateway/my-standing', { headers: bobHdrs });
  assert.equal(bobStanding.status, 200, bobStanding.text);
  assert.equal(bobStanding.data.user.id, bobId);
  assert.equal(bobStanding.data.billingPolicy.mode, 'hybrid');
  assert.equal(bobStanding.data.allowedProviders.length, 1);
  assert.equal(bobStanding.data.allowedProviders[0].id, 'anthropic');
  assert.equal(bobStanding.text.includes(ANT_KEY), false);

  // Guest (Eve) DENIED my-standing AND tool-credentials AND admin gateway
  assert.equal((await reqJson(base, '/api/ai-gateway/my-standing', { headers: eveHdrs })).status, 403);
  assert.equal((await reqJson(base, '/api/tool-credentials', { headers: eveHdrs })).status, 403);
  assert.equal((await reqJson(base, '/api/ai-gateway', { headers: eveHdrs })).status, 403);

  // 7. Per-Person Tool Credentials Privacy Guarantee:
  // Bob saves his personal GitHub PAT + Git identity
  const bobSavePat = await reqJson(base, '/api/tool-credentials', {
    method: 'POST',
    headers: bobHdrs,
    body: { kind: 'github', label: 'Bob Work GitHub', secret: BOB_GH_PAT, meta: { host: 'github.com' } },
  });
  assert.equal(bobSavePat.status, 200, bobSavePat.text);
  assert.equal(bobSavePat.data.credential.hint, '...9999');
  assert.equal(bobSavePat.data.credential.keyVersion, 1);
  assert.equal(bobSavePat.text.includes(BOB_GH_PAT), false, 'HTTP response must NEVER leak Bob PAT');
  const bobCredId = bobSavePat.data.credential.id;

  const bobSaveGit = await reqJson(base, '/api/tool-credentials', {
    method: 'POST',
    headers: bobHdrs,
    body: { kind: 'git-identity', meta: { name: 'Bob Engineer', email: 'bob@startup.dev' } },
  });
  assert.equal(bobSaveGit.status, 200, bobSaveGit.text);

  // Alice sees ZERO of Bob's credentials and gets 403 if probing ?userId=bobId
  const aliceList = await reqJson(base, '/api/tool-credentials', { headers: aliceHdrs });
  assert.equal(aliceList.status, 200);
  assert.deepEqual(aliceList.data.credentials, []);
  const aliceProbeBob = await reqJson(base, `/api/tool-credentials?userId=${encodeURIComponent(bobId)}`, { headers: aliceHdrs });
  assert.equal(aliceProbeBob.status, 403);
  assert.equal(aliceProbeBob.data.code, 'PERSONAL_CREDENTIALS_PRIVATE');

  // IRONCLAD: Hub OWNER/ADMIN ALSO CANNOT read, list, overwrite, or delete Bob's personal GitHub token!
  const ownerOwnList = await reqJson(base, '/api/tool-credentials', { headers: ownerHdrs });
  assert.equal(ownerOwnList.status, 200);
  assert.deepEqual(ownerOwnList.data.credentials, [], 'owner list returns ONLY owner own creds, never Bob creds');
  assert.equal(ownerOwnList.text.includes('Bob'), false);
  assert.equal(ownerOwnList.text.includes(BOB_GH_PAT), false);

  const ownerProbeBob = await reqJson(base, `/api/tool-credentials?userId=${encodeURIComponent(bobId)}`, { headers: ownerHdrs });
  assert.equal(ownerProbeBob.status, 403, 'even Hub owner/admin gets 403 probing Bob personal credentials');
  assert.equal(ownerProbeBob.data.code, 'PERSONAL_CREDENTIALS_PRIVATE');

  const ownerWriteBob = await reqJson(base, '/api/tool-credentials', {
    method: 'POST',
    headers: ownerHdrs,
    body: { userId: bobId, kind: 'github', secret: 'ghp_InjectedByAdmin1234' },
  });
  assert.equal(ownerWriteBob.status, 403);
  assert.equal(ownerWriteBob.data.code, 'PERSONAL_CREDENTIALS_PRIVATE');

  const ownerDelBob = await reqJson(base, `/api/tool-credentials/${encodeURIComponent(bobCredId)}`, {
    method: 'DELETE',
    headers: ownerHdrs,
  });
  assert.equal(ownerDelBob.status, 200);
  assert.equal(ownerDelBob.data.removed, false, 'owner deleting by credId affects ONLY owner namespace, not Bob');

  // Bob's credential is still intact; Bob rotates it and then deletes it himself
  const bobRotate = await reqJson(base, `/api/tool-credentials/${encodeURIComponent(bobCredId)}`, {
    method: 'PUT',
    headers: bobHdrs,
    body: { kind: 'github', label: 'Bob Work GitHub', secret: BOB_GH_ROT, meta: { host: 'github.com' } },
  });
  assert.equal(bobRotate.status, 200);
  assert.equal(bobRotate.data.credential.keyVersion, 2);
  assert.equal(bobRotate.data.credential.hint, '...1111');
  assert.equal(bobRotate.text.includes(BOB_GH_ROT), false);

  const bobDel = await reqJson(base, `/api/tool-credentials/${encodeURIComponent(bobCredId)}`, {
    method: 'DELETE',
    headers: bobHdrs,
  });
  assert.equal(bobDel.status, 200);
  assert.equal(bobDel.data.removed, true);
});

test('Audit hook captures provider writes, budget updates, and grant revocations cleanly for Mission 2', async t => {
  const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-gw-audit-')));
  let config = gw.normalizeAiGatewayConfig({});
  const auditEvents = [];
  const vault = createAiGatewayVault({ dataDir: tmp });
  const proxy = createAiGatewayProxy({
    dataDir: tmp,
    vault,
    getConfig: () => config,
    recordAuditEvent: ev => auditEvents.push(ev),
  });
  const routes = createAiGatewayRoutes({
    vault,
    proxy,
    getConfig: () => config,
    saveConfig: next => { config = next; },
    recordAuditEvent: ev => auditEvents.push(ev),
  });

  t.after(async () => {
    await proxy.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const owner = { tier: 'owner', user: { id: 'u_owner', name: 'Owner', role: 'owner', scope: 'household' } };
  const invoke = (method, urlPath, body = null) => new Promise(resolve => {
    const req = new (require('node:stream').Readable)({
      read() {
        this.push(body ? JSON.stringify(body) : null);
        this.push(null);
      },
    });
    req.method = method;
    req.headers = { 'content-type': 'application/json' };
    let status = 200;
    let out = '';
    const res = {
      writableEnded: false,
      writeHead(sc) { status = sc; },
      end(chunk) { if (chunk) out += String(chunk); this.writableEnded = true; resolve({ status, data: JSON.parse(out || '{}') }); },
    };
    routes.handleRequest(req, res, new URL('http://127.0.0.1' + urlPath), owner);
  });

  const p1 = await invoke('POST', '/api/ai-gateway/providers', {
    id: 'openai',
    type: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-audit-test-secret-1234',
  });
  assert.equal(p1.status, 200);

  const b1 = await invoke('PUT', '/api/ai-gateway/budgets', {
    budgets: { company: { dailyUsd: 100 } },
  });
  assert.equal(b1.status, 200);

  const g = proxy.issueGrant({ userId: 'u_bob', runId: 'r_audit', harness: 'pi' });
  const rev = await invoke('POST', '/api/ai-gateway/grants/revoke', { grantId: g.grant.grantId });
  assert.equal(rev.status, 200);

  const actions = auditEvents.map(e => e.action);
  assert.ok(actions.includes('ai_gateway.provider_saved'));
  assert.ok(actions.includes('ai_gateway.budgets_updated'));
  assert.ok(actions.includes('ai_gateway.grant_revoked_admin'));
  assert.equal(JSON.stringify(auditEvents).includes('sk-audit-test-secret-1234'), false, 'audit events must NEVER contain plaintext secrets');
});
