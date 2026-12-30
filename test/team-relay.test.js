'use strict';
// Comprehensive automated tests for Rockfrog Team Relay (*.rockfrog.team, design/129):
//   1. Slug validation, reserved slugs, invite gate, 409 conflict, per-IP rate limiting,
//      SHA-256 hash-only 0600 registry persistence, aggregate-only /_team/healthz, and
//      control-plane host isolation.
//   2. End-to-end HTTP GET/POST, header sanitization, multi-Set-Cookie preservation,
//      large-body CREDIT flow control, unbuffered SSE streaming, and full-duplex
//      WebSocket echo/upgrade + HTTP 403 CSWSH rejection passthrough.
//   3. Disconnect -> friendly 503 offline HTML & JSON -> automatic reconnect recovery,
//      plus clean replacement on reconnect and slug release.
//   4. Full Chattering Hub E2E (server.js): RBAC (member 403, owner 200),
//      GET /api/team/relay, POST /api/team/relay/claim, POST /api/team/relay/disconnect,
//      live Hub traffic (HTTP + SSE /api/events + WS /api/v2/ws + CSWSH 403) through the
//      relay, scrubbed audit trail verification, and TeamSetupUI card render check.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const vm = require('node:vm');
const { spawn } = require('node:child_process');
const { acceptWebSocket, refuseUpgrade } = require('../wsserver.js');
const { createTeamRelay } = require('../anywhere/team-relay.js');
const { createTeamTunnel } = require('../anywhere/team-tunnel.js');
const W = require('../anywhere/team-wire.js');
const { homeEnv, appDir } = require('./helpers/home-env.js');
const { registerConsole, consoleFetch } = require('./helpers/console-fetch.js');

const REPO_ROOT = path.join(__dirname, '..');

async function listenServer(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
}

