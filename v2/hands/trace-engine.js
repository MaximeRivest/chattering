'use strict';
// Unified Deep Conversation Trace & Exact Provider Wire Engine.
// Runs inside each person's isolated OS-account Hands worker (design/106 compliant).
//
// Delivers:
//   1. At-a-glance hierarchical trace sections & proportional token accounting
//      for every API call (Call #1 .. Call #N) + compactions + call-to-call diffs
//   2. Exact Provider Wire Payload rendering ("as the receiving server sees it"):
//        - Claude Code: 100% SHA-256 verified reconstruction from api-request-shape,
//          api-request-blob, api-request & transcript records (Anthropic /v1/messages)
//        - Pi: 100% SHA-256 verified verbatim capture from prompt-capture.ts
//          wire-trace.jsonl (any provider format) + fallback reconstruction
//        - Antigravity: full verbatim prompt snapshot decoded from gen_metadata
//          (system prompt + named sections + all tool JSON schemas + every wire
//          message with exact Google token counts & thought signatures + token tree),
//          rendered as Gemini generateContent REST JSON and Native Prompt JSON
//        - Codex: OpenAI Responses API reconstruction from rollout-*.jsonl
//        - Muse: Provider wire reconstruction from session.jsonl (base_instructions,
//          ordered developer run_context_messages, toolset, per-lane traces)
//        - MasterNotebook fallback when no native file is bound or accessible (guests)

const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { normalizeUsage, inferModelContextWindow } = require('../protocol/schema.js');
const agyTranscript = require('./adapters/agy-transcript.js');
const agyWireFilter = require('./adapters/agy-wire-filter.js');
const { homeDir } = require('./sandbox.js');

const MAX_INLINE_CONTENT_CHARS = 24000;
const MAX_CACHE_ENTRIES = 6;
const SECRET_HEADER_RE = /^(authorization|proxy-authorization|x-api-key|api-key|x-goog-api-key|cookie|set-cookie|x-auth-token|x-session-token)$/i;
const SECRET_VALUE_RE = /(bearer\s+(?!\$)\S+|sk-[a-z0-9_-]{12,}|aiza[a-z0-9_-]{16,})/i;

// Small in-memory LRU cache keyed by file path + mtime + size so scrubbing
// across 30+ API calls responds in <3ms without re-parsing multi-MB logs.
const traceCache = new Map();
function cacheGet(key, sig) {
  const hit = traceCache.get(key);
  if (!hit || hit.sig !== sig) return null;
  traceCache.delete(key);
  traceCache.set(key, hit);
  return hit.value;
}
function cacheSet(key, sig, value) {
  if (traceCache.has(key)) traceCache.delete(key);
  traceCache.set(key, { sig, value });
  while (traceCache.size > MAX_CACHE_ENTRIES) {
    const firstKey = traceCache.keys().next().value;
    traceCache.delete(firstKey);
  }
}

function fileSig(filePath, extraPaths = []) {
  const bits = [];
  for (const p of [filePath, ...extraPaths]) {
    if (!p) continue;
    try {
      const st = fs.statSync(p);
      bits.push(`${p}:${st.mtimeMs}:${st.size}`);
    } catch {
      bits.push(`${p}:0`);
    }
  }
  return bits.join('|');
}

function canonJson(v) {
  if (v === null || v === undefined) return 'null';
  if (typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) {
    return '[' + v.map(x => (x === undefined ? 'null' : canonJson(x))).join(',') + ']';
  }
  const keys = Object.keys(v).filter(k => v[k] !== undefined).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + canonJson(v[k])).join(',') + '}';
}

function sha256Canon(v) {
  return crypto.createHash('sha256').update(canonJson(v)).digest('hex');
}

function estTokens(strOrChars) {
  const n = typeof strOrChars === 'number' ? strOrChars : String(strOrChars || '').length;
  return n > 0 ? Math.ceil(n / 4) : 0;
}

function byteLen(s) {
  return Buffer.byteLength(String(s || ''), 'utf8');
}

function brief(s, n = 120) {
  const clean = String(s == null ? '' : s).replace(/\s+/g, ' ').trim();
  return clean.length > n ? clean.slice(0, n - 1) + '…' : clean;
}

function clipInline(text, limit = MAX_INLINE_CONTENT_CHARS) {
  const str = String(text == null ? '' : text);
  if (str.length <= limit) return { content: str, truncated: false };
  return { content: str.slice(0, limit), truncated: true };
}

function harnessDisplayName(h) {
  switch (String(h || '').toLowerCase()) {
    case 'agy': return 'Antigravity';
    case 'pi': return 'Pi';
    case 'claude': return 'Claude Code';
    case 'codex': return 'Codex';
    case 'muse': return 'Muse Code';
    default: return h || 'Conversation';
  }
}

