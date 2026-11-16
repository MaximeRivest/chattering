'use strict';
// The reading list in a real browser (design/111): the list, an article
// read with its highlights (selecting words offers a highlight), where the
// reader is kept for every device, a paper in the PDF viewer, the same item
// beside a conversation, and the list on a phone.
const test = require('node:test');
const assert = require('node:assert/strict');
const { chromiumAvailable } = require('./helpers/chromium.js');
const { viewerBrowser, samplePDF } = require('./helpers/viewer-browser.js');

test('Reading: the list, an article with highlights, a paper with marks, beside', { timeout: 180000 }, async t => {
  if (!chromiumAvailable()) return t.skip('chromium is not installed');
  const b = await viewerBrowser(t, { env: { CHATTERING_PAPERS_API: 'http://127.0.0.1:9/none' } });
  const { evaluate: ev, until } = b;
  const api = async (p, opts = {}) => { const r = await fetch(b.base + p, { ...opts, headers: { ...b.auth, ...(opts.headers || {}) } }); return r.json(); };
  const para = i => `<p>Paragraph ${i}: ${'Careful reading takes time and a quiet place. '.repeat(12)}</p>`;
  const art = await api('/api/reading/save', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
    url: 'https://blog.example.com/slow-reading', savedFrom: 'test',
    article: { title: 'On slow reading', byline: 'Ada Lovelace', content: Array.from({ length: 30 }, (_, i) => para(i + 1)).join('') + '<p>The <b>last line</b> of the post.</p>', textContent: 'x '.repeat(3000) },
    selection: 'Paragraph 2: Careful reading takes time',
  }) });
  assert.ok(art.item, JSON.stringify(art));
  const pdfOut = await api('/api/reading/upload?title=lorenz_1963.pdf', { method: 'PUT', headers: { 'Content-Type': 'application/pdf' }, body: samplePDF() });
  assert.equal(pdfOut.item.kind, 'pdf');

  // ---- the list ----
  await until(`!document.querySelector('dialog.bg-ask')`, 'the first-run question stayed');
  await ev(`location.hash = '#reading'`);
  await until(`viewKind === 'reading' && document.querySelectorAll('.rl-row').length === 2`, 'the list shows both');
  assert.equal(await ev(`document.querySelector('.rl-tabs [aria-selected="true"]').dataset.tab`), 'todo');
  assert.match(await ev(`document.querySelector('.rl-row[data-id="${art.item.id}"]').textContent`), /On slow reading[\s\S]*Ada Lovelace[\s\S]*1 mark/);
  assert.equal(await ev(`document.body.classList.contains('reading-page')`), true);
  await b.screenshot('reading-list.png');

  // ---- an article: reading type, the selection saved with it as a highlight ----
  await ev(`document.querySelector('.rl-row[data-id="${art.item.id}"] .rl-row-main').click()`);
  await until(`document.querySelector('.rl-article-body p') && document.querySelectorAll('mark.rl-mark').length >= 1`, 'the article and its highlight');
  assert.match(await ev(`document.querySelector('mark.rl-mark').textContent`), /Careful reading/);
  // Selecting words offers what to do with them; Highlight keeps them.
  await ev(`(() => {
    const p = [...document.querySelectorAll('.rl-article-body p')].find(p => p.textContent.includes('last line'));
    const b = p.querySelector('b'); const r = document.createRange(); r.selectNodeContents(b);
    const s = getSelection(); s.removeAllRanges(); s.addRange(r);
    p.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })); return true; })()`);
  await until(`document.querySelector('.rl-selbar')`, 'the selection bar');
  await b.screenshot('reading-selection.png');
  await ev(`document.querySelector('.rl-selbar [data-s="mark"]').click()`);
  await until(`[...document.querySelectorAll('mark.rl-mark')].some(m => m.textContent === 'last line')`, 'the new highlight on the words');
  const after = await api('/api/reading/item?id=' + encodeURIComponent(art.item.id));
  assert.equal(after.marks.article.length, 2);
  // A note on it, from its menu.
  await ev(`[...document.querySelectorAll('mark.rl-mark')].find(m => m.textContent === 'last line').click()`);
  await until(`document.querySelector('.rl-pop-mark .rl-note')`, 'the mark\u2019s menu');
  await ev(`(() => { const ta = document.querySelector('.rl-pop-mark .rl-note'); ta.value = 'ends well'; ta.dispatchEvent(new Event('input')); ta.blur(); return true; })()`);
  for (let i = 0; i < 60; i++) { const d = await api('/api/reading/item?id=' + encodeURIComponent(art.item.id)); if (d.marks.article.some(m => m.note === 'ends well')) break; await new Promise(r => setTimeout(r, 100)); }
  assert.ok((await api('/api/reading/item?id=' + encodeURIComponent(art.item.id))).marks.article.some(m => m.note === 'ends well'), 'the note was saved');
  await ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  // The marks, listed.
  await ev(`document.querySelector('.rl-item-head [data-a="marks"]').click()`);
  await until(`!document.querySelector('.rl-marks').hidden && document.querySelectorAll('.rl-marks-list li').length === 2`, 'the marks listed');
  await b.screenshot('reading-article.png');
  // Where the reader is: kept a moment after scrolling stops.
  await ev(`(() => { const s = document.querySelector('.rl-scroll'); s.scrollTop = (s.scrollHeight - s.clientHeight) / 2; return true; })()`);
  let place = null;
  for (let i = 0; i < 60 && !(place && place.fraction > 0.3); i++) { await new Promise(r => setTimeout(r, 100)); place = (await api('/api/reading/item?id=' + encodeURIComponent(art.item.id))).item.place; }
  assert.ok(place && place.fraction > 0.3 && place.fraction < 0.7, JSON.stringify(place));
  assert.equal((await api('/api/reading/item?id=' + encodeURIComponent(art.item.id))).item.state, 'reading', 'opened: begun');
  // Opened again: it lands where it was left.
  await ev(`location.hash = '#reading'`);
  await until(`document.querySelectorAll('.rl-row').length === 2`, 'back to the list');
  await ev(`location.hash = '#reading=${encodeURIComponent(art.item.id)}'`);
  await until(`(() => { const s = document.querySelector('.rl-scroll'); return s && s.scrollTop > (s.scrollHeight - s.clientHeight) * 0.3; })()`, 'it opens where it was left');

  // ---- a paper: the PDF viewer shows it; marking is the full-screen reader's (design/113,
  // test/reading-reader-browser.test.js) ----
  await ev(`location.hash = '#reading=${encodeURIComponent(pdfOut.item.id)}'`);
  await until(`document.querySelector('iframe.rl-pdf')`, 'the PDF reader');
  // The reader is of this site: its window is reached from the page.
  const W = `document.querySelector('iframe.rl-pdf').contentWindow`;
  await until(`${W}.PDFViewerApplication && ${W}.PDFViewerApplication.pdfDocument && ${W}.PDFViewerApplication.pdfViewer.pagesCount === 3`, 'the paper loaded');
  assert.equal(await ev(`${W}.PDFViewerApplication.pdfViewer.annotationEditorMode`), -1, 'this viewer only shows');
  assert.ok(await ev(`!!document.querySelector('.rl-item-head [data-a="full"]')`), 'the way to the reader that marks');
  // Where the reader is: the page, kept a moment after it changes.
  await ev(`${W}.PDFViewerApplication.page = 2`);
  let item = null;
  for (let i = 0; i < 100 && !(item && item.place && item.place.page === 2); i++) { await new Promise(r => setTimeout(r, 150)); item = (await api('/api/reading/item?id=' + encodeURIComponent(pdfOut.item.id))).item; }
  assert.equal(item.place.page, 2);
  assert.equal(item.place.pages, 3);
  await b.screenshot('reading-pdf.png');

  // ---- beside a conversation ----
  await ev(`open('pi:fixture/media.jsonl')`);
  await until(`viewKind === 'conversation'`, 'the conversation');
  await ev(`Beside.open({ kind: 'reading', id: ${JSON.stringify(art.item.id)}, title: 'On slow reading' }, { origin: 'middle' })`);
  await until(`Artifacts.state()?.kind === 'reading' && document.querySelector('#artifactPane .rl-item-beside .rl-article-body p')`, 'the article beside the conversation');
  await b.screenshot('reading-beside.png');

  // ---- a phone ----
  await b.size(390, 800, true);
  await ev(`location.hash = '#reading'`);
  await until(`document.querySelectorAll('.rl-row').length === 2`, 'the list on a phone');
  await b.screenshot('reading-phone.png');
  assert.deepEqual(b.exceptions, []);
});
