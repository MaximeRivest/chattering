'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');

const { MasterNotebook } = require('../../v2/brain/notebook.js');
const { AgentCoordinator } = require('../../v2/brain/coordinator.js');
const { createV2Server } = require('../../v2/brain/server.js');
const { createV2Bridge } = require('../../v2/brain/v1-bridge.js');
const { ComputeGraphStore } = require('../store.js');
const { ComputeGraphManager } = require('../manager.js');
const { HandsClient } = require('../../v2/brain/hands-client.js');

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function makeTempGitRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-mgr-repo-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  git(['init', '-b', 'main'], dir);
  git(['config', 'user.email', 'test@chattering.local'], dir);
  git(['config', 'user.name', 'Test User'], dir);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo-app', version: '1.0.0' }, null, 2));
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/index.js'), 'module.exports = {};\n');
  git(['add', '-A'], dir);
  git(['commit', '-m', 'init'], dir);
  return dir;
}

function httpJson(port, method, urlPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: urlPath,
      headers: {
        ...(payload != null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...headers,
      },
    }, res => {
      let data = '';
      res.on('data', d => { data += d; });
      res.on('end', () => {
        let parsed = null;
        try { parsed = JSON.parse(data); } catch { parsed = data; }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    if (payload != null) req.end(payload);
    else req.end();
  });
}

function mockBridgeReq(method, url, body = null) {
  const listeners = {};
  const payload = body == null ? '' : JSON.stringify(body);
  const req = {
    method,
    url,
    headers: { host: '127.0.0.1:7433', 'content-type': 'application/json' },
    on(ev, fn) {
      listeners[ev] = listeners[ev] || [];
      listeners[ev].push(fn);
      if (ev === 'end') {
        setImmediate(() => {
          if (payload) for (const f of (listeners.data || [])) f(Buffer.from(payload));
          fn();
        });
      }
      return req;
    },
  };
  let status = 200;
  const hdrs = {};
  let resolveDone;
  const done = new Promise(r => { resolveDone = r; });
  const res = {
    writableEnded: false,
    writeHead(s, h) { status = s; Object.assign(hdrs, h || {}); },
    setHeader(k, v) { hdrs[k] = v; },
    on() {},
    end(buf) {
      res.writableEnded = true;
      const text = buf ? buf.toString('utf8') : '';
      let parsed = null;
      try { parsed = JSON.parse(text); } catch { parsed = text; }
      resolveDone({ status, headers: hdrs, body: parsed });
    },
  };
  return { req, res, done };
}

test('store: hub-own CAS blob spillover (>32KB) and crash recovery survive SQLite reopen', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-store-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dbPath = path.join(dir, 'v2-notebook.db');

  const nb1 = new MasterNotebook(dbPath);
  const store1 = new ComputeGraphStore(nb1.db, { dbPath });
  const cas1 = store1.createPersistentCas();

  const run1 = store1.createRun({ id: 'run_running', goal: 'Active run', status: 'running' });
  const run2 = store1.createRun({ id: 'run_gate', goal: 'Paused gate run', status: 'paused_gate', pauseAtGate: true });
  const run3 = store1.createRun({ id: 'run_done', goal: 'Done run', status: 'completed' });
  assert.equal(run1.status, 'running');
  assert.equal(run2.status, 'paused_gate');
  assert.equal(run3.status, 'completed');

  const bigPayload = { note: 'huge', blob: 'X'.repeat(48 * 1024) };
  store1.upsertNode('run_running', { nodeId: 'n1', status: 'running', output: bigPayload });
  store1.upsertNode('run_gate', { nodeId: 'vision_plan', status: 'paused_gate' });
  const art = store1.recordArtifact({ runId: 'run_running', nodeId: 'n1', name: 'big_art', payload: bigPayload });
  assert.equal(art.spilled, true, 'payload >32KB must spill to hub-own blob file');

  cas1.putAction('act_big', { output: bigPayload, meta: { tag: 'v1' } });
  const rawNodeRow = nb1.db.prepare("SELECT output_inline, output_blob_digest FROM cg_nodes WHERE run_id = 'run_running' AND node_id = 'n1'").get();
  assert.equal(rawNodeRow.output_inline, null);
  assert.ok(rawNodeRow.output_blob_digest);
  nb1.close();

  // Reopen fresh SQLite & trigger MasterNotebook.recoverInterruptedRuns()
  const nb2 = new MasterNotebook(dbPath);
  t.after(() => nb2.close());
  nb2.recoverInterruptedRuns();

  const store2 = new ComputeGraphStore(nb2.db, { dbPath });
  const cas2 = store2.createPersistentCas();

  assert.equal(store2.getRun('run_running').status, 'interrupted');
  assert.equal(store2.getNode('run_running', 'n1').status, 'interrupted');
  assert.equal(store2.getRun('run_gate').status, 'paused_gate', 'paused_gate must stay quiescent across restarts');
  assert.equal(store2.getNode('run_gate', 'vision_plan').status, 'paused_gate');
  assert.equal(store2.getRun('run_done').status, 'completed');

  // Verify spilled blobs read back identically after reopen
  assert.deepEqual(store2.getNode('run_running', 'n1', { includeOutputs: true }).output, bigPayload);
  assert.deepEqual(store2.getLatestArtifact('run_running', 'n1', 'big_art').payload, bigPayload);
  const hit = cas2.getAction('act_big');
  assert.ok(hit);
  assert.deepEqual(hit.value, bigPayload);
  assert.equal(cas2.stats().hits, 1);
});

