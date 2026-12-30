'use strict';
// conversation-watch.js — Per-person conversation Watch / Subscribe store (design/132).
//
// Hub-owned coordination metadata persisted atomically at `DATA_DIR/conversation-watches.json`
// with mode 0600. Authorization is NEVER cached here: every read, mutation, list, and live
// notification dispatch re-verifies read visibility against policy.js / access.js / v1-bridge.js.

const fs = require('node:fs');
const path = require('node:path');
const platform = require('./platform.js');

const STORE_VERSION = 1;
const MAX_ID_LEN = 256;
const MAX_SUMMARY_LEN = 240;

function cleanId(raw, label) {
  const s = typeof raw === 'string' ? raw.trim() : String(raw == null ? '' : raw).trim();
  if (!s || s.length > MAX_ID_LEN || /[\x00-\x1f\x7f]/.test(s)) {
    throw new Error(`Invalid ${label}`);
  }
  return s;
}

function normalizeEntry(raw, fallbackTs) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const watchedAt = Number.isFinite(Number(r.watchedAt)) && Number(r.watchedAt) > 0
    ? Math.floor(Number(r.watchedAt))
    : fallbackTs;
  const lastSeenAt = Number.isFinite(Number(r.lastSeenAt)) && Number(r.lastSeenAt) > 0
    ? Math.floor(Number(r.lastSeenAt))
    : watchedAt;
  return {
    notifyOnReply: r.notifyOnReply !== false,
    notifyOnArtifact: r.notifyOnArtifact !== false,
    watchedAt,
    lastSeenAt,
  };
}

function normalizeActivity(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const at = Number(raw.at);
  if (!Number.isFinite(at) || at <= 0) return null;
  const kind = raw.kind === 'artifact' ? 'artifact' : 'reply';
  return {
    at: Math.floor(at),
    kind,
    authorId: typeof raw.authorId === 'string' && raw.authorId.trim() ? raw.authorId.trim().slice(0, MAX_ID_LEN) : null,
    summary: typeof raw.summary === 'string' ? raw.summary.slice(0, MAX_SUMMARY_LEN) : '',
  };
}

function normalizeStore(raw, nowTs) {
  const out = { v: STORE_VERSION, watches: {}, activity: {} };
  if (!raw || typeof raw !== 'object') return out;
  const watches = raw.watches && typeof raw.watches === 'object' ? raw.watches : {};
  for (const [uid, byConv] of Object.entries(watches)) {
    if (!uid || typeof uid !== 'string' || !byConv || typeof byConv !== 'object') continue;
    const cleanUid = uid.trim();
    if (!cleanUid || cleanUid.length > MAX_ID_LEN) continue;
    const userMap = {};
    for (const [cid, entry] of Object.entries(byConv)) {
      if (!cid || typeof cid !== 'string' || !entry || typeof entry !== 'object') continue;
      const cleanCid = cid.trim();
      if (!cleanCid || cleanCid.length > MAX_ID_LEN) continue;
      userMap[cleanCid] = normalizeEntry(entry, nowTs);
    }
    if (Object.keys(userMap).length) out.watches[cleanUid] = userMap;
  }
  const activity = raw.activity && typeof raw.activity === 'object' ? raw.activity : {};
  for (const [cid, rec] of Object.entries(activity)) {
    if (!cid || typeof cid !== 'string') continue;
    const cleanCid = cid.trim();
    if (!cleanCid || cleanCid.length > MAX_ID_LEN) continue;
    const norm = normalizeActivity(rec);
    if (norm) out.activity[cleanCid] = norm;
  }
  return out;
}

// hub-own: loads hub per-person conversation watch store from DATA_DIR/conversation-watches.json
function loadWatchFile(filePath, nowTs) {
  if (!filePath) return normalizeStore(null, nowTs);
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return normalizeStore(raw, nowTs);
  } catch {
    return normalizeStore(null, nowTs);
  }
}

// hub-own: atomically writes hub per-person conversation watch store with mode 0600
function saveWatchFile(filePath, state) {
  if (!filePath) return;
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch {}
  platform.renameSyncRetry(tmp, filePath);
  try { fs.chmodSync(filePath, 0o600); } catch {}
}

class ConversationWatchStore {
  constructor({ filePath = null, now = Date.now } = {}) {
    this.filePath = filePath || null;
    this.now = typeof now === 'function' ? now : Date.now;
    this.state = loadWatchFile(this.filePath, this.now());
  }

