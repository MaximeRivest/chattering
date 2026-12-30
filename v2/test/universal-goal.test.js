'use strict';
// Comprehensive test suite for Chattering Universal Goal & Cross-Pollinating Autoresearch:
//   1. `v2/hands/goals.js` real git worktree isolation, snapshot refs, verifier metric extraction,
//      safe clean-only Apply Champion, and worktree cleanup
//   2. `GoalManager` parallel multi-harness Cross-Pollinating Autoresearch (Round 1 -> Cross-Pollination
//      Digest -> Round 2 branching from Champion -> target achieved -> manual Apply Champion)
//   3. Explicit on-demand Crossover synthesis (`triggerCrossover`) combining multiple harness branches
//   4. Rate-limit & plan-limits failover + Independent read-only cross-harness Judge
//   5. Real stdio MCP server (`harness/terminal/chattering-mcp.js`) `goal_get`, `goal_progress`, `goal_complete`
//   6. Multi-user & guest isolation through `v1-bridge.js`
//   7. Real headless Chromium E2E: Goal Setup Modal, live WebSocket Goal Control Bar, Goal Ledger,
//      Cross-Pollination Digest, Metric Bars, Open competitor conversation, Crossover, Apply Champion, E-Ink.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, execFileSync } = require('node:child_process');
const { MasterNotebook } = require('../brain/notebook.js');
const { AgentCoordinator } = require('../brain/coordinator.js');
const { DelegationManager } = require('../brain/delegation-manager.js');
const { GoalManager } = require('../brain/goal-manager.js');
const { createV2Server } = require('../brain/server.js');
const { createV2Bridge } = require('../brain/v1-bridge.js');
const goalHands = require('../hands/goals.js');
const { makeAdapterDescriptor, capabilitySupported } = require('../protocol/schema.js');
const { chromiumBinary, chromiumAvailable, CHROMIUM_TEST_FLAGS } = require('../../test/helpers/chromium.js');

const ROOT = path.resolve(__dirname, '..', '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const skipBrowser = !chromiumAvailable() ? 'Chromium required for browser E2E test' : false;

function initTempGitRepo(prefix = 'ch2-goal-repo-', initialScore = 10) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.writeFileSync(path.join(dir, 'score.json'), JSON.stringify({ value: initialScore, notes: ['baseline'] }, null, 2) + '\n');
  fs.writeFileSync(
    path.join(dir, 'bench.js'),
    "const fs = require('node:fs');\nconst d = JSON.parse(fs.readFileSync('score.json', 'utf8'));\nconsole.log('metric: ' + d.value);\n"
  );
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@chattering.local'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Chattering Test'], { cwd: dir });
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'initial baseline'], { cwd: dir });
  return dir;
}

function makeGoalMockHands({ worktreeHome, onTurn } = {}) {
  const home = worktreeHome || os.tmpdir();
  const env = { ...process.env, HOME: home, XDG_CACHE_HOME: path.join(home, '.cache') };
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
      id: 'claude',
      name: 'Claude Code',
      account: 'work',
      accountLabel: 'Claude Code (work)',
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
  ];

  const runs = new Map();
  return {
    catalog,
    runs,
    async call(op, args = []) {
      const a = Array.isArray(args) ? args : [args];
      if (op === 'discover') return catalog;
      if (op === 'projectsList') return [];
      if (op === 'statExternalSession') return { exists: false };
      if (op === 'goalGitProbe') return goalHands.goalGitProbe(a[0]);
      if (op === 'goalWorktreeCreate') return goalHands.goalWorktreeCreate(a[0], env);
      if (op === 'goalWorktreeSnapshot') return goalHands.goalWorktreeSnapshot(a[0]);
      if (op === 'goalVerifyCommand') return goalHands.goalVerifyCommand(a[0]);
      if (op === 'goalWorktreeApply') return goalHands.goalWorktreeApply(a[0]);
      if (op === 'goalWorktreeCleanup') return goalHands.goalWorktreeCleanup(a[0], env);
      return null;
    },
    async startRun(spec, handlers) {
      let aborted = false;
      const state = { spec, abort: () => { aborted = true; } };
      runs.set(spec.runId, state);

      const timer = setTimeout(async () => {
        if (aborted) return handlers.onDone({ status: 'cancelled', text: '' });
        try {
          const out = typeof onTurn === 'function' ? await onTurn(spec) : { text: `Key insight: ${spec.agentId} completed.` };
          if (aborted) return handlers.onDone({ status: 'cancelled', text: '' });
          if (out && out.error) {
            handlers.onEvent({ kind: 'text_delta', delta: '' });
            handlers.onDone({ status: 'failed', errorText: out.error, text: '' });
            return;
          }
          const reply = (out && out.text) || `Key insight: ${spec.agentId} finished.`;
          handlers.onEvent({ kind: 'text_delta', delta: reply });
          const usage = (out && out.usage) || { contextTokens: 1400, output: 240 };
          handlers.onEvent({ kind: 'usage', usage });
          handlers.onDone({ status: 'completed', text: reply, usage });
        } catch (err) {
          handlers.onDone({ status: 'failed', errorText: err.message || String(err), text: '' });
        }
      }, 20);

      state.abort = () => {
        aborted = true;
        clearTimeout(timer);
        handlers.onDone({ status: 'cancelled', text: '' });
      };
      return { started: true, runId: spec.runId };
    },
    async abortRun(runId) {
      const r = runs.get(runId);
      if (r) r.abort();
      return { ok: true };
    },
  };
}