test('end-to-end real git + real Hands worker + real HTTP /api/v2/graphs/*: in-turn preflight, parallel worktree build, verify, cg_present, and safe Apply', async t => {
  const repoDir = makeTempGitRepo(t);
  const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-e2e-db-'));
  t.after(() => fs.rmSync(dbDir, { recursive: true, force: true }));

  const notebook = new MasterNotebook(path.join(dbDir, 'v2-notebook.db'));
  t.after(() => notebook.close());

  // Real Hands worker process for all cg* git/harvest/worktree/verifier/apply ops,
  // with a fast deterministic stub for `discover` & `startRun` so we test the real
  // AgentCoordinator + MasterNotebook + SQLite + Git worktree pipeline without network!
  const realHands = new HandsClient({ env: process.env });
  await realHands.start();
  t.after(() => realHands.close());

  const fakeDescriptors = [
    {
      agentId: 'claude',
      id: 'claude',
      account: 'default',
      accountLabel: 'Claude',
      available: true,
      defaultModelId: 'claude-opus-4-6',
      models: [{ id: 'claude-opus-4-6', name: 'Claude Opus' }],
      capabilities: {
        look: { state: 'supported' },
        full: { state: 'supported' },
        nativeFork: { state: 'supported' },
        webSearch: { state: 'supported' },
      },
    },
  ];

  let serverPort = 0;
  let preflightRejectedInTurn = false;

  const hybridHands = {
    async call(op, args = [], timeoutMs = null) {
      if (op === 'discover') return fakeDescriptors;
      if (op === 'projectMemory') return null;
      return realHands.call(op, args, timeoutMs);
    },
    startRun(req, { onEvent, onDone, onError }) {
      const { runId, cwd, cgRunId, cgNodeId } = req;
      setImmediate(async () => {
        try {
          if (cgNodeId === 'vision_plan') {
            // 1. First submit a BAD plan using uninstalled `pytest` -> verify HTTP 422 in-turn Static Preflight!
            const badRes = await httpJson(serverPort, 'POST', `/api/v2/graphs/runs/${encodeURIComponent(cgRunId)}/artifacts`, {
              nodeId: cgNodeId,
              name: 'vision_plan',
              payload: {
                core_bet: 'Build two independent math and formatting modules with tests.',
                load_bearing: ['Pure zero-dep math and formatting functions'],
                non_goals: ['No external npm packages'],
                checks: [{ id: 'py', description: 'Bad pytest check', command: 'pytest -q' }],
                tasks: [{ id: 'math_mod', title: 'Math', kind: 'agent', role: 'implement', writeAllowlist: ['src/math.js'], prompt: 'Write src/math.js' }],
              },
            });
            if (badRes.status === 422 && /pytest/i.test(String(badRes.body && badRes.body.error))) {
              preflightRejectedInTurn = true;
            }

            // 2. Self-heal in-turn and submit the valid parallel disjoint plan!
            const goodPlan = {
              core_bet: 'Build disjoint math and format modules in parallel and verify via node.',
              load_bearing: ['Disjoint parallel worktrees for math and fmt', 'Real node assertion verification'],
              non_goals: ['No third-party dependencies'],
              assumptions_and_tradeoffs: ['Pure CommonJS modules matching existing package'],
              checks: [
                {
                  id: 'smoke',
                  description: 'Verify both modules work together',
                  command: 'node -e "const m=require(\'./src/math.js\'); const f=require(\'./src/fmt.js\'); if (f.label(m.add(2,3)) !== \'sum=5\') process.exit(1);"',
                },
              ],
              tasks: [
                { id: 'math_mod', title: 'Build Math Module', kind: 'agent', role: 'implement', writeAllowlist: ['src/math.js'], prompt: 'Create src/math.js exporting add(a,b).' },
                { id: 'fmt_mod', title: 'Build Format Module', kind: 'agent', role: 'implement', writeAllowlist: ['src/fmt.js'], prompt: 'Create src/fmt.js exporting label(n).' },
              ],
            };
            const okRes = await httpJson(serverPort, 'POST', `/api/v2/graphs/runs/${encodeURIComponent(cgRunId)}/artifacts`, {
              nodeId: cgNodeId,
              name: 'vision_plan',
              payload: goodPlan,
            });
            assert.equal(okRes.status, 200, JSON.stringify(okRes.body));
            onEvent({ kind: 'text_delta', delta: 'Submitted verified vision_plan.' });
            onEvent({ kind: 'usage', usage: { inputTokens: 200, outputTokens: 80, costUsd: 0.05 } });
            onDone({});
            return;
          }

          if (cgNodeId === 'math_mod') {
            fs.writeFileSync(path.join(cwd, 'src/math.js'), 'exports.add = (a, b) => a + b;\n');
            await httpJson(serverPort, 'POST', `/api/v2/graphs/runs/${encodeURIComponent(cgRunId)}/artifacts`, {
              nodeId: cgNodeId,
              name: 'task_result',
              payload: {
                summary: 'Added src/math.js with add(a,b).',
                files_changed: ['src/math.js'],
                checks_run: [{ command: 'node --check src/math.js', passed: true }],
              },
            });
            onEvent({ kind: 'text_delta', delta: 'Built src/math.js.' });
            onEvent({ kind: 'usage', usage: { inputTokens: 150, outputTokens: 50, costUsd: 0.03 } });
            onDone({});
            return;
          }

          if (cgNodeId === 'fmt_mod') {
            fs.writeFileSync(path.join(cwd, 'src/fmt.js'), 'exports.label = n => `sum=${n}`;\n');
            await httpJson(serverPort, 'POST', `/api/v2/graphs/runs/${encodeURIComponent(cgRunId)}/artifacts`, {
              nodeId: cgNodeId,
              name: 'task_result',
              payload: {
                summary: 'Added src/fmt.js with label(n).',
                files_changed: ['src/fmt.js'],
                checks_run: [{ command: 'node --check src/fmt.js', passed: true }],
              },
            });
            onEvent({ kind: 'text_delta', delta: 'Built src/fmt.js.' });
            onEvent({ kind: 'usage', usage: { inputTokens: 150, outputTokens: 50, costUsd: 0.03 } });
            onDone({});
            return;
          }

          onDone({});
        } catch (err) {
          onError(err);
        }
      });
      return { runId };
    },
    abortRun() { return Promise.resolve({ ok: true }); },
    close() {},
  };

  const coordinator = new AgentCoordinator({ notebook, hands: hybridHands });
  let aiProgramCalls = [];
  const v2 = createV2Server({
    notebook,
    hands: hybridHands,
    coordinator,
    runAiProgram: async (name, inputs) => {
      aiProgramCalls.push({ name, inputs });
      return {
        outputs: {
          headline: 'Built and verified src/math.js and src/fmt.js in parallel.',
          what_changed: ['Added src/math.js', 'Added src/fmt.js'],
          verification: ['[PASS] smoke: node assertion exited 0'],
          tradeoffs_and_limits: ['CommonJS exports only'],
        },
        response: { usage: { costUsd: 0.01 } },
      };
    },
  });

  await new Promise(resolve => v2.server.listen(0, '127.0.0.1', resolve));
  serverPort = v2.server.address().port;
  t.after(() => v2.close());

  const parentConv = notebook.createConversation({ title: 'Build math & fmt', cwd: repoDir, projectId: 'demo-app' });

  const startRes = await httpJson(serverPort, 'POST', '/api/v2/graphs/runs', {
    goal: 'Build a small helper module pair (math + fmt)',
    conversationId: parentConv.id,
    cwd: repoDir,
    sizing: 'light',
  });
  assert.equal(startRes.status, 201, JSON.stringify(startRes.body));
  const runId = startRes.body.run.id;

  // Wait for completion
  await v2.graphs.waitForRun(runId);

  const detailRes = await httpJson(serverPort, 'GET', `/api/v2/graphs/runs/${encodeURIComponent(runId)}`);
  assert.equal(detailRes.status, 200);
  const { run, nodes } = detailRes.body;

  assert.equal(preflightRejectedInTurn, true, 'Static Preflight must reject uninstalled pytest IN-TURN via HTTP 422');
  assert.equal(run.status, 'completed', `Expected completed, got ${run.status}: ${run.errorText}`);
  assert.equal(aiProgramCalls.length, 1);
  assert.equal(aiProgramCalls[0].name, 'cg_present');
  assert.equal(run.delivery.headline, 'Built and verified src/math.js and src/fmt.js in parallel.');

  // Every agent node has a real backing v2 conversation + inspectable contextManifest
  const mathNode = nodes.find(n => n.nodeId === 'math_mod');
  const fmtNode = nodes.find(n => n.nodeId === 'fmt_mod');
  assert.ok(mathNode && mathNode.childConversationId);
  assert.ok(fmtNode && fmtNode.childConversationId);
  assert.ok(notebook.getConversation(mathNode.childConversationId));
  assert.equal(
    mathNode.contextManifest.prefixDigest,
    fmtNode.contextManifest.prefixDigest,
    'Parallel siblings must share byte-identical prefixDigest for provider KV-cache hits'
  );

  // Parent conversation snapshot exposes computeGraphs summary
  const convSnap = notebook.getConversationSnapshot(parentConv.id);
  assert.equal(convSnap.computeGraphs.length, 1);
  assert.equal(convSnap.computeGraphs[0].id, runId);

  // Target repo working tree is STILL 100% clean until explicit Apply!
  assert.equal(git(['status', '--porcelain'], repoDir), '');
  assert.equal(fs.existsSync(path.join(repoDir, 'src/math.js')), false);

  // Dirty-worktree safety check: uncommitted edit blocks Apply with 409 DIRTY_WORKTREE
  fs.writeFileSync(path.join(repoDir, 'UNTRACKED.txt'), 'wip\n');
  const dirtyApply = await httpJson(serverPort, 'POST', `/api/v2/graphs/runs/${encodeURIComponent(runId)}/apply`, {});
  assert.equal(dirtyApply.status, 409);
  assert.equal(dirtyApply.body.code, 'DIRTY_WORKTREE');
  fs.unlinkSync(path.join(repoDir, 'UNTRACKED.txt'));

  // Clean explicit Apply stages both merged files cleanly!
  const applyRes = await httpJson(serverPort, 'POST', `/api/v2/graphs/runs/${encodeURIComponent(runId)}/apply`, {});
  assert.equal(applyRes.status, 200, JSON.stringify(applyRes.body));
  assert.equal(applyRes.body.apply.applied, true);
  assert.equal(fs.existsSync(path.join(repoDir, 'src/math.js')), true);
  assert.equal(fs.existsSync(path.join(repoDir, 'src/fmt.js')), true);

  // Coalescing check: timeline_events should have at most 1 graph_run_updated row for this runId
  const runEvtCount = notebook.db.prepare(
    "SELECT COUNT(*) AS cnt FROM timeline_events WHERE type = 'graph_run_updated'"
  ).get().cnt;
  assert.equal(runEvtCount, 1, 'graph_run_updated events must coalesce in timeline_events');
});

