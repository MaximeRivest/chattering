'use strict';
// compute-graph/test/dst-engine.test.js — Deterministic Simulation Testing (DST)
// for Chattering Compute Graph.
//
// Runs 5,000+ chaotic, fault-injected DAG simulations on a virtual clock +
// seeded Mulberry32 PRNG + stub harness simulator, asserting all mathematical
// control-plane invariants on EVERY SINGLE STATE TRANSITION.

const test = require('node:test');
const assert = require('node:assert/strict');

const { ComputeGraphEngine, checkInvariants } = require('../engine.js');
const { createMemoryCas } = require('../cas.js');

// ---- Seeded PRNG (Mulberry32) & Virtual Clock --------------------------------

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function createVirtualClock(startMs = 1_700_000_000_000) {
  let nowMs = startMs;
  let nextId = 1;
  const timers = new Map(); // id -> { at, fn }

  return {
    now: () => nowMs,
    setTimeout(fn, ms) {
      const id = nextId++;
      timers.set(id, { at: nowMs + Math.max(0, Number(ms) || 0), fn });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    pendingCount: () => timers.size,
    async drain(maxSteps = 4000) {
      const flushMicrotasks = async () => {
        for (let k = 0; k < 8; k++) await Promise.resolve();
      };
      let steps = 0;
      while (steps++ < maxSteps) {
        await flushMicrotasks();
        if (!timers.size) {
          // One macrotask tick to catch any chained async allocate/release promises
          await new Promise(r => setImmediate(r));
          await flushMicrotasks();
          if (!timers.size) break;
        }
        let earliestId = null;
        let earliestAt = Infinity;
        for (const [id, rec] of timers) {
          if (rec.at < earliestAt || (rec.at === earliestAt && id < earliestId)) {
            earliestAt = rec.at;
            earliestId = id;
          }
        }
        if (earliestId == null) break;
        const rec = timers.get(earliestId);
        timers.delete(earliestId);
        if (rec.at > nowMs) nowMs = rec.at;
        rec.fn();
      }
      if (steps >= maxSteps) throw new Error('VirtualClock exceeded maxSteps (possible infinite timer loop)');
    },
  };
}

const TEST_DESCRIPTORS = [
  {
    id: 'agy',
    account: 'default',
    available: true,
    defaultModelId: 'gemini-4-neon',
    models: [{ id: 'gemini-4-neon' }],
    capabilities: { look: { state: 'supported' }, ask: { state: 'supported' }, full: { state: 'supported' }, nativeFork: { state: 'unsupported' }, steer: { state: 'unsupported' }, images: { state: 'supported' } },
  },
  {
    id: 'claude',
    account: 'default',
    available: true,
    defaultModelId: 'claude-opus-5-6',
    models: [{ id: 'claude-opus-5-6' }, { id: 'claude-haiku-5-5' }],
    capabilities: { look: { state: 'supported' }, ask: { state: 'supported' }, full: { state: 'supported' }, nativeFork: { state: 'supported' }, steer: { state: 'unsupported' }, images: { state: 'supported' } },
  },
  {
    id: 'codex',
    account: 'default',
    available: true,
    defaultModelId: 'gpt-6.3-astra',
    models: [{ id: 'gpt-6.3-astra' }, { id: 'gpt-6-luna' }],
    capabilities: { look: { state: 'supported' }, ask: { state: 'supported' }, full: { state: 'supported' }, nativeFork: { state: 'supported' }, steer: { state: 'supported' }, images: { state: 'supported' } },
  },
  {
    id: 'pi',
    account: 'default',
    available: true,
    defaultModelId: 'openai-codex/gpt-6.3-astra',
    models: [{ id: 'openai-codex/gpt-6.3-astra' }],
    capabilities: { look: { state: 'supported' }, ask: { state: 'supported' }, full: { state: 'supported' }, nativeFork: { state: 'supported' }, steer: { state: 'supported' }, images: { state: 'supported' } },
  },
];

function createTrackedWorktreeManager() {
  let seq = 0;
  const live = new Set();
  return {
    live,
    async allocate(node) {
      const id = `wt_${++seq}_${node.id}`;
      live.add(id);
      return id;
    },
    async release(wtId) {
      live.delete(wtId);
    },
  };
}

// ---- Core Deterministic Behavioral Tests -------------------------------------

test('engine: non-blocking sibling arrival (fast branch proceeds without waiting on slow sibling)', async () => {
  const clock = createVirtualClock();
  const events = [];
  const graph = {
    nodes: [
      { id: 'root', kind: 'mechanical', role: 'harvest' },
      { id: 'fast', kind: 'agent', role: 'implement', deps: ['root'], needs: ['repo_write'], writeAllowlist: ['src/fast.js'] },
      { id: 'slow', kind: 'agent', role: 'implement', deps: ['root'], needs: ['repo_write'], writeAllowlist: ['src/slow.js'] },
      { id: 'after_fast', kind: 'mechanical', role: 'verify', deps: ['fast'] },
      { id: 'join', kind: 'mechanical', role: 'merge', deps: ['after_fast', 'slow'] },
    ],
  };

  const wt = createTrackedWorktreeManager();
  const engine = new ComputeGraphEngine({
    graph,
    clock,
    worktreeManager: wt,
    routerCtx: { descriptors: TEST_DESCRIPTORS },
    options: { maxConcurrency: 4, assertInvariants: true },
    onEvent: e => events.push(e),
    executor: ({ node }) => new Promise(resolve => {
      const delay = node.id === 'slow' ? 500 : 10;
      clock.setTimeout(() => resolve({ output: { ok: node.id }, costUsd: 0.01 }), delay);
    }),
  });

  const p = engine.start();
  await clock.drain();
  const summary = await p;

  assert.equal(summary.status, 'completed');
  assert.equal(wt.live.size, 0);
  const afterFastStarted = events.find(e => e.type === 'node_started' && e.nodeId === 'after_fast').at;
  const slowFinished = events.find(e => e.type === 'node_completed' && e.nodeId === 'slow').at;
  assert.ok(afterFastStarted < slowFinished, 'after_fast must start before slow finishes');
});

test('engine: monadic subgraph expansion + semantic early cutoff across reruns', async () => {
  const clock = createVirtualClock();
  const cas = createMemoryCas({ now: () => clock.now() });
  const executed1 = [];

  const graph = {
    nodes: [
      { id: 'plan', kind: 'agent', role: 'plan', needs: ['web_search', 'repo_read'], accessMode: 'look' },
    ],
  };

  const runOnce = async (promptVersion, planVolatileTs) => {
    const executed = [];
    const g = {
      nodes: [
        { ...graph.nodes[0], prompt: promptVersion },
      ],
    };
    const eng = new ComputeGraphEngine({
      runId: 'run_' + promptVersion,
      graph: g,
      cas,
      clock,
      routerCtx: { descriptors: TEST_DESCRIPTORS },
      options: { assertInvariants: true },
      executor: async ({ node }) => {
        executed.push(node.id);
        if (node.id === 'plan') {
          return {
            output: { plan: 'v1-logical', ts: planVolatileTs }, // Volatile ts stripped -> SAME outputDigest!
            costUsd: 0.05,
            subgraphPatch: {
              nodes: [
                { id: 'wA', kind: 'agent', role: 'implement', needs: ['repo_write'], writeAllowlist: ['a.js'] },
                { id: 'wB', kind: 'agent', role: 'implement', needs: ['repo_write'], writeAllowlist: ['b.js'] },
                { id: 'verify', kind: 'mechanical', role: 'verify', deps: ['wA', 'wB'] },
              ],
            },
          };
        }
        return { output: { built: node.id }, costUsd: 0.1 };
      },
    });
    const p = eng.start();
    await clock.drain();
    const res = await p;
    return { res, executed };
  };

  // Run 1: expands graph and executes all 4 nodes
  const r1 = await runOnce('prompt-v1', 100);
  assert.equal(r1.res.status, 'completed');
  assert.deepEqual(r1.executed.sort(), ['plan', 'verify', 'wA', 'wB']);
  assert.ok(r1.res.spentUsd > 0.2);

  // Run 2: tweak upstream `plan` prompt wording, which produces the SAME logical plan (different volatile `ts`)
  // -> `plan` re-runs, Semantic Early Cutoff fires, `wA`, `wB`, `verify` ALL HIT CAS at $0 cost!
  const r2 = await runOnce('prompt-v2-wording-tweak', 9999);
  assert.equal(r2.res.status, 'completed');
  assert.deepEqual(r2.executed, ['plan']);
  assert.equal(r2.res.nodes.wA.status, 'cached');
  assert.equal(r2.res.nodes.wB.status, 'cached');
  assert.equal(r2.res.nodes.verify.status, 'cached');
  assert.equal(r2.res.nodes.wA.costUsd, 0);
  assert.ok(Math.abs(r2.res.spentUsd - 0.05) < 1e-9);
});

test('engine: crash/shutdown snapshot recovery resumes cleanly with zero duplicate committed executions', async () => {
  const clock = createVirtualClock();
  const wt = createTrackedWorktreeManager();
  const callCounts = new Map();

  const graph = {
    nodes: [
      { id: 'n1', kind: 'mechanical', role: 'harvest' },
      { id: 'n2', kind: 'agent', role: 'implement', deps: ['n1'], needs: ['repo_write'], writeAllowlist: ['x.js'] },
      { id: 'n3', kind: 'agent', role: 'implement', deps: ['n2'], needs: ['repo_write'], writeAllowlist: ['x.js'] },
    ],
  };

  const makeExec = () => ({ node, signal }) => new Promise((resolve, reject) => {
    callCounts.set(node.id, (callCounts.get(node.id) || 0) + 1);
    const delay = node.id === 'n1' ? 10 : 100;
    const tid = clock.setTimeout(() => resolve({ output: { v: node.id }, costUsd: 0.02 }), delay);
    signal.addEventListener('abort', () => {
      clock.clearTimeout(tid);
      const e = new Error('aborted');
      e.code = 'ABORTED';
      reject(e);
    }, { once: true });
  });

  const eng1 = new ComputeGraphEngine({
    runId: 'crash_test',
    graph,
    clock,
    worktreeManager: wt,
    routerCtx: { descriptors: TEST_DESCRIPTORS },
    options: { assertInvariants: true },
    executor: makeExec(),
  });

  // Trigger shutdown right after n1 finishes and n2 is mid-flight
  clock.setTimeout(() => { eng1.shutdown('Simulated server restart'); }, 50);
  const p1 = eng1.start();
  await clock.drain();
  const mid = await p1;

  assert.equal(mid.status, 'interrupted');
  assert.equal(mid.nodes.n1.status, 'completed');
  assert.equal(mid.nodes.n2.status, 'interrupted'); // NOT cancelled!
  assert.equal(mid.nodes.n3.status, 'pending');
  assert.equal(wt.live.size, 0, 'Worktree MUST be released on shutdown');

  // Rehydrate from serialized JSON snapshot and resume
  const snap = JSON.parse(JSON.stringify(eng1.exportState()));
  const eng2 = ComputeGraphEngine.fromSnapshot(snap, {
    clock,
    worktreeManager: wt,
    routerCtx: { descriptors: TEST_DESCRIPTORS },
    options: { assertInvariants: true },
    executor: makeExec(),
  });

  const p2 = eng2.resume();
  await clock.drain();
  const fin = await p2;

  assert.equal(fin.status, 'completed');
  assert.equal(callCounts.get('n1'), 1, 'Committed node n1 MUST NEVER run twice');
  assert.equal(callCounts.get('n2'), 2, 'Interrupted node n2 resumes cleanly');
  assert.equal(callCounts.get('n3'), 1);
  assert.equal(wt.live.size, 0);
});

test('engine: pauseAtGate holds execution until approveGate and supports user patch', async () => {
  const clock = createVirtualClock();
  const graph = {
    nodes: [
      { id: 'plan', kind: 'agent', role: 'plan', needs: ['repo_read'], accessMode: 'look', isGate: true },
      { id: 'build', kind: 'agent', role: 'implement', deps: ['plan'], needs: ['repo_write'], writeAllowlist: ['a.js'] },
    ],
  };

  let buildSawPlan = null;
  const eng = new ComputeGraphEngine({
    graph,
    clock,
    routerCtx: { descriptors: TEST_DESCRIPTORS },
    options: { pauseAtGate: true, assertInvariants: true },
    executor: async ({ node, inputs }) => {
      if (node.id === 'plan') return { output: { core_bet: 'initial' } };
      buildSawPlan = inputs.plan;
      return { output: { ok: true } };
    },
  });

  const p1 = eng.start();
  await clock.drain();
  const paused = await p1;
  assert.equal(paused.status, 'paused_gate');
  assert.equal(paused.nodes.plan.status, 'paused_gate');
  assert.equal(paused.nodes.build.status, 'pending');

  const p2 = eng.approveGate({ patch: { output: { core_bet: 'user-refined' } } });
  await clock.drain();
  const done = await p2;
  assert.equal(done.status, 'completed');
  assert.deepEqual(buildSawPlan, { core_bet: 'user-refined' });
});

// ---- 5,000-SEED DETERMINISTIC SIMULATION TESTING (DST) GAUNTLET --------------

test('DST: 5,000 chaotic fault-injected DAG runs maintain all control-plane invariants', async () => {
  const TOTAL_SEEDS = 5000;
  let completedRuns = 0;
  let failedRuns = 0;
  let cancelledRuns = 0;
  let restartsRecovered = 0;
  let expansionsCommitted = 0;
  let casHitsTotal = 0;

  for (let seed = 1; seed <= TOTAL_SEEDS; seed++) {
    const rng = mulberry32(seed * 2654435761);
    const clock = createVirtualClock(1_700_000_000_000 + seed * 1000);
    const cas = createMemoryCas({ now: () => clock.now() });
    const wt = createTrackedWorktreeManager();

    // Generate a random valid DAG with 3..10 nodes and strictly disjoint parallel write allowlists
    const nCount = 3 + Math.floor(rng() * 8);
    const nodes = [];
    const kinds = ['mechanical', 'tool_less', 'agent'];

    for (let i = 0; i < nCount; i++) {
      const id = `n${i}`;
      const kind = i === 0 ? 'mechanical' : kinds[Math.floor(rng() * kinds.length)];
      const deps = [];
      for (let j = 0; j < i; j++) {
        if (rng() < 0.35) deps.push(`n${j}`);
      }
      if (i > 0 && deps.length === 0 && rng() < 0.6) deps.push(`n${i - 1}`);

      let role = 'custom';
      let needs = [];
      let writeAllowlist = [];
      let accessMode = 'look';

      if (kind === 'mechanical') {
        role = i === 0 ? 'harvest' : 'verify';
        needs = ['repo_read'];
      } else if (kind === 'tool_less') {
        role = rng() < 0.5 ? 'present' : 'classify';
        needs = [];
      } else {
        const rPick = rng();
        if (rPick < 0.3) {
          role = 'research';
          needs = ['web_search', 'repo_read'];
          accessMode = 'look';
        } else if (rPick < 0.75) {
          role = 'implement';
          needs = ['repo_write', 'shell_exec'];
          // Guaranteed disjoint per node index so parallel writers are valid
          writeAllowlist = [`pkg/mod_${i}/`];
          accessMode = 'full';
        } else {
          role = 'audit';
          needs = ['repo_read'];
          accessMode = 'look';
        }
      }

      nodes.push({
        id,
        kind,
        role,
        deps,
        needs,
        writeAllowlist,
        accessMode,
        isGate: i === 1 && rng() < 0.12,
        estimatedCostUsd: kind === 'mechanical' ? 0 : 0.02,
        maxRetries: rng() < 0.4 ? 1 : 0,
      });
    }

    const maxConcurrency = 1 + Math.floor(rng() * 5);
    const pauseAtGate = rng() < 0.15;
    const willRestartAt = rng() < 0.22 ? (15 + Math.floor(rng() * 80)) : null;
    const willCancelAt = !willRestartAt && rng() < 0.14 ? (10 + Math.floor(rng() * 70)) : null;
    const injectExpansion = rng() < 0.18;
    const injectInvalidPatch = !injectExpansion && rng() < 0.06;

    const committedExecutions = new Set();
    let expandedOnce = false;

    const makeExecutor = () => ({ node, actionDigest: aKey, signal }) => new Promise((resolve, reject) => {
      // Committed action MUST NEVER re-run after completing!
      if (committedExecutions.has(aKey)) {
        return reject(new Error(`SEED ${seed}: Duplicate execution of committed action ${aKey} (${node.id})`));
      }
      const delay = 5 + Math.floor(rng() * 35);
      const tid = clock.setTimeout(() => {
        if (signal.aborted) return;
        const fault = rng();
        if (fault < 0.06) {
          const e = new Error('Simulated 429 rate limit');
          e.code = 'RATE_LIMITED';
          e.retryAfterMs = 15 + Math.floor(rng() * 25);
          return reject(e);
        }
        if (fault < 0.11) {
          const e = new Error('Simulated transient failure');
          e.code = 'TRANSIENT_ERR';
          return reject(e);
        }
        if (fault < 0.14) {
          const e = new Error('Simulated fatal failure');
          e.code = 'FATAL_ERR';
          e.fatal = true;
          return reject(e);
        }

        let subgraphPatch = null;
        if (injectExpansion && !expandedOnce && node.id === 'n0') {
          expandedOnce = true;
          expansionsCommitted++;
          subgraphPatch = {
            nodes: [
              { id: 'dyn_a', kind: 'agent', role: 'implement', needs: ['repo_write'], writeAllowlist: ['dyn/a.js'], estimatedCostUsd: 0.01 },
              { id: 'dyn_b', kind: 'mechanical', role: 'verify', deps: ['dyn_a'] },
            ],
          };
        } else if (injectInvalidPatch && !expandedOnce && node.id === 'n0') {
          expandedOnce = true;
          // Invalid overlapping writeAllowlist patch — engine must reject cleanly without corrupting invariants!
          subgraphPatch = {
            nodes: [
              { id: 'bad_a', kind: 'agent', role: 'implement', needs: ['repo_write'], writeAllowlist: ['same.js'] },
              { id: 'bad_b', kind: 'agent', role: 'implement', needs: ['repo_write'], writeAllowlist: ['same.js'] },
            ],
          };
        }

        if (!subgraphPatch || injectExpansion) {
          committedExecutions.add(aKey);
        }
        resolve({
          output: { node: node.id, val: Math.floor(rng() * 1000) },
          costUsd: node.kind === 'mechanical' ? 0 : 0.02,
          ...(subgraphPatch ? { subgraphPatch } : {}),
        });
      }, delay);

      signal.addEventListener('abort', () => {
        clock.clearTimeout(tid);
        const e = new Error('aborted');
        e.code = 'ABORTED';
        reject(e);
      }, { once: true });
    });

    try {
      let eng = new ComputeGraphEngine({
        runId: `dst_${seed}`,
        graph: { nodes, budget: { maxUsd: 10.0 } },
        cas,
        clock,
        worktreeManager: wt,
        routerCtx: { descriptors: TEST_DESCRIPTORS },
        options: { maxConcurrency, pauseAtGate, assertInvariants: true },
        executor: makeExecutor(),
      });

      if (willRestartAt != null) {
        clock.setTimeout(() => { eng.shutdown('DST simulated crash'); }, willRestartAt);
      } else if (willCancelAt != null) {
        clock.setTimeout(() => { eng.cancel('DST simulated cancel'); }, willCancelAt);
      }

      const assertSettled = label => {
        if (eng.status === 'running') {
          const stList = [...eng.nodeState.values()].map(s => `${s.id}:${s.status}`).join(', ');
          assert.fail(`SEED ${seed} (${label}) deadlocked in running state! running=[${[...eng._running.keys()].join(',')}] timers=${clock.pendingCount()} nodes=[${stList}]`);
        }
      };

      let p = eng.start();
      await clock.drain();
      assertSettled('initial');
      await p;
      let res = eng.getSummary();

      // Handle gate pauses and crash-recovery resumes until truly terminal
      let guard = 0;
      while ((res.status === 'paused_gate' || res.status === 'interrupted') && guard++ < 6) {
        if (res.status === 'paused_gate') {
          p = eng.approveGate();
          await clock.drain();
          assertSettled(`approveGate#${guard}`);
          await p;
          res = eng.getSummary();
        } else if (res.status === 'interrupted') {
          assert.equal(wt.live.size, 0, `SEED ${seed}: worktree leaked across crash`);
          const snap = JSON.parse(JSON.stringify(eng.exportState()));
          eng = ComputeGraphEngine.fromSnapshot(snap, {
            cas,
            clock,
            worktreeManager: wt,
            routerCtx: { descriptors: TEST_DESCRIPTORS },
            options: { assertInvariants: true },
            executor: makeExecutor(),
          });
          restartsRecovered++;
          p = eng.resume();
          await clock.drain();
          assertSettled(`resume#${guard}`);
          await p;
          res = eng.getSummary();
        }
      }

      // Final invariants & terminal verification
      checkInvariants(eng);
      assert.ok(['completed', 'failed', 'cancelled'].includes(res.status), `SEED ${seed}: non-terminal status ${res.status}`);
      assert.equal(wt.live.size, 0, `SEED ${seed}: leaked worktrees [${[...wt.live].join(',')}]`);

      casHitsTotal += res.casStats.hits;
      if (res.status === 'completed') completedRuns++;
      else if (res.status === 'failed') failedRuns++;
      else if (res.status === 'cancelled') cancelledRuns++;
    } catch (err) {
      assert.fail(`DST failed on reproducible seed=${seed}: ${err.stack || err.message}`);
    }
  }

  assert.equal(completedRuns + failedRuns + cancelledRuns, TOTAL_SEEDS);
  assert.ok(completedRuns > 1000, `Expected substantial completed runs, got ${completedRuns}`);
  assert.ok(restartsRecovered > 500, `Expected substantial crash recoveries, got ${restartsRecovered}`);
  assert.ok(cancelledRuns > 200, `Expected substantial cancellations, got ${cancelledRuns}`);
  assert.ok(expansionsCommitted > 500, `Expected substantial dynamic expansions, got ${expansionsCommitted}`);
});
