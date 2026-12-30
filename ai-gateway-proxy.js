'use strict';
// ai-gateway-proxy.js — Live streaming HTTP/HTTPS + WebSocket reverse proxy,
// scoped short-lived `cgw_...` grants, hub-owned SQLite WAL spend ledger, and
// real-time mid-run budget / runaway-loop circuit breakers (design/125).
//
// Zero external npm dependencies (uses Node built-ins only: http, https, zlib,
// crypto, fs, path, node:sqlite).
//
// Security invariants:
//   - Raw upstream company API keys are resolved strictly in memory inside this
//     proxy and NEVER sent to clients, sandboxes, env vars, logs, or SQLite.
//   - Grants (`cgw_<random>`) are stored by SHA-256 hash and verified with
//     `crypto.timingSafeEqual`. Revocation or offboarding invalidates grants
//     and tears down open HTTP/WebSocket tunnels immediately.
//   - Fail-closed budget & circuit-breaker enforcement: any error evaluating
//     limits or any exceeded budget refuses forwarding with HTTP 429 BEFORE
//     touching the upstream provider.
//   - Zero-buffering streaming: SSE chunks are written to the downstream client
//     immediately on receipt while a passive side-channel parser extracts exact
//     token usage.

const http = require('node:http');
const https = require('node:https');
const zlib = require('node:zlib');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

let DatabaseSync = null;
try { ({ DatabaseSync } = require('node:sqlite')); } catch {}

const gw = require('./ai-gateway.js');

const DEFAULT_GRANT_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours
const MIN_GRANT_TTL_MS = 5 * 1000;
const MAX_GRANT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_REQUEST_BODY_BYTES = 50 * 1024 * 1024; // 50 MiB (supports audio/multimodal)
const MAX_JSON_TAP_BYTES = 512 * 1024;
const RUN_STATS_TTL_MS = 6 * 60 * 60 * 1000;

function sha256Buf(s) {
  return crypto.createHash('sha256').update(String(s || ''), 'utf8').digest();
}

