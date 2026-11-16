'use strict';
// reading-export.js — a paper with its reader's marks, as a PDF (design/113).
//
// The marks a person makes while reading (highlights on the words, the
// pen's lines) are kept beside the paper as small records (marks.json,
// ink.json): every device draws them from there, and two devices marking
// at once add up. This writes them into a copy of the paper as real PDF
// annotations (Highlight, Ink), so any PDF reader shows them and a person
// can take the marked paper anywhere. The copy is made again from the
// paper as saved each time: nothing is ever stacked on an older copy.
//
// pdf.js does the writing (the same pinned build the page reads with), in
// Node: it only parses and writes here, never draws.
const path = require('path');
const ROOT = path.join(__dirname, 'vendor', 'pdfjs', '6.3.289');
const COLOR = { yellow: [255, 226, 80], green: [142, 224, 142], pink: [255, 163, 207], blue: [143, 210, 255] };

let libPromise = null;
function pdfjs() {
  // The build says what a browser has that Node lacks (it would draw with
  // them) while it loads: nothing here draws, so that is not said again.
  libPromise ||= (async () => {
    const log = console.log, warn = console.warn;
    console.log = console.warn = () => {};
    try {
      const lib = await import(require('url').pathToFileURL(path.join(ROOT, 'build', 'pdf.mjs')).href);
      lib.GlobalWorkerOptions.workerSrc = path.join(ROOT, 'build', 'pdf.worker.mjs');
      return lib;
    } finally { console.log = log; console.warn = warn; }
  })();
  return libPromise;
}

const hex = c => { const m = /^#([0-9a-f]{6})$/i.exec(String(c || '')); return m ? [0, 2, 4].map(i => parseInt(m[1].slice(i, i + 2), 16)) : null; };

/**
 * bytes: the paper as saved. marks: marks.json's pdf.list (those with
 * rects are drawn). strokes: ink.json's lines with a page. → the bytes of
 * the marked copy, or null when there is nothing to draw.
 */
async function markedPdf(bytes, marks = [], strokes = []) {
  const highlights = marks.filter(m => m && Array.isArray(m.rects) && m.rects.length);
  const lines = strokes.filter(s => s && s.page && Array.isArray(s.pts) && s.pts.length >= 3);
  if (!highlights.length && !lines.length) return null;
  const lib = await pdfjs();
  const task = lib.getDocument({ data: new Uint8Array(bytes), isEvalSupported: false, enableXfa: false, useSystemFonts: false, verbosity: 0,
    standardFontDataUrl: path.join(ROOT, 'web', 'standard_fonts') + path.sep });
  const doc = await task.promise;
  try {
    const store = doc.annotationStorage;
    const views = new Map();
    const viewOf = async n => { if (!views.has(n)) views.set(n, n >= 1 && n <= doc.numPages ? (await doc.getPage(n)).getViewport({ scale: 1 }) : null); return views.get(n); };
    let k = 0;
    // pdf.js writes what it finds under its own editors' names.
    const put = value => store.setValue('pdfjs_internal_editor_' + (k++), value);
    const boxOf = xy => { let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity; for (let i = 0; i < xy.length; i += 2) { x0 = Math.min(x0, xy[i]); x1 = Math.max(x1, xy[i]); y0 = Math.min(y0, xy[i + 1]); y1 = Math.max(y1, xy[i + 1]); } return [x0, y0, x1, y1]; };
    for (const m of highlights) {
      const vp = await viewOf(m.page);
      if (!vp) continue;
      const quads = [], outlines = [], all = [];
      for (const [x0, y0, x1, y1] of m.rects) {
        // The page's own space: its origin, its rotation, y upwards.
        const [ax, ay] = vp.convertToPdfPoint(x0, y0), [bx, by] = vp.convertToPdfPoint(x1, y1);
        const l = Math.min(ax, bx), r = Math.max(ax, bx), b = Math.min(ay, by), t = Math.max(ay, by);
        quads.push(l, t, r, t, l, b, r, b);
        outlines.push([l, b, r, b, r, t, l, t]);
        all.push(l, b, r, t);
      }
      put({ annotationType: 9, color: COLOR[m.color] || COLOR.yellow, opacity: 1, thickness: 12, quadPoints: new Float32Array(quads), outlines,
        pageIndex: m.page - 1, rect: boxOf(all), rotation: 0, structTreeParentId: null, user: 'Chattering' });
    }
    for (const s of lines) {
      const vp = await viewOf(s.page);
      if (!vp) continue;
      const xy = [];
      for (let i = 0; i < s.pts.length; i += 3) xy.push(...vp.convertToPdfPoint(s.pts[i], s.pts[i + 1]));
      if (xy.length === 2) xy.push(xy[0] + 0.1, xy[1]);
      // One straight piece per point: the worker's own form of a line.
      const line = [NaN, NaN, NaN, NaN, xy[0], xy[1]];
      for (let i = 2; i < xy.length; i += 2) line.push(NaN, NaN, NaN, NaN, xy[i], xy[i + 1]);
      const wide = s.pen === 'highlighter';
      const w = Math.max(0.3, Number(s.w) || 1);
      const [x0, y0, x1, y1] = boxOf(xy);
      put({ annotationType: 15, color: hex(s.color) || (wide ? COLOR.yellow : [0, 0, 0]), thickness: w, opacity: wide ? 0.4 : 1,
        paths: { lines: [new Float32Array(line)], points: [new Float32Array(xy)] },
        pageIndex: s.page - 1, rect: [x0 - w, y0 - w, x1 + w, y1 + w], rotation: 0, structTreeParentId: null, user: 'Chattering' });
    }
    if (!k) return null;
    return Buffer.from(await doc.saveDocument());
  } finally { try { await task.destroy(); } catch {} }
}

module.exports = { markedPdf };
