'use strict';
// signals-store.js — per-person Signals & Connectors store (design/118).
//
// Runs strictly as the library's owner via `person-ops.js 'signals'` (design/106):
// in-process for the hub's own account and in the person's host process for someone
// on their own OS account (e.g. Lilly), so Linux enforces complete privacy.
//
// Layout under `<root>` (e.g. ~/notes/chattering/signals):
//   signals.sqlite        (0600 WAL DB: indexed signals, fast queries, dedupe)
//   connectors.json       (0600: person's configured sources & secrets)
//   rules.json            (0600: deterministic project & trust rules)
//   cursors.json          (0600: incremental poll cursors & connector health)
//   snapshots/<id>.txt    (latest page text snapshot for Web Watcher diffing)

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const S = require('./signals.js');

const MAX_SIGNALS_KEEP = 50000;
const dbCache = new Map(); // resolved root -> DatabaseSync

function absRoot(root) {
  if (typeof root !== 'string' || !path.isAbsolute(root) || root.includes('\0')) {
    throw S.fail('a signals store root must be an absolute path');
  }
  return path.resolve(root);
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

async function readJson(file, fallback) {
  try { return JSON.parse(await fsp.readFile(file, 'utf8')); } catch { return fallback; }
}

function openDb(rawRoot) {
  const root = absRoot(rawRoot);
  if (dbCache.has(root)) return dbCache.get(root);
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const dbPath = path.join(root, 'signals.sqlite');
  const db = new DatabaseSync(dbPath);
  try { fs.chmodSync(dbPath, 0o600); } catch {}
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA synchronous = NORMAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS signals (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      connector_id TEXT NOT NULL DEFAULT '',
      account TEXT NOT NULL DEFAULT '',
      ts TEXT NOT NULL,
      ingested_at TEXT NOT NULL,
      sender TEXT NOT NULL DEFAULT '',
      sender_id TEXT NOT NULL DEFAULT '',
      channel TEXT NOT NULL DEFAULT '',
      thread_id TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL DEFAULT '',
      url TEXT NOT NULL DEFAULT '',
      attachments_json TEXT NOT NULL DEFAULT '[]',
      trust TEXT NOT NULL DEFAULT 'external',
      dedupe_key TEXT NOT NULL UNIQUE,
      projects_json TEXT NOT NULL DEFAULT '[]',
      primary_project TEXT NOT NULL DEFAULT '',
      class_kind TEXT NOT NULL DEFAULT 'unclassified',
      classification_json TEXT NOT NULL DEFAULT '{}',
      read INTEGER NOT NULL DEFAULT 0,
      archived INTEGER NOT NULL DEFAULT 0,
      raw_json TEXT NOT NULL DEFAULT '{}'
    );
    CREATE INDEX IF NOT EXISTS idx_sig_ts ON signals(archived, ts DESC);
    CREATE INDEX IF NOT EXISTS idx_sig_arch_src_ts ON signals(archived, source, ts DESC);
    CREATE INDEX IF NOT EXISTS idx_sig_arch_read_ts ON signals(archived, read, ts DESC);
    CREATE INDEX IF NOT EXISTS idx_sig_source_ts ON signals(source, ts DESC);
    CREATE INDEX IF NOT EXISTS idx_sig_project_ts ON signals(primary_project, ts DESC);
    CREATE INDEX IF NOT EXISTS idx_sig_kind_ts ON signals(class_kind, ts DESC);
    CREATE INDEX IF NOT EXISTS idx_sig_thread ON signals(thread_id, ts ASC);
    CREATE INDEX IF NOT EXISTS idx_sig_connector ON signals(connector_id, ts DESC);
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

function safeParse(str, fallback) {
  if (!str) return fallback;
  try { return JSON.parse(str); } catch { return fallback; }
}

function rowToSignal(row) {
  if (!row) return null;
  return {
    id: row.id,
    source: row.source,
    connectorId: row.connector_id || '',
    account: row.account || '',
    ts: row.ts,
    ingestedAt: row.ingested_at,
    sender: row.sender || '',
    senderId: row.sender_id || '',
    channel: row.channel || '',
    threadId: row.thread_id || '',
    title: row.title || '',
    body: row.body || '',
    url: row.url || '',
    attachments: safeParse(row.attachments_json, []),
    trust: row.trust || 'external',
    dedupeKey: row.dedupe_key,
    projects: safeParse(row.projects_json, []),
    classification: safeParse(row.classification_json, { kind: row.class_kind || 'unclassified' }),
    read: Boolean(row.read),
    archived: Boolean(row.archived),
    raw: safeParse(row.raw_json, {}),
  };
}

function ingest(rawRoot, items, opts = {}) {
  const db = openDb(rawRoot);
  const list = Array.isArray(items) ? items : [items];
  const stmtFind = db.prepare('SELECT id FROM signals WHERE dedupe_key = ?');
  const stmtInsert = db.prepare(`
    INSERT INTO signals (
      id, source, connector_id, account, ts, ingested_at,
      sender, sender_id, channel, thread_id, title, body, url,
      attachments_json, trust, dedupe_key, projects_json, primary_project,
      class_kind, classification_json, read, archived, raw_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const inserted = [];
  let skipped = 0;

  db.exec('BEGIN');
  try {
    for (const raw of list) {
      if (!raw || typeof raw !== 'object') continue;
      const sig = S.normalizeSignal(raw, opts);
      const exists = stmtFind.get(sig.dedupeKey);
      if (exists) {
        skipped++;
        continue;
      }
      const primaryProject = (sig.projects && sig.projects[0]) || (sig.classification && sig.classification.project) || '';
      const classKind = (sig.classification && sig.classification.kind) || 'unclassified';
      stmtInsert.run(
        sig.id,
        sig.source,
        sig.connectorId,
        sig.account,
        sig.ts,
        sig.ingestedAt,
        sig.sender,
        sig.senderId,
        sig.channel,
        sig.threadId,
        sig.title,
        sig.body,
        sig.url,
        JSON.stringify(sig.attachments || []),
        sig.trust,
        sig.dedupeKey,
        JSON.stringify(sig.projects || []),
        primaryProject,
        classKind,
        JSON.stringify(sig.classification || {}),
        sig.read ? 1 : 0,
        sig.archived ? 1 : 0,
        JSON.stringify(sig.raw || {})
      );
      inserted.push(sig);
    }
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch {}
    throw e;
  }

  // Soft retention prune when inserting batches
  if (inserted.length > 0) {
    const countRow = db.prepare('SELECT COUNT(*) AS n FROM signals').get();
    if (countRow && countRow.n > MAX_SIGNALS_KEEP + 500) {
      const excess = countRow.n - MAX_SIGNALS_KEEP;
      db.prepare('DELETE FROM signals WHERE id IN (SELECT id FROM signals ORDER BY ts ASC LIMIT ?)').run(excess);
    }
  }

  return { insertedCount: inserted.length, skipped, items: inserted };
}

function list(rawRoot, query = {}) {
  const db = openDb(rawRoot);
  const where = [];
  const params = [];

  if (!query.includeArchived) {
    where.push('archived = 0');
  }
  if (query.source) {
    where.push('source = ?');
    params.push(String(query.source).toLowerCase());
  }
  if (query.connectorId) {
    where.push('connector_id = ?');
    params.push(String(query.connectorId));
  }
  if (query.account) {
    where.push('account = ?');
    params.push(String(query.account));
  }
  if (query.project) {
    where.push("(primary_project = ? OR projects_json LIKE ?)");
    params.push(String(query.project), `%"${String(query.project).replace(/"/g, '')}"%`);
  }
  if (query.kind) {
    where.push('class_kind = ?');
    params.push(String(query.kind).toLowerCase());
  }
  if (query.trust) {
    where.push('trust = ?');
    params.push(String(query.trust).toLowerCase());
  }
  if (query.unreadOnly) {
    where.push('read = 0');
  }
  if (query.since) {
    where.push('ts >= ?');
    params.push(String(query.since));
  }
  if (query.until) {
    where.push('ts <= ?');
    params.push(String(query.until));
  }
  if (query.q) {
    const like = '%' + String(query.q).trim().toLowerCase() + '%';
    where.push('(lower(title) LIKE ? OR lower(body) LIKE ? OR lower(sender) LIKE ? OR lower(channel) LIKE ?)');
    params.push(like, like, like, like);
  }

  const limit = Math.max(1, Math.min(500, Number(query.limit) || 80));
  const offset = Math.max(0, Number(query.offset) || 0);
  const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';

  if (query.compact) {
    const sql = `
      SELECT id, source, account, ts, sender, channel,
             title, substr(body, 1, 180) AS body, length(body) AS body_len, url,
             attachments_json, trust, projects_json,
             class_kind, classification_json, read, archived,
             json_extract(raw_json, '$.isNewsletter') AS is_newsletter
      FROM signals ${whereSql} ORDER BY ts DESC LIMIT ? OFFSET ?`;
    const rows = db.prepare(sql).all(...params, limit, offset);
    return rows.map(r => {
      const cls = safeParse(r.classification_json, {});
      const atts = safeParse(r.attachments_json, []);
      return {
        id: r.id,
        source: r.source,
        account: r.account || '',
        ts: r.ts,
        sender: r.sender || '',
        channel: r.channel || '',
        title: r.title || '',
        body: r.body || '',
        bodyTruncated: Number(r.body_len || 0) > 180,
        url: r.url || '',
        attachments: Array.isArray(atts) && atts.length ? atts.map(a => ({ name: a.name || '' })) : [],
        trust: r.trust || 'external',
        projects: safeParse(r.projects_json, []),
        classification: cls && cls.kind && cls.kind !== 'unclassified'
          ? { kind: cls.kind, project: cls.project || null, summary: cls.summary || '' }
          : { kind: r.class_kind || 'unclassified' },
        read: Boolean(r.read),
        archived: Boolean(r.archived),
        ...(r.is_newsletter ? { raw: { isNewsletter: true } } : {}),
      };
    });
  }

  const sql = `SELECT * FROM signals ${whereSql} ORDER BY ts DESC LIMIT ? OFFSET ?`;
  const rows = db.prepare(sql).all(...params, limit, offset);
  return rows.map(rowToSignal);
}

