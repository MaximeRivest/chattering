'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createHash } = require('node:crypto');
const { setImmediate: tick } = require('node:timers/promises');
const F = require('../ink-format.js');
const C = require('../ink-changes.js');
const { createInkLive } = require('../ink-live.js');
const mark = t0 => ({ pts: [10, 20, .5, 30, 40, .7], t0, w: 2.6, dur: 50, color: '' });
const add = (rev, t = rev) => ({ type: 'edit', rev, delta: { page: 0, add: [{ value: mark(t) }] } });

test('a delta covers page edits, erases, moves and mixed undo without sending the rest of the SVG', () => {
  const n = F.empty();
  const [s, t, u] = [1, 2, 3].map(mark);
  const block = { id: 'a', text: 'Text', lines: [{ s: 'Text', soft: false }], x: 50, y: 93, size: 22, w: 800, lh: 44, t0: 4 };
  n.pages[0].strokes.push(s, t, u); n.pages[0].texts.push(block);
  const m = C.copy(n);
  m.pages[0].strokes.splice(1, 1);
  m.pages[0].texts[0] = { ...block, x: 190 };
  m.title = 'New title'; m.paper = 'dots';
  const d = C.validate(C.diff(n, m));
  assert.deepEqual(d.remove, [F.strokeKey(t, 0)]);
  assert.equal(d.add, undefined);
  const applied = C.apply(F.parse(F.serialize(n)), d);
  assert.equal(F.serialize(applied), F.serialize(m));
  assert.equal(F.serialize(C.apply(applied, d)), F.serialize(m), 'a retry does not double a mark');
  assert.equal(F.serialize(C.apply(applied, C.validate(C.diff(m, n)))), F.serialize(n), 'undo restores order');
  assert.equal(C.reuse(F.parse(F.serialize(n)), n).pages[0].strokes[1], t, 'surviving undo handle');
  const extra = { page: 1, add: [{ value: mark(5) }] };
  assert.equal(C.apply(n, extra).pages[1].strokes.length, 1);
  assert.equal(n.pages.length, 1);
  for (const bad of [{ page: 1e10, paper: 'dots' }, { page: 0, add: [{ value: { ...s, pts: [Infinity, 1, 0] } }] }, { page: 0, put: [{value: { ...block, text: 'inconsistent' }}] }, { page: 0, extra: ['not allowed'] }]) assert.throws(() => C.validate(bad), /Invalid ink edit/);
});

class Screen extends EventEmitter {
  messages = [];
  send(s) { this.messages.push(JSON.parse(s)); }
  write(e) { this.emit('message', JSON.stringify(e), false); }
  close(code) { this.code = code; this.closed = true; this.emit('close'); }
}
function fixture() {
  let text = F.serialize(F.empty()), writes = 0, refused = false;
  const live = createInkLive({ quietMs: 60000 });
  const sha = () => createHash('sha256').update(text).digest('hex');
  const peer = (key, writable = true) => ({ path: '/test.ink.svg', key, writable,
    check() { if (key === 'reader' && refused) throw Error('no longer shared'); },
    read: async () => ({ text, sha: sha() }),
    write: async (next, expected) => {
      if (expected !== sha()) throw Error('changed on disk');
      writes++; text = next; return { sha: sha() };
    } });
  const join = (key, writable, preview = false) => { const s = new Screen(); live.join(s, { ...peer(key, writable), preview }, sha()); return s; };
  return { live, join, peer, revoke() { refused = true; }, count: () => writes, read: () => F.parse(text), replace: n => { text = F.serialize(n); } };
}

test('an outside write during a burst rebases all edits; a late old save cannot undo a new edit', async () => {
  const f = fixture(), a = f.join('a'), b = f.join('b');
  a.write(add(1)); b.write(add(1, 2));
  await tick();
  assert.equal(f.count(), 0);
  assert.deepEqual(b.messages.map(m => m.type), ['sync', 'edit', 'ack']);
  const other = f.read();
  other.pages[0].strokes.push(mark(10));
  other.pages[0].extra.push({ tag: 'rect', attrs: { width: '50' }, children: [] });
  f.replace(other);
  await f.live.flushAll();
  assert.equal(f.count(), 1);
  assert.deepEqual(f.read().pages[0].strokes.map(s => s.t0), [10, 1, 2]);
  assert.equal(f.read().pages[0].extra[0].tag, 'rect');
  assert.deepEqual(a.messages.slice(-2).map(m => m.type), ['sync', 'saved']);
  assert.equal(a.messages.at(-2).changes.length, 2);
  b.write({ type: 'edit', rev: 2, delta: { page: 0, remove: [F.strokeKey(mark(1), 0)] } });
  await f.live.beforeChange('/test.ink.svg', () => assert.equal(f.read().pages[0].strokes.length, 2));
  a.close(); b.close();
  await f.live.submit(f.peer('a'), [add(1)]);
  assert.equal(f.count(), 2);
  assert.deepEqual(f.read().pages[0].strokes.map(s => s.t0), [10, 2]);
});

