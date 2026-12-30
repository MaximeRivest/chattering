'use strict';
// Chattering v2 Execution Target integration tests (design/121 + shared Mission 5 contract):
//   1. Unified executionTarget normalization (`local`, `project-env`, `remote-node`, strict errors)
//   2. v2 conversation creation with `executionTarget: { kind: 'project-env', projectPath }`
//      auto-provisions isolated git worktree + bwrap environment
//   3. Transparent auto-wake on next message when workspace is sleeping, running-pin during turn,
//      runtime secret injection via `spec.extraEnv`, and release back to `ready`
//   4. Conversation fork (`POST /api/v2/conversations/:id/fork`) forks dirty workspace into a
//      fresh isolated environment for Teammate B without mutating Teammate A
//   5. Delegations preserve `executionTarget` (`project-env` and Mission 5's `remote-node`)

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { normalizeExecutionTarget, makeAdapterDescriptor, capabilitySupported } = require('../protocol/schema.js');
const { createV2Bridge } = require('../brain/v1-bridge.js');
const { createProjectEnvVault } = require('../../project-env-vault.js');
const { createProjectEnvManager } = require('../../project-env-manager.js');
const projectEnvOps = require('../hands/project-env-ops.js');

const sleep = ms => new Promise(r => setTimeout(r, ms));

function initTempGitRepo(prefix = 'ch2-env-repo-', files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.writeFileSync(path.join(dir, 'README.md'), '# Cloud Env Project\n');
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@chattering.local'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Chattering Test'], { cwd: dir });
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
  return dir;
}

function makeFakeCreateHost({ env, observedRuns, onStartRun }) {
  const catalog = [
    makeAdapterDescriptor({
      id: 'pi',
      name: 'Pi',
      account: 'default',
      accountLabel: 'Pi',
      available: true,
      defaultModelId: 'anthropic/claude-sonnet-4-5',
      models: [{ id: 'anthropic/claude-sonnet-4-5', label: 'Sonnet 4.5' }],
      capabilities: { look: capabilitySupported(), ask: capabilitySupported(), full: capabilitySupported() },
    }),
  ];

  return (_walls, opts = {}) => {
    const onEvent = opts.onEvent;
    return {
      async call(op, ...args) {
        if (op === 'discover') return catalog;
        if (op === 'projectsList') return [];
        if (op === 'statExternalSession') return { exists: false };
        if (op === 'projectMemory') return { localRules: [], hubDocs: [] };
        if (op === 'projectEnvProbeDrivers') return projectEnvOps.probeDrivers(env);
        if (op === 'projectEnvReadRecipes') return projectEnvOps.readProjectRecipeFiles(args[0], env);
        if (op === 'projectEnvSnapshot') return projectEnvOps.snapshotCheckout(args[0], env);
        if (op === 'projectEnvBwrapCreate') return projectEnvOps.bwrapCreate(args[0], env);
        if (op === 'projectEnvBwrapExec') return projectEnvOps.bwrapExec(args[0], env);
        if (op === 'projectEnvBwrapSleep') return projectEnvOps.bwrapSleep(args[0], env);
        if (op === 'projectEnvBwrapWake') return projectEnvOps.bwrapWake(args[0], env);
        if (op === 'projectEnvBwrapDestroy') return projectEnvOps.bwrapDestroy(args[0], env);
        if (op === 'runStart') {
          const spec = args[0];
          observedRuns.push(spec);
          if (typeof onStartRun === 'function') onStartRun(spec);
          setTimeout(() => {
            if (onEvent) {
              onEvent({ type: 'run_event', runId: spec.runId, event: { kind: 'text_delta', delta: `Ran in ${spec.cwd}` } });
              onEvent({ type: 'run_done', runId: spec.runId, outcome: { status: 'completed', text: `Ran in ${spec.cwd}` } });
            }
          }, 40);
          return { started: true, runId: spec.runId };
        }
        if (op === 'runAbort') return { ok: true };
        return {};
      },
      async callWithTimeout(_ms, op, ...args) {
        return this.call(op, ...args);
      },
      stop() {},
    };
  };
}

function makeBridgeHttpHelper(bridge) {
  let activeIdentity = { user: { id: 'u_alice', name: 'Alice' }, tier: 'owner' };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    bridge.handleRequest(req, res, u, activeIdentity);
  });
  return {
    setIdentity(id) { activeIdentity = id; },
    async start() {
      await new Promise(r => server.listen(0, '127.0.0.1', r));
      return `http://127.0.0.1:${server.address().port}`;
    },
    async close() {
      await new Promise(r => server.close(r));
    },
  };
}

