'use strict';
// Universal Cross-Harness Delegation Manager for Chattering v2.
//
// Zero direct `fs` or `child_process` calls (100% disk-ratchet clean, design/106).
// Allows ANY harness (Antigravity, Claude Code, Codex, Pi, Muse) to spawn,
// steer, inspect, wait on, control, and review delegated subagent conversations
// on ANY other harness (or itself) — all stored as first-class conversations in
// MasterNotebook with a single unified, explorable delegation graph.

const { ACCESS_IDS, EFFORT_IDS, mapNativeToUnifiedEffort, providerErrorText } = require('../protocol/schema.js');

const MAX_DELEGATION_DEPTH = 16;
const MAX_TREE_DELEGATIONS = 64;
const DEFAULT_WAIT_MS = 10 * 60 * 1000;
const MAX_WAIT_MS = 30 * 60 * 1000;
const PROGRESS_BROADCAST_MS = 700;

const ACCESS_RANK = Object.freeze({ look: 0, ask: 1, full: 2 });
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled', 'incomplete']);

const AGENT_ALIASES = Object.freeze({
  agy: 'agy',
  antigravity: 'agy',
  'antigravity-cli': 'agy',
  claude: 'claude',
  'claude-code': 'claude',
  claudecode: 'claude',
  codex: 'codex',
  'openai-codex': 'codex',
  pi: 'pi',
  muse: 'muse',
  'muse-code': 'muse',
  musecode: 'muse',
});

function normalizeAgentId(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  return AGENT_ALIASES[s] || s;
}

function normalizeEffort(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return 'normal';
  if (EFFORT_IDS.has(s)) return s;
  return mapNativeToUnifiedEffort(s);
}

function normalizeAccessMode(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  if (s === 'read' || s === 'readonly' || s === 'read-only' || s === 'just look' || s === 'just_look') return 'look';
  if (s === 'approve' || s === 'confirm' || s === 'ask me first') return 'ask';
  if (s === 'write' || s === 'yolo' || s === 'full access') return 'full';
  return ACCESS_IDS.has(s) ? s : '';
}

function summarizeChildResult(text, maxChars = 4000) {
  const s = String(text || '').trim();
  if (!s) return null;
  return s.length > maxChars ? s.slice(0, maxChars - 1) + '…' : s;
}

function buildDelegatedPrompt({ prompt, title, role, parentTitle, parentAgentId, delegationId, depth, cwd }) {
  const header = [
    '<!-- chattering-delegation -->',
    `You are running as a delegated subagent in Chattering (delegation ${delegationId}, depth ${depth}).`,
    parentTitle ? `Parent conversation: "${parentTitle}"${parentAgentId ? ` (${parentAgentId})` : ''}.` : null,
    role ? `Assigned role: ${role}.` : null,
    title ? `Task title: ${title}.` : null,
    cwd ? `Working directory: ${cwd}.` : null,
    'Focus on completing the assigned brief thoroughly and report your findings, exact file paths changed, commands/tests run, and any remaining uncertainties clearly.',
    'Completion requests parent review; do not claim human approval.',
    '<!-- /chattering-delegation -->',
  ].filter(Boolean).join('\n');
  return `${header}\n\n${String(prompt || '').trim()}`;
}

class DelegationManager {
  constructor({ notebook, onConversationSynced = null } = {}) {
    this.notebook = notebook;
    this.onConversationSynced = onConversationSynced;
    this._waiters = new Set(); // { check() }
    this._lastProgressEmit = new Map(); // delegationId -> ts
    this._unsub = notebook.onEvent(evt => this._handleNotebookEvent(evt));
  }

  close() {
    if (this._unsub) {
      this._unsub();
      this._unsub = null;
    }
    for (const w of [...this._waiters]) {
      try { w.abort('Server shutting down.'); } catch {}
    }
    this._waiters.clear();
  }

  _notifySynced(convId) {
    if (typeof this.onConversationSynced === 'function' && convId) {
      try { this.onConversationSynced(convId); } catch {}
    }
  }