  _persist() {
    saveWatchFile(this.filePath, this.state);
  }

  watch(userId, convId, opts = {}) {
    const uid = cleanId(userId, 'userId');
    const cid = cleanId(convId, 'convId');
    const ts = Math.floor(Number(this.now()) || Date.now());
    if (!this.state.watches[uid]) this.state.watches[uid] = {};
    const prev = this.state.watches[uid][cid] || null;
    const next = {
      notifyOnReply: opts && opts.notifyOnReply !== undefined ? Boolean(opts.notifyOnReply) : (prev ? prev.notifyOnReply : true),
      notifyOnArtifact: opts && opts.notifyOnArtifact !== undefined ? Boolean(opts.notifyOnArtifact) : (prev ? prev.notifyOnArtifact : true),
      watchedAt: prev ? prev.watchedAt : ts,
      lastSeenAt: opts && opts.markSeen ? Math.max(prev ? prev.lastSeenAt : ts, ts) : (prev ? prev.lastSeenAt : ts),
    };
    this.state.watches[uid][cid] = next;
    this._persist();
    return {
      userId: uid,
      convId: cid,
      watching: true,
      ...next,
    };
  }

  unwatch(userId, convId) {
    const uid = cleanId(userId, 'userId');
    const cid = cleanId(convId, 'convId');
    const bucket = this.state.watches[uid];
    if (!bucket || !bucket[cid]) return false;
    delete bucket[cid];
    if (!Object.keys(bucket).length) delete this.state.watches[uid];
    this._persist();
    return true;
  }

  isWatching(userId, convId) {
    try {
      const uid = cleanId(userId, 'userId');
      const cid = cleanId(convId, 'convId');
      return Boolean(this.state.watches[uid] && this.state.watches[uid][cid]);
    } catch {
      return false;
    }
  }

  getWatch(userId, convId) {
    const uid = cleanId(userId, 'userId');
    const cid = cleanId(convId, 'convId');
    const rec = this.state.watches[uid] && this.state.watches[uid][cid];
    if (!rec) {
      return {
        userId: uid,
        convId: cid,
        watching: false,
        notifyOnReply: true,
        notifyOnArtifact: true,
        watchedAt: null,
        lastSeenAt: null,
      };
    }
    return {
      userId: uid,
      convId: cid,
      watching: true,
      notifyOnReply: rec.notifyOnReply !== false,
      notifyOnArtifact: rec.notifyOnArtifact !== false,
      watchedAt: rec.watchedAt,
      lastSeenAt: rec.lastSeenAt,
    };
  }

  listWatched(userId) {
    const uid = cleanId(userId, 'userId');
    const bucket = this.state.watches[uid];
    if (!bucket) return [];
    const out = [];
    for (const [cid, rec] of Object.entries(bucket)) {
      const act = this.state.activity[cid] || null;
      const lastActivityAt = act ? act.at : 0;
      const seenBoundary = Math.max(rec.watchedAt || 0, rec.lastSeenAt || 0);
      const unread = Boolean(
        act
        && lastActivityAt > seenBoundary
        && (!act.authorId || act.authorId !== uid)
        && ((act.kind === 'artifact' && rec.notifyOnArtifact !== false) || (act.kind !== 'artifact' && rec.notifyOnReply !== false))
      );
      out.push({
        convId: cid,
        notifyOnReply: rec.notifyOnReply !== false,
        notifyOnArtifact: rec.notifyOnArtifact !== false,
        watchedAt: rec.watchedAt,
        lastSeenAt: rec.lastSeenAt,
        lastActivityAt: lastActivityAt || null,
        lastActivityKind: act ? act.kind : null,
        lastActivityAuthorId: act ? act.authorId : null,
        lastActivitySummary: act ? act.summary : '',
        unread,
      });
    }
    out.sort((a, b) => (Number(b.unread) - Number(a.unread))
      || ((b.lastActivityAt || b.watchedAt || 0) - (a.lastActivityAt || a.watchedAt || 0))
      || a.convId.localeCompare(b.convId));
    return out;
  }

  watchersOf(convId, { kind = null } = {}) {
    const cid = cleanId(convId, 'convId');
    const out = [];
    for (const [uid, bucket] of Object.entries(this.state.watches)) {
      const rec = bucket && bucket[cid];
      if (!rec) continue;
      if (kind === 'reply' && rec.notifyOnReply === false) continue;
      if (kind === 'artifact' && rec.notifyOnArtifact === false) continue;
      out.push({
        userId: uid,
        notifyOnReply: rec.notifyOnReply !== false,
        notifyOnArtifact: rec.notifyOnArtifact !== false,
        watchedAt: rec.watchedAt,
        lastSeenAt: rec.lastSeenAt,
      });
    }
    return out;
  }

