'use strict';
// Wave 1 · R2 verification (design/132):
//   1. Unit tests for conversation-watch.js (0600 hub-own store, CRUD, unread, lifecycle)
//   2. Policy & push-notify tests (watch-activity SSE gating, non-colliding watch push slot)
//   3. Real server.js E2E tests:
//      - Watch/unwatch API & strict permission enforcement (403 for out-of-scope guests & excluded members)
//      - Silent watchers receive watch-activity SSE on AI reply completion & new artifacts without ever speaking
//      - Revoked-access watchers receive ZERO watch-activity SSE events and drop from GET /api/watches
//      - Multi-author message attribution persisted & returned cleanly across turns
//      - Customer / Guest Project Portal invite redirect, access & isolation (open vs secret, act vs see)

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { createWatchStore } = require('../conversation-watch.js');
const policy = require('../policy.js');
const pushPolicy = require('../push-policy.js');
const { createPushNotifier } = require('../push-notify.js');
const { homeEnv } = require('./helpers/home-env.js');
const { chromiumBinary, chromiumAvailable, CHROMIUM_TEST_FLAGS } = require('./helpers/chromium.js');

const ROOT = path.join(__dirname, '..');

async function freePort() {
  const s = net.createServer();
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  const port = s.address().port;
  await new Promise(r => s.close(r));
  return port;
}

const until = async (fn, ms = 20000, what = 'condition') => {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('Timed out waiting for ' + what);
    await new Promise(r => setTimeout(r, 100));
  }
};

const cookieOf = r => (r.headers.get('set-cookie') || '').split(';')[0];

function listenSse(baseUrl, authHeaders) {
  const ctrl = new AbortController();
  const events = [];
  let raw = '';
  let buf = '';
  const done = (async () => {
    try {
      const r = await fetch(baseUrl + '/api/events', { headers: authHeaders, signal: ctrl.signal });
      const reader = r.body.getReader();
      for (;;) {
        const { value, done: end } = await reader.read();
        if (end) break;
        const chunk = Buffer.from(value).toString('utf8');
        raw += chunk;
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of frame.split('\n')) {
            if (line.startsWith('data: ')) {
              try { events.push(JSON.parse(line.slice(6))); } catch {}
            }
          }
        }
      }
    } catch {}
  })();
  return {
    events: () => events,
    raw: () => raw,
    stop: async () => { ctrl.abort(); await done; return events; },
  };
}

// ---- 1. Unit tests: conversation-watch.js -----------------------------------

