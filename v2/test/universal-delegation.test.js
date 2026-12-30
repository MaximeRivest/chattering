'use strict';
// Comprehensive test suite for Universal Cross-Harness Delegation & Explorable
// Delegation Graph in Chattering v2:
//   1. MasterNotebook `delegations` schema, recursive graph, breadcrumbs, gates, crash recovery
//   2. DelegationManager + AgentCoordinator: any-harness -> any-harness (agy/claude/codex/pi/muse),
//      parallel fan-out + delegate_wait, nested recursion, delegate_send follow-ups, delegate_read
//      full transcripts, access-mode non-escalation, child approvals, monotonic subtree cancel/pause
//   3. Real stdio MCP server (`harness/terminal/chattering-mcp.js`) with CHATTERING_DELEGATION=1
//   4. Multi-user & guest isolation through `v1-bridge.js`
//   5. Real headless Chromium E2E: inline Universal Delegation Cards, Header Graph button,
//      interactive Delegation Graph Explorer, navigating deep into grandchild transcripts,
//      breadcrumb navigation back to parent, inline peek, and review/stop controls.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { MasterNotebook } = require('../brain/notebook.js');
const { AgentCoordinator } = require('../brain/coordinator.js');
const { DelegationManager } = require('../brain/delegation-manager.js');
const { createV2Server } = require('../brain/server.js');
const { createV2Bridge } = require('../brain/v1-bridge.js');
const { makeAdapterDescriptor, capabilitySupported } = require('../protocol/schema.js');
const { chromiumBinary, chromiumAvailable, CHROMIUM_TEST_FLAGS } = require('../../test/helpers/chromium.js');

