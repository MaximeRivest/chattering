'use strict';
// Live node patches: the server differ (v2/brain/live-patch.js) and the
// screen-side applier (applyLivePatch in v2/ui/state.js) must agree exactly,
// stay small while answers grow, and refuse patches that do not fit.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { mirrorLive, diffLive, stringOp, findWindow } = require('../brain/live-patch.js');

let applyLivePatch;
test.before(async () => {
  ({ applyLivePatch } = await import(pathToFileURL(path.join(__dirname, '../ui/state.js')).href));
});

function clone(v) { return JSON.parse(JSON.stringify(v)); }
function liveOf(node) { return { text: node.text, blocks: node.blocks, usage: node.usage }; }
function bytesOf(ops) { return JSON.stringify(ops).length; }

test('string ops: append, sliding window and replace reproduce the new string exactly', () => {
  assert.equal(stringOp('abc', 'abc'), null);
  assert.deepEqual(stringOp('abc', 'abcdef'), { a: 'def', o: 3 });

  const cap = 200;
  const long = Array.from({ length: 80 }, (_, i) => `line ${i}\n`).join('');
  const prev = long.slice(-cap);
  const next = (prev + 'line 80\nline 81\n').slice(-cap);
  const op = stringOp(prev, next);
  assert.ok('w' in op, 'a capped buffer that scrolled becomes a window op');
  assert.equal(op.w, 'line 80\nline 81\n');
  assert.equal(prev.slice(op.s) + op.w, next);

  // Short overlap (less than the probe length).
  const w = findWindow('xxxxxxxxxxabc', 'abcNEW');
  assert.deepEqual(w, { drop: 10, tail: 'NEW' });

  assert.deepEqual(stringOp('hello', 'world'), { v: 'world' });
});

test('round trip: random streaming histories patch a screen to the exact server state', () => {
  let seed = 7;
  const rnd = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  const words = ['alpha ', 'beta ', 'gamma\n', '{"path":"a.js",', '"content":"x\\ny"', '}', 'é ✓ ', ''];
  for (let round = 0; round < 40; round++) {
    const server = { text: '', blocks: [], usage: null };
    let screen = { id: 'n1', status: 'running', text: '', blocks: [], usage: null, liveSeq: 0 };
    let mirror = mirrorLive(server);
    let seq = 0;
    for (let step = 0; step < 60; step++) {
      const kind = rnd(9);
      const last = server.blocks[server.blocks.length - 1];
      if (kind === 0) {
        server.text += words[rnd(words.length)];
        if (last && last.kind === 'text') last.text += words[rnd(words.length)];
        else server.blocks.push({ kind: 'text', text: words[rnd(words.length)] });
      } else if (kind === 1) {
        if (last && last.kind === 'thinking') last.text += words[rnd(words.length)];
        else server.blocks.push({ kind: 'thinking', text: 'Planning ' });
      } else if (kind === 2) {
        server.blocks.push({ kind: 'tool', callId: 'c' + step, name: 'write', args: {}, rawArgs: '', phase: 'args', output: '', done: false });
      } else if (kind === 3) {
        const t = [...server.blocks].reverse().find(b => b.kind === 'tool' && !b.done);
        if (t) t.rawArgs += words[rnd(words.length)];
      } else if (kind === 4) {
        const t = [...server.blocks].reverse().find(b => b.kind === 'tool' && !b.done);
        if (t) {
          t.phase = 'running';
          t.args = { path: 'a.js', content: 'x'.repeat(rnd(50)) };
          t.output = (t.output + 'out ' + step + '\n'.repeat(rnd(2))).slice(-40);
        }
      } else if (kind === 5) {
        const t = [...server.blocks].reverse().find(b => b.kind === 'tool' && !b.done);
        if (t) { t.done = true; t.phase = 'done'; delete t.rawArgs; t.diffStats = { add: rnd(9), del: rnd(4) }; }
      } else if (kind === 6) {
        // In-place mutation of nested objects (sub-agents), as the coordinator does.
        let host = server.blocks.find(b => Array.isArray(b.subagents));
        if (!host) { host = { kind: 'tool', callId: 'sub', name: 'subagent', args: {}, subagents: [], done: false }; server.blocks.push(host); }
        if (!host.subagents.length || rnd(3) === 0) host.subagents.push({ id: 's' + step, text: '', steps: [], status: 'running' });
        const sub = host.subagents[rnd(host.subagents.length)];
        sub.text = (sub.text + words[rnd(words.length)]).slice(-30);
        if (rnd(2)) sub.steps.push('step ' + step);
        if (rnd(5) === 0) sub.status = 'completed';
      } else if (kind === 7) {
        server.usage = { input: rnd(1000), output: rnd(500), contextTokens: rnd(9000) };
      } else if (server.blocks.length && rnd(4) === 0) {
        server.blocks.length = server.blocks.length - 1; // truncation is expressible too
      }
      const { ops, mirror: next } = diffLive(mirror, server);
      mirror = next;
      if (!ops.length) continue;
      seq++;
      const patched = applyLivePatch(screen, { nodeId: 'n1', liveSeq: seq, ops: clone(ops) });
      assert.ok(patched, `round ${round} step ${step}: patch must apply`);
      screen = patched;
      assert.deepEqual(clone(liveOf(screen)), clone(liveOf(server)), `round ${round} step ${step}: screen equals server`);
      assert.equal(screen.liveSeq, seq);
    }
  }
});