async function waitUntil(fn, timeoutMs = 10000, msg = 'condition') {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(30);
  }
  throw new Error('Timed out waiting for: ' + msg);
}

test('1. Hands git worktree isolation, snapshot refs, metric verifier, safe Apply, and cleanup', async t => {
  const repo = initTempGitRepo('ch2-goal-wt-', 10);
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-goal-home-'));
  const env = { ...process.env, HOME: fakeHome, XDG_CACHE_HOME: path.join(fakeHome, '.cache') };
  t.after(() => {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(fakeHome, { recursive: true, force: true });
  });

  const probe = await goalHands.goalGitProbe(repo);
  assert.equal(probe.isGit, true);
  assert.equal(probe.dirty, false);
  assert.ok(probe.headCommit);

  const wt = await goalHands.goalWorktreeCreate({
    repoRoot: probe.repoRoot,
    goalId: 'goal_test1',
    attemptId: 'gatt_a1',
    baseCommit: probe.headCommit,
  }, env);
  assert.ok(fs.existsSync(wt.worktreePath));
  assert.ok(wt.worktreePath.startsWith(path.join(fakeHome, '.cache', 'chattering', 'goal-worktrees')));

  // Modify inside worktree; main repo must remain completely clean!
  fs.writeFileSync(path.join(wt.worktreePath, 'score.json'), JSON.stringify({ value: 88, notes: ['vectorized'] }, null, 2) + '\n');
  assert.equal((await goalHands.goalGitProbe(repo)).dirty, false);

  const snap = await goalHands.goalWorktreeSnapshot({
    repoRoot: probe.repoRoot,
    worktreePath: wt.worktreePath,
    baseCommit: probe.headCommit,
    goalId: 'goal_test1',
    attemptId: 'gatt_a1',
  });
  assert.equal(snap.hasChanges, true);
  assert.notEqual(snap.headCommit, probe.headCommit);
  assert.match(snap.diffStat, /score\.json/);
  assert.match(snap.diffPreview, /88/);

  // Deterministic verifier + metric extraction
  const ver = await goalHands.goalVerifyCommand({
    cwd: wt.worktreePath,
    command: 'node bench.js',
    timeoutSec: 15,
  });
  assert.equal(ver.passed, true);
  assert.equal(ver.exitCode, 0);
  assert.equal(ver.metricValue, 88);

  // Dirty target workspace MUST be refused safely!
  fs.writeFileSync(path.join(repo, 'untracked-edit.txt'), 'wip');
  fs.writeFileSync(path.join(repo, 'score.json'), JSON.stringify({ value: 11 }, null, 2) + '\n');
  await assert.rejects(() => goalHands.goalWorktreeApply({
    repoRoot: probe.repoRoot,
    baseCommit: probe.headCommit,
    championCommit: snap.headCommit,
  }), /uncommitted changes/i);

  // Clean workspace applies cleanly!
  execFileSync('git', ['checkout', '--', 'score.json'], { cwd: repo });
  fs.rmSync(path.join(repo, 'untracked-edit.txt'));
  const applied = await goalHands.goalWorktreeApply({
    repoRoot: probe.repoRoot,
    baseCommit: probe.headCommit,
    championCommit: snap.headCommit,
  });
  assert.equal(applied.applied, true);
  const afterScore = JSON.parse(fs.readFileSync(path.join(repo, 'score.json'), 'utf8'));
  assert.equal(afterScore.value, 88);

  // Cleanup removes worktrees and refs
  await goalHands.goalWorktreeCleanup({
    repoRoot: probe.repoRoot,
    goalId: 'goal_test1',
    worktreePaths: [wt.worktreePath],
  }, env);
  assert.equal(fs.existsSync(wt.worktreePath), false);
});

