// ONE Single Timeline Renderer for Chattering v2 — harmonized with Chattering's
// quiet editorial transcript design (`design/01-tokens.md`, `design/43-conversation-surfaces.md`,
// `conversation-reader.css`), with true in-place DOM reconciliation so streaming
// updates NEVER wipe earlier messages, never break text selection, and preserve
// user-toggled <details> sections.

import { api } from './state.js';
import { esc, renderMarkdown, renderDiffHtml } from './markdown.js';
import { fmtTokens, parseClientUsage, formatTurnUsage } from './usage.js';
import { harnessShortLabel, delegationStatusMeta, formatDurationCompact } from './tree-drawer.js';

const DEFAULT_ASK_AGAIN_MS = 90 * 1000;
const INITIAL_VISIBLE_ROWS = 40;
const LOAD_OLDER_STEP = 40;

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

function renderCompactionBlockHtml(nodeId, idx, b, openDetailsSet) {
  const key = `${nodeId}:cmp:${idx}`;
  const isOpen = openDetailsSet && openDetailsSet.get(key) === true;
  const range = b.beforeTokens && b.afterTokens
    ? `${fmtTokens(b.beforeTokens)} → ${fmtTokens(b.afterTokens)}`
    : (b.beforeTokens ? `from ${fmtTokens(b.beforeTokens)}` : '');
  const who = b.source === 'agy-checkpoint' ? 'Antigravity compacted'
    : b.source === 'claude-compact' ? 'Claude Code compacted'
    : b.source === 'codex-compact' ? 'Codex compacted'
    : b.source === 'pi-compaction' ? 'Pi compacted'
    : 'compacted';
  const extras = [];
  if (range) extras.push(range);
  if (b.preservedUserCount) extras.push(`${b.preservedUserCount} user intents preserved`);
  if (b.fileDiffsCount) extras.push(`${b.fileDiffsCount} file diffs`);
  const summaryBody = String(b.summary || '').trim();
  return `
    <details class="v2-compact-mark v2-inline-compact" data-block-key="${esc(key)}" ${isOpen ? 'open' : ''}>
      <summary>▤ ${esc(who)}${extras.length ? ' · ' + esc(extras.join(' · ')) : ''} · click to read summary</summary>
      <div class="v2-compact-body">${summaryBody ? `<div class="md md-body">${renderMarkdown(summaryBody)}</div>` : '<p>Earlier steps were summarized to free context space.</p>'}</div>
    </details>
  `;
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
  const p = args.file_path || args.notebook_path || args.path || args.Path || args.TargetFile || args.AbsolutePath || args.FilePath || '';
  return typeof p === 'string' && p.trim() ? p.trim() : '';
}

function isFileWriteToolName(name) {
  const nm = String(name || '').toLowerCase();
  return nm === 'edit'
    || nm === 'write'
    || nm === 'edit_file'
    || nm === 'write_file'
    || nm === 'write_to_file'
    || nm === 'replace'
    || nm === 'replace_file_content'
    || nm === 'multi_replace_file_content'
    || nm === 'apply_patch'
    || nm === 'create_file';
}

function splitFileLines(text) {
  if (typeof text !== 'string' || !text) return [];
  const norm = text.replace(/\r\n/g, '\n');
  return (norm.endsWith('\n') ? norm.slice(0, -1) : norm).split('\n');
}

function diffTextPair(oldStr, newStr, maxPerSide = 80) {
  const oldLines = splitFileLines(oldStr);
  const newLines = splitFileLines(newStr);
  // Trim shared prefix/suffix lines so counts reflect real changed lines
  let p = 0;
  while (p < oldLines.length && p < newLines.length && oldLines[p] === newLines[p]) p++;
  let oEnd = oldLines.length - 1;
  let nEnd = newLines.length - 1;
  while (oEnd >= p && nEnd >= p && oldLines[oEnd] === newLines[nEnd]) { oEnd--; nEnd--; }
  const del = Math.max(0, oEnd - p + 1);
  const add = Math.max(0, nEnd - p + 1);
  const diff = [
    ...oldLines.slice(p, oEnd + 1).slice(0, maxPerSide).map(l => '-' + l),
    ...newLines.slice(p, nEnd + 1).slice(0, maxPerSide).map(l => '+' + l),
  ].join('\n');
  return { add, del, diff };
}

