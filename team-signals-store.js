'use strict';
// team-signals-store.js — Hub-owned Two-Lane Team Signals Store & AES-256-GCM Connector Vault (design/126).
//
// Strictly separate from every person's private `~/notes/chattering/signals/signals.sqlite`.
// Lives under Hub-owned `DATA_DIR/team-signals/`:
//   - `signals.sqlite`             (0600 WAL: shared team signals, connectors metadata, team systems, runs, approvals)
//   - `connector-secrets.enc.json` (0600: AES-256-GCM encrypted connector secrets, AAD-bound per connector+field)
//   - `vault.key`                  (0600: 256-bit key unless `CHATTERING_CONNECTORS_KEY` env var is provided)
//
// Security & Privacy Invariants:
//   1. Hard privacy wall: personal-only sources (`android`, `desktop`, `sms`, `meeting`),
//      personal Slack DMs (`im`/`mpim`), and `scope: 'personal'` records are REFUSED here.
//   2. Group & project visibility: `canSeeTeamSignal(identity, sig)` denies guests/walled accounts
//      and restricts group-scoped or project-scoped signals to authorized teammates.
//   3. Write-only encrypted secrets: `listConnectors()` and `getConnector()` NEVER return plaintext.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const S = require('./signals.js');
const D = require('./signal-dedupe.js');
const CC = require('./company-connectors.js');

const VAULT_VERSION = 1;
const MAX_TEAM_SIGNALS_KEEP = 100000;
const PERSONAL_ONLY_SOURCES = new Set(['android', 'desktop', 'sms', 'meeting']);
const TEAM_SIGNAL_SOURCES = new Set([
  'slack', 'github', 'email', 'calendar', 'drive', 'linear', 'jira', 'webhook', 'system',
]);
const TEAM_CONNECTOR_ID_RE = /^tcon_[a-z0-9_-]{4,64}$/i;
const TEAM_SYSTEM_SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,62}$/;
const TEAM_APPROVAL_ID_RE = /^tapr_[a-z0-9_-]{6,64}$/i;

function makeTeamConnectorId() {
  return 'tcon_' + crypto.randomBytes(6).toString('hex');
}

function makeTeamApprovalId() {
  return 'tapr_' + crypto.randomBytes(8).toString('hex');
}

function makeTeamRunId() {
  return 'trun_' + crypto.randomBytes(8).toString('hex');
}

function parseHexKey(hex) {
  const clean = String(hex || '').trim();
  if (!/^[0-9a-f]{64}$/i.test(clean)) return null;
  return Buffer.from(clean, 'hex');
}

function safeJsonParse(str, fallback) {
  if (!str) return fallback;
  try { return JSON.parse(str); } catch { return fallback; }
}

// Enforce the hard privacy wall: refuse personal-only sources, personal DMs, and personal-scoped records.
function checkPersonalLeakage(item) {
  if (!item || typeof item !== 'object') return { blocked: true, reason: 'invalid signal payload' };
  const scope = String(item.scope || 'team').trim().toLowerCase();
  if (scope === 'personal' || scope === 'private') {
    return { blocked: true, reason: 'personal-scoped signal cannot enter team-signals-store' };
  }
  const source = String(item.source || '').trim().toLowerCase();
  if (PERSONAL_ONLY_SOURCES.has(source)) {
    return { blocked: true, reason: `personal-only source "${source}" cannot enter team-signals-store` };
  }
  const raw = item.raw && typeof item.raw === 'object' ? item.raw : {};
  const chType = String(raw.channelType || raw.channel_type || '').toLowerCase();
  const chId = String(raw.channelId || raw.channel_id || '');
  const chLabel = String(item.channelOrRepo || item.channel || '');
  if (chType === 'im' || chType === 'mpim' || raw.isDm === true || raw.personalOnly === true) {
    return { blocked: true, reason: 'private DM or personal-only message cannot enter team-signals-store' };
  }
  if (source === 'slack' && (chId.startsWith('D') || /(?:^|·\s*)DM:/i.test(chLabel))) {
    return { blocked: true, reason: 'personal Slack DM cannot enter team-signals-store' };
  }
  return { blocked: false, reason: null };
}

// Evaluate whether a signed-in viewer may see a team signal.
function canSeeTeamSignal(identity, sig, {
  isOwnerTier = id => Boolean(id && ['console', 'owner', 'admin'].includes(id.tier)),
  canSeeProject = null,
} = {}) {
  if (!identity || !identity.user || !sig) return false;
  const user = identity.user;
  if (user.disabled) return false;
  // Guests and walled users NEVER see shared company signals
  if (user.scope === 'guest' || user.walled === true) return false;
  if (isOwnerTier(identity)) return true;

  const allowedGroups = CC.normalizeGroups(sig.allowedGroups || []);
  if (allowedGroups.length > 0) {
    const userGroups = new Set(CC.normalizeGroups(user.groups || []));
    const hasGroup = allowedGroups.some(g => userGroups.has(g));
    if (!hasGroup) return false;
  }

  const projects = Array.isArray(sig.projects) && sig.projects.length
    ? sig.projects
    : (sig.project ? [sig.project] : []);
  if (projects.length > 0 && typeof canSeeProject === 'function') {
    const anyAllowed = projects.some(p => {
      try { return Boolean(canSeeProject(identity, p)); } catch { return false; }
    });
    if (!anyAllowed) return false;
  }
  return true;
}

// ============================================================================
// Hub-owned AES-256-GCM Connector Secrets Vault
// ============================================================================