test('copy-on-write: unchanged blocks keep their identity, the original node is untouched', () => {
  const server = { text: 'Hi', blocks: [{ kind: 'text', text: 'Hi' }, { kind: 'tool', callId: 't', name: 'bash', args: { command: 'ls' }, output: '', done: false }], usage: null };
  const mirror = mirrorLive(server);
  const screen = { id: 'n', status: 'running', ...clone(server), liveSeq: 4 };
  const before = clone(screen);
  server.blocks[1].output = 'a.txt\n';
  const { ops } = diffLive(mirror, server);
  const next = applyLivePatch(screen, { nodeId: 'n', liveSeq: 5, ops });
  assert.equal(next.blocks[0], screen.blocks[0], 'the text block object is reused');
  assert.notEqual(next.blocks[1], screen.blocks[1]);
  assert.equal(next.blocks[1].output, 'a.txt\n');
  assert.deepEqual(screen, before, 'applying never mutates the previous node');
});

test('a patch made against another state is refused, never half-applied', () => {
  const screen = { id: 'n', text: 'abc', blocks: [{ kind: 'text', text: 'abc' }], usage: null, liveSeq: 1 };
  assert.equal(applyLivePatch(screen, { liveSeq: 2, ops: [{ p: ['text'], a: 'd', o: 2 }] }), null, 'wrong old length');
  assert.equal(applyLivePatch(screen, { liveSeq: 2, ops: [{ p: ['blocks', 5, 'text'], a: 'x', o: 0 }] }), null, 'missing block');
  assert.equal(applyLivePatch(screen, { liveSeq: 2, ops: [{ p: ['status'], v: 'done' }] }), null, 'only live fields');
  assert.equal(applyLivePatch(screen, { liveSeq: 2, ops: [{ p: ['blocks', 3], v: {} }] }), null, 'no holes in arrays');
  assert.equal(screen.text, 'abc');
});

test('patch size follows what the model writes, not the size of the answer', () => {
  // A 250 KB file streamed as tool arguments, 120 characters at a time.
  const server = { text: 'Writing the file now.', blocks: [{ kind: 'text', text: 'Writing the file now.' }], usage: null };
  let mirror = mirrorLive(server);
  const tool = { kind: 'tool', callId: 'w', name: 'write', args: {}, rawArgs: '', phase: 'args', output: '', done: false };
  server.blocks.push(tool);
  let total = 0;
  let patches = 0;
  const piece = '{"x":"' + 'y'.repeat(112) + '"},';
  while (tool.rawArgs.length < 250000) {
    tool.rawArgs += piece;
    const { ops, mirror: next } = diffLive(mirror, server);
    mirror = next;
    total += bytesOf(ops);
    patches++;
  }
  // Roughly the streamed text plus a small envelope per patch, never quadratic.
  assert.ok(total < 250000 + patches * 120, `patches carried ${total} bytes for 250 KB of arguments`);

  // A capped live output buffer (the last 16 KB of a build log) costs only new lines.
  const out = { text: '', blocks: [{ kind: 'tool', callId: 'b', name: 'bash', args: { command: 'make' }, output: '', done: false }], usage: null };
  let m2 = mirrorLive(out);
  let log = '';
  let outBytes = 0;
  let fullResends = 0;
  for (let i = 0; i < 3000; i++) {
    log += `compiling unit ${i} of 3000 ...ok\n`;
    out.blocks[0].output = log.slice(-16000);
    const { ops, mirror: next } = diffLive(m2, out);
    m2 = next;
    outBytes += bytesOf(ops);
    if (ops.some(op => 'v' in op)) fullResends++;
  }
  assert.equal(fullResends, 0, 'a scrolling capped buffer is never resent whole');
  // One patch per 33-character line here: about 80 bytes of path and lengths
  // each, against 16 KB per update if the buffer were resent.
  assert.ok(outBytes < 3000 * 130, `window ops kept output patches small (${outBytes} bytes for ${log.length} of log)`);
});

