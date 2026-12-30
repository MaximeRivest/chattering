'use strict';
// Comprehensive tests for Unprivileged Hub deployment mode, readiness probe,
// account-isolated multiplayer collaboration, symlink/ACL hardening, and
// hub-owned / delegated key-proxy credentials (design/106, design/120).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const { spawn, spawnSync, execFileSync, fork } = require('node:child_process');
const yjsBundle = require('../vendor/yjs-server/13.6.29/yjs-server.cjs');
const { Y, syncProtocol, encoding, decoding } = yjsBundle;

const platform = require('../platform.js');
const policy = require('../policy.js');
const accounts = require('../accounts.js');
const unprivilegedHub = require('../unprivileged-hub.js');
const { createCollab } = require('../collab.js');
const { createKeyProxy } = require('../keyproxy.js');
const { fakeOpenAI } = require('./helpers/fake-openai.js');
const { stopAndRemove } = require('./helpers/cleanup.js');

const ROOT = path.join(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const until = async (fn, ms = 15000, what = 'condition') => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await fn();
    if (v) return v;
    await sleep(40);
  }
  assert.fail('timed out waiting for ' + what);
};
const freePort = () => new Promise((res, rej) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
  s.on('error', rej);
});

function cleanChildEnv(extra = {}) {
  const env = { ...process.env };
  for (const k of [
    'CHATTERING_DELEGATION', 'CHATTERING_CONV_ID', 'CHATTERING_NODE_ID', 'CHATTERING_SESSION',
    'CHATTERING_CACHE_DIR', 'CHATTERING_CONFIG_DIR', 'CHATTERING_DATA_DIR', 'CHATTERING_NOTES_DIR',
    'CHATTERING_HUB_DIR', 'CHATTERING_UNPRIVILEGED_HUB', 'CHATTERING_PEOPLE_DIR', 'CHATTERING_RUNTIME_DIR',
    'CHATTERING_CHECKPOINT_DIR', 'CHATTERING_DELEGATION_ROOT', 'PI_CODING_AGENT_DIR', 'PI_AGENT_DIR',
    'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'CHATTERING_PUBLIC_URL',
  ]) delete env[k];
  return {
    ...env,
    CHATTERING_HOST: '127.0.0.1',
    CHATTERING_TLS_PORT: '0',
    CHATTERING_PREVIEW_PORT: '0',
    CHATTERING_NO_SYNC: '1',
    CHATTERING_NO_LEDGER: '1',
    CHATTERING_NO_WATCH: '1',
    CHATTERING_DISABLE_DELEGATION_CALLBACKS: '1',
    CHATTERING_DISABLE_NETWORK_RECOVERY: '1',
    ...extra,
  };
}

function connectCollab(url, headers = {}) {
  const ydoc = new Y.Doc();
  const ws = new WebSocket(url, { headers });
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
    insert: (idx, str) => ydoc.getText('content').insert(idx, str),
    del: (idx, len) => ydoc.getText('content').delete(idx, len),
    close: () => { try { ws.close(); } catch {} ydoc.destroy(); },
  };
}

// ---- 1. Platform hub state root decoupling ----------------------------------

test('platform.appDirs decouples all hub state under CHATTERING_HUB_DIR while preserving household defaults', () => {
  const household = platform.hubModeEnv({ HOME: '/home/alice' });
  assert.equal(household.unprivileged, false);
  assert.equal(household.hubDir, null);
  assert.equal(platform.hubAgentDir({ HOME: '/home/alice' }), null);

  const defaultUnpriv = platform.hubModeEnv({ CHATTERING_UNPRIVILEGED_HUB: '1', HOME: '/nonexistent' });
  assert.equal(defaultUnpriv.unprivileged, true);
  assert.equal(defaultUnpriv.hubDir, platform.DEFAULT_HUB_DIR);
  const dirs = platform.appDirs({ CHATTERING_UNPRIVILEGED_HUB: '1', HOME: '/nonexistent' });
  assert.equal(dirs.config, path.join(platform.DEFAULT_HUB_DIR, 'config'));
  assert.equal(dirs.data, path.join(platform.DEFAULT_HUB_DIR, 'data'));
  assert.equal(dirs.cache, path.join(platform.DEFAULT_HUB_DIR, 'cache'));
  assert.equal(dirs.notes, path.join(platform.DEFAULT_HUB_DIR, 'notes'));
  assert.equal(platform.hubAgentDir({ CHATTERING_UNPRIVILEGED_HUB: '1' }, dirs), path.join(platform.DEFAULT_HUB_DIR, 'config', 'pi-agent'));
  assert.equal(platform.functaiCallsDir({ CHATTERING_UNPRIVILEGED_HUB: '1' }), path.join(platform.DEFAULT_HUB_DIR, 'data', 'functai', 'calls'));

  const customEnv = { CHATTERING_HUB_DIR: '/srv/chattering', CHATTERING_CACHE_DIR: '/tmp/custom-cache' };
  const customDirs = platform.appDirs(customEnv);
  assert.equal(customDirs.config, '/srv/chattering/config');
  assert.equal(customDirs.data, '/srv/chattering/data');
  assert.equal(customDirs.cache, '/tmp/custom-cache');
  assert.equal(customDirs.notes, '/srv/chattering/notes');
  assert.equal(platform.hubAgentDir(customEnv, customDirs), '/srv/chattering/config/pi-agent');
});

