'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { setTimeout: wait } = require('node:timers/promises');
const F = require('../ink-format.js');
const { viewerBrowser } = require('./helpers/viewer-browser');

// Independent windows and storage (no BroadcastChannel or shared draft).
// Both must stay visible. The writer uses the same finished-line callback
// as the Android overlay; the other window is an ordinary desktop browser.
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
  return run;
}
async function until(fn, why, ms = 6000) {
  const start = Date.now();
  do { if (await fn()) return; await wait(15); } while (Date.now() - start < ms);
  assert.fail(why);
}
const ready = `!!InkNotes.current?.live?.ready`;
const count = `InkNotes.current.note.pages.reduce((sum,p)=>sum+p.strokes.length,0)`;
const saved = `$('docStatus').textContent==='Saved'`;
const line = (y, erase = false, page = 0) => `(()=>{
  const r=InkNotes.current.pages[${page}].el.getBoundingClientRect();
  const data=[0,1,2,3,4].map(i=>[r.left+r.width*(.15+i*.05),r.top+r.height*${y},.45,i*30].join(',')).join(' ');
  fileInkAcceptPacked(data,${erase},'ballpoint');
})()`;
const inkPixels = `(()=>{const c=document.querySelector('.ink-layer'),d=c.getContext('2d').getImageData(0,0,c.width,c.height).data;return d.some((x,i)=>i%4===3 && x>0)})()`;

test('moving pens are drawn before lift, never saved as fragments; cancellations and disconnects leave no preview', { timeout: 35000 }, async t => {
  const b = await viewerBrowser(t), pen = b.evaluate, desk = await otherScreen(b);
  const file = await pen(`InkNotes.create('', { layout: 'pages' })`);
  await until(() => pen(`$('inkConnection').textContent==='Live · 1'`), 'first window joined');
  assert.equal(await pen(`InkNotes.current.live.streaming`), false, 'no motion sent when alone');
  await desk(`openLiveFile(${JSON.stringify(file)}, {})`);
  await until(async () => await pen(`$('inkConnection').textContent==='Live · 2'`) && await desk('InkNotes.current.live.streaming && InkNotes.current.pages[0].backed'), 'two screens connected');
  const wet = `document.querySelector('.ink-remote:not([hidden])')`;
  const previewPixels = inkPixels.replace("'.ink-layer'", "'.ink-remote:not([hidden])'");
  const r = await pen(`(()=>{const r=InkNotes.current.pages[0].el.getBoundingClientRect();return [r.x+.15*r.width,r.y+.2*r.height]})()`);
  const event = (type, dx, buttons = 1) => b.command('Input.dispatchMouseEvent', { type, x: r[0]+dx, y: r[1], pointerType: 'pen', button: 'left', buttons, clickCount: 1, force: .5 });
  await event('mousePressed', 0);
  await until(() => desk(`!!${wet} && ${previewPixels}`), 'first contact has pixels');
  await wait(25);
  await event('mouseMoved', 150);
  await until(() => desk(`(()=>{const c=${wet};return c && c.getContext('2d').getImageData(.24*c.width,.19*c.height,10,.02*c.height).data.some(x=>x>0)})()`), 'moving line');
  assert.equal(await desk(count), 0);
  assert.equal(await desk(`InkNotes.current.undo.length`), 0);
  await event('mouseReleased', 160, 0);
  await until(() => desk(`${count}===1 && !${wet} && ${inkPixels}`), 'one committed stroke replaces the temporary one');
  const move = `(()=>{const r=InkNotes.current.pages[0].el.getBoundingClientRect();fileInkPreview(InkNotes.current.previewId,true,[Math.round((r.x+100)*10),Math.round((r.y+100)*10),25,Math.round((r.x+150)*10),Math.round((r.y+140)*10),50])})()`;
  await pen(move);
  await until(() => desk(`!!${wet} && ${previewPixels}`), 'Android preview');
  await pen(`fileInkPreview(InkNotes.current.previewId,false,[])`);
  await until(() => desk(`!${wet}`), 'cancelled');
  await pen(move);
  await until(() => desk(`!!${wet}`), 'next preview');
  await pen(`InkNotes.current.live.socket.close()`);
  await until(() => desk(`!${wet}`), 'disconnect clears the preview');
  await until(() => desk(saved), 'only the finished line was saved');
  assert.equal(F.parse(fs.readFileSync(file,'utf8')).pages[0].strokes.length, 1);
  assert.deepEqual(b.exceptions, []);
});

