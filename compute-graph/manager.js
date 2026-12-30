'use strict';
// compute-graph/manager.js — Durable Compute Graph Orchestration Manager.
//
// Bridges `ComputeGraphEngine` (pure DAG scheduler), `ComputeGraphStore`
// (SQLite + hub-own CAS blob spillover), `AgentCoordinator` (real backing v2
// conversations visible in Trace Studio), `ai-programs.js` (strictly tool-less
// `cg_present`), and per-account Hands ops (`v2/hands/compute-graph-ops.js`).
//
// Zero direct user-path `fs` or `child_process` I/O (100% disk-ratchet clean,
// design/106). Every workspace read, git worktree, merge, verifier command, and
// apply runs through the requester's OS-account `hands` worker.

const { ComputeGraphEngine } = require('./engine.js');
const { ComputeGraphStore, makeId } = require('./store.js');
const { validateGraphPreflight } = require('./schema.js');
const { recommendFrontierSeats } = require('./router.js');
const {
  validateArtifactSubmission,
  extractFallbackJsonArtifact,
} = require('./artifacts.js');
const {
  buildSharedPrefix,
  compileNodeContextPack,
} = require('./compiler.js');
const {
  createInitialBuildGraph,
  visionPlanToSubgraphPatch,
  verifyResultToSubgraphPatch,
  formatDeliveryBriefInputs,
} = require('./blueprint.js');
const { normalizeRepoPath } = require('./schema.js');

const TERMINAL_CONV_NODE_STATUSES = new Set(['completed', 'failed', 'cancelled', 'incomplete']);
const RATE_LIMIT_RE = /\b(429|rate[ -]?limit|too many requests|quota|overloaded|capacity)\b/i;

function nowIso() {
  return new Date().toISOString();
}

function sanitizeRoster(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const harness = String(item.harness || item.agentId || item.id || '').trim();
    if (!harness) continue;
    const account = String(item.account || item.accountId || 'default').trim() || 'default';
    const model = item.model || item.modelId ? String(item.model || item.modelId).trim() : null;
    const effort = item.effort ? String(item.effort).trim() : null;
    out.push({ harness, account, ...(model ? { model } : {}), ...(effort ? { effort } : {}) });
    if (out.length >= 16) break;
  }
  return out;
}

function normalizeDescriptors(rawList, { allowNonPi = true } = {}) {
  const arr = Array.isArray(rawList) ? rawList : [];
  const out = [];
  for (const c of arr) {
    if (!c || typeof c !== 'object') continue;
    const id = c.id || c.agentId;
    if (!id) continue;
    if (!allowNonPi && id !== 'pi') continue;
    out.push({
      ...c,
      id,
      agentId: c.agentId || id,
      account: c.account || c.accountId || 'default',
    });
  }
  return out;
}

function normalizePlanLimitsForRouter(rawView) {
  if (!rawView || typeof rawView !== 'object') return {};
  const out = {};
  const now = Date.now();

  // Handle `planLimits.view().models` (`provider/model -> { state, usedPercent, until, resetsAt }`)
  if (rawView.models && typeof rawView.models === 'object') {
    for (const [k, v] of Object.entries(rawView.models)) {
      if (!v || typeof v !== 'object') continue;
      const used = Number(v.usedPercent);
      const rem = Number.isFinite(used) ? Math.max(0, 100 - used) : null;
      const resetAtMs = Number(v.until || v.resetsAt || 0);
      const exhausted = v.state === 'limited' || (rem !== null && rem <= 2);
      const slash = k.indexOf('/');
      const prov = slash > 0 ? k.slice(0, slash) : k;
      const model = slash > 0 ? k.slice(slash + 1) : '';
      let harness = prov;
      let account = 'default';
      if (prov === 'claude-code') harness = 'claude';
      else if (prov.startsWith('claude-code-')) { harness = 'claude'; account = prov.slice('claude-code-'.length); }
      else if (prov === 'openai-codex') harness = 'codex';
      else if (prov === 'antigravity' || prov === 'google-antigravity') harness = 'agy';
      const key = model ? `${harness}:${account}:${model}` : `${harness}:${account}`;
      if (exhausted || rem !== null) {
        out[key] = {
          exhausted,
          remainingPct: rem != null ? rem : (exhausted ? 0 : 100),
          resetAtMs: resetAtMs > now ? resetAtMs : 0,
        };
      }
    }
  }

  // Handle pre-normalized `{ "claude:default": { exhausted, remainingPct, resetAtMs } }`
  for (const [k, v] of Object.entries(rawView)) {
    if (k === 'models' || k === 'accounts' || k === 'pools' || !v || typeof v !== 'object') continue;
    if ('exhausted' in v || 'remainingPct' in v) out[k] = v;
  }
  return out;
}

function extractConcreteTargetFiles(writeAllowlist = []) {
  const files = [];
  for (const raw of writeAllowlist || []) {
    const norm = normalizeRepoPath(raw);
    if (norm.ok && !norm.isDir && norm.normalized !== '**') {
      files.push(norm.normalized);
    }
  }
  return [...new Set(files)].slice(0, 24);
}

function estimateNodeCostFromUsage(usage) {
  if (!usage || typeof usage !== 'object') return 0;
  if (Number.isFinite(Number(usage.costUsd))) return Math.max(0, Number(usage.costUsd));
  if (Number.isFinite(Number(usage.cost))) return Math.max(0, Number(usage.cost));
  return 0;
}

function buildDeterministicDeliveryFallback({ goal, visionPlan, mergeResult, verifyReport, auditReport }) {
  const changed = (mergeResult && Array.isArray(mergeResult.changedFiles) && mergeResult.changedFiles.length)
    ? mergeResult.changedFiles.map(f => `Updated ${f}`)
    : ['Completed planned build tasks cleanly.'];
  const checks = (verifyReport && Array.isArray(verifyReport.checks) && verifyReport.checks.length)
    ? verifyReport.checks.map(c => `[${c.passed ? 'PASS' : 'FAIL'}] ${c.id}: ${c.command || ''} (exit=${c.exitCode ?? (c.passed ? 0 : 1)})`)
    : ['Mechanical verification passed.'];
  if (auditReport && auditReport.summary) {
    checks.push(`[AUDIT ${auditReport.passed ? 'PASS' : 'FAIL'}] ${auditReport.summary}`);
  }
  const tradeoffs = (visionPlan && Array.isArray(visionPlan.assumptions_and_tradeoffs))
    ? [...visionPlan.assumptions_and_tradeoffs]
    : [];
  const headlineBase = (visionPlan && visionPlan.core_bet)
    ? visionPlan.core_bet.slice(0, 180)
    : `Completed Compute Graph build for: ${String(goal || '').slice(0, 140)}`;
  return {
    headline: headlineBase.length >= 5 ? headlineBase : 'Completed Compute Graph build.',
    what_changed: changed,
    verification: checks,
    tradeoffs_and_limits: tradeoffs,
  };
}

class ComputeGraphManager {
  constructor({ notebook, blobDir = null, onConversationSynced = null } = {}) {
    if (!notebook || !notebook.db) {
      throw new Error('ComputeGraphManager requires a MasterNotebook instance.');
    }
    this.notebook = notebook;
    this.store = new ComputeGraphStore(notebook.db, {
      dbPath: notebook.dbPath,
      blobDir,
    });
    this.cas = this.store.createPersistentCas();
    this.onConversationSynced = typeof onConversationSynced === 'function' ? onConversationSynced : null;
    this._active = new Map(); // runId -> { engine, ctx, promise, worktrees: Map<nodeId, info> }
    this._closed = false;
  }

  _eventConvId(run) {
    return (run && run.conversationId) || `cg:${run.id}`;
  }

