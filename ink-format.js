'use strict';
// ink-format.js — the file a handwritten note is (design/98).
//
// A note is one SVG file, `<name>.ink.svg`: any browser, file manager,
// GitHub page or image tool shows it as what it is, and the strokes stay
// exact for Chattering to edit again. One file format, read and written by
// the page (ink-editor.js) and by the server (ink-notes.js) with this same
// code, so what one writes the other reads.
//
//   <svg … viewBox="0 0 1000 H" data-ink-format="1" data-paper="lines">
//     <title>…</title>
//     <g data-ink-page="1" transform="translate(0 0)">
//       <rect …/>                                  paper (written, never read)
//       <g data-ink-layer="pen" …>
//         <path d="M120.5 300.2l.4.1…" stroke-width="2.4" data-p="4567…" data-t="1760101900000 830"/>
//       </g>
//       <g data-ink-layer="text" …>                typed text placed on the page
//         <text data-ink-typed="t…" x y font-size data-w data-lh data-t>
//           <tspan x y>a line as it shows</tspan><tspan x y data-soft="1">…</tspan>
//         </text>
//       </g>
//       <g data-ink-layer="extra">…</g>          anything else, kept verbatim
//       <desc data-ink-text="1">…</desc>          the page as text, once read
//     </g>
//   </svg>
//
// Units: a page is 1000 wide and 1414 tall (A4's ratio), whatever the
// screen; coordinates are page-local, at a tenth of a unit (about 0.02 mm on
// A4). A stroke's centre line is its path: absolute first point, then
// relative steps, which keeps the file small. Its pressure is one digit per
// point (0–9) in data-p; data-t is when it began (ms since 1970) and how long
// it took. A path without data-p is still a stroke (uniform pressure).
//
// Typed text (design/103) is a block: its left edge (x), its first line's
// baseline (y), the width it wraps in (data-w), its line height (data-lh),
// one tspan per line as it shows, a line that only wraps the one before
// marked data-soft. The text is the lines joined, a newline before each
// line that is not soft, so any SVG viewer shows it and Chattering gets the
// exact text back. Like a stroke, a block is never changed in place: an
// edit is the old block out and the new one in, so two devices still merge
// as sets.
//
// What Chattering did not write is never lost: a page's other elements go to
// its extra layer and come back out unchanged, and so do unknown elements at
// the top level. That is where later layers live (an AI's sketch, a pasted
// picture, typed text placed on the page) without a format change.
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.InkFormat = api;
})(typeof self !== 'undefined' ? self : this, function () {
  const FORMAT = 1;
  const PAGE_W = 1000;
  const PAGE_H = 1414;
  const PAGE_GAP = 24;
  const PAPERS = ['blank', 'lines', 'grid', 'dots'];
  const DEFAULT_PAPER = 'lines';
  const LAYOUTS = ['canvas', 'pages'];
  const DEFAULT_LAYOUT = 'pages';
  const CANVAS_PAD = 80;
  const INK_PATH = /\.ink\.svg$/i;
  // Typed text: one font for the page and the file, sized for an A4 page
  // (22 units ≈ 4.6 mm, a 13 pt type), one line per ruling.
  const TEXT_FONT = "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif";
  const TEXT_SIZE = 22;
  const TEXT_ASCENT = 0.68; // of a line's height, above its baseline
  // The ruling a paper draws (the page and the file draw it the same way):
  // typed lines sit on it. lines: every 44 from 98; the others every 40.
  const RULE = { lines: { first: 98, step: 44 }, grid: { first: 40, step: 40 }, dots: { first: 40, step: 40 }, blank: { first: 40, step: 40 } };
  const ruleOf = paper => RULE[paper] || RULE.lines;

  // ---- a small XML reader: enough for SVG, and for any SVG a person or a
  // tool put in a note (comments, CDATA, processing instructions, entities).
  function parseXml(text) {
    const rootNode = { tag: '#root', attrs: {}, children: [] };
    const stack = [rootNode];
    const s = String(text || '');
    let i = 0;
    const top = () => stack[stack.length - 1];
    while (i < s.length) {
      const lt = s.indexOf('<', i);
      if (lt < 0) { pushText(top(), s.slice(i)); break; }
      if (lt > i) pushText(top(), s.slice(i, lt));
      if (s.startsWith('<!--', lt)) {
        const end = s.indexOf('-->', lt + 4);
        const stop = end < 0 ? s.length : end + 3;
        top().children.push({ raw: s.slice(lt, stop) });
        i = stop; continue;
      }
      if (s.startsWith('<![CDATA[', lt)) {
        const end = s.indexOf(']]>', lt + 9);
        const stop = end < 0 ? s.length : end + 3;
        top().children.push({ raw: s.slice(lt, stop) });
        i = stop; continue;
      }
      if (s[lt + 1] === '?' || s[lt + 1] === '!') {
        const end = s.indexOf('>', lt);
        i = end < 0 ? s.length : end + 1; // declarations are rewritten on save
        continue;
      }
      if (s[lt + 1] === '/') {
        const end = s.indexOf('>', lt);
        const name = s.slice(lt + 2, end < 0 ? s.length : end).trim();
        // Close up to the matching open tag; a stray close tag is ignored.
        for (let k = stack.length - 1; k > 0; k--) if (stack[k].tag === name) { stack.length = k; break; }
        i = end < 0 ? s.length : end + 1; continue;
      }
      // An open tag: name, then attributes (quoted values may hold '>').
      let j = lt + 1;
      while (j < s.length && !/[\s/>]/.test(s[j])) j++;
      const node = { tag: s.slice(lt + 1, j), attrs: {}, children: [] };
      let selfClose = false;
      while (j < s.length) {
        while (j < s.length && /\s/.test(s[j])) j++;
        if (s[j] === '>') { j++; break; }
        if (s[j] === '/' && s[j + 1] === '>') { selfClose = true; j += 2; break; }
        let k = j;
        while (k < s.length && !/[\s=/>]/.test(s[k])) k++;
        const name = s.slice(j, k);
        j = k;
        while (j < s.length && /\s/.test(s[j])) j++;
        let value = '';
        if (s[j] === '=') {
          j++;
          while (j < s.length && /\s/.test(s[j])) j++;
          const q = s[j];
          if (q === '"' || q === "'") {
            const end = s.indexOf(q, j + 1);
            value = s.slice(j + 1, end < 0 ? s.length : end);
            j = end < 0 ? s.length : end + 1;
          } else {
            let e = j;
            while (e < s.length && !/[\s>]/.test(s[e])) e++;
            value = s.slice(j, e); j = e;
          }
        }
        if (name) node.attrs[name] = unescapeXml(value);
        else j++;
      }
      top().children.push(node);
      if (!selfClose) stack.push(node);
      i = j;
    }
    return rootNode;
  }
  function pushText(node, raw) { if (raw) node.children.push({ text: unescapeXml(raw) }); }
  function unescapeXml(v) {
    return String(v).replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (m, c) => {
      const l = c.toLowerCase();
      if (l === 'amp') return '&'; if (l === 'lt') return '<'; if (l === 'gt') return '>';
      if (l === 'quot') return '"'; if (l === 'apos') return "'";
      const n = l[1] === 'x' ? parseInt(l.slice(2), 16) : parseInt(l.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : m;
    });
  }
  function escapeXml(v) { return String(v).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]); }
  function writeXml(node) {
    if (node.raw != null) return node.raw;
    if (node.text != null) return escapeXml(node.text);
    const attrs = Object.entries(node.attrs).map(([k, v]) => ` ${k}="${escapeXml(v)}"`).join('');
    if (!node.children.length) return `<${node.tag}${attrs}/>`;
    return `<${node.tag}${attrs}>${node.children.map(writeXml).join('')}</${node.tag}>`;
  }
  const elements = node => node.children.filter(c => c.tag);
  const textOf = node => node.children.map(c => c.text != null ? c.text : c.tag ? textOf(c) : '').join('');

  // ---- strokes ----
  // { pts: [x, y, p, x, y, p, …] page units and pressure 0–1, w: width,
  //   t0: start ms, dur: ms, color: '' for the ink colour, else a CSS colour,
  //   pen: '' for the ballpoint, else a name from PENS (or one a later
  //   version made, kept as it is and drawn as a ballpoint) }
  const round1 = n => Math.round(n * 10);
  const tenth = n => { const s = (n / 10).toString(); return s.replace(/^(-?)0\./, '$1.'); };
  // Numbers joined the way SVG lets them: a minus sign separates, and so
  // does a leading dot after a number that already has one (".5.3" is .5, .3).
  function joinNums(nums) {
    let out = '', prev = '';
    for (const s of nums) {
      if (!out) out = s;
      else if (s[0] === '-' || (s[0] === '.' && prev.includes('.'))) out += s;
      else out += ' ' + s;
      prev = s;
    }
    return out;
  }
  function pathData(pts) {
    if (pts.length < 3) return '';
    let px = round1(pts[0]), py = round1(pts[1]);
    let d = 'M' + tenth(px) + ' ' + tenth(py);
    const steps = [];
    for (let i = 3; i < pts.length; i += 3) {
      const x = round1(pts[i]), y = round1(pts[i + 1]);
      steps.push(tenth(x - px), tenth(y - py));
      px = x; py = y;
    }
    if (steps.length) d += 'l' + joinNums(steps);
    return d;
  }
  const NUM = /[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi;
  // Reads M/m, L/l, H/h, V/v and Z: what a pen line is. A path with curves
  // is not one of ours; it stays in the extra layer as it is.
  function pathPoints(d) {
    const out = [];
    const re = /([MmLlHhVvZz])([^MmLlHhVvZzCcSsQqTtAa]*)/g;
    let x = 0, y = 0, m, seen = 0;
    const src = String(d || '');
    if (/[CcSsQqTtAa]/.test(src)) return null;
    while ((m = re.exec(src))) {
      const cmd = m[1], nums = (m[2].match(NUM) || []).map(Number);
      seen += m[0].length;
      if (cmd === 'Z' || cmd === 'z') continue;
      if (cmd === 'H' || cmd === 'h') { for (const n of nums) { x = cmd === 'H' ? n : x + n; out.push(x, y); } continue; }
      if (cmd === 'V' || cmd === 'v') { for (const n of nums) { y = cmd === 'V' ? n : y + n; out.push(x, y); } continue; }
      const rel = cmd === 'm' || cmd === 'l';
      for (let k = 0; k + 1 < nums.length; k += 2) {
        x = rel ? x + nums[k] : nums[k];
        y = rel ? y + nums[k + 1] : nums[k + 1];
        out.push(x, y);
      }
    }
    if (seen < src.replace(/\s+$/, '').length * 0.5) return null;
    return out;
  }

  function strokeFromPath(node) {
    const xy = pathPoints(node.attrs.d);
    if (!xy || xy.length < 2) return null;
    const press = String(node.attrs['data-p'] || '');
    const pts = [];
    for (let i = 0, k = 0; i + 1 < xy.length; i += 2, k++) {
      const digit = press.charCodeAt(k) - 48;
      pts.push(xy[i], xy[i + 1], digit >= 0 && digit <= 9 ? digit / 9 : 0.5);
    }
    const [t0, dur] = String(node.attrs['data-t'] || '').split(/\s+/).map(Number);
    const pen = /^[a-z][a-z0-9-]{0,23}$/.test(node.attrs['data-pen'] || '') && node.attrs['data-pen'] !== 'ballpoint' ? node.attrs['data-pen'] : '';
    let color = node.attrs.stroke && node.attrs.stroke !== 'currentColor' ? node.attrs.stroke : '';
    if (PENS[pen] && PENS[pen].outside && color === PENS[pen].outside.stroke) color = ''; // the default, written for other viewers
    const w = Number(node.attrs['stroke-width']);
    const out = { pts, w: Number.isFinite(w) && w > 0 ? w : 2.4, t0: Number.isFinite(t0) ? t0 : 0, dur: Number.isFinite(dur) ? dur : 0, color };
    if (pen) out.pen = pen;
    for (const [key, valid] of [['samples', validSamples], ['brush', validBrush]]) {
      const raw = node.attrs['data-' + key];
      if (!raw) continue;
      try { const v = JSON.parse(raw); if (!valid(v)) return null; out[key] = v; }
      catch { return null; }
    }
    return out;
  }
  function pathNode(stroke) {
    const attrs = { d: pathData(stroke.pts), 'stroke-width': String(Math.round((stroke.w || 2.4) * 10) / 10) };
    const pen = stroke.pen && stroke.pen !== 'ballpoint' ? stroke.pen : '';
    if (pen) attrs['data-pen'] = pen;
    // Seen outside Chattering (an image viewer, GitHub): a plain line, as
    // near the pen as a line gets (a highlighter is a pale wide band).
    const outside = PENS[pen] && PENS[pen].outside;
    if (stroke.color) attrs.stroke = stroke.color;
    else if (outside && outside.stroke) attrs.stroke = outside.stroke;
    if (stroke.brush) attrs['data-brush'] = JSON.stringify(stroke.brush);
    if (stroke.samples) attrs['data-samples'] = JSON.stringify(stroke.samples);
    const opacity = (outside?.opacity ?? 1) * (stroke.brush?.opacity ?? 1);
    if (opacity !== 1) attrs['stroke-opacity'] = String(+opacity.toFixed(3));
    let press = '';
    for (let i = 2; i < stroke.pts.length; i += 3) press += String(Math.max(0, Math.min(9, Math.round(stroke.pts[i] * 9))));
    if (!/^5*$/.test(press)) attrs['data-p'] = press;
    if (stroke.t0) attrs['data-t'] = Math.round(stroke.t0) + ' ' + Math.max(0, Math.round(stroke.dur || 0));
    return { tag: 'path', attrs, children: [] };
  }

  // ---- the note ----
  function empty(opts = {}) {
    return { format: FORMAT, layout: opts.layout === 'canvas' ? 'canvas' : DEFAULT_LAYOUT, title: opts.title || '', paper: PAPERS.includes(opts.paper) ? opts.paper : DEFAULT_PAPER,
      created: opts.created || new Date().toISOString(), pages: [blankPage()], rest: [] };
  }
  function validSemantics(v) {
    if (!v || typeof v !== 'object' || Array.isArray(v) || v.v !== 1) return false;
    try { return JSON.stringify(v).length <= 512 * 1024; } catch { return false; }
  }
  function blankPage() { return { strokes: [], texts: [], extra: [], text: '', semantics: null }; }
  function isBlankPage(page) { return !page.strokes.length && !(page.texts && page.texts.length) && !page.extra.length && !page.text && !page.semantics; }
  function isBlankNote(note) { return note.pages.every(isBlankPage) && !note.rest.some(n => n.tag); }

  function parse(text) {
    const tree = parseXml(text);
    const svg = elements(tree).find(n => n.tag === 'svg');
    if (!svg) throw new Error('not an SVG file');
    const note = empty({ paper: svg.attrs['data-paper'], layout: svg.attrs['data-layout'], created: svg.attrs['data-created'] || '' });
    note.pages = [];
    note.format = Number(svg.attrs['data-ink-format']) || 0;
    for (const child of svg.children) {
      if (!child.tag) { if (child.raw != null) note.rest.push(child); continue; }
      if (child.tag === 'title') { note.title = textOf(child).trim(); continue; }
      if (child.tag === 'desc' && !child.attrs['data-ink-text']) continue; // ours, rewritten
      if (child.tag === 'defs' && child.attrs['data-ink-paper'] != null) continue;
      if (child.tag === 'g' && child.attrs['data-ink-page'] != null) { note.pages.push(readPage(child)); continue; }
      note.rest.push(child);
    }
    if (!note.pages.length) note.pages.push(blankPage());
    return note;
  }
  function readPage(g) {
    const page = blankPage();
    for (const child of g.children) {
      if (!child.tag) { if (child.raw != null) page.extra.push(child); continue; }
      if (child.attrs['data-ink-paper'] != null) continue;
      if (child.tag === 'desc' && child.attrs['data-ink-text'] != null) { page.text = textOf(child); continue; }
      if (child.tag === 'metadata' && child.attrs['data-ink-semantics'] != null) {
        try {
          const parsed = JSON.parse(textOf(child));
          if (validSemantics(parsed)) { page.semantics = parsed; continue; }
        } catch {}
      }
      if (child.tag === 'g' && child.attrs['data-ink-layer'] === 'pen') {
        for (const p of child.children) {
          if ((p.tag === 'image' || p.tag === 'g') && p.attrs['data-ink-render'] === '1') continue;
          const stroke = p.tag === 'path' ? strokeFromPath(p) : null;
          if (stroke) page.strokes.push(stroke);
          else if (p.tag || p.raw != null) page.extra.push(p);
        }
        continue;
      }
      if (child.tag === 'g' && child.attrs['data-ink-layer'] === 'text') {
        for (const t of child.children) {
          const block = t.tag === 'text' && t.attrs['data-ink-typed'] ? textFromNode(t) : null;
          if (block) page.texts.push(block);
          else if (t.tag || t.raw != null) page.extra.push(t);
        }
        continue;
      }
      if (child.tag === 'g' && child.attrs['data-ink-layer'] === 'extra') { page.extra.push(...child.children.filter(c => c.tag || c.raw != null)); continue; }
      page.extra.push(child);
    }
    return page;
  }

  // The paper as it shows outside Chattering (inside, the page draws its own).
  function paperDefs(paper) {
    if (paper === 'lines') return '<pattern id="ink-paper" width="1000" height="44" patternUnits="userSpaceOnUse" y="10"><path d="M0 43.5H1000" stroke="#d6dbe3" stroke-width="1"/></pattern>';
    if (paper === 'grid') return '<pattern id="ink-paper" width="40" height="40" patternUnits="userSpaceOnUse"><path d="M40 0V40M0 40H40" stroke="#e1e5eb" stroke-width="1" fill="none"/></pattern>';
    if (paper === 'dots') return '<pattern id="ink-paper" width="40" height="40" patternUnits="userSpaceOnUse"><circle cx="20" cy="20" r="1.6" fill="#c3c9d2"/></pattern>';
    return '';
  }
  function contentBounds(page) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const s of (page && page.strokes) || []) {
      if (!s.pts || s.pts.length < 3) continue;
      const b = bounds(s), pad = Math.max(4, strokePad(s));
      x0 = Math.min(x0, b.x0 - pad); y0 = Math.min(y0, b.y0 - pad);
      x1 = Math.max(x1, b.x1 + pad); y1 = Math.max(y1, b.y1 + pad);
    }
    for (const t of (page && page.texts) || []) {
      const b = textBounds(t);
      x0 = Math.min(x0, b.x0); y0 = Math.min(y0, b.y0);
      x1 = Math.max(x1, b.x1); y1 = Math.max(y1, b.y1);
    }
    return x0 < Infinity ? { x0, y0, x1, y1 } : null;
  }
  // Rendered copies are optional, never part of a normal save. Their
  // original path stays alongside, so a reader can remove the cache and
  // recover the exact pressure, instrument and sensor samples.
  function writeStroke(stroke, opts) {
    const node = pathNode(stroke);
    const vector = opts?.vectors?.get(stroke);
    if (vector) {
      node.attrs.display = 'none';
      return `<g data-ink-render="1" stroke="none">${vector}</g>\n` + writeXml(node);
    }
    const image = opts?.textures?.get(stroke);
    if (!image) return writeXml(node);
    node.attrs.display = 'none';
    return writeXml({tag:'image', attrs:{'data-ink-render':'1', ...image},children:[]}) + '\n' + writeXml(node);
  }
  function serialize(note, opts) {
    const paper = PAPERS.includes(note.paper) ? note.paper : DEFAULT_PAPER;
    const defs = paperDefs(paper);
    const out = [];
    out.push('<?xml version="1.0" encoding="UTF-8"?>');
    if (note.layout === 'canvas') {
      const page = note.pages[0] || blankPage();
      const b = (opts && opts.bounds) || contentBounds(page);
      // Frame the stored tenths. Repeated relative SVG steps can otherwise
      // turn 30 into 29.99999999999 and shift the frame on the next save.
      const vx = b ? Math.floor(round1(b.x0) / 10) - CANVAS_PAD : 0;
      const vy = b ? Math.floor(round1(b.y0) / 10) - CANVAS_PAD : 0;
      const vw = b ? Math.max(400, Math.ceil((round1(b.x1) - round1(b.x0)) / 10) + CANVAS_PAD * 2) : 1000;
      const vh = b ? Math.max(400, Math.ceil((round1(b.y1) - round1(b.y0)) / 10) + CANVAS_PAD * 2) : 750;
      out.push(`<svg xmlns="http://www.w3.org/2000/svg" version="1.1" viewBox="${vx} ${vy} ${vw} ${vh}" width="${vw}" height="${vh}" color="#1d1f21" data-ink-format="${FORMAT}" data-layout="canvas" data-paper="${paper}"${note.created ? ` data-created="${escapeXml(note.created)}"` : ''}>`);
      out.push(`<title>${escapeXml(note.title || 'Handwritten note')}</title>`);
      out.push('<desc>An infinite-canvas handwritten note from Chattering. Coordinates are unbounded world units; viewBox frames the content.</desc>');
      if (defs) out.push(`<defs data-ink-paper="1">${defs}</defs>`);
      out.push('<g data-ink-page="1">');
      out.push(`<rect data-ink-paper="1" x="${vx}" y="${vy}" width="${vw}" height="${vh}" fill="#ffffff"/>`);
      if (defs) out.push(`<rect data-ink-paper="1" x="${vx}" y="${vy}" width="${vw}" height="${vh}" fill="url(#ink-paper)"/>`);
      if (page.strokes.length) {
        out.push('<g data-ink-layer="pen" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round">');
        for (const stroke of page.strokes) if (stroke.pts.length >= 3) out.push(writeStroke(stroke, opts));
        out.push('</g>');
      }
      if (page.texts && page.texts.length) {
        out.push(`<g data-ink-layer="text" fill="currentColor" font-family="${escapeXml(TEXT_FONT)}" xml:space="preserve" style="white-space:pre">`);
        for (const block of page.texts) out.push(writeXml(textNode(block)));
        out.push('</g>');
      }
      if (page.extra.length) out.push(`<g data-ink-layer="extra">${page.extra.map(writeXml).join('')}</g>`);
      if (page.text) out.push(`<desc data-ink-text="1">${escapeXml(page.text)}</desc>`);
      if (page.semantics && validSemantics(page.semantics)) out.push(`<metadata data-ink-semantics="1">${escapeXml(JSON.stringify(page.semantics))}</metadata>`);
      out.push('</g>');
      for (const node of note.rest) out.push(writeXml(node));
      out.push('</svg>');
      return out.join('\n') + '\n';
    }
    const pages = note.pages.slice();
    while (pages.length > 1 && isBlankPage(pages[pages.length - 1])) pages.pop();
    const height = pages.length * PAGE_H + (pages.length - 1) * PAGE_GAP;
    out.push(`<svg xmlns="http://www.w3.org/2000/svg" version="1.1" viewBox="0 0 ${PAGE_W} ${height}" width="${PAGE_W}" height="${height}" color="#1d1f21" data-ink-format="${FORMAT}" data-paper="${paper}"${note.created ? ` data-created="${escapeXml(note.created)}"` : ''}>`);
    out.push(`<title>${escapeXml(note.title || 'Handwritten note')}</title>`);
    out.push('<desc>A handwritten note from Chattering. Each page is a group (data-ink-page); each pen stroke is a path: its centre line, data-p one pressure digit (0-9) per point, data-t its start (ms since 1970) and length (ms); typed text is a text element (data-ink-typed), one tspan per line, data-soft on a line that only wraps the one before. Page size 1000 x 1414.</desc>');
    if (defs) out.push(`<defs data-ink-paper="1">${defs}</defs>`);
    pages.forEach((page, i) => {
      out.push(`<g data-ink-page="${i + 1}" transform="translate(0 ${i * (PAGE_H + PAGE_GAP)})">`);
      out.push(`<rect data-ink-paper="1" width="${PAGE_W}" height="${PAGE_H}" fill="#ffffff" stroke="#d0d4da" stroke-width="1"/>`);
      if (defs) out.push(`<rect data-ink-paper="1" width="${PAGE_W}" height="${PAGE_H}" fill="url(#ink-paper)"/>`);
      if (page.strokes.length) {
        out.push('<g data-ink-layer="pen" fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round">');
        for (const stroke of page.strokes) if (stroke.pts.length >= 3) out.push(writeStroke(stroke, opts));
        out.push('</g>');
      }
      if (page.texts && page.texts.length) {
        out.push(`<g data-ink-layer="text" fill="currentColor" font-family="${escapeXml(TEXT_FONT)}" xml:space="preserve" style="white-space:pre">`);
        for (const block of page.texts) out.push(writeXml(textNode(block)));
        out.push('</g>');
      }
      if (page.extra.length) out.push(`<g data-ink-layer="extra">${page.extra.map(writeXml).join('')}</g>`);
      if (page.text) out.push(`<desc data-ink-text="1">${escapeXml(page.text)}</desc>`);
      if (page.semantics && validSemantics(page.semantics)) out.push(`<metadata data-ink-semantics="1">${escapeXml(JSON.stringify(page.semantics))}</metadata>`);
      out.push('</g>');
    });
    for (const node of note.rest) out.push(writeXml(node));
    out.push('</svg>');
    return out.join('\n') + '\n';
  }

  // ---- two copies of one note, merged (another device saved meanwhile) ----
  // A stroke is known by where and when it was drawn, so the same stroke
  // read back from the file (rounded to a tenth) is recognised. Strokes are
  // only ever added or erased, never moved, which makes this a set merge:
  // keep what this side has, add what the other side added since the common
  // version, drop what the other side erased since it. Nothing is doubled.
  function strokeKey(stroke, page) {
    const p = stroke.pts;
    return page + '|' + Math.round(stroke.t0 || 0) + '|' + round1(p[0] || 0) + ',' + round1(p[1] || 0) + '|' + (p.length / 3) + '|' + round1(p[p.length - 3] || 0) + ',' + round1(p[p.length - 2] || 0);
  }
  function keysOf(note) {
    const keys = new Set();
    note.pages.forEach((page, i) => { for (const s of page.strokes) keys.add(strokeKey(s, i)); });
    return keys;
  }
  function merge(base, mine, theirs) {
    const baseKeys = base ? keysOf(base) : new Set();
    const theirKeys = keysOf(theirs);
    const out = { ...mine, pages: [], rest: mine.rest };
    const n = Math.max(mine.pages.length, theirs.pages.length);
    for (let i = 0; i < n; i++) {
      const m = mine.pages[i] || blankPage();
      const t = theirs.pages[i] || blankPage();
      const b = base && base.pages[i];
      const text = b && (m.text || '') === (b.text || '') ? (t.text || '') : (m.text || t.text || '');
      const mSem = m.semantics && validSemantics(m.semantics) ? m.semantics : null;
      const tSem = t.semantics && validSemantics(t.semantics) ? t.semantics : null;
      const bSem = b && b.semantics && validSemantics(b.semantics) ? b.semantics : null;
      const sameSem = (a, c) => JSON.stringify(a || null) === JSON.stringify(c || null);
      let semantics = mSem || tSem;
      if (b && sameSem(mSem, bSem)) semantics = tSem;
      else if (mSem && tSem && !sameSem(mSem, tSem)) {
        semantics = (Number(tSem.updatedAt) || 0) > (Number(mSem.updatedAt) || 0) ? tSem : mSem;
      }
      const page = { strokes: [], texts: mergeTexts(i, b, m, t), extra: m.extra.length ? m.extra : t.extra, text, semantics };
      const have = new Set();
      for (const s of m.strokes) {
        const k = strokeKey(s, i);
        if (baseKeys.has(k) && !theirKeys.has(k)) continue; // erased over there
        if (!have.has(k)) { have.add(k); page.strokes.push(s); }
      }
      for (const s of t.strokes) {
        const k = strokeKey(s, i);
        if (have.has(k) || baseKeys.has(k)) continue; // ours, or erased here
        have.add(k); page.strokes.push(s);
      }
      page.strokes.sort((a, b) => (a.t0 || 0) - (b.t0 || 0));
      out.pages.push(page);
    }
    if (base && mine.paper === base.paper) out.paper = theirs.paper;
    if (base && mine.title === base.title) out.title = theirs.title;
    if (base && (mine.layout || DEFAULT_LAYOUT) === (base.layout || DEFAULT_LAYOUT)) out.layout = theirs.layout || DEFAULT_LAYOUT;
    else if (mine.layout === 'canvas' || theirs.layout === 'canvas') out.layout = 'canvas';
    return out;
  }

  // Typed blocks merge the same way: a block is known by its id, place and
  // text, so an edit (old out, new in) on one side is an edit after the
  // merge; edits of one block on both sides keep both (nothing typed lost).
  function textKey(block, page) { return page + '|' + block.id + '|' + round1(block.x) + ',' + round1(block.y) + '|' + round1(block.w) + '|' + block.text; }
  function mergeTexts(i, basePage, m, t) {
    const baseKeys = new Set((basePage && basePage.texts || []).map(b => textKey(b, i)));
    const theirKeys = new Set((t.texts || []).map(b => textKey(b, i)));
    const out = [], have = new Set();
    for (const b of m.texts || []) {
      const k = textKey(b, i);
      if (baseKeys.has(k) && !theirKeys.has(k)) continue; // erased or changed over there
      if (!have.has(k)) { have.add(k); out.push(b); }
    }
    for (const b of t.texts || []) {
      const k = textKey(b, i);
      if (have.has(k) || baseKeys.has(k)) continue;
      have.add(k); out.push(b);
    }
    return out;
  }

  // ---- typed text ----
  // A block's lines as they show: each hard line wrapped at the block's
  // width, at spaces where it can, inside a word where one word is wider
  // than the block. measure(string) → width in page units (the page's
  // canvas at the block's size); the spaces at a break stay on the line
  // before it, so the text comes back exactly from the lines.
  function wrapText(text, width, measure) {
    const out = [];
    for (const hard of String(text).split('\n')) {
      if (!hard || measure(hard) <= width) { out.push({ s: hard, soft: false }); continue; }
      let line = '', first = true;
      const push = () => { out.push({ s: line, soft: !first }); first = false; line = ''; };
      for (const token of hard.match(/\S+\s*|\s+/g) || []) {
        if (measure((line + token).replace(/\s+$/, '')) <= width) { line += token; continue; }
        if (line) push();
        if (measure(token.replace(/\s+$/, '')) <= width) { line = token; continue; }
        for (const ch of Array.from(token)) { // a word wider than the block: broken where it must be
          if (line && measure((line + ch).replace(/\s+$/, '')) > width) push();
          line += ch;
        }
      }
      if (line || first) push();
    }
    return out;
  }
  const textOfLines = lines => lines.map((l, i) => (i && !l.soft ? '\n' : '') + l.s).join('');
  function textNode(block) {
    const lines = block.lines && block.lines.length ? block.lines : [{ s: block.text, soft: false }];
    const lh = block.lh || 44, n = v => String(Math.round(v * 10) / 10);
    const attrs = { 'data-ink-typed': String(block.id), x: n(block.x), y: n(block.y), 'font-size': n(block.size || TEXT_SIZE), 'data-w': n(block.w), 'data-lh': n(lh) };
    if (block.t0) attrs['data-t'] = String(Math.round(block.t0));
    const children = lines.map((l, k) => {
      const a = { x: n(block.x), y: n(block.y + k * lh) };
      if (l.soft) a['data-soft'] = '1';
      return { tag: 'tspan', attrs: a, children: l.s ? [{ text: l.s }] : [] };
    });
    return { tag: 'text', attrs, children };
  }
  function textFromNode(node) {
    const num = (v, d) => { const x = Number(v); return Number.isFinite(x) ? x : d; };
    const spans = elements(node).filter(c => c.tag === 'tspan');
    const lines = spans.length ? spans.map(c => ({ s: textOf(c), soft: c.attrs['data-soft'] === '1' })) : [{ s: textOf(node), soft: false }];
    if (lines.length) lines[0].soft = false;
    const size = num(node.attrs['font-size'], TEXT_SIZE);
    return { id: String(node.attrs['data-ink-typed']), x: num(node.attrs.x, 60), y: num(node.attrs.y, 98), w: Math.max(20, num(node.attrs['data-w'], 880)), size: size > 0 ? size : TEXT_SIZE,
      lh: Math.max(4, num(node.attrs['data-lh'], 44)), text: textOfLines(lines), lines, t0: num(String(node.attrs['data-t'] || '').split(/\s+/)[0], 0) };
  }
  // Where a block sits (page units), from its lines' measured widths when
  // there is a measure, else its whole width.
  function textBounds(block, measure) {
    const lh = block.lh || 44, n = Math.max(1, (block.lines || []).length || 1);
    let wid = block.w;
    if (measure) wid = Math.min(block.w, Math.max(block.size || TEXT_SIZE, ...(block.lines || [{ s: block.text }]).map(l => measure(l.s.replace(/\s+$/, '')))));
    return { x0: block.x, y0: block.y - TEXT_ASCENT * lh, x1: block.x + wid, y1: block.y + (n - 1) * lh + (1 - TEXT_ASCENT) * lh };
  }
  // The baseline of the ruling line a point (page units) writes on: the
  // first ruling at or below it, kept on the page unless unbounded (canvas).
  function baselineAt(paper, y, opts) {
    const r = ruleOf(paper);
    if (opts && opts.unbounded) {
      const k = Math.ceil((y - r.first) / r.step);
      return r.first + k * r.step - 5;
    }
    const k = Math.max(0, Math.ceil((y - r.first) / r.step));
    return Math.min(r.first + k * r.step, r.first + Math.floor((PAGE_H - 40 - r.first) / r.step) * r.step) - 5;
  }

  // ---- drawing helpers shared by the page and future image rendering ----
  // Douglas-Peucker on the centre line, keeping each kept point's pressure:
  // fewer points, same line (tolerance in page units).
  function simplify(pts, tolerance = 0.35) {
    const n = pts.length / 3;
    if (n <= 2) return pts.slice();
    const keep = new Uint8Array(n); keep[0] = keep[n - 1] = 1;
    const stack = [[0, n - 1]];
    const t2 = tolerance * tolerance;
    while (stack.length) {
      const [a, b] = stack.pop();
      const ax = pts[a * 3], ay = pts[a * 3 + 1], bx = pts[b * 3], by = pts[b * 3 + 1];
      const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
      let worst = -1, at = -1;
      for (let i = a + 1; i < b; i++) {
        const px = pts[i * 3], py = pts[i * 3 + 1];
        let t = len2 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
        t = Math.max(0, Math.min(1, t));
        const ex = ax + t * dx - px, ey = ay + t * dy - py;
        // Pressure changes count too: a line that thickens keeps its points.
        const dp = Math.abs(pts[i * 3 + 2] - (pts[a * 3 + 2] + t * (pts[b * 3 + 2] - pts[a * 3 + 2]))) * 2;
        const e = ex * ex + ey * ey + dp * dp;
        if (e > worst) { worst = e; at = i; }
      }
      if (worst > t2 && at > 0) { keep[at] = 1; stack.push([a, at], [at, b]); }
    }
    const out = [];
    for (let i = 0; i < n; i++) if (keep[i]) out.push(pts[i * 3], pts[i * 3 + 1], pts[i * 3 + 2]);
    return out;
  }

  // Points in between along a centripetal Catmull-Rom curve (α = 0.5) through
  // a line's own points (a simplified line has few), so uneven segment lengths
  // bend smoothly without overshoot loops or cusps.
  function densify(p, step = 4) {
    const n = p.length / 3;
    if (n < 2) return p;
    const out = [p[0], p[1], p[2]];
    for (let i = 0; i < n - 1; i++) {
      const x1 = p[i * 3], y1 = p[i * 3 + 1], p1 = p[i * 3 + 2];
      const x2 = p[i * 3 + 3], y2 = p[i * 3 + 4], p2 = p[i * 3 + 5];
      const d12 = Math.hypot(x2 - x1, y2 - y1);
      const k = Math.min(48, Math.floor(d12 / step));
      if (k >= 1 && d12 > 1e-6) {
        const x0 = i > 0 ? p[(i - 1) * 3] : 2 * x1 - x2;
        const y0 = i > 0 ? p[(i - 1) * 3 + 1] : 2 * y1 - y2;
        const x3 = i + 2 < n ? p[(i + 2) * 3] : 2 * x2 - x1;
        const y3 = i + 2 < n ? p[(i + 2) * 3 + 1] : 2 * y2 - y1;
        const t1 = Math.sqrt(Math.max(1e-6, Math.hypot(x1 - x0, y1 - y0)));
        const t2 = t1 + Math.sqrt(d12);
        const t3 = t2 + Math.sqrt(Math.max(1e-6, Math.hypot(x3 - x2, y3 - y2)));
        for (let j = 1; j <= k; j++) {
          const u = j / (k + 1), t = t1 + u * (t2 - t1);
          const w01 = t / t1, w12 = u, w23 = (t - t2) / (t3 - t2);
          const a1x = x0 + (x1 - x0) * w01, a1y = y0 + (y1 - y0) * w01;
          const a2x = x1 + (x2 - x1) * w12, a2y = y1 + (y2 - y1) * w12;
          const a3x = x2 + (x3 - x2) * w23, a3y = y2 + (y3 - y2) * w23;
          const w02 = t / t2, w13 = (t - t1) / (t3 - t1);
          const b1x = a1x + (a2x - a1x) * w02, b1y = a1y + (a2y - a1y) * w02;
          const b2x = a2x + (a3x - a2x) * w13, b2y = a2y + (a3y - a2y) * w13;
          out.push(b1x + (b2x - b1x) * w12, b1y + (b2y - b1y) * w12, p1 + (p2 - p1) * u);
        }
      }
      out.push(x2, y2, p2);
    }
    return out;
  }

  // ---- how a stroke looks (design/98, after meridian's ink.rs and inkpen)
  //
  // Wet, then set. While the pen moves the line is drawn at the raw samples
  // (latency first). When it lifts, the stroke settles once (settle): samples
  // closer than a fraction of a pixel go (a slow pen floods one spot), the
  // centre line follows the samples only part of the way each step (kills
  // digitiser jitter, so slow writing comes out confident), pressure gets
  // its own low-pass, and the line is simplified. That settled line is what
  // the file stores, so drawing it later is deterministic.
  //
  // Drawing (trace): a Catmull-Rom curve through the stored points, a disc
  // at each step and the tangent band between neighbours, all one filled
  // shape (no seams, any corner, any pressure change), with the ends tapered
  // over a short run-in. Width follows pressure on a sine ease: mid pressures
  // matter most, as a real nib.
  const pressureFactor = p => 0.4 + 0.9 * Math.sin(Math.max(0, Math.min(1, p)) * Math.PI / 2);

  // ---- pens ----
  // Each pen is a width curve over pressure (normalised: this pen's typical
  // pressure is 0.5) and, for the flat nibs, over the direction of travel;
  // a taper at the ends; five sizes (page units: 1000 is an A4 page's width,
  // so 1 ≈ 0.2 mm); and how it is filled (the page: ink-editor.js paint).
  // The Android app draws the live line with the same curves
  // (InkOverlay.kt penFactor): change both together.
  //   taper: run-in at each end, page units (0: none) · tip: width there
  //   tap: a tap leaves a dot this much wider than the line
  //   fill: 'ink' solid · 'grain' a pencil's paper grain, darker when pressed
  //         · 'highlight' under the writing (multiplied), pale
  const DIAG = Math.PI / 4;
  const PENS = {
    ballpoint: { label: 'Ballpoint', sizes: [1.3, 1.9, 2.6, 3.6, 5], taper: 8, tip: 0.35, tap: 1.5, fill: 'ink',
      factor: q => pressureFactor(q) },
    fineliner: { label: 'Fineliner', sizes: [1.2, 1.8, 2.6, 3.8, 5.5], taper: 2, tip: 0.7, tap: 1.15, fill: 'ink',
      factor: q => 0.9 + 0.2 * q },
    pencil: { label: 'Pencil', sizes: [1.4, 2.2, 3.2, 4.6, 6.5], taper: 5, tip: 0.5, tap: 1.2, fill: 'grain',
      factor: q => 0.7 + 0.5 * q, outside: { opacity: 0.75 } },
    brush: { label: 'Brush', sizes: [3, 5, 8, 12, 18], taper: 18, tip: 0.08, tap: 1.1, fill: 'ink',
      factor: q => 0.1 + 1.45 * Math.pow(q, 1.35) },
    calligraphy: { label: 'Calligraphy', sizes: [3, 5, 7.5, 11, 15], taper: 3, tip: 0.6, tap: 1, fill: 'ink',
      // A flat nib held at 45°: full width across it, a hairline along it.
      factor: (q, a) => (0.16 + 0.84 * Math.abs(Math.sin(a - DIAG))) * (0.8 + 0.4 * q) },
    marker: { label: 'Marker', sizes: [5, 8, 12, 17, 24], taper: 2, tip: 0.85, tap: 1, fill: 'ink',
      factor: q => 0.9 + 0.15 * q },
    highlighter: { label: 'Highlighter', sizes: [10, 14, 19, 25, 32], taper: 0, tip: 1, tap: 1, fill: 'highlight',
      // A chisel: tall moving across the line of text, narrow up and down it.
      factor: (q, a) => 0.42 + 0.58 * Math.abs(Math.cos(a)), outside: { stroke: '#f4c430', opacity: 0.4 } },
  };
  // Named recipes are shared by the editor and drawing tools. Changes a
  // person makes to a recipe are captured on the line, not a preset link.
  function instrument(id, label, sizes, factor, { texture, opacity = 1, grain = 0, tilt = 0, taper = 5, tip = .4 } = {}) {
    PENS[id] = { label, sizes, factor, texture, opacity, grain, tilt, taper, tip, tap: 1.2,
      fill: texture ? 'grain' : 'ink', outside: { opacity } };
  }
  instrument('gel', 'Gel', [1.4,2,3,4,5.5], q => .8 + .35*q, { taper: 3, tip: .8 });
  instrument('technical', 'Technical', [.7,1,1.5,2,3], () => 1, { taper: 0 });
  instrument('fountain', 'Fountain', [1.8,2.6,4,6,9], (q,a) => (.5 + .6*Math.abs(Math.sin(a-DIAG)))*(.65+.7*q));
  for (const [grade, soft] of [['4H',0],['2H',.15],['HB',.32],['2B',.48],['4B',.66],['6B',.83],['8B',1]]) {
    instrument('graphite-'+grade.toLowerCase(), grade, [1.4,2.4,4,7,12], q => (.48+.78*q)*(.8+.5*soft),
      { texture: 'graphite', grain: .3+.28*soft, opacity: .43+.55*soft, tilt: 1.4+soft });
  }
  instrument('charcoal','Charcoal',[4,8,14,24,40],q => .4+q,{texture:'charcoal',grain:.72,tilt:1.35});
  instrument('coloured','Colour pencil',[1.8,3,5,8,14],q => .55+.68*q,{texture:'graphite',grain:.42,opacity:.84,tilt:1.8});
  instrument('crayon','Wax crayon',[4,7,12,19,30],q => .88+.23*q,{texture:'wax',grain:.63,tilt:.45});
  instrument('pastel','Pastel',[5,10,16,25,42],q => .65+.52*q,{texture:'pastel',grain:.45,opacity:.72,tilt:.9});
  instrument('comic','Comic',[2,4,7,12,20],q => .07+1.5*q*q,{taper:12,tip:.06});
  instrument('flat','Flat brush',[5,10,18,30,48],(q,a) => (.22+.85*Math.abs(Math.cos(a)))*(.55+.72*q),{tip:.8});
  instrument('round','Round brush',[4,8,14,24,38],q => .22+1.12*Math.sqrt(q),{taper:15,opacity:.9});
  instrument('dry','Dry brush',[4,9,16,28,44],q => .24+1.1*q,{texture:'bristle',grain:.7,taper:14,tip:.1});
  instrument('wash','Wash',[9,16,28,45,66],q => .6+.72*q,{opacity:.28,taper:9,tip:.7});
  instrument('translucent','Tint',[5,8,14,22,36],q => .9+.15*q,{opacity:.52,taper:2,tip:.9});
  const FAMILIES = { Writing:['ballpoint','gel','fountain','technical','fineliner'], Graphite:['pencil',...Object.keys(PENS).filter(k=>k.startsWith('graphite-'))],
    Drawing:['coloured','charcoal','crayon','pastel'], Inking:['brush','comic','calligraphy','marker'], Painting:['flat','round','dry','wash'], Marking:['highlighter','translucent'] };
  const PEN_ORDER = Object.values(FAMILIES).flat();
  const BRUSH_RANGES = { opacity:[.05,1], pressure:[.2,2], grain:[0,1], smoothing:[.2,1], tilt:[0,2],
    flow:[.1,1.5], flex:[0,2], angle:[-90,90], load:[.1,1], taper:[0,2], depth:[0,2] };
  // Calibration belongs to a local digitizer, but a completed mark must
  // reproduce elsewhere. Snapshot three measured anchors on new marks.
  const DEFAULT_FORCE = Object.freeze([.06,.32,.70]);
  function validForce(a) {
    return Array.isArray(a) && a.length===3 && a.every(Number.isFinite) && a[0]>=.001 && a[2]<=.995 &&
      a[1]-a[0]>=.01999 && a[2]-a[1]>=.01999;
  }
  function forDevice(pen, brush, profile) {
    // The curve lives on the stroke, not in a transferable favourite.
    const curve = pen.id==='technical' || pen.id==='highlighter' ? null : profile || (pen.absolute ? DEFAULT_FORCE : null);
    if (!curve && !brush?.curve) return brush;
    const result = {...brush};
    if (curve) result.curve=curve; else delete result.curve;
    return result;
  }
  // Monotone Hermite interpolation. Harmonic slopes keep a smooth transition
  // through normal pressure without overshoot or a flat spot at firm pressure.
  const curves = new WeakMap();
  function force(q, anchors) {
    if (q<=0) return 0;
    if (q>=1) return 1;
    let curve=curves.get(anchors);
    if (!curve) {
      const x=[0,...anchors,1], y=[0,.035,.43,.90,1];
      const slopes=x.slice(1).map((v,i)=>(y[i+1]-y[i])/(v-x[i]));
      const m=[slopes[0]];
      for(let i=1;i<4;i++) m.push(2/(1/slopes[i-1]+1/slopes[i]));
      m.push(slopes[3]);
      curve={x,y,m};curves.set(anchors,curve);
    }
    const {x,y,m}=curve;
    const i=q<x[1]?0:q<x[2]?1:q<x[3]?2:3;
    const h=x[i+1]-x[i], t=(q-x[i])/h, u=1-t;
    return y[i]+(y[i+1]-y[i])*t*t*(3-2*t)+h*t*u*(u*m[i]-t*m[i+1]);
  }
  function pressureAt(q,brush) {
    return Math.pow(brush?.curve ? force(q,brush.curve) : Math.min(1,Math.max(0,q)),1/(brush?.pressure??1));
  }
  // Zero disconnects this channel from force. Above one, increase
  // midrange contrast without introducing flat/clipped endpoints.
  function dynamics(p, gain = 1) {
    if (gain === 1) return p;
    if (gain < 1) return .5 + (p-.5)*gain;
    const a = Math.pow(p,gain), b = Math.pow(1-p,gain);
    return a/(a+b);
  }
  function darkness(p,brush) { return dynamics(p,brush?.depth); }
  for (const [id, pen] of Object.entries(PENS)) {
    pen.id = id;
    pen.chisel = ['calligraphy','fountain','flat','highlighter'].includes(id);
    pen.bristles = ['dry','round','flat','brush'].includes(id);
    pen.absolute = !['ballpoint','gel','fineliner','technical','highlighter','marker','translucent'].includes(id);
  }
  function validBrush(b) {
    return !!b && typeof b === 'object' && !Array.isArray(b) && Object.entries(b).every(([k,v]) => k==='curve' ? validForce(v) : Object.hasOwn(BRUSH_RANGES,k) && Number.isFinite(v) && v >= BRUSH_RANGES[k][0] && v <= BRUSH_RANGES[k][1]);
  }
  // Packed samples relative to the first point (tenths), original pressure
  // (thousandths), elapsed ms, tilt from vertical, azimuth, twist in degrees.
  // -1 = no measurement. Moving a stroke never invalidates the samples.
  const STRIDE = 7;
  function validSamples(a) {
    return Array.isArray(a) && a.length > 0 && a.length <= 65536*STRIDE && a.length%STRIDE===0 && a.every((v,i)=>{
      if (!Number.isSafeInteger(v)) return false;
      switch(i%STRIDE) {
        case 0: case 1: return Math.abs(v)<=200000000;
        case 2: return v>=0 && v<=1000;
        case 3: return v>=0 && v<=86400000 && (i<STRIDE || v>=a[i-STRIDE]);
        case 4: return v>=-1 && v<=90;
        default: return v>=-1 && v<360;
      }
    });
  }
  // The graphite family uses the digitizer's absolute pressure. Unlike the
  // handwriting calibration this is invariant to what the last 15 lines
  // looked like, has a soft shoulder and never clips before full pressure.
  const isLead = pen => pen.texture === 'graphite' || pen.texture === 'charcoal' || pen.label === 'Pencil';
  function leadPressure(q, brush) {
    if (brush?.curve) return pressureAt(q,brush);
    const raw = Math.max(0, Math.min(1, q));
    return Math.pow(raw / (.4 + .6 * raw), 1 / (brush?.pressure ?? 1));
  }
  function leadDensity(q, brush, tilt = 0) {
    const side = Math.min(1, Math.max(0, (tilt - 8) / 65));
    const spread = side*side*(3-2*side)*(brush?.tilt ?? 1);
    const p=darkness(leadPressure(q,brush),brush);
    return (brush?.curve ? p : .07 + .93*p) * (1-.29*Math.min(1,spread));
  }
  // Project the long and short axes of the contact ellipse onto the
  // normal of the movement. The stylus shaft points along the long axis.
  function leadContact(pen, q, angle, brush, tilt, azimuth) {
    const pressure = leadPressure(q, brush);
    const side = Math.min(1, Math.max(0, (tilt - 8) / 65));
    const spread = side * side * (3 - 2 * side) * (brush?.tilt ?? 1);
    const gain = (pen.tilt || 1.6) * spread;
    const cross = azimuth >= 0 ? Math.sin(azimuth * Math.PI / 180 - angle) : .8;
    const major = 1 + gain * 1.85, minor = 1 + gain * .32;
    const projected = Math.sqrt(minor * minor + (major * major - minor * minor) * cross * cross);
    const response = brush?.curve ? dynamics(pressure,brush.flex) : Math.max(0, Math.min(1, .5 + (pressure - .5) * (brush?.flex ?? 1)));
    const point = pen.factor(response, angle) * (brush?.curve ? .19 + .75*Math.sqrt(response) : .39 + .55 * response);
    return { width: point * projected, pressure, side: Math.min(1, spread), cross };
  }
  function nib(pen, q, angle, brush, tilt = 0, azimuth = -1, measured = true) {
    if (isLead(pen)) return leadContact(pen, q, angle, brush, tilt, azimuth).width;
    // Legacy and constructed paths already carry normalized pressure.
    const response = measured && pen.absolute ? leadPressure(q,brush) : pressureAt(q,brush);
    const p = brush?.curve ? dynamics(response,brush.flex) : Math.max(0, Math.min(1, .5 + (response-.5)*(brush?.flex ?? 1)));
    // Blend widths, not degrees, so rolling past zero cannot flip a nib.
    const a = angle - (brush?.angle || 0) * Math.PI / 180;
    let factor = pen.factor(p,a);
    if (pen.chisel && azimuth >= 0 && tilt > 8) {
      const turn = Math.min(1,(tilt-8)/32) * Math.min(1,brush?.tilt ?? 1);
      const reference = pen.id === 'flat' || pen.id === 'highlighter' ? Math.PI/2 : DIAG;
      factor += turn*(pen.factor(p,a+reference-azimuth*Math.PI/180)-factor);
    }
    const shade = (pen.tilt || 0) * (brush?.tilt ?? 1) * Math.pow(Math.max(0,tilt)/90, 1.6);
    return factor * (1+shade);
  }
  function appearance(s) {
    const pen = penOf(s);
    return { grain: s.brush?.grain ?? pen.grain ?? (pen.fill === 'grain' ? .25 : 0),
      opacity: (pen.opacity ?? 1) * (s.brush?.opacity ?? 1) };
  }
  const penOf = stroke => stroke && Object.hasOwn(PENS, stroke.pen) ? PENS[stroke.pen] : PENS.ballpoint;
  const FOLLOW = 0.5;   // centre-line stability (1 = raw, lower = smoother)
  const P_EMA = 0.35;   // stationary dwell pressure low-pass
  const P_ZERO = 0.5;   // zero-phase pressure low-pass per pass
  function settle(raw, { minStep = 0.6, tolerance = Math.min(0.3, minStep * 0.5), follow = FOLLOW } = {}) {
    const n = raw.length / 3;
    if (n <= 1) return raw.slice(0, 3);
    const min2 = minStep * minStep;
    const pts = [raw[0], raw[1], raw[2]];
    let lx = raw[0], ly = raw[1], sp = raw[2];
    for (let i = 1; i < n; i++) {
      const x = raw[i * 3], y = raw[i * 3 + 1], p = raw[i * 3 + 2];
      sp += (p - sp) * P_EMA;
      if ((x - lx) * (x - lx) + (y - ly) * (y - ly) < min2) { pts[pts.length - 1] = sp; continue; }
      lx = x; ly = y;
      pts.push(x, y, p);
    }
    // Always end where the pen lifted when the stroke moved.
    const ex = raw[(n - 1) * 3], ey = raw[(n - 1) * 3 + 1];
    const lastX = pts[pts.length - 3], lastY = pts[pts.length - 2];
    if ((ex - lastX) * (ex - lastX) + (ey - lastY) * (ey - lastY) >= min2 * 0.25) pts.push(ex, ey, sp);
    else if (pts.length > 3) { pts[pts.length - 3] = ex; pts[pts.length - 2] = ey; }
    const m = pts.length / 3;
    if (m <= 2) return pts;

    // Time-reversal symmetric zero-phase pressure low-pass (no lag on swells).
    const p1 = new Float64Array(m), p2 = new Float64Array(m);
    p1[0] = pts[2];
    for (let i = 1; i < m; i++) p1[i] = p1[i - 1] + (pts[i * 3 + 2] - p1[i - 1]) * P_ZERO;
    for (let i = m - 2; i >= 0; i--) p1[i] = p1[i + 1] + (p1[i] - p1[i + 1]) * P_ZERO;
    p2[m - 1] = pts[(m - 1) * 3 + 2];
    for (let i = m - 2; i >= 0; i--) p2[i] = p2[i + 1] + (pts[i * 3 + 2] - p2[i + 1]) * P_ZERO;
    for (let i = 1; i < m; i++) p2[i] = p2[i - 1] + (p2[i] - p2[i - 1]) * P_ZERO;
    for (let i = 0; i < m; i++) pts[i * 3 + 2] = 0.5 * (p1[i] + p2[i]);

    // Corner-preserving, time-reversal symmetric zero-phase smoothing:
    // removes digitiser jitter without lagging behind the pen or shaving
    // off sharp letter peaks and hairpins (h, t, i, n, m, r, W).
    const f = Math.max(0.05, Math.min(1, Number.isFinite(follow) ? follow : FOLLOW));
    if (f < 0.999) {
      const arc = new Float64Array(m);
      for (let i = 1; i < m; i++) arc[i] = arc[i - 1] + Math.hypot(pts[i * 3] - pts[(i - 1) * 3], pts[i * 3 + 1] - pts[(i - 1) * 3 + 1]);
      // Scale-consistent chord span: ignores 1-sample jitter, catches real turns (> ~75°).
      const span = Math.max(0.2, minStep * 5);
      const cosArr = new Float64Array(m);
      cosArr.fill(1);
      let ia = 0, ib = 0;
      for (let i = 1; i < m - 1; i++) {
        while (ia < i - 1 && arc[i] - arc[ia + 1] >= span) ia++;
        if (ib < i + 1) ib = i + 1;
        while (ib < m - 1 && arc[ib] - arc[i] < span) ib++;
        if (arc[i] - arc[ia] < span * 0.4 || arc[ib] - arc[i] < span * 0.4) continue;
        const ux = pts[i * 3] - pts[ia * 3], uy = pts[i * 3 + 1] - pts[ia * 3 + 1];
        const vx = pts[ib * 3] - pts[i * 3], vy = pts[ib * 3 + 1] - pts[i * 3 + 1];
        const lu = Math.hypot(ux, uy), lv = Math.hypot(vx, vy);
        if (lu > 1e-6 && lv > 1e-6) cosArr[i] = (ux * vx + uy * vy) / (lu * lv);
      }
      const splits = [0];
      for (let i = 1; i < m - 1; i++) {
        if (cosArr[i] >= 0.25) continue;
        let sharpest = true;
        for (let j = i - 1; j >= 1 && arc[i] - arc[j] <= span * 0.6; j--) if (cosArr[j] < cosArr[i]) { sharpest = false; break; }
        if (!sharpest) continue;
        for (let j = i + 1; j < m - 1 && arc[j] - arc[i] <= span * 0.6; j++) if (cosArr[j] <= cosArr[i]) { sharpest = false; break; }
        if (sharpest && arc[i] - arc[splits[splits.length - 1]] >= span * 0.5) splits.push(i);
      }
      splits.push(m - 1);

      const alpha = (2 * f) / (1 + f);
      for (let s = 0; s < splits.length - 1; s++) {
        const lo = splits[s], hi = splits[s + 1];
        const len = hi - lo + 1;
        if (len < 3) continue;
        const fx = new Float64Array(len), fy = new Float64Array(len);
        const bx = new Float64Array(len), by = new Float64Array(len);
        fx[0] = pts[lo * 3]; fy[0] = pts[lo * 3 + 1];
        for (let k = 1; k < len; k++) {
          fx[k] = fx[k - 1] + (pts[(lo + k) * 3] - fx[k - 1]) * alpha;
          fy[k] = fy[k - 1] + (pts[(lo + k) * 3 + 1] - fy[k - 1]) * alpha;
        }
        fx[len - 1] = pts[hi * 3]; fy[len - 1] = pts[hi * 3 + 1];
        for (let k = len - 2; k > 0; k--) {
          fx[k] = fx[k + 1] + (fx[k] - fx[k + 1]) * alpha;
          fy[k] = fy[k + 1] + (fy[k] - fy[k + 1]) * alpha;
        }
        bx[len - 1] = pts[hi * 3]; by[len - 1] = pts[hi * 3 + 1];
        for (let k = len - 2; k >= 0; k--) {
          bx[k] = bx[k + 1] + (pts[(lo + k) * 3] - bx[k + 1]) * alpha;
          by[k] = by[k + 1] + (pts[(lo + k) * 3 + 1] - by[k + 1]) * alpha;
        }
        bx[0] = pts[lo * 3]; by[0] = pts[lo * 3 + 1];
        for (let k = 1; k < len - 1; k++) {
          bx[k] = bx[k - 1] + (bx[k] - bx[k - 1]) * alpha;
          by[k] = by[k - 1] + (by[k] - by[k - 1]) * alpha;
        }
        for (let k = 1; k < len - 1; k++) {
          pts[(lo + k) * 3] = 0.5 * (fx[k] + bx[k]);
          pts[(lo + k) * 3 + 1] = 0.5 * (fy[k] + by[k]);
        }
      }
    }
    return pts.length > 9 ? simplify(pts, tolerance) : pts;
  }
  // The discs a stroke is made of: [x, y, r, …] in page units.
  function discs(stroke, { minR = 0.3, contact, pointBudget = 0, step: stepOpt } = {}) {
    const pen = penOf(stroke);
    // A flat nib's width changes with direction: points closer together, so
    // a turn reads as a turn and not as steps.
    let step = Number.isFinite(stepOpt) && stepOpt > 0 ? stepOpt : (pen.factor.length > 1 ? 1 : 2);
    // Cap extra interpolation, never cut original points or a stroke's tail.
    if (pointBudget) {
      let length = 0;
      for (let i=3; i<stroke.pts.length; i+=3) length+=Math.hypot(stroke.pts[i]-stroke.pts[i-3],stroke.pts[i+1]-stroke.pts[i-2]);
      step = Math.max(step,length/Math.max(1,pointBudget-stroke.pts.length/3));
    }
    const p = densify(stroke.pts, step), n = p.length / 3;
    const half = (stroke.w || 2.4) / 2;
    const arc = new Float64Array(n);
    for (let i = 1; i < n; i++) arc[i] = arc[i - 1] + Math.hypot(p[i * 3] - p[i * 3 - 3], p[i * 3 + 1] - p[i * 3 - 2]);
    const total = n ? arc[n - 1] : 0;
    const taper = Math.min(total / 3, pen.taper * (stroke.brush?.taper ?? 1));
    const lead = isLead(pen);
    const absolute = pen.absolute || !!stroke.brush?.curve;
    const raw = (absolute || pen.chisel || contact) && stroke.samples;
    let pressure, tx = 0, ty = 0;
    let rawLength = 0, next = 0, travelled = 0, span = 0;
    const segment = k => Math.hypot(raw[k]-raw[k-STRIDE],raw[k+1]-raw[k+1-STRIDE]);
    const measured = raw && contact ? new Float32Array(raw.length/STRIDE) : null;
    if (raw) for (let k=STRIDE;k<raw.length;k+=STRIDE) {
      rawLength += segment(k);
      if (measured) measured[k/STRIDE] = rawLength;
    }
    const out = new Float64Array(n * 3);
    // Direction of travel at each point, from its neighbours, low-passed so
    // the digitiser's jitter does not flicker a flat nib's width.
    let ang = 0, ax = 0, ay = 0;
    for (let i = 0; i < n; i++) {
      let k = 1;
      const fromEnd = Math.min(arc[i], total - arc[i]);
      if (taper > 0 && fromEnd < taper) { const t = fromEnd / taper; k = pen.tip + (1 - pen.tip) * t * t * (3 - 2 * t); }
      if ((contact || lead || pen.factor.length > 1) && n > 1) {
        const a = Math.max(0, i - 2), b = Math.min(n - 1, i + 2);
        const dx = p[b * 3] - p[a * 3], dy = p[b * 3 + 1] - p[a * 3 + 1], len = Math.hypot(dx, dy);
        if (len > 1e-6) { ax = ax * 0.6 + dx / len * 0.4; ay = ay * 0.6 + dy / len * 0.4; if (!i) { ax = dx / len; ay = dy / len; } }
        ang = Math.atan2(ay, ax);
      }
      out[i * 3] = p[i * 3]; out[i * 3 + 1] = p[i * 3 + 1];
      // Simplification changes point counts. Interpolate on distance along
      // each path rather than matching indices or jumping to the next tilt.
      let tilt = 0, azimuth = -1, q = p[i*3+2], speed = .4, time = total ? arc[i]/total*(stroke.dur||0) : 0;
      if (raw) {
        const goal = rawLength * arc[i] / (total || 1);
        while (travelled < goal && next + STRIDE < raw.length) {
          next += STRIDE; span = segment(next); travelled += span;
        }
        const prev = Math.max(0, next-STRIDE), t = span ? (travelled-goal)/span : 0;
        tilt = (1-t)*Math.max(0, raw[next+4]) + t*Math.max(0, raw[prev+4]);
        if (measured) {
          // A symmetric time window damps quantisation and coalesced events.
          const lo = Math.max(0,next/STRIDE-3), hi = Math.min(measured.length-1,next/STRIDE+3);
          const dt = raw[hi*STRIDE+3]-raw[lo*STRIDE+3];
          if (dt>0) speed = Math.min(5,(measured[hi]-measured[lo])/(10*dt));
          time = (1-t)*raw[next+3] + t*raw[prev+3];
        }
        if (absolute || pen.chisel) {
          const target = ((1-t)*raw[next+2] + t*raw[prev+2])/1000;
          const blend = i ? 1 - Math.exp(-(arc[i]-arc[i-1])/2.5) : 1;
          pressure = (pressure ?? target) + blend*(target-(pressure ?? target));
          if (absolute) q = pressure;
          if (raw[next+5] >= 0 && tilt > 8) {
            // Interpolate a direction, not degrees: 359° → 1° passes north.
            const a = raw[next+5]*Math.PI/180;
            const b = raw[prev+5] < 0 ? a : raw[prev+5]*Math.PI/180;
            tx += blend*((1-t)*Math.cos(a)+t*Math.cos(b)-tx);
            ty += blend*((1-t)*Math.sin(a)+t*Math.sin(b)-ty);
            azimuth = (360+Math.atan2(ty,tx)*180/Math.PI)%360;
          }
        }
      }
      const tip = lead && leadContact(pen,q,ang,stroke.brush,tilt,azimuth);
      const factor = tip ? tip.width : nib(pen,q,ang,stroke.brush,tilt,azimuth,!!raw);
      const floor = stroke.brush?.curve && lead ? minR * (.3 + .7*tip.pressure) : minR;
      out[i * 3 + 2] = Math.max(floor, half * factor * k);
      if (contact) {
        const point = tip || { pressure: raw && pen.absolute ? leadPressure(q,stroke.brush) : pressureAt(q,stroke.brush), width:factor };
        point.angle = ang; point.azimuth = azimuth; point.tilt = tilt;
        point.speed = speed; point.time = time; point.distance = arc[i];
        contact.push(point);
      }
    }
    // A tap is a dot, as a resting nib leaves one: a little wider than the line.
    if (!lead && total < half * 2) for (let i = 0; i < n; i++) out[i * 3 + 2] = Math.max(out[i * 3 + 2], half * pen.tap * pen.factor(p[i * 3 + 2], DIAG + Math.PI / 2));
    return out;
  }
  // Trace a stroke's shape into anything with moveTo/lineTo/arc/closePath
  // (a canvas Path2D, a 2D context, or the SVG path writer below). Every
  // part winds the same way, so one non-zero fill is their union.
  // A disc goes only where it shows: the two ends, and a joint where the
  // line turns more than a few degrees or the width changes (elsewhere the
  // bands on either side already meet). A fifth of the shapes to fill.
  function needsDisc(d, i, n) {
    if (i === 0 || i === n - 1) return true;
    const ax = d[i * 3] - d[i * 3 - 3], ay = d[i * 3 + 1] - d[i * 3 - 2];
    const bx = d[i * 3 + 3] - d[i * 3], by = d[i * 3 + 4] - d[i * 3 + 1];
    const la = Math.hypot(ax, ay), lb = Math.hypot(bx, by);
    if (la < 1e-6 || lb < 1e-6) return true;
    // Without a disc, the bands on either side of a bend leave a wedge open
    // on its outer side, as wide as the radius times the angle: invisible
    // on a thin line, pale hairlines across a marker. The bend allowed
    // shrinks with the radius, so the wedge stays under a tenth of a unit.
    const r = Math.max(d[i * 3 + 2], 1e-6), maxTurn = Math.min(0.125, 0.1 / r);
    if ((ax * bx + ay * by) / (la * lb) < Math.cos(maxTurn)) return true;
    return Math.abs(d[i * 3 + 2] - d[i * 3 - 1]) > 0.08 || Math.abs(d[i * 3 + 5] - d[i * 3 + 2]) > 0.08;
  }
  function trace(path, stroke, opts) {
    const d = discs(stroke, opts), n = d.length / 3;
    for (let i = 0; i < n; i++) {
      const x = d[i * 3], y = d[i * 3 + 1], r = d[i * 3 + 2];
      if (needsDisc(d, i, n)) {
        path.moveTo(x + r, y);
        path.arc(x, y, r, 0, Math.PI * 2);
        path.closePath();
      }
      if (!i) continue;
      const ax = d[i * 3 - 3], ay = d[i * 3 - 2], ar = d[i * 3 - 1];
      const dx = x - ax, dy = y - ay, len = Math.hypot(dx, dy);
      if (len <= Math.abs(r - ar) + 1e-6) continue; // one disc holds the other
      const nx = -dy / len, ny = dx / len;
      const q = [ax + nx * ar, ay + ny * ar, x + nx * r, y + ny * r, x - nx * r, y - ny * r, ax - nx * ar, ay - ny * ar];
      let area = 0;
      for (let k = 0; k < 8; k += 2) area += q[k] * q[(k + 3) % 8] - q[(k + 2) % 8] * q[k + 1];
      if (area < 0) for (let a = 0, b = 6; a < b; a += 2, b -= 2) { [q[a], q[b]] = [q[b], q[a]]; [q[a + 1], q[b + 1]] = [q[b + 1], q[a + 1]]; }
      path.moveTo(q[0], q[1]); path.lineTo(q[2], q[3]); path.lineTo(q[4], q[5]); path.lineTo(q[6], q[7]); path.closePath();
    }
    return path;
  }
  // Compatibility for the original graphite callers. The renderer is lazy:
  // opening and merging a note never needs to construct its appearance.
  function renderer() {
    return typeof module === 'object' && module.exports ? require('./ink-media.js') : globalThis.InkMedia;
  }
  function leadLayers(stroke) {
    return renderer()?.layers(stroke) || [{d:outline(stroke),alpha:appearance(stroke).opacity,width:0}];
  }
  function leadSvg(stroke, color) {
    return renderer()?.svg(stroke,color) || `<path fill="${escapeXml(color || stroke.color || 'currentColor')}" d="${outline(stroke)}"/>`;
  }
  // The same shape as SVG path data (a picture of a note, outside a canvas).
  function outline(stroke) {
    const f = v => Math.round(v * 100) / 100;
    let d = '';
    trace({
      moveTo(x, y) { d += `M${f(x)} ${f(y)}`; },
      lineTo(x, y) { d += `L${f(x)} ${f(y)}`; },
      // Clockwise on screen (sweep 1), as the bands are wound: drawn the
      // other way, a disc cancels the bands it overlaps and leaves holes.
      arc(x, y, r) { d += `M${f(x - r)} ${f(y)}a${f(r)} ${f(r)} 0 1 1 ${f(2 * r)} 0a${f(r)} ${f(r)} 0 1 1 ${f(-2 * r)} 0`; },
      closePath() { d += 'Z'; },
    }, stroke);
    return d;
  }

  // Strokes near a point (page units): what an eraser at (x, y) touches.
  // A stroke's typical pressure (its median), for a pencil's darkness.
  function medianPressure(stroke) {
    const list = [];
    for (let i = 2; i < stroke.pts.length; i += 3) list.push(stroke.pts[i]);
    list.sort((a, b) => a - b);
    return list.length ? list[list.length >> 1] : 0.5;
  }
  function strokePad(s) {
    const pen = penOf(s);
    const tilt = s.samples && (isLead(pen) ? (pen.tilt || 1.6) * 1.85 : pen.tilt);
    return (s.w || 2.4) * (tilt ? 1 + tilt * (s.brush?.tilt ?? 1) : 1);
  }
  const hitShapes = new WeakMap();
  function hits(stroke, x, y, radius) {
    // On a tilted or unusually broad nib the centre line alone misses the
    // edge of the mark. Share the settled shape across eraser samples.
    if (isLead(penOf(stroke)) || (stroke.samples && penOf(stroke).tilt) || stroke.w >= 12) {
      let shape = hitShapes.get(stroke);
      if (!shape) { shape = discs(stroke); hitShapes.set(stroke, shape); }
      for (let i = 0; i < shape.length; i += 3) {
        if ((shape[i]-x)**2 + (shape[i+1]-y)**2 <= (shape[i+2]+radius)**2) return true;
      }
    }
    const p = stroke.pts, r = radius + (stroke.w || 2.4) / 2, r2 = r * r;
    if (p.length === 3) return (p[0] - x) ** 2 + (p[1] - y) ** 2 <= r2;
    for (let i = 3; i < p.length; i += 3) {
      const ax = p[i - 3], ay = p[i - 2], bx = p[i], by = p[i + 1];
      const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy;
      let t = len2 ? ((x - ax) * dx + (y - ay) * dy) / len2 : 0;
      t = Math.max(0, Math.min(1, t));
      const ex = ax + t * dx - x, ey = ay + t * dy - y;
      if (ex * ex + ey * ey <= r2) return true;
    }
    return false;
  }
  function bounds(stroke) {
    const p = stroke.pts;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < p.length; i += 3) { x0 = Math.min(x0, p[i]); x1 = Math.max(x1, p[i]); y0 = Math.min(y0, p[i + 1]); y1 = Math.max(y1, p[i + 1]); }
    return { x0, y0, x1, y1 };
  }

  // The file name of a note made at `date`, on this computer's clock.
  function fileName(date = new Date(), n = 1) {
    const z = v => String(v).padStart(2, '0');
    return `${date.getFullYear()}-${z(date.getMonth() + 1)}-${z(date.getDate())}-${z(date.getHours())}${z(date.getMinutes())}${n > 1 ? '-' + n : ''}.ink.svg`;
  }
  function isInkPath(p) { return INK_PATH.test(String(p || '')); }

  return { FORMAT, PAGE_W, PAGE_H, PAGE_GAP, PAPERS, DEFAULT_PAPER, LAYOUTS, DEFAULT_LAYOUT, empty, blankPage, isBlankPage, isBlankNote, parse, serialize, merge, strokeKey, contentBounds,
    TEXT_FONT, TEXT_SIZE, TEXT_ASCENT, ruleOf, baselineAt, wrapText, textOfLines, textNode, textFromNode, textBounds, textKey,
    simplify, densify, settle, discs, trace, outline, pressureFactor, PENS, PEN_ORDER, FAMILIES, nib, appearance, validSamples, validBrush, validSemantics, BRUSH_RANGES, STRIDE,
    DEFAULT_FORCE, validForce, forDevice, force, pressureAt, darkness, dynamics,
    penOf, isLead, leadPressure, leadDensity, leadContact, leadLayers, leadSvg, medianPressure, hits, strokePad, bounds, pathData, pathPoints, fileName, isInkPath, parseXml, writeXml };
});
