'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { viewerBrowser } = require('./helpers/viewer-browser');
const F = require('../ink-format');
const M = require('../ink-media');
const C = require('../ink-changes');
function gesture(pen = 'graphite-6b', duration = 640) {
  const samples = [],
    coords = [];
  for (let i = 0; i <= 100; i++) {
    const t = i / 100,
      x = 240 * t,
      y = 35 * Math.sin(t * 2 * Math.PI),
      q = 0.1 + 0.55 * t;
    coords.push(x - 35, y - 40, q);
    samples.push(
      Math.round(10 * x),
      Math.round(y * 10),
      Math.round(q * 1000),
      Math.round(t * duration),
      Math.round(70 * t),
      72,
      -1
    );
  }
  return { samples, pts: F.settle(coords), pen, t0: 123, dur: duration, w: F.PENS[pen].sizes[2], color: '#773322' };
}

test('every instrument emits bounded vector geometry, a visible dot and a lossless source', () => {
  const note = F.empty({ layout: 'canvas' }),
    vectors = new Map();
  for (const pen of F.PEN_ORDER) {
    const s = gesture(pen);
    s.brush = M.controls(pen);
    assert.ok(F.validBrush(s.brush), pen);
    const layers = M.layers(s),
      svg = M.svg(s);
    assert.ok(layers.length > 0 && layers.length <= 12, pen);
    for (const layer of layers) assert.ok(layer.alpha > 0 && layer.alpha <= 1 && layer.d.length > 10, pen);
    assert.doesNotMatch(svg, /NaN|Infinity|undefined|<image|data:image/);
    assert.ok(svg.length < 250000, pen);
    assert.equal(M.svg(s), svg, pen);
    assert.ok(M.svg({ ...s, pts: [100, 100, 0.5], samples: undefined }).length > 0, pen);
    assert.ok(M.layers(s, { detail: 0 }).length <= layers.length, pen);
    vectors.set(s, svg);
    note.pages[0].strokes.push(s);
  }
  const vector = F.serialize(note, { vectors });
  assert.equal(F.serialize(F.parse(vector)), F.serialize(note));
  assert.equal((vector.match(/data-ink-render=/g) || []).length, 27);
  assert.doesNotMatch(vector, /<image/);
});

test('one paper field, local speed and physical chisel angle, not frame rate or time of day', () => {
  const s = gesture();
  assert.equal(M.svg(s), M.svg({ ...s, t0: 555 }));
  assert.notEqual(M.paper(32, 12), M.paper(33, 12));
  assert.equal(M.paper(-18, 7), M.paper(-18, 7));
  const slow = M.hand(gesture('fountain', 2000)),
    fast = M.hand(gesture('fountain', 200));
  assert.equal(slow.length, fast.length);
  const i = slow.length >> 1;
  assert.ok(slow[i].speed < fast[i].speed && slow[i].density > fast[i].density);
  assert.ok(F.nib(F.PENS.calligraphy, 0.5, 0, null, 55, 90) > 4 * F.nib(F.PENS.calligraphy, 0.5, 0, null, 55, 0));
  assert.equal(F.nib(F.PENS.calligraphy, 0.5, 0, null, 0, 90), F.nib(F.PENS.calligraphy, 0.5, 0, null, 0, 0));
  assert.ok(M.deposit('dry', 0.5, 0.4, { load: 1 }, 0) > M.deposit('dry', 0.5, 0.4, { load: 1 }, 500));
  const dry = gesture('dry');
  assert.notEqual(M.svg({ ...dry, brush: { load: 0.12 } }), M.svg({ ...dry, brush: { load: 1 } }));
  assert.throws(() => C.stroke({ ...s, brush: { angle: 999 } }));
});