function createConnectorSecretsVault({ baseDir, masterKeyHex = null } = {}) {
  const keyFile = path.join(baseDir, 'vault.key');
  const storeFile = path.join(baseDir, 'connector-secrets.enc.json');
  let cachedKey = null;

  // hub-own: create private 0700 hub directory for encrypted company connector secrets
  function ensureDir() {
    fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(baseDir, 0o700); } catch {}
  }

  // hub-own: load or create the hub's 0600 AES-256 master key for company connector secrets
  function loadMasterKey() {
    if (cachedKey) return cachedKey;
    const fromEnv = parseHexKey(masterKeyHex || process.env.CHATTERING_CONNECTORS_KEY || '');
    if (fromEnv) {
      cachedKey = fromEnv;
      return cachedKey;
    }
    ensureDir();
    try {
      const existing = parseHexKey(fs.readFileSync(keyFile, 'utf8'));
      if (existing) {
        cachedKey = existing;
        return cachedKey;
      }
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    const generated = crypto.randomBytes(32);
    try {
      fs.writeFileSync(keyFile, generated.toString('hex') + '\n', { mode: 0o600, flag: 'wx' });
      cachedKey = generated;
      return cachedKey;
    } catch (e) {
      if (e.code === 'EEXIST') {
        const existing = parseHexKey(fs.readFileSync(keyFile, 'utf8'));
        if (existing) {
          cachedKey = existing;
          return cachedKey;
        }
      }
      throw e;
    }
  }

  let cachedStore = null;
  let cachedStoreSig = '';
  // hub-own: read hub-owned encrypted company connector secrets file from DATA_DIR/team-signals
  function readStore() {
    try {
      const st = fs.statSync(storeFile);
      const sig = `${st.ino}:${st.size}:${st.mtimeMs}`;
      if (cachedStore && cachedStoreSig === sig) return cachedStore;
      const raw = fs.readFileSync(storeFile, 'utf8');
      const parsed = raw.trim() ? JSON.parse(raw) : null;
      if (parsed && typeof parsed === 'object' && parsed.connectors && typeof parsed.connectors === 'object') {
        cachedStore = parsed;
        cachedStoreSig = sig;
        return parsed;
      }
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      cachedStore = null;
      cachedStoreSig = '';
    }
    return { version: VAULT_VERSION, connectors: {} };
  }

  // hub-own: atomically write hub-owned encrypted company connector secrets with 0600 permissions
  function writeStore(store) {
    ensureDir();
    const outObj = {
      version: VAULT_VERSION,
      updatedAt: new Date().toISOString(),
      connectors: store.connectors || {},
    };
    const payload = JSON.stringify(outObj, null, 2) + '\n';
    const tmp = `${storeFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, payload, { mode: 0o600 });
    fs.renameSync(tmp, storeFile);
    try { fs.chmodSync(storeFile, 0o600); } catch {}
    try {
      const st = fs.statSync(storeFile);
      cachedStore = outObj;
      cachedStoreSig = `${st.ino}:${st.size}:${st.mtimeMs}`;
    } catch {
      cachedStore = null;
      cachedStoreSig = '';
    }
  }

  function aadFor(connectorId, field) {
    return Buffer.from(`chattering-team-connector-secret:v1:${connectorId}:${field}`, 'utf8');
  }

  function encryptField(connectorId, field, plaintext) {
    const key = loadMasterKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(aadFor(connectorId, field));
    const ct = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      alg: 'aes-256-gcm',
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      ct: ct.toString('base64'),
      masked: CC.maskSecretValue(plaintext),
    };
  }

  function decryptField(connectorId, field, rec) {
    if (!rec || rec.alg !== 'aes-256-gcm' || !rec.iv || !rec.tag || !rec.ct) {
      throw new Error(`Corrupt connector secret record for ${connectorId}:${field}`);
    }
    const key = loadMasterKey();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(rec.iv, 'base64'));
    decipher.setAAD(aadFor(connectorId, field));
    decipher.setAuthTag(Buffer.from(rec.tag, 'base64'));
    const plain = Buffer.concat([
      decipher.update(Buffer.from(rec.ct, 'base64')),
      decipher.final(),
    ]);
    return plain.toString('utf8');
  }

  function updateSecrets(connectorId, secretUpdates = {}, { clearSecrets = [], updatedBy = null } = {}) {
    const store = readStore();
    const existing = (store.connectors[connectorId] && typeof store.connectors[connectorId] === 'object')
      ? { ...store.connectors[connectorId] }
      : {};
    const now = new Date().toISOString();
    let dirty = false;

    for (const k of (Array.isArray(clearSecrets) ? clearSecrets : [])) {
      if (Object.prototype.hasOwnProperty.call(existing, k)) {
        delete existing[k];
        dirty = true;
      }
    }
    for (const [k, v] of Object.entries(secretUpdates || {})) {
      if (!CC.COMPANY_SECRET_KEY_SET.has(k)) continue;
      if (typeof v !== 'string' || !v.length) continue;
      if (v.includes('\0')) throw S.fail(`Secret ${k} cannot contain NUL bytes.`);
      existing[k] = {
        ...encryptField(connectorId, k, v),
        updatedAt: now,
        updatedBy: updatedBy ? String(updatedBy) : null,
      };
      dirty = true;
    }

    if (dirty) {
      if (Object.keys(existing).length) store.connectors[connectorId] = existing;
      else delete store.connectors[connectorId];
      writeStore(store);
    }
    return getMaskedMeta(connectorId);
  }

  function getMaskedMeta(connectorId) {
    const store = readStore();
    const entry = store.connectors[connectorId] || {};
    const out = {};
    for (const [k, rec] of Object.entries(entry)) {
      out[k] = {
        masked: (rec && rec.masked) || '••••••••',
        updatedAt: (rec && rec.updatedAt) || null,
      };
    }
    return out;
  }

  // Internal server-only secret resolution — NEVER return from HTTP routes!
  function resolveSecrets(connectorId) {
    const store = readStore();
    const entry = store.connectors[connectorId] || {};
    const secrets = {};
    for (const [k, rec] of Object.entries(entry)) {
      if (!CC.COMPANY_SECRET_KEY_SET.has(k)) continue;
      secrets[k] = decryptField(connectorId, k, rec);
    }
    return secrets;
  }

  function removeConnector(connectorId) {
    const store = readStore();
    if (!Object.prototype.hasOwnProperty.call(store.connectors, connectorId)) return false;
    delete store.connectors[connectorId];
    writeStore(store);
    return true;
  }

  return {
    keyFile,
    storeFile,
    updateSecrets,
    getMaskedMeta,
    resolveSecrets,
    removeConnector,
  };
}

// ============================================================================
// Hub-owned Team Signals & Automations SQLite Store
// ============================================================================

function createTeamSignalsStore({ dataDir, masterKeyHex = null } = {}) {
  if (!dataDir) throw new Error('createTeamSignalsStore requires dataDir.');
  const baseDir = path.join(path.resolve(dataDir), 'team-signals');
  const dbPath = path.join(baseDir, 'signals.sqlite');
  const vault = createConnectorSecretsVault({ baseDir, masterKeyHex });
  let db = null;

  // hub-own: open and initialize Hub-owned team signals SQLite WAL database under DATA_DIR/team-signals
  function openDb() {
    if (db) return db;
    fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(baseDir, 0o700); } catch {}
    db = new DatabaseSync(dbPath);
    try { fs.chmodSync(dbPath, 0o600); } catch {}
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
    db.exec('PRAGMA busy_timeout = 10000;');
    db.exec(`
      CREATE TABLE IF NOT EXISTS team_signals (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL DEFAULT 'team' CHECK(scope = 'team'),
        source TEXT NOT NULL,
        connector_id TEXT NOT NULL DEFAULT '',
        account TEXT NOT NULL DEFAULT '',
        ts TEXT NOT NULL,
        ingested_at TEXT NOT NULL,
        sender TEXT NOT NULL DEFAULT '',
        sender_id TEXT NOT NULL DEFAULT '',
        channel TEXT NOT NULL DEFAULT '',
        channel_or_repo TEXT NOT NULL DEFAULT '',
        thread_id TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL DEFAULT '',
        body TEXT NOT NULL DEFAULT '',
        url TEXT NOT NULL DEFAULT '',
        attachments_json TEXT NOT NULL DEFAULT '[]',
        trust TEXT NOT NULL DEFAULT 'external' CHECK(trust IN ('external', 'trusted')),
        dedupe_key TEXT NOT NULL UNIQUE,
        rolling_key TEXT NOT NULL DEFAULT '',
        project TEXT NOT NULL DEFAULT '',
        projects_json TEXT NOT NULL DEFAULT '[]',
        allowed_groups_json TEXT NOT NULL DEFAULT '[]',
        class_kind TEXT NOT NULL DEFAULT 'unclassified',
        classification_json TEXT NOT NULL DEFAULT '{}',
        archived INTEGER NOT NULL DEFAULT 0,
        raw_json TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX IF NOT EXISTS idx_tsig_ts ON team_signals(archived, ts DESC);
      CREATE INDEX IF NOT EXISTS idx_tsig_proj_ts ON team_signals(project, ts DESC);
      CREATE INDEX IF NOT EXISTS idx_tsig_source_ts ON team_signals(source, ts DESC);
      CREATE INDEX IF NOT EXISTS idx_tsig_conn_ts ON team_signals(connector_id, ts DESC);
      CREATE INDEX IF NOT EXISTS idx_tsig_rolling ON team_signals(rolling_key, ts DESC);
      CREATE INDEX IF NOT EXISTS idx_tsig_thread ON team_signals(thread_id, ts ASC);

      CREATE TABLE IF NOT EXISTS team_connectors (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        account TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1,
        poll_interval_sec INTEGER NOT NULL DEFAULT 120,
        default_project TEXT NOT NULL DEFAULT '',
        default_trust TEXT NOT NULL DEFAULT 'external',
        allowed_groups_json TEXT NOT NULL DEFAULT '[]',
        config_json TEXT NOT NULL DEFAULT '{}',
        cursor_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        created_by TEXT,
        updated_by TEXT
      );

      CREATE TABLE IF NOT EXISTS team_systems (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 0,
        project TEXT NOT NULL DEFAULT '',
        cwd TEXT NOT NULL DEFAULT '',
        allowed_groups_json TEXT NOT NULL DEFAULT '[]',
        config_json TEXT NOT NULL DEFAULT '{}',
        prompt TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        created_by TEXT,
        updated_by TEXT
      );

      CREATE TABLE IF NOT EXISTS team_system_runs (
        id TEXT PRIMARY KEY,
        system_id TEXT NOT NULL,
        system_slug TEXT NOT NULL,
        trigger_kind TEXT NOT NULL,
        signal_id TEXT,
        dedupe_key TEXT,
        thread_key TEXT,
        conversation_id TEXT,
        execution_target_json TEXT NOT NULL DEFAULT '{}',
        access_mode TEXT NOT NULL DEFAULT 'ask',
        access_clamped INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'running',
        summary TEXT NOT NULL DEFAULT '',
        notified INTEGER NOT NULL DEFAULT 0,
        error TEXT,
        meta_json TEXT NOT NULL DEFAULT '{}',
        started_at TEXT NOT NULL,
        finished_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_truns_sys_start ON team_system_runs(system_id, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_truns_dedupe ON team_system_runs(system_id, dedupe_key, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_truns_conv ON team_system_runs(conversation_id);

      CREATE TABLE IF NOT EXISTS team_thread_sessions (
        system_id TEXT NOT NULL,
        thread_key TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (system_id, thread_key)
      );

      CREATE TABLE IF NOT EXISTS team_trigger_state (
        system_id TEXT NOT NULL,
        trigger_idx INTEGER NOT NULL,
        last_key TEXT NOT NULL DEFAULT '',
        last_hash TEXT NOT NULL DEFAULT '',
        last_run_at TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (system_id, trigger_idx)
      );

      CREATE TABLE IF NOT EXISTS team_approvals (
        id TEXT PRIMARY KEY,
        run_id TEXT,
        system_id TEXT NOT NULL,
        system_slug TEXT NOT NULL,
        project TEXT NOT NULL DEFAULT '',
        signal_id TEXT,
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        action_description TEXT NOT NULL DEFAULT '',
        approver_groups_json TEXT NOT NULL DEFAULT '[]',
        approver_user_ids_json TEXT NOT NULL DEFAULT '[]',
        slack_channel TEXT NOT NULL DEFAULT '',
        slack_ts TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending',
        decided_by TEXT,
        decided_at TEXT,
        decision_note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_tappr_status ON team_approvals(status, created_at DESC);
    `);
    return db;
  }

  function close() {
    if (db) {
      try { db.exec('PRAGMA wal_checkpoint(PASSIVE)'); } catch {}
      try { db.close(); } catch {}
      db = null;
    }
  }

  // ---- Team Signals CRUD ---------------------------------------------------

  function rowToTeamSignal(row) {
    if (!row) return null;
    const projects = safeJsonParse(row.projects_json, []);
    const project = row.project || projects[0] || '';
    return {
      id: row.id,
      scope: 'team',
      source: row.source,
      connectorId: row.connector_id || '',
      account: row.account || '',
      ts: row.ts,
      ingestedAt: row.ingested_at,
      sender: row.sender || '',
      senderId: row.sender_id || '',
      channel: row.channel || '',
      channelOrRepo: row.channel_or_repo || row.channel || '',
      threadId: row.thread_id || '',
      title: row.title || '',
      body: row.body || '',
      url: row.url || '',
      attachments: safeJsonParse(row.attachments_json, []),
      trust: row.trust === 'trusted' ? 'trusted' : 'external',
      dedupeKey: row.dedupe_key,
      rollingKey: row.rolling_key || '',
      project,
      projects: project && !projects.includes(project) ? [project, ...projects] : projects,
      allowedGroups: safeJsonParse(row.allowed_groups_json, []),
      classification: safeJsonParse(row.classification_json, { kind: row.class_kind || 'unclassified' }),
      archived: Boolean(row.archived),
      raw: safeJsonParse(row.raw_json, {}),
    };
  }

  function normalizeTeamSignalInput(rawInput, { nowIso = null } = {}) {
    const leak = checkPersonalLeakage(rawInput);
    if (leak.blocked) {
      return { blocked: true, reason: leak.reason };
    }
    const rawSource = S.cleanStr(rawInput.source || 'webhook', 40).toLowerCase();
    const source = TEAM_SIGNAL_SOURCES.has(rawSource) ? rawSource : 'webhook';
    const base = S.normalizeSignal({ ...rawInput, source }, { nowIso, defaultTrust: 'external' });
    const trust = rawInput.trust === 'trusted' ? 'trusted' : 'external';
    const projects = [...(base.projects || [])];
    const explicitProj = S.cleanStr(rawInput.project || '', 120);
    if (explicitProj && !projects.includes(explicitProj)) projects.unshift(explicitProj);
    const project = projects[0] || '';
    const allowedGroups = CC.normalizeGroups(rawInput.allowedGroups || []);
    const channelOrRepo = S.cleanStr(rawInput.channelOrRepo || rawInput.channel || base.channel || '', 240);
    const teamSig = {
      ...base,
      scope: 'team',
      source,
      trust,
      project,
      projects,
      channelOrRepo,
      allowedGroups,
    };
    const dedupeInfo = D.analyzeSignalDedupe(teamSig);
    teamSig.dedupeKey = dedupeInfo.key;
    teamSig.rollingKey = dedupeInfo.rollingKey;
    return { blocked: false, signal: teamSig, dedupeInfo };
  }

  function ingestTeamSignals(items, { nowIso = null, rollingWindowMs = D.DEFAULT_ROLLING_WINDOW_MS } = {}) {
    const d = openDb();
    const list = Array.isArray(items) ? items : [items];
    const stmtFindKey = d.prepare('SELECT id FROM team_signals WHERE dedupe_key = ?');
    const stmtFindRolling = d.prepare(
      'SELECT * FROM team_signals WHERE rolling_key = ? AND ts >= ? AND ts <= ? LIMIT 5'
    );
    const stmtFindRecentChannel = d.prepare(
      'SELECT * FROM team_signals WHERE source = ? AND channel_or_repo = ? AND sender = ? AND ts >= ? AND ts <= ? ORDER BY ts DESC LIMIT 10'
    );
    const stmtInsert = d.prepare(`
      INSERT INTO team_signals (
        id, scope, source, connector_id, account, ts, ingested_at,
        sender, sender_id, channel, channel_or_repo, thread_id, title, body, url,
        attachments_json, trust, dedupe_key, rolling_key, project, projects_json,
        allowed_groups_json, class_kind, classification_json, archived, raw_json
      ) VALUES (?, 'team', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const inserted = [];
    const rejectedPersonal = [];
    let skipped = 0;

    d.exec('BEGIN');
    try {
      for (const raw of list) {
        const res = normalizeTeamSignalInput(raw, { nowIso });
        if (res.blocked) {
          rejectedPersonal.push({ reason: res.reason, title: raw && raw.title ? String(raw.title).slice(0, 80) : '' });
          continue;
        }
        const { signal: sig, dedupeInfo } = res;
        if (stmtFindKey.get(sig.dedupeKey)) {
          skipped++;
          continue;
        }
        // For non-immutable rolling items, also check sliding window near-duplicates
        if (!dedupeInfo.immutable) {
          const tsMs = Date.parse(sig.ts) || Date.now();
          const minIso = new Date(tsMs - rollingWindowMs).toISOString();
          const maxIso = new Date(tsMs + rollingWindowMs).toISOString();
          const rollHits = stmtFindRolling.all(sig.rollingKey, minIso, maxIso);
          if (rollHits.length > 0) {
            skipped++;
            continue;
          }
          const nearCandidates = stmtFindRecentChannel.all(sig.source, sig.channelOrRepo, sig.sender, minIso, maxIso)
            .map(rowToTeamSignal);
          if (nearCandidates.some(c => D.areRollingDuplicates(c, sig, { windowMs: rollingWindowMs }))) {
            skipped++;
            continue;
          }
        }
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
          sig.channelOrRepo,
          sig.threadId,
          sig.title,
          sig.body,
          sig.url,
          JSON.stringify(sig.attachments || []),
          sig.trust,
          sig.dedupeKey,
          sig.rollingKey,
          sig.project,
          JSON.stringify(sig.projects || []),
          JSON.stringify(sig.allowedGroups || []),
          classKind,
          JSON.stringify(sig.classification || {}),
          sig.archived ? 1 : 0,
          JSON.stringify(sig.raw || {})
        );
        inserted.push(sig);
      }
      d.exec('COMMIT');
    } catch (e) {
      try { d.exec('ROLLBACK'); } catch {}
      throw e;
    }

    if (inserted.length > 0) {
      const cnt = d.prepare('SELECT COUNT(*) AS n FROM team_signals').get();
      if (cnt && cnt.n > MAX_TEAM_SIGNALS_KEEP + 500) {
        const excess = cnt.n - MAX_TEAM_SIGNALS_KEEP;
        d.prepare('DELETE FROM team_signals WHERE id IN (SELECT id FROM team_signals ORDER BY ts ASC LIMIT ?)').run(excess);
      }
    }

    return {
      insertedCount: inserted.length,
      skipped,
      rejectedPersonalCount: rejectedPersonal.length,
      rejectedPersonal,
      items: inserted,
    };
  }

  function listTeamSignals(query = {}, visibilityOpts = null) {
    const d = openDb();
    const where = [];
    const params = [];

    if (!query.includeArchived) where.push('archived = 0');
    if (query.source) { where.push('source = ?'); params.push(String(query.source).toLowerCase()); }
    if (query.connectorId) { where.push('connector_id = ?'); params.push(String(query.connectorId)); }
    if (query.project) {
      where.push('(project = ? OR projects_json LIKE ?)');
      params.push(String(query.project), `%"${String(query.project).replace(/"/g, '')}"%`);
    }
    if (query.channelOrRepo) {
      where.push('lower(channel_or_repo) LIKE ?');
      params.push('%' + String(query.channelOrRepo).toLowerCase() + '%');
    }
    if (query.trust) { where.push('trust = ?'); params.push(String(query.trust).toLowerCase()); }
    if (query.since) { where.push('ts >= ?'); params.push(String(query.since)); }
    if (query.until) { where.push('ts <= ?'); params.push(String(query.until)); }
    if (query.q) {
      const like = '%' + String(query.q).trim().toLowerCase() + '%';
      where.push('(lower(title) LIKE ? OR lower(body) LIKE ? OR lower(sender) LIKE ? OR lower(channel_or_repo) LIKE ?)');
      params.push(like, like, like, like);
    }

    const limit = Math.max(1, Math.min(500, Number(query.limit) || 80));
    const offset = Math.max(0, Number(query.offset) || 0);
    const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';

    // Over-fetch when visibility filtering is applied so offset/limit remain accurate
    const fetchLimit = visibilityOpts ? Math.min(2000, (limit + offset) * 3 + 50) : limit;
    const fetchOffset = visibilityOpts ? 0 : offset;
    const rows = d.prepare(`SELECT * FROM team_signals ${whereSql} ORDER BY ts DESC LIMIT ? OFFSET ?`)
      .all(...params, fetchLimit, fetchOffset);

    let items = rows.map(rowToTeamSignal);
    if (visibilityOpts && visibilityOpts.identity) {
      items = items.filter(sig => canSeeTeamSignal(visibilityOpts.identity, sig, visibilityOpts));
      items = items.slice(offset, offset + limit);
    }

    if (query.compact) {
      return items.map(s => ({
        id: s.id,
        scope: 'team',
        source: s.source,
        connectorId: s.connectorId,
        account: s.account,
        ts: s.ts,
        sender: s.sender,
        channel: s.channel,
        channelOrRepo: s.channelOrRepo,
        title: s.title,
        body: String(s.body || '').slice(0, 220),
        bodyTruncated: String(s.body || '').length > 220,
        url: s.url,
        trust: s.trust,
        project: s.project,
        projects: s.projects,
        allowedGroups: s.allowedGroups,
        classification: s.classification,
        archived: s.archived,
      }));
    }
    return items;
  }

  function listAll({ limit = 10000, includeArchived = true } = {}) {
    const d = openDb();
    const whereSql = includeArchived ? '' : 'WHERE archived = 0';
    return d.prepare(`SELECT * FROM team_signals ${whereSql} ORDER BY ts DESC LIMIT ?`)
      .all(Math.max(1, Math.min(50000, Number(limit) || 10000)))
      .map(rowToTeamSignal);
  }

  function getTeamSignal(id) {
    const d = openDb();
    S.checkSignalId(id);
    return rowToTeamSignal(d.prepare('SELECT * FROM team_signals WHERE id = ?').get(id));
  }

  function updateTeamSignal(id, patch = {}) {
    const d = openDb();
    S.checkSignalId(id);
    const cur = getTeamSignal(id);
    if (!cur) throw S.fail('team signal not found', 404);
    const projects = patch.projects !== undefined
      ? (Array.isArray(patch.projects) ? patch.projects.map(p => S.cleanStr(p, 120)).filter(Boolean) : [])
      : cur.projects;
    const project = patch.project !== undefined ? S.cleanStr(patch.project || '', 120) : (projects[0] || cur.project || '');
    if (project && !projects.includes(project)) projects.unshift(project);
    const allowedGroups = patch.allowedGroups !== undefined ? CC.normalizeGroups(patch.allowedGroups) : cur.allowedGroups;
    const trust = patch.trust === 'trusted' || patch.trust === 'external' ? patch.trust : cur.trust;
    const archived = patch.archived !== undefined ? Boolean(patch.archived) : cur.archived;
    const classification = patch.classification !== undefined
      ? { ...cur.classification, ...patch.classification }
      : cur.classification;
    const classKind = S.CLASS_SET.has(classification.kind) ? classification.kind : 'unclassified';

    d.prepare(`
      UPDATE team_signals
      SET project = ?, projects_json = ?, allowed_groups_json = ?, trust = ?,
          class_kind = ?, classification_json = ?, archived = ?
      WHERE id = ?
    `).run(
      project,
      JSON.stringify(projects),
      JSON.stringify(allowedGroups),
      trust,
      classKind,
      JSON.stringify(classification),
      archived ? 1 : 0,
      id
    );
    return getTeamSignal(id);
  }

  function applyCompactMerge(id, patch = {}) {
    const d = openDb();
    const cur = getTeamSignal(id);
    if (!cur) return null;
    const projects = Array.isArray(patch.projects) ? patch.projects : cur.projects;
    const project = patch.project !== undefined ? String(patch.project || '') : (projects[0] || cur.project || '');
    const allowedGroups = Array.isArray(patch.allowedGroups) ? CC.normalizeGroups(patch.allowedGroups) : cur.allowedGroups;
    const body = patch.body !== undefined ? String(patch.body) : cur.body;
    const url = patch.url !== undefined ? String(patch.url) : cur.url;
    const attachments = Array.isArray(patch.attachments) ? patch.attachments : cur.attachments;
    const dedupeKey = patch.dedupeKey ? String(patch.dedupeKey) : cur.dedupeKey;
    const archived = patch.archived !== undefined ? (patch.archived ? 1 : 0) : (cur.archived ? 1 : 0);

    d.prepare(`
      UPDATE team_signals
      SET dedupe_key = ?, project = ?, projects_json = ?, allowed_groups_json = ?,
          body = ?, url = ?, attachments_json = ?, archived = ?
      WHERE id = ?
    `).run(
      dedupeKey,
      project,
      JSON.stringify(projects),
      JSON.stringify(allowedGroups),
      body,
      url,
      JSON.stringify(attachments),
      archived,
      id
    );
    return getTeamSignal(id);
  }

  function removeTeamSignal(id) {
    const d = openDb();
    S.checkSignalId(id);
    const res = d.prepare('DELETE FROM team_signals WHERE id = ?').run(id);
    return { deleted: Boolean(res && res.changes > 0), id };
  }

  function teamSignalStats(visibilityOpts = null) {
    const items = listTeamSignals({ limit: 500, includeArchived: false }, visibilityOpts);
    const bySource = {};
    const byProject = {};
    for (const s of items) {
      bySource[s.source] = (bySource[s.source] || 0) + 1;
      if (s.project) byProject[s.project] = (byProject[s.project] || 0) + 1;
    }
    return { total: items.length, bySource, byProject };
  }

  function escapeProjectFence(text) {
    return String(text || '').replace(
      /[<\uFF1C\u27E8](\s*\/?\s*(?:untrusted_signal|signal|related_context|team_project_signals|untrusted_webhook)\b)/gi,
      '&lt;$1'
    );
  }

  // Expose shared team signals cleanly for shared project memory (design/126).
  function getTeamSignalsForProject(project, {
    since = null,
    limit = 30,
    sources = null,
    identity = null,
    isOwnerTier = undefined,
    canSeeProject = undefined,
    maxGroups = null,
  } = {}) {
    const cleanProject = S.cleanStr(project || '', 120);
    if (!cleanProject) return { project: '', count: 0, items: [], summaryText: '' };
    const visOpts = identity ? { identity, isOwnerTier, canSeeProject } : null;
    let items = listTeamSignals({
      project: cleanProject,
      since: since || undefined,
      limit: Math.max(1, Math.min(200, Number(limit) || 30)),
    }, visOpts);
    // When invoked without a specific user identity (e.g., team automation related context),
    // never leak group-restricted signals into a broader-audience automation!
    if (!visOpts && Array.isArray(maxGroups)) {
      const scopeGroups = CC.normalizeGroups(maxGroups);
      items = items.filter(s => {
        const sigGroups = CC.normalizeGroups(s.allowedGroups || []);
        if (!sigGroups.length) return true;
        if (!scopeGroups.length) return false;
        const sigSet = new Set(sigGroups);
        return scopeGroups.every(g => sigSet.has(g));
      });
    }
    if (Array.isArray(sources) && sources.length) {
      const set = new Set(sources.map(s => String(s).toLowerCase()));
      items = items.filter(s => set.has(s.source));
    }
    const summaryLines = items.map(s => {
      const when = String(s.ts || '').slice(0, 16).replace('T', ' ');
      const snippet = escapeProjectFence(String(s.body || '')).replace(/\s+/g, ' ').trim().slice(0, 220);
      const ch = escapeProjectFence(s.channelOrRepo || s.account || '');
      const title = escapeProjectFence(s.title || '');
      return `- [${when}] (${s.source} · ${ch}; trust="${s.trust}") ${title}${snippet ? ' — ' + snippet : ''}`;
    });
    const summaryText = summaryLines.length
      ? `<team_project_signals project="${escapeProjectFence(cleanProject).replace(/"/g, "'")}">\n${summaryLines.join('\n')}\n</team_project_signals>`
      : '';
    return { project: cleanProject, count: items.length, items, summaryText };
  }

  async function compactDuplicates(opts = {}) {
    return D.compactDuplicates({
      listAll,
      update: updateTeamSignal,
      applyCompactMerge,
      remove: removeTeamSignal,
    }, opts);
  }

  // ---- Company Connectors CRUD ---------------------------------------------

  function hydrateRedactedConnector(row) {
    if (!row) return null;
    const publicCfg = safeJsonParse(row.config_json, {});
    const secretMeta = vault.getMaskedMeta(row.id);
    const mergedCfg = { ...publicCfg };
    for (const [k, info] of Object.entries(secretMeta)) {
      mergedCfg[k] = info.masked;
      mergedCfg[k + 'Set'] = true;
    }
    const cursor = safeJsonParse(row.cursor_json, {});
    return {
      id: row.id,
      scope: 'team',
      kind: row.kind,
      name: row.name,
      account: row.account || '',
      enabled: Boolean(row.enabled),
      pollIntervalSec: Number(row.poll_interval_sec) || 120,
      defaultProject: row.default_project || null,
      defaultTrust: row.default_trust === 'trusted' ? 'trusted' : 'external',
      allowedGroups: safeJsonParse(row.allowed_groups_json, []),
      config: mergedCfg,
      cursor,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      createdBy: row.created_by || null,
      updatedBy: row.updated_by || null,
    };
  }

  function listConnectors() {
    const d = openDb();
    return d.prepare('SELECT * FROM team_connectors ORDER BY updated_at DESC').all().map(hydrateRedactedConnector);
  }

  function getConnector(id) {
    const d = openDb();
    if (!TEAM_CONNECTOR_ID_RE.test(String(id || ''))) throw S.fail('invalid team connector id');
    return hydrateRedactedConnector(d.prepare('SELECT * FROM team_connectors WHERE id = ?').get(id));
  }

  // Internal server-only: returns { connector (public metadata), secrets (decrypted) }.
  // NEVER return `secrets` from any HTTP endpoint!
  function getConnectorWithSecrets(id) {
    const d = openDb();
    if (!TEAM_CONNECTOR_ID_RE.test(String(id || ''))) return null;
    const row = d.prepare('SELECT * FROM team_connectors WHERE id = ?').get(id);
    if (!row) return null;
    const connector = {
      id: row.id,
      scope: 'team',
      kind: row.kind,
      name: row.name,
      account: row.account || '',
      enabled: Boolean(row.enabled),
      pollIntervalSec: Number(row.poll_interval_sec) || 120,
      defaultProject: row.default_project || null,
      defaultTrust: row.default_trust === 'trusted' ? 'trusted' : 'external',
      allowedGroups: safeJsonParse(row.allowed_groups_json, []),
      config: safeJsonParse(row.config_json, {}),
      cursor: safeJsonParse(row.cursor_json, {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
    const secrets = vault.resolveSecrets(row.id);
    return { connector, secrets };
  }

  function findConnectorsByKindWithSecrets(kind, { enabledOnly = true } = {}) {
    const d = openDb();
    const normKind = CC.normalizeCompanyConnectorKind(kind);
    const sql = enabledOnly
      ? 'SELECT id FROM team_connectors WHERE kind = ? AND enabled = 1 ORDER BY updated_at DESC'
      : 'SELECT id FROM team_connectors WHERE kind = ? ORDER BY updated_at DESC';
    return d.prepare(sql).all(normKind).map(r => getConnectorWithSecrets(r.id)).filter(Boolean);
  }

  function saveConnector(input = {}, { updatedBy = null } = {}) {
    const d = openDb();
    const hasId = input.id && TEAM_CONNECTOR_ID_RE.test(String(input.id));
    const existingRow = hasId ? d.prepare('SELECT * FROM team_connectors WHERE id = ?').get(String(input.id)) : null;
    const kind = CC.normalizeCompanyConnectorKind(input.kind || (existingRow && existingRow.kind) || '');
    const id = existingRow ? existingRow.id : (hasId ? String(input.id) : makeTeamConnectorId());
    const now = new Date().toISOString();

    const rawCfg = input.config && typeof input.config === 'object' ? input.config : {};
    const { publicConfig, secretUpdates, clearSecrets } = CC.splitConnectorConfigSecrets(rawCfg);
    const prevCfg = existingRow ? safeJsonParse(existingRow.config_json, {}) : {};
    const mergedPublicCfg = input.config !== undefined ? { ...prevCfg, ...publicConfig } : prevCfg;
    // Strip any accidental secret key from public config before saving to SQLite
    for (const sk of CC.COMPANY_SECRET_KEYS) {
      delete mergedPublicCfg[sk];
      delete mergedPublicCfg[sk + 'Set'];
    }
    if (mergedPublicCfg.projectMap) mergedPublicCfg.projectMap = CC.normalizeProjectMap(mergedPublicCfg.projectMap);
    if (mergedPublicCfg.channelGroups) mergedPublicCfg.channelGroups = CC.normalizeChannelGroups(mergedPublicCfg.channelGroups);

    const name = S.cleanStr(input.name !== undefined ? input.name : (existingRow && existingRow.name) || `${kind} connector`, 120);
    const account = S.cleanStr(input.account !== undefined ? input.account : (existingRow && existingRow.account) || '', 120);
    const enabled = input.enabled !== undefined ? Boolean(input.enabled) : (existingRow ? Boolean(existingRow.enabled) : true);
    const pollRaw = Number(input.pollIntervalSec !== undefined ? input.pollIntervalSec : (existingRow && existingRow.poll_interval_sec));
    const pollIntervalSec = Number.isFinite(pollRaw) ? Math.max(30, Math.min(86400, Math.floor(pollRaw))) : 120;
    const defaultProject = S.cleanStr(
      input.defaultProject !== undefined ? (input.defaultProject || '') : (existingRow && existingRow.default_project) || '',
      120
    );
    const defaultTrust = (input.defaultTrust === 'trusted' || (input.defaultTrust === undefined && existingRow && existingRow.default_trust === 'trusted'))
      ? 'trusted'
      : 'external';
    const allowedGroups = input.allowedGroups !== undefined
      ? CC.normalizeGroups(input.allowedGroups)
      : (existingRow ? safeJsonParse(existingRow.allowed_groups_json, []) : []);

    vault.updateSecrets(id, secretUpdates, { clearSecrets, updatedBy });

    if (existingRow) {
      d.prepare(`
        UPDATE team_connectors
        SET kind = ?, name = ?, account = ?, enabled = ?, poll_interval_sec = ?,
            default_project = ?, default_trust = ?, allowed_groups_json = ?,
            config_json = ?, updated_at = ?, updated_by = ?
        WHERE id = ?
      `).run(
        kind, name, account, enabled ? 1 : 0, pollIntervalSec,
        defaultProject, defaultTrust, JSON.stringify(allowedGroups),
        JSON.stringify(mergedPublicCfg), now, updatedBy ? String(updatedBy) : existingRow.updated_by, id
      );
    } else {
      d.prepare(`
        INSERT INTO team_connectors (
          id, kind, name, account, enabled, poll_interval_sec,
          default_project, default_trust, allowed_groups_json,
          config_json, cursor_json, created_at, updated_at, created_by, updated_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?, ?, ?, ?)
      `).run(
        id, kind, name, account, enabled ? 1 : 0, pollIntervalSec,
        defaultProject, defaultTrust, JSON.stringify(allowedGroups),
        JSON.stringify(mergedPublicCfg), now, now,
        updatedBy ? String(updatedBy) : null,
        updatedBy ? String(updatedBy) : null
      );
    }
    return getConnector(id);
  }

  function deleteConnector(id) {
    const d = openDb();
    if (!TEAM_CONNECTOR_ID_RE.test(String(id || ''))) throw S.fail('invalid team connector id');
    const res = d.prepare('DELETE FROM team_connectors WHERE id = ?').run(id);
    vault.removeConnector(id);
    return { deleted: Boolean(res && res.changes > 0), id };
  }

  function updateConnectorCursor(id, patch = {}) {
    const d = openDb();
    const row = d.prepare('SELECT cursor_json FROM team_connectors WHERE id = ?').get(id);
    if (!row) return null;
    const cur = safeJsonParse(row.cursor_json, {});
    const next = { ...cur, ...(patch || {}), updatedAt: new Date().toISOString() };
    d.prepare('UPDATE team_connectors SET cursor_json = ? WHERE id = ?').run(JSON.stringify(next), id);
    return next;
  }

  // ---- Team Systems, Runs & Approvals CRUD ---------------------------------

  function rowToTeamSystem(row) {
    if (!row) return null;
    const cfg = safeJsonParse(row.config_json, {});
    return {
      id: row.id,
      scope: 'team',
      slug: row.slug,
      name: row.name,
      summary: row.summary || '',
      enabled: Boolean(row.enabled),
      project: row.project || null,
      cwd: row.cwd || '',
      allowedGroups: safeJsonParse(row.allowed_groups_json, []),
      triggers: Array.isArray(cfg.triggers) ? cfg.triggers : [],
      gate: cfg.gate || { enabled: false, condition: '' },
      execution: cfg.execution || {},
      limits: cfg.limits || {},
      notify: cfg.notify || {},
      approvalRouting: cfg.approvalRouting || {},
      prompt: row.prompt || '',
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      createdBy: row.created_by || null,
      updatedBy: row.updated_by || null,
    };
  }

  function listTeamSystems() {
    const d = openDb();
    const rows = d.prepare('SELECT * FROM team_systems ORDER BY updated_at DESC').all();
    const stmtLast = d.prepare('SELECT * FROM team_system_runs WHERE system_id = ? ORDER BY started_at DESC LIMIT 1');
    const stmtStats = d.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status IN ('queued','running','awaiting_approval') THEN 1 ELSE 0 END) AS active,
        SUM(CASE WHEN notified = 1 THEN 1 ELSE 0 END) AS notifiedCount,
        SUM(CASE WHEN started_at >= ? THEN 1 ELSE 0 END) AS todayCount
      FROM team_system_runs WHERE system_id = ?
    `);
    const dayStart = new Date(Date.now() - 24 * 3600 * 1000).toISOString();

    return rows.map(r => {
      const sys = rowToTeamSystem(r);
      const last = stmtLast.get(sys.id);
      const st = stmtStats.get(dayStart, sys.id) || {};
      return {
        ...sys,
        stats: {
          totalRuns: Number(st.total || 0),
          activeRuns: Number(st.active || 0),
          notifiedCount: Number(st.notifiedCount || 0),
          runsLast24h: Number(st.todayCount || 0),
        },
        lastRun: last ? rowToTeamRun(last) : null,
      };
    });
  }

  function getTeamSystem(slugOrId) {
    const d = openDb();
    const raw = String(slugOrId || '').trim();
    const slug = raw.startsWith('tsys_') ? raw.slice(5) : raw;
    if (!TEAM_SYSTEM_SLUG_RE.test(slug)) return null;
    const row = d.prepare('SELECT * FROM team_systems WHERE slug = ?').get(slug);
    if (!row) return null;
    const sys = rowToTeamSystem(row);
    return {
      ...sys,
      runs: listTeamRuns({ systemId: sys.id, limit: 30 }),
      approvals: listTeamApprovals({ systemId: sys.id, limit: 20 }),
    };
  }

  function saveTeamSystem(normalizedSys, { updatedBy = null } = {}) {
    const d = openDb();
    const existing = d.prepare('SELECT * FROM team_systems WHERE slug = ?').get(normalizedSys.slug);
    const now = new Date().toISOString();
    const cfg = {
      triggers: normalizedSys.triggers || [],
      gate: normalizedSys.gate || { enabled: false, condition: '' },
      execution: normalizedSys.execution || {},
      limits: normalizedSys.limits || {},
      notify: normalizedSys.notify || {},
      approvalRouting: normalizedSys.approvalRouting || {},
    };
    if (existing) {
      d.prepare(`
        UPDATE team_systems
        SET name = ?, summary = ?, enabled = ?, project = ?, cwd = ?,
            allowed_groups_json = ?, config_json = ?, prompt = ?, updated_at = ?, updated_by = ?
        WHERE slug = ?
      `).run(
        normalizedSys.name,
        normalizedSys.summary || '',
        normalizedSys.enabled ? 1 : 0,
        normalizedSys.project || '',
        normalizedSys.cwd || '',
        JSON.stringify(normalizedSys.allowedGroups || []),
        JSON.stringify(cfg),
        normalizedSys.prompt || '',
        now,
        updatedBy ? String(updatedBy) : existing.updated_by,
        normalizedSys.slug
      );
    } else {
      d.prepare(`
        INSERT INTO team_systems (
          id, slug, name, summary, enabled, project, cwd,
          allowed_groups_json, config_json, prompt, created_at, updated_at, created_by, updated_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        normalizedSys.id,
        normalizedSys.slug,
        normalizedSys.name,
        normalizedSys.summary || '',
        normalizedSys.enabled ? 1 : 0,
        normalizedSys.project || '',
        normalizedSys.cwd || '',
        JSON.stringify(normalizedSys.allowedGroups || []),
        JSON.stringify(cfg),
        normalizedSys.prompt || '',
        now,
        now,
        updatedBy ? String(updatedBy) : null,
        updatedBy ? String(updatedBy) : null
      );
    }
    return getTeamSystem(normalizedSys.slug);
  }

  function deleteTeamSystem(slugOrId) {
    const d = openDb();
    const raw = String(slugOrId || '').trim();
    const slug = raw.startsWith('tsys_') ? raw.slice(5) : raw;
    if (!TEAM_SYSTEM_SLUG_RE.test(slug)) throw S.fail('invalid team system slug');
    const id = 'tsys_' + slug;
    const res = d.prepare('DELETE FROM team_systems WHERE slug = ?').run(slug);
    d.prepare('DELETE FROM team_thread_sessions WHERE system_id = ?').run(id);
    d.prepare('DELETE FROM team_trigger_state WHERE system_id = ?').run(id);
    return { deleted: Boolean(res && res.changes > 0), slug, id };
  }

  function rowToTeamRun(row) {
    if (!row) return null;
    return {
      id: row.id,
      systemId: row.system_id,
      systemSlug: row.system_slug,
      triggerKind: row.trigger_kind,
      signalId: row.signal_id || null,
      dedupeKey: row.dedupe_key || null,
      threadKey: row.thread_key || null,
      conversationId: row.conversation_id || null,
      executionTarget: safeJsonParse(row.execution_target_json, null),
      accessMode: row.access_mode || 'ask',
      accessClamped: Boolean(row.access_clamped),
      status: row.status,
      summary: row.summary || '',
      notified: Boolean(row.notified),
      error: row.error || null,
      meta: safeJsonParse(row.meta_json, {}),
      startedAt: row.started_at,
      finishedAt: row.finished_at || null,
    };
  }

  function createTeamRun(run) {
    const d = openDb();
    const id = run.id || makeTeamRunId();
    const startedAt = run.startedAt || new Date().toISOString();
    d.prepare(`
      INSERT INTO team_system_runs (
        id, system_id, system_slug, trigger_kind, signal_id, dedupe_key, thread_key,
        conversation_id, execution_target_json, access_mode, access_clamped,
        status, summary, notified, error, meta_json, started_at, finished_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      run.systemId,
      run.systemSlug,
      run.triggerKind || 'manual',
      run.signalId || null,
      run.dedupeKey || null,
      run.threadKey || null,
      run.conversationId || null,
      JSON.stringify(run.executionTarget || {}),
      run.accessMode || 'ask',
      run.accessClamped ? 1 : 0,
      run.status || 'running',
      run.summary || '',
      run.notified ? 1 : 0,
      run.error || null,
      JSON.stringify(run.meta || {}),
      startedAt,
      run.finishedAt || null
    );
    return rowToTeamRun(d.prepare('SELECT * FROM team_system_runs WHERE id = ?').get(id));
  }

  function updateTeamRun(runId, patch = {}) {
    const d = openDb();
    const cur = d.prepare('SELECT * FROM team_system_runs WHERE id = ?').get(runId);
    if (!cur) return null;
    const meta = { ...safeJsonParse(cur.meta_json, {}), ...(patch.meta && typeof patch.meta === 'object' ? patch.meta : {}) };
    d.prepare(`
      UPDATE team_system_runs
      SET conversation_id = ?, execution_target_json = ?, status = ?, summary = ?,
          notified = ?, error = ?, meta_json = ?, finished_at = ?
      WHERE id = ?
    `).run(
      patch.conversationId !== undefined ? patch.conversationId : cur.conversation_id,
      patch.executionTarget !== undefined ? JSON.stringify(patch.executionTarget || {}) : cur.execution_target_json,
      patch.status !== undefined ? patch.status : cur.status,
      patch.summary !== undefined ? String(patch.summary).slice(0, 1000) : cur.summary,
      patch.notified !== undefined ? (patch.notified ? 1 : 0) : cur.notified,
      patch.error !== undefined ? (patch.error ? String(patch.error).slice(0, 1000) : null) : cur.error,
      JSON.stringify(meta),
      patch.finishedAt !== undefined ? patch.finishedAt : cur.finished_at,
      runId
    );
    return rowToTeamRun(d.prepare('SELECT * FROM team_system_runs WHERE id = ?').get(runId));
  }

  function listTeamRuns({ systemId = null, limit = 50 } = {}) {
    const d = openDb();
    const lim = Math.max(1, Math.min(200, Number(limit) || 50));
    const rows = systemId
      ? d.prepare('SELECT * FROM team_system_runs WHERE system_id = ? ORDER BY started_at DESC LIMIT ?').all(systemId, lim)
      : d.prepare('SELECT * FROM team_system_runs ORDER BY started_at DESC LIMIT ?').all(lim);
    return rows.map(rowToTeamRun);
  }

  function checkTeamLimits(systemId, { cooldownSec = 60, maxRunsPerDay = 30, concurrency = 1, dedupeKey = null, dedupeWindowSec = 3600 } = {}) {
    const d = openDb();
    const active = d.prepare("SELECT COUNT(*) AS n FROM team_system_runs WHERE system_id = ? AND status IN ('queued','running')").get(systemId).n;
    if (active >= concurrency) return { allowed: false, reason: `concurrency limit (${active}/${concurrency})` };

    const dayAgo = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
    const daily = d.prepare("SELECT COUNT(*) AS n FROM team_system_runs WHERE system_id = ? AND started_at >= ? AND status NOT IN ('skipped_gate','skipped_limit')").get(systemId, dayAgo).n;
    if (daily >= maxRunsPerDay) return { allowed: false, reason: `daily cap (${daily}/${maxRunsPerDay})` };

    if (cooldownSec > 0) {
      const last = d.prepare("SELECT started_at FROM team_system_runs WHERE system_id = ? AND status NOT IN ('skipped_gate','skipped_limit') ORDER BY started_at DESC LIMIT 1").get(systemId);
      if (last && last.started_at) {
        const elapsed = (Date.now() - Date.parse(last.started_at)) / 1000;
        if (elapsed < cooldownSec) return { allowed: false, reason: `cooldown (${Math.ceil(cooldownSec - elapsed)}s left)` };
      }
    }

    if (dedupeKey && dedupeWindowSec > 0) {
      const since = new Date(Date.now() - dedupeWindowSec * 1000).toISOString();
      const dup = d.prepare('SELECT id FROM team_system_runs WHERE system_id = ? AND dedupe_key = ? AND started_at >= ? LIMIT 1').get(systemId, dedupeKey, since);
      if (dup) return { allowed: false, reason: `duplicate event (${dup.id})` };
    }
    return { allowed: true, reason: null };
  }

  function getTeamThreadSession(systemId, threadKey) {
    const d = openDb();
    const row = d.prepare('SELECT conversation_id FROM team_thread_sessions WHERE system_id = ? AND thread_key = ?')
      .get(systemId, String(threadKey || ''));
    return row ? row.conversation_id : null;
  }

  function setTeamThreadSession(systemId, threadKey, conversationId) {
    const d = openDb();
    d.prepare(`
      INSERT INTO team_thread_sessions (system_id, thread_key, conversation_id, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(system_id, thread_key) DO UPDATE SET conversation_id = excluded.conversation_id, updated_at = excluded.updated_at
    `).run(systemId, String(threadKey || ''), String(conversationId || ''), new Date().toISOString());
    return { ok: true };
  }

  function getTeamTriggerState(systemId, triggerIdx) {
    const d = openDb();
    return d.prepare('SELECT * FROM team_trigger_state WHERE system_id = ? AND trigger_idx = ?').get(systemId, Number(triggerIdx) || 0)
      || { system_id: systemId, trigger_idx: Number(triggerIdx) || 0, last_key: '', last_hash: '', last_run_at: '' };
  }

  function setTeamTriggerState(systemId, triggerIdx, patch = {}) {
    const d = openDb();
    const cur = getTeamTriggerState(systemId, triggerIdx);
    d.prepare(`
      INSERT INTO team_trigger_state (system_id, trigger_idx, last_key, last_hash, last_run_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(system_id, trigger_idx) DO UPDATE SET
        last_key = excluded.last_key,
        last_hash = excluded.last_hash,
        last_run_at = excluded.last_run_at
    `).run(
      systemId,
      Number(triggerIdx) || 0,
      patch.last_key !== undefined ? String(patch.last_key) : cur.last_key,
      patch.last_hash !== undefined ? String(patch.last_hash) : cur.last_hash,
      patch.last_run_at !== undefined ? String(patch.last_run_at) : (cur.last_run_at || new Date().toISOString())
    );
    return { ok: true };
  }

  // ---- Team Approvals ------------------------------------------------------

  function rowToApproval(row) {
    if (!row) return null;
    return {
      id: row.id,
      runId: row.run_id || null,
      systemId: row.system_id,
      systemSlug: row.system_slug,
      project: row.project || null,
      signalId: row.signal_id || null,
      title: row.title,
      summary: row.summary || '',
      actionDescription: row.action_description || '',
      approverGroups: safeJsonParse(row.approver_groups_json, []),
      approverUserIds: safeJsonParse(row.approver_user_ids_json, []),
      slackChannel: row.slack_channel || '',
      slackTs: row.slack_ts || '',
      status: row.status,
      decidedBy: row.decided_by || null,
      decidedAt: row.decided_at || null,
      decisionNote: row.decision_note || '',
      createdAt: row.created_at,
    };
  }

  function createTeamApproval(input = {}) {
    const d = openDb();
    const id = input.id && TEAM_APPROVAL_ID_RE.test(input.id) ? input.id : makeTeamApprovalId();
    const createdAt = input.createdAt || new Date().toISOString();
    d.prepare(`
      INSERT INTO team_approvals (
        id, run_id, system_id, system_slug, project, signal_id,
        title, summary, action_description, approver_groups_json, approver_user_ids_json,
        slack_channel, slack_ts, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
    `).run(
      id,
      input.runId || null,
      String(input.systemId || ''),
      String(input.systemSlug || ''),
      String(input.project || ''),
      input.signalId || null,
      S.cleanStr(input.title || 'Approval requested', 200),
      S.cleanStr(input.summary || '', 1000),
      S.cleanStr(input.actionDescription || '', 1000),
      JSON.stringify(CC.normalizeGroups(input.approverGroups || [])),
      JSON.stringify(Array.isArray(input.approverUserIds) ? input.approverUserIds.map(String).filter(Boolean) : []),
      String(input.slackChannel || ''),
      String(input.slackTs || ''),
      createdAt
    );
    return rowToApproval(d.prepare('SELECT * FROM team_approvals WHERE id = ?').get(id));
  }

  function getTeamApproval(id) {
    const d = openDb();
    if (!TEAM_APPROVAL_ID_RE.test(String(id || ''))) return null;
    return rowToApproval(d.prepare('SELECT * FROM team_approvals WHERE id = ?').get(id));
  }

  function listTeamApprovals({ status = null, systemId = null, project = null, limit = 50 } = {}) {
    const d = openDb();
    const where = [];
    const params = [];
    if (status) { where.push('status = ?'); params.push(String(status)); }
    if (systemId) { where.push('system_id = ?'); params.push(String(systemId)); }
    if (project) { where.push('project = ?'); params.push(String(project)); }
    const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const rows = d.prepare(`SELECT * FROM team_approvals ${whereSql} ORDER BY created_at DESC LIMIT ?`)
      .all(...params, Math.max(1, Math.min(200, Number(limit) || 50)));
    return rows.map(rowToApproval);
  }

  function setTeamApprovalSlackTs(id, slackTs) {
    const d = openDb();
    if (!TEAM_APPROVAL_ID_RE.test(String(id || ''))) return null;
    d.prepare('UPDATE team_approvals SET slack_ts = ? WHERE id = ?').run(String(slackTs || ''), id);
    return getTeamApproval(id);
  }

  function decideTeamApproval(id, { status, decidedBy = null, decisionNote = '', slackTs = undefined } = {}) {
    const d = openDb();
    const cur = getTeamApproval(id);
    if (!cur) throw S.fail('team approval not found', 404);
    if (!['approved', 'denied', 'expired'].includes(status)) {
      throw S.fail('decision must be approved or denied');
    }
    if (cur.status !== 'pending') {
      throw S.fail(`approval already ${cur.status}`, 409);
    }
    const now = new Date().toISOString();
    d.prepare(`
      UPDATE team_approvals
      SET status = ?, decided_by = ?, decided_at = ?, decision_note = ?, slack_ts = ?
      WHERE id = ?
    `).run(
      status,
      decidedBy ? String(decidedBy) : null,
      now,
      S.cleanStr(decisionNote || '', 500),
      slackTs !== undefined ? String(slackTs) : cur.slackTs,
      id
    );
    return getTeamApproval(id);
  }

  return {
    baseDir,
    dbPath,
    vault,
    close,
    canSeeTeamSignal,
    checkPersonalLeakage,
    ingestTeamSignals,
    listTeamSignals,
    listAll,
    getTeamSignal,
    updateTeamSignal,
    applyCompactMerge,
    removeTeamSignal,
    teamSignalStats,
    getTeamSignalsForProject,
    compactDuplicates,
    listConnectors,
    getConnector,
    getConnectorWithSecrets,
    findConnectorsByKindWithSecrets,
    saveConnector,
    deleteConnector,
    updateConnectorCursor,
    listTeamSystems,
    getTeamSystem,
    saveTeamSystem,
    deleteTeamSystem,
    createTeamRun,
    updateTeamRun,
    listTeamRuns,
    checkTeamLimits,
    getTeamThreadSession,
    setTeamThreadSession,
    getTeamTriggerState,
    setTeamTriggerState,
    createTeamApproval,
    getTeamApproval,
    listTeamApprovals,
    setTeamApprovalSlackTs,
    decideTeamApproval,
  };
}

module.exports = {
  PERSONAL_ONLY_SOURCES,
  TEAM_SIGNAL_SOURCES,
  TEAM_CONNECTOR_ID_RE,
  TEAM_SYSTEM_SLUG_RE,
  TEAM_APPROVAL_ID_RE,
  makeTeamConnectorId,
  makeTeamApprovalId,
  makeTeamRunId,
  checkPersonalLeakage,
  canSeeTeamSignal,
  createConnectorSecretsVault,
  createTeamSignalsStore,
};