  _emitRunEvent(run, extra = {}) {
    if (!run || this._closed) return;
    try {
      this.notebook.appendEvent(this._eventConvId(run), 'graph_run_updated', {
        runId: run.id,
        conversationId: run.conversationId || null,
        ownerId: run.ownerId || 'owner',
        ownerAccount: run.ownerAccount || '',
        projectId: run.projectId || '',
        cwd: run.cwd || '',
        run: {
          id: run.id,
          conversationId: run.conversationId || null,
          goal: run.goal,
          sizing: run.sizing,
          status: run.status,
          pauseAtGate: run.pauseAtGate,
          autoApply: run.autoApply,
          appliedAt: run.appliedAt,
          appliedCommit: run.appliedCommit,
          spentUsd: run.spentUsd,
          budget: run.budget,
          vision: run.vision,
          delivery: run.delivery,
          merge: run.merge,
          errorText: run.errorText,
          createdAt: run.createdAt,
          updatedAt: run.updatedAt,
          startedAt: run.startedAt,
          finishedAt: run.finishedAt,
        },
        ...extra,
      });
      if (this.onConversationSynced && run.conversationId) {
        try { this.onConversationSynced(run.conversationId); } catch {}
      }
    } catch {}
  }

  _emitNodeEvent(run, nodeRow) {
    if (!run || !nodeRow || this._closed) return;
    try {
      this.notebook.appendEvent(this._eventConvId(run), 'graph_node_updated', {
        runId: run.id,
        nodeId: nodeRow.nodeId,
        conversationId: run.conversationId || null,
        ownerId: run.ownerId || 'owner',
        ownerAccount: run.ownerAccount || '',
        projectId: run.projectId || '',
        cwd: run.cwd || '',
        node: nodeRow,
      });
    } catch {}
  }

  async _discoverRuntimeSeats(runtimeCtx, cwd) {
    const raw = typeof runtimeCtx.getDescriptors === 'function'
      ? await runtimeCtx.getDescriptors({ cwd })
      : (runtimeCtx.coordinator && typeof runtimeCtx.coordinator.discover === 'function'
          ? await runtimeCtx.coordinator.discover({ cwd })
          : []);
    const descriptors = normalizeDescriptors(raw, { allowNonPi: runtimeCtx.allowNonPi !== false });
    const rawLimits = typeof runtimeCtx.getPlanLimits === 'function'
      ? await Promise.resolve(runtimeCtx.getPlanLimits()).catch(() => null)
      : null;
    const planLimits = normalizePlanLimitsForRouter(rawLimits);
    return { descriptors, planLimits };
  }

  async getRecommendedSeats(runtimeCtx, cwd = '') {
    const { descriptors, planLimits } = await this._discoverRuntimeSeats(runtimeCtx, cwd);
    return recommendFrontierSeats({ descriptors, planLimits });
  }

  // ---- Public Read APIs ------------------------------------------------------

  getRun(runId) {
    return this.store.getRun(runId);
  }

  getRunDetail(runId, opts = {}) {
    const detail = this.store.getRunDetail(runId, opts);
    if (!detail) return null;
    const active = this._active.get(runId);
    return {
      ...detail,
      active: Boolean(active),
      summary: active ? active.engine.getSummary() : null,
    };
  }

  listRuns(filter = {}) {
    return this.store.listRuns(filter);
  }

  getNodeByChildConversation(childConversationId) {
    return this.store.getNodeByChildConversation(childConversationId);
  }

  // ---- Start a New Compute Graph Run -----------------------------------------

  async startRun({
    goal,
    cwd = '',
    projectId = '',
    conversationId = null,
    sizing = 'auto',
    pauseAtGate = false,
    autoApply = false,
    webSearch = undefined,
    offline = false,
    maxBudgetUsd = undefined,
    maxConcurrency = 4,
    freshHarvest = false,
    planHarness = null,
    planModel = null,
    planAccountId = null,
    implementHarness = null,
    implementModel = null,
    implementAccountId = null,
    simplifyHarness = null,
    simplifyModel = null,
    presentModel = null,
    skipSimplify = false,
    skipAudit = false,
    multiModelVision = 'auto',
    maxRepairRounds = undefined,
    roster = [],
    // Runtime context injected by bridge / standalone server
    coordinator,
    hands,
    ownerId = 'owner',
    ownerAccount = '',
    authorUser = null,
    allowNonPi = true,
    getDescriptors = null,
    getPlanLimits = null,
    onBeforeLaunch = null,
    stopConversation = null,
    loadProjectMemory = null,
    runAiProgram = null,
  }) {
    if (!coordinator || !hands) {
      throw Object.assign(new Error('ComputeGraphManager requires coordinator and hands in runtime context.'), { status: 500 });
    }
    const cleanGoal = String(goal || '').trim();
    if (!cleanGoal) {
      throw Object.assign(new Error('Compute Graph requires a non-empty goal.'), { status: 400, code: 'EMPTY_GOAL' });
    }

    const runtimeCtx = {
      coordinator,
      hands,
      ownerId: String(ownerId || 'owner'),
      ownerAccount: String(ownerAccount || ''),
      authorUser,
      allowNonPi: allowNonPi !== false,
      getDescriptors,
      getPlanLimits,
      onBeforeLaunch,
      stopConversation,
      loadProjectMemory,
      runAiProgram,
    };

    const { descriptors, planLimits } = await this._discoverRuntimeSeats(runtimeCtx, cwd);
    const cleanRoster = sanitizeRoster(roster);
    const runOptions = {
      sizing,
      pauseAtGate: Boolean(pauseAtGate),
      autoApply: Boolean(autoApply),
      webSearch,
      offline: Boolean(offline),
      maxBudgetUsd,
      maxConcurrency: Math.max(1, Math.min(12, Math.floor(Number(maxConcurrency) || 4))),
      freshHarvest: Boolean(freshHarvest),
      roster: cleanRoster,
      planHarness,
      planModel,
      planAccountId,
      implementHarness,
      implementModel,
      implementAccountId,
      simplifyHarness,
      simplifyModel,
      presentModel,
      skipSimplify: Boolean(skipSimplify),
      skipAudit: Boolean(skipAudit),
      multiModelVision: multiModelVision === true || multiModelVision === false ? multiModelVision : 'auto',
      ...(Number.isInteger(maxRepairRounds) ? { maxRepairRounds } : {}),
    };

    const starter = createInitialBuildGraph({
      goal: cleanGoal,
      cwd,
      sizing,
      descriptors,
      options: { ...runOptions, planLimits },
    });

    const runId = makeId('cgrun');
    const graphMeta = {
      ...starter,
      options: runOptions,
    };

    // Build and statically validate the engine BEFORE creating durable records
    // (loud refusal before spend / DB writes on capability mismatch!).
    const activeRec = this._createActiveRecord({
      runId,
      cwd,
      projectId,
      conversationId,
      goal: cleanGoal,
      sizing: starter.sizing,
      options: runOptions,
      runtimeCtx,
    });

    const engine = new ComputeGraphEngine({
      runId,
      graph: starter,
      cas: this.cas,
      routerCtx: { descriptors, planLimits, roster: cleanRoster },
      executor: execCtx => this._executeNode(activeRec, execCtx),
      worktreeManager: this._createWorktreeManager(activeRec),
      onEvent: evt => this._handleEngineEvent(activeRec, evt),
      options: {
        maxConcurrency: runOptions.maxConcurrency,
        pauseAtGate: runOptions.pauseAtGate,
        budget: starter.budget,
      },
    });
    activeRec.engine = engine;

    const run = this.store.createRun({
      id: runId,
      conversationId,
      ownerId: runtimeCtx.ownerId,
      ownerAccount: runtimeCtx.ownerAccount,
      projectId,
      cwd,
      goal: cleanGoal,
      sizing: starter.sizing,
      status: 'pending',
      pauseAtGate: runOptions.pauseAtGate,
      autoApply: runOptions.autoApply,
      budget: starter.budget,
      graph: graphMeta,
    });
    for (const n of starter.nodes) {
      this.store.upsertNode(runId, {
        nodeId: n.id,
        title: n.title,
        kind: n.kind,
        role: n.role,
        status: 'pending',
      });
    }

    this._launchActiveRun(activeRec, () => engine.start());
    return this.getRunDetail(run.id);
  }

  // ---- Resume Interrupted Run from Durable SQLite Snapshot -------------------

