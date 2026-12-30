// Chattering v2 — Step Ribbon Widget (Minimalist Global-Scroll Sticky Ribbon).
//
// Renders a turn's tool steps as a whisper-quiet 1-to-1 colored ribbon that
// unfolds directly into the conversation's global scroll flow (no nested
// scroll trap) with:
//   - sticky ribbon dock with individual hoverable & clickable step ticks
//     (0 px horizontal shift collapsed <-> open, respects floating header)
//   - live global-scroll playhead + open-step tick underline
//   - quiet clickable AI health checkup tag (`smooth` / `bumpy` / `struggling`)
//     expanding directly inside the sticky dock under the button
//   - minimalist 3-column step list (12x12 geometric mark | plain-English headline | clickable file/metadata)
//   - zero-jitter row toggle & collapse (anchored to global scroll, static toolbar links)
//   - immediate command + short result visibility on open, ANSI-cleaned & path-linkified
//   - clickable file paths everywhere + inline clickable image/PNG thumbnails
//   - Tufte side-margin annotated diffs (single & multi-file) + on-demand evidence & explain

import { renderMarkdownBuiltin } from './markdown.js';
import {
  cleanToolName,
  cleanToolOutput,
  extractShellCommand,
  extractPrimaryToolPath,
  resolveToolPath,
  shortenDisplayPath,
  extractToolPaths,
  formatToolArgsDisplay,
  extractWriteContent,
  parseBlockStreamingArgs,
  formatStreamingProgress,
  countOutputLines,
  firstResultLine,
  linkifyPathsInText,
  splitFileLines,
  isWriteToolName,
} from './tool-semantics.js';
import {
  toolExplainCache,
  explainCacheKey,
  renderToolExplainHtml,
  toggleToolExplain,
} from './live-strip.js';

const SHELL_TOOL_NAMES = new Set([
  'bash', 'run_command', 'shell', 'exec_command', 'shell_command', 'local_shell',
  'run_shell_command', 'command_execution', 'command', 'execute_command',
  'terminal', 'execute_shell', 'run_shell', 'cmd',
]);

const EDIT_TOOL_NAMES = new Set([
  'edit', 'write', 'edit_file', 'write_file', 'write_to_file',
  'replace_file_content', 'multi_replace_file_content', 'apply_patch',
  'str_replace', 'str_replace_editor', 'notebookedit', 'create_file',
  'patch_file', 'patch', 'file_change', 'replace', 'replace_in_file',
  'insert_text', 'delete_file', 'rename_file', 'update_file',
]);

const READ_TOOL_NAMES = new Set([
  'read', 'read_file', 'view_file', 'view_file_outline', 'view_code_item',
  'grep', 'grep_search', 'ripgrep', 'rg', 'find', 'find_by_name', 'glob',
  'list_dir', 'ls', 'search', 'web_search', 'search_web', 'read_url_content',
  'records_search', 'records_show', 'goal_get', 'delegate_status',
  'delegate_read', 'list_resources', 'read_resource', 'search_files',
  'get_file', 'read_notebook', 'open_file', 'view_content_chunk',
]);

const DELIVER_TOOL_NAMES = new Set([
  'artifact', 'show', 'ink_draw', 'ink_apply', 'ink_preview',
  'delegate', 'delegate_send', 'goal_complete', 'goal_progress',
  'cg_submit_artifact', 'notify_user', 'task_boundary', 'ask_question',
]);

// Raster image and audio extensions served directly by `/api/path/content` & `/api/file/media` (see file-media.js).
const RASTER_IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|avif|bmp|ico)$/i;
const AUDIO_EXT_RE = /\.(wav|mp3|ogg|oga|opus|m4a|aac|flac|weba)$/i;
const IMAGE_PATH_IN_TEXT_RE = /(?:^|[\s"'`(\[{=:,])((?:~\/|\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._@+-]+)+|(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+|[A-Za-z0-9._-]+)\.(?:png|jpe?g|gif|webp|avif|bmp|ico))(?=$|[\s"'`)\]},;:])/gi;
const AUDIO_PATH_IN_TEXT_RE = /(?:^|[\s"'`(\[{=:,])((?:~\/|\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._@+-]+)+|(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+|[A-Za-z0-9._-]+)\.(?:wav|mp3|ogg|oga|opus|m4a|aac|flac|weba))(?=$|[\s"'`)\]},;:])/gi;
const BARE_FILENAME_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._@+-]+)*\.[A-Za-z0-9]{1,10}(?::\d+(?::\d+)?)?$/;
const EXPLICIT_PATH_RE = /^(?:~\/|\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._@+-]+)+|(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._@+-]+)(?::\d+(?::\d+)?)?$/;

const SHORT_RUN_OUT_LINES = 14;
const SHORT_RUN_OUT_CHARS = 1600;
const SHORT_TOOL_OUT_LINES = 12;
const SHORT_TOOL_OUT_CHARS = 1400;
const INLINE_OUT_PREVIEW_LINES = 36;
const INLINE_CMD_PREVIEW_LINES = 14;

const widgetStates = new Map(); // widgetKey -> per-widget UI state
const MAX_WIDGET_STATES = 240;

// Shared rAF-throttled passive scroll listeners per global scroll container.
const scrollerTrackers = new WeakMap(); // scrollerEl -> { hosts: Set<HTMLElement>, raf: number }

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function cssEsc(v) {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(String(v));
  return String(v).replace(/[^a-zA-Z0-9_-]/g, '\\$&');
}

function copyTextSafe(txt) {
  const str = String(txt ?? '');
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    return navigator.clipboard.writeText(str).catch(() => fallbackCopy(str));
  }
  fallbackCopy(str);
  return Promise.resolve();
}

function fallbackCopy(str) {
  try {
    if (typeof document === 'undefined') return;
    const ta = document.createElement('textarea');
    ta.value = str;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    ta.style.pointerEvents = 'none';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    ta.remove();
  } catch {}
}

function normalizeToolName(name) {
  let n = String(name || '').trim().toLowerCase();
  if (n.startsWith('default_api:')) n = n.slice('default_api:'.length);
  if (n.startsWith('mcp_chattering_')) n = n.slice('mcp_chattering_'.length);
  if (n.startsWith('mcp__chattering__')) n = n.slice('mcp__chattering__'.length);
  return n;
}

export function classifyToolCategory(toolName, args) {
  const n = normalizeToolName(toolName);
  if (SHELL_TOOL_NAMES.has(n)) return 'run';
  if (EDIT_TOOL_NAMES.has(n)) return 'edit';
  if (READ_TOOL_NAMES.has(n)) return 'read';
  if (DELIVER_TOOL_NAMES.has(n)) return 'deliver';
  if (n === 'call_mcp_tool' && args && typeof args === 'object') {
    const inner = normalizeToolName(args.ToolName || args.toolName || args.tool || '');
    if (DELIVER_TOOL_NAMES.has(inner)) return 'deliver';
    if (READ_TOOL_NAMES.has(inner)) return 'read';
    if (EDIT_TOOL_NAMES.has(inner)) return 'edit';
  }
  if (/^(read|view|get|list|search|find|grep|glob|inspect|lookup)_/.test(n)) return 'read';
  if (/(edit|write|patch|replace|create_file|update_file)/.test(n)) return 'edit';
  if (/(shell|bash|exec|run_|command|terminal)/.test(n)) return 'run';
  return 'run';
}

function relPath(filePath, cwd) {
  const raw = String(filePath || '').trim();
  if (!raw) return '';
  const base = String(cwd || '').trim();
  if (base && raw.startsWith(base)) {
    let rel = raw.slice(base.length);
    if (rel.startsWith('/') || rel.startsWith('\\')) rel = rel.slice(1);
    return rel || raw.split(/[\\/]/).pop() || raw;
  }
  return raw;
}

function extractFilePath(args, block) {
  const fromSem = extractPrimaryToolPath(block);
  if (fromSem) return fromSem;
  const a = args && typeof args === 'object' ? args : {};
  const direct = a.path || a.Path || a.file_path || a.filePath || a.TargetFile || a.AbsolutePath
    || a.SearchPath || a.DirectoryPath || a.filename || a.file || a.target || '';
  if (direct && typeof direct === 'string') return direct.trim();
  if (Array.isArray(a.changes) && a.changes.length && a.changes[0] && a.changes[0].path) {
    return String(a.changes[0].path).trim();
  }
  if (block && typeof block.diff === 'string') {
    const m = block.diff.match(/^\+\+\+\s+(?:b\/)?(.+)$/m);
    if (m && m[1] && m[1].trim() !== '/dev/null') return m[1].trim();
  }
  return '';
}

function extractShellCmd(args, block) {
  const fromSem = block ? extractShellCommand(block) : '';
  if (fromSem && fromSem.trim()) return fromSem.trim();
  const a = args && typeof args === 'object' ? args : {};
  const c = a.command || a.CommandLine || a.cmd || a.script || a.shell_command || '';
  if (typeof c === 'string' && c.trim()) return c.trim();
  if (Array.isArray(c)) return c.map(String).join(' ').trim();
  if (block && typeof block.summary === 'string' && block.summary.trim()) {
    return block.summary.trim().replace(/^\$\s*/, '');
  }
  return '';
}

function extractTarget(toolName, category, args, block, cwd) {
  const fp = extractFilePath(args, block);
  if (category === 'run') {
    const cmd = extractShellCmd(args, block);
    if (cmd) return cmd.split('\n')[0].trim().slice(0, 120);
  }
  if (fp) {
    const rel = relPath(fp, cwd);
    const a = args && typeof args === 'object' ? args : {};
    if (a.StartLine != null && a.EndLine != null) return `${rel}:${a.StartLine}-${a.EndLine}`;
    if (a.offset != null && a.limit != null) return `${rel}:${a.offset}+${a.limit}`;
    return rel;
  }
  const a = args && typeof args === 'object' ? args : {};
  if (a.Query || a.query || a.pattern) return String(a.Query || a.query || a.pattern).slice(0, 100);
  if (a.ToolName || a.toolName) return String(a.ToolName || a.toolName);
  if (block && block.summary) return String(block.summary).slice(0, 100);
  return String(toolName || 'tool');
}

function appendSimplePairDiff(lines, oldStr, newStr, startLine, maxLines, fileTag = '') {
  const oldArr = typeof oldStr === 'string' && oldStr.length ? oldStr.replace(/\r\n/g, '\n').split('\n') : [];
  const newArr = typeof newStr === 'string' && newStr.length ? newStr.replace(/\r\n/g, '\n').split('\n') : [];
  let pref = 0;
  while (pref < oldArr.length && pref < newArr.length && oldArr[pref] === newArr[pref]) pref++;
  let suff = 0;
  while (
    suff < (oldArr.length - pref)
    && suff < (newArr.length - pref)
    && oldArr[oldArr.length - 1 - suff] === newArr[newArr.length - 1 - suff]
  ) suff++;
  const ctxBefore = Math.max(0, pref - 2);
  for (let i = ctxBefore; i < pref && lines.length < maxLines; i++) {
    lines.push({ idx: lines.length, type: 'ctx', oldLine: startLine + i, newLine: startLine + i, text: oldArr[i], ...(fileTag ? { file: fileTag } : {}) });
  }
  for (let i = pref; i < oldArr.length - suff && lines.length < maxLines; i++) {
    lines.push({ idx: lines.length, type: 'del', oldLine: startLine + i, newLine: null, text: oldArr[i], ...(fileTag ? { file: fileTag } : {}) });
  }
  for (let i = pref; i < newArr.length - suff && lines.length < maxLines; i++) {
    lines.push({ idx: lines.length, type: 'add', oldLine: null, newLine: startLine + i, text: newArr[i], ...(fileTag ? { file: fileTag } : {}) });
  }
  const ctxAfterEnd = Math.min(suff, 2);
  for (let i = 0; i < ctxAfterEnd && lines.length < maxLines; i++) {
    const oi = oldArr.length - suff + i;
    const ni = newArr.length - suff + i;
    lines.push({ idx: lines.length, type: 'ctx', oldLine: startLine + oi, newLine: startLine + ni, text: newArr[ni], ...(fileTag ? { file: fileTag } : {}) });
  }
}

function parseRawDiffInto(lines, rawDiff, maxLines, fileTag = '') {
  if (!rawDiff || !rawDiff.trim()) return;
  const src = rawDiff.replace(/\r\n/g, '\n').split('\n');
  const isUnified = src.some(l => /^@@\s+-\d+/.test(l));
  let curFile = fileTag;
  const tagObj = () => (curFile ? { file: curFile } : {});

  if (isUnified) {
    let oldLn = 0;
    let newLn = 0;
    for (const raw of src) {
      if (lines.length >= maxLines) break;
      if (raw.startsWith('+++ ')) {
        const m = /^\+\+\+\s+(?:b\/)?(.+)$/.exec(raw);
        if (m && m[1] && m[1].trim() !== '/dev/null') curFile = m[1].trim();
        continue;
      }
      if (/^(diff --git|index |--- |\\ No newline)/.test(raw)) continue;
      const hunk = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/.exec(raw);
      if (hunk) {
        oldLn = parseInt(hunk[1], 10);
        newLn = parseInt(hunk[2], 10);
        if (lines.length > 0 && (!curFile || lines[lines.length - 1].file === curFile)) {
          lines.push({ idx: lines.length, type: 'gap', oldLine: null, newLine: null, text: '···', ...tagObj() });
        }
        continue;
      }
      if (raw.startsWith('+')) {
        lines.push({ idx: lines.length, type: 'add', oldLine: null, newLine: newLn++, text: raw.slice(1), ...tagObj() });
      } else if (raw.startsWith('-')) {
        lines.push({ idx: lines.length, type: 'del', oldLine: oldLn++, newLine: null, text: raw.slice(1), ...tagObj() });
      } else if (raw.startsWith(' ')) {
        lines.push({ idx: lines.length, type: 'ctx', oldLine: oldLn++, newLine: newLn++, text: raw.slice(1), ...tagObj() });
      }
    }
  } else {
    for (const raw of src) {
      if (lines.length >= maxLines) break;
      if (/^\s*\.{3,}\s*$/.test(raw)) {
        lines.push({ idx: lines.length, type: 'gap', oldLine: null, newLine: null, text: '···', ...tagObj() });
        continue;
      }
      const m = /^([+\- ])\s*(\d+)\s?(.*)$/.exec(raw);
      if (m) {
        const sign = m[1];
        const num = parseInt(m[2], 10);
        const text = m[3] || '';
        if (sign === '+') lines.push({ idx: lines.length, type: 'add', oldLine: null, newLine: num, text, ...tagObj() });
        else if (sign === '-') lines.push({ idx: lines.length, type: 'del', oldLine: num, newLine: null, text, ...tagObj() });
        else lines.push({ idx: lines.length, type: 'ctx', oldLine: num, newLine: num, text, ...tagObj() });
      } else if (raw.startsWith('+') && !raw.startsWith('+++')) {
        lines.push({ idx: lines.length, type: 'add', oldLine: null, newLine: null, text: raw.slice(1), ...tagObj() });
      } else if (raw.startsWith('-') && !raw.startsWith('---')) {
        lines.push({ idx: lines.length, type: 'del', oldLine: null, newLine: null, text: raw.slice(1), ...tagObj() });
      }
    }
  }
}