// Deliver a whole burst in one browser task. Real sockets above test the
// transport; here no timer or network timing can split the burst across frames.
for (const layout of ['canvas', 'pages']) test(`${layout}: preview paints at display cadence and a final edit supersedes queued motion`, async t => {
  const b = await viewerBrowser(t), run = b.evaluate;
  await run(`InkNotes.create('', { layout: '${layout}' })`);
  await b.until(`${ready} && InkNotes.current.pages[0].backed`, 'drawing surface ready');
  const result = await run(`(async () => {
    const v = InkNotes.current, page = v.pages[0];
    if (!v.remoteBoard) document.documentElement.dataset.themeMode = 'binary';
    const receive = m => v.live.socket.onmessage({ data: JSON.stringify(m) });
    const wet = (source, x, start = false) => receive({ type: 'wet', source, start, page: 0,
      pts: [x, 100, .4, x + 10, 110, .6, x + 20, 100, .5], w: 4, pen: 'ballpoint', color: '' });
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    const proto = CanvasRenderingContext2D.prototype, stroke = proto.stroke;
    let segments = 0;
    proto.stroke = function (...args) {
      if (this.canvas.matches('.ink-remote-board, .ink-remote')) segments++;
      return stroke.apply(this, args);
    };
    try {
      wet(1, 100, true);
      const ticket = v.remoteRaf;
      const layer = v.remoteBoard || page.el.querySelector('.ink-remote');
      const hint = c => c.getContext('2d').getContextAttributes().willReadFrequently;
      const software = [hint(layer), hint(page.canvas), hint(v.canvas)];
      wet(1, 120); wet(2, 300, true); wet(1, 140);
      receive({ type: 'dry', source: 2 });
      const before = { segments, oneFrame: !!ticket && ticket === v.remoteRaf };
      await frame();
      const first = [segments, v.remoteCursors.get(1)?.x, v.remoteCursors.has(2)];
      // A new down replaces the unpainted end of the previous preview.
      wet(1, 160); wet(1, 400, true); wet(1, 420);
      await frame();
      const next = segments;
      wet(1, 440);
      receive({ type: 'edit', source: 1, delta: { page: 0, add: [{ value: {
        pts: [400,100,.4,460,100,.5], w: 4, pen: 'ballpoint', color: '', t0: 123, dur: 50 } }] } });
      await frame();
      return { software, before, first, next, final: segments, finishedLines: v.note.pages[0].strokes.length,
        stale: !!v.root.querySelector('.ink-remote-board[data-wet], .ink-remote:not([hidden]), .ink-cursor-layer') };
    } finally { proto.stroke = stroke; }
  })()`);
  assert.deepEqual(result.software, [true, false, false], 'only incoming preview requests software drawing');
  assert.deepEqual(result.before, { segments: 0, oneFrame: true });
  assert.deepEqual(result.first, [6, 160, false], 'all three batches and their last tip, but not the cancelled pen');
  assert.equal(result.next, 10, 'only the two batches of the replacement stroke');
  assert.equal(result.final, 10, 'no stale preview replay after the finished line');
  assert.equal(result.finishedLines, 1);
  assert.equal(result.stale, false);
  assert.deepEqual(b.exceptions, []);
});

