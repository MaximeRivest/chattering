// Unified "What's in Context" Inspector modal for Chattering v2.
// Works across ALL 5 harnesses (Antigravity, Pi, Claude Code, Codex, Muse)
// and degrades cleanly in desktop, mobile, and 1-bit e-ink themes.

import { api } from './state.js';
import { esc } from './markdown.js';
import { fmtTokens, fmtDelta } from './usage.js';

function numFmt(n) {
  const v = Number(n || 0);
  return Number.isFinite(v) ? Math.round(v).toLocaleString() : '0';
}

function harnessLabel(h) {
  switch (String(h || '').toLowerCase()) {
    case 'agy': return 'Antigravity';
    case 'pi': return 'Pi';
    case 'claude': return 'Claude Code';
    case 'codex': return 'Codex';
    case 'muse': return 'Muse Code';
    default: return h || 'Conversation';
  }
}

function renderWindowTab(r) {
  const ctx = Number(r.contextTokens || 0);
  const win = Number(r.contextWindow || 0);
  const pct = win > 0 && ctx > 0 ? Math.min(100, Math.round((ctx / win) * 100)) : null;
  const bd = r.breakdown || {};
  const cacheRead = Number(bd.cacheRead || 0);
  const cacheWrite = Number(bd.cacheWrite || 0);
  const inputNew = Number(bd.inputNew || 0);
  const output = Number(bd.output || 0);
  const thinking = Number(bd.thinking || 0);
  const cachePctOfBar = win > 0 ? Math.min(100, (cacheRead / win) * 100) : (ctx > 0 ? (cacheRead / ctx) * 100 : 0);
  const freshPctOfBar = win > 0 ? Math.min(100 - cachePctOfBar, ((inputNew + cacheWrite) / win) * 100) : (ctx > 0 ? ((inputNew + cacheWrite) / ctx) * 100 : 0);
  const warn = pct != null && pct >= 80;

  const meterHtml = `
    <div class="ci-hero${warn ? ' is-warn' : ''}">
      <div class="ci-hero-top">
        <div class="ci-hero-big">
          ${ctx > 0 ? `${fmtTokens(ctx, true)}${win > 0 ? ` / ${fmtTokens(win, true)}` : ' tokens'}` : 'No model call measured yet'}
          ${pct != null ? `<span class="ci-pct${warn ? ' is-warn' : ''}">${pct}%</span>` : ''}
        </div>
        <div class="ci-hero-sub">
          <span>${esc(harnessLabel(r.harness))}</span>
          ${r.concreteModel || r.model ? `<span>· ${esc(r.concreteModel || r.model)}</span>` : ''}
          ${win > 0 && ctx > 0 ? `<span>· ${fmtTokens(Math.max(0, win - ctx), true)} headroom</span>` : ''}
          ${r.costUsd > 0 ? `<span>· $${r.costUsd >= 0.1 ? r.costUsd.toFixed(2) : r.costUsd.toFixed(4)}</span>` : ''}
        </div>
      </div>
      ${ctx > 0 ? `
        <div class="ci-bar" role="img" aria-label="Context window fill ${pct != null ? pct + '%' : ''}">
          <span class="ci-bar-cached" style="width:${cachePctOfBar.toFixed(2)}%" title="Cached prefix: ${numFmt(cacheRead)} tokens"></span>
          <span class="ci-bar-fresh" style="width:${freshPctOfBar.toFixed(2)}%" title="Uncached / new input: ${numFmt(inputNew + cacheWrite)} tokens"></span>
        </div>
        <div class="ci-stats">
          <div class="ci-stat"><span class="ci-stat-k">Cached prefix</span><span class="ci-stat-v">${numFmt(cacheRead)}${bd.cacheHitPct ? ` (${bd.cacheHitPct}%)` : ''}</span></div>
          <div class="ci-stat"><span class="ci-stat-k">New input</span><span class="ci-stat-v">${numFmt(inputNew)}</span></div>
          ${cacheWrite > 0 ? `<div class="ci-stat"><span class="ci-stat-k">Cache write</span><span class="ci-stat-v">${numFmt(cacheWrite)}</span></div>` : ''}
          <div class="ci-stat"><span class="ci-stat-k">Output</span><span class="ci-stat-v">${numFmt(output)}${thinking > 0 ? ` (${numFmt(thinking)} thinking)` : ''}</span></div>
        </div>
      ` : ''}
    </div>
  `;

  const traj = Array.isArray(r.trajectory) ? r.trajectory : [];
  const maxTok = Math.max(win || 0, ...traj.map(p => Number(p.contextTokens || p.beforeTokens || 0)), 1);
  const trajHtml = traj.length ? `
    <section class="ci-sec">
      <div class="ci-sec-hdr">
        <h3>Context growth per model call (${traj.length})</h3>
        <span class="ci-sec-hint">Newest at bottom · shows what each step added</span>
      </div>
      <div class="ci-traj">
        ${traj.slice(-36).map(pt => {
          if (pt.kind === 'compaction') {
            const drop = pt.beforeTokens && pt.contextTokens ? `${fmtTokens(pt.beforeTokens)} → ${fmtTokens(pt.contextTokens)}` : (pt.beforeTokens ? `from ${fmtTokens(pt.beforeTokens)}` : '');
            return `<div class="ci-traj-row is-compact"><span class="ci-traj-lbl">▤ ${esc(pt.label || 'Compacted')}</span><span class="ci-traj-num">${esc(drop)}</span></div>`;
          }
          const wPct = Math.max(2, Math.min(100, Math.round((Number(pt.contextTokens || 0) / maxTok) * 100)));
          const dStr = pt.delta ? fmtDelta(pt.delta, false) : '';
          const dCls = pt.delta > 15000 ? ' is-big' : pt.delta < 0 ? ' is-drop' : '';
          return `
            <div class="ci-traj-row">
              <span class="ci-traj-lbl" title="${esc(pt.label || '')}">${esc(pt.label || `Call #${pt.seq}`)}</span>
              <span class="ci-traj-bar-wrap"><span class="ci-traj-bar" style="width:${wPct}%"></span></span>
              <span class="ci-traj-num">${fmtTokens(pt.contextTokens, true)}</span>
              <span class="ci-traj-delta${dCls}">${esc(dStr)}</span>
            </div>
          `;
        }).join('')}
      </div>
    </section>
  ` : '';

  const heavy = Array.isArray(r.heaviestItems) ? r.heaviestItems : [];
  const heavyHtml = heavy.length ? `
    <section class="ci-sec">
      <div class="ci-sec-hdr">
        <h3>Heaviest items in active window</h3>
        <span class="ci-sec-hint">Since last compaction · ranked by estimated tokens</span>
      </div>
      <div class="ci-heavy-list">
        ${heavy.map(it => `
          <details class="ci-heavy-item">
            <summary>
              <span class="ci-badge ci-badge-${esc(it.kind)}">${esc(it.kind)}</span>
              <span class="ci-heavy-lbl">${esc(it.label)}</span>
              ${it.detail ? `<span class="ci-heavy-det">${esc(it.detail)}</span>` : ''}
              <span class="ci-heavy-tok">~${fmtTokens(it.estTokens, true)} tok</span>
            </summary>
            ${it.preview ? `<pre class="ci-pre-sm">${esc(it.preview)}</pre>` : ''}
          </details>
        `).join('')}
      </div>
    </section>
  ` : '';

  return `${meterHtml}${trajHtml}${heavyHtml}`;
}

