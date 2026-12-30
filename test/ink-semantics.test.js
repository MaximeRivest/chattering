'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const F = require('../ink-format.js');
const C = require('../ink-changes.js');
const S = require('../ink-semantics.js');
const R = require('../ink-reader.js');
const inkTools = require('../ink-tools.js');
const { createInkLive } = require('../ink-live.js');
const { openSearchIndex } = require('../searchindex.js');
const singleTurn = require('../harness/single-turn.js');

function cursiveWave(x0, yBase, width, xH, waves = 6, { slope = 0, slant = 0, t0 = 1000, dur = 400, w = 2.6, pen = '' } = {}) {
  const pts = [];
  const steps = waves * 12;
  for (let i = 0; i <= steps; i++) {
    const f = i / steps;
    const xBase = x0 + f * width;
    const wave = 0.5 * (1 - Math.cos(f * waves * Math.PI * 2)); // 0 at bottom (baseline), 1 at top (x-height)
    const h = wave * xH;
    const y = yBase + slope * (xBase - x0) - h;
    const x = xBase + h * Math.tan(slant);
    pts.push(x, y, 0.5);
  }
  return { pts, w, t0, dur, color: '', ...(pen ? { pen } : {}) };
}

test('ink-semantics analyzes real notes cleanly: cursive words vs synthetic diagrams vs noise', () => {
  const noteWhat = F.parse(fs.readFileSync(path.join(__dirname, '..', 'documents/notes/2026-12-28-1045.ink.svg'), 'utf8'));
  const aWhat = S.analyzePage(noteWhat.pages[0], { pageIndex: 0 });
  assert.equal(aWhat.lines.length, 1);
  assert.equal(aWhat.lines[0].words.length, 4, 'What / is / your / name');
  assert.equal(aWhat.noiseCount, 3, 'three stray dots filtered as noise');
  assert.equal(aWhat.drawingCount, 0);
  assert.ok(aWhat.lines[0].geom.yBase > 30 && aWhat.lines[0].geom.yBase < 48, 'baseline ignores deep y descender: ' + aWhat.lines[0].geom.yBase);

  const noteDiag = F.parse(fs.readFileSync(path.join(__dirname, '..', 'documents/notes/2026-12-27-1616.ink.svg'), 'utf8'));
  const aDiag = S.analyzePage(noteDiag.pages[0], { pageIndex: 0 });
  assert.ok(aDiag.drawingCount >= 61, 'synthetic diagram batch classified as drawing: ' + aDiag.drawingCount);
  assert.equal(aDiag.lines.length, 1, 'only genuine handwritten strokes form writing lines');
});

test('ink-semantics groups sloped multi-line handwriting, binds diacritics, skips highlights, and orders columns', () => {
  const strokes = [
    // Column 1, Line 1 (sloped +5 deg) with two words + an i-dot above word 1
    cursiveWave(50, 120, 80, 18, 4, { slope: 0.09, t0: 1000 }),
    { pts: [75, 92, 0.5, 76.5, 92.5, 0.5], w: 2.6, t0: 1500, dur: 40, color: '' }, // i-dot
    cursiveWave(155, 130, 90, 18, 5, { slope: 0.09, t0: 1900 }),
    // Column 1, Line 2
    cursiveWave(52, 180, 140, 18, 7, { slope: 0.08, t0: 3000 }),
    // Highlighter swipe over Line 1
    { pts: [45, 114, 0.5, 250, 132, 0.5], w: 22, t0: 4000, dur: 200, color: '', pen: 'highlighter' },
    // Column 2 (far right side-by-side column), Line 1
    cursiveWave(560, 125, 110, 18, 5, { slope: 0, t0: 5000 }),
    // Column 2, Line 2
    cursiveWave(562, 182, 110, 18, 5, { slope: 0, t0: 6000 }),
  ];
  const a = S.analyzeStrokes(strokes, { pageIndex: 0 });
  assert.equal(a.highlightCount, 1);
  assert.equal(a.blocks.length, 2, 'two side-by-side columns');
  assert.equal(a.lines.length, 4);
  assert.equal(a.lines[0].words.length, 2, 'diacritic attached to word 1 instead of making a new line');
  assert.ok(a.lines[0].box.x0 < 100 && a.lines[1].box.x0 < 100, 'left column read first');
  assert.ok(a.lines[2].box.x0 > 500 && a.lines[3].box.x0 > 500, 'right column read second');
});

