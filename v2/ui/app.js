// Chattering v2 App Bootstrap — supports BOTH:
//   1. Embedded inside v1's full app shell (`mountV2Chat(containerEl, opts)`)
//      keeping Voice/Frog/Reading/Ink/Artifacts/Settings/Accounts intact!
//   2. Standalone mode (`v2/ui/index.html` via `./chattering-v2`)

import { Store, api } from './state.js';
import { esc, setMarkdownRenderer } from './markdown.js';
import { ComposerController } from './composer.js';
import { LiveStripController } from './live-strip.js';
import { renderTimeline, bindTimelineEvents } from './timeline.js';
import { renderTreePanel, harnessShortLabel, delegationStatusMeta } from './tree-drawer.js';
import { WorkspacePanel } from './workspace-panel.js';
import { TraceStudioController } from './trace-view.js';

const THEMES = ['light', 'dark', 'eink'];

function buildEmbeddedHtml() {
  return `
    <div class="v2-chat-root v2-embedded">
      <div class="app-shell" data-v2="appShell">
        <main class="main-col" data-v2="mainCol">
          <header class="conv-header v2-quiet-head" data-v2="convHeader">
            <div class="hdr-left">
              <button type="button" class="folder-badge folder-picker-btn" data-v2="folderBadge" title="Choose workspace folder or project"></button>
              <input type="text" class="conv-title-input" data-v2="convTitleInput" value="new conversation" aria-label="Conversation title" />
              <button type="button" class="v2-share-btn" data-v2="shareBtn" hidden title="Who can see this" aria-label="Who can see this">◎</button>
              <span class="v2-conv-presence" data-v2="convPresence" hidden></span>
              <button type="button" class="v2-changes-btn" data-v2="changesBtn" hidden title="Review every change this conversation and its sub-agents made">± changes</button>
              <button type="button" class="v2-graph-btn" data-v2="graphBtn" hidden title="Explore cross-harness delegation graph"></button>
              <button type="button" class="v2-trace-btn" data-v2="traceBtn" hidden title="Inspect complete conversation trace &amp; exact provider wire payload (Shift+X)">◫ trace</button>
            </div>
            <div class="hdr-right">
              <span class="conn-pill conn-pill-compact" data-v2="connStatus" title="Live sync status" hidden><span class="dot"></span>Connecting…</span>
              <div class="menu-wrap">
                <button type="button" class="icon-btn" data-v2="moreMenuBtn" aria-label="More conversation actions" aria-haspopup="true" aria-expanded="false" title="Conversation options">⋯</button>
                <div class="popover-menu" data-v2="moreMenu" hidden>
                  <button type="button" data-action="pick-folder">Change folder / project…</button>
                  <button type="button" data-action="fork-conv">Fork conversation</button>
                  <button type="button" data-action="open-trace">Trace &amp; wire inspector (Shift+X)</button>
                  <button type="button" data-action="open-tree">Conversation tree (Shift+T)</button>
                  <button type="button" data-action="open-files">Workspace files (Ctrl+B)</button>
                  <button type="button" data-action="git-diff">Inspect git changes</button>
                  <button type="button" data-action="v1-made" data-v1-only>What this conversation made</button>
                  <button type="button" data-action="v1-artifacts" data-v1-only>Artifacts</button>
                  <button type="button" data-action="v1-share" data-v1-only>Share / Who can see this…</button>
                  <button type="button" data-action="v1-move-project" data-v1-only>Move to another project…</button>
                  <button type="button" data-action="v1-open-project" data-v1-only>Project overview &amp; invite…</button>
                  <hr />
                  <button type="button" data-action="compact-conv">Compact conversation (/compact)</button>
                  <button type="button" data-action="export-md">Copy conversation as Markdown</button>
                  <button type="button" data-action="refresh-agents">Refresh AI models &amp; quotas</button>
                  <hr />
                  <button type="button" data-action="live-terminal">Continue in agent’s own screen</button>
                  <button type="button" data-action="raw-terminal">Fallback: raw terminal command…</button>
                  <button type="button" data-action="delete-conv" class="danger-item">Delete conversation</button>
                </div>
              </div>
            </div>
          </header>

          <div class="v2-setup-banner" data-v2="setupBanner" hidden></div>
          <div class="v2-deleg-banner" data-v2="delegationBanner" hidden></div>
          <div class="v2-live-term-dock" data-v2="liveTermDock" hidden></div>

          <section class="timeline-scroll" data-v2="timelineScroll" aria-label="Conversation timeline">
            <div class="timeline-inner" data-v2="timelineInner">
              <div class="empty-welcome v2-draft-empty" data-v2="emptyWelcome">
                <div class="v2-draft-title" data-v2="draftTitle">new conversation</div>
                <div class="v2-draft-folder-row">
                  <button type="button" class="v2-draft-folder-btn" data-v2="draftFolderBtn" title="Pick a project or browse any folder on disk">Choose folder…</button>
                </div>
                <p class="v2-draft-sub" data-v2="draftSub">Pick one model below, or check several to compare side by side. Everything stays changeable until you send.</p>
              </div>
              <div class="timeline-list" data-v2="timelineList"></div>
              <div class="queue-area" data-v2="queueArea" hidden></div>
            </div>
          </section>

          <div class="composer-dock" data-v2="composerDock">
            <div class="v2-live-strip-host" data-v2="liveStripHost"></div>
            <div data-v2="mainComposerHost"></div>
          </div>
        </main>

        <aside class="right-panel" data-v2="rightPanel" hidden aria-label="Workspace and tree panel">
          <div class="rp-tabs">
            <button type="button" class="rp-tab active" data-tab="files">Files</button>
            <button type="button" class="rp-tab" data-tab="diff">Git diff</button>
            <button type="button" class="rp-tab" data-tab="tree">Tree</button>
            <button type="button" class="icon-btn rp-close" data-v2="closeRightPanelBtn" aria-label="Close side panel">✕</button>
          </div>
          <div class="rp-body" data-v2="rpBody"></div>
        </aside>

        <section class="ts-studio" data-v2="traceStudio" hidden aria-label="Conversation trace and wire inspector"></section>
      </div>

      <div class="modal-backdrop" data-v2="modalBackdrop" hidden>
        <div class="modal-card" data-v2="modalCard" role="dialog" aria-modal="true"></div>
      </div>
      <div class="toast-host" data-v2="toastHost" aria-live="polite"></div>
    </div>
  `;
}

