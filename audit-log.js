'use strict';
// audit-log.js — Hub-owned append-only team audit trail (design/124).
//
// Records security- and administration-relevant actions across the hub into
// DATA_DIR/audit-log.jsonl with strict 0600 permissions, automatic deep secret
// scrubbing, filtered querying, and JSON / RFC-4180 CSV export.
//
// Designed as a clean reusable hook (`recordAuditEvent(entry)`) so SSO,
// offboarding, AI services, project environments, Remote Hands, and future
// Wave 2 subsystems (Company AI Gateway, Team Signals & Connectors) can all
// emit structured, secret-free audit events without touching the filesystem
// directly.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_SCRUB_DEPTH = 8;
const MAX_STRING_LEN = 2000;
const MAX_QUERY_LIMIT = 5000;
const DEFAULT_QUERY_LIMIT = 100;
const MAX_MEMORY_TAIL = 2000;

// Keys whose values are safe metadata (counts, booleans, masked hints, names),
// never raw secret values. Checked before applying SECRET_KEY_RE.
const SAFE_METADATA_KEYS = new Set([
  'hasclientsecret',
  'hastoken',
  'hassecret',
  'hasapikey',
  'configured',
  'tokenprefix',
  'tokenhint',
  'apikeysource',
  'apikeyhint',
  'hint',
  'secretname',
  'secret_name',
  'secretnames',
  'secret_names',
  'secretcount',
  'secret_count',
  'credentialsrevoked',
  'credentials',
  'revokedcredentials',
  'sessionhours',
  'session_hours',
  'sessionsrevoked',
  'authmethod',
  'auth_method',
  'authorizationendpoint',
  'tokenendpoint',
]);

// Any property whose key matches this pattern is redacted before persistence.
const SECRET_KEY_RE = /(?:^|[_.-])(secret|token|password|passwd|pwd|api[_-]?key|private[_-]?key|credential|auth(?:orization)?|cookie|session[_-]?id|client[_-]?secret|refresh[_-]?token|access[_-]?token|id[_-]?token|vault[_-]?key|poll[_-]?secret|master[_-]?key|signing[_-]?key|bearer)(?:$|[_.-])|secret$|token$|password$|apikey$|privatekey$/i;

