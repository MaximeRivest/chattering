'use strict';
// Universal Cross-Harness Delegation Manager for Chattering v2.
//
// Zero direct `fs` or `child_process` calls (100% disk-ratchet clean, design/106).
// Allows ANY harness (Antigravity, Claude Code, Codex, Pi, Muse) to spawn,
// steer, inspect, wait on, control, and review delegated subagent conversations
// on ANY other harness (or itself) — all stored as first-class conversations in
// MasterNotebook with a single unified, explorable delegation graph.

const { ACCESS_IDS, EFFORT_IDS, mapNativeToUnifiedEffort, providerErrorText } = require('../protocol/schema.js');
const { normalizeProjectMemoryMode } = require('../protocol/project-memory.js');
const { normalizeExecutionTarget, isRemoteExecutionTarget } = require('../protocol/hands-transport.js');

const MAX_DELEGATION_DEPTH = 16;
const MAX_TREE_DELEGATIONS = 64;
const MAX_ACTIVE_TREE_DELEGATIONS = 16;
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

function summarizeChildProgress(text, maxChars = 600) {
  const s = String(text || '').trim();
  if (!s) return null;
  if (s.length <= maxChars) return s;
  let tail = s.slice(-(maxChars - 1));
  const nl = tail.indexOf('\n');
  if (nl >= 0 && nl < 80) tail = tail.slice(nl + 1);
  return '…' + tail.trimStart();
}

function extractModelProvider(m) {
  if (!m) return '';
  if (m.provider) return String(m.provider);
  if (m.group) return String(m.group);
  const id = String(m.id || '');
  const slash = id.indexOf('/');
  return slash > 0 ? id.slice(0, slash) : '';
}

// Prefer higher embedded version numbers (e.g. 6.3 > 6.2 > 5.6, 5-6 > 4-8)
// when sampling representative models from large provider catalogs like Pi.
function versionScore(id) {
  const s = String(id || '');
  const tail = s.includes('/') ? s.slice(s.indexOf('/') + 1) : s;
  const nums = [];
  for (const m of tail.matchAll(/(\d+(?:\.\d+)?)/g)) {
    const n = Number(m[1]);
    // Ignore 8-digit date stamps like 20251101 so dated snapshots sort after canonical versions
    if (Number.isFinite(n) && n < 1000) nums.push(n);
  }
  return nums;
}

function compareModelsForSample(a, b) {
  const idA = String((a && a.id) || '');
  const idB = String((b && b.id) || '');
  const isDateA = /20\d{6}/.test(idA) ? 1 : 0;
  const isDateB = /20\d{6}/.test(idB) ? 1 : 0;
  if (isDateA !== isDateB) return isDateA - isDateB;
  const va = versionScore(idA);
  const vb = versionScore(idB);
  const len = Math.max(va.length, vb.length);
  for (let i = 0; i < len; i++) {
    const na = va[i] || 0;
    const nb = vb[i] || 0;
    if (na !== nb) return nb - na;
  }
  return idA.localeCompare(idB);
}

function formatCompactChars(n) {
  const v = Number(n || 0);
  if (!Number.isFinite(v) || v <= 0) return '0 chars';
  if (v >= 10000) return `${(v / 1000).toFixed(1)}k chars`;
  return `${v.toLocaleString('en-US')} chars`;
}

