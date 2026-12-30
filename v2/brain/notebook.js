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
const { providerErrorText } = require('../protocol/schema.js');
const { CG_MIGRATION_SQL } = require('../../compute-graph/store.js');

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

// Keep FTS5 focused on the real message body when an imported external session
// carries an inline `<project_memory>` block at the front of Turn 1.
function ftsBodyOf(text) {
  const s = String(text || '');
  const stripped = s.includes('<project_memory')
    ? s.replace(/<project_memory\b[^>]*>[\s\S]*?<\/project_memory>\s*/g, '').trim()
    : s;
  return (stripped || s).slice(0, 20000);
}

function externalizeNodeImages(conversationId, node) {
  if (!node || !Array.isArray(node.parts) || !node.parts.length || !conversationId || !node.id) return node;
  let changed = false;
  const parts = node.parts.map((part, idx) => {
    if (!part || part.kind !== 'image') return part;
    const hasInlineData = typeof part.data === 'string' && part.data.length > 0;
    const hasDataPreview = typeof part.preview === 'string' && part.preview.startsWith('data:');
    if (!hasInlineData && !hasDataPreview) return part;
    changed = true;
    const { data: _omit, ...rest } = part;
    return {
      ...rest,
      preview: `/api/v2/conversations/${encodeURIComponent(conversationId)}/nodes/${encodeURIComponent(node.id)}/images/${idx}`,
    };
  });
  return changed ? { ...node, parts } : node;
}

function externalizeSnapshotImages(snap) {
  if (!snap || !snap.conversation || !Array.isArray(snap.nodes)) return snap;
  const convId = snap.conversation.id;
  let anyChanged = false;
  const nodes = snap.nodes.map(n => {
    const ext = externalizeNodeImages(convId, n);
    if (ext !== n) anyChanged = true;
    return ext;
  });
  return anyChanged ? { ...snap, nodes } : snap;
}

function externalizeEventPayload(conversationId, payload) {
  if (!payload || typeof payload !== 'object') return payload || {};
  if (payload.node && typeof payload.node === 'object') {
    const extNode = externalizeNodeImages(conversationId, payload.node);
    if (extNode !== payload.node) return { ...payload, node: extNode };
  }
  return payload;
}