  async resumeRun(runId, runtimeCtx, { retryFailed = true, maxBudgetUsd = undefined, roster = undefined } = {}) {
    if (this._active.has(runId)) {
      return this.getRunDetail(runId);
    }
    const stored = this.store.getRun(runId, { includeSnapshot: true });
    if (!stored) {
      throw Object.assign(new Error('Compute graph run not found.'), { status: 404 });
    }
    const isFailed = stored.status === 'failed';
    if (stored.status !== 'interrupted' && !(isFailed && retryFailed)) {
      throw Object.assign(
        new Error(`Run "${runId}" is "${stored.status}" and cannot be resumed (only interrupted or failed runs can resume).`),
        { status: 409, code: 'INVALID_STATE' }
      );
    }
    if (!stored.snapshot) {
      throw Object.assign(new Error(`Run "${runId}" has no persisted checkpoint snapshot to resume from.`), { status: 409 });
    }

    const normalizedCtx = {
      ...runtimeCtx,
      ownerId: String((runtimeCtx && runtimeCtx.ownerId) || stored.ownerId || 'owner'),
      ownerAccount: String((runtimeCtx && runtimeCtx.ownerAccount) || stored.ownerAccount || ''),
      allowNonPi: runtimeCtx && runtimeCtx.allowNonPi !== false,
    };
    const { descriptors, planLimits } = await this._discoverRuntimeSeats(normalizedCtx, stored.cwd);

    // Optional budget update (`null` -> unlimited; positive number -> new cap)
    let nextBudget = (stored.budget && typeof stored.budget === 'object') ? { ...stored.budget } : {};
    if (maxBudgetUsd !== undefined) {
      if (maxBudgetUsd === null || maxBudgetUsd === '' || maxBudgetUsd === 'unlimited') {
        nextBudget = {};
      } else {
        const parsedCap = Number(maxBudgetUsd);
        if (!Number.isFinite(parsedCap) || parsedCap < 0) {
          throw Object.assign(new Error('maxBudgetUsd must be a non-negative number or null (unlimited).'), { status: 400 });
        }
        nextBudget = { ...nextBudget, maxUsd: parsedCap };
      }
    }

    const runOptions = {
      ...((stored.graph && stored.graph.options) || {
        sizing: stored.sizing,
        pauseAtGate: stored.pauseAtGate,
        autoApply: stored.autoApply,
      }),
      ...(roster !== undefined ? { roster: sanitizeRoster(roster) } : {}),
    };
    const effectiveRoster = sanitizeRoster(runOptions.roster);

    const activeRec = this._createActiveRecord({
      runId,
      cwd: stored.cwd,
      projectId: stored.projectId,
      conversationId: stored.conversationId,
      goal: stored.goal,
      sizing: stored.sizing,
      options: runOptions,
      runtimeCtx: normalizedCtx,
    });

    // Restore cached harvest / merge / vision / project memory state from persisted nodes & run row
    const persistedNodes = this.store.listNodes(runId, { includeOutputs: true });
    for (const pn of persistedNodes) {
      if (pn.nodeId === 'harvest' && pn.output) activeRec.harvest = pn.output;
      if (pn.nodeId === 'vision_plan' && pn.output) activeRec.visionPlan = pn.output;
      if (pn.worktreeCommit) activeRec.nodeCommits.set(pn.nodeId, { commit: pn.worktreeCommit, ref: pn.worktreeRef });
    }
    if (stored.vision) activeRec.visionPlan = stored.vision;
    if (stored.merge && stored.merge.mergedCommit) {
      activeRec.latestCommit = stored.merge.mergedCommit;
      activeRec.mergeResult = stored.merge;
    }
    if (typeof normalizedCtx.loadProjectMemory === 'function' && stored.cwd) {
      try {
        const part = await normalizedCtx.loadProjectMemory({
          cwd: stored.cwd,
          projectId: stored.projectId,
          budgetChars: 60000,
          includeEvidence: false,
        });
        if (part && part.text) activeRec.projectMemoryText = String(part.text);
      } catch {}
    }

    // Ensure snapshot reflects interrupted/failed status + updated budget cleanly
    const snap = {
      ...stored.snapshot,
      status: isFailed ? 'failed' : 'interrupted',
      budget: nextBudget,
      nodeStates: (stored.snapshot.nodeStates || []).map(ns => (
        ns.status === 'running' || ns.status === 'ready'
          ? { ...ns, status: 'interrupted' }
          : ns
      )),
    };

    const engine = ComputeGraphEngine.fromSnapshot(snap, {
      cas: this.cas,
      routerCtx: { descriptors, planLimits, roster: effectiveRoster },
      executor: execCtx => this._executeNode(activeRec, execCtx),
      worktreeManager: this._createWorktreeManager(activeRec),
      onEvent: evt => this._handleEngineEvent(activeRec, evt),
    });
    if (activeRec.harvest) {
      if (Array.isArray(activeRec.harvest.installedTools)) engine.installedTools = activeRec.harvest.installedTools;
      if (activeRec.harvest.workspaceHash) engine.repoTreeSha = activeRec.harvest.workspaceHash;
    }
    activeRec.engine = engine;

    // Persist budget + reset failed/skipped/interrupted node rows before relaunching
    this.store.updateRun(runId, { budget: nextBudget, errorText: null, finishedAt: null });
    for (const pn of persistedNodes) {
      if (pn.status === 'interrupted' || (isFailed && (pn.status === 'failed' || pn.status === 'skipped'))) {
        this.store.upsertNode(runId, { nodeId: pn.nodeId, status: 'pending', errorText: null, finishedAt: null });
      }
    }

    this._launchActiveRun(activeRec, () => engine.resume({ retryFailed: isFailed, budget: nextBudget }));
    return this.getRunDetail(runId);
  }

  // ---- Approve Paused Vision Gate --------------------------------------------

  async approveGate(runId, { patch = null } = {}, runtimeCtx = null) {
    const stored = this.store.getRun(runId, { includeSnapshot: true });
    if (!stored) throw Object.assign(new Error('Compute graph run not found.'), { status: 404 });
    if (stored.status !== 'paused_gate') {
      throw Object.assign(new Error(`Run "${runId}" is "${stored.status}", not paused at a gate.`), { status: 409, code: 'INVALID_STATE' });
    }

    let activeRec = this._active.get(runId);
    if (!activeRec) {
      // Server restarted while paused_gate: rehydrate engine from snapshot!
      if (!runtimeCtx || !runtimeCtx.coordinator || !runtimeCtx.hands) {
        throw Object.assign(new Error('Runtime context required to rehydrate paused run.'), { status: 500 });
      }
      if (!stored.snapshot) {
        throw Object.assign(new Error('Paused run has no persisted snapshot.'), { status: 409 });
      }
      const { descriptors, planLimits } = await this._discoverRuntimeSeats(runtimeCtx, stored.cwd);
      const runOptions = (stored.graph && stored.graph.options) || {};
      activeRec = this._createActiveRecord({
        runId,
        cwd: stored.cwd,
        projectId: stored.projectId,
        conversationId: stored.conversationId,
        goal: stored.goal,
        sizing: stored.sizing,
        options: runOptions,
        runtimeCtx,
      });
      const persistedNodes = this.store.listNodes(runId, { includeOutputs: true });
      for (const pn of persistedNodes) {
        if (pn.nodeId === 'harvest' && pn.output) activeRec.harvest = pn.output;
        if (pn.nodeId === 'vision_plan' && pn.output) activeRec.visionPlan = pn.output;
      }
      const engine = ComputeGraphEngine.fromSnapshot(stored.snapshot, {
        cas: this.cas,
        routerCtx: { descriptors, planLimits, roster: sanitizeRoster(runOptions.roster) },
        executor: execCtx => this._executeNode(activeRec, execCtx),
        worktreeManager: this._createWorktreeManager(activeRec),
        onEvent: evt => this._handleEngineEvent(activeRec, evt),
      });
      if (activeRec.harvest) {
        if (Array.isArray(activeRec.harvest.installedTools)) engine.installedTools = activeRec.harvest.installedTools;
        if (activeRec.harvest.workspaceHash) engine.repoTreeSha = activeRec.harvest.workspaceHash;
      }
      activeRec.engine = engine;
    }

    // If user edited `visionPlan` in the gate patch, validate & rebuild subgraphPatch cleanly!
    let enginePatch = patch;
    if (patch && patch.visionPlan && typeof patch.visionPlan === 'object') {
      const expanded = visionPlanToSubgraphPatch(patch.visionPlan, {
        planNodeId: 'vision_plan',
        harvest: activeRec.harvest,
        sizing: activeRec.sizing,
        options: activeRec.options,
      });
      if (!expanded.ok) {
        throw Object.assign(new Error(expanded.message), { status: 422, code: expanded.code, errors: expanded.errors });
      }
      activeRec.visionPlan = patch.visionPlan;
      this.store.updateRun(runId, { vision: patch.visionPlan });
      enginePatch = {
        output: patch.visionPlan,
        subgraphPatch: expanded.subgraphPatch,
        replacePendingDescendants: true,
      };
    }

    this._launchActiveRun(activeRec, () => activeRec.engine.approveGate({ patch: enginePatch }));
    return this.getRunDetail(runId);
  }

