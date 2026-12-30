'use strict';
// artifact-index.js — Derived SQLite + FTS5 catalog and durable curation store
// for the Artifact Gallery (design/67, design/106).
//
// Separation of state:
//   - Derived cache: ~/.cache/chattering/artifacts.db (disposable, rebuildable from
//     sessions + disk stats + shares + checkpoints). Keeps /api/sessions lean and
//     powers <10ms filtering + full-text FTS5 + GPU semantic search.
//   - Durable human curation: ~/notes/chattering/artifacts-meta.json (per-person
//     pins/stars, tags, custom titles, hidden flags, promoted files, open counts,
//     and custom cover hashes; survives cache wipes).

const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');

let DatabaseSync = null;
try { ({ DatabaseSync } = require('node:sqlite')); } catch {}

const SCHEMA_VERSION = 2;
const MARK_OPEN = '\u0001';
const MARK_CLOSE = '\u0002';

const KIND_ALIASES = {
  img: 'image', picture: 'image', photo: 'image', png: 'image', jpg: 'image',
  doc: 'markdown', md: 'markdown', document: 'markdown', note: 'markdown',
  html: 'web', page: 'web', site: 'web', app: 'web',
  deck: 'slides', presentation: 'slides',
  inline: 'widget',
  vid: 'video', mp4: 'video', movie: 'video',
  sound: 'audio', wav: 'audio', mp3: 'audio', flac: 'audio', ogg: 'audio',
  drawing: 'svg',
};

const EXT_KIND = {
  '.html': 'web', '.htm': 'web',
  '.svg': 'svg',
  '.pdf': 'pdf',
  '.md': 'markdown', '.markdown': 'markdown', '.mdx': 'markdown', '.qmd': 'markdown', '.rmd': 'markdown',
  '.png': 'image', '.jpg': 'image', '.jpeg': 'image', '.gif': 'image', '.webp': 'image', '.avif': 'image', '.bmp': 'image', '.ico': 'image',
  '.mp4': 'video', '.m4v': 'video', '.webm': 'video', '.ogv': 'video', '.mov': 'video',
  '.mp3': 'audio', '.wav': 'audio', '.ogg': 'audio', '.oga': 'audio', '.opus': 'audio', '.m4a': 'audio', '.aac': 'audio', '.flac': 'audio', '.weba': 'audio',
};

const GENERIC_FILENAMES = new Set(['index.html', 'index.htm', 'readme.md', 'deck.json', 'artifact.html', 'page.html', 'main.html']);
const PLAN_FILENAMES = /^(?:implementation_plan|task|plan|todo|checklist|walkthrough_plan)\.md$/i;

const shaId = s => crypto.createHash('sha256').update(String(s || '')).digest('hex').slice(0, 20);
const normPath = p => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
const normTitleKey = t => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 80) || 'widget';

function inferKind(declaredType, absPath, isWidget, dirKind) {
  if (isWidget) return 'widget';
  if (declaredType && declaredType !== 'auto') {
    const k = KIND_ALIASES[declaredType] || declaredType;
    if (['web', 'slides', 'pdf', 'markdown', 'image', 'svg', 'video', 'audio', 'folder', 'text'].includes(k)) return k;
  }
  if (dirKind) return dirKind;
  const ext = path.extname(String(absPath || '')).toLowerCase();
  if (!ext) return 'web';
  return EXT_KIND[ext] || 'text';
}

