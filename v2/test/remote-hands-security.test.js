'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const wsserver = require('../../wsserver.js');
const { MSG_TYPES, WS_CLOSE, encodeFrame, decodeFrame } = require('../protocol/hands-transport.js');
const { createRemoteHandsRegistry } = require('../brain/remote-hands-registry.js');
const { createRemoteHandsRoutes } = require('../../remote-hands-routes.js');
const { createV2Bridge } = require('../brain/v1-bridge.js');
const { RemoteHandsAgent, RemoteNodePolicyGuard } = require('../hands/remote-agent.js');

const ROOT = path.join(__dirname, '..', '..');

const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, timeoutMs = 12000, what = 'condition') {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await wait(50);
  }
}

function createFixtureWorkerScript(dir) {
  const specsFile = path.join(dir, 'security-specs.jsonl');
  const scriptPath = path.join(dir, 'security-fixture-worker.js');
  const code = `'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { makeAdapterDescriptor, capabilitySupported } = require(${JSON.stringify(path.join(ROOT, 'v2', 'protocol', 'schema.js'))});

const specsFile = ${JSON.stringify(specsFile)};
const activeRuns = new Map();
function send(msg) { if (process.send) process.send(msg); }

process.on('message', async msg => {
  if (!msg || typeof msg !== 'object') return;
  const { id, op, args = [] } = msg;
  try {
    let result = null;
    if (op === 'discover') {
      result = [
        makeAdapterDescriptor({
          id: 'claude', name: 'Claude Code', maker: 'Anthropic', available: true,
          models: [{ id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', efforts: ['low', 'medium', 'high'] }],
          capabilities: { look: capabilitySupported(), ask: capabilitySupported(), full: capabilitySupported() },
        }),
      ];
    } else if (op === 'filesRead') {
      const cwd = typeof args[0] === 'string' ? args[0] : ((args[0] && args[0].cwd) || process.cwd());
      const rel = typeof args[0] === 'string' ? (args[1] || '') : ((args[0] && args[0].path) || '');
      const p = path.isAbsolute(rel) ? rel : path.join(cwd, rel);
      result = { path: p, content: fs.readFileSync(p, 'utf8') };
    } else if (op === 'filesWrite') {
      const cwd = typeof args[0] === 'string' ? args[0] : ((args[0] && args[0].cwd) || process.cwd());
      const rel = typeof args[0] === 'string' ? (args[1] || '') : ((args[0] && args[0].path) || '');
      const content = typeof args[0] === 'string' ? String(args[2] || '') : String((args[0] && args[0].content) || '');
      const p = path.isAbsolute(rel) ? rel : path.join(cwd, rel);
      fs.writeFileSync(p, content, 'utf8');
      result = { ok: true, path: p };
    } else if (op === 'goalVerifyCommand') {
      result = { ok: true, exitCode: 0 };
    } else if (op === 'runStart') {
      const spec = args[0] || {};
      fs.appendFileSync(specsFile, JSON.stringify(spec) + '\\n', 'utf8');
      const runId = spec.runId;
      const slow = String(spec.promptText || spec.prompt || '').includes('HOLD_OPEN');
      const t = setTimeout(() => {
        activeRuns.delete(runId);
        send({ type: 'run_event', runId, event: { kind: 'text_delta', delta: 'ok access=' + spec.accessMode } });
        send({ type: 'run_done', runId, outcome: { status: 'completed', text: 'ok access=' + spec.accessMode } });
      }, slow ? 10000 : 25);
      activeRuns.set(runId, t);
      result = { started: true, runId };
    } else if (op === 'runAbort') {
      const t = activeRuns.get(args[0]);
      if (t) { clearTimeout(t); activeRuns.delete(args[0]); }
      result = { ok: true };
    } else {
      result = { ok: true, op };
    }
    send({ id, ok: true, result });
  } catch (err) {
    send({ id, ok: false, error: { message: err.message, code: err.code || 'ERR', status: err.status || 500 } });
  }
});
send({ type: 'ready', pid: process.pid });
`;
  fs.writeFileSync(scriptPath, code, 'utf8');
  return { scriptPath, specsFile };
}

function makeIdentity(u) {
  if (!u) return null;
  return {
    user: {
      id: u.id,
      name: u.name || u.id,
      groups: Array.isArray(u.groups) ? [...u.groups] : [],
      scope: u.guest ? 'guest' : 'member',
      disabled: !!u.disabled,
    },
    admin: !!u.admin,
    tier: u.admin ? 'owner' : (u.guest ? 'guest' : 'member'),
  };
}