// Identical diff-line indexer `[L0..Ln]` to `v2/brain/step-ribbon.js` so
// AI margin notes always align 1-to-1 with rendered diff lines.
export function parseDiffLinesFromBlock(block, maxLines = 220) {
  const args = block && block.args && typeof block.args === 'object' ? block.args : {};
  const lines = [];

  if (typeof block?.diff === 'string' && block.diff.trim()) {
    parseRawDiffInto(lines, block.diff, maxLines);
  } else if (Array.isArray(args.changes) && args.changes.length) {
    // Parse each file change separately so multi-file `apply_patch` preserves
    // exact `[L0..Ln]` line indices AND knows each file's clickable path!
    for (const ch of args.changes) {
      if (!ch || lines.length >= maxLines) break;
      const fp = String(ch.path || ch.file_path || ch.file || ch.new_path || ch.old_path || '').trim();
      const chDiff = (ch.diff || ch.patch) ? String(ch.diff || ch.patch) : '';
      if (chDiff) {
        parseRawDiffInto(lines, chDiff, maxLines, fp);
      } else if (typeof ch.oldText === 'string' || typeof ch.newText === 'string') {
        appendSimplePairDiff(lines, ch.oldText, ch.newText, 1, maxLines, fp);
      }
    }
  }

  if (!lines.length) {
    const oldStr = args.oldText ?? args.old_text ?? args.old_string ?? args.Target ?? args.TargetContent ?? null;
    const newStr = args.newText ?? args.new_text ?? args.new_string ?? args.Replacement ?? args.ReplacementContent ?? null;
    if (typeof oldStr === 'string' || typeof newStr === 'string') {
      const startLine = Number.isFinite(Number(args.StartLine)) ? Math.max(1, Number(args.StartLine)) : 1;
      appendSimplePairDiff(lines, oldStr, newStr, startLine, maxLines);
    }
  }

  // Fallback for multi-chunk edit tools (`edits` / `ReplacementChunks`) when no single diff existed.
  if (!lines.length) {
    const chunks = Array.isArray(args.edits)
      ? args.edits
      : (Array.isArray(args.ReplacementChunks) ? args.ReplacementChunks : null);
    if (chunks && chunks.length) {
      for (let ci = 0; ci < chunks.length && lines.length < maxLines; ci++) {
        const ch = chunks[ci];
        if (!ch || typeof ch !== 'object') continue;
        const oS = ch.oldText ?? ch.old_text ?? ch.old_string ?? ch.Target ?? ch.TargetContent ?? null;
        const nS = ch.newText ?? ch.new_text ?? ch.new_string ?? ch.Replacement ?? ch.ReplacementContent ?? null;
        if (typeof oS !== 'string' && typeof nS !== 'string') continue;
        if (ci > 0 && lines.length > 0) {
          lines.push({ idx: lines.length, type: 'gap', oldLine: null, newLine: null, text: '···' });
        }
        const sl = Number.isFinite(Number(ch.StartLine)) ? Math.max(1, Number(ch.StartLine)) : 1;
        appendSimplePairDiff(lines, oS, nS, sl, maxLines);
      }
    }
  }

  if (!lines.length) {
    const content = args.content ?? args.Content ?? args.CodeContent ?? null;
    if (typeof content === 'string' && content.length) {
      const arr = content.replace(/\r\n/g, '\n').split('\n');
      if (arr.length > 1 && arr[arr.length - 1] === '') arr.pop();
      for (let i = 0; i < arr.length && lines.length < maxLines; i++) {
        lines.push({ idx: lines.length, type: 'add', oldLine: null, newLine: i + 1, text: arr[i] });
      }
    }
  }

  let add = 0;
  let del = 0;
  for (const l of lines) {
    if (l.type === 'add') add++;
    else if (l.type === 'del') del++;
  }
  return { diffLines: lines, diffStats: { add, del } };
}

function normalizeInlineImages(rawImages) {
  if (!Array.isArray(rawImages) || !rawImages.length) return [];
  const out = [];
  for (let i = 0; i < rawImages.length; i++) {
    const im = rawImages[i];
    if (!im) continue;
    if (typeof im === 'string') {
      if (im.startsWith('data:image/') || im.startsWith('data:audio/') || im.startsWith('/api/')) {
        const isAudio = im.startsWith('data:audio/');
        out.push({ src: im, label: isAudio ? `Audio ${i + 1}` : `Image ${i + 1}`, isAudio });
      }
      continue;
    }
    const mime = String(im.mimeType || im.mime || '').toLowerCase();
    const src = im.src || im.preview
      || (im.data ? `data:${mime || 'image/png'};base64,${im.data}` : '');
    if (src) {
      const isAudio = mime.startsWith('audio/') || src.startsWith('data:audio/');
      out.push({ src, label: String(im.label || im.name || (isAudio ? `Audio ${i + 1}` : `Image ${i + 1}`)), isAudio });
    }
  }
  return out;
}