function countDiffLines(diff) {
  let add = 0;
  let del = 0;
  for (const ln of String(diff || '').split('\n')) {
    if (ln.startsWith('+') && !ln.startsWith('+++')) add++;
    else if (ln.startsWith('-') && !ln.startsWith('---')) del++;
  }
  return { add, del };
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

export function computeStepFileChanges(items, cwd) {
  const byPath = new Map();
  const cleanCwd = cwd ? String(cwd).replace(/\/+$/, '') : '';
  const recordChange = (rawPath, { isWrite, isAppend, add, del, diff, hasCounts }) => {
    if (!rawPath) return;
    let rel = rawPath;
    if (cleanCwd && rel.startsWith(cleanCwd + '/')) rel = rel.slice(cleanCwd.length + 1);
    else rel = rel.replace(/^\/home\/[^/]+/, '~');
    const slash = rel.lastIndexOf('/');
    const base = slash >= 0 ? rel.slice(slash + 1) : rel;
    const dir = slash >= 0 ? rel.slice(0, slash + 1) : '';

    const prev = byPath.get(rawPath);
    if (prev) {
      prev.steps += 1;
      if (isWrite && !isAppend && prev.kind === 'added') {
        if (hasCounts) {
          prev.add = add;
          prev.del = 0;
          prev.hasCounts = true;
        }
        if (diff) prev.diff = diff;
      } else {
        if (hasCounts) {
          prev.add += add;
          prev.del += del;
          prev.hasCounts = true;
        }
        if (diff) prev.diff = prev.diff ? prev.diff + '\n' + diff : diff;
      }
    } else {
      byPath.set(rawPath, {
        path: rawPath,
        rel,
        base,
        dir,
        kind: isWrite ? 'added' : 'modified',
        add,
        del,
        hasCounts,
        steps: 1,
        diff,
      });
    }
  };

  for (const { block: b } of items) {
    if (!b || b.kind !== 'tool' || b.isError || !isFileWriteToolName(b.name)) continue;
    const nm = String(b.name || '').toLowerCase();
    const a = (b.args && typeof b.args === 'object') ? b.args : {};

    // Codex `apply_patch` passes multi-file changes under `args.changes`.
    if (nm === 'apply_patch' && Array.isArray(a.changes) && a.changes.length) {
      for (const ch of a.changes) {
        if (!ch || typeof ch.path !== 'string' || !ch.path.trim()) continue;
        const chDiff = typeof ch.diff === 'string' ? ch.diff : '';
        const chCounts = chDiff ? countDiffLines(chDiff) : { add: 0, del: 0 };
        const chKind = ch.kind && (ch.kind.type === 'add' || ch.kind === 'add');
        recordChange(ch.path.trim(), {
          isWrite: Boolean(chKind),
          isAppend: false,
          add: chCounts.add,
          del: chCounts.del,
          diff: chDiff,
          hasCounts: Boolean(chDiff),
        });
      }
      continue;
    }

    const rawPath = extractToolPath(b);
    if (!rawPath) continue;
    const isWrite = nm === 'write' || nm === 'write_file' || nm === 'create_file' || nm === 'write_to_file';
    const isAppend = Boolean(a.Append ?? a.append);
    let add = 0;
    let del = 0;
    let diff = b.diff || '';
    let hasCounts = false;

    const stats = b.diffStats && typeof b.diffStats === 'object' ? b.diffStats : null;
    if (stats && typeof stats.add === 'number' && typeof stats.del === 'number') {
      add = stats.add;
      del = stats.del;
      hasCounts = true;
    } else if (diff) {
      const c = countDiffLines(diff);
      add = c.add;
      del = c.del;
      hasCounts = true;
    } else {
      const chunks = Array.isArray(a.edits)
        ? a.edits
        : (Array.isArray(a.ReplacementChunks) ? a.ReplacementChunks : null);
      if (chunks && chunks.length) {
        const parts = [];
        for (const c of chunks) {
          if (!c || typeof c !== 'object') continue;
          const oS = c.oldText ?? c.old_string ?? c.Target ?? c.TargetContent ?? null;
          const nS = c.newText ?? c.new_string ?? c.Replacement ?? c.ReplacementContent ?? null;
          if (typeof oS !== 'string' || typeof nS !== 'string') continue;
          const d = diffTextPair(oS, nS, 60);
          add += d.add;
          del += d.del;
          if (d.diff) parts.push(d.diff);
          hasCounts = true;
        }
        diff = parts.join('\n');
      } else {
        const oldStr = a.old_string ?? a.oldText ?? a.Target ?? a.TargetContent ?? null;
        const newStr = a.new_string ?? a.newText ?? a.Replacement ?? a.ReplacementContent ?? a.content ?? a.Content ?? a.CodeContent ?? null;
        if (typeof oldStr === 'string' && typeof newStr === 'string') {
          const d = diffTextPair(oldStr, newStr, 80);
          add = d.add;
          del = d.del;
          diff = d.diff;
          hasCounts = true;
        } else if (isWrite && (typeof newStr === 'string' || a.EmptyFile === true)) {
          const lines = typeof newStr === 'string' ? splitFileLines(newStr) : [];
          add = lines.length;
          diff = lines.slice(0, 120).map(l => '+' + l).join('\n');
          hasCounts = true;
        }
      }
      if (!isWrite && typeof b.output === 'string' && b.output) {
        const m = /\(\+(\d+)\/-(\d+)\s+lines?\)/.exec(b.output);
        if (m) {
          add = Number(m[1]);
          del = Number(m[2]);
          hasCounts = true;
        }
      }
    }

    recordChange(rawPath, { isWrite, isAppend, add, del, diff, hasCounts });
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
    let counts = '';
    if (f.hasCounts) {
      counts = f.kind === 'added' && f.del === 0
        ? `<span class="sc-n"><span class="sc-add">+${f.add}</span></span>`
        : `<span class="sc-n"><span class="sc-add">+${f.add}</span><span class="sc-del">−${f.del}</span></span>`;
    }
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
  const launches = items.filter(it => {
    const b = it && it.block;
    if (!b || b.kind !== 'tool' || b.name !== 'delegate') return false;
    // Only render v1 Pi .dg-card placeholders when it looks like a v1 Pi delegation (not a v2 universal `del_*`).
    const out = String(b.output || '');
    if (/\bdel_[0-9a-f]{12,}/i.test(out)) return false;
    return true;
  });
  if (!launches.length || !dgConvKey) return '';
  return `<div class="dg-cards">` + launches.map((it, ordinal) => {
    const b = it.block;
    const taskId = delegateTaskIdFromBlock(b);
    const title = delegateTitleFromBlock(b);
    const eid = b._entryId || (node.nativeBookmark && node.nativeBookmark.entryId) || node.id || '';
    return `<div class="dg-card" data-dg-key="${esc(dgConvKey)}" data-dg-eid="${esc(eid)}" data-dg-call="${esc(b.callId || '')}" data-dg-id="${esc(taskId)}" data-dg-title="${esc(title)}" data-dg-ordinal="${ordinal}"></div>`;
  }).join('') + `</div>`;
}

function renderUniversalDelegationsHtml(node, delegs, openDetailsSet, { descCountById = null, canAct = true } = {}) {
  if (!Array.isArray(delegs) || !delegs.length) return '';
  return `<div class="v2-deleg-cards">` + delegs.map(d => {
    const key = `${node.id}:udel:${d.id}`;
    const st = delegationStatusMeta(d.status);
    const live = d.status === 'running' || d.status === 'waiting_approval';
    const hasPref = openDetailsSet && openDetailsSet.has(key);
    const isOpen = hasPref ? openDetailsSet.get(key) : (d.status === 'waiting_approval');
    const stats = d.stats || {};
    const dur = formatDurationCompact(d.createdAt, d.finishedAt);
    const descCount = descCountById ? (descCountById.get(d.id) || 0) : 0;
    const modelLabel = d.modelLabel && d.modelLabel !== d.agentId
      ? `${harnessShortLabel(d.agentId)} · ${d.modelLabel}`
      : harnessShortLabel(d.agentId);
    const metaBits = [
      d.role || '',
      d.accessMode && d.accessMode !== 'full' ? d.accessMode : '',
      dur,
      stats.toolCount ? `${stats.toolCount} ${stats.toolCount === 1 ? 'tool' : 'tools'}` : '',
      stats.filesTouchedCount ? `${stats.filesTouchedCount} ${stats.filesTouchedCount === 1 ? 'file' : 'files'}` : '',
      descCount ? `+${descCount} nested` : '',
    ].filter(Boolean);
    const snippet = d.errorText || stats.latestSnippet || '';
    const stepsHtml = Array.isArray(stats.recentSteps) && stats.recentSteps.length
      ? `<div class="v2-subagent-steps">${stats.recentSteps.map(step => `<div class="v2-subagent-step">${step.isError ? '✗' : step.done ? '✓' : '●'} ${esc(step.name)}${step.summary ? ' · ' + esc(step.summary) : ''}</div>`).join('')}</div>`
      : '';
    const filesHtml = Array.isArray(stats.filesTouched) && stats.filesTouched.length
      ? `<div class="v2-deleg-files">Files: ${stats.filesTouched.slice(0, 10).map(f => `<code>${esc(f.split('/').pop() || f)}</code>`).join(' ')}</div>`
      : '';
    const pendingHtml = stats.pendingApprovalCount
      ? `<div class="v2-deleg-apr-bar">⚠ Waiting for your OK: ${esc((stats.pendingApprovals || []).map(a => a.subject).join('; '))} <button type="button" class="v2-sub-open-btn is-warn" data-open-deleg-conv="${esc(d.childConversationId)}">Approve ↗</button></div>`
      : '';
    const actsHtml = `
      <span class="v2-deleg-acts">
        <button type="button" class="v2-sub-open-btn" data-open-deleg-conv="${esc(d.childConversationId)}" title="Open full subagent conversation to inspect every message, thinking block, tool call, and diff">Open ↗</button>
        <button type="button" class="v2-sub-open-btn" data-open-deleg-graph="${esc(d.id)}" title="Open delegation graph explorer">⑂ Graph</button>
        ${canAct && live ? `<button type="button" class="v2-sub-open-btn is-danger" data-deleg-control="cancel" data-deleg-id="${esc(d.id)}" title="Stop this subagent and its descendants">Stop</button>` : ''}
        ${canAct && !live && d.status !== 'cancelled' && d.review !== 'accepted' ? `<button type="button" class="v2-sub-open-btn" data-deleg-review="accepted" data-deleg-id="${esc(d.id)}">Accept</button>` : ''}
        ${canAct && !live && d.status !== 'cancelled' && d.review !== 'rejected' ? `<button type="button" class="v2-sub-open-btn" data-deleg-review="rejected" data-deleg-id="${esc(d.id)}">Reject</button>` : ''}
      </span>
    `;
    return `
      <details class="v2-deleg-card" data-block-key="${esc(key)}" data-tone="${esc(st.tone)}" data-deleg-id="${esc(d.id)}" ${isOpen ? 'open' : ''}>
        <summary class="v2-deleg-sum">
          <span class="dg-state" data-tone="${esc(st.tone)}">${st.glyph} ${esc(st.word)}</span>
          <span class="v2-deleg-title">↳ ${esc(d.title)}</span>
          <span class="agent-pill v2-deleg-harness">${esc(modelLabel)}</span>
          ${d.review && d.review !== 'unreviewed' ? `<span class="dg-graph-review" data-review="${esc(d.review)}">${esc(d.review)}</span>` : ''}
          ${d.paused ? '<span class="dg-graph-tag">paused</span>' : ''}
          ${metaBits.length ? `<span class="v2-deleg-meta">${esc(metaBits.join(' · '))}</span>` : ''}
          ${snippet ? `<span class="v2-deleg-snip">${esc(snippet.slice(0, 110))}</span>` : ''}
          ${actsHtml}
        </summary>
        <div class="v2-deleg-body">
          ${pendingHtml}
          ${d.prompt ? `<div class="v2-deleg-sec-lbl">Brief</div><pre class="tool-output v2-deleg-pre">${esc(d.prompt.slice(0, 1400))}${d.prompt.length > 1400 ? '…' : ''}</pre>` : ''}
          ${stepsHtml}
          ${filesHtml}
          ${d.errorText ? `<div class="v2-deleg-err">${esc(d.errorText)}</div>` : ''}
          ${d.resultSummary ? `<div class="v2-deleg-sec-lbl">Result</div><pre class="tool-output v2-deleg-pre">${esc(d.resultSummary.slice(0, 2400))}${d.resultSummary.length > 2400 ? '…' : ''}</pre>` : (!stepsHtml && !d.errorText ? `<div class="v2-sub-empty">${live ? 'Working in child conversation…' : 'No final text output.'}</div>` : '')}
        </div>
      </details>
    `;
  }).join('') + `</div>`;
}

function delegationListSig(delegs, descCountById) {
  if (!Array.isArray(delegs) || !delegs.length) return '';
  return delegs.map(d => {
    const st = d.stats || {};
    const dc = descCountById ? (descCountById.get(d.id) || 0) : 0;
    return `${d.id}:${d.status}:${d.review}:${d.paused ? 1 : 0}:${st.toolCount || 0}:${st.filesTouchedCount || 0}:${st.pendingApprovalCount || 0}:${(d.resultSummary || '').length}:${(st.latestSnippet || '').length}:${dc}`;
  }).join(',');
}

function synthesizeEditDiff(b) {
  if (!b || b.diff) return b ? b.diff : '';
  const nm = String(b.name || '').toLowerCase();
  if (!nm.includes('edit') && !nm.includes('replace')) return '';
  const a = (b.args && typeof b.args === 'object') ? b.args : {};
  const chunks = Array.isArray(a.edits)
    ? a.edits
    : (Array.isArray(a.ReplacementChunks) ? a.ReplacementChunks : null);
  if (chunks && chunks.length) {
    return chunks.map(c => {
      if (!c || typeof c !== 'object') return '';
      const oS = c.oldText ?? c.old_string ?? c.Target ?? c.TargetContent ?? null;
      const nS = c.newText ?? c.new_string ?? c.Replacement ?? c.ReplacementContent ?? null;
      if (typeof oS !== 'string' || typeof nS !== 'string' || oS === nS) return '';
      return diffTextPair(oS, nS, 60).diff;
    }).filter(Boolean).join('\n');
  }
  const oldStr = a.old_string ?? a.oldText ?? a.Target ?? a.TargetContent ?? null;
  const newStr = a.new_string ?? a.newText ?? a.Replacement ?? a.ReplacementContent ?? null;
  if (typeof oldStr !== 'string' || typeof newStr !== 'string' || oldStr === newStr) return '';
  return diffTextPair(oldStr, newStr, 80).diff;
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
    } else if (b.kind === 'compaction') {
      flushSteps();
      out.push(renderCompactionBlockHtml(node.id, idx, b, openDetailsSet));
    } else if (b.kind === 'steer' && (b.text || '').trim()) {
      flushSteps();
      out.push(`<div class="v2-steer-callout"><span class="v2-steer-lbl">↳ steered</span><div class="v2-steer-text">${esc(b.text)}</div></div>`);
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
  const pu = node.usage ? parseClientUsage(node.usage, { agentId: node.agentId || '', modelId: node.modelId || '' }) : null;
  const uSig = pu ? `${pu.contextTokens}/${pu.cacheRead}/${pu.output}/${pu.cost || 0}/${pu.compacted ? 1 : 0}` : '';
  return `${node.id}|${node.status}|${node.updatedAt || ''}|${(node.text || '').length}|${node.errorText || ''}|${bSig}|${aSig}|${wSig}|${uSig}|${extra}`;
}

export function modelLabelFor(ans) {
  const parts = [];
  const raw = ans.modelLabel || ans.modelId || '';
  const short = raw.includes('/') ? raw.slice(raw.indexOf('/') + 1) : raw;
  const fullId = String(ans.modelId || '');
  const provider = fullId.includes('/') ? fullId.slice(0, fullId.indexOf('/')) : '';
  if (short) parts.push(short);
  else if (ans.agentId) parts.push(ans.agentId);
  if (provider && (!short || !short.toLowerCase().includes(provider.toLowerCase()))) {
    parts.push(provider);
  }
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
      const pu = parseClientUsage(n.usage, { agentId: n.agentId || '', modelId: n.modelId || '' });
      lastUsage = pu || n.usage;
      if (pu && pu.cost > 0) totalCost += pu.cost;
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

// Long user prompts collapse by default so pasting a huge spec/log never forces
// tedious scrolling through the conversation. Expanded state stays sticky per
// turn across live streaming via openDetailsSet.
const USER_FOLD_LINES = 10;
const USER_FOLD_CHARS = 900;
const USER_DOM_SLICE_CHARS = 12000;
const USER_PREVIEW_SLICE_CHARS = 2400;

function countTextLines(s) {
  if (!s) return 0;
  let n = 1;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) n++;
  return n;
}

function fmtTextSize(chars) {
  if (chars >= 1024 * 1024) return (chars / (1024 * 1024)).toFixed(1).replace(/\.0$/, '') + ' MB';
  if (chars >= 1024) return (chars / 1024).toFixed(chars >= 10 * 1024 ? 0 : 1).replace(/\.0$/, '') + ' KB';
  return `${chars} chars`;
}

function shouldFoldUserText(text) {
  const s = String(text || '');
  if (!s) return false;
  if (s.length > USER_FOLD_CHARS) return true;
  return countTextLines(s) > USER_FOLD_LINES;
}

function userFoldPreviewText(text) {
  const s = String(text || '');
  if (s.length <= USER_DOM_SLICE_CHARS) return s;
  const nl = s.lastIndexOf('\n', USER_PREVIEW_SLICE_CHARS);
  return s.slice(0, nl > USER_PREVIEW_SLICE_CHARS / 2 ? nl : USER_PREVIEW_SLICE_CHARS);
}

function userCopyText(node) {
  if (!node) return '';
  const pieces = [];
  for (const p of node.parts || []) {
    if (p && p.kind === 'pasted' && p.text) pieces.push(String(p.text));
  }
  if (node.text) pieces.push(String(node.text));
  return pieces.join('\n\n');
}

function buildRowDescriptors(store, approvalsByNode, openDetailsSet) {
  const path = store.getActivePath();
  const rows = [];
  let lastModelKey = '';
  let prevContextTokens = 0;
  const cwd = (store.conversation && store.conversation.cwd) || store.draftCwd || '';
  const dgConvKey = (store.conversation && store.conversation.meta && store.conversation.meta.v1Key)
    || (store.activeConvId ? 'v2:' + store.activeConvId : '');
  const canAct = store.canAct !== false;

  // Map universal v2 delegations launched from this conversation to their anchor assistant nodes.
  const delegsByNode = new Map();
  const unanchoredDelegs = [];
  const descCountById = new Map();
  const graph = store.delegationGraph;
  if (graph && Array.isArray(graph.delegations) && graph.delegations.length) {
    const kidsOfConv = new Map();
    for (const d of graph.delegations) {
      if (!kidsOfConv.has(d.parentConversationId)) kidsOfConv.set(d.parentConversationId, []);
      kidsOfConv.get(d.parentConversationId).push(d);
    }
    const countDesc = convId => {
      let c = 0;
      for (const k of (kidsOfConv.get(convId) || [])) c += 1 + countDesc(k.childConversationId);
      return c;
    };
    for (const d of graph.delegations) {
      if (d.parentConversationId !== store.activeConvId) continue;
      descCountById.set(d.id, countDesc(d.childConversationId));
      if (d.parentNodeId && store.nodes.has(d.parentNodeId)) {
        if (!delegsByNode.has(d.parentNodeId)) delegsByNode.set(d.parentNodeId, []);
        delegsByNode.get(d.parentNodeId).push(d);
      } else {
        unanchoredDelegs.push(d);
      }
    }
  }
  const lastAssistantOnPath = [...path].reverse().find(n => n && (n.kind === 'assistant' || n.kind === 'merge')) || null;
  if (unanchoredDelegs.length && lastAssistantOnPath) {
    const arr = delegsByNode.get(lastAssistantOnPath.id) || [];
    arr.push(...unanchoredDelegs);
    delegsByNode.set(lastAssistantOnPath.id, arr);
  }
  const collectDelegs = ans => {
    if (!ans) return [];
    if (Array.isArray(ans._coalescedIds)) {
      const out = [];
      for (const cid of ans._coalescedIds) {
        const arr = delegsByNode.get(cid);
        if (arr) out.push(...arr);
      }
      return out;
    }
    return delegsByNode.get(ans.id) || [];
  };

  for (let i = 0; i < path.length; i++) {
    const node = path[i];

    if (node.kind === 'user') {
      const siblings = store.getChildren(node.parentId).filter(n => n.kind === 'user');
      const sibIdx = siblings.findIndex(s => s.id === node.id);
      const isLong = shouldFoldUserText(node.text);
      const isExpanded = isLong && Boolean(openDetailsSet.get('user-expand:' + node.id));
      const hasNextReply = Boolean(path[i + 1] && (path[i + 1].kind === 'assistant' || path[i + 1].kind === 'merge'));
      const sig = nodeSignature(node, null, `sib:${sibIdx}/${siblings.length}|fold:${isLong ? (isExpanded ? 'open' : 'shut') : 'none'}|nr:${hasNextReply ? 1 : 0}`);
      rows.push({
        key: `user:${node.id}`,
        sig,
        nodeId: node.id,
        render: () => {
          const partsHtml = (node.parts || []).map((p, idx) => {
            if (p.kind === 'image' && p.preview) {
              return `<button type="button" class="ctx-chip is-clickable" data-inspect-turn-img="${esc(p.preview)}" data-inspect-turn-img-label="${esc(p.label || 'Image')}" title="Click to view ${esc(p.label || 'Image')}"><img class="ctx-img-thumb" src="${esc(p.preview)}" loading="lazy" decoding="async" alt="" /><span>${esc(p.label || 'Image')}</span></button>`;
            }
            const icon = p.kind === 'project-memory' ? '◈' : p.kind === 'file' ? '▤' : p.kind === 'include-all' ? '⑂' : p.kind === 'pasted' ? '⎘' : '✎';
            const cls = `ctx-chip${p.kind === 'project-memory' ? ' memory' : ''}${p.kind === 'pasted' ? ' pasted' : ''}`;
            if (p.text) {
              let tip = p.preview ? `${p.preview} — click to read` : 'Click to read full text';
              if (p.kind === 'project-memory') {
                const tok = p.estTokens || Math.ceil(p.text.length / 4);
                const tokLbl = tok >= 1000 ? `~${Math.round(tok / 1000)}K tokens` : `~${tok} tokens`;
                const bits = [tokLbl];
                if (p.omitted && p.omitted.evidenceQuotesTotal > 0) {
                  bits.push(`${p.omitted.evidenceQuotesIncluded}/${p.omitted.evidenceQuotesTotal} intent quotes`);
                } else if (p.truncated) {
                  bits.push('trimmed to fit budget');
                }
                tip = `${bits.join(' · ')} — click to read`;
              }
              return `<button type="button" class="${cls} is-clickable" data-inspect-turn-part="${esc(node.id)}:${idx}" title="${esc(tip)}"><span>${icon} ${esc(p.label || p.kind)}</span></button>`;
            }
            return `<span class="${cls}"><span>${icon} ${esc(p.label || p.kind)}</span></span>`;
          }).join('');

          const switcherHtml = siblings.length > 1 ? `
            <span class="branch-switcher">
              <button type="button" data-jump-node="${esc(siblings[(sibIdx - 1 + siblings.length) % siblings.length].id)}" title="Previous edit">‹</button>
              <span>${sibIdx + 1} / ${siblings.length}</span>
              <button type="button" data-jump-node="${esc(siblings[(sibIdx + 1) % siblings.length].id)}" title="Next edit">›</button>
            </span>
          ` : '';

          const rawText = String(node.text || '');
          const lineCount = isLong ? countTextLines(rawText) : 0;
          const sizeLabel = isLong ? `${lineCount.toLocaleString()} lines · ${fmtTextSize(rawText.length)}` : '';
          const shownText = isLong && !isExpanded ? userFoldPreviewText(rawText) : rawText;

          const stickyBarHtml = isLong && isExpanded ? `
            <div class="turn-user-sticky-bar">
              <span class="turn-user-stats">${esc(sizeLabel)}</span>
              <div class="turn-user-sticky-acts">
                ${hasNextReply ? `<button type="button" class="turn-user-fold-btn" data-jump-reply="${esc(node.id)}" title="Jump down to reply">↓ reply</button>` : ''}
                <button type="button" class="turn-user-fold-btn" data-toggle-user-fold="${esc(node.id)}">Collapse</button>
              </div>
            </div>
          ` : '';

          const bodyHtml = rawText ? `
            <div class="turn-user-body">
              <div class="turn-user-text">${esc(shownText)}</div>
            </div>
          ` : '';

          const foldBarHtml = isLong ? (
            isExpanded
              ? `<div class="turn-user-fold-bar"><button type="button" class="turn-user-fold-btn" data-toggle-user-fold="${esc(node.id)}">Collapse · ${esc(sizeLabel)}</button></div>`
              : `<div class="turn-user-fold-bar"><button type="button" class="turn-user-fold-btn" data-toggle-user-fold="${esc(node.id)}">Show all · ${esc(sizeLabel)}</button></div>`
          ) : '';

          const foldCls = isLong ? (isExpanded ? ' is-expanded' : ' is-folded') : '';
          const hasCopy = Boolean(rawText || (node.parts || []).some(p => p && p.kind === 'pasted' && p.text));

          return `
            <article class="turn-user${siblings.length > 1 ? ' has-siblings' : ''}${foldCls}" data-node-id="${esc(node.id)}" data-node-kind="user">
              ${stickyBarHtml}
              ${partsHtml ? `<div class="turn-user-parts">${partsHtml}</div>` : ''}
              ${bodyHtml}
              ${foldBarHtml}
              <div class="turn-actions">
                ${switcherHtml}
                ${hasCopy ? `<button type="button" class="turn-action-btn" data-copy-node="${esc(node.id)}" title="Copy message">copy</button>` : ''}
                <button type="button" class="turn-action-btn" data-edit-node="${esc(node.id)}" title="Edit and create a sibling branch">edit</button>
                <button type="button" class="turn-action-btn" data-branch-node="${esc(node.id)}" title="Continue a new branch from here inside this conversation">branch</button>
                <button type="button" class="turn-action-btn" data-fork-node="${esc(node.id)}" title="Duplicate conversation through this message into a separate conversation">fork</button>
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

        const prevCtxSnapshot = prevContextTokens;
        const selectedAns = answers.find(a => a.id === activeAnswerId) || answers[0];
        if (selectedAns && selectedAns.usage) {
          const sp = parseClientUsage(selectedAns.usage, { agentId: selectedAns.agentId || '', modelId: selectedAns.modelId || '' });
          if (sp && sp.contextTokens > 0 && !sp.isCumulative) prevContextTokens = sp.contextTokens;
        }

        const groupSig = `${isMulti ? 'M' : 'S'}|bar:${showModelBar ? barLabel : ''}|sel:${activeAnswerId}|pctx:${prevCtxSnapshot}|` + answers.map(a =>
          nodeSignature(a, collectAprs(a), (a.id === activeAnswerId ? 'sel' : '') + '|ud:' + delegationListSig(collectDelegs(a), descCountById))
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
              const canInspectHandoff = Boolean(ans.handoffReceipt && (ans.handoffReceipt.preview || ans.handoffReceipt.carriedTurns > 0));
              const receipt = ans.handoffReceipt && ans.handoffReceipt.summary
                ? (canInspectHandoff
                    ? `<button type="button" class="abortbar handoff-receipt is-clickable${ans.handoffReceipt.nativeFork ? ' native-fork' : ''}" data-inspect-handoff="${esc(ans.id)}" title="Click to inspect the exact conversation history carried into this turn">${receiptIcon} ${esc(ans.handoffReceipt.summary)}</button>`
                    : `<div class="abortbar handoff-receipt${ans.handoffReceipt.nativeFork ? ' native-fork' : ''}">${receiptIcon} ${esc(ans.handoffReceipt.summary)}</div>`)
                : '';
              const usageFmt = formatTurnUsage(ans.usage, {
                agentId: ans.agentId || '',
                modelId: ans.modelId || ans.modelLabel || '',
                prevContextTokens: prevCtxSnapshot > 0 ? prevCtxSnapshot : null,
              });

              // Single assistant replies stay quiet and borderless like Classic
              // Chattering (live progress lives in the Bottom Live Strip).
              // Multi-model columns and merge replies show a clean column header.
              const showCardHdr = isMulti || ans.kind === 'merge';
              const showLiveStatus = !showCardHdr && stText && ans.status !== 'running';
              const ansFullId = String(ans.modelId || '');
              const ansProvider = ansFullId.includes('/') ? ansFullId.slice(0, ansFullId.indexOf('/')) : '';
              const subParts = [ansProvider, ans.agentId, ans.effort && ans.effort !== 'normal' ? ans.effort : ''].filter(Boolean);
              const hdrHtml = showCardHdr ? `
                <div class="answer-hdr">
                  <div class="answer-who">
                    <b>${esc(ans.kind === 'merge' ? 'Merged answer' : (ans.modelLabel || ans.agentId || 'AI'))}</b>
                    ${subParts.length ? `<span class="answer-sub">${esc(subParts.join(' · '))}</span>` : ''}
                  </div>
                  ${isMulti && isSelected ? `<span class="answer-current-tag">continues from here</span>` : ''}
                  ${stText ? `<span class="status-pill ${esc(ans.status)}">${esc(stText)}</span>` : ''}
                </div>
              ` : (showLiveStatus ? `<div class="answer-live-status ${esc(ans.status)}">${esc(stText)}</div>` : '');

              const ansDelegs = collectDelegs(ans);
              const uDelegHtml = renderUniversalDelegationsHtml(ans, ansDelegs, openDetailsSet, { descCountById, canAct });
              return `<article class="${cardCls} msg assistant" data-node-id="${esc(ans.id)}" data-node-kind="${esc(ans.kind)}" data-status="${esc(ans.status)}">${receipt}${hdrHtml}${renderBlocksHtml(ans, openDetailsSet, { cwd, dgConvKey, inlineWait: isMulti })}${uDelegHtml}<div class="v2-art-slot" data-v2-art-node="${esc(ans.id)}"></div>${aprs.map(renderApprovalHtml).join('')}${ans.errorText ? `<div class="error-banner"><span class="error-banner-text">${esc(ans.errorText)}</span>${ans.status === 'incomplete' || ans.status === 'failed' ? `<button type="button" class="v2-resume-btn" data-resume-node="${esc(ans.id)}" title="${ans.status === 'incomplete' ? 'Continue this interrupted reply with the same model' : 'Retry this reply with the same model'}">${ans.status === 'incomplete' ? 'Resume' : 'Retry'}</button>` : ''}</div>` : ''}<div class="turn-actions">${usageFmt.text ? `<button type="button" class="turn-usage" data-inspect-context title="${esc(usageFmt.title)}">${esc(usageFmt.text)}</button>` : ''}${ans.text ? `<button type="button" class="turn-action-btn" data-copy-node="${esc(ans.id)}" title="Copy message Markdown">copy</button>` : ''}${ans.text ? `<button type="button" class="turn-action-btn msg-read v2-msg-read" data-read-node="${esc(ans.id)}" title="Read aloud">read</button>` : ''}${ans.text && ans.status !== 'running' ? `<button type="button" class="turn-action-btn" data-notebook-node="${esc(ans.id)}" title="Turn this answer into a runnable Markdown rat notebook">notebook</button>` : ''}${isMulti ? `<button type="button" class="turn-action-btn" data-select-head="${esc(ans.id)}">${isSelected ? '✓ continuing here' : 'continue here'}</button>` : `<button type="button" class="turn-action-btn" data-branch-node="${esc(ans.id)}" title="Branch from here inside this conversation">branch</button>`}<button type="button" class="turn-action-btn" data-fork-node="${esc(ans.id)}" title="Duplicate conversation through this message into a separate conversation">fork</button>${ans.kind === 'assistant' && ans.status !== 'running' ? `<button type="button" class="turn-action-btn" data-regen-user="${esc(node.id)}" title="Ask again for another reply side by side">regenerate</button>` : ''}</div></article>`;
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
      prevContextTokens = 0;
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
      const soloDelegs = collectDelegs(node);
      const sig = nodeSignature(node, aprs, 'solo:' + barLabel + '|ud:' + delegationListSig(soloDelegs, descCountById));
      rows.push({
        key: `solo:${node.id}`,
        sig,
        isAssistantGroup: true,
        nodes: [node],
        render: () => `<div class="turn-answers-wrap">${showModelBar ? `<div class="modelbar"><span>${esc(barLabel)}</span></div>` : ''}<article class="answer-card single-prose msg assistant" data-node-id="${esc(node.id)}" data-node-kind="${esc(node.kind)}">${renderBlocksHtml(node, openDetailsSet, { cwd, dgConvKey })}${renderUniversalDelegationsHtml(node, soloDelegs, openDetailsSet, { descCountById, canAct })}<div class="v2-art-slot" data-v2-art-node="${esc(node.id)}"></div>${aprs.map(renderApprovalHtml).join('')}</article></div>`,
      });
    }
  }
  return rows;
}

export function renderTimeline(args) {
  const {
    store,
    listEl,
    queueEl,
    welcomeEl,
    expandAll = false,
    onEditTurn,
    onBranchFrom,
    onForkFrom = null,
    onOpenConversation = null,
    onIncludeAll,
    onInspectPart = null,
    onInspectImage = null,
    onInspectContext = null,
    onInspectHandoff = null,
    onNodeRendered = null,
    onBatchRendered = null,
    onReadAloud = null,
    onMakeNotebook = null,
    onResumeNode = null,
    onToast,
  } = args;
  const path = store.getActivePath();
  welcomeEl.hidden = path.length > 0 || store.queue.length > 0;

  if (!listEl._openDetails) listEl._openDetails = new Map();
  const openDetailsSet = listEl._openDetails;

  // Reset detail preferences and tail window when switching to a different conversation.
  if (listEl._convId !== store.activeConvId) {
    listEl._convId = store.activeConvId;
    listEl._visibleTail = INITIAL_VISIBLE_ROWS;
    openDetailsSet.clear();
  }
  if (expandAll) {
    listEl._visibleTail = Infinity;
  } else if (!listEl._visibleTail) {
    listEl._visibleTail = INITIAL_VISIBLE_ROWS;
  }

  const approvalsByNode = new Map();
  for (const a of store.approvals.values()) {
    const arr = approvalsByNode.get(a.nodeId) || [];
    arr.push(a);
    approvalsByNode.set(a.nodeId, arr);
  }

  const allRows = buildRowDescriptors(store, approvalsByNode, openDetailsSet);
  const cwd = (store.conversation && store.conversation.cwd) || store.draftCwd || '';

  // Tail-window very long histories so opening a 200+ turn conversation paints in <15ms.
  let rows = allRows;
  if (allRows.length > listEl._visibleTail) {
    const hiddenCount = allRows.length - listEl._visibleTail;
    rows = [
      {
        key: '__older__',
        sig: `older:${hiddenCount}`,
        nodes: [],
        render: () => `
          <div class="v2-older-bar">
            <button type="button" class="v2-older-btn" data-load-older>Show earlier turns (${hiddenCount} older)</button>
            <button type="button" class="v2-older-all-btn" data-load-all-older>Show all</button>
          </div>
        `,
      },
      ...allRows.slice(hiddenCount),
    ];
  }

  const forkedFrom = store.conversation && store.conversation.meta && store.conversation.meta.forkedFrom;
  if (forkedFrom && forkedFrom.conversationId) {
    const srcTitle = String(forkedFrom.title || 'the original conversation').replace(/^⤔\s*/, '').trim() || 'the original conversation';
    rows = [
      {
        key: '__fork_origin__',
        sig: `fork:${forkedFrom.conversationId}:${srcTitle}`,
        nodes: [],
        render: () => `
          <div class="v2-fork-origin">
            <span>⤔ Separate conversation · forked from</span>
            <button type="button" class="v2-fork-origin-link" data-open-fork-source="${esc(forkedFrom.conversationId)}">${esc(srcTitle)}</button>
          </div>
        `,
      },
      ...rows,
    ];
  }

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
  const mutatedWraps = [];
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
    if (mutated) {
      mutatedWraps.push(wrap);
      if (typeof onNodeRendered === 'function') {
        try { onNodeRendered(wrap, cwd, row.nodes || []); } catch {}
      }
    }
  }
  if (mutatedWraps.length && typeof onBatchRendered === 'function') {
    try { onBatchRendered(listEl, cwd, mutatedWraps); } catch {}
  }

  // Render queued messages strictly BELOW the timeline!
  const runningSubs = typeof store.getActiveRunningSubagents === 'function' ? store.getActiveRunningSubagents() : [];
  const waitingLabel = runningSubs.length === 1
    ? `waiting on ${runningSubs[0].title || runningSubs[0].role || 'subagent'} · runs next`
    : runningSubs.length > 1
      ? `waiting on ${runningSubs.length} subagents · runs next`
      : 'queued · runs next';
  const queueSig = JSON.stringify({
    waitingLabel,
    items: (store.queue || []).map(q => [q.id, q.state, q.envelope && q.envelope.text]),
  });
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
            <div class="queue-label">${esc(q.state === 'held' ? 'held · paused' : waitingLabel)}</div>
            <div class="queue-text">${esc((q.envelope && q.envelope.text) || ((q.envelope && q.envelope.parts) || []).filter(p => p && p.kind === 'pasted').map(p => p.label || 'Pasted text').join(' · ') || '')}</div>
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

  listEl._handlers = { onEditTurn, onBranchFrom, onForkFrom, onOpenConversation, onIncludeAll, onInspectPart, onInspectImage, onInspectContext, onInspectHandoff, onReadAloud, onMakeNotebook, onResumeNode, onToast, store, renderArgs: args };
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

  const expandOlder = all => {
    const h = listEl._handlers;
    if (!h || !h.renderArgs) return;
    const sc = listEl.closest('.timeline-scroll');
    const prevHeight = sc ? sc.scrollHeight : 0;
    const prevTop = sc ? sc.scrollTop : 0;
    listEl._visibleTail = all ? Infinity : ((listEl._visibleTail || INITIAL_VISIBLE_ROWS) + LOAD_OLDER_STEP);
    renderTimeline(h.renderArgs);
    if (sc && sc.scrollHeight > prevHeight) {
      sc.scrollTop = prevTop + (sc.scrollHeight - prevHeight);
    }
  };

  // Auto-load older turns smoothly when the user scrolls up to the top of a long conversation.
  const scrollHost = listEl.closest('.timeline-scroll');
  if (scrollHost && !scrollHost._v2OlderScrollBound) {
    scrollHost._v2OlderScrollBound = true;
    scrollHost.addEventListener('scroll', () => {
      if (scrollHost.scrollTop > 120) return;
      if (!listEl.querySelector('[data-load-older]')) return;
      if (listEl._olderAutoLock) return;
      listEl._olderAutoLock = true;
      requestAnimationFrame(() => {
        try {
          if (scrollHost.scrollTop <= 120 && listEl.querySelector('[data-load-older]')) {
            expandOlder(false);
          }
        } finally {
          listEl._olderAutoLock = false;
        }
      });
    }, { passive: true });
  }

  listEl.addEventListener('click', async e => {
    const h = listEl._handlers;
    if (!h) return;
    const { store, onEditTurn, onBranchFrom, onIncludeAll, onToast } = h;

    if (e.target.closest('[data-load-older]')) {
      e.preventDefault();
      expandOlder(false);
      return;
    }
    if (e.target.closest('[data-load-all-older]')) {
      e.preventDefault();
      expandOlder(true);
      return;
    }

    const openDelegConvBtn = e.target.closest('[data-open-deleg-conv]');
    if (openDelegConvBtn) {
      e.preventDefault();
      e.stopPropagation();
      const targetId = openDelegConvBtn.dataset.openDelegConv;
      if (targetId && h.onOpenConversation) h.onOpenConversation(targetId);
      return;
    }

    const openDelegGraphBtn = e.target.closest('[data-open-deleg-graph]');
    if (openDelegGraphBtn) {
      e.preventDefault();
      e.stopPropagation();
      const delId = openDelegGraphBtn.dataset.openDelegGraph;
      if (h.onOpenDelegationGraph) h.onOpenDelegationGraph(delId);
      return;
    }

    const delegCtrlBtn = e.target.closest('[data-deleg-control]');
    if (delegCtrlBtn) {
      e.preventDefault();
      e.stopPropagation();
      const id = delegCtrlBtn.dataset.delegId;
      const action = delegCtrlBtn.dataset.delegControl;
      if (!id || !action) return;
      delegCtrlBtn.disabled = true;
      try {
        await api(`/api/v2/delegations/${encodeURIComponent(id)}/control`, { method: 'POST', body: { action } });
        await store.refreshDelegationGraph();
        onToast(action === 'cancel' ? 'Delegation subtree stopped.' : `Delegation ${action}d.`);
      } catch (err) {
        onToast((err && err.message) || 'Could not control delegation.');
      } finally {
        if (delegCtrlBtn.isConnected) delegCtrlBtn.disabled = false;
      }
      return;
    }

    const delegRevBtn = e.target.closest('[data-deleg-review]');
    if (delegRevBtn) {
      e.preventDefault();
      e.stopPropagation();
      const id = delegRevBtn.dataset.delegId;
      const review = delegRevBtn.dataset.delegReview;
      if (!id || !review) return;
      delegRevBtn.disabled = true;
      try {
        await api(`/api/v2/delegations/${encodeURIComponent(id)}/review`, { method: 'POST', body: { review } });
        await store.refreshDelegationGraph();
        onToast(`Marked delegation ${review}.`);
      } catch (err) {
        onToast((err && err.message) || 'Could not record review.');
      } finally {
        if (delegRevBtn.isConnected) delegRevBtn.disabled = false;
      }
      return;
    }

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

    const nbBtn = e.target.closest('[data-notebook-node]');
    if (nbBtn) {
      const node = store.nodes.get(nbBtn.dataset.notebookNode);
      if (node && node.text && h.onMakeNotebook) {
        h.onMakeNotebook(nbBtn, node);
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

    const toggleFoldBtn = e.target.closest('[data-toggle-user-fold]');
    if (toggleFoldBtn) {
      e.preventDefault();
      const nodeId = toggleFoldBtn.dataset.toggleUserFold;
      if (nodeId) {
        if (!listEl._openDetails) listEl._openDetails = new Map();
        const key = 'user-expand:' + nodeId;
        const wasOpen = Boolean(listEl._openDetails.get(key));
        if (wasOpen) listEl._openDetails.delete(key);
        else listEl._openDetails.set(key, true);
        if (h.renderArgs) renderTimeline(h.renderArgs);
        if (wasOpen) {
          const turnEl = listEl.querySelector(`.turn-user[data-node-id="${CSS.escape(nodeId)}"]`);
          const sc = listEl.closest('.timeline-scroll');
          if (turnEl && sc) {
            const tr = turnEl.getBoundingClientRect();
            const sr = sc.getBoundingClientRect();
            if (tr.top < sr.top) turnEl.scrollIntoView({ block: 'nearest' });
          }
        }
      }
      return;
    }

    const jumpReplyBtn = e.target.closest('[data-jump-reply]');
    if (jumpReplyBtn) {
      e.preventDefault();
      const row = jumpReplyBtn.closest('.timeline-row');
      const nextRow = row && row.nextElementSibling;
      if (nextRow) nextRow.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }

    const inspectImgBtn = e.target.closest('[data-inspect-turn-img]');
    if (inspectImgBtn) {
      e.preventDefault();
      const src = inspectImgBtn.dataset.inspectTurnImg;
      const label = inspectImgBtn.dataset.inspectTurnImgLabel || 'Image';
      if (src && typeof h.onInspectImage === 'function') h.onInspectImage({ src, label });
      return;
    }

    const inspectPartBtn = e.target.closest('[data-inspect-turn-part]');
    if (inspectPartBtn) {
      e.preventDefault();
      const [nodeId, idxStr] = String(inspectPartBtn.dataset.inspectTurnPart || '').split(':');
      const node = nodeId && store.nodes.get(nodeId);
      const part = node && Array.isArray(node.parts) ? node.parts[Number(idxStr)] : null;
      if (part && h.onInspectPart) h.onInspectPart(part);
      return;
    }

    const copyNodeBtn = e.target.closest('[data-copy-node]');
    if (copyNodeBtn) {
      const node = store.nodes.get(copyNodeBtn.dataset.copyNode);
      const textToCopy = node ? (node.kind === 'user' ? userCopyText(node) : (node.text || '')) : '';
      if (textToCopy) {
        navigator.clipboard?.writeText(textToCopy).catch(() => {});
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

    const inspectCtxBtn = e.target.closest('[data-inspect-context]');
    if (inspectCtxBtn && typeof h.onInspectContext === 'function') {
      h.onInspectContext('window');
      return;
    }

    const inspectHandoffBtn = e.target.closest('[data-inspect-handoff]');
    if (inspectHandoffBtn && typeof h.onInspectHandoff === 'function') {
      const node = store.nodes.get(inspectHandoffBtn.dataset.inspectHandoff);
      if (node && node.handoffReceipt) h.onInspectHandoff(node);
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

    const forkBtn = e.target.closest('[data-fork-node]');
    if (forkBtn && typeof h.onForkFrom === 'function') {
      const node = store.nodes.get(forkBtn.dataset.forkNode);
      if (node) h.onForkFrom(node, forkBtn);
      return;
    }

    const openSourceBtn = e.target.closest('[data-open-fork-source]');
    if (openSourceBtn && typeof h.onOpenConversation === 'function') {
      h.onOpenConversation(openSourceBtn.dataset.openForkSource);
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
      return;
    }

    // Touch tap-to-reveal for hover-hidden message actions (covers phones with S-Pen/stylus where hover may report hover: hover).
    const isTouch = typeof window !== 'undefined'
      && typeof window.matchMedia === 'function'
      && window.matchMedia('(hover: none), (pointer: coarse)').matches;
    if (isTouch && !e.target.closest('button, a, input, textarea, select, summary, label, .turn-actions')) {
      const sel = typeof window.getSelection === 'function' ? String(window.getSelection() || '').trim() : '';
      if (!sel) {
        const card = e.target.closest('.turn-user, .answer-card');
        if (card) {
          const wasOpen = card.classList.contains('actions-open');
          for (const other of listEl.querySelectorAll('.actions-open')) {
            if (other !== card) other.classList.remove('actions-open');
          }
          card.classList.toggle('actions-open', !wasOpen);
        }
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
