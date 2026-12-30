'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const net = require('node:net');

const {
  MSG_TYPES,
  WS_CLOSE,
  normalizeExecutionTarget,
  isRemoteExecutionTarget,
  executionTargetKey,
  clampAccessMode,
  accessModeExceeds,
  encodeFrame,
  decodeFrame,
  redactSecrets,
  HandsRpcSession,
} = require('../protocol/hands-transport.js');
const { createRemoteHandsRegistry } = require('../brain/remote-hands-registry.js');
const { createRemoteHandsRoutes } = require('../../remote-hands-routes.js');
const { MasterNotebook } = require('../brain/notebook.js');
const { AgentCoordinator } = require('../brain/coordinator.js');
const { DelegationManager } = require('../brain/delegation-manager.js');
const {
  RemoteHandsAgent,
  pairWithHub,
  sendControlCommand,
} = require('../hands/remote-agent.js');

const ROOT = path.join(__dirname, '..', '..');

const wait = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, timeoutMs = 15000, what = 'condition') {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = await fn();
    if (val) return val;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await wait(50);
  }
}

// Writes a tiny deterministic worker script speaking the exact v2/hands/worker.js IPC protocol.
// Records every received runStart spec into `specsFile` so tests can inspect exactly what crossed the wire.
function createFixtureWorkerScript(dir) {
  const specsFile = path.join(dir, 'received-specs.jsonl');
  const scriptPath = path.join(dir, 'fixture-worker.js');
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
      const full = path.isAbsolute(rel) ? rel : path.join(cwd, rel);
      result = { path: full, content: fs.readFileSync(full, 'utf8') };
    } else if (op === 'filesWrite') {
      const cwd = typeof args[0] === 'string' ? args[0] : ((args[0] && args[0].cwd) || process.cwd());
      const rel = typeof args[0] === 'string' ? (args[1] || '') : ((args[0] && args[0].path) || '');
      const content = typeof args[0] === 'string' ? String(args[2] || '') : String((args[0] && args[0].content) || '');
      const full = path.isAbsolute(rel) ? rel : path.join(cwd, rel);
      fs.writeFileSync(full, content, 'utf8');
      result = { ok: true, path: full };
    } else if (op === 'runStart') {
      const spec = args[0] || {};
      fs.appendFileSync(specsFile, JSON.stringify(spec) + '\\n', 'utf8');
      const runId = spec.runId;
      const textPrompt = String(spec.promptText || spec.prompt || '');
      const slow = textPrompt.includes('SLOW_RUN');
      const timers = [];
      activeRuns.set(runId, { timers, spec });
      if (slow) {
        timers.push(setTimeout(() => {
          send({ type: 'run_event', runId, event: { kind: 'text_delta', delta: 'Working on remote GPU...' } });
        }, 30));
        timers.push(setTimeout(() => {
          activeRuns.delete(runId);
          send({ type: 'run_done', runId, outcome: { status: 'completed', text: 'Working on remote GPU... done' } });
        }, 8000));
      } else {
        timers.push(setTimeout(() => {
          send({ type: 'run_event', runId, event: { kind: 'thinking_delta', delta: 'checking gpu' } });
          send({ type: 'run_event', runId, event: { kind: 'tool_start', callId: 't1', name: 'bash', input: { command: 'nvidia-smi' } } });
          send({ type: 'run_event', runId, event: { kind: 'tool_end', callId: 't1', output: 'RTX 4090 OK' } });
          send({ type: 'run_event', runId, event: { kind: 'text_delta', delta: 'Remote reply from ' + (spec.cwd || 'node') } });
          activeRuns.delete(runId);
          send({ type: 'run_done', runId, outcome: { status: 'completed', nativeSessionId: 'remote-sess-42', text: 'Remote reply from ' + (spec.cwd || 'node') } });
        }, 25));
      }
      result = { started: true, runId };
    } else if (op === 'runAbort') {
      const runId = args[0];
      const rec = activeRuns.get(runId);
      if (rec) {
        for (const t of rec.timers) clearTimeout(t);
        activeRuns.delete(runId);
        send({ type: 'run_done', runId, outcome: { status: 'cancelled', text: 'Working on remote GPU...' } });
      }
      result = { ok: true };
    } else {
      throw Object.assign(new Error('Unknown fixture op: ' + op), { code: 'UNKNOWN_OP', status: 400 });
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

// Helper: boots a lightweight real HTTP + WebSocket Hub hosting remote-hands-routes + registry.
async function startTestHub(t, { users = {}, storeFile = null, heartbeatMs = 60000, heartbeatTimeoutMs = 120000 } = {}) {
  const events = [];
  const isOwnerTier = id => Boolean(id && id.admin);
  const isGuestUser = id => Boolean(id && id.user && id.user.scope === 'guest');
  const registry = createRemoteHandsRegistry({
    file: storeFile,
    isOwnerTier,
    isGuestUser,
    heartbeatIntervalMs: heartbeatMs,
    heartbeatTimeoutMs,
    resolveUser: id => users[id] || null,
    onNodeChange: evt => events.push(evt),
  });
  const routes = createRemoteHandsRoutes({ registry, isOwnerTier, isGuestUser });

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (await routes.handleBeforeSignIn(req, res, u)) return;

    const userHeader = req.headers['x-test-user'];
    const identity = userHeader && users[userHeader] ? makeIdentity(users[userHeader]) : null;

    if (!identity) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }

    if (await routes.handleRequest(req, res, u, identity)) return;
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not found' }));
  });

  server.on('upgrade', (req, socket, head) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (routes.handleWsUpgrade(req, socket, head, u)) return;
    socket.destroy();
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  t.after(async () => {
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

  return { server, port, baseUrl, registry, routes, events, api };
}

test('Wire protocol: executionTarget contract, framing limits, prototype-pollution guard, redaction, and HandsRpcSession disconnect', async () => {
  // Unified Mission 4 + Mission 5 executionTarget normalization
  assert.deepEqual(normalizeExecutionTarget(null), { kind: 'local' });
  assert.deepEqual(normalizeExecutionTarget({ kind: 'local' }), { kind: 'local' });
  assert.deepEqual(
    normalizeExecutionTarget({ kind: 'project-env', envId: 'env_1', workspaceId: 'ws_9', projectPath: '/workspace/app' }),
    { kind: 'project-env', envId: 'env_1', workspaceId: 'ws_9', projectPath: '/workspace/app' },
  );
  assert.deepEqual(
    normalizeExecutionTarget({ kind: 'remote-node', nodeId: 'rnode_gpu1', cwd: '/data/train' }),
    { kind: 'remote-node', nodeId: 'rnode_gpu1', cwd: '/data/train' },
  );
  assert.equal(isRemoteExecutionTarget({ kind: 'remote-node', nodeId: 'rnode_gpu1' }), true);
  assert.equal(isRemoteExecutionTarget({ kind: 'project-env', envId: 'e1' }), false);
  assert.equal(executionTargetKey({ kind: 'remote-node', nodeId: 'rnode_gpu1' }), 'remote-node:rnode_gpu1');
  assert.equal(executionTargetKey({ kind: 'project-env', envId: 'env_1' }), 'project-env:env_1');

  // Access clamping
  assert.equal(clampAccessMode('full', 'look'), 'look');
  assert.equal(clampAccessMode('full', 'ask'), 'ask');
  assert.equal(clampAccessMode('look', 'full'), 'look');
  assert.equal(accessModeExceeds('full', 'ask'), true);
  assert.equal(accessModeExceeds('ask', 'ask'), false);

  // Framing + size cap + prototype-pollution rejection
  const encoded = encodeFrame({ type: MSG_TYPES.PING, ts: 123 });
  assert.deepEqual(decodeFrame(encoded), { v: 1, type: MSG_TYPES.PING, ts: 123 });
  assert.throws(() => encodeFrame({ type: MSG_TYPES.PING, pad: 'x'.repeat(200) }, { maxBytes: 100 }), /exceeds limit/i);
  assert.throws(() => decodeFrame('{"type":"rpc_req","__proto__":{"polluted":true}}'), /Invalid Hands wire frame|Forbidden key/i);
  assert.throws(() => decodeFrame('{"type":"rpc_req","args":[{"constructor":{"x":1}}]}'), /Invalid Hands wire frame|Forbidden key/i);

  // Secret redaction
  const secret = 'chn_' + 'a'.repeat(64);
  const redacted = redactSecrets(`Failed auth for Bearer ${secret} (token=${secret})`);
  assert.equal(redacted.includes(secret), false);
  assert.match(redacted, /chn_[a-z0-9]{4}…\[REDACTED\]/);

  // HandsRpcSession: fails in-flight RPCs & runs cleanly on disconnect (never hangs!)
  const sent = [];
  const fakeTransport = {
    isOpen: () => true,
    bufferedAmount: () => 0,
    send: raw => sent.push(JSON.parse(raw)),
    close: () => {},
  };
  const session = new HandsRpcSession({ heartbeatIntervalMs: 0, heartbeatTimeoutMs: 0 });
  session.attach(fakeTransport);
  const rpcPromise = session.call('discover', []);
  let runErr = null;
  const runStartPromise = session.startRun({ runId: 'run_drop_1', agentId: 'claude', prompt: 'hi' }, {
    onEvent: () => {},
    onDone: () => {},
    onError: err => { runErr = err; },
  });
  assert.equal(sent.length, 2);
  // Resolve startRun ack so run_drop_1 is registered as active, then drop!
  session.handleRawMessage(JSON.stringify({ type: MSG_TYPES.RPC_RES, id: sent[1].id, ok: true, result: { started: true } }));
  await runStartPromise;
  session.detach(1006, 'lid closed');

  await assert.rejects(rpcPromise, err => err.code === 'REMOTE_NODE_DISCONNECTED' && err.status === 503);
  assert.ok(runErr && runErr.code === 'REMOTE_NODE_DISCONNECTED' && runErr.status === 503);
});

test('End-to-end outbound pairing, hashed token persistence, real worker file ops, and GPU capability discovery', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-m5-e2e-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const storeFile = path.join(tmp, 'remote-hands.json');
  const workDir = path.join(tmp, 'workspace');
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(path.join(workDir, 'hello.txt'), 'hello from remote gpu box\n', 'utf8');

  const users = {
    admin: { id: 'admin', name: 'Admin', admin: true, groups: ['ml-eng'] },
  };
  const hub = await startTestHub(t, { users, storeFile });

  // 1. Outbound TV-code pairing from CLI helper + Hub approval
  let seenCode = null;
  const pairAc = new AbortController();
  t.after(() => pairAc.abort());
  const cfgPath = path.join(tmp, 'remote-node.json');
  const pairPromise = pairWithHub({
    hubUrl: hub.baseUrl,
    name: 'gpu-01',
    mode: 'server',
    scope: 'team',
    tags: ['gpu', 'cuda'],
    configPath: cfgPath,
    pollIntervalMs: 80,
    signal: pairAc.signal,
    onCode: ({ code }) => { seenCode = code; },
  });

  await until(() => seenCode, 5000, 'pairing code');
  const inspect = await hub.api(`/api/v2/remote-nodes/pair-code?code=${encodeURIComponent(seenCode)}`, { user: 'admin' });
  assert.equal(inspect.status, 200);
  assert.equal(inspect.data.pending.name, 'gpu-01');
  assert.equal(inspect.data.pending.mode, 'server');

  const approve = await hub.api('/api/v2/remote-nodes/pair/approve', {
    method: 'POST',
    user: 'admin',
    body: { code: seenCode, scope: 'team', groups: ['ml-eng'], allowEveryone: false, name: 'gpu-01' },
  });
  assert.equal(approve.status, 200);
  assert.ok(approve.data.node && approve.data.node.id);
  assert.equal(approve.data.node.scope, 'team');
  assert.equal(approve.data.node.token, undefined, 'Approve response must never expose plaintext node token');
  assert.equal(approve.data.node.tokenHash, undefined, 'Approve response must never expose tokenHash');

  const paired = await pairPromise;
  assert.ok(paired.token && paired.token.startsWith('chn_'));
  assert.equal(paired.nodeId, approve.data.node.id);

  // Verify Hub registry on disk hashes the token & never stores plaintext!
  const rawStore = fs.readFileSync(storeFile, 'utf8');
  assert.equal(rawStore.includes(paired.token), false, 'Hub disk store must NEVER contain plaintext chn_ token');
  assert.match(rawStore, /"tokenHash": "[a-f0-9]{64}"/);
  if (process.platform !== 'win32') {
    const mode = fs.statSync(storeFile).mode & 0o777;
    assert.equal(mode, 0o600);
  }

  // 2. Start real RemoteHandsAgent wrapping the REAL v2/hands/worker.js
  const agent = new RemoteHandsAgent({
    hubUrl: hub.baseUrl,
    token: paired.token,
    nodeId: paired.nodeId,
    name: 'gpu-01',
    mode: 'server',
    tags: ['gpu', 'nvidia-4090'],
    workerEnv: {
      ...process.env,
      CHATTERING_MOCK_GPUS: JSON.stringify([{ name: 'NVIDIA GeForce RTX 4090', vramMB: 24576, driverVersion: '550.54' }]),
    },
    reconnectBaseMs: 100,
    reconnectMaxMs: 500,
    log: () => {},
  });
  t.after(() => agent.stop());
  await agent.start();

  const adminIdentity = makeIdentity(users.admin);
  await until(() => {
    const node = hub.registry.getNodeFor(adminIdentity, paired.nodeId);
    return node && node.status === 'online';
  }, 10000, 'remote-agent online');

  // Verify hardware & GPU advertisement via Hub HTTP API
  const detail = await hub.api(`/api/v2/remote-nodes/${encodeURIComponent(paired.nodeId)}`, { user: 'admin' });
  assert.equal(detail.status, 200);
  assert.equal(detail.data.node.status, 'online');
  assert.equal(detail.data.node.hardware.gpus[0].name, 'NVIDIA GeForce RTX 4090');
  assert.equal(detail.data.node.hardware.gpus[0].vramMB, 24576);
  assert.ok(detail.data.node.tags.includes('gpu'));

  // 3. Execute REAL file operations through RemoteHandsClient -> WebSocket -> RemoteHandsAgent -> real worker.js!
  const { client } = hub.registry.getAuthorizedClient(adminIdentity, paired.nodeId);
  const listed = await client.call('filesList', [workDir, '', { scope: 'cwd' }]);
  const entries = Array.isArray(listed) ? listed : listed.entries;
  assert.ok(Array.isArray(entries) && entries.some(e => e.name === 'hello.txt'));

  const read1 = await client.call('filesRead', [workDir, 'hello.txt', { scope: 'cwd' }]);
  assert.match(read1.content || '', /hello from remote gpu box/);

  await client.call('filesWrite', [workDir, 'output.txt', 'written over outbound ws\n', { scope: 'cwd' }]);
  assert.equal(fs.readFileSync(path.join(workDir, 'output.txt'), 'utf8'), 'written over outbound ws\n');
});

test('Coordinator streaming turn, abort, DelegationManager routing, disconnect/reconnect, and local pause switch', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-m5-coord-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const workDir = path.join(tmp, 'proj');
  fs.mkdirSync(workDir, { recursive: true });
  const { scriptPath, specsFile } = createFixtureWorkerScript(tmp);
  const controlSock = path.join(tmp, 'node.sock');

  const users = {
    alice: { id: 'alice', name: 'Alice', admin: true, groups: ['ml-eng'] },
  };
  const hub = await startTestHub(t, { users, storeFile: null });

  // Enroll node directly through pairing API
  const start = await hub.api('/api/v2/remote-hands/pair', {
    method: 'POST',
    body: { name: 'gpu-train-02', mode: 'server', requestedScope: 'team', tags: ['gpu'] },
  });
  assert.equal(start.status, 200);
  const approved = await hub.api('/api/v2/remote-nodes/pair/approve', {
    method: 'POST',
    user: 'alice',
    body: { code: start.data.code, decision: 'approve', scope: 'team', groups: ['ml-eng'], allowEveryone: false },
  });
  assert.equal(approved.status, 200);
  const polled = await hub.api('/api/v2/remote-hands/pair/poll', {
    method: 'POST',
    body: { pairing: start.data.pairing },
  });
  assert.equal(polled.data.state, 'enrolled');
  const nodeId = polled.data.nodeId;
  const token = polled.data.token;

  // Verify second poll cannot retrieve token twice!
  const polledAgain = await hub.api('/api/v2/remote-hands/pair/poll', {
    method: 'POST',
    body: { pairing: start.data.pairing },
  });
  assert.notEqual(polledAgain.data.token, token);

  const aliceId = makeIdentity(users.alice);
  const agent = new RemoteHandsAgent({
    hubUrl: hub.baseUrl,
    token,
    nodeId,
    name: 'gpu-train-02',
    mode: 'server',
    workerPath: scriptPath,
    controlSocketPath: controlSock,
    reconnectBaseMs: 80,
    reconnectMaxMs: 250,
    log: () => {},
  });
  t.after(() => agent.stop());
  await agent.start();
  await until(() => hub.registry.getNodeFor(aliceId, nodeId)?.status === 'online', 10000, 'fixture agent online');

  // Wire AgentCoordinator + DelegationManager with resolveHands pointing to RemoteHandsRegistry
  const nb = new MasterNotebook(':memory:');
  t.after(() => nb.close());
  const localHandsStub = {
    async call() { return []; },
    async startRun() { throw new Error('Should not hit local hands for remote target'); },
    async abortRun() { return { ok: false }; },
    async respondApproval() { return { ok: false }; },
  };
  const coord = new AgentCoordinator({
    notebook: nb,
    hands: localHandsStub,
    chatteringPort: 7433,
    chatteringToken: 'super-secret-hub-token-must-never-leak',
    resolveHands: (executionTarget, { identity }) => {
      if (executionTarget && executionTarget.kind === 'remote-node') {
        return hub.registry.getAuthorizedClient(identity || aliceId, executionTarget.nodeId).client;
      }
      return localHandsStub;
    },
  });
  const delMgr = new DelegationManager({ notebook: nb, coordinator: coord });

  // 1. Live streaming turn through AgentCoordinator -> RemoteHandsClient -> WS -> RemoteHandsAgent -> fixture worker
  const remoteTarget = { kind: 'remote-node', nodeId, cwd: workDir };
  const conv = nb.createConversation({
    title: 'GPU Run',
    cwd: workDir,
    meta: { executionTarget: remoteTarget },
  });
  const sent = await coord.sendMessage(conv.id, {
    text: 'Run nvidia-smi on remote box',
    accessMode: 'full',
    executionTarget: remoteTarget,
    identity: aliceId,
    targets: [{ agentId: 'claude', modelId: 'claude-sonnet-4-6' }],
  });
  const asstId = sent.assistantNodes[0].id;
  await until(() => nb.getNode(asstId)?.status === 'completed', 10000, 'remote turn completion');

  const completedNode = nb.getNode(asstId);
  assert.match(completedNode.text, /Remote reply from/);
  assert.ok(completedNode.blocks.some(b => b.kind === 'tool' && b.name === 'bash' && b.output === 'RTX 4090 OK'));
  assert.ok(completedNode.blocks.some(b => b.kind === 'thinking'));

  // Verify Hub-local chatteringToken/chatteringPort were STRIPPED before crossing the wire!
  const specs = fs.readFileSync(specsFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(specs.length, 1);
  assert.equal(specs[0].chatteringToken, undefined, 'Hub token must never be sent to remote node');
  assert.equal(specs[0].chatteringPort, undefined, 'Hub port must never be sent to remote node');

  // Verify native session binding used remote:<nodeId> scope (isolated from local bindings)
  const remoteBinding = nb.getNativeBinding(conv.id, 'claude', 'default', asstId, { osAccount: `remote:${nodeId}` });
  assert.equal(remoteBinding && remoteBinding.nativeSessionId, 'remote-sess-42');
  assert.equal(remoteBinding && remoteBinding.osAccount, `remote:${nodeId}`);
  const localBinding = nb.getNativeBinding(conv.id, 'claude', 'default', asstId, { osAccount: 'local' });
  assert.equal(localBinding, null);

  // 2. Mid-turn abort over WebSocket
  const slowSent = await coord.sendMessage(conv.id, {
    text: 'SLOW_RUN please wait',
    accessMode: 'full',
    executionTarget: remoteTarget,
    identity: aliceId,
    targets: [{ agentId: 'claude', modelId: 'claude-sonnet-4-6' }],
  });
  const slowAsstId = slowSent.assistantNodes[0].id;
  await until(() => (nb.getNode(slowAsstId)?.text || '').includes('Working on remote GPU'), 5000, 'slow turn streaming');
  await coord.stopConversation(conv.id);
  await until(() => nb.getNode(slowAsstId)?.status === 'cancelled', 5000, 'slow turn cancelled');

  // 3. Delegation routing to remote node via DelegationManager
  const spawned = await delMgr.spawnDelegation({
    parentConversationId: conv.id,
    title: 'Train small model on GPU',
    prompt: 'Evaluate loss',
    agent: 'claude',
    model: 'claude-sonnet-4-6',
    executionTarget: remoteTarget,
    identity: aliceId,
    coordinator: coord,
  });
  const delTarget = (spawned.delegation.meta && spawned.delegation.meta.executionTarget) || spawned.delegation.executionTarget;
  assert.equal(delTarget.kind, 'remote-node');
  assert.equal(delTarget.nodeId, nodeId);
  const childConv = nb.getConversation(spawned.delegation.childConversationId);
  assert.deepEqual(childConv.meta.executionTarget, remoteTarget);
  await until(() => {
    const d = nb.getDelegation(spawned.delegation.id);
    return d && d.status === 'completed';
  }, 10000, 'remote delegation completion');

  // 4. Local Pause control socket (pause -> rejects runs -> resume -> works again)
  const pauseRes = await sendControlCommand('pause', controlSock);
  assert.equal(pauseRes.ok, true);
  assert.equal(pauseRes.paused, true);
  await until(() => hub.registry.getNodeFor(aliceId, nodeId)?.status === 'paused', 5000, 'hub reflects local pause');

  const { client } = hub.registry.getAuthorizedClient(aliceId, nodeId);
  await assert.rejects(
    client.startRun({ runId: 'run_while_paused', agentId: 'claude', prompt: 'hi', cwd: workDir }, { onEvent: () => {}, onDone: () => {}, onError: () => {} }),
    err => err.code === 'NODE_PAUSED' && err.status === 409,
  );

  const resumeRes = await sendControlCommand('resume', controlSock);
  assert.equal(resumeRes.ok, true);
  assert.equal(resumeRes.paused, false);
  await until(() => hub.registry.getNodeFor(aliceId, nodeId)?.status === 'online', 5000, 'hub reflects local resume');

  // 5. Disconnect mid-run -> fails cleanly without hanging -> automatic reconnect restores node!
  const dropSent = await coord.sendMessage(conv.id, {
    text: 'SLOW_RUN drop connection',
    accessMode: 'full',
    executionTarget: remoteTarget,
    identity: aliceId,
    targets: [{ agentId: 'claude', modelId: 'claude-sonnet-4-6' }],
  });
  const dropAsstId = dropSent.assistantNodes[0].id;
  await until(() => (nb.getNode(dropAsstId)?.text || '').includes('Working on remote GPU'), 5000, 'drop turn active');

  // Drop the live WS from the agent side (simulating Wi-Fi drop / lid close!)
  agent.ws.close(3001, 'simulated network drop');

  // Active turn must fail cleanly (not hang forever!)
  await until(() => nb.getNode(dropAsstId)?.status === 'failed', 5000, 'turn failed on disconnect');
  // Agent automatically reconnects with backoff
  await until(() => hub.registry.getNodeFor(aliceId, nodeId)?.status === 'online', 8000, 'automatic reconnect');

  const afterReconnect = await hub.registry.getAuthorizedClient(aliceId, nodeId).client.call('discover', []);
  assert.ok(Array.isArray(afterReconnect) && afterReconnect.length === 1);
});

test('CLI chattering-node.js prints help cleanly', () => {
  const out = execFileSync(process.execPath, [path.join(ROOT, 'chattering-node.js'), '--help'], { encoding: 'utf8' });
  assert.match(out, /chattering node pair/);
  assert.match(out, /--allow-dir/);
  assert.match(out, /--max-access/);
});

test('Real server.js E2E: static assets, before-sign-in pairing, WS upgrade, remote files/read, and chn_ token rejection on user APIs', { timeout: 30000 }, async t => {
  const s = net.createServer();
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  const port = s.address().port;
  await new Promise(r => s.close(r));

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-m5-real-srv-'));
  const workDir = path.join(home, 'remote-proj');
  fs.mkdirSync(workDir, { recursive: true });
  fs.writeFileSync(path.join(workDir, 'readme.txt'), 'served via real server.js remote bridge\n', 'utf8');

  const { homeEnv } = require('../../test/helpers/home-env.js');
  const { scriptPath } = createFixtureWorkerScript(home);
  const cleanEnv = { ...process.env };
  delete cleanEnv.CHATTERING_DELEGATION;
  delete cleanEnv.CHATTERING_CONV_ID;
  delete cleanEnv.CHATTERING_NODE_ID;
  delete cleanEnv.CHATTERING_SESSION;

  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...cleanEnv,
      ...homeEnv(home),
      PORT: String(port),
      CHATTERING_HOST: '127.0.0.1',
      CHATTERING_LAN: '0',
      CHATTERING_PUBLIC_URL: '',
      CHATTERING_TLS_PORT: '0',
      CHATTERING_PREVIEW_PORT: '0',
      CHATTERING_NO_WATCH: '1',
      CHATTERING_NO_LEDGER: '1',
      CHATTERING_NO_SYNC: '1',
      CHATTERING_DISABLE_DELEGATION_CALLBACKS: '1',
      CHATTERING_TOKEN: 'owner-e2e-tok',
      CHATTERING_REMOTE_HANDS_FILE: path.join(home, 'remote-hands-nodes.json'),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let srvLog = '';
  child.stdout.on('data', d => { srvLog += d; });
  child.stderr.on('data', d => { srvLog += d; });

  t.after(async () => {
    try { child.kill('SIGTERM'); } catch {}
    await wait(250);
    try { child.kill('SIGKILL'); } catch {}
    fs.rmSync(home, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${port}`;
  const ownerHdrs = { Authorization: 'Bearer owner-e2e-tok' };
  try {
    await until(async () => {
      try {
        const r = await fetch(`${base}/api/v2/health`, { headers: ownerHdrs });
        return r.ok;
      } catch { return false; }
    }, 15000, 'real server.js ready');
  } catch (e) {
    throw new Error(`${e.message}\n--- server.js log ---\n${srvLog.slice(-2000)}`);
  }

  // 1. Static assets served from real server.js
  const jsRes = await fetch(`${base}/v2/ui/remote-nodes-ui.js`, { headers: ownerHdrs });
  assert.equal(jsRes.status, 200);
  const cssRes = await fetch(`${base}/v2/ui/remote-nodes-ui.css`, { headers: ownerHdrs });
  assert.equal(cssRes.status, 200);

  // 2. Unauthenticated outbound pairing before sign-in
  const pStart = await fetch(`${base}/api/v2/remote-hands/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'real-srv-gpu', mode: 'server', requestedScope: 'team', tags: ['gpu'] }),
  }).then(r => r.json());
  assert.ok(pStart.code && pStart.pairing);

  // 3. Owner approves via real server.js
  const pApprove = await fetch(`${base}/api/v2/remote-nodes/pair/approve`, {
    method: 'POST',
    headers: { ...ownerHdrs, 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: pStart.code, scope: 'team', allowEveryone: true, name: 'real-srv-gpu' }),
  });
  assert.equal(pApprove.status, 200);
  const approveData = await pApprove.json();
  const nodeId = approveData.node.id;

  const pPoll = await fetch(`${base}/api/v2/remote-hands/pair/poll`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pairing: pStart.pairing }),
  }).then(r => r.json());
  assert.equal(pPoll.state, 'enrolled');
  assert.ok(pPoll.token && pPoll.token.startsWith('chn_'));

  // 4. Node bearer token MUST be rejected (401) on normal real server.js user routes!
  const tokSettings = await fetch(`${base}/api/settings`, {
    headers: { Authorization: `Bearer ${pPoll.token}` },
  });
  assert.equal(tokSettings.status, 401);
  const tokNodes = await fetch(`${base}/api/v2/remote-nodes`, {
    headers: { Authorization: `Bearer ${pPoll.token}` },
  });
  assert.equal(tokNodes.status, 401);

  // 5. Real outbound WebSocket connection to real server.js + remote file read through v1-bridge
  const agent = new RemoteHandsAgent({
    hubUrl: base,
    token: pPoll.token,
    nodeId,
    name: 'real-srv-gpu',
    mode: 'server',
    workerPath: scriptPath,
    log: () => {},
  });
  t.after(() => agent.stop());
  await agent.start();

  await until(async () => {
    const res = await fetch(`${base}/api/v2/remote-nodes`, { headers: ownerHdrs }).then(r => r.json());
    const hit = (res.nodes || []).find(n => n.id === nodeId);
    return hit && hit.status === 'online';
  }, 10000, 'node online on real server.js');

  const fileRes = await fetch(
    `${base}/api/v2/files/read?nodeId=${encodeURIComponent(nodeId)}&cwd=${encodeURIComponent(workDir)}&path=readme.txt`,
    { headers: ownerHdrs },
  );
  assert.equal(fileRes.status, 200);
  const fileData = await fileRes.json();
  assert.match(fileData.file.content, /served via real server\.js remote bridge/);
});