function fmtStepAudioDuration(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '';
  const total = Math.floor(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  if (sec < 60) {
    const tenths = Math.floor((sec - total) * 10);
    return `${m}:${String(s).padStart(2, '0')}.${tenths}`;
  }
  return `${m}:${String(s).padStart(2, '0')}`;
}

// Build 1-to-1 normalized steps `S1..SN` across all blocks of an assistant node,
// keyed by block index so any `steps` segment can slice its exact steps cleanly.
export function buildClientTurnSteps(node, cwd = '') {
  const blocks = Array.isArray(node && node.blocks) ? node.blocks : [];
  const allSteps = [];
  const byBlockIdx = new Map();
  let pendingThinking = [];
  let stepNum = 0;

  for (let idx = 0; idx < blocks.length; idx++) {
    const b = blocks[idx];
    if (!b) continue;
    if (b.kind === 'thinking') {
      const t = String(b.text || '').trim();
      if (t) pendingThinking.push(t);
      continue;
    }
    if (b.kind === 'tool') {
      stepNum++;
      const id = `S${stepNum}`;
      const toolName = String(b.name || 'tool');
      const args = (b.args && typeof b.args === 'object') ? b.args : {};
      const category = classifyToolCategory(toolName, args);
      const paths = extractToolPaths(b, cwd);
      const rawFp = extractFilePath(args, b);
      const absPath = (paths[0] && paths[0].abs) || (rawFp ? resolveToolPath(rawFp, cwd) : '');
      const filePath = (paths[0] && paths[0].rel) || (absPath ? relPath(absPath, cwd) : '');
      const target = extractTarget(toolName, category, args, b, cwd);
      const { diffLines, diffStats } = category === 'edit'
        ? parseDiffLinesFromBlock(b)
        : { diffLines: [], diffStats: { add: 0, del: 0 } };
      const rawOutput = typeof b.output === 'string' ? b.output : '';
      const cleanOutput = rawOutput ? cleanToolOutput(rawOutput) : '';
      const step = {
        id,
        num: stepNum,
        blockIdx: idx,
        callId: String(b.callId || `${node.id}:tool:${idx}`),
        toolName,
        cleanName: cleanToolName(toolName),
        category,
        done: Boolean(b.done || (node && node.status !== 'running')),
        isError: Boolean(b.isError),
        phase: b.phase || '',
        target,
        filePath,
        absPath,
        paths,
        args,
        rawArgs: typeof b.rawArgs === 'string' ? b.rawArgs : '',
        output: rawOutput,
        cleanOutput,
        diffLines,
        diffStats,
        images: normalizeInlineImages(b.images),
        subagents: Array.isArray(b.subagents) ? b.subagents : [],
        thinkingBefore: pendingThinking.join('\n\n'),
        block: b,
      };
      allSteps.push(step);
      byBlockIdx.set(idx, step);
      pendingThinking = [];
    }
  }
  return { allSteps, byBlockIdx, trailingThinking: pendingThinking.join('\n\n') };
}

function getWidgetState(widgetKey) {
  let st = widgetStates.get(widgetKey);
  if (!st) {
    st = {
      treeOpen: false,
      checkupOpen: false,
      showThinking: false,
      openSteps: new Set(),
      stepEvidence: {},      // stepId -> 'args' | 'output' | 'think' | 'pass1' | null
      stepOutputOpen: {},    // stepId -> boolean override for inline result fold
      stepOutputFull: new Set(),
      stepCmdFull: new Set(),
      hoveredStepId: null,
      inViewStepId: null,
      flashStepId: null,
      copiedStepId: null,
    };
    widgetStates.set(widgetKey, st);
    while (widgetStates.size > MAX_WIDGET_STATES) {
      const oldest = widgetStates.keys().next().value;
      if (oldest === undefined) break;
      widgetStates.delete(oldest);
    }
  }
  return st;
}

export function clearStepRibbonStatesForNode(nodeId) {
  if (!nodeId) return;
  const prefix = `${nodeId}:`;
  for (const k of [...widgetStates.keys()]) {
    if (k.startsWith(prefix)) widgetStates.delete(k);
  }
}

export function clearAllStepRibbonStates() {
  widgetStates.clear();
}

// Build a lookup from relPath, absPath, and unambiguous basename -> absPath across the turn
// so narrated headlines, `why`, `turnStory`, `diffNotes`, and checkups link known files directly.
function buildKnownFileMap(steps, cwd) {
  const byKey = new Map();
  const seenAbs = new Set();
  const baseCounts = new Map();
  const baseTarget = new Map();

  const register = (abs, rel) => {
    if (!abs || seenAbs.has(abs)) return;
    seenAbs.add(abs);
    byKey.set(abs, abs);
    if (rel) byKey.set(rel, abs);
    const shortRel = shortenDisplayPath(abs, cwd);
    if (shortRel) byKey.set(shortRel, abs);
    const base = abs.split(/[\\/]/).pop();
    if (base) {
      baseCounts.set(base, (baseCounts.get(base) || 0) + 1);
      baseTarget.set(base, abs);
    }
  };

  for (const s of steps || []) {
    if (!s) continue;
    if (s.absPath) register(s.absPath, s.filePath);
    if (Array.isArray(s.paths)) {
      for (const p of s.paths) {
        if (p && p.abs) register(p.abs, p.rel);
      }
    }
  }
  for (const [base, count] of baseCounts) {
    if (count === 1 && !byKey.has(base)) {
      byKey.set(base, baseTarget.get(base));
    }
  }
  return byKey;
}

function fmtInline(s, { knownFileMap = null, cwd = '', canCandidate = false, interactive = true } = {}) {
  return esc(s).replace(/`([^`\n]{1,120})`/g, (_match, rawEsc) => {
    // Unescape basic entities for path inspection only; display text remains rawEsc.
    const raw = rawEsc.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').trim();
    if (!interactive || !raw || /\s/.test(raw) || /^(?:https?|wss?|file):/i.test(raw)) {
      return `<code class="v2-srib-ic">${rawEsc}</code>`;
    }
    const lineMatch = /(:(\d+)(?::\d+)?)$/.exec(raw);
    const clean = lineMatch ? raw.slice(0, -lineMatch[1].length) : raw;
    const lineSuffix = lineMatch ? `:${lineMatch[2]}` : '';

    if (knownFileMap && knownFileMap.has(clean)) {
      const target = knownFileMap.get(clean) + lineSuffix;
      return `<button type="button" class="v2-srib-ic is-path" data-transcript-path="${esc(target)}" title="Open ${esc(target)}">${rawEsc}</button>`;
    }
    if (EXPLICIT_PATH_RE.test(raw) && !raw.startsWith('/api/') && !raw.startsWith('/v2/ui/') && !/^(?:application|text|image|audio|video|font)\//i.test(raw)) {
      const resolved = resolveToolPath(clean, cwd);
      if (resolved) {
        const target = resolved + lineSuffix;
        return `<button type="button" class="v2-srib-ic is-path" data-transcript-path="${esc(target)}" title="Open ${esc(target)}">${rawEsc}</button>`;
      }
    }
    if (canCandidate && BARE_FILENAME_RE.test(raw)) {
      return `<code class="v2-srib-ic" data-path-candidate="${esc(raw)}">${rawEsc}</code>`;
    }
    return `<code class="v2-srib-ic">${rawEsc}</code>`;
  });
}

function kindName(k) {
  return { read: 'Read', edit: 'Edit', run: 'Run', mistake: 'AI slip', deliver: 'Output' }[k] || k;
}

// Minimal crisp 12x12 geometric SVG marks (zero numbers, zero Read/Edit/Run words).
function kindSymbolSvg(k) {
  if (k === 'read') {
    return '<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round"><path d="M2.2 3.2h7.6M2.2 6h7.6M2.2 8.8h4.8"/></svg>';
  }
  if (k === 'edit') {
    return '<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"><path d="M6 2.2v4.4M3.8 4.4h4.4M3.8 9.2h4.4"/></svg>';
  }
  if (k === 'run') {
    return '<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 3.2L5.8 6 2.5 8.8M6.6 8.8h3"/></svg>';
  }
  if (k === 'mistake') {
    return '<svg viewBox="0 0 12 12"><circle cx="6" cy="6" r="3" fill="currentColor"/></svg>';
  }
  if (k === 'deliver') {
    return '<svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="M3.2 8.8L8.8 3.2M4.5 3.2h4.3v4.3"/></svg>';
  }
  return '<svg viewBox="0 0 12 12"><circle cx="6" cy="6" r="2" fill="currentColor"/></svg>';
}

function shortCmdLabel(raw) {
  const full = extractShellCmd(raw.args, raw.block || raw);
  if (!full) return '';
  // Split on newlines as well as `&&`, `;`, `||` so leading `export PATH=...\nadb ...`
  // picks the real command (`adb`) instead of `export`!
  const parts = full
    .split(/(?:\r?\n|\s*(?:&&|;|\|\|)\s*)/)
    .map(s => s.trim())
    .filter(s => s && !s.startsWith('#'));
  let pick = parts.find(p => /(?:--test\b|pytest\b)/.test(p))
    || parts.find(p => /(?:julia\b|python3?\b|py_compile|node\b|rg\b|git\b|adb\b|ssh\b|systemctl\b|nvidia-smi|gradlew\b|cargo\b|nix\b)/.test(p))
    || parts.find(p => !/^(?:cd|export|set|unset|ulimit|source|\.)\b/.test(p))
    || parts[0] || '';
  pick = pick.replace(/^(?:(?:env|nohup|timeout\s+\S+)\s+|[A-Za-z_]\w*=\S+\s+)+/g, '').trim();
  const toks = pick.split(/\s+/);
  const bin = (toks[0] || '').split('/').pop().replace(/^['"]|['"]$/g, '');
  if (!bin) return '';
  if (bin === 'git' && toks[1]) return `git ${toks[1]}`;
  if (bin === 'adb' && toks[1] && !toks[1].startsWith('-')) return `adb ${toks[1]}`.slice(0, 18);
  if (bin === 'node' && pick.includes('--test')) return 'node --test';
  if (bin === 'node' && pick.includes('--check')) return 'node --check';
  if (/^python3?$/.test(bin)) return 'python';
  return bin.slice(0, 18);
}

function isVerificationCmd(raw) {
  const full = extractShellCmd(raw.args, raw.block || raw);
  return /(--test\b|--check\b|pytest\b|py_compile|unittest|test\.|benchmark|bench|@test\b|assert\b|julia\b|python3?\b)/i.test(full)
    && !/^\s*(?:ls|rg|grep|cat|head|tail|nvidia-smi|git\s+status|git\s+log)\b/i.test(full);
}

function fallbackHeadline(raw) {
  if (raw.category === 'read') {
    const f = raw.filePath ? raw.filePath.split(/[\\/]/).pop() : raw.target;
    return f ? `Inspecting ${f}` : `Reading ${raw.cleanName || raw.toolName}`;
  }
  if (raw.category === 'edit') {
    if (Array.isArray(raw.paths) && raw.paths.length > 1) {
      return `Updating ${raw.paths[0].base} +${raw.paths.length - 1} files`;
    }
    const f = raw.filePath ? raw.filePath.split(/[\\/]/).pop() : raw.target;
    return f ? `Updating ${f}` : `Editing file`;
  }
  if (raw.category === 'deliver') {
    return raw.target || raw.cleanName || raw.toolName;
  }
  const cmd = extractShellCmd(raw.args, raw.block || raw);
  if (cmd) {
    // Prefer the first meaningful non-export line when falling back to raw command headline
    const firstUseful = cmd.split('\n').map(l => l.trim()).find(l => l && !l.startsWith('#') && !/^(?:export|cd)\s+/.test(l))
      || cmd.split('\n')[0].trim();
    return firstUseful.slice(0, 76);
  }
  return raw.target || raw.cleanName || raw.toolName;
}

function hasRealSummary(entry, raw) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.summarized === false) return false;
  const why = typeof entry.why === 'string' ? entry.why.trim() : '';
  if (why) return true;
  const hl = typeof entry.headline === 'string' ? entry.headline.trim() : '';
  return Boolean(hl && hl !== String((raw && raw.target) || '').trim());
}

function buildRenderModel(sliceSteps, narration, nodeStatus) {
  const isRunning = nodeStatus === 'running' || nodeStatus === 'waiting_approval';
  const pass2 = narration && narration.pass2 && typeof narration.pass2 === 'object' ? narration.pass2 : null;
  const pass1 = narration && narration.pass1 && typeof narration.pass1 === 'object' ? narration.pass1 : null;
  const useP2 = Boolean(pass2 && Array.isArray(pass2.steps) && pass2.steps.length);
  const effectivePass = useP2 ? 'pass2' : (pass1 ? 'pass1' : 'raw');

  const p1ById = new Map();
  const p1ByCall = new Map();
  if (pass1 && Array.isArray(pass1.steps)) {
    for (const s of pass1.steps) {
      if (!s) continue;
      if (s.id) p1ById.set(s.id, s);
      if (s.callId) p1ByCall.set(s.callId, s);
    }
  }
  const p2ById = new Map();
  const p2ByCall = new Map();
  if (pass2 && Array.isArray(pass2.steps)) {
    for (const s of pass2.steps) {
      if (!s) continue;
      if (s.id) p2ById.set(s.id, s);
      if (s.callId) p2ByCall.set(s.callId, s);
    }
  }

  let finalCount = 0;
  let draftCount = 0;
  let rawCount = 0;

  const steps = sliceSteps.map(raw => {
    const p2 = p2ByCall.get(raw.callId) || p2ById.get(raw.id) || null;
    const p1 = p1ByCall.get(raw.callId) || p1ById.get(raw.id) || null;
    const hasP2Final = Boolean(useP2 && hasRealSummary(p2, raw) && p2.summarized !== 'pass1');
    const hasP2Draft = Boolean(useP2 && p2 && p2.summarized === 'pass1' && hasRealSummary(p2, raw));
    const hasP1Draft = Boolean(hasRealSummary(p1, raw));
    const narrationStage = hasP2Final ? 'final' : ((hasP2Draft || hasP1Draft) ? 'draft' : 'raw');
    if (narrationStage === 'final') finalCount++;
    else if (narrationStage === 'draft') draftCount++;
    else rawCount++;

    const meta = hasP2Final ? p2 : (hasP2Draft ? p2 : (hasP1Draft ? p1 : {}));
    const isAiMistake = hasP2Final
      ? (meta.status === 'ai-mistake' || Boolean(meta.aiMistake))
      : Boolean(meta.isAiMistake || meta.status === 'ai-mistake' || meta.aiMistake);
    // Ground truth: shell tools stay 'run' even if an older cached record mislabeled them.
    const baseCat = raw.category === 'run' ? 'run' : (meta.category || raw.category);
    const kind = isAiMistake ? 'mistake' : baseCat;
    const runOutcome = baseCat === 'run'
      ? (raw.done
          ? (meta.runOutcome === 'failed' || meta.runOutcome === 'passed'
              ? meta.runOutcome
              : ((meta.runFailed || raw.isError) ? 'failed' : 'passed'))
          : null)
      : null;
    const aiMistake = isAiMistake
      ? (meta.aiMistake || {
          label: 'AI slip',
          whatTheAiDid: meta.aiMistakeNote || meta.why || '',
          howToPrevent: '',
          recoveredBy: null,
        })
      : null;
    return {
      id: raw.id,
      num: raw.num,
      raw,
      meta,
      p1: hasP1Draft ? p1 : {},
      narrationStage,
      kind,
      runOutcome,
      isAiMistake,
      aiMistake,
      headline: (narrationStage !== 'raw' && meta && meta.headline) ? meta.headline : fallbackHeadline(raw),
      why: narrationStage !== 'raw' ? ((meta && meta.why) || '') : '',
    };
  });

  const stepById = new Map(steps.map(s => [s.id, s]));
  const filesEdited = new Set();
  for (const s of steps) {
    if (s.raw.category !== 'edit') continue;
    if (Array.isArray(s.raw.paths) && s.raw.paths.length) {
      for (const p of s.raw.paths) if (p && p.abs) filesEdited.add(p.abs);
    } else if (s.raw.filePath || s.raw.absPath) {
      filesEdited.add(s.raw.absPath || s.raw.filePath);
    }
  }
  return {
    effectivePass,
    isRunning,
    liveStatus: (pass1 && pass1.currentActivity) || '',
    turnStory: (pass2 && pass2.turnStory) || '',
    aiReview: (pass2 && pass2.aiReview) || null,
    filesEditedCount: filesEdited.size,
    steps,
    stepById,
    finalCount,
    draftCount,
    rawCount,
    summarizedCount: finalCount + draftCount,
    narrationStatus: narration ? narration.status : null,
    narrationPass: narration ? narration.pass : null,
    narrationError: narration ? narration.error : null,
  };
}

function segWidthPx(step, totalSteps) {
  const scale = totalSteps > 36 ? 36 / totalSteps : 1;
  if (step.kind === 'mistake') return Math.max(9, Math.round(13 * scale));
  if (step.kind === 'edit') {
    const lines = step.raw.diffLines ? step.raw.diffLines.length : 0;
    return Math.max(8, Math.round(Math.min(18, 10 + Math.sqrt(lines) * 0.7) * scale));
  }
  if (step.kind === 'deliver') return Math.max(8, Math.round(11 * scale));
  if (step.kind === 'run') return Math.max(7, Math.round(10 * scale));
  return Math.max(6, Math.round(8 * scale));
}

function buildDiffBands(diffLines, diffNotes) {
  if (!diffLines.length) return [];
  const notes = Array.isArray(diffNotes) ? diffNotes : [];
  if (!notes.length) return [{ lines: diffLines, note: null }];
  const bands = [];
  let cursor = 0;
  const sorted = [...notes].sort((a, b) => a.startIdx - b.startIdx || a.endIdx - b.endIdx);
  for (const note of sorted) {
    const s = Math.max(cursor, note.startIdx);
    const e = Math.max(s, Math.min(diffLines.length - 1, note.endIdx));
    if (s >= diffLines.length) continue;
    if (s > cursor) bands.push({ lines: diffLines.slice(cursor, s), note: null });
    bands.push({ lines: diffLines.slice(s, e + 1), note });
    cursor = e + 1;
  }
  if (cursor < diffLines.length) bands.push({ lines: diffLines.slice(cursor), note: null });
  return bands;
}

function renderDiff(rawStep, metaStep, ctx, fmtOpts) {
  const cwd = ctx.cwd || '';
  if (!rawStep.diffLines || !rawStep.diffLines.length) return '';

  // Check if diffLines spans multiple distinct files (e.g. Codex `apply_patch` with `changes[]`).
  const distinctFiles = new Set(rawStep.diffLines.map(l => l.file).filter(Boolean));
  const isMultiFile = distinctFiles.size > 1;
  const bands = buildDiffBands(rawStep.diffLines, metaStep && metaStep.diffNotes);
  const st = rawStep.diffStats || { add: 0, del: 0 };

  let lastRenderedFile = '';
  const rows = bands.map(b => {
    const chunks = [];
    let accLines = [];
    const flushChunk = () => {
      if (!accLines.length) return;
      const code = accLines.map(l => {
        const sg = l.type === 'add' ? '+' : l.type === 'del' ? '−' : l.type === 'gap' ? '·' : ' ';
        const ln = l.newLine ?? l.oldLine ?? '';
        return `<div class="v2-srib-dl ${esc(l.type)}"><span class="n">${ln}</span><span class="s">${sg}</span><span class="t">${esc(l.text)}</span></div>`;
      }).join('');
      if (!b.note) {
        chunks.push(`<div class="v2-srib-diff-band plain"><div class="v2-srib-diff-code">${code}</div><div class="v2-srib-diff-margin"></div></div>`);
      } else {
        chunks.push(`<div class="v2-srib-diff-band"><div class="v2-srib-diff-code">${code}</div><div class="v2-srib-diff-margin" data-tag="${esc(b.note.tag)}"><span>${fmtInline(b.note.why, fmtOpts)}</span></div></div>`);
      }
      accLines = [];
    };

    for (const l of b.lines) {
      if (isMultiFile && l.file && l.file !== lastRenderedFile) {
        flushChunk();
        lastRenderedFile = l.file;
        const absF = resolveToolPath(l.file, cwd) || l.file;
        const relF = shortenDisplayPath(absF, cwd) || l.file;
        chunks.push(`<div class="v2-srib-diff-file-sep"><button type="button" class="v2-srib-fname" data-transcript-path="${esc(absF)}" title="Open ${esc(absF)}">${esc(relF)}</button></div>`);
      }
      accLines.push(l);
    }
    flushChunk();
    return chunks.join('');
  }).join('');

  const fileDisplay = isMultiFile
    ? `${distinctFiles.size} files patched`
    : (rawStep.filePath || rawStep.target);
  const openTarget = !isMultiFile
    ? (rawStep.absPath || (cwd && rawStep.filePath ? resolveToolPath(rawStep.filePath, cwd) : rawStep.filePath))
    : '';
  const fnameHtml = openTarget
    ? `<button type="button" class="v2-srib-fname" data-transcript-path="${esc(openTarget)}" title="Open ${esc(openTarget)}">${esc(fileDisplay)}</button>`
    : `<span class="v2-srib-fname">${esc(fileDisplay)}</span>`;

  return `<div class="v2-srib-diff-wrap"><div class="v2-srib-diff-hdr">${fnameHtml}<span><span class="plus">+${st.add}</span> <span class="minus">−${st.del}</span></span></div>${rows}</div>`;
}

// Render live streaming edit / write preview while the model is still writing arguments.
function renderStreamingEditPreview(rawStep) {
  const b = rawStep.block;
  if (!b || rawStep.done || (rawStep.phase !== 'args' && rawStep.phase !== 'ready')) return '';
  const parsed = rawStep.rawArgs ? parseBlockStreamingArgs(b) : null;
  if (parsed && parsed.edits && parsed.edits.length > 0) {
    const multi = parsed.edits.length > 1;
    const chunksHtml = parsed.edits.map((ed, ci) => {
      const prefix = multi ? `Edit ${ci + 1} · ` : '';
      const parts = [];
      if (ed.hasOld || ed.activeField === 'old') {
        const liveOld = ed.activeField === 'old';
        parts.push(`<div class="v2-srib-sub-lbl"><span>${esc(prefix)}− Before</span>${liveOld ? '<span class="v2-srib-live-pill">● streaming</span>' : ''}</div><pre class="v2-srib-code-pre is-old">${esc(ed.old)}</pre>`);
      }
      if (ed.hasNew || ed.activeField === 'new') {
        const liveNew = ed.activeField === 'new';
        parts.push(`<div class="v2-srib-sub-lbl"><span>${esc(prefix)}+ After</span>${liveNew ? '<span class="v2-srib-live-pill">● streaming</span>' : ''}</div><pre class="v2-srib-code-pre is-new">${esc(ed.new)}</pre>`);
      }
      return `<div class="v2-srib-stream-chunk">${parts.join('')}</div>`;
    }).join('');
    return `<div class="v2-srib-stream-box">${chunksHtml}</div>`;
  }
  if (isWriteToolName(rawStep.cleanName || rawStep.toolName)) {
    const writeContent = extractWriteContent(b);
    if (typeof writeContent === 'string' && writeContent.length > 0) {
      const lines = splitFileLines(writeContent);
      const maxLive = 120;
      const clipped = lines.length > maxLive
        ? `… (${lines.length - maxLive} earlier lines) …\n` + lines.slice(-maxLive).join('\n')
        : lines.join('\n');
      return `<div class="v2-srib-stream-box"><div class="v2-srib-sub-lbl"><span>Content · ${lines.length} ${lines.length === 1 ? 'line' : 'lines'}</span><span class="v2-srib-live-pill">● streaming</span></div><pre class="v2-srib-code-pre">${esc(clipped)}</pre></div>`;
    }
  }
  return '';
}

function collectStepMedia(rawStep, cwd, ctx) {
  const inlineMedia = rawStep.images || [];
  const inlineImgs = inlineMedia.filter(im => !im.isAudio);
  const inlineAudios = inlineMedia.filter(im => im.isAudio);
  const diskImgs = [];
  const diskAudios = [];
  const seenImgAbs = new Set();
  const seenAudAbs = new Set();

  const pushDisk = (rawPath, explicit) => {
    const clean = String(rawPath || '').trim().replace(/^@/, '').replace(/:\d+(?::\d+)?$/, '');
    if (!clean || /^(?:https?|wss?|file|data):/i.test(clean)) return;
    const isImg = RASTER_IMAGE_EXT_RE.test(clean);
    const isAud = !isImg && AUDIO_EXT_RE.test(clean);
    if (!isImg && !isAud) return;
    const abs = resolveToolPath(clean, cwd);
    if (!abs) return;
    const seen = isImg ? seenImgAbs : seenAudAbs;
    if (seen.has(abs)) return;
    seen.add(abs);
    const rel = shortenDisplayPath(abs, cwd) || clean;
    const base = rel.split(/[\\/]/).pop() || rel;
    (isImg ? diskImgs : diskAudios).push({ abs, rel, base, explicit });
  };

  for (const p of rawStep.paths || []) {
    if (p && p.abs) pushDisk(p.abs, true);
  }
  if (rawStep.absPath) pushDisk(rawStep.absPath, true);

  const scanTextForMedia = txt => {
    if (!txt || txt.length > 40000) return;
    const runRe = (re, limitList) => {
      if (limitList.length >= 6) return;
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(txt)) !== null && limitList.length < 6) {
        const candidate = m[1];
        const prefixStart = m.index + m[0].length - candidate.length;
        if (prefixStart >= 3 && txt.slice(prefixStart - 3, prefixStart) === '://') continue;
        if (prefixStart > 0 && /https?:\/\/[^\s"'`]*$/i.test(txt.slice(Math.max(0, prefixStart - 80), prefixStart))) continue;
        pushDisk(candidate, false);
      }
    };
    runRe(IMAGE_PATH_IN_TEXT_RE, diskImgs);
    runRe(AUDIO_PATH_IN_TEXT_RE, diskAudios);
  };

  const cmdText = extractShellCmd(rawStep.args, rawStep.block || rawStep);
  if (cmdText) scanTextForMedia(cmdText);
  if (rawStep.cleanOutput) scanTextForMedia(rawStep.cleanOutput);

  if (!inlineImgs.length && !inlineAudios.length && !diskImgs.length && !diskAudios.length) return '';

  const canServeDisk = Boolean(ctx && ctx.canServeImages && ctx.convKey);
  const cards = [];

  for (const im of inlineImgs.slice(0, 6)) {
    cards.push(`<button type="button" class="v2-srib-img-card" data-inspect-turn-img="${esc(im.src)}" data-inspect-turn-img-label="${esc(im.label)}" title="Click to view ${esc(im.label)}">
      <img class="v2-srib-img-thumb" src="${esc(im.src)}" loading="lazy" decoding="async" alt="${esc(im.label)}" />
      <span class="v2-srib-img-lbl">${esc(im.label)}</span>
    </button>`);
  }

  for (const img of diskImgs.slice(0, Math.max(0, 6 - cards.length))) {
    if (canServeDisk) {
      const url = `/api/path/content?id=${encodeURIComponent(ctx.convKey)}&path=${encodeURIComponent(img.abs)}`;
      cards.push(`<button type="button" class="v2-srib-img-card" data-transcript-path="${esc(img.abs)}" data-srib-img-explicit="${img.explicit ? '1' : '0'}" title="Click to view ${esc(img.rel)}">
        <img class="v2-srib-img-thumb" src="${esc(url)}" loading="lazy" decoding="async" alt="${esc(img.base)}" />
        <span class="v2-srib-img-lbl">${esc(img.base)}</span>
      </button>`);
    } else {
      cards.push(`<button type="button" class="v2-srib-img-chip" data-transcript-path="${esc(img.abs)}" title="Open ${esc(img.abs)}"><span class="v2-srib-img-ico" aria-hidden="true">▣</span><span>${esc(img.rel)}</span></button>`);
    }
  }

  const audioCards = [];
  for (let i = 0; i < Math.min(6, inlineAudios.length); i++) {
    const au = inlineAudios[i];
    const audioKey = `${rawStep.id}|inline:${i}`;
    audioCards.push(`<div class="v2-srib-audio-card" data-srib-audio-explicit="1">
      <div class="v2-srib-audio-head">
        <span class="v2-srib-audio-title"><span class="v2-srib-audio-ico" aria-hidden="true">♪</span><span class="v2-srib-audio-lbl">${esc(au.label)}</span></span>
        <span class="v2-srib-audio-meta" data-srib-audio-meta></span>
      </div>
      <audio class="v2-srib-audio-el" controls preload="metadata" data-srib-audio-key="${esc(audioKey)}" src="${esc(au.src)}"></audio>
    </div>`);
  }

  for (const aud of diskAudios.slice(0, Math.max(0, 6 - audioCards.length))) {
    if (canServeDisk) {
      const url = `/api/file/media?id=${encodeURIComponent(ctx.convKey)}&path=${encodeURIComponent(aud.abs)}`;
      const audioKey = `${rawStep.id}|${aud.abs}`;
      audioCards.push(`<div class="v2-srib-audio-card" data-srib-audio-explicit="${aud.explicit ? '1' : '0'}" data-srib-audio-path="${esc(aud.abs)}">
        <div class="v2-srib-audio-head">
          <button type="button" class="v2-srib-audio-open" data-transcript-path="${esc(aud.abs)}" title="Open ${esc(aud.rel)} in full player"><span class="v2-srib-audio-ico" aria-hidden="true">♪</span><span class="v2-srib-audio-lbl">${esc(aud.base)}</span></button>
          <span class="v2-srib-audio-meta" data-srib-audio-meta></span>
        </div>
        <audio class="v2-srib-audio-el" controls preload="metadata" data-srib-audio-key="${esc(audioKey)}" src="${esc(url)}"></audio>
      </div>`);
    } else {
      audioCards.push(`<button type="button" class="v2-srib-img-chip is-audio" data-transcript-path="${esc(aud.abs)}" title="Open ${esc(aud.abs)}"><span class="v2-srib-img-ico" aria-hidden="true">♪</span><span>${esc(aud.rel)}</span></button>`);
    }
  }

  const all = [...cards, ...audioCards];
  return all.length ? `<div class="v2-srib-media">${all.join('')}</div>` : '';
}

