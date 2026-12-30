'use strict';
// Agent-side renderer. Never pass the source document or an external href
// to a rasterizer: only our own geometry, known colours and escaped text.
const fs = require('node:fs');
const F = require('./ink-format');
const media = require('./ink-media');
const { createHash } = require('node:crypto');
const { fingerprint } = require('./ink-drawing');
const { Resvg, initWasm } = require('./runtime/node_modules/@resvg/resvg-wasm');
let ready, font;
function boxOf(b) {
  return [Math.floor(b.x0), Math.floor(b.y0), Math.ceil(b.x1) - Math.floor(b.x0), Math.ceil(b.y1) - Math.floor(b.y0)];
}
function bounds(box) {
  if (!Array.isArray(box) || box.length !== 4 || !box.every(Number.isFinite) || box[2] < 0.1 || box[3] < 0.1)
    throw new Error('Box is [left,top,width,height] in note units.');
  const [x0, y0, w, h] = box;
  return { x0, y0, x1: x0 + w, y1: y0 + h };
}
function overlaps(a, b, pad = 0) {
  return a.x0 <= b.x1 + pad && a.y0 <= b.y1 + pad && a.x1 >= b.x0 - pad && a.y1 >= b.y0 - pad;
}
function numbers(indices) {
  const parts = [];
  for (let i = 0; i < indices.length; i++) {
    const first = indices[i];
    while (indices[i + 1] === indices[i] + 1) i++;
    parts.push(first === indices[i] ? String(first + 1) : `${first + 1}-${indices[i] + 1}`);
  }
  return parts.join(',');
}
function parseNumbers(range, count) {
  const indices = new Set();
  let size = 0;
  for (const s of String(range).split(',')) {
    if (!/^\d+(-\d+)?$/.test(s.trim())) throw new Error('Use stroke numbers like 3,6-12.');
    const [a, b = a] = s.split('-').map(Number);
    if (a < 1 || b < a || b > count || (size += b - a + 1) > 8192)
      throw new Error('Invalid or too large stroke selection.');
    for (let i = a; i <= b; i++) indices.add(i - 1);
  }
  return [...indices].sort((a, b) => a - b);
}
function ticket(note, page, indices) {
  const ids = indices.map((i) => fingerprint(note.pages[page].strokes[i], page));
  const hash = createHash('sha256')
    .update(JSON.stringify([note.created, page, ids]))
    .digest('hex')
    .slice(0, 24);
  return `${page + 1}:${numbers(indices)}:${hash}`;
}
function resolveTicket(note, page, token) {
  const indexes = parseNumbers(String(token).split(':')[1], note.pages[page].strokes.length);
  if (ticket(note, page, indexes) !== token) throw new Error('Selection changed. View or select again.');
  return indexes.map((i) => fingerprint(note.pages[page].strokes[i], page));
}
function groupsFor(lines) {
  const groups = [];
  let prev;
  for (const { s, i, b } of lines) {
    let g = groups.at(-1);
    const gap = s.t0 - (prev?.s.t0 || 0);
    if (!g || prev.i + 1 !== i || gap < 0 || gap > 4000 || (gap !== 1 && !overlaps(g.b, b, 32))) {
      g = { b: { ...b }, indices: [] };
      groups.push(g);
    }
    g.indices.push(i);
    for (const k of ['x0', 'y0']) g.b[k] = Math.min(g.b[k], b[k]);
    for (const k of ['x1', 'y1']) g.b[k] = Math.max(g.b[k], b[k]);
    prev = { s, i };
  }
  return groups;
}
function select(note, page, args, sha) {
  const strokes = note.pages[page].strokes;
  let indices;
  if (args.strokes) {
    if (args.revision !== sha) throw new Error('Use the revision from a fresh ink_view for numbered strokes.');
    indices = parseNumbers(args.strokes, strokes.length);
  } else {
    const r = bounds(args.box);
    indices = [];
    strokes.forEach((s, i) => {
      const b = F.bounds(s);
      if (b.x0 >= r.x0 && b.x1 <= r.x1 && b.y0 >= r.y0 && b.y1 <= r.y1) indices.push(i);
    });
  }
  if (!indices.length || indices.length > 8192) throw new Error('Select between 1 and 8192 whole strokes.');
  return indices;
}
function esc(s) {
  return String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}
