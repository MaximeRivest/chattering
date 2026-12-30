'use strict';
// Infinite canvas + live blackboard sync (Chromium E2E against a real server).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { setTimeout: wait } = require('node:timers/promises');
const F = require('../ink-format.js');
const { viewerBrowser } = require('./helpers/viewer-browser');

async function otherScreen(b) {
  const browserContextId = (await b.browser('Target.createBrowserContext')).result.browserContextId;
  const targetId = (await b.browser('Target.createTarget', { url: 'about:blank', newWindow: true, browserContextId })).result.targetId;
  const sid = (await b.browser('Target.attachToTarget', { targetId, flatten: true })).result.sessionId;
  const run = async expression => {
    const m = await b.browser('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sid);
    assert.ok(!m.error && !m.result?.exceptionDetails, JSON.stringify(m));
    return m.result.result.value;
  };
  await b.browser('Runtime.enable', {}, sid);
  await b.browser('Page.navigate', { url: b.base + '/?token=' + b.token }, sid);
  await until(() => run(`typeof load==='function' && !!window.InkLive`).catch(() => false), 'second screen opens');
  return { run, sid };
}
async function until(fn, why, ms = 8000) {
  const start = Date.now();
  do { if (await fn()) return; await wait(20); } while (Date.now() - start < ms);
  assert.fail(why);
}

test('infinite canvas: 2D pan, pinch/wheel zoom, world-constant pen, HUD holes, text/lasso/erase in negative space, export, layout switch', { timeout: 60000 }, async t => {
  const b = await viewerBrowser(t);
  const { evaluate: run, command, size } = b;
  await size(1280, 900, true);
  // Install a lightweight Android-bridge stub to verify HUD holes + world-space width scaling.
  await run(`window.__inkBridge = { regions: [], holes: '', widths: [], enabled: false };
    window.ChatteringInk = {
      setPixelRatio() {},
      setRegion(l,t,r,b) { window.__inkBridge.regions.push([l,t,r,b]); },
      setHoles(h) { window.__inkBridge.holes = h; },
      setErase() {},
      setPen() {},
      setWidth(w) { window.__inkBridge.widths.push(w); },
      setPressureTypical() {},
      setEnabled(on) { window.__inkBridge.enabled = on; },
      clearLive() {}, strokeDrawn() {}, clearAll() {},
    }; true`);

  const file = await run(`InkNotes.create('')`);
  await until(() => run(`!!InkNotes.current && !!document.querySelector('.ink-board') && $('docStatus').textContent==='Saved'`), 'canvas opens');
  assert.equal(await run(`InkNotes.current.note.layout`), 'canvas', 'default new note is infinite canvas');
  assert.equal(await run(`document.querySelector('.ink-view').dataset.layout`), 'canvas');
  assert.equal(await run(`!document.querySelector('.ink-hud').hidden`), true, 'HUD is visible in canvas mode');
  assert.equal(F.parse(fs.readFileSync(file, 'utf8')).layout, 'canvas', 'saved SVG on disk carries data-layout="canvas"');

  // Verify HUD rectangle is carved out of Android's fast-ink region via setHoles.
  await until(() => run(`window.__inkBridge.holes.length > 0`), 'HUD hole reported to native bridge');
  const hudInHoles = await run(`(()=>{
    const r = document.querySelector('.ink-hud').getBoundingClientRect();
    const holes = window.__inkBridge.holes.split(';').filter(Boolean).map(s => s.split(',').map(Number));
    return holes.some(h => h[0] <= r.left + 2 && h[1] <= r.top + 2 && h[2] >= r.right - 2 && h[3] >= r.bottom - 2);
  })()`);
  assert.equal(hudInHoles, true, 'HUD is protected from stylus strokes by setHoles');

  // Record base pen width reported to native bridge at 100% zoom, then disable mock bridge
  // so browser pen/mouse/touch events drive the canvas directly.
  const baseWidth = await run(`window.__inkBridge.widths.at(-1)`);
  assert.ok(baseWidth > 0, 'native width set');

  const stage = await run(`(()=>{const r=document.querySelector('.ink-scroll').getBoundingClientRect();return {x:r.left,y:r.top,w:r.width,h:r.height}})()`);
  const cx = stage.x + stage.w / 2, cy = stage.y + stage.h / 2;

  // 1-finger diagonal pan into negative coordinates (drag down-right moves camera up-left into x<0, y<0).
  await command('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ id: 1, x: cx - 150, y: cy - 120 }] });
  for (let i = 1; i <= 8; i++) {
    await command('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ id: 1, x: cx - 150 + i * 45, y: cy - 120 + i * 32 }] });
  }
  await command('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await until(() => run(`InkNotes.current.cam.x < -250 && InkNotes.current.cam.y < -180`), '1-finger diagonal pan moved camera into negative space');
  // Stop any residual inertia before measuring.
  await run(`InkNotes.current.setCamera(InkNotes.current.cam.x, InkNotes.current.cam.y, 1, { user: false, settle: true }); true`);
  assert.equal(await run(`InkNotes.current.note.pages[0].strokes.length`), 0, 'finger panned without writing');

  // Write a stroke with pen in negative coordinates!
  const penDrag = async (pts, kind = 'pen') => {
    const [x0, y0] = pts[0];
    await command('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x0, y: y0, pointerType: kind });
    await command('Input.dispatchMouseEvent', { type: 'mousePressed', x: x0, y: y0, button: 'left', buttons: 1, clickCount: 1, pointerType: kind, force: 0.5 });
    for (const [x, y] of pts.slice(1)) await command('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1, pointerType: kind, force: 0.6 });
    const [xn, yn] = pts[pts.length - 1];
    await command('Input.dispatchMouseEvent', { type: 'mouseReleased', x: xn, y: yn, button: 'left', buttons: 0, clickCount: 1, pointerType: kind });
  };
  await penDrag([[stage.x + 80, stage.y + 70], [stage.x + 140, stage.y + 90], [stage.x + 210, stage.y + 110]]);
  await until(() => run(`InkNotes.current.note.pages[0].strokes.length === 1 && !InkNotes.current.pending`), 'pen stroke committed');
  const s0 = await run(`InkNotes.current.note.pages[0].strokes[0].pts.slice(0, 2)`);
  assert.ok(s0[0] < -100 && s0[1] < -50, 'stroke landed in negative world coordinates: ' + JSON.stringify(s0));
  await until(() => run(`$('docStatus').textContent === 'Saved'`), 'negative-coord stroke saved');
  const savedSvg = fs.readFileSync(file, 'utf8');
  assert.match(savedSvg, /viewBox="-\d+ -\d+ /, 'saved SVG viewBox frames negative world coordinates');

  // 2-finger pinch zoom (spread apart -> GPU CSS transform runs with zero mid-pinch tile reset, then settles crisply).
  await wait(260); // past PALM_MS (220ms)
  const tileZoomBeforePinch = await run(`InkNotes.current.tileZoom`);
  const midWorldBefore = await run(`(()=>{const v=InkNotes.current,r=v.scroll.getBoundingClientRect();return [v.cam.x+(${cx}-r.left)/v.cam.zoom,v.cam.y+(${cy}-r.top)/v.cam.zoom]})()`);
  await command('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ id: 10, x: cx - 60, y: cy }, { id: 11, x: cx + 60, y: cy }] });
  for (let i = 1; i <= 6; i++) {
    await command('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ id: 10, x: cx - 60 - i * 20, y: cy }, { id: 11, x: cx + 60 + i * 20, y: cy }] });
  }
  const midPinch = await run(`({ tf: document.querySelector('.ink-cam-layer').style.transform, tileZoom: InkNotes.current.tileZoom, zoom: InkNotes.current.cam.zoom })`);
  assert.match(midPinch.tf, /^translate3d\(.+scale\(/, 'pinch drives GPU CSS transform on .ink-cam-layer');
  assert.equal(midPinch.tileZoom, tileZoomBeforePinch, 'tiles do NOT re-rasterize mid-pinch');
  await command('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await until(() => run(`InkNotes.current.cam.zoom > 1.8 && Math.abs(InkNotes.current.tileZoom - InkNotes.current.cam.zoom) < 1e-3 && document.querySelector('.ink-cam-layer').style.transform === ''`), 'pinch zoom settled crisply without residual transform');
  const midWorldAfter = await run(`(()=>{const v=InkNotes.current,r=v.scroll.getBoundingClientRect();return [v.cam.x+(${cx}-r.left)/v.cam.zoom,v.cam.y+(${cy}-r.top)/v.cam.zoom]})()`);
  assert.ok(Math.hypot(midWorldAfter[0] - midWorldBefore[0], midWorldAfter[1] - midWorldBefore[1]) < 8, 'pinch midpoint stayed anchored in world space');

  // Verify world-constant pen thickness: native bridge width scaled proportionally with zoom!
  const zoomedWidth = await run(`window.__inkBridge.widths.at(-1)`);
  const curZoom = await run(`InkNotes.current.cam.zoom`);
  assert.ok(Math.abs(zoomedWidth - baseWidth * curZoom) < 0.5, `pen width scales with zoom (${zoomedWidth} vs ${baseWidth * curZoom})`);

  // Switch to desktop mode for mouse wheel pan, Ctrl+wheel zoom, and Space+drag pan.
  await size(1280, 900, false);
  const beforeWheel = await run(`({ x: InkNotes.current.cam.x, y: InkNotes.current.cam.y, z: InkNotes.current.cam.zoom })`);
  await command('Input.dispatchMouseEvent', { type: 'mouseWheel', x: cx, y: cy, deltaX: 120, deltaY: 80 });
  await until(() => run(`InkNotes.current.cam.x > ${beforeWheel.x} + 20 && InkNotes.current.cam.y > ${beforeWheel.y} + 15`), 'wheel pans 2D');
  const zBeforeWheel = await run(`InkNotes.current.cam.zoom`);
  await command('Input.dispatchMouseEvent', { type: 'mouseWheel', x: cx, y: cy, deltaX: 0, deltaY: 160, modifiers: 2 });
  await until(() => run(`InkNotes.current.cam.zoom < ${zBeforeWheel} * 0.8`), 'Ctrl+wheel zooms out');

  // Hand (Pan) tool on desktop: left-drag moves camera with 0 new strokes and disables native nib while active.
  assert.equal(await run(`!document.querySelector('[data-ink-tool=pan]').hidden`), true, 'Pan tool visible in canvas mode');
  await run(`document.querySelector('[data-ink-tool=pan]').click()`);
  assert.equal(await run(`InkNotes.current.tool`), 'pan');
  assert.equal(await run(`window.__inkBridge.enabled`), false, 'native ink disabled while Hand tool is active');
  const beforeHandPan = await run(`({ x: InkNotes.current.cam.x, y: InkNotes.current.cam.y, n: InkNotes.current.note.pages[0].strokes.length })`);
  await command('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'left', buttons: 1, clickCount: 1, pointerType: 'mouse' });
  await command('Input.dispatchMouseEvent', { type: 'mouseMoved', x: cx - 120, y: cy - 70, button: 'left', buttons: 1, pointerType: 'mouse' });
  await command('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx - 120, y: cy - 70, button: 'left', buttons: 0, clickCount: 1, pointerType: 'mouse' });
  await until(() => run(`InkNotes.current.cam.x > ${beforeHandPan.x} + 30 && InkNotes.current.cam.y > ${beforeHandPan.y} + 15`), 'Hand tool left-drag pans 2D');
  assert.equal(await run(`InkNotes.current.note.pages[0].strokes.length`), beforeHandPan.n, 'Hand tool panned without drawing a stroke');
  // Alt+H toggles back to Pen tool and re-enables native ink.
  await run(`InkNotes.current.root.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyH', key: 'h', altKey: true, bubbles: true, cancelable: true })); true`);
  assert.equal(await run(`InkNotes.current.tool`), 'pen', 'Alt+H toggles back to pen');
  assert.equal(await run(`window.__inkBridge.enabled`), true, 'native ink re-enabled on return to pen');

  // Middle-button mouse drag pans smoothly on desktop.
  const beforeMidPan = await run(`({ x: InkNotes.current.cam.x, y: InkNotes.current.cam.y })`);
  await command('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'middle', buttons: 4, clickCount: 1, pointerType: 'mouse' });
  await command('Input.dispatchMouseEvent', { type: 'mouseMoved', x: cx - 100, y: cy - 60, button: 'middle', buttons: 4, pointerType: 'mouse' });
  await command('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx - 100, y: cy - 60, button: 'middle', buttons: 0, pointerType: 'mouse' });
  await until(() => run(`InkNotes.current.cam.x > ${beforeMidPan.x} + 20 && InkNotes.current.cam.y > ${beforeMidPan.y} + 10`), 'middle-drag pans 2D');

  // HUD controls: 100% reset, +, -, Fit, ↩ Writing pill when lost in empty space, and Fit ↔ Latest on wide boards.
  await run(`InkNotes.current.setCamera(9000, 9000, 1, { user: true, settle: true }); true`);
  await until(() => run(`!$('inkBackToInk').hidden`), '↩ Writing pill appears when panned away from all writing');
  await run(`$('inkBackToInk').click()`);
  await until(() => run(`$('inkBackToInk').hidden && InkNotes.current.cam.x < 500`), '↩ Writing jumps back to writing');
  // Clicking 100% while in empty void also jumps back to writing at 100%.
  await run(`InkNotes.current.setCamera(9000, 9000, 2, { user: true, settle: true }); true`);
  assert.equal(await run(`!$('inkBackToInk').hidden`), true);
  await run(`$('inkZoomPct').click()`);
  assert.equal(await run(`InkNotes.current.cam.zoom`), 1, 'clicking % resets zoom to 100%');
  assert.equal(await run(`$('inkBackToInk').hidden`), true, 'clicking 100% from void returns to writing');
  await run(`$('inkZoomIn').click()`);
  assert.ok(await run(`InkNotes.current.cam.zoom > 1.3`), '+ zooms in snappily');
  await run(`$('inkFit').click()`);
  const framed = await run(`(()=>{
    const v=InkNotes.current, s=v.note.pages[0].strokes[0], r=v.scroll.getBoundingClientRect();
    const sx=(s.pts[0]-v.cam.x)*v.cam.zoom, sy=(s.pts[1]-v.cam.y)*v.cam.zoom;
    return sx > 0 && sx < r.width && sy > 0 && sy < r.height;
  })()`);
  assert.equal(framed, true, 'Fit frames negative-coord strokes cleanly inside the viewport');

  // Wide board: Fit zooms out (< 0.7) and flips to "Latest"; second click jumps back to latest writing at ~100%!
  await run(`InkNotes.current.setCamera(3600, 100, 1, { user: true, settle: true }); true`);
  await penDrag([[stage.x + 120, stage.y + 120], [stage.x + 220, stage.y + 150]], 'mouse');
  await until(() => run(`InkNotes.current.note.pages[0].strokes.length === 2`), 'distant second stroke added');
  await run(`$('inkFit').click()`);
  const fitAll = await run(`({ zoom: InkNotes.current.cam.zoom, label: $('inkFit').textContent })`);
  assert.ok(fitAll.zoom < 0.7, 'Fit zoomed out to frame wide board: ' + fitAll.zoom);
  assert.equal(fitAll.label, 'Latest', 'Fit button switches to Latest on large board');
  await run(`$('inkFit').click()`);
  const fitLatest = await run(`({ zoom: InkNotes.current.cam.zoom, label: $('inkFit').textContent, cx: InkNotes.current.cam.x })`);
  assert.ok(fitLatest.zoom >= 0.75, 'Second click (Latest) zoomed into readable scale: ' + fitLatest.zoom);
  assert.ok(fitLatest.cx > 2500, 'Second click (Latest) centered on the latest distant stroke');
  assert.equal(fitLatest.label, 'Fit', 'Button returns to Fit');
  // Undo the distant stroke, then verify 3-finger tap Redo restores it WITHOUT nudging or zooming the camera!
  await run(`$('inkUndo').click()`);
  assert.equal(await run(`InkNotes.current.note.pages[0].strokes.length`), 1, 'undo removed distant stroke');
  await size(1280, 900, true);
  await run(`InkNotes.current.webPen = true; InkNotes.current.nativeOn = false; true`);
  const camBefore3 = await run(`({ x: InkNotes.current.cam.x, y: InkNotes.current.cam.y, z: InkNotes.current.cam.zoom })`);
  await command('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [
    { id: 31, x: cx - 50, y: cy, radiusX: 8, radiusY: 8 }, { id: 32, x: cx, y: cy, radiusX: 8, radiusY: 8 }, { id: 33, x: cx + 50, y: cy, radiusX: 8, radiusY: 8 },
  ] });
  await wait(40);
  await command('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await until(() => run(`InkNotes.current.note.pages[0].strokes.length === 2`), '3-finger tap redid stroke');
  const camAfter3 = await run(`({ x: InkNotes.current.cam.x, y: InkNotes.current.cam.y, z: InkNotes.current.cam.zoom })`);
  assert.deepEqual(camAfter3, camBefore3, '3-finger redo tap did not pan or zoom the canvas');
  await run(`InkNotes.current.webPen = false; true`);
  // Undo that distant stroke again so subsequent negative-coord tests stay focused on stroke 0.
  await run(`$('inkUndo').click()`);
  await size(1280, 900, false);
  await run(`$('inkFit').click()`);

  // Multi-scale paper rendering across all 4 papers & both normal + binary e-ink themes at multiple zooms.
  await run(`(async () => {
    const v = InkNotes.current;
    const prevMode = document.documentElement.dataset.themeMode || '';
    for (const mode of ['', 'binary']) {
      if (mode) document.documentElement.dataset.themeMode = mode; else delete document.documentElement.dataset.themeMode;
      for (const paper of ['grid', 'dots', 'lines', 'blank']) {
        v.note.paper = paper;
        for (const z of [0.22, 1, 2.6]) { v.setCamera(-120, -80, z, { user: false, settle: true }); }
      }
    }
    if (prevMode) document.documentElement.dataset.themeMode = prevMode; else delete document.documentElement.dataset.themeMode;
    v.note.paper = 'dots';
    v.setCamera(v.cam.x, v.cam.y, 1, { user: false, settle: true });
    $('inkFit').click();
  })()`);

  // Typed text in negative coordinates.
  await run(`document.querySelector('[data-ink-tool=text]').click()`);
  const tx = cx - 40, ty = cy + 90;
  await command('Input.dispatchMouseEvent', { type: 'mousePressed', x: tx, y: ty, button: 'left', buttons: 1, clickCount: 1, pointerType: 'mouse' });
  await command('Input.dispatchMouseEvent', { type: 'mouseReleased', x: tx, y: ty, button: 'left', buttons: 0, clickCount: 1, pointerType: 'mouse' });
  await until(() => run(`!!InkNotes.current.edit`), 'text box opened on canvas');
  await run(`InkNotes.current.edit.ta.value='Blackboard note'; InkNotes.current.edit.ta.dispatchEvent(new Event('input')); InkNotes.current.edit.ta.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'})); true`);
  await until(() => run(`!InkNotes.current.edit && document.querySelector('.ink-canvas-svg .ink-typed text')?.textContent==='Blackboard note'`), 'typed text rendered in SVG layer');

  // Lasso select + move further into negative space (no A4 clamping!) + copy/paste.
  await run(`document.querySelector('[data-ink-tool=lasso]').click()`);
  const sp = await run(`(()=>{const v=InkNotes.current,s=v.note.pages[0].strokes[0],r=v.scroll.getBoundingClientRect();
    const xs=[], ys=[]; for(let k=0;k<s.pts.length;k+=3){xs.push(r.left+(s.pts[k]-v.cam.x)*v.cam.zoom);ys.push(r.top+(s.pts[k+1]-v.cam.y)*v.cam.zoom);}
    return { x0: Math.min(...xs)-30, y0: Math.min(...ys)-30, x1: Math.max(...xs)+30, y1: Math.max(...ys)+30 };
  })()`);
  await penDrag([[sp.x0, sp.y0], [sp.x1, sp.y0], [sp.x1, sp.y1], [sp.x0, sp.y1], [sp.x0, sp.y0]], 'mouse');
  await until(() => run(`!!InkNotes.current.sel && InkNotes.current.sel.list.length === 1`), 'lasso selected stroke in negative coords');
  const beforeMoveX = await run(`InkNotes.current.note.pages[0].strokes[0].pts[0]`);
  const midX = (sp.x0 + sp.x1) / 2, midY = (sp.y0 + sp.y1) / 2;
  await penDrag([[midX, midY], [midX - 60, midY - 40]], 'mouse');
  await until(() => run(`InkNotes.current.note.pages[0].strokes[0].pts[0] < ${beforeMoveX} - 20`), 'lasso drag moved freely into deeper negative space');
  await run(`document.querySelector('[data-sel=done]').click()`);

  // Eraser removes stroke using spatial grid; undo restores it.
  await run(`document.querySelector('[data-ink-tool=eraser]').click()`);
  const ep = await run(`(()=>{const v=InkNotes.current,s=v.note.pages[0].strokes[0],r=v.scroll.getBoundingClientRect();
    return [r.left+(s.pts[0]-v.cam.x)*v.cam.zoom, r.top+(s.pts[1]-v.cam.y)*v.cam.zoom];
  })()`);
  await penDrag([[ep[0] - 10, ep[1]], [ep[0] + 10, ep[1]]], 'mouse');
  await until(() => run(`InkNotes.current.note.pages[0].strokes.length === 0`), 'eraser deleted stroke on canvas');
  await run(`$('inkUndo').click()`);
  assert.equal(await run(`InkNotes.current.note.pages[0].strokes.length`), 1, 'undo restored erased stroke');

  // PNG export covers negative world coords cleanly.
  const pngSize = await run(`InkNotes.pageImage(0).then(b => b ? b.size : 0)`);
  assert.ok(pngSize > 500, 'canvas PNG export succeeded: ' + pngSize + ' bytes');

  // Surface switcher: canvas -> pages preserves strokes & text (shifted to positive coords), hides Pan tool and resets tool to Pen, undo returns to canvas!
  await run(`document.querySelector('[data-ink-tool=pan]').click()`);
  assert.equal(await run(`InkNotes.current.tool`), 'pan');
  await run(`$('inkPageBtn').click(); document.querySelector('[data-ink-layout=pages]').click()`);
  await until(() => run(`InkNotes.current.note.layout === 'pages' && document.querySelectorAll('.ink-page').length >= 1`), 'switched to A4 pages');
  assert.equal(await run(`document.querySelector('[data-ink-tool=pan]').hidden`), true, 'Pan tool hidden in A4 pages mode');
  assert.equal(await run(`InkNotes.current.tool`), 'pen', 'tool reset from pan to pen in pages mode');
  assert.equal(await run(`document.querySelector('[data-ink-slot="0"]').getAttribute('aria-pressed')`), 'true', 'active pen slot highlighted after pan->pages reset');
  assert.equal(await run(`InkNotes.current.note.pages.reduce((n,p)=>n+p.strokes.length,0)`), 1, 'stroke preserved across canvas -> pages');
  assert.equal(await run(`InkNotes.current.note.pages.reduce((n,p)=>n+p.texts.length,0)`), 1, 'text preserved across canvas -> pages');
  assert.ok(await run(`InkNotes.current.note.pages[0].strokes[0].pts[0] >= 0`), 'negative stroke shifted onto positive page coordinates');
  await run(`$('inkUndo').click()`);
  await until(() => run(`InkNotes.current.note.layout === 'canvas' && !!document.querySelector('.ink-board')`), 'undo restored infinite canvas');

  assert.deepEqual(b.exceptions, []);
});

test('live blackboard sync: Follow tracks active peer pan/zoom + live wet pen; manual pan unlocks Follow with peer frame; click re-locks', { timeout: 60000 }, async t => {
  const b = await viewerBrowser(t);
  const tablet = b.evaluate;
  const { run: desk } = await otherScreen(b);
  const file = await tablet(`InkNotes.create('')`);
  await until(() => tablet(`$('inkConnection').textContent === 'Live · 1'`), 'tablet connected');
  await desk(`openLiveFile(${JSON.stringify(file)}, {})`);
  await until(async () => (await tablet(`$('inkConnection').textContent === 'Live · 2'`)) && await desk(`InkNotes.current?.live?.ready && !$('inkFollow').hidden`), 'both connected and Follow HUD visible');
  assert.equal(await desk(`InkNotes.current.follow && $('inkFollow').getAttribute('aria-pressed')==='true'`), true, 'Follow enabled by default');

  // Tablet pans far away to (-700, -500) at 1.6x zoom and begins writing!
  await tablet(`InkNotes.current.setCamera(-700, -500, 1.6, { user: true, settle: true }); true`);
  const tabletCenter = await tablet(`(()=>{const v=InkNotes.current,r=v.scroll.getBoundingClientRect();return [v.cam.x+r.width/(2*v.cam.zoom),v.cam.y+r.height/(2*v.cam.zoom)]})()`);
  await until(async () => {
    const dc = await desk(`(()=>{const v=InkNotes.current,r=v.scroll.getBoundingClientRect();return [v.cam.x+r.width/(2*v.cam.zoom),v.cam.y+r.height/(2*v.cam.zoom)]})()`);
    return Math.hypot(dc[0] - tabletCenter[0], dc[1] - tabletCenter[1]) < 30;
  }, 'desk smoothly glided to follow tablet camera');

  // Tablet streams live moving pen stroke -> desk shows wet ink on .ink-remote-board BEFORE lift!
  const pt = await tablet(`(()=>{const r=InkNotes.current.scroll.getBoundingClientRect();return [r.left+r.width*0.4,r.top+r.height*0.4]})()`);
  await b.command('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt[0], y: pt[1], pointerType: 'pen', button: 'left', buttons: 1, clickCount: 1, force: 0.5 });
  await wait(25);
  await b.command('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt[0] + 120, y: pt[1] + 50, pointerType: 'pen', button: 'left', buttons: 1, clickCount: 1, force: 0.6 });
  await until(() => desk(`document.querySelector('.ink-remote-board')?.dataset.wet === '1' && InkNotes.current.wetCanvas.size === 1`), 'desk sees moving wet stroke on canvas');
  await b.command('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt[0] + 140, y: pt[1] + 60, pointerType: 'pen', button: 'left', buttons: 0, clickCount: 1 });
  await until(() => desk(`InkNotes.current.note.pages[0].strokes.length === 1 && !document.querySelector('.ink-remote-board').dataset.wet`), 'committed stroke replaces wet ink on desk');

  // User pans manually on desk -> Follow immediately unlocks and stays independent while tablet moves elsewhere!
  await desk(`(()=>{
    const sc = InkNotes.current.scroll, r = sc.getBoundingClientRect();
    sc.dispatchEvent(new WheelEvent('wheel', { clientX: r.left+200, clientY: r.top+200, deltaX: 400, deltaY: 300, bubbles: true, cancelable: true }));
    return true;
  })()`);
  await until(() => desk(`InkNotes.current.follow === false && $('inkFollow').textContent === 'Follow' && $('inkFollow').getAttribute('aria-pressed') === 'false'`), 'manual pan unlocked Follow');
  const deskPos = await desk(`({ x: InkNotes.current.cam.x, y: InkNotes.current.cam.y })`);

  // Tablet pans way off to (+1200, +900) -> desk must NOT move, and peer viewport is tracked.
  await tablet(`InkNotes.current.setCamera(1200, 900, 1, { user: true, settle: true }); true`);
  await until(() => desk(`[...InkNotes.current.peers.values()].some(p => p.cx > 1200)`), 'desk received updated peer viewport');
  await wait(150);
  const deskStill = await desk(`({ x: InkNotes.current.cam.x, y: InkNotes.current.cam.y })`);
  assert.ok(Math.hypot(deskStill.x - deskPos.x, deskStill.y - deskPos.y) < 1, 'desk camera stayed independent while Follow is off');

  // Clicking Follow re-locks and glides right to tablet's new location!
  await desk(`$('inkFollow').click()`);
  assert.equal(await desk(`InkNotes.current.follow`), true, 'Follow re-locked');
  const tabletCenter2 = await tablet(`(()=>{const v=InkNotes.current,r=v.scroll.getBoundingClientRect();return [v.cam.x+r.width/(2*v.cam.zoom),v.cam.y+r.height/(2*v.cam.zoom)]})()`);
  await until(async () => {
    const dc = await desk(`(()=>{const v=InkNotes.current,r=v.scroll.getBoundingClientRect();return [v.cam.x+r.width/(2*v.cam.zoom),v.cam.y+r.height/(2*v.cam.zoom)]})()`);
    return Math.hypot(dc[0] - tabletCenter2[0], dc[1] - tabletCenter2[1]) < 30;
  }, 'clicking Follow glided desk back to tablet');

  // Tablet leaves -> desk clears peer frame and hides Follow button.
  await tablet(`goHome()`);
  await until(() => desk(`InkNotes.current.peers.size === 0 && $('inkFollow').hidden`), 'Follow hides when alone');
  assert.deepEqual(b.exceptions, []);
});

test('live pen hover & laser pointer: air-circling trail, Pan hover/down transitions, native bridge debounce, and local hover toggle', { timeout: 60000 }, async t => {
  const b = await viewerBrowser(t);
  const tablet = b.evaluate;
  const { run: desk } = await otherScreen(b);
  const file = await tablet(`InkNotes.create('')`);
  await until(() => tablet(`$('inkConnection').textContent === 'Live · 1'`), 'tablet connected');
  await desk(`openLiveFile(${JSON.stringify(file)}, {})`);
  await until(async () => (await tablet(`InkNotes.current?.live?.cursorReady`)) && await desk(`InkNotes.current?.live?.cursorReady`), 'both screens negotiated cursor capability');

  // Air-circling pen hover on tablet -> desk shows remote hover pointer with fading trail, never marks wet ink.
  const pt = await tablet(`(()=>{const r=InkNotes.current.scroll.getBoundingClientRect();return [r.left+r.width*0.45,r.top+r.height*0.45]})()`);
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2;
    const x = pt[0] + Math.cos(a) * 40, y = pt[1] + Math.sin(a) * 40;
    await tablet(`InkNotes.current.scroll.dispatchEvent(new PointerEvent('pointermove', { clientX: ${x}, clientY: ${y}, pointerType: 'pen', pointerId: 11, buttons: 0, bubbles: true }))`);
    await wait(24);
  }
  await until(() => desk(`(()=>{const c=[...InkNotes.current.remoteCursors.values()][0]; return !!(c && c.state==='hover' && c.tool==='pen' && c.trail.length>=2)})()`), 'desk received hovering pen with air-circling trail');
  assert.equal(await tablet(`!!InkNotes.current.localCursor && InkNotes.current.localCursor.state==='hover' && InkNotes.current.localCursor.tool==='pen'`), true, 'tablet displays local pen hover ring');
  assert.equal(await desk(`document.querySelector('.ink-remote-board')?.dataset.wet || ''`), '', 'hover cursor does not falsely mark wet ink');

  // Switching to Pan tool updates local hover icon immediately and transitions hover -> down -> hover on computer.
  await tablet(`document.querySelector('[data-ink-tool=pan]').click()`);
  assert.equal(await tablet(`InkNotes.current.localCursor?.tool`), 'pan', 'local hover updated to pan tool');
  await tablet(`InkNotes.current.scroll.dispatchEvent(new PointerEvent('pointermove', { clientX: ${pt[0] + 12}, clientY: ${pt[1] + 12}, pointerType: 'pen', pointerId: 11, buttons: 0, bubbles: true }))`);
  await until(() => desk(`[...InkNotes.current.remoteCursors.values()][0]?.tool === 'pan' && [...InkNotes.current.remoteCursors.values()][0]?.state === 'hover'`), 'desk shows hovering pan cursor');

  await b.command('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt[0], y: pt[1], pointerType: 'pen', button: 'left', buttons: 1, clickCount: 1 });
  await wait(25);
  await b.command('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pt[0] + 60, y: pt[1] + 35, pointerType: 'pen', button: 'left', buttons: 1, clickCount: 1 });
  await until(() => desk(`[...InkNotes.current.remoteCursors.values()][0]?.tool === 'pan' && [...InkNotes.current.remoteCursors.values()][0]?.state === 'down'`), 'desk distinguishes pan touch-down from hover');
  assert.equal(await tablet(`InkNotes.current.localCursor`), null, 'local hover hides while touching down');
  await b.command('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt[0] + 60, y: pt[1] + 35, pointerType: 'pen', button: 'left', buttons: 0, clickCount: 1 });
  await until(() => desk(`[...InkNotes.current.remoteCursors.values()][0]?.state === 'hover'`), 'lifting pen in Pan tool transitions back to hover');

  // Android native bridge fileInkCursor: hover -> 60ms off debounce bridged by down(eraser) -> off clears cleanly.
  await tablet(`window.fileInkCursor(${Math.round(pt[0] * 10)}, ${Math.round(pt[1] * 10)}, 'hover', false)`);
  await until(() => desk(`[...InkNotes.current.remoteCursors.values()][0]?.state === 'hover'`), 'native hover delivered');
  await tablet(`window.fileInkCursor(0, 0, 'off', false)`);
  await wait(15);
  await tablet(`window.fileInkCursor(${Math.round((pt[0] + 20) * 10)}, ${Math.round((pt[1] + 20) * 10)}, 'down', true)`);
  await until(() => desk(`[...InkNotes.current.remoteCursors.values()][0]?.state === 'down' && [...InkNotes.current.remoteCursors.values()][0]?.tool === 'eraser'`), 'native hover-exit debounce bridged into eraser down without flicker');
  await tablet(`window.fileInkCursor(0, 0, 'off', false)`);
  await until(async () => (await tablet(`InkNotes.current.localCursor === null`)) && await desk(`(()=>{const c=[...InkNotes.current.remoteCursors.values()][0]; return !c || c.state==='off'})()`), 'native off clears cursor after debounce');

  // Local hover toggle in Page menu hides local ring on tablet while keeping remote laser pointer active!
  await tablet(`$('inkPageBtn').click(); $('inkHoverCursor').click(); $('inkPageBtn').click()`);
  assert.equal(await tablet(`InkNotes.current.localHover === false && localStorage.getItem('chattering.ink.hoverCursor') === '0'`), true, 'local hover preference saved off');
  await wait(270); // allow nativeCursorAt dedup window to pass before synthetic browser pen hover
  await tablet(`InkNotes.current.scroll.dispatchEvent(new PointerEvent('pointermove', { clientX: ${pt[0] - 20}, clientY: ${pt[1] - 10}, pointerType: 'pen', pointerId: 12, buttons: 0, bubbles: true }))`);
  await until(() => desk(`[...InkNotes.current.remoteCursors.values()][0]?.state === 'hover'`), 'remote laser pointer still works when local hover is off');
  assert.equal(await tablet(`InkNotes.current.localCursor`), null, 'local hover ring stays hidden when toggled off');

  // Pointer leave clears remote cursor.
  await tablet(`InkNotes.current.scroll.dispatchEvent(new PointerEvent('pointerleave', { pointerType: 'pen', pointerId: 12, bubbles: false }))`);
  await until(() => desk(`(()=>{const c=[...InkNotes.current.remoteCursors.values()][0]; return !c || c.state==='off'})()`), 'pointerleave clears remote cursor');

  // Re-enable local hover and verify it renders again.
  await tablet(`$('inkPageBtn').click(); $('inkHoverCursor').click(); $('inkPageBtn').click()`);
  await tablet(`InkNotes.current.scroll.dispatchEvent(new PointerEvent('pointermove', { clientX: ${pt[0]}, clientY: ${pt[1]}, pointerType: 'pen', pointerId: 12, buttons: 0, bubbles: true }))`);
  assert.equal(await tablet(`!!InkNotes.current.localCursor`), true, 're-enabling local hover restores local ring');

  assert.deepEqual(b.exceptions, []);
});

test('a live viewer draws each new segment once, without dropping the last hover point or joining across gaps', { timeout: 30000 }, async t => {
  const b = await viewerBrowser(t), tablet = b.evaluate;
  const { run: desk } = await otherScreen(b);
  const file = await tablet(`InkNotes.create('')`);
  await desk(`openLiveFile(${JSON.stringify(file)}, {})`);
  await until(async () => await tablet('InkNotes.current?.live?.cursorReady') && await desk('InkNotes.current?.live?.cursorReady'), 'both screens live');
  await desk(`(() => {
    const v = InkNotes.current, ctx = v.remoteCtx;
    v.setCamera(-100, -50, 1, { user: true, settle: true });
    window.paintCounts = { stroke: 0, clearRect: 0 };
    for (const key of Object.keys(paintCounts)) {
      const fn = ctx[key].bind(ctx);
      ctx[key] = (...args) => { paintCounts[key]++; return fn(...args); };
    }
    window.hasTipAt = (x, y) => {
      const c = v.root.querySelector('.ink-cursor-layer');
      if (!c) return false;
      const r = c.getBoundingClientRect(), s = v.scroll.getBoundingClientRect();
      const i = Math.round((s.left + x - r.left) * c.width / r.width);
      const j = Math.round((s.top + y - r.top) * c.height / r.height);
      return c.getContext('2d').getImageData(i, j, 1, 1).data[3] > 0;
    };
    window.hasLineAt = (x, y) => ctx.getImageData(x * devicePixelRatio, y * devicePixelRatio, 1, 1).data[3] > 0;
  })()`);
  // The bridge is already paced: even if the final two events arrive in
  // one task, a pause must leave the marker at the last reported point.
  await tablet(`(() => {
    const v = InkNotes.current, s = v.scroll.getBoundingClientRect();
    v.setCamera(0, 0, 1, { user: true, settle: true });
    for (const x of [120, 144]) fileInkCursor(10 * (s.left + x), 10 * (s.top + 90), 'hover', false);
  })()`);
  await until(() => desk(`hasTipAt(244, 140)`), 'last hover position is painted over the right world point');
  assert.deepEqual(await desk('paintCounts'), { stroke: 0, clearRect: 0 }, 'laser does not touch the board-sized wet layer');
  await tablet(`(() => {
    const send = (x, start) => InkNotes.current.live.preview({ page: 0, pen: 'ballpoint', w: 4, color: '', start,
      pts: [x, 50, .5, x + 2, 50, .5] });
    for (let i = 0; i < 100; i++) send(2 * i, i === 0);
    send(300, false); // simulate a skipped preview between 200 and 300
  })()`);
  await until(() => desk('hasTipAt(402, 100)'), 'tip follows the last live point');
  assert.deepEqual(await desk('paintCounts'), { stroke: 101, clearRect: 0 }, 'linear work, not a replay per packet');
  assert.equal(await desk(`document.querySelector('.ink-cursor-layer').width <= 128 * devicePixelRatio`), true, 'small tip surface');
  assert.deepEqual(await desk('[hasLineAt(110,100),hasLineAt(290,100),hasLineAt(350,100),hasLineAt(401,100)]'), [true, true, false, true]);
  await desk(`InkNotes.current.setCamera(0, -20, 1.5, { user: true, settle: true }); true`);
  assert.deepEqual(await desk('[hasTipAt(453,105),hasLineAt(15,105),hasLineAt(375,105),hasLineAt(451,105)]'), [true, true, false, true], 'reprojecting preserves both segments and the gap');
  await tablet('InkNotes.current.live.preview(null)');
  await until(() => desk(`!document.querySelector('.ink-cursor-layer') && !hasLineAt(15,105)`), 'cancel clears tip and temporary ink');
  assert.equal(await desk('InkNotes.current.note.pages[0].strokes.length'), 0);
  assert.deepEqual(b.exceptions, []);
});

test('0.3.22 e-ink low-latency hover & wet cursor: e-ink localHover default off, GPU DOM ring without canvas repaint, wet-driven remote tip, and MutationObserver hole silence', { timeout: 60000 }, async t => {
  const b = await viewerBrowser(t);
  const tablet = b.evaluate;
  const { run: desk } = await otherScreen(b);

  // Simulate an Android e-ink device with ChatteringInk bridge & unset hoverCursor pref.
  await tablet(`
    localStorage.removeItem('chattering.ink.hoverCursor');
    document.documentElement.dataset.form = 'eink';
    window.__inkBridge2 = { holesCalls: 0, cursorActive: [], previewSessions: [] };
    window.ChatteringInk = {
      setPixelRatio() {},
      setRegion() {},
      setHoles() { window.__inkBridge2.holesCalls++; },
      setErase() {},
      setPen() {},
      setWidth() {},
      setPressureTypical() {},
      setEnabled() {},
      setInkPreview(s) { window.__inkBridge2.previewSessions.push(s); },
      setCursorActive(on) { window.__inkBridge2.cursorActive.push(on); },
      clearLive() {}, strokeDrawn() {}, clearAll() {},
    }; true`);

  const file = await tablet(`InkNotes.create('')`);
  await until(() => tablet(`$('inkConnection').textContent === 'Live · 1'`), 'tablet connected');
  assert.equal(await tablet(`InkNotes.current.localHover`), false, 'localHover defaults OFF on e-ink when pref is unset');
  assert.equal(await tablet(`$('inkHoverCursor').getAttribute('aria-pressed')`), 'false', 'Page menu toggle reflects localHover=false on e-ink');
  assert.equal(await tablet(`window.__inkBridge2.cursorActive.at(-1) || false`), false, 'native cursor bridge stays OFF when alone and localHover=false');

  // Computer joins -> native cursor bridge activates for remote laser even with localHover=false.
  await desk(`openLiveFile(${JSON.stringify(file)}, {})`);
  await until(async () => (await tablet(`InkNotes.current?.live?.cursorReady`)) && await desk(`InkNotes.current?.live?.cursorReady`), 'both screens connected with cursor capability');
  await until(() => tablet(`window.__inkBridge2.cursorActive.at(-1) === true`), 'native cursor bridge activates when computer joins');

  // Native pen hover on e-ink: local .ink-local-cursor stays hidden, computer still sees remote hover laser!
  const pt = await tablet(`(()=>{const r=InkNotes.current.scroll.getBoundingClientRect();return [r.left+r.width*0.45,r.top+r.height*0.45]})()`);
  await tablet(`window.fileInkCursor(${Math.round(pt[0] * 10)}, ${Math.round(pt[1] * 10)}, 'hover', false)`);
  await until(() => desk(`[...InkNotes.current.remoteCursors.values()][0]?.state === 'hover'`), 'computer receives hover laser even when tablet localHover is off');
  assert.equal(await tablet(`InkNotes.current.localCursor === null && document.querySelector('.ink-local-cursor').hidden === true`), true, 'local hover ring stays hidden on e-ink by default');

  // Explicitly turn local hover ON via Page menu -> GPU-composited .ink-local-cursor DOM element moves via translate3d
  // WITHOUT repainting .ink-remote-board (zero clearRect) and WITHOUT triggering watchHoles/setHoles storms!
  await tablet(`$('inkPageBtn').click(); $('inkHoverCursor').click(); $('inkPageBtn').click()`);
  assert.equal(await tablet(`InkNotes.current.localHover === true && localStorage.getItem('chattering.ink.hoverCursor') === '1'`), true, 'opting into localHover saves pref=1');
  await wait(160); // let popup close hole update settle
  await tablet(`
    window.__remoteBoardClears = 0;
    const origClear = InkNotes.current.remoteCtx.clearRect.bind(InkNotes.current.remoteCtx);
    InkNotes.current.remoteCtx.clearRect = function(...a) { window.__remoteBoardClears++; return origClear(...a); };
    window.__holesBaseline = window.__inkBridge2.holesCalls;
    true`);
  for (let i = 0; i < 6; i++) {
    await tablet(`window.fileInkCursor(${Math.round((pt[0] + i * 18) * 10)}, ${Math.round((pt[1] + i * 10) * 10)}, 'hover', false)`);
    await wait(25);
  }
  const localRingState = await tablet(`(()=>{
    const el = document.querySelector('.ink-local-cursor');
    return { hidden: el.hidden, transform: el.style.transform, tool: el.dataset.tool, clears: window.__remoteBoardClears };
  })()`);
  assert.equal(localRingState.hidden, false, 'GPU-composited local hover DOM element is visible');
  assert.match(localRingState.transform, /^translate3d\(/, 'local hover moves via translate3d');
  assert.equal(localRingState.tool, 'pen', 'local hover carries tool dataset');
  assert.equal(localRingState.clears, 0, 'local hover never repaints .ink-remote-board canvas');

  // Wait > 120 ms past watchHoles debounce and verify zero setHoles churn from .ink-local-cursor mutations.
  await wait(160);
  const holesAfterHover = await tablet(`window.__inkBridge2.holesCalls - window.__holesBaseline`);
  assert.equal(holesAfterHover, 0, 'watchHoles ignores .ink-local-cursor style/hidden mutations');

  // Wet stroke via fileInkPreview drives remote pressed tip (fromWet=true) with ZERO separate cursor WS packets,
  // survives a racing hover-exit 'off', and clears cleanly on acceptPacked commit!
  await tablet(`
    window.__wsCounts = { wet: 0, cursor: 0, cursorOff: 0 };
    const sock = InkNotes.current.live.socket;
    const origSend = sock.send.bind(sock);
    sock.send = function(data) {
      try { const m = JSON.parse(data); if (m.type in window.__wsCounts) window.__wsCounts[m.type]++; } catch {}
      return origSend(data);
    }; true`);
  const pid = await tablet(`InkNotes.current.previewId`);
  const x0 = Math.round(pt[0] * 10), y0 = Math.round(pt[1] * 10);
  const x1 = Math.round((pt[0] + 40) * 10), y1 = Math.round((pt[1] + 20) * 10);
  const x2 = Math.round((pt[0] + 90) * 10), y2 = Math.round((pt[1] + 45) * 10);
  await tablet(`window.fileInkPreview(${pid}, true, [${x0},${y0},50,${x1},${y1},60])`);
  // Simulate a racing hover-exit 'off' arriving right after touchdown preview starts.
  await tablet(`window.fileInkCursor(0, 0, 'off', false)`);
  await wait(90);
  await tablet(`window.fileInkPreview(${pid}, false, [${x1},${y1},60,${x2},${y2},55])`);
  await until(() => desk(`(()=>{const c=[...InkNotes.current.remoteCursors.values()][0]; return !!(c && c.state==='down' && c.fromWet===true) && InkNotes.current.wetCanvas.size===1})()`), 'desk shows wet-driven pressed tip alongside wet stroke');
  const wsCounts = await tablet(`window.__wsCounts`);
  assert.ok(wsCounts.wet >= 2, 'wet preview packets sent');
  assert.equal(wsCounts.cursor, 0, 'zero duplicate cursor packets sent during wet stroke');
  assert.equal(wsCounts.cursorOff, 0, 'racing hover-exit off did not cancel active wet cursor');

  // Committing the stroke via fileInkAcceptPacked clears both wet line and fromWet pressed cursor on desk.
  const packed = `${pt[0]},${pt[1]},0.5,10 ${pt[0] + 40},${pt[1] + 20},0.6,25 ${pt[0] + 90},${pt[1] + 45},0.55,40`;
  await tablet(`window.fileInkAcceptPacked(${JSON.stringify(packed)}, false, 'ballpoint')`);
  await until(() => desk(`InkNotes.current.note.pages[0].strokes.length === 1 && InkNotes.current.wetCanvas.size === 0 && InkNotes.current.remoteCursors.size === 0`), 'committing stroke clears wet ink and wet-driven remote cursor cleanly');

  assert.deepEqual(b.exceptions, []);
});
