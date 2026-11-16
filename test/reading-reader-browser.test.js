'use strict';
// The full-screen reader in a real browser (design/113): an article cut
// into pages of the screen, turned by a tap; the place kept by its first
// word, so another screen opens on it; a pen line kept by the word it was
// drawn at, still on that word after the lines are cut elsewhere; the
// highlighter over words becoming a highlight of those words; the eraser
// and undo; a paper walked in pieces, its pen lines in the page's units,
// its highlights with their places, the marked copy written with real PDF
// annotations; and the computer's page, which shows that copy and leads to
// the reader.
const test = require('node:test');
const assert = require('node:assert/strict');
const { chromiumAvailable } = require('./helpers/chromium.js');
const { viewerBrowser, samplePDF } = require('./helpers/viewer-browser.js');

test('Reader: pages for the screen, the pen on words and on a paper, the marked copy', { timeout: 240000 }, async t => {
  if (!chromiumAvailable()) return t.skip('chromium is not installed');
  const b = await viewerBrowser(t, { env: { CHATTERING_PAPERS_API: 'http://127.0.0.1:9/none' } });
  const { evaluate: ev, until } = b;
  const api = async (p, opts = {}) => { const r = await fetch(b.base + p, { ...opts, headers: { ...b.auth, ...(opts.headers || {}) } }); return r.json(); };
  const item = async id => api('/api/reading/item?id=' + encodeURIComponent(id));
  const wait = async (fn, what) => { for (let i = 0; i < 120; i++) { const v = await fn(); if (v) return v; await new Promise(r => setTimeout(r, 100)); } assert.fail('never: ' + what); };
  const device = async (width, height, dpr = 2.625) => { await b.command('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: dpr, mobile: true }); await b.command('Emulation.setTouchEmulationEnabled', { enabled: true }); };
  const tap = async (x, y) => { await b.command('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] }); await b.command('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }); };
  // The pen (or a finger with a tool in hand) drawing through these points of the stage.
  const draw = (pts, type = 'pen') => ev(`(() => { const st = document.querySelector('.rr-stage'), r = st.getBoundingClientRect(), pts = ${JSON.stringify(pts)};
    const mk = (t, [x, y]) => st.dispatchEvent(new PointerEvent(t, { pointerType: '${type}', pointerId: 7, clientX: r.left + x, clientY: r.top + y, pressure: 0.5, buttons: 1, bubbles: true, cancelable: true }));
    mk('pointerdown', pts[0]); for (const p of pts.slice(1)) mk('pointermove', p); mk('pointerup', pts[pts.length - 1]); return true; })()`);
  const line = (x0, y0, x1, y1, n = 12) => Array.from({ length: n + 1 }, (_, i) => [x0 + (x1 - x0) * i / n, y0 + (y1 - y0) * i / n]);
  const V = 'ReadingReader.current.view';
  const ready = `window.ReadingReader && ReadingReader.current && ${V} && ${V}.ready`;
  // Where the character at `o` of the article's text is on screen.
  const charRect = o => ev(`JSON.stringify((() => { const idx = ReadingUI.kit.textIndex(document.querySelector('.rr .rl-article-body')); let n = idx.nodes[0];
    for (const x of idx.nodes) { if (x.start <= ${o}) n = x; else break; } const r = document.createRange(); r.setStart(n.node, ${o} - n.start); r.setEnd(n.node, ${o} - n.start + 1);
    const c = r.getClientRects()[0]; return { x: c.left, y: c.top, w: innerWidth }; })())`).then(JSON.parse);
  // The pen's corner: its tools open from it.
  const tool = async name => { if (await ev(`document.querySelector('.rr-pen-more').hidden`)) await ev(`document.querySelector('.rr-pen-b').click()`); await ev(`document.querySelector('.rr-pen-more [data-t="${name}"]').click()`); };

  const para = i => `<p>Paragraph ${i} begins here. ${'Careful reading takes time and a quiet place, and a pencil within reach. '.repeat(7)}</p>`;
  const art = await api('/api/reading/save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
    url: 'https://blog.example.com/slow-reading', savedFrom: 'test',
    article: { title: 'On slow reading', byline: 'Ada Lovelace', content: '<h2>One</h2>' + Array.from({ length: 40 }, (_, i) => (i === 20 ? '<h2>Two</h2>' : '') + para(i + 1)).join('') + '<p>The <b>last line</b> of the post.</p>', textContent: 'x '.repeat(3000) },
  }) });
  const pdf = await api('/api/reading/upload?title=lorenz_1963.pdf', { method: 'PUT', headers: { 'Content-Type': 'application/pdf' }, body: samplePDF() });
  await until(`!document.querySelector('dialog.bg-ask')`, 'the first-run question stayed');

  // ---- a phone: the article takes the screen, in pages ----
  await device(475, 751);
  await ev(`location.hash = '#reading=${encodeURIComponent(art.item.id)}'`);
  await until(ready, 'the reader opens by itself on a phone');
  const pages = await ev(`${V}.pages`);
  assert.ok(pages > 8, 'the article is cut into pages: ' + pages);
  assert.equal(await ev(`document.querySelector('.rr-foot-r').textContent`), `1 / ${pages}`);
  assert.equal(await ev(`getComputedStyle(document.querySelector('.rr')).position`), 'fixed');
  // Nothing of a page shows on the next: every line box is inside the screen or wholly outside it.
  assert.equal(await ev(`[...document.querySelectorAll('.rr .rl-article-body p')].every(p => [...p.getClientRects()].every(r => (r.left >= -1 && r.right <= innerWidth + 1) || r.right <= 1 || r.left >= innerWidth - 1))`), true, 'no column is cut by the screen');
  // A tap on the right turns the page; on the left, back; in the middle, the tools.
  await tap(430, 400);
  await until(`${V}.page === 1`, 'a tap on the right turns the page');
  await tap(430, 400); await tap(430, 400);
  await until(`${V}.page === 3`, 'and again');
  await tap(40, 400);
  await until(`${V}.page === 2`, 'a tap on the left turns back');
  await new Promise(r => setTimeout(r, 300));
  await b.screenshot('reader-article-phone.png');
  const sides = JSON.parse(await ev(`JSON.stringify((() => { let l = 1e9, r = 0; for (const p of document.querySelectorAll('.rr .rl-article-body p')) for (const c of p.getClientRects()) if (c.right > 0 && c.left < innerWidth) { l = Math.min(l, c.left); r = Math.max(r, c.right); } return [l, innerWidth - r]; })())`));
  assert.ok(sides[0] >= 26 && sides[1] >= 26, 'white beside the words: ' + JSON.stringify(sides));
  await ev(`document.querySelector('.rr-stage').dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'touch', pointerId: 4, clientX: 237, clientY: 745, bubbles: true })), document.querySelector('.rr-stage').dispatchEvent(new PointerEvent('pointerup', { pointerType: 'touch', pointerId: 4, clientX: 237, clientY: 745, bubbles: true }))`);
  await until(`document.querySelectorAll('.rr-over .rr-toc button').length === 2`, 'the article\u2019s headings as its contents');
  await ev(`document.querySelectorAll('.rr-over .rr-toc button')[1].click()`);
  await until(`document.querySelector('.rr-over').hidden && ${V}.page > 5 && !document.querySelector('.rr-backpill').hidden`, 'a heading leads to its screen');
  assert.match(await ev(`document.querySelector('.rr-backpill').textContent`), /back to screen 3/);
  await ev(`document.querySelector('.rr-backpill').click()`);
  await until(`${V}.page === 2`, 'and back to where the reader was');
  const place = await wait(async () => { const p = (await item(art.item.id)).item.place; return p && p.offset > 0 ? p : null; }, 'the place is kept by its first word');
  assert.equal((await item(art.item.id)).item.state, 'reading');

  // ---- without a stylus: one tap in the corner takes the pen, one more puts it down ----
  assert.equal(await ev(`ReadingReader.current.tool + '|' + document.querySelector('.rr-pen-more').hidden`), 'read|true');
  await ev(`document.querySelector('.rr-pen-b').click()`);
  assert.equal(await ev(`ReadingReader.current.tool + '|' + document.querySelector('.rr-pen-more').hidden + '|' + document.querySelector('.rr').dataset.finger`), 'pen|false|1', 'the finger draws, the other tools are beside it');
  // With the pen in hand, a fingertip that rolls a little on a side is still a tap: the page turns, nothing is drawn.
  await draw([[430, 400], [433, 404], [436, 407]], 'touch');
  await until(`${V}.page === 3`, 'a tap turns the page with the pen in hand');
  await draw([[40, 400], [42, 403]], 'touch');
  await until(`${V}.page === 2`, 'and back');
  assert.equal((await item(art.item.id)).ink.length, 0, 'a tap draws nothing');
  await ev(`document.querySelector('.rr-pen-b').click()`);
  assert.equal(await ev(`ReadingReader.current.tool + '|' + document.querySelector('.rr-pen-more').hidden`), 'read|true', 'put down: back to turning pages');
  // ---- the pen writes on the page; the line is kept by its word ----
  // The k-th full line of text on the screen.
  const lineBox = k => ev(`JSON.stringify((() => { const out = []; for (const p of document.querySelectorAll('.rr .rl-article-body p')) { const g = document.createRange(); g.selectNodeContents(p); for (const r of g.getClientRects()) if (r.left >= 0 && r.right <= innerWidth && r.top > 40 && r.width > 300) out.push({ x: r.left, y: r.top, h: r.height, fs: parseFloat(getComputedStyle(p).fontSize) }); }
    return out.sort((a, b) => a.y - b.y)[${k}]; })())`).then(JSON.parse);
  const p2 = await lineBox(2);
  await draw(line(p2.x + 20, p2.y + p2.h - 2, p2.x + 150, p2.y + p2.h + 1));
  const inked = await wait(async () => { const d = await item(art.item.id); return d.ink.length === 1 ? d.ink[0] : null; }, 'the pen line is kept');
  assert.ok(Number.isInteger(inked.o) && inked.q.length > 5 && !inked.page, JSON.stringify({ o: inked.o, q: inked.q }));
  assert.equal(await ev(`ReadingReader.current.visible.length`), 1);
  const before = await charRect(inked.o), drawn = JSON.parse(await ev(`JSON.stringify(ReadingReader.current.visible[0].pts.slice(0, 2))`));
  assert.ok(Math.abs(drawn[0] - (p2.x + 20)) < 2 && Math.abs(drawn[1] - (p2.y + p2.h - 2)) < 2, 'the line is where it was drawn');
  const rel = [(drawn[0] - before.x) / p2.fs, (drawn[1] - before.y) / p2.fs];

  // ---- the highlighter over words highlights those words ----
  const p3 = await lineBox(7);
  await tool('hl');
  await draw(line(p3.x + 30, p3.y + p3.h / 2, p3.x + 170, p3.y + p3.h / 2));
  const marked = await wait(async () => { const d = await item(art.item.id); return d.marks.article.length === 1 ? d.marks.article[0] : null; }, 'the highlighter made a highlight');
  assert.match(marked.quote, /^\S.*\S$/, 'whole words: ' + JSON.stringify(marked.quote));
  assert.ok(marked.quote.length > 6 && marked.quote.length < 40, marked.quote);
  await until(`[...document.querySelectorAll('.rr mark.rl-mark')].map(m => m.textContent).join('') === ${JSON.stringify(marked.quote)}`, 'the words are marked on the page');
  assert.equal((await item(art.item.id)).ink.length, 1, 'no drawing was kept for it');
  // Words selected (a long press): the same bar as ever offers to highlight them.
  const l12 = await lineBox(12);
  await ev(`(() => { const a = document.caretRangeFromPoint(${l12.x + 60}, ${l12.y + l12.h / 2}), z = document.caretRangeFromPoint(${l12.x + 200}, ${l12.y + l12.h / 2});
    const r = document.createRange(); r.setStart(a.startContainer, a.startOffset); r.setEnd(z.startContainer, z.startOffset); const s = getSelection(); s.removeAllRanges(); s.addRange(r); return true; })()`);
  await until(`document.querySelector('.rl-selbar [data-s="mark"]')`, 'the bar on the selected words');
  await ev(`document.querySelector('.rl-selbar [data-s="mark"]').click()`);
  await wait(async () => (await item(art.item.id)).marks.article.length === 2, 'the selected words are highlighted');
  await until(`document.querySelectorAll('.rr mark.rl-mark').length >= 2 && ${V}.ready`, 'and marked on the page');
  assert.equal(await ev(`${V}.pages`), pages, 'a mark moves no line: the pages are the same');

  // ---- the eraser takes the pen line; undo brings it back ----
  await tool('erase');
  await draw(line(p2.x + 80, p2.y + p2.h - 20, p2.x + 80, p2.y + p2.h + 20, 8));
  await wait(async () => (await item(art.item.id)).ink.length === 0, 'the eraser took the line');
  await tool('undo');
  await wait(async () => (await item(art.item.id)).ink.length === 1, 'undo brought it back');
  await tool('pen');

  // ---- the app's fast pen (the e-ink tablet): the app draws the line and hands it over ----
  await ev(`(() => { const calls = window.__ink = []; const f = n => (...a) => { calls.push([n, ...a]); };
    window.ChatteringInk = { setRegion: f('region'), setHoles: f('holes'), setEnabled: f('enabled'), setErase: f('erase'), setWidth: f('width'), setPen: f('pen'), setPixelRatio: f('ratio'), strokeDrawn: f('drawn'), clearLive: f('clear'), fastNib: () => true };
    dispatchEvent(new Event('resize')); return true; })()`);
  await until(`window.__ink.some(c => c[0] === 'enabled' && c[1] === true)`, 'the app is given the pen over the page');
  assert.deepEqual(await ev(`window.__ink.find(c => c[0] === 'region').slice(1)`), [0, 0, 475, 751], 'the whole screen is the pen’s');
  assert.equal(await ev(`window.__ink.filter(c => c[0] === 'pen').pop()[1]`), 'fineliner');
  const l9 = await lineBox(9);
  await ev(`fileInkAcceptPacked(${JSON.stringify(line(l9.x + 40, l9.y + l9.h + 1, l9.x + 140, l9.y + l9.h + 2).map(([x, y], i) => [x.toFixed(1), y.toFixed(1), 0.6, i * 12].join(',')).join(' '))}, false, 'fineliner')`);
  await wait(async () => (await item(art.item.id)).ink.length === 2, 'the app’s line is kept like the page’s');
  await until(`window.__ink.some(c => c[0] === 'drawn')`, 'the app is told the page has drawn it');
  // The pen touching and leaving is a tap: it turns the page like a finger.
  const was = await ev(`${V}.page`);
  await ev(`fileInkAcceptPacked('440,400,0.5,0 440.5,400,0.5,40', false, 'fineliner')`);
  await until(`${V}.page === ${was} + 1`, 'a tap of the pen turns the page');
  assert.equal((await item(art.item.id)).ink.length, 2, 'and draws nothing');
  await ev(`ReadingReader.key('prev')`);
  await ev(`delete window.ChatteringInk`);

  // ---- another screen (unfolded, on its side): two pages, the same place, the line on its word ----
  await device(932, 704);
  await until(`${V}.per === 2`, 'two pages side by side');
  const there = await charRect(place.offset);
  assert.ok(there.x >= 0 && there.x < there.w, 'the word the reader was at is on screen: ' + JSON.stringify(there));
  const mine = `ReadingReader.current.visible.find(v => v.s.id === ${JSON.stringify(inked.id)})`;
  for (let i = 0; i < 6 && !(await ev(`!!${mine}`)); i++) { await ev(`ReadingReader.key('next')`); await new Promise(r => setTimeout(r, 250)); }
  assert.equal(await ev(`!!${mine}`), true, 'the pen line is on the page of its word');
  const after = await charRect(inked.o), now = JSON.parse(await ev(`JSON.stringify(${mine}.pts.slice(0, 2))`));
  const fs2 = await ev(`parseFloat(getComputedStyle(document.querySelector('.rr .rl-article-body p')).fontSize)`);
  assert.ok(Math.abs((now[0] - after.x) / fs2 - rel[0]) < 0.06 && Math.abs((now[1] - after.y) / fs2 - rel[1]) < 0.06, 'the line followed its word: ' + JSON.stringify({ rel, now, after }));
  await b.screenshot('reader-article-two-up.png');
  // Back closes the reader, to the list.
  assert.equal(await ev(`chatteringBack()`), true);
  await until(`!ReadingReader.isOpen() && document.querySelector('.rl-list')`, 'Back closes the reader, to the list');

  // ---- a paper: its own page, the pen in its units, a highlight with its place ----
  await device(475, 751);
  await ev(`location.hash = '#reading=${encodeURIComponent(pdf.item.id)}'`);
  await until(ready + ` && ${V}.textEl`, 'the paper opens in the reader');
  assert.equal(await ev(`${V}.label()`), 'p. 1 / 3');
  assert.equal(await ev(`!!document.querySelector('iframe.rl-pdf')`), false, 'the other viewer is not loaded under it');
  const span = JSON.parse(await ev(`JSON.stringify((() => { const r = [...${V}.textEl.querySelectorAll('span')].find(s => /apricot/.test(s.textContent)).getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height, z: ${V}.z, tx: ${V}.tx, ty: ${V}.ty }; })())`));
  assert.ok(span.w > 300 && span.w <= 475, 'the page is cut to what is printed and fills the width: ' + JSON.stringify(span));
  await draw(line(span.x + 10, span.y + span.h + 30, span.x + 200, span.y + span.h + 40));
  const penned = await wait(async () => { const d = await item(pdf.item.id); return d.ink.length === 1 ? d.ink[0] : null; }, 'the pen line on the paper');
  assert.equal(penned.page, 1);
  assert.ok(Math.abs(penned.pts[0] - (span.x + 10 - span.tx) / span.z) < 1 && Math.abs(penned.pts[1] - (span.y + span.h + 30 - span.ty) / span.z) < 1, 'in the page\u2019s own units');
  await tool('hl');
  await draw(line(span.x + span.w * 0.52, span.y + span.h / 2, span.x + span.w - 4, span.y + span.h / 2));
  const hl = await wait(async () => { const d = await item(pdf.item.id); return (d.marks.pdf.list || []).find(m => m.rects); }, 'the highlight on the paper');
  assert.match(hl.text, /searchable apricot$/);
  assert.equal(hl.page, 1);
  assert.ok(hl.rects.length === 1 && hl.rects[0][1] > 70 && hl.rects[0][3] < 112, 'where the words are on the page: ' + JSON.stringify(hl.rects));
  await until(`document.querySelectorAll('.rr-hl i').length === 1`, 'drawn on the page');
  // A tap on it: its note.
  await tool('pen');
  await tap(span.x + span.w * 0.8, span.y + span.h / 2);
  await until(`document.querySelector('.rl-pop-mark .rl-note')`, 'the highlight\u2019s menu');
  await ev(`(() => { const ta = document.querySelector('.rl-pop-mark .rl-note'); ta.value = 'a fruit'; ta.dispatchEvent(new Event('input')); ta.blur(); return true; })()`);
  await wait(async () => (await item(pdf.item.id)).marks.pdf.list.some(m => m.note === 'a fruit'), 'the note on the highlight');
  await ev(`ReadingUI.kit.closePopover()`);
  await b.screenshot('reader-paper-phone.png');
  // The marked copy: the same paper with real annotations, written from the marks.
  const res = await fetch(b.base + '/api/reading/file?id=' + encodeURIComponent(pdf.item.id) + '&name=paper.marked.pdf', { headers: b.auth });
  assert.equal(res.status, 200);
  const bytes = Buffer.from(await res.arrayBuffer()).toString('latin1');
  assert.ok(bytes.startsWith('%PDF-') && /\/Subtype\s*\/Highlight/.test(bytes) && /\/Subtype\s*\/Ink/.test(bytes), 'a highlight and a pen line, as PDF annotations');
  const got = await item(pdf.item.id);
  assert.equal(got.item.files.marked, true);
  assert.ok(got.item.marks >= 2);
  // The overview: every page small with its marks, a tap goes there, and the way back stays at hand.
  await tool('pen');
  await tap(237, 375);
  await until(`document.querySelector('.rr').dataset.chrome === '1'`, 'the tools');
  await ev(`document.querySelector('.rr-top [data-b="over"]').click()`);
  await until(`document.querySelectorAll('.rr-over .rr-thumb.rr-thumb-on').length === 3`, 'the pages at a glance');
  assert.equal(await ev(`document.querySelector('.rr-thumb[aria-current]').dataset.n`), '1');
  assert.match(await ev(`document.querySelector('.rr-thumb[data-n="1"] span').textContent`), /1\s*▮1/, 'the page that carries a highlight says so');
  assert.deepEqual(JSON.parse(await ev(`JSON.stringify([...document.querySelectorAll('.rr-over-tabs button')].map(b => b.textContent))`)), ['Pages', 'Marks 1']);
  await ev(`document.querySelector('.rr-thumb[data-n="3"]').click()`);
  await until(`${V}.n === 3 && document.querySelector('.rr-over').hidden`, 'a tap on a small page goes there');
  assert.equal(await ev(`document.querySelector('.rr-backpill').hidden ? '' : document.querySelector('.rr-backpill').textContent`), '↩ back to p. 1');
  assert.equal(await ev(`document.querySelector('.rr-prog i').style.width`), '100%');
  await ev(`document.querySelector('.rr-backpill').click()`);
  await until(`${V}.n === 1 && document.querySelector('.rr-backpill').hidden`, 'and back');
  // The marks, listed in the overview: a tap goes to the mark.
  await ev(`ReadingReader.key('next')`);
  await until(`${V}.n === 2`, 'page 2');
  await ev(`document.querySelector('.rr-stage').dispatchEvent(new PointerEvent('pointerdown', { pointerType: 'touch', pointerId: 4, clientX: 237, clientY: 745, bubbles: true })), document.querySelector('.rr-stage').dispatchEvent(new PointerEvent('pointerup', { pointerType: 'touch', pointerId: 4, clientX: 237, clientY: 745, bubbles: true }))`);
  await until(`!document.querySelector('.rr-over').hidden`, 'a tap on the line at the foot opens the overview');
  await ev(`document.querySelector('.rr-over [data-tab="marks"]').click()`);
  await ev(`document.querySelector('.rr-over .rr-marks li').click()`);
  await until(`${V}.n === 1 && document.querySelectorAll('.rr-hl i').length === 1`, 'a mark in the list leads to it');
  // White around the print: the words do not touch the edge of the screen.
  const edge = JSON.parse(await ev(`JSON.stringify((() => { const r = [...${V}.textEl.querySelectorAll('span')].find(s => /apricot/.test(s.textContent)).getBoundingClientRect(); return [r.left, innerWidth - r.right, r.top]; })())`));
  assert.ok(edge[0] >= 15 && edge[1] >= 15 && edge[2] >= 16, 'margins: ' + JSON.stringify(edge));
  // The next page; the place is the page and the height on it.
  await ev(`ReadingReader.key('next')`);
  await until(`${V}.n === 2`, 'the next page');
  await wait(async () => { const p = (await item(pdf.item.id)).item.place; return p && p.page === 2 && p.pages === 3 && p.top != null; }, 'the place on the paper');
  await ev(`ReadingReader.close()`);

  // ---- a computer: the page shows the marked copy, and leads to the reader ----
  await b.size(1440, 1000);
  await ev(`location.hash = '#reading'`);
  await until(`document.querySelector('.rl-list')`, 'the list');
  await ev(`location.hash = '#reading=${encodeURIComponent(pdf.item.id)}'`);
  await until(`document.querySelector('iframe.rl-pdf')`, 'the PDF viewer on a computer');
  const src = await ev(`document.querySelector('iframe.rl-pdf').src`);
  assert.ok(/paper\.marked\.pdf/.test(decodeURIComponent(src)) && !/[?&]mark=/.test(src), src);
  assert.equal(await ev(`ReadingReader.isOpen()`), false, 'not full screen by itself on a computer');
  await ev(`document.querySelector('.rl-item-head [data-a="full"]').click()`);
  await until(ready, 'the reader, asked for');
  await until(`document.querySelectorAll('.rr-hl i').length === 0 && ${V}.n === 2`, 'it opens where the phone left it');
  await b.command('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 });
  await until(`${V}.n === 1 && document.querySelectorAll('.rr-hl i').length === 1`, 'the arrow keys turn; the highlight is there');
  await b.screenshot('reader-paper-computer.png');
  await b.command('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await until(`!ReadingReader.isOpen() && document.querySelector('iframe.rl-pdf')`, 'Escape closes it, back to the page');
  assert.deepEqual(b.exceptions, []);
});
