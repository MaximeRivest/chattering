'use strict';
// compute-graph/engine.js — Pure, durable, injectable-clock Compute Graph Scheduler.
//
// Design properties enforced at every step (verified by `checkInvariants` and
// our 5,000-seed Deterministic Simulation Testing suite):
//   1. Strict acyclicity (including after monadic subgraph expansion).
//   2. Concurrent disjoint write-ownership enforcement.
//   3. Strict dependency ordering (no node starts before all deps complete/cache).
//   4. Hard capability matching (`needs ⊆ seat.provides`) before spend.
//   5. Hard concurrency & budget caps (with in-flight cost reservation).
//   6. CAS hit & Semantic Early Cutoff (committed nodes never re-run on resume).
//   7. Monotonic cancellation (no post-cancel launches).
//   8. Zero worktree leaks (every allocated worktree released on all exits).
//   9. Monotonic strictly increasing event `seq`.
//  10. Honest restart recovery (`shutdown()` -> `interrupted`, never `cancelled`).
//
// Zero filesystem or child-process I/O (100% disk-ratchet clean, design/106).

const {
  TERMINAL_NODE_STATUSES,
  SUCCESS_NODE_STATUSES,
  TERMINAL_RUN_STATUSES,
  analyzeGraph,
  areNodesConcurrent,
  pathsOverlap,
  validateGraphPreflight,
  validateSchema,
} = require('./schema.js');
const {
  setupDigest,
  actionDigest,
  outputDigest,
  createMemoryCas,
} = require('./cas.js');
const { resolveNodeSeat, subscriptionPoolKey } = require('./router.js');

const DEFAULT_MAX_CONCURRENCY = 4;
const DEFAULT_MAX_WAIT_MS = 15 * 60 * 1000;

function defaultClock() {
  return {
    now: () => Date.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: id => clearTimeout(id),
  };
}

function makeAbortError(reason = 'Aborted') {
  const e = new Error(reason);
  e.code = 'ABORTED';
  return e;
}