async function freePort() {
  return new Promise(resolve => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

function rawHttpRequest({ port, method = 'GET', path: reqPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: reqPath, headers }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        resolve({
          status: res.statusCode,
          headers: res.headers,
          rawHeaders: res.rawHeaders,
          body: buf,
          text: buf.toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

async function waitFor(fn, timeoutMs = 5000, stepMs = 25) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (e) { lastErr = e; }
    await new Promise(r => setTimeout(r, stepMs));
  }
  if (lastErr) throw lastErr;
  throw new Error('Timed out waiting for condition');
}

/* =========================================================================
   1. Relay registry, slug validation, invite gate, rate limit & hash storage
   ========================================================================= */

test('relay registration: slug validation, reserved slugs, 409 conflict, invite gate, rate limit, hash-only 0600 storage & aggregate healthz', async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-team-relay-reg-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const relay = createTeamRelay({
    stateDir: tmpDir,
    baseDomain: 'rockfrog.team',
    inviteCode: 'pilot-secret-2026',
    limits: { regRateLimit: 30, regRateWindowMs: 60000 },
  });
  const port = await listenServer(relay.server);
  t.after(() => relay.close());

  const base = `http://127.0.0.1:${port}`;

  // Aggregate healthz returns only { ok: true, activeTunnels: 0 }
  const h0 = await rawHttpRequest({ port, path: '/_team/healthz' });
  assert.equal(h0.status, 200);
  assert.deepEqual(JSON.parse(h0.text), { ok: true, activeTunnels: 0 });

  // Invite gate rejects missing or wrong invite code
  const noInv = await W.httpJsonRequest(`${base}/_team/register`, { method: 'POST', body: { slug: 'acme' } });
  assert.equal(noInv.status, 403);
  assert.equal(noInv.json.code, 'INVITE_REQUIRED');

  const badInv = await W.httpJsonRequest(`${base}/_team/register`, { method: 'POST', body: { slug: 'acme', inviteCode: 'wrong-code' } });
  assert.equal(badInv.status, 403);
  assert.equal(badInv.json.code, 'INVALID_INVITE');

  // Invalid slugs rejected with 400 INVALID_SLUG
  for (const bad of ['ab', '-acme', 'acme-', 'ACME_1', 'has space', 'xn--p1ai', 'a'.repeat(33)]) {
    const r = await W.httpJsonRequest(`${base}/_team/register`, {
      method: 'POST',
      body: { slug: bad, inviteCode: 'pilot-secret-2026' },
    });
    assert.equal(r.status, 400, `expected 400 for bad slug "${bad}"`);
    assert.equal(r.json.code, 'INVALID_SLUG');
  }

  // Reserved slugs rejected with 400 RESERVED_SLUG
  for (const reserved of ['www', 'api', 'auth', 'admin', 'status', 'mail', 'relay', 'docs', 'get', 'services']) {
    const r = await W.httpJsonRequest(`${base}/_team/register`, {
      method: 'POST',
      body: { slug: reserved, inviteCode: 'pilot-secret-2026' },
    });
    assert.equal(r.status, 400, `expected 400 for reserved slug "${reserved}"`);
    assert.equal(r.json.code, 'RESERVED_SLUG');
  }

  // Valid claim succeeds with 201 and issues 256-bit rft_... token
  const okRes = await W.httpJsonRequest(`${base}/_team/register`, {
    method: 'POST',
    body: { slug: 'Acme-Labs', inviteCode: 'pilot-secret-2026' },
  });
  assert.equal(okRes.status, 201);
  assert.equal(okRes.json.ok, true);
  assert.equal(okRes.json.slug, 'acme-labs');
  assert.equal(okRes.json.publicUrl, 'https://acme-labs.rockfrog.team');
  assert.match(okRes.json.token, /^rft_[A-Za-z0-9_-]{43}$/);
  const token = okRes.json.token;

  // Duplicate slug returns 409 SLUG_TAKEN
  const dup = await W.httpJsonRequest(`${base}/_team/register`, {
    method: 'POST',
    body: { slug: 'acme-labs', inviteCode: 'pilot-secret-2026' },
  });
  assert.equal(dup.status, 409);
  assert.equal(dup.json.code, 'SLUG_TAKEN');

  // Verify slugs.json on disk is 0600 and stores ONLY SHA-256 hash, NEVER plaintext token
  const slugsPath = path.join(tmpDir, 'slugs.json');
  assert.equal(fs.existsSync(slugsPath), true);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(slugsPath).mode & 0o777, 0o600);
  }
  const diskText = fs.readFileSync(slugsPath, 'utf8');
  assert.equal(diskText.includes(token), false, 'plaintext rft_ token must NEVER be stored on relay disk');
  const diskJson = JSON.parse(diskText);
  assert.equal(diskJson.slugs['acme-labs'].tokenHash, W.sha256Hex(token));

  // Control plane is isolated from tenant subdomains: Host: acme-labs.rockfrog.team -> 503 offline, NOT registration
  const tenantCtrl = await rawHttpRequest({
    port,
    method: 'POST',
    path: '/_team/register',
    headers: { Host: 'acme-labs.rockfrog.team', 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ slug: 'other' }),
  });
  assert.equal(tenantCtrl.status, 503);

  // Wrong token cannot delete slug
  const badDel = await W.httpJsonRequest(`${base}/_team/register`, {
    method: 'DELETE',
    headers: { Authorization: 'Bearer rft_' + 'a'.repeat(43), 'X-Team-Slug': 'acme-labs' },
  });
  assert.equal(badDel.status, 401);

  // Reloading a second relay instance from the same stateDir preserves ownership & deletes cleanly
  await relay.close();
  const relay2 = createTeamRelay({
    stateDir: tmpDir,
    baseDomain: 'rockfrog.team',
    limits: { regRateLimit: 2, regRateWindowMs: 60000 },
  });
  const port2 = await listenServer(relay2.server);
  t.after(() => relay2.close());
  const base2 = `http://127.0.0.1:${port2}`;

  // Persisted slug still collides with 409
  const dupAfterReload = await W.httpJsonRequest(`${base2}/_team/register`, {
    method: 'POST',
    body: { slug: 'acme-labs' },
  });
  assert.equal(dupAfterReload.status, 409);

  // Per-IP registration rate limit triggers 429 + Retry-After
  const r2 = await W.httpJsonRequest(`${base2}/_team/register`, { method: 'POST', body: { slug: 'second-team' } });
  assert.equal(r2.status, 201);
  const r3 = await W.httpJsonRequest(`${base2}/_team/register`, { method: 'POST', body: { slug: 'third-team' } });
  assert.equal(r3.status, 429);
  assert.equal(r3.json.code, 'RATE_LIMITED');
  assert.ok(Number(r3.headers['retry-after']) >= 1);

  // Valid DELETE with stored token succeeds and removes slug from disk
  const delOk = await W.httpJsonRequest(`${base2}/_team/register`, {
    method: 'DELETE',
    headers: { Authorization: 'Bearer ' + token, 'X-Team-Slug': 'acme-labs' },
  });
  assert.equal(delOk.status, 200);
  assert.equal(delOk.json.released, true);
  assert.equal(JSON.parse(fs.readFileSync(slugsPath, 'utf8')).slugs['acme-labs'], undefined);
});