function extractText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map(b => {
      if (!b) return '';
      if (typeof b === 'string') return b;
      if (typeof b.text === 'string') return b.text;
      if (typeof b.thinking === 'string') return b.thinking;
      if (typeof b.content === 'string') return b.content;
      if (Array.isArray(b.content)) return extractText(b.content);
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function buildBreakdown(u) {
  if (!u) return { inputNew: 0, cacheRead: 0, cacheWrite: 0, output: 0, thinking: 0, cacheHitPct: 0 };
  const ctx = Number(u.contextTokens || 0);
  const cacheRead = Number(u.cacheRead || 0);
  const cacheWrite = Number(u.cacheWrite || 0);
  const inputNew = Number(u.inputNew != null ? u.inputNew : Math.max(0, ctx - cacheRead - cacheWrite));
  const output = Number(u.output || 0);
  const thinking = Number(u.thinking || 0);
  const cacheHitPct = ctx > 0 ? Math.min(100, Math.round((cacheRead / ctx) * 100)) : 0;
  return { inputNew, cacheRead, cacheWrite, output, thinking, cacheHitPct };
}

function redactHeaders(headers = {}) {
  const out = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (!k) continue;
    const val = Array.isArray(v) ? v.join(', ') : String(v ?? '');
    if (SECRET_HEADER_RE.test(k) && !val.includes('$') && val !== '<redacted>') {
      out[k] = '<redacted>';
    } else if (SECRET_VALUE_RE.test(val)) {
      out[k] = '<redacted>';
    } else {
      out[k] = val;
    }
  }
  return out;
}

function shellQuote(s) {
  return "'" + String(s || '').replace(/'/g, "'\\''") + "'";
}

function buildHttpEnvelope({ method = 'POST', url = '', headers = {}, payload = {} }) {
  let host = '';
  let reqPath = '/';
  try {
    const parsed = new URL(url || 'https://api.example.com/');
    host = parsed.host;
    reqPath = parsed.pathname + parsed.search;
  } catch {
    reqPath = url || '/';
  }
  const safeHdrs = redactHeaders(headers);
  const hdrLines = [`${method} ${reqPath} HTTP/1.1`];
  if (host) hdrLines.push(`Host: ${host}`);
  for (const [k, v] of Object.entries(safeHdrs)) {
    hdrLines.push(`${k}: ${v}`);
  }
  const jsonStr = JSON.stringify(payload, null, 2);
  return `${hdrLines.join('\n')}\n\n${jsonStr}`;
}

function buildCurlCommands({ url = '', headers = {}, payload = {}, filename = 'request.json' }) {
  const safeHdrs = redactHeaders(headers);
  const hFlags = Object.entries(safeHdrs).map(([k, v]) => {
    // Allow $ENV_VAR expansion in double quotes for auth placeholders, single-quote everything else
    if (/\$[A-Z0-9_]+/.test(v)) {
      const escaped = `${k}: ${v}`.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      return `  -H "${escaped}"`;
    }
    return `  -H ${shellQuote(`${k}: ${v}`)}`;
  });
  const targetUrl = url || 'https://api.example.com/v1/messages';
  const fileCmd = [
    `curl -sS -X POST ${shellQuote(targetUrl)} \\`,
    ...hFlags.map(h => `${h} \\`),
    `  --data-binary @${shellQuote(filename)}`,
  ].join('\n');

  const compactBody = JSON.stringify(payload);
  let inlineCmd;
  if (compactBody.length <= 48000) {
    inlineCmd = [
      `curl -sS -X POST ${shellQuote(targetUrl)} \\`,
      ...hFlags.map(h => `${h} \\`),
      `  --data-raw ${shellQuote(compactBody)}`,
    ].join('\n');
  } else {
    inlineCmd = `# Payload is ${(compactBody.length / 1024).toFixed(1)} KB — download ${filename} and send with --data-binary:\n${fileCmd}`;
  }
  return { curl: inlineCmd, curlFileCmd: fileCmd };
}

// Split a large prompt string into clean named sub-sections when it uses XML tags
// (<identity>...</identity>) or top-level Markdown headings (# ... / ## ...).
function splitPromptSubsections(text, idPrefix, baseWirePath) {
  const raw = String(text || '');
  if (raw.length < 400) return [];

  // 1. Try top-level XML tag blocks (<tag>...</tag>)
  const xmlRe = /<([a-zA-Z][\w:-]{1,40})(?:\s+[^>]*)?>[\s\S]*?<\/\1>/g;
  const xmlMatches = [];
  let m;
  let covered = 0;
  while ((m = xmlRe.exec(raw)) !== null) {
    if (m[0].length < 40) continue;
    xmlMatches.push({ tag: m[1], full: m[0], index: m.index });
    covered += m[0].length;
    if (xmlMatches.length >= 40) break;
  }
  if (xmlMatches.length >= 2 && covered >= raw.length * 0.35) {
    return xmlMatches.map((xm, idx) => {
      const clipped = clipInline(xm.full);
      return {
        id: `${idPrefix}:xml:${idx}:${xm.tag}`,
        kind: xm.tag === 'system-reminder' ? 'injection' : xm.tag === 'project_memory' || xm.tag === 'attached_context' ? 'context' : 'system',
        role: 'system',
        label: `<${xm.tag}>`,
        sublabel: `${xm.full.length.toLocaleString()} chars`,
        wirePath: baseWirePath,
        tokens: estTokens(xm.full),
        tokensExact: false,
        chars: xm.full.length,
        bytes: byteLen(xm.full),
        cacheState: 'unknown',
        addedInCall: false,
        preview: brief(xm.full, 140),
        content: clipped.content,
        truncated: clipped.truncated,
        _fullText: xm.full,
        children: [],
      };
    });
  }

  // 2. Try Markdown headings (# / ##)
  const lines = raw.split('\n');
  const mdChunks = [];
  let curTitle = 'Preamble';
  let curLines = [];
  let inFence = false;
  for (const ln of lines) {
    if (/^\s*```/.test(ln)) inFence = !inFence;
    const hm = !inFence ? /^(#{1,2})\s+(.+)$/.exec(ln) : null;
    if (hm) {
      const body = curLines.join('\n').trim();
      if (body) mdChunks.push({ title: curTitle, text: body });
      curTitle = hm[2].trim().slice(0, 80);
      curLines = [ln];
    } else {
      curLines.push(ln);
    }
  }
  const tailBody = curLines.join('\n').trim();
  if (tailBody) mdChunks.push({ title: curTitle, text: tailBody });
  if (mdChunks.length >= 2 && mdChunks.length <= 50) {
    return mdChunks.map((ch, idx) => {
      const clipped = clipInline(ch.text);
      return {
        id: `${idPrefix}:md:${idx}`,
        kind: 'system',
        role: 'system',
        label: ch.title,
        sublabel: `${ch.text.length.toLocaleString()} chars`,
        wirePath: baseWirePath,
        tokens: estTokens(ch.text),
        tokensExact: false,
        chars: ch.text.length,
        bytes: byteLen(ch.text),
        cacheState: 'unknown',
        addedInCall: false,
        preview: brief(ch.text, 140),
        content: clipped.content,
        truncated: clipped.truncated,
        _fullText: ch.text,
        children: [],
      };
    });
  }
  return [];
}

const CATEGORY_ORDER = [
  { kind: 'system', label: 'System Prompt' },
  { kind: 'tool_def', label: 'Tools' },
  { kind: 'context', label: 'Context & Memory' },
  { kind: 'injection', label: 'Injections & Hooks' },
  { kind: 'compaction', label: 'Compaction' },
  { kind: 'user', label: 'User' },
  { kind: 'thinking', label: 'Thinking' },
  { kind: 'assistant', label: 'Assistant' },
  { kind: 'tool_call', label: 'Tool Calls' },
  { kind: 'tool_result', label: 'Tool Results' },
  { kind: 'image', label: 'Images' },
];

function computeCategoryTotals(sections) {
  const map = new Map();
  for (const c of CATEGORY_ORDER) {
    map.set(c.kind, { kind: c.kind, label: c.label, tokens: 0, bytes: 0, count: 0, exact: true });
  }
  const addLeaf = node => {
    if (!node) return;
    if (Array.isArray(node.children) && node.children.length > 0 && node._groupOnly) {
      for (const ch of node.children) addLeaf(ch);
      return;
    }
    const k = map.has(node.kind) ? node.kind : 'assistant';
    const acc = map.get(k);
    acc.tokens += Number(node.tokens || 0);
    acc.bytes += Number(node.bytes || 0);
    acc.count += 1;
    if (!node.tokensExact) acc.exact = false;
  };
  for (const s of sections || []) addLeaf(s);
  return [...map.values()].filter(c => c.tokens > 0 || c.bytes > 0 || c.count > 0);
}

// Calibrate estimated leaf token counts gently to match actual measured call contextTokens
// ONLY when exact per-section token counts are unavailable. Leaves `tokensExact: false`.
function calibrateEstimatedTokens(sections, actualContextTokens) {
  if (!actualContextTokens || actualContextTokens <= 0) return;
  let exactSum = 0;
  let estSum = 0;
  const leaves = [];
  const collect = n => {
    if (!n) return;
    if (Array.isArray(n.children) && n.children.length && n._groupOnly) {
      for (const ch of n.children) collect(ch);
      return;
    }
    leaves.push(n);
    if (n.tokensExact) exactSum += Number(n.tokens || 0);
    else estSum += Number(n.tokens || 0);
  };
  for (const s of sections) collect(s);
  if (estSum <= 0) return;
  const targetEst = Math.max(0, actualContextTokens - exactSum);
  if (targetEst <= 0) return;
  const ratio = targetEst / estSum;
  // Avoid wildly distorting estimates when e.g. tool schemas are missing on Codex
  if (ratio < 0.35 || ratio > 2.5) return;
  for (const l of leaves) {
    if (!l.tokensExact) l.tokens = Math.max(1, Math.round(Number(l.tokens || 0) * ratio));
  }
  // Roll up parent group totals
  const rollup = n => {
    if (!n || !Array.isArray(n.children) || !n.children.length) return Number(n ? n.tokens || 0 : 0);
    let sum = 0;
    for (const ch of n.children) sum += rollup(ch);
    if (n._groupOnly) n.tokens = sum;
    return Number(n.tokens || 0);
  };
  for (const s of sections) rollup(s);
}

function stripInternalFields(sections) {
  return (sections || []).map(s => {
    const out = { ...s };
    delete out._fullText;
    delete out._wireSlice;
    delete out._groupOnly;
    if (Array.isArray(s.children)) out.children = stripInternalFields(s.children);
    return out;
  });
}

function findSectionById(sections, targetId) {
  for (const s of sections || []) {
    if (!s) continue;
    if (s.id === targetId) return s;
    if (Array.isArray(s.children) && s.children.length) {
      const hit = findSectionById(s.children, targetId);
      if (hit) return hit;
    }
  }
  return null;
}

function buildWireIndex(sections, out = []) {
  for (const s of sections || []) {
    if (!s) continue;
    out.push({
      id: s.id,
      kind: s.kind,
      role: s.role || '',
      label: s.label || '',
      sublabel: s.sublabel || '',
      wirePath: s.wirePath || null,
      tokens: Number(s.tokens || 0),
      tokensExact: Boolean(s.tokensExact),
      bytes: Number(s.bytes || 0),
      cacheState: s.cacheState || 'unknown',
      ...(s.cacheBreakpoint ? { cacheBreakpoint: s.cacheBreakpoint } : {}),
    });
    if (Array.isArray(s.children) && s.children.length) {
      buildWireIndex(s.children, out);
    }
  }
  return out;
}

function getAtPath(obj, pathArr) {
  if (!Array.isArray(pathArr) || !pathArr.length) return obj;
  let cur = obj;
  for (const seg of pathArr) {
    if (cur == null) return undefined;
    cur = cur[seg];
  }
  return cur;
}

function applyCacheControlPath(obj, ccPath, val) {
  if (!Array.isArray(ccPath) || !ccPath.length) return;
  let cur = obj;
  for (let i = 0; i < ccPath.length; i++) {
    if (cur == null) return;
    cur = cur[ccPath[i]];
  }
  if (cur && typeof cur === 'object') cur.cache_control = val;
}

function cloneJson(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

function summarizeBlockLabel(b) {
  if (!b || typeof b !== 'object') return { kind: 'assistant', label: 'Block', text: String(b || '') };
  const t = b.type;
  if (t === 'thinking' || b.thought === true) {
    const txt = b.thinking || b.text || '';
    return { kind: 'thinking', label: 'Thinking', sublabel: `${txt.length.toLocaleString()} chars`, text: txt };
  }
  if (t === 'redacted_thinking') {
    return { kind: 'thinking', label: 'Redacted thinking', sublabel: `${String(b.data || '').length} bytes`, text: String(b.data || '') };
  }
  if (t === 'tool_use' || t === 'toolCall' || b.functionCall) {
    const fc = b.functionCall || b;
    const nm = fc.name || 'tool';
    const argsObj = fc.input !== undefined ? fc.input : (fc.args !== undefined ? fc.args : fc.arguments);
    const argsStr = typeof argsObj === 'string' ? argsObj : JSON.stringify(argsObj || {}, null, 2);
    return { kind: 'tool_call', label: `Call: ${nm}`, sublabel: brief(argsStr, 72), text: argsStr };
  }
  if (t === 'tool_result' || b.functionResponse) {
    const fr = b.functionResponse || b;
    const txt = b.functionResponse
      ? (typeof fr.response === 'string' ? fr.response : JSON.stringify(fr.response || {}, null, 2))
      : extractText(fr.content);
    return {
      kind: 'tool_result',
      label: b.functionResponse ? `Result: ${fr.name || 'tool'}` : (b.is_error ? 'Tool error result' : 'Tool result'),
      sublabel: fr.tool_use_id ? String(fr.tool_use_id).slice(0, 18) : (fr.id ? String(fr.id).slice(0, 18) : ''),
      text: txt,
    };
  }
  if (t === 'tool_addition') {
    const txt = JSON.stringify(b, null, 2);
    return { kind: 'tool_def', label: `Tool added: ${b.name || (b.tool && b.tool.name) || 'inline tool'}`, sublabel: 'mid-conversation', text: txt };
  }
  if (t === 'image' || t === 'input_image' || t === 'image_url' || b.inlineData) {
    const mime = (b.source && b.source.media_type) || (b.inlineData && b.inlineData.mimeType) || 'image';
    const dataLen = (b.source && b.source.data && b.source.data.length)
      || (b.inlineData && b.inlineData.data && b.inlineData.data.length)
      || (b.image_url && b.image_url.url && b.image_url.url.length)
      || 0;
    return { kind: 'image', label: `Image (${mime})`, sublabel: dataLen ? `${Math.round(dataLen / 1024)} KB base64` : '', text: `[image ${mime}, ${dataLen} chars]` };
  }
  const txt = typeof b.text === 'string' ? b.text : JSON.stringify(b, null, 2);
  if (txt.includes('<system-reminder>')) {
    return { kind: 'injection', label: '<system-reminder>', sublabel: brief(txt.replace(/<\/?system-reminder>/g, ''), 72), text: txt };
  }
  if (txt.includes('<project_memory')) {
    return { kind: 'context', label: '<project_memory>', sublabel: brief(txt, 72), text: txt };
  }
  if (txt.includes('<attached_context')) {
    return { kind: 'context', label: '<attached_context>', sublabel: brief(txt, 72), text: txt };
  }
  if (txt.includes('<SYSTEM_MESSAGE>')) {
    return { kind: 'injection', label: '<SYSTEM_MESSAGE>', sublabel: brief(txt, 72), text: txt };
  }
  return { kind: null, label: t || 'text', sublabel: brief(txt, 72), text: txt };
}

function makeMessageSectionFromGeneric({ msg, msgIdx, wirePathBase, addedInCall = false, cacheState = 'unknown', cacheBpMap = null, exactTokens = null, stepIdx = null, ts = null }) {
  const role = String(msg && (msg.role || msg.type) || 'user');
  const baseKind = role === 'system' || role === 'developer' ? 'injection'
    : role === 'assistant' || role === 'model' ? 'assistant'
    : role === 'tool' || role === 'tool_response' || role === 'toolResult' ? 'tool_result'
    : 'user';

  const content = msg && (msg.content !== undefined ? msg.content : msg.parts);
  const children = [];
  let fullTextParts = [];
  let dominantKind = baseKind;

  if (Array.isArray(content)) {
    const contentKey = msg.parts !== undefined ? 'parts' : 'content';
    for (let bi = 0; bi < content.length; bi++) {
      const b = content[bi];
      const info = summarizeBlockLabel(b);
      const bKind = info.kind || baseKind;
      const bPath = [...wirePathBase, contentKey, bi];
      const bpKey = bPath.join('.');
      const bp = (b && b.cache_control) || (cacheBpMap && cacheBpMap.get(bpKey)) || null;
      const rawStr = info.text;
      const clipped = clipInline(rawStr);
      fullTextParts.push(rawStr);
      children.push({
        id: `msg:${msgIdx}:b:${bi}`,
        kind: bKind,
        role,
        label: info.label === 'text' ? `${role} text` : info.label,
        sublabel: info.sublabel || '',
        wirePath: bPath,
        tokens: estTokens(rawStr),
        tokensExact: false,
        chars: rawStr.length,
        bytes: byteLen(JSON.stringify(b)),
        cacheState: bp ? 'breakpoint' : cacheState,
        ...(bp ? { cacheBreakpoint: bp } : {}),
        addedInCall,
        stepIdx,
        ts,
        preview: brief(rawStr, 140),
        content: clipped.content,
        truncated: clipped.truncated,
        _fullText: rawStr,
        _wireSlice: b,
        children: [],
      });
    }
    if (children.length && children.every(c => c.kind === 'tool_result')) dominantKind = 'tool_result';
    else if (children.length && children.every(c => c.kind === 'injection')) dominantKind = 'injection';
    else if (children.length && children.every(c => c.kind === 'context')) dominantKind = 'context';
  } else {
    const rawStr = typeof content === 'string' ? content : (typeof msg.text === 'string' ? msg.text : JSON.stringify(msg, null, 2));
    fullTextParts.push(rawStr);
    if (rawStr.includes('<system-reminder>') || rawStr.includes('<SYSTEM_MESSAGE>')) dominantKind = 'injection';
    else if (rawStr.includes('<project_memory') || rawStr.includes('<attached_context')) dominantKind = 'context';
    // Split multi-XML user prompts into inspectable children!
    if (role === 'user' && rawStr.length >= 600) {
      const subXml = splitPromptSubsections(rawStr, `msg:${msgIdx}`, wirePathBase);
      if (subXml.length >= 2) {
        for (const sx of subXml) {
          sx.role = role;
          sx.cacheState = cacheState;
          sx.addedInCall = addedInCall;
          children.push(sx);
        }
      }
    }
  }

  const combined = fullTextParts.join('\n\n');
  const clipped = clipInline(combined);
  const rawJsonBytes = byteLen(JSON.stringify(msg));
  const msgBp = (msg && msg.cache_control) || (cacheBpMap && cacheBpMap.get(wirePathBase.join('.'))) || null;
  const hasChildBp = children.some(c => c.cacheBreakpoint);
  const tokens = exactTokens != null && exactTokens > 0
    ? exactTokens
    : (children.length && Array.isArray(content) ? children.reduce((s, c) => s + c.tokens, 0) : estTokens(combined || JSON.stringify(msg)));

  let label = `${role} #${msgIdx}`;
  if (dominantKind === 'tool_result') {
    const names = children.map(c => c.label.replace(/^Result:\s*/, '')).filter(Boolean);
    label = names.length === 1 ? `Tool result · ${names[0]}` : `Tool results (${children.length})`;
  } else if (role === 'assistant' || role === 'model') {
    const tcCount = children.filter(c => c.kind === 'tool_call').length;
    const hasThink = children.some(c => c.kind === 'thinking');
    const bits = [];
    if (hasThink) bits.push('thinking');
    if (tcCount) bits.push(`${tcCount} tool call${tcCount > 1 ? 's' : ''}`);
    label = bits.length ? `Assistant (${bits.join(' + ')})` : 'Assistant reply';
  } else if (role === 'system' || role === 'developer') {
    label = `${role} injection`;
  } else if (role === 'user') {
    label = 'User message';
  }

  return {
    id: `msg:${msgIdx}`,
    kind: dominantKind,
    role,
    label,
    sublabel: brief(combined, 88),
    wirePath: wirePathBase,
    tokens,
    tokensExact: exactTokens != null && exactTokens > 0,
    chars: combined.length,
    bytes: rawJsonBytes,
    cacheState: (msgBp || hasChildBp) ? 'breakpoint' : cacheState,
    ...(msgBp ? { cacheBreakpoint: msgBp } : {}),
    addedInCall,
    stepIdx,
    ts,
    preview: brief(combined, 160),
    content: clipped.content,
    truncated: clipped.truncated,
    _fullText: combined,
    _wireSlice: msg,
    _groupOnly: Array.isArray(content) && children.length > 1,
    children: children.length > 1 || (Array.isArray(content) && children.length === 1 && children[0].kind !== dominantKind) ? children : [],
  };
}

function makeTurnGroupedMessages(msgSections, wireArrayKey, rawArray, labelPrefix = 'Messages') {
  if (!msgSections.length) return null;
  const totalTokens = msgSections.reduce((s, c) => s + Number(c.tokens || 0), 0);
  const totalChars = msgSections.reduce((s, c) => s + Number(c.chars || 0), 0);
  const totalBytes = byteLen(JSON.stringify(rawArray || []));
  const allExact = msgSections.every(m => m.tokensExact);

  // Small conversations stay flat under group:messages (no unnecessary nesting)
  if (msgSections.length <= 10) {
    return {
      id: 'group:messages',
      kind: 'user',
      role: wireArrayKey,
      label: `${labelPrefix} (${msgSections.length})`,
      sublabel: `${msgSections.filter(m => m.addedInCall).length} added in this call`,
      wirePath: [wireArrayKey],
      tokens: totalTokens,
      tokensExact: allExact,
      chars: totalChars,
      bytes: totalBytes,
      cacheState: 'cached',
      addedInCall: msgSections.some(m => m.addedInCall),
      preview: `${msgSections.length} wire messages`,
      content: '',
      truncated: false,
      _wireSlice: rawArray,
      _groupOnly: true,
      children: msgSections,
    };
  }

  // Group into Turns split on genuine human `user` messages
  const turns = [];
  let curTurn = null;
  const isTurnStarter = m => m && m.kind === 'user' && m.role === 'user';
  for (const m of msgSections) {
    if (isTurnStarter(m) || !curTurn) {
      curTurn = {
        idx: turns.length + 1,
        starter: isTurnStarter(m) ? m : null,
        items: [],
      };
      turns.push(curTurn);
    }
    curTurn.items.push(m);
  }

  const collapseLongTurnIntoRounds = (turnIdx, items) => {
    if (items.length <= 12) return items;
    const out = [];
    let i = 0;
    let roundNo = 0;
    while (i < items.length) {
      const m = items[i];
      if (m.kind === 'assistant' || m.kind === 'thinking' || m.kind === 'tool_call') {
        // Gather assistant/model message + all immediately following tool_result / tool_call messages
        const batch = [m];
        let j = i + 1;
        while (j < items.length && (items[j].kind === 'tool_result' || items[j].kind === 'tool_call' || items[j].kind === 'thinking')) {
          batch.push(items[j]);
          j++;
        }
        if (batch.length >= 2) {
          roundNo++;
          const toolNames = [];
          for (const bm of batch) {
            if (bm.kind === 'tool_call') toolNames.push(bm.label.replace(/^Call:\s*/, ''));
            for (const ch of bm.children || []) {
              if (ch.kind === 'tool_call') toolNames.push(ch.label.replace(/^Call:\s*/, ''));
            }
          }
          const uniqTools = [...new Set(toolNames)].slice(0, 4);
          const rTok = batch.reduce((s, x) => s + Number(x.tokens || 0), 0);
          out.push({
            id: `turn:${turnIdx}:round:${roundNo}`,
            kind: batch.some(x => x.kind === 'tool_result') ? 'tool_result' : 'assistant',
            role: 'round',
            label: uniqTools.length
              ? `Step ${roundNo} · ${uniqTools.join(', ')}${toolNames.length > uniqTools.length ? ` (+${toolNames.length - uniqTools.length})` : ''}`
              : `Step ${roundNo} (${batch.length} msgs)`,
            sublabel: `${batch.length} wire items · ${batch.filter(x => x.kind === 'tool_result').length} tool results`,
            wirePath: batch[0].wirePath,
            tokens: rTok,
            tokensExact: batch.every(x => x.tokensExact),
            chars: batch.reduce((s, x) => s + Number(x.chars || 0), 0),
            bytes: batch.reduce((s, x) => s + Number(x.bytes || 0), 0),
            cacheState: batch.some(x => x.cacheState === 'breakpoint') ? 'breakpoint' : batch.every(x => x.cacheState === 'cached') ? 'cached' : 'uncached',
            addedInCall: batch.some(x => x.addedInCall),
            stepIdx: batch[0].stepIdx,
            preview: brief(batch[0].sublabel || batch[0].preview || '', 120),
            content: '',
            truncated: false,
            _wireSlice: batch.map(x => x._wireSlice).filter(Boolean),
            _groupOnly: true,
            children: batch,
          });
          i = j;
          continue;
        }
      }
      out.push(m);
      i++;
    }
    return out;
  };

  // If there is only 1 turn, lift its rounds directly under group:messages so there isn't a redundant single wrapper!
  let children;
  if (turns.length === 1) {
    children = collapseLongTurnIntoRounds(1, turns[0].items);
  } else {
    children = turns.map(t => {
      const grouped = collapseLongTurnIntoRounds(t.idx, t.items);
      const tTok = t.items.reduce((s, x) => s + Number(x.tokens || 0), 0);
      const starterPreview = t.starter ? brief(t.starter.sublabel || t.starter.preview || '', 68) : 'Preamble / injections';
      return {
        id: `turn:${t.idx}`,
        kind: 'user',
        role: 'turn',
        label: `Turn ${t.idx}${starterPreview ? ' · ' + starterPreview : ''}`,
        sublabel: `${t.items.length} wire msgs${t.items.some(x => x.addedInCall) ? ' · updated' : ''}`,
        wirePath: t.items[0] ? t.items[0].wirePath : [wireArrayKey],
        tokens: tTok,
        tokensExact: t.items.every(x => x.tokensExact),
        chars: t.items.reduce((s, x) => s + Number(x.chars || 0), 0),
        bytes: t.items.reduce((s, x) => s + Number(x.bytes || 0), 0),
        cacheState: t.items.some(x => x.cacheState === 'breakpoint') ? 'breakpoint' : t.items.every(x => x.cacheState === 'cached') ? 'cached' : 'uncached',
        addedInCall: t.items.some(x => x.addedInCall),
        stepIdx: t.items[0] ? t.items[0].stepIdx : null,
        preview: starterPreview,
        content: '',
        truncated: false,
        _wireSlice: t.items.map(x => x._wireSlice).filter(Boolean),
        _groupOnly: true,
        children: grouped,
      };
    });
  }

  return {
    id: 'group:messages',
    kind: 'user',
    role: wireArrayKey,
    label: `${labelPrefix} (${msgSections.length})`,
    sublabel: turns.length > 1
      ? `${turns.length} turns · ${msgSections.filter(m => m.addedInCall).length} added in this call`
      : `${children.length} steps · ${msgSections.filter(m => m.addedInCall).length} added in this call`,
    wirePath: [wireArrayKey],
    tokens: totalTokens,
    tokensExact: allExact,
    chars: totalChars,
    bytes: totalBytes,
    cacheState: 'cached',
    addedInCall: msgSections.some(m => m.addedInCall),
    preview: `${msgSections.length} wire messages`,
    content: '',
    truncated: false,
    _wireSlice: rawArray,
    _groupOnly: true,
    children,
  };
}

// ============================================================================
// 1. CLAUDE CODE — 100% SHA-256 Verified Exact Anthropic Messages API Trace!
// ============================================================================
async function loadClaudeSessionTrace(nativePath, { modelId = '' } = {}) {
  if (!nativePath || !fs.existsSync(nativePath)) return null;
  const sig = fileSig(nativePath);
  const cached = cacheGet('claude:' + nativePath, sig);
  if (cached) return cached;

  const raw = await fsp.readFile(nativePath, 'utf8');
  const lines = raw.split('\n').filter(l => l.trim());

  const shapes = new Map();
  const blobPool = new Map();
  const reqById = new Map();
  const apiCalls = [];
  const compactions = [];
  const attachmentTypes = new Map();
  let totalCostUsd = 0;
  let contextWindow = 0;
  let lastModel = modelId || '';

  let curAsstId = null;
  let curAsstBlocks = [];
  const flushAsst = () => {
    if (curAsstBlocks.length) {
      const m = { role: 'assistant', content: curAsstBlocks };
      blobPool.set(sha256Canon(m), m);
      curAsstBlocks = [];
      curAsstId = null;
    }
  };
  let pendingUserBlocks = [];
  const flushUser = () => {
    if (pendingUserBlocks.length) {
      const m = { role: 'user', content: pendingUserBlocks };
      blobPool.set(sha256Canon(m), m);
      pendingUserBlocks = [];
    }
  };

  let lastTriggerLabel = 'Start';
  let lastCtx = 0;
  let pendingReqForUsage = null;
  let legacyCalls = [];
  let legacyMsgs = [];
  let legacySystem = [];

  for (const line of lines) {
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    if (!o || typeof o !== 'object') continue;

    if (o.type === 'api-request-shape' && o.shapeHash && o.shape) {
      shapes.set(o.shapeHash, o.shape);
      if (o.shape.system) legacySystem = o.shape.system;
      continue;
    }
    if (o.type === 'api-request-blob' && o.hash && o.message) {
      blobPool.set(o.hash, o.message);
      continue;
    }
    if (o.type === 'attachment' && o.attachment && o.attachment.type) {
      const at = String(o.attachment.type);
      attachmentTypes.set(at, (attachmentTypes.get(at) || 0) + 1);
      continue;
    }
    if (o.type === 'cost-state') {
      if (Number(o.totalCostUSD) > 0) totalCostUsd = Number(o.totalCostUSD);
      if (o.modelUsage && typeof o.modelUsage === 'object') {
        for (const [mName, mv] of Object.entries(o.modelUsage)) {
          if (!lastModel && mName) lastModel = mName;
          if (mv && Number(mv.contextWindow) > 0) contextWindow = Number(mv.contextWindow);
        }
      }
      continue;
    }
    if (o.type === 'system' && o.subtype === 'compact_boundary') {
      const preTok = Number((o.compactMetadata && o.compactMetadata.preTokens) || lastCtx || 0);
      const cp = {
        idx: compactions.length + 1,
        source: 'claude-compact',
        beforeTokens: preTok,
        afterTokens: 0,
        ts: o.timestamp || null,
        summary: String(o.summary || 'Claude Code compacted earlier conversation history.'),
      };
      compactions.push(cp);
      apiCalls.push({
        kind: 'compaction',
        ts: o.timestamp || null,
        label: 'Claude Code compacted',
        compaction: cp,
      });
      legacyMsgs = [];
      lastTriggerLabel = 'Post-compaction';
      continue;
    }

    if (o.type === 'assistant' && o.message) {
      flushUser();
      const m = o.message;
      if (m.model) lastModel = m.model;
      const mid = m.id || null;
      if (curAsstId && mid && mid !== curAsstId) flushAsst();
      curAsstId = mid;
      if (Array.isArray(m.content)) {
        curAsstBlocks.push(...m.content);
        const snap = { role: 'assistant', content: [...curAsstBlocks] };
        blobPool.set(sha256Canon(snap), snap);
      }
      if (m.usage && typeof m.usage === 'object') {
        const u = normalizeUsage(m.usage, { agentId: 'claude', modelId: m.model || lastModel, contextWindow, prevContextTokens: lastCtx || null });
        if (u && u.contextTokens > 0) {
          if (compactions.length && !compactions[compactions.length - 1].afterTokens) {
            compactions[compactions.length - 1].afterTokens = u.contextTokens;
          }
          if (pendingReqForUsage) {
            pendingReqForUsage.usage = u;
            pendingReqForUsage.response = {
              id: m.id || null,
              stopReason: m.stop_reason || null,
              model: m.model || null,
              usage: m.usage,
            };
          } else {
            legacyCalls.push({
              kind: 'call',
              model: m.model || lastModel,
              ts: o.timestamp || null,
              label: lastTriggerLabel,
              usage: u,
              messages: cloneJson(legacyMsgs),
              response: { id: m.id || null, stopReason: m.stop_reason || null, usage: m.usage },
            });
          }
          lastCtx = u.contextTokens;
        }
      }
      legacyMsgs.push({ role: 'assistant', content: m.content });
      continue;
    }

    if (o.type === 'user' && o.message) {
      flushAsst();
      const rawC = o.message.content;
      const single = { role: 'user', content: rawC };
      blobPool.set(sha256Canon(single), single);
      const arr = Array.isArray(rawC) ? rawC : [{ type: 'text', text: String(rawC) }];
      pendingUserBlocks.push(...arr);
      const merged = { role: 'user', content: [...pendingUserBlocks] };
      blobPool.set(sha256Canon(merged), merged);

      if (o.isCompactSummary && compactions.length) {
        compactions[compactions.length - 1].summary = extractText(rawC).trim();
      }
      if (Array.isArray(rawC) && rawC.every(c => c && c.type === 'tool_result')) {
        lastTriggerLabel = 'Tool result';
      } else if (!o.isMeta) {
        const txt = extractText(rawC);
        if (txt.trim()) lastTriggerLabel = 'User: ' + brief(txt, 60);
      }
      legacyMsgs.push({ role: 'user', content: rawC });
      continue;
    }

    if (o.type === 'api-request') {
      flushAsst();
      flushUser();
      const baseEntry = o.base && reqById.has(o.base) ? reqById.get(o.base) : null;
      const baseMsgs = baseEntry ? baseEntry.messages : [];
      const baseHashes = baseEntry ? baseEntry.hashes : [];
      const keep = Number(o.keep || 0);
      const keptMsgs = baseMsgs.slice(0, keep);
      const keptHashes = baseHashes.slice(0, keep);
      const tailHashes = Array.isArray(o.tail) ? o.tail : [];
      const missingHashes = [];
      const tailMsgs = tailHashes.map(h => {
        const found = blobPool.get(h);
        if (!found) missingHashes.push(h);
        return found || { role: 'user', content: [{ type: 'text', text: `[unresolved blob ${h.slice(0, 12)}]` }] };
      });
      const msgs = [...keptMsgs, ...tailMsgs];
      const hashes = [...keptHashes, ...tailHashes];
      reqById.set(o.id, { messages: msgs, hashes });

      const shape = shapes.get(o.shapeHash) || null;
      let verifiedRecord = null;
      let digestVerified = false;
      if (shape && !missingHashes.length) {
        verifiedRecord = cloneJson({
          ...(o.params || {}),
          ...(shape.system !== undefined ? { system: shape.system } : {}),
          ...(shape.tools !== undefined ? { tools: shape.tools } : {}),
          messages: msgs,
        });
        for (const cc of o.cacheControl || []) {
          applyCacheControlPath(verifiedRecord, cc.path, cc.value);
        }
        if (o.requestDigest) {
          digestVerified = sha256Canon(verifiedRecord) === o.requestDigest;
        }
      }
      const model = (o.params && o.params.model) || lastModel || 'claude';
      lastModel = model;

      const rec = {
        kind: 'call',
        id: o.id,
        querySource: o.querySource || 'claude',
        ts: o.timestamp || null,
        model,
        label: lastTriggerLabel,
        shapeHash: o.shapeHash,
        params: o.params || {},
        keep,
        tailCount: tailHashes.length,
        cacheControl: Array.isArray(o.cacheControl) ? o.cacheControl : [],
        requestDigest: o.requestDigest || null,
        digestVerified,
        missingBlobs: missingHashes.length,
        shape,
        messages: msgs,
        messageHashes: hashes,
        verifiedRecord,
        usage: null,
        response: null,
      };
      apiCalls.push(rec);
      pendingReqForUsage = rec;
    }
  }

  const realCalls = apiCalls.filter(c => c.kind === 'call');
  const hasApiRequests = realCalls.length > 0;
  const effWin = contextWindow || inferModelContextWindow(lastModel, 'claude');

  const result = {
    harness: 'claude',
    model: lastModel || 'Claude Code',
    concreteModel: null,
    contextWindow: effWin,
    costUsd: Math.round(totalCostUsd * 1e6) / 1e6,
    hasApiRequests,
    entries: hasApiRequests ? apiCalls : legacyCalls,
    legacySystem,
    compactions,
    manifest: attachmentTypes.size
      ? { attachments: [...attachmentTypes.entries()].map(([k, n]) => (n > 1 ? `${k} ×${n}` : k)) }
      : null,
  };
  cacheSet('claude:' + nativePath, sig, result);
  return result;
}

function buildClaudeCallView(parsed, entryIdx, format = 'native') {
  const callEntries = parsed.entries.filter(e => e.kind === 'call');
  const safeIdx = Math.max(0, Math.min(callEntries.length - 1, entryIdx));
  const call = callEntries[safeIdx];
  const prevCall = safeIdx > 0 ? callEntries[safeIdx - 1] : null;
  if (!call) return null;

  const isExact = Boolean(parsed.hasApiRequests && call.verifiedRecord);
  const rawParams = call.params || {};
  const betas = Array.isArray(rawParams.betas) ? rawParams.betas : [];

  let payload;
  let http;
  if (isExact) {
    if (format === 'verified-record') {
      payload = cloneJson(call.verifiedRecord);
    } else {
      // Exact Anthropic HTTP API (/v1/messages): move `betas` into `anthropic-beta` header
      const httpBody = {};
      if (rawParams.model) httpBody.model = rawParams.model;
      if (rawParams.max_tokens !== undefined) httpBody.max_tokens = rawParams.max_tokens;
      for (const [k, v] of Object.entries(rawParams)) {
        if (k === 'model' || k === 'max_tokens' || k === 'betas') continue;
        httpBody[k] = cloneJson(v);
      }
      if (call.verifiedRecord.system !== undefined) httpBody.system = cloneJson(call.verifiedRecord.system);
      if (call.verifiedRecord.tools !== undefined) httpBody.tools = cloneJson(call.verifiedRecord.tools);
      httpBody.messages = cloneJson(call.verifiedRecord.messages);
      httpBody.stream = true;
      payload = httpBody;
    }
    http = {
      method: 'POST',
      url: 'https://api.anthropic.com/v1/messages',
      apiFormat: 'anthropic-messages',
      headers: {
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
        ...(betas.length ? { 'anthropic-beta': betas.join(',') } : {}),
        'x-api-key': '$ANTHROPIC_API_KEY',
      },
    };
  } else {
    payload = {
      model: call.model || parsed.model,
      max_tokens: 16384,
      ...(parsed.legacySystem && parsed.legacySystem.length ? { system: cloneJson(parsed.legacySystem) } : {}),
      messages: cloneJson(call.messages || []),
      stream: true,
    };
    http = {
      method: 'POST',
      url: 'https://api.anthropic.com/v1/messages',
      apiFormat: 'anthropic-messages',
      headers: {
        'content-type': 'application/json',
        'anthropic-version': '2023-06-01',
        'x-api-key': '$ANTHROPIC_API_KEY',
      },
    };
  }

  // Build cache breakpoint lookup
  const bpMap = new Map();
  let lastCachedMsgIdx = -1;
  const breakpoints = [];
  for (const cc of call.cacheControl || []) {
    if (!Array.isArray(cc.path)) continue;
    bpMap.set(cc.path.join('.'), cc.value);
    if (cc.path[0] === 'messages' && typeof cc.path[1] === 'number') {
      if (cc.path[1] > lastCachedMsgIdx) lastCachedMsgIdx = cc.path[1];
    }
    breakpoints.push({
      sectionId: cc.path[0] === 'system' ? `sys:${cc.path[1]}` : cc.path[0] === 'messages' ? `msg:${cc.path[1]}` : cc.path.join(':'),
      label: cc.path.join('.'),
      ttl: (cc.value && cc.value.ttl) || (cc.value && cc.value.type) || 'ephemeral',
      path: cc.path,
    });
  }

  const sections = [];
  // 1. System prompt section
  const sysBlocks = Array.isArray(payload.system)
    ? payload.system
    : typeof payload.system === 'string'
      ? [{ type: 'text', text: payload.system }]
      : [];
  if (sysBlocks.length) {
    const sysChildren = sysBlocks.map((sb, i) => {
      const txt = typeof sb === 'string' ? sb : String(sb.text || '');
      const bp = (sb && sb.cache_control) || bpMap.get(`system.${i}`) || null;
      const clipped = clipInline(txt);
      const subParts = splitPromptSubsections(txt, `sys:${i}`, ['system', i]);
      return {
        id: `sys:${i}`,
        kind: 'system',
        role: 'system',
        label: `System block #${i + 1}`,
        sublabel: brief(txt, 80),
        wirePath: ['system', i],
        tokens: estTokens(txt),
        tokensExact: false,
        chars: txt.length,
        bytes: byteLen(JSON.stringify(sb)),
        cacheState: bp ? 'breakpoint' : 'cached',
        ...(bp ? { cacheBreakpoint: bp } : {}),
        addedInCall: Boolean(prevCall && prevCall.shapeHash && prevCall.shapeHash !== call.shapeHash),
        preview: brief(txt, 140),
        content: clipped.content,
        truncated: clipped.truncated,
        _fullText: txt,
        _wireSlice: sb,
        children: subParts,
      };
    });
    const sysText = sysBlocks.map(sb => (typeof sb === 'string' ? sb : String(sb.text || ''))).join('\n\n');
    const sysClip = clipInline(sysText);
    sections.push({
      id: 'group:system',
      kind: 'system',
      role: 'system',
      label: `System Prompt (${sysChildren.length} block${sysChildren.length > 1 ? 's' : ''})`,
      sublabel: brief(sysText, 80),
      wirePath: ['system'],
      tokens: sysChildren.reduce((s, c) => s + c.tokens, 0),
      tokensExact: false,
      chars: sysText.length,
      bytes: byteLen(JSON.stringify(payload.system)),
      cacheState: sysChildren.some(c => c.cacheBreakpoint) ? 'breakpoint' : 'cached',
      addedInCall: Boolean(prevCall && prevCall.shapeHash && prevCall.shapeHash !== call.shapeHash),
      preview: brief(sysText, 160),
      content: sysClip.content,
      truncated: sysClip.truncated,
      _fullText: sysText,
      _wireSlice: payload.system,
      _groupOnly: true,
      children: sysChildren,
    });
  }

  // 2. Tools section
  const tools = Array.isArray(payload.tools) ? payload.tools : [];
  if (tools.length) {
    const toolChildren = tools.map((t, i) => {
      const json = JSON.stringify(t, null, 2);
      const clipped = clipInline(json);
      return {
        id: `tool:${i}:${t.name || i}`,
        kind: 'tool_def',
        role: 'tools',
        label: t.name || `tool_${i}`,
        sublabel: brief(t.description || '', 80),
        wirePath: ['tools', i],
        tokens: estTokens(json),
        tokensExact: false,
        chars: json.length,
        bytes: byteLen(JSON.stringify(t)),
        cacheState: 'cached',
        addedInCall: false,
        preview: brief(t.description || json, 140),
        content: clipped.content,
        truncated: clipped.truncated,
        _fullText: json,
        _wireSlice: t,
        children: [],
      };
    });
    const allToolsJson = JSON.stringify(tools, null, 2);
    const clipT = clipInline(allToolsJson);
    sections.push({
      id: 'group:tools',
      kind: 'tool_def',
      role: 'tools',
      label: `Tool Declarations (${tools.length})`,
      sublabel: tools.map(t => t.name).filter(Boolean).slice(0, 8).join(', '),
      wirePath: ['tools'],
      tokens: toolChildren.reduce((s, c) => s + c.tokens, 0),
      tokensExact: false,
      chars: allToolsJson.length,
      bytes: byteLen(JSON.stringify(tools)),
      cacheState: 'cached',
      addedInCall: false,
      preview: tools.map(t => t.name).join(', '),
      content: clipT.content,
      truncated: clipT.truncated,
      _fullText: allToolsJson,
      _wireSlice: tools,
      _groupOnly: true,
      children: toolChildren,
    });
  }

  // 3. Messages section
  const prevHashes = new Set((prevCall && prevCall.messageHashes) || []);
  const msgs = Array.isArray(payload.messages) ? payload.messages : [];
  const msgSections = msgs.map((m, idx) => {
    const mHash = call.messageHashes && call.messageHashes[idx];
    const addedInCall = prevCall
      ? (mHash ? !prevHashes.has(mHash) : idx >= (prevCall.messages || []).length)
      : true;
    const cState = lastCachedMsgIdx >= 0
      ? (idx < lastCachedMsgIdx ? 'cached' : idx === lastCachedMsgIdx ? 'breakpoint' : 'uncached')
      : 'unknown';
    return makeMessageSectionFromGeneric({
      msg: m,
      msgIdx: idx,
      wirePathBase: ['messages', idx],
      addedInCall,
      cacheState: cState,
      cacheBpMap: bpMap,
      ts: call.ts,
    });
  });

  const msgGroup = makeTurnGroupedMessages(msgSections, 'messages', msgs, 'Messages');
  if (msgGroup) sections.push(msgGroup);

  const u = call.usage || null;
  const ctxTokens = u ? Number(u.contextTokens || 0) : sections.reduce((s, x) => s + x.tokens, 0);
  calibrateEstimatedTokens(sections, ctxTokens);

  const bd = buildBreakdown(u);
  const diffFromPrev = prevCall ? {
    prevIdx: safeIdx - 1,
    deltaTokens: u && prevCall.usage ? (u.contextTokens - prevCall.usage.contextTokens) : null,
    addedCount: msgSections.filter(m => m.addedInCall).length,
    removedCount: Math.max(0, ((prevCall.messages || []).length) - (call.keep || 0)),
    changedSystem: Boolean(prevCall.shapeHash && call.shapeHash && prevCall.shapeHash !== call.shapeHash),
    changedTools: Boolean(prevCall.shapeHash && call.shapeHash && prevCall.shapeHash !== call.shapeHash),
    compacted: Boolean(call.keep === 0 && (prevCall.messages || []).length > 0),
    cacheStatus: bd.cacheHitPct >= 75 ? 'hit' : bd.cacheRead > 0 ? 'partial' : 'cold',
    addedItems: msgSections.filter(m => m.addedInCall).map(m => ({ id: m.id, kind: m.kind, label: m.label, tokens: m.tokens })),
  } : null;

  const fidelity = isExact
    ? {
        level: 'verified_wire',
        badge: call.digestVerified ? '✓ SHA-256 verified wire' : '✓ Wire reconstructed',
        title: call.digestVerified
          ? 'Cryptographically verified against Claude Code requestDigest'
          : 'Reconstructed from Claude Code native api-request records',
        explanation: call.digestVerified
          ? `Exact Anthropic Messages API payload verified bit-for-bit (SHA-256 ${call.requestDigest.slice(0, 12)}…) including system blocks, all ${tools.length} tool schemas, cache_control breakpoints, thinking config, and betas header.`
          : 'Reconstructed from Claude Code api-request-shape, api-request-blob, and transcript records.',
        requestDigest: call.requestDigest,
        digestVerified: call.digestVerified,
        omissions: call.missingBlobs > 0 ? [`${call.missingBlobs} message blob(s) could not be resolved from JSONL`] : [],
      }
    : {
        level: 'reconstructed',
        badge: '◐ Reconstructed from JSONL',
        title: 'Reconstructed from older Claude Code transcript (no api-request records)',
        explanation: 'This Claude Code log predates api-request wire logging; messages are reconstructed from user/assistant JSONL entries.',
        requestDigest: null,
        digestVerified: false,
        omissions: ['Tool schemas, cache_control breakpoints, and beta flags are not logged in this file.'],
      };

  return {
    callIdx: safeIdx,
    seq: safeIdx + 1,
    id: call.id || `claude-${safeIdx}`,
    querySource: call.querySource || 'claude',
    model: call.model || parsed.model,
    ts: call.ts,
    contextTokens: ctxTokens,
    contextWindow: parsed.contextWindow,
    pctUsed: parsed.contextWindow > 0 && ctxTokens > 0 ? Math.min(100, Math.round((ctxTokens / parsed.contextWindow) * 100)) : null,
    breakdown: bd,
    wireFidelity: fidelity.level,
    fidelity,
    requestDigest: call.requestDigest || null,
    digestVerified: Boolean(call.digestVerified),
    cacheBoundary: {
      cachedTokens: bd.cacheRead,
      cacheWriteTokens: bd.cacheWrite,
      uncachedTokens: bd.inputNew,
      breakpoints,
    },
    diffFromPrev,
    sections,
    categoryTotals: computeCategoryTotals(sections),
    http,
    payload,
    response: call.response || null,
    availableFormats: isExact
      ? [
          { id: 'native', label: 'Anthropic HTTP API (/v1/messages)', description: 'Ready to send directly to https://api.anthropic.com/v1/messages (betas in header, stream: true)' },
          { id: 'verified-record', label: 'SHA-256 Verified Record', description: 'Exact object hashed by Claude Code requestDigest (includes params.betas inline)' },
        ]
      : [{ id: 'native', label: 'Anthropic HTTP API (/v1/messages)', description: 'Reconstructed Messages API request' }],
  };
}

// ============================================================================
// 2. ANTIGRAVITY — Verbatim Post-Proxy Wire Capture + gen_metadata Fallback!
// ============================================================================
function parseXmlTopSections(text) {
  const raw = String(text || '');
  if (!raw.trim()) return [];
  const out = [];
  const re = /<([a-z][a-z0-9_-]{1,40})(?:\s[^>]*)?>[\s\S]*?<\/\1>/gi;
  let cursor = 0;
  let m;
  while ((m = re.exec(raw)) !== null) {
    const pre = raw.slice(cursor, m.index).trim();
    if (pre) out.push({ name: 'text', label: 'System text', text: pre });
    const tag = String(m[1] || 'section');
    out.push({ name: tag, label: `<${tag}>`, text: m[0] });
    cursor = m.index + m[0].length;
  }
  const tail = raw.slice(cursor).trim();
  if (tail) out.push({ name: 'text', label: 'System text', text: tail });
  return out;
}

function loadAgyWireTraceFile(wireTracePath, { defaultModel = '', contextWindow = 0 } = {}) {
  if (!wireTracePath || !fs.existsSync(wireTracePath)) return [];
  const shapes = new Map();
  const blobs = new Map();
  const calls = [];
  const responses = new Map();
  try {
    const raw = fs.readFileSync(wireTracePath, 'utf8');
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      if (!rec || typeof rec !== 'object') continue;
      if (rec.type === 'wire-shape' && rec.hash) shapes.set(rec.hash, rec);
      else if (rec.type === 'wire-blob' && rec.hash) blobs.set(rec.hash, rec.item);
      else if (rec.type === 'wire-call') calls.push(rec);
      else if (rec.type === 'wire-response' && rec.seq != null) responses.set(rec.seq, rec);
    }
  } catch {
    return [];
  }

  let prevCtx = 0;
  return calls.map(wc => {
    const shape = shapes.get(wc.shapeHash) || {};
    const systemKey = shape.systemKey || 'systemInstruction';
    const contents = (wc.contentHashes || []).map(h =>
      blobs.has(h) ? cloneJson(blobs.get(h)) : { role: 'user', parts: [{ text: `[unresolved wire blob ${String(h).slice(0, 12)}]` }] }
    );
    const reqMap = { ...(wc.reqExtra ? cloneJson(wc.reqExtra) : {}) };
    if (shape.system !== undefined) reqMap[systemKey] = cloneJson(shape.system);
    if (shape.tools !== undefined) reqMap.tools = cloneJson(shape.tools);
    reqMap.contents = contents;

    const reqPayload = {};
    for (const k of Array.isArray(wc.reqKeyOrder) ? wc.reqKeyOrder : Object.keys(reqMap)) {
      if (Object.prototype.hasOwnProperty.call(reqMap, k)) reqPayload[k] = reqMap[k];
    }
    for (const k of Object.keys(reqMap)) {
      if (!Object.prototype.hasOwnProperty.call(reqPayload, k)) reqPayload[k] = reqMap[k];
    }

    let payload;
    if (wc.hasRequestEnvelope) {
      const topMap = { ...(wc.topExtra ? cloneJson(wc.topExtra) : {}), request: reqPayload };
      payload = {};
      for (const k of Array.isArray(wc.topKeyOrder) ? wc.topKeyOrder : Object.keys(topMap)) {
        if (Object.prototype.hasOwnProperty.call(topMap, k)) payload[k] = topMap[k];
      }
      for (const k of Object.keys(topMap)) {
        if (!Object.prototype.hasOwnProperty.call(payload, k)) payload[k] = topMap[k];
      }
    } else {
      payload = reqPayload;
    }

    const digestVerified = Boolean(wc.requestDigest && sha256Canon(payload) === wc.requestDigest);
    const wr = responses.get(wc.seq) || null;
    const effModel = wc.model || (wr && wr.modelVersion) || defaultModel || 'Antigravity';
    const effWin = contextWindow || inferModelContextWindow(effModel, 'agy');
    let usage = null;
    if (wr && wr.usageMetadata && typeof wr.usageMetadata === 'object') {
      const um = wr.usageMetadata;
      const promptTok = Number(um.promptTokenCount || 0);
      const cachedTok = Number(um.cachedContentTokenCount || 0);
      const outTok = Number(um.candidatesTokenCount || 0);
      const thinkTok = Number(um.thoughtsTokenCount || 0);
      if (promptTok > 0 || outTok > 0) {
        usage = normalizeUsage({
          contextTokens: promptTok,
          contextWindow: effWin,
          inputNew: Math.max(0, promptTok - cachedTok),
          cacheRead: cachedTok,
          cacheWrite: 0,
          output: outTok,
          thinking: thinkTok,
        }, { agentId: 'agy', modelId: effModel, contextWindow: effWin, prevContextTokens: prevCtx || null, source: 'agy-wire' });
        if (usage && usage.contextTokens > 0) prevCtx = usage.contextTokens;
      }
    }

    return {
      seq: wc.seq,
      at: wc.at || null,
      method: wc.method || 'POST',
      url: wc.url || 'https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse',
      headers: wc.headers || {},
      model: effModel,
      requestId: wc.requestId || '',
      stepIdx: Number.isInteger(wc.stepIdx) ? wc.stepIdx : null,
      hasRequestEnvelope: Boolean(wc.hasRequestEnvelope),
      systemKey,
      shapeHash: wc.shapeHash || null,
      contentHashes: Array.isArray(wc.contentHashes) ? wc.contentHashes : [],
      requestDigest: wc.requestDigest || null,
      digestVerified,
      bodyBytes: Number(wc.bodyBytes || 0),
      payload,
      reqPayload,
      usage,
      response: wr
        ? {
            status: wr.status != null ? wr.status : null,
            headers: wr.headers ? redactHeaders(wr.headers) : null,
            modelVersion: wr.modelVersion || null,
            stopReason: wr.finishReason || null,
            usage: usage ? {
              input_tokens: usage.inputNew,
              cache_read_tokens: usage.cacheRead,
              output_tokens: usage.output,
              thinking_tokens: usage.thinking || 0,
            } : null,
          }
        : null,
    };
  });
}

function loadAgySessionTrace(nativePath, { modelId = '', nativeSessionId = '', env = process.env } = {}) {
  const hasDb = Boolean(nativePath && fs.existsSync(nativePath));
  const sessionId = String(nativeSessionId || (nativePath ? path.basename(nativePath, '.db') : '')).trim();
  const cacheRoot = (env && env.XDG_CACHE_HOME) || path.join(homeDir(env), '.cache');
  const wireTracePath = sessionId ? agyWireFilter.wireTracePathFor(cacheRoot, sessionId) : null;
  const hasWire = Boolean(wireTracePath && fs.existsSync(wireTracePath));
  if (!hasDb && !hasWire) return null;

  const walPath = hasDb ? (nativePath + '-wal') : null;
  const cacheKey = 'agy:' + (nativePath || wireTracePath);
  const sig = fileSig(hasDb ? nativePath : wireTracePath, [walPath, hasDb ? wireTracePath : null].filter(Boolean));
  const cached = cacheGet(cacheKey, sig);
  if (cached) return cached;

  const parsed = hasDb ? agyTranscript.parseAgyConversation(nativePath, { includeAllSystem: true }) : { messages: [], meta: {} };
  const fullGm = hasDb ? agyTranscript.readFullGenMetadata(nativePath) : null;
  const agyMeta = (parsed.meta && parsed.meta.agy) || {};
  const model = (fullGm && fullGm.model) || agyMeta.model || modelId || 'Antigravity';
  const concreteModel = (fullGm && fullGm.concreteModel) || agyMeta.concreteModel || null;
  const contextWindow = (fullGm && fullGm.contextWindow) || agyMeta.contextWindow || inferModelContextWindow(concreteModel || model, 'agy');
  const maxOutput = (fullGm && fullGm.maxOutput) || agyMeta.maxOutput || null;

  const entries = [];
  const compactions = [];
  let lastCtx = 0;
  let lastTriggerLabel = 'Start';
  const seenCallSteps = new Set();

  for (const m of parsed.messages || []) {
    if (!m) continue;
    if (m.role === 'user') {
      lastTriggerLabel = 'User: ' + (brief(m.text || '', 60) || '(image)');
    } else if (m.role === 'tool') {
      lastTriggerLabel = `${m.name || 'tool'}: ${brief(m.summary || m.text || m.path || '', 55)}`;
    } else if (m.role === 'event') {
      lastTriggerLabel = m.label || m.customType || 'System notice';
    } else if (m.role === 'compaction') {
      const cp = {
        idx: compactions.length + 1,
        stepIdx: m.stepIdx,
        source: m.source || 'agy-checkpoint',
        beforeTokens: m.beforeTokens || lastCtx || 0,
        afterTokens: m.afterTokens || 0,
        ts: m.ts || null,
        summary: String(m.text || ''),
        preservedUserIntents: (m.preservedUserIntents || []).slice(0, 20),
        preservedUserCount: m.preservedUserCount || (m.preservedUserIntents || []).length,
        tasksCount: m.tasksCount || 0,
        fileDiffsCount: m.fileDiffsCount || 0,
      };
      compactions.push(cp);
      entries.push({ kind: 'compaction', stepIdx: m.stepIdx, ts: m.ts || null, label: 'Antigravity compacted', compaction: cp });
      lastTriggerLabel = 'Post-compaction';
    } else if ((m.role === 'assistant' || m.role === 'thinking' || m.role === 'usage') && m.usage) {
      const sIdx = m.usage.stepIdx;
      if (sIdx != null && seenCallSteps.has(sIdx)) continue;
      if (sIdx != null) seenCallSteps.add(sIdx);
      const u = normalizeUsage(m.usage, { agentId: 'agy', modelId: concreteModel || model, contextWindow, prevContextTokens: lastCtx || null });
      if (u && u.contextTokens > 0) {
        entries.push({
          kind: 'call',
          id: `agy-s${sIdx != null ? sIdx : entries.length}`,
          stepIdx: sIdx,
          model: concreteModel || model,
          ts: m.ts || null,
          label: lastTriggerLabel,
          usage: u,
        });
        lastCtx = u.contextTokens;
      }
    }
  }

  // Load verbatim post-proxy wire captures written by agy-wire-filter.js
  const wireCalls = hasWire ? loadAgyWireTraceFile(wireTracePath, { defaultModel: concreteModel || model, contextWindow }) : [];
  if (wireCalls.length) {
    const dbCallEntries = entries.filter(e => e.kind === 'call');
    const matchedDb = new Set();
    const unmatchedWire = [];

    // 1. Exact stepIdx pairing when agy's requestId includes the step index
    for (const wc of wireCalls) {
      let hit = null;
      if (wc.stepIdx != null) {
        hit = dbCallEntries.find(e => !matchedDb.has(e) && e.stepIdx === wc.stepIdx)
          || dbCallEntries.find(e => !matchedDb.has(e) && e.stepIdx != null && Math.abs(e.stepIdx - wc.stepIdx) <= 1);
      }
      if (hit) {
        matchedDb.add(hit);
        hit.wireCall = wc;
        hit.digestVerified = wc.digestVerified;
        hit.requestDigest = wc.requestDigest;
        if (!hit.usage && wc.usage) hit.usage = wc.usage;
        if (wc.model) hit.model = wc.model;
      } else {
        unmatchedWire.push(wc);
      }
    }

    // 2. Tail-pair remaining wire calls with unmatched DB calls, or append as standalone wire calls
    const remainingDb = dbCallEntries.filter(e => !matchedDb.has(e));
    if (unmatchedWire.length && remainingDb.length) {
      const pairCount = Math.min(unmatchedWire.length, remainingDb.length);
      const dbStart = remainingDb.length - pairCount;
      for (let i = 0; i < pairCount; i++) {
        const hit = remainingDb[dbStart + i];
        const wc = unmatchedWire[i];
        hit.wireCall = wc;
        hit.digestVerified = wc.digestVerified;
        hit.requestDigest = wc.requestDigest;
        if (!hit.usage && wc.usage) hit.usage = wc.usage;
        if (wc.model) hit.model = wc.model;
      }
      for (let i = pairCount; i < unmatchedWire.length; i++) {
        const wc = unmatchedWire[i];
        entries.push({
          kind: 'call',
          id: `agy-wire-${wc.seq}`,
          stepIdx: wc.stepIdx,
          model: wc.model || concreteModel || model,
          ts: wc.at,
          label: `Wire call #${wc.seq}`,
          usage: wc.usage,
          wireCall: wc,
          digestVerified: wc.digestVerified,
          requestDigest: wc.requestDigest,
        });
      }
    } else {
      for (const wc of unmatchedWire) {
        entries.push({
          kind: 'call',
          id: `agy-wire-${wc.seq}`,
          stepIdx: wc.stepIdx,
          model: wc.model || concreteModel || model,
          ts: wc.at,
          label: `Wire call #${wc.seq}`,
          usage: wc.usage,
          wireCall: wc,
          digestVerified: wc.digestVerified,
          requestDigest: wc.requestDigest,
        });
      }
    }
  }

  // If DB has gen_metadata with full prompt but steps had no usage rows yet, add synthetic call
  if (!entries.some(e => e.kind === 'call') && fullGm && fullGm.hasFullPrompt) {
    entries.push({
      kind: 'call',
      id: `agy-gm-${fullGm.genMetadataIdx || 0}`,
      stepIdx: null,
      model: concreteModel || model,
      ts: parsed.meta && parsed.meta.lastTs,
      label: 'Latest model call',
      usage: fullGm.usage ? normalizeUsage(fullGm.usage, { agentId: 'agy', modelId: concreteModel || model, contextWindow }) : null,
    });
  }

  const lastWireCall = [...entries].reverse().find(e => e.kind === 'call' && e.wireCall)?.wireCall || null;
  const effModel = (lastWireCall && lastWireCall.model) || model;
  const effConcrete = (lastWireCall && lastWireCall.model) || concreteModel;
  const effWin = contextWindow || inferModelContextWindow(effConcrete || effModel, 'agy');
  const wireToolNames = lastWireCall && lastWireCall.reqPayload && Array.isArray(lastWireCall.reqPayload.tools)
    ? lastWireCall.reqPayload.tools.flatMap(t => (t && Array.isArray(t.functionDeclarations) ? t.functionDeclarations.map(f => f && f.name).filter(Boolean) : []))
    : null;

  const result = {
    harness: 'agy',
    model: effModel,
    concreteModel: effConcrete,
    contextWindow: effWin,
    maxOutput,
    costUsd: 0,
    parsed,
    fullGm,
    entries,
    compactions,
    hasWireTrace: wireCalls.length > 0,
    manifest: (() => {
      const base = agyMeta.manifest || (fullGm && fullGm.manifest) || null;
      const toolList = (wireToolNames && wireToolNames.length)
        ? wireToolNames
        : (fullGm && fullGm.tools && fullGm.tools.length ? fullGm.tools.map(t => t.name) : null);
      if (!base && !toolList) return null;
      return {
        ...(base || {}),
        ...(toolList ? { tools: toolList } : {}),
      };
    })(),
  };
  cacheSet(cacheKey, sig, result);
  return result;
}

function buildAgyGeminiRestPayload(fullGm, wireMsgs, { model, maxOutput, ctxDir = null }) {
  const toolNameByCallId = new Map();
  for (const m of wireMsgs) {
    for (const tc of m.toolCalls || []) {
      if (tc.id && tc.name) toolNameByCallId.set(tc.id, tc.name);
    }
  }

  const contents = [];
  const wireMsgToContentIdx = new Map();
  const hydratedByMsgIdx = new Map();
  const hydrationPlan = ctxDir
    ? agyWireFilter.planAgyHydration(
        wireMsgs.map(m => ({
          isUser: m.roleCode === 1,
          parts: m.roleCode === 1 ? [{ text: m.text || '' }] : null,
        })),
        id => agyWireFilter.loadHydrationPayload(ctxDir, id),
      )
    : { byEntry: new Map(), hydratedIds: [], missingIds: [] };
  const hydratedIds = hydrationPlan.hydratedIds;
  const missingHydrationIds = hydrationPlan.missingIds;

  for (let i = 0; i < wireMsgs.length; i++) {
    const m = wireMsgs[i];
    if (m.roleCode === 1) {
      const rawText = m.text || '';
      const plan = hydrationPlan.byEntry.get(i);

      if (plan) {
        const prefixStartIdx = contents.length;
        for (const pre of plan.prefixItems) contents.push(pre);
        const prefixEndIdx = contents.length;
        const userParts = [];
        for (const cp of plan.contextPartItems) userParts.push({ text: cp.text });
        for (const img of plan.inlineImageItems) {
          userParts.push({
            inlineData: {
              mimeType: img.mimeType || 'image/png',
              data: String(img.data),
            },
          });
        }
        const cleanedText = agyWireFilter.stripContextSentinelsFromText(rawText, plan.loadedIdSet);
        const cleanedPartIdx = userParts.length;
        userParts.push({ text: cleanedText });

        const userContentIdx = contents.length;
        contents.push({ role: 'user', parts: userParts });
        wireMsgToContentIdx.set(i, { contentIdx: userContentIdx, partIdx: null });
        hydratedByMsgIdx.set(i, {
          ctxIds: [...plan.loadedIdSet],
          prefixStartIdx,
          prefixEndIdx,
          prefixItems: plan.prefixItems,
          contextPartItems: plan.contextPartItems,
          inlineImageItems: plan.inlineImageItems,
          userContentIdx,
          cleanedPartIdx,
          cleanedText,
        });
      } else {
        wireMsgToContentIdx.set(i, { contentIdx: contents.length, partIdx: 0 });
        contents.push({ role: 'user', parts: [{ text: rawText }] });
      }
    } else if (m.roleCode === 2) {
      const parts = [];
      if (m.thinking) {
        parts.push({
          thought: true,
          text: m.thinking,
          ...(m.thoughtSignature ? { thoughtSignature: m.thoughtSignature } : {}),
        });
      }
      if (m.text) parts.push({ text: m.text });
      for (const tc of m.toolCalls || []) {
        parts.push({
          functionCall: {
            ...(tc.id ? { id: tc.id } : {}),
            name: tc.name,
            args: tc.args && typeof tc.args === 'object' ? tc.args : {},
          },
          ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
        });
      }
      if (!parts.length) parts.push({ text: '' });
      wireMsgToContentIdx.set(i, { contentIdx: contents.length, partIdx: null });
      contents.push({ role: 'model', parts });
    } else if (m.roleCode === 4) {
      const frPart = {
        functionResponse: {
          ...(m.toolCallId ? { id: m.toolCallId } : {}),
          name: toolNameByCallId.get(m.toolCallId) || 'tool',
          response: { output: m.text || '' },
        },
      };
      // Gemini REST groups consecutive tool_responses into a single role:"user" turn
      const prev = contents[contents.length - 1];
      if (prev && prev.role === 'user' && Array.isArray(prev.parts) && prev.parts.every(p => p.functionResponse)) {
        wireMsgToContentIdx.set(i, { contentIdx: contents.length - 1, partIdx: prev.parts.length });
        prev.parts.push(frPart);
      } else {
        wireMsgToContentIdx.set(i, { contentIdx: contents.length, partIdx: 0 });
        contents.push({ role: 'user', parts: [frPart] });
      }
    }
  }

  const tools = (fullGm && fullGm.tools && fullGm.tools.length)
    ? [{
        functionDeclarations: fullGm.tools.map(t => ({
          name: t.name,
          description: t.description || '',
          parametersJsonSchema: t.parameters || {},
        })),
      }]
    : [];

  const body = {
    ...(fullGm && fullGm.systemPrompt ? { systemInstruction: { parts: [{ text: fullGm.systemPrompt }] } } : {}),
    ...(tools.length ? { tools } : {}),
    contents,
    generationConfig: {
      ...(maxOutput ? { maxOutputTokens: maxOutput } : {}),
      thinkingConfig: { includeThoughts: true },
    },
  };
  return { body, wireMsgToContentIdx, hydratedByMsgIdx, hydratedIds, missingHydrationIds };
}

function buildAgyNativePromptPayload(fullGm, wireMsgs, { model, concreteModel, maxOutput, contextWindow }) {
  return {
    model: concreteModel || model,
    base_model: model,
    context_window: contextWindow || null,
    max_output_tokens: maxOutput || null,
    system_prompt: (fullGm && fullGm.systemPrompt) || '',
    prompt_sections: ((fullGm && fullGm.systemSections) || []).map(s => ({
      name: s.name,
      ...(s.tokens != null ? { exact_tokens: s.tokens } : {}),
      text: s.text,
    })),
    tools: ((fullGm && fullGm.tools) || []).map(t => ({
      name: t.name,
      description: t.description || '',
      ...(t.tokens != null ? { exact_tokens: t.tokens } : {}),
      parameters: t.parameters || {},
    })),
    messages: wireMsgs.map(m => ({
      idx: m.idx,
      role: m.role,
      ...(m.stepIdx != null ? { step_idx: m.stepIdx } : {}),
      ...(m.tokens > 0 ? { exact_tokens: m.tokens } : {}),
      ...(m.botId ? { bot_id: m.botId } : {}),
      ...(m.thinking ? { thinking: m.thinking } : {}),
      ...(m.thoughtSignature ? { thought_signature: m.thoughtSignature } : {}),
      ...(m.text ? { text: m.text } : {}),
      ...(m.toolCalls && m.toolCalls.length ? {
        tool_calls: m.toolCalls.map(tc => ({
          id: tc.id,
          name: tc.name,
          args: tc.args,
          ...(tc.thoughtSignature ? { thought_signature: tc.thoughtSignature } : {}),
        })),
      } : {}),
      ...(m.toolCallId ? { tool_call_id: m.toolCallId } : {}),
    })),
    ...(fullGm && fullGm.tokenTree && fullGm.tokenTree.totalTokens ? { token_budget: fullGm.tokenTree } : {}),
  };
}

function buildAgyVerbatimWireCallView(parsed, call, prevCall, safeIdx, format) {
  const wc = call.wireCall;
  const fullGm = parsed.fullGm;
  const hasSnapshot = Boolean(fullGm && fullGm.hasFullPrompt);
  const useEnvelope = format !== 'gemini-rest';
  const payload = useEnvelope ? wc.payload : wc.reqPayload;
  const reqBody = wc.reqPayload || {};
  const reqPrefix = useEnvelope && wc.hasRequestEnvelope ? ['request'] : [];
  const siKey = wc.systemKey || 'systemInstruction';

  const http = {
    method: wc.method || 'POST',
    url: wc.url || 'https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse',
    apiFormat: useEnvelope ? 'google-cloudcode-v1internal' : 'google-generative-ai',
    headers: redactHeaders(wc.headers || {}),
  };

  const sections = [];

  // 1. Exact post-proxy System Prompt (parsed directly from verbatim wire bytes!)
  const si = reqBody[siKey];
  const siParts = si && Array.isArray(si.parts) ? si.parts : [];
  if (siParts.length) {
    const sysChildren = [];
    const sysTextPieces = [];
    for (let pi = 0; pi < siParts.length; pi++) {
      const part = siParts[pi];
      const txt = part && typeof part.text === 'string' ? part.text : '';
      if (!txt) continue;
      sysTextPieces.push(txt);
      const xmlSecs = parseXmlTopSections(txt);
      const partPath = [...reqPrefix, siKey, 'parts', pi];
      if (xmlSecs.length) {
        for (let xi = 0; xi < xmlSecs.length; xi++) {
          const xs = xmlSecs[xi];
          const clipX = clipInline(xs.text);
          sysChildren.push({
            id: `sys:p${pi}:${xi}:${xs.name}`,
            kind: xs.name === 'user_rules' || xs.name === 'chattering' ? 'context' : 'system',
            role: 'system',
            label: xs.label,
            sublabel: brief(xs.text, 80),
            wirePath: partPath,
            tokens: estTokens(xs.text),
            tokensExact: false,
            chars: xs.text.length,
            bytes: byteLen(xs.text),
            cacheState: 'cached',
            addedInCall: false,
            preview: brief(xs.text, 140),
            content: clipX.content,
            truncated: clipX.truncated,
            _fullText: xs.text,
            _wireSlice: { section: xs.name, text: xs.text },
            children: [],
          });
        }
      } else {
        const clipP = clipInline(txt);
        sysChildren.push({
          id: `sys:p${pi}`,
          kind: 'system',
          role: 'system',
          label: `System part #${pi + 1}`,
          sublabel: brief(txt, 80),
          wirePath: partPath,
          tokens: estTokens(txt),
          tokensExact: false,
          chars: txt.length,
          bytes: byteLen(txt),
          cacheState: 'cached',
          addedInCall: false,
          preview: brief(txt, 140),
          content: clipP.content,
          truncated: clipP.truncated,
          _fullText: txt,
          _wireSlice: part,
          children: [],
        });
      }
    }
    const sysFullText = sysTextPieces.join('\n\n');
    const clipSys = clipInline(sysFullText);
    sections.push({
      id: 'group:system',
      kind: 'system',
      role: 'system',
      label: `System Prompt (${sysChildren.length} section${sysChildren.length === 1 ? '' : 's'})`,
      sublabel: sysChildren.map(c => c.label).slice(0, 6).join(' · '),
      wirePath: [...reqPrefix, siKey],
      tokens: sysChildren.reduce((s, c) => s + c.tokens, 0),
      tokensExact: false,
      chars: sysFullText.length,
      bytes: byteLen(sysFullText),
      cacheState: 'cached',
      addedInCall: false,
      preview: brief(sysFullText, 160),
      content: clipSys.content,
      truncated: clipSys.truncated,
      _fullText: sysFullText,
      _wireSlice: si,
      _groupOnly: true,
      children: sysChildren,
    });
  }

  // 2. Exact post-proxy Tool Declarations (only tools actually transmitted to Google!)
  const rawTools = Array.isArray(reqBody.tools) ? reqBody.tools : [];
  const toolChildren = [];
  for (let ti = 0; ti < rawTools.length; ti++) {
    const t = rawTools[ti];
    const decls = t && Array.isArray(t.functionDeclarations) ? t.functionDeclarations : [];
    for (let di = 0; di < decls.length; di++) {
      const fd = decls[di];
      if (!fd || typeof fd !== 'object') continue;
      const json = JSON.stringify(fd, null, 2);
      const clipT = clipInline(json);
      toolChildren.push({
        id: `tool:${ti}:${di}:${fd.name || 'tool'}`,
        kind: 'tool_def',
        role: 'tools',
        label: String(fd.name || 'tool'),
        sublabel: brief(fd.description || '', 80),
        wirePath: [...reqPrefix, 'tools', ti, 'functionDeclarations', di],
        tokens: estTokens(json),
        tokensExact: false,
        chars: json.length,
        bytes: byteLen(json),
        cacheState: 'cached',
        addedInCall: false,
        preview: brief(fd.description || json, 140),
        content: clipT.content,
        truncated: clipT.truncated,
        _fullText: json,
        _wireSlice: fd,
        children: [],
      });
    }
  }
  if (toolChildren.length) {
    const allToolsJson = JSON.stringify(rawTools, null, 2);
    const clipAllT = clipInline(allToolsJson);
    sections.push({
      id: 'group:tools',
      kind: 'tool_def',
      role: 'tools',
      label: `Tool Declarations (${toolChildren.length})`,
      sublabel: toolChildren.map(t => t.label).slice(0, 8).join(', '),
      wirePath: [...reqPrefix, 'tools'],
      tokens: toolChildren.reduce((s, c) => s + c.tokens, 0),
      tokensExact: false,
      chars: allToolsJson.length,
      bytes: byteLen(allToolsJson),
      cacheState: 'cached',
      addedInCall: false,
      preview: toolChildren.map(t => t.label).join(', '),
      content: clipAllT.content,
      truncated: clipAllT.truncated,
      _fullText: allToolsJson,
      _wireSlice: rawTools,
      _groupOnly: true,
      children: toolChildren,
    });
  }

  // 3. Exact post-proxy Chat Messages (`contents[]`)
  const contents = Array.isArray(reqBody.contents) ? reqBody.contents : [];
  const prevHashes = prevCall && prevCall.wireCall && Array.isArray(prevCall.wireCall.contentHashes)
    ? prevCall.wireCall.contentHashes
    : [];
  const msgSections = [];

  for (let i = 0; i < contents.length; i++) {
    const c = contents[i];
    if (!c || typeof c !== 'object') continue;
    const role = String(c.role || 'user');
    const parts = Array.isArray(c.parts) ? c.parts : [];
    const curHash = wc.contentHashes && wc.contentHashes[i];
    const inPrevPrefix = Boolean(prevCall && prevCall.wireCall && i < prevHashes.length && curHash && prevHashes[i] === curHash);
    const addedInCall = prevCall && prevCall.wireCall ? !inPrevPrefix : true;
    const wPath = [...reqPrefix, 'contents', i];

    const children = [];
    const textBits = [];
    let toolCalls = 0;
    let toolResps = 0;
    let thoughts = 0;
    let images = 0;

    for (let pi = 0; pi < parts.length; pi++) {
      const p = parts[pi];
      if (!p || typeof p !== 'object') continue;
      const pPath = [...wPath, 'parts', pi];
      if (p.thought === true && typeof p.text === 'string') {
        thoughts++;
        const tc = clipInline(p.text);
        textBits.push(`[thinking]\n${p.text}`);
        children.push({
          id: `msg:${i}:p${pi}:think`,
          kind: 'thinking',
          role,
          label: 'Thinking',
          sublabel: `${p.text.length.toLocaleString()} chars${p.thoughtSignature ? ' · signed' : ''}`,
          wirePath: pPath,
          tokens: estTokens(p.text),
          tokensExact: false,
          chars: p.text.length,
          bytes: byteLen(p.text),
          cacheState: addedInCall ? 'uncached' : 'cached',
          addedInCall,
          preview: brief(p.text, 140),
          content: tc.content,
          truncated: tc.truncated,
          _fullText: p.text,
          _wireSlice: p,
          children: [],
        });
      } else if (p.functionCall) {
        toolCalls++;
        const fc = p.functionCall;
        const argStr = JSON.stringify(fc.args || {}, null, 2);
        const clipA = clipInline(argStr);
        textBits.push(`[tool_call ${fc.name || 'tool'}]\n${argStr}`);
        children.push({
          id: `msg:${i}:p${pi}:fc`,
          kind: 'tool_call',
          role,
          label: `Call: ${fc.name || 'tool'}`,
          sublabel: brief(argStr, 80),
          wirePath: pPath,
          tokens: estTokens(argStr),
          tokensExact: false,
          chars: argStr.length,
          bytes: byteLen(argStr),
          cacheState: addedInCall ? 'uncached' : 'cached',
          addedInCall,
          preview: brief(argStr, 140),
          content: clipA.content,
          truncated: clipA.truncated,
          _fullText: argStr,
          _wireSlice: p,
          children: [],
        });
      } else if (p.functionResponse) {
        toolResps++;
        const fr = p.functionResponse;
        const respStr = typeof fr.response === 'string'
          ? fr.response
          : (fr.response && typeof fr.response.output === 'string' ? fr.response.output : JSON.stringify(fr.response || {}, null, 2));
        const clipR = clipInline(respStr);
        textBits.push(`[tool_result ${fr.name || 'tool'}]\n${respStr}`);
        children.push({
          id: `msg:${i}:p${pi}:fr`,
          kind: 'tool_result',
          role,
          label: `Result: ${fr.name || 'tool'}`,
          sublabel: brief(respStr, 80),
          wirePath: pPath,
          tokens: estTokens(respStr),
          tokensExact: false,
          chars: respStr.length,
          bytes: byteLen(respStr),
          cacheState: addedInCall ? 'uncached' : 'cached',
          addedInCall,
          preview: brief(respStr, 140),
          content: clipR.content,
          truncated: clipR.truncated,
          _fullText: respStr,
          _wireSlice: p,
          children: [],
        });
      } else if (p.inlineData && p.inlineData.data) {
        images++;
        const mime = p.inlineData.mimeType || 'image/png';
        const approxKb = Math.max(1, Math.round(String(p.inlineData.data).length * 0.75 / 1024));
        const desc = `Inline image (${mime}, ~${approxKb} KB)`;
        textBits.push(`[${desc}]`);
        children.push({
          id: `msg:${i}:p${pi}:img`,
          kind: 'context',
          role,
          label: `Image (${mime})`,
          sublabel: desc,
          wirePath: pPath,
          tokens: 258,
          tokensExact: false,
          chars: desc.length,
          bytes: Math.round(String(p.inlineData.data).length * 0.75),
          cacheState: addedInCall ? 'uncached' : 'cached',
          addedInCall,
          preview: desc,
          content: desc,
          truncated: false,
          _fullText: desc,
          _wireSlice: { inlineData: { mimeType: mime, data: `[base64 ${String(p.inlineData.data).length} chars]` } },
          children: [],
        });
      } else if (typeof p.text === 'string') {
        const txt = p.text;
        textBits.push(txt);
        const clipP = clipInline(txt);
        let pKind = role === 'model' ? 'assistant' : 'user';
        let pLabel = role === 'model' ? 'Model text' : 'User text';
        const tagMatch = /^<(project_memory|attached_file|attached_note|attached_context|earlier_user_messages|parallel_answers_context|pasted_text|SYSTEM_MESSAGE|USER_REQUEST)\b([^>]*)>/i.exec(txt.trim());
        if (tagMatch) {
          const tName = tagMatch[1].toLowerCase();
          const attrs = tagMatch[2] || '';
          const pathM = /\b(?:path|label)="([^"]+)"/i.exec(attrs);
          if (tName === 'project_memory') { pKind = 'context'; pLabel = `Project memory${pathM ? `: ${pathM[1]}` : ''}`; }
          else if (tName === 'attached_file') { pKind = 'context'; pLabel = `Attached file${pathM ? `: ${pathM[1]}` : ''}`; }
          else if (tName === 'earlier_user_messages') { pKind = 'context'; pLabel = 'Earlier user messages'; }
          else if (tName === 'system_message') { pKind = 'injection'; pLabel = '<SYSTEM_MESSAGE>'; }
          else if (tName === 'user_request') { pKind = 'user'; pLabel = 'User request'; }
          else { pKind = 'context'; pLabel = pathM ? `${tName}: ${pathM[1]}` : `<${tagMatch[1]}>`; }
        }
        children.push({
          id: `msg:${i}:p${pi}:text`,
          kind: pKind,
          role,
          label: pLabel,
          sublabel: brief(txt, 80),
          wirePath: pPath,
          tokens: estTokens(txt),
          tokensExact: false,
          chars: txt.length,
          bytes: byteLen(txt),
          cacheState: addedInCall ? 'uncached' : 'cached',
          addedInCall,
          preview: brief(txt, 140),
          content: clipP.content,
          truncated: clipP.truncated,
          _fullText: txt,
          _wireSlice: p,
          children: [],
        });
      }
    }

    const fullText = textBits.join('\n\n') || '(empty)';
    const clipM = clipInline(fullText);
    let kind = role === 'model' ? 'assistant' : 'user';
    let label = role === 'model' ? 'Model' : 'User';
    if (role === 'user' && toolResps > 0 && children.length === toolResps) {
      kind = 'tool_result';
      label = toolResps === 1 ? children[0].label : `Tool results (${toolResps})`;
    } else if (role === 'user' && parts.length === 1 && typeof parts[0].text === 'string' && parts[0].text.includes('<SYSTEM_MESSAGE>')) {
      kind = 'injection';
      label = '<SYSTEM_MESSAGE>';
    } else if (role === 'model') {
      const bits = [];
      if (thoughts) bits.push('thinking');
      if (children.some(x => x.kind === 'assistant')) bits.push('text');
      if (toolCalls) bits.push(`${toolCalls} tool call${toolCalls > 1 ? 's' : ''}`);
      if (bits.length) label = `Model (${bits.join(' + ')})`;
    } else if (role === 'user' && (images > 0 || parts.length > 1)) {
      const bits = [];
      if (parts.length > 1) bits.push(`${parts.length} parts`);
      if (images) bits.push(`${images} image${images > 1 ? 's' : ''}`);
      label = `User (${bits.join(', ')})`;
    }

    msgSections.push({
      id: `msg:${i}`,
      kind,
      role,
      label: `#${i + 1} · ${label}`,
      sublabel: brief(fullText, 84),
      wirePath: wPath,
      tokens: children.reduce((s, ch) => s + ch.tokens, 0) || estTokens(fullText),
      tokensExact: false,
      chars: fullText.length,
      bytes: byteLen(fullText),
      cacheState: addedInCall ? 'uncached' : 'cached',
      addedInCall,
      preview: brief(fullText, 160),
      content: clipM.content,
      truncated: clipM.truncated,
      _fullText: fullText,
      _wireSlice: c,
      _groupOnly: false,
      children: children.length > 1 || (role === 'model' && children.length >= 1) ? children : [],
    });
  }

  const agyMsgGroup = makeTurnGroupedMessages(
    msgSections,
    useEnvelope && wc.hasRequestEnvelope ? 'request.contents' : 'contents',
    contents,
    'Chat Messages'
  );
  if (agyMsgGroup) sections.push(agyMsgGroup);

  const u = call.usage || wc.usage || null;
  const ctxTokens = (u && u.contextTokens) || sections.reduce((s, x) => s + x.tokens, 0);
  calibrateEstimatedTokens(sections, ctxTokens);
  const bd = buildBreakdown(u);

  const diffFromPrev = prevCall ? {
    prevIdx: safeIdx - 1,
    deltaTokens: u && prevCall.usage ? (u.contextTokens - prevCall.usage.contextTokens) : null,
    addedCount: msgSections.filter(m => m.addedInCall).length,
    removedCount: 0,
    changedSystem: Boolean(prevCall.wireCall && prevCall.wireCall.shapeHash !== wc.shapeHash),
    changedTools: Boolean(prevCall.wireCall && prevCall.wireCall.shapeHash !== wc.shapeHash),
    compacted: Boolean(u && prevCall.usage && u.contextTokens < prevCall.usage.contextTokens * 0.6),
    cacheStatus: bd.cacheHitPct >= 75 ? 'hit' : bd.cacheRead > 0 ? 'partial' : 'cold',
    addedItems: msgSections.filter(m => m.addedInCall).map(m => ({ id: m.id, kind: m.kind, label: m.label, tokens: m.tokens })),
  } : null;

  const fidelity = {
    level: 'verified_wire',
    badge: wc.digestVerified ? '✓ Verbatim wire capture' : '✓ Wire captured',
    title: 'Exact post-proxy HTTPS request body transmitted to Google',
    explanation: `Captured verbatim by Chattering’s Antigravity wire proxy after all system-prompt, tool, and context transforms (${wc.digestVerified ? `SHA-256 ${wc.requestDigest.slice(0, 12)}…, ` : ''}${(wc.bodyBytes || 0).toLocaleString()} bytes, ${toolChildren.length} tool declarations, ${contents.length} contents[] turns).`,
    requestDigest: wc.requestDigest || null,
    digestVerified: Boolean(wc.digestVerified),
    omissions: [],
  };

  return {
    callIdx: safeIdx,
    seq: safeIdx + 1,
    id: call.id,
    querySource: 'agy',
    model: wc.model || call.model || parsed.concreteModel || parsed.model || 'gemini',
    ts: call.ts || wc.at,
    contextTokens: ctxTokens,
    contextWindow: parsed.contextWindow,
    pctUsed: parsed.contextWindow > 0 && ctxTokens > 0 ? Math.min(100, Math.round((ctxTokens / parsed.contextWindow) * 100)) : null,
    breakdown: bd,
    wireFidelity: fidelity.level,
    fidelity,
    requestDigest: wc.requestDigest || null,
    digestVerified: Boolean(wc.digestVerified),
    cacheBoundary: {
      cachedTokens: bd.cacheRead,
      cacheWriteTokens: 0,
      uncachedTokens: bd.inputNew,
      breakpoints: [],
    },
    diffFromPrev,
    sections,
    categoryTotals: computeCategoryTotals(sections),
    http,
    payload,
    response: wc.response || (u ? { usage: { input_tokens: u.inputNew, cache_read_tokens: u.cacheRead, output_tokens: u.output, thinking_tokens: u.thinking || 0 } } : null),
    availableFormats: [
      { id: 'v1internal-wire', label: 'Exact Wire Request (CloudCode v1internal)', description: 'Byte-exact post-proxy HTTP JSON body delivered to Google (SHA-256 verified)' },
      { id: 'gemini-rest', label: 'Gemini Request Body (unwrapped)', description: 'Verbatim post-proxy systemInstruction, tools, contents & generationConfig from the wire' },
      ...(hasSnapshot ? [{ id: 'native', label: 'Antigravity Local DB (pre-proxy gen_metadata)', description: 'Raw pre-proxy Cortex snapshot saved locally by agy before wire filtering' }] : []),
    ],
  };
}

function buildAgyCallView(parsed, entryIdx, format = null, { env = process.env } = {}) {
  const callEntries = parsed.entries.filter(e => e.kind === 'call');
  const safeIdx = Math.max(0, Math.min(callEntries.length - 1, entryIdx));
  const call = callEntries[safeIdx];
  const prevCall = safeIdx > 0 ? callEntries[safeIdx - 1] : null;
  if (!call) return null;

  // Prefer byte-exact post-proxy wire capture whenever available (unless user explicitly asks for raw pre-proxy DB view)
  if (call.wireCall && format !== 'native') {
    return buildAgyVerbatimWireCallView(parsed, call, prevCall, safeIdx, format || 'v1internal-wire');
  }
  const effFormat = format || 'gemini-rest';

  const fullGm = parsed.fullGm;
  const isLatestCall = safeIdx === callEntries.length - 1;
  const hasSnapshot = Boolean(fullGm && fullGm.hasFullPrompt);

  // Determine wireMessages slice for this call
  let wireMsgs = [];
  let prevWireCount = 0;
  const lastCompactStep = parsed.compactions.length ? parsed.compactions[parsed.compactions.length - 1].stepIdx : -1;
  const callAfterLastCompact = call.stepIdx == null || lastCompactStep < 0 || call.stepIdx > lastCompactStep;

  if (hasSnapshot) {
    const allMsgs = fullGm.wireMessages || [];
    if (isLatestCall || call.stepIdx == null) {
      wireMsgs = allMsgs;
      if (prevCall && prevCall.stepIdx != null && callAfterLastCompact) {
        prevWireCount = allMsgs.filter(m => m.stepIdx == null || m.stepIdx < prevCall.stepIdx).length;
      }
    } else if (callAfterLastCompact) {
      wireMsgs = allMsgs.filter(m => m.stepIdx == null || m.stepIdx < call.stepIdx);
      if (prevCall && prevCall.stepIdx != null) {
        prevWireCount = allMsgs.filter(m => m.stepIdx == null || m.stepIdx < prevCall.stepIdx).length;
      }
    }
  }

  const effModel = parsed.concreteModel || parsed.model || 'gemini';
  const cacheRoot = (env && env.XDG_CACHE_HOME) || path.join(homeDir(env), '.cache');
  const ctxDir = agyWireFilter.hydrationDirFor(cacheRoot);
  const restBuilt = buildAgyGeminiRestPayload(fullGm, wireMsgs, {
    model: effModel,
    maxOutput: parsed.maxOutput,
    ctxDir,
  });
  const nativeBuilt = buildAgyNativePromptPayload(fullGm, wireMsgs, {
    model: parsed.model,
    concreteModel: parsed.concreteModel,
    maxOutput: parsed.maxOutput,
    contextWindow: parsed.contextWindow,
  });

  const useNative = effFormat === 'native';
  const payload = useNative ? nativeBuilt : restBuilt.body;
  const http = useNative
    ? {
        method: 'POST',
        url: 'grpc://antigravity-cortex/exa.cortex_pb.GenerateChat',
        apiFormat: 'antigravity-cortex-proto',
        headers: {
          'content-type': 'application/grpc+proto (decoded JSON view)',
          'x-model': effModel,
        },
      }
    : {
        method: 'POST',
        url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(effModel)}:streamGenerateContent?alt=sse`,
        apiFormat: 'google-generative-ai',
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': '$GEMINI_API_KEY',
        },
      };

  const sections = [];

  // 1. System Prompt (exact 12 named sections from f1[16] with exact Google token counts!)
  if (fullGm && ((fullGm.systemSections && fullGm.systemSections.length) || fullGm.systemPrompt)) {
    const sysSecs = fullGm.systemSections && fullGm.systemSections.length
      ? fullGm.systemSections
      : [{ name: 'system_prompt', text: fullGm.systemPrompt, tokens: null }];
    const sysChildren = sysSecs.map((sec, idx) => {
      const clipped = clipInline(sec.text);
      const exactTok = sec.tokens != null && sec.tokens > 0;
      return {
        id: `sys:${sec.name}`,
        kind: sec.name === 'user_rules' ? 'context' : 'system',
        role: 'system',
        label: `<${sec.name}>`,
        sublabel: brief(sec.text, 80),
        wirePath: useNative ? ['prompt_sections', idx] : ['systemInstruction', 'parts', 0],
        tokens: exactTok ? sec.tokens : estTokens(sec.text),
        tokensExact: exactTok,
        chars: sec.text.length,
        bytes: byteLen(sec.text),
        cacheState: 'cached',
        addedInCall: false,
        preview: brief(sec.text, 140),
        content: clipped.content,
        truncated: clipped.truncated,
        _fullText: sec.text,
        _wireSlice: useNative ? nativeBuilt.prompt_sections[idx] : { section: sec.name, text: sec.text },
        children: [],
      };
    });
    const sysFullText = fullGm.systemPrompt || sysSecs.map(s => s.text).join('\n');
    const sysTreeCat = fullGm.tokenTree && fullGm.tokenTree.categories.find(c => /system/i.test(c.name));
    const sysTotalTok = (sysTreeCat && sysTreeCat.tokens) || sysChildren.reduce((s, c) => s + c.tokens, 0);
    const clipSys = clipInline(sysFullText);
    sections.push({
      id: 'group:system',
      kind: 'system',
      role: 'system',
      label: `System Prompt (${sysChildren.length} sections)`,
      sublabel: sysChildren.map(c => c.label).slice(0, 6).join(' · '),
      wirePath: useNative ? ['system_prompt'] : ['systemInstruction'],
      tokens: sysTotalTok,
      tokensExact: Boolean(sysTreeCat && sysTreeCat.tokens) || sysChildren.every(c => c.tokensExact),
      chars: sysFullText.length,
      bytes: byteLen(sysFullText),
      cacheState: 'cached',
      addedInCall: false,
      preview: brief(sysFullText, 160),
      content: clipSys.content,
      truncated: clipSys.truncated,
      _fullText: sysFullText,
      _wireSlice: useNative ? nativeBuilt.prompt_sections : restBuilt.body.systemInstruction,
      _groupOnly: true,
      children: sysChildren,
    });
  }

  // 2. Tools (exact 15 tool declarations from f1[8] with exact Google token counts!)
  if (fullGm && Array.isArray(fullGm.tools) && fullGm.tools.length) {
    const toolChildren = fullGm.tools.map((t, idx) => {
      const json = JSON.stringify(t, null, 2);
      const clipped = clipInline(json);
      const exactTok = t.tokens != null && t.tokens > 0;
      return {
        id: `tool:${idx}:${t.name}`,
        kind: 'tool_def',
        role: 'tools',
        label: t.name,
        sublabel: brief(t.description || '', 80),
        wirePath: useNative ? ['tools', idx] : ['tools', 0, 'functionDeclarations', idx],
        tokens: exactTok ? t.tokens : estTokens(json),
        tokensExact: exactTok,
        chars: json.length,
        bytes: byteLen(json),
        cacheState: 'cached',
        addedInCall: false,
        preview: brief(t.description || json, 140),
        content: clipped.content,
        truncated: clipped.truncated,
        _fullText: json,
        _wireSlice: useNative ? nativeBuilt.tools[idx] : restBuilt.body.tools[0].functionDeclarations[idx],
        children: [],
      };
    });
    const toolsTreeCat = fullGm.tokenTree && fullGm.tokenTree.categories.find(c => /tool/i.test(c.name));
    const toolsTotalTok = (toolsTreeCat && toolsTreeCat.tokens) || toolChildren.reduce((s, c) => s + c.tokens, 0);
    const allToolsJson = JSON.stringify(fullGm.tools, null, 2);
    const clipT = clipInline(allToolsJson);
    sections.push({
      id: 'group:tools',
      kind: 'tool_def',
      role: 'tools',
      label: `Tool Declarations (${toolChildren.length})`,
      sublabel: toolChildren.map(t => t.label).slice(0, 8).join(', '),
      wirePath: ['tools'],
      tokens: toolsTotalTok,
      tokensExact: Boolean(toolsTreeCat && toolsTreeCat.tokens) || toolChildren.every(c => c.tokensExact),
      chars: allToolsJson.length,
      bytes: byteLen(allToolsJson),
      cacheState: 'cached',
      addedInCall: false,
      preview: toolChildren.map(t => t.label).join(', '),
      content: clipT.content,
      truncated: clipT.truncated,
      _fullText: allToolsJson,
      _wireSlice: payload.tools,
      _groupOnly: true,
      children: toolChildren,
    });
  }

  // 3. Wire Messages (with exact Google token counts + stepIdx + XML breakdown!)
  const toolNameMap = new Map();
  for (const m of wireMsgs) {
    for (const tc of m.toolCalls || []) if (tc.id && tc.name) toolNameMap.set(tc.id, tc.name);
  }
  const msgSections = [];
  for (let i = 0; i < wireMsgs.length; i++) {
    const m = wireMsgs[i];
    const addedInCall = prevCall ? i >= prevWireCount : true;
    const mapping = restBuilt.wireMsgToContentIdx.get(i);
    const hydrated = !useNative ? restBuilt.hydratedByMsgIdx.get(i) : null;
    const wPath = useNative
      ? ['messages', i]
      : mapping
        ? (mapping.partIdx != null ? ['contents', mapping.contentIdx, 'parts', mapping.partIdx] : ['contents', mapping.contentIdx])
        : ['contents'];
    const wireSlice = getAtPath(payload, wPath);

    // Emit hydrated prior handoff turns (spliced before this user message on the wire)
    if (hydrated && hydrated.prefixItems.length) {
      for (let pi = 0; pi < hydrated.prefixItems.length; pi++) {
        const pre = hydrated.prefixItems[pi];
        const preContentIdx = hydrated.prefixStartIdx + pi;
        const preParts = Array.isArray(pre.parts) ? pre.parts : [];
        const preTextBits = [];
        let preToolCalls = 0;
        let preToolResps = 0;
        let preImages = 0;
        for (const pp of preParts) {
          if (!pp || typeof pp !== 'object') continue;
          if (typeof pp.text === 'string' && pp.text) preTextBits.push(pp.text);
          else if (pp.functionCall) {
            preToolCalls++;
            preTextBits.push(`[tool_call ${pp.functionCall.name || 'tool'}]\n${JSON.stringify(pp.functionCall.args || {}, null, 2)}`);
          } else if (pp.functionResponse) {
            preToolResps++;
            const out = pp.functionResponse.response && typeof pp.functionResponse.response === 'object'
              ? (pp.functionResponse.response.output || pp.functionResponse.response.error || JSON.stringify(pp.functionResponse.response))
              : '';
            preTextBits.push(`[tool_result ${pp.functionResponse.name || 'tool'}]\n${out}`);
          } else if (pp.inlineData && pp.inlineData.data) {
            preImages++;
            preTextBits.push(`[inline image ${pp.inlineData.mimeType || 'image/png'} · ${Math.round(String(pp.inlineData.data).length * 0.75 / 1024)} KB]`);
          }
        }
        const preFullText = preTextBits.join('\n\n') || '(empty turn)';
        const clipPre = clipInline(preFullText);
        const preKind = preToolResps > 0 && pre.role === 'user'
          ? 'tool_result'
          : (pre.role === 'model' ? 'assistant' : 'user');
        const preRoleLabel = preToolResps > 0
          ? `Hydrated tool result${preToolResps > 1 ? `s (${preToolResps})` : ''}`
          : pre.role === 'model'
            ? (preToolCalls > 0 ? `Hydrated prior model (+ ${preToolCalls} tool call${preToolCalls > 1 ? 's' : ''})` : 'Hydrated prior model')
            : (preImages > 0 ? `Hydrated prior user (+ ${preImages} image${preImages > 1 ? 's' : ''})` : 'Hydrated prior user');
        msgSections.push({
          id: `msg:${i}:hyd-pre:${pi}`,
          kind: preKind,
          role: pre.role || 'user',
          label: preRoleLabel,
          sublabel: brief(preFullText, 84),
          wirePath: ['contents', preContentIdx],
          tokens: estTokens(preFullText) + preImages * 258,
          tokensExact: false,
          chars: preFullText.length,
          bytes: byteLen(preFullText),
          cacheState: addedInCall ? 'uncached' : 'cached',
          addedInCall,
          stepIdx: m.stepIdx,
          preview: brief(preFullText, 160),
          content: clipPre.content,
          truncated: clipPre.truncated,
          _fullText: preFullText,
          _wireSlice: pre,
          _groupOnly: false,
          children: [],
        });
      }
    }

    let kind = m.roleCode === 1 ? 'user' : m.roleCode === 2 ? 'assistant' : 'tool_result';
    let label = m.roleCode === 1 ? 'User prompt' : m.roleCode === 2 ? 'Model response' : `Tool result: ${toolNameMap.get(m.toolCallId) || 'tool'}`;
    if (m.roleCode === 1 && m.text.includes('<SYSTEM_MESSAGE>')) {
      kind = 'injection';
      label = '<SYSTEM_MESSAGE> (hook / notice)';
    }

    const children = [];
    if (hydrated) {
      let partCursor = 0;
      for (let ci = 0; ci < hydrated.contextPartItems.length; ci++) {
        const cp = hydrated.contextPartItems[ci];
        const cpText = String(cp.text || '');
        const cpClip = clipInline(cpText);
        const cpLabel = cp.kind === 'project-memory'
          ? `Project memory: ${cp.label || 'Project'}`
          : cp.kind === 'file'
            ? `Attached file: ${cp.path || cp.label || 'file'}`
            : cp.kind === 'earlier-user-messages'
              ? 'Earlier user messages'
              : (cp.label || cp.kind || 'Hydrated context');
        children.push({
          id: `msg:${i}:hyd-ctx:${ci}`,
          kind: 'context',
          role: 'user',
          label: cpLabel,
          sublabel: brief(cpText, 84),
          wirePath: ['contents', hydrated.userContentIdx, 'parts', partCursor],
          tokens: estTokens(cpText),
          tokensExact: false,
          chars: cpText.length,
          bytes: byteLen(cpText),
          cacheState: addedInCall ? 'uncached' : 'cached',
          addedInCall,
          stepIdx: m.stepIdx,
          preview: brief(cpText, 140),
          content: cpClip.content,
          truncated: cpClip.truncated,
          _fullText: cpText,
          _wireSlice: { text: cpText },
          children: [],
        });
        partCursor++;
      }
      for (let ii = 0; ii < hydrated.inlineImageItems.length; ii++) {
        const img = hydrated.inlineImageItems[ii];
        const approxKb = Math.max(1, Math.round(String(img.data || '').length * 0.75 / 1024));
        const imgDesc = `Inline image (${img.mimeType || 'image/png'}, ~${approxKb} KB)`;
        children.push({
          id: `msg:${i}:hyd-img:${ii}`,
          kind: 'context',
          role: 'user',
          label: `Image: ${img.label || `Image ${ii + 1}`}`,
          sublabel: imgDesc,
          wirePath: ['contents', hydrated.userContentIdx, 'parts', partCursor],
          tokens: 258,
          tokensExact: false,
          chars: imgDesc.length,
          bytes: Math.round(String(img.data || '').length * 0.75),
          cacheState: addedInCall ? 'uncached' : 'cached',
          addedInCall,
          stepIdx: m.stepIdx,
          preview: imgDesc,
          content: imgDesc,
          truncated: false,
          _fullText: imgDesc,
          _wireSlice: { inlineData: { mimeType: img.mimeType || 'image/png', data: `[base64 ${String(img.data || '').length} chars]` } },
          children: [],
        });
        partCursor++;
      }
      const cleanClip = clipInline(hydrated.cleanedText);
      children.push({
        id: `msg:${i}:user-text`,
        kind: 'user',
        role: 'user',
        label: 'User request',
        sublabel: brief(hydrated.cleanedText, 84),
        wirePath: ['contents', hydrated.userContentIdx, 'parts', hydrated.cleanedPartIdx],
        tokens: estTokens(hydrated.cleanedText),
        tokensExact: false,
        chars: hydrated.cleanedText.length,
        bytes: byteLen(hydrated.cleanedText),
        cacheState: addedInCall ? 'uncached' : 'cached',
        addedInCall,
        stepIdx: m.stepIdx,
        preview: brief(hydrated.cleanedText, 140),
        content: cleanClip.content,
        truncated: cleanClip.truncated,
        _fullText: hydrated.cleanedText,
        _wireSlice: { text: hydrated.cleanedText },
        children: [],
      });
    } else if (m.roleCode === 1 && m.text.length >= 600) {
      const xmlKids = splitPromptSubsections(m.text, `msg:${i}`, wPath);
      for (const xk of xmlKids) {
        xk.role = 'user';
        xk.addedInCall = addedInCall;
        children.push(xk);
      }
    } else if (m.roleCode === 2) {
      if (m.thinking) {
        const tc = clipInline(m.thinking);
        children.push({
          id: `msg:${i}:think`,
          kind: 'thinking',
          role: 'model',
          label: 'Thinking',
          sublabel: `${m.thinking.length.toLocaleString()} chars${m.thoughtSignature ? ' · signed' : ''}`,
          wirePath: useNative ? ['messages', i, 'thinking'] : wPath,
          tokens: estTokens(m.thinking),
          tokensExact: false,
          chars: m.thinking.length,
          bytes: byteLen(m.thinking),
          cacheState: addedInCall ? 'uncached' : 'cached',
          addedInCall,
          stepIdx: m.stepIdx,
          preview: brief(m.thinking, 140),
          content: tc.content,
          truncated: tc.truncated,
          _fullText: m.thinking,
          _wireSlice: m.thinking,
          children: [],
        });
      }
      if (m.text) {
        const tc = clipInline(m.text);
        children.push({
          id: `msg:${i}:text`,
          kind: 'assistant',
          role: 'model',
          label: 'Assistant text',
          sublabel: brief(m.text, 80),
          wirePath: useNative ? ['messages', i, 'text'] : wPath,
          tokens: estTokens(m.text),
          tokensExact: false,
          chars: m.text.length,
          bytes: byteLen(m.text),
          cacheState: addedInCall ? 'uncached' : 'cached',
          addedInCall,
          stepIdx: m.stepIdx,
          preview: brief(m.text, 140),
          content: tc.content,
          truncated: tc.truncated,
          _fullText: m.text,
          _wireSlice: m.text,
          children: [],
        });
      }
      for (let ti = 0; ti < (m.toolCalls || []).length; ti++) {
        const tc = m.toolCalls[ti];
        const argStr = typeof tc.args === 'string' ? tc.args : JSON.stringify(tc.args || {}, null, 2);
        const clipA = clipInline(argStr);
        children.push({
          id: `msg:${i}:tc:${ti}`,
          kind: 'tool_call',
          role: 'model',
          label: `Call: ${tc.name}`,
          sublabel: brief(argStr, 80),
          wirePath: useNative ? ['messages', i, 'tool_calls', ti] : wPath,
          tokens: estTokens(argStr),
          tokensExact: false,
          chars: argStr.length,
          bytes: byteLen(argStr),
          cacheState: addedInCall ? 'uncached' : 'cached',
          addedInCall,
          stepIdx: m.stepIdx,
          preview: brief(argStr, 140),
          content: clipA.content,
          truncated: clipA.truncated,
          _fullText: argStr,
          _wireSlice: tc,
          children: [],
        });
      }
      const bits = [];
      if (m.thinking) bits.push('thinking');
      if (m.text) bits.push('text');
      if (m.toolCalls && m.toolCalls.length) bits.push(`${m.toolCalls.length} tool call${m.toolCalls.length > 1 ? 's' : ''}`);
      if (bits.length) label = `Model (${bits.join(' + ')})`;
    }

    const fullText = hydrated
      ? [
          ...hydrated.contextPartItems.map(cp => String(cp.text || '')),
          ...hydrated.inlineImageItems.map(img => `[Image: ${img.label || 'image'} (${img.mimeType || 'image/png'})]`),
          hydrated.cleanedText,
        ].filter(Boolean).join('\n\n')
      : [
          m.thinking ? `[thinking]\n${m.thinking}` : '',
          m.text || '',
          ...(m.toolCalls || []).map(tc => `[tool_call ${tc.name}]\n${typeof tc.args === 'string' ? tc.args : JSON.stringify(tc.args || {}, null, 2)}`),
        ].filter(Boolean).join('\n\n');
    const clipM = clipInline(fullText);
    const hasExactTok = !hydrated && m.tokens > 0;
    const msgTokens = hydrated
      ? children.reduce((s, c) => s + c.tokens, 0)
      : (hasExactTok ? m.tokens : estTokens(fullText));

    msgSections.push({
      id: `msg:${i}`,
      kind,
      role: m.role,
      label: m.stepIdx != null ? `Step #${m.stepIdx} · ${label}` : label,
      sublabel: brief((hydrated ? hydrated.cleanedText : m.text) || m.thinking || (m.toolCalls || []).map(t => t.name).join(', '), 84),
      wirePath: wPath,
      tokens: msgTokens,
      tokensExact: hasExactTok,
      chars: fullText.length,
      bytes: byteLen(fullText),
      cacheState: addedInCall ? 'uncached' : 'cached',
      addedInCall,
      stepIdx: m.stepIdx,
      preview: brief(fullText, 160),
      content: clipM.content,
      truncated: clipM.truncated,
      _fullText: fullText,
      _wireSlice: wireSlice,
      _groupOnly: false,
      children: children.length > 1 || (m.roleCode === 2 && children.length >= 1) ? children : [],
    });
  }

  // 3b. Fallback when DB has no rich f1[1] gen_metadata snapshot (older/compacted Agy DBs):
  // surface decoded steps (system hooks, compactions, user/assistant turns) so nothing is blank!
  if (!msgSections.length && parsed.parsed && Array.isArray(parsed.parsed.messages)) {
    const stepMsgs = parsed.parsed.messages.filter(m =>
      m && m.role !== 'usage' && (call.stepIdx == null || m.stepIdx == null || m.stepIdx <= call.stepIdx)
    );
    for (let i = 0; i < stepMsgs.length; i++) {
      const m = stepMsgs[i];
      const txt = String(m.text || m.summary || '').trim();
      if (!txt) continue;
      const kind = m.role === 'system' ? 'injection'
        : m.role === 'compaction' ? 'compaction'
        : m.role === 'user' ? 'user'
        : m.role === 'thinking' ? 'thinking'
        : m.role === 'tool_use' ? 'tool_call'
        : m.role === 'tool_result' ? 'tool_result'
        : 'assistant';
      const label = m.role === 'system'
        ? (/preinvocation|hook/i.test(txt) ? 'PreInvocation hook (system injection)' : 'System injection')
        : m.role === 'compaction'
          ? `Compaction (${m.beforeTokens || 0} → ${m.afterTokens || 0})`
          : m.role === 'user'
            ? 'User prompt'
            : m.role === 'assistant'
              ? 'Assistant response'
              : m.role;
      const clipM = clipInline(txt);
      msgSections.push({
        id: `step:${m.stepIdx != null ? m.stepIdx : i}:${i}`,
        kind,
        role: m.role,
        label: m.stepIdx != null ? `Step #${m.stepIdx} · ${label}` : label,
        sublabel: brief(txt, 84),
        wirePath: null,
        tokens: estTokens(txt),
        tokensExact: false,
        chars: txt.length,
        bytes: byteLen(txt),
        cacheState: 'unknown',
        addedInCall: false,
        stepIdx: m.stepIdx != null ? m.stepIdx : null,
        preview: brief(txt, 160),
        content: clipM.content,
        truncated: clipM.truncated,
        _fullText: txt,
        _wireSlice: { role: m.role, stepIdx: m.stepIdx, text: txt },
        _groupOnly: false,
        children: [],
      });
    }
  }

  const agyMsgGroup = makeTurnGroupedMessages(
    msgSections,
    useNative ? 'messages' : 'contents',
    useNative ? nativeBuilt.messages : restBuilt.body.contents,
    'Chat Messages'
  );
  if (agyMsgGroup) {
    const msgTreeCat = fullGm && fullGm.tokenTree && fullGm.tokenTree.categories.find(c => /chat|message/i.test(c.name));
    if (isLatestCall && msgTreeCat && msgTreeCat.tokens && (useNative || !restBuilt.hydratedIds.length)) {
      agyMsgGroup.tokens = msgTreeCat.tokens;
    }
    sections.push(agyMsgGroup);
  }

  const u = call.usage || null;
  const ctxTokens = (u && u.contextTokens) || (fullGm && fullGm.tokenTree && fullGm.tokenTree.totalTokens) || sections.reduce((s, x) => s + x.tokens, 0);
  const bd = buildBreakdown(u);

  const diffFromPrev = prevCall ? {
    prevIdx: safeIdx - 1,
    deltaTokens: u && prevCall.usage ? (u.contextTokens - prevCall.usage.contextTokens) : null,
    addedCount: msgSections.filter(m => m.addedInCall).length,
    removedCount: 0,
    changedSystem: false,
    changedTools: false,
    compacted: Boolean(u && prevCall.usage && u.contextTokens < prevCall.usage.contextTokens * 0.6),
    cacheStatus: bd.cacheHitPct >= 75 ? 'hit' : bd.cacheRead > 0 ? 'partial' : 'cold',
    addedItems: msgSections.filter(m => m.addedInCall).map(m => ({ id: m.id, kind: m.kind, label: m.label, tokens: m.tokens })),
  } : null;

  const hydrationNote = !useNative && restBuilt.hydratedIds.length
    ? ` Expanded ${restBuilt.hydratedIds.length} Chattering wire-hydration context bundle${restBuilt.hydratedIds.length === 1 ? '' : 's'} into multi-turn / multi-part contents[] as delivered to Google.`
    : '';
  const missingHydrationOmissions = !useNative && restBuilt.missingHydrationIds.length
    ? [`${restBuilt.missingHydrationIds.length} wire-hydration context bundle${restBuilt.missingHydrationIds.length === 1 ? '' : 's'} (${restBuilt.missingHydrationIds.join(', ')}) expired from local cache; only the compact manifest remains.`]
    : [];

  const fidelity = hasSnapshot
    ? (isLatestCall
        ? {
            level: 'verbatim_snapshot',
            badge: restBuilt.hydratedIds.length && !useNative ? '◐ Verbatim + wire-hydrated' : '◐ Verbatim prompt snapshot',
            title: 'Full verbatim prompt, tool schemas, messages & Google tokenizer counts decoded from gen_metadata',
            explanation: `Antigravity persists the complete prompt snapshot on the latest gen_metadata row (${(fullGm.systemSections || []).length} named system sections, ${(fullGm.tools || []).length} tool JSON schemas, ${wireMsgs.length} wire messages with exact Google token counts & thought signatures).${hydrationNote} Rendered as Gemini REST API JSON or Native Cortex Prompt JSON.`,
            requestDigest: null,
            digestVerified: false,
            omissions: [
              'Antigravity speaks Google’s internal Cortex gRPC/protobuf envelope on the wire; REST URL/headers are the standard Gemini generateContent equivalent.',
              ...missingHydrationOmissions,
            ],
          }
        : {
            level: 'reconstructed',
            badge: callAfterLastCompact ? '◐ Prefix from latest snapshot' : '◐ Pre-compaction usage only',
            title: callAfterLastCompact
              ? 'Message prefix sliced from latest gen_metadata snapshot up to this step'
              : 'Earlier pre-compaction call (Antigravity only retains full gen_metadata on the latest call)',
            explanation: callAfterLastCompact
              ? `Antigravity compacts older gen_metadata rows to usage-only summaries. This view slices the latest verbatim snapshot back to this call’s step index, paired with this call’s exact step usage.${hydrationNote}`
              : 'Antigravity dropped pre-compaction messages from gen_metadata after checkpoint compaction; exact per-step token telemetry is preserved.',
            requestDigest: null,
            digestVerified: false,
            omissions: [
              ...(callAfterLastCompact
                ? ['Mid-conversation mutations to earlier messages (if any) reflect the latest snapshot state.']
                : ['Pre-compaction wire messages are no longer stored in gen_metadata (select the latest post-compaction call for the full verbatim snapshot).']),
              ...missingHydrationOmissions,
            ],
          })
    : {
        level: 'reconstructed',
        badge: '◐ Metadata-only DB',
        title: 'No full prompt snapshot in gen_metadata for this database',
        explanation: 'This Antigravity database only contains compact gen_metadata telemetry without the full prompt fields.',
        requestDigest: null,
        digestVerified: false,
        omissions: ['Base system prompt and tool schemas are not present in this database’s gen_metadata.'],
      };

  return {
    callIdx: safeIdx,
    seq: safeIdx + 1,
    id: call.id,
    querySource: 'agy',
    model: effModel,
    ts: call.ts,
    contextTokens: ctxTokens,
    contextWindow: parsed.contextWindow,
    pctUsed: parsed.contextWindow > 0 && ctxTokens > 0 ? Math.min(100, Math.round((ctxTokens / parsed.contextWindow) * 100)) : null,
    breakdown: bd,
    wireFidelity: fidelity.level,
    fidelity,
    requestDigest: null,
    digestVerified: false,
    cacheBoundary: {
      cachedTokens: bd.cacheRead,
      cacheWriteTokens: 0,
      uncachedTokens: bd.inputNew,
      breakpoints: [],
    },
    diffFromPrev,
    sections,
    categoryTotals: computeCategoryTotals(sections),
    http,
    payload,
    response: u ? { usage: { input_tokens: u.inputNew, cache_read_tokens: u.cacheRead, output_tokens: u.output, thinking_tokens: u.thinking || 0 } } : null,
    availableFormats: [
      ...(call.wireCall ? [{ id: 'v1internal-wire', label: 'Exact Wire Request (CloudCode v1internal)', description: 'Byte-exact post-proxy HTTP JSON body delivered to Google (SHA-256 verified)' }] : []),
      { id: 'gemini-rest', label: call.wireCall ? 'Gemini Request Body (unwrapped)' : 'Gemini REST API (generateContent)', description: call.wireCall ? 'Verbatim post-proxy systemInstruction, tools, contents & generationConfig from the wire' : 'Standard Google Generative Language JSON ready for :streamGenerateContent' },
      { id: 'native', label: call.wireCall ? 'Antigravity Local DB (pre-proxy gen_metadata)' : 'Antigravity Native Prompt (gen_metadata)', description: call.wireCall ? 'Raw pre-proxy Cortex snapshot saved locally by agy before wire filtering' : 'Exact decoded Cortex ChatMessagePrompt with 12 named system sections, step indices & exact Google token counts' },
    ],
  };
}