test('ink-format, ink-changes, and ink-live persist and sync page.text and page.semantics cleanly', async () => {
  const note = F.empty({ title: 'Meeting', layout: 'canvas' });
  const s1 = cursiveWave(40, 100, 90, 18, 5, { t0: 1000 });
  note.pages[0].strokes.push(s1);

  // Without semantics: serialization stays clean (no metadata tag).
  const plainSvg = F.serialize(note);
  assert.ok(!/data-ink-semantics/.test(plainSvg));

  // Build and attach semantics.
  const analysis = S.analyzePage(note.pages[0], { pageIndex: 0 });
  const { plainText, semantics } = S.buildSemantics(analysis, {
    lines: [{ id: 'L1', text: 'Ship semantic ink', kind: 'todo', confidence: 0.96 }],
    text: '- [ ] Ship semantic ink',
    todos: ['Ship semantic ink'],
  }, { engine: 'pi', model: 'openai-codex/gpt-6.3-astra', updatedAt: 1700000000000 });

  // Sync via ink-changes diff/validate/apply.
  const after = C.copy(note);
  after.pages[0].text = plainText;
  after.pages[0].semantics = semantics;
  const delta = C.validate(C.diff(note, after, 0));
  assert.equal(delta.text, '- [ ] Ship semantic ink');
  assert.equal(delta.semantics.v, 1);

  const applied = C.apply(F.parse(plainSvg), delta);
  const savedSvg = F.serialize(applied);
  assert.match(savedSvg, /<desc data-ink-text="1">- \[ \] Ship semantic ink<\/desc>/);
  assert.match(savedSvg, /<metadata data-ink-semantics="1">/);

  const reparsed = F.parse(savedSvg);
  assert.equal(reparsed.pages[0].text, '- [ ] Ship semantic ink');
  assert.equal(reparsed.pages[0].semantics.lines[0].text, 'Ship semantic ink');
  assert.equal(S.isFresh(reparsed.pages[0], 0), true);
  assert.equal(F.serialize(reparsed), savedSvg, 'exact round-trip');

  // Adding a new stroke marks persisted semantics stale.
  reparsed.pages[0].strokes.push(cursiveWave(40, 160, 80, 18, 4, { t0: 2000 }));
  assert.equal(S.isFresh(reparsed.pages[0], 0), false);

  // inkLive.updatePageMeta persists atomically and broadcasts delta without clobbering strokes.
  let diskText = plainSvg;
  const shaOf = t => createHash('sha256').update(t).digest('hex');
  const live = createInkLive({ quietMs: 60000 });
  const peer = {
    path: '/note.ink.svg', key: 'k', person: 'maxime', writable: true,
    check() {},
    read: async () => ({ text: diskText, sha: shaOf(diskText) }),
    write: async (next, expected) => {
      if (expected !== shaOf(diskText)) throw new Error('changed on disk');
      diskText = next;
      return { sha: shaOf(diskText) };
    },
  };
  const updated = await live.updatePageMeta(peer, 0, { text: plainText, semantics });
  assert.equal(updated.note.pages[0].text, '- [ ] Ship semantic ink');
  assert.equal(F.parse(diskText).pages[0].semantics.todos[0], 'Ship semantic ink');
});

test('ink-reader parses fenced JSON and plain OCR, and ink_view exposes semantic reading + selection tickets', async () => {
  const note = F.empty({ layout: 'canvas' });
  note.pages[0].strokes.push(
    cursiveWave(40, 100, 100, 18, 5, { t0: 1000 }),
    cursiveWave(40, 160, 120, 18, 6, { t0: 2000 })
  );

  let seenPng = '';
  const readOut = await R.readNotePage(note, 0, {
    recognize: async ({ imageBase64, mimeType }) => {
      seenPng = imageBase64;
      assert.equal(mimeType, 'image/png');
      return {
        engine: 'test-vlm',
        model: 'test/vision-1',
        raw: '```json\n{"lines":[{"id":"L1","text":"Buy milk","kind":"todo"},{"id":"L2","text":"Call Lilly","kind":"todo"}],"text":"- [ ] Buy milk\\n- [ ] Call Lilly","todos":["Buy milk","Call Lilly"]}\n```',
      };
    },
  });
  assert.ok(Buffer.from(seenPng, 'base64').subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])), 'valid PNG sent');
  assert.equal(readOut.text, '- [ ] Buy milk\n- [ ] Call Lilly');
  assert.equal(readOut.semantics.lines.length, 2);
  assert.equal(readOut.semantics.lines[0].text, 'Buy milk');
  assert.equal(readOut.semantics.lines[1].text, 'Call Lilly');

  // Plain-text fallback (e.g. local OCR bridge) maps lines cleanly too.
  const plainOut = await R.readNotePage(note, 0, {
    recognize: async () => ({ engine: 'ocr-http', model: 'local', raw: 'Buy milk\nCall Lilly' }),
  });
  assert.equal(plainOut.semantics.lines[0].text, 'Buy milk');
  assert.equal(plainOut.semantics.lines[1].text, 'Call Lilly');

  // Persist into note and verify ink_view returns `reading` with exact selection tickets.
  note.pages[0].text = readOut.text;
  note.pages[0].semantics = readOut.semantics;
  const svg = F.serialize(note);
  const sha = createHash('sha256').update(svg).digest('hex');
  const toolRes = await inkTools.execute('ink_view', { path: 'test.ink.svg' }, {
    cwd: '/tmp',
    access: 'read',
    post: async () => ({ text: svg, sha }),
  });
  assert.ok(toolRes.details.reading, 'ink_view surfaces reading metadata');
  assert.equal(toolRes.details.reading.fresh, true);
  assert.equal(toolRes.details.reading.text, '- [ ] Buy milk\n- [ ] Call Lilly');
  assert.equal(toolRes.details.reading.lines.length, 2);
  assert.match(toolRes.details.reading.lines[0].selection, /^1:1:[0-9a-f]{24}$/);
});

