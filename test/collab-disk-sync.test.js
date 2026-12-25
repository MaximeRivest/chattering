'use strict';
// Regression tests for live disk synchronization of shared (.md) files
// (watchCollabFile, /api/file/read reconciliation, and collabUpgrade join
// reconciliation), run with CHATTERING_NO_WATCH=1 so projectFileWatchers
// cannot mask missing per-file sync (the exact situation for own-account
// files whose directories the hub cannot fs.watch).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { Y, syncProtocol, encoding, decoding } = require('../vendor/yjs-server/13.6.29/yjs-server.cjs');
const { homeEnv } = require('./helpers/home-env.js');
const { stopAndRemove } = require('./helpers/cleanup.js');

const ROOT = path.join(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms = 10000, what = 'condition') => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (await fn()) return;
    await sleep(30);
  }
  assert.fail('timed out waiting for ' + what);
};
const freePort = () => new Promise((res, rej) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
  s.on('error', rej);
});

function connectCollab(url, cookie) {
  const ydoc = new Y.Doc();
  const ws = new WebSocket(url, { headers: { Cookie: cookie } });
  ws.binaryType = 'arraybuffer';
  let synced = false;
  const send = enc => { if (ws.readyState === 1) ws.send(encoding.toUint8Array(enc)); };
  ws.onmessage = ev => {
    const dec = decoding.createDecoder(new Uint8Array(ev.data));
    if (decoding.readVarUint(dec) !== 0) return;
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 0);
    if (syncProtocol.readSyncMessage(dec, enc, ydoc, ws) === syncProtocol.messageYjsSyncStep2) synced = true;
    if (encoding.length(enc) > 1) send(enc);
  };
  ydoc.on('update', (update, origin) => {
    if (origin === ws) return;
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 0);
    syncProtocol.writeUpdate(enc, update);
    send(enc);
  });
  const open = new Promise((resolve, reject) => {
    ws.onopen = () => {
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, 0);
      syncProtocol.writeSyncStep1(enc, ydoc);
      send(enc);
      resolve();
    };
    ws.onerror = () => reject(new Error('collab websocket error'));
  });
  return {
    ydoc, ws, open,
    synced: () => synced,
    text: () => ydoc.getText('content').toString(),
    close: () => { try { ws.close(); } catch {} ydoc.destroy(); },
  };
}

test('open shared .md files sync outside disk edits via poll, /api/file/read, and second join even without projectFileWatchers', { timeout: 30000 }, async t => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-collab-sync-')));
  const proj = path.join(home, 'Projects', 'notes');
  fs.mkdirSync(proj, { recursive: true });
  const agent = path.join(home, '.pi', 'agent');
  const sessDir = path.join(agent, 'sessions', 'fixture');
  fs.mkdirSync(sessDir, { recursive: true });
  fs.writeFileSync(path.join(sessDir, 'notes.jsonl'), [
    { type: 'session', version: 3, id: 'notes-1', cwd: proj },
    { type: 'message', id: 'u1', timestamp: '2026-12-01T12:00:00Z', message: { role: 'user', content: [{ type: 'text', text: 'fixture' }] } },
  ].map(JSON.stringify).join('\n') + '\n');
  const doc = path.join(proj, 'plan.md');
  fs.writeFileSync(doc, '# Plan\n\nVersion 1.\n');

  const port = await freePort();
  const token = 'test-tok-' + process.pid;
  let log = '';
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      ...homeEnv(home),
      PORT: String(port),
      CHATTERING_TLS_PORT: '0',
      CHATTERING_HOST: '127.0.0.1',
      CHATTERING_PUBLIC_URL: '',
      CHATTERING_TOKEN: token,
      CHATTERING_NO_WATCH: '1',
      CHATTERING_NO_LEDGER: '1',
      CHATTERING_NO_SYNC: '1',
      CHATTERING_CACHE_DIR: path.join(home, 'cache'),
      CHATTERING_CHECKPOINT_DIR: path.join(home, 'checkpoints'),
      PI_CODING_AGENT_DIR: agent,
      PI_AGENT_DIR: agent,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', b => { log += b; });
  child.stderr.on('data', b => { log += b; });
  t.after(() => stopAndRemove(child, home));

  const base = 'http://127.0.0.1:' + port;
  const wsBase = 'ws://127.0.0.1:' + port;
  const cookie = 'chattering=' + token;
  await until(async () => {
    try {
      const r = await fetch(base + '/api/sessions', { headers: { Cookie: cookie } });
      if (!r.ok) return false;
      const list = await r.json();
      return Array.isArray(list) && list.some(s => s.cwd === proj);
    } catch { return false; }
  }, 15000, 'server boot and project index\n' + log.slice(-2000));

  const wsUrl = wsBase + '/api/collab/' + encodeURIComponent('file:' + doc);
  const c1 = connectCollab(wsUrl, cookie);
  t.after(() => c1.close());
  await c1.open;
  await until(() => c1.synced() && c1.text() === '# Plan\n\nVersion 1.\n', 5000, 'initial sync');

  // 1. Outside write on disk (e.g. agent edit) while CHATTERING_NO_WATCH=1:
  //    watchCollabFile polls through actor.io and pushes the update live.
  fs.writeFileSync(doc, '# Plan\n\nVersion 2 from agent.\n');
  await until(() => c1.text() === '# Plan\n\nVersion 2 from agent.\n', 6000, 'polled disk update on open collab doc');

  // 2. Another outside write on disk, then /api/file/read (as happens on
  //    resuming a parked editor or opening a new tab): reconciles immediately.
  fs.writeFileSync(doc, '# Plan\n\nVersion 3 via read.\n');
  const readRes = await fetch(base + '/api/file/read?path=' + encodeURIComponent(doc), { headers: { Cookie: cookie } });
  assert.equal(readRes.status, 200);
  const readJson = await readRes.json();
  assert.equal(readJson.text, '# Plan\n\nVersion 3 via read.\n');
  await until(() => c1.text() === '# Plan\n\nVersion 3 via read.\n', 1000, 'immediate reconcile from /api/file/read');

  // 3. Another outside write on disk, then a second collab connection joins
  //    while the first is still open: collabUpgrade reconciles disk on join
  //    instead of handing out the stale in-memory Yjs doc.
  fs.writeFileSync(doc, '# Plan\n\nVersion 4 on second join.\n');
  const c2 = connectCollab(wsUrl, cookie);
  t.after(() => c2.close());
  await c2.open;
  await until(() => c2.synced() && c2.text() === '# Plan\n\nVersion 4 on second join.\n', 2000, 'second join sees latest disk version');
  await until(() => c1.text() === '# Plan\n\nVersion 4 on second join.\n', 2000, 'first client also receives reconciled version');
});
