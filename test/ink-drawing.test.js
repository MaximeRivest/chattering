'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { setTimeout: wait } = require('node:timers/promises');
const F = require('../ink-format');
const { createInkLive } = require('../ink-live');
const { createDrawings, undoStore } = require('../ink-drawing');
const { compile } = require('../ink-geometry');
const { execute } = require('../ink-tools');
const { picture } = require('../ink-picture');
const path = '/work/sketch.ink.svg';
function setup(t, ttl) {
  const orig = F.empty({ layout: 'canvas' });
  orig.pages[0].strokes = compile([
    {
      points: [
        [-18, 4],
        [0, 14],
        [12, 5],
      ],
    },
    { circle: [150, 50, 21] },
  ]);
  const store = undoStore(':memory:');
  t.after(() => store.close());
  let text = F.serialize(orig);
  const sha = () => createHash('sha256').update(text).digest('hex');
  const live = createInkLive({ drawings: createDrawings({ store, ttl }) });
  const peer = {
    path,
    person: 'lee',
    key: 'pen',
    writable: true,
    check() {},
    read: async () => ({ text, sha: sha() }),
    write: async (next, base) => {
      assert.equal(base, sha());
      text = next;
      return { sha: sha() };
    },
  };
  const post = (body) => live.drawing(peer, body);
  const call = async (name, args = {}) =>
    (await execute('ink_' + name, { path, ...args }, { post, access: 'full', cwd: '/work' })).details;
  return {
    call,
    live,
    peer,
    orig,
    get: () => F.parse(text),
    replace: (n) => {
      text = F.serialize(n);
    },
  };
}

test('drawing primitives preserve negative coordinates, arcs, pressure and cutouts; images are real PNGs', async () => {
  const note = F.empty({ layout: 'canvas' });
  const lines = (note.pages[0].strokes = compile([
    { d: 'M-40 -40h80v80h-80z M-15 -15v30h30v-30z', fill: ['#ff8800', '#ffffff'] },
    { d: 'M100 15 Q120 10 145 15 T175 45 A20 35 0 0 1 160 80 C150 130 120 120 110 110 Z' },
    {
      points: [
        [0, 0, 0],
        [2, 3, 1],
      ],
      transform: [-100, -90, 2, 90],
      pen: 'brush',
    },
  ]));
  assert.deepEqual(lines.at(-1).pts, [-100, -90, 0, -106, -86, 1]);
  assert.ok(lines.filter((s) => s.color).length > 20);
  assert.ok(lines.every((s) => !F.hits(s, 0, 0, 2)));
  const view = await picture(F.parse(F.serialize(note)), 0, { labels: true });
  assert.equal(Buffer.from(view.image, 'base64').subarray(1, 4).toString(), 'PNG');
  assert.ok(view.info.groups[0].selection);
  assert.throws(() => compile([{ d: 'M10 nope' }]));
  assert.throws(() => compile([{ circle: [1, 2, 3], stroke: 'url(https://invalid/)' }]));
  assert.throws(() => compile([{ rect: [0, 0, 999999, 999999], fill: 'ink' }]));
});

test('view, select, stream a revision, preview, merge and reverse only the intended strokes', async (t) => {
  const { call, get, live, peer, orig } = setup(t);
  const watch = (person) => {
    const screen = new EventEmitter(),
      packets = [];
    screen.send = (x) => packets.push(JSON.parse(x));
    live.join(screen, { ...peer, person, key: person, preview: true }, '');
    return packets;
  };
  const own = watch(peer.person),
    other = watch('another');
  const { revision } = await call('view');
  await assert.rejects(call('select', { strokes: '1', revision: 'stale' }), /revision/);
  const { selection } = await call('select', { strokes: '1', revision });
  const { draft } = await call('draw', { selection, shapes: [{ circle: [0, 0, 18] }] });
  assert.equal(own.at(-1).type, 'drawing');
  assert.ok(!other.some((m) => m.type === 'drawing'));
  assert.equal(F.serialize(get()), F.serialize(orig));
  const next = await call('draw', { draft, shapes: [{ rect: [0, 0, 20, 10] }] });
  assert.equal(next.added, 2);
  await assert.rejects(call('apply', { draft }), /superseded/);
  const revised = await call('draw', {
    draft: next.draft,
    revise: true,
    quick: true,
    shapes: [{ ellipse: [0, 0, 24, 13], fill: 'ink' }],
  });
  const line = compile([{ d: 'M100 50l25 50' }])[0];
  await live.submit(peer, [{ rev: 1, delta: { page: 0, add: [{ value: line }] } }]);
  const preview = await call('preview', { draft: revised.draft });
  assert.equal(preview.strokes, 2 + revised.added);
  assert.equal(get().pages[0].strokes.length, 3);
  const applied = await call('apply', { draft: revised.draft });
  assert.equal(get().pages[0].strokes.length, preview.strokes);
  assert.equal(own.at(-1).undo, applied.undo);
  assert.equal(other.at(-1).type, 'saved');
  await assert.rejects(
    live.drawing({ ...peer, person: 'another' }, { op: 'undo', undo: applied.undo }),
    /not available/
  );
  await call('apply', { undo: applied.undo });
  orig.pages[0].strokes.push(line);
  assert.equal(F.serialize(get()), F.serialize(orig));
});

