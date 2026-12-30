// Chattering Universal Goal & Cross-Pollinating Autoresearch UI.
//
// Quiet, progressive-disclosure design:
//   - Default setup asks only what matters: What's the goal? + Who works on it?
//     + optional check command. Everything advanced lives in collapsed "More options".
//   - Pinned Goal bar stays 1 quiet line with at most 3 buttons.
//   - Right-panel Goal view reads like a clean lab notebook: best result first,
//     compact round rows, expandable cross-pollination notes & diffs on demand.
//   - Full Light, Dark, Mobile, and 1-bit Binary E-Ink parity.

import { api } from './state.js';
import { esc } from './markdown.js';
import { harnessShortLabel } from './tree-drawer.js';
import { fmtTokens } from './usage.js';

export function goalStatusMeta(status) {
  switch (status) {
    case 'active': return { glyph: '●', word: 'running', tone: 'live' };
    case 'verifying': return { glyph: '◐', word: 'checking', tone: 'live' };
    case 'waiting_reset': return { glyph: '⏳', word: 'waiting for quota', tone: 'warn' };
    case 'paused': return { glyph: '⏸', word: 'paused', tone: 'idle' };
    case 'achieved': return { glyph: '✓', word: 'done', tone: 'ok' };
    case 'blocked': return { glyph: '⚠', word: 'needs input', tone: 'warn' };
    case 'budget_exhausted':
    case 'budget_limited': return { glyph: '■', word: 'limit reached', tone: 'idle' };
    case 'failed': return { glyph: '✗', word: 'failed', tone: 'bad' };
    case 'cancelled': return { glyph: '⊘', word: 'stopped', tone: 'idle' };
    default: return { glyph: '○', word: String(status || 'idle'), tone: 'idle' };
  }
}

export function attemptStatusMeta(status) {
  switch (status) {
    case 'champion': return { glyph: '★', word: 'best', tone: 'ok' };
    case 'improved': return { glyph: '↑', word: 'improved', tone: 'ok' };
    case 'passed': return { glyph: '✓', word: 'passed', tone: 'ok' };
    case 'discarded': return { glyph: '·', word: 'kept previous', tone: 'idle' };
    case 'running': return { glyph: '●', word: 'working', tone: 'live' };
    case 'verifying': return { glyph: '◐', word: 'checking', tone: 'live' };
    case 'rate_limited': return { glyph: '⏳', word: 'quota limit', tone: 'warn' };
    case 'failed': return { glyph: '✗', word: 'failed', tone: 'bad' };
    case 'cancelled': return { glyph: '⊘', word: 'stopped', tone: 'idle' };
    default: return { glyph: '○', word: String(status || 'pending'), tone: 'idle' };
  }
}

function seatPillLabel(s) {
  if (!s) return 'AI';
  const h = harnessShortLabel(s.agentId || '');
  const acct = s.accountId || s.account || 'default';
  if (acct && acct !== 'default') {
    const clean = String(s.accountLabel || acct).replace(new RegExp(`^${h}\\s*`, 'i'), '').replace(/^\(|\)$/g, '').trim();
    return `${h} (${clean || acct})`;
  }
  return h;
}

function seatShortLabel(s) {
  if (!s) return 'AI';
  const base = seatPillLabel(s);
  const mRaw = s.modelLabel || s.modelId || '';
  const m = mRaw && mRaw !== s.agentId ? ` · ${mRaw.includes('/') ? mRaw.slice(mRaw.indexOf('/') + 1) : mRaw}` : '';
  return `${base}${m}`;
}

function seatKey(s) {
  if (!s) return '';
  return `${s.agentId || ''}:${s.accountId || 'default'}:${s.modelId || ''}`;
}

function fmtMetric(val, name = '') {
  if (val == null || !Number.isFinite(Number(val))) return '';
  const n = Number(val);
  const str = Number.isInteger(n) ? String(n) : (Math.abs(n) >= 100 ? n.toFixed(1) : n.toFixed(3).replace(/\.?0+$/, ''));
  return name ? `${name} ${str}` : str;
}

function fmtDuration(sec) {
  const s = Math.max(0, Math.round(Number(sec || 0)));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const r = s % 60;
  return r > 0 ? `${m}m${String(r).padStart(2, '0')}s` : `${m}m`;
}

function fmtCountdown(untilMs) {
  const diff = Math.max(0, Math.round((Number(untilMs || 0) - Date.now()) / 1000));
  if (diff <= 0) return 'now';
  return fmtDuration(diff);
}

function fmtClockTime(ms) {
  try {
    return new Date(Number(ms)).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  } catch {
    return '';
  }
}