test('motion is opt-in, transient, permission checked and never part of a save or replay', async () => {
  const f = fixture(), pen = f.join('pen', true, true), old = f.join('old'), reader = f.join('reader', false, true);
  const motion = { type: 'wet', page: 0, start: true, ...mark(1), source: 'claimed', text: 'not a stroke field' };
  pen.write(motion); await tick();
  const packet = reader.messages.at(-1);
  assert.equal(packet.type, 'wet');
  assert.equal(typeof packet.source, 'number');
  assert.ok(!('text' in packet));
  assert.equal(old.messages.length, 1, 'older clients only receive their initial sync');
  assert.ok(!pen.messages.some(m => m.type === 'wet'), 'no echo');
  const late = f.join('late', true, true); await tick();
  assert.deepEqual(late.messages[0].changes, []);
  await f.live.flushAll(); assert.equal(f.count(), 0, 'no checkpoint for motion');
  reader.write(motion); await tick();
  assert.equal(reader.closed, true, 'a read-only screen cannot draw even temporarily');
  pen.close(); await tick();
  assert.ok(late.messages.some(m => m.type === 'dry' && m.source === packet.source));
  late.write({ ...motion, pts: Array(3 * 129).fill(.5) }); await tick();
  assert.equal(late.closed, true, 'no unbounded preview payloads');
  assert.equal(f.count(), 0);
  old.close();
});

test('read-only viewers can watch but not submit; revocation closes the stream; malformed batches are atomic', async () => {
  const f = fixture(), a = f.join('a'), b = f.join('reader', false), c = f.join('spectator', false);
  a.write(add(1)); await tick();
  assert.equal(b.messages.at(-1).type, 'edit');
  assert.equal(b.messages[0].writable, false);
  f.revoke(); c.write(add(2)); a.write(add(2, 3));
  await tick();
  assert.equal(b.closed, true); assert.equal(c.closed, true);
  assert.equal(b.messages.filter(m => m.type === 'edit').length, 1, 'no further data after revocation');
  await assert.rejects(f.live.submit(f.peer('b', false), [add(3)]), /Read-only/);
  await assert.rejects(f.live.submit(f.peer('b'), [add(3, 4), { rev: 4, delta: { page: -1 } }]), /Invalid/);
  a.close(); await tick();
  assert.deepEqual(f.read().pages[0].strokes.map(s => s.t0), [1, 3]);
});

test('viewport sync is transient, validated, sent to joining peers, and cleared on leave', async () => {
  const f = fixture(), tablet = f.join('tablet', true, true), pc = f.join('pc', true, true), old = f.join('old', true, false);
  // Layout switches sync cleanly through ink-changes.
  const n0 = F.empty({ layout: 'pages' }), n1 = F.empty({ layout: 'canvas' });
  const ld = C.validate(C.diff(n0, n1, 0));
  assert.equal(ld.layout, 'canvas');
  assert.equal(C.apply(n0, ld).layout, 'canvas');

  // Tablet sends camera viewport; pc receives it with source id, old non-preview peer does not.
  tablet.write({ type: 'view', cx: -250.5, cy: 140, zoom: 1.5, w: 800, h: 600, active: true, junk: 'dropped' });
  await tick();
  const vp = pc.messages.find(m => m.type === 'view');
  assert.ok(vp, 'pc receives view');
  assert.equal(vp.cx, -250.5);
  assert.equal(vp.cy, 140);
  assert.equal(vp.zoom, 1.5);
  assert.equal(vp.active, true);
  assert.ok(!('junk' in vp));
  assert.ok(!tablet.messages.some(m => m.type === 'view'), 'no echo back to sender');
  assert.ok(!old.messages.some(m => m.type === 'view'), 'older non-preview peers skip view');

  // Newly joining preview peer immediately gets tablet's cached view.
  const late = f.join('late', false, true);
  await tick();
  const lateVp = late.messages.find(m => m.type === 'view');
  assert.ok(lateVp && lateVp.source === vp.source && lateVp.cx === -250.5);

  // Invalid view payload is silently ignored (not fatal, not broadcast).
  tablet.write({ type: 'view', cx: 1e9, cy: 0, zoom: 1, w: 800, h: 600 });
  await tick();
  assert.equal(pc.messages.filter(m => m.type === 'view').length, 1);

  // Leaving clears the peer's viewport frame on watchers.
  tablet.close();
  await tick();
  assert.ok(pc.messages.some(m => m.type === 'viewOff' && m.source === vp.source));
  assert.ok(late.messages.some(m => m.type === 'viewOff' && m.source === vp.source));
  await f.live.flushAll();
  assert.equal(f.count(), 0, 'viewport sync never triggers a disk save');
  pc.close(); late.close(); old.close();
});