async function picture(note, page, { box, selected, labels = false, lineMarkers = null, maxPx = 1200 } = {}) {
  const p = note.pages[page];
  if (!p) throw new Error('No such page.');
  const extent = F.contentBounds(p);
  const area =
    box ||
    (extent && note.layout === 'canvas'
      ? boxOf({ x0: extent.x0 - 28, y0: extent.y0 - 28, x1: extent.x1 + 28, y1: extent.y1 + 28 })
      : [0, 0, F.PAGE_W, F.PAGE_H]);
  const viewport = bounds(area),
    [x, y, width, height] = area;
  const scale = Math.min(6, Math.max(400, Math.min(2000, Number(maxPx) || 1200)) / Math.max(width, height)),
    w = Math.max(1, Math.round(width * scale)),
    h = Math.max(1, Math.round(height * scale));
  const lines = p.strokes.map((s, i) => ({ s, i, b: F.bounds(s) })).filter(({ b, s }) => overlaps(viewport, b, F.strokePad(s)));
  const groups = labels ? groupsFor(lines) : [];
  const info = {
    page: page + 1,
    pages: note.pages.length,
    layout: note.layout,
    box: area,
    units: '[left,top,width,height], y down',
    strokes: p.strokes.length,
    visible: lines.length,
  };
  if (p.extra.length) info.omitted = 'Non-pen SVG extras not rendered; preserved in the file.';
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="${area.join(' ')}"><rect x="${x}" y="${y}" width="${width}" height="${height}" fill="white"/>`,
  ];
  for (const block of p.texts)
    block.lines.forEach((l, i) =>
      svg.push(
        `<text font-size="${block.size}" x="${block.x}" y="${block.y + i * block.lh}" fill="#1d1f21">${esc(l.s)}</text>`
      )
    );
  const highlight = selected && new Set(selected);
  let points = 0, renderedBytes = 0;
  for (const { s, i } of lines) {
    points += s.pts.length / 3;
    if (points > 350000) throw new Error('Too much visible ink for a preview. Use a smaller box.');
    const c = highlight
      ? highlight.has(i)
        ? '#bd243e'
        : '#afb5bd'
      : /^#[0-9a-f]{6}$/i.test(s.color)
        ? s.color
        : '#1d1f21';
    const ink = media.svg(s, !highlight && !s.color && s.pen==='highlighter' ? '#f4c430' : c,
      { detail: scale < .55 || scale*s.w < 1.25 ? 0 : 1 });
    renderedBytes += ink.length;
    if (renderedBytes > 24*1024*1024) throw new Error('Too much detailed ink to render. Use a smaller box.');
    svg.push(ink);
  }
  if (labels) {
    info.groups = [];
    for (const { indices, b } of groups.slice(0, 64)) {
      const id = indices[0] + 1,
        size = 14 / scale,
        left = Math.max(x, b.x0),
        top = Math.max(y, b.y0 - size * 1.35);
      svg.push(
        `<rect x="${b.x0}" y="${b.y0}" width="${b.x1 - b.x0}" height="${b.y1 - b.y0}" fill="none" stroke="#24748b" stroke-dasharray="${size * 0.25} ${size * 0.25}" stroke-width="${1 / scale}"/><rect x="${left}" y="${top}" width="${size * (0.66 * String(id).length + 0.5)}" height="${size * 1.3}" fill="#145570"/><text fill="white" x="${left + size * 0.2}" y="${top + size}" font-size="${size}">${id}</text>`
      );
      info.groups.push({ strokes: numbers(indices), box: boxOf(b), selection: ticket(note, page, indices) });
    }
    if (groups.length > 64) info.unlabelled = groups.length - 64;
  }
  if (Array.isArray(lineMarkers) && lineMarkers.length) {
    // Unobtrusive margin line markers (L1, L2, ...) for handwriting OCR/VLM line mapping.
    const size = Math.max(11, Math.min(18, 13 / scale));
    for (const m of lineMarkers.slice(0, 64)) {
      if (!m || !m.box || !m.id) continue;
      const b = m.box;
      const tagW = size * (0.64 * String(m.id).length + 0.55);
      const tagH = size * 1.25;
      const left = Math.max(x + 2 / scale, b.x0 - tagW - 4 / scale);
      const top = Math.max(y + 2 / scale, Math.min(y + height - tagH - 2 / scale, b.y0 + Math.max(0, (b.y1 - b.y0 - tagH) * 0.45)));
      svg.push(
        `<rect x="${b.x0}" y="${b.y0}" width="${Math.max(1, b.x1 - b.x0)}" height="${Math.max(1, b.y1 - b.y0)}" fill="none" stroke="#24748b" stroke-opacity="0.32" stroke-dasharray="${size * 0.3} ${size * 0.3}" stroke-width="${0.9 / scale}"/>` +
        `<rect x="${left}" y="${top}" width="${tagW}" height="${tagH}" rx="${size * 0.2}" fill="#145570" fill-opacity="0.9"/>` +
        `<text fill="white" x="${left + size * 0.24}" y="${top + size * 0.96}" font-size="${size}">${esc(m.id)}</text>`
      );
    }
  }
  if (selected) Object.assign(info, { selection: ticket(note, page, selected), selected: numbers(selected) });
  svg.push('</svg>');
  // Bundled static resources only. WASM has no filesystem or network access.
  // hub-own: bundled resvg WASM binary shipped with Chattering
  ready ??= initWasm(fs.readFileSync(require.resolve('./runtime/node_modules/@resvg/resvg-wasm/index_bg.wasm')));
  await ready;
  // hub-own: bundled static LiberationSans font shipped with Chattering
  font ??= fs.readFileSync(require.resolve('./vendor/pdfjs/6.3.289/web/standard_fonts/LiberationSans-Regular.ttf'));
  const renderer = new Resvg(svg.join(''), { font: { fontBuffers: [font], defaultFontFamily: 'Liberation Sans' } });
  let rendered;
  try {
    rendered = renderer.render();
    return { info, image: Buffer.from(rendered.asPng()).toString('base64') };
  } finally {
    rendered?.free();
    renderer.free();
  }
}
module.exports = { picture, select, resolveTicket, ticket, numbers };