function renderSubagentsSection(rawStep) {
  const subs = rawStep.subagents;
  if (!Array.isArray(subs) || !subs.length) return '';
  return `<div class="v2-srib-subs">${subs.map(s => {
    const isRun = s.status === 'running';
    const isErr = s.status === 'failed';
    const tone = isRun ? 'live' : isErr ? 'bad' : 'ok';
    const glyph = isRun ? '●' : isErr ? '✗' : '✓';
    const openBtn = s.sessionId
      ? `<button type="button" class="v2-srib-sub-open" data-open-subagent-id="${esc(s.sessionId)}" data-open-subagent-agent="agy" data-open-subagent-title="${esc(s.title || s.role || 'Subagent')}">Open ↗</button>`
      : '';
    const stepsHtml = Array.isArray(s.steps) && s.steps.length
      ? `<div class="v2-srib-sub-steps">${s.steps.slice(-6).map(st => `<div>⚙ ${esc(st)}</div>`).join('')}</div>`
      : '';
    const textBody = s.text || s.summary || '';
    return `<div class="v2-srib-sub-card" data-tone="${tone}">
      <div class="v2-srib-sub-hdr">
        <span class="v2-srib-sub-st">${glyph} ${esc(s.title || s.role || 'Subagent')}</span>
        ${openBtn}
      </div>
      ${stepsHtml}
      ${textBody ? `<pre class="v2-srib-sub-txt">${esc(textBody.slice(0, 1200))}${textBody.length > 1200 ? '…' : ''}</pre>` : ''}
    </div>`;
  }).join('')}</div>`;
}

function renderLinkifiedTextLines(text, { cwd, knownPaths, maxLines, showAll, stepId, kind }) {
  const allLines = String(text || '').split('\n');
  const totalLines = allLines.length;
  const clipped = !showAll && maxLines > 0 && totalLines > maxLines;
  const visible = clipped ? allLines.slice(0, maxLines).join('\n') : text;
  const html = linkifyPathsInText(visible, { cwd, knownPaths });
  const moreBtn = clipped
    ? `<button type="button" class="v2-srib-more-btn" data-srib-show-full="${esc(stepId)}" data-srib-full-kind="${esc(kind)}">show all ${totalLines} lines (+${totalLines - maxLines} more)</button>`
    : (showAll && maxLines > 0 && totalLines > maxLines
        ? `<button type="button" class="v2-srib-more-btn" data-srib-show-full="${esc(stepId)}" data-srib-full-kind="${esc(kind)}">show fewer lines</button>`
        : '');
  return { html, moreBtn, totalLines };
}

function renderInlineOutputBlock(rawStep, state, { cwd, knownPaths, defaultShortLines, defaultShortChars }) {
  const cleanOut = rawStep.cleanOutput;
  if (!cleanOut) {
    if (!rawStep.done && rawStep.category === 'run' && rawStep.phase !== 'args' && rawStep.phase !== 'ready') {
      return `<div class="v2-srib-waiting">running… waiting for output</div>`;
    }
    return '';
  }

  const nLines = countOutputLines(cleanOut);
  const isShort = nLines <= defaultShortLines && cleanOut.length <= defaultShortChars;
  const hasPref = Object.prototype.hasOwnProperty.call(state.stepOutputOpen, rawStep.id);
  const isOpen = hasPref
    ? Boolean(state.stepOutputOpen[rawStep.id])
    : (isShort || rawStep.isError || !rawStep.done);

  const labelWord = rawStep.isError ? 'error' : 'output';
  const lineSummary = `${nLines} ${nLines === 1 ? 'line' : 'lines'}`;

  if (!isOpen) {
    const preview = firstResultLine(cleanOut, 88);
    return `<button type="button" class="v2-srib-out-toggle ${rawStep.isError ? 'is-err' : ''}" data-srib-toggle-out="${esc(rawStep.id)}" aria-expanded="false">
      <span class="v2-srib-out-caret">▸</span>
      <span class="v2-srib-out-lbl">${esc(labelWord)} · ${esc(lineSummary)}</span>
      ${preview ? `<span class="v2-srib-out-prev">— ${esc(preview)}</span>` : ''}
    </button>`;
  }

  const showAll = state.stepOutputFull.has(rawStep.id);
  const body = rawStep.done
    ? renderLinkifiedTextLines(cleanOut, { cwd, knownPaths, maxLines: INLINE_OUT_PREVIEW_LINES, showAll, stepId: rawStep.id, kind: 'out' })
    : { html: esc(cleanOut), moreBtn: '', totalLines: nLines };

  return `<div class="v2-srib-out-box ${rawStep.isError ? 'is-err' : ''}">
    <button type="button" class="v2-srib-out-hdr" data-srib-toggle-out="${esc(rawStep.id)}" aria-expanded="true" title="Collapse output">
      <span class="v2-srib-out-caret open">▸</span>
      <span>${esc(labelWord)}</span>
      <span class="v2-srib-out-meta">${esc(lineSummary)}${!rawStep.done ? ' · live' : ''}</span>
    </button>
    <pre class="v2-srib-pre">${body.html}</pre>
    ${body.moreBtn}
  </div>`;
}