test('a provider that keeps its stream alive is given longer before the run counts as stalled', { timeout: 30000 }, async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const { MasterNotebook } = require('../brain/notebook.js');
  const { AgentCoordinator } = require('../brain/coordinator.js');
  const { makeAdapterDescriptor, capabilitySupported } = require('../protocol/schema.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-stall-'));
  const nb = new MasterNotebook(path.join(tmp, 'nb.db'));
  const runs = [];
  const hands = {
    async call(op) {
      if (op === 'discover') {
        return [makeAdapterDescriptor({ id: 'agy', name: 'Antigravity', maker: 'Google', available: true,
          models: [{ id: 'g/m', label: 'G', efforts: ['normal'] }],
          capabilities: { look: capabilitySupported(), ask: capabilitySupported(), full: capabilitySupported() } })];
      }
      return null;
    },
    async startRun(spec, h) {
      const run = { h, cancelled: false };
      runs.push(run);
      return { cancel() { run.cancelled = true; h.onDone({ status: 'cancelled', text: '' }); } };
    },
  };
  const coord = new AgentCoordinator({ notebook: nb, hands });
  const stalled = [];
  coord.abortRunById = async runId => { stalled.push(runId); const r = runs[runs.length - 1]; if (!r.cancelled) { r.cancelled = true; r.h.onDone({ status: 'cancelled', text: '' }); } };
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  try {
    // 1. Silent, but the provider sends keep-alive frames: not stopped at the 5 s limit.
    const c1 = nb.createConversation({ title: 'alive', cwd: tmp });
    const s1 = await coord.sendMessage(c1.id, { text: 'write a huge file', accessMode: 'full', stallTimeoutMs: 5000, targets: [{ agentId: 'agy', modelId: 'g/m' }] });
    const n1 = s1.assistantNodes[0].id;
    await sleep(50);
    runs[0].h.onEvent({ kind: 'thinking_delta', delta: 'Planning a big file.' });
    for (let i = 0; i < 8; i++) { runs[0].h.onEvent({ kind: 'activity_hint', phase: 'buffering', keepalive: true }); await sleep(1000); }
    assert.equal(nb.getNode(n1).status, 'running', 'keep-alives from an open stream extend the wait');
    assert.equal(stalled.length, 0);
    runs[0].h.onDone({ status: 'completed', text: 'done' });
    runs[0].h.onDone({ status: 'cancelled', text: '' }); // a late second report changes nothing
    await sleep(50);
    assert.equal(nb.getNode(n1).status, 'completed', 'the first final report wins');

    // 2. Silent with no sign of life: stopped as stalled after the 5 s limit.
    const c2 = nb.createConversation({ title: 'silent', cwd: tmp });
    const s2 = await coord.sendMessage(c2.id, { text: 'hello', accessMode: 'full', stallTimeoutMs: 5000, targets: [{ agentId: 'agy', modelId: 'g/m' }] });
    const n2 = s2.assistantNodes[0].id;
    await sleep(50);
    runs[1].h.onEvent({ kind: 'thinking_delta', delta: 'Thinking.' });
    await sleep(7500);
    assert.equal(stalled.length, 1, 'a stream with no activity and no keep-alive is still stopped');
    assert.notEqual(nb.getNode(n2).status, 'running');
  } finally {
    nb.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('shutting down stores every running answer as it stands, even between durable snapshots', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const { MasterNotebook } = require('../brain/notebook.js');
  const { AgentCoordinator } = require('../brain/coordinator.js');
  const { makeAdapterDescriptor, capabilitySupported } = require('../protocol/schema.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-persist-live-'));
  const nb = new MasterNotebook(path.join(tmp, 'nb.db'));
  let handlers = null;
  const hands = {
    async call(op) {
      if (op === 'discover') {
        return [makeAdapterDescriptor({ id: 'pi', name: 'Pi', maker: 'Pi', available: true,
          models: [{ id: 't/m', label: 'T', efforts: ['normal'] }],
          capabilities: { look: capabilitySupported(), ask: capabilitySupported(), full: capabilitySupported() } })];
      }
      return null;
    },
    async startRun(spec, h) { handlers = h; return { cancel() {} }; },
  };
  try {
    const coord = new AgentCoordinator({ notebook: nb, hands });
    const conv = nb.createConversation({ title: 'persist', cwd: tmp });
    const { assistantNodes } = await coord.sendMessage(conv.id, { text: 'go', accessMode: 'full', targets: [{ agentId: 'pi', modelId: 't/m' }] });
    const id = assistantNodes[0].id;
    for (let i = 0; i < 50 && !handlers; i++) await new Promise(r => setTimeout(r, 10));
    handlers.onEvent({ kind: 'text_delta', delta: 'Half of an answer' });
    await new Promise(r => setTimeout(r, 80));
    assert.equal(nb.getNode(id).text, '', 'SQLite is still behind (the durable snapshot comes within a second)');
    assert.equal(nb.getConversationSnapshot(conv.id).nodes.find(n => n.id === id).text, 'Half of an answer', 'screens see it already');
    assert.equal(nb.persistLiveNodes(), 1);
    assert.equal(nb.getNode(id).text, 'Half of an answer', 'stored before the notebook closes');
  } finally {
    nb.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
