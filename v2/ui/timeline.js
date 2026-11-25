// ONE Single Timeline Renderer for Chattering v2 — harmonized with Chattering's
// quiet editorial transcript design (`design/01-tokens.md`, `design/43-conversation-surfaces.md`,
// `conversation-reader.css`), with true in-place DOM reconciliation so streaming
// updates NEVER wipe earlier messages, never break text selection, and preserve
// user-toggled <details> sections.

import { api } from './state.js';
import { esc, renderMarkdown, renderDiffHtml } from './markdown.js';

const DEFAULT_ASK_AGAIN_MS = 90 * 1000;

function statusLabel(status) {
  switch (status) {
    case 'running': return 'working…';
    case 'waiting_approval': return 'waiting for your OK';
    case 'completed': return '';
    case 'cancelled': return 'stopped';
    case 'failed': return 'failed';
    case 'incomplete': return 'incomplete';
    default: return status || '';
  }
}

function fmtCompactTokens(n) {
  const num = Number(n || 0);
  if (!Number.isFinite(num) || num <= 0) return '';
  if (num >= 1_000_000) return (num / 1_000_000).toFixed(1).replace(/\.0$/, '') + 'M';
  if (num >= 1000) return (num / 1000).toFixed(num >= 10000 ? 0 : 1).replace(/\.0$/, '') + 'k';
  return String(Math.round(num));
}

function formatUsageMeta(usage) {
  if (!usage || typeof usage !== 'object') return '';
  const parts = [];
  const inp = Number(usage.input || usage.inputTokens || 0);
  const out = Number(usage.output || usage.outputTokens || 0);
  if (inp > 0) parts.push(`${fmtCompactTokens(inp)} in`);
  if (out > 0) parts.push(`${fmtCompactTokens(out)} out`);
  if (Number(usage.cost || 0) > 0) parts.push(`$${Number(usage.cost).toFixed(3)}`);
  return parts.join(' · ');
}

function askAgainThresholdMs() {
  return typeof window !== 'undefined' && Number(window.__chatteringV2AskAgainMs) > 0
    ? Number(window.__chatteringV2AskAgainMs)
    : DEFAULT_ASK_AGAIN_MS;
}

function waitingFirstWordInfo(node) {
  if (!node || node.status !== 'running') return null;
  const hasBlocks = Array.isArray(node.blocks) && node.blocks.some(b =>
    b && ((b.kind === 'text' && b.text) || (b.kind === 'thinking' && b.text) || b.kind === 'tool')
  );
  if (hasBlocks || (node.text && node.text.trim())) return null;
  const startedMs = node.createdAt ? Date.parse(node.createdAt) : NaN;
  const elapsedMs = Number.isFinite(startedMs) ? Math.max(0, Date.now() - startedMs) : 0;
  return {
    elapsedSec: Math.floor(elapsedMs / 1000),
    stuck: elapsedMs >= askAgainThresholdMs(),
  };
}

function summarizeStepGroup(items, nodeStatus) {
  const tools = items.filter(it => it.block.kind === 'tool');
  const thinks = items.filter(it => it.block.kind === 'thinking');
  const anyRunning = tools.some(it => !it.block.done);
  const anyErr = tools.some(it => it.block.isError);
  const live = anyRunning || (nodeStatus === 'running' && !tools.length);

  if (!tools.length && thinks.length === 1) {
    const chars = (thinks[0].block.text || '').length;
    return {
      countLabel: nodeStatus === 'running' ? '◌ thinking…' : 'thinking',
      detail: `${chars} chars`,
      anyErr: false,
      anyRunning: nodeStatus === 'running',
    };
  }

  const count = items.length;
  const countLabel = `${live ? '◌ ' : ''}${count} ${count === 1 ? 'step' : 'steps'}`;
  const names = [];
  if (thinks.length) names.push('thinking');
  const toolCounts = new Map();
  for (const t of tools) {
    const nm = String(t.block.name || 'tool').replace(/^mcp__chattering__/, '');
    toolCounts.set(nm, (toolCounts.get(nm) || 0) + 1);
  }
  for (const [nm, n] of toolCounts) {
    names.push(n > 1 ? `${nm} ×${n}` : nm);
  }
  const detail = names.join(' · ') + (anyErr ? ' · error' : '');
  return { countLabel, detail, anyErr, anyRunning: live };
}

function extractToolPath(b) {
  const args = (b && b.args && typeof b.args === 'object') ? b.args : {};
  const p = args.file_path || args.notebook_path || args.path || args.Path || args.TargetFile || '';
  return typeof p === 'string' && p.trim() ? p.trim() : '';
}

function isFileWriteToolName(name) {
  const nm = String(name || '').toLowerCase();
  return nm === 'edit' || nm === 'write' || nm === 'edit_file' || nm === 'write_file' || nm === 'replace' || nm === 'apply_patch' || nm === 'create_file';
}

function isDelegateToolName(name) {
  const nm = String(name || '').toLowerCase();
  return nm === 'delegate' || nm === 'invoke_subagent' || nm === 'subagent';
}

function delegateTaskIdFromBlock(b) {
  const out = String((b && b.output) || '');
  const m = /"id"\s*:\s*"([0-9a-f-]{36})"/i.exec(out);
  if (m) return m[1];
  if (Array.isArray(b && b.subagents) && b.subagents[0] && /^[0-9a-f-]{36}$/i.test(String(b.subagents[0].id || ''))) {
    return String(b.subagents[0].id);
  }
  return '';
}

function delegateTitleFromBlock(b) {
  const a = (b && b.args && typeof b.args === 'object') ? b.args : {};
  const raw = a.title || a.Role || a.role || a.task || a.prompt || (b && b.summary) || 'delegated work';
  return String(raw).replace(/\s+/g, ' ').trim().slice(0, 120);
}