test('pauseAtGate + server restart rehydration + user edited visionPlan + crash-resume without duplicate work', async t => {
  const repoDir = makeTempGitRepo(t);
  const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-resume-db-'));
  t.after(() => fs.rmSync(dbDir, { recursive: true, force: true }));
  const dbPath = path.join(dbDir, 'v2-notebook.db');

  const realHands = new HandsClient({ env: process.env });
  await realHands.start();
  t.after(() => realHands.close());

  const descriptors = [{
    agentId: 'claude', id: 'claude', account: 'default', available: true,
    defaultModelId: 'claude-opus-4-6', models: [{ id: 'claude-opus-4-6' }],
    capabilities: { look: { state: 'supported' }, full: { state: 'supported' } },
  }];

  const runsExecuted = [];
  const makeHands = () => ({
    call: (op, args, ms) => (op === 'discover' ? Promise.resolve(descriptors) : realHands.call(op, args, ms)),
    startRun(req, { onEvent, onDone }) {
      runsExecuted.push(req.cgNodeId);
      setImmediate(() => {
        if (req.cgNodeId === 'vision_plan') {
          const plan = {
            core_bet: 'Create initial file a.js and verify it.',
            load_bearing: ['Write src/a.js cleanly'],
            non_goals: ['No extra files'],
            checks: [{ id: 'chk', description: 'Check a.js', command: 'node -e "require(\'./src/a.js\')"' }],
            tasks: [{ id: 'task_a', title: 'Write A', kind: 'agent', role: 'implement', writeAllowlist: ['src/a.js'], prompt: 'Create src/a.js' }],
          };
          onEvent({ kind: 'text_delta', delta: '```json\n' + JSON.stringify(plan) + '\n```' });
          onDone({});
        } else if (req.cgNodeId === 'task_b') {
          fs.writeFileSync(path.join(req.cwd, 'src/b.js'), 'module.exports = 42;\n');
          onEvent({ kind: 'text_delta', delta: 'Created src/b.js.' });
          onDone({});
        } else {
          onDone({});
        }
      });
      return { runId: req.runId };
    },
    abortRun: () => Promise.resolve({ ok: true }),
    close() {},
  });

  // Instance 1: start with pauseAtGate=true -> hits paused_gate -> shut down server!
  const nb1 = new MasterNotebook(dbPath);
  const mgr1 = new ComputeGraphManager({ notebook: nb1 });
  const hands1 = makeHands();
  const coord1 = new AgentCoordinator({ notebook: nb1, hands: hands1 });

  const started = await mgr1.startRun({
    goal: 'Build a small helper file',
    cwd: repoDir,
    sizing: 'light',
    pauseAtGate: true,
    coordinator: coord1,
    hands: hands1,
  });
  const runId = started.run.id;
  await mgr1.waitForRun(runId);
  assert.equal(mgr1.getRun(runId).status, 'paused_gate');
  await mgr1.shutdown();
  nb1.close();

  // Instance 2 (fresh restart!): recoverInterruptedRuns leaves paused_gate intact;
  // approve gate with user-edited visionPlan switching task_a -> task_b!
  const nb2 = new MasterNotebook(dbPath);
  t.after(() => nb2.close());
  nb2.recoverInterruptedRuns();
  const mgr2 = new ComputeGraphManager({ notebook: nb2 });
  const hands2 = makeHands();
  const coord2 = new AgentCoordinator({ notebook: nb2, hands: hands2 });

  assert.equal(mgr2.getRun(runId).status, 'paused_gate');
  const editedPlan = {
    core_bet: 'User edited vision: create src/b.js exporting 42 instead.',
    load_bearing: ['Write src/b.js exporting 42'],
    non_goals: ['Do not create src/a.js'],
    checks: [{ id: 'chk_b', description: 'Check b.js exports 42', command: 'node -e "if (require(\'./src/b.js\') !== 42) process.exit(1)"' }],
    tasks: [{ id: 'task_b', title: 'Write B', kind: 'agent', role: 'implement', writeAllowlist: ['src/b.js'], prompt: 'Create src/b.js exporting 42' }],
  };

  await mgr2.approveGate(runId, { patch: { visionPlan: editedPlan } }, {
    coordinator: coord2,
    hands: hands2,
  });
  await mgr2.waitForRun(runId);

  const finalDetail = mgr2.getRunDetail(runId);
  assert.equal(finalDetail.run.status, 'completed', finalDetail.run.errorText || '');
  assert.deepEqual(runsExecuted, ['vision_plan', 'task_b'], 'vision_plan must NOT re-run after restart; only edited task_b executes');
  assert.deepEqual(finalDetail.run.merge.changedFiles, ['src/b.js']);
});

