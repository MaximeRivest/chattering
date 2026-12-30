// Chattering v2 Single-Timeline Client Store + WebSocket Sync (`afterSeq`).
//
// Zero dual-box reconciliation: every conversation has ONE snapshot (`nodes`,
// `approvals`, `queue`) updated strictly in monotonic `seq` order.

export async function api(path, { method = 'GET', body = null, signal = null } = {}) {
  const opts = {
    method,
    headers: { 'Accept': 'application/json' },
    credentials: 'same-origin',
  };
  if (signal) opts.signal = signal;
  if (body != null) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(path, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) clearClientCaches();
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.code = data.code || null;
    throw err;
  }
  return data;
}

const SNAPSHOT_CACHE_MAX = 20;
const BOOTSTRAP_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const BOOTSTRAP_FRESH_MS = 30 * 1000;
const BOOTSTRAP_STORAGE_KEY = 'ch2_boot_cache_v1';
const SNAPSHOT_STORAGE_KEY = 'ch2_snap_cache_v1';
const SNAPSHOT_STORAGE_MAX_CHARS = 512 * 1024;
const SNAPSHOT_PART_INLINE_MAX_CHARS = 16 * 1024;

function compactNodesForStorage(nodes) {
  if (!Array.isArray(nodes) || !nodes.length) return { nodes: [], deferred: false };
  let deferred = false;
  const out = nodes.map(n => {
    if (!n || !Array.isArray(n.parts) || !n.parts.some(p => p && typeof p.text === 'string' && p.text.length > SNAPSHOT_PART_INLINE_MAX_CHARS)) {
      return n;
    }
    deferred = true;
    return {
      ...n,
      parts: n.parts.map(p => (
        p && typeof p.text === 'string' && p.text.length > SNAPSHOT_PART_INLINE_MAX_CHARS
          ? { ...p, text: '', _deferredText: true }
          : p
      )),
    };
  });
  return { nodes: out, deferred };
}
const _snapshotCache = new Map(); // convId -> snapshot (LRU order)
const _v1KeyToConvId = new Map(); // v1Key -> convId
const _bootstrapCache = {
  at: 0,
  memAt: 0,
  agents: [],
  accessModes: [],
  effortLevels: [],
  projects: [],
  modes: [],
  planLimits: null,
  remoteNodes: [],
  lastPersistSig: '',
};

function readStorageJson(key) {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function writeStorageJson(key, value) {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(key, JSON.stringify(value));
  } catch {}
}

function hydrateBootstrapFromStorage() {
  if (_bootstrapCache.at > 0 && _bootstrapCache.agents.length > 0) return;
  const saved = readStorageJson(BOOTSTRAP_STORAGE_KEY);
  if (!saved || !Number(saved.at) || !Array.isArray(saved.agents) || !saved.agents.length) return;
  if ((Date.now() - Number(saved.at)) > BOOTSTRAP_CACHE_TTL_MS) return;
  _bootstrapCache.at = Number(saved.at);
  _bootstrapCache.agents = saved.agents;
  _bootstrapCache.accessModes = Array.isArray(saved.accessModes) ? saved.accessModes : [];
  _bootstrapCache.effortLevels = Array.isArray(saved.effortLevels) ? saved.effortLevels : [];
  _bootstrapCache.projects = Array.isArray(saved.projects) ? saved.projects : [];
  _bootstrapCache.modes = Array.isArray(saved.modes) ? saved.modes : [];
  _bootstrapCache.planLimits = saved.planLimits || null;
  _bootstrapCache.remoteNodes = Array.isArray(saved.remoteNodes) ? saved.remoteNodes : [];
}

function bootstrapSig(b) {
  return `${(b.agents || []).length}|${(b.projects || []).length}|${(b.modes || []).length}|${(b.remoteNodes || []).length}|${b.planLimits ? Object.keys(b.planLimits).length : 0}`;
}

function persistBootstrapToStorage() {
  const sig = bootstrapSig(_bootstrapCache);
  if (sig && sig === _bootstrapCache.lastPersistSig) return;
  _bootstrapCache.lastPersistSig = sig;
  writeStorageJson(BOOTSTRAP_STORAGE_KEY, {
    at: _bootstrapCache.at,
    agents: _bootstrapCache.agents,
    accessModes: _bootstrapCache.accessModes,
    effortLevels: _bootstrapCache.effortLevels,
    projects: _bootstrapCache.projects,
    modes: _bootstrapCache.modes,
    planLimits: _bootstrapCache.planLimits,
    remoteNodes: _bootstrapCache.remoteNodes,
  });
}

function persistSnapshotToStorage(entry) {
  if (!entry || !entry.conversation || !entry.conversation.id) return;
  try {
    if (typeof localStorage === 'undefined') return;
    const { nodes: compactNodes, deferred } = compactNodesForStorage(entry.nodes);
    const payload = {
      conversation: entry.conversation,
      nodes: compactNodes,
      approvals: entry.approvals,
      queue: entry.queue,
      latestSeq: entry.latestSeq,
      canAct: entry.canAct,
      delegation: entry.delegation || null,
      delegationGraph: entry.delegationGraph || null,
      goal: entry.goal || null,
      goalAttempts: Array.isArray(entry.goalAttempts) ? entry.goalAttempts : [],
      computeGraphs: Array.isArray(entry.computeGraphs) ? entry.computeGraphs : [],
      stepNarrations: entry.stepNarrations || {},
      stepRibbonConfig: entry.stepRibbonConfig || null,
      cachedAt: entry.cachedAt,
      _partialCached: deferred,
    };
    let raw = JSON.stringify(payload);
    if (raw.length > SNAPSHOT_STORAGE_MAX_CHARS) {
      // Keep the tail of the active path so huge conversations still paint the
      // recent turns immediately on cold mobile wake, then hydrate full history.
      const byId = new Map(compactNodes.map(n => [n.id, n]));
      const activeTail = [];
      let cur = entry.conversation.headNodeId ? byId.get(entry.conversation.headNodeId) : null;
      const seen = new Set();
      while (cur && !seen.has(cur.id) && activeTail.length < 36) {
        seen.add(cur.id);
        activeTail.push(cur);
        cur = cur.parentId ? byId.get(cur.parentId) : null;
      }
      activeTail.reverse();
      payload.nodes = activeTail.length ? activeTail : compactNodes.slice(-24);
      payload._partialCached = true;
      raw = JSON.stringify(payload);
      if (raw.length > SNAPSHOT_STORAGE_MAX_CHARS) return;
    }
    localStorage.setItem(SNAPSHOT_STORAGE_KEY, raw);
  } catch {}
}

function readPersistedSnapshot(convId) {
  const saved = readStorageJson(SNAPSHOT_STORAGE_KEY);
  if (!saved || !saved.conversation || saved.conversation.id !== convId) return null;
  if (!Number(saved.cachedAt) || (Date.now() - Number(saved.cachedAt)) > BOOTSTRAP_CACHE_TTL_MS) return null;
  return {
    conversation: saved.conversation,
    nodes: Array.isArray(saved.nodes) ? saved.nodes : [],
    approvals: Array.isArray(saved.approvals) ? saved.approvals : [],
    queue: Array.isArray(saved.queue) ? saved.queue : [],
    latestSeq: Number(saved.latestSeq || 0),
    canAct: saved.canAct !== false,
    delegation: saved.delegation || null,
    delegationGraph: saved.delegationGraph || null,
    goal: saved.goal || null,
    goalAttempts: Array.isArray(saved.goalAttempts) ? saved.goalAttempts : [],
    computeGraphs: Array.isArray(saved.computeGraphs) ? saved.computeGraphs : [],
    stepNarrations: (saved.stepNarrations && typeof saved.stepNarrations === 'object') ? saved.stepNarrations : {},
    stepRibbonConfig: saved.stepRibbonConfig || null,
    cachedAt: Number(saved.cachedAt),
    _fromStorage: true,
    _partialCached: Boolean(saved._partialCached),
  };
}

