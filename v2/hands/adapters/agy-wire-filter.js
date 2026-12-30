'use strict';
// Wire-level system-prompt & tool filter for Antigravity (`agy`).
//
// Antigravity CLI has no `--system-prompt` or `--disallowedTools` flag: its
// 15 KB system prompt and built-in `invoke_subagent` / `define_subagent` /
// `manage_subagents` tools are compiled into the binary. Built-in subagents
// run inside the one-shot `agy -p=` process, blocking the parent turn until
// every child finishes and dying whenever the turn ends or is interrupted.
//
// When `mitmdump` and a local interception CA (lm15-gateway's) are present on
// the machine (and `CHATTERING_AGY_WIRE_FILTER` is not `'0'`), this module
// lazily runs ONE shared loopback `mitmdump` proxy
// per worker process (0 ms startup overhead after the first turn), chaining
// upstream to `lm15-gateway` when present so gateway capture stays intact.
//
// Each turn registers a per-run JSON spec keyed by its `Proxy-Authorization`
// username (`http://run_<id>@127.0.0.1:<port>`), so concurrent `agy` runs with
// different prompt modes never interfere. On machines without `mitmdump` or a
// CA, `acquireTurnFilter()` returns `null` and `agy.js` falls back
// transparently to Chattering's `PreInvocation` hook (`agy-mode-hook.js`).
//
// Trust: the interception CA is NOT in the system trust store. `agy` only
// trusts it because each turn gets `SSL_CERT_FILE` pointing at a bundle of the
// system roots plus that CA (the same thing `lm15-gateway intercept run` does
// for the wrapper we bypass). Upstream, mitmdump verifies against that same
// bundle (never `ssl_insecure`). Before first use the daemon proves the whole
// chain with a real TLS handshake through itself; if that fails, or a turn
// still hits a TLS error, the filter is disabled for the worker's lifetime and
// turns fall back to the hook.

const tls = require('node:tls');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const STRIPPED_AGY_SUBAGENT_TOOLS = new Set([
  'invoke_subagent',
  'define_subagent',
  'manage_subagents',
]);

const CTX_ID_RE = /^ctx_[a-f0-9]{12,32}$/;
const AGY_SESSION_ID_RE = /^[a-zA-Z0-9_-]{8,128}$/;
const CTX_SENTINEL_RE = /<!--\s*chattering-ctx:(ctx_[a-f0-9]{12,32})\s*-->[\s\S]*?<!--\s*\/chattering-ctx:\1\s*-->|<!--\s*chattering-ctx:(ctx_[a-f0-9]{12,32})\s*-->/g;
const HYDRATION_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const HYDRATION_MAX_TOTAL_BYTES = 512 * 1024 * 1024;
const HYDRATION_PRUNE_INTERVAL_MS = 10 * 60 * 1000;
let lastHydrationPruneAt = 0;
let lastWireTracePruneAt = 0;

function hydrationDirFor(cacheRoot) {
  const base = cacheRoot || os.tmpdir();
  return path.join(base, 'chattering-v2-agy-ctx');
}

function wireTraceDirFor(cacheRoot) {
  const base = cacheRoot || os.tmpdir();
  return path.join(base, 'chattering-v2-agy-traces');
}

function wireTracePathFor(cacheRoot, nativeSessionId) {
  const sid = String(nativeSessionId || '').trim();
  if (!sid || !AGY_SESSION_ID_RE.test(sid)) return null;
  return path.join(wireTraceDirFor(cacheRoot), `${sid}-wire-trace.jsonl`);
}

function pruneWireTraceDir(traceDir, { force = false } = {}) {
  const now = Date.now();
  if (!force && now - lastWireTracePruneAt < HYDRATION_PRUNE_INTERVAL_MS) return;
  lastWireTracePruneAt = now;
  try {
    if (!traceDir || !fs.existsSync(traceDir)) return;
    const entries = [];
    let totalBytes = 0;
    for (const e of fs.readdirSync(traceDir, { withFileTypes: true })) {
      if (!e.isFile() || !e.name.endsWith('-wire-trace.jsonl')) continue;
      const full = path.join(traceDir, e.name);
      try {
        const st = fs.statSync(full);
        if (now - st.mtimeMs > HYDRATION_MAX_AGE_MS) {
          fs.unlinkSync(full);
          continue;
        }
        entries.push({ full, mtimeMs: st.mtimeMs, size: st.size });
        totalBytes += st.size;
      } catch {}
    }
    if (totalBytes > HYDRATION_MAX_TOTAL_BYTES) {
      entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const e of entries) {
        if (totalBytes <= Math.floor(HYDRATION_MAX_TOTAL_BYTES * 0.8)) break;
        try {
          fs.unlinkSync(e.full);
          totalBytes -= e.size;
        } catch {}
      }
    }
  } catch {}
}

function formatContextSentinel(ctxId, manifestText = '') {
  const safeId = String(ctxId || '').trim();
  const cleanManifest = String(manifestText || '').replace(/-->/g, '--\u200B>').trim();
  return cleanManifest
    ? `<!-- chattering-ctx:${safeId} -->${cleanManifest}<!-- /chattering-ctx:${safeId} -->`
    : `<!-- chattering-ctx:${safeId} -->`;
}

function extractContextSentinelIds(text) {
  const ids = [];
  const str = String(text || '');
  if (!str.includes('chattering-ctx:')) return ids;
  const re = new RegExp(CTX_SENTINEL_RE.source, 'g');
  let m;
  while ((m = re.exec(str)) !== null) {
    const id = m[1] || m[2];
    if (id && CTX_ID_RE.test(id) && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

function stripContextSentinelsFromText(text, targetIds = null) {
  const raw = String(text || '');
  const re = new RegExp(CTX_SENTINEL_RE.source, 'g');
  let cleaned = raw.replace(re, (full, g1, g2) => {
    const id = g1 || g2;
    if (targetIds && !targetIds.has(id)) return full;
    return '';
  });
  cleaned = cleaned.replace(/(<USER_REQUEST>)\s*\n+/g, '$1\n');
  cleaned = cleaned.replace(/<USER_REQUEST>\s*<\/USER_REQUEST>/g, '<USER_REQUEST>\n(See attached context above.)\n</USER_REQUEST>');
  cleaned = cleaned.replace(/^\s+/, '');
  if (!cleaned.trim()) return '(See attached context above.)';
  return cleaned;
}

function pruneHydrationDir(ctxDir, { force = false } = {}) {
  const now = Date.now();
  if (!force && now - lastHydrationPruneAt < HYDRATION_PRUNE_INTERVAL_MS) return;
  lastHydrationPruneAt = now;
  try {
    if (!fs.existsSync(ctxDir)) return;
    const entries = [];
    let totalBytes = 0;
    for (const e of fs.readdirSync(ctxDir, { withFileTypes: true })) {
      if (!e.isFile() || !e.name.endsWith('.json')) continue;
      const full = path.join(ctxDir, e.name);
      try {
        const st = fs.statSync(full);
        if (now - st.mtimeMs > HYDRATION_MAX_AGE_MS) {
          fs.unlinkSync(full);
          continue;
        }
        entries.push({ full, mtimeMs: st.mtimeMs, size: st.size });
        totalBytes += st.size;
      } catch {}
    }
    if (totalBytes > HYDRATION_MAX_TOTAL_BYTES) {
      entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const e of entries) {
        if (totalBytes <= Math.floor(HYDRATION_MAX_TOTAL_BYTES * 0.8)) break;
        try {
          fs.unlinkSync(e.full);
          totalBytes -= e.size;
        } catch {}
      }
    }
  } catch {}
}

function saveHydrationPayload({
  cacheRoot,
  convId = '',
  prefixContents = [],
  contextParts = [],
  inlineImages = [],
  manifest = '',
  meta = null,
} = {}) {
  const ctxDir = hydrationDirFor(cacheRoot);
  fs.mkdirSync(ctxDir, { recursive: true, mode: 0o700 });
  const ctxId = 'ctx_' + crypto.randomBytes(8).toString('hex');
  const filePath = path.join(ctxDir, `${ctxId}.json`);
  const record = {
    v: 1,
    ctxId,
    convId: String(convId || ''),
    createdAt: new Date().toISOString(),
    prefixContents: Array.isArray(prefixContents) ? prefixContents : [],
    contextParts: Array.isArray(contextParts) ? contextParts : [],
    inlineImages: Array.isArray(inlineImages) ? inlineImages : [],
    ...(meta && typeof meta === 'object' ? { meta } : {}),
  };
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(record), { mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
  pruneHydrationDir(ctxDir);
  return {
    ctxId,
    ctxDir,
    filePath,
    sentinel: formatContextSentinel(ctxId, manifest),
  };
}

function loadHydrationPayload(ctxDir, ctxId, { expectedConvId = null, allowedCtxIds = null } = {}) {
  if (!ctxDir || !ctxId || !CTX_ID_RE.test(String(ctxId))) return null;
  const filePath = path.join(ctxDir, `${ctxId}.json`);
  if (!fs.existsSync(filePath)) return null;
  try {
    const rec = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!rec || typeof rec !== 'object') return null;
    const allowSet = allowedCtxIds instanceof Set
      ? allowedCtxIds
      : (Array.isArray(allowedCtxIds) ? new Set(allowedCtxIds) : null);
    const explicitOk = Boolean(allowSet && allowSet.has(ctxId));
    const convOk = Boolean(expectedConvId && rec.convId && String(rec.convId) === String(expectedConvId));
    if (expectedConvId !== null || allowSet !== null) {
      if (!explicitOk && !convOk) return null;
    }
    return rec;
  } catch {
    return null;
  }
}

const COMPACTION_SUMMARY_RE = /^\s*(?:<CONTEXT_SUMMARY>(?:\s|$)|#\s*Resuming from a compaction\b)/;
const COMPACTION_USER_REQUESTS_RE = /^#\s+User Requests\b/m;
const PROJECT_MEMORY_TAG_RE = /^\s*<project_memory\b/i;
const EARLIER_USER_MSGS_TAG_RE = /^\s*<earlier_user_messages\b/i;
const B64_CLEAN_RE = /^[A-Za-z0-9+/_-]+={0,2}$/;
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAGIC_CHECKED_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
  'image/bmp',
  'image/x-ms-bmp',
  'image/heic',
  'image/heif',
  'image/avif',
  'application/pdf',
  'audio/wav',
  'audio/x-wav',
  'audio/ogg',
  'video/ogg',
  'audio/flac',
  'video/mp4',
  'audio/mp4',
]);
const SWAPPABLE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/gif',
  'image/webp',
  'image/bmp',
  'image/x-ms-bmp',
  'image/heic',
  'image/heif',
  'image/avif',
]);

