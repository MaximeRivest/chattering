'use strict';
// Headless Android Anywhere meeting uploader E2E (design/117):
// Pairs a phone through the real Anywhere relay + server, closes the shell tab
// completely (as when MainActivity is closed/swiped away), then loads the APK's
// /_anywhere/uploader.html with AnywhereShell.kt's exact CSP and a native
// ChatteringMeetingsBg bridge stub. Verifies:
//  1. Reuses the non-extractable ECDSA pairing key from IndexedDB without MainActivity.
//  2. Connects end-to-end encrypted WebRTC tunnel & decompresses gzipped JSON answers.
//  3. Preserves offline call startedAt/endedAt timestamps and uploads dual-track PCM.
//  4. Streams active call chunks without prematurely finishing until active=false, finished=true.
//  5. sw.js pickShell() never routes shell fetches to uploader.html when both are open.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { registerConsole, consoleFetch: fetch } = require('./helpers/console-fetch.js');
const { chromiumBinary, chromiumAvailable, CHROMIUM_TEST_FLAGS } = require('./helpers/chromium.js');
const { createRelay } = require('../anywhere/relay.js');
const { loadRtc } = require('../anywhere-home.js');

const root = path.join(__dirname, '..');
const rtc = loadRtc(root);
after(async () => { await new Promise(r => setTimeout(r, 300)); if (rtc.cleanup) rtc.cleanup(); setTimeout(() => process.exit(), 1000); });
async function freePort() { const s = net.createServer(); await new Promise(r => s.listen(0, '127.0.0.1', r)); const port = s.address().port; await new Promise(r => s.close(r)); return port; }
const sleep = ms => new Promise(r => setTimeout(r, ms));

const UPLOADER_HTML = fs.readFileSync(path.join(root, 'android/app/src/main/assets/anywhere/uploader.html'));
const UPLOADER_JS = fs.readFileSync(path.join(root, 'android/app/src/main/assets/anywhere/uploader.js'));
// Must match AnywhereShell.kt uploaderCsp() verbatim.
const UPLOADER_CSP = "default-src 'none'; script-src 'self'; connect-src 'self' wss: ws:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

function tonePcmBase64(sec = 0.5, freq = 440) {
  const samples = Math.floor(16000 * sec);
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const v = Math.round(Math.sin(2 * Math.PI * freq * i / 16000) * 6000);
    buf.writeInt16LE(v, i * 2);
  }
  return buf.toString('base64');
}