function cacheSnapshot(snap, { persist = true } = {}) {
  const id = snap && snap.conversation && snap.conversation.id;
  if (!id) return;
  if (_snapshotCache.has(id)) _snapshotCache.delete(id);
  const entry = {
    conversation: snap.conversation,
    nodes: Array.isArray(snap.nodes) ? snap.nodes : [],
    approvals: Array.isArray(snap.approvals) ? snap.approvals : [],
    queue: Array.isArray(snap.queue) ? snap.queue : [],
    latestSeq: Number(snap.latestSeq || 0),
    canAct: snap.canAct !== false,
    delegation: snap.delegation || null,
    delegationGraph: snap.delegationGraph || null,
    goal: snap.goal || null,
    goalAttempts: Array.isArray(snap.goalAttempts) ? snap.goalAttempts : [],
    computeGraphs: Array.isArray(snap.computeGraphs) ? snap.computeGraphs : [],
    stepNarrations: (snap.stepNarrations && typeof snap.stepNarrations === 'object') ? snap.stepNarrations : {},
    stepRibbonConfig: snap.stepRibbonConfig || null,
    cachedAt: Date.now(),
  };
  _snapshotCache.set(id, entry);
  while (_snapshotCache.size > SNAPSHOT_CACHE_MAX) {
    const oldest = _snapshotCache.keys().next().value;
    if (oldest === undefined) break;
    _snapshotCache.delete(oldest);
  }
  const v1k = snap.conversation && snap.conversation.meta && snap.conversation.meta.v1Key;
  if (v1k) _v1KeyToConvId.set(v1k, id);
  if (persist) persistSnapshotToStorage(entry);
}

export function clearClientCaches() {
  _snapshotCache.clear();
  _v1KeyToConvId.clear();
  _bootstrapCache.at = 0;
  _bootstrapCache.memAt = 0;
  _bootstrapCache.remoteNodes = [];
  _bootstrapCache.lastPersistSig = '';
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(BOOTSTRAP_STORAGE_KEY);
      localStorage.removeItem(SNAPSHOT_STORAGE_KEY);
    }
  } catch {}
}

export function findMatchingModel(models, rawId) {
  const raw = String(rawId || '').trim();
  if (!raw || !Array.isArray(models) || !models.length) return null;
  // Exact full id match ALWAYS takes priority (e.g. `claude-code-urlscan/claude-opus-5-5`
  // must never be hijacked by an earlier `anthropic/claude-opus-5-5`).
  const exact = models.find(m => m && m.id === raw);
  if (exact) return exact;
  // If `raw` explicitly specifies a provider (`provider/model`), never silently remap it
  // onto a different provider that happens to expose the same bare model name.
  if (raw.includes('/')) return null;
  // Unqualified model id (legacy / non-Pi turns): match by modelId first, then label.
  return models.find(m => m && m.modelId === raw)
    || models.find(m => m && m.label === raw)
    || null;
}

// Applies one live node patch (built by v2/brain/live-patch.js) copy-on-write:
// only the objects on changed paths are copied, so unchanged blocks keep their
// identity and the timeline leaves their DOM alone. Returns the patched node,
// or null when the patch does not fit this node (a missed patch): the caller
// must resync instead of showing a corrupted answer.
export function applyLivePatch(node, patch) {
  if (!node || !patch || !Array.isArray(patch.ops)) return null;
  const root = {
    text: typeof node.text === 'string' ? node.text : '',
    blocks: Array.isArray(node.blocks) ? node.blocks : [],
    usage: node.usage || null,
  };
  const owned = new Set([root]);
  const own = (parent, key) => {
    const cur = parent[key];
    if (cur === null || typeof cur !== 'object') return null;
    if (owned.has(cur)) return cur;
    const copy = Array.isArray(cur) ? cur.slice() : { ...cur };
    parent[key] = copy;
    owned.add(copy);
    return copy;
  };
  for (const op of patch.ops) {
    const path = op && Array.isArray(op.p) ? op.p : null;
    if (!path || !path.length || !['text', 'blocks', 'usage'].includes(path[0])) return null;
    let parent = root;
    for (let i = 0; i < path.length - 1; i++) {
      parent = own(parent, path[i]);
      if (!parent) return null;
    }
    const key = path[path.length - 1];
    if (Array.isArray(parent) && (!Number.isInteger(key) || key < 0 || key > parent.length)) return null;
    if ('a' in op || 'w' in op) {
      const cur = parent[key];
      if (typeof cur !== 'string' || cur.length !== op.o) return null;
      parent[key] = 'a' in op ? cur + op.a : cur.slice(op.s) + op.w;
    } else if ('v' in op) {
      parent[key] = op.v;
    } else if ('u' in op) {
      if (Array.isArray(parent)) return null;
      delete parent[key];
    } else if ('n' in op) {
      const arr = own(parent, key);
      if (!Array.isArray(arr) || !Number.isInteger(op.n) || op.n < 0 || op.n > arr.length) return null;
      arr.length = op.n;
    } else {
      return null;
    }
  }
  return { ...node, text: root.text, blocks: root.blocks, usage: root.usage, liveSeq: patch.liveSeq };
}

function normalizeExecutionTarget(raw) {
  if (!raw || typeof raw !== 'object') return { kind: 'local' };
  const kind = String(raw.kind || 'local').trim();
  if (kind === 'remote-node') {
    const nodeId = String(raw.nodeId || '').trim();
    if (!nodeId) return { kind: 'local' };
    const out = { kind: 'remote-node', nodeId };
    if (typeof raw.cwd === 'string' && raw.cwd.trim()) out.cwd = raw.cwd.trim();
    return out;
  }
  if (kind === 'project-env') {
    const out = { kind: 'project-env' };
    if (typeof raw.envId === 'string' && raw.envId.trim()) out.envId = raw.envId.trim();
    if (typeof raw.workspaceId === 'string' && raw.workspaceId.trim()) out.workspaceId = raw.workspaceId.trim();
    if (typeof raw.projectPath === 'string' && raw.projectPath.trim()) out.projectPath = raw.projectPath.trim();
    return out;
  }
  return { kind: 'local' };
}

export class Store {
  constructor({ wsPath = '/ws', embedded = false } = {}) {
    this.wsPath = wsPath;
    this.embedded = !!embedded;
    this.disposed = false;
    this.listeners = new Set();
    this.ws = null;
    this.wsState = 'connecting'; // connecting | live | offline
    this.reconnectTimer = null;
    this._wakeProbeTimer = null;
    this._hiddenAt = 0;
    this._lastWakeAt = 0;

    this._onVisibilityChange = () => {
      if (this.disposed) return;
      if (typeof document !== 'undefined' && document.hidden) {
        this._hiddenAt = Date.now();
        this._saveActiveToCache();
      } else {
        this.wakeReconnect('visible');
      }
    };
    this._onOnline = () => {
      if (!this.disposed) this.wakeReconnect('online');
    };
    this._onPageShow = ev => {
      if (!this.disposed && ev && ev.persisted) this.wakeReconnect('pageshow');
    };
    this._onRemoteNodesChanged = () => {
      if (!this.disposed) this.refreshRemoteNodes().catch(() => {});
    };
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', this._onVisibilityChange);
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('online', this._onOnline);
      window.addEventListener('pageshow', this._onPageShow);
      window.addEventListener('chattering:remote-nodes-changed', this._onRemoteNodesChanged);
    }