function formatByteCount(n) {
  return String(Math.max(0, Math.floor(Number(n) || 0))).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

function isCompactionSummaryParts(parts) {
  if (!Array.isArray(parts)) return false;
  return parts.some(p => p && typeof p === 'object' && typeof p.text === 'string' && COMPACTION_SUMMARY_RE.test(p.text));
}

function hasCompactionUserRequests(parts) {
  if (!Array.isArray(parts)) return false;
  return parts.some(p => p && typeof p === 'object' && typeof p.text === 'string' && COMPACTION_USER_REQUESTS_RE.test(p.text));
}

function classifyContextPartKind(cp) {
  if (!cp || typeof cp !== 'object') return null;
  const k = String(cp.kind || '').trim().toLowerCase();
  const txt = typeof cp.text === 'string' ? cp.text : '';
  if (k === 'project-memory' || PROJECT_MEMORY_TAG_RE.test(txt)) return 'project-memory';
  if (k === 'earlier-user-messages' || EARLIER_USER_MSGS_TAG_RE.test(txt)) return 'earlier-user-messages';
  return null;
}

function sniffBinaryMagic(buf, totalBytes) {
  if (!Buffer.isBuffer(buf) || !buf.length) return null;
  if (totalBytes >= 24 && buf.length >= 16 && buf.subarray(0, 8).equals(PNG_SIG) && buf.subarray(12, 16).toString('ascii') === 'IHDR') {
    return 'image/png';
  }
  if (totalBytes >= 4 && buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (totalBytes >= 6 && buf.length >= 6) {
    const h6 = buf.subarray(0, 6).toString('ascii');
    if (h6 === 'GIF87a' || h6 === 'GIF89a') return 'image/gif';
  }
  if (totalBytes >= 12 && buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF') {
    const fourcc = buf.subarray(8, 12).toString('ascii');
    if (fourcc === 'WEBP') return 'image/webp';
    if (fourcc === 'WAVE') return 'audio/wav';
  }
  if (totalBytes >= 14 && buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) {
    return 'image/bmp';
  }
  if (totalBytes >= 12 && buf.length >= 8 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    return 'iso-bmff';
  }
  if (totalBytes >= 4 && buf.length >= 4) {
    const h4 = buf.subarray(0, 4).toString('ascii');
    if (h4 === 'OggS') return 'audio/ogg';
    if (h4 === 'fLaC') return 'audio/flac';
  }
  if (totalBytes >= 8 && buf.subarray(0, Math.min(buf.length, 1024)).indexOf(Buffer.from('%PDF-')) >= 0) {
    return 'application/pdf';
  }
  return null;
}

function printableTextPrefix(buf, maxChars = 140) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return '';
  const sample = buf.subarray(0, Math.min(buf.length, 200));
  let printable = 0;
  for (let i = 0; i < sample.length; i++) {
    const b = sample[i];
    if ((b >= 0x20 && b <= 0x7e) || b === 0x09 || b === 0x0a || b === 0x0d) printable++;
  }
  if (printable / sample.length < 0.8) return '';
  const txt = sample.toString('utf8').replace(/\s+/g, ' ').trim();
  if (!txt) return '';
  return txt.length > maxChars ? txt.slice(0, maxChars - 1) + '…' : txt;
}

// Validate a base64 `inlineData` payload before it reaches Gemini.
// Detects empty/corrupt base64, mismatched image extensions (fixes mimeType when
// bytes are a valid image of another format), and corrupt binary headers (such as
// `adb exec-out screencap -p` prepending a stderr warning before `\x89PNG`).
// Mirrored 1-for-1 in the Python mitmproxy addon.
function inspectInlineMedia(mimeType, dataB64) {
  const rawMime = String(mimeType || '').trim();
  const normMime = rawMime.split(';', 1)[0].trim().toLowerCase();
  const mimeLabel = normMime || 'application/octet-stream';
  if (typeof dataB64 !== 'string') {
    return {
      status: 'invalid',
      mimeType: mimeLabel,
      totalBytes: 0,
      note: `[Chattering wire guard: omitted invalid ${mimeLabel} payload (0 bytes) to prevent HTTP 400 — media data is missing or not a string.]`,
    };
  }
  const cleaned = dataB64.replace(/\s+/g, '');
  if (!cleaned || cleaned.length % 4 === 1 || !B64_CLEAN_RE.test(cleaned)) {
    return {
      status: 'invalid',
      mimeType: mimeLabel,
      totalBytes: 0,
      note: `[Chattering wire guard: omitted invalid ${mimeLabel} payload (0 bytes) to prevent HTTP 400 — base64 data is empty or malformed.]`,
    };
  }
  const normalized = cleaned.replace(/-/g, '+').replace(/_/g, '/');
  const rem = normalized.length % 4;
  const padded = rem === 0 ? normalized : normalized + '='.repeat(4 - rem);
  const padChars = padded.endsWith('==') ? 2 : (padded.endsWith('=') ? 1 : 0);
  const totalBytes = Math.floor((padded.length * 3) / 4) - padChars;
  const prefixB64 = padded.length <= 4096 ? padded : padded.slice(0, 4096);
  const prefix = Buffer.from(prefixB64, 'base64');
  if (totalBytes <= 0 || prefix.length === 0) {
    return {
      status: 'invalid',
      mimeType: mimeLabel,
      totalBytes: 0,
      note: `[Chattering wire guard: omitted invalid ${mimeLabel} payload (0 bytes) to prevent HTTP 400 — decoded media is empty.]`,
    };
  }

  if (!MAGIC_CHECKED_MIMES.has(normMime)) {
    return { status: 'ok', mimeType: rawMime || mimeLabel, totalBytes };
  }

  const sniffed = sniffBinaryMagic(prefix, totalBytes);
  const expectedMatch =
    (normMime === 'image/png' && sniffed === 'image/png') ||
    ((normMime === 'image/jpeg' || normMime === 'image/jpg') && sniffed === 'image/jpeg') ||
    (normMime === 'image/gif' && sniffed === 'image/gif') ||
    (normMime === 'image/webp' && sniffed === 'image/webp') ||
    ((normMime === 'image/bmp' || normMime === 'image/x-ms-bmp') && sniffed === 'image/bmp') ||
    (normMime === 'application/pdf' && sniffed === 'application/pdf') ||
    ((normMime === 'audio/wav' || normMime === 'audio/x-wav') && sniffed === 'audio/wav') ||
    ((normMime === 'audio/ogg' || normMime === 'video/ogg') && sniffed === 'audio/ogg') ||
    (normMime === 'audio/flac' && sniffed === 'audio/flac') ||
    ((normMime === 'image/heic' || normMime === 'image/heif' || normMime === 'image/avif' || normMime === 'video/mp4' || normMime === 'audio/mp4') && sniffed === 'iso-bmff');

  if (expectedMatch) {
    if (normMime === 'image/jpg') {
      return { status: 'fix_mime', mimeType: 'image/jpeg', totalBytes };
    }
    return { status: 'ok', mimeType: rawMime || normMime, totalBytes };
  }

  if (
    SWAPPABLE_IMAGE_MIMES.has(normMime) &&
    (sniffed === 'image/png' || sniffed === 'image/jpeg' || sniffed === 'image/gif' || sniffed === 'image/webp' || sniffed === 'image/bmp')
  ) {
    return { status: 'fix_mime', mimeType: sniffed, totalBytes };
  }

  const textHead = printableTextPrefix(prefix);
  const pngOff = normMime === 'image/png' ? prefix.indexOf(PNG_SIG) : -1;
  const embeddedHint = pngOff > 0
    ? ` (valid PNG header appears at byte offset ${pngOff} — stderr or text was likely prepended to the file)`
    : '';
  const detail = textHead
    ? `expected valid ${normMime} header, but starts with text: "${textHead}"${embeddedHint}`
    : `file header does not match ${normMime}${embeddedHint}`;
  return {
    status: 'invalid',
    mimeType: normMime,
    totalBytes,
    note: `[Chattering wire guard: omitted invalid ${normMime} payload (${formatByteCount(totalBytes)} bytes) to prevent HTTP 400 — ${detail}.]`,
  };
}

function appendWireGuardNoteToFunctionResponse(fr, note) {
  if (!fr || typeof fr !== 'object' || !note) return;
  if (!fr.response || typeof fr.response !== 'object' || Array.isArray(fr.response)) {
    fr.response = { output: note };
    return;
  }
  if (typeof fr.response.output === 'string') {
    fr.response.output = fr.response.output ? `${fr.response.output}\n\n${note}` : note;
  } else if (typeof fr.response.wire_guard_warning === 'string' && fr.response.wire_guard_warning) {
    fr.response.wire_guard_warning = `${fr.response.wire_guard_warning}\n\n${note}`;
  } else {
    fr.response.wire_guard_warning = note;
  }
}

// Sanitize malformed `inlineData` / `inline_data` payloads across all Gemini
// `contents[]` (both top-level user/model parts and `functionResponse.parts[]`)
// so a single corrupt file can never trigger an unrecoverable HTTP 400.
// Mirrored 1-for-1 in the Python mitmproxy addon.
function sanitizeAgyContentsMedia(contents) {
  if (!Array.isArray(contents)) {
    return { changed: false, contents: Array.isArray(contents) ? contents : [], actions: [] };
  }
  let changed = false;
  const actions = [];
  const nextContents = [];

  for (let ci = 0; ci < contents.length; ci++) {
    const c = contents[ci];
    if (!c || typeof c !== 'object' || !Array.isArray(c.parts)) {
      nextContents.push(c);
      continue;
    }
    let itemChanged = false;
    const nextParts = [];

    for (let pi = 0; pi < c.parts.length; pi++) {
      const p = c.parts[pi];
      if (!p || typeof p !== 'object') {
        nextParts.push(p);
        continue;
      }

      // 1. Direct `inlineData` / `inline_data` part
      const inlineKey = (p.inlineData && typeof p.inlineData === 'object')
        ? 'inlineData'
        : ((p.inline_data && typeof p.inline_data === 'object') ? 'inline_data' : null);
      if (inlineKey) {
        const d = p[inlineKey];
        const mimeKey = Object.hasOwn(d, 'mimeType') ? 'mimeType' : (Object.hasOwn(d, 'mime_type') ? 'mime_type' : 'mimeType');
        const check = inspectInlineMedia(d[mimeKey], d.data);
        if (check.status === 'fix_mime') {
          itemChanged = true;
          changed = true;
          actions.push({ where: 'part', contentIdx: ci, partIdx: pi, action: 'fix_mime', from: d[mimeKey], to: check.mimeType });
          nextParts.push({ ...p, [inlineKey]: { ...d, [mimeKey]: check.mimeType } });
          continue;
        }
        if (check.status === 'invalid') {
          itemChanged = true;
          changed = true;
          actions.push({ where: 'part', contentIdx: ci, partIdx: pi, action: 'omitted', mimeType: check.mimeType, totalBytes: check.totalBytes, note: check.note });
          nextParts.push({ text: check.note });
          continue;
        }
        nextParts.push(p);
        continue;
      }

      // 2. Multimodal `functionResponse.parts[]` / `function_response.parts[]` (e.g. `read_file` on images)
      const frKey = (p.functionResponse && typeof p.functionResponse === 'object')
        ? 'functionResponse'
        : ((p.function_response && typeof p.function_response === 'object') ? 'function_response' : null);
      if (frKey && Array.isArray(p[frKey].parts) && p[frKey].parts.length > 0) {
        const fr = p[frKey];
        let frChanged = false;
        const keptFrParts = [];
        const notes = [];
        for (let fi = 0; fi < fr.parts.length; fi++) {
          const fp = fr.parts[fi];
          if (!fp || typeof fp !== 'object') {
            keptFrParts.push(fp);
            continue;
          }
          const fInlineKey = (fp.inlineData && typeof fp.inlineData === 'object')
            ? 'inlineData'
            : ((fp.inline_data && typeof fp.inline_data === 'object') ? 'inline_data' : null);
          if (!fInlineKey) {
            keptFrParts.push(fp);
            continue;
          }
          const fd = fp[fInlineKey];
          const fMimeKey = Object.hasOwn(fd, 'mimeType') ? 'mimeType' : (Object.hasOwn(fd, 'mime_type') ? 'mime_type' : 'mimeType');
          const check = inspectInlineMedia(fd[fMimeKey], fd.data);
          if (check.status === 'fix_mime') {
            frChanged = true;
            actions.push({ where: 'functionResponse', contentIdx: ci, partIdx: pi, frPartIdx: fi, tool: fr.name || '', action: 'fix_mime', from: fd[fMimeKey], to: check.mimeType });
            keptFrParts.push({ ...fp, [fInlineKey]: { ...fd, [fMimeKey]: check.mimeType } });
          } else if (check.status === 'invalid') {
            frChanged = true;
            notes.push(check.note);
            actions.push({ where: 'functionResponse', contentIdx: ci, partIdx: pi, frPartIdx: fi, tool: fr.name || '', action: 'omitted', mimeType: check.mimeType, totalBytes: check.totalBytes, note: check.note });
          } else {
            keptFrParts.push(fp);
          }
        }
        if (frChanged) {
          itemChanged = true;
          changed = true;
          const nextFr = {
            ...fr,
            ...(fr.response && typeof fr.response === 'object' && !Array.isArray(fr.response) ? { response: { ...fr.response } } : {}),
          };
          if (keptFrParts.length > 0) {
            nextFr.parts = keptFrParts;
          } else {
            delete nextFr.parts;
          }
          if (notes.length) {
            appendWireGuardNoteToFunctionResponse(nextFr, notes.join('\n\n'));
          }
          nextParts.push({ ...p, [frKey]: nextFr });
          continue;
        }
      }

      nextParts.push(p);
    }

    nextContents.push(itemChanged ? { ...c, parts: nextParts } : c);
  }

  return { changed, contents: changed ? nextContents : contents, actions };
}

// Shared two-pass hydration planner used by both `hydrateAgyContents` (wire
// proxy mirror) and Trace Studio (`trace-engine.js`).
// Guarantees:
// 1. Pre-compaction `prefixContents` are NEVER re-spliced into a `<CONTEXT_SUMMARY>`
//    compaction checkpoint (otherwise compaction cannot reclaim handoff turns).
// 2. `<project_memory>` appears AT MOST ONCE across the entire request:
//    - If unchanged across multiple sentinels/turns, keeps the EARLIEST occurrence
//      so Gemini's prefix prompt cache stays hot across post-compaction turns.
//    - If updated, keeps only the earliest occurrence of the latest snapshot.
// 3. `<earlier_user_messages>` is omitted inside `<CONTEXT_SUMMARY>` when
//    Antigravity's own `# User Requests` section is already present, and never
//    duplicated within an entry or across identical blocks.
function planAgyHydration(entries, loadCtx) {
  const safeEntries = Array.isArray(entries) ? entries : [];
  const seenIds = new Set();
  const hydratedIds = [];
  const missingIds = [];
  const rawPlans = new Map();
  const memOccurrences = [];

  for (let ei = 0; ei < safeEntries.length; ei++) {
    const entry = safeEntries[ei];
    if (!entry || !entry.isUser || !Array.isArray(entry.parts)) continue;
    const matchedIds = [];
    for (const p of entry.parts) {
      if (!p || typeof p !== 'object' || typeof p.text !== 'string') continue;
      for (const id of extractContextSentinelIds(p.text)) {
        if (!seenIds.has(id) && !matchedIds.includes(id)) matchedIds.push(id);
      }
    }
    if (!matchedIds.length) continue;

    const loaded = [];
    const loadedIdSet = new Set();
    for (const id of matchedIds) {
      const rec = loadCtx(id);
      if (rec && typeof rec === 'object') {
        loaded.push(rec);
        loadedIdSet.add(id);
        seenIds.add(id);
        hydratedIds.push(id);
      } else if (!missingIds.includes(id)) {
        missingIds.push(id);
      }
    }
    if (!loaded.length) continue;

    const isCompactionSummary = isCompactionSummaryParts(entry.parts);
    const hasUserRequests = isCompactionSummary && hasCompactionUserRequests(entry.parts);
    rawPlans.set(ei, { loaded, loadedIdSet, isCompactionSummary, hasUserRequests });

    for (let ri = 0; ri < loaded.length; ri++) {
      const rec = loaded[ri];
      if (!Array.isArray(rec.contextParts)) continue;
      for (let pi = 0; pi < rec.contextParts.length; pi++) {
        const cp = rec.contextParts[pi];
        if (!cp || typeof cp !== 'object' || typeof cp.text !== 'string' || !cp.text) continue;
        if (classifyContextPartKind(cp) === 'project-memory') {
          memOccurrences.push({ key: `${ei}:${ri}:${pi}`, text: cp.text.trim() });
        }
      }
    }
  }

  let winningMemKey = null;
  if (memOccurrences.length > 0) {
    const latestMemText = memOccurrences[memOccurrences.length - 1].text;
    const earliestLatest = memOccurrences.find(occ => occ.text === latestMemText);
    winningMemKey = earliestLatest ? earliestLatest.key : memOccurrences[memOccurrences.length - 1].key;
  }

  const byEntry = new Map();
  const seenEarlierUserTexts = new Set();

  for (let ei = 0; ei < safeEntries.length; ei++) {
    const plan = rawPlans.get(ei);
    if (!plan) continue;
    const { loaded, loadedIdSet, isCompactionSummary, hasUserRequests } = plan;

    const prefixItems = [];
    if (!isCompactionSummary) {
      for (const rec of loaded) {
        if (Array.isArray(rec.prefixContents)) {
          for (const pre of rec.prefixContents) {
            if (pre && typeof pre === 'object') prefixItems.push(pre);
          }
        }
      }
    }

    let latestEarlierKeyInEntry = null;
    if (!(isCompactionSummary && hasUserRequests)) {
      for (let ri = 0; ri < loaded.length; ri++) {
        const rec = loaded[ri];
        if (!Array.isArray(rec.contextParts)) continue;
        for (let pi = 0; pi < rec.contextParts.length; pi++) {
          const cp = rec.contextParts[pi];
          if (!cp || typeof cp !== 'object' || typeof cp.text !== 'string' || !cp.text) continue;
          if (classifyContextPartKind(cp) === 'earlier-user-messages') {
            latestEarlierKeyInEntry = `${ri}:${pi}`;
          }
        }
      }
    }

    const contextPartItems = [];
    const seenOtherTextsInEntry = new Set();
    for (let ri = 0; ri < loaded.length; ri++) {
      const rec = loaded[ri];
      if (!Array.isArray(rec.contextParts)) continue;
      for (let pi = 0; pi < rec.contextParts.length; pi++) {
        const cp = rec.contextParts[pi];
        if (!cp || typeof cp !== 'object' || typeof cp.text !== 'string' || !cp.text) continue;
        const kind = classifyContextPartKind(cp);
        if (kind === 'project-memory') {
          if (`${ei}:${ri}:${pi}` !== winningMemKey) continue;
        } else if (kind === 'earlier-user-messages') {
          if (isCompactionSummary && hasUserRequests) continue;
          if (`${ri}:${pi}` !== latestEarlierKeyInEntry) continue;
          const norm = cp.text.trim();
          if (seenEarlierUserTexts.has(norm)) continue;
          seenEarlierUserTexts.add(norm);
        } else {
          if (seenOtherTextsInEntry.has(cp.text)) continue;
          seenOtherTextsInEntry.add(cp.text);
        }
        contextPartItems.push(cp);
      }
    }

    const inlineImageItems = [];
    const seenImagesInEntry = new Set();
    for (const rec of loaded) {
      if (!Array.isArray(rec.inlineImages)) continue;
      for (const img of rec.inlineImages) {
        if (!img || typeof img !== 'object' || !img.data) continue;
        const mime = img.mimeType || 'image/png';
        const dataStr = String(img.data);
        const imgKey = `${mime}:${crypto.createHash('sha256').update(dataStr).digest('hex')}`;
        if (seenImagesInEntry.has(imgKey)) continue;
        seenImagesInEntry.add(imgKey);
        inlineImageItems.push(img);
      }
    }

    byEntry.set(ei, {
      loadedIdSet,
      isCompactionSummary,
      prefixItems,
      contextPartItems,
      inlineImageItems,
    });
  }

  return { byEntry, hydratedIds, missingIds };
}

// Deterministically expand Chattering context sentinels inside Gemini `contents[]`
// into multi-turn `prefixContents` (earlier handoff turns + mapped tools + images)
// and discrete `contextParts` + `inlineImages` ahead of `<USER_REQUEST>`.
// Mirrored 1-for-1 in the Python mitmproxy addon and reused by Trace Studio.
function hydrateAgyContents(contents, loadCtx) {
  if (!Array.isArray(contents) || typeof loadCtx !== 'function') {
    return { changed: false, contents: Array.isArray(contents) ? contents : [], hydratedIds: [] };
  }
  const entries = contents.map(c => ({
    isUser: Boolean(c && typeof c === 'object' && c.role === 'user' && Array.isArray(c.parts)),
    parts: (c && typeof c === 'object' && Array.isArray(c.parts)) ? c.parts : null,
  }));
  const { byEntry, hydratedIds } = planAgyHydration(entries, loadCtx);
  if (byEntry.size === 0) {
    return { changed: false, contents, hydratedIds: [] };
  }

  const expanded = [];
  for (let ei = 0; ei < contents.length; ei++) {
    const c = contents[ei];
    const plan = byEntry.get(ei);
    if (!plan) {
      expanded.push(c);
      continue;
    }

    for (const pre of plan.prefixItems) expanded.push(pre);

    const newParts = [];
    for (const cp of plan.contextPartItems) newParts.push({ text: cp.text });
    for (const img of plan.inlineImageItems) {
      newParts.push({
        inlineData: {
          mimeType: img.mimeType || 'image/png',
          data: String(img.data),
        },
      });
    }
    for (const p of c.parts) {
      if (p && typeof p === 'object' && typeof p.text === 'string' && extractContextSentinelIds(p.text).some(id => plan.loadedIdSet.has(id))) {
        newParts.push({ ...p, text: stripContextSentinelsFromText(p.text, plan.loadedIdSet) });
      } else {
        newParts.push(p);
      }
    }
    expanded.push({ ...c, parts: newParts });
  }

  return { changed: true, contents: expanded, hydratedIds };
}

// Pure JS implementation of the exact payload rewrite performed by the proxy
// addon (exported for unit tests and parity verification).
function rewriteAgyRequestPayload(bodyText, {
  chatteringNote = '',
  modeText = '',
  stripSubagents = true,
  loadCtx = null,
} = {}) {
  let data;
  try {
    data = JSON.parse(String(bodyText || ''));
  } catch {
    return { changed: false, body: bodyText };
  }
  if (!data || typeof data !== 'object') return { changed: false, body: bodyText };
  const req = (data.request && typeof data.request === 'object') ? data.request : data;
  if (!req || typeof req !== 'object') return { changed: false, body: bodyText };

  // Never rewrite Antigravity's 0-tool internal helper calls (title/summary).
  const tools = Array.isArray(req.tools) ? req.tools : [];
  const hasToolDecls = tools.some(t => t && Array.isArray(t.functionDeclarations) && t.functionDeclarations.length > 0);
  if (!hasToolDecls) return { changed: false, body: bodyText };

  const strippedTools = [];
  if (stripSubagents) {
    for (const t of tools) {
      if (!t || !Array.isArray(t.functionDeclarations)) continue;
      const kept = [];
      for (const fd of t.functionDeclarations) {
        const nm = fd && typeof fd === 'object' ? String(fd.name || '') : '';
        if (STRIPPED_AGY_SUBAGENT_TOOLS.has(nm)) {
          strippedTools.push(nm);
        } else {
          kept.push(fd);
        }
      }
      t.functionDeclarations = kept;
    }
    req.tools = tools.filter(t => !(t && Array.isArray(t.functionDeclarations) && t.functionDeclarations.length === 0));
  }

  const siKey = Object.hasOwn(req, 'systemInstruction')
    ? 'systemInstruction'
    : (Object.hasOwn(req, 'system_instruction') ? 'system_instruction' : 'systemInstruction');
  const si = (req[siKey] && typeof req[siKey] === 'object') ? req[siKey] : { parts: [] };
  const parts = Array.isArray(si.parts) ? si.parts : [];

  if (stripSubagents) {
    for (const p of parts) {
      if (p && typeof p.text === 'string') {
        p.text = p.text.replace(/<subagents>[\s\S]*?<\/subagents>\s*/g, '');
      }
    }
  }

  const additions = [];
  if (chatteringNote && String(chatteringNote).trim()) additions.push(String(chatteringNote).trim());
  if (modeText && String(modeText).trim()) additions.push(String(modeText).trim());
  if (additions.length) {
    const block = `\n<chattering>\n${additions.join('\n\n')}\n</chattering>\n`;
    const lastTextPart = [...parts].reverse().find(p => p && typeof p.text === 'string');
    if (lastTextPart) {
      lastTextPart.text = lastTextPart.text + block;
    } else {
      parts.push({ text: block.trim() });
    }
  }
  si.parts = parts;
  req[siKey] = si;

  let hydratedIds = [];
  if (typeof loadCtx === 'function' && Array.isArray(req.contents)) {
    const hyd = hydrateAgyContents(req.contents, loadCtx);
    if (hyd.changed) {
      req.contents = hyd.contents;
      hydratedIds = hyd.hydratedIds;
    }
  }

  let sanitizedMedia = [];
  if (Array.isArray(req.contents)) {
    const san = sanitizeAgyContentsMedia(req.contents);
    if (san.changed) {
      req.contents = san.contents;
      sanitizedMedia = san.actions;
    }
  }

  return {
    changed: true,
    strippedTools,
    hydratedIds,
    sanitizedMedia,
    body: JSON.stringify(data),
  };
}

// Pure JS mirror of the SSE thought extractor used inside the mitmproxy addon
// (exported for unit tests and parity verification).
function extractAgySseThoughts(payloadStr) {
  let obj;
  try {
    obj = JSON.parse(String(payloadStr || ''));
  } catch {
    return [];
  }
  if (!obj || typeof obj !== 'object') return [];
  const resp = (obj.response && typeof obj.response === 'object') ? obj.response : obj;
  const cands = Array.isArray(resp.candidates) ? resp.candidates : [];
  const out = [];
  for (const cand of cands) {
    const parts = cand && cand.content && Array.isArray(cand.content.parts) ? cand.content.parts : [];
    for (const part of parts) {
      if (part && part.thought === true && typeof part.text === 'string' && part.text.length > 0) {
        out.push(part.text);
      }
    }
  }
  return out;
}

// Inspect `bin` to see if it is an `lm15-gateway intercept run` shell wrapper.
// If so, return the underlying real `agy` binary and the upstream proxy URL so
// we can insert our filter *in front of* `lm15-gateway` without losing capture.
function resolveUnwrappedAgy(bin) {
  if (!bin || typeof bin !== 'string') return { rawBin: bin, upstreamProxy: null };
  try {
    const st = fs.statSync(bin);
    if (!st.isFile() || st.size > 16384) return { rawBin: bin, upstreamProxy: null };
    const head = fs.readFileSync(bin, 'utf8');
    if (!head.startsWith('#!')) return { rawBin: bin, upstreamProxy: null };
    const proxyM = /--proxy\s+(https?:\/\/[^\s'"]+)/.exec(head);
    const binM = /--\s+(\/[^\s'"]+\/agy)\b/.exec(head);
    if (binM && fs.existsSync(binM[1])) {
      return {
        rawBin: binM[1],
        upstreamProxy: proxyM ? proxyM[1] : null,
      };
    }
  } catch {}
  return { rawBin: bin, upstreamProxy: null };
}

function findMitmdump(env = process.env) {
  const ov = (env && env.CHATTERING_MITMDUMP) || process.env.CHATTERING_MITMDUMP;
  if (ov && fs.existsSync(ov)) return ov;
  for (const dir of String((env && env.PATH) || process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, 'mitmdump');
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch {}
  }
  // NixOS: check /nix/store if lm15-gateway installed mitmproxy without putting it on PATH.
  try {
    if (fs.existsSync('/nix/store')) {
      for (const name of fs.readdirSync('/nix/store')) {
        if (!name.includes('mitmproxy')) continue;
        const cand = path.join('/nix/store', name, 'bin', 'mitmdump');
        try { fs.accessSync(cand, fs.constants.X_OK); return cand; } catch {}
      }
    }
  } catch {}
  return null;
}

function findTrustedCaDir(env = process.env) {
  const ov = (env && env.CHATTERING_AGY_WIRE_CA_DIR) || process.env.CHATTERING_AGY_WIRE_CA_DIR;
  if (ov && fs.existsSync(path.join(ov, 'mitmproxy-ca.pem'))) return ov;
  const home = (env && env.HOME) || process.env.HOME || os.homedir();
  const candidates = [
    path.join(home, '.local', 'share', 'lm15', 'gateway', 'interception', 'ca'),
    path.join(home, '.local', 'share', 'lm15', 'gateway', 'intercept', 'ca'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'mitmproxy-ca.pem'))) return dir;
  }
  return null;
}

// Only Google's model endpoints are decrypted; everything else (OAuth,
// telemetry, downloads) is tunnelled untouched.
const AGY_MODEL_HOSTS = ['daily-cloudcode-pa.googleapis.com', 'cloudcode-pa.googleapis.com'];
const PROBE_HOST = AGY_MODEL_HOSTS[0];

let disabledReason = null;

function disableWireFilter(reason) {
  if (!disabledReason) {
    disabledReason = String(reason || 'disabled');
    try { process.stderr.write(`[chattering] agy wire filter disabled: ${disabledReason}\n`); } catch {}
  }
  cleanupSharedDaemon();
}

function wireFilterDisabledReason() { return disabledReason; }

// Errors from `agy` that mean the filter's TLS/proxy path failed before the
// model was reached (safe to retry the turn without the filter).
function isWireFilterFailure(text) {
  return /x509:|certificate signed by unknown authority|tls: failed to verify|proxyconnect|Eligibility check failed:.*(?:tls|proxy|connection refused)/i
    .test(String(text || ''));
}

// System roots + extra roots the environment already trusts + the
// interception CA's public certificate. Mirrors lm15-gateway's trustBundle().
function buildTrustBundle(caDir, env = process.env) {
  const read = p => { try { return p ? fs.readFileSync(p, 'utf8') : ''; } catch { return ''; } };
  const isPem = t => /-----BEGIN CERTIFICATE-----/.test(t);
  let system = '';
  for (const p of [env.SSL_CERT_FILE, process.env.SSL_CERT_FILE, '/etc/ssl/certs/ca-certificates.crt', '/etc/ssl/cert.pem', '/etc/pki/tls/certs/ca-bundle.crt']) {
    const t = read(p);
    if (isPem(t)) { system = t; break; }
  }
  if (!system) system = tls.rootCertificates.join('\n');
  const extras = [];
  for (const k of ['NODE_EXTRA_CA_CERTS', 'REQUESTS_CA_BUNDLE', 'CURL_CA_BUNDLE']) {
    const t = read(env[k]);
    if (isPem(t) && t !== system) extras.push(t);
  }
  const ca = read(path.join(caDir, 'mitmproxy-ca-cert.pem'));
  if (!isPem(ca)) return null;
  return [system.trim(), ...extras.map(t => t.trim()), ca.trim()].join('\n') + '\n';
}

// A real TLS handshake to the model host through the proxy, verified against
// the bundle `agy` will use. Exercises both legs: our certificate (client
// side) and mitmdump's verification of the upstream (lm15 or Google).
function probeProxyChain(port, bundle, timeoutMs = 8000) {
  return new Promise(resolve => {
    let done = false;
    let sock = null;
    let tsock = null;
    const end = (ok, why) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { if (tsock) tsock.destroy(); } catch {}
      try { if (sock) sock.destroy(); } catch {}
      resolve({ ok, why });
    };
    const timer = setTimeout(() => end(false, 'probe timed out'), timeoutMs);
    sock = net.connect(port, '127.0.0.1', () => {
      const auth = Buffer.from('run_probe:').toString('base64');
      sock.write(`CONNECT ${PROBE_HOST}:443 HTTP/1.1\r\nHost: ${PROBE_HOST}:443\r\nProxy-Authorization: Basic ${auth}\r\n\r\n`);
    });
    sock.once('error', e => end(false, `proxy: ${e.message}`));
    let head = '';
    const onData = d => {
      head += d.toString('latin1');
      const i = head.indexOf('\r\n\r\n');
      if (i < 0) return;
      sock.removeListener('data', onData);
      if (!/^HTTP\/1\.[01] 200/.test(head)) return end(false, `CONNECT: ${head.split('\r\n')[0]}`);
      tsock = tls.connect({ socket: sock, servername: PROBE_HOST, ca: bundle, ALPNProtocols: ['http/1.1'] }, () => end(true));
      tsock.once('error', e => end(false, `tls: ${e.message}`));
    };
    sock.on('data', onData);
  });
}

function buildMitmAddonPython(runsDir, eventPort = 0, eventToken = '') {
  return `import base64, codecs, hashlib, json, math, os, re, socket, time, zlib

RUNS_DIR = ${JSON.stringify(runsDir)}
EVENT_PORT = ${Number(eventPort) || 0}
EVENT_TOKEN = ${JSON.stringify(String(eventToken || ''))}
STRIP_TOOLS = {"invoke_subagent", "define_subagent", "manage_subagents"}
SUBAGENTS_RE = re.compile(r"<subagents>[\\s\\S]*?</subagents>\\s*")
CTX_ID_RE = re.compile(r"^ctx_[a-f0-9]{12,32}$")
SESSION_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{8,128}$")
REQUEST_ID_SESSION_RE = re.compile(r"^agent/([a-zA-Z0-9_-]{8,128})(?:/[^/]*/[^/]*/(\\d+))?")
SECRET_HDR_RE = re.compile(r"^(?:authorization|proxy-authorization|x-api-key|api-key|x-goog-api-key|cookie|set-cookie|x-auth-token|x-session-token)$", re.I)
CTX_SENTINEL_RE = re.compile(r"<!--\\s*chattering-ctx:(ctx_[a-f0-9]{12,32})\\s*-->[\\s\\S]*?<!--\\s*/chattering-ctx:\\1\\s*-->|<!--\\s*chattering-ctx:(ctx_[a-f0-9]{12,32})\\s*-->")
USER_REQ_LEAD_RE = re.compile(r"(<USER_REQUEST>)\\s*\\n+")
USER_REQ_EMPTY_RE = re.compile(r"<USER_REQUEST>\\s*</USER_REQUEST>")
COMPACTION_SUMMARY_RE = re.compile(r"^\\s*(?:<CONTEXT_SUMMARY>(?:\\s|$)|#\\s*Resuming from a compaction\\b)")
COMPACTION_USER_REQUESTS_RE = re.compile(r"^#\\s+User Requests\\b", re.M)
PROJECT_MEMORY_TAG_RE = re.compile(r"^\\s*<project_memory\\b", re.I)
EARLIER_USER_MSGS_TAG_RE = re.compile(r"^\\s*<earlier_user_messages\\b", re.I)
B64_CLEAN_RE = re.compile(r"^[A-Za-z0-9+/_-]+={0,2}$")
WS_RE = re.compile(r"\\s+")
PNG_SIG = b"\\x89PNG\\r\\n\\x1a\\n"
MAGIC_CHECKED_MIMES = {
    "image/png",
    "image/jpeg",
    "image/jpg",
    "image/gif",
    "image/webp",
    "image/bmp",
    "image/x-ms-bmp",
    "image/heic",
    "image/heif",
    "image/avif",
    "application/pdf",
    "audio/wav",
    "audio/x-wav",
    "audio/ogg",
    "video/ogg",
    "audio/flac",
    "video/mp4",
    "audio/mp4",
}
SWAPPABLE_IMAGE_MIMES = {
    "image/png",
    "image/jpeg",
    "image/jpg",
    "image/gif",
    "image/webp",
    "image/bmp",
    "image/x-ms-bmp",
    "image/heic",
    "image/heif",
    "image/avif",
}

def _norm_canon(v):
    if isinstance(v, bool) or v is None:
        return v
    if isinstance(v, float) and math.isfinite(v) and v.is_integer():
        return int(v)
    if isinstance(v, list):
        return [_norm_canon(x) for x in v]
    if isinstance(v, dict):
        return {k: _norm_canon(val) for k, val in v.items()}
    return v

def _sha256_canon(obj):
    s = json.dumps(_norm_canon(obj), sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(s.encode("utf-8")).hexdigest()

def _redact_headers(headers):
    out = {}
    try:
        items = headers.items() if hasattr(headers, "items") else []
    except Exception:
        items = []
    for k, v in items:
        ks = str(k)
        out[ks] = "[REDACTED]" if SECRET_HDR_RE.match(ks) else str(v)
    return out

def _extract_agy_session(data, spec):
    rid = data.get("requestId") if isinstance(data, dict) else None
    step_idx = None
    if isinstance(rid, str):
        m = REQUEST_ID_SESSION_RE.match(rid)
        if m:
            if m.group(2) is not None:
                try:
                    step_idx = int(m.group(2))
                except Exception:
                    step_idx = None
            return m.group(1), step_idx
    fallback = str(spec.get("nativeSessionId") or "").strip() if isinstance(spec, dict) else ""
    if fallback and SESSION_ID_RE.match(fallback):
        return fallback, step_idx
    return None, step_idx

def _append_jsonl(file_path, records):
    if not file_path or not records:
        return
    os.makedirs(os.path.dirname(file_path), mode=0o700, exist_ok=True)
    payload = "".join(json.dumps(r, ensure_ascii=False) + "\\n" for r in records).encode("utf-8")
    fd = os.open(file_path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
    try:
        os.write(fd, payload)
    finally:
        os.close(fd)

def _extract_ctx_ids(text):
    if not isinstance(text, str) or "chattering-ctx:" not in text:
        return []
    out = []
    for m in CTX_SENTINEL_RE.finditer(text):
        cid = m.group(1) or m.group(2)
        if cid and CTX_ID_RE.match(cid) and cid not in out:
            out.append(cid)
    return out

def _strip_ctx_sentinels(text, target_ids):
    def _repl(m):
        cid = m.group(1) or m.group(2)
        if target_ids is not None and cid not in target_ids:
            return m.group(0)
        return ""
    cleaned = CTX_SENTINEL_RE.sub(_repl, text)
    cleaned = USER_REQ_LEAD_RE.sub(r"\\1\\n", cleaned)
    cleaned = USER_REQ_EMPTY_RE.sub("<USER_REQUEST>\\n(See attached context above.)\\n</USER_REQUEST>", cleaned)
    cleaned = cleaned.lstrip()
    if not cleaned.strip():
        return "(See attached context above.)"
    return cleaned

def _load_ctx(ctx_dir, ctx_id, expected_conv_id, allowed_ids):
    if not ctx_dir or not ctx_id or not CTX_ID_RE.match(ctx_id):
        return None
    fp = os.path.join(ctx_dir, ctx_id + ".json")
    if not os.path.exists(fp):
        return None
    try:
        rec = json.loads(open(fp, "r", encoding="utf-8").read())
    except Exception:
        return None
    if not isinstance(rec, dict):
        return None
    explicit_ok = bool(allowed_ids and ctx_id in allowed_ids)
    conv_ok = bool(expected_conv_id and rec.get("convId") and str(rec.get("convId")) == str(expected_conv_id))
    if not explicit_ok and not conv_ok:
        return None
    return rec

def _is_compaction_summary_parts(parts):
    if not isinstance(parts, list):
        return False
    for p in parts:
        if isinstance(p, dict) and isinstance(p.get("text"), str) and COMPACTION_SUMMARY_RE.match(p["text"]):
            return True
    return False

def _has_compaction_user_requests(parts):
    if not isinstance(parts, list):
        return False
    for p in parts:
        if isinstance(p, dict) and isinstance(p.get("text"), str) and COMPACTION_USER_REQUESTS_RE.search(p["text"]):
            return True
    return False

def _classify_context_part_kind(cp):
    if not isinstance(cp, dict):
        return None
    k = str(cp.get("kind") or "").strip().lower()
    txt = cp.get("text") if isinstance(cp.get("text"), str) else ""
    if k == "project-memory" or PROJECT_MEMORY_TAG_RE.match(txt):
        return "project-memory"
    if k == "earlier-user-messages" or EARLIER_USER_MSGS_TAG_RE.match(txt):
        return "earlier-user-messages"
    return None

def _sniff_binary_magic(buf, total_bytes):
    if not isinstance(buf, (bytes, bytearray)) or not buf:
        return None
    blen = len(buf)
    if total_bytes >= 24 and blen >= 16 and buf[:8] == PNG_SIG and buf[12:16] == b"IHDR":
        return "image/png"
    if total_bytes >= 4 and blen >= 3 and buf[0] == 0xFF and buf[1] == 0xD8 and buf[2] == 0xFF:
        return "image/jpeg"
    if total_bytes >= 6 and blen >= 6 and buf[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    if total_bytes >= 12 and blen >= 12 and buf[:4] == b"RIFF":
        fourcc = buf[8:12]
        if fourcc == b"WEBP":
            return "image/webp"
        if fourcc == b"WAVE":
            return "audio/wav"
    if total_bytes >= 14 and blen >= 2 and buf[:2] == b"BM":
        return "image/bmp"
    if total_bytes >= 12 and blen >= 8 and buf[4:8] == b"ftyp":
        return "iso-bmff"
    if total_bytes >= 4 and blen >= 4:
        h4 = buf[:4]
        if h4 == b"OggS":
            return "audio/ogg"
        if h4 == b"fLaC":
            return "audio/flac"
    if total_bytes >= 8 and b"%PDF-" in buf[:min(blen, 1024)]:
        return "application/pdf"
    return None

def _printable_text_prefix(buf, max_chars=140):
    if not isinstance(buf, (bytes, bytearray)) or len(buf) < 4:
        return ""
    sample = buf[:min(len(buf), 200)]
    printable = sum(1 for b in sample if (0x20 <= b <= 0x7E) or b in (0x09, 0x0A, 0x0D))
    if (printable / len(sample)) < 0.8:
        return ""
    txt = WS_RE.sub(" ", sample.decode("utf-8", "replace")).strip()
    if not txt:
        return ""
    return (txt[:max_chars - 1] + "…") if len(txt) > max_chars else txt

def _inspect_inline_media(mime_type, data_b64):
    raw_mime = str(mime_type or "").strip()
    norm_mime = raw_mime.split(";", 1)[0].strip().lower()
    mime_label = norm_mime or "application/octet-stream"
    if not isinstance(data_b64, str):
        return {
            "status": "invalid",
            "mimeType": mime_label,
            "totalBytes": 0,
            "note": "[Chattering wire guard: omitted invalid " + mime_label + " payload (0 bytes) to prevent HTTP 400 — media data is missing or not a string.]",
        }
    cleaned = WS_RE.sub("", data_b64)
    if not cleaned or (len(cleaned) % 4) == 1 or not B64_CLEAN_RE.match(cleaned):
        return {
            "status": "invalid",
            "mimeType": mime_label,
            "totalBytes": 0,
            "note": "[Chattering wire guard: omitted invalid " + mime_label + " payload (0 bytes) to prevent HTTP 400 — base64 data is empty or malformed.]",
        }
    normalized = cleaned.replace("-", "+").replace("_", "/")
    rem = len(normalized) % 4
    padded = normalized if rem == 0 else normalized + ("=" * (4 - rem))
    pad_chars = 2 if padded.endswith("==") else (1 if padded.endswith("=") else 0)
    total_bytes = (len(padded) * 3) // 4 - pad_chars
    prefix_b64 = padded if len(padded) <= 4096 else padded[:4096]
    try:
        prefix = base64.b64decode(prefix_b64, validate=True)
    except Exception:
        return {
            "status": "invalid",
            "mimeType": mime_label,
            "totalBytes": 0,
            "note": "[Chattering wire guard: omitted invalid " + mime_label + " payload (0 bytes) to prevent HTTP 400 — base64 data is empty or malformed.]",
        }
    if total_bytes <= 0 or len(prefix) == 0:
        return {
            "status": "invalid",
            "mimeType": mime_label,
            "totalBytes": 0,
            "note": "[Chattering wire guard: omitted invalid " + mime_label + " payload (0 bytes) to prevent HTTP 400 — decoded media is empty.]",
        }
    if norm_mime not in MAGIC_CHECKED_MIMES:
        return {"status": "ok", "mimeType": raw_mime or mime_label, "totalBytes": total_bytes}
    sniffed = _sniff_binary_magic(prefix, total_bytes)
    expected_match = (
        (norm_mime == "image/png" and sniffed == "image/png")
        or (norm_mime in ("image/jpeg", "image/jpg") and sniffed == "image/jpeg")
        or (norm_mime == "image/gif" and sniffed == "image/gif")
        or (norm_mime == "image/webp" and sniffed == "image/webp")
        or (norm_mime in ("image/bmp", "image/x-ms-bmp") and sniffed == "image/bmp")
        or (norm_mime == "application/pdf" and sniffed == "application/pdf")
        or (norm_mime in ("audio/wav", "audio/x-wav") and sniffed == "audio/wav")
        or (norm_mime in ("audio/ogg", "video/ogg") and sniffed == "audio/ogg")
        or (norm_mime == "audio/flac" and sniffed == "audio/flac")
        or (norm_mime in ("image/heic", "image/heif", "image/avif", "video/mp4", "audio/mp4") and sniffed == "iso-bmff")
    )
    if expected_match:
        if norm_mime == "image/jpg":
            return {"status": "fix_mime", "mimeType": "image/jpeg", "totalBytes": total_bytes}
        return {"status": "ok", "mimeType": raw_mime or norm_mime, "totalBytes": total_bytes}
    if norm_mime in SWAPPABLE_IMAGE_MIMES and sniffed in ("image/png", "image/jpeg", "image/gif", "image/webp", "image/bmp"):
        return {"status": "fix_mime", "mimeType": sniffed, "totalBytes": total_bytes}
    text_head = _printable_text_prefix(prefix)
    png_off = prefix.find(PNG_SIG) if norm_mime == "image/png" else -1
    embedded_hint = (" (valid PNG header appears at byte offset " + str(png_off) + " — stderr or text was likely prepended to the file)") if png_off > 0 else ""
    if text_head:
        detail = 'expected valid ' + norm_mime + ' header, but starts with text: "' + text_head + '"' + embedded_hint
    else:
        detail = "file header does not match " + norm_mime + embedded_hint
    return {
        "status": "invalid",
        "mimeType": norm_mime,
        "totalBytes": total_bytes,
        "note": "[Chattering wire guard: omitted invalid " + norm_mime + " payload (" + f"{total_bytes:,}" + " bytes) to prevent HTTP 400 — " + detail + ".]",
    }

def _append_wire_guard_note_to_fr(fr, note):
    if not isinstance(fr, dict) or not note:
        return
    resp = fr.get("response")
    if not isinstance(resp, dict):
        fr["response"] = {"output": note}
        return
    if isinstance(resp.get("output"), str):
        resp["output"] = (resp["output"] + "\\n\\n" + note) if resp["output"] else note
    elif isinstance(resp.get("wire_guard_warning"), str) and resp["wire_guard_warning"]:
        resp["wire_guard_warning"] = resp["wire_guard_warning"] + "\\n\\n" + note
    else:
        resp["wire_guard_warning"] = note

def _sanitize_contents_media(contents):
    if not isinstance(contents, list):
        return contents
    changed = False
    next_contents = []
    for c in contents:
        if not isinstance(c, dict) or not isinstance(c.get("parts"), list):
            next_contents.append(c)
            continue
        item_changed = False
        next_parts = []
        for p in c["parts"]:
            if not isinstance(p, dict):
                next_parts.append(p)
                continue
            inline_key = "inlineData" if isinstance(p.get("inlineData"), dict) else ("inline_data" if isinstance(p.get("inline_data"), dict) else None)
            if inline_key is not None:
                d = p[inline_key]
                mime_key = "mimeType" if "mimeType" in d else ("mime_type" if "mime_type" in d else "mimeType")
                check = _inspect_inline_media(d.get(mime_key), d.get("data"))
                if check["status"] == "fix_mime":
                    item_changed = True
                    changed = True
                    np = dict(p)
                    nd = dict(d)
                    nd[mime_key] = check["mimeType"]
                    np[inline_key] = nd
                    next_parts.append(np)
                    continue
                if check["status"] == "invalid":
                    item_changed = True
                    changed = True
                    next_parts.append({"text": check["note"]})
                    continue
                next_parts.append(p)
                continue
            fr_key = "functionResponse" if isinstance(p.get("functionResponse"), dict) else ("function_response" if isinstance(p.get("function_response"), dict) else None)
            if fr_key is not None and isinstance(p[fr_key].get("parts"), list) and len(p[fr_key]["parts"]) > 0:
                fr = p[fr_key]
                fr_changed = False
                kept_fr_parts = []
                notes = []
                for fp in fr["parts"]:
                    if not isinstance(fp, dict):
                        kept_fr_parts.append(fp)
                        continue
                    f_inline_key = "inlineData" if isinstance(fp.get("inlineData"), dict) else ("inline_data" if isinstance(fp.get("inline_data"), dict) else None)
                    if f_inline_key is None:
                        kept_fr_parts.append(fp)
                        continue
                    fd = fp[f_inline_key]
                    f_mime_key = "mimeType" if "mimeType" in fd else ("mime_type" if "mime_type" in fd else "mimeType")
                    check = _inspect_inline_media(fd.get(f_mime_key), fd.get("data"))
                    if check["status"] == "fix_mime":
                        fr_changed = True
                        nfp = dict(fp)
                        nfd = dict(fd)
                        nfd[f_mime_key] = check["mimeType"]
                        nfp[f_inline_key] = nfd
                        kept_fr_parts.append(nfp)
                    elif check["status"] == "invalid":
                        fr_changed = True
                        notes.append(check["note"])
                    else:
                        kept_fr_parts.append(fp)
                if fr_changed:
                    item_changed = True
                    changed = True
                    next_fr = dict(fr)
                    if isinstance(fr.get("response"), dict):
                        next_fr["response"] = dict(fr["response"])
                    if kept_fr_parts:
                        next_fr["parts"] = kept_fr_parts
                    else:
                        next_fr.pop("parts", None)
                    if notes:
                        _append_wire_guard_note_to_fr(next_fr, "\\n\\n".join(notes))
                    np = dict(p)
                    np[fr_key] = next_fr
                    next_parts.append(np)
                    continue
            next_parts.append(p)
        if item_changed:
            nc = dict(c)
            nc["parts"] = next_parts
            next_contents.append(nc)
        else:
            next_contents.append(c)
    return next_contents if changed else contents

def _hydrate_contents(contents, ctx_dir, expected_conv_id, allowed_ids):
    if not isinstance(contents, list) or not ctx_dir:
        return contents
    seen = set()
    raw_plans = {}
    mem_occurrences = []
    for ei, c in enumerate(contents):
        if not isinstance(c, dict) or c.get("role") != "user" or not isinstance(c.get("parts"), list):
            continue
        matched = []
        for p in c["parts"]:
            if isinstance(p, dict) and isinstance(p.get("text"), str):
                for cid in _extract_ctx_ids(p["text"]):
                    if cid not in seen and cid not in matched:
                        matched.append(cid)
        if not matched:
            continue
        loaded = []
        loaded_ids = set()
        for cid in matched:
            rec = _load_ctx(ctx_dir, cid, expected_conv_id, allowed_ids)
            if rec is not None:
                loaded.append(rec)
                loaded_ids.add(cid)
                seen.add(cid)
        if not loaded:
            continue
        is_compaction = _is_compaction_summary_parts(c["parts"])
        has_user_reqs = is_compaction and _has_compaction_user_requests(c["parts"])
        raw_plans[ei] = (loaded, loaded_ids, is_compaction, has_user_reqs)
        for ri, rec in enumerate(loaded):
            cp_list = rec.get("contextParts")
            if not isinstance(cp_list, list):
                continue
            for pi, cp in enumerate(cp_list):
                if isinstance(cp, dict) and isinstance(cp.get("text"), str) and cp["text"]:
                    if _classify_context_part_kind(cp) == "project-memory":
                        mem_occurrences.append((f"{ei}:{ri}:{pi}", cp["text"].strip()))
    if not raw_plans:
        return contents
    winning_mem_key = None
    if mem_occurrences:
        latest_mem_text = mem_occurrences[-1][1]
        for k, t in mem_occurrences:
            if t == latest_mem_text:
                winning_mem_key = k
                break
        if winning_mem_key is None:
            winning_mem_key = mem_occurrences[-1][0]
    expanded = []
    seen_earlier_user_texts = set()
    for ei, c in enumerate(contents):
        plan = raw_plans.get(ei)
        if plan is None:
            expanded.append(c)
            continue
        loaded, loaded_ids, is_compaction, has_user_reqs = plan
        extra_prefix = []
        if not is_compaction:
            for rec in loaded:
                pre_list = rec.get("prefixContents")
                if isinstance(pre_list, list):
                    for pre in pre_list:
                        if isinstance(pre, dict):
                            extra_prefix.append(pre)
        latest_earlier_key = None
        if not (is_compaction and has_user_reqs):
            for ri, rec in enumerate(loaded):
                cp_list = rec.get("contextParts")
                if not isinstance(cp_list, list):
                    continue
                for pi, cp in enumerate(cp_list):
                    if isinstance(cp, dict) and isinstance(cp.get("text"), str) and cp["text"]:
                        if _classify_context_part_kind(cp) == "earlier-user-messages":
                            latest_earlier_key = f"{ri}:{pi}"
        extra_text_parts = []
        extra_image_parts = []
        seen_other_texts = set()
        seen_images = set()
        for ri, rec in enumerate(loaded):
            cp_list = rec.get("contextParts")
            if isinstance(cp_list, list):
                for pi, cp in enumerate(cp_list):
                    if not (isinstance(cp, dict) and isinstance(cp.get("text"), str) and cp["text"]):
                        continue
                    kind = _classify_context_part_kind(cp)
                    if kind == "project-memory":
                        if f"{ei}:{ri}:{pi}" != winning_mem_key:
                            continue
                    elif kind == "earlier-user-messages":
                        if is_compaction and has_user_reqs:
                            continue
                        if f"{ri}:{pi}" != latest_earlier_key:
                            continue
                        norm = cp["text"].strip()
                        if norm in seen_earlier_user_texts:
                            continue
                        seen_earlier_user_texts.add(norm)
                    else:
                        if cp["text"] in seen_other_texts:
                            continue
                        seen_other_texts.add(cp["text"])
                    extra_text_parts.append({"text": cp["text"]})
            img_list = rec.get("inlineImages")
            if isinstance(img_list, list):
                for img in img_list:
                    if isinstance(img, dict) and img.get("data"):
                        mime = img.get("mimeType") or "image/png"
                        data_str = str(img["data"])
                        img_key = mime + ":" + hashlib.sha256(data_str.encode("utf-8")).hexdigest()
                        if img_key in seen_images:
                            continue
                        seen_images.add(img_key)
                        extra_image_parts.append({
                            "inlineData": {
                                "mimeType": mime,
                                "data": data_str,
                            }
                        })
        expanded.extend(extra_prefix)
        new_parts = list(extra_text_parts) + list(extra_image_parts)
        for p in c["parts"]:
            if isinstance(p, dict) and isinstance(p.get("text"), str) and any(cid in loaded_ids for cid in _extract_ctx_ids(p["text"])):
                np = dict(p)
                np["text"] = _strip_ctx_sentinels(p["text"], loaded_ids)
                new_parts.append(np)
            else:
                new_parts.append(p)
        nc = dict(c)
        nc["parts"] = new_parts
        expanded.append(nc)
    return expanded

def _run_id_from_flow(flow):
    # Extract run_<id> from Proxy-Authorization (set via http://run_<id>@127.0.0.1:<port>)
    for hdr_name in ("proxy-authorization", "Proxy-Authorization"):
        val = flow.request.headers.get(hdr_name)
        if not val:
            continue
        if val.lower().startswith("basic "):
            try:
                decoded = base64.b64decode(val[6:].strip()).decode("utf-8", "ignore")
                user = decoded.split(":", 1)[0]
                if user.startswith("run_"):
                    return user
            except Exception:
                pass
    return None

def _extract_thoughts_from_sse_payload(payload_str):
    try:
        obj = json.loads(payload_str)
    except Exception:
        return []
    if not isinstance(obj, dict):
        return []
    resp = obj.get("response") if isinstance(obj.get("response"), dict) else obj
    cands = resp.get("candidates")
    if not isinstance(cands, list):
        return []
    out = []
    for cand in cands:
        if not isinstance(cand, dict):
            continue
        content = cand.get("content")
        if not isinstance(content, dict):
            continue
        parts = content.get("parts")
        if not isinstance(parts, list):
            continue
        for part in parts:
            if isinstance(part, dict) and part.get("thought") is True:
                txt = part.get("text")
                if isinstance(txt, str) and txt:
                    out.append(txt)
    return out

def _parse_json_path(jp):
    if not isinstance(jp, str) or not jp:
        return []
    s = jp[1:] if jp.startswith("$") else jp
    out = []
    i = 0
    n = len(s)
    while i < n:
        ch = s[i]
        if ch == ".":
            i += 1
            j = i
            while j < n and s[j] not in ".[":
                j += 1
            if j > i:
                out.append(s[i:j])
            i = j
        elif ch == "[":
            i += 1
            if i < n and s[i] in ("'", '"'):
                q = s[i]
                i += 1
                buf = []
                while i < n and s[i] != q:
                    if s[i] == "\\\\" and i + 1 < n:
                        i += 1
                    buf.append(s[i])
                    i += 1
                if i < n and s[i] == q:
                    i += 1
                if i < n and s[i] == "]":
                    i += 1
                out.append("".join(buf))
            else:
                j = i
                while j < n and s[j] != "]":
                    j += 1
                tok = s[i:j].strip()
                if tok.isdigit():
                    out.append(int(tok))
                elif tok:
                    out.append(tok)
                i = j + 1 if j < n else n
        else:
            j = i
            while j < n and s[j] not in ".[":
                j += 1
            if j > i:
                out.append(s[i:j])
            i = j
    return out

def _apply_partial_arg(root, json_path, pa):
    if not isinstance(root, dict) or not isinstance(pa, dict):
        return
    segs = _parse_json_path(json_path)
    if not segs:
        return
    cur = root
    for idx, seg in enumerate(segs[:-1]):
        nxt = segs[idx + 1]
        if isinstance(seg, int):
            if not isinstance(cur, list) or seg < 0 or seg > 256:
                return
            while len(cur) <= seg:
                cur.append([] if isinstance(nxt, int) else {})
            if isinstance(nxt, int) and not isinstance(cur[seg], list):
                cur[seg] = []
            elif not isinstance(nxt, int) and not isinstance(cur[seg], dict):
                cur[seg] = {}
            cur = cur[seg]
        else:
            if not isinstance(cur, dict):
                return
            want_list = isinstance(nxt, int)
            if seg not in cur or (want_list and not isinstance(cur[seg], list)) or (not want_list and not isinstance(cur[seg], dict)):
                cur[seg] = [] if want_list else {}
            cur = cur[seg]
    leaf = segs[-1]
    has_val = False
    is_str_append = False
    val = None
    if "stringValue" in pa and isinstance(pa["stringValue"], str):
        val = pa["stringValue"]
        is_str_append = True
        has_val = True
    elif "numberValue" in pa:
        val = pa["numberValue"]
        has_val = True
    elif "boolValue" in pa:
        val = bool(pa["boolValue"])
        has_val = True
    elif "nullValue" in pa:
        val = None
        has_val = True
    if not has_val:
        return
    if isinstance(leaf, int):
        if not isinstance(cur, list) or leaf < 0 or leaf > 256:
            return
        while len(cur) <= leaf:
            cur.append(None)
        if is_str_append and isinstance(cur[leaf], str):
            cur[leaf] = cur[leaf] + val
        else:
            cur[leaf] = val
    elif isinstance(cur, dict):
        if is_str_append and isinstance(cur.get(leaf), str):
            cur[leaf] = cur[leaf] + val
        else:
            cur[leaf] = val

def _safe_wire_tool_args(args, max_bytes=524288):
    if not isinstance(args, dict):
        return {}
    try:
        raw = json.dumps(args, ensure_ascii=False)
        if len(raw.encode("utf-8")) <= max_bytes:
            return args
    except Exception:
        return {}
    out = {}
    for k, v in args.items():
        if isinstance(v, str) and len(v) > 65536:
            out[k] = v[:65536]
            out["_wireTruncated"] = True
        else:
            out[k] = v
    try:
        if len(json.dumps(out, ensure_ascii=False).encode("utf-8")) <= max_bytes:
            return out
    except Exception:
        pass
    keep = {}
    for k in ("Path", "path", "file_path", "TargetFile", "AbsolutePath", "CommandLine", "command", "Cwd", "cwd", "toolSummary"):
        if k in args and isinstance(args[k], (str, int, float, bool)):
            keep[k] = args[k] if not isinstance(args[k], str) else args[k][:4096]
    keep["_wireTruncated"] = True
    return keep

class _WireEventSender:
    def __init__(self):
        self.sock = None

    def emit(self, payload):
        if not EVENT_PORT:
            return
        line = (json.dumps(payload, ensure_ascii=False) + "\\n").encode("utf-8")
        for _ in range(2):
            try:
                if self.sock is None:
                    s = socket.create_connection(("127.0.0.1", EVENT_PORT), timeout=0.25)
                    s.settimeout(0.25)
                    try:
                        s.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
                    except Exception:
                        pass
                    self.sock = s
                self.sock.sendall(line)
                return
            except Exception:
                self.close()

    def close(self):
        if self.sock is not None:
            try:
                self.sock.close()
            except Exception:
                pass
            self.sock = None

_GLOBAL_EVENT_SENDER = _WireEventSender()

class _SseThoughtTap:
    def __init__(self, run_id, encoding, trace_ctx=None):
        self.run_id = run_id
        self.encoding = (encoding or "").lower()
        self.unsupported = "br" in self.encoding or "zstd" in self.encoding
        self.decomp = None
        if "gzip" in self.encoding:
            self.decomp = zlib.decompressobj(16 + zlib.MAX_WBITS)
        elif "deflate" in self.encoding:
            self.decomp = zlib.decompressobj()
        self.decoder = codecs.getincrementaldecoder("utf-8")("replace")
        self.line_buf = ""
        self.sock = None
        self.started = False
        self.trace_ctx = trace_ctx
        self.last_usage = None
        self.model_version = None
        self.finish_reason = None
        self.trace_flushed = False
        self.fc_seq = 0
        self.active_fc = None
        self.last_keepalive_at = 0.0

    def _emit(self, payload):
        if not EVENT_PORT:
            return
        line = (json.dumps(payload, ensure_ascii=False) + "\\n").encode("utf-8")
        for _ in range(2):
            try:
                if self.sock is None:
                    s = socket.create_connection(("127.0.0.1", EVENT_PORT), timeout=0.25)
                    s.settimeout(0.25)
                    try:
                        s.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
                    except Exception:
                        pass
                    self.sock = s
                self.sock.sendall(line)
                return
            except Exception:
                self._close_sock()

    def _close_sock(self):
        if self.sock is not None:
            try:
                self.sock.close()
            except Exception:
                pass
            self.sock = None

    def _flush_active_fc(self):
        if not self.active_fc:
            return
        fc = self.active_fc
        self.active_fc = None
        self._emit({
            "token": EVENT_TOKEN,
            "runId": self.run_id,
            "type": "wire_tool_call",
            "callId": fc["callId"],
            "name": fc["name"],
            "args": _safe_wire_tool_args(fc["args"]),
        })

    def _flush_trace_response(self):
        if self.trace_flushed or not self.trace_ctx:
            return
        self.trace_flushed = True
        try:
            trace_path, seq, status_code, resp_headers = self.trace_ctx
            rec = {
                "type": "wire-response",
                "seq": seq,
                "at": int(time.time() * 1000),
                "status": status_code,
                "headers": resp_headers,
            }
            if self.model_version:
                rec["modelVersion"] = self.model_version
            if self.finish_reason:
                rec["finishReason"] = self.finish_reason
            if self.last_usage:
                rec["usageMetadata"] = self.last_usage
            _append_jsonl(trace_path, [rec])
        except Exception:
            pass

    def _handle_function_call(self, fc):
        if not isinstance(fc, dict):
            return
        partial_args = fc.get("partialArgs")
        will_continue = bool(fc.get("willContinue"))
        fc_name = fc.get("name") if isinstance(fc.get("name"), str) and fc.get("name") else None
        fc_id = fc.get("id") if isinstance(fc.get("id"), str) and fc.get("id") else None
        fc_args = fc.get("args") if isinstance(fc.get("args"), dict) else None

        # Passive Gemini partialArgs streaming (emitted if upstream ever enables it)
        if isinstance(partial_args, list) or will_continue:
            if self.active_fc is None or (fc_name and fc_name != self.active_fc["name"] and not partial_args):
                if self.active_fc is not None:
                    self._flush_active_fc()
                self.fc_seq += 1
                self.active_fc = {
                    "callId": fc_id or ("wire_fc_" + str(self.run_id) + "_" + str(self.fc_seq)),
                    "name": fc_name or "tool",
                    "args": {},
                    "lastEmitAt": 0.0,
                }
            elif fc_name and self.active_fc["name"] == "tool":
                self.active_fc["name"] = fc_name
            if isinstance(partial_args, list):
                for pa in partial_args:
                    if isinstance(pa, dict):
                        _apply_partial_arg(self.active_fc["args"], pa.get("jsonPath") or "", pa)
            if fc_args:
                for k, v in fc_args.items():
                    self.active_fc["args"][k] = v
            now = time.monotonic()
            if will_continue:
                if (now - self.active_fc["lastEmitAt"]) >= 0.05:
                    self.active_fc["lastEmitAt"] = now
                    safe = _safe_wire_tool_args(self.active_fc["args"])
                    self._emit({
                        "token": EVENT_TOKEN,
                        "runId": self.run_id,
                        "type": "tool_args_delta",
                        "callId": self.active_fc["callId"],
                        "name": self.active_fc["name"],
                        "rawArgs": json.dumps(safe, ensure_ascii=False),
                        "phase": "args",
                    })
            else:
                self._flush_active_fc()
            return

        # Closing marker after partialArgs stream (empty args / matching name)
        if self.active_fc is not None and not fc_args and (not fc_name or fc_name == self.active_fc["name"]):
            self._flush_active_fc()
            return

        # Standard complete functionCall frame: emit immediately with full untruncated args
        if fc_name:
            if self.active_fc is not None:
                self._flush_active_fc()
            self.fc_seq += 1
            call_id = fc_id or ("wire_fc_" + str(self.run_id) + "_" + str(self.fc_seq))
            self._emit({
                "token": EVENT_TOKEN,
                "runId": self.run_id,
                "type": "wire_tool_call",
                "callId": call_id,
                "name": fc_name,
                "args": _safe_wire_tool_args(fc_args or {}),
            })

    def mark_started(self):
        if self.started or self.unsupported:
            return
        self.started = True
        self._emit({"token": EVENT_TOKEN, "runId": self.run_id, "type": "sse_start"})

    def _emit_keepalive(self):
        now = time.monotonic()
        if (now - self.last_keepalive_at) >= 1.0:
            self.last_keepalive_at = now
            self._emit({"token": EVENT_TOKEN, "runId": self.run_id, "type": "sse_keepalive"})

    def _process_line(self, line):
        s = line.rstrip("\\r")
        if s.startswith(":"):
            if self.started:
                self._emit_keepalive()
            return
        if not s.startswith("data:"):
            return
        payload = s[5:].lstrip()
        if not payload or not payload.startswith("{"):
            return
        if not self.started:
            self.mark_started()
        try:
            obj = json.loads(payload)
        except Exception:
            obj = None
        if isinstance(obj, dict):
            resp = obj.get("response") if isinstance(obj.get("response"), dict) else obj
            saw_meaningful = False
            if isinstance(resp, dict):
                if isinstance(resp.get("usageMetadata"), dict):
                    self.last_usage = resp["usageMetadata"]
                if isinstance(resp.get("modelVersion"), str) and resp["modelVersion"]:
                    self.model_version = resp["modelVersion"]
                cands = resp.get("candidates")
                if isinstance(cands, list):
                    for cand in cands:
                        if not isinstance(cand, dict):
                            continue
                        fr = cand.get("finishReason")
                        if isinstance(fr, str) and fr:
                            self.finish_reason = fr
                            saw_meaningful = True
                        content = cand.get("content")
                        parts = content.get("parts") if isinstance(content, dict) else None
                        if isinstance(parts, list):
                            for part in parts:
                                if not isinstance(part, dict):
                                    continue
                                if part.get("thought") is True:
                                    txt = part.get("text")
                                    if isinstance(txt, str) and txt:
                                        saw_meaningful = True
                                        self._emit({"token": EVENT_TOKEN, "runId": self.run_id, "type": "thought", "text": txt})
                                elif isinstance(part.get("functionCall"), dict):
                                    saw_meaningful = True
                                    self._handle_function_call(part["functionCall"])
                                else:
                                    txt = part.get("text")
                                    if isinstance(txt, str) and txt:
                                        saw_meaningful = True
            if not saw_meaningful:
                self._emit_keepalive()

    def __call__(self, chunk):
        # Pass-through invariant: NEVER alter, drop, or raise on upstream bytes.
        if self.unsupported:
            if not chunk:
                self._flush_trace_response()
            return chunk
        try:
            if chunk:
                data = self.decomp.decompress(chunk) if self.decomp is not None else chunk
                if data:
                    text = self.decoder.decode(data, final=False)
                    if text:
                        self.line_buf += text
                        while "\\n" in self.line_buf:
                            line, self.line_buf = self.line_buf.split("\\n", 1)
                            self._process_line(line)
            else:
                tail = b""
                if self.decomp is not None:
                    try:
                        tail = self.decomp.flush()
                    except Exception:
                        tail = b""
                text = self.decoder.decode(tail, final=True)
                if text:
                    self.line_buf += text
                if self.line_buf:
                    for line in self.line_buf.split("\\n"):
                        self._process_line(line)
                    self.line_buf = ""
                if self.active_fc is not None:
                    self._flush_active_fc()
                if self.started:
                    self._emit({"token": EVENT_TOKEN, "runId": self.run_id, "type": "sse_end"})
                self._flush_trace_response()
                self._close_sock()
        except Exception:
            pass
        return chunk

class ChatteringAgyFilter:
    def __init__(self):
        self.conn_run = {}
        self.trace_state = {}

    def _get_trace_state(self, trace_path):
        st = self.trace_state.get(trace_path)
        if st is not None:
            return st
        st = {"seq": 0, "shapes": set(), "blobs": set()}
        if os.path.exists(trace_path):
            try:
                with open(trace_path, "r", encoding="utf-8", errors="ignore") as f:
                    for line in f:
                        if not line.strip():
                            continue
                        try:
                            rec = json.loads(line)
                        except Exception:
                            continue
                        t = rec.get("type")
                        if t == "wire-shape" and rec.get("hash"):
                            st["shapes"].add(rec["hash"])
                        elif t == "wire-blob" and rec.get("hash"):
                            st["blobs"].add(rec["hash"])
                        elif t == "wire-call":
                            sq = rec.get("seq")
                            if isinstance(sq, int) and sq > st["seq"]:
                                st["seq"] = sq
            except Exception:
                pass
        if len(self.trace_state) > 64:
            self.trace_state.pop(next(iter(self.trace_state)), None)
        self.trace_state[trace_path] = st
        return st

    def _record_wire_request(self, flow, data, req, si_key, spec, final_body):
        trace_dir = spec.get("traceDir") or ""
        if not trace_dir:
            return None
        session_id, step_idx = _extract_agy_session(data, spec)
        if not session_id:
            return None
        trace_path = os.path.join(trace_dir, session_id + "-wire-trace.jsonl")
        st = self._get_trace_state(trace_path)
        records = []

        shape_obj = {
            "systemKey": si_key,
            "system": req.get(si_key),
            "tools": req.get("tools"),
        }
        shape_hash = _sha256_canon(shape_obj)
        if shape_hash not in st["shapes"]:
            st["shapes"].add(shape_hash)
            records.append({"type": "wire-shape", "hash": shape_hash, **shape_obj})

        content_hashes = []
        contents = req.get("contents")
        if isinstance(contents, list):
            for item in contents:
                bh = _sha256_canon(item)
                content_hashes.append(bh)
                if bh not in st["blobs"]:
                    st["blobs"].add(bh)
                    records.append({"type": "wire-blob", "hash": bh, "item": item})

        has_env = isinstance(data.get("request"), dict) and (data.get("request") is req)
        top_key_order = list(data.keys())
        req_key_order = list(req.keys())
        top_extra = {k: v for k, v in data.items() if k != "request"} if has_env else {}
        req_extra = {k: v for k, v in req.items() if k not in (si_key, "tools", "contents")}

        st["seq"] += 1
        seq = st["seq"]
        url = getattr(flow.request, "pretty_url", None) or (
            "https://" + str(getattr(flow.request, "pretty_host", "") or "daily-cloudcode-pa.googleapis.com") + str(getattr(flow.request, "path", "") or "")
        )
        call_rec = {
            "type": "wire-call",
            "seq": seq,
            "at": int(time.time() * 1000),
            "method": str(getattr(flow.request, "method", "POST") or "POST"),
            "url": str(url),
            "headers": _redact_headers(getattr(flow.request, "headers", None)),
            "model": str(data.get("model") or req.get("model") or ""),
            "requestId": str(data.get("requestId") or ""),
            "stepIdx": step_idx,
            "hasRequestEnvelope": has_env,
            "topKeyOrder": top_key_order,
            "topExtra": top_extra,
            "reqKeyOrder": req_key_order,
            "reqExtra": req_extra,
            "shapeHash": shape_hash,
            "contentHashes": content_hashes,
            "requestDigest": _sha256_canon(data),
            "bodyBytes": len(final_body.encode("utf-8")),
        }
        records.append(call_rec)
        _append_jsonl(trace_path, records)
        return (trace_path, seq)

    def http_connect(self, flow):
        rid = _run_id_from_flow(flow)
        if rid and flow.client_conn and flow.client_conn.id:
            self.conn_run[flow.client_conn.id] = rid

    def client_disconnected(self, client):
        if client and client.id in self.conn_run:
            self.conn_run.pop(client.id, None)

    def request(self, flow):
        rid = None
        if flow.client_conn and flow.client_conn.id in self.conn_run:
            rid = self.conn_run[flow.client_conn.id]
        if not rid:
            rid = _run_id_from_flow(flow)
        if not rid:
            return
        spec_path = os.path.join(RUNS_DIR, rid + ".json")
        if not os.path.exists(spec_path):
            return
        ct = flow.request.headers.get("content-type", "")
        if "json" not in ct or not flow.request.content:
            return
        try:
            spec = json.loads(open(spec_path, "r", encoding="utf-8").read())
            data = json.loads(flow.request.get_text())
        except Exception:
            return
        if not isinstance(data, dict):
            return
        req = data.get("request") if isinstance(data.get("request"), dict) else data
        if not isinstance(req, dict):
            return
        tools = req.get("tools")
        if not isinstance(tools, list):
            return
        has_decls = any(
            isinstance(t, dict) and isinstance(t.get("functionDeclarations"), list) and len(t["functionDeclarations"]) > 0
            for t in tools
        )
        if not has_decls:
            return

        # Mark real agent model turns so responseheaders can tap streaming thought chunks.
        flow.metadata["chattering_tap_run_id"] = rid

        strip_sub = spec.get("stripSubagents", True)
        if strip_sub:
            for t in tools:
                if isinstance(t, dict) and isinstance(t.get("functionDeclarations"), list):
                    t["functionDeclarations"] = [
                        fd for fd in t["functionDeclarations"]
                        if not (isinstance(fd, dict) and fd.get("name") in STRIP_TOOLS)
                    ]
            req["tools"] = [
                t for t in tools
                if not (isinstance(t, dict) and isinstance(t.get("functionDeclarations"), list) and len(t["functionDeclarations"]) == 0)
            ]

        si_key = "systemInstruction" if "systemInstruction" in req else ("system_instruction" if "system_instruction" in req else "systemInstruction")
        si = req.get(si_key)
        if not isinstance(si, dict):
            si = {"parts": []}
        parts = si.get("parts")
        if not isinstance(parts, list):
            parts = []

        if strip_sub:
            for p in parts:
                if isinstance(p, dict) and isinstance(p.get("text"), str):
                    p["text"] = SUBAGENTS_RE.sub("", p["text"])

        additions = []
        note = str(spec.get("chatteringNote") or "").strip()
        mode = str(spec.get("modeText") or "").strip()
        if note:
            additions.append(note)
        if mode:
            additions.append(mode)
        if additions:
            block = "\\n<chattering>\\n" + "\\n\\n".join(additions) + "\\n</chattering>\\n"
            placed = False
            for p in reversed(parts):
                if isinstance(p, dict) and isinstance(p.get("text"), str):
                    p["text"] = p["text"] + block
                    placed = True
                    break
            if not placed:
                parts.append({"text": block.strip()})

        si["parts"] = parts
        req[si_key] = si

        ctx_dir = spec.get("ctxDir") or ""
        if ctx_dir and isinstance(req.get("contents"), list):
            conv_id = str(spec.get("convId") or "")
            raw_allowed = spec.get("allowedCtxIds")
            allowed_ids = set(raw_allowed) if isinstance(raw_allowed, list) else set()
            req["contents"] = _hydrate_contents(req["contents"], ctx_dir, conv_id, allowed_ids)
        if isinstance(req.get("contents"), list):
            req["contents"] = _sanitize_contents_media(req["contents"])

        final_body = json.dumps(data, ensure_ascii=False)
        flow.request.set_text(final_body)
        try:
            _GLOBAL_EVENT_SENDER.emit({
                "token": EVENT_TOKEN,
                "runId": rid,
                "type": "wire_request_start",
                "model": str(data.get("model") or req.get("model") or ""),
            })
        except Exception:
            pass
        try:
            tctx = self._record_wire_request(flow, data, req, si_key, spec, final_body)
            if tctx:
                flow.metadata["chattering_trace_req"] = tctx
        except Exception:
            pass

    def responseheaders(self, flow):
        # Always stream responses immediately: mitmproxy otherwise buffers SSE
        # until EOF, stalling both live text deltas and Antigravity's .db-wal!
        try:
            rid = flow.metadata.get("chattering_tap_run_id")
            treq = flow.metadata.get("chattering_trace_req")
            ct = (flow.response.headers.get("content-type") or "").lower()
            status_code = getattr(flow.response, "status_code", None)
            resp_headers = _redact_headers(getattr(flow.response, "headers", None)) if treq else None
            trace_ctx = (treq[0], treq[1], status_code, resp_headers) if treq else None
            if rid and (EVENT_PORT or trace_ctx) and "text/event-stream" in ct:
                enc = flow.response.headers.get("content-encoding") or ""
                tap = _SseThoughtTap(rid, enc, trace_ctx=trace_ctx)
                if status_code is None or (200 <= status_code < 300):
                    tap.mark_started()
                flow.response.stream = tap
            else:
                if trace_ctx:
                    try:
                        _append_jsonl(trace_ctx[0], [{
                            "type": "wire-response",
                            "seq": trace_ctx[1],
                            "at": int(time.time() * 1000),
                            "status": status_code,
                            "headers": resp_headers,
                        }])
                    except Exception:
                        pass
                flow.response.stream = True
        except Exception:
            flow.response.stream = True

addons = [ChatteringAgyFilter()]
`;
}

function startEventServer(eventToken, runListeners) {
  return new Promise((resolve, reject) => {
    const srv = net.createServer(conn => {
      let buf = '';
      conn.setEncoding('utf8');
      conn.on('data', chunk => {
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          let msg;
          try { msg = JSON.parse(line); } catch { continue; }
          if (!msg || msg.token !== eventToken || !msg.runId) continue;
          const listener = runListeners.get(msg.runId);
          if (typeof listener === 'function') {
            try { listener(msg); } catch {}
          }
        }
      });
      conn.on('error', () => {});
    });
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      resolve({ server: srv, port });
    });
  });
}

function pickFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function waitForPort(port, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise(resolve => {
    const attempt = () => {
      const sock = net.connect(port, '127.0.0.1');
      sock.once('connect', () => { sock.destroy(); resolve(true); });
      sock.once('error', () => {
        sock.destroy();
        if (Date.now() >= deadline) resolve(false);
        else setTimeout(attempt, 60);
      });
    };
    attempt();
  });
}

let sharedDaemon = null; // { key, port, runsDir, rootDir, trustPath, proc, readyPromise, eventServer, runListeners }

function cleanupSharedDaemon() {
  if (!sharedDaemon) return;
  const d = sharedDaemon;
  sharedDaemon = null;
  try { if (d.runListeners) d.runListeners.clear(); } catch {}
  try { if (d.eventServer) d.eventServer.close(); } catch {}
  try { if (d.proc && !d.proc.killed) d.proc.kill('SIGTERM'); } catch {}
  try { if (d.rootDir) fs.rmSync(d.rootDir, { recursive: true, force: true }); } catch {}
}

process.once('exit', cleanupSharedDaemon);

async function ensureSharedDaemon({ mitmdump, caDir, upstreamProxy, cacheRoot, env = process.env }) {
  const key = `${mitmdump}|${caDir}|${upstreamProxy || ''}`;
  if (sharedDaemon && sharedDaemon.key === key && sharedDaemon.proc && !sharedDaemon.proc.killed) {
    const ok = await sharedDaemon.readyPromise;
    if (ok) return sharedDaemon;
  }
  cleanupSharedDaemon();

  const port = await pickFreePort();
  if (!port) return null;

  const eventToken = crypto.randomBytes(16).toString('hex');
  const runListeners = new Map();
  let eventServer = null;
  let eventPort = 0;
  try {
    const evSrv = await startEventServer(eventToken, runListeners);
    eventServer = evSrv.server;
    eventPort = evSrv.port;
  } catch {
    eventServer = null;
    eventPort = 0;
  }

  fs.mkdirSync(cacheRoot, { recursive: true });
  const rootDir = fs.mkdtempSync(path.join(cacheRoot, 'ch2-agy-filter-'));
  fs.chmodSync(rootDir, 0o700);
  const runsDir = path.join(rootDir, 'runs');
  fs.mkdirSync(runsDir, { recursive: true, mode: 0o700 });
  const addonPath = path.join(rootDir, 'addon.py');
  fs.writeFileSync(addonPath, buildMitmAddonPython(runsDir, eventPort, eventToken), { mode: 0o600 });
  const bundle = buildTrustBundle(caDir, env);
  if (!bundle) {
    try { if (eventServer) eventServer.close(); } catch {}
    try { fs.rmSync(rootDir, { recursive: true, force: true }); } catch {}
    return null;
  }
  const trustPath = path.join(rootDir, 'trust.pem');
  fs.writeFileSync(trustPath, bundle, { mode: 0o600 });

  const hostRe = '^(?:' + AGY_MODEL_HOSTS.map(h => h.replace(/\./g, '\\.')).join('|') + '):443$';
  const args = [
    '--listen-host', '127.0.0.1',
    '--listen-port', String(port),
    '--set', `confdir=${caDir}`,
    '--set', `allow_hosts=${hostRe}`,
    '--set', `ssl_verify_upstream_trusted_ca=${trustPath}`,
    '-s', addonPath,
    '-q',
  ];
  if (upstreamProxy) {
    args.push('--mode', `upstream:${upstreamProxy}`, '--set', 'upstream_auth=agy:');
  }

  const cleanEnv = { ...process.env };
  for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
    delete cleanEnv[k];
  }

  let proc;
  try {
    proc = spawn(mitmdump, args, {
      env: cleanEnv,
      stdio: ['ignore', 'ignore', 'ignore'],
    });
  } catch {
    try { if (eventServer) eventServer.close(); } catch {}
    try { fs.rmSync(rootDir, { recursive: true, force: true }); } catch {}
    return null;
  }
  if (proc.unref) proc.unref();
  proc.once('exit', () => {
    if (sharedDaemon && sharedDaemon.proc === proc) {
      sharedDaemon = null;
      try { runListeners.clear(); } catch {}
      try { if (eventServer) eventServer.close(); } catch {}
      try { fs.rmSync(rootDir, { recursive: true, force: true }); } catch {}
    }
  });

  const readyPromise = waitForPort(port, 3500).then(async listening => {
    let ok = listening;
    if (ok) {
      const probe = await probeProxyChain(port, bundle);
      if (!probe.ok) {
        ok = false;
        disableWireFilter(`TLS self-test through the proxy failed (${probe.why})`);
      }
    } else {
      disableWireFilter('mitmdump did not start listening');
    }
    if (!ok) {
      try { runListeners.clear(); } catch {}
      try { if (eventServer) eventServer.close(); } catch {}
      try { proc.kill('SIGTERM'); } catch {}
      try { fs.rmSync(rootDir, { recursive: true, force: true }); } catch {}
      if (sharedDaemon && sharedDaemon.proc === proc) sharedDaemon = null;
      return false;
    }
    return true;
  });

  sharedDaemon = { key, port, runsDir, rootDir, trustPath, proc, readyPromise, eventServer, runListeners };
  const ok = await readyPromise;
  return ok ? sharedDaemon : null;
}