// ============================================================================
// 3. PI — Verbatim wire-trace.jsonl (before_provider_request) + Legacy Fallback!
// ============================================================================
function inferPiEndpoint(provider, model, apiHint = '') {
  const api = String(apiHint || '').toLowerCase();
  const prov = String(provider || '').toLowerCase();
  const m = String(model || '').toLowerCase();
  if (api === 'anthropic-messages' || prov.includes('anthropic') || prov.includes('claude') || m.includes('claude')) {
    return {
      api: 'anthropic-messages',
      url: 'https://api.anthropic.com/v1/messages',
      headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01', 'x-api-key': '$ANTHROPIC_API_KEY' },
    };
  }
  if (api.includes('responses') || prov.includes('codex')) {
    return {
      api: 'openai-responses',
      url: 'https://api.openai.com/v1/responses',
      headers: { 'content-type': 'application/json', authorization: 'Bearer $OPENAI_API_KEY' },
    };
  }
  if (api.includes('google') || prov.includes('google') || prov.includes('gemini') || m.includes('gemini')) {
    const cleanModel = String(model || 'gemini').replace(/^[^/]+\//, '');
    return {
      api: 'google-generative-ai',
      url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cleanModel)}:streamGenerateContent?alt=sse`,
      headers: { 'content-type': 'application/json', 'x-goog-api-key': '$GEMINI_API_KEY' },
    };
  }
  return {
    api: 'openai-completions',
    url: 'https://api.openai.com/v1/chat/completions',
    headers: { 'content-type': 'application/json', authorization: 'Bearer $OPENAI_API_KEY' },
  };
}

async function loadPiSessionTrace(nativePath, { nativeSessionId = '', modelId = '', env = process.env } = {}) {
  if (!nativePath || !fs.existsSync(nativePath)) return null;
  const piAgentDir = env.PI_CODING_AGENT_DIR || env.PI_AGENT_DIR || path.join(env.HOME || os.homedir(), '.pi', 'agent');
  const spDir = path.join(piAgentDir, 'cache', 'sysprompt');

  // Peek session id from first line if needed
  const raw = await fsp.readFile(nativePath, 'utf8');
  const lines = raw.split('\n').filter(l => l.trim());
  let sessionId = nativeSessionId || path.basename(nativePath, '.jsonl');
  for (const l of lines.slice(0, 5)) {
    try {
      const r = JSON.parse(l);
      if (r.type === 'session' && r.id) { sessionId = r.id; break; }
    } catch {}
  }

  const wireTracePath = path.join(spDir, `${sessionId}-wire-trace.jsonl`);
  const wireMdPath = path.join(spDir, `${sessionId}-wire.md`);
  const pendingMdPath = path.join(spDir, `${sessionId}-pending.md`);
  const wireMetaPath = path.join(spDir, `${sessionId}-wire-meta.json`);
  const sig = fileSig(nativePath, [wireTracePath, wireMdPath, wireMetaPath]);
  const cached = cacheGet('pi:' + nativePath, sig);
  if (cached) return cached;

  // 1. Parse Pi session JSONL for usage, cost, compactions, trigger labels, and fallback messages
  let model = modelId || '';
  let provider = '';
  let totalCost = 0;
  let lastCtx = 0;
  let lastTriggerLabel = 'Start';
  const compactions = [];
  const jsonlCalls = [];
  const activeMsgs = [];

  for (const line of lines) {
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (rec.type === 'compaction') {
      const summary = String(rec.summary || rec.text || '').trim();
      const cp = {
        idx: compactions.length + 1,
        source: 'pi-compaction',
        beforeTokens: Number(rec.tokensBefore || lastCtx || 0),
        afterTokens: 0,
        ts: rec.timestamp || null,
        summary: summary || 'Pi compacted earlier conversation history.',
      };
      compactions.push(cp);
      jsonlCalls.push({ kind: 'compaction', ts: rec.timestamp || null, label: 'Pi compacted', compaction: cp });
      activeMsgs.length = 0;
      if (summary) activeMsgs.push({ role: 'user', content: [{ type: 'text', text: `<compaction_summary>\n${summary}\n</compaction_summary>` }] });
      lastTriggerLabel = 'Post-compaction';
      continue;
    }
    if (rec.type === 'custom_message' && rec.content != null) {
      const content = typeof rec.content === 'string'
        ? [{ type: 'text', text: rec.content }]
        : (Array.isArray(rec.content) ? rec.content : [{ type: 'text', text: String(rec.content) }]);
      activeMsgs.push({ role: 'user', content });
      continue;
    }
    if (rec.type !== 'message' || !rec.message) continue;
    const m = rec.message;
    if (m.role === 'user') {
      const txt = extractText(m.content);
      lastTriggerLabel = 'User: ' + (brief(txt, 60) || '(attachment)');
      activeMsgs.push({ role: 'user', content: m.content });
    } else if (m.role === 'toolResult') {
      lastTriggerLabel = `${m.toolName || 'tool'} result`;
      activeMsgs.push({
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: m.toolCallId || '', content: m.content, ...(m.isError ? { is_error: true } : {}) }],
      });
    } else if (m.role === 'assistant') {
      if (m.provider) provider = m.provider;
      if (m.provider && m.model) model = `${m.provider}/${m.model}`;
      else if (m.model) model = m.model;
      let u = null;
      if (m.usage && typeof m.usage === 'object') {
        u = normalizeUsage(m.usage, { agentId: 'pi', modelId: model, prevContextTokens: lastCtx || null });
        if (u) {
          if (u.cost > 0) totalCost += u.cost;
          if (u.contextTokens > 0) {
            if (compactions.length && !compactions[compactions.length - 1].afterTokens) {
              compactions[compactions.length - 1].afterTokens = u.contextTokens;
            }
            lastCtx = u.contextTokens;
          }
        }
      }
      jsonlCalls.push({
        kind: 'call',
        id: rec.id || `pi-${jsonlCalls.length}`,
        provider,
        model: model || 'Pi',
        ts: rec.timestamp || null,
        label: lastTriggerLabel,
        usage: u,
        messages: cloneJson(activeMsgs),
        response: { stopReason: m.stopReason || null, usage: m.usage || null },
      });
      activeMsgs.push({ role: 'assistant', content: m.content });
    }
  }

  // 2. Load wire-trace.jsonl if written by upgraded prompt-capture.ts!
  const wireShapes = new Map();
  const wireBlobs = new Map();
  const wireCalls = [];
  const wireResponses = new Map();
  if (fs.existsSync(wireTracePath)) {
    try {
      const wtRaw = await fsp.readFile(wireTracePath, 'utf8');
      for (const l of wtRaw.split('\n').filter(x => x.trim())) {
        let rec;
        try { rec = JSON.parse(l); } catch { continue; }
        if (rec.type === 'wire-shape' && rec.hash) wireShapes.set(rec.hash, rec);
        else if (rec.type === 'wire-blob' && rec.hash) wireBlobs.set(rec.hash, rec.item);
        else if (rec.type === 'wire-call') wireCalls.push(rec);
        else if (rec.type === 'wire-response' && rec.seq != null) wireResponses.set(rec.seq, rec);
      }
    } catch {}
  }

  // 3. Load legacy wire.md / pending.md / wire-meta.json
  const readText = fp => { try { return fs.existsSync(fp) ? fs.readFileSync(fp, 'utf8') : null; } catch { return null; } };
  const stripHdr = t => String(t || '').replace(/^<!--[^\n]*-->\n/, '');
  const wireMd = readText(wireMdPath);
  const pendingMd = readText(pendingMdPath);
  let wireMeta = null;
  try { const mr = readText(wireMetaPath); if (mr) wireMeta = JSON.parse(mr); } catch {}

  const realJsonlCalls = jsonlCalls.filter(c => c.kind === 'call');
  const hasWireTrace = wireCalls.length > 0;
  let entries;
  if (hasWireTrace) {
    // Pair wire-calls with jsonl usage & responses (aligning from tail if session resumed across runs)
    const offset = Math.max(0, realJsonlCalls.length - wireCalls.length);
    entries = wireCalls.map((wc, idx) => {
      const jc = realJsonlCalls[offset + idx] || null;
      const shape = wireShapes.get(wc.shapeHash) || {};
      const msgs = (wc.messageHashes || []).map(h => wireBlobs.get(h) || { role: 'user', content: `[unresolved blob ${h.slice(0, 12)}]` });
      const rawMap = { ...(wc.params || {}) };
      if (shape.systemKey && shape.system !== undefined) rawMap[shape.systemKey] = cloneJson(shape.system);
      if (shape.toolsKey && shape.tools !== undefined) rawMap[shape.toolsKey] = cloneJson(shape.tools);
      if (wc.messageKey) rawMap[wc.messageKey] = cloneJson(msgs);
      // Restore original top-level key order so JSON output matches exact wire body
      const payload = {};
      for (const k of Array.isArray(wc.keyOrder) ? wc.keyOrder : Object.keys(rawMap)) {
        if (Object.prototype.hasOwnProperty.call(rawMap, k)) payload[k] = rawMap[k];
      }
      for (const k of Object.keys(rawMap)) {
        if (!Object.prototype.hasOwnProperty.call(payload, k)) payload[k] = rawMap[k];
      }
      const digestVerified = Boolean(wc.requestDigest && sha256Canon(payload) === wc.requestDigest);
      const wr = wireResponses.get(wc.seq) || null;
      return {
        kind: 'call',
        id: `pi-wire-${wc.seq}`,
        seq: wc.seq,
        provider: wc.provider || provider,
        model: wc.model || model || 'Pi',
        api: wc.api || '',
        url: wc.url || '',
        headers: wc.headers || {},
        ts: wc.at || (jc && jc.ts) || null,
        label: (jc && jc.label) || `Wire call #${wc.seq}`,
        usage: (jc && jc.usage) || null,
        shapeHash: wc.shapeHash,
        messageKey: wc.messageKey,
        messageHashes: wc.messageHashes || [],
        systemKey: shape.systemKey || null,
        toolsKey: shape.toolsKey || null,
        payload,
        requestDigest: wc.requestDigest || null,
        digestVerified,
        response: wr || (jc && jc.response)
          ? {
              status: wr ? wr.status : null,
              headers: wr && wr.headers ? redactHeaders(wr.headers) : null,
              stopReason: jc && jc.response ? jc.response.stopReason : null,
              usage: jc && jc.response ? jc.response.usage : null,
            }
          : null,
      };
    });
  } else {
    entries = jsonlCalls;
  }

  const lastUsage = [...realJsonlCalls].reverse().find(c => c.usage)?.usage || null;
  const contextWindow = (lastUsage && lastUsage.contextWindow) || inferModelContextWindow(model, 'pi');
  const result = {
    harness: 'pi',
    model: model || 'Pi',
    concreteModel: null,
    provider,
    contextWindow,
    costUsd: Math.round(totalCost * 1e6) / 1e6,
    hasWireTrace,
    entries,
    compactions,
    wireSystemText: wireMd ? stripHdr(wireMd) : '',
    pendingSystemText: pendingMd ? stripHdr(pendingMd) : '',
    wireMeta,
    manifest: wireMeta && Array.isArray(wireMeta.toolNames) && wireMeta.toolNames.length
      ? { tools: wireMeta.toolNames }
      : null,
  };
  cacheSet('pi:' + nativePath, sig, result);
  return result;
}