  // ---- Cancel Run ------------------------------------------------------------

  async cancelRun(runId, { reason = 'Cancelled by user' } = {}) {
    const stored = this.store.getRun(runId);
    if (!stored) throw Object.assign(new Error('Compute graph run not found.'), { status: 404 });

    const activeRec = this._active.get(runId);
    if (activeRec && activeRec.engine) {
      await activeRec.engine.cancel(reason);
      const snap = activeRec.engine.exportState();
      const ts = nowIso();
      const updated = this.store.updateRun(runId, {
        status: 'cancelled',
        errorText: reason,
        finishedAt: ts,
        spentUsd: snap.spentUsd,
        snapshot: snap,
      });
      for (const ns of snap.nodeStates || []) {
        if (ns.status === 'cancelled') {
          const nr = this.store.upsertNode(runId, {
            nodeId: ns.id,
            status: 'cancelled',
            errorText: ns.error || reason,
            finishedAt: ns.finishedAt ? new Date(ns.finishedAt).toISOString() : ts,
          });
          this._emitNodeEvent(updated, nr);
        }
      }
      this._emitRunEvent(updated);
      this._active.delete(runId);
      return this.getRunDetail(runId);
    }

    if (stored.status === 'completed' || stored.status === 'failed' || stored.status === 'cancelled') {
      return this.getRunDetail(runId);
    }
    const ts = nowIso();
    this.store.updateRun(runId, { status: 'cancelled', errorText: reason, finishedAt: ts });
    for (const n of this.store.listNodes(runId, { includeOutputs: false })) {
      if (!['completed', 'cached', 'failed', 'cancelled', 'skipped'].includes(n.status)) {
        this.store.upsertNode(runId, { nodeId: n.nodeId, status: 'cancelled', errorText: reason, finishedAt: ts });
      }
    }
    const updated = this.store.getRun(runId);
    this._emitRunEvent(updated);
    return this.getRunDetail(runId);
  }

  // ---- Apply Verified Merged Changes to Target Repo Working Tree -------------

  async applyRun(runId, { hands, allowDirty = false } = {}) {
    const run = this.store.getRun(runId);
    if (!run) throw Object.assign(new Error('Compute graph run not found.'), { status: 404 });
    if (!hands) throw Object.assign(new Error('Hands worker is required to apply changes.'), { status: 500 });
    if (run.status !== 'completed') {
      throw Object.assign(
        new Error(`Only completed, verified Compute Graph runs can be applied (current status: "${run.status}").`),
        { status: 409, code: 'NOT_VERIFIED' }
      );
    }
    const merge = run.merge;
    if (!merge || !merge.repoRoot || !merge.mergedCommit) {
      throw Object.assign(
        new Error('This run has no isolated git commit to apply (changes were either empty or applied directly in a non-git folder).'),
        { status: 409, code: 'NOTHING_TO_APPLY' }
      );
    }

    const res = await hands.call('cgWorktreeApply', [{
      repoRoot: merge.repoRoot,
      baseCommit: merge.baseCommit,
      targetCommit: merge.mergedCommit,
      allowDirty: Boolean(allowDirty),
    }], 180000);

    const appliedAt = nowIso();
    const updated = this.store.updateRun(runId, {
      appliedAt,
      appliedCommit: merge.mergedCommit,
    });
    this._emitRunEvent(updated, { applied: res });
    return { run: updated, apply: res };
  }

  // ---- In-Turn Structured Artifact Submission (`cg_submit_artifact`) ---------

  submitArtifact({ runId, nodeId = '', name, payload, conversationId = null }) {
    const run = this.store.getRun(runId);
    if (!run) throw Object.assign(new Error(`Compute graph run "${runId}" not found.`), { status: 404 });

    // Resolve nodeId automatically from child conversation if omitted by caller
    let targetNodeId = String(nodeId || '').trim();
    if (!targetNodeId && conversationId) {
      const nodeRow = this.store.getNodeByChildConversation(conversationId);
      if (nodeRow && nodeRow.runId === runId) targetNodeId = nodeRow.nodeId;
    }
    if (!targetNodeId) {
      throw Object.assign(new Error('nodeId is required to submit a Compute Graph artifact.'), { status: 400 });
    }

    // 1. Validate against JSON Schema immediately
    const check = validateArtifactSubmission({ name, payload });
    if (!check.ok) {
      throw Object.assign(new Error(check.message), { status: 422, code: check.code, errors: check.errors });
    }

    // 2. For `vision_plan`: ALSO run 0-token Static Preflight IN-TURN so the
    //    planner fixes cycles, overlapping writeAllowlists, or hallucinated
    //    check tools (e.g. `pytest`) immediately without wasting a retry turn!
    if (check.name === 'vision_plan') {
      const activeRec = this._active.get(runId);
      const harvest = (activeRec && activeRec.harvest)
        || (this.store.getNode(runId, 'harvest', { includeOutputs: true }) || {}).output
        || null;
      const runOptions = (activeRec && activeRec.options) || (run.graph && run.graph.options) || {};
      const expanded = visionPlanToSubgraphPatch(check.payload, {
        planNodeId: targetNodeId,
        harvest,
        sizing: run.sizing,
        options: runOptions,
      });
      if (!expanded.ok) {
        throw Object.assign(
          new Error(`Static Preflight rejected vision_plan: ${expanded.message}\nFix this and call cg_submit_artifact again.`),
          { status: 422, code: expanded.code, errors: expanded.errors }
        );
      }
      if (activeRec && activeRec.engine) {
        const eng = activeRec.engine;
        const combinedNodes = [...eng.nodes.values(), ...expanded.subgraphPatch.nodes];
        const combinedEdges = [...eng.edges, ...(expanded.subgraphPatch.edges || [])];
        const preflight = validateGraphPreflight(
          { nodes: combinedNodes, edges: combinedEdges },
          {
            installedTools: eng.installedTools,
            resolveSeat: (n, ex) => {
              const st = eng.nodeState.get(n.id);
              if (st && st.seat) return { ok: true, seat: st.seat, requiresFileSpill: st.requiresFileSpill };
              return eng._resolveSeatForNode(n, ex);
            },
          }
        );
        if (!preflight.ok) {
          const summary = preflight.errors.slice(0, 6).map(e => `- [${e.code}] ${e.message}`).join('\n');
          throw Object.assign(
            new Error(`Static Preflight rejected vision_plan (${preflight.errors.length} issue(s)):\n${summary}\nFix these issues and call cg_submit_artifact again.`),
            { status: 422, code: preflight.errors[0].code, errors: preflight.errors }
          );
        }
      }
    }

    const rec = this.store.recordArtifact({
      runId,
      nodeId: targetNodeId,
      name: check.name,
      digest: check.digest,
      payload: check.payload,
    });
    return { ok: true, ...rec };
  }

  // ---- Shutdown & Multi-User Teardown ----------------------------------------

  async shutdown() {
    this._closed = true;
    const entries = [...this._active.entries()];
    this._active.clear();
    await Promise.allSettled(entries.map(async ([runId, rec]) => {
      try {
        if (rec.engine) {
          await rec.engine.shutdown();
          const snap = rec.engine.exportState();
          this.store.updateRun(runId, {
            status: snap.status,
            spentUsd: snap.spentUsd,
            snapshot: snap,
            errorText: snap.status === 'interrupted' ? 'Interrupted by server shutdown — resume to continue.' : null,
          });
          for (const ns of snap.nodeStates || []) {
            this.store.upsertNode(runId, {
              nodeId: ns.id,
              status: ns.status,
              errorText: ns.error || null,
            });
          }
        }
      } catch {}
    }));
  }