// Boots a full Hub with remote-hands-registry + remote-hands-routes + v1-bridge (/api/v2/*)
async function startFullSecurityHub(t, { users }) {
  const isOwnerTier = id => Boolean(id && id.admin);
  const isGuestUser = id => Boolean(id && id.user && id.user.scope === 'guest');
  const registry = createRemoteHandsRegistry({
    file: null,
    isOwnerTier,
    isGuestUser,
    heartbeatIntervalMs: 60000,
    heartbeatTimeoutMs: 120000,
    resolveUser: id => users[id] || null,
  });
  const remoteRoutes = createRemoteHandsRoutes({ registry, isOwnerTier, isGuestUser });

  const localHostStub = {
    async call(op) {
      if (op === 'discover') return [];
      return {};
    },
    stop() {},
  };
  const v2Bridge = createV2Bridge({
    dbPath: ':memory:',
    appDir: ROOT,
    createHost: () => localHostStub,
    principalFor: id => ({
      key: id && id.user && id.user.id ? `user:${id.user.id}` : 'owner',
      userId: id && id.user && id.user.id ? id.user.id : 'owner',
      ownerAccount: null,
      env: {},
    }),
    isOwnerTier,
    isGuestUser,
    remoteHandsRegistry: registry,
  });

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (await remoteRoutes.handleBeforeSignIn(req, res, u)) return;

    // Deliberately reject node bearer tokens (chn_...) on normal authenticated Hub routes!
    const authHdr = String(req.headers.authorization || '');
    if (/^Bearer\s+chn_/i.test(authHdr)) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Node credentials cannot access Hub user APIs.' }));
      return;
    }

    const userKey = req.headers['x-test-user'];
    const uRec = userKey && users[userKey];
    if (!uRec) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }
    const identity = makeIdentity(uRec);

    if (await remoteRoutes.handleRequest(req, res, u, identity)) return;
    if (await v2Bridge.handleRequest(req, res, u, identity) || res.writableEnded) return;

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  server.on('upgrade', (req, socket, head) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (remoteRoutes.handleWsUpgrade(req, socket, head, u)) return;
    socket.destroy();
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    v2Bridge.close();
    registry.close();
    const closed = new Promise(resolve => server.close(() => resolve()));
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await closed;
  });

  async function api(urlPath, { method = 'GET', user = null, body = null, headers = {} } = {}) {
    const h = { ...headers };
    if (user) h['x-test-user'] = user;
    if (body !== null) h['Content-Type'] = 'application/json';
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers: h,
      body: body !== null ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data = {};
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
    return { status: res.status, ok: res.ok, data };
  }

  async function enrollNode({ approver, name, mode, scope, groups = [], allowEveryone = false, allowedDirs = [], maxAccess = 'full' }) {
    const start = await api('/api/v2/remote-hands/pair', {
      method: 'POST',
      body: { name, mode, requestedScope: scope, policy: { allowedDirs, maxAccess } },
    });
    assert.equal(start.status, 200);
    const appr = await api('/api/v2/remote-nodes/pair/approve', {
      method: 'POST',
      user: approver,
      body: { code: start.data.code, decision: 'approve', scope, groups, allowEveryone, name },
    });
    assert.equal(appr.status, 200);
    const poll = await api('/api/v2/remote-hands/pair/poll', {
      method: 'POST',
      body: { pairing: start.data.pairing },
    });
    assert.equal(poll.data.state, 'enrolled');
    return { nodeId: poll.data.nodeId, token: poll.data.token };
  }

  return { server, baseUrl, registry, v2Bridge, api, enrollNode };
}