function renderReadOrToolTarget(rawStep, cwd, knownPaths) {
  const b = rawStep.block || rawStep;
  const args = rawStep.args || {};
  const isPreparing = !rawStep.done && (rawStep.phase === 'args' || rawStep.phase === 'ready');
  const parsed = (isPreparing && rawStep.rawArgs) ? parseBlockStreamingArgs(b) : null;
  const prepProg = isPreparing ? formatStreamingProgress(parsed, rawStep.rawArgs.length) : '';

  // Clean 1-line clickable target bar for file reads (`read_file`, `view_file`, `read`)
  const lowName = (rawStep.cleanName || rawStep.toolName || '').toLowerCase();
  const isSimpleRead = /^(read|read_file|view_file|view_file_outline|view_code_item|open_file|ls|list_dir)$/.test(lowName);
  if (isSimpleRead && rawStep.absPath) {
    const startLine = args.StartLine ?? args.offset ?? args.start_line ?? null;
    const endLine = args.EndLine ?? args.end_line ?? null;
    const limit = args.limit ?? null;
    const jumpPath = (startLine != null && Number(startLine) > 1)
      ? `${rawStep.absPath}:${Number(startLine)}`
      : rawStep.absPath;
    let rangeLbl = '';
    if (startLine != null && endLine != null) rangeLbl = `L${startLine}–${endLine}`;
    else if (startLine != null && limit != null) rangeLbl = `L${startLine} (+${limit})`;
    else if (startLine != null) rangeLbl = `from L${startLine}`;

    return {
      html: `<div class="v2-srib-target-bar">
        <span class="v2-srib-tool-tag">${esc(rawStep.cleanName || rawStep.toolName)}</span>
        <button type="button" class="v2-srib-target-path" data-transcript-path="${esc(jumpPath)}" title="Open ${esc(jumpPath)}">${esc(rawStep.filePath || rawStep.absPath)}</button>
        ${rangeLbl ? `<span class="v2-srib-range">${esc(rangeLbl)}</span>` : ''}
        ${isPreparing ? `<span class="v2-srib-live-pill">● ${esc(prepProg || 'writing…')}</span>` : ''}
      </div>`,
      simplifiedArgs: true,
    };
  }

  const argsDisplay = formatToolArgsDisplay(b, { maxChars: 2800 });
  if (!argsDisplay) return { html: '', simplifiedArgs: false };
  const bodyHtml = isPreparing ? esc(argsDisplay) : linkifyPathsInText(argsDisplay, { cwd, knownPaths });
  return {
    html: `<div class="v2-srib-args-box">
      <div class="v2-srib-box-hdr">
        <span class="v2-srib-tool-tag">${esc(rawStep.cleanName || rawStep.toolName)}</span>
        ${isPreparing ? `<span class="v2-srib-live-pill">● ${esc(prepProg || 'writing…')}</span>` : ''}
      </div>
      <pre class="v2-srib-pre">${bodyHtml}</pre>
    </div>`,
    simplifiedArgs: false,
  };
}

function renderStepEvidence(step, effectivePass, state, ctx, fmtOpts, knownPaths) {
  const cwd = ctx.cwd || '';
  const rawStep = step.raw;
  const metaStep = step.meta;
  const p1Step = step.p1;

  const isEdit = rawStep.category === 'edit';
  const isRun = rawStep.category === 'run';
  const cmdText = isRun ? extractShellCmd(rawStep.args, rawStep.block || rawStep) : '';
  const convId = (ctx.node && ctx.node.conversationId) || '';

  const showInlineThink = state.showThinking && rawStep.thinkingBefore;
  const mediaHtml = collectStepMedia(rawStep, cwd, ctx);
  const subagentsHtml = renderSubagentsSection(rawStep);

  let primaryHtml = '';
  let inlineShowsArgs = false;
  let inlineShowsOutput = false;

  if (isEdit) {
    const diffHtml = rawStep.diffLines.length
      ? renderDiff(rawStep, metaStep, ctx, fmtOpts)
      : renderStreamingEditPreview(rawStep);
    primaryHtml += diffHtml;
    if (rawStep.isError && rawStep.cleanOutput) {
      primaryHtml += renderInlineOutputBlock(rawStep, state, {
        cwd,
        knownPaths,
        defaultShortLines: SHORT_TOOL_OUT_LINES,
        defaultShortChars: SHORT_TOOL_OUT_CHARS,
      });
      inlineShowsOutput = true;
    }
  } else if (isRun && cmdText) {
    inlineShowsArgs = true;
    inlineShowsOutput = true;
    const isPreparing = !rawStep.done && (rawStep.phase === 'args' || rawStep.phase === 'ready');
    const isBg = !rawStep.done && rawStep.phase === 'background';
    const cmdCwd = rawStep.args && (rawStep.args.Cwd || rawStep.args.cwd) ? String(rawStep.args.Cwd || rawStep.args.cwd) : '';
    const shortCwd = cmdCwd ? shortenDisplayPath(cmdCwd, cwd) : '';
    const exEntry = convId ? toolExplainCache.get(explainCacheKey(convId, ctx.node.id, rawStep.callId)) : null;
    const exLabel = exEntry && exEntry.state === 'loading'
      ? 'explaining…'
      : (exEntry && exEntry.state === 'done' && exEntry.open ? 'hide explanation' : 'explain');
    const exHtml = renderToolExplainHtml(exEntry);

    const showAllCmd = state.stepCmdFull.has(rawStep.id);
    const cmdRendered = rawStep.done
      ? renderLinkifiedTextLines(cmdText, { cwd, knownPaths, maxLines: INLINE_CMD_PREVIEW_LINES, showAll: showAllCmd, stepId: rawStep.id, kind: 'cmd' })
      : { html: esc(cmdText), moreBtn: '' };

    const cmdCardHtml = `<div class="v2-srib-cmd-box">
      <div class="v2-srib-box-hdr">
        <span class="v2-srib-cmd-lbl">$ command${shortCwd ? ` <span class="v2-srib-cmd-cwd">${esc(shortCwd)}</span>` : ''}${isPreparing ? ` <span class="v2-srib-live-pill">· ${rawStep.phase === 'ready' ? 'ready to run' : 'writing…'}</span>` : isBg ? ' <span class="v2-srib-live-pill">· background</span>' : ''}</span>
        <span class="v2-srib-box-acts">
          ${convId ? `<button type="button" data-srib-explain="${esc(rawStep.id)}" title="Explain what this command does in plain words">${esc(exLabel)}</button>` : ''}
          <button type="button" data-srib-copy="${esc(rawStep.id)}" title="Copy full command">${state.copiedStepId === rawStep.id ? 'copied ✓' : 'copy'}</button>
        </span>
      </div>
      <pre class="v2-srib-pre v2-srib-cmd-pre">${cmdRendered.html}</pre>
      ${cmdRendered.moreBtn}
      ${exHtml}
    </div>`;

    const outHtml = renderInlineOutputBlock(rawStep, state, {
      cwd,
      knownPaths,
      defaultShortLines: SHORT_RUN_OUT_LINES,
      defaultShortChars: SHORT_RUN_OUT_CHARS,
    });
    primaryHtml += cmdCardHtml + outHtml;
  } else {
    const tgt = renderReadOrToolTarget(rawStep, cwd, knownPaths);
    primaryHtml += tgt.html;
    inlineShowsArgs = Boolean(tgt.html) && !tgt.simplifiedArgs;
    if (rawStep.cleanOutput || !rawStep.done) {
      primaryHtml += renderInlineOutputBlock(rawStep, state, {
        cwd,
        knownPaths,
        defaultShortLines: SHORT_TOOL_OUT_LINES,
        defaultShortChars: SHORT_TOOL_OUT_CHARS,
      });
      inlineShowsOutput = true;
    }
  }

  // Secondary on-demand evidence tabs (arguments for edit/read, raw output for edit, reasoning, pass 1 draft).
  const activeTab = state.stepEvidence[rawStep.id] !== undefined
    ? state.stepEvidence[rawStep.id]
    : null;

  let paneHtml = '';
  if (activeTab === 'args') {
    let txt = '';
    if (rawStep.args && Object.keys(rawStep.args).length) {
      try { txt = JSON.stringify(rawStep.args, null, 2); } catch { txt = '{}'; }
    } else {
      txt = rawStep.rawArgs || cmdText || '{}';
    }
    paneHtml = `<div class="v2-srib-ev-pane"><pre>${linkifyPathsInText(txt, { cwd, knownPaths })}</pre></div>`;
  } else if (activeTab === 'output') {
    const outTxt = rawStep.cleanOutput || '(no output)';
    paneHtml = `<div class="v2-srib-ev-pane"><pre>${linkifyPathsInText(outTxt, { cwd, knownPaths })}</pre></div>`;
  } else if (activeTab === 'think') {
    const t = rawStep.thinkingBefore;
    paneHtml = `<div class="v2-srib-ev-pane"><div class="v2-srib-think-md md">${t ? renderMarkdownBuiltin(t) : '<p class="think">(no reasoning recorded)</p>'}</div></div>`;
  } else if (activeTab === 'pass1') {
    paneHtml = `<div class="v2-srib-ev-pane"><p class="think"><strong>Pass 1 live note:</strong> ${fmtInline(p1Step.headline || '', fmtOpts)} — ${fmtInline(p1Step.why || '', fmtOpts)}</p></div>`;
  }

  const extraLinks = [];
  if (!inlineShowsArgs) {
    extraLinks.push(`<button type="button" class="${activeTab === 'args' ? 'active' : ''}" data-srib-ev-step="${esc(rawStep.id)}" data-srib-ev-tab="args">${cmdText ? 'command' : 'arguments'}</button>`);
  }
  if (!inlineShowsOutput && rawStep.cleanOutput) {
    extraLinks.push(`<button type="button" class="${activeTab === 'output' ? 'active' : ''}" data-srib-ev-step="${esc(rawStep.id)}" data-srib-ev-tab="output">output${rawStep.isError ? ' (error)' : ''}</button>`);
  }
  if (rawStep.thinkingBefore && !state.showThinking) {
    extraLinks.push(`<button type="button" class="${activeTab === 'think' ? 'active' : ''}" data-srib-ev-step="${esc(rawStep.id)}" data-srib-ev-tab="think">reasoning</button>`);
  }
  if (effectivePass === 'pass2' && p1Step && p1Step.why && p1Step.why !== metaStep.why) {
    extraLinks.push(`<button type="button" class="${activeTab === 'pass1' ? 'active' : ''}" data-srib-ev-step="${esc(rawStep.id)}" data-srib-ev-tab="pass1">pass 1 draft</button>`);
  }

  return `<div class="v2-srib-detail">
    ${showInlineThink ? `<div class="v2-srib-think-inline"><div class="v2-srib-think-lbl">reasoning</div><div class="v2-srib-think-md md">${renderMarkdownBuiltin(rawStep.thinkingBefore)}</div></div>` : ''}
    ${subagentsHtml}
    ${mediaHtml}
    ${primaryHtml}
    ${extraLinks.length ? `<div class="v2-srib-ev-links">${extraLinks.join('')}</div>` : ''}
    ${paneHtml}
  </div>`;
}

function stepSummaryRight(step) {
  const bits = [];
  const paths = Array.isArray(step.raw.paths) ? step.raw.paths : [];

  if (paths.length > 1) {
    for (const p of paths.slice(0, 2)) {
      const isImg = RASTER_IMAGE_EXT_RE.test(p.base);
      const isAud = !isImg && AUDIO_EXT_RE.test(p.base);
      const cls = isImg ? ' is-img' : isAud ? ' is-audio' : '';
      const ico = isImg ? '<span class="v2-srib-file-ico" aria-hidden="true">▣</span>' : isAud ? '<span class="v2-srib-file-ico" aria-hidden="true">♪</span>' : '';
      bits.push(`<button type="button" class="v2-srib-file-btn${cls}" data-transcript-path="${esc(p.abs)}" title="Open ${esc(p.abs)}">${ico}${esc(p.base)}</button>`);
    }
    if (paths.length > 2) bits.push(`<span class="v2-srib-more-files">+${paths.length - 2}</span>`);
  } else {
    const file = step.raw.filePath ? step.raw.filePath.split(/[\\/]/).pop() : '';
    if (file) {
      const target = step.raw.absPath || step.raw.filePath;
      const isImg = RASTER_IMAGE_EXT_RE.test(file);
      const isAud = !isImg && AUDIO_EXT_RE.test(file);
      const cls = isImg ? ' is-img' : isAud ? ' is-audio' : '';
      const ico = isImg ? '<span class="v2-srib-file-ico" aria-hidden="true">▣</span>' : isAud ? '<span class="v2-srib-file-ico" aria-hidden="true">♪</span>' : '';
      bits.push(`<button type="button" class="v2-srib-file-btn${cls}" data-transcript-path="${esc(target)}" title="Open ${esc(target)}">${ico}${esc(file)}</button>`);
    }
  }

  if (step.raw.diffStats && (step.raw.diffStats.add || step.raw.diffStats.del)) {
    bits.push(`<span><span class="plus">+${step.raw.diffStats.add}</span> <span class="minus">−${step.raw.diffStats.del}</span></span>`);
  }
  if (step.kind === 'run') {
    const cmd = shortCmdLabel(step.raw);
    if (cmd && !paths.length && !step.raw.filePath) bits.push(`<span>${esc(cmd)}</span>`);
    if (!step.raw.done) {
      const pLbl = step.raw.phase === 'args' ? 'writing…'
        : step.raw.phase === 'ready' ? 'ready'
        : step.raw.phase === 'background' ? 'background'
        : 'running…';
      bits.push(`<span class="v2-srib-run-badge">${esc(pLbl)}</span>`);
    } else if (step.runOutcome === 'failed') {
      bits.push(`<span class="v2-srib-run-badge failed">failed</span>`);
    } else if (step.runOutcome === 'passed' && isVerificationCmd(step.raw)) {
      bits.push(`<span class="v2-srib-run-badge passed">passed</span>`);
    }
  } else if (!step.raw.done) {
    const pLbl = step.raw.phase === 'args' ? 'writing…' : 'running…';
    bits.push(`<span class="v2-srib-run-badge">${esc(pLbl)}</span>`);
  }
  if (step.kind === 'deliver' && !paths.length && !step.raw.filePath) {
    const t = String(step.raw.cleanName || step.raw.toolName || '').replace(/^cg_|^chattering_/, '').slice(0, 18);
    if (t) bits.push(`<span>${esc(t)}</span>`);
  }
  if (step.kind === 'mistake' && step.aiMistake && step.aiMistake.label) {
    bits.push(`<span class="v2-srib-slip-lbl">${esc(step.aiMistake.label)}</span>`);
  }
  return bits.join('');
}

