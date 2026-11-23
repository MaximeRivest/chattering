// Chattering v2 App Bootstrap — wires Sidebar, Single Timeline, ONE Reusable
// Composer, Workspace Panel, Tree Drawer, Theme Switcher, and Modals.

import { Store, api } from './state.js';
import { esc } from './markdown.js';
import { ComposerController } from './composer.js';
import { renderTimeline, bindTimelineEvents } from './timeline.js';
import { renderTreePanel } from './tree-drawer.js';
import { WorkspacePanel } from './workspace-panel.js';

const THEMES = ['light', 'dark', 'eink'];
const store = new Store();

const $ = id => document.getElementById(id);

const els = {
  sidebar: $('sidebar'),
  openSidebarBtn: $('openSidebarBtn'),
  closeSidebarBtn: $('closeSidebarBtn'),
  themeToggle: $('themeToggle'),
  newChatBtn: $('newChatBtn'),
  searchInput: $('searchInput'),
  projectsList: $('projectsList'),
  clearProjectFilter: $('clearProjectFilter'),
  convListTitle: $('convListTitle'),
  convCount: $('convCount'),
  conversationsList: $('conversationsList'),
  importedCount: $('importedCount'),
  importedList: $('importedList'),
  rescanImportedBtn: $('rescanImportedBtn'),
  connStatus: $('connStatus'),
  convTitleInput: $('convTitleInput'),
  folderBadge: $('folderBadge'),
  toggleTreeBtn: $('toggleTreeBtn'),
  toggleFilesBtn: $('toggleFilesBtn'),
  moreMenuBtn: $('moreMenuBtn'),
  moreMenu: $('moreMenu'),
  timelineScroll: $('timelineScroll'),
  emptyWelcome: $('emptyWelcome'),
  timelineList: $('timelineList'),
  queueArea: $('queueArea'),
  mainComposerHost: $('mainComposerHost'),
  rightPanel: $('rightPanel'),
  rpBody: $('rpBody'),
  closeRightPanelBtn: $('closeRightPanelBtn'),
  modalBackdrop: $('modalBackdrop'),
  modalCard: $('modalCard'),
  toastHost: $('toastHost'),
};

let rightTab = 'files'; // files | diff | tree
let searchQuery = '';
let searchResults = null;
let modalCleanup = null;

function toast(msg) {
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
  els.modalBackdrop.hidden = true;
  els.modalCard.innerHTML = '';
}

els.modalBackdrop.addEventListener('click', e => {
  if (e.target === els.modalBackdrop || e.target.closest('[data-close-modal]')) closeModal();
});

// ---- Theme ----
function applyTheme(theme) {
  const t = THEMES.includes(theme) ? theme : 'light';
  document.documentElement.dataset.theme = t;
  localStorage.setItem('ch2_theme', t);
  els.themeToggle.title = `Theme: ${t} (click to switch Light / Dark / E-Ink)`;
}
applyTheme(localStorage.getItem('ch2_theme') || 'light');
els.themeToggle.addEventListener('click', () => {
  const cur = document.documentElement.dataset.theme || 'light';
  applyTheme(THEMES[(THEMES.indexOf(cur) + 1) % THEMES.length]);
});