test('v1-bridge multi-account & guest isolation for /api/v2/graphs/* routes and EventBus', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-bridge-acl-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const ownerId = { user: { id: 'u_maxime', name: 'Maxime', role: 'owner' } };
  const lillyId = { user: { id: 'u_lilly', name: 'Lilly', role: 'member' } };
  const guestId = { user: { id: 'u_guest', name: 'Guest', role: 'guest' } };

  const bridge = createV2Bridge({
    dbPath: path.join(dir, 'v2-notebook.db'),
    appDir: path.join(__dirname, '..', '..'),
    isOwnerTier: id => Boolean(id && id.user && id.user.role === 'owner'),
    isGuestUser: id => Boolean(id && id.user && id.user.role === 'guest'),
    principalFor: id => ({
      name: id && id.user && id.user.id === 'u_lilly' ? 'lilly' : '',
      env: process.env,
    }),
    canAccessConversation: (identity, conv) => {
      if (!identity || !identity.user) return false;
      if (identity.user.role === 'owner') return true;
      return String(conv.ownerId || '') === String(identity.user.id);
    },
    resolveProjectName: () => '',
  });
  t.after(() => bridge.close());

  // Seed one private run belonging to Maxime
  const privateRun = bridge.graphs.store.createRun({
    id: 'cgrun_maxime_private',
    ownerId: 'u_maxime',
    ownerAccount: '',
    cwd: '/home/maxime/private-repo',
    goal: 'Private Maxime build',
    status: 'completed',
  });

  // 1. Owner sees it cleanly
  {
    const urlPath = `/api/v2/graphs/runs/${privateRun.id}`;
    const { req, res, done } = mockBridgeReq('GET', urlPath);
    await bridge.handleRequest(req, res, new URL(urlPath, 'http://127.0.0.1:7433'), ownerId);
    const out = await done;
    assert.equal(out.status, 200);
    assert.equal(out.body.run.id, privateRun.id);
  }

  // 2. Lilly (separate account) is strictly forbidden from reading, listing, cancelling, or posting artifacts
  for (const [method, urlPath, body] of [
    ['GET', `/api/v2/graphs/runs/${privateRun.id}`, null],
    ['POST', `/api/v2/graphs/runs/${privateRun.id}/cancel`, {}],
    ['POST', `/api/v2/graphs/runs/${privateRun.id}/artifacts`, { nodeId: 'n1', name: 'task_result', payload: { summary: 'hijack', files_changed: [], checks_run: [] } }],
    ['POST', `/api/v2/graphs/runs/${privateRun.id}/apply`, {}],
  ]) {
    const { req, res, done } = mockBridgeReq(method, urlPath, body);
    await bridge.handleRequest(req, res, new URL(urlPath, 'http://127.0.0.1:7433'), lillyId);
    const out = await done;
    assert.equal(out.status, 403, `${method} ${urlPath} must return 403 for Lilly, got ${out.status}`);
  }
  {
    const urlPath = '/api/v2/graphs/runs';
    const { req, res, done } = mockBridgeReq('GET', urlPath);
    await bridge.handleRequest(req, res, new URL(urlPath, 'http://127.0.0.1:7433'), lillyId);
    const out = await done;
    assert.equal(out.status, 200);
    assert.deepEqual(out.body.runs, [], 'Lilly must not see Maxime private runs in list');
  }

  // 3. Guest cannot launch a Compute Graph outside a shared project
  {
    const urlPath = '/api/v2/graphs/runs';
    const { req, res, done } = mockBridgeReq('POST', urlPath, {
      goal: 'Unauthorized guest build',
      cwd: '',
    });
    await bridge.handleRequest(req, res, new URL(urlPath, 'http://127.0.0.1:7433'), guestId);
    const out = await done;
    assert.equal(out.status, 403);
  }

  // 4. EventBus authorization blocks private graph events from reaching Lilly or Guest
  const authFn = bridge.eventBus.authorizeEvent;
  const fakeEvt = {
    type: 'graph_run_updated',
    payload: { runId: privateRun.id, ownerId: 'u_maxime', ownerAccount: '', projectId: '', cwd: '/home/maxime/private-repo' },
  };
  assert.equal(authFn(ownerId, `cg:${privateRun.id}`, fakeEvt), true);
  assert.equal(authFn(lillyId, `cg:${privateRun.id}`, fakeEvt), false);
  assert.equal(authFn(guestId, `cg:${privateRun.id}`, fakeEvt), false);
});