function bulkUpdate(rawRoot, opts = {}) {
  const db = openDb(rawRoot);
  const sets = [];
  const vals = [];
  if (opts.read !== undefined) { sets.push('read = ?'); vals.push(opts.read ? 1 : 0); }
  if (opts.archived !== undefined) { sets.push('archived = ?'); vals.push(opts.archived ? 1 : 0); }
  if (!sets.length) return { updated: 0 };

  if (Array.isArray(opts.ids) && opts.ids.length) {
    const clean = opts.ids.map(id => S.checkSignalId(id)).slice(0, 500);
    const placeholders = clean.map(() => '?').join(',');
    const res = db.prepare(`UPDATE signals SET ${sets.join(', ')} WHERE id IN (${placeholders})`).run(...vals, ...clean);
    return { updated: Number(res && res.changes) || 0 };
  }
  const where = ['archived = 0'];
  const wVals = [];
  if (opts.source) { where.push('source = ?'); wVals.push(String(opts.source).toLowerCase()); }
  if (opts.onlyUnread) where.push('read = 0');
  const res = db.prepare(`UPDATE signals SET ${sets.join(', ')} WHERE ${where.join(' AND ')}`).run(...vals, ...wVals);
  return { updated: Number(res && res.changes) || 0 };
}

function get(rawRoot, id) {
  const db = openDb(rawRoot);
  S.checkSignalId(id);
  const row = db.prepare('SELECT * FROM signals WHERE id = ?').get(id);
  return rowToSignal(row);
}

