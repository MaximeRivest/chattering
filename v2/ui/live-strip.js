// Two-state Bottom Live Strip & Glass Wall for Chattering v2 — bringing Classic
// Chattering's calm, zero-jump live monitor (`#liveStrip` + `#lsFull` + `StreamingTool`)
// to ALL 5 harnesses (Pi, Antigravity, Claude Code, Codex, Muse).
//
//   Folded: one quiet pulsing line above the composer:
//     - Active run: `3 steps · ⚙ bash · 6s — <last 70 chars>` + `abort`
//     - Streaming args: `3 steps · ⚙ edit · writing… · 2s — <path>` + `abort`
//     - Waiting for first word: `◌ waiting for the model · 2m05s · no word yet` + `ask again` + `abort`
//     - Waiting on delegated workers: `↳ 2 delegated running · 1 done — waiting for their results`
//   Open: click the line to grow the append-only Glass Wall (`max-height: 65vh`)
//     above the composer, partitioned into collapsible work-phase groups with live
//     thinking, StreamingTool live diffs (with clickable paths), `$ Command` / `Output`
//     cards, and a `⤓ live` jump chip if scrolled up. (File-change summaries live
//     outside the Glass Wall in the conversation timeline so the bottom of the live
//     view always shows what the model is doing right now.)

import { api } from './state.js';
import { esc, renderMarkdown, renderMarkdownBuiltin } from './markdown.js';
import {
  cleanToolName,
  isShellToolName,
  isWriteToolName,
  isPatchToolName,
  cleanToolOutput,
  extractShellCommand,
  extractPrimaryToolPath,
  resolveToolPath,
  shortenDisplayPath,
  summarizeToolArgs,
  formatToolArgsDisplay,
  extractWriteContent,
  parseBlockStreamingArgs,
  formatStreamingProgress,
  buildContextDiffText,
  renderRichDiffHtml,
  linkifyPathsInText,
} from './tool-semantics.js';

export { cleanToolOutput, isShellToolName, extractShellCommand };

export const toolExplainCache = new Map();

export function explainCacheKey(convId, nodeId, callId) {
  return `${convId || ''}|${nodeId || ''}|${callId || ''}`;
}

export function renderToolExplainHtml(entry) {
  if (!entry || !entry.open) return '';
  if (entry.state === 'loading') {
    return `<div class="v2-cmd-explain is-loading">◌ explaining command…</div>`;
  }
  if (entry.state === 'error') {
    return `<div class="v2-cmd-explain is-error">Could not explain command: ${esc(entry.error || 'unknown error')}</div>`;
  }
  const bullets = Array.isArray(entry.details) && entry.details.length
    ? `<ul class="v2-cmd-explain-list">${entry.details.map(d => `<li>${esc(d)}</li>`).join('')}</ul>`
    : '';
  const fx = entry.sideEffects
    ? `<div class="v2-cmd-explain-fx"><span class="v2-cmd-explain-fx-lbl">Effects:</span> ${esc(entry.sideEffects)}</div>`
    : '';
  return `<div class="v2-cmd-explain">${entry.summary ? `<div class="v2-cmd-explain-sum">${esc(entry.summary)}</div>` : ''}${bullets}${fx}</div>`;
}

export async function toggleToolExplain({ convId, nodeId, callId, command = '', onChange = null }) {
  const key = explainCacheKey(convId, nodeId, callId);
  const prev = toolExplainCache.get(key);
  if (prev && prev.state === 'done') {
    prev.open = !prev.open;
    if (onChange) onChange();
    return prev;
  }
  if (prev && prev.state === 'loading') return prev;
  const entry = { state: 'loading', open: true, summary: '', details: [], sideEffects: '', error: '' };
  toolExplainCache.set(key, entry);
  if (onChange) onChange();
  try {
    const res = await api(`/api/v2/conversations/${encodeURIComponent(convId)}/explain-tool`, {
      method: 'POST',
      body: { nodeId, callId, command },
    });
    entry.state = 'done';
    entry.summary = res.summary || '';
    entry.details = Array.isArray(res.details) ? res.details : [];
    entry.sideEffects = res.sideEffects || '';
  } catch (err) {
    entry.state = 'error';
    entry.error = (err && err.message) ? err.message : String(err || 'error');
  }
  if (onChange) onChange();
  return entry;
}

const DEFAULT_ASK_AGAIN_MS = 90 * 1000;

function askAgainThresholdMs() {
  return typeof window !== 'undefined' && Number(window.__chatteringV2AskAgainMs) > 0
    ? Number(window.__chatteringV2AskAgainMs)
    : DEFAULT_ASK_AGAIN_MS;
}

function fmtElapsed(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return s + 's';
  return Math.floor(s / 60) + 'm' + String(s % 60).padStart(2, '0') + 's';
}

function setLiveText(el, str) {
  if (!el) return;
  if (el._t === str) return;
  el._t = str;
  el.textContent = str;
}

function setProgrammaticOpen(det, desiredOpen) {
  if (!det || det.open === desiredOpen) return;
  det._progOpen = desiredOpen;
  det.open = desiredOpen;
}

function isEinkMode() {
  if (typeof document === 'undefined') return false;
  const r = document.documentElement;
  return r.dataset.theme === 'eink' || r.dataset.themeMode === 'binary';
}

function extractRawArgs(b) {
  if (typeof b.rawArgs === 'string' && b.rawArgs) return b.rawArgs;
  if (b.args && typeof b.args === 'object' && Object.keys(b.args).length) {
    try { return JSON.stringify(b.args, null, 2); } catch {}
  }
  return typeof b.args === 'string' ? b.args : '';
}

