// ONE Single Timeline Renderer for Chattering v2 — harmonized with Chattering's
// quiet editorial transcript design (`design/01-tokens.md`, `design/43-conversation-surfaces.md`,
// `conversation-reader.css`), with true in-place DOM reconciliation so streaming
// updates NEVER wipe earlier messages, never break text selection, and preserve
// user-toggled <details> sections.

import { api } from './state.js';
import { esc, renderMarkdown, renderMarkdownBuiltin } from './markdown.js';
import { fmtTokens, parseClientUsage, formatTurnUsage } from './usage.js';
import { harnessShortLabel, delegationStatusMeta, formatDurationCompact } from './tree-drawer.js';
import {
  toolExplainCache,
  explainCacheKey,
  renderToolExplainHtml,
  toggleToolExplain,
} from './live-strip.js';
import {
  cleanToolName,
  isShellToolName,
  isWriteToolName,
  isPatchToolName,
  isFileWriteToolName,
  cleanToolOutput,
  extractShellCommand,
  extractPrimaryToolPath,
  resolveToolPath,
  shortenDisplayPath,
  extractToolPaths,
  summarizeToolArgs,
  firstResultLine,
  countOutputLines,
  formatToolArgsDisplay,
  extractWriteContent,
  parseBlockStreamingArgs,
  formatStreamingProgress,
  splitFileLines,
  diffStatsPair,
  buildContextDiffText,
  renderRichDiffHtml,
  linkifyPathsInText,
} from './tool-semantics.js';
import {
  buildClientTurnSteps,
  mountOrUpdateStepRibbon,
  clearAllStepRibbonStates,
} from './step-ribbon.js';

const DEFAULT_ASK_AGAIN_MS = 90 * 1000;
const INITIAL_VISIBLE_ROWS = 40;
const LOAD_OLDER_STEP = 40;

function createFreshFoldMap() {
  return new Map();
}

function createFreshLiveReadSet() {
  return new Set();
}

function parseSingleElement(html) {
  const tpl = document.createElement('template');
  tpl.innerHTML = String(html || '').trim();
  return tpl.content.firstElementChild;
}

function stampDetailsInit(root) {
  if (!root) return;
  if (root.tagName === 'DETAILS' && root.dataset && root.dataset.blockKey && root._v2InitOpen === undefined) {
    root._v2InitOpen = root.open;
  }
  if (typeof root.querySelectorAll === 'function') {
    for (const det of root.querySelectorAll('details[data-block-key]')) {
      if (det._v2InitOpen === undefined) det._v2InitOpen = det.open;
    }
  }
}

function setProgDetailsOpen(det, desiredOpen) {
  if (!det || det.open === desiredOpen) {
    if (det) det._v2InitOpen = desiredOpen;
    return;
  }
  det._v2ProgOpen = desiredOpen;
  det._v2InitOpen = desiredOpen;
  det.open = desiredOpen;
}

function capturePendingDetails(root, openDetailsSet, liveReadSet) {
  if (!root || !openDetailsSet || typeof root.querySelectorAll !== 'function') return;
  for (const det of root.querySelectorAll('details[data-block-key]')) {
    if (det._v2InitOpen !== undefined && det.open !== det._v2InitOpen) {
      openDetailsSet.set(det.dataset.blockKey, det.open);
      det._v2InitOpen = det.open;
      if (det.open && det.classList.contains('v2-steps') && det.classList.contains('is-live') && liveReadSet) {
        for (const th of det.querySelectorAll('details.v2-step-think[data-block-key]')) {
          if (th.dataset.blockKey) liveReadSet.add(th.dataset.blockKey);
        }
      }
    }
  }
}

function captureViewportAnchor(scrollHost) {
  if (!scrollHost) return null;
  if (scrollHost.scrollHeight - scrollHost.scrollTop - scrollHost.clientHeight <= 24) return null;
  const hostRect = scrollHost.getBoundingClientRect();
  const candidates = scrollHost.querySelectorAll('.timeline-row, [data-seg-key], .v2-tool-row, .v2-tool-line, .v2-step-think, .v2-srib-row, .v2-srib-dock');
  let anchor = null;
  for (const el of candidates) {
    const r = el.getBoundingClientRect();
    if (r.height <= 0) continue;
    if (r.top >= hostRect.top - 2 && r.top <= hostRect.bottom) { anchor = el; break; }
    if (r.top < hostRect.top && r.bottom > hostRect.top + 12) anchor = el;
  }
  if (!anchor) return null;
  const sribHost = anchor.closest && anchor.closest('.v2-srib-host[data-srib-key]');
  return {
    scrollHost,
    anchor,
    sribKey: sribHost ? sribHost.dataset.sribKey : null,
    sribRow: anchor.dataset && anchor.dataset.sribRow ? anchor.dataset.sribRow : null,
    beforeTop: anchor.getBoundingClientRect().top,
  };
}

function restoreViewportAnchor(saved) {
  if (!saved || !saved.scrollHost.isConnected) return;
  let el = saved.anchor;
  if (!el.isConnected && saved.sribKey && saved.sribRow) {
    const host = saved.scrollHost.querySelector(`.v2-srib-host[data-srib-key="${CSS.escape(saved.sribKey)}"]`);
    el = host && host.querySelector(`.v2-srib-row[data-srib-row="${CSS.escape(saved.sribRow)}"]`);
  }
  if (!el || !el.isConnected) return;
  const delta = el.getBoundingClientRect().top - saved.beforeTop;
  if (Math.abs(delta) > 0.5) saved.scrollHost.scrollTop += delta;
}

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