const ROOT = path.resolve(__dirname, '..', '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const skipBrowser = !chromiumAvailable() ? 'Chromium required for browser E2E test' : false;

function makeMockHands({ delayMs = 25, requireApprovalFor = new Set(), onStart = null } = {}) {
  const runs = new Map();
  const pendingApprovals = new Map();
  const catalog = [
    makeAdapterDescriptor({
      id: 'agy',
      name: 'Antigravity',
      account: 'default',
      accountLabel: 'Antigravity',
      available: true,
      defaultModelId: 'gemini-4-neon',
      models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon' }],
      capabilities: { look: capabilitySupported(), ask: capabilitySupported(), full: capabilitySupported() },
    }),
    makeAdapterDescriptor({
      id: 'claude',
      name: 'Claude Code',
      account: 'default',
      accountLabel: 'Claude Code',
      available: true,
      defaultModelId: 'claude-opus-4-5',
      models: [{ id: 'claude-opus-4-5', label: 'Claude Opus' }],
      capabilities: { look: capabilitySupported(), ask: capabilitySupported(), full: capabilitySupported() },
    }),
    makeAdapterDescriptor({
      id: 'codex',
      name: 'Codex',
      account: 'default',
      accountLabel: 'Codex',
      available: true,
      defaultModelId: 'gpt-5.4',
      models: [{ id: 'gpt-5.4', label: 'GPT-5.4' }],
      capabilities: { look: capabilitySupported(), ask: capabilitySupported(), full: capabilitySupported() },
    }),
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
    makeAdapterDescriptor({
      id: 'muse',
      name: 'Muse Code',
      account: 'default',
      accountLabel: 'Muse Code',
      available: true,
      defaultModelId: 'muse-wonder-1.0',
      models: [{ id: 'muse-wonder-1.0', label: 'Muse Wonder' }],
      capabilities: { look: capabilitySupported(), ask: capabilitySupported(), full: capabilitySupported() },
    }),
  ];

  return {
    catalog,
    runs,
    async call(op) {
      if (op === 'discover') return catalog;
      if (op === 'projectsList') return [];
      if (op === 'statExternalSession') return { exists: false };
      return null;
    },
    async startRun(spec, handlers) {
      let aborted = false;
      const state = { spec, handlers, abort: () => { aborted = true; } };
      runs.set(spec.runId, state);
      if (typeof onStart === 'function') onStart(spec);

      const finish = () => {
        if (aborted) {
          handlers.onDone({ status: 'cancelled', text: '' });
          return;
        }
        handlers.onEvent({ kind: 'thinking_delta', delta: `Thinking as ${spec.agentId}...` });
        handlers.onEvent({
          kind: 'tool_start',
          callId: 'tc_' + spec.runId,
          name: 'edit_file',
          args: { path: path.join(spec.cwd || '/tmp', `${spec.agentId}-out.js`) },
          summary: `${spec.agentId}-out.js`,
        });
        handlers.onEvent({
          kind: 'tool_end',
          callId: 'tc_' + spec.runId,
          name: 'edit_file',
          output: 'Updated (+2/-0 lines)',
          diff: '-old\n+new by ' + spec.agentId,
          isError: false,
        });
        const reply = `[${spec.agentId}:${spec.modelId || 'default'}] Done: ${String(spec.promptText || '').slice(-80)}`;
        handlers.onEvent({ kind: 'text_delta', delta: reply });
        handlers.onEvent({ kind: 'usage', usage: { contextTokens: 1200, output: 180, cost: 0.002 } });
        handlers.onDone({
          status: 'completed',
          text: reply,
          nativeSessionId: 'ns_' + spec.agentId + '_' + spec.runId,
          usage: { contextTokens: 1200, output: 180, cost: 0.002 },
        });
      };

      if (spec.accessMode === 'ask' && requireApprovalFor.has(spec.agentId)) {
        setTimeout(() => {
          if (aborted) return handlers.onDone({ status: 'cancelled', text: '' });
          const reqId = 'apr_' + spec.runId;
          pendingApprovals.set(`${spec.runId}:${reqId}`, {
            resolve: choiceId => {
              if (choiceId === 'deny') {
                handlers.onDone({ status: 'completed', text: 'Denied by user.' });
              } else {
                finish();
              }
            },
          });
          handlers.onEvent({
            kind: 'approval_request',
            nativeRequestId: reqId,
            approvalKind: 'permission',
            subject: `Run check in ${spec.agentId}`,
            detail: { command: 'npm test' },
            choices: [
              { id: 'allow', label: 'Allow once', effect: 'allow', scope: 'once' },
              { id: 'deny', label: 'Deny', effect: 'deny', scope: 'once' },
            ],
          });
        }, 15);
      } else {
        const timer = setTimeout(finish, delayMs);
        state.abort = () => {
          aborted = true;
          clearTimeout(timer);
          handlers.onDone({ status: 'cancelled', text: '' });
        };
      }
      return { started: true, runId: spec.runId };
    },
    async abortRun(runId) {
      const r = runs.get(runId);
      if (r) r.abort();
      return { ok: true };
    },
    async respondApproval(runId, nativeRequestId, choiceId) {
      const p = pendingApprovals.get(`${runId}:${nativeRequestId}`);
      if (!p) return { ok: false };
      pendingApprovals.delete(`${runId}:${nativeRequestId}`);
      p.resolve(choiceId);
      return { ok: true };
    },
    close() {},
  };
}

test('MasterNotebook: delegation schema, recursive graph, breadcrumbs, gates, native lookup, and crash recovery', () => {
  const nb = new MasterNotebook(':memory:');
  const root = nb.createConversation({ title: 'Root Epic', cwd: '/work/demo', projectId: 'demo' });
  const u1 = nb.createNode({ conversationId: root.id, kind: 'user', text: 'Coordinate agents', setHead: true });
  const a1 = nb.createNode({ conversationId: root.id, parentId: u1.id, kind: 'assistant', agentId: 'agy', modelLabel: 'Gemini 4 Neon', text: 'Delegating…', setHead: true });
  nb.setNativeBinding({
    conversationId: root.id,
    agentId: 'agy',
    syncedNodeId: a1.id,
    nativeSessionId: '11111111-2222-4333-8444-555555555555',
    nativeSessionPath: '/tmp/agy/11111111-2222-4333-8444-555555555555.db',
  });

  const c1 = nb.createConversation({ title: 'Claude Worker', cwd: '/work/demo', projectId: 'demo' });
  const d1 = nb.createDelegation({
    rootConversationId: root.id,
    parentConversationId: root.id,
    parentNodeId: a1.id,
    childConversationId: c1.id,
    depth: 1,
    title: 'Claude Worker',
    role: 'Architect',
    prompt: 'Review auth design',
    parentAgentId: 'agy',
    agentId: 'claude',
    modelId: 'claude-opus-4-5',
    modelLabel: 'Claude Opus',
    accessMode: 'ask',
  });

  const c2 = nb.createConversation({ title: 'Codex Deep Worker', cwd: '/work/demo', projectId: 'demo' });
  const d2 = nb.createDelegation({
    rootConversationId: root.id,
    parentConversationId: c1.id,
    parentDelegationId: d1.id,
    childConversationId: c2.id,
    depth: 2,
    title: 'Codex Deep Worker',
    role: 'Verifier',
    prompt: 'Run verification suite',
    parentAgentId: 'claude',
    agentId: 'codex',
    modelId: 'gpt-5.4',
    modelLabel: 'GPT-5.4',
    accessMode: 'look',
  });

  // Lookup by native session works cleanly for Antigravity _meta fallback
  const foundByNative = nb.findConversationByNativeSession({ sessionId: '11111111-2222-4333-8444-555555555555' });
  assert.equal(foundByNative.id, root.id);

  // Graph queried from the deepest leaf sees the entire tree + full breadcrumbs!
  const leafGraph = nb.getDelegationGraphForConversation(c2.id);
  assert.equal(leafGraph.rootConversationId, root.id);
  assert.equal(leafGraph.delegations.length, 2);
  assert.deepEqual(leafGraph.breadcrumbs.map(b => b.conversationId), [root.id, c1.id, c2.id]);
  assert.equal(leafGraph.currentDelegation.id, d2.id);
  assert.deepEqual(leafGraph.summary.harnesses.sort(), ['claude', 'codex']);

  // Descendant discovery & pause gate
  assert.deepEqual(nb.getDelegationDescendantIds(d1.id), [d2.id]);
  assert.equal(nb.isDelegationGateBlocked(c2.id).blocked, false);
  nb.updateDelegation(d1.id, { paused: true });
  const gate = nb.isDelegationGateBlocked(c2.id);
  assert.equal(gate.blocked, true);
  assert.equal(gate.reason, 'paused');
  assert.equal(gate.by.id, d1.id);

  // Crash recovery marks still-running delegations incomplete
  nb.recoverInterruptedRuns();
  assert.equal(nb.getDelegation(d1.id).status, 'incomplete');
  assert.equal(nb.getDelegation(d2.id).status, 'incomplete');
  nb.close();
});

test('DelegationManager + AgentCoordinator: cross-harness fan-out, recursion, wait, send, read, access ceiling, approvals, and subtree control', async () => {
  const nb = new MasterNotebook(':memory:');
  const hands = makeMockHands({ delayMs: 25, requireApprovalFor: new Set(['codex']) });
  const coordinator = new AgentCoordinator({ notebook: nb, hands });
  const dm = new DelegationManager({ notebook: nb });

  const root = nb.createConversation({ title: 'Cross-harness orchestrator', cwd: '/tmp/work', projectId: 'work' });
  const u1 = nb.createNode({ conversationId: root.id, kind: 'user', text: 'Build and verify', setHead: true });
  const a1 = nb.createNode({
    conversationId: root.id,
    parentId: u1.id,
    kind: 'assistant',
    agentId: 'agy',
    accessMode: 'full',
    text: 'Spawning subagents across Claude, Codex, Pi, and Muse…',
    setHead: true,
  });

  // 1. Parallel async fan-out across Claude + Pi + Muse
  const [rClaude, rPi, rMuse] = await Promise.all([
    dm.spawnDelegation({
      parentConversationId: root.id,
      parentNodeId: a1.id,
      parentAgentId: 'agy',
      title: 'Claude implementation',
      role: 'Implementer',
      prompt: 'Implement core feature',
      agentId: 'claude',
      wait: false,
      coordinator,
    }),
    dm.spawnDelegation({
      parentConversationId: root.id,
      parentNodeId: a1.id,
      parentAgentId: 'agy',
      title: 'Pi audit',
      role: 'Auditor',
      prompt: 'Audit edge cases',
      agentId: 'pi',
      accessMode: 'look',
      wait: false,
      coordinator,
    }),
    dm.spawnDelegation({
      parentConversationId: root.id,
      parentNodeId: a1.id,
      parentAgentId: 'agy',
      title: 'Muse docs',
      role: 'Docs',
      prompt: 'Draft architecture docs',
      agentId: 'muse',
      wait: false,
      coordinator,
    }),
  ]);

  // 2. Event-driven delegate_wait joins all 3 cleanly
  const joined = await dm.waitForDelegations({
    ids: [rClaude.delegation.id, rPi.delegation.id, rMuse.delegation.id],
    mode: 'all',
    timeoutMs: 5000,
  });
  assert.equal(joined.timedOut, false);
  assert.equal(joined.delegations.length, 3);
  for (const d of joined.delegations) {
    assert.equal(d.status, 'completed');
    assert.ok(d.resultSummary.includes(`[${d.agentId}:`));
    assert.equal(d.stats.toolCount, 1);
    assert.equal(d.stats.filesTouchedCount, 1);
  }

  // 3. Access-mode non-escalation: `Pi audit` (access_mode='look') CANNOT delegate with 'ask' or 'full'!
  await assert.rejects(
    () => dm.spawnDelegation({
      parentConversationId: rPi.childConversation.id,
      title: 'Forbidden escalation',
      prompt: 'Try to write files',
      agentId: 'claude',
      accessMode: 'full',
      coordinator,
    }),
    err => err.code === 'ACCESS_ESCALATION_DENIED' && err.status === 403
  );

  // Omitting accessMode inside a `look` child cleanly inherits `look`!
  const rNestedLook = await dm.spawnDelegation({
    parentConversationId: rPi.childConversation.id,
    title: 'Grandchild read-only check',
    role: 'Researcher',
    prompt: 'Inspect config',
    agentId: 'agy',
    wait: true,
    coordinator,
  });
  assert.equal(rNestedLook.delegation.depth, 2);
  assert.equal(rNestedLook.delegation.rootConversationId, root.id);
  assert.equal(rNestedLook.delegation.accessMode, 'look');
  assert.equal(rNestedLook.delegation.status, 'completed');

  // 4. Child in `ask` mode requiring human approval propagates `waiting_approval` to graph and completes on Approve!
  const rAsk = await dm.spawnDelegation({
    parentConversationId: rClaude.childConversation.id,
    title: 'Codex test run',
    role: 'Tester',
    prompt: 'Run tests with approval',
    agentId: 'codex',
    accessMode: 'ask',
    wait: false,
    coordinator,
  });
  for (let i = 0; i < 40; i++) {
    if (nb.getDelegation(rAsk.delegation.id).status === 'waiting_approval') break;
    await sleep(10);
  }
  assert.equal(nb.getDelegation(rAsk.delegation.id).status, 'waiting_approval');
  const graphDuringApr = nb.getDelegationGraphForConversation(root.id);
  assert.equal(graphDuringApr.summary.waitingApproval, 1);
  const pendingApr = nb.listApprovals(rAsk.childConversation.id).find(a => a.state === 'pending');
  assert.ok(pendingApr);
  await coordinator.respondApproval(pendingApr.id, 'allow');
  const afterApr = await dm.waitForDelegations({ ids: [rAsk.delegation.id], mode: 'all', timeoutMs: 3000 });
  assert.equal(afterApr.delegations[0].status, 'completed');

  // 5. Follow-up turn via delegate_send (even handing off the child to another harness!) + full transcript read
  const follow = await dm.sendToDelegation(rClaude.delegation.id, {
    message: 'Now refine the error messages',
    wait: true,
    coordinator,
  });
  assert.equal(follow.delegation.status, 'completed');
  assert.equal(follow.delegation.stats.turnCount, 2);

  const transcript = dm.readDelegationTranscript(rClaude.delegation.id, { includeTools: true, tail: 20 });
  assert.match(transcript.text, /edit_file/);
  assert.match(transcript.text, /Nested subagents \(1\)/);
  assert.equal(transcript.descendants.length, 1);

  // 6. Parent review (distinct from execution status)
  const rev = dm.reviewDelegation(rClaude.delegation.id, { review: 'accepted', note: 'Verified diff and tests.' });
  assert.equal(rev.delegation.review, 'accepted');
  assert.equal(rev.delegation.reviewNote, 'Verified diff and tests.');

  // 7. Pause blocks new descendants; monotonic cancel stops subtree and cannot be resumed
  await dm.controlDelegation(rClaude.delegation.id, 'pause');
  await assert.rejects(
    () => dm.spawnDelegation({
      parentConversationId: rClaude.childConversation.id,
      title: 'Blocked child',
      prompt: 'Should fail while paused',
      agentId: 'pi',
      coordinator,
    }),
    err => err.code === 'SUBTREE_PAUSED'
  );
  await dm.controlDelegation(rClaude.delegation.id, 'resume');

  // Launch slow descendant then cancel entire subtree from parent delegation
  const slowHands = makeMockHands({ delayMs: 5000 });
  const slowCoord = new AgentCoordinator({ notebook: nb, hands: slowHands });
  const rSlow = await dm.spawnDelegation({
    parentConversationId: rClaude.childConversation.id,
    title: 'Slow grandchild',
    prompt: 'Long running job',
    agentId: 'pi',
    wait: false,
    coordinator: slowCoord,
  });
  const cancelled = await dm.controlDelegation(rClaude.delegation.id, 'cancel', {
    stopConversation: cid => slowCoord.stopConversation(cid),
  });
  assert.ok(cancelled.affected.includes(rClaude.delegation.id));
  assert.ok(cancelled.affected.includes(rSlow.delegation.id));
  assert.equal(nb.getDelegation(rSlow.delegation.id).status, 'cancelled');
  await assert.rejects(
    () => dm.controlDelegation(rClaude.delegation.id, 'resume'),
    /monotonic/i
  );

  dm.close();
  nb.close();
});

test('Real stdio MCP server (chattering-mcp.js) exposes and executes all 8 universal delegation tools against v2 server', { timeout: 20000 }, async t => {
  const nb = new MasterNotebook(':memory:');
  const hands = makeMockHands({ delayMs: 25 });
  const coordinator = new AgentCoordinator({ notebook: nb, hands });
  const app = createV2Server({ notebook: nb, hands, coordinator, authToken: 'mcp-test-tok', requireTokenOnLocalhost: true });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const port = app.server.address().port;
  t.after(async () => { await app.close(); nb.close(); });

  const parent = nb.createConversation({ title: 'MCP Parent', cwd: '/tmp', projectId: 'tmp' });
  const u1 = nb.createNode({ conversationId: parent.id, kind: 'user', text: 'Delegate via MCP', setHead: true });
  const a1 = nb.createNode({ conversationId: parent.id, parentId: u1.id, kind: 'assistant', agentId: 'claude', accessMode: 'full', text: '', setHead: true });

  const child = spawn(process.execPath, [path.join(ROOT, 'harness', 'terminal', 'chattering-mcp.js')], {
    cwd: '/tmp',
    env: {
      ...process.env,
      CHATTERING_PORT: String(port),
      CHATTERING_TOKEN: 'mcp-test-tok',
      CHATTERING_DELEGATION: '1',
      CHATTERING_CONV_ID: parent.id,
      CHATTERING_NODE_ID: a1.id,
      CHATTERING_AGENT_ID: 'claude',
      CHATTERING_ACCESS_MODE: 'full',
      CHATTERING_SESSION: 'v2:' + parent.id,
    },
  });
  t.after(() => { try { child.kill(); } catch {} });

  let buf = '';
  const got = new Map();
  child.stdout.on('data', d => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      got.set(m.id, m);
    }
  });
  const call = async (id, method, params) => {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    for (let i = 0; i < 200 && !got.has(id); i++) await sleep(20);
    return got.get(id);
  };

  const init = await call(1, 'initialize', { protocolVersion: '2025-06-18' });
  assert.match(init.result.instructions, /delegate_agents/);

  const listed = (await call(2, 'tools/list')).result.tools.map(x => x.name);
  for (const name of ['artifact', 'show', 'records_search', 'records_show', 'delegate_agents', 'delegate', 'delegate_status', 'delegate_wait', 'delegate_send', 'delegate_read', 'delegate_control', 'delegate_review']) {
    assert.ok(listed.includes(name), `missing MCP tool: ${name}`);
  }

  // 1. delegate_agents
  const agentsRes = await call(3, 'tools/call', { name: 'delegate_agents', arguments: {} });
  assert.equal(agentsRes.result.isError, undefined);
  assert.match(agentsRes.result.content[0].text, /codex/);
  assert.match(agentsRes.result.content[0].text, /agy/);
  assert.match(agentsRes.result.content[0].text, /muse/);

  // 2. delegate (blocking wait=true) from Claude -> Codex
  const spawnRes = await call(4, 'tools/call', {
    name: 'delegate',
    arguments: { title: 'MCP Codex Worker', role: 'Reviewer', prompt: 'Check module boundaries', agent: 'codex', wait: true },
  });
  assert.equal(spawnRes.result.isError, undefined, spawnRes.result.content[0].text);
  const txt = spawnRes.result.content[0].text;
  assert.match(txt, /Delegated subagent finished/);
  assert.match(txt, /codex/);
  const delId = /Delegation (del_[0-9a-f]+)/.exec(txt)[1];

  // 3. delegate_status, delegate_read, delegate_send, delegate_review
  const statusRes = await call(5, 'tools/call', { name: 'delegate_status', arguments: {} });
  assert.match(statusRes.result.content[0].text, new RegExp(delId));

  const readRes = await call(6, 'tools/call', { name: 'delegate_read', arguments: { id: delId, include_tools: true } });
  assert.match(readRes.result.content[0].text, /edit_file/);

  const sendRes = await call(7, 'tools/call', { name: 'delegate_send', arguments: { id: delId, message: 'Double check tests', wait: true } });
  assert.match(sendRes.result.content[0].text, /Follow-up completed/);

  const reviewRes = await call(8, 'tools/call', { name: 'delegate_review', arguments: { id: delId, review: 'accepted', note: 'Solid review' } });
  assert.match(reviewRes.result.content[0].text, /Review recorded: accepted/);
});