function buildPiCallView(parsed, entryIdx) {
  const callEntries = parsed.entries.filter(e => e.kind === 'call');
  const safeIdx = Math.max(0, Math.min(callEntries.length - 1, entryIdx));
  const call = callEntries[safeIdx];
  const prevCall = safeIdx > 0 ? callEntries[safeIdx - 1] : null;
  if (!call) return null;

  const isVerbatim = Boolean(parsed.hasWireTrace && call.payload);
  let payload;
  let http;
  let sysKey;
  let msgKey;

  if (isVerbatim) {
    payload = cloneJson(call.payload);
    const ep = inferPiEndpoint(call.provider, call.model, call.api);
    http = {
      method: 'POST',
      url: call.url || ep.url,
      apiFormat: call.api || ep.api,
      headers: Object.keys(call.headers || {}).length ? redactHeaders(call.headers) : ep.headers,
    };
    sysKey = call.systemKey;
    msgKey = call.messageKey;
  } else {
    const ep = inferPiEndpoint(call.provider || parsed.provider, call.model || parsed.model, parsed.wireMeta && parsed.wireMeta.api);
    http = { method: 'POST', url: ep.url, apiFormat: ep.api, headers: ep.headers };
    const bareModel = String(call.model || parsed.model).replace(/^[^/]+\//, '');
    if (ep.api === 'openai-responses') {
      sysKey = 'instructions';
      msgKey = 'input';
      payload = {
        model: bareModel,
        ...(parsed.wireSystemText ? { instructions: parsed.wireSystemText } : {}),
        input: cloneJson(call.messages || []),
        stream: true,
      };
    } else if (ep.api === 'google-generative-ai') {
      sysKey = 'systemInstruction';
      msgKey = 'contents';
      payload = {
        ...(parsed.wireSystemText ? { systemInstruction: { parts: [{ text: parsed.wireSystemText }] } } : {}),
        contents: (call.messages || []).map(m => ({
          role: m.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: extractText(m.content) }],
        })),
      };
    } else {
      sysKey = 'system';
      msgKey = 'messages';
      payload = {
        model: bareModel,
        max_tokens: 16384,
        ...(parsed.wireSystemText ? { system: [{ type: 'text', text: parsed.wireSystemText }] } : {}),
        messages: cloneJson(call.messages || []),
        stream: true,
      };
    }
  }

  const sections = [];
  // System prompt section
  const sysRaw = sysKey ? payload[sysKey] : null;
  if (sysRaw !== undefined && sysRaw !== null) {
    const sysText = typeof sysRaw === 'string'
      ? sysRaw
      : Array.isArray(sysRaw)
        ? sysRaw.map(b => (typeof b === 'string' ? b : b.text || '')).join('\n\n')
        : sysRaw.parts ? sysRaw.parts.map(p => p.text || '').join('\n\n') : JSON.stringify(sysRaw, null, 2);
    const sysKids = Array.isArray(sysRaw) && sysRaw.length > 1
      ? sysRaw.map((b, i) => {
          const t = typeof b === 'string' ? b : String(b.text || '');
          const clipB = clipInline(t);
          return {
            id: `sys:${i}`,
            kind: 'system',
            role: 'system',
            label: `System block #${i + 1}`,
            sublabel: brief(t, 80),
            wirePath: [sysKey, i],
            tokens: estTokens(t),
            tokensExact: false,
            chars: t.length,
            bytes: byteLen(JSON.stringify(b)),
            cacheState: (b && b.cache_control) ? 'breakpoint' : 'cached',
            ...(b && b.cache_control ? { cacheBreakpoint: b.cache_control } : {}),
            addedInCall: false,
            preview: brief(t, 140),
            content: clipB.content,
            truncated: clipB.truncated,
            _fullText: t,
            _wireSlice: b,
            children: splitPromptSubsections(t, `sys:${i}`, [sysKey, i]),
          };
        })
      : splitPromptSubsections(sysText, 'sys', [sysKey]);
    const clipS = clipInline(sysText);
    sections.push({
      id: 'group:system',
      kind: 'system',
      role: 'system',
      label: `System Prompt${sysKids.length ? ` (${sysKids.length} sections)` : ''}`,
      sublabel: brief(sysText, 80),
      wirePath: [sysKey],
      tokens: estTokens(sysText),
      tokensExact: false,
      chars: sysText.length,
      bytes: byteLen(JSON.stringify(sysRaw)),
      cacheState: 'cached',
      addedInCall: Boolean(prevCall && prevCall.shapeHash && call.shapeHash && prevCall.shapeHash !== call.shapeHash),
      preview: brief(sysText, 160),
      content: clipS.content,
      truncated: clipS.truncated,
      _fullText: sysText,
      _wireSlice: sysRaw,
      _groupOnly: Array.isArray(sysRaw) && sysRaw.length > 1,
      children: sysKids,
    });
  }

  // Tools section
  const rawTools = Array.isArray(payload.tools) ? payload.tools : [];
  if (rawTools.length) {
    const flatTools = [];
    for (let i = 0; i < rawTools.length; i++) {
      const t = rawTools[i];
      if (t && Array.isArray(t.functionDeclarations)) {
        for (let j = 0; j < t.functionDeclarations.length; j++) {
          flatTools.push({ t: t.functionDeclarations[j], path: ['tools', i, 'functionDeclarations', j] });
        }
      } else {
        flatTools.push({ t, path: ['tools', i] });
      }
    }
    const toolKids = flatTools.map(({ t, path: tp }, idx) => {
      const nm = (t && (t.name || (t.function && t.function.name))) || `tool_${idx}`;
      const desc = (t && (t.description || (t.function && t.function.description))) || '';
      const json = JSON.stringify(t, null, 2);
      const clipT = clipInline(json);
      return {
        id: `tool:${idx}:${nm}`,
        kind: 'tool_def',
        role: 'tools',
        label: nm,
        sublabel: brief(desc, 80),
        wirePath: tp,
        tokens: estTokens(json),
        tokensExact: false,
        chars: json.length,
        bytes: byteLen(json),
        cacheState: 'cached',
        addedInCall: false,
        preview: brief(desc || json, 140),
        content: clipT.content,
        truncated: clipT.truncated,
        _fullText: json,
        _wireSlice: t,
        children: [],
      };
    });
    const allTJson = JSON.stringify(rawTools, null, 2);
    const clipAll = clipInline(allTJson);
    sections.push({
      id: 'group:tools',
      kind: 'tool_def',
      role: 'tools',
      label: `Tool Declarations (${toolKids.length})`,
      sublabel: toolKids.map(t => t.label).slice(0, 8).join(', '),
      wirePath: ['tools'],
      tokens: toolKids.reduce((s, c) => s + c.tokens, 0),
      tokensExact: false,
      chars: allTJson.length,
      bytes: byteLen(allTJson),
      cacheState: 'cached',
      addedInCall: false,
      preview: toolKids.map(t => t.label).join(', '),
      content: clipAll.content,
      truncated: clipAll.truncated,
      _fullText: allTJson,
      _wireSlice: rawTools,
      _groupOnly: true,
      children: toolKids,
    });
  }

  // Messages section
  const msgs = msgKey && Array.isArray(payload[msgKey]) ? payload[msgKey] : [];
  const prevHashes = new Set((prevCall && prevCall.messageHashes) || []);
  const msgSections = msgs.map((m, idx) => {
    const mHash = call.messageHashes && call.messageHashes[idx];
    const addedInCall = prevCall
      ? (mHash ? !prevHashes.has(mHash) : idx >= ((prevCall.payload && prevCall.payload[msgKey]) || prevCall.messages || []).length)
      : true;
    return makeMessageSectionFromGeneric({
      msg: m,
      msgIdx: idx,
      wirePathBase: [msgKey, idx],
      addedInCall,
      cacheState: addedInCall ? 'uncached' : 'cached',
      ts: call.ts,
    });
  });

  const piMsgGroup = makeTurnGroupedMessages(msgSections, msgKey || 'messages', msgs, 'Messages');
  if (piMsgGroup) sections.push(piMsgGroup);

  const u = call.usage || null;
  const ctxTokens = (u && u.contextTokens) || sections.reduce((s, x) => s + x.tokens, 0);
  calibrateEstimatedTokens(sections, ctxTokens);
  const bd = buildBreakdown(u);

  const diffFromPrev = prevCall ? {
    prevIdx: safeIdx - 1,
    deltaTokens: u && prevCall.usage ? (u.contextTokens - prevCall.usage.contextTokens) : null,
    addedCount: msgSections.filter(m => m.addedInCall).length,
    removedCount: 0,
    changedSystem: Boolean(prevCall.shapeHash && call.shapeHash && prevCall.shapeHash !== call.shapeHash),
    changedTools: Boolean(prevCall.shapeHash && call.shapeHash && prevCall.shapeHash !== call.shapeHash),
    compacted: Boolean(u && prevCall.usage && u.contextTokens < prevCall.usage.contextTokens * 0.6),
    cacheStatus: bd.cacheHitPct >= 75 ? 'hit' : bd.cacheRead > 0 ? 'partial' : 'cold',
    addedItems: msgSections.filter(m => m.addedInCall).map(m => ({ id: m.id, kind: m.kind, label: m.label, tokens: m.tokens })),
  } : null;

  const fidelity = isVerbatim
    ? {
        level: 'verified_wire',
        badge: call.digestVerified ? '✓ Verbatim wire capture' : '✓ Wire captured',
        title: 'Captured verbatim from Pi before_provider_request hook',
        explanation: `Exact JSON object handed by pi-ai to HTTP fetch (${http.apiFormat}${call.digestVerified ? `, SHA-256 ${call.requestDigest.slice(0, 12)}…` : ''}). Includes exact system prompt, all tool schemas, cache_control markers, and messages.`,
        requestDigest: call.requestDigest,
        digestVerified: call.digestVerified,
        omissions: [],
      }
    : {
        level: 'reconstructed',
        badge: '◐ Reconstructed from Pi JSONL',
        title: 'Reconstructed from Pi session JSONL + wire.md (predates wire-trace.jsonl)',
        explanation: parsed.wireSystemText
          ? 'System prompt comes verbatim from prompt-capture.ts wire.md; messages are reconstructed from the Pi session JSONL. Future Pi turns record full verbatim wire-trace.jsonl automatically.'
          : 'No prompt-capture wire trace recorded yet for this session. Future Pi turns record full verbatim wire-trace.jsonl automatically.',
        requestDigest: null,
        digestVerified: false,
        omissions: [
          ...(parsed.wireSystemText ? [] : ['System prompt not yet captured on disk for this session.']),
          'Tool JSON schemas and provider-specific params (e.g. cache_control placement) are captured on the next turn via wire-trace.jsonl.',
        ],
      };

  return {
    callIdx: safeIdx,
    seq: safeIdx + 1,
    id: call.id,
    querySource: 'pi',
    model: call.model || parsed.model,
    ts: call.ts,
    contextTokens: ctxTokens,
    contextWindow: parsed.contextWindow,
    pctUsed: parsed.contextWindow > 0 && ctxTokens > 0 ? Math.min(100, Math.round((ctxTokens / parsed.contextWindow) * 100)) : null,
    breakdown: bd,
    wireFidelity: fidelity.level,
    fidelity,
    requestDigest: call.requestDigest || null,
    digestVerified: Boolean(call.digestVerified),
    cacheBoundary: {
      cachedTokens: bd.cacheRead,
      cacheWriteTokens: bd.cacheWrite,
      uncachedTokens: bd.inputNew,
      breakpoints: [],
    },
    diffFromPrev,
    sections,
    categoryTotals: computeCategoryTotals(sections),
    http,
    payload,
    response: call.response || null,
    availableFormats: [
      { id: 'native', label: `Provider Wire (${http.apiFormat})`, description: `Exact ${http.apiFormat} payload sent to ${http.url}` },
    ],
  };
}