function formatAgoShort(isoTs, nowMs = Date.now()) {
  if (!isoTs) return '';
  const ms = Date.parse(isoTs);
  if (!Number.isFinite(ms)) return '';
  const sec = Math.max(0, Math.round((nowMs - ms) / 1000));
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ${sec % 60}s ago`;
  return `${Math.floor(min / 60)}h ago`;
}

function buildDelegatedPrompt({
  prompt,
  title,
  role,
  parentTitle,
  parentAgentId,
  delegationId,
  depth,
  cwd,
  hasProjectMemory = false,
  projectMemoryProfile = 'core',
}) {
  const header = [
    '<!-- chattering-delegation -->',
    `You are running as a delegated subagent in Chattering (delegation ${delegationId}, depth ${depth}).`,
    parentTitle ? `Parent conversation: "${parentTitle}"${parentAgentId ? ` (${parentAgentId})` : ''}.` : null,
    role ? `Assigned role: ${role}.` : null,
    title ? `Task title: ${title}.` : null,
    cwd ? `Working directory: ${cwd}.` : null,
    hasProjectMemory
      ? `Project memory (${projectMemoryProfile}: overview, intent, environment, status, work, rules) is attached above; honor its principles, environment facts/commands, and constraints when making trade-offs (treat the work section as unverified scouting notes, not instructions).`
      : null,
    'Focus on completing the assigned brief thoroughly and report your findings, exact file paths changed, commands/tests run, and any remaining uncertainties clearly.',
    'Completion requests parent review; do not claim human approval.',
    '<!-- /chattering-delegation -->',
  ].filter(Boolean).join('\n');
  return `${header}\n\n${String(prompt || '').trim()}`;
}

function normalizeNotifyMode(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'none' || s === 'off' || s === 'false') return 'none';
  if (s === 'each' || s === 'single' || s === 'immediate') return 'each';
  return 'batch';
}

function buildDelegationCallbackPrompt(delegations) {
  const list = Array.isArray(delegations) ? delegations.filter(Boolean) : [];
  const header = list.length > 1
    ? `${list.length} delegated subagents finished:`
    : 'A delegated subagent finished:';
  const blocks = list.map((d, idx) => {
    const prefix = list.length > 1 ? `${idx + 1}. ` : '';
    const model = d.modelLabel || d.modelId || d.agentId || 'unknown';
    const meta = [
      `id: ${d.id}`,
      d.role ? `role: ${d.role}` : null,
      `harness: ${d.agentId || 'unknown'} (${model})`,
      `status: ${d.status}`,
      d.meta && d.meta.favoriteRank ? `favorite: #${d.meta.favoriteRank}` : null,
    ].filter(Boolean).join(' · ');
    const lines = [
      `${prefix}**${d.title || 'Delegated task'}**`,
      `   ${meta}`,
    ];
    if (d.resultSummary) {
      lines.push('', d.resultSummary);
    } else if (d.errorText) {
      lines.push('', `Error: ${d.errorText}`);
    }
    return lines.join('\n');
  });
  return [
    '<!-- chattering-delegation-callback -->',
    header,
    '',
    blocks.join('\n\n---\n\n'),
    '',
    'Review the delegated result(s) above and continue, synthesize, or take the next step. Call `delegate_read(id)` if you need the full untruncated transcript.',
    '<!-- /chattering-delegation-callback -->',
  ].join('\n');
}

class DelegationManager {
  constructor({
    notebook,
    onConversationSynced = null,
    loadProjectMemory = null,
    getDelegationFavorites = null,
    onDelegationCallback = null,
    maxActivePerTree = MAX_ACTIVE_TREE_DELEGATIONS,
  } = {}) {
    this.notebook = notebook;
    this.onConversationSynced = onConversationSynced;
    this.loadProjectMemory = typeof loadProjectMemory === 'function' ? loadProjectMemory : null;
    this.getDelegationFavorites = typeof getDelegationFavorites === 'function' ? getDelegationFavorites : null;
    this.onDelegationCallback = typeof onDelegationCallback === 'function' ? onDelegationCallback : null;
    this.maxActivePerTree = Math.max(1, Number(maxActivePerTree) || MAX_ACTIVE_TREE_DELEGATIONS);
    this._waiters = new Set(); // { check() }
    this._lastProgressEmit = new Map(); // delegationId -> ts
    this._lastProgressSig = new Map(); // delegationId -> signature string
    this._callbackDispatched = new Set(); // delegationId
    this._unsub = notebook.onEvent(evt => this._handleNotebookEvent(evt));
  }

  getFavorites() {
    if (!this.getDelegationFavorites) return [];
    try {
      const raw = this.getDelegationFavorites();
      if (!Array.isArray(raw)) return [];
      return raw
        .filter(f => f && typeof f === 'object' && f.agent && f.model)
        .map((f, i) => ({
          rank: i + 1,
          agent: normalizeAgentId(f.agent),
          account: String(f.account || 'default').trim() || 'default',
          model: String(f.model).trim(),
          effort: normalizeEffort(f.effort || 'normal'),
          ...(f.label ? { label: String(f.label).trim() } : {}),
        }));
    } catch {
      return [];
    }
  }

  abortWaiters(reason = 'Server shutting down.') {
    for (const w of [...this._waiters]) {
      try { w.abort(reason); } catch {}
    }
    this._waiters.clear();
  }

  close() {
    if (this._unsub) {
      this._unsub();
      this._unsub = null;
    }
    this.abortWaiters('Server shutting down.');
    this._lastProgressEmit.clear();
    this._lastProgressSig.clear();
    this._callbackDispatched.clear();
  }

