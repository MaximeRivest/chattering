'use strict';
// Regression tests for Chattering Anywhere phone connection reliability:
//  1. ICE candidate ordering (client buffers pre-offer, home buffers pre-offer
//     from older clients and sends SDP answer before its own ICE candidates).
//  2. Signaling WS heartbeat while waiting for an offline home (detects
//     half-open mobile sockets instead of hanging forever).
//  3. Concurrent ensureKey() deduplication and synchronous peer.nonce init.
//  4. Service worker clientId routing and head timeout when shell is silent.
//  5. Real Chromium shell.js + sw.js: anywhereWake() aborts a stale in-flight
//     connecting attempt, auto-reloads a 503 fallback iframe, and streams
//     > P.WINDOW HTML without flow-control deadlock.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawn } = require('node:child_process');
const P = require('../anywhere/protocol.js');
const Client = require('../anywhere/client.js');
const { createRelay } = require('../anywhere/relay.js');
const { createAnywhereHome, loadRtc } = require('../anywhere-home.js');
const { acceptWebSocket } = require('../wsserver.js');
const { chromiumBinary, chromiumAvailable, CHROMIUM_TEST_FLAGS } = require('./helpers/chromium.js');

const ROOT = path.join(__dirname, '..');
const rtc = loadRtc(ROOT);
after(async () => { await new Promise(r => setTimeout(r, 300)); if (rtc.cleanup) rtc.cleanup(); setTimeout(() => process.exit(), 1000); });
const skipRtc = rtc.error ? 'node-datachannel is not installed (npm ci --prefix runtime)' : false;
const listen = server => new Promise(res => server.listen(0, '127.0.0.1', () => res(server.address().port)));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, label, ms = 10000) => {
  const t0 = Date.now();
  while (!(await fn())) {
    if (Date.now() - t0 > ms) assert.fail('timed out: ' + label);
    await sleep(20);
  }
};

async function newDevice() {
  const pair = await P.subtle().generateKey(P.ECDSA, false, ['sign', 'verify']);
  return { privateKey: pair.privateKey, spki: new Uint8Array(await P.subtle().exportKey('spki', pair.publicKey)) };
}

function makeHomeWorld(t, appHandler) {
  return (async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anywhere-rel-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const app = http.createServer(appHandler || ((req, res) => { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end('ok'); }));
    const appPort = await listen(app);
    t.after(() => app.close());
    const relay = createRelay({ env: {}, noCache: true });
    const relayPort = await listen(relay.server);
    t.after(() => relay.close());
    const relayUrl = 'http://127.0.0.1:' + relayPort;
    let n = 0;
    const creds = new Map();
    const home = createAnywhereHome({
      dataDir: dir, appDir: ROOT,
      relayUrl: () => relayUrl,
      homeName: () => 'lambda',
      localTarget: () => ({ host: '127.0.0.1', port: appPort }),
      issueCredential: (userId, label) => { const id = 'c' + (++n), secret = 's-' + n; creds.set(id, { userId, secret, label }); return { secret, credentialId: id }; },
      credentialAlive: (userId, id) => creds.has(id) && creds.get(id).userId === userId,
      revokeCredential: (userId, id) => creds.delete(id),
      userOf: id => ({ id, name: 'Maxime' }),
    });
    t.after(() => home.stop());
    return { dir, app, appPort, relay, relayPort, relayUrl, home, creds };
  })();
}

