'use strict';
// reading-store.js — the files of a person's reading list (design/111).
//
// Runs as the library's owner, always: the hub reaches it only through an
// actor (person-ops.js 'reading'), in its own process for the owner and in a
// person's host process for someone on their own account, so Linux decides
// what it may touch (design/106). What an item is and holds is reading.js;
// this is where it is kept: one folder per item, every file written whole
// (a temporary file, then a rename), the changes to one item one after the
// other.
const fsp = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const R = require('./reading.js');
const { fail, clean, day, slugify, checkId, itemDir, partPath, fieldValue, applyFields, normalizeMark, normalizePdfMarks, markCount, notesMarkdown,
  STATES, ID_RE, MAX_PART, MAX_MARKS, PERSON_FIELDS, META_FIELDS } = R;
const MAX_ITEMS = 5000;
const TRASH = '.trash';
const nowIso = () => new Date().toISOString();
const absRoot = root => {
  if (typeof root !== 'string' || !path.isAbsolute(root) || root.includes('\0')) throw fail('a library is an absolute folder');
  return path.resolve(root);
};
const cleanText = R.cleanText;

// ---- files, atomically -----------------------------------------------------

async function writeAtomic(file, data) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), '.' + path.basename(file) + '.' + process.pid + '-' + crypto.randomBytes(4).toString('hex'));
  await fsp.writeFile(tmp, data);
  try { await fsp.rename(tmp, file); } catch (e) { await fsp.rm(tmp, { force: true }); throw e; }
}
async function readJson(file, fallback) {
  try { return JSON.parse(await fsp.readFile(file, 'utf8')); } catch { return fallback; }
}
const exists = p => fsp.stat(p).then(() => true, () => false);

// Each item's changes in order: two devices saving the place and a mark at
// once must not lose one of them (read, change, write is one step here).
const queues = new Map();
function serial(key, job) {
  const prev = queues.get(key) || Promise.resolve();
  const run = prev.then(job, job);
  const tail = run.catch(() => {});
  queues.set(key, tail);
  tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
  return run;
}

async function summary(root, id, item) {
  const dir = itemDir(root, id);
  let names = [];
  try { names = await fsp.readdir(dir); } catch {}
  const has = n => names.includes(n);
  let notes = [];
  if (has('notes')) { try { notes = (await fsp.readdir(path.join(dir, 'notes'))).filter(n => /\.(ink\.svg|md)$/i.test(n)).sort(); } catch {} }
  const kind = has('paper.pdf') ? 'pdf' : has('article.html') ? 'article' : 'link';
  return {
    ...item, id, kind, dir,
    files: { pdf: has('paper.pdf'), marked: has('paper.marked.pdf'), article: has('article.html'), markdown: has('article.md'), notes: notes.map(n => path.join(dir, 'notes', n)) },
    projects: item.projects || [], state: STATES.includes(item.state) ? item.state : 'unread',
    marks: item.marks || 0,
  };
}

const readInk = async dir => { const d = await readJson(path.join(dir, 'ink.json'), null); return d && Array.isArray(d.strokes) ? d.strokes : []; };
async function writeNotes(root, id, item, marks) {
  const dir = itemDir(root, id);
  const s = await summary(root, id, item);
  await writeAtomic(path.join(dir, 'notes.md'), notesMarkdown(item, marks, { pdf: s.files.pdf, marked: s.files.marked, article: s.files.markdown, notes: s.files.notes, ink: await readInk(dir) }));
}

// ---- the marked copy of a paper (design/113) --------------------------------
// Made again from the paper and its marks a moment after they change (and
// at once when someone asks for the file): reading-export.js.
const exportsDue = new Map(); // item folder → timer
function exportSoon(root, id) {
  const dir = itemDir(root, id);
  clearTimeout(exportsDue.get(dir));
  const timer = setTimeout(() => { exportsDue.delete(dir); exportNow(root, id).catch(e => console.error('[reading] marked copy of ' + id + ': ' + e.message)); }, 2500);
  if (timer.unref) timer.unref();
  exportsDue.set(dir, timer);
}
function exportNow(root, id) {
  const dir = itemDir(root, id);
  clearTimeout(exportsDue.get(dir)); exportsDue.delete(dir);
  return serial(dir, async () => {
    const paper = path.join(dir, 'paper.pdf'), marked = path.join(dir, 'paper.marked.pdf');
    if (!(await exists(paper))) return { ok: false };
    const marks = await readJson(path.join(dir, 'marks.json'), null);
    const list = (marks && marks.pdf && marks.pdf.list) || [];
    const strokes = await readInk(dir);
    // Marks made in the PDF itself by an older reader (no places kept
    // beside it): that copy is theirs, and stays.
    if (!list.some(m => m.rects) && !strokes.some(s => s.page) && list.length) return { ok: true, kept: true };
    const bytes = await require('./reading-export.js').markedPdf(await fsp.readFile(paper), list, strokes);
    if (bytes) await writeAtomic(marked, bytes); else await fsp.rm(marked, { force: true });
    const item = await readJson(path.join(dir, 'item.json'), null);
    if (item) await writeNotes(root, id, item, marks);
    return { ok: true, marked: !!bytes };
  });
}
// ---- the store: run as the library's owner (person-ops 'reading') ----------