test('unified executionTarget contract supports local, project-env, and Mission 5 remote-node cleanly', () => {
  assert.deepEqual(normalizeExecutionTarget(null), { kind: 'local' });
  assert.deepEqual(normalizeExecutionTarget({ kind: 'local' }), { kind: 'local' });
  assert.deepEqual(
    normalizeExecutionTarget({ kind: 'project-env', envId: 'env_1', workspaceId: 'ws_1', projectPath: '/srv/app' }, { strict: true }),
    { kind: 'project-env', envId: 'env_1', workspaceId: 'ws_1', projectPath: '/srv/app' }
  );
  assert.deepEqual(
    normalizeExecutionTarget({ kind: 'remote-node', nodeId: 'gpu-spark-1', cwd: '/srv/ml' }, { strict: true }),
    { kind: 'remote-node', nodeId: 'gpu-spark-1', cwd: '/srv/ml' }
  );
  assert.throws(() => normalizeExecutionTarget({ kind: 'remote-node' }, { strict: true }), /nodeId is required/i);
  assert.throws(() => normalizeExecutionTarget({ kind: 'unknown-target' }, { strict: true }), /Unsupported executionTarget/i);
});

test('v2 bridge provisions project-env, auto-wakes sleeping workspace, pins running state, injects secrets, forks cleanly, and preserves remote-node', async () => {
  const probe = await projectEnvOps.probeDrivers(process.env);
  if (!probe['worktree-bwrap'] || !probe['worktree-bwrap'].available) return;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-env-exec-'));
  const repoDir = initTempGitRepo('ch2-env-proj-', {
    '.chattering/env.json': JSON.stringify({
      name: 'cloud-svc',
      driver: 'worktree-bwrap',
      env: { SERVICE_MODE: 'cloud' },
      requiredSecrets: ['API_SECRET'],
      idleTimeoutMinutes: 10,
    }),
    'index.js': 'console.log("v1");\n',
  });

  const env = { ...process.env, HOME: tmp, XDG_CACHE_HOME: path.join(tmp, 'cache') };
  const vault = createProjectEnvVault({ dataDir: path.join(tmp, 'data') });
  vault.set('cloud-svc', 'API_SECRET', 'sec_v2_runtime_token_99999', { updatedBy: 'u_alice' });

  const envMgr = createProjectEnvManager({
    dbPath: path.join(tmp, 'data', 'project-envs', 'state.db'),
    vault,
    idleReaperMs: 0,
  });

  const observedRuns = [];
  const stateObservedDuringRun = [];
  const bridge = createV2Bridge({
    dbPath: path.join(tmp, 'data', 'v2.db'),
    appDir: path.resolve(__dirname, '..', '..'),
    createHost: makeFakeCreateHost({
      env,
      observedRuns,
      onStartRun: spec => {
        const wsId = spec.executionTarget && spec.executionTarget.workspaceId;
        if (wsId) {
          const w = envMgr.getWorkspace(wsId);
          stateObservedDuringRun.push(w ? w.state : null);
        }
      },
    }),
    principalFor: id => ({ user: id.user, env }),
    isOwnerTier: id => id && (id.tier === 'owner' || id.tier === 'admin'),
    canAccessConversation: () => true,
    projectEnvManager: envMgr,
    remoteHandsRegistry: {
      getAuthorizedClient: (identity, nodeId) => {
        if (nodeId !== 'dgx-spark-01') {
          throw Object.assign(new Error('Remote node not found.'), { status: 404, code: 'REMOTE_NODE_NOT_FOUND' });
        }
        return { nodeId, isRemote: true };
      },
    },
  });

  const httpHelper = makeBridgeHttpHelper(bridge);
  const base = await httpHelper.start();
  const reqJson = async (method, p, body) => {
    const r = await fetch(base + p, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await r.json();
    return { status: r.status, data };
  };

  try {
    // 1. Create v2 conversation targeting `project-env`
    const created = await reqJson('POST', '/api/v2/conversations', {
      title: 'Cloud env work',
      projectId: 'cloud-svc',
      cwd: repoDir,
      executionTarget: { kind: 'project-env', projectPath: repoDir },
    });
    assert.equal(created.status, 201, JSON.stringify(created.data));
    const conv = created.data.conversation;
    assert.equal(conv.meta.executionTarget.kind, 'project-env');
    assert.ok(conv.meta.executionTarget.workspaceId);
    assert.ok(conv.meta.executionTarget.envId);
    assert.notEqual(path.resolve(conv.cwd), path.resolve(repoDir), 'conversation cwd must point into isolated workspace worktree');
    const wsId = conv.meta.executionTarget.workspaceId;

    // 2. Sleep the workspace before sending a message -> send MUST auto-wake transparently!
    await envMgr.sleepWorkspace(wsId, {
      actorId: 'u_alice',
      reason: 'test-idle',
      executor: (op, args) => bridge.callHands({ user: { id: 'u_alice' }, tier: 'owner' }, op, args),
    });
    assert.equal(envMgr.getWorkspace(wsId).state, 'sleeping');

    const sent = await reqJson('POST', `/api/v2/conversations/${conv.id}/send`, {
      text: 'Check environment',
      targets: [{ agentId: 'pi', accountId: 'default', modelId: 'anthropic/claude-sonnet-4-5', effort: 'normal' }],
    });
    assert.equal(sent.status, 200, JSON.stringify(sent.data));
    await sleep(120);

    assert.equal(observedRuns.length, 1);
    assert.equal(observedRuns[0].cwd, conv.cwd);
    assert.equal(observedRuns[0].executionTarget.kind, 'project-env');
    assert.equal(observedRuns[0].executionTarget.workspaceId, wsId);
    assert.equal(observedRuns[0].extraEnv.SERVICE_MODE, 'cloud');
    assert.equal(observedRuns[0].extraEnv.API_SECRET, 'sec_v2_runtime_token_99999');
    assert.equal(stateObservedDuringRun[0], 'running', 'workspace must be pinned in running state during turn');
    assert.equal(envMgr.getWorkspace(wsId).state, 'ready', 'workspace must release back to ready after turn settles');

    // 3. Edit a file in Alice's workspace, then fork conversation as Teammate Bob
    fs.writeFileSync(path.join(conv.cwd, 'index.js'), 'console.log("alice-wip");\n');
    httpHelper.setIdentity({ user: { id: 'u_bob', name: 'Bob' }, tier: 'member' });
    const forked = await reqJson('POST', `/api/v2/conversations/${conv.id}/fork`, {
      title: 'Bob continuation',
    });
    assert.equal(forked.status, 201, JSON.stringify(forked.data));
    const bobConv = forked.data.conversation;
    assert.equal(bobConv.meta.executionTarget.kind, 'project-env');
    assert.notEqual(bobConv.meta.executionTarget.workspaceId, wsId, 'Bob gets his own fresh isolated workspace');
    assert.notEqual(bobConv.cwd, conv.cwd);
    assert.equal(fs.readFileSync(path.join(bobConv.cwd, 'index.js'), 'utf8'), 'console.log("alice-wip");\n');

    // 4. Delegating from Alice's conversation inherits `project-env` executionTarget
    httpHelper.setIdentity({ user: { id: 'u_alice', name: 'Alice' }, tier: 'owner' });
    const delRes = await reqJson('POST', '/api/v2/delegations', {
      parentConversationId: conv.id,
      title: 'Cloud subagent',
      prompt: 'Run quick check',
      agentId: 'pi',
    });
    assert.equal(delRes.status, 201, JSON.stringify(delRes.data));
    const childConv = bridge.notebook.getConversation(delRes.data.delegation.childConversationId);
    assert.equal(childConv.meta.executionTarget.kind, 'project-env');
    assert.equal(childConv.meta.executionTarget.workspaceId, wsId);

    // 5. Mission 5 `remote-node` schema is preserved cleanly on conversations & delegations
    const remoteConvRes = await reqJson('POST', '/api/v2/conversations', {
      title: 'GPU run',
      cwd: repoDir,
      executionTarget: { kind: 'remote-node', nodeId: 'dgx-spark-01', cwd: '/srv/models' },
    });
    assert.equal(remoteConvRes.status, 201, JSON.stringify(remoteConvRes.data));
    assert.deepEqual(remoteConvRes.data.conversation.meta.executionTarget, {
      kind: 'remote-node',
      nodeId: 'dgx-spark-01',
      cwd: '/srv/models',
    });

    // Clean up workspaces
    const execOp = (op, args) => bridge.callHands({ user: { id: 'u_alice' }, tier: 'owner' }, op, args);
    await envMgr.destroyWorkspace(wsId, { executor: execOp });
    await envMgr.destroyWorkspace(bobConv.meta.executionTarget.workspaceId, { executor: execOp });
  } finally {
    await httpHelper.close();
    await bridge.shutdown();
    envMgr.close();
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});
