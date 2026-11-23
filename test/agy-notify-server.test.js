'use strict';
// End-to-end verification of Antigravity live-terminal notifications and
// unread state against the real server (no model call, no Chromium):
//   1. Startup "Signing in..." spinner on an existing conversation -> no push.
//   2. Opening "/" completion menu -> stays compose/menu, no "question" push.
//   3. Background task pause ("1 task(s) · /tasks") with a status update ->
//      stays quiet (no push) and stays busy.
//   4. Background task pause where the new reply asks a question ("...?") ->
//      sends one reply push.
//   5. Final reply once background tasks finish -> sends one reply push.
//   6. SQLite WAL checkpoint/truncation with no new message -> keeps
//      activityAt unchanged so a read conversation stays read.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { terminalDeps } = require('../harness/terminal/deps');
const push = require('../push.js');

const ROOT = path.join(__dirname, '..');
const skip = terminalDeps().error || (process.platform === 'win32' ? 'a Unix pseudoterminal' : false);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const TOKEN = 'agy-notify-test-token';
const AUTH = { Authorization: 'Bearer ' + TOKEN };
const freePort = () => new Promise(r => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });

async function until(fn, what, ms = 20000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('timed out: ' + what);
    await sleep(60);
  }
}

// Protocol-buffer helpers matching harness/agy-transcript.js & fake-terminal-agent.js
function pbVarint(n) { const o = []; let v = n; do { let b = v % 128; v = Math.floor(v / 128); if (v) b |= 0x80; o.push(b); } while (v); return Buffer.from(o); }
function pb(pairs) {
  return Buffer.concat(pairs.map(([no, v]) => {
    if (typeof v === 'number') return Buffer.concat([pbVarint(no * 8), pbVarint(v)]);
    const b = Buffer.isBuffer(v) ? v : Buffer.from(String(v), 'utf8');
    return Buffer.concat([pbVarint(no * 8 + 2), pbVarint(b.length), b]);
  }));
}
const pbTime = () => pb([[1, Math.floor(Date.now() / 1000)]]);

function createAgyDb(dbPath, cwd) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode=WAL');
  db.exec('CREATE TABLE steps (idx integer, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, step_payload blob, PRIMARY KEY (idx)); CREATE TABLE trajectory_metadata_blob (id text, data blob)');
  db.prepare('insert into trajectory_metadata_blob (id, data) values (?, ?)').run('main', pb([[1, pb([[1, 'file://' + cwd]])], [2, pbTime()]]));
  db.prepare('insert into steps (idx, step_type, status, step_payload) values (?, ?, ?, ?)').run(
    0, 14, 3, pb([[1, 14], [4, 3], [5, pb([[1, pbTime()]])], [19, pb([[2, 'Initial question']])]]),
  );
  db.prepare('insert into steps (idx, step_type, status, step_payload) values (?, ?, ?, ?)').run(
    1, 15, 3, pb([[1, 15], [4, 3], [5, pb([[1, pbTime()]])], [20, pb([[1, 'Earlier finished answer.']])]]),
  );
  db.close();
}