test('headless Anywhere uploader drains spooled calls with MainActivity closed', { skip: rtc.error || (!chromiumAvailable() && 'chromium is not installed'), timeout: 120000 }, async t => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'meetings-bg-')));
  const agent = path.join(home, '.pi', 'agent');
  fs.mkdirSync(path.join(agent, 'sessions'), { recursive: true });

  const relay = createRelay({ env: {}, noCache: true });
  // Mirror AnywhereShell.kt: serve APK-only uploader assets directly on the relay origin.
  const origListeners = relay.server.listeners('request').slice();
  relay.server.removeAllListeners('request');
  relay.server.on('request', (req, res) => {
    const p = (req.url || '/').split('?')[0];
    if (p === '/_anywhere/uploader.html') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': UPLOADER_CSP,
      });
      return res.end(UPLOADER_HTML);
    }
    if (p === '/_anywhere/uploader.js') {
      res.writeHead(200, {
        'Content-Type': 'application/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      return res.end(UPLOADER_JS);
    }
    for (const fn of origListeners) fn.call(relay.server, req, res);
  });

  await new Promise(r => relay.server.listen(0, '127.0.0.1', r));
  t.after(() => relay.close());
  const relayUrl = 'http://127.0.0.1:' + relay.server.address().port;

  const port = await freePort(), tlsPort = await freePort(), previewPort = await freePort();
  registerConsole(port, 'install-tok');
  let log = '';
  const child = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: {
      ...process.env,
      ...require('./helpers/home-env.js').homeEnv(home),
      PORT: String(port),
      CHATTERING_TLS_PORT: String(tlsPort),
      CHATTERING_PREVIEW_PORT: String(previewPort),
      CHATTERING_NO_WATCH: '1',
      CHATTERING_NO_LEDGER: '1',
      CHATTERING_NO_SYNC: '1',
      CHATTERING_CACHE_DIR: path.join(home, 'cache'),
      CHATTERING_CHECKPOINT_DIR: path.join(home, 'checkpoints'),
      CHATTERING_DELEGATION_ROOT: path.join(home, 'delegations'),
      PI_CODING_AGENT_DIR: agent,
      PI_AGENT_DIR: agent,
      CHATTERING_HOST: '',
      CHATTERING_LAN: '',
      CHATTERING_PUBLIC_URL: '',
      CHATTERING_TOKEN: 'install-tok',
      CHATTERING_HOSTNAME: 'lambda',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', b => log += b);
  child.stderr.on('data', b => log += b);
  t.after(() => require('./helpers/cleanup.js').stopAndRemove(child, home));

  const base = 'http://127.0.0.1:' + port;
  for (let i = 0; ; i++) {
    try { if ((await fetch(base + '/health')).ok) break; } catch {}
    if (i > 200) assert.fail('server did not start\n' + log);
    await sleep(100);
  }
  const post = async (p, body) => (await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) })).json();
  await post('/api/anywhere/settings', { relay: relayUrl });
  const code = await post('/api/anywhere/pair');
  assert.ok(code.url, JSON.stringify(code));

  const browser = spawn(chromiumBinary(), [
    ...CHROMIUM_TEST_FLAGS,
    '--user-data-dir=' + path.join(home, 'browser'),
    '--remote-debugging-port=0',
    '--disable-features=WebRtcHideLocalIpsWithMdns',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  t.after(() => { try { browser.kill('SIGKILL'); } catch {} });
  const endpoint = await new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(Error(out)), 15000);
    browser.stderr.on('data', b => {
      out += b;
      const m = out.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
  });

  const ws = new WebSocket(endpoint);
  await new Promise(res => ws.onopen = res);
  t.after(() => ws.close());
  let reqId = 0;
  const pending = new Map();
  const problems = [];
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.method === 'Runtime.exceptionThrown') problems.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') problems.push(m.params.args.map(a => a.value || a.description).join(' '));
    if (pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  };
  const send = (method, params = {}, sessionId) => new Promise(res => {
    pending.set(++reqId, res);
    ws.send(JSON.stringify({ id: reqId, method, params, sessionId }));
  });
  const evalIn = async (sid, expression) => {
    const out = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sid);
    if (out.result?.exceptionDetails) return { error: JSON.stringify(out.result.exceptionDetails).slice(0, 400) };
    return out.result?.result?.value;
  };
  const waitUntil = async (sid, expression, label, ms = 30000) => {
    const t0 = Date.now();
    for (;;) {
      const v = await evalIn(sid, `(()=>{try{return !!(${expression})}catch{return false}})()`);
      if (v === true) return;
      if (Date.now() - t0 > ms) {
        assert.fail('Timed out: ' + label + '\nproblems: ' + problems.join('\n') + '\nserver:\n' + log.slice(-2500));
      }
      await sleep(80);
    }
  };

  // Step 1: Pair through shell.html (just like opening the Android app once to pair).
  const shellTarget = await send('Target.createTarget', { url: 'about:blank' });
  const shellSid = (await send('Target.attachToTarget', { targetId: shellTarget.result.targetId, flatten: true })).result.sessionId;
  await send('Runtime.enable', {}, shellSid);
  await send('Page.enable', {}, shellSid);
  await send('Page.navigate', { url: code.url }, shellSid);
  await waitUntil(shellSid, `document.body.classList.contains('app-open')`, 'shell paired and app open');
  await waitUntil(shellSid, `navigator.serviceWorker && navigator.serviceWorker.controller && navigator.serviceWorker.controller.scriptURL.endsWith('/sw.js')`, 'sw.js controlling origin');

  // Step 2: Close MainActivity/shell completely!
  await send('Target.closeTarget', { targetId: shellTarget.result.targetId });
  await sleep(300);

  // Step 3: Spawn the headless uploader WebView with a mocked native bridge containing
  // one finished offline call (past startedAt) and one active live call.
  const micB64 = tonePcmBase64(0.6, 440);
  const sysB64 = tonePcmBase64(0.6, 660);
  const bgTarget = await send('Target.createTarget', { url: 'about:blank' });
  const bgSid = (await send('Target.attachToTarget', { targetId: bgTarget.result.targetId, flatten: true })).result.sessionId;
  await send('Runtime.enable', {}, bgSid);
  await send('Page.enable', {}, bgSid);

  const bridgeInit = `
    window.__pcm = ${JSON.stringify({ '000001_mic.pcm': micB64, '000002_system.pcm': sysB64, '000001_live.pcm': micB64 })};
    window.__spool = [
      {
        localId: 'and_offline_1',
        remoteId: null,
        title: 'Phone call',
        sourceApp: 'Phone call',
        machine: 'SM-F971W',
        captureMode: 'auto',
        startedAt: '2026-12-28T15:06:00.000Z',
        endedAt: '2026-12-28T15:07:05.000Z',
        finished: true,
        discarded: false,
        active: false,
        chunks: [
          { track: 'mic', startSec: 0, endSec: 0.6, isSpeech: true, pcmName: '000001_mic.pcm', metaName: '000001_mic.chunk.json' },
          { track: 'system', startSec: 0, endSec: 0.6, isSpeech: true, pcmName: '000002_system.pcm', metaName: '000002_system.chunk.json' }
        ]
      },
      {
        localId: 'and_live_2',
        remoteId: null,
        title: 'Messenger call',
        sourceApp: 'Messenger',
        machine: 'SM-F971W',
        captureMode: 'auto',
        startedAt: '2026-12-28T19:10:00.000Z',
        endedAt: null,
        finished: false,
        discarded: false,
        active: true,
        chunks: [
          { track: 'mic', startSec: 0, endSec: 0.6, isSpeech: true, pcmName: '000001_live.pcm', metaName: '000001_live.chunk.json' }
        ]
      }
    ];
    window.__bgEvents = { states: [], ackedChunks: [], ackedDone: [], shutdowns: [], remoteIds: {} };
    window.ChatteringMeetingsBg = {
      pendingSpool() { return JSON.stringify(window.__spool); },
      readSpoolPcm(localId, pcmName) { return window.__pcm[pcmName] || ''; },
      setSpoolRemoteId(localId, remoteId) {
        const s = window.__spool.find(x => x.localId === localId);
        if (s) s.remoteId = remoteId;
        window.__bgEvents.remoteIds[localId] = remoteId;
      },
      ackSpoolChunk(localId, metaName, pcmName) {
        const s = window.__spool.find(x => x.localId === localId);
        if (s) s.chunks = s.chunks.filter(c => c.metaName !== metaName);
        window.__bgEvents.ackedChunks.push(localId + ':' + pcmName);
      },
      ackSpoolDone(localId) {
        window.__spool = window.__spool.filter(x => x.localId !== localId);
        window.__bgEvents.ackedDone.push(localId);
      },
      isRecording() { return window.__spool.some(x => x.active); },
      onProgress() {},
      onState(st, dt) { window.__bgEvents.states.push({ st, dt }); },
      requestShutdown(reason, restartIfPending) {
        window.__bgEvents.shutdowns.push({ reason: String(reason || ''), restartIfPending: !!restartIfPending });
      },
    };
  `;
  await send('Page.addScriptToEvaluateOnNewDocument', { source: bridgeInit }, bgSid);
  await send('Page.navigate', { url: relayUrl + '/_anywhere/uploader.html' }, bgSid);

  // Wait for offline call to finish completely and live call to upload its chunk & wait in streaming state.
  await waitUntil(bgSid, `window.__bgEvents.ackedDone.includes('and_offline_1') && window.__bgEvents.ackedChunks.includes('and_live_2:000001_live.pcm')`, 'offline call finished and live call chunk uploaded');
  await waitUntil(bgSid, `window.__bgEvents.states.some(x => x.st === 'streaming')`, 'uploader stays streaming during active call');

  // Verify live call was NOT finished prematurely while active=true!
  const midEv = await evalIn(bgSid, 'window.__bgEvents');
  assert.deepEqual(midEv.ackedDone, ['and_offline_1']);
  assert.equal(midEv.shutdowns.length, 0, 'must not shut down while recording is active');

  // Step 4: While uploader.html is STILL open, open shell.html again and verify sw.js
  // pickShell() routes requests to shell.html (never uploader.html).
  const shell2Target = await send('Target.createTarget', { url: 'about:blank' });
  const shell2Sid = (await send('Target.attachToTarget', { targetId: shell2Target.result.targetId, flatten: true })).result.sessionId;
  await send('Runtime.enable', {}, shell2Sid);
  await send('Page.enable', {}, shell2Sid);
  await send('Page.navigate', { url: relayUrl + '/' }, shell2Sid);
  await waitUntil(shell2Sid, `document.body.classList.contains('app-open')`, 'shell2 connects cleanly alongside open uploader.html');
  await send('Target.closeTarget', { targetId: shell2Target.result.targetId });

  // Step 5: End the active call and kick the uploader -> should finish session 2 and drain spool!
  await evalIn(bgSid, `
    const s = window.__spool.find(x => x.localId === 'and_live_2');
    s.active = false;
    s.finished = true;
    s.endedAt = '2026-12-28T19:11:30.000Z';
    window.anywhereBgKick();
  `);
  await waitUntil(bgSid, `window.__bgEvents.ackedDone.includes('and_live_2') && window.__bgEvents.states.some(x => x.st === 'ready')`, 'live call finished after hangup');

  // Verify idle shutdown fires cleanly (~20s timer).
  await waitUntil(bgSid, `window.__bgEvents.shutdowns.length > 0`, 'idle shutdown triggered', 26000);
  const finalEv = await evalIn(bgSid, 'window.__bgEvents');
  assert.equal(finalEv.shutdowns[0].reason, 'idle');
  assert.equal(finalEv.shutdowns[0].restartIfPending, true);

  // Step 6: Verify both meetings arrived on the server with exact startedAt timestamps preserved!
  const listRes = await (await fetch(base + '/api/meetings')).json();
  const list = listRes.items || listRes.meetings || [];
  assert.equal(list.length, 2, JSON.stringify(listRes));
  const offlineM = list.find(m => m.id === finalEv.remoteIds.and_offline_1);
  const liveM = list.find(m => m.id === finalEv.remoteIds.and_live_2);
  assert.ok(offlineM, 'offline meeting present on server');
  assert.ok(liveM, 'live meeting present on server');
  assert.equal(offlineM.startedAt, '2026-12-28T15:06:00.000Z', 'offline startedAt preserved verbatim');
  assert.equal(liveM.startedAt, '2026-12-28T19:10:00.000Z', 'live startedAt preserved verbatim');
  assert.equal(offlineM.sourceApp, 'Phone call');
  assert.equal(liveM.sourceApp, 'Messenger');
  assert.notEqual(offlineM.status, 'recording', 'offline meeting finalized');
  assert.notEqual(liveM.status, 'recording', 'live meeting finalized');

  assert.deepEqual(problems, [], 'zero console/CSP errors in uploader or shell');
});
