'use strict';
// compute-graph/store.js — Durable SQLite persistence & hub-own CAS blob
// spillover (>32 KB) for Chattering Compute Graph inside `v2-notebook.db`.
//
// Operates strictly on Chattering's hub-owned SQLite DB and hub-owned CAS
// spillover directory (`<dbDir>/compute-graph-blobs/`). Never touches any
// user-named path (design/106, disk-ratchet clean).

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { canonicalJson, sha256, outputDigest } = require('./cas.js');

const BLOB_SPILL_THRESHOLD_BYTES = 32 * 1024;

const CG_MIGRATION_SQL = `
  CREATE TABLE IF NOT EXISTS cg_runs (
    id TEXT PRIMARY KEY,
    conversation_id TEXT,
    owner_id TEXT NOT NULL DEFAULT 'owner',
    owner_account TEXT NOT NULL DEFAULT '',
    project_id TEXT NOT NULL DEFAULT '',
    cwd TEXT NOT NULL DEFAULT '',
    goal TEXT NOT NULL,
    sizing TEXT NOT NULL DEFAULT 'standard',
    status TEXT NOT NULL DEFAULT 'pending',
    pause_at_gate INTEGER NOT NULL DEFAULT 0,
    auto_apply INTEGER NOT NULL DEFAULT 0,
    applied_at TEXT,
    applied_commit TEXT,
    budget_json TEXT NOT NULL DEFAULT '{}',
    spent_usd REAL NOT NULL DEFAULT 0,
    graph_json TEXT NOT NULL DEFAULT '{}',
    snapshot_json TEXT,
    vision_json TEXT,
    delivery_json TEXT,
    merge_json TEXT,
    error_text TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    started_at TEXT,
    finished_at TEXT
  );

  CREATE INDEX IF NOT EXISTS idx_cg_runs_conv ON cg_runs(conversation_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS idx_cg_runs_updated ON cg_runs(updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_cg_runs_status ON cg_runs(status);

  CREATE TABLE IF NOT EXISTS cg_nodes (
    run_id TEXT NOT NULL REFERENCES cg_runs(id) ON DELETE CASCADE,
    node_id TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'agent',
    role TEXT NOT NULL DEFAULT 'custom',
    status TEXT NOT NULL DEFAULT 'pending',
    attempts INTEGER NOT NULL DEFAULT 0,
    child_conversation_id TEXT,
    seat_json TEXT,
    why_chosen TEXT,
    context_manifest_json TEXT,
    setup_digest TEXT,
    action_digest TEXT,
    output_digest TEXT,
    output_inline TEXT,
    output_blob_digest TEXT,
    worktree_ref TEXT,
    worktree_commit TEXT,
    cost_usd REAL NOT NULL DEFAULT 0,
    error_text TEXT,
    started_at TEXT,
    finished_at TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (run_id, node_id)
  );

  CREATE INDEX IF NOT EXISTS idx_cg_nodes_run ON cg_nodes(run_id, status);
  CREATE INDEX IF NOT EXISTS idx_cg_nodes_child_conv ON cg_nodes(child_conversation_id);

  CREATE TABLE IF NOT EXISTS cg_artifacts (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES cg_runs(id) ON DELETE CASCADE,
    node_id TEXT NOT NULL,
    name TEXT NOT NULL,
    digest TEXT NOT NULL,
    bytes INTEGER NOT NULL DEFAULT 0,
    payload_inline TEXT,
    payload_blob_digest TEXT,
    created_at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_cg_artifacts_run ON cg_artifacts(run_id, node_id, name, created_at DESC);

  CREATE TABLE IF NOT EXISTS cg_cas (
    action_digest TEXT PRIMARY KEY,
    output_digest TEXT NOT NULL,
    value_inline TEXT,
    value_blob_digest TEXT,
    meta_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    last_hit_at TEXT NOT NULL,
    hits INTEGER NOT NULL DEFAULT 0
  );
`;

function nowIso() {
  return new Date().toISOString();
}