// ---- ONE Reusable Main Composer ----
const mainComposer = new ComposerController(els.mainComposerHost, store, {
  onToast: toast,
  onInspectPart: part => {
    openModal(`
      <div class="modal-hdr">
        <h2>${esc(part.label || 'Attached context')}</h2>
        <button type="button" class="icon-btn" data-close-modal>✕</button>
      </div>
      <div class="modal-pre">${esc(part.text || '')}</div>
    `);
  },
  onSubmitted: () => {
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

// ---- Project Memory auto-clip for EVERY AI ----
async function clipProjectMemoryForCwd(cwd) {
  if (!cwd) { mainComposer.setProjectMemory(null); return; }
  try {
    const res = await api(`/api/v2/projects/memory?cwd=${encodeURIComponent(cwd)}`);
    mainComposer.setProjectMemory(res.memory || null);
  } catch {
    mainComposer.setProjectMemory(null);
  }
}

// ---- Renderers ----
function renderSidebar() {
  // Projects
  els.clearProjectFilter.hidden = !store.selectedProjectId;
  els.projectsList.innerHTML = store.projects.slice(0, 18).map(p => `
    <button type="button" class="proj-chip ${store.selectedProjectId === p.id ? 'active' : ''}"
            data-proj-id="${esc(p.id)}" data-proj-path="${esc(p.path)}"
            title="${esc(p.path)}${p.hasMemory ? ' · has project memory' : ''}">
      ${p.hasMemory ? '<span class="proj-mem-dot" aria-hidden="true"></span>' : ''}
      <span>${esc(p.name)}</span>
    </button>
  `).join('');

  // Conversations (or search hits)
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

  // Past v1 history
  const imp = searchResults ? searchResults.imported : store.imported;
  els.importedCount.textContent = String(imp.length);
  els.importedList.innerHTML = imp.slice(0, 40).map(item => `
    <button type="button" class="sb-item" data-open-imported="${esc(item.sourceKey)}">
      <div class="sb-item-row">
        <span class="sb-item-title">${esc(item.title)}</span>
        <span class="agent-pill">${esc(item.harness)}</span>
      </div>
      <div class="sb-item-meta">
        ${item.projectId ? `<span>${esc(item.projectId)}</span>` : ''}
      </div>
    </button>
  `).join('') || `<div style="font-size:12px;color:var(--text-faint);padding:4px">No past v1 sessions indexed yet.</div>`;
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
    onEditTurn: node => {
      mainComposer.setBranchMode(node.parentId || '', 'Editing earlier message (original stays saved in Tree)', node.text);
    },
    onBranchFrom: node => {
      mainComposer.setBranchMode(node.id, `Branching from earlier turn`, '');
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

// ---- Interactions ----
els.openSidebarBtn.addEventListener('click', () => els.sidebar.classList.add('open'));
els.closeSidebarBtn.addEventListener('click', () => els.sidebar.classList.remove('open'));

els.newChatBtn.addEventListener('click', async () => {
  const proj = store.selectedProjectId ? store.projects.find(p => p.id === store.selectedProjectId) : null;
  store.startBlankDraft({ cwd: proj ? proj.path : '', projectId: proj ? proj.id : '' });
  mainComposer.clearBranchMode();
  await clipProjectMemoryForCwd(proj ? proj.path : '');
  els.sidebar.classList.remove('open');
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
    // Immediately prepare a blank chat in this project with Project Memory clipped on!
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
    await store.openConversation(btn.dataset.openConv);
    mainComposer.clearBranchMode();
    mainComposer.setProjectMemory(null);
    workspacePanel.curDir = '';
    workspacePanel.openFile = null;
    if (!els.rightPanel.hidden) renderRightPanel();
    els.sidebar.classList.remove('open');
  } catch (err) {
    toast(err.message);
  }
});

els.importedList.addEventListener('click', async e => {
  const btn = e.target.closest('[data-open-imported]');
  if (!btn) return;
  try {
    toast('Importing conversation (read-only)…');
    const res = await api('/api/v2/imported/open', { method: 'POST', body: { sourceKey: btn.dataset.openImported } });
    await store.loadConversations();
    await store.openConversation(res.conversation.id);
    els.sidebar.classList.remove('open');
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

// Right panel tabs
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

// More menu
els.moreMenuBtn.addEventListener('click', e => {
  e.stopPropagation();
  const next = els.moreMenu.hidden;
  els.moreMenu.hidden = !next;
  els.moreMenuBtn.setAttribute('aria-expanded', String(next));
});
document.addEventListener('click', e => {
  if (!els.moreMenu.hidden && !els.moreMenu.contains(e.target) && e.target !== els.moreMenuBtn) {
    els.moreMenu.hidden = true;
    els.moreMenuBtn.setAttribute('aria-expanded', 'false');
  }
});

els.moreMenu.addEventListener('click', async e => {
  const btn = e.target.closest('[data-action]');
  if (!btn) return;
  els.moreMenu.hidden = true;
  const action = btn.dataset.action;

  if (action === 'git-diff') {
    openRightPanel('diff');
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

// Keyboard shortcuts
document.addEventListener('keydown', e => {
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
});

// Expose store for browser E2E tests
window.__chatteringV2 = { store, mainComposer, openRightPanel, workspacePanel };

store.bootstrap().then(() => {
  mainComposer.focus();
});
