'use strict';
// reading.js — a person's reading list (design/111).
//
// Papers and articles a person saves to read later: from the browser (the
// extension, one click), from a phone or the tablet (Android's Share), from
// Chattering itself (a link or a PDF dropped on the Reading page), or from
// the command line. Each person has one library, in their own home, written
// as them (person-ops.js 'reading'): Linux keeps one person's reading from
// another's, as it does for their files.
//
// A library is a plain folder an agent can read without being told how:
//
//   <root>/<id>/item.json         what it is, where it came from, its projects,
//                                 whether it is read, where the reader is
//          paper.pdf              the paper as saved, never changed
//          paper.marked.pdf       the same paper with the person's marks
//                                 (highlights, pen, notes: real PDF annotations)
//          article.html           an article as Readability took it out of
//                                 its page (images beside it, in images/)
//          article.md             the same article as Markdown, for agents
//          marks.json             highlights and notes on an article; a
//                                 summary of the marks in the PDF
//          notes.md               everything above in words: the person's
//                                 highlights and notes, for agents and grep
//          notes/                 handwritten or typed notes about it
//
// <id> is the day it was saved and its title: 2026-11-09-attention-is-all-you-need.
// One item belongs to any number of projects (a paper often matters to two);
// none means it waits in the inbox. Nothing here decides who may see what:
// the server picks the library (the requester's own), and Linux the rest.
//
// This module is pure (what a page is, what an item holds, which project it
// is for, a safe fetch); the files are kept by reading-store.js, which runs
// only as the library's owner (person-ops.js 'reading').
const path = require('path');
const crypto = require('crypto');

const ID_RE = /^[a-z0-9][a-z0-9-]{0,95}$/;
const PART_RE = /^(?:paper\.pdf|paper\.marked\.pdf|article\.html|article\.md|images\/[a-z0-9][a-z0-9-]{0,60}\.(?:png|jpe?g|gif|webp|avif))$/;
const STATES = ['unread', 'reading', 'done'];
const MAX_PART = 200 * 1024 * 1024;
const MAX_MARKS = 2000;
const MAX_PROJECTS = 12;
// Fields a person changes from a page; the server may also set the others
// (what a paper is, found after saving).
const PERSON_FIELDS = new Set(['title', 'projects', 'state', 'place']);
const META_FIELDS = new Set(['title', 'authors', 'site', 'venue', 'year', 'published', 'doi', 'arxiv', 'abstract', 'excerpt',
  'lang', 'url', 'pdfUrl', 'pages', 'words', 'suggested', 'pending', 'problem', 'retracted', 'openalex']);

const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const cleanText = (v, max) => String(v ?? '').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').slice(0, max);
const nowIso = () => new Date().toISOString();

function checkId(id) {
  if (typeof id !== 'string' || !ID_RE.test(id)) throw fail('no such item in your reading list', 404);
  return id;
}
function checkPart(name) {
  if (typeof name !== 'string' || !PART_RE.test(name)) throw fail('not a part of a reading item: ' + String(name).slice(0, 60));
  return name;
}
const absRoot = root => {
  if (typeof root !== 'string' || !path.isAbsolute(root) || root.includes('\0')) throw fail('a library is an absolute folder');
  return path.resolve(root);
};
const itemDir = (root, id) => path.join(absRoot(root), checkId(id));
/** The file of one part of an item (checked names only). */
function partPath(root, id, name) { return path.join(itemDir(root, id), checkPart(name)); }

// ---- names -----------------------------------------------------------------

// A title as a folder name: ASCII words, lower case, at most 60 characters.
function slugify(title) {
  const s = String(title || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/['’]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (!s) return 'untitled';
  if (s.length <= 60) return s;
  const cut = s.slice(0, 60);
  const dash = cut.lastIndexOf('-');
  return (dash > 30 ? cut.slice(0, dash) : cut).replace(/-+$/, '');
}
function day(iso) { return String(iso || nowIso()).slice(0, 10); }

// ---- what an item is -------------------------------------------------------

function normalizeAuthors(list) {
  const arr = Array.isArray(list) ? list : String(list || '').split(/\s*(?:;|\||\band\b)\s*/);
  return [...new Set(arr.map(a => clean(a, 120)).filter(Boolean))].slice(0, 40);
}
function normalizeProjects(list) {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.map(p => clean(p, 200)).filter(Boolean))].slice(0, MAX_PROJECTS);
}
function normalizePlace(p) {
  if (!p || typeof p !== 'object') return null;
  const out = { at: nowIso() };
  if (Number.isFinite(Number(p.page)) && Number(p.page) >= 1) out.page = Math.floor(Number(p.page));
  if (Number.isFinite(Number(p.pages)) && Number(p.pages) >= 1) out.pages = Math.floor(Number(p.pages));
  if (Number.isFinite(Number(p.fraction))) out.fraction = Math.max(0, Math.min(1, Number(p.fraction)));
  // Where on its screen-sized pages (design/113): an article's first word
  // on the screen (a count of characters of its text), a paper's height on
  // its page (0 at the top). Every screen cuts its own pages: these say
  // where the reader is whatever the cut.
  if (Number.isFinite(Number(p.offset)) && Number(p.offset) >= 0) out.offset = Math.floor(Number(p.offset));
  if (Number.isFinite(Number(p.top))) out.top = Math.round(Math.max(0, Math.min(1, Number(p.top))) * 1000) / 1000;
  if (p.device) out.device = clean(p.device, 60);
  return out.page || out.fraction != null ? out : null;
}
// One field as it may be kept.
function fieldValue(k, v) {
  switch (k) {
    case 'title': return clean(v, 400) || null;
    case 'authors': return normalizeAuthors(v);
    case 'projects': return normalizeProjects(v);
    case 'state': return STATES.includes(v) ? v : undefined;
    case 'place': return normalizePlace(v);
    case 'year': return Number.isFinite(Number(v)) && Number(v) > 1000 && Number(v) < 3000 ? Math.floor(Number(v)) : null;
    case 'pages': case 'words': return Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.floor(Number(v)) : null;
    case 'abstract': return clean(v, 4000) || null;
    case 'excerpt': return clean(v, 600) || null;
    case 'suggested': return Array.isArray(v) ? v.filter(s => s && s.project).slice(0, 5).map(s => ({ project: clean(s.project, 200), score: Math.round((Number(s.score) || 0) * 1000) / 1000 })) : [];
    case 'pending': case 'retracted': return v ? true : undefined;
    case 'problem': return v ? clean(v, 400) : undefined;
    case 'url': case 'pdfUrl': case 'openalex': return /^https?:\/\//i.test(String(v || '')) ? String(v).slice(0, 2000) : null;
    case 'doi': { const d = doiFrom(v); return d || null; }
    default: return clean(v, 300) || null;
  }
}
function applyFields(item, patch, allowed) {
  for (const [k, v] of Object.entries(patch || {})) {
    if (!allowed.has(k)) continue;
    const value = fieldValue(k, v);
    if (value === undefined || value === null || (Array.isArray(value) && !value.length && k !== 'projects' && k !== 'suggested')) delete item[k];
    else item[k] = value;
  }
  return item;
}