test('fineliner and ribbon use true geometric normals and seamless round joins across tight loops and hairpins', () => {
  // Tight 180° hairpin with recorded samples (like cursive h/t/i): exact normals, no flat polygon decimation or notches.
  const coords = [],
    samples = [];
  for (let i = 0; i <= 24; i++) {
    const x = i * 0.1,
      y = 24 - i;
    coords.push(x, y, 0.55);
    samples.push(Math.round(x * 10), Math.round((y - 24) * 10), 550, i * 10, 15, 45, -1);
  }
  for (let i = 1; i <= 24; i++) {
    const x = 2.4 + i * 0.15,
      y = i;
    coords.push(x, y, 0.55);
    samples.push(Math.round(x * 10), Math.round((y - 24) * 10), 550, (24 + i) * 10, 15, 45, -1);
  }
  const s = { pen: 'fineliner', w: 2.6, t0: 100, dur: 480, color: '', pts: F.settle(coords), samples };
  const pts = M.hand(s, 1);
  // First segment travels straight up (dx≈0.1, dy=-1) so normal must be horizontal (|nx|≈1, |ny|<0.2).
  assert.ok(Math.abs(pts[0].nx) > 0.95 && Math.abs(pts[0].ny) < 0.2, `upstroke normal (${pts[0].nx}, ${pts[0].ny})`);
  // Last segment travels straight down so normal reverses cleanly without causal lag.
  assert.ok(Math.abs(pts.at(-1).nx) > 0.95 && pts[0].nx * pts.at(-1).nx < -0.9, 'downstroke normal inverted cleanly');
  const layers = M.layers(s, { detail: 1 });
  assert.equal(layers.length, 1);
  // Hairpin split closes and reopens with semicircular round arcs (A ... 0 0 0), never straight beveled notches.
  assert.ok((layers[0].d.match(/A[\d.]+ [\d.]+ 0 0 0 /g) || []).length >= 4, 'round caps at ends and hairpin join');
  // Marker also uses round caps (not flat chisel cuts).
  const markerLayers = M.layers({ ...s, pen: 'marker', w: 6 }, { detail: 1 });
  assert.ok((markerLayers[0].d.match(/A[\d.]+ [\d.]+ 0 0 0 /g) || []).length >= 4);
  // Tight cursive loop keeps fine angular resolution instead of collapsing to 20° polygon chords.
  const loop = [],
    lsamp = [];
  for (let i = 0; i <= 36; i++) {
    const a = (i / 36) * Math.PI * 2,
      x = 5 * Math.cos(a),
      y = 5 * Math.sin(a);
    loop.push(x, y, 0.5);
    lsamp.push(Math.round((x - 5) * 10), Math.round(y * 10), 500, i * 10, -1, -1, -1);
  }
  const loopPts = M.hand({ pen: 'fineliner', w: 2.6, t0: 1, dur: 360, color: '', pts: F.settle(loop), samples: lsamp }, 1);
  assert.ok(loopPts.length >= 24, 'smooth loop point density: ' + loopPts.length);
});

