'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const zlib = require('node:zlib');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { MasterNotebook } = require('../brain/notebook.js');
const { createV2Server } = require('../brain/server.js');
const { createV2Bridge } = require('../brain/v1-bridge.js');
const { AgentCoordinator } = require('../brain/coordinator.js');
const { makeAdapterDescriptor, capabilitySupported } = require('../protocol/schema.js');
const { chromiumBinary, chromiumAvailable, CHROMIUM_TEST_FLAGS } = require('../../test/helpers/chromium.js');

const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function httpReq(urlStr, { method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname + u.search,
      method,
      headers,
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks);
        const enc = String(res.headers['content-encoding'] || '').toLowerCase();
        const decoded = enc === 'gzip' ? zlib.gunzipSync(raw) : raw;
        resolve({ status: res.statusCode, headers: res.headers, raw, body: decoded });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function launchCdpPage(t, url) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-navperf-'));
  t.after(() => fs.rmSync(userDataDir, { recursive: true, force: true }));

  const bin = chromiumBinary();
  const proc = spawn(bin, [
    ...CHROMIUM_TEST_FLAGS,
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--window-size=1280,900',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  t.after(() => { try { proc.kill('SIGKILL'); } catch {} });

  const wsUrl = await new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => reject(new Error('Timed out waiting for Chromium DevTools URL: ' + stderr)), 15000);
    proc.stderr.on('data', d => {
      stderr += d.toString('utf8');
      const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderr);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    proc.on('exit', code => { clearTimeout(timer); reject(new Error(`Chromium exited (${code}): ${stderr}`)); });
  });

  const list = await (await fetch(wsUrl.replace(/^ws:/, 'http:').replace(/\/devtools\/browser\/.*$/, '/json/list'))).json();
  const target = list.find(x => x.type === 'page') || list[0];
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  t.after(() => { try { ws.close(); } catch {} });

  let seq = 1;
  const pending = new Map();
  const pageErrors = [];
  ws.onmessage = ev => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message));
      else p.resolve(msg.result);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      pageErrors.push(msg.params?.exceptionDetails?.text || 'Uncaught exception');
    }
  };

  const cdp = (method, params = {}) => new Promise((resolve, reject) => {
    const id = seq++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });

  await cdp('Page.enable');
  await cdp('Runtime.enable');
  await cdp('Page.navigate', { url });

  const evalJs = async expr => {
    const res = await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) {
      throw new Error('Page eval error: ' + (res.exceptionDetails.exception?.description || res.exceptionDetails.text));
    }
    return res.result ? res.result.value : undefined;
  };

  const waitFor = async (expr, label, timeoutMs = 8000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const val = await evalJs(`Boolean(${expr})`);
      if (val) return;
      await new Promise(r => setTimeout(r, 25));
    }
    throw new Error(`Timed out waiting for ${label}`);
  };

  return { evalJs, waitFor, pageErrors };
}