// When this step's current phase began: running time once it runs, writing
// time (from the coordinator's `argsStartedAt`) while the model writes it.
function toolStartMs(b, fallbackMs, toolStartMap) {
  const key = b.callId || b.name || '';
  const preparing = !b.done && (b.phase === 'args' || b.phase === 'ready');
  const stamp = preparing ? b.argsStartedAt : b.startedAt;
  if (stamp) {
    const parsed = typeof stamp === 'number' ? stamp : Date.parse(stamp);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  if (!toolStartMap.has(key)) toolStartMap.set(key, fallbackMs || Date.now());
  return toolStartMap.get(key);
}

function formatLiveSnippet(raw, isMarkdown = false, maxLen = 72) {
  let s = cleanToolOutput(raw);
  if (isMarkdown) {
    // Work on a bounded tail so long streaming answers stay O(1).
    if (s.length > 400) s = s.slice(-400);
    s = s
      .replace(/^[ \t]*(?:`{3,}|~{3,})\S*[ \t]*$/gm, ' ')
      .replace(/\[([^\]]+)\]\([^)\s]+\)/g, '$1')
      .replace(/^[ \t]*#{1,6}\s+/gm, '')
      .replace(/^[ \t]*>\s?/gm, '')
      .replace(/\*\*|__|~~/g, '')
      .replace(/`+/g, '');
  }
  s = s.replace(/\s+/g, ' ').trim();
  if (s.length <= maxLen) return s;
  const cut = s.length - maxLen;
  let tail = s.slice(cut);
  // Avoid starting the tail slice mid-word.
  if (cut > 0 && !/\s/.test(s[cut - 1])) {
    const sp = tail.indexOf(' ');
    if (sp > 0 && sp < 24) tail = tail.slice(sp + 1);
  }
  return tail.trim();
}

function fmtCharLen(n) {
  const num = Number(n || 0);
  if (num >= 1000) return (num / 1000).toFixed(num >= 10000 ? 0 : 1).replace(/\.0$/, '') + 'k chars';
  return `${Math.max(0, Math.round(num))} chars`;
}

function computeQuietMs(node, now, activity) {
  const actDelta = (activity && Number.isFinite(activity.lastDeltaAt)) ? activity.lastDeltaAt : 0;
  const updMs = node && node.updatedAt ? Date.parse(node.updatedAt) : 0;
  const knownLast = Math.max(actDelta, Number.isFinite(updMs) ? updMs : 0);
  if (knownLast > 0) return Math.max(0, now - knownLast);
  return 0;
}

// Harnesses that hand Chattering a step only once the model has finished
// writing it, so a long file or command shows up all at once: Antigravity
// (Google's server sends tool calls whole), Codex and Muse (their app
// protocols do not pass on the arguments while they stream).
const WHOLE_STEP_HARNESSES = { agy: 'Antigravity', codex: 'Codex', muse: 'Muse' };

export function wholeStepHarness(node) {
  return (node && WHOLE_STEP_HARNESSES[node.agentId]) || '';
}

function formatBufferingLabel(ms, activity, now, node = null) {
  if (activity && activity.phase === 'request') {
    const reqMs = Number.isFinite(activity.phaseSince) ? Math.max(0, now - activity.phaseSince) : ms;
    return `◌ waiting for the model · ${fmtElapsed(reqMs)}`;
  }
  const whole = wholeStepHarness(node) ? ' · shown when complete' : '';
  const alive = activity && activity.keepaliveCount > 0 ? ' · connection alive' : '';
  return `◌ writing next step · ${fmtElapsed(ms)}${whole}${alive}`;
}

// One plain sentence for the Glass Wall while nothing streams.
export function describeQuietWait({ node, activity, now, quietMs, waitMs, blocksCount }) {
  const whole = wholeStepHarness(node);
  if (activity && activity.phase === 'request') {
    const reqMs = Number.isFinite(activity.phaseSince) ? Math.max(0, now - activity.phaseSince) : (blocksCount ? quietMs : waitMs);
    return `Waiting for the model to answer · ${fmtElapsed(reqMs)}`;
  }
  const elapsed = fmtElapsed(blocksCount ? quietMs : waitMs);
  const alive = activity && activity.keepaliveCount > 0 ? ' The connection is alive.' : '';
  if (!blocksCount && !(activity && (activity.phase === 'buffering' || activity.keepaliveCount > 0))) {
    return `Waiting for the model · ${elapsed}`;
  }
  if (whole) {
    return `The model is writing its next step · ${elapsed}. ${whole} sends a step only once it is complete, so it appears all at once.${alive}`;
  }
  return `The model is working on its next step · ${elapsed}.${alive}`;
}

export function summarizeRunningNode(node, now, toolStartMap, activity = null) {
  const blocks = Array.isArray(node.blocks) ? node.blocks : [];
  const startedMs = node.createdAt ? Date.parse(node.createdAt) : now;
  const waitMs = Number.isFinite(startedMs) ? Math.max(0, now - startedMs) : 0;
  const quietMs = computeQuietMs(node, now, activity);
  const isWireBuffering = Boolean(activity && (activity.phase === 'request' || activity.phase === 'buffering' || activity.keepaliveCount > 0));

  let doneSteps = 0;
  let activeTool = null;
  const backgroundTools = [];
  let activeSubagent = null;
  let latestStream = null;
  const thinkingIndices = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (!b) continue;
    if (b.kind === 'tool') {
      if (b.done) doneSteps++;
      else if (b.phase === 'background') backgroundTools.push(b);
      else activeTool = b;
      if (Array.isArray(b.subagents)) {
        for (const s of b.subagents) {
          if (s && s.status === 'running') activeSubagent = s;
        }
      }
    } else if (b.kind === 'thinking' && b.text && b.text.trim()) {
      thinkingIndices.push(i);
      latestStream = { kind: 'thinking', block: b, idx: i };
    } else if (b.kind === 'text' && b.text && b.text.trim()) {
      latestStream = { kind: 'text', block: b, idx: i };
    }
  }
  const bgTool = backgroundTools.length ? backgroundTools[backgroundTools.length - 1] : null;
  const latest = blocks[blocks.length - 1];
  const latestIsDoneTool = Boolean(latest && latest.kind === 'tool' && latest.done);
  const modelIsIdle = Boolean(activity && activity.phase === 'idle');
  const waitingOnBackground = Boolean(
    bgTool
    && !activeTool
    && !activeSubagent
    && !isWireBuffering
    && (
      modelIsIdle
      || !latestStream
      || (latestIsDoneTool && quietMs >= 1500)
      || (latestStream && quietMs >= 2000)
    )
  );
  // Every thinking block that is no longer the active trailing phase counts as a completed step.
  const activeThinkingIdx = (!activeTool && !activeSubagent && !waitingOnBackground && !latestIsDoneTool && latestStream && latestStream.kind === 'thinking')
    ? latestStream.idx
    : -1;
  for (const tIdx of thinkingIndices) {
    if (tIdx !== activeThinkingIdx) doneSteps++;
  }

  let nowStr = '';
  let water = '';
  let waterIsMarkdown = false;
  let waitingFirstWord = false;
  let askAgainDue = false;

  if (latest?.kind === 'retry') {
    nowStr = latest.text;
  } else if (activeTool) {
    const t0 = toolStartMs(activeTool, now, toolStartMap);
    const elap = fmtElapsed(Math.max(0, now - t0));
    const nm = cleanToolName(activeTool.name);
    const isPreparing = activeTool.phase === 'args' || activeTool.phase === 'ready';
    const parsed = isPreparing ? parseBlockStreamingArgs(activeTool) : null;
    const prog = isPreparing ? formatStreamingProgress(parsed, (activeTool.rawArgs || '').length) : '';
    nowStr = isPreparing
      ? `⚙ ${nm} · ${activeTool.phase === 'ready' ? 'ready to run' : 'writing…'}${prog ? ' · ' + prog : ''} · ${elap}`
      : `⚙ ${nm} · ${elap}`;
    water = activeTool.output
      || (parsed && parsed.tailText)
      || activeTool.summary
      || summarizeToolArgs(activeTool, '')
      || extractRawArgs(activeTool);
  } else if (activeSubagent) {
    const sc = Number(activeSubagent.stepCount || (Array.isArray(activeSubagent.steps) ? activeSubagent.steps.length : 0));
    const stepPart = sc > 0 ? ` · ${sc} ${sc === 1 ? 'step' : 'steps'}` : '';
    const modelPart = activeSubagent.model ? ` (${activeSubagent.model})` : '';
    nowStr = `⇄ ${activeSubagent.title || activeSubagent.role || 'Subagent'}${modelPart}${stepPart}`;
    const latestStep = Array.isArray(activeSubagent.steps) && activeSubagent.steps.length
      ? activeSubagent.steps[activeSubagent.steps.length - 1]
      : '';
    water = String(activeSubagent.summary || activeSubagent.text || latestStep || 'running in background…');
    waterIsMarkdown = true;
  } else if (waitingOnBackground && bgTool) {
    const t0 = toolStartMs(bgTool, now, toolStartMap);
    const elap = fmtElapsed(Math.max(0, now - t0));
    const nm = cleanToolName(bgTool.name);
    const bgCount = backgroundTools.length > 1 ? ` (${backgroundTools.length})` : '';
    nowStr = `⚙ ${nm} · in background${bgCount} · ${elap}`;
    water = bgTool.output
      || bgTool.summary
      || summarizeToolArgs(bgTool, '')
      || extractRawArgs(bgTool);
  } else if (latestIsDoneTool) {
    if ((activity && activity.phase === 'request') || (isWireBuffering && quietMs >= 1500) || quietMs >= 5000) {
      nowStr = formatBufferingLabel(quietMs, activity, now, node);
    } else {
      nowStr = '◌ thinking…';
    }
  } else if (latestStream && latestStream.kind === 'thinking') {
    if ((isWireBuffering && quietMs >= 2500) || quietMs >= 6000) {
      nowStr = formatBufferingLabel(quietMs, activity, now, node);
    } else {
      nowStr = `◌ thinking · ${fmtCharLen(latestStream.block.text.length)}`;
    }
    water = latestStream.block.text;
    waterIsMarkdown = true;
  } else if (latestStream && latestStream.kind === 'text') {
    if ((isWireBuffering && quietMs >= 2500) || quietMs >= 6000) {
      nowStr = formatBufferingLabel(quietMs, activity, now, node);
    } else {
      nowStr = `█ writing · ${fmtCharLen(latestStream.block.text.length)}`;
    }
    water = latestStream.block.text;
    waterIsMarkdown = true;
  } else if (doneSteps > 0) {
    if ((activity && activity.phase === 'request') || (isWireBuffering && quietMs >= 1500) || quietMs >= 5000) {
      nowStr = formatBufferingLabel(quietMs, activity, now, node);
    } else {
      nowStr = '◌ thinking…';
    }
  } else {
    waitingFirstWord = true;
    askAgainDue = waitMs >= askAgainThresholdMs();
    if (activity && activity.phase === 'request') {
      const reqMs = Number.isFinite(activity.phaseSince) ? Math.max(0, now - activity.phaseSince) : waitMs;
      nowStr = `◌ waiting for the model · ${fmtElapsed(reqMs)}${askAgainDue ? ' · no word yet' : ''}`;
    } else if (activity && (activity.phase === 'buffering' || activity.keepaliveCount > 0) && (waitMs >= 2500 || activity.keepaliveCount > 0)) {
      const alive = activity.keepaliveCount > 0 ? ' · connection alive' : '';
      nowStr = `◌ waiting for the first word · ${fmtElapsed(waitMs)}${alive}${askAgainDue ? ' · no word yet' : ''}`;
    } else {
      nowStr = `◌ waiting for the model · ${fmtElapsed(waitMs)}${askAgainDue ? ' · no word yet' : ''}`;
    }
  }

  if (water) {
    water = formatLiveSnippet(water, waterIsMarkdown, 72);
  }

  const prefix = doneSteps > 0 ? `${doneSteps} ${doneSteps === 1 ? 'step' : 'steps'} · ` : '';
  const summaryText = prefix + nowStr + (water ? ` — ${water}` : '');

  return { summaryText, waitingFirstWord, askAgainDue, stepCount: blocks.length };
}

function pathButtonHtml(rawPath, cwd) {
  const abs = resolveToolPath(rawPath, cwd);
  const label = shortenDisplayPath(rawPath, cwd) || rawPath;
  if (!abs) return `<span>${esc(label)}</span>`;
  return `<button type="button" class="st-path-btn" data-transcript-path="${esc(abs)}" title="${esc(abs)}">${esc(label)}</button>`;
}

function renderFallbackToolPreview(previewEl, b, cwd) {
  const args = (b.args && typeof b.args === 'object') ? b.args : {};
  const nm = cleanToolName(b.name);
  const raw = extractRawArgs(b);
  const phase = b.done ? 'done' : (b.phase || 'running');
  const isPreparing = phase === 'args' || phase === 'ready';
  const parsed = isPreparing ? parseBlockStreamingArgs(b) : null;
  const isShell = isShellToolName(nm) || Boolean(args.command || args.CommandLine || args.cmd || (parsed && parsed.kind === 'shell'));

  if (isShell) {
    const cmd = extractShellCommand(b);
    const status = b.done ? (b.isError ? 'Failed' : 'Finished') : (isPreparing ? (phase === 'ready' ? 'Ready to run' : 'Being written…') : (phase === 'background' ? 'Running in background…' : 'Running…'));
    previewEl.className = 'st-preview st-shell';
    const sig = `bash:${status}:${cmd}:${raw.length}`;
    if (previewEl._sig !== sig) {
      previewEl._sig = sig;
      const existingPre = previewEl.querySelector(':scope > .st-parts pre.st-old');
      if (existingPre && previewEl._kind === 'bash') {
        setLiveText(previewEl.querySelector(':scope > .st-title'), `Shell command · ${status}`);
        setLiveText(existingPre, cmd || (isPreparing ? '…' : ''));
        const rawPre = previewEl.querySelector(':scope > details.st-raw pre.ls-args');
        if (rawPre) setLiveText(rawPre, raw);
      } else {
        previewEl._kind = 'bash';
        previewEl.innerHTML = `
          <div class="st-title">Shell command · ${esc(status)}</div>
          <div class="st-parts"><section><div class="st-label">$ Command${isPreparing ? ' · ● streaming' : ''}</div><pre class="st-old">${esc(cmd || (isPreparing ? '…' : ''))}</pre></section></div>
          ${raw ? `<details class="st-raw"><summary>Raw arguments</summary><pre class="ls-args">${esc(raw)}</pre></details>` : ''}
        `;
      }
    }
    return true;
  }

  const primaryPath = extractPrimaryToolPath(b);
  const status = b.done
    ? (b.isError ? 'Failed' : 'Applied')
    : (isPreparing ? (phase === 'ready' ? 'Ready to run' : 'Being written…') : (phase === 'background' ? 'Running in background…' : 'Applying…'));

  // Codex / multi-file apply_patch
  if (isPatchToolName(nm) && Array.isArray(args.changes) && args.changes.length) {
    previewEl.className = 'st-preview';
    const changesSig = args.changes.map(c => `${c?.path || ''}:${String(c?.diff || c?.patch || '').length}`).join('|');
    const sig = `patch:${status}:${args.changes.length}:${changesSig}:${raw.length}:${String(b.diff || '').length}`;
    if (previewEl._sig !== sig) {
      previewEl._sig = sig;
      previewEl._kind = 'patch';
      const sections = args.changes.slice(0, 8).map(ch => {
        const p = ch && (ch.path || ch.file_path || ch.file || ch.new_path || ch.old_path) || 'file';
        const diff = (typeof ch.diff === 'string' && ch.diff) || (typeof ch.patch === 'string' && ch.patch) || (args.changes.length === 1 && typeof b.diff === 'string' ? b.diff : '');
        const body = diff
          ? renderRichDiffHtml(diff, 220)
          : (ch.oldText != null || ch.newText != null)
            ? renderRichDiffHtml(buildContextDiffText(ch.oldText || '', ch.newText || '', 3, 220), 220)
            : '';
        return `<section><div class="st-label">${pathButtonHtml(p, cwd)}</div>${body || '<div class="st-note">Patched</div>'}</section>`;
      }).join('');
      previewEl.innerHTML = `
        <div class="st-title">Patching ${args.changes.length} ${args.changes.length === 1 ? 'file' : 'files'} · ${esc(status)}</div>
        <div class="st-parts">${sections}</div>
        ${raw ? `<details class="st-raw"><summary>Raw arguments</summary><pre class="ls-args">${esc(raw)}</pre></details>` : ''}
      `;
    }
    return false;
  }

  // Edit / precomputed unified diff
  const oldStr = args.oldText ?? args.old_string ?? args.Target ?? args.TargetContent ?? null;
  const newStr = args.newText ?? args.new_string ?? args.Replacement ?? args.ReplacementContent ?? null;
  let diffText = typeof b.diff === 'string' && b.diff.trim() ? b.diff : '';
  if (!diffText && typeof oldStr === 'string' && typeof newStr === 'string') {
    diffText = buildContextDiffText(oldStr, newStr, 3, 240);
  } else if (!diffText && Array.isArray(args.edits) && args.edits.length) {
    diffText = args.edits.slice(0, 8).map(e => buildContextDiffText(
      String((e && (e.oldText ?? e.old_string ?? e.Target ?? e.TargetContent)) || ''),
      String((e && (e.newText ?? e.new_string ?? e.Replacement ?? e.ReplacementContent)) || ''),
      2, 60
    )).filter(Boolean).join('\n@@ edit @@\n');
  } else if (!diffText && Array.isArray(args.ReplacementChunks) && args.ReplacementChunks.length) {
    diffText = args.ReplacementChunks.slice(0, 8).map(e => buildContextDiffText(
      String((e && (e.TargetContent ?? e.Target ?? e.oldText)) || ''),
      String((e && (e.ReplacementContent ?? e.Replacement ?? e.newText)) || ''),
      2, 60
    )).filter(Boolean).join('\n@@ edit @@\n');
  }
  if (diffText) {
    previewEl.className = 'st-preview';
    const sig = `edit:${status}:${primaryPath}:${diffText.length}`;
    if (previewEl._sig !== sig) {
      previewEl._sig = sig;
      previewEl._kind = 'edit';
      const verb = isWriteToolName(nm) ? 'Writing' : 'Editing';
      previewEl.innerHTML = `
        <div class="st-title">${verb} ${primaryPath ? pathButtonHtml(primaryPath, cwd) : 'file'} · ${esc(status)}</div>
        <div class="st-parts"><section><div class="st-label">Diff</div><div class="st-diff-wrap">${renderRichDiffHtml(diffText, 240)}</div></section></div>
        ${raw ? `<details class="st-raw"><summary>Raw arguments</summary><pre class="ls-args">${esc(raw)}</pre></details>` : ''}
      `;
    }
    return false;
  }

  // Streaming incremental edit (when full diff isn't ready yet, e.g. standalone v2 without StreamingTool)
  if (isPreparing && parsed && parsed.edits.length) {
    previewEl.className = 'st-preview';
    const editSig = parsed.edits.map(e => `${e.old.length}:${e.new.length}:${e.activeField}`).join(',');
    const sig = `stream-edit:${status}:${primaryPath}:${editSig}:${raw.length}`;
    if (previewEl._sig !== sig) {
      previewEl._sig = sig;
      previewEl._kind = 'stream-edit';
      const chunksHtml = parsed.edits.slice(-4).map((e, idx) => {
        const hdr = parsed.edits.length > 1 ? `<div class="st-label">Edit ${idx + 1}</div>` : '';
        const oldHtml = e.hasOld
          ? `<section><div class="st-label">− Before${e.activeField === 'old' ? ' · ● streaming' : ''}</div><pre class="st-old">${esc(e.old.length > 6000 ? '…\n' + e.old.slice(-6000) : e.old)}</pre></section>`
          : '';
        const newHtml = e.hasNew
          ? `<section><div class="st-label">+ After${e.activeField === 'new' ? ' · ● streaming' : ''}</div><pre class="st-new">${esc(e.new.length > 6000 ? '…\n' + e.new.slice(-6000) : e.new)}</pre></section>`
          : '';
        return `${hdr}${oldHtml}${newHtml}`;
      }).join('');
      previewEl.innerHTML = `
        <div class="st-title">Editing ${primaryPath ? pathButtonHtml(primaryPath, cwd) : 'file'} · ${esc(status)}</div>
        <div class="st-parts">${chunksHtml}</div>
        ${raw ? `<details class="st-raw"><summary>Raw arguments</summary><pre class="ls-args">${esc(raw)}</pre></details>` : ''}
      `;
    }
    return false;
  }

  // Whole-file write (show tail while streaming so user sees active code being generated)
  const writeContent = (isWriteToolName(nm) || (parsed && parsed.kind === 'write')) ? extractWriteContent(b) : null;
  if (typeof writeContent === 'string' && (writeContent.length > 0 || primaryPath)) {
    previewEl.className = 'st-preview';
    const lines = writeContent ? writeContent.split('\n') : [];
    const clipped = isPreparing
      ? (lines.length > 120 ? `… (${lines.length - 120} earlier lines)\n` + lines.slice(-120).join('\n') : lines.join('\n'))
      : (lines.slice(0, 120).join('\n') + (lines.length > 120 ? `\n… (${lines.length - 120} more lines)` : ''));
    const sig = `write:${status}:${primaryPath}:${isPreparing ? 1 : 0}:${writeContent.length}`;
    if (previewEl._sig !== sig) {
      previewEl._sig = sig;
      const existingPre = previewEl.querySelector(':scope > .st-parts pre.st-new');
      if (existingPre && previewEl._kind === 'write' && previewEl._writePath === primaryPath) {
        const titleEl = previewEl.querySelector(':scope > .st-title');
        if (titleEl) {
          titleEl.innerHTML = `Writing ${primaryPath ? pathButtonHtml(primaryPath, cwd) : 'file'} · ${esc(status)} (${lines.length} ${lines.length === 1 ? 'line' : 'lines'})`;
        }
        const lblEl = previewEl.querySelector(':scope > .st-parts .st-label');
        if (lblEl) setLiveText(lblEl, isPreparing ? 'Content · ● streaming' : 'Content');
        const pin = existingPre.scrollHeight - existingPre.scrollTop - existingPre.clientHeight < 28;
        setLiveText(existingPre, clipped);
        if (pin && isPreparing) existingPre.scrollTop = existingPre.scrollHeight;
        const rawPre = previewEl.querySelector(':scope > details.st-raw pre.ls-args');
        if (rawPre) setLiveText(rawPre, raw);
      } else {
        previewEl._kind = 'write';
        previewEl._writePath = primaryPath;
        previewEl.innerHTML = `
          <div class="st-title">Writing ${primaryPath ? pathButtonHtml(primaryPath, cwd) : 'file'} · ${esc(status)} (${lines.length} ${lines.length === 1 ? 'line' : 'lines'})</div>
          ${clipped ? `<div class="st-parts"><section><div class="st-label">${isPreparing ? 'Content · ● streaming' : 'Content'}</div><pre class="st-new">${esc(clipped)}</pre></section></div>` : ''}
          ${raw ? `<details class="st-raw"><summary>Raw arguments</summary><pre class="ls-args">${esc(raw)}</pre></details>` : ''}
        `;
        if (isPreparing) {
          const pre = previewEl.querySelector(':scope > .st-parts pre.st-new');
          if (pre) pre.scrollTop = pre.scrollHeight;
        }
      }
    }
    return false;
  }

  // Read / Search / Other tools
  previewEl.className = 'st-preview';
  const sum = summarizeToolArgs(b, cwd);
  const doneLbl = b.done ? (b.isError ? 'Failed' : 'Done') : (isPreparing ? (phase === 'ready' ? 'Ready to run' : 'Being written…') : (phase === 'background' ? 'In background' : 'Running…'));
  const displayArgs = formatToolArgsDisplay(b, { maxChars: 12000 }) || raw;
  const sig = `other:${doneLbl}:${primaryPath}:${sum}:${displayArgs.length}`;
  if (previewEl._sig !== sig) {
    previewEl._sig = sig;
    previewEl._kind = 'other';
    const titleInner = primaryPath
      ? `${esc(nm)} · ${pathButtonHtml(primaryPath, cwd)} · ${esc(doneLbl)}`
      : `${esc(nm)}${sum ? ` · ${esc(sum)}` : ''} · ${esc(doneLbl)}`;
    previewEl.innerHTML = `
      <div class="st-title">${titleInner}</div>
      ${displayArgs ? `<details class="st-raw"><summary>Arguments</summary><pre class="ls-args">${linkifyPathsInText(displayArgs, cwd)}</pre></details>` : ''}
    `;
  }
  return false;
}

function partitionGlassWallUnits(blocks) {
  const units = [];
  let curWork = null;
  let workIdx = 0;
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (!b) continue;
    if (b.kind === 'thinking' && !b.text) continue;
    if (b.kind === 'text') {
      if (!String(b.text || '').trim()) continue;
      curWork = null;
      units.push({ kind: 'text', key: `text:${i}`, block: b, blockIdx: i });
    } else if (b.kind === 'tool' || b.kind === 'thinking') {
      if (!curWork) {
        curWork = { kind: 'work', key: `work:${workIdx++}`, items: [] };
        units.push(curWork);
      }
      curWork.items.push({ block: b, blockIdx: i });
    }
  }
  return units;
}