// ============================================================================
// 4. CODEX — OpenAI Responses API Reconstruction from rollout-*.jsonl
// ============================================================================
async function loadCodexSessionTrace(nativePath, { modelId = '' } = {}) {
  if (!nativePath || !fs.existsSync(nativePath)) return null;
  const sig = fileSig(nativePath);
  const cached = cacheGet('codex:' + nativePath, sig);
  if (cached) return cached;

  const raw = await fsp.readFile(nativePath, 'utf8');
  const lines = raw.split('\n').filter(l => l.trim());

  let model = modelId || '';
  let contextWindow = 0;
  let baseInstructions = '';
  let worldState = null;
  let latestTurnCtx = {};
  const inputItems = [];
  const entries = [];
  const compactions = [];
  let lastCtx = 0;
  let lastTriggerLabel = 'Start';
  let sawTokenUsageRecord = false;

  for (const line of lines) {
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    const p = rec.payload || {};

    if (rec.type === 'session_meta') {
      if (p.model) model = p.model;
      if (p.base_instructions && typeof p.base_instructions.text === 'string') {
        baseInstructions = p.base_instructions.text;
      }
      continue;
    }
    if (rec.type === 'world_state' && p.state) {
      worldState = p.state;
      continue;
    }
    if (rec.type === 'turn_context') {
      if (p.model) model = p.model;
      latestTurnCtx = {
        model: p.model || model,
        effort: p.effort || (p.collaboration_mode && p.collaboration_mode.settings && p.collaboration_mode.settings.reasoning_effort) || latestTurnCtx.effort || null,
        approvalPolicy: p.approval_policy || latestTurnCtx.approvalPolicy || null,
        sandbox: (p.sandbox_policy && p.sandbox_policy.type) || latestTurnCtx.sandbox || null,
        personality: p.personality || latestTurnCtx.personality || null,
        cwd: p.cwd || latestTurnCtx.cwd || null,
      };
      continue;
    }
    if (rec.type === 'compacted' || (rec.type === 'event_msg' && p.type === 'context_compacted')) {
      const cp = {
        idx: compactions.length + 1,
        source: 'codex-compact',
        beforeTokens: lastCtx || 0,
        afterTokens: 0,
        ts: rec.timestamp || null,
        summary: String(p.message || p.summary || 'Codex compacted earlier conversation history.'),
      };
      compactions.push(cp);
      entries.push({ kind: 'compaction', ts: rec.timestamp || null, label: 'Codex compacted', compaction: cp });
      inputItems.length = 0;
      if (cp.summary) inputItems.push({ type: 'message', role: 'developer', content: [{ type: 'input_text', text: cp.summary }] });
      lastTriggerLabel = 'Post-compaction';
      continue;
    }
    if (rec.type === 'response_item' && p && p.type) {
      inputItems.push(p);
      if (p.type === 'message' && p.role === 'user') {
        lastTriggerLabel = 'User: ' + brief(extractText(p.content), 60);
      } else if (p.type === 'custom_tool_call_output' || p.type === 'function_call_output' || p.type === 'local_shell_call_output') {
        lastTriggerLabel = 'Tool output';
      }
      continue;
    }
    if (rec.type === 'token_usage_record' && p.usage) {
      sawTokenUsageRecord = true;
      const u = normalizeUsage({ last_token_usage: p.usage, model_context_window: contextWindow || undefined }, { agentId: 'codex', modelId: model, prevContextTokens: lastCtx || null });
      if (u && u.contextTokens > 0) {
        if (compactions.length && !compactions[compactions.length - 1].afterTokens) {
          compactions[compactions.length - 1].afterTokens = u.contextTokens;
        }
        // Snapshot input items BEFORE the assistant output produced by this call
        entries.push({
          kind: 'call',
          id: p.response_id || `codex-${entries.length}`,
          model: model || 'Codex',
          effort: latestTurnCtx.effort || null,
          ts: rec.timestamp || null,
          label: lastTriggerLabel,
          usage: u,
          inputSnapshot: cloneJson(inputItems),
          response: { id: p.response_id || null, usage: p.usage },
        });
        lastCtx = u.contextTokens;
      }
      continue;
    }
    if (rec.type === 'event_msg' && p.type === 'token_count' && p.info) {
      if (p.info.model_context_window) contextWindow = Number(p.info.model_context_window);
      if (sawTokenUsageRecord) {
        // Backfill contextWindow on recent calls
        for (const e of entries) if (e.kind === 'call' && e.usage && !e.usage.contextWindow) e.usage.contextWindow = contextWindow;
        continue;
      }
      const u = normalizeUsage(p.info, { agentId: 'codex', modelId: model, prevContextTokens: lastCtx || null });
      if (u && u.contextTokens > 0) {
        if (compactions.length && !compactions[compactions.length - 1].afterTokens) {
          compactions[compactions.length - 1].afterTokens = u.contextTokens;
        }
        entries.push({
          kind: 'call',
          id: `codex-tc-${entries.length}`,
          model: model || 'Codex',
          effort: latestTurnCtx.effort || null,
          ts: rec.timestamp || null,
          label: lastTriggerLabel,
          usage: u,
          inputSnapshot: cloneJson(inputItems),
          response: { usage: p.info.last_token_usage || p.info },
        });
        lastCtx = u.contextTokens;
      }
    }
  }

  const effWin = contextWindow || inferModelContextWindow(model, 'codex');
  const result = {
    harness: 'codex',
    model: model || 'Codex',
    concreteModel: null,
    contextWindow: effWin,
    costUsd: 0,
    baseInstructions,
    worldState,
    latestTurnCtx,
    entries,
    compactions,
    manifest: Object.values(latestTurnCtx).some(Boolean)
      ? { turnContext: Object.entries(latestTurnCtx).filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`) }
      : null,
  };
  cacheSet('codex:' + nativePath, sig, result);
  return result;
}

function buildCodexCallView(parsed, entryIdx) {
  const callEntries = parsed.entries.filter(e => e.kind === 'call');
  const safeIdx = Math.max(0, Math.min(callEntries.length - 1, entryIdx));
  const call = callEntries[safeIdx];
  const prevCall = safeIdx > 0 ? callEntries[safeIdx - 1] : null;
  if (!call) return null;

  const input = cloneJson(call.inputSnapshot || []);
  const payload = {
    model: call.model || parsed.model,
    ...(parsed.baseInstructions ? { instructions: parsed.baseInstructions } : {}),
    ...(call.effort ? { reasoning: { effort: call.effort, summary: 'auto' } } : {}),
    input,
    store: false,
    stream: true,
  };
  const http = {
    method: 'POST',
    url: 'https://api.openai.com/v1/responses',
    apiFormat: 'openai-responses',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer $OPENAI_API_KEY',
    },
  };

  const sections = [];
  if (parsed.baseInstructions) {
    const clipB = clipInline(parsed.baseInstructions);
    const kids = splitPromptSubsections(parsed.baseInstructions, 'sys:base', ['instructions']);
    sections.push({
      id: 'group:system',
      kind: 'system',
      role: 'system',
      label: `Base Instructions${kids.length ? ` (${kids.length} sections)` : ''}`,
      sublabel: brief(parsed.baseInstructions, 80),
      wirePath: ['instructions'],
      tokens: estTokens(parsed.baseInstructions),
      tokensExact: false,
      chars: parsed.baseInstructions.length,
      bytes: byteLen(parsed.baseInstructions),
      cacheState: 'cached',
      addedInCall: false,
      preview: brief(parsed.baseInstructions, 160),
      content: clipB.content,
      truncated: clipB.truncated,
      _fullText: parsed.baseInstructions,
      _wireSlice: parsed.baseInstructions,
      children: kids,
    });
  }

  const prevLen = prevCall ? (prevCall.inputSnapshot || []).length : 0;
  const inputSections = input.map((item, idx) => {
    const addedInCall = prevCall ? idx >= prevLen : true;
    const t = item.type;
    if (t === 'reasoning') {
      const sumTxt = Array.isArray(item.summary) ? item.summary.map(s => (typeof s === 'string' ? s : s.text || '')).join('\n') : '';
      const encLen = String(item.encrypted_content || '').length;
      const body = sumTxt || (encLen ? `[encrypted_content: ${encLen.toLocaleString()} bytes]` : '(reasoning)');
      const clipR = clipInline(body);
      return {
        id: `msg:${idx}`,
        kind: 'thinking',
        role: 'assistant',
        label: 'Reasoning' + (encLen ? ' (encrypted)' : ''),
        sublabel: sumTxt ? brief(sumTxt, 72) : `${encLen.toLocaleString()} encrypted bytes`,
        wirePath: ['input', idx],
        tokens: estTokens(sumTxt) + Math.ceil(encLen / 16),
        tokensExact: false,
        chars: body.length,
        bytes: byteLen(JSON.stringify(item)),
        cacheState: addedInCall ? 'uncached' : 'cached',
        addedInCall,
        preview: brief(body, 140),
        content: clipR.content,
        truncated: clipR.truncated,
        _fullText: body,
        _wireSlice: item,
        children: [],
      };
    }
    if (t === 'custom_tool_call' || t === 'function_call') {
      const nm = item.name || t;
      const argStr = typeof item.input === 'string' ? item.input : (typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.input || item.arguments || {}, null, 2));
      const clipA = clipInline(argStr);
      return {
        id: `msg:${idx}`,
        kind: 'tool_call',
        role: 'assistant',
        label: `Call: ${nm}`,
        sublabel: brief(argStr, 80),
        wirePath: ['input', idx],
        tokens: estTokens(argStr),
        tokensExact: false,
        chars: argStr.length,
        bytes: byteLen(JSON.stringify(item)),
        cacheState: addedInCall ? 'uncached' : 'cached',
        addedInCall,
        preview: brief(argStr, 140),
        content: clipA.content,
        truncated: clipA.truncated,
        _fullText: argStr,
        _wireSlice: item,
        children: [],
      };
    }
    if (t === 'custom_tool_call_output' || t === 'function_call_output' || t === 'local_shell_call_output') {
      const outTxt = typeof item.output === 'string' ? item.output : extractText(item.output) || JSON.stringify(item.output || '');
      const clipO = clipInline(outTxt);
      return {
        id: `msg:${idx}`,
        kind: 'tool_result',
        role: 'tool',
        label: 'Tool output',
        sublabel: brief(outTxt, 80),
        wirePath: ['input', idx],
        tokens: estTokens(outTxt),
        tokensExact: false,
        chars: outTxt.length,
        bytes: byteLen(JSON.stringify(item)),
        cacheState: addedInCall ? 'uncached' : 'cached',
        addedInCall,
        preview: brief(outTxt, 140),
        content: clipO.content,
        truncated: clipO.truncated,
        _fullText: outTxt,
        _wireSlice: item,
        children: [],
      };
    }
    return makeMessageSectionFromGeneric({
      msg: item,
      msgIdx: idx,
      wirePathBase: ['input', idx],
      addedInCall,
      cacheState: addedInCall ? 'uncached' : 'cached',
      ts: call.ts,
    });
  });

  const codexMsgGroup = makeTurnGroupedMessages(inputSections, 'input', input, 'Responses input[]');
  if (codexMsgGroup) sections.push(codexMsgGroup);

  const u = call.usage || null;
  const ctxTokens = (u && u.contextTokens) || sections.reduce((s, x) => s + x.tokens, 0);
  calibrateEstimatedTokens(sections, ctxTokens);
  const bd = buildBreakdown(u);

  const diffFromPrev = prevCall ? {
    prevIdx: safeIdx - 1,
    deltaTokens: u && prevCall.usage ? (u.contextTokens - prevCall.usage.contextTokens) : null,
    addedCount: inputSections.filter(m => m.addedInCall).length,
    removedCount: 0,
    changedSystem: false,
    changedTools: false,
    compacted: Boolean(u && prevCall.usage && u.contextTokens < prevCall.usage.contextTokens * 0.6),
    cacheStatus: bd.cacheHitPct >= 75 ? 'hit' : bd.cacheRead > 0 ? 'partial' : 'cold',
    addedItems: inputSections.filter(m => m.addedInCall).map(m => ({ id: m.id, kind: m.kind, label: m.label, tokens: m.tokens })),
  } : null;

  const fidelity = {
    level: 'reconstructed',
    badge: '◐ Reconstructed from Codex rollout',
    title: 'Assembled from Codex native rollout-*.jsonl (OpenAI Responses API)',
    explanation: 'Verbatim base_instructions, developer messages, user/assistant turns, encrypted reasoning tokens, and tool call/output items read directly from Codex’s rollout JSONL.',
    requestDigest: null,
    digestVerified: false,
    omissions: ['Built-in Codex tool JSON schemas and custom HTTP headers are not persisted in rollout-*.jsonl.'],
  };

  return {
    callIdx: safeIdx,
    seq: safeIdx + 1,
    id: call.id,
    querySource: 'codex',
    model: call.model || parsed.model,
    ts: call.ts,
    contextTokens: ctxTokens,
    contextWindow: parsed.contextWindow,
    pctUsed: parsed.contextWindow > 0 && ctxTokens > 0 ? Math.min(100, Math.round((ctxTokens / parsed.contextWindow) * 100)) : null,
    breakdown: bd,
    wireFidelity: fidelity.level,
    fidelity,
    requestDigest: null,
    digestVerified: false,
    cacheBoundary: { cachedTokens: bd.cacheRead, cacheWriteTokens: 0, uncachedTokens: bd.inputNew, breakpoints: [] },
    diffFromPrev,
    sections,
    categoryTotals: computeCategoryTotals(sections),
    http,
    payload,
    response: call.response || null,
    availableFormats: [
      { id: 'native', label: 'OpenAI Responses API (/v1/responses)', description: 'Reconstructed Responses API JSON payload' },
    ],
  };
}

// ============================================================================
// 5. MUSE CODE — session.jsonl (base_instructions, run_context_messages, lanes)
// ============================================================================
async function loadMuseSessionTrace(nativePath, { modelId = '' } = {}) {
  if (!nativePath || !fs.existsSync(nativePath)) return null;
  const sig = fileSig(nativePath);
  const cached = cacheGet('muse:' + nativePath, sig);
  if (cached) return cached;

  const raw = await fsp.readFile(nativePath, 'utf8');
  const lines = raw.split('\n').filter(l => l.trim());

  let model = modelId || '';
  let baseInstructions = '';
  let runContextMessages = [];
  let activeTools = [];
  let latestProviderOpts = null;
  let latestLanes = null;
  const historyMsgs = [];
  const entries = [];
  let lastCtx = 0;
  let lastTriggerLabel = 'Start';

  const processRec = rec => {
    if (!rec || typeof rec !== 'object') return;
    const p = rec.payload || {};
    const type = rec.payload_type;
    if ((type === 'runtime.session.metadata' || type === 'run.model.configured') && p.record && p.record.model_id) {
      model = p.record.model_id;
    }
    if (type === 'runtime.user_intent.accepted' && (!p.surface || p.surface === 'main')) {
      const blocks = Array.isArray(p.refill_blocks) ? p.refill_blocks : [];
      const txt = blocks.filter(b => b && b.kind === 'text').map(b => b.text).join('\n');
      if (txt.trim()) {
        lastTriggerLabel = 'User: ' + brief(txt, 60);
        historyMsgs.push({ role: 'user', content: txt });
      }
      return;
    }
    if (type !== 'runtime.session' || !p.event) return;
    const ev = p.event;
    if (ev.kind === 'model_request_configured') {
      if (typeof ev.base_instructions === 'string' && ev.base_instructions) baseInstructions = ev.base_instructions;
      if (Array.isArray(ev.run_context_messages) && ev.run_context_messages.length) {
        runContextMessages = [...ev.run_context_messages].sort((a, b) => Number(a.order || 0) - Number(b.order || 0));
      }
      if (ev.toolset && Array.isArray(ev.toolset.active_tools)) activeTools = ev.toolset.active_tools;
    } else if (ev.kind === 'provider_request_options_configured') {
      latestProviderOpts = ev;
    } else if (ev.kind === 'model_input_trace_recorded' && ev.bounded && Array.isArray(ev.bounded.aggregates)) {
      latestLanes = ev.bounded.aggregates.map(a => ({
        lane: (a.logical_lane && a.logical_lane.value) || 'lane',
        destination: (a.provider_wire_destination && a.provider_wire_destination.value) || '',
        source: (a.source && a.source.value) || '',
        bytes: Number(a.byte_count || 0),
        estTokens: estTokens(Number(a.byte_count || 0)),
      }));
    } else if (ev.kind === 'assistant_tool_calls_committed' && Array.isArray(ev.calls)) {
      historyMsgs.push({
        role: 'assistant',
        content: ev.calls.map(c => ({ type: 'tool_use', id: c.call_id || c.id || '', name: c.tool || c.name || 'tool', input: c.args || {} })),
      });
    } else if (ev.kind === 'tool_result_batch_committed' && Array.isArray(ev.results)) {
      lastTriggerLabel = 'Tool result';
      historyMsgs.push({
        role: 'user',
        content: ev.results.map(r => ({ type: 'tool_result', tool_use_id: r.call_id || '', content: String(r.text || '') })),
      });
    } else if (ev.kind === 'assistant_message_committed' && typeof ev.text === 'string' && ev.text.trim()) {
      historyMsgs.push({ role: 'assistant', content: ev.text });
    } else if (ev.kind === 'model_completed') {
      if (ev.model) model = ev.model;
      const u = normalizeUsage(ev.usage, { agentId: 'muse', modelId: model, prevContextTokens: lastCtx || null });
      if (u && u.contextTokens > 0) {
        entries.push({
          kind: 'call',
          id: `muse-${entries.length}`,
          model: model || 'Muse Code',
          ts: rec.timestamp || null,
          label: lastTriggerLabel,
          usage: u,
          lanes: latestLanes ? cloneJson(latestLanes) : null,
          providerOpts: latestProviderOpts ? cloneJson(latestProviderOpts) : null,
          historySnapshot: cloneJson(historyMsgs),
          response: { usage: ev.usage },
        });
        lastCtx = u.contextTokens;
      }
    }
  };

  for (const line of lines) {
    let d;
    try { d = JSON.parse(line); } catch { continue; }
    if (d.retained_frame && Array.isArray(d.children)) {
      for (const c of d.children) {
        try { processRec(JSON.parse(c.record_json)); } catch {}
      }
    } else {
      processRec(d);
    }
  }

  const contextWindow = inferModelContextWindow(model, 'muse');
  const result = {
    harness: 'muse',
    model: model || 'Muse Code',
    concreteModel: null,
    contextWindow,
    costUsd: 0,
    baseInstructions,
    runContextMessages,
    activeTools,
    entries,
    compactions: [],
    manifest: latestLanes ? { lanes: latestLanes, tools: activeTools } : (activeTools.length ? { tools: activeTools } : null),
  };
  cacheSet('muse:' + nativePath, sig, result);
  return result;
}

function buildMuseCallView(parsed, entryIdx) {
  const callEntries = parsed.entries.filter(e => e.kind === 'call');
  const safeIdx = Math.max(0, Math.min(callEntries.length - 1, entryIdx));
  const call = callEntries[safeIdx];
  const prevCall = safeIdx > 0 ? callEntries[safeIdx - 1] : null;
  if (!call) return null;

  const devMsgs = (parsed.runContextMessages || []).map(rc => ({
    role: rc.role || 'developer',
    id: rc.id,
    source: rc.source,
    content: rc.text || '',
  }));
  const messages = [...devMsgs, ...cloneJson(call.historySnapshot || [])];
  const payload = {
    model: call.model || parsed.model,
    ...(parsed.baseInstructions ? { instructions: parsed.baseInstructions } : {}),
    ...(parsed.activeTools.length ? { tools: parsed.activeTools } : {}),
    messages,
  };
  const http = {
    method: 'POST',
    url: 'https://api.muse.meta.com/v1/responses',
    apiFormat: 'muse-provider-wire',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer $MUSE_API_KEY',
    },
  };

  const sections = [];
  if (parsed.baseInstructions) {
    const clipB = clipInline(parsed.baseInstructions);
    sections.push({
      id: 'group:system',
      kind: 'system',
      role: 'system',
      label: 'Base Instructions (option:meta.instructions)',
      sublabel: brief(parsed.baseInstructions, 80),
      wirePath: ['instructions'],
      tokens: estTokens(parsed.baseInstructions),
      tokensExact: false,
      chars: parsed.baseInstructions.length,
      bytes: byteLen(parsed.baseInstructions),
      cacheState: 'cached',
      addedInCall: false,
      preview: brief(parsed.baseInstructions, 160),
      content: clipB.content,
      truncated: clipB.truncated,
      _fullText: parsed.baseInstructions,
      _wireSlice: parsed.baseInstructions,
      children: splitPromptSubsections(parsed.baseInstructions, 'sys:muse', ['instructions']),
    });
  }

  if (parsed.runContextMessages.length) {
    const rcKids = parsed.runContextMessages.map((rc, idx) => {
      const txt = String(rc.text || '');
      const clipR = clipInline(txt);
      return {
        id: `ctx:${idx}:${rc.id || idx}`,
        kind: 'context',
        role: rc.role || 'developer',
        label: rc.id || rc.source || `context_${idx}`,
        sublabel: `${rc.source || ''} · ${rc.lifecycle || 'session'} · order ${rc.order ?? idx}`,
        wirePath: ['messages', idx],
        tokens: estTokens(txt),
        tokensExact: false,
        chars: txt.length,
        bytes: byteLen(txt),
        cacheState: 'cached',
        addedInCall: false,
        preview: brief(txt, 140),
        content: clipR.content,
        truncated: clipR.truncated,
        _fullText: txt,
        _wireSlice: messages[idx],
        children: [],
      };
    });
    sections.push({
      id: 'group:context',
      kind: 'context',
      role: 'developer',
      label: `Run Context Blocks (${rcKids.length} developer msgs)`,
      sublabel: rcKids.map(k => k.label).slice(0, 6).join(', '),
      wirePath: ['messages'],
      tokens: rcKids.reduce((s, c) => s + c.tokens, 0),
      tokensExact: false,
      chars: rcKids.reduce((s, c) => s + c.chars, 0),
      bytes: rcKids.reduce((s, c) => s + c.bytes, 0),
      cacheState: 'cached',
      addedInCall: false,
      preview: rcKids.map(k => k.label).join(', '),
      content: '',
      truncated: false,
      _wireSlice: devMsgs,
      _groupOnly: true,
      children: rcKids,
    });
  }

  const prevHistLen = prevCall ? (prevCall.historySnapshot || []).length : 0;
  const histSections = (call.historySnapshot || []).map((m, i) => {
    const msgIdx = devMsgs.length + i;
    const addedInCall = prevCall ? i >= prevHistLen : true;
    return makeMessageSectionFromGeneric({
      msg: m,
      msgIdx,
      wirePathBase: ['messages', msgIdx],
      addedInCall,
      cacheState: addedInCall ? 'uncached' : 'cached',
      ts: call.ts,
    });
  });
  const museMsgGroup = makeTurnGroupedMessages(histSections, 'messages', call.historySnapshot, 'Conversation History');
  if (museMsgGroup) sections.push(museMsgGroup);

  const u = call.usage || null;
  const ctxTokens = (u && u.contextTokens) || sections.reduce((s, x) => s + x.tokens, 0);
  calibrateEstimatedTokens(sections, ctxTokens);
  const bd = buildBreakdown(u);
  const diffFromPrev = prevCall ? {
    prevIdx: safeIdx - 1,
    deltaTokens: u && prevCall.usage ? (u.contextTokens - prevCall.usage.contextTokens) : null,
    addedCount: histSections.filter(m => m.addedInCall).length,
    removedCount: 0,
    changedSystem: false,
    changedTools: false,
    compacted: false,
    cacheStatus: bd.cacheHitPct >= 75 ? 'hit' : bd.cacheRead > 0 ? 'partial' : 'cold',
    addedItems: histSections.filter(m => m.addedInCall).map(m => ({ id: m.id, kind: m.kind, label: m.label, tokens: m.tokens })),
  } : null;

  const fidelity = {
    level: 'reconstructed',
    badge: '◐ Reconstructed from Muse session',
    title: 'Assembled from Muse session.jsonl (base_instructions, developer run_context_messages & lane trace)',
    explanation: 'Muse logs exact base_instructions, all ordered developer context blocks, active tool names, and per-lane byte counts (option:meta.instructions, message.role:developer, message.role:user, request.tools).',
    requestDigest: null,
    digestVerified: false,
    omissions: ['Built-in tool JSON schemas are summarized by active tool names rather than full parameter schemas in session.jsonl.'],
  };

  return {
    callIdx: safeIdx,
    seq: safeIdx + 1,
    id: call.id,
    querySource: 'muse',
    model: call.model || parsed.model,
    ts: call.ts,
    contextTokens: ctxTokens,
    contextWindow: parsed.contextWindow,
    pctUsed: parsed.contextWindow > 0 && ctxTokens > 0 ? Math.min(100, Math.round((ctxTokens / parsed.contextWindow) * 100)) : null,
    breakdown: bd,
    wireFidelity: fidelity.level,
    fidelity,
    requestDigest: null,
    digestVerified: false,
    cacheBoundary: { cachedTokens: bd.cacheRead, cacheWriteTokens: 0, uncachedTokens: bd.inputNew, breakpoints: [] },
    diffFromPrev,
    sections,
    categoryTotals: computeCategoryTotals(sections),
    http,
    payload,
    response: call.response || null,
    availableFormats: [
      { id: 'native', label: 'Muse Provider Wire', description: 'Reconstructed Muse request with base_instructions & ordered developer context blocks' },
    ],
  };
}

// ============================================================================
// 6. MASTER NOTEBOOK FALLBACK (Guests, drafts, or unbound conversations)
// ============================================================================
function buildNotebookFallbackTrace(notebookNodes = [], { harness = '', modelId = '', modeKey = '', modeLabel = '', modeInstructions = '' } = {}) {
  const nodes = Array.isArray(notebookNodes) ? notebookNodes : [];
  const messages = [];
  const compactions = [];
  const attachedParts = [];
  const handoffs = [];
  let lastUsage = null;
  let totalCost = 0;

  for (const n of nodes) {
    if (!n) continue;
    if (n.kind === 'compact') {
      const sum = String(n.text || '');
      compactions.push({ idx: compactions.length + 1, source: 'chattering-compact', beforeTokens: lastUsage ? lastUsage.contextTokens : 0, afterTokens: 0, ts: n.createdAt || null, summary: sum });
      messages.length = 0;
      if (sum) messages.push({ role: 'user', content: [{ type: 'text', text: `<compaction_summary>\n${sum}\n</compaction_summary>` }] });
    } else if (n.kind === 'user') {
      const content = [];
      for (const p of n.parts || []) {
        if (!p || p.kind === 'image') continue;
        const pTxt = String(p.text || '');
        attachedParts.push({ kind: p.kind, label: p.label || p.path || p.kind, chars: pTxt.length, estTokens: estTokens(pTxt), nodeId: n.id, preview: brief(pTxt, 160) });
        if (pTxt) content.push({ type: 'text', text: `<attached_context label="${p.label || p.kind}">\n${pTxt}\n</attached_context>` });
      }
      if (n.text) content.push({ type: 'text', text: String(n.text) });
      if (content.length) messages.push({ role: 'user', content });
    } else if (n.kind === 'assistant' || n.kind === 'merge') {
      if (n.handoffReceipt && n.handoffReceipt.summary) {
        handoffs.push({
          nodeId: n.id,
          agentId: n.agentId || '',
          modelLabel: n.modelLabel || n.modelId || '',
          summary: n.handoffReceipt.summary,
          carriedTurns: n.handoffReceipt.carriedTurns || 0,
          carriedChars: n.handoffReceipt.carriedChars || 0,
          preview: n.handoffReceipt.preview || '',
        });
      }
      const blocks = [];
      for (const b of n.blocks || []) {
        if (!b) continue;
        if (b.kind === 'thinking' && b.text) blocks.push({ type: 'thinking', thinking: b.text });
        else if (b.kind === 'tool') blocks.push({ type: 'tool_use', id: b.callId || '', name: b.name || 'tool', input: b.args || {} });
        else if (b.kind === 'text' && b.text) blocks.push({ type: 'text', text: b.text });
      }
      if (!blocks.length && n.text) blocks.push({ type: 'text', text: String(n.text) });
      if (blocks.length) messages.push({ role: 'assistant', content: blocks });
      // Add tool outputs as user tool_result turn
      const toolResults = (n.blocks || []).filter(b => b && b.kind === 'tool' && b.output);
      if (toolResults.length) {
        messages.push({
          role: 'user',
          content: toolResults.map(b => ({ type: 'tool_result', tool_use_id: b.callId || '', content: String(b.output || ''), ...(b.isError ? { is_error: true } : {}) })),
        });
      }
      if (n.usage) {
        const u = normalizeUsage(n.usage, { agentId: n.agentId || harness, modelId: n.modelId || modelId });
        if (u) {
          if (u.cost > 0) totalCost += u.cost;
          if (u.contextTokens > 0 && !u.isCumulative) lastUsage = u;
        }
      }
    }
  }

  const payload = {
    model: modelId || harness || 'model',
    ...(modeInstructions ? { system: [{ type: 'text', text: modeInstructions }] } : {}),
    messages,
  };
  const sections = [];
  if (modeInstructions) {
    const clipM = clipInline(modeInstructions);
    sections.push({
      id: 'group:system',
      kind: 'system',
      role: 'system',
      label: `Prompt Mode: ${modeLabel || modeKey}`,
      sublabel: brief(modeInstructions, 80),
      wirePath: ['system', 0],
      tokens: estTokens(modeInstructions),
      tokensExact: false,
      chars: modeInstructions.length,
      bytes: byteLen(modeInstructions),
      cacheState: 'unknown',
      addedInCall: false,
      preview: brief(modeInstructions, 140),
      content: clipM.content,
      truncated: clipM.truncated,
      _fullText: modeInstructions,
      _wireSlice: payload.system[0],
      children: [],
    });
  }
  const msgSections = messages.map((m, idx) => makeMessageSectionFromGeneric({ msg: m, msgIdx: idx, wirePathBase: ['messages', idx] }));
  if (msgSections.length) {
    sections.push({
      id: 'group:messages',
      kind: 'user',
      role: 'messages',
      label: `Active Branch Messages (${msgSections.length})`,
      sublabel: 'MasterNotebook view',
      wirePath: ['messages'],
      tokens: msgSections.reduce((s, c) => s + c.tokens, 0),
      tokensExact: false,
      chars: msgSections.reduce((s, c) => s + c.chars, 0),
      bytes: byteLen(JSON.stringify(messages)),
      cacheState: 'unknown',
      addedInCall: false,
      preview: `${msgSections.length} messages`,
      content: '',
      truncated: false,
      _wireSlice: messages,
      _groupOnly: true,
      children: msgSections,
    });
  }
  const ctxWin = (lastUsage && lastUsage.contextWindow) || inferModelContextWindow(modelId, harness);
  const ctxTok = (lastUsage && lastUsage.contextTokens) || sections.reduce((s, x) => s + x.tokens, 0);
  const bd = buildBreakdown(lastUsage);
  const fidelity = {
    level: 'notebook_only',
    badge: '○ MasterNotebook view',
    title: 'Built from Chattering MasterNotebook (no native harness log accessible)',
    explanation: 'Showing the active conversation branch stored in Chattering’s MasterNotebook. Native harness system prompts and tool schemas are not present.',
    requestDigest: null,
    digestVerified: false,
    omissions: ['Harness base system prompt, built-in tool schemas, and raw provider request parameters are not in MasterNotebook.'],
  };

  return {
    meta: {
      harness: harness || 'v2',
      harnessLabel: harnessDisplayName(harness || 'v2'),
      model: modelId || harness || 'Conversation',
      concreteModel: null,
      provider: harness || '',
      api: 'messages',
      endpointUrl: '',
      contextWindow: ctxWin,
      maxOutput: null,
      costUsd: Math.round(totalCost * 1e6) / 1e6,
      nativeSessionPath: null,
      nativeSessionId: null,
      callCount: 1,
      selectedCallIdx: 0,
      wireFormats: [{ id: 'native', label: 'MasterNotebook JSON', description: 'Active conversation branch as JSON messages' }],
    },
    fidelity,
    calls: [{
      idx: 0,
      seq: 1,
      kind: 'call',
      id: 'nb-0',
      querySource: 'notebook',
      model: modelId || harness || 'Conversation',
      ts: nodes.length ? (nodes[nodes.length - 1].updatedAt || nodes[nodes.length - 1].createdAt || null) : null,
      label: 'Active branch',
      contextTokens: ctxTok,
      inputNew: bd.inputNew,
      cacheRead: bd.cacheRead,
      cacheWrite: bd.cacheWrite,
      output: bd.output,
      thinking: bd.thinking,
      delta: null,
      cacheHitPct: bd.cacheHitPct,
      hasWirePayload: true,
      wireFidelity: 'notebook_only',
    }],
    selectedCall: {
      callIdx: 0,
      seq: 1,
      id: 'nb-0',
      querySource: 'notebook',
      model: modelId || harness || 'Conversation',
      ts: null,
      contextTokens: ctxTok,
      contextWindow: ctxWin,
      pctUsed: ctxWin > 0 && ctxTok > 0 ? Math.min(100, Math.round((ctxTok / ctxWin) * 100)) : null,
      breakdown: bd,
      wireFidelity: 'notebook_only',
      fidelity,
      requestDigest: null,
      digestVerified: false,
      cacheBoundary: { cachedTokens: bd.cacheRead, cacheWriteTokens: bd.cacheWrite, uncachedTokens: bd.inputNew, breakpoints: [] },
      diffFromPrev: null,
      sections,
      categoryTotals: computeCategoryTotals(sections),
      http: { method: 'POST', url: 'https://api.anthropic.com/v1/messages', apiFormat: 'messages', headers: { 'content-type': 'application/json' } },
      payload,
      response: null,
      availableFormats: [{ id: 'native', label: 'MasterNotebook JSON', description: 'Active conversation branch as JSON messages' }],
    },
    compactions,
    manifest: null,
    attachedParts,
    handoffs,
  };
}

// ============================================================================
// UNIFIED ENTRYPOINTS
// ============================================================================
function extractNotebookOverlays(notebookNodes = []) {
  const attachedParts = [];
  const handoffs = [];
  for (const n of notebookNodes || []) {
    if (!n) continue;
    if (n.kind === 'user') {
      for (const p of n.parts || []) {
        if (!p || p.kind === 'image') continue;
        const pTxt = String(p.text || '');
        attachedParts.push({ kind: p.kind, label: p.label || p.path || p.kind, chars: pTxt.length, estTokens: estTokens(pTxt), nodeId: n.id, preview: brief(pTxt, 160) });
      }
    } else if ((n.kind === 'assistant' || n.kind === 'merge') && n.handoffReceipt && n.handoffReceipt.summary) {
      handoffs.push({
        nodeId: n.id,
        agentId: n.agentId || '',
        modelLabel: n.modelLabel || n.modelId || '',
        summary: n.handoffReceipt.summary,
        carriedTurns: n.handoffReceipt.carriedTurns || 0,
        carriedChars: n.handoffReceipt.carriedChars || 0,
        omissions: n.handoffReceipt.omissions || [],
        preview: n.handoffReceipt.preview || '',
      });
    }
  }
  return { attachedParts, handoffs };
}

function summarizeCallsForScrubber(entries, defaultFidelity) {
  const out = [];
  let callIdx = 0;
  let prevCtx = 0;
  for (const e of entries || []) {
    if (e.kind === 'compaction') {
      const cp = e.compaction || {};
      out.push({
        idx: null,
        seq: null,
        kind: 'compaction',
        label: e.label || 'Compacted',
        ts: e.ts || null,
        contextTokens: cp.afterTokens || 0,
        compaction: {
          beforeTokens: cp.beforeTokens || prevCtx || 0,
          afterTokens: cp.afterTokens || 0,
          summaryPreview: brief(cp.summary || '', 140),
          preservedUserCount: cp.preservedUserCount || 0,
        },
      });
      prevCtx = cp.afterTokens || 0;
      continue;
    }
    const u = e.usage || null;
    const ctx = u ? Number(u.contextTokens || 0) : 0;
    const bd = buildBreakdown(u);
    const delta = ctx > 0 && prevCtx > 0 ? ctx - prevCtx : (ctx > 0 ? ctx : null);
    out.push({
      idx: callIdx,
      seq: callIdx + 1,
      kind: 'call',
      id: e.id || `call-${callIdx}`,
      querySource: e.querySource || '',
      model: e.model || '',
      ts: e.ts || null,
      label: e.label || `Call #${callIdx + 1}`,
      contextTokens: ctx,
      inputNew: bd.inputNew,
      cacheRead: bd.cacheRead,
      cacheWrite: bd.cacheWrite,
      output: bd.output,
      thinking: bd.thinking,
      delta,
      cacheHitPct: bd.cacheHitPct,
      hasWirePayload: true,
      wireFidelity: e.digestVerified ? 'verified_wire' : defaultFidelity,
    });
    if (ctx > 0) prevCtx = ctx;
    callIdx++;
  }
  return out;
}