test('Multi-user & guest isolation through v1-bridge.js for universal delegations', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-deleg-iso-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const sharedProj = path.join(tmp, 'shared-proj');
  const privateProj = path.join(tmp, 'private-proj');
  fs.mkdirSync(sharedProj, { recursive: true });
  fs.mkdirSync(privateProj, { recursive: true });

  const mockHands = makeMockHands({ delayMs: 20 });
  const fakeCreateHost = () => ({
    call: (op, ...args) => {
      if (op === 'runStart') {
        const spec = args[0];
        return mockHands.startRun(spec, {
          onEvent: () => {},
          onDone: () => {},
          onError: () => {},
        });
      }
      return mockHands.call(op, ...args);
    },
    stop() {},
  });

  const alice = { user: { id: 'alice', name: 'Alice' }, tier: 'member' };
  const bob = { user: { id: 'bob', name: 'Bob' }, tier: 'member' };
  const guest = { user: { id: 'guest1', name: 'Guest' }, tier: 'guest' };

  const bridge = createV2Bridge({
    dbPath: path.join(tmp, 'nb.db'),
    appDir: ROOT,
    createHost: fakeCreateHost,
    principalFor: id => ({
      walls: id.tier === 'guest' ? { kind: 'guest', id: 'g1', launch: () => ({}) } : { kind: 'account', account: { name: id.user.id }, launch: () => ({}) },
      guest: id.tier === 'guest',
    }),
    isOwnerTier: () => false,
    isGuestUser: id => id.tier === 'guest',
    canAccessConversation: (id, conv) => conv.ownerId === id.user.id,
    assertPathAccess: (id, abs) => {
      if (id.tier === 'guest' && !String(abs).startsWith(sharedProj)) {
        throw Object.assign(new Error('Outside shared project'), { status: 403 });
      }
    },
  });
  t.after(() => bridge.close());

  const reqJson = async (identity, method, urlPath, body = null) => {
    const req = new http.IncomingMessage();
    req.method = method;
    req.url = urlPath;
    req.headers = {};
    let status = 200;
    let raw = '';
    const res = {
      req,
      writableEnded: false,
      writeHead(code) { status = code; },
      end(chunk) { raw += chunk || ''; this.writableEnded = true; },
      on() {},
    };
    const p = bridge.handleRequest(req, res, new URL('http://127.0.0.1' + urlPath), identity);
    process.nextTick(() => {
      if (body != null) req.emit('data', Buffer.from(JSON.stringify(body)));
      req.emit('end');
    });
    await p;
    return { status, body: raw ? JSON.parse(raw) : {} };
  };

  // Alice creates a private conversation and delegates a child
  const aliceConv = bridge.notebook.createConversation({
    title: 'Alice Private',
    cwd: privateProj,
    projectId: 'private-proj',
    ownerId: 'alice',
    ownerAccount: 'alice',
  });
  const spawnAlice = await reqJson(alice, 'POST', '/api/v2/delegations', {
    parentConversationId: aliceConv.id,
    title: 'Alice Subagent',
    prompt: 'Inspect private repo',
    agent: 'claude',
  });
  assert.equal(spawnAlice.status, 201);
  const delId = spawnAlice.body.delegation.id;

  // Bob CANNOT see, read, control, or review Alice's private delegation!
  assert.equal((await reqJson(bob, 'GET', `/api/v2/delegations/${delId}`)).status, 403);
  assert.equal((await reqJson(bob, 'GET', `/api/v2/delegations/${delId}/transcript`)).status, 403);
  assert.equal((await reqJson(bob, 'POST', `/api/v2/delegations/${delId}/control`, { action: 'cancel' })).status, 403);
  assert.equal((await reqJson(bob, 'POST', `/api/v2/delegations/${delId}/review`, { review: 'accepted' })).status, 403);

  // Guest can ONLY see `pi` in delegate_agents and CANNOT delegate to claude or outside sharedProj!
  const guestAgents = await reqJson(guest, 'GET', '/api/v2/delegations/agents');
  assert.equal(guestAgents.status, 200);
  assert.deepEqual(guestAgents.body.agents.map(a => a.agentId), ['pi']);

  const guestConv = bridge.notebook.createConversation({
    title: 'Guest Chat',
    cwd: sharedProj,
    projectId: 'shared-proj',
    ownerId: 'guest1',
  });
  const badHarness = await reqJson(guest, 'POST', '/api/v2/delegations', {
    parentConversationId: guestConv.id,
    title: 'Disallowed Claude',
    prompt: 'Try claude as guest',
    agent: 'claude',
  });
  assert.equal(badHarness.status, 403);

  const badPath = await reqJson(guest, 'POST', '/api/v2/delegations', {
    parentConversationId: guestConv.id,
    title: 'Escape folder',
    prompt: 'Try private folder',
    agent: 'pi',
    cwd: privateProj,
  });
  assert.equal(badPath.status, 403);
});