function computeStepFileChanges(items, cwd) {
  const byPath = new Map();
  const cleanCwd = cwd ? String(cwd).replace(/\/+$/, '') : '';
  for (const { block: b } of items) {
    if (!b || b.kind !== 'tool' || b.isError || !isFileWriteToolName(b.name)) continue;
    const rawPath = extractToolPath(b);
    if (!rawPath) continue;
    const nm = String(b.name || '').toLowerCase();
    const isWrite = nm === 'write' || nm === 'write_file' || nm === 'create_file';
    const a = (b.args && typeof b.args === 'object') ? b.args : {};
    const oldStr = a.old_string ?? a.oldText ?? a.Target ?? null;
    const newStr = a.new_string ?? a.newText ?? a.Replacement ?? a.content ?? a.Content ?? null;
    let add = 0;
    let del = 0;
    let diff = b.diff || '';
    if (diff) {
      for (const ln of String(diff).split('\n')) {
        if (ln.startsWith('+') && !ln.startsWith('+++')) add++;
        else if (ln.startsWith('-') && !ln.startsWith('---')) del++;
      }
    } else if (typeof oldStr === 'string' && typeof newStr === 'string') {
      const oldLines = oldStr.split('\n');
      const newLines = newStr.split('\n');
      // Trim shared prefix/suffix lines so counts reflect real changed lines
      let p = 0;
      while (p < oldLines.length && p < newLines.length && oldLines[p] === newLines[p]) p++;
      let oEnd = oldLines.length - 1;
      let nEnd = newLines.length - 1;
      while (oEnd >= p && nEnd >= p && oldLines[oEnd] === newLines[nEnd]) { oEnd--; nEnd--; }
      del = Math.max(0, oEnd - p + 1);
      add = Math.max(0, nEnd - p + 1);
      diff = [
        ...oldLines.slice(p, oEnd + 1).slice(0, 80).map(l => '-' + l),
        ...newLines.slice(p, nEnd + 1).slice(0, 80).map(l => '+' + l),
      ].join('\n');
    } else if (isWrite && typeof newStr === 'string') {
      const lines = newStr.split('\n');
      add = lines.length;
      diff = lines.slice(0, 80).map(l => '+' + l).join('\n');
    }

    let rel = rawPath;
    if (cleanCwd && rel.startsWith(cleanCwd + '/')) rel = rel.slice(cleanCwd.length + 1);
    else rel = rel.replace(/^\/home\/[^/]+/, '~');
    const slash = rel.lastIndexOf('/');
    const base = slash >= 0 ? rel.slice(slash + 1) : rel;
    const dir = slash >= 0 ? rel.slice(0, slash + 1) : '';

    const prev = byPath.get(rawPath);
    if (prev) {
      prev.add += add;
      prev.del += del;
      prev.steps += 1;
      if (diff) prev.diff = prev.diff ? prev.diff + '\n' + diff : diff;
    } else {
      byPath.set(rawPath, {
        path: rawPath,
        rel,
        base,
        dir,
        kind: isWrite ? 'added' : 'modified',
        add,
        del,
        steps: 1,
        diff,
      });
    }
  }
  return [...byPath.values()];
}

function renderStepChangesStripHtml(nodeId, groupIdx, items, cwd, openDetailsSet) {
  const files = computeStepFileChanges(items, cwd);
  if (!files.length) return '';
  const rowsHtml = files.map((f, idx) => {
    const key = `${nodeId}:sc:${groupIdx}:${idx}`;
    const isOpen = openDetailsSet && openDetailsSet.get(key) === true;
    const letter = f.kind === 'added' ? 'A' : 'M';
    const counts = f.kind === 'added'
      ? `<span class="sc-n"><span class="sc-add">+${f.add}</span></span>`
      : `<span class="sc-n"><span class="sc-add">+${f.add}</span><span class="sc-del">−${f.del}</span></span>`;
    const stepsTag = f.steps > 1 ? `<span class="sc-tag sc-quiet">${f.steps} steps</span>` : '';
    const diffBody = f.diff
      ? `<div class="v2-sc-diff">${renderDiffHtml(f.diff)}</div>`
      : `<div class="v2-sc-empty">File updated on disk. <button type="button" class="text-btn" data-transcript-path="${esc(f.path)}">Open file</button></div>`;
    return `
      <details class="v2-sc-item" data-block-key="${esc(key)}" ${isOpen ? 'open' : ''}>
        <summary class="v2-sc-row" title="${esc(f.path)}">
          <span class="v2-sc-caret" aria-hidden="true"></span>
          <span class="sc-kind" data-kind="${esc(f.kind)}">${letter}</span>
          <span class="v2-sc-name">${esc(f.base)}</span>
          ${f.dir ? `<span class="v2-sc-dir">${esc(f.dir)}</span>` : ''}
          ${stepsTag}
          ${counts}
        </summary>
        ${diffBody}
      </details>
    `;
  }).join('');
  return `<div class="v2-sc-strip">${rowsHtml}</div>`;
}

function renderDelegationCardsHtml(node, items, dgConvKey) {
  const launches = items.filter(it => it.block && it.block.kind === 'tool' && it.block.name === 'delegate');
  if (!launches.length || !dgConvKey) return '';
  return `<div class="dg-cards">` + launches.map((it, ordinal) => {
    const b = it.block;
    const taskId = delegateTaskIdFromBlock(b);
    const title = delegateTitleFromBlock(b);
    const eid = b._entryId || (node.nativeBookmark && node.nativeBookmark.entryId) || node.id || '';
    return `<div class="dg-card" data-dg-key="${esc(dgConvKey)}" data-dg-eid="${esc(eid)}" data-dg-call="${esc(b.callId || '')}" data-dg-id="${esc(taskId)}" data-dg-title="${esc(title)}" data-dg-ordinal="${ordinal}"></div>`;
  }).join('') + `</div>`;
}

function synthesizeEditDiff(b) {
  if (!b || b.diff) return b ? b.diff : '';
  const nm = String(b.name || '').toLowerCase();
  if (!nm.includes('edit') && nm !== 'replace') return '';
  const a = (b.args && typeof b.args === 'object') ? b.args : {};
  const oldStr = a.old_string ?? a.oldText ?? a.Target ?? null;
  const newStr = a.new_string ?? a.newText ?? a.Replacement ?? null;
  if (typeof oldStr !== 'string' || typeof newStr !== 'string' || oldStr === newStr) return '';
  const oldLines = oldStr.split('\n');
  const newLines = newStr.split('\n');
  let p = 0;
  while (p < oldLines.length && p < newLines.length && oldLines[p] === newLines[p]) p++;
  let oEnd = oldLines.length - 1;
  let nEnd = newLines.length - 1;
  while (oEnd >= p && nEnd >= p && oldLines[oEnd] === newLines[nEnd]) { oEnd--; nEnd--; }
  return [
    ...oldLines.slice(p, oEnd + 1).slice(0, 80).map(l => '-' + l),
    ...newLines.slice(p, nEnd + 1).slice(0, 80).map(l => '+' + l),
  ].join('\n');
}

function renderSubagentsHtml(nodeId, subagents, openDetailsSet) {
  if (!Array.isArray(subagents) || !subagents.length) return '';
  return `<div class="v2-subagents-list">` + subagents.map((s, sIdx) => {
    const subKey = `${nodeId}:sub:${s.id || sIdx}`;
    const isRunning = s.status === 'running';
    const isErr = s.status === 'failed';
    const hasPref = openDetailsSet && openDetailsSet.has(subKey);
    const isOpen = hasPref ? openDetailsSet.get(subKey) : (isRunning || isErr);
    const stText = isRunning ? 'running…' : (isErr ? '✗ failed' : '✓ done');
    const stCls = isErr ? 'tool-state err' : (isRunning ? 'tool-state' : 'tool-state ok');
    const roleTag = s.role && s.title && !s.title.toLowerCase().includes(s.role.toLowerCase())
      ? `<span class="v2-subagent-role">${esc(s.role)}</span>`
      : '';
    const stepsHtml = Array.isArray(s.steps) && s.steps.length
      ? `<div class="v2-subagent-steps">${s.steps.map(st => `<div class="v2-subagent-step">⚙ ${esc(st)}</div>`).join('')}</div>`
      : '';
    const thinkHtml = s.thinking
      ? `<div class="v2-step-think"><div class="v2-step-think-lbl">◌ helper thinking · ${s.thinking.length} chars</div><div class="thinking-body">${esc(s.thinking)}</div></div>`
      : '';
    const bodyText = s.text || s.summary || '';
    const textHtml = bodyText
      ? `<pre class="tool-output v2-subagent-out">${esc(bodyText)}</pre>`
      : '';
    return `
      <details class="v2-subagent-card" data-block-key="${esc(subKey)}" ${isOpen ? 'open' : ''}>
        <summary>
          <span class="v2-subagent-glyph" aria-hidden="true">⇄</span>
          <span class="v2-subagent-title">${esc(s.title || s.role || 'Subagent')}</span>
          ${roleTag}
          <span class="${stCls}">${stText}</span>
        </summary>
        <div class="v2-subagent-body">
          ${stepsHtml}
          ${thinkHtml}
          ${textHtml}
        </div>
      </details>
    `;
  }).join('') + `</div>`;
}