function thread(rawRoot, threadId, { limit = 100 } = {}) {
  const db = openDb(rawRoot);
  const rows = db.prepare('SELECT * FROM signals WHERE thread_id = ? ORDER BY ts ASC LIMIT ?')
    .all(String(threadId || ''), Math.max(1, Math.min(500, Number(limit) || 100)));
  return rows.map(rowToSignal);
}

function update(rawRoot, id, patch = {}) {
  const db = openDb(rawRoot);
  S.checkSignalId(id);
  const cur = get(rawRoot, id);
  if (!cur) throw S.fail('signal not found', 404);

  const projects = patch.projects !== undefined
    ? (Array.isArray(patch.projects) ? patch.projects.map(p => S.cleanStr(p, 120)).filter(Boolean) : [])
    : cur.projects;
  const classification = patch.classification !== undefined
    ? { ...cur.classification, ...patch.classification }
    : cur.classification;
  if (patch.project !== undefined) {
    const p = S.cleanStr(patch.project || '', 120) || null;
    classification.project = p;
    if (p && !projects.includes(p)) projects.unshift(p);
    if (!p && patch.projects === undefined) projects.length = 0;
  }
  if (patch.kind !== undefined && S.CLASS_SET.has(patch.kind)) {
    classification.kind = patch.kind;
  }
  const primaryProject = projects[0] || classification.project || '';
  const classKind = S.CLASS_SET.has(classification.kind) ? classification.kind : 'unclassified';
  const trust = patch.trust && S.TRUST_SET.has(patch.trust) ? patch.trust : cur.trust;
  const read = patch.read !== undefined ? Boolean(patch.read) : cur.read;
  const archived = patch.archived !== undefined ? Boolean(patch.archived) : cur.archived;

  db.prepare(`
    UPDATE signals
    SET projects_json = ?, primary_project = ?, class_kind = ?, classification_json = ?,
        trust = ?, read = ?, archived = ?
    WHERE id = ?
  `).run(
    JSON.stringify(projects),
    primaryProject,
    classKind,
    JSON.stringify(classification),
    trust,
    read ? 1 : 0,
    archived ? 1 : 0,
    id
  );
  return get(rawRoot, id);
}