/* =========================================================================
   2. End-to-end HTTP, multi-Set-Cookie, large streaming backpressure,
      unbuffered SSE, WebSocket echo/upgrade & CSWSH 403 passthrough
   ========================================================================= */

test('end-to-end tunnel: HTTP GET/POST, headers, large body flow control, unbuffered SSE, WS echo & 403 rejection', async t => {
  const relayDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-team-relay-e2e-'));
  const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-team-hub-e2e-'));
  t.after(() => {
    fs.rmSync(relayDir, { recursive: true, force: true });
    fs.rmSync(hubDir, { recursive: true, force: true });
  });

  // Coordinate SSE unbuffered proof: local server waits for test gate before writing event #2
  let sendSecondSseEvent = null;
  let sseClientClosed = false;

  // Local mock Hub HTTP + SSE + WS server
  const localServer = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/inspect') {
      res.setHeader('Set-Cookie', ['a=1; Path=/; HttpOnly', 'b=2; Path=/; Secure']);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        method: req.method,
        url: req.url,
        host: req.headers.host,
        xForwardedHost: req.headers['x-forwarded-host'],
        xForwardedProto: req.headers['x-forwarded-proto'],
        xForwardedFor: req.headers['x-forwarded-for'],
        tailscaleSpoof: req.headers['tailscale-user-login'] || null,
        customHeader: req.headers['x-custom-test'] || null,
      }));
    }
    if (u.pathname === '/echo' && req.method === 'POST') {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const buf = Buffer.concat(chunks);
        res.writeHead(200, {
          'Content-Type': req.headers['content-type'] || 'application/octet-stream',
          'X-Body-Sha256': crypto.createHash('sha256').update(buf).digest('hex'),
        });
        res.end(buf);
      });
      return;
    }
    if (u.pathname === '/large-download') {
      // 1.5 MiB deterministic payload (> 1 MiB STREAM_WINDOW so CREDIT flow control MUST fire!)
      const total = 1536 * 1024;
      const buf = crypto.randomBytes(total);
      const digest = crypto.createHash('sha256').update(buf).digest('hex');
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'X-Expected-Sha256': digest });
      let off = 0;
      const push = () => {
        while (off < total) {
          const slice = buf.subarray(off, Math.min(total, off + 32768));
          off += slice.length;
          if (!res.write(slice)) {
            res.once('drain', push);
            return;
          }
        }
        res.end();
      };
      push();
      return;
    }
    if (u.pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.flushHeaders();
      res.write('event: ping\ndata: first-chunk\n\n');
      sendSecondSseEvent = () => {
        if (!res.writableEnded) {
          res.write('event: ping\ndata: second-chunk\n\n');
        }
      };
      res.on('close', () => { sseClientClosed = true; });
      return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  });

  localServer.on('upgrade', (req, socket, head) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/ws/echo') {
      // Mimic Chattering CSWSH check: reject mismatched Origin with HTTP 403
      if (req.headers.origin) {
        const originHost = new URL(req.headers.origin).host;
        if (originHost !== req.headers.host) {
          return refuseUpgrade(socket, 403, 'Forbidden');
        }
      }
      const conn = acceptWebSocket(req, socket, head);
      if (!conn) return;
      conn.on('message', (data, binary) => {
        if (binary) conn.send(Buffer.concat([Buffer.from('bin:'), data]));
        else conn.send('echo:' + data);
      });
      return;
    }
    refuseUpgrade(socket, 404, 'Not Found');
  });

  const localPort = await listenServer(localServer);
  t.after(() => new Promise(r => localServer.close(r)));

  const relay = createTeamRelay({ stateDir: relayDir, baseDomain: 'rockfrog.team' });
  const relayPort = await listenServer(relay.server);
  t.after(() => relay.close());

  const tunnel = createTeamTunnel({
    dataDir: hubDir,
    localTarget: () => ({ host: '127.0.0.1', port: localPort }),
    heartbeatMs: 10000,
    reconnectBaseMs: 80,
    reconnectMaxMs: 300,
  });
  t.after(() => tunnel.stop());

  const claimed = await tunnel.claimSlug({
    relayUrl: `http://127.0.0.1:${relayPort}`,
    slug: 'acme',
  });
  assert.equal(claimed.state, 'connected');
  assert.equal(claimed.slug, 'acme');
  assert.equal(claimed.publicUrl, 'https://acme.rockfrog.team');
  assert.match(claimed.tokenHint, /^rft_[A-Za-z0-9_-]{4}…[A-Za-z0-9_-]{4}$/);
  assert.equal(claimed.token, undefined, 'status() must never expose plaintext token');

  // Healthz reports activeTunnels === 1 and NOTHING else
  const hz = await rawHttpRequest({ port: relayPort, path: '/_team/healthz' });
  assert.deepEqual(JSON.parse(hz.text), { ok: true, activeTunnels: 1 });

  // 1. HTTP GET + header injection/stripping + multiple Set-Cookie preservation
  const inspectRes = await rawHttpRequest({
    port: relayPort,
    path: '/inspect?hello=world',
    headers: {
      Host: 'acme.rockfrog.team',
      'X-Custom-Test': 'ok-value',
      'X-Forwarded-Proto': 'http',
      'Tailscale-User-Login': 'attacker@evil',
    },
  });
  assert.equal(inspectRes.status, 200);
  const inspected = JSON.parse(inspectRes.text);
  assert.equal(inspected.host, 'acme.rockfrog.team');
  assert.equal(inspected.xForwardedHost, 'acme.rockfrog.team');
  assert.equal(inspected.xForwardedProto, 'https');
  assert.ok(inspected.xForwardedFor && inspected.xForwardedFor.length > 0);
  assert.equal(inspected.tailscaleSpoof, null, 'spoofed Tailscale header must be stripped');
  assert.equal(inspected.customHeader, 'ok-value');
  assert.deepEqual(inspectRes.headers['set-cookie'], ['a=1; Path=/; HttpOnly', 'b=2; Path=/; Secure']);

  // 2. HTTP POST JSON echo
  const postPayload = JSON.stringify({ team: 'acme', hello: 'rockfrog', count: 42 });
  const postRes = await rawHttpRequest({
    port: relayPort,
    method: 'POST',
    path: '/echo',
    headers: { Host: 'acme.rockfrog.team', 'Content-Type': 'application/json' },
    body: postPayload,
  });
  assert.equal(postRes.status, 200);
  assert.equal(postRes.text, postPayload);

  // 3. Large 1.5 MiB streaming download proves CREDIT flow-control window works cleanly
  const bigRes = await rawHttpRequest({
    port: relayPort,
    path: '/large-download',
    headers: { Host: 'acme.rockfrog.team' },
  });
  assert.equal(bigRes.status, 200);
  assert.equal(bigRes.body.length, 1536 * 1024);
  assert.equal(
    crypto.createHash('sha256').update(bigRes.body).digest('hex'),
    bigRes.headers['x-expected-sha256']
  );

  // 4. Unbuffered SSE streaming proof: event #1 arrives BEFORE server ever writes event #2!
  await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: relayPort,
      path: '/api/events',
      headers: { Host: 'acme.rockfrog.team', Accept: 'text/event-stream' },
    }, res => {
      assert.equal(res.statusCode, 200);
      assert.match(String(res.headers['content-type'] || ''), /^text\/event-stream/);
      let buf = '';
      let sawFirst = false;
      res.on('data', chunk => {
        buf += chunk.toString('utf8');
        if (!sawFirst && buf.includes('data: first-chunk')) {
          sawFirst = true;
          // Trigger event #2 ONLY after client received event #1 live!
          assert.ok(sendSecondSseEvent, 'local SSE handler should be active');
          sendSecondSseEvent();
        }
        if (buf.includes('data: second-chunk')) {
          req.destroy();
          resolve();
        }
      });
      res.on('error', () => {});
    });
    req.on('error', err => { if (err.code !== 'ECONNRESET') reject(err); });
    req.end();
  });
  await waitFor(() => sseClientClosed === true, 3000);

  // 5. WebSocket upgrade + text/binary echo + negotiated subprotocol
  const wsClient = await W.connectWebSocket(`ws://127.0.0.1:${relayPort}/ws/echo`, {
    headers: {
      Host: 'acme.rockfrog.team',
      Origin: 'https://acme.rockfrog.team',
    },
    protocols: ['chat-v1'],
  });
  assert.equal(wsClient.protocol, 'chat-v1');
  const received = [];
  wsClient.on('message', (data, binary) => received.push({ data, binary }));
  wsClient.start();

  wsClient.send('hello-team-ws');
  wsClient.send(Buffer.from([0xde, 0xad, 0xbe, 0xef]));
  await waitFor(() => received.length === 2, 3000);
  assert.equal(received[0].binary, false);
  assert.equal(received[0].data, 'echo:hello-team-ws');
  assert.equal(received[1].binary, true);
  assert.deepEqual(received[1].data, Buffer.concat([Buffer.from('bin:'), Buffer.from([0xde, 0xad, 0xbe, 0xef])]));
  wsClient.close(1000, 'done');

  // 6. Cross-origin WebSocket Hijacking (CSWSH) gets real HTTP 403 passthrough!
  await assert.rejects(
    () => W.connectWebSocket(`ws://127.0.0.1:${relayPort}/ws/echo`, {
      headers: {
        Host: 'acme.rockfrog.team',
        Origin: 'https://evil.example',
      },
    }),
    err => err && err.statusCode === 403
  );

  // 7. Clean replacement on reconnect: a newer tunnel WS atomically replaces the old one
  const storedTok = JSON.parse(fs.readFileSync(tunnel.stateFile, 'utf8')).token;
  const replacementWs = await W.connectWebSocket(`ws://127.0.0.1:${relayPort}/_team/tunnel`, {
    headers: {
      Authorization: 'Bearer ' + storedTok,
      'X-Team-Slug': 'acme',
    },
  });
  let sawWelcome = false;
  replacementWs.on('message', (data, binary) => {
    if (!binary) return;
    const f = W.decodeFrame(data);
    if (f.type === W.FT.CTRL && f.streamId === 0) {
      const m = W.decodeJson(f.payload);
      if (m.t === 'welcome') sawWelcome = true;
    }
  });
  replacementWs.start();
  await waitFor(() => sawWelcome, 2000);
  const hzAfterReplace = await rawHttpRequest({ port: relayPort, path: '/_team/healthz' });
  assert.deepEqual(JSON.parse(hzAfterReplace.text), { ok: true, activeTunnels: 1 });
  replacementWs.close(1000, 'test done');
  // Original tunnel client automatically reconnects once replacement closes
  await waitFor(() => tunnel.status().state === 'connected' && relay.tunnels.size === 1, 5000);
});

