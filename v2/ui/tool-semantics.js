// Canonical, harness-agnostic tool semantics for Chattering v2.
//
// Normalizes tool names, argument shapes, file paths, shell commands, argument
// previews, result previews, path linkification, and Myers line diffs across
// ALL harnesses (Pi, Claude Code, Antigravity, Codex, Muse, and future ones)
// in ONE place so timeline.js and live-strip.js never branch on harness IDs.

import { esc as defaultEsc } from './markdown.js';

const SHELL_TOOLS = new Set([
  'bash',
  'run_command',
  'shell',
  'exec_command',
  'shell_command',
  'local_shell',
]);

const EDIT_TOOLS = new Set([
  'edit',
  'edit_file',
  'replace',
  'replace_file_content',
  'multi_replace_file_content',
  'multiedit',
  'multi_edit',
  'notebookedit',
  'notebook_edit',
  'str_replace_editor',
]);

const WRITE_TOOLS = new Set([
  'write',
  'write_file',
  'write_to_file',
  'create_file',
]);

const PATCH_TOOLS = new Set([
  'apply_patch',
  'filechange',
  'file_change',
]);

const READ_TOOLS = new Set([
  'read',
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'ls',
  'list_dir',
]);

const SEARCH_TOOLS = new Set([
  'grep',
  'grep_search',
  'find',
  'find_by_name',
  'glob',
  'search_web',
  'web_search',
  'web_fetch',
  'read_url_content',
  'records_search',
  'records_show',
]);

const SUBAGENT_TOOLS = new Set([
  'delegate',
  'invoke_subagent',
  'subagent',
  'task',
  'agent',
]);

export function cleanToolName(name) {
  return String(name || 'tool').replace(/^mcp__chattering__/, '');
}

export function isShellToolName(name) {
  return SHELL_TOOLS.has(cleanToolName(name).toLowerCase());
}

export function isEditToolName(name) {
  return EDIT_TOOLS.has(cleanToolName(name).toLowerCase());
}

export function isWriteToolName(name) {
  return WRITE_TOOLS.has(cleanToolName(name).toLowerCase());
}

export function isPatchToolName(name) {
  return PATCH_TOOLS.has(cleanToolName(name).toLowerCase());
}

export function isFileWriteToolName(name) {
  const nm = cleanToolName(name).toLowerCase();
  return EDIT_TOOLS.has(nm) || WRITE_TOOLS.has(nm) || PATCH_TOOLS.has(nm);
}

export function isDelegateToolName(name) {
  return SUBAGENT_TOOLS.has(cleanToolName(name).toLowerCase());
}

export function classifyTool(name, args) {
  const nm = cleanToolName(name).toLowerCase();
  if (SHELL_TOOLS.has(nm)) return 'shell';
  if (PATCH_TOOLS.has(nm)) return 'patch';
  if (EDIT_TOOLS.has(nm)) return 'edit';
  if (WRITE_TOOLS.has(nm)) return 'write';
  if (SUBAGENT_TOOLS.has(nm)) return 'subagent';
  if (READ_TOOLS.has(nm)) return 'read';
  if (SEARCH_TOOLS.has(nm)) return 'search';
  if (args && typeof args === 'object') {
    if (Array.isArray(args.changes) && args.changes.length) return 'patch';
    if (args.oldText !== undefined || args.old_string !== undefined || args.Target !== undefined || args.TargetContent !== undefined || Array.isArray(args.edits) || Array.isArray(args.ReplacementChunks)) return 'edit';
  }
  return 'other';
}

export function cleanToolOutput(raw) {
  const s = String(raw || '');
  if (!s) return '';
  if (typeof window !== 'undefined' && window.StreamingTool && typeof window.StreamingTool.cleanOutput === 'function') {
    return window.StreamingTool.cleanOutput(s);
  }
  return s
    .replace(/(?:\x1b\]|\x9d)[\s\S]*?(?:\x07|\x1b\\|\x9c|$)/g, '')
    .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*(?:[@-~]|$)/g, '')
    .replace(/\x1b(?:[ -/]*[@-Z\\-_]|$)/g, '')
    .replace(/\r\n/g, '\n')
    .split('\n').map(line => line.slice(line.lastIndexOf('\r') + 1)).join('\n')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '');
}

export function extractShellCommand(b) {
  if (!b || typeof b !== 'object') return '';
  const args = (b.args && typeof b.args === 'object') ? b.args : {};
  const cmd = args.command || args.CommandLine || args.cmd || '';
  if (cmd) return String(cmd);
  if (typeof b.rawArgs === 'string' && b.rawArgs) {
    const parsed = parseBlockStreamingArgs(b);
    if (parsed && parsed.command) return parsed.command;
  }
  if (isShellToolName(b.name) && b.summary) return String(b.summary);
  return '';
}

export function extractPrimaryToolPath(b) {
  if (!b || typeof b !== 'object') return '';
  const args = (b.args && typeof b.args === 'object') ? b.args : {};
  const p = args.file_path
    || args.notebook_path
    || args.path
    || args.Path
    || args.TargetFile
    || args.AbsolutePath
    || args.FilePath
    || args.DirectoryPath
    || args.SearchPath
    || '';
  if (typeof p === 'string' && p.trim()) return p.trim().replace(/^@/, '');
  if (Array.isArray(args.changes) && args.changes.length === 1 && typeof args.changes[0]?.path === 'string') {
    return args.changes[0].path.trim();
  }
  if (typeof b.rawArgs === 'string' && b.rawArgs) {
    const parsed = parseBlockStreamingArgs(b);
    if (parsed && parsed.path) return parsed.path;
  }
  return '';
}