function remove(rawRoot, id) {
  const db = openDb(rawRoot);
  S.checkSignalId(id);
  const res = db.prepare('DELETE FROM signals WHERE id = ?').run(id);
  return { deleted: Boolean(res && res.changes > 0), id };
}

// Fast indexed lookup of already-stored dedupe_keys so ingest skips project/TF-IDF work on dupes.
function existingDedupeKeys(rawRoot, keys = []) {
  const clean = (Array.isArray(keys) ? keys : []).map(k => String(k || '')).filter(Boolean);
  if (!clean.length) return [];
  const db = openDb(rawRoot);
  const found = [];
  for (let i = 0; i < clean.length; i += 200) {
    const chunk = clean.slice(i, i + 200);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = db.prepare(`SELECT dedupe_key FROM signals WHERE dedupe_key IN (${placeholders})`).all(...chunk);
    for (const r of rows) if (r && r.dedupe_key) found.push(r.dedupe_key);
  }
  return found;
}

function stats(rawRoot) {
  const db = openDb(rawRoot);
  const bySourceRows = db.prepare(
    'SELECT source, COUNT(*) AS n, SUM(CASE WHEN read = 0 THEN 1 ELSE 0 END) AS unread FROM signals WHERE archived = 0 GROUP BY source'
  ).all();
  const byKindRows = db.prepare('SELECT class_kind AS kind, COUNT(*) AS n FROM signals WHERE archived = 0 GROUP BY class_kind').all();
  const bySource = {};
  let total = 0;
  let unread = 0;
  for (const r of bySourceRows) {
    const c = Number(r.n || 0);
    const u = Number(r.unread || 0);
    total += c;
    unread += u;
    bySource[r.source] = { count: c, unread: u };
  }
  const byKind = {};
  for (const r of byKindRows) byKind[r.kind] = Number(r.n || 0);
  return { total, unread, bySource, byKind };
}

// ---- Connectors (0600 JSON in person's home) -------------------------------

const connectorsFile = root => path.join(absRoot(root), 'connectors.json');
const cursorsFile = root => path.join(absRoot(root), 'cursors.json');
const rulesFile = root => path.join(absRoot(root), 'rules.json');
const snapshotFile = (root, id) => {
  const safe = String(id || '').replace(/[^a-z0-9._-]/gi, '_').slice(0, 80);
  if (!safe) throw S.fail('invalid snapshot id');
  return path.join(absRoot(root), 'snapshots', safe + '.txt');
};

async function listConnectors(rawRoot, { redact = false } = {}) {
  const data = await readJson(connectorsFile(rawRoot), { connectors: [] });
  const list = Array.isArray(data && data.connectors) ? data.connectors : [];
  return redact ? list.map(S.redactConnector) : list;
}

async function getConnector(rawRoot, id, { redact = false } = {}) {
  S.checkConnectorId(id);
  const all = await listConnectors(rawRoot, { redact: false });
  const found = all.find(c => c.id === id) || null;
  return found && redact ? S.redactConnector(found) : found;
}

async function saveConnector(rawRoot, input) {
  const all = await listConnectors(rawRoot, { redact: false });
  const existing = input && input.id ? all.find(c => c.id === input.id) || null : null;
  const normalized = S.normalizeConnector(input, existing);
  const next = existing ? all.map(c => (c.id === existing.id ? normalized : c)) : [normalized, ...all];
  await writeAtomic(connectorsFile(rawRoot), JSON.stringify({ connectors: next }, null, 2) + '\n', 0o600);
  return S.redactConnector(normalized);
}