function classifyOrigin(absPath, isWidget) {
  if (isWidget) return 'widget';
  const p = normPath(absPath);
  if (/\/\.gemini\/(?:antigravity-cli\/)?brain\//i.test(p)) return 'brain';
  if (p.startsWith('/tmp/') || /\/\.local\/share\/chattering\/loose\//i.test(p)) return 'scratch';
  return 'project';
}

function isPlanArtifact(absPath, rawTitle, requestFeedback) {
  if (requestFeedback) return true;
  const base = path.basename(String(absPath || ''));
  if (PLAN_FILENAMES.test(base)) return true;
  return false;
}

function humanizeFilename(absPath) {
  const base = path.basename(String(absPath || ''));
  const parent = path.basename(path.dirname(String(absPath || '')));
  if (GENERIC_FILENAMES.has(base.toLowerCase()) && parent && parent !== '/' && parent !== '.') {
    return parent.replace(/[-_]+/g, ' ').trim();
  }
  return base.replace(/\.[^.]+$/, '').replace(/[-_]+/g, ' ').trim() || base || 'Artifact';
}

// Clean Antigravity 120-char mid-word truncated paragraph summaries and bare filenames
// into crisp scannable titles + optional subtitles.
function deriveTitleAndSubtitle(rawTitle, extractedTitle, extractedExcerpt, absPath, isWidget) {
  const raw = String(rawTitle || '').replace(/\s+/g, ' ').trim();
  const ext = String(extractedTitle || '').replace(/\s+/g, ' ').trim();
  const base = absPath ? path.basename(absPath) : '';
  const isGeneric = !raw || GENERIC_FILENAMES.has(raw.toLowerCase()) || (base && raw.toLowerCase() === base.toLowerCase());
  const looksLikeTruncatedParagraph = raw.length >= 96 && !raw.includes('·') && !raw.includes('—') && (raw.length >= 116 || raw.split(/\s+/).length >= 15);

  let title = raw;
  let subtitle = String(extractedExcerpt || '').replace(/\s+/g, ' ').trim();

  if (isGeneric) {
    title = ext || (isWidget ? 'Widget' : humanizeFilename(absPath));
  } else if (looksLikeTruncatedParagraph) {
    if (ext && ext.length <= 96) {
      title = ext;
      if (!subtitle) subtitle = raw;
    } else if (!isWidget && absPath) {
      const hum = humanizeFilename(absPath);
      if (hum.length >= 3 && hum.length <= 72) {
        title = hum.replace(/\b\w/g, c => c.toUpperCase());
        if (!subtitle) subtitle = raw;
      }
    }
  }
  if (!title) title = isWidget ? 'Widget' : (humanizeFilename(absPath) || 'Artifact');
  if (subtitle && subtitle.toLowerCase() === title.toLowerCase()) subtitle = '';
  return { title: title.slice(0, 140), subtitle: subtitle.slice(0, 260) };
}

function parseSinceDuration(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return null;
  const m = /^(\d+)\s*(h|d|w|m|y)$/.exec(s);
  if (m) {
    const n = Number(m[1]);
    const mult = { h: 3600e3, d: 86400e3, w: 7 * 86400e3, m: 30 * 86400e3, y: 365 * 86400e3 }[m[2]];
    return new Date(Date.now() - n * mult).toISOString();
  }
  const t = Date.parse(s);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

function parseGalleryQuery(raw) {
  const filters = { kinds: [], tags: [], areas: [], projects: [], flags: new Set(), after: null, before: null };
  const phrases = [];
  const terms = [];
  let rest = String(raw || '');
  rest = rest.replace(/(\w+):("[^"]*"|\S+)/g, (m, field, val) => {
    const f = field.toLowerCase();
    const v = val.replace(/^"|"$/g, '').trim();
    const vl = v.toLowerCase();
    if (f === 'is' || f === 'kind' || f === 'type') {
      if (['pinned', 'starred', 'published', 'shared', 'missing', 'snapshot', 'archived', 'live', 'brain', 'plan', 'scratch', 'hidden'].includes(vl)) {
        filters.flags.add(vl === 'starred' ? 'pinned' : vl === 'shared' ? 'published' : vl === 'archived' ? 'snapshot' : vl);
      } else {
        const mapped = KIND_ALIASES[vl] || vl;
        if (['web', 'slides', 'pdf', 'markdown', 'image', 'svg', 'video', 'audio', 'widget', 'folder', 'text'].includes(mapped)) {
          filters.kinds.push(mapped);
        }
      }
      return ' ';
    }
    if (f === 'area') { if (v) filters.areas.push(v); return ' '; }
    if (f === 'tag') { if (v) filters.tags.push(vl); return ' '; }
    if (f === 'in' || f === 'project' || f === 'p') { if (v) filters.projects.push(v); return ' '; }
    if (f === 'after' || f === 'since') { const d = parseSinceDuration(v); if (d) filters.after = d; return ' '; }
    if (f === 'before') { const d = parseSinceDuration(v); if (d) filters.before = d; return ' '; }
    return m;
  });
  rest = rest.replace(/"([^"]*)"/g, (_, p) => { if (p.trim()) phrases.push(p.trim()); return ' '; });
  for (const t of rest.split(/\s+/)) if (t) terms.push(t);
  return { terms, phrases, filters };
}

class ArtifactIndex {
  // deps: {
  //   dbPath, metaPath,
  //   getIndex(), getProjectName(entry, key), movedFolder(p),
  //   isShadowed(key, entry), areaForPath(project, absPath, conv),
  //   listShares(), hasCheckpoint(convKey, absPath),
  //   statBatchByPath(paths), inspectPath(absPath, declaredType),
  //   readAssistantContext(convKey, callId),
  //   semanticFetch?, semanticEnabled?, semanticNs?,
  //   onChanged?()
  // }
  constructor(deps) {
    this.deps = deps;
    this.dbPath = deps.dbPath;
    this.metaPath = deps.metaPath;
    this.db = null;
    this.meta = { v: 1, users: {} };
    this.lastSyncRev = -1;
    this.lastLivenessAt = 0;
    this.livenessTtlMs = Number(deps.livenessTtlMs) || 60_000;
    this.syncing = null;
    this.enriching = false;
    this.inspectedAt = new Map(); // id -> ts
    this._initDb();
    this._loadMeta();
  }

  // hub-own: initialize derived SQLite + FTS5 cache for artifacts
  _initDb() {
    if (!DatabaseSync) return;
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA journal_mode=WAL');
    this.db.exec('PRAGMA synchronous=NORMAL');
    this.db.exec('PRAGMA busy_timeout=10000');
    const v = this.db.prepare('PRAGMA user_version').get().user_version;
    if (v !== SCHEMA_VERSION) {
      this.db.exec('DROP TABLE IF EXISTS artifacts_fts; DROP TABLE IF EXISTS artifacts; DROP TABLE IF EXISTS artifact_semsync;');
      this.db.exec(`
        CREATE TABLE artifacts (
          id TEXT PRIMARY KEY,
          is_widget INTEGER NOT NULL DEFAULT 0,
          path TEXT NOT NULL DEFAULT '',
          kind TEXT NOT NULL DEFAULT 'text',
          project TEXT NOT NULL DEFAULT '',
          area TEXT NOT NULL DEFAULT '',
          rel_folder TEXT NOT NULL DEFAULT '',
          origin TEXT NOT NULL DEFAULT 'project',
          liveness TEXT NOT NULL DEFAULT 'live',
          is_plan INTEGER NOT NULL DEFAULT 0,
          title TEXT NOT NULL DEFAULT '',
          raw_title TEXT NOT NULL DEFAULT '',
          subtitle TEXT NOT NULL DEFAULT '',
          tags TEXT NOT NULL DEFAULT '',
          conv_key TEXT NOT NULL DEFAULT '',
          conv_title TEXT NOT NULL DEFAULT '',
          conv_count INTEGER NOT NULL DEFAULT 1,
          widget_call TEXT NOT NULL DEFAULT '',
          widget_eid TEXT NOT NULL DEFAULT '',
          version_count INTEGER NOT NULL DEFAULT 1,
          first_ts TEXT NOT NULL DEFAULT '',
          updated_ts TEXT NOT NULL DEFAULT '',
          content_sig TEXT NOT NULL DEFAULT '',
          meta_json TEXT NOT NULL DEFAULT '{}',
          convs_json TEXT NOT NULL DEFAULT '[]',
          versions_json TEXT NOT NULL DEFAULT '[]',
          text TEXT NOT NULL DEFAULT '',
          thumb_hash TEXT NOT NULL DEFAULT '',
          thumb_mime TEXT NOT NULL DEFAULT '',
          has_sprite INTEGER NOT NULL DEFAULT 0,
          source_account TEXT NOT NULL DEFAULT 'owner',
          promoted_by TEXT NOT NULL DEFAULT ''
        );
        CREATE INDEX idx_artifacts_project ON artifacts(project, updated_ts DESC);
        CREATE INDEX idx_artifacts_path ON artifacts(path);
        CREATE VIRTUAL TABLE artifacts_fts USING fts5(
          title, subtitle, tags, path, area, conv_title, text,
          content='artifacts', content_rowid='rowid', tokenize='unicode61'
        );
        CREATE TABLE artifact_semsync (
          id TEXT PRIMARY KEY,
          sig TEXT NOT NULL
        );
      `);
      this.db.exec('PRAGMA user_version = ' + SCHEMA_VERSION);
    }
    this._prepareStmts();
  }

  _prepareStmts() {
    if (!this.db) return;
    this._getById = this.db.prepare('SELECT rowid, * FROM artifacts WHERE id = ?');
    this._getAll = this.db.prepare('SELECT * FROM artifacts ORDER BY updated_ts DESC');
    this._getByProject = this.db.prepare('SELECT * FROM artifacts WHERE project = ? ORDER BY updated_ts DESC');
    this._upsert = this.db.prepare(`
      INSERT INTO artifacts (
        id, is_widget, path, kind, project, area, rel_folder, origin, liveness, is_plan,
        title, raw_title, subtitle, tags, conv_key, conv_title, conv_count, widget_call, widget_eid,
        version_count, first_ts, updated_ts, content_sig, meta_json, convs_json, versions_json,
        text, thumb_hash, thumb_mime, has_sprite, source_account, promoted_by
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?
      ) ON CONFLICT(id) DO UPDATE SET
        is_widget=excluded.is_widget, path=excluded.path, kind=excluded.kind,
        project=excluded.project, area=excluded.area, rel_folder=excluded.rel_folder,
        origin=excluded.origin, liveness=excluded.liveness, is_plan=excluded.is_plan,
        title=excluded.title, raw_title=excluded.raw_title, subtitle=excluded.subtitle, tags=excluded.tags,
        conv_key=excluded.conv_key, conv_title=excluded.conv_title, conv_count=excluded.conv_count,
        widget_call=excluded.widget_call, widget_eid=excluded.widget_eid,
        version_count=excluded.version_count, first_ts=excluded.first_ts, updated_ts=excluded.updated_ts,
        content_sig=CASE WHEN excluded.content_sig != '' THEN excluded.content_sig ELSE artifacts.content_sig END,
        meta_json=excluded.meta_json, convs_json=excluded.convs_json, versions_json=excluded.versions_json,
        text=CASE WHEN excluded.text != '' THEN excluded.text ELSE artifacts.text END,
        thumb_hash=CASE WHEN excluded.thumb_hash != '' THEN excluded.thumb_hash ELSE artifacts.thumb_hash END,
        thumb_mime=CASE WHEN excluded.thumb_mime != '' THEN excluded.thumb_mime ELSE artifacts.thumb_mime END,
        has_sprite=CASE WHEN excluded.has_sprite > 0 THEN excluded.has_sprite ELSE artifacts.has_sprite END,
        source_account=excluded.source_account,
        promoted_by=excluded.promoted_by
    `);
    this._delById = this.db.prepare('DELETE FROM artifacts WHERE id = ?');
    this._delFts = this.db.prepare("INSERT INTO artifacts_fts(artifacts_fts, rowid, title, subtitle, tags, path, area, conv_title, text) VALUES ('delete', ?, ?, ?, ?, ?, ?, ?, ?)");
    this._insFts = this.db.prepare('INSERT INTO artifacts_fts(rowid, title, subtitle, tags, path, area, conv_title, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    this._updThumb = this.db.prepare('UPDATE artifacts SET thumb_hash = ?, thumb_mime = ?, has_sprite = ? WHERE id = ?');
    this._updLiveness = this.db.prepare('UPDATE artifacts SET liveness = ? WHERE id = ?');
  }

  // hub-own: load durable human curation metadata (pins, tags, renames, promoted files)
  _loadMeta() {
    try {
      const raw = fs.readFileSync(this.metaPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        this.meta = { v: 1, users: parsed.users && typeof parsed.users === 'object' ? parsed.users : {} };
      }
    } catch {
      this.meta = { v: 1, users: {} };
    }
  }

  // hub-own: atomically persist durable human curation metadata
  _saveMeta() {
    try {
      fs.mkdirSync(path.dirname(this.metaPath), { recursive: true, mode: 0o700 });
      const tmp = `${this.metaPath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.meta, null, 2) + '\n', { mode: 0o600 });
      fs.renameSync(tmp, this.metaPath);
    } catch (e) {
      console.error('[artifact-index] save meta failed:', e.message);
    }
  }

  _userBucket(userId) {
    const uid = String(userId || 'owner');
    if (!this.meta.users[uid]) this.meta.users[uid] = { items: {}, promoted: [] };
    const b = this.meta.users[uid];
    if (!b.items || typeof b.items !== 'object') b.items = {};
    if (!Array.isArray(b.promoted)) b.promoted = [];
    return b;
  }

  getUserItemMeta(userId, id) {
    const b = this._userBucket(userId);
    return b.items[id] || {};
  }

  updateUserItemMeta(userId, id, patch = {}) {
    const b = this._userBucket(userId);
    const cur = { ...(b.items[id] || {}) };
    if ('pinned' in patch) {
      cur.pinned = !!patch.pinned;
      cur.pinnedAt = cur.pinned ? Date.now() : 0;
    }
    if ('hidden' in patch) cur.hidden = !!patch.hidden;
    if ('customTitle' in patch) {
      const t = String(patch.customTitle || '').trim().slice(0, 140);
      if (t) cur.customTitle = t; else delete cur.customTitle;
    }
    if ('note' in patch) {
      const n = String(patch.note || '').trim().slice(0, 300);
      if (n) cur.note = n; else delete cur.note;
    }
    if ('tags' in patch && Array.isArray(patch.tags)) {
      const clean = [...new Set(patch.tags.map(t => String(t || '').trim().toLowerCase().replace(/[^a-z0-9._ -]/g, '').slice(0, 32)).filter(Boolean))].slice(0, 12);
      if (clean.length) cur.tags = clean; else delete cur.tags;
    }
    if (patch.recordOpen) {
      cur.openCount = (Number(cur.openCount) || 0) + 1;
      cur.lastOpenedAt = Date.now();
    }
    if ('customThumbHash' in patch) {
      if (patch.customThumbHash) {
        cur.customThumbHash = String(patch.customThumbHash);
        cur.customThumbMime = String(patch.customThumbMime || 'image/webp');
      } else {
        delete cur.customThumbHash;
        delete cur.customThumbMime;
      }
    }
    b.items[id] = cur;
    this._saveMeta();
    // Refresh FTS tags/title for this row if it exists in DB.
    if (this.db) {
      const row = this._getById.get(id);
      if (row) {
        const nextTags = this._allTagsForId(id);
        try {
          this._delFts.run(row.rowid, row.title || '', row.subtitle || '', row.tags || '', row.path || '', row.area || '', row.conv_title || '', row.text || '');
        } catch {}
        this.db.prepare('UPDATE artifacts SET tags = ? WHERE id = ?').run(nextTags, id);
        this._insFts.run(row.rowid, row.title || '', row.subtitle || '', nextTags, row.path || '', row.area || '', row.conv_title || '', row.text || '');
      }
    }
    return cur;
  }

  promoteFile(userId, { absPath, project, title = '', remove = false }) {
    const p = path.resolve(String(absPath || ''));
    const id = 'f_' + shaId(normPath(p));
    const b = this._userBucket(userId);
    if (remove) {
      b.promoted = b.promoted.filter(x => x && x.id !== id && normPath(x.path) !== normPath(p));
      this._saveMeta();
      this.lastSyncRev = -1;
      return { id, promoted: false };
    }
    const existing = b.promoted.find(x => x && (x.id === id || normPath(x.path) === normPath(p)));
    const rec = {
      id,
      path: p,
      project: String(project || ''),
      title: String(title || '').trim().slice(0, 140),
      addedAt: new Date().toISOString(),
      by: String(userId || 'owner'),
    };
    if (existing) Object.assign(existing, rec);
    else b.promoted.push(rec);
    this._saveMeta();
    this.lastSyncRev = -1;
    return { id, promoted: true, record: rec };
  }

  _allTagsForId(id) {
    const tags = new Set();
    for (const u of Object.values(this.meta.users || {})) {
      const it = u && u.items && u.items[id];
      if (!it) continue;
      if (Array.isArray(it.tags)) for (const t of it.tags) tags.add(t);
      if (it.customTitle) tags.add(it.customTitle);
      if (it.note) tags.add(it.note);
    }
    return [...tags].join(' ');
  }

  _reindexFtsRow(row, oldRow = null) {
    if (!this.db) return;
    try {
      if (oldRow) {
        const oldTags = oldRow._tags || '';
        this._delFts.run(oldRow.rowid, oldRow.title || '', oldRow.subtitle || '', oldTags, oldRow.path || '', oldRow.area || '', oldRow.conv_title || '', oldRow.text || '');
      }
      const tags = this._allTagsForId(row.id);
      this._insFts.run(row.rowid, row.title || '', row.subtitle || '', tags, row.path || '', row.area || '', row.conv_title || '', row.text || '');
    } catch {}
  }

  // Rebuild/sync derived artifacts table from the hub's conversation index + promoted files.
  // Fast (<50ms for 4,000+ conversations) — only updates changed rows and uses TTL-gated
  // incremental liveness statting so unchanged artifacts never re-stat on every call.
  async sync(indexRev = 0, { force = false, checkLiveness = true, forceLiveness = false } = {}) {
    if (!this.db) return;
    if (!force && !forceLiveness && indexRev === this.lastSyncRev) return;
    if (this.syncing) return this.syncing;
    this.syncing = this._doSync(indexRev, { checkLiveness, forceLiveness }).finally(() => { this.syncing = null; });
    return this.syncing;
  }

  livenessStale() {
    return !this.lastLivenessAt || (Date.now() - this.lastLivenessAt >= this.livenessTtlMs);
  }

  async _doSync(indexRev, { checkLiveness = true, forceLiveness = false } = {}) {
    const idx = this.deps.getIndex();
    const movedFolder = this.deps.movedFolder || (p => p);
    const isShadowed = this.deps.isShadowed || (() => false);
    const getProjectName = this.deps.getProjectName || ((e) => e.v2Project || '');
    const accountOfKey = this.deps.accountOfKey || (() => 'owner');
    const accountOfPath = typeof this.deps.accountOfPath === 'function' ? this.deps.accountOfPath : null;
    const accountOfUserId = typeof this.deps.accountOfUserId === 'function' ? this.deps.accountOfUserId : null;

    // Pass 1: collect all declared file directories so we can collapse dir/index.html & dir/deck.json into dir.
    const declaredDirs = new Set();
    const rawItems = [];
    for (const [key, entry] of Object.entries(idx)) {
      if (!entry || !Array.isArray(entry.artifacts) || !entry.artifacts.length) continue;
      if (entry.mirror || entry.hiddenFanout || isShadowed(key, entry)) continue;
      const project = getProjectName(entry, key) || '';
      const convTitle = String(entry.timelineTitle || entry.title || 'conversation').replace(/\s+/g, ' ').slice(0, 100);
      const acct = accountOfKey(key, entry) || 'owner';
      const cwdAcct = entry.cwd && accountOfPath ? accountOfPath(movedFolder(entry.cwd)) : 'owner';
      for (const a of entry.artifacts) {
        if (!a) continue;
        if (!a.widget && a.path) {
          const moved = movedFolder(a.path);
          const np = normPath(moved);
          if (!path.extname(np) || a.type === 'slides' || a.type === 'folder') declaredDirs.add(np);
          rawItems.push({ a, key, entry, project, convTitle, acct, cwdAcct, movedPath: np });
        } else if (a.widget) {
          rawItems.push({ a, key, entry, project, convTitle, acct, cwdAcct, movedPath: '' });
        }
      }
    }

    // Pass 2: deduplicate into canonical artifacts map.
    const byId = new Map();
    for (const item of rawItems) {
      const { a, key, entry, project, convTitle, acct, cwdAcct } = item;
      const ts = typeof a.ts === 'number' ? new Date(a.ts).toISOString() : String(a.ts || entry.lastTs || entry.firstTs || '');
      if (a.widget) {
        const wKey = normTitleKey(a.title);
        const id = 'w_' + shaId(`${key}|${wKey}`);
        const ver = { call: a.call || '', eid: a.eid || '', ts };
        const widgetAcct = (acct && acct !== 'owner') ? acct : (cwdAcct || 'owner');
        const cur = byId.get(id);
        if (!cur) {
          byId.set(id, {
            id, isWidget: true, path: '', declaredType: 'widget',
            project, rawTitle: String(a.title || 'Widget').slice(0, 140),
            convKey: key, convTitle, widgetCall: a.call || '', widgetEid: a.eid || '',
            firstTs: ts, updatedTs: ts, sourceAccount: widgetAcct,
            isPlan: false, promotedBy: '',
            convs: [{ key, title: convTitle, ts, call: a.call || '', eid: a.eid || '', agent: entry.v2Agent || String(entry.source || '').split('@')[0] }],
            versions: [ver],
          });
        } else {
          if (!cur.versions.some(v => v.call === ver.call)) cur.versions.push(ver);
          if (ts >= cur.updatedTs) {
            cur.updatedTs = ts;
            cur.widgetCall = a.call || cur.widgetCall;
            cur.widgetEid = a.eid || cur.widgetEid;
            cur.sourceAccount = widgetAcct;
            if (a.title) cur.rawTitle = String(a.title).slice(0, 140);
          }
          if (ts && (!cur.firstTs || ts < cur.firstTs)) cur.firstTs = ts;
        }
        continue;
      }

      // Collapse dir/index.html or dir/deck.json into dir when dir is also declared.
      let canonical = item.movedPath;
      const baseLower = path.basename(canonical).toLowerCase();
      if ((baseLower === 'index.html' || baseLower === 'deck.json') && declaredDirs.has(path.dirname(canonical))) {
        canonical = path.dirname(canonical);
      }
      const id = 'f_' + shaId(canonical);
      const pathAcct = canonical && accountOfPath ? accountOfPath(canonical) : 'owner';
      const itemAcct = (acct && acct !== 'owner') ? acct : ((pathAcct && pathAcct !== 'owner') ? pathAcct : (cwdAcct || 'owner'));
      const isGenericTitle = !a.title || GENERIC_FILENAMES.has(String(a.title).trim().toLowerCase());
      const convRef = {
        key, title: convTitle, ts, call: a.call || '', eid: a.eid || '',
        agent: entry.v2Agent || String(entry.source || '').split('@')[0],
      };
      const cur = byId.get(id);
      if (!cur) {
        byId.set(id, {
          id, isWidget: false, path: canonical, declaredType: a.type || 'auto',
          project, rawTitle: String(a.title || '').slice(0, 140),
          convKey: key, convTitle, widgetCall: a.call || '', widgetEid: a.eid || '',
          firstTs: String(a.first || ts), updatedTs: ts, sourceAccount: itemAcct,
          isPlan: isPlanArtifact(canonical, a.title, a.requestFeedback), promotedBy: '',
          convs: [convRef], versions: [],
        });
      } else {
        if (!cur.convs.some(c => c.key === key)) cur.convs.push(convRef);
        else {
          const prevC = cur.convs.find(c => c.key === key);
          if (ts > prevC.ts) Object.assign(prevC, convRef);
        }
        if (ts > cur.updatedTs) {
          cur.updatedTs = ts;
          cur.convKey = key;
          cur.convTitle = convTitle;
          cur.widgetCall = a.call || cur.widgetCall;
          cur.widgetEid = a.eid || cur.widgetEid;
          cur.sourceAccount = itemAcct;
          if (project) cur.project = project;
          if (!isGenericTitle) cur.rawTitle = String(a.title).slice(0, 140);
        } else if (GENERIC_FILENAMES.has(cur.rawTitle.toLowerCase()) && !isGenericTitle) {
          cur.rawTitle = String(a.title).slice(0, 140);
        }
        if (a.type && a.type !== 'auto' && cur.declaredType === 'auto') cur.declaredType = a.type;
        if (ts && (!cur.firstTs || ts < cur.firstTs)) cur.firstTs = ts;
      }
    }

    // Pass 3: include user-promoted files (from Files/Made).
    for (const [uid, bucket] of Object.entries(this.meta.users || {})) {
      const uAcct = accountOfUserId ? accountOfUserId(uid) : 'owner';
      for (const p of (bucket && bucket.promoted) || []) {
        if (!p || !p.path) continue;
        const canonical = normPath(movedFolder(p.path));
        const id = 'f_' + shaId(canonical);
        if (byId.has(id)) {
          byId.get(id).promotedBy = byId.get(id).promotedBy || uid;
          continue;
        }
        const pAcct = accountOfPath ? accountOfPath(canonical) : 'owner';
        const promotedAcct = (uAcct && uAcct !== 'owner') ? uAcct : (pAcct || 'owner');
        byId.set(id, {
          id, isWidget: false, path: canonical, declaredType: 'auto',
          project: p.project || '', rawTitle: p.title || path.basename(canonical),
          convKey: '', convTitle: 'Pinned from Files', widgetCall: '', widgetEid: '',
          firstTs: p.addedAt || '', updatedTs: p.addedAt || '', sourceAccount: promotedAcct,
          isPlan: false, promotedBy: uid, convs: [], versions: [],
        });
      }
    }

    // Load existing rows first so Pass 4 can stat only new/changed paths when liveness cache is warm.
    const existingRows = new Map();
    for (const r of this.db.prepare('SELECT rowid, * FROM artifacts').all()) {
      existingRows.set(r.id, r);
    }

    // Pass 4: batched liveness check for file artifacts (grouped by actor).
    let statsByPath = {};
    if (checkLiveness && typeof this.deps.statBatchByPath === 'function') {
      const fullLiveness = forceLiveness || existingRows.size === 0 || (Date.now() - this.lastLivenessAt >= this.livenessTtlMs);
      const filePaths = [];
      for (const it of byId.values()) {
        if (it.isWidget || !it.path) continue;
        if (fullLiveness) {
          filePaths.push(it.path);
        } else {
          const prev = existingRows.get(it.id);
          if (!prev || prev.updated_ts !== it.updatedTs) filePaths.push(it.path);
        }
      }
      if (filePaths.length) {
        try { statsByPath = await this.deps.statBatchByPath(filePaths); } catch {}
      }
      if (fullLiveness) this.lastLivenessAt = Date.now();
    }

    // Pass 5: upsert into SQLite + maintain FTS5 cleanly.
    const toDelete = [];
    for (const id of existingRows.keys()) if (!byId.has(id)) toDelete.push(id);

    const areaForPath = typeof this.deps.beginSyncAreaResolver === 'function'
      ? this.deps.beginSyncAreaResolver()
      : (this.deps.areaForPath || (() => ({ area: '', relFolder: '' })));
    const hasCheckpoint = this.deps.hasCheckpoint || (() => false);

    // Check checkpoints only for non-existent paths (batched when supported).
    const snapshotChecks = new Map();
    const missingForCheck = [];
    for (const it of byId.values()) {
      if (it.isWidget || !it.path) continue;
      const st = statsByPath[it.path];
      if (st && st.exists === false && it.convKey) missingForCheck.push(it);
    }
    if (missingForCheck.length) {
      if (typeof this.deps.hasCheckpointBatch === 'function') {
        try {
          const found = await this.deps.hasCheckpointBatch(missingForCheck);
          if (found) {
            for (const id of found) snapshotChecks.set(id, true);
          }
        } catch {}
      } else {
        for (const it of missingForCheck) {
          try {
            const ok = await hasCheckpoint(it.convKey, it.path);
            if (ok) snapshotChecks.set(it.id, true);
          } catch {}
        }
      }
    }

    this.db.exec('BEGIN');
    try {
      for (const id of toDelete) {
        const old = existingRows.get(id);
        if (old) {
          try {
            this._delFts.run(old.rowid, old.title || '', old.subtitle || '', old.tags || '', old.path || '', old.area || '', old.conv_title || '', old.text || '');
          } catch {}
        }
        this._delById.run(id);
      }

      for (const it of byId.values()) {
        const prev = existingRows.get(it.id) || null;
        let prevMeta = {};
        if (prev && prev.meta_json) { try { prevMeta = JSON.parse(prev.meta_json); } catch {} }
        const st = !it.isWidget && it.path ? statsByPath[it.path] : null;
        const liveness = it.isWidget
          ? 'live'
          : st ? (st.exists ? 'live' : (snapshotChecks.get(it.id) ? 'snapshot' : 'missing'))
          : (prev ? prev.liveness : 'live');
        const dirKind = st && st.exists && st.isDir ? st.dirKind : null;
        const kind = inferKind(it.declaredType, it.path, it.isWidget, dirKind);
        const origin = classifyOrigin(it.path, it.isWidget);
        const loc = areaForPath(it.project, it.path, it.convKey) || { area: '', relFolder: '' };
        const area = loc.area || '';
        const relFolder = loc.relFolder || '';

        const contentSig = st && st.exists
          ? `${st.size}:${Math.round(st.mtimeMs)}:${st.ino}`
          : (prev ? prev.content_sig : '');

        const { title, subtitle } = deriveTitleAndSubtitle(
          it.rawTitle,
          prevMeta.extractedTitle || '',
          prevMeta.excerpt || '',
          it.path,
          it.isWidget
        );

        it.convs.sort((a, b) => String(b.ts || '').localeCompare(String(a.ts || '')));
        it.versions.sort((a, b) => String(b.ts || '').localeCompare(String(a.ts || '')));
        const versionCount = it.isWidget ? Math.max(1, it.versions.length) : Math.max(1, Number(prevMeta.versionCount) || 1);

        const nextMeta = { ...prevMeta };
        if (st && st.exists) {
          nextMeta.size = st.size;
          nextMeta.mtimeMs = st.mtimeMs;
          nextMeta.isDir = !!st.isDir;
        }
        const metaJson = JSON.stringify(nextMeta);
        const convsJson = JSON.stringify(it.convs.slice(0, 20));
        const versionsJson = JSON.stringify(it.versions.slice(0, 30));

        // If content changed on disk, clear stale thumb_hash so a fresh thumbnail will be generated.
        const contentChanged = !!(prev && contentSig && prev.content_sig && prev.content_sig !== contentSig);
        const thumbHash = contentChanged ? '' : (prev ? prev.thumb_hash : '');
        const thumbMime = contentChanged ? '' : (prev ? prev.thumb_mime : '');
        const hasSprite = contentChanged ? 0 : (prev ? prev.has_sprite : 0);

        const changed = !prev
          || prev.title !== title || prev.subtitle !== subtitle || prev.kind !== kind
          || prev.project !== it.project || prev.area !== area || prev.rel_folder !== relFolder
          || prev.liveness !== liveness || prev.updated_ts !== it.updatedTs
          || prev.conv_count !== Math.max(1, it.convs.length) || prev.version_count !== versionCount
          || prev.content_sig !== contentSig || prev.meta_json !== metaJson
          || prev.source_account !== it.sourceAccount || prev.promoted_by !== it.promotedBy;

        if (!changed) continue;

        const nextTags = this._allTagsForId(it.id);
        if (prev) {
          try {
            this._delFts.run(prev.rowid, prev.title || '', prev.subtitle || '', prev.tags || '', prev.path || '', prev.area || '', prev.conv_title || '', prev.text || '');
          } catch {}
        }

        this._upsert.run(
          it.id, it.isWidget ? 1 : 0, it.path, kind, it.project, area, relFolder, origin, liveness, it.isPlan ? 1 : 0,
          title, it.rawTitle, subtitle, nextTags, it.convKey, it.convTitle, Math.max(1, it.convs.length),
          it.widgetCall, it.widgetEid, versionCount, it.firstTs, it.updatedTs, contentSig,
          metaJson, convsJson, versionsJson,
          prev && !contentChanged ? prev.text : '',
          thumbHash, thumbMime, hasSprite, it.sourceAccount, it.promotedBy
        );

        const fresh = this._getById.get(it.id);
        if (fresh) {
          this._insFts.run(fresh.rowid, fresh.title || '', fresh.subtitle || '', fresh.tags || '', fresh.path || '', fresh.area || '', fresh.conv_title || '', fresh.text || '');
        }
      }
      this.db.exec('COMMIT');
    } catch (e) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw e;
    }

    this.lastSyncRev = indexRev;
  }

  // Select live non-widget artifact IDs whose current content_sig has not yet been inspected.
  listUninspectedIds({ project = '', limit = 16 } = {}) {
    if (!this.db) return [];
    const scanLimit = Math.max(limit * 6, 120);
    const rows = project
      ? this.db.prepare("SELECT id, content_sig, meta_json FROM artifacts WHERE project = ? AND is_widget = 0 AND liveness = 'live' ORDER BY updated_ts DESC LIMIT ?").all(project, scanLimit)
      : this.db.prepare("SELECT id, content_sig, meta_json FROM artifacts WHERE is_widget = 0 AND liveness = 'live' ORDER BY updated_ts DESC LIMIT ?").all(scanLimit);
    const now = Date.now();
    const out = [];
    for (const r of rows) {
      let m = {};
      try { m = JSON.parse(r.meta_json || '{}'); } catch {}
      if (m.inspectedSig && m.inspectedSig === r.content_sig) continue;
      const lastTry = this.inspectedAt.get(r.id) || 0;
      if (now - lastTry < 60_000) continue;
      out.push(r.id);
      if (out.length >= limit) break;
    }
    return out;
  }

  // Lazily inspect live file artifacts (extract headings, excerpts, dimensions, page/slide/duration
  // counts, and full searchable text) via actor.op('artifact.inspect').
  async enrichBatch({ project = '', limit = 16, ids = null, onEnriched = null } = {}) {
    if (!this.db || this.enriching || typeof this.deps.inspectPath !== 'function') return 0;
    this.enriching = true;
    let done = 0;
    const updates = [];
    const introCache = new Map();
    try {
      let rows;
      if (Array.isArray(ids) && ids.length) {
        rows = ids.slice(0, limit).map(id => this._getById.get(id)).filter(Boolean);
      } else if (project) {
        rows = this.db.prepare("SELECT rowid, * FROM artifacts WHERE project = ? AND is_widget = 0 AND liveness = 'live' ORDER BY updated_ts DESC LIMIT ?").all(project, limit * 4);
      } else {
        rows = this.db.prepare("SELECT rowid, * FROM artifacts WHERE is_widget = 0 AND liveness = 'live' ORDER BY updated_ts DESC LIMIT ?").all(limit * 4);
      }

      const need = [];
      for (const r of rows) {
        let m = {};
        try { m = JSON.parse(r.meta_json || '{}'); } catch {}
        if (m.inspectedSig && m.inspectedSig === r.content_sig) continue;
        const lastTry = this.inspectedAt.get(r.id) || 0;
        if (Date.now() - lastTry < 60_000) continue;
        need.push({ r, m });
        if (need.length >= limit) break;
      }

      for (const { r, m } of need) {
        this.inspectedAt.set(r.id, Date.now());
        try {
          const info = await this.deps.inspectPath(r.path, r.kind);
          if (!info || !info.exists) {
            this._updLiveness.run('missing', r.id);
            continue;
          }
          // Grab surrounding assistant sentence from conversation for richer search on images/videos/charts.
          let ctxText = '';
          if (r.conv_key && typeof this.deps.readAssistantContext === 'function') {
            try { ctxText = await this.deps.readAssistantContext(r.conv_key, r.widget_call, introCache) || ''; } catch {}
          }
          const mergedMeta = { ...m, ...(info.meta || {}), inspectedSig: info.contentSig || r.content_sig };
          const { title, subtitle } = deriveTitleAndSubtitle(
            r.raw_title,
            mergedMeta.extractedTitle || '',
            mergedMeta.excerpt || ctxText || '',
            r.path,
            false
          );
          const fullText = [info.text || '', ctxText].filter(Boolean).join('\n').slice(0, 12000);
          try {
            this._delFts.run(r.rowid, r.title || '', r.subtitle || '', r.tags || '', r.path || '', r.area || '', r.conv_title || '', r.text || '');
          } catch {}
          const nextKind = info.kind || r.kind;
          const nextSig = info.contentSig || r.content_sig;
          this.db.prepare('UPDATE artifacts SET kind = ?, title = ?, subtitle = ?, content_sig = ?, meta_json = ?, text = ? WHERE id = ?')
            .run(nextKind, title, subtitle, nextSig, JSON.stringify(mergedMeta), fullText, r.id);
          const fresh = this._getById.get(r.id);
          if (fresh) {
            this._insFts.run(fresh.rowid, fresh.title || '', fresh.subtitle || '', fresh.tags || '', fresh.path || '', fresh.area || '', fresh.conv_title || '', fresh.text || '');
          }
          updates.push({
            id: r.id,
            project: r.project || '',
            key: r.conv_key || '',
            path: r.path || '',
            kind: nextKind,
            title,
            subtitle,
            contentSig: nextSig,
            meta: {
              size: mergedMeta.size || 0,
              width: mergedMeta.width || 0,
              height: mergedMeta.height || 0,
              pageCount: mergedMeta.pageCount || 0,
              slideCount: mergedMeta.slideCount || 0,
              durationSec: mergedMeta.durationSec || 0,
              words: mergedMeta.words || 0,
              readMin: mergedMeta.readMin || 0,
              headings: Array.isArray(mergedMeta.headings) ? mergedMeta.headings.slice(0, 6) : [],
              heroImage: mergedMeta.heroImage || '',
              isDir: !!mergedMeta.isDir,
            },
          });
          done++;
        } catch {}
        // Yield between items so background enrichment never stalls interactive requests.
        await new Promise(resolve => setImmediate(resolve));
      }
      if (done > 0) {
        if (typeof onEnriched === 'function') {
          try { onEnriched(updates); } catch {}
        }
        this.scheduleSemanticSync();
      }
    } finally {
      this.enriching = false;
    }
    return done;
  }

  recordThumb(id, thumbHash, thumbMime = 'image/webp', hasSprite = false, durationSec = 0) {
    if (!this.db || !id || !thumbHash) return;
    this._updThumb.run(thumbHash, thumbMime, hasSprite ? 1 : 0, id);
    if (durationSec > 0) {
      const row = this._getById.get(id);
      if (row) {
        let m = {};
        try { m = JSON.parse(row.meta_json || '{}'); } catch {}
        if (!m.durationSec) {
          m.durationSec = durationSec;
          this.db.prepare('UPDATE artifacts SET meta_json = ? WHERE id = ?').run(JSON.stringify(m), id);
        }
      }
    }
  }

  getById(id) {
    if (!this.db || !id) return null;
    return this._getById.get(id) || null;
  }

  // Build active shares lookup map keyed by normalized file path (and folder for index.html).
  _sharesByPath() {
    const map = new Map();
    if (typeof this.deps.listShares !== 'function') return map;
    for (const s of this.deps.listShares() || []) {
      if (!s || s.revokedAt || !s.active) continue;
      const bestLink = (s.links && s.links[0] && s.links[0].url) || '';
      const info = {
        id: s.id,
        kind: s.kind,
        slug: s.slug || '',
        url: bestLink,
        access: s.access || 'link',
        opens: Number(s.opens) || 0,
      };
      const rawPath = (s.source && s.source.path) || s.path || '';
      if (!rawPath) continue;
      const np = normPath(rawPath);
      map.set(np, info);
      if (path.basename(np).toLowerCase() === 'index.html') map.set(path.dirname(np), info);
    }
    return map;
  }

  _hydrateRow(row, userId, sharesByPath) {
    let meta = {}, convs = [], versions = [];
    try { meta = JSON.parse(row.meta_json || '{}'); } catch {}
    try { convs = JSON.parse(row.convs_json || '[]'); } catch {}
    try { versions = JSON.parse(row.versions_json || '[]'); } catch {}
    const uMeta = this.getUserItemMeta(userId, row.id);
    const share = row.path ? (sharesByPath.get(row.path) || sharesByPath.get(row.path + '/index.html') || null) : null;
    const thumbHash = uMeta.customThumbHash || row.thumb_hash || '';
    const thumbMime = uMeta.customThumbMime || row.thumb_mime || '';
    return {
      id: row.id,
      widget: !!row.is_widget,
      path: row.path || '',
      kind: row.kind,
      project: row.project,
      area: row.area || '',
      relFolder: row.rel_folder || '',
      origin: row.origin || 'project',
      liveness: row.liveness || 'live',
      isPlan: !!row.is_plan,
      title: uMeta.customTitle || row.title || 'Artifact',
      hasCustomTitle: !!uMeta.customTitle,
      rawTitle: row.raw_title || '',
      subtitle: uMeta.note || row.subtitle || '',
      hasCustomNote: !!uMeta.note,
      key: row.conv_key || '',
      conversation: row.conv_title || '',
      conversations: row.conv_count || 1,
      convs,
      call: row.widget_call || '',
      eid: row.widget_eid || '',
      versionCount: row.version_count || 1,
      versions,
      firstTs: row.first_ts || '',
      ts: row.updated_ts || '',
      contentSig: row.content_sig || '',
      meta: {
        size: meta.size || 0,
        width: meta.width || 0,
        height: meta.height || 0,
        pageCount: meta.pageCount || 0,
        slideCount: meta.slideCount || 0,
        durationSec: meta.durationSec || 0,
        words: meta.words || 0,
        readMin: meta.readMin || 0,
        headings: Array.isArray(meta.headings) ? meta.headings.slice(0, 6) : [],
        heroImage: meta.heroImage || '',
        isDir: !!meta.isDir,
      },
      share,
      pinned: !!uMeta.pinned,
      pinnedAt: uMeta.pinnedAt || 0,
      hidden: !!uMeta.hidden,
      tags: Array.isArray(uMeta.tags) ? uMeta.tags : [],
      openCount: Number(uMeta.openCount) || 0,
      lastOpenedAt: Number(uMeta.lastOpenedAt) || 0,
      promoted: !!row.promoted_by,
      promotedBy: row.promoted_by || '',
      thumbHash,
      thumbMime,
      hasSprite: !!row.has_sprite,
      sourceAccount: row.source_account || 'owner',
    };
  }

  // Return authorized gallery manifest + computed facets (kinds, areas, folder clusters, tags, counts).
  list({ project = '', userId = 'owner', canSee = () => true, includeHidden = false } = {}) {
    if (!this.db) return { items: [], facets: { kinds: {}, areas: [], clusters: [], tags: [], projects: [], counts: {} } };
    const rows = project ? this._getByProject.all(project) : this._getAll.all();
    const shares = this._sharesByPath();
    const items = [];
    const kinds = {};
    const areaCounts = new Map();
    const clusterCounts = new Map();
    const tagCounts = new Map();
    const projCounts = new Map();
    let pinnedCount = 0, publishedCount = 0, missingCount = 0, planCount = 0, hiddenCount = 0;

    for (const r of rows) {
      if (!canSee(r)) continue;
      const it = this._hydrateRow(r, userId, shares);
      if (it.hidden) {
        hiddenCount++;
        if (!includeHidden) continue;
      }
      items.push(it);
      if (it.liveness === 'missing') missingCount++;
      else {
        kinds[it.kind] = (kinds[it.kind] || 0) + 1;
        if (it.pinned) pinnedCount++;
        if (it.share) publishedCount++;
        if (it.isPlan || it.origin === 'scratch') planCount++;
        if (it.area) areaCounts.set(it.area, (areaCounts.get(it.area) || 0) + 1);
        if (it.relFolder) {
          const seg = it.relFolder.split('/').slice(0, 2).join('/');
          if (seg && seg !== it.area) clusterCounts.set(seg, (clusterCounts.get(seg) || 0) + 1);
        }
        for (const t of it.tags) tagCounts.set(t, (tagCounts.get(t) || 0) + 1);
        if (it.project) projCounts.set(it.project, (projCounts.get(it.project) || 0) + 1);
      }
    }

    return {
      items,
      facets: {
        kinds,
        areas: [...areaCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([name, count]) => ({ name, count })),
        clusters: [...clusterCounts.entries()].filter(([, c]) => c >= 2).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([name, count]) => ({ name, count })),
        tags: [...tagCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 16).map(([name, count]) => ({ name, count })),
        projects: [...projCounts.entries()].sort((a, b) => b[1] - a[1]).map(([name, count]) => ({ name, count })),
        counts: { total: items.length, live: items.length - missingCount, pinned: pinnedCount, published: publishedCount, missing: missingCount, plans: planCount, hidden: hiddenCount },
      },
    };
  }

  // Tier-2 deep search: SQLite FTS5 BM25 + optional GPU ColBERT semantic blending (RRF).
  async search({ query = '', project = '', userId = 'owner', canSee = () => true, limit = 60 } = {}) {
    if (!this.db) return { hits: [], semantic: false };
    const parsed = parseGalleryQuery(query);
    const { terms, phrases, filters } = parsed;
    const effectiveProject = filters.projects[0] || project || '';
    const shares = this._sharesByPath();

    const ftsRank = new Map(); // id -> { score, snippet }
    if (terms.length || phrases.length) {
      const qTerm = s => '"' + String(s).replace(/"/g, '""') + '"';
      const parts = [
        ...phrases.map(qTerm),
        ...terms.map((t, i) => qTerm(t) + (i === terms.length - 1 && t.length >= 3 ? '*' : '')),
      ];
      const matchExpr = parts.join(' ');
      try {
        const sql = `
          SELECT a.id, bm25(artifacts_fts, 6.0, 3.0, 5.0, 2.5, 3.0, 2.0, 1.0) AS rank,
                 snippet(artifacts_fts, 6, '${MARK_OPEN}', '${MARK_CLOSE}', '…', 18) AS snip
          FROM artifacts_fts
          JOIN artifacts a ON a.rowid = artifacts_fts.rowid
          WHERE artifacts_fts MATCH ?
          ${effectiveProject ? 'AND a.project = ?' : ''}
          ORDER BY rank
          LIMIT ?
        `;
        const args = effectiveProject ? [matchExpr, effectiveProject, limit * 2] : [matchExpr, limit * 2];
        const rows = this.db.prepare(sql).all(...args);
        rows.forEach((r, idx) => {
          ftsRank.set(r.id, { rank: idx + 1, snippet: r.snip || '' });
        });
      } catch {}
    }

    // Optional GPU ColBERT semantic search over indexed artifact units.
    const semRank = new Map();
    let usedSemantic = false;
    const semText = [...phrases, ...terms].join(' ').trim();
    if (semText.length >= 3 && typeof this.deps.semanticEnabled === 'function' && this.deps.semanticEnabled() && typeof this.deps.semanticFetch === 'function') {
      try {
        const res = await this.deps.semanticFetch('/search', {
          ns: this.deps.semanticNs(),
          q: semText,
          k: Math.min(40, limit),
          filter: { kind: 'artifact', ...(effectiveProject ? { project: effectiveProject } : {}) },
        }, 2500);
        const hits = Array.isArray(res && res.hits) ? res.hits : [];
        if (hits.length) {
          usedSemantic = true;
          hits.forEach((h, idx) => {
            const aid = h && h.meta && h.meta.artifactId;
            if (aid && !semRank.has(aid)) semRank.set(aid, { rank: idx + 1, score: h.score || 0, snippet: (h.text || '').slice(0, 180) });
          });
        }
      } catch {}
    }

    const candidateIds = new Set([...ftsRank.keys(), ...semRank.keys()]);
    const out = [];
    for (const id of candidateIds) {
      const row = this._getById.get(id);
      if (!row || !canSee(row)) continue;
      if (effectiveProject && row.project !== effectiveProject) continue;
      const it = this._hydrateRow(row, userId, shares);
      if (filters.kinds.length && !filters.kinds.includes(it.kind)) continue;
      if (filters.areas.length && !filters.areas.some(a => it.area.toLowerCase().includes(a.toLowerCase()))) continue;
      if (filters.tags.length && !filters.tags.every(t => it.tags.includes(t))) continue;
      if (filters.flags.has('pinned') && !it.pinned) continue;
      if (filters.flags.has('published') && !it.share) continue;
      if (filters.flags.has('missing') && it.liveness !== 'missing') continue;
      if (filters.flags.has('snapshot') && it.liveness !== 'snapshot') continue;
      if (filters.flags.has('brain') && it.origin !== 'brain') continue;
      if (filters.flags.has('plan') && !it.isPlan) continue;
      if (filters.after && it.ts && it.ts < filters.after) continue;
      if (filters.before && it.ts && it.ts > filters.before) continue;

      const f = ftsRank.get(id);
      const s = semRank.get(id);
      // Reciprocal Rank Fusion (k = 40)
      const score = (f ? 1 / (40 + f.rank) : 0) + (s ? 0.85 / (40 + s.rank) : 0);
      out.push({
        id,
        score,
        via: f && s ? 'both' : f ? 'fts' : 'semantic',
        snippet: (f && f.snippet) || (s && s.snippet) || it.subtitle || '',
      });
    }
    out.sort((a, b) => b.score - a.score);
    return { hits: out.slice(0, limit), semantic: usedSemantic };
  }

  // Push enriched artifact summaries to the GPU ColBERT semantic service (resumable ledger).
  scheduleSemanticSync(delayMs = 4000) {
    if (!this.db || typeof this.deps.semanticEnabled !== 'function' || !this.deps.semanticEnabled()) return;
    if (this._semTimer) clearTimeout(this._semTimer);
    this._semTimer = setTimeout(() => { this._syncSemantic().catch(() => {}); }, delayMs);
    if (this._semTimer.unref) this._semTimer.unref();
  }

  async _syncSemantic() {
    if (!this.db || this._semRunning || !this.deps.semanticEnabled() || typeof this.deps.semanticFetch !== 'function') return;
    this._semRunning = true;
    try {
      const synced = new Map(this.db.prepare('SELECT id, sig FROM artifact_semsync').all().map(r => [r.id, r.sig]));
      const rows = this.db.prepare("SELECT * FROM artifacts WHERE liveness != 'missing' ORDER BY updated_ts DESC LIMIT 2000").all();
      const pending = [];
      for (const r of rows) {
        const sig = shaId(`${r.title}|${r.subtitle}|${r.area}|${r.conv_title}|${(r.text || '').slice(0, 1000)}`);
        if (synced.get(r.id) === sig) continue;
        pending.push({ r, sig });
        if (pending.length >= 48) break;
      }
      if (!pending.length) return;
      const ns = this.deps.semanticNs();
      const units = pending.map(({ r }) => ({
        id: `artifact|${r.id}`,
        text: [r.title, r.subtitle, r.project, r.area, r.conv_title, r.path ? path.basename(r.path) : '', (r.text || '').slice(0, 1200)].filter(Boolean).join('\n'),
        meta: { kind: 'artifact', artifactId: r.id, project: r.project || '', key: r.conv_key || '', title: r.title || '' },
      }));
      await this.deps.semanticFetch('/upsert', { ns, units }, 30000);
      const put = this.db.prepare('INSERT INTO artifact_semsync (id, sig) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET sig = excluded.sig');
      this.db.exec('BEGIN');
      for (const { r, sig } of pending) put.run(r.id, sig);
      this.db.exec('COMMIT');
      if (pending.length === 48) this.scheduleSemanticSync(1500);
    } catch {
    } finally {
      this._semRunning = false;
    }
  }

  close() {
    if (this._semTimer) { clearTimeout(this._semTimer); this._semTimer = null; }
    try { if (this.db) this.db.exec('PRAGMA wal_checkpoint(PASSIVE)'); } catch {}
    try { if (this.db) this.db.close(); } catch {}
    this.db = null;
  }
}

module.exports = { ArtifactIndex, parseGalleryQuery, deriveTitleAndSubtitle, inferKind, classifyOrigin, shaId, normPath, MARK_OPEN, MARK_CLOSE };