function formatWhisperHtml(model, focusStepId) {
  if (focusStepId) {
    const s = model.stepById.get(focusStepId);
    if (s) {
      const cls = s.kind === 'mistake' ? 'w-mistake' : s.kind === 'edit' ? 'w-edit' : '';
      const hlCls = s.narrationStage === 'raw' ? ' class="is-raw"' : '';
      const out = s.kind === 'run' && s.runOutcome === 'failed'
        ? ' <span class="v2-srib-run-badge failed">failed</span>'
        : '';
      return `<span class="v2-srib-wsym ${cls}" data-kind="${esc(s.kind)}">${kindSymbolSvg(s.kind)}</span><strong${hlCls}>${fmtInline(s.headline, { interactive: false })}</strong>${out}`;
    }
  }
  if (model.isRunning) {
    const last = model.steps[model.steps.length - 1];
    if (model.liveStatus) return `<strong>${esc(model.liveStatus)}</strong>`;
    if (last) {
      const hlCls = last.narrationStage === 'raw' ? ' class="is-raw"' : '';
      return `<span class="v2-srib-wsym" data-kind="${esc(last.kind)}">${kindSymbolSvg(last.kind)}</span><strong${hlCls}>${fmtInline(last.headline, { interactive: false })}</strong>`;
    }
    return '<strong>working…</strong>';
  }
  const bits = [];
  if (model.filesEditedCount) bits.push(`${model.filesEditedCount} file${model.filesEditedCount === 1 ? '' : 's'} edited`);
  const slipN = model.steps.filter(s => s.isAiMistake).length;
  if (slipN > 0) bits.push(`<span class="w-mistake">${slipN} AI slip${slipN === 1 ? '' : 's'}</span>`);
  if (!bits.length && model.steps.length) {
    const last = model.steps[model.steps.length - 1];
    bits.push(last.narrationStage === 'raw' ? `<span class="is-raw">${esc(last.headline)}</span>` : esc(last.headline));
  }
  return bits.join(' · ');
}

function isRewriteExpected(model, ctx) {
  if (model.narrationStatus === 'pending') return true;
  if (model.draftCount > 0 && model.finalCount < model.steps.length && model.narrationStatus !== 'error') return true;
  if (model.isRunning && Boolean(ctx && ctx.canNarrate)) return true;
  return false;
}

function renderNarrationStatus(model, ctx, { compact = false, isPrimaryGroup = true, healthTagHtml = '' } = {}) {
  const total = model.steps.length;
  const summarized = model.summarizedCount;
  const rawN = model.rawCount;
  const draftN = model.draftCount;
  const finalN = model.finalCount;
  const canNar = Boolean(ctx && ctx.canNarrate);
  const partialCount = summarized > 0 && rawN > 0 ? `${summarized}/${total}` : '';

  // 1. Actively writing live notes (Pass 1) or final story (Pass 2)
  if (model.narrationStatus === 'pending') {
    const isP1 = model.narrationPass === 'pass1';
    const p2Progress = !isP1 && finalN > 0 && finalN < total ? `${finalN}/${total}` : '';
    const title = isP1
      ? (rawN > 0
          ? `${summarized} of ${total} steps summarized so far; ${rawN} raw ${rawN === 1 ? 'step' : 'steps'} awaiting live notes, then a final rewrite on finish`
          : 'Updating live notes; a final full-story rewrite runs when the turn finishes')
      : (p2Progress
          ? `Rewriting the complete turn into a connected final story (${finalN} of ${total} steps finalized)`
          : rawN > 0
            ? `Rewriting the complete turn into a connected final story (${summarized} of ${total} already have live notes)`
            : 'Rewriting the complete turn into a connected final story');
    if (compact) {
      const lbl = isP1
        ? (partialCount ? `noting ${partialCount}` : 'noting…')
        : (p2Progress ? `story ${p2Progress}` : 'writing story…');
      return `<span class="v2-srib-nar-pill is-pending" data-nar-state="pending" title="${esc(title)}"><span class="v2-srib-nar-dot is-pending" aria-hidden="true"></span><span>${esc(lbl)}</span></span>`;
    }
    const lbl = isP1
      ? (partialCount ? `writing live notes · ${partialCount}` : 'writing live notes…')
      : (p2Progress
          ? `writing story · ${p2Progress}`
          : (partialCount ? `writing story · ${partialCount} noted` : 'writing story…'));
    return `<span class="v2-srib-status is-pending" data-nar-state="pending" title="${esc(title)}"><span class="v2-srib-nar-dot is-pending" aria-hidden="true"></span><span>${esc(lbl)}</span></span>`;
  }

  // 2. Final Pass 2 health checkup ready on primary group
  if (healthTagHtml) {
    if (compact) return healthTagHtml;
    const leftover = [];
    if (rawN > 0) leftover.push(`${rawN} raw`);
    if (draftN > 0) leftover.push(`${draftN} draft`);
    if (!leftover.length) return healthTagHtml;
    return `${healthTagHtml}<span class="v2-srib-status is-raw" data-nar-state="partial" title="Some steps were not covered by the final rewrite">${esc(leftover.join(' · '))}</span>`;
  }

  // 3. Narration error (keep collapsed view quiet; show partial coverage + retry when open)
  if (model.narrationStatus === 'error') {
    if (compact || !isPrimaryGroup) return '';
    const part = partialCount ? ` · ${partialCount} noted` : '';
    return `<span class="v2-srib-status is-err" data-nar-state="error" title="${esc(model.narrationError || '')}">story unavailable${esc(part)}</span><button type="button" class="v2-srib-tlink" data-srib-action="retry-story">retry</button>`;
  }

  // 4. Pass 1 live notes present, final Pass 2 rewrite still to come
  if (draftN > 0 && finalN < total) {
    const title = rawN > 0
      ? `${summarized} of ${total} steps have Pass 1 live notes; ${rawN} raw ${rawN === 1 ? 'step' : 'steps'} and the final story rewrite are still to come`
      : 'Pass 1 live notes written; full-context Pass 2 rewrite still to come';
    if (compact) {
      const lbl = partialCount ? `${partialCount} noted` : 'live notes';
      return `<span class="v2-srib-nar-pill is-draft" data-nar-state="draft" title="${esc(title)}"><span class="v2-srib-nar-dot is-draft" aria-hidden="true"></span><span>${esc(lbl)}</span></span>`;
    }
    const lbl = partialCount
      ? `live notes · ${partialCount}`
      : (model.isRunning ? 'live notes · final rewrite on finish' : 'live notes · final rewrite pending');
    const actionBtn = (!model.isRunning && canNar && isPrimaryGroup)
      ? '<button type="button" class="v2-srib-tlink" data-srib-action="retry-story">write story</button>'
      : '';
    return `<span class="v2-srib-status is-draft" data-nar-state="draft" title="${esc(title)}"><span class="v2-srib-nar-dot is-draft" aria-hidden="true"></span><span>${esc(lbl)}</span></span>${actionBtn}`;
  }

  // 5. No summaries yet (pure raw)
  if (rawN > 0 && summarized === 0) {
    if (model.isRunning && canNar) {
      const title = 'Raw steps — plain-language live notes will appear once a few steps finish';
      if (compact) {
        return `<span class="v2-srib-nar-pill is-raw" data-nar-state="raw" title="${esc(title)}"><span class="v2-srib-nar-dot is-raw" aria-hidden="true"></span><span>raw</span></span>`;
      }
      return `<span class="v2-srib-status is-raw" data-nar-state="raw" title="${esc(title)}"><span class="v2-srib-nar-dot is-raw" aria-hidden="true"></span><span>live notes coming…</span></span>`;
    }
    if (!compact && !model.isRunning && canNar && isPrimaryGroup) {
      return `<span class="v2-srib-status is-raw" data-nar-state="raw" title="Steps have not been summarized yet"><span class="v2-srib-nar-dot is-raw" aria-hidden="true"></span><span>not summarized</span></span><button type="button" class="v2-srib-tlink" data-srib-action="retry-story">narrate</button>`;
    }
  }

  return '';
}

function renderStepList(model, state, ctx, fmtOpts, knownPaths) {
  const rewriteComing = isRewriteExpected(model, ctx);
  const rowsHtml = model.steps.map(step => {
    const isOpen = state.openSteps.has(step.id);
    const isLinked = state.hoveredStepId === step.id;
    const isFlashed = state.flashStepId === step.id;
    const aiM = step.aiMistake;
    const stage = step.narrationStage || 'raw';
    const hdrTitle = stage === 'raw'
      ? (rewriteComing ? 'Not yet summarized — plain-language rewrite coming' : 'Raw step — not yet summarized')
      : (stage === 'draft'
          ? (model.narrationStatus === 'pending' && model.narrationPass === 'pass2'
              ? 'Live note (Pass 1) — rewriting full story…'
              : 'Live note (Pass 1) — final rewrite still to come')
          : '');

    const thinkAbove = !isOpen && state.showThinking && step.raw.thinkingBefore
      ? `<div class="v2-srib-think-inline is-above"><div class="v2-srib-think-lbl">reasoning</div><div class="v2-srib-think-md md">${renderMarkdownBuiltin(step.raw.thinkingBefore)}</div></div>`
      : '';

    let bodyHtml = '';
    if (isOpen) {
      const recStep = aiM && aiM.recoveredBy ? model.stepById.get(aiM.recoveredBy) : null;
      const snagHtml = aiM ? `<div class="v2-srib-snag">
        <div><strong>${esc(aiM.label || 'AI slip')}:</strong> ${fmtInline(aiM.whatTheAiDid || step.why, fmtOpts)}
        ${recStep ? `<button type="button" class="v2-srib-jump" data-srib-jump="${esc(recStep.id)}" title="${esc(recStep.headline)}">see the fix ↓</button>` : ''}</div>
        ${aiM.howToPrevent ? `<div class="v2-srib-snag-prev"><em>Takeaway:</em> ${fmtInline(aiM.howToPrevent, fmtOpts)}</div>` : ''}
      </div>` : '';

      const whyHtml = step.why
        ? `<p class="v2-srib-why">${fmtInline(step.why, fmtOpts)}${stage === 'draft' ? '<span class="v2-srib-why-stage"> · live note</span>' : ''}</p>`
        : (stage === 'raw' && rewriteComing
            ? '<p class="v2-srib-why is-raw-note">Raw step — plain-language note coming.</p>'
            : '');

      bodyHtml = `<div class="v2-srib-row-body">
        ${snagHtml}
        ${whyHtml}
        ${renderStepEvidence(step, model.effectivePass, state, ctx, fmtOpts, knownPaths)}
      </div>`;
    }

    return `${thinkAbove}<div class="v2-srib-row ${isOpen ? 'is-open' : ''} ${isLinked ? 'is-linked' : ''} ${isFlashed ? 'is-flashed' : ''}" data-kind="${esc(step.kind)}" data-narration="${esc(stage)}" data-srib-row="${esc(step.id)}">
      <div class="v2-srib-row-hdr" role="button" tabindex="0" data-srib-toggle="${esc(step.id)}" aria-expanded="${isOpen ? 'true' : 'false'}"${hdrTitle ? ` title="${esc(hdrTitle)}"` : ''}>
        <span class="v2-srib-sym" aria-hidden="true">${kindSymbolSvg(step.kind)}</span>
        <span class="v2-srib-hl">${fmtInline(step.headline, { interactive: false })}</span>
        <span class="v2-srib-right">${stepSummaryRight(step)}</span>
      </div>
      ${bodyHtml}
    </div>`;
  }).join('');

  const trailingThinkHtml = state.showThinking && ctx.trailingThinking
    ? `<div class="v2-srib-think-inline is-above"><div class="v2-srib-think-lbl">reasoning</div><div class="v2-srib-think-md md">${renderMarkdownBuiltin(ctx.trailingThinking)}</div></div>`
    : '';

  return `<div class="v2-srib-list">${rowsHtml}${trailingThinkHtml}</div>`;
}

// ---------------------------------------------------------------------------
// Global-scroll tracking & viewport math (zero internal scrollbox)
// ---------------------------------------------------------------------------

function findGlobalScroller(hostEl) {
  if (!hostEl || typeof hostEl.closest !== 'function') return null;
  return hostEl.closest('.timeline-scroll') || (typeof document !== 'undefined' ? document.scrollingElement : null);
}

function getViewportBounds(scroller) {
  if (!scroller) return { top: 0, bottom: typeof window !== 'undefined' ? window.innerHeight : 900 };
  if (typeof document !== 'undefined' && (scroller === document.scrollingElement || scroller === document.documentElement || scroller === document.body)) {
    return { top: 0, bottom: typeof window !== 'undefined' ? window.innerHeight : 900 };
  }
  const r = scroller.getBoundingClientRect();
  return { top: r.top, bottom: r.bottom };
}

function getStickyTopOffset(hostEl) {
  if (!hostEl || typeof window === 'undefined') return 0;
  const dock = hostEl.querySelector('.v2-srib-dock');
  if (dock) {
    const topPx = parseFloat(window.getComputedStyle(dock).top || '0');
    if (Number.isFinite(topPx) && topPx > 0) return topPx;
  }
  const root = hostEl.closest('.v2-chat-root');
  if (root && root.classList.contains('is-head-floating') && !root.classList.contains('is-head-hidden')) {
    return 40;
  }
  return 0;
}

