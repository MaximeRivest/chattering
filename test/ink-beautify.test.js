'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const F = require('../ink-format.js');
const C = require('../ink-changes.js');
const S = require('../ink-semantics.js');
const B = require('../ink-beautify.js');

function cursiveWord(x0, yBase, width, xH, waves, { slope = 0, bow = 0, slant = 0, jitter = 0, t0 = 1000 } = {}) {
  const pts = [];
  const steps = waves * 14;
  let seed = (t0 % 997) + 17;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5);
  for (let i = 0; i <= steps; i++) {
    const f = i / steps;
    const xB = x0 + f * width;
    const h = 0.5 * (1 - Math.cos(f * waves * Math.PI * 2)) * xH;
    const yB = yBase + slope * (xB - x0) + bow * Math.sin(f * Math.PI);
    const x = xB + h * Math.tan(slant) + (i > 0 && i < steps ? rnd() * jitter : 0);
    const y = yB - h + (i > 0 && i < steps ? rnd() * jitter : 0);
    pts.push(x, y, 0.5);
  }
  return { pts, w: 2.6, t0, dur: 500, color: '' };
}

test('beautify straightens sloped & bowed handwriting baselines without collapsing letter height', () => {
  // Three words drifting downhill by ~10 degrees across a 420u line.
  const slope = 0.18;
  const strokes = [
    cursiveWord(40, 120, 110, 20, 5, { slope, slant: 0.14, t0: 1000 }),
    cursiveWord(175, 120 + slope * 135 + 8, 100, 20, 5, { slope, slant: 0.14, t0: 2000 }),
    cursiveWord(300, 120 + slope * 260, 115, 20, 5, { slope, slant: 0.14, t0: 3000 }),
  ];

  const balanced = B.beautifyStrokes(strokes, { preset: 'balanced', layout: 'canvas' });
  const crisp = B.beautifyStrokes(strokes, { preset: 'crisp', layout: 'canvas' });

  assert.equal(balanced.changed.length, 3);
  assert.ok(balanced.stats.baselineRmsAfter < balanced.stats.baselineRmsBefore * 0.55,
    `balanced RMS dropped: ${balanced.stats.baselineRmsBefore} -> ${balanced.stats.baselineRmsAfter}`);
  assert.ok(crisp.stats.baselineRmsAfter < crisp.stats.baselineRmsBefore * 0.30,
    `crisp RMS dropped: ${crisp.stats.baselineRmsBefore} -> ${crisp.stats.baselineRmsAfter}`);

  // Verify x-height is preserved (letters are never squashed flat).
  const beforeA = S.analyzeStrokes(strokes);
  const afterA = S.analyzeStrokes(crisp.strokes);
  assert.ok(Math.abs(afterA.lines[0].geom.xHeight - beforeA.lines[0].geom.xHeight) < 3.5,
    `xHeight preserved: ${beforeA.lines[0].geom.xHeight} -> ${afterA.lines[0].geom.xHeight}`);
  assert.ok(Math.abs(afterA.lines[0].geom.angleDeg) < Math.abs(beforeA.lines[0].geom.angleDeg) * 0.3,
    `line angle straightened: ${beforeA.lines[0].geom.angleDeg}° -> ${afterA.lines[0].geom.angleDeg}°`);
});

function slantedStemsWord(x0, yBase, count, xH, { slant = 0, t0 = 1000 } = {}) {
  // Real letter-like stems where each downstroke leans at exact angle `slant` (positive = italic /).
  const pts = [];
  const pitch = 14;
  for (let k = 0; k < count; k++) {
    const xb = x0 + k * pitch;
    // Upstroke ligature into top of stem
    for (let i = 0; i <= 5; i++) {
      const f = i / 5;
      const h = f * xH;
      pts.push(xb + f * 3 + h * Math.tan(slant), yBase - h, 0.5);
    }
    // Straight downstroke at exact slant angle back to baseline
    for (let i = 1; i <= 6; i++) {
      const f = 1 - i / 6;
      const h = f * xH;
      pts.push(xb + 3 + h * Math.tan(slant), yBase - h, 0.5);
    }
  }
  return { pts, w: 2.6, t0, dur: 400, color: '' };
}