function diffTextPair(oldStr, newStr, maxLines = 180) {
  const { added, removed } = diffStatsPair(oldStr, newStr);
  const diff = buildContextDiffText(oldStr, newStr, 3, maxLines);
  return { add: added, del: removed, diff };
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
  const recordChange = (rawPath, { isWrite, isAppend, add, del, diff, hasCounts }) => {
    if (!rawPath) return;
    const abs = resolveToolPath(rawPath, cwd) || rawPath;
    const rel = shortenDisplayPath(rawPath, cwd) || rawPath;
    const slash = rel.lastIndexOf('/');
    const base = slash >= 0 ? rel.slice(slash + 1) : rel;
    const dir = slash >= 0 ? rel.slice(0, slash + 1) : '';

    const prev = byPath.get(abs);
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
      byPath.set(abs, {
        path: rawPath,
        abs,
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
    const nm = cleanToolName(b.name).toLowerCase();
    const a = (b.args && typeof b.args === 'object') ? b.args : {};

    // Codex `apply_patch` passes multi-file changes under `args.changes`.
    if (isPatchToolName(nm) && Array.isArray(a.changes) && a.changes.length) {
      for (const ch of a.changes) {
        const rawP = ch && (ch.path || ch.file_path || ch.file || ch.new_path || ch.old_path);
        if (typeof rawP !== 'string' || !rawP.trim()) continue;
        const chDiff = (typeof ch.diff === 'string' && ch.diff)
          || (typeof ch.patch === 'string' && ch.patch)
          || (a.changes.length === 1 && typeof b.diff === 'string' ? b.diff : '');
        const chCounts = chDiff ? countDiffLines(chDiff) : { add: 0, del: 0 };
        const chKindStr = typeof ch.kind === 'string' ? ch.kind : (ch.kind && ch.kind.type) || '';
        const isAdd = chKindStr === 'add' || chKindStr === 'create';
        recordChange(rawP.trim(), {
          isWrite: isAdd,
          isAppend: false,
          add: chCounts.add,
          del: chCounts.del,
          diff: chDiff,
          hasCounts: Boolean(chDiff),
        });
      }
      continue;
    }

    const rawPath = extractPrimaryToolPath(b);
    if (!rawPath) continue;
    const isWrite = isWriteToolName(nm);
    const isAppend = Boolean(a.Append ?? a.append);
    let add = 0;
    let del = 0;
    let diff = b.diff || '';
    let hasCounts = false;

    const stats = b.diffStats && typeof b.diffStats === 'object' ? b.diffStats : null;
    if (stats && (typeof stats.add === 'number' || typeof stats.added === 'number') && (typeof stats.del === 'number' || typeof stats.removed === 'number')) {
      add = Number(stats.add ?? stats.added ?? 0);
      del = Number(stats.del ?? stats.removed ?? 0);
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
          const d = diffTextPair(oS, nS, 90);
          add += d.add;
          del += d.del;
          if (d.diff) parts.push(d.diff);
          hasCounts = true;
        }
        diff = parts.join('\n@@ edit @@\n');
      } else {
        const oldStr = a.old_string ?? a.oldText ?? a.Target ?? a.TargetContent ?? null;
        const newStr = a.new_string ?? a.newText ?? a.Replacement ?? a.ReplacementContent ?? a.content ?? a.Content ?? a.CodeContent ?? null;
        if (typeof oldStr === 'string' && typeof newStr === 'string') {
          const d = diffTextPair(oldStr, newStr, 180);
          add = d.add;
          del = d.del;
          diff = d.diff;
          hasCounts = true;
        } else if (isWrite && (typeof newStr === 'string' || a.EmptyFile === true)) {
          const lines = typeof newStr === 'string' ? splitFileLines(newStr) : [];
          add = lines.length;
          diff = lines.slice(0, 160).map(l => '+' + l).join('\n');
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

function renderStepChangesStripHtml(node, groupIdx, items, cwd, openDetailsSet, { convKey = '', isFinalGroup = false } = {}) {
  const files = computeStepFileChanges(items, cwd);

  // Embedded mode: delegate to Classic's full StepChanges engine (checkpoint-backed,
  // live +/− counts, inline full/diff/side-by-side/table cards, Beside open, & Review).
  if (typeof window !== 'undefined' && window.StepChanges && convKey) {
    const groupCalls = [];
    for (const it of items) {
      if (!it || !it.block || it.block.kind !== 'tool') continue;
      groupCalls.push(it.block.callId || `${node.id}:tool:${it.idx}`);
    }
    if (!groupCalls.length) return '';
    if (isFinalGroup && node.status !== 'running' && node.agentId !== 'pi') {
      groupCalls.push('turn:' + node.id);
    }
    const knownAbs = files.map(f => f.abs).filter(p => p && p.startsWith('/'));
    return window.StepChanges.stripHtml(convKey, groupCalls, knownAbs);
  }

  // Standalone mode: rich Myers context diff + clickable Open file action.
  if (!files.length) return '';
  const rowsHtml = files.map((f, idx) => {
    const key = `${node.id}:sc:${groupIdx}:${idx}`;
    const isOpen = openDetailsSet && openDetailsSet.get(key) === true;
    const letter = f.kind === 'added' ? 'A' : 'M';
    let counts = '';
    if (f.hasCounts) {
      counts = f.kind === 'added' && f.del === 0
        ? `<span class="sc-n"><span class="sc-add">+${f.add}</span></span>`
        : `<span class="sc-n"><span class="sc-add">+${f.add}</span><span class="sc-del">−${f.del}</span></span>`;
    }
    const stepsTag = f.steps > 1 ? `<span class="sc-tag sc-quiet">${f.steps} steps</span>` : '';
    const openTarget = f.abs || f.path;
    const cardHead = `<div class="v2-sc-card-head"><span class="v2-sc-card-path" title="${esc(openTarget)}">${esc(f.rel)}</span><button type="button" class="v2-sc-open-btn" data-transcript-path="${esc(openTarget)}" title="Open file in workspace">Open file</button></div>`;
    const diffBody = f.diff
      ? `<div class="v2-sc-card">${cardHead}<div class="v2-sc-diff">${renderRichDiffHtml(f.diff, 260)}</div></div>`
      : `<div class="v2-sc-card">${cardHead}<div class="v2-sc-empty">File updated on disk.</div></div>`;
    return `
      <details class="v2-sc-item" data-block-key="${esc(key)}" ${isOpen ? 'open' : ''}>
        <summary class="v2-sc-row" title="${esc(openTarget)}">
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

const THINK_EXPAND_THRESHOLD = 1200;

function fmtThinkChars(n) {
  const num = Number(n || 0);
  if (num >= 1000) return (num / 1000).toFixed(num >= 10000 ? 0 : 1).replace(/\.0$/, '') + 'k chars';
  return `${Math.max(0, Math.round(num))} chars`;
}

function nodeHasVisibleThinking(node) {
  if (!node || !Array.isArray(node.blocks)) return false;
  return node.blocks.some(b => b && b.kind === 'thinking' && typeof b.text === 'string' && b.text.trim().length > 0);
}

function thinkPreviewSnippet(rawText) {
  const s = String(rawText || '')
    .replace(/^[ \t]*(?:`{3,}|~{3,})\S*[ \t]*$/gm, ' ')
    .replace(/^[ \t]*#{1,6}\s+/gm, '')
    .replace(/\*\*|__|~~|`+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return '';
  return s.length > 76 ? s.slice(0, 75) + '…' : s;
}

function renderThinkingBlockHtml(key, rawText, { labelPrefix = '◌ thinking', isLive = false, isSoleStep = false, groupOpen = false, openDetailsSet = null, liveReadSet = null } = {}) {
  const text = String(rawText || '');
  const foldKey = `think-fold:${key}`;
  const expandKey = `think-expand:${key}`;
  if (isLive && groupOpen && liveReadSet) liveReadSet.add(foldKey);
  const hasFoldPref = openDetailsSet && openDetailsSet.has(foldKey);
  const isThinkOpen = hasFoldPref
    ? openDetailsSet.get(foldKey)
    : (isLive || isSoleStep || Boolean(liveReadSet && liveReadSet.has(foldKey)));
  const isLong = text.length > THINK_EXPAND_THRESHOLD;
  const isExpanded = isLong && Boolean(openDetailsSet && openDetailsSet.get(expandKey));
  const toggleBtn = isLong
    ? `<button type="button" class="v2-think-expand-btn" data-toggle-think-expand="${esc(expandKey)}" data-think-fold-key="${esc(foldKey)}" title="${isExpanded ? 'Show compact scrollable thinking box' : 'Expand full thinking text'}">${isExpanded ? 'compact' : 'full'}</button>`
    : '';
  const lbl = `${labelPrefix}${isLive ? '…' : ''} · ${fmtThinkChars(text.length)}`;
  const snippet = !isLive ? thinkPreviewSnippet(text) : '';
  return `<details class="v2-step-think" data-block-key="${esc(foldKey)}" ${isThinkOpen ? 'open' : ''}><summary class="v2-step-think-sum${isLive ? ' is-live' : ''}"><span class="v2-step-think-lbl">${esc(lbl)}</span>${snippet ? `<span class="v2-step-think-snip">${esc(snippet)}</span>` : ''}${toggleBtn}</summary><div class="thinking-body md md-think${isExpanded ? ' is-expanded' : ''}" data-scroll-key="${esc(key)}"${isLive ? ' data-scroll-pin="1"' : ''}>${renderMarkdownBuiltin(text)}</div></details>`;
}

function renderSubagentsHtml(nodeId, subagents, openDetailsSet) {
  if (!Array.isArray(subagents) || !subagents.length) return '';
  return `<div class="v2-subagents-list">` + subagents.map((s, sIdx) => {
    const subKey = `${nodeId}:sub:${s.id || sIdx}`;
    const isRunning = s.status === 'running';
    const isErr = s.status === 'failed';
    const hasPref = openDetailsSet && openDetailsSet.has(subKey);
    const isOpen = hasPref ? openDetailsSet.get(subKey) : false;
    const stText = isRunning ? 'running…' : (isErr ? '✗ failed' : '✓ done');
    const stCls = isErr ? 'tool-state err' : (isRunning ? 'tool-state' : 'tool-state ok');
    const roleTag = s.role && s.title && !s.title.toLowerCase().includes(s.role.toLowerCase())
      ? `<span class="v2-subagent-role">${esc(s.role)}</span>`
      : '';
    const stepsHtml = Array.isArray(s.steps) && s.steps.length
      ? `<div class="v2-subagent-steps">${s.steps.map(st => `<div class="v2-subagent-step">⚙ ${esc(st)}</div>`).join('')}</div>`
      : '';
    const thinkHtml = s.thinking
      ? renderThinkingBlockHtml(`subthink:${nodeId}:${s.id || sIdx}`, s.thinking, { labelPrefix: '◌ helper thinking', isLive: isRunning, openDetailsSet })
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
      ? renderThinkingBlockHtml(`subpopthink:${node.id}:${s.id || idx}`, s.thinking, { labelPrefix: '◌ helper thinking', isLive: isRunning, openDetailsSet })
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

function renderToolBodySectionsHtml(node, b, idx, toolKey, openDetailsSet, { cwd = '', hasSubs = false } = {}) {
  const nm = cleanToolName(b.name);
  const args = (b.args && typeof b.args === 'object') ? b.args : {};
  const isShell = isShellToolName(nm);
  const isPreparing = !b.done && (b.phase === 'args' || b.phase === 'ready');
  const isBackground = !b.done && b.phase === 'background';
  const parsed = (typeof b.rawArgs === 'string' && b.rawArgs) ? parseBlockStreamingArgs(b) : null;
  const shellCmd = isShell ? extractShellCommand(b) : '';
  const cleanOut = b.output ? cleanToolOutput(b.output) : '';
  const sections = [];

  if (isShell && shellCmd) {
    const callId = b.callId || `${node.id}:tool:${idx}`;
    const cmdCwd = (args.Cwd || args.cwd || (parsed && (parsed.fields.Cwd || parsed.fields.cwd)))
      ? String(args.Cwd || args.cwd || parsed.fields.Cwd || parsed.fields.cwd)
      : '';
    const shortCwd = cmdCwd ? shortenDisplayPath(cmdCwd, cwd) : '';
    const exEntry = toolExplainCache.get(explainCacheKey(node.conversationId, node.id, callId));
    const exLabel = exEntry && exEntry.state === 'loading'
      ? 'explaining…'
      : (exEntry && exEntry.state === 'done' && exEntry.open ? 'hide' : 'explain');
    const exHtml = renderToolExplainHtml(exEntry);
    const outHtml = cleanOut
      ? (b.done ? linkifyPathsInText(cleanOut, cwd) : esc(cleanOut))
      : '';
    const outSection = cleanOut
      ? `<div class="v2-cmd-out-hdr"><span>Output</span>${!b.done ? '<span class="v2-cmd-live-dot">● live</span>' : ''}</div><pre class="tool-output v2-cmd-out" data-scroll-key="${esc(toolKey + ':out')}"${!b.done ? ' data-scroll-pin="1"' : ''}>${outHtml}</pre>`
      : (!b.done && !isPreparing ? '<div class="v2-cmd-waiting">running… waiting for output</div>' : '');
    sections.push(`
      <div class="v2-cmd-card">
        <div class="v2-cmd-hdr">
          <span class="v2-cmd-lbl">$ command${shortCwd ? ` <span class="v2-cmd-cwd">${esc(shortCwd)}</span>` : ''}${isPreparing ? ` <span class="v2-cmd-live-dot">· ${b.phase === 'ready' ? 'ready to run' : 'being written…'}</span>` : isBackground ? ' <span class="v2-cmd-live-dot">· in background</span>' : ''}</span>
          <span class="v2-cmd-acts">
            <button type="button" class="v2-cmd-btn" data-explain-tool="${esc(callId)}" data-explain-node="${esc(node.id)}" data-explain-cmd="${esc(shellCmd)}" title="Explain what this command does in plain words">${esc(exLabel)}</button>
            <button type="button" class="v2-cmd-btn" data-copy-cmd="${esc(shellCmd)}" title="Copy full command">copy</button>
          </span>
        </div>
        <pre class="v2-cmd-code" data-scroll-key="${esc(toolKey + ':cmd')}"${isPreparing ? ' data-scroll-pin="1"' : ''}>${esc(shellCmd)}</pre>
        ${exHtml}
        ${outSection}
      </div>`);
    return sections.join('');
  }

  // Multi-file patch (`apply_patch`)
  if (isPatchToolName(nm) && Array.isArray(args.changes) && args.changes.length) {
    const parts = args.changes.slice(0, 12).map(ch => {
      const rawP = ch && (ch.path || ch.file_path || ch.file || ch.new_path || ch.old_path) || '';
      const absP = resolveToolPath(rawP, cwd) || rawP;
      const relP = shortenDisplayPath(rawP, cwd) || rawP || 'file';
      const diff = (typeof ch.diff === 'string' && ch.diff)
        || (typeof ch.patch === 'string' && ch.patch)
        || (args.changes.length === 1 && typeof b.diff === 'string' ? b.diff : '');
      const diffHtml = diff
        ? renderRichDiffHtml(diff, 220)
        : (typeof ch.oldText === 'string' && typeof ch.newText === 'string')
          ? renderRichDiffHtml(buildContextDiffText(ch.oldText, ch.newText, 3, 220), 220)
          : '';
      return `<div class="v2-patch-file"><div class="v2-patch-file-hdr"><button type="button" class="transcript-path v2-tool-path" data-transcript-path="${esc(absP)}" title="${esc(absP)}">${esc(relP)}</button></div>${diffHtml || '<div class="v2-patch-note">Patched</div>'}</div>`;
    }).join('');
    sections.push(`<div class="v2-tool-diff" data-scroll-key="${esc(toolKey + ':diff')}">${parts}</div>`);
  } else {
    const diffText = synthesizeEditDiff(b);
    if (diffText) {
      sections.push(`<div class="v2-tool-diff" data-scroll-key="${esc(toolKey + ':diff')}">${renderRichDiffHtml(diffText, 240)}</div>`);
    } else if (isPreparing && parsed && parsed.edits.length > 0) {
      const multi = parsed.edits.length > 1;
      const chunksHtml = parsed.edits.map((ed, ci) => {
        const prefix = multi ? `Edit ${ci + 1} · ` : '';
        const parts = [];
        if (ed.hasOld || ed.activeField === 'old') {
          const liveOld = ed.activeField === 'old';
          parts.push(`<div class="v2-tool-sec-lbl"><span>${esc(prefix)}− Before</span>${liveOld ? '<span class="v2-cmd-live-dot">● streaming</span>' : ''}</div><pre class="tool-output v2-stream-pre is-old" data-scroll-key="${esc(toolKey + ':old:' + ci)}"${liveOld ? ' data-scroll-pin="1"' : ''}>${esc(ed.old)}</pre>`);
        }
        if (ed.hasNew || ed.activeField === 'new') {
          const liveNew = ed.activeField === 'new';
          parts.push(`<div class="v2-tool-sec-lbl"><span>${esc(prefix)}+ After</span>${liveNew ? '<span class="v2-cmd-live-dot">● streaming</span>' : ''}</div><pre class="tool-output v2-stream-pre is-new" data-scroll-key="${esc(toolKey + ':new:' + ci)}"${liveNew ? ' data-scroll-pin="1"' : ''}>${esc(ed.new)}</pre>`);
        }
        return `<div class="v2-stream-chunk" data-chunk-idx="${ci}">${parts.join('')}</div>`;
      }).join('');
      sections.push(`<div class="v2-tool-stream">${chunksHtml}</div>`);
    } else if (isWriteToolName(nm)) {
      const writeContent = extractWriteContent(b);
      if (typeof writeContent === 'string' && writeContent.length > 0) {
        const lines = splitFileLines(writeContent);
        let clipped;
        if (!b.done) {
          const maxLive = 240;
          clipped = lines.length > maxLive
            ? `… (${lines.length - maxLive} earlier lines) …\n` + lines.slice(-maxLive).join('\n')
            : lines.join('\n');
        } else {
          const maxDone = 180;
          clipped = lines.slice(0, maxDone).join('\n') + (lines.length > maxDone ? `\n… (${lines.length - maxDone} more lines)` : '');
        }
        sections.push(`<div class="v2-tool-write"><div class="v2-tool-sec-lbl"><span>Content · ${lines.length} ${lines.length === 1 ? 'line' : 'lines'}</span>${isPreparing ? '<span class="v2-cmd-live-dot">● streaming</span>' : ''}</div><pre class="tool-output v2-tool-write-code" data-scroll-key="${esc(toolKey + ':write')}"${isPreparing ? ' data-scroll-pin="1"' : ''}>${esc(clipped)}</pre></div>`);
      }
    } else {
      // Non-shell, non-edit tool (read, grep, find, glob, ls, web_search, MCP, etc.):
      // show full structured arguments with clickable file paths!
      const argsDisplay = formatToolArgsDisplay(b, 4000);
      if (argsDisplay) {
        if (isPreparing) {
          sections.push(`<div class="v2-tool-args"><div class="v2-tool-sec-lbl"><span>Arguments</span><span class="v2-cmd-live-dot">● streaming</span></div><pre class="v2-tool-args-pre" data-scroll-key="${esc(toolKey + ':args')}" data-scroll-pin="1">${esc(argsDisplay)}</pre></div>`);
        } else {
          sections.push(`<div class="v2-tool-args"><div class="v2-tool-sec-lbl">Arguments</div><pre class="v2-tool-args-pre" data-scroll-key="${esc(toolKey + ':args')}">${linkifyPathsInText(argsDisplay, cwd)}</pre></div>`);
        }
      }
    }
  }

  // Output / error (NEVER suppressed when an edit/write/patch also emitted output or failed!)
  const showOut = cleanOut && (!hasSubs || !b.subagents[0] || !b.subagents[0].summary);
  if (showOut) {
    const nLines = countOutputLines(cleanOut);
    const resKey = `${toolKey}:res`;
    const hasResPref = openDetailsSet && openDetailsSet.has(resKey);
    const resOpen = hasResPref ? openDetailsSet.get(resKey) : (!b.done || Boolean(b.isError) || nLines <= 8);
    const outInner = b.done ? linkifyPathsInText(cleanOut, cwd) : esc(cleanOut);
    sections.push(`
      <details class="v2-resfold${b.isError ? ' is-err' : ''}" data-block-key="${esc(resKey)}" ${resOpen ? 'open' : ''}>
        <summary class="v2-resfold-sum">↳ ${b.isError ? 'error' : 'result'} · ${nLines} ${nLines === 1 ? 'line' : 'lines'}</summary>
        <pre class="tool-output" data-scroll-key="${esc(toolKey + ':out')}"${!b.done ? ' data-scroll-pin="1"' : ''}>${outInner}</pre>
      </details>
    `);
  }
  return sections.join('');
}

function buildStepItemDescriptors(node, items, groupOpen, openDetailsSet, { cwd = '', convKey = '', liveReadSet = null } = {}) {
  const totalBlocks = Array.isArray(node.blocks) ? node.blocks.length : 0;
  const isEmbeddedSC = typeof window !== 'undefined' && window.StepChanges && Boolean(convKey);

  return items.map(({ block: b, idx }) => {
    if (b.kind === 'thinking') {
      const isLiveThink = node.status === 'running' && idx === totalBlocks - 1;
      const thinkKey = `think:${node.id}:${idx}`;
      const foldKey = `think-fold:${thinkKey}`;
      const expandKey = `think-expand:${thinkKey}`;
      const text = String(b.text || '');
      if (isLiveThink && groupOpen && liveReadSet) liveReadSet.add(foldKey);
      const isLong = text.length > THINK_EXPAND_THRESHOLD;
      const isExpanded = isLong && Boolean(openDetailsSet && openDetailsSet.get(expandKey));
      const hasFoldPref = openDetailsSet && openDetailsSet.has(foldKey);
      const isThinkOpen = hasFoldPref
        ? openDetailsSet.get(foldKey)
        : (isLiveThink || items.length === 1 || Boolean(liveReadSet && liveReadSet.has(foldKey)));
      const lbl = `◌ thinking${isLiveThink ? '…' : ''} · ${fmtThinkChars(text.length)}`;
      const snippet = !isLiveThink ? thinkPreviewSnippet(text) : '';
      const sig = `th:${text.length}:${isLiveThink ? 1 : 0}:${isExpanded ? 1 : 0}:${items.length === 1 ? 1 : 0}`;
      const rawHtml = renderThinkingBlockHtml(thinkKey, text, {
        labelPrefix: '◌ thinking',
        isLive: isLiveThink,
        isSoleStep: items.length === 1,
        groupOpen,
        openDetailsSet,
        liveReadSet,
      });
      const html = rawHtml.replace('<details class="v2-step-think"', `<details class="v2-step-think" data-item-key="think:${idx}" data-item-sig="${esc(sig)}"`);
      return {
        key: `think:${idx}`,
        sig,
        kind: 'thinking',
        blockKey: foldKey,
        html,
        thinkInfo: { foldKey, expandKey, thinkKey, isLive: isLiveThink, isThinkOpen, isLong, isExpanded, lbl, snippet, text },
      };
    }

    const nm = cleanToolName(b.name);
    const callId = b.callId || `${node.id}:tool:${idx}`;
    const toolKey = `${node.id}:tool:${b.callId || idx}`;
    const paths = extractToolPaths(b, cwd);
    const primaryPath = paths[0] || null;
    const isFileWrite = isFileWriteToolName(nm);
    const isPatch = isPatchToolName(nm);
    const itemKey = `tool:${b.callId || idx}`;
    const hasSubs = Array.isArray(b.subagents) && b.subagents.length > 0;
    const isShell = isShellToolName(nm);
    const exEntry = isShell
      ? toolExplainCache.get(explainCacheKey(node.conversationId, node.id, callId))
      : null;
    const exSig = exEntry ? `${exEntry.state}:${exEntry.open ? 1 : 0}:${(exEntry.summary || '').length}` : '';
    const subSig = hasSubs
      ? b.subagents.map(s => `${s.id}:${s.status}:${s.stepCount || 0}:${(s.thinking || '').length}:${(s.text || '').length}:${(s.steps || []).length}`).join(',')
      : '';
    const userKeptToolOpen = openDetailsSet && openDetailsSet.get(toolKey) === true;

    // Classic parity: in embedded mode, a finished single-file edit/write renders as
    // a crisp clickable 1-line step (`✎ path +N −M ✓`) that opens the inline StepChanges card —
    // UNLESS the user explicitly unfolded this tool while it was running (don't morph under their cursor!).
    if (isEmbeddedSC && b.done && !b.isError && isFileWrite && !isPatch && primaryPath && primaryPath.abs.startsWith('/') && !userKeptToolOpen) {
      const slot = typeof window.StepChanges.countSlot === 'function'
        ? window.StepChanges.countSlot(convKey, callId, primaryPath.abs)
        : '';
      const sig = `line:${callId}:${primaryPath.abs}`;
      const html = `<div class="v2-tool-line" data-item-key="${esc(itemKey)}" data-item-sig="${esc(sig)}" data-tool-call="${esc(callId)}"><span class="v2-tool-glyph is-edit" aria-hidden="true">✎</span><button type="button" class="msg-file-inline" data-file-diff="${esc(primaryPath.abs)}" data-file-call="${esc(callId)}" data-sc-calls="${esc(callId)}" title="Read this step’s change">${esc(primaryPath.rel)}</button>${slot}<span class="tool-state ok">✓</span></div>`;
      return { key: itemKey, sig, kind: 'tool-line', html };
    }

    const anySubRunning = hasSubs && b.subagents.some(s => s.status === 'running');
    const hasToolPref = openDetailsSet && openDetailsSet.has(toolKey);
    const toolOpen = hasToolPref ? openDetailsSet.get(toolKey) : (!b.done || anySubRunning);
    const isPreparing = !b.done && (b.phase === 'args' || b.phase === 'ready');
    const parsedStream = (isPreparing && typeof b.rawArgs === 'string' && b.rawArgs) ? parseBlockStreamingArgs(b) : null;
    const prepProg = isPreparing ? formatStreamingProgress(parsedStream, (b.rawArgs || '').length) : '';
    const stateCls = b.isError ? 'tool-state err' : b.done ? 'tool-state ok' : 'tool-state';
    // `args`: the model is still writing this call; `ready`: the call is
    // complete and about to run (Antigravity shows it before running it);
    // `background`: command was moved to the background while the model continues.
    const stateText = b.done
      ? (b.isError ? '✗ error' : '✓')
      : b.phase === 'ready'
        ? (prepProg ? `ready to run · ${prepProg}` : 'ready to run')
        : isPreparing
          ? (prepProg ? `writing… · ${prepProg}` : 'writing…')
          : b.phase === 'background'
            ? 'in background'
            : 'running…';

    let pathChipsHtml = '';
    if (isPatch && paths.length > 1) {
      pathChipsHtml = paths.slice(0, 3).map(p =>
        `<button type="button" class="transcript-path v2-tool-path" data-transcript-path="${esc(p.abs)}" title="${esc(p.abs)}">${esc(p.rel)}</button>`
      ).join('') + (paths.length > 3 ? `<span class="tool-summary">+${paths.length - 3}</span>` : '');
    } else if (primaryPath) {
      pathChipsHtml = `<button type="button" class="transcript-path v2-tool-path" data-transcript-path="${esc(primaryPath.abs)}" title="${esc(primaryPath.abs)}">${esc(primaryPath.rel)}</button>`;
    }

    const rawArgSummary = summarizeToolArgs(b, cwd);
    const summaryRest = (primaryPath && (rawArgSummary === primaryPath.raw || rawArgSummary === primaryPath.rel || rawArgSummary === primaryPath.abs))
      ? ''
      : rawArgSummary;
    const resHint = (b.done && b.output && !hasSubs && !isFileWrite)
      ? firstResultLine(b.output, 72)
      : '';
    const chipsHtml = (isEmbeddedSC && !isFileWrite && typeof window.StepChanges.chipsHtml === 'function')
      ? window.StepChanges.chipsHtml(convKey, callId)
      : '';
    const glyph = hasSubs ? '⇄' : isFileWrite ? '✎' : isShell ? '$' : '⚙';
    const subagentsHtml = renderSubagentsHtml(node.id, b.subagents, openDetailsSet);
    const bodyHtml = renderToolBodySectionsHtml(node, b, idx, toolKey, openDetailsSet, { cwd, hasSubs });
    const changesSig = Array.isArray(b.args && b.args.changes)
      ? b.args.changes.map(c => `${c && c.path || ''}:${((c && (c.diff || c.patch)) || '').length}`).join(',')
      : '';
    const sig = `tool:${callId}:${nm}:${b.phase || ''}:${b.done ? 1 : 0}:${b.isError ? 1 : 0}:${(b.output || '').length}:${(b.rawArgs || '').length}:${(b.diff || '').length}:${(b.summary || '').length}:${changesSig}:${exSig}:${subSig}`;
    const html = `<details class="v2-tool-row${hasSubs ? ' has-subagents' : ''}${isShell ? ' is-shell' : ''}${isFileWrite ? ' is-edit' : ''}${b.isError ? ' is-err' : ''}" data-item-key="${esc(itemKey)}" data-item-sig="${esc(sig)}" data-block-key="${esc(toolKey)}" data-tool-call="${esc(callId)}" ${toolOpen ? 'open' : ''}><summary><span class="v2-tool-glyph" aria-hidden="true">${glyph}</span><span class="tool-name">${esc(nm)}</span>${pathChipsHtml}${summaryRest ? `<span class="tool-summary" title="${esc(summaryRest)}">${esc(summaryRest)}</span>` : ''}${resHint ? `<span class="v2-tool-res-hint" title="${esc(resHint)}">→ ${esc(resHint)}</span>` : ''}${chipsHtml}<span class="${stateCls}">${stateText}</span></summary>${subagentsHtml}${bodyHtml}</details>`;
    return { key: itemKey, sig, kind: 'tool-row', blockKey: toolKey, toolOpen, html };
  });
}

function buildBlockSegments(node, openDetailsSet, {
  cwd = '',
  dgConvKey = '',
  convKey = '',
  inlineWait = false,
  liveReadSet = null,
  stepDisplayMode = 'classic',
  stepNarration = null,
  canNarrate = false,
  onRequestNarration = null,
  ribbonCtxCollector = null,
} = {}) {
  const blocks = Array.isArray(node.blocks) && node.blocks.length
    ? node.blocks
    : (node.text ? [{ kind: 'text', text: node.text }] : []);

  const waitInfo = waitingFirstWordInfo(node);
  if (!blocks.length && node.status === 'running') {
    if (!inlineWait) return [];
    const secLabel = waitInfo && waitInfo.elapsedSec >= 3 ? ` (${waitInfo.elapsedSec}s)` : '';
    const sig = `wait:${secLabel}:${waitInfo && waitInfo.stuck ? 1 : 0}`;
    return [{
      key: 'wait',
      kind: 'wait',
      sig,
      html: `<div class="md md-body waiting-first-word" data-seg-key="wait" data-seg-sig="${esc(sig)}"><span class="v2-wait-text">waiting for first word…${secLabel}</span>${waitInfo && waitInfo.stuck ? `<button type="button" class="turn-action-btn ask-again-btn" data-ask-again="${esc(node.id)}">ask again</button>` : ''}</div>`,
    }];
  }

  const rawSegs = [];
  let stepRun = [];
  const flushRun = () => {
    if (!stepRun.length) return;
    rawSegs.push({ kind: 'steps', items: stepRun });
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
      flushRun();
      rawSegs.push({ kind: 'compaction', block: b, idx });
    } else if (b.kind === 'steer' && (b.text || '').trim()) {
      flushRun();
      rawSegs.push({ kind: 'steer', block: b, idx });
    } else if (b.kind === 'text' && (b.text || '').trim()) {
      flushRun();
      rawSegs.push({ kind: 'text', block: b, idx });
    }
  }
  flushRun();

  let lastStepsSegIdx = -1;
  let toolGroupCount = 0;
  const allTurnCalls = [];
  for (let s = 0; s < rawSegs.length; s++) {
    if (rawSegs[s].kind !== 'steps') continue;
    lastStepsSegIdx = s;
    const toolsInSeg = rawSegs[s].items.filter(it => it.block.kind === 'tool');
    if (toolsInSeg.length) {
      toolGroupCount++;
      for (const it of toolsInSeg) {
        if (it.block.done || node.status !== 'running') {
          allTurnCalls.push(it.block.callId || `${node.id}:tool:${it.idx}`);
        }
      }
    }
  }

  const isEmbeddedSC = typeof window !== 'undefined' && window.StepChanges && Boolean(convKey);
  const useRibbon = stepDisplayMode === 'ribbon';
  const turnSteps = useRibbon ? buildClientTurnSteps(node, cwd) : null;
  let primaryRibbonGroupIdx = -1;
  if (useRibbon) {
    let gScan = 0;
    for (let s = 0; s < rawSegs.length; s++) {
      if (rawSegs[s].kind !== 'steps') continue;
      if (rawSegs[s].items.some(it => it.block.kind === 'tool')) primaryRibbonGroupIdx = gScan;
      gScan++;
    }
  }
  const narSig = stepNarration
    ? `${stepNarration.status || ''}:${stepNarration.pass || ''}:${stepNarration.stepCount || 0}:${stepNarration.updatedAt || ''}:${stepNarration.error ? 1 : 0}`
    : 'none';
  const out = [];
  let stepGroupIdx = 0;
  for (let s = 0; s < rawSegs.length; s++) {
    const seg = rawSegs[s];
    if (seg.kind === 'steps') {
      const gIdx = stepGroupIdx++;
      const isFinalGroup = s === lastStepsSegIdx;
      const groupKey = `${node.id}:steps:${gIdx}`;
      const sliceSteps = useRibbon && turnSteps
        ? seg.items
            .filter(it => it && it.block && it.block.kind === 'tool')
            .map(it => turnSteps.byBlockIdx.get(it.idx))
            .filter(Boolean)
        : [];
      if (useRibbon && sliceSteps.length > 0) {
        let trailingThinking = '';
        let lastToolPos = -1;
        for (let ti = seg.items.length - 1; ti >= 0; ti--) {
          if (seg.items[ti] && seg.items[ti].block && seg.items[ti].block.kind === 'tool') {
            lastToolPos = ti;
            break;
          }
        }
        if (lastToolPos >= 0 && lastToolPos < seg.items.length - 1) {
          trailingThinking = seg.items
            .slice(lastToolPos + 1)
            .filter(it => it && it.block && it.block.kind === 'thinking' && it.block.text)
            .map(it => String(it.block.text).trim())
            .filter(Boolean)
            .join('\n\n');
        }
        const stepsDataSig = sliceSteps.map(st => {
          const subLen = Array.isArray(st.subagents) ? st.subagents.map(x => `${x.id}:${x.status}:${(x.steps || []).length}:${(x.text || '').length}`).join(';') : '';
          return `${st.id}:${st.callId}:${st.phase || ''}:${st.done ? 1 : 0}:${st.isError ? 1 : 0}:${st.rawArgs.length}:${st.output.length}:${st.diffLines.length}:${st.thinkingBefore.length}:${subLen}`;
        }).join(',');
        const ribbonSig = `srib|${node.status || ''}|${canNarrate ? 1 : 0}|${narSig}|${trailingThinking.length}|${stepsDataSig}`;
        const canServeImages = Boolean(convKey) && (
          isEmbeddedSC
          || (typeof document !== 'undefined' && Boolean(document.querySelector('.v2-chat-root.v2-embedded')))
        );
        const ribbonCtx = {
          widgetKey: groupKey,
          node,
          sliceSteps,
          allSteps: turnSteps.allSteps,
          trailingThinking,
          narration: stepNarration,
          cwd,
          convKey,
          canServeImages,
          isPrimaryGroup: gIdx === primaryRibbonGroupIdx,
          canNarrate,
          onRequestNarration,
        };
        if (ribbonCtxCollector) ribbonCtxCollector.set(groupKey, ribbonCtx);
        out.push({
          key: `steps:${gIdx}`,
          kind: 'step-ribbon',
          sig: ribbonSig,
          groupKey,
          ribbonCtx,
          html: `<div class="v2-srib-host" data-seg-key="steps:${gIdx}" data-seg-sig="${esc(ribbonSig)}" data-srib-key="${esc(groupKey)}"></div>`,
        });
      } else {
        const summary = summarizeStepGroup(seg.items, node.status);
        const hasPref = openDetailsSet && openDetailsSet.has(groupKey);
        const isOpen = hasPref ? openDetailsSet.get(groupKey) : false;
        const itemDescriptors = buildStepItemDescriptors(node, seg.items, isOpen, openDetailsSet, { cwd, convKey, liveReadSet });
        const stepsSig = `${summary.countLabel}|${summary.detail}|${summary.anyErr ? 1 : 0}|${summary.anyRunning ? 1 : 0}|` + itemDescriptors.map(d => d.sig).join(';');
        const stepsHtml = `<details class="toolgroup v2-steps${summary.anyErr ? ' has-err' : ''}${summary.anyRunning ? ' is-live' : ''}" data-seg-key="steps:${gIdx}" data-seg-sig="${esc(stepsSig)}" data-block-key="${esc(groupKey)}" ${isOpen ? 'open' : ''}><summary><span class="tg-label"><span class="tg-count">${esc(summary.countLabel)}</span>${summary.detail ? `<span class="tg-detail" title="${esc(summary.detail)}">${esc(summary.detail)}</span>` : ''}</span></summary><div class="v2-steps-body">${itemDescriptors.map(d => d.html).join('')}</div></details>`;
        out.push({
          key: `steps:${gIdx}`,
          kind: 'steps',
          sig: stepsSig,
          groupKey,
          summary,
          isOpen,
          itemDescriptors,
          html: stepsHtml,
        });
      }

      // StepChanges strip right after this step group (only finished tools while running so we
      // never cache an empty checkpoint before a tool finishes writing to disk).
      const doneItems = seg.items.filter(it => it && it.block && (it.block.done || node.status !== 'running'));
      const files = computeStepFileChanges(doneItems, cwd);
      if (isEmbeddedSC) {
        const groupCalls = [];
        for (const it of doneItems) {
          if (it.block.kind !== 'tool') continue;
          groupCalls.push(it.block.callId || `${node.id}:tool:${it.idx}`);
        }
        if (groupCalls.length) {
          if (isFinalGroup && node.status !== 'running' && node.agentId !== 'pi') {
            groupCalls.push('turn:' + node.id);
          }
          const knownAbs = files.map(f => f.abs).filter(p => p && p.startsWith('/'));
          const scSig = `${convKey}|${groupCalls.join(',')}|${knownAbs.join(',')}`;
          const rawStrip = window.StepChanges.stripHtml(convKey, groupCalls, knownAbs);
          const stripHtml = rawStrip.replace('<section class="sc-strip"', `<section class="sc-strip" data-seg-key="sc:${gIdx}" data-seg-sig="${esc(scSig)}"`);
          out.push({
            key: `sc:${gIdx}`,
            kind: 'sc',
            embedded: true,
            convKey,
            calls: groupCalls,
            knownAbs,
            sig: scSig,
            html: stripHtml,
          });
        }
      } else if (files.length) {
        const scHtml = renderStepChangesStripHtml(node, gIdx, doneItems, cwd, openDetailsSet, { convKey: '', isFinalGroup });
        if (scHtml) {
          const scSig = `sa:${files.map(f => `${f.abs}:${f.add}:${f.del}:${f.steps}`).join(',')}`;
          out.push({
            key: `sc:${gIdx}`,
            kind: 'sc',
            embedded: false,
            sig: scSig,
            html: scHtml.replace('<div class="v2-sc-strip">', `<div class="v2-sc-strip" data-seg-key="sc:${gIdx}" data-seg-sig="${esc(scSig)}">`),
          });
        }
      }

      const dgHtml = renderDelegationCardsHtml(node, seg.items, dgConvKey);
      if (dgHtml) {
        const dgSig = `dg:${dgHtml.length}`;
        out.push({
          key: `dg:${gIdx}`,
          kind: 'dg',
          sig: dgSig,
          html: dgHtml.replace('<div class="dg-cards">', `<div class="dg-cards" data-seg-key="dg:${gIdx}" data-seg-sig="${esc(dgSig)}">`),
        });
      }
      const subPopHtml = renderSubagentPopoutCardsHtml(node, seg.items, openDetailsSet);
      if (subPopHtml) {
        const spSig = `sp:${subPopHtml.length}`;
        out.push({
          key: `subpop:${gIdx}`,
          kind: 'subpop',
          sig: spSig,
          html: subPopHtml.replace('<div class="v2-sub-popouts">', `<div class="v2-sub-popouts" data-seg-key="subpop:${gIdx}" data-seg-sig="${esc(spSig)}">`),
        });
      }
    } else if (seg.kind === 'compaction') {
      const html = renderCompactionBlockHtml(node.id, seg.idx, seg.block, openDetailsSet);
      const sig = `cmp:${seg.idx}:${(seg.block.summary || '').length}`;
      out.push({
        key: `cmp:${seg.idx}`,
        kind: 'compaction',
        sig,
        html: html.replace('<details class="v2-compact-mark', `<details data-seg-key="cmp:${seg.idx}" data-seg-sig="${esc(sig)}" class="v2-compact-mark`),
      });
    } else if (seg.kind === 'steer') {
      const sig = `steer:${seg.idx}:${seg.block.text.length}`;
      out.push({
        key: `steer:${seg.idx}`,
        kind: 'steer',
        sig,
        html: `<div class="v2-steer-callout" data-seg-key="steer:${seg.idx}" data-seg-sig="${esc(sig)}"><span class="v2-steer-lbl">↳ steered</span><div class="v2-steer-text">${esc(seg.block.text)}</div></div>`,
      });
    } else if (seg.kind === 'text') {
      const sig = `txt:${seg.idx}:${seg.block.text.length}:${seg.block.text.slice(-24)}`;
      out.push({
        key: `text:${seg.idx}`,
        kind: 'text',
        sig,
        text: seg.block.text,
        html: `<div class="md md-body" data-seg-key="text:${seg.idx}" data-seg-sig="${esc(sig)}">${renderMarkdown(seg.block.text)}</div>`,
      });
    }
  }

  if (isEmbeddedSC && toolGroupCount > 1 && allTurnCalls.length) {
    const turnCalls = node.status !== 'running' && node.agentId !== 'pi'
      ? [...allTurnCalls, 'turn:' + node.id]
      : allTurnCalls;
    const revSig = `rev:${turnCalls.join(',')}`;
    out.push({
      key: 'turn-review',
      kind: 'turn-review',
      sig: revSig,
      html: `<button type="button" class="tg-review tg-review-turn" data-seg-key="turn-review" data-seg-sig="${esc(revSig)}" data-sc-turn data-step-review="${esc(JSON.stringify({ key: convKey, calls: turnCalls }))}" hidden>Review whole turn · ${allTurnCalls.length} steps<span class="sc-turn-files"></span></button>`,
    });
  }

  return out;
}

function renderBlocksHtml(node, openDetailsSet, opts = {}) {
  return buildBlockSegments(node, openDetailsSet, opts).map(s => s.html).join('');
}

function patchThinkingElementInPlace(detEl, info) {
  const sum = detEl.querySelector(':scope > summary.v2-step-think-sum');
  if (sum) {
    sum.classList.toggle('is-live', info.isLive);
    const lblEl = sum.querySelector('.v2-step-think-lbl');
    if (lblEl && lblEl.textContent !== info.lbl) lblEl.textContent = info.lbl;
    let snipEl = sum.querySelector('.v2-step-think-snip');
    if (info.snippet) {
      if (!snipEl) {
        snipEl = document.createElement('span');
        snipEl.className = 'v2-step-think-snip';
        const btn = sum.querySelector('.v2-think-expand-btn');
        sum.insertBefore(snipEl, btn || null);
      }
      if (snipEl.textContent !== info.snippet) snipEl.textContent = info.snippet;
    } else if (snipEl) {
      snipEl.remove();
    }
    let btnEl = sum.querySelector('.v2-think-expand-btn');
    if (info.isLong) {
      if (!btnEl) {
        btnEl = document.createElement('button');
        btnEl.type = 'button';
        btnEl.className = 'v2-think-expand-btn';
        btnEl.dataset.toggleThinkExpand = info.expandKey;
        btnEl.dataset.thinkFoldKey = info.foldKey;
        sum.appendChild(btnEl);
      }
      const nextLbl = info.isExpanded ? 'compact' : 'full';
      if (btnEl.textContent !== nextLbl) btnEl.textContent = nextLbl;
      btnEl.title = info.isExpanded ? 'Show compact scrollable thinking box' : 'Expand full thinking text';
    } else if (btnEl) {
      btnEl.remove();
    }
  }
  const bodyEl = detEl.querySelector(':scope > .thinking-body');
  if (bodyEl) {
    const scrollable = bodyEl.scrollHeight > bodyEl.clientHeight + 4;
    const atBottom = bodyEl.scrollHeight - bodyEl.scrollTop - bodyEl.clientHeight < 28;
    const prevTop = bodyEl.scrollTop;
    bodyEl.classList.toggle('is-expanded', info.isExpanded);
    if (info.isLive) bodyEl.dataset.scrollPin = '1';
    else delete bodyEl.dataset.scrollPin;
    if (bodyEl._v2ThinkLen !== info.text.length) {
      bodyEl._v2ThinkLen = info.text.length;
      bodyEl.innerHTML = renderMarkdownBuiltin(info.text);
    }
    if (scrollable || prevTop > 0) {
      if (atBottom && info.isLive) bodyEl.scrollTop = bodyEl.scrollHeight;
      else bodyEl.scrollTop = prevTop;
    }
  }
}

function patchPreTextInPlace(pre, nextText, isLivePin) {
  const scrollable = pre.scrollHeight > pre.clientHeight + 4;
  const atBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 28;
  const prevTop = pre.scrollTop;
  const cur = pre.textContent || '';
  if (cur !== nextText) {
    if (pre.childNodes.length === 1 && pre.firstChild.nodeType === 3 && cur.length > 0 && nextText.startsWith(cur)) {
      pre.firstChild.appendData(nextText.slice(cur.length));
    } else {
      pre.textContent = nextText;
    }
  }
  if (isLivePin) pre.dataset.scrollPin = '1';
  else delete pre.dataset.scrollPin;
  if (atBottom && isLivePin) {
    pre.scrollTop = pre.scrollHeight;
  } else if (scrollable || prevTop > 0) {
    pre.scrollTop = prevTop;
  }
}

function patchToolRowInPlace(el, item) {
  const rep = parseSingleElement(item.html);
  if (!rep || rep.tagName !== 'DETAILS') return false;
  el.className = rep.className;
  el.dataset.itemSig = item.sig;
  el.dataset.toolCall = rep.dataset.toolCall || '';
  setProgDetailsOpen(el, item.toolOpen);

  // Update <summary> only if its markup actually changed (preserves clicks/hover on path chips).
  const elSum = el.querySelector(':scope > summary');
  const repSum = rep.querySelector(':scope > summary');
  if (elSum && repSum && elSum.innerHTML !== repSum.innerHTML) {
    elSum.innerHTML = repSum.innerHTML;
  }

  // Fast path for live shell command cards: never tear down .v2-cmd-card, buttons, .v2-cmd-code, or .v2-cmd-out.
  const elCmd = el.querySelector(':scope > .v2-cmd-card');
  const repCmd = rep.querySelector(':scope > .v2-cmd-card');
  if (elCmd && repCmd && !el.querySelector(':scope > .v2-subagents') && !rep.querySelector(':scope > .v2-subagents')) {
    const elCode = elCmd.querySelector(':scope > .v2-cmd-code');
    const repCode = repCmd.querySelector(':scope > .v2-cmd-code');
    if (elCode && repCode) {
      patchPreTextInPlace(elCode, repCode.textContent || '', repCode.dataset.scrollPin === '1');
    }
    const elHdr = elCmd.querySelector(':scope > .v2-cmd-hdr');
    const repHdr = repCmd.querySelector(':scope > .v2-cmd-hdr');
    if (elHdr && repHdr && elHdr.innerHTML !== repHdr.innerHTML) elHdr.innerHTML = repHdr.innerHTML;

    const elEx = elCmd.querySelector(':scope > .v2-cmd-explain');
    const repEx = repCmd.querySelector(':scope > .v2-cmd-explain');
    if (repEx && !elEx) {
      if (elCode) elCode.after(repEx);
      else elCmd.appendChild(repEx);
    } else if (!repEx && elEx) {
      elEx.remove();
    } else if (elEx && repEx && elEx.outerHTML !== repEx.outerHTML) {
      elEx.replaceWith(repEx);
    }

    const elOut = elCmd.querySelector(':scope > .v2-cmd-out');
    const repOut = repCmd.querySelector(':scope > .v2-cmd-out');
    const elOutHdr = elCmd.querySelector(':scope > .v2-cmd-out-hdr');
    const repOutHdr = repCmd.querySelector(':scope > .v2-cmd-out-hdr');
    const elWait = elCmd.querySelector(':scope > .v2-cmd-waiting');
    const repWait = repCmd.querySelector(':scope > .v2-cmd-waiting');
    if (elOut && repOut) {
      if (elOutHdr && repOutHdr && elOutHdr.innerHTML !== repOutHdr.innerHTML) elOutHdr.innerHTML = repOutHdr.innerHTML;
      const isPlain = repOut.childNodes.length <= 1 && (!repOut.firstChild || repOut.firstChild.nodeType === 3);
      if (isPlain) {
        patchPreTextInPlace(elOut, repOut.textContent || '', repOut.dataset.scrollPin === '1');
      } else {
        const scrollable = elOut.scrollHeight > elOut.clientHeight + 4;
        const atBottom = elOut.scrollHeight - elOut.scrollTop - elOut.clientHeight < 28;
        const prevTop = elOut.scrollTop;
        if (elOut.innerHTML !== repOut.innerHTML) elOut.innerHTML = repOut.innerHTML;
        if (repOut.dataset.scrollPin === '1') elOut.dataset.scrollPin = '1';
        else delete elOut.dataset.scrollPin;
        if (atBottom && elOut.dataset.scrollPin === '1') elOut.scrollTop = elOut.scrollHeight;
        else if (scrollable || prevTop > 0) elOut.scrollTop = prevTop;
      }
      if (elWait && !repWait) elWait.remove();
      return true;
    }
    if (!elOut && repOut) {
      if (elWait) elWait.remove();
      if (repOutHdr) elCmd.appendChild(repOutHdr);
      elCmd.appendChild(repOut);
      return true;
    }
    if (!elOut && !repOut) {
      if (repWait && !elWait) elCmd.appendChild(repWait);
      else if (!repWait && elWait) elWait.remove();
      return true;
    }
  }

  // Fast path for live streaming write_file content: appendData in place with zero DOM teardown.
  const elWrite = el.querySelector(':scope > .v2-tool-write');
  const repWrite = rep.querySelector(':scope > .v2-tool-write');
  if (elWrite && repWrite && el.children.length === 2 && rep.children.length === 2) {
    const l1 = elWrite.querySelector(':scope > .v2-tool-sec-lbl');
    const l2 = repWrite.querySelector(':scope > .v2-tool-sec-lbl');
    if (l1 && l2 && l1.innerHTML !== l2.innerHTML) l1.innerHTML = l2.innerHTML;
    const p1 = elWrite.querySelector(':scope > .v2-tool-write-code');
    const p2 = repWrite.querySelector(':scope > .v2-tool-write-code');
    if (p1 && p2) {
      patchPreTextInPlace(p1, p2.textContent || '', p2.dataset.scrollPin === '1');
      return true;
    }
  }

  // Fast path for live streaming edit chunks (.v2-tool-stream): patch each chunk & <pre> in place.
  const elStream = el.querySelector(':scope > .v2-tool-stream');
  const repStream = rep.querySelector(':scope > .v2-tool-stream');
  if (elStream && repStream && el.children.length === 2 && rep.children.length === 2) {
    const elChunks = Array.from(elStream.querySelectorAll(':scope > .v2-stream-chunk'));
    const repChunks = Array.from(repStream.querySelectorAll(':scope > .v2-stream-chunk'));
    for (let ci = 0; ci < repChunks.length; ci++) {
      const rc = repChunks[ci];
      let ec = elChunks[ci];
      if (!ec) {
        elStream.appendChild(rc);
        continue;
      }
      for (const cls of ['is-old', 'is-new']) {
        const rp = rc.querySelector(`:scope > .v2-stream-pre.${cls}`);
        const ep = ec.querySelector(`:scope > .v2-stream-pre.${cls}`);
        const rl = rp ? rp.previousElementSibling : null;
        if (rp && ep) {
          const elLbl = ep.previousElementSibling;
          if (elLbl && rl && elLbl.innerHTML !== rl.innerHTML) elLbl.innerHTML = rl.innerHTML;
          patchPreTextInPlace(ep, rp.textContent || '', rp.dataset.scrollPin === '1');
        } else if (rp && !ep) {
          if (rl) ec.appendChild(rl);
          ec.appendChild(rp);
        }
      }
    }
    while (elStream.children.length > repChunks.length) {
      elStream.lastElementChild.remove();
    }
    return true;
  }

  // Fast path for live streaming generic tool arguments (.v2-tool-args while streaming plain text).
  const elArgs = el.querySelector(':scope > .v2-tool-args');
  const repArgs = rep.querySelector(':scope > .v2-tool-args');
  if (elArgs && repArgs && el.children.length === 2 && rep.children.length === 2) {
    const p1 = elArgs.querySelector(':scope > .v2-tool-args-pre');
    const p2 = repArgs.querySelector(':scope > .v2-tool-args-pre');
    if (p1 && p2 && p2.dataset.scrollPin === '1') {
      const l1 = elArgs.querySelector(':scope > .v2-tool-sec-lbl');
      const l2 = repArgs.querySelector(':scope > .v2-tool-sec-lbl');
      if (l1 && l2 && l1.innerHTML !== l2.innerHTML) l1.innerHTML = l2.innerHTML;
      patchPreTextInPlace(p1, p2.textContent || '', true);
      return true;
    }
  }

  // Fast path for non-shell tools whose result fold is streaming: keep <details class="v2-resfold"> alive!
  const elRes = el.querySelector(':scope > details.v2-resfold');
  const repRes = rep.querySelector(':scope > details.v2-resfold');
  if (elRes && repRes && elRes.dataset.blockKey && elRes.dataset.blockKey === repRes.dataset.blockKey) {
    const elKids = Array.from(el.children);
    const repKids = Array.from(rep.children);
    if (elKids.length === repKids.length && elKids[elKids.length - 1] === elRes && repKids[repKids.length - 1] === repRes) {
      let midSame = true;
      for (let i = 1; i < elKids.length - 1; i++) {
        if (elKids[i].outerHTML !== repKids[i].outerHTML) { midSame = false; break; }
      }
      if (midSame) {
        elRes.className = repRes.className;
        setProgDetailsOpen(elRes, repRes.open);
        const s1 = elRes.querySelector(':scope > summary');
        const s2 = repRes.querySelector(':scope > summary');
        if (s1 && s2 && s1.textContent !== s2.textContent) s1.textContent = s2.textContent;
        const o1 = elRes.querySelector(':scope > .tool-output');
        const o2 = repRes.querySelector(':scope > .tool-output');
        if (o1 && o2) {
          const isPlain = o2.childNodes.length <= 1 && (!o2.firstChild || o2.firstChild.nodeType === 3);
          if (isPlain) {
            patchPreTextInPlace(o1, o2.textContent || '', o2.dataset.scrollPin === '1');
          } else {
            const scrollable = o1.scrollHeight > o1.clientHeight + 4;
            const atBottom = o1.scrollHeight - o1.scrollTop - o1.clientHeight < 28;
            const prevTop = o1.scrollTop;
            if (o1.innerHTML !== o2.innerHTML) o1.innerHTML = o2.innerHTML;
            if (o2.dataset.scrollPin === '1') o1.dataset.scrollPin = '1';
            else delete o1.dataset.scrollPin;
            if (atBottom && o1.dataset.scrollPin === '1') o1.scrollTop = o1.scrollHeight;
            else if (scrollable || prevTop > 0) o1.scrollTop = prevTop;
          }
          return true;
        }
      }
    }
  }

  // General fallback: keep outer <details> and <summary> alive, replace only body children.
  const savedScrolls = new Map();
  for (const sc of el.querySelectorAll('[data-scroll-key]')) {
    const sk = sc.dataset.scrollKey;
    if (!sk) continue;
    const scrollable = sc.scrollHeight > sc.clientHeight + 4;
    if (!scrollable && sc.scrollTop === 0) continue;
    savedScrolls.set(sk, { top: sc.scrollTop, atBottom: sc.scrollHeight - sc.scrollTop - sc.clientHeight < 28 });
  }
  while (elSum && elSum.nextSibling) elSum.nextSibling.remove();
  const frag = document.createDocumentFragment();
  let child = repSum ? repSum.nextSibling : rep.firstChild;
  while (child) {
    const next = child.nextSibling;
    frag.appendChild(child);
    child = next;
  }
  el.appendChild(frag);
  stampDetailsInit(el);
  for (const [sk, st] of savedScrolls) {
    const r = el.querySelector(`[data-scroll-key="${CSS.escape(sk)}"]`);
    if (!r) continue;
    if (st.atBottom && r.dataset.scrollPin === '1') r.scrollTop = r.scrollHeight;
    else r.scrollTop = st.top;
  }
  return true;
}

function reconcileStepsGroupInPlace(detEl, seg, openDetailsSet, hasSelectionInside) {
  detEl.classList.toggle('has-err', Boolean(seg.summary.anyErr));
  detEl.classList.toggle('is-live', Boolean(seg.summary.anyRunning));
  // seg.isOpen already respects openDetailsSet (including synchronous user clicks);
  // setProgDetailsOpen is a no-op if detEl.open already matches.
  setProgDetailsOpen(detEl, seg.isOpen);
  const countEl = detEl.querySelector(':scope > summary .tg-count');
  if (countEl && countEl.textContent !== seg.summary.countLabel) {
    countEl.textContent = seg.summary.countLabel;
  }
  const labelEl = detEl.querySelector(':scope > summary .tg-label');
  if (labelEl) {
    let detailEl = labelEl.querySelector('.tg-detail');
    if (seg.summary.detail) {
      if (!detailEl) {
        detailEl = document.createElement('span');
        detailEl.className = 'tg-detail';
        labelEl.appendChild(detailEl);
      }
      if (detailEl.textContent !== seg.summary.detail) detailEl.textContent = seg.summary.detail;
      detailEl.title = seg.summary.detail;
    } else if (detailEl) {
      detailEl.remove();
    }
  }

  const bodyEl = detEl.querySelector(':scope > .v2-steps-body');
  if (!bodyEl) return false;

  const existingByKey = new Map();
  for (const child of Array.from(bodyEl.children)) {
    const k = child.dataset && child.dataset.itemKey;
    if (k) existingByKey.set(k, child);
  }
  const wantedKeys = new Set(seg.itemDescriptors.map(d => d.key));
  for (const [k, el] of existingByKey) {
    if (!wantedKeys.has(k)) {
      el.remove();
      existingByKey.delete(k);
    }
  }

  let insertAfter = null;
  let anyChanged = false;
  for (const item of seg.itemDescriptors) {
    let el = existingByKey.get(item.key);
    const placeNode = node => {
      let ref = insertAfter ? insertAfter.nextElementSibling : bodyEl.firstElementChild;
      // Never step in front of a step's own attached .sc-card.sc-step-card siblings!
      if (insertAfter) {
        while (ref && ref.matches && ref.matches('.sc-card.sc-step-card')) ref = ref.nextElementSibling;
      }
      if (node !== ref) bodyEl.insertBefore(node, ref);
    };

    if (!el) {
      el = parseSingleElement(item.html);
      if (el) {
        placeNode(el);
        stampDetailsInit(el);
        anyChanged = true;
      }
    } else {
      placeNode(el);
      if (el.dataset.itemSig !== item.sig) {
        if (item.kind === 'thinking' && el.matches('details.v2-step-think')) {
          if (!hasSelectionInside(el)) {
            patchThinkingElementInPlace(el, item.thinkInfo);
            setProgDetailsOpen(el, item.thinkInfo.isThinkOpen);
            el.dataset.itemSig = item.sig;
            anyChanged = true;
          }
        } else if (item.kind === 'tool-row' && el.matches('details.v2-tool-row')) {
          if (!hasSelectionInside(el) && patchToolRowInPlace(el, item)) {
            anyChanged = true;
          }
        } else if (!hasSelectionInside(el)) {
          // Preserve inner scroll positions on streaming tool output boxes
          const savedScrolls = new Map();
          for (const sc of el.querySelectorAll('[data-scroll-key]')) {
            const sk = sc.dataset.scrollKey;
            if (!sk) continue;
            const scrollable = sc.scrollHeight > sc.clientHeight + 4;
            if (!scrollable && sc.scrollTop === 0) continue;
            savedScrolls.set(sk, { top: sc.scrollTop, atBottom: sc.scrollHeight - sc.scrollTop - sc.clientHeight < 28 });
          }
          const replacement = parseSingleElement(item.html);
          if (replacement) {
            el.replaceWith(replacement);
            el = replacement;
            stampDetailsInit(el);
            for (const [sk, st] of savedScrolls) {
              const r = el.querySelector(`[data-scroll-key="${CSS.escape(sk)}"]`);
              if (!r) continue;
              if (st.atBottom && r.dataset.scrollPin === '1') r.scrollTop = r.scrollHeight;
              else r.scrollTop = st.top;
            }
            anyChanged = true;
          }
        }
      }
    }
    if (el) insertAfter = el;
  }
  detEl.dataset.segSig = seg.sig;
  return anyChanged;
}

function reconcileBlocksInPlace(cardEl, node, openDetailsSet, opts, hasSelectionInside) {
  const endMarker = cardEl.querySelector(':scope > .v2-blocks-end');
  if (!endMarker) return { ok: false, mutated: false };

  const segs = buildBlockSegments(node, openDetailsSet, opts);
  const existingByKey = new Map();
  let scan = cardEl.firstElementChild;
  while (scan && scan !== endMarker) {
    const k = scan.dataset && scan.dataset.segKey;
    if (k) existingByKey.set(k, scan);
    scan = scan.nextElementSibling;
  }

  const wantedKeys = new Set(segs.map(s => s.key));
  for (const [k, el] of existingByKey) {
    if (!wantedKeys.has(k)) {
      el.remove();
      existingByKey.delete(k);
    }
  }

  let mutated = false;
  let deferred = false;
  for (const seg of segs) {
    let el = existingByKey.get(seg.key);
    if (seg.kind === 'sc' && seg.embedded && typeof window !== 'undefined' && window.StepChanges && typeof window.StepChanges.liveStrip === 'function') {
      const prevCalls = el ? el.dataset.scCalls : '';
      const strip = window.StepChanges.liveStrip(el || null, seg.convKey, seg.calls, seg.knownAbs);
      if (strip) {
        strip.dataset.segKey = seg.key;
        strip.dataset.segSig = seg.sig;
        if (strip !== el) {
          cardEl.insertBefore(strip, endMarker);
          mutated = true;
        } else if (prevCalls !== strip.dataset.scCalls) {
          mutated = true;
        }
      }
      continue;
    }

    if (!el) {
      el = parseSingleElement(seg.html);
      if (el) {
        cardEl.insertBefore(el, endMarker);
        stampDetailsInit(el);
        if (seg.kind === 'step-ribbon' && seg.ribbonCtx) {
          mountOrUpdateStepRibbon(el, seg.ribbonCtx);
        }
        mutated = true;
      }
    } else if (el.dataset.segSig !== seg.sig) {
      if (seg.kind === 'step-ribbon') {
        if (hasSelectionInside(el)) {
          deferred = true;
        } else if (el.classList.contains('v2-srib-host')) {
          el.dataset.segSig = seg.sig;
          el.dataset.sribKey = seg.groupKey;
          if (seg.ribbonCtx) mountOrUpdateStepRibbon(el, seg.ribbonCtx);
          mutated = true;
        } else {
          const replacement = parseSingleElement(seg.html);
          if (replacement) {
            el.replaceWith(replacement);
            el = replacement;
            if (seg.ribbonCtx) mountOrUpdateStepRibbon(el, seg.ribbonCtx);
            mutated = true;
          }
        }
      } else if (seg.kind === 'steps' && el.matches('details.v2-steps')) {
        if (reconcileStepsGroupInPlace(el, seg, openDetailsSet, hasSelectionInside)) mutated = true;
      } else if (seg.kind === 'text' && el.matches('.md.md-body')) {
        if (hasSelectionInside(el)) {
          deferred = true;
        } else {
          el.innerHTML = renderMarkdown(seg.text);
          el.dataset.segSig = seg.sig;
          mutated = true;
        }
      } else if (!hasSelectionInside(el)) {
        const replacement = parseSingleElement(seg.html);
        if (replacement) {
          el.replaceWith(replacement);
          el = replacement;
          stampDetailsInit(el);
          mutated = true;
        }
      } else {
        deferred = true;
      }
    }
  }

  // Ensure exact forward DOM ordering of segments before endMarker without moving already-ordered nodes
  let expectedNext = endMarker;
  for (let i = segs.length - 1; i >= 0; i--) {
    const el = cardEl.querySelector(`:scope > [data-seg-key="${CSS.escape(segs[i].key)}"]`);
    if (!el) continue;
    if (el.nextElementSibling !== expectedNext) {
      cardEl.insertBefore(el, expectedNext);
    }
    expectedNext = el;
  }

  return { ok: true, mutated, deferred };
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

function nodeSignature(node, aprs, extra = '', openDetailsSet = null) {
  const blocks = Array.isArray(node.blocks) ? node.blocks : [];
  let bSig = '';
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (!b) continue;
    const subSig = Array.isArray(b.subagents) && b.subagents.length
      ? b.subagents.map((s, sIdx) => {
          const tExp1 = openDetailsSet && openDetailsSet.get(`think-expand:subthink:${node.id}:${s.id || sIdx}`) ? 1 : 0;
          const tExp2 = openDetailsSet && openDetailsSet.get(`think-expand:subpopthink:${node.id}:${s.id || sIdx}`) ? 1 : 0;
          return `${s.id}:${s.status}:${s.sessionId || ''}:${s.stepCount || 0}:${(s.thinking || '').length}:${tExp1}${tExp2}:${(s.text || '').length}:${(s.steps || []).length}:${(s.summary || '').length}`;
        }).join(',')
      : '';
    const cmdLen = b.kind === 'tool' && isShellToolName(b.name) ? extractShellCommand(b).length : 0;
    const exEntry = b.kind === 'tool' && isShellToolName(b.name)
      ? toolExplainCache.get(explainCacheKey(node.conversationId, node.id, b.callId || `${node.id}:tool:${i}`))
      : null;
    const exSig = exEntry ? `${exEntry.state}:${exEntry.open ? 1 : 0}:${(exEntry.summary || '').length}` : '';
    const tExp = b.kind === 'thinking' && openDetailsSet && openDetailsSet.get(`think-expand:think:${node.id}:${i}`) ? 1 : 0;
    const rawArgsLen = typeof b.rawArgs === 'string' ? b.rawArgs.length : 0;
    const diffLen = typeof b.diff === 'string' ? b.diff.length : 0;
    const argsKeys = b.args && typeof b.args === 'object' ? Object.keys(b.args).length : 0;
    const changesSig = Array.isArray(b.args && b.args.changes)
      ? b.args.changes.map(c => `${c && c.path || ''}:${((c && (c.diff || c.patch)) || '').length}`).join(',')
      : '';
    bSig += `${b.kind}:${(b.text || '').length}:${tExp}:${(b.output || '').length}:${cmdLen}:${b.phase || ''}:${rawArgsLen}:${diffLen}:${argsKeys}:${changesSig}:${(b.summary || '').length}:${b.done ? 1 : 0}:${b.isError ? 1 : 0}:${exSig}:${subSig};`;
  }
  const aSig = (aprs || []).map(a => `${a.id}:${a.state}:${a.resolvedAt || ''}`).join(',');
  const wait = waitingFirstWordInfo(node);
  const wSig = wait ? `w:${wait.elapsedSec}:${wait.stuck ? 1 : 0}` : '';
  const pu = node.usage ? parseClientUsage(node.usage, { agentId: node.agentId || '', modelId: node.modelId || '' }) : null;
  const uSig = pu ? `${pu.contextTokens}/${pu.cacheRead}/${pu.output}/${pu.thinking || 0}/${pu.cost || 0}/${pu.compacted ? 1 : 0}` : '';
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

function buildRowDescriptors(store, approvalsByNode, openDetailsSet, liveReadSet) {
  const path = store.getActivePath();
  const rows = [];
  let lastModelKey = '';
  let prevContextTokens = 0;
  const cwd = (store.conversation && store.conversation.cwd) || store.draftCwd || '';
  const convKey = store.activeConvId ? `v2:${store.activeConvId}` : '';
  const dgConvKey = (store.conversation && store.conversation.meta && store.conversation.meta.v1Key)
    || convKey;
  const canAct = store.canAct !== false;
  const stepDisplayMode = typeof store.getStepDisplayMode === 'function' ? store.getStepDisplayMode() : 'classic';
  const canNarrate = Boolean(!store.stepRibbonConfig || store.stepRibbonConfig.available !== false);
  const onRequestNarration = ({ nodeId, force = false } = {}) => {
    if (typeof store.requestStepRibbon === 'function' && nodeId) {
      store.requestStepRibbon(nodeId, { force, pass: force ? 'pass2' : 'auto' });
    }
  };
  const narrationFor = ans => (ans && store.stepNarrations && store.stepNarrations.get(ans.id)) || null;
  const narrationSigFor = ans => {
    const n = narrationFor(ans);
    if (!n) return `sd:${stepDisplayMode}|sr:none`;
    return `sd:${stepDisplayMode}|sr:${n.status || ''}:${n.pass || ''}:${n.stepCount || 0}:${n.updatedAt || ''}:${n.error ? 1 : 0}`;
  };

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

  const canonicalPersonId = id => {
    if (!id) return '';
    try {
      if (typeof window !== 'undefined' && typeof window.chatteringPersonId === 'function') {
        return String(window.chatteringPersonId(id) || id);
      }
    } catch {}
    return String(id);
  };
  const resolveAuthorProfile = (node) => {
    if (!node || typeof node.author !== 'string' || !node.author.startsWith('user:')) return null;
    const rawId = node.author.slice(5);
    const cid = canonicalPersonId(rawId);
    const fromNode = node.authorUser && typeof node.authorUser === 'object' ? node.authorUser : null;
    const participants = (store.conversation && store.conversation.meta && Array.isArray(store.conversation.meta.participants))
      ? store.conversation.meta.participants
      : [];
    const fromPart = participants.find(p => p && canonicalPersonId(p.id) === cid) || null;
    const rosterUsers = (typeof window !== 'undefined' && window.peopleState && Array.isArray(window.peopleState.users))
      ? window.peopleState.users
      : [];
    const fromRoster = rosterUsers.find(u => u && canonicalPersonId(u.id) === cid) || null;
    const name = (fromRoster && fromRoster.name) || (fromNode && fromNode.name) || (fromPart && fromPart.name) || (node.meta && node.meta.authorName) || rawId;
    const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    const fallbackGlyph = parts.length >= 2 ? (parts[0][0] + parts[parts.length - 1][0]).toUpperCase() : String(name || '?').slice(0, 1).toUpperCase();
    const glyph = (fromRoster && fromRoster.glyph) || (fromNode && fromNode.glyph) || (fromPart && fromPart.glyph) || fallbackGlyph || '?';
    const color = (fromRoster && fromRoster.color) || (fromNode && fromNode.color) || (fromPart && fromPart.color) || '#5d6d7e';
    const scope = (fromRoster && fromRoster.scope) || (fromNode && fromNode.scope) || (fromPart && fromPart.scope) || 'household';
    const avatarHash = (fromRoster && fromRoster.avatar) || (fromNode && fromNode.avatar) || (fromPart && fromPart.avatar) || '';
    const avatarUrl = /^[a-f0-9]{64}$/.test(String(avatarHash || ''))
      ? `/api/users/avatar?id=${encodeURIComponent((fromRoster && fromRoster.id) || (fromNode && fromNode.id) || rawId)}&v=${avatarHash}`
      : '';
    const isSelf = typeof window !== 'undefined' && typeof window.chatteringIsSelf === 'function'
      ? Boolean(window.chatteringIsSelf(cid))
      : false;
    return { id: cid, rawId, name, glyph, color, scope, avatarUrl, isSelf };
  };
  const distinctHumanIds = new Set();
  for (const n of store.nodes.values()) {
    if (n && n.kind === 'user' && typeof n.author === 'string' && n.author.startsWith('user:')) {
      const cid = canonicalPersonId(n.author.slice(5));
      if (cid) distinctHumanIds.add(cid);
    }
  }
  const convParticipants = (store.conversation && store.conversation.meta && Array.isArray(store.conversation.meta.participants))
    ? store.conversation.meta.participants
    : [];
  for (const p of convParticipants) {
    if (p && p.id) {
      const cid = canonicalPersonId(p.id);
      if (cid) distinctHumanIds.add(cid);
    }
  }
  const isMultiHuman = distinctHumanIds.size > 1;
  const viewerMe = typeof window !== 'undefined' ? (window.chatteringMe || (window.peopleState && window.peopleState.me) || null) : null;
  const isReadOnlyGuest = Boolean(!canAct && viewerMe && (viewerMe.scope === 'guest' || viewerMe.role === 'guest'));

  for (let i = 0; i < path.length; i++) {
    const node = path[i];

    if (node.kind === 'user') {
      const trimmedUser = String(node.text || '').trim();
      if (trimmedUser.startsWith('<!-- chattering-delegation-callback -->')) {
        const body = trimmedUser
          .replace(/^<!--\s*chattering-delegation-callback\s*-->\s*/i, '')
          .replace(/\s*<!--\s*\/chattering-delegation-callback\s*-->$/i, '')
          .trim();
        const firstLine = (body.split('\n').find(l => l.trim()) || 'Delegated subagent finished').replace(/:$/, '');
        const sig = nodeSignature(node, null, 'deleg-cb:' + body.length);
        rows.push({
          key: `user:${node.id}`,
          sig,
          nodeId: node.id,
          render: () => {
            const el = document.createElement('div');
            el.className = 'turn-row turn-deleg-callback';
            el.dataset.nodeId = node.id;
            el.innerHTML = `
              <details class="deleg-callback-card">
                <summary class="deleg-callback-sum">
                  <span class="deleg-callback-icon">↳</span>
                  <span class="deleg-callback-title">${esc(firstLine)}</span>
                  <span class="deleg-callback-tag">auto-wakeup</span>
                </summary>
                <div class="deleg-callback-body md">${renderMarkdown(body)}</div>
              </details>
            `;
            return el;
          },
        });
        continue;
      }
      const siblings = store.getChildren(node.parentId).filter(n => n.kind === 'user');
      const sibIdx = siblings.findIndex(s => s.id === node.id);
      const isLong = shouldFoldUserText(node.text);
      const isExpanded = isLong && Boolean(openDetailsSet.get('user-expand:' + node.id));
      const hasNextReply = Boolean(path[i + 1] && (path[i + 1].kind === 'assistant' || path[i + 1].kind === 'merge'));
      const authorProfile = isMultiHuman ? resolveAuthorProfile(node) : null;
      const authorSig = authorProfile ? `${authorProfile.id}:${authorProfile.name}:${authorProfile.isSelf ? 1 : 0}` : '';
      const sig = nodeSignature(node, null, `sib:${sibIdx}/${siblings.length}|fold:${isLong ? (isExpanded ? 'open' : 'shut') : 'none'}|nr:${hasNextReply ? 1 : 0}|mp:${isMultiHuman ? 1 : 0}|au:${authorSig}|rg:${isReadOnlyGuest ? 1 : 0}`);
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
            const chipLbl = p.kind === 'project-memory' && p.profile === 'core'
              ? `${p.label || p.kind} · core`
              : (p.label || p.kind);
            if (p.text) {
              let tip = p.preview ? `${p.preview} — click to read` : 'Click to read full text';
              if (p.kind === 'project-memory') {
                const tok = p.estTokens || Math.ceil(p.text.length / 4);
                const tokLbl = tok >= 1000 ? `~${Math.round(tok / 1000)}K tokens` : `~${tok} tokens`;
                const bits = [];
                if (p.profile === 'core') bits.push('core');
                bits.push(tokLbl);
                if (p.omitted && p.omitted.evidenceQuotesTotal > 0) {
                  bits.push(`${p.omitted.evidenceQuotesIncluded}/${p.omitted.evidenceQuotesTotal} intent quotes`);
                } else if (p.truncated) {
                  bits.push('trimmed to fit budget');
                }
                tip = `${bits.join(' · ')} — click to read`;
              }
              return `<button type="button" class="${cls} is-clickable" data-inspect-turn-part="${esc(node.id)}:${idx}" title="${esc(tip)}"><span>${icon} ${esc(chipLbl)}</span></button>`;
            }
            return `<span class="${cls}"><span>${icon} ${esc(chipLbl)}</span></span>`;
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
          const authorHtml = authorProfile ? `
            <div class="turn-user-author${authorProfile.isSelf ? ' is-self' : ''}" data-author-id="${esc(authorProfile.id)}" title="Sent by ${esc(authorProfile.name)}">
              <span class="turn-author-avatar" style="--who:${esc(authorProfile.color)}" aria-hidden="true">${esc(authorProfile.glyph)}${authorProfile.avatarUrl ? `<img class="user-avatar" src="${esc(authorProfile.avatarUrl)}" alt="" loading="lazy">` : ''}</span>
              <span class="turn-author-name">${esc(authorProfile.name)}</span>
              ${authorProfile.scope === 'guest' ? '<span class="turn-author-role">guest</span>' : ''}
            </div>
          ` : '';

          return `
            <article class="turn-user${siblings.length > 1 ? ' has-siblings' : ''}${foldCls}${authorProfile ? ' has-author' : ''}" data-node-id="${esc(node.id)}" data-node-kind="user">
              ${stickyBarHtml}
              ${authorHtml}
              ${partsHtml ? `<div class="turn-user-parts">${partsHtml}</div>` : ''}
              ${bodyHtml}
              ${foldBarHtml}
              <div class="turn-actions">
                ${switcherHtml}
                ${hasCopy ? `<button type="button" class="turn-action-btn" data-copy-node="${esc(node.id)}" title="Copy message">copy</button>` : ''}
                ${hasCopy ? `<button type="button" class="turn-action-btn" data-snippet-node="${esc(node.id)}" title="Save as reusable prompt snippet">snippet</button>` : ''}
                ${canAct ? `<button type="button" class="turn-action-btn" data-edit-node="${esc(node.id)}" title="Edit and create a sibling branch">edit</button>` : ''}
                ${canAct ? `<button type="button" class="turn-action-btn" data-branch-node="${esc(node.id)}" title="Continue a new branch from here inside this conversation">branch</button>` : ''}
                ${isReadOnlyGuest ? '' : `<button type="button" class="turn-action-btn" data-fork-node="${esc(node.id)}" title="Fork into your own separate branch from this message">fork</button>`}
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
          nodeSignature(a, collectAprs(a), (a.id === activeAnswerId ? 'sel' : '') + '|ud:' + delegationListSig(collectDelegs(a), descCountById) + '|' + narrationSigFor(a), openDetailsSet)
        ).join('||');

        const makeCardModel = ans => {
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
          const receiptSig = ans.handoffReceipt && ans.handoffReceipt.summary
            ? `${ans.id}|${canInspectHandoff ? 1 : 0}|${ans.handoffReceipt.nativeFork ? 1 : 0}|${ans.handoffReceipt.summary}`
            : '';
          const receiptHtml = receiptSig
            ? (canInspectHandoff
                ? `<button type="button" class="abortbar handoff-receipt is-clickable${ans.handoffReceipt.nativeFork ? ' native-fork' : ''}" data-card-part="receipt" data-part-sig="${esc(receiptSig)}" data-inspect-handoff="${esc(ans.id)}" title="Click to inspect the exact conversation history carried into this turn">${receiptIcon} ${esc(ans.handoffReceipt.summary)}</button>`
                : `<div class="abortbar handoff-receipt${ans.handoffReceipt.nativeFork ? ' native-fork' : ''}" data-card-part="receipt" data-part-sig="${esc(receiptSig)}">${receiptIcon} ${esc(ans.handoffReceipt.summary)}</div>`)
            : '';
          const usageFmt = formatTurnUsage(ans.usage, {
            agentId: ans.agentId || '',
            modelId: ans.modelId || ans.modelLabel || '',
            prevContextTokens: prevCtxSnapshot > 0 ? prevCtxSnapshot : null,
            hasVisibleThinking: ans.status === 'running' ? null : nodeHasVisibleThinking(ans),
          });

          // Single assistant replies stay quiet and borderless like Classic
          // Chattering (live progress lives in the Bottom Live Strip).
          // Multi-model columns and merge replies show a clean column header.
          const showCardHdr = isMulti || ans.kind === 'merge';
          const showLiveStatus = !showCardHdr && stText && ans.status !== 'running';
          const ansFullId = String(ans.modelId || '');
          const ansProvider = ansFullId.includes('/') ? ansFullId.slice(0, ansFullId.indexOf('/')) : '';
          const subParts = [ansProvider, ans.agentId, ans.effort && ans.effort !== 'normal' ? ans.effort : ''].filter(Boolean);
          const hdrSig = showCardHdr
            ? `hdr:${ans.kind}|${ans.modelLabel || ans.agentId || 'AI'}|${subParts.join(',')}|${isSelected ? 1 : 0}|${ans.status}|${stText}`
            : (showLiveStatus ? `live:${ans.status}|${stText}` : '');
          const hdrHtml = showCardHdr ? `<div class="answer-hdr" data-card-part="hdr" data-part-sig="${esc(hdrSig)}"><div class="answer-who"><b>${esc(ans.kind === 'merge' ? 'Merged answer' : (ans.modelLabel || ans.agentId || 'AI'))}</b>${subParts.length ? `<span class="answer-sub">${esc(subParts.join(' · '))}</span>` : ''}</div>${isMulti && isSelected ? `<span class="answer-current-tag">continues from here</span>` : ''}${stText ? `<span class="status-pill ${esc(ans.status)}">${esc(stText)}</span>` : ''}</div>`
            : (showLiveStatus ? `<div class="answer-live-status ${esc(ans.status)}" data-card-part="hdr" data-part-sig="${esc(hdrSig)}">${esc(stText)}</div>` : '');

          const ansDelegs = collectDelegs(ans);
          const uDelegHtml = renderUniversalDelegationsHtml(ans, ansDelegs, openDetailsSet, { descCountById, canAct });
          const delegSig = delegationListSig(ansDelegs, descCountById) + '|' + (canAct ? 1 : 0);
          const coalescedAttr = Array.isArray(ans._coalescedIds) && ans._coalescedIds.length > 1
            ? ` data-coalesced-ids="${esc(ans._coalescedIds.join(','))}"`
            : '';
          const tpsText = (() => {
            const t = ans.usage && ans.usage.timing;
            const outTok = Number((ans.usage && (ans.usage.turnOutputTotal ?? ans.usage.outputTokens ?? ans.usage.output)) || 0);
            const ms = t && t.text && Number(t.text.ms) > 100 ? Number(t.text.ms) : 0;
            if (outTok >= 10 && ms > 0) {
              const tps = Math.round((outTok / (ms / 1000)) * 10) / 10;
              if (tps > 0 && tps < 2000) return `${tps} tok/s`;
            }
            return '';
          })();
          const aprsSig = aprs.map(a => `${a.id}:${a.state}:${a.resolvedAt || ''}`).join(',');
          const aprsInner = aprs.map(renderApprovalHtml).join('');
          const errSig = ans.errorText ? `${ans.errorText}|${ans.status}|${canAct ? 1 : 0}` : '';
          const errInner = ans.errorText
            ? `<div class="error-banner"><span class="error-banner-text">${esc(ans.errorText)}</span>${canAct && (ans.status === 'incomplete' || ans.status === 'failed') ? `<button type="button" class="v2-resume-btn" data-resume-node="${esc(ans.id)}" title="${ans.status === 'incomplete' ? 'Continue this interrupted reply with the same model' : 'Retry this reply with the same model'}">${ans.status === 'incomplete' ? 'Resume' : 'Retry'}</button>` : ''}</div>`
            : '';
          const actsInner = `${usageFmt.text ? `<button type="button" class="turn-usage" data-inspect-context title="${esc(usageFmt.title)}">${esc(usageFmt.text)}</button>` : ''}${tpsText ? `<span class="turn-speed" title="Measured output throughput">${esc(tpsText)}</span>` : ''}${ans.text ? `<button type="button" class="turn-action-btn" data-copy-node="${esc(ans.id)}"${coalescedAttr} title="Copy message Markdown">copy</button>` : ''}${ans.text ? `<button type="button" class="turn-action-btn msg-read v2-msg-read" data-read-node="${esc(ans.id)}"${coalescedAttr} title="Read aloud">read</button>` : ''}${canAct && ans.text && ans.status !== 'running' ? `<button type="button" class="turn-action-btn" data-notebook-node="${esc(ans.id)}" title="Turn this answer into a runnable Markdown rat notebook">notebook</button>` : ''}${canAct ? (isMulti ? `<button type="button" class="turn-action-btn" data-select-head="${esc(ans.id)}">${isSelected ? '✓ continuing here' : 'continue here'}</button>` : `<button type="button" class="turn-action-btn" data-branch-node="${esc(ans.id)}" title="Branch from here inside this conversation">branch</button>`) : ''}<button type="button" class="turn-action-btn" data-fork-node="${esc(ans.id)}" title="Duplicate conversation through this message into a separate conversation">fork</button>${canAct && ans.kind === 'assistant' && ans.status !== 'running' ? `<button type="button" class="turn-action-btn" data-regen-user="${esc(node.id)}" title="Ask again for another reply side by side">regenerate</button>` : ''}`;
          const actsSig = `${usageFmt.text}|${tpsText}|${ans.text ? 1 : 0}|${ans.status}|${isMulti ? 1 : 0}|${isSelected ? 1 : 0}|${canAct ? 1 : 0}|${coalescedAttr}`;
          const ribbonCtxCollector = new Map();
          const blockOpts = {
            cwd,
            dgConvKey,
            convKey,
            inlineWait: isMulti,
            liveReadSet,
            stepDisplayMode,
            stepNarration: narrationFor(ans),
            canNarrate,
            onRequestNarration,
            ribbonCtxCollector,
          };

          return {
            id: ans.id,
            ribbonCtxCollector,
            renderHtml: () => `<article class="${cardCls} msg assistant" data-node-id="${esc(ans.id)}" data-node-kind="${esc(ans.kind)}" data-status="${esc(ans.status)}" data-msg-key="${esc(convKey)}">${receiptHtml}${hdrHtml}${renderBlocksHtml(ans, openDetailsSet, blockOpts)}<span class="v2-blocks-end" hidden></span><div class="v2-deleg-slot" data-card-part="deleg" data-part-sig="${esc(delegSig)}">${uDelegHtml}</div><div class="v2-art-slot" data-v2-art-node="${esc(ans.id)}"></div><div class="v2-aprs-slot" data-card-part="aprs" data-part-sig="${esc(aprsSig)}">${aprsInner}</div><div class="v2-err-slot" data-card-part="err" data-part-sig="${esc(errSig)}">${errInner}</div><div class="turn-actions" data-card-part="actions" data-part-sig="${esc(actsSig)}">${actsInner}</div></article>`,
            patchInPlace: (cardEl, hasSelectionInside) => {
              const endMarker = cardEl.querySelector(':scope > .v2-blocks-end');
              if (!endMarker) return { ok: false, mutated: false, deferred: false };
              let mutated = false;
              const nextCls = `${cardCls} msg assistant`;
              if (cardEl.className !== nextCls) cardEl.className = nextCls;
              if (cardEl.dataset.nodeKind !== String(ans.kind || '')) cardEl.dataset.nodeKind = String(ans.kind || '');
              if (cardEl.dataset.status !== String(ans.status || '')) cardEl.dataset.status = String(ans.status || '');
              if (cardEl.dataset.msgKey !== String(convKey || '')) cardEl.dataset.msgKey = String(convKey || '');

              // Sync optional top parts (`receipt`, `hdr`) before the first block segment
              const firstBlockRef = () => {
                let n = cardEl.firstElementChild;
                while (n && n !== endMarker && (n.dataset.cardPart === 'receipt' || n.dataset.cardPart === 'hdr')) {
                  n = n.nextElementSibling;
                }
                return n || endMarker;
              };
              const curReceipt = cardEl.querySelector(':scope > [data-card-part="receipt"]');
              if (!receiptSig) {
                if (curReceipt) { curReceipt.remove(); mutated = true; }
              } else if (!curReceipt || curReceipt.dataset.partSig !== receiptSig) {
                const next = parseSingleElement(receiptHtml);
                if (next) {
                  if (curReceipt) curReceipt.replaceWith(next);
                  else cardEl.insertBefore(next, cardEl.firstElementChild);
                  mutated = true;
                }
              }
              const curHdr = cardEl.querySelector(':scope > [data-card-part="hdr"]');
              if (!hdrSig) {
                if (curHdr) { curHdr.remove(); mutated = true; }
              } else if (!curHdr || curHdr.dataset.partSig !== hdrSig) {
                const next = parseSingleElement(hdrHtml);
                if (next) {
                  if (curHdr) curHdr.replaceWith(next);
                  else cardEl.insertBefore(next, firstBlockRef());
                  mutated = true;
                }
              }

              const bRes = reconcileBlocksInPlace(cardEl, ans, openDetailsSet, blockOpts, hasSelectionInside);
              if (!bRes.ok) return { ok: false, mutated: false, deferred: false };
              if (bRes.mutated) mutated = true;

              const delegSlot = cardEl.querySelector(':scope > [data-card-part="deleg"]');
              if (delegSlot && delegSlot.dataset.partSig !== delegSig && !hasSelectionInside(delegSlot)) {
                delegSlot.dataset.partSig = delegSig;
                delegSlot.innerHTML = uDelegHtml;
                stampDetailsInit(delegSlot);
                mutated = true;
              }
              const aprsSlot = cardEl.querySelector(':scope > [data-card-part="aprs"]');
              if (aprsSlot && aprsSlot.dataset.partSig !== aprsSig) {
                const savedWriteIns = new Map();
                let focusedWriteIn = null;
                for (const inp of aprsSlot.querySelectorAll('input[data-writein-for]')) {
                  const aid = inp.dataset.writeinFor;
                  if (aid && inp.value) savedWriteIns.set(aid, inp.value);
                  if (aid && document.activeElement === inp) focusedWriteIn = aid;
                }
                aprsSlot.dataset.partSig = aprsSig;
                aprsSlot.innerHTML = aprsInner;
                for (const [aid, val] of savedWriteIns) {
                  const r = aprsSlot.querySelector(`input[data-writein-for="${CSS.escape(aid)}"]`);
                  if (r) r.value = val;
                }
                if (focusedWriteIn) {
                  const f = aprsSlot.querySelector(`input[data-writein-for="${CSS.escape(focusedWriteIn)}"]`);
                  if (f) { try { f.focus(); } catch {} }
                }
                mutated = true;
              }
              const errSlot = cardEl.querySelector(':scope > [data-card-part="err"]');
              if (errSlot && errSlot.dataset.partSig !== errSig) {
                errSlot.dataset.partSig = errSig;
                errSlot.innerHTML = errInner;
                mutated = true;
              }
              const actsSlot = cardEl.querySelector(':scope > [data-card-part="actions"]');
              if (actsSlot && actsSlot.dataset.partSig !== actsSig) {
                actsSlot.dataset.partSig = actsSig;
                actsSlot.innerHTML = actsInner;
                mutated = true;
              }
              return { ok: true, mutated, deferred: Boolean(bRes.deferred) };
            },
          };
        };

        const multiBarSig = canAct && isMulti && completedAssistants.length >= 2 ? `${node.id}:${completedAssistants.length}` : '';
        const multiBarHtml = multiBarSig ? `<div class="multi-bar" data-part-sig="${esc(multiBarSig)}"><button type="button" class="ghost-btn" data-include-all="${esc(node.id)}">Include all ${completedAssistants.length} answers</button><button type="button" class="ghost-btn" data-merge-user="${esc(node.id)}">Merge answers into one</button></div>` : '';
        const modelBarSig = showModelBar ? barLabel : '';
        const modelBarHtml = showModelBar ? `<div class="modelbar" data-part-sig="${esc(modelBarSig)}"><span>${esc(barLabel)}</span></div>` : '';

        const rowRibbonCtxs = new Map();
        rows.push({
          key: `answers:${node.id}`,
          sig: groupSig,
          isAssistantGroup: true,
          nodes: mergedNodes,
          _ribbonCtxs: rowRibbonCtxs,
          render: () => {
            rowRibbonCtxs.clear();
            const cardsHtml = answers.map(ans => {
              const cm = makeCardModel(ans);
              const h = cm.renderHtml();
              for (const [k, v] of cm.ribbonCtxCollector) rowRibbonCtxs.set(k, v);
              return h;
            }).join('');
            return `<div class="turn-answers-wrap">${modelBarHtml}<div class="turn-answers-grid ${isMulti ? 'multi' : 'single'}">${cardsHtml}</div>${multiBarHtml}</div>`;
          },
          patchInPlace: (wrap, hasSelectionInside) => {
            const outer = wrap.querySelector(':scope > .turn-answers-wrap');
            const grid = outer && outer.querySelector(':scope > .turn-answers-grid');
            if (!outer || !grid) return null;
            if (grid.classList.contains('multi') !== isMulti) return null;
            const cards = Array.from(grid.querySelectorAll(':scope > article.answer-card'));
            if (cards.length !== answers.length) return null;
            for (let ci = 0; ci < answers.length; ci++) {
              if (cards[ci].dataset.nodeId !== answers[ci].id) return null;
            }
            let mutated = false;
            let deferred = false;
            const curBar = outer.querySelector(':scope > .modelbar');
            if (!modelBarSig) {
              if (curBar) { curBar.remove(); mutated = true; }
            } else if (!curBar || curBar.dataset.partSig !== modelBarSig) {
              const next = parseSingleElement(modelBarHtml);
              if (next) {
                if (curBar) curBar.replaceWith(next);
                else outer.insertBefore(next, grid);
                mutated = true;
              }
            }
            for (let ci = 0; ci < answers.length; ci++) {
              const model = makeCardModel(answers[ci]);
              const res = model.patchInPlace(cards[ci], hasSelectionInside);
              if (!res.ok) return null;
              if (res.mutated) mutated = true;
              if (res.deferred) deferred = true;
            }
            const curMulti = outer.querySelector(':scope > .multi-bar');
            if (!multiBarSig) {
              if (curMulti) { curMulti.remove(); mutated = true; }
            } else if (!curMulti || curMulti.dataset.partSig !== multiBarSig) {
              const next = parseSingleElement(multiBarHtml);
              if (next) {
                if (curMulti) curMulti.replaceWith(next);
                else outer.appendChild(next);
                mutated = true;
              }
            }
            return { ok: true, mutated, deferred };
          },
        });
        i += consumed;
      }
    } else if (node.kind === 'compact') {
      prevContextTokens = 0;
      const compactKey = `compact:${node.id}`;
      const isCompactOpen = Boolean(openDetailsSet && openDetailsSet.get(compactKey) === true);
      const sig = nodeSignature(node, null, 'compact');
      rows.push({
        key: `compact:${node.id}`,
        sig,
        isAssistantGroup: true,
        nodes: [node],
        render: () => {
          const stText = statusLabel(node.status);
          return `<details class="v2-compact-mark answer-card compact-card" data-block-key="${esc(compactKey)}" data-node-id="${esc(node.id)}" data-node-kind="compact" data-status="${esc(node.status)}" data-msg-key="${esc(convKey)}" ${isCompactOpen ? 'open' : ''}><summary>▤ compacted${node.modelLabel ? ' · ' + esc(node.modelLabel) : ''}${stText ? ' · ' + esc(stText) : ''} · the model continues from the summary</summary><div class="v2-compact-body">${renderBlocksHtml(node, openDetailsSet, { cwd, dgConvKey, convKey, liveReadSet })}${node.errorText ? `<div class="error-banner">${esc(node.errorText)}</div>` : ''}</div></details>`;
        },
      });
    } else if (node.kind === 'assistant' || node.kind === 'merge') {
      const aprs = approvalsByNode.get(node.id) || [];
      const curModelKey = `${node.agentId || ''}:${node.modelId || node.modelLabel || ''}`;
      const showModelBar = curModelKey && lastModelKey && curModelKey !== lastModelKey;
      const barLabel = showModelBar ? ('model → ' + modelLabelFor(node)) : '';
      if (curModelKey) lastModelKey = curModelKey;
      const soloDelegs = collectDelegs(node);
      const soloUsageFmt = formatTurnUsage(node.usage, {
        agentId: node.agentId || '',
        modelId: node.modelId || node.modelLabel || '',
        prevContextTokens: prevContextTokens > 0 ? prevContextTokens : null,
        hasVisibleThinking: node.status === 'running' ? null : nodeHasVisibleThinking(node),
      });
      const sig = nodeSignature(node, aprs, 'solo:' + barLabel + '|act:' + (canAct ? '1' : '0') + '|ud:' + delegationListSig(soloDelegs, descCountById) + '|' + narrationSigFor(node), openDetailsSet);
      const soloDelegHtml = renderUniversalDelegationsHtml(node, soloDelegs, openDetailsSet, { descCountById, canAct });
      const soloDelegSig = delegationListSig(soloDelegs, descCountById) + '|' + (canAct ? 1 : 0);
      const soloAprsSig = aprs.map(a => `${a.id}:${a.state}:${a.resolvedAt || ''}`).join(',');
      const soloAprsInner = aprs.map(renderApprovalHtml).join('');
      const soloActsInner = `${soloUsageFmt.text ? `<button type="button" class="turn-usage" data-inspect-context title="${esc(soloUsageFmt.title)}">${esc(soloUsageFmt.text)}</button>` : ''}${node.text ? `<button type="button" class="turn-action-btn" data-copy-node="${esc(node.id)}" title="Copy message Markdown">copy</button>` : ''}${node.text ? `<button type="button" class="turn-action-btn msg-read v2-msg-read" data-read-node="${esc(node.id)}" title="Read aloud">read</button>` : ''}${canAct && node.text && node.status !== 'running' ? `<button type="button" class="turn-action-btn" data-notebook-node="${esc(node.id)}" title="Turn this answer into a runnable Markdown rat notebook">notebook</button>` : ''}${canAct ? `<button type="button" class="turn-action-btn" data-branch-node="${esc(node.id)}" title="Branch from here inside this conversation">branch</button>` : ''}<button type="button" class="turn-action-btn" data-fork-node="${esc(node.id)}" title="Duplicate conversation through this message into a separate conversation">fork</button>`;
      const soloActsSig = `${soloUsageFmt.text}|${node.text ? 1 : 0}|${node.status || ''}|${canAct ? 1 : 0}`;
      const soloRibbonCtxs = new Map();
      const soloBlockOpts = {
        cwd,
        dgConvKey,
        convKey,
        liveReadSet,
        stepDisplayMode,
        stepNarration: narrationFor(node),
        canNarrate,
        onRequestNarration,
        ribbonCtxCollector: soloRibbonCtxs,
      };
      const soloBarHtml = showModelBar ? `<div class="modelbar" data-part-sig="${esc(barLabel)}"><span>${esc(barLabel)}</span></div>` : '';
      rows.push({
        key: `solo:${node.id}`,
        sig,
        isAssistantGroup: true,
        nodes: [node],
        _ribbonCtxs: soloRibbonCtxs,
        render: () => {
          soloRibbonCtxs.clear();
          return `<div class="turn-answers-wrap">${soloBarHtml}<article class="answer-card single-prose msg assistant" data-node-id="${esc(node.id)}" data-node-kind="${esc(node.kind)}" data-status="${esc(node.status || '')}" data-msg-key="${esc(convKey)}">${renderBlocksHtml(node, openDetailsSet, soloBlockOpts)}<span class="v2-blocks-end" hidden></span><div class="v2-deleg-slot" data-card-part="deleg" data-part-sig="${esc(soloDelegSig)}">${soloDelegHtml}</div><div class="v2-art-slot" data-v2-art-node="${esc(node.id)}"></div><div class="v2-aprs-slot" data-card-part="aprs" data-part-sig="${esc(soloAprsSig)}">${soloAprsInner}</div><div class="turn-actions" data-card-part="actions" data-part-sig="${esc(soloActsSig)}">${soloActsInner}</div></article></div>`;
        },
        patchInPlace: (wrap, hasSelectionInside) => {
          const outer = wrap.querySelector(':scope > .turn-answers-wrap');
          const cardEl = outer && outer.querySelector(':scope > article.answer-card');
          if (!outer || !cardEl || cardEl.dataset.nodeId !== node.id) return null;
          if (!cardEl.querySelector(':scope > .v2-blocks-end')) return null;
          let mutated = false;
          const curBar = outer.querySelector(':scope > .modelbar');
          if (!showModelBar) {
            if (curBar) { curBar.remove(); mutated = true; }
          } else if (!curBar || curBar.dataset.partSig !== barLabel) {
            const next = parseSingleElement(soloBarHtml);
            if (next) {
              if (curBar) curBar.replaceWith(next);
              else outer.insertBefore(next, cardEl);
              mutated = true;
            }
          }
          if (cardEl.dataset.status !== String(node.status || '')) cardEl.dataset.status = String(node.status || '');
          const bRes = reconcileBlocksInPlace(cardEl, node, openDetailsSet, soloBlockOpts, hasSelectionInside);
          if (!bRes.ok) return null;
          if (bRes.mutated) mutated = true;
          const delegSlot = cardEl.querySelector(':scope > [data-card-part="deleg"]');
          if (delegSlot && delegSlot.dataset.partSig !== soloDelegSig && !hasSelectionInside(delegSlot)) {
            delegSlot.dataset.partSig = soloDelegSig;
            delegSlot.innerHTML = soloDelegHtml;
            stampDetailsInit(delegSlot);
            mutated = true;
          }
          const aprsSlot = cardEl.querySelector(':scope > [data-card-part="aprs"]');
          if (aprsSlot && aprsSlot.dataset.partSig !== soloAprsSig) {
            aprsSlot.dataset.partSig = soloAprsSig;
            aprsSlot.innerHTML = soloAprsInner;
            mutated = true;
          }
          const actsSlot = cardEl.querySelector(':scope > [data-card-part="actions"]');
          if (actsSlot && actsSlot.dataset.partSig !== soloActsSig) {
            actsSlot.dataset.partSig = soloActsSig;
            actsSlot.innerHTML = soloActsInner;
            mutated = true;
          }
          return { ok: true, mutated, deferred: Boolean(bRes.deferred) };
        },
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
    ensureNodeId = null,
    resetFolds = false,
    onEditTurn,
    onBranchFrom,
    onForkFrom = null,
    onOpenConversation = null,
    onOpenDelegationGraph = null,
    onOpenSubagent = null,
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

  // Start every newly opened/switched conversation cleanly collapsed (zero wall of text),
  // while preserving user-toggled folds within the same conversation during live updates.
  const isSameConv = listEl._convId === store.activeConvId;
  if (!isSameConv || resetFolds) {
    listEl._convId = store.activeConvId;
    listEl._visibleTail = INITIAL_VISIBLE_ROWS;
    listEl._openDetails = createFreshFoldMap();
    listEl._liveReadThink = createFreshLiveReadSet();
    listEl._deferredRows = null;
    clearAllStepRibbonStates();
    if (store.activeConvId && typeof window !== 'undefined' && window.StepChanges && typeof window.StepChanges.collapse === 'function') {
      try { window.StepChanges.collapse('v2:' + store.activeConvId); } catch {}
    }
  } else {
    if (!listEl._openDetails) listEl._openDetails = createFreshFoldMap();
    if (!listEl._liveReadThink) listEl._liveReadThink = createFreshLiveReadSet();
    // Capture any <details> the user clicked whose async HTML `toggle` event hasn't fired yet!
    capturePendingDetails(listEl, listEl._openDetails, listEl._liveReadThink);
  }
  const openDetailsSet = listEl._openDetails;
  const liveReadSet = listEl._liveReadThink;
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

  const allRows = buildRowDescriptors(store, approvalsByNode, openDetailsSet, liveReadSet);
  const cwd = (store.conversation && store.conversation.cwd) || store.draftCwd || '';

  // If landing on a specific node (e.g. an older unread message), expand the visible tail
  // just enough to include it without disabling tail-windowing for the whole history.
  if (ensureNodeId && Number.isFinite(listEl._visibleTail) && allRows.length > listEl._visibleTail) {
    const targetIdx = allRows.findIndex(r =>
      r.nodeId === ensureNodeId || (Array.isArray(r.nodes) && r.nodes.some(n => n && n.id === ensureNodeId))
    );
    if (targetIdx >= 0) {
      const neededTail = allRows.length - Math.max(0, targetIdx - 2);
      if (neededTail > listEl._visibleTail) listEl._visibleTail = neededTail;
    }
  }

  // Tail-window very long histories so opening a 200+ turn conversation paints in <15ms.
  let rows = allRows;
  let hiddenOlderCount = 0;
  if (allRows.length > listEl._visibleTail) {
    hiddenOlderCount = allRows.length - listEl._visibleTail;
    const hiddenCount = hiddenOlderCount;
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

  const hasSelectionInside = el => {
    if (typeof window === 'undefined' || typeof window.getSelection !== 'function') return false;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return false;
    const a = sel.anchorNode, f = sel.focusNode;
    return Boolean((a && el.contains(a)) || (f && el.contains(f)));
  };

  const scrollHost = listEl.closest('.timeline-scroll');
  const savedAnchor = isSameConv ? captureViewportAnchor(scrollHost) : null;

  const hydrateStepRibbons = (wrap, ctxMap) => {
    if (!ctxMap || !ctxMap.size) return;
    for (const host of wrap.querySelectorAll('.v2-srib-host[data-srib-key]')) {
      const ctx = ctxMap.get(host.dataset.sribKey);
      if (ctx) mountOrUpdateStepRibbon(host, ctx);
    }
  };

  let cursor = listEl.firstElementChild;
  const mutatedWraps = [];
  listEl._patching = true;
  try {
    for (const row of rows) {
      let wrap = existingByKey.get(row.key);
      let mutated = false;
      if (!wrap) {
        wrap = document.createElement('div');
        wrap.className = 'timeline-row';
        wrap.dataset.rowKey = row.key;
        wrap.dataset.rowSig = row.sig;
        wrap.innerHTML = row.render();
        stampDetailsInit(wrap);
        hydrateStepRibbons(wrap, row._ribbonCtxs);
        listEl.insertBefore(wrap, cursor);
        mutated = true;
      } else {
        if (wrap !== cursor) {
          listEl.insertBefore(wrap, cursor);
        } else {
          cursor = cursor.nextElementSibling;
        }
        if (wrap.dataset.rowSig !== row.sig) {
          // Prefer surgical in-place reconciliation so untouched step groups, open tools,
          // open StepChanges cards, and inline artifacts are NEVER torn down during streaming.
          let patchedInPlace = false;
          if (typeof row.patchInPlace === 'function') {
            const res = row.patchInPlace(wrap, hasSelectionInside);
            if (res && res.ok) {
              patchedInPlace = true;
              if (res.deferred) {
                if (!listEl._deferredRows) listEl._deferredRows = new Set();
                listEl._deferredRows.add(row.key);
              } else {
                wrap.dataset.rowSig = row.sig;
                if (listEl._deferredRows) listEl._deferredRows.delete(row.key);
              }
              if (res.mutated) mutated = true;
            }
          }
          if (!patchedInPlace) {
            // Never tear down DOM under an active user text selection during live updates:
            // defer until selection clears (flushed immediately on selectionchange).
            const isStreamingRow = Array.isArray(row.nodes) && row.nodes.some(n => n && n.status === 'running');
            if (isStreamingRow && hasSelectionInside(wrap)) {
              if (!listEl._deferredRows) listEl._deferredRows = new Set();
              listEl._deferredRows.add(row.key);
              continue;
            }
            // Capture scroll positions inside live thinking/tool boxes, typed write-in drafts,
            // ready StepChanges cards, and live widget frames before patching.
            // NOTE: Do NOT sweep <details>.open into openDetailsSet here — only user toggles
            // belong in openDetailsSet so auto-opened running tools fold cleanly when finished
            // and auto-closed groups auto-open if a tool errors.
            const savedScrolls = new Map();
            for (const sc of wrap.querySelectorAll('[data-scroll-key]')) {
              const sk = sc.dataset.scrollKey;
              if (!sk) continue;
              const scrollable = sc.scrollHeight > sc.clientHeight + 4;
              if (!scrollable && sc.scrollTop === 0) continue;
              const atBottom = sc.scrollHeight - sc.scrollTop - sc.clientHeight < 28;
              savedScrolls.set(sk, { top: sc.scrollTop, atBottom });
            }
            const savedWriteIns = new Map();
            let focusedWriteIn = null;
            for (const inp of wrap.querySelectorAll('input[data-writein-for]')) {
              const aid = inp.dataset.writeinFor;
              if (aid && inp.value) savedWriteIns.set(aid, inp.value);
              if (aid && document.activeElement === inp) focusedWriteIn = aid;
            }
            const savedScCards = new Map();
            for (const card of wrap.querySelectorAll('.sc-card[data-ready="1"][data-sc-card]')) {
              savedScCards.set(card.dataset.scCard, card);
              card.remove();
            }
            if (typeof window !== 'undefined' && window.Artifacts && typeof window.Artifacts.salvage === 'function') {
              try { window.Artifacts.salvage(wrap); } catch {}
            }
            wrap.dataset.rowSig = row.sig;
            wrap.innerHTML = row.render();
            stampDetailsInit(wrap);
            hydrateStepRibbons(wrap, row._ribbonCtxs);
            for (const [sk, st] of savedScrolls) {
              const restored = wrap.querySelector(`[data-scroll-key="${CSS.escape(sk)}"]`);
              if (!restored) continue;
              if (st.atBottom && restored.dataset.scrollPin === '1') {
                restored.scrollTop = restored.scrollHeight;
              } else {
                restored.scrollTop = st.top;
              }
            }
            for (const [aid, val] of savedWriteIns) {
              const restored = wrap.querySelector(`input[data-writein-for="${CSS.escape(aid)}"]`);
              if (restored) restored.value = val;
            }
            if (focusedWriteIn) {
              const focusEl = wrap.querySelector(`input[data-writein-for="${CSS.escape(focusedWriteIn)}"]`);
              if (focusEl) { try { focusEl.focus(); } catch {} }
            }
            if (savedScCards.size) {
              wrap._savedScCards = savedScCards;
            }
            if (listEl._deferredRows) listEl._deferredRows.delete(row.key);
            mutated = true;
          }
        }
      }
      if (mutated) {
        mutatedWraps.push(wrap);
        if (typeof onNodeRendered === 'function') {
          try { onNodeRendered(wrap, cwd, row.nodes || []); } catch {}
        }
        if (wrap._savedScCards) {
          for (const [cardId, oldCard] of wrap._savedScCards) {
            const shell = wrap.querySelector(`.sc-card[data-sc-card="${CSS.escape(cardId)}"]`);
            if (shell && shell !== oldCard) shell.replaceWith(oldCard);
          }
          wrap._savedScCards = null;
        }
      }
    }
  } finally {
    listEl._patching = false;
  }
  if (mutatedWraps.length && typeof onBatchRendered === 'function') {
    try { onBatchRendered(listEl, cwd, mutatedWraps); } catch {}
  }
  restoreViewportAnchor(savedAnchor);

  // When Step Ribbon mode is active, gently request AI narration ONLY for running
  // turns (once a wave of completed tools exists) and the last 2 finished assistant
  // turns with tool calls. Older turns stay fast and narrate on unfold.
  if (
    typeof store.getStepDisplayMode === 'function'
    && store.getStepDisplayMode() === 'ribbon'
    && typeof store.requestStepRibbon === 'function'
    && (!store.stepRibbonConfig || store.stepRibbonConfig.available !== false)
  ) {
    const assistantRows = rows.filter(r => r && r.isAssistantGroup && Array.isArray(r.nodes) && r.nodes.length);
    const recentRows = new Set(assistantRows.slice(-2));
    for (const row of assistantRows) {
      for (const ans of row.nodes) {
        if (!ans || (ans.kind !== 'assistant' && ans.kind !== 'merge')) continue;
        const blocks = Array.isArray(ans.blocks) ? ans.blocks : [];
        const toolBlocks = blocks.filter(b => b && b.kind === 'tool');
        if (!toolBlocks.length) continue;
        const existing = store.stepNarrations ? store.stepNarrations.get(ans.id) : null;
        if (ans.status === 'running' || ans.status === 'waiting_approval') {
          // When server-side background narration is enabled, the server already schedules
          // parallel Pass 1 chunks automatically as each tool finishes.
          if (store.stepRibbonConfig && store.stepRibbonConfig.enabled) continue;
          const doneCount = toolBlocks.filter(b => b.done).length;
          const prevCount = existing ? Number(existing.stepCount || 0) : 0;
          if (doneCount >= 1 && doneCount > prevCount) {
            store.requestStepRibbon(ans.id, { pass: 'pass1', stepCount: doneCount });
          }
        } else if (recentRows.has(row)) {
          const readyPass2 = existing && existing.status === 'ready' && existing.pass === 'pass2' && existing.stepCount >= toolBlocks.length;
          const busyOrErr = existing && (existing.status === 'pending' || existing.status === 'error');
          if (!readyPass2 && !busyOrErr) {
            store.requestStepRibbon(ans.id, { pass: 'pass2', stepCount: toolBlocks.length });
          }
        }
      }
    }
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

  listEl._allRows = allRows;
  listEl._handlers = { onEditTurn, onBranchFrom, onForkFrom, onOpenConversation, onOpenDelegationGraph, onOpenSubagent, onIncludeAll, onInspectPart, onInspectImage, onInspectContext, onInspectHandoff, onReadAloud, onMakeNotebook, onResumeNode, onToast, store, renderArgs: { ...args, resetFolds: false } };
  queueEl._handlers = { onToast, store };
  return { allRows, visibleRowCount: rows.length, hiddenOlderCount };
}

export function bindTimelineEvents(listEl, queueEl) {
  // Remember ONLY user-toggled <details> open/closed state across streaming chunks.
  // Because HTML `<details>` fires `toggle` asynchronously in a queued task, we match
  // programmatic transitions via `det._v2ProgOpen` AND also capture clicks synchronously below.
  listEl.addEventListener('toggle', e => {
    const det = e.target;
    if (!det || det.tagName !== 'DETAILS' || !det.dataset || !det.dataset.blockKey) return;
    if (det._v2ProgOpen !== undefined && det.open === det._v2ProgOpen) {
      delete det._v2ProgOpen;
      det._v2InitOpen = det.open;
      return;
    }
    delete det._v2ProgOpen;
    det._v2InitOpen = det.open;
    if (listEl._patching) return;
    if (!listEl._openDetails) listEl._openDetails = createFreshFoldMap();
    listEl._openDetails.set(det.dataset.blockKey, det.open);
    // If user opened a live step group, mark its thinking blocks as actively read
    // so they stay open when the turn finishes instead of collapsing mid-read.
    if (det.open && det.classList.contains('v2-steps') && det.classList.contains('is-live')) {
      if (!listEl._liveReadThink) listEl._liveReadThink = createFreshLiveReadSet();
      for (const th of det.querySelectorAll('details.v2-step-think[data-block-key]')) {
        if (th.dataset.blockKey) listEl._liveReadThink.add(th.dataset.blockKey);
      }
    }
  }, true);

  // Flush any live streaming rows deferred while user was highlighting text.
  if (typeof document !== 'undefined' && !listEl._selFlushBound) {
    listEl._selFlushBound = true;
    document.addEventListener('selectionchange', () => {
      if (!listEl._deferredRows || !listEl._deferredRows.size || !listEl.isConnected) return;
      const sel = typeof window.getSelection === 'function' ? window.getSelection() : null;
      if (sel && !sel.isCollapsed) return;
      const h = listEl._handlers;
      listEl._deferredRows.clear();
      if (h && h.renderArgs) renderTimeline(h.renderArgs);
    });
  }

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

  // Auto-load older turns smoothly + toggle `.stuck` shadow on sticky `.v2-steps > summary`.
  const scrollHost = listEl.closest('.timeline-scroll');
  if (scrollHost && !scrollHost._v2OlderScrollBound) {
    scrollHost._v2OlderScrollBound = true;
    let stuckRaf = 0;
    const updateStuck = () => {
      stuckRaf = 0;
      const hostTop = scrollHost.getBoundingClientRect().top;
      for (const det of listEl.querySelectorAll('details.v2-steps[open]')) {
        const sum = det.firstElementChild;
        if (!sum || sum.tagName !== 'SUMMARY') continue;
        const detRect = det.getBoundingClientRect();
        const sumRect = sum.getBoundingClientRect();
        const isStuck = detRect.top < hostTop - 1 && detRect.bottom > hostTop + sumRect.height + 4;
        sum.classList.toggle('stuck', isStuck);
      }
    };
    scrollHost.addEventListener('scroll', () => {
      if (!stuckRaf) stuckRaf = requestAnimationFrame(updateStuck);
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

    // Sticky `.v2-steps > summary` scroll-anchor preservation: collapsing a long
    // expanded step box keeps its summary right under the cursor instead of jumping.
    const stepsSum = e.target.closest('details.v2-steps > summary');
    if (stepsSum && !e.target.closest('button, a')) {
      const det = stepsSum.parentElement;
      if (det && det.tagName === 'DETAILS' && scrollHost) {
        e.preventDefault();
        const before = stepsSum.getBoundingClientRect().top;
        det.open = !det.open;
        det._v2InitOpen = det.open;
        delete det._v2ProgOpen;
        stepsSum.classList.remove('stuck');
        const delta = stepsSum.getBoundingClientRect().top - before;
        if (Math.abs(delta) > 0.5) scrollHost.scrollTop += delta;
        if (det.dataset.blockKey) {
          if (!listEl._openDetails) listEl._openDetails = createFreshFoldMap();
          listEl._openDetails.set(det.dataset.blockKey, det.open);
        }
        if (det.open && det.classList.contains('is-live')) {
          if (!listEl._liveReadThink) listEl._liveReadThink = createFreshLiveReadSet();
          for (const th of det.querySelectorAll('details.v2-step-think[data-block-key]')) {
            if (th.dataset.blockKey) listEl._liveReadThink.add(th.dataset.blockKey);
          }
        }
        return;
      }
    }

    // Synchronous intent capture for all other `<details data-block-key>` (thinking, tools,
    // result folds, subagents): ensures a streaming chunk arriving BEFORE the browser's queued
    // async `toggle` task never snaps the user's click back.
    const anyDetSum = e.target.closest('details[data-block-key] > summary');
    if (anyDetSum && !e.defaultPrevented && !e.target.closest('button, a')) {
      const det = anyDetSum.parentElement;
      if (det && det.tagName === 'DETAILS' && det.dataset.blockKey) {
        const nextOpen = !det.open;
        det._v2InitOpen = nextOpen;
        delete det._v2ProgOpen;
        if (!listEl._openDetails) listEl._openDetails = createFreshFoldMap();
        listEl._openDetails.set(det.dataset.blockKey, nextOpen);
        if (nextOpen && det.classList.contains('v2-steps') && det.classList.contains('is-live')) {
          if (!listEl._liveReadThink) listEl._liveReadThink = createFreshLiveReadSet();
          for (const th of det.querySelectorAll('details.v2-step-think[data-block-key]')) {
            if (th.dataset.blockKey) listEl._liveReadThink.add(th.dataset.blockKey);
          }
        }
      }
    }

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

    const thinkExpandBtn = e.target.closest('[data-toggle-think-expand]');
    if (thinkExpandBtn) {
      e.preventDefault();
      e.stopPropagation();
      const key = thinkExpandBtn.dataset.toggleThinkExpand;
      const foldKey = thinkExpandBtn.dataset.thinkFoldKey;
      if (key) {
        if (!listEl._openDetails) listEl._openDetails = createFreshFoldMap();
        const nextExpanded = !listEl._openDetails.get(key);
        listEl._openDetails.set(key, nextExpanded);
        if (foldKey && nextExpanded) listEl._openDetails.set(foldKey, true);
        if (h.renderArgs) renderTimeline(h.renderArgs);
      }
      return;
    }

    const explainBtn = e.target.closest('[data-explain-tool]');
    if (explainBtn && store.activeConvId) {
      e.preventDefault();
      e.stopPropagation();
      const callId = explainBtn.dataset.explainTool || '';
      const nodeId = explainBtn.dataset.explainNode || '';
      const command = explainBtn.dataset.explainCmd || '';
      await toggleToolExplain({
        convId: store.activeConvId,
        nodeId,
        callId,
        command,
        onChange: () => { if (h.renderArgs) renderTimeline(h.renderArgs); },
      });
      return;
    }

    const copyCmdBtn = e.target.closest('[data-copy-cmd]');
    if (copyCmdBtn) {
      e.preventDefault();
      e.stopPropagation();
      const cmd = copyCmdBtn.dataset.copyCmd || '';
      try {
        await navigator.clipboard.writeText(cmd);
        onToast('Command copied.');
      } catch {
        onToast('Could not copy command.');
      }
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
        finally { if (openSubBtn.isConnected) openSubBtn.disabled = false; }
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
      const cIds = readBtn.dataset.coalescedIds ? readBtn.dataset.coalescedIds.split(',').filter(Boolean) : null;
      const fullText = cIds
        ? cIds.map(id => (store.nodes.get(id) && store.nodes.get(id).text) || '').filter(Boolean).join('\n\n')
        : (node && node.text) || '';
      if (node && fullText && h.onReadAloud) {
        h.onReadAloud(readBtn, fullText !== node.text ? { ...node, text: fullText } : node);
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
      const cIds = copyNodeBtn.dataset.coalescedIds ? copyNodeBtn.dataset.coalescedIds.split(',').filter(Boolean) : null;
      const textToCopy = node
        ? (node.kind === 'user'
            ? userCopyText(node)
            : (cIds ? cIds.map(id => (store.nodes.get(id) && store.nodes.get(id).text) || '').filter(Boolean).join('\n\n') : (node.text || '')))
        : '';
      if (textToCopy) {
        navigator.clipboard?.writeText(textToCopy).catch(() => {});
        const prev = copyNodeBtn.textContent;
        copyNodeBtn.textContent = 'copied';
        setTimeout(() => { if (copyNodeBtn.isConnected) copyNodeBtn.textContent = prev; }, 1200);
      }
      return;
    }

    const snippetBtn = e.target.closest('[data-snippet-node]');
    if (snippetBtn) {
      const node = store.nodes.get(snippetBtn.dataset.snippetNode);
      const text = node ? userCopyText(node) : '';
      if (text && typeof h.onSaveSnippet === 'function') {
        h.onSaveSnippet(text);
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

// Expand `_visibleTail` just enough to render a specific `rowKey` (e.g. when jumping
// from the right-side step-dots rail to an older turn above the initial 40-row tail).
export function ensureRowVisibleInTimeline(listEl, rowKey) {
  if (!listEl || !rowKey) return null;
  const sel = `:scope > .timeline-row[data-row-key="${CSS.escape(rowKey)}"]`;
  let el = listEl.querySelector(sel);
  if (el) return el;
  const allRows = listEl._allRows;
  const h = listEl._handlers;
  if (!Array.isArray(allRows) || !h || !h.renderArgs) return null;
  const idx = allRows.findIndex(r => r && r.key === rowKey);
  if (idx < 0) return null;
  const needed = allRows.length - Math.max(0, idx - 2);
  if (!Number.isFinite(listEl._visibleTail) || needed > listEl._visibleTail) {
    listEl._visibleTail = needed;
    renderTimeline({ ...h.renderArgs, resetFolds: false });
  }
  return listEl.querySelector(sel);
}

function cleanRailSnippet(raw, maxLen = 110) {
  const s = String(raw || '')
    .replace(/^[ \t]*(?:`{3,}|~{3,})\S*[ \t]*$/gm, ' ')
    .replace(/^[ \t]*#{1,6}\s+/gm, '')
    .replace(/\*\*|__|~~|`+/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return '';
  return s.length > maxLen ? s.slice(0, maxLen - 1).trimEnd() + '…' : s;
}

function formatRailTime(iso) {
  if (!iso) return '';
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  try {
    const d = new Date(ms);
    const now = new Date();
    const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
    if (sameDay) {
      return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }
    return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  } catch {
    return '';
  }
}

export function extractStepRailItems(store, allRows) {
  if (!store || !Array.isArray(allRows) || !allRows.length) return [];
  const pendingApprovalNodes = new Set();
  for (const a of store.approvals.values()) {
    if (a && a.state === 'pending' && a.nodeId) pendingApprovalNodes.add(a.nodeId);
  }
  const items = [];
  const summarizeAnswers = nodes => {
    let stepCount = 0;
    let isRunning = false;
    let hasApproval = false;
    let isFailed = false;
    let replyPreview = '';
    let updatedAt = '';
    const list = Array.isArray(nodes) ? nodes : [];
    for (const n of list) {
      if (!n) continue;
      if (n.status === 'running') isRunning = true;
      if (n.status === 'failed' || n.status === 'incomplete') isFailed = true;
      if (pendingApprovalNodes.has(n.id)) hasApproval = true;
      if (n.updatedAt || n.createdAt) updatedAt = n.updatedAt || n.createdAt;
      if (Array.isArray(n.blocks)) {
        for (const b of n.blocks) {
          if (!b) continue;
          if (b.kind === 'tool' || (b.kind === 'thinking' && (b.text || '').trim())) stepCount++;
        }
      }
      const txt = cleanRailSnippet(n.text || '', 96);
      if (txt) replyPreview = txt;
    }
    return {
      stepCount,
      isRunning,
      hasApproval,
      isFailed,
      replyPreview,
      updatedAt,
      isMulti: list.length > 1 && list.some((n, idx) => idx > 0 && n.parentId === list[0].parentId),
    };
  };

  for (let i = 0; i < allRows.length; i++) {
    const r = allRows[i];
    if (!r || !r.key) continue;
    if (r.key.startsWith('user:')) {
      const userNode = r.nodeId ? store.nodes.get(r.nodeId) : null;
      const next = allRows[i + 1];
      const hasPairedReply = Boolean(next && next.key === `answers:${r.nodeId}`);
      const ansInfo = hasPairedReply ? summarizeAnswers(next.nodes) : {
        stepCount: 0, isRunning: false, hasApproval: false, isFailed: false, replyPreview: '', updatedAt: '', isMulti: false,
      };
      let userPreview = cleanRailSnippet(userNode && userNode.text, 108);
      if (!userPreview && userNode && Array.isArray(userNode.parts) && userNode.parts.length) {
        const labels = userNode.parts.map(p => p && (p.label || p.path || p.kind)).filter(Boolean);
        userPreview = cleanRailSnippet(labels.slice(0, 3).join(' · '), 108);
      }
      if (!userPreview) userPreview = 'Message';
      const turnNum = items.length + 1;
      items.push({
        index: items.length,
        turnNum,
        key: r.key,
        replyRowKey: hasPairedReply ? next.key : null,
        rowKeys: hasPairedReply ? [r.key, next.key] : [r.key],
        allRowIdx: i,
        kind: 'exchange',
        userPreview,
        replyPreview: ansInfo.replyPreview,
        stepCount: ansInfo.stepCount,
        isRunning: ansInfo.isRunning,
        hasApproval: ansInfo.hasApproval,
        isFailed: ansInfo.isFailed,
        isMulti: ansInfo.isMulti,
        timestamp: (userNode && userNode.createdAt) || ansInfo.updatedAt || '',
      });
      if (hasPairedReply) i++;
    } else if (r.key.startsWith('solo:')) {
      const ansInfo = summarizeAnswers(r.nodes);
      const firstNode = Array.isArray(r.nodes) ? r.nodes[0] : null;
      const turnNum = items.length + 1;
      items.push({
        index: items.length,
        turnNum,
        key: r.key,
        replyRowKey: null,
        rowKeys: [r.key],
        allRowIdx: i,
        kind: 'assistant',
        userPreview: ansInfo.replyPreview || (ansInfo.stepCount ? `${ansInfo.stepCount} ${ansInfo.stepCount === 1 ? 'step' : 'steps'}` : 'Assistant reply'),
        replyPreview: '',
        stepCount: ansInfo.stepCount,
        isRunning: ansInfo.isRunning,
        hasApproval: ansInfo.hasApproval,
        isFailed: ansInfo.isFailed,
        isMulti: false,
        timestamp: (firstNode && (firstNode.updatedAt || firstNode.createdAt)) || ansInfo.updatedAt || '',
      });
    } else if (r.key.startsWith('compact:')) {
      const firstNode = Array.isArray(r.nodes) ? r.nodes[0] : null;
      const turnNum = items.length + 1;
      items.push({
        index: items.length,
        turnNum,
        key: r.key,
        replyRowKey: null,
        rowKeys: [r.key],
        allRowIdx: i,
        kind: 'compact',
        userPreview: 'Compacted context',
        replyPreview: '',
        stepCount: 0,
        isRunning: Boolean(firstNode && firstNode.status === 'running'),
        hasApproval: false,
        isFailed: false,
        isMulti: false,
        timestamp: (firstNode && (firstNode.updatedAt || firstNode.createdAt)) || '',
      });
    }
  }
  return items;
}

function sampleStepRailItems(items, maxDots) {
  if (items.length <= maxDots) {
    return items.map(it => ({
      item: it,
      startIdx: it.index,
      endIdx: it.index,
      rangeStart: it.turnNum,
      rangeEnd: it.turnNum,
    }));
  }
  const slots = Math.max(2, maxDots);
  const out = [];
  for (let s = 0; s < slots; s++) {
    const startIdx = s === 0 ? 0 : Math.floor((s * items.length) / slots);
    const endIdx = s === slots - 1
      ? items.length - 1
      : Math.max(startIdx, Math.floor(((s + 1) * items.length) / slots) - 1);
    let rep = s === slots - 1 ? items[endIdx] : items[startIdx];
    for (let k = startIdx; k <= endIdx; k++) {
      const cand = items[k];
      if (cand.hasApproval || cand.isRunning) { rep = cand; break; }
    }
    out.push({
      item: rep,
      startIdx,
      endIdx,
      rangeStart: items[startIdx].turnNum,
      rangeEnd: items[endIdx].turnNum,
    });
  }
  return out;
}

export class StepDotsRail {
  constructor(railEl, { stageEl = null, scrollEl = null, listEl = null, onJump = null } = {}) {
    this.railEl = railEl;
    this.stageEl = stageEl || (railEl && railEl.parentElement) || null;
    this.scrollEl = scrollEl;
    this.listEl = listEl;
    this.onJump = onJump;

    this.items = [];
    this.dots = [];
    this.rowKeyToItemIdx = new Map();
    this.lastSig = '';
    this.activeDotIdx = -1;
    this.hoverDotIdx = -1;
    this.scrubbing = false;
    this.skipNextClick = false;
    this.activeRaf = 0;
    this.jumpPulseTimer = 0;
    this.disposed = false;

    this.trackEl = document.createElement('div');
    this.trackEl.className = 'v2-step-rail-track';
    this.trackEl.setAttribute('role', 'list');

    this.tipEl = document.createElement('div');
    this.tipEl.className = 'v2-step-rail-tip';
    this.tipEl.setAttribute('role', 'tooltip');
    this.tipEl.hidden = true;

    if (this.railEl) {
      this.railEl.innerHTML = '';
      this.railEl.appendChild(this.trackEl);
      this.railEl.appendChild(this.tipEl);
      this._bindEvents();
    }

    this._ro = null;
    if (this.railEl && typeof ResizeObserver !== 'undefined') {
      this._lastAvailH = 0;
      this._ro = new ResizeObserver(() => {
        if (this.disposed || !this.railEl || this.railEl.hidden) return;
        const h = Math.round(this.railEl.clientHeight || 0);
        if (Math.abs(h - this._lastAvailH) >= 24 && this.items.length > 16) {
          this._lastAvailH = h;
          this._renderDots(true);
        }
      });
      this._ro.observe(this.railEl);
    }
  }

  _bindEvents() {
    const findNearestDotIdx = clientY => {
      const btns = this.trackEl.children;
      if (!btns.length) return -1;
      let best = 0;
      let bestDist = Infinity;
      for (let i = 0; i < btns.length; i++) {
        const r = btns[i].getBoundingClientRect();
        const mid = r.top + r.height * 0.5;
        const d = Math.abs(clientY - mid);
        if (d < bestDist) { bestDist = d; best = i; }
      }
      return best;
    };

    this._onPointerMove = e => {
      if (e.pointerType === 'touch' && !this.scrubbing) return;
      const idx = findNearestDotIdx(e.clientY);
      if (idx < 0) return;
      this._setHover(idx, e.pointerType !== 'touch');
      if (this.scrubbing && idx !== this._lastScrubIdx) {
        this._lastScrubIdx = idx;
        this._jumpToDot(idx, { instant: true });
      }
    };

    this._onPointerLeave = () => {
      if (this.scrubbing) return;
      this._clearHover();
    };

    this._onPointerDown = e => {
      if (e.button !== 0 || e.pointerType === 'touch') return;
      const idx = findNearestDotIdx(e.clientY);
      if (idx < 0) return;
      e.preventDefault();
      this.scrubbing = true;
      this.skipNextClick = true;
      this._lastScrubIdx = idx;
      this._setHover(idx, true);
      try { this.trackEl.setPointerCapture(e.pointerId); } catch {}
      this._jumpToDot(idx, { instant: false });
    };

    this._onPointerUp = e => {
      if (!this.scrubbing) return;
      this.scrubbing = false;
      this._lastScrubIdx = -1;
      try { this.trackEl.releasePointerCapture(e.pointerId); } catch {}
      setTimeout(() => { this.skipNextClick = false; }, 0);
      const r = this.trackEl.getBoundingClientRect();
      if (e.clientX < r.left - 8 || e.clientX > r.right + 8 || e.clientY < r.top - 8 || e.clientY > r.bottom + 8) {
        this._clearHover();
      }
    };

    this._onClick = e => {
      const btn = e.target && e.target.closest ? e.target.closest('.v2-sr-dot') : null;
      if (!btn) return;
      if (this.skipNextClick) {
        this.skipNextClick = false;
        return;
      }
      const idx = Number(btn.dataset.srIdx);
      if (Number.isInteger(idx) && idx >= 0) {
        this._jumpToDot(idx, { instant: false });
        if (typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(hover: none)').matches) {
          this._clearHover();
        }
      }
    };

    this._onFocusIn = e => {
      const btn = e.target && e.target.closest ? e.target.closest('.v2-sr-dot') : null;
      if (!btn) return;
      const idx = Number(btn.dataset.srIdx);
      if (Number.isInteger(idx) && idx >= 0) this._setHover(idx, true);
    };

    this._onFocusOut = e => {
      if (this.railEl && e.relatedTarget && this.railEl.contains(e.relatedTarget)) return;
      this._clearHover();
    };

    this.trackEl.addEventListener('pointermove', this._onPointerMove);
    this.trackEl.addEventListener('pointerleave', this._onPointerLeave);
    this.trackEl.addEventListener('pointerdown', this._onPointerDown);
    this.trackEl.addEventListener('pointerup', this._onPointerUp);
    this.trackEl.addEventListener('pointercancel', this._onPointerUp);
    this.trackEl.addEventListener('click', this._onClick);
    this.trackEl.addEventListener('focusin', this._onFocusIn);
    this.trackEl.addEventListener('focusout', this._onFocusOut);
  }

  _setHover(dotIdx, showTip) {
    if (dotIdx < 0 || dotIdx >= this.dots.length) return;
    if (this.hoverDotIdx !== dotIdx) {
      const prevBtn = this.hoverDotIdx >= 0 ? this.trackEl.children[this.hoverDotIdx] : null;
      if (prevBtn) prevBtn.classList.remove('is-hover');
      this.hoverDotIdx = dotIdx;
      const btn = this.trackEl.children[dotIdx];
      if (btn) btn.classList.add('is-hover');
      if (showTip) this._paintTip(dotIdx);
    } else if (showTip && this.tipEl.hidden) {
      this._paintTip(dotIdx);
    }
    if (showTip) this._positionTip(dotIdx);
  }

  _clearHover() {
    if (this.hoverDotIdx >= 0) {
      const prevBtn = this.trackEl.children[this.hoverDotIdx];
      if (prevBtn) prevBtn.classList.remove('is-hover');
      this.hoverDotIdx = -1;
    }
    this.tipEl.hidden = true;
  }

  _paintTip(dotIdx) {
    const d = this.dots[dotIdx];
    if (!d || !d.item) return;
    const it = d.item;
    const total = this.items.length;
    const stepLbl = d.rangeStart !== d.rangeEnd
      ? `${d.rangeStart}–${d.rangeEnd} / ${total}`
      : `${it.turnNum} / ${total}`;
    const meta = [];
    if (it.isRunning) meta.push('working…');
    else if (it.hasApproval) meta.push('waiting for OK');
    else if (it.isFailed) meta.push('failed');
    if (it.isMulti) meta.push('multi-model');
    if (it.stepCount > 0) meta.push(`${it.stepCount} ${it.stepCount === 1 ? 'step' : 'steps'}`);
    const tStr = formatRailTime(it.timestamp);
    if (tStr) meta.push(tStr);

    this.tipEl.innerHTML = `
      <div class="v2-sr-tip-hdr">
        <span class="v2-sr-tip-num">${esc(stepLbl)}</span>
        ${meta.length ? `<span class="v2-sr-tip-meta">${esc(meta.join(' · '))}</span>` : ''}
      </div>
      <div class="v2-sr-tip-main">${esc(it.userPreview)}</div>
      ${it.replyPreview ? `<div class="v2-sr-tip-reply">${esc(it.replyPreview)}</div>` : ''}
    `;
    this.tipEl.hidden = false;
  }

  _positionTip(dotIdx) {
    if (!this.railEl || this.tipEl.hidden) return;
    const btn = this.trackEl.children[dotIdx];
    if (!btn) return;
    const railRect = this.railEl.getBoundingClientRect();
    const btnRect = btn.getBoundingClientRect();
    const tipH = this.tipEl.offsetHeight || 54;
    const centerInRail = (btnRect.top + btnRect.height * 0.5) - railRect.top;
    const maxTop = Math.max(4, railRect.height - tipH - 4);
    const top = Math.max(4, Math.min(maxTop, Math.round(centerInRail - tipH * 0.5)));
    this.tipEl.style.top = `${top}px`;
  }

  _jumpToDot(dotIdx, { instant = false } = {}) {
    const d = this.dots[dotIdx];
    if (!d || !d.item) return;
    const it = d.item;
    const rowEl = ensureRowVisibleInTimeline(this.listEl, it.key);
    if (!rowEl || !this.scrollEl) return;
    const isLast = dotIdx === this.dots.length - 1;
    if (typeof this.onJump === 'function') {
      this.onJump({ item: it, rowEl, isLast, instant });
    } else {
      const sc = this.scrollEl;
      const targetTop = Math.max(0, rowEl.getBoundingClientRect().top - sc.getBoundingClientRect().top + sc.scrollTop - 16);
      sc.scrollTo({ top: targetTop, behavior: instant ? 'auto' : 'smooth' });
    }
    this._setActiveDot(dotIdx);
    this._pulseRow(rowEl);
  }

  _pulseRow(rowEl) {
    if (!rowEl || !this.listEl) return;
    clearTimeout(this.jumpPulseTimer);
    for (const prev of this.listEl.querySelectorAll('.v2-jump-highlight')) {
      prev.classList.remove('v2-jump-highlight');
    }
    rowEl.classList.add('v2-jump-highlight');
    this.jumpPulseTimer = setTimeout(() => {
      if (rowEl.isConnected) rowEl.classList.remove('v2-jump-highlight');
    }, 900);
  }

  _setActiveDot(dotIdx) {
    if (dotIdx === this.activeDotIdx) return;
    const prev = this.activeDotIdx >= 0 ? this.trackEl.children[this.activeDotIdx] : null;
    if (prev) {
      prev.classList.remove('is-active');
      prev.removeAttribute('aria-current');
    }
    this.activeDotIdx = dotIdx;
    const next = dotIdx >= 0 ? this.trackEl.children[dotIdx] : null;
    if (next) {
      next.classList.add('is-active');
      next.setAttribute('aria-current', 'location');
    }
  }

  _renderDots(force = false) {
    if (!this.railEl) return;
    if (this.items.length < 2) {
      this.railEl.hidden = true;
      if (this.stageEl) this.stageEl.classList.remove('has-step-rail');
      this._clearHover();
      this.dots = [];
      this.activeDotIdx = -1;
      this.lastSig = '';
      return;
    }
    this.railEl.hidden = false;
    if (this.stageEl) this.stageEl.classList.add('has-step-rail');
    const availH = Math.max(180, Math.min(480, Math.round(this.railEl.clientHeight || 420)));
    this._lastAvailH = availH;
    const maxDots = Math.max(12, Math.floor(availH / 8));
    const sampled = sampleStepRailItems(this.items, maxDots);
    const compact = sampled.length > 36;
    const sig = `${sampled.length}|${compact ? 1 : 0}|` + sampled.map(d => {
      const it = d.item;
      return `${it.key}:${it.kind}:${it.isRunning ? 1 : 0}:${it.hasApproval ? 1 : 0}:${it.isFailed ? 1 : 0}:${it.stepCount}:${it.userPreview.slice(0, 24)}:${it.replyPreview.slice(0, 24)}`;
    }).join('|');
    if (!force && sig === this.lastSig) {
      this.dots = sampled;
      return;
    }
    this.lastSig = sig;
    this.dots = sampled;
    this.activeDotIdx = -1;
    this.hoverDotIdx = -1;
    this.tipEl.hidden = true;
    this.trackEl.classList.toggle('is-compact', compact);
    this.trackEl.innerHTML = sampled.map((d, idx) => {
      const it = d.item;
      const cls = [
        'v2-sr-dot',
        it.kind === 'compact' ? 'is-compact-mark' : '',
        it.isRunning ? 'is-running' : '',
        it.hasApproval ? 'is-approval' : '',
        it.isFailed ? 'is-failed' : '',
      ].filter(Boolean).join(' ');
      const label = `Step ${it.turnNum} of ${this.items.length}: ${it.userPreview.slice(0, 60)}`;
      return `<button type="button" class="${cls}" role="listitem" data-sr-idx="${idx}" data-sr-key="${esc(it.key)}" aria-label="${esc(label)}"><span class="v2-sr-pip" aria-hidden="true"></span></button>`;
    }).join('');
    this.syncActive();
  }

  update(store, allRows) {
    if (this.disposed || !this.railEl) return;
    this.items = extractStepRailItems(store, allRows);
    this.rowKeyToItemIdx.clear();
    for (const it of this.items) {
      for (const rk of it.rowKeys) this.rowKeyToItemIdx.set(rk, it.index);
    }
    this._renderDots(false);
    this.scheduleSyncActive();
  }

  scheduleSyncActive() {
    if (this.disposed || this.activeRaf || !this.railEl || this.railEl.hidden) return;
    this.activeRaf = requestAnimationFrame(() => {
      this.activeRaf = 0;
      this.syncActive();
    });
  }

  syncActive() {
    if (this.disposed || !this.railEl || this.railEl.hidden || !this.dots.length || !this.scrollEl || !this.listEl) return;
    const sc = this.scrollEl;
    const gap = sc.scrollHeight - sc.scrollTop - sc.clientHeight;
    if (gap <= 24) {
      this._setActiveDot(this.dots.length - 1);
      return;
    }
    const hostRect = sc.getBoundingClientRect();
    const anchorY = hostRect.top + Math.min(180, Math.max(48, hostRect.height * 0.28));
    let matchedItemIdx = -1;
    const rows = this.listEl.children;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const rk = row.dataset && row.dataset.rowKey;
      if (!rk || !this.rowKeyToItemIdx.has(rk)) continue;
      const r = row.getBoundingClientRect();
      if (r.height <= 0) continue;
      if (r.top <= anchorY) {
        matchedItemIdx = this.rowKeyToItemIdx.get(rk);
      } else {
        if (matchedItemIdx < 0) matchedItemIdx = this.rowKeyToItemIdx.get(rk);
        break;
      }
    }
    if (matchedItemIdx < 0) matchedItemIdx = this.items.length - 1;
    let dotIdx = this.dots.findIndex(d => matchedItemIdx >= d.startIdx && matchedItemIdx <= d.endIdx);
    if (dotIdx < 0) dotIdx = this.dots.length - 1;
    this._setActiveDot(dotIdx);
  }

  dispose() {
    this.disposed = true;
    if (this.activeRaf) { cancelAnimationFrame(this.activeRaf); this.activeRaf = 0; }
    clearTimeout(this.jumpPulseTimer);
    if (this._ro) { try { this._ro.disconnect(); } catch {} this._ro = null; }
    if (this.trackEl) {
      this.trackEl.removeEventListener('pointermove', this._onPointerMove);
      this.trackEl.removeEventListener('pointerleave', this._onPointerLeave);
      this.trackEl.removeEventListener('pointerdown', this._onPointerDown);
      this.trackEl.removeEventListener('pointerup', this._onPointerUp);
      this.trackEl.removeEventListener('pointercancel', this._onPointerUp);
      this.trackEl.removeEventListener('click', this._onClick);
      this.trackEl.removeEventListener('focusin', this._onFocusIn);
      this.trackEl.removeEventListener('focusout', this._onFocusOut);
    }
    if (this.stageEl) this.stageEl.classList.remove('has-step-rail');
  }
}