export function mountV2Chat(rootEl, {
  embedded = false,
  wsPath = embedded ? '/api/v2/ws' : '/ws',
  convId = null,
  v1Key = null,
  draftCwd = '',
  draftProjectId = '',
  draftText = '',
  draftParts = [],
  draftImages = [],
  draftGroup = '',
  createdSetup = null,
  scrollTarget = null,
  highlightQuery = '',
  v1Bridge = null,
  onBackToClassic = null,
  onConvChanged = null,
} = {}) {
  let scopeEl = rootEl;
  if (embedded) {
    rootEl.innerHTML = buildEmbeddedHtml();
    scopeEl = rootEl.querySelector('.v2-chat-root');
  }

  const q = name => embedded
    ? scopeEl.querySelector(`[data-v2="${name}"]`)
    : document.getElementById(name);

  const els = {
    appShell: q('appShell'),
    sidebar: q('sidebar'),
    openSidebarBtn: q('openSidebarBtn'),
    closeSidebarBtn: q('closeSidebarBtn'),
    themeToggle: q('themeToggle'),
    classicBtn: q('classicBtn'),
    newChatBtn: q('newChatBtn'),
    searchInput: q('searchInput'),
    projectsList: q('projectsList'),
    clearProjectFilter: q('clearProjectFilter'),
    convListTitle: q('convListTitle'),
    convCount: q('convCount'),
    conversationsList: q('conversationsList'),
    importedCount: q('importedCount'),
    importedList: q('importedList'),
    rescanImportedBtn: q('rescanImportedBtn'),
    connStatus: q('connStatus'),
    convTitleInput: q('convTitleInput'),
    shareBtn: q('shareBtn'),
    convPresence: q('convPresence'),
    folderBadge: q('folderBadge'),
    changesBtn: q('changesBtn'),
    graphBtn: q('graphBtn'),
    traceBtn: q('traceBtn'),
    toggleTreeBtn: q('toggleTreeBtn'),
    toggleFilesBtn: q('toggleFilesBtn'),
    moreMenuBtn: q('moreMenuBtn'),
    moreMenu: q('moreMenu'),
    setupBanner: q('setupBanner'),
    delegationBanner: q('delegationBanner'),
    liveTermDock: q('liveTermDock'),
    timelineScroll: q('timelineScroll'),
    emptyWelcome: q('emptyWelcome'),
    draftTitle: q('draftTitle'),
    draftFolderBtn: q('draftFolderBtn'),
    draftSub: q('draftSub'),
    timelineList: q('timelineList'),
    queueArea: q('queueArea'),
    composerDock: q('composerDock'),
    liveStripHost: q('liveStripHost'),
    mainComposerHost: q('mainComposerHost'),
    rightPanel: q('rightPanel'),
    rpBody: q('rpBody'),
    closeRightPanelBtn: q('closeRightPanelBtn'),
    traceStudio: q('traceStudio'),
    modalBackdrop: q('modalBackdrop'),
    modalCard: q('modalCard'),
    toastHost: q('toastHost'),
  };

  if (v1Bridge && typeof v1Bridge.renderMarkdown === 'function') {
    setMarkdownRenderer(v1Bridge.renderMarkdown);
  }

  const store = new Store({ wsPath, embedded });
  let rightTab = 'files';
  let searchQuery = '';
  let searchResults = null;
  let modalCleanup = null;
  let activeModalComposer = null;
  let activeLiveTermKey = null;
  let pendingGroupId = draftGroup || '';
  let activeSetupBanner = createdSetup || null;
  let pendingScrollTarget = scrollTarget || null;
  let activeHighlightQuery = String(highlightQuery || '').trim();
  let activeHitIdx = 0;
  let destroyed = false;
  const isCoarsePointer = () => typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(pointer: coarse)').matches;

  if (!embedded && els.moreMenu) {
    for (const el of els.moreMenu.querySelectorAll('[data-v1-only]')) el.hidden = true;
  }

  function toast(msg) {
    if (v1Bridge && typeof v1Bridge.toast === 'function') {
      v1Bridge.toast(String(msg));
      return;
    }
    if (!els.toastHost) return;
    const div = document.createElement('div');
    div.className = 'toast';
    div.textContent = String(msg);
    els.toastHost.appendChild(div);
    setTimeout(() => div.remove(), 3400);
  }

  function openModal(html, onMount = null) {
    closeModal();
    els.modalCard.innerHTML = html;
    els.modalBackdrop.hidden = false;
    if (onMount) modalCleanup = onMount(els.modalCard) || null;
  }

  function closeModal() {
    if (typeof modalCleanup === 'function') { try { modalCleanup(); } catch {} }
    modalCleanup = null;
    if (els.modalBackdrop) els.modalBackdrop.hidden = true;
    if (els.modalCard) els.modalCard.innerHTML = '';
  }

  els.modalBackdrop.addEventListener('click', e => {
    if (e.target === els.modalBackdrop || e.target.closest('[data-close-modal]')) closeModal();
  });

  // Standalone theme switcher (embedded mode inherits v1's theme tokens!)
  if (!embedded && els.themeToggle) {
    const applyTheme = theme => {
      const t = THEMES.includes(theme) ? theme : 'light';
      document.documentElement.dataset.theme = t;
      localStorage.setItem('ch2_theme', t);
      els.themeToggle.title = `Theme: ${t} (click to switch Light / Dark / E-Ink)`;
    };
    applyTheme(localStorage.getItem('ch2_theme') || 'light');
    els.themeToggle.addEventListener('click', () => {
      const cur = document.documentElement.dataset.theme || 'light';
      applyTheme(THEMES[(THEMES.indexOf(cur) + 1) % THEMES.length]);
    });
  }

  if (els.classicBtn && typeof onBackToClassic === 'function') {
    els.classicBtn.addEventListener('click', () => onBackToClassic(store.conversation));
  }

  async function openEmbeddedLiveTerminal() {
    if (!v1Bridge || !v1Bridge.liveTerminal) {
      toast('Embedded agent screen is available when running inside Chattering.');
      return;
    }
    if (!store.activeConvId) {
      toast('Start or open a conversation first.');
      return;
    }
    const t = (store.selectedTargets && store.selectedTargets[0]) || { agentId: 'agy', accountId: 'default' };
    try {
      const started = await api(`/api/v2/conversations/${encodeURIComponent(store.activeConvId)}/live-terminal`, {
        method: 'POST',
        body: { agentId: t.agentId, accountId: t.accountId || 'default' },
      });
      activeLiveTermKey = started.key;
      if (els.liveTermDock) {
        els.liveTermDock.hidden = false;
        const dockHtml = v1Bridge.liveTerminal.dockHtml
          ? v1Bridge.liveTerminal.dockHtml(started.key, { name: started.name || t.agentId, harness: t.agentId, running: true })
          : `<div class="lt-fallback-box">Live terminal started (${esc(started.name || t.agentId)}).</div>`;
        els.liveTermDock.innerHTML = `
          <div class="v2-live-term-hdr">
            <span>Embedded interactive screen · <strong>${esc(started.name || t.agentId)}</strong></span>
            <button type="button" class="ghost-btn" data-close-live-term>← Back to unified chat</button>
          </div>
          <div class="v2-live-term-body">${dockHtml}</div>
        `;
        if (typeof v1Bridge.liveTerminal.mount === 'function') {
          v1Bridge.liveTerminal.mount(started.key, { name: started.name || t.agentId, harness: t.agentId, running: true }, els.liveTermDock.querySelector('.v2-live-term-body'));
        }
        els.liveTermDock.querySelector('[data-close-live-term]').onclick = () => closeEmbeddedLiveTerminal();
      }
    } catch (e) {
      toast(e.message || 'Could not open embedded agent screen.');
    }
  }

  async function closeEmbeddedLiveTerminal() {
    const hadTerm = !!activeLiveTermKey;
    const stopKey = activeLiveTermKey;
    activeLiveTermKey = null;
    if (els.liveTermDock) {
      els.liveTermDock.hidden = true;
      els.liveTermDock.innerHTML = '';
    }
    if (hadTerm && v1Bridge && v1Bridge.liveTerminal) {
      try {
        await api('/api/live-terminal/stop', { method: 'POST', body: { id: stopKey, back: true } }).catch(() => {});
      } catch {}
      if (store.activeConvId && !destroyed) {
        try {
          await api(`/api/v2/conversations/${encodeURIComponent(store.activeConvId)}/sync-native`, { method: 'POST', body: {} });
          await store.openConversation(store.activeConvId);
        } catch {}
      }
    }
  }

  async function applyWorkspaceChoice(cwd, projectId = '') {
    const cleanCwd = String(cwd || '').trim();
    const cleanProj = String(projectId || (cleanCwd ? cleanCwd.split('/').filter(Boolean).pop() : '') || '');
    if (store.activeConvId) {
      try {
        const res = await api(`/api/v2/conversations/${encodeURIComponent(store.activeConvId)}`, {
          method: 'PATCH',
          body: { cwd: cleanCwd, projectId: cleanProj },
        });
        if (res && res.conversation) store.conversation = res.conversation;
        renderHeader();
        toast(cleanCwd ? `Workspace set to ${cleanCwd}` : 'Set to loose conversation');
      } catch (e) {
        toast(e.message || 'Could not change workspace folder.');
      }
    } else {
      store.draftCwd = cleanCwd;
      store.selectedProjectId = cleanProj || null;
      renderHeader();
      await clipProjectMemoryForCwd(cleanCwd, cleanProj);
    }
  }

  async function openFolderPickerModal() {
    if (!store.projects.length) {
      await store.refreshProjects().catch(() => {});
    }
    const curCwd = (store.conversation && store.conversation.cwd) || store.draftCwd || '';
    openModal(`
      <div class="modal-hdr">
        <h2>Choose folder or project</h2>
        <button type="button" class="icon-btn" data-close-modal>✕</button>
      </div>
      <input type="search" class="v2-fp-search" data-fp-filter placeholder="Filter projects or paste a folder path…" autocomplete="off" />
      <div class="v2-fp-section">
        <button type="button" class="v2-fp-row ${!curCwd ? 'active' : ''}" data-fp-loose>
          <span class="v2-fp-name">No folder (loose conversation)</span>
          <span class="v2-fp-path">Isolated scratch folder</span>
        </button>
      </div>
      <div class="v2-fp-hdr">Projects</div>
      <div class="v2-fp-list" data-fp-projects></div>
      <div class="v2-fp-hdr">Browse folders on disk</div>
      <div class="v2-fp-browser" data-fp-browser>Loading folders…</div>
    `, card => {
      const filterEl = card.querySelector('[data-fp-filter]');
      const projListEl = card.querySelector('[data-fp-projects]');
      const browserEl = card.querySelector('[data-fp-browser]');
      let browseDir = curCwd || '';

      const renderProjRows = () => {
        const q = filterEl.value.trim().toLowerCase();
        const filtered = (store.projects || []).filter(p =>
          !q || String(p.name || '').toLowerCase().includes(q) || String(p.path || '').toLowerCase().includes(q)
        );
        projListEl.innerHTML = filtered.slice(0, 50).map(p => {
          const shortP = String(p.path || '').replace(/^\/home\/[^/]+/, '~');
          const on = curCwd && p.path === curCwd;
          return `
            <button type="button" class="v2-fp-row ${on ? 'active' : ''}" data-fp-pick-path="${esc(p.path)}" data-fp-pick-id="${esc(p.id || p.name || '')}">
              <span class="v2-fp-name">${esc(p.title || p.name || p.id)}${p.hasMemory ? ' · ◈' : ''}</span>
              <span class="v2-fp-path">${esc(shortP)}</span>
            </button>
          `;
        }).join('') || `<div class="v2-fp-empty">No matching projects — browse folders below.</div>`;
      };

      const loadBrowser = async dir => {
        try {
          const qs = dir ? `?dir=${encodeURIComponent(dir)}` : '';
          const data = await api(`/api/v2/folders${qs}`);
          browseDir = data.current || '';
          const shortCur = browseDir.replace(/^\/home\/[^/]+/, '~');
          browserEl.innerHTML = `
            <div class="v2-fp-curbar">
              ${data.parent ? `<button type="button" class="ghost-btn" data-fp-cd="${esc(data.parent)}">↑ Up</button>` : ''}
              <code class="v2-fp-curpath" title="${esc(browseDir)}">${esc(shortCur)}</code>
              <button type="button" class="btn-primary v2-fp-use-btn" data-fp-pick-path="${esc(browseDir)}" data-fp-pick-id="${esc(browseDir.split('/').filter(Boolean).pop() || '')}">Use this folder</button>
            </div>
            <div class="v2-fp-subdirs">
              ${(data.dirs || []).map(d => `
                <div class="v2-fp-subrow">
                  <button type="button" class="v2-fp-cd-btn" data-fp-cd="${esc(d.path)}">▸ ${esc(d.name)}${d.isGit ? ' <span class="v2-fp-git">git</span>' : ''}</button>
                  <button type="button" class="text-btn" data-fp-pick-path="${esc(d.path)}" data-fp-pick-id="${esc(d.name)}">Select</button>
                </div>
              `).join('') || '<div class="v2-fp-empty">No subfolders inside this directory.</div>'}
            </div>
          `;
        } catch (e) {
          browserEl.innerHTML = `<div class="v2-fp-empty">${esc(e.message || 'Cannot browse folders here.')}</div>`;
        }
      };

      filterEl.addEventListener('input', renderProjRows);
      filterEl.addEventListener('keydown', async e => {
        if (e.key === 'Enter') {
          const raw = filterEl.value.trim();
          if (raw.startsWith('/') || raw.startsWith('~/')) {
            e.preventDefault();
            await loadBrowser(raw);
          }
        }
      });

      card.addEventListener('click', async e => {
        if (e.target.closest('[data-fp-loose]')) {
          closeModal();
          await applyWorkspaceChoice('', '');
          return;
        }
        const pick = e.target.closest('[data-fp-pick-path]');
        if (pick) {
          const chosenPath = pick.dataset.fpPickPath;
          const chosenId = pick.dataset.fpPickId || '';
          closeModal();
          await applyWorkspaceChoice(chosenPath, chosenId);
          return;
        }
        const cd = e.target.closest('[data-fp-cd]');
        if (cd) {
          await loadBrowser(cd.dataset.fpCd);
        }
      });

      renderProjRows();
      loadBrowser(browseDir);
      requestAnimationFrame(() => filterEl.focus());
    });
  }

  // Ensure a live-strip host exists right above the composer in standalone mode too.
  if (!els.liveStripHost && els.mainComposerHost && els.mainComposerHost.parentNode) {
    const lsHost = document.createElement('div');
    lsHost.className = 'v2-live-strip-host';
    els.mainComposerHost.parentNode.insertBefore(lsHost, els.mainComposerHost);
    els.liveStripHost = lsHost;
  }

  // Keep `.timeline-scroll`'s bottom padding synced to the floating composer dock's
  // actual height (so growing textareas, attached chips, or opening the Glass Wall
  // never cover prose — and keep the reader pinned at the bottom if they were there).
  const dockEl = els.composerDock || (els.mainComposerHost && els.mainComposerHost.closest('.composer-dock')) || els.mainComposerHost;
  let dockObserver = null;
  if (dockEl && typeof ResizeObserver !== 'undefined') {
    let prevDockH = 0;
    const syncDockHeight = () => {
      const h = Math.ceil(dockEl.getBoundingClientRect().height || 0);
      if (h > 40 && scopeEl && h !== prevDockH) {
        const sc = els.timelineScroll;
        const wasNearBottom = sc ? (sc.scrollHeight - sc.scrollTop - sc.clientHeight < 90) : false;
        const grew = h > prevDockH;
        prevDockH = h;
        scopeEl.style.setProperty('--v2-compose-h', `${h}px`);
        if (sc && wasNearBottom && grew) {
          requestAnimationFrame(() => { sc.scrollTop = sc.scrollHeight; });
        }
      }
    };
    dockObserver = new ResizeObserver(syncDockHeight);
    dockObserver.observe(dockEl);
    requestAnimationFrame(syncDockHeight);
  }

  const liveStrip = els.liveStripHost ? new LiveStripController(els.liveStripHost, store, {
    onToast: toast,
    getDelegations: () => {
      // Combine v2 universal delegations (all harnesses) with legacy v1 Pi delegations
      const graph = store.delegationGraph;
      let v2Live = 0;
      let v2Done = 0;
      let v2Waiting = 0;
      if (graph && Array.isArray(graph.delegations) && store.activeConvId) {
        for (const d of graph.delegations) {
          if (d.parentConversationId !== store.activeConvId && d.rootConversationId !== store.activeConvId) continue;
          if (d.childConversationId === store.activeConvId) continue;
          if (d.status === 'running') v2Live++;
          else if (d.status === 'waiting_approval') { v2Live++; v2Waiting++; }
          else if (d.status === 'completed') v2Done++;
        }
      }
      let v1Info = null;
      if (v1Bridge && typeof v1Bridge.delegationSummary === 'function' && store.activeConvId) {
        const keys = ['v2:' + store.activeConvId];
        const v1k = store.conversation && store.conversation.meta && store.conversation.meta.v1Key;
        if (v1k) keys.push(v1k);
        const taskIds = [];
        for (const el of els.timelineList.querySelectorAll('.dg-card[data-dg-id]')) {
          if (el.dataset.dgId) taskIds.push(el.dataset.dgId);
        }
        v1Info = v1Bridge.delegationSummary(keys, taskIds);
      }
      const totalLive = v2Live + Number((v1Info && v1Info.live) || 0);
      const totalDone = v2Done + Number((v1Info && v1Info.done) || 0);
      if (totalLive <= 0) return v1Info;
      return { live: totalLive, done: totalDone, waitingApproval: v2Waiting, hasV2: v2Live > 0 };
    },
    onJumpToDelegation: () => {
      const graph = store.delegationGraph;
      if (graph && Array.isArray(graph.delegations) && graph.delegations.length) {
        openDelegationGraph();
        return;
      }
      const cards = [...els.timelineList.querySelectorAll('.dg-card')].filter(c => c.querySelector('.dg-state[data-tone="live"]'));
      const target = cards[cards.length - 1] || els.timelineList.querySelector('.dg-card');
      if (target) target.scrollIntoView({ block: 'center', behavior: 'smooth' });
    },
  }) : null;

  function inspectImagePreview({ src, label = 'Image' } = {}) {
    if (!src) return;
    if (v1Bridge && typeof v1Bridge.openImageLightbox === 'function') {
      v1Bridge.openImageLightbox(src, label);
      return;
    }
    openModal(`
      <div class="modal-hdr">
        <h2>${esc(label)}</h2>
        <button type="button" class="icon-btn" data-close-modal>✕</button>
      </div>
      <div class="modal-img-wrap"><img class="modal-img" src="${esc(src)}" alt="${esc(label)}" /></div>
    `);
  }

  function inspectPartModal(part, { allowInline = false } = {}) {
    if (!part) return;
    const metaBits = [];
    if (part.kind === 'project-memory') {
      const chars = Number(part.charCount || (part.text ? part.text.length : 0));
      const tok = Number(part.estTokens || Math.ceil(chars / 4));
      if (tok > 0) metaBits.push(`~${tok >= 1000 ? (tok / 1000).toFixed(tok >= 10000 ? 0 : 1) + 'K' : tok} tokens`);
      if (chars > 0) metaBits.push(`${chars.toLocaleString()} chars`);
      if (Array.isArray(part.sources) && part.sources.length) {
        metaBits.push(`${part.sources.length} source${part.sources.length === 1 ? '' : 's'}`);
      }
      if (part.omitted && part.omitted.evidenceQuotesTotal > 0) {
        metaBits.push(`${part.omitted.evidenceQuotesIncluded}/${part.omitted.evidenceQuotesTotal} intent quotes included`);
      } else if (part.truncated) {
        metaBits.push('trimmed cleanly to fit budget');
      }
    }
    const metaHtml = metaBits.length
      ? `<div class="modal-sub" style="font-size:12px;color:var(--text-faint);margin:-4px 0 10px">${esc(metaBits.join(' · '))}</div>`
      : '';
    openModal(`
      <div class="modal-hdr">
        <h2>${esc(part.label || 'Attached context')}</h2>
        <div class="modal-hdr-acts">
          ${allowInline && part.kind === 'pasted' ? `<button type="button" class="ghost-btn" data-modal-inline-part>Move into box</button>` : ''}
          <button type="button" class="ghost-btn" data-modal-copy-part>Copy</button>
          <button type="button" class="icon-btn" data-close-modal>✕</button>
        </div>
      </div>
      ${metaHtml}
      <div class="modal-pre">${esc(part.text || (part._deferredText ? '(Loading full text from server…)' : ''))}</div>
    `);
    const copyBtn = els.modalCard.querySelector('[data-modal-copy-part]');
    if (copyBtn) {
      copyBtn.addEventListener('click', () => {
        navigator.clipboard?.writeText(String(part.text || '')).catch(() => {});
        copyBtn.textContent = 'Copied';
        setTimeout(() => { if (copyBtn.isConnected) copyBtn.textContent = 'Copy'; }, 1200);
      });
    }
    const inlineBtn = els.modalCard.querySelector('[data-modal-inline-part]');
    if (inlineBtn) {
      inlineBtn.addEventListener('click', () => {
        closeModal();
        mainComposer.inlinePart(part.id);
      });
    }
  }

  const traceStudio = els.traceStudio
    ? new TraceStudioController(els.traceStudio, {
        onToast: toast,
        onModeChange: (isOpen, mode) => {
          if (els.traceBtn) els.traceBtn.classList.toggle('active', Boolean(isOpen));
          if (els.appShell) els.appShell.classList.toggle('has-trace-split', Boolean(isOpen && mode === 'split'));
          if (isOpen && mode === 'split' && els.rightPanel && !els.rightPanel.hidden) {
            closeRightPanel();
          }
        },
      })
    : null;

  function openTraceStudio({ initialTab = 'section', callIdx = null, mode = null } = {}) {
    if (!store.activeConvId || !traceStudio) {
      toast('Open a conversation first to inspect its trace.');
      return;
    }
    const tabMap = { window: 'section', system: 'section', active: 'diff', section: 'section', wire: 'wire', diff: 'diff' };
    const mappedTab = tabMap[initialTab] || 'section';
    traceStudio.open({
      convId: store.activeConvId,
      title: (store.conversation && store.conversation.title) || 'Conversation',
      initialTab: mappedTab,
      callIdx,
      mode,
    });
  }

  function inspectContextModal(initialTab = 'window') {
    openTraceStudio({ initialTab });
  }

  function inspectHandoffModal(node) {
    const r = node && node.handoffReceipt;
    if (!r) return;
    const metaBits = [];
    if (r.carriedTurns) metaBits.push(`${r.carriedTurns} turn${r.carriedTurns === 1 ? '' : 's'} carried`);
    if (r.carriedToolSteps) metaBits.push(`${r.carriedToolSteps} tool step${r.carriedToolSteps === 1 ? '' : 's'} summarized`);
    if (r.carriedChars) metaBits.push(`~${Math.ceil(r.carriedChars / 4).toLocaleString()} tokens`);
    if (Array.isArray(r.omissions) && r.omissions.length) metaBits.push(`Omitted: ${r.omissions.join(', ')}`);
    const bodyText = r.preview || (r.nativeFork
      ? `Forked natively from session ${r.forkedFromSessionId || '(native session)'}.`
      : 'No handoff preview captured for this turn.');
    openModal(`
      <div class="modal-hdr">
        <h2>${esc(r.summary || 'Conversation handoff')}</h2>
        <div class="modal-hdr-acts">
          ${r.preview ? `<button type="button" class="ghost-btn" data-modal-copy-handoff>Copy</button>` : ''}
          <button type="button" class="icon-btn" data-close-modal>✕</button>
        </div>
      </div>
      ${metaBits.length ? `<div class="ci-note">${esc(metaBits.join(' · '))}</div>` : ''}
      <div class="modal-pre">${esc(bodyText)}</div>
    `);
    const copyBtn = els.modalCard.querySelector('[data-modal-copy-handoff]');
    if (copyBtn) {
      copyBtn.addEventListener('click', () => {
        navigator.clipboard?.writeText(String(bodyText || '')).catch(() => {});
        copyBtn.textContent = 'Copied';
        setTimeout(() => { if (copyBtn.isConnected) copyBtn.textContent = 'Copy'; }, 1200);
      });
    }
  }

  const getSnippetTrigger = v1Bridge && typeof v1Bridge.snippetTrigger === 'function'
    ? () => v1Bridge.snippetTrigger()
    : null;
  const onOpenSnippetForm = v1Bridge && typeof v1Bridge.openSnippetForm === 'function'
    ? (seed, onSaved) => v1Bridge.openSnippetForm(seed, onSaved)
    : null;

  const mainComposer = new ComposerController(els.mainComposerHost, store, {
    hasLiveStrip: Boolean(liveStrip),
    onToast: toast,
    wireSpeech: v1Bridge && v1Bridge.wireSpeech ? v1Bridge.wireSpeech : null,
    getSnippetTrigger,
    onOpenSnippetForm,
    onOpenContext: v1Bridge && v1Bridge.openContext
      ? () => v1Bridge.openContext({ key: 'v2:' + (store.activeConvId || 'draft') })
      : null,
    onInspectContext: tab => inspectContextModal(tab),
    onOpenLiveTerminal: v1Bridge && v1Bridge.liveTerminal ? () => openEmbeddedLiveTerminal() : null,
    onOpenTree: () => {
      if (!els.rightPanel.hidden && rightTab === 'tree') closeRightPanel();
      else openRightPanel('tree');
    },
    onOpenFiles: () => {
      if (!els.rightPanel.hidden && rightTab === 'files') closeRightPanel();
      else openRightPanel('files');
    },
    onOpenDiff: () => {
      if (!els.rightPanel.hidden && rightTab === 'diff') closeRightPanel();
      else openRightPanel('diff');
    },
    onInspectPart: part => inspectPartModal(part, { allowInline: true }),
    onInspectImage: img => inspectImagePreview(img),
    onFocusChange: focused => {
      if (v1Bridge && typeof v1Bridge.onComposerFocus === 'function') {
        v1Bridge.onComposerFocus(focused);
      }
    },
    onSubmitted: (_res, id) => {
      if (id && pendingGroupId && v1Bridge && typeof v1Bridge.joinGroup === 'function') {
        try { v1Bridge.joinGroup('v2:' + id, pendingGroupId); } catch {}
        pendingGroupId = '';
      }
      activeSetupBanner = null;
      renderSetupBanner();
      if (typeof onConvChanged === 'function' && id) onConvChanged(id);
      requestAnimationFrame(() => {
        els.timelineScroll.scrollTop = els.timelineScroll.scrollHeight;
      });
    },
  });

  const workspacePanel = new WorkspacePanel(els.rpBody, store, {
    onAttachPart: part => mainComposer.addPart(part),
    onOpenModal: openModal,
    onCloseModal: closeModal,
    onToast: toast,
    onInspectImage: img => inspectImagePreview(img),
    onModalComposerChange: comp => { activeModalComposer = comp || null; },
    getSnippetTrigger,
    onOpenSnippetForm,
  });

  bindTimelineEvents(els.timelineList, els.queueArea);

  async function clipProjectMemoryForCwd(cwd, projectId = '') {
    if (!cwd && !projectId) { mainComposer.setProjectMemory(null); return; }
    try {
      const qs = new URLSearchParams();
      if (cwd) qs.set('cwd', cwd);
      if (projectId) qs.set('projectId', projectId);
      const res = await api(`/api/v2/projects/memory?${qs.toString()}`);
      mainComposer.setProjectMemory(res.memory || null);
    } catch {
      mainComposer.setProjectMemory(null);
    }
  }

  function renderSidebar() {
    if (!els.sidebar) return;
    if (els.clearProjectFilter) els.clearProjectFilter.hidden = !store.selectedProjectId;
    if (els.projectsList) {
      els.projectsList.innerHTML = store.projects.slice(0, 18).map(p => `
        <button type="button" class="proj-chip ${store.selectedProjectId === p.id ? 'active' : ''}"
                data-proj-id="${esc(p.id)}" data-proj-path="${esc(p.path)}"
                title="${esc(p.path)}${p.hasMemory ? ' · has project memory' : ''}">
          ${p.hasMemory ? '<span class="proj-mem-dot" aria-hidden="true"></span>' : ''}
          <span>${esc(p.name)}</span>
        </button>
      `).join('');
    }

    const list = searchResults ? searchResults.conversations : store.conversations;
    if (els.convListTitle) {
      els.convListTitle.textContent = searchResults
        ? 'Search results'
        : store.selectedProjectId
          ? `Chats · ${store.selectedProjectId}`
          : 'Conversations';
    }
    if (els.convCount) els.convCount.textContent = String(list.length);

    if (els.conversationsList) {
      els.conversationsList.innerHTML = list.map(c => `
        <button type="button" class="sb-item ${store.activeConvId === c.id ? 'active' : ''}${c.isDelegated ? ' is-delegated' : ''}" data-open-conv="${esc(c.id)}">
          <div class="sb-item-row">
            <span class="sb-item-title">${c.isDelegated ? '↳ ' : ''}${esc(c.title)}</span>
            ${c.pendingApprovals || c.waitingDelegationApprovals ? `<span class="sb-badge-apr">${(c.pendingApprovals || 0) + (c.waitingDelegationApprovals || 0)} OK</span>` : (c.activeRuns || c.activeDelegations) ? '<span class="sb-badge-run" title="Running"></span>' : c.delegationCount ? `<span class="sb-badge-graph" title="${c.delegationCount} delegated subagents">⑂ ${c.delegationCount}</span>` : ''}
          </div>
          <div class="sb-item-meta">
            ${c.projectId ? `<span>${esc(c.projectId)}</span>` : ''}
            ${c.snippet ? `<span>${esc(c.snippet)}</span>` : ''}
          </div>
        </button>
      `).join('') || `<div style="font-size:12.5px;color:var(--text-faint);padding:6px">No conversations yet.</div>`;
    }

    const imp = searchResults ? searchResults.imported : store.imported;
    if (els.importedCount) els.importedCount.textContent = String(imp.length);
    if (els.importedList) {
      els.importedList.innerHTML = imp.slice(0, 80).map(item => `
        <button type="button" class="sb-item" data-open-imported="${esc(item.sourceKey)}">
          <div class="sb-item-row">
            <span class="sb-item-title">${esc(item.title)}</span>
            <span class="agent-pill">${esc(item.harness)}</span>
          </div>
          <div class="sb-item-meta">
            ${item.projectId ? `<span>${esc(item.projectId)}</span>` : ''}
          </div>
        </button>
      `).join('') || `<div style="font-size:12px;color:var(--text-faint);padding:4px">No past sessions indexed yet.</div>`;
    }
  }

  function renderSetupBanner() {
    if (!els.setupBanner) return;
    if (!activeSetupBanner || store.activeConvId) {
      els.setupBanner.hidden = true;
      els.setupBanner.innerHTML = '';
      return;
    }
    const label = activeSetupBanner.project || activeSetupBanner.name || 'Project';
    els.setupBanner.hidden = false;
    els.setupBanner.innerHTML = `
      <span>Set up project <strong>${esc(label)}</strong>${activeSetupBanner.cwd ? ' · ' + esc(String(activeSetupBanner.cwd).replace(/^\/home\/[^/]+/, '~')) : ''}</span>
      <div style="display:flex;gap:8px;align-items:center">
        <button type="button" class="text-btn" data-undo-project-setup>Undo setup</button>
        <button type="button" class="icon-btn" data-dismiss-setup-banner title="Dismiss">✕</button>
      </div>
    `;
    const undoBtn = els.setupBanner.querySelector('[data-undo-project-setup]');
    if (undoBtn) {
      undoBtn.onclick = async () => {
        if (v1Bridge && typeof v1Bridge.undoProjectSetup === 'function') {
          await v1Bridge.undoProjectSetup(activeSetupBanner);
        }
        activeSetupBanner = null;
        renderSetupBanner();
      };
    }
    const disBtn = els.setupBanner.querySelector('[data-dismiss-setup-banner]');
    if (disBtn) {
      disBtn.onclick = () => {
        activeSetupBanner = null;
        renderSetupBanner();
      };
    }
  }

  function renderHeader() {
    const conv = store.conversation;
    const readOnly = Boolean(conv) && store.canAct === false;
    els.convTitleInput.value = conv ? conv.title : (embedded ? 'new conversation' : 'New conversation');
    els.convTitleInput.disabled = !conv || readOnly;
    if (els.shareBtn && !conv) els.shareBtn.hidden = true;
    if (els.moreMenu) {
      for (const act of ['pick-folder', 'v1-move-project', 'compact-conv', 'live-terminal', 'delete-conv']) {
        const item = els.moreMenu.querySelector(`[data-action="${act}"]`);
        if (item) item.hidden = readOnly;
      }
    }
    const cwd = (conv && conv.cwd) || store.draftCwd || '';
    const shortCwd = cwd ? cwd.replace(/^\/home\/[^/]+/, '~') : '';
    const projLabel = (conv && conv.projectId) || store.selectedProjectId || (cwd ? cwd.split('/').filter(Boolean).pop() : '');
    if (els.folderBadge) {
      // In embedded mode, match Classic #floatHead: active conversations show only
      // the calm title + `± changes` (sidebar already names the project), while blank
      // drafts keep the clickable `+ folder` badge.
      els.folderBadge.hidden = embedded && Boolean(conv);
      els.folderBadge.textContent = embedded ? (projLabel || (conv ? 'loose' : '+ folder')) : (shortCwd || (conv ? 'loose' : '+ folder'));
      els.folderBadge.title = shortCwd
        ? `Folder: ${cwd} (click to change)`
        : 'Choose workspace folder or project';
    }
    if (els.changesBtn) {
      let hasToolCalls = false;
      if (conv) {
        for (const n of store.nodes.values()) {
          if (n && Array.isArray(n.blocks) && n.blocks.some(b => b && b.kind === 'tool')) {
            hasToolCalls = true;
            break;
          }
        }
      }
      els.changesBtn.hidden = !hasToolCalls;
    }
    if (els.traceBtn) {
      els.traceBtn.hidden = !conv;
      els.traceBtn.classList.toggle('active', Boolean(traceStudio && traceStudio.isOpen()));
    }
    if (els.draftTitle) {
      const proj = (conv && conv.projectId) || store.selectedProjectId || '';
      els.draftTitle.textContent = proj ? `new conversation · ${proj}` : 'new conversation';
    }
    if (els.draftFolderBtn) {
      els.draftFolderBtn.textContent = shortCwd ? `▦ ${shortCwd} ▾` : '▦ Choose folder or project…';
    }
    if (els.draftSub) {
      els.draftSub.textContent = shortCwd
        ? 'Pick one model below, or check several to compare side by side. Everything stays changeable until you send.'
        : 'Pick a folder above (or leave loose), choose one model below, or check several to compare side by side.';
    }
    renderSetupBanner();
    renderDelegationBanner();
    if (els.graphBtn) {
      const g = store.delegationGraph;
      const count = g && Array.isArray(g.delegations) ? g.delegations.length : 0;
      els.graphBtn.hidden = count === 0;
      if (count > 0) {
        const s = g.summary || {};
        const label = s.waitingApproval
          ? `⑂ ${count} · ⚠ ${s.waitingApproval} OK`
          : s.running
            ? `⑂ ${count} · ● ${s.running}`
            : `⑂ ${count}`;
        els.graphBtn.textContent = label;
        els.graphBtn.dataset.tone = s.waitingApproval ? 'warn' : (s.running ? 'live' : 'idle');
        els.graphBtn.title = `Cross-harness delegation graph (${count} ${count === 1 ? 'subagent' : 'subagents'})`;
      }
    }
  }

  let focusDelegationId = null;

  function openDelegationGraph(delId = null) {
    focusDelegationId = delId || null;
    if (els.rpBody) els.rpBody._treeMode = 'graph';
    openRightPanel('tree');
  }

  function renderDelegationBanner() {
    if (!els.delegationBanner) return;
    const del = store.delegation;
    const graph = store.delegationGraph;
    if (!del || !graph) {
      els.delegationBanner.hidden = true;
      els.delegationBanner.innerHTML = '';
      return;
    }
    const st = delegationStatusMeta(del.status);
    const live = del.status === 'running' || del.status === 'waiting_approval';
    const canAct = store.canAct !== false;
    const crumbs = Array.isArray(graph.breadcrumbs) ? graph.breadcrumbs : [];
    const crumbsHtml = crumbs.map((c, idx) => {
      const isLast = idx === crumbs.length - 1;
      const sep = idx > 0 ? '<span class="v2-db-sep" aria-hidden="true">›</span>' : '';
      if (isLast) {
        return `${sep}<span class="v2-db-cur">${esc(c.title)}</span>`;
      }
      const next = crumbs[idx + 1];
      const scrollAttr = next && next.parentNodeId ? ` data-db-scroll="entry:${esc(next.parentNodeId)}"` : '';
      return `${sep}<button type="button" class="v2-db-crumb" data-db-open-conv="${esc(c.conversationId)}"${scrollAttr} title="Jump back to ${esc(c.title)}">${esc(c.title)}${c.agentId ? ' (' + esc(harnessShortLabel(c.agentId)) + ')' : ''}</button>`;
    }).join('');
    const routeTxt = del.parentAgentId
      ? `${harnessShortLabel(del.parentAgentId)} → ${harnessShortLabel(del.agentId)}`
      : harnessShortLabel(del.agentId);
    const modelPart = del.modelLabel && del.modelLabel !== del.agentId ? ` · ${del.modelLabel}` : '';
    const rolePart = del.role ? ` · ${del.role}` : '';
    const accessPart = del.accessMode ? ` · ${del.accessMode}` : '';

    els.delegationBanner.hidden = false;
    els.delegationBanner.innerHTML = `
      <div class="v2-db-left">
        <div class="v2-db-crumbs">
          <span class="v2-db-glyph" aria-hidden="true">↰</span>
          ${crumbsHtml}
        </div>
        <div class="v2-db-meta">
          <span class="dg-state" data-tone="${esc(st.tone)}">${st.glyph} ${esc(st.word)}</span>
          <span>${esc(routeTxt + modelPart + rolePart + accessPart)}</span>
          ${del.review && del.review !== 'unreviewed' ? `<span class="dg-graph-review" data-review="${esc(del.review)}">${esc(del.review)}</span>` : ''}
          ${del.paused ? '<span class="dg-graph-tag">paused</span>' : ''}
        </div>
      </div>
      <div class="v2-db-acts">
        <button type="button" class="v2-sub-open-btn" data-db-open-graph="${esc(del.id)}">⑂ Graph (${(graph.delegations || []).length})</button>
        ${canAct && live ? `<button type="button" class="v2-sub-open-btn is-danger" data-db-control="cancel" data-deleg-id="${esc(del.id)}">Stop subtree</button>` : ''}
        ${canAct && !del.cancelRequested ? `<button type="button" class="v2-sub-open-btn" data-db-control="${del.paused ? 'resume' : 'pause'}" data-deleg-id="${esc(del.id)}">${del.paused ? 'Resume' : 'Pause'}</button>` : ''}
        ${canAct && !live && del.status !== 'cancelled' && del.review !== 'accepted' ? `<button type="button" class="v2-sub-open-btn" data-db-review="accepted" data-deleg-id="${esc(del.id)}">Accept</button>` : ''}
        ${canAct && !live && del.status !== 'cancelled' && del.review !== 'rejected' ? `<button type="button" class="v2-sub-open-btn" data-db-review="rejected" data-deleg-id="${esc(del.id)}">Reject</button>` : ''}
      </div>
    `;
  }

  function renderConnStatus() {
    if (!els.connStatus) return;
    if (embedded) {
      els.connStatus.hidden = store.wsState === 'live';
    }
    els.connStatus.className = (embedded ? 'conn-pill conn-pill-compact ' : 'conn-pill ') + store.wsState;
    els.connStatus.innerHTML = `<span class="dot"></span>${
      store.wsState === 'live' ? (embedded ? 'Live' : 'Live sync connected')
        : store.wsState === 'connecting' ? 'Connecting…'
          : 'Offline…'
    }`;
  }

  function renderRightPanel() {
    if (els.rightPanel.hidden) return;
    for (const t of els.rightPanel.querySelectorAll('.rp-tab')) {
      t.classList.toggle('active', t.dataset.tab === rightTab);
    }
    if (rightTab === 'files') workspacePanel.renderFiles();
    else if (rightTab === 'diff') workspacePanel.renderDiff();
    else if (rightTab === 'tree') {
      renderTreePanel(els.rpBody, store, {
        onToast: toast,
        onForkNode: (node, btn) => forkConversationAt(node.id, btn),
        onOpenConversation: targetId => handle.openConversation(targetId),
        focusDelegationId,
      });
    }
  }

  function toggleTreePanel() {
    if (!els.rightPanel.hidden && rightTab === 'tree') closeRightPanel();
    else openRightPanel('tree');
  }

  async function forkConversationAt(nodeId = null, btn = null) {
    if (!store.activeConvId) {
      toast('Start or open a conversation first.');
      return null;
    }
    if (btn && btn.disabled) return null;
    const sourceId = store.activeConvId;
    const prevText = btn ? btn.textContent : '';
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'forking…';
    }
    try {
      const res = await api(`/api/v2/conversations/${encodeURIComponent(sourceId)}/fork`, {
        method: 'POST',
        body: nodeId ? { nodeId } : {},
      });
      if (!res || !res.conversation || !res.conversation.id) {
        throw new Error((res && res.error) || 'Could not fork conversation.');
      }
      const newId = res.conversation.id;
      if (v1Bridge && typeof v1Bridge.onForkCreated === 'function') {
        try { v1Bridge.onForkCreated('v2:' + sourceId, 'v2:' + newId, res.conversation); } catch {}
      }
      if (!embedded) {
        await store.refreshConversations().catch(() => {});
      }
      await handle.openConversation(newId);
      toast('Forked into a separate conversation — original stays untouched.');
      mainComposer.focus();
      return res.conversation;
    } catch (err) {
      toast((err && err.message) || 'Could not fork conversation.');
      return null;
    } finally {
      if (btn && btn.isConnected) {
        btn.disabled = false;
        btn.textContent = prevText || 'fork';
      }
    }
  }

  function openRightPanel(tab) {
    if (traceStudio && traceStudio.isOpen() && traceStudio.getDockMode() === 'split') {
      traceStudio.close();
    }
    rightTab = tab;
    els.rightPanel.hidden = false;
    if (els.toggleTreeBtn) els.toggleTreeBtn.classList.toggle('active', tab === 'tree');
    if (els.toggleFilesBtn) els.toggleFilesBtn.classList.toggle('active', tab === 'files' || tab === 'diff');
    renderRightPanel();
  }

  function closeRightPanel() {
    els.rightPanel.hidden = true;
    if (els.toggleTreeBtn) els.toggleTreeBtn.classList.remove('active');
    if (els.toggleFilesBtn) els.toggleFilesBtn.classList.remove('active');
  }

  function highlightTimelineQuery(query) {
    for (const m of els.timelineList.querySelectorAll('mark.v2-search-hit')) {
      const parent = m.parentNode;
      if (parent) {
        parent.replaceChild(document.createTextNode(m.textContent || ''), m);
        parent.normalize();
      }
    }
    const q = String(query || '').trim();
    if (!q || q.length < 2) return [];
    const words = q.replace(/"/g, '').split(/\s+/).filter(w => w.length >= 2 && !w.includes(':'));
    if (!words.length) return [];
    const escRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(${words.map(escRe).join('|')})`, 'gi');
    // Auto-expand folded user prompts if the search matches inside them.
    for (const folded of Array.from(els.timelineList.querySelectorAll('.turn-user.is-folded'))) {
      const nid = folded.dataset.nodeId;
      const node = nid && store.nodes.get(nid);
      if (node && node.text && re.test(node.text)) {
        re.lastIndex = 0;
        const btn = folded.querySelector('[data-toggle-user-fold]');
        if (btn) btn.click();
      }
      re.lastIndex = 0;
    }
    const marks = [];
    for (const root of els.timelineList.querySelectorAll('.turn-user-text, .md-body')) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      const textNodes = [];
      let n;
      while ((n = walker.nextNode())) {
        if (n.parentElement && n.parentElement.closest('mark, script, style')) continue;
        if (re.test(n.nodeValue || '')) textNodes.push(n);
        re.lastIndex = 0;
      }
      for (const tn of textNodes) {
        const val = tn.nodeValue || '';
        const frag = document.createDocumentFragment();
        let last = 0;
        let m;
        re.lastIndex = 0;
        while ((m = re.exec(val)) !== null) {
          if (m.index > last) frag.appendChild(document.createTextNode(val.slice(last, m.index)));
          const mk = document.createElement('mark');
          mk.className = 'v2-search-hit search-hit';
          mk.textContent = m[0];
          frag.appendChild(mk);
          marks.push(mk);
          last = m.index + m[0].length;
        }
        if (last < val.length) frag.appendChild(document.createTextNode(val.slice(last)));
        if (tn.parentNode) tn.parentNode.replaceChild(frag, tn);
      }
    }
    return marks;
  }

  function applyPendingNavigation() {
    const marks = activeHighlightQuery ? highlightTimelineQuery(activeHighlightQuery) : [];
    const target = pendingScrollTarget;
    pendingScrollTarget = null;
    if (target && typeof target === 'string') {
      if (target.startsWith('entry:')) {
        const eid = target.slice(6);
        const nodeEl = els.timelineList.querySelector(`[data-node-id="${CSS.escape(eid)}"]`);
        if (nodeEl) {
          nodeEl.scrollIntoView({ block: 'center' });
          return true;
        }
      }
      if (target.startsWith('hit:')) {
        const idx = Math.max(0, Number(target.slice(4)) || 0);
        if (marks.length) {
          activeHitIdx = Math.min(idx, marks.length - 1);
          marks.forEach((m, i) => m.classList.toggle('current', i === activeHitIdx));
          marks[activeHitIdx].scrollIntoView({ block: 'center' });
          return true;
        }
      }
    }
    if (marks.length) {
      activeHitIdx = Math.min(activeHitIdx, marks.length - 1);
      marks.forEach((m, i) => m.classList.toggle('current', i === activeHitIdx));
      marks[activeHitIdx].scrollIntoView({ block: 'center' });
      return true;
    }
    return false;
  }

  function stepSearchHit(delta = 1) {
    const marks = [...els.timelineList.querySelectorAll('mark.v2-search-hit')];
    if (!marks.length) return false;
    activeHitIdx = (activeHitIdx + delta + marks.length) % marks.length;
    marks.forEach((m, i) => m.classList.toggle('current', i === activeHitIdx));
    marks[activeHitIdx].scrollIntoView({ block: 'center' });
    return true;
  }

  function renderAll(reason) {
    if (destroyed) return;
    if (reason === 'ws') {
      renderConnStatus();
      return;
    }
    if (reason === 'conversations' || reason === 'imported') {
      renderSidebar();
      return;
    }
    if (reason === 'conversation_loading') {
      els.timelineScroll.classList.add('is-loading');
      return;
    }
    if (reason === 'conversation_load_error') {
      els.timelineScroll.classList.remove('is-loading');
      return;
    }
    if (reason === 'agents' || reason === 'bootstrap') {
      renderConnStatus();
      renderSidebar();
      renderHeader();
      mainComposer.sync();
      if (liveStrip) liveStrip.sync();
      return;
    }

    els.timelineScroll.classList.remove('is-loading');
    renderConnStatus();
    renderSidebar();
    renderHeader();

    const sc = els.timelineScroll;
    const nearBottom = sc.scrollHeight - sc.scrollTop - sc.clientHeight < 90;

    renderTimeline({
      store,
      listEl: els.timelineList,
      queueEl: els.queueArea,
      welcomeEl: els.emptyWelcome,
      expandAll: Boolean(pendingScrollTarget || activeHighlightQuery),
      onToast: toast,
      onNodeRendered: (el, cwd, nodes) => {
        if (v1Bridge && typeof v1Bridge.onNodeRendered === 'function') {
          v1Bridge.onNodeRendered(el, cwd, nodes, store.activeConvId);
        }
      },
      onBatchRendered: (listEl, cwd, wraps) => {
        if (v1Bridge && typeof v1Bridge.onBatchRendered === 'function') {
          v1Bridge.onBatchRendered(listEl, cwd, wraps, store.activeConvId);
        }
      },
      onReadAloud: (btn, node) => {
        if (v1Bridge && typeof v1Bridge.readAloud === 'function') {
          v1Bridge.readAloud(btn, node, store.activeConvId);
        }
      },
      onMakeNotebook: async (btn, node) => {
        if (!store.activeConvId || !node || btn.disabled) return;
        const prev = btn.textContent;
        btn.disabled = true;
        btn.textContent = 'notebook…';
        try {
          const out = await api('/api/doc/notebook-from-answer', {
            method: 'POST',
            body: { key: 'v2:' + store.activeConvId, entryId: node.id },
          });
          if (out && out.error) throw new Error(out.error);
          const name = String(out.path || '').split(/[\\/]/).pop() || 'notebook.md';
          toast(`📓 ${name} (${out.model || 'created'})`);
          if (v1Bridge && typeof v1Bridge.openLiveFile === 'function' && out.path) {
            v1Bridge.openLiveFile(out.path, { project: out.project, root: out.root });
          }
        } catch (err) {
          toast(err && err.message ? err.message : 'Could not create notebook.');
        } finally {
          if (btn.isConnected) {
            btn.disabled = false;
            btn.textContent = prev;
          }
        }
      },
      onOpenSubagent: async ({ agentId = 'agy', sessionId, title = 'Subagent' } = {}) => {
        if (!sessionId) return;
        const conv = store.conversation;
        const res = await api('/api/v2/open-subagent', {
          method: 'POST',
          body: {
            agentId,
            sessionId,
            title,
            cwd: (conv && conv.cwd) || store.draftCwd || '',
            projectId: (conv && conv.projectId) || store.selectedProjectId || '',
          },
        });
        if (res && res.conversation && res.conversation.id) {
          await handle.openConversation(res.conversation.id);
        }
      },
      onResumeNode: async node => {
        if (!store.activeConvId || !node) return;
        const convId = store.activeConvId;
        if (node.status === 'failed' && node.parentId) {
          await api(`/api/v2/conversations/${encodeURIComponent(convId)}/ask-again`, {
            method: 'POST',
            body: { nodeId: node.id },
          });
          return;
        }
        const fallbackTarget = store.selectedTargets[0] || null;
        const target = node.agentId
          ? {
              agentId: node.agentId,
              accountId: node.accountId || 'default',
              modelId: node.modelId || null,
              modelLabel: node.modelLabel || node.modelId || node.agentId,
              effort: node.effort || 'normal',
            }
          : fallbackTarget;
        const prompt = (v1Bridge && typeof v1Bridge.resumePrompt === 'function' && v1Bridge.resumePrompt())
          || 'Sorry, you were interrupted — please continue where you left off.';
        await api(`/api/v2/conversations/${encodeURIComponent(convId)}/send`, {
          method: 'POST',
          body: {
            idempotencyKey: 'resume_' + node.id + '_' + Date.now().toString(36),
            text: prompt,
            targets: target ? [target] : [],
            accessMode: (node.meta && node.meta.accessMode) || store.accessMode || 'full',
            modeKey: (store.conversation && store.conversation.modeKey) || store.selectedModeKey || '',
          },
        });
        requestAnimationFrame(() => {
          els.timelineScroll.scrollTop = els.timelineScroll.scrollHeight;
        });
      },
      onInspectPart: part => inspectPartModal(part),
      onInspectImage: img => inspectImagePreview(img),
      onInspectContext: tab => inspectContextModal(tab),
      onInspectHandoff: node => inspectHandoffModal(node),
      onEditTurn: node => {
        mainComposer.setBranchMode(node.parentId || '', 'Editing earlier message (original stays saved in Tree)', node.text, node.parts || []);
      },
      onBranchFrom: node => {
        mainComposer.setBranchMode(node.id, 'Branching from earlier turn', '');
      },
      onForkFrom: (node, btn) => {
        forkConversationAt(node && node.id ? node.id : null, btn);
      },
      onOpenConversation: targetId => {
        if (targetId) handle.openConversation(targetId);
      },
      onOpenDelegationGraph: delId => {
        openDelegationGraph(delId);
      },
      onIncludeAll: userNodeId => {
        const answers = store.getChildren(userNodeId).filter(n => n.kind === 'assistant' && n.text.trim());
        if (!answers.length) return;
        const bundle = answers.map(a => `### ${a.modelLabel || a.agentId}\n${a.text.trim()}`).join('\n\n---\n\n');
        mainComposer.addPart({
          id: `inc_${userNodeId}`,
          kind: 'include-all',
          label: `All ${answers.length} parallel answers`,
          text: bundle,
        });
        mainComposer.focus();
        toast(`Clipped all ${answers.length} answers into your next message.`);
      },
    });

    mainComposer.sync();
    if (liveStrip) liveStrip.sync({ force: reason === 'conversation_opened' || reason === 'timeline' || reason === 'delegations' });

    if (rightTab === 'tree' && !els.rightPanel.hidden) {
      renderTreePanel(els.rpBody, store, {
        onToast: toast,
        onForkNode: (node, btn) => forkConversationAt(node.id, btn),
        onOpenConversation: targetId => handle.openConversation(targetId),
        focusDelegationId,
      });
    }

    if (reason === 'conversation_opened' && (pendingScrollTarget || activeHighlightQuery)) {
      requestAnimationFrame(() => {
        if (!applyPendingNavigation()) sc.scrollTop = sc.scrollHeight;
      });
    } else if (nearBottom || reason === 'conversation_opened') {
      requestAnimationFrame(() => { sc.scrollTop = sc.scrollHeight; });
    }
  }

  store.subscribe(reason => {
    if (reason === 'head_changed' && v1Bridge && typeof v1Bridge.onHeadChange === 'function') {
      try { v1Bridge.onHeadChange(); } catch {}
    }
    if (reason === 'project_changed' && store.activeConvId && typeof onConvChanged === 'function') {
      try { onConvChanged(store.activeConvId, (store.conversation && store.conversation.meta && store.conversation.meta.v1Key) || null); } catch {}
    }
    renderAll(reason);
  });

  // Lightweight 1s tick while any turn is running so Live Strip elapsed times
  // (`⚙ bash · 6s`, `waiting for the model · 2m05s`) & `ask again` update smoothly.
  const waitTimer = setInterval(() => {
    if (destroyed) return;
    let hasRunning = false;
    let hasWaiting = false;
    for (const n of store.nodes.values()) {
      if (n.status === 'running') {
        hasRunning = true;
        if (!n.text && (!n.blocks || !n.blocks.length)) hasWaiting = true;
      }
    }
    if (liveStrip && hasRunning) liveStrip.sync();
    if (hasWaiting) renderAll('wait_tick');
  }, 1000);

  // ---- Interactions (standalone sidebar only; embedded mode uses Chattering's single main sidebar) ----
  let searchTimer = null;
  if (els.openSidebarBtn && els.sidebar) {
    els.openSidebarBtn.addEventListener('click', () => els.sidebar.classList.add('open'));
  }
  if (els.closeSidebarBtn && els.sidebar) {
    els.closeSidebarBtn.addEventListener('click', () => els.sidebar.classList.remove('open'));
  }

  if (els.newChatBtn) {
    els.newChatBtn.addEventListener('click', async () => {
      closeEmbeddedLiveTerminal();
      const proj = store.selectedProjectId ? store.projects.find(p => p.id === store.selectedProjectId) : null;
      store.startBlankDraft({ cwd: proj ? proj.path : '', projectId: proj ? proj.id : '' });
      mainComposer.clearBranchMode();
      await clipProjectMemoryForCwd(proj ? proj.path : '', proj ? proj.id : '');
      if (els.sidebar) els.sidebar.classList.remove('open');
      if (typeof onConvChanged === 'function') onConvChanged(null);
      mainComposer.focus();
    });
  }

  if (els.projectsList) {
    els.projectsList.addEventListener('click', async e => {
      const chip = e.target.closest('[data-proj-id]');
      if (!chip) return;
      const pid = chip.dataset.projId;
      const ppath = chip.dataset.projPath;
      store.selectedProjectId = store.selectedProjectId === pid ? null : pid;
      await store.loadConversations();
      if (store.selectedProjectId) {
        if (!store.activeConvId) {
          store.draftCwd = ppath;
          renderHeader();
          await clipProjectMemoryForCwd(ppath, pid);
        }
        workspacePanel.curDir = '';
        workspacePanel.openFile = null;
        if (!els.rightPanel.hidden && rightTab === 'files') workspacePanel.renderFiles();
      }
    });
  }

  if (els.clearProjectFilter) {
    els.clearProjectFilter.addEventListener('click', async () => {
      store.selectedProjectId = null;
      await store.loadConversations();
    });
  }

  if (els.conversationsList) {
    els.conversationsList.addEventListener('click', async e => {
      const btn = e.target.closest('[data-open-conv]');
      if (!btn) return;
      try {
        closeEmbeddedLiveTerminal();
        await store.openConversation(btn.dataset.openConv);
        mainComposer.clearBranchMode();
        mainComposer.setProjectMemory(null);
        workspacePanel.curDir = '';
        workspacePanel.openFile = null;
        if (!els.rightPanel.hidden) renderRightPanel();
        if (els.sidebar) els.sidebar.classList.remove('open');
        if (typeof onConvChanged === 'function') onConvChanged(btn.dataset.openConv);
      } catch (err) {
        toast(err.message);
      }
    });
  }

  if (els.importedList) {
    els.importedList.addEventListener('click', async e => {
      const btn = e.target.closest('[data-open-imported]');
      if (!btn) return;
      try {
        closeEmbeddedLiveTerminal();
        toast('Opening session in unified chat…');
        const res = await api('/api/v2/imported/open', { method: 'POST', body: { sourceKey: btn.dataset.openImported } });
        await store.loadConversations();
        await store.openConversation(res.conversation.id);
        if (els.sidebar) els.sidebar.classList.remove('open');
        if (typeof onConvChanged === 'function') onConvChanged(res.conversation.id);
      } catch (err) {
        toast(err.message);
      }
    });
  }

  if (els.rescanImportedBtn) {
    els.rescanImportedBtn.addEventListener('click', async () => {
      try {
        const res = await api('/api/v2/imported/scan', { method: 'POST', body: {} });
        store.imported = res.items || [];
        renderSidebar();
        toast(`Indexed ${res.scanned} past conversations.`);
      } catch (err) {
        toast(err.message);
      }
    });
  }

  if (els.searchInput) {
    els.searchInput.addEventListener('input', () => {
      searchQuery = els.searchInput.value.trim();
      clearTimeout(searchTimer);
      if (!searchQuery) {
        searchResults = null;
        renderSidebar();
        return;
      }
      searchTimer = setTimeout(async () => {
        try {
          searchResults = await api(`/api/v2/search?q=${encodeURIComponent(searchQuery)}`);
          renderSidebar();
        } catch {}
      }, 180);
    });
  }

  if (els.folderBadge) {
    els.folderBadge.addEventListener('click', () => openFolderPickerModal());
  }
  if (els.changesBtn) {
    els.changesBtn.addEventListener('click', () => {
      if (!store.activeConvId) return;
      const v1k = (store.conversation && store.conversation.meta && store.conversation.meta.v1Key) || ('v2:' + store.activeConvId);
      if (v1Bridge && typeof v1Bridge.openChanges === 'function') {
        v1Bridge.openChanges(v1k);
      } else {
        openRightPanel('diff');
      }
    });
  }
  if (els.graphBtn) {
    els.graphBtn.addEventListener('click', () => {
      if (!els.rightPanel.hidden && rightTab === 'tree' && els.rpBody && els.rpBody._treeMode === 'graph') {
        closeRightPanel();
      } else {
        openDelegationGraph();
      }
    });
  }
  if (els.delegationBanner) {
    els.delegationBanner.addEventListener('click', async e => {
      const openBtn = e.target.closest('[data-db-open-conv]');
      if (openBtn) {
        const targetId = openBtn.dataset.dbOpenConv;
        const scroll = openBtn.dataset.dbScroll || null;
        if (targetId) await handle.openConversation(targetId, { scroll });
        return;
      }
      const graphBtn = e.target.closest('[data-db-open-graph]');
      if (graphBtn) {
        openDelegationGraph(graphBtn.dataset.dbOpenGraph || null);
        return;
      }
      const ctrlBtn = e.target.closest('[data-db-control]');
      if (ctrlBtn) {
        const id = ctrlBtn.dataset.delegId;
        const action = ctrlBtn.dataset.dbControl;
        if (!id || !action) return;
        ctrlBtn.disabled = true;
        try {
          await api(`/api/v2/delegations/${encodeURIComponent(id)}/control`, { method: 'POST', body: { action } });
          await store.refreshDelegationGraph();
          toast(action === 'cancel' ? 'Delegation subtree stopped.' : action === 'pause' ? 'New descendants paused.' : 'Descendants resumed.');
        } catch (err) {
          toast((err && err.message) || 'Could not control delegation.');
        } finally {
          if (ctrlBtn.isConnected) ctrlBtn.disabled = false;
        }
        return;
      }
      const revBtn = e.target.closest('[data-db-review]');
      if (revBtn) {
        const id = revBtn.dataset.delegId;
        const review = revBtn.dataset.dbReview;
        if (!id || !review) return;
        revBtn.disabled = true;
        try {
          await api(`/api/v2/delegations/${encodeURIComponent(id)}/review`, { method: 'POST', body: { review } });
          await store.refreshDelegationGraph();
          toast(`Marked delegation ${review}.`);
        } catch (err) {
          toast((err && err.message) || 'Could not record review.');
        } finally {
          if (revBtn.isConnected) revBtn.disabled = false;
        }
      }
    });
  }
  if (els.draftFolderBtn) {
    els.draftFolderBtn.addEventListener('click', () => openFolderPickerModal());
  }

  els.convTitleInput.addEventListener('change', async () => {
    if (!store.activeConvId) return;
    const title = els.convTitleInput.value.trim();
    if (!title) return;
    try {
      await api(`/api/v2/conversations/${encodeURIComponent(store.activeConvId)}`, { method: 'PATCH', body: { title } });
    } catch (err) {
      toast(err.message);
    }
  });

  if (els.toggleTreeBtn) {
    els.toggleTreeBtn.addEventListener('click', () => {
      if (!els.rightPanel.hidden && rightTab === 'tree') closeRightPanel();
      else openRightPanel('tree');
    });
  }
  if (els.traceBtn) {
    els.traceBtn.addEventListener('click', () => {
      if (traceStudio && traceStudio.isOpen()) traceStudio.close();
      else openTraceStudio();
    });
  }
  if (els.toggleFilesBtn) {
    els.toggleFilesBtn.addEventListener('click', () => {
      if (!els.rightPanel.hidden && rightTab === 'files') closeRightPanel();
      else openRightPanel('files');
    });
  }
  els.closeRightPanelBtn.addEventListener('click', closeRightPanel);
  els.rightPanel.querySelector('.rp-tabs').addEventListener('click', e => {
    const tab = e.target.closest('[data-tab]');
    if (!tab) return;
    openRightPanel(tab.dataset.tab);
  });

  if (els.shareBtn) {
    els.shareBtn.addEventListener('click', () => {
      if (!store.activeConvId) return;
      if (v1Bridge && typeof v1Bridge.openShare === 'function') v1Bridge.openShare('v2:' + store.activeConvId);
    });
  }
  if (els.timelineScroll && v1Bridge && typeof v1Bridge.onV2Scroll === 'function') {
    v1Bridge.onV2Scroll(els.timelineScroll);
  }

  els.moreMenuBtn.addEventListener('click', e => {
    e.stopPropagation();
    const next = els.moreMenu.hidden;
    els.moreMenu.hidden = !next;
    els.moreMenuBtn.setAttribute('aria-expanded', String(next));
  });

  const onDocClick = e => {
    if (!els.moreMenu.hidden && !els.moreMenu.contains(e.target) && e.target !== els.moreMenuBtn) {
      els.moreMenu.hidden = true;
      els.moreMenuBtn.setAttribute('aria-expanded', 'false');
    }
  };
  document.addEventListener('click', onDocClick);

  els.moreMenu.addEventListener('click', async e => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    els.moreMenu.hidden = true;
    const action = btn.dataset.action;

    if (action === 'pick-folder') {
      await openFolderPickerModal();
    } else if (action === 'fork-conv') {
      await forkConversationAt(null);
    } else if (action === 'open-trace') {
      openTraceStudio();
    } else if (action === 'open-tree') {
      openRightPanel('tree');
    } else if (action === 'open-files') {
      openRightPanel('files');
    } else if (action === 'git-diff') {
      openRightPanel('diff');
    } else if (action === 'v1-made') {
      if (!store.activeConvId) return toast('Open a conversation first.');
      if (v1Bridge && typeof v1Bridge.openMade === 'function') v1Bridge.openMade('v2:' + store.activeConvId);
    } else if (action === 'v1-artifacts') {
      if (v1Bridge && typeof v1Bridge.openArtifacts === 'function') v1Bridge.openArtifacts(store.activeConvId ? 'v2:' + store.activeConvId : '');
    } else if (action === 'v1-share') {
      if (!store.activeConvId) return toast('Start or open a conversation first.');
      if (v1Bridge && typeof v1Bridge.openShare === 'function') v1Bridge.openShare('v2:' + store.activeConvId);
    } else if (action === 'v1-move-project') {
      if (!store.activeConvId) return toast('Start or open a conversation first.');
      if (v1Bridge && typeof v1Bridge.moveProject === 'function') {
        await v1Bridge.moveProject('v2:' + store.activeConvId, store.conversation);
        await store.openConversation(store.activeConvId);
      }
    } else if (action === 'v1-open-project') {
      const proj = (store.conversation && store.conversation.projectId) || store.selectedProjectId || '';
      if (!proj) return toast('This conversation is not in a project yet.');
      if (v1Bridge && typeof v1Bridge.openProject === 'function') v1Bridge.openProject(proj);
    } else if (action === 'compact-conv') {
      if (!store.activeConvId) return toast('Open a conversation first.');
      try {
        const target = (store.selectedTargets && store.selectedTargets[0]) || null;
        await api(`/api/v2/conversations/${encodeURIComponent(store.activeConvId)}/compact`, { method: 'POST', body: { target } });
        toast('Compacting conversation…');
      } catch (err) {
        toast(err.message);
      }
    } else if (action === 'refresh-agents') {
      toast('Refreshing models & quotas…');
      await store.refreshAgents(true);
      toast('Models updated.');
    } else if (action === 'export-md') {
      const md = store.getActivePath().map(n =>
        `## ${n.kind === 'user' ? 'You' : (n.modelLabel || n.agentId || 'AI')}\n\n${n.text || ''}`
      ).join('\n\n---\n\n');
      navigator.clipboard?.writeText(md).catch(() => {});
      toast('Copied conversation as Markdown.');
    } else if (action === 'live-terminal') {
      await openEmbeddedLiveTerminal();
    } else if (action === 'classic-view') {
      if (typeof onBackToClassic === 'function') onBackToClassic(store.conversation);
    } else if (action === 'raw-terminal') {
      if (!store.activeConvId) return toast('Open a conversation first.');
      const t = (store.selectedTargets && store.selectedTargets[0]) || { agentId: 'agy', accountId: 'default' };
      try {
        const res = await api(`/api/v2/conversations/${encodeURIComponent(store.activeConvId)}/raw-terminal`, {
          method: 'POST',
          body: { agentId: t.agentId, accountId: t.accountId || 'default' },
        });
        openModal(`
          <div class="modal-hdr">
            <h2>Fallback: raw terminal command</h2>
            <button type="button" class="icon-btn" data-close-modal>✕</button>
          </div>
          <p style="margin:0;font-size:13.5px;color:var(--text-muted)">
            Need a vendor-specific slash command or interactive terminal prompt? Run this command in your terminal to open the exact underlying session:
          </p>
          <div class="modal-pre">${esc(res.command)}</div>
          <div style="display:flex;justify-content:flex-end;gap:8px">
            <button type="button" class="btn-primary" id="copyRawCmd">Copy command</button>
          </div>
        `, m => {
          m.querySelector('#copyRawCmd').onclick = () => {
            navigator.clipboard?.writeText(res.command).catch(() => {});
            toast('Copied terminal command.');
          };
        });
      } catch (err) {
        toast(err.message);
      }
    } else if (action === 'delete-conv') {
      if (!store.activeConvId) return;
      await api(`/api/v2/conversations/${encodeURIComponent(store.activeConvId)}`, { method: 'DELETE' });
      toast('Conversation deleted.');
    }
  });

  const onKeyDown = e => {
    if (destroyed) return;
    if (e.key === 'Escape' && !els.modalBackdrop.hidden) {
      closeModal();
      return;
    }
    if (!embedded && e.altKey && !e.ctrlKey && !e.metaKey && e.code === 'Semicolon') {
      e.preventDefault();
      e.stopPropagation();
      if (e.shiftKey) mainComposer.saveSelectionAsSnippet();
      else mainComposer.openSnippetPicker();
      return;
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b') {
      e.preventDefault();
      if (!els.rightPanel.hidden && rightTab === 'files') closeRightPanel();
      else openRightPanel('files');
    }
    const activeEl = document.activeElement;
    const isTyping = activeEl && (activeEl.tagName === 'TEXTAREA' || activeEl.tagName === 'INPUT' || activeEl.tagName === 'SELECT' || activeEl.isContentEditable);
    if (e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey && e.key === 'X' && !isTyping) {
      if (store.activeConvId && traceStudio) {
        e.preventDefault();
        if (traceStudio.isOpen()) traceStudio.close();
        else openTraceStudio();
        return;
      }
    }
    if (!embedded && e.shiftKey && e.key === 'T' && !isTyping) {
      e.preventDefault();
      toggleTreePanel();
    }
  };
  document.addEventListener('keydown', onKeyDown);

  const handle = {
    store,
    mainComposer,
    liveStrip,
    syncLiveStrip: () => { if (liveStrip) liveStrip.sync({ force: true }); },
    acceptImage(img) {
      const target = activeModalComposer || mainComposer;
      if (!target || typeof target.addImageData !== 'function') return false;
      return target.addImageData(img);
    },
    handleBack() {
      if (els.modalBackdrop && !els.modalBackdrop.hidden) {
        if (activeModalComposer && typeof activeModalComposer.closeTransient === 'function' && activeModalComposer.closeTransient()) {
          return true;
        }
        closeModal();
        return true;
      }
      if (els.moreMenu && !els.moreMenu.hidden) {
        els.moreMenu.hidden = true;
        if (els.moreMenuBtn) els.moreMenuBtn.setAttribute('aria-expanded', 'false');
        return true;
      }
      if (mainComposer && typeof mainComposer.closeTransient === 'function' && mainComposer.closeTransient()) {
        return true;
      }
      if (liveStrip && liveStrip.open) {
        liveStrip.open = false;
        liveStrip.frozenNodeId = null;
        liveStrip.sync({ force: true });
        return true;
      }
      if (traceStudio && traceStudio.isOpen()) {
        traceStudio.close();
        return true;
      }
      if (els.rightPanel && !els.rightPanel.hidden) {
        closeRightPanel();
        return true;
      }
      if (els.sidebar && els.sidebar.classList.contains('open')) {
        els.sidebar.classList.remove('open');
        return true;
      }
      return false;
    },
    openRightPanel,
    openTraceStudio,
    traceStudio,
    toggleTreePanel,
    forkConversationAt,
    openFolderPickerModal,
    stepSearchHit,
    workspacePanel,
    setNavigationTarget({ scroll = null, query = '' } = {}) {
      pendingScrollTarget = scroll || null;
      activeHighlightQuery = String(query || '').trim();
      activeHitIdx = 0;
      if (store.activeConvId) {
        applyPendingNavigation();
      }
    },
    async openConversation(id, { scroll = null, query = '' } = {}) {
      await closeEmbeddedLiveTerminal();
      pendingScrollTarget = scroll || null;
      activeHighlightQuery = String(query || '').trim();
      activeHitIdx = 0;
      const snap = await store.openConversation(id);
      if (!snap || destroyed || store.activeConvId !== id) return snap;
      mainComposer.clearBranchMode();
      mainComposer.setProjectMemory(null);
      if (typeof onConvChanged === 'function') onConvChanged(id, (snap.conversation && snap.conversation.meta && snap.conversation.meta.v1Key) || null);
      if (v1Bridge && typeof v1Bridge.syncPeople === 'function') v1Bridge.syncPeople();
      if (traceStudio && traceStudio.isOpen()) {
        traceStudio.open({ convId: id, title: (snap.conversation && snap.conversation.title) || 'Conversation' });
      }
      return snap;
    },
    async openV1Key(key, { scroll = null, query = '' } = {}) {
      await closeEmbeddedLiveTerminal();
      pendingScrollTarget = scroll || null;
      activeHighlightQuery = String(query || '').trim();
      activeHitIdx = 0;
      const snap = await store.openV1Key(key);
      if (!snap || !snap.conversation || destroyed || store.activeConvId !== snap.conversation.id) return snap;
      mainComposer.clearBranchMode();
      mainComposer.setProjectMemory(null);
      if (typeof onConvChanged === 'function') {
        onConvChanged(snap.conversation.id, key);
      }
      if (v1Bridge && typeof v1Bridge.syncPeople === 'function') v1Bridge.syncPeople();
      if (traceStudio && traceStudio.isOpen()) {
        traceStudio.open({ convId: snap.conversation.id, title: snap.conversation.title || 'Conversation' });
      }
      return snap;
    },
    async startDraft({ cwd = '', projectId = '', text = '', parts = [], images = [], group = '', createdSetup: setupInfo = null } = {}) {
      await closeEmbeddedLiveTerminal();
      if (traceStudio && traceStudio.isOpen()) traceStudio.close();
      pendingScrollTarget = null;
      activeHighlightQuery = '';
      pendingGroupId = group || '';
      activeSetupBanner = setupInfo || null;
      store.startBlankDraft({ cwd, projectId });
      mainComposer.clearBranchMode();
      mainComposer.clearAttachments();
      if (typeof onConvChanged === 'function') onConvChanged(null, null);
      if (v1Bridge && typeof v1Bridge.syncPeople === 'function') v1Bridge.syncPeople();
      await clipProjectMemoryForCwd(cwd, projectId);
      if (Array.isArray(parts)) {
        for (const p of parts) mainComposer.addPart(p);
      }
      if (Array.isArray(images)) {
        for (const img of images) mainComposer.addImageData(img);
      }
      mainComposer.setText(text || '');
      renderHeader();
      if (!isCoarsePointer()) mainComposer.focus();
    },
    destroy() {
      destroyed = true;
      clearInterval(waitTimer);
      clearTimeout(searchTimer);
      if (dockObserver) { try { dockObserver.disconnect(); } catch {} dockObserver = null; }
      if (traceStudio) traceStudio.dispose();
      closeModal();
      closeEmbeddedLiveTerminal();
      document.removeEventListener('click', onDocClick);
      document.removeEventListener('keydown', onKeyDown);
      mainComposer.dispose();
      store.destroy();
      if (v1Bridge && typeof v1Bridge.renderMarkdown === 'function') {
        setMarkdownRenderer(null);
      }
      if (embedded && scopeEl && scopeEl.parentNode) {
        scopeEl.remove();
      }
      if (typeof window !== 'undefined' && window.__chatteringV2 === handle) {
        window.__chatteringV2 = null;
      }
    },
  };

  window.__chatteringV2 = handle;

  // Start bootstrap metadata & the requested conversation IN PARALLEL so opening
  // a conversation from Home / File / Sidebar never waits behind `/api/v2/agents` discovery.
  const bootPromise = store.bootstrap({ cwd: draftCwd, projectId: draftProjectId });
  const initialOpenPromise = (async () => {
    if (destroyed) return;
    if (v1Key) {
      await handle.openV1Key(v1Key, { scroll: scrollTarget, query: highlightQuery }).catch(err => toast(err.message));
    } else if (convId) {
      await handle.openConversation(convId, { scroll: scrollTarget, query: highlightQuery }).catch(err => toast(err.message));
    } else if (draftCwd || draftProjectId || draftText || (draftParts && draftParts.length) || (draftImages && draftImages.length) || draftGroup || createdSetup) {
      await handle.startDraft({
        cwd: draftCwd,
        projectId: draftProjectId,
        text: draftText,
        parts: draftParts,
        images: draftImages,
        group: draftGroup,
        createdSetup,
      });
    } else {
      await bootPromise;
      if (!destroyed && !isCoarsePointer()) mainComposer.focus();
    }
  })();
  handle.ready = Promise.all([bootPromise, initialOpenPromise]);

  return handle;
}

// Standalone auto-mount (when loaded via `v2/ui/index.html`)
if (typeof document !== 'undefined' && document.getElementById('appShell')) {
  mountV2Chat(document.body, { embedded: false, wsPath: '/ws' });
}