test('live pen cursor is opt-in, transient, validated, allowed for read-only viewers, and cleared on leave', async () => {
  const f = fixture(), tablet = f.join('tablet', true, true), pc = f.join('pc', true, true), viewer = f.join('reader', false, true), old = f.join('old', true, false);
  await tick();
  const scr = tablet.messages.filter(m => m.type === 'screens').at(-1);
  assert.equal(scr.cursor, true, 'screens advertises cursor capability');

  tablet.write({ type: 'cursor', page: 0, x: -120.5, y: 340, state: 'hover', tool: 'pan', color: '#1b6e44', r: 12.5, extra: 'dropped' });
  await tick();
  const cur = pc.messages.find(m => m.type === 'cursor');
  assert.ok(cur, 'pc receives live cursor');
  assert.equal(cur.x, -120.5);
  assert.equal(cur.y, 340);
  assert.equal(cur.state, 'hover');
  assert.equal(cur.tool, 'pan');
  assert.equal(cur.color, '#1b6e44');
  assert.equal(cur.r, 12.5);
  assert.ok(!('extra' in cur), 'unknown cursor fields stripped');
  assert.ok(!tablet.messages.some(m => m.type === 'cursor'), 'no echo to sender');
  assert.ok(!old.messages.some(m => m.type === 'cursor'), 'older non-preview peers skip cursor');

  // Read-only viewer can point/hover to guide discussion.
  viewer.write({ type: 'cursor', page: 0, x: 50, y: 60, state: 'hover', tool: 'pen' });
  await tick();
  const vc = tablet.messages.find(m => m.type === 'cursor');
  assert.ok(vc && vc.x === 50 && vc.y === 60 && vc.tool === 'pen', 'read-only viewer cursor reaches presenter');

  // Invalid payloads and non-preview senders are rejected and never broadcast.
  const beforeCount = pc.messages.filter(m => m.type === 'cursor').length;
  const bad1 = f.join('bad1', true, true), bad2 = f.join('bad2', true, true), bad3 = f.join('bad3', true, true);
  bad1.write({ type: 'cursor', page: 0, x: 1e9, y: 0, state: 'hover', tool: 'pen' });
  bad2.write({ type: 'cursor', page: 0, x: 10, y: 10, state: 'flying', tool: 'pen' });
  bad3.write({ type: 'cursor', page: 0, x: 10, y: 10, state: 'hover', tool: 'laser' });
  old.write({ type: 'cursor', page: 0, x: 10, y: 10, state: 'hover', tool: 'pen' });
  await tick();
  assert.equal(bad1.closed, true, 'out-of-range cursor rejected');
  assert.equal(bad2.closed, true, 'invalid cursor state rejected');
  assert.equal(bad3.closed, true, 'invalid cursor tool rejected');
  assert.equal(old.closed, true, 'non-preview peer cannot send cursor');
  assert.equal(pc.messages.filter(m => m.type === 'cursor').length, beforeCount);

  // Explicit cursorOff clears on peers; closing a pointing peer also emits cursorOff.
  tablet.write({ type: 'cursorOff' });
  await tick();
  assert.ok(pc.messages.some(m => m.type === 'cursorOff' && m.source === cur.source));
  viewer.close();
  await tick();
  assert.ok(pc.messages.some(m => m.type === 'cursorOff' && m.source === vc.source));

  await f.live.flushAll();
  assert.equal(f.count(), 0, 'cursor messages never trigger disk saves');
  tablet.close(); pc.close();
});