// ---- 2. Policy enforcement in unprivileged-hub mode -------------------------

test('policy.checkRoute denies desktop and non-actorized routes even to owner-tier in unprivileged-hub mode', () => {
  const owner = { tier: 'owner', user: { id: 'u_owner', name: 'Owner', role: 'owner', scope: 'household' } };
  const member = { tier: 'member', user: { id: 'u_mem', name: 'Member', role: 'member', scope: 'household' } };
  const emptyQ = new URLSearchParams();

  // Household mode: owner reaches desktop routes and hub-status.
  assert.equal(policy.checkRoute(owner, 'POST', '/api/path/action', emptyQ, () => true, { unprivilegedHub: false }).ok, true);
  assert.equal(policy.checkRoute(owner, 'POST', '/api/conversation/send', emptyQ, () => true, { unprivilegedHub: false }).ok, true);
  assert.equal(policy.checkRoute(owner, 'GET', '/api/accounts/hub-status', emptyQ, () => true, { unprivilegedHub: false }).ok, true);
  assert.equal(policy.checkRoute(member, 'GET', '/api/accounts/hub-status', emptyQ, () => true, { unprivilegedHub: false }).ok, false);

  // Unprivileged-hub mode: desktop routes refused even for owner.
  const deskAct = policy.checkRoute(owner, 'POST', '/api/path/action', emptyQ, () => true, { unprivilegedHub: true });
  assert.equal(deskAct.ok, false);
  assert.equal(deskAct.status, 403);
  const deskSend = policy.checkRoute(owner, 'POST', '/api/conversation/send', emptyQ, () => true, { unprivilegedHub: true });
  assert.equal(deskSend.ok, false);
  assert.equal(deskSend.status, 403);
  const deskConvAct = policy.checkRoute(owner, 'POST', '/api/conversation/act', emptyQ, () => true, { unprivilegedHub: true });
  assert.equal(deskConvAct.ok, false);
  assert.equal(deskConvAct.status, 403);

  // Owner admin routes & actorized ACCOUNT_ROUTES remain allowed in unprivileged-hub mode.
  assert.equal(policy.checkRoute(owner, 'GET', '/api/accounts/hub-status', emptyQ, () => true, { unprivilegedHub: true }).ok, true);
  assert.equal(policy.checkRoute(owner, 'GET', '/api/accounts', emptyQ, () => true, { unprivilegedHub: true }).ok, true);
  assert.equal(policy.checkRoute(owner, 'PUT', '/api/settings', emptyQ, () => true, { unprivilegedHub: true }).ok, true);
  assert.equal(policy.checkRoute(owner, 'GET', '/api/file/read', emptyQ, () => true, { unprivilegedHub: true }).ok, true);
  assert.equal(policy.checkRoute(owner, 'GET', '/api/collab/file:/home/a/p/x.md', emptyQ, () => true, { unprivilegedHub: true }).ok, true);
});

// ---- 3. Unprivileged hub readiness probe ------------------------------------