export function resolveToolPath(raw, cwd = '') {
  const s = String(raw || '').trim().replace(/^@/, '');
  if (!s) return '';
  if (s.startsWith('/') || /^[A-Za-z]:[\\/]/.test(s)) return s;
  if (s.startsWith('~/')) return s;
  const cleanCwd = String(cwd || '').replace(/\/+$/, '');
  if (!cleanCwd) return s;
  const parts = (cleanCwd + '/' + s).split('/');
  const stack = [];
  for (const seg of parts) {
    if (!seg || seg === '.') continue;
    if (seg === '..') { if (stack.length) stack.pop(); }
    else stack.push(seg);
  }
  return (cleanCwd.startsWith('/') ? '/' : '') + stack.join('/');
}

export function shortenDisplayPath(rawPath, cwd = '') {
  const raw = String(rawPath || '').trim();
  if (!raw) return '';
  const cleanCwd = String(cwd || '').replace(/\/+$/, '');
  if (cleanCwd && raw.startsWith(cleanCwd + '/')) return raw.slice(cleanCwd.length + 1);
  return raw.replace(/^\/home\/[^/]+/, '~');
}

export function extractToolPaths(b, cwd = '') {
  const seen = new Set();
  const out = [];
  const push = raw => {
    const clean = String(raw || '').trim().replace(/^@/, '');
    if (!clean) return;
    const abs = resolveToolPath(clean, cwd);
    if (seen.has(abs)) return;
    seen.add(abs);
    const rel = shortenDisplayPath(abs, cwd);
    const slash = rel.lastIndexOf('/');
    out.push({
      raw: clean,
      abs,
      rel,
      short: rel,
      base: slash >= 0 ? rel.slice(slash + 1) : rel,
      dir: slash >= 0 ? rel.slice(0, slash + 1) : '',
    });
  };
  const args = (b && b.args && typeof b.args === 'object') ? b.args : {};
  const primary = extractPrimaryToolPath(b);
  if (primary) push(primary);
  if (Array.isArray(args.changes)) {
    for (const ch of args.changes) {
      if (ch && typeof ch.path === 'string') push(ch.path);
    }
  }
  if (Array.isArray(b && b.paths)) {
    for (const p of b.paths) {
      if (typeof p === 'string') push(p);
    }
  }
  return out;
}

export function summarizeToolArgs(b, cwd = '') {
  if (!b || typeof b !== 'object') return '';
  const hasObjArgs = b.args && typeof b.args === 'object' && Object.keys(b.args).length > 0;
  const parsed = (!hasObjArgs && typeof b.rawArgs === 'string' && b.rawArgs) ? parseBlockStreamingArgs(b) : null;
  const args = hasObjArgs ? b.args : (parsed ? parsed.fields : {});
  const kind = classifyTool(b.name, args);
  if (kind === 'shell') {
    const cmd = extractShellCommand(b);
    return cmd ? cmd.replace(/\s+/g, ' ').trim().slice(0, 120) : '';
  }
  if (kind === 'patch' && Array.isArray(args.changes) && args.changes.length) {
    const names = args.changes
      .map(c => c && c.path ? shortenDisplayPath(c.path, cwd) : '')
      .filter(Boolean);
    if (names.length) return names.slice(0, 3).join(', ') + (names.length > 3 ? ` +${names.length - 3}` : '');
  }
  const primary = extractPrimaryToolPath(b);
  const bits = [];
  const query = args.pattern || args.Pattern || args.Query || args.query || args.url || args.Url || '';
  if (typeof query === 'string' && query.trim()) {
    bits.push(query.replace(/\s+/g, ' ').trim().slice(0, 80));
  }
  const startLine = args.StartLine ?? args.offset ?? args.start_line ?? null;
  const endLine = args.EndLine ?? args.end_line ?? null;
  const limit = args.limit ?? null;
  if (startLine != null && endLine != null) bits.push(`L${startLine}–${endLine}`);
  else if (startLine != null && limit != null) bits.push(`L${startLine} (+${limit})`);
  else if (startLine != null) bits.push(`from L${startLine}`);
  if (bits.length) return bits.join(' · ');
  if (b.summary && (!primary || String(b.summary).trim() !== primary)) {
    const cleaned = String(b.summary).replace(/\s+/g, ' ').trim();
    if (cleaned && cleaned !== shortenDisplayPath(primary, cwd)) return cleaned.slice(0, 120);
  }
  // Last resort: first compact string argument value
  for (const [k, v] of Object.entries(args)) {
    if (k === 'path' || k === 'Path' || k === 'file_path' || k === 'TargetFile' || k === 'AbsolutePath') continue;
    if (LARGE_DIFF_KEYS.has(k)) continue;
    if (typeof v === 'string' && v.trim() && v.length <= 120) {
      return `${k}: ${v.replace(/\s+/g, ' ').trim()}`.slice(0, 100);
    }
  }
  return '';
}

