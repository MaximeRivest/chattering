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
  agents: [],
  accessModes: [],
  effortLevels: [],
  projects: [],
  modes: [],
  planLimits: null,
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
}

function persistBootstrapToStorage() {
  writeStorageJson(BOOTSTRAP_STORAGE_KEY, {
    at: _bootstrapCache.at,
    agents: _bootstrapCache.agents,
    accessModes: _bootstrapCache.accessModes,
    effortLevels: _bootstrapCache.effortLevels,
    projects: _bootstrapCache.projects,
    modes: _bootstrapCache.modes,
    planLimits: _bootstrapCache.planLimits,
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
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', this._onVisibilityChange);
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('online', this._onOnline);
      window.addEventListener('pageshow', this._onPageShow);
    }

    this.agents = [];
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
    this.approvals = new Map();   // approvalId -> approval
    this.queue = [];
    this.delegation = null;
    this.delegationGraph = null;
    this.latestSeq = 0;
    this._delegRefreshTimer = null;

    // Monotonic open-request guard & cancellation (prevents stale slow fetches
    // from ever overwriting a newer click).
    this._openSeq = 0;
    this._openAbort = null;
    this.loadingConvId = null;

    // Draft / user selection defaults (persisted locally)
    this.draftCwd = '';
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
    });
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

  async bootstrap({ cwd = '', projectId = '' } = {}) {
    this.connectWs();
    hydrateBootstrapFromStorage();
    const hasWarmCache = _bootstrapCache.at > 0
      && (Date.now() - _bootstrapCache.at) < BOOTSTRAP_CACHE_TTL_MS
      && _bootstrapCache.agents.length > 0;
    if (hasWarmCache) {
      this.agents = _bootstrapCache.agents;
      this.accessModes = _bootstrapCache.accessModes;
      this.effortLevels = _bootstrapCache.effortLevels;
      this.projects = _bootstrapCache.projects;
      this.modes = _bootstrapCache.modes;
      this.planLimits = _bootstrapCache.planLimits;
      this._ensureValidTargets();
      if (this.activeConvId) this._syncSelectionFromConversation();
      this.emit('bootstrap');
    }

    const agentQs = new URLSearchParams();
    if (cwd) agentQs.set('cwd', cwd);
    if (projectId) agentQs.set('projectId', projectId);
    const agentUrl = agentQs.toString() ? `/api/v2/agents?${agentQs.toString()}` : '/api/v2/agents';
    const [agentsRes, projectsRes, convsRes, impRes, modesRes, limitsRes] = await Promise.all([
      api(agentUrl).catch(() => ({ connections: [], accessModes: [], effortLevels: [] })),
      api('/api/v2/projects').catch(() => ({ projects: [] })),
      this.embedded ? Promise.resolve({ conversations: [] }) : api('/api/v2/conversations').catch(() => ({ conversations: [] })),
      this.embedded ? Promise.resolve({ items: [] }) : api('/api/v2/imported').catch(() => ({ items: [] })),
      api('/api/v2/modes').catch(() => ({ modes: [] })),
      api('/api/v2/plan-limits').catch(() => ({ planLimits: null })),
    ]);
    if (this.disposed) return;

    this.agents = agentsRes.connections || [];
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
      _bootstrapCache.at = Date.now();
      _bootstrapCache.agents = this.agents;
      _bootstrapCache.accessModes = this.accessModes;
      _bootstrapCache.effortLevels = this.effortLevels;
      _bootstrapCache.projects = this.projects;
      _bootstrapCache.modes = this.modes;
      _bootstrapCache.planLimits = this.planLimits;
      persistBootstrapToStorage();
    }

    this._ensureValidTargets();
    if (this.activeConvId) this._syncSelectionFromConversation();
    this.emit('bootstrap');
  }

  async refreshAgents(refresh = true) {
    const cwd = (this.conversation && this.conversation.cwd) || this.draftCwd || '';
    const projectId = (this.conversation && this.conversation.projectId) || this.selectedProjectId || '';
    const qs = new URLSearchParams({ refresh: refresh ? '1' : '0' });
    if (cwd) qs.set('cwd', cwd);
    if (projectId) qs.set('projectId', projectId);
    const res = await api(`/api/v2/agents?${qs.toString()}`);
    this.agents = res.connections || [];
    this._ensureValidTargets();
    this.emit('agents');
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

  _applySnapshot(snap) {
    const convId = snap.conversation ? snap.conversation.id : null;
    this.activeConvId = convId;
    this.conversation = snap.conversation;
    this.canAct = snap.canAct !== false;
    this.loadingConvId = null;
    if (snap.conversation && snap.conversation.modeKey !== undefined) {
      this.selectedModeKey = snap.conversation.modeKey || '';
    }
    this.nodes = new Map((snap.nodes || []).map(n => [n.id, n]));
    this.approvals = new Map((snap.approvals || []).map(a => [a.id, a]));
    this.queue = snap.queue || [];
    this.delegation = snap.delegation || null;
    this.delegationGraph = snap.delegationGraph || null;
    this.latestSeq = Number(snap.latestSeq || 0);
    if (!this.agents.length && this.canAct) {
      this.refreshAgents(false).catch(() => {});
    }
    this._syncSelectionFromConversation();
    this._subscribeWsToActive();
    this.emit('conversation_opened');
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
              this._applySnapshot(fresh);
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

  startBlankDraft({ cwd = '', projectId = '' } = {}) {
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
    this.approvals = new Map();
    this.queue = [];
    this.delegation = null;
    this.delegationGraph = null;
    this.latestSeq = 0;
    this.draftCwd = cwd || (projectId && (this.projects.find(p => p.id === projectId) || {}).path) || '';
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
    }));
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

  applyEvent(evt) {
    if (!evt) return;
    if (evt.conversationId === this.activeConvId) {
      if (evt.seq <= this.latestSeq) return; // strict monotonic deduplication!
      this.latestSeq = evt.seq;
    } else if (evt.conversationId && _snapshotCache.has(evt.conversationId)) {
      // Background conversation changed while we're looking elsewhere: drop its
      // cached snapshot so switching back always fetches the freshest state.
      _snapshotCache.delete(evt.conversationId);
    }

    const p = evt.payload || {};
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
      this.loadConversations().catch(() => {});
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