  stopUser(userId) {
    if (!userId) return 0;
    const uid = String(userId);
    let stopped = 0;
    for (const [runId, rec] of [...this._active.entries()]) {
      if (String(rec.runtimeCtx && rec.runtimeCtx.ownerId || '') === uid) {
        stopped++;
        rec.engine.cancel('User session stopped.').catch(() => {});
        this._active.delete(runId);
      }
    }
    return stopped;
  }

  close() {
    this._closed = true;
    for (const [, rec] of [...this._active.entries()]) {
      try { rec.engine.cancel('Manager closed.').catch(() => {}); } catch {}
    }
    this._active.clear();
  }

  // ---- Internal Orchestration Helpers ----------------------------------------

  _createActiveRecord({ runId, cwd, projectId, conversationId, goal, sizing, options, runtimeCtx }) {
    return {
      runId,
      cwd,
      projectId,
      conversationId,
      goal,
      sizing,
      options,
      runtimeCtx,
      engine: null,
      promise: null,
      harvest: null,
      projectMemoryText: '',
      visionPlan: null,
      mergeResult: null,
      latestCommit: null,
      latestVerifyReport: null,
      auditReport: null,
      sharedPrefixCache: new Map(), // cacheKey -> buildSharedPrefix result
      worktrees: new Map(),         // nodeId -> { worktreePath, baseCommit, repoRoot }
      nodeCommits: new Map(),       // nodeId -> { commit, ref, changedFiles, diffStat }
      repairRounds: 0,
      simplified: false,
    };
  }

  _launchActiveRun(activeRec, startFn) {
    this._active.set(activeRec.runId, activeRec);
    const p = Promise.resolve()
      .then(() => startFn())
      .then(async summary => {
        await this._finalizeRunSettled(activeRec, summary);
      })
      .catch(async err => {
        const msg = (err && err.message) || String(err || 'Compute graph failed.');
        this.store.updateRun(activeRec.runId, {
          status: 'failed',
          errorText: msg,
          finishedAt: nowIso(),
        });
        const r = this.store.getRun(activeRec.runId);
        this._emitRunEvent(r);
      })
      .finally(() => {
        const cur = this._active.get(activeRec.runId);
        if (cur === activeRec && (!activeRec.engine || activeRec.engine.status !== 'paused_gate')) {
          this._active.delete(activeRec.runId);
        }
      });
    activeRec.promise = p;
    return p;
  }

  waitForRun(runId) {
    const rec = this._active.get(runId);
    return rec && rec.promise ? rec.promise : Promise.resolve(this.getRunDetail(runId));
  }

  async _finalizeRunSettled(activeRec, summary) {
    const eng = activeRec.engine;
    const snap = eng ? eng.exportState() : null;
    const status = (summary && summary.status) || (eng && eng.status) || 'failed';
    const isTerminal = status === 'completed' || status === 'failed' || status === 'cancelled';

    const patch = {
      status,
      spentUsd: eng ? eng.spentUsd : 0,
      snapshot: snap,
      ...(isTerminal ? { finishedAt: nowIso() } : {}),
      ...(eng && eng.error ? { errorText: eng.error } : {}),
    };
    if (activeRec.visionPlan) patch.vision = activeRec.visionPlan;
    if (activeRec.mergeResult) patch.merge = activeRec.mergeResult;
    const presentSt = eng && eng.nodeState.get('present');
    if (presentSt && presentSt.output) patch.delivery = presentSt.output;

    const updated = this.store.updateRun(activeRec.runId, patch);
    this._emitRunEvent(updated);

    // Optional autoApply ONLY when explicitly requested AND verification passed
    if (status === 'completed' && activeRec.options.autoApply && updated && updated.merge && updated.merge.mergedCommit) {
      try {
        await this.applyRun(activeRec.runId, { hands: activeRec.runtimeCtx.hands });
      } catch (e) {
        const errRun = this.store.updateRun(activeRec.runId, {
          errorText: `Build verified, but auto-apply could not run cleanly: ${(e && e.message) || e}`,
        });
        this._emitRunEvent(errRun);
      }
    }

    // Prune scratch worktree directories on terminal status (git refs remain preserved for Apply!)
    if (isTerminal && activeRec.harvest && activeRec.harvest.isGit && activeRec.harvest.repoRoot) {
      const wtPaths = [...activeRec.worktrees.values()].map(w => w.worktreePath).filter(Boolean);
      if (wtPaths.length) {
        await activeRec.runtimeCtx.hands.call('cgWorktreePrune', [{
          repoRoot: activeRec.harvest.repoRoot,
          runId: activeRec.runId,
          worktreePaths: wtPaths,
        }], 60000).catch(() => {});
        activeRec.worktrees.clear();
      }
    }
  }

  _handleEngineEvent(activeRec, evt) {
    if (this._closed) return;
    const eng = activeRec.engine;
    const runId = activeRec.runId;
    const snap = eng ? eng.exportState() : null;

    if (evt.type === 'run_started' || evt.type === 'run_resumed') {
      const updated = this.store.updateRun(runId, {
        status: 'running',
        startedAt: this.store.getRun(runId)?.startedAt || nowIso(),
        errorText: null,
        snapshot: snap,
      });
      this._emitRunEvent(updated);
      return;
    }

    if (evt.type === 'subgraph_expanded') {
      const existingRun = this.store.getRun(runId);
      const updatedGraph = {
        ...(existingRun && existingRun.graph ? existingRun.graph : {}),
        nodes: [...eng.nodes.values()],
        edges: eng.edges,
      };
      for (const addedId of evt.addedNodeIds || []) {
        const def = eng.nodes.get(addedId);
        if (!def) continue;
        const nr = this.store.upsertNode(runId, {
          nodeId: def.id,
          title: def.title,
          kind: def.kind,
          role: def.role,
          status: 'pending',
        });
        this._emitNodeEvent(existingRun, nr);
      }
      const updated = this.store.updateRun(runId, { graph: updatedGraph, snapshot: snap });
      this._emitRunEvent(updated);
      return;
    }

    if (evt.type === 'gate_paused' || evt.type === 'gate_approved') {
      const st = evt.nodeId ? eng.nodeState.get(evt.nodeId) : null;
      const run = this.store.updateRun(runId, {
        status: eng.status,
        vision: activeRec.visionPlan || (st && st.output) || null,
        snapshot: snap,
      });
      if (st) {
        const nr = this.store.upsertNode(runId, {
          nodeId: st.id,
          status: st.status,
          outputDigest: st.outputDigest,
          output: st.output,
        });
        this._emitNodeEvent(run, nr);
      }
      this._emitRunEvent(run);
      return;
    }

    if (evt.nodeId) {
      const def = eng.nodes.get(evt.nodeId);
      const st = eng.nodeState.get(evt.nodeId);
      if (def && st) {
        const nr = this.store.upsertNode(runId, {
          nodeId: def.id,
          title: def.title,
          kind: def.kind,
          role: def.role,
          status: st.status,
          attempts: st.attempts,
          seat: st.seat,
          whyChosen: st.whyChosen,
          setupDigest: st.setupDigest,
          actionDigest: st.actionDigest,
          outputDigest: st.outputDigest,
          ...(st.output !== undefined ? { output: st.output } : {}),
          costUsd: st.costUsd,
          errorText: st.error || null,
          startedAt: st.startedAt ? new Date(st.startedAt).toISOString() : null,
          finishedAt: st.finishedAt ? new Date(st.finishedAt).toISOString() : null,
        });
        const run = this.store.updateRun(runId, {
          spentUsd: eng.spentUsd,
          snapshot: snap,
        });
        this._emitNodeEvent(run, nr);
        this._emitRunEvent(run);
      }
    }
  }