  _handleNotebookEvent(evt) {
    if (!evt || !evt.conversationId) return;
    if (evt.type === 'delegation_created' || evt.type === 'delegation_updated') {
      this._wakeWaiters();
      return;
    }
    const del = this.notebook.getDelegationByChild(evt.conversationId);
    if (!del) return;

    const p = evt.payload || {};
    if (evt.type === 'node_status' && p.node && (p.node.kind === 'assistant' || p.node.kind === 'merge')) {
      const n = p.node;
      const nextStatus = del.cancelRequested && n.status === 'failed' ? 'cancelled' : n.status;
      const patch = {
        childNodeId: n.id,
        status: nextStatus,
        ...(n.modelId ? { modelId: n.modelId } : {}),
        ...(n.modelLabel ? { modelLabel: n.modelLabel } : {}),
      };
      if (n.text && n.text.trim()) {
        patch.resultSummary = summarizeChildResult(n.text);
      }
      if (n.errorText) {
        patch.errorText = providerErrorText(n.errorText);
      } else if (nextStatus === 'completed') {
        patch.errorText = null;
      }
      this.notebook.updateDelegation(del.id, patch);
      this._notifySynced(del.rootConversationId);
      if (del.parentConversationId !== del.rootConversationId) this._notifySynced(del.parentConversationId);
      this._wakeWaiters();
      return;
    }

    if (evt.type === 'approval_requested' && p.approval) {
      if (del.status !== 'waiting_approval' && !TERMINAL_STATUSES.has(del.status)) {
        this.notebook.updateDelegation(del.id, { status: 'waiting_approval' });
      } else {
        this.notebook.updateDelegation(del.id, {});
      }
      this._wakeWaiters();
      return;
    }

    if (evt.type === 'approval_resolved' && p.approval) {
      const pending = this.notebook.listApprovals(del.childConversationId).filter(a => a.state === 'pending');
      if (pending.length === 0 && del.status === 'waiting_approval') {
        this.notebook.updateDelegation(del.id, { status: 'running' });
      }
      this._wakeWaiters();
      return;
    }

    if (evt.type === 'node_updated' && p.node && (p.node.kind === 'assistant' || p.node.kind === 'merge')) {
      const now = Date.now();
      const prev = this._lastProgressEmit.get(del.id) || 0;
      if (now - prev >= PROGRESS_BROADCAST_MS) {
        this._lastProgressEmit.set(del.id, now);
        this.notebook.updateDelegation(del.id, {
          childNodeId: p.node.id,
          ...(p.node.text && p.node.text.trim() ? { resultSummary: summarizeChildResult(p.node.text, 600) } : {}),
        });
      }
    }
  }

  _wakeWaiters() {
    for (const w of [...this._waiters]) {
      try { w.check(); } catch {}
    }
  }

  // Resolve parent conversation from explicit conversationId, session key (`v2:<id>`),
  // or native session id/path (e.g. Antigravity `_meta["antigravity.google/conversation_id"]`).
  resolveParentConversation({ parentConversationId = null, session = null, nativeSessionId = null } = {}) {
    if (parentConversationId) {
      const direct = this.notebook.getConversation(String(parentConversationId).replace(/^v2:/, ''));
      if (direct) return direct;
    }
    const rawSess = String(session || '').trim();
    if (rawSess.startsWith('v2:')) {
      const byKey = this.notebook.getConversation(rawSess.slice(3));
      if (byKey) return byKey;
    }
    if (nativeSessionId) {
      const byNativeId = this.notebook.findConversationByNativeSession({ sessionId: String(nativeSessionId) });
      if (byNativeId) return byNativeId;
    }
    if (rawSess) {
      const byPath = this.notebook.findConversationByNativeSession({ sessionPath: rawSess });
      if (byPath) return byPath;
    }
    return null;
  }

  async listAvailableAgents(coordinator, { cwd = null, refresh = false } = {}) {
    const connections = await coordinator.discover({ cwd, refresh });
    return (Array.isArray(connections) ? connections : []).map(c => ({
      agentId: c.agentId,
      account: c.account || 'default',
      accountLabel: c.accountLabel || c.agentId,
      available: !!c.available,
      unavailableReason: c.unavailableReason || null,
      defaultModelId: c.defaultModelId || null,
      capabilities: c.capabilities ? {
        look: c.capabilities.look ? c.capabilities.look.state : 'unknown',
        ask: c.capabilities.ask ? c.capabilities.ask.state : 'unknown',
        full: c.capabilities.full ? c.capabilities.full.state : 'unknown',
        steer: c.capabilities.steer ? c.capabilities.steer.state : 'unknown',
      } : {},
      models: (Array.isArray(c.models) ? c.models : []).slice(0, 60).map(m => ({
        id: m.id,
        label: m.label || m.id,
        ...(m.effortLevels ? { effortLevels: m.effortLevels } : {}),
      })),
    }));
  }

