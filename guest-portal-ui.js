'use strict';
/* guest-portal-ui.js — Scoped Customer / Guest Project Portal (design/132).
   When an external customer (scope === 'guest' or role === 'guest') opens their
   project invite link or visits Chattering, this presents a welcoming, zero-clutter
   Project Portal with Conversations (Watch toggles + New conversation when permitted)
   and Artifacts (shared project gallery), hiding all internal/admin/other-project chrome.
   Works seamlessly in Light, Dark, and Binary E-Ink themes. */

(function () {
  const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

  const KIND_LABELS = {
    web: 'WEB',
    markdown: 'DOC',
    image: 'IMG',
    widget: 'WIDGET',
    video: 'VIDEO',
    pdf: 'PDF',
    slides: 'SLIDES',
    svg: 'SVG',
    audio: 'AUDIO',
    folder: 'DIR',
    text: 'TXT',
  };

  const KIND_ICONS = {
    web: '◧',
    markdown: '¶',
    image: '▣',
    widget: '◫',
    video: '▶',
    pdf: '▤',
    slides: '▭',
    svg: '◇',
    audio: '♪',
    folder: '▦',
    text: '≡',
  };

  const state = {
    mounted: false,
    project: '',
    tab: 'conversations', // 'conversations' | 'artifacts'
    convFilter: 'all',    // 'all' | 'watching'
    artKind: '',
    projects: [],
    projectInfo: null,
    conversations: [],
    watchesByKey: new Map(),
    artifacts: [],
    loading: false,
    error: '',
    reqSeq: 0,
  };

  function isGuest(me) {
    const u = me || (typeof peopleState !== 'undefined' && peopleState.me) || window.chatteringMe || null;
    return Boolean(u && (u.scope === 'guest' || u.role === 'guest'));
  }

  function applyChromeMode(me) {
    const guest = isGuest(me);
    document.body.classList.toggle('guest-portal-mode', guest);
    return guest;
  }

  function currentThemeBucket() {
    const mode = document.documentElement.dataset.themeMode || '';
    const t = (typeof window.shownTheme === 'function' ? window.shownTheme() : '') || document.documentElement.dataset.theme || '';
    if (mode === 'binary' || t === 'eink') return 'eink';
    if (t.includes('dark')) return 'dark';
    return 'light';
  }

  function switchTheme(bucket) {
    const map = { light: 'light', dark: 'dark', eink: 'eink' };
    const target = map[bucket] || 'light';
    if (typeof selectTheme === 'function') {
      selectTheme(target, true);
    } else {
      try { localStorage.setItem('chattering.theme', target); } catch {}
      if (typeof window.applyTheme === 'function') window.applyTheme(target);
    }
    if (state.mounted) render();
  }

  function fmtRelTime(ts) {
    const ms = typeof ts === 'number' ? ts : Date.parse(ts || '');
    if (!Number.isFinite(ms) || ms <= 0) return '';
    const diff = Math.max(0, Date.now() - ms);
    const min = Math.floor(diff / 60000);
    if (min < 1) return 'just now';
    if (min < 60) return `${min}m ago`;
    const hr = Math.floor(min / 60);
    if (hr < 48) return `${hr}h ago`;
    const day = Math.floor(hr / 24);
    if (day < 60) return `${day}d ago`;
    return new Date(ms).toLocaleDateString();
  }

  function parseHash(h) {
    const raw = String(h || '').replace(/^#/, '');
    if (raw === 'portal') return { project: '', tab: 'conversations' };
    if (!raw.startsWith('portal=')) return null;
    const rest = raw.slice(7);
    const [projPart, ...tail] = rest.split('&');
    let project = projPart;
    try { project = decodeURIComponent(projPart); } catch {}
    const params = new URLSearchParams(tail.join('&'));
    const tab = params.get('tab') === 'artifacts' ? 'artifacts' : 'conversations';
    return { project, tab };
  }

  function buildHash(project, tab) {
    if (!project) return 'portal';
    return 'portal=' + encodeURIComponent(project) + (tab === 'artifacts' ? '&tab=artifacts' : '');
  }

  function convIdOfKey(key) {
    const k = String(key || '');
    return k.startsWith('v2:') ? k.slice(3) : '';
  }

  function previewTextOf(s) {
    if (s && s.last && s.last.text) return String(s.last.text).replace(/\s+/g, ' ').trim().slice(0, 160);
    return '';
  }

  async function fetchPortalData({ project = '', tab = null } = {}) {
    const seq = ++state.reqSeq;
    state.loading = true;
    state.error = '';
    if (tab) state.tab = tab;
    render();

    try {
      const [projRes, sessRes, watchRes] = await Promise.all([
        fetch('/api/v2/projects').then(r => r.ok ? r.json() : { projects: [] }).catch(() => ({ projects: [] })),
        fetch('/api/sessions').then(r => r.ok ? r.json() : []).catch(() => []),
        fetch('/api/watches').then(r => r.ok ? r.json() : { watches: [] }).catch(() => ({ watches: [] })),
      ]);
      if (seq !== state.reqSeq) return;

      const projects = Array.isArray(projRes && projRes.projects) ? projRes.projects : [];
      const allSessions = Array.isArray(sessRes) ? sessRes : [];
      const watches = Array.isArray(watchRes && watchRes.watches) ? watchRes.watches : [];

      // Fallback: if /api/v2/projects was empty, infer granted projects from visible sessions.
      const projMap = new Map();
      for (const p of projects) {
        if (!p || !p.name) continue;
        projMap.set(p.name, p);
      }
      for (const s of allSessions) {
        const pn = typeof projectOf === 'function' ? projectOf(s) : (s.project || s.v2Project || '');
        if (!pn || pn === '?' || pn === 'Loose conversations' || projMap.has(pn)) continue;
        projMap.set(pn, { id: pn, name: pn, title: pn, path: s.cwd || '', canAct: false });
      }
      state.projects = [...projMap.values()];

      let activeProj = project || state.project || '';
      if (!activeProj || !projMap.has(activeProj)) {
        activeProj = state.projects[0] ? state.projects[0].name : '';
      }
      state.project = activeProj;

      state.watchesByKey = new Map();
      for (const w of watches) {
        if (w && w.key) state.watchesByKey.set(w.key, w);
      }

      if (!activeProj) {
        state.projectInfo = null;
        state.conversations = [];
        state.artifacts = [];
        state.loading = false;
        render();
        return;
      }

      // Filter sessions strictly to the active granted project.
      state.conversations = allSessions
        .filter(s => {
          if (!s || s.hiddenFanout) return false;
          const pn = typeof projectOf === 'function' ? projectOf(s) : (s.project || s.v2Project || '');
          return pn === activeProj;
        })
        .sort((a, b) => {
          const wa = state.watchesByKey.get(a.key);
          const wb = state.watchesByKey.get(b.key);
          const ua = wa && wa.unread ? 1 : 0;
          const ub = wb && wb.unread ? 1 : 0;
          if (ub !== ua) return ub - ua;
          return (Number(b.activityAt || b.mtimeMs || 0) - Number(a.activityAt || a.mtimeMs || 0));
        });

      const [infoRes, artRes] = await Promise.all([
        fetch('/api/project?name=' + encodeURIComponent(activeProj)).then(r => r.ok ? r.json() : null).catch(() => null),
        fetch('/api/artifacts/gallery?project=' + encodeURIComponent(activeProj)).then(r => r.ok ? r.json() : { items: [] }).catch(() => ({ items: [] })),
      ]);
      if (seq !== state.reqSeq) return;

      state.projectInfo = infoRes && !infoRes.error ? infoRes : null;
      state.artifacts = Array.isArray(artRes && artRes.items) ? artRes.items : [];
      state.loading = false;
      render();
    } catch (e) {
      if (seq !== state.reqSeq) return;
      state.loading = false;
      state.error = (e && e.message) || 'Could not load project portal.';
      render();
    }
  }

  function activeProjectMeta() {
    const fromList = state.projects.find(p => p.name === state.project) || null;
    const info = state.projectInfo;
    const canAct = info ? Boolean(info.canAct) : Boolean(fromList && fromList.canAct);
    const title = (info && info.title) || (fromList && fromList.title) || state.project || 'Shared Project';
    const cwd = (info && info.cwd) || (fromList && fromList.path) || '';
    const summary = info && info.memory && (info.memory.coreIntent || (info.memory.overview && (info.memory.overview.summary || info.memory.overview.vision))) || '';
    return { name: state.project, title, canAct, cwd, summary };
  }

  async function toggleConversationWatch(key, btn) {
    const convId = convIdOfKey(key);
    if (!convId) {
      if (typeof toast === 'function') toast('Open this conversation to enable live watching.');
      return;
    }
    const cur = state.watchesByKey.get(key);
    const nextWatching = !cur;
    if (btn) btn.disabled = true;
    try {
      const r = await fetch(`/api/v2/conversations/${encodeURIComponent(convId)}/watch`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ watching: nextWatching, notifyOnReply: true, notifyOnArtifact: true }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || data.error) throw new Error(data.error || 'Could not update watch state.');
      if (data.watching) {
        state.watchesByKey.set(key, {
          key,
          convId,
          watching: true,
          notifyOnReply: data.notifyOnReply !== false,
          notifyOnArtifact: data.notifyOnArtifact !== false,
          watcherCount: Number(data.watcherCount || 1),
          unread: false,
        });
        if (typeof toast === 'function') toast('Watching — you’ll be notified on new replies and artifacts');
      } else {
        state.watchesByKey.delete(key);
        if (typeof toast === 'function') toast('Stopped watching conversation');
      }
      render();
    } catch (e) {
      if (typeof errToast === 'function') errToast(e.message || 'Could not update watch state.');
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  function startNewConversation() {
    const meta = activeProjectMeta();
    if (!meta.canAct) return;
    if (typeof showV2Chat === 'function') {
      showV2Chat({ draftProjectId: meta.name, draftCwd: meta.cwd || '' });
    } else if (typeof open === 'function') {
      location.hash = '#new=' + encodeURIComponent(meta.name);
    }
  }

  function openPortalArtifact(item) {
    if (!item) return;
    if (window.ArtifactGallery && typeof ArtifactGallery.openItem === 'function') {
      ArtifactGallery.openItem(item);
      return;
    }
    if (window.Artifacts && typeof Artifacts.open === 'function' && item.key) {
      Artifacts.open({ key: item.key, path: item.path, title: item.title, type: item.kind, call: item.call, widget: item.kind === 'widget' });
      return;
    }
    if (item.key && typeof open === 'function') {
      open(item.key);
    }
  }

  function renderConversationsTab(meta) {
    const watchedCount = state.conversations.filter(s => state.watchesByKey.has(s.key)).length;
    const rows = state.convFilter === 'watching'
      ? state.conversations.filter(s => state.watchesByKey.has(s.key))
      : state.conversations;

    if (!rows.length) {
      if (state.convFilter === 'watching') {
        return `<div class="gp-empty">
          <h3>No watched conversations yet</h3>
          <p>Click <b>Watch</b> on any conversation to get notified whenever an AI reply completes or a new artifact is created.</p>
          <button type="button" class="gp-filter-pill" data-gp-conv-filter="all">Show all conversations</button>
        </div>`;
      }
      return `<div class="gp-empty">
        <h3>Welcome to ${esc(meta.title)}</h3>
        <p>${meta.canAct
          ? 'No conversations here yet. Start a conversation to collaborate with the team and AI.'
          : 'No conversations have been shared in this project yet. Check back soon or browse Artifacts.'}</p>
        ${meta.canAct ? '<button type="button" class="gp-new-btn" data-gp-new>+ Start first conversation</button>' : ''}
      </div>`;
    }

    const filterRow = watchedCount > 0 ? `
      <div class="gp-filter-pills" style="margin-bottom:12px">
        <button type="button" class="gp-filter-pill${state.convFilter === 'all' ? ' is-active' : ''}" data-gp-conv-filter="all">All (${state.conversations.length})</button>
        <button type="button" class="gp-filter-pill${state.convFilter === 'watching' ? ' is-active' : ''}" data-gp-conv-filter="watching">★ Watching (${watchedCount})</button>
      </div>
    ` : '';

    return filterRow + `<div class="gp-conv-list">${rows.map(s => {
      const watch = state.watchesByKey.get(s.key);
      const watching = Boolean(watch);
      const unread = Boolean(watch && watch.unread);
      const preview = previewTextOf(s);
      const when = fmtRelTime(s.activityAt || s.lastTs || s.mtimeMs);
      const parts = Array.isArray(s.participants) ? s.participants : [];
      const partBubbles = parts.length > 1 && typeof userBubble === 'function'
        ? `<span class="gp-conv-participants" title="${esc(parts.map(p => p.name).filter(Boolean).join(', '))}">${parts.slice(0, 4).map(p => userBubble(p)).join('')}</span>`
        : '';
      const watchCountNote = watch && watch.watcherCount > 1 ? ` · ${watch.watcherCount} watching` : '';
      const canWatch = Boolean(convIdOfKey(s.key));
      return `
        <div class="gp-conv-card${unread ? ' is-unread' : ''}" data-gp-open-conv="${esc(s.key)}" tabindex="0" role="button">
          <div class="gp-conv-main">
            <div class="gp-conv-title-line">
              ${unread ? '<span class="gp-unread-dot" aria-label="New activity"></span>' : ''}
              <span class="gp-conv-title">${esc(s.title || s.timelineTitle || 'Conversation')}</span>
              ${unread ? `<span class="gp-unread-pill">${watch.lastActivityKind === 'artifact' ? 'new artifact' : 'new reply'}</span>` : ''}
            </div>
            ${preview ? `<div class="gp-conv-preview">${esc(preview)}</div>` : ''}
            <div class="gp-conv-meta">
              ${partBubbles}
              ${when ? `<span>Updated ${esc(when)}</span>` : ''}
              ${watchCountNote ? `<span>${esc(watchCountNote)}</span>` : ''}
            </div>
          </div>
          <div class="gp-conv-actions">
            ${canWatch ? `<button type="button" class="gp-watch-toggle${watching ? ' is-watching' : ''}" data-gp-watch="${esc(s.key)}" aria-pressed="${watching}" title="${watching ? 'Stop watching this conversation' : 'Watch for new replies and artifacts'}">${watching ? '★ Watching' : '☆ Watch'}</button>` : ''}
          </div>
        </div>
      `;
    }).join('')}</div>`;
  }

  function renderArtifactsTab() {
    const items = state.artifacts || [];
    if (!items.length) {
      return `<div class="gp-empty">
        <h3>No artifacts yet</h3>
        <p>Pages, charts, documents, slides, and visuals created in this project will appear in this shared gallery.</p>
      </div>`;
    }
    const kinds = [...new Set(items.map(i => i && i.kind).filter(Boolean))];
    const filtered = state.artKind ? items.filter(i => i && i.kind === state.artKind) : items;
    const kindBar = kinds.length > 1 ? `
      <div class="gp-filter-pills" style="margin-bottom:14px">
        <button type="button" class="gp-filter-pill${!state.artKind ? ' is-active' : ''}" data-gp-art-kind="">All (${items.length})</button>
        ${kinds.map(k => `<button type="button" class="gp-filter-pill${state.artKind === k ? ' is-active' : ''}" data-gp-art-kind="${esc(k)}">${esc(KIND_LABELS[k] || k.toUpperCase())}</button>`).join('')}
      </div>
    ` : '';

    return kindBar + `<div class="gp-art-grid">${filtered.map((item, idx) => {
      const kind = item.kind || 'text';
      const badge = KIND_LABELS[kind] || kind.toUpperCase();
      const icon = KIND_ICONS[kind] || '▤';
      const hasThumb = Boolean(item.id && (item.thumbStatus === 'ready' || item.hasThumb || item.kind === 'image'));
      const thumbUrl = hasThumb ? `/api/artifacts/thumb?id=${encodeURIComponent(item.id)}` : '';
      const when = fmtRelTime(item.ts || item.updatedAt || item.mtimeMs);
      return `
        <button type="button" class="gp-art-card" data-gp-art-idx="${idx}">
          <div class="gp-art-thumb">
            ${thumbUrl
              ? `<img src="${esc(thumbUrl)}" alt="" loading="lazy" onerror="this.remove()">`
              : `<span class="gp-art-fallback" aria-hidden="true">${icon}</span>`}
            <span class="gp-art-kind">${esc(badge)}</span>
          </div>
          <div class="gp-art-body">
            <div class="gp-art-title">${esc(item.title || item.name || 'Artifact')}</div>
            ${item.intro ? `<div class="gp-art-intro">${esc(item.intro)}</div>` : ''}
            <div class="gp-art-meta">
              <span>${when ? esc(when) : ''}</span>
              <span>Open →</span>
            </div>
          </div>
        </button>
      `;
    }).join('')}</div>`;
  }

  function render() {
    if (!state.mounted) return;
    const host = document.getElementById('view');
    if (!host) return;
    const me = (typeof peopleState !== 'undefined' && peopleState.me) || window.chatteringMe || null;
    const meta = activeProjectMeta();
    const themeBucket = currentThemeBucket();
    const convCount = state.conversations.length;
    const artCount = state.artifacts.length;

    const projectSelectHtml = state.projects.length > 1
      ? `<select class="gp-project-select" id="gpProjectSelect" aria-label="Switch shared project">${state.projects.map(p => `<option value="${esc(p.name)}"${p.name === state.project ? ' selected' : ''}>${esc(p.title || p.name)}</option>`).join('')}</select>`
      : '';

    const meHtml = me
      ? `<span class="gp-me-chip" title="Signed in as ${esc(me.name || 'Guest')}">${typeof userBubble === 'function' ? userBubble(me) : ''}<span>${esc(me.name || 'Guest')}</span></span>`
      : '';

    host.innerHTML = `
      <div class="gp-portal" data-gp-project="${esc(meta.name)}">
        <header class="gp-header">
          <div class="gp-header-top">
            <div class="gp-brand">
              <div class="gp-eyebrow">
                <span>Project Portal</span>
                <span class="gp-access-badge${meta.canAct ? ' can-act' : ''}">${meta.canAct ? 'Collaborator' : 'Read only'}</span>
              </div>
              <div class="gp-title-row">
                <h1 class="gp-title">${esc(meta.title)}</h1>
                ${projectSelectHtml}
              </div>
              ${meta.summary ? `<p class="gp-subtitle">${esc(meta.summary)}</p>` : ''}
            </div>
            <div class="gp-header-controls">
              ${meHtml}
              <div class="gp-theme-seg" role="group" aria-label="Theme">
                <button type="button" data-gp-theme="light" class="${themeBucket === 'light' ? 'is-active' : ''}" aria-pressed="${themeBucket === 'light'}">Light</button>
                <button type="button" data-gp-theme="dark" class="${themeBucket === 'dark' ? 'is-active' : ''}" aria-pressed="${themeBucket === 'dark'}">Dark</button>
                <button type="button" data-gp-theme="eink" class="${themeBucket === 'eink' ? 'is-active' : ''}" aria-pressed="${themeBucket === 'eink'}">E-Ink</button>
              </div>
              ${meta.canAct ? '<button type="button" class="gp-new-btn" data-gp-new>+ New conversation</button>' : ''}
            </div>
          </div>
          <div class="gp-tabs-bar">
            <nav class="gp-tabs" role="tablist" aria-label="Project sections">
              <button type="button" role="tab" class="gp-tab${state.tab === 'conversations' ? ' is-active' : ''}" aria-selected="${state.tab === 'conversations'}" data-gp-tab="conversations">
                Conversations <span class="gp-tab-count">${convCount}</span>
              </button>
              <button type="button" role="tab" class="gp-tab${state.tab === 'artifacts' ? ' is-active' : ''}" aria-selected="${state.tab === 'artifacts'}" data-gp-tab="artifacts">
                Artifacts <span class="gp-tab-count">${artCount}</span>
              </button>
            </nav>
          </div>
        </header>

        <section class="gp-body">
          ${state.loading && !convCount && !artCount
            ? '<div class="gp-empty"><p>Loading shared project…</p></div>'
            : state.error
              ? `<div class="gp-empty"><h3>Could not load project</h3><p>${esc(state.error)}</p></div>`
              : !state.project
                ? '<div class="gp-empty"><h3>No shared projects</h3><p>You do not currently have access to any projects on this workspace. Ask your host for a project invite link.</p></div>'
                : state.tab === 'artifacts'
                  ? renderArtifactsTab()
                  : renderConversationsTab(meta)}
        </section>

        <footer class="gp-footer">
          <span>Shared workspace · scoped to ${esc(meta.title || 'your invited project')}</span>
          <a href="/guests" target="_blank" rel="noopener">About guest access</a>
        </footer>
      </div>
    `;

    bindEvents(host);
  }

  function bindEvents(host) {
    const sel = host.querySelector('#gpProjectSelect');
    if (sel) {
      sel.onchange = () => {
        openPortal({ project: sel.value, tab: state.tab });
      };
    }

    host.querySelectorAll('[data-gp-theme]').forEach(btn => {
      btn.onclick = () => switchTheme(btn.dataset.gpTheme);
    });

    host.querySelectorAll('[data-gp-new]').forEach(btn => {
      btn.onclick = () => startNewConversation();
    });

    host.querySelectorAll('[data-gp-tab]').forEach(btn => {
      btn.onclick = () => {
        const nextTab = btn.dataset.gpTab === 'artifacts' ? 'artifacts' : 'conversations';
        state.tab = nextTab;
        if (typeof setRoute === 'function') setRoute('portal', buildHash(state.project, nextTab));
        render();
      };
    });

    host.querySelectorAll('[data-gp-conv-filter]').forEach(btn => {
      btn.onclick = () => {
        state.convFilter = btn.dataset.gpConvFilter === 'watching' ? 'watching' : 'all';
        render();
      };
    });

    host.querySelectorAll('[data-gp-art-kind]').forEach(btn => {
      btn.onclick = () => {
        state.artKind = btn.dataset.gpArtKind || '';
        render();
      };
    });

    host.querySelectorAll('[data-gp-watch]').forEach(btn => {
      btn.onclick = e => {
        e.stopPropagation();
        void toggleConversationWatch(btn.dataset.gpWatch, btn);
      };
    });

    host.querySelectorAll('[data-gp-open-conv]').forEach(card => {
      const go = () => {
        const key = card.dataset.gpOpenConv;
        if (key && typeof open === 'function') open(key);
      };
      card.onclick = e => {
        if (e.target && e.target.closest && e.target.closest('[data-gp-watch]')) return;
        go();
      };
      card.onkeydown = e => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          go();
        }
      };
    });

    const filteredArts = state.artKind ? (state.artifacts || []).filter(i => i && i.kind === state.artKind) : (state.artifacts || []);
    host.querySelectorAll('[data-gp-art-idx]').forEach(card => {
      card.onclick = () => {
        const item = filteredArts[Number(card.dataset.gpArtIdx)];
        if (item) openPortalArtifact(item);
      };
    });
  }

  function openPortal({ project = '', tab = 'conversations' } = {}) {
    if (typeof markSettingsClosed === 'function') markSettingsClosed();
    if (typeof unmountV2Chat === 'function') unmountV2Chat();
    state.mounted = true;
    state.tab = tab === 'artifacts' ? 'artifacts' : 'conversations';
    if (project) state.project = project;
    if (typeof setRoute === 'function') setRoute('portal', buildHash(state.project || project, state.tab));
    void fetchPortalData({ project: project || state.project, tab: state.tab });
  }

  function unmount() {
    state.mounted = false;
  }

  window.addEventListener('chattering:watch-activity', ev => {
    const d = ev && ev.detail;
    if (!d || !d.key) return;
    const prev = state.watchesByKey.get(d.key);
    if (prev) {
      state.watchesByKey.set(d.key, {
        ...prev,
        unread: true,
        lastActivityAt: d.at || Date.now(),
        lastActivityKind: d.kind || 'reply',
        lastActivitySummary: d.summary || '',
      });
    }
    if (state.mounted) void fetchPortalData({ project: state.project, tab: state.tab });
  });

  window.addEventListener('chattering:identity', () => {
    const guest = applyChromeMode();
    if (guest && typeof viewKind !== 'undefined' && (viewKind === 'home' || viewKind === 'settings')) {
      openPortal({ project: state.project });
    } else if (state.mounted) {
      render();
    }
  });

  window.GuestPortal = {
    isGuest,
    applyChromeMode,
    parseHash,
    open: openPortal,
    unmount,
    refresh: () => { if (state.mounted) void fetchPortalData({ project: state.project, tab: state.tab }); },
    currentProject: () => state.project,
  };
})();