/* =========================================================================
   3. Disconnect -> friendly 503 offline -> automatic reconnect recovery
   ========================================================================= */

test('disconnect returns friendly 503 offline page and recovers automatically on reconnect', async t => {
  const relayDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-team-relay-rec-'));
  const hubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-team-hub-rec-'));
  t.after(() => {
    fs.rmSync(relayDir, { recursive: true, force: true });
    fs.rmSync(hubDir, { recursive: true, force: true });
  });

  const localServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('hub-alive');
  });
  const localPort = await listenServer(localServer);
  t.after(() => new Promise(r => localServer.close(r)));

  const relay = createTeamRelay({ stateDir: relayDir, baseDomain: 'rockfrog.team' });
  const relayPort = await listenServer(relay.server);
  t.after(() => relay.close());

  const tunnel = createTeamTunnel({
    dataDir: hubDir,
    localTarget: () => ({ host: '127.0.0.1', port: localPort }),
    reconnectBaseMs: 80,
    reconnectMaxMs: 250,
  });
  t.after(() => tunnel.stop());

  await tunnel.claimSlug({ relayUrl: `http://127.0.0.1:${relayPort}`, slug: 'beta-team' });

  // Online -> 200
  const rOnline = await rawHttpRequest({ port: relayPort, path: '/ping', headers: { Host: 'beta-team.rockfrog.team' } });
  assert.equal(rOnline.status, 200);
  assert.equal(rOnline.text, 'hub-alive');

  // Simulate abrupt network drop from relay side
  const liveSession = relay.tunnels.get('beta-team');
  assert.ok(liveSession);
  liveSession.conn.socket.destroy();

  // Immediately while disconnected, browser gets friendly 503 HTML and API gets 503 JSON
  await waitFor(() => relay.tunnels.size === 0, 2000);
  const offlineHtml = await rawHttpRequest({
    port: relayPort,
    path: '/',
    headers: { Host: 'beta-team.rockfrog.team', Accept: 'text/html' },
  });
  assert.equal(offlineHtml.status, 503);
  assert.match(offlineHtml.headers['content-type'], /^text\/html/);
  assert.match(offlineHtml.text, /Team Hub Offline/);
  assert.equal(offlineHtml.headers['retry-after'], '5');

  const offlineApi = await rawHttpRequest({
    port: relayPort,
    path: '/api/ping',
    headers: { Host: 'beta-team.rockfrog.team' },
  });
  assert.equal(offlineApi.status, 503);
  assert.equal(JSON.parse(offlineApi.text).code, 'HUB_OFFLINE');

  // Tunnel client automatically reconnects with backoff + jitter -> 200 resumes automatically!
  await waitFor(() => tunnel.status().state === 'connected' && relay.tunnels.size === 1, 5000);
  const rRecovered = await rawHttpRequest({ port: relayPort, path: '/ping', headers: { Host: 'beta-team.rockfrog.team' } });
  assert.equal(rRecovered.status, 200);
  assert.equal(rRecovered.text, 'hub-alive');

  // Manual disconnect pauses cleanly -> 503
  await tunnel.disconnect();
  assert.equal(tunnel.status().state, 'disconnected');
  assert.equal(tunnel.status().configured, true);
  await waitFor(() => relay.tunnels.size === 0, 2000);
  const rPaused = await rawHttpRequest({ port: relayPort, path: '/ping', headers: { Host: 'beta-team.rockfrog.team' } });
  assert.equal(rPaused.status, 503);

  // Manual connect resumes -> 200
  await tunnel.connect();
  assert.equal(tunnel.status().state, 'connected');
  const rResumed = await rawHttpRequest({ port: relayPort, path: '/ping', headers: { Host: 'beta-team.rockfrog.team' } });
  assert.equal(rResumed.status, 200);

  // Release removes state on both relay and hub
  const relOut = await tunnel.releaseSlug();
  assert.equal(relOut.released, true);
  assert.equal(tunnel.status().configured, false);
  assert.equal(fs.existsSync(tunnel.stateFile), false);
  assert.equal(relay.slugs.has('beta-team'), false);
});

