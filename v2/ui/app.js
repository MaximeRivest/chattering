// Chattering v2 App Bootstrap — supports BOTH:
//   1. Embedded inside v1's full app shell (`mountV2Chat(containerEl, opts)`)
//      keeping Voice/Frog/Reading/Ink/Artifacts/Settings/Accounts intact!
//   2. Standalone mode (`v2/ui/index.html` via `./chattering-v2`)

import { Store, api } from './state.js';
import { esc, setMarkdownRenderer } from './markdown.js';
import { ComposerController } from './composer.js';
import { renderTimeline, bindTimelineEvents } from './timeline.js';
import { renderTreePanel } from './tree-drawer.js';
import { WorkspacePanel } from './workspace-panel.js';

const THEMES = ['light', 'dark', 'eink'];

function buildEmbeddedHtml() {
  return `
    <div class="v2-chat-root v2-embedded">
      <div class="app-shell" data-v2="appShell">
        <aside class="sidebar" data-v2="sidebar" aria-label="Conversations and projects">
          <div class="sb-top">
            <div class="brand">
              <span class="brand-dot" aria-hidden="true"></span>
              <span class="brand-name">Unified Chat</span>
              <span class="brand-tag">v2</span>
            </div>
            <div class="sb-top-actions">
              <button type="button" class="ghost-btn" data-v2="classicBtn" title="Switch back to Chattering classic chat view">Classic</button>
              <button type="button" class="icon-btn mobile-only" data-v2="closeSidebarBtn" aria-label="Close sidebar">✕</button>
            </div>
          </div>
          <div class="sb-primary">
            <button type="button" class="btn-primary btn-full" data-v2="newChatBtn">+ New chat</button>
            <div class="sb-search-wrap">
              <input type="search" data-v2="searchInput" class="sb-search" placeholder="Search all chats…" autocomplete="off" aria-label="Search conversations" />
            </div>
          </div>
          <div class="sb-scroll">
            <section class="sb-section" data-v2="projectsSection">
              <div class="sb-section-hdr">
                <span>Projects</span>
                <button type="button" class="text-btn" data-v2="clearProjectFilter" hidden>Show all</button>
              </div>
              <div class="sb-projects" data-v2="projectsList"></div>
            </section>
            <section class="sb-section">
              <div class="sb-section-hdr">
                <span data-v2="convListTitle">Conversations</span>
                <span class="sb-count" data-v2="convCount">0</span>
              </div>
              <div class="sb-list" data-v2="conversationsList"></div>
            </section>
            <section class="sb-section">
              <details data-v2="importedDetails">
                <summary class="sb-section-hdr sb-summary">
                  <span>All past sessions</span>
                  <span class="sb-count" data-v2="importedCount">0</span>
                </summary>
                <div class="sb-imported-tools">
                  <button type="button" class="text-btn" data-v2="rescanImportedBtn">Rescan folders</button>
                </div>
                <div class="sb-list" data-v2="importedList"></div>
              </details>
            </section>
          </div>
          <div class="sb-footer">
            <span class="conn-pill" data-v2="connStatus"><span class="dot"></span>Connecting…</span>
          </div>
        </aside>

        <main class="main-col" data-v2="mainCol">
          <header class="conv-header" data-v2="convHeader">
            <div class="hdr-left">
              <button type="button" class="icon-btn mobile-only" data-v2="openSidebarBtn" aria-label="Open sidebar">☰</button>
              <input type="text" class="conv-title-input" data-v2="convTitleInput" value="New conversation" aria-label="Conversation title" />
              <span class="folder-badge" data-v2="folderBadge" title="Workspace folder"></span>
            </div>
            <div class="hdr-right">
              <button type="button" class="ghost-btn" data-v2="toggleTreeBtn" title="Conversation branches and tree (Shift+T)">⑂ Tree</button>
              <button type="button" class="ghost-btn" data-v2="toggleFilesBtn" title="Open workspace files beside chat (Ctrl+B)">◫ Files</button>
              <div class="menu-wrap">
                <button type="button" class="icon-btn" data-v2="moreMenuBtn" aria-label="More conversation actions" aria-haspopup="true" aria-expanded="false">⋯</button>
                <div class="popover-menu" data-v2="moreMenu" hidden>
                  <button type="button" data-action="git-diff">Inspect git changes</button>
                  <button type="button" data-action="compact-conv">Compact conversation (/compact)</button>
                  <button type="button" data-action="export-md">Copy conversation as Markdown</button>
                  <button type="button" data-action="refresh-agents">Refresh AI models &amp; quotas</button>
                  <hr />
                  <button type="button" data-action="live-terminal">Open in agent’s own screen (embedded)</button>
                  <button type="button" data-action="raw-terminal">Fallback: raw terminal command…</button>
                  <button type="button" data-action="classic-view">Switch to classic chat view</button>
                  <button type="button" data-action="delete-conv" class="danger-item">Delete conversation</button>
                </div>
              </div>
            </div>
          </header>

          <div class="v2-live-term-dock" data-v2="liveTermDock" hidden></div>

          <section class="timeline-scroll" data-v2="timelineScroll" aria-label="Conversation timeline">
            <div class="timeline-inner" data-v2="timelineInner">
              <div class="empty-welcome" data-v2="emptyWelcome">
                <h1>One chat. Every AI.</h1>
                <p class="welcome-sub">Start typing below. Pick one AI or check several to compare side by side. Switch models mid-conversation anytime without losing your thread.</p>
                <div class="welcome-hints">
                  <div class="hint-card">
                    <strong>Project memory everywhere</strong>
                    <span>Pick a project in the sidebar and its memory clips on automatically for any AI — Antigravity, Claude, Codex, Pi, or Muse.</span>
                  </div>
                  <div class="hint-card">
                    <strong>Clickable approvals &amp; own-screen fallback</strong>
                    <span>Approve Claude Code or Codex right in chat, or pop open any agent’s interactive screen in one click.</span>
                  </div>
                  <div class="hint-card">
                    <strong>Full Chattering workspace</strong>
                    <span>Prompt modes, dictation, Context Finder, Artifacts, Mermaid, and scientific paper cards all work right here.</span>
                  </div>
                </div>
              </div>
              <div class="timeline-list" data-v2="timelineList"></div>
              <div class="queue-area" data-v2="queueArea" hidden></div>
            </div>
          </section>

          <div class="composer-dock" data-v2="mainComposerHost"></div>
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
    folderBadge: q('folderBadge'),
    toggleTreeBtn: q('toggleTreeBtn'),
    toggleFilesBtn: q('toggleFilesBtn'),
    moreMenuBtn: q('moreMenuBtn'),
    moreMenu: q('moreMenu'),
    liveTermDock: q('liveTermDock'),
    timelineScroll: q('timelineScroll'),
    emptyWelcome: q('emptyWelcome'),
    timelineList: q('timelineList'),
    queueArea: q('queueArea'),
    mainComposerHost: q('mainComposerHost'),
    rightPanel: q('rightPanel'),
    rpBody: q('rpBody'),
    closeRightPanelBtn: q('closeRightPanelBtn'),
    modalBackdrop: q('modalBackdrop'),
    modalCard: q('modalCard'),
    toastHost: q('toastHost'),
  };

  if (v1Bridge && typeof v1Bridge.renderMarkdown === 'function') {
    setMarkdownRenderer(v1Bridge.renderMarkdown);
  }

  const store = new Store({ wsPath });
  let rightTab = 'files';
  let searchQuery = '';
  let searchResults = null;
  let modalCleanup = null;
  let activeLiveTermKey = null;
  let destroyed = false;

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

  function closeEmbeddedLiveTerminal() {
    if (activeLiveTermKey && v1Bridge && v1Bridge.liveTerminal) {
      try {
        api('/api/live-terminal/stop', { method: 'POST', body: { id: activeLiveTermKey, back: true } }).catch(() => {});
      } catch {}
    }
    activeLiveTermKey = null;
    if (els.liveTermDock) {
      els.liveTermDock.hidden = true;
      els.liveTermDock.innerHTML = '';
    }
  }

  const mainComposer = new ComposerController(els.mainComposerHost, store, {
    onToast: toast,
    wireSpeech: v1Bridge && v1Bridge.wireSpeech ? v1Bridge.wireSpeech : null,
    onOpenContext: v1Bridge && v1Bridge.openContext
      ? () => v1Bridge.openContext({ key: 'v2:' + (store.activeConvId || 'draft') })
      : null,
    onOpenLiveTerminal: v1Bridge && v1Bridge.liveTerminal ? () => openEmbeddedLiveTerminal() : null,
    onInspectPart: part => {
      openModal(`
        <div class="modal-hdr">
          <h2>${esc(part.label || 'Attached context')}</h2>
          <button type="button" class="icon-btn" data-close-modal>✕</button>
        </div>
        <div class="modal-pre">${esc(part.text || '')}</div>
      `);
    },
    onSubmitted: (_res, id) => {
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
  });

  bindTimelineEvents(els.timelineList, els.queueArea);

  async function clipProjectMemoryForCwd(cwd) {
    if (!cwd) { mainComposer.setProjectMemory(null); return; }
    try {
      const res = await api(`/api/v2/projects/memory?cwd=${encodeURIComponent(cwd)}`);
      mainComposer.setProjectMemory(res.memory || null);
    } catch {
      mainComposer.setProjectMemory(null);
    }
  }

  function renderSidebar() {
    els.clearProjectFilter.hidden = !store.selectedProjectId;
    els.projectsList.innerHTML = store.projects.slice(0, 18).map(p => `
      <button type="button" class="proj-chip ${store.selectedProjectId === p.id ? 'active' : ''}"
              data-proj-id="${esc(p.id)}" data-proj-path="${esc(p.path)}"
              title="${esc(p.path)}${p.hasMemory ? ' · has project memory' : ''}">
        ${p.hasMemory ? '<span class="proj-mem-dot" aria-hidden="true"></span>' : ''}
        <span>${esc(p.name)}</span>
      </button>
    `).join('');

    const list = searchResults ? searchResults.conversations : store.conversations;
    els.convListTitle.textContent = searchResults
      ? 'Search results'
      : store.selectedProjectId
        ? `Chats · ${store.selectedProjectId}`
        : 'Conversations';
    els.convCount.textContent = String(list.length);

    els.conversationsList.innerHTML = list.map(c => `
      <button type="button" class="sb-item ${store.activeConvId === c.id ? 'active' : ''}" data-open-conv="${esc(c.id)}">
        <div class="sb-item-row">
          <span class="sb-item-title">${esc(c.title)}</span>
          ${c.pendingApprovals ? `<span class="sb-badge-apr">${c.pendingApprovals} OK</span>` : c.activeRuns ? '<span class="sb-badge-run" title="Running"></span>' : ''}
        </div>
        <div class="sb-item-meta">
          ${c.projectId ? `<span>${esc(c.projectId)}</span>` : ''}
          ${c.snippet ? `<span>${esc(c.snippet)}</span>` : ''}
        </div>
      </button>
    `).join('') || `<div style="font-size:12.5px;color:var(--text-faint);padding:6px">No conversations yet.</div>`;

    const imp = searchResults ? searchResults.imported : store.imported;
    els.importedCount.textContent = String(imp.length);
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

  function renderHeader() {
    const conv = store.conversation;
    els.convTitleInput.value = conv ? conv.title : 'New conversation';
    els.convTitleInput.disabled = !conv;
    const cwd = (conv && conv.cwd) || store.draftCwd || '';
    els.folderBadge.textContent = cwd ? cwd.replace(/^\/home\/[^/]+/, '~') : '';
  }

  function renderConnStatus() {
    els.connStatus.className = 'conn-pill ' + store.wsState;
    els.connStatus.innerHTML = `<span class="dot"></span>${
      store.wsState === 'live' ? 'Live sync connected' : store.wsState === 'connecting' ? 'Connecting…' : 'Offline — reconnecting…'
    }`;
  }

  function renderRightPanel() {
    if (els.rightPanel.hidden) return;
    for (const t of els.rightPanel.querySelectorAll('.rp-tab')) {
      t.classList.toggle('active', t.dataset.tab === rightTab);
    }
    if (rightTab === 'files') workspacePanel.renderFiles();
    else if (rightTab === 'diff') workspacePanel.renderDiff();
    else if (rightTab === 'tree') renderTreePanel(els.rpBody, store, { onToast: toast });
  }

  function openRightPanel(tab) {
    rightTab = tab;
    els.rightPanel.hidden = false;
    els.toggleTreeBtn.classList.toggle('active', tab === 'tree');
    els.toggleFilesBtn.classList.toggle('active', tab === 'files' || tab === 'diff');
    renderRightPanel();
  }

  function closeRightPanel() {
    els.rightPanel.hidden = true;
    els.toggleTreeBtn.classList.remove('active');
    els.toggleFilesBtn.classList.remove('active');
  }

  function renderAll(reason) {
    if (destroyed) return;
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
      onToast: toast,
      onNodeRendered: (el, cwd) => {
        if (v1Bridge && typeof v1Bridge.onNodeRendered === 'function') {
          v1Bridge.onNodeRendered(el, cwd);
        }
      },
      onEditTurn: node => {
        mainComposer.setBranchMode(node.parentId || '', 'Editing earlier message (original stays saved in Tree)', node.text);
      },
      onBranchFrom: node => {
        mainComposer.setBranchMode(node.id, 'Branching from earlier turn', '');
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

    if (rightTab === 'tree' && !els.rightPanel.hidden) {
      renderTreePanel(els.rpBody, store, { onToast: toast });
    }

    if (nearBottom || reason === 'conversation_opened') {
      requestAnimationFrame(() => { sc.scrollTop = sc.scrollHeight; });
    }
  }

  store.subscribe(reason => renderAll(reason));

  // Lightweight 1s tick ONLY while waiting for first word so elapsed time & "Ask again" update smoothly.
  const waitTimer = setInterval(() => {
    if (destroyed) return;
    let hasWaiting = false;
    for (const n of store.nodes.values()) {
      if (n.status === 'running' && !n.text && (!n.blocks || !n.blocks.length)) {
        hasWaiting = true;
        break;
      }
    }
    if (hasWaiting) renderAll('wait_tick');
  }, 1000);

  // ---- Interactions ----
  els.openSidebarBtn.addEventListener('click', () => els.sidebar.classList.add('open'));
  els.closeSidebarBtn.addEventListener('click', () => els.sidebar.classList.remove('open'));

  els.newChatBtn.addEventListener('click', async () => {
    closeEmbeddedLiveTerminal();
    const proj = store.selectedProjectId ? store.projects.find(p => p.id === store.selectedProjectId) : null;
    store.startBlankDraft({ cwd: proj ? proj.path : '', projectId: proj ? proj.id : '' });
    mainComposer.clearBranchMode();
    await clipProjectMemoryForCwd(proj ? proj.path : '');
    els.sidebar.classList.remove('open');
    if (typeof onConvChanged === 'function') onConvChanged(null);
    mainComposer.focus();
  });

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
        await clipProjectMemoryForCwd(ppath);
      }
      workspacePanel.curDir = '';
      workspacePanel.openFile = null;
      if (!els.rightPanel.hidden && rightTab === 'files') workspacePanel.renderFiles();
    }
  });

  els.clearProjectFilter.addEventListener('click', async () => {
    store.selectedProjectId = null;
    await store.loadConversations();
  });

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
      els.sidebar.classList.remove('open');
      if (typeof onConvChanged === 'function') onConvChanged(btn.dataset.openConv);
    } catch (err) {
      toast(err.message);
    }
  });

  els.importedList.addEventListener('click', async e => {
    const btn = e.target.closest('[data-open-imported]');
    if (!btn) return;
    try {
      closeEmbeddedLiveTerminal();
      toast('Opening session in unified chat…');
      const res = await api('/api/v2/imported/open', { method: 'POST', body: { sourceKey: btn.dataset.openImported } });
      await store.loadConversations();
      await store.openConversation(res.conversation.id);
      els.sidebar.classList.remove('open');
      if (typeof onConvChanged === 'function') onConvChanged(res.conversation.id);
    } catch (err) {
      toast(err.message);
    }
  });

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

  let searchTimer = null;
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

  els.toggleTreeBtn.addEventListener('click', () => {
    if (!els.rightPanel.hidden && rightTab === 'tree') closeRightPanel();
    else openRightPanel('tree');
  });
  els.toggleFilesBtn.addEventListener('click', () => {
    if (!els.rightPanel.hidden && rightTab === 'files') closeRightPanel();
    else openRightPanel('files');
  });
  els.closeRightPanelBtn.addEventListener('click', closeRightPanel);
  els.rightPanel.querySelector('.rp-tabs').addEventListener('click', e => {
    const tab = e.target.closest('[data-tab]');
    if (!tab) return;
    openRightPanel(tab.dataset.tab);
  });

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

    if (action === 'git-diff') {
      openRightPanel('diff');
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
    if (e.key === 'Escape' && !els.modalBackdrop.hidden) closeModal();
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b') {
      e.preventDefault();
      if (!els.rightPanel.hidden && rightTab === 'files') closeRightPanel();
      else openRightPanel('files');
    }
    if (e.shiftKey && e.key === 'T' && document.activeElement.tagName !== 'TEXTAREA' && document.activeElement.tagName !== 'INPUT') {
      e.preventDefault();
      if (!els.rightPanel.hidden && rightTab === 'tree') closeRightPanel();
      else openRightPanel('tree');
    }
  };
  document.addEventListener('keydown', onKeyDown);

  const handle = {
    store,
    mainComposer,
    openRightPanel,
    workspacePanel,
    async openConversation(id) {
      closeEmbeddedLiveTerminal();
      await store.openConversation(id);
      mainComposer.clearBranchMode();
      mainComposer.setProjectMemory(null);
    },
    async openV1Key(key) {
      closeEmbeddedLiveTerminal();
      const snap = await store.openV1Key(key);
      if (snap && snap.conversation && typeof onConvChanged === 'function') {
        onConvChanged(snap.conversation.id);
      }
      return snap;
    },
    async startDraft({ cwd = '', projectId = '' } = {}) {
      closeEmbeddedLiveTerminal();
      store.startBlankDraft({ cwd, projectId });
      mainComposer.clearBranchMode();
      await clipProjectMemoryForCwd(cwd);
      mainComposer.focus();
    },
    destroy() {
      destroyed = true;
      clearInterval(waitTimer);
      clearTimeout(searchTimer);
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

  store.bootstrap().then(async () => {
    if (destroyed) return;
    if (v1Key) {
      await handle.openV1Key(v1Key).catch(err => toast(err.message));
    } else if (convId) {
      await handle.openConversation(convId).catch(err => toast(err.message));
    } else if (draftCwd || draftProjectId) {
      await handle.startDraft({ cwd: draftCwd, projectId: draftProjectId });
    } else {
      mainComposer.focus();
    }
  });

  return handle;
}

// Standalone auto-mount (when loaded via `v2/ui/index.html`)
if (typeof document !== 'undefined' && document.getElementById('appShell')) {
  mountV2Chat(document.body, { embedded: false, wsPath: '/ws' });
}
