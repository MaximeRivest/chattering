// Chattering v2 App Bootstrap — supports BOTH:
//   1. Embedded inside v1's full app shell (`mountV2Chat(containerEl, opts)`)
//      keeping Voice/Frog/Reading/Ink/Artifacts/Settings/Accounts intact!
//   2. Standalone mode (`v2/ui/index.html` via `./chattering-v2`)

import { Store, api } from './state.js';
import { esc, setMarkdownRenderer } from './markdown.js';
import { ComposerController } from './composer.js';
import { LiveStripController } from './live-strip.js';
import { renderTimeline, bindTimelineEvents, StepDotsRail } from './timeline.js';
import { renderTreePanel, harnessShortLabel, delegationStatusMeta } from './tree-drawer.js';
import { renderGoalBanner, renderGoalPanel, openGoalSetupModal, goalStatusMeta } from './goal-panel.js';
import {
  renderComputeGraphBanner,
  openComputeGraphModal,
  ComputeGraphStudioController,
  cgStatusMeta,
} from './compute-graph-studio.js';
import { WorkspacePanel } from './workspace-panel.js';
import { TraceStudioController } from './trace-view.js';

const THEMES = ['light', 'dark', 'eink'];
const WORKSPACE_RESOLVE_TTL_MS = 60 * 1000;
const _resolvedWorkspaceCache = new Map(); // cwd -> { at, info }
const _resolvedWorkspaceInflight = new Map(); // cwd -> Promise<info|null>
const WATCH_STATE_TTL_MS = 30 * 1000;
const _watchStateCache = new Map(); // convId -> { at, watching, notifyOnReply, notifyOnArtifact, watcherCount }

