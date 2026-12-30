'use strict';
// systems-store.js — per-person on-disk Systems definitions + SQLite run ledger (design/118).
//
// Runs strictly as the person via `person-ops.js 'systems'` (design/106).
//
// Layout under `<root>` (e.g. ~/notes/chattering/systems):
//   <slug>/system.json     (human-editable config; read straight from disk!)
//   <slug>/prompt.md       (human-editable prompt; opens directly in Chattering's editor!)
//   runs.sqlite            (0600 WAL: run history, thread_sessions, check_state, webhook_tokens)

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const Sys = require('./systems.js');
const S = require('./signals.js');

const dbCache = new Map();

function absRoot(rawRoot) {
  if (typeof rawRoot !== 'string' || !path.isAbsolute(rawRoot) || rawRoot.includes('\0')) {
    throw S.fail('a systems store root must be an absolute path');
  }
  return path.resolve(rawRoot);
}

async function writeAtomic(file, data, mode = 0o600) {
  await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = path.join(path.dirname(file), '.' + path.basename(file) + '.' + process.pid + '-' + crypto.randomBytes(4).toString('hex'));
  await fsp.writeFile(tmp, data, { mode });
  try {
    await fsp.rename(tmp, file);
  } catch (e) {
    await fsp.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

function openDb(rawRoot) {
  const root = absRoot(rawRoot);
  if (dbCache.has(root)) return dbCache.get(root);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const dbPath = path.join(root, 'runs.sqlite');
  const db = new DatabaseSync(dbPath);
  try { fs.chmodSync(dbPath, 0o600); } catch {}
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY,
      system_id TEXT NOT NULL,
      system_slug TEXT NOT NULL,
      trigger_kind TEXT NOT NULL,
      signal_id TEXT,
      dedupe_key TEXT,
      thread_key TEXT,
      conversation_id TEXT,
      status TEXT NOT NULL DEFAULT 'queued',
      summary TEXT NOT NULL DEFAULT '',
      notified INTEGER NOT NULL DEFAULT 0,
      error TEXT,
      meta_json TEXT NOT NULL DEFAULT '{}',
      started_at TEXT NOT NULL,
      finished_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_runs_sys_start ON runs(system_id, started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_runs_dedupe ON runs(system_id, dedupe_key, started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_runs_conv ON runs(conversation_id);

    CREATE TABLE IF NOT EXISTS thread_sessions (
      system_id TEXT NOT NULL,
      thread_key TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (system_id, thread_key)
    );

    CREATE TABLE IF NOT EXISTS trigger_state (
      system_id TEXT NOT NULL,
      trigger_idx INTEGER NOT NULL,
      last_key TEXT NOT NULL DEFAULT '',
      last_hash TEXT NOT NULL DEFAULT '',
      last_exit INTEGER,
      last_run_at TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (system_id, trigger_idx)
    );

    CREATE TABLE IF NOT EXISTS webhook_tokens (
      token_hash TEXT PRIMARY KEY,
      system_id TEXT NOT NULL,
      system_slug TEXT NOT NULL,
      label TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_webhooks_sys ON webhook_tokens(system_id);
  `);
  dbCache.set(root, db);
  return db;
}

function closeDb(rawRoot) {
  const root = absRoot(rawRoot);
  const db = dbCache.get(root);
  if (db) {
    try { db.close(); } catch {}
    dbCache.delete(root);
  }
}

function systemDir(rawRoot, slug) {
  const root = absRoot(rawRoot);
  const safe = Sys.checkSlug(slug);
  return path.join(root, safe);
}

async function readSystemDir(rawRoot, slug) {
  const dir = systemDir(rawRoot, slug);
  const cfgPath = path.join(dir, 'system.json');
  const promptPath = path.join(dir, 'prompt.md');
  let rawCfg;
  try {
    rawCfg = JSON.parse(await fsp.readFile(cfgPath, 'utf8'));
  } catch {
    return null;
  }
  let promptMd = '';
  try {
    promptMd = await fsp.readFile(promptPath, 'utf8');
  } catch {
    promptMd = String(rawCfg.prompt || '');
  }
  const sys = Sys.normalizeSystem({ ...rawCfg, slug, prompt: promptMd });
  return {
    ...sys,
    folderPath: dir,
    promptPath,
    configPath: cfgPath,
  };
}

async function listSystems(rawRoot) {
  const root = absRoot(rawRoot);
  let entries = [];
  try {
    entries = await fsp.readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const e of entries) {
    if (!e.isDirectory() || e.name.startsWith('.')) continue;
    if (!Sys.SLUG_RE.test(e.name)) continue;
    const sys = await readSystemDir(root, e.name);
    if (sys) out.push(sys);
  }
  out.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));

  // Attach latest run summary & counts from SQLite
  const db = openDb(root);
  const stmtLast = db.prepare('SELECT id, status, summary, notified, conversation_id, started_at, finished_at, error FROM runs WHERE system_id = ? ORDER BY started_at DESC LIMIT 1');
  const stmtStats = db.prepare(`
    SELECT
      COUNT(*) AS total,
      SUM(CASE WHEN status = 'running' OR status = 'queued' THEN 1 ELSE 0 END) AS active,
      SUM(CASE WHEN notified = 1 THEN 1 ELSE 0 END) AS notifiedCount,
      SUM(CASE WHEN started_at >= ? THEN 1 ELSE 0 END) AS todayCount
    FROM runs WHERE system_id = ?
  `);
  const stmtWebhooks = db.prepare('SELECT COUNT(*) AS n FROM webhook_tokens WHERE system_id = ?');
  const dayStart = new Date(Date.now() - 24 * 3600 * 1000).toISOString();

  return out.map(sys => {
    const last = stmtLast.get(sys.id) || null;
    const st = stmtStats.get(dayStart, sys.id) || {};
    const wh = stmtWebhooks.get(sys.id) || {};
    return {
      ...sys,
      stats: {
        totalRuns: Number(st.total || 0),
        activeRuns: Number(st.active || 0),
        notifiedCount: Number(st.notifiedCount || 0),
        runsLast24h: Number(st.todayCount || 0),
        webhookCount: Number(wh.n || 0),
      },
      lastRun: last ? {
        id: last.id,
        status: last.status,
        summary: last.summary || '',
        notified: Boolean(last.notified),
        conversationId: last.conversation_id || null,
        startedAt: last.started_at,
        finishedAt: last.finished_at || null,
        error: last.error || null,
      } : null,
    };
  });
}

async function getSystem(rawRoot, slugOrId) {
  const raw = String(slugOrId || '').trim();
  const slug = raw.startsWith('sys_') ? raw.slice(4) : raw;
  const sys = await readSystemDir(rawRoot, slug);
  if (!sys) return null;
  const runs = listRuns(rawRoot, { systemId: sys.id, limit: 30 });
  const webhooks = listWebhooks(rawRoot, sys.id);
  return { ...sys, runs, webhooks };
}

async function saveSystem(rawRoot, input) {
  const root = absRoot(rawRoot);
  let existing = null;
  const hintSlug = input && (input.slug || (typeof input.id === 'string' && input.id.startsWith('sys_') ? input.id.slice(4) : ''));
  if (hintSlug && Sys.SLUG_RE.test(hintSlug)) {
    existing = await readSystemDir(root, hintSlug);
  }
  const sys = Sys.normalizeSystem(input, existing);
  const dir = systemDir(root, sys.slug);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const { prompt, ...cfgOnly } = sys;
  await writeAtomic(path.join(dir, 'system.json'), JSON.stringify(cfgOnly, null, 2) + '\n', 0o600);
  await writeAtomic(path.join(dir, 'prompt.md'), String(prompt || '') + '\n', 0o600);
  return readSystemDir(root, sys.slug);
}

async function deleteSystem(rawRoot, slugOrId) {
  const raw = String(slugOrId || '').trim();
  const slug = raw.startsWith('sys_') ? raw.slice(4) : raw;
  const dir = systemDir(rawRoot, slug);
  const id = 'sys_' + slug;
  await fsp.rm(dir, { recursive: true, force: true });
  const db = openDb(rawRoot);
  db.prepare('DELETE FROM webhook_tokens WHERE system_id = ?').run(id);
  db.prepare('DELETE FROM thread_sessions WHERE system_id = ?').run(id);
  db.prepare('DELETE FROM trigger_state WHERE system_id = ?').run(id);
  return { deleted: true, slug, id };
}

// ---- Runs ledger -----------------------------------------------------------

function rowToRun(row) {
  if (!row) return null;
  let meta = {};
  try { meta = JSON.parse(row.meta_json || '{}'); } catch {}
  return {
    id: row.id,
    systemId: row.system_id,
    systemSlug: row.system_slug,
    triggerKind: row.trigger_kind,
    signalId: row.signal_id || null,
    dedupeKey: row.dedupe_key || null,
    threadKey: row.thread_key || null,
    conversationId: row.conversation_id || null,
    status: row.status,
    summary: row.summary || '',
    notified: Boolean(row.notified),
    error: row.error || null,
    meta,
    startedAt: row.started_at,
    finishedAt: row.finished_at || null,
  };
}

function createRun(rawRoot, run) {
  const db = openDb(rawRoot);
  const id = run.id || Sys.makeRunId();
  const startedAt = run.startedAt || new Date().toISOString();
  db.prepare(`
    INSERT INTO runs (
      id, system_id, system_slug, trigger_kind, signal_id, dedupe_key, thread_key,
      conversation_id, status, summary, notified, error, meta_json, started_at, finished_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    run.systemId,
    run.systemSlug,
    run.triggerKind || 'manual',
    run.signalId || null,
    run.dedupeKey || null,
    run.threadKey || null,
    run.conversationId || null,
    run.status || 'running',
    run.summary || '',
    run.notified ? 1 : 0,
    run.error || null,
    JSON.stringify(run.meta || {}),
    startedAt,
    run.finishedAt || null
  );
  return rowToRun(db.prepare('SELECT * FROM runs WHERE id = ?').get(id));
}

function updateRun(rawRoot, runId, patch = {}) {
  const db = openDb(rawRoot);
  const cur = db.prepare('SELECT * FROM runs WHERE id = ?').get(runId);
  if (!cur) return null;
  let meta = {};
  try { meta = JSON.parse(cur.meta_json || '{}'); } catch {}
  if (patch.meta && typeof patch.meta === 'object') meta = { ...meta, ...patch.meta };
  db.prepare(`
    UPDATE runs
    SET conversation_id = ?, status = ?, summary = ?, notified = ?, error = ?, meta_json = ?, finished_at = ?
    WHERE id = ?
  `).run(
    patch.conversationId !== undefined ? patch.conversationId : cur.conversation_id,
    patch.status !== undefined ? patch.status : cur.status,
    patch.summary !== undefined ? String(patch.summary).slice(0, 1000) : cur.summary,
    patch.notified !== undefined ? (patch.notified ? 1 : 0) : cur.notified,
    patch.error !== undefined ? (patch.error ? String(patch.error).slice(0, 1000) : null) : cur.error,
    JSON.stringify(meta),
    patch.finishedAt !== undefined ? patch.finishedAt : cur.finished_at,
    runId
  );
  return rowToRun(db.prepare('SELECT * FROM runs WHERE id = ?').get(runId));
}

function listRuns(rawRoot, { systemId = null, limit = 50 } = {}) {
  const db = openDb(rawRoot);
  const lim = Math.max(1, Math.min(200, Number(limit) || 50));
  const rows = systemId
    ? db.prepare('SELECT * FROM runs WHERE system_id = ? ORDER BY started_at DESC LIMIT ?').all(systemId, lim)
    : db.prepare('SELECT * FROM runs ORDER BY started_at DESC LIMIT ?').all(lim);
  return rows.map(rowToRun);
}

function findRunByConversation(rawRoot, conversationId) {
  const db = openDb(rawRoot);
  const row = db.prepare('SELECT * FROM runs WHERE conversation_id = ? ORDER BY started_at DESC LIMIT 1').get(String(conversationId || ''));
  return rowToRun(row);
}

function checkLimits(rawRoot, systemId, { cooldownSec = 60, maxRunsPerDay = 24, concurrency = 1, dedupeKey = null, dedupeWindowSec = 3600 } = {}) {
  const db = openDb(rawRoot);
  const active = db.prepare("SELECT COUNT(*) AS n FROM runs WHERE system_id = ? AND status IN ('queued','running')").get(systemId).n;
  if (active >= concurrency) return { allowed: false, reason: `concurrency limit (${active}/${concurrency})` };

  const dayAgo = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  const daily = db.prepare("SELECT COUNT(*) AS n FROM runs WHERE system_id = ? AND started_at >= ? AND status NOT IN ('skipped_gate','skipped_limit')").get(systemId, dayAgo).n;
  if (daily >= maxRunsPerDay) return { allowed: false, reason: `daily cap (${daily}/${maxRunsPerDay})` };

  if (cooldownSec > 0) {
    const last = db.prepare("SELECT started_at FROM runs WHERE system_id = ? AND status NOT IN ('skipped_gate','skipped_limit') ORDER BY started_at DESC LIMIT 1").get(systemId);
    if (last && last.started_at) {
      const elapsed = (Date.now() - Date.parse(last.started_at)) / 1000;
      if (elapsed < cooldownSec) return { allowed: false, reason: `cooldown (${Math.ceil(cooldownSec - elapsed)}s left)` };
    }
  }

  if (dedupeKey && dedupeWindowSec > 0) {
    const since = new Date(Date.now() - dedupeWindowSec * 1000).toISOString();
    const dup = db.prepare('SELECT id FROM runs WHERE system_id = ? AND dedupe_key = ? AND started_at >= ? LIMIT 1').get(systemId, dedupeKey, since);
    if (dup) return { allowed: false, reason: `duplicate event (${dup.id})` };
  }

  return { allowed: true, reason: null };
}

function getThreadSession(rawRoot, systemId, threadKey) {
  const db = openDb(rawRoot);
  const row = db.prepare('SELECT conversation_id FROM thread_sessions WHERE system_id = ? AND thread_key = ?').get(systemId, String(threadKey || ''));
  return row ? row.conversation_id : null;
}

function setThreadSession(rawRoot, systemId, threadKey, conversationId) {
  const db = openDb(rawRoot);
  db.prepare(`
    INSERT INTO thread_sessions (system_id, thread_key, conversation_id, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(system_id, thread_key) DO UPDATE SET conversation_id = excluded.conversation_id, updated_at = excluded.updated_at
  `).run(systemId, String(threadKey || ''), String(conversationId || ''), new Date().toISOString());
  return { ok: true };
}

function getTriggerState(rawRoot, systemId, triggerIdx) {
  const db = openDb(rawRoot);
  const row = db.prepare('SELECT * FROM trigger_state WHERE system_id = ? AND trigger_idx = ?').get(systemId, Number(triggerIdx) || 0);
  return row || { system_id: systemId, trigger_idx: Number(triggerIdx) || 0, last_key: '', last_hash: '', last_exit: null, last_run_at: '' };
}

function setTriggerState(rawRoot, systemId, triggerIdx, patch = {}) {
  const db = openDb(rawRoot);
  const cur = getTriggerState(rawRoot, systemId, triggerIdx);
  db.prepare(`
    INSERT INTO trigger_state (system_id, trigger_idx, last_key, last_hash, last_exit, last_run_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(system_id, trigger_idx) DO UPDATE SET
      last_key = excluded.last_key,
      last_hash = excluded.last_hash,
      last_exit = excluded.last_exit,
      last_run_at = excluded.last_run_at
  `).run(
    systemId,
    Number(triggerIdx) || 0,
    patch.last_key !== undefined ? String(patch.last_key) : cur.last_key,
    patch.last_hash !== undefined ? String(patch.last_hash) : cur.last_hash,
    patch.last_exit !== undefined ? patch.last_exit : cur.last_exit,
    patch.last_run_at !== undefined ? String(patch.last_run_at) : (cur.last_run_at || new Date().toISOString())
  );
  return { ok: true };
}

// ---- Authenticated per-system Webhook tokens -------------------------------

function hashToken(raw) {
  return crypto.createHash('sha256').update(String(raw || '')).digest('hex');
}

function createWebhookToken(rawRoot, slugOrId, label = '') {
  const raw = String(slugOrId || '').trim();
  const slug = raw.startsWith('sys_') ? raw.slice(4) : raw;
  Sys.checkSlug(slug);
  const systemId = 'sys_' + slug;
  const token = 'chwh_' + crypto.randomBytes(24).toString('base64url');
  const hash = hashToken(token);
  const db = openDb(rawRoot);
  const createdAt = new Date().toISOString();
  db.prepare('INSERT INTO webhook_tokens (token_hash, system_id, system_slug, label, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(hash, systemId, slug, S.cleanStr(label || 'Webhook', 100), createdAt);
  return { token, tokenHash: hash.slice(0, 12), systemId, systemSlug: slug, label: S.cleanStr(label || 'Webhook', 100), createdAt };
}

function listWebhooks(rawRoot, systemId) {
  const db = openDb(rawRoot);
  return db.prepare('SELECT substr(token_hash, 1, 12) AS id, system_id AS systemId, system_slug AS systemSlug, label, created_at AS createdAt FROM webhook_tokens WHERE system_id = ? ORDER BY created_at DESC')
    .all(systemId);
}

function revokeWebhookToken(rawRoot, systemId, prefix) {
  const db = openDb(rawRoot);
  const p = String(prefix || '').replace(/[^a-f0-9]/gi, '');
  if (p.length < 8) throw S.fail('invalid webhook id');
  const res = db.prepare('DELETE FROM webhook_tokens WHERE system_id = ? AND token_hash LIKE ?').run(systemId, p + '%');
  return { revoked: Boolean(res && res.changes > 0) };
}

function resolveWebhookToken(rawRoot, token) {
  const db = openDb(rawRoot);
  const row = db.prepare('SELECT system_id AS systemId, system_slug AS systemSlug, label FROM webhook_tokens WHERE token_hash = ?').get(hashToken(token));
  return row || null;
}

const OPS = {
  listSystems,
  getSystem,
  saveSystem,
  deleteSystem,
  createRun,
  updateRun,
  listRuns,
  findRunByConversation,
  checkLimits,
  getThreadSession,
  setThreadSession,
  getTriggerState,
  setTriggerState,
  createWebhookToken,
  listWebhooks,
  revokeWebhookToken,
  resolveWebhookToken,
  closeDb,
};

async function dispatch(method, root, ...args) {
  const fn = Object.prototype.hasOwnProperty.call(OPS, method) ? OPS[method] : null;
  if (!fn) throw S.fail('unknown systems op: ' + method);
  return fn(root, ...args);
}

module.exports = { ...OPS, dispatch };