export function renderGoalBanner(bannerEl, store, {
  onOpenLedger = null,
  onOpenConversation = null,
  onPauseGoal = null,
  onResumeGoal = null,
  onApplyChampion = null,
} = {}) {
  if (!bannerEl) return;
  const goal = store.goal;
  if (!goal) {
    bannerEl.hidden = true;
    bannerEl.innerHTML = '';
    return;
  }

  const st = goalStatusMeta(goal.status);
  const isLive = goal.status === 'active' || goal.status === 'verifying' || goal.status === 'waiting_reset';
  const canAct = store.canAct !== false;
  const isChildView = Boolean(store.activeConvId && goal.conversationId && store.activeConvId !== goal.conversationId);
  const hasChampionCommit = Boolean(goal.championCommit && goal.baseCommit && goal.meta && goal.meta.repoRoot);
  const alreadyApplied = Boolean(hasChampionCommit && goal.meta && goal.meta.appliedCommit === goal.championCommit);

  const bits = [`Round ${goal.currentRound}/${goal.maxRounds}`];
  if (goal.bestMetric != null) {
    bits.push(`★ ${fmtMetric(goal.bestMetric, goal.metricName)}${goal.metricTarget != null ? ` / ${goal.metricTarget}` : ''}`);
  } else if (goal.percentComplete > 0 && goal.status !== 'achieved') {
    bits.push(`${goal.percentComplete}%`);
  }
  if (goal.status === 'waiting_reset' && goal.waitUntilMs) {
    bits.push(`resumes in ${fmtCountdown(goal.waitUntilMs)}`);
  }

  bannerEl.hidden = false;
  bannerEl.dataset.tone = st.tone;
  bannerEl.innerHTML = `
    <div class="v2-gb-left">
      <div class="v2-gb-top">
        <span class="gp-state" data-tone="${esc(st.tone)}">${st.glyph} ${esc(st.word)}</span>
        <span class="v2-gb-obj" title="${esc(goal.objective)}">${esc(goal.objective)}</span>
        <span class="v2-gb-inline-meta">${esc(bits.join(' · '))}</span>
      </div>
    </div>
    <div class="v2-gb-acts">
      ${isChildView ? `<button type="button" class="v2-sub-open-btn" data-gb-act="root">← Back to goal</button>` : ''}
      ${canAct && hasChampionCommit && !alreadyApplied ? `<button type="button" class="v2-sub-open-btn is-accent" data-gb-act="apply">Apply best</button>` : ''}
      ${canAct && isLive ? `<button type="button" class="v2-sub-open-btn" data-gb-act="pause">Pause</button>` : ''}
      ${canAct && !isLive && goal.status !== 'achieved' ? `<button type="button" class="v2-sub-open-btn" data-gb-act="resume">Resume</button>` : ''}
      <button type="button" class="v2-sub-open-btn" data-gb-act="ledger">Details</button>
    </div>
  `;

  if (!bannerEl._goalBound) {
    bannerEl._goalBound = true;
    bannerEl.addEventListener('click', e => {
      const btn = e.target.closest('[data-gb-act]');
      if (!btn) return;
      const act = btn.dataset.gbAct;
      const h = bannerEl._goalHandlers || {};
      const g = bannerEl._goalRef;
      if (!g) return;
      if (act === 'root' && h.onOpenConversation) h.onOpenConversation(g.conversationId);
      else if (act === 'ledger' && h.onOpenLedger) h.onOpenLedger();
      else if (act === 'pause' && h.onPauseGoal) h.onPauseGoal(g, btn);
      else if (act === 'resume' && h.onResumeGoal) h.onResumeGoal(g, btn);
      else if (act === 'apply' && h.onApplyChampion) h.onApplyChampion(g, null, btn);
    });
  }
  bannerEl._goalRef = goal;
  bannerEl._goalHandlers = {
    onOpenLedger,
    onOpenConversation,
    onPauseGoal,
    onResumeGoal,
    onApplyChampion,
  };
}