function renderSubagentPopoutCardsHtml(node, items, openDetailsSet) {
  const subs = [];
  for (const it of items) {
    const b = it && it.block;
    if (!b || b.kind !== 'tool' || b.name === 'delegate' || !Array.isArray(b.subagents) || !b.subagents.length) continue;
    for (const s of b.subagents) {
      if (s) subs.push({ s, b });
    }
  }
  if (!subs.length) return '';
  return `<div class="v2-sub-popouts">` + subs.map(({ s, b }, idx) => {
    const popKey = `${node.id}:subpop:${s.id || idx}`;
    const isRunning = s.status === 'running';
    const isErr = s.status === 'failed';
    const hasPref = openDetailsSet && openDetailsSet.has(popKey);
    const isOpen = hasPref ? openDetailsSet.get(popKey) : false;
    const tone = isRunning ? 'live' : (isErr ? 'bad' : 'ok');
    const stGlyph = isRunning ? '●' : (isErr ? '✗' : '✓');
    const stWord = isRunning ? 'running' : (isErr ? 'failed' : 'done');
    const sc = Number(s.stepCount || (Array.isArray(s.steps) ? s.steps.length : 0));
    const metaParts = [];
    if (s.model) metaParts.push(s.model);
    if (s.role && s.title && !s.title.toLowerCase().includes(s.role.toLowerCase())) metaParts.push(s.role);
    if (sc > 0) metaParts.push(`${sc} ${sc === 1 ? 'step' : 'steps'}`);
    const latestStep = Array.isArray(s.steps) && s.steps.length ? s.steps[s.steps.length - 1] : '';
    const snippet = String(s.summary || s.text || latestStep || '').replace(/\s+/g, ' ').trim();
    const agentId = node.agentId || (b.name === 'invoke_subagent' ? 'agy' : '');
    const openBtn = s.sessionId && agentId === 'agy'
      ? `<button type="button" class="v2-sub-open-btn" data-open-subagent-id="${esc(s.sessionId)}" data-open-subagent-agent="agy" data-open-subagent-title="${esc(s.title || s.role || 'Subagent')}" title="Open this subagent conversation in Chattering">Open ↗</button>`
      : '';
    const stepsHtml = Array.isArray(s.steps) && s.steps.length
      ? `<div class="v2-subagent-steps">${s.steps.map(st => `<div class="v2-subagent-step">⚙ ${esc(st)}</div>`).join('')}</div>`
      : '';
    const thinkHtml = s.thinking
      ? `<div class="v2-step-think"><div class="v2-step-think-lbl">◌ helper thinking · ${s.thinking.length} chars</div><div class="thinking-body">${esc(s.thinking)}</div></div>`
      : '';
    const bodyText = s.text || s.summary || '';
    const textHtml = bodyText
      ? `<pre class="tool-output v2-subagent-out">${esc(bodyText)}</pre>`
      : (!stepsHtml && !thinkHtml ? `<div class="v2-sub-empty">${isRunning ? 'Working in background…' : 'Finished.'}</div>` : '');
    return `
      <details class="v2-sub-popout" data-block-key="${esc(popKey)}" data-tone="${tone}" ${isOpen ? 'open' : ''}>
        <summary class="v2-sub-popout-sum">
          <span class="dg-state" data-tone="${tone}">${stGlyph} ${stWord}</span>
          <span class="v2-sub-popout-title">${esc(s.title || s.role || 'Subagent')}</span>
          ${metaParts.length ? `<span class="v2-sub-popout-meta">${esc(metaParts.join(' · '))}</span>` : ''}
          ${snippet ? `<span class="v2-sub-popout-snip">${esc(snippet.slice(0, 100))}</span>` : ''}
          ${openBtn}
        </summary>
        <div class="v2-sub-popout-body">
          ${stepsHtml}
          ${thinkHtml}
          ${textHtml}
        </div>
      </details>
    `;
  }).join('') + `</div>`;
}

function renderStepGroupHtml(node, items, groupIdx, openDetailsSet, { cwd = '', dgConvKey = '' } = {}) {
  const groupKey = `${node.id}:steps:${groupIdx}`;
  const summary = summarizeStepGroup(items, node.status);
  const hasPref = openDetailsSet && openDetailsSet.has(groupKey);
  // Calm by construction (Classic Chattering): live steps stay folded in a single
  // pill while the Bottom Live Strip carries progress, unless the reader opens the
  // box or a tool errors.
  const isOpen = hasPref
    ? openDetailsSet.get(groupKey)
    : Boolean(summary.anyErr);

  const innerHtml = items.map(({ block: b, idx }) => {
    if (b.kind === 'thinking') {
      return `<div class="v2-step-think"><div class="v2-step-think-lbl">◌ thinking · ${(b.text || '').length} chars</div><div class="thinking-body">${esc(b.text)}</div></div>`;
    }
    const toolKey = `${node.id}:tool:${b.callId || idx}`;
    const hasSubs = Array.isArray(b.subagents) && b.subagents.length > 0;
    const anySubRunning = hasSubs && b.subagents.some(s => s.status === 'running');
    const hasToolPref = openDetailsSet && openDetailsSet.has(toolKey);
    const toolOpen = hasToolPref ? openDetailsSet.get(toolKey) : (!b.done || !!b.isError || anySubRunning);
    const stateCls = b.isError ? 'tool-state err' : b.done ? 'tool-state ok' : 'tool-state';
    const stateText = b.done ? (b.isError ? '✗ error' : '✓') : 'running…';
    const toolPath = extractToolPath(b);
    const shortPath = toolPath ? toolPath.replace(/^\/home\/[^/]+/, '~') : '';
    const summaryRest = toolPath && b.summary === toolPath ? '' : (b.summary || '');
    const pathChipHtml = toolPath
      ? `<button type="button" class="transcript-path v2-tool-path" data-transcript-path="${esc(toolPath)}">${esc(shortPath)}</button>`
      : '';
    const subagentsHtml = renderSubagentsHtml(node.id, b.subagents, openDetailsSet);
    const diffText = synthesizeEditDiff(b);
    const outHtml = diffText
      ? `<div class="tool-output">${renderDiffHtml(diffText)}</div>`
      : (b.output && !hasSubs)
        ? `<pre class="tool-output">${esc(b.output)}</pre>`
        : (b.output && hasSubs && (!b.subagents[0] || !b.subagents[0].summary))
          ? `<pre class="tool-output">${esc(b.output)}</pre>`
          : '';
    return `<details class="v2-tool-row${hasSubs ? ' has-subagents' : ''}" data-block-key="${esc(toolKey)}" ${toolOpen ? 'open' : ''}><summary><span class="v2-tool-glyph" aria-hidden="true">${hasSubs ? '⇄' : '⚙'}</span><span class="tool-name">${esc(String(b.name || 'tool').replace(/^mcp__chattering__/, ''))}</span>${pathChipHtml}${summaryRest ? `<span class="tool-summary">${esc(summaryRest)}</span>` : ''}<span class="${stateCls}">${stateText}</span></summary>${subagentsHtml}${outHtml}</details>`;
  }).join('');

  const changesHtml = renderStepChangesStripHtml(node.id, groupIdx, items, cwd, openDetailsSet);
  const dgHtml = renderDelegationCardsHtml(node, items, dgConvKey);
  const subPopHtml = renderSubagentPopoutCardsHtml(node, items, openDetailsSet);

  return `<details class="toolgroup v2-steps${summary.anyErr ? ' has-err' : ''}${summary.anyRunning ? ' is-live' : ''}" data-block-key="${esc(groupKey)}" ${isOpen ? 'open' : ''}><summary><span class="tg-label"><span class="tg-count">${esc(summary.countLabel)}</span>${summary.detail ? `<span class="tg-detail" title="${esc(summary.detail)}">${esc(summary.detail)}</span>` : ''}</span></summary><div class="v2-steps-body">${innerHtml}</div></details>${changesHtml}${dgHtml}${subPopHtml}`;
}