test('unprivilegedHubStatus distinguishes blockers, warnings, and fully ready configuration', () => {
  const notReady = unprivilegedHub.unprivilegedHubStatus({
    platform: 'linux',
    uid: 1000,
    serviceUser: 'maxime',
    serviceHome: '/home/maxime',
    serviceGroups: ['maxime', 'wheel'],
    unprivilegedHub: false,
    hubDir: null,
    dirs: { config: '/home/maxime/.config/chattering', data: '/home/maxime/.local/share/chattering', cache: '/home/maxime/.cache/chattering', notes: '/home/maxime/notes/chattering' },
    peopleDir: '/var/lib/chattering/people',
    runtimeRoot: '/var/lib/chattering/runtime',
    hubAgentDir: null,
    agentDir: '/home/maxime/.pi/agent',
    sudo: null,
    mediator: null,
    nodePath: '/home/maxime/.nvm/versions/node/v22/bin/node',
    people: [{ id: 'u1', name: 'Maxime', role: 'owner', account: null }],
    personalSources: ['pi', 'claude'],
    cgroups: false,
    statSync: () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
    accessSync: () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); },
  });
  assert.equal(notReady.ready, false);
  assert.equal(notReady.mode, 'household');
  assert.ok(notReady.blockers.length >= 4, 'expected multiple blockers: ' + JSON.stringify(notReady.blockers));
  assert.ok(notReady.blockers.some(b => b.id === 'mediator'));
  assert.ok(notReady.blockers.some(b => b.id === 'owner-account'));

  const fakeDirs = new Set([
    '/var/lib/chattering',
    '/var/lib/chattering/config',
    '/var/lib/chattering/data',
    '/var/lib/chattering/cache',
    '/var/lib/chattering/notes',
    '/var/lib/chattering/people',
    '/var/lib/chattering/runtime',
    '/var/lib/chattering/config/pi-agent',
  ]);
  const ready = unprivilegedHub.unprivilegedHubStatus({
    platform: 'linux',
    uid: 991,
    serviceUser: 'chattering',
    serviceHome: '/var/lib/chattering',
    serviceGroups: ['chattering'],
    unprivilegedHub: true,
    hubDir: '/var/lib/chattering',
    dirs: {
      config: '/var/lib/chattering/config',
      data: '/var/lib/chattering/data',
      cache: '/var/lib/chattering/cache',
      notes: '/var/lib/chattering/notes',
    },
    peopleDir: '/var/lib/chattering/people',
    runtimeRoot: '/var/lib/chattering/runtime',
    hubAgentDir: '/var/lib/chattering/config/pi-agent',
    agentDir: '/var/lib/chattering/config/pi-agent',
    sudo: '/run/wrappers/bin/sudo',
    mediator: '/nix/store/xxx-chattering-as/bin/chattering-as',
    nodePath: '/nix/store/yyy-nodejs/bin/node',
    people: [{ id: 'u1', name: 'Maxime', role: 'owner', account: 'maxime', status: 'ready' }],
    personalSources: [],
    cgroups: true,
    statSync: p => {
      if (p === '/nix/store/xxx-chattering-as/bin/chattering-as') return { uid: 0, mode: 0o100755, isDirectory: () => false, isFile: () => true };
      if (p === '/nix/store/yyy-nodejs/bin/node') return { uid: 0, mode: 0o100755, isDirectory: () => false, isFile: () => true };
      if (fakeDirs.has(p)) return { uid: 991, mode: 0o40700, isDirectory: () => true, isFile: () => false };
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    accessSync: () => {},
  });
  assert.equal(ready.ready, true, 'expected ready=true, blockers=' + JSON.stringify(ready.blockers));
  assert.equal(ready.mode, 'unprivileged');
  assert.equal(ready.blockers.length, 0);
});

// ---- 4. Collab deletion attribution (collab.js) -----------------------------