// Minimal Antigravity stand-in that reproduces the exact screens seen in agy 1.3.4:
//   - flashes "⣷  Signing in..." on startup before showing its box
//   - typing "/" draws agy's slash completion list with "> " and "tab Complete"
//   - "bg-update": writes a progress reply to SQLite, leaves "1 task(s) · /tasks" in footer
//   - "bg-ask": writes a question reply ("...?") to SQLite, keeps "1 task(s) · /tasks" in footer
//   - "bg-done": clears background tasks, writes final reply to SQLite
const FAKE_AGY_SCRIPT = `'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const argv = process.argv.slice(2);
const ci = argv.indexOf('--conversation');
const sid = ci >= 0 ? argv[ci + 1] : null;
const dbPath = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'conversations', sid + '.db');
const db = new DatabaseSync(dbPath);
db.exec('PRAGMA journal_mode=WAL');
let nextIdx = Number((db.prepare('select coalesce(max(idx), -1) + 1 as n from steps').get() || {}).n) || 0;

function pbVarint(n) { const o = []; let v = n; do { let b = v % 128; v = Math.floor(v / 128); if (v) b |= 0x80; o.push(b); } while (v); return Buffer.from(o); }
function pb(pairs) {
  return Buffer.concat(pairs.map(([no, v]) => {
    if (typeof v === 'number') return Buffer.concat([pbVarint(no * 8), pbVarint(v)]);
    const b = Buffer.isBuffer(v) ? v : Buffer.from(String(v), 'utf8');
    return Buffer.concat([pbVarint(no * 8 + 2), pbVarint(b.length), b]);
  }));
}
const pbTime = () => pb([[1, Math.floor(Date.now() / 1000)]]);
function writeStep(role, text) {
  if (role === 'user') {
    db.prepare('insert into steps (idx, step_type, status, step_payload) values (?, ?, ?, ?)').run(
      nextIdx++, 14, 3, pb([[1, 14], [4, 3], [5, pb([[1, pbTime()]])], [19, pb([[2, text]])]]),
    );
  } else {
    db.prepare('insert into steps (idx, step_type, status, step_payload) values (?, ?, ?, ?)').run(
      nextIdx++, 15, 3, pb([[1, 15], [4, 3], [5, pb([[1, pbTime()]])], [20, pb([[1, text]])]]),
    );
  }
}

const RULE = '─'.repeat(100);
const st = { phase: 'signin', text: '', bg: false };
function draw() {
  const L = [];
  if (st.phase === 'signin') {
    L.push('⣷  Signing in...');
    L.push(RULE);
    L.push('> ');
    L.push(RULE);
    L.push('? for shortcuts                                                                Gemini 4 Neon · xhigh');
  } else if (st.phase === 'working') {
    L.push('⣽  Generating...');
    L.push(RULE);
    L.push('> ');
    L.push(RULE);
    if (st.bg) {
      L.push('  ● [08:31:59] python train.py running');
      L.push(RULE);
      L.push('esc to cancel                                             Gemini 4 Neon · xhigh · 1 task(s) · /tasks');
    } else {
      L.push('esc to cancel                                                                  Gemini 4 Neon · xhigh');
    }
  } else {
    L.push(RULE);
    L.push('> ' + st.text);
    L.push(RULE);
    if (st.text.startsWith('/')) {
      L.push('> /add-dir             Add a directory to the workspace');
      L.push('  /agents              List available custom agents');
      L.push('  /tasks               Show background tasks');
      L.push('   ↓ 43 more');
      L.push('');
      L.push('  ↑/↓ Navigate · enter Select · tab Complete');
      L.push('esc to cancel                                                                  Gemini 4 Neon · xhigh');
    } else if (st.bg) {
      L.push('  ● [08:31:59] python train.py running');
      L.push(RULE);
      L.push('? for shortcuts                                           Gemini 4 Neon · xhigh · 1 task(s) · /tasks');
    } else {
      L.push('? for shortcuts                                                                Gemini 4 Neon · xhigh');
    }
  }
  const caretRow = st.phase === 'compose' ? 2 : 3;
  const caretCol = st.phase === 'compose' ? 3 + st.text.length : 3;
  process.stdout.write('\\x1b[2J\\x1b[H' + L.join('\\r\\n') + '\\x1b[' + caretRow + ';' + caretCol + 'H');
}

if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.resume();
draw();
setTimeout(() => { st.phase = 'compose'; draw(); }, 300);

function handleSubmit(cmd) {
  const text = cmd.trim();
  st.text = '';
  st.phase = 'working';
  draw();
  writeStep('user', text);
  setTimeout(() => {
    if (text === 'bg-update') {
      st.bg = true;
      writeStep('assistant', 'Started GPU job; I will report back once finished.');
    } else if (text === 'bg-ask') {
      st.bg = true;
      writeStep('assistant', 'GPU 0 is running. Should I start GPU 1 too?');
    } else if (text === 'bg-done') {
      st.bg = false;
      writeStep('assistant', 'All runs finished cleanly.');
    } else {
      st.bg = false;
      writeStep('assistant', 'Done: ' + text);
    }
    st.phase = 'compose';
    draw();
  }, 350);
}

process.stdin.on('data', buf => {
  const s = buf.toString('utf8').replace(/\\x1b\\[200~|\\x1b\\[201~/g, '');
  if (s.includes('\\x03')) process.exit(0);
  if (st.phase !== 'compose') return;
  for (const ch of s) {
    if (ch === '\\r' || ch === '\\n') { handleSubmit(st.text); return; }
    if (ch === '\\x7f') st.text = st.text.slice(0, -1);
    else if (ch === '\\x1b') st.text = '';
    else if (ch >= ' ') st.text += ch;
  }
  draw();
});
`;