    this.agents = [];
    this.remoteNodes = [];
    this.selectedExecutionTarget = { kind: 'local' };
    this.accessModes = [];
    this.effortLevels = [];
    this.modes = [];
    this.planLimits = null;
    this.projects = [];
    this.conversations = [];
    this.imported = [];
    this.selectedProjectId = null;

    // Active conversation state (ONE timeline)
    this.activeConvId = null;
    this.conversation = null;
    this.canAct = true;
    this.nodes = new Map();       // nodeId -> node
    this.liveActivityByNode = new Map(); // nodeId -> ephemeral activity hint (transient)
    this.stepNarrations = new Map(); // nodeId -> Step Ribbon narration (Pass 1 / Pass 2)
    this.stepRibbonConfig = { enabled: false, modelLabel: '', available: false };
    this._stepRibbonReqKeys = new Set();
    this.approvals = new Map();   // approvalId -> approval
    this.queue = [];
    this.delegation = null;
    this.delegationGraph = null;
    this.goal = null;
    this.goalAttempts = [];
    this.computeGraphs = [];
    this.allComputeGraphs = [];
    this.activeGraphDetail = null;
    this.latestSeq = 0;
    this._delegRefreshTimer = null;

    // Monotonic open-request guard & cancellation (prevents stale slow fetches
    // from ever overwriting a newer click).
    this._openSeq = 0;
    this._openAbort = null;
    this.loadingConvId = null;