const store = {
  /** Every item, newest first. */
  async list(root) {
    root = absRoot(root);
    let names = [];
    try { names = await fsp.readdir(root); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    const out = [];
    for (const id of names) {
      if (!ID_RE.test(id)) continue;
      const item = await readJson(path.join(root, id, 'item.json'), null);
      if (!item) continue;
      out.push(await summary(root, id, item));
      if (out.length >= MAX_ITEMS) break;
    }
    out.sort((a, b) => String(b.savedAt || '').localeCompare(String(a.savedAt || '')));
    return out;
  },
  /** One item, its marks, and its article's text when asked. */
  async get(root, id, { article = false } = {}) {
    const dir = itemDir(root, id);
    const item = await readJson(path.join(dir, 'item.json'), null);
    if (!item) throw fail('no such item in your reading list', 404);
    const marks = await readJson(path.join(dir, 'marks.json'), { v: 1, article: [], pdf: { list: [] } });
    const out = { item: await summary(root, id, item), marks, ink: await readInk(dir) };
    if (article) { try { out.html = await fsp.readFile(path.join(dir, 'article.html'), 'utf8'); } catch {} }
    return out;
  },
  /**
   * A new item. meta: what is known of it (META_FIELDS and the person's own);
   * parts: { 'paper.pdf': bytes, 'article.html': text, … }. The same address
   * saved again is not a second item: the one there is answered (and given
   * what this save brought that it lacked), so a double click is harmless.
   */
  async create(root, meta = {}, parts = {}) {
    root = absRoot(root);
    await fsp.mkdir(root, { recursive: true });
    const url = fieldValue('url', meta.url);
    const doi = fieldValue('doi', meta.doi);
    // The same PDF, byte for byte, is the same item too (a file has no address).
    const pdf = parts && parts['paper.pdf'] != null ? Buffer.from(parts['paper.pdf']) : null;
    const pdfSha = pdf ? crypto.createHash('sha256').update(pdf).digest('hex') : null;
    if (url || doi || pdfSha) {
      for (const it of await store.list(root)) {
        if ((url && it.url === url) || (doi && it.doi === doi) || (pdfSha && it.pdfSha === pdfSha)) {
          for (const [name, data] of Object.entries(parts || {})) {
            if (data == null) continue;
            const file = partPath(root, it.id, name);
            if (!(await exists(file))) await writeAtomic(file, typeof data === 'string' ? data : Buffer.from(data));
          }
          if (pdfSha && !it.pdfSha && !it.files.pdf) {
            const kept = await readJson(path.join(root, it.id, 'item.json'), null);
            if (kept) { kept.pdfSha = pdfSha; await writeAtomic(path.join(root, it.id, 'item.json'), JSON.stringify(kept, null, 2) + '\n'); }
          }
          const got = await store.get(root, it.id);
          await writeNotes(root, it.id, got.item, got.marks);
          return { ...(await store.get(root, it.id)).item, again: true };
        }
      }
    }
    const savedAt = nowIso();
    const base = day(savedAt) + '-' + slugify(meta.title || (url ? new URL(url).hostname : 'untitled'));
    let id = base, n = 1, dir;
    for (;;) {
      dir = path.join(root, id);
      try { await fsp.mkdir(dir); break; } catch (e) { if (e.code !== 'EEXIST') throw e; }
      id = `${base}-${++n}`;
      if (n > 999) throw fail('too many items with this title today', 409);
    }
    const item = { v: 1, title: null, savedAt, state: 'unread', projects: [] };
    applyFields(item, meta, META_FIELDS);
    applyFields(item, meta, PERSON_FIELDS);
    if (!item.title) item.title = url ? new URL(url).hostname : 'Untitled';
    item.savedFrom = clean(meta.savedFrom, 120) || null;
    item.by = clean(meta.by, 80) || null;
    if (pdfSha) item.pdfSha = pdfSha;
    for (const [name, data] of Object.entries(parts || {})) {
      if (data == null) continue;
      const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
      if (bytes.length > MAX_PART) throw fail('too large to keep', 413);
      await writeAtomic(partPath(root, id, name), bytes);
    }
    await writeAtomic(path.join(dir, 'item.json'), JSON.stringify(item, null, 2) + '\n');
    await writeNotes(root, id, item, null);
    return (await store.get(root, id)).item;
  },
  /** One part of an item, written whole (a PDF, its marked copy, an image). */
  async put(root, id, name, data) {
    const file = partPath(root, id, name);
    const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
    if (bytes.length > MAX_PART) throw fail('too large to keep', 413);
    if (name.endsWith('.pdf') && bytes.subarray(0, 5).toString('latin1') !== '%PDF-') throw fail('this is not a PDF');
    return serial(itemDir(root, id), async () => {
      if (!(await exists(path.join(itemDir(root, id), 'item.json')))) throw fail('no such item in your reading list', 404);
      await writeAtomic(file, bytes);
      const item = await readJson(path.join(itemDir(root, id), 'item.json'), {});
      if (name === 'paper.pdf') {
        item.pdfSha = crypto.createHash('sha256').update(bytes).digest('hex');
        await writeAtomic(path.join(itemDir(root, id), 'item.json'), JSON.stringify(item, null, 2) + '\n');
      }
      await writeNotes(root, id, item, await readJson(path.join(itemDir(root, id), 'marks.json'), null));
      return { ok: true, size: bytes.length };
    });
  },
  /**
   * Change an item. who: 'person' (title, projects, state, where the reader
   * is) or 'server' (what the paper is, found after saving, as well).
   */
  async update(root, id, patch = {}, { who = 'person' } = {}) {
    const dir = itemDir(root, id);
    return serial(dir, async () => {
      const item = await readJson(path.join(dir, 'item.json'), null);
      if (!item) throw fail('no such item in your reading list', 404);
      const allowed = who === 'server' ? new Set([...PERSON_FIELDS, ...META_FIELDS]) : PERSON_FIELDS;
      const before = item.state;
      applyFields(item, patch, allowed);
      if (!item.title) item.title = 'Untitled';
      if (item.state !== before) {
        if (item.state === 'done') item.doneAt = nowIso(); else delete item.doneAt;
        if (item.state === 'reading' && !item.openedAt) item.openedAt = nowIso();
      }
      // The person chose the projects: the guess has done its work.
      if (who === 'person' && patch.projects !== undefined) delete item.suggested;
      item.updatedAt = nowIso();
      await writeAtomic(path.join(dir, 'item.json'), JSON.stringify(item, null, 2) + '\n');
      if (patch.title !== undefined || patch.projects !== undefined || patch.state !== undefined || who === 'server') {
        await writeNotes(root, id, item, await readJson(path.join(dir, 'marks.json'), null));
      }
      return summary(root, id, item);
    });
  },
  /**
   * A change to the marks. op: { add: mark } | { change: { id, note, color } }
   * | { remove: id } for an article's highlights and notes, or { pdf: [...] }:
   * the summary of the marks in the PDF, replaced whole (the marks
   * themselves are in paper.marked.pdf).
   */
  async mark(root, id, op = {}) {
    const dir = itemDir(root, id);
    return serial(dir, async () => {
      const item = await readJson(path.join(dir, 'item.json'), null);
      if (!item) throw fail('no such item in your reading list', 404);
      const marks = await readJson(path.join(dir, 'marks.json'), { v: 1, article: [], pdf: { list: [] } });
      marks.article = Array.isArray(marks.article) ? marks.article : [];
      let result = null;
      if (op.add) {
        if (marks.article.length >= MAX_MARKS) throw fail('too many marks on one item', 413);
        result = normalizeMark(op.add);
        marks.article = marks.article.filter(m => m.id !== result.id).concat(result);
      } else if (op.change) {
        const m = marks.article.find(x => x.id === String(op.change.id || ''));
        if (!m) throw fail('this mark is gone (removed on another device?)', 404);
        if (op.change.note !== undefined) m.note = cleanText(op.change.note, 8000).trim();
        if (['yellow', 'green', 'pink', 'blue'].includes(op.change.color)) m.color = op.change.color;
        m.changedAt = nowIso();
        result = m;
      } else if (op.remove) {
        marks.article = marks.article.filter(m => m.id !== String(op.remove));
      } else if (op.pdf) {
        marks.pdf = { at: nowIso(), list: normalizePdfMarks(op.pdf) };
      } else if (op.pdfAdd || op.pdfChange || op.pdfRemove) {
        // One mark on a paper's page (design/113), by its id: two devices
        // marking at once add up.
        const list = marks.pdf && Array.isArray(marks.pdf.list) ? marks.pdf.list : [];
        if (op.pdfAdd) {
          if (list.length >= MAX_MARKS) throw fail('too many marks on one item', 413);
          result = R.normalizePdfMark({ ...op.pdfAdd, rects: op.pdfAdd.rects || [] });
          if (!result.rects.length) throw fail('a mark on a page needs its place');
          marks.pdf = { at: nowIso(), list: list.filter(m => m.id !== result.id).concat(result).sort((a, b) => a.page - b.page || ((a.rects && a.rects[0] && a.rects[0][1]) || 0) - ((b.rects && b.rects[0] && b.rects[0][1]) || 0)) };
        } else if (op.pdfChange) {
          const m = list.find(x => x.id && x.id === String(op.pdfChange.id || ''));
          if (!m) throw fail('this mark is gone (removed on another device?)', 404);
          if (op.pdfChange.note !== undefined) m.note = cleanText(op.pdfChange.note, 8000).trim();
          if (R.COLORS.includes(op.pdfChange.color)) m.color = op.pdfChange.color;
          m.changedAt = nowIso();
          result = m;
          marks.pdf = { at: nowIso(), list };
        } else marks.pdf = { at: nowIso(), list: list.filter(m => m.id !== String(op.pdfRemove)) };
        exportSoon(root, id);
      } else throw fail('what should change in the marks?');
      marks.v = 1;
      await writeAtomic(path.join(dir, 'marks.json'), JSON.stringify(marks, null, 2) + '\n');
      item.marks = markCount(marks, await readInk(dir));
      if (item.state === 'unread') { item.state = 'reading'; item.openedAt = item.openedAt || nowIso(); }
      await writeAtomic(path.join(dir, 'item.json'), JSON.stringify(item, null, 2) + '\n');
      await writeNotes(root, id, item, marks);
      return { mark: result, marks };
    });
  },
  /**
   * The pen's lines on an item (design/113). op: { add: [lines], remove:
   * [ids] }: lines are a set by their ids, so two devices writing at once
   * add up, and a line erased on one is gone on both.
   */
  async ink(root, id, op = {}) {
    const dir = itemDir(root, id);
    return serial(dir, async () => {
      const item = await readJson(path.join(dir, 'item.json'), null);
      if (!item) throw fail('no such item in your reading list', 404);
      let strokes = await readInk(dir);
      const gone = new Set((Array.isArray(op.remove) ? op.remove : []).map(String));
      if (gone.size) strokes = strokes.filter(s => !gone.has(s.id));
      const add = (Array.isArray(op.add) ? op.add : []).map(R.normalizeStroke);
      if (add.length) {
        const have = new Set(strokes.map(s => s.id));
        for (const s of add) if (!have.has(s.id)) { strokes.push(s); have.add(s.id); }
        if (strokes.length > R.MAX_STROKES) throw fail('too many pen lines on one item', 413);
      }
      if (!add.length && !gone.size) return { strokes: strokes.length };
      await writeAtomic(path.join(dir, 'ink.json'), JSON.stringify({ v: 1, strokes }) + '\n');
      const marks = await readJson(path.join(dir, 'marks.json'), null);
      item.marks = markCount(marks, strokes);
      if (item.state === 'unread') { item.state = 'reading'; item.openedAt = item.openedAt || nowIso(); }
      await writeAtomic(path.join(dir, 'item.json'), JSON.stringify(item, null, 2) + '\n');
      if (strokes.some(s => s.page) || add.some(s => s.page) || gone.size) exportSoon(root, id);
      await writeNotes(root, id, item, marks);
      return { strokes: strokes.length };
    });
  },
  /** The marked copy of a paper, made now if a change still waits for it. */
  async flushExport(root, id) {
    if (!exportsDue.has(itemDir(root, id))) return { ok: true, due: false };
    return exportNow(root, id);
  },
  /** Out of the list, not lost: the folder waits in <root>/.trash. */
  async remove(root, id) {
    const dir = itemDir(root, id);
    return serial(dir, async () => {
      if (!(await exists(path.join(dir, 'item.json')))) throw fail('no such item in your reading list', 404);
      const trash = path.join(absRoot(root), TRASH);
      await fsp.mkdir(trash, { recursive: true });
      const to = path.join(trash, id + '--' + Date.now());
      await fsp.rename(dir, to);
      return { ok: true, trash: to };
    });
  },
  /** Back from the trash: the newest copy of this item there. */
  async restore(root, id) {
    checkId(id);
    const trash = path.join(absRoot(root), TRASH);
    let names = [];
    try { names = await fsp.readdir(trash); } catch {}
    const hit = names.filter(n => n.startsWith(id + '--')).sort().pop();
    if (!hit) throw fail('it is no longer in the trash', 404);
    const to = itemDir(root, id);
    if (await exists(to)) throw fail('an item with this name is back already', 409);
    await fsp.rename(path.join(trash, hit), to);
    return (await store.get(root, id)).item;
  },
  /** Where a note about an item goes (a folder in the item). */
  async notesFolder(root, id) {
    const dir = path.join(itemDir(root, id), 'notes');
    await fsp.mkdir(dir, { recursive: true });
    return dir;
  },
};
const STORE_METHODS = Object.keys(store);


module.exports = { store, STORE_METHODS };