function makeId(prefix = 'cg') {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

function safeParse(str, fallback = null) {
  if (str == null || str === '') return fallback;
  try { return JSON.parse(str); } catch { return fallback; }
}

function safeDigestHex(digest) {
  const s = String(digest || '').replace(/^sha256:/, '');
  if (!/^[a-f0-9]{16,128}$/.test(s)) return null;
  return s;
}

// hub-own: compute-graph content-addressed blob cache directory (>32KB payloads)
function writeHubBlob(blobDir, digestHex, jsonText) {
  const shard = path.join(blobDir, digestHex.slice(0, 2));
  fs.mkdirSync(shard, { recursive: true, mode: 0o700 });
  const target = path.join(shard, `${digestHex}.json`);
  if (!fs.existsSync(target)) {
    const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, jsonText, { mode: 0o600 });
    fs.renameSync(tmp, target);
  }
  return target;
}

// hub-own: compute-graph content-addressed blob cache reader (>32KB payloads)
function readHubBlob(blobDir, digestHex) {
  const target = path.join(blobDir, digestHex.slice(0, 2), `${digestHex}.json`);
  if (!fs.existsSync(target)) return null;
  return fs.readFileSync(target, 'utf8');
}

class ComputeGraphStore {
  constructor(db, { dbPath = ':memory:', blobDir = null, spillThresholdBytes = BLOB_SPILL_THRESHOLD_BYTES } = {}) {
    if (!db) throw new Error('ComputeGraphStore requires a DatabaseSync instance.');
    this.db = db;
    this.dbPath = dbPath;
    this.spillThresholdBytes = Math.max(256, Math.floor(Number(spillThresholdBytes) || BLOB_SPILL_THRESHOLD_BYTES));
    this.blobDir = blobDir || (dbPath && dbPath !== ':memory:'
      ? path.join(path.dirname(dbPath), 'compute-graph-blobs')
      : null);
    this._memBlobs = new Map();
    this._inFlightClaims = new Map();
    this.migrate();
  }

  migrate() {
    this.db.exec(CG_MIGRATION_SQL);
  }