export function firstResultLine(bOrOutput, maxLen = 68) {
  const raw = typeof bOrOutput === 'string' ? bOrOutput : (bOrOutput && bOrOutput.output);
  if (!raw) return '';
  const cleaned = cleanToolOutput(raw);
  if (!cleaned) return '';
  for (const rawLine of cleaned.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    return line.length > maxLen ? line.slice(0, maxLen - 1) + '…' : line;
  }
  return '';
}

export function countOutputLines(output) {
  const s = String(output || '');
  if (!s) return 0;
  const norm = s.replace(/\r\n/g, '\n');
  const trimmed = norm.endsWith('\n') ? norm.slice(0, -1) : norm;
  if (!trimmed) return 0;
  let n = 1;
  for (let i = 0; i < trimmed.length; i++) if (trimmed.charCodeAt(i) === 10) n++;
  return n;
}

const LARGE_DIFF_KEYS = new Set([
  'oldText', 'newText', 'old_string', 'new_string',
  'Target', 'Replacement', 'TargetContent', 'ReplacementContent',
  'edits', 'ReplacementChunks', 'content', 'Content', 'CodeContent', 'changes',
]);

export function formatToolArgsDisplay(b, opts = {}) {
  const { omitDiffFields = false, maxChars = 4000 } = typeof opts === 'number'
    ? { omitDiffFields: false, maxChars: opts }
    : (opts || {});
  if (!b || typeof b !== 'object') return '';
  const clip = s => (maxChars && s.length > maxChars ? s.slice(0, maxChars) + '\n…' : s);
  let args = b.args;
  if ((!args || typeof args !== 'object' || !Object.keys(args).length) && typeof b.rawArgs === 'string' && b.rawArgs) {
    const parsed = parseBlockStreamingArgs(b);
    if (parsed && parsed.fields && Object.keys(parsed.fields).length) {
      args = parsed.fields;
    } else {
      return clip(b.rawArgs);
    }
  }
  if (!args || typeof args !== 'object') {
    const s = typeof args === 'string' ? args : (typeof b.rawArgs === 'string' ? b.rawArgs : '');
    return clip(s);
  }
  const entries = Object.entries(args).filter(([k, v]) => {
    if (v === undefined || v === null || v === '') return false;
    if (omitDiffFields && LARGE_DIFF_KEYS.has(k)) return false;
    return true;
  });
  if (!entries.length) return '';
  // Format compactly when every entry is a short primitive, otherwise pretty JSON
  const allSimple = entries.length <= 6 && entries.every(([, v]) =>
    typeof v === 'number' || typeof v === 'boolean' || (typeof v === 'string' && !v.includes('\n') && v.length <= 240)
  );
  if (allSimple) {
    return clip(entries.map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`).join('\n'));
  }
  const obj = Object.fromEntries(entries);
  try {
    return clip(JSON.stringify(obj, null, 2));
  } catch {
    return '';
  }
}

export function extractWriteContent(b) {
  if (!b || typeof b !== 'object') return null;
  const args = (b.args && typeof b.args === 'object') ? b.args : {};
  const content = args.content ?? args.Content ?? args.CodeContent ?? null;
  if (typeof content === 'string') return content;
  if (typeof b.rawArgs === 'string' && b.rawArgs) {
    const parsed = parseBlockStreamingArgs(b);
    if (parsed && typeof parsed.content === 'string') return parsed.content;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Incremental, depth-aware streaming JSON parser for partial tool arguments
// (Pi toolcall_delta, Claude input_json_delta, Antigravity partialArgs, etc.).
// Never false-matches keys inside string literals and never flickers on
// incomplete escape sequences (\, \u00, lone UTF-16 high surrogates).
// ---------------------------------------------------------------------------

const PATH_ARG_KEYS = [
  'file_path', 'notebook_path', 'path', 'Path',
  'TargetFile', 'AbsolutePath', 'FilePath', 'DirectoryPath', 'SearchPath',
];
const CMD_ARG_KEYS = ['command', 'CommandLine', 'cmd'];
const WRITE_ARG_KEYS = ['content', 'Content', 'CodeContent'];
const OLD_EDIT_KEYS = new Set(['oldText', 'old_string', 'Target', 'TargetContent']);
const NEW_EDIT_KEYS = new Set(['newText', 'new_string', 'Replacement', 'ReplacementContent']);
const EDIT_ARRAY_KEYS = new Set(['edits', 'ReplacementChunks']);

function skipWs(src, idx) {
  let i = idx;
  while (i < src.length) {
    const c = src.charCodeAt(i);
    if (c === 32 || c === 9 || c === 10 || c === 13) i++;
    else break;
  }
  return i;
}

export function readPartialJsonString(src, quoteIdx) {
  if (typeof src !== 'string' || src.charCodeAt(quoteIdx) !== 34) {
    return { value: '', end: quoteIdx, complete: false };
  }
  let out = '';
  let i = quoteIdx + 1;
  let runStart = i;
  const n = src.length;
  while (i < n) {
    const c = src.charCodeAt(i);
    if (c === 34) { // closing "
      if (i > runStart) out += src.slice(runStart, i);
      return { value: out, end: i + 1, complete: true };
    }
    if (c === 92) { // backslash
      if (i > runStart) out += src.slice(runStart, i);
      if (i + 1 >= n) {
        // Trailing incomplete escape at EOF — hold until next delta
        return { value: out, end: n, complete: false };
      }
      const esc = src.charCodeAt(i + 1);
      if (esc === 117) { // \uXXXX
        if (i + 5 >= n) {
          return { value: out, end: n, complete: false };
        }
        const hex = src.slice(i + 2, i + 6);
        if (/^[0-9a-fA-F]{4}$/.test(hex)) {
          const code = parseInt(hex, 16);
          // Avoid emitting an unpaired UTF-16 high surrogate while the low surrogate is still in flight
          if (code >= 0xD800 && code <= 0xDBFF) {
            if (i + 11 >= n) {
              return { value: out, end: n, complete: false };
            }
            if (src.charCodeAt(i + 6) === 92 && src.charCodeAt(i + 7) === 117) {
              const hex2 = src.slice(i + 8, i + 12);
              if (/^[0-9a-fA-F]{4}$/.test(hex2)) {
                out += String.fromCharCode(code, parseInt(hex2, 16));
                i += 12;
                runStart = i;
                continue;
              }
            }
          }
          out += String.fromCharCode(code);
          i += 6;
          runStart = i;
          continue;
        }
        // Invalid hex — emit literally and move on
        out += src.slice(i, i + 2);
        i += 2;
        runStart = i;
        continue;
      }
      if (esc === 110) out += '\n';       // \n
      else if (esc === 114) out += '\r';  // \r
      else if (esc === 116) out += '\t';  // \t
      else if (esc === 34) out += '"';    // \"
      else if (esc === 92) out += '\\';   // \\
      else if (esc === 47) out += '/';    // \/
      else if (esc === 98) out += '\b';   // \b
      else if (esc === 102) out += '\f';  // \f
      else out += src.charAt(i + 1);
      i += 2;
      runStart = i;
      continue;
    }
    i++;
  }
  if (i > runStart) out += src.slice(runStart, i);
  return { value: out, end: n, complete: false };
}

function skipPartialJsonValue(src, start) {
  const n = src.length;
  let i = skipWs(src, start);
  if (i >= n) return { end: n, complete: false, value: undefined, type: 'empty' };
  const ch = src.charAt(i);
  if (ch === '"') {
    const s = readPartialJsonString(src, i);
    return { end: s.end, complete: s.complete, value: s.value, type: 'string' };
  }
  if (ch === '{' || ch === '[') {
    let depth = 0;
    const startIdx = i;
    while (i < n) {
      const c = src.charAt(i);
      if (c === '"') {
        const s = readPartialJsonString(src, i);
        i = s.end;
        if (!s.complete) return { end: n, complete: false, raw: src.slice(startIdx, n), type: ch === '{' ? 'object' : 'array' };
        continue;
      }
      if (c === '{' || c === '[') depth++;
      else if (c === '}' || c === ']') {
        depth--;
        if (depth === 0) {
          const end = i + 1;
          const raw = src.slice(startIdx, end);
          let value;
          try { value = JSON.parse(raw); } catch {}
          return { end, complete: true, value, raw, type: ch === '{' ? 'object' : 'array' };
        }
      }
      i++;
    }
    return { end: n, complete: false, raw: src.slice(startIdx, n), type: ch === '{' ? 'object' : 'array' };
  }
  // Primitive (number, true, false, null)
  const startIdx = i;
  while (i < n) {
    const c = src.charAt(i);
    if (c === ',' || c === '}' || c === ']' || c === ' ' || c === '\t' || c === '\n' || c === '\r') break;
    i++;
  }
  const token = src.slice(startIdx, i);
  // A primitive is only provably complete if a delimiter/whitespace follows, OR if it's true/false/null exact match.
  const delimited = i < n;
  const complete = delimited || token === 'true' || token === 'false' || token === 'null';
  let value;
  if (complete) {
    try { value = JSON.parse(token); } catch {}
  }
  return { end: i, complete, value, raw: token, type: 'primitive' };
}

function scanObjectFields(src, openBraceIdx) {
  const fields = {};
  const completeFields = {};
  let activeKey = null;
  let i = skipWs(src, openBraceIdx + 1);
  const n = src.length;
  while (i < n) {
    i = skipWs(src, i);
    if (i >= n) return { fields, completeFields, activeKey, end: n, complete: false };
    const ch = src.charAt(i);
    if (ch === '}') return { fields, completeFields, activeKey: null, end: i + 1, complete: true };
    if (ch === ',') { i++; continue; }
    if (ch !== '"') return { fields, completeFields, activeKey, end: n, complete: false };
    const keyRes = readPartialJsonString(src, i);
    i = keyRes.end;
    if (!keyRes.complete) return { fields, completeFields, activeKey, end: n, complete: false };
    const key = keyRes.value;
    i = skipWs(src, i);
    if (i >= n || src.charAt(i) !== ':') return { fields, completeFields, activeKey: key, end: n, complete: false };
    i = skipWs(src, i + 1);
    if (i >= n) return { fields, completeFields, activeKey: key, end: n, complete: false };
    const valRes = skipPartialJsonValue(src, i);
    i = valRes.end;
    if (valRes.type === 'string') {
      fields[key] = valRes.value;
      completeFields[key] = valRes.complete;
    } else if (valRes.value !== undefined) {
      fields[key] = valRes.value;
      completeFields[key] = valRes.complete;
    }
    if (!valRes.complete) {
      activeKey = key;
      return { fields, completeFields, activeKey, end: n, complete: false };
    }
  }
  return { fields, completeFields, activeKey, end: n, complete: false };
}

function parseStreamingEditArray(src, openBracketIdx) {
  const edits = [];
  let activeKey = null;
  let i = skipWs(src, openBracketIdx + 1);
  const n = src.length;
  while (i < n) {
    i = skipWs(src, i);
    if (i >= n) return { edits, end: n, complete: false, activeKey };
    const ch = src.charAt(i);
    if (ch === ']') return { edits, end: i + 1, complete: true, activeKey: null };
    if (ch === ',') { i++; continue; }
    if (ch === '{') {
      const obj = scanObjectFields(src, i);
      i = obj.end;
      let oldVal = null;
      let newVal = null;
      let oldComplete = false;
      let newComplete = false;
      let activeField = null;
      for (const [k, v] of Object.entries(obj.fields)) {
        if (typeof v !== 'string') continue;
        if (OLD_EDIT_KEYS.has(k)) {
          oldVal = v;
          oldComplete = !!obj.completeFields[k];
          if (!oldComplete) activeField = 'old';
        } else if (NEW_EDIT_KEYS.has(k)) {
          newVal = v;
          newComplete = !!obj.completeFields[k];
          if (!newComplete) activeField = 'new';
        }
      }
      if (!activeField && obj.activeKey) {
        if (OLD_EDIT_KEYS.has(obj.activeKey)) activeField = 'old';
        else if (NEW_EDIT_KEYS.has(obj.activeKey)) activeField = 'new';
      }
      if (oldVal !== null || newVal !== null || activeField) {
        edits.push({
          old: oldVal ?? '',
          new: newVal ?? '',
          hasOld: oldVal !== null,
          hasNew: newVal !== null,
          oldComplete,
          newComplete,
          activeField,
        });
      }
      if (!obj.complete) {
        activeKey = obj.activeKey || activeField || 'edits';
        return { edits, end: n, complete: false, activeKey };
      }
      continue;
    }
    // Unexpected element inside edits array — skip safely
    const skipped = skipPartialJsonValue(src, i);
    i = skipped.end;
    if (!skipped.complete) return { edits, end: n, complete: false, activeKey };
  }
  return { edits, end: n, complete: false, activeKey };
}

function lastCleanLine(text, maxLen = 84) {
  if (typeof text !== 'string' || !text) return '';
  const norm = text.replace(/\r\n/g, '\n');
  let end = norm.length;
  while (end > 0 && (norm.charCodeAt(end - 1) === 10 || norm.charCodeAt(end - 1) === 32 || norm.charCodeAt(end - 1) === 9)) end--;
  if (end <= 0) return '';
  const nl = norm.lastIndexOf('\n', end - 1);
  const line = norm.slice(nl + 1, end).replace(/\s+/g, ' ').trim();
  if (!line) return '';
  return line.length > maxLen ? '…' + line.slice(-(maxLen - 1)) : line;
}

export function parseStreamingToolArgs(raw, name = '') {
  const src = typeof raw === 'string' ? raw : '';
  const empty = {
    fields: {},
    completeFields: {},
    edits: [],
    path: '',
    command: '',
    content: null,
    activeKey: null,
    complete: false,
    kind: classifyTool(name, null),
    charCount: src.length,
    activeCharCount: src.length,
    contentLines: 0,
    tailText: '',
  };
  if (!src) return empty;

  let i = skipWs(src, 0);
  if (i >= src.length || src.charAt(i) !== '{') {
    empty.tailText = lastCleanLine(src);
    return empty;
  }

  const fields = {};
  const completeFields = {};
  const edits = [];
  let activeKey = null;
  let complete = false;
  i++; // past '{'
  const n = src.length;

  while (i < n) {
    i = skipWs(src, i);
    if (i >= n) break;
    const ch = src.charAt(i);
    if (ch === '}') { complete = true; activeKey = null; break; }
    if (ch === ',') { i++; continue; }
    if (ch !== '"') break;

    const keyRes = readPartialJsonString(src, i);
    i = keyRes.end;
    if (!keyRes.complete) break;
    const key = keyRes.value;

    i = skipWs(src, i);
    if (i >= n || src.charAt(i) !== ':') { activeKey = key; break; }
    i = skipWs(src, i + 1);
    if (i >= n) { activeKey = key; break; }

    if (EDIT_ARRAY_KEYS.has(key) && src.charAt(i) === '[') {
      const arr = parseStreamingEditArray(src, i);
      i = arr.end;
      for (const e of arr.edits) edits.push(e);
      completeFields[key] = arr.complete;
      if (!arr.complete) {
        activeKey = arr.activeKey || key;
        break;
      }
      continue;
    }

    const valRes = skipPartialJsonValue(src, i);
    i = valRes.end;
    if (valRes.type === 'string') {
      fields[key] = valRes.value;
      completeFields[key] = valRes.complete;
    } else if (valRes.value !== undefined) {
      fields[key] = valRes.value;
      completeFields[key] = valRes.complete;
    }
    if (!valRes.complete) {
      activeKey = key;
      break;
    }
  }

  // Synthesize single-edit chunk from top-level old/new keys if no array edits
  if (!edits.length) {
    let oldVal = null;
    let newVal = null;
    let oldComplete = false;
    let newComplete = false;
    let activeField = null;
    for (const [k, v] of Object.entries(fields)) {
      if (typeof v !== 'string') continue;
      if (OLD_EDIT_KEYS.has(k)) {
        oldVal = v;
        oldComplete = !!completeFields[k];
        if (!oldComplete) activeField = 'old';
      } else if (NEW_EDIT_KEYS.has(k)) {
        newVal = v;
        newComplete = !!completeFields[k];
        if (!newComplete) activeField = 'new';
      }
    }
    if (!activeField && activeKey) {
      if (OLD_EDIT_KEYS.has(activeKey)) activeField = 'old';
      else if (NEW_EDIT_KEYS.has(activeKey)) activeField = 'new';
    }
    if (oldVal !== null || newVal !== null || activeField) {
      edits.push({
        old: oldVal ?? '',
        new: newVal ?? '',
        hasOld: oldVal !== null,
        hasNew: newVal !== null,
        oldComplete,
        newComplete,
        activeField,
      });
    }
  }

  let toolPath = '';
  for (const k of PATH_ARG_KEYS) {
    if (typeof fields[k] === 'string' && fields[k].trim()) {
      toolPath = fields[k].trim().replace(/^@/, '');
      break;
    }
  }
  let command = '';
  for (const k of CMD_ARG_KEYS) {
    if (typeof fields[k] === 'string' && fields[k]) {
      command = fields[k];
      break;
    }
  }
  let content = null;
  for (const k of WRITE_ARG_KEYS) {
    if (typeof fields[k] === 'string') {
      content = fields[k];
      break;
    }
  }

  let kind = classifyTool(name, fields);
  if (kind === 'other') {
    if (edits.length) kind = 'edit';
    else if (content !== null) kind = 'write';
    else if (command) kind = 'shell';
  }

  let activeText = '';
  let activeCharCount = src.length;
  let contentLines = 0;
  if (kind === 'write' && content !== null) {
    activeText = content;
    activeCharCount = content.length;
    contentLines = countOutputLines(content);
  } else if (kind === 'shell' && command) {
    activeText = command;
    activeCharCount = command.length;
    contentLines = countOutputLines(command);
  } else if (edits.length) {
    const lastEdit = edits[edits.length - 1];
    activeText = (lastEdit.activeField === 'new' || lastEdit.hasNew) ? lastEdit.new : lastEdit.old;
    activeCharCount = edits.reduce((acc, e) => acc + e.old.length + e.new.length, 0);
    contentLines = countOutputLines(activeText);
  } else if (activeKey && typeof fields[activeKey] === 'string') {
    activeText = fields[activeKey];
    activeCharCount = activeText.length;
    contentLines = countOutputLines(activeText);
  }

  const tailText = lastCleanLine(activeText) || (command ? lastCleanLine(command) : '');

  return {
    fields,
    completeFields,
    edits,
    path: toolPath,
    command,
    content,
    activeKey,
    complete,
    kind,
    charCount: src.length,
    activeCharCount,
    contentLines,
    tailText,
  };
}

const _streamArgsCache = new WeakMap();

export function parseBlockStreamingArgs(b) {
  if (!b || typeof b !== 'object' || typeof b.rawArgs !== 'string' || !b.rawArgs) return null;
  const cached = _streamArgsCache.get(b);
  const name = b.name || '';
  if (cached && cached.raw === b.rawArgs && cached.name === name) return cached.parsed;
  const parsed = parseStreamingToolArgs(b.rawArgs, name);
  _streamArgsCache.set(b, { raw: b.rawArgs, name, parsed });
  return parsed;
}

export function formatStreamingProgress(parsed, rawLen = 0) {
  const bytes = parsed ? parsed.charCount : rawLen;
  if (parsed && parsed.contentLines >= 2) {
    return `${parsed.contentLines} lines`;
  }
  if (bytes >= 1024) {
    return `${(bytes / 1024).toFixed(bytes >= 10240 ? 0 : 1)} KB`;
  }
  if (bytes > 0) return `${bytes} B`;
  return '';
}

export function splitFileLines(text) {
  if (typeof text !== 'string' || !text) return [];
  const norm = text.replace(/\r\n/g, '\n');
  return (norm.endsWith('\n') ? norm.slice(0, -1) : norm).split('\n');
}

// Compute a Myers O(ND) edit script (0 = equal, 1 = delete from a, 2 = insert from b).
// Prefers Classic's loaded window.LineDiff when available; otherwise uses a fast
// bounded Myers implementation with prefix/suffix trimming.
export function computeLineEditScript(oldText, newText) {
  const aStr = String(oldText ?? '');
  const bStr = String(newText ?? '');
  if (typeof window !== 'undefined' && window.LineDiff && typeof window.LineDiff.diffLines === 'function') {
    return window.LineDiff.diffLines(aStr, bStr);
  }
  const a = splitFileLines(aStr);
  const b = splitFileLines(bStr);
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let aEnd = a.length - 1;
  let bEnd = b.length - 1;
  while (aEnd >= p && bEnd >= p && a[aEnd] === b[bEnd]) { aEnd--; bEnd--; }

  const out = [];
  for (let i = 0; i < p; i++) out.push(0);

  const aMid = a.slice(p, aEnd + 1);
  const bMid = b.slice(p, bEnd + 1);
  const N = aMid.length;
  const M = bMid.length;

  if (N === 0) {
    for (let j = 0; j < M; j++) out.push(2);
  } else if (M === 0) {
    for (let i = 0; i < N; i++) out.push(1);
  } else if (N + M > 2000) {
    for (let i = 0; i < N; i++) out.push(1);
    for (let j = 0; j < M; j++) out.push(2);
  } else {
    const max = N + M;
    const v = new Int32Array(2 * max + 1);
    const trace = [];
    let foundD = -1;
    for (let d = 0; d <= max; d++) {
      trace.push(v.slice());
      for (let k = -d; k <= d; k += 2) {
        const ki = k + max;
        let x;
        if (k === -d || (k !== d && v[ki - 1] < v[ki + 1])) x = v[ki + 1];
        else x = v[ki - 1] + 1;
        let y = x - k;
        while (x < N && y < M && aMid[x] === bMid[y]) { x++; y++; }
        v[ki] = x;
        if (x >= N && y >= M) { foundD = d; break; }
      }
      if (foundD >= 0) break;
    }
    if (foundD < 0) {
      for (let i = 0; i < N; i++) out.push(1);
      for (let j = 0; j < M; j++) out.push(2);
    } else {
      const rev = [];
      let x = N, y = M;
      for (let d = foundD; d > 0; d--) {
        const prev = trace[d];
        const k = x - y;
        const ki = k + max;
        const prevK = (k === -d || (k !== d && prev[ki - 1] < prev[ki + 1])) ? k + 1 : k - 1;
        const prevX = prev[prevK + max];
        const prevY = prevX - prevK;
        while (x > prevX && y > prevY) { rev.push(0); x--; y--; }
        if (x === prevX) { rev.push(2); y--; }
        else { rev.push(1); x--; }
      }
      while (x > 0 && y > 0) { rev.push(0); x--; y--; }
      while (x > 0) { rev.push(1); x--; }
      while (y > 0) { rev.push(2); y--; }
      for (let i = rev.length - 1; i >= 0; i--) out.push(rev[i]);
    }
  }

  for (let i = aEnd + 1; i < a.length; i++) out.push(0);
  return out;
}

export function diffStatsPair(oldText, newText) {
  const script = computeLineEditScript(oldText, newText);
  let add = 0;
  let del = 0;
  for (let i = 0; i < script.length; i++) {
    if (script[i] === 1) del++;
    else if (script[i] === 2) add++;
  }
  return { add, del, added: add, removed: del, script };
}

// Build a clean unified-like diff string from an edit pair with context lines.
export function buildContextDiffText(oldText, newText, optsOrContext = {}, maxLinesArg) {
  const opts = typeof optsOrContext === 'number'
    ? { context: optsOrContext, maxLines: typeof maxLinesArg === 'number' ? maxLinesArg : 240 }
    : (optsOrContext || {});
  const context = typeof opts.context === 'number' ? opts.context : 3;
  const maxLines = typeof opts.maxLines === 'number' ? opts.maxLines : 240;
  const a = splitFileLines(oldText);
  const b = splitFileLines(newText);
  const script = computeLineEditScript(oldText, newText);
  const rows = [];
  let i = 0, j = 0;
  for (let k = 0; k < script.length; k++) {
    const op = script[k];
    if (op === 0) { rows.push({ t: 0, s: b[j], o: i + 1, n: j + 1 }); i++; j++; }
    else if (op === 1) { rows.push({ t: 1, s: a[i], o: i + 1 }); i++; }
    else { rows.push({ t: 2, s: b[j], n: j + 1 }); j++; }
  }
  const keep = new Uint8Array(rows.length);
  for (let k = 0; k < rows.length; k++) {
    if (rows[k].t) {
      for (let x = Math.max(0, k - context); x <= Math.min(rows.length - 1, k + context); x++) keep[x] = 1;
    }
  }
  const lines = [];
  let inHunk = false;
  let hunkStart = -1;
  let k = 0;
  while (k < rows.length) {
    if (!keep[k]) {
      inHunk = false;
      k++;
      continue;
    }
    if (!inHunk) {
      hunkStart = k;
      let hunkEnd = k;
      let oStart = null, nStart = null, oCount = 0, nCount = 0;
      while (hunkEnd < rows.length && keep[hunkEnd]) {
        const r = rows[hunkEnd];
        if (r.t === 0 || r.t === 1) { if (oStart == null) oStart = r.o; oCount++; }
        if (r.t === 0 || r.t === 2) { if (nStart == null) nStart = r.n; nCount++; }
        hunkEnd++;
      }
      lines.push(`@@ -${oStart ?? 1},${oCount} +${nStart ?? 1},${nCount} @@`);
      inHunk = true;
    }
    const r = rows[k];
    lines.push((r.t === 1 ? '-' : r.t === 2 ? '+' : ' ') + (r.s ?? ''));
    if (lines.length >= maxLines) {
      lines.push(`@@ … diff truncated (${rows.length - k - 1} more lines) … @@`);
      break;
    }
    k++;
  }
  return lines.join('\n');
}

export function renderRichDiffHtml(diffText, optsOrMax = {}) {
  const opts = typeof optsOrMax === 'number' ? { maxLines: optsOrMax } : (optsOrMax || {});
  const esc = typeof opts.esc === 'function' ? opts.esc : defaultEsc;
  const maxLines = typeof opts.maxLines === 'number' ? opts.maxLines : 320;
  const allLines = String(diffText || '').split('\n');
  const truncated = allLines.length > maxLines;
  const lines = truncated ? allLines.slice(0, maxLines) : allLines;
  const out = [];
  for (const line of lines) {
    if (line.startsWith('@@')) {
      out.push(`<div class="v2-diff-l is-hunk">${esc(line)}</div>`);
    } else if (line.startsWith('+++') || line.startsWith('---')) {
      out.push(`<div class="v2-diff-l is-meta">${esc(line)}</div>`);
    } else if (line.startsWith('+')) {
      out.push(`<div class="v2-diff-l is-add"><span class="v2-diff-sg">+</span><span class="v2-diff-c">${esc(line.slice(1)) || ' '}</span></div>`);
    } else if (line.startsWith('-')) {
      out.push(`<div class="v2-diff-l is-del"><span class="v2-diff-sg">−</span><span class="v2-diff-c">${esc(line.slice(1)) || ' '}</span></div>`);
    } else {
      const body = line.startsWith(' ') ? line.slice(1) : line;
      out.push(`<div class="v2-diff-l is-ctx"><span class="v2-diff-sg"> </span><span class="v2-diff-c">${esc(body) || ' '}</span></div>`);
    }
  }
  if (truncated) {
    out.push(`<div class="v2-diff-l is-trunc">… ${allLines.length - maxLines} more diff lines omitted</div>`);
  }
  return `<div class="v2-diff-code">${out.join('')}</div>`;
}

// Linkify recognizable file paths inside tool arguments/outputs safely.
const PATH_TOKEN_RE = /(?:^|[\s"'`(\[{=:,])((?:~\/|\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._@+-]+)+|(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+\.[A-Za-z0-9]{1,10})(?::\d+(?::\d+)?)?)/g;

export function linkifyPathsInText(text, optsOrCwd = {}) {
  const opts = typeof optsOrCwd === 'string' ? { cwd: optsOrCwd } : (optsOrCwd || {});
  const cwd = opts.cwd || '';
  const knownPaths = opts.knownPaths || [];
  const esc = typeof opts.esc === 'function' ? opts.esc : defaultEsc;
  const src = String(text || '');
  if (!src) return '';
  // Skip expensive regex matching on massive blobs (> 40 KB)
  if (src.length > 40000) return esc(src);

  const ranges = [];
  const addRange = (start, end, targetPath, display) => {
    if (end <= start) return;
    for (const r of ranges) {
      if (start < r.end && end > r.start) return; // overlap
    }
    ranges.push({ start, end, targetPath, display });
  };

  // 1. Exact known paths first (longest first)
  const uniqKnown = [...new Set((knownPaths || []).filter(p => typeof p === 'string' && p.length >= 3))]
    .sort((a, b) => b.length - a.length)
    .slice(0, 24);
  if (uniqKnown.length) {
    const rx = new RegExp(uniqKnown.map(p => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');
    for (const m of src.matchAll(rx)) {
      const matched = m[0];
      const abs = resolveToolPath(matched.replace(/:\d+(?::\d+)?$/, ''), cwd);
      addRange(m.index, m.index + matched.length, abs, matched);
    }
  }

  // 2. General path tokens (e.g. /home/maxime/Projects/foo.js:42, v2/ui/timeline.js:12)
  PATH_TOKEN_RE.lastIndex = 0;
  let m;
  let matchCount = 0;
  while ((m = PATH_TOKEN_RE.exec(src)) !== null && matchCount < 80) {
    const raw = m[1];
    if (!raw) continue;
    // Skip URLs and MIME-like tokens
    if (/^(?:https?|wss?|file|ftp):/i.test(raw)) continue;
    const prefixStart = m.index + m[0].length - raw.length;
    if (prefixStart >= 3 && src.slice(prefixStart - 3, prefixStart) === '://') continue;
    if (prefixStart > 0 && src.slice(Math.max(0, prefixStart - 80), prefixStart).match(/https?:\/\/[^\s"'`]*$/i)) continue;
    if (/^(?:application|text|image|audio|video|font|multipart)\//i.test(raw)) continue;
    if (raw.startsWith('/api/') || raw.startsWith('/v2/ui/')) continue;
    if (/^\/(?:dev\/null|dev\/stderr|dev\/stdout|dev\/stdin|usr\/bin|usr\/sbin|usr\/local\/bin|usr\/local\/sbin|bin|sbin)(?:\/)?$/.test(raw)) continue;
    const cleanPath = raw.replace(/:\d+(?::\d+)?$/, '');
    const target = resolveToolPath(cleanPath, cwd);
    addRange(prefixStart, prefixStart + raw.length, target, raw);
    matchCount++;
  }

  if (!ranges.length) return esc(src);
  ranges.sort((a, b) => a.start - b.start);
  let out = '';
  let at = 0;
  for (const r of ranges) {
    if (r.start > at) out += esc(src.slice(at, r.start));
    out += `<button type="button" class="msg-path v2-inline-path" data-transcript-path="${esc(r.targetPath)}" title="Open ${esc(r.targetPath)}">${esc(r.display)}</button>`;
    at = r.end;
  }
  if (at < src.length) out += esc(src.slice(at));
  return out;
}