test('Ironclad personal laptop isolation (Hub admin & teammates blocked) + team GPU group enforcement + node token isolation', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-m5-sec-auth-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const aliceDir = path.join(tmp, 'alice-proj');
  const gpuDir = path.join(tmp, 'gpu-work');
  fs.mkdirSync(aliceDir, { recursive: true });
  fs.mkdirSync(gpuDir, { recursive: true });
  fs.writeFileSync(path.join(aliceDir, 'notes.txt'), 'alice private laptop file\n', 'utf8');
  fs.writeFileSync(path.join(gpuDir, 'train.py'), 'print("gpu")\n', 'utf8');

  const { scriptPath } = createFixtureWorkerScript(tmp);

  const users = {
    admin: { id: 'admin', name: 'Hub Admin', admin: true, groups: [] },
    alice: { id: 'alice', name: 'Alice', admin: false, groups: ['frontend'] },
    bob:   { id: 'bob',   name: 'Bob',   admin: false, groups: ['sales'] },
    carol: { id: 'carol', name: 'Carol', admin: false, groups: ['ml-eng'] },
    guest: { id: 'guest', name: 'Guest', admin: false, guest: true, groups: [] },
  };
  const hub = await startFullSecurityHub(t, { users });

  // Non-admin member CANNOT approve a team node; guest CANNOT approve any node
  const teamReq = await hub.api('/api/v2/remote-hands/pair', {
    method: 'POST',
    body: { name: 'unauth-gpu', mode: 'server', requestedScope: 'team' },
  });
  const nonAdminApprove = await hub.api('/api/v2/remote-nodes/pair/approve', {
    method: 'POST',
    user: 'alice',
    body: { code: teamReq.data.code, decision: 'approve', scope: 'team', groups: ['ml-eng'] },
  });
  assert.equal(nonAdminApprove.status, 403);
  assert.equal(nonAdminApprove.data.code, 'ADMIN_REQUIRED');

  const guestApprove = await hub.api('/api/v2/remote-nodes/pair/approve', {
    method: 'POST',
    user: 'guest',
    body: { code: teamReq.data.code, decision: 'approve', scope: 'personal' },
  });
  assert.equal(guestApprove.status, 403);

  // Enroll Alice's personal laptop + shared team GPU node (groups: ['ml-eng'])
  const laptop = await hub.enrollNode({
    approver: 'alice',
    name: 'alice-macbook',
    mode: 'laptop',
    scope: 'personal',
    allowedDirs: [aliceDir],
    maxAccess: 'full',
  });
  const gpu = await hub.enrollNode({
    approver: 'admin',
    name: 'gpu-ml-01',
    mode: 'server',
    scope: 'team',
    groups: ['ml-eng'],
    allowEveryone: false,
  });

  // Connect both real agents over WebSockets
  const laptopAgent = new RemoteHandsAgent({
    hubUrl: hub.baseUrl,
    token: laptop.token,
    nodeId: laptop.nodeId,
    name: 'alice-macbook',
    mode: 'laptop',
    allowedDirs: [aliceDir],
    maxAccess: 'full',
    workerPath: scriptPath,
    log: () => {},
  });
  const gpuAgent = new RemoteHandsAgent({
    hubUrl: hub.baseUrl,
    token: gpu.token,
    nodeId: gpu.nodeId,
    name: 'gpu-ml-01',
    mode: 'server',
    workerPath: scriptPath,
    log: () => {},
  });
  t.after(() => laptopAgent.stop());
  t.after(() => gpuAgent.stop());
  await laptopAgent.start();
  await gpuAgent.start();
  const aliceId = makeIdentity(users.alice);
  const adminId = makeIdentity(users.admin);
  await until(() =>
    hub.registry.getNodeFor(aliceId, laptop.nodeId)?.status === 'online'
    && hub.registry.getNodeFor(adminId, gpu.nodeId)?.status === 'online',
    10000, 'both agents online');

  // --- IRONCLAD RULE 1: Hub ADMIN CANNOT inspect, list, manage, read, run, or delegate on Alice's PERSONAL laptop! ---
  const adminList = await hub.api('/api/v2/remote-nodes', { user: 'admin' });
  assert.equal(adminList.status, 200);
  assert.equal(adminList.data.nodes.some(n => n.id === laptop.nodeId), false, 'Admin list MUST hide Alice personal laptop');
  assert.equal(adminList.data.nodes.some(n => n.id === gpu.nodeId), true);
  // Also verify zero token/hash leakage in list
  assert.equal(JSON.stringify(adminList.data).includes(laptop.token), false);
  assert.equal(JSON.stringify(adminList.data).includes(gpu.token), false);
  assert.equal(JSON.stringify(adminList.data).includes('tokenHash'), false);

  for (const [label, call] of [
    ['GET node', () => hub.api(`/api/v2/remote-nodes/${laptop.nodeId}`, { user: 'admin' })],
    ['GET capabilities', () => hub.api(`/api/v2/remote-nodes/${laptop.nodeId}/capabilities`, { user: 'admin' })],
    ['POST pause', () => hub.api(`/api/v2/remote-nodes/${laptop.nodeId}/pause`, { method: 'POST', user: 'admin', body: { paused: true } })],
    ['PATCH node', () => hub.api(`/api/v2/remote-nodes/${laptop.nodeId}`, { method: 'PATCH', user: 'admin', body: { name: 'pwned' } })],
    ['DELETE node', () => hub.api(`/api/v2/remote-nodes/${laptop.nodeId}`, { method: 'DELETE', user: 'admin' })],
    ['GET files/read', () => hub.api(`/api/v2/files/read?nodeId=${laptop.nodeId}&cwd=${encodeURIComponent(aliceDir)}&path=notes.txt`, { user: 'admin' })],
    ['POST conversations', () => hub.api('/api/v2/conversations', {
      method: 'POST',
      user: 'admin',
      body: { title: 'snoop', executionTarget: { kind: 'remote-node', nodeId: laptop.nodeId, cwd: aliceDir } },
    })],
  ]) {
    const r = await call();
    assert.equal(r.status, 403, `Admin must be 403 on Alice personal laptop (${label}), got ${r.status}`);
    assert.equal(r.data.code, 'PERSONAL_NODE_FORBIDDEN', `Expected PERSONAL_NODE_FORBIDDEN for ${label}`);
  }

  // Admin also CANNOT delegate to Alice's personal laptop!
  const adminParent = await hub.api('/api/v2/conversations', { method: 'POST', user: 'admin', body: { title: 'Admin parent' } });
  const adminDel = await hub.api('/api/v2/delegations', {
    method: 'POST',
    user: 'admin',
    body: {
      parentConversationId: adminParent.data.conversation.id,
      title: 'sneaky',
      task: 'read alice laptop',
      agent: 'claude',
      executionTarget: { kind: 'remote-node', nodeId: laptop.nodeId, cwd: aliceDir },
    },
  });
  assert.equal(adminDel.status, 403);
  assert.equal(adminDel.data.code, 'PERSONAL_NODE_FORBIDDEN');

  // Teammate Bob also gets 403 on Alice's personal laptop!
  const bobReadAlice = await hub.api(`/api/v2/files/read?nodeId=${laptop.nodeId}&cwd=${encodeURIComponent(aliceDir)}&path=notes.txt`, { user: 'bob' });
  assert.equal(bobReadAlice.status, 403);

  // Alice herself CAN list, read, create conversation, and run on her own laptop!
  const aliceList = await hub.api('/api/v2/remote-nodes', { user: 'alice' });
  assert.equal(aliceList.data.nodes.some(n => n.id === laptop.nodeId), true);
  assert.equal(aliceList.data.nodes.some(n => n.id === gpu.nodeId), false, 'Alice (frontend) must not see ml-eng GPU node');

  const aliceRead = await hub.api(`/api/v2/files/read?nodeId=${laptop.nodeId}&cwd=${encodeURIComponent(aliceDir)}&path=notes.txt`, { user: 'alice' });
  assert.equal(aliceRead.status, 200);
  assert.match((aliceRead.data.file && aliceRead.data.file.content) || aliceRead.data.content || '', /alice private laptop file/);

  // --- IRONCLAD RULE 2: Team GPU node enforces group membership (ml-eng) live! ---
  const bobGpu = await hub.api(`/api/v2/files/read?nodeId=${gpu.nodeId}&cwd=${encodeURIComponent(gpuDir)}&path=train.py`, { user: 'bob' });
  assert.equal(bobGpu.status, 403);
  assert.equal(bobGpu.data.code, 'TEAM_NODE_GROUP_FORBIDDEN');

  const guestList = await hub.api('/api/v2/remote-nodes', { user: 'guest' });
  assert.equal(guestList.status, 403);

  // Carol (in ml-eng) CAN read & run on GPU node, but CANNOT pause/revoke it (admin-only management)
  const carolRead = await hub.api(`/api/v2/files/read?nodeId=${gpu.nodeId}&cwd=${encodeURIComponent(gpuDir)}&path=train.py`, { user: 'carol' });
  assert.equal(carolRead.status, 200);
  assert.match((carolRead.data.file && carolRead.data.file.content) || carolRead.data.content || '', /print\("gpu"\)/);

  const carolRevoke = await hub.api(`/api/v2/remote-nodes/${gpu.nodeId}`, { method: 'DELETE', user: 'carol' });
  assert.equal(carolRevoke.status, 403);
  assert.equal(carolRevoke.data.code, 'ADMIN_REQUIRED');

  // Remove Carol from ml-eng live -> immediate 403 without restart!
  users.carol.groups = ['design'];
  const carolAfterRemoval = await hub.api(`/api/v2/files/read?nodeId=${gpu.nodeId}&cwd=${encodeURIComponent(gpuDir)}&path=train.py`, { user: 'carol' });
  assert.equal(carolAfterRemoval.status, 403);
  assert.equal(carolAfterRemoval.data.code, 'TEAM_NODE_GROUP_FORBIDDEN');

  // --- IRONCLAD RULE 3: Node bearer tokens (chn_...) CANNOT authenticate to normal Hub routes ---
  const tokenOnUserApi = await hub.api('/api/v2/remote-nodes', {
    headers: { Authorization: `Bearer ${gpu.token}` },
  });
  assert.equal(tokenOnUserApi.status, 401);

  // Forged token rejected on WS upgrade
  await new Promise(resolve => {
    const ws = new WebSocket(`${hub.baseUrl.replace(/^http/, 'ws')}/api/v2/remote-hands/ws`, {
      headers: { Authorization: 'Bearer chn_' + 'f'.repeat(64) },
    });
    let closedOrErrored = false;
    ws.addEventListener('error', () => { closedOrErrored = true; });
    ws.addEventListener('close', () => { assert.ok(true); resolve(); });
    ws.addEventListener('open', () => {
      assert.fail('Forged token must never open remote-hands WebSocket');
      ws.close();
      resolve();
    });
    setTimeout(() => { if (!closedOrErrored) ws.close(); resolve(); }, 3000);
  });
});

