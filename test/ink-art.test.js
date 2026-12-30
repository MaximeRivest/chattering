'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const F = require('../ink-format');
const C = require('../ink-changes');
const { compile } = require('../ink-geometry');
const { viewerBrowser } = require('./helpers/viewer-browser');

test('art recipes and stylus measurements survive an SVG, a live edit and a flattened preview cache', () => {
  const before = F.empty({ layout: 'canvas' }),
    after = C.copy(before);
  const s = {
    pen: 'graphite-6b',
    color: '#fa9988',
    t0: 12,
    dur: 100,
    w: 8,
    pts: [0, 0, 4 / 9, 100, 0, 4 / 9],
    brush: { opacity: 0.6, tilt: 1.5, grain: 0.25, pressure: 1.25, smoothing: 0.45 },
    samples: [0, 0, 440, 0, 10, 15, -1, 500, 0, 440, 50, 20, 15, -1, 1000, 0, 440, 100, 70, 15, -1],
  };
  after.pages[0].strokes.push(s);
  const d = C.validate(C.diff(before, after));
  const canonical = F.serialize(C.apply(before, d));
  assert.deepEqual(F.parse(canonical).pages[0].strokes[0], s);
  const hybrid = F.serialize(after, {
    textures: new Map([[s, { x: -20, y: -20, width: 150, height: 80, href: 'data:image/png;base64,AAAA' }]]),
  });
  assert.match(hybrid, /display="none"/);
  assert.equal(F.serialize(F.parse(hybrid)), canonical);
  const sizes = F.discs(s);
  assert.ok(
    sizes[Math.floor((sizes.length / 3) * 0.8) * 3 + 2] > sizes[Math.floor((sizes.length / 3) * 0.2) * 3 + 2] * 1.6
  );
  assert.throws(() => C.stroke({ ...s, samples: [1, 2, 3] }));
  assert.throws(() => C.stroke({ ...s, brush: { opacity: 9 } }));
  assert.deepEqual(compile([{ circle: [0, 0, 10], pen: 'charcoal', brush: s.brush }])[0].brush, s.brush);
  for (const id of F.PEN_ORDER) {
    const pen = F.PENS[id];
    assert.ok(F.nib(pen, 0.4, 1.1, s.brush, 55) > 0);
    assert.ok(!F.outline({ ...s, pen: id }).includes('NaN'));
  }
});

test('graphite uses absolute pressure even when the original ten-level path was saturated', () => {
  const pen = F.PENS['graphite-6b'];
  const s = {pen:'graphite-6b', w:6, t0:10, dur:200, color:'', pts:[0,0,1, 100,0,1, 200,0,1],
    samples:[0,0,60,0,3,80,-1, 1000,0,330,100,3,80,-1, 2000,0,430,200,3,80,-1]};
  const contact=[];
  F.discs(s,{contact});
  const at = fraction => contact[Math.floor(fraction*contact.length)];
  assert.ok(at(.05).pressure < at(.5).pressure && at(.5).pressure < at(.95).pressure);
  assert.ok(at(.95).pressure < .9);
  assert.ok(F.leadDensity(.06,null,3) < F.leadDensity(.34,null,3));
  assert.ok(F.leadDensity(.34,null,65) < F.leadDensity(.34,null,3));
  const width = (angle,tilt,azimuth) => F.nib(pen,.35,angle,null,tilt,azimuth);
  assert.equal(width(0,0,0),width(0,0,90));
  assert.ok(width(0,65,90)>2*width(0,65,0));
  assert.ok(Math.abs(width(0,65,90)-width(Math.PI/2,65,180))<.0001);
  assert.deepEqual(F.leadLayers(s),F.leadLayers(s),'grain does not shimmer');
  assert.equal(F.leadLayers({...s,brush:{grain:0}}).some(x=>x.width),false);
  assert.ok(!F.leadSvg(s).includes('NaN'));
});