test('finished lines reach an already visible note before saving; late joins, undo, two pens, erasure and reconnect', { timeout: 60000 }, async t => {
  const b = await viewerBrowser(t, { env: { CHATTERING_NO_LEDGER: '1' } });
  const pen = b.evaluate, desk = await otherScreen(b);
  const file = await pen(`InkNotes.create('', { layout: 'pages' })`);
  const disk = () => F.parse(fs.readFileSync(file, 'utf8'));
  const open = `openLiveFile(${JSON.stringify(file)}, {})`;
  await desk(open);
  await until(async () => (await pen(ready)) && await desk(ready), 'both ink streams open');
  assert.equal(await desk(`document.visibilityState`), 'visible');
  await desk(`window.firstCanvas=document.querySelector('.ink-layer');window.firstScroll=InkNotes.current.scroll;true`);
  const t0 = Date.now();
  await pen(line(.12));
  await until(() => desk(`${count}===1 && ${inkPixels}`), 'the other canvas painted it');
  t.diagnostic('native lift to pixels in the other window (including test round trips): ' + (Date.now() - t0) + ' ms');
  assert.equal(disk().pages[0].strokes.length, 0, 'live even though no file write has taken place');
  assert.equal(await desk(`InkNotes.current.undo.length`), 0, 'no foreign undo steps');
  await pen(`$('inkUndo').click()`);
  await until(() => desk(`${count}===0 && !${inkPixels}`), 'undo also removes the pixels');
  await pen(`$('inkRedo').click()`);
  await until(() => desk(`${count}===1`), 'redo');
  assert.equal(await desk(`firstCanvas===document.querySelector('.ink-layer') && firstScroll===InkNotes.current.scroll`), true);
  await desk(`InkNotes.current.live.socket.close()`);
  await until(() => desk(`!${ready}`), 'disconnected');
  await pen(line(.16));
  await until(() => desk(`${ready} && ${count}===2`), 'missed line replayed on join');
  assert.equal(disk().pages[0].strokes.length, 0, 'caught up before the first checkpoint');

  await Promise.all([pen(line(.21)), desk(line(.32))]);
  await until(async () => (await desk(`${count}===4`)) && await pen(`${count}===4`), 'both pens see all four');
  await desk(`$('inkUndo').click()`);
  await until(() => pen(`${count}===3`), 'undo removes my own line only');
  assert.ok(await pen(`InkNotes.current.note.pages[0].strokes.every(s=>s.pts[1]<400)`));
  await pen(line(.16, true));
  await until(() => desk(`${count}===2`), 'the pen eraser');
  await until(async () => (await desk(saved)) && await pen(saved), 'both see a durable save');
  assert.equal(disk().pages[0].strokes.length, 2);
  assert.equal(await desk(`InkFormat.serialize(InkNotes.current.note)`), fs.readFileSync(file, 'utf8'));
  assert.equal(await pen(`InkFormat.serialize(InkNotes.current.note)`), fs.readFileSync(file, 'utf8'));

  // While the desk is writing text the tablet can draw, change the paper
  // and start another page. None of that ends the desk's edit or moves it.
  await desk(`(()=>{const d=new DataTransfer();d.setData('text/plain','At the desk');InkNotes.current.scroll.dispatchEvent(new ClipboardEvent('paste',{clipboardData:d,bubbles:true,cancelable:true}));window.box=InkNotes.current.edit.ta;box.setSelectionRange(2,2)})()`);
  await until(() => pen(`document.querySelector('.ink-typed text')?.textContent==='At the desk'`), 'live typed block');
  await pen(`document.querySelector('[data-ink-paper=grid]').click();${line(.24)};${line(.13,false,1)}`);
  await until(() => desk(`${count}===4 && document.querySelector('.ink-paper-grid') && document.querySelectorAll('.ink-page').length===3`), 'paper and page two');
  assert.equal(await desk(`document.activeElement===box && box.selectionStart===2 && firstCanvas===document.querySelector('.ink-layer')`), true);
  await desk(`box.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape'}))`);
  await until(async () => (await desk(saved)) && await pen(saved), 'saved again');
  assert.equal(disk().pages[0].texts.length, 1);
  assert.equal(disk().pages[1].strokes.length, 1);
  // Miss a whole save. On waking the screen gets the new file, with no
  // new local action required, even without file watchers or the ledger.
  await desk(`window.wsReal=WebSocket;window.WebSocket=class{constructor(){throw Error('paused')}};InkNotes.current.live.socket.close()`);
  await until(() => desk(`!${ready}`), 'desk offline');
  await pen(line(.27));
  await until(() => pen(saved), 'tablet finished saving');
  assert.equal(await desk(count), 4);
  await desk(`window.WebSocket=wsReal;window.dispatchEvent(new Event('online'))`);
  await until(() => desk(`${ready} && ${count}===5`), 'desk joined from an old file');
  assert.equal(await desk(`InkFormat.serialize(InkNotes.current.note)`), fs.readFileSync(file, 'utf8'));
  await desk(`$('inkUndo').click()`);
  await until(() => pen(`!document.querySelector('.ink-typed text') && ${count}===5`), 'the desk can undo its own text after rejoining, not the other pen');
  await desk(`window.old=InkNotes.current.live.socket;InkNotes.create('', { layout: 'pages' })`);
  await until(() => desk(`${ready} && old.readyState===3`), 'old connection closed');
  await pen(line(.30));
  await wait(150);
  assert.equal(await desk(count), 0, 'no ink leaks into a different file');
  assert.deepEqual(b.exceptions, []);
});