test('a gradient on a fractional canvas frame can be undone exactly; erasing a trailing page is reversible', async (t) => {
  const { call, get, replace } = setup(t);
  const original = F.serialize(get());
  const { selection } = await call('select', { box: [-50, -50, 300, 200] });
  const proposal = await call('draw', {
    selection,
    shapes: [
      {
        d: 'M30 160 Q100 50 80 5 C130 50 155 20 161 80 Q188 50 187 20 C286 249 97 280 30 160 Z',
        fill: ['#dc2310', '#ffbd25'],
        width: 3,
      },
    ],
  });
  const saved = await call('apply', { draft: proposal.draft });
  await call('apply', { undo: saved.undo });
  assert.equal(F.serialize(get()), original);
  const pages = F.empty({ layout: 'pages' });
  pages.pages.push({ ...F.blankPage(), strokes: compile([{ rect: [40, 40, 40, 40] }]) });
  replace(pages);
  const last = await call('view', { page: 2 });
  const erased = await call('draw', { page: 2, selection: last.groups[0].selection, shapes: [] });
  assert.equal(erased.strokes, 0);
  const change = await call('apply', { draft: erased.draft });
  assert.equal(get().pages.length, 1);
  await call('apply', { undo: change.undo });
  assert.equal(F.serialize(get()), F.serialize(pages));
});

test('Pi previews only complete shapes, can be stopped mid-call, and finalizes without duplicates', async (t) => {
  const { live, peer, get, call } = setup(t);
  const packets = [];
  const screen = new EventEmitter();
  screen.send = (x) => packets.push(JSON.parse(x));
  live.join(screen, { ...peer, preview: true }, '');
  const stream = require('../ink-stream').streamDrawings({ post: (body) => live.drawing(peer, body), interval: 1 });
  const push = (id, delta) =>
    stream.update(
      { type: 'toolcall_delta', contentIndex: 0, delta, partial: { content: [{ name: 'ink_draw', id }] } },
      '/work'
    );
  const args = { path: 'sketch.ink.svg', shapes: [{ circle: [0, 0, 14] }, { d: 'M0 0l10 20' }] };
  const raw = JSON.stringify(args),
    cut = raw.indexOf('},{') + 1;
  push('early', raw.slice(0, cut - 1));
  await wait(12);
  assert.ok(!packets.find((x) => x.type === 'drawing'));
  push('early', raw.slice(cut - 1, cut));
  await wait(20);
  const first = packets.at(-1);
  assert.equal(first.add.length, 1);
  assert.ok(first.transient);
  await assert.rejects(call('apply', { draft: first.id }), /Still drawing/);
  push('early', raw.slice(cut));
  await wait(20);
  assert.equal(packets.at(-1).add.length, 2);
  await live.drawing(peer, { op: 'cancel', draft: first.id, stop: first.stop });
  const stopped = await stream.finish('early', args);
  await assert.rejects(call('draw', stopped), /stopped/);
  assert.equal(get().pages[0].strokes.length, 2);
  push('other', raw.slice(0, cut));
  await wait(20);
  const final = await stream.finish('other', args);
  const { draft, added } = await call('draw', final);
  assert.equal(added, 2);
  await call('apply', { draft });
  assert.equal(get().pages[0].strokes.length, 4);
  await stream.clear();
});

test('a stop, revoked permission, stale interior point, expiry and a second writer never remove ink', async (t) => {
  const { call, get, replace, live, peer } = setup(t, 250);
  const { selection } = await call('select', { box: [-30, -30, 70, 70] });
  const request = { selection, quick: true, shapes: [] };
  const { draft } = await call('draw', request);
  await assert.rejects(live.drawing({ ...peer, writable: false }, { op: 'apply', draft }), /Read-only/);
  await assert.rejects(live.drawing({ ...peer, person: 'another' }, { op: 'apply', draft }), /superseded/);
  await call('apply', { draft, cancel: true });
  await assert.rejects(call('apply', { draft }), /stopped/);
  const pending = await call('draw', request);
  const changed = get();
  changed.pages[0].strokes[0].pts[3] = 7;
  replace(changed);
  await assert.rejects(call('apply', { draft: pending.draft }), /changed/);
  await wait(300);
  await assert.rejects(call('apply', { draft: pending.draft }), /expired/);
  assert.equal(F.serialize(get()), F.serialize(changed));
});