async function resolveTraceBundle({
  harness = '',
  nativeSessionId = '',
  nativeSessionPath = '',
  modelId = '',
  modeKey = '',
  modeLabel = '',
  modeInstructions = '',
  notebookNodes = [],
  callIdx = null,
  format = null,
  env = process.env,
} = {}) {
  const h = String(harness || '').toLowerCase();
  const overlays = extractNotebookOverlays(notebookNodes);

  let parsed = null;
  try {
    if (h === 'claude') parsed = await loadClaudeSessionTrace(nativeSessionPath, { modelId });
    else if (h === 'agy') parsed = loadAgySessionTrace(nativeSessionPath, { modelId, nativeSessionId, env });
    else if (h === 'pi') parsed = await loadPiSessionTrace(nativeSessionPath, { nativeSessionId, modelId, env });
    else if (h === 'codex') parsed = await loadCodexSessionTrace(nativeSessionPath, { modelId });
    else if (h === 'muse') parsed = await loadMuseSessionTrace(nativeSessionPath, { modelId });
  } catch {
    parsed = null;
  }

  const realCallCount = parsed ? parsed.entries.filter(e => e.kind === 'call').length : 0;
  if (!parsed || realCallCount === 0) {
    return buildNotebookFallbackTrace(notebookNodes, { harness: h, modelId, modeKey, modeLabel, modeInstructions });
  }

  const targetIdx = (callIdx != null && Number.isFinite(Number(callIdx)))
    ? Math.max(0, Math.min(realCallCount - 1, Number(callIdx)))
    : realCallCount - 1;

  let view = null;
  if (h === 'claude') view = buildClaudeCallView(parsed, targetIdx, format || 'native');
  else if (h === 'agy') view = buildAgyCallView(parsed, targetIdx, format || null, { env });
  else if (h === 'pi') view = buildPiCallView(parsed, targetIdx);
  else if (h === 'codex') view = buildCodexCallView(parsed, targetIdx);
  else if (h === 'muse') view = buildMuseCallView(parsed, targetIdx);

  if (!view) {
    return buildNotebookFallbackTrace(notebookNodes, { harness: h, modelId, modeKey, modeLabel, modeInstructions });
  }

  // Surface active Chattering prompt mode instructions only for reconstructed views;
  // verified_wire traces already show the exact verbatim bytes transmitted to the provider.
  if (view.wireFidelity !== 'verified_wire' && modeKey && modeInstructions && !findSectionById(view.sections, 'chattering:mode')) {
    const clipM = clipInline(modeInstructions);
    view.sections.unshift({
      id: 'chattering:mode',
      kind: 'injection',
      role: 'system',
      label: `Chattering mode: ${modeLabel || modeKey}`,
      sublabel: brief(modeInstructions, 80),
      wirePath: null,
      tokens: estTokens(modeInstructions),
      tokensExact: false,
      chars: modeInstructions.length,
      bytes: byteLen(modeInstructions),
      cacheState: 'unknown',
      addedInCall: false,
      preview: brief(modeInstructions, 140),
      content: clipM.content,
      truncated: clipM.truncated,
      _fullText: modeInstructions,
      _wireSlice: { modeKey, modeLabel, instructions: modeInstructions },
      children: [],
    });
  }

  const scrubberCalls = summarizeCallsForScrubber(parsed.entries, view.wireFidelity);

  return {
    meta: {
      harness: h,
      harnessLabel: harnessDisplayName(h),
      model: parsed.model,
      concreteModel: parsed.concreteModel || null,
      provider: parsed.provider || h,
      api: view.http.apiFormat,
      endpointUrl: view.http.url,
      contextWindow: parsed.contextWindow,
      maxOutput: parsed.maxOutput || null,
      costUsd: parsed.costUsd || 0,
      nativeSessionPath: nativeSessionPath || null,
      nativeSessionId: nativeSessionId || null,
      callCount: realCallCount,
      selectedCallIdx: view.callIdx,
      wireFormats: view.availableFormats,
    },
    fidelity: view.fidelity,
    calls: scrubberCalls,
    selectedCall: view,
    compactions: parsed.compactions || [],
    manifest: parsed.manifest || null,
    attachedParts: overlays.attachedParts,
    handoffs: overlays.handoffs,
  };
}

