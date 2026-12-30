'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const F = require('../ink-format');
const M = require('../ink-media');
const C = require('../ink-changes');
const { viewerBrowser } = require('./helpers/viewer-browser');

test('pressure curves span the sensor range with no reversals, clipping or dependence on later calibration', () => {
  const brush = F.forDevice(F.PENS['graphite-6b'], {}, null);
  assert.ok(F.leadPressure(0.07, brush) < 0.05);
  assert.ok(F.leadPressure(0.07) > 0.15, 'legacy mark keeps its curve');
  for (const profile of [
    F.DEFAULT_FORCE,
    [0.001, 0.021, 0.041],
    [0.075, 0.205, 0.977],
    [0.955, 0.975, 0.995],
    [0.04, 0.81, 0.84],
  ]) {
    assert.ok(F.validForce(profile));
    let last = -1;
    for (let k = 0; k <= 4095; k++) {
      const y = F.force(k / 4095, profile);
      assert.ok(y > last && y <= 1, `reversed at ${k}/4095`);
      last = y;
    }
    assert.equal(last, 1);
    assert.deepEqual(
      profile.map((q) => F.force(q, profile)),
      [0.035, 0.43, 0.9]
    );
  }
  assert.equal(F.validBrush({ curve: [0, 0.9, 0.11] }), false);
  assert.equal(F.validBrush({ curve: [0.3, 0.301, 0.8] }), false);
  assert.equal(F.validBrush({ curve: [0.1, 0.3, Infinity] }), false);
  assert.equal(F.forDevice(F.PENS.technical, undefined, [0.1, 0.3, 0.7]), undefined);
  const original = F.empty({ layout: 'canvas' }),
    after = C.copy(original);
  const s = {
    pts: [10, 10, 0.5, 210, 10, 0.5],
    samples: [0, 0, 70, 0, 45, 80, -1, 2000, 0, 480, 800, 45, 80, -1],
    pen: 'graphite-6b',
    w: 4,
    t0: 1,
    dur: 800,
    color: '',
    brush: { curve: [0.08, 0.27, 0.65], flex: 0, depth: 1 },
  };
  after.pages[0].strokes.push(s);
  const copy = F.parse(F.serialize(C.apply(original, C.validate(C.diff(original, after))))).pages[0].strokes[0];
  assert.deepEqual(copy.brush, s.brush);
  const hand = M.hand(copy),
    a = hand[5],
    b = hand.at(-6);
  assert.equal(a.r, b.r);
  assert.ok(a.density < b.density);
  const fixed = M.hand({ ...copy, brush: { ...copy.brush, flex: 1, depth: 0 } });
  assert.equal(fixed[5].density, fixed.at(-6).density);
  assert.ok(fixed[5].r < fixed.at(-6).r);
  assert.ok(M.wet(F.PENS[s.pen], 0.07, brush, 45) < 0.05);
});

test(
  'pressure lab takes three independent stylus passes, never edits the note and persists only accepted measurements',
  { timeout: 45000 },
  async (t) => {
    const b = await viewerBrowser(t),
      run = b.evaluate;
    await run(`InkNotes.create('',{layout:'canvas'})`);
    await b.until(`InkNotes.current?.live?.ready`, 'live');
    const click = (sel) => run(`document.querySelector(${JSON.stringify(sel)}).click()`);
    const open = async () => {
      await click('[data-ink-slot="0"]');
      await click('#inkLabOpen');
      await click('[data-calibrate]');
    };
    await open();
    const stroke = async (q) => {
      const r = await run(
        `(()=>{const r=document.querySelector('[data-pad]').getBoundingClientRect();return [r.x,r.y,r.width,r.height]})()`
      );
      for (let i = 0; i <= 18; i++)
        await b.command('Input.dispatchMouseEvent', {
          type: i === 0 ? 'mousePressed' : i === 18 ? 'mouseReleased' : 'mouseMoved',
          x: r[0] + r[2] * (0.1 + 0.04 * i),
          y: r[1] + r[3] * 0.5,
          pointerType: 'pen',
          force: i === 0 ? 0.01 : q,
          button: 'left',
          buttons: i === 18 ? 0 : 1,
          clickCount: 1,
        });
    };
    await stroke(0.08);
    await stroke(0.08);
    assert.match(await run(`document.querySelector('[data-prompt]').textContent`), /distinct/);
    await stroke(0.28);
    await stroke(0.63);
    await b.until(`!document.querySelector('[data-confirm]').disabled`, 'profile ready');
    if (process.env.INK_LAB_SHOT) await b.screenshot('ink-force-calibrate.png');
    assert.equal(await run(`localStorage.getItem('chattering.ink.force')`), null);
    await click('[data-confirm]');
    assert.deepEqual(await run(`InkNotes.current.brush.curve`), [0.08, 0.28, 0.63]);
    await click('[data-close]');
    assert.equal(await run(`InkNotes.current.note.pages[0].strokes.length`), 0);
    await run(
      `(()=>{const r=InkNotes.current.pages[0].el.getBoundingClientRect();fileInkAcceptPacked([0,1,2,3].map(i=>[r.left+60+i*30,r.top+100,.08,20*i,30,70].join(',')).join(' '),false,'ballpoint')})()`
    );
    await b.until(`$('docStatus').textContent==='Saved' && InkNotes.current.note.pages[0].strokes.length===1`, 'saved');
    const before = await run('InkFormat.serialize(InkNotes.current.note)');
    assert.deepEqual(F.parse(before).pages[0].strokes[0].brush.curve, [0.08, 0.28, 0.63]);
    await open();
    await stroke(0.11);
    await click('[data-cancel]');
    assert.deepEqual(await run(`InkNotes.current.brush.curve`), [0.08, 0.28, 0.63]);
    if (process.env.INK_LAB_SHOT) await b.screenshot('ink-force-lab.png');
    await click('[data-calibrate]');
    await click('[data-factory]');
    await click('[data-close]');
    assert.equal(await run(`!!InkNotes.current.brush?.curve`), false);
    assert.equal(await run('InkFormat.serialize(InkNotes.current.note)'), before);
    assert.deepEqual(b.exceptions, []);
  }
);
