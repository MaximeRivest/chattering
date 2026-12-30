// Chattering Compute Graph Studio UI (`compute-graph/README.md`).
//
// Artifact-first, calm overview of multi-stage Compute Graph runs:
//   - Top Artifact Strip: Delivery Brief, Vision & Core Bet (editable at gate),
//     and Default-FAIL Executable Check Matrix (failing stderr auto-expands).
//   - Middle: Calm Materialized Artifact DAG grouped by execution stage.
//   - Side Provenance Drawer: click any node for seat + whyChosen, top-down
//     context manifest, CAS digests, worktree commit, output/error, and
//     one-click jump to its live backing v2 conversation or Trace Studio.
//   - Full Light, Dark, Mobile, and 1-bit Binary Monochrome E-Ink parity
//     (glyph + word + data-tone everywhere; never color-only, zero animation).

import { api } from './state.js';
import { esc } from './markdown.js';
import { harnessShortLabel } from './tree-drawer.js';

export function cgStatusMeta(status) {
  switch (status) {
    case 'running': return { glyph: '●', word: 'running', tone: 'live' };
    case 'ready': return { glyph: '◐', word: 'ready', tone: 'live' };
    case 'paused_gate': return { glyph: '◈', word: 'vision gate', tone: 'warn' };
    case 'interrupted': return { glyph: '⏸', word: 'interrupted', tone: 'warn' };
    case 'completed': return { glyph: '✓', word: 'verified', tone: 'ok' };
    case 'cached': return { glyph: '⚡', word: 'cached', tone: 'ok' };
    case 'failed': return { glyph: '✗', word: 'failed', tone: 'bad' };
    case 'cancelled': return { glyph: '⊘', word: 'stopped', tone: 'idle' };
    case 'skipped': return { glyph: '·', word: 'skipped', tone: 'idle' };
    default: return { glyph: '○', word: String(status || 'pending'), tone: 'idle' };
  }
}

function fmtUsd(n) {
  const v = Number(n || 0);
  if (!Number.isFinite(v) || v <= 0) return '$0.00';
  return v < 0.01 ? `$${v.toFixed(4)}` : `$${v.toFixed(2)}`;
}