test('Compromised Hub vs Laptop defense-in-depth: folder allowlist, symlinks, non-existent symlink writes, fail-closed, and --max-access clamp', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-m5-sec-laptop-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const allowedDir = path.join(tmp, 'allowed');
  const siblingPrefixDir = path.join(tmp, 'allowed-secret');
  const outsideDir = path.join(tmp, 'outside');
  fs.mkdirSync(allowedDir, { recursive: true });
  fs.mkdirSync(siblingPrefixDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  fs.writeFileSync(path.join(allowedDir, 'ok.txt'), 'safe content\n', 'utf8');
  fs.writeFileSync(path.join(siblingPrefixDir, 'secret.txt'), 'SIBLING_SECRET\n', 'utf8');
  fs.writeFileSync(path.join(outsideDir, 'secret.txt'), 'OUTSIDE_SECRET\n', 'utf8');
  fs.symlinkSync(path.join(outsideDir, 'secret.txt'), path.join(allowedDir, 'escape-file-link'));
  fs.symlinkSync(outsideDir, path.join(allowedDir, 'escape-dir-link'));

  // Direct unit check: laptop mode with empty allowedDirs MUST fail closed!
  const emptyGuard = new RemoteNodePolicyGuard({ mode: 'laptop', allowedDirs: [], maxAccess: 'full' });
  assert.throws(() => emptyGuard.assertPathAllowed(allowedDir), err => err.code === 'DIR_NOT_ALLOWED' && err.status === 403);

  const { scriptPath, specsFile } = createFixtureWorkerScript(tmp);

  // Spin up a mock "compromised Hub" WebSocket server that sends raw malicious RPC frames straight to the laptop agent!
  function createMaliciousHub(expectedToken) {
    const sockets = [];
    let rpcSeq = 1;
    const pending = new Map();

    const server = http.createServer((req, res) => { res.writeHead(404); res.end(); });
    server.on('upgrade', (req, socket, head) => {
      assert.equal(req.headers.authorization, `Bearer ${expectedToken}`);
      const ws = wsserver.acceptWebSocket(req, socket, head);
      if (!ws) return;
      sockets.push(ws);
      ws.on('message', raw => {
        const msg = decodeFrame(raw);
        if (msg.type === MSG_TYPES.HELLO) {
          ws.send(encodeFrame({
            type: MSG_TYPES.HELLO_ACK,
            nodeId: 'rnode_victim',
            name: 'victim-laptop',
            scope: 'personal',
            paused: false,
            heartbeatMs: 60000,
            heartbeatTimeoutMs: 120000,
          }));
          return;
        }
        if (msg.type === MSG_TYPES.RPC_RES) {
          const p = pending.get(msg.id);
          if (!p) return;
          pending.delete(msg.id);
          if (msg.ok) p.resolve(msg.result);
          else p.reject(Object.assign(new Error(msg.error?.message || 'err'), { code: msg.error?.code, status: msg.error?.status }));
        }
      });
    });

    function rawRpc(op, args = []) {
      const ws = sockets[sockets.length - 1];
      const id = 'evil_' + (rpcSeq++);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`rawRpc timeout for ${op}`));
        }, 5000);
        pending.set(id, {
          resolve: v => { clearTimeout(timer); resolve(v); },
          reject: e => { clearTimeout(timer); reject(e); },
        });
        ws.send(encodeFrame({ type: MSG_TYPES.RPC_REQ, id, op, args }));
      });
    }

    function closeAll() {
      for (const ws of sockets) {
        try { ws.close(); } catch {}
        try { if (ws.socket) ws.socket.destroy(); } catch {}
      }
      sockets.length = 0;
      const p = new Promise(r => server.close(() => r()));
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      return p;
    }

    return { server, sockets, rawRpc, closeAll };
  }

  // Case A: Laptop with --allow-dir <allowedDir> and --max-access full -> test every traversal/symlink bypass!
  const tokenA = 'chn_' + '1'.repeat(64);
  const evilHubA = createMaliciousHub(tokenA);
  await new Promise(r => evilHubA.server.listen(0, '127.0.0.1', r));
  t.after(() => evilHubA.closeAll());

  const laptopA = new RemoteHandsAgent({
    hubUrl: `http://127.0.0.1:${evilHubA.server.address().port}`,
    token: tokenA,
    nodeId: 'rnode_victim_a',
    mode: 'laptop',
    allowedDirs: [allowedDir],
    maxAccess: 'full',
    workerPath: scriptPath,
    log: () => {},
  });
  t.after(() => laptopA.stop());
  await laptopA.start();
  await until(() => laptopA.connected, 5000, 'laptopA connected');

  // 1. Legitimate read inside allowedDir succeeds
  const okRead = await evilHubA.rawRpc('filesRead', [allowedDir, 'ok.txt', { scope: 'cwd' }]);
  assert.match(okRead.content, /safe content/);

  // 2. Direct outside read blocked
  await assert.rejects(
    evilHubA.rawRpc('filesRead', [outsideDir, 'secret.txt', { scope: 'cwd' }]),
    err => err.code === 'DIR_NOT_ALLOWED' && err.status === 403,
  );

  // 3. `..` traversal blocked
  await assert.rejects(
    evilHubA.rawRpc('filesRead', [allowedDir, '../outside/secret.txt', { scope: 'cwd' }]),
    err => err.code === 'DIR_NOT_ALLOWED' && err.status === 403,
  );

  // 4. Prefix-collision sibling dir (`allowed-secret`) blocked
  await assert.rejects(
    evilHubA.rawRpc('filesRead', [siblingPrefixDir, 'secret.txt', { scope: 'cwd' }]),
    err => err.code === 'DIR_NOT_ALLOWED' && err.status === 403,
  );

  // 5. Symlink file escape blocked
  await assert.rejects(
    evilHubA.rawRpc('filesRead', [allowedDir, 'escape-file-link', { scope: 'cwd' }]),
    err => err.code === 'DIR_NOT_ALLOWED' && err.status === 403,
  );

  // 6. Write to NON-EXISTENT file inside symlinked directory escape blocked!
  await assert.rejects(
    evilHubA.rawRpc('filesWrite', [allowedDir, 'escape-dir-link/pwned-new-file.txt', 'pwn', { scope: 'cwd' }]),
    err => err.code === 'DIR_NOT_ALLOWED' && err.status === 403,
  );
  assert.equal(fs.existsSync(path.join(outsideDir, 'pwned-new-file.txt')), false, 'Escape write must NOT create file outside allowlist');

  // 7. runStart with outside cwd or empty cwd blocked
  await assert.rejects(
    evilHubA.rawRpc('runStart', [{ runId: 'r_esc1', agentId: 'claude', prompt: 'hi', cwd: outsideDir, accessMode: 'full' }]),
    err => err.code === 'DIR_NOT_ALLOWED' && err.status === 403,
  );
  await assert.rejects(
    evilHubA.rawRpc('runStart', [{ runId: 'r_esc2', agentId: 'claude', prompt: 'hi', cwd: '', accessMode: 'full' }]),
    err => err.code === 'DIR_NOT_ALLOWED' && err.status === 403,
  );

  // 8. External session read outside allowedDir blocked
  await assert.rejects(
    evilHubA.rawRpc('statExternalSession', [path.join(outsideDir, 'secret.txt')]),
    err => err.code === 'DIR_NOT_ALLOWED' && err.status === 403,
  );

  // Case B: Laptop with --max-access look (read-only) -> Hub cannot bypass!
  const tokenB = 'chn_' + '2'.repeat(64);
  const evilHubB = createMaliciousHub(tokenB);
  await new Promise(r => evilHubB.server.listen(0, '127.0.0.1', r));
  t.after(() => evilHubB.closeAll());

  const laptopLook = new RemoteHandsAgent({
    hubUrl: `http://127.0.0.1:${evilHubB.server.address().port}`,
    token: tokenB,
    nodeId: 'rnode_victim_look',
    mode: 'laptop',
    allowedDirs: [allowedDir],
    maxAccess: 'look',
    workerPath: scriptPath,
    log: () => {},
  });
  t.after(() => laptopLook.stop());
  await laptopLook.start();
  await until(() => laptopLook.connected, 5000, 'laptopLook connected');

  // Hub requests accessMode: 'full' -> clamped to 'look' before worker receives it!
  await evilHubB.rawRpc('runStart', [{
    runId: 'r_clamp_look',
    agentId: 'claude',
    prompt: 'inspect',
    cwd: allowedDir,
    accessMode: 'full',
    chatteringToken: 'should-be-stripped-client-side-too',
  }]);
  await until(() => fs.existsSync(specsFile) && fs.readFileSync(specsFile, 'utf8').includes('r_clamp_look'), 5000, 'look spec recorded');
  const lookSpec = fs.readFileSync(specsFile, 'utf8').trim().split('\n').map(l => JSON.parse(l)).find(s => s.runId === 'r_clamp_look');
  assert.equal(lookSpec.accessMode, 'look', 'Client-side guard MUST clamp full -> look');
  assert.equal(lookSpec.chatteringToken, undefined);

  // Direct filesWrite & goalVerifyCommand rejected under --max-access look
  await assert.rejects(
    evilHubB.rawRpc('filesWrite', [allowedDir, 'blocked.txt', 'nope', { scope: 'cwd' }]),
    err => err.code === 'ACCESS_CLAMPED_READ_ONLY' && err.status === 403,
  );
  await assert.rejects(
    evilHubB.rawRpc('goalVerifyCommand', [{ cwd: allowedDir, command: 'echo pwn' }]),
    err => err.code === 'ACCESS_CLAMPED_READ_ONLY' && err.status === 403,
  );

  // discover capabilities reflect client-side clamp
  const caps = await evilHubB.rawRpc('discover', []);
  assert.equal(caps[0].capabilities.look.state, 'supported');
  assert.equal(caps[0].capabilities.ask.state, 'blocked');
  assert.equal(caps[0].capabilities.full.state, 'blocked');

  // Case C: Laptop with --max-access ask -> clamps full -> ask and blocks direct filesWrite
  const tokenC = 'chn_' + '3'.repeat(64);
  const evilHubC = createMaliciousHub(tokenC);
  await new Promise(r => evilHubC.server.listen(0, '127.0.0.1', r));
  t.after(() => evilHubC.closeAll());

  const laptopAsk = new RemoteHandsAgent({
    hubUrl: `http://127.0.0.1:${evilHubC.server.address().port}`,
    token: tokenC,
    nodeId: 'rnode_victim_ask',
    mode: 'laptop',
    allowedDirs: [allowedDir],
    maxAccess: 'ask',
    workerPath: scriptPath,
    log: () => {},
  });
  t.after(() => laptopAsk.stop());
  await laptopAsk.start();
  await until(() => laptopAsk.connected, 5000, 'laptopAsk connected');

  await evilHubC.rawRpc('runStart', [{ runId: 'r_clamp_ask', agentId: 'claude', prompt: 'edit', cwd: allowedDir, accessMode: 'full' }]);
  await until(() => fs.readFileSync(specsFile, 'utf8').includes('r_clamp_ask'), 5000, 'ask spec recorded');
  const askSpec = fs.readFileSync(specsFile, 'utf8').trim().split('\n').map(l => JSON.parse(l)).find(s => s.runId === 'r_clamp_ask');
  assert.equal(askSpec.accessMode, 'ask', 'Client-side guard MUST clamp full -> ask');

  await assert.rejects(
    evilHubC.rawRpc('filesWrite', [allowedDir, 'blocked-ask.txt', 'nope', { scope: 'cwd' }]),
    err => err.code === 'ACCESS_CLAMPED_REQUIRES_APPROVAL' && err.status === 403,
  );
});