function renderBlocksHtml(node, openDetailsSet, { cwd = '', dgConvKey = '', inlineWait = false } = {}) {
  const blocks = Array.isArray(node.blocks) && node.blocks.length
    ? node.blocks
    : (node.text ? [{ kind: 'text', text: node.text }] : []);

  const waitInfo = waitingFirstWordInfo(node);
  if (!blocks.length && node.status === 'running') {
    if (!inlineWait) return '';
    const secLabel = waitInfo && waitInfo.elapsedSec >= 3 ? ` (${waitInfo.elapsedSec}s)` : '';
    return `<div class="md md-body waiting-first-word"><span class="v2-wait-text">waiting for first word…${secLabel}</span>${waitInfo && waitInfo.stuck ? `<button type="button" class="turn-action-btn ask-again-btn" data-ask-again="${esc(node.id)}">ask again</button>` : ''}</div>`;
  }

  const out = [];
  let stepRun = [];
  let stepGroupCount = 0;

  const flushSteps = () => {
    if (!stepRun.length) return;
    out.push(renderStepGroupHtml(node, stepRun, stepGroupCount++, openDetailsSet, { cwd, dgConvKey }));
    stepRun = [];
  };

  for (let idx = 0; idx < blocks.length; idx++) {
    const b = blocks[idx];
    if (!b) continue;
    if (b.kind === 'thinking') {
      if ((b.text || '').trim()) stepRun.push({ block: b, idx });
    } else if (b.kind === 'tool') {
      stepRun.push({ block: b, idx });
    } else if (b.kind === 'text' && (b.text || '').trim()) {
      flushSteps();
      out.push(`<div class="md md-body">${renderMarkdown(b.text)}</div>`);
    }
  }
  flushSteps();
  return out.join('');
}

function renderApprovalHtml(apr) {
  const isPending = apr.state === 'pending';
  const allowsWriteIn = apr.kind === 'question' || Boolean(apr.detail && apr.detail.allowFreeText);
  const detailText = apr.detail && (apr.detail.command || apr.detail.reason || apr.detail.message || (apr.detail.input ? JSON.stringify(apr.detail.input, null, 2) : ''));
  return `
    <div class="approval-card ${isPending ? '' : 'resolved'}${apr.kind === 'question' ? ' is-question' : ''}" data-approval-id="${esc(apr.id)}">
      <div class="approval-title">${isPending ? (apr.kind === 'question' ? '? ' : '⏸ ') : '✓ '}${esc(apr.subject)}</div>
      ${detailText ? `<div class="approval-detail">${esc(String(detailText).slice(0, 1200))}</div>` : ''}
      ${isPending ? `
        <div class="approval-actions">
          ${(apr.choices || []).map(c => {
            const cls = c.effect === 'allow' ? 'approval-btn allow' : c.effect === 'deny' ? 'approval-btn deny' : 'approval-btn';
            return `<button type="button" class="${cls}" data-approve-id="${esc(apr.id)}" data-choice-id="${esc(c.id)}">${esc(c.label)}</button>`;
          }).join('')}
        </div>
        ${allowsWriteIn ? `
          <div class="approval-writein">
            <input type="text" class="approval-writein-input" data-writein-for="${esc(apr.id)}" placeholder="Or type your own answer…" />
            <button type="button" class="approval-btn allow approval-writein-btn" data-writein-submit="${esc(apr.id)}">Send</button>
          </div>
        ` : ''}
      ` : `
        <div class="approval-resolved-note">
          ${esc(apr.resolution && apr.resolution.label ? `Answered: ${apr.resolution.label}` : `Status: ${apr.state}`)}
        </div>
      `}
    </div>
  `;
}

function nodeSignature(node, aprs, extra = '') {
  const blocks = Array.isArray(node.blocks) ? node.blocks : [];
  let bSig = '';
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (!b) continue;
    const subSig = Array.isArray(b.subagents) && b.subagents.length
      ? b.subagents.map(s => `${s.id}:${s.status}:${s.sessionId || ''}:${s.stepCount || 0}:${(s.thinking || '').length}:${(s.text || '').length}:${(s.steps || []).length}:${(s.summary || '').length}`).join(',')
      : '';
    bSig += `${b.kind}:${(b.text || '').length}:${(b.output || '').length}:${b.done ? 1 : 0}:${b.isError ? 1 : 0}:${subSig};`;
  }
  const aSig = (aprs || []).map(a => `${a.id}:${a.state}:${a.resolvedAt || ''}`).join(',');
  const wait = waitingFirstWordInfo(node);
  const wSig = wait ? `w:${wait.elapsedSec}:${wait.stuck ? 1 : 0}` : '';
  const uSig = node.usage ? `${node.usage.input || 0}/${node.usage.output || 0}` : '';
  return `${node.id}|${node.status}|${node.updatedAt || ''}|${(node.text || '').length}|${node.errorText || ''}|${bSig}|${aSig}|${wSig}|${uSig}|${extra}`;
}

function modelLabelFor(ans) {
  const parts = [];
  const raw = ans.modelLabel || ans.modelId || '';
  const short = raw.includes('/') ? raw.slice(raw.indexOf('/') + 1) : raw;
  if (short) parts.push(short);
  else if (ans.agentId) parts.push(ans.agentId);
  if (ans.agentId && short && !short.toLowerCase().includes(ans.agentId.toLowerCase())) {
    parts.push(ans.agentId);
  }
  if (ans.effort && ans.effort !== 'normal') parts.push(ans.effort);
  return parts.join(' · ') || 'AI';
}