test('beautify regularizes erratic word slants toward the writer’s natural median slant', () => {
  // Writer naturally leans ~+10° right (0.175 rad), with one word tilted -16° left and one +24° right.
  const strokes = [
    slantedStemsWord(40, 140, 5, 22, { slant: 0.175, t0: 1000 }),
    slantedStemsWord(150, 140, 5, 22, { slant: -0.28, t0: 2000 }),
    slantedStemsWord(260, 140, 5, 22, { slant: 0.18, t0: 3000 }),
    slantedStemsWord(370, 140, 5, 22, { slant: 0.42, t0: 4000 }),
    slantedStemsWord(480, 140, 5, 22, { slant: 0.17, t0: 5000 }),
  ];
  const res = B.beautifyStrokes(strokes, { preset: 'crisp', layout: 'canvas' });
  assert.ok(res.stats.slantStdAfter < res.stats.slantStdBefore * 0.65,
    `slant scatter reduced: ${res.stats.slantStdBefore}° -> ${res.stats.slantStdAfter}°`);
  // Natural median slant stays positive (writer's personal lean preserved, not forced to 0°).
  const afterA = S.analyzeStrokes(res.strokes);
  assert.ok(afterA.lines[0].geom.slantDeg > 5, 'natural rightward lean kept: ' + afterA.lines[0].geom.slantDeg);
});

test('beautify snaps gently toward paper rulings on lined paper and leaves drawings untouched', () => {
  // Lined paper rulings are at y = 53.5 + row * 44 (e.g. row 2 = 141.5).
  const handwriting = [
    cursiveWord(80, 134, 110, 18, 5, { slope: 0.05, t0: 1000 }),
    cursiveWord(215, 139, 100, 18, 5, { slope: 0.05, t0: 2000 }),
  ];
  // Add a synthetic 4-stroke box diagram (dur=0, consecutive t0).
  const baseT = 5000;
  const diagram = [
    { pts: [500, 200, 0.5, 700, 200, 0.5], w: 3, t0: baseT, dur: 0, color: '' },
    { pts: [700, 200, 0.5, 700, 360, 0.5], w: 3, t0: baseT + 1, dur: 0, color: '' },
    { pts: [700, 360, 0.5, 500, 360, 0.5], w: 3, t0: baseT + 2, dur: 0, color: '' },
    { pts: [500, 360, 0.5, 500, 200, 0.5], w: 3, t0: baseT + 3, dur: 0, color: '' },
  ];
  const highlight = { pts: [75, 130, 0.5, 320, 136, 0.5], w: 20, t0: 6000, dur: 120, color: '', pen: 'highlighter' };

  const all = [...handwriting, ...diagram, highlight];
  const res = B.beautifyStrokes(all, { preset: 'crisp', paper: 'lines', layout: 'pages' });

  // Drawings and highlight must be byte-for-byte identical references!
  for (let i = 2; i < all.length; i++) {
    assert.strictEqual(res.strokes[i], all[i], `non-writing stroke ${i} untouched`);
  }
  assert.equal(res.stats.drawingsSkipped, 5);

  // Handwriting moved closer to ruling y = 141.5.
  const beforeY = S.analyzeStrokes(handwriting).lines[0].geom.yBase;
  const afterY = S.analyzeStrokes(res.strokes.slice(0, 2)).lines[0].geom.yBase;
  assert.ok(Math.abs(afterY - 141.5) < Math.abs(beforeY - 141.5), `snapped toward ruling 141.5: ${beforeY} -> ${afterY}`);
});

test('beautify preserves valid data-samples on real Fineliner strokes and syncs/undoes cleanly via ink-changes', () => {
  const realNote = F.parse(fs.readFileSync(path.join(__dirname, '..', 'documents/notes/2026-12-28-1045.ink.svg'), 'utf8'));
  const beforeSvg = F.serialize(realNote);

  const res = B.beautifyPage(realNote.pages[0], { preset: 'balanced', paper: realNote.paper, layout: realNote.layout });
  assert.equal(res.changed.length, 7, 'all 7 real writing strokes tidied, 3 stray specks untouched');
  for (const ch of res.changed) {
    assert.ok(ch.to.samples && F.validSamples(ch.to.samples), 'warped samples remain valid');
    assert.notEqual(F.strokeKey(ch.to, 0), F.strokeKey(ch.from, 0), 'unique stroke key for live sync');
  }

  const afterNote = C.copy(realNote);
  afterNote.pages[0].strokes = res.strokes;
  const forward = C.validate(C.diff(realNote, afterNote, 0));
  const applied = C.apply(F.parse(beforeSvg), forward);
  assert.equal(F.serialize(applied), F.serialize(afterNote), 'forward delta matches');

  const backward = C.validate(C.diff(afterNote, realNote, 0));
  const undone = C.apply(applied, backward);
  assert.equal(F.serialize(undone), beforeSvg, 'undo restores exact original SVG byte-for-byte');
});