/* =========================================================================
   4. Full Chattering Hub Server E2E: RBAC, API routes, live SSE/WS via relay,
      audit log verification (zero secret leaks), and TeamSetupUI render check
   ========================================================================= */

test('full Hub server E2E: /api/team/relay* RBAC, claim/disconnect/release, live Hub HTTP+SSE+WS through relay, audit trail & UI render', { timeout: 60000 }, async t => {
  const relayDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rf-team-relay-hub-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-relay-e2e-'));
  t.after(() => fs.rmSync(relayDir, { recursive: true, force: true }));

  const relay = createTeamRelay({
    stateDir: relayDir,
    baseDomain: 'rockfrog.team',
    inviteCode: 'hub-invite-secret-99',
  });
  const relayPort = await listenServer(relay.server);
  t.after(() => relay.close());

  const port = await freePort();
  registerConsole(port, 'owner-tok');

  const child = spawn(process.execPath, ['server.js'], {
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      ...homeEnv(home),
      PORT: String(port),
      CHATTERING_HOST: '127.0.0.1',
      CHATTERING_TLS_PORT: '0',
      CHATTERING_PREVIEW_PORT: '0',
      CHATTERING_PREVIEW_TLS_PORT: '0',
      CHATTERING_PUBLIC_URL: '',
      CHATTERING_LAN: '',
      CHATTERING_TOKEN: 'owner-tok',
      CHATTERING_TEAM_RELAY_URL: `http://127.0.0.1:${relayPort}`,
      CHATTERING_NO_WATCH: '1',
      CHATTERING_NO_LEDGER: '1',
      CHATTERING_NO_SYNC: '1',
      CHATTERING_DISABLE_DELEGATION_CALLBACKS: '1',
      CHATTERING_DELEGATION: '',
      CHATTERING_CONV_ID: '',
      CHATTERING_NODE_ID: '',
      CHATTERING_SESSION: '',
    },
  });
  let logs = '';
  child.stdout.on('data', b => { logs += b; });
  child.stderr.on('data', b => { logs += b; });
  t.after(() => require('./helpers/cleanup.js').stopAndRemove(child, home));

  const base = `http://127.0.0.1:${port}`;
  let healthy = false;
  for (let i = 0; i < 150; i++) {
    try {
      const r = await fetch(base + '/health');
      if (r.ok) { healthy = true; break; }
    } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  assert.equal(healthy, true, 'server failed to boot:\n' + logs.slice(-2000));

  // Create a non-owner household member via POST /api/users/add and sign them in to verify RBAC 403!
  const addUserRes = await consoleFetch(base + '/api/users/add', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Ada Member', role: 'member' }),
  });
  assert.equal(addUserRes.status, 200, await addUserRes.clone().text());
  const addUserData = await addUserRes.json();
  const invUrl = new URL(addUserData.inviteLink);
  const memberSecret = invUrl.searchParams.get('token') || invUrl.hash.replace(/^#token=/, '');
  assert.ok(memberSecret, 'member sign-in token should be present in inviteLink: ' + addUserData.inviteLink);

  const loginMemberRes = await fetch(base + '/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base },
    body: 'token=' + encodeURIComponent(memberSecret),
    redirect: 'manual',
  });
  assert.equal(loginMemberRes.status, 302);
  const memberCookie = (loginMemberRes.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(memberCookie.includes('='));

  // 1. RBAC: Member gets 403 on ALL team relay endpoints!
  for (const [method, route] of [
    ['GET', '/api/team/relay'],
    ['POST', '/api/team/relay/claim'],
    ['POST', '/api/team/relay/disconnect'],
  ]) {
    const r = await fetch(base + route, {
      method,
      headers: {
        Cookie: memberCookie,
        Origin: base,
        ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(method === 'POST' ? { body: JSON.stringify({ slug: 'nope' }) } : {}),
    });
    assert.equal(r.status, 403, `member must get 403 on ${method} ${route}`);
  }

  // 2. Owner reads initial status
  const st0Res = await consoleFetch(base + '/api/team/relay');
  assert.equal(st0Res.status, 200);
  const st0 = await st0Res.json();
  assert.equal(st0.state, 'disconnected');
  assert.equal(st0.configured, false);
  assert.equal(st0.token, undefined);

  // 3. Owner claims acme-hub.rockfrog.team
  const claimRes = await consoleFetch(base + '/api/team/relay/claim', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      slug: 'acme-hub',
      relayUrl: `http://127.0.0.1:${relayPort}`,
      inviteCode: 'hub-invite-secret-99',
    }),
  });
  assert.equal(claimRes.status, 200, await claimRes.clone().text());
  const claimJson = await claimRes.json();
  assert.equal(claimJson.ok, true);
  assert.equal(claimJson.relay.state, 'connected');
  assert.equal(claimJson.relay.slug, 'acme-hub');
  assert.equal(claimJson.relay.publicUrl, 'https://acme-hub.rockfrog.team');
  assert.match(claimJson.relay.tokenHint, /^rft_/);
  assert.equal(claimJson.relay.token, undefined, 'claim response must never leak raw token');

  // Verify Hub stored DATA_DIR/team-relay.json with mode 0600
  const hubStatePath = path.join(appDir(home, 'data'), 'team-relay.json');
  assert.equal(fs.existsSync(hubStatePath), true);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(hubStatePath).mode & 0o777, 0o600);
  }
  const storedRawToken = JSON.parse(fs.readFileSync(hubStatePath, 'utf8')).token;
  assert.match(storedRawToken, /^rft_[A-Za-z0-9_-]{43}$/);

  // 4. Live Hub traffic routed through the Team Relay!
  // 4a. HTTP /health (proves allowedHostOptions accepts acme-hub.rockfrog.team!)
  const hubHealth = await rawHttpRequest({
    port: relayPort,
    path: '/health',
    headers: { Host: 'acme-hub.rockfrog.team' },
  });
  assert.equal(hubHealth.status, 200);

  // 4b. Unbuffered live Chattering SSE (/api/events) through the Team Relay
  await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: relayPort,
      path: '/api/events',
      headers: {
        Host: 'acme-hub.rockfrog.team',
        Cookie: memberCookie,
        Accept: 'text/event-stream',
      },
    }, res => {
      assert.equal(res.statusCode, 200);
      assert.match(String(res.headers['content-type'] || ''), /^text\/event-stream/);
      res.once('data', chunk => {
        assert.ok(chunk.length > 0);
        req.destroy();
        resolve();
      });
      res.on('error', () => {});
    });
    req.on('error', err => { if (err.code !== 'ECONNRESET') reject(err); });
    req.end();
  });

  // 4c. Live Chattering v2 WebSocket (/api/v2/ws) through the Team Relay + CSWSH protection
  const liveWs = await W.connectWebSocket(`ws://127.0.0.1:${relayPort}/api/v2/ws`, {
    headers: {
      Host: 'acme-hub.rockfrog.team',
      Origin: 'https://acme-hub.rockfrog.team',
      Cookie: memberCookie,
    },
  });
  liveWs.start();
  liveWs.close(1000, 'verified');

  // Cross-origin CSWSH attempt via relay MUST be rejected with 403 by Hub!
  await assert.rejects(
    () => W.connectWebSocket(`ws://127.0.0.1:${relayPort}/api/v2/ws`, {
      headers: {
        Host: 'acme-hub.rockfrog.team',
        Origin: 'https://evil.example',
        Cookie: memberCookie,
      },
    }),
    err => err && err.statusCode === 403
  );

  // 5. Pause/disconnect -> 503 offline, then reconnect -> 200, then release -> cleared
  const discRes = await consoleFetch(base + '/api/team/relay/disconnect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ release: false }),
  });
  assert.equal(discRes.status, 200);
  const discJson = await discRes.json();
  assert.equal(discJson.released, false);
  assert.equal(discJson.relay.state, 'disconnected');
  assert.equal(discJson.relay.configured, true);

  await waitFor(() => relay.tunnels.size === 0, 2000);
  const offCheck = await rawHttpRequest({ port: relayPort, path: '/health', headers: { Host: 'acme-hub.rockfrog.team' } });
  assert.equal(offCheck.status, 503);

  const reconnRes = await consoleFetch(base + '/api/team/relay/claim', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reconnect: true }),
  });
  assert.equal(reconnRes.status, 200);
  assert.equal((await reconnRes.json()).relay.state, 'connected');

  const relRes = await consoleFetch(base + '/api/team/relay/disconnect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ release: true }),
  });
  assert.equal(relRes.status, 200);
  const relJson = await relRes.json();
  assert.equal(relJson.released, true);
  assert.equal(relJson.relay.configured, false);
  assert.equal(fs.existsSync(hubStatePath), false);

  // 6. Audit trail contains team_relay.* events and NEVER leaks token or inviteCode!
  const auditRes = await consoleFetch(base + '/api/team/audit?actionPrefix=team_relay.');
  assert.equal(auditRes.status, 200);
  const auditData = await auditRes.json();
  const actions = auditData.entries.map(e => e.action);
  assert.ok(actions.includes('team_relay.claimed'), 'missing team_relay.claimed audit event');
  assert.ok(actions.includes('team_relay.disconnected'), 'missing team_relay.disconnected audit event');
  assert.ok(actions.includes('team_relay.connected'), 'missing team_relay.connected audit event');
  assert.ok(actions.includes('team_relay.released'), 'missing team_relay.released audit event');

  const exportText = await (await consoleFetch(base + '/api/team/audit/export?format=json')).text();
  assert.equal(exportText.includes(storedRawToken), false, 'raw rft_ token must NEVER appear in audit log');
  assert.equal(exportText.includes('hub-invite-secret-99'), false, 'inviteCode must NEVER appear in audit log');

  // 7. TeamSetupUI renders the Zero-DNS Team Address card cleanly in both unclaimed and claimed states
  const uiSrc = fs.readFileSync(path.join(REPO_ROOT, 'team-setup-ui.js'), 'utf8');
  let mockRelayState = st0;
  const sandbox = {
    window: {},
    URLSearchParams,
    location: { origin: base },
    settingsState: { canManageUsers: true },
    fetch: async url => {
      if (url.startsWith('/api/team/setup-status')) {
        return { ok: true, status: 200, json: async () => ({ checklist: [], domain: {}, isolation: {}, budgets: {}, sso: {}, backup: {}, users: [] }) };
      }
      if (url.startsWith('/api/team/relay')) {
        return { ok: true, status: 200, json: async () => mockRelayState };
      }
      return { ok: true, status: 200, json: async () => ({ entries: [], total: 0 }) };
    },
  };
  vm.runInNewContext(uiSrc, sandbox);
  const fakeRoot = {
    innerHTML: '',
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  sandbox.window.TeamSetupUI.bindPane(fakeRoot);
  await waitFor(() => fakeRoot.innerHTML.includes('Zero-DNS Team Address'), 2000);
  assert.match(fakeRoot.innerHTML, /tswRelaySlug/);
  assert.match(fakeRoot.innerHTML, /\.rockfrog\.team/);
  assert.match(fakeRoot.innerHTML, /Claim &amp; Connect/);

  mockRelayState = claimJson.relay;
  sandbox.window.TeamSetupUI.bindPane(fakeRoot);
  await waitFor(() => fakeRoot.innerHTML.includes('https://acme-hub.rockfrog.team'), 2000);
  assert.match(fakeRoot.innerHTML, /tswCopyRelayUrl/);
  assert.match(fakeRoot.innerHTML, /tswRelayDisconnect/);
  assert.match(fakeRoot.innerHTML, /tswRelayRelease/);
  assert.equal(fakeRoot.innerHTML.includes(storedRawToken), false, 'UI must never render plaintext rft_ token');
});