function coalesceAssistantChain(chain) {
  if (chain.length === 1) return chain[0];
  const last = chain[chain.length - 1];
  const blocks = [];
  let totalCost = 0;
  let lastUsage = null;
  let text = '';
  for (const n of chain) {
    const eid = (n.nativeBookmark && n.nativeBookmark.entryId) || n.id;
    const nBlocks = Array.isArray(n.blocks) && n.blocks.length
      ? n.blocks
      : (n.text ? [{ kind: 'text', text: n.text }] : []);
    for (const b of nBlocks) {
      blocks.push(b && typeof b === 'object' ? { ...b, _entryId: b._entryId || eid } : b);
    }
    if (n.text && n.text.trim()) text = text ? `${text}\n\n${n.text}` : n.text;
    if (n.usage) {
      lastUsage = n.usage;
      if (Number(n.usage.cost || 0) > 0) totalCost += Number(n.usage.cost);
    }
  }
  const usage = lastUsage
    ? { ...lastUsage, ...(totalCost > 0 ? { cost: totalCost } : {}) }
    : null;
  return {
    ...last,
    blocks,
    text: text || last.text || '',
    usage,
    _coalescedIds: chain.map(n => n.id),
  };
}

function buildRowDescriptors(store, approvalsByNode, openDetailsSet) {
  const path = store.getActivePath();
  const rows = [];
  let lastModelKey = '';
  const cwd = (store.conversation && store.conversation.cwd) || store.draftCwd || '';
  const dgConvKey = (store.conversation && store.conversation.meta && store.conversation.meta.v1Key)
    || (store.activeConvId ? 'v2:' + store.activeConvId : '');

  for (let i = 0; i < path.length; i++) {
    const node = path[i];

    if (node.kind === 'user') {
      const siblings = store.getChildren(node.parentId).filter(n => n.kind === 'user');
      const sibIdx = siblings.findIndex(s => s.id === node.id);
      const sig = nodeSignature(node, null, `sib:${sibIdx}/${siblings.length}`);
      rows.push({
        key: `user:${node.id}`,
        sig,
        nodeId: node.id,
        render: () => {
          const partsHtml = (node.parts || []).map(p => {
            if (p.kind === 'image' && p.preview) {
              return `<span class="ctx-chip"><img class="ctx-img-thumb" src="${esc(p.preview)}" alt="" /><span>${esc(p.label || 'Image')}</span></span>`;
            }
            return `<span class="ctx-chip ${p.kind === 'project-memory' ? 'memory' : ''}"><span>${esc(p.label || p.kind)}</span></span>`;
          }).join('');

          const switcherHtml = siblings.length > 1 ? `
            <span class="branch-switcher">
              <button type="button" data-jump-node="${esc(siblings[(sibIdx - 1 + siblings.length) % siblings.length].id)}" title="Previous edit">‹</button>
              <span>${sibIdx + 1} / ${siblings.length}</span>
              <button type="button" data-jump-node="${esc(siblings[(sibIdx + 1) % siblings.length].id)}" title="Next edit">›</button>
            </span>
          ` : '';

          return `
            <article class="turn-user${siblings.length > 1 ? ' has-siblings' : ''}" data-node-id="${esc(node.id)}" data-node-kind="user">
              ${partsHtml ? `<div class="turn-user-parts">${partsHtml}</div>` : ''}
              <div class="turn-user-text">${esc(node.text)}</div>
              <div class="turn-actions">
                ${switcherHtml}
                <button type="button" class="turn-action-btn" data-copy-node="${esc(node.id)}" title="Copy message">copy</button>
                <button type="button" class="turn-action-btn" data-edit-node="${esc(node.id)}" title="Edit and create a sibling branch">edit</button>
                <button type="button" class="turn-action-btn" data-branch-node="${esc(node.id)}" title="Continue a new branch from here">branch</button>
              </div>
            </article>
          `;
        },
      });

      const nextOnPath = path[i + 1];
      if (nextOnPath && (nextOnPath.kind === 'assistant' || nextOnPath.kind === 'merge')) {
        let answers = store.getChildren(node.id).filter(n => n.kind === 'assistant' || n.kind === 'merge');
        const isMulti = answers.length > 1;
        let consumed = 1;
        let mergedNodes = answers;

        // Coalesce linear multi-step assistant turns (e.g., imported Pi JSONL
        // where tool-call steps and the final answer are sequential assistant entries)
        // into one cohesive turn so steps fold into a single `N steps` pill.
        if (!isMulti && answers.length === 1 && answers[0].kind === 'assistant') {
          const chain = [answers[0]];
          while (i + 1 + consumed < path.length) {
            const prev = chain[chain.length - 1];
            const cand = path[i + 1 + consumed];
            if (!cand || cand.kind !== 'assistant') break;
            if (store.getChildren(prev.id).length > 1) break;
            if (prev.agentId !== cand.agentId || (prev.modelId || prev.modelLabel) !== (cand.modelId || cand.modelLabel)) break;
            chain.push(cand);
            consumed++;
          }
          if (chain.length > 1) {
            answers = [coalesceAssistantChain(chain)];
            mergedNodes = chain;
          }
        }

        const activeAnswerId = isMulti ? nextOnPath.id : answers[0].id;
        const completedAssistants = answers.filter(a => a.kind === 'assistant' && a.text && a.text.trim());

        let showModelBar = false;
        let barLabel = '';
        if (!isMulti && answers.length === 1) {
          const solo = answers[0];
          const curModelKey = `${solo.agentId || ''}:${solo.modelId || solo.modelLabel || ''}`;
          // Only show the quiet `model → ...` divider when the model actually changes mid-conversation.
          if (curModelKey && lastModelKey && curModelKey !== lastModelKey) {
            showModelBar = true;
            barLabel = 'model → ' + modelLabelFor(solo);
          }
          if (curModelKey) lastModelKey = curModelKey;
        } else {
          lastModelKey = '';
        }

        const collectAprs = ans => {
          if (Array.isArray(ans._coalescedIds)) {
            const all = [];
            for (const cid of ans._coalescedIds) {
              const list = approvalsByNode.get(cid);
              if (list) all.push(...list);
            }
            return all;
          }
          return approvalsByNode.get(ans.id) || [];
        };

        const groupSig = `${isMulti ? 'M' : 'S'}|bar:${showModelBar ? barLabel : ''}|sel:${activeAnswerId}|` + answers.map(a =>
          nodeSignature(a, collectAprs(a), a.id === activeAnswerId ? 'sel' : '')
        ).join('||');

        rows.push({
          key: `answers:${node.id}`,
          sig: groupSig,
          isAssistantGroup: true,
          nodes: mergedNodes,
          render: () => {
            const cardsHtml = answers.map(ans => {
              const isSelected = ans.id === activeAnswerId;
              const cardCls = [
                'answer-card',
                isMulti ? 'multi-col' : 'single-prose',
                isMulti && isSelected ? 'selected-col' : '',
                ans.kind === 'merge' ? 'merge-card' : '',
                ans.status === 'running' ? 'is-running' : '',
              ].filter(Boolean).join(' ');
              const aprs = collectAprs(ans);
              const stText = statusLabel(ans.status);
              const receiptIcon = ans.handoffReceipt && ans.handoffReceipt.nativeFork ? '⑂' : '⇄';
              const receipt = ans.handoffReceipt && ans.handoffReceipt.summary
                ? `<div class="abortbar handoff-receipt${ans.handoffReceipt.nativeFork ? ' native-fork' : ''}">${receiptIcon} ${esc(ans.handoffReceipt.summary)}</div>`
                : '';
              const usageStr = formatUsageMeta(ans.usage);

              // Single assistant replies stay quiet and borderless like Classic
              // Chattering (live progress lives in the Bottom Live Strip).
              // Multi-model columns and merge replies show a clean column header.
              const showCardHdr = isMulti || ans.kind === 'merge';
              const showLiveStatus = !showCardHdr && stText && ans.status !== 'running';
              const hdrHtml = showCardHdr ? `
                <div class="answer-hdr">
                  <div class="answer-who">
                    <b>${esc(ans.kind === 'merge' ? 'Merged answer' : (ans.modelLabel || ans.agentId || 'AI'))}</b>
                    ${ans.agentId ? `<span class="answer-sub">${esc(ans.agentId)}${ans.effort && ans.effort !== 'normal' ? ' · ' + esc(ans.effort) : ''}</span>` : ''}
                  </div>
                  ${isMulti && isSelected ? `<span class="answer-current-tag">continues from here</span>` : ''}
                  ${stText ? `<span class="status-pill ${esc(ans.status)}">${esc(stText)}</span>` : ''}
                </div>
              ` : (showLiveStatus ? `<div class="answer-live-status ${esc(ans.status)}">${esc(stText)}</div>` : '');

              return `<article class="${cardCls} msg assistant" data-node-id="${esc(ans.id)}" data-node-kind="${esc(ans.kind)}" data-status="${esc(ans.status)}">${receipt}${hdrHtml}${renderBlocksHtml(ans, openDetailsSet, { cwd, dgConvKey, inlineWait: isMulti })}<div class="v2-art-slot" data-v2-art-node="${esc(ans.id)}"></div>${aprs.map(renderApprovalHtml).join('')}${ans.errorText ? `<div class="error-banner"><span class="error-banner-text">${esc(ans.errorText)}</span>${ans.status === 'incomplete' || ans.status === 'failed' ? `<button type="button" class="v2-resume-btn" data-resume-node="${esc(ans.id)}" title="${ans.status === 'incomplete' ? 'Continue this interrupted reply with the same model' : 'Retry this reply with the same model'}">${ans.status === 'incomplete' ? 'Resume' : 'Retry'}</button>` : ''}</div>` : ''}<div class="turn-actions">${usageStr ? `<span class="turn-usage">${esc(usageStr)}</span>` : ''}${ans.text ? `<button type="button" class="turn-action-btn" data-copy-node="${esc(ans.id)}" title="Copy message Markdown">copy</button>` : ''}${ans.text ? `<button type="button" class="turn-action-btn msg-read v2-msg-read" data-read-node="${esc(ans.id)}" title="Read aloud">read</button>` : ''}${isMulti ? `<button type="button" class="turn-action-btn" data-select-head="${esc(ans.id)}">${isSelected ? '✓ continuing here' : 'continue here'}</button>` : `<button type="button" class="turn-action-btn" data-branch-node="${esc(ans.id)}" title="Branch from here">branch</button>`}${ans.kind === 'assistant' && ans.status !== 'running' ? `<button type="button" class="turn-action-btn" data-regen-user="${esc(node.id)}" title="Ask again for another reply side by side">regenerate</button>` : ''}</div></article>`;
            }).join('');

            const multiBar = isMulti && completedAssistants.length >= 2 ? `
              <div class="multi-bar">
                <button type="button" class="ghost-btn" data-include-all="${esc(node.id)}">Include all ${completedAssistants.length} answers</button>
                <button type="button" class="ghost-btn" data-merge-user="${esc(node.id)}">Merge answers into one</button>
              </div>
            ` : '';

            const modelBarHtml = showModelBar
              ? `<div class="modelbar"><span>${esc(barLabel)}</span></div>`
              : '';

            return `<div class="turn-answers-wrap">${modelBarHtml}<div class="turn-answers-grid ${isMulti ? 'multi' : 'single'}">${cardsHtml}</div>${multiBar}</div>`;
          },
        });
        i += consumed;
      }
    } else if (node.kind === 'compact') {
      const sig = nodeSignature(node, null, 'compact');
      rows.push({
        key: `compact:${node.id}`,
        sig,
        isAssistantGroup: true,
        render: () => {
          const stText = statusLabel(node.status);
          return `<details class="v2-compact-mark answer-card compact-card" data-node-id="${esc(node.id)}" data-node-kind="compact" data-status="${esc(node.status)}" ${node.status === 'running' ? 'open' : ''}><summary>▤ compacted${node.modelLabel ? ' · ' + esc(node.modelLabel) : ''}${stText ? ' · ' + esc(stText) : ''} · the model continues from the summary</summary><div class="v2-compact-body">${renderBlocksHtml(node, openDetailsSet, { cwd, dgConvKey })}${node.errorText ? `<div class="error-banner">${esc(node.errorText)}</div>` : ''}</div></details>`;
        },
      });
    } else if (node.kind === 'assistant' || node.kind === 'merge') {
      const aprs = approvalsByNode.get(node.id) || [];
      const curModelKey = `${node.agentId || ''}:${node.modelId || node.modelLabel || ''}`;
      const showModelBar = curModelKey && lastModelKey && curModelKey !== lastModelKey;
      const barLabel = showModelBar ? ('model → ' + modelLabelFor(node)) : '';
      if (curModelKey) lastModelKey = curModelKey;
      const sig = nodeSignature(node, aprs, 'solo:' + barLabel);
      rows.push({
        key: `solo:${node.id}`,
        sig,
        isAssistantGroup: true,
        nodes: [node],
        render: () => `<div class="turn-answers-wrap">${showModelBar ? `<div class="modelbar"><span>${esc(barLabel)}</span></div>` : ''}<article class="answer-card single-prose msg assistant" data-node-id="${esc(node.id)}" data-node-kind="${esc(node.kind)}">${renderBlocksHtml(node, openDetailsSet, { cwd, dgConvKey })}<div class="v2-art-slot" data-v2-art-node="${esc(node.id)}"></div>${aprs.map(renderApprovalHtml).join('')}</article></div>`,
      });
    }
  }
  return rows;
}

