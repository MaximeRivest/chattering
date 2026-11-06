'use strict';
// Running apps shared by link (design/92 "Running apps", app-proxy.js): the
// rules of the record, the checks before one is made, then a real app behind
// the real gate: nothing reaches it before the link is proved; then it gets
// every request as a reverse proxy should pass it (streamed both ways,
// ranges, server-sent events, WebSockets, Host kept, the visitor's own words
// about who they are dropped), and stops at once when turned off. Then the
// same through Chattering itself, across a restart.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const http = require('node:http');
const https = require('node:https');
const tls = require('node:tls');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { ShareStore, createShareGate } = require('../shares.js');
const { createLinkGate } = require('../publication-gate.js');
const appProxy = require('../app-proxy.js');
const { acceptWebSocket, refuseUpgrade } = require('../wsserver.js');
const authGuard = require('../authguard.js');
const { createSiteHome } = require('../site-home.js');
const { createRelay } = require('../anywhere/relay.js');
const { createSite } = require('../anywhere/site.js');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = async () => { const s = net.createServer(); await new Promise(r => s.listen(0, '127.0.0.1', r)); const p = s.address().port; await new Promise(r => s.close(r)); return p; };
const until = async (fn, label, ms = 10000) => { const t = Date.now(); while (!(await fn())) { if (Date.now() - t > ms) throw new Error('timeout: ' + label); await sleep(25); } };
const listen = server => new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port)));

// One request; the whole answer.
function req(port, host, p, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const q = http.request({ host: '127.0.0.1', port, method, path: p, headers: { host, ...headers }, agent: false }, r => {
      const chunks = []; r.on('data', c => chunks.push(c)); r.on('end', () => resolve({ status: r.statusCode, headers: r.headers, body: Buffer.concat(chunks) }));
      r.on('error', reject);
    });
    q.on('error', reject);
    q.end(body);
  });
}

// The app being shared: what it was asked, and what it answers.
async function fakeApp() {
  const seen = [];
  const video = crypto.randomBytes(1024 * 1024);
  const state = { sseOpen: 0, sseClosed: 0, uploads: [] };
  const server = http.createServer((q, r) => {
    const u = new URL(q.url, 'http://x');
    seen.push({ method: q.method, url: q.url, headers: q.headers });
    if (u.pathname === '/echo') { r.writeHead(200, { 'content-type': 'application/json', 'content-security-policy': "default-src 'self' app-own", 'x-robots-tag': 'all' }); return r.end(JSON.stringify({ method: q.method, url: q.url, headers: q.headers })); }
    // Each chunk back as it comes: proof that neither side is held whole.
    if (u.pathname === '/duplex') { r.writeHead(200, { 'content-type': 'application/octet-stream' }); r.flushHeaders(); q.on('data', c => r.write(c)); q.on('end', () => r.end()); return; }
    if (u.pathname === '/upload') {
      let n = 0; const h = crypto.createHash('sha256');
      q.on('data', c => { n += c.length; h.update(c); });
      q.on('end', () => { state.uploads.push(n); r.end(JSON.stringify({ n, sha: h.digest('hex') })); });
      q.on('close', () => { if (!q.complete) state.uploads.push(-n); });
      return;
    }
    if (u.pathname === '/sse') {
      state.sseOpen++;
      r.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      r.write('data: first\n\n');
      const t = setTimeout(() => { r.write('data: second\n\n'); r.end(); }, Number(u.searchParams.get('quiet') || 0));
      q.on('close', () => { clearTimeout(t); state.sseClosed++; });
      return;
    }
    if (u.pathname === '/video') {
      const m = /^bytes=(\d+)-(\d*)$/.exec(q.headers.range || '');
      if (!m) { r.writeHead(200, { 'content-type': 'video/mp4', 'content-length': video.length, 'accept-ranges': 'bytes' }); return r.end(video); }
      const a = Number(m[1]), b = m[2] ? Number(m[2]) : video.length - 1;
      r.writeHead(206, { 'content-type': 'video/mp4', 'content-range': `bytes ${a}-${b}/${video.length}`, 'content-length': b - a + 1, 'accept-ranges': 'bytes' });
      return r.end(video.subarray(a, b + 1));
    }
    if (u.pathname === '/cookies') {
      r.writeHead(200, { 'set-cookie': ['a=1; Domain=maxime.rockfrog.site; Path=/; HttpOnly', 'b=2; Path=/; domain=.rockfrog.site; Secure', '__Host-chattering_pub=evil; Path=/; Secure', 'chattering_abcd=x; Path=/'] });
      return r.end('ok');
    }
    if (u.pathname === '/redirect') { r.writeHead(302, { location: 'http://127.0.0.1:' + state.port + '/landed?x=1' }); return r.end(); }
    r.writeHead(404); r.end('app 404');
  });
  server.on('upgrade', (q, socket, head) => {
    seen.push({ method: 'UPGRADE', url: q.url, headers: q.headers });
    const conn = acceptWebSocket(q, socket, head);
    if (conn) conn.on('message', d => conn.send('echo:' + d));
  });
  const sockets = new Set();
  server.on('connection', s => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  state.port = await listen(server);
  return { server, seen, video, state, port: state.port, last: () => seen[seen.length - 1], close: () => new Promise(r => { for (const s of sockets) s.destroy(); server.close(() => r()); }) };
}

// The gate as the server builds it, around a store in a folder of its own.
function gateFor(dir, opts = {}) {
  const store = new ShareStore({ file: path.join(dir, 'shares.json'), keyFile: path.join(dir, 'key') });
  const limiter = authGuard.createLimiter();
  const clientAddress = q => q.socket.visitorIp || authGuard.clientAddress(q);
  const link = createLinkGate({ store, limiter, isSecure: q => !!q.socket.encrypted, clientAddress });
  let clock = 0;
  const appGate = appProxy.createAppGate({
    store, link, isSecure: q => !!q.socket.encrypted, clientAddress, refuseUpgrade, log: () => {},
    resolve: async s => { if (opts.gone && opts.gone.has(s.id)) throw Object.assign(new Error('gone'), { status: 410 }); return { owner: { name: 'Max' } }; },
    uid: () => (typeof process.getuid === 'function' ? process.getuid() : null),
    listeners: (port, host) => (opts.foreign && opts.foreign.has(port) ? [{ uid: 99999, inode: '1' }] : appProxy.listenersOn(port, host)),
    now: () => Date.now() + clock,
  });
  const ofHost = h => {
    const m = /^([a-z0-9-]+)\.pub\.localhost(:\d+)?$/.exec(String(h || '').toLowerCase());
    if (!m) return null;
    const share = store.list(s => (s.kind === 'app' || s.kind === 'publication') && s.slug === m[1] && !!store.active(s.id))[0];
    return share ? { share } : { missing: true };
  };
  const shareGate = createShareGate({ store, limiter, clientAddress, isSecure: () => false, refuseUpgrade, acceptWebSocket, log: () => {}, publicationOfHost: ofHost, appGate, publicationGate: { handle: async () => {} } });
  return { store, appGate, shareGate, ofHost, skip: ms => { clock += ms; } };
}
function frontFor(shareGate) {
  const server = http.createServer((q, r) => shareGate.handle(q, r).then(done => { if (!done) { r.writeHead(404); r.end('front 404'); } }));
  server.on('upgrade', (q, s, h) => shareGate.upgrade(q, s, h).then(done => { if (!done) refuseUpgrade(s, 404, 'Not Found'); }));
  return server;
}
async function openLink(port, host, store, share) {
  const r = await req(port, host, '/_chattering/open', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ secret: store.secretOf(share) }) });
  assert.equal(r.status, 200, r.body.toString());
  return String(r.headers['set-cookie']).split(';')[0];
}
// A WebSocket client on a raw socket: it says exactly the Host and Origin a
// browser on that address would (Node's own client replaces Host).
function wsOpen(port, headers, connect = () => net.connect(port, '127.0.0.1')) {
  const got = [], state = { closed: null, status: null };
  const sock = connect();
  let buf = Buffer.alloc(0), open = false;
  const ready = new Promise((resolve, reject) => {
    sock.once(sock instanceof tls.TLSSocket ? 'secureConnect' : 'connect', () => {
      const lines = ['GET /ws HTTP/1.1', 'Upgrade: websocket', 'Connection: Upgrade', 'Sec-WebSocket-Version: 13', 'Sec-WebSocket-Key: ' + crypto.randomBytes(16).toString('base64'), ...Object.entries(headers).map(([k, v]) => k + ': ' + v)];
      sock.write(lines.join('\r\n') + '\r\n\r\n');
    });
    sock.on('data', d => {
      buf = Buffer.concat([buf, d]);
      if (!open) {
        const end = buf.indexOf('\r\n\r\n');
        if (end < 0) return;
        state.status = Number(/^HTTP\/1\.1 (\d+)/.exec(buf.subarray(0, end).toString())?.[1]);
        buf = buf.subarray(end + 4);
        if (state.status !== 101) return reject(new Error('ws refused: ' + state.status));
        open = true; resolve();
      }
      while (buf.length >= 2 && buf.length >= 2 + (buf[1] & 0x7f)) { got.push(buf.subarray(2, 2 + (buf[1] & 0x7f)).toString()); buf = buf.subarray(2 + (buf[1] & 0x7f)); }
    });
    sock.on('close', () => { state.closed = true; reject(new Error('ws refused: closed')); });
    sock.on('error', () => {});
  });
  const send = text => { const p = Buffer.from(text), mask = crypto.randomBytes(4); sock.write(Buffer.concat([Buffer.from([0x81, 0x80 | p.length]), mask, Buffer.from(p.map((b, i) => b ^ mask[i % 4]))])); };
  return { got, state, ready, send };
}

