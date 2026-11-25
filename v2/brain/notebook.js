'use strict';
// Master Notebook — Chattering v2's single source of truth (node:sqlite WAL + FTS5).
//
// Every conversation is a Chattering conversation stored as a branching tree
// of nodes, with ONE strictly monotonic timeline event sequence (`seq`) that
// drives every connected browser, phone, and tablet.
//
// Native AI sessions (Pi JSONL, Antigravity SQLite, Claude Code JSONL, Codex
// threads, Muse sessions) are tracked in `native_bindings` as acceleration
// bookmarks — never as the owner of the conversation.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

function makeId(prefix = '') {
  return (prefix ? prefix + '_' : '') + crypto.randomBytes(8).toString('hex');
}

function nowIso() {
  return new Date().toISOString();
}

function safeParse(str, fallback) {
  if (str == null || str === '') return fallback;
  try { return JSON.parse(str); } catch { return fallback; }
}

class MasterNotebook {
  constructor(dbPath) {
    this.dbPath = dbPath;
    if (dbPath !== ':memory:') {
      // hub-own: v2 master notebook SQLite database directory
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this._migrate();
    this._listeners = new Set();
  }

  close() {
    this.db.close();
  }

  onEvent(fn) {
    this._listeners.add(fn);
    return () => this._listeners.delete(fn);
  }

  _emit(evt) {
    for (const fn of this._listeners) {
      try { fn(evt); } catch {}
    }
  }

  _migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT 'New conversation',
        cwd TEXT NOT NULL DEFAULT '',
        project_id TEXT NOT NULL DEFAULT '',
        head_node_id TEXT,
        source_origin TEXT NOT NULL DEFAULT 'v2',
        source_key TEXT,
        pinned INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0,
        meta_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_conv_updated ON conversations(archived, pinned DESC, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_conv_project ON conversations(project_id, updated_at DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_conv_source_key ON conversations(source_key) WHERE source_key IS NOT NULL;

      CREATE TABLE IF NOT EXISTS nodes (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        parent_id TEXT,
        kind TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'completed',
        author TEXT NOT NULL DEFAULT 'user',
        agent_id TEXT,
        account_id TEXT,
        model_id TEXT,
        model_label TEXT,
        effort TEXT,
        access_mode TEXT,
        text TEXT NOT NULL DEFAULT '',
        parts_json TEXT NOT NULL DEFAULT '[]',
        blocks_json TEXT NOT NULL DEFAULT '[]',
        usage_json TEXT,
        handoff_receipt_json TEXT,
        native_bookmark_json TEXT,
        error_text TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        finished_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_nodes_conv ON nodes(conversation_id, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_nodes_parent ON nodes(conversation_id, parent_id);

      CREATE TABLE IF NOT EXISTS timeline_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id TEXT NOT NULL,
        type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_events_conv_seq ON timeline_events(conversation_id, seq ASC);

      CREATE TABLE IF NOT EXISTS native_bindings (
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL,
        account_id TEXT NOT NULL DEFAULT 'default',
        synced_node_id TEXT NOT NULL,
        native_session_id TEXT NOT NULL,
        native_session_path TEXT,
        meta_json TEXT NOT NULL DEFAULT '{}',
        updated_at TEXT NOT NULL,
        PRIMARY KEY (conversation_id, agent_id, account_id, synced_node_id)
      );

      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
        run_id TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        native_request_id TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'permission',
        subject TEXT NOT NULL,
        detail_json TEXT NOT NULL DEFAULT '{}',
        choices_json TEXT NOT NULL DEFAULT '[]',
        state TEXT NOT NULL DEFAULT 'pending',
        resolution_json TEXT,
        created_at TEXT NOT NULL,
        resolved_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_approvals_conv_state ON approvals(conversation_id, state);

      CREATE TABLE IF NOT EXISTS queue (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        target_parent_id TEXT,
        idempotency_key TEXT,
        envelope_json TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'queued',
        position INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_queue_conv_state ON queue(conversation_id, state, position ASC);

      CREATE TABLE IF NOT EXISTS idempotency (
        key TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        envelope_hash TEXT NOT NULL,
        response_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS imported_index (
        source_key TEXT PRIMARY KEY,
        harness TEXT NOT NULL,
        source_path TEXT NOT NULL,
        title TEXT NOT NULL,
        cwd TEXT NOT NULL DEFAULT '',
        project_id TEXT NOT NULL DEFAULT '',
        mtime_ms INTEGER NOT NULL DEFAULT 0,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        message_count INTEGER NOT NULL DEFAULT 0,
        preview TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_imported_updated ON imported_index(updated_at DESC);

      CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
        conversation_id UNINDEXED,
        node_id UNINDEXED,
        title,
        body,
        tokenize = 'unicode61'
      );
    `);

    // Additive multi-user + prompt-mode columns (idempotent on existing DBs).
    const convCols = new Set(this.db.prepare('PRAGMA table_info(conversations)').all().map(r => r.name));
    if (!convCols.has('owner_id')) this.db.exec("ALTER TABLE conversations ADD COLUMN owner_id TEXT NOT NULL DEFAULT ''");
    if (!convCols.has('owner_account')) this.db.exec("ALTER TABLE conversations ADD COLUMN owner_account TEXT NOT NULL DEFAULT ''");
    if (!convCols.has('mode_key')) this.db.exec("ALTER TABLE conversations ADD COLUMN mode_key TEXT NOT NULL DEFAULT ''");
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_conv_owner ON conversations(owner_id, archived, pinned DESC, updated_at DESC)');

    const impCols = new Set(this.db.prepare('PRAGMA table_info(imported_index)').all().map(r => r.name));
    if (!impCols.has('owner_id')) this.db.exec("ALTER TABLE imported_index ADD COLUMN owner_id TEXT NOT NULL DEFAULT ''");
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_imported_owner ON imported_index(owner_id, mtime_ms DESC)');

    const bindCols = new Set(this.db.prepare('PRAGMA table_info(native_bindings)').all().map(r => r.name));
    if (!bindCols.has('os_account')) this.db.exec("ALTER TABLE native_bindings ADD COLUMN os_account TEXT NOT NULL DEFAULT ''");
  }

  repairEmptyOwnerAccounts(resolveAccountForOwnerId) {
    if (typeof resolveAccountForOwnerId !== 'function') return 0;
    const rows = this.db.prepare("SELECT id, owner_id FROM conversations WHERE owner_account = '' AND owner_id != ''").all();
    let fixed = 0;
    for (const r of rows) {
      const acct = String(resolveAccountForOwnerId(r.owner_id) || '');
      if (acct) {
        this.db.prepare('UPDATE conversations SET owner_account = ? WHERE id = ?').run(acct, r.id);
        this.db.prepare("UPDATE native_bindings SET os_account = ? WHERE conversation_id = ? AND os_account = ''").run(acct, r.id);
        fixed++;
      }
    }
    return fixed;
  }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const res = fn();
      this.db.exec('COMMIT');
      return res;
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw e;
    }
  }

  // ---- Timeline Events (strictly monotonic seq) ----
  appendEvent(conversationId, type, payload) {
    const ts = nowIso();
    const stmt = this.db.prepare(
      'INSERT INTO timeline_events (conversation_id, type, payload_json, created_at) VALUES (?, ?, ?, ?)'
    );
    const info = stmt.run(conversationId, type, JSON.stringify(payload || {}), ts);
    const evt = {
      seq: Number(info.lastInsertRowid),
      conversationId,
      type,
      payload: payload || {},
      createdAt: ts,
    };
    this._emit(evt);
    return evt;
  }

  latestSeq(conversationId = null) {
    if (conversationId) {
      const row = this.db.prepare('SELECT MAX(seq) AS s FROM timeline_events WHERE conversation_id = ?').get(conversationId);
      return Number(row && row.s ? row.s : 0);
    }
    const row = this.db.prepare('SELECT MAX(seq) AS s FROM timeline_events').get();
    return Number(row && row.s ? row.s : 0);
  }

  eventsSince(afterSeq = 0, { conversationId = null, limit = 500 } = {}) {
    const rows = conversationId
      ? this.db.prepare(
          'SELECT seq, conversation_id, type, payload_json, created_at FROM timeline_events WHERE conversation_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?'
        ).all(conversationId, Number(afterSeq) || 0, limit)
      : this.db.prepare(
          'SELECT seq, conversation_id, type, payload_json, created_at FROM timeline_events WHERE seq > ? ORDER BY seq ASC LIMIT ?'
        ).all(Number(afterSeq) || 0, limit);
    return rows.map(r => ({
      seq: Number(r.seq),
      conversationId: r.conversation_id,
      type: r.type,
      payload: safeParse(r.payload_json, {}),
      createdAt: r.created_at,
    }));
  }

  // ---- Conversations ----
  _hydrateConversation(row) {
    if (!row) return null;
    return {
      id: row.id,
      title: row.title,
      cwd: row.cwd,
      projectId: row.project_id,
      headNodeId: row.head_node_id || null,
      sourceOrigin: row.source_origin,
      sourceKey: row.source_key || null,
      ownerId: row.owner_id || '',
      ownerAccount: row.owner_account || '',
      modeKey: row.mode_key || '',
      pinned: !!row.pinned,
      archived: !!row.archived,
      meta: safeParse(row.meta_json, {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  createConversation({
    id = null,
    title = 'New conversation',
    cwd = '',
    projectId = '',
    sourceOrigin = 'v2',
    sourceKey = null,
    ownerId = '',
    ownerAccount = '',
    modeKey = '',
    meta = {},
  } = {}) {
    const convId = id || makeId('conv');
    const ts = nowIso();
    this.db.prepare(`
      INSERT INTO conversations (id, title, cwd, project_id, head_node_id, source_origin, source_key, owner_id, owner_account, mode_key, meta_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(convId, title, cwd, projectId, sourceOrigin, sourceKey, String(ownerId || ''), String(ownerAccount || ''), String(modeKey || ''), JSON.stringify(meta || {}), ts, ts);
    this.db.prepare('INSERT INTO search_fts (conversation_id, node_id, title, body) VALUES (?, ?, ?, ?)').run(convId, '', title, '');
    const conv = this.getConversation(convId);
    this.appendEvent(convId, 'conversation_created', { conversation: conv });
    return conv;
  }

  getConversation(id) {
    const row = this.db.prepare('SELECT * FROM conversations WHERE id = ?').get(id);
    return this._hydrateConversation(row);
  }

  getConversationBySourceKey(sourceKey, ownerId = null) {
    const row = ownerId != null
      ? this.db.prepare("SELECT * FROM conversations WHERE source_key = ? AND (owner_id = ? OR owner_id = '')").get(sourceKey, String(ownerId))
      : this.db.prepare('SELECT * FROM conversations WHERE source_key = ?').get(sourceKey);
    return this._hydrateConversation(row);
  }

  updateConversation(id, patch = {}) {
    const existing = this.getConversation(id);
    if (!existing) return null;
    const ts = nowIso();
    const title = patch.title !== undefined ? String(patch.title) : existing.title;
    const cwd = patch.cwd !== undefined ? String(patch.cwd) : existing.cwd;
    const projectId = patch.projectId !== undefined ? String(patch.projectId) : existing.projectId;
    const headNodeId = patch.headNodeId !== undefined ? patch.headNodeId : existing.headNodeId;
    const modeKey = patch.modeKey !== undefined ? String(patch.modeKey || '') : existing.modeKey;
    const pinned = patch.pinned !== undefined ? (patch.pinned ? 1 : 0) : (existing.pinned ? 1 : 0);
    const archived = patch.archived !== undefined ? (patch.archived ? 1 : 0) : (existing.archived ? 1 : 0);
    const meta = patch.meta !== undefined ? { ...existing.meta, ...patch.meta } : existing.meta;
    this.db.prepare(`
      UPDATE conversations SET title = ?, cwd = ?, project_id = ?, head_node_id = ?, mode_key = ?, pinned = ?, archived = ?, meta_json = ?, updated_at = ?
      WHERE id = ?
    `).run(title, cwd, projectId, headNodeId, modeKey, pinned, archived, JSON.stringify(meta), ts, id);
    if (patch.title !== undefined) {
      this.db.prepare("DELETE FROM search_fts WHERE conversation_id = ? AND node_id = ''").run(id);
      this.db.prepare('INSERT INTO search_fts (conversation_id, node_id, title, body) VALUES (?, ?, ?, ?)').run(id, '', title, '');
    }
    const updated = this.getConversation(id);
    this.appendEvent(id, 'conversation_updated', { conversation: updated });
    return updated;
  }

  deleteConversation(id) {
    this.db.prepare('DELETE FROM search_fts WHERE conversation_id = ?').run(id);
    this.db.prepare('DELETE FROM conversations WHERE id = ?').run(id);
    this.appendEvent(id, 'conversation_deleted', { id });
  }

  listConversations({ projectId = null, ownerId = null, includeLegacyUnowned = false, includeArchived = false, limit = 200 } = {}) {
    const where = [];
    const params = [];
    if (!includeArchived) where.push('c.archived = 0');
    if (projectId) { where.push('c.project_id = ?'); params.push(projectId); }
    if (ownerId != null) {
      if (includeLegacyUnowned) {
        where.push("(c.owner_id = ? OR c.owner_id = '')");
      } else {
        where.push('c.owner_id = ?');
      }
      params.push(String(ownerId));
    }
    const sql = `
      SELECT c.*,
        (SELECT COUNT(*) FROM nodes n WHERE n.conversation_id = c.id) AS node_count,
        (SELECT COUNT(*) FROM nodes n WHERE n.conversation_id = c.id AND n.status IN ('running', 'waiting_approval')) AS active_runs,
        (SELECT COUNT(*) FROM approvals a WHERE a.conversation_id = c.id AND a.state = 'pending') AS pending_approvals,
        (SELECT n.text FROM nodes n WHERE n.conversation_id = c.id AND n.text != '' ORDER BY n.created_at DESC LIMIT 1) AS last_preview
      FROM conversations c
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY c.pinned DESC, c.updated_at DESC
      LIMIT ?
    `;
    params.push(limit);
    return this.db.prepare(sql).all(...params).map(row => ({
      ...this._hydrateConversation(row),
      nodeCount: Number(row.node_count || 0),
      activeRuns: Number(row.active_runs || 0),
      pendingApprovals: Number(row.pending_approvals || 0),
      preview: String(row.last_preview || '').slice(0, 140),
    }));
  }

  // ---- Nodes (the branching tree) ----
  _hydrateNode(row) {
    if (!row) return null;
    return {
      id: row.id,
      conversationId: row.conversation_id,
      parentId: row.parent_id || null,
      kind: row.kind,
      status: row.status,
      author: row.author,
      agentId: row.agent_id || null,
      accountId: row.account_id || null,
      modelId: row.model_id || null,
      modelLabel: row.model_label || null,
      effort: row.effort || null,
      accessMode: row.access_mode || null,
      text: row.text || '',
      parts: safeParse(row.parts_json, []),
      blocks: safeParse(row.blocks_json, []),
      usage: safeParse(row.usage_json, null),
      handoffReceipt: safeParse(row.handoff_receipt_json, null),
      nativeBookmark: safeParse(row.native_bookmark_json, null),
      errorText: row.error_text || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      finishedAt: row.finished_at || null,
      // snake_case aliases for handoff projector convenience
      agent_id: row.agent_id || null,
      model_label: row.model_label || null,
      error_text: row.error_text || null,
    };
  }

  createNode({
    id = null,
    conversationId,
    parentId = null,
    kind,
    status = 'completed',
    author = 'user',
    agentId = null,
    accountId = null,
    modelId = null,
    modelLabel = null,
    effort = null,
    accessMode = null,
    text = '',
    parts = [],
    blocks = [],
    usage = null,
    handoffReceipt = null,
    nativeBookmark = null,
    errorText = null,
    setHead = false,
    silent = false,
  }) {
    const nodeId = id || makeId('n');
    const ts = nowIso();
    const finishedAt = ['completed', 'incomplete', 'cancelled', 'failed'].includes(status) ? ts : null;
    this.db.prepare(`
      INSERT INTO nodes (
        id, conversation_id, parent_id, kind, status, author,
        agent_id, account_id, model_id, model_label, effort, access_mode,
        text, parts_json, blocks_json, usage_json, handoff_receipt_json, native_bookmark_json, error_text,
        created_at, updated_at, finished_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      nodeId, conversationId, parentId, kind, status, author,
      agentId, accountId, modelId, modelLabel, effort, accessMode,
      String(text || ''), JSON.stringify(parts || []), JSON.stringify(blocks || []),
      usage ? JSON.stringify(usage) : null,
      handoffReceipt ? JSON.stringify(handoffReceipt) : null,
      nativeBookmark ? JSON.stringify(nativeBookmark) : null,
      errorText, ts, ts, finishedAt
    );

    if (setHead) {
      this.db.prepare('UPDATE conversations SET head_node_id = ?, updated_at = ? WHERE id = ?').run(nodeId, ts, conversationId);
    } else {
      this.db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(ts, conversationId);
    }

    if (String(text || '').trim()) {
      this.db.prepare('INSERT INTO search_fts (conversation_id, node_id, title, body) VALUES (?, ?, ?, ?)').run(conversationId, nodeId, '', String(text).slice(0, 20000));
    }

    const node = this.getNode(nodeId);
    if (!silent) this.appendEvent(conversationId, 'node_created', { node, headNodeId: setHead ? nodeId : undefined });
    return node;
  }

  getNode(id) {
    const row = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(id);
    return this._hydrateNode(row);
  }

  updateNode(id, patch = {}, { emitEvent = true, eventType = 'node_updated', eventDelta = null } = {}) {
    const cur = this.getNode(id);
    if (!cur) return null;
    const ts = nowIso();
    const status = patch.status !== undefined ? patch.status : cur.status;
    const text = patch.text !== undefined ? String(patch.text) : cur.text;
    const blocks = patch.blocks !== undefined ? patch.blocks : cur.blocks;
    const usage = patch.usage !== undefined ? patch.usage : cur.usage;
    const handoffReceipt = patch.handoffReceipt !== undefined ? patch.handoffReceipt : cur.handoffReceipt;
    const nativeBookmark = patch.nativeBookmark !== undefined ? patch.nativeBookmark : cur.nativeBookmark;
    const errorText = patch.errorText !== undefined ? patch.errorText : cur.errorText;
    const modelId = patch.modelId !== undefined ? patch.modelId : cur.modelId;
    const modelLabel = patch.modelLabel !== undefined ? patch.modelLabel : cur.modelLabel;
    const finishedAt = ['completed', 'incomplete', 'cancelled', 'failed'].includes(status)
      ? (cur.finishedAt || ts)
      : cur.finishedAt;

    this.db.prepare(`
      UPDATE nodes SET
        status = ?, text = ?, blocks_json = ?, usage_json = ?,
        handoff_receipt_json = ?, native_bookmark_json = ?, error_text = ?,
        model_id = ?, model_label = ?, updated_at = ?, finished_at = ?
      WHERE id = ?
    `).run(
      status, text, JSON.stringify(blocks || []),
      usage ? JSON.stringify(usage) : null,
      handoffReceipt ? JSON.stringify(handoffReceipt) : null,
      nativeBookmark ? JSON.stringify(nativeBookmark) : null,
      errorText, modelId, modelLabel, ts, finishedAt, id
    );
    this.db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(ts, cur.conversationId);

    if (patch.text !== undefined && ['completed', 'incomplete', 'cancelled', 'failed'].includes(status)) {
      this.db.prepare('DELETE FROM search_fts WHERE conversation_id = ? AND node_id = ?').run(cur.conversationId, id);
      if (text.trim()) {
        this.db.prepare('INSERT INTO search_fts (conversation_id, node_id, title, body) VALUES (?, ?, ?, ?)').run(cur.conversationId, id, '', text.slice(0, 20000));
      }
    }

    const updated = this.getNode(id);
    if (emitEvent) {
      if (eventDelta) {
        this.appendEvent(cur.conversationId, eventType, { nodeId: id, ...eventDelta });
      } else {
        this.appendEvent(cur.conversationId, eventType, { node: updated });
      }
    }
    return updated;
  }

  getConversationNodes(conversationId) {
    const rows = this.db.prepare('SELECT * FROM nodes WHERE conversation_id = ? ORDER BY created_at ASC, rowid ASC').all(conversationId);
    return rows.map(r => this._hydrateNode(r));
  }

  // Return the linear path from root to targetNodeId (inclusive).
  getPathToNode(conversationId, targetNodeId) {
    if (!targetNodeId) return [];
    const all = this.getConversationNodes(conversationId);
    const byId = new Map(all.map(n => [n.id, n]));
    const chain = [];
    const seen = new Set();
    let cur = byId.get(targetNodeId);
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      chain.push(cur);
      cur = cur.parentId ? byId.get(cur.parentId) : null;
    }
    chain.reverse();
    return chain;
  }

  // ---- Native Session Bindings ----
  setNativeBinding({ conversationId, agentId, accountId = 'default', osAccount = '', syncedNodeId, nativeSessionId, nativeSessionPath = null, meta = {} }) {
    const ts = nowIso();
    this.db.prepare(`
      INSERT INTO native_bindings (conversation_id, agent_id, account_id, os_account, synced_node_id, native_session_id, native_session_path, meta_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(conversation_id, agent_id, account_id, synced_node_id) DO UPDATE SET
        os_account = excluded.os_account,
        native_session_id = excluded.native_session_id,
        native_session_path = excluded.native_session_path,
        meta_json = excluded.meta_json,
        updated_at = excluded.updated_at
    `).run(conversationId, agentId, accountId || 'default', String(osAccount || ''), syncedNodeId, nativeSessionId, nativeSessionPath, JSON.stringify(meta || {}), ts);
  }

  getNativeBinding(conversationId, agentId, accountId = 'default', syncedNodeId, { osAccount = null, onlyIfTip = false } = {}) {
    if (!syncedNodeId) return null;
    const acct = accountId || 'default';
    const row = this.db.prepare(`
      SELECT * FROM native_bindings
      WHERE conversation_id = ? AND agent_id = ? AND account_id = ? AND synced_node_id = ?
    `).get(conversationId, agentId, acct, syncedNodeId);
    if (!row) {
      // Fallback for an interrupted/cancelled node that recorded a nativeBookmark
      // before `setNativeBinding` completed (e.g. pre-existing incomplete turns).
      const n = this.getNode(syncedNodeId);
      if (!n || n.conversationId !== conversationId || n.agentId !== agentId || (n.accountId || 'default') !== acct) return null;
      const bm = n.nativeBookmark || null;
      const bmSessionId = bm && (bm.sessionId || (bm.entryId && bm.sessionPath ? path.basename(bm.sessionPath, '.jsonl') : null));
      if (!bm || !bmSessionId) return null;
      const conv = this.getConversation(conversationId);
      if (osAccount !== null && String((conv && conv.ownerAccount) || '') !== String(osAccount || '')) return null;
      if (onlyIfTip) {
        if (bm.entryId && !bm.sessionId) return null;
        const latest = this.db.prepare(`
          SELECT synced_node_id, updated_at FROM native_bindings
          WHERE conversation_id = ? AND agent_id = ? AND account_id = ? AND native_session_id = ?
          ORDER BY updated_at DESC, rowid DESC
          LIMIT 1
        `).get(conversationId, agentId, acct, bmSessionId);
        if (latest && latest.synced_node_id !== syncedNodeId && String(latest.updated_at || '') > String(n.updatedAt || '')) {
          return null;
        }
      }
      return {
        conversationId,
        agentId,
        accountId: acct,
        osAccount: String((conv && conv.ownerAccount) || osAccount || ''),
        syncedNodeId,
        nativeSessionId: bmSessionId,
        nativeSessionPath: bm.sessionPath || null,
        meta: {
          ...(bm.turnId ? { nativeTurnId: bm.turnId } : {}),
          ...(Number.isInteger(bm.lineCount) ? { nativeLineCount: bm.lineCount } : {}),
          ...(bm.entryId ? { nativeEntryId: bm.entryId } : {}),
        },
        updatedAt: n.updatedAt,
      };
    }
    if (osAccount !== null && String(row.os_account || '') !== String(osAccount || '')) {
      // Never drive another OS account's native session file (design/108).
      return null;
    }
    if (onlyIfTip) {
      const latest = this.db.prepare(`
        SELECT synced_node_id FROM native_bindings
        WHERE conversation_id = ? AND agent_id = ? AND account_id = ? AND native_session_id = ?
        ORDER BY updated_at DESC, rowid DESC
        LIMIT 1
      `).get(conversationId, agentId, acct, row.native_session_id);
      if (latest && latest.synced_node_id !== syncedNodeId) {
        // Native session already advanced on another branch/turn; branching from
        // an earlier node must start a fresh session via handoffTurns rather than
        // mutating or leaking the later turn's context.
        return null;
      }
    }
    return {
      conversationId: row.conversation_id,
      agentId: row.agent_id,
      accountId: row.account_id,
      osAccount: row.os_account || '',
      syncedNodeId: row.synced_node_id,
      nativeSessionId: row.native_session_id,
      nativeSessionPath: row.native_session_path || null,
      meta: safeParse(row.meta_json, {}),
      updatedAt: row.updated_at,
    };
  }

  getLatestNativeBinding(conversationId, { agentId = null, osAccount = null } = {}) {
    const rows = this.db.prepare(`
      SELECT * FROM native_bindings
      WHERE conversation_id = ?
      ORDER BY updated_at DESC, rowid DESC
    `).all(conversationId);
    for (const row of rows) {
      if (agentId && row.agent_id !== agentId) continue;
      if (osAccount !== null && String(row.os_account || '') !== String(osAccount || '')) continue;
      return {
        conversationId: row.conversation_id,
        agentId: row.agent_id,
        accountId: row.account_id,
        osAccount: row.os_account || '',
        syncedNodeId: row.synced_node_id,
        nativeSessionId: row.native_session_id,
        nativeSessionPath: row.native_session_path || null,
        meta: safeParse(row.meta_json, {}),
        updatedAt: row.updated_at,
      };
    }
    return null;
  }

  listNativePathsForConversation(conversationId) {
    const rows = this.db.prepare(`
      SELECT native_session_path, meta_json FROM native_bindings
      WHERE conversation_id = ?
    `).all(conversationId);
    const out = new Set();
    for (const r of rows) {
      if (r.native_session_path) out.add(r.native_session_path);
      const m = safeParse(r.meta_json, {});
      if (Array.isArray(m && m.altPaths)) {
        for (const p of m.altPaths) if (p) out.add(p);
      }
    }
    const conv = this.getConversation(conversationId);
    if (conv && conv.sourceKey) {
      const idx = conv.sourceKey.indexOf(':');
      if (idx > 0) {
        const p = conv.sourceKey.slice(idx + 1);
        if (p) out.add(p);
      }
    }
    if (conv && conv.meta && conv.meta.sourcePath) out.add(conv.meta.sourcePath);
    if (conv && conv.meta && Array.isArray(conv.meta.ownedNativePaths)) {
      for (const p of conv.meta.ownedNativePaths) if (p) out.add(p);
    }
    return [...out];
  }

  recordOwnedNativePaths(conversationId, paths) {
    const clean = (Array.isArray(paths) ? paths : [paths]).filter(p => typeof p === 'string' && p);
    if (!conversationId || !clean.length) return false;
    const conv = this.getConversation(conversationId);
    if (!conv) return false;
    const meta = (conv.meta && typeof conv.meta === 'object') ? { ...conv.meta } : {};
    const cur = Array.isArray(meta.ownedNativePaths) ? [...meta.ownedNativePaths] : [];
    let changed = false;
    for (const p of clean) {
      if (!cur.includes(p)) {
        cur.push(p);
        changed = true;
      }
    }
    if (!changed) return false;
    meta.ownedNativePaths = cur;
    this.db.prepare('UPDATE conversations SET meta_json = ? WHERE id = ?')
      .run(JSON.stringify(meta), conversationId);
    return true;
  }

  getOwnedNativePathMap() {
    const byPath = new Map(); // absPath -> conversationId
    const byV1Key = new Map(); // v1Key -> conversationId
    // Include archived conversations too so archiving a v2 chat never resurrects its raw native file.
    const convRows = this.db.prepare('SELECT id, source_key, meta_json FROM conversations').all();
    for (const c of convRows) {
      if (c.source_key) {
        const idx = c.source_key.indexOf(':');
        if (idx > 0) {
          const p = c.source_key.slice(idx + 1);
          if (p) byPath.set(p, c.id);
        }
      }
      const meta = safeParse(c.meta_json, {});
      if (meta && meta.sourcePath) byPath.set(meta.sourcePath, c.id);
      if (meta && meta.v1Key) byV1Key.set(meta.v1Key, c.id);
      if (meta && Array.isArray(meta.ownedNativePaths)) {
        for (const p of meta.ownedNativePaths) if (p) byPath.set(p, c.id);
      }
    }
    const bindRows = this.db.prepare(`
      SELECT conversation_id, native_session_path, meta_json FROM native_bindings
    `).all();
    for (const b of bindRows) {
      if (b.native_session_path) byPath.set(b.native_session_path, b.conversation_id);
      const m = safeParse(b.meta_json, {});
      if (Array.isArray(m && m.altPaths)) {
        for (const p of m.altPaths) if (p) byPath.set(p, b.conversation_id);
      }
    }
    return { byPath, byV1Key };
  }

  // ---- Approvals ----
  _hydrateApproval(row) {
    if (!row) return null;
    return {
      id: row.id,
      conversationId: row.conversation_id,
      nodeId: row.node_id,
      runId: row.run_id,
      agentId: row.agent_id,
      nativeRequestId: row.native_request_id,
      kind: row.kind,
      subject: row.subject,
      detail: safeParse(row.detail_json, {}),
      choices: safeParse(row.choices_json, []),
      state: row.state,
      resolution: safeParse(row.resolution_json, null),
      createdAt: row.created_at,
      resolvedAt: row.resolved_at || null,
    };
  }

  createApproval({ id = null, conversationId, nodeId, runId, agentId, nativeRequestId, kind = 'permission', subject, detail = {}, choices = [] }) {
    const appId = id || makeId('apr');
    const ts = nowIso();
    this.db.prepare(`
      INSERT INTO approvals (id, conversation_id, node_id, run_id, agent_id, native_request_id, kind, subject, detail_json, choices_json, state, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)
    `).run(appId, conversationId, nodeId, runId, agentId, String(nativeRequestId || ''), kind, String(subject || ''), JSON.stringify(detail || {}), JSON.stringify(choices || []), ts);
    const approval = this.getApproval(appId);
    this.appendEvent(conversationId, 'approval_requested', { approval });
    return approval;
  }

  getApproval(id) {
    return this._hydrateApproval(this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(id));
  }

  listApprovals(conversationId, { pendingOnly = false } = {}) {
    const rows = pendingOnly
      ? this.db.prepare("SELECT * FROM approvals WHERE conversation_id = ? AND state = 'pending' ORDER BY created_at ASC").all(conversationId)
      : this.db.prepare('SELECT * FROM approvals WHERE conversation_id = ? ORDER BY created_at ASC').all(conversationId);
    return rows.map(r => this._hydrateApproval(r));
  }

  resolveApproval(id, { state = 'resolved', resolution = {} } = {}) {
    const existing = this.getApproval(id);
    if (!existing || existing.state !== 'pending') return null;
    const ts = nowIso();
    this.db.prepare('UPDATE approvals SET state = ?, resolution_json = ?, resolved_at = ? WHERE id = ? AND state = \'pending\'')
      .run(state, JSON.stringify(resolution || {}), ts, id);
    const updated = this.getApproval(id);
    this.appendEvent(existing.conversationId, 'approval_resolved', { approval: updated });
    return updated;
  }

  cancelPendingApprovalsForRun(runId) {
    const rows = this.db.prepare("SELECT id FROM approvals WHERE run_id = ? AND state = 'pending'").all(runId);
    for (const r of rows) this.resolveApproval(r.id, { state: 'cancelled', resolution: { reason: 'run_ended' } });
  }

  // ---- Queue (always rendered below active turn) ----
  _hydrateQueueItem(row) {
    if (!row) return null;
    return {
      id: row.id,
      conversationId: row.conversation_id,
      targetParentId: row.target_parent_id || null,
      idempotencyKey: row.idempotency_key || null,
      envelope: safeParse(row.envelope_json, {}),
      state: row.state,
      position: Number(row.position || 0),
      createdAt: row.created_at,
    };
  }

  enqueueMessage({ conversationId, targetParentId = null, idempotencyKey = null, envelope }) {
    const id = makeId('q');
    const ts = nowIso();
    const maxRow = this.db.prepare("SELECT COALESCE(MAX(position), 0) AS m FROM queue WHERE conversation_id = ? AND state = 'queued'").get(conversationId);
    const position = Number(maxRow.m || 0) + 1;
    this.db.prepare(`
      INSERT INTO queue (id, conversation_id, target_parent_id, idempotency_key, envelope_json, state, position, created_at)
      VALUES (?, ?, ?, ?, ?, 'queued', ?, ?)
    `).run(id, conversationId, targetParentId, idempotencyKey, JSON.stringify(envelope || {}), position, ts);
    const item = this._hydrateQueueItem(this.db.prepare('SELECT * FROM queue WHERE id = ?').get(id));
    this.appendEvent(conversationId, 'queue_updated', { queue: this.listQueue(conversationId) });
    return item;
  }

  listQueue(conversationId) {
    return this.db.prepare("SELECT * FROM queue WHERE conversation_id = ? AND state IN ('queued', 'held') ORDER BY position ASC, created_at ASC")
      .all(conversationId)
      .map(r => this._hydrateQueueItem(r));
  }

  popNextQueued(conversationId) {
    const row = this.db.prepare("SELECT * FROM queue WHERE conversation_id = ? AND state = 'queued' ORDER BY position ASC, created_at ASC LIMIT 1").get(conversationId);
    if (!row) return null;
    this.db.prepare("UPDATE queue SET state = 'dispatched' WHERE id = ?").run(row.id);
    const item = this._hydrateQueueItem(row);
    this.appendEvent(conversationId, 'queue_updated', { queue: this.listQueue(conversationId) });
    return item;
  }

  cancelQueueItem(conversationId, queueId) {
    const info = this.db.prepare("UPDATE queue SET state = 'cancelled' WHERE id = ? AND conversation_id = ? AND state IN ('queued', 'held')").run(queueId, conversationId);
    if (info.changes > 0) {
      this.appendEvent(conversationId, 'queue_updated', { queue: this.listQueue(conversationId) });
      return true;
    }
    return false;
  }

  holdQueue(conversationId) {
    const info = this.db.prepare("UPDATE queue SET state = 'held' WHERE conversation_id = ? AND state = 'queued'").run(conversationId);
    if (info.changes > 0) this.appendEvent(conversationId, 'queue_updated', { queue: this.listQueue(conversationId) });
  }

  resumeQueue(conversationId) {
    const info = this.db.prepare("UPDATE queue SET state = 'queued' WHERE conversation_id = ? AND state = 'held'").run(conversationId);
    if (info.changes > 0) this.appendEvent(conversationId, 'queue_updated', { queue: this.listQueue(conversationId) });
  }

  // ---- Idempotency ----
  checkIdempotency(key) {
    if (!key) return null;
    const row = this.db.prepare('SELECT * FROM idempotency WHERE key = ?').get(key);
    if (!row) return null;
    return {
      key: row.key,
      conversationId: row.conversation_id,
      envelopeHash: row.envelope_hash,
      response: safeParse(row.response_json, null),
    };
  }

  recordIdempotency(key, conversationId, envelopeHash, response) {
    if (!key) return;
    this.db.prepare(`
      INSERT OR REPLACE INTO idempotency (key, conversation_id, envelope_hash, response_json, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(key, conversationId, envelopeHash, JSON.stringify(response || {}), nowIso());
  }

  // ---- Imported v1 index (read-only discovery) ----
  upsertImportedIndex(entries, { ownerId = '' } = {}) {
    const stmt = this.db.prepare(`
      INSERT INTO imported_index (source_key, owner_id, harness, source_path, title, cwd, project_id, mtime_ms, size_bytes, message_count, preview, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source_key) DO UPDATE SET
        owner_id = excluded.owner_id,
        title = excluded.title,
        cwd = excluded.cwd,
        project_id = excluded.project_id,
        mtime_ms = excluded.mtime_ms,
        size_bytes = excluded.size_bytes,
        message_count = excluded.message_count,
        preview = excluded.preview,
        updated_at = excluded.updated_at
    `);
    const own = String(ownerId || '');
    this.transaction(() => {
      for (const e of entries) {
        stmt.run(
          e.sourceKey, e.ownerId !== undefined ? String(e.ownerId || '') : own, e.harness, e.sourcePath, e.title || 'Untitled',
          e.cwd || '', e.projectId || '', Number(e.mtimeMs || 0), Number(e.sizeBytes || 0),
          Number(e.messageCount || 0), String(e.preview || '').slice(0, 180), e.updatedAt || nowIso()
        );
      }
    });
  }

  getImportedKnownMap({ ownerId = null } = {}) {
    const rows = ownerId != null
      ? this.db.prepare('SELECT source_key, mtime_ms, size_bytes FROM imported_index WHERE owner_id = ?').all(String(ownerId))
      : this.db.prepare('SELECT source_key, mtime_ms, size_bytes FROM imported_index').all();
    const out = {};
    for (const r of rows) out[r.source_key] = { mtimeMs: Number(r.mtime_ms || 0), sizeBytes: Number(r.size_bytes || 0) };
    return out;
  }

  listImportedIndex({ query = '', harness = null, ownerId = null, includeLegacyUnowned = false, limit = 250 } = {}) {
    const where = [];
    const params = [];
    if (harness) { where.push('i.harness = ?'); params.push(harness); }
    if (ownerId != null) {
      if (includeLegacyUnowned) where.push("(i.owner_id = ? OR i.owner_id = '')");
      else where.push('i.owner_id = ?');
      params.push(String(ownerId));
    }
    if (query && query.trim()) {
      where.push('(i.title LIKE ? OR i.preview LIKE ? OR i.cwd LIKE ? OR i.project_id LIKE ?)');
      const pat = `%${query.trim()}%`;
      params.push(pat, pat, pat, pat);
    }
    const sql = `
      SELECT i.*, c.id AS imported_conv_id
      FROM imported_index i
      LEFT JOIN conversations c ON c.source_key = i.source_key
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      ORDER BY i.mtime_ms DESC
      LIMIT ?
    `;
    params.push(limit);
    return this.db.prepare(sql).all(...params).map(r => ({
      sourceKey: r.source_key,
      ownerId: r.owner_id || '',
      harness: r.harness,
      sourcePath: r.source_path,
      title: r.title,
      cwd: r.cwd,
      projectId: r.project_id,
      mtimeMs: Number(r.mtime_ms || 0),
      sizeBytes: Number(r.size_bytes || 0),
      messageCount: Number(r.message_count || 0),
      preview: r.preview,
      updatedAt: r.updated_at,
      conversationId: r.imported_conv_id || null,
    }));
  }

  getImportedEntry(sourceKey) {
    const r = this.db.prepare('SELECT * FROM imported_index WHERE source_key = ?').get(sourceKey);
    if (!r) return null;
    return {
      sourceKey: r.source_key,
      ownerId: r.owner_id || '',
      harness: r.harness,
      sourcePath: r.source_path,
      title: r.title,
      cwd: r.cwd,
      projectId: r.project_id,
      mtimeMs: Number(r.mtime_ms || 0),
      sizeBytes: Number(r.size_bytes || 0),
      messageCount: Number(r.message_count || 0),
      preview: r.preview,
      updatedAt: r.updated_at,
    };
  }

  // Import parsed session (preserving branching trees for Pi!) into Master Notebook.
  importParsedConversation(entry, parsed, { ownerId = '', ownerAccount = '' } = {}) {
    const existing = this.getConversationBySourceKey(entry.sourceKey);
    if (existing) {
      this.syncParsedConversationDelta(existing.id, entry, parsed, { ownerAccount });
      return this.getConversation(existing.id);
    }

    const cwd = (parsed.meta && parsed.meta.cwd) || entry.cwd || '';
    const projectId = entry.projectId || (cwd ? path.basename(cwd) : '');
    const accountId = entry.accountId || (parsed.meta && parsed.meta.accountId) || 'default';
    const shortModel = id => {
      const s = String(id || '').trim();
      const slash = s.indexOf('/');
      return slash > 0 ? s.slice(slash + 1) : s;
    };
    const conv = this.createConversation({
      title: entry.title || (parsed.meta && parsed.meta.title) || 'Imported conversation',
      cwd,
      projectId,
      modeKey: (parsed.meta && parsed.meta.modeKey) || '',
      sourceOrigin: `imported:${entry.harness}`,
      sourceKey: entry.sourceKey,
      ownerId,
      ownerAccount,
      meta: {
        importedFrom: entry.harness,
        sourcePath: entry.sourcePath,
        v1Key: entry.v1Key || null,
        accountId,
        syncedMtimeMs: Number(entry.mtimeMs || 0),
      },
    });

    let headNodeId = null;
    if (parsed.isTree && Array.isArray(parsed.nodes)) {
      const idMap = new Map(); // native entryId -> notebook nodeId
      for (const m of parsed.nodes) {
        const mappedParent = m.parentEntryId ? (idMap.get(m.parentEntryId) || null) : null;
        const node = this.createNode({
          conversationId: conv.id,
          parentId: mappedParent,
          kind: m.role === 'user' ? 'user' : 'assistant',
          status: 'completed',
          author: m.role === 'user' ? 'user' : entry.harness,
          agentId: m.role === 'assistant' ? entry.harness : null,
          accountId: m.role === 'assistant' ? accountId : null,
          modelId: m.modelId || null,
          modelLabel: shortModel(m.modelId) || entry.harness,
          effort: m.effort || (parsed.meta && parsed.meta.effort) || 'normal',
          text: m.text || '',
          blocks: m.blocks || (m.text && m.role === 'assistant' ? [{ kind: 'text', text: m.text }] : []),
          usage: m.usage || null,
          nativeBookmark: m.entryId
            ? { sessionId: (parsed.meta && parsed.meta.sessionId) || path.basename(entry.sourcePath || '', '.jsonl') || null, entryId: m.entryId, sessionPath: entry.sourcePath }
            : null,
          setHead: false,
          silent: true,
        });
        if (m.entryId) idMap.set(m.entryId, node.id);
        headNodeId = node.id;
      }
      if (parsed.meta && parsed.meta.headEntryId && idMap.has(parsed.meta.headEntryId)) {
        headNodeId = idMap.get(parsed.meta.headEntryId);
      }
      if (headNodeId) {
        this.db.prepare('UPDATE conversations SET head_node_id = ? WHERE id = ?').run(headNodeId, conv.id);
      }
    } else {
      let parentId = null;
      const list = parsed.messages || [];
      for (let idx = 0; idx < list.length; idx++) {
        const m = list[idx];
        const node = this.createNode({
          conversationId: conv.id,
          parentId,
          kind: m.role === 'user' ? 'user' : 'assistant',
          status: 'completed',
          author: m.role === 'user' ? 'user' : entry.harness,
          agentId: m.role === 'assistant' ? entry.harness : null,
          accountId: m.role === 'assistant' ? accountId : null,
          modelId: m.modelId || null,
          modelLabel: shortModel(m.modelId) || entry.harness,
          effort: m.effort || (parsed.meta && parsed.meta.effort) || 'normal',
          text: m.text || '',
          blocks: m.blocks || (m.text && m.role === 'assistant' ? [{ kind: 'text', text: m.text }] : []),
          usage: m.usage || null,
          nativeBookmark: { nativeIdx: idx, sessionPath: entry.sourcePath },
          setHead: true,
          silent: true,
        });
        parentId = node.id;
        headNodeId = node.id;
      }
    }

    if (headNodeId && parsed.meta && parsed.meta.sessionId) {
      this.setNativeBinding({
        conversationId: conv.id,
        agentId: entry.harness,
        accountId,
        osAccount: ownerAccount || '',
        syncedNodeId: headNodeId,
        nativeSessionId: parsed.meta.sessionId,
        nativeSessionPath: entry.sourcePath,
        meta: { imported: true, altPaths: entry.altPaths || [] },
      });
    }

    return this.getConversation(conv.id);
  }

  // Delta-sync new turns written to a native session file (e.g. via embedded live terminal or external CLI)
  // back into an existing MasterNotebook conversation without duplicating turns already in the notebook.
  syncParsedConversationDelta(conversationId, entry, parsed, { ownerAccount = '' } = {}) {
    const conv = this.getConversation(conversationId);
    if (!conv || !parsed) return { added: 0 };
    const existingNodes = this.getConversationNodes(conversationId);
    const accountId = entry.accountId || (conv.meta && conv.meta.accountId) || (parsed.meta && parsed.meta.accountId) || 'default';
    let added = 0;
    let headNodeId = conv.headNodeId || null;

    if (parsed.isTree && Array.isArray(parsed.nodes)) {
      const idMap = new Map();
      for (const n of existingNodes) {
        if (n.nativeBookmark && n.nativeBookmark.entryId) {
          idMap.set(n.nativeBookmark.entryId, n.id);
        }
      }
      // Also match existing linear tail by role+text so turns sent from v2 itself aren't re-added!
      const activePath = headNodeId ? this.getPathToNode(conversationId, headNodeId) : existingNodes;
      let pathCursor = 0;
      for (const m of parsed.nodes) {
        if (m.entryId && idMap.has(m.entryId)) {
          const matchedId = idMap.get(m.entryId);
          const idx = activePath.findIndex(x => x.id === matchedId);
          if (idx >= 0) pathCursor = idx + 1;
          continue;
        }
        const expectedKind = m.role === 'user' ? 'user' : 'assistant';
        const mClean = String(m.text || '').trim();
        let matchedExisting = null;
        for (let i = pathCursor; i < activePath.length; i++) {
          const cand = activePath[i];
          if (cand.kind === expectedKind && String(cand.text || '').trim() === mClean) {
            matchedExisting = cand;
            pathCursor = i + 1;
            break;
          }
        }
        if (matchedExisting) {
          if (m.entryId) idMap.set(m.entryId, matchedExisting.id);
          continue;
        }
        const mappedParent = (m.parentEntryId && idMap.get(m.parentEntryId)) || headNodeId || null;
        const node = this.createNode({
          conversationId,
          parentId: mappedParent,
          kind: expectedKind,
          status: 'completed',
          author: m.role === 'user' ? 'user' : entry.harness,
          agentId: m.role === 'assistant' ? entry.harness : null,
          accountId: m.role === 'assistant' ? accountId : null,
          modelId: m.modelId || null,
          modelLabel: m.modelId || entry.harness,
          text: m.text || '',
          blocks: m.blocks || (m.text && m.role === 'assistant' ? [{ kind: 'text', text: m.text }] : []),
          nativeBookmark: m.entryId
            ? { sessionId: (parsed.meta && parsed.meta.sessionId) || path.basename(entry.sourcePath || '', '.jsonl') || null, entryId: m.entryId, sessionPath: entry.sourcePath }
            : null,
          setHead: true,
        });
        if (m.entryId) idMap.set(m.entryId, node.id);
        headNodeId = node.id;
        added++;
      }
    } else if (Array.isArray(parsed.messages) && parsed.messages.length) {
      const activePath = headNodeId ? this.getPathToNode(conversationId, headNodeId) : existingNodes;
      // Match prefix of parsed.messages against activePath nodes so only truly new tail messages are appended.
      let pIdx = 0;
      let aIdx = 0;
      while (pIdx < parsed.messages.length && aIdx < activePath.length) {
        const pm = parsed.messages[pIdx];
        const an = activePath[aIdx];
        const expectedKind = pm.role === 'user' ? 'user' : 'assistant';
        if (an.kind === expectedKind) {
          pIdx++;
          aIdx++;
        } else {
          aIdx++;
        }
      }
      for (; pIdx < parsed.messages.length; pIdx++) {
        const m = parsed.messages[pIdx];
        const expectedKind = m.role === 'user' ? 'user' : 'assistant';
        const lastNode = headNodeId ? this.getNode(headNodeId) : null;
        if (lastNode && lastNode.kind === expectedKind && String(lastNode.text || '').trim() === String(m.text || '').trim()) {
          continue;
        }
        const node = this.createNode({
          conversationId,
          parentId: headNodeId,
          kind: expectedKind,
          status: 'completed',
          author: m.role === 'user' ? 'user' : entry.harness,
          agentId: m.role === 'assistant' ? entry.harness : null,
          accountId: m.role === 'assistant' ? accountId : null,
          modelId: m.modelId || null,
          modelLabel: m.modelId || entry.harness,
          text: m.text || '',
          blocks: m.blocks || (m.text && m.role === 'assistant' ? [{ kind: 'text', text: m.text }] : []),
          nativeBookmark: { nativeIdx: pIdx, sessionPath: entry.sourcePath },
          setHead: true,
        });
        headNodeId = node.id;
        added++;
      }
    }

    if (added > 0 && headNodeId && parsed.meta && parsed.meta.sessionId) {
      this.setNativeBinding({
        conversationId,
        agentId: entry.harness,
        accountId,
        osAccount: ownerAccount || conv.ownerAccount || '',
        syncedNodeId: headNodeId,
        nativeSessionId: parsed.meta.sessionId,
        nativeSessionPath: entry.sourcePath,
        meta: { syncedDelta: true, altPaths: entry.altPaths || [] },
      });
    }
    if (entry.mtimeMs) {
      const nextMeta = { ...(conv.meta || {}), syncedMtimeMs: Number(entry.mtimeMs) };
      this.updateConversation(conversationId, { meta: nextMeta });
    }
    return { added, headNodeId };
  }

  // ---- Search (FTS5 across v2 conversations + LIKE across imported v1 index) ----
  search(query, limit = 30, { ownerId = null, includeLegacyUnowned = false } = {}) {
    const q = String(query || '').trim();
    if (!q) return { conversations: [], imported: [] };
    const safeFts = q.replace(/["*^():]/g, ' ').trim().split(/\s+/).filter(Boolean).map(w => `"${w}"*`).join(' ');
    let convHits = [];
    if (safeFts) {
      try {
        const ownerClause = ownerId != null
          ? (includeLegacyUnowned ? "AND (c.owner_id = ? OR c.owner_id = '')" : 'AND c.owner_id = ?')
          : '';
        const params = ownerId != null ? [safeFts, String(ownerId), limit * 4] : [safeFts, limit * 4];
        const rows = this.db.prepare(`
          SELECT search_fts.conversation_id AS id,
                 c.title, c.cwd, c.project_id, c.updated_at, c.owner_id, c.meta_json, c.source_key,
                 snippet(search_fts, 3, '«', '»', '…', 18) AS snip
          FROM search_fts
          JOIN conversations c ON c.id = search_fts.conversation_id
          WHERE search_fts MATCH ? AND c.archived = 0 ${ownerClause}
          ORDER BY bm25(search_fts)
          LIMIT ?
        `).all(...params);
        const seen = new Set();
        for (const r of rows) {
          if (seen.has(r.id)) continue;
          seen.add(r.id);
          convHits.push({
            id: r.id, title: r.title, cwd: r.cwd, projectId: r.project_id,
            updatedAt: r.updated_at, ownerId: r.owner_id || '',
            sourceKey: r.source_key || null, meta: safeParse(r.meta_json, {}),
            snippet: r.snip || '',
          });
          if (convHits.length >= limit) break;
        }
      } catch {}
    }
    const importedHits = this.listImportedIndex({ query: q, ownerId, includeLegacyUnowned, limit });
    return { conversations: convHits, imported: importedHits };
  }

  // ---- Crash recovery on server startup ----
  recoverInterruptedRuns() {
    const running = this.db.prepare("SELECT id, conversation_id FROM nodes WHERE status IN ('running', 'waiting_approval')").all();
    for (const r of running) {
      this.updateNode(r.id, {
        status: 'incomplete',
        errorText: 'Server restarted while this reply was in progress.',
      });
    }
    const pending = this.db.prepare("SELECT id FROM approvals WHERE state = 'pending'").all();
    for (const a of pending) {
      this.resolveApproval(a.id, { state: 'expired', resolution: { reason: 'server_restarted' } });
    }
    return running.length;
  }

  // Full snapshot of a conversation for initial load or resync.
  getConversationSnapshot(conversationId) {
    const conversation = this.getConversation(conversationId);
    if (!conversation) return null;
    return {
      conversation,
      nodes: this.getConversationNodes(conversationId),
      approvals: this.listApprovals(conversationId),
      queue: this.listQueue(conversationId),
      latestSeq: this.latestSeq(conversationId),
    };
  }
}

module.exports = {
  MasterNotebook,
  makeId,
};