function extractNodeImage(node, idx) {
  if (!node || !Array.isArray(node.parts)) return null;
  const part = node.parts[Number(idx)];
  if (!part || part.kind !== 'image') return null;
  if (typeof part.data === 'string' && part.data.length > 0) {
    const mimeType = typeof part.mimeType === 'string' && part.mimeType.startsWith('image/')
      ? part.mimeType
      : 'image/png';
    return { mimeType, buffer: Buffer.from(part.data, 'base64') };
  }
  if (typeof part.preview === 'string' && part.preview.startsWith('data:')) {
    const m = /^data:([^;,]+);base64,(.+)$/s.exec(part.preview);
    if (m) return { mimeType: m[1], buffer: Buffer.from(m[2], 'base64') };
  }
  return null;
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
    this.db.exec('PRAGMA busy_timeout = 10000;');
    this._migrate();
    this._listeners = new Set();
    this._lastStreamingSeq = new Map();
    this._lastDelegationSeq = new Map();
    this._lastGraphSeq = new Map();
    this._liveActivity = new Map(); // nodeId -> ephemeral live activity (memory-only, zero SQLite writes)
    this._liveNodes = new Map(); // nodeId -> { conversationId, snapshot() } for answers being streamed now
    this._eventsSincePrune = 0;
    this._prunedUpToSeq = 0;
    this._pruneTimer = null;
    this._closed = false;
    if (dbPath !== ':memory:') {
      this._scheduleStartupPrune();
    }
  }

  close() {
    this._closed = true;
    if (this._pruneTimer) {
      clearTimeout(this._pruneTimer);
      this._pruneTimer = null;
    }
    try { if (this.dbPath !== ':memory:') this.db.exec('PRAGMA wal_checkpoint(PASSIVE)'); } catch {}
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

  // An event for screens only: never stored, never numbered (seq 0), never
  // replayed. Used for things that are only true right now (live patches of a
  // streaming answer, provider activity hints).
  emitTransient(conversationId, type, payload) {
    if (!conversationId || !type) return;
    this._emit({
      seq: 0,
      transient: true,
      conversationId,
      type,
      payload: payload || {},
      createdAt: new Date().toISOString(),
    });
  }

  // Answers being streamed right now. Their freshest state lives in the
  // coordinator (SQLite follows every second or so); `snapshot()` first sends
  // pending live patches, then returns { text, blocks, usage, liveSeq } exactly
  // as of patch `liveSeq`, so a screen given it can apply patch liveSeq + 1.
  registerLiveNode(nodeId, conversationId, controller) {
    if (!nodeId || !conversationId || !controller || typeof controller.snapshot !== 'function') return;
    this._liveNodes.set(nodeId, { conversationId, controller });
  }

  unregisterLiveNode(nodeId) {
    if (nodeId) this._liveNodes.delete(nodeId);
  }

  _liveSnapshot(nodeId) {
    const entry = this._liveNodes.get(nodeId);
    if (!entry) return null;
    try {
      const snap = entry.controller.snapshot();
      return snap && Array.isArray(snap.blocks) && Number.isInteger(snap.liveSeq) ? snap : null;
    } catch {
      return null;
    }
  }

  _overlayLive(node) {
    if (!node || !this._liveNodes.has(node.id)) return node;
    const snap = this._liveSnapshot(node.id);
    if (!snap) return node;
    return { ...node, text: snap.text, blocks: snap.blocks, usage: snap.usage, liveSeq: snap.liveSeq };
  }

  // Shutting down: store every running answer's current state, so nothing
  // streamed since the last durable snapshot is lost even if its run has not
  // settled in time. Returns how many were stored.
  persistLiveNodes() {
    let stored = 0;
    for (const nodeId of [...this._liveNodes.keys()]) {
      const snap = this._liveSnapshot(nodeId);
      if (!snap) continue;
      try {
        this.updateNode(nodeId, { text: snap.text, blocks: snap.blocks, usage: snap.usage }, { emitEvent: false });
        stored++;
      } catch {}
    }
    return stored;
  }

  // Running answers of a conversation as of now, each with its `liveSeq`.
  getLiveNodesForConversation(conversationId) {
    const out = [];
    if (!conversationId) return out;
    for (const [nodeId, entry] of this._liveNodes) {
      if (entry.conversationId !== conversationId) continue;
      const node = this._overlayLive(this.getNode(nodeId));
      if (node && Number.isInteger(node.liveSeq)) out.push(node);
    }
    return out;
  }

  // Ephemeral in-memory live activity per running node (zero SQLite writes).
  // Carries transient provider/wire hints (e.g., request in flight, SSE buffering
  // keepalives, last real delta timestamp) so the UI can show honest liveness
  // during long silent provider gaps without polluting timeline_events.
  setLiveActivity(conversationId, nodeId, activity) {
    if (!conversationId || !nodeId) return;
    const entry = { ...(activity || {}), conversationId, nodeId };
    this._liveActivity.set(nodeId, entry);
    this.emitTransient(conversationId, 'node_activity', { nodeId, activity: entry });
  }

  clearLiveActivity(nodeId) {
    if (!nodeId || !this._liveActivity.has(nodeId)) return;
    const prev = this._liveActivity.get(nodeId);
    this._liveActivity.delete(nodeId);
    this.emitTransient(prev.conversationId, 'node_activity', { nodeId, activity: null });
  }

  getLiveActivityForConversation(conversationId) {
    const out = {};
    if (!conversationId) return out;
    for (const [nodeId, entry] of this._liveActivity) {
      if (entry && entry.conversationId === conversationId) {
        out[nodeId] = entry;
      }
    }
    return out;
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

      CREATE TABLE IF NOT EXISTS delegations (
        id TEXT PRIMARY KEY,
        root_conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        parent_conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        parent_node_id TEXT,
        parent_tool_call_id TEXT,
        parent_delegation_id TEXT,
        child_conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        child_node_id TEXT,
        depth INTEGER NOT NULL DEFAULT 1,
        title TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT '',
        prompt TEXT NOT NULL DEFAULT '',
        parent_agent_id TEXT NOT NULL DEFAULT '',
        agent_id TEXT NOT NULL,
        account_id TEXT NOT NULL DEFAULT 'default',
        model_id TEXT,
        model_label TEXT,
        effort TEXT NOT NULL DEFAULT 'normal',
        access_mode TEXT NOT NULL DEFAULT 'full',
        cwd TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'running',
        review TEXT NOT NULL DEFAULT 'unreviewed',
        review_note TEXT,
        paused INTEGER NOT NULL DEFAULT 0,
        cancel_requested INTEGER NOT NULL DEFAULT 0,
        result_summary TEXT,
        error_text TEXT,
        meta_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        finished_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_deleg_root ON delegations(root_conversation_id, created_at ASC);
      CREATE INDEX IF NOT EXISTS idx_deleg_parent ON delegations(parent_conversation_id, created_at ASC);
      CREATE UNIQUE INDEX IF NOT EXISTS idx_deleg_child ON delegations(child_conversation_id);
      CREATE INDEX IF NOT EXISTS idx_deleg_parent_del ON delegations(parent_delegation_id);

      CREATE TABLE IF NOT EXISTS goals (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL UNIQUE REFERENCES conversations(id) ON DELETE CASCADE,
        objective TEXT NOT NULL,
        mode TEXT NOT NULL DEFAULT 'goal',
        strategy TEXT NOT NULL DEFAULT 'cross_pollinate',
        status TEXT NOT NULL DEFAULT 'active',
        metric_name TEXT NOT NULL DEFAULT '',
        metric_direction TEXT NOT NULL DEFAULT 'maximize',
        metric_regex TEXT NOT NULL DEFAULT '',
        metric_target REAL,
        verify_cmd TEXT NOT NULL DEFAULT '',
        verify_timeout_sec INTEGER NOT NULL DEFAULT 120,
        roster_json TEXT NOT NULL DEFAULT '[]',
        judge_json TEXT,
        access_mode TEXT NOT NULL DEFAULT 'full',
        max_rounds INTEGER NOT NULL DEFAULT 12,
        max_tokens INTEGER,
        max_minutes INTEGER,
        plateau_rounds INTEGER NOT NULL DEFAULT 0,
        auto_apply INTEGER NOT NULL DEFAULT 0,
        current_round INTEGER NOT NULL DEFAULT 0,
        no_improve_rounds INTEGER NOT NULL DEFAULT 0,
        blocked_streak INTEGER NOT NULL DEFAULT 0,
        percent_complete INTEGER NOT NULL DEFAULT 0,
        current_work TEXT NOT NULL DEFAULT '',
        next_work TEXT NOT NULL DEFAULT '',
        best_attempt_id TEXT,
        best_metric REAL,
        champion_commit TEXT,
        champion_branch TEXT,
        champion_worktree TEXT,
        base_commit TEXT,
        tokens_used INTEGER NOT NULL DEFAULT 0,
        time_used_seconds INTEGER NOT NULL DEFAULT 0,
        active_seat_index INTEGER NOT NULL DEFAULT 0,
        wait_until_ms INTEGER,
        last_digest TEXT NOT NULL DEFAULT '',
        error_text TEXT,
        meta_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        finished_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_goals_status ON goals(status, updated_at DESC);

      CREATE TABLE IF NOT EXISTS goal_attempts (
        id TEXT PRIMARY KEY,
        goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        round_num INTEGER NOT NULL,
        seat_index INTEGER NOT NULL DEFAULT 0,
        kind TEXT NOT NULL DEFAULT 'candidate',
        delegation_id TEXT,
        child_conversation_id TEXT,
        agent_id TEXT NOT NULL,
        account_id TEXT NOT NULL DEFAULT 'default',
        model_id TEXT,
        model_label TEXT,
        effort TEXT NOT NULL DEFAULT 'normal',
        parent_attempt_ids_json TEXT NOT NULL DEFAULT '[]',
        worktree_path TEXT,
        branch_name TEXT,
        base_commit TEXT,
        head_commit TEXT,
        status TEXT NOT NULL DEFAULT 'running',
        passed INTEGER,
        metric_value REAL,
        judge_score REAL,
        judge_verdict TEXT,
        judge_notes TEXT,
        hypothesis TEXT NOT NULL DEFAULT '',
        key_insight TEXT NOT NULL DEFAULT '',
        verify_exit_code INTEGER,
        verify_output TEXT,
        diff_stat TEXT,
        diff_preview TEXT,
        summary TEXT,
        error_text TEXT,
        tokens_used INTEGER NOT NULL DEFAULT 0,
        duration_sec INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        finished_at TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_goal_attempts_goal ON goal_attempts(goal_id, round_num ASC, seat_index ASC);
      CREATE INDEX IF NOT EXISTS idx_goal_attempts_child ON goal_attempts(child_conversation_id);

      CREATE TABLE IF NOT EXISTS step_narrations (
        node_id TEXT PRIMARY KEY REFERENCES nodes(id) ON DELETE CASCADE,
        conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        pass TEXT NOT NULL DEFAULT 'pass1',
        step_count INTEGER NOT NULL DEFAULT 0,
        fingerprint TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'ready',
        model TEXT NOT NULL DEFAULT '',
        payload_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_step_narrations_conv ON step_narrations(conversation_id);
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

    // Covering & partial indexes so boot sync summaries and crash recovery never
    // scan multi-GB `nodes` payloads.
    this.db.exec('CREATE INDEX IF NOT EXISTS idx_nodes_conv_updated ON nodes(conversation_id, updated_at)');
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_nodes_active_status ON nodes(status) WHERE status IN ('running', 'waiting_approval')");

    // Chattering Compute Graph tables (`cg_runs`, `cg_nodes`, `cg_artifacts`, `cg_cas`)
    this.db.exec(CG_MIGRATION_SQL);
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
    const wirePayload = externalizeEventPayload(conversationId, payload || {});
    const stmt = this.db.prepare(
      'INSERT INTO timeline_events (conversation_id, type, payload_json, created_at) VALUES (?, ?, ?, ?)'
    );
    const info = stmt.run(conversationId, type, JSON.stringify(wirePayload), ts);
    const seq = Number(info.lastInsertRowid);

    // Coalesce ephemeral streaming `node_updated` snapshots for the same node so
    // a 35ms streaming flush loop never writes hundreds of megabytes of redundant
    // intermediate rows into `timeline_events`. Each `node_updated` / `node_status`
    // carries the complete current node state, so removing the superseded streaming
    // row preserves exact monotonic `seq` ordering and lossless `afterSeq` catch-up.
    const nodeId = wirePayload && wirePayload.node && wirePayload.node.id ? wirePayload.node.id : null;
    if (nodeId && type === 'node_updated') {
      const prevSeq = this._lastStreamingSeq.get(nodeId);
      if (prevSeq && prevSeq < seq) {
        try { this.db.prepare('DELETE FROM timeline_events WHERE seq = ?').run(prevSeq); } catch {}
      }
      this._lastStreamingSeq.set(nodeId, seq);
    } else if (nodeId && type === 'node_status') {
      const prevSeq = this._lastStreamingSeq.get(nodeId);
      if (prevSeq && prevSeq < seq) {
        try { this.db.prepare('DELETE FROM timeline_events WHERE seq = ?').run(prevSeq); } catch {}
      }
      this._lastStreamingSeq.delete(nodeId);
    }

    // Coalesce repeated `delegation_updated` snapshots per (conversationId, delegationId)
    // so long streaming delegations never bloat `timeline_events` with thousands of redundant rows.
    const delId = wirePayload && wirePayload.delegation && wirePayload.delegation.id ? wirePayload.delegation.id : null;
    if (delId && type === 'delegation_updated') {
      const delKey = `${conversationId}:${delId}`;
      const prevSeq = this._lastDelegationSeq.get(delKey);
      if (prevSeq && prevSeq < seq) {
        try { this.db.prepare('DELETE FROM timeline_events WHERE seq = ?').run(prevSeq); } catch {}
      }
      this._lastDelegationSeq.set(delKey, seq);
    }

    // Coalesce repeated `graph_run_updated` / `graph_node_updated` snapshots per key
    // so parallel compute-graph progress stays lightweight in `timeline_events`.
    if (type === 'graph_run_updated' && wirePayload && wirePayload.runId) {
      const gKey = `run:${wirePayload.runId}`;
      const prevSeq = this._lastGraphSeq.get(gKey);
      if (prevSeq && prevSeq < seq) {
        try { this.db.prepare('DELETE FROM timeline_events WHERE seq = ?').run(prevSeq); } catch {}
      }
      this._lastGraphSeq.set(gKey, seq);
    } else if (type === 'graph_node_updated' && wirePayload && wirePayload.runId && wirePayload.nodeId) {
      const gKey = `node:${wirePayload.runId}:${wirePayload.nodeId}`;
      const prevSeq = this._lastGraphSeq.get(gKey);
      if (prevSeq && prevSeq < seq) {
        try { this.db.prepare('DELETE FROM timeline_events WHERE seq = ?').run(prevSeq); } catch {}
      }
      this._lastGraphSeq.set(gKey, seq);
    }

    this._eventsSincePrune += 1;
    if (this._eventsSincePrune >= 200) {
      this._eventsSincePrune = 0;
      try { this.pruneEvents({ maxTotal: 2000, batchLimit: 2000 }); } catch {}
    }

    const evt = {
      seq,
      conversationId,
      type,
      payload: wirePayload,
      createdAt: ts,
    };
    this._emit(evt);
    return evt;
  }

  prunedFloorSeq() {
    return Number(this._prunedUpToSeq || 0);
  }

  pruneEvents({ maxTotal = 2000, batchLimit = 2000 } = {}) {
    const keep = Math.max(100, Number(maxTotal) || 2000);
    const limit = Math.max(100, Number(batchLimit) || 2000);
    const cutoffRow = this.db.prepare(
      'SELECT seq FROM timeline_events ORDER BY seq DESC LIMIT 1 OFFSET ?'
    ).get(keep);
    if (!cutoffRow || !cutoffRow.seq) return { deleted: 0, more: false };
    const cutoffSeq = Number(cutoffRow.seq);
    const batchMaxRow = this.db.prepare(
      'SELECT MAX(seq) AS maxSeq, COUNT(*) AS cnt FROM (SELECT seq FROM timeline_events WHERE seq <= ? ORDER BY seq ASC LIMIT ?)'
    ).get(cutoffSeq, limit);
    if (!batchMaxRow || !batchMaxRow.cnt) return { deleted: 0, more: false };
    const maxDelSeq = Number(batchMaxRow.maxSeq);
    const info = this.db.prepare('DELETE FROM timeline_events WHERE seq <= ?').run(maxDelSeq);
    const deleted = Number(info.changes || 0);
    if (maxDelSeq > this._prunedUpToSeq) this._prunedUpToSeq = maxDelSeq;
    return { deleted, more: maxDelSeq < cutoffSeq };
  }

  _scheduleStartupPrune() {
    // Drain any historical `timeline_events` backlog in small non-blocking slices
    // so server startup stays instantaneous even on multi-GB legacy databases.
    const step = () => {
      this._pruneTimer = null;
      if (this._closed) return;
      try {
        const res = this.pruneEvents({ maxTotal: 2000, batchLimit: 1500 });
        if (res.more) {
          this._pruneTimer = setTimeout(step, 50);
          if (this._pruneTimer.unref) this._pruneTimer.unref();
        }
      } catch {}
    };
    this._pruneTimer = setTimeout(step, 1500);
    if (this._pruneTimer.unref) this._pruneTimer.unref();
  }

  latestSeq(conversationId = null) {
    if (conversationId) {
      const row = this.db.prepare('SELECT MAX(seq) AS s FROM timeline_events WHERE conversation_id = ?').get(conversationId);
      const s = Number(row && row.s ? row.s : 0);
      return Math.max(s, this._prunedUpToSeq || 0);
    }
    const row = this.db.prepare('SELECT MAX(seq) AS s FROM timeline_events').get();
    const s = Number(row && row.s ? row.s : 0);
    return Math.max(s, this._prunedUpToSeq || 0);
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
    if (!this._stmtGetConv) this._stmtGetConv = this.db.prepare('SELECT * FROM conversations WHERE id = ?');
    const row = this._stmtGetConv.get(id);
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
    const prev = this.getConversation(id);
    this.db.prepare('DELETE FROM search_fts WHERE conversation_id = ?').run(id);
    this.db.prepare('DELETE FROM conversations WHERE id = ?').run(id);
    this.appendEvent(id, 'conversation_deleted', {
      id,
      ...(prev ? {
        ownerId: prev.ownerId || 'owner',
        ownerAccount: prev.ownerAccount || '',
        projectId: prev.projectId || '',
        cwd: prev.cwd || '',
      } : {}),
    });
  }

  // Duplicate a conversation up to `nodeId` (or its current head) into a new,
  // independent v2 conversation. Native bindings are copied ONLY when
  // `copyNativeBindings` is true (same OS account) and are tagged `forkOnly` so
  // the fork never mutates the source conversation's native session in place —
  // its first turn will cleanly `nativeFork` (Pi/Claude/Codex/Muse) or hand off
  // via Master Notebook (Antigravity / cross-account).
  forkConversation(sourceConvId, {
    nodeId = null,
    title = null,
    cwd = undefined,
    projectId = undefined,
    ownerId = undefined,
    ownerAccount = undefined,
    copyNativeBindings = true,
  } = {}) {
    const source = this.getConversation(sourceConvId);
    if (!source) throw Object.assign(new Error('Conversation not found.'), { status: 404 });

    const cutNodeId = nodeId || source.headNodeId || null;
    let pathNodes = [];
    if (cutNodeId) {
      const targetNode = this.getNode(cutNodeId);
      if (!targetNode || targetNode.conversationId !== sourceConvId) {
        throw Object.assign(new Error('Message not found in this conversation.'), { status: 404 });
      }
      pathNodes = this.getPathToNode(sourceConvId, cutNodeId);
    }

    const cleanBaseTitle = String(source.title || 'New conversation').replace(/^⤔\s*/, '').trim() || 'New conversation';
    const forkTitle = title != null && String(title).trim()
      ? String(title).trim()
      : `⤔ ${cleanBaseTitle}`;
    const forkCwd = cwd !== undefined ? String(cwd || '') : String(source.cwd || '');
    const forkProjectId = projectId !== undefined ? String(projectId || '') : String(source.projectId || '');
    const forkOwnerId = ownerId !== undefined ? String(ownerId || '') : String(source.ownerId || '');
    const forkOwnerAccount = ownerAccount !== undefined ? String(ownerAccount || '') : String(source.ownerAccount || '');

    const newConvId = makeId('conv');
    const ts = nowIso();
    const forkMeta = {
      forkedFrom: {
        conversationId: source.id,
        nodeId: cutNodeId,
        title: source.title || 'New conversation',
        forkedAt: ts,
      },
    };

    const nodeIdMap = new Map();
    let newHeadNodeId = null;

    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`
        INSERT INTO conversations (id, title, cwd, project_id, head_node_id, source_origin, source_key, owner_id, owner_account, mode_key, meta_json, created_at, updated_at)
        VALUES (?, ?, ?, ?, NULL, 'v2', NULL, ?, ?, ?, ?, ?, ?)
      `).run(
        newConvId,
        forkTitle,
        forkCwd,
        forkProjectId,
        forkOwnerId,
        forkOwnerAccount,
        String(source.modeKey || ''),
        JSON.stringify(forkMeta),
        ts,
        ts
      );
      this.db.prepare('INSERT INTO search_fts (conversation_id, node_id, title, body) VALUES (?, ?, ?, ?)')
        .run(newConvId, '', forkTitle, '');

      const insertNodeStmt = this.db.prepare(`
        INSERT INTO nodes (
          id, conversation_id, parent_id, kind, status, author,
          agent_id, account_id, model_id, model_label, effort, access_mode,
          text, parts_json, blocks_json, usage_json, handoff_receipt_json, native_bookmark_json, error_text,
          created_at, updated_at, finished_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const insertFtsStmt = this.db.prepare('INSERT INTO search_fts (conversation_id, node_id, title, body) VALUES (?, ?, ?, ?)');

      let prevNewId = null;
      for (const n of pathNodes) {
        const nextId = makeId('n');
        nodeIdMap.set(n.id, nextId);
        const wasLive = n.status === 'running' || n.status === 'waiting_approval';
        const status = wasLive ? 'incomplete' : n.status;
        const errorText = wasLive ? (n.errorText || 'Forked while in progress.') : n.errorText;
        const finishedAt = wasLive ? ts : (n.finishedAt || null);
        const bookmark = (copyNativeBindings && n.nativeBookmark && typeof n.nativeBookmark === 'object')
          ? { ...n.nativeBookmark, forkOnly: true }
          : null;

        insertNodeStmt.run(
          nextId,
          newConvId,
          prevNewId,
          n.kind,
          status,
          n.author,
          n.agentId,
          n.accountId,
          n.modelId,
          n.modelLabel,
          n.effort,
          n.accessMode,
          String(n.text || ''),
          JSON.stringify(n.parts || []),
          JSON.stringify(n.blocks || []),
          n.usage ? JSON.stringify(n.usage) : null,
          n.handoffReceipt ? JSON.stringify(n.handoffReceipt) : null,
          bookmark ? JSON.stringify(bookmark) : null,
          errorText,
          n.createdAt || ts,
          n.updatedAt || ts,
          finishedAt
        );
        if (String(n.text || '').trim()) {
          insertFtsStmt.run(newConvId, nextId, '', ftsBodyOf(n.text));
        }
        prevNewId = nextId;
        newHeadNodeId = nextId;
      }

      if (newHeadNodeId) {
        this.db.prepare('UPDATE conversations SET head_node_id = ? WHERE id = ?').run(newHeadNodeId, newConvId);
      }

      if (copyNativeBindings && nodeIdMap.size > 0) {
        const srcBindings = this.db.prepare('SELECT * FROM native_bindings WHERE conversation_id = ?').all(sourceConvId);
        const insertBindStmt = this.db.prepare(`
          INSERT INTO native_bindings (conversation_id, agent_id, account_id, os_account, synced_node_id, native_session_id, native_session_path, meta_json, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const b of srcBindings) {
          const mappedNodeId = nodeIdMap.get(b.synced_node_id);
          if (!mappedNodeId) continue;
          const origMeta = safeParse(b.meta_json, {});
          const nextMeta = {
            ...(origMeta && typeof origMeta === 'object' ? origMeta : {}),
            forkOnly: true,
            forkedFromConversationId: sourceConvId,
          };
          insertBindStmt.run(
            newConvId,
            b.agent_id,
            b.account_id || 'default',
            String(b.os_account || ''),
            mappedNodeId,
            b.native_session_id,
            b.native_session_path || null,
            JSON.stringify(nextMeta),
            b.updated_at || ts
          );
        }
      }

      this.db.exec('COMMIT');
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw err;
    }

    const conversation = this.getConversation(newConvId);
    this.appendEvent(newConvId, 'conversation_created', { conversation });
    return {
      conversation,
      headNodeId: newHeadNodeId,
      copiedNodes: pathNodes.length,
      nodeIdMap: Object.fromEntries(nodeIdMap),
    };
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
        (SELECT n.text FROM nodes n WHERE n.conversation_id = c.id AND n.text != '' ORDER BY n.created_at DESC LIMIT 1) AS last_preview,
        d.id AS delegation_id,
        d.root_conversation_id AS delegation_root_id,
        d.parent_conversation_id AS delegation_parent_id,
        d.depth AS delegation_depth,
        d.status AS delegation_status,
        (SELECT COUNT(*) FROM delegations cd WHERE cd.root_conversation_id = c.id) AS delegation_count,
        (SELECT COUNT(*) FROM delegations cd WHERE cd.root_conversation_id = c.id AND cd.status IN ('running', 'waiting_approval')) AS active_delegations,
        (SELECT COUNT(*) FROM delegations cd WHERE cd.root_conversation_id = c.id AND cd.status = 'waiting_approval') AS waiting_delegation_approvals,
        g.id AS goal_id,
        g.status AS goal_status,
        g.mode AS goal_mode,
        g.current_round AS goal_round
      FROM conversations c
      LEFT JOIN delegations d ON d.child_conversation_id = c.id
      LEFT JOIN goals g ON g.conversation_id = c.id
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
      isDelegated: !!row.delegation_id,
      delegationId: row.delegation_id || null,
      delegationRootId: row.delegation_root_id || null,
      delegationParentId: row.delegation_parent_id || null,
      delegationDepth: Number(row.delegation_depth || 0),
      delegationStatus: row.delegation_status || null,
      delegationCount: Number(row.delegation_count || 0),
      activeDelegations: Number(row.active_delegations || 0),
      waitingDelegationApprovals: Number(row.waiting_delegation_approvals || 0),
      goalId: row.goal_id || null,
      goalStatus: row.goal_status || null,
      goalMode: row.goal_mode || null,
      goalRound: Number(row.goal_round || 0),
    }));
  }

  // Lightweight sync summary for every conversation without reading multi-MB
  // node JSON payloads (`parts_json`, `blocks_json`, `text`). Used at boot to
  // reconcile the v1 index incrementally in milliseconds instead of reparsing
  // the entire database synchronously.
  listConversationSyncSummaries() {
    const convRows = this.db.prepare(`
      SELECT id, title, cwd, project_id, head_node_id, archived, updated_at, owner_id,
             CASE WHEN json_valid(meta_json) THEN json_extract(meta_json, '$.computeGraph.runId') ELSE NULL END AS cg_run_id
      FROM conversations
      ORDER BY updated_at DESC
    `).all();
    const nodeStats = new Map();
    for (const r of this.db.prepare(`
      SELECT conversation_id, COUNT(*) AS cnt, MAX(updated_at) AS max_u
      FROM nodes
      GROUP BY conversation_id
    `).all()) {
      nodeStats.set(r.conversation_id, {
        nodeCount: Number(r.cnt || 0),
        maxNodeUpdatedAt: r.max_u || '',
      });
    }
    const pendingApprovals = new Map();
    for (const r of this.db.prepare(`
      SELECT conversation_id, id
      FROM approvals
      WHERE state = 'pending'
      ORDER BY created_at ASC
    `).all()) {
      if (!pendingApprovals.has(r.conversation_id)) pendingApprovals.set(r.conversation_id, r.id);
    }
    const latestCgByConv = new Map();
    const cgById = new Map();
    for (const r of this.db.prepare(`
      SELECT id, conversation_id, status, updated_at
      FROM cg_runs
      ORDER BY updated_at DESC
    `).all()) {
      if (!cgById.has(r.id)) cgById.set(r.id, r);
      if (r.conversation_id && !latestCgByConv.has(r.conversation_id)) latestCgByConv.set(r.conversation_id, r);
    }
    return convRows.map(r => {
      const ns = nodeStats.get(r.id) || { nodeCount: 0, maxNodeUpdatedAt: '' };
      const pendingApprovalId = pendingApprovals.get(r.id) || '';
      const cgA = latestCgByConv.get(r.id) || null;
      const cgB = r.cg_run_id ? (cgById.get(String(r.cg_run_id)) || null) : null;
      let latestCg = cgA;
      if (cgB && (!latestCg || String(cgB.updated_at || '') > String(latestCg.updated_at || ''))) latestCg = cgB;
      const latestCgSig = latestCg ? `${latestCg.id}:${latestCg.status || ''}:${latestCg.updated_at || ''}` : '';
      return {
        id: r.id,
        title: r.title || '',
        cwd: r.cwd || '',
        projectId: r.project_id || '',
        headNodeId: r.head_node_id || '',
        archived: !!r.archived,
        updatedAt: r.updated_at || '',
        nodeCount: ns.nodeCount,
        maxNodeUpdatedAt: ns.maxNodeUpdatedAt,
        pendingApprovalId,
        latestCgSig,
        syncSig: `${r.updated_at || ''}|${r.head_node_id || ''}|${ns.nodeCount}|${ns.maxNodeUpdatedAt}|${r.title || ''}|${r.cwd || ''}|${r.project_id || ''}|${r.owner_id || ''}|${pendingApprovalId}|${latestCgSig}`,
      };
    });
  }

  // ---- Nodes (the branching tree) ----
  _hydrateNode(row) {
    if (!row) return null;
    // Older runs may hold a whole gateway page. Leave the record intact.
    const errorText = providerErrorText(row.error_text) || null;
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
      errorText,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      finishedAt: row.finished_at || null,
      // snake_case aliases for handoff projector convenience
      agent_id: row.agent_id || null,
      model_label: row.model_label || null,
      error_text: errorText,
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
      this.db.prepare('INSERT INTO search_fts (conversation_id, node_id, title, body) VALUES (?, ?, ?, ?)').run(conversationId, nodeId, '', ftsBodyOf(text));
    }

    const node = this.getNode(nodeId);
    if (!silent) this.appendEvent(conversationId, 'node_created', { node, headNodeId: setHead ? nodeId : undefined });
    return node;
  }

  getNode(id) {
    const row = this.db.prepare('SELECT * FROM nodes WHERE id = ?').get(id);
    return this._hydrateNode(row);
  }

  // `liveSeq` (from the coordinator's own snapshots) marks the event as a live
  // snapshot including patches up to that number; `blocksJson` is `blocks`
  // already serialized, to avoid doing it twice for large answers.
  updateNode(id, patch = {}, { emitEvent = true, eventType = 'node_updated', eventDelta = null, liveSeq = null, blocksJson = null } = {}) {
    const cur = this.getNode(id);
    if (!cur) return null;
    // Someone else (an approval answer, a stop button) updates a node that is
    // still streaming: build on its live state, not the slightly older copy in
    // SQLite, so screens never step back to stale text.
    let live = null;
    if (liveSeq == null && patch.blocks === undefined && patch.text === undefined && this._liveNodes.has(id)) {
      live = this._liveSnapshot(id);
      if (live) {
        liveSeq = live.liveSeq;
        blocksJson = null;
      }
    }
    const ts = nowIso();
    const status = patch.status !== undefined ? patch.status : cur.status;
    const text = patch.text !== undefined ? String(patch.text) : (live ? live.text : cur.text);
    const blocks = patch.blocks !== undefined ? patch.blocks : (live ? live.blocks : cur.blocks);
    const usage = patch.usage !== undefined ? patch.usage : (live ? live.usage : cur.usage);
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
      status, text, (patch.blocks !== undefined && typeof blocksJson === 'string') ? blocksJson : JSON.stringify(blocks || []),
      usage ? JSON.stringify(usage) : null,
      handoffReceipt ? JSON.stringify(handoffReceipt) : null,
      nativeBookmark ? JSON.stringify(nativeBookmark) : null,
      errorText, modelId, modelLabel, ts, finishedAt, id
    );
    this.db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(ts, cur.conversationId);

    if (patch.text !== undefined && ['completed', 'incomplete', 'cancelled', 'failed'].includes(status)) {
      this.db.prepare('DELETE FROM search_fts WHERE conversation_id = ? AND node_id = ?').run(cur.conversationId, id);
      if (text.trim()) {
        this.db.prepare('INSERT INTO search_fts (conversation_id, node_id, title, body) VALUES (?, ?, ?, ?)').run(cur.conversationId, id, '', ftsBodyOf(text));
      }
    }

    const updated = this.getNode(id);
    if (updated && updated.status !== 'running' && this._liveActivity.has(id)) {
      this.clearLiveActivity(id);
    }
    if (emitEvent) {
      if (eventDelta) {
        this.appendEvent(cur.conversationId, eventType, { nodeId: id, ...eventDelta });
      } else {
        const eventNode = Number.isInteger(liveSeq) && updated ? { ...updated, liveSeq } : updated;
        this.appendEvent(cur.conversationId, eventType, { node: eventNode });
      }
    }
    return updated;
  }

  getConversationNodes(conversationId) {
    if (!this._stmtGetConvNodes) {
      this._stmtGetConvNodes = this.db.prepare('SELECT * FROM nodes WHERE conversation_id = ? ORDER BY created_at ASC, rowid ASC');
    }
    const rows = this._stmtGetConvNodes.all(conversationId);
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

  getNativeBinding(conversationId, agentId, accountId = 'default', syncedNodeId, { osAccount = null, onlyIfTip = false, excludeFailed = onlyIfTip } = {}) {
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
      if (excludeFailed && n.status === 'failed') return null;
      const bm = n.nativeBookmark || null;
      const bmSessionId = bm && (bm.sessionId || (bm.entryId && bm.sessionPath ? path.basename(bm.sessionPath, '.jsonl') : null));
      if (!bm || !bmSessionId) return null;
      const conv = this.getConversation(conversationId);
      if (osAccount !== null && String((conv && conv.ownerAccount) || '') !== String(osAccount || '')) return null;
      if (onlyIfTip) {
        if (bm.forkOnly) return null;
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
          ...(bm.forkOnly ? { forkOnly: true } : {}),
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
    const rowMeta = safeParse(row.meta_json, {});
    if (excludeFailed) {
      if (rowMeta && rowMeta.failed) return null;
      // Also guard pre-existing failed nodes whose bindings predate `meta.failed`:
      // never silently resume a native session whose last turn failed (it may be
      // poisoned with malformed media or an unrecoverable provider error).
      const targetNode = this.getNode(syncedNodeId);
      if (targetNode && targetNode.status === 'failed') return null;
    }
    if (onlyIfTip) {
      if (rowMeta && rowMeta.forkOnly) {
        // Forked conversations must never mutate their source conversation's
        // native session in place; they fork natively or hand off instead.
        return null;
      }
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
      meta: rowMeta,
      updatedAt: row.updated_at,
    };
  }

  getLatestNativeBinding(conversationId, { agentId = null, osAccount = null, includeForkOnly = false } = {}) {
    const rows = this.db.prepare(`
      SELECT * FROM native_bindings
      WHERE conversation_id = ?
      ORDER BY updated_at DESC, rowid DESC
    `).all(conversationId);
    for (const row of rows) {
      if (agentId && row.agent_id !== agentId) continue;
      if (osAccount !== null && String(row.os_account || '') !== String(osAccount || '')) continue;
      const meta = safeParse(row.meta_json, {});
      if (!includeForkOnly && meta && meta.forkOnly) continue;
      return {
        conversationId: row.conversation_id,
        agentId: row.agent_id,
        accountId: row.account_id,
        osAccount: row.os_account || '',
        syncedNodeId: row.synced_node_id,
        nativeSessionId: row.native_session_id,
        nativeSessionPath: row.native_session_path || null,
        meta,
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
      const m = safeParse(r.meta_json, {});
      if (m && m.forkOnly) continue;
      if (r.native_session_path) out.add(r.native_session_path);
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
      const m = safeParse(b.meta_json, {});
      if (m && m.forkOnly) continue;
      if (b.native_session_path) byPath.set(b.native_session_path, b.conversation_id);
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

  markNativePathSynced(conversationId, sourcePath, mtimeMs) {
    if (!conversationId || !sourcePath) return;
    const ms = Number(mtimeMs || 0);
    if (!Number.isFinite(ms) || ms <= 0) return;
    const conv = this.getConversation(conversationId);
    if (!conv) return;
    const prevMeta = conv.meta || {};
    const prevMtimes = (prevMeta.syncedMtimes && typeof prevMeta.syncedMtimes === 'object')
      ? { ...prevMeta.syncedMtimes }
      : {};
    if (Number(prevMtimes[sourcePath] || 0) >= ms) return;
    prevMtimes[sourcePath] = ms;
    const nextMeta = {
      ...prevMeta,
      syncedMtimes: prevMtimes,
      syncedMtimeMs: Math.max(Number(prevMeta.syncedMtimeMs || 0), ms),
    };
    this.updateConversation(conversationId, { meta: nextMeta });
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
    const mtimeMs = Number(entry.mtimeMs || 0);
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
        syncedMtimeMs: mtimeMs,
        ...(entry.sourcePath && mtimeMs > 0 ? { syncedMtimes: { [entry.sourcePath]: mtimeMs } } : {}),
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
        meta: {
          imported: true,
          altPaths: entry.altPaths || [],
          ...(parsed.meta.headEntryId ? { nativeEntryId: parsed.meta.headEntryId } : {}),
        },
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
    const existingById = new Map(existingNodes.map(n => [n.id, n]));
    const accountId = entry.accountId || (conv.meta && conv.meta.accountId) || (parsed.meta && parsed.meta.accountId) || 'default';
    const parsedSessionId = (parsed.meta && parsed.meta.sessionId) || null;
    const shortModel = id => {
      const s = String(id || '').trim();
      const slash = s.indexOf('/');
      return slash > 0 ? s.slice(slash + 1) : s;
    };
    const isSyntheticCarriedOver = m => String((m && m.modelId) || '').trim() === 'chattering/carried-over';
    const bindingRows = this.db.prepare(`
      SELECT * FROM native_bindings
      WHERE conversation_id = ? AND agent_id = ?
      ORDER BY updated_at DESC, rowid DESC
    `).all(conversationId, entry.harness);
    const sessionBindings = bindingRows.filter(r => {
      if (entry.sourcePath && r.native_session_path && r.native_session_path === entry.sourcePath) return true;
      if (parsedSessionId && r.native_session_id && r.native_session_id === parsedSessionId) return true;
      return false;
    });

    let added = 0;
    let headNodeId = conv.headNodeId || null;

    if (parsed.isTree && Array.isArray(parsed.nodes)) {
      // Build native entryId -> notebook nodeId map, prioritizing bookmarks/bindings from this session.
      const idMap = new Map();
      for (const n of existingNodes) {
        const bm = n.nativeBookmark;
        if (!bm || !bm.entryId) continue;
        const sameSession =
          (entry.sourcePath && bm.sessionPath && bm.sessionPath === entry.sourcePath)
          || (parsedSessionId && bm.sessionId && bm.sessionId === parsedSessionId);
        if (sameSession) idMap.set(bm.entryId, n.id);
      }
      for (const b of sessionBindings) {
        const bm = safeParse(b.meta_json, {});
        if (bm && bm.nativeEntryId && !idMap.has(bm.nativeEntryId) && existingById.has(b.synced_node_id)) {
          idMap.set(bm.nativeEntryId, b.synced_node_id);
        }
      }
      for (const n of existingNodes) {
        const bm = n.nativeBookmark;
        if (bm && bm.entryId && !idMap.has(bm.entryId)) {
          idMap.set(bm.entryId, n.id);
        }
      }

      // Any entry that is an ancestor of (or equal to) a known synced entryId in this session
      // is already represented in MasterNotebook — including intermediate multi-step tool-call
      // entries and seeded `chattering/carried-over` handoff prefixes written by v2 itself.
      const parsedById = new Map();
      for (const m of parsed.nodes) {
        if (m && m.entryId) parsedById.set(m.entryId, m);
      }
      const alreadySynced = new Set();
      for (const [knownEntryId, nbNodeId] of [...idMap.entries()]) {
        if (!parsedById.has(knownEntryId)) continue;
        let cur = knownEntryId;
        let mappedUserForAssistant = false;
        const nbNode = existingById.get(nbNodeId);
        while (cur && parsedById.has(cur) && !alreadySynced.has(cur)) {
          alreadySynced.add(cur);
          const rec = parsedById.get(cur);
          if (!mappedUserForAssistant && cur !== knownEntryId && rec && rec.role === 'user'
            && nbNode && nbNode.kind === 'assistant' && nbNode.parentId) {
            const pNode = existingById.get(nbNode.parentId);
            if (pNode && pNode.kind === 'user' && !idMap.has(cur)) {
              idMap.set(cur, pNode.id);
            }
            mappedUserForAssistant = true;
          }
          cur = (rec && rec.parentEntryId) || null;
        }
      }

      const latestSessionNodeId = sessionBindings.length && existingById.has(sessionBindings[0].synced_node_id)
        ? sessionBindings[0].synced_node_id
        : headNodeId;
      const activePath = latestSessionNodeId ? this.getPathToNode(conversationId, latestSessionNodeId) : existingNodes;
      let pathCursor = 0;
      let attachParentId = latestSessionNodeId || headNodeId || null;
      for (const m of parsed.nodes) {
        if (m.entryId && alreadySynced.has(m.entryId)) {
          const matchedId = idMap.get(m.entryId);
          if (matchedId) {
            const idx = activePath.findIndex(x => x.id === matchedId);
            if (idx >= 0) pathCursor = Math.max(pathCursor, idx + 1);
            attachParentId = matchedId;
          }
          continue;
        }
        if (isSyntheticCarriedOver(m)) {
          continue;
        }
        const expectedKind = m.role === 'user' ? 'user' : 'assistant';
        const mClean = String(m.text || '').trim();
        let matchedExisting = null;
        if (mClean) {
          for (let i = pathCursor; i < activePath.length; i++) {
            const cand = activePath[i];
            if (cand.kind === expectedKind && String(cand.text || '').trim() === mClean) {
              matchedExisting = cand;
              pathCursor = i + 1;
              break;
            }
          }
        }
        if (matchedExisting) {
          if (m.entryId) idMap.set(m.entryId, matchedExisting.id);
          attachParentId = matchedExisting.id;
          continue;
        }
        const mappedParent = (m.parentEntryId && idMap.get(m.parentEntryId)) || attachParentId || headNodeId || null;
        const node = this.createNode({
          conversationId,
          parentId: mappedParent,
          kind: expectedKind,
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
            ? { sessionId: parsedSessionId || path.basename(entry.sourcePath || '', '.jsonl') || null, entryId: m.entryId, sessionPath: entry.sourcePath }
            : null,
          setHead: true,
        });
        if (m.entryId) idMap.set(m.entryId, node.id);
        attachParentId = node.id;
        headNodeId = node.id;
        added++;
      }
    } else if (Array.isArray(parsed.messages) && parsed.messages.length) {
      const latestSessionNodeId = sessionBindings.length && existingById.has(sessionBindings[0].synced_node_id)
        ? sessionBindings[0].synced_node_id
        : headNodeId;
      const basePath = latestSessionNodeId ? this.getPathToNode(conversationId, latestSessionNodeId) : existingNodes;
      let maxNativeIdx = -1;
      for (const n of existingNodes) {
        const bm = n.nativeBookmark;
        if (!bm || !Number.isInteger(bm.nativeIdx)) continue;
        const sameSession =
          (entry.sourcePath && bm.sessionPath && bm.sessionPath === entry.sourcePath)
          || (parsedSessionId && bm.sessionId && bm.sessionId === parsedSessionId);
        if (sameSession && bm.nativeIdx > maxNativeIdx) maxNativeIdx = bm.nativeIdx;
      }
      // Match prefix of parsed.messages against basePath nodes so only truly new tail messages are appended.
      let pIdx = 0;
      let aIdx = 0;
      while (pIdx < parsed.messages.length && aIdx < basePath.length) {
        const pm = parsed.messages[pIdx];
        const an = basePath[aIdx];
        const expectedKind = pm.role === 'user' ? 'user' : 'assistant';
        if (an.kind === expectedKind) {
          pIdx++;
          aIdx++;
        } else {
          aIdx++;
        }
      }
      if (maxNativeIdx + 1 > pIdx) pIdx = maxNativeIdx + 1;

      let attachParentId = latestSessionNodeId || headNodeId || null;
      for (; pIdx < parsed.messages.length; pIdx++) {
        const m = parsed.messages[pIdx];
        if (isSyntheticCarriedOver(m)) continue;
        const expectedKind = m.role === 'user' ? 'user' : 'assistant';
        const lastNode = attachParentId ? this.getNode(attachParentId) : null;
        if (lastNode && lastNode.kind === expectedKind && String(lastNode.text || '').trim() === String(m.text || '').trim()) {
          continue;
        }
        const node = this.createNode({
          conversationId,
          parentId: attachParentId,
          kind: expectedKind,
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
          nativeBookmark: { nativeIdx: pIdx, sessionId: parsedSessionId, sessionPath: entry.sourcePath },
          setHead: true,
        });
        attachParentId = node.id;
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
        meta: {
          syncedDelta: true,
          altPaths: entry.altPaths || [],
          ...(parsed.meta.headEntryId ? { nativeEntryId: parsed.meta.headEntryId } : {}),
        },
      });
    }
    if (entry.mtimeMs) {
      const freshConv = this.getConversation(conversationId) || conv;
      const prevMeta = freshConv.meta || {};
      const nextMtimes = (prevMeta.syncedMtimes && typeof prevMeta.syncedMtimes === 'object')
        ? { ...prevMeta.syncedMtimes }
        : {};
      if (entry.sourcePath) nextMtimes[entry.sourcePath] = Number(entry.mtimeMs);
      const nextMeta = {
        ...prevMeta,
        syncedMtimeMs: Math.max(Number(prevMeta.syncedMtimeMs || 0), Number(entry.mtimeMs)),
        syncedMtimes: nextMtimes,
      };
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

  // ---- Universal Cross-Harness Delegations (inter-conversation graph) ----
  _hydrateDelegation(row) {
    if (!row) return null;
    return {
      id: row.id,
      rootConversationId: row.root_conversation_id,
      parentConversationId: row.parent_conversation_id,
      parentNodeId: row.parent_node_id || null,
      parentToolCallId: row.parent_tool_call_id || null,
      parentDelegationId: row.parent_delegation_id || null,
      childConversationId: row.child_conversation_id,
      childNodeId: row.child_node_id || null,
      depth: Number(row.depth || 1),
      title: row.title,
      role: row.role || '',
      prompt: row.prompt || '',
      parentAgentId: row.parent_agent_id || '',
      agentId: row.agent_id,
      accountId: row.account_id || 'default',
      modelId: row.model_id || null,
      modelLabel: row.model_label || null,
      effort: row.effort || 'normal',
      accessMode: row.access_mode || 'full',
      cwd: row.cwd || '',
      status: row.status || 'running',
      review: row.review || 'unreviewed',
      reviewNote: row.review_note || null,
      paused: !!row.paused,
      cancelRequested: !!row.cancel_requested,
      resultSummary: row.result_summary || null,
      errorText: providerErrorText(row.error_text) || null,
      meta: safeParse(row.meta_json, {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      finishedAt: row.finished_at || null,
    };
  }

  _emitDelegationEvent(type, delegation, { progressOnly = false } = {}) {
    if (!delegation) return;
    const targets = new Set([
      delegation.rootConversationId,
      delegation.parentConversationId,
      delegation.childConversationId,
    ].filter(Boolean));
    // Omit multi-KB `prompt` on `delegation_updated` events — it is immutable in the
    // `delegations` table and already sent on `delegation_created`.
    let eventDelegation = delegation;
    if (type === 'delegation_updated') {
      const { prompt: _omitPrompt, ...slim } = delegation;
      eventDelegation = slim;
    }
    const payload = progressOnly
      ? { delegation: eventDelegation, progressOnly: true }
      : { delegation: eventDelegation };
    for (const cid of targets) {
      this.appendEvent(cid, type, payload);
    }
  }

  createDelegation({
    id = null,
    rootConversationId,
    parentConversationId,
    parentNodeId = null,
    parentToolCallId = null,
    parentDelegationId = null,
    childConversationId,
    childNodeId = null,
    depth = 1,
    title,
    role = '',
    prompt = '',
    parentAgentId = '',
    agentId,
    accountId = 'default',
    modelId = null,
    modelLabel = null,
    effort = 'normal',
    accessMode = 'full',
    cwd = '',
    status = 'running',
    meta = {},
  }) {
    const delId = id || makeId('del');
    const ts = nowIso();
    this.db.prepare(`
      INSERT INTO delegations (
        id, root_conversation_id, parent_conversation_id, parent_node_id, parent_tool_call_id,
        parent_delegation_id, child_conversation_id, child_node_id, depth,
        title, role, prompt, parent_agent_id, agent_id, account_id, model_id, model_label,
        effort, access_mode, cwd, status, review, review_note, paused, cancel_requested,
        result_summary, error_text, meta_json, created_at, updated_at, finished_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unreviewed', NULL, 0, 0, NULL, NULL, ?, ?, ?, NULL)
    `).run(
      delId,
      rootConversationId,
      parentConversationId,
      parentNodeId || null,
      parentToolCallId || null,
      parentDelegationId || null,
      childConversationId,
      childNodeId || null,
      Math.max(1, Number(depth) || 1),
      String(title || 'Delegated task').slice(0, 200),
      String(role || '').slice(0, 120),
      String(prompt || ''),
      String(parentAgentId || ''),
      String(agentId || ''),
      String(accountId || 'default'),
      modelId || null,
      modelLabel || null,
      String(effort || 'normal'),
      String(accessMode || 'full'),
      String(cwd || ''),
      String(status || 'running'),
      JSON.stringify(meta || {}),
      ts,
      ts
    );
    const created = this.getDelegation(delId);
    this._emitDelegationEvent('delegation_created', created);
    return created;
  }

  getDelegation(id) {
    const row = this.db.prepare('SELECT * FROM delegations WHERE id = ?').get(id);
    return this._hydrateDelegation(row);
  }

  getDelegationByChild(childConversationId) {
    const row = this.db.prepare('SELECT * FROM delegations WHERE child_conversation_id = ?').get(childConversationId);
    return this._hydrateDelegation(row);
  }

  updateDelegation(id, patch = {}, { emitEvent = true, progressOnly = false } = {}) {
    const cur = this.getDelegation(id);
    if (!cur) return null;
    const ts = nowIso();
    const childNodeId = patch.childNodeId !== undefined ? patch.childNodeId : cur.childNodeId;
    const modelId = patch.modelId !== undefined ? patch.modelId : cur.modelId;
    const modelLabel = patch.modelLabel !== undefined ? patch.modelLabel : cur.modelLabel;
    const status = patch.status !== undefined ? patch.status : cur.status;
    const review = patch.review !== undefined ? patch.review : cur.review;
    const reviewNote = patch.reviewNote !== undefined ? patch.reviewNote : cur.reviewNote;
    const paused = patch.paused !== undefined ? (patch.paused ? 1 : 0) : (cur.paused ? 1 : 0);
    const cancelRequested = patch.cancelRequested !== undefined ? (patch.cancelRequested ? 1 : 0) : (cur.cancelRequested ? 1 : 0);
    const resultSummary = patch.resultSummary !== undefined ? patch.resultSummary : cur.resultSummary;
    const errorText = patch.errorText !== undefined ? patch.errorText : cur.errorText;
    const meta = patch.meta !== undefined ? { ...cur.meta, ...patch.meta } : cur.meta;
    const isTerminal = ['completed', 'failed', 'cancelled', 'incomplete'].includes(status);
    const finishedAt = patch.finishedAt !== undefined
      ? patch.finishedAt
      : (isTerminal ? (cur.finishedAt || ts) : (status === 'running' ? null : cur.finishedAt));

    this.db.prepare(`
      UPDATE delegations SET
        child_node_id = ?, model_id = ?, model_label = ?, status = ?,
        review = ?, review_note = ?, paused = ?, cancel_requested = ?,
        result_summary = ?, error_text = ?, meta_json = ?, updated_at = ?, finished_at = ?
      WHERE id = ?
    `).run(
      childNodeId, modelId, modelLabel, status,
      review, reviewNote, paused, cancelRequested,
      resultSummary, errorText, JSON.stringify(meta), ts, finishedAt, id
    );
    const updated = this.getDelegation(id);
    if (emitEvent) this._emitDelegationEvent('delegation_updated', updated, { progressOnly });
    return updated;
  }

  listDelegationsForRoot(rootConversationId) {
    const rows = this.db.prepare(
      'SELECT * FROM delegations WHERE root_conversation_id = ? ORDER BY depth ASC, created_at ASC, rowid ASC'
    ).all(rootConversationId);
    return rows.map(r => this._hydrateDelegation(r));
  }

  listDelegationsForParent(parentConversationId) {
    const rows = this.db.prepare(
      'SELECT * FROM delegations WHERE parent_conversation_id = ? ORDER BY created_at ASC, rowid ASC'
    ).all(parentConversationId);
    return rows.map(r => this._hydrateDelegation(r));
  }

  getDelegationAncestors(convIdOrDelegationId) {
    let cur = this.getDelegation(convIdOrDelegationId) || this.getDelegationByChild(convIdOrDelegationId);
    const chain = [];
    const seen = new Set();
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      chain.push(cur);
      cur = cur.parentDelegationId
        ? this.getDelegation(cur.parentDelegationId)
        : this.getDelegationByChild(cur.parentConversationId);
    }
    chain.reverse();
    return chain;
  }

  getDelegationDescendantIds(delegationId) {
    const seed = this.getDelegation(delegationId);
    if (!seed) return [];
    const all = this.listDelegationsForRoot(seed.rootConversationId);
    const byParentDel = new Map();
    const byParentConv = new Map();
    for (const d of all) {
      if (d.parentDelegationId) {
        if (!byParentDel.has(d.parentDelegationId)) byParentDel.set(d.parentDelegationId, []);
        byParentDel.get(d.parentDelegationId).push(d);
      }
      if (!byParentConv.has(d.parentConversationId)) byParentConv.set(d.parentConversationId, []);
      byParentConv.get(d.parentConversationId).push(d);
    }
    const out = [];
    const seen = new Set([seed.id]);
    const queue = [seed];
    while (queue.length) {
      const cur = queue.shift();
      const kids = [
        ...(byParentDel.get(cur.id) || []),
        ...(byParentConv.get(cur.childConversationId) || []),
      ];
      for (const k of kids) {
        if (seen.has(k.id)) continue;
        seen.add(k.id);
        out.push(k.id);
        queue.push(k);
      }
    }
    return out;
  }

  isDelegationGateBlocked(conversationId) {
    const ancestors = this.getDelegationAncestors(conversationId);
    for (const a of ancestors) {
      if (a.cancelRequested) return { blocked: true, reason: 'cancelled', by: a };
      if (a.paused) return { blocked: true, reason: 'paused', by: a };
    }
    return { blocked: false, reason: null, by: null };
  }

  _enrichDelegationStats(d) {
    const nodes = this.getConversationNodes(d.childConversationId);
    const approvals = this.listApprovals(d.childConversationId);
    const pendingApprovals = approvals.filter(a => a && a.state === 'pending');
    let toolCount = 0;
    let thinkingChars = 0;
    let totalOutputChars = 0;
    const filesTouched = new Set();
    const recentSteps = [];
    let latestSnippet = '';
    let lastAsst = null;
    let lastActivityAt = d.updatedAt || d.createdAt || null;
    let contextTokens = 0;
    let outputTokens = 0;
    let totalCost = 0;

    for (const n of nodes) {
      if (!n) continue;
      const nTs = n.updatedAt || n.finishedAt || n.createdAt || null;
      if (nTs && (!lastActivityAt || nTs > lastActivityAt)) lastActivityAt = nTs;
      if (n.kind !== 'assistant' && n.kind !== 'merge') continue;
      lastAsst = n;
      const nText = String(n.text || '');
      totalOutputChars += nText.length;
      if (nText.trim()) latestSnippet = nText.trim();
      if (n.usage && typeof n.usage === 'object') {
        const ctxTok = Number(n.usage.contextTokens || n.usage.input || 0);
        if (ctxTok > contextTokens) contextTokens = ctxTok;
        outputTokens += Number(n.usage.output || 0);
        const c = typeof n.usage.cost === 'number' ? n.usage.cost : Number((n.usage.cost && n.usage.cost.total) || 0);
        if (Number.isFinite(c) && c > 0) totalCost += c;
      }
      for (const b of (Array.isArray(n.blocks) ? n.blocks : [])) {
        if (!b) continue;
        if (b.kind === 'thinking' && b.text) thinkingChars += b.text.length;
        if (b.kind === 'tool') {
          toolCount++;
          const nm = String(b.name || 'tool').replace(/^mcp__chattering__/, '');
          const sum = b.summary ? `${nm}: ${b.summary}` : nm;
          recentSteps.push({
            name: nm,
            summary: String(b.summary || '').slice(0, 120),
            done: !!b.done,
            isError: !!b.isError,
          });
          const a = b.args && typeof b.args === 'object' ? b.args : {};
          const lower = nm.toLowerCase();
          if (['write', 'write_file', 'edit', 'edit_file', 'replace', 'create_file', 'write_to_file', 'apply_patch', 'multi_edit'].includes(lower)) {
            const fp = a.path || a.Path || a.file_path || a.TargetFile || a.AbsolutePath;
            if (typeof fp === 'string' && fp.trim()) filesTouched.add(fp.trim());
            if (Array.isArray(a.changes)) {
              for (const ch of a.changes) if (ch && typeof ch.path === 'string' && ch.path.trim()) filesTouched.add(ch.path.trim());
            }
          }
          if (!latestSnippet && sum) latestSnippet = sum;
        }
      }
    }

    const lastAsstText = lastAsst ? String(lastAsst.text || '').trim() : '';
    const outputChars = lastAsst ? String(lastAsst.text || '').length : 0;
    let latestTail = '';
    if (lastAsstText) {
      if (lastAsstText.length <= 420) {
        latestTail = lastAsstText;
      } else {
        let tailSlice = lastAsstText.slice(-420);
        const nl = tailSlice.indexOf('\n');
        if (nl >= 0 && nl < 80) tailSlice = tailSlice.slice(nl + 1);
        latestTail = '…' + tailSlice.trimStart();
      }
    }
    let activeTool = null;
    if (lastAsst && lastAsst.status === 'running' && Array.isArray(lastAsst.blocks)) {
      for (let i = lastAsst.blocks.length - 1; i >= 0; i--) {
        const b = lastAsst.blocks[i];
        if (b && b.kind === 'tool' && !b.done) {
          activeTool = {
            name: String(b.name || 'tool').replace(/^mcp__chattering__/, ''),
            summary: String(b.summary || '').slice(0, 140),
          };
          break;
        }
      }
    }

    const computedSnippet = (d.status === 'running' && lastAsstText.length > 220)
      ? ('…' + lastAsstText.slice(-219)).replace(/\s+/g, ' ').trim()
      : String(d.resultSummary || latestSnippet || '').replace(/\s+/g, ' ').trim().slice(0, 220);

    return {
      ...d,
      stats: {
        turnCount: nodes.filter(n => n && n.kind === 'user').length,
        nodeCount: nodes.length,
        toolCount,
        thinkingChars,
        outputChars,
        totalOutputChars,
        lastActivityAt,
        activeTool,
        latestTail,
        filesTouched: [...filesTouched].slice(0, 40),
        filesTouchedCount: filesTouched.size,
        recentSteps: recentSteps.slice(-8),
        pendingApprovals: pendingApprovals.map(a => ({
          id: a.id,
          kind: a.kind,
          subject: a.subject,
          nodeId: a.nodeId,
        })),
        pendingApprovalCount: pendingApprovals.length,
        contextTokens,
        outputTokens,
        totalCost,
        latestSnippet: computedSnippet,
      },
    };
  }

  getDelegationGraphForConversation(conversationId) {
    if (!conversationId) return null;
    const asChild = this.getDelegationByChild(conversationId);
    const rootId = asChild ? asChild.rootConversationId : conversationId;
    const all = this.listDelegationsForRoot(rootId);
    if (!all.length) return null;
    const rootConv = this.getConversation(rootId);
    const enriched = all.map(d => this._enrichDelegationStats(d));
    const breadcrumbs = [];
    if (rootConv) {
      breadcrumbs.push({
        conversationId: rootConv.id,
        title: rootConv.title,
        isRoot: true,
        delegationId: null,
        agentId: null,
      });
    }
    if (asChild) {
      for (const anc of this.getDelegationAncestors(asChild.id)) {
        breadcrumbs.push({
          conversationId: anc.childConversationId,
          title: anc.title,
          isRoot: false,
          delegationId: anc.id,
          parentNodeId: anc.parentNodeId,
          agentId: anc.agentId,
          modelLabel: anc.modelLabel || anc.modelId || anc.agentId,
          role: anc.role,
          status: anc.status,
        });
      }
    }
    let running = 0;
    let waitingApproval = 0;
    let completed = 0;
    let failed = 0;
    let cancelled = 0;
    let unreviewed = 0;
    let totalOutputTokens = 0;
    let totalTools = 0;
    const harnesses = new Set();
    for (const d of enriched) {
      if (d.agentId) harnesses.add(d.agentId);
      if (d.status === 'running') running++;
      else if (d.status === 'waiting_approval') waitingApproval++;
      else if (d.status === 'completed') {
        completed++;
        if (d.review === 'unreviewed') unreviewed++;
      } else if (d.status === 'failed' || d.status === 'incomplete') failed++;
      else if (d.status === 'cancelled') cancelled++;
      totalOutputTokens += Number((d.stats && d.stats.outputTokens) || 0);
      totalTools += Number((d.stats && d.stats.toolCount) || 0);
    }
    const rootNodes = rootConv ? this.getConversationNodes(rootConv.id) : [];
    const rootLastAsst = [...rootNodes].reverse().find(n => n && (n.kind === 'assistant' || n.kind === 'merge'));
    const rootActive = rootNodes.some(n => n && (n.status === 'running' || n.status === 'waiting_approval'));
    return {
      rootConversationId: rootId,
      rootConversation: rootConv ? {
        id: rootConv.id,
        title: rootConv.title,
        cwd: rootConv.cwd,
        projectId: rootConv.projectId,
        agentId: (rootLastAsst && rootLastAsst.agentId) || '',
        modelLabel: (rootLastAsst && (rootLastAsst.modelLabel || rootLastAsst.modelId)) || '',
        active: rootActive,
        nodeCount: rootNodes.length,
      } : null,
      currentConversationId: conversationId,
      currentDelegation: asChild ? enriched.find(d => d.id === asChild.id) || asChild : null,
      breadcrumbs,
      delegations: enriched,
      summary: {
        total: enriched.length,
        running,
        waitingApproval,
        live: running + waitingApproval,
        completed,
        failed,
        cancelled,
        unreviewed,
        totalTools,
        totalOutputTokens,
        harnesses: [...harnesses],
      },
    };
  }

  findConversationByNativeSession({ sessionId = null, sessionPath = null } = {}) {
    if (sessionId) {
      const row = this.db.prepare(
        'SELECT conversation_id FROM native_bindings WHERE native_session_id = ? ORDER BY updated_at DESC LIMIT 1'
      ).get(String(sessionId));
      if (row && row.conversation_id) return this.getConversation(row.conversation_id);
    }
    if (sessionPath) {
      const row = this.db.prepare(
        'SELECT conversation_id FROM native_bindings WHERE native_session_path = ? ORDER BY updated_at DESC LIMIT 1'
      ).get(String(sessionPath));
      if (row && row.conversation_id) return this.getConversation(row.conversation_id);
      const byKey = this.db.prepare(
        'SELECT * FROM conversations WHERE source_key LIKE ? ORDER BY updated_at DESC LIMIT 1'
      ).get(`%:${sessionPath}`);
      if (byKey) return this._hydrateConversation(byKey);
    }
    return null;
  }

  // ---- Universal Goals & Cross-Pollinating Autoresearch ----
  _hydrateGoal(row) {
    if (!row) return null;
    return {
      id: row.id,
      conversationId: row.conversation_id,
      objective: row.objective,
      mode: row.mode || 'goal',
      strategy: row.strategy || 'cross_pollinate',
      status: row.status || 'active',
      metricName: row.metric_name || '',
      metricDirection: row.metric_direction || 'maximize',
      metricRegex: row.metric_regex || '',
      metricTarget: row.metric_target != null ? Number(row.metric_target) : null,
      verifyCmd: row.verify_cmd || '',
      verifyTimeoutSec: Number(row.verify_timeout_sec || 120),
      roster: safeParse(row.roster_json, []),
      judge: safeParse(row.judge_json, null),
      accessMode: row.access_mode || 'full',
      maxRounds: Number(row.max_rounds || 12),
      maxTokens: row.max_tokens != null ? Number(row.max_tokens) : null,
      maxMinutes: row.max_minutes != null ? Number(row.max_minutes) : null,
      plateauRounds: Number(row.plateau_rounds || 0),
      autoApply: !!row.auto_apply,
      currentRound: Number(row.current_round || 0),
      noImproveRounds: Number(row.no_improve_rounds || 0),
      blockedStreak: Number(row.blocked_streak || 0),
      percentComplete: Number(row.percent_complete || 0),
      currentWork: row.current_work || '',
      nextWork: row.next_work || '',
      bestAttemptId: row.best_attempt_id || null,
      bestMetric: row.best_metric != null ? Number(row.best_metric) : null,
      championCommit: row.champion_commit || null,
      championBranch: row.champion_branch || null,
      championWorktree: row.champion_worktree || null,
      baseCommit: row.base_commit || null,
      tokensUsed: Number(row.tokens_used || 0),
      timeUsedSeconds: Number(row.time_used_seconds || 0),
      activeSeatIndex: Number(row.active_seat_index || 0),
      waitUntilMs: row.wait_until_ms != null ? Number(row.wait_until_ms) : null,
      lastDigest: row.last_digest || '',
      errorText: providerErrorText(row.error_text) || null,
      meta: safeParse(row.meta_json, {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      finishedAt: row.finished_at || null,
    };
  }

  _hydrateGoalAttempt(row) {
    if (!row) return null;
    return {
      id: row.id,
      goalId: row.goal_id,
      conversationId: row.conversation_id,
      roundNum: Number(row.round_num || 1),
      seatIndex: Number(row.seat_index || 0),
      kind: row.kind || 'candidate',
      delegationId: row.delegation_id || null,
      childConversationId: row.child_conversation_id || null,
      agentId: row.agent_id,
      accountId: row.account_id || 'default',
      modelId: row.model_id || null,
      modelLabel: row.model_label || null,
      effort: row.effort || 'normal',
      parentAttemptIds: safeParse(row.parent_attempt_ids_json, []),
      worktreePath: row.worktree_path || null,
      branchName: row.branch_name || null,
      baseCommit: row.base_commit || null,
      headCommit: row.head_commit || null,
      status: row.status || 'running',
      passed: row.passed == null ? null : Boolean(row.passed),
      metricValue: row.metric_value != null ? Number(row.metric_value) : null,
      judgeScore: row.judge_score != null ? Number(row.judge_score) : null,
      judgeVerdict: row.judge_verdict || null,
      judgeNotes: row.judge_notes || null,
      hypothesis: row.hypothesis || '',
      keyInsight: row.key_insight || '',
      verifyExitCode: row.verify_exit_code != null ? Number(row.verify_exit_code) : null,
      verifyOutput: row.verify_output || null,
      diffStat: row.diff_stat || null,
      diffPreview: row.diff_preview || null,
      summary: row.summary || null,
      errorText: providerErrorText(row.error_text) || null,
      tokensUsed: Number(row.tokens_used || 0),
      durationSec: Number(row.duration_sec || 0),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      finishedAt: row.finished_at || null,
    };
  }

  createGoal({
    id = null,
    conversationId,
    objective,
    mode = 'goal',
    strategy = 'cross_pollinate',
    status = 'active',
    metricName = '',
    metricDirection = 'maximize',
    metricRegex = '',
    metricTarget = null,
    verifyCmd = '',
    verifyTimeoutSec = 120,
    roster = [],
    judge = null,
    accessMode = 'full',
    maxRounds = 12,
    maxTokens = null,
    maxMinutes = null,
    plateauRounds = 0,
    autoApply = false,
    baseCommit = null,
    meta = {},
  }) {
    const goalId = id || makeId('goal');
    const ts = nowIso();
    // Replace any existing goal on this conversation cleanly
    this.db.prepare('DELETE FROM goals WHERE conversation_id = ?').run(conversationId);
    this.db.prepare(`
      INSERT INTO goals (
        id, conversation_id, objective, mode, strategy, status,
        metric_name, metric_direction, metric_regex, metric_target,
        verify_cmd, verify_timeout_sec, roster_json, judge_json, access_mode,
        max_rounds, max_tokens, max_minutes, plateau_rounds, auto_apply,
        base_commit, meta_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      goalId,
      conversationId,
      String(objective || '').trim(),
      mode === 'autoresearch' ? 'autoresearch' : 'goal',
      ['failover', 'compete', 'cross_pollinate'].includes(strategy) ? strategy : 'cross_pollinate',
      String(status || 'active'),
      String(metricName || '').slice(0, 80),
      metricDirection === 'minimize' ? 'minimize' : 'maximize',
      String(metricRegex || '').slice(0, 300),
      metricTarget != null && Number.isFinite(Number(metricTarget)) ? Number(metricTarget) : null,
      String(verifyCmd || '').slice(0, 2000),
      Math.max(5, Math.min(3600, Number(verifyTimeoutSec) || 120)),
      JSON.stringify(Array.isArray(roster) ? roster : []),
      judge ? JSON.stringify(judge) : null,
      String(accessMode || 'full'),
      Math.max(1, Math.min(200, Number(maxRounds) || 12)),
      maxTokens != null && Number(maxTokens) > 0 ? Math.round(Number(maxTokens)) : null,
      maxMinutes != null && Number(maxMinutes) > 0 ? Math.round(Number(maxMinutes)) : null,
      Math.max(0, Math.min(50, Number(plateauRounds) || 0)),
      autoApply ? 1 : 0,
      baseCommit || null,
      JSON.stringify(meta || {}),
      ts,
      ts
    );
    const created = this.getGoal(goalId);
    this.appendEvent(conversationId, 'goal_updated', { goal: created, attempts: [] });
    return created;
  }

  getGoal(id) {
    const row = this.db.prepare('SELECT * FROM goals WHERE id = ?').get(id);
    return this._hydrateGoal(row);
  }

  getGoalByConversation(conversationId) {
    if (!conversationId) return null;
    const direct = this.db.prepare('SELECT * FROM goals WHERE conversation_id = ?').get(conversationId);
    if (direct) return this._hydrateGoal(direct);
    const byAttempt = this.db.prepare(
      'SELECT g.* FROM goal_attempts a JOIN goals g ON g.id = a.goal_id WHERE a.child_conversation_id = ? ORDER BY a.created_at DESC LIMIT 1'
    ).get(conversationId);
    return this._hydrateGoal(byAttempt);
  }

  getDirectGoalForConversation(conversationId) {
    if (!conversationId) return null;
    const row = this.db.prepare('SELECT * FROM goals WHERE conversation_id = ?').get(conversationId);
    return this._hydrateGoal(row);
  }

  updateGoal(id, patch = {}, { emitEvent = true } = {}) {
    const cur = this.getGoal(id);
    if (!cur) return null;
    const ts = nowIso();
    const status = patch.status !== undefined ? String(patch.status) : cur.status;
    const isTerminal = ['achieved', 'failed', 'cancelled', 'budget_limited'].includes(status);
    const finishedAt = patch.finishedAt !== undefined
      ? patch.finishedAt
      : (isTerminal ? (cur.finishedAt || ts) : (status === 'active' ? null : cur.finishedAt));
    const meta = patch.meta !== undefined ? { ...cur.meta, ...patch.meta } : cur.meta;
    this.db.prepare(`
      UPDATE goals SET
        objective = ?, mode = ?, strategy = ?, status = ?,
        metric_name = ?, metric_direction = ?, metric_regex = ?, metric_target = ?,
        verify_cmd = ?, verify_timeout_sec = ?, roster_json = ?, judge_json = ?,
        access_mode = ?, max_rounds = ?, max_tokens = ?, max_minutes = ?, plateau_rounds = ?, auto_apply = ?,
        current_round = ?, no_improve_rounds = ?, blocked_streak = ?,
        percent_complete = ?, current_work = ?, next_work = ?,
        best_attempt_id = ?, best_metric = ?, champion_commit = ?, champion_branch = ?, champion_worktree = ?, base_commit = ?,
        tokens_used = ?, time_used_seconds = ?, active_seat_index = ?, wait_until_ms = ?,
        last_digest = ?, error_text = ?, meta_json = ?, updated_at = ?, finished_at = ?
      WHERE id = ?
    `).run(
      patch.objective !== undefined ? String(patch.objective) : cur.objective,
      patch.mode !== undefined ? String(patch.mode) : cur.mode,
      patch.strategy !== undefined ? String(patch.strategy) : cur.strategy,
      status,
      patch.metricName !== undefined ? String(patch.metricName) : cur.metricName,
      patch.metricDirection !== undefined ? String(patch.metricDirection) : cur.metricDirection,
      patch.metricRegex !== undefined ? String(patch.metricRegex) : cur.metricRegex,
      patch.metricTarget !== undefined ? (patch.metricTarget != null ? Number(patch.metricTarget) : null) : cur.metricTarget,
      patch.verifyCmd !== undefined ? String(patch.verifyCmd) : cur.verifyCmd,
      patch.verifyTimeoutSec !== undefined ? Number(patch.verifyTimeoutSec) : cur.verifyTimeoutSec,
      JSON.stringify(patch.roster !== undefined ? patch.roster : cur.roster),
      (patch.judge !== undefined ? patch.judge : cur.judge) ? JSON.stringify(patch.judge !== undefined ? patch.judge : cur.judge) : null,
      patch.accessMode !== undefined ? String(patch.accessMode) : cur.accessMode,
      patch.maxRounds !== undefined ? Number(patch.maxRounds) : cur.maxRounds,
      patch.maxTokens !== undefined ? (patch.maxTokens != null ? Number(patch.maxTokens) : null) : cur.maxTokens,
      patch.maxMinutes !== undefined ? (patch.maxMinutes != null ? Number(patch.maxMinutes) : null) : cur.maxMinutes,
      patch.plateauRounds !== undefined ? Number(patch.plateauRounds) : cur.plateauRounds,
      (patch.autoApply !== undefined ? patch.autoApply : cur.autoApply) ? 1 : 0,
      patch.currentRound !== undefined ? Number(patch.currentRound) : cur.currentRound,
      patch.noImproveRounds !== undefined ? Number(patch.noImproveRounds) : cur.noImproveRounds,
      patch.blockedStreak !== undefined ? Number(patch.blockedStreak) : cur.blockedStreak,
      patch.percentComplete !== undefined ? Math.max(0, Math.min(100, Math.round(Number(patch.percentComplete) || 0))) : cur.percentComplete,
      patch.currentWork !== undefined ? String(patch.currentWork || '').slice(0, 600) : cur.currentWork,
      patch.nextWork !== undefined ? String(patch.nextWork || '').slice(0, 600) : cur.nextWork,
      patch.bestAttemptId !== undefined ? patch.bestAttemptId : cur.bestAttemptId,
      patch.bestMetric !== undefined ? (patch.bestMetric != null ? Number(patch.bestMetric) : null) : cur.bestMetric,
      patch.championCommit !== undefined ? patch.championCommit : cur.championCommit,
      patch.championBranch !== undefined ? patch.championBranch : cur.championBranch,
      patch.championWorktree !== undefined ? patch.championWorktree : cur.championWorktree,
      patch.baseCommit !== undefined ? patch.baseCommit : cur.baseCommit,
      patch.tokensUsed !== undefined ? Math.max(0, Math.round(Number(patch.tokensUsed) || 0)) : cur.tokensUsed,
      patch.timeUsedSeconds !== undefined ? Math.max(0, Math.round(Number(patch.timeUsedSeconds) || 0)) : cur.timeUsedSeconds,
      patch.activeSeatIndex !== undefined ? Number(patch.activeSeatIndex) : cur.activeSeatIndex,
      patch.waitUntilMs !== undefined ? (patch.waitUntilMs != null ? Number(patch.waitUntilMs) : null) : cur.waitUntilMs,
      patch.lastDigest !== undefined ? String(patch.lastDigest || '') : cur.lastDigest,
      patch.errorText !== undefined ? patch.errorText : cur.errorText,
      JSON.stringify(meta),
      ts,
      finishedAt,
      id
    );
    const updated = this.getGoal(id);
    if (emitEvent) {
      this.appendEvent(updated.conversationId, 'goal_updated', { goal: updated });
    }
    return updated;
  }

  deleteGoal(id) {
    const cur = this.getGoal(id);
    if (!cur) return false;
    this.db.prepare('DELETE FROM goals WHERE id = ?').run(id);
    this.appendEvent(cur.conversationId, 'goal_cleared', { goalId: id, conversationId: cur.conversationId });
    return true;
  }

  createGoalAttempt({
    id = null,
    goalId,
    conversationId,
    roundNum,
    seatIndex = 0,
    kind = 'candidate',
    delegationId = null,
    childConversationId = null,
    agentId,
    accountId = 'default',
    modelId = null,
    modelLabel = null,
    effort = 'normal',
    parentAttemptIds = [],
    worktreePath = null,
    branchName = null,
    baseCommit = null,
    status = 'running',
    hypothesis = '',
  }) {
    const attId = id || makeId('att');
    const ts = nowIso();
    this.db.prepare(`
      INSERT INTO goal_attempts (
        id, goal_id, conversation_id, round_num, seat_index, kind,
        delegation_id, child_conversation_id, agent_id, account_id, model_id, model_label, effort,
        parent_attempt_ids_json, worktree_path, branch_name, base_commit, status, hypothesis,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      attId,
      goalId,
      conversationId,
      Math.max(1, Number(roundNum) || 1),
      Number(seatIndex || 0),
      String(kind || 'candidate'),
      delegationId || null,
      childConversationId || null,
      String(agentId || ''),
      String(accountId || 'default'),
      modelId || null,
      modelLabel || null,
      String(effort || 'normal'),
      JSON.stringify(Array.isArray(parentAttemptIds) ? parentAttemptIds : []),
      worktreePath || null,
      branchName || null,
      baseCommit || null,
      String(status || 'running'),
      String(hypothesis || '').slice(0, 1000),
      ts,
      ts
    );
    const created = this.getGoalAttempt(attId);
    this.appendEvent(conversationId, 'goal_attempt_updated', { goalId, attempt: created });
    return created;
  }

  getGoalAttempt(id) {
    const row = this.db.prepare('SELECT * FROM goal_attempts WHERE id = ?').get(id);
    return this._hydrateGoalAttempt(row);
  }

  getGoalAttemptByChild(childConversationId) {
    const row = this.db.prepare('SELECT * FROM goal_attempts WHERE child_conversation_id = ? ORDER BY created_at DESC LIMIT 1').get(childConversationId);
    return this._hydrateGoalAttempt(row);
  }

  updateGoalAttempt(id, patch = {}, { emitEvent = true } = {}) {
    const cur = this.getGoalAttempt(id);
    if (!cur) return null;
    const ts = nowIso();
    const status = patch.status !== undefined ? String(patch.status) : cur.status;
    const isTerminal = ['champion', 'improved', 'passed', 'discarded', 'failed', 'cancelled', 'rate_limited'].includes(status);
    const finishedAt = patch.finishedAt !== undefined
      ? patch.finishedAt
      : (isTerminal ? (cur.finishedAt || ts) : cur.finishedAt);
    this.db.prepare(`
      UPDATE goal_attempts SET
        delegation_id = ?, child_conversation_id = ?,
        worktree_path = ?, branch_name = ?, base_commit = ?, head_commit = ?,
        status = ?, passed = ?, metric_value = ?, judge_score = ?, judge_verdict = ?, judge_notes = ?,
        hypothesis = ?, key_insight = ?, verify_exit_code = ?, verify_output = ?,
        diff_stat = ?, diff_preview = ?, summary = ?, error_text = ?,
        tokens_used = ?, duration_sec = ?, updated_at = ?, finished_at = ?
      WHERE id = ?
    `).run(
      patch.delegationId !== undefined ? patch.delegationId : cur.delegationId,
      patch.childConversationId !== undefined ? patch.childConversationId : cur.childConversationId,
      patch.worktreePath !== undefined ? patch.worktreePath : cur.worktreePath,
      patch.branchName !== undefined ? patch.branchName : cur.branchName,
      patch.baseCommit !== undefined ? patch.baseCommit : cur.baseCommit,
      patch.headCommit !== undefined ? patch.headCommit : cur.headCommit,
      status,
      patch.passed !== undefined ? (patch.passed == null ? null : (patch.passed ? 1 : 0)) : (cur.passed == null ? null : (cur.passed ? 1 : 0)),
      patch.metricValue !== undefined ? (patch.metricValue != null && Number.isFinite(Number(patch.metricValue)) ? Number(patch.metricValue) : null) : cur.metricValue,
      patch.judgeScore !== undefined ? (patch.judgeScore != null && Number.isFinite(Number(patch.judgeScore)) ? Number(patch.judgeScore) : null) : cur.judgeScore,
      patch.judgeVerdict !== undefined ? patch.judgeVerdict : cur.judgeVerdict,
      patch.judgeNotes !== undefined ? (patch.judgeNotes ? String(patch.judgeNotes).slice(0, 4000) : null) : cur.judgeNotes,
      patch.hypothesis !== undefined ? String(patch.hypothesis || '').slice(0, 1000) : cur.hypothesis,
      patch.keyInsight !== undefined ? String(patch.keyInsight || '').slice(0, 2000) : cur.keyInsight,
      patch.verifyExitCode !== undefined ? (patch.verifyExitCode != null ? Number(patch.verifyExitCode) : null) : cur.verifyExitCode,
      patch.verifyOutput !== undefined ? (patch.verifyOutput ? String(patch.verifyOutput).slice(0, 16000) : null) : cur.verifyOutput,
      patch.diffStat !== undefined ? (patch.diffStat ? String(patch.diffStat).slice(0, 4000) : null) : cur.diffStat,
      patch.diffPreview !== undefined ? (patch.diffPreview ? String(patch.diffPreview).slice(0, 24000) : null) : cur.diffPreview,
      patch.summary !== undefined ? (patch.summary ? String(patch.summary).slice(0, 6000) : null) : cur.summary,
      patch.errorText !== undefined ? patch.errorText : cur.errorText,
      patch.tokensUsed !== undefined ? Math.max(0, Math.round(Number(patch.tokensUsed) || 0)) : cur.tokensUsed,
      patch.durationSec !== undefined ? Math.max(0, Math.round(Number(patch.durationSec) || 0)) : cur.durationSec,
      ts,
      finishedAt,
      id
    );
    const updated = this.getGoalAttempt(id);
    if (emitEvent) {
      this.appendEvent(updated.conversationId, 'goal_attempt_updated', { goalId: updated.goalId, attempt: updated });
    }
    return updated;
  }

  listGoalAttempts(goalId) {
    const rows = this.db.prepare(
      'SELECT * FROM goal_attempts WHERE goal_id = ? ORDER BY round_num ASC, seat_index ASC, created_at ASC'
    ).all(goalId);
    return rows.map(r => this._hydrateGoalAttempt(r));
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
    const staleDeleg = this.db.prepare("SELECT id FROM delegations WHERE status IN ('running', 'waiting_approval')").all();
    for (const d of staleDeleg) {
      this.updateDelegation(d.id, {
        status: 'incomplete',
        errorText: 'Server restarted while this delegated run was in progress.',
      });
    }
    const staleGoalAtt = this.db.prepare("SELECT id FROM goal_attempts WHERE status IN ('running', 'verifying')").all();
    for (const a of staleGoalAtt) {
      this.updateGoalAttempt(a.id, {
        status: 'failed',
        errorText: 'Interrupted by server restart.',
      });
    }
    const staleGoals = this.db.prepare("SELECT id FROM goals WHERE status IN ('active', 'verifying', 'waiting_reset')").all();
    for (const g of staleGoals) {
      this.updateGoal(g.id, {
        status: 'paused',
        waitUntilMs: null,
        errorText: 'Paused after server restart — resume when ready.',
      });
    }
    const ts = nowIso();
    this.db.prepare(`
      UPDATE cg_runs
      SET status = 'interrupted',
          error_text = COALESCE(error_text, 'Interrupted by server restart — resume to continue from last committed checkpoint.'),
          updated_at = ?
      WHERE status = 'running'
    `).run(ts);
    this.db.prepare(`
      UPDATE cg_nodes
      SET status = 'interrupted',
          error_text = COALESCE(error_text, 'Interrupted by server restart.'),
          updated_at = ?
      WHERE status IN ('running', 'ready')
    `).run(ts);
    return running.length;
  }

  // ---- Step Ribbon Narrations (AI-narrated step stories & diff annotations) ----
  _hydrateStepNarration(row) {
    if (!row) return null;
    const payload = safeParse(row.payload_json, {});
    return {
      nodeId: row.node_id,
      conversationId: row.conversation_id,
      pass: row.pass || 'pass1',
      stepCount: Number(row.step_count || 0),
      fingerprint: row.fingerprint || '',
      status: row.status || 'ready',
      model: row.model || '',
      pass1: payload && payload.pass1 ? payload.pass1 : null,
      pass2: payload && payload.pass2 ? payload.pass2 : null,
      stats: payload && payload.stats ? payload.stats : null,
      error: payload && payload.error ? String(payload.error) : null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  getStepNarration(nodeId) {
    if (!nodeId) return null;
    const row = this.db.prepare('SELECT * FROM step_narrations WHERE node_id = ?').get(String(nodeId));
    return this._hydrateStepNarration(row);
  }

  getStepNarrationsForConversation(conversationId) {
    const out = {};
    if (!conversationId) return out;
    const rows = this.db.prepare('SELECT * FROM step_narrations WHERE conversation_id = ?').all(String(conversationId));
    for (const r of rows) {
      const h = this._hydrateStepNarration(r);
      if (h) out[h.nodeId] = h;
    }
    return out;
  }

  upsertStepNarration({
    nodeId,
    conversationId,
    pass = 'pass1',
    stepCount = 0,
    fingerprint = '',
    status = 'ready',
    model = '',
    pass1 = null,
    pass2 = null,
    stats = null,
    error = null,
  }) {
    if (!nodeId || !conversationId) return null;
    const ts = nowIso();
    const payloadJson = JSON.stringify({
      ...(pass1 ? { pass1 } : {}),
      ...(pass2 ? { pass2 } : {}),
      ...(stats ? { stats } : {}),
      ...(error ? { error: String(error) } : {}),
    });
    this.db.prepare(`
      INSERT INTO step_narrations (node_id, conversation_id, pass, step_count, fingerprint, status, model, payload_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(node_id) DO UPDATE SET
        conversation_id = excluded.conversation_id,
        pass = excluded.pass,
        step_count = excluded.step_count,
        fingerprint = excluded.fingerprint,
        status = excluded.status,
        model = excluded.model,
        payload_json = excluded.payload_json,
        updated_at = excluded.updated_at
    `).run(
      String(nodeId),
      String(conversationId),
      String(pass || 'pass1'),
      Math.max(0, Number(stepCount) || 0),
      String(fingerprint || ''),
      String(status || 'ready'),
      String(model || ''),
      payloadJson,
      ts,
      ts
    );
    return this.getStepNarration(nodeId);
  }

  deleteStepNarration(nodeId) {
    if (!nodeId) return;
    this.db.prepare('DELETE FROM step_narrations WHERE node_id = ?').run(String(nodeId));
  }

  // Full snapshot of a conversation for initial load or resync.
  getConversationSnapshot(conversationId, { externalizeImages = false } = {}) {
    const conversation = this.getConversation(conversationId);
    if (!conversation) return null;
    const delegationGraph = this.getDelegationGraphForConversation(conversationId);
    const goal = this.getGoalByConversation(conversationId);
    const goalAttempts = goal ? this.listGoalAttempts(goal.id) : [];
    const parentCgRunId = conversation && conversation.meta && conversation.meta.computeGraph && conversation.meta.computeGraph.runId
      ? String(conversation.meta.computeGraph.runId)
      : null;
    const cgRows = this.db.prepare(`
      SELECT id, conversation_id, project_id, goal, sizing, status, pause_at_gate, auto_apply, applied_at, applied_commit,
             spent_usd, budget_json, vision_json, delivery_json, merge_json, error_text,
             created_at, updated_at, started_at, finished_at
      FROM cg_runs
      WHERE conversation_id = ? OR id = ?
      ORDER BY updated_at DESC
      LIMIT 10
    `).all(conversationId, parentCgRunId || '');
    const computeGraphs = cgRows.map(r => ({
      id: r.id,
      conversationId: r.conversation_id || conversationId,
      projectId: r.project_id || '',
      goal: r.goal,
      sizing: r.sizing,
      status: r.status,
      pauseAtGate: Boolean(r.pause_at_gate),
      autoApply: Boolean(r.auto_apply),
      appliedAt: r.applied_at || null,
      appliedCommit: r.applied_commit || null,
      spentUsd: Number(r.spent_usd || 0),
      budget: safeParse(r.budget_json, {}),
      vision: safeParse(r.vision_json, null),
      delivery: safeParse(r.delivery_json, null),
      merge: safeParse(r.merge_json, null),
      errorText: r.error_text || null,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      startedAt: r.started_at || null,
      finishedAt: r.finished_at || null,
    }));
    const snap = {
      conversation,
      nodes: this.getConversationNodes(conversationId).map(n => this._overlayLive(n)),
      approvals: this.listApprovals(conversationId),
      queue: this.listQueue(conversationId),
      latestSeq: this.latestSeq(conversationId),
      delegation: delegationGraph ? delegationGraph.currentDelegation : null,
      delegationGraph,
      goal,
      goalAttempts,
      computeGraphs,
      liveActivity: this.getLiveActivityForConversation(conversationId),
      stepNarrations: this.getStepNarrationsForConversation(conversationId),
    };
    return externalizeImages ? externalizeSnapshotImages(snap) : snap;
  }
}

module.exports = {
  MasterNotebook,
  makeId,
  externalizeNodeImages,
  externalizeSnapshotImages,
  extractNodeImage,
};