function syncGlobalScrollTracking(hostEl, isOpen) {
  const scroller = findGlobalScroller(hostEl);
  if (!scroller) return;
  const target = (typeof document !== 'undefined' && (scroller === document.scrollingElement || scroller === document.documentElement || scroller === document.body))
    ? window
    : scroller;

  let tracker = scrollerTrackers.get(target);
  if (isOpen) {
    if (!tracker) {
      tracker = { hosts: new Set(), raf: 0 };
      const onScroll = () => {
        if (tracker.raf) return;
        tracker.raf = requestAnimationFrame(() => {
          tracker.raf = 0;
          for (const h of [...tracker.hosts]) {
            if (!h.isConnected || !h._sribCtx) {
              tracker.hosts.delete(h);
              continue;
            }
            const st = widgetStates.get(h._sribCtx.widgetKey);
            if (!st || !st.treeOpen) {
              tracker.hosts.delete(h);
              continue;
            }
            updateInViewPlayhead(h, h._sribCtx);
          }
        });
      };
      target.addEventListener('scroll', onScroll, { passive: true });
      scrollerTrackers.set(target, tracker);
    }
    tracker.hosts.add(hostEl);
  } else if (tracker) {
    tracker.hosts.delete(hostEl);
  }
}

function updateInViewPlayhead(hostEl, ctx) {
  if (!hostEl || !ctx) return;
  const state = getWidgetState(ctx.widgetKey);
  if (!state.treeOpen) return;
  const scroller = findGlobalScroller(hostEl);
  const block = hostEl.querySelector('.v2-srib-block');
  const dock = hostEl.querySelector('.v2-srib-dock');
  const list = hostEl.querySelector('.v2-srib-list');
  if (!block || !dock || !list) return;

  const vp = getViewportBounds(scroller);
  const stickyTop = getStickyTopOffset(hostEl);
  const blockRect = block.getBoundingClientRect();
  const dockRect = dock.getBoundingClientRect();
  const listRect = list.getBoundingClientRect();

  // Visually distinguish when the dock is pinned at the top while scrolling inside this ribbon.
  const isStuck = blockRect.top < vp.top + stickyTop - 1 && blockRect.bottom > dockRect.bottom + 20;
  dock.classList.toggle('is-stuck', isStuck);

  let bestId = null;
  if (listRect.bottom > dockRect.bottom + 8 && listRect.top < vp.bottom - 8) {
    const rows = list.querySelectorAll('.v2-srib-row[data-srib-row]');
    for (const el of rows) {
      const r = el.getBoundingClientRect();
      if (r.bottom > dockRect.bottom + 24) {
        bestId = el.dataset.sribRow || null;
        break;
      }
    }
  }

  if (bestId === state.inViewStepId) return;
  state.inViewStepId = bestId;
  for (const el of hostEl.querySelectorAll('.v2-srib-hit.is-inview')) el.classList.remove('is-inview');
  if (bestId) {
    const seg = hostEl.querySelector(`.v2-srib-hit[data-srib-step="${cssEsc(bestId)}"]`);
    if (seg) seg.classList.add('is-inview');
  }
  if (!state.hoveredStepId) {
    const whisper = hostEl.querySelector('.v2-srib-whisper');
    if (whisper) {
      const model = buildRenderModel(ctx.sliceSteps, ctx.narration, ctx.node.status);
      whisper.innerHTML = formatWhisperHtml(model, bestId);
    }
  }
}

function paintWidget(hostEl, ctx, { preserveScroll = true, anchorStepId = null, anchorDock = false } = {}) {
  const { widgetKey, sliceSteps, allSteps, narration, node, cwd, isPrimaryGroup } = ctx;
  const state = getWidgetState(widgetKey);
  const model = buildRenderModel(sliceSteps, narration, node.status);
  const total = model.steps.length;

  const globalScroller = findGlobalScroller(hostEl);
  let anchorKind = null; // 'row' | 'dock'
  let anchorId = null;
  let anchorBeforeTop = null;

  if (globalScroller) {
    if (anchorStepId) {
      const prevRow = hostEl.querySelector(`.v2-srib-row[data-srib-row="${cssEsc(anchorStepId)}"]`);
      if (prevRow) {
        anchorKind = 'row';
        anchorId = anchorStepId;
        anchorBeforeTop = prevRow.getBoundingClientRect().top;
      }
    } else if (anchorDock) {
      const prevDock = hostEl.querySelector('.v2-srib-dock');
      if (prevDock) {
        anchorKind = 'dock';
        anchorBeforeTop = prevDock.getBoundingClientRect().top;
      }
    } else if (preserveScroll && state.treeOpen) {
      const atBottom = globalScroller.scrollHeight - globalScroller.scrollTop - globalScroller.clientHeight <= 28;
      if (!atBottom) {
        const vp = getViewportBounds(globalScroller);
        const prevDock = hostEl.querySelector('.v2-srib-dock');
        const topEdge = prevDock ? prevDock.getBoundingClientRect().bottom : vp.top;
        for (const el of hostEl.querySelectorAll('.v2-srib-row[data-srib-row]')) {
          const r = el.getBoundingClientRect();
          if (r.height > 0 && r.bottom > topEdge + 4 && r.top < vp.bottom) {
            anchorKind = 'row';
            anchorId = el.dataset.sribRow;
            anchorBeforeTop = r.top;
            break;
          }
        }
      }
    }
  }

  const knownFileMap = buildKnownFileMap(allSteps || sliceSteps, cwd);
  const knownPaths = [...knownFileMap.keys()];
  const canCandidate = Boolean(ctx.convKey && typeof window !== 'undefined' && typeof window.wireTranscriptPathCandidates === 'function');
  const fmtOpts = { knownFileMap, cwd: cwd || '', canCandidate, interactive: true };

  const barsHtml = model.steps.map((s, idx) => {
    const w = segWidthPx(s, total);
    const isBreak = idx > 0 && model.steps[idx - 1].kind !== s.kind;
    const isOpen = state.treeOpen && state.openSteps.has(s.id);
    const isInView = state.treeOpen && state.inViewStepId === s.id;
    const isLinked = state.hoveredStepId === s.id;
    const stage = s.narrationStage || 'raw';
    return `<button type="button" class="v2-srib-hit ${isBreak ? 'is-break' : ''} ${isOpen ? 'is-open' : ''} ${isInView ? 'is-inview' : ''} ${isLinked ? 'is-linked' : ''}"
      style="width:${w}px"
      data-kind="${esc(s.kind)}"
      data-narration="${esc(stage)}"
      ${s.runOutcome ? `data-outcome="${esc(s.runOutcome)}"` : ''}
      data-srib-step="${esc(s.id)}"
      aria-label="${esc(kindName(s.kind))}: ${esc(s.headline)}${stage === 'raw' ? ' (not yet summarized)' : ''}">
      <span class="v2-srib-bar"></span>
    </button>`;
  }).join('');

  const pendingHtml = model.isRunning ? '<span class="v2-srib-pending"></span>' : '';

  const openCount = state.openSteps.size;
  const allOpen = total > 0 && openCount >= total;
  const canCollapse = openCount > 0 || state.checkupOpen;

  const aiRev = isPrimaryGroup && model.effectivePass === 'pass2' ? model.aiReview : null;
  const hasCheckup = Boolean(aiRev && (aiRev.verdict || (aiRev.lessons && aiRev.lessons.length)));
  const healthLabel = (aiRev && aiRev.health) || 'smooth';

  const healthTagHtml = hasCheckup
    ? `<button type="button" class="v2-srib-health ${state.checkupOpen ? 'is-open' : ''}" data-srib-action="toggle-checkup" data-health="${esc(healthLabel)}" title="How the AI handled this turn (click for notes)"><span class="v2-srib-hdot"></span><span>${esc(healthLabel)}</span>${state.treeOpen ? `<span class="v2-srib-hcaret">${state.checkupOpen ? '▾' : '▸'}</span>` : ''}</button>`
    : '';

  const statusLeftHtml = renderNarrationStatus(model, ctx, { compact: false, isPrimaryGroup, healthTagHtml });
  const collapsedRightHtml = renderNarrationStatus(model, ctx, { compact: true, isPrimaryGroup, healthTagHtml });

  // Constant-width static controls so opening/closing any row causes ZERO horizontal toolbar jitter.
  const dockSubHtml = state.treeOpen ? `<div class="v2-srib-dock-sub">
    <div class="v2-srib-dock-grp">${statusLeftHtml}</div>
    <div class="v2-srib-dock-grp">
      <button type="button" class="v2-srib-tlink ${state.showThinking ? 'active' : ''}" data-srib-action="toggle-think">thinking</button>
      <span class="v2-srib-sep">·</span>
      <button type="button" class="v2-srib-tlink ${allOpen ? 'is-disabled' : ''}" data-srib-action="expand-all">expand all</button>
      <span class="v2-srib-sep">·</span>
      <button type="button" class="v2-srib-tlink ${canCollapse ? 'active' : 'is-disabled'}" data-srib-action="collapse-all">collapse all</button>
    </div>
  </div>` : '';

  const lessonOrder = { context: 0, prompt: 1, system: 2 };
  const lessonNames = { context: 'Missing context', prompt: 'Next prompt', system: 'How it works' };
  const sortedLessons = ((aiRev && aiRev.lessons) || [])
    .slice()
    .sort((a, b) => (lessonOrder[a.kind] ?? 9) - (lessonOrder[b.kind] ?? 9));
  let prevLk = null;
  const lessonsHtml = sortedLessons.length ? `<div class="v2-srib-lessons">${sortedLessons.map(l => {
    const lbl = l.kind === prevLk ? '' : (lessonNames[l.kind] || 'Note');
    prevLk = l.kind;
    return `<div class="v2-srib-lesson-row"><span class="v2-srib-lk" data-lk="${esc(l.kind)}">${esc(lbl)}</span><span>${fmtInline(l.text, fmtOpts)}</span></div>`;
  }).join('')}</div>` : '';

  // Grows directly inside the sticky dock right under the smooth/bumpy button.
  const aiCheckupHtml = (state.treeOpen && state.checkupOpen && hasCheckup) ? `<div class="v2-srib-checkup">
    ${aiRev.verdict ? `<p class="v2-srib-verdict">${fmtInline(aiRev.verdict, fmtOpts)}</p>` : ''}
    ${lessonsHtml}
  </div>` : '';

  const bodyHtml = state.treeOpen ? `<div class="v2-srib-scroll">
    ${isPrimaryGroup && model.effectivePass === 'pass2' && model.turnStory ? `<p class="v2-srib-story">${fmtInline(model.turnStory, fmtOpts)}</p>` : ''}
    ${renderStepList(model, state, ctx, fmtOpts, knownPaths)}
  </div>` : '';

  const countLabel = `${total} ${total === 1 ? 'step' : 'steps'}`;

  // Preserve active or loaded inline audio elements across streaming/narration repaints
  // so listening to a clip inside an expanded step never glitches when new steps arrive.
  const preservedAudio = new Map();
  for (const el of hostEl.querySelectorAll('audio.v2-srib-audio-el[data-srib-audio-key]')) {
    const k = el.dataset.sribAudioKey;
    if (!k) continue;
    if (!el.paused || el.currentTime > 0 || el.readyState >= 1) {
      const metaText = el.closest('.v2-srib-audio-card')?.querySelector('[data-srib-audio-meta]')?.textContent || '';
      preservedAudio.set(k, { el, metaText });
    }
  }

  hostEl.innerHTML = `<div class="v2-srib-block ${state.treeOpen ? 'is-widget' : ''}">
    <div class="v2-srib-dock">
      <div class="v2-srib-line">
        <button type="button" class="v2-srib-toggle" data-srib-action="toggle-tree" aria-expanded="${state.treeOpen ? 'true' : 'false'}" title="${state.treeOpen ? 'Collapse step ribbon' : 'Open step ribbon'}">
          <span class="v2-srib-caret ${state.treeOpen ? 'open' : ''}">▸</span>
          ${model.isRunning ? '<span class="v2-srib-live-dot"></span>' : ''}
          <span>${esc(countLabel)}</span>
        </button>
        <div class="v2-srib-bars">${barsHtml}${pendingHtml}</div>
        <div class="v2-srib-whisper">${formatWhisperHtml(model, state.hoveredStepId || (state.treeOpen ? state.inViewStepId : null))}</div>
        ${state.treeOpen
          ? `<div class="v2-srib-dock-acts"><button type="button" data-srib-action="toggle-tree" title="Collapse">close</button></div>`
          : collapsedRightHtml}
      </div>
      ${dockSubHtml}
      ${aiCheckupHtml}
    </div>
    ${bodyHtml}
  </div>`;

  if (preservedAudio.size) {
    for (const fresh of hostEl.querySelectorAll('audio.v2-srib-audio-el[data-srib-audio-key]')) {
      const k = fresh.dataset.sribAudioKey;
      const saved = preservedAudio.get(k);
      if (!saved) continue;
      preservedAudio.delete(k);
      fresh.replaceWith(saved.el);
      if (saved.metaText) {
        const metaEl = saved.el.closest('.v2-srib-audio-card')?.querySelector('[data-srib-audio-meta]');
        if (metaEl) metaEl.textContent = saved.metaText;
      }
    }
    for (const { el } of preservedAudio.values()) {
      try { el.pause(); } catch {}
    }
  }

  // Restore exact vertical position on global scroller (0 px jump on row toggle or sticky-dock collapse).
  if (globalScroller && anchorBeforeTop !== null) {
    let targetEl = null;
    if (anchorKind === 'row' && anchorId) {
      targetEl = hostEl.querySelector(`.v2-srib-row[data-srib-row="${cssEsc(anchorId)}"]`);
    } else if (anchorKind === 'dock') {
      targetEl = hostEl.querySelector('.v2-srib-dock');
    }
    if (targetEl) {
      const delta = targetEl.getBoundingClientRect().top - anchorBeforeTop;
      if (Math.abs(delta) > 0.5) {
        globalScroller.scrollTop = Math.max(0, globalScroller.scrollTop + delta);
      }
    }
  }

  syncGlobalScrollTracking(hostEl, state.treeOpen);
  if (state.treeOpen) updateInViewPlayhead(hostEl, ctx);

  // Resolve any bare quoted filenames (`AGENTS.md`, `foo.js`) via Chattering's cached path prober.
  if (canCandidate && hostEl.querySelector('[data-path-candidate]')) {
    try { window.wireTranscriptPathCandidates(hostEl, ctx.convKey).catch(() => {}); } catch {}
  }
}