// What a list shows of an item, with which of its files exist.
// ---- marks, and the notes an agent reads ----------------------------------

function normalizeMark(m) {
  if (!m || typeof m !== 'object') throw fail('a mark is an object');
  const quote = cleanText(m.quote, 4000).trim();
  const note = cleanText(m.note, 8000).trim();
  if (!quote && !note) throw fail('a mark needs the words it marks, or a note');
  return {
    id: typeof m.id === 'string' && /^[a-z0-9]{6,32}$/.test(m.id) ? m.id : crypto.randomBytes(6).toString('hex'),
    quote, prefix: cleanText(m.prefix, 64), suffix: cleanText(m.suffix, 64), note,
    color: ['yellow', 'green', 'pink', 'blue'].includes(m.color) ? m.color : 'yellow',
    at: typeof m.at === 'string' ? m.at.slice(0, 40) : nowIso(), by: clean(m.by, 80) || null,
  };
}
const COLORS = ['yellow', 'green', 'pink', 'blue'];
const num = (v, lo, hi) => { const n = Number(v); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : null; };
const round2 = n => Math.round(n * 100) / 100;
// A mark on a paper's page (design/113): the words it covers and where they
// are, as rectangles in the page's own units (points from its top left
// corner), so every screen and the marked copy of the PDF draw it the same.
function normalizePdfMark(m) {
  const out = {
    page: Math.max(1, Math.floor(Number(m && m.page) || 1)),
    kind: ['highlight', 'note', 'ink', 'text', 'underline', 'strike', 'stamp'].includes(m && m.kind) ? m.kind : 'note',
    text: cleanText(m && m.text, 4000).trim(), note: cleanText(m && m.note, 8000).trim(),
  };
  if (m && typeof m.id === 'string' && /^[a-z0-9]{6,32}$/.test(m.id)) out.id = m.id;
  if (m && Array.isArray(m.rects)) {
    out.rects = m.rects.slice(0, 400).map(r => Array.isArray(r) && r.length === 4 ? r.map(v => num(v, -20000, 20000)) : null)
      .filter(r => r && r.every(v => v != null) && r[2] > r[0] && r[3] > r[1]).map(r => r.map(round2));
    out.id ||= crypto.randomBytes(6).toString('hex');
    out.color = COLORS.includes(m.color) ? m.color : 'yellow';
    out.at = typeof m.at === 'string' ? m.at.slice(0, 40) : nowIso();
  }
  return out;
}
function normalizePdfMarks(list) {
  if (!Array.isArray(list)) return [];
  return list.slice(0, MAX_MARKS).map(normalizePdfMark);
}
// A line of the pen on what is read (design/113). On a paper: `page`, its
// points in the page's units. On an article: `o`, the character of the text
// it was drawn at (with `q`, the words there), its points in ems from that
// character, so it follows its words when another screen cuts the lines
// elsewhere. pts: x, y, pressure (0..1), repeated.
const MAX_STROKES = 20000, MAX_STROKE_POINTS = 6000;
function normalizeStroke(s) {
  if (!s || typeof s !== 'object' || !Array.isArray(s.pts) || s.pts.length < 3 || s.pts.length % 3) throw fail('a pen line is its points');
  if (s.pts.length > MAX_STROKE_POINTS * 3) throw fail('this pen line is too long', 413);
  const pts = s.pts.map((v, i) => { const n = num(v, -100000, 100000); if (n == null) throw fail('a pen line is its points'); return i % 3 === 2 ? Math.round(Math.max(0, Math.min(1, n)) * 100) / 100 : Math.round(n * 1000) / 1000; });
  const out = {
    id: typeof s.id === 'string' && /^[a-z0-9]{6,32}$/.test(s.id) ? s.id : crypto.randomBytes(8).toString('hex'),
    pts, w: num(s.w, 0.001, 200) || 1,
    t0: Number.isFinite(Number(s.t0)) ? Math.floor(Number(s.t0)) : Date.now(),
  };
  if (typeof s.pen === 'string' && /^[a-z][a-z0-9-]{0,23}$/.test(s.pen)) out.pen = s.pen;
  if (typeof s.color === 'string' && /^#[0-9a-f]{6}$/i.test(s.color)) out.color = s.color.toLowerCase();
  if (Number.isFinite(Number(s.page)) && Number(s.page) >= 1) out.page = Math.floor(Number(s.page));
  else if (Number.isFinite(Number(s.o)) && Number(s.o) >= 0) { out.o = Math.floor(Number(s.o)); out.q = cleanText(s.q, 48); }
  else throw fail('a pen line is on a page, or at a word');
  return out;
}
// Where the pen wrote, for the notes an agent reads: the pages of a paper,
// the words of an article.
function inkPlaces(strokes) {
  const pages = new Map(), words = new Map();
  for (const s of strokes || []) {
    if (s.page) pages.set(s.page, (pages.get(s.page) || 0) + 1);
    else if (s.o != null && !words.has(s.o)) words.set(s.o, s.q || '');
  }
  return { pages: [...pages.keys()].sort((a, b) => a - b), words: [...words.entries()].sort((a, b) => a[0] - b[0]).map(x => x[1]) };
}

/** Everything about an item in words: what it is, and the person's marks. */
function notesMarkdown(item, marks, extra = {}) {
  const lines = [`# ${item.title || 'Untitled'}`, ''];
  const by = (item.authors || []).slice(0, 8).join(', ') + ((item.authors || []).length > 8 ? ', et al.' : '');
  const where = [by, item.venue || item.site, item.year || (item.published ? String(item.published).slice(0, 4) : '')].filter(Boolean).join(' · ');
  if (where) lines.push(where, '');
  if (item.url) lines.push(`- Source: ${item.url}`);
  if (item.doi) lines.push(`- DOI: https://doi.org/${item.doi}`);
  lines.push(`- Saved: ${day(item.savedAt)}${item.savedFrom ? ' from ' + item.savedFrom : ''}`);
  lines.push(`- Projects: ${(item.projects || []).length ? item.projects.join(', ') : 'none yet (in the inbox)'}`);
  lines.push(`- State: ${item.state || 'unread'}${item.place && item.place.page ? ` (page ${item.place.page}${item.place.pages ? ' of ' + item.place.pages : ''})` : ''}`);
  const files = [];
  if (extra.pdf) files.push('paper.pdf (as saved)');
  if (extra.marked) files.push('paper.marked.pdf (with the reader\u2019s marks)');
  if (extra.article) files.push('article.md (the text)');
  for (const n of extra.notes || []) files.push('notes/' + path.basename(n));
  if (files.length) lines.push(`- Files here: ${files.join(', ')}`);
  if (item.abstract) lines.push('', '## Abstract', '', item.abstract);
  const art = (marks && marks.article) || [];
  const pdf = (marks && marks.pdf && marks.pdf.list) || [];
  const pen = inkPlaces(extra.ink);
  if (art.length || pdf.length || pen.pages.length || pen.words.length) {
    lines.push('', '## The reader\u2019s highlights and notes', '');
    for (const m of art) {
      if (m.quote) lines.push(...m.quote.split('\n').map(l => '> ' + l));
      if (m.note) lines.push(m.quote ? '' : '', `Note: ${m.note}`);
      lines.push('');
    }
    for (const m of pdf) {
      const head = `Page ${m.page}, ${m.kind === 'ink' ? 'pen marks' : m.kind}`;
      if (m.text) lines.push(`${head}:`, ...m.text.split('\n').map(l => '> ' + l));
      else lines.push(head + (m.note ? ':' : ''));
      if (m.note) lines.push(`Note: ${m.note}`);
      lines.push('');
    }
    // The pen's own lines are drawings: where they are is said, and the
    // marked copy of a paper shows them.
    if (pen.pages.length) lines.push(`Pen marks on page${pen.pages.length > 1 ? 's' : ''} ${pen.pages.join(', ')} (drawn in paper.marked.pdf).`, '');
    for (const q of pen.words.slice(0, 200)) lines.push(`Pen marks at: “${q}…”`);
  } else lines.push('', 'No highlights or notes yet.');
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

// Highlights and notes, and each place the pen wrote (a page, a word), once.
const markCount = (marks, strokes) => { const pen = inkPlaces(strokes); return ((marks && marks.article) || []).length + ((marks && marks.pdf && marks.pdf.list) || []).length + pen.pages.length + pen.words.length; };


// ---- what a saved page is: identifiers, and the page's own words ----------

/** A DOI in a string (an address, a meta tag, a citation). Lower case. */
function doiFrom(v) {
  const s = String(v ?? '');
  let m = /(?:doi\.org\/|doi:\s*|\/doi\/(?:abs\/|full\/|pdf\/|epdf\/)?)(10\.\d{4,9}\/[^\s"'<>?#]+)/i.exec(s) || /\b(10\.\d{4,9}\/[^\s"'<>?#]+)/.exec(s);
  if (!m) return null;
  let d = m[1];
  try { d = decodeURIComponent(d); } catch {}
  d = d.replace(/[.,;:)\]]+$/, '').replace(/\/(?:full|abstract|pdf|epdf)$/i, '');
  return /^10\.\d{4,9}\/\S+$/.test(d) ? d.toLowerCase() : null;
}
/** An arXiv id in an address: 2106.01234 (versions dropped), or old-style. */
function arxivFrom(url) {
  const m = /arxiv\.org\/(?:abs|pdf|html)\/([a-z-]+(?:\.[A-Z]{2})?\/\d{7}|\d{4}\.\d{4,5})(?:v\d+)?/i.exec(String(url || ''));
  return m ? m[1] : null;
}
const decodeEntities = s => String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => { try { return String.fromCodePoint(Number(n)); } catch { return ''; } })
  .replace(/&#x([0-9a-f]+);/gi, (_, n) => { try { return String.fromCodePoint(parseInt(n, 16)); } catch { return ''; } })
  .replace(/&amp;/g, '&');
/**
 * The meta tags of an HTML page that say what it is: the Highwire/Google
 * Scholar citation tags every publisher writes, Dublin Core, Open Graph.
 * Read with a pattern (the page is never run), in its head only.
 */
function pageMeta(html) {
  const head = String(html || '').slice(0, 400000).split(/<\/head>/i)[0];
  const tags = {};
  for (const m of head.matchAll(/<meta\b[^>]*>/gi)) {
    const attr = n => { const a = new RegExp('\\b' + n + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s>]+))', 'i').exec(m[0]); return a ? decodeEntities(a[1] ?? a[2] ?? a[3] ?? '') : null; };
    const key = (attr('name') || attr('property') || '').toLowerCase();
    const value = attr('content');
    if (!key || value == null) continue;
    (tags[key] ||= []).push(value.trim());
  }
  const one = (...keys) => { for (const k of keys) if (tags[k] && tags[k][0]) return tags[k][0]; return null; };
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(head);
  return {
    title: one('citation_title', 'dc.title', 'og:title', 'twitter:title') || (title ? clean(decodeEntities(title[1]), 400) : null),
    authors: tags.citation_author || tags['dc.creator'] || (one('author') ? [one('author')] : []),
    doi: doiFrom(one('citation_doi', 'dc.identifier', 'prism.doi', 'bepress_citation_doi') || ''),
    pdfUrl: one('citation_pdf_url'),
    venue: one('citation_journal_title', 'citation_conference_title', 'prism.publicationname'),
    published: one('citation_publication_date', 'citation_date', 'citation_online_date', 'dc.date', 'article:published_time'),
    site: one('og:site_name'),
    abstract: one('citation_abstract', 'dc.description'),
    excerpt: one('description', 'og:description', 'twitter:description'),
    lang: (/<html\b[^>]*\blang\s*=\s*["']?([a-z-]{2,10})/i.exec(String(html || '').slice(0, 2000)) || [])[1] || null,
  };
}

/**
 * What a save brought, as the fields of an item. input: what the extension
 * or a page sends: { url, title, meta: pageMeta-shaped, article: Readability's
 * result, doi, project(s), selection }.
 */
function fromCapture(input = {}) {
  const meta = input.meta && typeof input.meta === 'object' ? input.meta : {};
  const art = input.article && typeof input.article === 'object' ? input.article : {};
  const url = fieldValue('url', input.url);
  const arxiv = arxivFrom(url) || null;
  const doi = doiFrom(input.doi || meta.doi || '') || doiFrom(url || '') || (arxiv && /^\d{4}\.\d{4,5}$/.test(arxiv) ? '10.48550/arxiv.' + arxiv : null);
  const words = art.textContent ? String(art.textContent).split(/\s+/).filter(Boolean).length : null;
  const year = (String(meta.published || art.publishedTime || '').match(/\b(1[89]\d\d|20\d\d)\b/) || [])[1];
  return {
    url, doi, arxiv,
    title: clean(meta.title || art.title || input.title, 400) || null,
    authors: normalizeAuthors(meta.authors && meta.authors.length ? meta.authors : art.byline ? [art.byline] : []),
    site: clean(meta.site || art.siteName || (url ? new URL(url).hostname.replace(/^www\./, '') : ''), 200) || null,
    venue: clean(meta.venue, 300) || null,
    published: clean(meta.published || art.publishedTime, 40) || null,
    year: year ? Number(year) : null,
    abstract: clean(meta.abstract, 4000) || null,
    excerpt: clean(art.excerpt || meta.excerpt, 600) || null,
    lang: clean(art.lang || meta.lang, 12) || null,
    pdfUrl: fieldValue('pdfUrl', meta.pdfUrl || (arxiv ? `https://arxiv.org/pdf/${arxiv}` : null)),
    words,
    projects: normalizeProjects(input.projects || (input.project ? [input.project] : [])),
  };
}

// ---- what a PDF says it is ----------------------------------------------------

// A PDF string's text: (literal) with its escapes, UTF-16 when it says so.
function pdfString(raw) {
  let b = Buffer.from(String(raw).replace(/\\([nrtbf()\\]|[0-7]{1,3}|\r?\n)/g, (_, c) => {
    if (/^[0-7]/.test(c)) return String.fromCharCode(parseInt(c, 8) & 255);
    return { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' }[c] ?? (/[\r\n]/.test(c) ? '' : c);
  }), 'latin1');
  if (b[0] === 0xfe && b[1] === 0xff) { b = Buffer.from(b.subarray(2)); if (b.length % 2) b = b.subarray(0, b.length - 1); return b.swap16().toString('utf16le'); }
  return b.toString('latin1');
}
/**
 * The identity a PDF carries, read without a PDF library: its DOI (the
 * `doi` entry of its information dictionary, or prism:doi / pdfx:doi /
 * dc:identifier of its XMP metadata, which publishers write), and the
 * title of that same metadata packet. Looked for as written and inside
 * compressed object streams. A paper saved as a bare file (dropped,
 * shared, opened from a folder) then gets its details like any other.
 * Nothing is taken from the pages themselves: a reference's DOI must never
 * pass for the paper's.
 */
function pdfInfo(bytes) {
  const out = { doi: null, title: null };
  if (!isPdf(bytes)) return out;
  const zlib = require('zlib');
  const texts = [];
  // XMP packets (plain XML, by convention uncompressed).
  for (let at = 0, n = 0; n < 40; n++) {
    const a = bytes.indexOf('<x:xmpmeta', at);
    if (a < 0) break;
    const b = bytes.indexOf('</x:xmpmeta>', a);
    if (b < 0 || b - a > 2 * 1024 * 1024) { at = a + 10; continue; }
    texts.push({ xmp: true, text: bytes.subarray(a, b).toString('utf8') });
    at = b;
  }
  // The file as written (dictionaries outside object streams).
  const head = bytes.subarray(0, Math.min(bytes.length, 4 * 1024 * 1024)).toString('latin1');
  const tail = bytes.length > 4 * 1024 * 1024 ? bytes.subarray(Math.max(4 * 1024 * 1024, bytes.length - 2 * 1024 * 1024)).toString('latin1') : '';
  texts.push({ text: head }, { text: tail });
  // Object streams (PDF 1.5+ keeps dictionaries in them, compressed).
  let budget = 24 * 1024 * 1024;
  for (let at = 0, n = 0; n < 300 && budget > 0; n++) {
    const a = bytes.indexOf('/ObjStm', at);
    if (a < 0) break;
    at = a + 7;
    const st = bytes.indexOf('stream', a);
    if (st < 0 || st - a > 400) continue;
    let from = st + 6;
    if (bytes[from] === 0x0d) from++;
    if (bytes[from] === 0x0a) from++;
    const end = bytes.indexOf('endstream', from);
    if (end < 0 || end - from > 8 * 1024 * 1024) continue;
    try { const t = zlib.inflateSync(bytes.subarray(from, end), { maxOutputLength: 4 * 1024 * 1024 }); budget -= t.length; texts.push({ text: t.toString('latin1') }); } catch {}
    at = end;
  }
  for (const t of texts) {
    let doi = null;
    if (t.xmp) {
      const m = /<(?:prism|pdfx|crossmark):doi>\s*([^<\s]+)/i.exec(t.text) || /\b(?:prism|pdfx):doi\s*=\s*"([^"]+)"/i.exec(t.text)
        || /<dc:identifier>\s*(?:<rdf:[A-Za-z]+>\s*<rdf:li[^>]*>\s*)?(?:doi:|https?:\/\/(?:dx\.)?doi\.org\/)\s*([^<\s]+)/i.exec(t.text);
      doi = m ? doiFrom(m[1]) : null;
      if (doi && !out.title) {
        const tm = /<dc:title>[\s\S]{0,200}?<rdf:li[^>]*>([^<]{4,400})<\/rdf:li>/i.exec(t.text);
        if (tm) out.title = clean(decodeEntities(tm[1]), 400) || null;
      }
    } else {
      const m = /\/doi\s*\(((?:\\.|[^\\)]){6,200})\)/i.exec(t.text);
      doi = m ? doiFrom(pdfString(m[1])) : null;
    }
    if (doi && !out.doi) out.doi = doi;
    if (out.doi && out.title) break;
  }
  return out;
}

// ---- articles: their images, and their text as Markdown --------------------

const IMAGE_TYPES = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/avif': 'avif' };
/**
 * The pictures an article shows, kept with it: each <img> source (an
 * address, or data the browser already had) is handed to `fetchImage`
 * (src → { type, bytes } or null), kept as images/<n>.<ext>, and the
 * article points to its copy. A picture that cannot be had keeps its
 * address (the page shows it while the site does). srcset is dropped: one
 * picture, the one kept.
 */
async function keepImages(html, fetchImage, { max = 60, maxBytes = 8 * 1024 * 1024 } = {}) {
  const parts = {};
  const seen = new Map();
  let n = 0;
  const jobs = [];
  const src = String(html || '').replace(/\s+srcset\s*=\s*(?:"[^"]*"|'[^']*')/gi, '');
  src.replace(/<img\b[^>]*?\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/gi, (m, a, b) => { const s = decodeEntities(a ?? b ?? ''); if (s && !seen.has(s) && seen.size < max) { seen.set(s, null); jobs.push(s); } return m; });
  for (const s of jobs) {
    let got = null;
    try {
      const dm = /^data:(image\/[a-z+]+);base64,([A-Za-z0-9+/=\s]+)$/i.exec(s);
      if (dm) got = { type: dm[1].toLowerCase(), bytes: Buffer.from(dm[2], 'base64') };
      else if (/^https?:\/\//i.test(s) && fetchImage) got = await fetchImage(s);
    } catch { got = null; }
    const ext = got && IMAGE_TYPES[String(got.type || '').split(';')[0].trim().toLowerCase()];
    if (!ext || !got.bytes || !got.bytes.length || got.bytes.length > maxBytes) continue;
    const name = `images/${String(++n).padStart(3, '0')}.${ext}`;
    parts[name] = got.bytes;
    seen.set(s, name);
  }
  const out = src.replace(/(<img\b[^>]*?\bsrc\s*=\s*)(?:"([^"]*)"|'([^']*)')/gi, (m, pre, a, b) => {
    const s = decodeEntities(a ?? b ?? '');
    const kept = seen.get(s);
    return kept ? `${pre}"${kept}"` : m;
  });
  return { html: out, parts };
}

let readabilityLib = null;
function readability() {
  readabilityLib ||= {
    Readability: require('./vendor/readability/0.6.0/Readability.js'),
    JSDOMParser: require('./vendor/readability/0.6.0/JSDOMParser.js'),
  };
  return readabilityLib;
}
// JSDOMParser reads well-formed markup only; the web's is not. A tolerant
// pass first, as a browser's parser would: void elements closed, the end
// tags HTML leaves implied written out (a <p> ends at the next block, an
// <li> at the next <li>, a cell at the next cell), stray end tags dropped,
// attributes quoted, everything still open closed at the end.
const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const CLOSES_P = new Set(['address', 'article', 'aside', 'blockquote', 'details', 'div', 'dl', 'fieldset', 'figcaption', 'figure', 'footer', 'form',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'main', 'menu', 'nav', 'ol', 'p', 'pre', 'section', 'table', 'ul', 'li', 'dd', 'dt']);
const SIBLINGS = { li: ['li'], dt: ['dt', 'dd'], dd: ['dt', 'dd'], tr: ['tr'], td: ['td', 'th'], th: ['td', 'th'], option: ['option'], thead: ['tbody', 'tfoot'], tbody: ['thead', 'tbody'], tfoot: ['thead', 'tbody'] };
const SCOPE = { li: ['ul', 'ol', 'menu'], dt: ['dl'], dd: ['dl'], tr: ['table', 'thead', 'tbody', 'tfoot'], td: ['tr', 'table'], th: ['tr', 'table'], option: ['select', 'datalist'], thead: ['table'], tbody: ['table'], tfoot: ['table'], p: ['button', 'td', 'th', 'li', 'blockquote', 'div', 'section', 'article'] };
const escText = t => t.replace(/</g, '&lt;').replace(/>/g, '&gt;');
function tidyHtml(html) {
  const src = String(html || '').replace(/<!--[\s\S]*?-->/g, '').replace(/<!doctype[^>]*>/gi, '').replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '');
  const out = [], stack = [];
  const close = () => out.push('</' + stack.pop() + '>');
  const closeTo = name => { if (!stack.includes(name)) return; while (stack.length) { const t = stack[stack.length - 1]; close(); if (t === name) break; } };
  // Close an open `name` above which only non-scoping elements stand.
  const closeOpen = (names, scope) => {
    for (let i = stack.length - 1; i >= 0; i--) {
      if (names.includes(stack[i])) { while (stack.length > i) close(); return; }
      if (scope.includes(stack[i])) return;
    }
  };
  const re = /<(\/?)([a-zA-Z][a-zA-Z0-9:-]*)((?:\s+[^\s"'>\/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/?)>|([^<]+)|(<)/g;
  let m;
  while ((m = re.exec(src))) {
    if (m[5] !== undefined) { out.push(escText(m[5])); continue; }
    if (m[6] !== undefined) { out.push('&lt;'); continue; }
    const name = m[2].toLowerCase();
    if (m[1]) { if (!VOID.has(name)) closeTo(name); continue; }
    const attrs = [];
    for (const a of (m[3] || '').matchAll(/([^\s"'>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
      const an = a[1].toLowerCase();
      if (!/^[a-z_:][a-z0-9_:.-]*$/.test(an) || attrs.some(x => x[0] === an)) continue;
      attrs.push([an, (a[2] ?? a[3] ?? a[4] ?? '').replace(/"/g, '&quot;').replace(/</g, '&lt;')]);
    }
    const open = '<' + name + attrs.map(([k, v]) => ` ${k}="${v}"`).join('');
    if (CLOSES_P.has(name)) closeOpen(['p'], SCOPE.p);
    if (SIBLINGS[name]) closeOpen(SIBLINGS[name], SCOPE[name] || []);
    if (VOID.has(name) || m[4]) { out.push(open + '/>'); continue; }
    out.push(open + '>');
    stack.push(name);
  }
  while (stack.length) close();
  return out.join('');
}
// JSDOMParser says what it could not read on the console: kept quiet here.
function quietly(fn) {
  const log = console.log, err = console.error;
  console.log = () => {}; console.error = () => {};
  try { return fn(); } finally { console.log = log; console.error = err; }
}
function parseHtml(html, url) {
  const { JSDOMParser } = readability();
  const parser = new JSDOMParser();
  return quietly(() => parser.parse(tidyHtml(html), url || 'https://example.invalid/'));
}
/** The article of a page, without a browser (the CLI, the frog): Readability on JSDOMParser. */
function extractArticle(html, url) {
  const { Readability } = readability();
  const page = String(html || '').replace(/<(script|style|noscript|svg|iframe|template)\b[\s\S]*?<\/\1>/gi, '').replace(/<!--[\s\S]*?-->/g, '');
  try { return quietly(() => new Readability(parseHtml(page, url), { charThreshold: 300 }).parse()); } catch { return null; }
}

/** An article's HTML as Markdown, for agents and search (structure kept, looks dropped). */
function htmlToMarkdown(html) {
  let doc;
  try { doc = parseHtml('<html><body>' + String(html || '') + '</body></html>'); } catch { return plain(html); }
  const body = doc.getElementsByTagName('body')[0] || doc.documentElement;
  const out = [];
  const inline = node => {
    let s = '';
    for (const c of node.childNodes || []) {
      if (c.nodeType === 3) s += decodeEntities(c.textContent).replace(/\s+/g, ' ');
      else if (c.nodeType === 1) {
        const t = c.tagName.toLowerCase();
        const inner = inline(c);
        if (t === 'a') { const href = c.getAttribute('href'); s += href && /^https?:/i.test(href) && inner.trim() ? `[${inner.trim()}](${href})` : inner; }
        else if (t === 'strong' || t === 'b') s += inner.trim() ? `**${inner.trim()}**` : '';
        else if (t === 'em' || t === 'i') s += inner.trim() ? `*${inner.trim()}*` : '';
        else if (t === 'code') s += '`' + c.textContent + '`';
        else if (t === 'br') s += '\n';
        else if (t === 'img') { const alt = c.getAttribute('alt'); s += alt ? `[image: ${alt}]` : ''; }
        else if (t === 'sup') s += '^' + inner;
        else s += inner;
      }
    }
    return s;
  };
  const block = (node, prefix = '') => {
    for (const c of node.childNodes || []) {
      if (c.nodeType === 3) { const t = decodeEntities(c.textContent).trim(); if (t) out.push(prefix + t, ''); continue; }
      if (c.nodeType !== 1) continue;
      const t = c.tagName.toLowerCase();
      if (/^h[1-6]$/.test(t)) out.push(prefix + '#'.repeat(Number(t[1])) + ' ' + inline(c).trim(), '');
      else if (t === 'p' || t === 'figcaption' || t === 'caption' || t === 'dt' || t === 'dd') { const s = inline(c).trim(); if (s) out.push(prefix + s, ''); }
      else if (t === 'pre') out.push(prefix + '```', ...decodeEntities(c.textContent).replace(/\n$/, '').split('\n').map(l => prefix + l), prefix + '```', '');
      else if (t === 'blockquote') block(c, prefix + '> ');
      else if (t === 'ul' || t === 'ol') {
        let i = 0;
        for (const li of c.childNodes || []) {
          if (li.nodeType !== 1 || li.tagName.toLowerCase() !== 'li') continue;
          out.push(prefix + (t === 'ol' ? `${++i}. ` : '- ') + inline(li).trim());
        }
        out.push('');
      } else if (t === 'table') {
        for (const tr of c.getElementsByTagName('tr')) {
          const cells = tr.childNodes.filter(x => x.nodeType === 1 && /^t[dh]$/i.test(x.tagName)).map(x => inline(x).trim().replace(/\|/g, '\\|'));
          if (cells.length) out.push(prefix + '| ' + cells.join(' | ') + ' |');
        }
        out.push('');
      } else if (t === 'img') { const alt = c.getAttribute('alt'); if (alt) out.push(prefix + `[image: ${alt}]`, ''); }
      else if (t === 'hr') out.push(prefix + '---', '');
      else if (t === 'script' || t === 'style') continue;
      else block(c, prefix);
    }
  };
  block(body);
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}
function plain(html) { return decodeEntities(String(html || '').replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim(); }

// ---- which project it is for ------------------------------------------------

const STOP = new Set(('the and for are but not you all any can had her was one our out day get has him his how man new now old see two way who '
  + 'boy did its let put say she too use that with have this will your from they know want been good much some time very when come here just '
  + 'like long make many more only over such take than them well were what into also been each which their there would could about other these '
  + 'those then they them while where after before because between through during without within under above again further once both same '
  + 'should being does doing using used uses based make makes made data work works project projects chattering conversation conversations '
  + 'user users agent agents model models file files note notes code page pages paper article read reading http https www com org html '
  + 'abstract introduction results result method methods study studies approach new paper papers show shows shown via may might can one two three').split(' '));
function terms(text) {
  const out = new Map();
  for (const raw of String(text || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').split(/[^a-z0-9]+/)) {
    if (raw.length < 3 || raw.length > 30 || STOP.has(raw) || /^\d+$/.test(raw)) continue;
    const w = raw.length > 4 && raw.endsWith('s') && !raw.endsWith('ss') ? raw.slice(0, -1) : raw;
    out.set(w, (out.get(w) || 0) + 1);
  }
  return out;
}
/**
 * Which projects an item is probably for, best first: [{ project, score }].
 * doc: its words (title, abstract, a start of its text). projects: [{ name,
 * text (what the project is: its overview and intent), recent (0..1: how
 * lately the person worked there) }]. A project's own name in the item
 * counts most; then words the item shares with what the project is about,
 * weighted by how rare they are across projects (tf-idf); then recency, a
 * little, to break near ties. `sure`: the item names the project and no
 * other comes close — it is filed there; otherwise these are suggestions
 * (shared words alone filed a paper on human-AI interaction under a
 * project of which one word was known, 2026-11-09).
 */
function guessProjects(doc, projects) {
  const d = terms(doc);
  if (!d.size || !projects || !projects.length) return { suggestions: [], sure: false };
  const docs = projects.map(p => ({ p, t: terms((p.name || '') + ' ' + (p.title || '') + ' ' + (p.text || '')) }));
  const df = new Map();
  for (const { t } of docs) for (const w of t.keys()) df.set(w, (df.get(w) || 0) + 1);
  const N = docs.length;
  const squashed = String(doc).toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '');
  const scored = docs.map(({ p, t }) => {
    let s = 0, shared = 0;
    for (const [w, n] of d) {
      const m = t.get(w);
      if (!m) continue;
      shared++;
      const idf = Math.log(1 + N / (df.get(w) || 1));
      s += Math.min(n, 4) * (1 + Math.log(m)) * idf * idf;
    }
    // By how much is said of the project, with a floor: a project nearly
    // nothing is known of must not win on one shared word.
    s /= Math.sqrt(Math.max(300, [...t.values()].reduce((a, b) => a + b, 0)));
    // The project's own name in the item ("predator prey" for predatorprey).
    const name = String(p.name || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
    const named = name.length >= 6 && squashed.includes(name);
    const nameWords = [...terms(String(p.name || '').replace(/[-_.]+/g, ' ')).keys()].filter(w => w.length >= 4);
    if (named) s += 4;
    else if (nameWords.some(w => d.has(w))) s += 1.5 * nameWords.filter(w => d.has(w)).length / nameWords.length;
    s += 0.15 * Math.max(0, Math.min(1, Number(p.recent) || 0));
    return { project: p.name, score: s, named, shared };
  }).filter(x => x.score > 0.2).sort((a, b) => b.score - a.score);
  const [a, b] = scored;
  // Sure by words alone only when the item names the project; anything
  // subtler is a suggestion (the server asks a model, or the person).
  const sure = !!a && a.named && (!b || a.score >= 1.6 * b.score);
  return { suggestions: scored.slice(0, 5).map(x => ({ project: x.project, score: Math.round(x.score * 1000) / 1000 })), sure };
}

// ---- fetching a page for someone, safely -----------------------------------

/**
 * Only addresses on the public internet. This server is inside a home
 * network and a tailnet: a link someone saves must never make it fetch its
 * own services (127.0.0.1:…, the router, another computer on the tailnet).
 */
function isPublicAddress(ip) {
  const net = require('net');
  const v = net.isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split('.').map(Number);
    if (a === 10 || a === 127 || a === 0 || a >= 224) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    if (a === 100 && b >= 64 && b <= 127) return false; // carrier-grade NAT: the tailnet
    if (a === 192 && b === 0) return false;
    if (a === 198 && (b === 18 || b === 19)) return false;
    return true;
  }
  if (v === 6) {
    const s = ip.toLowerCase();
    if (s === '::' || s === '::1') return false;
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(s);
    if (mapped) return isPublicAddress(mapped[1]);
    if (/^(fc|fd|fe8|fe9|fea|feb|ff)/.test(s)) return false;
    if (s.startsWith('64:ff9b:') || s.startsWith('2001:db8')) return false;
    return true;
  }
  return false;
}
/**
 * GET a public address: redirects followed (each one checked again), at
 * most `maxBytes`, `timeoutMs` in all. Connects to the address it checked
 * (no second lookup a hostile DNS could answer differently).
 * → { url (where it ended), status, type, bytes }.
 */
async function safeFetch(url, { maxBytes = 50 * 1024 * 1024, timeoutMs = 30000, accept = '*/*', redirects = 6 } = {}) {
  const dns = require('dns');
  const net = require('net');
  const started = Date.now();
  let current = String(url);
  for (let hop = 0; hop <= redirects; hop++) {
    let u;
    try { u = new URL(current); } catch { throw fail('not a web address'); }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') throw fail('only http and https addresses are fetched');
    if (u.username || u.password) throw fail('addresses with a password in them are not fetched');
    const host = u.hostname.replace(/^\[|\]$/g, '');
    let address;
    if (net.isIP(host)) address = host;
    else {
      const all = await new Promise((resolve, reject) => dns.lookup(host, { all: true }, (e, a) => e ? reject(fail('this site could not be found: ' + host, 502)) : resolve(a)));
      const ok = all.find(a => isPublicAddress(a.address));
      if (!ok || all.some(a => !isPublicAddress(a.address))) throw fail('this address is not on the public internet', 403);
      address = ok.address;
    }
    if (!isPublicAddress(address)) throw fail('this address is not on the public internet', 403);
    const left = timeoutMs - (Date.now() - started);
    if (left <= 0) throw fail('the site took too long', 504);
    const res = await new Promise((resolve, reject) => {
      const lib = u.protocol === 'https:' ? require('https') : require('http');
      const req = lib.request({
        protocol: u.protocol, hostname: host, port: u.port || undefined, path: u.pathname + u.search, method: 'GET', servername: net.isIP(host) ? undefined : host,
        lookup: (_h, opts, cb) => { const family = net.isIP(address); if (opts && opts.all) cb(null, [{ address, family }]); else cb(null, address, family); },
        headers: { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) Chattering/1 (reading list)', Accept: accept, 'Accept-Language': 'en;q=0.9, *;q=0.5' },
        timeout: left,
      }, resolve);
      req.on('timeout', () => req.destroy(fail('the site took too long', 504)));
      req.on('error', e => reject(e.status ? e : fail('the site did not answer: ' + e.message, 502)));
      req.end();
    });
    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
      res.resume();
      current = new URL(res.headers.location, current).toString();
      continue;
    }
    const chunks = [];
    let size = 0;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { res.destroy(); reject(fail('the site took too long', 504)); }, Math.max(1000, timeoutMs - (Date.now() - started)));
      res.on('data', c => { size += c.length; if (size > maxBytes) { clearTimeout(timer); res.destroy(); reject(fail('too large to keep', 413)); } else chunks.push(c); });
      res.on('end', () => { clearTimeout(timer); resolve(); });
      res.on('error', e => { clearTimeout(timer); reject(fail('the site stopped answering: ' + e.message, 502)); });
    });
    return { url: current, status: res.statusCode, type: String(res.headers['content-type'] || '').toLowerCase(), bytes: Buffer.concat(chunks) };
  }
  throw fail('too many redirects', 502);
}
const isPdf = bytes => !!bytes && bytes.length > 5 && bytes.subarray(0, 5).toString('latin1') === '%PDF-';
/** A web page's text in its declared encoding (UTF-8 unless it says otherwise). */
function pageText(bytes, type) {
  const head = bytes.subarray(0, 4096).toString('latin1');
  const charset = (/charset=["']?([\w-]+)/i.exec(type || '') || /<meta[^>]+charset=["']?([\w-]+)/i.exec(head) || [])[1] || 'utf-8';
  try { return new TextDecoder(charset.toLowerCase()).decode(bytes); } catch { return bytes.toString('utf8'); }
}

module.exports = {
  STATES, PART_RE, ID_RE, MAX_PART, MAX_MARKS, PERSON_FIELDS, META_FIELDS,
  fail, clean, cleanText, day, itemDir, fieldValue, applyFields, normalizeMark, normalizePdfMarks, normalizePdfMark, normalizeStroke, inkPlaces, MAX_STROKES, COLORS, markCount, normalizeProjects,
  slugify, doiFrom, arxivFrom, pageMeta, fromCapture, keepImages, extractArticle, htmlToMarkdown, notesMarkdown,
  guessProjects, terms, isPublicAddress, safeFetch, isPdf, pdfInfo, pageText, partPath, checkId, checkPart, plain, tidyHtml,
};