test('collab.js attributes delete-only edits via lastEditor so saves always run as the deleter', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-collab-del-'));
  const collab = createCollab({ ...yjsBundle, persistDir: dir });
  t.after(() => {
    collab.closeAll();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const events = [];
  collab.on('change', ev => events.push(ev));

  const name = 'file:/tmp/example.md';
  const alice = { id: 'u_alice', name: 'Alice' };
  const bob = { id: 'u_bob', name: 'Bob' };

  collab.applyUserEdit(name, {
    initialText: '',
    user: alice,
    mutate: () => ({ index: 0, remove: 0, insert: 'Hello world' }),
  });
  await until(() => events.length >= 1, 2000, 'alice insert change');
  assert.equal(events[0].text, 'Hello world');
  assert.equal(events[0].lastEditor.id, 'u_alice');

  // Bob performs a DELETE-ONLY edit (no inserted characters!).
  collab.applyUserEdit(name, {
    initialText: 'Hello world',
    user: bob,
    mutate: () => ({ index: 5, remove: 6, insert: '' }),
  });
  await until(() => events.length >= 2, 2000, 'bob delete-only change');
  assert.equal(events[1].text, 'Hello');
  assert.equal(events[1].lastEditor.id, 'u_bob', 'delete-only edit must attribute lastEditor to Bob');
});

// ---- 5. Account-host symlink refusal (noFollow) & host-pushed watch ---------

test('account-host enforces noFollow on read/write and pushes watch-change events', { timeout: 15000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-ahost-'));
  const regular = path.join(dir, 'doc.md');
  const secret = path.join(dir, 'secret.txt');
  const link = path.join(dir, 'evil-link.md');
  fs.writeFileSync(regular, 'original\n');
  fs.writeFileSync(secret, 'DO NOT TOUCH\n');
  fs.symlinkSync(secret, link);
  fs.mkdirSync(path.join(dir, '.git'), { recursive: true });

  const child = fork(path.join(ROOT, 'account-host.js'), [], {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const pending = new Map();
  const events = [];
  let nextId = 1;
  let readyResolve;
  const ready = new Promise(r => { readyResolve = r; });
  child.on('message', msg => {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'ready') { readyResolve(); return; }
    if (msg.type === 'watch-change') { events.push(msg); return; }
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.ok) p.resolve(msg.result);
    else p.reject(Object.assign(new Error((msg.error && msg.error.message) || 'failed'), { code: msg.error && msg.error.code }));
  });
  const call = (op, ...args) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    child.send({ id, op, args });
  });
  t.after(async () => {
    try { await call('watch.stop', dir); } catch {}
    try { child.send({ type: 'shutdown' }); } catch {}
    try { child.kill(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await ready;

  // Regular read with noFollow succeeds; symlink read with noFollow fails with ELOOP.
  const okRead = await call('read', regular, { noFollow: true });
  assert.equal(Buffer.from(okRead.data).toString('utf8'), 'original\n');
  await assert.rejects(() => call('read', link, { noFollow: true }), err => err.code === 'ELOOP');

  // Symlink write with noFollow refuses and leaves target untouched.
  await assert.rejects(() => call('write', link, 'PWNED\n', { noFollow: true }), err => err.code === 'ELOOP');
  assert.equal(fs.readFileSync(secret, 'utf8'), 'DO NOT TOUCH\n');

  // Host-pushed project file watcher detects normal file changes and ignores .git/.
  const wRes = await call('watch.start', dir);
  assert.equal(wRes.ok, true);
  fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.writeFileSync(regular, 'updated via disk\n');
  await until(() => events.some(e => e.type === 'watch-change' && e.rel === 'doc.md'), 5000, 'watch-change for doc.md');
  assert.equal(events.some(e => e.rel && e.rel.startsWith('.git')), false, '.git changes must be ignored');
  await call('watch.stop', dir);
});

// ---- 6. Key proxy hub-owned agentDir & delegated OAuth IPC ------------------

test('keyproxy uses hub-owned agentDir and resolves delegated OAuth credentials without touching hub disk', { timeout: 15000 }, async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-kp-'));
  const hubAgent = path.join(tmp, 'hub-agent');
  fs.mkdirSync(hubAgent, { recursive: true });
  fs.writeFileSync(path.join(hubAgent, 'auth.json'), JSON.stringify({
    openai: { type: 'api_key', key: 'sk-hub-api-key' },
  }));

  // Local mock upstream provider to verify the proxy injects the delegated token.
  let seenAuth = null;
  const upstream = http.createServer((req, res) => {
    seenAuth = req.headers.authorization || req.headers['x-api-key'] || null;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  const upPort = upstream.address().port;

  let resolveCalls = 0;
  const kp = createKeyProxy({
    agentDir: hubAgent,
    unprivilegedHub: true,
    listDelegatedProviders: async () => [{
      id: 'delegated-co',
      api: 'openai-completions',
      baseUrl: `http://127.0.0.1:${upPort}/v1`,
      models: [{ id: 'del-model', name: 'Delegated Model', api: 'openai-completions', reasoning: false, contextWindow: 8192, maxTokens: 1024, input: ['text'] }],
    }],
    resolveDelegatedCredential: async provider => {
      resolveCalls++;
      if (provider !== 'delegated-co') return null;
      return { key: 'short-lived-access-token-xyz', baseUrl: `http://127.0.0.1:${upPort}/v1`, api: 'openai-completions' };
    },
    log: () => {},
  });
  t.after(() => {
    kp.stop();
    try { upstream.closeAllConnections(); } catch {}
    upstream.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const proxyUrl = await kp.url();
  const list = await kp.providers();
  assert.ok(list.some(p => p.id === 'delegated-co'), 'delegated provider listed: ' + JSON.stringify(list.map(p => p.id)));

  // Issue a real request through the key proxy using a granted guest token.
  const tok = 'test-guest-token-' + process.pid;
  await kp.grant(tok, { guest: 'guest-1', providers: ['delegated-co'] });
  const r = await fetch(`${proxyUrl}/delegated-co/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok },
    body: JSON.stringify({ model: 'del-model', messages: [] }),
  });
  assert.equal(r.status, 200);
  assert.equal(seenAuth, 'Bearer short-lived-access-token-xyz');
  assert.ok(resolveCalls >= 1);

  // Hub's own auth.json was never polluted with the delegated token.
  assert.doesNotMatch(fs.readFileSync(path.join(hubAgent, 'auth.json'), 'utf8'), /short-lived-access-token-xyz/);
});

// ---- 7. E2E Unprivileged Hub server with chmod 0500 empty HOME --------------

test('unprivileged-hub server isolates all state under CHATTERING_HUB_DIR, never touches $HOME, and fails closed for unlinked owner', { timeout: 30000 }, async t => {
  const baseTmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-unpriv-e2e-')));
  const readonlyHome = path.join(baseTmp, 'empty-home');
  const hubDir = path.join(baseTmp, 'hub');
  const victimDir = path.join(baseTmp, 'victim-project');
  fs.mkdirSync(readonlyHome, { recursive: true });
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(victimDir, { recursive: true });
  const victimSecret = path.join(victimDir, 'secret.md');
  fs.writeFileSync(victimSecret, 'TOP SECRET USER FILE\n');
  // Lock down $HOME read-only so any write to $HOME fails at the OS kernel level!
  fs.chmodSync(readonlyHome, 0o500);

  const port = await freePort();
  const token = 'unpriv-tok-' + process.pid;
  let log = '';
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: cleanChildEnv({
      HOME: readonlyHome,
      PORT: String(port),
      CHATTERING_TOKEN: token,
      CHATTERING_UNPRIVILEGED_HUB: '1',
      CHATTERING_HUB_DIR: hubDir,
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', b => { log += b; });
  child.stderr.on('data', b => { log += b; });
  t.after(async () => {
    try { fs.chmodSync(readonlyHome, 0o700); } catch {}
    await stopAndRemove(child, baseTmp);
  });

  const base = 'http://127.0.0.1:' + port;
  const wsBase = 'ws://127.0.0.1:' + port;
  const ownerAuth = { Authorization: 'Bearer ' + token };
  await until(async () => {
    try { return (await fetch(base + '/api/settings', { headers: ownerAuth })).ok; } catch { return false; }
  }, 20000, 'unprivileged hub server\n' + log.slice(-2000));

  // 1. $HOME is completely untouched; all hub state lives inside hubDir.
  assert.deepEqual(fs.readdirSync(readonlyHome), [], 'unprivileged hub must create zero files in $HOME');
  assert.ok(fs.existsSync(path.join(hubDir, 'cache')));
  assert.ok(fs.existsSync(path.join(hubDir, 'notes')));

  // 2. Settings advertise unprivileged mode locked by env, and PUT cannot relax it
  //    (and persists settings.json strictly inside hubDir/config).
  const settings = await (await fetch(base + '/api/settings', { headers: ownerAuth })).json();
  assert.equal(settings.hubMode, 'unprivileged');
  assert.equal(settings.unprivilegedHubLocked, true);
  assert.equal(settings.settings.unprivilegedHub, true);
  assert.equal(settings.path, path.join(hubDir, 'config', 'settings.json'));
  const putRes = await fetch(base + '/api/settings', {
    method: 'PUT',
    headers: { ...ownerAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...settings.settings, unprivilegedHub: false }),
  });
  assert.equal(putRes.status, 200);
  const afterPut = await putRes.json();
  assert.equal(afterPut.settings.unprivilegedHub, true, 'CHATTERING_UNPRIVILEGED_HUB=1 cannot be relaxed via API');
  assert.ok(fs.existsSync(path.join(hubDir, 'config', 'settings.json')));
  assert.deepEqual(fs.readdirSync(readonlyHome), [], '$HOME still untouched after PUT /api/settings');

  // 2b. Hub credential store is decoupled from $HOME: adding an AI server stores under hubDir/config/pi-agent.
  const model = await fakeOpenAI({ reply: 'ok' });
  t.after(() => model.close());
  const aiAdd = await fetch(base + '/api/ai/server', {
    method: 'POST',
    headers: { ...ownerAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ baseUrl: model.baseUrl, name: 'local-test' }),
  });
  assert.equal(aiAdd.status, 200, 'admin can configure hub-owned AI provider: ' + await aiAdd.text());
  assert.ok(fs.existsSync(path.join(hubDir, 'config', 'pi-agent', 'models.json')), 'AI models stored inside hubDir/config/pi-agent');
  assert.deepEqual(fs.readdirSync(readonlyHome), [], '$HOME still untouched after configuring AI provider');

  // 3. Hub readiness probe responds 200 to owner and 403 to member.
  const hubStatus = await (await fetch(base + '/api/accounts/hub-status', { headers: ownerAuth })).json();
  assert.equal(hubStatus.mode, 'unprivileged');
  assert.ok(Array.isArray(hubStatus.checks) && hubStatus.checks.length >= 6);
  assert.ok(hubStatus.checks.some(c => c.id === 'personal-sources' && c.ok === true));

  const added = await (await fetch(base + '/api/users/add', {
    method: 'POST',
    headers: { ...ownerAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Bob' }),
  })).json();
  const bobIn = await fetch(base + '/?token=' + encodeURIComponent(new URL(added.inviteLink).searchParams.get('token')), { redirect: 'manual' });
  const bobCookie = (bobIn.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(bobCookie);
  assert.equal((await fetch(base + '/api/accounts/hub-status', { headers: { Cookie: bobCookie } })).status, 403);

  // 4. Fail-closed isolation: unlinked owner CANNOT read/save/list/collab user files or desktop routes.
  const rRead = await fetch(base + '/api/file/read?path=' + encodeURIComponent(victimSecret), { headers: ownerAuth });
  assert.equal(rRead.status, 403, 'unlinked owner must be refused /api/file/read');

  const rSave = await fetch(base + '/api/file/save', {
    method: 'POST',
    headers: { ...ownerAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: victimSecret, text: 'OVERWRITTEN\n' }),
  });
  assert.equal(rSave.status, 403, 'unlinked owner must be refused /api/file/save');
  assert.equal(fs.readFileSync(victimSecret, 'utf8'), 'TOP SECRET USER FILE\n');

  const rDirs = await fetch(base + '/api/fs/dirs?path=' + encodeURIComponent(victimDir), { headers: ownerAuth });
  assert.equal(rDirs.status, 403, 'unlinked owner must be refused /api/fs/dirs');

  const rDesktop = await fetch(base + '/api/path/action', {
    method: 'POST',
    headers: { ...ownerAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: victimSecret, action: 'reveal' }),
  });
  assert.equal(rDesktop.status, 403, 'desktop route must be refused in unprivileged-hub mode');

  // Collab upgrade to victim file is refused (403).
  await assert.rejects(() => connectCollab(wsBase + '/api/collab/' + encodeURIComponent('file:' + victimSecret), ownerAuth).open);

  // 5. CLI hub-status diagnostic runs cleanly and emits valid JSON.
  const cli = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'hub-status.js'), '--json'], {
    env: cleanChildEnv({ HOME: readonlyHome, CHATTERING_UNPRIVILEGED_HUB: '1', CHATTERING_HUB_DIR: hubDir }),
    encoding: 'utf8',
  });
  assert.ok([0, 1].includes(cli.status), 'cli exited with unexpected status ' + cli.status + ': ' + cli.stderr);
  const cliJson = JSON.parse(cli.stdout);
  assert.equal(cliJson.mode, 'unprivileged');
  assert.ok(Array.isArray(cliJson.checks));
});

// ---- 7b. Multi-user live Yjs collab E2E: symlink refusal, viewer handoff, delete-only save ----

test('multi-user collab E2E: two users collaborate live, delete-only edit persists, active viewer io survives disconnect, and symlinks are refused', { timeout: 30000 }, async t => {
  const baseTmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-multi-collab-')));
  const proj = path.join(baseTmp, 'Projects', 'team-doc');
  fs.mkdirSync(proj, { recursive: true });
  const doc = path.join(proj, 'spec.md');
  const outside = path.join(baseTmp, 'outside-secret.md');
  const escapeLink = path.join(proj, 'escape.md');
  fs.writeFileSync(doc, 'Alpha\nBeta\n');
  fs.writeFileSync(outside, 'OUTSIDE SECRET\n');
  fs.symlinkSync(outside, escapeLink);
  const agentDir = path.join(baseTmp, '.pi', 'agent');
  const sessDir = path.join(agentDir, 'sessions', 'fixture');
  fs.mkdirSync(sessDir, { recursive: true });
  fs.writeFileSync(path.join(sessDir, 'team.jsonl'), [
    { type: 'session', version: 3, id: 'team-1', cwd: proj },
    { type: 'message', id: 'u1', timestamp: '2026-12-01T12:00:00Z', message: { role: 'user', content: [{ type: 'text', text: 'fixture' }] } },
  ].map(JSON.stringify).join('\n') + '\n');

  const port = await freePort();
  const token = 'mc-tok-' + process.pid;
  let log = '';
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: cleanChildEnv({
      HOME: baseTmp,
      PORT: String(port),
      CHATTERING_TOKEN: token,
      CHATTERING_HUB_DIR: path.join(baseTmp, 'hub'),
      PI_CODING_AGENT_DIR: agentDir,
      PI_AGENT_DIR: agentDir,
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', b => { log += b; });
  child.stderr.on('data', b => { log += b; });
  t.after(() => stopAndRemove(child, baseTmp));

  const base = 'http://127.0.0.1:' + port;
  const wsBase = 'ws://127.0.0.1:' + port;
  const ownerAuth = { Authorization: 'Bearer ' + token };
  await until(async () => {
    try {
      const r = await fetch(base + '/api/sessions', { headers: ownerAuth });
      if (!r.ok) return false;
      const list = await r.json();
      return Array.isArray(list) && list.some(s => s.cwd === proj);
    } catch { return false; }
  }, 20000, 'multi-collab server indexed project\n' + log.slice(-2000));

  // Add a second member (Bob).

  const added = await (await fetch(base + '/api/users/add', {
    method: 'POST',
    headers: { ...ownerAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Bob' }),
  })).json();
  const bobIn = await fetch(base + '/?token=' + encodeURIComponent(new URL(added.inviteLink).searchParams.get('token')), { redirect: 'manual' });
  const bobCookie = (bobIn.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(bobCookie);

  // Symlink inside the project pointing outside is REFUSED (403) on collab upgrade.
  await assert.rejects(() => connectCollab(wsBase + '/api/collab/' + encodeURIComponent('file:' + escapeLink), ownerAuth).open);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'OUTSIDE SECRET\n');

  // Owner opens via canonical path; Bob opens via non-normalized path (`./spec.md`) -> both join SAME canonical room!
  const ownerClient = connectCollab(wsBase + '/api/collab/' + encodeURIComponent('file:' + doc), ownerAuth);
  const bobClient = connectCollab(wsBase + '/api/collab/' + encodeURIComponent('file:' + path.join(proj, '.', 'spec.md')), { Cookie: bobCookie });
  t.after(() => { ownerClient.close(); bobClient.close(); });
  await Promise.all([ownerClient.open, bobClient.open]);
  await until(() => ownerClient.synced() && bobClient.synced(), 8000, 'owner & bob synced');
  assert.equal(ownerClient.text(), 'Alpha\nBeta\n');
  assert.equal(bobClient.text(), 'Alpha\nBeta\n');

  // Owner inserts -> Bob sees live -> disk saved.
  ownerClient.insert(ownerClient.text().length, 'Gamma\n');
  await until(() => bobClient.text() === 'Alpha\nBeta\nGamma\n', 5000, 'bob sees owner insert');
  await until(() => fs.readFileSync(doc, 'utf8') === 'Alpha\nBeta\nGamma\n', 8000, 'disk saved after insert');

  // Owner disconnects; Bob stays connected (watchCollabFile transfers polling to Bob's active viewer io!).
  ownerClient.close();

  // Bob performs a DELETE-ONLY edit -> persists to disk!
  bobClient.del(0, 6); // removes "Alpha\n"
  await until(() => fs.readFileSync(doc, 'utf8') === 'Beta\nGamma\n', 8000, 'disk saved after bob delete-only edit');

  // External disk write still reaches Bob even after first joiner (Owner) left!
  fs.writeFileSync(doc, 'Beta\nGamma\nExternal\n');
  await until(() => bobClient.text() === 'Beta\nGamma\nExternal\n', 8000, 'bob receives external edit after owner left');
});

// ---- 8. Real second-account E2E: unprivileged hub + live Yjs collab ---------

const TEST_ACCOUNT = 'chattering-test';
const sudo = accounts.findSudo();
const mediator = accounts.findMediator();
const asTest = cmd => spawnSync(sudo, ['-n', '-u', TEST_ACCOUNT, '--', mediator, '/', '--', 'sh', '-c', cmd], { encoding: 'utf8' });
function worldNode() {
  if (process.execPath.startsWith('/nix/store/')) return process.execPath;
  try {
    const out = execFileSync('nix', ['eval', '--raw', 'nixpkgs#nodejs_22.outPath'], { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    const n = path.join(out, 'bin', 'node');
    if (fs.existsSync(n)) return n;
  } catch {}
  return null;
}
function realAccountSkipReason() {
  if (process.platform !== 'linux') return 'Linux only';
  if (!sudo || !mediator) return 'no sudo or chattering-as installed';
  if (asTest('true').status !== 0) return 'cannot run as ' + TEST_ACCOUNT;
  try { fs.accessSync(path.join(accounts.DEFAULT_PEOPLE_DIR, TEST_ACCOUNT), fs.constants.R_OK | fs.constants.X_OK); }
  catch { return accounts.DEFAULT_PEOPLE_DIR + '/' + TEST_ACCOUNT + ' not accessible'; }
  if (!worldNode()) return 'no world-executable node in /nix/store';
  return null;
}
const realAccountSkip = realAccountSkipReason();

test('real second-account E2E: unprivileged hub serves isolated file read/save, multiplayer Yjs collab (insert, delete-only, disk sync), and symlink refusal strictly via chattering-test actor', {
  skip: realAccountSkip,
  timeout: 60000,
}, async t => {
  const node = worldNode();
  const tag = 'unpriv-collab-' + process.pid + '-' + Date.now().toString(36);
  const baseTmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-unpriv-acct-')));
  fs.chmodSync(baseTmp, 0o755);
  const readonlyHome = path.join(baseTmp, 'empty-home');
  const hubDir = path.join(baseTmp, 'hub');
  const runtimeDir = path.join(baseTmp, 'runtime');
  fs.mkdirSync(readonlyHome, { recursive: true });
  fs.mkdirSync(hubDir, { recursive: true });
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.chmodSync(readonlyHome, 0o500);
  fs.chmodSync(runtimeDir, 0o755);

  // Create a 0700 private project inside /home/chattering-test — physically unreadable by hub!
  const proj = path.join('/home', TEST_ACCOUNT, 'Projects', tag);
  const doc = path.join(proj, 'shared.md');
  const target = path.join(proj, 'private.txt');
  const symlink = path.join(proj, 'escape.md');
  assert.equal(asTest(`mkdir -p '${proj}' && chmod 700 '${proj}' && printf 'Line 1\\nLine 2\\n' > '${doc}' && printf 'SECRET\\n' > '${target}' && ln -s '${target}' '${symlink}'`).status, 0);
  // Prove the hub process (test runner UID) genuinely cannot access the file directly!
  assert.throws(() => fs.readFileSync(doc, 'utf8'), { code: 'EACCES' });

  const port = await freePort();
  const token = 'unpriv-acct-tok-' + process.pid;
  let log = '';
  const child = spawn(node, ['server.js'], {
    cwd: ROOT,
    env: cleanChildEnv({
      HOME: readonlyHome,
      PORT: String(port),
      CHATTERING_TOKEN: token,
      CHATTERING_NODE: node,
      CHATTERING_UNPRIVILEGED_HUB: '1',
      CHATTERING_HUB_DIR: hubDir,
      CHATTERING_PEOPLE_DIR: accounts.DEFAULT_PEOPLE_DIR,
      CHATTERING_RUNTIME_DIR: runtimeDir,
    }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', b => { log += b; });
  child.stderr.on('data', b => { log += b; });
  t.after(async () => {
    try { fs.chmodSync(readonlyHome, 0o700); } catch {}
    await stopAndRemove(child, baseTmp);
    asTest(`rm -rf '${proj}'`);
  });

  const base = 'http://127.0.0.1:' + port;
  const wsBase = 'ws://127.0.0.1:' + port;
  const ownerAuth = { Authorization: 'Bearer ' + token };
  await until(async () => {
    try { return (await fetch(base + '/api/settings', { headers: ownerAuth })).ok; } catch { return false; }
  }, 25000, 'unprivileged hub server\n' + log.slice(-2000));

  // Link the owner user themselves to chattering-test (proving owner runs via actor in unprivileged mode!).
  const settings = await (await fetch(base + '/api/settings', { headers: ownerAuth })).json();
  const ownerId = settings.me.id;
  const linked = await (await fetch(base + '/api/users/account', {
    method: 'POST',
    headers: { ...ownerAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: ownerId, account: TEST_ACCOUNT, models: 'own' }),
  })).json();
  assert.equal(linked.account && linked.account.status, 'ready', 'owner linked: ' + JSON.stringify(linked) + '\n' + log.slice(-2000));

  // Adopt the private project folder as the owner (runs mkdir/stat through chattering-test actor!).
  const adopted = await (await fetch(base + '/api/project/create', {
    method: 'POST',
    headers: { ...ownerAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ operation: 'add', path: proj }),
  })).json();
  assert.equal(adopted.ok, true, 'adopt project: ' + JSON.stringify(adopted));

  // Read file via /api/file/read (succeeds strictly via chattering-test's host).
  const readRes = await (await fetch(base + '/api/file/read?path=' + encodeURIComponent(doc), { headers: ownerAuth })).json();
  assert.equal(readRes.text, 'Line 1\nLine 2\n');

  // Symlink inside the project is REFUSED by collabUpgrade (zero confused-deputy symlink risk).
  await assert.rejects(() => connectCollab(wsBase + '/api/collab/' + encodeURIComponent('file:' + symlink), ownerAuth).open);

  // Two live Yjs clients open the same file inside /home/chattering-test (0700).
  const c1 = connectCollab(wsBase + '/api/collab/' + encodeURIComponent('file:' + doc), ownerAuth);
  const c2 = connectCollab(wsBase + '/api/collab/' + encodeURIComponent('file:' + doc), ownerAuth);
  t.after(() => { c1.close(); c2.close(); });
  await Promise.all([c1.open, c2.open]);
  await until(() => c1.synced() && c2.synced(), 8000, 'both collab clients synced');
  assert.equal(c1.text(), 'Line 1\nLine 2\n');
  assert.equal(c2.text(), 'Line 1\nLine 2\n');

  // Client 1 inserts -> Client 2 receives live -> disk file updated as chattering-test!
  c1.insert(c1.text().length, 'Line 3\n');
  await until(() => c2.text() === 'Line 1\nLine 2\nLine 3\n', 5000, 'c2 sees c1 insert');
  await until(() => asTest(`cat '${doc}'`).stdout === 'Line 1\nLine 2\nLine 3\n', 8000, 'disk reflects insert');

  // Close client 1 so ONLY client 2 remains (proves watchCollabFile transfers active viewer io!).
  c1.close();

  // Client 2 performs a DELETE-ONLY edit -> disk reflects deletion via chattering-test actor!
  c2.del(0, 7); // remove "Line 1\n"
  assert.equal(c2.text(), 'Line 2\nLine 3\n');
  await until(() => asTest(`cat '${doc}'`).stdout === 'Line 2\nLine 3\n', 8000, 'disk reflects delete-only edit');

  // Outside edit by chattering-test reaches Client 2 via watchCollabFile polling through c2's actor io!
  assert.equal(asTest(`printf 'Line 2\\nLine 3\\nExternal\\n' > '${doc}'`).status, 0);
  await until(() => c2.text() === 'Line 2\nLine 3\nExternal\n', 8000, 'c2 receives outside edit via actor poll');

  // $HOME still completely untouched!
  assert.deepEqual(fs.readdirSync(readonlyHome), []);
});