export class LiveStripController {
  constructor(hostEl, store, {
    getDelegations = null,
    onJumpToDelegation = null,
    onOpenPath = null,
    getConvKey = null,
    onToast = null,
  } = {}) {
    this.hostEl = hostEl;
    this.store = store;
    this.getDelegations = getDelegations;
    this.onJumpToDelegation = onJumpToDelegation;
    this.onOpenPath = onOpenPath;
    this.getConvKey = getConvKey;
    this.onToast = onToast || (() => {});

    this.open = false;
    this.convId = null;
    this.frozenNodeId = null;
    this.lastRunNodeId = null;
    this.toolStarts = new Map();
    this._localGroupFolds = new Map(); // groupKey -> boolean
    this._localBlockFolds = new Map(); // blkKey -> boolean
    this._userScrolledUp = false;
    this._lastScrollTop = 0;
    this._lastPaintAt = 0;

    this._renderShell();
    this._bindEvents();
  }

  _convKey() {
    if (typeof this.getConvKey === 'function') return this.getConvKey() || '';
    return this.store.activeConvId ? `v2:${this.store.activeConvId}` : '';
  }

  _cwd() {
    return (this.store.conversation && this.store.conversation.cwd) || this.store.draftCwd || '';
  }

  _renderShell() {
    this.hostEl.innerHTML = `
      <div class="live-strip v2-live-strip" data-v2-live-strip hidden>
        <div class="ls-full v2-ls-full" data-v2-ls-full hidden>
          <div class="v2-ls-topbar" data-v2-ls-topbar>
            <span class="v2-ls-topbar-title" data-v2-ls-topbar-title>Live stream</span>
            <button type="button" class="v2-ls-close" data-v2-ls-close aria-label="Close live stream" title="Close the live stream (Esc)">×</button>
          </div>
          <div class="ls-blocks ls-flow v2-ls-blocks" data-v2-ls-blocks></div>
          <button type="button" class="ls-livechip v2-ls-livechip" data-v2-ls-chip hidden>⤓ live</button>
        </div>
        <div class="ls-row v2-ls-row">
          <button type="button" class="ls-line v2-ls-line" data-v2-ls-line aria-expanded="false" title="Open the full live stream of this run">
            <span data-v2-ls-sum></span>
          </button>
          <button type="button" class="ls-abort ls-again v2-ls-again" data-v2-ls-again hidden title="No word from the model yet. Ask the same question again on a fresh attempt.">ask again</button>
          <button type="button" class="ls-abort v2-ls-abort" data-v2-ls-abort hidden title="Stop this run. What already landed stays saved.">abort</button>
        </div>
      </div>
    `;
    this.el = {
      root: this.hostEl.querySelector('[data-v2-live-strip]'),
      full: this.hostEl.querySelector('[data-v2-ls-full]'),
      topbar: this.hostEl.querySelector('[data-v2-ls-topbar]'),
      topbarTitle: this.hostEl.querySelector('[data-v2-ls-topbar-title]'),
      closeBtn: this.hostEl.querySelector('[data-v2-ls-close]'),
      blocks: this.hostEl.querySelector('[data-v2-ls-blocks]'),
      chip: this.hostEl.querySelector('[data-v2-ls-chip]'),
      line: this.hostEl.querySelector('[data-v2-ls-line]'),
      sum: this.hostEl.querySelector('[data-v2-ls-sum]'),
      again: this.hostEl.querySelector('[data-v2-ls-again]'),
      abort: this.hostEl.querySelector('[data-v2-ls-abort]'),
    };
  }