test('the record: loopback ports only, plain names, a header of the app\u2019s own, a start page of the app', () => {
  assert.deepEqual(appProxy.parseTarget(3080), { host: '127.0.0.1', port: 3080 });
  assert.deepEqual(appProxy.parseTarget('localhost:7480'), { host: '127.0.0.1', port: 7480 });
  assert.deepEqual(appProxy.parseTarget('[::1]:7480'), { host: '::1', port: 7480 });
  assert.deepEqual(appProxy.parseTarget({ host: '::1', port: 9 }), { host: '::1', port: 9 });
  for (const bad of ['10.0.0.5:80', 'example.com:80', '192.168.2.24:3080', '0.0.0.0:3080', { host: 'lambda', port: 80 }, 'http://evil.test:80'])
    assert.throws(() => appProxy.parseTarget(bad), /Only an app on this computer/, JSON.stringify(bad));
  for (const bad of ['0', '65536', 'abc', '', null, '3080/x']) assert.throws(() => appProxy.parseTarget(bad), /port/, String(bad));
  assert.equal(appProxy.cleanForName('  megan '), 'megan');
  assert.equal(appProxy.cleanForName('megan@bigspin.ai'), 'megan@bigspin.ai');
  assert.equal(appProxy.cleanForName(''), null);
  assert.throws(() => appProxy.cleanForName('megan\r\nX-Evil: 1'), /letters/);
  assert.throws(() => appProxy.cleanForName('Mégan'), /letters/, 'it travels in a header: plain characters only');
  assert.equal(appProxy.cleanIdentityHeader('X-Quiver-User'), 'X-Quiver-User');
  for (const bad of ['Host', 'Cookie', 'X-Forwarded-For', 'Tailscale-User-Login', 'X-Chattering-Fingerprint', 'Authorization', 'X Bad', 'Content-Length'])
    assert.throws(() => appProxy.cleanIdentityHeader(bad), /app.s own/, bad);
  assert.equal(appProxy.cleanStartPath(''), '/');
  assert.equal(appProxy.cleanStartPath('/poser?x=1'), '/poser?x=1');
  for (const bad of ['poser', '//evil.test/', '/_chattering/open', '/a b', '/x#k=1']) assert.throws(() => appProxy.cleanStartPath(bad), /path of the app/, bad);
  assert.equal(appProxy.cleanUploadMb(undefined), 25);
  assert.throws(() => appProxy.cleanUploadMb(0), /megabytes/);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-share-store-'));
  try {
    const store = new ShareStore({ file: path.join(dir, 's.json'), keyFile: path.join(dir, 'k') });
    const s = store.create({ kind: 'app', createdBy: 'u_me', title: 'Poser', app: { slug: 'poser', target: { host: '127.0.0.1', port: 3080 }, forName: 'megan', identityHeader: 'X-Quiver-User', startPath: '/poser' } });
    assert.equal(s.kind, 'app'); assert.equal(s.access, 'link'); assert.equal(s.maxUploadMb, 25); assert.equal(s.startPath, '/poser');
    assert.throws(() => store.create({ kind: 'app', createdBy: 'u_me', app: { slug: 'poser', target: 3081 } }), /already the address/);
    assert.throws(() => store.create({ kind: 'publication', createdBy: 'u_me', publication: { type: 'site', slug: 'poser', root: 'a'.repeat(64) } }), /already the address/, 'publications and apps share the names');
    assert.throws(() => store.create({ kind: 'app', createdBy: 'u_me', app: { slug: 'quiver', target: '10.1.1.1:80' } }), /Only an app on this computer/);
    // Not whom it is for: a link stays one person's.
    store.change(s.id, { forName: 'maxime', target: { host: '127.0.0.1', port: 3090 } });
    assert.equal(store.get(s.id).forName, 'megan');
    assert.equal(store.get(s.id).target.port, 3090);
    store.noteOpen(store.get(s.id), { ip: '203.0.113.9', visitor: 'v1' });
    store.save();
    const again = new ShareStore({ file: path.join(dir, 's.json'), keyFile: path.join(dir, 'k') });
    assert.deepEqual(again.get(s.id).openLog.map(o => o.ip), ['203.0.113.9'], 'who opened it, kept across a restart');
    assert.equal(again.get(s.id).forName, 'megan');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('before a share is made: something answers, in HTTP, as the sharer, and it is not Chattering', async t => {
  const app = await fakeApp();
  const garbage = net.createServer(s => { s.on('data', () => { s.end('SSH-2.0-OpenSSH_9\r\n'); }); s.on('error', () => {}); });
  const gp = await listen(garbage);
  t.after(async () => { await app.close(); garbage.close(); });
  const me = typeof process.getuid === 'function' ? process.getuid() : null;
  // (The app runs in this test's own process: it is not taken for Chattering's here.)
  const notUs = () => new Set();
  const ok = await appProxy.checkTarget({ host: '127.0.0.1', port: app.port }, { uid: me, ownInodes: notUs });
  assert.deepEqual(ok.target, { host: '127.0.0.1', port: app.port });
  if (process.platform === 'linux') assert.equal(ok.ownerKnown, true, 'the account behind the port is read from the kernel');
  await assert.rejects(appProxy.checkTarget({ host: '127.0.0.1', port: await freePort() }, { uid: me }), /Nothing answers on port/);
  await assert.rejects(appProxy.checkTarget({ host: '127.0.0.1', port: gp }, { uid: me, ownInodes: notUs }), /does not answer like a web server/);
  for (const port of appProxy.CHATTERING_DEFAULT_PORTS) await assert.rejects(appProxy.checkTarget({ host: '127.0.0.1', port }, { uid: me }), /Chattering's own/, String(port));
  await assert.rejects(appProxy.checkTarget({ host: '127.0.0.1', port: app.port }, { uid: me, refusedPorts: new Set([app.port]), ownInodes: notUs }), /Chattering's own/);
  // A port this very process listens on, found by its socket (not a list).
  await assert.rejects(appProxy.checkTarget({ host: '127.0.0.1', port: app.port }, { uid: me, listeners: () => [{ uid: me, inode: '77' }], ownInodes: () => new Set(['77']) }), /Chattering's own/);
  await assert.rejects(appProxy.checkTarget({ host: '127.0.0.1', port: app.port }, { uid: me, listeners: () => [{ uid: 4242, inode: '78' }], ownInodes: () => new Set() }), /another account/);
  if (process.platform === 'linux') {
    const own = appProxy.ownSocketInodes();
    const mine = appProxy.listenersOn(app.port, '127.0.0.1');
    assert.ok(mine.length && mine.every(l => own.has(l.inode)), 'this test\u2019s own server is seen as this process\u2019s socket');
  }
});

test('headers: what the app is told and what the visitor gets', () => {
  const share = { identityHeader: 'X-Quiver-User', forName: 'megan', target: { host: '127.0.0.1', port: 7480 } };
  const fake = { headers: { connection: 'keep-alive, x-hop' }, headersDistinct: {
    host: ['evil.test'], 'x-forwarded-for': ['1.2.3.4'], 'x-forwarded-host': ['evil.test'], forwarded: ['for=1.2.3.4'], 'x-real-ip': ['1.2.3.4'],
    'tailscale-user-login': ['maxime@x'], 'x-chattering-fingerprint': ['x'], 'x-quiver-user': ['maxime'], connection: ['keep-alive, x-hop'], 'x-hop': ['1'],
    cookie: ['app=1; __Host-chattering_pub=SECRET; chattering_pub_abcd=SECRET2; chattering_1a2b3c4d=SIGNIN', 'other=2'], range: ['bytes=0-9'], 'proxy-authorization': ['x'] } };
  const h = appProxy.toApp(fake, share, { ip: '203.0.113.9', secure: true, host: 'quiver.maxime.rockfrog.site' });
  assert.equal(h.host, 'quiver.maxime.rockfrog.site');
  assert.equal(h['x-forwarded-for'], '203.0.113.9');
  assert.equal(h['x-forwarded-proto'], 'https');
  assert.equal(h['x-forwarded-host'], 'quiver.maxime.rockfrog.site');
  assert.equal(h['x-forwarded-port'], '443');
  assert.equal(h['x-quiver-user'], 'megan');
  assert.equal(h.cookie, 'app=1; other=2');
  assert.equal(h.range, 'bytes=0-9');
  for (const k of ['forwarded', 'x-real-ip', 'tailscale-user-login', 'x-chattering-fingerprint', 'connection', 'x-hop', 'proxy-authorization']) assert.equal(h[k], undefined, k);
  const anon = appProxy.toApp(fake, { ...share, forName: null }, { ip: '1', secure: false, host: 'q.pub.localhost:7435' });
  assert.equal(anon['x-quiver-user'], undefined, 'no name: no identity header at all, and never the visitor\u2019s');
  assert.equal(anon['x-forwarded-port'], '7435');
  const out = appProxy.toVisitor({ headers: {}, headersDistinct: { 'set-cookie': ['a=1; Domain=maxime.rockfrog.site; Path=/', '__Host-chattering_pub=x; Path=/'], 'content-security-policy': ["default-src 'self'"], 'strict-transport-security': ['max-age=1; includeSubDomains'], 'transfer-encoding': ['chunked'] } },
    share, { secure: true, host: 'q.maxime.rockfrog.site' });
  assert.deepEqual(out['set-cookie'], ['a=1; Path=/']);
  assert.equal(out['content-security-policy'], "default-src 'self'");
  assert.equal(out['strict-transport-security'], 'max-age=31536000');
  assert.equal(out['x-robots-tag'], 'noindex, nofollow');
  assert.equal(out['transfer-encoding'], undefined);
});

test('through the gate: nothing before the link; then the app as itself, streamed, until it is turned off', { timeout: 60000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-share-gate-'));
  const app = await fakeApp();
  const foreign = new Set();
  const g = gateFor(dir, { foreign });
  const front = frontFor(g.shareGate);
  const fp = await listen(front);
  t.after(async () => { front.closeAllConnections?.(); front.close(); if (app.server.listening) await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const share = g.store.create({ kind: 'app', createdBy: 'u_me', app: { slug: 'quiver', target: { host: '127.0.0.1', port: app.port }, forName: 'megan', identityHeader: 'X-Quiver-User' } });
  const host = 'quiver.pub.localhost:' + fp;
  const before = app.seen.length;

  // ---- without the link: the page that proves it, or 401, and nothing of the app
  let r = await req(fp, host, '/', { headers: { Accept: 'text/html' } });
  assert.equal(r.status, 200); assert.match(r.body.toString(), /Opening/);
  assert.equal((await req(fp, host, '/echo')).status, 401);
  assert.equal((await req(fp, host, '/upload', { method: 'POST', body: 'x' })).status, 401);
  assert.equal((await req(fp, host, '/echo', { headers: { Cookie: 'chattering_pub_' + share.id + '=forged.value' } })).status, 401);
  assert.equal((await req(fp, host, '/_chattering/open', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ secret: 'A'.repeat(22) }) })).status, 404);
  assert.equal((await req(fp, 'nothing.pub.localhost:' + fp, '/', { headers: { Accept: 'text/html' } })).status, 404);
  const wsNo = wsOpen(fp, { host, origin: 'http://' + host });
  await assert.rejects(wsNo.ready, /refused: 401/);
  assert.equal(app.seen.length, before, 'the app heard nothing before the link was proved');
  assert.ok(g.appGate.recent(share.id).some(q => q.status === 401 && /no link/.test(q.why)), 'turned-away requests are listed for the owner');

  // ---- with it
  const cookie = await openLink(fp, host, g.store, share);
  assert.equal(g.store.get(share.id).openLog.length, 1);
  assert.equal(g.store.get(share.id).openLog[0].ip, '127.0.0.1');
  r = await req(fp, host, '/echo?q=1', { headers: { Cookie: cookie + '; theirs=1', 'X-Quiver-User': 'maxime', 'X-Forwarded-For': '6.6.6.6', 'Tailscale-User-Login': 'maxime@tail', 'X-Chattering-Thing': '1', Forwarded: 'for=6.6.6.6' } });
  assert.equal(r.status, 200);
  const seen = JSON.parse(r.body).headers;
  assert.equal(seen.host, host, 'Host is the public name');
  assert.equal(seen['x-quiver-user'], 'megan', 'the name pinned to the link, never the one the visitor wrote');
  assert.equal(seen['x-forwarded-for'], '127.0.0.1');
  assert.equal(seen['x-forwarded-proto'], 'http');
  assert.equal(seen['x-forwarded-host'], host);
  assert.equal(seen.cookie, 'theirs=1', 'Chattering\u2019s cookie never reaches the app');
  for (const k of ['tailscale-user-login', 'x-chattering-thing', 'forwarded']) assert.equal(seen[k], undefined, k);
  assert.equal(JSON.parse(r.body).url, '/echo?q=1');
  assert.equal(r.headers['content-security-policy'], "default-src 'self' app-own", 'the app\u2019s own policy is left alone');
  assert.equal(r.headers['x-robots-tag'], 'noindex, nofollow');
  assert.equal(g.appGate.people(share.id), 1);
  // Reloaded without the #k= part: the session is the cookie.
  assert.equal((await req(fp, host, '/echo', { headers: { Cookie: cookie, Accept: 'text/html' } })).status, 200);
  // The gate's own paths are never the app's.
  assert.equal((await req(fp, host, '/_chattering/anything', { headers: { Cookie: cookie } })).status, 404);
  // Cookies for its own address only.
  r = await req(fp, host, '/cookies', { headers: { Cookie: cookie } });
  assert.deepEqual(r.headers['set-cookie'], ['a=1; Path=/; HttpOnly', 'b=2; Path=/; Secure']);
  // A redirect to the app's inside address goes to its public one.
  r = await req(fp, host, '/redirect', { headers: { Cookie: cookie } });
  assert.equal(r.headers.location, 'http://' + host + '/landed?x=1');

  // ---- ranges: a video seeks
  r = await req(fp, host, '/video', { headers: { Cookie: cookie, Range: 'bytes=1000-1999' } });
  assert.equal(r.status, 206);
  assert.equal(r.headers['content-range'], 'bytes 1000-1999/' + app.video.length);
  assert.ok(r.body.equals(app.video.subarray(1000, 2000)));
  r = await req(fp, host, '/video', { headers: { Cookie: cookie } });
  assert.ok(r.body.equals(app.video), 'the whole video, a megabyte, byte for byte');

  // ---- streamed both ways: each chunk comes back before the next is sent
  await new Promise((resolve, reject) => {
    const q = http.request({ host: '127.0.0.1', port: fp, method: 'POST', path: '/duplex', headers: { host, cookie, 'transfer-encoding': 'chunked' }, agent: false }, res => {
      const got = [];
      res.on('data', c => {
        got.push(String(c));
        if (got.join('') === 'one') q.write('two');
        else if (got.join('') === 'onetwo') q.end('three');
      });
      res.on('end', () => { try { assert.equal(got.join(''), 'onetwothree'); resolve(); } catch (e) { reject(e); } });
    });
    q.on('error', reject);
    q.write('one');
    setTimeout(() => reject(new Error('the body or the answer was held back')), 5000).unref();
  });
  // A large upload, streamed and counted.
  const big = crypto.randomBytes(5 * 1024 * 1024);
  r = await req(fp, host, '/upload', { method: 'POST', headers: { Cookie: cookie, 'Content-Length': big.length }, body: big });
  assert.equal(JSON.parse(r.body).sha, crypto.createHash('sha256').update(big).digest('hex'));

  // ---- the upload cap
  g.store.change(share.id, { maxUploadMb: 1 });
  r = await req(fp, host, '/upload', { method: 'POST', headers: { Cookie: cookie, 'Content-Length': 2 * 1048576 }, body: crypto.randomBytes(2 * 1048576) }).catch(e => ({ status: 'reset', e }));
  assert.equal(r.status, 413, 'declared too large: refused before the app hears it');
  const uploadsBefore = app.state.uploads.length;
  r = await new Promise(resolve => {
    const q = http.request({ host: '127.0.0.1', port: fp, method: 'POST', path: '/upload', headers: { host, cookie, 'transfer-encoding': 'chunked' }, agent: false }, res => { res.resume(); resolve({ status: res.statusCode }); });
    q.on('error', () => resolve({ status: 'reset' }));
    const chunk = Buffer.alloc(256 * 1024);
    let n = 0; const more = () => { if (n++ < 12 && !q.destroyed) { q.write(chunk); setTimeout(more, 5); } else q.end(); }; more();
  });
  assert.equal(r.status, 413, 'unannounced too large: stopped at the cap');
  await until(() => app.state.uploads.length > uploadsBefore, 'the app saw the upload end');
  assert.ok(app.state.uploads[app.state.uploads.length - 1] <= 0, 'the app never received the whole of it');
  g.store.change(share.id, { maxUploadMb: 25 });

  // ---- WebSockets: with the session and the page's own origin only
  const wsBad = wsOpen(fp, { host, origin: 'http://evil.test', cookie });
  await assert.rejects(wsBad.ready, /refused: 403/, 'another site\u2019s page cannot open it with the visitor\u2019s cookie');
  const ws = wsOpen(fp, { host, origin: 'http://' + host, cookie, 'x-quiver-user': 'maxime' });
  await ws.ready;
  ws.send('hello');
  await until(() => ws.got.includes('echo:hello'), 'the app\u2019s socket answers');
  assert.equal(app.last().headers['x-quiver-user'], 'megan');
  assert.equal(app.last().headers.host, host);
  assert.equal(app.last().headers.cookie, undefined);

  // ---- a server-sent event stream stays open, and its second event arrives
  const sse = await new Promise((resolve, reject) => {
    const q = http.request({ host: '127.0.0.1', port: fp, path: '/sse?quiet=60000', headers: { host, cookie, accept: 'text/event-stream' }, agent: false }, res => {
      const s = { res, text: '', ended: false };
      res.on('data', c => { s.text += c; });
      res.on('close', () => { s.ended = true; });
      resolve(s);
    });
    q.on('error', reject); q.end();
  });
  await until(() => sse.text.includes('first'), 'the first event, at once');
  assert.ok(g.shareGate.liveCount(share.id) >= 2, 'open things are counted');

  // ---- turned off: what is open closes within seconds; nothing new passes
  const t0 = Date.now();
  g.store.revoke(share.id);
  g.shareGate.closeShare(share.id, 'this link was turned off');
  await until(() => sse.ended && ws.state.closed, 'the stream and the socket close');
  assert.ok(Date.now() - t0 < 3000);
  await until(() => app.state.sseClosed >= 1, 'the app sees its stream end');
  assert.equal((await req(fp, host, '/echo', { headers: { Cookie: cookie } })).status, 404, 'the address answers nothing any more');

  // ---- a new link: the old one and its sessions end at once
  const s2 = g.store.create({ kind: 'app', createdBy: 'u_me', app: { slug: 'poser', target: { host: '127.0.0.1', port: app.port }, identityHeader: 'X-Quiver-User' } });
  const h2 = 'poser.pub.localhost:' + fp;
  const c2 = await openLink(fp, h2, g.store, s2);
  assert.equal((await req(fp, h2, '/echo', { headers: { Cookie: c2 } })).status, 200);
  assert.equal(JSON.parse((await req(fp, h2, '/echo', { headers: { Cookie: c2, 'X-Quiver-User': 'maxime' } })).body).headers['x-quiver-user'], undefined, 'a header but no name on the link: none is sent, and the visitor\u2019s is dropped');
  g.store.change(s2.id, { newSecret: true });
  g.shareGate.closeShare(s2.id);
  assert.equal((await req(fp, h2, '/echo', { headers: { Cookie: c2 } })).status, 401);
  const c3 = await openLink(fp, h2, g.store, g.store.get(s2.id));

  // ---- the app's port taken by another account's program: not reached
  foreign.add(app.port); g.skip(10000);
  r = await req(fp, h2, '/echo', { headers: { Cookie: c3, Accept: 'text/html' } });
  assert.equal(r.status, 502);
  foreign.delete(app.port); g.skip(10000);
  assert.equal((await req(fp, h2, '/echo', { headers: { Cookie: c3 } })).status, 200);

  // ---- the app not running: a calm page, nothing of Chattering's insides
  await app.close();
  r = await req(fp, h2, '/', { headers: { Cookie: c3, Accept: 'text/html' } });
  assert.equal(r.status, 502);
  assert.match(r.body.toString(), /This app is not running right now/);
  assert.match(r.body.toString(), /Try again in a moment/);
  assert.doesNotMatch(r.body.toString(), /ECONNREFUSED|127\.0\.0\.1|Error|at /);
  r = await req(fp, h2, '/api/x', { headers: { Cookie: c3, Accept: 'application/json' } });
  assert.equal(r.status, 502);
  assert.match(JSON.parse(r.body).error, /not running/);
});

test('a program with the link in a header (a Claude connector): let through like a visitor, never shown the open page, and the header never reaches the app', { timeout: 60000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-share-header-'));
  const app = await fakeApp();
  const g = gateFor(dir);
  const front = frontFor(g.shareGate);
  const fp = await listen(front);
  t.after(async () => { front.closeAllConnections?.(); front.close(); await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const share = g.store.create({ kind: 'app', createdBy: 'u_me', app: { slug: 'quiver', target: { host: '127.0.0.1', port: app.port }, forName: 'claude-max', identityHeader: 'X-Quiver-User' } });
  const host = 'quiver.pub.localhost:' + fp;
  const secret = g.store.secretOf(share);
  const mcp = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };

  // Let through, as the name on the link; the header itself never reaches the app.
  let r = await req(fp, host, '/echo', { method: 'POST', headers: { ...mcp, 'X-Chattering-Link': secret, 'X-Quiver-User': 'maxime' }, body: '{"jsonrpc":"2.0","id":1,"method":"initialize"}' });
  assert.equal(r.status, 200, r.body.toString());
  const told = JSON.parse(r.body).headers;
  assert.equal(told['x-quiver-user'], 'claude-max');
  assert.equal(told['x-chattering-link'], undefined, 'the secret stays here');
  assert.ok(!JSON.stringify(told).includes(secret), 'nowhere in what the app is told');
  assert.equal(told.host, host);
  // Long answers stream, as for a browser.
  r = await req(fp, host, '/sse?quiet=500', { headers: { 'X-Chattering-Link': secret, Accept: 'text/event-stream' } });
  assert.match(r.body.toString(), /data: first[\s\S]*data: second/);
  // Recorded once for this caller, not once per request.
  for (let i = 0; i < 5; i++) await req(fp, host, '/echo', { headers: { 'X-Chattering-Link': secret } });
  const log = g.store.get(share.id).openLog;
  assert.equal(log.length, 1, JSON.stringify(log));
  assert.equal(log[0].via, 'header');
  assert.equal(log[0].ip, '127.0.0.1');
  assert.equal(g.appGate.people(share.id), 1);

  // A wrong secret: refused in JSON, never with the open page, and no sign-in to start.
  const heard = app.seen.length;
  r = await req(fp, host, '/echo', { headers: { 'X-Chattering-Link': 'A'.repeat(22), Accept: 'text/html' } });
  assert.equal(r.status, 403);
  assert.doesNotMatch(r.body.toString(), /Opening|<html/i);
  assert.match(JSON.parse(r.body).error, /does not open anything/);
  assert.equal(r.headers['www-authenticate'], undefined);
  r = await req(fp, host, '/', { headers: { 'X-Chattering-Link': '', Accept: 'text/html' } });
  assert.equal(r.status, 403, 'an empty header is a wrong one, not a browser without its link');
  // The header decides: a valid cookie beside a wrong header does not pass.
  const cookie = await openLink(fp, host, g.store, share);
  assert.equal((await req(fp, host, '/echo', { headers: { Cookie: cookie, 'X-Chattering-Link': 'B'.repeat(22) } })).status, 403);
  assert.equal(app.seen.length, heard, 'the app heard none of the refused requests');

  // Sockets: the header instead of a page's origin and cookie.
  const ws = wsOpen(fp, { host, 'x-chattering-link': secret });
  await ws.ready;
  ws.send('ping');
  await until(() => ws.got.includes('echo:ping'), 'the socket answers');
  assert.equal(app.last().headers['x-chattering-link'], undefined);
  assert.equal(app.last().headers['x-quiver-user'], 'claude-max');
  await assert.rejects(wsOpen(fp, { host, 'x-chattering-link': 'C'.repeat(22) }).ready, /refused: 403/);

  // A new link: the old secret stops at once, and the open socket with it.
  g.store.change(share.id, { newSecret: true });
  g.shareGate.closeShare(share.id, 'this link was replaced');
  await until(() => ws.state.closed, 'the socket closes');
  assert.equal((await req(fp, host, '/echo', { headers: { 'X-Chattering-Link': secret } })).status, 403);
  const fresh = g.store.secretOf(g.store.get(share.id));
  assert.equal((await req(fp, host, '/echo', { headers: { 'X-Chattering-Link': fresh } })).status, 200);
  assert.deepEqual(g.store.get(share.id).openLog.map(o => o.via), ['header', 'link', 'header'], 'the new link is a new open (the cookie\u2019s open between)');
  // Turned off: at once.
  g.store.revoke(share.id);
  g.shareGate.closeShare(share.id);
  assert.equal((await req(fp, host, '/echo', { headers: { 'X-Chattering-Link': fresh } })).status, 404);

  // Where an API key usually goes (claude.ai lets a connector send only approved names).
  const s3 = g.store.create({ kind: 'app', createdBy: 'u_me', app: { slug: 'keys', target: { host: '127.0.0.1', port: app.port }, forName: 'claude-max', identityHeader: 'X-Quiver-User' } });
  const h3 = 'keys.pub.localhost:' + fp, k3 = g.store.secretOf(s3);
  for (const [name, value] of [['X-Project-Key', k3], ['X-API-Key', k3], ['Authorization', 'Bearer ' + k3]]) {
    r = await req(fp, h3, '/echo', { method: 'POST', headers: { ...mcp, [name]: value }, body: '{}' });
    assert.equal(r.status, 200, name + ': ' + r.body);
    const got = JSON.parse(r.body).headers;
    assert.equal(got['x-quiver-user'], 'claude-max', name);
    assert.equal(got[name.toLowerCase()], undefined, name + ': the secret stays here');
    assert.ok(!JSON.stringify(got).includes(k3), name);
  }
  r = await req(fp, h3, '/echo', { headers: { Authorization: 'Bearer ' + 'D'.repeat(22), Accept: 'text/html' } });
  assert.equal(r.status, 403, 'a wrong key: refused in JSON, never the open page');
  assert.doesNotMatch(r.body.toString(), /Opening/);
  // The owner can see why a program was turned away, never the secret it sent.
  const seenNow = g.appGate.recent(s3.id);
  const wrong = seenNow.find(q => q.status === 403);
  assert.ok(wrong, JSON.stringify(seenNow));
  assert.match(wrong.why, /wrong secret/);
  assert.deepEqual(wrong.headers, ['authorization']);
  assert.ok(seenNow.some(q => q.status === 200 && /a program/.test(q.why) && q.headers.includes('x-project-key')));
  assert.ok(!JSON.stringify(seenNow).includes(k3) && !JSON.stringify(seenNow).includes('DDDD'), 'never a value');
  // With a session cookie, those headers are the app's own: passed as they are.
  const c3 = await openLink(fp, h3, g.store, s3);
  r = await req(fp, h3, '/echo', { headers: { Cookie: c3, Authorization: 'Bearer app-own-token', 'X-API-Key': 'app-key' } });
  assert.equal(r.status, 200);
  assert.equal(JSON.parse(r.body).headers.authorization, 'Bearer app-own-token');
  assert.equal(JSON.parse(r.body).headers['x-api-key'], 'app-key');
  // A socket with the key, no page origin.
  const ws3 = wsOpen(fp, { host: h3, 'x-project-key': k3 });
  await ws3.ready;
  assert.equal(app.last().headers['x-project-key'], undefined);
  g.store.revoke(s3.id); g.shareGate.closeShare(s3.id);
  await until(() => ws3.state.closed, 'its socket closes when turned off');

  // Wrong guesses count against the same limit as the open page: then even the right one waits.
  const s2 = g.store.create({ kind: 'app', createdBy: 'u_me', app: { slug: 'poser', target: { host: '127.0.0.1', port: app.port } } });
  const h2 = 'poser.pub.localhost:' + fp;
  let last;
  for (let i = 0; i < 10; i++) last = await req(fp, h2, '/echo', { headers: { 'X-Chattering-Link': String(i).padStart(22, 'x') } });
  assert.equal(last.status, 403);
  r = await req(fp, h2, '/echo', { headers: { 'X-Chattering-Link': g.store.secretOf(s2) } });
  assert.equal(r.status, 429);
  assert.ok(Number(r.headers['retry-after']) > 0);
  r = await req(fp, h2, '/_chattering/open', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ secret: g.store.secretOf(s2) }) });
  assert.equal(r.status, 429, 'one limit for both ways in');
});

test('through the public address\u2019s own server: an event stream quiet for over two minutes still gets its next event; a slow upload is not cut', { timeout: 240000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-share-long-'));
  const app = await fakeApp();
  const g = gateFor(dir);
  // site-home.js's own server, with the limits it has in production
  // (requestMs shortened: a slow upload here is a few seconds, not minutes).
  const home = createSiteHome({ dataDir: dir, relayUrl: () => 'http://127.0.0.1:1', wanted: () => false, homeKey: async () => { throw new Error('unused'); },
    handler: (q, r) => g.shareGate.handle(q, r).then(done => { if (!done) { r.writeHead(404); r.end(); } }), upgrade: (q, s, h) => g.shareGate.upgrade(q, s, h),
    longRequest: q => { const at = g.ofHost(q.headers.host); return !!(at && at.share && at.share.kind === 'app'); }, requestMs: 1000 });
  const server = home._server;
  const fp = await listen(server);
  t.after(async () => { home.stop?.(); server.closeAllConnections?.(); server.close(); await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const share = g.store.create({ kind: 'app', createdBy: 'u_me', app: { slug: 'quiver', target: { host: '127.0.0.1', port: app.port } } });
  const host = 'quiver.pub.localhost:' + fp;
  const cookie = await openLink(fp, host, g.store, share);

  // A slow upload (3 s, with requestMs 1 s) to the app passes whole…
  const trickle = (h, p, ck) => new Promise(resolve => {
    const q = http.request({ host: '127.0.0.1', port: fp, method: 'POST', path: p, headers: { host: h, cookie: ck, 'content-type': 'application/json', 'transfer-encoding': 'chunked' }, agent: false }, res => {
      const b = []; res.on('data', c => b.push(c)); res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(b).toString() }));
    });
    q.on('error', () => resolve({ status: 'cut' }));
    let n = 0; const tick = () => { if (q.destroyed) return; if (n++ < 6) { q.write('{"x":1}'.slice(0, 1)); setTimeout(tick, 500); } else q.end('"x":1}'); }; tick();
  });
  const slow = await trickle(host, '/upload', cookie);
  assert.equal(slow.status, 200, 'a running app\u2019s upload is watched for silence, not timed whole');
  assert.equal(JSON.parse(slow.body).n, 12);
  // …while anything else on the address still has its time limit.
  assert.equal((await trickle('127.0.0.1:' + fp, '/s/aaaaaaaaaaaaaaaa/open', '')).status, 'cut');

  // An event stream, quiet for 125 seconds between its two events.
  const t0 = Date.now();
  const text = await new Promise((resolve, reject) => {
    const q = http.request({ host: '127.0.0.1', port: fp, path: '/sse?quiet=125000', headers: { host, cookie, accept: 'text/event-stream' }, agent: false }, res => {
      let s = ''; res.on('data', c => { s += c; }); res.on('end', () => resolve(s)); res.on('error', reject);
    });
    q.on('error', reject); q.end();
  });
  assert.match(text, /data: first[\s\S]*data: second/);
  assert.ok(Date.now() - t0 >= 125000);
});

// ---- the same through Chattering ------------------------------------------------
test('in Chattering: only its owner shares a running app, from its page; the link works across a restart and stops when turned off', { timeout: 180000 }, async t => {
  const root = path.join(__dirname, '..'), home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'app-share-srv-')));
  const agent = path.join(home, '.pi/agent');
  fs.mkdirSync(path.join(agent, 'sessions'), { recursive: true });
  const app = await fakeApp();
  let server;
  const stop = async child => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise(r => child.once('exit', r)); child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 3000); await exited; clearTimeout(timer);
  };
  t.after(async () => { await stop(server); await app.close(); await require('./helpers/cleanup.js').stopAndRemove(null, home); });
  const port = await freePort(), pv = await freePort(), token = 'app-share-token', auth = { Authorization: 'Bearer ' + token };
  let log = '';
  require('./helpers/first-run.js').answerFirstRun(home);
  const start = async () => {
    server = spawn(process.execPath, ['server.js'], { cwd: root, env: { ...process.env, ...require('./helpers/home-env.js').homeEnv(home), PORT: String(port), CHATTERING_PREVIEW_PORT: String(pv), CHATTERING_TLS_PORT: '0', CHATTERING_HOST: '127.0.0.1',
      CHATTERING_TOKEN: token, CHATTERING_NO_SYNC: '1', CHATTERING_NO_PUBLIC_LINKS: '1', CHATTERING_CACHE_DIR: path.join(home, 'cache'), CHATTERING_CHECKPOINT_DIR: path.join(home, 'cp'), CHATTERING_DELEGATION_ROOT: path.join(home, 'dg'),
      PI_CODING_AGENT_DIR: agent, PI_AGENT_DIR: agent }, stdio: ['ignore', 'pipe', 'pipe'] });
    server.stdout.on('data', b => log += b); server.stderr.on('data', b => log += b);
    await until(async () => { try { return (await fetch('http://127.0.0.1:' + port + '/api/sessions', { headers: auth })).ok; } catch { return false; } }, 'the server\n' + log, 30000);
  };
  await start();
  const base = 'http://127.0.0.1:' + port;
  // The owner's browser: signed in by its cookie; its page starts the request.
  const signIn = await fetch(base + '/?token=' + token, { redirect: 'manual' });
  const owner = String(signIn.headers.get('set-cookie')).split(';')[0];
  assert.ok(owner.includes('='), 'signed in: ' + signIn.status);
  const page = { Cookie: owner, 'Sec-Fetch-Site': 'same-origin' };
  const post = (p, body, headers = page) => fetch(base + p, { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(async r => ({ status: r.status, body: await r.json().catch(() => null) }));
  const want = { kind: 'app', port: app.port, slug: 'quiver', forName: 'megan', identityHeader: 'X-Quiver-User', startPath: '/echo' };

  // Who may make one.
  let r = await post('/api/shares', want, auth);
  assert.equal(r.status, 403, 'not by a token (scripts, agents)');
  assert.match(r.body.error, /not by a script or an agent/);
  r = await post('/api/shares', want, { Cookie: owner });
  assert.equal(r.status, 403, 'not without the page starting it');
  const added = await (await fetch(base + '/api/users/add', { method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Lilly' }) })).json();
  const memberIn = await fetch(base + '/?token=' + new URL(added.inviteLink).searchParams.get('token'), { redirect: 'manual' });
  const member = String(memberIn.headers.get('set-cookie')).split(';')[0];
  r = await post('/api/shares', want, { Cookie: member, 'Sec-Fetch-Site': 'same-origin' });
  assert.equal(r.status, 403, 'not by a member');
  assert.match(r.body.error, /owner/);
  // What it may point at.
  assert.equal((await post('/api/shares', { ...want, port }, page)).status, 400, 'not Chattering itself');
  assert.match((await post('/api/shares', { ...want, port: pv }, page)).body.error, /Chattering's own/);
  assert.equal((await post('/api/shares', { ...want, port: undefined, target: '10.0.0.5:80' }, page)).status, 400);
  r = await post('/api/shares', { ...want, port: await freePort() }, page);
  assert.equal(r.status, 409); assert.match(r.body.error, /Nothing answers/);
  assert.equal((await post('/api/shares', { ...want, slug: 'pub' }, page)).status, 400, 'a kept name');

  r = await post('/api/shares', want, page);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const share = r.body.share;
  assert.equal(share.kind, 'app'); assert.equal(share.forName, 'megan'); assert.equal(share.target.port, app.port);
  assert.ok(share.expiresAt > Date.now() + 6.9 * 86400e3 && share.expiresAt < Date.now() + 7.1 * 86400e3, 'a week by default');
  assert.equal((await post('/api/shares', { ...want, port: app.port }, page)).status, 409, 'one address, one share');
  const local = share.links.find(l => l.where === 'local');
  assert.match(local.url, new RegExp(`^http://quiver\\.pub\\.localhost:${pv}/echo#k=`), 'the link lands on the page chosen');
  const listed = (await (await fetch(base + '/api/shares?apps=1', { headers: page })).json());
  assert.equal(listed.canShareApps, true);
  assert.deepEqual(listed.shares.map(s => s.slug), ['quiver']);
  // A script may shorten it, not lengthen it or point it elsewhere.
  assert.equal((await post('/api/shares/change', { id: share.id, expiresAt: null }, auth)).status, 403);
  assert.equal((await post('/api/shares/change', { id: share.id, port: app.port }, auth)).status, 403);
  assert.equal((await post('/api/shares/change', { id: share.id, expiresAt: Date.now() + 86400e3 }, auth)).status, 200);

  // The visitor.
  const host = 'quiver.pub.localhost:' + pv, secret = local.url.split('#k=')[1];
  r = await req(pv, host, '/echo', { headers: { Accept: 'text/html' } });
  assert.match(r.body.toString(), /Opening/);
  r = await req(pv, host, '/_chattering/open', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ secret }) });
  const visitor = String(r.headers['set-cookie']).split(';')[0];
  r = await req(pv, host, '/echo', { headers: { Cookie: visitor, 'X-Quiver-User': 'maxime' } });
  assert.equal(r.status, 200, r.body.toString());
  assert.equal(JSON.parse(r.body).headers['x-quiver-user'], 'megan');
  assert.equal(JSON.parse(r.body).headers.host, host);
  const after = (await (await fetch(base + '/api/shares?apps=1', { headers: page })).json()).shares[0];
  assert.equal(after.opens, 1); assert.equal(after.openLog.length, 1); assert.equal(after.people, 1);

  // A restart: the visitor's next request works without the link again.
  await stop(server);
  await start();
  r = await req(pv, host, '/echo', { headers: { Cookie: visitor } });
  assert.equal(r.status, 200, 'the session outlives a restart');

  // Turned off: at once, and the address answers nothing.
  assert.equal((await post('/api/shares/revoke', { id: share.id }, auth)).status, 200, 'turning it off: anyone who manages it');
  assert.equal((await req(pv, host, '/echo', { headers: { Cookie: visitor } })).status, 404);
});

// ---- the whole way ------------------------------------------------------------
// As Megan's laptop off the tailnet: a visitor from the internet reaches the
// relay (its PROXY header names her address), TLS ends in Chattering with
// the app's own certificate (from a test authority), and the app answers.
const which = bin => { const r = spawnSync('sh', ['-c', 'command -v ' + bin]); return r.status === 0 ? r.stdout.toString().trim() : null; };
function proxyV2(ip) {
  const body = Buffer.alloc(12);
  ip.split('.').forEach((n, i) => body[i] = Number(n));
  [127, 0, 0, 1].forEach((n, i) => body[4 + i] = n);
  body.writeUInt16BE(50000, 8); body.writeUInt16BE(443, 10);
  return Buffer.concat([Buffer.from([0x0d, 0x0a, 0x0d, 0x0a, 0x00, 0x0d, 0x0a, 0x51, 0x55, 0x49, 0x54, 0x0a, 0x21, 0x11, 0x00, 12]), body]);
}
test('the whole way, with Pebble: a visitor from the internet, through the relay, to a running app on this computer', { timeout: 180000 }, async t => {
  const pebble = which('pebble'), chall = which('pebble-challtestsrv'), openssl = which('openssl');
  if (!pebble || !chall || !openssl) return t.skip('pebble, pebble-challtestsrv and openssl are needed (nix shell nixpkgs#pebble nixpkgs#openssl)');
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'app-share-way-')));
  const procs = [];
  const app = await fakeApp();
  let relay, server;
  const stop = async child => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise(r => child.once('exit', r)); child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 3000); await exited; clearTimeout(timer);
  };
  t.after(async () => { await stop(server); if (relay) relay.close(); for (const p of procs) { try { p.kill('SIGKILL'); } catch {} } await app.close(); await require('./helpers/cleanup.js').stopAndRemove(null, home); });
  spawnSync(openssl, ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '2', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1', '-keyout', path.join(home, 'api.key'), '-out', path.join(home, 'api.crt')], { stdio: 'ignore' });
  const [httpPort, sitePort, acmePort, mgmtPort, dnsPort, challMgmt, port, previewPort] = await Promise.all([...Array(8)].map(freePort));
  fs.writeFileSync(path.join(home, 'pebble.json'), JSON.stringify({ pebble: { listenAddress: '127.0.0.1:' + acmePort, managementListenAddress: '127.0.0.1:' + mgmtPort,
    certificate: path.join(home, 'api.crt'), privateKey: path.join(home, 'api.key'), httpPort, tlsPort: 5001, ocspResponderURL: '', externalAccountBindingRequired: false } }));
  procs.push(spawn(chall, ['-defaultIPv4', '127.0.0.1', '-defaultIPv6', '', '-dns01', '127.0.0.1:' + dnsPort, '-http01', '', '-https01', '', '-tlsalpn01', '', '-doh', '', '-management', '127.0.0.1:' + challMgmt], { stdio: 'ignore' }));
  procs.push(spawn(pebble, ['-config', path.join(home, 'pebble.json'), '-dnsserver', '127.0.0.1:' + dnsPort], { env: { ...process.env, PEBBLE_VA_NOSLEEP: '1', PEBBLE_WFE_NONCEREJECT: '0' }, stdio: 'ignore' }));
  const apiCa = fs.readFileSync(path.join(home, 'api.crt'));
  await until(() => new Promise(r => { const q = https.get({ host: '127.0.0.1', port: acmePort, path: '/dir', ca: apiCa }, s => { s.resume(); r(s.statusCode === 200); }); q.on('error', () => r(false)); }), 'pebble', 20000);
  const site = createSite({ domain: 'rockfrog.test', namesFile: path.join(home, 'names.json'), invited: () => true });
  relay = createRelay({ env: {}, site });
  await new Promise(r => relay.server.listen(httpPort, '127.0.0.1', r));
  await new Promise(r => site.tcp.listen(sitePort, '127.0.0.1', r));

  fs.mkdirSync(path.join(home, '.pi/agent/sessions'), { recursive: true });
  require('./helpers/first-run.js').answerFirstRun(home);
  const { appDir } = require('./helpers/home-env.js');
  const cfg = appDir(home, 'config');
  fs.mkdirSync(cfg, { recursive: true });
  const settingsFile = path.join(cfg, 'settings.json');
  const prev = fs.existsSync(settingsFile) ? JSON.parse(fs.readFileSync(settingsFile, 'utf8')) : {};
  fs.writeFileSync(settingsFile, JSON.stringify({ ...prev, anywhere: { relay: 'http://127.0.0.1:' + httpPort } }));
  const token = 'app-way-token', auth = { Authorization: 'Bearer ' + token }, base = 'http://127.0.0.1:' + port, agent = path.join(home, '.pi/agent');
  let log = '';
  server = spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'), env: { ...process.env, ...require('./helpers/home-env.js').homeEnv(home), PORT: String(port), CHATTERING_PREVIEW_PORT: String(previewPort),
    CHATTERING_TLS_PORT: '0', CHATTERING_HOST: '127.0.0.1', CHATTERING_TOKEN: token, CHATTERING_NO_SYNC: '1', CHATTERING_CACHE_DIR: path.join(home, 'cache'),
    CHATTERING_CHECKPOINT_DIR: path.join(home, 'cp'), CHATTERING_DELEGATION_ROOT: path.join(home, 'dg'), PI_CODING_AGENT_DIR: agent, PI_AGENT_DIR: agent,
    CHATTERING_ACME_DIRECTORY: `https://127.0.0.1:${acmePort}/dir`, CHATTERING_ACME_CA_FILE: path.join(home, 'api.crt') }, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stdout.on('data', b => log += b); server.stderr.on('data', b => log += b);
  await until(async () => { try { return (await fetch(base + '/api/sessions', { headers: auth })).ok; } catch { return false; } }, 'the server\n' + log, 30000);
  const api = async (p, body, headers = auth) => { const r = await fetch(base + p, body ? { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : { headers }); return { status: r.status, body: await r.json().catch(() => null) }; };
  assert.equal((await api('/api/public-links', { on: true, name: 'maxime' })).status, 200);
  await until(async () => (await api('/api/public-links')).body.phase === 'ready', 'the public address\n' + log.slice(-1500), 60000);

  // Maxime shares Quiver with Megan, from Chattering's page.
  const owner = String((await fetch(base + '/?token=' + token, { redirect: 'manual' })).headers.get('set-cookie')).split(';')[0];
  const page = { Cookie: owner, 'Sec-Fetch-Site': 'same-origin' };
  const made = await api('/api/shares', { kind: 'app', port: app.port, slug: 'quiver', forName: 'megan', identityHeader: 'X-Quiver-User', startPath: '/echo' }, page);
  assert.equal(made.status, 200, JSON.stringify(made.body));
  let link;
  await until(async () => { link = (await api('/api/shares?apps=1', null, page)).body.shares[0].links[0]; return link.where === 'public'; }, 'its certificate\n' + log.slice(-1500), 60000);
  assert.match(link.url, /^https:\/\/quiver\.maxime\.rockfrog\.test\/echo#k=[A-Za-z0-9_-]{22}$/);
  const secret = link.url.split('#k=')[1];
  const root = await new Promise((res, rej) => https.get({ host: '127.0.0.1', port: mgmtPort, path: '/roots/0', rejectUnauthorized: false }, s => { let d = ''; s.on('data', x => d += x); s.on('end', () => res(d)); }).on('error', rej));

  // Megan, from 198.51.100.7.
  const name = 'quiver.maxime.rockfrog.test';
  const tunnel = () => { const raw = net.connect(sitePort, '127.0.0.1'); raw.write(proxyV2('198.51.100.7')); return tls.connect({ socket: raw, servername: name, ca: root, ALPNProtocols: ['http/1.1'] }); };
  const visit = (p, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
    const q = https.request({ createConnection: tunnel, method, path: p, headers: { host: name, ...headers } }, r => {
      const chunks = []; r.on('data', c => chunks.push(c)); r.on('end', () => resolve({ status: r.statusCode, headers: r.headers, body: Buffer.concat(chunks) }));
    });
    q.on('error', reject); q.end(body);
  });
  let r = await visit('/echo', { headers: { Accept: 'text/html' } });
  assert.match(r.body.toString(), /Opening/, 'without the link: the page that proves it');
  assert.equal(r.headers['strict-transport-security'], 'max-age=31536000');
  assert.equal((await visit('/echo')).status, 401);
  r = await visit('/_chattering/open', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ secret }) });
  assert.equal(r.status, 200, r.body.toString());
  assert.match(String(r.headers['set-cookie']), /^__Host-chattering_pub=[^;]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/);
  const cookie = String(r.headers['set-cookie']).split(';')[0];
  r = await visit('/echo', { headers: { Cookie: cookie, 'X-Quiver-User': 'maxime', 'X-Forwarded-For': '6.6.6.6' } });
  assert.equal(r.status, 200, r.body.toString());
  const told = JSON.parse(r.body).headers;
  assert.equal(told.host, name);
  assert.equal(told['x-forwarded-proto'], 'https');
  assert.equal(told['x-forwarded-for'], '198.51.100.7', 'the visitor\u2019s address, as the relay saw it');
  assert.equal(told['x-quiver-user'], 'megan');
  assert.equal(told.cookie, undefined);
  assert.equal(r.headers['strict-transport-security'], 'max-age=31536000');
  // Over https only the __Host- cookie opens it.
  assert.equal((await visit('/echo', { headers: { Cookie: cookie.replace('__Host-chattering_pub', 'chattering_pub_' + made.body.share.id) } })).status, 401);
  r = await visit('/video', { headers: { Cookie: cookie, Range: 'bytes=500000-500999' } });
  assert.equal(r.status, 206);
  assert.ok(r.body.equals(app.video.subarray(500000, 501000)));
  r = await visit('/sse?quiet=3000', { headers: { Cookie: cookie, Accept: 'text/event-stream' } });
  assert.match(r.body.toString(), /data: first[\s\S]*data: second/);
  const ws = wsOpen(0, { host: name, origin: 'https://' + name, cookie }, tunnel);
  await ws.ready;
  ws.send('rate run 7');
  await until(() => ws.got.includes('echo:rate run 7'), 'the app\u2019s socket, through the relay');
  const opened = (await api('/api/shares?apps=1', null, page)).body.shares[0];
  assert.equal(opened.openLog[0].ip, '198.51.100.7');

  // A Claude connector: from Anthropic's servers (another address), the link in a header, no cookie.
  const fromAnthropic = () => { const raw = net.connect(sitePort, '127.0.0.1'); raw.write(proxyV2('203.0.113.50')); return tls.connect({ socket: raw, servername: name, ca: root, ALPNProtocols: ['http/1.1'] }); };
  r = await new Promise((resolve, reject) => {
    const q = https.request({ createConnection: fromAnthropic, method: 'POST', path: '/echo', headers: { host: name, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-project-key': secret } }, s => {
      const b = []; s.on('data', c => b.push(c)); s.on('end', () => resolve({ status: s.statusCode, body: Buffer.concat(b) }));
    });
    q.on('error', reject); q.end('{"jsonrpc":"2.0","id":1,"method":"initialize"}');
  });
  assert.equal(r.status, 200, r.body.toString());
  assert.equal(JSON.parse(r.body).headers['x-quiver-user'], 'megan');
  assert.equal(JSON.parse(r.body).headers['x-forwarded-for'], '203.0.113.50');
  assert.equal(JSON.parse(r.body).headers['x-project-key'], undefined);
  const byProgram = (await api('/api/shares?apps=1', null, page)).body.shares[0].openLog[0];
  assert.deepEqual([byProgram.ip, byProgram.via], ['203.0.113.50', 'header']);

  // Turned off: her socket closes, the address stops answering.
  assert.equal((await api('/api/shares/revoke', { id: made.body.share.id }, page)).status, 200);
  await until(() => ws.state.closed, 'her socket closes');
  // Its address loses its certificate with it: a browser cannot even connect.
  r = await visit('/echo', { headers: { Cookie: cookie } }).catch(e => ({ status: 'no connection', e }));
  assert.ok(r.status === 'no connection' || r.status === 404, String(r.status));
  assert.equal(app.seen.filter(x => x.url === '/echo').length, 2, 'the app heard Megan and her connector, each once, and nobody else');
});
