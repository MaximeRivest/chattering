'use strict';
// Drafts are *not* pages. The hub keeps one short-lived proposal per note,
// while the ordinary ordered pen stream remains the sole writer of the SVG.
const { randomUUID, createHash } = require('node:crypto');
const F = require('./ink-format.js');
const C = require('./ink-changes.js');
const { INK_EDIT_MAX } = require('./ink-notes.js');
const TTL = 10 * 60_000;
const MAX_BYTES = 4 * 1024 * 1024;
const fail = (message, status = 409) => {
  throw Object.assign(new Error(message), { status });
};
const digest = (text) => createHash('sha256').update(text).digest('hex');
// Use the complete canonical line, not just its fast merge key (which
// intentionally ignores interior points, colour and pressure).
function fingerprint(s, page) {
  return digest(
    JSON.stringify([
      page,
      F.pathData(s.pts),
      s.pts.filter((_, i) => i % 3 === 2).map((x) => Math.round(x * 9)),
      s.pen || '',
      s.color || '',
      s.w,
      s.t0,
      s.dur,
      ...(s.samples || s.brush ? [s.samples, s.brush] : []),
    ])
  );
}
function selected(page, index, ids) {
  if (!ids.length) return [];
  const want = new Set(ids),
    found = [],
    counts = new Map();
  page.strokes.forEach((value, at) => {
    const k = F.strokeKey(value, index);
    counts.set(k, (counts.get(k) || 0) + 1);
    if (want.has(fingerprint(value, index))) found.push({ value, at });
  });
  if (
    ids.length !== want.size ||
    found.length !== want.size ||
    found.some((x) => counts.get(F.strokeKey(x.value, index)) !== 1)
  ) {
    fail('Selected ink changed or is ambiguous. View the note and select again.');
  }
  return found;
}
function materialize(note, proposal) {
  const { page, created, layout, ids, add } = proposal;
  // Clearing the last page removes its empty group from the SVG. An
  // inverse of that erasure can recreate it at its original ordinal.
  const target = note.pages[page] || (proposal.restoreBlank && !ids.length ? F.blankPage() : null);
  if (note.created !== created || layout !== note.layout || !target) fail('The page changed. View the note again.');
  const old = selected(target, page, ids);
  const keys = new Set(target.strokes.map((s) => F.strokeKey(s, page)));
  for (const { value } of add) {
    const key = F.strokeKey(value, page);
    if (keys.has(key)) fail('A line already exists here. View the note again.');
    keys.add(key);
  }
  const delta = {
    page,
    ...(old.length ? { remove: old.map((x) => F.strokeKey(x.value, page)) } : {}),
    ...(add.length ? { add } : {}),
  };
  return {
    delta,
    inverse: {
      page,
      created,
      layout,
      restoreBlank: !add.length,
      ids: add.map((x) => fingerprint(x.value, page)),
      add: old,
    },
  };
}
// Older canvas exports sometimes rounded their automatic viewport a pixel
// differently. Compare everything except those generated dimensions.
function lossless(note, text) {
  const canonical = F.serialize(note);
  if (canonical === text) return true;
  if (note.layout !== 'canvas') return false;
  const withoutFrame = (svg) =>
    svg.replace(/^<(?:svg |rect data-ink-paper="1" )[^>]+>/gm, (tag) =>
      tag.replace(/ (x|y|width|height|viewBox)="[-\d ]+"/g, ' $1=""')
    );
  return withoutFrame(canonical) === withoutFrame(text);
}
function validateLines(lines) {
  if (!Array.isArray(lines) || lines.length > 2048) fail('Use at most 2048 pen strokes per edit.', 400);
  let work = 0;
  return lines.map((raw) => {
    const value = C.stroke(raw);
    if (
      value.w > 200 ||
      (value.color && !/^#[0-9a-f]{6}$/i.test(value.color)) ||
      (value.pen && !Object.hasOwn(F.PENS, value.pen)) ||
      !Number.isSafeInteger(value.t0) ||
      value.t0 <= 0 ||
      value.dur !== 0
    )
      fail('Invalid pen, colour, time or width.', 400);
    const p = value.pts;
    for (let k = 0; k < p.length; k += 3) {
      work += 1 + (k ? Math.hypot(p[k] - p[k - 3], p[k + 1] - p[k - 2]) / 2 : 0);
      if (work > 300000) fail('Drawing too detailed. Split it into smaller edits.', 413);
    }
    // Exactly the values the note will have after an SVG round trip.
    value.pts = p.map((x, i) => (i % 3 === 2 ? Math.round(x * 9) / 9 : Math.round(x * 10) / 10));
    value.w = Math.max(0.1, Math.round(value.w * 10) / 10);
    if (value.pen === 'ballpoint') delete value.pen;
    return { value };
  });
}

// Store only the inverse, not a second note. Write ahead of the atomic file
// replace: a crash after rename cannot lose the old strokes. An unused inverse
// cannot run because its expected new lines do not exist.
function undoStore(file) {
  let db;
  function open() {
    if (db) return db;
    // hub-own: private recovery records, never a caller-specified database.
    db = new (require('node:sqlite').DatabaseSync)(file);
    db.exec(`CREATE TABLE IF NOT EXISTS drawings (id TEXT PRIMARY KEY, owner TEXT, ts INTEGER, body TEXT);
      CREATE INDEX IF NOT EXISTS drawing_owner ON drawings(owner,ts)`);
    return db;
  }
  return {
    save(owner, id, inverse) {
      const sql = open();
      sql.prepare('INSERT INTO drawings VALUES(?,?,?,?)').run(id, owner, Date.now(), JSON.stringify(inverse));
      sql
        .prepare(
          'DELETE FROM drawings WHERE id IN (SELECT id FROM drawings WHERE owner=? ORDER BY ts DESC LIMIT -1 OFFSET 20)'
        )
        .run(owner);
      sql.prepare('DELETE FROM drawings WHERE ts<?').run(Date.now() - 30 * 86400000);
    },
    latest(owner) {
      return open()
        .prepare('SELECT id FROM drawings WHERE owner=? AND ts>=? ORDER BY ts DESC,rowid DESC LIMIT 1')
        .get(owner, Date.now() - 30 * 86400000)?.id;
    },
    get(owner, id) {
      const row = open()
        .prepare('SELECT body FROM drawings WHERE owner=? AND id=? AND ts>=?')
        .get(owner, id, Date.now() - 30 * 86400000);
      return row && JSON.parse(row.body);
    },
    forget(id) {
      open().prepare('DELETE FROM drawings WHERE id=?').run(id);
    },
    close() {
      db?.close();
      db = null;
    },
  };
}
function createDrawings({ store, ttl = TTL } = {}) {
  const drafts = new Map();
  const ownerOf = (p, created) => digest(JSON.stringify([p.person, p.path, created]));
  const packet = (d) => ({
    type: 'drawing',
    id: d.id,
    stop: d.stop,
    page: d.page,
    transient: d.transient,
    add: d.add.map((x) => x.value),
    remove: d.remove,
  });
  function joined(p, send) {
    const d = drafts.get(p.path);
    if (d && d.owner === ownerOf(p, p.created)) send(p, packet(d));
    const undo = store.latest(ownerOf(p, p.created));
    if (undo) send(p, { type: 'drawingSaved', undo });
  }
  async function run(p, file, body, publish) {
    const owner = ownerOf(p, file.created),
      active = drafts.get(p.path);
    const { op, draft } = body;
    if (op === 'read') return { text: file.text, sha: file.sha };
    if (!p.writable) fail('Read-only note', 403);
    p.check(true);
    const current =
      active && active.owner === owner && (active.id === draft || (op === 'cancel' && active.stop === body.stop));
    const starting = op === 'stage' && !draft;
    if (starting && active) fail('Another drawing is in progress.');
    if (!starting && op !== 'undo' && !current)
      fail('Draft stopped, expired or superseded. Do not recreate it without checking.');
    function drop(d) {
      if (drafts.get(p.path) !== d) return;
      clearTimeout(d.timer);
      drafts.delete(p.path);
      publish({ type: 'drawingOff', id: d.id });
    }
    if (op === 'cancel') {
      drop(active);
      return { cancelled: true };
    }
    const note = F.parse(file.text);
    if (note.format !== F.FORMAT || !note.created || !/\bdata-created=/.test(file.text))
      fail('Expected a versioned Chattering ink note.');
    if (op === 'stage') {
      if (!current && !lossless(note, file.text))
        fail('This note has custom SVG formatting. Cannot guarantee a lossless edit.');
      if (!current && drafts.size >= 16) fail('Too many open drawing drafts.', 429);
      const { page, created, layout } = body;
      if (!Number.isInteger(page) || page < 0 || !note.pages[page]) fail('Invalid page.', 400);
      if (current && (page !== active.page || layout !== active.layout || created !== active.created))
        fail('Cannot move a draft to another page.');
      const ids = body.ids ?? active?.ids ?? [];
      if (!Array.isArray(ids) || ids.length > 8192 || ids.some((x) => typeof x !== 'string' || x.length !== 64))
        fail('Invalid selection.', 400);
      const lines = current && body.append ? active.add.map((x) => x.value).concat(body.lines) : body.lines;
      const add = validateLines(lines);
      if (!add.length && !ids.length) fail('Nothing to draw.', 400);
      const d = {
        owner,
        id: randomUUID(),
        stop: active?.stop || randomUUID(),
        page,
        created,
        layout,
        ids,
        add,
        transient: body.transient === true,
      };
      const { delta } = materialize(note, d);
      if (Buffer.byteLength(JSON.stringify(delta)) > MAX_BYTES) fail('Drawing too large.', 413);
      d.remove = delta.remove || [];
      clearTimeout(active?.timer);
      d.timer = setTimeout(() => drop(d), d.transient ? Math.min(ttl, 90000) : ttl);
      d.timer.unref?.();
      drafts.set(p.path, d);
      publish(packet(d));
      return { draft: d.id, added: add.length, replaced: ids.length, page: page + 1 };
    }
    if (!['preview', 'apply', 'undo'].includes(op)) fail('Unknown drawing operation.', 400);
    const undoing = op === 'undo';
    const proposal = undoing ? store.get(owner, String(body.undo)) : active;
    if (!proposal) fail('Undo not available.');
    if (proposal.transient && op === 'apply') fail('Still drawing. Wait for the complete draft.');
    if (!lossless(note, file.text)) fail('The SVG changed outside the editor. Cannot guarantee a lossless edit.');
    const { delta, inverse } = materialize(note, proposal);
    const text = F.serialize(C.apply(note, delta));
    if (Buffer.byteLength(text) > INK_EDIT_MAX) fail('Note is too large to save.', 413);
    if (op === 'preview') return { text, page: proposal.page + 1, cleared: !proposal.add.length, draft };
    const undo = randomUUID();
    if (Buffer.byteLength(JSON.stringify(inverse)) > MAX_BYTES)
      fail('Too much ink to restore in one step. Select fewer strokes.', 413);
    store.save(owner, undo, inverse);
    // The room lock protects against pens. The actor's compare-and-replace
    // also rejects an outside save between the read and the write.
    let result;
    try {
      result = await p.write(text, file.sha, 'drawing');
    } catch (error) {
      // Keep the rescue record if the write may already have completed.
      if (/changed on disk/.test(error.message)) store.forget(undo);
      throw error;
    }
    if (!undoing) drop(active);
    else store.forget(body.undo);
    return {
      committed: { text, sha: result.sha, delta },
      undo,
      added: proposal.add.length,
      replaced: proposal.ids.length,
    };
  }
  return { run, joined };
}
module.exports = { createDrawings, undoStore, fingerprint, materialize, MAX_BYTES };