test('signaling ordering: client sends offer before candidates; home buffers pre-offer candidates and answers before its own candidates', { skip: skipRtc, timeout: 30000 }, async t => {
  const w = await makeHomeWorld(t);
  const pairing = await w.home.pair('u1');
  const link = P.readPairingLink(new URL(pairing.url).hash);
  await until(() => w.home.status().relayState === 'ready', 'home registered');

  // 1) Normal Client.connect: verify outgoing client signals put offer first,
  //    and incoming home signals put answer before any home ICE candidates.
  const sentSignals = [];
  const recvSignals = [];
  class SpyWS extends WebSocket {
    constructor(url) {
      super(url);
      this.addEventListener('message', ev => {
        try {
          const m = JSON.parse(typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8'));
          if (m.t === 'signal' && m.data) recvSignals.push(m.data.sdp ? 'sdp:' + m.data.sdp.type : 'candidate');
        } catch {}
      });
    }
    send(raw) {
      try {
        const m = JSON.parse(raw);
        if (m.t === 'signal' && m.data) sentSignals.push(m.data.sdp ? 'sdp:' + m.data.sdp.type : 'candidate');
      } catch {}
      return super.send(raw);
    }
  }
  const device = await newDevice();
  const tunnel1 = await Client.connect({
    relay: w.relayUrl, homeId: link.homeId, device,
    pairing: { id: link.id, secret: link.secret },
    RTCPeerConnection: rtc.RTCPeerConnection, WebSocket: SpyWS, timeoutMs: 15000,
  });
  t.after(() => tunnel1.close());
  assert.equal(sentSignals[0], 'sdp:offer', 'client sends SDP offer before any ICE candidate: ' + JSON.stringify(sentSignals));
  assert.equal(recvSignals[0], 'sdp:answer', 'home sends SDP answer before any ICE candidate: ' + JSON.stringify(recvSignals));
  tunnel1.close();

  // 2) Simulate an older client (or reordered relay) where an ICE candidate
  //    arrives at anywhere-home.js BEFORE the SDP offer.
  let heldOffer = null;
  let injectedBeforeOffer = false;
  class ReorderWS extends WebSocket {
    send(raw) {
      try {
        const m = JSON.parse(raw);
        if (m.t === 'signal' && m.data && m.data.sdp && m.data.sdp.type === 'offer' && !heldOffer) {
          heldOffer = raw;
          // Release the offer shortly after the first candidate goes ahead of it.
          setTimeout(() => { if (heldOffer) { const o = heldOffer; heldOffer = null; super.send(o); } }, 60);
          return;
        }
        if (m.t === 'signal' && m.data && m.data.candidate && heldOffer) {
          injectedBeforeOffer = true;
          super.send(raw);
          const o = heldOffer;
          heldOffer = null;
          setTimeout(() => super.send(o), 25);
          return;
        }
      } catch {}
      return super.send(raw);
    }
  }
  const tunnel2 = await Client.connect({
    relay: w.relayUrl, homeId: link.homeId, device: { ...device, id: tunnel1.device },
    RTCPeerConnection: rtc.RTCPeerConnection, WebSocket: ReorderWS, timeoutMs: 15000,
  });
  t.after(() => tunnel2.close());
  assert.equal(injectedBeforeOffer, true, 'at least one ICE candidate was delivered before the SDP offer');
  assert.equal(tunnel2.device, tunnel1.device);
});

test('client.js detects a silently dead signaling WebSocket while waiting, and stays alive when pongs arrive', { timeout: 15000 }, async t => {
  let replyPong = false;
  let pings = 0;
  const srv = http.createServer((req, res) => { res.writeHead(404); res.end(); });
  srv.on('upgrade', (req, socket, head) => {
    const c = acceptWebSocket(req, socket, head);
    if (!c) return;
    c.on('message', raw => {
      const m = JSON.parse(String(raw));
      if (m.t === 'call') c.send(JSON.stringify({ t: 'offline' }));
      else if (m.t === 'ping') { pings++; if (replyPong) c.send(JSON.stringify({ t: 'pong' })); }
    });
  });
  const port = await listen(srv);
  t.after(() => srv.close());
  const relayUrl = 'http://127.0.0.1:' + port;
  const device = await newDevice();

  // Half-open socket: relay never replies to pings -> fails quickly with code 'relay'.
  const t0 = Date.now();
  const statuses = [];
  await assert.rejects(
    Client.connect({
      relay: relayUrl, homeId: 'AAAAAAAAAAAAAAAAAAAAAA', device,
      RTCPeerConnection: rtc.RTCPeerConnection, WebSocket,
      timeoutMs: 30000, waitHeartbeatMs: 120,
      onStatus: s => statuses.push(s),
    }),
    e => e.code === 'relay' && /stopped answering/i.test(e.message)
  );
  const elapsed = Date.now() - t0;
  assert.ok(statuses.includes('waiting'), 'entered waiting state');
  assert.ok(pings >= 2, 'sent heartbeat pings while waiting: ' + pings);
  assert.ok(elapsed < 3000, 'detected dead socket promptly instead of hanging forever: ' + elapsed + 'ms');

  // Healthy waiting socket: pongs arrive -> stays waiting well past 2.5x heartbeat.
  replyPong = true;
  pings = 0;
  const ctl = new AbortController();
  const waitingP = Client.connect({
    relay: relayUrl, homeId: 'AAAAAAAAAAAAAAAAAAAAAA', device,
    RTCPeerConnection: rtc.RTCPeerConnection, WebSocket,
    timeoutMs: 30000, waitHeartbeatMs: 100, signal: ctl.signal,
  });
  await sleep(450);
  assert.ok(pings >= 3, 'kept heartbeating while waiting: ' + pings);
  ctl.abort();
  await assert.rejects(waitingP, e => e.code === 'aborted');
});

test('anywhere-home.js deduplicates concurrent ensureKey() and sets peer.nonce synchronously', { skip: skipRtc, timeout: 30000 }, async t => {
  const w = await makeHomeWorld(t);
  // Concurrent cold-start key generation must never produce two different keys.
  const [p, id1, hk] = await Promise.all([w.home.pair('u1'), w.home.homeId(), w.home.homeKey()]);
  const link = P.readPairingLink(new URL(p.url).hash);
  assert.equal(link.homeId, id1);
  assert.equal(hk.homeId, id1);
  const onDisk = JSON.parse(fs.readFileSync(path.join(w.dir, 'anywhere.json'), 'utf8'));
  assert.equal(await P.homeIdOf(P.unb64u(onDisk.key.spki)), id1, 'saved key matches all concurrent callers');

  await until(() => w.home.status().relayState === 'ready', 'home registered');
  const device = await newDevice();
  const first = await Client.connect({
    relay: w.relayUrl, homeId: id1, device,
    pairing: { id: link.id, secret: link.secret },
    RTCPeerConnection: rtc.RTCPeerConnection, WebSocket, timeoutMs: 15000,
  });
  for (const peer of w.home._peers.values()) {
    assert.equal(typeof peer.nonce, 'string');
    assert.ok(peer.nonce.length >= 16, 'peer.nonce initialized');
  }
  const deviceId = first.device;
  first.close();

  // Rapid back-to-back reconnects: zero nonce/forged races.
  for (let i = 0; i < 4; i++) {
    const conn = await Client.connect({
      relay: w.relayUrl, homeId: id1, device: { ...device, id: deviceId },
      RTCPeerConnection: rtc.RTCPeerConnection, WebSocket, timeoutMs: 15000,
    });
    assert.equal(conn.device, deviceId);
    conn.close();
  }
});

test('sw.js prefers e.clientId shell and times out if the shell never responds', { timeout: 10000 }, async () => {
  const swSrc = fs.readFileSync(path.join(ROOT, 'anywhere', 'public', 'sw.js'), 'utf8');
  const listeners = new Map();
  const posted = [];
  const shellA = { id: 'shell-a', frameType: 'top-level', focused: true, visibilityState: 'visible', postMessage(msg, ports) { posted.push({ to: 'shell-a', msg, port: ports[0] }); } };
  const shellB = { id: 'shell-b', frameType: 'top-level', focused: false, visibilityState: 'hidden', postMessage(msg, ports) { posted.push({ to: 'shell-b', msg, port: ports[0] }); } };
  const ctx = {
    location: new URL('https://relay.example/sw.js'),
    URL, Headers, Request, Response, ReadableStream, CountQueuingStrategy, MessageChannel, Uint8Array, TypeError, Promise,
    clearTimeout,
    // Accelerate HEAD_TIMEOUT_MS so the test runs in milliseconds.
    setTimeout: (fn, ms) => setTimeout(fn, ms >= 10000 ? 60 : ms),
    importScripts() {},
    fetch: async () => new Response('ok'),
    caches: { open: async () => ({ match: async () => null, put: async () => {}, addAll: async () => {} }), keys: async () => [], delete: async () => {} },
    clients: { matchAll: async () => [shellA, shellB], claim: async () => {} },
    skipWaiting: async () => {},
    addEventListener(name, fn) { listeners.set(name, fn); },
  };
  ctx.self = ctx;
  vm.runInNewContext(swSrc, ctx, { filename: 'sw.js' });

  const fetchHandler = listeners.get('fetch');
  assert.ok(fetchHandler, 'fetch listener registered');

  // 1) Navigation from shell-b with silent shell -> routed to shell-b, then times out with 503.
  let respP = null;
  fetchHandler({
    clientId: 'shell-b',
    request: {
      url: 'https://relay.example/app',
      method: 'GET',
      mode: 'navigate',
      destination: 'iframe',
      redirect: 'manual',
      headers: new Headers(),
    },
    respondWith(p) { respP = p; },
  });
  const res = await respP;
  assert.equal(posted.length, 1);
  assert.equal(posted[0].to, 'shell-b', 'picked exact clientId shell over focused other shell');
  assert.equal(res.status, 503);
  assert.match(await res.text(), /Not connected to your computer/);

  // 2) Subresource fetch with silent shell -> times out cleanly with network error response.
  let subP = null;
  fetchHandler({
    clientId: 'shell-a',
    request: {
      url: 'https://relay.example/api/ping',
      method: 'GET',
      mode: 'cors',
      destination: '',
      redirect: 'follow',
      headers: new Headers(),
    },
    respondWith(p) { subP = p; },
  });
  const subRes = await subP;
  assert.equal(subRes.type, 'error', 'subresource timeout returns Response.error()');
});

test('browser shell.js + sw.js: wake aborts stale connecting, reloads 503 fallback iframe, and streams >1 MiB HTML', {
  skip: skipRtc || (!chromiumAvailable() && 'chromium is not installed'),
  timeout: 90000,
}, async t => {
  // Build a >1.2 MiB (post-gzip > P.WINDOW = 1 MiB) HTML document so onFetch's
  // HTML buffering path genuinely exercises flow-control credit advancement.
  const bigNoise = crypto.randomBytes(1200 * 1024).toString('base64');
  let rootHits = 0;
  const w = await makeHomeWorld(t, (req, res) => {
    if (req.url === '/') {
      rootHits++;
      if (rootHits === 1) {
        // First open returns a 503 fallback page (simulating a hiccup mid-load).
        res.writeHead(503, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end('<!doctype html><html><body><p>Not connected to your computer.</p></body></html>');
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(`<!doctype html><html><head><title>Chattering</title></head><body><div id="view">chattering-ok-${rootHits}</div><!-- ${bigNoise} --></body></html>`);
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  });

  // Transparent TCP/HTTP proxy in front of the real relay so we can blackhole
  // a specific /signal WebSocket upgrade on demand (simulating a stale
  // half-open phone connection before sleep / network switch).
  let blackholeNextSignal = false;
  const blackholedSockets = [];
  const proxy = http.createServer((req, res) => {
    const up = http.request({ host: '127.0.0.1', port: w.relayPort, method: req.method, path: req.url, headers: req.headers }, r => {
      res.writeHead(r.statusCode, r.headers);
      r.pipe(res);
    });
    up.on('error', () => { try { res.writeHead(502); res.end(); } catch {} });
    req.pipe(up);
  });
  proxy.on('upgrade', (req, socket, head) => {
    if (blackholeNextSignal && req.url === '/signal') {
      blackholeNextSignal = false;
      // Complete WS handshake and then silently drop all incoming frames (half-open!).
      const c = acceptWebSocket(req, socket, head);
      if (c) blackholedSockets.push(c);
      return;
    }
    const upstream = net.connect(w.relayPort, '127.0.0.1', () => {
      let raw = `${req.method} ${req.url} HTTP/1.1\r\n`;
      for (let i = 0; i < req.rawHeaders.length; i += 2) raw += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
      raw += '\r\n';
      upstream.write(raw);
      if (head.length) upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });
  const proxyPort = await listen(proxy);
  t.after(() => { for (const c of blackholedSockets) try { c.close(); } catch {} proxy.close(); });
  const proxyOrigin = 'http://127.0.0.1:' + proxyPort;

  const pairing = await w.home.pair('u1');
  await until(() => w.home.status().relayState === 'ready', 'home registered');
  const pairHash = new URL(pairing.url).hash;

  // Launch Chromium with an isolated user-data-dir.
  const browser = spawn(chromiumBinary(), [
    ...CHROMIUM_TEST_FLAGS,
    '--user-data-dir=' + path.join(w.dir, 'browser'),
    '--remote-debugging-port=0',
    '--disable-features=WebRtcHideLocalIpsWithMdns',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  t.after(() => { try { browser.kill('SIGKILL'); } catch {} });
  const endpoint = await new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(out)), 15000);
    browser.stderr.on('data', b => {
      out += b;
      const m = out.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
  });
  const cdp = new WebSocket(endpoint);
  await new Promise(res => { cdp.onopen = res; });
  t.after(() => cdp.close());
  let seq = 0;
  const pending = new Map();
  const errors = [];
  cdp.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    if (pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  };
  const send = (method, params = {}, sessionId) => new Promise(res => { pending.set(++seq, res); cdp.send(JSON.stringify({ id: seq, method, params, sessionId })); });
  const target = await send('Target.createTarget', { url: 'about:blank' });
  const sid = (await send('Target.attachToTarget', { targetId: target.result.targetId, flatten: true })).result.sessionId;
  await send('Runtime.enable', {}, sid);
  await send('Page.enable', {}, sid);
  const evaluate = async expression => {
    const out = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sid);
    if (out.result?.exceptionDetails) return { error: JSON.stringify(out.result.exceptionDetails).slice(0, 300) };
    return out.result?.result?.value;
  };
  const untilPage = async (expr, label, ms = 20000) => {
    const t0 = Date.now();
    for (;;) {
      const v = await evaluate(`(()=>{try{return !!(${expr})}catch{return false}})()`);
      if (v === true) return;
      if (Date.now() - t0 > ms) {
        const screen = await evaluate(`document.getElementById('stage')?.innerText || ''`);
        assert.fail('Timed out: ' + label + '\nscreen: ' + JSON.stringify(screen) + '\nerrors: ' + errors.join('\n'));
      }
      await sleep(50);
    }
  };

  // Step 1: Pair through the proxy; first GET / returns 503 fallback,
  // second GET / returns >1.2 MiB HTML -> shell must auto-retry and open!
  await send('Page.navigate', { url: proxyOrigin + '/' + pairHash }, sid);
  await untilPage(`document.body.classList.contains('app-open')`, 'paired and auto-recovered from 503 + loaded >1 MiB HTML', 25000);
  assert.ok(rootHits >= 2, 'shell retried after initial 503 fallback doc (rootHits=' + rootHits + ')');
  const viewText = await evaluate(`document.getElementById('app')?.contentDocument?.getElementById('view')?.textContent || ''`);
  assert.match(viewText, /^chattering-ok-/);

  // Step 2: Reload the page with the 1st /signal WebSocket blackholed
  // (simulating a stale connecting attempt from before sleep / Wi-Fi->5G).
  blackholeNextSignal = true;
  await send('Page.navigate', { url: proxyOrigin + '/' }, sid);
  await untilPage(`document.getElementById('stage')?.dataset?.screen === 'connecting' && !document.body.classList.contains('app-open')`, 'stuck on connecting stage');
  await until(() => blackholedSockets.length === 1, 'first /signal WS reached proxy and is blackholed');

  // Now trigger anywhereWake('network') while the 1st WS is still blackholed
  // (30 s timeout has NOT fired!). Shell must abort the stale attempt and
  // open the app within a few seconds.
  const tWake = Date.now();
  const woken = await evaluate(`window.anywhereWake('network')`);
  assert.equal(woken, true);
  await untilPage(`document.body.classList.contains('app-open')`, 'recovered promptly via anywhereWake', 12000);
  const wakeMs = Date.now() - tWake;
  assert.ok(wakeMs < 12000, 'recovered well before the 30 s timeout: ' + wakeMs + 'ms');
  const viewText2 = await evaluate(`document.getElementById('app')?.contentDocument?.getElementById('view')?.textContent || ''`);
  assert.match(viewText2, /^chattering-ok-/);
});