test('searchindex indexes and searches recognized handwritten notes with per-owner scope', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-ink-search-'));
  try {
    const idx = openSearchIndex(path.join(tmp, 'search.db'));
    const added = idx.putInkNote('maxime', '/home/maxime/notes/chattering/notes/2026-12-28.ink.svg', {
      title: 'Workshop list',
      text: 'Measure maple dovetail jig and order brass router bushings.',
      project: 'woodshop',
      updatedAt: Date.now(),
    });
    assert.equal(added, true);
    const hits = idx.search('dovetail');
    assert.equal(hits.groups.length, 1);
    assert.equal(hits.groups[0].kind, 'ink');
    assert.equal(hits.groups[0].file, 'ink/maxime//home/maxime/notes/chattering/notes/2026-12-28.ink.svg');
    idx.removeInkNote('maxime', '/home/maxime/notes/chattering/notes/2026-12-28.ink.svg');
    assert.equal(idx.search('dovetail').groups.length, 0);
    idx.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('single-turn passes inline images cleanly to pi, claude, and codex and rejects agy cleanly', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-st-img-'));
  const homeDir = path.join(tmp, 'home');
  fs.mkdirSync(homeDir, { recursive: true });
  const env = { ...process.env, HOME: homeDir, XDG_CACHE_HOME: path.join(tmp, 'cache') };
  const tinyPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]).toString('base64');

  const mkBin = (name, code) => {
    const file = path.join(tmp, name);
    fs.writeFileSync(file, '#!/usr/bin/env node\n' + code, { mode: 0o755 });
    return file;
  };
  const wait = async id => {
    for (let i = 0; i < 200; i++) {
      const s = singleTurn.read(id, 0);
      if (s.done) return s;
      await new Promise(r => setTimeout(r, 20));
    }
    throw new Error('timeout');
  };

  try {
    // Pi: receives @<image-file> on argv pointing to real PNG bytes.
    const fakePi = mkBin('fake-pi', `
      const fs = require('fs');
      const imgArg = process.argv.find(a => a.startsWith('@'));
      const ok = imgArg && fs.readFileSync(imgArg.slice(1))[0] === 0x89;
      process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: ok ? 'PI_IMG_OK' : 'NO_IMG' } }) + '\\n');
    `);
    const piRun = await singleTurn.start({ harness: 'pi', bin: fakePi, env, model: 'test-v', system: 'sys', input: 'read', images: [{ mimeType: 'image/png', data: tinyPng }] });
    const piRes = await wait(piRun.id);
    assert.equal(piRes.message.content[0].text, 'PI_IMG_OK');

    // Claude: receives base64 image block in stream-json stdin.
    const fakeClaude = mkBin('fake-claude', `
      let s = '';
      process.stdin.on('data', d => s += d);
      process.stdin.on('end', () => {
        const msg = JSON.parse(s.trim());
        const img = msg.message.content.find(c => c.type === 'image');
        const ok = img && img.source.media_type === 'image/png' && img.source.data.length > 0;
        process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: ok ? 'CLAUDE_IMG_OK' : 'NO_IMG' }) + '\\n');
      });
    `);
    const clRun = await singleTurn.start({ harness: 'claude', bin: fakeClaude, env, model: 'claude-sonnet', system: 'sys', input: 'read', images: [{ mimeType: 'image/png', data: tinyPng }] });
    const clRes = await wait(clRun.id);
    assert.equal(clRes.message.content[0].text, 'CLAUDE_IMG_OK');

    // Codex: receives --image <file> pointing to real PNG bytes.
    const fakeCodex = mkBin('fake-codex', `
      const fs = require('fs');
      const i = process.argv.indexOf('--image');
      const ok = i > 0 && fs.readFileSync(process.argv[i + 1])[0] === 0x89;
      process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: '1', type: 'agent_message', text: ok ? 'CODEX_IMG_OK' : 'NO_IMG' } }) + '\\n');
    `);
    const cxRun = await singleTurn.start({ harness: 'codex', bin: fakeCodex, env, model: 'gpt-5', system: 'sys', input: 'read', images: [{ mimeType: 'image/png', data: tinyPng }] });
    const cxRes = await wait(cxRun.id);
    assert.equal(cxRes.message.content[0].text, 'CODEX_IMG_OK');

    // Agy: explicitly rejects inline images instead of silently ignoring them.
    await assert.rejects(
      () => singleTurn.start({ harness: 'agy', env, input: 'read', images: [{ mimeType: 'image/png', data: tinyPng }] }),
      /does not accept inline images/
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