export function renderGoalPanel(hostEl, store, {
  onToast = () => {},
  onOpenConversation = null,
  onOpenModal = null,
  onStartGoal = null,
  onEditGoal = null,
  onPauseGoal = null,
  onResumeGoal = null,
  onCrossover = null,
  onApplyChampion = null,
  onClearGoal = null,
} = {}) {
  if (!hostEl) return;
  const goal = store.goal;
  const attempts = Array.isArray(store.goalAttempts) ? store.goalAttempts : [];
  const canAct = store.canAct !== false;

  if (!hostEl._selectedAttemptIds) hostEl._selectedAttemptIds = new Set();
  if (hostEl._pickingCustom === undefined) hostEl._pickingCustom = false;
  const validIds = new Set(attempts.map(a => a.id));
  for (const id of [...hostEl._selectedAttemptIds]) {
    if (!validIds.has(id)) hostEl._selectedAttemptIds.delete(id);
  }

  if (!goal) {
    hostEl.innerHTML = `
      <div class="gp-empty">
        <div class="gp-empty-title">◎ Goals</div>
        <p class="gp-empty-sub">Give one or more AIs an objective to work through autonomously. When you pick 2+, they try different ideas in parallel and learn from each other between rounds.</p>
        ${canAct ? `<button type="button" class="btn-primary" data-gp-start>Start a goal…</button>` : '<div class="gp-muted">Read-only conversation.</div>'}
      </div>
    `;
    const startBtn = hostEl.querySelector('[data-gp-start]');
    if (startBtn && onStartGoal) startBtn.onclick = () => onStartGoal();
    return;
  }

  const st = goalStatusMeta(goal.status);
  const isLive = goal.status === 'active' || goal.status === 'verifying' || goal.status === 'waiting_reset';
  const champ = goal.bestAttemptId ? attempts.find(a => a.id === goal.bestAttemptId) : null;
  const hasChampionCommit = Boolean(goal.championCommit && goal.baseCommit && goal.meta && goal.meta.repoRoot);
  const alreadyApplied = Boolean(hasChampionCommit && goal.meta && goal.meta.appliedCommit === goal.championCommit);

  // Best result card (only when we have a winner)
  const champHtml = champ ? `
    <section class="gp-champ-card">
      <div class="gp-champ-hdr">
        <span class="gp-champ-badge">★ Best</span>
        <span class="gp-champ-agent">${esc(seatPillLabel(champ))} · Round ${champ.roundNum}</span>
        ${champ.metricValue != null ? `<span class="gp-champ-metric">${esc(fmtMetric(champ.metricValue, goal.metricName))}</span>` : ''}
      </div>
      ${champ.keyInsight ? `<div class="gp-champ-insight">${esc(champ.keyInsight)}</div>` : ''}
      <div class="gp-champ-acts">
        ${canAct && hasChampionCommit ? `<button type="button" class="dg-graph-act-btn${alreadyApplied ? '' : ' is-accent'}" data-gp-apply="${esc(champ.id)}">${alreadyApplied ? '✓ Applied' : 'Apply to folder'}</button>` : ''}
        ${champ.childConversationId ? `<button type="button" class="dg-graph-open-btn" data-gp-open-conv="${esc(champ.childConversationId)}">Open chat ↗</button>` : ''}
        ${champ.diffPreview ? `<button type="button" class="dg-graph-act-btn" data-gp-inspect-diff="${esc(champ.id)}">Diff</button>` : ''}
      </div>
    </section>
  ` : '';

  // Metric bars (only if 2+ attempts recorded a number)
  const measured = attempts.filter(a => a.metricValue != null && Number.isFinite(Number(a.metricValue)));
  let metricChartHtml = '';
  if (measured.length > 0) {
    const vals = measured.map(a => Number(a.metricValue));
    const minV = Math.min(...vals);
    const maxV = Math.max(...vals);
    const span = maxV - minV || 1;
    metricChartHtml = `
      <section class="gp-sec">
        <div class="gp-sec-hdr">
          <span>${esc(goal.metricName || 'Score')}</span>
          ${goal.metricTarget != null ? `<span class="gp-mono">target ${esc(String(goal.metricTarget))}</span>` : ''}
        </div>
        <div class="gp-bars">
          ${measured.map(a => {
            const v = Number(a.metricValue);
            const norm = vals.length === 1
              ? 100
              : goal.metricDirection === 'minimize'
                ? Math.max(12, Math.round(((maxV - v) / span) * 88 + 12))
                : Math.max(12, Math.round(((v - minV) / span) * 88 + 12));
            const isChamp = a.id === goal.bestAttemptId;
            return `
              <div class="gp-bar-row${isChamp ? ' is-champ' : ''}">
                <span class="gp-bar-lbl" title="${esc(seatShortLabel(a))}">R${a.roundNum} ${esc(harnessShortLabel(a.agentId))}${a.kind === 'crossover' ? '⇄' : ''}</span>
                <div class="gp-bar-track"><div class="gp-bar-fill" style="width:${norm}%"></div></div>
                <span class="gp-bar-val">${isChamp ? '★ ' : ''}${esc(fmtMetric(v))}</span>
              </div>
            `;
          }).join('')}
        </div>
      </section>
    `;
  }

  // Group attempts by round (newest first)
  const roundsMap = new Map();
  for (const a of attempts) {
    const r = Number(a.roundNum || 1);
    if (!roundsMap.has(r)) roundsMap.set(r, []);
    roundsMap.get(r).push(a);
  }
  const roundNums = [...roundsMap.keys()].sort((a, b) => b - a);
  const roundDigests = (goal.meta && goal.meta.roundDigests) || {};
  const picking = Boolean(hostEl._pickingCustom);
  const selectableCount = hostEl._selectedAttemptIds.size;
  const eligibleCrossover = attempts.filter(a => a.status !== 'cancelled' && a.status !== 'rate_limited').length >= 2;

  const roundsHtml = roundNums.length ? roundNums.map(r => {
    const list = roundsMap.get(r) || [];
    const digest = roundDigests[String(r)] || '';
    return `
      <div class="gp-round">
        <div class="gp-round-hdr">
          <span class="gp-round-title">Round ${r}</span>
        </div>
        <div class="gp-attempts">
          ${list.map(a => {
            const ast = attemptStatusMeta(a.status);
            const isChamp = a.id === goal.bestAttemptId;
            const checked = hostEl._selectedAttemptIds.has(a.id);
            const canSelect = a.status !== 'running' && a.status !== 'verifying';
            const canApplyThis = Boolean(canAct && a.headCommit && goal.baseCommit && goal.meta && goal.meta.repoRoot && a.id !== goal.bestAttemptId);
            const takeaway = a.keyInsight || a.hypothesis || (a.errorText ? a.errorText.slice(0, 120) : '');
            const hasDetails = Boolean(a.hypothesis || a.judgeNotes || a.verifyOutput || a.diffStat || a.errorText);
            return `
              <div class="gp-attempt${isChamp ? ' is-champ' : ''}" data-tone="${esc(ast.tone)}" data-attempt-id="${esc(a.id)}">
                <div class="gp-att-top">
                  ${picking ? `<input type="checkbox" data-gp-pick="${esc(a.id)}" ${checked ? 'checked' : ''} ${canSelect ? '' : 'disabled'} aria-label="Select attempt" />` : ''}
                  <span class="gp-att-glyph" data-tone="${esc(ast.tone)}" title="${esc(ast.word)}">${ast.glyph}</span>
                  <span class="gp-att-agent">${esc(seatPillLabel(a))}</span>
                  ${a.kind === 'crossover' ? `<span class="dg-graph-tag">combined</span>` : ''}
                  ${a.metricValue != null ? `<span class="gp-att-score">${esc(fmtMetric(a.metricValue))}</span>` : `<span class="gp-mono">${esc(ast.word)}</span>`}
                  <div class="gp-att-acts">
                    ${a.childConversationId ? `<button type="button" class="dg-graph-open-btn" data-gp-open-conv="${esc(a.childConversationId)}">Open ↗</button>` : ''}
                    ${a.diffPreview ? `<button type="button" class="dg-graph-act-btn" data-gp-inspect-diff="${esc(a.id)}">Diff</button>` : ''}
                    ${canApplyThis ? `<button type="button" class="dg-graph-act-btn" data-gp-apply="${esc(a.id)}">Apply</button>` : ''}
                  </div>
                </div>
                ${takeaway ? `<div class="gp-att-takeaway">${esc(takeaway)}</div>` : ''}
                ${hasDetails ? `
                  <details class="gp-att-details">
                    <summary>Details</summary>
                    <div class="gp-att-details-body">
                      ${a.hypothesis ? `<div><strong>Approach:</strong> ${esc(a.hypothesis)}</div>` : ''}
                      ${a.judgeNotes ? `<div><strong>Review:</strong> ${esc(a.judgeNotes)}</div>` : ''}
                      ${a.errorText ? `<div class="dg-graph-err">${esc(a.errorText)}</div>` : ''}
                      ${a.diffStat ? `<pre class="gp-mini-pre">${esc(a.diffStat)}</pre>` : ''}
                      ${a.verifyOutput ? `<pre class="gp-mini-pre">${esc(a.verifyOutput.slice(-2000))}</pre>` : ''}
                    </div>
                  </details>
                ` : ''}
              </div>
            `;
          }).join('')}
        </div>
        ${digest ? `
          <details class="gp-digest">
            <summary>⇄ What Round ${r} shared with the next round</summary>
            <pre class="gp-mini-pre">${esc(digest)}</pre>
          </details>
        ` : ''}
      </div>
    `;
  }).join('') : `<div class="gp-muted" style="padding:6px 0">Starting first round…</div>`;

  // Quiet team footer (only calls out rate-limited seats)
  const seatStatus = (goal.meta && goal.meta.seatStatus) || {};
  const teamText = (goal.roster || []).map(s => {
    const info = seatStatus[seatKey(s)];
    const cooling = info && info.state === 'cooling_down' && info.resetsAt && info.resetsAt > Date.now();
    return cooling ? `${seatPillLabel(s)} (quota until ${fmtClockTime(info.resetsAt)})` : seatPillLabel(s);
  }).join(' · ');

  const synthOptions = (goal.roster || []).map((s, idx) =>
    `<option value="${idx}">${esc(seatPillLabel(s))}</option>`
  ).join('');

  const summaryBits = [`Round ${goal.currentRound}/${goal.maxRounds}`];
  if (goal.tokensUsed > 0) summaryBits.push(`${fmtTokens(goal.tokensUsed, true)} tok`);
  if (goal.timeUsedSeconds > 0) summaryBits.push(fmtDuration(goal.timeUsedSeconds));

  hostEl.innerHTML = `
    <div class="gp-root">
      <div class="gp-summary">
        <div class="gp-summary-top">
          <span class="gp-state" data-tone="${esc(st.tone)}">${st.glyph} ${esc(st.word)}</span>
          <span class="gp-mono">${esc(summaryBits.join(' · '))}</span>
        </div>
        <div class="gp-objective">${esc(goal.objective)}</div>
        ${goal.currentWork && isLive ? `<div class="gp-muted">${esc(goal.currentWork)}</div>` : ''}
        ${goal.meta && goal.meta.notice ? `<div class="gp-notice">${esc(goal.meta.notice)}</div>` : ''}
        ${goal.errorText ? `<div class="dg-graph-err">${esc(goal.errorText)}</div>` : ''}
        ${canAct ? `
          <div class="gp-controls">
            ${isLive ? `<button type="button" class="dg-graph-act-btn" data-gp-pause>Pause</button>` : (goal.status !== 'achieved' ? `<button type="button" class="dg-graph-act-btn" data-gp-resume>Resume</button>` : '')}
            <button type="button" class="dg-graph-act-btn" data-gp-edit>Edit</button>
            <button type="button" class="dg-graph-act-btn is-danger" data-gp-clear>Clear</button>
          </div>
        ` : ''}
      </div>

      ${champHtml}
      ${metricChartHtml}

      <section class="gp-sec">
        <div class="gp-sec-hdr">
          <span>Attempts</span>
          ${canAct && eligibleCrossover ? `<button type="button" class="text-btn" data-gp-toggle-pick>${picking ? 'Done picking' : 'Pick to combine…'}</button>` : ''}
        </div>
        ${roundsHtml}
      </section>

      ${canAct && eligibleCrossover ? `
        <div class="gp-combine-row">
          ${picking ? `<select class="gp-select gp-select-compact" data-gp-synth-seat aria-label="Who combines">${synthOptions}</select>` : ''}
          <button type="button" class="ghost-btn gp-combine-btn" data-gp-crossover>
            ⇄ Combine ${picking && selectableCount >= 2 ? `${selectableCount} selected` : 'best ideas'}
          </button>
        </div>
      ` : ''}

      ${teamText ? `<div class="gp-team-foot">Working: ${esc(teamText)}${goal.judge ? ` · Reviewer: ${esc(seatPillLabel(goal.judge))}` : ''}</div>` : ''}
    </div>
  `;

  hostEl.onchange = e => {
    const chk = e.target.closest('[data-gp-pick]');
    if (!chk) return;
    const id = chk.dataset.gpPick;
    if (chk.checked) hostEl._selectedAttemptIds.add(id);
    else hostEl._selectedAttemptIds.delete(id);
    const btn = hostEl.querySelector('[data-gp-crossover]');
    if (btn) {
      const n = hostEl._selectedAttemptIds.size;
      btn.textContent = `⇄ Combine ${n >= 2 ? `${n} selected` : 'best ideas'}`;
    }
  };

  hostEl.onclick = e => {
    if (e.target.closest('[data-gp-toggle-pick]')) {
      hostEl._pickingCustom = !hostEl._pickingCustom;
      if (!hostEl._pickingCustom) hostEl._selectedAttemptIds.clear();
      renderGoalPanel(hostEl, store, {
        onToast,
        onOpenConversation,
        onOpenModal,
        onStartGoal,
        onEditGoal,
        onPauseGoal,
        onResumeGoal,
        onCrossover,
        onApplyChampion,
        onClearGoal,
      });
      return;
    }
    const openConv = e.target.closest('[data-gp-open-conv]');
    if (openConv && onOpenConversation) {
      onOpenConversation(openConv.dataset.gpOpenConv);
      return;
    }
    const diffBtn = e.target.closest('[data-gp-inspect-diff]');
    if (diffBtn && onOpenModal) {
      const att = attempts.find(a => a.id === diffBtn.dataset.gpInspectDiff);
      if (!att) return;
      onOpenModal(`
        <div class="modal-hdr">
          <h2>Diff · Round ${att.roundNum} ${esc(seatPillLabel(att))}</h2>
          <button type="button" class="icon-btn" data-close-modal>✕</button>
        </div>
        ${att.diffStat ? `<div class="ci-note">${esc(att.diffStat)}</div>` : ''}
        <pre class="modal-pre">${esc(att.diffPreview || '(No diff captured)')}</pre>
      `);
      return;
    }
    const applyBtn = e.target.closest('[data-gp-apply]');
    if (applyBtn && onApplyChampion) {
      onApplyChampion(goal, applyBtn.dataset.gpApply || null, applyBtn);
      return;
    }
    if (e.target.closest('[data-gp-pause]') && onPauseGoal) {
      onPauseGoal(goal, e.target.closest('[data-gp-pause]'));
      return;
    }
    if (e.target.closest('[data-gp-resume]') && onResumeGoal) {
      onResumeGoal(goal, e.target.closest('[data-gp-resume]'));
      return;
    }
    if (e.target.closest('[data-gp-edit]') && onEditGoal) {
      onEditGoal(goal);
      return;
    }
    if (e.target.closest('[data-gp-clear]') && onClearGoal) {
      onClearGoal(goal, e.target.closest('[data-gp-clear]'));
      return;
    }
    const crossBtn = e.target.closest('[data-gp-crossover]');
    if (crossBtn && onCrossover) {
      const ids = hostEl._selectedAttemptIds.size >= 2 ? [...hostEl._selectedAttemptIds] : [];
      const sel = hostEl.querySelector('[data-gp-synth-seat]');
      const seatIdx = sel ? Number(sel.value) : 0;
      const target = (goal.roster && goal.roster[seatIdx]) || null;
      onCrossover(goal, ids, target, crossBtn);
      return;
    }
    void onToast;
  };
}

