'use strict';
// semantic-embeddings.js — compact hub-owned local SQLite dense vector index
// with cosine similarity recall and FTS5 candidate re-ranking (design/123).
//
// Lets startups run meaning-based semantic search on Day 1 using standard cloud
// embedding APIs (OpenAI, Voyage, Jina, OpenRouter, Ollama) with ZERO GPUs and
// ZERO external vector databases, using Node's built-in `node:sqlite`.
//
// Storage is a derived cache (`~/.cache/chattering/semantic-vectors.db`): if
// deleted or if the embedding model changes, Chattering's existing `semsync`
// ledger automatically re-embeds changed units incrementally.

const fs = require('fs');
const path = require('path');

let DatabaseSync = null;
try { ({ DatabaseSync } = require('node:sqlite')); } catch {}

function normalizeVector(vec) {
  const arr = vec instanceof Float32Array ? new Float32Array(vec) : Float32Array.from(vec || []);
  let sumSq = 0;
  for (let i = 0; i < arr.length; i++) sumSq += arr[i] * arr[i];
  const norm = Math.sqrt(sumSq);
  if (norm > 1e-12) {
    for (let i = 0; i < arr.length; i++) arr[i] /= norm;
  }
  return arr;
}

function dotProduct(a, b) {
  if (!a || !b || a.length !== b.length) return -1;
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

function toBlob(vec) {
  const f = vec instanceof Float32Array ? vec : Float32Array.from(vec);
  return Buffer.from(f.buffer, f.byteOffset, f.byteLength);
}

function fromBlob(buf, dim) {
  if (!buf || !buf.length) return new Float32Array(0);
  const copy = new Uint8Array(buf.byteLength);
  copy.set(buf);
  const f = new Float32Array(copy.buffer);
  return dim && f.length !== dim ? f.subarray(0, dim) : f;
}

function srcOfUnitId(id) {
  const s = String(id || '');
  const idx = s.lastIndexOf('|');
  return idx > 0 ? s.slice(0, idx) : s;
}

function createVectorStore({ dbPath } = {}) {
  if (!DatabaseSync) return null;
  let db = null;
  const cacheByNs = new Map(); // ns -> Map(id -> { id, src, dim, meta, vec })

  // hub-own: create cache directory for hub's derived semantic vector SQLite DB
  function openDb() {
    if (db) return db;
    if (dbPath && dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    db = new DatabaseSync(dbPath || ':memory:');
    db.exec('PRAGMA journal_mode=WAL');
    db.exec('PRAGMA synchronous=NORMAL');
    db.exec('PRAGMA busy_timeout=10000');
    db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS vectors (
        ns TEXT NOT NULL,
        id TEXT NOT NULL,
        src TEXT NOT NULL,
        dim INTEGER NOT NULL,
        meta TEXT NOT NULL,
        vec BLOB NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (ns, id)
      );
      CREATE INDEX IF NOT EXISTS idx_vectors_ns_src ON vectors(ns, src);
    `);
    return db;
  }

  function getMeta(k) {
    const conn = openDb();
    const r = conn.prepare('SELECT v FROM meta WHERE k = ?').get(k);
    return r ? r.v : null;
  }

  function setMeta(k, v) {
    const conn = openDb();
    conn.prepare('INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, String(v));
  }

  /**
   * Ensure stored vectors match the active embedding model signature.
   * Returns true if the index had to be cleared because the model changed.
   */
  function ensureModelKey(modelKey, ns = null) {
    const conn = openDb();
    const key = String(modelKey || '').trim();
    const prev = getMeta('model_key');
    if (prev && prev !== key) {
      if (ns) {
        conn.prepare('DELETE FROM vectors WHERE ns = ?').run(ns);
        cacheByNs.delete(ns);
      } else {
        conn.exec('DELETE FROM vectors');
        cacheByNs.clear();
      }
      setMeta('model_key', key);
      return true;
    }
    if (!prev && key) setMeta('model_key', key);
    return false;
  }

  function loadNamespace(ns) {
    const existing = cacheByNs.get(ns);
    if (existing) return existing;
    const conn = openDb();
    const map = new Map();
    const rows = conn.prepare('SELECT id, src, dim, meta, vec FROM vectors WHERE ns = ?').all(ns);
    for (const r of rows) {
      let meta = {};
      try { meta = JSON.parse(r.meta || '{}'); } catch {}
      map.set(r.id, {
        id: r.id,
        src: r.src,
        dim: r.dim,
        meta,
        vec: fromBlob(r.vec, r.dim),
      });
    }
    cacheByNs.set(ns, map);
    return map;
  }

  function upsertUnits(ns, units, vectors) {
    const list = Array.isArray(units) ? units : [];
    const vecs = Array.isArray(vectors) ? vectors : [];
    if (!list.length || list.length !== vecs.length) return 0;
    const conn = openDb();
    const stmt = conn.prepare(
      `INSERT INTO vectors (ns, id, src, dim, meta, vec, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(ns, id) DO UPDATE SET
         src = excluded.src,
         dim = excluded.dim,
         meta = excluded.meta,
         vec = excluded.vec,
         updated_at = excluded.updated_at`,
    );
    const now = Date.now();
    const nsCache = cacheByNs.get(ns) || null;
    let count = 0;
    conn.exec('BEGIN');
    try {
      for (let i = 0; i < list.length; i++) {
        const u = list[i];
        if (!u || !u.id) continue;
        const norm = normalizeVector(vecs[i]);
        if (!norm.length) continue;
        const src = srcOfUnitId(u.id);
        const meta = u.meta || {};
        stmt.run(ns, u.id, src, norm.length, JSON.stringify(meta), toBlob(norm), now);
        if (nsCache) {
          nsCache.set(u.id, { id: u.id, src, dim: norm.length, meta, vec: norm });
        }
        count++;
      }
      conn.exec('COMMIT');
    } catch (e) {
      conn.exec('ROLLBACK');
      throw e;
    }
    return count;
  }

  function removeByPrefix(ns, prefix) {
    const conn = openDb();
    const p = String(prefix || '');
    if (!p) return 0;
    const src = p.endsWith('|') ? p.slice(0, -1) : null;
    let res;
    if (src) {
      res = conn.prepare('DELETE FROM vectors WHERE ns = ? AND src = ?').run(ns, src);
    } else {
      res = conn.prepare('DELETE FROM vectors WHERE ns = ? AND substr(id, 1, ?) = ?').run(ns, p.length, p);
    }
    const nsCache = cacheByNs.get(ns);
    if (nsCache) {
      for (const [id, entry] of nsCache.entries()) {
        if ((src && entry.src === src) || id.startsWith(p)) nsCache.delete(id);
      }
    }
    return Number(res.changes || 0);
  }

  function removeByIds(ns, ids) {
    const list = Array.isArray(ids) ? ids.filter(Boolean) : [];
    if (!list.length) return 0;
    const conn = openDb();
    const del = conn.prepare('DELETE FROM vectors WHERE ns = ? AND id = ?');
    const nsCache = cacheByNs.get(ns);
    let n = 0;
    conn.exec('BEGIN');
    try {
      for (const id of list) {
        n += Number(del.run(ns, id).changes || 0);
        if (nsCache) nsCache.delete(id);
      }
      conn.exec('COMMIT');
    } catch (e) {
      conn.exec('ROLLBACK');
      throw e;
    }
    return n;
  }

  function clearNamespace(ns) {
    const conn = openDb();
    conn.prepare('DELETE FROM vectors WHERE ns = ?').run(ns);
    cacheByNs.delete(ns);
  }

  /**
   * Cosine similarity search across the namespace's vectors, with optional
   * hybrid lexical re-ranking boost over FTS5 candidate groups (`lexicalBoosts`:
   * Map<gid, normalizedScore in [0..1]> where gid is `c:<key>` or `f:<file>`).
   *
   * Returns `{ hits: [{ id, score, cosine, lexicalBoost, meta }] }` matching
   * ColBERT's `/search` output shape.
   */
  function search(ns, queryVec, { limit = 30, minScore = 0.12, lexicalBoosts = null, candidateWeight = 0.15 } = {}) {
    const q = normalizeVector(queryVec);
    if (!q.length) return { hits: [] };
    const nsMap = loadNamespace(ns);
    if (!nsMap.size) return { hits: [] };
    const cap = Math.max(1, Math.min(200, Number(limit) || 30));
    const scored = [];
    for (const entry of nsMap.values()) {
      if (entry.vec.length !== q.length) continue;
      const cos = dotProduct(q, entry.vec);
      if (cos < minScore) continue;
      let boost = 0;
      if (lexicalBoosts && lexicalBoosts.size) {
        const m = entry.meta || {};
        const gid = m.key ? 'c:' + m.key : (m.file ? 'f:' + m.file : '');
        if (gid && lexicalBoosts.has(gid)) {
          boost = Math.max(0, Math.min(1, Number(lexicalBoosts.get(gid)) || 0)) * candidateWeight;
        }
      }
      scored.push({
        id: entry.id,
        score: Math.round((cos + boost) * 10000) / 10000,
        cosine: Math.round(cos * 10000) / 10000,
        meta: entry.meta,
      });
    }
    scored.sort((a, b) => b.score - a.score);
    return { hits: scored.slice(0, cap) };
  }

  function stats(ns = null) {
    const conn = openDb();
    const total = conn.prepare('SELECT count(*) AS n FROM vectors').get().n;
    const nsCount = ns ? conn.prepare('SELECT count(*) AS n FROM vectors WHERE ns = ?').get(ns).n : total;
    const dimRow = ns
      ? conn.prepare('SELECT dim FROM vectors WHERE ns = ? LIMIT 1').get(ns)
      : conn.prepare('SELECT dim FROM vectors LIMIT 1').get();
    const spaces = {};
    for (const r of conn.prepare('SELECT ns, count(*) AS n FROM vectors GROUP BY ns').all()) {
      spaces[r.ns] = r.n;
    }
    return {
      units: ns ? nsCount : total,
      totalUnits: total,
      dim: dimRow ? dimRow.dim : 0,
      modelKey: getMeta('model_key') || '',
      spaces,
    };
  }

  function close() {
    cacheByNs.clear();
    if (db) {
      try { db.exec('PRAGMA wal_checkpoint(PASSIVE)'); } catch {}
      try { db.close(); } catch {}
      db = null;
    }
  }

  return {
    ensureModelKey,
    upsertUnits,
    removeByPrefix,
    removeByIds,
    clearNamespace,
    search,
    stats,
    close,
  };
}

module.exports = {
  createVectorStore,
  normalizeVector,
  dotProduct,
  srcOfUnitId,
};