function fmtBytes(b) {
  const n = Number(b || 0);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${n} B`;
  return `${(n / 1024).toFixed(1)} KB`;
}

function fmtDurationBetween(startIso, endIso) {
  if (!startIso) return '';
  const s = Date.parse(startIso);
  const e = endIso ? Date.parse(endIso) : Date.now();
  if (!Number.isFinite(s) || !Number.isFinite(e) || e < s) return '';
  const sec = Math.round((e - s) / 1000);
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const r = sec % 60;
  return r > 0 ? `${m}m${String(r).padStart(2, '0')}s` : `${m}m`;
}

function seatBadgeText(seat) {
  if (!seat) return '';
  if (seat.executor === 'mechanical') return '0-tok mechanical';
  if (seat.executor === 'tool_less') {
    const m = seat.model && seat.model !== 'default' ? ` · ${String(seat.model).split('/').pop()}` : '';
    return `FunctAI${m}`;
  }
  const h = harnessShortLabel(seat.harness || seat.executor || 'agent');
  const acct = seat.account && seat.account !== 'default' ? ` (${seat.account})` : '';
  const m = seat.model ? ` · ${String(seat.model).split('/').pop()}` : '';
  return `${h}${acct}${m}`;
}

function formatLocalModelLabel(agentId, m) {
  const id = typeof m === 'string' ? m : (m && m.id) || '';
  const rawLabel = (m && typeof m === 'object' && m.label) ? String(m.label) : id;
  if (agentId !== 'pi' || !id.includes('/')) return rawLabel;
  const prov = id.slice(0, id.indexOf('/'));
  const bare = rawLabel.includes('/') ? rawLabel.slice(rawLabel.lastIndexOf('/') + 1) : rawLabel;
  return `${prov} · ${bare}`;
}

function buildFallbackSeatPlan(availableAgents = []) {
  const recommended = [];
  const other = [];
  for (const a of availableAgents) {
    const aid = a.agentId || a.id || '';
    const acct = a.account || 'default';
    const isAlt = acct !== 'default';
    const models = (Array.isArray(a.models) ? a.models : []).slice(0, 48).map(m => ({
      id: m.id,
      label: formatLocalModelLabel(aid, m),
    }));
    const bestId = a.defaultModelId || (models[0] && models[0].id) || '';
    const best = models.find(m => m.id === bestId) || models[0] || { id: bestId, label: bestId };
    const entry = {
      agentId: aid,
      accountId: acct,
      accountLabel: a.accountLabel || (isAlt ? `${harnessShortLabel(aid)} (${acct})` : harnessShortLabel(aid)),
      bestModelId: best.id,
      bestModelLabel: best.label,
      recommended: !isAlt,
      tag: isAlt ? 'named account' : null,
      models,
    };
    if (isAlt) other.push(entry);
    else recommended.push(entry);
  }
  return { recommended, other };
}

function stageBucketForNode(node, hasProposals = false) {
  const role = String(node.role || '');
  const id = String(node.nodeId || node.id || '');
  if (role === 'harvest' || id === 'harvest') return { idx: 0, label: '1 · Ground Truth' };
  if (role === 'propose' || id.startsWith('propose_')) return { idx: 1, label: '2 · Vision Proposals' };
  if (role === 'plan' || id === 'vision_plan') {
    return hasProposals
      ? { idx: 1.5, label: '2b · Vision Synthesis' }
      : { idx: 1, label: '2 · Vision & Plan' };
  }
  if (id.startsWith('repair_')) return { idx: 4, label: '5 · Targeted Repair' };
  if (role === 'implement' || role === 'research') return { idx: 2, label: '3 · Parallel Execution' };
  if (role === 'merge') return { idx: 3, label: '4 · Merge & Verify' };
  if (role === 'verify') return { idx: id.includes('post_simplify') ? 5 : 3, label: id.includes('post_simplify') ? '6 · Simplify & Re-Verify' : '4 · Merge & Verify' };
  if (role === 'simplify') return { idx: 5, label: '6 · Simplify & Re-Verify' };
  if (role === 'audit') return { idx: 6, label: '7 · Independent Audit' };
  if (role === 'present' || id === 'present') return { idx: 7, label: '8 · Delivery Brief' };
  return { idx: 2, label: '3 · Parallel Execution' };
}

function latestVerifyReportFromNodes(nodes = []) {
  const verifyNodes = (nodes || []).filter(n => n && n.role === 'verify' && n.output && Array.isArray(n.output.checks));
  return verifyNodes.length ? verifyNodes[verifyNodes.length - 1].output : null;
}

// ---- 1. Pinned 1-Line Conversation Banner ------------------------------------

export function renderComputeGraphBanner(bannerEl, store, {
  onOpenStudio = null,
  onApproveGate = null,
  onResume = null,
  onApply = null,
  onCancel = null,
} = {}) {
  if (!bannerEl) return;
  const runs = Array.isArray(store.computeGraphs) ? store.computeGraphs : [];
  const run = runs[0] || null;
  if (!run) {
    bannerEl.hidden = true;
    bannerEl.innerHTML = '';
    return;
  }

  const st = cgStatusMeta(run.status);
  const headline = (run.delivery && run.delivery.headline)
    || (run.vision && run.vision.core_bet)
    || run.goal
    || 'Compute Graph';
  const elapsed = fmtDurationBetween(run.startedAt || run.createdAt, run.finishedAt);
  const canApply = run.status === 'completed' && run.merge && run.merge.mergedCommit && !run.appliedAt;
  const appliedBit = run.appliedAt ? ' · applied' : '';

  bannerEl.hidden = false;
  bannerEl.dataset.tone = st.tone;
  bannerEl.innerHTML = `
    <div class="cg-banner-row">
      <button type="button" class="cg-banner-main" data-cg-open="${esc(run.id)}" title="Open Compute Graph Studio">
        <span class="cg-pill" data-tone="${esc(st.tone)}">${esc(st.glyph)} ❖ ${esc(st.word)}</span>
        <span class="cg-banner-title">${esc(headline.slice(0, 120))}</span>
        <span class="cg-banner-meta">${esc(run.sizing || 'standard')}${elapsed ? ' · ' + esc(elapsed) : ''} · ${esc(fmtUsd(run.spentUsd))}${esc(appliedBit)}</span>
      </button>
      <div class="cg-banner-actions">
        ${run.status === 'paused_gate' ? `<button type="button" class="cg-btn cg-btn-primary" data-cg-approve="${esc(run.id)}">Approve Gate</button>` : ''}
        ${run.status === 'interrupted' ? `<button type="button" class="cg-btn cg-btn-primary" data-cg-resume="${esc(run.id)}">Resume</button>` : ''}
        ${run.status === 'failed' ? `<button type="button" class="cg-btn cg-btn-primary" data-cg-open="${esc(run.id)}">Unblock / Retry</button>` : ''}
        ${canApply ? `<button type="button" class="cg-btn cg-btn-primary" data-cg-apply="${esc(run.id)}">Apply Changes</button>` : ''}
        ${(run.status === 'running' || run.status === 'paused_gate') ? `<button type="button" class="cg-btn" data-cg-cancel="${esc(run.id)}">Stop</button>` : ''}
        <button type="button" class="cg-btn" data-cg-open="${esc(run.id)}">Studio</button>
      </div>
    </div>
  `;

  bannerEl.onclick = e => {
    const openBtn = e.target.closest('[data-cg-open]');
    if (openBtn && onOpenStudio) { onOpenStudio(openBtn.dataset.cgOpen); return; }
    const apprBtn = e.target.closest('[data-cg-approve]');
    if (apprBtn && onApproveGate) { onApproveGate(apprBtn.dataset.cgApprove); return; }
    const resBtn = e.target.closest('[data-cg-resume]');
    if (resBtn && onResume) { onResume(resBtn.dataset.cgResume); return; }
    const appBtn = e.target.closest('[data-cg-apply]');
    if (appBtn && onApply) { onApply(appBtn.dataset.cgApply); return; }
    const canBtn = e.target.closest('[data-cg-cancel]');
    if (canBtn && onCancel) { onCancel(canBtn.dataset.cgCancel); return; }
  };
}

// ---- 2. Manual Phase 1 Launch Modal ------------------------------------------

export function openComputeGraphModal(store, {
  initialGoal = '',
  cwd = '',
  projectId = '',
  conversationId = null,
  onStarted = null,
  onToast = () => {},
} = {}) {
  const existing = document.querySelector('.cg-modal-backdrop');
  if (existing) existing.remove();

  const backdrop = document.createElement('div');
  backdrop.className = 'cg-modal-backdrop';
  backdrop.setAttribute('role', 'dialog');
  backdrop.setAttribute('aria-modal', 'true');
  backdrop.setAttribute('aria-label', 'Launch Compute Graph');

  const resolvedCwd = cwd || (store.conversation && store.conversation.cwd) || store.draftCwd || '';
  const resolvedProj = projectId || (store.conversation && store.conversation.projectId) || store.draftProjectId || store.selectedProjectId || '';

  const availableAgents = (Array.isArray(store.agents) ? store.agents : [])
    .filter(a => a && a.available && Array.isArray(a.models) && a.models.length);
  const composerTargets = Array.isArray(store.selectedTargets) ? store.selectedTargets : [];
  const defaultSeatMode = composerTargets.length >= 2 ? 'custom' : 'auto';
  let seatPlan = buildFallbackSeatPlan(availableAgents);
  let userTouchedSeats = false;
  let modalClosed = false;

  const renderSeatRow = (seat, key, checked) => {
    const composerMatch = composerTargets.find(
      t => (t.agentId || t.harness) === seat.agentId && (t.accountId || t.account || 'default') === seat.accountId
    );
    const chosenId = (defaultSeatMode === 'custom' && composerMatch && composerMatch.modelId)
      || seat.bestModelId
      || (seat.models[0] && seat.models[0].id)
      || '';
    const models = Array.isArray(seat.models) ? seat.models : [];
    const options = models.some(m => m.id === chosenId)
      ? models
      : [{ id: chosenId, label: chosenId }, ...models];
    return `
      <div class="cg-roster-row" data-cg-roster-row="${esc(key)}">
        <label class="cg-roster-check" title="${esc(seat.reason || seat.accountLabel)}">
          <input type="checkbox" data-cg-seat-check="${esc(key)}" data-agent="${esc(seat.agentId)}" data-account="${esc(seat.accountId)}" ${checked ? 'checked' : ''} />
          <span class="cg-roster-name">${esc(seat.accountLabel)}</span>
          ${seat.tag ? `<span class="cg-roster-tag">${esc(seat.tag)}</span>` : ''}
        </label>
        <select class="cg-select" data-cg-seat-model="${esc(key)}" aria-label="Model for ${esc(seat.accountLabel)}">
          ${options.map(m => `<option value="${esc(m.id)}" ${m.id === chosenId ? 'selected' : ''}>${esc(m.label || m.id)}</option>`).join('')}
        </select>
      </div>
    `;
  };

  const renderSeatPreviewHtml = (plan, { multiVision = false, requireWeb = false } = {}) => {
    const rec = Array.isArray(plan && plan.recommended) ? plan.recommended : [];
    const other = Array.isArray(plan && plan.other) ? plan.other : [];
    if (!rec.length) {
      return '<div class="cg-roster-hint">Automatically selects latest frontier models across available default accounts.</div>';
    }
    const chips = rec.map(s =>
      `<span class="cg-frontier-chip" title="${esc(s.frontierLabel || '')}"><strong>${esc(s.accountLabel)}</strong> · ${esc(s.bestModelLabel)}</span>`
    ).join('');
    const planner = (requireWeb && plan && plan.primaryWebPlanner) || (plan && plan.primaryPlanner) || null;
    const plannerLabel = planner ? `${planner.accountLabel} · ${planner.modelLabel}` : `${rec[0].accountLabel} · ${rec[0].bestModelLabel}`;
    const stage2Note = multiVision && rec.length >= 2
      ? `<div class="cg-roster-hint"><strong>Stage 2 cross-pollination:</strong> all ${Math.min(4, rec.length)} frontier models propose in parallel → <strong>${esc(plannerLabel)}</strong> synthesizes one unified plan.</div>`
      : `<div class="cg-roster-hint"><strong>First planner:</strong> ${esc(plannerLabel)} (workers then spread across all ${rec.length} frontier models).</div>`;
    const skippedNote = other.length
      ? `<div class="cg-roster-hint">Skips ${other.map(s => `${s.accountLabel}${s.tag ? ` (${s.tag})` : ''}`).join(', ')} unless explicitly picked.</div>`
      : '';
    return `<div class="cg-frontier-chips">${chips}</div>${stage2Note}${skippedNote}`;
  };

  const renderSeatPickerHtml = plan => {
    const rec = Array.isArray(plan && plan.recommended) ? plan.recommended : [];
    const other = Array.isArray(plan && plan.other) ? plan.other : [];
    const isChecked = seat => {
      if (defaultSeatMode === 'custom') {
        return composerTargets.some(
          t => (t.agentId || t.harness) === seat.agentId && (t.accountId || t.account || 'default') === seat.accountId
        );
      }
      return Boolean(seat.recommended);
    };
    const recHtml = rec.map((s, i) => renderSeatRow(s, `rec-${i}`, isChecked(s))).join('');
    const otherCheckedCount = other.filter(isChecked).length;
    const otherHtml = other.length ? `
      <details class="cg-roster-other" ${otherCheckedCount > 0 ? 'open' : ''}>
        <summary>Other accounts &amp; older harnesses (${other.length})</summary>
        <div class="cg-roster-other-body">
          ${other.map((s, i) => renderSeatRow(s, `oth-${i}`, isChecked(s))).join('')}
        </div>
      </details>
    ` : '';
    return `${recHtml}${otherHtml}`;
  };

  backdrop.innerHTML = `
    <div class="cg-modal">
      <header class="cg-modal-head">
        <div>
          <div class="cg-modal-title">❖ Build with Compute Graph</div>
          <div class="cg-modal-sub">Ground truth → Vision &amp; Plan → Parallel worktrees → Real verification → Delivery Brief</div>
        </div>
        <button type="button" class="icon-btn" data-cg-close aria-label="Close">✕</button>
      </header>
      <form class="cg-modal-form" data-cg-form>
        <label class="cg-field">
          <span class="cg-label">What artifact or system should be built?</span>
          <textarea class="cg-textarea" name="goal" rows="4" required placeholder="Describe the finished module, feature, package, or system you want built and verified…">${esc(initialGoal)}</textarea>
        </label>

        <div class="cg-form-grid">
          <label class="cg-field">
            <span class="cg-label">Graph depth</span>
            <select class="cg-select" name="sizing">
              <option value="auto" selected>Auto (recommended)</option>
              <option value="light">Light — focused module (3 moments)</option>
              <option value="standard">Standard — multi-file feature + simplify</option>
              <option value="deep">Deep — system + cross-family audit</option>
            </select>
          </label>
          <label class="cg-field">
            <span class="cg-label">Workspace</span>
            <input class="cg-input" type="text" name="cwd" value="${esc(resolvedCwd)}" placeholder="Workspace directory path" />
          </label>
        </div>

        <div class="cg-field" data-cg-seats-section ${(seatPlan.recommended.length || seatPlan.other.length) ? '' : 'hidden'}>
          <span class="cg-label">Models &amp; accounts</span>
          <select class="cg-select" name="seatMode" data-cg-seat-mode>
            <option value="auto" ${defaultSeatMode === 'auto' ? 'selected' : ''}>Auto — latest frontier across default accounts (recommended)</option>
            <option value="custom" ${defaultSeatMode === 'custom' ? 'selected' : ''}>Pick specific models / accounts</option>
          </select>
          <div class="cg-roster-preview" data-cg-roster-hint ${defaultSeatMode === 'custom' ? 'hidden' : ''}>${renderSeatPreviewHtml(seatPlan)}</div>
          <div class="cg-roster-list" data-cg-roster-list ${defaultSeatMode === 'auto' ? 'hidden' : ''}>${renderSeatPickerHtml(seatPlan)}</div>
        </div>

        <label class="cg-check-row">
          <input type="checkbox" name="multiModelVision" data-cg-multi-vision />
          <span><strong>Cross-pollinate Vision across models</strong> (parallel independent proposals → unified synthesis; auto-on in Deep)</span>
        </label>

        <label class="cg-check-row">
          <input type="checkbox" name="pauseAtGate" />
          <span><strong>Pause at Vision Gate</strong> before launching workers (lets you inspect or edit the plan first)</span>
        </label>

        <details class="cg-advanced">
          <summary>More options</summary>
          <div class="cg-advanced-body">
            <label class="cg-check-row">
              <input type="checkbox" name="autoApply" />
              <span>Auto-apply verified changes to working tree on pass (default: explicit Apply button)</span>
            </label>
            <div class="cg-form-grid">
              <label class="cg-field">
                <span class="cg-label">Live web search</span>
                <select class="cg-select" name="webSearchMode">
                  <option value="auto" selected>Auto (only when warranted &amp; available)</option>
                  <option value="on">Require live web search</option>
                  <option value="off">Offline / local ground truth only</option>
                </select>
              </label>
              <label class="cg-field">
                <span class="cg-label">Max budget (USD)</span>
                <input class="cg-input" type="number" name="maxBudgetUsd" min="0.5" max="500" step="0.5" placeholder="Default by sizing" />
              </label>
              <label class="cg-field">
                <span class="cg-label">Max parallel workers</span>
                <input class="cg-input" type="number" name="maxConcurrency" min="1" max="12" step="1" value="4" />
              </label>
            </div>
          </div>
        </details>

        <div class="cg-modal-error" data-cg-error hidden></div>

        <footer class="cg-modal-foot">
          <button type="button" class="ghost-btn" data-cg-close>Cancel</button>
          <button type="submit" class="btn-primary" data-cg-submit>❖ Launch Compute Graph</button>
        </footer>
      </form>
    </div>
  `;

  const close = () => {
    modalClosed = true;
    document.removeEventListener('keydown', onKey);
    backdrop.remove();
  };
  const onKey = e => { if (e.key === 'Escape') close(); };
  document.addEventListener('keydown', onKey);
  backdrop.addEventListener('click', e => {
    if (e.target === backdrop || e.target.closest('[data-cg-close]')) close();
  });

  const form = backdrop.querySelector('[data-cg-form]');
  const errEl = backdrop.querySelector('[data-cg-error]');
  const submitBtn = backdrop.querySelector('[data-cg-submit]');
  const seatsSection = backdrop.querySelector('[data-cg-seats-section]');
  const seatModeSel = backdrop.querySelector('[data-cg-seat-mode]');
  const rosterHintEl = backdrop.querySelector('[data-cg-roster-hint]');
  const rosterListEl = backdrop.querySelector('[data-cg-roster-list]');
  const sizingSel = backdrop.querySelector('select[name="sizing"]');
  const wsSel = backdrop.querySelector('select[name="webSearchMode"]');
  const multiVisionChk = backdrop.querySelector('[data-cg-multi-vision]');
  let userTouchedMultiVision = false;

  const syncPreview = () => {
    if (!rosterHintEl) return;
    const multiOn = Boolean(multiVisionChk && multiVisionChk.checked);
    const reqWeb = Boolean(wsSel && wsSel.value === 'on');
    rosterHintEl.innerHTML = renderSeatPreviewHtml(seatPlan, { multiVision: multiOn, requireWeb: reqWeb });
  };
  if (multiVisionChk) {
    multiVisionChk.addEventListener('change', () => {
      userTouchedMultiVision = true;
      syncPreview();
    });
  }
  if (sizingSel && multiVisionChk) {
    sizingSel.addEventListener('change', () => {
      if (!userTouchedMultiVision) {
        multiVisionChk.checked = sizingSel.value === 'deep';
      }
      syncPreview();
    });
  }
  if (wsSel) {
    wsSel.addEventListener('change', syncPreview);
  }
  if (seatModeSel && rosterListEl && rosterHintEl) {
    seatModeSel.addEventListener('change', () => {
      const custom = seatModeSel.value === 'custom';
      rosterListEl.hidden = !custom;
      rosterHintEl.hidden = custom;
    });
    rosterListEl.addEventListener('change', () => { userTouchedSeats = true; });
  }

  // Hydrate exact backend Frontier Router recommendations (single source of truth!)
  const seatsQs = new URLSearchParams();
  if (resolvedCwd) seatsQs.set('cwd', resolvedCwd);
  if (resolvedProj) seatsQs.set('projectId', resolvedProj);
  api(`/api/v2/graphs/seats${seatsQs.toString() ? `?${seatsQs.toString()}` : ''}`)
    .then(plan => {
      if (modalClosed || !plan || (!Array.isArray(plan.recommended) && !Array.isArray(plan.other))) return;
      seatPlan = plan;
      if (seatsSection && (plan.recommended.length || plan.other.length)) seatsSection.hidden = false;
      syncPreview();
      if (rosterListEl && !userTouchedSeats) rosterListEl.innerHTML = renderSeatPickerHtml(plan);
    })
    .catch(() => {});

  form.addEventListener('submit', async e => {
    e.preventDefault();
    const fd = new FormData(form);
    const goalText = String(fd.get('goal') || '').trim();
    if (!goalText) return;
    const effectiveCwd = String(fd.get('cwd') || '').trim();
    const sizing = String(fd.get('sizing') || 'auto');
    const pauseAtGate = fd.get('pauseAtGate') === 'on';
    const multiModelVision = multiVisionChk
      ? (userTouchedMultiVision ? Boolean(multiVisionChk.checked) : (sizing === 'auto' ? 'auto' : Boolean(multiVisionChk.checked)))
      : 'auto';
    const autoApply = fd.get('autoApply') === 'on';
    const wsMode = String(fd.get('webSearchMode') || 'auto');
    const maxBudgetRaw = String(fd.get('maxBudgetUsd') || '').trim();
    const maxConc = Number(fd.get('maxConcurrency') || 4);
    const seatMode = String(fd.get('seatMode') || 'auto');

    const roster = [];
    if (seatMode === 'custom' && rosterListEl) {
      const checks = rosterListEl.querySelectorAll('[data-cg-seat-check]');
      for (const chk of checks) {
        if (!chk.checked) continue;
        const key = chk.dataset.cgSeatCheck;
        const sel = rosterListEl.querySelector(`[data-cg-seat-model="${key}"]`);
        roster.push({
          agentId: chk.dataset.agent,
          accountId: chk.dataset.account || 'default',
          modelId: sel ? sel.value : '',
        });
      }
      if (!roster.length) {
        errEl.textContent = 'Select at least one model/account, or switch back to Auto frontier.';
        errEl.hidden = false;
        return;
      }
    }

    errEl.hidden = true;
    submitBtn.disabled = true;
    submitBtn.textContent = 'Launching…';
    try {
      let convId = conversationId || store.activeConvId || null;
      if (!convId) {
        const created = await api('/api/v2/conversations', {
          method: 'POST',
          body: {
            title: `❖ ${goalText.slice(0, 56)}`,
            cwd: effectiveCwd,
            projectId: resolvedProj,
          },
        });
        convId = created && created.conversation ? created.conversation.id : null;
        if (convId) await store.openConversation(convId);
      }

      const body = {
        goal: goalText,
        cwd: effectiveCwd,
        projectId: resolvedProj,
        conversationId: convId,
        sizing,
        pauseAtGate,
        multiModelVision,
        autoApply,
        maxConcurrency: maxConc,
        roster,
        ...(wsMode === 'on' ? { webSearch: true } : wsMode === 'off' ? { webSearch: false, offline: true } : {}),
        ...(maxBudgetRaw ? { maxBudgetUsd: Number(maxBudgetRaw) } : {}),
      };
      const detail = await api('/api/v2/graphs/runs', { method: 'POST', body });
      close();
      if (detail && detail.run) {
        store.upsertComputeGraphRun(detail.run, detail);
        if (onStarted) onStarted(detail.run.id, detail);
        onToast(`Compute Graph launched (${detail.run.sizing}).`);
      }
    } catch (err) {
      errEl.textContent = (err && err.message) || 'Could not start Compute Graph.';
      errEl.hidden = false;
      submitBtn.disabled = false;
      submitBtn.textContent = '❖ Launch Compute Graph';
    }
  });

  document.body.appendChild(backdrop);
  const ta = backdrop.querySelector('textarea[name="goal"]');
  if (ta) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }
}

// ---- 3. Artifact-First Compute Graph Studio Controller -----------------------

export class ComputeGraphStudioController {
  constructor(rootEl, store, {
    onOpenConversation = null,
    onOpenTrace = null,
    onNewGraph = null,
    onOpenChange = null,
    onToast = () => {},
  } = {}) {
    this.el = rootEl;
    this.store = store;
    this.onOpenConversation = onOpenConversation;
    this.onOpenTrace = onOpenTrace;
    this.onNewGraph = onNewGraph;
    this.onOpenChange = onOpenChange;
    this.onToast = onToast;

    this._open = false;
    this.runId = null;
    this.detail = null;
    this.selectedNodeId = null;
    this.loading = false;
    this.error = null;
    this._gateEditOpen = false;
    this._gateEditText = '';
    this._pollTimer = null;

    this._unsub = store.subscribe(reason => {
      if (reason !== 'compute_graph' || !this._open) return;
      if (this.runId && store.activeGraphDetail && store.activeGraphDetail.run && store.activeGraphDetail.run.id === this.runId) {
        this.detail = store.activeGraphDetail;
        this.render();
      } else if (this.runId) {
        this.refresh(this.runId, { quiet: true }).catch(() => {});
      }
    });
  }

  isOpen() {
    return this._open;
  }

  _startPollIfRunning() {
    this._stopPoll();
    if (!this._open || !this.runId) return;
    const status = this.detail && this.detail.run && this.detail.run.status;
    if (status === 'running' || status === 'pending') {
      this._pollTimer = setInterval(() => {
        if (!this._open || !this.runId) { this._stopPoll(); return; }
        const st = this.detail && this.detail.run && this.detail.run.status;
        if (st !== 'running' && st !== 'pending') { this._stopPoll(); return; }
        this.refresh(this.runId, { quiet: true }).catch(() => {});
      }, 3500);
    }
  }

  _stopPoll() {
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
  }

  async open(runId = null) {
    const cgMeta = this.store.conversation && this.store.conversation.meta && this.store.conversation.meta.computeGraph;
    if (cgMeta && cgMeta.nodeId && !runId) {
      this.selectedNodeId = cgMeta.nodeId;
    }
    this._open = true;
    this.el.hidden = false;
    if (this.onOpenChange) this.onOpenChange(true);
    this.loading = true;
    this.render();

    // Always fetch all visible runs so the Run Switcher can reopen any run across projects!
    const allRuns = await this.store.loadComputeGraphs({ all: true }).catch(() => []);
    const activeProj = (this.store.conversation && this.store.conversation.projectId)
      || this.store.draftProjectId
      || this.store.selectedProjectId
      || '';
    const projectMatch = activeProj ? allRuns.find(r => r && r.projectId === activeProj) : null;
    const targetId = runId
      || (cgMeta && cgMeta.runId)
      || (this.store.computeGraphs && this.store.computeGraphs[0] && this.store.computeGraphs[0].id)
      || (projectMatch && projectMatch.id)
      || this.runId
      || (allRuns[0] && allRuns[0].id)
      || null;

    if (targetId) {
      await this.refresh(targetId);
    } else {
      this.loading = false;
      this.render();
    }
  }

  close() {
    if (!this._open) return;
    this._stopPoll();
    this._open = false;
    this.el.hidden = true;
    if (this.onOpenChange) this.onOpenChange(false);
  }

  destroy() {
    this._stopPoll();
    if (this._unsub) this._unsub();
  }

  async refresh(runId = this.runId, { quiet = false } = {}) {
    if (!runId) return null;
    this.runId = runId;
    if (!quiet) {
      this.loading = true;
      this.error = null;
      this.render();
    }
    try {
      const detail = await this.store.loadComputeGraph(runId);
      if (!detail || !detail.run) {
        this.error = 'Compute Graph run not found.';
      } else {
        this.detail = detail;
        this.error = null;
        if (!this.selectedNodeId && Array.isArray(detail.nodes) && detail.nodes.length) {
          const failed = detail.nodes.find(n => n.status === 'failed');
          const running = detail.nodes.find(n => n.status === 'running' || n.status === 'paused_gate');
          this.selectedNodeId = (failed || running || detail.nodes[detail.nodes.length - 1]).nodeId;
        }
      }
    } catch (e) {
      this.error = (e && e.message) || 'Could not load Compute Graph.';
    } finally {
      this.loading = false;
      if (this._open) {
        this.render();
        this._startPollIfRunning();
      }
    }
    return this.detail;
  }

  async _runAction(label, fn) {
    try {
      const res = await fn();
      if (res && res.run) {
        this.store.upsertComputeGraphRun(res.run, res.nodes ? res : null);
      }
      await this.refresh(this.runId, { quiet: true });
      if (label) this.onToast(label);
    } catch (e) {
      this.onToast((e && e.message) || 'Action failed.');
    }
  }

  render() {
    if (!this.el) return;
    const allRuns = Array.isArray(this.store.allComputeGraphs) && this.store.allComputeGraphs.length
      ? this.store.allComputeGraphs
      : (Array.isArray(this.store.computeGraphs) ? this.store.computeGraphs : []);
    const runs = allRuns;
    const detail = this.detail;
    const run = detail && detail.run;
    const nodes = (detail && Array.isArray(detail.nodes)) ? detail.nodes : [];

    if (this.loading && !run) {
      this.el.innerHTML = `<div class="cg-studio-empty">Loading Compute Graph…</div>`;
      return;
    }
    if (this.error && !run) {
      this.el.innerHTML = `
        <div class="cg-studio-empty">
          <p>${esc(this.error)}</p>
          <button type="button" class="ghost-btn" data-cg-close>Close Studio</button>
        </div>`;
      this._bindEvents();
      return;
    }
    if (!run) {
      this.el.innerHTML = `
        <div class="cg-studio-empty">
          <div class="cg-empty-title">❖ Compute Graph Studio</div>
          <p>No Compute Graph runs yet. Use <code>/graph &lt;goal&gt;</code> or click below to launch a verified build.</p>
          <div class="cg-prov-jumps" style="justify-content:center;margin-top:12px;">
            ${this.onNewGraph ? `<button type="button" class="btn-primary" data-cg-new>❖ New Compute Graph…</button>` : ''}
            <button type="button" class="ghost-btn" data-cg-close>Close Studio</button>
          </div>
        </div>`;
      this._bindEvents();
      return;
    }

    const st = cgStatusMeta(run.status);
    const elapsed = fmtDurationBetween(run.startedAt || run.createdAt, run.finishedAt);
    const canApply = run.status === 'completed' && run.merge && run.merge.mergedCommit && !run.appliedAt;
    const isBudgetFailed = run.status === 'failed' && /budget cap/i.test(String(run.errorText || ''));
    const suggestedNextCap = Math.max(50, Math.ceil(((Number(run.spentUsd || 0)) + 25) / 10) * 10);
    const vision = run.vision || null;
    const delivery = run.delivery || null;
    const verifyReport = latestVerifyReportFromNodes(nodes);
    const proposalNodes = nodes.filter(n => n && (n.role === 'propose' || String(n.nodeId || '').startsWith('propose_')));
    const hasProposals = proposalNodes.length > 0;

    // Group nodes into calm topological stages
    const stageMap = new Map();
    for (const n of nodes) {
      const b = stageBucketForNode(n, hasProposals);
      if (!stageMap.has(b.idx)) stageMap.set(b.idx, { idx: b.idx, label: b.label, nodes: [] });
      stageMap.get(b.idx).nodes.push(n);
    }
    const stages = [...stageMap.values()].sort((a, b) => a.idx - b.idx);
    const selectedNode = nodes.find(n => n.nodeId === this.selectedNodeId) || nodes[0] || null;

    this.el.innerHTML = `
      <div class="cg-studio-shell">
        <header class="cg-studio-head">
          <div class="cg-studio-head-left">
            <span class="cg-studio-brand">❖ Compute Graph</span>
            ${runs.length >= 1 ? `
              <select class="cg-run-select" data-cg-run-select aria-label="Select Compute Graph run">
                ${runs.map(r => {
                  const proj = r.projectId ? `[${r.projectId}] ` : '';
                  return `<option value="${esc(r.id)}" ${r.id === run.id ? 'selected' : ''}>${esc(cgStatusMeta(r.status).glyph)} ${esc(proj)}${esc((r.goal || '').slice(0, 44))}</option>`;
                }).join('')}
              </select>
            ` : ''}
            <span class="cg-pill" data-tone="${esc(st.tone)}">${esc(st.glyph)} ${esc(st.word)}</span>
            <span class="cg-meta-chip">${esc(run.sizing || 'standard')}</span>
            <span class="cg-meta-chip">${esc(fmtUsd(run.spentUsd))}${run.budget && run.budget.maxUsd != null ? ` / ${esc(fmtUsd(run.budget.maxUsd))}` : ' / ∞'}</span>
            ${elapsed ? `<span class="cg-meta-chip">${esc(elapsed)}</span>` : ''}
          </div>
          <div class="cg-studio-head-right">
            ${this.onNewGraph ? `<button type="button" class="ghost-btn" data-cg-new title="Start a new Compute Graph">+ New</button>` : ''}
            ${run.status === 'paused_gate' ? `<button type="button" class="btn-primary" data-cg-approve-gate>✓ Approve Vision Gate</button>` : ''}
            ${run.status === 'interrupted' ? `<button type="button" class="btn-primary" data-cg-resume-run>▶ Resume from Checkpoint</button>` : ''}
            ${run.status === 'failed' && !isBudgetFailed ? `<button type="button" class="btn-primary" data-cg-retry-failed>▶ Retry Failed Nodes</button>` : ''}
            ${isBudgetFailed ? `<button type="button" class="btn-primary" data-cg-resume-budget="${esc(String(suggestedNextCap))}">▶ Raise Cap to $${esc(String(suggestedNextCap))} &amp; Continue</button>` : ''}
            ${canApply ? `<button type="button" class="btn-primary" data-cg-apply-run>⬇ Apply Verified Changes</button>` : ''}
            ${run.appliedAt ? `<span class="cg-pill" data-tone="ok">✓ applied</span>` : ''}
            ${(run.status === 'running' || run.status === 'paused_gate') ? `<button type="button" class="danger-btn" data-cg-cancel-run>Stop</button>` : ''}
            <button type="button" class="ghost-btn" data-cg-refresh title="Refresh">↻</button>
            <button type="button" class="icon-btn" data-cg-close aria-label="Close Studio">✕</button>
          </div>
        </header>

        <div class="cg-studio-body">
          <div class="cg-studio-main">
            <section class="cg-goal-strip">
              <div class="cg-goal-label">Objective</div>
              <div class="cg-goal-text">${esc(run.goal)}</div>
              ${run.errorText ? `
                <div class="cg-error-banner" data-tone="bad">
                  <div>✗ ${esc(run.errorText)}</div>
                  ${run.status === 'failed' ? `
                    <div class="cg-gate-controls" style="margin-top:8px;">
                      ${isBudgetFailed ? `
                        <label style="display:inline-flex;align-items:center;gap:6px;font-family:var(--font-sans);color:var(--text);">
                          <span>New cap ($):</span>
                          <input type="number" class="cg-input" data-cg-new-budget value="${esc(String(suggestedNextCap))}" min="1" step="5" style="width:92px;padding:4px 8px;" />
                        </label>
                        <button type="button" class="btn-primary" data-cg-resume-custom-budget>▶ Raise Budget &amp; Continue</button>
                        <button type="button" class="cg-btn" data-cg-resume-unlimited>▶ Continue (Unlimited)</button>
                      ` : `
                        <button type="button" class="btn-primary" data-cg-retry-failed>▶ Retry Failed Nodes from Checkpoint</button>
                      `}
                    </div>
                  ` : ''}
                </div>
              ` : ''}
            </section>

            ${delivery ? this._renderDeliveryCard(delivery, run, canApply) : ''}
            ${vision ? this._renderVisionCard(vision, run, proposalNodes) : ''}
            ${(vision && Array.isArray(vision.checks) && vision.checks.length) || verifyReport
              ? this._renderCheckMatrix(vision, verifyReport)
              : ''}

            <section class="cg-dag-section" aria-label="Materialized Artifact DAG">
              <div class="cg-sec-head">
                <span>Materialized Artifact DAG</span>
                <span class="cg-sec-sub">${nodes.length} node${nodes.length === 1 ? '' : 's'} · click any node for provenance</span>
              </div>
              <div class="cg-stages">
                ${stages.map(s => `
                  <div class="cg-stage-col">
                    <div class="cg-stage-title">${esc(s.label)}</div>
                    <div class="cg-stage-nodes">
                      ${s.nodes.map(n => this._renderNodeTile(n, selectedNode && selectedNode.nodeId === n.nodeId)).join('')}
                    </div>
                  </div>
                `).join('')}
              </div>
            </section>
          </div>

          <aside class="cg-provenance" aria-label="Node provenance inspector">
            ${selectedNode ? this._renderProvenance(selectedNode) : '<div class="cg-prov-empty">Select a node to inspect its context, seat, digests, and live conversation.</div>'}
          </aside>
        </div>
      </div>
    `;

    this._bindEvents();
  }

  _renderDeliveryCard(delivery, run, canApply) {
    const merge = run.merge || null;
    return `
      <section class="cg-card cg-card-delivery" data-tone="ok">
        <div class="cg-card-head">
          <strong>✓ Delivery Brief</strong>
          ${canApply ? `<button type="button" class="btn-primary cg-btn-sm" data-cg-apply-run>⬇ Apply Changes</button>` : ''}
          ${run.appliedAt ? `<span class="cg-pill" data-tone="ok">✓ applied (${esc((run.appliedCommit || '').slice(0, 10))})</span>` : ''}
        </div>
        <div class="cg-delivery-headline">${esc(delivery.headline || '')}</div>
        <div class="cg-delivery-cols">
          <div>
            <div class="cg-mini-head">What changed</div>
            <ul class="cg-list">${(delivery.what_changed || []).map(x => `<li>${esc(x)}</li>`).join('')}</ul>
          </div>
          <div>
            <div class="cg-mini-head">Verification</div>
            <ul class="cg-list">${(delivery.verification || []).map(x => `<li>${esc(x)}</li>`).join('')}</ul>
          </div>
        </div>
        ${Array.isArray(delivery.tradeoffs_and_limits) && delivery.tradeoffs_and_limits.length ? `
          <div class="cg-mini-head">Trade-offs &amp; limits</div>
          <ul class="cg-list">${delivery.tradeoffs_and_limits.map(x => `<li>${esc(x)}</li>`).join('')}</ul>
        ` : ''}
        ${merge && merge.diffStat ? `<pre class="cg-pre cg-diff-stat">${esc(merge.diffStat)}</pre>` : ''}
      </section>
    `;
  }

  _renderVisionCard(vision, run, proposalNodes = []) {
    const isPaused = run.status === 'paused_gate';
    const planJson = this._gateEditText || JSON.stringify(vision, null, 2);
    const readyProposals = (Array.isArray(proposalNodes) ? proposalNodes : []).filter(p => p && p.output && p.output.core_bet);
    const tradeoffs = Array.isArray(vision.assumptions_and_tradeoffs) ? vision.assumptions_and_tradeoffs : [];
    return `
      <section class="cg-card cg-card-vision">
        <div class="cg-card-head">
          <strong>◈ ${readyProposals.length >= 2 ? `Synthesized Vision &amp; Core Bet (${readyProposals.length} models)` : 'Vision &amp; Core Bet'}</strong>
          ${isPaused ? `<span class="cg-pill" data-tone="warn">◈ awaiting approval</span>` : ''}
        </div>
        <p class="cg-core-bet">${esc(vision.core_bet || '')}</p>
        <div class="cg-vision-cols">
          <div>
            <div class="cg-mini-head">Load-bearing</div>
            <ul class="cg-list">${(vision.load_bearing || []).map(x => `<li>${esc(x)}</li>`).join('')}</ul>
          </div>
          <div>
            <div class="cg-mini-head">Non-goals</div>
            <ul class="cg-list">${(vision.non_goals || []).map(x => `<li>${esc(x)}</li>`).join('')}</ul>
          </div>
        </div>
        ${tradeoffs.length ? `
          <div class="cg-vision-tradeoffs">
            <div class="cg-mini-head">${readyProposals.length >= 2 ? 'Synthesis choices &amp; trade-offs' : 'Assumptions &amp; trade-offs'}</div>
            <ul class="cg-list">${tradeoffs.map(x => `<li>${esc(x)}</li>`).join('')}</ul>
          </div>
        ` : ''}
        ${readyProposals.length ? `
          <details class="cg-proposals-compare" ${isPaused ? 'open' : ''}>
            <summary>Compare ${readyProposals.length} independent model proposal${readyProposals.length === 1 ? '' : 's'}</summary>
            <div class="cg-proposals-grid">
              ${readyProposals.map(p => {
                const badge = seatBadgeText(p.seat) || p.title || p.nodeId;
                const prims = Array.isArray(p.output.architecture_and_primitives) ? p.output.architecture_and_primitives.slice(0, 4) : [];
                const steal = Array.isArray(p.output.prior_art_to_steal) ? p.output.prior_art_to_steal.slice(0, 2) : [];
                return `
                  <div class="cg-proposal-card">
                    <div class="cg-proposal-head">
                      <strong>${esc(badge)}</strong>
                      <button type="button" class="cg-btn cg-btn-sm" data-cg-node="${esc(p.nodeId)}">Inspect</button>
                    </div>
                    <p class="cg-proposal-bet">${esc(p.output.core_bet)}</p>
                    ${prims.length ? `<ul class="cg-list">${prims.map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
                    ${steal.length ? `<div class="cg-proposal-steal"><strong>Prior art:</strong> ${esc(steal.join(' · '))}</div>` : ''}
                  </div>
                `;
              }).join('')}
            </div>
          </details>
        ` : ''}
        ${isPaused ? `
          <div class="cg-gate-controls">
            <button type="button" class="btn-primary" data-cg-approve-gate>✓ Approve &amp; Launch Workers</button>
            <button type="button" class="ghost-btn" data-cg-toggle-edit>${this._gateEditOpen ? 'Hide Plan JSON' : 'Edit Plan JSON…'}</button>
          </div>
          ${this._gateEditOpen ? `
            <div class="cg-gate-editor">
              <textarea class="cg-code-textarea" rows="12" data-cg-gate-json>${esc(planJson)}</textarea>
              <div class="cg-gate-editor-foot">
                <button type="button" class="btn-primary" data-cg-approve-edited>✓ Save Edited Plan &amp; Launch</button>
              </div>
            </div>
          ` : ''}
        ` : ''}
      </section>
    `;
  }

  _renderCheckMatrix(vision, verifyReport) {
    const planned = (vision && Array.isArray(vision.checks)) ? vision.checks : [];
    const observedMap = new Map();
    if (verifyReport && Array.isArray(verifyReport.checks)) {
      for (const c of verifyReport.checks) observedMap.set(c.id, c);
    }
    const rows = planned.length
      ? planned.map(ch => ({ ...ch, obs: observedMap.get(ch.id) || null }))
      : ((verifyReport && verifyReport.checks) || []).map(c => ({ id: c.id, description: c.description || c.id, command: c.command || '', obs: c }));

    return `
      <section class="cg-card cg-card-checks">
        <div class="cg-card-head">
          <strong>Default-FAIL Check Matrix</strong>
          <span class="cg-sec-sub">${verifyReport ? esc(verifyReport.summary || '') : 'Pending execution'}</span>
        </div>
        <div class="cg-checks-list">
          ${rows.map(r => {
            const obs = r.obs;
            const tone = !obs ? 'idle' : (obs.passed ? 'ok' : 'bad');
            const badge = !obs ? '○ PENDING' : (obs.passed ? '✓ PASS' : `✗ FAIL (${obs.exitCode ?? '?'})`);
            const stderr = obs && !obs.passed ? (obs.stderrTail || obs.combinedOutput || obs.evidence || '') : '';
            return `
              <div class="cg-check-item" data-tone="${esc(tone)}">
                <div class="cg-check-top">
                  <span class="cg-pill" data-tone="${esc(tone)}">${esc(badge)}</span>
                  <strong>${esc(r.id)}</strong>
                  <span class="cg-check-desc">${esc(r.description || '')}</span>
                  ${obs && obs.durationMs != null ? `<span class="cg-check-dur">${esc(String(obs.durationMs))}ms</span>` : ''}
                </div>
                <code class="cg-check-cmd">${esc(r.command || '')}</code>
                ${stderr ? `<pre class="cg-pre cg-check-err">${esc(stderr.slice(-2400))}</pre>` : ''}
              </div>
            `;
          }).join('')}
        </div>
      </section>
    `;
  }

  _renderNodeTile(node, isSelected) {
    const st = cgStatusMeta(node.status);
    const seatTxt = seatBadgeText(node.seat);
    const dur = fmtDurationBetween(node.startedAt, node.finishedAt);
    return `
      <button type="button" class="cg-node-tile ${isSelected ? 'is-selected' : ''}" data-cg-node="${esc(node.nodeId)}" data-tone="${esc(st.tone)}">
        <div class="cg-node-top">
          <span class="cg-node-glyph" data-tone="${esc(st.tone)}">${esc(st.glyph)}</span>
          <span class="cg-node-title">${esc(node.title || node.nodeId)}</span>
        </div>
        <div class="cg-node-meta">
          <span>${esc(st.word)}</span>
          ${seatTxt ? `<span>· ${esc(seatTxt)}</span>` : ''}
          ${dur ? `<span>· ${esc(dur)}</span>` : ''}
          ${node.costUsd > 0 ? `<span>· ${esc(fmtUsd(node.costUsd))}</span>` : ''}
        </div>
        ${node.errorText ? `<div class="cg-node-err-preview">${esc(node.errorText.slice(0, 110))}</div>` : ''}
      </button>
    `;
  }

  _renderProvenance(node) {
    const st = cgStatusMeta(node.status);
    const cm = node.contextManifest || null;
    const outStr = node.output != null
      ? (typeof node.output === 'string' ? node.output : JSON.stringify(node.output, null, 2))
      : '';

    return `
      <div class="cg-prov-inner">
        <div class="cg-prov-head">
          <div>
            <div class="cg-prov-title">${esc(node.title || node.nodeId)}</div>
            <div class="cg-prov-sub"><code>${esc(node.nodeId)}</code> · ${esc(node.kind)} / ${esc(node.role)}</div>
          </div>
          <span class="cg-pill" data-tone="${esc(st.tone)}">${esc(st.glyph)} ${esc(st.word)}</span>
        </div>

        ${node.childConversationId ? `
          <div class="cg-prov-jumps">
            <button type="button" class="cg-btn cg-btn-primary" data-cg-jump-conv="${esc(node.childConversationId)}">Open Conversation →</button>
            <button type="button" class="cg-btn" data-cg-jump-trace="${esc(node.childConversationId)}">◫ Trace Studio</button>
          </div>
        ` : ''}

        ${node.errorText ? `<div class="cg-error-banner" data-tone="bad">✗ ${esc(node.errorText)}</div>` : ''}

        <div class="cg-prov-block">
          <div class="cg-mini-head">Execution Seat &amp; Fit</div>
          <div class="cg-kv"><span>Seat</span><span>${esc(seatBadgeText(node.seat) || 'unassigned')}</span></div>
          ${node.seat && node.seat.family ? `<div class="cg-kv"><span>Family</span><span>${esc(node.seat.family)}</span></div>` : ''}
          ${node.whyChosen ? `<div class="cg-why">${esc(node.whyChosen)}</div>` : ''}
          <div class="cg-kv"><span>Attempts / Cost</span><span>${esc(String(node.attempts || 0))} · ${esc(fmtUsd(node.costUsd))}</span></div>
        </div>

        ${cm ? `
          <div class="cg-prov-block">
            <div class="cg-mini-head">Top-Down Context Manifest</div>
            <div class="cg-kv"><span>Delivery</span><span>${esc(cm.spilled ? 'file_spill' : (cm.delivery || 'inline'))} (${esc(fmtBytes(cm.promptBytes))})</span></div>
            ${cm.prefixDigest ? `<div class="cg-kv"><span>Shared prefix</span><code>${esc(String(cm.prefixDigest).slice(0, 18))}</code></div>` : ''}
            ${cm.spillFilePath ? `<div class="cg-kv"><span>Spill file</span><code>${esc(cm.spillFilePath)}</code></div>` : ''}
            ${Array.isArray(cm.includedTargetFiles) && cm.includedTargetFiles.length
              ? `<div class="cg-kv"><span>Target files</span><span>${esc(cm.includedTargetFiles.join(', '))}</span></div>`
              : ''}
          </div>
        ` : ''}

        <div class="cg-prov-block">
          <div class="cg-mini-head">Content-Addressed Provenance</div>
          ${node.actionDigest ? `<div class="cg-kv"><span>Action digest</span><code>${esc(String(node.actionDigest).slice(0, 20))}</code></div>` : ''}
          ${node.outputDigest ? `<div class="cg-kv"><span>Output digest</span><code>${esc(String(node.outputDigest).slice(0, 20))}</code></div>` : ''}
          ${node.worktreeCommit ? `<div class="cg-kv"><span>Worktree commit</span><code>${esc(String(node.worktreeCommit).slice(0, 12))}</code></div>` : ''}
          ${node.worktreeRef ? `<div class="cg-kv"><span>Git ref</span><code>${esc(node.worktreeRef)}</code></div>` : ''}
        </div>

        ${outStr ? `
          <details class="cg-prov-output" ${node.status === 'failed' ? 'open' : ''}>
            <summary>Materialized output (${esc(fmtBytes(outStr.length))})</summary>
            <pre class="cg-pre">${esc(outStr.slice(0, 16000))}${outStr.length > 16000 ? '\n…(truncated in inspector)' : ''}</pre>
          </details>
        ` : ''}
      </div>
    `;
  }

  _bindEvents() {
    this.el.onclick = e => {
      if (e.target.closest('[data-cg-close]')) { this.close(); return; }
      if (e.target.closest('[data-cg-new]') && this.onNewGraph) { this.close(); this.onNewGraph(''); return; }
      if (e.target.closest('[data-cg-refresh]')) { this.refresh(this.runId); return; }
      const nodeBtn = e.target.closest('[data-cg-node]');
      if (nodeBtn) {
        this.selectedNodeId = nodeBtn.dataset.cgNode;
        this.render();
        return;
      }
      const jumpConv = e.target.closest('[data-cg-jump-conv]');
      if (jumpConv && this.onOpenConversation) {
        this.close();
        this.onOpenConversation(jumpConv.dataset.cgJumpConv);
        return;
      }
      const jumpTrace = e.target.closest('[data-cg-jump-trace]');
      if (jumpTrace && this.onOpenTrace) {
        this.close();
        this.onOpenTrace(jumpTrace.dataset.cgJumpTrace);
        return;
      }
      if (e.target.closest('[data-cg-toggle-edit]')) {
        this._gateEditOpen = !this._gateEditOpen;
        this.render();
        return;
      }
      if (e.target.closest('[data-cg-approve-gate]')) {
        this._runAction('Vision Gate approved — launching workers.', () =>
          api(`/api/v2/graphs/runs/${encodeURIComponent(this.runId)}/approve`, { method: 'POST', body: {} })
        );
        return;
      }
      if (e.target.closest('[data-cg-approve-edited]')) {
        const ta = this.el.querySelector('[data-cg-gate-json]');
        this._gateEditText = ta ? ta.value : '';
        let parsed;
        try {
          parsed = JSON.parse(this._gateEditText);
        } catch (err) {
          this.onToast(`Invalid JSON: ${err.message}`);
          return;
        }
        this._gateEditOpen = false;
        this._runAction('Edited Vision Plan approved — launching workers.', () =>
          api(`/api/v2/graphs/runs/${encodeURIComponent(this.runId)}/approve`, {
            method: 'POST',
            body: { patch: { visionPlan: parsed } },
          })
        );
        return;
      }
      if (e.target.closest('[data-cg-resume-run]')) {
        this._runAction('Resuming Compute Graph from last checkpoint.', () =>
          api(`/api/v2/graphs/runs/${encodeURIComponent(this.runId)}/resume`, { method: 'POST', body: {} })
        );
        return;
      }
      if (e.target.closest('[data-cg-retry-failed]')) {
        this._runAction('Continuing from completed checkpoints (retrying failed nodes).', () =>
          api(`/api/v2/graphs/runs/${encodeURIComponent(this.runId)}/resume`, { method: 'POST', body: { retryFailed: true } })
        );
        return;
      }
      const presetBudgetBtn = e.target.closest('[data-cg-resume-budget]');
      if (presetBudgetBtn) {
        const cap = Number(presetBudgetBtn.dataset.cgResumeBudget);
        this._runAction(`Budget raised to $${cap} — continuing from checkpoint.`, () =>
          api(`/api/v2/graphs/runs/${encodeURIComponent(this.runId)}/resume`, {
            method: 'POST',
            body: { retryFailed: true, maxBudgetUsd: cap },
          })
        );
        return;
      }
      if (e.target.closest('[data-cg-resume-custom-budget]')) {
        const inp = this.el.querySelector('[data-cg-new-budget]');
        const cap = inp ? Number(inp.value) : NaN;
        if (!Number.isFinite(cap) || cap <= 0) {
          this.onToast('Enter a valid positive budget cap in USD.');
          return;
        }
        this._runAction(`Budget raised to $${cap} — continuing from checkpoint.`, () =>
          api(`/api/v2/graphs/runs/${encodeURIComponent(this.runId)}/resume`, {
            method: 'POST',
            body: { retryFailed: true, maxBudgetUsd: cap },
          })
        );
        return;
      }
      if (e.target.closest('[data-cg-resume-unlimited]')) {
        this._runAction('Budget cap removed — continuing from checkpoint.', () =>
          api(`/api/v2/graphs/runs/${encodeURIComponent(this.runId)}/resume`, {
            method: 'POST',
            body: { retryFailed: true, maxBudgetUsd: null },
          })
        );
        return;
      }
      if (e.target.closest('[data-cg-apply-run]')) {
        this._runAction('Verified changes applied cleanly to repository.', () =>
          api(`/api/v2/graphs/runs/${encodeURIComponent(this.runId)}/apply`, { method: 'POST', body: {} })
        );
        return;
      }
      if (e.target.closest('[data-cg-cancel-run]')) {
        this._runAction('Compute Graph stopped.', () =>
          api(`/api/v2/graphs/runs/${encodeURIComponent(this.runId)}/cancel`, { method: 'POST', body: {} })
        );
        return;
      }
    };

    const runSelect = this.el.querySelector('[data-cg-run-select]');
    if (runSelect) {
      runSelect.onchange = () => {
        this.selectedNodeId = null;
        this._gateEditOpen = false;
        this._gateEditText = '';
        this.refresh(runSelect.value);
      };
    }
  }
}