test(
  'pen lab: live tuning, scrubbing and tests are private; explicit restyle preserves stacking, undo and presets',
  { timeout: 50000 },
  async (t) => {
    const b = await viewerBrowser(t),
      run = b.evaluate;
    const file = await run(`InkNotes.create('',{layout:'canvas'})`);
    await b.until('InkNotes.current?.live?.ready', 'connected');
    const draw = async (lines) => {
      const res = await fetch(b.base + '/api/ink/live', {
        method: 'POST',
        headers: { ...b.auth, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          path: file,
          client: crypto.randomUUID(),
          edits: [{ rev: 1, delta: { page: 0, add: lines.map((value) => ({ value })) } }],
        }),
      });
      assert.equal(res.status, 200);
    };
    await draw([gesture(), { ...gesture('fountain'), t0: 124 }]);
    await b.until(`InkNotes.current.note.pages[0].strokes.length===2`, 'test strokes');
    const original = fs.readFileSync(file, 'utf8');
    const click = (selector) => run(`document.querySelector(${JSON.stringify(selector)}).click()`);
    const open = async () => {
      await click('[data-ink-slot="0"]');
      await click('#inkLabOpen');
      await b.until(
        `!!document.querySelector('.ink-lab[open]') && document.querySelector('.ink-lab [data-sensors]').textContent.includes('pressure')`,
        'lab opened'
      );
    };
    const set = async (selector, value, event = 'input') =>
      run(
        `(()=>{const e=document.querySelector('.ink-lab ${selector}'); e.value=${JSON.stringify(value)};e.dispatchEvent(new Event('${event}',{bubbles:true}));return e.value;})()`
      );
    const hasInk = `(()=>{const c=document.querySelector('.ink-lab [data-after]');return c.getContext('2d').getImageData(0,0,c.width,c.height).data.some((x,i)=>i%4===3&&x>0)})()`;
    await open();
    await click('.ink-lab [data-back]');
    await set('[data-pen]', 'dry', 'change');
    await set('[data-control=load]', '.75');
    await set('[data-control=flex]', '1.2');
    await set('[data-time]', 500);
    await b.until(
      `document.querySelector('.ink-lab [data-sensors]').textContent.includes('320 ms') && ${hasInk}`,
      'scrubbed preview'
    );
    assert.equal(fs.readFileSync(file, 'utf8'), original);
    await click('.ink-lab [data-play]');
    await b.until(`document.querySelector('.ink-lab [data-time]').value==='1000'`, 'played back');
    if (process.env.INK_LAB_SHOT) await b.screenshot('pen-lab.png');
    await set('[data-name]', 'Dry pine');
    await click('.ink-lab [data-save]');
    assert.equal(await run(`JSON.parse(localStorage.getItem('chattering.ink.presets'))[0].brush.load`), 0.75);
    await click('.ink-lab [data-replace]');
    await b.until(
      `!InkNotes.current.lab && $('docStatus').textContent==='Saved' && InkNotes.current.note.pages[0].strokes[0].pen==='dry'`,
      'saved changes'
    );
    const read = () => F.parse(fs.readFileSync(file, 'utf8')).pages[0].strokes;
    assert.equal(read()[0].brush.flex, 1.2);
    assert.equal(read()[1].pen, 'fountain');
    assert.deepEqual(read()[0].samples, F.parse(original).pages[0].strokes[0].samples);
    await click('#inkUndo');
    await b.until(`$('docStatus').textContent==='Saved'`, 'saved undo');
    assert.equal(fs.readFileSync(file, 'utf8'), original);
    await b.size(375, 775);
    await open();
    assert.ok(
      await run(
        `(()=>{const el=document.querySelector('.ink-lab .lab-body');return el.scrollWidth<=el.clientWidth+2})()`
      )
    );
    if (process.env.INK_LAB_SHOT) await b.screenshot('pen-lab-mobile.png');
    await click('.ink-lab [data-new]');
    const box = await run(
      `(()=>{const r=document.querySelector('.ink-lab [data-after]').getBoundingClientRect();return {x:r.x,y:r.y}})()`
    );
    for (const [type, x, y, buttons] of [
      ['mousePressed', 12, 34, 1],
      ['mouseMoved', 55, 55, 1],
      ['mouseMoved', 160, 35, 1],
      ['mouseReleased', 160, 35, 0],
    ])
      await b.command('Input.dispatchMouseEvent', {
        type,
        x: box.x + x,
        y: box.y + y,
        button: 'left',
        buttons,
        pointerType: 'pen',
        force: 0.42,
        tiltX: 23,
      });
    await b.until(`document.querySelector('.ink-lab [data-replace]').disabled && ${hasInk}`, 'scratch stroke');
    await set('[data-pen]', 'pastel', 'change');
    await click('.ink-lab [data-use]');
    assert.equal(await run('InkNotes.current.penId'), 'pastel');
    assert.equal(fs.readFileSync(file, 'utf8'), original);
    assert.deepEqual(b.exceptions, []);
  }
);