export async function openGoalSetupModal({
  store,
  openModal,
  closeModal,
  onToast = () => {},
  initialObjective = '',
  existingGoal = null,
  onStarted = null,
} = {}) {
  if (!store.agents.length) {
    await store.refreshAgents(false).catch(() => {});
  }
  const available = (store.agents || []).filter(c => c && c.available && Array.isArray(c.models) && c.models.length);
  const isEdit = Boolean(existingGoal);
  const existingRoster = isEdit && Array.isArray(existingGoal.roster) ? existingGoal.roster : [];
  const defaultSelected = isEdit
    ? existingRoster
    : (Array.isArray(store.selectedTargets) && store.selectedTargets.length ? store.selectedTargets : []);

  // Pre-select the user's current composer target(s) — or up to 2 distinct harnesses if none
  const checkedIdx = new Set();
  available.forEach((c, idx) => {
    if (defaultSelected.some(t => t.agentId === c.agentId && (t.accountId || 'default') === (c.account || 'default'))) {
      checkedIdx.add(idx);
    }
  });
  if (checkedIdx.size === 0 && available.length > 0) {
    checkedIdx.add(0);
    if (available.length > 1) checkedIdx.add(1);
  }

  const initialModelFor = conn => {
    const match = defaultSelected.find(t => t.agentId === conn.agentId && (t.accountId || 'default') === (conn.account || 'default'));
    if (match && match.modelId) return match.modelId;
    return conn.defaultModelId || (conn.models[0] && conn.models[0].id) || '';
  };

  const isOptimize = isEdit ? existingGoal.mode === 'autoresearch' : false;
  const initStrategy = isEdit ? existingGoal.strategy : 'auto';
  const hasAdvancedSet = isEdit && Boolean(
    existingGoal.judge
    || existingGoal.metricRegex
    || existingGoal.maxTokens
    || existingGoal.maxMinutes
    || existingGoal.plateauRounds
    || existingGoal.autoApply
    || existingGoal.accessMode !== 'full'
  );

  // Simple clickable pills for the main form
  const pillsHtml = available.map((c, idx) => {
    const label = seatPillLabel(c);
    const on = checkedIdx.has(idx);
    return `
      <label class="gp-seat-pill${on ? ' is-on' : ''}" data-seat-pill="${idx}">
        <input type="checkbox" data-gm-seat-check="${idx}" ${on ? 'checked' : ''} />
        <span class="gp-modal-seat-name">${esc(label)}</span>
      </label>
    `;
  }).join('') || '<div class="gp-muted">No available AIs found.</div>';

  // Per-seat model overrides live cleanly inside "More options"
  const advSeatModelsHtml = available.map((c, idx) => {
    const label = seatPillLabel(c);
    const defModel = initialModelFor(c);
    return `
      <div class="gp-adv-seat" data-adv-seat="${idx}">
        <span class="gp-mono">${esc(label)}</span>
        <select class="gp-select" data-gm-seat-model="${idx}" aria-label="Model for ${esc(label)}">
          ${c.models.map(m => `<option value="${esc(m.id)}" ${m.id === defModel ? 'selected' : ''}>${esc(m.label || m.id)}</option>`).join('')}
        </select>
        <select class="gp-select gp-select-sm" data-gm-seat-effort="${idx}" aria-label="Thinking depth for ${esc(label)}">
          ${['quick', 'normal', 'deep', 'max'].map(ef => `<option value="${ef}" ${ef === (store.selectedEffort || 'normal') ? 'selected' : ''}>${ef}</option>`).join('')}
        </select>
      </div>
    `;
  }).join('');

  const judgeOptionsHtml = [
    '<option value="">None</option>',
    ...available.map((c, idx) => {
      const acct = c.account || 'default';
      const selected = isEdit && existingGoal.judge && existingGoal.judge.agentId === c.agentId && (existingGoal.judge.accountId || 'default') === acct;
      return `<option value="${idx}" ${selected ? 'selected' : ''}>${esc(seatPillLabel(c))}</option>`;
    }),
  ].join('');

  openModal(`
    <div class="modal-hdr">
      <h2>${isEdit ? 'Edit goal' : '◎ Start a goal'}</h2>
      <button type="button" class="icon-btn" data-close-modal>✕</button>
    </div>
    <form class="gp-form" id="goalSetupForm">
      <label class="gp-field">
        <span class="gp-lbl">What should get done?</span>
        <textarea class="gp-textarea" id="gmObjective" rows="3" required placeholder="e.g. Make the test suite pass, or make search faster without breaking anything…">${esc(isEdit ? existingGoal.objective : (initialObjective || ''))}</textarea>
      </label>

      <div class="gp-field">
        <div class="gp-lbl-row">
          <span class="gp-lbl">Who works on it</span>
          ${available.length > 1 ? `<button type="button" class="text-btn" id="gmSelectAllSeats">Use all (${available.length})</button>` : ''}
        </div>
        <div class="gp-seat-pills" id="gmSeatsList">${pillsHtml}</div>
        <div class="gp-auto-explain" id="gmAutoExplain"></div>
      </div>

      <div class="gp-field">
        <span class="gp-lbl">How to check it (optional)</span>
        <input type="text" class="gp-input" id="gmVerifyCmd" value="${esc(isEdit ? existingGoal.verifyCmd : '')}" placeholder="e.g. npm test  or  node bench.js" />
      </div>

      <label class="gp-inline-toggle">
        <input type="checkbox" id="gmOptimizeToggle" ${isOptimize ? 'checked' : ''} />
        <span>Keep optimizing a number across rounds</span>
      </label>

      <div class="gp-opt-row" id="gmOptimizeRow" ${isOptimize ? '' : 'hidden'}>
        <label class="gp-field">
          <span class="gp-lbl">Metric</span>
          <input type="text" class="gp-input" id="gmMetricName" value="${esc(isEdit ? existingGoal.metricName : '')}" placeholder="e.g. latency_ms" />
        </label>
        <label class="gp-field">
          <span class="gp-lbl">Better is</span>
          <select class="gp-select" id="gmMetricDir">
            <option value="maximize" ${(!isEdit || existingGoal.metricDirection === 'maximize') ? 'selected' : ''}>Higher ↑</option>
            <option value="minimize" ${(isEdit && existingGoal.metricDirection === 'minimize') ? 'selected' : ''}>Lower ↓</option>
          </select>
        </label>
        <label class="gp-field">
          <span class="gp-lbl">Stop at</span>
          <input type="number" step="any" class="gp-input" id="gmMetricTarget" value="${isEdit && existingGoal.metricTarget != null ? esc(String(existingGoal.metricTarget)) : ''}" placeholder="optional" />
        </label>
      </div>

      <details class="gp-more" id="gmMoreOptions" ${hasAdvancedSet ? 'open' : ''}>
        <summary>More options</summary>
        <div class="gp-more-body">
          <div class="gp-grid-2">
            <label class="gp-field">
              <span class="gp-lbl">How they collaborate</span>
              <select class="gp-select" id="gmStrategy">
                <option value="auto" ${initStrategy === 'auto' ? 'selected' : ''}>Automatic (cross-pollinate if 2+)</option>
                <option value="cross_pollinate" ${initStrategy === 'cross_pollinate' ? 'selected' : ''}>Parallel + share insights</option>
                <option value="compete" ${initStrategy === 'compete' ? 'selected' : ''}>Parallel independent</option>
                <option value="failover" ${initStrategy === 'failover' ? 'selected' : ''}>One at a time (quota failover)</option>
              </select>
            </label>
            <label class="gp-field">
              <span class="gp-lbl">Independent reviewer</span>
              <select class="gp-select" id="gmJudge">${judgeOptionsHtml}</select>
            </label>
          </div>

          <div class="gp-grid-4">
            <label class="gp-field">
              <span class="gp-lbl">Max rounds</span>
              <input type="number" min="1" max="100" class="gp-input" id="gmMaxRounds" value="${isEdit ? esc(String(existingGoal.maxRounds)) : '6'}" />
            </label>
            <label class="gp-field">
              <span class="gp-lbl">Max tokens</span>
              <input type="number" min="1000" step="1000" class="gp-input" id="gmMaxTokens" value="${isEdit && existingGoal.maxTokens ? esc(String(existingGoal.maxTokens)) : ''}" placeholder="—" />
            </label>
            <label class="gp-field">
              <span class="gp-lbl">Max minutes</span>
              <input type="number" min="1" class="gp-input" id="gmMaxMinutes" value="${isEdit && existingGoal.maxMinutes ? esc(String(existingGoal.maxMinutes)) : ''}" placeholder="—" />
            </label>
            <label class="gp-field">
              <span class="gp-lbl">Stop if stuck</span>
              <input type="number" min="0" max="20" class="gp-input" id="gmPlateau" value="${isEdit ? esc(String(existingGoal.plateauRounds || 0)) : '0'}" placeholder="0" title="Stop after N rounds with no improvement" />
            </label>
          </div>

          <div class="gp-grid-2">
            <label class="gp-field">
              <span class="gp-lbl">Permissions</span>
              <select class="gp-select" id="gmAccess">
                <option value="full" ${(isEdit ? existingGoal.accessMode : store.selectedAccess) === 'full' ? 'selected' : ''}>Full access (in isolated copy)</option>
                <option value="ask" ${(isEdit ? existingGoal.accessMode : store.selectedAccess) === 'ask' ? 'selected' : ''}>Ask before tools</option>
                <option value="look" ${(isEdit ? existingGoal.accessMode : store.selectedAccess) === 'look' ? 'selected' : ''}>Read-only</option>
              </select>
            </label>
            <label class="gp-field">
              <span class="gp-lbl">Number regex (optional)</span>
              <input type="text" class="gp-input" id="gmMetricRegex" value="${esc(isEdit ? existingGoal.metricRegex : '')}" placeholder="auto-detect" />
            </label>
          </div>

          ${available.length ? `
            <div class="gp-field">
              <span class="gp-lbl">Models per agent</span>
              <div class="gp-adv-seats">${advSeatModelsHtml}</div>
            </div>
          ` : ''}

          <label class="gp-inline-toggle">
            <input type="checkbox" id="gmAutoApply" ${isEdit && existingGoal.autoApply ? 'checked' : ''} />
            <span>Automatically apply the winning changes when finished (only if folder is clean)</span>
          </label>
        </div>
      </details>

      <div class="gp-modal-foot">
        <button type="button" class="ghost-btn" data-close-modal>Cancel</button>
        <button type="submit" class="btn-primary" id="gmSubmitBtn">${isEdit ? 'Save' : 'Start goal'}</button>
      </div>
    </form>
  `, card => {
    const form = card.querySelector('#goalSetupForm');
    const objEl = card.querySelector('#gmObjective');
    const explainEl = card.querySelector('#gmAutoExplain');
    const optToggle = card.querySelector('#gmOptimizeToggle');
    const optRow = card.querySelector('#gmOptimizeRow');
    const stratSel = card.querySelector('#gmStrategy');

    const syncPillsAndExplain = () => {
      let count = 0;
      for (const pill of card.querySelectorAll('[data-seat-pill]')) {
        const cb = pill.querySelector('input[type="checkbox"]');
        const on = Boolean(cb && cb.checked);
        pill.classList.toggle('is-on', on);
        if (on) count++;
      }
      const strat = stratSel ? stratSel.value : 'auto';
      if (count === 0) {
        explainEl.textContent = 'Pick at least one AI above.';
      } else if (count === 1) {
        explainEl.textContent = 'Runs solo in an isolated copy until done — your files stay untouched until you apply.';
      } else if (strat === 'failover') {
        explainEl.textContent = `${count} AIs take turns, automatically switching if one hits a quota limit.`;
      } else if (strat === 'compete') {
        explainEl.textContent = `${count} AIs try separate approaches in parallel; you keep the best.`;
      } else {
        explainEl.textContent = `${count} AIs try different approaches in parallel and share what works between rounds.`;
      }
    };

    syncPillsAndExplain();

    card.querySelector('#gmSeatsList').addEventListener('change', syncPillsAndExplain);
    if (stratSel) stratSel.addEventListener('change', syncPillsAndExplain);
    if (optToggle && optRow) {
      optToggle.addEventListener('change', () => { optRow.hidden = !optToggle.checked; });
    }

    const selectAllBtn = card.querySelector('#gmSelectAllSeats');
    if (selectAllBtn) {
      selectAllBtn.onclick = () => {
        const cbs = [...card.querySelectorAll('[data-gm-seat-check]')];
        const allOn = cbs.every(cb => cb.checked);
        cbs.forEach((cb, i) => { cb.checked = allOn ? i === 0 : true; });
        syncPillsAndExplain();
      };
    }

    if (objEl) {
      setTimeout(() => objEl.focus(), 20);
      objEl.addEventListener('keydown', e => {
        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
          e.preventDefault();
          form.requestSubmit();
        }
      });
    }

    form.onsubmit = async e => {
      e.preventDefault();
      const objective = String(objEl.value || '').trim();
      if (!objective) {
        onToast('Write what you want done first.');
        return;
      }
      const roster = [];
      for (const cb of card.querySelectorAll('[data-gm-seat-check]')) {
        if (!cb.checked) continue;
        const idx = Number(cb.dataset.gmSeatCheck);
        const conn = available[idx];
        if (!conn) continue;
        const mSel = card.querySelector(`[data-gm-seat-model="${idx}"]`);
        const eSel = card.querySelector(`[data-gm-seat-effort="${idx}"]`);
        const modelId = mSel ? mSel.value : conn.defaultModelId;
        const mObj = (conn.models || []).find(m => m.id === modelId);
        roster.push({
          agentId: conn.agentId,
          accountId: conn.account || 'default',
          modelId,
          modelLabel: (mObj && mObj.label) || modelId || conn.agentId,
          effort: eSel ? eSel.value : (store.selectedEffort || 'normal'),
        });
      }
      if (!roster.length) {
        onToast('Pick at least one AI.');
        return;
      }

      const judgeIdxRaw = card.querySelector('#gmJudge').value;
      let judge = null;
      if (judgeIdxRaw !== '') {
        const jc = available[Number(judgeIdxRaw)];
        if (jc) {
          const defM = (jc.models || []).find(m => m.id === jc.defaultModelId) || jc.models[0];
          judge = {
            agentId: jc.agentId,
            accountId: jc.account || 'default',
            modelId: defM ? defM.id : null,
            modelLabel: defM ? defM.label : jc.agentId,
            effort: 'normal',
          };
        }
      }

      const rawStrategy = stratSel ? stratSel.value : 'auto';
      const resolvedStrategy = rawStrategy === 'auto'
        ? (roster.length >= 2 ? 'cross_pollinate' : 'failover')
        : rawStrategy;

      const mode = optToggle && optToggle.checked ? 'autoresearch' : 'goal';
      const metricTargetRaw = card.querySelector('#gmMetricTarget').value.trim();

      const payload = {
        objective,
        mode,
        strategy: resolvedStrategy,
        roster,
        judge,
        verifyCmd: card.querySelector('#gmVerifyCmd').value.trim(),
        metricName: card.querySelector('#gmMetricName').value.trim(),
        metricDirection: card.querySelector('#gmMetricDir').value,
        metricRegex: card.querySelector('#gmMetricRegex').value.trim(),
        metricTarget: metricTargetRaw !== '' ? Number(metricTargetRaw) : null,
        maxRounds: Math.max(1, Number(card.querySelector('#gmMaxRounds').value) || 6),
        maxTokens: card.querySelector('#gmMaxTokens').value.trim() !== '' ? Number(card.querySelector('#gmMaxTokens').value) : null,
        maxMinutes: card.querySelector('#gmMaxMinutes').value.trim() !== '' ? Number(card.querySelector('#gmMaxMinutes').value) : null,
        plateauRounds: Math.max(0, Number(card.querySelector('#gmPlateau').value) || 0),
        accessMode: card.querySelector('#gmAccess').value,
        autoApply: Boolean(card.querySelector('#gmAutoApply').checked),
      };

      const submitBtn = card.querySelector('#gmSubmitBtn');
      submitBtn.disabled = true;
      submitBtn.textContent = isEdit ? 'Saving…' : 'Starting…';
      try {
        if (isEdit) {
          const res = await api(`/api/v2/goals/${encodeURIComponent(existingGoal.id)}`, {
            method: 'PATCH',
            body: payload,
          });
          if (res && res.goal) {
            store.goal = res.goal;
            store.emit('goal');
          }
          closeModal();
          onToast('Goal updated.');
        } else {
          let convId = store.activeConvId;
          if (!convId) {
            const cwd = store.draftCwd || '';
            const proj = store.projects.find(p => p.path === cwd);
            const created = await api('/api/v2/conversations', {
              method: 'POST',
              body: {
                title: `◎ ${objective.slice(0, 56)}`,
                cwd,
                projectId: proj ? proj.id : (store.selectedProjectId || ''),
                modeKey: store.selectedModeKey || '',
              },
            });
            convId = created.conversation.id;
            await store.openConversation(convId);
          }
          const res = await api(`/api/v2/conversations/${encodeURIComponent(convId)}/goal`, {
            method: 'POST',
            body: payload,
          });
          if (res && res.goal) {
            store.goal = res.goal;
            store.goalAttempts = Array.isArray(res.attempts) ? res.attempts : [];
            store.emit('goal');
          }
          await store.loadConversations().catch(() => {});
          closeModal();
          onToast(`Goal started with ${roster.length} ${roster.length === 1 ? 'AI' : 'AIs'}.`);
          if (typeof onStarted === 'function') onStarted(res, convId);
        }
      } catch (err) {
        onToast((err && err.message) || 'Could not start goal.');
        submitBtn.disabled = false;
        submitBtn.textContent = isEdit ? 'Save' : 'Start goal';
      }
    };
  });
}