test('budget-cap failure -> resumeRun with raised/unlimited budget preserves completed nodes with zero re-execution', async t => {
  const repoDir = makeTempGitRepo(t);
  const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-budget-resume-'));
  t.after(() => fs.rmSync(dbDir, { recursive: true, force: true }));
  const dbPath = path.join(dbDir, 'v2-notebook.db');

  const realHands = new HandsClient({ env: process.env });
  await realHands.start();
  t.after(() => realHands.close());

  const descriptors = [{
    agentId: 'claude', id: 'claude', account: 'default', available: true,
    defaultModelId: 'claude-opus-4-6', models: [{ id: 'claude-opus-4-6' }],
    capabilities: { look: { state: 'supported' }, full: { state: 'supported' } },
  }];

  const executedNodes = [];
  const hybridHands = {
    call: (op, args, ms) => (op === 'discover' ? Promise.resolve(descriptors) : realHands.call(op, args, ms)),
    startRun(req, { onEvent, onDone }) {
      executedNodes.push(req.cgNodeId);
      setImmediate(() => {
        if (req.cgNodeId === 'vision_plan') {
          const plan = {
            core_bet: 'Build step1 then step2 sequentially and verify both.',
            load_bearing: ['step1 writes src/s1.js, step2 depends on step1 and writes src/s2.js'],
            non_goals: ['No extra deps'],
            checks: [{ id: 'chk', description: 'Verify s1 and s2', command: 'node -e "if (require(\'./src/s1.js\') + require(\'./src/s2.js\') !== 3) process.exit(1)"' }],
            tasks: [
              { id: 'step1', title: 'Step 1', kind: 'agent', role: 'implement', writeAllowlist: ['src/s1.js'], prompt: 'Write src/s1.js', estimatedCostUsd: 0.2 },
              { id: 'step2', title: 'Step 2', kind: 'agent', role: 'implement', deps: ['step1'], writeAllowlist: ['src/s2.js'], prompt: 'Write src/s2.js', estimatedCostUsd: 0.2 },
            ],
          };
          onEvent({ kind: 'text_delta', delta: '```json\n' + JSON.stringify(plan) + '\n```' });
          onDone({});
        } else if (req.cgNodeId === 'step1') {
          fs.writeFileSync(path.join(req.cwd, 'src/s1.js'), 'module.exports = 1;\n');
          onEvent({ kind: 'text_delta', delta: 'Done step1.' });
          onDone({ usage: { inputTokens: 100, outputTokens: 50, cost: 1.50 } });
        } else if (req.cgNodeId === 'step2') {
          fs.writeFileSync(path.join(req.cwd, 'src/s2.js'), 'module.exports = 2;\n');
          onEvent({ kind: 'text_delta', delta: 'Done step2.' });
          onDone({ usage: { inputTokens: 100, outputTokens: 50, cost: 0.50 } });
        } else {
          onDone({});
        }
      });
      return { runId: req.runId };
    },
    abortRun: () => Promise.resolve({ ok: true }),
    close() {},
  };

  const nb = new MasterNotebook(dbPath);
  t.after(() => nb.close());
  const mgr = new ComputeGraphManager({ notebook: nb });
  const coord = new AgentCoordinator({ notebook: nb, hands: hybridHands });

  // Start with tight $1.00 budget: vision_plan + step1 complete (step1 actual spend = $1.50),
  // then step2 hits the $1.00 budget cap and fails cleanly!
  const started = await mgr.startRun({
    goal: 'Build a small two-step helper',
    cwd: repoDir,
    sizing: 'light',
    maxBudgetUsd: 1.0,
    coordinator: coord,
    hands: hybridHands,
  });
  const runId = started.run.id;
  await mgr.waitForRun(runId);

  const failedDetail = mgr.getRunDetail(runId);
  assert.equal(failedDetail.run.status, 'failed');
  assert.match(failedDetail.run.errorText, /Budget cap/i);
  assert.equal(failedDetail.nodes.find(n => n.nodeId === 'step1').status, 'completed');
  assert.equal(failedDetail.nodes.find(n => n.nodeId === 'step2').status, 'failed');
  assert.deepEqual(executedNodes, ['vision_plan', 'step1']);

  // Now unblock with unlimited budget (`maxBudgetUsd: null`) + `retryFailed: true`!
  await mgr.resumeRun(runId, { coordinator: coord, hands: hybridHands }, { retryFailed: true, maxBudgetUsd: null });
  await mgr.waitForRun(runId);

  const finalDetail = mgr.getRunDetail(runId);
  assert.equal(finalDetail.run.status, 'completed', finalDetail.run.errorText || '');
  assert.deepEqual(executedNodes, ['vision_plan', 'step1', 'step2'], 'Already-completed nodes must NEVER re-run on budget resume');
  assert.deepEqual(finalDetail.run.merge.changedFiles, ['src/s1.js', 'src/s2.js']);
});
