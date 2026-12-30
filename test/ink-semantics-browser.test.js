'use strict';
// Browser E2E for Step 2 (Semantic Ink Reading + Search) and Step 3a (Reversible
// Handwriting Tidy with live compare bar & undo) in real headless Chromium.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const F = require('../ink-format.js');
const { viewerBrowser } = require('./helpers/viewer-browser');

test('ink semantics & tidy: browser tidy + compare + undo, read page + live persist + line select + convert to typed + search', { timeout: 180000 }, async t => {
  // Local mock OCR bridge receiving real Resvg PNG bytes from /api/ink/read.
  let ocrCalls = 0;
  let lastPngBytes = 0;
  const ocrServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const buf = Buffer.concat(chunks);
      ocrCalls++;
      lastPngBytes = buf.length;
      if (!buf.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) {
        res.writeHead(400);
        return res.end('not png');
      }
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Hello quantum world\nBuild neat notes');
    });
  });
  await new Promise(resolve => ocrServer.listen(0, '127.0.0.1', resolve));
  t.after(() => ocrServer.close());
  const ocrUrl = `http://127.0.0.1:${ocrServer.address().port}/recognize`;

  const b = await viewerBrowser(t, { env: { CHATTERING_INK_OCR_URL: ocrUrl } });
  const { evaluate: run, until, command } = b;
  const readDisk = file => F.parse(fs.readFileSync(file, 'utf8'));

  await until(`typeof InkNotes !== 'undefined' && typeof InkSemantics !== 'undefined' && typeof InkBeautify !== 'undefined'`);
  const file = await run(`InkNotes.create('', { layout: 'pages' })`);
  await until(`!!document.querySelector('.ink-view .ink-page') && $('docStatus').textContent === 'Saved'`);

  const pen = async (points) => {
    const ev = (type, x, y, buttons) => command('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons, clickCount: 1, pointerType: 'pen', force: 0.5 });
    await command('Input.dispatchMouseEvent', { type: 'mouseMoved', x: points[0][0], y: points[0][1], pointerType: 'pen' });
    await ev('mousePressed', points[0][0], points[0][1], 1);
    for (const [x, y] of points.slice(1)) await ev('mouseMoved', x, y, 1);
    await ev('mouseReleased', points.at(-1)[0], points.at(-1)[1], 0);
  };

  const box = await run(`(() => { const r = document.querySelector('.ink-page').getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; })()`);
  const at = (fx, fy) => [box.x + box.w * fx, box.y + box.h * fy];
  const wave = (fx0, fy0, fw, slope) => Array.from({ length: 28 }, (_, i) => {
    const f = i / 27;
    return at(fx0 + f * fw, fy0 + f * slope - 0.018 * Math.abs(Math.sin(f * Math.PI * 5)));
  });

  // Write two noticeably sloped cursive-like lines (2 words per line).
  await pen(wave(0.14, 0.16, 0.22, 0.035));
  await pen(wave(0.42, 0.20, 0.22, 0.035));
  await pen(wave(0.14, 0.28, 0.22, 0.030));
  await pen(wave(0.42, 0.315, 0.22, 0.030));
  await until(`InkNotes.current.note.pages[0].strokes.length === 4 && $('docStatus').textContent === 'Saved'`, 'four strokes written');

  const origPts = readDisk(file).pages[0].strokes.map(s => s.pts.slice(0, 6));

  // ---- Step 3a: Page Menu -> Tidy handwriting -> Preset switch -> Original compare -> Undo ----
  await run(`$('inkPageBtn').click()`);
  await until(`!$('inkPageMenu').hidden`);
  await run(`$('inkTidyPage').click()`);
  await until(`!document.querySelector('.ink-tidy-bar').hidden && $('docStatus').textContent === 'Saved'`, 'tidy bar open and saved');

  const balancedPts = readDisk(file).pages[0].strokes.map(s => s.pts.slice(0, 6));
  assert.notDeepEqual(balancedPts, origPts, 'tidy moved sloped strokes');

  // Switch preset to Crisp (recomputed cleanly from originals) then toggle Original compare.
  await run(`document.querySelector('.ink-tidy-bar [data-tidy="crisp"]').click()`);
  await until(`document.querySelector('.ink-tidy-bar [data-tidy="crisp"]').getAttribute('aria-pressed') === 'true' && $('docStatus').textContent === 'Saved'`);
  await run(`document.querySelector('.ink-tidy-bar [data-tidy="compare"]').click()`);
  assert.equal(await run(`document.querySelector('.ink-tidy-bar [data-tidy="compare"]').getAttribute('aria-pressed')`), 'true');

  // Click Undo on tidy bar -> exact original strokes restored on disk!
  await run(`document.querySelector('.ink-tidy-bar [data-tidy="undo"]').click()`);
  await until(`document.querySelector('.ink-tidy-bar').hidden && $('docStatus').textContent === 'Saved'`);
  const undonePts = readDisk(file).pages[0].strokes.map(s => s.pts.slice(0, 6));
  assert.deepEqual(undonePts, origPts, 'tidy undo restored exact original strokes');

  // ---- Step 2: Page Menu -> Read handwriting -> Persist -> Click Line -> Convert to Typed -> Search ----
  await run(`$('inkPageBtn').click()`);
  await until(`!$('inkPageMenu').hidden`);
  await run(`$('inkReadPage').click()`);
  await until(`!document.querySelector('.ink-sem-panel').hidden && $('inkSemBadge').textContent === 'Up to date'`, 'semantic panel shows recognized lines');

  assert.equal(ocrCalls, 1, 'called OCR endpoint once');
  assert.ok(lastPngBytes > 500, 'sent rendered PNG bytes: ' + lastPngBytes);

  // Persisted to .ink.svg on disk (<desc data-ink-text="1"> + <metadata data-ink-semantics="1">).
  const diskAfterRead = readDisk(file);
  assert.equal(diskAfterRead.pages[0].text, 'Hello quantum world\nBuild neat notes');
  assert.equal(diskAfterRead.pages[0].semantics.lines.length, 2);
  assert.equal(diskAfterRead.pages[0].semantics.lines[0].text, 'Hello quantum world');
  assert.equal(diskAfterRead.pages[0].semantics.lines[1].text, 'Build neat notes');

  // Clicking line L1 in the semantic panel selects & highlights its exact strokes on canvas.
  await run(`document.querySelectorAll('.ink-sem-line')[0].click()`);
  await until(`InkNotes.current.sel && InkNotes.current.sel.list.length === 2`, 'L1 strokes selected');
  assert.equal(await run(`!!document.querySelector('.ink-sel-bar [data-sel="tidy"]') && !!document.querySelector('.ink-sel-bar [data-sel="read"]')`), true, 'lasso bar has Tidy and Read');

  // Search API finds the recognized handwritten note!
  const searchOut = await run(`fetch('/api/search?q=quantum').then(r => r.json())`);
  assert.ok((searchOut.groups || []).some(g => g.kind === 'ink'), 'Chattering search indexed recognized handwriting');

  // Convert handwriting to native typed text block, then Undo restores the handwriting!
  await run(`[...document.querySelectorAll('.ink-sem-foot button')].find(b => b.textContent === 'To typed text').click()`);
  await until(`InkNotes.current.note.pages[0].strokes.length === 0 && InkNotes.current.note.pages[0].texts.length === 1 && $('docStatus').textContent === 'Saved'`, 'converted to typed text');
  assert.match(readDisk(file).pages[0].texts[0].text, /Hello quantum world/);

  await run(`$('inkUndo').click()`);
  await until(`InkNotes.current.note.pages[0].strokes.length === 4 && InkNotes.current.note.pages[0].texts.length === 0 && $('docStatus').textContent === 'Saved'`, 'undo restored handwriting');

  assert.deepEqual(b.exceptions, []);
});