function canUseWireFilter({ bin, env = process.env } = {}) {
  const flag = (env && env.CHATTERING_AGY_WIRE_FILTER) ?? process.env.CHATTERING_AGY_WIRE_FILTER;
  if (flag === '0' || flag === 'false') return false;
  if (disabledReason) return false;
  if (!bin) return false;
  const { rawBin } = resolveUnwrappedAgy(bin);
  if (flag !== '1' && flag !== 'true' && !/(?:^|[\\/])agy(?:\.exe)?$/i.test(String(rawBin || ''))) {
    return false;
  }
  return Boolean(findMitmdump(env) && findTrustedCaDir(env));
}

async function acquireTurnFilter({
  bin,
  chatteringNote = '',
  modeText = '',
  stripSubagents = true,
  convId = '',
  nativeSessionId = '',
  ctxDir = '',
  traceDir = '',
  allowedCtxIds = [],
  onEvent = null,
  cacheRoot = os.tmpdir(),
  env = process.env,
} = {}) {
  const flag = (env && env.CHATTERING_AGY_WIRE_FILTER) ?? process.env.CHATTERING_AGY_WIRE_FILTER;
  if (flag === '0' || flag === 'false') return null;
  if (disabledReason) return null;

  const { rawBin, upstreamProxy } = resolveUnwrappedAgy(bin);
  // Only activate automatically for real `agy` binaries (never slow down mock test scripts).
  if (flag !== '1' && flag !== 'true' && !/(?:^|[\\/])agy(?:\.exe)?$/i.test(String(rawBin || ''))) {
    return null;
  }

  const mitmdump = findMitmdump(env);
  const caDir = findTrustedCaDir(env);
  if (!mitmdump || !caDir) return null;

  const daemon = await ensureSharedDaemon({ mitmdump, caDir, upstreamProxy, cacheRoot, env });
  if (!daemon) return null;

  const runId = 'run_' + crypto.randomBytes(8).toString('hex');
  const specPath = path.join(daemon.runsDir, `${runId}.json`);
  const effectiveCtxDir = ctxDir || hydrationDirFor(cacheRoot);
  const effectiveTraceDir = traceDir || wireTraceDirFor(cacheRoot);
  pruneWireTraceDir(effectiveTraceDir);
  const specObj = {
    chatteringNote: String(chatteringNote || ''),
    modeText: String(modeText || ''),
    stripSubagents: Boolean(stripSubagents),
    convId: String(convId || ''),
    nativeSessionId: String(nativeSessionId || ''),
    ctxDir: effectiveCtxDir,
    traceDir: effectiveTraceDir,
    allowedCtxIds: Array.isArray(allowedCtxIds) ? allowedCtxIds.filter(id => CTX_ID_RE.test(String(id || ''))) : [],
  };
  const writeSpec = () => {
    const tmp = `${specPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(specObj), { mode: 0o600 });
    fs.renameSync(tmp, specPath);
  };
  try {
    writeSpec();
  } catch {
    return null;
  }

  if (typeof onEvent === 'function' && daemon.runListeners) {
    daemon.runListeners.set(runId, onEvent);
  }

  const proxyUrl = `http://${runId}@127.0.0.1:${daemon.port}`;
  const proxyEnv = {
    HTTP_PROXY: proxyUrl,
    HTTPS_PROXY: proxyUrl,
    ALL_PROXY: proxyUrl,
    http_proxy: proxyUrl,
    https_proxy: proxyUrl,
    all_proxy: proxyUrl,
    // Never send loopback traffic (MCP bridge, Chattering API) to the proxy.
    NO_PROXY: 'localhost,127.0.0.1,::1',
    no_proxy: 'localhost,127.0.0.1,::1',
    // The interception CA is not system-trusted: hand agy the bundle.
    SSL_CERT_FILE: daemon.trustPath,
  };

  let released = false;
  return {
    rawBin,
    proxyEnv,
    readablePaths: [daemon.rootDir],
    port: daemon.port,
    runId,
    ctxDir: effectiveCtxDir,
    registerCtx(ctxId) {
      if (released || !ctxId || !CTX_ID_RE.test(String(ctxId))) return false;
      if (!specObj.allowedCtxIds.includes(ctxId)) {
        specObj.allowedCtxIds.push(ctxId);
        try { writeSpec(); } catch { return false; }
      }
      return true;
    },
    release() {
      if (released) return;
      released = true;
      try { if (daemon.runListeners) daemon.runListeners.delete(runId); } catch {}
      try { fs.unlinkSync(specPath); } catch {}
    },
  };
}

module.exports = {
  STRIPPED_AGY_SUBAGENT_TOOLS,
  CTX_ID_RE,
  CTX_SENTINEL_RE,
  hydrationDirFor,
  wireTraceDirFor,
  wireTracePathFor,
  pruneWireTraceDir,
  formatContextSentinel,
  extractContextSentinelIds,
  stripContextSentinelsFromText,
  saveHydrationPayload,
  loadHydrationPayload,
  pruneHydrationDir,
  planAgyHydration,
  hydrateAgyContents,
  inspectInlineMedia,
  sanitizeAgyContentsMedia,
  rewriteAgyRequestPayload,
  extractAgySseThoughts,
  buildMitmAddonPython,
  resolveUnwrappedAgy,
  findMitmdump,
  findTrustedCaDir,
  canUseWireFilter,
  acquireTurnFilter,
  cleanupSharedDaemon,
  buildTrustBundle,
  probeProxyChain,
  isWireFilterFailure,
  disableWireFilter,
  wireFilterDisabledReason,
  AGY_MODEL_HOSTS,
};
