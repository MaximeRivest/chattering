'use strict';
// Shared links (design/92): "anyone with the link can view / can edit", for
// one thing on this computer, served from it, with no account.
//
// A share is one record here: what (one file, live), the role the link
// gives (view or edit), who made it, until when. Every request a visitor
// makes passes one gate (this file): the link's secret proves they were
// given the link; the share must still be active; the person who made it
// must still have the right to what it names (checked again on every
// request, through deps.resolve). Nothing else on the computer is reachable
// from a share: no other file, no conversation, no agent, no command.
//
// The link:   <base>/s/<id>/#<secret>
//   - id: 16 lowercase base32 characters (80 bits). Lowercase so it can
//     become a host name later (<id>.<user>.rockfrog.site); it names the
//     share, it does not open it.
//   - secret: 22 base64url characters (128 bits), after '#', which a browser
//     never sends to any server: not in request lines, logs or Referer.
//     The page reads it and proves it once (POST /s/<id>/open); the answer
//     is a session cookie scoped to this share's path.
//   The secret is derived (HMAC of the id and a generation) from a key
//   kept in a file only this user can read, so the owner can copy the link
//   again at any time; "new link" bumps the generation, which kills the
//   old link and every session opened with it.
//
// Two kinds of share:
//   file          one Markdown document, live, view or edit (collab.js)
//   conversation  one conversation, view only, read in Chattering's own
//                 reader (share-page/viewer.js runs the app read-only);
//                 mode 'live' follows it as it grows, 'snapshot' shows it as
//                 it was when the link was made (a copy kept here). Anything
//                 that looks like a secret is hidden before it leaves.
//   publication   a frozen copy at its own address (publication-gate.js)
//   app           a web server running on this computer, at its own address,
//                 every request passed through to its port (app-proxy.js);
//                 made by the computer's owner only, for one person each
//
// Sessions: a signed cookie naming the share, its generation and a random
// visitor id. Stateless, but checked against the share on every request:
// revoking, expiring or changing the link takes effect at once, and open
// live connections are closed (closeShare).
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ID_RE = /^[a-z2-7]{16}$/;
const ROLES = ['view', 'comment', 'edit'];
const KINDS = ['file', 'conversation', 'publication', 'app'];
const appProxy = require('./app-proxy.js');
const PUB_TYPES = ['site', 'program'];
const ACCESS = ['link', 'public'];
// A publication's own address: <slug>.<computer's name>.<domain>.
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,28}[a-z0-9])?$/;
const SLUG_RESERVED = new Set(['www', 's', 'api', 'app', 'mail', 'admin', 'pub', 'static', 'cdn', 'assets', 'well-known', 'chattering', 'rockfrog', 'relay', 'login']);
const validSlug = s => SLUG_RE.test(String(s || '')) && !SLUG_RESERVED.has(s) && !String(s).includes('--');
const MODES = ['live', 'snapshot'];
const SESSION_MS = 30 * 24 * 3600e3;
const KEEP_REVOKED_MS = 30 * 24 * 3600e3;
const MAX_LIVE_PER_SHARE = 50;
const MAX_LIVE_TOTAL = 300;
const MESSAGE_MAX = 512 * 1024;               // one WebSocket message from a visitor
const BUDGET = { bytes: 4 * 1024 * 1024, perMs: 60e3 }; // what one visitor may send per minute
const ASSET_MAX = 25 * 1024 * 1024;
const IMAGE_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.svg', '.bmp', '.ico']);
const DISPLAY_EXT = new Set(['.html', '.htm']);
const EMBED_MAX = 64;
const COMMENT_TEXT_MAX = 2000;
const COMMENT_QUOTE_MAX = 100;
const COMMENT_RATE_MAX = 60; // max comment ops per visitor per minute

// Extract standalone relative `<iframe ... src="relative.html"></iframe>`
// embed paths from Markdown (outside YAML frontmatter and fenced code blocks).
// Returns unique normalized relative posix paths that stay inside the doc's folder.
function extractRelativeHtmlEmbeds(markdownText) {
  const lines = String(markdownText || '').split('\n');
  let i = 0;
  if (lines.length >= 3 && lines[0].trim() === '---') {
    for (let k = 1; k < lines.length; k++) {
      const t = lines[k].trim();
      if (t === '---' || t === '...') { i = k + 1; break; }
    }
  }
  const seen = new Set();
  const out = [];
  let fence = null;
  for (; i < lines.length; i++) {
    const line = lines[i];
    const fm = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
    if (!fence) {
      if (fm) { fence = fm[1]; continue; }
    } else {
      if (fm && fm[1][0] === fence[0] && fm[1].length >= fence.length && !fm[2].trim()) fence = null;
      continue;
    }
    const m = line.match(/^\s*<iframe\b([^>]*)>\s*<\/iframe>\s*$/i);
    if (!m) continue;
    const srcMatch = (m[1] || '').match(/\bsrc\s*=\s*(?:"([^"\s]+)"|'([^'\s]+)')/i);
    const raw = srcMatch ? (srcMatch[1] || srcMatch[2] || '') : '';
    const norm = normalizeRelativeEmbedPath(raw);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      out.push(norm);
      if (out.length >= EMBED_MAX) break;
    }
  }
  return out;
}