  _createWorktreeManager(activeRec) {
    return {
      allocate: async node => {
        const harvest = activeRec.harvest;
        if (!harvest || !harvest.isGit || !harvest.repoRoot || !harvest.headCommit) return null;
        const branchesFromMerge = Boolean(node.meta && node.meta.branchesFromMerge);
        const baseCommit = (branchesFromMerge && activeRec.latestCommit) || harvest.headCommit;
        const includeDirty = !branchesFromMerge && Boolean(harvest.dirty);

        const wt = await activeRec.runtimeCtx.hands.call('cgWorktreeCreate', [{
          repoRoot: harvest.repoRoot,
          runId: activeRec.runId,
          nodeId: node.id,
          baseCommit,
          includeDirty,
        }], 90000);

        const info = {
          worktreePath: wt.worktreePath,
          baseCommit: wt.baseCommit,
          repoRoot: harvest.repoRoot,
          refName: wt.refName,
        };
        activeRec.worktrees.set(node.id, info);
        return info;
      },

      release: async (worktreeInfo, nodeId) => {
        if (!worktreeInfo || !worktreeInfo.worktreePath) return;
        activeRec.worktrees.delete(nodeId);
        // Remove scratch working directory while keeping git refs intact for merge & Apply!
        await activeRec.runtimeCtx.hands.call('cgWorktreePrune', [{
          repoRoot: worktreeInfo.repoRoot,
          runId: activeRec.runId,
          worktreePaths: [worktreeInfo.worktreePath],
        }], 60000).catch(() => {});
      },
    };
  }

  // ---- Node Executor Dispatch (mechanical / agent / tool_less) ---------------

  async _executeNode(activeRec, execCtx) {
    const { node } = execCtx;
    if (node.kind === 'mechanical') {
      return this._executeMechanicalNode(activeRec, execCtx);
    }
    if (node.kind === 'tool_less') {
      return this._executeToolLessNode(activeRec, execCtx);
    }
    return this._executeAgentNode(activeRec, execCtx);
  }

  async _executeMechanicalNode(activeRec, { node }) {
    const { hands, loadProjectMemory } = activeRec.runtimeCtx;

    // 1. Ground-Truth Harvest (0 tokens)
    if (node.op === 'cgHarvestGroundTruth' || node.role === 'harvest') {
      const cwd = (node.meta && node.meta.cwd) || activeRec.cwd;
      const harvest = await hands.call('cgHarvestGroundTruth', [{ cwd }], 60000);
      activeRec.harvest = harvest;
      if (activeRec.engine) {
        if (Array.isArray(harvest.installedTools)) activeRec.engine.installedTools = harvest.installedTools;
        if (harvest.workspaceHash) activeRec.engine.repoTreeSha = harvest.workspaceHash;
      }
      if (typeof loadProjectMemory === 'function') {
        try {
          const part = await loadProjectMemory({
            cwd,
            projectId: activeRec.projectId,
            budgetChars: 60000,
            includeEvidence: false,
          });
          if (part && part.text) activeRec.projectMemoryText = String(part.text);
        } catch {}
      }
      return { output: harvest, costUsd: 0 };
    }

    // 2. Deterministic Git Merge of Disjoint Parallel Branches
    if (node.op === 'cgWorktreeMerge' || node.role === 'merge') {
      const harvest = activeRec.harvest;
      if (!harvest || !harvest.isGit || !harvest.repoRoot || !harvest.headCommit) {
        const res = { mergedCommit: null, hasChanges: false, changedFiles: [], diffStat: '' };
        activeRec.mergeResult = res;
        return { output: res, costUsd: 0 };
      }

      const writerIds = (node.meta && Array.isArray(node.meta.writerIds)) ? node.meta.writerIds : node.deps;
      const commits = [];
      for (const wid of writerIds) {
        const rec = activeRec.nodeCommits.get(wid);
        if (rec && rec.commit && rec.hasChanges !== false) {
          commits.push({ nodeId: wid, commit: rec.commit });
        }
      }
      if (!commits.length) {
        const res = {
          ok: true,
          repoRoot: harvest.repoRoot,
          baseCommit: harvest.headCommit,
          mergedCommit: harvest.headCommit,
          hasChanges: false,
          changedFiles: [],
          diffStat: '',
        };
        activeRec.mergeResult = res;
        activeRec.latestCommit = harvest.headCommit;
        return { output: res, costUsd: 0 };
      }

      const merged = await hands.call('cgWorktreeMerge', [{
        repoRoot: harvest.repoRoot,
        runId: activeRec.runId,
        baseCommit: harvest.headCommit,
        commits,
        targetId: 'merge',
      }], 180000);

      if (!merged.ok) {
        const confList = merged.conflictFiles || merged.conflicts || [];
        throw Object.assign(
          new Error(`Git merge conflict across parallel branches: ${confList.join(', ') || merged.stderr || merged.message || 'conflict'}`),
          { code: 'MERGE_CONFLICT', conflicts: confList, fatal: true }
        );
      }

      // Prune temporary merge worktree dir right away; `merged.headCommit` & refName are durable in git!
      if (merged.worktreePath) {
        await hands.call('cgWorktreePrune', [{
          repoRoot: harvest.repoRoot,
          runId: activeRec.runId,
          worktreePaths: [merged.worktreePath],
        }], 60000).catch(() => {});
      }

      const mergedCommit = merged.headCommit || merged.mergedCommit;
      const mergeSummary = {
        ok: true,
        repoRoot: harvest.repoRoot,
        baseCommit: harvest.headCommit,
        mergedCommit,
        refName: merged.refName,
        hasChanges: true,
        changedFiles: merged.changedFiles || [],
        diffStat: merged.diffStat || '',
      };
      activeRec.mergeResult = mergeSummary;
      activeRec.latestCommit = mergedCommit;
      this.store.updateRun(activeRec.runId, { merge: mergeSummary });
      return { output: mergeSummary, costUsd: 0 };
    }

    // 3. Deterministic Mechanical Verification Runner
    if (node.op === 'cgRunVerifier' || node.role === 'verify') {
      const checks = (node.meta && Array.isArray(node.meta.checks)) ? node.meta.checks : [];
      const harvest = activeRec.harvest;
      let verifyCwd = activeRec.cwd;
      let scratchWt = null;

      // In git repos, verify inside a fresh detached worktree at `latestCommit`
      // so checks test the exact committed integration/repair/simplify tree!
      if (harvest && harvest.isGit && harvest.repoRoot && activeRec.latestCommit) {
        scratchWt = await hands.call('cgWorktreeCreate', [{
          repoRoot: harvest.repoRoot,
          runId: activeRec.runId,
          nodeId: `${node.id}_sandbox`,
          baseCommit: activeRec.latestCommit,
          includeDirty: false,
        }], 90000);
        verifyCwd = scratchWt.worktreePath;
      }

      const checkResults = [];
      let allPassed = true;
      try {
        for (const ch of checks) {
          const timeoutSec = Number(ch.timeoutSec) || 180;
          const ipcTimeoutMs = Math.max(30000, (timeoutSec + 20) * 1000);
          const res = await hands.call('cgRunVerifier', [{
            cwd: verifyCwd,
            command: ch.command,
            timeoutSec,
          }], ipcTimeoutMs);
          if (!res.passed) allPassed = false;
          checkResults.push({
            id: ch.id,
            description: ch.description || '',
            command: ch.command,
            passed: Boolean(res.passed),
            exitCode: res.exitCode,
            timedOut: Boolean(res.timedOut),
            durationMs: res.durationMs || 0,
            stdoutTail: res.stdoutTail || '',
            stderrTail: res.stderrTail || '',
            combinedOutput: res.combinedOutput || '',
            evidence: res.passed
              ? `Exited 0 in ${res.durationMs || 0}ms.`
              : `Exited ${res.exitCode} (${res.timedOut ? 'timed out' : 'failed'}): ${(res.stderrTail || res.combinedOutput || '').slice(-800)}`,
          });
        }
      } finally {
        if (scratchWt && scratchWt.worktreePath && harvest && harvest.repoRoot) {
          await hands.call('cgWorktreePrune', [{
            repoRoot: harvest.repoRoot,
            runId: activeRec.runId,
            worktreePaths: [scratchWt.worktreePath],
          }], 60000).catch(() => {});
        }
      }

      const passedCount = checkResults.filter(c => c.passed).length;
      const report = {
        passed: allPassed,
        summary: `${passedCount}/${checkResults.length} mechanical check(s) passed.`,
        checks: checkResults,
      };
      activeRec.latestVerifyReport = report;
      this.store.recordArtifact({
        runId: activeRec.runId,
        nodeId: node.id,
        name: 'verification_report',
        payload: report,
      });

      const diffStats = activeRec.mergeResult
        ? {
            files: activeRec.mergeResult.changedFiles || [],
            filesChanged: (activeRec.mergeResult.changedFiles || []).length,
            linesChanged: parseDiffStatLines(activeRec.mergeResult.diffStat || ''),
          }
        : null;

      const next = verifyResultToSubgraphPatch(report, {
        verifyNodeId: node.id,
        visionPlan: activeRec.visionPlan,
        harvest,
        sizing: activeRec.sizing,
        round: (node.meta && node.meta.round) || 1,
        stage: (node.meta && node.meta.stage) || 'pre_simplify',
        diffStats,
        builderNodeIds: (node.meta && node.meta.writerIds) || [],
        options: activeRec.options,
      });

      if (!next.ok) {
        // Persist the failing report on the node BEFORE throwing Default-FAIL
        this.store.upsertNode(activeRec.runId, {
          nodeId: node.id,
          output: report,
          errorText: next.message,
        });
        throw Object.assign(new Error(next.message), { code: next.code, fatal: true, verifyReport: report });
      }

      if (next.action === 'repair') activeRec.repairRounds += 1;
      if (next.action === 'simplify') activeRec.simplified = true;

      return { output: report, subgraphPatch: next.subgraphPatch, costUsd: 0 };
    }

    throw Object.assign(new Error(`Unsupported mechanical node op "${node.op || node.role}".`), { fatal: true });
  }