function createSpendLedger(dbPath) {
  if (!DatabaseSync) {
    throw new Error('node:sqlite DatabaseSync is required for Company AI Gateway spend ledger.');
  }

  // hub-own: create private 0700 directory for hub-owned Company AI Gateway SQLite WAL ledger
  function ensureDbDir() {
    const dir = path.dirname(path.resolve(dbPath));
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(dir, 0o700); } catch {}
  }

  ensureDbDir();
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=10000;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS spend_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      day TEXT NOT NULL,
      month TEXT NOT NULL,
      user_id TEXT NOT NULL,
      user_name TEXT,
      project_id TEXT,
      groups_json TEXT,
      run_id TEXT,
      grant_id TEXT,
      harness TEXT,
      provider_id TEXT NOT NULL,
      provider_type TEXT,
      model TEXT,
      endpoint TEXT,
      status_code INTEGER NOT NULL,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_write_tokens INTEGER NOT NULL DEFAULT 0,
      reasoning_tokens INTEGER NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL NOT NULL DEFAULT 0,
      latency_ms INTEGER NOT NULL DEFAULT 0,
      blocked_reason TEXT,
      request_bytes INTEGER NOT NULL DEFAULT 0,
      response_bytes INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_spend_day_user ON spend_events(day, user_id);
    CREATE INDEX IF NOT EXISTS idx_spend_month_user ON spend_events(month, user_id);
    CREATE INDEX IF NOT EXISTS idx_spend_month_project ON spend_events(month, project_id);
    CREATE INDEX IF NOT EXISTS idx_spend_day_project ON spend_events(day, project_id);
    CREATE INDEX IF NOT EXISTS idx_spend_run ON spend_events(run_id);
    CREATE INDEX IF NOT EXISTS idx_spend_ts ON spend_events(ts);

    CREATE TABLE IF NOT EXISTS spend_group_links (
      event_id INTEGER NOT NULL,
      group_id TEXT NOT NULL,
      day TEXT NOT NULL,
      month TEXT NOT NULL,
      cost_usd REAL NOT NULL DEFAULT 0,
      total_tokens INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_sgl_group_month ON spend_group_links(group_id, month);
    CREATE INDEX IF NOT EXISTS idx_sgl_group_day ON spend_group_links(group_id, day);

    CREATE TABLE IF NOT EXISTS circuit_breaker_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      severity TEXT NOT NULL,
      code TEXT NOT NULL,
      dimension TEXT,
      scope_id TEXT,
      window_kind TEXT,
      user_id TEXT,
      project_id TEXT,
      run_id TEXT,
      spent_usd REAL,
      limit_usd REAL,
      message TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_cb_ts ON circuit_breaker_events(ts);
  `);

  const insertEventStmt = db.prepare(`
    INSERT INTO spend_events (
      ts, day, month, user_id, user_name, project_id, groups_json, run_id, grant_id,
      harness, provider_id, provider_type, model, endpoint, status_code,
      input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
      reasoning_tokens, total_tokens, cost_usd, latency_ms, blocked_reason,
      request_bytes, response_bytes
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
  `);
  const insertGroupLinkStmt = db.prepare(`
    INSERT INTO spend_group_links (event_id, group_id, day, month, cost_usd, total_tokens)
    VALUES (?,?,?,?,?,?)
  `);
  const insertBreakerStmt = db.prepare(`
    INSERT INTO circuit_breaker_events (
      ts, severity, code, dimension, scope_id, window_kind,
      user_id, project_id, run_id, spent_usd, limit_usd, message
    ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
  `);

  const sumCompanyDay = db.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS usd FROM spend_events WHERE day = ? AND blocked_reason IS NULL');
  const sumCompanyMonth = db.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS usd FROM spend_events WHERE month = ? AND blocked_reason IS NULL');
  const sumPersonDay = db.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS usd FROM spend_events WHERE day = ? AND user_id = ? AND blocked_reason IS NULL');
  const sumPersonMonth = db.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS usd FROM spend_events WHERE month = ? AND user_id = ? AND blocked_reason IS NULL');
  const sumProjectDay = db.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS usd FROM spend_events WHERE day = ? AND project_id = ? AND blocked_reason IS NULL');
  const sumProjectMonth = db.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS usd FROM spend_events WHERE month = ? AND project_id = ? AND blocked_reason IS NULL');
  const sumGroupDay = db.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS usd FROM spend_group_links WHERE day = ? AND group_id = ?');
  const sumGroupMonth = db.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS usd FROM spend_group_links WHERE month = ? AND group_id = ?');

  // Pre-prepared read statements for hot admin/spend summary queries.
  const summaryTotalsStmt = db.prepare(`
    SELECT
      COUNT(*) AS requests,
      SUM(CASE WHEN blocked_reason IS NOT NULL THEN 1 ELSE 0 END) AS blocked,
      COALESCE(SUM(CASE WHEN blocked_reason IS NULL THEN input_tokens ELSE 0 END), 0) AS inputTokens,
      COALESCE(SUM(CASE WHEN blocked_reason IS NULL THEN output_tokens ELSE 0 END), 0) AS outputTokens,
      COALESCE(SUM(CASE WHEN blocked_reason IS NULL THEN cache_read_tokens ELSE 0 END), 0) AS cacheReadTokens,
      COALESCE(SUM(CASE WHEN blocked_reason IS NULL THEN cache_write_tokens ELSE 0 END), 0) AS cacheWriteTokens,
      COALESCE(SUM(CASE WHEN blocked_reason IS NULL THEN total_tokens ELSE 0 END), 0) AS totalTokens,
      COALESCE(SUM(CASE WHEN blocked_reason IS NULL THEN cost_usd ELSE 0 END), 0) AS costUsd
    FROM spend_events
    WHERE month = ?
  `);
  const summaryTodayStmt = db.prepare(`
    SELECT
      COUNT(*) AS requests,
      SUM(CASE WHEN blocked_reason IS NOT NULL THEN 1 ELSE 0 END) AS blocked,
      COALESCE(SUM(CASE WHEN blocked_reason IS NULL THEN total_tokens ELSE 0 END), 0) AS totalTokens,
      COALESCE(SUM(CASE WHEN blocked_reason IS NULL THEN cost_usd ELSE 0 END), 0) AS costUsd
    FROM spend_events
    WHERE day = ?
  `);
  const summaryByPersonStmt = db.prepare(`
    SELECT
      user_id AS userId,
      MAX(user_name) AS userName,
      COUNT(*) AS requests,
      SUM(CASE WHEN blocked_reason IS NOT NULL THEN 1 ELSE 0 END) AS blocked,
      COALESCE(SUM(CASE WHEN blocked_reason IS NULL THEN total_tokens ELSE 0 END), 0) AS totalTokens,
      COALESCE(SUM(CASE WHEN blocked_reason IS NULL THEN cost_usd ELSE 0 END), 0) AS monthlyUsd,
      COALESCE(SUM(CASE WHEN blocked_reason IS NULL AND day = ? THEN cost_usd ELSE 0 END), 0) AS dailyUsd
    FROM spend_events
    WHERE month = ?
    GROUP BY user_id
    ORDER BY monthlyUsd DESC, requests DESC
  `);
  const summaryByProjectStmt = db.prepare(`
    SELECT
      COALESCE(NULLIF(project_id, ''), '(unassigned)') AS projectId,
      COUNT(*) AS requests,
      COALESCE(SUM(CASE WHEN blocked_reason IS NULL THEN total_tokens ELSE 0 END), 0) AS totalTokens,
      COALESCE(SUM(CASE WHEN blocked_reason IS NULL THEN cost_usd ELSE 0 END), 0) AS monthlyUsd,
      COALESCE(SUM(CASE WHEN blocked_reason IS NULL AND day = ? THEN cost_usd ELSE 0 END), 0) AS dailyUsd
    FROM spend_events
    WHERE month = ?
    GROUP BY COALESCE(NULLIF(project_id, ''), '(unassigned)')
    ORDER BY monthlyUsd DESC, requests DESC
  `);
  const summaryByGroupStmt = db.prepare(`
    SELECT
      group_id AS groupId,
      COUNT(*) AS requests,
      COALESCE(SUM(total_tokens), 0) AS totalTokens,
      COALESCE(SUM(cost_usd), 0) AS monthlyUsd,
      COALESCE(SUM(CASE WHEN day = ? THEN cost_usd ELSE 0 END), 0) AS dailyUsd
    FROM spend_group_links
    WHERE month = ?
    GROUP BY group_id
    ORDER BY monthlyUsd DESC, requests DESC
  `);
  const summaryByProviderStmt = db.prepare(`
    SELECT
      provider_id AS providerId,
      MAX(provider_type) AS providerType,
      COUNT(*) AS requests,
      SUM(CASE WHEN blocked_reason IS NOT NULL THEN 1 ELSE 0 END) AS blocked,
      COALESCE(SUM(CASE WHEN blocked_reason IS NULL THEN total_tokens ELSE 0 END), 0) AS totalTokens,
      COALESCE(SUM(CASE WHEN blocked_reason IS NULL THEN cost_usd ELSE 0 END), 0) AS monthlyUsd
    FROM spend_events
    WHERE month = ?
    GROUP BY provider_id
    ORDER BY monthlyUsd DESC, requests DESC
  `);
  const summaryByModelStmt = db.prepare(`
    SELECT
      provider_id AS providerId,
      COALESCE(NULLIF(model, ''), 'unknown') AS model,
      COUNT(*) AS requests,
      COALESCE(SUM(CASE WHEN blocked_reason IS NULL THEN total_tokens ELSE 0 END), 0) AS totalTokens,
      COALESCE(SUM(CASE WHEN blocked_reason IS NULL THEN cost_usd ELSE 0 END), 0) AS monthlyUsd
    FROM spend_events
    WHERE month = ? AND blocked_reason IS NULL
    GROUP BY provider_id, COALESCE(NULLIF(model, ''), 'unknown')
    ORDER BY monthlyUsd DESC, requests DESC
  `);
  const summaryDailyStmt = db.prepare(`
    SELECT
      day,
      COUNT(*) AS requests,
      SUM(CASE WHEN blocked_reason IS NOT NULL THEN 1 ELSE 0 END) AS blocked,
      COALESCE(SUM(CASE WHEN blocked_reason IS NULL THEN total_tokens ELSE 0 END), 0) AS totalTokens,
      COALESCE(SUM(CASE WHEN blocked_reason IS NULL THEN cost_usd ELSE 0 END), 0) AS costUsd
    FROM spend_events
    WHERE month = ?
    GROUP BY day
    ORDER BY day ASC
  `);
  const summaryRecentStmt = db.prepare(`
    SELECT
      id, ts, day, user_id AS userId, user_name AS userName, project_id AS projectId,
      run_id AS runId, harness, provider_id AS providerId, model, endpoint,
      status_code AS statusCode, input_tokens AS inputTokens, output_tokens AS outputTokens,
      cache_read_tokens AS cacheReadTokens, cache_write_tokens AS cacheWriteTokens,
      total_tokens AS totalTokens, cost_usd AS costUsd, latency_ms AS latencyMs,
      blocked_reason AS blockedReason
    FROM spend_events
    ORDER BY id DESC
    LIMIT ?
  `);
  const recentBreakersStmt = db.prepare(`
    SELECT
      id, ts, severity, code, dimension, scope_id AS scopeId,
      window_kind AS window, user_id AS userId, project_id AS projectId,
      run_id AS runId, spent_usd AS spentUsd, limit_usd AS limitUsd, message
    FROM circuit_breaker_events
    ORDER BY id DESC
    LIMIT ?
  `);

  function recordSpendEvent(ev) {
    const ts = Number(ev.ts) || Date.now();
    const day = ev.day || gw.utcDayKey(ts);
    const month = ev.month || gw.utcMonthKey(ts);
    const groups = Array.isArray(ev.groups)
      ? [...new Set(ev.groups.map(g => String(g || '').trim().toLowerCase()).filter(Boolean))]
      : [];
    const costUsd = Math.max(0, Number(ev.costUsd) || 0);
    const totalTokens = Math.max(0, Math.round(Number(ev.totalTokens) || 0));

    db.exec('BEGIN IMMEDIATE');
    try {
      const info = insertEventStmt.run(
        ts,
        day,
        month,
        String(ev.userId || 'unknown'),
        ev.userName ? String(ev.userName) : null,
        ev.projectId ? String(ev.projectId) : null,
        JSON.stringify(groups),
        ev.runId ? String(ev.runId) : null,
        ev.grantId ? String(ev.grantId) : null,
        ev.harness ? String(ev.harness) : null,
        String(ev.providerId || 'unknown'),
        ev.providerType ? String(ev.providerType) : null,
        ev.model ? String(ev.model) : null,
        ev.endpoint ? String(ev.endpoint) : null,
        Math.round(Number(ev.statusCode) || 0),
        Math.max(0, Math.round(Number(ev.inputTokens) || 0)),
        Math.max(0, Math.round(Number(ev.outputTokens) || 0)),
        Math.max(0, Math.round(Number(ev.cacheReadTokens) || 0)),
        Math.max(0, Math.round(Number(ev.cacheWriteTokens) || 0)),
        Math.max(0, Math.round(Number(ev.reasoningTokens) || 0)),
        totalTokens,
        costUsd,
        Math.max(0, Math.round(Number(ev.latencyMs) || 0)),
        ev.blockedReason ? String(ev.blockedReason) : null,
        Math.max(0, Math.round(Number(ev.requestBytes) || 0)),
        Math.max(0, Math.round(Number(ev.responseBytes) || 0)),
      );
      const eventId = Number(info.lastInsertRowid);
      if (!ev.blockedReason && groups.length) {
        for (const gid of groups) {
          insertGroupLinkStmt.run(eventId, gid, day, month, costUsd, totalTokens);
        }
      }
      db.exec('COMMIT');
      return eventId;
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch {}
      throw e;
    }
  }

  function recordBreakerEvent(ev) {
    const ts = Number(ev.ts) || Date.now();
    insertBreakerStmt.run(
      ts,
      String(ev.severity || 'tripped'),
      String(ev.code || 'BUDGET_EXCEEDED'),
      ev.dimension ? String(ev.dimension) : null,
      ev.scopeId ? String(ev.scopeId) : null,
      ev.window ? String(ev.window) : null,
      ev.userId ? String(ev.userId) : null,
      ev.projectId ? String(ev.projectId) : null,
      ev.runId ? String(ev.runId) : null,
      ev.spentUsd != null ? Number(ev.spentUsd) : null,
      ev.limitUsd != null ? Number(ev.limitUsd) : null,
      String(ev.message || 'Circuit breaker triggered.'),
    );
  }

  function getWindowSpend({ now = Date.now(), userId = '', projectId = '', groups = [] } = {}) {
    const day = gw.utcDayKey(now);
    const month = gw.utcMonthKey(now);
    const out = {
      day,
      month,
      company: {
        dailyUsd: Number(sumCompanyDay.get(day).usd) || 0,
        monthlyUsd: Number(sumCompanyMonth.get(month).usd) || 0,
      },
      person: userId
        ? {
            dailyUsd: Number(sumPersonDay.get(day, String(userId)).usd) || 0,
            monthlyUsd: Number(sumPersonMonth.get(month, String(userId)).usd) || 0,
          }
        : { dailyUsd: 0, monthlyUsd: 0 },
      project: projectId
        ? {
            dailyUsd: Number(sumProjectDay.get(day, String(projectId)).usd) || 0,
            monthlyUsd: Number(sumProjectMonth.get(month, String(projectId)).usd) || 0,
          }
        : { dailyUsd: 0, monthlyUsd: 0 },
      groups: {},
    };
    const gList = Array.isArray(groups)
      ? [...new Set(groups.map(g => String(g || '').trim().toLowerCase()).filter(Boolean))]
      : [];
    for (const gid of gList) {
      out.groups[gid] = {
        dailyUsd: Number(sumGroupDay.get(day, gid).usd) || 0,
        monthlyUsd: Number(sumGroupMonth.get(month, gid).usd) || 0,
      };
    }
    return out;
  }

  function getSpendSummary({ now = Date.now(), month = null, day = null, limitRecent = 25 } = {}) {
    const targetMonth = month || gw.utcMonthKey(now);
    const targetDay = day || gw.utcDayKey(now);

    const totalsRow = summaryTotalsStmt.get(targetMonth);
    const todayRow = summaryTodayStmt.get(targetDay);
    const byPerson = summaryByPersonStmt.all(targetDay, targetMonth);
    const byProject = summaryByProjectStmt.all(targetDay, targetMonth);
    const byGroup = summaryByGroupStmt.all(targetDay, targetMonth);
    const byProvider = summaryByProviderStmt.all(targetMonth);
    const byModel = summaryByModelStmt.all(targetMonth);
    const daily = summaryDailyStmt.all(targetMonth);
    const recentEvents = summaryRecentStmt.all(Math.max(1, Math.min(200, Number(limitRecent) || 25)));

    return {
      month: targetMonth,
      day: targetDay,
      totals: {
        requests: Number(totalsRow.requests) || 0,
        blocked: Number(totalsRow.blocked) || 0,
        inputTokens: Number(totalsRow.inputTokens) || 0,
        outputTokens: Number(totalsRow.outputTokens) || 0,
        cacheReadTokens: Number(totalsRow.cacheReadTokens) || 0,
        cacheWriteTokens: Number(totalsRow.cacheWriteTokens) || 0,
        totalTokens: Number(totalsRow.totalTokens) || 0,
        costUsd: Math.round((Number(totalsRow.costUsd) || 0) * 10000) / 10000,
      },
      today: {
        requests: Number(todayRow.requests) || 0,
        blocked: Number(todayRow.blocked) || 0,
        totalTokens: Number(todayRow.totalTokens) || 0,
        costUsd: Math.round((Number(todayRow.costUsd) || 0) * 10000) / 10000,
      },
      byPerson,
      byProject,
      byGroup,
      byProvider,
      byModel,
      daily,
      recentEvents,
    };
  }

  function getRecentBreakerEvents(limit = 50) {
    return recentBreakersStmt.all(Math.max(1, Math.min(200, Number(limit) || 50)));
  }

  function close() {
    try { db.exec('PRAGMA wal_checkpoint(PASSIVE)'); } catch {}
    try { db.close(); } catch {}
  }

  return {
    dbPath,
    recordSpendEvent,
    recordBreakerEvent,
    getWindowSpend,
    getSpendSummary,
    getRecentBreakerEvents,
    close,
  };
}

// ---- Non-Buffering Response Usage Tap -------------------------------------

function createResponseUsageTap(providerType, contentType = '', contentEncoding = '', fallbackModel = '') {
  const ct = String(contentType || '').toLowerCase();
  const ce = String(contentEncoding || '').toLowerCase().trim();
  const isSse = ct.includes('text/event-stream');
  const isJson = ct.includes('application/json') || ct.includes('+json') || (!ct && !isSse);

  let sseAcc = isSse ? gw.createSseUsageAccumulator(providerType, fallbackModel) : null;
  let jsonChunks = [];
  let jsonBytes = 0;
  let jsonOverflow = false;
  let responseBytes = 0;
  let rawErrorSnippet = '';

  function handleDecodedText(text) {
    if (sseAcc) {
      sseAcc.pushText(text);
    } else if (isJson && !jsonOverflow) {
      const buf = Buffer.from(text, 'utf8');
      if (jsonBytes + buf.length <= MAX_JSON_TAP_BYTES) {
        jsonChunks.push(buf);
        jsonBytes += buf.length;
      } else {
        jsonOverflow = true;
      }
    }
    if (rawErrorSnippet.length < 300) {
      rawErrorSnippet += text.slice(0, 300 - rawErrorSnippet.length);
    }
  }

  let decompressor = null;
  let decodeDone = Promise.resolve();
  if ((isSse || isJson) && (ce === 'gzip' || ce === 'deflate' || ce === 'br')) {
    decompressor = ce === 'gzip'
      ? zlib.createGunzip()
      : ce === 'deflate'
        ? zlib.createInflate()
        : zlib.createBrotliDecompress();
    decodeDone = new Promise(resolve => {
      decompressor.on('data', d => handleDecodedText(d.toString('utf8')));
      decompressor.on('end', resolve);
      decompressor.on('error', resolve);
    });
  }

  function pushChunk(chunk) {
    if (!chunk || !chunk.length) return;
    responseBytes += chunk.length;
    if (!isSse && !isJson) return;
    if (decompressor) {
      try { decompressor.write(chunk); } catch {}
    } else {
      handleDecodedText(chunk.toString('utf8'));
    }
  }

  async function finish() {
    if (decompressor) {
      try { decompressor.end(); } catch {}
      await decodeDone;
    }
    let usage = {
      model: String(fallbackModel || ''),
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0,
      found: false,
    };
    if (sseAcc) {
      usage = sseAcc.finish();
    } else if (isJson && !jsonOverflow && jsonChunks.length) {
      try {
        const parsed = JSON.parse(Buffer.concat(jsonChunks).toString('utf8'));
        usage = gw.extractUsageFromJson(providerType, parsed, fallbackModel);
      } catch {}
    }
    return {
      usage,
      responseBytes,
      errorSnippet: rawErrorSnippet,
    };
  }

  return { pushChunk, finish };
}

function sendGatewayError(res, status, { code, type, message, extra = {} } = {}) {
  if (res.writableEnded) return;
  const payload = {
    type: 'error',
    error: {
      type: type || 'gateway_error',
      code: code || 'GATEWAY_ERROR',
      message: message || 'Company AI Gateway request rejected.',
      ...extra,
    },
  };
  if (!res.headersSent) {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Chattering-Gateway-Error': String(code || 'GATEWAY_ERROR'),
    });
  }
  res.end(JSON.stringify(payload));
}

function readBoundedBody(req, maxBytes = MAX_REQUEST_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(Object.assign(new Error(`Request body exceeds ${maxBytes} bytes.`), { status: 413, code: 'BODY_TOO_LARGE' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// ---- Main Gateway Proxy Factory -------------------------------------------

function createAiGatewayProxy({
  dataDir,
  dbPath = null,
  vault,
  getConfig = () => gw.normalizeAiGatewayConfig({}),
  getLegacyBudgets = () => null,
  resolveUserGroups = () => [],
  isUserDisabled = () => false,
  onAlert = () => {},
  onRunTrip = () => {},
  recordAuditEvent = () => {},
  log = () => {},
  host = '127.0.0.1',
  port = 0,
  maxConcurrentPerRun = 8,
  nowFn = () => Date.now(),
} = {}) {
  if (!vault) throw new Error('createAiGatewayProxy requires vault.');
  if (!dataDir && !dbPath) throw new Error('createAiGatewayProxy requires dataDir or dbPath.');

  const resolvedDbPath = dbPath || path.join(path.resolve(dataDir), 'ai-gateway', 'spend.db');
  const ledger = createSpendLedger(resolvedDbPath);

  const grantsByHashHex = new Map(); // sha256Hex -> grantRecord
  const grantsById = new Map();      // grantId -> grantRecord
  const activeRunStats = new Map();  // runId -> live stats & circuit-breaker state
  const softWarnEmitted = new Set(); // dedup keys for soft warning alerts
  const activeSocketsByGrant = new Map(); // grantId -> Set<net.Socket>
  const activeSocketsByRun = new Map();   // runId -> Set<net.Socket>
  // Synchronous in-flight reservation ledger closing concurrent budget TOCTOU races.
  const inFlightScopes = new Map();       // scopeKey -> { count, reservedUsd }

  function scopeKeysForGrant(grant) {
    const keys = ['company'];
    if (grant && grant.userId) keys.push('person:' + grant.userId);
    if (grant && grant.projectId) keys.push('project:' + grant.projectId);
    for (const g of (grant && grant.groups) || []) keys.push('group:' + g);
    if (grant && grant.runId) keys.push('run:' + grant.runId);
    return keys;
  }

  function getScopeInFlight(key) {
    return inFlightScopes.get(key) || { count: 0, reservedUsd: 0 };
  }

  function reserveInFlight(grant, runState, reserveUsd) {
    const amt = Math.max(0, Number(reserveUsd) || 0);
    const keys = scopeKeysForGrant(grant);
    for (const k of keys) {
      const cur = inFlightScopes.get(k) || { count: 0, reservedUsd: 0 };
      cur.count += 1;
      cur.reservedUsd = Math.round((cur.reservedUsd + amt) * 1e8) / 1e8;
      inFlightScopes.set(k, cur);
    }
    if (runState) {
      runState.inFlightRequests = (runState.inFlightRequests || 0) + 1;
      runState.reservedUsd = Math.round(((runState.reservedUsd || 0) + amt) * 1e8) / 1e8;
    }
    let released = false;
    return function release() {
      if (released) return;
      released = true;
      for (const k of keys) {
        const cur = inFlightScopes.get(k);
        if (!cur) continue;
        cur.count = Math.max(0, cur.count - 1);
        cur.reservedUsd = Math.max(0, Math.round((cur.reservedUsd - amt) * 1e8) / 1e8);
        if (cur.count === 0 && cur.reservedUsd === 0) inFlightScopes.delete(k);
      }
      if (runState) {
        runState.inFlightRequests = Math.max(0, (runState.inFlightRequests || 0) - 1);
        runState.reservedUsd = Math.max(0, Math.round(((runState.reservedUsd || 0) - amt) * 1e8) / 1e8);
      }
    };
  }

  let server = null;
  let listenPromise = null;
  let boundPort = 0;
  let closed = false;

  function publicGrant(rec, now = nowFn()) {
    return {
      grantId: rec.grantId,
      tokenPrefix: rec.tokenPrefix,
      userId: rec.userId,
      userName: rec.userName,
      account: rec.account,
      projectId: rec.projectId,
      groups: [...rec.groups],
      runId: rec.runId,
      harness: rec.harness,
      allowedProviders: rec.allowedProviders ? [...rec.allowedProviders] : null,
      maxRunUsd: rec.maxRunUsd,
      maxRunRequests: rec.maxRunRequests,
      createdAt: rec.createdAt,
      expiresAt: rec.expiresAt,
      revokedAt: rec.revokedAt,
      revokeReason: rec.revokeReason,
      active: !rec.revokedAt && rec.expiresAt > now,
    };
  }

  function sweepExpired(now = nowFn()) {
    for (const [hashHex, rec] of grantsByHashHex) {
      if (rec.revokedAt || rec.expiresAt <= now) {
        grantsByHashHex.delete(hashHex);
      }
    }
    for (const [id, rec] of grantsById) {
      if ((rec.revokedAt && now - rec.revokedAt > RUN_STATS_TTL_MS) || now - rec.expiresAt > RUN_STATS_TTL_MS) {
        grantsById.delete(id);
      }
    }
    for (const [runId, st] of activeRunStats) {
      if (now - st.updatedAt > RUN_STATS_TTL_MS) {
        activeRunStats.delete(runId);
      }
    }
  }

  function trackSocket(grantId, runId, socket) {
    if (!socket) return;
    if (grantId) {
      if (!activeSocketsByGrant.has(grantId)) activeSocketsByGrant.set(grantId, new Set());
      activeSocketsByGrant.get(grantId).add(socket);
    }
    if (runId) {
      if (!activeSocketsByRun.has(runId)) activeSocketsByRun.set(runId, new Set());
      activeSocketsByRun.get(runId).add(socket);
    }
    const untrack = () => {
      if (grantId && activeSocketsByGrant.has(grantId)) {
        const s = activeSocketsByGrant.get(grantId);
        s.delete(socket);
        if (!s.size) activeSocketsByGrant.delete(grantId);
      }
      if (runId && activeSocketsByRun.has(runId)) {
        const s = activeSocketsByRun.get(runId);
        s.delete(socket);
        if (!s.size) activeSocketsByRun.delete(runId);
      }
    };
    socket.once('close', untrack);
    socket.once('error', untrack);
  }

  function destroySocketsFor(map, key) {
    const set = map.get(key);
    if (!set) return;
    for (const sock of [...set]) {
      try { sock.destroy(); } catch {}
    }
    map.delete(key);
  }

  function ensureRunState(grant, now = nowFn()) {
    const runId = grant.runId || grant.grantId;
    let st = activeRunStats.get(runId);
    if (!st) {
      st = {
        runId,
        userId: grant.userId,
        userName: grant.userName,
        projectId: grant.projectId,
        groups: [...grant.groups],
        costUsd: 0,
        requests: 0,
        inFlightRequests: 0,
        reservedUsd: 0,
        totalTokens: 0,
        requestTimestamps: [],
        recentErrors: [],
        recentFingerprints: [],
        maxRunUsd: grant.maxRunUsd,
        maxRunRequests: grant.maxRunRequests,
        tripped: null,
        startedAt: now,
        updatedAt: now,
      };
      activeRunStats.set(runId, st);
    } else {
      st.updatedAt = now;
      if (grant.maxRunUsd !== undefined && grant.maxRunUsd !== null) st.maxRunUsd = grant.maxRunUsd;
      if (grant.maxRunRequests !== undefined && grant.maxRunRequests !== null) st.maxRunRequests = grant.maxRunRequests;
    }
    return st;
  }

  function issueGrant({
    userId,
    userName = '',
    account = '',
    projectId = null,
    groups = null,
    runId = null,
    harness = 'custom',
    allowedProviders = null,
    maxRunUsd = undefined,
    maxRunRequests = undefined,
    ttlMs = DEFAULT_GRANT_TTL_MS,
  } = {}) {
    const uid = String(userId || '').trim();
    if (!uid) throw Object.assign(new Error('issueGrant requires userId.'), { status: 400 });
    const now = nowFn();
    sweepExpired(now);

    const ttl = Math.max(MIN_GRANT_TTL_MS, Math.min(MAX_GRANT_TTL_MS, Number(ttlMs) || DEFAULT_GRANT_TTL_MS));
    const token = gw.GRANT_TOKEN_PREFIX + crypto.randomBytes(36).toString('base64url');
    const hashBuf = sha256Buf(token);
    const hashHex = hashBuf.toString('hex');
    const grantId = 'g_' + crypto.randomBytes(6).toString('hex');
    const resolvedGroups = Array.isArray(groups)
      ? groups
      : (typeof resolveUserGroups === 'function' ? (resolveUserGroups(uid) || []) : []);
    const cleanGroups = [...new Set(resolvedGroups.map(g => String(g || '').trim().toLowerCase()).filter(Boolean))];
    const allowedSet = Array.isArray(allowedProviders)
      ? new Set(allowedProviders.map(p => String(p || '').trim().toLowerCase()).filter(Boolean))
      : null;

    const rec = {
      grantId,
      tokenHash: hashBuf,
      tokenHashHex: hashHex,
      tokenPrefix: token.slice(0, 10) + '…',
      userId: uid,
      userName: String(userName || uid),
      account: String(account || ''),
      projectId: projectId ? String(projectId) : null,
      groups: cleanGroups,
      runId: runId ? String(runId) : grantId,
      harness: String(harness || 'custom'),
      allowedProviders: allowedSet,
      maxRunUsd: maxRunUsd === undefined ? undefined : (maxRunUsd === null ? null : Math.max(0, Number(maxRunUsd))),
      maxRunRequests: maxRunRequests === undefined ? undefined : (maxRunRequests === null ? null : Math.max(1, Math.round(Number(maxRunRequests)))),
      createdAt: now,
      expiresAt: now + ttl,
      revokedAt: null,
      revokeReason: null,
    };

    grantsByHashHex.set(hashHex, rec);
    grantsById.set(grantId, rec);
    ensureRunState(rec, now);
    return { token, grant: publicGrant(rec, now) };
  }

  function authenticateGrant(token, now = nowFn()) {
    if (!token || !gw.GRANT_TOKEN_RE.test(token)) {
      return { ok: false, status: 401, code: 'AUTH_REQUIRED', error: 'Missing or malformed Company AI Gateway grant token (cgw_...).' };
    }
    const digest = sha256Buf(token);
    const hex = digest.toString('hex');
    const rec = grantsByHashHex.get(hex);
    if (!rec || rec.tokenHash.length !== digest.length || !crypto.timingSafeEqual(rec.tokenHash, digest)) {
      return { ok: false, status: 401, code: 'GRANT_INVALID', error: 'Company AI Gateway grant is invalid or has been revoked.' };
    }
    if (rec.revokedAt) {
      return { ok: false, status: 401, code: 'GRANT_REVOKED', error: 'Company AI Gateway grant has been revoked.' };
    }
    if (now >= rec.expiresAt) {
      grantsByHashHex.delete(hex);
      return { ok: false, status: 401, code: 'GRANT_EXPIRED', error: 'Company AI Gateway grant has expired.' };
    }
    if (typeof isUserDisabled === 'function') {
      try {
        if (isUserDisabled(rec.userId)) {
          revokeGrant(rec.grantId, 'user_disabled');
          return { ok: false, status: 401, code: 'USER_DISABLED', error: 'User account has been disabled; AI Gateway grant revoked.' };
        }
      } catch {
        return { ok: false, status: 503, code: 'AUTH_CHECK_FAILED', error: 'Could not verify user account status.' };
      }
    }
    return { ok: true, grant: rec };
  }

  function revokeGrant(grantId, reason = 'revoked') {
    const rec = grantsById.get(String(grantId || ''));
    if (!rec) return { revoked: false, grantId };
    if (!rec.revokedAt) {
      rec.revokedAt = nowFn();
      rec.revokeReason = String(reason || 'revoked');
      grantsByHashHex.delete(rec.tokenHashHex);
      destroySocketsFor(activeSocketsByGrant, rec.grantId);
      try {
        recordAuditEvent({
          action: 'ai_gateway.grant_revoked',
          grantId: rec.grantId,
          userId: rec.userId,
          runId: rec.runId,
          reason: rec.revokeReason,
        });
      } catch {}
    }
    return { revoked: true, grantId: rec.grantId };
  }

  function revokeGrantsForRun(runId, reason = 'run_finished') {
    const rid = String(runId || '');
    let count = 0;
    for (const rec of grantsById.values()) {
      if (rec.runId === rid && !rec.revokedAt) {
        revokeGrant(rec.grantId, reason);
        count++;
      }
    }
    destroySocketsFor(activeSocketsByRun, rid);
    return count;
  }

  function revokeGrantsForUser(userId, reason = 'user_revoked') {
    const uid = String(userId || '');
    let count = 0;
    for (const rec of grantsById.values()) {
      if (rec.userId === uid && !rec.revokedAt) {
        revokeGrant(rec.grantId, reason);
        count++;
      }
    }
    return count;
  }

  function listGrants({ includeRevoked = false } = {}) {
    const now = nowFn();
    sweepExpired(now);
    const out = [];
    for (const rec of grantsById.values()) {
      if (!includeRevoked && (rec.revokedAt || rec.expiresAt <= now)) continue;
      out.push(publicGrant(rec, now));
    }
    return out.sort((a, b) => b.createdAt - a.createdAt);
  }

  function emitSoftWarnings(warnings, grant, now) {
    const day = gw.utcDayKey(now);
    const month = gw.utcMonthKey(now);
    for (const w of warnings || []) {
      const period = w.window === 'daily' ? day : (w.window === 'monthly' ? month : (grant.runId || 'run'));
      const dedupKey = `${w.dimension}:${w.scopeId}:${w.window}:${period}`;
      if (softWarnEmitted.has(dedupKey)) continue;
      softWarnEmitted.add(dedupKey);
      if (softWarnEmitted.size > 10000) softWarnEmitted.clear();
      const alertEv = {
        type: 'ai-gateway-alert',
        severity: 'warning',
        code: w.code || 'BUDGET_SOFT_WARN',
        dimension: w.dimension,
        scopeId: w.scopeId,
        window: w.window,
        userId: grant.userId,
        userName: grant.userName,
        projectId: grant.projectId,
        runId: grant.runId,
        spentUsd: w.spentUsd,
        limitUsd: w.limitUsd,
        pct: w.pct,
        resetsAt: w.resetsAt || null,
        message: w.message,
        ts: now,
      };
      try { ledger.recordBreakerEvent(alertEv); } catch {}
      try { onAlert(alertEv); } catch {}
      try { recordAuditEvent({ action: 'ai_gateway.budget_soft_warning', ...alertEv }); } catch {}
    }
  }

  function tripRun(grant, runState, violation, now) {
    const alreadyTripped = Boolean(runState.tripped);
    const trip = {
      code: violation.code || 'BUDGET_EXCEEDED',
      dimension: violation.dimension || 'run',
      scopeId: violation.scopeId || grant.runId,
      window: violation.window || 'run',
      spentUsd: violation.spentUsd ?? Math.round((runState.costUsd || 0) * 10000) / 10000,
      limitUsd: violation.limitUsd ?? null,
      resetsAt: violation.resetsAt || null,
      message: violation.message || 'Company AI Gateway circuit breaker tripped.',
      trippedAt: now,
    };
    runState.tripped = trip;
    destroySocketsFor(activeSocketsByRun, grant.runId);
    if (!alreadyTripped) {
      const alertEv = {
        type: 'ai-gateway-alert',
        severity: 'tripped',
        code: trip.code,
        dimension: trip.dimension,
        scopeId: trip.scopeId,
        window: trip.window,
        userId: grant.userId,
        userName: grant.userName,
        projectId: grant.projectId,
        runId: grant.runId,
        spentUsd: trip.spentUsd,
        limitUsd: trip.limitUsd,
        resetsAt: trip.resetsAt,
        message: trip.message,
        ts: now,
      };
      try { ledger.recordBreakerEvent(alertEv); } catch {}
      try { onAlert(alertEv); } catch {}
      try { recordAuditEvent({ action: 'ai_gateway.circuit_breaker_tripped', ...alertEv }); } catch {}
      try {
        onRunTrip({
          runId: grant.runId,
          grantId: grant.grantId,
          userId: grant.userId,
          projectId: grant.projectId,
          code: trip.code,
          reason: trip.code === 'RUNAWAY_LOOP_TRIPPED' ? 'circuit-breaker' : 'budget',
          message: trip.message,
          trip,
        });
      } catch {}
    }
    return trip;
  }

  function evaluateStandingForContext({ userId, userName = '', projectId = null, groups = null, runId = null, now = nowFn(), includeInFlight = false } = {}) {
    const cfg = gw.normalizeAiGatewayConfig(getConfig());
    const legacyBudgets = typeof getLegacyBudgets === 'function' ? getLegacyBudgets() : null;
    const gList = Array.isArray(groups)
      ? groups
      : (typeof resolveUserGroups === 'function' && userId ? (resolveUserGroups(userId) || []) : []);
    const rawSpend = ledger.getWindowSpend({ now, userId, projectId, groups: gList });
    const rawRunState = runId ? activeRunStats.get(String(runId)) || null : null;

    let spend = rawSpend;
    let runState = rawRunState;
    if (includeInFlight) {
      const compRes = getScopeInFlight('company').reservedUsd;
      const usrRes = userId ? getScopeInFlight('person:' + userId).reservedUsd : 0;
      const prjRes = projectId ? getScopeInFlight('project:' + projectId).reservedUsd : 0;
      const grpSpend = {};
      for (const g of gList) {
        const base = (rawSpend.groups && rawSpend.groups[g]) || { dailyUsd: 0, monthlyUsd: 0 };
        const gRes = getScopeInFlight('group:' + g).reservedUsd;
        grpSpend[g] = {
          dailyUsd: Math.round(((base.dailyUsd || 0) + gRes) * 1e8) / 1e8,
          monthlyUsd: Math.round(((base.monthlyUsd || 0) + gRes) * 1e8) / 1e8,
        };
      }
      spend = {
        ...rawSpend,
        company: {
          dailyUsd: Math.round(((rawSpend.company?.dailyUsd || 0) + compRes) * 1e8) / 1e8,
          monthlyUsd: Math.round(((rawSpend.company?.monthlyUsd || 0) + compRes) * 1e8) / 1e8,
        },
        person: {
          dailyUsd: Math.round(((rawSpend.person?.dailyUsd || 0) + usrRes) * 1e8) / 1e8,
          monthlyUsd: Math.round(((rawSpend.person?.monthlyUsd || 0) + usrRes) * 1e8) / 1e8,
        },
        project: {
          dailyUsd: Math.round(((rawSpend.project?.dailyUsd || 0) + prjRes) * 1e8) / 1e8,
          monthlyUsd: Math.round(((rawSpend.project?.monthlyUsd || 0) + prjRes) * 1e8) / 1e8,
        },
        groups: grpSpend,
      };
      if (rawRunState) {
        runState = {
          ...rawRunState,
          requests: (rawRunState.requests || 0) + (rawRunState.inFlightRequests || 0),
          costUsd: Math.round(((rawRunState.costUsd || 0) + (rawRunState.reservedUsd || 0)) * 1e8) / 1e8,
        };
      }
    }

    const evaluation = gw.evaluateBudgetStanding({
      config: cfg,
      legacyBudgets,
      spend,
      runState,
      context: { userId, userName, projectId, groups: gList },
      now,
    });
    return { ...evaluation, spend };
  }

  function preflightCheck(grant, providerId, requestFingerprint, now = nowFn(), { requestBytes = 0, model = '', reserve = false } = {}) {
    const cfg = gw.normalizeAiGatewayConfig(getConfig());
    const provider = cfg.providers[providerId];
    if (!provider || !provider.enabled) {
      return {
        ok: false,
        status: 404,
        code: 'PROVIDER_UNAVAILABLE',
        type: 'not_found_error',
        message: `Company AI Gateway: provider "${providerId}" is not configured or is disabled.`,
      };
    }
    if (grant.allowedProviders && !grant.allowedProviders.has(provider.id)) {
      return {
        ok: false,
        status: 403,
        code: 'PROVIDER_FORBIDDEN',
        type: 'permission_error',
        message: `Company AI Gateway: provider "${provider.id}" is not allowed for this grant.`,
      };
    }

    const runState = ensureRunState(grant, now);

    // Fail closed immediately if this run has already tripped
    if (runState.tripped) {
      return {
        ok: false,
        status: 429,
        code: runState.tripped.code,
        type: runState.tripped.code === 'RUNAWAY_LOOP_TRIPPED' ? 'runaway_loop_tripped' : 'budget_exceeded',
        message: runState.tripped.message,
        extra: {
          dimension: runState.tripped.dimension,
          scopeId: runState.tripped.scopeId,
          window: runState.tripped.window,
          spentUsd: runState.tripped.spentUsd,
          limitUsd: runState.tripped.limitUsd,
          resetsAt: runState.tripped.resetsAt,
        },
        alreadyTripped: true,
        provider,
        runState,
        cfg,
      };
    }

    // 1. Runaway-loop circuit breakers (calls/min, identical errors, identical requests)
    const loop = gw.evaluateRunawayLoop({
      breakers: cfg.circuitBreakers,
      runState,
      requestFingerprint,
      now,
    });
    if (loop.tripped) {
      const trip = tripRun(grant, runState, {
        code: loop.code,
        dimension: 'run',
        scopeId: grant.runId,
        window: 'run',
        message: loop.message,
      }, now);
      return {
        ok: false,
        status: 429,
        code: trip.code,
        type: 'runaway_loop_tripped',
        message: trip.message,
        extra: { metric: loop.metric, observed: loop.observed, limit: loop.limit },
        provider,
        runState,
        cfg,
      };
    }

    // 2. Multi-dimensional spend & active-run budgets (including in-flight reservations; fail closed on error)
    let standing;
    try {
      standing = evaluateStandingForContext({
        userId: grant.userId,
        userName: grant.userName,
        projectId: grant.projectId,
        groups: grant.groups,
        runId: grant.runId,
        now,
        includeInFlight: true,
      });
    } catch (e) {
      log('[ai-gateway] budget evaluation error (failing closed): ' + e.message);
      return {
        ok: false,
        status: 503,
        code: 'BUDGET_CHECK_FAILED',
        type: 'gateway_error',
        message: 'Company AI Gateway could not verify spend budget; refusing request (fail closed).',
        provider,
        runState,
        cfg,
      };
    }

    if (standing.softWarnings.length) {
      emitSoftWarnings(standing.softWarnings, grant, now);
    }

    if (!standing.allowed) {
      const first = standing.hardViolations[0];
      const trip = tripRun(grant, runState, first, now);
      return {
        ok: false,
        status: 429,
        code: trip.code,
        type: 'budget_exceeded',
        message: trip.message,
        extra: {
          dimension: trip.dimension,
          scopeId: trip.scopeId,
          window: trip.window,
          spentUsd: trip.spentUsd,
          limitUsd: trip.limitUsd,
          resetsAt: trip.resetsAt,
        },
        provider,
        runState,
        cfg,
      };
    }

    // 3. Concurrency & near-limit serialization guard against parallel budget TOCTOU bursts.
    if (reserve) {
      if ((runState.inFlightRequests || 0) >= maxConcurrentPerRun) {
        return {
          ok: false,
          status: 429,
          code: 'CONCURRENT_LIMIT_EXCEEDED',
          type: 'rate_limit_error',
          message: `Company AI Gateway: too many concurrent in-flight requests for run (${runState.inFlightRequests}/${maxConcurrentPerRun}).`,
          provider,
          runState,
          cfg,
        };
      }
      // Use evaluated `standing.checks` directly (zero schema drift!) to detect
      // any constrained scope already near its cap (>= softWarnPct or <=$0.50
      // remaining) while another request on that scope is in flight.
      const scopeKeyOfCheck = c => {
        if (!c) return '';
        if (c.dimension === 'company') return 'company';
        if (c.dimension === 'person') return 'person:' + c.scopeId;
        if (c.dimension === 'project') return 'project:' + c.scopeId;
        if (c.dimension === 'group') return 'group:' + c.scopeId;
        if (c.dimension === 'run') return 'run:' + c.scopeId;
        return '';
      };
      const tight = (standing.checks || []).some(c => {
        const sk = scopeKeyOfCheck(c);
        if (!sk || getScopeInFlight(sk).count <= 0) return false;
        return c.status === 'warning' || c.status === 'exceeded' || (Number.isFinite(c.remainingUsd) && c.remainingUsd <= 0.50);
      });
      if (tight) {
        return {
          ok: false,
          status: 429,
          code: 'BUDGET_CONCURRENCY_LIMITED',
          type: 'budget_exceeded',
          message: 'Company AI Gateway: budget is near its limit while another request is in flight; retry after the current request settles.',
          provider,
          runState,
          cfg,
        };
      }

      const est = gw.estimateRequestCost({
        providerType: provider.type,
        model: model || provider.defaultModel || '',
        usage: {},
        pricingOverrides: cfg.pricingOverrides,
        requestBytes,
        responseBytes: 0,
      });
      const reserveUsd = Math.max(0.0001, Number(est && est.totalUsd) || 0.0001);
      const releaseReservation = reserveInFlight(grant, runState, reserveUsd);
      return { ok: true, provider, runState, cfg, standing, releaseReservation };
    }

    return { ok: true, provider, runState, cfg, standing, releaseReservation: () => {} };
  }

  async function handleHttpRequest(req, res) {
    const t0 = nowFn();
    if (req.url === '/_gateway/health' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ ok: true, port: boundPort }));
    }

    const cfg = gw.normalizeAiGatewayConfig(getConfig());
    const parsedPath = gw.parseGatewayRequestPath(req.url, cfg.providers);
    if (!parsedPath.ok) {
      return sendGatewayError(res, parsedPath.status, {
        code: parsedPath.code,
        type: 'invalid_request_error',
        message: parsedPath.error,
      });
    }

    const grantToken = gw.extractGrantToken(req.headers, parsedPath.originalSearchParams);
    const auth = authenticateGrant(grantToken, t0);
    if (!auth.ok) {
      return sendGatewayError(res, auth.status, {
        code: auth.code,
        type: 'authentication_error',
        message: auth.error,
      });
    }
    const grant = auth.grant;

    let payload;
    try {
      payload = await readBoundedBody(req, MAX_REQUEST_BODY_BYTES);
    } catch (e) {
      return sendGatewayError(res, e.status || 400, {
        code: e.code || 'BAD_REQUEST',
        message: e.message,
      });
    }

    const reqCt = String(req.headers['content-type'] || '').toLowerCase();
    const bodyText = reqCt.includes('application/json') && payload.length <= 2 * 1024 * 1024
      ? payload.toString('utf8')
      : '';
    const requestedModel = gw.extractModelFromRequest(parsedPath.restPath, bodyText);
    const fingerprint = gw.fingerprintRequest(parsedPath.providerId, parsedPath.restPath, payload);

    const check = preflightCheck(grant, parsedPath.providerId, fingerprint, t0, {
      requestBytes: payload.length,
      model: requestedModel,
      reserve: true,
    });
    if (!check.ok) {
      try {
        ledger.recordSpendEvent({
          ts: t0,
          userId: grant.userId,
          userName: grant.userName,
          projectId: grant.projectId,
          groups: grant.groups,
          runId: grant.runId,
          grantId: grant.grantId,
          harness: grant.harness,
          providerId: parsedPath.providerId,
          providerType: check.provider ? check.provider.type : null,
          model: requestedModel,
          endpoint: parsedPath.restPath,
          statusCode: check.status,
          costUsd: 0,
          latencyMs: nowFn() - t0,
          blockedReason: check.code,
          requestBytes: payload.length,
          responseBytes: 0,
        });
      } catch {}
      return sendGatewayError(res, check.status, check);
    }

    const { provider, runState, releaseReservation } = check;
    let upstreamSecret = '';
    if (provider.authMode !== 'none') {
      try {
        upstreamSecret = vault.resolveProviderSecret(provider.id) || '';
      } catch (e) {
        releaseReservation();
        log('[ai-gateway] vault decrypt error for ' + provider.id + ': ' + e.message);
        return sendGatewayError(res, 502, {
          code: 'VAULT_ERROR',
          message: `Company AI Gateway: could not read stored credential for provider "${provider.id}".`,
        });
      }
      if (!upstreamSecret) {
        releaseReservation();
        return sendGatewayError(res, 502, {
          code: 'PROVIDER_KEY_MISSING',
          message: `Company AI Gateway: no API key stored in vault for provider "${provider.id}".`,
        });
      }
    }

    let targetUrl;
    try {
      targetUrl = gw.resolveUpstreamUrl(provider, parsedPath.restPath, parsedPath.search);
    } catch (e) {
      releaseReservation();
      return sendGatewayError(res, e.status || 502, { code: e.code || 'INVALID_UPSTREAM', message: e.message });
    }

    const upHeaders = gw.buildUpstreamHeaders(req.headers, provider, upstreamSecret);
    upHeaders.host = targetUrl.host;
    if (payload.length) {
      upHeaders['content-length'] = String(payload.length);
    }

    // Record pre-flight timestamps & fingerprints in active run state
    const tsNow = nowFn();
    runState.requestTimestamps.push(tsNow);
    if (runState.requestTimestamps.length > 500) {
      const cut = tsNow - 120_000;
      runState.requestTimestamps = runState.requestTimestamps.filter(t => t >= cut);
    }
    runState.recentFingerprints.push({ ts: tsNow, fp: fingerprint });
    if (runState.recentFingerprints.length > 200) {
      const cut = tsNow - 600_000;
      runState.recentFingerprints = runState.recentFingerprints.filter(x => x.ts >= cut);
    }

    const transport = targetUrl.protocol === 'https:' ? https : http;
    const upReq = transport.request(targetUrl, {
      method: req.method,
      headers: upHeaders,
    }, upRes => {
      const statusCode = upRes.statusCode || 502;
      const outHeaders = { ...upRes.headers };
      delete outHeaders.connection;
      delete outHeaders['keep-alive'];
      delete outHeaders['transfer-encoding'];

      const resCt = String(upRes.headers['content-type'] || '');
      const resCe = String(upRes.headers['content-encoding'] || '');
      if (resCt.toLowerCase().includes('text/event-stream')) {
        outHeaders['cache-control'] = outHeaders['cache-control'] || 'no-cache';
        outHeaders['x-accel-buffering'] = 'no';
      }

      const tap = createResponseUsageTap(provider.type, resCt, resCe, requestedModel);
      res.writeHead(statusCode, outHeaders);
      if (typeof res.flushHeaders === 'function') res.flushHeaders();

      // Zero-buffering streaming forward with backpressure handling
      upRes.on('data', chunk => {
        tap.pushChunk(chunk);
        if (!res.writableEnded) {
          const ok = res.write(chunk);
          if (!ok) {
            upRes.pause();
            res.once('drain', () => { try { upRes.resume(); } catch {} });
          }
        }
      });

      upRes.on('end', async () => {
        if (!res.writableEnded) res.end();
        const doneAt = nowFn();
        try {
          const tapped = await tap.finish();
          releaseReservation();
          const finalModel = tapped.usage.model || requestedModel || provider.defaultModel || 'unknown';
          const cost = statusCode < 400
            ? gw.estimateRequestCost({
                providerType: provider.type,
                model: finalModel,
                usage: tapped.usage,
                pricingOverrides: check.cfg.pricingOverrides,
                endpoint: parsedPath.restPath,
                requestBytes: payload.length,
                responseBytes: tapped.responseBytes,
              })
            : { totalUsd: 0 };

          // Update live active-run counters
          runState.requests += 1;
          runState.totalTokens += tapped.usage.totalTokens || 0;
          runState.costUsd = Math.round((runState.costUsd + cost.totalUsd) * 1e8) / 1e8;
          runState.updatedAt = doneAt;

          if (statusCode >= 400) {
            const errSig = `${statusCode}:${String(tapped.errorSnippet || '').replace(/\s+/g, ' ').slice(0, 80)}`;
            runState.recentErrors.push({ ts: doneAt, status: statusCode, sig: errSig });
            if (runState.recentErrors.length > 100) {
              runState.recentErrors = runState.recentErrors.slice(-100);
            }
          }

          ledger.recordSpendEvent({
            ts: doneAt,
            userId: grant.userId,
            userName: grant.userName,
            projectId: grant.projectId,
            groups: grant.groups,
            runId: grant.runId,
            grantId: grant.grantId,
            harness: grant.harness,
            providerId: provider.id,
            providerType: provider.type,
            model: finalModel,
            endpoint: parsedPath.restPath,
            statusCode,
            inputTokens: tapped.usage.inputTokens,
            outputTokens: tapped.usage.outputTokens,
            cacheReadTokens: tapped.usage.cacheReadTokens,
            cacheWriteTokens: tapped.usage.cacheWriteTokens,
            reasoningTokens: tapped.usage.reasoningTokens,
            totalTokens: tapped.usage.totalTokens,
            costUsd: cost.totalUsd,
            latencyMs: doneAt - t0,
            blockedReason: null,
            requestBytes: payload.length,
            responseBytes: tapped.responseBytes,
          });

          // Post-response budget & runaway re-evaluation (proactive mid-run cutoff!)
          const postStanding = evaluateStandingForContext({
            userId: grant.userId,
            userName: grant.userName,
            projectId: grant.projectId,
            groups: grant.groups,
            runId: grant.runId,
            now: doneAt,
          });
          if (postStanding.softWarnings.length) {
            emitSoftWarnings(postStanding.softWarnings, grant, doneAt);
          }
          if (!postStanding.allowed) {
            tripRun(grant, runState, postStanding.hardViolations[0], doneAt);
          } else if (statusCode >= 400) {
            const loopAfter = gw.evaluateRunawayLoop({
              breakers: check.cfg.circuitBreakers,
              runState,
              requestFingerprint: '',
              now: doneAt,
            });
            if (loopAfter.tripped) {
              tripRun(grant, runState, {
                code: loopAfter.code,
                dimension: 'run',
                scopeId: grant.runId,
                window: 'run',
                message: loopAfter.message,
              }, doneAt);
            }
          }
        } catch (e) {
          releaseReservation();
          log('[ai-gateway] post-response accounting error: ' + gw.redactGatewaySecrets(e.message));
        }
      });

      upRes.on('error', e => {
        releaseReservation();
        if (!res.writableEnded) res.end();
        log('[ai-gateway] upstream stream error: ' + gw.redactGatewaySecrets(e.message));
      });
    });

    upReq.on('error', e => {
      releaseReservation();
      sendGatewayError(res, 502, {
        code: 'UPSTREAM_ERROR',
        type: 'api_error',
        message: 'Company AI Gateway upstream connection failed: ' + gw.redactGatewaySecrets(e.message),
      });
    });

    req.on('close', () => {
      if (!res.writableEnded) {
        releaseReservation();
        try { upReq.destroy(); } catch {}
      }
    });

    if (payload.length) upReq.write(payload);
    upReq.end();
  }

  // WebSocket Upgrade passthrough (for Codex WebSocket transport)
  function handleUpgrade(req, socket, head) {
    const t0 = nowFn();
    socket.on('error', () => {});
    const failWs = (status, statusText, code, message) => {
      const body = JSON.stringify({ type: 'error', error: { code, message } });
      try {
        socket.end(
          `HTTP/1.1 ${status} ${statusText}\r\n` +
          `Content-Type: application/json\r\n` +
          `Content-Length: ${Buffer.byteLength(body)}\r\n` +
          `Connection: close\r\n\r\n${body}`
        );
      } catch {}
    };

    const cfg = gw.normalizeAiGatewayConfig(getConfig());
    const parsedPath = gw.parseGatewayRequestPath(req.url, cfg.providers);
    if (!parsedPath.ok) return failWs(parsedPath.status, 'Bad Request', parsedPath.code, parsedPath.error);

    const grantToken = gw.extractGrantToken(req.headers, parsedPath.originalSearchParams);
    const auth = authenticateGrant(grantToken, t0);
    if (!auth.ok) return failWs(auth.status, 'Unauthorized', auth.code, auth.error);
    const grant = auth.grant;

    const check = preflightCheck(grant, parsedPath.providerId, '', t0);
    if (!check.ok) {
      const text = check.status === 429 ? 'Too Many Requests' : check.status === 403 ? 'Forbidden' : 'Error';
      return failWs(check.status, text, check.code, check.message);
    }

    const { provider } = check;
    let upstreamSecret = '';
    if (provider.authMode !== 'none') {
      try { upstreamSecret = vault.resolveProviderSecret(provider.id) || ''; } catch { upstreamSecret = ''; }
      if (!upstreamSecret) return failWs(502, 'Bad Gateway', 'PROVIDER_KEY_MISSING', 'Provider key missing in vault.');
    }

    let targetUrl;
    try {
      targetUrl = gw.resolveUpstreamUrl(provider, parsedPath.restPath, parsedPath.search);
    } catch {
      return failWs(502, 'Bad Gateway', 'INVALID_UPSTREAM', 'Invalid provider upstream URL.');
    }

    const upHeaders = gw.buildUpstreamHeaders(req.headers, provider, upstreamSecret, { forUpgrade: true });
    upHeaders.host = targetUrl.host;
    const transport = targetUrl.protocol === 'https:' || targetUrl.protocol === 'wss:' ? https : http;
    const upReq = transport.request(targetUrl, { method: req.method, headers: upHeaders });

    upReq.on('upgrade', (upRes, upSocket, upHead) => {
      trackSocket(grant.grantId, grant.runId, socket);
      trackSocket(grant.grantId, grant.runId, upSocket);
      let raw = 'HTTP/1.1 101 Switching Protocols\r\n';
      for (let i = 0; i < upRes.rawHeaders.length; i += 2) {
        raw += `${upRes.rawHeaders[i]}: ${upRes.rawHeaders[i + 1]}\r\n`;
      }
      socket.write(raw + '\r\n');
      if (upHead && upHead.length) socket.write(upHead);
      if (head && head.length) upSocket.write(head);
      upSocket.on('error', () => { try { socket.destroy(); } catch {} });
      socket.on('error', () => { try { upSocket.destroy(); } catch {} });
      upSocket.pipe(socket);
      socket.pipe(upSocket);
      socket.on('close', () => {
        try { upSocket.destroy(); } catch {}
        try {
          ledger.recordSpendEvent({
            ts: nowFn(),
            userId: grant.userId,
            userName: grant.userName,
            projectId: grant.projectId,
            groups: grant.groups,
            runId: grant.runId,
            grantId: grant.grantId,
            harness: grant.harness,
            providerId: provider.id,
            providerType: provider.type,
            model: provider.defaultModel || '',
            endpoint: parsedPath.restPath,
            statusCode: 101,
            costUsd: 0,
            latencyMs: nowFn() - t0,
            blockedReason: null,
          });
        } catch {}
      });
    });

    upReq.on('response', upRes => {
      const chunks = [];
      upRes.on('data', d => chunks.push(d));
      upRes.on('end', () => {
        const body = Buffer.concat(chunks);
        let raw = `HTTP/1.1 ${upRes.statusCode} ${upRes.statusMessage || ''}\r\n`;
        for (let i = 0; i < upRes.rawHeaders.length; i += 2) {
          if (!/^(connection|transfer-encoding)$/i.test(upRes.rawHeaders[i])) {
            raw += `${upRes.rawHeaders[i]}: ${upRes.rawHeaders[i + 1]}\r\n`;
          }
        }
        try {
          socket.end(raw + `Content-Length: ${body.length}\r\nConnection: close\r\n\r\n` + body.toString('latin1'), 'latin1');
        } catch {}
      });
    });

    upReq.on('error', () => failWs(502, 'Bad Gateway', 'UPSTREAM_ERROR', 'Upstream WebSocket upgrade failed.'));
    upReq.end();
  }

  async function probeProvider(providerConfig, { apiKeyOverride = null, timeoutMs = 8000 } = {}) {
    const valid = gw.validateProviderConfig(providerConfig);
    if (!valid.ok) {
      return { ok: false, status: 'error', latencyMs: 0, message: valid.error };
    }
    const provider = valid.provider;
    let secret = '';
    if (provider.authMode !== 'none') {
      secret = (typeof apiKeyOverride === 'string' && apiKeyOverride.trim())
        ? apiKeyOverride.trim()
        : (vault.resolveProviderSecret(provider.id) || '');
      if (!secret) {
        return {
          ok: false,
          status: 'warn',
          latencyMs: 0,
          message: `No API key stored in vault for provider "${provider.id}".`,
        };
      }
    }

    const t0 = nowFn();
    let probeUrl;
    try {
      probeUrl = gw.resolveUpstreamUrl(provider, provider.probePath || '/models', '');
    } catch (e) {
      return { ok: false, status: 'error', latencyMs: 0, message: e.message };
    }

    const headers = gw.buildUpstreamHeaders({}, provider, secret);
    headers.host = probeUrl.host;
    headers.accept = 'application/json';

    return new Promise(resolve => {
      const transport = probeUrl.protocol === 'https:' ? https : http;
      const req = transport.request(probeUrl, { method: 'GET', headers, timeout: timeoutMs }, upRes => {
        const chunks = [];
        let bytes = 0;
        upRes.on('data', d => {
          if (bytes < 128 * 1024) { chunks.push(d); bytes += d.length; }
        });
        upRes.on('end', () => {
          const latencyMs = Math.max(0, nowFn() - t0);
          const sc = upRes.statusCode || 0;
          if (sc >= 200 && sc < 300) {
            let modelCount = null;
            try {
              const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
              if (Array.isArray(body.data)) modelCount = body.data.length;
              else if (Array.isArray(body.models)) modelCount = body.models.length;
            } catch {}
            resolve({
              ok: true,
              status: 'ok',
              httpStatus: sc,
              latencyMs,
              modelCount,
              message: `Connected to ${provider.label} (${sc})${modelCount != null ? ` · ${modelCount} models` : ''} · ${latencyMs} ms`,
            });
          } else if (sc === 401 || sc === 403) {
            resolve({
              ok: false,
              status: 'error',
              httpStatus: sc,
              latencyMs,
              message: `Provider rejected credentials (HTTP ${sc}).`,
            });
          } else {
            resolve({
              ok: false,
              status: 'error',
              httpStatus: sc,
              latencyMs,
              message: `Upstream returned HTTP ${sc} at ${probeUrl.pathname}.`,
            });
          }
        });
      });
      req.on('timeout', () => {
        req.destroy();
        resolve({ ok: false, status: 'error', latencyMs: nowFn() - t0, message: `Timed out after ${timeoutMs} ms.` });
      });
      req.on('error', e => {
        resolve({ ok: false, status: 'error', latencyMs: nowFn() - t0, message: gw.redactGatewaySecrets(e.message) });
      });
      req.end();
    });
  }

  function start() {
    if (closed) return Promise.reject(new Error('AI gateway proxy has been closed.'));
    if (listenPromise) return listenPromise;
    listenPromise = new Promise((resolve, reject) => {
      server = http.createServer((req, res) => {
        handleHttpRequest(req, res).catch(e => {
          log('[ai-gateway] unhandled error: ' + gw.redactGatewaySecrets(e.message));
          sendGatewayError(res, 500, { code: 'INTERNAL_ERROR', message: 'Internal gateway error.' });
        });
      });
      server.on('upgrade', handleUpgrade);
      server.on('error', err => {
        if (!boundPort) reject(err);
      });
      server.listen(port, host, () => {
        boundPort = server.address().port;
        resolve(`http://${host}:${boundPort}`);
      });
    });
    return listenPromise;
  }

  async function url() {
    return start();
  }

  function getCircuitBreakerStatus() {
    const cfg = gw.normalizeAiGatewayConfig(getConfig());
    const activeRuns = [];
    for (const st of activeRunStats.values()) {
      activeRuns.push({
        runId: st.runId,
        userId: st.userId,
        userName: st.userName,
        projectId: st.projectId,
        requests: st.requests,
        totalTokens: st.totalTokens,
        costUsd: Math.round((st.costUsd || 0) * 10000) / 10000,
        maxRunUsd: st.maxRunUsd,
        tripped: st.tripped,
        startedAt: st.startedAt,
        updatedAt: st.updatedAt,
      });
    }
    return {
      config: cfg.circuitBreakers,
      activeRuns: activeRuns.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 50),
      recentEvents: ledger.getRecentBreakerEvents(50),
    };
  }

  function resetRunBreaker(runId) {
    const st = activeRunStats.get(String(runId || ''));
    if (!st) return false;
    st.tripped = null;
    st.recentErrors = [];
    st.recentFingerprints = [];
    return true;
  }

  async function close() {
    if (closed) return;
    closed = true;
    for (const set of activeSocketsByGrant.values()) {
      for (const s of set) { try { s.destroy(); } catch {} }
    }
    activeSocketsByGrant.clear();
    activeSocketsByRun.clear();
    if (server) {
      await new Promise(resolve => {
        try {
          if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
          server.close(() => resolve());
        } catch { resolve(); }
      });
      server = null;
    }
    ledger.close();
  }

  return {
    start,
    url,
    close,
    get port() { return boundPort; },
    get running() { return Boolean(server && boundPort); },
    ledger,
    issueGrant,
    authenticateGrant,
    revokeGrant,
    revokeGrantsForRun,
    revokeGrantsForUser,
    listGrants,
    evaluateStandingForContext,
    getSpendSummary: opts => ledger.getSpendSummary(opts),
    getCircuitBreakerStatus,
    resetRunBreaker,
    probeProvider,
  };
}

module.exports = {
  createAiGatewayProxy,
  createSpendLedger,
  createResponseUsageTap,
};