  watcherCount(convId) {
    try {
      return this.watchersOf(convId).length;
    } catch {
      return 0;
    }
  }

  markSeen(userId, convId, at = null) {
    let uid, cid;
    try {
      uid = cleanId(userId, 'userId');
      cid = cleanId(convId, 'convId');
    } catch {
      return false;
    }
    const bucket = this.state.watches[uid];
    if (!bucket || !bucket[cid]) return false;
    const ts = Number.isFinite(Number(at)) && Number(at) > 0
      ? Math.floor(Number(at))
      : Math.floor(Number(this.now()) || Date.now());
    if (ts <= (bucket[cid].lastSeenAt || 0)) return false;
    bucket[cid].lastSeenAt = ts;
    this._persist();
    return true;
  }

  recordActivity(convId, { kind = 'reply', at = null, authorId = null, summary = '' } = {}) {
    const cid = cleanId(convId, 'convId');
    const ts = Number.isFinite(Number(at)) && Number(at) > 0
      ? Math.floor(Number(at))
      : Math.floor(Number(this.now()) || Date.now());
    const prev = this.state.activity[cid] || null;
    const nextAt = prev ? Math.max(prev.at + 1, ts) : ts;
    this.state.activity[cid] = {
      at: nextAt,
      kind: kind === 'artifact' ? 'artifact' : 'reply',
      authorId: typeof authorId === 'string' && authorId.trim() ? authorId.trim().slice(0, MAX_ID_LEN) : null,
      summary: String(summary || '').slice(0, MAX_SUMMARY_LEN),
    };
    // Only persist activity for conversations that currently have watchers (keeps the file compact).
    if (this.watcherCount(cid) > 0) this._persist();
    return this.state.activity[cid];
  }

  getActivity(convId) {
    try {
      const cid = cleanId(convId, 'convId');
      return this.state.activity[cid] ? { ...this.state.activity[cid] } : null;
    } catch {
      return null;
    }
  }

  rewriteUser(fromId, toId) {
    const from = cleanId(fromId, 'fromId');
    const to = cleanId(toId, 'toId');
    if (from === to) return false;
    let changed = false;
    const src = this.state.watches[from];
    if (src) {
      if (!this.state.watches[to]) this.state.watches[to] = {};
      for (const [cid, rec] of Object.entries(src)) {
        const cur = this.state.watches[to][cid];
        if (!cur) {
          this.state.watches[to][cid] = { ...rec };
        } else {
          this.state.watches[to][cid] = {
            notifyOnReply: cur.notifyOnReply || rec.notifyOnReply,
            notifyOnArtifact: cur.notifyOnArtifact || rec.notifyOnArtifact,
            watchedAt: Math.min(cur.watchedAt || rec.watchedAt, rec.watchedAt || cur.watchedAt),
            lastSeenAt: Math.max(cur.lastSeenAt || 0, rec.lastSeenAt || 0),
          };
        }
      }
      delete this.state.watches[from];
      changed = true;
    }
    for (const act of Object.values(this.state.activity)) {
      if (act && act.authorId === from) {
        act.authorId = to;
        changed = true;
      }
    }
    if (changed) this._persist();
    return changed;
  }

  removeUser(userId) {
    let uid;
    try { uid = cleanId(userId, 'userId'); } catch { return false; }
    if (!this.state.watches[uid]) return false;
    delete this.state.watches[uid];
    this._persist();
    return true;
  }

  removeConversation(convId) {
    let cid;
    try { cid = cleanId(convId, 'convId'); } catch { return false; }
    let changed = false;
    for (const [uid, bucket] of Object.entries(this.state.watches)) {
      if (bucket && bucket[cid]) {
        delete bucket[cid];
        if (!Object.keys(bucket).length) delete this.state.watches[uid];
        changed = true;
      }
    }
    if (this.state.activity[cid]) {
      delete this.state.activity[cid];
      changed = true;
    }
    if (changed) this._persist();
    return changed;
  }
}

function createWatchStore(opts = {}) {
  return new ConversationWatchStore(opts);
}

module.exports = {
  STORE_VERSION,
  ConversationWatchStore,
  createWatchStore,
};