  async resolveTarget(coordinator, {
    cwd = '',
    agentId = '',
    accountId = 'default',
    modelId = null,
    effort = 'normal',
    accessMode = 'full',
    parentNode = null,
  } = {}) {
    let connections = Array.isArray(coordinator.catalogCache) && coordinator.catalogCache.length
      ? coordinator.catalogCache
      : await coordinator.discover({ cwd }).catch(() => []);
    if (!Array.isArray(connections)) connections = [];

    let wantedAgent = normalizeAgentId(agentId);
    const wantedAccount = String(accountId || 'default').trim() || 'default';
    const wantedModel = modelId != null && String(modelId).trim() ? String(modelId).trim() : null;

    // If agent omitted but model matches a specific discovered harness uniquely, infer it.
    if (!wantedAgent && wantedModel) {
      const matchingConns = connections.filter(c => c && c.available && Array.isArray(c.models) && c.models.some(m =>
        m && (m.id === wantedModel || m.modelId === wantedModel || String(m.label || '').toLowerCase() === wantedModel.toLowerCase())
      ));
      if (matchingConns.length === 1) {
        wantedAgent = matchingConns[0].agentId;
      }
    }

    if (!wantedAgent) {
      wantedAgent = (parentNode && parentNode.agentId)
        || (connections.find(c => c && c.available) || {}).agentId
        || 'pi';
    }

    let conn = connections.find(c => c && c.agentId === wantedAgent && (c.account || 'default') === wantedAccount)
      || connections.find(c => c && c.agentId === wantedAgent && c.available)
      || connections.find(c => c && c.agentId === wantedAgent)
      || null;

    if (!conn && connections.length > 0) {
      const known = [...new Set(connections.filter(c => c && c.available).map(c => c.agentId))];
      throw Object.assign(
        new Error(`Unknown or unavailable agent "${wantedAgent}". Available agents: ${known.join(', ') || 'none'}.`),
        { status: 400, code: 'UNKNOWN_AGENT' }
      );
    }

    if (conn && !conn.available) {
      throw Object.assign(
        new Error(`${conn.accountLabel || wantedAgent} is not available: ${conn.unavailableReason || 'unavailable'}`),
        { status: 409, code: 'AGENT_UNAVAILABLE' }
      );
    }

    if (conn && conn.capabilities && conn.capabilities[accessMode] && conn.capabilities[accessMode].state !== 'supported') {
      throw Object.assign(
        new Error(`${conn.accountLabel || wantedAgent} does not support access_mode="${accessMode}": ${conn.capabilities[accessMode].reason}`),
        { status: 409, code: 'CAPABILITY_UNSUPPORTED' }
      );
    }

    let resolvedModelId = wantedModel;
    let resolvedModelLabel = wantedModel;
    const models = conn && Array.isArray(conn.models) ? conn.models : [];

    if (wantedModel && models.length) {
      const low = wantedModel.toLowerCase();
      const matched = models.find(m => m && m.id === wantedModel)
        || models.find(m => m && m.modelId === wantedModel)
        || models.find(m => m && String(m.label || '').toLowerCase() === low)
        || models.find(m => m && (String(m.id || '').toLowerCase().includes(low) || String(m.label || '').toLowerCase().includes(low)));
      if (matched) {
        resolvedModelId = matched.id;
        resolvedModelLabel = matched.label || matched.id;
      }
    } else if (!wantedModel) {
      if (parentNode && parentNode.agentId === wantedAgent && parentNode.modelId) {
        resolvedModelId = parentNode.modelId;
        resolvedModelLabel = parentNode.modelLabel || parentNode.modelId;
      } else if (conn && conn.defaultModelId) {
        resolvedModelId = conn.defaultModelId;
        const m = models.find(x => x && x.id === conn.defaultModelId);
        resolvedModelLabel = (m && m.label) || conn.defaultModelId;
      } else if (models[0]) {
        resolvedModelId = models[0].id;
        resolvedModelLabel = models[0].label || models[0].id;
      }
    }

    const eff = normalizeEffort(effort);
    return {
      agentId: wantedAgent,
      accountId: (conn && conn.account) || wantedAccount,
      modelId: resolvedModelId || null,
      modelLabel: resolvedModelLabel || (conn && conn.accountLabel) || wantedAgent,
      effort: eff,
    };
  }