  _bindEvents() {
    this.el.blocks.addEventListener('toggle', e => {
      const det = e.target;
      if (!det || det.tagName !== 'DETAILS') return;
      if (det._progOpen !== undefined && det.open === det._progOpen) {
        delete det._progOpen;
        return;
      }
      delete det._progOpen;
      if (det.dataset.lsGroup) {
        this._localGroupFolds.set(det.dataset.lsGroup, det.open);
      } else if (det.dataset.lsThinkKey) {
        this._localBlockFolds.set(det.dataset.lsThinkKey, det.open);
      }
    }, true);

    this.el.blocks.addEventListener('click', async e => {
      // Record user <summary> toggles synchronously so a streaming tick cannot beat
      // the browser's async <details> toggle event and snap it back!
      const sum = e.target && e.target.closest ? e.target.closest('summary') : null;
      if (sum && !e.target.closest('button, a')) {
        const det = sum.parentElement;
        if (det && det.tagName === 'DETAILS') {
          const nextOpen = !det.open;
          delete det._progOpen;
          if (det.dataset.lsGroup) this._localGroupFolds.set(det.dataset.lsGroup, nextOpen);
          else if (det.dataset.lsThinkKey) this._localBlockFolds.set(det.dataset.lsThinkKey, nextOpen);
        }
      }

      const pathBtn = e.target.closest('[data-transcript-path]');
      if (pathBtn && typeof this.onOpenPath === 'function') {
        // Only intercept in standalone mode; embedded mode delegates globally to Classic file menu/Beside.
        if (typeof window === 'undefined' || !window.StepChanges) {
          e.preventDefault();
          e.stopPropagation();
          this.onOpenPath(pathBtn.dataset.transcriptPath || '');
          return;
        }
      }
      const explainBtn = e.target.closest('[data-ls-explain-call]');
      if (explainBtn && this.store.activeConvId) {
        e.stopPropagation();
        const nodeId = explainBtn.dataset.lsExplainNode || '';
        const callId = explainBtn.dataset.lsExplainCall || '';
        const cmd = explainBtn.dataset.lsExplainCmd || '';
        await toggleToolExplain({
          convId: this.store.activeConvId,
          nodeId,
          callId,
          command: cmd,
          onChange: () => this.sync({ force: true }),
        });
        return;
      }
      const copyBtn = e.target.closest('[data-ls-copy-cmd]');
      if (copyBtn) {
        e.stopPropagation();
        const cmd = copyBtn.dataset.lsCopyCmd || '';
        try {
          await navigator.clipboard.writeText(cmd);
          this.onToast('Command copied.');
        } catch {
          this.onToast('Could not copy command.');
        }
        return;
      }
    });

    this.el.blocks.addEventListener('wheel', e => {
      if (e.deltaY < 0) this._userScrolledUp = true;
    }, { passive: true });
    let lsTouchY = null;
    this.el.blocks.addEventListener('touchstart', e => {
      lsTouchY = e.touches && e.touches[0] ? e.touches[0].clientY : null;
    }, { passive: true });
    this.el.blocks.addEventListener('touchmove', e => {
      const y = e.touches && e.touches[0] ? e.touches[0].clientY : null;
      if (lsTouchY != null && y != null && y > lsTouchY + 2) this._userScrolledUp = true;
      if (y != null) lsTouchY = y;
    }, { passive: true });
    this.el.blocks.addEventListener('scroll', () => {
      const h = this.el.blocks;
      const gap = h.scrollHeight - h.scrollTop - h.clientHeight;
      if (h.scrollTop < this._lastScrollTop - 2) {
        this._userScrolledUp = true;
      } else if (gap <= 16) {
        this._userScrolledUp = false;
      }
      this._lastScrollTop = h.scrollTop;
      this.el.chip.hidden = gap < 40;
    }, { passive: true });
    this.el.chip.addEventListener('click', () => {
      this._userScrolledUp = false;
      this.el.blocks.scrollTop = this.el.blocks.scrollHeight;
      this._lastScrollTop = this.el.blocks.scrollTop;
      this.el.chip.hidden = true;
    });
    if (this.el.closeBtn) {
      this.el.closeBtn.addEventListener('click', () => {
        this.open = false;
        this.frozenNodeId = null;
        this.sync({ force: true });
      });
    }
    this._onKeyDown = e => {
      if (e.key === 'Escape' && this.open && this.el.root && !this.el.root.hidden) {
        this.open = false;
        this.frozenNodeId = null;
        this.sync({ force: true });
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('keydown', this._onKeyDown);
    }

    this.el.line.addEventListener('click', () => {
      if (this._mode === 'delegated') {
        if (typeof this.onJumpToDelegation === 'function') this.onJumpToDelegation();
        return;
      }
      if (this._mode === 'frozen') {
        this.open = false;
        this.frozenNodeId = null;
        this.sync({ force: true });
        return;
      }
      this.open = !this.open;
      this.sync({ force: true });
      if (this.open) {
        this._userScrolledUp = false;
        this.el.blocks.scrollTop = this.el.blocks.scrollHeight;
        this._lastScrollTop = this.el.blocks.scrollTop;
      }
    });
    this.el.again.addEventListener('click', async () => {
      const convId = this.store.activeConvId;
      const nodeId = this.el.again.dataset.nodeId;
      if (!convId || !nodeId) return;
      this.el.again.disabled = true;
      this.el.again.textContent = 'asking again…';
      try {
        await api(`/api/v2/conversations/${encodeURIComponent(convId)}/ask-again`, {
          method: 'POST',
          body: { nodeId },
        });
        this.onToast('Asked again on a fresh attempt.');
      } catch (err) {
        this.onToast(err && err.message ? err.message : 'Could not ask again.');
        this.el.again.disabled = false;
        this.el.again.textContent = 'ask again';
      }
    });
    this.el.abort.addEventListener('click', async () => {
      const convId = this.store.activeConvId;
      if (!convId) return;
      this.el.abort.disabled = true;
      this.el.abort.textContent = 'aborting…';
      try {
        await api(`/api/v2/conversations/${encodeURIComponent(convId)}/stop`, { method: 'POST', body: {} });
      } catch (err) {
        this.onToast(err && err.message ? err.message : 'Could not stop run.');
      } finally {
        this.el.abort.disabled = false;
        this.el.abort.textContent = 'abort';
      }
    });
  }

  close() {
    this.open = false;
    this.frozenNodeId = null;
    this.lastRunNodeId = null;
    this.toolStarts.clear();
    this._localGroupFolds.clear();
    this._localBlockFolds.clear();
    if (this.el && this.el.root) this.el.root.hidden = true;
  }

  _findRunningNode() {
    const path = this.store.getActivePath();
    for (let i = path.length - 1; i >= 0; i--) {
      const n = path[i];
      if (n && n.kind === 'assistant' && n.status === 'running') return n;
    }
    for (const n of this.store.nodes.values()) {
      if (n && n.kind === 'assistant' && n.status === 'running') return n;
    }
    return null;
  }

  _patchToolBlock(row, b, i, node, now, cwd) {
    const headTxt = row.querySelector('.ls-b-head-txt') || row.querySelector('.ls-b-head');
    const headActs = row.querySelector('.ls-b-head-acts');
    const t0 = toolStartMs(b, now, this.toolStarts);
    const phase = b.done ? 'done' : (b.phase || 'running');
    const isPreparing = !b.done && (phase === 'args' || phase === 'ready');
    const prepProg = isPreparing ? formatStreamingProgress(parseBlockStreamingArgs(b), (b.rawArgs || '').length) : '';
    const phaseLabel = b.done
      ? (b.isError ? '✗ failed' : '✓ done')
      : isPreparing
        ? `◌ ${phase === 'ready' ? 'ready to run' : 'writing…'}${prepProg ? ' · ' + prepProg : ''} · ${fmtElapsed(Math.max(0, now - t0))}`
        : phase === 'background'
          ? `● in background · ${fmtElapsed(Math.max(0, now - t0))}`
          : `● running · ${fmtElapsed(Math.max(0, now - t0))}`;
    const nm = cleanToolName(b.name);
    setLiveText(headTxt, `⚙ ${nm} · ${phaseLabel}`);

    const previewEl = row.querySelector('.st-preview');
    const rawArgs = extractRawArgs(b);
    let isShell = isShellToolName(nm);
    if (typeof window !== 'undefined' && window.StreamingTool && typeof window.StreamingTool.render === 'function') {
      const stBlock = {
        kind: 'tool',
        name: nm,
        rawArgs,
        args: rawArgs,
        argsObj: (b.args && typeof b.args === 'object') ? b.args : null,
        diff: typeof b.diff === 'string' ? b.diff : '',
        summary: typeof b.summary === 'string' ? b.summary : '',
        phase,
        argsTruncated: !!b.argsTruncated,
        error: !!b.isError,
        out: b.output || '',
        cwd,
      };
      const diffFn = typeof window.diffLinesAsync === 'function' ? window.diffLinesAsync : (() => Promise.reject(new Error('no diff')));
      window.StreamingTool.render(previewEl, stBlock, setLiveText, diffFn);
      if (previewEl.classList.contains('st-shell')) isShell = true;
    } else {
      if (renderFallbackToolPreview(previewEl, b, cwd)) isShell = true;
    }
    row.classList.toggle('ls-shell', isShell);
    const shellCmd = isShell ? extractShellCommand(b) : '';
    const callId = b.callId || `${node.id}:tool:${i}`;
    const explainEntry = isShell ? toolExplainCache.get(explainCacheKey(this.store.activeConvId, node.id, callId)) : null;
    if (headActs) {
      if (isShell && shellCmd) {
        const expLabel = explainEntry && explainEntry.state === 'loading'
          ? 'explaining…'
          : (explainEntry && explainEntry.state === 'done' && explainEntry.open ? 'hide' : 'explain');
        const actSig = `${callId}:${shellCmd.length}:${expLabel}`;
        if (headActs._sig !== actSig) {
          headActs._sig = actSig;
          headActs.innerHTML = `<button type="button" class="v2-cmd-btn" data-ls-explain-node="${esc(node.id)}" data-ls-explain-call="${esc(callId)}" data-ls-explain-cmd="${esc(shellCmd)}" title="Explain what this command does in plain words">${esc(expLabel)}</button><button type="button" class="v2-cmd-btn" data-ls-copy-cmd="${esc(shellCmd)}" title="Copy full command">copy</button>`;
        }
      } else if (headActs._sig) {
        headActs._sig = '';
        headActs.innerHTML = '';
      }
    }
    const explainSlot = row.querySelector('.v2-cmd-explain-slot');
    if (explainSlot) {
      const exHtml = renderToolExplainHtml(explainEntry);
      if (explainSlot._html !== exHtml) {
        explainSlot._html = exHtml;
        explainSlot.innerHTML = exHtml;
      }
    }
    const outLabel = row.querySelector('.st-output-label');
    if (outLabel) {
      outLabel.hidden = !isShell || !b.output;
      setLiveText(outLabel, !b.done ? 'Output · ● live' : 'Output');
    }
    const outEl = row.querySelector('.ls-out');
    const cleanOut = isShell ? cleanToolOutput(b.output || '') : cleanToolOutput(b.output || '');
    if (outEl) {
      if (b.done && cleanOut) {
        const outSig = `done:${cleanOut.length}:${cleanOut.slice(-40)}`;
        if (outEl._htmlSig !== outSig) {
          outEl._htmlSig = outSig;
          outEl._t = null;
          outEl.innerHTML = linkifyPathsInText(cleanOut, cwd);
        }
      } else {
        outEl._htmlSig = '';
        setLiveText(outEl, cleanOut);
      }
    }
  }

  _patchThinkingBlock(row, b, i, totalBlocks, node, now) {
    const isStillThinking = node.status === 'running' && i === totalBlocks - 1;
    const txt = b.text || '';
    const thinkKey = `${node.id}:think:${i}`;
    const det = row.querySelector('details.v2-ls-think-fold');
    const sumTxt = row.querySelector('.v2-ls-think-head');
    if (det) {
      det.dataset.lsThinkKey = thinkKey;
      const desiredOpen = this._localBlockFolds.has(thinkKey)
        ? this._localBlockFolds.get(thinkKey)
        : true; // open by default inside Glass Wall so live thinking is immediately readable
      setProgrammaticOpen(det, desiredOpen);
    }
    const snippet = !isStillThinking ? ` — ${formatLiveSnippet(txt, true, 56)}` : '';
    setLiveText(sumTxt, isStillThinking
      ? `◌ thinking… · ${fmtCharLen(txt.length)}`
      : `◌ thinking · ${fmtCharLen(txt.length)}${snippet}`);
    const thinkEl = row.querySelector('.ls-think');
    if (thinkEl && thinkEl._mdText !== txt) {
      const shouldRender = !isStillThinking
        || txt.length <= 8000
        || !thinkEl._mdText
        || (now - (thinkEl._mdAt || 0)) >= 120;
      if (shouldRender) {
        thinkEl._mdText = txt;
        thinkEl._mdAt = now;
        thinkEl.innerHTML = renderMarkdownBuiltin(txt);
      }
    }
  }

  _renderGlassWall(node, now) {
    const host = this.el.blocks;
    if (host._nodeId !== node.id) {
      host.innerHTML = '';
      host._nodeId = node.id;
      host.scrollTop = 0;
      this._userScrolledUp = false;
      this._lastScrollTop = 0;
      this._localGroupFolds.clear();
      this._localBlockFolds.clear();
      this.el.chip.hidden = true;
    }
    const cwd = this._cwd();
    const blocks = Array.isArray(node.blocks) && node.blocks.length
      ? node.blocks
      : (node.text ? [{ kind: 'text', text: node.text }] : []);

    if (this.el.topbarTitle) {
      const modelLbl = node.modelLabel || node.agentId || 'Agent';
      setLiveText(this.el.topbarTitle, node.status === 'running' ? `Live · ${modelLbl}` : `Finished · ${modelLbl}`);
    }

    const pin = !this._userScrolledUp && (host.scrollHeight - host.scrollTop - host.clientHeight < 28);
    const units = partitionGlassWallUnits(blocks);
    const wantedUnits = new Set();

    for (const u of units) {
      wantedUnits.add(u.key);
      if (u.kind === 'text') {
        let row = host.querySelector(`:scope > [data-ls-unit="${CSS.escape(u.key)}"]`);
        if (!row) {
          row = document.createElement('div');
          row.className = 'ls-b ls-b-text';
          row.dataset.lsUnit = u.key;
          row.innerHTML = '<div class="ls-text md md-body"></div>';
          host.appendChild(row);
        }
        const textEl = row.querySelector('.ls-text');
        const txt = u.block.text || '';
        if (textEl && textEl._mdText !== txt) {
          textEl._mdText = txt;
          textEl.innerHTML = renderMarkdown(txt);
        }
        continue;
      }

      // Collapsible work phase group
      let wrap = host.querySelector(`:scope > [data-ls-unit="${CSS.escape(u.key)}"]`);
      if (!wrap) {
        wrap = document.createElement('div');
        wrap.className = 'v2-ls-unit';
        wrap.dataset.lsUnit = u.key;
        wrap.innerHTML = `
          <details class="toolgroup v2-ls-group" data-ls-group="${esc(u.key)}" open>
            <summary class="v2-ls-group-sum">
              <span class="tg-count" data-ls-g-count></span>
              <span class="tg-detail" data-ls-g-detail></span>
            </summary>
            <div class="v2-ls-group-body" data-ls-g-body></div>
          </details>
        `;
        host.appendChild(wrap);
      }

      const det = wrap.querySelector('details.v2-ls-group');
      const desiredOpen = this._localGroupFolds.has(u.key) ? this._localGroupFolds.get(u.key) : true;
      setProgrammaticOpen(det, desiredOpen);

      const names = [...new Set(u.items.map(({ block }) => block.kind === 'tool' ? cleanToolName(block.name) : 'thinking'))];
      const lastItem = u.items[u.items.length - 1];
      const working = node.status === 'running' && (
        u.items.some(({ block }) => block.kind === 'tool' && !block.done)
        || (lastItem && lastItem.block.kind === 'thinking' && lastItem.blockIdx === blocks.length - 1)
      );
      setLiveText(wrap.querySelector('[data-ls-g-count]'), `${working ? '◌ ' : ''}${u.items.length} ${u.items.length === 1 ? 'step' : 'steps'}`);
      setLiveText(wrap.querySelector('[data-ls-g-detail]'), names.join(' · '));

      const bodyEl = wrap.querySelector('[data-ls-g-body]');
      const wantedBlks = new Set();
      for (const { block: b, blockIdx: i } of u.items) {
        const bid = `${b.kind}:${b.callId || i}`;
        wantedBlks.add(bid);
        let row = bodyEl.querySelector(`:scope > [data-blk="${CSS.escape(bid)}"]`);
        if (!row) {
          row = document.createElement('div');
          row.className = 'ls-b';
          row.dataset.blk = bid;
          if (b.kind === 'tool') {
            row.innerHTML = '<div class="ls-b-head"><span class="ls-b-head-txt"></span><span class="ls-b-head-acts"></span></div><div class="st-preview"></div><div class="v2-cmd-explain-slot"></div><div class="st-output-label" hidden>Output</div><pre class="ls-out"></pre>';
          } else {
            row.innerHTML = '<details class="v2-step-think v2-ls-think-fold" open><summary class="v2-step-think-sum"><span class="v2-ls-think-head"></span></summary><div class="ls-think md md-think"></div></details>';
          }
          bodyEl.appendChild(row);
        }
        if (b.kind === 'tool') {
          this._patchToolBlock(row, b, i, node, now, cwd);
        } else {
          this._patchThinkingBlock(row, b, i, blocks.length, node, now);
        }
      }
      for (const child of Array.from(bodyEl.children)) {
        if (!wantedBlks.has(child.dataset.blk)) child.remove();
      }
    }

    for (const child of Array.from(host.children)) {
      if (child.hasAttribute('data-ls-activity-foot')) continue;
      if (!wantedUnits.has(child.dataset.lsUnit)) child.remove();
    }

    // Quiet live activity footer at the bottom of the Glass Wall whenever the
    // provider is sending a request or buffering the next step between streamed
    // units (e.g. Antigravity buffering a large tool call before the SSE frame).
    const activity = this.store.liveActivityByNode ? this.store.liveActivityByNode.get(node.id) : null;
    const hasForegroundTool = blocks.some(b => b && b.kind === 'tool' && !b.done && b.phase !== 'background');
    const hasBackgroundTool = blocks.some(b => b && b.kind === 'tool' && !b.done && b.phase === 'background');
    const hasActiveSubagent = blocks.some(b => b && b.kind === 'tool' && Array.isArray(b.subagents) && b.subagents.some(s => s && s.status === 'running'));
    const quietMs = computeQuietMs(node, now, activity);
    const startedMs = node.createdAt ? Date.parse(node.createdAt) : now;
    const waitMs = Number.isFinite(startedMs) ? Math.max(0, now - startedMs) : 0;
    const isWireBuffering = Boolean(activity && (activity.phase === 'request' || activity.phase === 'buffering' || activity.keepaliveCount > 0));
    const showActivityFoot = node.status === 'running' && !hasForegroundTool && !hasActiveSubagent && (
      (activity && activity.phase === 'request')
      || (isWireBuffering && (quietMs >= 2500 || (blocks.length === 0 && waitMs >= 2500) || (activity && activity.keepaliveCount > 0)))
      || (!hasBackgroundTool && blocks.length > 0 && quietMs >= 6000)
      || (blocks.length === 0 && waitMs >= 1000)
    );
    let foot = host.querySelector(':scope > [data-ls-activity-foot]');
    if (showActivityFoot) {
      if (!foot) {
        foot = document.createElement('div');
        foot.className = 'v2-ls-activity-foot';
        foot.setAttribute('data-ls-activity-foot', '');
        foot.innerHTML = '<span class="v2-ls-act-pulse"></span><span data-ls-act-txt></span>';
        host.appendChild(foot);
      } else if (foot.nextSibling) {
        host.appendChild(foot);
      }
      const actText = describeQuietWait({ node, activity, now, quietMs, waitMs, blocksCount: blocks.length });
      setLiveText(foot.querySelector('[data-ls-act-txt]'), actText);
    } else if (foot) {
      foot.remove();
    }

    if (pin) {
      host.scrollTop = host.scrollHeight;
      this._lastScrollTop = host.scrollTop;
    }
    this.el.chip.hidden = pin || host.scrollHeight <= host.clientHeight + 20;
  }

  sync({ force = false } = {}) {
    const now = Date.now();
    if (!force && isEinkMode() && now - this._lastPaintAt < 1200) return;
    this._lastPaintAt = now;

    if (this.convId !== this.store.activeConvId) {
      this.convId = this.store.activeConvId;
      this.open = false;
      this.frozenNodeId = null;
      this.lastRunNodeId = null;
      this.toolStarts.clear();
      this._localGroupFolds.clear();
      this._localBlockFolds.clear();
    }

    const running = this._findRunningNode();
    if (running) {
      this.lastRunNodeId = running.id;
      this.frozenNodeId = null;
    } else if (this.open && this.lastRunNodeId) {
      this.frozenNodeId = this.lastRunNodeId;
      this.lastRunNodeId = null;
    } else if (!this.open) {
      this.frozenNodeId = null;
      this.lastRunNodeId = null;
    }

    const frozenNode = !running && this.open && this.frozenNodeId
      ? this.store.nodes.get(this.frozenNodeId)
      : null;

    const dgInfo = (!running && !frozenNode && typeof this.getDelegations === 'function')
      ? this.getDelegations()
      : null;
    const liveDelegated = dgInfo && Number(dgInfo.live || 0) > 0 ? dgInfo : null;

    if (!running && !frozenNode && !liveDelegated) {
      this._mode = 'idle';
      this.el.root.hidden = true;
      this.el.full.hidden = true;
      return;
    }

    this.el.root.hidden = false;
    this.el.root.classList.toggle('work', Boolean(running || liveDelegated));

    if (liveDelegated) {
      this._mode = 'delegated';
      const donePart = liveDelegated.done ? ` · ${liveDelegated.done} done` : '';
      const aprPart = liveDelegated.waitingApproval ? ` · ⚠ ${liveDelegated.waitingApproval} waiting OK` : '';
      setLiveText(this.el.sum, `↳ ${liveDelegated.live} delegated running${aprPart}${donePart} — click to inspect graph`);
      this.el.abort.hidden = true;
      this.el.again.hidden = true;
      this.el.full.hidden = true;
      this.el.line.setAttribute('aria-expanded', 'false');
      this.el.line.title = 'Open the delegation graph or jump to running delegated work';
      return;
    }

    if (frozenNode) {
      this._mode = 'frozen';
      const nBlocks = Array.isArray(frozenNode.blocks) ? frozenNode.blocks.length : 0;
      setLiveText(this.el.sum, `✓ run finished · ${nBlocks} ${nBlocks === 1 ? 'unit' : 'units'} — click to close`);
      this.el.abort.hidden = true;
      this.el.again.hidden = true;
      this.el.full.hidden = false;
      this.el.line.setAttribute('aria-expanded', 'true');
      this.el.line.title = 'Close the finished live stream';
      this._renderGlassWall(frozenNode, now);
      return;
    }

    this._mode = 'running';
    const activity = this.store.liveActivityByNode ? this.store.liveActivityByNode.get(running.id) : null;
    const info = summarizeRunningNode(running, now, this.toolStarts, activity);
    setLiveText(this.el.sum, info.summaryText);
    this.el.abort.hidden = false;
    if (this.el.abort.dataset.nodeId !== running.id) {
      this.el.abort.dataset.nodeId = running.id;
      this.el.abort.disabled = false;
      this.el.abort.textContent = 'abort';
    }
    this.el.again.hidden = !info.askAgainDue;
    if (info.askAgainDue && this.el.again.dataset.nodeId !== running.id) {
      this.el.again.dataset.nodeId = running.id;
      this.el.again.disabled = false;
      this.el.again.textContent = 'ask again';
    }
    this.el.full.hidden = !this.open;
    this.el.line.setAttribute('aria-expanded', String(this.open));
    this.el.line.title = this.open ? 'Close the full live stream' : 'Open the full live stream of this run';
    if (this.open) {
      this._renderGlassWall(running, now);
    }
  }
}