  async _executeAgentNode(activeRec, { node, seat, inputs, worktreeId, signal }) {
    const { coordinator, hands, ownerId, ownerAccount, authorUser, onBeforeLaunch } = activeRec.runtimeCtx;
    const execCwd = (worktreeId && worktreeId.worktreePath) || activeRec.cwd;

    // 1. Build / reuse byte-canonical Shared Prefix
    const prefixKey = activeRec.visionPlan ? 'post_vision' : 'pre_vision';
    let sharedPrefix = activeRec.sharedPrefixCache.get(prefixKey);
    if (!sharedPrefix) {
      sharedPrefix = buildSharedPrefix({
        goal: activeRec.goal,
        projectMemory: activeRec.projectMemoryText,
        harvest: activeRec.harvest,
        visionPlan: activeRec.visionPlan,
      });
      activeRec.sharedPrefixCache.set(prefixKey, sharedPrefix);
    }

    // 2. Precision Target File Slice (exact repo ground truth)
    let targetFiles = [];
    const concretePaths = extractConcreteTargetFiles(node.writeAllowlist);
    if (concretePaths.length && execCwd) {
      try {
        const sliced = await hands.call('cgReadFileSlice', [{ cwd: execCwd, files: concretePaths }], 30000);
        if (sliced && Array.isArray(sliced.files)) {
          targetFiles = sliced.files.filter(f => f && !f.missing && !f.skipped && typeof f.content === 'string');
        }
      } catch {}
    }

    // Build clean upstream artifacts (for `audit`, enforce fresh context: ONLY contract + diff + verify report!)
    let upstreamArtifacts = {};
    if (node.role === 'audit') {
      upstreamArtifacts = {
        merge_diff: activeRec.mergeResult || {},
        verification_report: activeRec.latestVerifyReport || {},
      };
    } else if (inputs && typeof inputs === 'object') {
      for (const [k, v] of Object.entries(inputs)) {
        if (k === 'harvest' || k === 'vision_plan' || v === undefined) continue; // already in canonical shared prefix or failed optional quorum dep
        const upDef = activeRec.engine && activeRec.engine.nodes.get(k);
        if (upDef && upDef.role === 'propose' && v && typeof v === 'object') {
          const upSt = activeRec.engine.nodeState.get(k);
          const proposer = (upDef.meta && upDef.meta.proposerLabel)
            || (upSt && upSt.seat ? `${upSt.seat.harness} · ${upSt.seat.model}` : k);
          upstreamArtifacts[`${k} (${proposer})`] = v;
        } else {
          upstreamArtifacts[k] = v;
        }
      }
    }

    // 3. Compile Context Pack (enforcing harness byte caps, e.g. agy 186 KB)
    const spillRelPath = `.chattering-cg/${node.id}-context.md`;
    const pack = compileNodeContextPack({
      node,
      seat,
      sharedPrefix,
      targetFiles,
      upstreamArtifacts,
      outputArtifactName: node.outputArtifactName || null,
      outputSchema: node.outputSchema || null,
      spillFilePath: spillRelPath,
    });

    if ((pack.spilled || pack.mode === 'file_spill') && pack.spillContent) {
      await hands.call('cgSpillContextFile', [{
        cwd: execCwd,
        nodeId: node.id,
        filename: `${node.id}-context`,
        content: pack.spillContent,
      }], 30000);
    }

    // 4. Create real backing v2 Conversation so Trace Studio, approvals & checkpoints work verbatim
    const childConv = this.notebook.createConversation({
      title: `[Graph] ${node.title || node.id}`,
      cwd: execCwd,
      projectId: activeRec.projectId || '',
      ownerId,
      ownerAccount,
      meta: {
        computeGraph: {
          runId: activeRec.runId,
          nodeId: node.id,
          role: node.role,
          parentConversationId: activeRec.conversationId || null,
        },
      },
    });
    if (this.onConversationSynced) {
      try { this.onConversationSynced(childConv.id); } catch {}
    }

    const updatedNodeRow = this.store.upsertNode(activeRec.runId, {
      nodeId: node.id,
      childConversationId: childConv.id,
      contextManifest: pack.manifest,
    });
    this._emitNodeEvent(this.store.getRun(activeRec.runId), updatedNodeRow);

    const target = {
      agentId: seat.harness,
      accountId: seat.account || 'default',
      modelId: seat.model || null,
      modelLabel: seat.model || seat.harness,
      effort: seat.effort || 'normal',
    };

    if (typeof onBeforeLaunch === 'function') {
      await onBeforeLaunch({ target, conv: childConv, node });
    }

    // 5. Launch turn via AgentCoordinator (with Packet 0 flushIntervalMs + autoApproveReadTools + cgRunId/cgNodeId)
    const sent = await coordinator.sendMessage(childConv.id, {
      text: pack.promptText,
      targets: [target],
      accessMode: node.accessMode || 'full',
      authorUser,
      flushIntervalMs: 250,
      autoApproveReadTools: Boolean(node.autoApproveReadTools),
      cgRunId: activeRec.runId,
      cgNodeId: node.id,
    });

    const assistantNode = sent && Array.isArray(sent.assistantNodes) ? sent.assistantNodes[0] : null;
    if (!assistantNode || !assistantNode.id) {
      throw new Error(`Coordinator did not create an assistant node for graph node "${node.id}".`);
    }

    // 6. Wait for assistant node completion (wired cleanly to AbortSignal!)
    const finalNode = await this._waitForAssistantNode(childConv.id, assistantNode.id, {
      signal,
      coordinator,
      stopConversation: activeRec.runtimeCtx.stopConversation,
    });

    const costUsd = estimateNodeCostFromUsage(finalNode && finalNode.usage);
    if (!finalNode || finalNode.status !== 'completed') {
      const errText = (finalNode && finalNode.errorText) || `Backing conversation ended with status "${finalNode ? finalNode.status : 'unknown'}".`;
      if (RATE_LIMIT_RE.test(errText)) {
        throw Object.assign(new Error(errText), { code: 'RATE_LIMITED', retryAfterMs: 30000 });
      }
      throw new Error(errText);
    }

    // 7. Snapshot isolated worktree (mechanically enforcing writeAllowlist!)
    let snapshotInfo = null;
    if (worktreeId && worktreeId.worktreePath) {
      snapshotInfo = await hands.call('cgWorktreeSnapshot', [{
        repoRoot: worktreeId.repoRoot,
        worktreePath: worktreeId.worktreePath,
        baseCommit: worktreeId.baseCommit,
        runId: activeRec.runId,
        nodeId: node.id,
        writeAllowlist: node.writeAllowlist || [],
        label: node.title || node.id,
      }], 90000);

      if (snapshotInfo.allowlistViolation) {
        const bad = snapshotInfo.unauthorizedFiles || [];
        throw Object.assign(
          new Error(`Write allowlist violation in node "${node.id}": unauthorized file(s) modified: ${bad.join(', ')}`),
          { code: 'WRITE_ALLOWLIST_VIOLATION', violations: bad, fatal: true }
        );
      }

      activeRec.nodeCommits.set(node.id, {
        commit: snapshotInfo.headCommit,
        ref: snapshotInfo.refName,
        hasChanges: snapshotInfo.hasChanges,
        changedFiles: snapshotInfo.changedFiles || [],
        diffStat: snapshotInfo.diffStat || '',
      });
      this.store.upsertNode(activeRec.runId, {
        nodeId: node.id,
        worktreeRef: snapshotInfo.refName || null,
        worktreeCommit: snapshotInfo.headCommit || null,
      });

      // Repair & Simplify branch off the merged integration commit -> advance latestCommit!
      if (node.meta && node.meta.branchesFromMerge && snapshotInfo.headCommit) {
        activeRec.latestCommit = snapshotInfo.headCommit;
        if (activeRec.mergeResult) {
          const allFiles = [...new Set([...(activeRec.mergeResult.changedFiles || []), ...(snapshotInfo.changedFiles || [])])].sort();
          activeRec.mergeResult = {
            ...activeRec.mergeResult,
            mergedCommit: snapshotInfo.headCommit,
            refName: snapshotInfo.refName || activeRec.mergeResult.refName,
            changedFiles: allFiles,
            diffStat: snapshotInfo.diffStat || activeRec.mergeResult.diffStat,
          };
          this.store.updateRun(activeRec.runId, { merge: activeRec.mergeResult });
        }
      }
    }

    // 8. Extract structured output (prefer in-turn `cg_submit_artifact`, else deterministic JSON fallback)
    let outputVal = null;
    if (node.outputArtifactName) {
      const submitted = this.store.getLatestArtifact(activeRec.runId, node.id, node.outputArtifactName);
      if (submitted && submitted.payload !== undefined && submitted.payload !== null) {
        outputVal = submitted.payload;
      } else {
        const extracted = extractFallbackJsonArtifact(finalNode.text || '', {
          name: node.outputArtifactName,
          schema: node.outputSchema || null,
        });
        if (extracted.ok) {
          outputVal = extracted.payload;
          this.store.recordArtifact({
            runId: activeRec.runId,
            nodeId: node.id,
            name: node.outputArtifactName,
            digest: extracted.digest,
            payload: outputVal,
          });
        } else if (node.outputArtifactName === 'task_result' && snapshotInfo) {
          // Writer completed work in worktree cleanly but skipped calling `cg_submit_artifact`:
          // synthesize an honest factual task_result from observed worktree changes + final text!
          outputVal = {
            summary: String(finalNode.text || `Completed ${node.title || node.id}`).trim().slice(0, 2800) || `Completed ${node.id}`,
            files_changed: snapshotInfo.changedFiles || [],
            checks_run: [],
          };
        } else if (node.outputSchema) {
          throw Object.assign(
            new Error(`Node "${node.id}" finished without submitting a valid "${node.outputArtifactName}" artifact: ${extracted.message}`),
            { code: 'MISSING_REQUIRED_ARTIFACT' }
          );
        }
      }
    } else {
      outputVal = { text: finalNode.text || '', childConversationId: childConv.id };
    }

    // 9. Monadic subgraph expansion for `vision_plan`
    if (node.id === 'vision_plan' || node.role === 'plan') {
      activeRec.visionPlan = outputVal;
      this.store.updateRun(activeRec.runId, { vision: outputVal });
      const expanded = visionPlanToSubgraphPatch(outputVal, {
        planNodeId: node.id,
        harvest: activeRec.harvest,
        sizing: activeRec.sizing,
        options: activeRec.options,
      });
      if (!expanded.ok) {
        throw Object.assign(new Error(expanded.message), { code: expanded.code, errors: expanded.errors });
      }
      return { output: outputVal, subgraphPatch: expanded.subgraphPatch, costUsd };
    }

    if (node.role === 'audit') {
      activeRec.auditReport = outputVal;
    }

    return { output: outputVal, costUsd };
  }

