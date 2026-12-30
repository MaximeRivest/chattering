'use strict';
// One finished edit to one ink page. The same set operations run on the
// screens and on the SVG at save time. Never splice XML as shared text:
// even two pens adding to an empty page must make just one pen layer.
(function (root, make) {
  if (typeof module === 'object' && module.exports) module.exports = make(require('./ink-format.js'));
  else root.InkChanges = make(root.InkFormat);
})(typeof self !== 'undefined' ? self : this, function (F) {
  // Strokes and text blocks are immutable. Only an editor's arrays mutate;
  // snapshots and the ordered copy share the points, not those arrays.
  const copyPage = p => ({ ...p, strokes: p.strokes.slice(), texts: p.texts.slice(), text: p.text || '', semantics: p.semantics ? JSON.parse(JSON.stringify(p.semantics)) : null });
  const copy = note => ({ ...note, pages: note.pages.map(copyPage) });
  const MAX_PAGE = 4095;

  // A disk catch-up reconstructs JS objects. Retain the handles of matching
  // marks so a local undo still knows which line to remove after reconnect.
  function reuse(note, previous) {
    const pages = note.pages.map((p, i) => {
      const old = previous.pages[i];
      if (!old) return p;
      const strokes = new Map(old.strokes.map(s => [F.strokeKey(s, i), s]));
      const texts = new Map(old.texts.map(b => [F.textKey(b, i), b]));
      return { ...p,
        strokes: p.strokes.map(s => {
          const a = strokes.get(F.strokeKey(s, i));
          if (!a || a === s || a.color !== s.color || a.pen !== s.pen || Math.round(a.w * 10) !== Math.round(s.w * 10)) return s;
          if (JSON.stringify(a.brush) !== JSON.stringify(s.brush) || JSON.stringify(a.samples) !== JSON.stringify(s.samples)) return s;
          return a.pts.every((n, k) => k % 3 === 2 ? Math.round(n * 9) === Math.round(s.pts[k] * 9) : Math.round(n * 10) === Math.round(s.pts[k] * 10)) ? a : s;
        }),
        texts: p.texts.map(b => {
          const a = texts.get(F.textKey(b, i));
          return a && a.size === b.size && a.lh === b.lh && a.t0 === b.t0 && JSON.stringify(a.lines) === JSON.stringify(b.lines) ? a : b;
        }),
      };
    });
    return { ...note, pages };
  }

  function difference(a, b, key, page, out, remove, add) {
    let i = 0;
    while (i < a.length && a[i] === b[i]) i++;
    if (i === a.length && i === b.length) return;
    // The common case: one new line at the end. No keys for the old lines.
    if (i === a.length) { out[add] = b.slice(i).map(value => ({ value })); return; }
    const was = new Set(a.slice(i).map(x => key(x, page)));
    const now = new Set(b.slice(i).map(x => key(x, page)));
    for (const k of was) if (!now.has(k)) (out[remove] ||= []).push(k);
    for (; i < b.length; i++) {
      if (was.has(key(b[i], page))) continue;
      // Undoing an erase puts the line back under the same later lines.
      (out[add] ||= []).push({ value: b[i], ...(i < b.length - 1 ? { at: i } : {}) });
    }
  }
  function diff(before, after, page = 0) {
    const a = before.pages[page] || F.blankPage(), b = after.pages[page] || F.blankPage();
    const d = { page };
    if (before.paper !== after.paper) d.paper = after.paper;
    if (before.title !== after.title) d.title = after.title;
    if ((before.layout || F.DEFAULT_LAYOUT) !== (after.layout || F.DEFAULT_LAYOUT)) d.layout = after.layout || F.DEFAULT_LAYOUT;
    if ((a.text || '') !== (b.text || '')) d.text = b.text || '';
    if (JSON.stringify(a.semantics || null) !== JSON.stringify(b.semantics || null)) d.semantics = b.semantics || null;
    difference(a.strokes, b.strokes, F.strokeKey, page, d, 'remove', 'add');
    difference(a.texts, b.texts, F.textKey, page, d, 'cut', 'put');
    return Object.keys(d).length > 1 ? d : null;
  }

  // On long pages, building the same thousands of stroke keys on each
  // pen lift is the expensive part. Cache by immutable mark and page.
  const keys = new WeakMap();
  function markKey(mark, page) {
    let hit = keys.get(mark);
    if (!hit || hit.page !== page) {
      hit = { page, key: mark.pts ? F.strokeKey(mark, page) : F.textKey(mark, page) };
      keys.set(mark, hit);
    }
    return hit.key;
  }
  function patch(list, page, remove, add) {
    if (remove?.length) {
      const gone = new Set(remove);
      list = list.filter(s => !gone.has(markKey(s, page)));
    }
    if (add?.length) {
      const have = add.length === 1 ? null : new Set(list.map(s => markKey(s, page)));
      if (!remove?.length) list = list.slice();
      for (const { value, at } of add) {
        const k = markKey(value, page);
        if (have ? have.has(k) : list.some(s => markKey(s, page) === k)) continue;
        have?.add(k);
        if (at == null) list.push(value); else list.splice(Math.min(at, list.length), 0, value);
      }
    }
    return list;
  }
  function apply(note, d) {
    const pages = note.pages.slice(), i = d.page;
    while (pages.length <= i) pages.push(F.blankPage());
    const p = pages[i];
    pages[i] = {
      ...p,
      strokes: patch(p.strokes, i, d.remove, d.add),
      texts: patch(p.texts, i, d.cut, d.put),
      ...('text' in d ? { text: d.text } : {}),
      ...('semantics' in d ? { semantics: d.semantics } : {}),
    };
    return { ...note, pages, paper: d.paper ?? note.paper, title: d.title ?? note.title, layout: d.layout ?? note.layout };
  }

  // No arbitrary trees, canvas state or markup arrive over the live wire.
  // Bound both the wire size (at the transport) and work to render a page.
  function check(ok) { if (!ok) throw Object.assign(new Error('Invalid ink edit'), { status: 400 }); }
  const number = x => Number.isFinite(x) && Math.abs(x) <= 10000000;
  const time = x => Number.isFinite(x) && Math.abs(x) <= Number.MAX_SAFE_INTEGER;
  function stroke(s) {
    check(s && Array.isArray(s.pts) && s.pts.length >= 3 && s.pts.length % 3 === 0 && s.pts.length <= 3 * 32000);
    check(s.pts.every((n, i) => i % 3 === 2 ? Number.isFinite(n) && n >= 0 && n <= 1 : number(n)));
    check(number(s.w) && s.w > 0 && time(s.t0) && time(s.dur) && typeof s.color === 'string' && s.color.length <= 128);
    check(!s.pen || (typeof s.pen === 'string' && /^[a-z][a-z0-9-]{0,23}$/.test(s.pen) && !Object.hasOwn(Object.prototype, s.pen)));
    check(s.samples == null || F.validSamples(s.samples));
    check(s.brush == null || F.validBrush(s.brush));
    return { pts: s.pts, w: s.w, t0: s.t0, dur: s.dur, color: s.color, ...(s.pen ? { pen: s.pen } : {}),
      ...(s.samples ? { samples: s.samples } : {}), ...(s.brush ? { brush: s.brush } : {}) };
  }
  function block(b) {
    check(b && typeof b.id === 'string' && b.id.length > 0 && b.id.length <= 200 && time(b.t0));
    check([b.x, b.y, b.w, b.size, b.lh].every(number) && b.w >= 20 && b.size > 0 && b.lh >= 4);
    check(Array.isArray(b.lines) && b.lines.length && b.lines.length <= 10000);
    const lines = b.lines.map(l => { check(l && typeof l.s === 'string'); return { s: l.s, soft: !!l.soft }; });
    lines[0].soft = false;
    const text = F.textOfLines(lines);
    check(text === b.text);
    return { id: b.id, x: b.x, y: b.y, w: b.w, size: b.size, lh: b.lh, t0: b.t0, lines, text };
  }
  function validate(d) {
    check(d && Number.isInteger(d.page) && d.page >= 0 && d.page <= MAX_PAGE);
    const out = { page: d.page };
    if (d.paper != null) { check(F.PAPERS.includes(d.paper)); out.paper = d.paper; }
    if (d.title != null) { check(typeof d.title === 'string' && d.title.length <= 200); out.title = d.title; }
    if (d.layout != null) { check(F.LAYOUTS.includes(d.layout)); out.layout = d.layout; }
    if ('text' in d) { check(typeof d.text === 'string' && d.text.length <= 256 * 1024); out.text = d.text; }
    if ('semantics' in d) { check(d.semantics === null || F.validSemantics(d.semantics)); out.semantics = d.semantics; }
    for (const k of ['remove', 'cut', 'add', 'put']) {
      if (d[k] == null) continue;
      check(Array.isArray(d[k]) && d[k].length && d[k].length <= 32000);
      out[k] = d[k].map(x => {
        if (k === 'remove' || k === 'cut') { check(typeof x === 'string' && x.startsWith(d.page + '|')); return x; }
        check(x && (x.at == null || (Number.isSafeInteger(x.at) && x.at >= 0)));
        return { value: k === 'add' ? stroke(x.value) : block(x.value), ...(x.at != null ? { at: x.at } : {}) };
      });
    }
    check(Object.keys(out).length > 1);
    return out;
  }
  return { copy, copyPage, diff, apply, validate, reuse, stroke };
});