test('Real Chromium E2E: Delegation Cards, Header Graph button, Interactive Delegation Graph navigation, Breadcrumbs, and Controls', { skip: skipBrowser, timeout: 45000 }, async t => {
  const nb = new MasterNotebook(':memory:');
  const hands = makeMockHands({ delayMs: 20 });
  const coordinator = new AgentCoordinator({ notebook: nb, hands });
  const app = createV2Server({ notebook: nb, hands, coordinator });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const port = app.server.address().port;
  t.after(async () => { await app.close(); nb.close(); });

  // Populate a rich 3-level cross-harness graph: Antigravity -> Claude Code -> Codex, plus Pi sibling
  const root = nb.createConversation({ title: 'Release Orchestrator', cwd: '/tmp/app', projectId: 'app' });
  const ru1 = nb.createNode({ conversationId: root.id, kind: 'user', text: 'Audit and ship v2', setHead: true });
  const ra1 = nb.createNode({
    conversationId: root.id,
    parentId: ru1.id,
    kind: 'assistant',
    agentId: 'agy',
    modelId: 'gemini-4-neon',
    modelLabel: 'Gemini 4 Neon',
    text: 'I delegated backend architecture to Claude Code and quick lint checks to Pi.',
    setHead: true,
  });

  const claudeConv = nb.createConversation({ title: 'Claude Auth Refactor', cwd: '/tmp/app', projectId: 'app' });
  const cu1 = nb.createNode({ conversationId: claudeConv.id, kind: 'user', text: 'Refactor auth module', setHead: true });
  const ca1 = nb.createNode({
    conversationId: claudeConv.id,
    parentId: cu1.id,
    kind: 'assistant',
    agentId: 'claude',
    modelId: 'claude-opus-4-5',
    modelLabel: 'Claude Opus',
    text: 'Refactored auth and delegated deep test verification to Codex.',
    blocks: [
      { kind: 'thinking', text: 'Checking token boundaries carefully.' },
      { kind: 'tool', callId: 'tc_c1', name: 'edit_file', args: { path: '/tmp/app/auth.js' }, summary: 'auth.js', diff: '-old\n+new auth', done: true },
      { kind: 'text', text: 'Refactored auth and delegated deep test verification to Codex.' },
    ],
    usage: { contextTokens: 4200, output: 350 },
    setHead: true,
  });
  const dClaude = nb.createDelegation({
    rootConversationId: root.id,
    parentConversationId: root.id,
    parentNodeId: ra1.id,
    childConversationId: claudeConv.id,
    childNodeId: ca1.id,
    depth: 1,
    title: 'Claude Auth Refactor',
    role: 'Architect',
    prompt: 'Refactor auth module cleanly',
    parentAgentId: 'agy',
    agentId: 'claude',
    modelId: 'claude-opus-4-5',
    modelLabel: 'Claude Opus',
    status: 'completed',
  });
  nb.updateDelegation(dClaude.id, { resultSummary: 'Auth refactored cleanly.' });

  const codexConv = nb.createConversation({ title: 'Codex Security Suite', cwd: '/tmp/app', projectId: 'app' });
  const xu1 = nb.createNode({ conversationId: codexConv.id, kind: 'user', text: 'Run full security test suite', setHead: true });
  const xa1 = nb.createNode({
    conversationId: codexConv.id,
    parentId: xu1.id,
    kind: 'assistant',
    agentId: 'codex',
    modelId: 'gpt-5.4',
    modelLabel: 'GPT-5.4',
    text: 'All 42 security tests passed with zero regressions!',
    blocks: [
      { kind: 'thinking', text: 'Executing boundary assertions.' },
      { kind: 'tool', callId: 'tc_x1', name: 'bash', args: { command: 'npm test' }, summary: 'npm test', output: '42 passed', done: true },
      { kind: 'text', text: 'All 42 security tests passed with zero regressions!' },
    ],
    usage: { contextTokens: 2100, output: 240 },
    setHead: true,
  });
  const dCodex = nb.createDelegation({
    rootConversationId: root.id,
    parentConversationId: claudeConv.id,
    parentNodeId: ca1.id,
    parentDelegationId: dClaude.id,
    childConversationId: codexConv.id,
    childNodeId: xa1.id,
    depth: 2,
    title: 'Codex Security Suite',
    role: 'Verifier',
    prompt: 'Verify all auth edge cases',
    parentAgentId: 'claude',
    agentId: 'codex',
    modelId: 'gpt-5.4',
    modelLabel: 'GPT-5.4',
    accessMode: 'look',
    status: 'completed',
  });
  nb.updateDelegation(dCodex.id, { resultSummary: 'All 42 security tests passed.' });

  const piConv = nb.createConversation({ title: 'Pi Lint Check', cwd: '/tmp/app', projectId: 'app' });
  nb.createNode({ conversationId: piConv.id, kind: 'user', text: 'Lint codebase', setHead: true });
  nb.createNode({ conversationId: piConv.id, kind: 'assistant', agentId: 'pi', modelLabel: 'Sonnet 4.5', text: 'Zero lint warnings.', setHead: true });
  const dPi = nb.createDelegation({
    rootConversationId: root.id,
    parentConversationId: root.id,
    parentNodeId: ra1.id,
    childConversationId: piConv.id,
    depth: 1,
    title: 'Pi Lint Check',
    role: 'Linter',
    prompt: 'Check formatting and lint rules',
    parentAgentId: 'agy',
    agentId: 'pi',
    modelLabel: 'Sonnet 4.5',
    accessMode: 'look',
    status: 'completed',
  });
  nb.updateDelegation(dPi.id, { resultSummary: 'Zero lint warnings.' });

  // Launch headless Chromium
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-deleg-chrome-'));
  t.after(() => fs.rmSync(userDataDir, { recursive: true, force: true }));
  const proc = spawn(chromiumBinary(), [
    ...CHROMIUM_TEST_FLAGS,
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--window-size=1320,900',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  t.after(() => { try { proc.kill('SIGKILL'); } catch {} });

  const wsUrl = await new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => reject(new Error('Chromium timeout: ' + stderr)), 15000);
    proc.stderr.on('data', d => {
      stderr += d.toString('utf8');
      const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderr);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
  });
  const list = await (await fetch(wsUrl.replace(/^ws:/, 'http:').replace(/\/devtools\/browser\/.*$/, '/json/list'))).json();
  const pageTarget = list.find(x => x.type === 'page') || list[0];
  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  t.after(() => { try { ws.close(); } catch {} });

  let cdpSeq = 1;
  const pending = new Map();
  const pageErrors = [];
  ws.onmessage = ev => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message));
      else p.resolve(msg.result);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      pageErrors.push(msg.params?.exceptionDetails?.text || 'Uncaught error');
    }
  };
  const cdp = (method, params = {}) => new Promise((resolve, reject) => {
    const id = cdpSeq++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evalJs = async expr => {
    const res = await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text);
    return res.result.value;
  };
  const waitFor = async (expr, msg, timeoutMs = 8000) => {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      const v = await evalJs(expr);
      if (v) return v;
      await sleep(40);
    }
    throw new Error('Timed out waiting for: ' + msg);
  };

  await cdp('Page.enable');
  await cdp('Runtime.enable');
  await cdp('Page.navigate', { url: `http://127.0.0.1:${port}/` });

  // Open root conversation
  await waitFor(`window.__chatteringV2 && window.__chatteringV2.openConversation`, 'v2 mounted');
  await evalJs(`window.__chatteringV2.openConversation(${JSON.stringify(root.id)})`);

  // 1. Verify inline Universal Delegation Cards render on the root timeline
  await waitFor(`document.querySelectorAll('.v2-deleg-card').length === 2`, '2 direct delegation cards on root');
  const rootCardInfo = await evalJs(`({
    graphBtnText: document.getElementById('graphBtn').textContent.trim(),
    graphBtnHidden: document.getElementById('graphBtn').hidden,
    cardsText: [...document.querySelectorAll('.v2-deleg-card')].map(el => el.textContent.replace(/\\s+/g, ' ').trim()),
  })`);
  assert.equal(rootCardInfo.graphBtnHidden, false);
  assert.match(rootCardInfo.graphBtnText, /⑂ 3/);
  assert.ok(rootCardInfo.cardsText.some(t => t.includes('Claude Auth Refactor') && t.includes('+1 nested')));
  assert.ok(rootCardInfo.cardsText.some(t => t.includes('Pi Lint Check')));

  // 2. Click the header Graph button -> full 3-level cross-harness graph opens!
  await evalJs(`document.getElementById('graphBtn').click()`);
  await waitFor(`document.querySelectorAll('.dg-graph-node').length === 4`, '4 graph nodes (root + 3 delegations)');
  const graphSummary = await evalJs(`document.querySelector('.dg-graph-summary').textContent.replace(/\\s+/g, ' ').trim()`);
  assert.match(graphSummary, /3 subagents/);
  assert.match(graphSummary, /Claude Code/);
  assert.match(graphSummary, /Codex/);
  assert.match(graphSummary, /Pi/);

  // 3. Click the deepest grandchild (Codex Security Suite) inside the Delegation Graph!
  await evalJs(`document.querySelector('.dg-graph-node[data-deleg-id="${dCodex.id}"] .dg-graph-open-main').click()`);
  await waitFor(`document.body.textContent.includes('All 42 security tests passed with zero regressions!')`, 'grandchild full transcript visible');

  // Verify the child Provenance & Breadcrumb Banner shows the entire ancestry AND the Graph stays open with `here` moved!
  const childState = await evalJs(`({
    bannerHidden: document.getElementById('delegationBanner').hidden,
    bannerText: document.getElementById('delegationBanner').textContent.replace(/\\s+/g, ' ').trim(),
    crumbs: [...document.querySelectorAll('.v2-db-crumb')].map(b => b.textContent.trim()),
    hereNodeDelegId: document.querySelector('.dg-graph-node.is-here')?.dataset?.delegId || null,
    rightPanelStillOpen: !document.getElementById('rightPanel').hidden,
  })`);
  assert.equal(childState.bannerHidden, false);
  assert.equal(childState.rightPanelStillOpen, true);
  assert.equal(childState.hereNodeDelegId, dCodex.id);
  assert.equal(childState.crumbs.length, 2); // Root + Claude parent
  assert.match(childState.bannerText, /Claude Code → Codex/);
  assert.match(childState.bannerText, /Release Orchestrator/);
  assert.match(childState.bannerText, /Claude Auth Refactor/);

  // 4. Click Accept on the Delegation Banner -> live updates review badge!
  await evalJs(`document.querySelector('#delegationBanner [data-db-review="accepted"]').click()`);
  await waitFor(`document.querySelector('#delegationBanner .dg-graph-review[data-review="accepted"]')`, 'accepted badge');
  assert.equal(nb.getDelegation(dCodex.id).review, 'accepted');

  // 5. Click the Root breadcrumb -> jumps cleanly back to root conversation!
  await evalJs(`document.querySelectorAll('#delegationBanner .v2-db-crumb')[0].click()`);
  await waitFor(`document.querySelectorAll('.v2-deleg-card').length === 2 && document.getElementById('delegationBanner').hidden`, 'returned to root');

  // 6. Live WebSocket delegation + child approval flow: spawn an ask-mode child while watching root
  const askHands = makeMockHands({ delayMs: 20, requireApprovalFor: new Set(['codex']) });
  const askCoord = new AgentCoordinator({ notebook: nb, hands: askHands });
  const liveApp = createV2Server({ notebook: nb, hands: askHands, coordinator: askCoord });
  await new Promise(r => liveApp.server.listen(0, '127.0.0.1', r));
  const livePort = liveApp.server.address().port;
  t.after(async () => { await liveApp.close(); });

  await cdp('Page.navigate', { url: `http://127.0.0.1:${livePort}/` });
  await waitFor(`window.__chatteringV2 && window.__chatteringV2.openConversation`, 'live v2 mounted');
  const liveRoot = nb.createConversation({ title: 'Live Approval Parent', cwd: '/tmp/app', projectId: 'app' });
  const lu1 = nb.createNode({ conversationId: liveRoot.id, kind: 'user', text: 'Run live ask subagent', setHead: true });
  const la1 = nb.createNode({ conversationId: liveRoot.id, parentId: lu1.id, kind: 'assistant', agentId: 'agy', text: 'Running subagent…', setHead: true });
  await evalJs(`window.__chatteringV2.openConversation(${JSON.stringify(liveRoot.id)})`);
  await waitFor(`document.querySelector('[data-node-id="${la1.id}"]')`, 'live root open');

  // Spawn an ask-mode Codex child via the live HTTP API (simulating MCP call from parent!)
  const liveSpawnRes = await fetch(`http://127.0.0.1:${livePort}/api/v2/delegations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      parentConversationId: liveRoot.id,
      parentNodeId: la1.id,
      parentAgentId: 'agy',
      title: 'Live Codex Approval Child',
      role: 'Tester',
      prompt: 'Run npm test with approval',
      agent: 'codex',
      access_mode: 'ask',
      wait: false,
    }),
  });
  assert.equal(liveSpawnRes.status, 201);
  const liveDel = (await liveSpawnRes.json()).delegation;

  // Without reloading, WebSocket pushes delegation_created + waiting_approval live to parent!
  await waitFor(
    `document.querySelector('.v2-deleg-card[data-deleg-id="${liveDel.id}"][data-tone="warn"]') && document.getElementById('graphBtn').textContent.includes('OK')`,
    'live waiting_approval card & graph button over WebSocket'
  );

  // Click Approve ↗ on the parent card -> opens child right at its clickable Approval Card!
  await evalJs(`document.querySelector('.v2-deleg-card[data-deleg-id="${liveDel.id}"] .v2-deleg-apr-bar [data-open-deleg-conv]').click()`);
  await waitFor(`document.querySelector('.approval-card [data-choice-id="allow"]')`, 'child clickable approval card');

  // Open Delegation Graph beside child, click Allow once -> child finishes & graph updates to done live!
  await evalJs(`document.getElementById('graphBtn').click()`);
  await waitFor(`document.querySelector('.dg-graph-node[data-deleg-id="${liveDel.id}"]')`, 'graph node visible');
  await evalJs(`document.querySelector('.approval-card [data-choice-id="allow"]').click()`);
  await waitFor(`document.querySelector('.dg-graph-node[data-deleg-id="${liveDel.id}"][data-tone="ok"]')`, 'live graph updated to done');

  // Switch to E-Ink theme to confirm clean binary rendering with zero errors
  await evalJs(`document.documentElement.dataset.theme = 'eink'`);

  assert.deepEqual(pageErrors, [], 'Zero uncaught browser errors');
});

test('Pi extension (extensions/v2-delegation.ts) loads cleanly via Pi loader and delegates to Codex over v2 HTTP API', { timeout: 20000 }, async t => {
  const piPkg = require('../../test/helpers/pi-package.js').piPackageForTests();
  const loaderPath = piPkg ? path.join(piPkg, 'dist/core/extensions/loader.js') : '';
  if (!loaderPath || !fs.existsSync(loaderPath)) {
    t.skip('Pi package loader not available in this environment');
    return;
  }

  const nb = new MasterNotebook(':memory:');
  const hands = makeMockHands({ delayMs: 20 });
  const coordinator = new AgentCoordinator({ notebook: nb, hands });
  const app = createV2Server({ notebook: nb, hands, coordinator, authToken: 'pi-ext-tok', requireTokenOnLocalhost: true });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const port = app.server.address().port;
  t.after(async () => { await app.close(); nb.close(); });

  const parent = nb.createConversation({ title: 'Pi Parent', cwd: '/tmp', projectId: 'tmp' });
  const u1 = nb.createNode({ conversationId: parent.id, kind: 'user', text: 'Ask Codex via Pi extension', setHead: true });
  const a1 = nb.createNode({ conversationId: parent.id, parentId: u1.id, kind: 'assistant', agentId: 'pi', accessMode: 'full', text: '', setHead: true });

  const savedEnv = {};
  const setEnv = {
    CHATTERING_PORT: String(port),
    CHATTERING_TOKEN: 'pi-ext-tok',
    CHATTERING_CONV_ID: parent.id,
    CHATTERING_NODE_ID: a1.id,
    CHATTERING_AGENT_ID: 'pi',
    CHATTERING_ACCESS_MODE: 'full',
    CHATTERING_SESSION: 'v2:' + parent.id,
    JITI_FS_CACHE: 'false',
  };
  for (const [k, v] of Object.entries(setEnv)) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
  t.after(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  const { pathToFileURL } = require('node:url');
  const { loadExtensions } = await import(pathToFileURL(loaderPath).href);
  const loaded = await loadExtensions([path.join(ROOT, 'extensions', 'v2-delegation.ts')], '/tmp');
  assert.deepEqual(loaded.errors, [], 'v2-delegation.ts loads with zero errors');
  const ext = loaded.extensions[0];
  for (const name of ['delegate_agents', 'delegate', 'delegate_status', 'delegate_wait', 'delegate_send', 'delegate_read', 'delegate_control', 'delegate_review']) {
    assert.ok(ext.tools.has(name), `missing Pi tool: ${name}`);
  }

  const ctx = { cwd: '/tmp', sessionManager: { getSessionFile: () => 'v2:' + parent.id } };
  const callTool = (name, params) => ext.tools.get(name).definition.execute('tc', params, new AbortController().signal, undefined, ctx);

  const agentsOut = await callTool('delegate_agents', {});
  assert.match(agentsOut.content[0].text, /codex/);

  const delOut = await callTool('delegate', {
    title: 'Pi->Codex task',
    role: 'Reviewer',
    prompt: 'Verify helper',
    agent: 'codex',
    wait: true,
  });
  assert.match(delOut.content[0].text, /Delegated subagent finished/);
  assert.match(delOut.content[0].text, /codex/);

  const statusOut = await callTool('delegate_status', {});
  assert.match(statusOut.content[0].text, /Pi->Codex task/);
});

test('Delegation reliability: paginated >60KB delegate_read, live tail progress, MCP wait clamp, provider-grouped delegate_agents, shutdown=incomplete, and timeline_events coalescing', async t => {
  const nb = new MasterNotebook(':memory:');
  const longLines = Array.from({ length: 1200 }, (_, i) => `Section ${String(i).padStart(4, '0')}: architectural finding line payload value=${i * 7}.`);
  const hugeReply = longLines.join('\n'); // > 70 KB

  // Build a realistic 100+ model multi-provider Pi catalog so alphabetical slicing would hide openai-codex & claude-code!
  const piModels = [];
  for (let i = 1; i <= 25; i++) piModels.push({ id: `anthropic/claude-fable-${i}`, provider: 'anthropic', label: `claude-fable-${i}` });
  for (let i = 1; i <= 45; i++) piModels.push({ id: `fireworks/fw-model-${i}`, provider: 'fireworks', label: `fw-model-${i}` });
  piModels.push(
    { id: 'claude-code/claude-opus-4-6', provider: 'claude-code', label: 'claude-opus-4-6' },
    { id: 'claude-code/claude-opus-5-6', provider: 'claude-code', label: 'claude-opus-5-6' },
    { id: 'openai-codex/gpt-5.6-luna', provider: 'openai-codex', label: 'gpt-5.6-luna' },
    { id: 'openai-codex/gpt-6.3-astra', provider: 'openai-codex', label: 'gpt-6.3-astra' },
    { id: 'openrouter/deepseek-v3', provider: 'openrouter', label: 'deepseek-v3' },
  );

  const liveRuns = new Map();
  const customHands = {
    async call(op) {
      if (op === 'discover') {
        return [
          makeAdapterDescriptor({
            id: 'pi',
            name: 'Pi',
            account: 'default',
            accountLabel: 'Pi',
            available: true,
            defaultModelId: 'openai-codex/gpt-6.3-astra',
            models: piModels,
            capabilities: { look: capabilitySupported(), ask: capabilitySupported(), full: capabilitySupported() },
          }),
        ];
      }
      if (op === 'statExternalSession') return { exists: false };
      return null;
    },
    async startRun(spec, handlers) {
      const mode = String(spec.promptText || '').includes('HUGE_REPLY')
        ? 'huge'
        : String(spec.promptText || '').includes('STREAM_HOLD')
          ? 'stream_hold'
          : 'shutdown_test';
      const state = { spec, handlers, aborted: false };
      liveRuns.set(spec.runId, state);

      if (mode === 'huge') {
        setTimeout(() => {
          handlers.onEvent({ kind: 'text_delta', delta: hugeReply });
          handlers.onDone({ status: 'completed', text: hugeReply, nativeSessionId: 'ns_huge' });
        }, 15);
      } else if (mode === 'stream_hold') {
        // Emit 1500 chars initially, then another chunk after 25ms, and stay running until aborted
        setTimeout(() => {
          if (state.aborted) return;
          handlers.onEvent({ kind: 'tool_start', callId: 'tc_live', name: 'bash', args: { command: 'npm test' }, summary: 'npm test' });
          handlers.onEvent({ kind: 'text_delta', delta: 'PREFIX_HEAD '.repeat(80) + '\nLIVE_TAIL_MARKER_42_ACTIVE_NOW' });
        }, 15);
      } else if (mode === 'shutdown_test') {
        setTimeout(() => {
          if (state.aborted) return;
          handlers.onEvent({ kind: 'text_delta', delta: 'Partial review before server restart' });
        }, 10);
      }
      return { started: true, runId: spec.runId };
    },
    async abortRun(runId) {
      const r = liveRuns.get(runId);
      if (r && !r.aborted) {
        r.aborted = true;
        // Simulate fast-settling Pi adapter emitting `status: 'cancelled'` on abort!
        r.handlers.onDone({ status: 'cancelled', text: 'Partial review before server restart' });
      }
      return { ok: true };
    },
    close() {},
  };

  const coord = new AgentCoordinator({ notebook: nb, hands: customHands });
  const dm = new DelegationManager({ notebook: nb });
  const srv = createV2Server({ notebook: nb, hands: customHands, coordinator: coord, delegations: dm, authToken: 'rel-tok' });
  const port = await new Promise(resolve => {
    srv.server.listen(0, '127.0.0.1', () => resolve(srv.server.address().port));
  });
  t.after(async () => { dm.close(); await srv.close(); nb.close(); });

  const parent = nb.createConversation({ title: 'Reliability Root', cwd: '/tmp', projectId: 'demo' });
  const u1 = nb.createNode({ conversationId: parent.id, kind: 'user', text: 'Run checks', setHead: true });
  const a1 = nb.createNode({ conversationId: parent.id, parentId: u1.id, kind: 'assistant', agentId: 'agy', text: 'Working', setHead: true });

  // 1. Spawn real stdio MCP server with short CHATTERING_MCP_MAX_WAIT_SEC=10 to verify wait clamping
  const mcp = spawn(process.execPath, [path.join(ROOT, 'harness', 'terminal', 'chattering-mcp.js')], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      CHATTERING_PORT: String(port),
      CHATTERING_TOKEN: 'rel-tok',
      CHATTERING_DELEGATION: '1',
      CHATTERING_CONV_ID: parent.id,
      CHATTERING_NODE_ID: a1.id,
      CHATTERING_AGENT_ID: 'agy',
      CHATTERING_ACCESS_MODE: 'full',
      CHATTERING_SESSION: 'v2:' + parent.id,
      CHATTERING_MCP_MAX_WAIT_SEC: '10',
    },
  });
  t.after(() => { try { mcp.kill(); } catch {} });

  let buf = '';
  const pending = new Map();
  mcp.stdout.setEncoding('utf8');
  mcp.stdout.on('data', chunk => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const p = pending.get(msg.id);
      if (p) { pending.delete(msg.id); p(msg); }
    }
  });
  const call = (id, method, params) => new Promise((resolve, reject) => {
    pending.set(id, resolve);
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error(`timeout ${id}`)); } }, 15000);
  });

  await call(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  const toolsList = await call(2, 'tools/list', {});
  const waitTool = toolsList.result.tools.find(x => x.name === 'delegate_wait');
  const readTool = toolsList.result.tools.find(x => x.name === 'delegate_read');
  const agentsTool = toolsList.result.tools.find(x => x.name === 'delegate_agents');
  const showTool = toolsList.result.tools.find(x => x.name === 'records_show');
  assert.equal(waitTool.inputSchema.properties.timeout_sec.maximum, 150, 'MCP delegate_wait advertises <=150s ceiling');
  assert.ok(readTool.inputSchema.properties.offset, 'delegate_read exposes offset');
  assert.ok(readTool.inputSchema.properties.max_chars, 'delegate_read exposes max_chars');
  assert.ok(agentsTool.inputSchema.properties.provider, 'delegate_agents exposes provider filter');
  assert.ok(showTool.inputSchema.properties.full && showTool.inputSchema.properties.offset, 'records_show exposes full & offset');

  // 2. Provider-grouped delegate_agents surfaces openai-codex/gpt-6.3-astra & claude-code/claude-opus-5-6 despite 70 alphabetical models ahead of them!
  const agentsRes = await call(3, 'tools/call', { name: 'delegate_agents', arguments: {} });
  const agentsTxt = agentsRes.result.content[0].text;
  assert.match(agentsTxt, /providers \(\d+ models across 5 providers/);
  assert.match(agentsTxt, /openai-codex \(2\): openai-codex\/gpt-6\.3-astra/);
  assert.match(agentsTxt, /claude-code \(2\): claude-code\/claude-opus-5-6/);

  const filteredRes = await call(4, 'tools/call', { name: 'delegate_agents', arguments: { provider: 'openai-codex' } });
  assert.match(filteredRes.result.content[0].text, /openai-codex\/gpt-6\.3-astra/);
  assert.ok(!filteredRes.result.content[0].text.includes('anthropic/claude-fable-1'));

  // 3. >70KB single-turn reply: delegate_wait notes truncation & delegate_read pages losslessly with offset!
  const spawnHuge = await call(5, 'tools/call', {
    name: 'delegate',
    arguments: { title: 'Huge Review', prompt: 'HUGE_REPLY', agent: 'pi', model: 'openai-codex/gpt-6.3-astra', wait: true },
  });
  const hugeBrief = spawnHuge.result.content[0].text;
  const hugeId = /Delegation (del_[a-f0-9]+)/.exec(hugeBrief)[1];
  assert.match(hugeBrief, /Summary truncated at 4,000 of \d[\d,]* chars — call delegate_read/);

  const chunk1 = dm.readDelegationTranscript(hugeId, { includeTools: false, tail: 1, maxChars: 25000 });
  assert.equal(chunk1.truncated, true);
  assert.ok(chunk1.nextOffset > 0 && chunk1.nextOffset < chunk1.totalChars);
  assert.ok(!chunk1.text.includes('pass smaller tail'), 'must not suggest smaller tail when already tail=1 & include_tools=false');
  assert.match(chunk1.text, new RegExp(`offset=${chunk1.nextOffset}`));

  // Page through entire transcript via real MCP delegate_read and verify both start and final line are retrieved
  const mcpP1 = await call(6, 'tools/call', { name: 'delegate_read', arguments: { id: hugeId, tail: 1, include_tools: false, offset: 0, max_chars: 30000 } });
  const t1 = mcpP1.result.content[0].text;
  const nextOff1 = Number(/offset=(\d+)/.exec(t1)[1]);
  assert.ok(t1.includes('Section 0000:'));
  const mcpP2 = await call(7, 'tools/call', { name: 'delegate_read', arguments: { id: hugeId, tail: 1, include_tools: false, offset: nextOff1, max_chars: 30000 } });
  const t2 = mcpP2.result.content[0].text;
  const nextOff2Match = /offset=(\d+)/.exec(t2);
  let tailText = t2;
  if (nextOff2Match) {
    const mcpP3 = await call(8, 'tools/call', { name: 'delegate_read', arguments: { id: hugeId, tail: 1, include_tools: false, offset: Number(nextOff2Match[1]), max_chars: 30000 } });
    tailText = mcpP3.result.content[0].text;
  }
  assert.ok(tailText.includes('Section 1199:'), 'paging reaches the final line of a >70KB reply');

  // 4. Live progress telemetry while streaming prose: output chars, active tool, last activity, live tail (not frozen head!)
  const spawnStream = await call(9, 'tools/call', {
    name: 'delegate',
    arguments: { title: 'Streaming Child', prompt: 'STREAM_HOLD', agent: 'pi', wait: false },
  });
  const streamId = /Delegation (del_[a-f0-9]+)/.exec(spawnStream.result.content[0].text)[1];
  await sleep(80);
  const waitCheckpoint = await call(10, 'tools/call', {
    name: 'delegate_wait',
    arguments: { ids: [streamId], timeout_sec: 1 },
  });
  const cpText = waitCheckpoint.result.content[0].text;
  assert.match(cpText, /Still running \(wait checkpoint reached/);
  assert.match(cpText, /output: \d[\d,]* chars/);
  assert.match(cpText, /last activity:/);
  assert.match(cpText, /active tool: bash \(npm test\)/);
  assert.match(cpText, /LIVE_TAIL_MARKER_42_ACTIVE_NOW/, 'running status surfaces live tail instead of frozen first 600 chars');

  // 5. Graceful server shutdown (`reason: 'shutdown'`) marks fast-aborting Pi child as `incomplete` (NOT `cancelled`)
  const shutdownDel = await dm.spawnDelegation({
    parentConversationId: parent.id,
    title: 'Shutdown Test Child',
    prompt: 'SHUTDOWN_TEST ' + 'X'.repeat(4000),
    agentId: 'pi',
    coordinator: coord,
    wait: false,
  });
  await sleep(40);
  await coord.stopConversation(shutdownDel.childConversation.id, null, { reason: 'shutdown' });
  await sleep(30);
  const afterShutdownDel = nb.getDelegation(shutdownDel.delegation.id);
  const afterShutdownNodes = nb.getConversationNodes(shutdownDel.childConversation.id);
  const asstNode = afterShutdownNodes.find(n => n.kind === 'assistant');
  assert.equal(asstNode.status, 'incomplete', 'shutdown marks child node incomplete, not cancelled');
  assert.match(asstNode.errorText, /Server restarted/);
  assert.equal(afterShutdownDel.status, 'incomplete', 'shutdown marks delegation incomplete, not cancelled');
  assert.equal(afterShutdownDel.cancelRequested, false, 'shutdown does not set cancelRequested so delegate_send can resume');
  assert.match(afterShutdownDel.errorText, /Server restarted/);

  // 6. timeline_events coalesces repeated delegation_updated rows and omits multi-KB prompt
  for (let i = 0; i < 15; i++) {
    nb.updateDelegation(shutdownDel.delegation.id, { resultSummary: `tick ${i}` }, { progressOnly: true });
  }
  const evRows = nb.db.prepare(
    "SELECT conversation_id, payload_json FROM timeline_events WHERE type = 'delegation_updated' AND payload_json LIKE ?"
  ).all(`%${shutdownDel.delegation.id}%`);
  const byConv = new Map();
  for (const r of evRows) {
    byConv.set(r.conversation_id, (byConv.get(r.conversation_id) || 0) + 1);
    const parsed = JSON.parse(r.payload_json);
    assert.equal(parsed.delegation.prompt, undefined, 'delegation_updated omits multi-KB prompt');
  }
  for (const [cid, count] of byConv.entries()) {
    assert.equal(count, 1, `expected 1 coalesced delegation_updated row for ${cid}, got ${count}`);
  }

  // Clean up streaming run
  await dm.controlDelegation(streamId, 'cancel', { stopConversation: cid => coord.stopConversation(cid) });
});

test('Pi adapter discover() honors defaultProvider/defaultModel in ~/.pi/agent/settings.json', async t => {
  const pi = require('../hands/adapters/pi.js');
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-pi-def-'));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));
  const agentDir = path.join(tmpHome, '.pi', 'agent');
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, 'settings.json'), JSON.stringify({
    defaultProvider: 'openai-codex',
    defaultModel: 'gpt-6.3-astra',
  }));
  const fakePi = path.join(tmpHome, 'fake-pi');
  fs.writeFileSync(fakePi, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "1.10.0"; exit 0; fi
printf "provider  model  context  max  thinking  images\\n"
printf "anthropic  claude-fable-5  1M  128K  yes  yes\\n"
printf "openai-codex  gpt-6.3-astra  1M  128K  yes  yes\\n"
`, { mode: 0o755 });

  const descs = await pi.discover({
    env: { ...process.env, HOME: tmpHome, PI_CODING_AGENT_DIR: agentDir, CHATTERING_PI: fakePi },
    refresh: true,
  });
  assert.equal(descs[0].defaultModelId, 'openai-codex/gpt-6.3-astra');
});