  async _executeToolLessNode(activeRec, { node, signal }) {
    const programName = (node.meta && node.meta.programName) || node.programName || 'cg_present';
    const eng = activeRec.engine;

    const taskResults = {};
    const seatsUsed = [];
    if (eng) {
      for (const [id, st] of eng.nodeState.entries()) {
        if (st.seat && st.seat.harness) {
          const label = `${st.seat.harness}/${st.seat.model || 'default'}`;
          if (!seatsUsed.includes(label)) seatsUsed.push(label);
        }
        const def = eng.nodes.get(id);
        if (def && (def.role === 'implement' || def.role === 'simplify') && st.output) {
          taskResults[id] = st.output;
        }
      }
    }

    const inputs = formatDeliveryBriefInputs({
      goal: activeRec.goal,
      visionPlan: activeRec.visionPlan,
      mergeResult: activeRec.mergeResult,
      taskResults,
      verifyReport: activeRec.latestVerifyReport,
      auditReport: activeRec.auditReport,
      runStats: {
        sizing: activeRec.sizing,
        durationMs: eng && eng.startedAt ? Math.max(0, Date.now() - eng.startedAt) : 0,
        spentUsd: eng ? eng.spentUsd : 0,
        seatsUsed,
        repairRounds: activeRec.repairRounds,
        simplified: activeRec.simplified,
      },
    });

    if (typeof activeRec.runtimeCtx.runAiProgram === 'function') {
      const res = await activeRec.runtimeCtx.runAiProgram(programName, inputs, {
        signal,
        caller: {
          conversation: activeRec.conversationId ? 'v2:' + activeRec.conversationId : undefined,
          purpose: programName,
        },
      });
      const outputs = res && res.outputs ? res.outputs : res;
      this.store.recordArtifact({
        runId: activeRec.runId,
        nodeId: node.id,
        name: 'delivery_brief',
        payload: outputs,
      });
      return { output: outputs, costUsd: estimateNodeCostFromUsage(res && res.response && res.response.usage) };
    }

    // Honest deterministic fallback when `ai-programs.js` is not wired (e.g. standalone v2)
    const fallback = buildDeterministicDeliveryFallback({
      goal: activeRec.goal,
      visionPlan: activeRec.visionPlan,
      mergeResult: activeRec.mergeResult,
      verifyReport: activeRec.latestVerifyReport,
      auditReport: activeRec.auditReport,
    });
    this.store.recordArtifact({
      runId: activeRec.runId,
      nodeId: node.id,
      name: 'delivery_brief',
      payload: fallback,
    });
    return { output: fallback, costUsd: 0 };
  }

  _waitForAssistantNode(convId, nodeId, { signal, coordinator, stopConversation }) {
    const existing = this.notebook.getNode(nodeId);
    if (existing && TERMINAL_CONV_NODE_STATUSES.has(existing.status)) {
      return Promise.resolve(existing);
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        if (unsub) unsub();
        if (signal) signal.removeEventListener('abort', onAbort);
      };
      const done = node => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(node);
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        const stopper = typeof stopConversation === 'function'
          ? stopConversation
          : (cid => coordinator.stopConversation(cid));
        Promise.resolve(stopper(convId)).catch(() => {});
        const err = new Error('Graph node aborted.');
        err.code = 'ABORTED';
        reject(err);
      };

      const unsub = this.notebook.onEvent(evt => {
        if (!evt || evt.conversationId !== convId) return;
        if (evt.type !== 'node_status' && evt.type !== 'node_updated') return;
        const n = evt.payload && evt.payload.node;
        if (!n || n.id !== nodeId) return;
        if (TERMINAL_CONV_NODE_STATUSES.has(n.status)) {
          done(this.notebook.getNode(nodeId) || n);
        }
      });

      if (signal) {
        if (signal.aborted) { onAbort(); return; }
        signal.addEventListener('abort', onAbort, { once: true });
      }

      // Guard against race where node settled between initial check and subscribing
      const recheck = this.notebook.getNode(nodeId);
      if (recheck && TERMINAL_CONV_NODE_STATUSES.has(recheck.status)) {
        done(recheck);
      }
    });
  }
}

function parseDiffStatLines(diffStat = '') {
  const s = String(diffStat || '');
  const ins = Number((/(\d+)\s+insertion/.exec(s) || [])[1] || 0);
  const del = Number((/(\d+)\s+deletion/.exec(s) || [])[1] || 0);
  return ins + del;
}

module.exports = {
  ComputeGraphManager,
  normalizeDescriptors,
  normalizePlanLimitsForRouter,
  buildDeterministicDeliveryFallback,
};
