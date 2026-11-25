// Chattering v2 Single-Timeline Client Store + WebSocket Sync (`afterSeq`).
//
// Zero dual-box reconciliation: every conversation has ONE snapshot (`nodes`,
// `approvals`, `queue`) updated strictly in monotonic `seq` order.

export async function api(path, { method = 'GET', body = null } = {}) {
  const opts = {
    method,
    headers: { 'Accept': 'application/json' },
    credentials: 'same-origin',
  };
  if (body != null) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(path, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.code = data.code || null;
    throw err;
  }
  return data;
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
    this.latestSeq = 0;

    // Draft / user selection defaults (persisted locally)
    this.draftCwd = '';
    this.selectedTargets = this._loadJson('ch2_targets', []);
    this.selectedEffort = localStorage.getItem('ch2_effort') || 'normal';
    this.selectedAccess = localStorage.getItem('ch2_access') || 'full';
    this.selectedModeKey = localStorage.getItem('ch2_mode') || '';
  }

  destroy() {
    this.disposed = true;
    clearTimeout(this.reconnectTimer);
    if (this.ws) {
      try { this.ws.close(); } catch {}
      this.ws = null;
    }
    this.listeners.clear();
  }

  _loadJson(key, fallback) {
    try {
      const v = localStorage.getItem(key);
      return v ? JSON.parse(v) : fallback;
    } catch {
      return fallback;
    }
  }

  savePreferences() {
    try {
      localStorage.setItem('ch2_targets', JSON.stringify(this.selectedTargets));
      localStorage.setItem('ch2_effort', this.selectedEffort);
      localStorage.setItem('ch2_access', this.selectedAccess);
      localStorage.setItem('ch2_mode', this.selectedModeKey || '');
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
        if (retry && Array.isArray(retry.connections) && retry.connections.length) {
          this.agents = retry.connections;
          if (retry.accessModes) this.accessModes = retry.accessModes;
          if (retry.effortLevels) this.effortLevels = retry.effortLevels;
        }
      }
    }

    this._ensureValidTargets();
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
    this.savePreferences();
  }

  async loadConversations() {
    const q = this.selectedProjectId ? `?projectId=${encodeURIComponent(this.selectedProjectId)}` : '';
    const res = await api(`/api/v2/conversations${q}`);
    this.conversations = res.conversations || [];
    this.emit('conversations');
  }

  async openConversation(convId) {
    const snap = await api(`/api/v2/conversations/${encodeURIComponent(convId)}`);
    this.activeConvId = convId;
    this.conversation = snap.conversation;
    this.canAct = snap.canAct !== false;
    if (snap.conversation && snap.conversation.modeKey !== undefined) {
      this.selectedModeKey = snap.conversation.modeKey || '';
    }
    this.nodes = new Map((snap.nodes || []).map(n => [n.id, n]));
    this.approvals = new Map((snap.approvals || []).map(a => [a.id, a]));
    this.queue = snap.queue || [];
    this.latestSeq = Number(snap.latestSeq || 0);
    if (!this.agents.length && this.canAct) {
      this.refreshAgents(false).catch(() => {});
    }
    this._syncSelectionFromConversation();
    this._subscribeWsToActive();
    this.emit('conversation_opened');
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
        ? conn.models.find(m => m.id === rawId || m.modelId === rawId || m.modelId === short || m.label === short)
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
    const res = await api('/api/v2/open-v1', { method: 'POST', body: { key: v1Key } });
    if (res && res.conversation && res.conversation.id) {
      await this.loadConversations();
      return this.openConversation(res.conversation.id);
    }
    return null;
  }

  startBlankDraft({ cwd = '', projectId = '' } = {}) {
    this.activeConvId = null;
    this.conversation = null;
    this.canAct = true;
    this.nodes = new Map();
    this.approvals = new Map();
    this.queue = [];
    this.latestSeq = 0;
    this.draftCwd = cwd || (projectId && (this.projects.find(p => p.id === projectId) || {}).path) || '';
    this._subscribeWsToActive();
    this.emit('draft_opened');
  }

  isActiveBusy() {
    for (const n of this.nodes.values()) {
      if (n.status === 'running' || n.status === 'waiting_approval') return true;
    }
    return false;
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
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.type === 'subscribed') {
        if (Array.isArray(msg.events)) {
          for (const e of msg.events) this.applyEvent(e);
        }
      } else if (msg.type === 'resync_required' && this.activeConvId === msg.conversationId) {
        this.openConversation(this.activeConvId).catch(() => {});
      } else if (msg.type === 'event' && msg.event) {
        this.applyEvent(msg.event);
      }
    };

    ws.onclose = () => {
      this.ws = null;
      if (this.disposed) return;
      this.wsState = 'offline';
      this.emit('ws');
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = setTimeout(() => this.connectWs(), 1500);
    };
  }

  _subscribeWsToActive() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify({
      type: 'subscribe',
      conversationId: this.activeConvId,
      afterSeq: this.latestSeq,
    }));
  }

  applyEvent(evt) {
    if (!evt) return;
    if (evt.conversationId === this.activeConvId) {
      if (evt.seq <= this.latestSeq) return; // strict monotonic deduplication!
      this.latestSeq = evt.seq;
    }

    const p = evt.payload || {};
    if (evt.type === 'conversation_created' || evt.type === 'conversation_updated') {
      let headChanged = false;
      let projectChanged = false;
      if (p.conversation) {
        if (this.conversation && this.conversation.id === p.conversation.id) {
          headChanged = !!(this.conversation.headNodeId && p.conversation.headNodeId && this.conversation.headNodeId !== p.conversation.headNodeId);
          projectChanged = String(this.conversation.projectId || '') !== String(p.conversation.projectId || '')
            || String(this.conversation.cwd || '') !== String(p.conversation.cwd || '');
          this.conversation = p.conversation;
        }
        this.loadConversations().catch(() => {});
      }
      this.emit('timeline');
      if (headChanged) this.emit('head_changed');
      if (projectChanged) this.emit('project_changed');
      return;
    }
    if (evt.type === 'conversation_deleted') {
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