// Patterns scrubbed even inside free-text strings (e.g. error messages, URLs).
const SECRET_VALUE_PATTERNS = [
  // Authorization headers
  { re: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/-]+=*/gi, replace: '$1 [REDACTED]' },
  // JWTs (header.payload.signature)
  { re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, replace: '[REDACTED_JWT]' },
  // Chattering device/node/webhook/gateway/pairing/team-relay credentials
  { re: /\b(?:chn|chk|chwh|cgw|rnp|rft)_[A-Za-z0-9_-]{12,}\b/g, replace: '[REDACTED_TOKEN]' },
  // PEM private keys (RSA/EC/PKCS8/OpenSSH)
  { re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, replace: '[REDACTED_PRIVATE_KEY]' },
  // Embedded URL credentials (https://user:pass@host)
  { re: /(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, replace: '$1[REDACTED]@' },
  // Common provider API keys (OpenAI, Anthropic, GitHub, GitLab, Linear, Slack, Google, AWS, Stripe)
  { re: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g, replace: '[REDACTED_KEY]' },
  { re: /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{16,}\b/g, replace: '[REDACTED_KEY]' },
  { re: /\bglpat-[A-Za-z0-9_-]{16,}\b/g, replace: '[REDACTED_KEY]' },
  { re: /\blin_api_[A-Za-z0-9_-]{16,}\b/g, replace: '[REDACTED_KEY]' },
  { re: /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/g, replace: '[REDACTED_KEY]' },
  { re: /\bxapp-[A-Za-z0-9-]{12,}\b/g, replace: '[REDACTED_KEY]' },
  { re: /\bAIza[0-9A-Za-z_-]{20,}\b/g, replace: '[REDACTED_KEY]' },
  { re: /\bAKIA[0-9A-Z]{16}\b/g, replace: '[REDACTED_KEY]' },
  // Query-string secrets (?token=..., &client_secret=..., &code=..., &api_key=...)
  { re: /([?&](?:token|access_token|refresh_token|id_token|client_secret|api_key|apikey|secret|password|code|invite|handoff)=)[^&\s#]+/gi, replace: '$1[REDACTED]' },
  // Inline key=value assignments in error text
  { re: /(\b(?:client_secret|api_key|access_token|refresh_token|id_token|password|passwd|secret_key|authorization)\s*[:=]\s*["']?)[^\s"',;}{]+/gi, replace: '$1[REDACTED]' },
];

function scrubString(input, extraSecrets = []) {
  let s = String(input == null ? '' : input);
  if (s.length > MAX_STRING_LEN) s = s.slice(0, MAX_STRING_LEN) + '…';
  for (const sec of extraSecrets) {
    if (typeof sec === 'string' && sec.length >= 6 && s.includes(sec)) {
      s = s.split(sec).join('[REDACTED]');
    }
  }
  for (const { re, replace } of SECRET_VALUE_PATTERNS) {
    s = s.replace(re, replace);
  }
  return s;
}

function isSecretKey(key) {
  const k = String(key || '').trim();
  if (!k) return false;
  const lower = k.toLowerCase();
  if (SAFE_METADATA_KEYS.has(lower)) return false;
  return SECRET_KEY_RE.test(k);
}

// Recursively scrubs sensitive keys and credential patterns from arbitrary values.
function scrubSecrets(value, { extraSecrets = [], _depth = 0, _seen = new WeakSet() } = {}) {
  if (value === null || value === undefined) return value;
  const t = typeof value;
  if (t === 'boolean' || t === 'number') return Number.isFinite(value) || t === 'boolean' ? value : null;
  if (t === 'string') return scrubString(value, extraSecrets);
  if (t === 'bigint') return String(value);
  if (t !== 'object') return undefined;

  if (_depth >= MAX_SCRUB_DEPTH) return '[TRUNCATED]';
  if (_seen.has(value)) return '[CIRCULAR]';
  _seen.add(value);

  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  if (value instanceof Error) {
    return {
      name: scrubString(value.name || 'Error', extraSecrets),
      message: scrubString(value.message || '', extraSecrets),
      ...(value.code ? { code: String(value.code).slice(0, 64) } : {}),
    };
  }
  if (Buffer.isBuffer(value) || ArrayBuffer.isView(value)) return '[BINARY]';

  if (Array.isArray(value)) {
    return value.slice(0, 200).map(item => scrubSecrets(item, { extraSecrets, _depth: _depth + 1, _seen }));
  }

  const out = {};
  const entries = Object.entries(value).slice(0, 100);
  for (const [k, v] of entries) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (isSecretKey(k)) {
      if (v !== undefined && v !== null && v !== '') out[k] = '[REDACTED]';
      continue;
    }
    const cleaned = scrubSecrets(v, { extraSecrets, _depth: _depth + 1, _seen });
    if (cleaned !== undefined) out[k] = cleaned;
  }
  return out;
}

function cleanField(value, maxLen = 160, extraSecrets = []) {
  if (value === undefined || value === null) return '';
  return scrubString(String(value).replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ').trim(), extraSecrets).slice(0, maxLen);
}

function parseTimestampMs(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  const num = Number(raw);
  if (Number.isFinite(num) && /^\d{10,16}$/.test(String(raw).trim())) {
    return num < 1e12 ? num * 1000 : num;
  }
  const parsed = Date.parse(String(raw));
  return Number.isFinite(parsed) ? parsed : null;
}

function makeAuditId() {
  return 'aud_' + crypto.randomBytes(8).toString('hex');
}

// Strict RFC-4180 CSV field escaping with Spreadsheet Formula Injection (CSV
// injection / DDE) neutralization: any cell starting with `=`, `+`, `-`, `@`,
// `\t`, or `\r` (including after leading whitespace) is prefixed with `'` so
// Excel / LibreOffice / Google Sheets treat it strictly as literal text.
const CSV_FORMULA_RE = /^(?:[ \t\r\n]*[=+\-@]|[\t\r])/;
function csvCell(raw) {
  let s = raw === undefined || raw === null ? '' : String(raw);
  if (s && CSV_FORMULA_RE.test(s)) {
    s = "'" + s;
  }
  if (/[",\r\n]/.test(s)) {
    return '"' + s.replace(/"/g, '""') + '"';
  }
  return s;
}

const CSV_COLUMNS = ['id', 'ts', 'action', 'actorId', 'actorName', 'targetType', 'targetId', 'ip', 'ok', 'detail'];

function formatCsv(entries) {
  const lines = [CSV_COLUMNS.join(',')];
  for (const e of entries) {
    const row = [
      e.id || '',
      e.ts || '',
      e.action || '',
      e.actorId || '',
      e.actorName || '',
      e.targetType || '',
      e.targetId || '',
      e.ip || '',
      e.ok ? 'true' : 'false',
      e.detail && Object.keys(e.detail).length ? JSON.stringify(e.detail) : '',
    ];
    lines.push(row.map(csvCell).join(','));
  }
  return lines.join('\r\n') + '\r\n';
}

function createAuditLog({
  file,
  now = () => Date.now(),
  onRecord = null,
} = {}) {
  if (!file) throw new Error('createAuditLog requires a file path');
  const filePath = path.resolve(String(file));
  const recentCache = [];
  let fileEnsured = false;
  let diskCache = null; // { ino, size, mtimeMs, entries: [...] }

  // hub-own: ensures DATA_DIR exists and hub audit-log.jsonl is created with strict 0600 permissions
  function ensureFile() {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    try {
      const fd = fs.openSync(filePath, 'a', 0o600);
      fs.closeSync(fd);
      if (process.platform !== 'win32') {
        try { fs.chmodSync(filePath, 0o600); } catch {}
      }
      fileEnsured = true;
    } catch {}
  }

  function parseJsonlChunk(text, out) {
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === 'object') out.push(parsed);
      } catch {}
    }
  }

  // hub-own: loads recent tail from hub-owned DATA_DIR/audit-log.jsonl on startup
  function loadTail() {
    try {
      const st = fs.statSync(filePath);
      const raw = fs.readFileSync(filePath, 'utf8');
      const all = [];
      parseJsonlChunk(raw, all);
      diskCache = { ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, entries: all };
      fileEnsured = true;
      for (const parsed of all.slice(-MAX_MEMORY_TAIL)) {
        if (parsed && parsed.id) recentCache.push(parsed);
      }
    } catch {}
  }

  loadTail();

  // hub-own: appends a single sanitized audit event atomically to hub-owned DATA_DIR/audit-log.jsonl
  function appendRecordToDisk(rec) {
    if (!fileEnsured) ensureFile();
    const line = JSON.stringify(rec) + '\n';
    try {
      fs.appendFileSync(filePath, line, { encoding: 'utf8', mode: 0o600 });
    } catch (e) {
      if (e && e.code === 'ENOENT') {
        fileEnsured = false;
        ensureFile();
        fs.appendFileSync(filePath, line, { encoding: 'utf8', mode: 0o600 });
      } else {
        throw e;
      }
    }
    if (diskCache) {
      try {
        const st = fs.statSync(filePath);
        if (st.ino === diskCache.ino && st.size === diskCache.size + Buffer.byteLength(line, 'utf8')) {
          diskCache.entries.push(rec);
          diskCache.size = st.size;
          diskCache.mtimeMs = st.mtimeMs;
        } else {
          diskCache = null;
        }
      } catch {
        diskCache = null;
      }
    }
  }

  function record(entry = {}) {
    const src = entry && typeof entry === 'object' ? entry : {};
    const extraSecrets = Array.isArray(src.extraSecrets) ? src.extraSecrets : [];
    const tsMs = typeof src.ts === 'number' ? src.ts : (typeof src.ts === 'string' && Number.isFinite(Date.parse(src.ts)) ? Date.parse(src.ts) : now());
    const detailRaw = src.detail && typeof src.detail === 'object' && !Array.isArray(src.detail)
      ? scrubSecrets(src.detail, { extraSecrets })
      : (src.detail !== undefined ? { value: scrubSecrets(src.detail, { extraSecrets }) } : {});

    const rec = {
      id: typeof src.id === 'string' && /^aud_[a-f0-9]{8,32}$/.test(src.id) ? src.id : makeAuditId(),
      ts: new Date(tsMs).toISOString(),
      action: cleanField(src.action || 'unknown', 80, extraSecrets) || 'unknown',
      actorId: cleanField(src.actorId || (src.actor && src.actor.id) || '', 80, extraSecrets),
      actorName: cleanField(src.actorName || (src.actor && src.actor.name) || '', 80, extraSecrets),
      targetType: cleanField(src.targetType || '', 60, extraSecrets),
      targetId: cleanField(src.targetId || '', 120, extraSecrets),
      ip: cleanField(src.ip || '', 64, extraSecrets),
      ok: src.ok !== false,
      detail: detailRaw && typeof detailRaw === 'object' ? detailRaw : {},
    };

    try {
      appendRecordToDisk(rec);
    } catch {}

    recentCache.push(rec);
    if (recentCache.length > MAX_MEMORY_TAIL) {
      recentCache.splice(0, recentCache.length - MAX_MEMORY_TAIL);
    }
    if (typeof onRecord === 'function') {
      try { onRecord(rec); } catch {}
    }
    return rec;
  }

  // hub-own: reads hub-owned DATA_DIR/audit-log.jsonl incrementally for filtered admin audit queries and exports
  function readAllFromDisk() {
    try {
      const st = fs.statSync(filePath);
      if (diskCache && diskCache.ino === st.ino && diskCache.size === st.size && diskCache.mtimeMs === st.mtimeMs) {
        return diskCache.entries;
      }
      if (diskCache && diskCache.ino === st.ino && st.size > diskCache.size) {
        const delta = st.size - diskCache.size;
        const fd = fs.openSync(filePath, 'r');
        try {
          const buf = Buffer.allocUnsafe(delta);
          const bytesRead = fs.readSync(fd, buf, 0, delta, diskCache.size);
          if (bytesRead > 0) {
            parseJsonlChunk(buf.subarray(0, bytesRead).toString('utf8'), diskCache.entries);
          }
          diskCache.size += bytesRead;
          diskCache.mtimeMs = st.mtimeMs;
          return diskCache.entries;
        } finally {
          fs.closeSync(fd);
        }
      }
      const text = fs.readFileSync(filePath, 'utf8');
      const out = [];
      parseJsonlChunk(text, out);
      diskCache = { ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, entries: out };
      return out;
    } catch {
      return [...recentCache];
    }
  }

  function query(filters = {}) {
    const f = filters && typeof filters === 'object' ? filters : {};
    const sinceMs = parseTimestampMs(f.since);
    const untilMs = parseTimestampMs(f.until);
    const action = typeof f.action === 'string' && f.action.trim() ? f.action.trim().toLowerCase() : '';
    const actionPrefix = typeof f.actionPrefix === 'string' && f.actionPrefix.trim() ? f.actionPrefix.trim().toLowerCase() : '';
    const actorId = typeof f.actorId === 'string' && f.actorId.trim() ? f.actorId.trim() : '';
    const targetType = typeof f.targetType === 'string' && f.targetType.trim() ? f.targetType.trim().toLowerCase() : '';
    const targetId = typeof f.targetId === 'string' && f.targetId.trim() ? f.targetId.trim() : '';
    const okFilter = f.ok === true || f.ok === 'true' || f.ok === '1' ? true
      : (f.ok === false || f.ok === 'false' || f.ok === '0' ? false : null);
    const q = typeof f.q === 'string' && f.q.trim() ? f.q.trim().toLowerCase() : '';
    const order = f.order === 'asc' ? 'asc' : 'desc';

    const rawLimit = Number(f.limit);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.min(MAX_QUERY_LIMIT, Math.floor(rawLimit))
      : DEFAULT_QUERY_LIMIT;
    const rawOffset = Number(f.offset);
    const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 0;

    const all = readAllFromDisk();
    const matched = [];
    for (const rec of all) {
      if (sinceMs !== null || untilMs !== null) {
        const t = Date.parse(rec.ts || '');
        if (!Number.isFinite(t)) continue;
        if (sinceMs !== null && t < sinceMs) continue;
        if (untilMs !== null && t > untilMs) continue;
      }
      if (action && String(rec.action || '').toLowerCase() !== action) continue;
      if (actionPrefix && !String(rec.action || '').toLowerCase().startsWith(actionPrefix)) continue;
      if (actorId && String(rec.actorId || '') !== actorId) continue;
      if (targetType && String(rec.targetType || '').toLowerCase() !== targetType) continue;
      if (targetId && String(rec.targetId || '') !== targetId) continue;
      if (okFilter !== null && Boolean(rec.ok) !== okFilter) continue;
      if (q) {
        const hay = [
          rec.id, rec.action, rec.actorId, rec.actorName, rec.targetType, rec.targetId, rec.ip,
          rec.detail ? JSON.stringify(rec.detail) : '',
        ].join(' ').toLowerCase();
        if (!hay.includes(q)) continue;
      }
      matched.push(rec);
    }

    if (order === 'desc') matched.reverse();
    const total = matched.length;
    const entries = matched.slice(offset, offset + limit);
    return {
      entries,
      total,
      offset,
      limit,
      hasMore: offset + entries.length < total,
    };
  }

  function exportJson(filters = {}) {
    const res = query({ limit: MAX_QUERY_LIMIT, ...filters });
    return JSON.stringify({
      exportedAt: new Date(now()).toISOString(),
      total: res.total,
      count: res.entries.length,
      entries: res.entries,
    }, null, 2) + '\n';
  }

  function exportCsv(filters = {}) {
    const res = query({ limit: MAX_QUERY_LIMIT, ...filters });
    return formatCsv(res.entries);
  }

  // hub-own: stats hub-owned DATA_DIR/audit-log.jsonl for backup and status panels
  function stats() {
    let bytes = 0;
    let exists = false;
    let mode = null;
    try {
      const st = fs.statSync(filePath);
      exists = true;
      bytes = st.size;
      mode = st.mode & 0o777;
    } catch {}
    return {
      file: filePath,
      exists,
      bytes,
      mode,
      recentCount: recentCache.length,
      lastEventAt: recentCache.length ? recentCache[recentCache.length - 1].ts : null,
    };
  }

  return {
    file: filePath,
    record,
    query,
    exportJson,
    exportCsv,
    stats,
    flush: () => Promise.resolve(),
  };
}

module.exports = {
  createAuditLog,
  scrubSecrets,
  scrubString,
  formatCsv,
  csvCell,
  CSV_COLUMNS,
};