test('conversation-watch store persists with mode 0600, tracks preferences, unread, and lifecycle', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-watch-unit-'));
  try {
    let clock = 1700000000000;
    const filePath = path.join(tmp, 'conversation-watches.json');
    const store = createWatchStore({ filePath, now: () => clock });

    assert.equal(store.isWatching('u_alice', 'v2:conv_1'), false);
    assert.equal(store.watcherCount('v2:conv_1'), 0);

    const w1 = store.watch('u_alice', 'v2:conv_1', { notifyOnReply: true, notifyOnArtifact: true });
    assert.equal(w1.watching, true);
    assert.equal(w1.notifyOnReply, true);
    assert.equal(w1.notifyOnArtifact, true);
    assert.equal(store.isWatching('u_alice', 'v2:conv_1'), true);

    const st = fs.statSync(filePath);
    assert.equal(st.mode & 0o777, 0o600, 'watch store file must be mode 0600');

    // Second watcher only wants artifact alerts, not replies.
    store.watch('u_bob', 'v2:conv_1', { notifyOnReply: false, notifyOnArtifact: true });
    assert.equal(store.watcherCount('v2:conv_1'), 2);
    assert.deepEqual(store.watchersOf('v2:conv_1', { kind: 'reply' }).map(w => w.userId), ['u_alice']);
    assert.deepEqual(store.watchersOf('v2:conv_1', { kind: 'artifact' }).map(w => w.userId).sort(), ['u_alice', 'u_bob']);

    // Activity authored by Charlie marks Alice unread on reply, not Bob (notifyOnReply=false).
    clock += 5000;
    store.recordActivity('v2:conv_1', { kind: 'reply', at: clock, authorId: 'u_charlie', summary: 'Done' });
    const aliceList = store.listWatched('u_alice');
    assert.equal(aliceList.length, 1);
    assert.equal(aliceList[0].unread, true);
    assert.equal(aliceList[0].lastActivityKind, 'reply');
    assert.equal(store.listWatched('u_bob')[0].unread, false);

    // Marking seen clears unread.
    clock += 1000;
    store.markSeen('u_alice', 'v2:conv_1', clock);
    assert.equal(store.listWatched('u_alice')[0].unread, false);

    // Reload from disk preserves watches & activity cleanly.
    const reloaded = createWatchStore({ filePath, now: () => clock });
    assert.equal(reloaded.isWatching('u_alice', 'v2:conv_1'), true);
    assert.equal(reloaded.isWatching('u_bob', 'v2:conv_1'), true);

    // Merge user & remove conversation.
    reloaded.rewriteUser('u_bob', 'u_alice');
    assert.equal(reloaded.isWatching('u_bob', 'v2:conv_1'), false);
    assert.equal(reloaded.watcherCount('v2:conv_1'), 1);

    assert.equal(reloaded.unwatch('u_alice', 'v2:conv_1'), true);
    assert.equal(reloaded.isWatching('u_alice', 'v2:conv_1'), false);
    assert.equal(reloaded.watcherCount('v2:conv_1'), 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---- 2. Policy & push-notify unit tests -------------------------------------

test('policy classifies GET /api/watches and gates watch-activity SSE strictly by conversation & project', () => {
  const guest = { tier: 'member', user: { id: 'u_g', role: 'member', scope: 'guest' } };
  const ownAcct = { tier: 'member', user: { id: 'u_a', role: 'member', scope: 'household', ownAccount: true } };

  assert.equal(policy.checkRoute(guest, 'GET', '/api/watches', new URLSearchParams(), () => true).ok, true);
  assert.equal(policy.checkRoute(ownAcct, 'GET', '/api/watches', new URLSearchParams(), () => true).ok, true);
  assert.equal(policy.accountRouteEntry('GET', '/api/watches'), 'index');
  assert.equal(policy.checkRoute(guest, 'GET', '/api/v2/conversations/c1/watch', new URLSearchParams(), () => true).ok, true);
  assert.equal(policy.checkRoute(guest, 'PUT', '/api/v2/conversations/c1/watch', new URLSearchParams(), () => true).ok, true);

  const can = { all: false, member: false, key: k => k === 'v2:open1', project: p => p === 'open', path: () => false };
  assert.ok(policy.eventView({ type: 'watch-activity', key: 'v2:open1', project: 'open', kind: 'reply' }, can));
  assert.equal(policy.eventView({ type: 'watch-activity', key: 'v2:secret1', project: 'secret', kind: 'reply' }, can), null);
  assert.equal(policy.eventView({ type: 'watch-activity', key: 'v2:open1', project: 'secret', kind: 'reply' }, can), null);
  assert.equal(policy.eventView({ type: 'watch-activity', kind: 'reply' }, can), null, 'missing key must be dropped');
});

test('push-notify delivers watch pings to silent watchers without colliding with author reply slot and enforces canSee', async () => {
  const delivered = [];
  const desktop = [];
  const fakeService = {
    forUser: uid => [{ id: 'sub_' + uid, label: 'Phone ' + uid, prefs: { replies: true, preview: true } }],
    send: async (sub, msg) => { delivered.push({ sub: sub.id, msg }); return { ok: true }; },
  };
  const here = new pushPolicy.HereBook();
  const notifier = createPushNotifier({
    service: fakeService,
    here,
    recipients: () => ['u_author'],
    listed: (key, uid) => uid === 'u_author', // silent watcher u_silent is NOT in agent-read list
    canSee: (uid, key) => uid !== 'u_revoked',
    onDesktop: (uid, msg) => desktop.push({ uid, msg }),
    waitMs: 25,
  });

  notifier.notify('reply', { key: 'v2:c1', title: 'Roadmap', excerpt: 'All done', askedBy: 'u_author' });
  notifier.notify('watch', { key: 'v2:c1', title: 'Roadmap', excerpt: 'All done', to: ['u_silent', 'u_revoked'] });

  await new Promise(r => setTimeout(r, 90));
  assert.deepEqual(delivered.map(d => d.sub).sort(), ['sub_u_author', 'sub_u_silent']);
  assert.equal(delivered.some(d => d.sub === 'sub_u_revoked'), false, 'canSee blocks revoked watcher');
  assert.deepEqual(desktop.map(d => d.uid).sort(), ['u_author', 'u_silent']);
});

// ---- 3. Full server.js E2E tests --------------------------------------------

test('Multiplayer Watch/Subscribe, multi-author attribution, and Customer Project Portal E2E', async t => {
  // Keep test home outside /tmp so project folders are real projects (not Loose conversations).
  const testHomes = path.join(os.homedir(), '.cache', 'chattering-test-homes');
  fs.mkdirSync(testHomes, { recursive: true });
  const home = fs.mkdtempSync(path.join(testHomes, 'r2-watch-portal-'));
  const agentDir = path.join(home, '.pi', 'agent');
  fs.mkdirSync(agentDir, { recursive: true });

  const openDir = path.join(home, 'Projects', 'open');
  const secretDir = path.join(home, 'Projects', 'secret');
  fs.mkdirSync(openDir, { recursive: true });
  fs.mkdirSync(secretDir, { recursive: true });
  const openArtPath = path.join(openDir, 'demo.html');
  const secretArtPath = path.join(secretDir, 'secret-plan.html');
  fs.writeFileSync(openArtPath, '<!doctype html><html><body><h1>Q4 Launch Deck</h1></body></html>\n');
  fs.writeFileSync(secretArtPath, '<!doctype html><html><body><h1>Top Secret Roadmap</h1></body></html>\n');

  // Seed one small Pi session in each project so both `open` and `secret` exist as real projects at boot.
  const dirName = cwd => '--' + cwd.replace(/^\//, '').replace(/[/\\:]/g, '-') + '--';
  const seedPi = (cwd, id, text) => {
    const dir = path.join(agentDir, 'sessions', dirName(cwd));
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, `2026-12-29T10-00-00-000Z_${id}.jsonl`);
    const ln = o => JSON.stringify(o) + '\n';
    fs.writeFileSync(f,
      ln({ type: 'session', version: 3, id, timestamp: '2026-12-29T10:00:00.000Z', cwd })
      + ln({ type: 'message', id: 'm1', parentId: null, timestamp: '2026-12-29T10:00:01.000Z', message: { role: 'user', content: text } })
      + ln({ type: 'message', id: 'm2', parentId: 'm1', timestamp: '2026-12-29T10:00:02.000Z', message: { role: 'assistant', content: 'Ready.', model: 'test' } })
    );
  };
  seedPi(openDir, '01a0open00000000000000000000000001', 'Open portal seed');
  seedPi(secretDir, '01a0secr00000000000000000000000002', 'Secret seed zebra');

  // Fast deterministic Antigravity fixture CLI (completes v2 turns in ~100ms, zero network).
  const fakeAgy = path.join(home, 'fake-agy');
  fs.writeFileSync(fakeAgy, `#!${process.execPath}
if (process.argv.includes('--version')) { console.log('fixture-agy'); process.exit(0); }
if (process.argv.includes('models')) {
  console.log(JSON.stringify({ command: { data: { models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon' }] } } }));
  process.exit(0);
}
if (process.argv.includes('/usage')) { console.log('{}'); process.exit(0); }
let turn = 0;
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  let msg = {};
  try { msg = JSON.parse(line); } catch {}
  turn++;
  const cid = 'fixture-agy-' + process.pid + '-' + turn;
  const text = String((msg && (msg.text || msg.content)) || 'ping').slice(0, 60);
  console.log(JSON.stringify({ event: 'init', conversation_id: cid }));
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, text_delta: 'Reply #' + turn + ' for: ' + text, state: 'DONE' } }));
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: cid, status: 'SUCCESS' } }));
});
`, { mode: 0o755 });

  const unusedCli = path.join(home, 'unused-cli');
  fs.writeFileSync(unusedCli, `#!${process.execPath}\nprocess.exit(1);\n`, { mode: 0o755 });

  const port = await freePort();
  const previewPort = await freePort();
  let log = '';
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      ...homeEnv(home),
      PORT: String(port),
      CHATTERING_PREVIEW_PORT: String(previewPort),
      CHATTERING_TLS_PORT: '0',
      CHATTERING_PREVIEW_TLS_PORT: '0',
      CHATTERING_NO_WATCH: '1',
      CHATTERING_NO_LEDGER: '1',
      CHATTERING_NO_SYNC: '1',
      CHATTERING_DISABLE_DELEGATION_CALLBACKS: '1',
      CHATTERING_CACHE_DIR: path.join(home, 'cache'),
      CHATTERING_CHECKPOINT_DIR: path.join(home, 'checkpoints'),
      CHATTERING_DELEGATION_ROOT: path.join(home, 'delegations'),
      PI_CODING_AGENT_DIR: agentDir,
      PI_AGENT_DIR: agentDir,
      CHATTERING_HOST: '127.0.0.1',
      CHATTERING_LAN: '0',
      CHATTERING_PUBLIC_URL: '',
      CHATTERING_TOKEN: 'r2-install-tok',
      CHATTERING_AGY: fakeAgy,
      CHATTERING_CLAUDE: unusedCli,
      CHATTERING_CODEX: unusedCli,
      CHATTERING_PI: unusedCli,
      CHATTERING_MUSE: unusedCli,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', d => { log += d; });
  child.stderr.on('data', d => { log += d; });

  t.after(async () => {
    await require('./helpers/cleanup.js').stopAndRemove(child, home);
  });

  const base = `http://127.0.0.1:${port}`;
  const ownerAuth = { Authorization: 'Bearer r2-install-tok' };
  const reqJson = (method, p, body, auth = ownerAuth) => fetch(base + p, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      Origin: base,
      ...auth,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const get = (p, auth = ownerAuth) => reqJson('GET', p, undefined, auth);
  const post = (p, body, auth = ownerAuth) => reqJson('POST', p, body, auth);
  const put = (p, body, auth = ownerAuth) => reqJson('PUT', p, body, auth);

  try {
    // Wait for server readiness & initial projects indexed.
    await until(async () => {
      try {
        const r = await get('/api/sessions');
        if (!r.ok) return false;
        const list = await r.json();
        return Array.isArray(list) && list.length >= 2;
      } catch { return false; }
    }, 20000, 'server ready with seeded projects');

    // Create household members Alice & Bob.
    const addAlice = await (await post('/api/users/add', { name: 'Alice' })).json();
    const addBob = await (await post('/api/users/add', { name: 'Bob' })).json();
    const signInToken = async link => {
      const tok = new URL(link).searchParams.get('token');
      const r = await fetch(base + '/?token=' + encodeURIComponent(tok), { redirect: 'manual' });
      const c = cookieOf(r);
      assert.ok(c, 'expected session cookie');
      return { Cookie: c };
    };
    const aliceAuth = await signInToken(addAlice.inviteLink);
    const bobAuth = await signInToken(addBob.inviteLink);

    // Invite external customers: Sam (act on `open`) and Vera (see / read-only on `open`).
    const samInv = await (await post('/api/invites', { project: 'open', right: 'act', name: 'Sam Customer' })).json();
    const veraInv = await (await post('/api/invites', { project: 'open', right: 'see', name: 'Vera Viewer' })).json();
    assert.ok(samInv.link && veraInv.link, 'guest invite links created');

    const claimGuest = async (link, name) => {
      const secret = new URL(link).searchParams.get('invite');
      const r = await fetch(base + '/invite/claim', {
        method: 'POST',
        redirect: 'manual',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base },
        body: new URLSearchParams({ invite: secret, name }),
      });
      assert.equal(r.status, 302, 'invite claim redirects');
      assert.equal(r.headers.get('location'), '/#portal=open', 'guest invite claim lands directly in Customer Project Portal');
      const c = cookieOf(r);
      assert.ok(c, 'guest session cookie set');
      return { Cookie: c };
    };
    const samAuth = await claimGuest(samInv.link, 'Sam Customer');
    const veraAuth = await claimGuest(veraInv.link, 'Vera Viewer');

    // Static assets for Customer Project Portal must be explicitly served.
    assert.equal((await get('/guest-portal-ui.js', samAuth)).status, 200);
    assert.equal((await get('/guest-portal.css', samAuth)).status, 200);

    // Verify guest portal discovery & isolation.
    const samProjects = await (await get('/api/v2/projects', samAuth)).json();
    assert.deepEqual(samProjects.projects.map(p => ({ name: p.name, canAct: p.canAct })), [{ name: 'open', canAct: true }]);

    const veraProjects = await (await get('/api/v2/projects', veraAuth)).json();
    assert.deepEqual(veraProjects.projects.map(p => ({ name: p.name, canAct: p.canAct })), [{ name: 'open', canAct: false }]);

    // Out-of-scope project & admin/member routes return 403 for guests.
    for (const [method, url, body] of [
      ['GET', '/api/project?name=secret', undefined],
      ['GET', '/api/artifacts/gallery?project=secret', undefined],
      ['GET', '/api/watches?project=secret', undefined],
      ['GET', '/api/team', undefined],
      ['GET', '/api/invites', undefined],
      ['GET', '/api/accounts', undefined],
      ['GET', '/api/notes', undefined],
      ['GET', '/api/signals', undefined],
      ['PUT', '/api/settings', { theme: 'dark' }],
    ]) {
      const r = await reqJson(method, url, body, samAuth);
      assert.equal(r.status, 403, `guest ${method} ${url} must be 403, got ${r.status}`);
    }

    // Read-only guest Vera cannot create conversations in `open` or `secret`; `act` guest Sam cannot in `secret`.
    assert.equal((await post('/api/v2/conversations', { title: 'Nope', projectId: 'open' }, veraAuth)).status, 403);
    assert.equal((await post('/api/v2/conversations', { title: 'Nope', projectId: 'secret' }, samAuth)).status, 403);

    // Create v2 conversations: openConv (in `open`), secretConv (in `secret`), and restrictedConv (in `open`, Alice-only).
    const openConv = (await (await post('/api/v2/conversations', { title: 'Open Launch Thread', cwd: openDir, projectId: 'open' })).json()).conversation;
    const secretConv = (await (await post('/api/v2/conversations', { title: 'Secret Internal Thread', cwd: secretDir, projectId: 'secret' })).json()).conversation;
    const restrictedConv = (await (await post('/api/v2/conversations', { title: 'Alice Only Thread', cwd: openDir, projectId: 'open' })).json()).conversation;
    assert.ok(openConv.id && secretConv.id && restrictedConv.id);

    const restrictRes = await put('/api/access', {
      id: 'v2:' + restrictedConv.id,
      mode: 'listed',
      listed: { ['user:' + addAlice.user.id]: 'see' },
    });
    assert.equal(restrictRes.status, 200);

    // Read-only guest Vera cannot fork openConv, but CAN watch it!
    assert.equal((await post(`/api/v2/conversations/${openConv.id}/fork`, {}, veraAuth)).status, 403);

    // Out-of-scope guests get 403 on GET & PUT watch for secretConv.
    assert.equal((await get(`/api/v2/conversations/${secretConv.id}/watch`, samAuth)).status, 403);
    assert.equal((await put(`/api/v2/conversations/${secretConv.id}/watch`, { watching: true }, samAuth)).status, 403);
    assert.equal((await put(`/api/v2/conversations/${secretConv.id}/watch`, { watching: true }, veraAuth)).status, 403);

    // Excluded household member Bob gets 403 on restrictedConv watch, while listed Alice succeeds.
    assert.equal((await get(`/api/v2/conversations/${restrictedConv.id}/watch`, bobAuth)).status, 403);
    assert.equal((await put(`/api/v2/conversations/${restrictedConv.id}/watch`, { watching: true }, bobAuth)).status, 403);
    const aliceRestrictWatch = await put(`/api/v2/conversations/${restrictedConv.id}/watch`, { watching: true }, aliceAuth);
    assert.equal(aliceRestrictWatch.status, 200);

    // Silent watchers Alice (member) and Vera (read-only guest) watch openConv — neither has ever sent a message!
    const wAlice = await (await put(`/api/v2/conversations/${openConv.id}/watch`, { watching: true, notifyOnReply: true, notifyOnArtifact: true }, aliceAuth)).json();
    assert.equal(wAlice.watching, true);
    assert.equal(wAlice.watcherCount, 1);

    const wVera = await (await put(`/api/v2/conversations/${openConv.id}/watch`, { watching: true, notifyOnReply: true, notifyOnArtifact: true }, veraAuth)).json();
    assert.equal(wVera.watching, true);
    assert.equal(wVera.watcherCount, 2);

    const getWatchCheck = await (await get(`/api/v2/conversations/${openConv.id}/watch`, aliceAuth)).json();
    assert.equal(getWatchCheck.watching, true);
    assert.equal(getWatchCheck.watcherCount, 2);

    // Open live SSE streams for Owner, Alice (watcher), Vera (read-only guest watcher), Bob (non-watcher), Sam (guest).
    const ownerSse = listenSse(base, ownerAuth);
    const aliceSse = listenSse(base, aliceAuth);
    const veraSse = listenSse(base, veraAuth);
    const bobSse = listenSse(base, bobAuth);
    const samSse = listenSse(base, samAuth);
    t.after(async () => {
      await Promise.all([ownerSse.stop(), aliceSse.stop(), veraSse.stop(), bobSse.stop(), samSse.stop()]);
    });

    await until(() =>
      ownerSse.events().some(e => e.type === 'hello')
      && aliceSse.events().some(e => e.type === 'hello')
      && veraSse.events().some(e => e.type === 'hello')
      && bobSse.events().some(e => e.type === 'hello')
      && samSse.events().some(e => e.type === 'hello'),
    10000, 'all SSE clients received hello');

    // Owner triggers a real AI turn in openConv.
    const sendOpen = await post(`/api/v2/conversations/${openConv.id}/send`, {
      text: 'Summarize the Q4 launch milestones',
      accessMode: 'full',
      targets: [{ agentId: 'agy', modelId: 'gemini-4-neon', effort: 'normal' }],
    });
    assert.equal(sendOpen.status, 200, await sendOpen.text());

    // Wait for silent watchers Alice & Vera to receive `watch-activity` SSE on AI reply completion!
    const aliceReplyEv = await until(
      () => aliceSse.events().find(e => e.type === 'watch-activity' && e.convId === openConv.id && e.kind === 'reply'),
      10000, 'Alice watch-activity on AI reply',
    );
    const veraReplyEv = await until(
      () => veraSse.events().find(e => e.type === 'watch-activity' && e.convId === openConv.id && e.kind === 'reply'),
      10000, 'Vera watch-activity on AI reply',
    );
    assert.equal(aliceReplyEv.key, 'v2:' + openConv.id);
    assert.equal(veraReplyEv.key, 'v2:' + openConv.id);
    assert.equal(veraReplyEv.project, 'open');

    // Brief settle so any erroneous events would arrive before assertions.
    await new Promise(r => setTimeout(r, 250));
    assert.equal(ownerSse.events().some(e => e.type === 'watch-activity' && e.convId === openConv.id), false, 'author must NOT receive self watch-activity');
    assert.equal(bobSse.events().some(e => e.type === 'watch-activity' && e.convId === openConv.id), false, 'non-watcher Bob must NOT receive watch-activity');

    // GET /api/watches reports unread=true for silent watchers Alice & Vera.
    const aliceWatches = await (await get('/api/watches', aliceAuth)).json();
    const aliceOpenW = aliceWatches.watches.find(w => w.convId === openConv.id);
    assert.ok(aliceOpenW && aliceOpenW.unread === true && aliceOpenW.lastActivityKind === 'reply', 'Alice watch shows unread reply');

    // Marking seen clears unread cleanly.
    await put(`/api/v2/conversations/${openConv.id}/watch`, { watching: true, markSeen: true }, aliceAuth);
    const aliceWatchesAfterSeen = await (await get('/api/watches', aliceAuth)).json();
    assert.equal(aliceWatchesAfterSeen.watches.find(w => w.convId === openConv.id).unread, false);

    // Declare a new artifact in openConv -> silent watchers Alice & Vera receive watch-activity (kind='artifact')!
    const declRes = await post('/api/artifacts/declare', {
      session: 'v2:' + openConv.id,
      path: openArtPath,
      title: 'Q4 Launch Deck',
      type: 'web',
    });
    assert.equal(declRes.status, 200, await declRes.text());

    const aliceArtEv = await until(
      () => aliceSse.events().find(e => e.type === 'watch-activity' && e.convId === openConv.id && e.kind === 'artifact'),
      10000, 'Alice watch-activity on new artifact',
    );
    const veraArtEv = await until(
      () => veraSse.events().find(e => e.type === 'watch-activity' && e.convId === openConv.id && e.kind === 'artifact'),
      10000, 'Vera watch-activity on new artifact',
    );
    assert.equal(aliceArtEv.artifact.title, 'Q4 Launch Deck');
    assert.equal(veraArtEv.artifact.title, 'Q4 Launch Deck');
    assert.equal(veraArtEv.artifact.path, undefined, 'guest watch-activity must not leak raw server path');

    // Activity in secretConv must NEVER leak watch-activity to guests Sam or Vera.
    const sendSecret = await post(`/api/v2/conversations/${secretConv.id}/send`, {
      text: 'Confidential secret turn',
      accessMode: 'full',
      targets: [{ agentId: 'agy', modelId: 'gemini-4-neon', effort: 'normal' }],
    });
    assert.equal(sendSecret.status, 200);
    await until(async () => {
      const snap = await (await get(`/api/v2/conversations/${secretConv.id}`)).json();
      return snap.nodes.some(n => n.kind === 'assistant' && n.status === 'completed');
    }, 10000, 'secretConv AI reply completed');
    await post('/api/artifacts/declare', { session: 'v2:' + secretConv.id, path: secretArtPath, title: 'Top Secret Roadmap' });
    await new Promise(r => setTimeout(r, 250));
    assert.equal(samSse.events().some(e => e.convId === secretConv.id || JSON.stringify(e).includes('Top Secret')), false, 'Sam sees zero secretConv events');
    assert.equal(veraSse.events().some(e => e.convId === secretConv.id || JSON.stringify(e).includes('Top Secret')), false, 'Vera sees zero secretConv events');

    // Defense-in-depth: revoke Vera's access to openConv via conversation-level listed rule, then send another turn!
    const revokeVera = await put('/api/access', {
      id: 'v2:' + openConv.id,
      mode: 'listed',
      listed: { ['user:' + addAlice.user.id]: 'act' },
    });
    assert.equal(revokeVera.status, 200);
    const veraCountBefore = veraSse.events().filter(e => e.type === 'watch-activity' && e.convId === openConv.id).length;
    const aliceCountBefore = aliceSse.events().filter(e => e.type === 'watch-activity' && e.convId === openConv.id).length;

    const sendAfterRevoke = await post(`/api/v2/conversations/${openConv.id}/send`, {
      text: 'Private follow-up after revoking guest',
      accessMode: 'full',
      targets: [{ agentId: 'agy', modelId: 'gemini-4-neon', effort: 'normal' }],
    });
    assert.equal(sendAfterRevoke.status, 200);
    await until(
      () => aliceSse.events().filter(e => e.type === 'watch-activity' && e.convId === openConv.id).length > aliceCountBefore,
      10000, 'Alice still gets watch-activity after Vera revoked',
    );
    await new Promise(r => setTimeout(r, 250));
    assert.equal(
      veraSse.events().filter(e => e.type === 'watch-activity' && e.convId === openConv.id).length,
      veraCountBefore,
      'revoked watcher Vera must receive ZERO watch-activity events',
    );
    const veraWatchesAfterRevoke = await (await get('/api/watches', veraAuth)).json();
    assert.equal(
      veraWatchesAfterRevoke.watches.some(w => w.convId === openConv.id),
      false,
      'revoked conversation must disappear from Vera GET /api/watches',
    );

    // Unwatch works cleanly.
    const unwatchRes = await (await put(`/api/v2/conversations/${openConv.id}/watch`, { watching: false }, aliceAuth)).json();
    assert.equal(unwatchRes.watching, false);
    assert.equal(unwatchRes.watcherCount, 0);

    // Multi-author turn attribution: Alice sends turn 1, Bob sends turn 2 in the SAME shared v2 conversation.
    const multiConv = (await (await post('/api/v2/conversations', { title: 'Team Brainstorm', cwd: openDir, projectId: 'open' }, aliceAuth)).json()).conversation;
    const m1 = await post(`/api/v2/conversations/${multiConv.id}/send`, {
      text: 'Alice proposes option A',
      accessMode: 'full',
      targets: [{ agentId: 'agy', modelId: 'gemini-4-neon', effort: 'normal' }],
    }, aliceAuth);
    assert.equal(m1.status, 200);
    await until(async () => {
      const snap = await (await get(`/api/v2/conversations/${multiConv.id}`, aliceAuth)).json();
      return snap.nodes.some(n => n.kind === 'assistant' && n.status === 'completed');
    }, 10000, 'Alice turn completed');

    const m2 = await post(`/api/v2/conversations/${multiConv.id}/send`, {
      text: 'Bob refines with option B',
      accessMode: 'full',
      targets: [{ agentId: 'agy', modelId: 'gemini-4-neon', effort: 'normal' }],
    }, bobAuth);
    assert.equal(m2.status, 200);
    const multiSnap = await until(async () => {
      const snap = await (await get(`/api/v2/conversations/${multiConv.id}`, samAuth)).json();
      const completedAsst = (snap.nodes || []).filter(n => n.kind === 'assistant' && n.status === 'completed');
      return completedAsst.length >= 2 ? snap : null;
    }, 10000, 'Bob turn completed');

    const userNodes = multiSnap.nodes.filter(n => n.kind === 'user');
    assert.equal(userNodes.length, 2);
    assert.equal(userNodes[0].author, 'user:' + addAlice.user.id);
    assert.equal(userNodes[0].authorUser.name, 'Alice');
    assert.equal(userNodes[1].author, 'user:' + addBob.user.id);
    assert.equal(userNodes[1].authorUser.name, 'Bob');
    assert.deepEqual(
      multiSnap.participants.map(p => p.name).sort(),
      ['Alice', 'Bob'],
      'conversation snapshot exposes both human participants',
    );
    assert.deepEqual(
      multiSnap.conversation.meta.participants.map(p => p.name).sort(),
      ['Alice', 'Bob'],
      'conversation.meta.participants persists both human authors',
    );

    // Guest Sam sees granted project's conversations & gallery cleanly.
    const samSessions = await (await get('/api/sessions', samAuth)).json();
    assert.ok(samSessions.every(s => s.project === 'open'), 'guest /api/sessions returns only open project');
    assert.ok(samSessions.some(s => s.key === 'v2:' + multiConv.id), 'guest sees shared v2 conversation in open');
    const samGallery = await get('/api/artifacts/gallery?project=open', samAuth);
    assert.equal(samGallery.status, 200);
    const samGalleryData = await samGallery.json();
    assert.ok(Array.isArray(samGalleryData.items));
    assert.equal(samGalleryData.items.some(i => i.project === 'secret'), false, 'guest gallery leaks zero secret artifacts');

    // Optional real headless Chromium verification (runs whenever standalone Chromium is installed).
    if (chromiumAvailable()) {
      const soloConv = (await (await post('/api/v2/conversations', { title: 'Owner Solo Chat', cwd: openDir, projectId: 'open' })).json()).conversation;
      const s1 = await post(`/api/v2/conversations/${soloConv.id}/send`, {
        text: 'Solo prompt from owner',
        accessMode: 'full',
        targets: [{ agentId: 'agy', modelId: 'gemini-4-neon', effort: 'normal' }],
      });
      assert.equal(s1.status, 200);
      await until(async () => {
        const snap = await (await get(`/api/v2/conversations/${soloConv.id}`)).json();
        return snap.nodes.some(n => n.kind === 'assistant' && n.status === 'completed');
      }, 10000, 'soloConv reply completed');

      const browserDir = path.join(home, 'browser-r2');
      const browser = spawn(chromiumBinary(), [
        ...CHROMIUM_TEST_FLAGS,
        '--user-data-dir=' + browserDir,
        '--remote-debugging-port=0',
        '--window-size=1280,820',
        'about:blank',
      ], { stdio: ['ignore', 'ignore', 'pipe'] });
      let ws;
      t.after(async () => {
        try { ws && ws.close(); } catch {}
        await require('./helpers/cleanup.js').stopAndRemove(browser, null);
      });
      const endpoint = await new Promise((resolve, reject) => {
        let out = '';
        const timer = setTimeout(() => reject(new Error('chromium start timeout: ' + out)), 12000);
        browser.stderr.on('data', b => {
          out += b;
          const m = out.match(/DevTools listening on (ws:\/\/[^\s]+)/);
          if (m) { clearTimeout(timer); resolve(m[1]); }
        });
        browser.on('error', e => { clearTimeout(timer); reject(e); });
      });
      ws = new WebSocket(endpoint);
      await new Promise(r => { ws.onopen = r; });
      let cdpId = 0;
      const pending = new Map();
      const exceptions = [];
      ws.onmessage = ev => {
        const m = JSON.parse(ev.data);
        if (m.method === 'Runtime.exceptionThrown') {
          exceptions.push(m.params.exceptionDetails?.exception?.description || m.params.exceptionDetails?.text || 'exception');
        }
        if (pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
      };
      const cdp = (method, params = {}, sessionId) => new Promise(r => {
        pending.set(++cdpId, r);
        ws.send(JSON.stringify({ id: cdpId, method, params, sessionId }));
      });
      const openSession = async (cookieHeader, url) => {
        const ctx = await cdp('Target.createBrowserContext');
        const target = await cdp('Target.createTarget', { url: 'about:blank', browserContextId: ctx.result.browserContextId });
        const att = await cdp('Target.attachToTarget', { targetId: target.result.targetId, flatten: true });
        const sid = att.result.sessionId;
        await cdp('Page.enable', {}, sid);
        await cdp('Runtime.enable', {}, sid);
        await cdp('Network.enable', {}, sid);
        if (cookieHeader) {
          const [name, ...rest] = cookieHeader.split('=');
          await cdp('Network.setCookie', { name, value: rest.join('='), url: base + '/' }, sid);
        }
        await cdp('Page.navigate', { url }, sid);
        const evalJs = async expr => {
          const res = await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sid);
          assert.ok(!res.error && !res.result?.exceptionDetails, 'browser eval failed: ' + JSON.stringify(res));
          return res.result?.result?.value;
        };
        return { sid, evalJs };
      };

      // A) Guest Sam opens Customer Project Portal (#portal=open), tests Light/Dark/E-Ink, Watch toggle, Artifacts tab, and multiplayer conversation view.
      const samPage = await openSession(samAuth.Cookie, base + '/#portal=open');
      await until(() => samPage.evalJs(`Boolean(document.body && document.body.classList.contains('guest-portal-mode') && document.querySelector('.gp-portal') && document.querySelector('[data-gp-open-conv="v2:${multiConv.id}"]'))`), 15000, 'Sam guest portal rendered');

      const portalAudit = await samPage.evalJs(`(() => {
        const hidden = sel => { const el = document.querySelector(sel); return !el || getComputedStyle(el).display === 'none'; };
        return {
          title: (document.querySelector('.gp-title')?.textContent || '').trim(),
          hasNewBtn: Boolean(document.querySelector('[data-gp-new]')),
          sideHidden: hidden('#side'),
          spaceHidden: hidden('#spaceStrip'),
          leftHidden: hidden('#left'),
          headerHidden: hidden('body > header'),
        };
      })()`);
      assert.equal(portalAudit.title, 'open');
      assert.equal(portalAudit.hasNewBtn, true, 'act guest sees + New conversation button');
      assert.equal(portalAudit.sideHidden, true, 'internal sidebar hidden in portal');
      assert.equal(portalAudit.spaceHidden, true, 'internal spaces strip hidden in portal');
      assert.equal(portalAudit.leftHidden, true, 'internal gantt hidden in portal');

      // Test Light / Dark / Binary E-Ink theme toggles inside the portal.
      await samPage.evalJs(`document.querySelector('[data-gp-theme="eink"]').click()`);
      assert.equal(await samPage.evalJs(`document.documentElement.dataset.themeMode`), 'binary', 'E-Ink theme activates binary mode');
      await samPage.evalJs(`document.querySelector('[data-gp-theme="dark"]').click()`);
      assert.equal(await samPage.evalJs(`document.documentElement.dataset.theme`), 'dark', 'Dark theme activates');
      await samPage.evalJs(`document.querySelector('[data-gp-theme="light"]').click()`);
      assert.equal(await samPage.evalJs(`document.documentElement.dataset.theme`), 'light', 'Light theme activates');

      // Toggle Watch from Portal card -> persists via API!
      await samPage.evalJs(`document.querySelector('[data-gp-watch="v2:${multiConv.id}"]').click()`);
      await until(() => samPage.evalJs(`document.querySelector('[data-gp-watch="v2:${multiConv.id}"]')?.getAttribute('aria-pressed') === 'true'`), 8000, 'Sam watch toggle updated in portal');

      // Switch to Artifacts tab cleanly.
      await samPage.evalJs(`document.querySelector('[data-gp-tab="artifacts"]').click()`);
      await until(() => samPage.evalJs(`document.querySelector('[data-gp-tab="artifacts"]')?.getAttribute('aria-selected') === 'true'`), 5000, 'Artifacts tab active');
      await samPage.evalJs(`document.querySelector('[data-gp-tab="conversations"]').click()`);

      // Open shared multiplayer conversation -> verify Watch button, author pills (Alice & Bob), and Continue vs Fork bar!
      await samPage.evalJs(`document.querySelector('[data-gp-open-conv="v2:${multiConv.id}"]').click()`);
      await until(() => samPage.evalJs(`document.querySelectorAll('.turn-user-author').length === 2 && document.querySelector('[data-v2="watchBtn"]')?.getAttribute('aria-pressed') === 'true'`), 12000, 'multi-author pills & Watch state rendered in v2 timeline');
      const multiUi = await samPage.evalJs(`({
        authors: [...document.querySelectorAll('.turn-user-author .turn-author-name')].map(e => e.textContent.trim()),
        watchPressed: document.querySelector('[data-v2="watchBtn"]')?.getAttribute('aria-pressed'),
        portalBackVisible: !document.querySelector('[data-v2="portalBackBtn"]')?.hidden,
        collabText: document.querySelector('[data-v2-collab-bar]')?.textContent || '',
        hasCollabFork: Boolean(document.querySelector('[data-v2-collab-fork]')),
      })`);
      assert.deepEqual(multiUi.authors, ['Alice', 'Bob']);
      assert.equal(multiUi.watchPressed, 'true', 'header Watch toggle reflects active watch state');
      assert.equal(multiUi.portalBackVisible, true, 'portal back breadcrumb visible to guest');
      assert.match(multiUi.collabText, /Continue here \(shared\)/);
      assert.equal(multiUi.hasCollabFork, true, 'Fork into my own branch button visible in shared chat');

      // Click the v2 header Watch button directly to unwatch and verify it round-trips to the server!
      await samPage.evalJs(`document.querySelector('[data-v2="watchBtn"]').click()`);
      await until(() => samPage.evalJs(`document.querySelector('[data-v2="watchBtn"]')?.getAttribute('aria-pressed') === 'false'`), 8000, 'v2 header watch toggle unwatched');
      const samWatchAfterToggle = await (await get(`/api/v2/conversations/${multiConv.id}/watch`, samAuth)).json();
      assert.equal(samWatchAfterToggle.watching, false, 'v2 header Watch toggle persisted unwatch to server');

      // B) Read-only guest Vera sees NO "+ New conversation" button in Portal.
      const veraPage = await openSession(veraAuth.Cookie, base + '/#portal=open');
      await until(() => veraPage.evalJs(`Boolean(document.querySelector('.gp-portal'))`), 12000, 'Vera read-only portal rendered');
      assert.equal(await veraPage.evalJs(`Boolean(document.querySelector('[data-gp-new]'))`), false, 'read-only guest sees NO + New conversation button');

      // C) Owner opens solo conversation -> ZERO author pills and ZERO collab bar (never cluttering solo chats!).
      const ownerSignIn = await fetch(base + '/?token=r2-install-tok', { redirect: 'manual' });
      const ownerPage = await openSession(cookieOf(ownerSignIn), base + '/#v2=' + encodeURIComponent(soloConv.id));
      await until(() => ownerPage.evalJs(`Boolean(document.querySelector('.v2-chat-root [data-node-kind="user"]'))`), 12000, 'owner solo chat rendered');
      const soloUi = await ownerPage.evalJs(`({
        authorPills: document.querySelectorAll('.turn-user-author').length,
        collabBarVisible: Boolean(document.querySelector('[data-v2-collab-bar]') && !document.querySelector('[data-v2-collab-bar]').hidden),
        watchVisible: Boolean(document.querySelector('[data-v2="watchBtn"]') && !document.querySelector('[data-v2="watchBtn"]').hidden),
      })`);
      assert.equal(soloUi.authorPills, 0, 'solo chat must NEVER show cluttering author pills');
      assert.equal(soloUi.collabBarVisible, false, 'solo chat must NEVER show shared collab bar');
      assert.equal(soloUi.watchVisible, true, 'header Watch button is available on solo conversations');
      assert.deepEqual(exceptions, [], 'zero uncaught browser exceptions');
    }
  } catch (err) {
    err.message += '\n--- server log tail ---\n' + log.slice(-2500);
    throw err;
  }
});
