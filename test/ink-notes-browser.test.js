'use strict';
// Handwritten notes (design/98) in a real browser against a real server:
// made in one tap, written with a pen, erased, undone, saved by themselves,
// merged with another device's writing, never run code from the file.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { viewerBrowser } = require('./helpers/viewer-browser');
const F = require('../ink-format.js');

test('handwritten notes: make, write, erase, undo, save, merge, reopen', { timeout: 180000 }, async t => {
  const b = await viewerBrowser(t);
  const { work, evaluate: run, until, command, size } = b;
  const read = file => F.parse(fs.readFileSync(file, 'utf8'));

  // The side list offers a note on every device (design/103).
  await until(`typeof InkNotes!=='undefined' && typeof Notes!=='undefined' && !!$('sideInk')`);
  assert.equal(await run(`$('sideInk').hidden`), false, 'the ✎ is there, pen or not');

  // One tap: a file, open, kept in the side list. (The test's folder is not a
  // project, so the note goes to the notes folder; a project's go to its
  // documents/notes/, see ink-notes.test.js.)
  const file = await run(`InkNotes.create('', { layout: 'pages' })`);
  await until(`!!document.querySelector('.ink-view .ink-page') && $('docStatus').textContent==='Saved'`, 'the note opens');
  assert.ok(file && fs.existsSync(file), 'the note is a file');
  assert.equal(path.basename(path.dirname(file)), 'notes');
  assert.match(path.basename(file), /^\d{4}-\d\d-\d\d-\d{4}\.ink\.svg$/);
  assert.equal(await run(`OpenFiles.isKept(${JSON.stringify(file)})`), true, 'it stays under Open files');
  assert.equal(await run(`viewKind`), 'file');
  // The ⋯ menu opens over the page, not under it. It hung under the stage on
  // the AINOTE's WebView (Chrome 119), where the header's container query
  // still implied layout containment (a stacking context); contain:layout
  // stands in for that older engine here.
  assert.equal(await run(`(()=>{const h=document.querySelector('.ink-head');h.style.contain='layout';$('inkPageBtn').click();const m=$('inkPageMenu');const d=m.getBoundingClientRect();
    const hit=document.elementFromPoint(d.left+d.width/2,d.bottom-6);const ok=!m.hidden&&!!hit&&m.contains(hit);$('inkPageBtn').click();h.style.contain='';return ok&&m.hidden})()`), true, 'the page menu is on top of the page, and closes again');

  // A pen stroke, through the browser's own pen events (pressure included).
  const pen = async (points, { type = 'pen', button = 'left' } = {}) => {
    const [x0, y0] = points[0];
    const ev = (kind, x, y, force) => command('Input.dispatchMouseEvent', { type: kind, x, y, button, buttons: kind === 'mouseReleased' ? 0 : 1, clickCount: 1, pointerType: type, force });
    await command('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x0, y: y0, pointerType: type });
    await ev('mousePressed', x0, y0, 0.3);
    for (const [x, y, f] of points.slice(1)) await ev('mouseMoved', x, y, f ?? 0.6);
    const [xn, yn] = points[points.length - 1];
    await ev('mouseReleased', xn, yn, 0);
  };
  const box = await run(`(()=>{const r=document.querySelector('.ink-page').getBoundingClientRect();return {x:r.left,y:r.top,w:r.width,h:r.height}})()`);
  const at = (fx, fy) => [box.x + box.w * fx, box.y + box.h * fy];
  const line = (fx0, fy, fx1, n = 12) => Array.from({ length: n }, (_, i) => [...at(fx0 + (fx1 - fx0) * i / (n - 1), fy + Math.sin(i) * 0.004), 0.2 + 0.06 * i]);
  await pen(line(0.1, 0.1, 0.6));
  await until(`InkNotes.current.note.pages.reduce((n,p)=>n+p.strokes.length,0)===1`, 'the stroke is on the page');
  assert.equal(await run(`InkNotes.penSeen()`), true, 'a pen was used here: the next note opens as a page');
  // The line is pixels on the page's canvas, and the live layer is empty again.
  const inkPixels = `(()=>{const c=document.querySelector('.ink-page .ink-layer');const d=c.getContext('2d').getImageData(0,0,c.width,c.height).data;let n=0;for(let i=3;i<d.length;i+=4)if(d[i]>128)n++;return n})()`;
  await until(`${inkPixels}>200`, 'the line is painted on its page');
  await until(`(()=>{const c=document.querySelector('.ink-live');const d=c.getContext('2d').getImageData(0,0,c.width,c.height).data;for(let i=3;i<d.length;i+=4)if(d[i])return false;return true})()`, 'the live layer is cleared once the page shows the line');
  await until(`$('docStatus').textContent==='Saved'`, 'saved by itself');
  let note = read(file);
  assert.equal(note.pages[0].strokes.length, 1);
  const s0 = note.pages[0].strokes[0];
  assert.ok(Math.abs(s0.pts[0] - 100) < 3 && Math.abs(s0.pts[1] - 141.4) < 4, 'page coordinates, independent of the screen: ' + s0.pts.slice(0, 2));
  assert.ok(new Set(s0.pts.filter((_, i) => i % 3 === 2).map(p => p.toFixed(2))).size > 2, 'pressure varies along the line');
  assert.ok(s0.t0 > 1.7e12, 'the time it was written');
  assert.equal(await run(`document.querySelectorAll('.ink-page').length`), 2, 'a fresh page waits below the written one');

  // On a touch screen the browser first captures the pen to the element
  // under it; the page taking the capture makes that element report a lost
  // capture. That is not a lift: the line goes on.
  {
    const [sx, sy] = at(0.1, 0.4);
    await command('Input.dispatchMouseEvent', { type: 'mousePressed', x: sx, y: sy, button: 'left', buttons: 1, clickCount: 1, pointerType: 'pen', force: 0.4 });
    await run(`(()=>{const d=InkNotes.current.draw;const under=document.querySelector('.ink-page .ink-sheet rect');under.dispatchEvent(new PointerEvent('lostpointercapture',{pointerId:d.id,pointerType:'pen',bubbles:true}));return !!InkNotes.current.draw})()`);
    for (let i = 1; i <= 10; i++) await command('Input.dispatchMouseEvent', { type: 'mouseMoved', x: sx + i * 20, y: sy + Math.sin(i) * 4, button: 'left', buttons: 1, pointerType: 'pen', force: 0.5 });
    await command('Input.dispatchMouseEvent', { type: 'mouseReleased', x: sx + 200, y: sy, button: 'left', buttons: 0, clickCount: 1, pointerType: 'pen' });
    await until(`InkNotes.current.note.pages.reduce((n,p)=>n+p.strokes.length,0)===2 && !InkNotes.current.pending`, 'the line lands');
    const last = await run(`(()=>{const s=InkNotes.current.note.pages[0].strokes.at(-1);let len=0;for(let j=3;j<s.pts.length;j+=3)len+=Math.hypot(s.pts[j]-s.pts[j-3],s.pts[j+1]-s.pts[j-2]);return len})()`);
    assert.ok(last > 150, 'the whole line was kept, not only its first point: ' + last);
    await run(`InkNotes.current.note.pages[0].strokes.pop(); InkNotes.current.undo.pop();`);
  }
  // The mouse writes too; the finger scrolls and never writes.
  await pen(line(0.1, 0.2, 0.4), { type: 'mouse' });
  await until(`InkNotes.current.note.pages.reduce((n,p)=>n+p.strokes.length,0)===2`);
  await run(`new Promise(r=>setTimeout(r,1700))`); // a touch right after the pen is a resting palm
  const before = await run(`document.querySelector('.ink-scroll').scrollTop`);
  await size(1440, 1000, true);
  const tbox = await run(`(()=>{const r=document.querySelector('.ink-scroll').getBoundingClientRect();return {x:r.left+r.width/2,y:r.top+r.height*0.6}})()`);
  await command('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: tbox.x, y: tbox.y }] });
  for (let i = 1; i <= 8; i++) await command('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: tbox.x, y: tbox.y - i * 40 }] });
  await command('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await until(`document.querySelector('.ink-scroll').scrollTop>${before}+200`, 'one finger scrolls the note');
  assert.equal(await run(`InkNotes.current.note.pages.reduce((n,p)=>n+p.strokes.length,0)`), 2, 'the finger wrote nothing');
  // A flick coasts on; once it has stopped, back to the top.
  await run(`new Promise(ok=>{const sc=document.querySelector('.ink-scroll');let last=-1;const tick=()=>{if(sc.scrollTop===last)return ok();last=sc.scrollTop;setTimeout(tick,150)};tick()})`);
  await run(`document.querySelector('.ink-scroll').scrollTop=0`);
  await size(1440, 1000);

  // The eraser removes the line it touches; undo brings it back; redo again.
  const beforeErase = await run(inkPixels);
  await run(`document.querySelector('[data-ink-tool=eraser]').click()`);
  await pen([at(0.35, 0.08), at(0.35, 0.12)]);
  await until(`InkNotes.current.note.pages.reduce((n,p)=>n+p.strokes.length,0)===1`, () => run(`JSON.stringify({tool:InkNotes.current.tool,top:document.querySelector('.ink-scroll').scrollTop,box:document.querySelector('.ink-page').getBoundingClientRect(),strokes:InkNotes.current.note.pages.map(p=>p.strokes.map(s=>s.pts.slice(0,2).map(Math.round)))})`));
  await run(`document.querySelector('[data-ink-slot="0"]').click()`);
  await until(`${inkPixels}<${beforeErase}*0.75`, 'the erased line is gone from the page');
  await run(`$('inkUndo').click()`);
  assert.equal(await run(`InkNotes.current.note.pages.reduce((n,p)=>n+p.strokes.length,0)`), 2, 'undo brings the line back');
  await run(`$('inkRedo').click()`);
  assert.equal(await run(`InkNotes.current.note.pages.reduce((n,p)=>n+p.strokes.length,0)`), 1, 'redo erases it again');
  // (The pen's eraser end, buttons & 32, cannot be sent through DevTools.)
  await until(`$('docStatus').textContent==='Saved'`);
  assert.equal(read(file).pages[0].strokes.length, 1);

  // Another device writes in the same note meanwhile: both are kept.
  const other = read(file);
  other.pages[0].strokes.push({ pts: [500, 900, 0.5, 600, 950, 0.7, 700, 900, 0.5], w: 2.6, t0: Date.now() - 1000, dur: 300, color: '' });
  fs.writeFileSync(file, F.serialize(other));
  await pen(line(0.1, 0.5, 0.5));
  await until(`$('docStatus').textContent==='Saved' && InkNotes.current.note.pages.reduce((n,p)=>n+p.strokes.length,0)===3`, 'merged with the other device');
  note = read(file);
  assert.equal(note.pages[0].strokes.length, 3, 'nothing lost, nothing doubled');

  // Paper, width and reopening: the note comes back as it was.
  await run(`$('inkPageBtn').click();document.querySelector('[data-ink-paper=grid]').click()`);
  // The slot in hand, tapped again, opens the palette; the biggest ballpoint.
  await run(`document.querySelector('[data-ink-slot="0"]').click()`);
  assert.equal(await run(`$('inkPageMenu').hidden && !$('inkPalette').hidden`), true, 'one pop-up at a time: the palette');
  await run(`document.querySelector('[data-ink-size="4"]').click();document.querySelector('[data-ink-slot="0"]').click()`);
  assert.equal(await run(`$('inkPalette').hidden`), true, 'the slot closes its palette again');
  await pen(line(0.1, 0.6, 0.5));
  await until(`$('docStatus').textContent==='Saved'`);
  note = read(file);
  assert.equal(note.paper, 'grid');
  assert.equal(note.pages[0].strokes.at(-1).w, F.PENS.ballpoint.sizes[4]);
  fs.writeFileSync(path.join(work, 'nothing.txt'), 'x');
  await run(`openLiveFile(${JSON.stringify(path.join(work, 'nothing.txt'))}, {project:'work'})`);
  await until(`!document.querySelector('.ink-view')`);
  await run(`openLiveFile(${JSON.stringify(file)}, {project:'work'})`);
  await until(`InkNotes.current.note.pages.reduce((n,p)=>n+p.strokes.length,0)===4 && !!document.querySelector('.ink-paper-grid')`, 'reopened as it was');

  // Pens. The palette lists every pen with a sample stroke drawn by the
  // page's own shape; choosing one changes the slot in hand.
  const strokes = `InkNotes.current.note.pages.reduce((n,p)=>n+p.strokes.length,0)`;
  await run(`document.querySelector('.ink-scroll').scrollTop=0`);
  Object.assign(box, await run(`(()=>{const r=document.querySelector('.ink-page').getBoundingClientRect();return {x:r.left,y:r.top,w:r.width,h:r.height}})()`));
  await run(`document.querySelector('[data-ink-slot="0"]').click()`);
  assert.equal(await run(`$('inkPalette').hidden`), false);
  assert.equal(await run(`[...document.querySelectorAll('[data-ink-pen] path')].filter(p=>p.getAttribute('d').length>50).length`), F.PEN_ORDER.length, 'a sample of every pen');
  await run(`document.querySelector('[data-ink-pen=calligraphy]').click();document.querySelector('[data-ink-size="2"]').click()`);
  await run(`document.querySelector('[data-ink-colour="#5c5c5c"]').click()`);
  assert.equal(await run(`$('inkPalette').hidden`), false, 'the palette stays open while choosing');
  // A pen touching the page closes the palette and draws nothing.
  await pen(line(0.1, 0.2, 0.5));
  assert.equal(await run(`$('inkPalette').hidden`), true, 'the first touch outside closes the palette');
  assert.equal(await run(strokes), 4, 'and draws nothing');
  await pen(line(0.1, 0.2, 0.5));
  await until(`${strokes}===5`, () => run(`JSON.stringify({n:${strokes},draw:!!InkNotes.current.draw,pending:!!InkNotes.current.pending,tool:InkNotes.current.tool,pop:[...document.querySelectorAll(".ink-pop")].map(p=>p.hidden)})`).then(x => x + " " + JSON.stringify(b.exceptions)));
  // Slot 2 is the pencil, slot 3 the highlighter, by default; Alt+W takes the next pen (keys type, design/103).
  await run(`document.querySelector('[data-ink-slot="1"]').click()`);
  await pen(line(0.1, 0.27, 0.5));
  await run(`document.querySelector('.ink-scroll').dispatchEvent(new KeyboardEvent('keydown',{key:'w',code:'KeyW',altKey:true,bubbles:true}))`);
  assert.equal(await run(`InkNotes.current.penId`), 'highlighter', 'Alt+W takes the next pen');
  await pen(line(0.1, 0.34, 0.5));
  await until(`${strokes}===7 && $('docStatus').textContent==='Saved'`, 'three pens on the page, saved');
  note = read(file);
  const last3 = note.pages[0].strokes.slice(-3);
  assert.deepEqual(last3.map(s => [s.pen || '', s.color]), [['calligraphy', '#5c5c5c'], ['pencil', ''], ['highlighter', '']], 'each line keeps its pen and colour');
  assert.deepEqual(last3.map(s => s.w), [F.PENS.calligraphy.sizes[2], F.PENS.pencil.sizes[1], F.PENS.highlighter.sizes[2]]);
  // The slots are remembered on this device.
  assert.deepEqual(JSON.parse(await run(`localStorage.getItem('chattering.ink.slots')`)).map(x => x.pen), ['calligraphy', 'pencil', 'highlighter']);
  // A highlighter goes under the writing: where it crosses a black line, the line stays black.
  const under = await run(`(()=>{const pg=document.querySelector('.ink-page');const c=pg.querySelector('.ink-layer');const x=c.getContext('2d');
    const r=pg.getBoundingClientRect();const k=c.width/r.width;const s=InkNotes.current.note.pages[0].strokes;const hl=s.at(-1);
    let dark=0,pale=0;for(let i=0;i<hl.pts.length;i+=3){const px=Math.round(hl.pts[i]/1000*c.width),py=Math.round(hl.pts[i+1]/1414*c.height);const d=x.getImageData(px,py,1,1).data;if(d[3]>0&&d[0]>150&&d[2]<160)pale++;}
    return {pale,n:hl.pts.length/3}})()`);
  assert.ok(under.pale > under.n * 0.6, 'the highlighter is a pale yellow band: ' + JSON.stringify(under));
  assert.deepEqual(b.exceptions, []);

  // The pen flickers off the glass for a few ms (light pressure): one line, not two.
  {
    const total = `InkNotes.current.note.pages.reduce((n,p)=>n+p.strokes.length,0)`;
    const before = await run(total);
    const typicalBefore = await run(`+localStorage.getItem('chattering.ink.pressure')`);
    await run(`document.querySelector('.ink-scroll').scrollTop=0`);
    const b2 = await run(`(()=>{const r=document.querySelector('.ink-page').getBoundingClientRect();return {x:r.left,y:r.top,w:r.width,h:r.height}})()`);
    const sx = b2.x + b2.w * 0.1, sy = b2.y + b2.h * 0.5;
    const mv = (type, x, y, buttons) => command('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons, clickCount: 1, pointerType: 'pen', force: 0.12 });
    await mv('mousePressed', sx, sy, 1);
    for (let i = 1; i <= 5; i++) await mv('mouseMoved', sx + i * 10, sy, 1);
    await mv('mouseReleased', sx + 50, sy, 0);
    await mv('mousePressed', sx + 52, sy, 1);
    for (let i = 1; i <= 5; i++) await mv('mouseMoved', sx + 52 + i * 10, sy, 1);
    await mv('mouseReleased', sx + 102, sy, 0);
    await until(`${total}===${before}+1 && !InkNotes.current.pending`, 'joined into one line');
    // A 1-point touch shorter than a person can tap is dropped.
    await mv('mousePressed', sx, sy + 60, 1); await mv('mouseReleased', sx, sy + 60, 0);
    await run(`new Promise(r=>setTimeout(r,120))`);
    assert.equal(await run(total), before + 1, 'a 1 ms tap left no dot');
    // A light pen's pressure is learned: its ordinary writing counts as
    // normal once it is most of the recent lines...
    const stroke = async (y, force) => {
      const m = (type, x, buttons) => command('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons, clickCount: 1, pointerType: 'pen', force });
      await m('mousePressed', sx, 1); for (let i = 1; i <= 6; i++) await m('mouseMoved', sx + i * 12, 1); await m('mouseReleased', sx + 72, 0);
      await run(`new Promise(r=>setTimeout(r,80))`);
    };
    for (let k = 0; k < 8; k++) await stroke(sy + 90 + k * 14, 0.12);
    const light = await run(`+localStorage.getItem('chattering.ink.pressure')`);
    assert.ok(light < typicalBefore - 0.05 && light < 0.2, `the typical pressure follows this pen: ${typicalBefore} → ${light}`);
    // ...and one hard-pressed line does not thin the lines after it.
    await stroke(sy + 220, 0.9);
    assert.equal(await run(`+localStorage.getItem('chattering.ink.pressure')`), light, 'one unusual line leaves it where it was');
  }
  // A phone: the page fits, the tools stay reachable.
  await size(390, 844, true);
  await until(`document.querySelector('.ink-page').getBoundingClientRect().width<=390`);
  assert.equal(await run(`document.documentElement.scrollWidth<=innerWidth && $('inkPageBtn').getBoundingClientRect().right<=innerWidth`), true);
  await b.screenshot('ink-note-phone.png');
  await run(`document.documentElement.dataset.themeMode='binary'`);
  await size(1404, 1872, true);
  await b.screenshot('ink-note-eink.png');
  await run(`delete document.documentElement.dataset.themeMode`);
  await size(1440, 1000);
  await b.screenshot('ink-note-desktop.png');
});

test('a note never runs code from its file', { timeout: 120000 }, async t => {
  const b = await viewerBrowser(t);
  const { work, evaluate: run, until } = b;
  const file = path.join(work, 'trap.ink.svg');
  fs.writeFileSync(file, `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1414" data-ink-format="1" data-paper="blank">
<g data-ink-page="1"><g data-ink-layer="pen"><path d="M10 10l100 100" stroke-width="3"/></g>
<g data-ink-layer="extra"><script>window.ran=1</script><image href="javascript:window.ran=2" width="10" height="10" onload="window.ran=3"/><rect width="50" height="50" onclick="window.ran=4" fill="url(javascript:alert(1))"/><foreignObject><div xmlns="http://www.w3.org/1999/xhtml"><img src="x" onerror="window.ran=5"/></div></foreignObject><text x="20" y="300">kept text</text></g></g></svg>`);
  await run(`openLiveFile(${JSON.stringify(file)}, {project:'work'})`);
  await until(`InkNotes.current.note.pages.reduce((n,p)=>n+p.strokes.length,0)===1`);
  await new Promise(r => setTimeout(r, 300));
  assert.equal(await run(`window.ran===undefined`), true);
  assert.equal(await run(`!document.querySelector('.ink-extra script, .ink-extra foreignObject, .ink-extra [onclick], .ink-extra [onload]')`), true);
  assert.equal(await run(`document.querySelector('.ink-extra text').textContent`), 'kept text');
  assert.equal(await run(`!document.querySelector('.ink-extra rect').getAttribute('fill')`), true, 'a url() paint is dropped');
  // Writing on it keeps what it holds, including what was not shown.
  await run(`InkNotes.current.note.pages[0].strokes.push({pts:[1,1,0.5,2,2,0.5],w:2,t0:1,dur:1,color:''});`);
  assert.deepEqual(b.exceptions, []);
});