  async spawnDelegation({
    parentConversationId,
    parentNodeId = null,
    parentToolCallId = null,
    parentAgentId = '',
    parentAccessMode = '',
    title,
    role = '',
    prompt,
    agentId = '',
    accountId = 'default',
    modelId = null,
    effort = 'normal',
    accessMode = '',
    cwd = '',
    projectId = '',
    modeKey = '',
    wait = false,
    timeoutMs = DEFAULT_WAIT_MS,
    signal = null,
    coordinator,
    ownerId = '',
    ownerAccount = '',
    authorUser = null,
    onBeforeLaunch = null,
  }) {
    const parentConv = this.notebook.getConversation(parentConversationId);
    if (!parentConv) {
      throw Object.assign(new Error('Parent conversation not found.'), { status: 404 });
    }
    const cleanPrompt = String(prompt || '').trim();
    if (!cleanPrompt) {
      throw Object.assign(new Error('Delegation prompt is required.'), { status: 400 });
    }
    const cleanTitle = String(title || role || cleanPrompt.replace(/\s+/g, ' ').slice(0, 64)).trim().slice(0, 140) || 'Delegated task';
    const cleanRole = String(role || '').trim().slice(0, 100);

    // Check pause / cancel gate on ancestor delegation chain
    const gate = this.notebook.isDelegationGateBlocked(parentConv.id);
    if (gate.blocked) {
      throw Object.assign(
        new Error(`Cannot spawn new delegated subagent: ancestor delegation "${gate.by.title}" (${gate.by.id}) is ${gate.reason}.`),
        { status: 409, code: gate.reason === 'cancelled' ? 'SUBTREE_CANCELLED' : 'SUBTREE_PAUSED' }
      );
    }

    const parentDelegation = this.notebook.getDelegationByChild(parentConv.id);
    const rootConversationId = parentDelegation ? parentDelegation.rootConversationId : parentConv.id;
    const depth = parentDelegation ? parentDelegation.depth + 1 : 1;

    if (depth > MAX_DELEGATION_DEPTH) {
      throw Object.assign(
        new Error(`Maximum delegation nesting depth (${MAX_DELEGATION_DEPTH}) reached.`),
        { status: 400, code: 'MAX_DEPTH_EXCEEDED' }
      );
    }

    const existingTree = this.notebook.listDelegationsForRoot(rootConversationId);
    if (existingTree.length >= MAX_TREE_DELEGATIONS) {
      throw Object.assign(
        new Error(`Delegation graph limit (${MAX_TREE_DELEGATIONS} subagents per root conversation) reached.`),
        { status: 429, code: 'MAX_DELEGATIONS_EXCEEDED' }
      );
    }

    // Resolve parent node (prefer explicit -> active running node -> conversation head)
    let anchorNode = parentNodeId ? this.notebook.getNode(parentNodeId) : null;
    if (anchorNode && anchorNode.conversationId !== parentConv.id) anchorNode = null;
    if (!anchorNode && typeof coordinator.getActiveNodeForConversation === 'function') {
      anchorNode = coordinator.getActiveNodeForConversation(parentConv.id);
    }
    if (!anchorNode && parentConv.headNodeId) {
      anchorNode = this.notebook.getNode(parentConv.headNodeId);
    }

    // Enforce access-mode non-escalation ceiling: look (0) < ask (1) < full (2)
    const ceiling = normalizeAccessMode(parentAccessMode)
      || normalizeAccessMode(anchorNode && anchorNode.accessMode)
      || normalizeAccessMode(parentDelegation && parentDelegation.accessMode)
      || 'full';
    const requestedAccess = normalizeAccessMode(accessMode);
    if (accessMode && !requestedAccess) {
      throw Object.assign(new Error(`Invalid access_mode "${accessMode}". Use "look", "ask", or "full".`), { status: 400 });
    }
    const effectiveAccess = requestedAccess || ceiling;
    if (ACCESS_RANK[effectiveAccess] > ACCESS_RANK[ceiling]) {
      throw Object.assign(
        new Error(`Cannot delegate with access_mode="${effectiveAccess}" when parent is restricted to "${ceiling}".`),
        { status: 403, code: 'ACCESS_ESCALATION_DENIED' }
      );
    }

    const effectiveCwd = String(cwd || parentConv.cwd || '').trim();
    const effectiveProject = String(projectId || parentConv.projectId || '').trim();
    const resolvedParentAgent = normalizeAgentId(parentAgentId) || (anchorNode && anchorNode.agentId) || '';

    const target = await this.resolveTarget(coordinator, {
      cwd: effectiveCwd,
      agentId,
      accountId,
      modelId,
      effort,
      accessMode: effectiveAccess,
      parentNode: anchorNode,
    });

    if (typeof onBeforeLaunch === 'function') {
      await onBeforeLaunch({ target, cwd: effectiveCwd, accessMode: effectiveAccess, parentConv });
    }

    // Create first-class child conversation in MasterNotebook
    const childConv = this.notebook.createConversation({
      title: cleanTitle,
      cwd: effectiveCwd,
      projectId: effectiveProject,
      sourceOrigin: 'v2',
      ownerId: ownerId || parentConv.ownerId || '',
      ownerAccount: ownerAccount || parentConv.ownerAccount || '',
      modeKey: String(modeKey || ''),
      meta: {
        delegation: {
          rootConversationId,
          parentConversationId: parentConv.id,
          parentNodeId: anchorNode ? anchorNode.id : null,
          parentTitle: parentConv.title,
          parentAgentId: resolvedParentAgent,
          role: cleanRole,
          depth,
        },
      },
    });

    const delegation = this.notebook.createDelegation({
      rootConversationId,
      parentConversationId: parentConv.id,
      parentNodeId: anchorNode ? anchorNode.id : null,
      parentToolCallId: parentToolCallId ? String(parentToolCallId) : null,
      parentDelegationId: parentDelegation ? parentDelegation.id : null,
      childConversationId: childConv.id,
      depth,
      title: cleanTitle,
      role: cleanRole,
      prompt: cleanPrompt,
      parentAgentId: resolvedParentAgent,
      agentId: target.agentId,
      accountId: target.accountId,
      modelId: target.modelId,
      modelLabel: target.modelLabel,
      effort: target.effort,
      accessMode: effectiveAccess,
      cwd: effectiveCwd,
      status: 'running',
    });

    // Stamp delegationId onto child conversation meta for zero-lookup banner rendering
    this.notebook.updateConversation(childConv.id, {
      meta: {
        delegation: {
          ...(childConv.meta && childConv.meta.delegation),
          delegationId: delegation.id,
        },
      },
    });

    const wrappedPrompt = buildDelegatedPrompt({
      prompt: cleanPrompt,
      title: cleanTitle,
      role: cleanRole,
      parentTitle: parentConv.title,
      parentAgentId: resolvedParentAgent,
      delegationId: delegation.id,
      depth,
      cwd: effectiveCwd,
    });

    let sendRes;
    try {
      sendRes = await coordinator.sendMessage(childConv.id, {
        text: wrappedPrompt,
        accessMode: effectiveAccess,
        targets: [target],
        modeKey: String(modeKey || ''),
        authorUser,
      });
    } catch (err) {
      this.notebook.updateDelegation(delegation.id, {
        status: 'failed',
        errorText: providerErrorText((err && err.message) || String(err)),
      });
      throw err;
    }

    const firstAsst = sendRes && Array.isArray(sendRes.assistantNodes) ? sendRes.assistantNodes[0] : null;
    if (firstAsst) {
      this.notebook.updateDelegation(delegation.id, { childNodeId: firstAsst.id });
    }
    this._notifySynced(childConv.id);
    this._notifySynced(parentConv.id);

    if (wait) {
      const waitRes = await this.waitForDelegations({
        ids: [delegation.id],
        mode: 'all',
        timeoutMs,
        signal,
      });
      const finalDel = this.notebook.getDelegation(delegation.id);
      const enriched = this.notebook._enrichDelegationStats(finalDel);
      return {
        delegation: enriched,
        childConversation: this.notebook.getConversation(childConv.id),
        waited: true,
        timedOut: !!waitRes.timedOut,
      };
    }

    const freshDel = this.notebook._enrichDelegationStats(this.notebook.getDelegation(delegation.id));
    return {
      delegation: freshDel,
      childConversation: this.notebook.getConversation(childConv.id),
      waited: false,
      timedOut: false,
    };
  }