function syncHoverVisuals(hostEl, ctx, nextStepId) {
  const state = getWidgetState(ctx.widgetKey);
  if (state.hoveredStepId === nextStepId) return;
  state.hoveredStepId = nextStepId;
  const whisper = hostEl.querySelector('.v2-srib-whisper');
  if (whisper) {
    const model = buildRenderModel(ctx.sliceSteps, ctx.narration, ctx.node.status);
    whisper.innerHTML = formatWhisperHtml(model, nextStepId || (state.treeOpen ? state.inViewStepId : null));
  }
  for (const el of hostEl.querySelectorAll('.v2-srib-hit.is-linked')) el.classList.remove('is-linked');
  for (const el of hostEl.querySelectorAll('.v2-srib-row.is-linked')) el.classList.remove('is-linked');
  if (nextStepId) {
    const seg = hostEl.querySelector(`.v2-srib-hit[data-srib-step="${cssEsc(nextStepId)}"]`);
    if (seg) seg.classList.add('is-linked');
    const row = hostEl.querySelector(`.v2-srib-row[data-srib-row="${cssEsc(nextStepId)}"]`);
    if (row) row.classList.add('is-linked');
  }
}

function scrollStepIntoWidget(hostEl, stepId, smooth = true) {
  const scroller = findGlobalScroller(hostEl);
  if (!scroller) return;
  const target = hostEl.querySelector(`.v2-srib-row[data-srib-row="${cssEsc(stepId)}"]`);
  if (!target) return;
  const dock = hostEl.querySelector('.v2-srib-dock');
  const dockH = dock ? dock.getBoundingClientRect().height : 0;
  const stickyOffset = getStickyTopOffset(hostEl);
  const vp = getViewportBounds(scroller);
  const desiredViewportTop = vp.top + stickyOffset + dockH + 8;
  const delta = target.getBoundingClientRect().top - desiredViewportTop;
  const nextTop = Math.max(0, scroller.scrollTop + delta);
  scroller.scrollTo({ top: nextTop, behavior: smooth ? 'smooth' : 'instant' });
}

function isStepVisibleInWidget(hostEl, stepId) {
  const scroller = findGlobalScroller(hostEl);
  if (!scroller) return false;
  const target = hostEl.querySelector(`.v2-srib-row[data-srib-row="${cssEsc(stepId)}"]`);
  if (!target) return false;
  const vp = getViewportBounds(scroller);
  const dock = hostEl.querySelector('.v2-srib-dock');
  const dockBottom = dock ? Math.max(vp.top, dock.getBoundingClientRect().bottom) : vp.top;
  const tRect = target.getBoundingClientRect();
  return tRect.top >= dockBottom - 4 && tRect.top <= vp.bottom - 48;
}

function maybeRequestNarrationOnOpen(ctx) {
  if (!ctx || typeof ctx.onRequestNarration !== 'function') return;
  const nar = ctx.narration;
  if (nar && (nar.status === 'pending' || (nar.status === 'ready' && nar.pass === 'pass2'))) return;
  ctx.onRequestNarration({ nodeId: ctx.node.id, force: false });
}

function bindHostEvents(hostEl) {
  if (hostEl._sribBound) return;
  hostEl._sribBound = true;

  // Gracefully degrade missing disk thumbnails/audio (e.g. deleted `/tmp/shot.png` or `/tmp/clip.wav`) without broken controls.
  const hideEmptyMediaWrap = media => {
    if (media && !media.querySelector('.v2-srib-img-card:not(.is-missing), .v2-srib-audio-card:not(.is-missing), .v2-srib-img-chip')) {
      media.hidden = true;
    }
  };
  hostEl.addEventListener('error', e => {
    const el = e.target;
    if (!el) return;
    if (el.tagName === 'IMG' && el.classList.contains('v2-srib-img-thumb')) {
      const card = el.closest('.v2-srib-img-card');
      if (!card) return;
      if (card.dataset.sribImgExplicit === '1') {
        card.classList.add('is-missing-thumb');
      } else {
        card.classList.add('is-missing');
        hideEmptyMediaWrap(card.closest('.v2-srib-media'));
      }
      return;
    }
    if (el.tagName === 'AUDIO' && el.classList.contains('v2-srib-audio-el')) {
      const card = el.closest('.v2-srib-audio-card');
      if (!card) return;
      if (card.dataset.sribAudioExplicit === '1') {
        card.classList.add('is-missing-audio');
        const metaEl = card.querySelector('[data-srib-audio-meta]');
        if (metaEl && !metaEl.textContent) metaEl.textContent = 'unavailable';
      } else {
        card.classList.add('is-missing');
        hideEmptyMediaWrap(card.closest('.v2-srib-media'));
      }
    }
  }, true);

  hostEl.addEventListener('loadedmetadata', e => {
    const el = e.target;
    if (!el || el.tagName !== 'AUDIO' || !el.classList.contains('v2-srib-audio-el')) return;
    const card = el.closest('.v2-srib-audio-card');
    if (!card) return;
    card.classList.remove('is-missing-audio');
    const metaEl = card.querySelector('[data-srib-audio-meta]');
    const dur = fmtStepAudioDuration(el.duration);
    if (metaEl && dur) metaEl.textContent = dur;
  }, true);

  // Comparing clips across steps: starting one pauses any other playing step clip.
  hostEl.addEventListener('play', e => {
    const el = e.target;
    if (!el || el.tagName !== 'AUDIO' || !el.classList.contains('v2-srib-audio-el')) return;
    if (typeof document === 'undefined') return;
    for (const other of document.querySelectorAll('audio.v2-srib-audio-el')) {
      if (other !== el && !other.paused) {
        try { other.pause(); } catch {}
      }
    }
  }, true);

  hostEl.addEventListener('mouseover', e => {
    const ctx = hostEl._sribCtx;
    if (!ctx) return;
    const seg = e.target && e.target.closest ? e.target.closest('.v2-srib-hit[data-srib-step]') : null;
    if (seg) { syncHoverVisuals(hostEl, ctx, seg.dataset.sribStep); return; }
    const row = e.target && e.target.closest ? e.target.closest('.v2-srib-row[data-srib-row]') : null;
    if (row && row.dataset.sribRow) { syncHoverVisuals(hostEl, ctx, row.dataset.sribRow); return; }
    const state = getWidgetState(ctx.widgetKey);
    if (state.hoveredStepId && !(e.target && e.target.closest && (e.target.closest('.v2-srib-bars') || e.target.closest('.v2-srib-list')))) {
      syncHoverVisuals(hostEl, ctx, null);
    }
  });

  hostEl.addEventListener('mouseleave', () => {
    const ctx = hostEl._sribCtx;
    if (ctx) syncHoverVisuals(hostEl, ctx, null);
  });

  hostEl.addEventListener('keydown', e => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const target = e.target;
    if (!target || !target.matches || !target.matches('.v2-srib-row-hdr[data-srib-toggle]')) return;
    e.preventDefault();
    target.click();
  });

  hostEl.addEventListener('click', e => {
    const ctx = hostEl._sribCtx;
    if (!ctx) return;
    const t = e.target;
    if (!t || !t.closest) return;

    // Allow clickable paths, image lightbox buttons, audio controls, and subagent links to work
    // without toggling the step row!
    if (t.closest('[data-transcript-path], [data-file-diff], [data-media-src], [data-inspect-turn-img], [data-open-subagent-id], [data-path-candidate], .v2-srib-audio-card, .v2-srib-audio-el')) {
      return;
    }

    const state = getWidgetState(ctx.widgetKey);

    const btn = t.closest('button');
    if (btn) {
      const action = btn.dataset.sribAction;

      if (action === 'toggle-tree') {
        state.treeOpen = !state.treeOpen;
        if (!state.treeOpen) {
          state.inViewStepId = null;
          state.checkupOpen = false;
        } else {
          maybeRequestNarrationOnOpen(ctx);
        }
        paintWidget(hostEl, ctx, { preserveScroll: false, anchorDock: true });
        return;
      }

      if (action === 'toggle-checkup') {
        if (!state.treeOpen) {
          state.treeOpen = true;
          state.checkupOpen = true;
          maybeRequestNarrationOnOpen(ctx);
          paintWidget(hostEl, ctx, { preserveScroll: false, anchorDock: true });
        } else {
          state.checkupOpen = !state.checkupOpen;
          paintWidget(hostEl, ctx, { preserveScroll: true, anchorDock: true });
        }
        return;
      }

      if (action === 'retry-story') {
        if (typeof ctx.onRequestNarration === 'function') {
          ctx.onRequestNarration({ nodeId: ctx.node.id, force: true });
        }
        return;
      }

      if (action === 'toggle-think') {
        state.showThinking = !state.showThinking;
        paintWidget(hostEl, ctx, { preserveScroll: true, anchorDock: true });
        return;
      }

      if (action === 'expand-all') {
        for (const s of ctx.sliceSteps) state.openSteps.add(s.id);
        paintWidget(hostEl, ctx, { preserveScroll: true, anchorDock: true });
        return;
      }

      if (action === 'collapse-all') {
        state.openSteps.clear();
        state.checkupOpen = false;
        paintWidget(hostEl, ctx, { preserveScroll: false, anchorDock: true });
        return;
      }

      if (btn.dataset.sribStep) {
        const sid = btn.dataset.sribStep;
        if (state.treeOpen && state.openSteps.has(sid)) {
          if (isStepVisibleInWidget(hostEl, sid)) {
            state.openSteps.delete(sid);
            paintWidget(hostEl, ctx, { anchorStepId: sid });
          } else {
            scrollStepIntoWidget(hostEl, sid, true);
          }
        } else {
          const wasClosed = !state.treeOpen;
          state.treeOpen = true;
          state.openSteps.add(sid);
          state.flashStepId = sid;
          if (wasClosed) maybeRequestNarrationOnOpen(ctx);
          setTimeout(() => {
            if (state.flashStepId === sid) {
              state.flashStepId = null;
              const el = hostEl.querySelector(`.v2-srib-row[data-srib-row="${cssEsc(sid)}"]`);
              if (el) el.classList.remove('is-flashed');
            }
          }, 1100);
          paintWidget(hostEl, ctx, { preserveScroll: false, anchorDock: wasClosed });
          scrollStepIntoWidget(hostEl, sid, !wasClosed);
          updateInViewPlayhead(hostEl, ctx);
        }
        return;
      }

      if (btn.dataset.sribToggleOut) {
        const sid = btn.dataset.sribToggleOut;
        const wasOpen = btn.getAttribute('aria-expanded') === 'true';
        state.stepOutputOpen[sid] = !wasOpen;
        paintWidget(hostEl, ctx, { anchorStepId: sid });
        return;
      }

      if (btn.dataset.sribShowFull) {
        const sid = btn.dataset.sribShowFull;
        const kind = btn.dataset.sribFullKind;
        const set = kind === 'cmd' ? state.stepCmdFull : state.stepOutputFull;
        if (set.has(sid)) set.delete(sid);
        else set.add(sid);
        paintWidget(hostEl, ctx, { anchorStepId: sid });
        return;
      }

      if (btn.dataset.sribEvStep && btn.dataset.sribEvTab) {
        const sid = btn.dataset.sribEvStep;
        const tab = btn.dataset.sribEvTab;
        state.stepEvidence[sid] = state.stepEvidence[sid] === tab ? null : tab;
        paintWidget(hostEl, ctx, { anchorStepId: sid });
        return;
      }

      if (btn.dataset.sribCopy) {
        const sid = btn.dataset.sribCopy;
        const raw = ctx.sliceSteps.find(s => s.id === sid);
        if (raw) {
          const txt = extractShellCmd(raw.args, raw.block || raw) || JSON.stringify(raw.args || {}, null, 2);
          copyTextSafe(txt);
          state.copiedStepId = sid;
          paintWidget(hostEl, ctx, { anchorStepId: sid });
          setTimeout(() => {
            if (state.copiedStepId === sid && hostEl.isConnected) {
              state.copiedStepId = null;
              paintWidget(hostEl, hostEl._sribCtx || ctx, { preserveScroll: true });
            }
          }, 1200);
        }
        return;
      }

      if (btn.dataset.sribExplain) {
        const sid = btn.dataset.sribExplain;
        const raw = ctx.sliceSteps.find(s => s.id === sid);
        const convId = ctx.node && ctx.node.conversationId;
        if (raw && convId) {
          const cmd = extractShellCmd(raw.args, raw.block || raw);
          toggleToolExplain({
            convId,
            nodeId: ctx.node.id,
            callId: raw.callId,
            command: cmd,
            onChange: () => {
              if (hostEl.isConnected) {
                paintWidget(hostEl, hostEl._sribCtx || ctx, { anchorStepId: sid });
              }
            },
          });
        }
        return;
      }

      if (btn.dataset.sribJump) {
        const sid = btn.dataset.sribJump;
        if (!ctx.sliceSteps.some(s => s.id === sid)) return;
        state.treeOpen = true;
        state.openSteps.add(sid);
        state.flashStepId = sid;
        setTimeout(() => {
          if (state.flashStepId === sid) {
            state.flashStepId = null;
            const el = hostEl.querySelector(`.v2-srib-row[data-srib-row="${cssEsc(sid)}"]`);
            if (el) el.classList.remove('is-flashed');
          }
        }, 1100);
        paintWidget(hostEl, ctx, { preserveScroll: false });
        scrollStepIntoWidget(hostEl, sid, true);
        updateInViewPlayhead(hostEl, ctx);
        return;
      }
    }

    const rowToggle = t.closest('[data-srib-toggle]');
    if (rowToggle) {
      const sid = rowToggle.dataset.sribToggle;
      if (state.openSteps.has(sid)) state.openSteps.delete(sid);
      else state.openSteps.add(sid);
      paintWidget(hostEl, ctx, { anchorStepId: sid });
    }
  });
}

export function mountOrUpdateStepRibbon(hostEl, ctx) {
  if (!hostEl || !ctx) return;
  hostEl._sribCtx = ctx;
  bindHostEvents(hostEl);
  paintWidget(hostEl, ctx, { preserveScroll: true });
}