function normalizeRelativeEmbedPath(raw) {
  const clean = String(raw || '').split(/[?#]/)[0];
  if (!clean || /^[a-z][a-z0-9+.-]*:/i.test(clean) || clean.startsWith('/') || clean.includes('\0') || clean.includes('\\')) return null;
  let dec;
  try { dec = decodeURIComponent(clean); } catch { return null; }
  const norm = path.posix.normalize(dec);
  if (!norm || norm === '.' || norm === '..' || norm.startsWith('../') || norm.startsWith('/')) return null;
  const ext = path.posix.extname(norm).toLowerCase();
  if (!DISPLAY_EXT.has(ext)) return null;
  return norm;
}

function normalizeEmbedList(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set(), out = [];
  for (const item of list) {
    const norm = normalizeRelativeEmbedPath(item);
    if (norm && !seen.has(norm)) { seen.add(norm); out.push(norm); if (out.length >= EMBED_MAX) break; }
  }
  return out;
}

// ---- server-enforced portable Markdown comments (`<!--! ... !-->`) ----------
function sanitizeCommentText(raw) {
  return String(raw || '')
    .replace(/!-->/g, '!—>')
    .replace(/<!--/g, '<!—')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim()
    .slice(0, COMMENT_TEXT_MAX);
}
function sanitizeCommentQuote(raw) {
  return String(raw || '')
    .replace(/!-->/g, '')
    .replace(/<!--/g, '')
    .replace(/["\r\n]+/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim()
    .slice(0, COMMENT_QUOTE_MAX);
}
function sanitizeCommentAuthor(raw) {
  return String(raw || '')
    .replace(/!-->/g, '')
    .replace(/<!--/g, '')
    .replace(/[\[\]:\r\n<>]/g, '')
    .replace(/[ \t]+/g, ' ')
    .trim()
    .slice(0, 48) || 'Someone (via link)';
}
function formatCommentMarker({ author, quote = '', text }) {
  const body = sanitizeCommentText(text);
  if (!body) return '';
  const who = sanitizeCommentAuthor(author);
  const q = sanitizeCommentQuote(quote);
  return q ? `<!--! @${who} [on "${q}"]: ${body} !-->` : `<!--! @${who}: ${body} !-->`;
}
function findNearestExact(doc, needle, hintPos) {
  if (!needle) return -1;
  let best = -1, bestDist = Infinity, from = 0;
  for (;;) {
    const idx = doc.indexOf(needle, from);
    if (idx < 0) break;
    const dist = Math.abs(idx - (Number(hintPos) || 0));
    if (dist < bestDist) { bestDist = dist; best = idx; }
    from = idx + 1;
  }
  return best;
}
function markerAuthorOf(markerRaw) {
  const m = String(markerRaw || '').match(/^<!--!\s*@([^\[\]:\n]{1,48}?)(?:\s+\[on\s+"[^"\n]{1,120}"\])?\s*:/);
  return m ? m[1].trim() : '';
}
// Validate and compute a single surgical Yjs splice for a visitor's comment action.
// Never touches prose outside `<!--! ... !-->` markers.
function applyCommentAction(docText, action, pinnedAuthor, { canDeleteAny = false } = {}) {
  const doc = String(docText || '');
  const op = String(action && action.op || '');
  const author = sanitizeCommentAuthor(pinnedAuthor);
  if (op === 'add') {
    const marker = formatCommentMarker({ author, quote: action.quote || '', text: action.text || '' });
    if (!marker) throw httpError(400, 'Comment text cannot be empty.');
    let pos = Math.max(0, Math.min(doc.length, Math.round(Number(action.pos) || 0)));
    // Never splice inside an existing `<!--! ... !-->` marker; advance past it.
    const re = /<!--![\s\S]*?!-->/g;
    let m;
    while ((m = re.exec(doc)) !== null) {
      if (pos > m.index && pos < m.index + m[0].length) { pos = m.index + m[0].length; break; }
    }
    return { index: pos, remove: 0, insert: marker };
  }
  if (op === 'reply') {
    const marker = formatCommentMarker({ author, text: action.text || '' });
    if (!marker) throw httpError(400, 'Reply text cannot be empty.');
    const raw = String(action.threadRaw || '');
    if (!raw.startsWith('<!--!') || !raw.endsWith('!-->')) throw httpError(400, 'Invalid comment thread.');
    const idx = findNearestExact(doc, raw, action.threadStart);
    if (idx < 0) throw httpError(409, 'That comment thread changed or was resolved.');
    return { index: idx + raw.length, remove: 0, insert: ' ' + marker };
  }
  if (op === 'delete') {
    const raw = String(action.markerRaw || '');
    if (!/^<!--![\s\S]*?!-->$/.test(raw) || raw.indexOf('!-->') !== raw.length - 4) throw httpError(400, 'Invalid comment marker.');
    const idx = findNearestExact(doc, raw, action.threadStart);
    if (idx < 0) throw httpError(409, 'That comment was already removed.');
    if (!canDeleteAny) {
      const owner = markerAuthorOf(raw);
      if (!owner || owner.toLowerCase() !== author.toLowerCase()) {
        throw httpError(403, 'You can only delete your own comments.');
      }
    }
    let from = idx, to = idx + raw.length;
    // Remove one adjacent space if this marker sits right beside another comment marker.
    if (from > 0 && doc[from - 1] === ' ' && doc.slice(Math.max(0, from - 5), from - 1) === '!-->') from--;
    else if (to < doc.length && doc[to] === ' ' && doc.slice(to + 1, to + 6) === '<!--!') to++;
    return { index: from, remove: to - from, insert: '' };
  }
  throw httpError(400, 'Unknown comment action.');
}

const b64u = buf => Buffer.from(buf).toString('base64url');
function base32(bytes) {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let bits = 0, value = 0, out = '';
  for (const b of bytes) {
    value = (value << 8) | b; bits += 8;
    while (bits >= 5) { out += alphabet[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
  return out;
}
const newShareId = () => base32(crypto.randomBytes(10)); // 80 bits → 16 characters
const equalText = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};
function cleanVisitorName(raw) {
  const s = String(raw || '').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40);
  return s || 'Someone';
}
// The same colours as users.js picks for people, from the visitor id.
function visitorColor(id) {
  const palette = ['#e5484d', '#f76b15', '#ffc53d', '#46a758', '#12a594', '#0090ff', '#6e56cf', '#d6409f', '#ab4aba', '#3e63dd'];
  const h = crypto.createHash('sha256').update(String(id)).digest();
  return palette[h[0] % palette.length];
}

// ---- the store --------------------------------------------------------------
class ShareStore {
  constructor({ file, keyFile, now = () => Date.now() }) {
    this.file = file;
    this.now = now;
    let key = null;
    try { key = Buffer.from(fs.readFileSync(keyFile, 'utf8').trim(), 'hex'); } catch {}
    if (!key || key.length < 32) {
      key = crypto.randomBytes(32);
      fs.mkdirSync(path.dirname(keyFile), { recursive: true, mode: 0o700 });
      fs.writeFileSync(keyFile, key.toString('hex') + '\n', { mode: 0o600 });
    }
    this.key = key;
    this.shares = new Map();
    let raw = null;
    try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
    for (const s of (raw && Array.isArray(raw.shares) ? raw.shares : [])) {
      const n = normalizeShare(s);
      if (n) this.shares.set(n.id, n);
    }
  }
  save() {
    const cut = this.now() - KEEP_REVOKED_MS;
    for (const [id, s] of this.shares) if (s.revokedAt && s.revokedAt < cut) this.shares.delete(id);
    const body = JSON.stringify({ v: 1, shares: [...this.shares.values()] }, null, 1) + '\n';
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = this.file + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, body, { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
  mac(label, text) { return crypto.createHmac('sha256', this.key).update(label + '\0' + text).digest(); }
  secretOf(share) { return b64u(this.mac('share-link', share.id + '\0' + share.gen).subarray(0, 16)); }

  // An active share: exists, not revoked, not expired.
  active(id) {
    const s = this.shares.get(String(id || ''));
    if (!s || s.revokedAt) return null;
    if (s.expiresAt && s.expiresAt <= this.now()) return null;
    return s;
  }
  get(id) { return this.shares.get(String(id || '')) || null; }
  list(filter = () => true) { return [...this.shares.values()].filter(filter).sort((a, b) => b.createdAt - a.createdAt); }

  // An address of its own (publications and apps share the names): taken
  // until its share is turned off.
  slugTaken(slug) { return this.list(s => (s.kind === 'publication' || s.kind === 'app') && !s.revokedAt && s.slug === slug).length > 0; }
  create({ kind = 'file', path: abs, key, mode, title, role, createdBy, expiresAt = null, publication = null, app = null, embeds = null }) {
    if (!KINDS.includes(kind)) throw httpError(400, 'Files, conversations, publications and running apps can be shared.');
    if (kind === 'publication' || kind === 'app') {
      const p = (kind === 'app' ? app : publication) || {};
      if (kind === 'publication' && !PUB_TYPES.includes(p.type)) throw httpError(400, 'A web page or an AI program can be published.');
      if (!validSlug(p.slug)) throw httpError(400, 'An address name is 1 to 30 lowercase letters, digits or single dashes (not at the start or end), and a few names are kept.');
      if (this.slugTaken(p.slug)) throw httpError(409, p.slug + ' is already the address of something else shared here. Choose another name.');
      if (kind === 'publication' && !/^[0-9a-f]{64}$/.test(String(p.root || ''))) throw httpError(400, 'Which version?');
      if (kind === 'app') app = { slug: p.slug, ...cleanApp(p) };
      role = 'view';
    } else if (kind === 'file') {
      if (!ROLES.includes(role)) throw httpError(400, 'A link can view, comment or edit.');
      if (!abs || !path.isAbsolute(abs)) throw httpError(400, 'Which file?');
    } else {
      if (!key) throw httpError(400, 'Which conversation?');
      if (!MODES.includes(mode)) throw httpError(400, 'A conversation is shared live or as a snapshot.');
      role = 'view';
    }
    if (!createdBy) throw httpError(400, 'Who is sharing?');
    let id;
    do { id = newShareId(); } while (this.shares.has(id));
    const pub = kind === 'publication' ? { ...publication, versions: [{ root: publication.root, at: this.now(), sig: publication.sig || null }] } : kind === 'app' ? { ...app, access: 'link' } : {};
    const fileExtra = kind === 'file' ? { embeds: normalizeEmbedList(embeds) } : {};
    const share = normalizeShare({ id, kind, path: abs, key, mode, ...pub, ...fileExtra, title: title || (abs ? path.basename(abs) : kind === 'publication' ? publication.slug : kind === 'app' ? app.slug : 'Conversation'), role, createdBy, createdAt: this.now(), expiresAt: cleanExpiry(expiresAt, this.now()), gen: 1, snapshotAt: kind === 'conversation' && mode === 'snapshot' ? this.now() : null });
    this.shares.set(id, share);
    this.save();
    return share;
  }
  // Update the owner-authorized HTML embeds for a file share. Only saves if changed.
  setEmbeds(id, embeds) {
    const s = this.shares.get(id);
    if (!s || s.revokedAt || s.kind !== 'file') return false;
    const next = normalizeEmbedList(embeds);
    const prev = Array.isArray(s.embeds) ? s.embeds : [];
    if (prev.length === next.length && prev.every((v, i) => v === next[i])) return false;
    s.embeds = next;
    this.saveSoon();
    return true;
  }
  change(id, patch) {
    const s = this.shares.get(id);
    if (!s || s.revokedAt) throw httpError(404, 'This link no longer exists.');
    if (patch.role !== undefined) {
      if (!ROLES.includes(patch.role) || (s.kind === 'conversation' && patch.role !== 'view')) throw httpError(400, s.kind === 'conversation' ? 'A conversation is shared to read.' : 'A link can view, comment or edit.');
      s.role = patch.role;
    }
    if (patch.mode !== undefined) {
      if (s.kind !== 'conversation' || !MODES.includes(patch.mode)) throw httpError(400, 'A conversation is shared live or as a snapshot.');
      s.mode = patch.mode;
    }
    if (patch.snapshotAt !== undefined) s.snapshotAt = patch.snapshotAt;
    if (s.kind === 'publication') {
      if (patch.access !== undefined) { if (!ACCESS.includes(patch.access)) throw httpError(400, 'Anyone with the link, or public.'); s.access = patch.access; }
      // A new version, or one already published made current again.
      if (patch.root !== undefined) {
        if (!/^[0-9a-f]{64}$/.test(String(patch.root))) throw httpError(400, 'Which version?');
        if (!s.versions.some(v => v.root === patch.root)) s.versions.push({ root: patch.root, at: this.now(), sig: patch.sig || null });
        s.root = patch.root;
      }
      if (patch.pay !== undefined) s.pay = normalizePay(patch.pay);
      if (patch.title !== undefined) s.title = String(patch.title || s.slug).slice(0, 200);
    }
    // A running app: where it is and what it is told. Not whom it is for: a
    // link stays one person's (a new person gets a new link).
    if (s.kind === 'app') {
      const next = cleanApp({ ...s, ...Object.fromEntries(['target', 'identityHeader', 'maxUploadMb', 'startPath'].filter(k => patch[k] !== undefined).map(k => [k, patch[k]])) });
      Object.assign(s, { target: next.target, identityHeader: next.identityHeader, maxUploadMb: next.maxUploadMb, startPath: next.startPath });
      if (patch.title !== undefined) s.title = String(patch.title || s.slug).slice(0, 200);
    }
    if (patch.expiresAt !== undefined) s.expiresAt = cleanExpiry(patch.expiresAt, this.now());
    if (patch.newSecret) s.gen += 1;
    s.changedAt = this.now();
    this.save();
    return s;
  }
  revoke(id) {
    const s = this.shares.get(id);
    if (!s) throw httpError(404, 'This link no longer exists.');
    if (!s.revokedAt) { s.revokedAt = this.now(); this.save(); }
    return s;
  }
  // A link proved: counted; for a running app also who, when and from where
  // (the last LIMITS.openLog), never anything they did there.
  noteOpen(s, { ip = '', visitor = '', via = 'link' } = {}) {
    s.opens = (s.opens || 0) + 1; s.lastOpenAt = this.now();
    if (s.kind === 'app') {
      s.openLog = (s.openLog || []).concat({ at: this.now(), ip: String(ip).slice(0, 64), visitor: String(visitor).slice(0, 16), via: via === 'header' ? 'header' : 'link' }).slice(-appProxy.LIMITS.openLog);
    }
    this.saveSoon();
  }
  saveSoon() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => { this.saveTimer = null; try { this.save(); } catch {} }, 2000);
    if (this.saveTimer.unref) this.saveTimer.unref();
  }

  // Proving the link. Constant time; a wrong secret and an unknown or
  // inactive share look the same from outside.
  verifySecret(id, secret) {
    const s = this.active(id);
    const want = s ? this.secretOf(s) : 'x'.repeat(22);
    const ok = equalText(want, String(secret || ''));
    return ok && s ? s : null;
  }
  issueSession(share, visitorId = b64u(crypto.randomBytes(9))) {
    const body = b64u(JSON.stringify({ s: share.id, g: share.gen, v: visitorId, t: this.now() }));
    return { value: body + '.' + b64u(this.mac('share-session', body)), visitorId };
  }
  readSession(id, value) {
    const [body, mac] = String(value || '').split('.');
    if (!body || !mac) return null;
    const want = this.mac('share-session', body), got = Buffer.from(mac, 'base64url');
    if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return null;
    let c;
    try { c = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return null; }
    const s = this.active(id);
    if (!s || c.s !== s.id || c.g !== s.gen || !(c.t + SESSION_MS > this.now())) return null;
    return { share: s, visitorId: String(c.v || '') };
  }
}
function cleanExpiry(at, now) {
  if (at == null || at === '' || at === 0) return null;
  const n = Number(at);
  if (!Number.isFinite(n) || n <= now) throw httpError(400, 'The end date must be in the future.');
  return Math.round(n);
}
function normalizeShare(s) {
  if (!s || !ID_RE.test(String(s.id || '')) || !ROLES.includes(s.role) || !s.createdBy) return null;
  const kind = KINDS.includes(s.kind) ? s.kind : 'file';
  if (kind === 'file' && !s.path) return null;
  if (kind === 'conversation' && (!s.key || !MODES.includes(s.mode))) return null;
  if (kind === 'publication' && (!PUB_TYPES.includes(s.type) || !validSlug(s.slug) || !/^[0-9a-f]{64}$/.test(String(s.root || '')))) return null;
  let app = null;
  if (kind === 'app') { if (!validSlug(s.slug)) return null; try { app = cleanApp(s); } catch { return null; } }
  const where = kind === 'file' ? { path: String(s.path), embeds: normalizeEmbedList(s.embeds) }
    : kind === 'conversation' ? { key: String(s.key), mode: s.mode, snapshotAt: Number(s.snapshotAt) || null }
    : kind === 'app' ? { slug: s.slug, access: 'link', ...app, openLog: (Array.isArray(s.openLog) ? s.openLog : []).filter(o => o && Number(o.at)).slice(-appProxy.LIMITS.openLog).map(o => ({ at: Number(o.at), ip: String(o.ip || '').slice(0, 64), visitor: String(o.visitor || '').slice(0, 16), via: o.via === 'header' ? 'header' : 'link' })) }
    : { type: s.type, slug: s.slug, root: s.root, access: ACCESS.includes(s.access) ? s.access : 'link',
        versions: (Array.isArray(s.versions) ? s.versions : []).filter(v => v && /^[0-9a-f]{64}$/.test(String(v.root))).map(v => ({ root: v.root, at: Number(v.at) || 0, sig: v.sig ? String(v.sig) : null })),
        source: s.source && typeof s.source === 'object' ? { path: s.source.path ? String(s.source.path) : null, key: s.source.key ? String(s.source.key) : null, program: s.source.program ? String(s.source.program) : null } : {},
        pay: normalizePay(s.pay) };
  return { id: s.id, kind, ...where, title: String(s.title || (s.path ? path.basename(String(s.path)) : 'Conversation')).slice(0, 200), role: kind === 'conversation' ? 'view' : s.role,
    createdBy: String(s.createdBy), createdAt: Number(s.createdAt) || 0, expiresAt: Number(s.expiresAt) || null,
    revokedAt: Number(s.revokedAt) || null, changedAt: Number(s.changedAt) || null, gen: Math.max(1, Number(s.gen) || 1),
    opens: Number(s.opens) || 0, lastOpenAt: Number(s.lastOpenAt) || null };
}
// A running app's fields, checked (app-proxy.js says what each may be).
function cleanApp(p) {
  return { target: appProxy.parseTarget(p.target), forName: appProxy.cleanForName(p.forName), identityHeader: appProxy.cleanIdentityHeader(p.identityHeader),
    maxUploadMb: appProxy.cleanUploadMb(p.maxUploadMb), startPath: appProxy.cleanStartPath(p.startPath) };
}
// Who pays for a published program's answers (design/92). The visitor, with
// their own key in their own browser: always offered. The owner, with a key
// kept for public programs, under a monthly budget in money and a limit per
// visitor: only when chosen, and only for a model with a known price.
function normalizePay(p) {
  const o = p && typeof p === 'object' && p.owner && typeof p.owner === 'object' ? p.owner : null;
  const owner = o && o.provider && o.model ? {
    provider: String(o.provider).slice(0, 40), model: String(o.model).slice(0, 120),
    monthlyUsd: Math.max(0, Math.min(10000, Number(o.monthlyUsd) || 0)),
    perVisitorPerHour: Math.max(1, Math.min(1000, Math.round(Number(o.perVisitorPerHour) || 10))),
    maxInputChars: Math.max(100, Math.min(200000, Math.round(Number(o.maxInputChars) || 8000))),
  } : null;
  return { owner: owner && owner.monthlyUsd > 0 ? owner : null, shareCalls: !(p && p.shareCalls === false) };
}
function httpError(status, message) { const e = new Error(message); e.status = status; return e; }

// ---- the gate on the preview address -----------------------------------------
// deps: {
//   store, collab,
//   resolve(share) → { abs, owner: { name } }   throws { status } when the
//       file is gone or its maker may no longer share it (re-checked always)
//   limiter (authguard.createLimiter), clientAddress(req),
//   isSecure(req), serveFile(req, res, { abs, stat }, mime, opts), mimeOf(file),
//   staticFile(name) → { body, type } | null   (the page's own files)
//   acceptWebSocket, refuseUpgrade, log(msg)
// }
function createShareGate(deps) {
  const live = new Map(); // share id → Set(conn)
  let liveTotal = 0;
  // The session cookie. Over https it is a __Host- cookie (this host only,
  // Path=/, Secure): a page on a sister address (a published artifact, before
  // the domain is on the Public Suffix List) cannot set one in its place. And
  // whatever cookies a request carries under the name, only one that proves
  // itself (signed, for this share, current) is taken.
  const cookieName = (id, secure) => (secure ? '__Host-' : '') + 'chattering_share_' + id;
  const cookiesOf = (req, id) => {
    const out = [];
    for (const part of String(req.headers.cookie || '').split(';')) {
      const p = part.trim(), eq = p.indexOf('=');
      if (eq < 0) continue;
      const name = p.slice(0, eq);
      if (name === cookieName(id, true) || name === cookieName(id, false)) out.push(p.slice(eq + 1));
    }
    return out;
  };

  const strict = () => ({
    'Content-Security-Policy': ["default-src 'self'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob: https:",
      "font-src 'self' data:", "connect-src 'self'", "media-src 'self' data: blob:", "worker-src 'self' blob:", "frame-src 'self'", "object-src 'none'",
      "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'"].join('; '),
    'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY',
    'X-Robots-Tag': 'noindex, nofollow, noarchive', 'Cross-Origin-Opener-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  });
  const send = (res, status, body, type = 'text/plain; charset=utf-8', extra = {}) => {
    const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
    res.writeHead(status, { ...strict(), 'Content-Type': type, 'Content-Length': buf.length, 'Cache-Control': 'no-store', ...extra });
    res.end(buf);
  };
  const json = (res, status, obj, extra) => send(res, status, JSON.stringify(obj), 'application/json; charset=utf-8', extra);
  // Browsers say who started a request; a share's actions are started by its
  // own page only (not another site's form or script).
  const sameOrigin = req => { const s = req.headers['sec-fetch-site']; return !s || s === 'same-origin' || s === 'none'; };
  async function readBody(req, max = 4096) {
    let body = '';
    for await (const chunk of req) { body += chunk; if (body.length > max) throw httpError(413, 'Too large'); }
    try { return JSON.parse(body || '{}'); } catch { throw httpError(400, 'Bad request'); }
  }
  // What the page may know about the share: never the path on this computer.
  async function view(share, visitorId) {
    const r = await deps.resolve(share);
    return { id: share.id, title: share.title, role: share.role, kind: share.kind, expiresAt: share.expiresAt,
      owner: { name: r.owner && r.owner.name || 'Someone' }, visitor: visitorId,
      ...(share.kind === 'file' ? { fileName: path.basename(r.abs) } : { mode: share.mode, snapshotAt: share.snapshotAt }) };
  }
  function session(req, id) {
    for (const v of cookiesOf(req, id)) { const sess = deps.store.readSession(id, v); if (sess) return sess; }
    return null;
  }

  async function handle(req, res) {
    // An address of its own answers with what is shared there and nothing
    // else: a publication (publication-gate.js) or a running app
    // (app-proxy.js).
    const pub = deps.publicationOfHost ? deps.publicationOfHost(req.headers.host) : null;
    if (pub) {
      if (pub.share && pub.share.kind === 'app') await deps.appGate.handle(req, res, pub.share);
      else if (pub.share) await deps.publicationGate.handle(req, res, pub.share);
      else { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' }); res.end('Nothing is shared at this address.'); }
      return true;
    }
    const u = new URL(req.url, 'http://share.invalid');
    // The app's own code and styles, for the read-only conversation viewer:
    // only the files the app itself serves (APP_FILES in server.js), at
    // their own paths. Public code; nothing of anyone's.
    if ((req.method === 'GET' || req.method === 'HEAD') && deps.appFile && deps.appFile(u.pathname)) {
      await deps.appFile(u.pathname).send(req, res);
      return true;
    }
    if (u.pathname.startsWith('/_c/share/')) {
      if (req.method !== 'GET' && req.method !== 'HEAD') { send(res, 405, 'Read-only'); return true; }
      const f = deps.staticFile(u.pathname.slice('/_c/share/'.length));
      if (!f) { send(res, 404, 'Not found'); return true; }
      res.writeHead(200, { ...strict(), 'Content-Type': f.type, 'Content-Length': f.body.length, 'Cache-Control': f.cache || 'no-cache' });
      res.end(req.method === 'HEAD' ? undefined : f.body);
      return true;
    }
    const m = /^\/s\/([^/]*)(\/.*)?$/.exec(u.pathname);
    if (!m) return false;
    const id = m[1], rest = m[2] || '';
    try {
      if (!ID_RE.test(id)) { send(res, 404, 'Not found'); return true; }
      if (!rest) { res.writeHead(308, { Location: '/s/' + id + '/', 'Cache-Control': 'no-store', ...strict() }); res.end(); return true; }
      // The page: the same bytes for every share, known or not, so the
      // address alone tells nobody whether a share exists.
      if (rest === '/' && (req.method === 'GET' || req.method === 'HEAD')) {
        const f = deps.staticFile('page.html');
        res.writeHead(200, { ...strict(), 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': f.body.length, 'Cache-Control': 'no-store' });
        res.end(req.method === 'HEAD' ? undefined : f.body);
        return true;
      }
      if (rest === '/open' && req.method === 'POST') {
        if (!sameOrigin(req)) { json(res, 403, { error: 'This link opens from its own page.' }); return true; }
        const ip = deps.clientAddress(req);
        const gate = deps.limiter.check(ip);
        if (!gate.ok) { json(res, 429, { error: 'Too many wrong links from your network. Try again in ' + Math.ceil(gate.retryAfterMs / 60000) + ' minutes.' }, { 'Retry-After': String(Math.ceil(gate.retryAfterMs / 1000)) }); return true; }
        if (gate.slowMs) await new Promise(r => setTimeout(r, gate.slowMs));
        const body = await readBody(req);
        // A page reloaded without its '#' part still has its session.
        const had = session(req, id);
        let share = null, visitorId = '';
        if (body.secret) {
          share = deps.store.verifySecret(id, body.secret);
          if (!share) { deps.limiter.fail(ip, Date.now(), id + ':' + body.secret); json(res, 404, { error: 'This link does not open anything. It may have been turned off, replaced by a new one, or copied incompletely.' }); return true; }
          deps.limiter.succeed(ip);
          visitorId = had && had.share.id === share.id ? had.visitorId : '';
        } else if (had) { share = had.share; visitorId = had.visitorId; }
        else { json(res, 401, { error: 'This page needs the whole link, including the part after #.' }); return true; }
        let v;
        try { v = await view(share, visitorId); }
        catch (e) { json(res, e.status || 410, { error: e.message }); return true; }
        const issued = deps.store.issueSession(share, visitorId || undefined);
        v.visitor = issued.visitorId;
        if (!had) deps.store.noteOpen(share);
        const secure = deps.isSecure(req);
        const cookie = [cookieName(id, secure) + '=' + issued.value, 'Path=' + (secure ? '/' : '/s/' + id + '/'), 'HttpOnly', 'SameSite=Strict', 'Max-Age=' + Math.floor(SESSION_MS / 1000)];
        if (secure) cookie.push('Secure');
        json(res, 200, v, { 'Set-Cookie': cookie.join('; ') });
        return true;
      }
      const sess = session(req, id);
      if (!sess) { json(res, 401, { error: 'This link was turned off or replaced.' }); return true; }
      if (sess.share.kind === 'file' && rest === '/asset' && (req.method === 'GET' || req.method === 'HEAD')) {
        await asset(req, res, sess.share, u.searchParams.get('src') || '');
        return true;
      }
      if (sess.share.kind === 'file' && rest === '/comment' && req.method === 'POST') {
        await comment(req, res, sess);
        return true;
      }
      if (sess.share.kind === 'conversation' && await conversationRoute(req, res, sess.share, rest, u)) return true;
      send(res, 404, 'Not found');
      return true;
    } catch (e) {
      if (!res.headersSent) json(res, e.status || 500, { error: e.status ? e.message : 'Something went wrong on the computer sharing this.' });
      else try { res.end(); } catch {}
      if (!e.status) deps.log('[shares] ' + e.message);
      return true;
    }
  }

  // ---- a shared conversation ----
  // The viewer is Chattering's own page (app.html) read-only: share-page/
  // viewer.js loads first and answers the app's requests from these routes,
  // which name nothing but this one conversation. Its scripts are allowed by
  // their fingerprints only (the page's own), so text in a conversation can
  // never run as code here.
  const conversationStreams = new Map(); // share id → Set(res)
  async function conversationRoute(req, res, share, rest, u) {
    const get = req.method === 'GET' || req.method === 'HEAD';
    if (rest === '/view' && get) {
      await deps.resolve(share);
      const page = deps.viewerPage();
      res.writeHead(200, { ...strict(), 'Content-Security-Policy': page.csp, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : page.html);
      return true;
    }
    if (rest === '/api/session' && get) {
      const c = await deps.conversation(share);
      json(res, 200, c.payload);
      return true;
    }
    if (rest === '/api/sessions' && get) {
      const c = await deps.conversation(share, { entryOnly: true });
      json(res, 200, [c.entry]);
      return true;
    }
    if (rest === '/api/users' && get) {
      const c = await deps.conversation(share, { entryOnly: true });
      json(res, 200, c.users || []);
      return true;
    }
    if (rest === '/api/media' && get) {
      await deps.conversationMedia(share, u.searchParams, req, res);
      return true;
    }
    if (rest === '/api/events' && get) {
      await deps.resolve(share);
      res.writeHead(200, { ...strict(), 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' });
      res.write('retry: 5000\n\n');
      if (share.mode !== 'live') return true; // a snapshot never changes
      const set = conversationStreams.get(share.id) || new Set();
      if (set.size >= MAX_LIVE_PER_SHARE) { res.end(); return true; }
      set.add(res); conversationStreams.set(share.id, set);
      const beat = setInterval(() => { try { res.write(': ping\n\n'); } catch {} }, 25000);
      req.on('close', () => { clearInterval(beat); set.delete(res); if (!set.size) conversationStreams.delete(share.id); });
      return true;
    }
    return false;
  }
  // The server says a conversation changed: live shares of it tell their pages,
  // which fetch it again (the app's own 'update' event, under the name the
  // page knows it by).
  async function conversationChanged(key) {
    for (const [id, set] of conversationStreams) {
      const share = deps.store.active(id);
      if (!share || share.kind !== 'conversation' || share.key !== key || share.mode !== 'live') continue;
      let c;
      try { c = await deps.conversation(share, { entryOnly: true }); } catch { closeShare(id, 'this link has ended'); continue; }
      const line = 'data: ' + JSON.stringify({ type: 'update', ...c.entry }) + '\n\n';
      for (const res of set) { try { res.write(line); } catch {} }
    }
  }

  // Server-enforced comment actions for `comment` (and `edit`) file shares.
  // A `comment`-role visitor has read-only Yjs access (`canWrite: false`) and
  // can only splice valid `<!--! @<pinnedName> ... !-->` markers via this route.
  const commentRates = new Map(); // shareId:visitorId -> { start, count }
  function allowCommentRate(key) {
    const now = Date.now();
    let rec = commentRates.get(key);
    if (!rec || now - rec.start > 60e3) { rec = { start: now, count: 0 }; commentRates.set(key, rec); }
    rec.count++;
    return rec.count <= COMMENT_RATE_MAX;
  }
  async function comment(req, res, sess) {
    if (!sameOrigin(req)) throw httpError(403, 'Comments must be posted from the shared page.');
    const share = sess.share;
    if (share.role !== 'comment' && share.role !== 'edit') throw httpError(403, 'This link is view-only.');
    const visitor = sess.visitorId || 'anon';
    if (!allowCommentRate(share.id + ':' + visitor)) throw httpError(429, 'Too many comments in a minute. Please wait a moment.');
    const body = await readBody(req, 8192);
    const r = await deps.resolve(share);
    const docName = 'file:' + r.abs;
    let initialText;
    if (!deps.collab.has(docName)) {
      if (typeof r.readText === 'function') initialText = await r.readText();
      else if (r.io) initialText = (await r.io.readFile(r.abs)).toString('utf8');
      else throw httpError(500, 'Document reader is not available.');
      if (initialText.includes('\0')) throw httpError(415, 'Unsupported Media Type');
    }
    const cleanName = cleanVisitorName(body.name);
    const pinnedName = cleanName + ' (via link)';
    const user = { id: 'link:' + share.id + ':' + visitor, name: pinnedName, glyph: cleanName.slice(0, 1).toUpperCase(), color: visitorColor(visitor), via: 'link' };
    const result = deps.collab.applyUserEdit(docName, {
      initialText,
      user,
      mutate: (docText) => applyCommentAction(docText, body, pinnedName, { canDeleteAny: share.role === 'edit' }),
    });
    json(res, 200, { ok: true, changed: result.changed });
  }

  // Pictures the document shows, and the pages a notebook's runs saved
  // (```output displays: <iframe class="rat-output" src="_assets/generated/…">):
  // only in the document's own folder or below it, never through a link that
  // leads elsewhere; a page only from an _assets/generated folder, and always
  // sandboxed (its own origin: it cannot reach the visitor's session, this
  // page, or the cookies, whatever the document's text says).
  async function asset(req, res, share, src) {
    const r = await deps.resolve(share);
    const raw = String(src).split('#')[0].split('?')[0];
    if (!raw || /^[a-z][a-z0-9+.-]*:/i.test(raw) || raw.startsWith('/') || raw.includes('\0') || raw.includes('\\')) throw httpError(404, 'Not found');
    let rel;
    try { rel = decodeURIComponent(raw); } catch { throw httpError(400, 'Bad path'); }
    // A document of someone on their own account is read by their process,
    // as them (r.io, design/108); else this computer's.
    const io = r.io || null;
    const dir = io ? await io.realpath(path.dirname(r.abs)) : await fs.promises.realpath(path.dirname(r.abs));
    const want = path.resolve(dir, rel);
    const ext = path.extname(want).toLowerCase();
    const display = DISPLAY_EXT.has(ext);
    if (!IMAGE_EXT.has(ext) && !display) throw httpError(404, 'Only pictures and saved results are shared with a document.');
    let real, stat;
    try { real = io ? await io.realpath(want) : await fs.promises.realpath(want); stat = io ? await io.stat(real) : await fs.promises.stat(real); } catch { throw httpError(404, 'Not found'); }
    if (!(real === dir || real.startsWith(dir + path.sep)) || !stat.isFile()) throw httpError(404, 'Not found');
    if (display) {
      const relPosix = path.relative(dir, real).split(path.sep).join('/');
      const inGenerated = /(^|\/)_assets\/generated\/[^/]+$/.test(relPosix);
      const ownerAuthorized = Array.isArray(share.embeds) && share.embeds.includes(relPosix);
      if (!inGenerated && !ownerAuthorized) throw httpError(404, 'Not found');
    }
    if (stat.size > ASSET_MAX) throw httpError(413, 'This picture is too large to share.');
    const headers = { ...strict(), 'Cache-Control': 'private, no-cache' };
    // An SVG opened on its own runs no script (the policy above), and is
    // sandboxed besides.
    if (path.extname(real).toLowerCase() === '.svg') headers['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
    // A saved result runs its scripts, in a sandbox with an origin of its own,
    // framed by this page only. It may load libraries from the web, as it
    // does in Chattering.
    if (display) {
      headers['Content-Security-Policy'] = "sandbox allow-scripts; frame-ancestors 'self'";
      delete headers['X-Frame-Options'];
    }
    if (io) return io.serve(req, res, real, stat, deps.mimeOf(real), { maxBytes: ASSET_MAX, headers });
    return deps.serveFile(req, res, { abs: real, stat }, deps.mimeOf(real), { maxBytes: ASSET_MAX, headers });
  }

  // ws(s)://<preview>/s/<id>/collab?name=… : the shared text of the file.
  async function upgrade(req, socket, head) {
    const at = deps.publicationOfHost ? deps.publicationOfHost(req.headers.host) : null;
    if (at && at.share && at.share.kind === 'app') { await deps.appGate.upgrade(req, socket, head, at.share); return true; }
    if (at) { deps.refuseUpgrade(socket, 404, 'Not Found'); return true; }
    const u = new URL(req.url, 'http://share.invalid');
    const m = /^\/s\/([a-z2-7]{16})\/collab$/.exec(u.pathname);
    if (!m) return false;
    const id = m[1];
    const refuse = (s, t) => { deps.refuseUpgrade(socket, s, t); return true; };
    // A page of another site cannot open this socket with the visitor's cookie.
    const origin = String(req.headers.origin || '');
    const host = String(req.headers.host || '');
    if (!origin || !host || (origin !== 'https://' + host && origin !== 'http://' + host)) return refuse(403, 'Forbidden');
    const sess = session(req, id);
    if (!sess) return refuse(401, 'Unauthorized');
    const share = sess.share;
    let r;
    try { r = await deps.resolve(share); } catch (e) { return refuse(e.status || 410, 'Gone'); }
    const set = live.get(id) || new Set();
    if (set.size >= MAX_LIVE_PER_SHARE || liveTotal >= MAX_LIVE_TOTAL) return refuse(503, 'Service Unavailable');
    let initialText = '';
    const name = 'file:' + r.abs;
    let diskText;
    try { diskText = r.io ? (await r.io.readFile(r.abs)).toString('utf8') : await fs.promises.readFile(r.abs, 'utf8'); } catch { return refuse(404, 'Not Found'); }
    if (diskText.includes('\0')) return refuse(415, 'Unsupported Media Type');
    if (deps.collab.has(name)) {
      const changed = deps.collab.fromDisk(name, diskText);
      if (changed && typeof deps.onDiskText === 'function') deps.onDiskText(r.abs, diskText);
    } else {
      initialText = diskText;
    }
    const conn = deps.acceptWebSocket(req, socket, head, { maxPayload: MESSAGE_MAX });
    if (!conn) return true;
    set.add(conn); live.set(id, set); liveTotal++;
    const unwatch = watchFile(r.abs, r.io || null);
    conn.on('close', () => { if (set.delete(conn)) liveTotal--; if (!set.size) live.delete(id); unwatch(); });
    const visitor = sess.visitorId || 'anon';
    const user = { id: 'link:' + id + ':' + visitor, name: cleanVisitorName(u.searchParams.get('name')) + ' (via link)', glyph: cleanVisitorName(u.searchParams.get('name')).slice(0, 1).toUpperCase(), color: visitorColor(visitor), via: 'link' };
    conn.shareId = id;
    deps.collab.join(conn, name, { user, canWrite: share.role === 'edit', initialText, pinUser: true, budget: makeBudget() });
    return true;
  }
  // While visitors are connected, the file is watched on its own: a write on
  // disk (an agent, git, another editor) reaches them as one minimal edit,
  // whether or not the rest of Chattering watches that folder. The folder is
  // watched, not the file, because editors replace files by renaming.
  // A document read through someone's own process (io, design/108) cannot
  // be watched from here: it is looked at every two seconds instead.
  const watchers = new Map(); // abs → { watcher, refs, timer }
  function watchFile(abs, io = null) {
    let w = watchers.get(abs);
    if (!w) {
      w = { refs: 0, timer: null, watcher: null };
      const name = path.basename(abs);
      const read = () => (io ? io.readFile(abs).then(b => b.toString('utf8')) : fs.promises.readFile(abs, 'utf8')).then(text => {
        if (text.includes('\0')) return;
        const changed = deps.collab.fromDisk('file:' + abs, text);
        if (changed && typeof deps.onDiskText === 'function') deps.onDiskText(abs, text);
      }).catch(() => {});
      if (io) {
        let seen = null;
        const look = () => io.stat(abs).then(st => { const sig = `${st.mtimeMs}:${st.size}:${st.ino}`; if (seen !== null && sig !== seen) read(); seen = sig; }).catch(e => { if (e && e.code === 'ENOENT') seen = 'ENOENT'; });
        look();
        const poll = setInterval(look, 2000);
        if (poll.unref) poll.unref();
        w.watcher = { close: () => clearInterval(poll) };
        watchers.set(abs, w);
      } else try {
        w.watcher = fs.watch(path.dirname(abs), { persistent: false }, (ev, file) => {
          if (file && String(file) !== name) return;
          clearTimeout(w.timer);
          w.timer = setTimeout(read, 120);
        });
        w.watcher.on('error', () => {});
      } catch (e) { deps.log('[shares] cannot watch ' + abs + ': ' + e.message); }
      watchers.set(abs, w);
    }
    w.refs++;
    let done = false;
    return () => {
      if (done) return; done = true;
      if (--w.refs > 0) return;
      clearTimeout(w.timer);
      try { w.watcher && w.watcher.close(); } catch {}
      watchers.delete(abs);
    };
  }
  // Close every live connection of a share: revoked, expired, its link
  // replaced, or its role changed (they reconnect with the new role, or not).
  function closeShare(id, why = 'this link changed') {
    let n = 0;
    for (const c of [...(live.get(id) || [])]) { try { c.close(4403, why); n++; } catch {} }
    for (const res of [...(conversationStreams.get(id) || [])]) { try { res.write('event: ended\ndata: ' + JSON.stringify({ why }) + '\n\n'); res.end(); n++; } catch {} }
    conversationStreams.delete(id);
    if (deps.appGate) n += deps.appGate.close(id);
    return n;
  }
  function liveCount(id) { return (live.get(id) || new Set()).size + (conversationStreams.get(id) || new Set()).size + (deps.appGate ? deps.appGate.liveCount(id) : 0); }
  // Called every minute: a share that expired, or whose maker lost the
  // right to it, closes its live connections too, not only new requests.
  async function sweep() {
    for (const id of [...new Set([...live.keys(), ...conversationStreams.keys()])]) {
      const s = deps.store.active(id);
      if (!s) { closeShare(id, 'this link has ended'); continue; }
      try { await deps.resolve(s); } catch { closeShare(id, 'this link has ended'); }
    }
    if (deps.appGate) await deps.appGate.sweep();
  }
  return { handle, upgrade, closeShare, liveCount, sweep, conversationChanged };
}
// ---- secrets: found, and hidden before a conversation leaves ----
// What a conversation shared by link must not carry: keys, tokens, private
// keys, passwords given in a command. The patterns are the common shapes;
// a finding names its kind and where, never the value itself.
const SECRET_PATTERNS = [
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g],
  ['API key', /\b(?:sk|pk|rk)-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{20,}/g],
  ['GitHub token', /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}/g],
  ['AWS key', /\bAKIA[0-9A-Z]{16}\b/g],
  ['Google key', /\bAIza[0-9A-Za-z_-]{35}\b/g],
  ['Slack token', /\bxox[abposr]-[A-Za-z0-9-]{10,}/g],
  ['access token', /\b(?:hf|glpat|npm|pypi|tskey|xai|gsk)[-_][A-Za-z0-9_-]{20,}/g],
  ['JWT', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g],
  ['authorization header', /\b(?:Bearer|sso-key|Basic)\s+[A-Za-z0-9._~+\/:=-]{16,}/g],
  ['credential in a URL', /\b[a-z][a-z0-9+.-]*:\/\/[^\s:@\/]+:[^\s@\/]{3,}@/gi],
  ['secret value', /\b[A-Za-z0-9_]*(?:API_?KEY|SECRET|TOKEN|PASSWORD|PASSWD|AUTH_?CODE|authCode|PRIVATE_?KEY)[A-Za-z0-9_]*\s*["']?\s*[:=]\s*["']?(?!\$|<|\*{3}|x{6})[^\s"',;]{8,}/gi],
];
const HIDDEN = '[hidden: looks like a secret]';
function redactText(text, found = null, where = '') {
  if (typeof text !== 'string' || text.length < 8) return text;
  let out = text;
  for (const [kind, re] of SECRET_PATTERNS) {
    re.lastIndex = 0;
    out = out.replace(re, m => {
      if (m.includes(HIDDEN)) return m;
      // "NAME = value": only a value shaped like a key (long, letters and
      // digits mixed), not code (process.env.TOKEN, a word, a placeholder).
      if (kind === 'secret value') {
        const v = m.replace(/^[^:=]*[:=]\s*["']?/, '');
        if (!/^[A-Za-z0-9_\-+\/=.]{12,}$/.test(v) || !/\d/.test(v) || !/[A-Za-z]/.test(v) || /^[a-z_]+\.[a-z_.]+$/i.test(v)) return m;
        const keep = m.slice(0, m.length - v.length);
        if (found && found.length < 200) found.push({ kind, where, length: v.length });
        return keep + HIDDEN;
      }
      if (found && found.length < 200) found.push({ kind, where, length: m.length });
      return HIDDEN;
    });
  }
  return out;
}
// Every string in a value, redacted; `found` collects what was hidden.
function redactDeep(value, found = null, where = '') {
  if (typeof value === 'string') return redactText(value, found, where);
  if (Array.isArray(value)) return value.map((v, i) => redactDeep(v, found, where));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = redactDeep(v, found, where);
    return out;
  }
  return value;
}

function makeBudget({ bytes = BUDGET.bytes, perMs = BUDGET.perMs } = {}) {
  let start = Date.now(), used = 0;
  return { take(n) { const now = Date.now(); if (now - start > perMs) { start = now; used = 0; } used += n; return used <= bytes; } };
}

module.exports = { validSlug, normalizePay, PUB_TYPES, ACCESS, ShareStore, createShareGate, newShareId, cleanVisitorName, visitorColor, makeBudget, redactText, redactDeep, extractRelativeHtmlEmbeds, formatCommentMarker, applyCommentAction, ID_RE, ROLES, KINDS, MODES, MESSAGE_MAX, HIDDEN };