    // Draft / user selection defaults (persisted locally)
    this.draftCwd = '';
    this.draftProjectId = '';
    this.draftArea = '';
    this.selectedTargets = this._loadJson('ch2_targets', []);
    this.selectedEffort = localStorage.getItem('ch2_effort') || 'normal';
    this.selectedAccess = localStorage.getItem('ch2_access') || 'full';
    this.selectedModeKey = localStorage.getItem('ch2_mode') || '';
  }

  destroy() {
    this._saveActiveToCache();
    this.disposed = true;
    this._openSeq += 1;
    if (this._openAbort) {
      try { this._openAbort.abort(); } catch {}
      this._openAbort = null;
    }
    clearTimeout(this.reconnectTimer);
    clearTimeout(this._wakeProbeTimer);
    clearTimeout(this._delegRefreshTimer);
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', this._onVisibilityChange);
    }
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('online', this._onOnline);
      window.removeEventListener('pageshow', this._onPageShow);
      window.removeEventListener('chattering:remote-nodes-changed', this._onRemoteNodesChanged);
    }
    if (this.ws) {
      try { this.ws.close(); } catch {}
      this.ws = null;
    }
    this.listeners.clear();
  }

  _saveActiveToCache() {
    if (!this.activeConvId || !this.conversation) return;
    cacheSnapshot({
      conversation: this.conversation,
      nodes: [...this.nodes.values()],
      approvals: [...this.approvals.values()],
      queue: this.queue || [],
      latestSeq: this.latestSeq,
      canAct: this.canAct,
      delegation: this.delegation || null,
      delegationGraph: this.delegationGraph || null,
      goal: this.goal || null,
      goalAttempts: Array.isArray(this.goalAttempts) ? this.goalAttempts : [],
      stepNarrations: Object.fromEntries(this.stepNarrations),
      stepRibbonConfig: this.stepRibbonConfig || null,
    });
  }

  getStepDisplayMode() {
    try {
      if (typeof localStorage !== 'undefined') {
        const v = localStorage.getItem('ch2_step_display');
        if (v === 'ribbon' || v === 'classic') return v;
      }
    } catch {}
    return (this.stepRibbonConfig && this.stepRibbonConfig.enabled) ? 'ribbon' : 'classic';
  }

  setStepDisplayMode(mode) {
    const next = mode === 'ribbon' ? 'ribbon' : 'classic';
    try {
      if (typeof localStorage !== 'undefined') localStorage.setItem('ch2_step_display', next);
    } catch {}
    if (next === 'ribbon') this._stepRibbonReqKeys.clear();
    this.emit('step_display_changed');
    return next;
  }

  syncStepDisplayDefault(enabled) {
    this.stepRibbonConfig = { ...(this.stepRibbonConfig || {}), enabled: Boolean(enabled) };
    this.emit('step_display_changed');
  }

  async requestStepRibbon(nodeId, { force = false, pass = 'auto', stepCount = 0 } = {}) {
    const convId = this.activeConvId;
    if (!convId || !nodeId || this.disposed) return null;
    if (this.stepRibbonConfig && this.stepRibbonConfig.available === false) return null;
    const reqKey = `${convId}:${nodeId}:${pass}:${stepCount}`;
    if (!force && this._stepRibbonReqKeys.has(reqKey)) return null;
    this._stepRibbonReqKeys.add(reqKey);
    if (this._stepRibbonReqKeys.size > 400) {
      const first = this._stepRibbonReqKeys.values().next().value;
      if (first !== undefined) this._stepRibbonReqKeys.delete(first);
    }
    try {
      const res = await api(`/api/v2/conversations/${encodeURIComponent(convId)}/step-ribbon`, {
        method: 'POST',
        body: { nodeId, force, pass },
      });
      if (this.disposed || this.activeConvId !== convId) return null;
      if (res && res.narration) {
        this.stepNarrations.set(nodeId, res.narration);
        this.emit('step_ribbon');
      }
      return res;
    } catch (err) {
      if (force) this._stepRibbonReqKeys.delete(reqKey);
      return null;
    }
  }

  _loadJson(key, fallback) {
    try {
      const v = localStorage.getItem(key);
      return v ? JSON.parse(v) : fallback;
    } catch {
      return fallback;
    }
  }

  savePreferences(keys = null) {
    const all = !keys;
    const set = all ? null : new Set(Array.isArray(keys) ? keys : [keys]);
    try {
      if (all || set.has('targets')) localStorage.setItem('ch2_targets', JSON.stringify(this.selectedTargets));
      if (all || set.has('effort')) localStorage.setItem('ch2_effort', this.selectedEffort);
      if (all || set.has('access')) localStorage.setItem('ch2_access', this.selectedAccess);
      if (all || set.has('mode')) localStorage.setItem('ch2_mode', this.selectedModeKey || '');
    } catch {}
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(reason = 'change') {
    if (this.disposed) return;
    for (const fn of this.listeners) {
      try { fn(reason, this); } catch {}
    }
  }

  async bootstrap({ cwd = '', projectId = '', force = false } = {}) {
    this.connectWs();
    hydrateBootstrapFromStorage();
    const now = Date.now();
    const hasWarmCache = _bootstrapCache.at > 0
      && (now - _bootstrapCache.at) < BOOTSTRAP_CACHE_TTL_MS
      && _bootstrapCache.agents.length > 0;
    const isFreshInMem = !force
      && this.embedded
      && _bootstrapCache.memAt > 0
      && (now - _bootstrapCache.memAt) < BOOTSTRAP_FRESH_MS
      && _bootstrapCache.agents.length > 0;
    if (hasWarmCache) {
      this.agents = _bootstrapCache.agents;
      this.accessModes = _bootstrapCache.accessModes;
      this.effortLevels = _bootstrapCache.effortLevels;
      this.projects = _bootstrapCache.projects;
      this.modes = _bootstrapCache.modes;
      this.planLimits = _bootstrapCache.planLimits;
      this.remoteNodes = _bootstrapCache.remoteNodes;
      this._ensureValidTargets();
      if (this.activeConvId) this._syncSelectionFromConversation();
      this.emit('bootstrap');
      if (isFreshInMem) return;
    }

    const prevSig = bootstrapSig(this);
    const agentQs = new URLSearchParams();
    if (cwd) agentQs.set('cwd', cwd);
    if (projectId) agentQs.set('projectId', projectId);
    const agentUrl = agentQs.toString() ? `/api/v2/agents?${agentQs.toString()}` : '/api/v2/agents';
    this._bootstrapInflight = true;
    let agentsRes, projectsRes, convsRes, impRes, modesRes, limitsRes, nodesRes;
    try {
      [agentsRes, projectsRes, convsRes, impRes, modesRes, limitsRes, nodesRes] = await Promise.all([
        api(agentUrl).catch(() => ({ connections: [], accessModes: [], effortLevels: [] })),
        api('/api/v2/projects').catch(() => ({ projects: [] })),
        this.embedded ? Promise.resolve({ conversations: [] }) : api('/api/v2/conversations').catch(() => ({ conversations: [] })),
        this.embedded ? Promise.resolve({ items: [] }) : api('/api/v2/imported').catch(() => ({ items: [] })),
        api('/api/v2/modes').catch(() => ({ modes: [] })),
        api('/api/v2/plan-limits').catch(() => ({ planLimits: null })),
        api('/api/v2/remote-nodes').catch(() => ({ nodes: [] })),
      ]);
    } finally {
      this._bootstrapInflight = false;
    }
    if (this.disposed) return;

    this.agents = agentsRes.connections || [];
    this.remoteNodes = Array.isArray(nodesRes && nodesRes.nodes)
      ? nodesRes.nodes.filter(n => n && n.canUse !== false)
      : [];
    this.accessModes = agentsRes.accessModes || [];
    this.effortLevels = agentsRes.effortLevels || [];
    this.projects = projectsRes.projects || [];
    this.conversations = convsRes.conversations || [];
    this.imported = impRes.items || [];
    this.modes = modesRes.modes || [];
    this.planLimits = limitsRes.planLimits || null;

    // Guests only have access inside their shared project(s): if the initial agent
    // discovery returned empty before a project was known, retry with the first shared project.
    if (!this.agents.length && this.projects.length) {
      const p0 = this.projects[0];
      if (p0 && (p0.path || p0.id || p0.name)) {
        const retryQs = new URLSearchParams({ refresh: '0' });
        if (p0.path) retryQs.set('cwd', p0.path);
        if (p0.name || p0.id) retryQs.set('projectId', p0.name || p0.id);
        const retry = await api(`/api/v2/agents?${retryQs.toString()}`).catch(() => null);
        if (this.disposed) return;
        if (retry && Array.isArray(retry.connections) && retry.connections.length) {
          this.agents = retry.connections;
          if (retry.accessModes) this.accessModes = retry.accessModes;
          if (retry.effortLevels) this.effortLevels = retry.effortLevels;
        }
      }
    }

    if (this.agents.length) {
      const doneAt = Date.now();
      _bootstrapCache.at = doneAt;
      _bootstrapCache.memAt = doneAt;
      _bootstrapCache.agents = this.agents;
      _bootstrapCache.accessModes = this.accessModes;
      _bootstrapCache.effortLevels = this.effortLevels;
      _bootstrapCache.projects = this.projects;
      _bootstrapCache.modes = this.modes;
      _bootstrapCache.planLimits = this.planLimits;
      _bootstrapCache.remoteNodes = this.remoteNodes;
      persistBootstrapToStorage();
    }

    this._ensureValidTargets();
    if (this.activeConvId) this._syncSelectionFromConversation();
    if (!hasWarmCache || bootstrapSig(this) !== prevSig) {
      this.emit('bootstrap');
    }
  }

  async refreshAgents(refresh = true) {
    const execTarget = normalizeExecutionTarget(this.selectedExecutionTarget);
    const cwd = execTarget.kind === 'remote-node'
      ? (execTarget.cwd || '')
      : ((this.conversation && this.conversation.cwd) || this.draftCwd || '');
    const projectId = execTarget.kind === 'remote-node'
      ? ''
      : ((this.conversation && this.conversation.projectId) || this.selectedProjectId || '');
    const qs = new URLSearchParams({ refresh: refresh ? '1' : '0' });
    if (cwd) qs.set('cwd', cwd);
    if (projectId) qs.set('projectId', projectId);
    if (execTarget.kind === 'remote-node' && execTarget.nodeId) qs.set('nodeId', execTarget.nodeId);
    const res = await api(`/api/v2/agents?${qs.toString()}`);
    if (this.disposed) return;
    this.agents = res.connections || [];
    this._ensureValidTargets();
    this.emit('agents');
  }

  async refreshRemoteNodes() {
    const res = await api('/api/v2/remote-nodes').catch(() => null);
    if (this.disposed || !res) return;
    this.remoteNodes = Array.isArray(res.nodes)
      ? res.nodes.filter(n => n && n.canUse !== false)
      : [];
    this.emit('remote_nodes');
  }

  getSelectedRemoteNode() {
    const t = this.selectedExecutionTarget;
    if (!t || t.kind !== 'remote-node' || !t.nodeId) return null;
    return (this.remoteNodes || []).find(n => n && n.id === t.nodeId) || null;
  }

  async setExecutionTarget(nextTarget) {
    const normalized = normalizeExecutionTarget(nextTarget);
    this.selectedExecutionTarget = normalized;
    this.emit('remote_nodes');
    if (this.activeConvId && this.conversation) {
      const updated = await api(`/api/v2/conversations/${encodeURIComponent(this.activeConvId)}`, {
        method: 'PATCH',
        body: { executionTarget: normalized },
      }).catch(() => null);
      if (this.disposed) return;
      if (updated && updated.conversation) {
        this.conversation = updated.conversation;
      }
    }
    await this.refreshAgents(false).catch(() => {});
  }

  async refreshPlanLimits() {
    const res = await api('/api/v2/plan-limits').catch(() => null);
    if (this.disposed || !res) return;
    this.planLimits = res.planLimits || null;
    this.emit('agents');
  }

  async loadProjects() {
    const res = await api('/api/v2/projects').catch(() => null);
    if (this.disposed || !res) return;
    this.projects = res.projects || [];
    this.emit('bootstrap');
  }

  _ensureValidTargets() {
    const available = this.agents.filter(a => a.available && a.models && a.models.length);
    if (!available.length) return;
    // Keep any previously chosen targets that still exist
    const valid = (this.selectedTargets || []).filter(t =>
      available.some(c => c.agentId === t.agentId && (c.account || 'default') === (t.accountId || 'default'))
    );
    if (valid.length) {
      this.selectedTargets = valid;
      return;
    }
    // Prefer Antigravity Gemini 4 Neon if available, else first available agent
    const preferred = available.find(c => c.agentId === 'agy') || available[0];
    const model = preferred.models.find(m => m.id === preferred.defaultModelId) || preferred.models[0];
    this.selectedTargets = [{
      agentId: preferred.agentId,
      accountId: preferred.account || 'default',
      modelId: model.id,
      modelLabel: model.label,
    }];
    this.savePreferences('targets');
  }

  async loadConversations() {
    // Embedded mode delegates the sidebar to Chattering's main shell — skip redundant fetches.
    if (this.embedded) return;
    const q = this.selectedProjectId ? `?projectId=${encodeURIComponent(this.selectedProjectId)}` : '';
    const res = await api(`/api/v2/conversations${q}`);
    if (this.disposed) return;
    this.conversations = res.conversations || [];
    this.emit('conversations');
  }

  _applySnapshot(snap, { reason = 'conversation_opened' } = {}) {
    const convId = snap.conversation ? snap.conversation.id : null;
    this.activeConvId = convId;
    this.conversation = snap.conversation;
    this.canAct = snap.canAct !== false;
    this.loadingConvId = null;
    if (snap.conversation && snap.conversation.modeKey !== undefined) {
      this.selectedModeKey = snap.conversation.modeKey || '';
    }
    this.nodes = new Map((snap.nodes || []).map(n => [n.id, n]));
    this.liveActivityByNode = new Map();
    if (snap.liveActivity && typeof snap.liveActivity === 'object') {
      for (const [nid, act] of Object.entries(snap.liveActivity)) {
        if (nid && act && typeof act === 'object') this.liveActivityByNode.set(nid, act);
      }
    }
    this.stepNarrations = new Map();
    if (snap.stepNarrations && typeof snap.stepNarrations === 'object') {
      for (const [nid, nar] of Object.entries(snap.stepNarrations)) {
        if (nid && nar && typeof nar === 'object') this.stepNarrations.set(nid, nar);
      }
    }
    if (snap.stepRibbonConfig && typeof snap.stepRibbonConfig === 'object') {
      this.stepRibbonConfig = { ...this.stepRibbonConfig, ...snap.stepRibbonConfig };
    }
    if (reason === 'conversation_opened') {
      this._stepRibbonReqKeys.clear();
    }
    this.approvals = new Map((snap.approvals || []).map(a => [a.id, a]));
    this.queue = snap.queue || [];
    this.delegation = snap.delegation || null;
    this.delegationGraph = snap.delegationGraph || null;
    this.goal = snap.goal || null;
    this.goalAttempts = Array.isArray(snap.goalAttempts) ? snap.goalAttempts : [];
    this.computeGraphs = Array.isArray(snap.computeGraphs) ? snap.computeGraphs : [];
    this.activeGraphDetail = null;
    this.latestSeq = Number(snap.latestSeq || 0);
    // If this is a `[Graph]` worker conversation or a project with an active/recent
    // Compute Graph, hydrate its parent/project graph so Studio is always 1 click away.
    const cgMeta = snap.conversation && snap.conversation.meta && snap.conversation.meta.computeGraph;
    if (cgMeta && cgMeta.runId && !this.computeGraphs.some(r => r && r.id === cgMeta.runId)) {
      this.loadComputeGraph(cgMeta.runId).catch(() => {});
    } else if (!this.computeGraphs.length && snap.conversation && snap.conversation.projectId) {
      this.loadComputeGraphs({ projectId: snap.conversation.projectId, forConvId: snap.conversation.id }).catch(() => {});
    }
    if (!this.agents.length && this.canAct && !this._bootstrapInflight) {
      this.refreshAgents(false).catch(() => {});
    }
    this._syncSelectionFromConversation();
    this._subscribeWsToActive();
    this.emit(reason);
  }

  async openConversation(convId, { forceRefresh = false } = {}) {
    if (!convId) return null;
    if (this.activeConvId && this.activeConvId !== convId) {
      this._saveActiveToCache();
    }
    const seq = ++this._openSeq;
    if (this._openAbort) {
      try { this._openAbort.abort(); } catch {}
      this._openAbort = null;
    }

    const shouldRefresh = forceRefresh || (convId === this.activeConvId && Boolean(this.conversation));
    const memCached = !shouldRefresh ? _snapshotCache.get(convId) : null;
    const cached = memCached || (!shouldRefresh ? readPersistedSnapshot(convId) : null);
    if (cached) {
      // Touch LRU entry & paint immediately from memory or localStorage (<10ms).
      if (memCached) {
        _snapshotCache.delete(convId);
        _snapshotCache.set(convId, memCached);
      }
      this._applySnapshot(cached);
      // If WS isn't live yet (e.g. fresh mount) or we painted from localStorage,
      // silently revalidate in background so any unseen edits arrive promptly
      // without blocking instant paint.
      if (this.wsState !== 'live' || cached._fromStorage || cached._partialCached) {
        const bgCtrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
        this._openAbort = bgCtrl;
        api(`/api/v2/conversations/${encodeURIComponent(convId)}`, { signal: bgCtrl ? bgCtrl.signal : null })
          .then(fresh => {
            if (this.disposed || seq !== this._openSeq) return;
            this._openAbort = null;
            cacheSnapshot(fresh);
            if (cached._partialCached || Number(fresh.latestSeq || 0) > this.latestSeq || (fresh.nodes || []).length !== this.nodes.size) {
              this._applySnapshot(fresh, { reason: 'conversation_revalidated' });
            }
          })
          .catch(() => {});
      }
      return cached;
    }

    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    this._openAbort = ctrl;
    if (!forceRefresh) {
      this.loadingConvId = convId;
      this.emit('conversation_loading');
    }

    let snap;
    try {
      snap = await api(`/api/v2/conversations/${encodeURIComponent(convId)}`, {
        signal: ctrl ? ctrl.signal : null,
      });
    } catch (err) {
      if (err && err.name === 'AbortError') return null;
      if (seq === this._openSeq) {
        this.loadingConvId = null;
        this.emit('conversation_load_error');
      }
      throw err;
    }

    if (this.disposed || seq !== this._openSeq) return null;
    this._openAbort = null;
    cacheSnapshot(snap);
    this._applySnapshot(snap);
    return snap;
  }

  _syncSelectionFromConversation() {
    const convTarget = normalizeExecutionTarget(
      this.conversation && this.conversation.meta && this.conversation.meta.executionTarget
    );
    const prevKey = JSON.stringify(this.selectedExecutionTarget || { kind: 'local' });
    const nextKey = JSON.stringify(convTarget);
    this.selectedExecutionTarget = convTarget;
    if (prevKey !== nextKey && this.canAct) {
      this.refreshAgents(false).catch(() => {});
    }
    const path = this.getActivePath();
    let lastAsst = null;
    for (let i = path.length - 1; i >= 0; i--) {
      if (path[i] && path[i].kind === 'assistant' && (path[i].modelId || path[i].agentId)) {
        lastAsst = path[i];
        break;
      }
    }
    if (!lastAsst) return;
    if (lastAsst.effort && ['quick', 'normal', 'deep', 'max'].includes(lastAsst.effort)) {
      this.selectedEffort = lastAsst.effort;
    }
    if (lastAsst.agentId && (lastAsst.modelId || lastAsst.modelLabel)) {
      const acct = lastAsst.accountId || 'default';
      const conn = this.agents.find(c => c.agentId === lastAsst.agentId && (c.account || 'default') === acct);
      const rawId = lastAsst.modelId || lastAsst.modelLabel;
      const short = String(rawId).includes('/') ? String(rawId).slice(String(rawId).indexOf('/') + 1) : String(rawId);
      const matched = conn && Array.isArray(conn.models)
        ? findMatchingModel(conn.models, rawId)
        : null;
      this.selectedTargets = [{
        agentId: lastAsst.agentId,
        accountId: acct,
        modelId: matched ? matched.id : rawId,
        modelLabel: matched ? matched.label : (lastAsst.modelLabel || short),
      }];
    }
  }

  async openV1Key(v1Key) {
    if (!v1Key) return null;
    const knownConvId = _v1KeyToConvId.get(v1Key);
    if (knownConvId && _snapshotCache.has(knownConvId)) {
      return this.openConversation(knownConvId);
    }

    this._saveActiveToCache();
    const seq = ++this._openSeq;
    if (this._openAbort) {
      try { this._openAbort.abort(); } catch {}
      this._openAbort = null;
    }
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    this._openAbort = ctrl;
    this.loadingConvId = 'v1:' + v1Key;
    this.emit('conversation_loading');

    let res;
    try {
      res = await api('/api/v2/open-v1', {
        method: 'POST',
        body: { key: v1Key },
        signal: ctrl ? ctrl.signal : null,
      });
    } catch (err) {
      if (err && err.name === 'AbortError') return null;
      if (seq === this._openSeq) {
        this.loadingConvId = null;
        this.emit('conversation_load_error');
      }
      throw err;
    }

    if (this.disposed || seq !== this._openSeq) return null;
    this._openAbort = null;

    if (res && res.conversation && res.conversation.id) {
      _v1KeyToConvId.set(v1Key, res.conversation.id);
      if (Array.isArray(res.nodes)) {
        // Single round-trip: server returned the full snapshot directly!
        cacheSnapshot(res);
        this._applySnapshot(res);
        if (!this.embedded) this.loadConversations().catch(() => {});
        return res;
      }
      if (!this.embedded) this.loadConversations().catch(() => {});
      return this.openConversation(res.conversation.id);
    }
    this.loadingConvId = null;
    return null;
  }

  startBlankDraft({ cwd = '', projectId = '', area = '' } = {}) {
    this._saveActiveToCache();
    this._openSeq += 1;
    if (this._openAbort) {
      try { this._openAbort.abort(); } catch {}
      this._openAbort = null;
    }
    this.loadingConvId = null;
    this.activeConvId = null;
    this.conversation = null;
    this.canAct = true;
    this.nodes = new Map();
    this.liveActivityByNode = new Map();
    this.approvals = new Map();
    this.queue = [];
    this.delegation = null;
    this.delegationGraph = null;
    this.goal = null;
    this.goalAttempts = [];
    this.computeGraphs = [];
    this.allComputeGraphs = [];
    this.activeGraphDetail = null;
    this.latestSeq = 0;
    this.draftCwd = cwd || (projectId && (this.projects.find(p => p.id === projectId) || {}).path) || '';
    this.draftProjectId = projectId || '';
    this.draftArea = area || '';
    if (this.selectedExecutionTarget && this.selectedExecutionTarget.kind !== 'local') {
      this.selectedExecutionTarget = { kind: 'local' };
      this.refreshAgents(false).catch(() => {});
    } else {
      this.selectedExecutionTarget = { kind: 'local' };
    }
    // Restore the user's saved default preferences so opening an older conversation
    // never leaks its model/effort/mode into a brand-new conversation.
    const savedTargets = this._loadJson('ch2_targets', null);
    if (Array.isArray(savedTargets) && savedTargets.length) {
      this.selectedTargets = savedTargets;
      this._ensureValidTargets();
    }
    try {
      const savedEffort = localStorage.getItem('ch2_effort');
      if (savedEffort) this.selectedEffort = savedEffort;
      const savedMode = localStorage.getItem('ch2_mode');
      if (savedMode !== null) this.selectedModeKey = savedMode;
    } catch {}
    this._subscribeWsToActive();
    this.emit('draft_opened');
  }

  isActiveBusy() {
    for (const n of this.nodes.values()) {
      if (n.status === 'running' || n.status === 'waiting_approval') return true;
    }
    return false;
  }

  getActiveRunningNodes() {
    const out = [];
    for (const n of this.nodes.values()) {
      if (n && (n.status === 'running' || n.status === 'waiting_approval')) out.push(n);
    }
    return out;
  }

  getActiveRunningSubagents() {
    const out = [];
    for (const n of this.getActiveRunningNodes()) {
      const blocks = Array.isArray(n.blocks) ? n.blocks : [];
      for (const b of blocks) {
        if (!b || !Array.isArray(b.subagents)) continue;
        for (const s of b.subagents) {
          if (s && s.status === 'running') out.push(s);
        }
      }
    }
    return out;
  }

  getActiveSteerCapability() {
    const active = this.getActiveRunningNodes();
    if (active.length !== 1) return { supported: false, reason: '' };
    const node = active[0];
    if (node.status !== 'running') return { supported: false, reason: 'Waiting for your answer to a prompt first.' };
    const acct = node.accountId || 'default';
    const conn = (this.agents || []).find(c => c.agentId === node.agentId && (c.account || 'default') === acct);
    const cap = conn && conn.capabilities && conn.capabilities.steer;
    if (cap && cap.state === 'supported') return { supported: true, reason: '' };
    return { supported: false, reason: (cap && cap.reason) || '' };
  }

  canSteerActiveRun() {
    return this.getActiveSteerCapability().supported;
  }

  // Compute the root-to-head active path of nodes.
  getActivePath() {
    if (!this.conversation || !this.conversation.headNodeId) return [];
    const path = [];
    const seen = new Set();
    let cur = this.nodes.get(this.conversation.headNodeId);
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      path.push(cur);
      cur = cur.parentId ? this.nodes.get(cur.parentId) : null;
    }
    path.reverse();
    return path;
  }

  getChildren(parentId) {
    const out = [];
    for (const n of this.nodes.values()) {
      if ((n.parentId || null) === (parentId || null)) out.push(n);
    }
    return out;
  }

  // ---- WebSocket connection with automatic afterSeq catch-up ----
  connectWs() {
    if (this.disposed) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${location.host}${this.wsPath}`);
    this.ws = ws;
    this.wsState = 'connecting';
    this.emit('ws');

    ws.onopen = () => {
      if (this.disposed) { try { ws.close(); } catch {} return; }
      this.wsState = 'live';
      this._subscribeWsToActive();
      this.emit('ws');
    };

    ws.onmessage = ev => {
      if (this.disposed) return;
      clearTimeout(this._wakeProbeTimer);
      this._wakeProbeTimer = null;
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === 'subscribed') {
        if (Array.isArray(msg.events)) {
          for (const e of msg.events) this.applyEvent(e);
        }
        if (msg.conversationId === this.activeConvId && msg.liveActivity && typeof msg.liveActivity === 'object') {
          this.liveActivityByNode = new Map();
          for (const [nid, act] of Object.entries(msg.liveActivity)) {
            if (nid && act && typeof act === 'object') this.liveActivityByNode.set(nid, act);
          }
          this.emit('live_activity');
        }
        if (msg.conversationId) this._applyLiveNodes(msg.conversationId, msg.liveNodes);
      } else if (msg.type === 'resync_required' && this.activeConvId === msg.conversationId) {
        this.openConversation(this.activeConvId, { forceRefresh: true }).catch(() => {});
      } else if (msg.type === 'event' && msg.event) {
        this.applyEvent(msg.event);
      }
    };

    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      clearTimeout(this._wakeProbeTimer);
      this._wakeProbeTimer = null;
      if (this.disposed) return;
      this.wsState = 'offline';
      this.emit('ws');
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = setTimeout(() => this.connectWs(), 1500);
    };
  }

  // Wake / network-recovery catch-up: immediately reconnect a closed socket or
  // re-subscribe with `afterSeq` on an open socket, and recycle a silently
  // half-open socket if the server does not ack within 2.5 s after sleep.
  wakeReconnect(reason = 'visible') {
    if (this.disposed) return;
    if (typeof document !== 'undefined' && document.hidden && reason === 'visible') return;
    const now = Date.now();
    if (reason !== 'online' && now - this._lastWakeAt < 800) return;
    this._lastWakeAt = now;
    const sleptMs = this._hiddenAt > 0 ? (now - this._hiddenAt) : 0;
    this._hiddenAt = 0;

    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    clearTimeout(this._wakeProbeTimer);
    this._wakeProbeTimer = null;

    if (!this.ws || this.ws.readyState === WebSocket.CLOSED || this.ws.readyState === WebSocket.CLOSING) {
      this.ws = null;
      this.connectWs();
    } else if (this.ws.readyState === WebSocket.OPEN) {
      this._subscribeWsToActive();
      if (sleptMs > 15000 || reason === 'online') {
        const probingWs = this.ws;
        this._wakeProbeTimer = setTimeout(() => {
          this._wakeProbeTimer = null;
          if (this.disposed || this.ws !== probingWs) return;
          // Half-open socket survived sleep without close event: force clean reconnect.
          this.ws = null;
          try { probingWs.close(); } catch {}
          this.wsState = 'offline';
          this.emit('ws');
          this.connectWs();
        }, 2500);
      }
    }

    if (this.activeConvId && !this.conversation && !this.loadingConvId) {
      this.openConversation(this.activeConvId, { forceRefresh: true }).catch(() => {});
    }
  }

  _subscribeWsToActive() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({
      type: 'subscribe',
      conversationId: this.activeConvId,
      afterSeq: this.latestSeq,
      // Running answers stream as small patches (`node_stream`) instead of
      // whole-node snapshots; servers that predate this ignore the flag.
      features: { nodeStream: 1 },
    }));
  }

  // A live patch did not fit (missed or out of order): ask the server for the
  // exact live state again. Re-subscribing returns it in `liveNodes`; the full
  // HTTP refresh is the fallback if that does not heal it.
  _onLiveGap() {
    if (this._liveGapTimer || this.disposed) return;
    const convId = this.activeConvId;
    this._liveGapTimer = setTimeout(() => {
      this._liveGapTimer = null;
      if (this.disposed || this.activeConvId !== convId) return;
      this._liveGapStrikes = (this._liveGapStrikes || 0) + 1;
      if (this._liveGapStrikes > 2) {
        this._liveGapStrikes = 0;
        this.openConversation(convId, { forceRefresh: true }).catch(() => {});
      } else {
        this._subscribeWsToActive();
      }
    }, 120);
  }

  _applyLiveNodes(convId, liveNodes) {
    if (!Array.isArray(liveNodes) || !liveNodes.length || convId !== this.activeConvId) return;
    let changed = false;
    for (const n of liveNodes) {
      if (!n || !n.id || n.conversationId !== convId) continue;
      this.nodes.set(n.id, n);
      changed = true;
    }
    if (changed) {
      this._liveGapStrikes = 0;
      clearTimeout(this._liveGapTimer);
      this._liveGapTimer = null;
      this.emit('timeline');
    }
  }

  _applyNodeStream(evt) {
    const p = evt.payload || {};
    const cur = p.nodeId ? this.nodes.get(p.nodeId) : null;
    if (!cur || !Number.isInteger(p.liveSeq)) return;
    // Without a live snapshot this node cannot take patches yet; one arrives
    // with the subscription (`liveNodes`) or the next status change.
    if (!Number.isInteger(cur.liveSeq)) return;
    if (p.liveSeq <= cur.liveSeq) return;
    if (p.liveSeq !== cur.liveSeq + 1) { this._onLiveGap(); return; }
    const next = applyLivePatch(cur, p);
    if (!next) { this._onLiveGap(); return; }
    this.nodes.set(p.nodeId, next);
    this._emitTimelineOncePerFrame();
  }

  // Patches can arrive faster than a screen paints (several running answers,
  // a burst after a network stall). The data is always current; drawing
  // happens at most once per frame, and not at all in a hidden tab.
  _emitTimelineOncePerFrame() {
    if (typeof requestAnimationFrame !== 'function') { this.emit('timeline'); return; }
    if (this._timelineFrame) return;
    this._timelineFrame = requestAnimationFrame(() => {
      this._timelineFrame = 0;
      if (!this.disposed) this.emit('timeline');
    });
  }

  async refreshGoal() {
    const cid = this.activeConvId;
    if (!cid || this.disposed) return null;
    try {
      const res = await api(`/api/v2/conversations/${encodeURIComponent(cid)}/goal`);
      if (this.disposed || this.activeConvId !== cid) return null;
      this.goal = (res && res.goal) || null;
      this.goalAttempts = (res && Array.isArray(res.attempts)) ? res.attempts : [];
      this.emit('goal');
      return this.goal;
    } catch {
      return null;
    }
  }

  async refreshDelegationGraph() {
    const cid = this.activeConvId;
    if (!cid || this.disposed) return null;
    try {
      const res = await api(`/api/v2/conversations/${encodeURIComponent(cid)}/delegations`);
      if (this.disposed || this.activeConvId !== cid) return null;
      this.delegationGraph = (res && res.graph) || null;
      this.delegation = this.delegationGraph ? this.delegationGraph.currentDelegation : null;
      this.emit('delegations');
      return this.delegationGraph;
    } catch {
      return null;
    }
  }

  _scheduleDelegationGraphRefresh() {
    if (this._delegRefreshTimer || !this.activeConvId) return;
    this._delegRefreshTimer = setTimeout(() => {
      this._delegRefreshTimer = null;
      this.refreshDelegationGraph().catch(() => {});
    }, 120);
  }

  upsertComputeGraphRun(run, detail = null) {
    if (!run || !run.id) return;
    const mergeInto = arr => {
      const list = Array.isArray(arr) ? [...arr] : [];
      const idx = list.findIndex(r => r && r.id === run.id);
      if (idx >= 0) list[idx] = { ...list[idx], ...run };
      else list.unshift(run);
      return list;
    };
    this.computeGraphs = mergeInto(this.computeGraphs);
    this.allComputeGraphs = mergeInto(this.allComputeGraphs);
    if (detail && detail.run && detail.run.id === run.id) {
      this.activeGraphDetail = detail;
    } else if (this.activeGraphDetail && this.activeGraphDetail.run && this.activeGraphDetail.run.id === run.id) {
      this.activeGraphDetail = { ...this.activeGraphDetail, run: { ...this.activeGraphDetail.run, ...run } };
    }
    this.emit('compute_graph');
  }

  async loadComputeGraphs({ conversationId = null, projectId = null, all = false, forConvId = null } = {}) {
    if (this.disposed) return [];
    const params = new URLSearchParams({ limit: all ? '40' : '20' });
    if (!all && conversationId) params.set('conversationId', conversationId);
    if (!all && projectId) params.set('projectId', projectId);
    try {
      const res = await api(`/api/v2/graphs/runs?${params.toString()}`);
      if (this.disposed) return [];
      const runs = (res && Array.isArray(res.runs)) ? res.runs : [];
      if (all) {
        this.allComputeGraphs = runs;
        this.emit('compute_graph');
      } else if (!forConvId || forConvId === this.activeConvId) {
        this.computeGraphs = runs;
        this.emit('compute_graph');
      }
      return runs;
    } catch {
      return [];
    }
  }

  async loadComputeGraph(runId) {
    if (!runId || this.disposed) return null;
    const detail = await api(`/api/v2/graphs/runs/${encodeURIComponent(runId)}`);
    if (this.disposed || !detail || !detail.run) return null;
    this.upsertComputeGraphRun(detail.run, detail);
    return detail;
  }

  applyEvent(evt) {
    if (!evt) return;
    if (evt.transient) {
      if (evt.conversationId === this.activeConvId && evt.type === 'node_stream') {
        this._applyNodeStream(evt);
        return;
      }
      if (evt.conversationId === this.activeConvId && evt.type === 'node_activity') {
        const p = evt.payload || {};
        if (p.nodeId) {
          if (p.activity && typeof p.activity === 'object') this.liveActivityByNode.set(p.nodeId, p.activity);
          else this.liveActivityByNode.delete(p.nodeId);
          this.emit('live_activity');
        }
      }
      if (evt.conversationId === this.activeConvId && evt.type === 'step_ribbon_updated') {
        const p = evt.payload || {};
        if (p.nodeId && p.narration && typeof p.narration === 'object') {
          this.stepNarrations.set(p.nodeId, p.narration);
          this.emit('step_ribbon');
        }
      }
      return;
    }
    if (evt.conversationId === this.activeConvId) {
      if (evt.seq <= this.latestSeq) return; // strict monotonic deduplication!
      this.latestSeq = evt.seq;
    } else if (evt.conversationId && _snapshotCache.has(evt.conversationId)) {
      // Background conversation changed while we're looking elsewhere: drop its
      // cached snapshot so switching back always fetches the freshest state.
      _snapshotCache.delete(evt.conversationId);
    }

    const p = evt.payload || {};
    if (evt.type === 'goal_updated' || evt.type === 'goal_attempt_updated' || evt.type === 'goal_cleared') {
      if (evt.conversationId) _snapshotCache.delete(evt.conversationId);
      const goalId = (p.goal && p.goal.id) || (p.attempt && p.attempt.goalId) || p.goalId || null;
      const matchesActive = Boolean(
        this.activeConvId && (
          evt.conversationId === this.activeConvId
          || (this.goal && goalId && this.goal.id === goalId)
        )
      );
      if (matchesActive) {
        if (evt.type === 'goal_updated' && p.goal) {
          this.goal = p.goal;
          this.emit('goal');
        } else if (evt.type === 'goal_attempt_updated' && p.attempt) {
          const next = Array.isArray(this.goalAttempts) ? [...this.goalAttempts] : [];
          const idx = next.findIndex(a => a && a.id === p.attempt.id);
          if (idx >= 0) next[idx] = p.attempt;
          else next.push(p.attempt);
          next.sort((a, b) => (Number(a.roundNum || 0) - Number(b.roundNum || 0)) || (Number(a.seatIndex || 0) - Number(b.seatIndex || 0)) || Number(a.createdAt || 0) - Number(b.createdAt || 0));
          this.goalAttempts = next;
          this.emit('goal');
        } else if (evt.type === 'goal_cleared') {
          this.goal = null;
          this.goalAttempts = [];
          this.emit('goal');
        }
      }
      if (evt.type === 'goal_updated' || evt.type === 'goal_cleared') {
        this.loadConversations().catch(() => {});
      }
      return;
    }
    if (evt.type === 'graph_run_updated' || evt.type === 'graph_node_updated') {
      if (evt.conversationId) _snapshotCache.delete(evt.conversationId);
      const runId = p.runId || (p.run && p.run.id) || null;
      const matchesActive = Boolean(
        (this.activeConvId && (evt.conversationId === this.activeConvId || p.conversationId === this.activeConvId))
        || (this.activeGraphDetail && this.activeGraphDetail.run && runId && this.activeGraphDetail.run.id === runId)
        || (runId && Array.isArray(this.computeGraphs) && this.computeGraphs.some(r => r && r.id === runId))
      );
      if (matchesActive) {
        if (evt.type === 'graph_run_updated' && p.run) {
          this.upsertComputeGraphRun(p.run);
        } else if (evt.type === 'graph_node_updated' && p.node && runId) {
          if (this.activeGraphDetail && this.activeGraphDetail.run && this.activeGraphDetail.run.id === runId) {
            const nodes = Array.isArray(this.activeGraphDetail.nodes) ? [...this.activeGraphDetail.nodes] : [];
            const idx = nodes.findIndex(n => n && n.nodeId === p.node.nodeId);
            if (idx >= 0) nodes[idx] = { ...nodes[idx], ...p.node };
            else nodes.push(p.node);
            this.activeGraphDetail = { ...this.activeGraphDetail, nodes };
          }
          this.emit('compute_graph');
        }
      }
      return;
    }
    if (evt.type === 'delegation_created' || evt.type === 'delegation_updated') {
      const d = p.delegation || null;
      if (d) {
        if (d.rootConversationId) _snapshotCache.delete(d.rootConversationId);
        if (d.parentConversationId) _snapshotCache.delete(d.parentConversationId);
        if (d.childConversationId) _snapshotCache.delete(d.childConversationId);
      }
      const curRoot = (this.delegationGraph && this.delegationGraph.rootConversationId) || this.activeConvId;
      const touchesActive = Boolean(
        this.activeConvId && (
          evt.conversationId === this.activeConvId
          || (d && (
            d.rootConversationId === curRoot
            || d.rootConversationId === this.activeConvId
            || d.parentConversationId === this.activeConvId
            || d.childConversationId === this.activeConvId
          ))
        )
      );
      if (touchesActive) {
        this._scheduleDelegationGraphRefresh();
      }
      if (!p.progressOnly) {
        this.loadConversations().catch(() => {});
      }
      return;
    }
    if (evt.type === 'conversation_created' || evt.type === 'conversation_updated') {
      let headChanged = false;
      let projectChanged = false;
      let touchedActive = false;
      if (p.conversation) {
        if (this.conversation && this.conversation.id === p.conversation.id) {
          touchedActive = true;
          headChanged = !!(this.conversation.headNodeId && p.conversation.headNodeId && this.conversation.headNodeId !== p.conversation.headNodeId);
          projectChanged = String(this.conversation.projectId || '') !== String(p.conversation.projectId || '')
            || String(this.conversation.cwd || '') !== String(p.conversation.cwd || '');
          this.conversation = p.conversation;
          this.selectedExecutionTarget = normalizeExecutionTarget(
            p.conversation && p.conversation.meta && p.conversation.meta.executionTarget
          );
        }
        this.loadConversations().catch(() => {});
      }
      if (touchedActive) {
        this.emit('timeline');
        if (headChanged) this.emit('head_changed');
        if (projectChanged) this.emit('project_changed');
      }
      return;
    }
    if (evt.type === 'conversation_deleted') {
      if (p.id) _snapshotCache.delete(p.id);
      if (this.activeConvId === p.id) this.startBlankDraft();
      this.loadConversations().catch(() => {});
      return;
    }

    if (evt.conversationId !== this.activeConvId) {
      // Sidebar badge refresh for background conversations
      if (evt.type === 'approval_requested' || evt.type === 'approval_resolved' || evt.type === 'node_status') {
        this.loadConversations().catch(() => {});
      }
      return;
    }

    if (evt.type === 'node_created' && p.node) {
      this.nodes.set(p.node.id, p.node);
      if (p.headNodeId && this.conversation) this.conversation.headNodeId = p.headNodeId;
      this.emit('timeline');
    } else if ((evt.type === 'node_updated' || evt.type === 'node_status') && p.node) {
      this.nodes.set(p.node.id, p.node);
      if (p.node.status !== 'running') this.liveActivityByNode.delete(p.node.id);
      this.emit('timeline');
      if (evt.type === 'node_status') this.loadConversations().catch(() => {});
    } else if ((evt.type === 'approval_requested' || evt.type === 'approval_resolved') && p.approval) {
      this.approvals.set(p.approval.id, p.approval);
      this.emit('timeline');
      this.loadConversations().catch(() => {});
    } else if (evt.type === 'queue_updated') {
      this.queue = p.queue || [];
      this.emit('timeline');
    }
  }
}