test('MasterNotebook: streaming coalescing, image stripping from timeline_events, and bounded pruning', () => {
  const nb = new MasterNotebook(':memory:');
  try {
    const conv = nb.createConversation({ title: 'Perf test', cwd: '/tmp/perf', projectId: 'perf' });
    const bigB64 = TINY_PNG_B64.repeat(400); // ~35 KB fake image payload
    const u1 = nb.createNode({
      conversationId: conv.id,
      parentId: null,
      kind: 'user',
      text: 'Look at this screenshot',
      parts: [{ kind: 'image', label: 'shot.png', mimeType: 'image/png', data: bigB64, preview: `data:image/png;base64,${bigB64}` }],
      setHead: true,
    });

    // timeline_events must NEVER store raw base64 image blobs!
    const createdRow = nb.db.prepare("SELECT payload_json FROM timeline_events WHERE type = 'node_created' ORDER BY seq DESC LIMIT 1").get();
    assert.ok(createdRow, 'node_created event recorded');
    assert.ok(!createdRow.payload_json.includes(bigB64), 'raw base64 stripped from timeline_events');
    assert.ok(createdRow.payload_json.includes('/images/0'), 'externalized image URL stored in event payload');

    // Simulate 50 streaming flushes on a running assistant node + 1 final completion
    const a1 = nb.createNode({
      conversationId: conv.id,
      parentId: u1.id,
      kind: 'assistant',
      status: 'running',
      text: '',
      setHead: true,
    });
    let lastSeq = 0;
    for (let i = 1; i <= 50; i++) {
      nb.updateNode(a1.id, { text: 'token '.repeat(i), blocks: [{ kind: 'text', text: 'token '.repeat(i) }] });
      const curSeq = nb.latestSeq(conv.id);
      assert.ok(curSeq > lastSeq, 'seq strictly monotonic across streaming flushes');
      lastSeq = curSeq;
    }
    const streamingRows = nb.db.prepare("SELECT COUNT(*) AS c FROM timeline_events WHERE conversation_id = ? AND type = 'node_updated'").get(conv.id).c;
    assert.equal(streamingRows, 1, '50 streaming node_updated flushes coalesce into 1 row');

    nb.updateNode(a1.id, { status: 'completed', text: 'Done!' }, { eventType: 'node_status' });
    const afterDoneStreaming = nb.db.prepare("SELECT COUNT(*) AS c FROM timeline_events WHERE conversation_id = ? AND type = 'node_updated'").get(conv.id).c;
    assert.equal(afterDoneStreaming, 0, 'final node_status cleans up superseded streaming node_updated row');

    // Pruning caps timeline_events and advances prunedFloorSeq cleanly
    for (let i = 0; i < 240; i++) {
      nb.appendEvent(conv.id, 'queue_updated', { queue: [], n: i });
    }
    const beforePrune = nb.db.prepare('SELECT COUNT(*) AS c FROM timeline_events').get().c;
    assert.ok(beforePrune > 200);
    const pruneRes = nb.pruneEvents({ maxTotal: 100, batchLimit: 500 });
    assert.ok(pruneRes.deleted >= 100);
    const afterPrune = nb.db.prepare('SELECT COUNT(*) AS c FROM timeline_events').get().c;
    assert.ok(afterPrune <= 105, `expected <= 105 rows after prune, got ${afterPrune}`);
    assert.ok(nb.prunedFloorSeq() > 0, 'prunedFloorSeq tracks deleted high-water mark');
    assert.ok(nb.latestSeq(conv.id) >= nb.prunedFloorSeq(), 'latestSeq never falls below prunedFloorSeq');
  } finally {
    nb.close();
  }
});

