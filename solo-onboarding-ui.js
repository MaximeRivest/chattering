/* solo-onboarding-ui.js — 60-Second Solo First-Run Wizard & One-Click Harness Installer (design/131).
 *
 * Calm, uncluttered, Rockfrog-styled 4-step guided flow:
 *   Step 1 — Pick or create a starter folder
 *   Step 2 — Connect your first AI account & install coding harnesses (pi, claude, codex, agy, muse)
 *   Step 3 — Pair your phone (optional live Anywhere QR code + iPhone PWA / Android APK guide)
 *   Step 4 — Start your first chat in the chosen folder (marks settings.soloOnboardingDone = true)
 *
 * Auto-skipped for existing users who already have conversations/projects or a completed welcome,
 * dismissible anytime, and re-openable from Settings → AI accounts or Settings → agents.
 */
(function () {
  'use strict';

  const UI = window.SoloOnboardingUI = {};

  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);

  const STEPS = [
    { n: 1, short: 'Folder', title: 'Pick a starter folder' },
    { n: 2, short: 'AI & Harnesses', title: 'Connect your AI & harnesses' },
    { n: 3, short: 'Phone', title: 'Pair your phone' },
    { n: 4, short: 'Start chat', title: 'Start your first chat' },
  ];

  const STARTER_PROMPTS = [
    { label: 'Blank chat', text: '' },
    { label: 'Explore this folder', text: 'Explore this folder and summarize what is here.' },
    { label: 'Plan a project', text: 'Help me outline a clear plan for this project.' },
  ];

  const PROJECT_NAME_RE = /^[\p{L}\p{N}][\p{L}\p{M}\p{N}._ -]{0,80}$/u;

  const harnessHosts = new Set(); // { el, opts }
  let catalogState = null;        // last GET /api/harnesses/catalog response
  let catalogLoading = null;
  let catalogError = null;
  let harnessPollTimer = null;

  let backdrop = null;
  let autoChecked = false;
  let activePickers = [];
  let anywherePollTimer = null;
  let anywhereClockTimer = null;

  const state = {
    step: 1,
    folderMode: 'create', // 'create' | 'add'
    folderName: 'getting-started',
    parentDir: '',
    existingPath: '',
    gitOn: true,
    showParentEditor: false,
    chosenFolder: null,   // { project, title, cwd }
    folderSkipped: false,
    folderBusy: false,
    folderStatus: '',
    folderError: false,

    showInlineAi: false,

    anywhereStatus: null,
    anywhereLoading: false,
    anywhereError: '',
    pairing: null,        // { id, expiresAt, url, svg, app }
    pairingExpired: false,
    showAppQr: false,
    pairedDevice: null,
    phoneSkipped: false,

    starterPrompt: '',
    finishing: false,
  };

  function getSettingsState() {
    return typeof settingsState !== 'undefined' ? settingsState : null;
  }
  function isOwner() {
    const s = getSettingsState();
    return !!(s && s.canEditSettings === true);
  }
  function getSettings() {
    const s = getSettingsState();
    return (s && s.settings) || {};
  }
  function getExistingConversationCount() {
    const listCount = typeof sessions !== 'undefined' && Array.isArray(sessions)
      ? sessions.filter(s => s && s.key).length
      : 0;
    const serverCount = Number(getSettingsState()?.conversations) || 0;
    return Math.max(listCount, serverCount);
  }
  function getExistingProjectCount() {
    const created = typeof projectFolds !== 'undefined' && projectFolds && Array.isArray(projectFolds.created)
      ? projectFolds.created.length
      : 0;
    return created;
  }
  function aiSummary() {
    return (window.AiConnect && AiConnect.summary) || null;
  }
  function isAiReady() {
    return !!(window.AiConnect && AiConnect.ready && AiConnect.ready());
  }
  function defaultParentDir() {
    try {
      const saved = localStorage.getItem('chattering.newProjectParent');
      if (saved && saved.trim()) return saved.trim();
    } catch {}
    return '~/Projects';
  }
  function folderPreview(parent, name) {
    const base = String(parent || '~/Projects').trim().replace(/\/+$/, '') || '~/Projects';
    const slug = String(name || '').trim().normalize('NFC').replace(/\s+/g, '-') || 'getting-started';
    return base + '/' + slug;
  }
  function notifyToast(msg, isErr) {
    if (isErr) {
      if (typeof errToast === 'function') errToast(msg);
    } else if (typeof toast === 'function') {
      toast(msg);
    }
  }

  async function apiGet(url) {
    const r = await fetch(url);
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || ('HTTP ' + r.status));
    return data;
  }

  async function apiPost(url, body) {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || ('HTTP ' + r.status));
    return data;
  }

  /* ---- Harness Catalog & Installer ---- */

  function hasRunningHarnessJob(cat) {
    return !!(cat && Array.isArray(cat.harnesses) && cat.harnesses.some(h => h && h.job && h.job.status === 'running'));
  }

  function pruneDisconnectedHosts() {
    for (const h of [...harnessHosts]) {
      if (!h || !h.el || !h.el.isConnected) harnessHosts.delete(h);
    }
    return harnessHosts.size > 0;
  }

  function syncHarnessPolling() {
    const hasHost = pruneDisconnectedHosts();
    const want = hasRunningHarnessJob(catalogState) && ((backdrop && backdrop.isConnected) || hasHost);
    if (want && !harnessPollTimer) {
      harnessPollTimer = setInterval(() => {
        if (!((backdrop && backdrop.isConnected) || pruneDisconnectedHosts())) {
          syncHarnessPolling();
          return;
        }
        UI.refreshCatalog(false).catch(() => {});
      }, 750);
    } else if (!want && harnessPollTimer) {
      clearInterval(harnessPollTimer);
      harnessPollTimer = null;
    }
  }

  UI.refreshCatalog = function refreshCatalog(refresh = false) {
    if (!isOwner()) return Promise.resolve(null);
    if (catalogLoading && !refresh) return catalogLoading;
    const url = refresh ? '/api/harnesses/catalog?refresh=1' : '/api/harnesses/catalog';
    catalogLoading = apiGet(url).then(data => {
      catalogState = data;
      catalogError = null;
      paintAllHarnesses();
      if (backdrop && (state.step === 2 || state.step === 4)) paintWizard();
      syncHarnessPolling();
      return data;
    }).catch(err => {
      catalogError = err.message || 'Could not check installed harnesses.';
      paintAllHarnesses();
      return null;
    }).finally(() => {
      catalogLoading = null;
    });
    return catalogLoading;
  };

  async function triggerInstall(harnessId) {
    if (!isOwner()) return;
    try {
      const out = await apiPost('/api/harnesses/install', { harness: harnessId });
      if (out.alreadyInstalled) {
        notifyToast(`${harnessId} is already installed.`, false);
      } else {
        notifyToast(`Installing ${harnessId}…`, false);
      }
      await UI.refreshCatalog(false);
      syncHarnessPolling();
    } catch (err) {
      notifyToast(err.message || 'Could not start installation.', true);
      await UI.refreshCatalog(false);
    }
  }

  function harnessCardHtml(h) {
    const job = h.job;
    const running = !!(job && job.status === 'running');
    const failed = !!(job && job.status === 'error' && !h.installed);
    let badge = '';
    if (h.installability === 'bundled' && h.installed) {
      badge = '<span class="so-pill ok">Bundled · Ready ✓</span>';
    } else if (running) {
      const label = job.phase === 'queued' ? 'Queued…'
        : job.phase === 'verifying' ? 'Verifying…'
        : 'Installing…';
      badge = `<span class="so-pill warn">${esc(label)}</span>`;
    } else if (h.installed) {
      const src = h.source === 'managed' ? ' · Managed' : h.source === 'system' ? ' · System' : '';
      badge = `<span class="so-pill ok">Installed ✓${esc(src)}</span>`;
    } else if (h.installability === 'npm-managed') {
      badge = '<span class="so-pill">One-click install</span>';
    } else {
      badge = '<span class="so-pill">Manual install</span>';
    }

    let action = '';
    if (h.installability === 'npm-managed') {
      if (running) {
        action = `<button type="button" class="so-btn sm" disabled>Installing…</button>`;
      } else if (!h.installed) {
        const noNpm = catalogState && catalogState.npmAvailable === false;
        action = `<button type="button" class="so-btn primary sm" data-hi-install="${esc(h.id)}"${noNpm ? ' disabled title="npm is not available on this computer"' : ''}>${failed ? 'Retry install' : 'Install'}</button>`;
      }
    } else if (h.installability === 'manual' && !h.installed && h.docsUrl) {
      action = `<a class="so-btn sm" href="${esc(h.docsUrl)}" target="_blank" rel="noopener">Install guide ↗</a>`;
    }

    const progressHtml = running ? `
      <div class="hi-progress" role="status" aria-live="polite">
        <div class="hi-bar-track" aria-hidden="true"><div class="hi-bar-fill" style="width:${Math.max(8, Math.min(100, Number(job.percent) || 15))}%"></div></div>
        ${job.lines && job.lines.length ? `<details class="hi-log-details"><summary>Show installer output (${job.lines.length} line${job.lines.length === 1 ? '' : 's'})</summary><pre class="hi-log">${esc(job.lines.join('\n'))}</pre></details>` : ''}
      </div>` : '';

    const errorHtml = failed ? `<div class="hi-error" role="alert">${esc(job.error || 'Installation failed.')}</div>` : '';
    const guideHtml = h.installability === 'manual' && !h.installed && h.installGuide
      ? `<p class="hi-guide">${esc(h.installGuide)}</p>`
      : '';

    return `<div class="hi-card${h.installed ? ' installed' : ''}" data-hi-card="${esc(h.id)}">
      <div class="hi-card-top">
        <div class="hi-card-title">
          <b>${esc(h.name)}</b>
          <span class="hi-maker">${esc(h.maker)}</span>
          ${h.version ? `<span class="hi-ver">${esc(h.version)}</span>` : ''}
        </div>
        <div class="so-actions-inline">${badge}${action}</div>
      </div>
      <p class="hi-desc">${esc(h.description)}</p>
      ${guideHtml}${progressHtml}${errorHtml}
    </div>`;
  }

  function renderHarnessesHost(host) {
    const { el, opts } = host;
    if (!el || !el.isConnected) return;
    if (!isOwner()) {
      el.innerHTML = '';
      return;
    }
    const compact = !!opts.compact;
    const headingTag = compact ? 'h4' : 'h3';
    const title = opts.title || 'Coding harnesses';
    const lead = opts.lead || 'Pi is bundled and ready out of the box. Install Claude Code or Codex into Chattering’s local folder in one click — no sudo or terminal needed.';

    if (!catalogState && !catalogError) {
      el.innerHTML = `<div class="hi-section"><div class="hi-section-head"><${headingTag}>${esc(title)}</${headingTag}></div><p class="hi-lead">Checking installed coding harnesses…</p></div>`;
      return;
    }
    if (catalogError && !catalogState) {
      el.innerHTML = `<div class="hi-section"><div class="hi-section-head"><${headingTag}>${esc(title)}</${headingTag}></div><p class="hi-error">${esc(catalogError)}</p></div>`;
      return;
    }

    const list = (catalogState && catalogState.harnesses) || [];
    const primary = compact ? list.filter(h => h.installability !== 'manual') : list;
    const secondary = compact ? list.filter(h => h.installability === 'manual') : [];

    const wizardRow = opts.showWizardButton ? `
      <div class="so-settings-reopen">
        <span>Need to walk through starter folder, AI accounts, harnesses, or phone pairing?</span>
        <button type="button" class="so-btn sm" data-so-open-wizard>Run 60-second setup wizard</button>
      </div>` : '';

    el.innerHTML = `<div class="hi-section" data-hi-root="1">
      <div class="hi-section-head">
        <${headingTag}>${esc(title)}</${headingTag}>
        <button type="button" class="so-btn ghost sm" data-hi-refresh>Refresh</button>
      </div>
      <p class="hi-lead">${esc(lead)}</p>
      <div class="hi-grid">${primary.map(harnessCardHtml).join('')}</div>
      ${secondary.length ? `<details class="hi-more"><summary>More harnesses (${secondary.map(h => esc(h.name)).join(', ')})</summary><div class="hi-grid">${secondary.map(harnessCardHtml).join('')}</div></details>` : ''}
      ${wizardRow}
    </div>`;

    el.querySelectorAll('[data-hi-install]').forEach(btn => {
      btn.onclick = () => {
        btn.disabled = true;
        triggerInstall(btn.dataset.hiInstall);
      };
    });
    const refBtn = el.querySelector('[data-hi-refresh]');
    if (refBtn) {
      refBtn.onclick = () => {
        refBtn.disabled = true;
        UI.refreshCatalog(true).finally(() => { refBtn.disabled = false; });
      };
    }
    const wizBtn = el.querySelector('[data-so-open-wizard]');
    if (wizBtn) wizBtn.onclick = () => UI.open({ manual: true, step: 1 });
  }

  function paintAllHarnesses() {
    for (const h of [...harnessHosts]) {
      if (!h.el || !h.el.isConnected) {
        harnessHosts.delete(h);
        continue;
      }
      renderHarnessesHost(h);
    }
  }

  UI.mountHarnesses = function mountHarnesses(el, opts = {}) {
    if (!el) return null;
    // Remove any stale host targeting the same DOM element before adding
    for (const h of [...harnessHosts]) {
      if (h.el === el || !h.el.isConnected) harnessHosts.delete(h);
    }
    const host = { el, opts };
    harnessHosts.add(host);
    renderHarnessesHost(host);
    if (isOwner()) {
      if (!catalogState) UI.refreshCatalog(false).catch(() => {});
      else syncHarnessPolling();
    }
    return host;
  };

  /* ---- Step 3: Anywhere QR Pairing ---- */

  function clearAnywhereTimers() {
    if (anywherePollTimer) { clearInterval(anywherePollTimer); anywherePollTimer = null; }
    if (anywhereClockTimer) { clearInterval(anywhereClockTimer); anywhereClockTimer = null; }
  }

  function cancelActivePairing() {
    clearAnywhereTimers();
    if (state.pairing && state.pairing.id && !state.pairedDevice) {
      const id = state.pairing.id;
      apiPost('/api/anywhere/cancel', { id }).catch(() => {});
    }
    state.pairing = null;
    state.showAppQr = false;
  }

  function updatePairingClock() {
    if (!backdrop || state.step !== 3 || !state.pairing) return;
    const left = Math.max(0, state.pairing.expiresAt - Date.now());
    const el = backdrop.querySelector('[data-so-clock]');
    if (el) {
      const m = Math.floor(left / 60000);
      const s = String(Math.floor(left / 1000) % 60).padStart(2, '0');
      el.textContent = left ? `${m}:${s} left` : 'expired';
    }
    if (!left) {
      clearAnywhereTimers();
      state.pairingExpired = true;
      state.pairing = null;
      paintWizard();
    }
  }

  async function pollPairingStatus() {
    if (!backdrop || state.step !== 3 || !state.pairing) return;
    try {
      const r = await apiGet('/api/anywhere/pairing?id=' + encodeURIComponent(state.pairing.id));
      if (!backdrop || !state.pairing || r.id !== state.pairing.id) return;
      if (r.paired) {
        clearAnywhereTimers();
        state.pairedDevice = r.paired;
        state.pairing = null;
        state.phoneSkipped = false;
        paintWizard();
        notifyToast(`${r.paired.name || 'Your phone'} is paired!`, false);
      }
    } catch {
      if (state.pairing && state.pairing.expiresAt <= Date.now()) {
        clearAnywhereTimers();
        state.pairingExpired = true;
        state.pairing = null;
        paintWizard();
      }
    }
  }

  async function ensureStep3Pairing(forceNew = false) {
    if (state.anywhereLoading) return;
    if (!forceNew && (state.pairing || state.pairedDevice)) return;
    if (forceNew) cancelActivePairing();
    state.anywhereLoading = true;
    state.anywhereError = '';
    state.pairingExpired = false;
    if (backdrop && state.step === 3) paintWizard();

    try {
      const st = await apiGet('/api/anywhere');
      state.anywhereStatus = st;
      if (!forceNew && Array.isArray(st.devices) && st.devices.length > 0) {
        state.pairedDevice = st.devices[0];
        state.anywhereLoading = false;
        if (backdrop && state.step === 3) paintWizard();
        return;
      }
      if (!st.available) {
        state.anywhereError = st.why || 'Chattering Anywhere is not available on this computer.';
        state.anywhereLoading = false;
        if (backdrop && state.step === 3) paintWizard();
        return;
      }
      if (!st.enabled) {
        state.anywhereError = 'Chattering Anywhere is currently turned off (enable it in Settings → Machines).';
        state.anywhereLoading = false;
        if (backdrop && state.step === 3) paintWizard();
        return;
      }
      const code = await apiPost('/api/anywhere/pair', {});
      state.pairing = code;
      state.showAppQr = false;
      state.anywhereLoading = false;
      if (backdrop && state.step === 3) {
        paintWizard();
        updatePairingClock();
        clearAnywhereTimers();
        anywhereClockTimer = setInterval(updatePairingClock, 1000);
        anywherePollTimer = setInterval(pollPairingStatus, 2000);
      }
    } catch (err) {
      state.anywhereError = err.message || 'Could not generate a pairing code.';
      state.anywhereLoading = false;
      if (backdrop && state.step === 3) paintWizard();
    }
  }

  /* ---- Step 1: Starter Folder ---- */

  function destroyPickers() {
    for (const p of activePickers) {
      try { p.destroy(); } catch {}
    }
    activePickers = [];
  }

  async function submitStep1AndContinue() {
    if (state.chosenFolder && !state.folderBusy) {
      goToStep(2);
      return;
    }
    state.folderError = false;
    state.folderStatus = '';

    if (state.folderMode === 'create') {
      const name = String(state.folderName || '').normalize('NFC').trim();
      if (!PROJECT_NAME_RE.test(name)) {
        state.folderError = true;
        state.folderStatus = 'Start the folder name with a letter or number (letters, numbers, spaces, dots, hyphens, or underscores).';
        paintWizard();
        return;
      }
      const parent = String(state.parentDir || defaultParentDir()).trim() || '~/Projects';
      state.folderBusy = true;
      state.folderStatus = 'Creating starter folder…';
      paintWizard();
      try {
        const out = await apiPost('/api/project/create', {
          operation: 'create',
          name,
          parent,
          git: state.gitOn,
          createParent: true,
        });
        try { localStorage.setItem('chattering.newProjectParent', parent); } catch {}
        state.chosenFolder = { project: out.project, title: out.title || out.project, cwd: out.cwd };
        state.folderSkipped = false;
        state.folderBusy = false;
        state.folderStatus = '';
        if (typeof load === 'function') load().catch(() => {});
        goToStep(2);
      } catch (err) {
        state.folderBusy = false;
        const msg = String(err.message || 'Could not create folder.');
        // If that project name already exists, check if we can adopt it smoothly.
        const existingMatch = typeof projectFolds !== 'undefined' && projectFolds && Array.isArray(projectFolds.created)
          ? projectFolds.created.find(c => c && (c.name === name || c.name === name.replace(/\s+/g, '-')))
          : null;
        if (/already exists/i.test(msg) && existingMatch && existingMatch.cwd) {
          state.chosenFolder = { project: existingMatch.name, title: existingMatch.name, cwd: existingMatch.cwd };
          state.folderSkipped = false;
          state.folderError = false;
          state.folderStatus = '';
          goToStep(2);
          return;
        }
        state.folderError = true;
        state.folderStatus = msg;
        paintWizard();
      }
    } else {
      const targetPath = String(state.existingPath || '').trim();
      if (!targetPath) {
        state.folderError = true;
        state.folderStatus = 'Type or pick an existing folder path (for example ~/Projects/my-app).';
        paintWizard();
        return;
      }
      state.folderBusy = true;
      state.folderStatus = 'Adding folder…';
      paintWizard();
      try {
        const out = await apiPost('/api/project/create', { operation: 'add', path: targetPath });
        state.chosenFolder = { project: out.project, title: out.title || out.project, cwd: out.cwd };
        state.folderSkipped = false;
        state.folderBusy = false;
        state.folderStatus = '';
        if (typeof load === 'function') load().catch(() => {});
        goToStep(2);
      } catch (err) {
        state.folderBusy = false;
        state.folderError = true;
        state.folderStatus = String(err.message || 'Could not add that folder.');
        paintWizard();
      }
    }
  }

  /* ---- Step 4: Finish & Start Chat ---- */

  async function finishAndStartChat() {
    if (state.finishing) return;
    state.finishing = true;
    paintWizard();
    try {
      if (isOwner()) {
        const out = await apiPost('/api/settings/solo-onboarding', { done: true, markWelcome: true });
        if (out && !out.error && typeof settingsState !== 'undefined') settingsState = out;
      }
    } catch {}
    state.finishing = false;
    const chosen = state.chosenFolder;
    const draftText = state.starterPrompt || '';
    UI.close({ markDone: false });

    if (chosen && chosen.project && typeof adoptWorkspaceProject === 'function') {
      try { adoptWorkspaceProject(chosen.project, { select: true, stamp: true }); } catch {}
    }
    if (typeof chatV2Enabled === 'function' && chatV2Enabled() && typeof showV2Chat === 'function') {
      showV2Chat({
        draftProjectId: (chosen && chosen.project) || '',
        draftCwd: (chosen && chosen.cwd) || '',
        ...(draftText ? { draftText } : {}),
      });
      return;
    }
    if (chosen && chosen.cwd && typeof startDraftIn === 'function') {
      startDraftIn(chosen.cwd, { created: chosen });
      return;
    }
    if (typeof startNewConversation === 'function') {
      startNewConversation({ fresh: true });
    }
  }

  /* ---- Wizard Navigation & Rendering ---- */

  function goToStep(nextStep) {
    const prev = state.step;
    if (prev === 3 && nextStep !== 3) cancelActivePairing();
    state.step = Math.max(1, Math.min(4, nextStep));
    paintWizard();
    if (state.step === 2 && isOwner()) {
      if (window.AiConnect && !AiConnect.summary && !AiConnect.loading) AiConnect.refresh().catch(() => {});
      UI.refreshCatalog(false).catch(() => {});
    } else if (state.step === 3) {
      ensureStep3Pairing(false);
    } else if (state.step === 4 && isOwner()) {
      if (!catalogState) UI.refreshCatalog(false).catch(() => {});
    }
  }

  function stepDone(n) {
    if (n === 1) return !!(state.chosenFolder || state.folderSkipped);
    if (n === 2) return isAiReady();
    if (n === 3) return !!(state.pairedDevice || state.phoneSkipped);
    return false;
  }

  function aiStatusSummary() {
    const s = aiSummary();
    if (!s || !s.ready) return { ready: false, text: 'Not connected yet' };
    const d = s.default || {};
    const provName = window.AiConnect && AiConnect.nameOf ? AiConnect.nameOf(d.provider) : d.provider;
    const modelObj = (s.available || []).find(m => m.provider === d.provider && m.id === d.model);
    const modelName = (modelObj && modelObj.name) || d.model || '';
    const bits = [provName, modelName].filter(Boolean).join(' · ');
    return { ready: true, text: bits || 'Ready to chat' };
  }

  function step1Html() {
    if (state.chosenFolder) {
      return `
        <div class="so-step-head">
          <h3>Pick a starter folder</h3>
          <p>Agents read and write files inside this folder. Every conversation here stays organized together.</p>
        </div>
        <div class="so-card">
          <div class="so-card-row">
            <div>
              <b>${esc(state.chosenFolder.title || state.chosenFolder.project)}</b>
              <div class="so-path-preview"><code>${esc(state.chosenFolder.cwd)}</code></div>
            </div>
            <div class="so-actions-inline">
              <span class="so-pill ok">Starter folder ready ✓</span>
              <button type="button" class="so-btn ghost sm" data-so-change-folder>Change</button>
            </div>
          </div>
        </div>`;
    }

    const parent = state.parentDir || defaultParentDir();
    const preview = folderPreview(parent, state.folderName);

    return `
      <div class="so-step-head">
        <h3>Pick a starter folder</h3>
        <p>Agents read and edit files inside the folder you choose. Create a clean starter folder or point Chattering at an existing one.</p>
      </div>
      <div class="so-seg" role="tablist" aria-label="Folder choice">
        <button type="button" role="tab" aria-selected="${state.folderMode === 'create'}" class="${state.folderMode === 'create' ? 'on' : ''}" data-so-fmode="create">Create starter folder</button>
        <button type="button" role="tab" aria-selected="${state.folderMode === 'add'}" class="${state.folderMode === 'add' ? 'on' : ''}" data-so-fmode="add">Use existing folder</button>
      </div>
      <div class="so-card">
        ${state.folderMode === 'create' ? `
          <div class="so-field">
            <label for="soFolderName">Folder name</label>
            <input id="soFolderName" type="text" maxlength="81" autocomplete="off" spellcheck="false" value="${esc(state.folderName)}" placeholder="getting-started">
          </div>
          <div class="so-path-preview">
            <span>Creates <code data-so-preview>${esc(preview)}</code>${state.gitOn ? ' · Git on' : ' · Git off'}</span>
            <button type="button" class="so-btn ghost sm" data-so-toggle-parent>${state.showParentEditor ? 'Hide location' : 'Change location'}</button>
          </div>
          ${state.showParentEditor ? `
            <div class="so-field">
              <label for="soParentDir">Create inside</label>
              <input id="soParentDir" class="mono" type="text" autocomplete="off" spellcheck="false" value="${esc(parent)}" placeholder="~/Projects">
              <div id="soParentList"></div>
            </div>
            <label class="so-check"><input type="checkbox" id="soGitOn"${state.gitOn ? ' checked' : ''}> Keep version history with Git</label>
          ` : ''}
        ` : `
          <div class="so-field">
            <label for="soExistingPath">Existing folder path</label>
            <input id="soExistingPath" class="mono" type="text" autocomplete="off" spellcheck="false" value="${esc(state.existingPath)}" placeholder="Search your folders, or type ~/Projects/my-app">
            <div id="soExistingList"></div>
          </div>
          <p class="so-status">Files stay untouched where they are — Chattering just opens this folder as a project.</p>
        `}
        ${state.folderStatus ? `<p class="so-status${state.folderError ? ' error' : ''}" role="status" aria-live="polite">${esc(state.folderStatus)}</p>` : ''}
      </div>`;
  }

  function step2Html() {
    const ai = aiStatusSummary();
    return `
      <div class="so-step-head">
        <h3>Connect your AI &amp; harnesses</h3>
        <p>Connect your Claude or ChatGPT plan, an API key, or a local model — and optionally install native coding CLIs in one click.</p>
      </div>
      <div class="so-card" data-so-ai-card="1">
        <div class="so-card-row">
          <div>
            <b>AI account</b>
            <div class="so-status">${esc(ai.ready ? ai.text : 'Use a Claude or ChatGPT subscription, an API key, or Ollama / LM Studio.')}</div>
          </div>
          <span class="so-pill${ai.ready ? ' ok' : ''}" data-so-ai-pill>${ai.ready ? 'Connected ✓' : 'Not connected yet'}</span>
        </div>
        <div class="so-actions-inline">
          <button type="button" class="so-btn${ai.ready ? '' : ' primary'} sm" data-so-toggle-ai>${state.showInlineAi ? 'Hide quick connect' : (ai.ready ? 'Add or change AI account' : 'Connect AI account')}</button>
          <button type="button" class="so-btn ghost sm" data-so-open-ai-settings>Open Settings → AI accounts ↗</button>
        </div>
        ${state.showInlineAi ? '<div class="so-inline-connect" id="soInlineAiHost"></div>' : ''}
      </div>
      <div id="soHarnessesHost"></div>`;
  }

  function step3Html() {
    if (state.pairedDevice) {
      return `
        <div class="so-step-head">
          <h3>Pair your phone <span class="so-pill optional">optional</span></h3>
          <p>Check on long runs, dictate ideas, or review files from anywhere over an end-to-end encrypted link.</p>
        </div>
        <div class="so-card">
          <div class="so-card-row">
            <div>
              <b>${esc(state.pairedDevice.name || 'Phone')}</b>
              <div class="so-status">Encrypted Anywhere link is ready. Open Chattering on your phone anytime.</div>
            </div>
            <div class="so-actions-inline">
              <span class="so-pill ok">Phone paired ✓</span>
              <button type="button" class="so-btn ghost sm" data-so-pair-another>Pair another device</button>
            </div>
          </div>
        </div>`;
    }

    let body = '';
    if (state.anywhereLoading) {
      body = `<div class="so-card"><div class="so-phone-layout"><div class="so-qr-wrap"><div class="so-qr-box"><span class="so-qr-loading">Generating live QR code…</span></div></div><div class="so-phone-info"><p class="so-status">Preparing a single-use encrypted pairing code…</p></div></div></div>`;
    } else if (state.anywhereError) {
      body = `<div class="so-card"><p class="so-status">${esc(state.anywhereError)}</p><div class="so-actions-inline"><button type="button" class="so-btn sm" data-so-retry-qr>Try again</button></div></div>`;
    } else if (state.pairingExpired) {
      body = `<div class="so-card"><p class="so-status">That pairing code expired. Generate a fresh one whenever you are ready.</p><div class="so-actions-inline"><button type="button" class="so-btn primary sm" data-so-retry-qr>Generate new QR code</button></div></div>`;
    } else if (state.pairing) {
      const qrSvg = state.showAppQr && state.pairing.app && state.pairing.app.svg ? state.pairing.app.svg : state.pairing.svg;
      body = `
        <div class="so-card">
          <div class="so-phone-layout">
            <div class="so-qr-wrap">
              <div class="so-qr-box" data-so-qr="1">${qrSvg || ''}</div>
              ${state.pairing.app ? `<button type="button" class="so-btn ghost sm" data-so-toggle-app-qr>${state.showAppQr ? 'Back to pairing QR' : 'Android APK QR only'}</button>` : ''}
            </div>
            <div class="so-phone-info">
              <div class="so-phone-wait" role="status" aria-live="polite">
                <span class="so-phone-pulse" aria-hidden="true"></span>
                <span>${state.showAppQr ? 'Scan to download the Android APK (3 MB).' : 'Scan with your phone camera…'}</span>
                <span data-so-clock></span>
              </div>
              <div class="so-phone-platform">
                <b>iPhone &amp; iPad (PWA)</b>
                Scan with Camera → opens in Safari → tap <strong>Share</strong> → <strong>Add to Home Screen</strong> for a full-screen app icon.
              </div>
              <div class="so-phone-platform">
                <b>Android (APK or browser)</b>
                Scan with Camera → one tap installs the signed <strong>Chattering Android APK</strong> and pairs automatically, or opens right in Chrome.
              </div>
              <div class="so-link-row">
                <code title="${esc(state.pairing.url || '')}">${esc(state.pairing.url || '')}</code>
                <button type="button" class="so-btn sm" data-so-copy-pair>Copy link</button>
              </div>
            </div>
          </div>
        </div>`;
    }

    return `
      <div class="so-step-head">
        <h3>Pair your phone <span class="so-pill optional">optional</span></h3>
        <p>Steer agents and review work from your phone over an end-to-end encrypted link — no cloud account needed.</p>
      </div>
      ${body}`;
  }

  function step4Html() {
    const ai = aiStatusSummary();
    const installedHarnesses = ((catalogState && catalogState.harnesses) || []).filter(h => h.installed);
    const harnessChips = installedHarnesses.length
      ? installedHarnesses.map(h => `<span class="so-pill ok">${esc(h.name)} ✓</span>`).join('')
      : '<span class="so-pill ok">Pi ✓</span>';

    return `
      <div class="so-step-head">
        <h3>You’re ready to chat</h3>
        <p>Everything runs locally on your machine. Open your first conversation right in your workspace.</p>
      </div>
      <div class="so-card">
        <div class="so-summary">
          <div class="so-summary-row">
            <span class="so-summary-key">Starter folder</span>
            <span class="so-summary-val">${state.chosenFolder ? `<code>${esc(state.chosenFolder.cwd)}</code>` : 'Quick chat (pick any folder later)'}</span>
          </div>
          <div class="so-summary-row">
            <span class="so-summary-key">AI account</span>
            <span class="so-summary-val">${ai.ready ? `<span class="so-pill ok">Connected ✓</span><span>${esc(ai.text)}</span>` : '<span class="so-pill">Connect anytime in Settings → AI accounts</span>'}</span>
          </div>
          <div class="so-summary-row">
            <span class="so-summary-key">Harnesses</span>
            <span class="so-summary-val">${harnessChips}</span>
          </div>
          <div class="so-summary-row">
            <span class="so-summary-key">Phone</span>
            <span class="so-summary-val">${state.pairedDevice ? `<span class="so-pill ok">Paired ✓</span><span>${esc(state.pairedDevice.name || 'Phone')}</span>` : 'Skipped — pair anytime in Settings → Machines'}</span>
          </div>
        </div>
      </div>
      <div class="so-field">
        <label>Optional opening prompt</label>
        <div class="so-prompts">
          ${STARTER_PROMPTS.map(p => `<button type="button" class="so-prompt-chip${state.starterPrompt === p.text ? ' on' : ''}" data-so-prompt="${esc(p.text)}">${esc(p.label)}</button>`).join('')}
        </div>
      </div>`;
  }

  function footerHtml() {
    if (state.step === 1) {
      return `
        <div class="so-foot-left">
          <button type="button" class="so-btn ghost" data-so-dismiss>Skip setup</button>
        </div>
        <div class="so-foot-right">
          <button type="button" class="so-btn ghost" data-so-skip-folder${state.folderBusy ? ' disabled' : ''}>Skip folder</button>
          <button type="button" class="so-btn primary" data-so-step1-next${state.folderBusy ? ' disabled' : ''}>${state.chosenFolder ? 'Continue →' : (state.folderMode === 'create' ? 'Create folder & continue →' : 'Use folder & continue →')}</button>
        </div>`;
    }
    if (state.step === 2) {
      return `
        <div class="so-foot-left">
          <button type="button" class="so-btn ghost" data-so-back>← Back</button>
        </div>
        <div class="so-foot-right">
          <button type="button" class="so-btn primary" data-so-next>Continue →</button>
        </div>`;
    }
    if (state.step === 3) {
      return `
        <div class="so-foot-left">
          <button type="button" class="so-btn ghost" data-so-back>← Back</button>
        </div>
        <div class="so-foot-right">
          <button type="button" class="so-btn ghost" data-so-skip-phone>Skip for now</button>
          <button type="button" class="so-btn primary" data-so-next>Continue →</button>
        </div>`;
    }
    return `
      <div class="so-foot-left">
        <button type="button" class="so-btn ghost" data-so-back${state.finishing ? ' disabled' : ''}>← Back</button>
      </div>
      <div class="so-foot-right">
        <button type="button" class="so-btn primary" data-so-finish${state.finishing ? ' disabled' : ''}>${state.finishing ? 'Opening chat…' : 'Start your first chat'}</button>
      </div>`;
  }

  function paintWizard() {
    if (!backdrop) return;
    destroyPickers();

    const stepBody = state.step === 1 ? step1Html()
      : state.step === 2 ? step2Html()
      : state.step === 3 ? step3Html()
      : step4Html();

    backdrop.innerHTML = `
      <div class="so-wizard" role="dialog" aria-modal="false" aria-labelledby="soWizardTitle" data-so-step="${state.step}">
        <div class="so-head">
          <div class="so-head-top">
            <div class="so-brand">
              <span class="so-brand-dot" aria-hidden="true"></span>
              <div>
                <h2 class="so-brand-title" id="soWizardTitle">Welcome to Chattering</h2>
                <div class="so-brand-sub">60-second solo setup · Step ${state.step} of 4</div>
              </div>
            </div>
            <button type="button" class="so-close" data-so-dismiss aria-label="Close setup wizard" title="Close (Esc)">✕</button>
          </div>
          <ol class="so-stepper" aria-label="Setup steps">
            ${STEPS.map(s => {
              const active = s.n === state.step;
              const done = !active && stepDone(s.n);
              return `<li><button type="button" class="so-step-btn${active ? ' active' : ''}${done ? ' done' : ''}" data-so-goto="${s.n}"${active ? ' aria-current="step"' : ''}>
                <span class="so-step-num">${done ? '✓' : s.n}</span>
                <span class="so-step-label">${esc(s.short)}</span>
              </button></li>`;
            }).join('')}
          </ol>
        </div>
        <div class="so-body">${stepBody}</div>
        <div class="so-foot">${footerHtml()}</div>
      </div>`;

    wireWizard(backdrop);
  }

  function wireWizard(root) {
    root.querySelectorAll('[data-so-dismiss]').forEach(b => {
      b.onclick = () => UI.close({ markDone: true });
    });
    root.querySelectorAll('[data-so-goto]').forEach(b => {
      b.onclick = () => goToStep(Number(b.dataset.soGoto) || 1);
    });
    const back = root.querySelector('[data-so-back]');
    if (back) back.onclick = () => goToStep(state.step - 1);
    const next = root.querySelector('[data-so-next]');
    if (next) next.onclick = () => goToStep(state.step + 1);

    // Step 1 wiring
    root.querySelectorAll('[data-so-fmode]').forEach(b => {
      b.onclick = () => {
        state.folderMode = b.dataset.soFmode === 'add' ? 'add' : 'create';
        state.folderStatus = '';
        state.folderError = false;
        paintWizard();
      };
    });
    const chgFolder = root.querySelector('[data-so-change-folder]');
    if (chgFolder) {
      chgFolder.onclick = () => {
        state.chosenFolder = null;
        state.folderSkipped = false;
        paintWizard();
      };
    }
    const nameInput = root.querySelector('#soFolderName');
    if (nameInput) {
      nameInput.oninput = () => {
        state.folderName = nameInput.value;
        const prevEl = root.querySelector('[data-so-preview]');
        if (prevEl) prevEl.textContent = folderPreview(state.parentDir || defaultParentDir(), state.folderName);
      };
      nameInput.onkeydown = e => {
        e.stopPropagation();
        if (e.key === 'Enter') { e.preventDefault(); submitStep1AndContinue(); }
      };
    }
    const toggleParent = root.querySelector('[data-so-toggle-parent]');
    if (toggleParent) {
      toggleParent.onclick = () => {
        state.showParentEditor = !state.showParentEditor;
        paintWizard();
      };
    }
    const parentInput = root.querySelector('#soParentDir');
    if (parentInput) {
      parentInput.oninput = () => {
        state.parentDir = parentInput.value;
        const prevEl = root.querySelector('[data-so-preview]');
        if (prevEl) prevEl.textContent = folderPreview(state.parentDir || defaultParentDir(), state.folderName);
      };
      parentInput.onkeydown = e => e.stopPropagation();
      const parentList = root.querySelector('#soParentList');
      if (parentList && window.FolderPicker && typeof FolderPicker.attach === 'function') {
        activePickers.push(FolderPicker.attach(parentInput, {
          purpose: 'parent',
          host: parentList,
          onPick: row => {
            if (row && row.display) {
              state.parentDir = row.display;
              parentInput.value = row.display;
              const prevEl = root.querySelector('[data-so-preview]');
              if (prevEl) prevEl.textContent = folderPreview(state.parentDir, state.folderName);
            }
          },
        }));
      }
    }
    const gitChk = root.querySelector('#soGitOn');
    if (gitChk) gitChk.onchange = () => { state.gitOn = gitChk.checked; paintWizard(); };

    const existingInput = root.querySelector('#soExistingPath');
    if (existingInput) {
      existingInput.oninput = () => { state.existingPath = existingInput.value; };
      existingInput.onkeydown = e => {
        e.stopPropagation();
        if (e.key === 'Enter') { e.preventDefault(); submitStep1AndContinue(); }
      };
      const existingList = root.querySelector('#soExistingList');
      if (existingList && window.FolderPicker && typeof FolderPicker.attach === 'function') {
        activePickers.push(FolderPicker.attach(existingInput, {
          purpose: 'add',
          host: existingList,
          onPick: row => {
            if (row && (row.path || row.display)) {
              state.existingPath = row.path || row.display;
              existingInput.value = state.existingPath;
            }
          },
          onOpenProject: projectName => {
            const found = typeof projectFolds !== 'undefined' && projectFolds && Array.isArray(projectFolds.created)
              ? projectFolds.created.find(c => c && c.name === projectName)
              : null;
            if (found && found.cwd) {
              state.chosenFolder = { project: found.name, title: found.name, cwd: found.cwd };
              state.folderSkipped = false;
              goToStep(2);
            }
          },
        }));
      }
    }

    const skipFolder = root.querySelector('[data-so-skip-folder]');
    if (skipFolder) {
      skipFolder.onclick = () => {
        state.folderSkipped = true;
        state.chosenFolder = null;
        goToStep(2);
      };
    }
    const step1Next = root.querySelector('[data-so-step1-next]');
    if (step1Next) step1Next.onclick = submitStep1AndContinue;

    // Step 2 wiring
    const toggleAi = root.querySelector('[data-so-toggle-ai]');
    if (toggleAi) {
      toggleAi.onclick = () => {
        state.showInlineAi = !state.showInlineAi;
        paintWizard();
      };
    }
    const inlineAiHost = root.querySelector('#soInlineAiHost');
    if (inlineAiHost && window.AiConnect) {
      AiConnect.mount(inlineAiHost, { compact: true });
    }
    const openAiSettings = root.querySelector('[data-so-open-ai-settings]');
    if (openAiSettings) {
      openAiSettings.onclick = () => {
        // Park wizard without marking done so the user can return from Settings.
        UI.close({ markDone: false });
        if (typeof showSettingsPane === 'function') showSettingsPane('ai');
      };
    }
    const harnessHost = root.querySelector('#soHarnessesHost');
    if (harnessHost) {
      UI.mountHarnesses(harnessHost, {
        compact: true,
        title: 'Coding harnesses',
        lead: 'Pi is bundled and ready. Add Claude Code or Codex in one click (installed cleanly into Chattering’s folder, no sudo).',
        showWizardButton: false,
      });
    }

    // Step 3 wiring
    const retryQr = root.querySelector('[data-so-retry-qr]');
    if (retryQr) retryQr.onclick = () => ensureStep3Pairing(true);
    const pairAnother = root.querySelector('[data-so-pair-another]');
    if (pairAnother) {
      pairAnother.onclick = () => {
        state.pairedDevice = null;
        ensureStep3Pairing(true);
      };
    }
    const toggleAppQr = root.querySelector('[data-so-toggle-app-qr]');
    if (toggleAppQr) {
      toggleAppQr.onclick = () => {
        state.showAppQr = !state.showAppQr;
        paintWizard();
      };
    }
    const copyPair = root.querySelector('[data-so-copy-pair]');
    if (copyPair && state.pairing && state.pairing.url) {
      copyPair.onclick = async () => {
        try {
          if (typeof copyText === 'function') await copyText(state.pairing.url);
          else if (navigator.clipboard) await navigator.clipboard.writeText(state.pairing.url);
          notifyToast('Pairing link copied', false);
        } catch (err) {
          notifyToast(err.message || 'Could not copy link', true);
        }
      };
    }
    const skipPhone = root.querySelector('[data-so-skip-phone]');
    if (skipPhone) {
      skipPhone.onclick = () => {
        state.phoneSkipped = true;
        cancelActivePairing();
        goToStep(4);
      };
    }

    // Step 4 wiring
    root.querySelectorAll('[data-so-prompt]').forEach(chip => {
      chip.onclick = () => {
        state.starterPrompt = chip.dataset.soPrompt || '';
        paintWizard();
      };
    });
    const finishBtn = root.querySelector('[data-so-finish]');
    if (finishBtn) finishBtn.onclick = finishAndStartChat;
  }

  function onGlobalKeydown(e) {
    if (!backdrop) return;
    // Let native top-layer <dialog> (e.g. AiConnect sign-in) handle its own Escape.
    if (document.querySelector('dialog[open]')) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      UI.close({ markDone: true });
    }
  }

  UI.open = function open(opts = {}) {
    if (!isOwner() && !opts.force) return;
    if (!state.parentDir) state.parentDir = defaultParentDir();
    if (opts.step >= 1 && opts.step <= 4) state.step = opts.step;
    if (!backdrop) {
      backdrop = document.createElement('div');
      backdrop.className = 'so-backdrop';
      backdrop.dataset.soloWizard = '1';
      backdrop.addEventListener('click', e => {
        if (e.target === backdrop) UI.close({ markDone: true });
      });
      document.body.appendChild(backdrop);
      document.addEventListener('keydown', onGlobalKeydown, true);
    }
    paintWizard();
    if (isOwner()) {
      if (window.AiConnect && !AiConnect.summary && !AiConnect.loading) AiConnect.refresh().catch(() => {});
      if (state.step === 2 || state.step === 4) UI.refreshCatalog(false).catch(() => {});
      if (state.step === 3) ensureStep3Pairing(false);
    }
  };

  UI.close = function close({ markDone = false } = {}) {
    destroyPickers();
    cancelActivePairing();
    if (backdrop) {
      backdrop.remove();
      backdrop = null;
      document.removeEventListener('keydown', onGlobalKeydown, true);
    }
    syncHarnessPolling();
    if (markDone && isOwner() && !getSettings().soloOnboardingDone) {
      apiPost('/api/settings/solo-onboarding', { done: true }).then(out => {
        if (out && !out.error && typeof settingsState !== 'undefined') settingsState = out;
      }).catch(() => {});
    }
  };

  UI.isOpen = function isOpen() {
    return !!(backdrop && backdrop.isConnected);
  };

  UI.shouldAutoOpen = function shouldAutoOpen() {
    if (getSettingsState()?.hostedApp === true) return false;
    const forcedOnboarding = /(?:^|[?&])onboarding=1(?:&|$)/.test(location.search.slice(1));
    if (forcedOnboarding) return isOwner();
    const forcedClassicWelcome = /(?:^|[?&])welcome(?:[=&]|$)/.test(location.search.slice(1));
    if (forcedClassicWelcome) return false;
    if (!isOwner()) return false;
    const s = getSettings();
    if (s.soloOnboardingDone === true) return false;
    if (s.welcome && s.welcome.doneAt) return false;
    // Auto-skip for existing users who already have conversations or projects.
    if (getExistingConversationCount() > 0 || getExistingProjectCount() > 0) return false;
    return true;
  };

  UI.maybeAutoOpen = function maybeAutoOpen() {
    if (autoChecked || backdrop) return;
    if (typeof sessionsLoaded !== 'undefined' && !sessionsLoaded) return;
    if (typeof projectFoldsLoaded !== 'undefined' && !projectFoldsLoaded) return;
    if (!getSettingsState()) return;
    autoChecked = true;
    if (getSettingsState().hostedApp === true) {
      if (window.HostedHubUI) HostedHubUI.maybeAutoOpen();
      return;
    }
    if (UI.shouldAutoOpen()) UI.open({ step: 1 });
  };

  UI.onEvent = function onEvent(ev) {
    if (!ev || !isOwner()) return;
    if ((backdrop && backdrop.isConnected) || pruneDisconnectedHosts()) {
      UI.refreshCatalog(ev.status === 'done').catch(() => {});
    }
  };

  UI.onAnywhereChanged = function onAnywhereChanged() {
    if (backdrop && state.step === 3 && state.pairing) {
      pollPairingStatus();
    }
  };

  window.addEventListener('ai-connect-changed', () => {
    if (backdrop && (state.step === 2 || state.step === 4)) {
      paintWizard();
    }
  });
})();
