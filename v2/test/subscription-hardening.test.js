'use strict';
// Regression & hardening test suite for Chattering v2 subscriptions, harnesses,
// plan-limits attribution, cross-harness delegation, universal goals, and Frog continuity.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { execFileSync } = require('node:child_process');

const { MasterNotebook } = require('../brain/notebook.js');
const { AgentCoordinator } = require('../brain/coordinator.js');
const { DelegationManager } = require('../brain/delegation-manager.js');
const { GoalManager } = require('../brain/goal-manager.js');
const { createV2Server } = require('../brain/server.js');
const { createV2Bridge } = require('../brain/v1-bridge.js');
const { makeAdapterDescriptor, capabilitySupported } = require('../protocol/schema.js');
const { findBwrap } = require('../hands/sandbox.js');

const claude = require('../hands/adapters/claude.js');
const codex = require('../hands/adapters/codex.js');
const agy = require('../hands/adapters/agy.js');
const muse = require('../hands/adapters/muse.js');
const pi = require('../hands/adapters/pi.js');
const { createPlanLimits } = require('../../plan-limits-service.js');

const ROOT = path.resolve(__dirname, '..', '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));

function makeFakeBin(dir, name, jsSource) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/usr/bin/env node\n${jsSource}\n`, { mode: 0o755 });
  return file;
}

async function waitUntil(fn, timeoutMs = 8000, label = 'condition') {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const val = await fn();
    if (val) return val;
    await sleep(25);
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

function makeMultiAccountCatalog() {
  return [
    makeAdapterDescriptor({
      id: 'claude',
      name: 'Claude Code',
      account: 'default',
      accountLabel: 'Claude Code',
      available: true,
      defaultModelId: 'claude-opus-4-6',
      models: [{ id: 'claude-opus-4-6', label: 'Claude Opus 4.6' }],
      capabilities: { look: capabilitySupported(), ask: capabilitySupported(), full: capabilitySupported() },
    }),
    makeAdapterDescriptor({
      id: 'claude',
      name: 'Claude Code',
      account: 'work',
      accountLabel: 'Claude Code (work)',
      available: true,
      defaultModelId: 'claude-opus-4-6',
      models: [{ id: 'claude-opus-4-6', label: 'Claude Opus 4.6' }],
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
      quota: { label: '12% of primary' },
      capabilities: { look: capabilitySupported(), ask: capabilitySupported(), full: capabilitySupported() },
    }),
    makeAdapterDescriptor({
      id: 'pi',
      name: 'Pi',
      account: 'default',
      accountLabel: 'Pi',
      available: true,
      defaultModelId: 'anthropic/claude-opus-4-6',
      models: [{ id: 'anthropic/claude-opus-4-6', label: 'Opus 4.6' }],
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
}

function makeMockHands({ catalog = makeMultiAccountCatalog(), delayMs = 20, onStart = null, onTurn = null } = {}) {
  const runs = new Map();
  const startedSpecs = [];
  const abortedRunIds = [];
  return {
    catalog,
    runs,
    startedSpecs,
    abortedRunIds,
    async call(op) {
      if (op === 'discover') return catalog;
      if (op === 'projectsList') return [];
      if (op === 'statExternalSession') return { exists: false };
      if (op === 'goalGitProbe') return { isGit: false };
      return null;
    },
    async startRun(spec, handlers) {
      startedSpecs.push(spec);
      let aborted = false;
      let done = false;
      let timer = null;
      const finish = async () => {
        if (done) return;
        done = true;
        if (aborted) {
          handlers.onDone({ status: 'cancelled', text: '' });
          return;
        }
        try {
          const out = typeof onTurn === 'function' ? await onTurn(spec, handlers) : { text: `ok:${spec.agentId}:${spec.accountId}` };
          if (aborted) {
            handlers.onDone({ status: 'cancelled', text: '' });
            return;
          }
          if (out && out.error) {
            handlers.onError(new Error(out.error));
            return;
          }
          handlers.onDone({
            status: 'completed',
            text: (out && out.text) || `ok:${spec.agentId}:${spec.accountId}`,
            nativeSessionId: `ns_${spec.agentId}_${spec.accountId}_${spec.runId}`,
            usage: { contextTokens: 100, outputTokens: 25, totalTokens: 125 },
          });
        } catch (e) {
          handlers.onError(e);
        }
      };
      const state = {
        spec,
        abort: () => {
          aborted = true;
          abortedRunIds.push(spec.runId);
          if (timer) { clearTimeout(timer); timer = null; }
          if (!done) {
            done = true;
            handlers.onDone({ status: 'cancelled', text: '' });
          }
        },
      };
      runs.set(spec.runId, state);
      if (typeof onStart === 'function') onStart(spec);
      if (delayMs >= 0) {
        timer = setTimeout(finish, delayMs);
        if (timer.unref) timer.unref();
      }
      return { started: true, runId: spec.runId };
    },
    async abortRun(runId) {
      const r = runs.get(runId);
      if (r) r.abort();
      return { ok: !!r };
    },
    async respondApproval() { return { ok: true }; },
    close() {},
  };
}

// ---------------------------------------------------------------------------
// 1. Delegation: account inheritance, strict refusal, delegate_send account,
//    parent stop/delete cancels children, concurrency cap
// ---------------------------------------------------------------------------
test('Delegation: inherits parent account, refuses unknown account strictly, exposes account on delegate_send, cancels children on parent stop/delete', async t => {
  const nb = new MasterNotebook(':memory:');
  const hands = makeMockHands({ delayMs: 25 });
  const coordinator = new AgentCoordinator({ notebook: nb, hands });
  const delegations = new DelegationManager({ notebook: nb, maxActivePerTree: 3 });
  const app = createV2Server({ notebook: nb, hands, coordinator, delegations });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const port = app.server.address().port;
  t.after(async () => {
    await app.close();
    nb.close();
  });

  const headers = { Authorization: `Bearer ${app.token}`, 'Content-Type': 'application/json' };
  const api = async (method, p, body) => {
    const r = await fetch(`http://127.0.0.1:${port}${p}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };

  // Create parent conversation running on Claude `work` subscription
  const conv = nb.createConversation({ title: 'Parent Work Sub', cwd: '/tmp' });
  await coordinator.sendMessage(conv.id, {
    text: 'start on claude work',
    targets: [{ agentId: 'claude', accountId: 'work', modelId: 'claude-opus-4-6', modelLabel: 'Claude Opus 4.6' }],
  });
  await waitUntil(() => {
    const c = nb.getConversation(conv.id);
    const head = c && c.headNodeId ? nb.getNode(c.headNodeId) : null;
    return head && head.status === 'completed';
  });

  // 1a. Omitting `account` when delegating to same harness MUST inherit `work` (never silently drop to `default`)
  const inherited = await api('POST', '/api/v2/delegations', {
    parentConversationId: conv.id,
    title: 'Inherited Work Child',
    prompt: 'check files',
    agent: 'claude',
    wait: true,
  });
  assert.equal(inherited.status, 201);
  assert.equal(inherited.body.delegation.accountId, 'work', 'must inherit parent claude work account');

  // 1b. Explicitly requesting an unknown subscription MUST fail with 400 UNKNOWN_ACCOUNT (never bill default!)
  const unknownAcct = await api('POST', '/api/v2/delegations', {
    parentConversationId: conv.id,
    title: 'Bad Sub',
    prompt: 'should fail',
    agent: 'claude',
    account: 'nonexistent-billing-acct',
  });
  assert.equal(unknownAcct.status, 400);
  assert.match(unknownAcct.body.error, /Unknown account "nonexistent-billing-acct"/i);

  // 1c. `delegate_send` via real stdio chattering-mcp.js supports explicit `account` switching
  const mcpPath = path.join(ROOT, 'harness', 'terminal', 'chattering-mcp.js');
  const mcpChild = spawn(process.execPath, [mcpPath], {
    env: {
      ...process.env,
      CHATTERING_PORT: String(port),
      CHATTERING_TOKEN: app.token,
      CHATTERING_DELEGATION: '1',
      CHATTERING_CONV_ID: conv.id,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => { try { mcpChild.kill(); } catch {} });

  const pendingRpc = new Map();
  let buf = '';
  mcpChild.stdout.setEncoding('utf8');
  mcpChild.stdout.on('data', chunk => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id != null && pendingRpc.has(msg.id)) {
        pendingRpc.get(msg.id)(msg);
        pendingRpc.delete(msg.id);
      }
    }
  });
  const mcpCall = (id, method, params) => new Promise((resolve, reject) => {
    pendingRpc.set(id, resolve);
    mcpChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    setTimeout(() => reject(new Error(`MCP timeout ${method}`)), 5000).unref();
  });

  await mcpCall(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  const toolsList = await mcpCall(2, 'tools/list', {});
  const sendSchema = toolsList.result.tools.find(x => x.name === 'delegate_send');
  assert.ok(sendSchema.inputSchema.properties.account, 'delegate_send schema exposes account parameter');

  const agentsOut = await mcpCall(3, 'tools/call', { name: 'delegate_agents', arguments: {} });
  assert.match(agentsOut.result.content[0].text, /12% of primary/, 'delegate_agents surfaces live quota');

  // Switch child from `work` -> `default` via `delegate_send` with `account`!
  const sendOut = await mcpCall(4, 'tools/call', {
    name: 'delegate_send',
    arguments: { id: inherited.body.delegation.id, message: 'follow up on default', account: 'default', wait: true },
  });
  assert.equal(sendOut.result.isError, undefined);
  assert.equal(hands.startedSpecs.at(-1).accountId, 'default', 'delegate_send forwarded explicit account override');

  // 1d. Parent STOP cancels live child + grandchild delegations (zero orphans) AND enforces concurrency cap
  const slowHands = makeMockHands({ delayMs: -1 }); // stays running until aborted!
  const nb2 = new MasterNotebook(':memory:');
  const coord2 = new AgentCoordinator({ notebook: nb2, hands: slowHands });
  const dels2 = new DelegationManager({ notebook: nb2, maxActivePerTree: 2 });
  const app2 = createV2Server({ notebook: nb2, hands: slowHands, coordinator: coord2, delegations: dels2 });
  await new Promise(r => app2.server.listen(0, '127.0.0.1', r));
  const port2 = app2.server.address().port;
  t.after(async () => { await app2.close(); nb2.close(); });

  const h2 = { Authorization: `Bearer ${app2.token}`, 'Content-Type': 'application/json' };
  const api2 = async (method, p, body) => {
    const r = await fetch(`http://127.0.0.1:${port2}${p}`, {
      method,
      headers: h2,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };

  const pConv = nb2.createConversation({ title: 'Parent Stop Test', cwd: '/tmp' });
  const c1 = await api2('POST', '/api/v2/delegations', { parentConversationId: pConv.id, title: 'Child 1', prompt: 'run', agent: 'claude' });
  const c2 = await api2('POST', '/api/v2/delegations', { parentConversationId: c1.body.delegation.childConversationId, title: 'Grandchild', prompt: 'run', agent: 'codex' });
  assert.equal(c1.status, 201);
  assert.equal(c2.status, 201);

  // 3rd active subagent in the same tree hits maxActivePerTree = 2!
  const c3 = await api2('POST', '/api/v2/delegations', { parentConversationId: pConv.id, title: 'Child 3', prompt: 'run', agent: 'pi' });
  assert.equal(c3.status, 429);
  assert.match(c3.body.error, /concurrency limit/i);

  // Stopping parent cancels BOTH child and grandchild!
  const stopRes = await api2('POST', `/api/v2/conversations/${pConv.id}/stop`, {});
  assert.equal(stopRes.status, 200);
  assert.equal(stopRes.body.cancelledDelegations.length, 2, 'parent stop cancelled child and grandchild');
  assert.equal(nb2.getDelegation(c1.body.delegation.id).status, 'cancelled');
  assert.equal(nb2.getDelegation(c2.body.delegation.id).status, 'cancelled');
  assert.equal(slowHands.abortedRunIds.length, 2, 'both underlying runs were aborted');
});

// ---------------------------------------------------------------------------
// 2. GoalManager: real planLimits.view() matching, rate-limit budget preservation,
//    auth-failure circuit breaker, timeout cancellation, cancellable crossover
// ---------------------------------------------------------------------------
test('GoalManager: real planLimits.view() failover, non-burning rate-limited rounds, auth circuit breaker, timeout & crossover cancellation', async t => {
  const nb = new MasterNotebook(':memory:');
  let failAuthMode = false;
  let rateLimitClaudeDefault = true;
  const hands = makeMockHands({
    delayMs: 15,
    onTurn: async spec => {
      if (failAuthMode) {
        return { error: '401 Unauthorized: OAuth token expired, please log in again' };
      }
      if (spec.agentId === 'claude' && spec.accountId === 'default' && rateLimitClaudeDefault) {
        return { error: '429 Too Many Requests: usage limit reached' };
      }
      return { text: 'Done cleanly!\nKey insight: failover worked.' };
    },
  });
  const coordinator = new AgentCoordinator({ notebook: nb, hands });
  const delegations = new DelegationManager({ notebook: nb });
  const goals = new GoalManager({ notebook: nb, delegations, attemptTimeoutMs: 220, judgeTimeoutMs: 220 });
  t.after(() => { goals.close(); delegations.close(); nb.close(); });

  // 2a. Real `planLimits.view()` format marks ONLY `claude:default` limited -> immediately picks `claude:work`!
  const conv1 = nb.createConversation({ title: 'Real PlanLimits View', cwd: '/tmp' });
  const resetAt = Date.now() + 60 * 60 * 1000;
  const g1 = await goals.startGoal({
    conversationId: conv1.id,
    objective: 'Finish on healthy claude:work seat',
    mode: 'goal',
    strategy: 'failover',
    maxRounds: 1,
    roster: [
      { agentId: 'claude', accountId: 'default', modelId: 'claude-opus-4-6' },
      { agentId: 'claude', accountId: 'work', modelId: 'claude-opus-4-6' },
    ],
    coordinator,
    hands,
    getPlanLimits: async () => ({
      providers: {
        'claude-code': { pool: 'p_def', state: 'limited', usedPercent: 100, resetsAt: resetAt, until: resetAt },
        'claude-code-work': { pool: 'p_work', state: 'ok', usedPercent: 10, resetsAt: resetAt, until: null },
      },
      pools: [
        { key: 'p_def', state: 'limited', routes: [{ cred: 'claude:default', providers: ['claude-code'] }], windows: [{ id: 'session', state: 'limited', limited: true, usedPercent: 100, resetsAt: resetAt }] },
        { key: 'p_work', state: 'ok', routes: [{ cred: 'claude:work', providers: ['claude-code-work'] }], windows: [{ id: 'session', state: 'ok', limited: false, usedPercent: 10, resetsAt: resetAt }] },
      ],
    }),
  });
  await waitUntil(() => nb.listGoalAttempts(g1.goal.id).some(a => a.status === 'passed' || a.status === 'champion'), 5000, 'claude:work attempt');
  const g1Attempts = nb.listGoalAttempts(g1.goal.id);
  assert.equal(g1Attempts[0].accountId, 'work', 'real planLimits.view() skipped limited claude:default and ran claude:work first');
  await goals.pauseGoal(g1.goal.id);

  // 2b. Rate-limited round must NOT burn `maxRounds: 1` before healthy seat 2 runs!
  const conv2 = nb.createConversation({ title: 'Rate Limit Does Not Burn Budget', cwd: '/tmp' });
  const g2 = await goals.startGoal({
    conversationId: conv2.id,
    objective: 'Failover without burning maxRounds=1',
    mode: 'goal',
    strategy: 'failover',
    maxRounds: 1,
    roster: [
      { agentId: 'claude', accountId: 'default', modelId: 'claude-opus-4-6' },
      { agentId: 'codex', accountId: 'default', modelId: 'gpt-5.4' },
    ],
    coordinator,
    hands,
  });
  const g2Done = await waitUntil(() => {
    const g = nb.getGoal(g2.goal.id);
    return g && ['achieved', 'budget_exhausted', 'paused'].includes(g.status) ? g : null;
  }, 5000, 'failover goal completes within maxRounds=1');
  const g2Atts = nb.listGoalAttempts(g2Done.id);
  assert.equal(g2Atts.length, 2, 'rate-limited claude attempt + successful codex attempt both ran despite maxRounds=1');
  assert.equal(g2Atts[0].status, 'rate_limited');
  assert.equal(g2Atts[1].agentId, 'codex');

  // 2c. Auth failure circuit breaker: when all seats fail 401, goal pauses immediately with auth error (never spins)
  failAuthMode = true;
  const conv3 = nb.createConversation({ title: 'Auth Failure Circuit Breaker', cwd: '/tmp' });
  const g3 = await goals.startGoal({
    conversationId: conv3.id,
    objective: 'Should pause on 401',
    mode: 'goal',
    strategy: 'failover',
    maxRounds: 5,
    roster: [{ agentId: 'codex', accountId: 'default', modelId: 'gpt-5.4' }],
    coordinator,
    hands,
  });
  const g3Paused = await waitUntil(() => {
    const g = nb.getGoal(g3.goal.id);
    return g && g.status === 'paused' ? g : null;
  }, 5000, 'goal paused on auth failure');
  assert.match(g3Paused.errorText, /failed authentication/i);
  assert.equal(nb.listGoalAttempts(g3Paused.id).length, 1, 'broken auth seat tried only once before circuit-breaking');
  failAuthMode = false;

  // 2d. Timed-out attempt cancels its running child delegation (zero leaked process) + cancellable crossover
  const hangHands = makeMockHands({ delayMs: -1 }); // hangs until aborted
  const coordHang = new AgentCoordinator({ notebook: nb, hands: hangHands });
  const conv4 = nb.createConversation({ title: 'Timeout & Crossover Cancel', cwd: '/tmp' });
  const g4 = await goals.startGoal({
    conversationId: conv4.id,
    objective: 'Hang then timeout cleanly',
    mode: 'goal',
    strategy: 'failover',
    maxRounds: 1,
    roster: [{ agentId: 'codex', accountId: 'default', modelId: 'gpt-5.4' }],
    coordinator: coordHang,
    hands: hangHands,
    stopConversation: cid => coordHang.stopConversation(cid),
  });
  const g4Done = await waitUntil(() => {
    const atts = nb.listGoalAttempts(g4.goal.id);
    return atts.length && atts[0].status === 'failed' ? atts[0] : null;
  }, 5000, 'timed-out attempt settled');
  assert.match(g4Done.errorText, /timed out.*cancelled/i);
  assert.equal(nb.getDelegation(g4Done.delegationId).status, 'cancelled', 'timed-out child delegation was explicitly cancelled');
  assert.ok(hangHands.abortedRunIds.length >= 1, 'hung child process was aborted on timeout');
  await goals.pauseGoal(g4.goal.id, { stopConversation: cid => coordHang.stopConversation(cid) });

  // Seed 2 attempts so triggerCrossover can launch, then cancel it via pauseGoal!
  const a1 = nb.createGoalAttempt({ goalId: g4.goal.id, conversationId: conv4.id, roundNum: 1, seatIndex: 0, agentId: 'claude', status: 'passed', keyInsight: 'idea A' });
  const a2 = nb.createGoalAttempt({ goalId: g4.goal.id, conversationId: conv4.id, roundNum: 1, seatIndex: 1, agentId: 'codex', status: 'passed', keyInsight: 'idea B' });
  const crossPromise = goals.triggerCrossover(g4.goal.id, {
    attemptIds: [a1.id, a2.id],
    target: { agentId: 'codex', accountId: 'default', modelId: 'gpt-5.4' },
    coordinator: coordHang,
    hands: hangHands,
    stopConversation: cid => coordHang.stopConversation(cid),
  });
  await waitUntil(() => hangHands.startedSpecs.length >= 2, 3000, 'crossover started');
  await goals.pauseGoal(g4.goal.id, { stopConversation: cid => coordHang.stopConversation(cid) });
  const crossRes = await crossPromise;
  assert.equal(crossRes.attempt.status, 'cancelled', 'pauseGoal cancelled in-flight triggerCrossover!');
});

// ---------------------------------------------------------------------------
// 3. v2 <-> plan-limits: Claude named account attribution, Codex named pool
//    isolation, Pi provider/model split, Muse refusal immediate pool creation
// ---------------------------------------------------------------------------
test('plan-limits v2 integration: Claude rate_limit_event, Codex named pool isolation, Pi provider split, and Muse refusal', () => {
  const memPools = {};
  const memRoutes = [];
  const store = {
    pools: () => ({ ...memPools }),
    routes: () => [...memRoutes],
    checks: () => ({}),
    savePool: (k, p) => { memPools[k] = p; },
    saveRoute: (account, cred, id, seenAt) => {
      const idx = memRoutes.findIndex(r => r.account === account && r.cred === cred);
      const row = { account, cred, pool: id.poolKey, plan: id.plan, planLabel: id.planLabel, seenAt };
      if (idx >= 0) memRoutes[idx] = row; else memRoutes.push(row);
    },
    saveCheck: () => {},
    record: () => {},
    once: () => true,
    prune: () => {},
  };
  let clock = 1_800_000_000_000;
  const pl = createPlanLimits({
    store,
    now: () => clock,
    readAs: async () => ({ found: [], results: [] }),
  });

  // Seed two separate Claude pools (`default` and `work`)
  store.saveRoute('', 'claude:default', { poolKey: 'claude:p_def', plan: 'max', planLabel: 'Claude Max' }, clock);
  store.saveRoute('', 'claude:work', { poolKey: 'claude:p_work', plan: 'max', planLabel: 'Claude Work' }, clock);
  const pl2 = createPlanLimits({ store, now: () => clock, readAs: async () => ({ found: [], results: [] }) });

  // Claude `rate_limit_event` on `work` updates ONLY `claude:p_work`, NOT `claude:p_def`!
  const rClaude = pl2.observe('', {
    harness: 'claude',
    claudeAccount: 'work',
    claudeEvent: {
      rateLimitType: 'five_hour',
      status: 'rejected',
      utilization: 1,
      resetsAt: Math.round((clock + 3600_000) / 1000),
    },
  });
  assert.equal(rClaude.ok, true);
  assert.equal(rClaude.pool, 'claude:p_work');

  // Pi `claude-code-work` provider maps to `claude:work`!
  assert.equal(pl2.credOfRoute({ provider: 'claude-code-work' }), 'claude:work');
  assert.equal(pl2.used('', { harness: '', provider: 'claude-code-work' }), true);

  // Named Codex account (`codex:work`) gets its OWN isolated pool (never contaminates default `codex`)!
  const rCodex = pl2.observe('', {
    harness: 'codex',
    accountId: 'work',
    codexLimits: {
      primary: { usedPercent: 85, windowDurationMins: 300, resetsAt: Math.round((clock + 7200_000) / 1000) },
    },
  });
  assert.equal(rCodex.ok, true);
  assert.equal(rCodex.pool, 'codex:work:owner');

  // Refusal on Muse creates a live pool immediately instead of dropping into `waiting` forever!
  const rMuse = pl2.observe('', {
    harness: 'muse',
    accountId: 'default',
    model: 'muse-wonder-1.0',
    error: 'quota exceeded, resets in 2 hours',
  });
  assert.equal(rMuse.ok, true);
  assert.equal(rMuse.pool, 'muse:owner');
  const view = pl2.view({ account: '', owner: true });
  assert.equal(view.providers['claude-code-work'].state, 'limited');
  assert.equal(view.providers['codex:work'].usedPercent, 85);
  assert.equal(view.models['muse/muse-wonder-1.0'].state, 'limited', 'model-scoped refusal on Muse lands in view.models immediately');
  // Unscoped refusal on Muse marks provider limited too
  pl2.observe('', { harness: 'muse', accountId: 'default', error: 'quota exceeded, resets in 2 hours' });
  const view2 = pl2.view({ account: '', owner: true });
  assert.equal(view2.providers['muse'].state, 'limited');
});

// ---------------------------------------------------------------------------
// 4. Per-harness hardening: Claude prepare+creds, Codex MCP env+resume fallback,
//    Agy parallel modeFile+EPIPE, Muse fork MCP+compaction+XDG isolation, Pi cache
// ---------------------------------------------------------------------------
test('Per-harness hardening: Claude creds/prepare, Codex MCP env/resume/auth, Agy modeFile/EPIPE, Muse fork/compaction/auth, Pi cache slot', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-hardening-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 4a. Claude: unsigned-in named account is `available: false`; signed-in named account runs `prepare()` on launch!
  const claudeHome = path.join(tmp, 'claude-home');
  fs.mkdirSync(path.join(claudeHome, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(claudeHome, '.claude', '.credentials.json'), '{}');
  fs.writeFileSync(path.join(claudeHome, '.claude', 'CLAUDE.md'), '# Shared instructions\n');
  fs.writeFileSync(path.join(claudeHome, '.claude', 'settings.json'), '{"theme":"dark"}');
  fs.mkdirSync(path.join(claudeHome, '.claude-accounts', 'work'), { recursive: true });
  fs.writeFileSync(path.join(claudeHome, '.claude-accounts', 'work', '.credentials.json'), '{}');
  fs.mkdirSync(path.join(claudeHome, '.claude-accounts', 'zz-empty'), { recursive: true });

  const fakeClaude = makeFakeBin(tmp, 'fake-claude', `
    if (process.argv.includes('--version')) { console.log('2.1.0'); process.exit(0); }
    const rl = require('node:readline').createInterface({ input: process.stdin });
    rl.on('line', line => {
      const m = JSON.parse(line);
      if (m.type === 'control_request') {
        console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id } }));
      } else if (m.type === 'user') {
        console.log(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { rateLimitType: 'five_hour', status: 'allowed', utilization: 0.42, resetsAt: 1900000000 } }));
        console.log(JSON.stringify({ type: 'result', subtype: 'success', session_id: 'cl-1', result: 'ok:' + process.env.CLAUDE_CONFIG_DIR }));
        process.exit(0);
      }
    });
  `);
  const claudeEnv = { ...process.env, HOME: claudeHome, CHATTERING_CLAUDE: fakeClaude };
  const claudeDescs = await claude.discover({ env: claudeEnv, refresh: true });
  const byClaudeAcct = Object.fromEntries(claudeDescs.map(d => [d.account, d]));
  assert.equal(byClaudeAcct.default.available, true);
  assert.equal(byClaudeAcct.work.available, true);
  assert.equal(byClaudeAcct['zz-empty'].available, false, 'unsigned-in named Claude account must report available: false');

  const claudeEvs = [];
  const claudeOut = await claude.runTurn({
    cwd: tmp,
    accountId: 'work',
    promptText: 'hi',
    accessMode: 'full',
    env: claudeEnv,
  }, ev => claudeEvs.push(ev)).done;
  assert.match(claudeOut.text, /\.claude-accounts\/work/);
  assert.ok(fs.existsSync(path.join(claudeHome, '.claude-accounts', 'work', 'CLAUDE.md')), 'claude.js called prepare() and synced CLAUDE.md symlink');
  assert.ok(fs.existsSync(path.join(claudeHome, '.claude-accounts', 'work', 'settings.json')), 'claude.js called prepare() and copied settings.json');
  assert.ok(claudeEvs.some(e => e.kind === 'rate_limit' && e.claudeEvent.utilization === 0.42), 'claude.js emits rate_limit event');

  // 4b. Codex: explicit `-c mcp_servers.chattering.env.*`, `thread/resume` fallback to `thread/start`, live `account/rateLimits/updated`, honest 401 discovery
  const codexHome = path.join(tmp, 'codex-home');
  fs.mkdirSync(path.join(codexHome, '.codex-accounts', 'unauth'), { recursive: true });
  const fakeCodex = makeFakeBin(tmp, 'fake-codex', `
    if (process.argv.includes('--version')) { console.log('codex 0.50.0'); process.exit(0); }
    const rl = require('node:readline').createInterface({ input: process.stdin });
    rl.on('line', line => {
      const m = JSON.parse(line);
      if (m.method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} }));
      else if (m.method === 'model/list') {
        if ((process.env.CODEX_HOME || '').endsWith('unauth')) {
          console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: 401, message: '401 Unauthorized: not logged in' } }));
        } else {
          console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { data: [{ id: 'gpt-5.4' }] } }));
        }
      } else if (m.method === 'account/rateLimits/read') {
        console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} }));
      } else if (m.method === 'thread/resume') {
        console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: 'thread not found' } }));
      } else if (m.method === 'thread/start') {
        console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { thread: { id: 'th-fresh' } } }));
      } else if (m.method === 'thread/inject_items') {
        console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'unsupported' } }));
      } else if (m.method === 'turn/start') {
        console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { turn: { id: 'tn-1' } } }));
        console.log(JSON.stringify({ jsonrpc: '2.0', method: 'account/rateLimits/updated', params: { primary: { usedPercent: 33 } } }));
        const hasEnvFlag = process.argv.some(a => a.includes('mcp_servers.chattering.env.CHATTERING_DELEGATION="1"'));
        console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { delta: 'fallback-ok:' + hasEnvFlag } }));
        console.log(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: 'tn-1', status: 'completed' } } }));
      }
    });
  `);
  const codexEnv = { ...process.env, HOME: codexHome, CHATTERING_CODEX: fakeCodex, CHATTERING_PORT: '7433' };
  const codexDescs = await codex.discover({ env: codexEnv, refresh: true });
  const byCodexAcct = Object.fromEntries(codexDescs.map(d => [d.account, d]));
  assert.equal(byCodexAcct.default.available, true);
  assert.equal(byCodexAcct.unauth.available, false, 'Codex unauthenticated account must report available: false');

  const codexEvs = [];
  const codexOut = await codex.runTurn({
    cwd: tmp,
    nativeSessionId: 'pruned-thread-id',
    handoffTurns: [{ role: 'user', text: 'earlier context' }],
    promptText: 'continue',
    accessMode: 'full',
    env: codexEnv,
  }, ev => codexEvs.push(ev)).done;
  assert.equal(codexOut.text, 'fallback-ok:true', 'Codex fell back from failed thread/resume AND passed -c mcp_servers.chattering.env.*');
  assert.ok(codexEvs.some(e => e.kind === 'rate_limit' && e.codexLimits.primary.usedPercent === 33), 'Codex emitted rate_limit event');

  // 4c. Agy: parallel fan-out uses distinct modeFiles (no collision) + immediate stderr auth exit is NOT masked by EPIPE
  const agyHome = path.join(tmp, 'agy-home');
  fs.mkdirSync(agyHome, { recursive: true });
  const seenModeFiles = [];
  const fakeAgyParallel = makeFakeBin(tmp, 'fake-agy-par', `
    const fs = require('node:fs');
    process.stdin.resume();
    process.stdin.once('data', () => {
      const mf = process.env.CHATTERING_MODE_FILE || '';
      console.log(JSON.stringify({ event: 'init', conversation_id: 'agy-p-' + process.pid }));
      console.log(JSON.stringify({ event: 'step_update', step_index: 1, delta: mf + '|' + fs.existsSync(mf), status: 'DONE' }));
      console.log(JSON.stringify({ event: 'result', conversation_id: 'agy-p-' + process.pid }));
      process.exit(0);
    });
  `);
  const agyEnv = { ...process.env, HOME: agyHome, XDG_CACHE_HOME: path.join(agyHome, '.cache'), CHATTERING_AGY: fakeAgyParallel, CHATTERING_PORT: '7433' };
  const [agyR1, agyR2] = await Promise.all([
    agy.runTurn({ cwd: tmp, conversationId: 'conv_same', runId: 'run_A', promptText: 'a', accessMode: 'full', env: agyEnv }, () => {}).done,
    agy.runTurn({ cwd: tmp, conversationId: 'conv_same', runId: 'run_B', promptText: 'b', accessMode: 'full', env: agyEnv }, () => {}).done,
  ]);
  const [mf1, ex1] = agyR1.text.split('|');
  const [mf2, ex2] = agyR2.text.split('|');
  assert.equal(ex1, 'true');
  assert.equal(ex2, 'true');
  assert.notEqual(mf1, mf2, 'parallel Agy runs on same conversation MUST get distinct modeFile paths');
  assert.equal(fs.existsSync(mf1), false, 'modeFile cleaned up after run');
  assert.equal(fs.existsSync(mf2), false, 'modeFile cleaned up after run');

  const fakeAgyAuthFail = makeFakeBin(tmp, 'fake-agy-auth', `
    process.stderr.write('401 Unauthorized: invalid antigravity token\\n');
    process.exit(1);
  `);
  await assert.rejects(
    () => agy.runTurn({
      cwd: tmp,
      runId: 'run_epipe',
      promptText: 'x'.repeat(200_000), // large enough to trigger EPIPE if child exits immediately!
      accessMode: 'full',
      env: { ...agyEnv, CHATTERING_AGY: fakeAgyAuthFail },
    }, () => {}).done,
    /401 Unauthorized/i,
    'Agy must surface stderr auth error instead of masking with EPIPE'
  );

  // 4d. Muse: fork attaches sessionMcp via session/resume, compaction emits compaction event, broken auth reports available: false, bwrap isolates alt account without XDG pollution
  const museHome = path.join(tmp, 'muse-home');
  fs.mkdirSync(path.join(museHome, '.muse-accounts', 'alt'), { recursive: true });
  const fakeMuse = makeFakeBin(tmp, 'fake-muse', `
    if (process.argv.includes('--version')) { console.log('muse 1.0'); process.exit(0); }
    const rl = require('node:readline').createInterface({ input: process.stdin });
    let sawForkResumeConfig = false;
    rl.on('line', line => {
      const m = JSON.parse(line);
      if (m.method === 'initialize') {
        if (process.env.FAKE_MUSE_UNAUTH === '1') {
          console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: 401, message: '401 Unauthorized: not signed in' } }));
          return;
        }
        console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { grantedCapabilities: ['sessionMcp'] } }));
      } else if (m.method === 'session/fork') {
        console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { session: { sessionId: 'ms-forked' } } }));
      } else if (m.method === 'session/resume') {
        sawForkResumeConfig = Boolean(m.params && m.params.config && m.params.config.mcpServers && m.params.config.mcpServers.chattering);
        console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { session: { sessionId: m.params.sessionId } } }));
      } else if (m.method === 'session/setApprovalMode' || m.method === 'session/setModel') {
        console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} }));
      } else if (m.method === 'turn/start') {
        console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { turnId: 'mt-1' } }));
        console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/completed', params: { item: { itemId: 'cmp-1', kind: 'compaction', outcome: 'compacted', summary: 'Compacted 10 turns', tokensBefore: 80000, tokensAfter: 12000 } } }));
        console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/delta', params: { itemId: 'msg-1', field: 'text', delta: 'forkMcp=' + sawForkResumeConfig + '|xdg=' + (process.env.XDG_CONFIG_HOME || 'clean') } }));
        console.log(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { turnId: 'mt-1', terminal: 'completed' } }));
      }
    });
  `);
  const museUnauthDescs = await muse.discover({
    cwd: tmp,
    refresh: true,
    env: { ...process.env, HOME: museHome, CHATTERING_MUSE: fakeMuse, FAKE_MUSE_UNAUTH: '1' },
  });
  assert.equal(museUnauthDescs[0].available, false, 'Muse discover reports available: false when initialize fails with auth error');

  const museEvs = [];
  const museOut = await muse.runTurn({
    cwd: tmp,
    accountId: 'alt',
    forkFrom: { nativeSessionId: 'ms-orig', nativeTurnId: 't-1' },
    promptText: 'forked turn',
    accessMode: 'full',
    env: { ...process.env, HOME: museHome, XDG_CONFIG_HOME: path.join(museHome, '.config'), CHATTERING_MUSE: fakeMuse, CHATTERING_PORT: '7433' },
  }, ev => museEvs.push(ev)).done;
  assert.match(museOut.text, /forkMcp=true/, 'Muse session/fork re-attached chattering MCP via session/resume');
  if (findBwrap(process.env)) {
    assert.ok(museOut.text.includes('xdg=' + path.join(museHome, '.config')), 'Muse alt account under bwrap did NOT pollute XDG_CONFIG_HOME');
  }
  assert.ok(fs.existsSync(path.join(museHome, '.muse-accounts', 'alt', 'data', 'muse')), 'Muse accountEnv created .../muse subdirs for bwrap Just look');
  assert.ok(museEvs.some(e => e.kind === 'compaction' && e.beforeTokens === 80000 && e.afterTokens === 12000), 'Muse emits canonical compaction events');

  // 4e. Pi: discover cache is keyed by HOME:PI_CODING_AGENT_DIR (no cross-env collision)
  const piHomeA = path.join(tmp, 'pi-a');
  const piHomeB = path.join(tmp, 'pi-b');
  fs.mkdirSync(piHomeA, { recursive: true });
  fs.mkdirSync(piHomeB, { recursive: true });
  const fakePi = makeFakeBin(tmp, 'fake-pi', `
    if (process.argv.includes('--version')) { console.log('1.10.0'); process.exit(0); }
    if (process.argv.includes('--list-models')) {
      const tag = (process.env.HOME || '').endsWith('pi-a') ? 'model-a' : 'model-b';
      console.log('provider  model  context  max-out  thinking  images');
      console.log('test  ' + tag + '  200k  16k  yes  yes');
      process.exit(0);
    }
  `);
  const piA = await pi.discover({ env: { ...process.env, HOME: piHomeA, CHATTERING_PI: fakePi } });
  const piB = await pi.discover({ env: { ...process.env, HOME: piHomeB, CHATTERING_PI: fakePi } });
  assert.equal(piA[0].models[0].id, 'test/model-a');
  assert.equal(piB[0].models[0].id, 'test/model-b', 'Pi discover cache must isolate distinct HOME/PI_CODING_AGENT_DIR slots');
});

// ---------------------------------------------------------------------------
// 5. Frog / v1-bridge continuity & rawTerminalCommand account isolation
// ---------------------------------------------------------------------------
test('v1-bridge sendProgrammatic preserves existing harness/account (Frog continuity) and rawTerminalCommand respects accountId', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-frog-bridge-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const workerPath = path.join(ROOT, 'v2', 'hands', 'worker.js');
  // Test rawTerminalCommand directly via a real Hands worker child process
  const workerChild = spawn(process.execPath, [workerPath], {
    env: { ...process.env, HOME: tmp },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  t.after(() => { try { workerChild.kill(); } catch {} });
  await new Promise(resolve => workerChild.once('message', m => { if (m && m.type === 'ready') resolve(); }));

  const rpcWorker = (op, args) => new Promise((resolve, reject) => {
    const id = Math.random().toString(36).slice(2);
    const onMsg = m => {
      if (!m || m.id !== id) return;
      workerChild.off('message', onMsg);
      if (m.ok) resolve(m.result); else reject(new Error(m.error && m.error.message));
    };
    workerChild.on('message', onMsg);
    workerChild.send({ id, op, args });
  });

  const clCmd = await rpcWorker('rawTerminalCommand', [{ agentId: 'claude', accountId: 'bigspin', cwd: tmp, nativeSessionId: 's1' }]);
  assert.match(clCmd.command, /CLAUDE_CONFIG_DIR=.*\.claude-accounts\/bigspin.*claude --resume s1/);
  const cxCmd = await rpcWorker('rawTerminalCommand', [{ agentId: 'codex', accountId: 'work', cwd: tmp, nativeSessionId: 't1' }]);
  assert.match(cxCmd.command, /CODEX_HOME=.*\.codex-accounts\/work.*codex resume t1/);
  const agCmd = await rpcWorker('rawTerminalCommand', [{ agentId: 'agy', accountId: 'agy-bigspin', cwd: tmp, nativeSessionId: 'c1' }]);
  assert.match(agCmd.command, /bwrap --dev-bind \/ \/ --bind ".*\.gemini-accounts\/agy-bigspin" ".*\.gemini\/antigravity-cli" -- agy --conversation c1/);
  const muCmd = await rpcWorker('rawTerminalCommand', [{ agentId: 'muse', accountId: 'alt', cwd: tmp, nativeSessionId: 'm1' }]);
  assert.match(muCmd.command, /XDG_CONFIG_HOME=.*\.muse-accounts\/alt\/config.*muse resume m1/);

  // Test sendProgrammatic preserves Claude `work` on follow-up without targets!
  const mockCatalog = makeMultiAccountCatalog();
  const launchedTargets = [];
  const fakeHostFactory = (_walls, opts = {}) => ({
    async call(op, ...args) {
      if (op === 'discover') return mockCatalog;
      if (op === 'runStart') {
        const spec = args[0];
        launchedTargets.push({ agentId: spec.agentId, accountId: spec.accountId, modelId: spec.modelId });
        setTimeout(() => {
          opts.onEvent && opts.onEvent({
            type: 'run_done',
            runId: spec.runId,
            outcome: { status: 'completed', text: `reply:${spec.agentId}:${spec.accountId}`, nativeSessionId: 'ns_' + spec.runId },
          });
        }, 15);
        return { started: true, runId: spec.runId };
      }
      return null;
    },
    stop() {},
  });

  const bridge = createV2Bridge({
    dbPath: ':memory:',
    appDir: ROOT,
    createHost: fakeHostFactory,
    principalFor: () => ({ id: 'owner', walls: null }),
  });
  t.after(() => bridge.close());

  const idOwner = { tier: 'owner', user: { id: 'owner', name: 'Maxime' } };
  // Start a conversation with explicit harness + subscription account (like Frog `start_conversation`)
  const started = await bridge.sendProgrammatic(idOwner, {
    cwd: tmp,
    title: 'Voice Started Claude Work',
    text: 'first turn',
    targetSpec: { agentId: 'claude', accountId: 'work', modelId: 'claude-opus-4-6' },
  });
  await waitUntil(() => {
    const c = bridge.notebook.getConversation(started.conversation.id);
    const h = c && c.headNodeId ? bridge.notebook.getNode(c.headNodeId) : null;
    return h && h.status === 'completed';
  });
  assert.deepEqual(launchedTargets[0], { agentId: 'claude', accountId: 'work', modelId: 'claude-opus-4-6' });

  // Send follow-up WITHOUT specifying targets (like Frog `send_to_conversation`) -> MUST stay on `claude / work`!
  const sent2 = await bridge.sendProgrammatic(idOwner, {
    convId: started.conversation.id,
    text: 'second turn by voice',
  });
  await waitUntil(() => {
    const n = sent2.assistantNodes && sent2.assistantNodes[0] ? bridge.notebook.getNode(sent2.assistantNodes[0].id) : null;
    return n && n.status === 'completed';
  });
  assert.deepEqual(launchedTargets[1], { agentId: 'claude', accountId: 'work', modelId: 'claude-opus-4-6' }, 'sendProgrammatic preserved claude/work instead of reverting to pi/default');

  // Strict refusal when Frog requests a non-existent subscription account!
  await assert.rejects(
    () => bridge.sendProgrammatic(idOwner, {
      cwd: tmp,
      text: 'bad account',
      targetSpec: { agentId: 'claude', accountId: 'does-not-exist' },
    }),
    /Unknown account "does-not-exist"/i
  );
});