function renderManifest(manifest) {
  if (!manifest || typeof manifest !== 'object') return '';
  const groups = [];
  const addChips = (label, arr) => {
    if (!Array.isArray(arr) || !arr.length) return;
    groups.push(`
      <div class="ci-manifest-row">
        <span class="ci-manifest-k">${esc(label)} (${arr.length})</span>
        <div class="ci-chips">${arr.map(x => `<span class="ci-chip">${esc(x)}</span>`).join('')}</div>
      </div>
    `);
  };
  addChips('Prompt sections', manifest.promptSections);
  addChips('Loaded skills', manifest.skills);
  addChips('Subagents', manifest.subagents);
  addChips('Middlewares', manifest.middlewares);
  addChips('Tools on wire', manifest.tools);
  addChips('Attachments', manifest.attachments);
  addChips('Turn context', manifest.turnContext);
  addChips('Workspaces', manifest.workspaceRoots);

  if (Array.isArray(manifest.lanes) && manifest.lanes.length) {
    const totalBytes = manifest.lanes.reduce((s, l) => s + Number(l.bytes || 0), 0) || 1;
    groups.push(`
      <div class="ci-manifest-row">
        <span class="ci-manifest-k">Input lanes (Muse trace)</span>
        <div class="ci-traj">
          ${manifest.lanes.map(l => {
            const p = Math.max(2, Math.round((Number(l.bytes || 0) / totalBytes) * 100));
            return `<div class="ci-traj-row"><span class="ci-traj-lbl">${esc(l.lane)}${l.destination ? ' → ' + esc(l.destination) : ''}</span><span class="ci-traj-bar-wrap"><span class="ci-traj-bar" style="width:${p}%"></span></span><span class="ci-traj-num">~${fmtTokens(l.estTokens, true)}</span></div>`;
          }).join('')}
        </div>
      </div>
    `);
  }
  return groups.length ? `<div class="ci-manifest">${groups.join('')}</div>` : '';
}