export function renderTimeline({
  store,
  listEl,
  queueEl,
  welcomeEl,
  onEditTurn,
  onBranchFrom,
  onIncludeAll,
  onNodeRendered = null,
  onReadAloud = null,
  onResumeNode = null,
  onToast,
}) {
  const path = store.getActivePath();
  welcomeEl.hidden = path.length > 0 || store.queue.length > 0;

  if (!listEl._openDetails) listEl._openDetails = new Map();
  const openDetailsSet = listEl._openDetails;

  // Reset detail preferences when switching to a different conversation.
  if (listEl._convId !== store.activeConvId) {
    listEl._convId = store.activeConvId;
    openDetailsSet.clear();
  }

  const approvalsByNode = new Map();
  for (const a of store.approvals.values()) {
    const arr = approvalsByNode.get(a.nodeId) || [];
    arr.push(a);
    approvalsByNode.set(a.nodeId, arr);
  }

  const rows = buildRowDescriptors(store, approvalsByNode, openDetailsSet);
  const cwd = (store.conversation && store.conversation.cwd) || store.draftCwd || '';

  // Map existing row containers by stable data-row-key for zero-wipe reconciliation!
  const existingByKey = new Map();
  for (const child of Array.from(listEl.children)) {
    const k = child.dataset && child.dataset.rowKey;
    if (k) existingByKey.set(k, child);
  }

  const wantedKeys = new Set(rows.map(r => r.key));
  for (const [k, el] of existingByKey) {
    if (!wantedKeys.has(k)) {
      if (typeof window !== 'undefined' && window.Artifacts && typeof window.Artifacts.salvage === 'function') {
        try { window.Artifacts.salvage(el); } catch {}
      }
      el.remove();
      existingByKey.delete(k);
    }
  }

  let cursor = listEl.firstElementChild;
  for (const row of rows) {
    let wrap = existingByKey.get(row.key);
    let mutated = false;
    if (!wrap) {
      wrap = document.createElement('div');
      wrap.className = 'timeline-row';
      wrap.dataset.rowKey = row.key;
      wrap.dataset.rowSig = row.sig;
      wrap.innerHTML = row.render();
      listEl.insertBefore(wrap, cursor);
      mutated = true;
    } else {
      if (wrap !== cursor) {
        listEl.insertBefore(wrap, cursor);
      } else {
        cursor = cursor.nextElementSibling;
      }
      if (wrap.dataset.rowSig !== row.sig) {
        // Capture any open/closed <details> states, typed write-in drafts, and live widget frames before patching.
        for (const det of wrap.querySelectorAll('details[data-block-key]')) {
          openDetailsSet.set(det.dataset.blockKey, det.open);
        }
        const savedWriteIns = new Map();
        let focusedWriteIn = null;
        for (const inp of wrap.querySelectorAll('input[data-writein-for]')) {
          const aid = inp.dataset.writeinFor;
          if (aid && inp.value) savedWriteIns.set(aid, inp.value);
          if (aid && document.activeElement === inp) focusedWriteIn = aid;
        }
        if (typeof window !== 'undefined' && window.Artifacts && typeof window.Artifacts.salvage === 'function') {
          try { window.Artifacts.salvage(wrap); } catch {}
        }
        wrap.dataset.rowSig = row.sig;
        wrap.innerHTML = row.render();
        for (const [aid, val] of savedWriteIns) {
          const restored = wrap.querySelector(`input[data-writein-for="${CSS.escape(aid)}"]`);
          if (restored) restored.value = val;
        }
        if (focusedWriteIn) {
          const focusEl = wrap.querySelector(`input[data-writein-for="${CSS.escape(focusedWriteIn)}"]`);
          if (focusEl) { try { focusEl.focus(); } catch {} }
        }
        mutated = true;
      }
    }
    if (mutated && typeof onNodeRendered === 'function') {
      try { onNodeRendered(wrap, cwd, row.nodes || []); } catch {}
    }
  }

  // Render queued messages strictly BELOW the timeline!
  const queueSig = JSON.stringify((store.queue || []).map(q => [q.id, q.state, q.envelope && q.envelope.text]));
  if (store.queue && store.queue.length) {
    queueEl.hidden = false;
    if (queueEl.dataset.queueSig !== queueSig) {
      queueEl.dataset.queueSig = queueSig;
      const anyHeld = store.queue.some(q => q.state === 'held');
      queueEl.innerHTML = (anyHeld ? `
        <div class="composer-banner">
          <span>Queued follow-ups paused because the previous reply stopped or failed.</span>
          <button type="button" class="text-btn" data-resume-queue>Resume queue</button>
        </div>
      ` : '') + store.queue.map(q => `
        <div class="queue-card" data-queue-id="${esc(q.id)}">
          <div class="queue-body">
            <div class="queue-label">${q.state === 'held' ? 'held · paused' : 'queued · runs next'}</div>
            <div class="queue-text">${esc((q.envelope && q.envelope.text) || '')}</div>
          </div>
          <button type="button" class="turn-action-btn" data-cancel-queue="${esc(q.id)}">cancel</button>
        </div>
      `).join('');
    }
  } else {
    queueEl.hidden = true;
    if (queueEl.dataset.queueSig) {
      queueEl.dataset.queueSig = '';
      queueEl.innerHTML = '';
    }
  }

  listEl._handlers = { onEditTurn, onBranchFrom, onIncludeAll, onReadAloud, onResumeNode, onToast, store };
  queueEl._handlers = { onToast, store };
}