function fakePushService() {
  const got = [];
  const server = http.createServer((req, res) => {
    const parts = [];
    req.on('data', c => parts.push(c));
    req.on('end', () => { got.push({ path: req.url, headers: req.headers, body: Buffer.concat(parts) }); res.writeHead(201); res.end(); });
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r({ server, got, origin: 'http://127.0.0.1:' + server.address().port })));
}

test('agy notifications: silent on startup, / menu, and background updates; alerts on questions & finish; WAL checkpoint stays read', { skip, timeout: 120000 }, async t => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'agy-notify-')));
  const work = path.join(home, 'Projects', 'zoo');
  fs.mkdirSync(work, { recursive: true });
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  const fakeScript = path.join(bin, 'fake-agy.js');
  fs.writeFileSync(fakeScript, FAKE_AGY_SCRIPT);
  const agyBin = path.join(bin, 'agy');
  fs.writeFileSync(agyBin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakeScript)} "$@"\n`, { mode: 0o755 });

  const sid = '11111111-2222-4333-8444-5555555555aa';
  const dbPath = path.join(home, '.gemini', 'antigravity-cli', 'conversations', sid + '.db');
  createAgyDb(dbPath, work);
  require('./helpers/first-run').answerFirstRun(home);

  const svc = await fakePushService();
  t.after(() => svc.server.close());

  const port = await freePort();
  let log = '';
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      ...require('./helpers/home-env').homeEnv(home),
      PORT: String(port),
      CHATTERING_TLS_PORT: '0',
      CHATTERING_HOST: '127.0.0.1',
      CHATTERING_PUBLIC_URL: '',
      CHATTERING_NO_WATCH: '1',
      CHATTERING_NO_SYNC: '1',
      CHATTERING_NO_LEDGER: '1',
      CHATTERING_NO_CGROUP: '1',
      CHATTERING_CACHE_DIR: path.join(home, 'cache'),
      CHATTERING_CHECKPOINT_DIR: path.join(home, 'checkpoints'),
      CHATTERING_DELEGATION_ROOT: path.join(home, 'delegations'),
      CHATTERING_AGY: agyBin,
      CHATTERING_PUSH_ORIGINS: svc.origin,
      CHATTERING_DISABLE_NETWORK_RECOVERY: '1',
      CHATTERING_TOKEN: TOKEN,
      CHATTERING_PREVIEW_PORT: '0',
      CHATTERING_PREVIEW_TLS_PORT: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', b => log += b);
  child.stderr.on('data', b => log += b);
  t.after(() => require('./helpers/cleanup').stopAndRemove(child, home));

  const base = 'http://127.0.0.1:' + port;
  const api = (p, body) => fetch(base + p, body === undefined
    ? { headers: AUTH }
    : { method: 'POST', headers: { 'Content-Type': 'application/json', ...AUTH }, body: JSON.stringify(body) },
  ).then(async r => ({ status: r.status, body: await r.json() }));

  const key = 'agy:' + sid + '.db';
  await until(async () => {
    try { const r = await api('/api/sessions'); return Array.isArray(r.body) && r.body.some(s => s.key === key); }
    catch { return false; }
  }, 'server indexed agy conversation', 30000).catch(e => { throw new Error(e.message + '\n' + log.slice(-2000)); });

  // Open conversation in side list and subscribe a push device with whileActive: true (like a phone).
  await api('/api/agent-read', { open: [key] });
  const ecdh = crypto.createECDH('prime256v1'); ecdh.generateKeys();
  const dev = { priv: push.b64u(ecdh.getPrivateKey()), p256dh: push.b64u(ecdh.getPublicKey()), auth: push.b64u(crypto.randomBytes(16)) };
  const sub = await api('/api/push/subscribe', {
    subscription: { endpoint: svc.origin + '/_push/phone', keys: { p256dh: dev.p256dh, auth: dev.auth } },
    label: 'phone',
    kind: 'app',
    prefs: { whileActive: true },
  });
  assert.equal(sub.status, 200, JSON.stringify(sub.body));

  const decrypt = raw => JSON.parse(push.decryptPayload(raw.body, dev.priv, dev.p256dh, dev.auth));

  // Connect a WebSocket viewer to inspect live state and drive input.
  async function connect() {
    const ws = new WebSocket(base.replace('http', 'ws') + '/api/live-terminal/ws?id=' + encodeURIComponent(key), { headers: AUTH });
    const state = {}, answers = new Map(); let seq = 0;
    ws.onmessage = ev => {
      const m = JSON.parse(ev.data);
      if (m.t === 'patch') Object.assign(state, m.set);
      else if (answers.has(m.seq)) { answers.get(m.seq)(m); answers.delete(m.seq); }
    };
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    ws.send(JSON.stringify({ t: 'hello', clientId: 'test-client-1', name: 'test' }));
    return {
      state,
      send: m => ws.send(JSON.stringify({ ...m, seq: ++seq })),
      ask: m => new Promise(r => { const n = ++seq; answers.set(n, r); ws.send(JSON.stringify({ ...m, seq: n })); }),
      until: (fn, what, ms = 15000) => until(() => fn(state), what, ms),
      close: () => ws.close(),
    };
  }

  // 1. Start agy -> flashes "Signing in..." then settles to compose. Must NOT send a push.
  const started = await api('/api/live-terminal/start', { id: key });
  assert.equal(started.status, 200, JSON.stringify(started.body) + log.slice(-1500));
  const d = await connect();
  t.after(() => d.close());
  await d.until(st => st.mode === 'compose' && st.composer, 'settled after Signing in...');
  await sleep(4600);
  assert.equal(svc.got.length, 0, 'startup Signing in... must not notify: ' + JSON.stringify(svc.got.map(decrypt)));

  // 2. Open "/" menu -> must be menu (not choice/waiting) and must NOT send a "question" push.
  d.send({ t: 'text', text: '/' });
  await d.until(st => st.menu && st.menu.items.some(i => i.label === '/add-dir'), '/ menu visible');
  assert.equal(d.state.mode, 'compose');
  assert.equal(d.state.choice, null);
  await sleep(3000);
  assert.equal(svc.got.length, 0, 'opening / menu must not fire question push: ' + JSON.stringify(svc.got.map(decrypt)));
  d.send({ t: 'key', key: 'Escape' });
  await d.until(st => !st.menu && st.composer && st.composer.text === '', '/ menu closed');

  // 3. Background tasks pause with progress update -> stays busy and sends NO push.
  let ans = await d.ask({ t: 'submit', text: 'bg-update' });
  assert.equal(ans.t, 'done', JSON.stringify(ans));
  await d.until(st => st.mode === 'compose' && st.background === true, 'paused with background tasks');
  await sleep(4600);
  assert.equal(svc.got.length, 0, 'background task status update must stay quiet: ' + JSON.stringify(svc.got.map(decrypt)));

  // 4. Background tasks pause with a question ("...?") -> DOES send 1 push!
  ans = await d.ask({ t: 'submit', text: 'bg-ask' });
  assert.equal(ans.t, 'done', JSON.stringify(ans));
  await until(() => svc.got.length >= 1, 'question during background tasks notifies', 12000);
  assert.equal(svc.got.length, 1);
  const askMsg = decrypt(svc.got[0]);
  assert.equal(askMsg.kind, 'reply');
  assert.match(askMsg.body, /Should I start GPU 1 too\?/);

  // 5. Final reply once background tasks finish -> DOES send 1 push!
  ans = await d.ask({ t: 'submit', text: 'bg-done' });
  assert.equal(ans.t, 'done', JSON.stringify(ans));
  await until(() => svc.got.length >= 2, 'final reply notifies', 12000);
  assert.equal(svc.got.length, 2);
  const doneMsg = decrypt(svc.got[1]);
  assert.equal(doneMsg.kind, 'reply');
  assert.match(doneMsg.body, /All runs finished cleanly\./);

  // 6. Mark read, stop agy, truncate/touch WAL with no new message -> stays read!
  await api('/api/agent-read', { read: { [key]: Date.now() } });
  await api('/api/live-terminal/stop', { id: key });
  const before = (await api('/api/sessions')).body.find(s => s.key === key);
  const readAt = (await api('/api/agent-read')).body.read[key];
  assert.ok(readAt >= (before.activityAt || before.mtimeMs), 'marked read');

  await sleep(100);
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  db.close();
  // Bump file mtime explicitly into the future (simulating WAL flush / cleanup on exit).
  const future = new Date(Date.now() + 5000);
  fs.utimesSync(dbPath, future, future);
  await api('/api/rescan', {});
  const after = (await api('/api/sessions')).body.find(s => s.key === key);
  assert.ok(after.mtimeMs > before.mtimeMs, 'file mtime moved forward');
  assert.equal(after.activityAt, before.activityAt || before.mtimeMs, 'activityAt preserved across non-message WAL/mtime bump');
  assert.ok(after.activityAt <= readAt, 'conversation stays read after WAL checkpoint');
});