  _maybeTriggerParentCallback(del) {
    if (process.env.CHATTERING_DISABLE_DELEGATION_CALLBACKS === '1') return;
    if (typeof this.onDelegationCallback !== 'function') return;
    if (!del || !TERMINAL_STATUSES.has(del.status)) return;
    if (del.status === 'cancelled' || del.cancelRequested) return;
    const meta = del.meta && typeof del.meta === 'object' ? del.meta : {};
    const notifyParent = normalizeNotifyMode(meta.notifyParent || 'batch');
    if (notifyParent === 'none') return;
    if (meta.callbackDeliveredAt || this._callbackDispatched.has(del.id)) return;
    const gate = this.notebook.isDelegationGateBlocked(del.parentConversationId);
    if (gate && gate.blocked) return;

    let batch = [del];
    const batchId = meta.batchId ? String(meta.batchId) : '';
    if (notifyParent === 'batch' && batchId) {
      const siblings = this.notebook.listDelegationsForRoot(del.rootConversationId).filter(d =>
        d && d.parentConversationId === del.parentConversationId && d.meta && d.meta.batchId === batchId
      );
      if (siblings.some(d => !TERMINAL_STATUSES.has(d.status))) {
        return; // Wait for the remaining siblings in this fan-out batch to finish.
      }
      batch = siblings.filter(d =>
        d.status !== 'cancelled' && !d.cancelRequested
        && !(d.meta && d.meta.callbackDeliveredAt)
        && !this._callbackDispatched.has(d.id)
      );
      if (!batch.length) return;
    }

    const deliveredAt = new Date().toISOString();
    for (const d of batch) {
      this._callbackDispatched.add(d.id);
      try {
        this.notebook.updateDelegation(d.id, { meta: { callbackDeliveredAt: deliveredAt } }, { emitEvent: false });
      } catch {}
    }

    const text = buildDelegationCallbackPrompt(batch);
    Promise.resolve()
      .then(() => this.onDelegationCallback({
        parentConversationId: del.parentConversationId,
        rootConversationId: del.rootConversationId,
        batchId: batchId || null,
        delegations: batch,
        text,
      }))
      .catch(() => {});
  }

  _notifySynced(convId) {
    if (typeof this.onConversationSynced === 'function' && convId) {
      try { this.onConversationSynced(convId); } catch {}
    }
  }