  _storePayload(value) {
    if (value === undefined) return { inline: null, blobDigest: null, bytes: 0 };
    const text = JSON.stringify(value);
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes <= this.spillThresholdBytes) {
      return { inline: text, blobDigest: null, bytes };
    }
    const hex = safeDigestHex(sha256(text));
    if (this.blobDir) {
      writeHubBlob(this.blobDir, hex, text);
    } else {
      this._memBlobs.set(hex, text);
    }
    return { inline: null, blobDigest: hex, bytes };
  }

  _loadPayload(inline, blobDigest) {
    if (inline != null) return safeParse(inline, null);
    const hex = safeDigestHex(blobDigest);
    if (!hex) return null;
    const raw = this.blobDir ? readHubBlob(this.blobDir, hex) : this._memBlobs.get(hex);
    return raw != null ? safeParse(raw, null) : null;
  }

  // ---- Runs ------------------------------------------------------------------

  _hydrateRun(row, { includeSnapshot = false } = {}) {
    if (!row) return null;
    const out = {
      id: row.id,
      conversationId: row.conversation_id || null,
      ownerId: row.owner_id || 'owner',
      ownerAccount: row.owner_account || '',
      projectId: row.project_id || '',
      cwd: row.cwd || '',
      goal: row.goal || '',
      sizing: row.sizing || 'standard',
      status: row.status || 'pending',
      pauseAtGate: Boolean(row.pause_at_gate),
      autoApply: Boolean(row.auto_apply),
      appliedAt: row.applied_at || null,
      appliedCommit: row.applied_commit || null,
      budget: safeParse(row.budget_json, {}),
      spentUsd: Number(row.spent_usd || 0),
      graph: safeParse(row.graph_json, {}),
      vision: safeParse(row.vision_json, null),
      delivery: safeParse(row.delivery_json, null),
      merge: safeParse(row.merge_json, null),
      errorText: row.error_text || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      startedAt: row.started_at || null,
      finishedAt: row.finished_at || null,
    };
    if (includeSnapshot) {
      out.snapshot = safeParse(row.snapshot_json, null);
    }
    return out;
  }

  createRun({
    id = makeId('cgrun'),
    conversationId = null,
    ownerId = 'owner',
    ownerAccount = '',
    projectId = '',
    cwd = '',
    goal,
    sizing = 'standard',
    status = 'pending',
    pauseAtGate = false,
    autoApply = false,
    budget = {},
    graph = {},
  }) {
    const ts = nowIso();
    this.db.prepare(`
      INSERT INTO cg_runs (
        id, conversation_id, owner_id, owner_account, project_id, cwd, goal,
        sizing, status, pause_at_gate, auto_apply, budget_json, spent_usd,
        graph_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
    `).run(
      id,
      conversationId || null,
      String(ownerId || 'owner'),
      String(ownerAccount || ''),
      String(projectId || ''),
      String(cwd || ''),
      String(goal || ''),
      String(sizing || 'standard'),
      String(status || 'pending'),
      pauseAtGate ? 1 : 0,
      autoApply ? 1 : 0,
      JSON.stringify(budget || {}),
      JSON.stringify(graph || {}),
      ts,
      ts
    );
    return this.getRun(id);
  }

  getRun(runId, opts = {}) {
    const row = this.db.prepare('SELECT * FROM cg_runs WHERE id = ?').get(runId);
    return this._hydrateRun(row, opts);
  }

  updateRun(runId, patch = {}) {
    const sets = [];
    const vals = [];
    const mapField = (prop, col, transform = v => v) => {
      if (prop in patch) {
        sets.push(`${col} = ?`);
        vals.push(transform(patch[prop]));
      }
    };
    mapField('status', 'status', v => String(v));
    mapField('sizing', 'sizing', v => String(v));
    mapField('pauseAtGate', 'pause_at_gate', v => (v ? 1 : 0));
    mapField('autoApply', 'auto_apply', v => (v ? 1 : 0));
    mapField('appliedAt', 'applied_at', v => (v || null));
    mapField('appliedCommit', 'applied_commit', v => (v || null));
    mapField('budget', 'budget_json', v => JSON.stringify(v || {}));
    mapField('spentUsd', 'spent_usd', v => Number(v || 0));
    mapField('graph', 'graph_json', v => JSON.stringify(v || {}));
    mapField('snapshot', 'snapshot_json', v => (v == null ? null : JSON.stringify(v)));
    mapField('vision', 'vision_json', v => (v == null ? null : JSON.stringify(v)));
    mapField('delivery', 'delivery_json', v => (v == null ? null : JSON.stringify(v)));
    mapField('merge', 'merge_json', v => (v == null ? null : JSON.stringify(v)));
    mapField('errorText', 'error_text', v => (v == null ? null : String(v)));
    mapField('startedAt', 'started_at', v => (v || null));
    mapField('finishedAt', 'finished_at', v => (v || null));

    if (!sets.length) return this.getRun(runId);
    sets.push('updated_at = ?');
    vals.push(nowIso(), runId);
    this.db.prepare(`UPDATE cg_runs SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
    return this.getRun(runId);
  }

  listRuns({ conversationId = null, projectId = null, ownerId = null, status = null, limit = 30 } = {}) {
    const where = [];
    const params = [];
    if (conversationId) { where.push('conversation_id = ?'); params.push(String(conversationId)); }
    if (projectId) { where.push('project_id = ?'); params.push(String(projectId)); }
    if (ownerId) { where.push('owner_id = ?'); params.push(String(ownerId)); }
    if (status) { where.push('status = ?'); params.push(String(status)); }
    const lim = Math.max(1, Math.min(200, Math.floor(Number(limit) || 30)));
    const sql = `SELECT * FROM cg_runs ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY updated_at DESC LIMIT ?`;
    const rows = this.db.prepare(sql).all(...params, lim);
    return rows.map(r => this._hydrateRun(r));
  }

  // ---- Nodes -----------------------------------------------------------------

  _hydrateNode(row, { includeOutputs = true } = {}) {
    if (!row) return null;
    const out = {
      runId: row.run_id,
      nodeId: row.node_id,
      title: row.title || row.node_id,
      kind: row.kind || 'agent',
      role: row.role || 'custom',
      status: row.status || 'pending',
      attempts: Number(row.attempts || 0),
      childConversationId: row.child_conversation_id || null,
      seat: safeParse(row.seat_json, null),
      whyChosen: row.why_chosen || null,
      contextManifest: safeParse(row.context_manifest_json, null),
      setupDigest: row.setup_digest || null,
      actionDigest: row.action_digest || null,
      outputDigest: row.output_digest || null,
      outputSpilled: Boolean(row.output_blob_digest),
      worktreeRef: row.worktree_ref || null,
      worktreeCommit: row.worktree_commit || null,
      costUsd: Number(row.cost_usd || 0),
      errorText: row.error_text || null,
      startedAt: row.started_at || null,
      finishedAt: row.finished_at || null,
      updatedAt: row.updated_at,
    };
    if (includeOutputs) {
      out.output = this._loadPayload(row.output_inline, row.output_blob_digest);
    }
    return out;
  }

  upsertNode(runId, data = {}) {
    const nodeId = String(data.nodeId || data.id || '').trim();
    if (!nodeId) throw new Error('upsertNode requires nodeId.');
    const existing = this.db.prepare('SELECT * FROM cg_nodes WHERE run_id = ? AND node_id = ?').get(runId, nodeId);
    const ts = nowIso();

    let outputInline = existing ? existing.output_inline : null;
    let outputBlob = existing ? existing.output_blob_digest : null;
    if ('output' in data) {
      const stored = this._storePayload(data.output);
      outputInline = stored.inline;
      outputBlob = stored.blobDigest;
    }

    const merged = {
      title: 'title' in data ? String(data.title || nodeId) : (existing ? existing.title : nodeId),
      kind: 'kind' in data ? String(data.kind || 'agent') : (existing ? existing.kind : 'agent'),
      role: 'role' in data ? String(data.role || 'custom') : (existing ? existing.role : 'custom'),
      status: 'status' in data ? String(data.status || 'pending') : (existing ? existing.status : 'pending'),
      attempts: 'attempts' in data ? Number(data.attempts || 0) : (existing ? Number(existing.attempts || 0) : 0),
      childConversationId: 'childConversationId' in data ? (data.childConversationId || null) : (existing ? existing.child_conversation_id : null),
      seatJson: 'seat' in data ? (data.seat ? JSON.stringify(data.seat) : null) : (existing ? existing.seat_json : null),
      whyChosen: 'whyChosen' in data ? (data.whyChosen || null) : (existing ? existing.why_chosen : null),
      contextManifestJson: 'contextManifest' in data
        ? (data.contextManifest ? JSON.stringify(data.contextManifest) : null)
        : (existing ? existing.context_manifest_json : null),
      setupDigest: 'setupDigest' in data ? (data.setupDigest || null) : (existing ? existing.setup_digest : null),
      actionDigest: 'actionDigest' in data ? (data.actionDigest || null) : (existing ? existing.action_digest : null),
      outputDigest: 'outputDigest' in data ? (data.outputDigest || null) : (existing ? existing.output_digest : null),
      worktreeRef: 'worktreeRef' in data ? (data.worktreeRef || null) : (existing ? existing.worktree_ref : null),
      worktreeCommit: 'worktreeCommit' in data ? (data.worktreeCommit || null) : (existing ? existing.worktree_commit : null),
      costUsd: 'costUsd' in data ? Number(data.costUsd || 0) : (existing ? Number(existing.cost_usd || 0) : 0),
      errorText: 'errorText' in data ? (data.errorText == null ? null : String(data.errorText)) : (existing ? existing.error_text : null),
      startedAt: 'startedAt' in data ? (data.startedAt || null) : (existing ? existing.started_at : null),
      finishedAt: 'finishedAt' in data ? (data.finishedAt || null) : (existing ? existing.finished_at : null),
    };

    this.db.prepare(`
      INSERT INTO cg_nodes (
        run_id, node_id, title, kind, role, status, attempts, child_conversation_id,
        seat_json, why_chosen, context_manifest_json, setup_digest, action_digest,
        output_digest, output_inline, output_blob_digest, worktree_ref, worktree_commit,
        cost_usd, error_text, started_at, finished_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id, node_id) DO UPDATE SET
        title = excluded.title,
        kind = excluded.kind,
        role = excluded.role,
        status = excluded.status,
        attempts = excluded.attempts,
        child_conversation_id = excluded.child_conversation_id,
        seat_json = excluded.seat_json,
        why_chosen = excluded.why_chosen,
        context_manifest_json = excluded.context_manifest_json,
        setup_digest = excluded.setup_digest,
        action_digest = excluded.action_digest,
        output_digest = excluded.output_digest,
        output_inline = excluded.output_inline,
        output_blob_digest = excluded.output_blob_digest,
        worktree_ref = excluded.worktree_ref,
        worktree_commit = excluded.worktree_commit,
        cost_usd = excluded.cost_usd,
        error_text = excluded.error_text,
        started_at = excluded.started_at,
        finished_at = excluded.finished_at,
        updated_at = excluded.updated_at
    `).run(
      runId, nodeId, merged.title, merged.kind, merged.role, merged.status,
      merged.attempts, merged.childConversationId, merged.seatJson, merged.whyChosen,
      merged.contextManifestJson, merged.setupDigest, merged.actionDigest,
      merged.outputDigest, outputInline, outputBlob, merged.worktreeRef,
      merged.worktreeCommit, merged.costUsd, merged.errorText,
      merged.startedAt, merged.finishedAt, ts
    );
    return this.getNode(runId, nodeId, { includeOutputs: false });
  }

  getNode(runId, nodeId, opts = {}) {
    const row = this.db.prepare('SELECT * FROM cg_nodes WHERE run_id = ? AND node_id = ?').get(runId, nodeId);
    return this._hydrateNode(row, opts);
  }

  getNodeByChildConversation(childConversationId) {
    const row = this.db.prepare('SELECT * FROM cg_nodes WHERE child_conversation_id = ? LIMIT 1').get(childConversationId);
    return this._hydrateNode(row, { includeOutputs: false });
  }

  listNodes(runId, opts = {}) {
    const rows = this.db.prepare('SELECT * FROM cg_nodes WHERE run_id = ? ORDER BY rowid ASC').all(runId);
    return rows.map(r => this._hydrateNode(r, opts));
  }

  // ---- Artifacts -------------------------------------------------------------

  recordArtifact({ runId, nodeId, name, digest = null, payload }) {
    const id = makeId('cgart');
    const ts = nowIso();
    const cleanDigest = digest || outputDigest(payload);
    const stored = this._storePayload(payload);
    this.db.prepare(`
      INSERT INTO cg_artifacts (
        id, run_id, node_id, name, digest, bytes, payload_inline, payload_blob_digest, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, runId, String(nodeId || ''), String(name || 'artifact'), cleanDigest, stored.bytes, stored.inline, stored.blobDigest, ts);
    return {
      id,
      runId,
      nodeId: String(nodeId || ''),
      name: String(name || 'artifact'),
      digest: cleanDigest,
      bytes: stored.bytes,
      spilled: Boolean(stored.blobDigest),
      createdAt: ts,
    };
  }

  getLatestArtifact(runId, nodeId, name) {
    const row = this.db.prepare(`
      SELECT * FROM cg_artifacts
      WHERE run_id = ? AND node_id = ? AND name = ?
      ORDER BY created_at DESC, rowid DESC
      LIMIT 1
    `).get(runId, String(nodeId || ''), String(name || ''));
    if (!row) return null;
    return {
      id: row.id,
      runId: row.run_id,
      nodeId: row.node_id,
      name: row.name,
      digest: row.digest,
      bytes: Number(row.bytes || 0),
      spilled: Boolean(row.payload_blob_digest),
      payload: this._loadPayload(row.payload_inline, row.payload_blob_digest),
      createdAt: row.created_at,
    };
  }

  listArtifacts(runId, { nodeId = null, includePayloads = false } = {}) {
    const rows = nodeId
      ? this.db.prepare('SELECT * FROM cg_artifacts WHERE run_id = ? AND node_id = ? ORDER BY created_at ASC, rowid ASC').all(runId, nodeId)
      : this.db.prepare('SELECT * FROM cg_artifacts WHERE run_id = ? ORDER BY created_at ASC, rowid ASC').all(runId);
    return rows.map(row => ({
      id: row.id,
      runId: row.run_id,
      nodeId: row.node_id,
      name: row.name,
      digest: row.digest,
      bytes: Number(row.bytes || 0),
      spilled: Boolean(row.payload_blob_digest),
      ...(includePayloads ? { payload: this._loadPayload(row.payload_inline, row.payload_blob_digest) } : {}),
      createdAt: row.created_at,
    }));
  }

  // ---- Persistent SQLite + Hub-Own Blob CAS ----------------------------------

  createPersistentCas() {
    const self = this;
    return {
      getAction(aDigest) {
        const row = self.db.prepare('SELECT * FROM cg_cas WHERE action_digest = ?').get(aDigest);
        if (!row) return null;
        const value = self._loadPayload(row.value_inline, row.value_blob_digest);
        if (value === null && row.value_blob_digest) {
          // Spilled blob missing on disk -> treat as honest cache miss
          try { self.db.prepare('DELETE FROM cg_cas WHERE action_digest = ?').run(aDigest); } catch {}
          return null;
        }
        try {
          self.db.prepare('UPDATE cg_cas SET hits = hits + 1, last_hit_at = ? WHERE action_digest = ?').run(nowIso(), aDigest);
        } catch {}
        return {
          actionDigest: row.action_digest,
          outputDigest: row.output_digest,
          value,
          meta: safeParse(row.meta_json, {}),
          createdAt: row.created_at,
        };
      },

      putAction(aDigest, { output, normalize = null, meta = {} } = {}) {
        const outDig = outputDigest(output, { normalize });
        const stored = self._storePayload(output);
        const ts = nowIso();
        self.db.prepare(`
          INSERT INTO cg_cas (
            action_digest, output_digest, value_inline, value_blob_digest, meta_json, created_at, last_hit_at, hits
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 0)
          ON CONFLICT(action_digest) DO UPDATE SET
            output_digest = excluded.output_digest,
            value_inline = excluded.value_inline,
            value_blob_digest = excluded.value_blob_digest,
            meta_json = excluded.meta_json,
            last_hit_at = excluded.last_hit_at
        `).run(aDigest, outDig, stored.inline, stored.blobDigest, canonicalJson(meta || {}), ts, ts);
        self._inFlightClaims.delete(aDigest);
        return {
          actionDigest: aDigest,
          outputDigest: outDig,
          value: output,
          meta: meta || {},
        };
      },

      claim(aDigest, holderId) {
        if (self._inFlightClaims.has(aDigest) && self._inFlightClaims.get(aDigest) !== holderId) {
          return false;
        }
        self._inFlightClaims.set(aDigest, holderId);
        return true;
      },

      release(aDigest, holderId) {
        if (!holderId || self._inFlightClaims.get(aDigest) === holderId) {
          self._inFlightClaims.delete(aDigest);
        }
      },

      isClaimed(aDigest) {
        return self._inFlightClaims.has(aDigest);
      },

      stats() {
        const row = self.db.prepare('SELECT COUNT(*) AS cnt, COALESCE(SUM(hits), 0) AS hits FROM cg_cas').get();
        return { entries: Number(row && row.cnt || 0), hits: Number(row && row.hits || 0) };
      },

      exportSnapshot() {
        return null; // Already persisted durably in SQLite `cg_cas` + hub-own blobs
      },
    };
  }

  // ---- Crash Recovery & Hydrated Detail --------------------------------------

  recoverInterrupted() {
    const ts = nowIso();
    const staleRuns = this.db.prepare("SELECT id FROM cg_runs WHERE status = 'running'").all();
    for (const r of staleRuns) {
      this.db.prepare(`
        UPDATE cg_runs
        SET status = 'interrupted',
            error_text = COALESCE(error_text, 'Interrupted by server restart — resume to continue from last committed checkpoint.'),
            updated_at = ?
        WHERE id = ?
      `).run(ts, r.id);
    }
    const staleNodes = this.db.prepare("SELECT run_id, node_id FROM cg_nodes WHERE status IN ('running', 'ready')").all();
    for (const n of staleNodes) {
      this.db.prepare(`
        UPDATE cg_nodes
        SET status = 'interrupted',
            error_text = COALESCE(error_text, 'Interrupted by server restart.'),
            updated_at = ?
        WHERE run_id = ? AND node_id = ?
      `).run(ts, n.run_id, n.node_id);
    }
    return { interruptedRuns: staleRuns.length, interruptedNodes: staleNodes.length };
  }

  getRunDetail(runId, { includeOutputs = true, includeArtifactPayloads = false } = {}) {
    const run = this.getRun(runId);
    if (!run) return null;
    const nodes = this.listNodes(runId, { includeOutputs });
    const artifacts = this.listArtifacts(runId, { includePayloads: includeArtifactPayloads });
    return { run, nodes, artifacts };
  }
}

module.exports = {
  CG_MIGRATION_SQL,
  BLOB_SPILL_THRESHOLD_BYTES,
  ComputeGraphStore,
  makeId,
};