test('2. Parallel multi-harness Cross-Pollinating Autoresearch (Round 1 -> Digest -> Round 2 from Champion -> Apply)', async t => {
  const repo = initTempGitRepo('ch2-goal-cp-', 10);
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-goal-cp-home-'));
  t.after(() => {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(fakeHome, { recursive: true, force: true });
  });

  const nb = new MasterNotebook(':memory:');
  const observedPrompts = [];
  const observedStartingValues = [];
  let managerRef = null;

  const hands = makeGoalMockHands({
    worktreeHome: fakeHome,
    onTurn: async spec => {
      observedPrompts.push({ agentId: spec.agentId, prompt: spec.promptText, cwd: spec.cwd });
      const cur = JSON.parse(fs.readFileSync(path.join(spec.cwd, 'score.json'), 'utf8'));
      observedStartingValues.push({ agentId: spec.agentId, startVal: cur.value, isRound2: /Round 2\//.test(spec.promptText) });

      const isRound2 = /Round 2\//.test(spec.promptText);
      let nextVal = cur.value;
      let insight = '';
      if (!isRound2) {
        if (spec.agentId === 'claude') { nextVal = 40; insight = 'Cache lookup table removes repeated parsing.'; }
        else if (spec.agentId === 'codex') { nextVal = 72; insight = 'Batching I/O yields 7x throughput jump.'; }
        else if (spec.agentId === 'agy') { nextVal = 55; insight = 'Pre-allocating buffers cuts GC stalls.'; }
      } else {
        // Round 2 starts from Codex's Champion (72)!
        if (spec.agentId === 'claude') { nextVal = 98; insight = 'Combined Codex I/O batching with Claude lookup cache + Agy buffer pool -> 98!'; }
        else if (spec.agentId === 'codex') { nextVal = 81; insight = 'Tuned batch size to 64.'; }
        else { nextVal = 79; insight = 'Inline ring buffer over batching.'; }
      }

      fs.writeFileSync(
        path.join(spec.cwd, 'score.json'),
        JSON.stringify({ value: nextVal, notes: [...cur.notes, `${spec.agentId}:${nextVal}`] }, null, 2) + '\n'
      );
      if (managerRef) {
        managerRef.reportProgress({
          conversationId: spec.conversationId,
          hypothesis: `${spec.agentId} hypothesis (${nextVal})`,
          keyInsight: insight,
          percentComplete: isRound2 ? 95 : 50,
        });
      }
      return { text: `Tested approach -> score=${nextVal}\nKey insight: ${insight}` };
    },
  });

  const coordinator = new AgentCoordinator({ notebook: nb, hands });
  const delegations = new DelegationManager({ notebook: nb });
  const goals = new GoalManager({ notebook: nb, delegations });
  managerRef = goals;
  t.after(() => { goals.close(); delegations.close(); nb.close(); });

  const conv = nb.createConversation({ title: 'Optimize Throughput', cwd: repo, projectId: 'bench-app' });

  const started = await goals.startGoal({
    conversationId: conv.id,
    objective: 'Maximize benchmark throughput to >= 95',
    mode: 'autoresearch',
    strategy: 'cross_pollinate',
    metricName: 'throughput',
    metricDirection: 'maximize',
    metricTarget: 95,
    verifyCmd: 'node bench.js',
    maxRounds: 4,
    roster: [
      { agentId: 'claude', accountId: 'default', modelId: 'claude-opus-4-5' },
      { agentId: 'codex', accountId: 'default', modelId: 'gpt-5.4' },
      { agentId: 'agy', accountId: 'default', modelId: 'gemini-4-neon' },
    ],
    coordinator,
    hands,
  });

  assert.equal(started.goal.strategy, 'cross_pollinate');

  const finalGoal = await waitUntil(() => {
    const g = nb.getGoal(started.goal.id);
    return g && g.status === 'achieved' ? g : null;
  }, 15000, 'goal achieved');

  assert.equal(finalGoal.currentRound, 2);
  assert.equal(finalGoal.bestMetric, 98);

  const attempts = nb.listGoalAttempts(finalGoal.id);
  assert.equal(attempts.length, 6, '3 attempts in R1 + 3 attempts in R2');

  // Verify Round 2 branched directly from Round 1 Champion (72)!
  const r2Starts = observedStartingValues.filter(x => x.isRound2);
  assert.equal(r2Starts.length, 3);
  for (const s of r2Starts) {
    assert.equal(s.startVal, 72, `${s.agentId} Round 2 must start from Round 1 Champion commit (72)`);
  }

  // Verify Cross-Pollination Digest fed ALL Round 1 peer insights into Round 2 prompts!
  const r2Prompts = observedPrompts.filter(x => /Round 2\//.test(x.prompt));
  assert.equal(r2Prompts.length, 3);
  for (const p of r2Prompts) {
    assert.match(p.prompt, /Cross-Pollination Digest \(after Round 1\)/);
    assert.match(p.prompt, /Cache lookup table/);
    assert.match(p.prompt, /Batching I\/O/);
    assert.match(p.prompt, /Pre-allocating buffers/);
  }

  // Verify every attempt is ALSO a live inspectable child conversation in the Delegation Graph!
  const graph = nb.getDelegationGraphForConversation(conv.id);
  assert.equal(graph.delegations.length, 6);

  // Main repo working tree is STILL untouched (10) until user clicks Apply Champion!
  assert.equal(JSON.parse(fs.readFileSync(path.join(repo, 'score.json'), 'utf8')).value, 10);

  // Apply Champion -> main repo now has 98!
  const applied = await goals.applyChampion(finalGoal.id, { hands });
  assert.equal(applied.applied, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(repo, 'score.json'), 'utf8')).value, 98);

  // Explicit on-demand Crossover synthesis combining 2 specific attempts!
  const r1Claude = attempts.find(a => a.roundNum === 1 && a.agentId === 'claude');
  const r1Agy = attempts.find(a => a.roundNum === 1 && a.agentId === 'agy');
  const cross = await goals.triggerCrossover(finalGoal.id, {
    attemptIds: [r1Claude.id, r1Agy.id],
    target: { agentId: 'codex', accountId: 'default', modelId: 'gpt-5.4' },
    coordinator,
    hands,
  });
  assert.equal(cross.attempt.kind, 'crossover');
  assert.deepEqual(cross.attempt.parentAttemptIds, [r1Claude.id, r1Agy.id]);
  const crossPrompt = observedPrompts[observedPrompts.length - 1].prompt;
  assert.match(crossPrompt, /Cross-Pollination Synthesis/);
  assert.match(crossPrompt, /Cache lookup table/);
  assert.match(crossPrompt, /Pre-allocating buffers/);
});

test('3. Rate-limit failover + Independent cross-harness read-only Judge + waiting_reset', async t => {
  const repo = initTempGitRepo('ch2-goal-failover-', 10);
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-goal-fo-home-'));
  t.after(() => {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(fakeHome, { recursive: true, force: true });
  });

  const nb = new MasterNotebook(':memory:');
  const judgeSpecs = [];
  const hands = makeGoalMockHands({
    worktreeHome: fakeHome,
    onTurn: async spec => {
      // Independent Judge prompt detection
      if (spec.promptText.includes('chattering-goal-judge')) {
        judgeSpecs.push(spec);
        return {
          text: '```json\n{"achieved":true,"verdict":"achieved","score":94,"strengths":["clean"],"weaknesses":[],"ideas_to_steal":["modular pipeline"],"summary":"Verified end-to-end."}\n```',
        };
      }
      if (spec.agentId === 'claude') {
        return { error: '429 Too Many Requests: rate limit exceeded for claude' };
      }
      // Codex succeeds after Claude hits rate limit!
      fs.writeFileSync(path.join(spec.cwd, 'score.json'), JSON.stringify({ value: 50 }, null, 2) + '\n');
      return { text: 'Completed refactor.\nKey insight: Codex handled failover cleanly.' };
    },
  });

  const coordinator = new AgentCoordinator({ notebook: nb, hands });
  const delegations = new DelegationManager({ notebook: nb });
  const goals = new GoalManager({ notebook: nb, delegations });
  t.after(() => { goals.close(); delegations.close(); nb.close(); });

  const conv = nb.createConversation({ title: 'Failover Goal', cwd: repo, projectId: 'fo-app' });
  const started = await goals.startGoal({
    conversationId: conv.id,
    objective: 'Refactor pipeline and verify with independent judge',
    mode: 'goal',
    strategy: 'failover',
    verifyCmd: 'node bench.js',
    maxRounds: 4,
    roster: [
      { agentId: 'claude', accountId: 'default', modelId: 'claude-opus-4-5' },
      { agentId: 'codex', accountId: 'default', modelId: 'gpt-5.4' },
    ],
    judge: { agentId: 'agy', accountId: 'default', modelId: 'gemini-4-neon' },
    coordinator,
    hands,
  });

  const done = await waitUntil(() => {
    const g = nb.getGoal(started.goal.id);
    return g && g.status === 'achieved' ? g : null;
  }, 15000, 'failover goal achieved');

  const attempts = nb.listGoalAttempts(done.id);
  assert.equal(attempts[0].agentId, 'claude');
  assert.equal(attempts[0].status, 'rate_limited');
  assert.equal(attempts[1].agentId, 'codex');
  assert.equal(attempts[1].judgeScore, 94);
  assert.equal(judgeSpecs.length, 1);
  assert.equal(judgeSpecs[0].accessMode, 'look', 'Independent judge MUST run read-only (look)');

  // Plan-limits exhaustion triggers waiting_reset cleanly!
  const conv2 = nb.createConversation({ title: 'Plan Limited Goal', cwd: repo, projectId: 'fo-app' });
  const resetAt = Date.now() + 30 * 60 * 1000;
  const limited = await goals.startGoal({
    conversationId: conv2.id,
    objective: 'Wait for quota reset',
    mode: 'goal',
    strategy: 'failover',
    roster: [{ agentId: 'claude', accountId: 'default', modelId: 'claude-opus-4-5' }],
    coordinator,
    hands,
    getPlanLimits: async () => ({
      pools: [{ provider: 'claude', account: 'default', state: 'limited', usedPercent: 100, resetsAt: resetAt }],
    }),
  });
  const waiting = await waitUntil(() => {
    const g = nb.getGoal(limited.goal.id);
    return g && g.status === 'waiting_reset' ? g : null;
  }, 5000, 'waiting_reset');
  assert.ok(waiting.waitUntilMs >= Date.now());
  await goals.pauseGoal(limited.goal.id);
});

test('4. Real stdio MCP server goal_get, goal_progress, and goal_complete tools', async t => {
  const nb = new MasterNotebook(':memory:');
  const hands = makeGoalMockHands();
  const coordinator = new AgentCoordinator({ notebook: nb, hands });
  const app = createV2Server({ notebook: nb, hands, coordinator });
  await new Promise(r => app.server.listen(0, '127.0.0.1', r));
  const port = app.server.address().port;
  t.after(async () => { await app.close(); nb.close(); });

  const conv = nb.createConversation({ title: 'MCP Goal Root', cwd: '/tmp', projectId: 'demo' });
  const goal = nb.createGoal({
    conversationId: conv.id,
    objective: 'Achieve 99% coverage',
    mode: 'goal',
    strategy: 'cross_pollinate',
    status: 'active',
    roster: [{ agentId: 'claude', accountId: 'default', modelId: 'claude-opus-4-5' }],
  });

  const child = spawn(process.execPath, [path.join(ROOT, 'harness', 'terminal', 'chattering-mcp.js')], {
    env: {
      ...process.env,
      CHATTERING_PORT: String(port),
      CHATTERING_DELEGATION: '1',
      CHATTERING_CONV_ID: conv.id,
      CHATTERING_AGENT_ID: 'claude',
      CHATTERING_ACCESS_MODE: 'full',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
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

  const listed = (await call(1, 'tools/list', {})).result.tools.map(x => x.name);
  for (const name of ['goal_get', 'goal_progress', 'goal_complete']) {
    assert.ok(listed.includes(name), `missing MCP goal tool: ${name}`);
  }

  const getRes = await call(2, 'tools/call', { name: 'goal_get', arguments: {} });
  assert.match(getRes.result.content[0].text, /Achieve 99% coverage/);

  const progRes = await call(3, 'tools/call', {
    name: 'goal_progress',
    arguments: { hypothesis: 'Add property tests', key_insight: 'Edge cases in parser', current_work: 'Writing tests', percent_complete: 65 },
  });
  assert.match(progRes.result.content[0].text, /65%/);
  assert.equal(nb.getGoal(goal.id).percentComplete, 65);

  const compRes = await call(4, 'tools/call', {
    name: 'goal_complete',
    arguments: { status: 'complete', summary: '99.4% coverage verified', evidence: 'npm test passed 120/120' },
  });
  assert.match(compRes.result.content[0].text, /complete/);
  assert.equal(nb.getGoal(goal.id).percentComplete, 100);
});

test('5. Multi-user & guest isolation through v1-bridge.js for Universal Goals', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-goal-iso-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const sharedProj = path.join(tmp, 'shared-proj');
  const privateProj = path.join(tmp, 'private-proj');
  fs.mkdirSync(sharedProj, { recursive: true });
  fs.mkdirSync(privateProj, { recursive: true });

  const mockHands = makeGoalMockHands({ worktreeHome: tmp });
  const fakeCreateHost = () => ({
    call: (op, ...args) => {
      if (op === 'runStart') {
        return mockHands.startRun(args[0], { onEvent: () => {}, onDone: () => {}, onError: () => {} });
      }
      return mockHands.call(op, args);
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

  const aliceConv = bridge.notebook.createConversation({
    title: 'Alice Goal',
    cwd: privateProj,
    projectId: 'private-proj',
    ownerId: 'alice',
    ownerAccount: 'alice',
  });
  const startAlice = await reqJson(alice, 'POST', `/api/v2/conversations/${aliceConv.id}/goal`, {
    objective: 'Alice private goal',
    roster: [{ agentId: 'claude', accountId: 'default', modelId: 'claude-opus-4-5' }],
  });
  assert.equal(startAlice.status, 201);
  const goalId = startAlice.body.goal.id;

  // Bob CANNOT see, edit, pause, crossover, apply, or delete Alice's goal!
  assert.equal((await reqJson(bob, 'GET', `/api/v2/goals/${goalId}`)).status, 403);
  assert.equal((await reqJson(bob, 'PATCH', `/api/v2/goals/${goalId}`, { objective: 'hijack' })).status, 403);
  assert.equal((await reqJson(bob, 'POST', `/api/v2/goals/${goalId}/pause`, {})).status, 403);
  assert.equal((await reqJson(bob, 'DELETE', `/api/v2/goals/${goalId}`)).status, 403);

  // Guest CANNOT put non-Pi harnesses in roster or judge!
  const guestConv = bridge.notebook.createConversation({
    title: 'Guest Goal',
    cwd: sharedProj,
    projectId: 'shared-proj',
    ownerId: 'guest1',
    ownerAccount: '',
  });
  const badRoster = await reqJson(guest, 'POST', `/api/v2/conversations/${guestConv.id}/goal`, {
    objective: 'Try Claude as guest',
    roster: [{ agentId: 'claude', accountId: 'default', modelId: 'claude-opus-4-5' }],
  });
  assert.equal(badRoster.status, 403);

  const badJudge = await reqJson(guest, 'POST', `/api/v2/conversations/${guestConv.id}/goal`, {
    objective: 'Try Codex judge as guest',
    roster: [{ agentId: 'pi', accountId: 'default', modelId: 'anthropic/claude-sonnet-4-5' }],
    judge: { agentId: 'codex', accountId: 'default', modelId: 'gpt-5.4' },
  });
  assert.equal(badJudge.status, 403);

  // Pause Alice's goal cleanly before close
  assert.equal((await reqJson(alice, 'POST', `/api/v2/goals/${goalId}/pause`, {})).status, 200);
});

test('6. Real Chromium E2E: Goal Setup Modal, Live Goal Control Bar, Cross-Pollination Ledger, Open Attempt, Crossover, Apply Champion, E-Ink', { skip: skipBrowser, timeout: 45000 }, async t => {
  const repo = initTempGitRepo('ch2-goal-e2e-', 10);
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-goal-e2e-home-'));
  t.after(() => {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(fakeHome, { recursive: true, force: true });
  });

  const nb = new MasterNotebook(':memory:');
  let serverApp = null;
  const hands = makeGoalMockHands({
    worktreeHome: fakeHome,
    onTurn: async spec => {
      const cur = JSON.parse(fs.readFileSync(path.join(spec.cwd, 'score.json'), 'utf8'));
      const isCrossover = spec.promptText.includes('chattering-goal-crossover');
      const isR2 = /Round 2\//.test(spec.promptText);
      let nextVal = cur.value;
      let insight = '';
      if (isCrossover) {
        nextVal = 112;
        insight = 'Manual crossover combined Claude + Codex for 112!';
      } else if (!isR2) {
        nextVal = spec.agentId === 'codex' ? 68 : 44;
        insight = spec.agentId === 'codex' ? 'Codex batching reached 68' : 'Claude caching reached 44';
      } else {
        nextVal = spec.agentId === 'claude' ? 96 : 82;
        insight = spec.agentId === 'claude' ? 'Cross-pollinated batching + caching hit 96!' : 'Tuned Codex hit 82';
      }
      fs.writeFileSync(path.join(spec.cwd, 'score.json'), JSON.stringify({ value: nextVal, notes: [...cur.notes, `${spec.agentId}:${nextVal}`] }, null, 2) + '\n');
      if (serverApp && serverApp.goals) {
        serverApp.goals.reportProgress({
          conversationId: spec.conversationId,
          hypothesis: `${spec.agentId} approach -> ${nextVal}`,
          keyInsight: insight,
          percentComplete: isR2 ? 100 : 50,
        });
      }
      return { text: `Done (${nextVal}).\nKey insight: ${insight}` };
    },
  });

  const coordinator = new AgentCoordinator({ notebook: nb, hands });
  serverApp = createV2Server({ notebook: nb, hands, coordinator });
  await new Promise(r => serverApp.server.listen(0, '127.0.0.1', r));
  const port = serverApp.server.address().port;
  t.after(async () => { await serverApp.close(); nb.close(); });

  const conv = nb.createConversation({ title: 'Bench Optimization', cwd: repo, projectId: 'bench' });

  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-goal-chrome-'));
  const proc = spawn(chromiumBinary(), [
    ...CHROMIUM_TEST_FLAGS,
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--window-size=1280,900',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  t.after(() => {
    try { proc.kill('SIGKILL'); } catch {}
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  });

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
  const waitFor = async (expr, msg, timeoutMs = 12000) => {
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

  await waitFor(`window.__chatteringV2 && window.__chatteringV2.openConversation`, 'v2 mounted');
  await evalJs(`window.__chatteringV2.openConversation(${JSON.stringify(conv.id)})`);

  // 1. Verify calm idle state: header Goal button & Goal tab stay hidden until a goal is started
  const idleHidden = await evalJs(`({
    goalBtnHidden: document.getElementById('goalBtn').hidden,
    goalTabHidden: document.getElementById('tabGoalBtn').hidden,
  })`);
  assert.equal(idleHidden.goalBtnHidden, true, 'Header goal button stays hidden when no goal is active');
  assert.equal(idleHidden.goalTabHidden, true, 'Right-panel Goal tab stays hidden when no goal is active');

  // Open Setup Modal via `+` composer menu (`◎ Start a goal…`)
  await evalJs(`document.querySelector('[data-tools-goal]').click()`);
  await waitFor(`document.getElementById('goalSetupForm') !== null`, 'Goal Setup Modal opened');

  // Verify progressive disclosure: More options collapsed & Optimize row hidden by default
  const modalDefaults = await evalJs(`({
    moreOpen: document.getElementById('gmMoreOptions').open,
    optHidden: document.getElementById('gmOptimizeRow').hidden,
    seatNames: [...document.querySelectorAll('.gp-modal-seat-name')].map(el => el.textContent.trim()),
  })`);
  assert.equal(modalDefaults.moreOpen, false, 'More options collapsed by default');
  assert.equal(modalDefaults.optHidden, true, 'Numeric optimize fields hidden until toggled');
  assert.ok(modalDefaults.seatNames.some(s => s.includes('work')), 'Named subscription account appears as toggle pill: ' + modalDefaults.seatNames.join(', '));

  // Configure simple goal + optimize toggle with Claude Code + Codex pills (strategy auto-cross-pollinates!)
  await evalJs(`(() => {
    document.getElementById('gmObjective').value = 'Reach throughput >= 95 via cross-pollination';
    document.getElementById('gmVerifyCmd').value = 'node bench.js';
    const opt = document.getElementById('gmOptimizeToggle');
    opt.checked = true;
    opt.dispatchEvent(new Event('change', { bubbles: true }));
    document.getElementById('gmMetricName').value = 'throughput';
    document.getElementById('gmMetricTarget').value = '95';
    document.getElementById('gmMaxRounds').value = '4';
    // Toggle Claude Code (default) and Codex (default) pills on
    for (const pill of document.querySelectorAll('[data-seat-pill]')) {
      const name = pill.querySelector('.gp-modal-seat-name').textContent.trim();
      const cb = pill.querySelector('input[type="checkbox"]');
      cb.checked = (name === 'Claude Code' || name === 'Codex');
      cb.dispatchEvent(new Event('change', { bubbles: true }));
    }
    document.getElementById('gmSubmitBtn').click();
  })()`);

  // 2. Wait for live WebSocket updates to finish Round 2 and reach done (★ 96)!
  await waitFor(`document.getElementById('goalBanner') && !document.getElementById('goalBanner').hidden && document.getElementById('goalBanner').textContent.includes('done')`, 'Goal Banner shows done', 15000);

  const uiState = await evalJs(`({
    bannerText: document.getElementById('goalBanner').textContent.replace(/\\s+/g, ' ').trim(),
    bannerButtons: document.querySelectorAll('#goalBanner button').length,
    champText: (document.querySelector('.gp-champ-card')?.textContent || '').replace(/\\s+/g, ' ').trim(),
    barCount: document.querySelectorAll('.gp-bar-row').length,
    digestCount: document.querySelectorAll('.gp-digest').length,
    attemptCount: document.querySelectorAll('.gp-attempt').length,
  })`);
  assert.match(uiState.bannerText, /96/);
  assert.ok(uiState.bannerButtons <= 3, 'Pinned Goal bar stays calm with <= 3 buttons, got ' + uiState.bannerButtons);
  assert.match(uiState.champText, /Best/);
  assert.match(uiState.champText, /96/);
  assert.equal(uiState.barCount, 4, '4 measured attempts across R1 & R2');
  assert.ok(uiState.digestCount >= 1, 'Cross-Pollination Digest rendered');
  assert.equal(uiState.attemptCount, 4);

  // 3. Click Open ↗ on a competitor attempt to inspect its full v2 conversation, then click ← Back to goal!
  await evalJs(`document.querySelector('.gp-attempt [data-gp-open-conv]').click()`);
  await waitFor(`document.querySelector('[data-gb-act="root"]') !== null`, 'Back to goal button visible inside competitor conversation');
  await evalJs(`document.querySelector('[data-gb-act="root"]').click()`);
  await waitFor(`window.__chatteringV2.store.activeConvId === ${JSON.stringify(conv.id)}`, 'Returned to Goal root');

  // 4. Trigger explicit ⇄ Combine best ideas from the Goal panel -> promotes 112!
  await evalJs(`document.querySelector('[data-gp-crossover]').click()`);
  await waitFor(`(document.querySelector('.gp-champ-card')?.textContent || '').includes('112')`, 'Combine promoted Best 112', 12000);

  // 5. Click Apply to folder and confirm real git workspace gets 112!
  await evalJs(`document.querySelector('.gp-champ-card [data-gp-apply]').click()`);
  await waitFor(`(document.querySelector('.gp-champ-card [data-gp-apply]')?.textContent || '').includes('Applied')`, 'Best applied to workspace', 8000);
  assert.equal(JSON.parse(fs.readFileSync(path.join(repo, 'score.json'), 'utf8')).value, 112);

  // 6. Verify 1-bit Binary E-Ink theme renders cleanly with zero shadows
  await evalJs(`document.documentElement.dataset.theme = 'eink'`);
  const einkBoxShadow = await evalJs(`getComputedStyle(document.querySelector('.gp-champ-card')).boxShadow`);
  assert.equal(einkBoxShadow, 'none');

  // 7. Test `/goal edit` and `/goal clear` slash commands in composer (and confirm idle chrome hides again!)
  await evalJs(`(() => {
    const ta = document.querySelector('[data-input]');
    ta.value = '/goal edit Updated objective via slash command';
    document.querySelector('[data-send-btn]').click();
  })()`);
  await waitFor(`(document.getElementById('goalBanner')?.textContent || '').includes('Updated objective via slash command')`, 'slash /goal edit updated banner');

  await evalJs(`(() => {
    const ta = document.querySelector('[data-input]');
    ta.value = '/goal clear';
    document.querySelector('[data-send-btn]').click();
  })()`);
  await waitFor(`document.getElementById('goalBanner').hidden === true && document.getElementById('goalBtn').hidden === true`, 'slash /goal clear hid banner and header button');

  assert.deepEqual(pageErrors, [], 'Zero uncaught browser errors');
});

test('7. Epistemic honesty: unmet metricTarget stops as budget_exhausted (never falsely achieved)', async t => {
  const repo = initTempGitRepo('ch2-goal-budget-', 10);
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-goal-budget-home-'));
  t.after(() => {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(fakeHome, { recursive: true, force: true });
  });

  const nb = new MasterNotebook(':memory:');
  const hands = makeGoalMockHands({
    worktreeHome: fakeHome,
    onTurn: async spec => {
      fs.writeFileSync(path.join(spec.cwd, 'score.json'), JSON.stringify({ value: 50 }, null, 2) + '\n');
      return { text: 'Improved to 50.\nKey insight: plateaued at 50.' };
    },
  });
  const coordinator = new AgentCoordinator({ notebook: nb, hands });
  const delegations = new DelegationManager({ notebook: nb });
  const goals = new GoalManager({ notebook: nb, delegations });
  t.after(() => { goals.close(); delegations.close(); nb.close(); });

  const conv = nb.createConversation({ title: 'Unmet Target', cwd: repo, projectId: 'bench' });
  const started = await goals.startGoal({
    conversationId: conv.id,
    objective: 'Reach 99',
    mode: 'autoresearch',
    strategy: 'failover',
    metricName: 'score',
    metricDirection: 'maximize',
    metricTarget: 99,
    verifyCmd: 'node bench.js',
    maxRounds: 2,
    roster: [{ agentId: 'codex', accountId: 'default', modelId: 'gpt-5.4' }],
    coordinator,
    hands,
  });

  const ended = await waitUntil(() => {
    const g = nb.getGoal(started.goal.id);
    return g && !['active', 'verifying', 'waiting_reset'].includes(g.status) ? g : null;
  }, 10000, 'goal finished');

  assert.equal(ended.status, 'budget_exhausted', 'Must NOT claim achieved when metricTarget=99 was unmet (best=50)');
  assert.equal(ended.bestMetric, 50);
});