async function inspectConversationTrace(spec = {}) {
  const bundle = await resolveTraceBundle(spec);
  const sc = bundle.selectedCall;
  return {
    meta: bundle.meta,
    fidelity: bundle.fidelity,
    calls: bundle.calls,
    selectedCall: {
      idx: sc.callIdx,
      seq: sc.seq,
      id: sc.id,
      querySource: sc.querySource,
      model: sc.model,
      ts: sc.ts,
      contextTokens: sc.contextTokens,
      contextWindow: sc.contextWindow,
      pctUsed: sc.pctUsed,
      breakdown: sc.breakdown,
      wireFidelity: sc.wireFidelity,
      requestDigest: sc.requestDigest,
      digestVerified: sc.digestVerified,
      cacheBoundary: sc.cacheBoundary,
      diffFromPrev: sc.diffFromPrev,
      categoryTotals: sc.categoryTotals,
      sections: stripInternalFields(sc.sections),
      response: sc.response,
    },
    compactions: bundle.compactions,
    manifest: bundle.manifest,
    attachedParts: bundle.attachedParts,
    handoffs: bundle.handoffs,
  };
}

async function inspectConversationTraceWire(spec = {}) {
  const bundle = await resolveTraceBundle(spec);
  const sc = bundle.selectedCall;

  // Single-section untruncated zoom fetch
  if (spec.sectionId) {
    const found = findSectionById(sc.sections, String(spec.sectionId));
    if (!found) {
      throw Object.assign(new Error(`Trace section not found: ${spec.sectionId}`), { status: 404 });
    }
    const text = found._fullText !== undefined ? found._fullText : (found.content || '');
    const wireSlice = found._wireSlice !== undefined
      ? found._wireSlice
      : (found.wirePath ? getAtPath(sc.payload, found.wirePath) : null);
    return {
      sectionId: found.id,
      label: found.label,
      sublabel: found.sublabel || '',
      kind: found.kind,
      role: found.role || '',
      wirePath: found.wirePath || null,
      tokens: found.tokens,
      tokensExact: Boolean(found.tokensExact),
      chars: text.length,
      bytes: byteLen(text),
      text,
      wireSlice,
      truncated: false,
    };
  }

  const fmt = spec.format || (sc.availableFormats && sc.availableFormats[0] && sc.availableFormats[0].id) || 'native';
  const safeStem = String(bundle.meta.harness || 'trace').replace(/[^a-z0-9_-]/gi, '') + `-call-${sc.seq}.json`;
  const httpRaw = buildHttpEnvelope({
    method: sc.http.method,
    url: sc.http.url,
    headers: sc.http.headers,
    payload: sc.payload,
  });
  const { curl, curlFileCmd } = buildCurlCommands({
    url: sc.http.url,
    headers: sc.http.headers,
    payload: sc.payload,
    filename: safeStem,
  });

  return {
    callIdx: sc.callIdx,
    seq: sc.seq,
    format: fmt,
    availableFormats: sc.availableFormats,
    fidelity: sc.fidelity,
    http: sc.http,
    payload: sc.payload,
    response: sc.response,
    wireIndex: buildWireIndex(sc.sections),
    httpRaw,
    curl,
    curlFileCmd,
    filename: safeStem,
  };
}

module.exports = {
  inspectConversationTrace,
  inspectConversationTraceWire,
  buildAgyGeminiRestPayload,
  buildAgyCallView,
  canonJson,
  sha256Canon,
  redactHeaders,
  buildHttpEnvelope,
  buildCurlCommands,
};