  async sendToDelegation(delegationId, {
    message,
    agentId = '',
    accountId = '',
    modelId = null,
    effort = '',
    accessMode = '',
    wait = false,
    timeoutMs = DEFAULT_WAIT_MS,
    signal = null,
    coordinator,
    authorUser = null,
    onBeforeLaunch = null,
  }) {
    const del = this.notebook.getDelegation(delegationId);
    if (!del) throw Object.assign(new Error('Delegation not found.'), { status: 404 });
    if (del.cancelRequested) {
      throw Object.assign(new Error('This delegation was cancelled and cannot receive new turns.'), { status: 409 });
    }
    const text = String(message || '').trim();
    if (!text) throw Object.assign(new Error('Follow-up message is required.'), { status: 400 });

    const ceiling = normalizeAccessMode(del.accessMode) || 'full';
    const requestedAccess = normalizeAccessMode(accessMode);
    const effectiveAccess = requestedAccess || ceiling;
    if (ACCESS_RANK[effectiveAccess] > ACCESS_RANK[ceiling]) {
      throw Object.assign(
        new Error(`Cannot escalate access_mode to "${effectiveAccess}" (delegation ceiling is "${ceiling}").`),
        { status: 403 }
      );
    }

    const childConv = this.notebook.getConversation(del.childConversationId);
    if (!childConv) throw Object.assign(new Error('Child conversation not found.'), { status: 404 });

    const target = await this.resolveTarget(coordinator, {
      cwd: childConv.cwd || del.cwd,
      agentId: agentId || del.agentId,
      accountId: accountId || del.accountId,
      modelId: modelId || del.modelId,
      effort: effort || del.effort,
      accessMode: effectiveAccess,
    });

    if (typeof onBeforeLaunch === 'function') {
      await onBeforeLaunch({ target, cwd: childConv.cwd || del.cwd, accessMode: effectiveAccess, childConv });
    }

    this.notebook.updateDelegation(del.id, {
      status: 'running',
      errorText: null,
      finishedAt: null,
      review: 'unreviewed',
    });

    const sendRes = await coordinator.sendMessage(childConv.id, {
      text,
      accessMode: effectiveAccess,
      targets: [target],
      authorUser,
    });
    const firstAsst = sendRes && Array.isArray(sendRes.assistantNodes) ? sendRes.assistantNodes[0] : null;
    if (firstAsst) {
      this.notebook.updateDelegation(del.id, { childNodeId: firstAsst.id });
    }

    if (wait) {
      const waitRes = await this.waitForDelegations({
        ids: [del.id],
        mode: 'all',
        timeoutMs,
        signal,
      });
      return {
        delegation: this.notebook._enrichDelegationStats(this.notebook.getDelegation(del.id)),
        waited: true,
        timedOut: !!waitRes.timedOut,
      };
    }

    return {
      delegation: this.notebook._enrichDelegationStats(this.notebook.getDelegation(del.id)),
      waited: false,
      timedOut: false,
    };
  }