function parseBudgetMaxUsd(budget) {
  if (!budget || budget.maxUsd == null || budget.maxUsd === '') return null;
  const n = Number(budget.maxUsd);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

class ComputeGraphEngine {
  constructor({
    runId = 'cgrun_1',
    graph,
    cas = null,
    routerCtx = {},
    resolveSeat = null,
    executor,
    worktreeManager = null,
    clock = null,
    onEvent = null,
    options = {},
  } = {}) {
    if (typeof executor !== 'function') {
      throw new Error('ComputeGraphEngine requires an executor(ctx) function.');
    }
    this.runId = String(runId);
    this.clock = clock || defaultClock();
    this.cas = cas || createMemoryCas({ now: () => this.clock.now() });
    this.routerCtx = routerCtx || {};
    this._customResolveSeat = typeof resolveSeat === 'function' ? resolveSeat : null;
    this.executor = executor;
    this.worktreeManager = worktreeManager || null;
    this.onEvent = typeof onEvent === 'function' ? onEvent : null;

    this.maxConcurrency = Math.max(1, Math.floor(Number(options.maxConcurrency) || DEFAULT_MAX_CONCURRENCY));
    this.pauseAtGate = Boolean(options.pauseAtGate);
    this.repoTreeSha = options.repoTreeSha || null;
    this.envDigest = options.envDigest || null;
    this.installedTools = options.installedTools || null;
    this.maxWaitMs = Math.max(100, Number(options.maxWaitMs) || DEFAULT_MAX_WAIT_MS);
    this.assertInvariants = Boolean(options.assertInvariants);

    this.budget = (graph && graph.budget) || options.budget || {};
    this.status = 'pending';
    this.seq = 0;
    this.events = [];
    this.spentUsd = 0;
    this.reservedUsd = 0;
    this.startedAt = null;
    this.finishedAt = null;
    this.error = null;

    // Graph topology & per-node runtime state
    this.nodes = new Map();       // id -> normalized node def
    this.edges = [];              // [{ from, to }]
    this.ancestors = new Map();   // id -> Set<ancestorId>
    this.order = [];              // topological order
    this.nodeState = new Map();   // id -> runtime state object

    // Live execution handles (never persisted across snapshots)
    this._running = new Map();         // nodeId -> { controller, promise, actionKey, seat, worktreeId }
    this._activeWorktrees = new Map(); // nodeId -> worktreeId
    this._retryTimers = new Map();     // nodeId -> timerId
    this._quotaCooldowns = new Map();  // seatKey -> untilMs
    this._completionWaiters = [];
    this._executionCounts = new Map(); // actionDigest -> count (for idempotency verification)
    this._gateHoldNodeId = null;

    if (graph) {
      this._initFromGraph(graph);
    }
  }

  _seatLoadCounts(excludeNodeId = null) {
    const activeSeatCounts = {};
    const activePoolCounts = {};
    const activeFamilyCounts = {};
    const recentSeatCounts = {};
    const recentPoolCounts = {};
    const recentFamilyCounts = {};

    const bump = (seatMap, poolMap, famMap, seat) => {
      if (!seat || seat.executor !== 'agent' || !seat.harness) return;
      const acct = seat.account || 'default';
      const sk = `${seat.harness}:${acct}:${seat.model || ''}`;
      const pk = seat.poolKey || subscriptionPoolKey(seat.harness, acct, seat.model || '');
      seatMap[sk] = (seatMap[sk] || 0) + 1;
      poolMap[pk] = (poolMap[pk] || 0) + 1;
      if (seat.family) famMap[seat.family] = (famMap[seat.family] || 0) + 1;
    };

    for (const [nid, runRec] of this._running) {
      if (nid === excludeNodeId) continue;
      bump(activeSeatCounts, activePoolCounts, activeFamilyCounts, runRec && runRec.seat);
    }
    for (const [nid, st] of this.nodeState) {
      if (nid === excludeNodeId || this._running.has(nid)) continue;
      if (!st || !st.seat) continue;
      if (st.status === 'completed' || st.status === 'cached' || st.status === 'failed') {
        bump(recentSeatCounts, recentPoolCounts, recentFamilyCounts, st.seat);
      }
    }
    return {
      activeSeatCounts,
      activePoolCounts,
      activeFamilyCounts,
      recentSeatCounts,
      recentPoolCounts,
      recentFamilyCounts,
    };
  }

  _resolveSeatForNode(node, extra = {}) {
    const cooldowns = { ...(this.routerCtx.cooldowns || {}) };
    for (const [k, until] of this._quotaCooldowns) {
      cooldowns[k] = Math.max(Number(cooldowns[k] || 0), until);
    }
    const loadCounts = this._seatLoadCounts(node && node.id);
    const ctx = {
      ...this.routerCtx,
      ...loadCounts,
      cooldowns,
      now: () => this.clock.now(),
      excludeFamilies: extra.excludeFamilies || [],
      excludeFamilyCounts: extra.excludeFamilyCounts || {},
      lastExcludedFamily: extra.lastExcludedFamily || null,
      allowFamilyFallback: Boolean(extra.allowFamilyFallback || (node && node.allowFamilyFallback)),
    };
    if (this._customResolveSeat) return this._customResolveSeat(node, ctx);
    return resolveNodeSeat(node, ctx);
  }

  _excludeFamilyInfoFor(node) {
    if (!node || !node.differentFamilyFrom) {
      return { excludeFamilies: [], excludeFamilyCounts: {}, lastExcludedFamily: null, allowFamilyFallback: Boolean(node && node.allowFamilyFallback) };
    }
    const refs = Array.isArray(node.differentFamilyFrom) ? node.differentFamilyFrom : [node.differentFamilyFrom];
    const excludeFamilies = [];
    const excludeFamilyCounts = {};
    let lastExcludedFamily = null;
    for (const r of refs) {
      const st = this.nodeState.get(r);
      if (st && st.seat && st.seat.family) {
        const fam = st.seat.family;
        excludeFamilies.push(fam);
        excludeFamilyCounts[fam] = (excludeFamilyCounts[fam] || 0) + 1;
        lastExcludedFamily = fam;
      }
    }
    return {
      excludeFamilies,
      excludeFamilyCounts,
      lastExcludedFamily,
      allowFamilyFallback: Boolean(node.allowFamilyFallback),
    };
  }

  _excludeFamiliesFor(node) {
    return this._excludeFamilyInfoFor(node).excludeFamilies;
  }

  _initFromGraph(graph) {
    const preflight = validateGraphPreflight(graph, {
      installedTools: this.installedTools,
      budget: this.budget,
      resolveSeat: (n, ex) => this._resolveSeatForNode(n, ex),
    });
    if (!preflight.ok) {
      const first = preflight.errors[0];
      const err = Object.assign(
        new Error(`Preflight failed: ${first ? first.message : 'invalid graph'}`),
        { code: (first && first.code) || 'PREFLIGHT_FAILED', errors: preflight.errors }
      );
      throw err;
    }

    this.nodes = preflight.nodeMap;
    this.edges = preflight.edges;
    this.ancestors = preflight.ancestors;
    this.order = preflight.order;

    for (const n of preflight.nodes) {
      this.nodeState.set(n.id, {
        id: n.id,
        status: 'pending',
        attempts: 0,
        seat: null,
        whyChosen: null,
        requiresFileSpill: false,
        setupDigest: null,
        actionDigest: null,
        outputDigest: null,
        output: undefined,
        costUsd: 0,
        error: null,
        startedAt: null,
        finishedAt: null,
        gateApproved: false,
        retryAfterMs: null,
      });
    }
  }

  _emit(type, payload = {}) {
    const evt = {
      seq: ++this.seq,
      at: this.clock.now(),
      runId: this.runId,
      type,
      ...payload,
    };
    this.events.push(evt);
    if (this.onEvent) {
      try { this.onEvent(evt); } catch {}
    }
    if (this.assertInvariants) {
      checkInvariants(this);
    }
    return evt;
  }

  _clearAllTimers() {
    for (const [, t] of this._retryTimers) {
      try { this.clock.clearTimeout(t); } catch {}
    }
    this._retryTimers.clear();
  }

  _notifyWaiters() {
    if (!TERMINAL_RUN_STATUSES.has(this.status) && this.status !== 'paused_gate' && this.status !== 'interrupted') {
      return;
    }
    const list = this._completionWaiters.splice(0);
    const snap = this.getSummary();
    for (const fn of list) {
      try { fn(snap); } catch {}
    }
  }

  waitUntilSettled() {
    if (TERMINAL_RUN_STATUSES.has(this.status) || this.status === 'paused_gate' || this.status === 'interrupted') {
      return Promise.resolve(this.getSummary());
    }
    return new Promise(resolve => {
      this._completionWaiters.push(resolve);
    });
  }

  start() {
    if (this.status !== 'pending') {
      throw Object.assign(new Error(`Cannot start run from status "${this.status}".`), { code: 'INVALID_STATE' });
    }
    this.status = 'running';
    this.startedAt = this.clock.now();
    this._emit('run_started', { nodeCount: this.nodes.size });
    this._scheduleReady();
    return this.waitUntilSettled();
  }

  /**
   * Resume an interrupted run after a restart, or continue a failed run from
   * its last committed checkpoint (`retryFailed: true`, optionally with an
   * updated `budget` such as `{ maxUsd: 50 }` or `{ maxUsd: null }` unlimited).
   * Already `completed` and `cached` nodes are untouched and never re-executed.
   */
  resume({ retryFailed = false, budget = undefined } = {}) {
    const canResumeFailed = retryFailed && this.status === 'failed';
    if (this.status !== 'interrupted' && !canResumeFailed) {
      throw Object.assign(new Error(`Cannot resume run from status "${this.status}".`), { code: 'INVALID_STATE' });
    }
    if (budget !== undefined) {
      this.budget = budget && typeof budget === 'object' ? { ...budget } : {};
    }
    this.status = 'running';
    this.error = null;
    this.finishedAt = null;
    for (const st of this.nodeState.values()) {
      if (st.status === 'interrupted' || (canResumeFailed && (st.status === 'failed' || st.status === 'skipped'))) {
        st.status = 'pending';
        st.error = null;
        st.retryAfterMs = null;
        st.finishedAt = null;
      }
    }
    this._emit('run_resumed', { retryFailed: Boolean(canResumeFailed), budget: this.budget });
    this._scheduleReady();
    return this.waitUntilSettled();
  }

  /**
   * Approve a paused Vision Gate node (optionally merging a user-edited patch).
   */
  approveGate({ patch = null } = {}) {
    if (this.status !== 'paused_gate' || !this._gateHoldNodeId) {
      throw Object.assign(new Error('Run is not paused at a gate.'), { code: 'INVALID_STATE' });
    }
    const gateId = this._gateHoldNodeId;
    const st = this.nodeState.get(gateId);
    if (patch && typeof patch === 'object') {
      if (patch.subgraphPatch) {
        const applied = this._applySubgraphPatch(gateId, patch.subgraphPatch, {
          replacePendingDescendants: Boolean(patch.replacePendingDescendants),
        });
        if (!applied.ok) {
          throw Object.assign(new Error(applied.message), { code: applied.code, errors: applied.errors });
        }
      }
      if (patch.output !== undefined) {
        st.output = patch.output;
        st.outputDigest = outputDigest(patch.output);
      }
    }
    st.gateApproved = true;
    st.status = 'completed';
    this._gateHoldNodeId = null;
    for (const s of this.nodeState.values()) {
      if (s.status === 'interrupted') {
        s.status = 'pending';
        s.error = null;
        s.retryAfterMs = null;
      }
    }
    this.status = 'running';
    this._emit('gate_approved', { nodeId: gateId });
    this._scheduleReady();
    return this.waitUntilSettled();
  }

  async _enterGatePause(gateId, { cached = false, outputDigest: outDig = null } = {}) {
    this.status = 'paused_gate';
    this._gateHoldNodeId = gateId;
    this._clearAllTimers();

    const activeEntries = [...this._running.entries()];
    this._running.clear();
    this.reservedUsd = 0;

    for (const [nodeId, r] of activeEntries) {
      try { r.controller.abort(makeAbortError('Paused at gate')); } catch {}
      if (r.actionKey) this.cas.release(r.actionKey, `${this.runId}:${nodeId}`);
      const s = this.nodeState.get(nodeId);
      if (s && s.status === 'running') {
        s.status = 'interrupted';
        s.error = 'Paused while waiting for gate approval';
      }
    }

    await this._releaseAllWorktrees();
    const st = this.nodeState.get(gateId);
    if (st) st.status = 'paused_gate';
    this._emit('gate_paused', { nodeId: gateId, cached, ...(outDig ? { outputDigest: outDig } : {}) });
    this._notifyWaiters();
  }

  /**
   * Monotonic terminal cancellation: aborts active nodes, releases worktrees,
   * cancels all non-terminal nodes, and prevents any subsequent launches.
   */
  async cancel(reason = 'Cancelled by user') {
    if (TERMINAL_RUN_STATUSES.has(this.status)) return this.getSummary();
    this.status = 'cancelled';
    this._gateHoldNodeId = null;
    this.error = reason;
    this.finishedAt = this.clock.now();
    this._clearAllTimers();

    const activeEntries = [...this._running.entries()];
    this._running.clear();
    this.reservedUsd = 0;

    for (const [nodeId, r] of activeEntries) {
      try { r.controller.abort(makeAbortError(reason)); } catch {}
      if (r.actionKey) this.cas.release(r.actionKey, `${this.runId}:${nodeId}`);
    }

    await this._releaseAllWorktrees();

    for (const st of this.nodeState.values()) {
      if (!TERMINAL_NODE_STATUSES.has(st.status)) {
        st.status = 'cancelled';
        st.error = reason;
        st.finishedAt = this.clock.now();
      }
    }

    this._emit('run_cancelled', { reason });
    this._notifyWaiters();
    return this.getSummary();
  }

  /**
   * Graceful shutdown (server restart): aborts in-flight work and marks ONLY
   * running nodes as `interrupted` (resumable), preserving completed/cached nodes.
   */
  async shutdown(reason = 'Server restart') {
    if (TERMINAL_RUN_STATUSES.has(this.status) || this.status === 'interrupted' || this.status === 'paused_gate') {
      return this.getSummary();
    }
    this.status = 'interrupted';
    this._clearAllTimers();

    const activeEntries = [...this._running.entries()];
    this._running.clear();
    this.reservedUsd = 0;

    for (const [nodeId, r] of activeEntries) {
      try { r.controller.abort(makeAbortError(reason)); } catch {}
      if (r.actionKey) this.cas.release(r.actionKey, `${this.runId}:${nodeId}`);
      const st = this.nodeState.get(nodeId);
      if (st && st.status === 'running') {
        st.status = 'interrupted';
        st.error = reason;
      }
    }

    await this._releaseAllWorktrees();
    this._emit('run_interrupted', { reason });
    this._notifyWaiters();
    return this.getSummary();
  }

  async _releaseWorktree(nodeId) {
    const wtId = this._activeWorktrees.get(nodeId);
    if (!wtId) return;
    this._activeWorktrees.delete(nodeId);
    if (this.worktreeManager && typeof this.worktreeManager.release === 'function') {
      try { await this.worktreeManager.release(wtId, nodeId); } catch {}
    }
  }

  async _releaseAllWorktrees() {
    const ids = [...this._activeWorktrees.keys()];
    for (const nodeId of ids) {
      await this._releaseWorktree(nodeId);
    }
  }

  _inputDigestsFor(node) {
    const out = {};
    for (const depId of node.deps) {
      const depSt = this.nodeState.get(depId);
      out[depId] = depSt ? depSt.outputDigest : null;
    }
    return out;
  }

  _upstreamOutputsFor(node) {
    const out = {};
    for (const depId of node.deps) {
      const depSt = this.nodeState.get(depId);
      if (depSt && SUCCESS_NODE_STATUSES.has(depSt.status)) out[depId] = depSt.output;
    }
    return out;
  }

  _areDepsReady(node) {
    const q = node && node.quorumDeps;
    if (!q || !Array.isArray(q.ids) || !q.ids.length) {
      return node.deps.every(d => {
        const ds = this.nodeState.get(d);
        return ds && SUCCESS_NODE_STATUSES.has(ds.status);
      });
    }
    const qSet = new Set(q.ids);
    const minOk = Math.max(1, Math.min(q.ids.length, Number(q.min) || 1));
    for (const d of node.deps) {
      if (qSet.has(d)) continue;
      const ds = this.nodeState.get(d);
      if (!ds || !SUCCESS_NODE_STATUSES.has(ds.status)) return false;
    }
    let okCount = 0;
    for (const d of q.ids) {
      const ds = this.nodeState.get(d);
      if (!ds || !TERMINAL_NODE_STATUSES.has(ds.status)) return false;
      if (SUCCESS_NODE_STATUSES.has(ds.status)) okCount++;
    }
    return okCount >= minOk;
  }

  _unreachableReason(node) {
    const q = node && node.quorumDeps;
    if (!q || !Array.isArray(q.ids) || !q.ids.length) {
      return node.deps.find(d => {
        const ds = this.nodeState.get(d);
        return ds && (ds.status === 'failed' || ds.status === 'cancelled' || ds.status === 'skipped');
      }) || null;
    }
    const qSet = new Set(q.ids);
    const minOk = Math.max(1, Math.min(q.ids.length, Number(q.min) || 1));
    for (const d of node.deps) {
      if (qSet.has(d)) continue;
      const ds = this.nodeState.get(d);
      if (ds && (ds.status === 'failed' || ds.status === 'cancelled' || ds.status === 'skipped')) return d;
    }
    let possible = 0;
    for (const d of q.ids) {
      const ds = this.nodeState.get(d);
      if (!ds || !TERMINAL_NODE_STATUSES.has(ds.status) || SUCCESS_NODE_STATUSES.has(ds.status)) {
        possible++;
      }
    }
    if (possible < minOk) return `quorum(${q.ids.join(',')})`;
    return null;
  }

  _markUnreachableSkipped() {
    let changed = true;
    while (changed) {
      changed = false;
      for (const id of this.order) {
        const st = this.nodeState.get(id);
        if (!st || TERMINAL_NODE_STATUSES.has(st.status) || st.status === 'running') continue;
        const node = this.nodes.get(id);
        const failedDep = this._unreachableReason(node);
        if (failedDep) {
          st.status = 'skipped';
          st.error = `Skipped because upstream node "${failedDep}" did not succeed.`;
          st.finishedAt = this.clock.now();
          this._emit('node_skipped', { nodeId: id, failedDep });
          changed = true;
        }
      }
    }
  }

  _applySubgraphPatch(sourceNodeId, patch, { replacePendingDescendants = false } = {}) {
    if (!patch || typeof patch !== 'object') {
      return { ok: false, code: 'INVALID_SUBGRAPH_PATCH', message: 'subgraphPatch must be an object.' };
    }
    const patchNodes = Array.isArray(patch.nodes) ? patch.nodes : [];
    const patchEdges = Array.isArray(patch.edges) ? patch.edges : [];
    if (!patchNodes.length && !patchEdges.length) return { ok: true };

    const replacedIds = new Set();
    if (replacePendingDescendants) {
      for (const [nid, anc] of this.ancestors.entries()) {
        if (!anc.has(sourceNodeId)) continue;
        const st = this.nodeState.get(nid);
        if (st && st.status === 'pending' && st.attempts === 0) {
          replacedIds.add(nid);
        }
      }
    }

    for (const pn of patchNodes) {
      if (!pn || !pn.id) {
        return { ok: false, code: 'INVALID_SUBGRAPH_PATCH', message: 'Patch node missing id.' };
      }
      if (this.nodes.has(pn.id) && !replacedIds.has(pn.id)) {
        return { ok: false, code: 'DUPLICATE_NODE_ID', message: `Patch node "${pn.id}" already exists.` };
      }
    }

    // Automatically anchor any patch root node (without explicit deps) to `sourceNodeId`
    const anchoredPatchNodes = patchNodes.map(pn => {
      const hasExplicitDep = (Array.isArray(pn.deps) && pn.deps.length > 0)
        || patchEdges.some(e => e && e.to === pn.id);
      return hasExplicitDep ? pn : { ...pn, deps: [sourceNodeId] };
    });

    const keptNodes = [...this.nodes.values()].filter(n => !replacedIds.has(n.id));
    const keptEdges = this.edges.filter(e => !replacedIds.has(e.from) && !replacedIds.has(e.to));
    const combinedNodes = [...keptNodes, ...anchoredPatchNodes];
    const combinedEdges = [...keptEdges, ...patchEdges];

    // Enforce hard budget on remaining estimated cost + already spent
    const budgetCap = parseBudgetMaxUsd(this.budget);
    const remainingBudget = budgetCap !== null
      ? { maxUsd: Math.max(0, budgetCap - this.spentUsd) }
      : null;

    // Validate combined graph topology + disjoint concurrent ownership + tools + capabilities
    const check = validateGraphPreflight(
      { nodes: combinedNodes, edges: combinedEdges },
      {
        installedTools: this.installedTools,
        resolveSeat: (n, ex) => {
          // Already completed/cached nodes keep their resolved seat
          const existing = this.nodeState.get(n.id);
          if (existing && SUCCESS_NODE_STATUSES.has(existing.status) && existing.seat) {
            return { ok: true, seat: existing.seat, requiresFileSpill: existing.requiresFileSpill };
          }
          return this._resolveSeatForNode(n, ex);
        },
      }
    );

    if (!check.ok) {
      return {
        ok: false,
        code: (check.errors[0] && check.errors[0].code) || 'INVALID_SUBGRAPH_PATCH',
        message: check.errors[0] ? check.errors[0].message : 'Subgraph expansion failed preflight.',
        errors: check.errors,
      };
    }

    if (remainingBudget) {
      const addedCost = anchoredPatchNodes.reduce((s, n) => s + (Number(n.estimatedCostUsd) || 0), 0);
      if (addedCost > remainingBudget.maxUsd + 1e-9) {
        return {
          ok: false,
          code: 'BUDGET_PREFLIGHT_EXCEEDED',
          message: `Subgraph expansion estimated cost ($${addedCost.toFixed(2)}) exceeds remaining budget ($${remainingBudget.maxUsd.toFixed(2)}).`,
        };
      }
    }

    // Atomic commit of validated patch
    for (const rid of replacedIds) {
      this.nodeState.delete(rid);
    }
    this.nodes = check.nodeMap;
    this.edges = check.edges;
    this.ancestors = check.ancestors;
    this.order = check.order;
    for (const pn of anchoredPatchNodes) {
      const norm = this.nodes.get(pn.id);
      this.nodeState.set(norm.id, {
        id: norm.id,
        status: 'pending',
        attempts: 0,
        seat: null,
        whyChosen: null,
        requiresFileSpill: false,
        setupDigest: null,
        actionDigest: null,
        outputDigest: null,
        output: undefined,
        costUsd: 0,
        error: null,
        startedAt: null,
        finishedAt: null,
        gateApproved: false,
        retryAfterMs: null,
      });
    }
    this._emit('subgraph_expanded', {
      sourceNodeId,
      addedNodeIds: anchoredPatchNodes.map(n => n.id),
      totalNodes: this.nodes.size,
    });
    return { ok: true };
  }

  _scheduleReady() {
    if (this.status !== 'running') return;

    this._markUnreachableSkipped();

    // First, evaluate any ready nodes in deterministic topological order
    let madeProgress = true;
    while (madeProgress && this.status === 'running') {
      madeProgress = false;
      for (const id of this.order) {
        if (this.status !== 'running') break;
        const st = this.nodeState.get(id);
        if (!st || (st.status !== 'pending' && st.status !== 'ready')) continue;
        if (this._retryTimers.has(id)) continue;

        const node = this.nodes.get(id);
        if (!this._areDepsReady(node)) continue;

        if (st.status === 'pending') {
          st.status = 'ready';
          this._emit('node_ready', { nodeId: id });
        }

        // Resolve seat dynamically (honoring live quota & cross-family constraints)
        const resolved = this._resolveSeatForNode(node, this._excludeFamilyInfoFor(node));

        if (!resolved.ok) {
          if (resolved.code === 'QUOTA_EXHAUSTED_WAITABLE' && resolved.waitUntilMs) {
            const waitMs = Math.max(1, Math.min(this.maxWaitMs, resolved.waitUntilMs - this.clock.now()));
            this._scheduleRetryTimer(id, waitMs, 'quota_wait');
            continue;
          }
          st.status = 'failed';
          st.error = resolved.message;
          st.finishedAt = this.clock.now();
          this._emit('node_failed', { nodeId: id, code: resolved.code, error: resolved.message });
          this._markUnreachableSkipped();
          madeProgress = true;
          continue;
        }

        const seat = resolved.seat;
        const sDigest = setupDigest(node, seat);
        const aDigest = actionDigest({
          setupDigest: sDigest,
          inputDigests: this._inputDigestsFor(node),
          repoTreeSha: this.repoTreeSha,
          envDigest: this.envDigest,
        });

        st.seat = seat;
        st.whyChosen = resolved.whyChosen;
        st.requiresFileSpill = Boolean(resolved.requiresFileSpill);
        st.setupDigest = sDigest;
        st.actionDigest = aDigest;

        // Check CAS BEFORE consuming concurrency slot or spending tokens!
        const cached = node.noCache ? null : this.cas.getAction(aDigest);
        if (cached) {
          st.output = cached.value;
          st.outputDigest = cached.outputDigest;
          st.costUsd = 0;
          st.startedAt = this.clock.now();
          st.finishedAt = this.clock.now();

          if (cached.meta && cached.meta.subgraphPatch) {
            const applied = this._applySubgraphPatch(id, cached.meta.subgraphPatch);
            if (!applied.ok) {
              st.status = 'failed';
              st.error = applied.message;
              this._emit('node_failed', { nodeId: id, code: applied.code, error: applied.message });
              this._markUnreachableSkipped();
              madeProgress = true;
              continue;
            }
          }

          if (node.isGate && this.pauseAtGate && !st.gateApproved) {
            this._enterGatePause(id, { cached: true, outputDigest: cached.outputDigest });
            return;
          }

          st.status = 'cached';
          this._emit('node_cached', { nodeId: id, actionDigest: aDigest, outputDigest: cached.outputDigest });
          madeProgress = true;
          continue;
        }

        // Concurrency gate
        if (this._running.size >= this.maxConcurrency) continue;

        // Hard budget check (loud refusal before launching past cap)
        const maxUsd = parseBudgetMaxUsd(this.budget);
        const estCost = Number(node.estimatedCostUsd) || 0;
        if (maxUsd !== null && this.spentUsd + this.reservedUsd + estCost > maxUsd + 1e-9) {
          if (this._running.size > 0 && this.spentUsd + estCost <= maxUsd + 1e-9) {
            // Wait for in-flight reservations to settle before refusing
            continue;
          }
          st.status = 'failed';
          st.error = `Budget cap ($${maxUsd.toFixed(2)}) prevents launching node "${id}".`;
          st.finishedAt = this.clock.now();
          this._emit('node_failed', { nodeId: id, code: 'BUDGET_EXCEEDED', error: st.error });
          this._markUnreachableSkipped();
          madeProgress = true;
          continue;
        }

        // Launch node asynchronously
        this._launchNode(node, st, seat, aDigest);
        madeProgress = true;
      }
    }

    this._checkRunCompletion();
  }

  _scheduleRetryTimer(nodeId, delayMs, reason) {
    if (this._retryTimers.has(nodeId) || this.status !== 'running') return;
    const st = this.nodeState.get(nodeId);
    if (st) st.retryAfterMs = this.clock.now() + delayMs;
    this._emit('node_waiting', { nodeId, delayMs, reason });
    const tid = this.clock.setTimeout(() => {
      this._retryTimers.delete(nodeId);
      const cur = this.nodeState.get(nodeId);
      if (cur) cur.retryAfterMs = null;
      if (this.status === 'running') this._scheduleReady();
    }, delayMs);
    this._retryTimers.set(nodeId, tid);
  }

  _launchNode(node, st, seat, actionKey) {
    const controller = new AbortController();
    const estCost = Number(node.estimatedCostUsd) || 0;
    const claimHolder = `${this.runId}:${node.id}`;
    this.cas.claim(actionKey, claimHolder);

    st.status = 'running';
    st.attempts += 1;
    st.startedAt = this.clock.now();
    st.error = null;
    this.reservedUsd += estCost;

    this._executionCounts.set(actionKey, (this._executionCounts.get(actionKey) || 0) + 1);

    const runRec = {
      controller,
      actionKey,
      seat,
      estCost,
      worktreeId: null,
      promise: null,
    };
    this._running.set(node.id, runRec);
    this._emit('node_started', {
      nodeId: node.id,
      attempt: st.attempts,
      seat,
      actionDigest: actionKey,
      requiresFileSpill: st.requiresFileSpill,
    });

    const p = (async () => {
      let worktreeId = null;
      try {
        if (node.useWorktree && this.worktreeManager && typeof this.worktreeManager.allocate === 'function') {
          worktreeId = await this.worktreeManager.allocate(node, { runId: this.runId, signal: controller.signal });
          if (controller.signal.aborted) {
            if (worktreeId && typeof this.worktreeManager.release === 'function') {
              await this.worktreeManager.release(worktreeId, node.id).catch(() => {});
            }
            return;
          }
          runRec.worktreeId = worktreeId;
          this._activeWorktrees.set(node.id, worktreeId);
        }

        const result = await this.executor({
          runId: this.runId,
          node,
          seat,
          requiresFileSpill: st.requiresFileSpill,
          inputs: this._upstreamOutputsFor(node),
          inputDigests: this._inputDigestsFor(node),
          actionDigest: actionKey,
          worktreeId,
          signal: controller.signal,
          attempt: st.attempts,
        });

        // If run was cancelled or shut down while awaiting, ignore stale result cleanly
        if (this._running.get(node.id) !== runRec || this.status !== 'running' || controller.signal.aborted) {
          return;
        }

        // Validate outputSchema if declared on node
        const outVal = result && typeof result === 'object' && 'output' in result ? result.output : result;
        if (node.outputSchema) {
          const v = validateSchema(node.outputSchema, outVal, '$');
          if (!v.ok) {
            const err = Object.assign(
              new Error(`Node "${node.id}" output failed schema validation: ${v.errors[0].message}`),
              { code: 'OUTPUT_SCHEMA_INVALID', errors: v.errors }
            );
            throw err;
          }
        }

        const actualCost = Number.isFinite(Number(result && result.costUsd)) ? Math.max(0, Number(result.costUsd)) : 0;
        const subgraphPatch = result && result.subgraphPatch ? result.subgraphPatch : null;

        // Validate & commit monadic subgraph expansion BEFORE finalizing node
        if (subgraphPatch) {
          const applied = this._applySubgraphPatch(node.id, subgraphPatch);
          if (!applied.ok) {
            const err = Object.assign(new Error(applied.message), { code: applied.code, errors: applied.errors, fatal: true });
            throw err;
          }
        }

        const stored = this.cas.putAction(actionKey, {
          output: outVal,
          normalize: node.normalizeOutput || null,
          meta: {
            nodeId: node.id,
            seat,
            ...(subgraphPatch ? { subgraphPatch } : {}),
          },
        });

        await this._releaseWorktree(node.id);
        if (this._running.get(node.id) !== runRec || this.status !== 'running' || controller.signal.aborted) {
          return;
        }

        this._running.delete(node.id);
        this.reservedUsd = Math.max(0, this.reservedUsd - estCost);
        this.spentUsd += actualCost;
        st.costUsd += actualCost;
        st.output = outVal;
        st.outputDigest = stored.outputDigest;
        st.finishedAt = this.clock.now();

        if (node.isGate && this.pauseAtGate && !st.gateApproved) {
          st.status = 'paused_gate';
          await this._enterGatePause(node.id, { cached: false, outputDigest: stored.outputDigest });
          return;
        }

        st.status = 'completed';
        this._emit('node_completed', {
          nodeId: node.id,
          actionDigest: actionKey,
          outputDigest: stored.outputDigest,
          costUsd: actualCost,
        });
        this._scheduleReady();
      } catch (err) {
        this.cas.release(actionKey, claimHolder);
        await this._releaseWorktree(node.id);

        if (this._running.get(node.id) !== runRec || this.status !== 'running') {
          return;
        }
        this._running.delete(node.id);
        this.reservedUsd = Math.max(0, this.reservedUsd - estCost);

        const actualCost = Number.isFinite(Number(err && err.costUsd)) ? Math.max(0, Number(err.costUsd)) : 0;
        this.spentUsd += actualCost;
        st.costUsd += actualCost;

        const code = (err && err.code) || 'EXECUTION_FAILED';
        const message = (err && err.message) || String(err);

        // Rate-limit / quota cooldown retry
        if (code === 'RATE_LIMITED' && st.attempts <= (node.maxRetries + 2)) {
          const retryMs = Math.max(10, Math.min(this.maxWaitMs, Number(err.retryAfterMs) || 1000));
          if (seat && seat.harness) {
            const seatKey = `${seat.harness}:${seat.account || 'default'}:${seat.model || ''}`;
            this._quotaCooldowns.set(seatKey, this.clock.now() + retryMs);
          }
          st.status = 'ready';
          st.error = message;
          this._scheduleRetryTimer(node.id, retryMs, 'rate_limited');
          this._scheduleReady();
          return;
        }

        // Transient retry up to maxRetries
        const retryable = !err.fatal && code !== 'ABORTED' && code !== 'INVALID_SUBGRAPH_PATCH' && st.attempts <= node.maxRetries;
        if (retryable) {
          const backoffMs = Math.min(this.maxWaitMs, 100 * Math.pow(2, st.attempts - 1));
          st.status = 'ready';
          st.error = message;
          this._scheduleRetryTimer(node.id, backoffMs, 'retry');
          return;
        }

        st.status = 'failed';
        st.error = message;
        st.finishedAt = this.clock.now();
        this._emit('node_failed', { nodeId: node.id, code, error: message });
        this._scheduleReady();
      }
    })();

    runRec.promise = p;
  }

  _checkRunCompletion() {
    if (this.status !== 'running') return;
    if (this._running.size > 0 || this._retryTimers.size > 0) return;

    const states = [...this.nodeState.values()];
    const allTerminal = states.every(s => TERMINAL_NODE_STATUSES.has(s.status));
    if (!allTerminal) return;

    const blockingFailure = states.find(s => {
      const n = this.nodes.get(s.id);
      if (n && n.optional) return false;
      return s.status === 'failed' || s.status === 'skipped';
    });
    const anyFailed = Boolean(blockingFailure);

    this.status = anyFailed ? 'failed' : 'completed';
    this.finishedAt = this.clock.now();
    if (anyFailed) {
      const f = states.find(s => s.status === 'failed' && !(this.nodes.get(s.id) && this.nodes.get(s.id).optional))
        || states.find(s => s.status === 'failed')
        || blockingFailure;
      this.error = f ? `Node "${f.id}" failed: ${f.error}` : 'Graph execution failed.';
    }
    this._emit(anyFailed ? 'run_failed' : 'run_completed', {
      spentUsd: this.spentUsd,
      casStats: this.cas.stats(),
    });
    this._notifyWaiters();
  }

  getSummary() {
    const nodes = {};
    for (const [id, st] of this.nodeState) {
      nodes[id] = {
        id: st.id,
        status: st.status,
        attempts: st.attempts,
        seat: st.seat,
        whyChosen: st.whyChosen,
        actionDigest: st.actionDigest,
        outputDigest: st.outputDigest,
        output: st.output,
        costUsd: st.costUsd,
        error: st.error,
      };
    }
    return {
      runId: this.runId,
      status: this.status,
      spentUsd: this.spentUsd,
      reservedUsd: this.reservedUsd,
      error: this.error,
      seq: this.seq,
      activeWorktrees: this._activeWorktrees.size,
      casStats: this.cas.stats(),
      nodes,
    };
  }

  exportState() {
    return {
      v: 1,
      runId: this.runId,
      status: this.status,
      seq: this.seq,
      spentUsd: this.spentUsd,
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
      error: this.error,
      budget: { ...this.budget },
      pauseAtGate: this.pauseAtGate,
      maxConcurrency: this.maxConcurrency,
      repoTreeSha: this.repoTreeSha,
      envDigest: this.envDigest,
      installedTools: this.installedTools ? [...this.installedTools] : null,
      gateHoldNodeId: this._gateHoldNodeId,
      nodes: [...this.nodes.values()],
      edges: this.edges.map(e => ({ ...e })),
      nodeStates: [...this.nodeState.values()].map(s => ({ ...s })),
      cas: typeof this.cas.exportSnapshot === 'function' ? this.cas.exportSnapshot() : null,
      executionCounts: [...this._executionCounts.entries()],
    };
  }

  static fromSnapshot(snap, deps = {}) {
    const cas = deps.cas || createMemoryCas({ now: () => (deps.clock ? deps.clock.now() : Date.now()) });
    if (!deps.cas && snap.cas) cas.loadSnapshot(snap.cas);

    const eng = new ComputeGraphEngine({
      runId: snap.runId,
      graph: null,
      cas,
      routerCtx: deps.routerCtx || {},
      resolveSeat: deps.resolveSeat || null,
      executor: deps.executor,
      worktreeManager: deps.worktreeManager || null,
      clock: deps.clock || null,
      onEvent: deps.onEvent || null,
      options: {
        maxConcurrency: snap.maxConcurrency,
        pauseAtGate: snap.pauseAtGate,
        repoTreeSha: snap.repoTreeSha,
        envDigest: snap.envDigest,
        installedTools: snap.installedTools || null,
        budget: snap.budget,
        ...(deps.options || {}),
      },
    });

    const analysis = analyzeGraph(snap.nodes, snap.edges);
    if (analysis.errors.length) {
      throw new Error(`Corrupt graph snapshot: ${analysis.errors[0].message}`);
    }
    eng.nodes = analysis.nodeMap;
    eng.edges = analysis.edges;
    eng.ancestors = analysis.ancestors;
    eng.order = analysis.order;
    eng.status = snap.status;
    eng.seq = snap.seq;
    eng.spentUsd = snap.spentUsd;
    eng.startedAt = snap.startedAt;
    eng.finishedAt = snap.finishedAt;
    eng.error = snap.error;
    eng._gateHoldNodeId = snap.gateHoldNodeId || null;
    eng._executionCounts = new Map(snap.executionCounts || []);

    for (const s of snap.nodeStates || []) {
      // Any node that was still `running` in an ungraceful crash snapshot becomes `interrupted`!
      const recovered = s.status === 'running' ? { ...s, status: 'interrupted', error: 'Recovered after crash' } : { ...s };
      eng.nodeState.set(recovered.id, recovered);
    }
    if (eng.status === 'running') {
      eng.status = 'interrupted';
    }
    return eng;
  }
}

// ---- Mathematical Invariant Checker (Asserted on Every Tick in DST) ----------

function checkInvariants(engine) {
  const violations = [];

  // 1. Strict acyclicity
  const analysis = analyzeGraph([...engine.nodes.values()], engine.edges);
  if (analysis.cycleNodes.length) {
    violations.push(`INV-1 Cycle detected: ${analysis.cycleNodes.join(', ')}`);
  }

  // 2. No two concurrently running writer nodes have overlapping write allowlists
  const runningWriters = [...engine._running.keys()]
    .map(id => engine.nodes.get(id))
    .filter(n => n && n.writeAllowlist && n.writeAllowlist.length > 0);
  for (let i = 0; i < runningWriters.length; i++) {
    for (let j = i + 1; j < runningWriters.length; j++) {
      const a = runningWriters[i];
      const b = runningWriters[j];
      for (const pa of a.writeAllowlist) {
        for (const pb of b.writeAllowlist) {
          if (pathsOverlap(pa, pb)) {
            violations.push(`INV-2 Concurrent overlapping writeAllowlist: ${a.id}(${pa}) vs ${b.id}(${pb})`);
          }
        }
      }
    }
  }

  // 3. Dependency ordering: no running/completed/cached node has an unfinished dep
  for (const [id, st] of engine.nodeState) {
    if (st.status === 'running' || st.status === 'completed' || st.status === 'cached') {
      const n = engine.nodes.get(id);
      const q = n && n.quorumDeps;
      const qSet = q && Array.isArray(q.ids) ? new Set(q.ids) : null;
      for (const dep of n.deps) {
        if (qSet && qSet.has(dep)) continue;
        const ds = engine.nodeState.get(dep);
        if (!ds || !SUCCESS_NODE_STATUSES.has(ds.status)) {
          violations.push(`INV-3 Dependency violation: ${id} is ${st.status} while dep ${dep} is ${ds && ds.status}`);
        }
      }
      if (qSet && qSet.size) {
        let okCount = 0;
        for (const dep of q.ids) {
          const ds = engine.nodeState.get(dep);
          if (!ds || !TERMINAL_NODE_STATUSES.has(ds.status)) {
            violations.push(`INV-3 Quorum dep not settled: ${id} is ${st.status} while dep ${dep} is ${ds && ds.status}`);
          } else if (SUCCESS_NODE_STATUSES.has(ds.status)) {
            okCount++;
          }
        }
        const minOk = Math.max(1, Math.min(q.ids.length, Number(q.min) || 1));
        if (okCount < minOk) {
          violations.push(`INV-3 Quorum unsatisfied: ${id} needed ${minOk}, had ${okCount}`);
        }
      }
    }
  }

  // 4. Hard capability matching on every assigned seat
  for (const [id, st] of engine.nodeState) {
    if (!st.seat) continue;
    const n = engine.nodes.get(id);
    const provides = new Set(st.seat.provides || []);
    for (const cap of n.needs || []) {
      if (!provides.has(cap)) {
        violations.push(`INV-4 Capability mismatch on ${id}: needs "${cap}" not in seat provides [${[...provides].join(',')}]`);
      }
    }
  }

  // 5. Hard concurrency & budget caps
  if (engine._running.size > engine.maxConcurrency) {
    violations.push(`INV-5 Concurrency cap exceeded: ${engine._running.size} > ${engine.maxConcurrency}`);
  }
  const maxUsd = parseBudgetMaxUsd(engine.budget);
  if (maxUsd !== null && engine.reservedUsd < -1e-9) {
    violations.push(`INV-5 Negative reservedUsd: ${engine.reservedUsd}`);
  }

  // 6. Monotonic cancellation: cancelled run must have zero running nodes
  if (engine.status === 'cancelled' && engine._running.size > 0) {
    violations.push(`INV-6 Cancelled run still has ${engine._running.size} running node(s)`);
  }

  // 7. Zero worktree leaks & zero running nodes in terminal, interrupted, or paused_gate state
  if (TERMINAL_RUN_STATUSES.has(engine.status) || engine.status === 'interrupted' || engine.status === 'paused_gate') {
    if (engine._activeWorktrees.size > 0) {
      violations.push(`INV-7 Worktree leak in ${engine.status} state: ${[...engine._activeWorktrees.values()].join(',')}`);
    }
    if (engine._running.size > 0) {
      violations.push(`INV-7 Non-empty _running in ${engine.status} state: ${[...engine._running.keys()].join(',')}`);
    }
  }

  // 8. Strictly monotonic event sequence numbers
  for (let i = 1; i < engine.events.length; i++) {
    if (engine.events[i].seq !== engine.events[i - 1].seq + 1) {
      violations.push(`INV-8 Non-monotonic event seq at index ${i}: ${engine.events[i - 1].seq} -> ${engine.events[i].seq}`);
    }
  }

  // 9. Running map matches nodeState === 'running'
  for (const [id, st] of engine.nodeState) {
    const inRunning = engine._running.has(id);
    if (st.status === 'running' && !inRunning) {
      violations.push(`INV-9 State desync: ${id} is running in nodeState but missing from _running`);
    }
    if (st.status !== 'running' && inRunning) {
      violations.push(`INV-9 State desync: ${id} is in _running but nodeState is ${st.status}`);
    }
  }

  if (violations.length) {
    const err = new Error(`ComputeGraph invariant violation:\n  - ${violations.join('\n  - ')}`);
    err.code = 'INVARIANT_VIOLATION';
    err.violations = violations;
    throw err;
  }
  return true;
}

module.exports = {
  ComputeGraphEngine,
  checkInvariants,
};