test('v1-bridge: gzipped externalized snapshot, immutable image endpoint with guest isolation, and single-trip open-v1', async () => {
  const bridge = createV2Bridge({
    dbPath: ':memory:',
    appDir: path.join(__dirname, '..', '..'),
    wallsFor: () => null,
    principalFor: () => ({}),
    createHost: () => ({ call: async () => null, stop: () => {}, dispose: () => {} }),
    isOwnerTier: id => !id || id.tier === 'owner',
    isGuestUser: id => Boolean(id && id.guest),
    canAccessConversation: () => false,
    resolveV1Session: async (_id, key) => ({
      sourceKey: 'pi:/tmp/fake-v1.jsonl',
      harness: 'pi',
      sourcePath: '/tmp/fake-v1.jsonl',
      title: 'Imported V1 Session',
      cwd: '/tmp/proj',
      projectId: 'proj',
      mtimeMs: 12345,
      v1Key: key,
    }),
    parseV1CachedSession: async () => ({
      meta: { cwd: '/tmp/proj', title: 'Imported V1 Session' },
      messages: [
        { role: 'user', text: 'Hello from v1', createdAt: new Date().toISOString() },
        { role: 'assistant', text: 'Reply from v1 '.repeat(300), createdAt: new Date().toISOString() },
      ],
    }),
  });

  const owner = { tier: 'owner', user: { id: 'owner' } };
  const intruder = { tier: 'guest', guest: true, user: { id: 'stranger' } };
  let activeIdentity = owner;

  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    bridge.handleRequest(req, res, u, activeIdentity).catch(err => {
      res.writeHead(err.status || 500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;

  try {
    // 1. Conversation with large inline image + prose -> gzipped & externalized
    const conv = bridge.notebook.createConversation({ title: 'Screenshots', cwd: '/tmp/proj', projectId: 'proj', ownerId: 'owner' });
    const imgNode = bridge.notebook.createNode({
      conversationId: conv.id,
      parentId: null,
      kind: 'user',
      text: 'Check this image ' + 'lorem ipsum '.repeat(400),
      parts: [{ kind: 'image', label: 'pixel.png', mimeType: 'image/png', data: TINY_PNG_B64, preview: `data:image/png;base64,${TINY_PNG_B64}` }],
      setHead: true,
    });

    const snapRes = await httpReq(`${base}/api/v2/conversations/${encodeURIComponent(conv.id)}`, {
      headers: { 'Accept-Encoding': 'gzip' },
    });
    assert.equal(snapRes.status, 200);
    assert.equal(snapRes.headers['content-encoding'], 'gzip', 'large JSON snapshot is gzip-compressed');
    assert.ok(snapRes.raw.length < snapRes.body.length / 2, 'gzip meaningfully shrinks JSON payload');
    const snap = JSON.parse(snapRes.body.toString('utf8'));
    const part = snap.nodes[0].parts[0];
    assert.equal(part.data, undefined, 'inline base64 data omitted from JSON snapshot');
    assert.equal(part.preview, `/api/v2/conversations/${encodeURIComponent(conv.id)}/nodes/${encodeURIComponent(imgNode.id)}/images/0`);

    // 2. Binary image endpoint serves exact PNG bytes with immutable cache header
    const imgRes = await httpReq(`${base}${part.preview}`);
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers['content-type'], 'image/png');
    assert.match(String(imgRes.headers['cache-control']), /immutable/);
    assert.deepEqual(imgRes.body, Buffer.from(TINY_PNG_B64, 'base64'));

    // 3. Unauthorized guest cannot read the image
    activeIdentity = intruder;
    const denied = await httpReq(`${base}${part.preview}`);
    assert.equal(denied.status, 403, 'guest without conversation access cannot fetch node images');
    activeIdentity = owner;

    // 4. Single-trip POST /api/v2/open-v1 returns full snapshot directly
    const v1Res = await httpReq(`${base}/api/v2/open-v1`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept-Encoding': 'gzip' },
      body: JSON.stringify({ key: 'pi/fake-v1.jsonl' }),
    });
    assert.equal(v1Res.status, 200);
    const v1Snap = JSON.parse(v1Res.body.toString('utf8'));
    assert.ok(v1Snap.conversation && v1Snap.conversation.id, 'open-v1 returns conversation');
    assert.ok(Array.isArray(v1Snap.nodes) && v1Snap.nodes.length === 2, 'open-v1 returns full nodes in 1 round-trip');
    assert.equal(typeof v1Snap.latestSeq, 'number');
    assert.equal(v1Snap.canAct, true);
  } finally {
    await new Promise(r => srv.close(r));
    bridge.close();
  }
});

test('Real Chromium E2E: rapid switching aborts stale slow fetches, tail-window renders 120-row history fast, and LRU cache avoids refetches', { skip: !chromiumAvailable() }, async t => {
  const nb = new MasterNotebook(':memory:');
  const fakeHands = {
    async call(op) {
      if (op === 'discover') {
        return [makeAdapterDescriptor({
          id: 'agy',
          name: 'Antigravity',
          maker: 'Google',
          available: true,
          models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['normal'] }],
          capabilities: { look: capabilitySupported(), full: capabilitySupported() },
        })];
      }
      if (op === 'projectsList') return [];
      return null;
    },
    startRun() { return 'run_noop'; },
    abortRun() {},
    respondApproval() {},
  };
  const coordinator = new AgentCoordinator({ notebook: nb, hands: fakeHands });

  // Create 3 conversations: A (slow on server), B (fast), C (long 60-turn = 120-row history)
  const convA = nb.createConversation({ title: 'Slow Conv A', cwd: '/tmp/a', projectId: 'a' });
  const aU = nb.createNode({ conversationId: convA.id, parentId: null, kind: 'user', text: 'Slow A question', setHead: true });
  nb.createNode({ conversationId: convA.id, parentId: aU.id, kind: 'assistant', text: 'Slow A answer', setHead: true });

  const convB = nb.createConversation({ title: 'Fast Conv B', cwd: '/tmp/b', projectId: 'b' });
  const bU = nb.createNode({ conversationId: convB.id, parentId: null, kind: 'user', text: 'Fast B question', setHead: true });
  nb.createNode({ conversationId: convB.id, parentId: bU.id, kind: 'assistant', text: 'Fast B answer', setHead: true });

  const convC = nb.createConversation({ title: 'Long Conv C', cwd: '/tmp/c', projectId: 'c' });
  let prevId = null;
  for (let i = 1; i <= 60; i++) {
    const u = nb.createNode({ conversationId: convC.id, parentId: prevId, kind: 'user', text: `Long turn ${i} user prompt`, setHead: true });
    const a = nb.createNode({ conversationId: convC.id, parentId: u.id, kind: 'assistant', text: `Long turn ${i} assistant reply`, setHead: true });
    prevId = a.id;
  }

  const v2Srv = createV2Server({ notebook: nb, hands: fakeHands, coordinator });
  // Wrap the server's request listener to artificially delay convA by 400ms and count GETs!
  const fetchCounts = new Map();
  const origListener = v2Srv.server.listeners('request')[0];
  v2Srv.server.removeAllListeners('request');
  v2Srv.server.on('request', (req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const m = /^\/api\/v2\/conversations\/([^/]+)$/.exec(u.pathname);
    if (req.method === 'GET' && m) {
      const cid = decodeURIComponent(m[1]);
      fetchCounts.set(cid, (fetchCounts.get(cid) || 0) + 1);
      if (cid === convA.id) {
        setTimeout(() => {
          if (!res.destroyed) origListener(req, res);
        }, 400);
        return;
      }
    }
    origListener(req, res);
  });

  await new Promise(r => v2Srv.server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${v2Srv.server.address().port}`;
  try {
    const page = await launchCdpPage(t, baseUrl);

    // Wait for sidebar conversation buttons to appear
    await page.waitFor(`document.querySelectorAll('[data-open-conv]').length >= 3`, 'sidebar conversations');

    // 1. Rapidly click Slow Conv A -> Fast Conv B -> Long Conv C!
    await page.evalJs(`(() => {
      const clickConv = id => document.querySelector('[data-open-conv="' + id + '"]').click();
      clickConv(${JSON.stringify(convA.id)});
      setTimeout(() => clickConv(${JSON.stringify(convB.id)}), 30);
      setTimeout(() => clickConv(${JSON.stringify(convC.id)}), 60);
    })()`);

    // Wait past Conv A's 400ms delayed server response
    await new Promise(r => setTimeout(r, 650));

    const landed = await page.evalJs(`({
      activeId: window.__chatteringV2.store.activeConvId,
      title: document.getElementById('convTitleInput').value,
      rowCount: document.querySelectorAll('#timelineList > .timeline-row').length,
      hasOlderBtn: !!document.querySelector('[data-load-older]'),
      hasLatestTurn: document.getElementById('timelineList').textContent.includes('Long turn 60 assistant reply'),
    })`);
    assert.equal(landed.activeId, convC.id, 'rapid A->B->C click lands and stays on C (stale slow A never overwrites!)');
    assert.equal(landed.title, 'Long Conv C');
    assert.equal(landed.hasLatestTurn, true, 'tail of long conversation is rendered immediately');
    assert.equal(landed.hasOlderBtn, true, 'long conversation shows "Show earlier turns" bar');
    assert.ok(landed.rowCount <= 42, `expected windowed initial render <= 42 rows, got ${landed.rowCount}`);

    // 2. Click "Show earlier turns" then "Show all"
    await page.evalJs(`document.querySelector('[data-load-older]').click()`);
    const afterStep = await page.evalJs(`document.querySelectorAll('#timelineList > .timeline-row').length`);
    assert.ok(afterStep > landed.rowCount && afterStep <= 82, `stepping older rows grew from ${landed.rowCount} to ${afterStep}`);

    await page.evalJs(`document.querySelector('[data-load-all-older]').click()`);
    const afterAll = await page.evalJs(`({
      rowCount: document.querySelectorAll('#timelineList > .timeline-row').length,
      hasTurn1: document.getElementById('timelineList').textContent.includes('Long turn 1 user prompt'),
    })`);
    assert.equal(afterAll.rowCount, 120, 'Show all renders all 120 rows');
    assert.equal(afterAll.hasTurn1, true);

    // 3. Switch to B and back to C -> C must serve instantaneously from client LRU cache (0 new HTTP GETs!)
    const cFetchesBefore = fetchCounts.get(convC.id) || 0;
    await page.evalJs(`document.querySelector('[data-open-conv="${convB.id}"]').click()`);
    await page.waitFor(`window.__chatteringV2.store.activeConvId === ${JSON.stringify(convB.id)}`, 'switch to B');
    const t0 = Date.now();
    await page.evalJs(`document.querySelector('[data-open-conv="${convC.id}"]').click()`);
    await page.waitFor(`window.__chatteringV2.store.activeConvId === ${JSON.stringify(convC.id)}`, 'switch back to C');
    const switchMs = Date.now() - t0;
    const cFetchesAfter = fetchCounts.get(convC.id) || 0;
    assert.equal(cFetchesAfter, cFetchesBefore, 'switching back to cached Conv C performs ZERO extra HTTP GETs');
    assert.ok(switchMs < 300, `cached switch completed fast (${switchMs}ms)`);
    assert.deepEqual(page.pageErrors, [], 'zero uncaught browser errors');
  } finally {
    v2Srv.close();
    nb.close();
  }
});