function buildEmbeddedHtml() {
  return `
    <div class="v2-chat-root v2-embedded">
      <div class="app-shell" data-v2="appShell">
        <main class="main-col" data-v2="mainCol">
          <div class="v2-read-progress" data-v2="readProgress" aria-hidden="true"><div class="v2-read-progress-fill" data-v2="readProgressFill"></div></div>
          <div class="v2-top-reveal-zone" data-v2="topRevealZone" title="Tap to show header"></div>
          <header class="conv-header v2-quiet-head" data-v2="convHeader">
            <div class="hdr-left">
              <button type="button" class="v2-portal-back-btn" data-v2="portalBackBtn" hidden title="Back to Project Portal">← Portal</button>
              <button type="button" class="folder-badge folder-picker-btn" data-v2="folderBadge" title="Choose workspace folder, area, or worktree"></button>
              <button type="button" class="v2-scope-pill" data-v2="scopePill" hidden title="Focus area &amp; git worktree (click to switch)"></button>
              <input type="text" class="conv-title-input" data-v2="convTitleInput" value="new conversation" aria-label="Conversation title" />
              <button type="button" class="v2-watch-btn" data-v2="watchBtn" hidden aria-pressed="false" title="Watch this conversation for new replies and artifacts">Watch</button>
              <button type="button" class="v2-share-btn" data-v2="shareBtn" hidden title="Who can see this" aria-label="Who can see this">◎</button>
              <span class="v2-conv-presence" data-v2="convPresence" hidden></span>
              <button type="button" class="v2-changes-btn" data-v2="changesBtn" hidden title="Review every change this conversation and its sub-agents made">± changes</button>
              <button type="button" class="v2-goal-btn" data-v2="goalBtn" hidden title="Active goal details"></button>
              <button type="button" class="v2-cg-btn" data-v2="cgBtn" hidden title="Open Compute Graph Studio"></button>
              <button type="button" class="v2-graph-btn" data-v2="graphBtn" hidden title="Explore cross-harness delegation graph"></button>
              <button type="button" class="v2-trace-btn" data-v2="traceBtn" hidden title="Inspect complete conversation trace &amp; exact provider wire payload (Shift+X)">◫ trace</button>
            </div>
            <div class="hdr-right">
              <span class="conn-pill conn-pill-compact" data-v2="connStatus" title="Live sync status" hidden><span class="dot"></span>Connecting…</span>
              <div class="menu-wrap">
                <button type="button" class="icon-btn" data-v2="moreMenuBtn" aria-label="More conversation actions" aria-haspopup="true" aria-expanded="false" title="Conversation options">⋯</button>
                <div class="popover-menu" data-v2="moreMenu" hidden>
                  <button type="button" data-action="open-goal">◎ Start a goal…</button>
                  <button type="button" data-action="open-cg-studio">❖ Compute Graph Studio</button>
                  <button type="button" data-action="open-cg">❖ New Compute Graph…</button>
                  <button type="button" data-action="pick-folder">Change folder / project…</button>
                  <button type="button" data-action="toggle-watch">Watch conversation</button>
                  <button type="button" data-action="fork-conv">⤔ Fork into my own branch</button>
                  <button type="button" data-action="open-trace">Trace &amp; wire inspector (Shift+X)</button>
                  <button type="button" data-action="toggle-step-display">Tool steps: Step Ribbon</button>
                  <button type="button" data-action="open-tree">Conversation tree (Shift+T)</button>
                  <button type="button" data-action="open-files">Workspace files (Ctrl+B)</button>
                  <button type="button" data-action="git-diff">Inspect git changes</button>
                  <button type="button" data-action="v1-made" data-v1-only>What this conversation made</button>
                  <button type="button" data-action="v1-artifacts" data-v1-only>Artifacts</button>
                  <button type="button" data-action="v1-share" data-v1-only>Share / Who can see this…</button>
                  <button type="button" data-action="v1-move-project" data-v1-only>Move to another project…</button>
                  <button type="button" data-action="v1-open-project" data-v1-only>Project overview &amp; invite…</button>
                  <button type="button" data-action="v1-retitle" data-v1-only>↻ AI retitle</button>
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
          <div class="v2-goal-banner" data-v2="goalBanner" hidden></div>
          <div class="v2-cg-banner" data-v2="cgBanner" hidden></div>
          <div class="v2-deleg-banner" data-v2="delegationBanner" hidden></div>
          <div class="v2-live-term-dock" data-v2="liveTermDock" hidden></div>

          <div class="timeline-stage" data-v2="timelineStage">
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
            <nav class="v2-step-rail" data-v2="stepRail" hidden aria-label="Conversation steps"></nav>
          </div>

          <div class="composer-dock" data-v2="composerDock">
            <div class="v2-live-strip-host" data-v2="liveStripHost"></div>
            <div data-v2="mainComposerHost"></div>
          </div>

          <div class="v2-thumb-capsule-wrap" data-v2="thumbCapsuleWrap" hidden>
            <div class="v2-thumb-capsule" data-v2="thumbCapsule">
              <button type="button" class="v2-cap-mic" data-v2="capMic" hidden title="Start dictation" aria-label="Start dictation">
                <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8" y="3" width="8" height="12" rx="4"></rect><path d="M5 11v1a7 7 0 0 0 14 0v-1M12 19v3M8 22h8"></path></svg>
              </button>
              <button type="button" class="v2-cap-reply" data-v2="capReply">
                <span class="v2-cap-draft-dot" data-v2="capDraftDot" hidden></span>
                <span data-v2="capReplyText">Reply…</span>
              </button>
              <button type="button" class="v2-cap-meta" data-v2="capMeta" hidden title="Model and context"></button>
            </div>
          </div>
        </main>

        <aside class="right-panel" data-v2="rightPanel" hidden aria-label="Workspace and tree panel">
          <div class="rp-tabs">
            <button type="button" class="rp-tab active" data-tab="files">Files</button>
            <button type="button" class="rp-tab" data-tab="diff">Git diff</button>
            <button type="button" class="rp-tab" data-tab="tree">Tree</button>
            <button type="button" class="rp-tab" data-tab="goal" hidden>Goal</button>
            <button type="button" class="icon-btn rp-close" data-v2="closeRightPanelBtn" aria-label="Close side panel">✕</button>
          </div>
          <div class="rp-body" data-v2="rpBody"></div>
        </aside>

        <section class="ts-studio" data-v2="traceStudio" hidden aria-label="Conversation trace and wire inspector"></section>
        <section class="cg-studio" data-v2="cgStudio" hidden aria-label="Compute Graph Studio"></section>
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
  draftArea = '',
  draftText = '',
  draftParts = [],
  draftImages = [],
  draftGroup = '',
  restoreDraft = false,
  createdSetup = null,
  scrollTarget = null,
  highlightQuery = '',
  prevReadAt = 0,
  wasUnread = false,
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
    portalBackBtn: q('portalBackBtn'),
    convTitleInput: q('convTitleInput'),
    watchBtn: q('watchBtn'),
    shareBtn: q('shareBtn'),
    convPresence: q('convPresence'),
    folderBadge: q('folderBadge'),
    scopePill: q('scopePill'),
    changesBtn: q('changesBtn'),
    goalBtn: q('goalBtn'),
    cgBtn: q('cgBtn'),
    graphBtn: q('graphBtn'),
    traceBtn: q('traceBtn'),
    artifactsBtn: q('artifactsBtn'),
    toggleTreeBtn: q('toggleTreeBtn'),
    toggleFilesBtn: q('toggleFilesBtn'),
    moreMenuBtn: q('moreMenuBtn'),
    moreMenu: q('moreMenu'),
    setupBanner: q('setupBanner'),
    goalBanner: q('goalBanner'),
    cgBanner: q('cgBanner'),
    delegationBanner: q('delegationBanner'),
    liveTermDock: q('liveTermDock'),
    timelineStage: q('timelineStage'),
    timelineScroll: q('timelineScroll'),
    timelineInner: q('timelineInner'),
    stepRail: q('stepRail'),
    emptyWelcome: q('emptyWelcome'),
    draftTitle: q('draftTitle'),
    draftFolderBtn: q('draftFolderBtn'),
    draftSub: q('draftSub'),
    timelineList: q('timelineList'),
    queueArea: q('queueArea'),
    composerDock: q('composerDock'),
    liveStripHost: q('liveStripHost'),
    mainComposerHost: q('mainComposerHost'),
    readProgress: q('readProgress'),
    readProgressFill: q('readProgressFill'),
    topRevealZone: q('topRevealZone'),
    thumbCapsuleWrap: q('thumbCapsuleWrap'),
    thumbCapsule: q('thumbCapsule'),
    capMic: q('capMic'),
    capReply: q('capReply'),
    capDraftDot: q('capDraftDot'),
    capReplyText: q('capReplyText'),
    capMeta: q('capMeta'),
    rightPanel: q('rightPanel'),
    rpBody: q('rpBody'),
    closeRightPanelBtn: q('closeRightPanelBtn'),
    traceStudio: q('traceStudio'),
    cgStudio: q('cgStudio'),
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
  let pendingPrevReadAt = Number(prevReadAt) || 0;
  let pendingWasUnread = Boolean(wasUnread || scrollTarget === 'reply');
  let activeHitIdx = 0;
  let resolvedWorkspace = null;
  let resolvedWorkspaceCwd = '';
  let destroyed = false;
  const isCoarsePointer = () => typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(pointer: coarse)').matches;
  const foldWideTouchMq = (typeof window !== 'undefined' && typeof window.matchMedia === 'function')
    ? window.matchMedia('(min-width: 701px) and (pointer: coarse)')
    : null;
  const isFoldWideTouch = () => Boolean(foldWideTouchMq && foldWideTouchMq.matches);
  const isBinaryTheme = () => typeof document !== 'undefined'
    && (document.documentElement.dataset.themeMode === 'binary' || document.documentElement.dataset.theme === 'eink');

  const AUTO_TUCK_KEY = 'chattering.composerAutoTuck';
  function getAutoTuckEnabled() {
    try {
      const v = localStorage.getItem(AUTO_TUCK_KEY);
      if (v === '1') return true;
      if (v === '0') return false;
    } catch {}
    return isFoldWideTouch();
  }
  function setAutoTuckEnabled(on) {
    try { localStorage.setItem(AUTO_TUCK_KEY, on ? '1' : '0'); } catch {}
    syncHeadFloatingMode();
    if (!on && composerTucked) setComposerTucked(false, { reason: 'pref' });
    try { window.dispatchEvent(new CustomEvent('chattering:composer-autotuck', { detail: { enabled: Boolean(on) } })); } catch {}
  }

  let composerTucked = false;
  let headerHidden = false;
  let headScrollAccum = 0;
  let lastComposerMeta = null;

  function syncHeadFloatingMode() {
    const canFloat = Boolean(embedded && !isBinaryTheme() && (getAutoTuckEnabled() || isFoldWideTouch()));
    if (scopeEl) scopeEl.classList.toggle('is-head-floating', canFloat);
    if (!canFloat && headerHidden) setHeaderHidden(false);
  }
  function getTimelineTopInset() {
    if (scopeEl && scopeEl.classList.contains('is-head-floating') && !headerHidden) {
      const hdr = scopeEl.querySelector('.conv-header');
      const h = hdr ? Math.ceil(hdr.getBoundingClientRect().height || 0) : 40;
      return Math.max(40, h) + 14;
    }
    return 16;
  }
  function setHeaderHidden(hidden) {
    const next = Boolean(hidden && scopeEl && scopeEl.classList.contains('is-head-floating'));
    if (headerHidden === next) return;
    headerHidden = next;
    if (scopeEl) scopeEl.classList.toggle('is-head-hidden', next);
    if (embedded && typeof document !== 'undefined' && document.body) {
      document.body.classList.toggle('v2-head-hidden', next);
    }
  }
  function syncReadingProgress() {
    if (!els.timelineScroll) return;
    const sc = els.timelineScroll;
    if (scopeEl) scopeEl.classList.toggle('is-head-scrolled', sc.scrollTop > 10);
    if (!els.readProgressFill) return;
    const maxS = Math.max(1, sc.scrollHeight - sc.clientHeight);
    const pct = Math.min(100, Math.max(0, (sc.scrollTop / maxS) * 100));
    els.readProgressFill.style.width = `${pct.toFixed(1)}%`;
  }
  function canAutoTuckComposer() {
    if (!store.activeConvId || store.canAct === false) return false;
    if (!mainComposer || !mainComposer.el) return false;
    const ta = mainComposer.el.input;
    if (ta && document.activeElement === ta) return false;
    if (lastComposerMeta && lastComposerMeta.micRecording) return false;
    if (mainComposer.openPop || mainComposer.mentionOpen || mainComposer.snippetOpen) return false;
    if (mainComposer.el.toolsDetails && mainComposer.el.toolsDetails.open) return false;
    return true;
  }
  function syncThumbCapsule(meta = lastComposerMeta) {
    if (!els.thumbCapsuleWrap) return;
    const m = meta || {};
    const show = Boolean(composerTucked && store.activeConvId && !m.readOnly);
    els.thumbCapsuleWrap.hidden = !show;
    if (els.capMic) {
      els.capMic.hidden = !m.micVisible;
      els.capMic.classList.toggle('is-rec', Boolean(m.micRecording));
    }
    if (els.capDraftDot) els.capDraftDot.hidden = !m.hasDraft;
    if (els.capReply) els.capReply.classList.toggle('has-draft', Boolean(m.hasDraft));
    if (els.capReplyText) els.capReplyText.textContent = m.hasDraft && m.draftLabel ? m.draftLabel : 'Reply…';
    if (els.capMeta) {
      const bit = m.ctxShort || m.modelLabel || '';
      els.capMeta.hidden = !bit;
      if (bit) {
        els.capMeta.textContent = `◇ ${bit}`;
        els.capMeta.classList.toggle('is-warn', Boolean(m.ctxWarn));
        els.capMeta.title = m.ctxTitle || (m.modelLabel ? `Model: ${m.modelLabel}` : 'Open composer');
      }
    }
  }
  let syncDockHeightFn = null;
  function setComposerTucked(tucked, { manual = false } = {}) {
    let next = Boolean(tucked);
    if (next) {
      if (!store.activeConvId || store.canAct === false) next = false;
      else if (!manual && !canAutoTuckComposer()) next = false;
    }
    if (composerTucked === next) {
      syncThumbCapsule();
      return;
    }
    composerTucked = next;
    if (els.composerDock) els.composerDock.classList.toggle('is-composer-tucked', next);
    if (scopeEl) scopeEl.classList.toggle('is-composer-tucked', next);
    if (next && mainComposer && typeof mainComposer.closeTransient === 'function') {
      mainComposer.closeTransient();
    }
    syncThumbCapsule();
    if (typeof syncDockHeightFn === 'function') requestAnimationFrame(syncDockHeightFn);
  }
  const onAutoTuckEvent = () => {
    syncHeadFloatingMode();
    if (!getAutoTuckEnabled() && composerTucked) setComposerTucked(false);
    if (mainComposer) mainComposer.sync();
  };
  if (typeof window !== 'undefined') window.addEventListener('chattering:composer-autotuck', onAutoTuckEvent);
  if (foldWideTouchMq && typeof foldWideTouchMq.addEventListener === 'function') {
    foldWideTouchMq.addEventListener('change', onAutoTuckEvent);
  }
  syncHeadFloatingMode();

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

  async function refreshResolvedWorkspace(cwd, { force = false } = {}) {
    const clean = String(cwd || '').trim();
    if (!clean) { resolvedWorkspace = null; resolvedWorkspaceCwd = ''; return null; }
    if (!force && resolvedWorkspace && resolvedWorkspaceCwd === clean) return resolvedWorkspace;
    if (!force) {
      const hit = _resolvedWorkspaceCache.get(clean);
      if (hit && (Date.now() - hit.at) < WORKSPACE_RESOLVE_TTL_MS) {
        resolvedWorkspace = hit.info;
        resolvedWorkspaceCwd = clean;
        return hit.info;
      }
    }
    let req = !force ? _resolvedWorkspaceInflight.get(clean) : null;
    if (!req) {
      req = api(`/api/v2/projects/resolve?cwd=${encodeURIComponent(clean)}`)
        .then(info => {
          _resolvedWorkspaceCache.set(clean, { at: Date.now(), info });
          if (_resolvedWorkspaceCache.size > 64) _resolvedWorkspaceCache.delete(_resolvedWorkspaceCache.keys().next().value);
          return info;
        })
        .catch(() => null)
        .finally(() => {
          if (_resolvedWorkspaceInflight.get(clean) === req) _resolvedWorkspaceInflight.delete(clean);
        });
      _resolvedWorkspaceInflight.set(clean, req);
    }
    const info = await req;
    if (!destroyed && info) {
      const changed = resolvedWorkspaceCwd !== clean || resolvedWorkspace !== info;
      resolvedWorkspace = info;
      resolvedWorkspaceCwd = clean;
      if (changed) renderHeader();
    }
    return info;
  }

  async function applyWorkspaceChoice(cwd, projectId = '', area = undefined) {
    const cleanCwd = String(cwd || '').trim();
    let resolved = null;
    if (cleanCwd) {
      resolved = await refreshResolvedWorkspace(cleanCwd, { force: true });
    } else {
      resolvedWorkspace = null;
      resolvedWorkspaceCwd = '';
    }
    const cleanProj = String(
      (resolved && resolved.project)
      || projectId
      || (cleanCwd ? cleanCwd.split('/').filter(Boolean).pop() : '')
      || ''
    );
    const cleanArea = area !== undefined
      ? String(area || '').trim()
      : String((resolved && resolved.area) || '');
    if (store.activeConvId) {
      try {
        const res = await api(`/api/v2/conversations/${encodeURIComponent(store.activeConvId)}`, {
          method: 'PATCH',
          body: { cwd: cleanCwd, projectId: cleanProj, focusArea: cleanArea },
        });
        if (res && res.conversation) store.conversation = res.conversation;
        renderHeader();
        const areaNote = cleanArea ? ` · area ${cleanArea}` : '';
        toast(cleanCwd ? `Workspace set to ${cleanProj || cleanCwd}${areaNote}` : 'Set to loose conversation');
      } catch (e) {
        toast(e.message || 'Could not change workspace folder.');
      }
    } else {
      store.draftCwd = cleanCwd;
      store.draftProjectId = cleanProj;
      store.draftArea = cleanArea;
      store.selectedProjectId = cleanProj || null;
      renderHeader();
      await clipProjectMemoryForCwd(cleanCwd, cleanProj, cleanArea);
    }
  }

  async function openFolderPickerModal() {
    if (!store.projects.length && typeof store.loadProjects === 'function') {
      await store.loadProjects().catch(() => {});
    }
    const curCwd = (store.conversation && store.conversation.cwd) || store.draftCwd || '';
    const curArea = (store.conversation && store.conversation.meta && store.conversation.meta.focusArea) || store.draftArea || '';
    const curResolved = curCwd ? await refreshResolvedWorkspace(curCwd, { force: true }) : null;
    const areas = (curResolved && Array.isArray(curResolved.areas)) ? curResolved.areas : [];
    const worktrees = (curResolved && Array.isArray(curResolved.worktrees)) ? curResolved.worktrees : [];
    const mainRoot = (curResolved && (curResolved.mainRoot || curResolved.repoRoot)) || '';
    const baseDir = (curResolved && curResolved.worktreeBaseDir) || '';
    const curProj = (curResolved && curResolved.project) || (store.conversation && store.conversation.projectId) || store.draftProjectId || '';

    openModal(`
      <div class="modal-hdr">
        <h2>Workspace, area &amp; worktree</h2>
        <button type="button" class="icon-btn" data-close-modal>✕</button>
      </div>
      ${areas.length ? `
        <div class="v2-fp-hdr">Focus area${curProj ? ` (${esc(curProj)})` : ''} — shapes memory &amp; search without moving cwd</div>
        <div class="v2-fp-chips" data-fp-areas>
          <button type="button" class="v2-fp-chip ${!curArea ? 'active' : ''}" data-fp-area="">All of ${esc(curProj || 'project')}</button>
          ${areas.map(a => `
            <button type="button" class="v2-fp-chip ${curArea === a.rel ? 'active' : ''}" data-fp-area="${esc(a.rel)}" title="${esc((a.paths || [a.rel]).join(', '))}">
              ${esc(a.title || a.rel)}
            </button>
          `).join('')}
        </div>
      ` : ''}
      ${mainRoot ? `
        <div class="v2-fp-hdr">Worktrees${worktrees.length ? ` (${worktrees.length})` : ''}</div>
        <div class="v2-fp-wt-list" data-fp-worktrees>
          ${worktrees.slice(0, 24).map(w => {
            const on = curCwd && (curCwd === w.path || curCwd.startsWith(w.path + '/'));
            const shortW = String(w.path || '').replace(/^\/home\/[^/]+/, '~');
            const badge = w.dirty ? '● dirty' : 'clean';
            return `
              <button type="button" class="v2-fp-row ${on ? 'active' : ''}" data-fp-wt-path="${esc(w.path)}">
                <span class="v2-fp-name">⎇ ${esc(w.branch || w.name || 'detached')}${w.isMain ? ' (main)' : ''}</span>
                <span class="v2-fp-path">${esc(shortW)} · ${badge}${w.conversations ? ` · ${w.conversations} chats` : ''}</span>
              </button>
            `;
          }).join('')}
        </div>
        <details class="v2-fp-new-wt">
          <summary>+ New git worktree…</summary>
          <form class="v2-fp-wt-form" data-fp-wt-form>
            <input type="text" name="branch" placeholder="Branch name (e.g. feat/quiver-fix)" required autocomplete="off" spellcheck="false" />
            <input type="text" name="baseDir" value="${esc(baseDir)}" placeholder="Base folder (e.g. /mnt/fast/bigspin)" autocomplete="off" spellcheck="false" />
            <label class="v2-fp-wt-check"><input type="checkbox" name="saveBaseDir" checked /> Remember base folder for this repo</label>
            <button type="submit" class="btn-primary">Create &amp; switch</button>
          </form>
        </details>
      ` : ''}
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
      const wtForm = card.querySelector('[data-fp-wt-form]');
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
              <span class="v2-fp-name">${esc(p.title || p.name || p.id)}${p.nestedRepo ? ' · repo' : ''}${p.hasMemory ? ' · ◈' : ''}</span>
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
              <button type="button" class="btn-primary v2-fp-use-btn" data-fp-pick-path="${esc(browseDir)}" data-fp-pick-id="">Use this folder</button>
            </div>
            <div class="v2-fp-subdirs">
              ${(data.dirs || []).map(d => `
                <div class="v2-fp-subrow">
                  <button type="button" class="v2-fp-cd-btn" data-fp-cd="${esc(d.path)}">▸ ${esc(d.name)}${d.isGit ? ' <span class="v2-fp-git">git</span>' : ''}</button>
                  <button type="button" class="text-btn" data-fp-pick-path="${esc(d.path)}" data-fp-pick-id="">Select</button>
                </div>
              `).join('') || '<div class="v2-fp-empty">No subfolders inside this directory.</div>'}
            </div>
          `;
        } catch (e) {
          browserEl.innerHTML = `<div class="v2-fp-empty">${esc(e.message || 'Cannot browse folders here.')}</div>`;
        }
      };

      if (wtForm) {
        wtForm.addEventListener('submit', async e => {
          e.preventDefault();
          const fd = new FormData(wtForm);
          const branch = String(fd.get('branch') || '').trim();
          const bDir = String(fd.get('baseDir') || '').trim();
          const saveBaseDir = !!fd.get('saveBaseDir');
          if (!branch) return;
          const submitBtn = wtForm.querySelector('button[type="submit"]');
          if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Creating…'; }
          try {
            const created = await api('/api/repo/worktrees/create', {
              method: 'POST',
              body: { repoRoot: mainRoot, branch, baseDir: bDir, saveBaseDir },
            });
            closeModal();
            await applyWorkspaceChoice(created.path, created.project || curProj, curArea);
            toast(`Created worktree ${branch} at ${created.path}`);
          } catch (err) {
            toast(err.message || 'Could not create worktree.');
            if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = 'Create & switch'; }
          }
        });
      }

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
          await applyWorkspaceChoice('', '', '');
          return;
        }
        const areaBtn = e.target.closest('[data-fp-area]');
        if (areaBtn) {
          const nextArea = areaBtn.dataset.fpArea || '';
          closeModal();
          await applyWorkspaceChoice(curCwd, curProj, nextArea);
          return;
        }
        const wtBtn = e.target.closest('[data-fp-wt-path]');
        if (wtBtn) {
          const nextWt = wtBtn.dataset.fpWtPath || '';
          closeModal();
          // Preserve active Focus Area when switching worktrees!
          await applyWorkspaceChoice(nextWt, curProj, curArea);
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

  // Per-conversation local read watermark (`lastReadNodeId`, monotonically advancing along
  // the active path) so switching back to a conversation lands cleanly at the end — or right
  // below the last message read / sent when an unread reply is taller than the viewport.
  const READ_MARKS_KEY = 'ch2_read_marks_v1';
  const READ_MARKS_MAX = 200;
  function readConvReadMarks() {
    try {
      const raw = localStorage.getItem(READ_MARKS_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      return (parsed && typeof parsed === 'object') ? parsed : {};
    } catch { return {}; }
  }
  function writeConvReadMarks(map) {
    try {
      const keys = Object.keys(map);
      if (keys.length > READ_MARKS_MAX) {
        const sorted = keys.sort((a, b) => (map[b]?.lastReadAt || 0) - (map[a]?.lastReadAt || 0)).slice(0, READ_MARKS_MAX);
        const trimmed = {};
        for (const k of sorted) trimmed[k] = map[k];
        localStorage.setItem(READ_MARKS_KEY, JSON.stringify(trimmed));
      } else {
        localStorage.setItem(READ_MARKS_KEY, JSON.stringify(map));
      }
    } catch {}
  }
  function getConvReadMark(id) {
    if (!id) return null;
    const m = readConvReadMarks()[id];
    return (m && typeof m === 'object') ? m : null;
  }
  function setConvReadMark(id, next) {
    if (!id || !next) return;
    const map = readConvReadMarks();
    map[id] = { ...(map[id] || {}), ...next, lastReadAt: Number(next.lastReadAt) || Date.now() };
    writeConvReadMarks(map);
  }

  const dockEl = els.composerDock || (els.mainComposerHost && els.mainComposerHost.closest('.composer-dock')) || els.mainComposerHost;

  // Explicit auto-follow state + conversation landing hold for `.timeline-scroll`:
  // - On conversation switch, lands immediately (no top flash) just below the last message
  //   read or sent (clamped to the bottom when it fits), and holds that landing across late
  //   layout shifts (StepChanges, images, artifacts, composer dock) until any user input.
  // - Once the user scrolls up even slightly (or unfolds a step/diff card), auto-follow
  //   disengages so streaming chunks never yank them back down.
  let stickToBottom = true;
  let lastScrollTop = 0;
  let programmaticScrollUntil = 0;
  let suppressAutoFollowUntil = 0;
  let followRaf = 0;
  let landingHoldCleanup = null;
  let landingApplyFn = null;
  let readMarkTimer = 0;

  const stopLandingHold = () => {
    if (landingHoldCleanup) {
      const fn = landingHoldCleanup;
      landingHoldCleanup = null;
      landingApplyFn = null;
      try { fn(); } catch {}
    } else {
      landingApplyFn = null;
    }
  };

  const startLandingHold = applyFn => {
    stopLandingHold();
    const sc = els.timelineScroll;
    if (!sc || typeof applyFn !== 'function') return;
    let applying = false;
    let expectedTop = sc.scrollTop;
    let lastH = sc.scrollHeight;
    let lastC = sc.clientHeight;
    let rafId = 0;
    let timerId = 0;
    let ro = null;
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const sig = ctrl ? ctrl.signal : undefined;

    const reapply = () => {
      if (destroyed || landingApplyFn !== reapply) return;
      applying = true;
      try {
        programmaticScrollUntil = performance.now() + 120;
        applyFn();
        expectedTop = sc.scrollTop;
        lastH = sc.scrollHeight;
        lastC = sc.clientHeight;
      } finally {
        applying = false;
      }
    };
    landingApplyFn = reapply;
    const cleanup = () => {
      if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
      if (timerId) { clearTimeout(timerId); timerId = 0; }
      if (ro) { try { ro.disconnect(); } catch {} ro = null; }
      if (ctrl) { try { ctrl.abort(); } catch {} }
    };
    landingHoldCleanup = cleanup;
    const cancel = () => {
      if (landingHoldCleanup === cleanup) stopLandingHold();
      else cleanup();
    };
    const movedExternally = () => {
      const dH = Math.abs(sc.scrollHeight - lastH);
      const dC = Math.abs(sc.clientHeight - lastC);
      const dT = Math.abs(sc.scrollTop - expectedTop);
      if (dH === 0 && dC === 0) return dT > 4;
      return dT > dH + dC + 12;
    };
    for (const ev of ['wheel', 'touchstart', 'pointerdown']) {
      sc.addEventListener(ev, cancel, { passive: true, signal: sig });
    }
    sc.addEventListener('scroll', () => {
      if (applying) return;
      if (movedExternally()) {
        cancel();
      }
    }, { passive: true, signal: sig });
    const onNavKey = e => {
      if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(e.key)) {
        const ae = document.activeElement;
        if (!ae || (ae.tagName !== 'TEXTAREA' && ae.tagName !== 'INPUT' && !ae.isContentEditable)) {
          cancel();
        }
      }
    };
    document.addEventListener('keydown', onNavKey, { signal: sig });

    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => {
        if (destroyed || landingApplyFn !== reapply) return cancel();
        if (movedExternally()) return cancel();
        if (sc.scrollHeight === lastH && sc.clientHeight === lastC) return;
        reapply();
      });
      ro.observe(sc);
      if (els.timelineInner) ro.observe(els.timelineInner);
    }
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      if (destroyed || landingApplyFn !== reapply) return;
      if (movedExternally()) {
        cancel();
        return;
      }
      if (sc.scrollHeight !== lastH || sc.clientHeight !== lastC || Math.abs(sc.scrollTop - expectedTop) > 1) {
        reapply();
      }
      scheduleReadProgressSave();
    });
    timerId = setTimeout(() => {
      timerId = 0;
      if (landingHoldCleanup === cleanup) {
        recordVisibleReadProgress();
        stopLandingHold();
      }
    }, 1800);
  };

  function recordVisibleReadProgress({ forceUserNodeId = null } = {}) {
    if (destroyed || !store.activeConvId) return;
    const convId = store.activeConvId;
    const path = store.getActivePath();
    if (!path.length) return;
    const idxById = new Map();
    for (let i = 0; i < path.length; i++) {
      if (path[i] && path[i].id) idxById.set(path[i].id, i);
    }
    const prev = getConvReadMark(convId);
    const prevIdx = (prev && prev.lastReadNodeId && idxById.has(prev.lastReadNodeId))
      ? idxById.get(prev.lastReadNodeId)
      : -1;

    if (forceUserNodeId && idxById.has(forceUserNodeId)) {
      const uIdx = idxById.get(forceUserNodeId);
      if (uIdx >= prevIdx) {
        setConvReadMark(convId, { lastReadNodeId: forceUserNodeId, atBottom: true, lastReadAt: Date.now() });
      }
      return;
    }

    const sc = els.timelineScroll;
    if (!sc || !els.timelineList || !els.timelineList.children.length) return;
    const gap = sc.scrollHeight - sc.scrollTop - sc.clientHeight;
    let bestIdx = -1;
    let atBottom = false;
    if (gap <= 24) {
      atBottom = true;
      for (let i = path.length - 1; i >= 0; i--) {
        const n = path[i];
        if (!n) continue;
        if (n.status === 'running') continue;
        bestIdx = i;
        break;
      }
    } else {
      const scRect = sc.getBoundingClientRect();
      const dockH = dockEl ? Math.ceil(dockEl.getBoundingClientRect().height || 0) : 0;
      const visBottom = scRect.bottom - Math.max(0, dockH - 20);
      for (const row of els.timelineList.children) {
        const r = row.getBoundingClientRect();
        if (r.height <= 0) continue;
        if (r.bottom <= visBottom + 16) {
          for (const el of row.querySelectorAll('[data-node-id]')) {
            const nid = el.dataset.nodeId;
            if (!nid || !idxById.has(nid)) continue;
            const n = store.nodes.get(nid);
            if (n && n.status === 'running') continue;
            const idx = idxById.get(nid);
            if (idx > bestIdx) bestIdx = idx;
          }
        }
      }
    }
    if (bestIdx >= 0 && bestIdx >= prevIdx) {
      setConvReadMark(convId, {
        lastReadNodeId: path[bestIdx].id,
        atBottom: atBottom || (bestIdx === path.length - 1),
        lastReadAt: Date.now(),
      });
    }
  }

  function scheduleReadProgressSave() {
    clearTimeout(readMarkTimer);
    readMarkTimer = setTimeout(() => {
      readMarkTimer = 0;
      if (!switchingConversation) recordVisibleReadProgress();
    }, 180);
  }

  const scrollTimelineToBottom = () => {
    const sc = els.timelineScroll;
    if (!sc) return;
    programmaticScrollUntil = performance.now() + 120;
    sc.scrollTop = sc.scrollHeight;
    lastScrollTop = sc.scrollTop;
    if (stepRail) stepRail.scheduleSyncActive();
  };
  const scheduleAutoFollow = () => {
    if (followRaf) return;
    followRaf = requestAnimationFrame(() => {
      followRaf = 0;
      if (!stickToBottom || performance.now() < suppressAutoFollowUntil) return;
      scrollTimelineToBottom();
    });
  };

  if (!els.stepRail && els.timelineScroll && els.timelineScroll.parentElement) {
    const nav = document.createElement('nav');
    nav.className = 'v2-step-rail';
    nav.hidden = true;
    nav.setAttribute('aria-label', 'Conversation steps');
    els.timelineScroll.parentElement.appendChild(nav);
    els.stepRail = nav;
  }

  const prefersInstantScroll = () => {
    const root = document.documentElement;
    if (root && (root.dataset.theme === 'eink' || root.dataset.themeMode === 'binary')) return true;
    return typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  };

  const stepRail = els.stepRail ? new StepDotsRail(els.stepRail, {
    stageEl: els.timelineStage || (els.timelineScroll && els.timelineScroll.parentElement) || null,
    scrollEl: els.timelineScroll,
    listEl: els.timelineList,
    onJump: ({ rowEl, isLast, instant }) => {
      const sc = els.timelineScroll;
      if (!sc || !rowEl) return;
      stopLandingHold();
      suppressAutoFollowUntil = performance.now() + 600;
      const maxScroll = Math.max(0, sc.scrollHeight - sc.clientHeight);
      const rawTop = rowEl.getBoundingClientRect().top - sc.getBoundingClientRect().top + sc.scrollTop - getTimelineTopInset();
      const targetTop = Math.max(0, Math.min(maxScroll, Math.round(rawTop)));
      const farJump = Math.abs(targetTop - sc.scrollTop) > sc.clientHeight * 2.5;
      const smooth = !instant && !farJump && !prefersInstantScroll();
      programmaticScrollUntil = performance.now() + (smooth ? 520 : 120);
      if (typeof sc.scrollTo === 'function') {
        sc.scrollTo({ top: targetTop, behavior: smooth ? 'smooth' : 'auto' });
      } else {
        sc.scrollTop = targetTop;
      }
      lastScrollTop = targetTop;
      stickToBottom = Boolean(isLast && (maxScroll - targetTop) <= 24);
    },
  }) : null;

  if (els.timelineScroll) {
    const sc = els.timelineScroll;
    sc.addEventListener('wheel', e => {
      programmaticScrollUntil = 0;
      if (e.deltaY < 0) stickToBottom = false;
    }, { passive: true });
    let touchY = null;
    sc.addEventListener('touchstart', e => {
      programmaticScrollUntil = 0;
      touchY = e.touches && e.touches[0] ? e.touches[0].clientY : null;
    }, { passive: true });
    sc.addEventListener('touchmove', e => {
      const y = e.touches && e.touches[0] ? e.touches[0].clientY : null;
      if (touchY != null && y != null && y > touchY + 2) stickToBottom = false;
      if (y != null) touchY = y;
    }, { passive: true });
    sc.addEventListener('scroll', () => {
      const now = performance.now();
      const top = sc.scrollTop;
      const gap = sc.scrollHeight - top - sc.clientHeight;
      if (now >= programmaticScrollUntil && !landingHoldCleanup) {
        const dy = top - lastScrollTop;
        if (top < lastScrollTop - 2) {
          stickToBottom = false;
        } else if (gap <= 14) {
          stickToBottom = true;
        }
        // Smooth zero-jump header auto-hide + scroll-down composer auto-tuck.
        if ((dy > 0 && headScrollAccum < 0) || (dy < 0 && headScrollAccum > 0)) headScrollAccum = 0;
        headScrollAccum += dy;
        if (top <= 18) {
          setHeaderHidden(false);
          headScrollAccum = 0;
        } else if (headScrollAccum > 48 && top > 64) {
          setHeaderHidden(true);
          if (getAutoTuckEnabled() && !composerTucked && canAutoTuckComposer()) {
            setComposerTucked(true);
          }
          headScrollAccum = 0;
        } else if (headScrollAccum < -30) {
          // Scrolling up gently brings back the slim header without popping the composer in your face.
          setHeaderHidden(false);
          headScrollAccum = 0;
        }
      }
      lastScrollTop = top;
      syncReadingProgress();
      if (stepRail) stepRail.scheduleSyncActive();
      if (!landingHoldCleanup) scheduleReadProgressSave();
    }, { passive: true });

    // Tapping quiet prose while auto-tuck is enabled gently tucks an empty composer.
    sc.addEventListener('click', e => {
      if (!getAutoTuckEnabled() || composerTucked) return;
      if (e.target && e.target.closest && e.target.closest('button, a, summary, details, input, textarea, select, pre, code, .sc-row, .msg-file-inline, .v2-srib-block')) return;
      try { if (window.getSelection && String(window.getSelection()).trim()) return; } catch {}
      if (!mainComposer || !mainComposer.el || !mainComposer.el.input) return;
      if (mainComposer.el.input.value.trim()) return;
      if (canAutoTuckComposer()) setComposerTucked(true, { manual: true });
    });
  }
  if (els.topRevealZone) {
    els.topRevealZone.addEventListener('click', () => setHeaderHidden(false));
  }
  if (els.capReply) {
    els.capReply.addEventListener('click', () => {
      setComposerTucked(false);
      if (mainComposer) mainComposer.focus();
    });
  }
  if (els.capMeta) {
    els.capMeta.addEventListener('click', () => setComposerTucked(false));
  }
  if (els.capMic) {
    els.capMic.addEventListener('click', () => {
      setComposerTucked(false);
      if (mainComposer && mainComposer.el && mainComposer.el.micBtn && !mainComposer.el.micBtn.hidden && !mainComposer.el.micBtn.disabled) {
        mainComposer.el.micBtn.click();
      }
    });
  }
  if (els.thumbCapsule) {
    let capStartY = null;
    els.thumbCapsule.addEventListener('pointerdown', e => { capStartY = e.clientY; });
    els.thumbCapsule.addEventListener('pointerup', e => {
      if (capStartY !== null && capStartY - e.clientY > 20) {
        setComposerTucked(false);
        if (mainComposer) mainComposer.focus();
      }
      capStartY = null;
    });
    els.thumbCapsule.addEventListener('pointercancel', () => { capStartY = null; });
  }
  if (els.timelineList) {
    // Clicking to unfold a step box, Step Ribbon, tool, thinking fold, or StepChanges diff card pauses
    // auto-follow (and disengages stickToBottom when opening) so the reader stays on what
    // they just opened instead of getting pulled down by incoming chunks.
    els.timelineList.addEventListener('click', e => {
      const t = e.target;
      if (!t || !t.closest) return;
      const hit = t.closest('summary, .sc-row, .msg-file-inline, [data-toggle-think-expand], [data-toggle-user-fold], [data-explain-tool], .v2-srib-toggle, .v2-srib-hit, .v2-srib-row-hdr, [data-srib-action], [data-srib-ev-step], [data-srib-toggle-out], [data-srib-show-full], [data-srib-explain], [data-srib-jump]');
      if (!hit) return;
      stopLandingHold();
      suppressAutoFollowUntil = performance.now() + 500;
      const det = hit.tagName === 'SUMMARY' ? hit.parentElement : null;
      const isOpening = (det && det.tagName === 'DETAILS' && !det.open)
        || (hit.matches('.sc-row, .msg-file-inline, .v2-srib-toggle, .v2-srib-row-hdr, [data-srib-toggle-out]') && hit.getAttribute('aria-expanded') !== 'true')
        || hit.matches('[data-toggle-think-expand], [data-toggle-user-fold], [data-explain-tool], .v2-srib-hit, [data-srib-ev-step], [data-srib-show-full], [data-srib-explain], [data-srib-jump]')
        || (hit.dataset && (hit.dataset.sribAction === 'expand-all' || hit.dataset.sribAction === 'toggle-checkup' || hit.dataset.sribAction === 'toggle-think'));
      if (isOpening) stickToBottom = false;
    }, true);
  }

  // Keep `.timeline-scroll`'s bottom padding synced to the floating composer dock's
  // actual height (so growing textareas, attached chips, or opening the Glass Wall
  // never cover prose — and keep the reader pinned at the bottom ONLY if they are following).
  let dockObserver = null;
  if (dockEl && typeof ResizeObserver !== 'undefined') {
    let prevDockH = 0;
    const syncDockHeight = () => {
      const rawH = Math.ceil(dockEl.getBoundingClientRect().height || 0);
      const h = composerTucked ? Math.max(56, rawH + 46) : rawH;
      if (h > 40 && scopeEl && h !== prevDockH) {
        const sc = els.timelineScroll;
        const grew = h > prevDockH;
        prevDockH = h;
        if (stickToBottom || landingApplyFn) programmaticScrollUntil = performance.now() + 120;
        scopeEl.style.setProperty('--v2-compose-h', `${h}px`);
        if (landingApplyFn) {
          landingApplyFn();
        } else if (sc && grew && stickToBottom && performance.now() >= suppressAutoFollowUntil) {
          scheduleAutoFollow();
        }
      }
    };
    syncDockHeightFn = syncDockHeight;
    dockObserver = new ResizeObserver(syncDockHeight);
    dockObserver.observe(dockEl);
    requestAnimationFrame(syncDockHeight);
  }

  function openStandalonePath(rawPath) {
    if (!rawPath) return;
    const clean = String(rawPath).replace(/:\d+(?::\d+)?$/, '').trim();
    if (!clean) return;
    openRightPanel('files');
    workspacePanel.openFilePath(clean);
  }

  if (!embedded && els.timelineList) {
    els.timelineList.addEventListener('click', e => {
      const btn = e.target && e.target.closest ? e.target.closest('[data-transcript-path], [data-file-diff]') : null;
      if (!btn) return;
      e.preventDefault();
      e.stopPropagation();
      openStandalonePath(btn.dataset.transcriptPath || btn.dataset.fileDiff || '');
    });
  }

  const liveStrip = els.liveStripHost ? new LiveStripController(els.liveStripHost, store, {
    onToast: toast,
    getConvKey: () => store.activeConvId ? `v2:${store.activeConvId}` : '',
    onOpenPath: embedded ? null : openStandalonePath,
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
    if (part.kind === 'file') {
      if (part.mode === 'link') {
        metaBits.push('linked path only (agent opens on demand)');
      } else {
        const chars = Number(part.size || (part.text ? part.text.length : 0));
        const tok = Number(part.estTokens || Math.ceil(chars / 4));
        const lines = Number(part.lines || (part.text ? part.text.split('\n').length : 0));
        if (lines > 0) metaBits.push(`${lines.toLocaleString()} lines`);
        if (tok > 0) metaBits.push(`~${tok >= 1000 ? (tok / 1000).toFixed(tok >= 10000 ? 0 : 1) + 'K' : tok} tokens`);
        if (chars > 0) metaBits.push(`${chars.toLocaleString()} bytes`);
      }
      if (part.path && part.path !== part.label) metaBits.push(part.path);
    }
    if (part.kind === 'project-memory') {
      if (part.profile === 'core') metaBits.push('core profile (synthesis + env + status + work + rules)');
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

  const cgStudio = els.cgStudio
    ? new ComputeGraphStudioController(els.cgStudio, store, {
        onToast: toast,
        onNewGraph: initialGoal => openCgModal(initialGoal),
        onOpenChange: isOpen => {
          if (els.cgBtn) els.cgBtn.classList.toggle('active', Boolean(isOpen));
          if (isOpen && traceStudio && traceStudio.isOpen()) traceStudio.close();
        },
        onOpenConversation: async convId => {
          if (!convId) return;
          if (embedded && v1Bridge && typeof v1Bridge.openConversation === 'function') {
            v1Bridge.openConversation('v2:' + convId);
          } else {
            await store.openConversation(convId);
          }
        },
        onOpenTrace: async convId => {
          if (!convId) return;
          await store.openConversation(convId);
          openTraceStudio({ initialTab: 'section' });
        },
      })
    : null;

  function openCgModal(initialGoal = '') {
    openComputeGraphModal(store, {
      initialGoal,
      onStarted: runId => {
        renderComputeGraphHeaderAndBanner();
        if (cgStudio) cgStudio.open(runId);
      },
      onToast: toast,
    });
  }

  function openCgStudio(runId = null) {
    if (cgStudio) cgStudio.open(runId);
  }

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

  const DRAFT_STORE_KEY = 'ch2_drafts_v1';
  // Stay null until a conversation or draft is actually loaded into mainComposer,
  // so an initial openConversation/startDraft/destroy before load never overwrites
  // an existing saved draft in localStorage with an empty fresh textarea.
  let activeDraftKey = (convId || v1Key || restoreDraft) ? null : 'draft';

  function readDraftMap() {
    try {
      const raw = localStorage.getItem(DRAFT_STORE_KEY);
      const parsed = raw ? JSON.parse(raw) : {};
      return (parsed && typeof parsed === 'object') ? parsed : {};
    } catch { return {}; }
  }

  function writeDraftMap(map) {
    try {
      const keys = Object.keys(map);
      if (keys.length > 40) {
        const sorted = keys.sort((a, b) => (map[b]?.at || 0) - (map[a]?.at || 0)).slice(0, 40);
        const trimmed = {};
        for (const k of sorted) trimmed[k] = map[k];
        localStorage.setItem(DRAFT_STORE_KEY, JSON.stringify(trimmed));
      } else {
        localStorage.setItem(DRAFT_STORE_KEY, JSON.stringify(map));
      }
    } catch {}
  }

  function saveComposerDraft(key = activeDraftKey) {
    if (!key || !mainComposer || typeof mainComposer.getDraftState !== 'function') return;
    const st = mainComposer.getDraftState();
    const map = readDraftMap();
    if ((st.text && st.text.trim()) || (st.parts && st.parts.length)) {
      const meta = key === 'draft' ? { cwd: store.draftCwd || '', projectId: store.draftProjectId || '' } : {};
      map[key] = { ...meta, text: st.text, parts: st.parts, at: Date.now() };
    } else {
      delete map[key];
    }
    writeDraftMap(map);
  }

  function restoreComposerDraft(key) {
    activeDraftKey = key || 'draft';
    if (!mainComposer || typeof mainComposer.setDraftState !== 'function') return;
    const map = readDraftMap();
    const saved = map[activeDraftKey];
    mainComposer.setDraftState(saved || { text: '', parts: [] });
  }

  function clearComposerDraft(key = activeDraftKey) {
    if (!key) return;
    const map = readDraftMap();
    if (key in map) {
      delete map[key];
      writeDraftMap(map);
    }
  }

  let switchingConversation = Boolean(convId || v1Key || restoreDraft);

  function writeDraftText(key, text, extraMeta = null) {
    if (!key) return;
    const map = readDraftMap();
    const prev = (map[key] && typeof map[key] === 'object') ? map[key] : {};
    const liveParts = (!destroyed && !switchingConversation && activeDraftKey === key && mainComposer && typeof mainComposer.getDraftState === 'function')
      ? mainComposer.getDraftState().parts
      : (Array.isArray(prev.parts) ? prev.parts : []);
    const nextText = String(text || '');
    if (nextText.trim() || (liveParts && liveParts.length)) {
      map[key] = { ...prev, ...(extraMeta || {}), text: nextText, parts: liveParts, at: Date.now() };
    } else {
      delete map[key];
    }
    writeDraftMap(map);
  }

  function getMainSpeechTarget() {
    if (destroyed || switchingConversation) return null;
    const cid = store.activeConvId || null;
    const key = cid || 'draft';
    const rawTitle = cid
      ? String((store.conversation && store.conversation.title) || '').trim()
      : '';
    const proj = store.draftProjectId || store.selectedProjectId || '';
    const label = cid
      ? (rawTitle || 'Conversation')
      : (proj ? `New chat · ${proj}` : 'New conversation');
    const capturedCwd = store.draftCwd || '';
    const capturedProj = store.draftProjectId || '';
    const capturedArea = store.draftArea || '';
    return {
      id: cid ? ('v2:' + cid) : 'v2:draft',
      kind: 'v2',
      label,
      writeDraft: text => writeDraftText(key, text, cid ? null : { cwd: capturedCwd, projectId: capturedProj }),
      focusTarget: () => {
        if (v1Bridge && typeof v1Bridge.openV2Target === 'function') {
          return v1Bridge.openV2Target(cid
            ? { convId: cid }
            : { cwd: capturedCwd, projectId: capturedProj, area: capturedArea });
        }
        if (!destroyed) {
          if (cid) return handle.openConversation(cid);
          return handle.startDraft({ cwd: capturedCwd, projectId: capturedProj, area: capturedArea, restoreDraft: true });
        }
      },
    };
  }

  const mainComposer = new ComposerController(els.mainComposerHost, store, {
    onFork: () => forkConversationAt(null),
    hasLiveStrip: Boolean(liveStrip),
    onRequestTuck: ({ manual = true } = {}) => setComposerTucked(true, { manual }),
    onRequestExpand: () => { if (composerTucked) setComposerTucked(false); },
    onMetaChange: meta => {
      lastComposerMeta = meta;
      if (meta && meta.micRecording && composerTucked) setComposerTucked(false);
      syncThumbCapsule(meta);
    },
    getAutoTuck: () => getAutoTuckEnabled(),
    onToggleAutoTuck: () => {
      const next = !getAutoTuckEnabled();
      setAutoTuckEnabled(next);
      toast(next ? 'Auto-tuck prompt while reading: on' : 'Auto-tuck prompt while reading: off');
    },
    onToast: toast,
    wireSpeech: v1Bridge && v1Bridge.wireSpeech ? v1Bridge.wireSpeech : null,
    getSpeechTarget: getMainSpeechTarget,
    onBeforeSubmit: () => {
      const t = getMainSpeechTarget();
      if (t && v1Bridge && typeof v1Bridge.cancelSpeechFor === 'function') {
        v1Bridge.cancelSpeechFor(t.id);
      }
    },
    getSnippetTrigger,
    onOpenSnippetForm,
    onOpenContext: v1Bridge && v1Bridge.openContext
      ? (opts = {}) => v1Bridge.openContext({ key: 'v2:' + (store.activeConvId || 'draft'), ...(opts || {}) })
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
    onOpenGoalModal: (initialObjective = '', existingGoal = null) => {
      openGoalModal(initialObjective, existingGoal);
    },
    onOpenComputeGraphModal: (initialGoal = '') => {
      openCgModal(initialGoal);
    },
    onOpenComputeGraphStudio: (runId = null) => {
      openCgStudio(runId);
    },
    onInspectPart: part => inspectPartModal(part, { allowInline: true }),
    onInspectImage: img => inspectImagePreview(img),
    onFocusChange: focused => {
      if (v1Bridge && typeof v1Bridge.onComposerFocus === 'function') {
        v1Bridge.onComposerFocus(focused);
      }
    },
    onSubmitted: (res, id) => {
      clearComposerDraft(activeDraftKey);
      if (id) activeDraftKey = id;
      if (id && pendingGroupId && v1Bridge && typeof v1Bridge.joinGroup === 'function') {
        try { v1Bridge.joinGroup('v2:' + id, pendingGroupId); } catch {}
        pendingGroupId = '';
      }
      if (id && v1Bridge && typeof v1Bridge.hydrateContext === 'function') {
        v1Bridge.hydrateContext('v2:' + id);
      }
      activeSetupBanner = null;
      renderSetupBanner();
      const sentUserId = (res && res.userNode && res.userNode.id)
        || ([...store.getActivePath()].reverse().find(n => n && n.kind === 'user')?.id)
        || null;
      if (sentUserId) recordVisibleReadProgress({ forceUserNodeId: sentUserId });
      if (typeof onConvChanged === 'function' && id) onConvChanged(id);
      if (getAutoTuckEnabled()) setComposerTucked(true, { manual: true });
      if (v1Bridge && typeof v1Bridge.syncSpeech === 'function') {
        v1Bridge.syncSpeech({ restoreValue: false });
      }
      stopLandingHold();
      stickToBottom = true;
      suppressAutoFollowUntil = 0;
      scheduleAutoFollow();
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

  async function clipProjectMemoryForCwd(cwd, projectId = '', area = '') {
    if (!cwd && !projectId) { mainComposer.setProjectMemory(null); return; }
    try {
      const qs = new URLSearchParams();
      if (cwd) qs.set('cwd', cwd);
      if (projectId) qs.set('projectId', projectId);
      const effArea = area || store.draftArea || '';
      if (effArea) qs.set('area', effArea);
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
            ${c.pendingApprovals || c.waitingDelegationApprovals ? `<span class="sb-badge-apr">${(c.pendingApprovals || 0) + (c.waitingDelegationApprovals || 0)} OK</span>` : (c.goalStatus && ['active', 'verifying', 'waiting_reset', 'achieved'].includes(c.goalStatus)) ? `<span class="sb-badge-goal" data-tone="${c.goalStatus === 'achieved' ? 'ok' : c.goalStatus === 'waiting_reset' ? 'warn' : 'live'}" title="Goal: ${esc(c.goalStatus)}">◎${c.goalRound ? ' R' + c.goalRound : ''}</span>` : (c.activeRuns || c.activeDelegations) ? '<span class="sb-badge-run" title="Running"></span>' : c.delegationCount ? `<span class="sb-badge-graph" title="${c.delegationCount} delegated subagents">⑂ ${c.delegationCount}</span>` : ''}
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

  const watchState = {
    convId: null,
    watching: false,
    notifyOnReply: true,
    notifyOnArtifact: true,
    watcherCount: 0,
    busy: false,
    reqSeq: 0,
  };

  function isGuestPortalViewer() {
    const me = typeof window !== 'undefined' ? (window.chatteringMe || (window.peopleState && window.peopleState.me) || null) : null;
    return Boolean(me && (me.scope === 'guest' || me.role === 'guest'));
  }

  function renderWatchControl() {
    const conv = store.conversation;
    const hasConv = Boolean(conv && conv.id);
    if (els.watchBtn) {
      els.watchBtn.hidden = !hasConv;
      if (hasConv) {
        const watching = Boolean(watchState.watching && watchState.convId === conv.id);
        const count = watchState.convId === conv.id ? Number(watchState.watcherCount || 0) : 0;
        const sig = `${watching ? 1 : 0}|${count}|${watchState.busy ? 1 : 0}`;
        if (els.watchBtn.dataset.watchSig !== sig) {
          els.watchBtn.dataset.watchSig = sig;
          els.watchBtn.classList.toggle('is-watching', watching);
          els.watchBtn.setAttribute('aria-pressed', String(watching));
          els.watchBtn.disabled = Boolean(watchState.busy);
          const countHtml = count > 1 ? `<span class="v2-watch-count">${count}</span>` : '';
          els.watchBtn.innerHTML = `<span class="v2-watch-ico" aria-hidden="true">${watching ? '★' : '☆'}</span><span>${watching ? 'Watching' : 'Watch'}</span>${countHtml}`;
          const countNote = count > 1 ? ` · ${count} people watching` : (count === 1 ? ' · 1 person watching' : '');
          els.watchBtn.title = watching
            ? `Watching this conversation${countNote} — click to stop notifications on new replies and artifacts`
            : `Watch this conversation${countNote} — get notified on new replies and artifacts`;
          els.watchBtn.setAttribute('aria-label', watching ? 'Watching conversation — click to stop watching' : 'Watch conversation');
        }
      }
    }
    if (els.moreMenu) {
      const item = els.moreMenu.querySelector('[data-action="toggle-watch"]');
      if (item) {
        item.hidden = !hasConv;
        const watching = Boolean(hasConv && watchState.watching && watchState.convId === conv.id);
        const nextTxt = watching ? '★ Watching (stop watching)' : '☆ Watch conversation';
        if (item.textContent !== nextTxt) item.textContent = nextTxt;
      }
    }
  }

  async function refreshWatchState(convId) {
    if (!convId) {
      watchState.convId = null;
      watchState.watching = false;
      watchState.watcherCount = 0;
      renderWatchControl();
      return;
    }
    const cached = _watchStateCache.get(convId);
    if (cached && (Date.now() - cached.at) < WATCH_STATE_TTL_MS) {
      watchState.convId = convId;
      watchState.watching = cached.watching;
      watchState.notifyOnReply = cached.notifyOnReply;
      watchState.notifyOnArtifact = cached.notifyOnArtifact;
      watchState.watcherCount = cached.watcherCount;
      renderWatchControl();
      return;
    }
    const seq = ++watchState.reqSeq;
    watchState.convId = convId;
    watchState.watching = cached ? cached.watching : false;
    watchState.watcherCount = cached ? cached.watcherCount : 0;
    renderWatchControl();
    try {
      const data = await api(`/api/v2/conversations/${encodeURIComponent(convId)}/watch`);
      const next = {
        at: Date.now(),
        watching: Boolean(data && data.watching),
        notifyOnReply: data ? data.notifyOnReply !== false : true,
        notifyOnArtifact: data ? data.notifyOnArtifact !== false : true,
        watcherCount: Number((data && data.watcherCount) || 0),
      };
      _watchStateCache.set(convId, next);
      if (_watchStateCache.size > 64) _watchStateCache.delete(_watchStateCache.keys().next().value);
      if (seq !== watchState.reqSeq || store.activeConvId !== convId) return;
      watchState.watching = next.watching;
      watchState.notifyOnReply = next.notifyOnReply;
      watchState.notifyOnArtifact = next.notifyOnArtifact;
      watchState.watcherCount = next.watcherCount;
      renderWatchControl();
    } catch {
      if (seq !== watchState.reqSeq) return;
      renderWatchControl();
    }
  }

  async function toggleWatch() {
    const convId = store.activeConvId;
    if (!convId || watchState.busy) return;
    const nextWatching = !(watchState.convId === convId && watchState.watching);
    watchState.busy = true;
    renderWatchControl();
    try {
      const data = await api(`/api/v2/conversations/${encodeURIComponent(convId)}/watch`, {
        method: 'PUT',
        body: {
          watching: nextWatching,
          notifyOnReply: true,
          notifyOnArtifact: true,
        },
      });
      if (store.activeConvId !== convId) return;
      watchState.convId = convId;
      watchState.watching = Boolean(data && data.watching);
      watchState.notifyOnReply = data ? data.notifyOnReply !== false : true;
      watchState.notifyOnArtifact = data ? data.notifyOnArtifact !== false : true;
      watchState.watcherCount = Number((data && data.watcherCount) || 0);
      _watchStateCache.set(convId, {
        at: Date.now(),
        watching: watchState.watching,
        notifyOnReply: watchState.notifyOnReply,
        notifyOnArtifact: watchState.notifyOnArtifact,
        watcherCount: watchState.watcherCount,
      });
      toast(watchState.watching
        ? 'Watching — you’ll be notified on new replies and artifacts'
        : 'Stopped watching this conversation');
    } catch (err) {
      toast((err && err.message) || 'Could not update watch setting.');
    } finally {
      watchState.busy = false;
      renderWatchControl();
    }
  }

  function renderHeader() {
    const conv = store.conversation;
    const readOnly = Boolean(conv) && store.canAct === false;
    const guestPortal = isGuestPortalViewer();
    els.convTitleInput.value = conv ? conv.title : (embedded ? 'new conversation' : 'New conversation');
    els.convTitleInput.disabled = !conv || readOnly;
    if (els.shareBtn && (!conv || guestPortal)) els.shareBtn.hidden = true;
    if (conv && conv.id) {
      if (watchState.convId !== conv.id) refreshWatchState(conv.id);
      else renderWatchControl();
    } else {
      if (watchState.convId !== null) refreshWatchState(null);
      else renderWatchControl();
    }
    if (els.moreMenu) {
      for (const act of ['pick-folder', 'v1-move-project', 'compact-conv', 'live-terminal', 'delete-conv']) {
        const item = els.moreMenu.querySelector(`[data-action="${act}"]`);
        if (item) item.hidden = readOnly || guestPortal;
      }
      if (guestPortal) {
        for (const act of ['open-goal', 'open-cg-studio', 'open-cg', 'open-trace', 'v1-share', 'v1-open-project', 'v1-retitle', 'refresh-agents', 'raw-terminal', 'git-diff']) {
          const item = els.moreMenu.querySelector(`[data-action="${act}"]`);
          if (item) item.hidden = true;
        }
        const forkItem = els.moreMenu.querySelector('[data-action="fork-conv"]');
        if (forkItem) forkItem.hidden = readOnly;
      }
    }
    const cwd = (conv && conv.cwd) || store.draftCwd || '';
    const shortCwd = cwd ? cwd.replace(/^\/home\/[^/]+/, '~') : '';
    const projLabel = (conv && conv.projectId) || store.draftProjectId || store.selectedProjectId || (cwd ? cwd.split('/').filter(Boolean).pop() : '');
    if (els.portalBackBtn) {
      els.portalBackBtn.hidden = !guestPortal;
      if (guestPortal) {
        els.portalBackBtn.textContent = projLabel ? `← ${projLabel}` : '← Project Portal';
        els.portalBackBtn.title = projLabel ? `Back to ${projLabel} portal` : 'Back to Project Portal';
      }
    }
    const focusArea = (conv && conv.meta && conv.meta.focusArea) || store.draftArea || (resolvedWorkspace && resolvedWorkspaceCwd === cwd ? resolvedWorkspace.area : '') || '';
    const branch = resolvedWorkspace && resolvedWorkspaceCwd === cwd ? resolvedWorkspace.branch : null;
    if (cwd && resolvedWorkspaceCwd !== cwd) {
      refreshResolvedWorkspace(cwd).catch(() => {});
    }
    if (els.folderBadge) {
      // In embedded mode, match Classic #floatHead: active conversations show only
      // the calm title + `± changes` (sidebar already names the project), while blank
      // drafts keep the clickable `+ folder` badge. Guests never see raw disk paths.
      els.folderBadge.hidden = guestPortal || (embedded && Boolean(conv));
      els.folderBadge.textContent = embedded ? (projLabel || (conv ? 'loose' : '+ folder')) : (shortCwd || (conv ? 'loose' : '+ folder'));
      els.folderBadge.title = shortCwd
        ? `Folder: ${cwd} (click to change)`
        : 'Choose workspace folder, area, or worktree';
    }
    if (els.scopePill) {
      const bits = [];
      if (focusArea) bits.push(focusArea.split('/').pop());
      if (branch) bits.push('⎇ ' + branch);
      if (bits.length && cwd) {
        els.scopePill.hidden = false;
        els.scopePill.textContent = bits.join(' · ');
        els.scopePill.title = `${projLabel ? projLabel + ' › ' : ''}${focusArea || '(all areas)'}${branch ? ' · branch ' + branch : ''} · ${shortCwd} (click to switch area or worktree)`;
        if (!els.scopePill._boundClick) {
          els.scopePill._boundClick = true;
          els.scopePill.addEventListener('click', () => {
            if (!readOnly) openFolderPickerModal();
          });
        }
      } else {
        els.scopePill.hidden = true;
      }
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
      els.traceBtn.hidden = !conv || guestPortal;
      els.traceBtn.classList.toggle('active', Boolean(traceStudio && traceStudio.isOpen()));
    }
    if (els.draftTitle) {
      const proj = (conv && conv.projectId) || store.draftProjectId || store.selectedProjectId || '';
      const areaLbl = focusArea ? ` › ${focusArea}` : '';
      els.draftTitle.textContent = proj ? `new conversation · ${proj}${areaLbl}` : 'new conversation';
    }
    if (els.draftFolderBtn) {
      const brTag = branch ? ` · ⎇ ${branch}` : '';
      els.draftFolderBtn.textContent = shortCwd ? `▦ ${shortCwd}${brTag} ▾` : '▦ Choose folder, area, or worktree…';
    }
    if (els.draftSub) {
      els.draftSub.textContent = shortCwd
        ? 'Pick one model below, or check several to compare side by side. Everything stays changeable until you send.'
        : 'Pick a folder above (or leave loose), choose one model below, or check several to compare side by side.';
    }
    renderSetupBanner();
    if (!switchingConversation && !destroyed && v1Bridge && typeof v1Bridge.syncSpeech === 'function') {
      v1Bridge.syncSpeech({ restoreValue: false });
    }
    renderGoalHeaderAndBanner();
    renderComputeGraphHeaderAndBanner();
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

  function openGoalModal(initialObjective = '', existingGoal = null) {
    openGoalSetupModal({
      store,
      openModal,
      closeModal,
      onToast: toast,
      initialObjective,
      existingGoal,
      onStarted: (_res, id) => {
        if (typeof onConvChanged === 'function' && id) onConvChanged(id);
        openRightPanel('goal');
      },
    });
  }

  async function pauseGoalAction(goal, btn = null) {
    if (!goal) return;
    if (btn) btn.disabled = true;
    try {
      const res = await api(`/api/v2/goals/${encodeURIComponent(goal.id)}/pause`, { method: 'POST', body: {} });
      if (res && res.goal) { store.goal = res.goal; store.emit('goal'); }
      toast('Goal paused.');
    } catch (err) {
      toast((err && err.message) || 'Could not pause goal.');
    } finally {
      if (btn && btn.isConnected) btn.disabled = false;
    }
  }

  async function resumeGoalAction(goal, btn = null) {
    if (!goal) return;
    if (btn) btn.disabled = true;
    try {
      const res = await api(`/api/v2/goals/${encodeURIComponent(goal.id)}/resume`, { method: 'POST', body: {} });
      if (res && res.goal) { store.goal = res.goal; store.emit('goal'); }
      toast('Goal resumed.');
    } catch (err) {
      toast((err && err.message) || 'Could not resume goal.');
    } finally {
      if (btn && btn.isConnected) btn.disabled = false;
    }
  }

  async function crossoverGoalAction(goal, attemptIds = [], target = null, btn = null) {
    if (!goal) return;
    const prev = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = '⇄ Synthesizing…'; }
    toast('Cross-pollinating selected approaches in a fresh worktree…');
    try {
      const res = await api(`/api/v2/goals/${encodeURIComponent(goal.id)}/crossover`, {
        method: 'POST',
        body: { attemptIds, target },
      });
      await store.refreshGoal();
      toast(res && res.promoted ? '★ Cross-pollinated candidate beat the Champion!' : 'Cross-pollination synthesis completed.');
    } catch (err) {
      toast((err && err.message) || 'Could not run cross-pollination.');
    } finally {
      if (btn && btn.isConnected) {
        btn.disabled = false;
        btn.textContent = prev || '⇄ Cross-Pollinate';
      }
    }
  }

  async function applyChampionAction(goal, attemptId = null, btn = null) {
    if (!goal) return;
    const prev = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = 'Applying…'; }
    try {
      const res = await api(`/api/v2/goals/${encodeURIComponent(goal.id)}/apply`, {
        method: 'POST',
        body: attemptId ? { attemptId } : {},
      });
      await store.refreshGoal();
      toast(res && res.noChanges ? 'No diff to apply (already matches).' : 'Applied Champion changes to workspace!');
    } catch (err) {
      toast((err && err.message) || 'Could not apply Champion to workspace.');
    } finally {
      if (btn && btn.isConnected) {
        btn.disabled = false;
        btn.textContent = prev;
      }
    }
  }

  async function clearGoalAction(goal, btn = null) {
    if (!goal) return;
    if (btn) btn.disabled = true;
    try {
      await api(`/api/v2/goals/${encodeURIComponent(goal.id)}`, { method: 'DELETE' });
      store.goal = null;
      store.goalAttempts = [];
      store.emit('goal');
      toast('Goal cleared and isolated worktrees cleaned up.');
    } catch (err) {
      toast((err && err.message) || 'Could not clear goal.');
    } finally {
      if (btn && btn.isConnected) btn.disabled = false;
    }
  }

  function goalCallbacks() {
    return {
      onToast: toast,
      onOpenLedger: () => openRightPanel('goal'),
      onOpenConversation: targetId => { if (targetId) handle.openConversation(targetId); },
      onOpenModal: openModal,
      onStartGoal: () => openGoalModal(''),
      onEditGoal: g => openGoalModal('', g),
      onPauseGoal: pauseGoalAction,
      onResumeGoal: resumeGoalAction,
      onCrossover: crossoverGoalAction,
      onApplyChampion: applyChampionAction,
      onClearGoal: clearGoalAction,
    };
  }

  function renderGoalHeaderAndBanner() {
    const g = store.goal;
    const readOnly = Boolean(store.conversation) && store.canAct === false;
    if (els.goalBtn) {
      if (g) {
        const st = goalStatusMeta(g.status);
        const metricBit = g.bestMetric != null ? ` · ★${g.bestMetric}` : '';
        els.goalBtn.hidden = false;
        els.goalBtn.textContent = `${st.glyph} ◎ R${g.currentRound}${metricBit}`;
        els.goalBtn.dataset.tone = st.tone;
        els.goalBtn.classList.toggle('active', !els.rightPanel.hidden && rightTab === 'goal');
        els.goalBtn.title = `Goal (${st.word}): ${g.objective}`;
      } else {
        els.goalBtn.hidden = true;
        els.goalBtn.textContent = '';
        delete els.goalBtn.dataset.tone;
        els.goalBtn.classList.remove('active');
      }
    }
    const goalTab = els.rightPanel && els.rightPanel.querySelector('[data-tab="goal"]');
    if (goalTab) {
      goalTab.hidden = !g;
    }
    if (!g && !els.rightPanel.hidden && rightTab === 'goal') {
      closeRightPanel();
    }
    const menuGoalItem = els.moreMenu && els.moreMenu.querySelector('[data-action="open-goal"]');
    if (menuGoalItem) {
      menuGoalItem.hidden = !g && readOnly;
      menuGoalItem.textContent = g ? '◎ Goal details' : '◎ Start a goal…';
    }
    renderGoalBanner(els.goalBanner, store, goalCallbacks());
  }

  function cgBannerCallbacks() {
    const runCgAction = async (runId, pathSuffix, okMsg) => {
      try {
        const res = await api(`/api/v2/graphs/runs/${encodeURIComponent(runId)}/${pathSuffix}`, { method: 'POST', body: {} });
        if (res && res.run) store.upsertComputeGraphRun(res.run, res.nodes ? res : null);
        renderComputeGraphHeaderAndBanner();
        toast(okMsg);
      } catch (e) {
        toast((e && e.message) || 'Compute Graph action failed.');
      }
    };
    return {
      onOpenStudio: runId => openCgStudio(runId),
      onApproveGate: runId => runCgAction(runId, 'approve', 'Vision Gate approved.'),
      onResume: runId => runCgAction(runId, 'resume', 'Compute Graph resumed from checkpoint.'),
      onApply: runId => runCgAction(runId, 'apply', 'Verified changes applied cleanly.'),
      onCancel: runId => runCgAction(runId, 'cancel', 'Compute Graph stopped.'),
    };
  }

  function renderComputeGraphHeaderAndBanner() {
    const runs = Array.isArray(store.computeGraphs) ? store.computeGraphs : [];
    const run = runs[0] || null;
    const isWorkerChild = Boolean(store.conversation && store.conversation.meta && store.conversation.meta.computeGraph && store.conversation.meta.computeGraph.runId);
    const readOnly = Boolean(store.conversation) && store.canAct === false;
    if (els.cgBtn) {
      if (run) {
        const st = cgStatusMeta(run.status);
        els.cgBtn.hidden = false;
        els.cgBtn.textContent = isWorkerChild ? `← ❖ Studio (${st.word})` : `${st.glyph} ❖ ${st.word}`;
        els.cgBtn.dataset.tone = st.tone;
        els.cgBtn.classList.toggle('active', Boolean(cgStudio && cgStudio.isOpen()));
        els.cgBtn.title = `Compute Graph (${st.word}): ${run.goal}`;
      } else {
        els.cgBtn.hidden = true;
        els.cgBtn.textContent = '';
        delete els.cgBtn.dataset.tone;
        els.cgBtn.classList.remove('active');
      }
    }
    const menuCgItem = els.moreMenu && els.moreMenu.querySelector('[data-action="open-cg"]');
    if (menuCgItem) {
      menuCgItem.hidden = readOnly;
    }
    renderComputeGraphBanner(els.cgBanner, store, cgBannerCallbacks());
  }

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
    } else if (rightTab === 'goal') {
      renderGoalPanel(els.rpBody, store, goalCallbacks());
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
        await store.loadConversations().catch(() => {});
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
    if (embedded && tab === 'files' && v1Bridge && typeof v1Bridge.openBesideFiles === 'function') {
      const cwd = (store.conversation && store.conversation.cwd) || store.draftCwd || '';
      const proj = (store.conversation && store.conversation.projectId) || store.selectedProjectId || '';
      v1Bridge.openBesideFiles({ cwd, project: proj });
      return;
    }
    if (embedded && tab === 'diff' && store.activeConvId && v1Bridge && typeof v1Bridge.openChanges === 'function') {
      v1Bridge.openChanges('v2:' + store.activeConvId);
      return;
    }
    if (traceStudio && traceStudio.isOpen() && traceStudio.getDockMode() === 'split') {
      traceStudio.close();
    }
    rightTab = tab;
    els.rightPanel.hidden = false;
    if (els.toggleTreeBtn) els.toggleTreeBtn.classList.toggle('active', tab === 'tree');
    if (els.toggleFilesBtn) els.toggleFilesBtn.classList.toggle('active', tab === 'files' || tab === 'diff');
    if (els.goalBtn) els.goalBtn.classList.toggle('active', tab === 'goal');
    renderRightPanel();
  }

  function closeRightPanel() {
    els.rightPanel.hidden = true;
    if (els.toggleTreeBtn) els.toggleTreeBtn.classList.remove('active');
    if (els.toggleFilesBtn) els.toggleFilesBtn.classList.remove('active');
    if (els.goalBtn) els.goalBtn.classList.remove('active');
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
      if (target.startsWith('flow:')) {
        const anchor = target.slice(5);
        const nodeEl = els.timelineList.querySelector(`[data-node-id="${CSS.escape(anchor)}"]`);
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

  function planConversationLanding() {
    const target = pendingScrollTarget;
    const highlight = activeHighlightQuery;
    const prevReadAtVal = pendingPrevReadAt;
    const wasUnreadVal = pendingWasUnread;

    if (highlight || (typeof target === 'string' && /^(entry|flow|hit):/.test(target))) {
      return { kind: 'nav' };
    }
    if (target === 'top') return { kind: 'top' };
    if (target === 'bottom') return { kind: 'bottom' };

    const path = store.getActivePath();
    if (!path.length) return { kind: 'bottom' };

    const idxById = new Map();
    let lastUserIdx = -1;
    let lastAsstIdx = -1;
    for (let i = 0; i < path.length; i++) {
      const n = path[i];
      if (!n) continue;
      if (n.id) idxById.set(n.id, i);
      if (n.kind === 'user') lastUserIdx = i;
      if (n.kind === 'assistant' || n.kind === 'merge') lastAsstIdx = i;
    }

    const participants = (store.conversation && store.conversation.meta && Array.isArray(store.conversation.meta.participants))
      ? store.conversation.meta.participants
      : [];
    const isMultiPerson = participants.length > 1;
    const advancePastOwnSentUser = idx => {
      if (idx < 0 || idx >= path.length) return idx;
      if (!isMultiPerson && lastUserIdx >= idx && lastUserIdx < path.length - 1) {
        return lastUserIdx + 1;
      }
      return idx;
    };

    const localMark = getConvReadMark(store.activeConvId);
    const serverFresher = prevReadAtVal > 0 && (!localMark || prevReadAtVal > (localMark.lastReadAt || 0) + 1500);

    // 1) Local exact node watermark (when not superseded by a fresher cross-device read)
    if (!serverFresher && localMark && localMark.lastReadNodeId && idxById.has(localMark.lastReadNodeId)) {
      const readIdx = idxById.get(localMark.lastReadNodeId);
      if (readIdx < path.length - 1) {
        const unreadIdx = advancePastOwnSentUser(readIdx + 1);
        if (unreadIdx < path.length) return { kind: 'node', nodeId: path[unreadIdx].id };
      }
      if (wasUnreadVal || target === 'reply') {
        if (lastUserIdx >= 0 && lastUserIdx < path.length - 1) {
          return { kind: 'node', nodeId: path[lastUserIdx + 1].id };
        }
        if (lastAsstIdx >= 0) return { kind: 'node', nodeId: path[lastAsstIdx].id };
      }
      return { kind: 'bottom' };
    }

    // 2) Cross-device unread / explicit 'reply' landing
    if (wasUnreadVal || target === 'reply') {
      if (prevReadAtVal > 0) {
        let firstNewIdx = -1;
        for (let i = 0; i < path.length; i++) {
          const n = path[i];
          const ts = Date.parse((n && (n.updatedAt || n.createdAt)) || '');
          if (Number.isFinite(ts) && ts > prevReadAtVal + 1000) {
            firstNewIdx = i;
            break;
          }
        }
        if (firstNewIdx >= 0) {
          const unreadIdx = advancePastOwnSentUser(firstNewIdx);
          if (unreadIdx < path.length) return { kind: 'node', nodeId: path[unreadIdx].id };
        }
      }
      if (lastUserIdx >= 0 && lastUserIdx < path.length - 1) {
        return { kind: 'node', nodeId: path[lastUserIdx + 1].id };
      }
      if (lastAsstIdx >= 0) return { kind: 'node', nodeId: path[lastAsstIdx].id };
      return { kind: 'bottom' };
    }

    // 3) Already read on server (or another device) -> land cleanly at the end of the conversation
    if (prevReadAtVal > 0) return { kind: 'bottom' };

    // 4) First-time open with no prior read record (e.g. standalone mode / new browser):
    //    land just below the last message sent (clamped to the bottom when the reply fits!).
    if (lastUserIdx >= 0 && lastUserIdx < path.length - 1) {
      return { kind: 'node', nodeId: path[lastUserIdx + 1].id };
    }
    return { kind: 'bottom' };
  }

  function resolveRowKeyForNode(allRows, nodeId) {
    if (!nodeId || !Array.isArray(allRows)) return null;
    for (const r of allRows) {
      if (!r || !r.key) continue;
      if (r.nodeId === nodeId) return r.key;
      if (Array.isArray(r.nodes) && r.nodes.some(n => n && n.id === nodeId)) return r.key;
    }
    return null;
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
    if (reason === 'goal') {
      renderGoalHeaderAndBanner();
      renderSidebar();
      if (!els.rightPanel.hidden && rightTab === 'goal') {
        renderGoalPanel(els.rpBody, store, goalCallbacks());
      }
      return;
    }
    if (reason === 'compute_graph') {
      renderComputeGraphHeaderAndBanner();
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
    const isOpening = reason === 'conversation_opened';
    const isRevalidated = reason === 'conversation_revalidated';
    let landingPlan = null;
    if (isOpening) {
      stopLandingHold();
      // Guard scroll events triggered by tearing down the previous conversation's DOM
      // so clamped scrollTop can NEVER flip stickToBottom off before landing runs!
      programmaticScrollUntil = performance.now() + 300;
      landingPlan = planConversationLanding();
      pendingPrevReadAt = 0;
      pendingWasUnread = false;
      if (landingPlan.kind !== 'nav') pendingScrollTarget = null;
    } else if (sc && !isRevalidated && !landingHoldCleanup) {
      const gapBefore = sc.scrollHeight - sc.scrollTop - sc.clientHeight;
      if (sc.scrollTop < lastScrollTop - 2) {
        stickToBottom = false;
      } else if (!followRaf && gapBefore > 24 && performance.now() >= programmaticScrollUntil) {
        stickToBottom = false;
      }
    }

    const tlRes = renderTimeline({
      store,
      listEl: els.timelineList,
      queueEl: els.queueArea,
      welcomeEl: els.emptyWelcome,
      expandAll: Boolean(landingPlan && landingPlan.kind === 'nav'),
      ensureNodeId: (landingPlan && landingPlan.kind === 'node') ? landingPlan.nodeId : null,
      resetFolds: isOpening,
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
      onSaveSnippet: text => {
        if (mainComposer && typeof mainComposer.saveSelectionAsSnippet === 'function') {
          mainComposer.saveSelectionAsSnippet(text);
        } else if (v1Bridge && typeof v1Bridge.saveSnippet === 'function') {
          v1Bridge.saveSnippet(text);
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
            accessMode: (node.meta && node.meta.accessMode) || store.selectedAccess || 'full',
            modeKey: (store.conversation && store.conversation.modeKey) || store.selectedModeKey || '',
          },
        });
        stickToBottom = true;
        suppressAutoFollowUntil = 0;
        scheduleAutoFollow();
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

    if (stepRail) stepRail.update(store, tlRes ? tlRes.allRows : []);
    mainComposer.sync();
    if (liveStrip) liveStrip.sync({ force: isOpening || isRevalidated || reason === 'timeline' || reason === 'delegations' });

    if (rightTab === 'tree' && !els.rightPanel.hidden) {
      renderTreePanel(els.rpBody, store, {
        onToast: toast,
        onForkNode: (node, btn) => forkConversationAt(node.id, btn),
        onOpenConversation: targetId => handle.openConversation(targetId),
        focusDelegationId,
      });
    } else if (rightTab === 'goal' && !els.rightPanel.hidden) {
      renderGoalPanel(els.rpBody, store, goalCallbacks());
    }

    const executeLandingPlan = plan => {
      if (!sc || !plan) return;
      const applyBottom = () => {
        programmaticScrollUntil = performance.now() + 200;
        sc.scrollTop = sc.scrollHeight;
        lastScrollTop = sc.scrollTop;
        stickToBottom = true;
        syncReadingProgress();
        if (stepRail) stepRail.syncActive();
      };
      if (plan.kind === 'nav') {
        stickToBottom = false;
        if (!applyPendingNavigation()) {
          applyBottom();
          startLandingHold(applyBottom);
        } else {
          lastScrollTop = sc.scrollTop;
          syncReadingProgress();
          if (stepRail) stepRail.syncActive();
        }
        return;
      }
      if (plan.kind === 'top') {
        const applyTop = () => {
          programmaticScrollUntil = performance.now() + 200;
          sc.scrollTop = 0;
          lastScrollTop = 0;
          stickToBottom = false;
          syncReadingProgress();
          if (stepRail) stepRail.syncActive();
        };
        applyTop();
        startLandingHold(applyTop);
        return;
      }
      if (plan.kind === 'node' && plan.nodeId) {
        const targetNodeId = plan.nodeId;
        const targetRowKey = resolveRowKeyForNode(tlRes ? tlRes.allRows : [], targetNodeId);
        const applyNodeLanding = () => {
          const targetRow = (targetRowKey && els.timelineList.querySelector(`:scope > .timeline-row[data-row-key="${CSS.escape(targetRowKey)}"]`))
            || (els.timelineList.querySelector(`[data-node-id="${CSS.escape(targetNodeId)}"]`)?.closest('.timeline-row'))
            || null;
          if (!targetRow) {
            applyBottom();
            return;
          }
          programmaticScrollUntil = performance.now() + 200;
          const maxScroll = Math.max(0, sc.scrollHeight - sc.clientHeight);
          const rawTop = targetRow.getBoundingClientRect().top - sc.getBoundingClientRect().top + sc.scrollTop - getTimelineTopInset();
          const clampedTop = Math.max(0, Math.min(maxScroll, Math.round(rawTop)));
          sc.scrollTop = clampedTop;
          lastScrollTop = sc.scrollTop;
          stickToBottom = (maxScroll - sc.scrollTop) <= 24;
          syncReadingProgress();
          if (stepRail) stepRail.syncActive();
        };
        applyNodeLanding();
        startLandingHold(applyNodeLanding);
        return;
      }
      applyBottom();
      startLandingHold(applyBottom);
    };

    if (isOpening && landingPlan) {
      suppressAutoFollowUntil = 0;
      executeLandingPlan(landingPlan);
    } else if (isRevalidated && landingApplyFn) {
      landingApplyFn();
    } else if (stickToBottom && performance.now() >= suppressAutoFollowUntil && reason !== 'wait_tick') {
      scheduleAutoFollow();
    }
  }

  store.subscribe(reason => {
    if (reason === 'live_activity') {
      if (liveStrip) liveStrip.sync();
      return;
    }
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
    if (store.goal && store.goal.status === 'waiting_reset') renderGoalHeaderAndBanner();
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
      recordVisibleReadProgress();
      stopLandingHold();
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
        await handle.openConversation(btn.dataset.openConv);
        workspacePanel.curDir = '';
        workspacePanel.openFile = null;
        if (!els.rightPanel.hidden) renderRightPanel();
        if (els.sidebar) els.sidebar.classList.remove('open');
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
        recordVisibleReadProgress();
        closeEmbeddedLiveTerminal();
        toast('Opening session in unified chat…');
        const res = await api('/api/v2/imported/open', { method: 'POST', body: { sourceKey: btn.dataset.openImported } });
        await store.loadConversations();
        await handle.openConversation(res.conversation.id);
        if (els.sidebar) els.sidebar.classList.remove('open');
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
  if (els.goalBtn) {
    els.goalBtn.addEventListener('click', () => {
      if (store.goal) {
        if (!els.rightPanel.hidden && rightTab === 'goal') closeRightPanel();
        else openRightPanel('goal');
      } else {
        openGoalModal('');
      }
    });
  }
  if (els.cgBtn) {
    els.cgBtn.addEventListener('click', () => {
      if (cgStudio && cgStudio.isOpen()) cgStudio.close();
      else openCgStudio();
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

  if (els.portalBackBtn) {
    els.portalBackBtn.addEventListener('click', () => {
      const proj = (store.conversation && store.conversation.projectId) || store.draftProjectId || store.selectedProjectId || '';
      if (typeof window !== 'undefined' && window.GuestPortal && typeof window.GuestPortal.open === 'function') {
        window.GuestPortal.open({ project: proj || undefined });
      } else if (v1Bridge && typeof v1Bridge.openProject === 'function' && proj) {
        v1Bridge.openProject(proj);
      }
    });
  }

  if (els.watchBtn) {
    els.watchBtn.addEventListener('click', () => {
      void toggleWatch();
    });
  }

  if (els.shareBtn) {
    els.shareBtn.addEventListener('click', () => {
      if (!store.activeConvId) return;
      if (v1Bridge && typeof v1Bridge.openShare === 'function') v1Bridge.openShare('v2:' + store.activeConvId);
    });
  }
  if (els.timelineScroll && v1Bridge && typeof v1Bridge.onV2Scroll === 'function') {
    v1Bridge.onV2Scroll(els.timelineScroll);
  }

  function syncStepDisplayMenuItem() {
    if (!els.moreMenu) return;
    const btn = els.moreMenu.querySelector('[data-action="toggle-step-display"]');
    if (!btn) return;
    const isRibbon = store.getStepDisplayMode() === 'ribbon';
    btn.textContent = isRibbon ? '✓ Tool steps: Step Ribbon' : 'Tool steps: Step Ribbon';
    btn.title = isRibbon
      ? 'Currently showing Step Ribbon (AI story). Click to switch to the previous step list.'
      : 'Currently showing previous step list. Click to switch to Step Ribbon (AI story).';
  }
  syncStepDisplayMenuItem();

  els.moreMenuBtn.addEventListener('click', e => {
    e.stopPropagation();
    const next = els.moreMenu.hidden;
    if (next) syncStepDisplayMenuItem();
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

  const onIdentityChanged = () => {
    renderHeader();
    if (mainComposer && typeof mainComposer.sync === 'function') mainComposer.sync();
  };
  window.addEventListener('chattering:identity', onIdentityChanged);

  if (els.artifactsBtn) {
    els.artifactsBtn.hidden = !(v1Bridge && typeof v1Bridge.openArtifacts === 'function');
    els.artifactsBtn.addEventListener('click', () => {
      const proj = (store.conversation && store.conversation.projectId) || store.selectedProjectId || '';
      if (v1Bridge && typeof v1Bridge.openArtifacts === 'function') {
        v1Bridge.openArtifacts(store.activeConvId ? 'v2:' + store.activeConvId : '', proj);
      }
    });
  }

  els.moreMenu.addEventListener('click', async e => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    els.moreMenu.hidden = true;
    const action = btn.dataset.action;

    if (action === 'open-goal') {
      if (store.goal) openRightPanel('goal');
      else openGoalModal('');
    } else if (action === 'open-cg-studio') {
      openCgStudio(null);
    } else if (action === 'open-cg') {
      openCgModal('');
    } else if (action === 'pick-folder') {
      await openFolderPickerModal();
    } else if (action === 'toggle-watch') {
      await toggleWatch();
    } else if (action === 'fork-conv') {
      await forkConversationAt(null);
    } else if (action === 'open-trace') {
      openTraceStudio();
    } else if (action === 'toggle-step-display') {
      const nextMode = store.getStepDisplayMode() === 'ribbon' ? 'classic' : 'ribbon';
      store.setStepDisplayMode(nextMode);
      syncStepDisplayMenuItem();
      toast(nextMode === 'ribbon' ? 'Tool steps: Step Ribbon (AI story)' : 'Tool steps: previous step list');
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
      const proj = (store.conversation && store.conversation.projectId) || store.selectedProjectId || '';
      if (v1Bridge && typeof v1Bridge.openArtifacts === 'function') v1Bridge.openArtifacts(store.activeConvId ? 'v2:' + store.activeConvId : '', proj);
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
    } else if (action === 'v1-retitle') {
      if (!store.activeConvId) return toast('Open a conversation first.');
      toast('Generating AI title…');
      try {
        const res = await api('/api/conversation/retitle', {
          method: 'POST',
          body: { id: 'v2:' + store.activeConvId },
        });
        if (res && res.title) {
          await api(`/api/v2/conversations/${encodeURIComponent(store.activeConvId)}`, {
            method: 'PATCH',
            body: { title: res.title },
          });
          toast(`Title updated: ${res.title}`);
        } else {
          toast('Could not generate title.');
        }
      } catch (err) {
        toast(err && err.message ? err.message : 'Retitle failed.');
      }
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
      const conv = store.conversation || {};
      const hdr = [
        `# ${conv.title || 'Conversation'}`,
        '',
        conv.cwd ? `- **Directory:** \`${conv.cwd}\`` : '',
        conv.projectId ? `- **Project:** ${conv.projectId}` : '',
        conv.id ? `- **Conversation:** \`v2:${conv.id}\`` : '',
        conv.createdAt ? `- **Date:** ${conv.createdAt}${conv.updatedAt && conv.updatedAt !== conv.createdAt ? ' → ' + conv.updatedAt : ''}` : '',
        '',
      ].filter(Boolean).join('\n');
      const body = store.getActivePath().map(n => {
        const who = n.kind === 'user' ? 'User' : (n.modelLabel || n.agentId || 'Assistant');
        const ts = n.createdAt ? ` · ${n.createdAt}` : '';
        const chunks = [`## ${who}${ts}`];
        if (Array.isArray(n.parts) && n.parts.length) {
          const labels = n.parts.map(p => p && (p.path || p.label || p.kind)).filter(Boolean);
          if (labels.length) chunks.push(`*Attachments: ${labels.join(', ')}*`);
        }
        if (Array.isArray(n.blocks) && n.blocks.length) {
          const toolLines = n.blocks
            .filter(b => b && b.kind === 'tool')
            .map(b => `- \`${b.name || 'tool'}\`${b.summary ? `: ${String(b.summary).slice(0, 140)}` : ''}`);
          if (toolLines.length) chunks.push(`<details><summary>${toolLines.length} tool step${toolLines.length === 1 ? '' : 's'}</summary>\n\n${toolLines.join('\n')}\n</details>`);
        }
        if (n.text) chunks.push(n.text);
        return chunks.join('\n\n');
      }).join('\n\n---\n\n');
      const md = `${hdr}\n---\n\n${body}\n`;
      navigator.clipboard?.writeText(md).catch(() => {});
      toast('Copied lossless Markdown with provenance.');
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
      const title = (store.conversation && store.conversation.title) || 'this conversation';
      if (typeof window.confirm === 'function' && !window.confirm(`Delete "${title}"? This removes it permanently.`)) {
        return;
      }
      const deletedId = store.activeConvId;
      clearComposerDraft(deletedId);
      if (v1Bridge && typeof v1Bridge.cancelSpeechFor === 'function') {
        v1Bridge.cancelSpeechFor('v2:' + deletedId);
      }
      await api(`/api/v2/conversations/${encodeURIComponent(deletedId)}`, { method: 'DELETE' });
      toast('Conversation deleted.');
      if (v1Bridge && typeof v1Bridge.onConversationDeleted === 'function') {
        v1Bridge.onConversationDeleted('v2:' + deletedId);
      }
    }
  });

  const onKeyDown = e => {
    if (destroyed) return;
    if (e.key === 'Escape') {
      if (handle.handleBack()) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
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
        e.stopPropagation();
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
    setStepDisplayMode(mode) {
      const next = store.setStepDisplayMode(mode);
      syncStepDisplayMenuItem();
      return next;
    },
    syncStepDisplayDefault(enabled) {
      store.syncStepDisplayDefault(enabled);
      syncStepDisplayMenuItem();
    },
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
    openGoalModal,
    openGoalLedger: () => openRightPanel('goal'),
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
    async openConversation(id, { scroll = null, query = '', prevReadAt = 0, wasUnread = false } = {}) {
      const switching = Boolean(id && id !== activeDraftKey);
      if (store.activeConvId && store.activeConvId !== id) {
        recordVisibleReadProgress();
      }
      stopLandingHold();
      saveComposerDraft();
      if (switching) {
        switchingConversation = true;
        if (v1Bridge && typeof v1Bridge.syncSpeech === 'function') v1Bridge.syncSpeech({ restoreValue: false });
      }
      try {
        await closeEmbeddedLiveTerminal();
        pendingScrollTarget = scroll || null;
        activeHighlightQuery = String(query || '').trim();
        let effReadAt = Number(prevReadAt) || 0;
        let effUnread = Boolean(wasUnread || scroll === 'reply');
        if (!effReadAt && !effUnread && id && v1Bridge && typeof v1Bridge.getReadWatermark === 'function') {
          try {
            const wm = v1Bridge.getReadWatermark('v2:' + id);
            if (wm) {
              effReadAt = Number(wm.readAt) || 0;
              effUnread = Boolean(wm.unread);
            }
          } catch {}
        }
        pendingPrevReadAt = effReadAt;
        pendingWasUnread = effUnread;
        activeHitIdx = 0;
        syncHeadFloatingMode();
        setHeaderHidden(false);
        const snap = await store.openConversation(id);
        if (!snap || destroyed || store.activeConvId !== id) return snap;
        mainComposer.clearBranchMode();
        mainComposer.setProjectMemory(null);
        restoreComposerDraft(id);
        const hasNodes = Boolean(store.getActivePath().length > 0);
        const hasSavedDraft = Boolean(mainComposer.el && mainComposer.el.input && mainComposer.el.input.value.trim())
          || Boolean(mainComposer.parts && mainComposer.parts.some(p => p && p.kind !== 'project-memory'))
          || Boolean(mainComposer.images && mainComposer.images.length);
        setComposerTucked(Boolean(getAutoTuckEnabled() && hasNodes && !hasSavedDraft), { manual: true });
        if (snap.conversation && snap.conversation.cwd) {
          refreshResolvedWorkspace(snap.conversation.cwd).catch(() => {});
        }
        if (v1Bridge && typeof v1Bridge.hydrateContext === 'function') {
          v1Bridge.hydrateContext('v2:' + id);
        }
        if (typeof onConvChanged === 'function') onConvChanged(id, (snap.conversation && snap.conversation.meta && snap.conversation.meta.v1Key) || null);
        if (v1Bridge && typeof v1Bridge.syncPeople === 'function') v1Bridge.syncPeople();
        if (traceStudio && traceStudio.isOpen()) {
          traceStudio.open({ convId: id, title: (snap.conversation && snap.conversation.title) || 'Conversation' });
        }
        return snap;
      } finally {
        switchingConversation = false;
        if (!destroyed && v1Bridge && typeof v1Bridge.syncSpeech === 'function') {
          v1Bridge.syncSpeech({ restoreValue: true });
        }
      }
    },
    async openV1Key(key, { scroll = null, query = '', prevReadAt = 0, wasUnread = false } = {}) {
      if (store.activeConvId) {
        recordVisibleReadProgress();
      }
      stopLandingHold();
      saveComposerDraft();
      switchingConversation = true;
      if (v1Bridge && typeof v1Bridge.syncSpeech === 'function') v1Bridge.syncSpeech({ restoreValue: false });
      try {
        await closeEmbeddedLiveTerminal();
        pendingScrollTarget = scroll || null;
        activeHighlightQuery = String(query || '').trim();
        let effReadAt = Number(prevReadAt) || 0;
        let effUnread = Boolean(wasUnread || scroll === 'reply');
        if (!effReadAt && !effUnread && key && v1Bridge && typeof v1Bridge.getReadWatermark === 'function') {
          try {
            const wm = v1Bridge.getReadWatermark(key);
            if (wm) {
              effReadAt = Number(wm.readAt) || 0;
              effUnread = Boolean(wm.unread);
            }
          } catch {}
        }
        pendingPrevReadAt = effReadAt;
        pendingWasUnread = effUnread;
        activeHitIdx = 0;
        syncHeadFloatingMode();
        setHeaderHidden(false);
        const snap = await store.openV1Key(key);
        if (!snap || !snap.conversation || destroyed || store.activeConvId !== snap.conversation.id) return snap;
        mainComposer.clearBranchMode();
        mainComposer.setProjectMemory(null);
        restoreComposerDraft(snap.conversation.id);
        const hasNodes = Boolean(store.getActivePath().length > 0);
        const hasSavedDraft = Boolean(mainComposer.el && mainComposer.el.input && mainComposer.el.input.value.trim())
          || Boolean(mainComposer.parts && mainComposer.parts.some(p => p && p.kind !== 'project-memory'))
          || Boolean(mainComposer.images && mainComposer.images.length);
        setComposerTucked(Boolean(getAutoTuckEnabled() && hasNodes && !hasSavedDraft), { manual: true });
        if (snap.conversation.cwd) {
          refreshResolvedWorkspace(snap.conversation.cwd).catch(() => {});
        }
        if (v1Bridge && typeof v1Bridge.hydrateContext === 'function') {
          v1Bridge.hydrateContext('v2:' + snap.conversation.id);
        }
        if (typeof onConvChanged === 'function') {
          onConvChanged(snap.conversation.id, key);
        }
        if (v1Bridge && typeof v1Bridge.syncPeople === 'function') v1Bridge.syncPeople();
        if (traceStudio && traceStudio.isOpen()) {
          traceStudio.open({ convId: snap.conversation.id, title: snap.conversation.title || 'Conversation' });
        }
        return snap;
      } finally {
        switchingConversation = false;
        if (!destroyed && v1Bridge && typeof v1Bridge.syncSpeech === 'function') {
          v1Bridge.syncSpeech({ restoreValue: true });
        }
      }
    },
    async startDraft({ cwd = '', projectId = '', area = '', text = '', parts = [], images = [], group = '', restoreDraft: wantRestore = false, createdSetup: setupInfo = null } = {}) {
      if (store.activeConvId) recordVisibleReadProgress();
      stopLandingHold();
      if (activeDraftKey && activeDraftKey !== 'draft') saveComposerDraft();
      switchingConversation = true;
      if (v1Bridge && typeof v1Bridge.syncSpeech === 'function') v1Bridge.syncSpeech({ restoreValue: false });
      try {
        await closeEmbeddedLiveTerminal();
        if (traceStudio && traceStudio.isOpen()) traceStudio.close();
        pendingScrollTarget = null;
        activeHighlightQuery = '';
        pendingPrevReadAt = 0;
        pendingWasUnread = false;
        pendingGroupId = group || '';
        activeSetupBanner = setupInfo || null;
        let resolvedProj = projectId || '';
        let resolvedArea = area || '';
        if (cwd && (!resolvedProj || !resolvedArea)) {
          const info = await refreshResolvedWorkspace(cwd, { force: true });
          if (info) {
            if (!resolvedProj && info.project) resolvedProj = info.project;
            if (!resolvedArea && info.area) resolvedArea = info.area;
          }
        }
        store.startBlankDraft({ cwd, projectId: resolvedProj, area: resolvedArea });
        syncHeadFloatingMode();
        setHeaderHidden(false);
        setComposerTucked(false);
        activeDraftKey = 'draft';
        mainComposer.clearBranchMode();
        mainComposer.clearAttachments();
        if (typeof onConvChanged === 'function') onConvChanged(null, null);
        if (v1Bridge && typeof v1Bridge.syncPeople === 'function') v1Bridge.syncPeople();
        await clipProjectMemoryForCwd(cwd, resolvedProj, resolvedArea);
        if (v1Bridge && typeof v1Bridge.hydrateContext === 'function') {
          v1Bridge.hydrateContext('v2:draft');
        }
        const savedDraft = (!text && !(parts && parts.length)) ? readDraftMap().draft : null;
        const canRestoreSavedDraft = Boolean(savedDraft) && (
          wantRestore || (!cwd && !savedDraft.cwd) || (cwd && (!savedDraft.cwd || savedDraft.cwd === cwd))
        );
        if (canRestoreSavedDraft) {
          restoreComposerDraft('draft');
        } else {
          if (Array.isArray(parts)) {
            for (const p of parts) mainComposer.addPart(p);
          }
          mainComposer.setText(text || '');
        }
        if (Array.isArray(images)) {
          for (const img of images) mainComposer.addImageData(img);
        }
        renderHeader();
        if (!isCoarsePointer()) mainComposer.focus();
      } finally {
        switchingConversation = false;
        if (!destroyed && v1Bridge && typeof v1Bridge.syncSpeech === 'function') {
          v1Bridge.syncSpeech({ restoreValue: true });
        }
      }
    },
    openComputeGraphStudio: openCgStudio,
    openComputeGraphModal: openCgModal,
    setComposerTucked,
    isComposerTucked: () => composerTucked,
    getAutoTuck: getAutoTuckEnabled,
    setAutoTuck: setAutoTuckEnabled,
    stepRail,
    destroy() {
      recordVisibleReadProgress();
      stopLandingHold();
      saveComposerDraft();
      destroyed = true;
      switchingConversation = false;
      if (embedded && typeof document !== 'undefined' && document.body) {
        document.body.classList.remove('v2-head-hidden');
      }
      if (typeof window !== 'undefined') window.removeEventListener('chattering:composer-autotuck', onAutoTuckEvent);
      if (foldWideTouchMq && typeof foldWideTouchMq.removeEventListener === 'function') {
        foldWideTouchMq.removeEventListener('change', onAutoTuckEvent);
      }
      clearInterval(waitTimer);
      clearTimeout(searchTimer);
      clearTimeout(readMarkTimer);
      if (followRaf) { cancelAnimationFrame(followRaf); followRaf = 0; }
      if (dockObserver) { try { dockObserver.disconnect(); } catch {} dockObserver = null; }
      if (stepRail) stepRail.dispose();
      if (traceStudio) traceStudio.dispose();
      if (cgStudio) cgStudio.destroy();
      closeModal();
      closeEmbeddedLiveTerminal();
      document.removeEventListener('click', onDocClick);
      document.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('chattering:identity', onIdentityChanged);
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
      if (v1Bridge && typeof v1Bridge.syncSpeech === 'function') {
        v1Bridge.syncSpeech({ restoreValue: false });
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
      await handle.openV1Key(v1Key, { scroll: scrollTarget, query: highlightQuery, prevReadAt, wasUnread }).catch(err => toast(err.message));
    } else if (convId) {
      await handle.openConversation(convId, { scroll: scrollTarget, query: highlightQuery, prevReadAt, wasUnread }).catch(err => toast(err.message));
    } else if (restoreDraft || draftCwd || draftProjectId || draftArea || draftText || (draftParts && draftParts.length) || (draftImages && draftImages.length) || draftGroup || createdSetup) {
      await handle.startDraft({
        cwd: draftCwd,
        projectId: draftProjectId,
        area: draftArea,
        text: draftText,
        parts: draftParts,
        images: draftImages,
        group: draftGroup,
        restoreDraft,
        createdSetup,
      });
    } else {
      await bootPromise;
      const savedDraft = readDraftMap().draft;
      if (!destroyed && savedDraft && !savedDraft.cwd) restoreComposerDraft('draft');
      if (!destroyed && v1Bridge && typeof v1Bridge.syncSpeech === 'function') {
        v1Bridge.syncSpeech({ restoreValue: true });
      }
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