  waitForDelegations({
    ids = [],
    parentConversationId = null,
    mode = 'all',
    timeoutMs = DEFAULT_WAIT_MS,
    signal = null,
  } = {}) {
    let targetIds = Array.isArray(ids) ? ids.map(String).filter(Boolean) : [];
    if (!targetIds.length && parentConversationId) {
      const kids = this.notebook.listDelegationsForParent(parentConversationId);
      const active = kids.filter(k => !TERMINAL_STATUSES.has(k.status));
      targetIds = (active.length ? active : kids).map(k => k.id);
    }
    if (!targetIds.length) {
      return Promise.resolve({ delegations: [], timedOut: false, aborted: false });
    }

    const clampedTimeout = Math.max(100, Math.min(MAX_WAIT_MS, Number(timeoutMs) || DEFAULT_WAIT_MS));
    const waitAny = String(mode || 'all').toLowerCase() === 'any';

    const readAll = () => targetIds.map(id => this.notebook.getDelegation(id)).filter(Boolean);
    const isSatisfied = rows => {
      if (!rows.length) return true;
      if (waitAny) return rows.some(r => TERMINAL_STATUSES.has(r.status));
      return rows.every(r => TERMINAL_STATUSES.has(r.status));
    };

    const initial = readAll();
    if (isSatisfied(initial)) {
      return Promise.resolve({
        delegations: initial.map(d => this.notebook._enrichDelegationStats(d)),
        timedOut: false,
        aborted: false,
      });
    }

    return new Promise(resolve => {
      let settled = false;
      let timer = null;

      const finish = ({ timedOut = false, aborted = false } = {}) => {
        if (settled) return;
        settled = true;
        if (timer) { clearTimeout(timer); timer = null; }
        this._waiters.delete(waiter);
        if (signal && onAbort) {
          try { signal.removeEventListener('abort', onAbort); } catch {}
        }
        const rows = readAll().map(d => this.notebook._enrichDelegationStats(d));
        resolve({ delegations: rows, timedOut, aborted });
      };

      const waiter = {
        check: () => {
          const rows = readAll();
          if (isSatisfied(rows)) finish({ timedOut: false, aborted: false });
        },
        abort: () => finish({ timedOut: false, aborted: true }),
      };

      const onAbort = () => finish({ timedOut: false, aborted: true });
      if (signal) {
        if (signal.aborted) return finish({ timedOut: false, aborted: true });
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this._waiters.add(waiter);
      timer = setTimeout(() => finish({ timedOut: true, aborted: false }), clampedTimeout);
      if (timer.unref) timer.unref();
    });
  }

  readDelegationTranscript(delegationId, { includeTools = true, tail = 20, maxChars = 40000 } = {}) {
    const del = this.notebook.getDelegation(delegationId);
    if (!del) throw Object.assign(new Error('Delegation not found.'), { status: 404 });
    const conv = this.notebook.getConversation(del.childConversationId);
    if (!conv) throw Object.assign(new Error('Child conversation not found.'), { status: 404 });

    const allNodes = conv.headNodeId
      ? this.notebook.getPathToNode(conv.id, conv.headNodeId)
      : this.notebook.getConversationNodes(conv.id);
    const sliced = tail > 0 && allNodes.length > tail ? allNodes.slice(-tail) : allNodes;
    const approvals = this.notebook.listApprovals(conv.id);
    const descendants = this.notebook.getDelegationDescendantIds(del.id)
      .map(id => this.notebook.getDelegation(id))
      .filter(Boolean)
      .map(d => this.notebook._enrichDelegationStats(d));

    const turns = sliced.map(n => {
      const blocks = Array.isArray(n.blocks) ? n.blocks : [];
      const thinking = blocks.filter(b => b && b.kind === 'thinking' && b.text).map(b => b.text).join('\n');
      const tools = includeTools
        ? blocks.filter(b => b && b.kind === 'tool').map(b => ({
            callId: b.callId,
            name: String(b.name || 'tool').replace(/^mcp__chattering__/, ''),
            summary: b.summary || '',
            args: b.args || {},
            output: String(b.output || '').slice(0, 2000),
            diff: b.diff ? String(b.diff).slice(0, 2000) : null,
            isError: !!b.isError,
            done: !!b.done,
          }))
        : [];
      return {
        nodeId: n.id,
        kind: n.kind,
        status: n.status,
        agentId: n.agentId,
        modelLabel: n.modelLabel || n.modelId || n.agentId,
        text: n.text || '',
        ...(thinking ? { thinking: thinking.slice(0, 4000) } : {}),
        ...(tools.length ? { tools } : {}),
        ...(n.errorText ? { errorText: n.errorText } : {}),
        usage: n.usage || null,
        createdAt: n.createdAt,
        finishedAt: n.finishedAt,
      };
    });

    // Build compact plain-text view for LLM tool consumption
    const lines = [
      `Delegation ${del.id}: "${del.title}" [${del.status} · review:${del.review}]`,
      `Harness: ${del.agentId}${del.modelLabel ? ` (${del.modelLabel})` : ''} · access:${del.accessMode} · effort:${del.effort} · depth:${del.depth}`,
      `Child conversation: v2:${del.childConversationId}${del.cwd ? ` · cwd:${del.cwd}` : ''}`,
    ];
    if (del.errorText) lines.push(`Error: ${del.errorText}`);
    const pendingAprs = approvals.filter(a => a.state === 'pending');
    if (pendingAprs.length) {
      lines.push(`Pending approvals (${pendingAprs.length}): ` + pendingAprs.map(a => `[${a.kind}] ${a.subject}`).join('; '));
    }
    lines.push('');
    for (const t of turns) {
      lines.push(`--- ${t.kind.toUpperCase()} (${t.status}${t.modelLabel ? ' · ' + t.modelLabel : ''}) ---`);
      if (t.tools && t.tools.length) {
        for (const tc of t.tools) {
          lines.push(`  [tool ${tc.name}${tc.isError ? ' ERROR' : tc.done ? '' : ' RUNNING'}] ${tc.summary || ''}`);
          if (tc.diff) lines.push('  diff:\n' + tc.diff.split('\n').slice(0, 25).map(l => '    ' + l).join('\n'));
          else if (tc.output) lines.push('  out: ' + tc.output.replace(/\s+/g, ' ').slice(0, 300));
        }
      }
      if (t.text) lines.push(t.text);
      if (t.errorText) lines.push(`ERROR: ${t.errorText}`);
      lines.push('');
    }
    if (descendants.length) {
      lines.push(`Nested subagents (${descendants.length}):`);
      for (const d of descendants) {
        lines.push(`  - ${d.id} "${d.title}" (${d.agentId}) [${d.status}] · child v2:${d.childConversationId}`);
      }
    }
    let formatted = lines.join('\n');
    if (formatted.length > maxChars) {
      formatted = formatted.slice(0, maxChars) + '\n…[truncated; pass smaller tail or includeTools=false]';
    }

    return {
      delegation: this.notebook._enrichDelegationStats(del),
      conversation: conv,
      turns,
      approvals,
      descendants,
      text: formatted,
    };
  }

  async controlDelegation(delegationId, action, { stopConversation = null } = {}) {
    const del = this.notebook.getDelegation(delegationId);
    if (!del) throw Object.assign(new Error('Delegation not found.'), { status: 404 });
    const act = String(action || '').trim().toLowerCase();
    if (!['cancel', 'pause', 'resume'].includes(act)) {
      throw Object.assign(new Error('Action must be "cancel", "pause", or "resume".'), { status: 400 });
    }

    if (act === 'pause') {
      const updated = this.notebook.updateDelegation(del.id, { paused: true });
      return { delegation: this.notebook._enrichDelegationStats(updated), affected: [del.id] };
    }
    if (act === 'resume') {
      if (del.cancelRequested) {
        throw Object.assign(new Error('Cannot resume a cancelled delegation (cancellation is monotonic).'), { status: 409 });
      }
      const updated = this.notebook.updateDelegation(del.id, { paused: false });
      return { delegation: this.notebook._enrichDelegationStats(updated), affected: [del.id] };
    }

    // Cancel entire subtree (monotonic!)
    const subtreeIds = [del.id, ...this.notebook.getDelegationDescendantIds(del.id)];
    const stoppedConvs = [];
    for (const id of subtreeIds) {
      const item = this.notebook.getDelegation(id);
      if (!item) continue;
      const isLive = !TERMINAL_STATUSES.has(item.status);
      this.notebook.updateDelegation(item.id, {
        cancelRequested: true,
        ...(isLive ? { status: 'cancelled', errorText: 'Cancelled by delegation control.' } : {}),
      });
      if (typeof stopConversation === 'function') {
        try {
          await stopConversation(item.childConversationId);
          stoppedConvs.push(item.childConversationId);
        } catch {}
      }
      // Ensure any running nodes in child conversation are marked cancelled even if no in-memory run existed.
      for (const n of this.notebook.getConversationNodes(item.childConversationId)) {
        if (n && (n.status === 'running' || n.status === 'waiting_approval')) {
          this.notebook.updateNode(n.id, { status: 'cancelled', errorText: 'Cancelled by delegation control.' }, { eventType: 'node_status' });
        }
      }
      this.notebook.holdQueue(item.childConversationId);
    }

    const updated = this.notebook._enrichDelegationStats(this.notebook.getDelegation(del.id));
    this._wakeWaiters();
    return { delegation: updated, affected: subtreeIds, stoppedConversations: stoppedConvs };
  }

  reviewDelegation(delegationId, { review, note = '' } = {}) {
    const del = this.notebook.getDelegation(delegationId);
    if (!del) throw Object.assign(new Error('Delegation not found.'), { status: 404 });
    const rev = String(review || '').trim().toLowerCase();
    if (!['accepted', 'rejected', 'unreviewed'].includes(rev)) {
      throw Object.assign(new Error('Review must be "accepted", "rejected", or "unreviewed".'), { status: 400 });
    }
    const updated = this.notebook.updateDelegation(del.id, {
      review: rev,
      reviewNote: note ? String(note).slice(0, 4000) : null,
    });
    return { delegation: this.notebook._enrichDelegationStats(updated) };
  }

  formatStatusText(graph, focusDelegationId = null) {
    if (!graph || !graph.delegations || !graph.delegations.length) {
      return 'No delegated subagents exist for this conversation yet.';
    }
    const list = focusDelegationId
      ? graph.delegations.filter(d => d.id === focusDelegationId || d.parentDelegationId === focusDelegationId)
      : graph.delegations;
    const s = graph.summary || {};
    const lines = [
      `Delegation graph (root: "${(graph.rootConversation && graph.rootConversation.title) || graph.rootConversationId}") — ${s.total || list.length} total: ${s.running || 0} running, ${s.waitingApproval || 0} waiting approval, ${s.completed || 0} done, ${s.failed || 0} failed, ${s.cancelled || 0} cancelled.`,
    ];
    for (const d of list) {
      const indent = '  '.repeat(Math.max(0, (d.depth || 1) - 1));
      const st = d.stats || {};
      const parts = [
        `${d.agentId}${d.modelLabel && d.modelLabel !== d.agentId ? '/' + d.modelLabel : ''}`,
        d.status,
        d.review !== 'unreviewed' ? `review:${d.review}` : null,
        d.paused ? 'PAUSED' : null,
        st.toolCount ? `${st.toolCount} tools` : null,
        st.filesTouchedCount ? `${st.filesTouchedCount} files` : null,
        st.pendingApprovalCount ? `${st.pendingApprovalCount} PENDING APPROVAL` : null,
      ].filter(Boolean);
      lines.push(`${indent}↳ ${d.id} · "${d.title}"${d.role ? ` [${d.role}]` : ''} (${parts.join(' · ')}) · conv v2:${d.childConversationId}`);
      if (d.errorText) lines.push(`${indent}    error: ${d.errorText}`);
      else if (st.latestSnippet) lines.push(`${indent}    latest: ${st.latestSnippet}`);
    }
    return lines.join('\n');
  }
}

module.exports = {
  DelegationManager,
  MAX_DELEGATION_DEPTH,
  MAX_TREE_DELEGATIONS,
  ACCESS_RANK,
  TERMINAL_STATUSES,
  normalizeAgentId,
  normalizeAccessMode,
};
