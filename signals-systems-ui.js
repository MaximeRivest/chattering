/* signals-systems-ui.js — Instant-feel Systems & Signals UI (design/118).
 *
 * Engineered for <5ms interactions:
 *   - 0ms stale-while-revalidate open from memory/sessionStorage (no "Loading…" flash)
 *   - Active-tab-first loading + compact list payloads (?compact=1&meta=0) + on-demand body cache
 *   - 0ms client-side source/unread/newsletter/search filtering (zero network wait per click)
 *   - 0ms optimistic archive/read/project/kind triage with targeted DOM updates (no scroll loss)
 *   - Keyboard triage on Feed: j/k move · Enter/o read · e archive · u unread · a automate · / search
 */
(function () {
  'use strict';

  const h = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fn = name => (typeof window[name] === 'function' ? window[name] : null);
  const call = (name, ...args) => { const f = fn(name); return f ? f(...args) : undefined; };
  const view = () => document.getElementById('view');
  const toast = m => call('toast', m);
  const errToast = m => (fn('errToast') ? fn('errToast')(m) : console.error(m));

  const CACHE_KEY = 'chattering.systemsUiCache.v1';

  async function api(url, opts) {
    const r = await fetch(url, opts);
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(data.error || r.statusText || 'request failed'), { status: r.status });
    return data;
  }
  const post = (url, body) => api(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
  const put = (url, body) => api(url, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });

  function ago(ts) {
    if (!ts) return '';
    const d = Date.parse(ts);
    if (!Number.isFinite(d)) return '';
    const diffMin = Math.round((Date.now() - d) / 60000);
    if (diffMin < -1) {
      const f = Math.abs(diffMin);
      if (f < 60) return 'in ' + f + 'm';
      const fh = Math.round(f / 60);
      if (fh < 24) return 'in ' + fh + 'h';
      const fd = Math.round(fh / 24);
      return fd < 14 ? 'in ' + fd + 'd' : new Date(d).toLocaleDateString();
    }
    if (diffMin < 1) return 'now';
    if (diffMin < 60) return diffMin + 'm';
    const hr = Math.round(diffMin / 60);
    if (hr < 24) return hr + 'h';
    const days = Math.round(hr / 24);
    return days === 1 ? '1d' : (days < 14 ? days + 'd' : new Date(d).toLocaleDateString());
  }

  function phoneSignalsBridge() {
    try { return (window.ChatteringSignals && typeof window.ChatteringSignals.status === 'function') ? window.ChatteringSignals : null; }
    catch { return null; }
  }

  const fullBodyCache = new Map(); // sigId -> full signal object

  const state = {
    lane: 'personal', // 'personal' | 'team'
    teamSubtab: 'team-signals', // 'team-signals' | 'team-connectors' | 'team-systems'
    tab: 'systems', // 'systems' | 'signals' | 'sources' | 'graphs'
    projectFilter: '',
    systemsData: null,
    signalsData: null,
    graphsData: null,
    allItems: [],
    remoteSearchItems: null, // populated only when searching archive >2 chars
    expandedSlug: null,
    expandedDetail: null,
    expandedSigId: null,
    selectedSigId: null,
    lastArchived: null, // { item, timer }
    expandedDevice: null, // 'android' | 'desktop' | null
    editingSystem: null,
    editingConnector: null,
    draftPrompt: '',
    drafting: false,
    signalFilters: { source: '', q: '', unreadOnly: false, bucket: '' }, // bucket: '' | 'direct' | 'newsletter'
    newWebhookToken: null,
    testResult: null,
    phoneStatus: null,
  };

  function hydrateCache() {
    if (state.systemsData || state.signalsData) return;
    try {
      const raw = sessionStorage.getItem(CACHE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (parsed.systemsData) state.systemsData = parsed.systemsData;
      if (parsed.signalsData) {
        state.signalsData = parsed.signalsData;
        state.allItems = Array.isArray(parsed.signalsData.items) ? parsed.signalsData.items : [];
      }
    } catch {}
  }

  let persistTimer = null;
  function persistCache() {
    clearTimeout(persistTimer);
    persistTimer = setTimeout(() => {
      try {
        const liteItems = (state.allItems || []).slice(0, 80).map(s => ({
          ...s,
          body: String(s.body || '').slice(0, 200),
          bodyTruncated: s.bodyTruncated || String(s.body || '').length > 200,
          raw: s.raw && s.raw.isNewsletter ? { isNewsletter: true } : {},
        }));
        sessionStorage.setItem(CACHE_KEY, JSON.stringify({
          systemsData: state.systemsData,
          signalsData: state.signalsData ? { ...state.signalsData, items: liteItems } : null,
        }));
      } catch {}
    }, 400);
  }

  function onPage() { return document.body.classList.contains('systems-page'); }

  function readPhoneStatus() {
    const b = phoneSignalsBridge();
    if (!b) return null;
    try { state.phoneStatus = JSON.parse(b.status()); } catch { state.phoneStatus = null; }
    return state.phoneStatus;
  }

  async function syncPhoneFilterFromServer() {
    const b = phoneSignalsBridge();
    if (!b || typeof b.setFilter !== 'function') return;
    try {
      const data = await api('/api/signals/rules');
      const af = data && data.rules && data.rules.androidFilter;
      if (af && typeof af.enabled === 'boolean') {
        b.setFilter(Boolean(af.enabled), af.mode || 'allowlist', JSON.stringify(af.packages || []));
        readPhoneStatus();
      }
    } catch {}
  }

  async function drainPhoneSignalSpool() {
    const b = phoneSignalsBridge();
    if (!b || typeof b.drainSpool !== 'function') return;
    try {
      const raw = JSON.parse(b.drainSpool() || '[]');
      if (!Array.isArray(raw) || !raw.length) return;
      const items = raw.map(x => x && x.signal).filter(Boolean);
      const files = raw.map(x => x && x.file).filter(Boolean);
      if (!items.length) return;
      await post('/api/signals/ingest', { items });
      if (files.length && typeof b.ackSpool === 'function') b.ackSpool(JSON.stringify(files));
      readPhoneStatus();
    } catch {}
  }

  function ingestLocalItems(items) {
    const list = Array.isArray(items) ? items : [];
    for (const s of list) {
      if (s && s.id && !s.bodyTruncated && s.body && s.body.length > 280) {
        fullBodyCache.set(s.id, s);
      }
    }
    state.allItems = list;
  }

  async function loadSystems() {
    state.systemsData = await api('/api/systems');
    if (typeof window.recordSpaceProjectCounts === 'function' && state.systemsData && Array.isArray(state.systemsData.systems)) {
      window.recordSpaceProjectCounts('systems', state.systemsData.systems);
    }
    persistCache();
    syncExternalBadges();
    return state.systemsData;
  }

  async function loadGraphs() {
    try {
      const qs = state.projectFilter ? '?projectId=' + encodeURIComponent(state.projectFilter) + '&limit=40' : '?limit=40';
      const data = await api('/api/v2/graphs/runs' + qs);
      state.graphsData = Array.isArray(data && data.runs) ? data.runs : [];
    } catch {
      state.graphsData = [];
    }
    return state.graphsData;
  }

  function syncExternalBadges() {
    if (typeof window.updateSpaceBadges !== 'function') return;
    const patch = {};
    if (state.systemsData && Array.isArray(state.systemsData.systems)) {
      patch.activeSystems = state.systemsData.systems.filter(s => s && s.enabled).length;
    }
    if (state.signalsData) {
      patch.unreadSignals = computeLocalStats().unread;
    }
    if (Object.keys(patch).length) window.updateSpaceBadges(patch);
  }

  let signalsReq = null;
  async function loadSignals({ meta = true, limit = 80 } = {}) {
    const qs = new URLSearchParams({ compact: '1', limit: String(limit) });
    if (!meta) qs.set('meta', '0');
    const p = api('/api/signals?' + qs.toString()).then(data => {
      if (meta || !state.signalsData) {
        state.signalsData = data;
      } else {
        state.signalsData = { ...state.signalsData, items: data.items, stats: data.stats };
      }
      ingestLocalItems(data.items);
      persistCache();
      syncExternalBadges();
      return state.signalsData;
    });
    signalsReq = p;
    try { return await p; } finally { if (signalsReq === p) signalsReq = null; }
  }

  async function loadFullSignal(id) {
    if (fullBodyCache.has(id)) return fullBodyCache.get(id);
    const local = state.allItems.find(x => x.id === id);
    if (local && !local.bodyTruncated) {
      fullBodyCache.set(id, local);
      return local;
    }
    try {
      const d = await api('/api/signals/item?id=' + encodeURIComponent(id));
      if (d && d.item) {
        fullBodyCache.set(id, d.item);
        const idx = state.allItems.findIndex(x => x.id === id);
        if (idx >= 0) state.allItems[idx] = { ...state.allItems[idx], ...d.item, bodyTruncated: false };
        return d.item;
      }
    } catch {}
    return local || null;
  }

  function sourceLabel(s) {
    return ({
      github: 'GitHub', email: 'Email', slack: 'Slack', prolific: 'Prolific',
      calendar: 'Calendar', web: 'Web', android: 'Phone', desktop: 'Desktop',
      meeting: 'Meeting', reading: 'Reading', sms: 'SMS', webhook: 'Webhook', system: 'System',
    })[s] || s;
  }

  function triggerSummary(t) {
    if (!t) return '';
    if (t.kind === 'signal') {
      const f = t.filter || {};
      const s = (f.sources && f.sources.length) ? f.sources.map(sourceLabel).join(', ') : 'any source';
      const extra = [
        f.channels && f.channels.length ? f.channels.join(', ') : '',
        f.senders && f.senders.length ? `from ${f.senders.join(', ')}` : '',
        f.contains && f.contains.length ? `"${f.contains[0]}"` : '',
      ].filter(Boolean).join(' · ');
      return extra ? `When ${s} (${extra})` : `When ${s} arrives`;
    }
    if (t.kind === 'schedule') return t.cron ? `Schedule · ${t.cron}` : `Every ${Math.round((t.intervalSec || 3600) / 60)}m`;
    if (t.kind === 'check') return `Check · ${(t.command || '').slice(0, 40)}`;
    return 'On webhook';
  }

  function computeLocalStats() {
    const bySource = {};
    let unread = 0;
    for (const s of state.allItems) {
      if (!s || s.archived) continue;
      if (!s.read) unread++;
      if (!bySource[s.source]) bySource[s.source] = { count: 0, unread: 0 };
      bySource[s.source].count++;
      if (!s.read) bySource[s.source].unread++;
    }
    const serverStats = (state.signalsData && state.signalsData.stats) || null;
    const total = Math.max(state.allItems.length, (serverStats && serverStats.total) || 0);
    return {
      total,
      unread: serverStats ? Math.min(serverStats.unread, Math.max(unread, serverStats.unread - 0)) : unread,
      localUnread: unread,
      bySource: (serverStats && serverStats.bySource && Object.keys(serverStats.bySource).length)
        ? { ...serverStats.bySource, ...bySource }
        : bySource,
    };
  }

  function getFilteredSignals() {
    const f = state.signalFilters;
    const base = (f.q && f.q.trim().length >= 2 && Array.isArray(state.remoteSearchItems))
      ? mergeUniqueById(state.allItems, state.remoteSearchItems)
      : state.allItems;
    const q = String(f.q || '').trim().toLowerCase();
    return base.filter(s => {
      if (!s || s.archived) return false;
      if (state.projectFilter) {
        const projs = Array.isArray(s.projects) ? s.projects : [];
        const clsProj = s.classification && s.classification.project;
        if (!projs.includes(state.projectFilter) && clsProj !== state.projectFilter) return false;
      }
      if (f.source && s.source !== f.source) return false;
      if (f.unreadOnly && s.read) return false;
      const isNews = Boolean(s.raw && s.raw.isNewsletter);
      if (f.bucket === 'newsletter' && !isNews) return false;
      if (f.bucket === 'direct' && isNews) return false;
      if (q) {
        const hay = `${s.title || ''} ${s.sender || ''} ${s.channel || ''} ${s.account || ''} ${s.body || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function mergeUniqueById(a, b) {
    const seen = new Set();
    const out = [];
    for (const item of [...(a || []), ...(b || [])]) {
      if (!item || !item.id || seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
    }
    return out;
  }

  // ---- Main Render ---------------------------------------------------------

  function render() {
    const host = view();
    if (!host || !onPage()) return;
    const sysList = (state.systemsData && state.systemsData.systems) || [];
    const connectors = (state.signalsData && state.signalsData.connectors) || [];
    const graphs = Array.isArray(state.graphsData) ? state.graphsData : [];
    const activeSystems = sysList.filter(s => s.enabled).length;
    const isFeed = state.tab === 'signals';
    const projBadge = state.projectFilter
      ? `<button type="button" class="sys-pill active" data-act="clear-project-filter" title="Clear project filter">${h(state.projectFilter)} ×</button>`
      : '';

    const headTabs = isFeed
      ? `<div class="sys-tabs" role="tablist">
          ${projBadge}
          <button type="button" class="sys-tab" data-sys-tab="sources">Sources<span class="sys-cnt" id="sysCntSources">${connectors.length || ''}</span></button>
          <button type="button" class="sys-tab" data-sys-tab="systems">Automations<span class="sys-cnt" id="sysCntSystems">${sysList.length ? activeSystems : ''}</span></button>
        </div>`
      : `<div class="sys-tabs" role="tablist">
          ${projBadge}
          <button type="button" class="sys-tab${state.tab === 'systems' ? ' active' : ''}" data-sys-tab="systems">Systems<span class="sys-cnt" id="sysCntSystems">${sysList.length ? activeSystems : ''}</span></button>
          <button type="button" class="sys-tab${state.tab === 'sources' ? ' active' : ''}" data-sys-tab="sources">Sources<span class="sys-cnt" id="sysCntSources">${connectors.length || ''}</span></button>
          <button type="button" class="sys-tab" data-act="open-programs">AI Programs</button>
          <button type="button" class="sys-tab${state.tab === 'graphs' ? ' active' : ''}" data-sys-tab="graphs">Compute Graphs<span class="sys-cnt" id="sysCntGraphs">${graphs.length || ''}</span></button>
        </div>`;

    const laneHtml = (window.TeamSignalsUI && typeof window.TeamSignalsUI.renderLaneSwitcherHtml === 'function')
      ? window.TeamSignalsUI.renderLaneSwitcherHtml(state.lane)
      : '';
    const isTeamLane = state.lane === 'team' && window.TeamSignalsUI;

    host.innerHTML = `<div class="sys-wrap" data-systems-root="1">
      <div class="sys-head">
        <h1>${isTeamLane ? 'Team Signals &amp; Automations' : (isFeed ? 'Feed' : 'Automations')}</h1>
        ${isTeamLane ? '' : headTabs}
      </div>
      ${laneHtml}
      <div id="sysBody">${
        isTeamLane ? ''
        : state.tab === 'systems' ? renderSystemsTab()
        : state.tab === 'signals' ? renderSignalsTab()
        : state.tab === 'graphs' ? renderGraphsTab()
        : renderSourcesTab()
      }</div>
    </div>`;

    bindEvents(host);
    if (isTeamLane) {
      const bodyEl = document.getElementById('sysBody');
      if (bodyEl) window.TeamSignalsUI.mount(bodyEl, { subtab: state.teamSubtab, projectFilter: state.projectFilter });
    }
    call('syncSpaceStrip');
  }

  function updateTabCounts() {
    const sysList = (state.systemsData && state.systemsData.systems) || [];
    const connectors = (state.signalsData && state.signalsData.connectors) || [];
    const graphs = Array.isArray(state.graphsData) ? state.graphsData : [];
    const elS = document.getElementById('sysCntSystems');
    const elC = document.getElementById('sysCntSources');
    const elG = document.getElementById('sysCntGraphs');
    if (elS) elS.textContent = sysList.length ? String(sysList.filter(s => s.enabled).length) : '';
    if (elC) elC.textContent = connectors.length ? String(connectors.length) : '';
    if (elG) elG.textContent = graphs.length ? String(graphs.length) : '';
    syncExternalBadges();
  }

  function renderGraphsTab() {
    const runs = Array.isArray(state.graphsData) ? state.graphsData : null;
    if (runs === null) return '<div class="sys-sub">Loading compute graphs…</div>';
    const head = `<div class="sys-actions" style="margin-bottom:14px;justify-content:space-between;align-items:center;">
      <span class="sys-sub">Multi-step cognitive workflows with isolated worktrees, quorum planning &amp; deterministic verification.</span>
      <button type="button" class="sys-btn primary sm" data-act="new-compute-graph">+ New Compute Graph</button>
    </div>`;
    if (!runs.length) {
      return head + `<div class="sys-empty">No compute graph runs${state.projectFilter ? ` in ${h(state.projectFilter)}` : ''} yet. Launch one from here or from any conversation's <code>⋯</code> menu.</div>`;
    }
    const rows = runs.map(r => {
      const status = String(r.status || 'running');
      const tone = status === 'completed' || status === 'applied' ? 'done' : status === 'failed' || status === 'cancelled' ? 'error' : 'running';
      const title = r.title || r.goal || r.id;
      const meta = [r.projectId || '', status, r.updatedAt ? ago(r.updatedAt) : ''].filter(Boolean).join(' · ');
      const convHref = r.conversationId ? `#v2=${encodeURIComponent(r.conversationId)}&studio=cg&run=${encodeURIComponent(r.id)}` : '';
      return `<div class="sys-row">
        <div class="sys-row-main">
          <div class="sys-row-left">
            <span class="sys-dot ${tone}" title="${h(status)}"></span>
            <div class="sys-row-text">
              <div class="sys-row-title"><span>${h(title)}</span>${r.projectId ? `<span class="sys-tag">${h(r.projectId)}</span>` : ''}</div>
              <div class="sys-row-sub">${h(meta)}</div>
            </div>
          </div>
          <div class="sys-row-right">
            ${convHref ? `<a href="${h(convHref)}" class="sys-btn ghost sm">Open Studio →</a>` : ''}
          </div>
        </div>
      </div>`;
    }).join('');
    return head + `<div class="sys-list">${rows}</div>`;
  }

  // ---- Tab 1: Systems ------------------------------------------------------

  function renderSystemsTab() {
    const rawList = (state.systemsData && state.systemsData.systems) || [];
    const list = state.projectFilter ? rawList.filter(s => s && s.project === state.projectFilter) : rawList;
    const composer = `<div class="sys-composer">
      <textarea id="sysPromptInput" class="sys-prompt-input" rows="1" placeholder="What should Chattering watch or handle in the background?">${h(state.draftPrompt)}</textarea>
      <button type="button" class="sys-btn primary" data-act="draft-system" ${state.drafting ? 'disabled' : ''}>${state.drafting ? 'Drafting…' : 'Create'}</button>
    </div>`;

    const editorHtml = state.editingSystem ? renderSystemEditor(state.editingSystem) : '';

    if (!list.length && !state.editingSystem) {
      return composer + `<div class="sys-empty">
        Describe anything above — e.g. <em>“When CI fails or a PR opens on any of my projects or Bigspin, inspect it with recent Slack/email/meeting context and ping me if needed.”</em>
      </div>`;
    }

    const rows = list.map(sys => {
      const expanded = state.expandedSlug === sys.slug && !(state.editingSystem && state.editingSystem.slug === sys.slug);
      const last = sys.lastRun;
      const trig = triggerSummary((sys.triggers || [])[0]);
      const subtitle = sys.summary || trig;
      return `<div class="sys-row" data-system-slug="${h(sys.slug)}">
        <div class="sys-row-main">
          <div class="sys-row-left">
            <label class="sys-switch" title="${sys.enabled ? 'Pause' : 'Turn on'}">
              <input type="checkbox" data-act="toggle-system" data-slug="${h(sys.slug)}" ${sys.enabled ? 'checked' : ''}>
            </label>
            <div class="sys-row-text" data-act="expand-system" data-slug="${h(sys.slug)}">
              <div class="sys-row-title">
                <span>${h(sys.name)}</span>
                ${sys.project ? `<span class="sys-tag">${h(sys.project)}</span>` : ''}
              </div>
              <div class="sys-row-sub">${h(subtitle)}</div>
            </div>
          </div>
          <div class="sys-row-right">
            ${last ? `<span class="sys-dot ${h(last.status)}" title="${h(last.status)}"></span><span class="sys-tag">${h(ago(last.startedAt))}</span>` : '<span class="sys-tag">ready</span>'}
            <button type="button" class="sys-btn ghost sm" data-act="run-system" data-slug="${h(sys.slug)}">Run</button>
            <button type="button" class="sys-btn ghost sm" data-act="edit-system" data-slug="${h(sys.slug)}">Edit</button>
          </div>
        </div>
        ${expanded ? renderSystemDetailDrawer(sys) : ''}
      </div>`;
    }).join('');

    return composer + editorHtml + `<div class="sys-list">${rows}</div>`;
  }

  function renderSystemDetailDrawer(sys) {
    const runs = (state.expandedDetail && state.expandedDetail.slug === sys.slug && state.expandedDetail.runs) || [];
    const webhooks = (state.expandedDetail && state.expandedDetail.slug === sys.slug && state.expandedDetail.webhooks) || [];
    const trig = triggerSummary((sys.triggers || [])[0]);
    const whNotice = state.newWebhookToken && state.newWebhookToken.systemSlug === sys.slug
      ? `<div class="sys-sig-body"><strong>Webhook URL (shown once):</strong>\nPOST ${h(location.origin + state.newWebhookToken.path)}</div>`
      : '';
    const runsHtml = runs.length
      ? runs.slice(0, 8).map(r => `<div class="sys-run-row">
          <span style="display:flex;align-items:center;gap:7px;min-width:0;">
            <span class="sys-dot ${h(r.status)}"></span>
            <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${h(r.summary || r.error || r.status)}</span>
          </span>
          <span class="sys-actions">
            <span class="sys-sub">${h(ago(r.startedAt))}</span>
            ${r.conversationId ? `<a href="#chat=v2:${encodeURIComponent(r.conversationId)}" class="sys-btn ghost sm">Open →</a>` : ''}
          </span>
        </div>`).join('')
      : '<div class="sys-sub">No runs yet.</div>';

    return `<div class="sys-drawer">
      <div class="sys-sub">${h(trig)} · ${h(sys.execution.agentId)} (${h(sys.execution.accessMode)})</div>
      <div class="sys-runs">${runsHtml}</div>
      ${whNotice}
      <div class="sys-actions">
        ${sys.promptPath ? `<button type="button" class="sys-btn sm" data-act="open-file" data-path="${h(sys.promptPath)}">Open prompt.md</button>` : ''}
        <button type="button" class="sys-btn ghost sm" data-act="create-webhook" data-slug="${h(sys.slug)}">+ Webhook</button>
        <button type="button" class="sys-btn ghost sm danger" data-act="delete-system" data-slug="${h(sys.slug)}">Delete</button>
      </div>
      ${webhooks.length ? `<div class="sys-sub">Webhooks: ${webhooks.map(w => `<code>${h(w.id)}</code> <button type="button" class="sys-btn ghost sm" data-act="revoke-webhook" data-slug="${h(sys.slug)}" data-wh="${h(w.id)}">Revoke</button>`).join(' ')}</div>` : ''}
    </div>`;
  }

  function renderSystemEditor(sys) {
    const projects = (state.systemsData && state.systemsData.projects) || [];
    const t0 = (sys.triggers && sys.triggers[0]) || { kind: 'signal', filter: {} };
    const f = (t0.kind === 'signal' && t0.filter) || {};
    const srcSet = new Set(f.sources || []);
    const allSources = ['github', 'email', 'slack', 'prolific', 'calendar', 'web', 'android', 'desktop', 'meeting', 'reading'];

    return `<div class="sys-sheet">
      <div class="sys-sheet-head">
        <div class="sys-sheet-title">${sys._isNew ? 'New system' : h(sys.name)}</div>
        <button type="button" class="sys-btn ghost sm" data-act="cancel-edit-system">Close</button>
      </div>
      <div class="sys-field">
        <label>Name</label>
        <input id="edSysName" value="${h(sys.name || '')}" placeholder="e.g. Urgent email & Slack triage">
      </div>
      <div class="sys-field">
        <label>Instructions</label>
        <textarea id="edSysPrompt" placeholder="What should the agent do when triggered?">${h(sys.prompt || '')}</textarea>
      </div>
      <div class="sys-sub" style="margin-bottom:4px;">${h(triggerSummary(t0))} · ${h(sys.execution.agentId)} · notify: ${h(sys.notify.policy)}</div>

      <details class="sys-more">
        <summary>Trigger, filters, model &amp; limits</summary>
        <div class="sys-field"><label>Summary</label><input id="edSysSummary" value="${h(sys.summary || '')}"></div>
        <div class="sys-grid">
          <div class="sys-field"><label>Trigger</label><select id="edSysTrigKind">
            <option value="signal"${t0.kind === 'signal' ? ' selected' : ''}>Incoming signal</option>
            <option value="schedule"${t0.kind === 'schedule' ? ' selected' : ''}>Schedule</option>
            <option value="check"${t0.kind === 'check' ? ' selected' : ''}>Shell check</option>
            <option value="webhook"${t0.kind === 'webhook' ? ' selected' : ''}>Webhook</option>
          </select></div>
          <div class="sys-field"><label>Project</label><select id="edSysProject">
            <option value="">Auto (from signal)</option>
            ${projects.map(p => `<option value="${h(p.name)}"${sys.project === p.name ? ' selected' : ''}>${h(p.title || p.name)}</option>`).join('')}
          </select></div>
        </div>

        <div id="edTrigSignal" style="${t0.kind === 'signal' ? '' : 'display:none'}">
          <div class="sys-field">
            <label>Sources (none checked = any)</label>
            <div class="sys-actions">
              ${allSources.map(s => `<label class="sys-pill${srcSet.has(s) ? ' active' : ''}"><input type="checkbox" name="edSysSrc" value="${h(s)}" ${srcSet.has(s) ? 'checked' : ''} style="margin-right:4px;">${h(sourceLabel(s))}</label>`).join('')}
            </div>
          </div>
          <div class="sys-grid">
            <div class="sys-field"><label>Channels / Repos</label><input id="edSysChannels" value="${h((f.channels || []).join(', '))}"></div>
            <div class="sys-field"><label>Senders</label><input id="edSysSenders" value="${h((f.senders || []).join(', '))}"></div>
            <div class="sys-field"><label>Keywords</label><input id="edSysContains" value="${h((f.contains || []).join(', '))}"></div>
          </div>
        </div>

        <div id="edTrigSchedule" style="${t0.kind === 'schedule' ? '' : 'display:none'}">
          <div class="sys-grid">
            <div class="sys-field"><label>Cron (5-field)</label><input id="edSysCron" value="${h(t0.cron || '0 9 * * *')}"></div>
            <div class="sys-field"><label>Timezone</label><input id="edSysTz" value="${h(t0.tz || Intl.DateTimeFormat().resolvedOptions().timeZone || '')}"></div>
          </div>
        </div>

        <div id="edTrigCheck" style="${t0.kind === 'check' ? '' : 'display:none'}">
          <div class="sys-grid">
            <div class="sys-field"><label>Command</label><input id="edSysCheckCmd" value="${h(t0.command || '')}"></div>
            <div class="sys-field"><label>Fire when</label><select id="edSysCheckOn">
              <option value="nonzero"${t0.triggerOn === 'nonzero' ? ' selected' : ''}>Exit code ≠ 0</option>
              <option value="change"${t0.triggerOn === 'change' ? ' selected' : ''}>Output changes</option>
              <option value="match"${t0.triggerOn === 'match' ? ' selected' : ''}>Output matches</option>
              <option value="always"${t0.triggerOn === 'always' ? ' selected' : ''}>Every check</option>
            </select></div>
            <div class="sys-field"><label>Interval (sec)</label><input id="edSysCheckInterval" type="number" min="30" value="${h(t0.intervalSec || 300)}"></div>
          </div>
        </div>

        <div class="sys-grid">
          <div class="sys-field"><label>Harness</label><select id="edSysAgent">
            ${['pi', 'claude', 'codex', 'agy', 'muse'].map(a => `<option value="${a}"${sys.execution.agentId === a ? ' selected' : ''}>${a}</option>`).join('')}
          </select></div>
          <div class="sys-field"><label>Access</label><select id="edSysAccess">
            <option value="look"${sys.execution.accessMode === 'look' ? ' selected' : ''}>Read-only</option>
            <option value="ask"${sys.execution.accessMode === 'ask' ? ' selected' : ''}>Ask first</option>
            <option value="full"${sys.execution.accessMode === 'full' ? ' selected' : ''}>Full</option>
          </select></div>
          <div class="sys-field"><label>Threading</label><select id="edSysSession">
            <option value="fresh"${sys.execution.sessionPolicy === 'fresh' ? ' selected' : ''}>Fresh chat</option>
            <option value="per_thread"${sys.execution.sessionPolicy === 'per_thread' ? ' selected' : ''}>Per thread</option>
            <option value="persistent"${sys.execution.sessionPolicy === 'persistent' ? ' selected' : ''}>One ongoing chat</option>
          </select></div>
          <div class="sys-field"><label>Notifications</label><select id="edSysNotify">
            <option value="noteworthy"${sys.notify.policy === 'noteworthy' ? ' selected' : ''}>Only if noteworthy</option>
            <option value="always"${sys.notify.policy === 'always' ? ' selected' : ''}>Always</option>
            <option value="silent"${sys.notify.policy === 'silent' ? ' selected' : ''}>Silent</option>
          </select></div>
        </div>

        <div class="sys-field"><label>AI gate (optional filter prompt)</label><input id="edSysGate" value="${h((sys.gate && sys.gate.condition) || '')}" placeholder="Leave blank to skip"></div>
        <div class="sys-grid">
          <div class="sys-field"><label>Model override</label><input id="edSysModel" value="${h(sys.execution.modelId || '')}" placeholder="Default"></div>
          <div class="sys-field"><label>Account</label><input id="edSysAccount" value="${h(sys.execution.accountId || 'default')}"></div>
          <div class="sys-field"><label>Working folder</label><input id="edSysCwd" value="${h(sys.cwd || '')}"></div>
          <div class="sys-field"><label>Cooldown (s)</label><input id="edSysCooldown" type="number" min="0" value="${h((sys.limits && sys.limits.cooldownSec) ?? 60)}"></div>
          <div class="sys-field"><label>Max / day</label><input id="edSysMaxDay" type="number" min="1" value="${h((sys.limits && sys.limits.maxRunsPerDay) ?? 24)}"></div>
        </div>
        <label style="display:flex;align-items:center;gap:6px;font-size:12.5px;color:var(--text-dim);">
          <input type="checkbox" id="edSysAllowExtFull" ${sys.execution.allowExternalFull ? 'checked' : ''}>
          Allow full access on external triggers
        </label>
      </details>

      <div class="sys-actions">
        <button type="button" class="sys-btn primary" data-act="save-system" data-enable="1">Save &amp; Turn On</button>
        <button type="button" class="sys-btn" data-act="save-system" data-enable="0">Save Paused</button>
        <button type="button" class="sys-btn ghost" data-act="cancel-edit-system">Cancel</button>
      </div>
    </div>`;
  }

  // ---- Tab 2: Fast Feed (0ms local filtering + targeted DOM updates) -------

  function renderSignalDrawerHtml(sig) {
    const projects = (state.signalsData && state.signalsData.projects) || [];
    const full = fullBodyCache.get(sig.id) || sig;
    const cls = full.classification || {};
    const kind = cls.kind || 'unclassified';
    const proj = (full.projects && full.projects[0]) || cls.project || '';
    const atts = Array.isArray(full.attachments) ? full.attachments : [];
    const bodyText = full.body || '';
    const loadingMore = Boolean(full.bodyTruncated && !fullBodyCache.has(sig.id));

    return `<div class="sys-drawer" data-drawer-for="${h(sig.id)}">
      ${full.sender ? `<div class="sys-sub">From ${h(full.sender)}${full.channel ? ' · ' + h(full.channel) : ''}</div>` : ''}
      ${bodyText ? `<div class="sys-sig-body">${h(bodyText.slice(0, 8000))}${loadingMore ? '\n\n…loading full message' : ''}</div>` : ''}
      ${atts.length ? `<div class="sys-sub">Attachments: ${atts.map(a => h(a.name)).join(', ')}</div>` : ''}
      <div class="sys-actions">
        <button type="button" class="sys-btn sm" data-act="signal-to-system" data-id="${h(sig.id)}">Make a system</button>
        ${full.url ? `<a href="${h(full.url)}" target="_blank" rel="noopener" class="sys-btn ghost sm">Open ↗</a>` : ''}
        <button type="button" class="sys-btn ghost sm" data-act="sig-toggle-read" data-id="${h(sig.id)}" data-read="${full.read ? '0' : '1'}">${full.read ? 'Mark unread' : 'Mark read'}</button>
        <button type="button" class="sys-btn ghost sm" data-act="sig-archive" data-id="${h(sig.id)}">Archive</button>
        <select data-act="sig-set-project" data-id="${h(sig.id)}" style="background:var(--surface-1);color:var(--text);border:1px solid var(--border);border-radius:999px;padding:3px 9px;font-size:12px;">
          <option value="">No project</option>
          ${projects.map(p => `<option value="${h(p.name)}"${proj === p.name ? ' selected' : ''}>${h(p.title || p.name)}</option>`).join('')}
        </select>
        <select data-act="sig-set-kind" data-id="${h(sig.id)}" style="background:var(--surface-1);color:var(--text);border:1px solid var(--border);border-radius:999px;padding:3px 9px;font-size:12px;">
          ${['unclassified', 'context', 'intention', 'command', 'noise'].map(k => `<option value="${k}"${kind === k ? ' selected' : ''}>${k}</option>`).join('')}
        </select>
        <button type="button" class="sys-btn ghost sm" data-act="signal-classify" data-id="${h(sig.id)}">Classify</button>
      </div>
    </div>`;
  }

  function renderFeedListHtml() {
    const items = getFilteredSignals();
    const undoBar = state.lastArchived
      ? `<div class="sys-undo-bar"><span>Archived “${h(String(state.lastArchived.item.title || '').slice(0, 60))}”</span><button type="button" class="sys-btn sm" data-act="sig-undo-archive">Undo</button></div>`
      : '';

    if (!items.length) {
      return undoBar + `<div class="sys-empty">Nothing matches.</div>`;
    }

    const rows = items.map(sig => {
      const open = state.expandedSigId === sig.id;
      const sel = state.selectedSigId === sig.id;
      const cls = sig.classification || {};
      const proj = (sig.projects && sig.projects[0]) || cls.project || '';
      const preview = (cls.summary || sig.body || '').replace(/\s+/g, ' ').trim().slice(0, 140);
      const who = [sourceLabel(sig.source), sig.account || sig.sender].filter(Boolean).join(' · ');
      const isNewsletter = Boolean(sig.raw && sig.raw.isNewsletter);
      const atts = Array.isArray(sig.attachments) ? sig.attachments : [];

      return `<div class="sys-row${sig.read ? ' read' : ''}${sel ? ' selected' : ''}" data-sig-id="${h(sig.id)}">
        <div class="sys-row-main">
          <div class="sys-row-left">
            <span class="sys-dot${sig.read ? '' : ' unread'}"></span>
            <div class="sys-row-text" data-act="toggle-sig" data-id="${h(sig.id)}">
              <div class="sys-row-title">
                <span>${h(sig.title)}</span>
                <span class="sys-tag">${h(who)}</span>
                ${proj ? `<span class="sys-tag">#${h(proj)}</span>` : ''}
                ${isNewsletter ? `<span class="sys-tag">news</span>` : ''}
                ${atts.length ? `<span class="sys-tag">${atts.length}f</span>` : ''}
              </div>
              ${!open && preview ? `<div class="sys-row-sub">${h(preview)}</div>` : ''}
            </div>
          </div>
          <div class="sys-row-right">
            <span class="sys-tag">${h(ago(sig.ts))}</span>
            <span class="sys-row-quick">
              <button type="button" class="sys-btn ghost sm" title="${sig.read ? 'Mark unread (u)' : 'Mark read (u)'}" data-act="sig-toggle-read" data-id="${h(sig.id)}" data-read="${sig.read ? '0' : '1'}">${sig.read ? 'Unread' : 'Read'}</button>
              <button type="button" class="sys-icon-btn" title="Archive / hide from feed (e)" data-act="sig-archive" data-id="${h(sig.id)}">×</button>
            </span>
          </div>
        </div>
        ${open ? renderSignalDrawerHtml(sig) : ''}
      </div>`;
    }).join('');

    return undoBar + `<div class="sys-list">${rows}</div><div class="sys-kbd-hint">j/k move · enter read · e archive · u unread · a automate · / search</div>`;
  }

  function renderSignalsTab() {
    const stats = computeLocalStats();
    const f = state.signalFilters;
    const present = Object.keys(stats.bySource || {});
    const sources = ['', ...new Set([...present, ...(f.source ? [f.source] : [])])];
    const hasNewsletters = state.allItems.some(s => s && s.raw && s.raw.isNewsletter);
    const visibleUnread = getFilteredSignals().some(s => !s.read);

    const bar = `<div class="sys-feed-bar" id="sysFeedBar">
      ${sources.map(s => `<button type="button" class="sys-pill${f.source === s ? ' active' : ''}" data-sig-source="${h(s)}">${s ? h(sourceLabel(s)) : 'All'}</button>`).join('')}
      <button type="button" class="sys-pill${f.unreadOnly ? ' active' : ''}" data-act="toggle-unread">Unread</button>
      ${hasNewsletters ? `<button type="button" class="sys-pill${f.bucket === 'direct' ? ' active' : ''}" data-act="toggle-bucket" data-bucket="direct">Direct</button><button type="button" class="sys-pill${f.bucket === 'newsletter' ? ' active' : ''}" data-act="toggle-bucket" data-bucket="newsletter">News</button>` : ''}
      ${visibleUnread ? `<button type="button" class="sys-btn ghost sm" data-act="mark-visible-read">Mark read</button>` : ''}
      <input id="sigFilterSearch" class="sys-search" value="${h(f.q)}" placeholder="Search…">
    </div>`;

    return bar + `<div id="sysFeedList">${renderFeedListHtml()}</div>`;
  }

  // Targeted feed-only re-render (preserves search box focus & tab chrome in <1ms!)
  function patchFeedList() {
    const listHost = document.getElementById('sysFeedList');
    if (!listHost) return render();
    listHost.innerHTML = renderFeedListHtml();
    bindFeedListSelects(listHost);
    // Update active state on filter pills without rebuilding the search input
    const bar = document.getElementById('sysFeedBar');
    if (bar) {
      bar.querySelectorAll('[data-sig-source]').forEach(b => b.classList.toggle('active', (b.dataset.sigSource || '') === state.signalFilters.source));
      bar.querySelector('[data-act="toggle-unread"]')?.classList.toggle('active', state.signalFilters.unreadOnly);
      bar.querySelectorAll('[data-act="toggle-bucket"]').forEach(b => b.classList.toggle('active', b.dataset.bucket === state.signalFilters.bucket));
    }
    updateTabCounts();
  }

  // Targeted single-row open/close (0.2ms, zero scroll jump!)
  function patchToggleSignalRow(id) {
    const listHost = document.getElementById('sysFeedList');
    if (!listHost) return;
    const prevId = state.expandedSigId;
    const opening = prevId !== id;
    state.expandedSigId = opening ? id : null;
    state.selectedSigId = id;

    // Close previously open drawer in place
    if (prevId && prevId !== id) {
      const prevRow = listHost.querySelector(`.sys-row[data-sig-id="${CSS.escape(prevId)}"]`);
      prevRow?.querySelector('.sys-drawer')?.remove();
      prevRow?.classList.remove('selected');
      const prevSig = state.allItems.find(x => x.id === prevId);
      if (prevRow && prevSig && !prevRow.querySelector('.sys-row-sub')) {
        const preview = ((prevSig.classification && prevSig.classification.summary) || prevSig.body || '').replace(/\s+/g, ' ').trim().slice(0, 140);
        if (preview) {
          const sub = document.createElement('div');
          sub.className = 'sys-row-sub';
          sub.textContent = preview;
          prevRow.querySelector('.sys-row-text')?.appendChild(sub);
        }
      }
    }

    const row = listHost.querySelector(`.sys-row[data-sig-id="${CSS.escape(id)}"]`);
    if (!row) return;
    listHost.querySelectorAll('.sys-row.selected').forEach(el => { if (el !== row) el.classList.remove('selected'); });
    row.classList.add('selected');

    const sig = state.allItems.find(x => x.id === id) || (state.remoteSearchItems || []).find(x => x.id === id);
    if (!sig) return;

    if (!opening) {
      row.querySelector('.sys-drawer')?.remove();
      const preview = ((sig.classification && sig.classification.summary) || sig.body || '').replace(/\s+/g, ' ').trim().slice(0, 140);
      if (preview && !row.querySelector('.sys-row-sub')) {
        const sub = document.createElement('div');
        sub.className = 'sys-row-sub';
        sub.textContent = preview;
        row.querySelector('.sys-row-text')?.appendChild(sub);
      }
      return;
    }

    // Optimistic mark read in 0ms
    if (!sig.read) {
      sig.read = true;
      row.classList.add('read');
      row.querySelector('.sys-dot')?.classList.remove('unread');
      row.querySelectorAll('button[data-act="sig-toggle-read"]').forEach(rbtn => {
        rbtn.dataset.read = '0';
        rbtn.textContent = rbtn.closest('.sys-drawer') ? 'Mark unread' : 'Unread';
      });
      post('/api/signals/update', { id: sig.id, read: true }).catch(() => {});
      persistCache();
      updateTabCounts();
    }

    row.querySelector('.sys-row-sub')?.remove();
    row.querySelector('.sys-drawer')?.remove();
    row.insertAdjacentHTML('beforeend', renderSignalDrawerHtml(sig));
    bindFeedListSelects(row);

    // Fetch full body lazily if compact truncated it
    if (sig.bodyTruncated && !fullBodyCache.has(id)) {
      loadFullSignal(id).then(full => {
        if (!full || state.expandedSigId !== id) return;
        const curRow = document.querySelector(`#sysFeedList .sys-row[data-sig-id="${CSS.escape(id)}"]`);
        if (!curRow) return;
        const bodyEl = curRow.querySelector('.sys-sig-body');
        if (bodyEl) bodyEl.textContent = String(full.body || '').slice(0, 8000);
      });
    }
  }

  // ---- Tab 3: Sources ------------------------------------------------------

  function renderSourcesTab() {
    const connectors = (state.signalsData && state.signalsData.connectors) || [];
    const cursors = (state.signalsData && state.signalsData.cursors) || {};
    const rules = (state.signalsData && state.signalsData.rules) || {};
    const browserHosts = (state.signalsData && state.signalsData.browserHosts) || [];
    const presets = (state.signalsData && state.signalsData.presets) || {};

    const editorHtml = state.editingConnector ? renderConnectorEditor(state.editingConnector, browserHosts, presets) : '';

    const connRows = connectors.map(c => {
      const cur = cursors[c.id] || {};
      const st = cur.needsSignIn ? 'needs_signin' : (cur.status || 'idle');
      const statusText = cur.needsSignIn
        ? 'Sign in needed'
        : cur.lastError ? 'Error'
        : cur.lastPolledAt ? `Synced ${ago(cur.lastPolledAt)}` : 'Ready';
      return `<div class="sys-row">
        <div class="sys-row-main">
          <div class="sys-row-left">
            <span class="sys-dot ${h(st)}"></span>
            <div class="sys-row-text" data-act="edit-connector" data-id="${h(c.id)}">
              <div class="sys-row-title">
                <span>${h(c.name)}</span>
                ${c.account ? `<span class="sys-tag">${h(c.account)}</span>` : ''}
              </div>
              <div class="sys-row-sub">${h(statusText)}${cur.lastError ? ' · ' + h(cur.lastError.slice(0, 90)) : ''}</div>
            </div>
          </div>
          <div class="sys-row-right">
            ${cur.needsSignIn && c.config && c.config.url ? `<a href="${h(c.config.url)}" target="_blank" rel="noopener" class="sys-btn sm">Sign in ↗</a>` : ''}
            <button type="button" class="sys-btn ghost sm" data-act="poll-connector" data-id="${h(c.id)}">Sync</button>
            <button type="button" class="sys-btn ghost sm" data-act="edit-connector" data-id="${h(c.id)}">Edit</button>
          </div>
        </div>
      </div>`;
    }).join('');

    const andFilter = rules.androidFilter || { enabled: false, mode: 'allowlist', packages: [] };
    const deskFilter = rules.desktopFilter || { enabled: false, mode: 'blocklist', apps: [] };
    const ps = state.phoneStatus;
    const andSub = ps
      ? (ps.permissionGranted ? `Connected · ${(andFilter.packages || []).length} apps` : 'Grant notification access on phone')
      : (andFilter.enabled ? `On · ${(andFilter.packages || []).length} apps` : 'Off');

    const deviceRows = `
      <div class="sys-row">
        <div class="sys-row-main">
          <div class="sys-row-left">
            <label class="sys-switch"><input type="checkbox" data-act="toggle-android" ${andFilter.enabled ? 'checked' : ''}></label>
            <div class="sys-row-text" data-act="toggle-device-panel" data-dev="android">
              <div class="sys-row-title"><span>Android Phone Notifications</span><span class="sys-tag">X, SMS, apps</span></div>
              <div class="sys-row-sub">${h(andSub)}</div>
            </div>
          </div>
          <div class="sys-row-right">
            ${ps && !ps.permissionGranted ? `<button type="button" class="sys-btn sm" data-act="android-open-settings">Grant access</button>` : ''}
            <button type="button" class="sys-btn ghost sm" data-act="toggle-device-panel" data-dev="android">${state.expandedDevice === 'android' ? 'Done' : 'Apps'}</button>
          </div>
        </div>
        ${state.expandedDevice === 'android' ? `<div class="sys-drawer">
          <div class="sys-field"><label>Filter mode</label><select id="ruleAndMode">
            <option value="allowlist"${andFilter.mode !== 'blocklist' ? ' selected' : ''}>Only listed apps</option>
            <option value="blocklist"${andFilter.mode === 'blocklist' ? ' selected' : ''}>All apps except listed</option>
          </select></div>
          <div class="sys-field"><label>App package IDs (one per line)</label><textarea id="ruleAndPkgs" class="mono">${h((andFilter.packages || []).join('\n'))}</textarea></div>
          <div class="sys-actions">
            <button type="button" class="sys-btn primary sm" data-act="save-device-rules">Save</button>
            ${ps ? `<button type="button" class="sys-btn sm" data-act="android-open-settings">Android Settings</button>` : ''}
          </div>
        </div>` : ''}
      </div>
      <div class="sys-row">
        <div class="sys-row-main">
          <div class="sys-row-left">
            <label class="sys-switch"><input type="checkbox" data-act="toggle-desktop" ${deskFilter.enabled ? 'checked' : ''}></label>
            <div class="sys-row-text" data-act="toggle-device-panel" data-dev="desktop">
              <div class="sys-row-title"><span>Desktop Notifications</span><span class="sys-tag">Spark / Linux</span></div>
              <div class="sys-row-sub">${deskFilter.enabled ? 'On' : 'Off'}</div>
            </div>
          </div>
          <div class="sys-row-right">
            <button type="button" class="sys-btn ghost sm" data-act="toggle-device-panel" data-dev="desktop">${state.expandedDevice === 'desktop' ? 'Done' : 'Filter'}</button>
          </div>
        </div>
        ${state.expandedDevice === 'desktop' ? `<div class="sys-drawer">
          <div class="sys-field"><label>Filter mode</label><select id="ruleDeskMode">
            <option value="blocklist"${deskFilter.mode !== 'allowlist' ? ' selected' : ''}>All apps except listed</option>
            <option value="allowlist"${deskFilter.mode === 'allowlist' ? ' selected' : ''}>Only listed apps</option>
          </select></div>
          <div class="sys-field"><label>App names (one per line)</label><textarea id="ruleDeskApps" class="mono">${h((deskFilter.apps || []).join('\n'))}</textarea></div>
          <div class="sys-actions"><button type="button" class="sys-btn primary sm" data-act="save-device-rules">Save</button></div>
        </div>` : ''}
      </div>`;

    const addBar = `<div class="sys-add-bar">
      <button type="button" class="sys-btn sm" data-act="new-connector" data-kind="github">+ GitHub</button>
      <button type="button" class="sys-btn sm" data-act="new-connector" data-kind="email">+ Email</button>
      <button type="button" class="sys-btn sm" data-act="new-connector" data-kind="slack">+ Slack</button>
      <button type="button" class="sys-btn sm" data-act="new-connector" data-kind="prolific">+ Prolific</button>
      <button type="button" class="sys-btn sm" data-act="new-connector" data-kind="calendar">+ Calendar</button>
      <button type="button" class="sys-btn sm" data-act="new-connector" data-kind="web">+ Website</button>
    </div>`;

    return editorHtml + `<div class="sys-list">${connRows}${deviceRows}</div>` + addBar;
  }

  function renderConnectorEditor(conn, browserHosts, presets) {
    const cfg = conn.config || {};
    const projects = (state.signalsData && state.signalsData.projects) || [];
    const hostOptions = [...new Set([...browserHosts.map(b => b.host), 'spark', 'xps', 'local', 'extension'])];

    let mainFields = '';
    let advFields = '';

    if (conn.kind === 'github') {
      mainFields = `<div class="sys-field"><label>Extra watched repos (optional — active personal &amp; org repos are auto-discovered)</label><input id="edConRepos" value="${h((cfg.repos || []).join(', '))}" placeholder="Leave blank for all active repos"></div>`;
      advFields = `<div class="sys-field"><label>Personal Access Token (blank = uses gh CLI)</label><input id="edConToken" type="password" value="${h(cfg.token || '')}"></div>
        <div class="sys-actions" style="margin-bottom:8px;">
          <label><input type="checkbox" id="edConGhAuto" ${cfg.autoDiscoverRepos !== false ? 'checked' : ''}> Auto-discover active repos</label>
          <label><input type="checkbox" id="edConGhNotifs" ${cfg.notifications !== false ? 'checked' : ''}> Notifications</label>
          <label><input type="checkbox" id="edConGhCi" ${cfg.watchCiFailures !== false ? 'checked' : ''}> CI Failures</label>
          <label><input type="checkbox" id="edConGhPrs" ${cfg.watchIssuesAndPrs ? 'checked' : ''}> Open PRs &amp; Issues</label>
        </div>`;
    } else if (conn.kind === 'email') {
      const mode = cfg.mode || 'gmail';
      mainFields = `<div class="sys-grid">
          <div class="sys-field"><label>How to connect</label><select id="edConEmailMode">
            <option value="gmail"${mode === 'gmail' ? ' selected' : ''}>Gmail API (24/7 full emails)</option>
            <option value="imap"${mode === 'imap' ? ' selected' : ''}>IMAP (App Password)</option>
            <option value="web"${mode === 'web' ? ' selected' : ''}>Signed-in Browser</option>
            <option value="notmuch"${mode === 'notmuch' ? ' selected' : ''}>Local notmuch</option>
          </select></div>
          <div class="sys-field"><label>${mode === 'web' ? 'Inbox URL' : mode === 'gmail' ? 'OAuth credentials file' : 'Email address'}</label>${
            mode === 'web'
              ? `<input id="edConUrl" value="${h(cfg.url || 'https://mail.google.com/mail/u/0/#inbox')}">`
              : mode === 'gmail'
                ? `<input id="edConCredFile" value="${h(cfg.credentialsFile || '')}" placeholder="/mnt/bulk/mail/mrive052/gmail/.credentials.gmailieer.json">`
                : `<input id="edConUser" value="${h(cfg.user || cfg.email || '')}" placeholder="you@domain.com">`
          }</div>
        </div>
        ${mode === 'imap' ? `<div class="sys-grid">
          <div class="sys-field"><label>App Password</label><input id="edConPass" type="password" value="${h(cfg.password || '')}"></div>
          <div class="sys-field"><label>IMAP Host</label><input id="edConHost" value="${h(cfg.host || 'imap.gmail.com')}"></div>
        </div>` : ''}`;
      advFields = `<div class="sys-grid">
          <div class="sys-field"><label>Browser Host</label><select id="edConBrowserHost">
            ${hostOptions.map(bh => `<option value="${h(bh)}"${(cfg.browserHost || 'spark') === bh ? ' selected' : ''}>${h(bh)}</option>`).join('')}
          </select></div>
          <div class="sys-field"><label>Gmail search query</label><input id="edConQuery" value="${h(cfg.query || 'in:inbox')}"></div>
          <div class="sys-field"><label>IMAP Port</label><input id="edConPort" type="number" value="${h(cfg.port || 993)}"></div>
          <div class="sys-field"><label>Mailboxes</label><input id="edConBoxes" value="${h((cfg.mailboxes || ['INBOX']).join(', '))}"></div>
        </div>`;
    } else if (conn.kind === 'prolific') {
      mainFields = `<div class="sys-field"><label>API key .env file (or leave blank to paste token)</label><input id="edConEnvFile" value="${h(cfg.envFile || '~/Projects/bigspin/.env')}" placeholder="~/Projects/bigspin/.env"></div>`;
      advFields = `<div class="sys-field"><label>Direct API Token (optional)</label><input id="edConToken" type="password" value="${h(cfg.token || '')}"></div>`;
    } else if (conn.kind === 'calendar') {
      mainFields = `<div class="sys-field"><label>Synced calendar events.json</label><input id="edConEventsFile" value="${h(cfg.eventsFile || '~/.cache/omarchy/calendar/events.json')}"></div>`;
      advFields = `<div class="sys-field"><label>Lookahead (hours)</label><input id="edConLookahead" type="number" min="1" value="${h(cfg.lookaheadHours || 48)}"></div>`;
    } else if (conn.kind === 'slack') {
      const mode = cfg.mode || 'web';
      mainFields = `<div class="sys-grid">
          <div class="sys-field"><label>How to connect</label><select id="edConSlackMode">
            <option value="web"${mode === 'web' ? ' selected' : ''}>Signed-in Browser (no admin needed)</option>
            <option value="api"${mode === 'api' ? ' selected' : ''}>Slack Token (xoxp / xoxb)</option>
          </select></div>
          ${mode === 'web'
            ? `<div class="sys-field"><label>Workspace URL</label><input id="edConUrl" value="${h(cfg.url || 'https://app.slack.com/client')}"></div>`
            : `<div class="sys-field"><label>Token</label><input id="edConSlackTok" type="password" value="${h(cfg.userToken || cfg.botToken || cfg.token || '')}"></div>`
          }
        </div>`;
      advFields = `<div class="sys-field"><label>Browser Host</label><select id="edConBrowserHost">
        ${hostOptions.map(bh => `<option value="${h(bh)}"${(cfg.browserHost || 'spark') === bh ? ' selected' : ''}>${h(bh)}</option>`).join('')}
      </select></div>`;
    } else if (conn.kind === 'web') {
      const strategy = cfg.strategy || 'periodic_check';
      mainFields = `<div class="sys-actions" style="margin-bottom:10px;">
          ${Object.entries(presets).map(([k, pr]) => `<button type="button" class="sys-pill" data-act="apply-web-preset" data-preset="${h(k)}">${h(pr.label.split('—')[0].trim())}</button>`).join('')}
        </div>
        <div class="sys-field"><label>Website URL</label><input id="edConUrl" value="${h(cfg.url || '')}" placeholder="https://app.prolific.com/messages"></div>`;
      advFields = `<div class="sys-grid">
          <div class="sys-field"><label>Browser Host</label><select id="edConBrowserHost">
            ${hostOptions.map(bh => `<option value="${h(bh)}"${(cfg.browserHost || 'spark') === bh ? ' selected' : ''}>${h(bh)}</option>`).join('')}
          </select></div>
          <div class="sys-field"><label>Strategy</label><select id="edConStrategy">
            <option value="periodic_check"${strategy === 'periodic_check' ? ' selected' : ''}>Periodic check</option>
            <option value="keep_open"${strategy === 'keep_open' ? ' selected' : ''}>Keep open (live)</option>
          </select></div>
          <div class="sys-field"><label>Login wall regex</label><input id="edConLoginPat" value="${h(cfg.loginUrlPattern || '/login|/signin')}"></div>
        </div>
        <div class="sys-field">
          <label>Extractor JS (blank = automatic diff) <button type="button" class="sys-btn ghost sm" data-act="draft-web-extractor">Auto-draft</button></label>
          <textarea id="edConExtractJs" class="mono">${h(cfg.extractJs || '')}</textarea>
        </div>`;
    }

    const testOut = state.testResult
      ? `<div class="sys-sig-body" style="margin-bottom:10px;">${state.testResult.ok ? 'Connected' : 'Needs attention'} · ${h(state.testResult.sampleCount ?? 0)} item(s)${state.testResult.error ? '\n' + h(state.testResult.error) : ''}</div>`
      : '';

    return `<div class="sys-sheet">
      <div class="sys-sheet-head">
        <div class="sys-sheet-title">${conn.id ? h(conn.name) : 'Connect ' + h(sourceLabel(conn.kind))}</div>
        <button type="button" class="sys-btn ghost sm" data-act="cancel-edit-connector">Close</button>
      </div>
      <div class="sys-field"><label>Name</label><input id="edConName" value="${h(conn.name || '')}" placeholder="e.g. Work Email, Prolific"></div>
      ${mainFields}
      <details class="sys-more">
        <summary>Advanced</summary>
        <div class="sys-grid">
          <div class="sys-field"><label>Account label</label><input id="edConAccount" value="${h(conn.account || '')}"></div>
          <div class="sys-field"><label>Check every (sec)</label><input id="edConInterval" type="number" min="15" value="${h(conn.pollIntervalSec || 180)}"></div>
          <div class="sys-field"><label>Default project</label><select id="edConProject">
            <option value="">Auto</option>
            ${projects.map(p => `<option value="${h(p.name)}"${conn.defaultProject === p.name ? ' selected' : ''}>${h(p.title || p.name)}</option>`).join('')}
          </select></div>
        </div>
        ${advFields}
      </details>
      ${testOut}
      <div class="sys-actions">
        <button type="button" class="sys-btn primary" data-act="save-connector">Save</button>
        <button type="button" class="sys-btn" data-act="test-connector">Test</button>
        ${conn.id ? `<button type="button" class="sys-btn ghost danger" data-act="delete-connector" data-id="${h(conn.id)}">Remove</button>` : ''}
      </div>
    </div>`;
  }

  // ---- Form Collectors -----------------------------------------------------

  function readSystemForm(enableOverride) {
    const base = state.editingSystem || {};
    const trigKind = document.getElementById('edSysTrigKind')?.value || (base.triggers && base.triggers[0] && base.triggers[0].kind) || 'signal';
    const splitCsv = id => String(document.getElementById(id)?.value || '').split(',').map(s => s.trim()).filter(Boolean);
    let trigger;
    if (trigKind === 'schedule') {
      trigger = { kind: 'schedule', cron: document.getElementById('edSysCron')?.value || '0 9 * * *', tz: document.getElementById('edSysTz')?.value || '' };
    } else if (trigKind === 'check') {
      trigger = {
        kind: 'check',
        command: document.getElementById('edSysCheckCmd')?.value || '',
        triggerOn: document.getElementById('edSysCheckOn')?.value || 'nonzero',
        intervalSec: Number(document.getElementById('edSysCheckInterval')?.value) || 300,
      };
    } else if (trigKind === 'webhook') {
      trigger = { kind: 'webhook', label: document.getElementById('edSysName')?.value || 'Webhook' };
    } else {
      const sources = [...document.querySelectorAll('input[name="edSysSrc"]:checked')].map(el => el.value);
      trigger = {
        kind: 'signal',
        filter: {
          sources,
          channels: splitCsv('edSysChannels'),
          senders: splitCsv('edSysSenders'),
          contains: splitCsv('edSysContains'),
        },
      };
    }
    const gateCond = String(document.getElementById('edSysGate')?.value || '').trim();
    return {
      ...(base.slug ? { slug: base.slug } : {}),
      name: document.getElementById('edSysName')?.value || 'Untitled System',
      summary: document.getElementById('edSysSummary')?.value || '',
      project: document.getElementById('edSysProject')?.value || null,
      cwd: document.getElementById('edSysCwd')?.value || '',
      enabled: enableOverride,
      triggers: [trigger],
      gate: { enabled: Boolean(gateCond), condition: gateCond },
      execution: {
        agentId: document.getElementById('edSysAgent')?.value || 'pi',
        accountId: document.getElementById('edSysAccount')?.value || 'default',
        modelId: document.getElementById('edSysModel')?.value || null,
        accessMode: document.getElementById('edSysAccess')?.value || 'ask',
        allowExternalFull: Boolean(document.getElementById('edSysAllowExtFull')?.checked),
        sessionPolicy: document.getElementById('edSysSession')?.value || 'fresh',
      },
      limits: {
        cooldownSec: Number(document.getElementById('edSysCooldown')?.value ?? 60),
        maxRunsPerDay: Number(document.getElementById('edSysMaxDay')?.value ?? 24),
      },
      notify: { policy: document.getElementById('edSysNotify')?.value || 'noteworthy' },
      prompt: document.getElementById('edSysPrompt')?.value || '',
    };
  }

  function readConnectorForm() {
    const base = state.editingConnector || {};
    const kind = base.kind;
    const cfg = { ...(base.config || {}) };
    if (kind === 'github') {
      if (document.getElementById('edConToken')) cfg.token = document.getElementById('edConToken').value || '';
      cfg.repos = String(document.getElementById('edConRepos')?.value || '').split(',').map(s => s.trim()).filter(Boolean);
      if (document.getElementById('edConGhAuto')) cfg.autoDiscoverRepos = Boolean(document.getElementById('edConGhAuto').checked);
      cfg.notifications = Boolean(document.getElementById('edConGhNotifs')?.checked);
      cfg.watchCiFailures = Boolean(document.getElementById('edConGhCi')?.checked);
      cfg.watchIssuesAndPrs = Boolean(document.getElementById('edConGhPrs')?.checked);
    } else if (kind === 'email') {
      cfg.mode = document.getElementById('edConEmailMode')?.value || cfg.mode || 'gmail';
      if (document.getElementById('edConCredFile')) cfg.credentialsFile = document.getElementById('edConCredFile').value || '';
      if (document.getElementById('edConQuery')) cfg.query = document.getElementById('edConQuery').value || 'in:inbox';
      if (document.getElementById('edConUrl')) cfg.url = document.getElementById('edConUrl').value || '';
      if (document.getElementById('edConHost')) cfg.host = document.getElementById('edConHost').value || '';
      if (document.getElementById('edConPort')) cfg.port = Number(document.getElementById('edConPort').value) || 993;
      if (document.getElementById('edConUser')) cfg.user = document.getElementById('edConUser').value || '';
      if (document.getElementById('edConPass')) cfg.password = document.getElementById('edConPass').value || '';
      if (document.getElementById('edConBoxes')) cfg.mailboxes = String(document.getElementById('edConBoxes').value || 'INBOX').split(',').map(s => s.trim()).filter(Boolean);
      if (document.getElementById('edConBrowserHost')) cfg.browserHost = document.getElementById('edConBrowserHost').value || 'spark';
    } else if (kind === 'prolific') {
      if (document.getElementById('edConEnvFile')) cfg.envFile = document.getElementById('edConEnvFile').value || '';
      if (document.getElementById('edConToken')) cfg.token = document.getElementById('edConToken').value || '';
    } else if (kind === 'calendar') {
      if (document.getElementById('edConEventsFile')) cfg.eventsFile = document.getElementById('edConEventsFile').value || '';
      if (document.getElementById('edConLookahead')) cfg.lookaheadHours = Number(document.getElementById('edConLookahead').value) || 48;
    } else if (kind === 'slack') {
      cfg.mode = document.getElementById('edConSlackMode')?.value || cfg.mode || 'web';
      if (document.getElementById('edConSlackTok')) cfg.userToken = document.getElementById('edConSlackTok').value || '';
      if (document.getElementById('edConUrl')) cfg.url = document.getElementById('edConUrl').value || 'https://app.slack.com/client';
      if (document.getElementById('edConBrowserHost')) cfg.browserHost = document.getElementById('edConBrowserHost').value || 'spark';
    } else if (kind === 'web') {
      cfg.url = document.getElementById('edConUrl')?.value || '';
      cfg.browserHost = document.getElementById('edConBrowserHost')?.value || 'spark';
      cfg.strategy = document.getElementById('edConStrategy')?.value || 'periodic_check';
      cfg.loginUrlPattern = document.getElementById('edConLoginPat')?.value || '';
      cfg.extractJs = document.getElementById('edConExtractJs')?.value || '';
    }
    return {
      ...(base.id ? { id: base.id } : {}),
      kind,
      name: document.getElementById('edConName')?.value || `${sourceLabel(kind)}`,
      account: document.getElementById('edConAccount')?.value || '',
      pollIntervalSec: Number(document.getElementById('edConInterval')?.value) || 180,
      defaultProject: document.getElementById('edConProject')?.value || null,
      enabled: base.enabled !== false,
      config: cfg,
    };
  }

  // ---- Optimistic Signal Actions (0ms feel) --------------------------------

  function archiveSignalOptimistic(id) {
    const visibleBefore = getFilteredSignals();
    const curIdx = visibleBefore.findIndex(x => x.id === id);
    const sig = state.allItems.find(x => x.id === id);
    if (!sig) return;
    sig.archived = true;
    if (state.expandedSigId === id) state.expandedSigId = null;
    if (state.lastArchived && state.lastArchived.timer) clearTimeout(state.lastArchived.timer);
    state.lastArchived = {
      item: sig,
      timer: setTimeout(() => { state.lastArchived = null; if (onPage() && state.tab === 'signals') patchFeedList(); }, 7000),
    };
    const nextList = getFilteredSignals();
    const nextItem = nextList[Math.min(curIdx, nextList.length - 1)] || null;
    state.selectedSigId = nextItem ? nextItem.id : null;
    patchFeedList();
    persistCache();
    post('/api/signals/update', { id, archived: true }).catch(e => {
      sig.archived = false;
      errToast(e.message);
      patchFeedList();
    });
  }

  function toggleReadOptimistic(id, nextRead) {
    const sig = state.allItems.find(x => x.id === id);
    if (!sig) return;
    const prev = sig.read;
    sig.read = nextRead;
    if (fullBodyCache.has(id)) fullBodyCache.get(id).read = nextRead;
    if (state.signalFilters.unreadOnly && nextRead) {
      patchFeedList();
    } else {
      const row = document.querySelector(`#sysFeedList .sys-row[data-sig-id="${CSS.escape(id)}"]`);
      if (row) {
        row.classList.toggle('read', nextRead);
        row.querySelector('.sys-dot')?.classList.toggle('unread', !nextRead);
        row.querySelectorAll('button[data-act="sig-toggle-read"]').forEach(b => {
          b.dataset.read = nextRead ? '0' : '1';
          b.textContent = b.closest('.sys-drawer')
            ? (nextRead ? 'Mark unread' : 'Mark read')
            : (nextRead ? 'Unread' : 'Read');
        });
      }
      updateTabCounts();
    }
    persistCache();
    post('/api/signals/update', { id, read: nextRead }).catch(e => {
      sig.read = prev;
      errToast(e.message);
      patchFeedList();
    });
  }

  function bindFeedListSelects(scope) {
    scope.querySelectorAll('[data-act="sig-set-kind"]').forEach(sel => {
      sel.onchange = () => {
        const sig = state.allItems.find(x => x.id === sel.dataset.id);
        if (sig) { sig.classification = { ...(sig.classification || {}), kind: sel.value }; }
        post('/api/signals/update', { id: sel.dataset.id, kind: sel.value }).catch(e => errToast(e.message));
      };
    });
    scope.querySelectorAll('[data-act="sig-set-project"]').forEach(sel => {
      sel.onchange = () => {
        const sig = state.allItems.find(x => x.id === sel.dataset.id);
        const val = sel.value || null;
        if (sig) {
          sig.projects = val ? [val] : [];
          sig.classification = { ...(sig.classification || {}), project: val };
        }
        patchFeedList();
        post('/api/signals/update', { id: sel.dataset.id, project: val }).catch(e => errToast(e.message));
      };
    });
  }

  // ---- Events --------------------------------------------------------------

  let remoteSearchTimer = null;

  function bindEvents(root) {
    root.querySelectorAll('[data-ts-lane]').forEach(btn => {
      btn.onclick = () => {
        const nextLane = btn.dataset.tsLane === 'team' ? 'team' : 'personal';
        if (state.lane === nextLane) return;
        state.lane = nextLane;
        const projQ = state.projectFilter ? '&project=' + encodeURIComponent(state.projectFilter) : '';
        const hash = (nextLane === 'team'
          ? `systems=${state.teamSubtab}`
          : (state.tab === 'systems' ? 'systems' : `systems=${state.tab}`)) + projQ;
        call('replaceRoute', hash);
        if (location.hash !== '#' + hash) history.replaceState(null, '', '#' + hash);
        render();
      };
    });
    root.querySelectorAll('[data-sys-tab]').forEach(btn => {
      btn.onclick = () => {
        const next = btn.dataset.sysTab;
        state.tab = next;
        const projQ = state.projectFilter ? '&project=' + encodeURIComponent(state.projectFilter) : '';
        const hash = (next === 'systems' ? 'systems' : `systems=${next}`) + projQ;
        call('replaceRoute', hash);
        if (location.hash !== '#' + hash) history.replaceState(null, '', '#' + hash);
        render();
        // Refresh silently if data for that tab wasn't loaded yet
        if (next === 'systems' && !state.systemsData) loadSystems().then(() => { if (onPage() && state.tab === 'systems') render(); });
        if ((next === 'signals' || next === 'sources') && !state.signalsData) loadSignals({ meta: true }).then(() => { if (onPage() && state.tab === next) render(); });
        if (next === 'graphs' && !state.graphsData) loadGraphs().then(() => { if (onPage() && state.tab === 'graphs') render(); });
      };
    });

    const trigSel = root.querySelector('#edSysTrigKind');
    if (trigSel) {
      trigSel.onchange = () => {
        const k = trigSel.value;
        const show = (id, yes) => { const el = root.querySelector('#' + id); if (el) el.style.display = yes ? '' : 'none'; };
        show('edTrigSignal', k === 'signal');
        show('edTrigSchedule', k === 'schedule');
        show('edTrigCheck', k === 'check');
      };
    }

    const emailMode = root.querySelector('#edConEmailMode');
    if (emailMode) emailMode.onchange = () => { state.editingConnector = readConnectorForm(); render(); };
    const slackMode = root.querySelector('#edConSlackMode');
    if (slackMode) slackMode.onchange = () => { state.editingConnector = readConnectorForm(); render(); };

    const promptEl = root.querySelector('#sysPromptInput');
    if (promptEl) {
      promptEl.oninput = () => {
        state.draftPrompt = promptEl.value;
        promptEl.style.height = 'auto';
        promptEl.style.height = Math.min(140, promptEl.scrollHeight) + 'px';
      };
      promptEl.onkeydown = ev => {
        if (ev.key === 'Enter' && !ev.shiftKey) {
          ev.preventDefault();
          root.querySelector('button[data-act="draft-system"]')?.click();
        }
      };
    }

    // 0ms client-side source filtering!
    root.querySelectorAll('[data-sig-source]').forEach(btn => {
      btn.onclick = () => {
        state.signalFilters.source = btn.dataset.sigSource || '';
        patchFeedList();
      };
    });

    // 0ms live client-side search + debounced archive fallback!
    const searchEl = root.querySelector('#sigFilterSearch');
    if (searchEl) {
      searchEl.oninput = () => {
        const val = searchEl.value;
        state.signalFilters.q = val;
        if (!val.trim()) state.remoteSearchItems = null;
        patchFeedList();
        clearTimeout(remoteSearchTimer);
        if (val.trim().length >= 2) {
          remoteSearchTimer = setTimeout(async () => {
            try {
              const qs = new URLSearchParams({ compact: '1', meta: '0', q: val.trim(), limit: '60' });
              const res = await api('/api/signals?' + qs.toString());
              if (state.signalFilters.q === val) {
                state.remoteSearchItems = Array.isArray(res.items) ? res.items : [];
                patchFeedList();
              }
            } catch {}
          }, 250);
        }
      };
    }

    bindFeedListSelects(root);

    root.querySelectorAll('input[data-act="toggle-system"]').forEach(inp => {
      inp.onchange = async () => {
        try { await post('/api/systems/toggle', { slug: inp.dataset.slug, enabled: inp.checked }); await loadSystems(); render(); }
        catch (e) { errToast(e.message); inp.checked = !inp.checked; }
      };
    });

    const togAnd = root.querySelector('input[data-act="toggle-android"]');
    if (togAnd) {
      togAnd.onchange = async () => {
        const cur = (state.signalsData && state.signalsData.rules && state.signalsData.rules.androidFilter) || { mode: 'allowlist', packages: [] };
        const next = { ...cur, enabled: togAnd.checked };
        try {
          await put('/api/signals/rules', { androidFilter: next });
          const b = phoneSignalsBridge();
          if (b && typeof b.setFilter === 'function') b.setFilter(next.enabled, next.mode || 'allowlist', JSON.stringify(next.packages || []));
          readPhoneStatus();
          if (state.signalsData && state.signalsData.rules) state.signalsData.rules.androidFilter = next;
          render();
        } catch (e) { errToast(e.message); togAnd.checked = !togAnd.checked; }
      };
    }
    const togDesk = root.querySelector('input[data-act="toggle-desktop"]');
    if (togDesk) {
      togDesk.onchange = async () => {
        const cur = (state.signalsData && state.signalsData.rules && state.signalsData.rules.desktopFilter) || { mode: 'blocklist', apps: [] };
        const next = { ...cur, enabled: togDesk.checked };
        try {
          await put('/api/signals/rules', { desktopFilter: next });
          if (state.signalsData && state.signalsData.rules) state.signalsData.rules.desktopFilter = next;
          render();
        } catch (e) { errToast(e.message); togDesk.checked = !togDesk.checked; }
      };
    }

    // Bind click delegate to the freshly rendered .sys-wrap (NOT permanent #view!)
    // so tab switches and re-renders never stack duplicate click listeners.
    const clickScope = root.querySelector('[data-systems-root="1"]') || root;
    clickScope.addEventListener('click', async ev => {
      const target = ev.target.closest('[data-act]');
      if (!target || target.tagName === 'INPUT' || target.tagName === 'SELECT') return;
      const act = target.dataset.act;
      try {
        if (act === 'open-programs') {
          location.hash = '#programs';
          return;
        } else if (act === 'clear-project-filter') {
          state.projectFilter = '';
          const hNext = state.tab === 'systems' ? 'systems' : `systems=${state.tab}`;
          call('replaceRoute', hNext);
          if (location.hash !== '#' + hNext) history.replaceState(null, '', '#' + hNext);
          render();
          return;
        } else if (act === 'new-compute-graph') {
          const proj = state.projectFilter || (typeof window.workspaceScope === 'function' ? window.workspaceScope() : '');
          const cleanProj = proj && proj !== '__loose__' ? proj : '';
          if (typeof window.showV2Chat === 'function') {
            Promise.resolve(window.showV2Chat({ draftProjectId: cleanProj })).then(() => {
              if (window._v2ChatHandle && typeof window._v2ChatHandle.openComputeGraphModal === 'function') {
                window._v2ChatHandle.openComputeGraphModal('');
              }
            }).catch(() => {});
          } else {
            location.hash = '#v2';
          }
          return;
        } else if (act === 'draft-system') {
          const text = (root.querySelector('#sysPromptInput')?.value || state.draftPrompt || '').trim();
          if (!text) return toast('Describe what you want watched or automated first.');
          state.draftPrompt = text;
          state.drafting = true; render();
          try {
            const out = await post('/api/systems/draft', { prompt: text });
            state.editingSystem = { ...(out.draft || {}), _isNew: true };
          } finally { state.drafting = false; render(); }
        } else if (act === 'cancel-edit-system') {
          state.editingSystem = null; render();
        } else if (act === 'save-system') {
          const payload = readSystemForm(target.dataset.enable === '1');
          await post('/api/systems/save', payload);
          state.editingSystem = null;
          state.draftPrompt = '';
          toast(payload.enabled ? 'Saved & turned on' : 'Saved');
          await loadSystems(); render();
        } else if (act === 'edit-system') {
          const d = await api('/api/systems/item?slug=' + encodeURIComponent(target.dataset.slug));
          state.editingSystem = d.system; render();
        } else if (act === 'expand-system') {
          if (state.expandedSlug === target.dataset.slug) {
            state.expandedSlug = null; state.expandedDetail = null; render();
          } else {
            state.expandedSlug = target.dataset.slug;
            const d = await api('/api/systems/item?slug=' + encodeURIComponent(target.dataset.slug));
            state.expandedDetail = d.system; render();
          }
        } else if (act === 'run-system') {
          target.disabled = true;
          await post('/api/systems/run', { slug: target.dataset.slug });
          toast('Running…');
          await loadSystems();
          if (state.expandedSlug === target.dataset.slug) {
            const d = await api('/api/systems/item?slug=' + encodeURIComponent(target.dataset.slug));
            state.expandedDetail = d.system;
          }
          render();
        } else if (act === 'delete-system') {
          if (!confirm(`Delete "${target.dataset.slug}"?`)) return;
          await post('/api/systems/delete', { slug: target.dataset.slug });
          state.expandedSlug = null; state.expandedDetail = null;
          await loadSystems(); render();
        } else if (act === 'create-webhook') {
          state.newWebhookToken = await post('/api/systems/webhooks/create', { slug: target.dataset.slug, label: 'Webhook' });
          const d = await api('/api/systems/item?slug=' + encodeURIComponent(target.dataset.slug));
          state.expandedDetail = d.system; render();
        } else if (act === 'revoke-webhook') {
          await post('/api/systems/webhooks/revoke', { slug: target.dataset.slug, webhookId: target.dataset.wh });
          const d = await api('/api/systems/item?slug=' + encodeURIComponent(target.dataset.slug));
          state.expandedDetail = d.system; render();
        } else if (act === 'open-file') {
          if (fn('openFileBeside')) call('openFileBeside', target.dataset.path);
          else location.hash = '#file=' + encodeURIComponent(target.dataset.path);
        } else if (act === 'toggle-unread') {
          state.signalFilters.unreadOnly = !state.signalFilters.unreadOnly;
          patchFeedList();
        } else if (act === 'toggle-bucket') {
          const b = target.dataset.bucket || '';
          state.signalFilters.bucket = state.signalFilters.bucket === b ? '' : b;
          patchFeedList();
        } else if (act === 'mark-visible-read') {
          const unreadIds = getFilteredSignals().filter(s => !s.read).map(s => s.id);
          if (!unreadIds.length) return;
          for (const s of state.allItems) { if (unreadIds.includes(s.id)) s.read = true; }
          patchFeedList();
          persistCache();
          post('/api/signals/bulk', { ids: unreadIds, read: true }).catch(() => {
            // Graceful fallback before backend restart
            for (const id of unreadIds.slice(0, 40)) post('/api/signals/update', { id, read: true }).catch(() => {});
          });
        } else if (act === 'toggle-sig') {
          patchToggleSignalRow(target.dataset.id);
        } else if (act === 'sig-toggle-read') {
          toggleReadOptimistic(target.dataset.id, target.dataset.read === '1');
        } else if (act === 'sig-archive') {
          archiveSignalOptimistic(target.dataset.id);
        } else if (act === 'sig-undo-archive') {
          if (!state.lastArchived) return;
          const sig = state.lastArchived.item;
          clearTimeout(state.lastArchived.timer);
          state.lastArchived = null;
          sig.archived = false;
          patchFeedList();
          post('/api/signals/update', { id: sig.id, archived: false }).catch(e => errToast(e.message));
        } else if (act === 'signal-classify') {
          target.disabled = true;
          const out = await post('/api/signals/classify', { id: target.dataset.id });
          if (out && out.item) {
            const idx = state.allItems.findIndex(x => x.id === out.item.id);
            if (idx >= 0) state.allItems[idx] = out.item;
            fullBodyCache.set(out.item.id, out.item);
          }
          patchFeedList();
        } else if (act === 'signal-to-system') {
          const sig = fullBodyCache.get(target.dataset.id) || state.allItems.find(x => x.id === target.dataset.id);
          if (!sig) return;
          state.tab = 'systems';
          state.editingSystem = {
            _isNew: true,
            name: `Watch ${sig.sender || sourceLabel(sig.source)}`,
            summary: `When ${sourceLabel(sig.source)} arrives from ${sig.sender || 'this source'}`,
            enabled: false,
            project: (sig.projects && sig.projects[0]) || null,
            triggers: [{ kind: 'signal', filter: { sources: [sig.source], channels: sig.channel ? [sig.channel] : [], senders: sig.sender ? [sig.sender] : [], contains: [] } }],
            gate: { enabled: false, condition: '' },
            execution: { agentId: 'pi', accountId: 'default', accessMode: 'look', sessionPolicy: 'per_thread' },
            limits: { cooldownSec: 60, maxRunsPerDay: 24 },
            notify: { policy: 'noteworthy' },
            prompt: `Summarize this ${sourceLabel(sig.source)} message from ${sig.sender || 'the sender'} and notify me only if it needs my attention.`,
          };
          render();
        } else if (act === 'new-connector') {
          const kind = target.dataset.kind;
          state.testResult = null;
          state.editingConnector = {
            kind,
            name: sourceLabel(kind),
            account: '',
            pollIntervalSec: 180,
            defaultProject: null,
            enabled: true,
            config: kind === 'web'
              ? { browserHost: 'spark', strategy: 'periodic_check', reuseExistingTab: false, loginUrlPattern: '/login|/signin' }
              : kind === 'email' ? { mode: 'gmail', query: 'in:inbox' }
              : kind === 'slack' ? { mode: 'web', browserHost: 'spark', url: 'https://app.slack.com/client', reuseExistingTab: false, waitSelector: '[data-qa="virtual-list-item"]' }
              : kind === 'prolific' ? { envFile: '~/Projects/bigspin/.env' }
              : kind === 'calendar' ? { eventsFile: '~/.cache/omarchy/calendar/events.json', lookaheadHours: 48 }
              : kind === 'github' ? { autoDiscoverRepos: true, notifications: true, watchCiFailures: true, watchIssuesAndPrs: true }
              : {},
          };
          render();
        } else if (act === 'edit-connector') {
          const all = (state.signalsData && state.signalsData.connectors) || [];
          const found = all.find(c => c.id === target.dataset.id);
          if (found) { state.testResult = null; state.editingConnector = JSON.parse(JSON.stringify(found)); render(); }
        } else if (act === 'cancel-edit-connector') {
          state.editingConnector = null; state.testResult = null; render();
        } else if (act === 'apply-web-preset') {
          const presets = (state.signalsData && state.signalsData.presets) || {};
          const pr = presets[target.dataset.preset];
          if (pr && state.editingConnector) {
            state.editingConnector.name = pr.label;
            state.editingConnector.pollIntervalSec = pr.pollIntervalSec || 180;
            state.editingConnector.config = { ...(state.editingConnector.config || {}), url: pr.url, strategy: pr.strategy, loginUrlPattern: pr.loginUrlPattern, extractJs: pr.extractJs };
            render();
          }
        } else if (act === 'draft-web-extractor') {
          const form = readConnectorForm();
          if (!form.config.url) return toast('Enter the URL first.');
          target.disabled = true;
          const out = await post('/api/signals/browser/draft-extractor', { browserHost: form.config.browserHost || 'spark', url: form.config.url });
          state.editingConnector = { ...form, config: { ...form.config, extractJs: out.extractJs || form.config.extractJs } };
          toast(out.notes || 'Extractor drafted');
          render();
        } else if (act === 'test-connector') {
          target.disabled = true;
          const form = readConnectorForm();
          state.editingConnector = form;
          try { state.testResult = await post('/api/signals/connectors/test', form); }
          catch (e) { state.testResult = { ok: false, error: e.message }; }
          render();
        } else if (act === 'save-connector') {
          const form = readConnectorForm();
          await post('/api/signals/connectors/save', form);
          state.editingConnector = null; state.testResult = null;
          toast('Saved');
          await loadSignals({ meta: true }); render();
        } else if (act === 'delete-connector') {
          if (!confirm('Remove this source?')) return;
          await post('/api/signals/connectors/delete', { id: target.dataset.id });
          state.editingConnector = null;
          await loadSignals({ meta: true }); render();
        } else if (act === 'poll-connector') {
          target.disabled = true;
          const out = await post('/api/signals/connectors/poll', { id: target.dataset.id });
          toast(out.needsSignIn ? 'Sign in needed in Chromium' : (out.inserted ? `${out.inserted} new` : 'Up to date'));
          await loadSignals({ meta: true }); render();
        } else if (act === 'toggle-device-panel') {
          state.expandedDevice = state.expandedDevice === target.dataset.dev ? null : target.dataset.dev;
          render();
        } else if (act === 'android-open-settings') {
          const b = phoneSignalsBridge();
          if (b && typeof b.openSettings === 'function') b.openSettings();
        } else if (act === 'save-device-rules') {
          const curRules = (state.signalsData && state.signalsData.rules) || {};
          const patch = {};
          if (state.expandedDevice === 'android') {
            const af = curRules.androidFilter || { enabled: true };
            patch.androidFilter = {
              enabled: Boolean(af.enabled),
              mode: root.querySelector('#ruleAndMode')?.value || 'allowlist',
              packages: String(root.querySelector('#ruleAndPkgs')?.value || '').split('\n').map(s => s.trim()).filter(Boolean),
            };
            const b = phoneSignalsBridge();
            if (b && typeof b.setFilter === 'function') {
              try { b.setFilter(patch.androidFilter.enabled, patch.androidFilter.mode, JSON.stringify(patch.androidFilter.packages)); } catch {}
            }
          } else if (state.expandedDevice === 'desktop') {
            const df = curRules.desktopFilter || { enabled: true };
            patch.desktopFilter = {
              enabled: Boolean(df.enabled),
              mode: root.querySelector('#ruleDeskMode')?.value || 'blocklist',
              apps: String(root.querySelector('#ruleDeskApps')?.value || '').split('\n').map(s => s.trim()).filter(Boolean),
            };
          }
          await put('/api/signals/rules', patch);
          state.expandedDevice = null;
          readPhoneStatus();
          toast('Saved');
          await loadSignals({ meta: true }); render();
        }
      } catch (e) {
        errToast(e.message || String(e));
      }
    });
  }

  // ---- Keyboard Triage on Feed (j/k/Enter/o/e/u/a/slash) -------------------

  document.addEventListener('keydown', ev => {
    if (!onPage() || state.tab !== 'signals') return;
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
    const tag = (document.activeElement && document.activeElement.tagName) || '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (document.activeElement && document.activeElement.isContentEditable)) {
      if (ev.key === 'Escape') document.activeElement.blur();
      return;
    }
    const items = getFilteredSignals();
    if (!items.length && ev.key !== '/') return;

    if (ev.key === '/') {
      ev.preventDefault();
      document.getElementById('sigFilterSearch')?.focus();
      return;
    }
    if (ev.key === 'j' || ev.key === 'k') {
      ev.preventDefault();
      const idx = items.findIndex(x => x.id === state.selectedSigId);
      const nextIdx = ev.key === 'j'
        ? (idx < 0 ? 0 : Math.min(items.length - 1, idx + 1))
        : (idx <= 0 ? 0 : idx - 1);
      const next = items[nextIdx];
      if (!next) return;
      state.selectedSigId = next.id;
      const listHost = document.getElementById('sysFeedList');
      if (listHost) {
        listHost.querySelectorAll('.sys-row.selected').forEach(el => el.classList.remove('selected'));
        const row = listHost.querySelector(`.sys-row[data-sig-id="${CSS.escape(next.id)}"]`);
        if (row) { row.classList.add('selected'); row.scrollIntoView({ block: 'nearest' }); }
      }
      return;
    }
    const curId = state.selectedSigId || (items[0] && items[0].id);
    if (!curId) return;
    if (ev.key === 'Enter' || ev.key === 'o') {
      ev.preventDefault();
      patchToggleSignalRow(curId);
    } else if (ev.key === 'e') {
      ev.preventDefault();
      archiveSignalOptimistic(curId);
    } else if (ev.key === 'u') {
      ev.preventDefault();
      const sig = state.allItems.find(x => x.id === curId);
      if (sig) toggleReadOptimistic(curId, !sig.read);
    } else if (ev.key === 'a') {
      ev.preventDefault();
      const btn = document.querySelector(`#sysFeedList .sys-row[data-sig-id="${CSS.escape(curId)}"] button[data-act="signal-to-system"]`);
      if (btn) btn.click();
      else {
        patchToggleSignalRow(curId);
        document.querySelector(`#sysFeedList .sys-row[data-sig-id="${CSS.escape(curId)}"] button[data-act="signal-to-system"]`)?.click();
      }
    }
  });

  // ---- Router Contract (0ms warm paint + active-tab-first refresh) ---------

  function parseSysHash(hash) {
    const raw = String(hash || '');
    const [head, ...rest] = raw.split('&');
    const sub = head.startsWith('systems=') ? head.slice('systems='.length) : '';
    const params = new URLSearchParams(rest.join('&'));
    const project = params.get('project') || '';
    if (['team-signals', 'team-connectors', 'team-systems'].includes(sub)) {
      return { lane: 'team', teamSubtab: sub, tab: 'systems', project };
    }
    const tab = ['signals', 'sources', 'graphs'].includes(sub) ? sub : 'systems';
    return { lane: 'personal', teamSubtab: 'team-signals', tab, project };
  }

  function describe(hash) {
    const { lane, teamSubtab, tab } = parseSysHash(hash);
    if (lane === 'team') {
      return { kind: 'systems', title: teamSubtab === 'team-connectors' ? 'company connectors' : teamSubtab === 'team-systems' ? 'team automations' : 'team signals' };
    }
    return { kind: 'systems', title: tab === 'signals' ? 'feed' : tab === 'sources' ? 'sources' : tab === 'graphs' ? 'compute graphs' : 'automations' };
  }

  async function dispatch(hash) {
    const parsed = parseSysHash(hash);
    state.lane = parsed.lane;
    state.teamSubtab = parsed.teamSubtab;
    state.tab = parsed.tab;
    state.projectFilter = parsed.project;
    call('setRoute', 'systems', hash || 'systems');
    if (state.lane === 'team') {
      render();
      return;
    }
    hydrateCache();
    readPhoneStatus();

    const host = view();
    const hasWarm = (state.tab === 'systems' && state.systemsData)
      || ((state.tab === 'signals' || state.tab === 'sources') && state.signalsData)
      || (state.tab === 'graphs' && Array.isArray(state.graphsData));
    if (hasWarm) {
      render(); // 0ms instant paint!
    } else if (host) {
      host.innerHTML = '<div class="sys-wrap"><div class="sys-sub">Loading…</div></div>';
    }

    try {
      if (state.tab === 'graphs') {
        await loadGraphs();
        if (onPage() && state.tab === 'graphs') render();
        loadSystems().then(() => { if (onPage()) updateTabCounts(); }).catch(() => {});
      } else if (state.tab === 'systems') {
        await loadSystems();
        if (onPage() && state.tab === 'systems' && !state.editingSystem) render();
        loadSignals({ meta: true }).then(() => {
          if (!onPage()) return;
          if (state.tab === 'signals') patchFeedList();
          else if (state.tab === 'sources' && !state.editingConnector) render();
          else updateTabCounts();
        }).catch(() => {});
      } else {
        await loadSignals({ meta: true });
        if (onPage() && !state.editingConnector) {
          if (state.tab === 'signals' && hasWarm && document.getElementById('sysFeedList')) patchFeedList();
          else render();
        }
        loadSystems().then(() => { if (onPage()) updateTabCounts(); }).catch(() => {});
      }
    } catch (e) {
      if (host && !hasWarm) host.innerHTML = `<div class="sys-wrap"><div class="sys-empty">${h(e.message)}</div></div>`;
    }
  }

  let sseDebounce = null;
  function changed() {
    if (!onPage() || state.editingSystem || state.editingConnector) return;
    clearTimeout(sseDebounce);
    sseDebounce = setTimeout(async () => {
      if (!onPage() || state.editingSystem || state.editingConnector) return;
      try {
        if (state.tab === 'signals') {
          await loadSignals({ meta: false });
          if (onPage() && state.tab === 'signals') patchFeedList();
        } else if (state.tab === 'sources') {
          await loadSignals({ meta: true });
          if (onPage() && state.tab === 'sources' && !state.editingConnector) render();
        } else {
          await loadSystems();
          if (onPage() && state.tab === 'systems' && !state.editingSystem) render();
        }
      } catch {}
    }, 1500);
  }

  window.SystemsUI = { describe, dispatch, changed };

  if (phoneSignalsBridge()) {
    setTimeout(() => { syncPhoneFilterFromServer().then(drainPhoneSignalSpool); }, 2500);
    setInterval(() => { drainPhoneSignalSpool(); }, 15000);
    window.addEventListener('focus', () => { readPhoneStatus(); drainPhoneSignalSpool(); });
    window.addEventListener('online', () => { drainPhoneSignalSpool(); });
  }
})();
