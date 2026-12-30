'use strict';
// End to end over real WebSockets: a running answer streams to screens as
// numbered live patches. A screen that joins mid-answer, misses a patch, or
// reconnects ends up with exactly the coordinator's state; an older screen
// that does not announce `nodeStream` still gets durable snapshots; durable
// snapshots that would only repeat what a screen holds are not sent to it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { pathToFileURL } = require('node:url');

const { MasterNotebook } = require('../brain/notebook.js');
const { AgentCoordinator } = require('../brain/coordinator.js');
const { EventBus } = require('../brain/event-bus.js');
const { makeAdapterDescriptor, capabilitySupported } = require('../protocol/schema.js');

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms = 4000, what = 'condition') {
  const t0 = Date.now();
  for (;;) {
    if (await fn()) return;
    if (Date.now() - t0 > ms) throw new Error('timed out waiting for ' + what);
    await sleep(15);
  }
}
const liveOf = n => JSON.parse(JSON.stringify({ text: n.text, blocks: n.blocks, usage: n.usage || null }));

test('live patches keep every screen exact through joins, gaps, reconnects and the end of the run', async t => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'chattering-live-stream-'));
  const nb = new MasterNotebook(path.join(tmp, 'nb.db'));
  const bus = new EventBus(nb);
  const server = http.createServer((req, res) => { res.statusCode = 404; res.end(); });
  server.on('upgrade', (req, socket, head) => bus.handleUpgrade(req, socket, head, null));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  t.after(async () => {
    bus.close();
    await new Promise(r => server.close(r));
    nb.close();
    await fsp.rm(tmp, { recursive: true, force: true });
  });

  // The run is scripted step by step so the test can interleave screens.
  let handlers = null;
  const fakeHands = {
    async call(op) {
      if (op === 'discover') {
        return [makeAdapterDescriptor({
          id: 'pi', name: 'Pi', maker: 'Pi', available: true,
          models: [{ id: 'test/model', label: 'Test', efforts: ['normal'] }],
          capabilities: { look: capabilitySupported(), ask: capabilitySupported(), full: capabilitySupported() },
        })];
      }
      return null;
    },
    async startRun(spec, h) { handlers = h; return { cancel() {} }; },
  };
  const coord = new AgentCoordinator({ notebook: nb, hands: fakeHands });
  const conv = nb.createConversation({ title: 'Live stream', cwd: tmp });
  const { assistantNodes } = await coord.sendMessage(conv.id, {
    text: 'Write a big file',
    accessMode: 'full',
    targets: [{ agentId: 'pi', modelId: 'test/model' }],
  });
  const nodeId = assistantNodes[0].id;
  await until(() => handlers, 2000, 'run start');
  const liveNow = () => nb.getConversationSnapshot(conv.id).nodes.find(n => n.id === nodeId);

  // Screen A: the real v2 store (announces nodeStream).
  globalThis.location = { protocol: 'http:', host: `127.0.0.1:${port}` };
  if (typeof globalThis.localStorage === 'undefined') {
    const mem = new Map();
    globalThis.localStorage = { getItem: k => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, String(v)), removeItem: k => mem.delete(k) };
  }
  const { Store } = await import(pathToFileURL(path.join(__dirname, '../ui/state.js')).href);
  const store = new Store({ wsPath: '/ws' });
  const received = { a: [], legacy: [] };

  handlers.onEvent({ kind: 'thinking_delta', delta: 'Planning the file. ' });
  for (let i = 0; i < 20; i++) handlers.onEvent({ kind: 'text_delta', delta: `word${i} ` });
  await sleep(60);

  // A joins mid-answer from the HTTP snapshot, then subscribes.
  store._applySnapshot(nb.getConversationSnapshot(conv.id));
  store.connectWs();
  await until(() => store.ws && store.ws.readyState === 1, 3000, 'store socket');
  const origOnMessage = store.ws.onmessage;
  store.ws.onmessage = ev => { received.a.push(String(ev.data)); origOnMessage(ev); };

  // Screen B: an older client (no features).
  const legacy = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const legacyNodes = new Map();
  legacy.onmessage = ev => {
    received.legacy.push(String(ev.data));
    const msg = JSON.parse(ev.data);
    if (msg.type === 'event' && msg.event && msg.event.payload && msg.event.payload.node) legacyNodes.set(msg.event.payload.node.id, msg.event.payload.node);
    if (msg.type === 'event' && msg.event && msg.event.type === 'node_stream') legacyNodes.set('__got_stream__', true);
  };
  await new Promise(r => { legacy.onopen = r; });
  t.after(() => { try { store.destroy(); } catch {} try { legacy.close(); } catch {} });
  legacy.send(JSON.stringify({ type: 'subscribe', conversationId: conv.id, afterSeq: 0 }));

  // The model writes a 120 KB file as tool arguments, piece by piece.
  const content = 'const line = "' + 'x'.repeat(40) + '";\n';
  const pieces = [];
  let raw = '{"path":"big.js","content":"';
  pieces.push(raw);
  for (let i = 0; i < 2400; i++) pieces.push(content.replace('\n', '\\n'));
  pieces.push('"}');
  let offset = 0;
  handlers.onEvent({ kind: 'tool_args_delta', callId: 'tmp_w', name: 'write', argsDelta: '', argsOffset: 0, phase: 'args' });
  for (let i = 0; i < pieces.length; i += 60) {
    const piece = pieces.slice(i, i + 60).join('');
    handlers.onEvent({ kind: 'tool_args_delta', callId: 'tmp_w', name: 'write', argsDelta: piece, argsOffset: offset, phase: 'args' });
    offset += piece.length;
    await sleep(8);
  }
  await sleep(80);
  await until(() => {
    const mine = store.nodes.get(nodeId);
    return mine && JSON.stringify(liveOf(mine)) === JSON.stringify(liveOf(liveNow()));
  }, 3000, 'A to match the live state while arguments stream');
  const argsBlock = store.nodes.get(nodeId).blocks.find(b => b.kind === 'tool');
  assert.equal(argsBlock.phase, 'args');
  assert.equal(argsBlock.rawArgs.length, offset, 'the screen holds every character the model wrote so far');

  // A misses a patch: it notices the gap and heals by re-subscribing.
  const cur = store.nodes.get(nodeId);
  store._applyNodeStream({ conversationId: conv.id, payload: { nodeId, liveSeq: cur.liveSeq + 5, ops: [] } });
  handlers.onEvent({ kind: 'text_delta', delta: 'after the gap ' });
  await sleep(300);
  await until(() => JSON.stringify(liveOf(store.nodes.get(nodeId))) === JSON.stringify(liveOf(liveNow())), 3000, 'A to heal after a gap');

  // The tool starts and prints a long capped log.
  handlers.onEvent({ kind: 'tool_start', callId: 'call_w', tempCallId: 'tmp_w', name: 'write', args: { path: 'big.js', content: 'x' }, summary: 'big.js' });
  let log = '';
  for (let i = 0; i < 400; i++) {
    log += `step ${i} done\n`;
    handlers.onEvent({ kind: 'tool_update', callId: 'call_w', output: log.slice(-2000) });
    if (i % 40 === 0) await sleep(10);
  }
  await sleep(80);
  await until(() => JSON.stringify(liveOf(store.nodes.get(nodeId))) === JSON.stringify(liveOf(liveNow())), 3000, 'A to follow the live log');

  // A reconnects (sleep, network change): the subscription restores the exact state.
  store.ws.close();
  handlers.onEvent({ kind: 'text_delta', delta: 'while A was away ' });
  await until(() => store.ws && store.ws.readyState === 1, 5000, 'reconnect');
  const reOnMessage = store.ws.onmessage;
  store.ws.onmessage = ev => { received.a.push(String(ev.data)); reOnMessage(ev); };
  await until(() => JSON.stringify(liveOf(store.nodes.get(nodeId))) === JSON.stringify(liveOf(liveNow())), 3000, 'A to resync after reconnect');

  handlers.onEvent({ kind: 'tool_end', callId: 'call_w', name: 'write', output: log.slice(-2000), isError: false });
  handlers.onEvent({ kind: 'text_delta', delta: 'Done.' });
  await sleep(60);
  handlers.onDone({ status: 'completed', text: '' });
  await until(() => store.nodes.get(nodeId).status === 'completed', 3000, 'final status on A');
  await until(() => legacyNodes.get(nodeId) && legacyNodes.get(nodeId).status === 'completed', 3000, 'final status on the older client');

  const finalNode = nb.getNode(nodeId);
  assert.deepEqual(liveOf(store.nodes.get(nodeId)), liveOf(finalNode), 'A ends with exactly the saved answer');
  assert.deepEqual(liveOf(legacyNodes.get(nodeId)), liveOf(finalNode), 'the older client ends with the saved answer too');
  assert.equal(store.nodes.get(nodeId).liveSeq, undefined, 'a finished answer takes no more patches');
  assert.equal(legacyNodes.get('__got_stream__'), undefined, 'clients without nodeStream never get patches');

  // A never received a durable node_updated that repeated a state it held.
  const aMsgs = received.a.map(s => JSON.parse(s));
  const aDurable = aMsgs.filter(m => m.type === 'event' && m.event.type === 'node_updated' && m.event.payload.node && m.event.payload.node.id === nodeId);
  const aPatches = aMsgs.filter(m => m.type === 'event' && m.event.type === 'node_stream');
  assert.ok(aPatches.length > 10, 'A was fed live patches');
  assert.equal(aDurable.length, 0, 'durable snapshots that repeat a held state are not sent to A');
  // Patches cost about what the model wrote (JSON escaping included); the
  // full copies A received are only the resyncs this test caused on purpose.
  const patchBytes = aPatches.reduce((n, m) => n + JSON.stringify(m).length, 0);
  const written = offset + log.length;
  assert.ok(patchBytes < written * 2.5, `patches carried ${patchBytes} bytes for ${written} characters written`);
});