async function deleteConnector(rawRoot, id) {
  S.checkConnectorId(id);
  const all = await listConnectors(rawRoot, { redact: false });
  const next = all.filter(c => c.id !== id);
  await writeAtomic(connectorsFile(rawRoot), JSON.stringify({ connectors: next }, null, 2) + '\n', 0o600);
  const cursors = await readJson(cursorsFile(rawRoot), {});
  if (cursors && Object.prototype.hasOwnProperty.call(cursors, id)) {
    delete cursors[id];
    await writeAtomic(cursorsFile(rawRoot), JSON.stringify(cursors, null, 2) + '\n', 0o600);
  }
  return { deleted: next.length !== all.length, id };
}

async function getCursors(rawRoot) {
  const c = await readJson(cursorsFile(rawRoot), {});
  return c && typeof c === 'object' ? c : {};
}

async function setCursor(rawRoot, connectorId, patch) {
  const cursors = await getCursors(rawRoot);
  const key = S.cleanStr(connectorId, 120);
  if (!key) throw S.fail('connectorId required');
  cursors[key] = { ...(cursors[key] || {}), ...(patch || {}), updatedAt: new Date().toISOString() };
  await writeAtomic(cursorsFile(rawRoot), JSON.stringify(cursors, null, 2) + '\n', 0o600);
  return cursors[key];
}

async function getRules(rawRoot) {
  const r = await readJson(rulesFile(rawRoot), null);
  return {
    trustRules: Array.isArray(r && r.trustRules) ? r.trustRules : [],
    projectRules: Array.isArray(r && r.projectRules) ? r.projectRules : [],
    androidFilter: (r && r.androidFilter && typeof r.androidFilter === 'object') ? r.androidFilter : {
      enabled: false,
      mode: 'allowlist',
      packages: [
        'com.twitter.android',
        'com.Slack',
        'com.google.android.gm',
        'com.google.android.apps.messaging',
        'com.whatsapp',
        'com.facebook.orca',
        'com.github.android',
        'com.shopify.mobile',
      ],
    },
    desktopFilter: (r && r.desktopFilter && typeof r.desktopFilter === 'object') ? r.desktopFilter : {
      enabled: false,
      mode: 'blocklist',
      apps: ['Chattering', 'chattering', 'notify-send'],
    },
  };
}

async function saveRules(rawRoot, patch) {
  const cur = await getRules(rawRoot);
  const next = {
    trustRules: Array.isArray(patch && patch.trustRules) ? patch.trustRules : cur.trustRules,
    projectRules: Array.isArray(patch && patch.projectRules) ? patch.projectRules : cur.projectRules,
    androidFilter: patch && patch.androidFilter && typeof patch.androidFilter === 'object' ? { ...cur.androidFilter, ...patch.androidFilter } : cur.androidFilter,
    desktopFilter: patch && patch.desktopFilter && typeof patch.desktopFilter === 'object' ? { ...cur.desktopFilter, ...patch.desktopFilter } : cur.desktopFilter,
  };
  await writeAtomic(rulesFile(rawRoot), JSON.stringify(next, null, 2) + '\n', 0o600);
  return next;
}

async function getSnapshot(rawRoot, id) {
  try { return await fsp.readFile(snapshotFile(rawRoot, id), 'utf8'); } catch { return ''; }
}

async function saveSnapshot(rawRoot, id, text) {
  await writeAtomic(snapshotFile(rawRoot, id), String(text || '').slice(0, 500000), 0o600);
  return { ok: true };
}

const OPS = {
  ingest,
  existingDedupeKeys,
  list,
  get,
  thread,
  update,
  bulkUpdate,
  remove,
  stats,
  listConnectors,
  getConnector,
  saveConnector,
  deleteConnector,
  getCursors,
  setCursor,
  getRules,
  saveRules,
  getSnapshot,
  saveSnapshot,
  closeDb,
};

async function dispatch(method, root, ...args) {
  const fn = Object.prototype.hasOwnProperty.call(OPS, method) ? OPS[method] : null;
  if (!fn) throw S.fail('unknown signals op: ' + method);
  return fn(root, ...args);
}

module.exports = { ...OPS, dispatch };