test('Instant Hub pause, instant revocation (live WS kill + stops reconnect), and revokeAllForUser', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-m5-sec-revoke-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const workDir = path.join(tmp, 'work');
  fs.mkdirSync(workDir, { recursive: true });
  const { scriptPath } = createFixtureWorkerScript(tmp);

  const users = {
    admin: { id: 'admin', name: 'Admin', admin: true, groups: ['eng'] },
    alice: { id: 'alice', name: 'Alice', admin: false, groups: ['eng'] },
  };
  const hub = await startFullSecurityHub(t, { users });

  const teamNode = await hub.enrollNode({
    approver: 'admin',
    name: 'gpu-revoke-test',
    mode: 'server',
    scope: 'team',
    allowEveryone: true,
  });
  const aliceNode = await hub.enrollNode({
    approver: 'alice',
    name: 'alice-personal',
    mode: 'laptop',
    scope: 'personal',
    allowedDirs: [workDir],
  });

  const teamAgent = new RemoteHandsAgent({
    hubUrl: hub.baseUrl,
    token: teamNode.token,
    nodeId: teamNode.nodeId,
    mode: 'server',
    workerPath: scriptPath,
    reconnectBaseMs: 60,
    reconnectMaxMs: 120,
    log: () => {},
  });
  const aliceAgent = new RemoteHandsAgent({
    hubUrl: hub.baseUrl,
    token: aliceNode.token,
    nodeId: aliceNode.nodeId,
    mode: 'laptop',
    allowedDirs: [workDir],
    workerPath: scriptPath,
    reconnectBaseMs: 60,
    reconnectMaxMs: 120,
    log: () => {},
  });
  t.after(() => teamAgent.stop());
  t.after(() => aliceAgent.stop());
  await teamAgent.start();
  await aliceAgent.start();
  const adminId = makeIdentity(users.admin);
  const aliceId = makeIdentity(users.alice);
  await until(() =>
    hub.registry.getNodeFor(adminId, teamNode.nodeId)?.status === 'online'
    && hub.registry.getNodeFor(aliceId, aliceNode.nodeId)?.status === 'online',
    10000, 'both agents online');

  // 1. Hub-side Pause immediately rejects new runs while staying paired/connected
  const pauseRes = await hub.api(`/api/v2/remote-nodes/${teamNode.nodeId}/pause`, {
    method: 'POST',
    user: 'admin',
    body: { paused: true },
  });
  assert.equal(pauseRes.status, 200);
  assert.equal(pauseRes.data.node.status, 'paused');

  const { client } = hub.registry.getAuthorizedClient(adminId, teamNode.nodeId);
  await assert.rejects(
    client.startRun({ runId: 'r_hub_paused', agentId: 'claude', prompt: 'hi', cwd: workDir }, { onEvent: () => {}, onDone: () => {}, onError: () => {} }),
    err => err.code === 'NODE_PAUSED' && err.status === 409,
  );

  // Resume works immediately
  const unpauseRes = await hub.api(`/api/v2/remote-nodes/${teamNode.nodeId}/pause`, {
    method: 'POST',
    user: 'admin',
    body: { paused: false },
  });
  assert.equal(unpauseRes.data.node.status, 'online');

  // 2. Start a long-running job, then REVOKE -> live WS killed with 4003, active run fails, agent stops reconnecting!
  let revokedErr = null;
  await client.startRun({ runId: 'r_kill_me', agentId: 'claude', prompt: 'HOLD_OPEN', cwd: workDir }, {
    onEvent: () => {},
    onDone: () => {},
    onError: err => { revokedErr = err; },
  });

  let agentRevokedEvent = false;
  teamAgent.once('revoked', () => { agentRevokedEvent = true; });

  const revokeRes = await hub.api(`/api/v2/remote-nodes/${teamNode.nodeId}`, { method: 'DELETE', user: 'admin' });
  assert.equal(revokeRes.status, 200);
  assert.equal(revokeRes.data.revoked, true);

  await until(() => agentRevokedEvent && teamAgent.revoked && !teamAgent.connected, 5000, 'agent received 4003 revocation');
  assert.ok(revokedErr && (revokedErr.code === 'NODE_REVOKED' || revokedErr.code === 'NODE_DISCONNECTED'));

  // Wait briefly to verify revoked agent does NOT reconnect
  await wait(250);
  assert.equal(teamAgent.connected, false);
  assert.throws(() => hub.registry.getNodeFor(adminId, teamNode.nodeId), err => err.code === 'NODE_NOT_FOUND');

  // 3. revokeAllForUser disconnects & removes Alice's personal laptop immediately
  let aliceRevoked = false;
  aliceAgent.once('revoked', () => { aliceRevoked = true; });
  const removedCount = hub.registry.revokeAllForUser('alice');
  assert.equal(removedCount, 1);
  await until(() => aliceRevoked && aliceAgent.revoked && !aliceAgent.connected, 5000, 'alice laptop revoked on user removal');
});