function renderSystemTab(r) {
  const sys = r.system || {};
  const sections = Array.isArray(sys.sections) ? sys.sections : [];
  const noteHtml = sys.note
    ? `<div class="ci-note${sys.fullSystemPromptAvailable ? ' is-full' : ''}">${esc(sys.note)}</div>`
    : '';
  const manifestHtml = renderManifest(sys.manifest);
  const sectionsHtml = sections.length ? sections.map((sec, idx) => `
    <details class="ci-sys-sec" ${idx === 0 && sections.length <= 3 ? 'open' : ''}>
      <summary>
        <span class="ci-sys-title">${esc(sec.title || 'Section')}</span>
        ${sec.badge ? `<span class="ci-badge">${esc(sec.badge)}</span>` : ''}
        <span class="ci-heavy-tok">${numFmt(sec.chars)} chars · ~${fmtTokens(sec.estTokens, true)} tok</span>
        <button type="button" class="ci-copy-btn" data-ci-copy="${idx}" title="Copy section text">copy</button>
      </summary>
      <pre class="ci-pre">${esc(sec.text || '')}</pre>
    </details>
  `).join('') : `<div class="ci-empty">No system prompts or injected instructions recorded yet for this conversation.</div>`;

  return `${noteHtml}${manifestHtml}<div class="ci-sys-list">${sectionsHtml}</div>`;
}

function renderActiveTab(r) {
  const aw = r.activeWindow || {};
  const compactions = Array.isArray(r.compactions) ? r.compactions : [];
  const attached = Array.isArray(aw.attachedParts) ? aw.attachedParts : [];
  const handoffs = Array.isArray(aw.handoffs) ? aw.handoffs : [];

  const summaryHtml = `
    <div class="ci-stats ci-stats-top">
      <div class="ci-stat"><span class="ci-stat-k">Active turns</span><span class="ci-stat-v">${numFmt(aw.turnCount || 0)}</span></div>
      <div class="ci-stat"><span class="ci-stat-k">Tool results</span><span class="ci-stat-v">${numFmt(aw.toolCallCount || 0)}</span></div>
      <div class="ci-stat"><span class="ci-stat-k">System injections</span><span class="ci-stat-v">${numFmt(aw.systemInjectionCount || 0)}</span></div>
      <div class="ci-stat"><span class="ci-stat-k">Compactions</span><span class="ci-stat-v">${numFmt(compactions.length)}</span></div>
    </div>
  `;

  const compHtml = compactions.length ? `
    <section class="ci-sec">
      <div class="ci-sec-hdr"><h3>Compactions (${compactions.length})</h3><span class="ci-sec-hint">Summaries that replaced earlier steps</span></div>
      ${compactions.map(cp => {
        const range = cp.beforeTokens && cp.afterTokens
          ? `${fmtTokens(cp.beforeTokens)} → ${fmtTokens(cp.afterTokens)}`
          : (cp.beforeTokens ? `from ${fmtTokens(cp.beforeTokens)}` : '');
        const extras = [];
        if (cp.preservedUserCount) extras.push(`${cp.preservedUserCount} user intents`);
        if (cp.fileDiffsCount) extras.push(`${cp.fileDiffsCount} file diffs`);
        if (cp.tasksCount) extras.push(`${cp.tasksCount} tasks`);
        return `
          <details class="ci-sys-sec" open>
            <summary>
              <span class="ci-sys-title">▤ Compaction #${cp.idx}${range ? ' · ' + esc(range) : ''}</span>
              <span class="ci-badge">${esc(cp.source || 'compact')}</span>
              ${extras.length ? `<span class="ci-heavy-det">${esc(extras.join(' · '))}</span>` : ''}
            </summary>
            ${Array.isArray(cp.preservedUserIntents) && cp.preservedUserIntents.length ? `
              <div class="ci-intents">
                <div class="ci-manifest-k">Preserved user intents</div>
                <ul>${cp.preservedUserIntents.map(q => `<li>${esc(q)}</li>`).join('')}</ul>
              </div>
            ` : ''}
            <pre class="ci-pre">${esc(cp.summary || '')}</pre>
          </details>
        `;
      }).join('')}
    </section>
  ` : '';

  const attHtml = attached.length ? `
    <section class="ci-sec">
      <div class="ci-sec-hdr"><h3>Attached context parts (${attached.length})</h3></div>
      ${attached.map(p => `
        <details class="ci-heavy-item">
          <summary>
            <span class="ci-badge">${esc(p.kind)}</span>
            <span class="ci-heavy-lbl">${esc(p.label)}</span>
            <span class="ci-heavy-tok">~${fmtTokens(p.estTokens, true)} tok</span>
          </summary>
          ${p.preview ? `<pre class="ci-pre-sm">${esc(p.preview)}</pre>` : ''}
        </details>
      `).join('')}
    </section>
  ` : '';

  const handHtml = handoffs.length ? `
    <section class="ci-sec">
      <div class="ci-sec-hdr"><h3>Cross-agent / branch handoffs (${handoffs.length})</h3></div>
      ${handoffs.map(h => `
        <details class="ci-sys-sec">
          <summary>
            <span class="ci-sys-title">⇄ ${esc(h.summary)}</span>
            ${h.carriedChars ? `<span class="ci-heavy-tok">~${fmtTokens(Math.ceil(h.carriedChars / 4), true)} tok</span>` : ''}
          </summary>
          ${h.preview ? `<pre class="ci-pre">${esc(h.preview)}</pre>` : `<div class="ci-empty">No preview captured for this handoff.</div>`}
        </details>
      `).join('')}
    </section>
  ` : '';

  const pathHtml = r.nativeSessionPath
    ? `<div class="ci-path-foot">Native session: <code>${esc(String(r.nativeSessionPath).replace(/^\/home\/[^/]+/, '~'))}</code></div>`
    : '';

  return `${summaryHtml}${compHtml}${attHtml}${handHtml}${pathHtml}`;
}