export function bindTimelineEvents(listEl, queueEl) {
  // Remember user-toggled <details> open/closed state across streaming chunks.
  listEl.addEventListener('toggle', e => {
    const det = e.target;
    if (det && det.tagName === 'DETAILS' && det.dataset && det.dataset.blockKey) {
      if (!listEl._openDetails) listEl._openDetails = new Map();
      listEl._openDetails.set(det.dataset.blockKey, det.open);
    }
  }, true);

  listEl.addEventListener('keydown', e => {
    if (e.key !== 'Enter') return;
    const input = e.target && e.target.closest && e.target.closest('input[data-writein-for]');
    if (!input) return;
    e.preventDefault();
    const card = input.closest('[data-approval-id]');
    const btn = card && card.querySelector('[data-writein-submit]');
    if (btn && !btn.disabled) btn.click();
  });

  listEl.addEventListener('click', async e => {
    const h = listEl._handlers;
    if (!h) return;
    const { store, onEditTurn, onBranchFrom, onIncludeAll, onToast } = h;

    const openSubBtn = e.target.closest('[data-open-subagent-id]');
    if (openSubBtn) {
      e.preventDefault();
      e.stopPropagation();
      const sessionId = openSubBtn.dataset.openSubagentId;
      const agentId = openSubBtn.dataset.openSubagentAgent || 'agy';
      const title = openSubBtn.dataset.openSubagentTitle || 'Subagent';
      if (sessionId && h.onOpenSubagent) {
        openSubBtn.disabled = true;
        try { await h.onOpenSubagent({ agentId, sessionId, title }); }
        catch (err) { onToast(err && err.message ? err.message : 'Could not open subagent conversation.'); }
        finally { openSubBtn.disabled = false; }
      }
      return;
    }

    const convLink = e.target.closest('a[href^="conversation://"]');
    if (convLink) {
      e.preventDefault();
      const rawHref = convLink.getAttribute('href') || '';
      const sessionId = rawHref.replace(/^conversation:\/\//i, '').replace(/\/.*$/, '').trim();
      const title = (convLink.textContent || '').trim() || 'Subagent';
      if (sessionId && h.onOpenSubagent) {
        try { await h.onOpenSubagent({ agentId: 'agy', sessionId, title }); }
        catch (err) { onToast(err && err.message ? err.message : 'Could not open conversation.'); }
      }
      return;
    }

    const copyCodeBtn = e.target.closest('[data-copy-code]');
    if (copyCodeBtn) {
      const code = copyCodeBtn.parentElement && copyCodeBtn.parentElement.querySelector('code');
      if (code) {
        navigator.clipboard?.writeText(code.textContent || '').catch(() => {});
        copyCodeBtn.textContent = 'Copied';
        setTimeout(() => { copyCodeBtn.textContent = 'Copy'; }, 1200);
      }
      return;
    }

    const readBtn = e.target.closest('[data-read-node]');
    if (readBtn) {
      const node = store.nodes.get(readBtn.dataset.readNode);
      if (node && node.text && h.onReadAloud) {
        h.onReadAloud(readBtn, node);
      }
      return;
    }

    const resumeBtn = e.target.closest('[data-resume-node]');
    if (resumeBtn) {
      const node = store.nodes.get(resumeBtn.dataset.resumeNode);
      if (node && h.onResumeNode) {
        resumeBtn.disabled = true;
        resumeBtn.textContent = node.status === 'incomplete' ? 'Resuming…' : 'Retrying…';
        try {
          await h.onResumeNode(node);
        } catch (err) {
          resumeBtn.disabled = false;
          resumeBtn.textContent = node.status === 'incomplete' ? 'Resume' : 'Retry';
          onToast(err && err.message ? err.message : 'Could not resume.');
        }
      }
      return;
    }

    const copyNodeBtn = e.target.closest('[data-copy-node]');
    if (copyNodeBtn) {
      const node = store.nodes.get(copyNodeBtn.dataset.copyNode);
      if (node && node.text) {
        navigator.clipboard?.writeText(node.text).catch(() => {});
        const prev = copyNodeBtn.textContent;
        copyNodeBtn.textContent = 'copied';
        setTimeout(() => { if (copyNodeBtn.isConnected) copyNodeBtn.textContent = prev; }, 1200);
      }
      return;
    }

    const writeInBtn = e.target.closest('[data-writein-submit]');
    if (writeInBtn) {
      const aprId = writeInBtn.dataset.writeinSubmit;
      const card = writeInBtn.closest('[data-approval-id]');
      const input = card && card.querySelector('input[data-writein-for]');
      const val = input ? input.value.trim() : '';
      if (!val) {
        if (input) input.focus();
        return;
      }
      writeInBtn.disabled = true;
      if (input) input.disabled = true;
      try {
        await api(`/api/v2/approvals/${encodeURIComponent(aprId)}/respond`, {
          method: 'POST',
          body: { choiceId: '__custom__', extra: { freeText: val } },
        });
      } catch (err) {
        onToast(err.message);
        writeInBtn.disabled = false;
        if (input) input.disabled = false;
      }
      return;
    }

    const approveBtn = e.target.closest('[data-approve-id]');
    if (approveBtn) {
      approveBtn.disabled = true;
      try {
        await api(`/api/v2/approvals/${encodeURIComponent(approveBtn.dataset.approveId)}/respond`, {
          method: 'POST',
          body: { choiceId: approveBtn.dataset.choiceId },
        });
      } catch (err) {
        onToast(err.message);
        approveBtn.disabled = false;
      }
      return;
    }

    const askAgainBtn = e.target.closest('[data-ask-again]');
    if (askAgainBtn && store.activeConvId) {
      askAgainBtn.disabled = true;
      try {
        await api(`/api/v2/conversations/${encodeURIComponent(store.activeConvId)}/ask-again`, {
          method: 'POST',
          body: { nodeId: askAgainBtn.dataset.askAgain },
        });
        onToast('Asked again on a fresh attempt.');
      } catch (err) {
        onToast(err.message);
        askAgainBtn.disabled = false;
      }
      return;
    }

    const regenBtn = e.target.closest('[data-regen-user]');
    if (regenBtn && store.activeConvId) {
      regenBtn.disabled = true;
      try {
        const target = (store.selectedTargets && store.selectedTargets[0]) || null;
        await api(`/api/v2/conversations/${encodeURIComponent(store.activeConvId)}/regenerate`, {
          method: 'POST',
          body: {
            userNodeId: regenBtn.dataset.regenUser,
            target: target ? { ...target, effort: store.selectedEffort } : null,
            accessMode: store.selectedAccess,
          },
        });
      } catch (err) {
        onToast(err.message);
      } finally {
        regenBtn.disabled = false;
      }
      return;
    }

    const selHead = e.target.closest('[data-select-head], [data-jump-node]');
    if (selHead && store.activeConvId) {
      const targetId = selHead.dataset.selectHead || selHead.dataset.jumpNode;
      let leaf = store.nodes.get(targetId);
      if (selHead.dataset.jumpNode && leaf) {
        let kids = store.getChildren(leaf.id);
        while (kids.length) { leaf = kids[0]; kids = store.getChildren(leaf.id); }
      }
      try {
        await api(`/api/v2/conversations/${encodeURIComponent(store.activeConvId)}/head`, {
          method: 'POST',
          body: { nodeId: leaf ? leaf.id : targetId },
        });
      } catch (err) {
        onToast(err.message);
      }
      return;
    }

    const editBtn = e.target.closest('[data-edit-node]');
    if (editBtn) {
      const node = store.nodes.get(editBtn.dataset.editNode);
      if (node) onEditTurn(node);
      return;
    }

    const branchBtn = e.target.closest('[data-branch-node]');
    if (branchBtn) {
      const node = store.nodes.get(branchBtn.dataset.branchNode);
      if (node) onBranchFrom(node);
      return;
    }

    const incBtn = e.target.closest('[data-include-all]');
    if (incBtn) {
      onIncludeAll(incBtn.dataset.includeAll);
      return;
    }

    const mergeBtn = e.target.closest('[data-merge-user]');
    if (mergeBtn && store.activeConvId) {
      mergeBtn.disabled = true;
      try {
        const target = (store.selectedTargets && store.selectedTargets[0]) || null;
        await api(`/api/v2/conversations/${encodeURIComponent(store.activeConvId)}/merge`, {
          method: 'POST',
          body: { userNodeId: mergeBtn.dataset.mergeUser, target, accessMode: 'look' },
        });
      } catch (err) {
        onToast(err.message);
      } finally {
        mergeBtn.disabled = false;
      }
    }
  });

  queueEl.addEventListener('click', async e => {
    const h = queueEl._handlers;
    if (!h || !h.store.activeConvId) return;
    const cancelBtn = e.target.closest('[data-cancel-queue]');
    if (cancelBtn) {
      try {
        await api(`/api/v2/conversations/${encodeURIComponent(h.store.activeConvId)}/queue/${encodeURIComponent(cancelBtn.dataset.cancelQueue)}`, { method: 'DELETE' });
      } catch (err) {
        h.onToast(err.message);
      }
      return;
    }
    if (e.target.closest('[data-resume-queue]')) {
      try {
        await api(`/api/v2/conversations/${encodeURIComponent(h.store.activeConvId)}/queue/resume`, { method: 'POST', body: {} });
      } catch (err) {
        h.onToast(err.message);
      }
    }
  });
}