test('a stale page recovers missing scripts; a legacy tablet can opt into the browser pen; an old save-only writer is identified', { timeout: 30000 }, async t => {
  const b = await viewerBrowser(t), pen = b.evaluate, desk = await otherScreen(b);
  await pen(`delete window.InkLive; delete window.InkChanges; window.ChatteringInk={setRegion(){},setHoles(){},setErase(){},setEnabled(x){this.on=x}};true`);
  const file = await pen(`InkNotes.create('', { layout: 'pages' })`);
  await until(() => pen(`${ready} && ChatteringInk.on`), 'the missing stream scripts loaded and the tablet keeps fast ink by default');
  await desk(`openLiveFile(${JSON.stringify(file)}, {})`);
  await until(() => pen(`$('inkConnection').textContent==='Live · 2'`), 'connected');
  await pen(`$('inkConnection').click()`);
  assert.equal(await pen(`!$('inkWebPen').hidden && /on lift/.test($('inkShareMode').textContent)`), true);
  await pen(`$('inkWebPen').click()`);
  assert.equal(await pen(`!ChatteringInk.on && !InkNotes.current.nativeOn`), true, 'page takes the pen');
  await pen(`$('inkPageBtn').click(); $('inkWebPen').click()`);
  assert.equal(await pen(`ChatteringInk.on && InkNotes.current.nativeOn`), true, 'fast pen again');
  await pen('goHome()');
  await until(() => desk(`$('inkConnection').textContent==='Live · 1'`), 'one viewer');
  const latest = await (await fetch(b.base + '/api/file/read?' + new URLSearchParams({ path: file }), { headers: b.auth })).json();
  const n = F.parse(latest.text);
  n.pages[0].strokes.push({pts:[10,10,.4,20,10,.5],t0:10,w:2.6,dur:50,color:''});
  const response = await fetch(b.base + '/api/file/save', { method: 'POST', headers: b.auth, body: JSON.stringify({path:file, text:F.serialize(n), baseSha:latest.sha, actor:'human', input:'pen'}) });
  assert.equal(response.status, 200);
  await until(() => desk(`${count}===1 && InkNotes.current.sync.legacy`), 'old writer sends only the saved file');
  assert.match(await desk(`$('inkConnection').click();$('inkShareMode').textContent`), /Reload Chattering on the writing device/);
  assert.deepEqual(b.exceptions, []);
});

test('local drafts replay an offline erase and add after closing, preserving new work on the other screen', { timeout: 30000 }, async t => {
  const b = await viewerBrowser(t);
  const pen = b.evaluate, desk = await otherScreen(b);
  const file = await pen(`InkNotes.create('', { layout: 'pages' })`);
  const open = `openLiveFile(${JSON.stringify(file)}, {})`;
  await desk(open);
  await until(async () => await pen(ready) && await desk(ready), 'connected');
  await pen(line(.14));
  await until(() => desk(`${count}===1 && ${saved}`), 'initial writing saved');
  await pen(`window.realSocket=WebSocket;window.realFetch=fetch;window.WebSocket=class{constructor(){throw Error('offline')}};window.fetch=(url,opts)=>String(url).includes('/api/ink/live')?Promise.reject(Error('offline')):realFetch(url,opts);InkNotes.current.live.socket.close()`);
  await until(() => pen(`!${ready}`), 'offline');
  await pen(`${line(.14,true)};${line(.24)};goHome()`);
  const draft = `Object.keys(localStorage).some(k=>k.startsWith('chattering.ink.pending:'))`;
  assert.equal(await pen(draft), true);
  await desk(line(.34));
  await until(() => desk(`${count}===2 && ${saved}`), 'another line on the desk');
  await pen(`window.WebSocket=realSocket;window.fetch=realFetch;${open}`);
  await until(async () => await pen(`${ready} && !${draft} && ${saved}`) && await desk(`${count}===2 && ${saved}`), 'draft acknowledged');
  const after = F.parse(fs.readFileSync(file, 'utf8')).pages[0];
  assert.deepEqual(after.strokes.map(s => Math.round(s.pts[1]/F.PAGE_H*100)).sort(), [24, 34]);
  assert.equal(await desk('InkFormat.serialize(InkNotes.current.note)'), await pen('InkFormat.serialize(InkNotes.current.note)'));
  assert.deepEqual(b.exceptions, []);
});