test(
  'monochrome palette names, presets, native tilt and colour art export work together',
  { timeout: 45000 },
  async (t) => {
    const b = await viewerBrowser(t),
      run = b.evaluate;
    await run(`document.documentElement.dataset.form='eink';InkNotes.create('',{layout:'canvas'})`);
    await b.until('InkNotes.current?.live?.ready', 'note open');
    const click = (selector) => run(`document.querySelector(${JSON.stringify(selector)}).click()`);
    await click('[data-ink-slot="0"]');
    await click('[data-family="Graphite"]');
    await click('[data-ink-pen="graphite-6b"]');
    await click('[data-ink-colour="#c62828"]');
    assert.equal(await run(`document.querySelector('[data-ink-slot="0"] small').innerText`), 'Red');
    assert.equal(await run(`document.querySelector('[data-ink-slot="0"] small').hidden`), false);
    await run(
      `$('inkHex').value='#8866ff';$('inkHex').dispatchEvent(new Event('change'));const tune=document.querySelector('[data-tune=opacity]');tune.value='0.6';tune.dispatchEvent(new Event('input'));$('inkPresetName').value='Cloud';$('inkPresetSave').click()`
    );
    await click('[data-ink-pen="pencil"]');
    await click('[data-preset="0"]');
    assert.deepEqual(await run(`(()=>{const v=InkNotes.current;return [v.penId,v.color,v.brush.opacity]})()`), [
      'graphite-6b',
      '#8866ff',
      0.6,
    ]);
    if (process.env.INK_ART_SHOT) await b.screenshot('ink-art-eink.png');
    await click('[data-ink-slot="0"]');
    await run(
      `(()=>{const r=InkNotes.current.pages[0].el.getBoundingClientRect();fileInkAcceptPacked([0,1,2,3].map(i=>[r.left+50+i*35,r.top+150,0.5,i*32,20+i*15,22].join(',')).join(' '),false,'graphite-6b');return true})()`
    );
    await b.until(
      `InkNotes.current.note.pages[0].strokes.length===1 && $('docStatus').textContent==='Saved'`,
      'pen saved'
    );
    const image = await run(`InkNotes.artSvg(0).then(b=>b.text())`);
    assert.match(image, /href="data:image\/png;base64,iVBOR/);
    const stroke = F.parse(image).pages[0].strokes[0];
    assert.equal(stroke.samples[25], 65);
    assert.equal(stroke.color, '#8866ff');
    assert.equal(stroke.brush.opacity, 0.6);
    const vector = await run(`InkNotes.artSvg(0,true).then(b=>b.text())`);
    assert.doesNotMatch(vector, /<image|data:image\/png/);
    assert.match(vector, /<g data-ink-render="1" stroke="none">/);
    assert.deepEqual(F.parse(vector).pages[0].strokes,[stroke]);
    assert.ok(await run(`InkNotes.artSvg(0,true).then(async blob=>{const im=new Image();im.src=URL.createObjectURL(blob);await im.decode();URL.revokeObjectURL(im.src);return im.naturalWidth>0})`));
    assert.equal(await run(`InkFormat.serialize(InkNotes.current.note).includes('data:image/png')`), false);
    await click('[data-ink-slot="1"]');
    await click('[data-ink-tool="lasso"]');
    await run(
      `(()=>{const r=InkNotes.current.pages[0].el.getBoundingClientRect();fileInkAcceptPacked([[30,120],[190,120],[190,180],[30,180],[30,120]].map(([x,y])=>[r.left+x,r.top+y,.5,30].join(',')).join(' '),false,'lasso');return true})()`
    );
    await b.until('!!InkNotes.current.sel', 'selected tilted line');
    await click('[data-sel="adjust"]');
    await click('[data-sel="larger"]');
    await click('[data-sel="right"]');
    const rotated = await run(`InkNotes.current.sel.list[0]`);
    assert.ok(rotated.w > stroke.w && rotated.samples[5] === 27 && rotated.samples[25] === 65);
    await click('[data-sel="restyle"]');
    assert.equal(await run('InkNotes.current.sel.list[0].pen'), 'pencil');
    await run(`$('inkUndo').click();$('inkUndo').click();$('inkUndo').click()`);
    await b.until(`$('docStatus').textContent==='Saved'`, 'undo synced');
    assert.deepEqual(await run('InkNotes.current.note.pages[0].strokes[0].samples'), stroke.samples);
    await click('[data-ink-slot="0"]');
    await b.size(375, 780);
    await click('[data-ink-slot="0"]');
    assert.ok(await run(`$('inkPalette').scrollWidth <= $('inkPalette').clientWidth+2`), 'palette fits phone');
    if (process.env.INK_ART_SHOT) await b.screenshot('ink-art-phone.png');
    assert.deepEqual(b.exceptions, []);
  }
);