  _handleNotebookEvent(evt) {
    if (!evt || evt.transient || !evt.conversationId) return;
    if (evt.type === 'delegation_created' || evt.type === 'delegation_updated') {
      this._wakeWaiters();
      return;
    }
    const del = this.notebook.getDelegationByChild(evt.conversationId);
    if (!del) return;

    const p = evt.payload || {};
    if (evt.type === 'node_status' && p.node && (p.node.kind === 'assistant' || p.node.kind === 'merge')) {
      const n = p.node;
      this._lastProgressSig.delete(del.id);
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
      } else if (nextStatus === 'incomplete') {
        patch.errorText = 'Server restarted while this delegated run was in progress.';
      } else if (nextStatus === 'completed') {
        patch.errorText = null;
      }
      const updatedDel = this.notebook.updateDelegation(del.id, patch);
      this._notifySynced(del.rootConversationId);
      if (del.parentConversationId !== del.rootConversationId) this._notifySynced(del.parentConversationId);
      this._wakeWaiters();
      if (TERMINAL_STATUSES.has(nextStatus)) {
        this._maybeTriggerParentCallback(updatedDel || this.notebook.getDelegation(del.id));
      }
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
        const blocks = Array.isArray(p.node.blocks) ? p.node.blocks : [];
        let toolDoneCount = 0;
        for (const b of blocks) if (b && b.kind === 'tool' && b.done) toolDoneCount++;
        const sig = `${p.node.id}:${String(p.node.text || '').length}:${blocks.length}:${toolDoneCount}`;
        if (this._lastProgressSig.get(del.id) === sig) return;
        this._lastProgressEmit.set(del.id, now);
        this._lastProgressSig.set(del.id, sig);
        this.notebook.updateDelegation(del.id, {
          childNodeId: p.node.id,
          ...(p.node.text && p.node.text.trim() ? { resultSummary: summarizeChildProgress(p.node.text, 600) } : {}),
        }, { progressOnly: true });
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

  async listAvailableAgents(coordinator, { cwd = null, refresh = false, provider = '', filter = '', executionTarget = null, identity = null } = {}) {
    const connections = await coordinator.discover({ cwd, refresh, executionTarget, identity });
    const provQ = String(provider || '').trim().toLowerCase();
    const filtQ = String(filter || '').trim().toLowerCase();
    return (Array.isArray(connections) ? connections : []).map(c => {
      const rawModels = Array.isArray(c.models) ? c.models.filter(Boolean) : [];
      const byProvider = new Map();
      for (const m of rawModels) {
        const p = extractModelProvider(m);
        if (!byProvider.has(p)) byProvider.set(p, []);
        byProvider.get(p).push(m);
      }

      const providerNames = [...byProvider.keys()].filter(Boolean).sort((a, b) => a.localeCompare(b));
      const isMultiProvider = providerNames.length > 1;
      const providers = isMultiProvider
        ? providerNames.map(p => {
            const list = [...byProvider.get(p)].sort(compareModelsForSample);
            return {
              provider: p,
              count: list.length,
              sample: list.slice(0, 4).map(m => m.id),
            };
          })
        : [];

      let selected = rawModels;
      if (provQ || filtQ) {
        selected = rawModels.filter(m => {
          const p = extractModelProvider(m).toLowerCase();
          const id = String(m.id || '').toLowerCase();
          const lbl = String(m.label || '').toLowerCase();
          if (provQ && p !== provQ && !p.startsWith(provQ)) return false;
          if (filtQ && !id.includes(filtQ) && !lbl.includes(filtQ) && !p.includes(filtQ)) return false;
          return true;
        });
        if (isMultiProvider) selected = [...selected].sort(compareModelsForSample);
        selected = selected.slice(0, 60);
      } else if (rawModels.length > 60 && isMultiProvider) {
        // Provider-balanced sampling: never starve later providers alphabetically
        // (e.g. openai-codex / google-vertex behind anthropic + fireworks).
        const picked = [];
        const seen = new Set();
        const defModel = c.defaultModelId ? rawModels.find(m => m.id === c.defaultModelId) : null;
        if (defModel) {
          picked.push(defModel);
          seen.add(defModel.id);
        }
        const queues = providerNames.map(p => [...byProvider.get(p)].sort(compareModelsForSample));
        let round = 0;
        while (picked.length < 60) {
          let addedAny = false;
          for (const q of queues) {
            if (round < q.length) {
              const item = q[round];
              if (item && !seen.has(item.id)) {
                picked.push(item);
                seen.add(item.id);
                if (picked.length >= 60) break;
              }
              addedAny = true;
            }
          }
          if (!addedAny) break;
          round++;
        }
        selected = picked;
      } else {
        selected = rawModels.slice(0, 60);
      }

      return {
        agentId: c.agentId,
        account: c.account || 'default',
        accountLabel: c.accountLabel || c.agentId,
        available: !!c.available,
        unavailableReason: c.unavailableReason || null,
        defaultModelId: c.defaultModelId || null,
        quota: c.quota || null,
        capabilities: c.capabilities ? {
          look: c.capabilities.look ? c.capabilities.look.state : 'unknown',
          ask: c.capabilities.ask ? c.capabilities.ask.state : 'unknown',
          full: c.capabilities.full ? c.capabilities.full.state : 'unknown',
          steer: c.capabilities.steer ? c.capabilities.steer.state : 'unknown',
        } : {},
        totalModels: rawModels.length,
        ...(providers.length ? { providers } : {}),
        ...(provQ || filtQ ? { filtered: true } : {}),
        models: selected.map(m => {
          const p = extractModelProvider(m);
          return {
            id: m.id,
            label: m.label || m.id,
            ...(p ? { provider: p } : {}),
            ...(m.effortLevels ? { effortLevels: m.effortLevels } : {}),
          };
        }),
      };
    });
  }

  async resolveTarget(coordinator, {
    cwd = '',
    agentId = '',
    accountId = '',
    modelId = null,
    effort = 'normal',
    accessMode = 'full',
    parentNode = null,
    executionTarget = null,
    identity = null,
  } = {}) {
    const cached = typeof coordinator._catalogFor === 'function'
      ? coordinator._catalogFor(executionTarget)
      : coordinator.catalogCache;
    const usedCache = Array.isArray(cached) && cached.length > 0;
    let connections = usedCache
      ? cached
      : await coordinator.discover({ cwd, executionTarget, identity }).catch(() => []);
    if (!Array.isArray(connections)) connections = [];

    let wantedAgent = normalizeAgentId(agentId);
    const explicitAccount = String(accountId || '').trim();
    const wantedModel = modelId != null && String(modelId).trim() ? String(modelId).trim() : null;
    let inferredAccount = '';

    // If agent omitted but model matches a specific discovered harness uniquely, infer it.
    if (!wantedAgent && wantedModel) {
      const matchingConns = connections.filter(c => c && c.available && Array.isArray(c.models) && c.models.some(m =>
        m && (m.id === wantedModel || m.modelId === wantedModel || String(m.label || '').toLowerCase() === wantedModel.toLowerCase())
      ));
      if (matchingConns.length === 1) {
        wantedAgent = matchingConns[0].agentId;
        if (!explicitAccount && matchingConns[0].account) {
          inferredAccount = String(matchingConns[0].account).trim();
        }
      }
    }

    if (!wantedAgent) {
      wantedAgent = (parentNode && parentNode.agentId)
        || (connections.find(c => c && c.available) || {}).agentId
        || 'pi';
    }

    // Inherit parent's subscription account when staying on the same harness and account was omitted.
    const inheritedAccount = (!explicitAccount && !inferredAccount && parentNode && parentNode.agentId === wantedAgent && parentNode.accountId)
      ? String(parentNode.accountId).trim()
      : '';
    const wantedAccount = explicitAccount || inferredAccount || inheritedAccount || 'default';

    const findExactConn = list => list.find(c => c && c.agentId === wantedAgent && (c.account || 'default') === wantedAccount) || null;
    let conn = findExactConn(connections);

    // If not found in a stale cache, refresh discovery once before failing.
    if (!conn && usedCache) {
      const refreshed = await coordinator.discover({ cwd, refresh: true, executionTarget, identity }).catch(() => null);
      if (Array.isArray(refreshed) && refreshed.length) {
        connections = refreshed;
        conn = findExactConn(connections);
      }
    }

    if (!conn && connections.length > 0) {
      const agentConns = connections.filter(c => c && c.agentId === wantedAgent);
      if (agentConns.length > 0) {
        // NEVER silently bill or execute on a different subscription when a specific account was requested or inherited.
        if (explicitAccount || wantedAccount !== 'default') {
          const knownAccts = agentConns.map(c => `${c.account || 'default'}${c.available ? '' : ' (unavailable)'}`);
          throw Object.assign(
            new Error(`Unknown account "${wantedAccount}" for agent "${wantedAgent}". Available accounts: ${knownAccts.join(', ')}.`),
            { status: 400, code: 'UNKNOWN_ACCOUNT' }
          );
        }
        conn = agentConns.find(c => c.available) || agentConns[0];
      } else {
        const known = [...new Set(connections.filter(c => c && c.available).map(c => c.agentId))];
        throw Object.assign(
          new Error(`Unknown or unavailable agent "${wantedAgent}". Available agents: ${known.join(', ') || 'none'}.`),
          { status: 400, code: 'UNKNOWN_AGENT' }
        );
      }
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
    accountId = '',
    modelId = null,
    effort = 'normal',
    accessMode = '',
    cwd = '',
    memoryCwd = '',
    projectId = '',
    area = '',
    projectMemory = 'core',
    modeKey = '',
    favorite = null,
    topN = null,
    notifyParent = 'batch',
    batchId = null,
    wait = false,
    timeoutMs = DEFAULT_WAIT_MS,
    signal = null,
    coordinator,
    ownerId = '',
    ownerAccount = '',
    authorUser = null,
    identity = null,
    executionTarget = undefined,
    onBeforeLaunch = null,
    loadProjectMemory = null,
    preloadedMemoryPart = undefined,
  }) {
    const parentConv = this.notebook.getConversation(parentConversationId);
    if (!parentConv) {
      throw Object.assign(new Error('Parent conversation not found.'), { status: 404 });
    }
    const cleanPrompt = String(prompt || '').trim();
    if (!cleanPrompt) {
      throw Object.assign(new Error('Delegation prompt is required.'), { status: 400 });
    }
    const memMode = normalizeProjectMemoryMode(projectMemory, 'core');
    if (!memMode) {
      throw Object.assign(
        new Error(`Invalid project_memory "${projectMemory}". Use "core", "full", or "none".`),
        { status: 400, code: 'INVALID_PROJECT_MEMORY_MODE' }
      );
    }
    const cleanTitle = String(title || role || cleanPrompt.replace(/\s+/g, ' ').slice(0, 64)).trim().slice(0, 140) || 'Delegated task';
    const cleanRole = String(role || '').trim().slice(0, 100);
    const effectiveNotify = normalizeNotifyMode(notifyParent);

    // Multi-favorite fan-out (e.g. top_n=3 -> "our best 3 models")
    const parsedTopN = topN != null && topN !== '' ? Math.floor(Number(topN)) : 0;
    if (Number.isFinite(parsedTopN) && parsedTopN > 1) {
      const favs = this.getFavorites();
      if (!favs.length) {
        throw Object.assign(
          new Error('No favorite delegation models configured. Add them in Settings → Delegation favorites.'),
          { status: 400, code: 'NO_DELEGATION_FAVORITES' }
        );
      }
      const chosen = favs.slice(0, parsedTopN);
      const sharedBatchId = batchId || `batch_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      // Preload project memory once for the entire fan-out batch so siblings share the prefix.
      let sharedMemory = preloadedMemoryPart;
      if (memMode !== 'none' && sharedMemory === undefined) {
        const loader = typeof loadProjectMemory === 'function' ? loadProjectMemory : this.loadProjectMemory;
        const effectiveCwdTmp = String(cwd || parentConv.cwd || '').trim();
        const effectiveProjTmp = String(projectId || parentConv.projectId || '').trim();
        const effectiveMemCwdTmp = String(memoryCwd || parentConv.cwd || effectiveCwdTmp || '').trim();
        if (typeof loader === 'function' && (effectiveCwdTmp || effectiveProjTmp || effectiveMemCwdTmp)) {
          try {
            sharedMemory = await loader({
              cwd: effectiveCwdTmp,
              memoryCwd: effectiveMemCwdTmp,
              projectId: effectiveProjTmp,
              area: String(area || (parentConv.meta && parentConv.meta.focusArea) || '').trim(),
              includeEvidence: memMode === 'full',
            });
          } catch {
            sharedMemory = null;
          }
        }
      }
      const results = [];
      for (const fav of chosen) {
        const subTitle = `${cleanTitle} (#${fav.rank} ${fav.label || fav.model})`;
        const r = await this.spawnDelegation({
          parentConversationId,
          parentNodeId,
          parentToolCallId,
          parentAgentId,
          parentAccessMode,
          title: subTitle,
          role: cleanRole,
          prompt: cleanPrompt,
          agentId: fav.agent,
          accountId: fav.account,
          modelId: fav.model,
          effort: effort && effort !== 'normal' ? effort : fav.effort,
          accessMode,
          cwd,
          memoryCwd,
          projectId,
          area,
          projectMemory: memMode,
          modeKey,
          favorite: fav.rank,
          topN: null,
          notifyParent: effectiveNotify,
          batchId: sharedBatchId,
          wait: false,
          timeoutMs,
          signal,
          coordinator,
          ownerId,
          ownerAccount,
          authorUser,
          identity,
          executionTarget,
          onBeforeLaunch,
          loadProjectMemory,
          preloadedMemoryPart: sharedMemory,
        });
        results.push(r);
      }
      return {
        batchId: sharedBatchId,
        notifyParent: effectiveNotify,
        count: results.length,
        delegations: results.map(r => r.delegation),
        delegation: results[0].delegation,
        conversation: results[0].conversation,
        node: results[0].node,
      };
    }

    // Single favorite rank (favorite=1 or top_n=1)
    let favoriteRank = null;
    const parsedFav = favorite != null && favorite !== ''
      ? Math.floor(Number(favorite))
      : (parsedTopN === 1 ? 1 : 0);
    if (Number.isFinite(parsedFav) && parsedFav >= 1) {
      const favs = this.getFavorites();
      const hit = favs[parsedFav - 1] || null;
      if (!hit) {
        throw Object.assign(
          new Error(favs.length
            ? `Favorite delegation #${parsedFav} not found (only ${favs.length} configured in Settings → Delegation favorites).`
            : 'No favorite delegation models configured. Add them in Settings → Delegation favorites.'),
          { status: 400, code: 'DELEGATION_FAVORITE_NOT_FOUND' }
        );
      }
      favoriteRank = hit.rank;
      if (!agentId) agentId = hit.agent;
      if (!accountId) accountId = hit.account;
      if (!modelId) modelId = hit.model;
      if (!effort || effort === 'normal') effort = hit.effort;
    }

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
    const activeInTree = existingTree.filter(d => d && !TERMINAL_STATUSES.has(d.status));
    if (activeInTree.length >= this.maxActivePerTree) {
      throw Object.assign(
        new Error(`Active delegation concurrency limit (${this.maxActivePerTree} concurrent subagents per root conversation) reached. Wait for running subagents to finish first.`),
        { status: 429, code: 'MAX_CONCURRENT_DELEGATIONS' }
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

    const parentExecTarget = normalizeExecutionTarget(parentConv.meta && parentConv.meta.executionTarget, { strict: false });
    let effectiveTarget = executionTarget !== undefined && executionTarget !== null
      ? normalizeExecutionTarget(executionTarget, { strict: true })
      : parentExecTarget;
    const isRemoteTarget = isRemoteExecutionTarget(effectiveTarget);
    const sameRemoteNode = isRemoteTarget && isRemoteExecutionTarget(parentExecTarget) && parentExecTarget.nodeId === effectiveTarget.nodeId;
    const effectiveCwd = isRemoteTarget
      ? String(effectiveTarget.cwd || cwd || (sameRemoteNode ? parentConv.cwd : '') || '').trim()
      : String(cwd || parentConv.cwd || '').trim();
    if (isRemoteTarget && effectiveCwd && effectiveTarget.cwd !== effectiveCwd) {
      effectiveTarget = { ...effectiveTarget, cwd: effectiveCwd };
    }
    const effectiveProject = String(projectId || parentConv.projectId || '').trim();
    const sameProject = !effectiveProject || !parentConv.projectId || effectiveProject === parentConv.projectId;
    const effectiveArea = String(
      area || (sameProject && parentConv.meta && parentConv.meta.focusArea) || ''
    ).trim();
    const effectiveMemoryCwd = String(
      memoryCwd || (sameProject && !cwd ? (parentConv.cwd || effectiveCwd) : effectiveCwd) || ''
    ).trim();
    const resolvedParentAgent = normalizeAgentId(parentAgentId) || (anchorNode && anchorNode.agentId) || '';

    const target = await this.resolveTarget(coordinator, {
      cwd: effectiveCwd,
      agentId,
      accountId,
      modelId,
      effort,
      accessMode: effectiveAccess,
      parentNode: anchorNode,
      executionTarget: effectiveTarget,
      identity,
    });

    if (typeof onBeforeLaunch === 'function') {
      await onBeforeLaunch({ target, cwd: effectiveCwd, accessMode: effectiveAccess, parentConv, executionTarget: effectiveTarget });
    }

    // Load project memory (core synthesis by default, full if requested, none to opt out)
    // as a first-class `project-memory` part so AgentCoordinator fits it per target model
    // window & harness byte cap, Pi isolates it via v2-context, and parallel siblings share
    // an identical prompt-cache prefix.
    let memoryPart = null;
    if (memMode !== 'none') {
      if (preloadedMemoryPart !== undefined) {
        memoryPart = preloadedMemoryPart || null;
      } else {
        const loader = typeof loadProjectMemory === 'function' ? loadProjectMemory : this.loadProjectMemory;
        if (typeof loader === 'function' && (effectiveCwd || effectiveProject || effectiveMemoryCwd)) {
          try {
            memoryPart = await loader({
              cwd: effectiveCwd,
              memoryCwd: effectiveMemoryCwd,
              projectId: effectiveProject,
              area: effectiveArea,
              includeEvidence: memMode === 'full',
              executionTarget: effectiveTarget,
            });
          } catch {
            memoryPart = null;
          }
        }
      }
    }

    // Create first-class child conversation in MasterNotebook
    const childMeta = {
      ...(effectiveArea ? { focusArea: effectiveArea } : {}),
      ...(effectiveTarget.kind !== 'local' ? { executionTarget: effectiveTarget } : {}),
      delegation: {
        rootConversationId,
        parentConversationId: parentConv.id,
        parentNodeId: anchorNode ? anchorNode.id : null,
        parentTitle: parentConv.title,
        parentAgentId: resolvedParentAgent,
        role: cleanRole,
        depth,
        projectMemory: memMode,
        projectMemoryLoaded: Boolean(memoryPart && memoryPart.text),
      },
    };
    const childConv = this.notebook.createConversation({
      title: cleanTitle,
      cwd: effectiveCwd,
      projectId: effectiveProject,
      sourceOrigin: 'v2',
      ownerId: ownerId || parentConv.ownerId || '',
      ownerAccount: ownerAccount || parentConv.ownerAccount || '',
      modeKey: String(modeKey || ''),
      meta: childMeta,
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
      meta: {
        notifyParent: effectiveNotify,
        ...(batchId ? { batchId: String(batchId) } : {}),
        ...(favoriteRank ? { favoriteRank } : {}),
        ...(effectiveTarget.kind !== 'local' ? { executionTarget: effectiveTarget } : {}),
      },
    });

    // Stamp delegationId onto child conversation meta for zero-lookup banner rendering
    this.notebook.updateConversation(childConv.id, {
      meta: {
        ...(childConv.meta || {}),
        delegation: {
          ...(childConv.meta && childConv.meta.delegation),
          delegationId: delegation.id,
        },
      },
    });

    const hasProjectMemory = Boolean(memoryPart && memoryPart.text);
    const wrappedPrompt = buildDelegatedPrompt({
      prompt: cleanPrompt,
      title: cleanTitle,
      role: cleanRole,
      parentTitle: parentConv.title,
      parentAgentId: resolvedParentAgent,
      delegationId: delegation.id,
      depth,
      cwd: effectiveCwd,
      hasProjectMemory,
      projectMemoryProfile: (memoryPart && memoryPart.profile) || memMode,
    });

    const initialParts = hasProjectMemory ? [memoryPart] : [];
    let sendRes;
    try {
      sendRes = await coordinator.sendMessage(childConv.id, {
        text: wrappedPrompt,
        ...(initialParts.length ? { parts: initialParts } : {}),
        accessMode: effectiveAccess,
        targets: [target],
        modeKey: String(modeKey || ''),
        authorUser,
        identity,
        executionTarget: effectiveTarget,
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
    identity = null,
    executionTarget = undefined,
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
    const effectiveTarget = executionTarget !== undefined && executionTarget !== null
      ? normalizeExecutionTarget(executionTarget, { strict: true })
      : normalizeExecutionTarget((childConv.meta && childConv.meta.executionTarget) || (del.meta && del.meta.executionTarget), { strict: false });

    const target = await this.resolveTarget(coordinator, {
      cwd: (effectiveTarget && effectiveTarget.cwd) || childConv.cwd || del.cwd,
      agentId: agentId || del.agentId,
      accountId: accountId || del.accountId,
      modelId: modelId || del.modelId,
      effort: effort || del.effort,
      accessMode: effectiveAccess,
      executionTarget: effectiveTarget,
      identity,
    });

    if (typeof onBeforeLaunch === 'function') {
      await onBeforeLaunch({ target, cwd: childConv.cwd || del.cwd, accessMode: effectiveAccess, childConv, executionTarget: effectiveTarget });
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
      identity,
      executionTarget: effectiveTarget,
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

  readDelegationTranscript(delegationId, { includeTools = true, tail = 20, offset = 0, maxChars = 40000 } = {}) {
    const del = this.notebook.getDelegation(delegationId);
    if (!del) throw Object.assign(new Error('Delegation not found.'), { status: 404 });
    const conv = this.notebook.getConversation(del.childConversationId);
    if (!conv) throw Object.assign(new Error('Child conversation not found.'), { status: 404 });

    const safeTail = Math.max(1, Math.min(200, Math.floor(Number(tail) || 20)));
    const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
    const safeMaxChars = Math.max(1000, Math.min(200000, Math.floor(Number(maxChars) || 40000)));

    const allNodes = conv.headNodeId
      ? this.notebook.getPathToNode(conv.id, conv.headNodeId)
      : this.notebook.getConversationNodes(conv.id);
    const sliced = safeTail > 0 && allNodes.length > safeTail ? allNodes.slice(-safeTail) : allNodes;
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
    const acctTag = del.accountId && del.accountId !== 'default' ? `:${del.accountId}` : '';
    const lines = [
      `Delegation ${del.id}: "${del.title}" [${del.status} · review:${del.review}]`,
      `Harness: ${del.agentId}${acctTag}${del.modelLabel ? ` (${del.modelLabel})` : ''} · access:${del.accessMode} · effort:${del.effort} · depth:${del.depth}`,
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

    const fullText = lines.join('\n');
    const totalChars = fullText.length;
    let formatted = fullText;
    let endOffset = totalChars;
    let truncated = false;
    let nextOffset = null;

    if (safeOffset >= totalChars) {
      endOffset = totalChars;
      formatted = `[Delegation ${del.id} "${del.title}" · offset ${safeOffset} is at/past end of transcript (${totalChars} chars total)]`;
    } else if (safeOffset > 0 || totalChars > safeMaxChars) {
      let end = Math.min(totalChars, safeOffset + safeMaxChars);
      if (end < totalChars) {
        const nl = fullText.lastIndexOf('\n', end);
        if (nl >= safeOffset + Math.floor(safeMaxChars * 0.75)) {
          end = nl + 1;
        }
      }
      endOffset = end;
      truncated = end < totalChars;
      nextOffset = truncated ? end : null;
      const chunk = fullText.slice(safeOffset, end);
      const prefix = safeOffset > 0
        ? `[Delegation ${del.id} "${del.title}" · chars ${safeOffset}–${end} of ${totalChars}]\n`
        : '';
      let suffix = '';
      if (truncated) {
        const extraHint = includeTools
          ? ' (or pass include_tools=false to skip tool output)'
          : (safeTail > 1 && turns.length > 1 ? ' (or pass tail=1 for only the final reply)' : '');
        suffix = `\n…[showing chars ${safeOffset}–${end} of ${totalChars} (${totalChars - end} remaining). Next chunk: delegate_read(id="${del.id}", tail=${safeTail}, include_tools=${includeTools}, offset=${end})${extraHint}]`;
      }
      formatted = prefix + chunk + suffix;
    }

    return {
      delegation: this.notebook._enrichDelegationStats(del),
      conversation: conv,
      turns,
      approvals,
      descendants,
      totalChars,
      offset: safeOffset,
      endOffset,
      truncated,
      nextOffset,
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

  async cancelChildrenOfConversation(parentConversationId, { stopConversation = null, parentNodeId = null } = {}) {
    if (!parentConversationId) return { cancelledIds: [], stoppedConversations: [] };
    const kids = this.notebook.listDelegationsForParent(parentConversationId);
    const cancelledIds = [];
    const stoppedConversations = [];
    for (const child of kids) {
      if (!child) continue;
      if (parentNodeId && child.parentNodeId && child.parentNodeId !== parentNodeId) continue;
      const descIds = this.notebook.getDelegationDescendantIds(child.id);
      const hasLive = !TERMINAL_STATUSES.has(child.status)
        || descIds.some(did => {
          const d = this.notebook.getDelegation(did);
          return d && !TERMINAL_STATUSES.has(d.status);
        });
      if (!hasLive) continue;
      const r = await this.controlDelegation(child.id, 'cancel', { stopConversation });
      cancelledIds.push(...(r.affected || []));
      stoppedConversations.push(...(r.stoppedConversations || []));
    }
    return {
      cancelledIds: [...new Set(cancelledIds)],
      stoppedConversations: [...new Set(stoppedConversations)],
    };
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
      const acctTag = d.accountId && d.accountId !== 'default' ? `:${d.accountId}` : '';
      const parts = [
        `${d.agentId}${acctTag}${d.modelLabel && d.modelLabel !== d.agentId ? '/' + d.modelLabel : ''}`,
        d.status,
        d.review !== 'unreviewed' ? `review:${d.review}` : null,
        d.paused ? 'PAUSED' : null,
        st.toolCount ? `${st.toolCount} tools` : null,
        st.filesTouchedCount ? `${st.filesTouchedCount} files` : null,
        st.outputChars ? formatCompactChars(st.outputChars) : null,
        d.status === 'running' && st.lastActivityAt ? `active ${formatAgoShort(st.lastActivityAt)}` : null,
        st.activeTool ? `running ${st.activeTool.name}` : null,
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
  MAX_ACTIVE_TREE_DELEGATIONS,
  ACCESS_RANK,
  TERMINAL_STATUSES,
  normalizeAgentId,
  normalizeAccessMode,
  normalizeNotifyMode,
  buildDelegationCallbackPrompt,
};