export async function openContextInspector({
  convId,
  title = 'Conversation',
  openModal,
  modalCard,
  onToast = () => {},
  initialTab = 'window',
} = {}) {
  if (!convId || typeof openModal !== 'function') return;
  openModal(`
    <div class="modal-hdr">
      <h2>Context · ${esc(title)}</h2>
      <div class="modal-hdr-acts"><button type="button" class="icon-btn" data-close-modal>✕</button></div>
    </div>
    <div class="ci-loading">Reading context telemetry…</div>
  `);

  let report;
  try {
    const res = await api(`/api/v2/conversations/${encodeURIComponent(convId)}/context-inspect`);
    report = res && res.report;
  } catch (e) {
    onToast(e.message || 'Could not inspect context.');
    openModal(`
      <div class="modal-hdr">
        <h2>Context · ${esc(title)}</h2>
        <div class="modal-hdr-acts"><button type="button" class="icon-btn" data-close-modal>✕</button></div>
      </div>
      <div class="ci-empty">${esc(e.message || 'Could not inspect context.')}</div>
    `);
    return;
  }

  if (!report) return;
  let activeTab = ['window', 'system', 'active'].includes(initialTab) ? initialTab : 'window';
  const sections = (report.system && Array.isArray(report.system.sections)) ? report.system.sections : [];

  const render = () => {
    const compCount = Array.isArray(report.compactions) ? report.compactions.length : 0;
    const body = activeTab === 'window'
      ? renderWindowTab(report)
      : activeTab === 'system'
        ? renderSystemTab(report)
        : renderActiveTab(report);
    openModal(`
      <div class="modal-hdr">
        <h2>Context · ${esc(title)}</h2>
        <div class="modal-hdr-acts">
          <button type="button" class="ghost-btn" data-ci-refresh title="Reload live telemetry">Refresh</button>
          <button type="button" class="icon-btn" data-close-modal>✕</button>
        </div>
      </div>
      <div class="ci-tabs" role="tablist">
        <button type="button" role="tab" aria-selected="${activeTab === 'window'}" class="ci-tab${activeTab === 'window' ? ' active' : ''}" data-ci-tab="window">Window &amp; Growth</button>
        <button type="button" role="tab" aria-selected="${activeTab === 'system'}" class="ci-tab${activeTab === 'system' ? ' active' : ''}" data-ci-tab="system">System &amp; Injections${sections.length ? ` (${sections.length})` : ''}</button>
        <button type="button" role="tab" aria-selected="${activeTab === 'active'}" class="ci-tab${activeTab === 'active' ? ' active' : ''}" data-ci-tab="active">Active Window${compCount ? ` · ${compCount} compacted` : ''}</button>
      </div>
      <div class="ci-body">${body}</div>
    `);
    if (!modalCard) return;
    for (const btn of modalCard.querySelectorAll('[data-ci-tab]')) {
      btn.addEventListener('click', () => {
        activeTab = btn.dataset.ciTab;
        render();
      });
    }
    const refBtn = modalCard.querySelector('[data-ci-refresh]');
    if (refBtn) {
      refBtn.addEventListener('click', () => {
        openContextInspector({ convId, title, openModal, modalCard, onToast, initialTab: activeTab });
      });
    }
    for (const cbtn of modalCard.querySelectorAll('[data-ci-copy]')) {
      cbtn.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        const sec = sections[Number(cbtn.dataset.ciCopy)];
        if (!sec) return;
        navigator.clipboard?.writeText(String(sec.text || '')).catch(() => {});
        cbtn.textContent = 'copied';
        setTimeout(() => { if (cbtn.isConnected) cbtn.textContent = 'copy'; }, 1200);
      });
    }
  };

  render();
}