test('guest streams follow the same project permissions as reading and saving the file', { timeout: 30000 }, async t => {
  const users = require('../users.js'), path = require('node:path');
  let reader, stranger;
  const b = await viewerBrowser(t, { setup(home) {
    const roster = users.createRoster({ ownerName: 'Owner' });
    const add = name => {
      const person = users.addUser(roster, { name, scope: 'guest' });
      return { id: person.id, token: users.issueCredential(roster, person.id).secret };
    };
    reader = add('Reader'); stranger = add('Stranger');
    users.saveRoster(path.join(home, '.config/chattering/users.json'), roster);
    fs.writeFileSync(path.join(home, 'work', 'a.ink.svg'), F.serialize(F.empty()));
  } });
  const file = path.join(b.work, 'a.ink.svg');
  const project = (await (await fetch(b.base + '/api/sessions', { headers: b.auth })).json()).find(s => s.cwd === b.work).project;
  const grant = await fetch(b.base + '/api/access', { method: 'PUT', headers: b.auth, body: JSON.stringify({ project, mode: 'listed', listed: { ['user:' + reader.id]: 'see' } }) });
  assert.equal(grant.status, 200);
  const client = 'ink-read-only-123456';
  const addr = b.base.replace('http:', 'ws:') + '/api/ink/live?' + new URLSearchParams({ path: file, client });
  const make = user => new WebSocket(addr, { headers: { Authorization: 'Bearer ' + user.token } });
  const denied = make(stranger);
  await until(() => denied.readyState >= 2, 'private note refuses a stranger');
  const visitor = make(reader), msgs = [];
  visitor.onmessage = e => msgs.push(JSON.parse(e.data));
  t.after(() => visitor.close());
  await until(() => msgs[0]?.type === 'sync', 'shared read-only stream opens');
  assert.equal(msgs[0].writable, false);
  const edit = { type: 'edit', rev: 1, delta: { page: 0, title: 'Not allowed' } };
  const deniedSave = await fetch(b.base + '/api/ink/live', { method: 'POST', headers: { Authorization: 'Bearer ' + reader.token }, body: JSON.stringify({ path: file, client, edits: [edit] }) });
  assert.equal(deniedSave.status, 403);
  visitor.send(JSON.stringify(edit));
  await until(() => visitor.readyState >= 2, 'socket refuses a write');
  assert.notEqual(F.parse(fs.readFileSync(file, 'utf8')).title, edit.delta.title);
});

test('edits made without a socket use the same ordered save; old deliveries never resurrect erased strokes', { timeout: 45000 }, async t => {
  const b = await viewerBrowser(t);
  const pen = b.evaluate, desk = await otherScreen(b);
  const file = await pen(`InkNotes.create('', { layout: 'pages' })`);
  await desk(`openLiveFile(${JSON.stringify(file)}, {})`);
  await until(async () => (await pen(ready)) && await desk(ready), 'both connected');
  await pen(`window.realSocket=WebSocket;window.WebSocket=class{constructor(){throw Error('offline')}};InkNotes.current.live.socket.close()`);
  await until(() => pen(`!${ready}`), 'pen goes offline');
  await pen(line(.20));
  await desk(line(.30));
  await until(() => desk(`${count}===2 && ${saved}`), 'HTTP retry joined the other edit without waiting for the save pause', 1100);
  const post = b.requests.find(x => x.method === 'POST' && x.url.endsWith('/api/ink/live'));
  assert.ok(post?.postData);
  await desk(line(.20, true));
  await until(() => desk(`${count}===1 && ${saved}`), 'erasure saved');
  const r = await fetch(b.base + '/api/ink/live', {method:'POST', headers:{...b.auth,'Content-Type':'application/json'}, body:post.postData});
  assert.equal(r.status, 200);
  assert.equal(F.parse(fs.readFileSync(file, 'utf8')).pages[0].strokes.length, 1);
  await pen(`window.WebSocket=realSocket;window.dispatchEvent(new Event('online'))`);
  await until(() => pen(`${ready} && ${count}===1 && ${saved}`), 'pen caught up');
  assert.deepEqual(b.exceptions, []);
});
