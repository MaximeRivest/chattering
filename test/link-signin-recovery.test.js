'use strict';
// Root-cause regression tests for Anywhere link 401 recovery, sliding cookie
// renewal, same-computer owner handoff stability, and Windows launcher alignment.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createRelay } = require('../anywhere/relay.js');
const { loadRtc } = require('../anywhere-home.js');
const launcher = require('../launcher.js');

const root = path.join(__dirname, '..');
const rtc = loadRtc(root);
after(async () => { await new Promise(r => setTimeout(r, 300)); if (rtc.cleanup) rtc.cleanup(); setTimeout(() => process.exit(), 1000); });

async function freePort() {
  const s = net.createServer();
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  const port = s.address().port;
  await new Promise(r => s.close(r));
  return port;
}
const until = async (fn, label, ms = 20000) => {
  const t0 = Date.now();
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('timed out: ' + label);
    await new Promise(r => setTimeout(r, 100));
  }
};
const req127 = ({ port, method = 'GET', path: p = '/', headers = {}, body = null }) => new Promise((resolve, reject) => {
  const r = http.request({ host: '127.0.0.1', port, method, path: p, headers }, res => {
    const parts = [];
    res.on('data', b => parts.push(b));
    res.on('end', () => {
      let buf = Buffer.concat(parts);
      if (res.headers['content-encoding'] === 'gzip') buf = require('node:zlib').gunzipSync(buf);
      resolve({ status: res.statusCode, headers: res.headers, body: buf.toString() });
    });
  });
  r.on('error', reject);
  if (body) r.write(body);
  r.end();
});
const cookiesOf = res => [].concat(res.headers['set-cookie'] || []);
const cookiePair = res => String(cookiesOf(res)[0] || '').split(';')[0];

async function bootServer(t, { name, env = {} }) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'link-recovery-')));
  const agent = path.join(home, '.pi', 'agent');
  fs.mkdirSync(path.join(agent, 'sessions'), { recursive: true });
  const port = await freePort();
  let log = '';
  const child = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: {
      ...process.env,
      ...require('./helpers/home-env.js').homeEnv(home),
      PORT: String(port),
      CHATTERING_TLS_PORT: String(await freePort()),
      CHATTERING_PREVIEW_PORT: String(await freePort()),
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
      CHATTERING_TOKEN: '',
      CHATTERING_HOSTNAME: name,
      CHATTERING_COOKIE_RENEW_MS: '60',
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', b => log += b);
  child.stderr.on('data', b => log += b);
  t.after(() => require('./helpers/cleanup.js').stopAndRemove(child, home));
  const base = 'http://127.0.0.1:' + port;
  const token = () => fs.readFileSync(path.join(home, 'cache', 'lan-token'), 'utf8').trim();
  await until(async () => fs.existsSync(path.join(home, 'cache', 'lan-token')) && (await fetch(base + '/health')).ok, name + ' starts\n' + log);
  const auth = () => ({ Authorization: 'Bearer ' + token() });
  const api = async (p, body) => (await fetch(base + p, body === undefined ? { headers: auth() } : { method: 'POST', headers: { ...auth(), 'Content-Type': 'application/json' }, body: JSON.stringify(body) })).json();
  return { base, port, home, api, token, log: () => log };
}

test('Windows launcher matches WSL launch.ps1 on canonical loopback address and Chrome-before-Edge order', () => {
  const url = launcher.signedInUrl(7434);
  assert.match(url, /^http:\/\/127\.0\.0\.1:7434\/\?token=/);
  const launchPs1 = fs.readFileSync(path.join(root, 'windows', 'launch.ps1'), 'utf8');
  assert.match(launchPs1, /\$url\s*=\s*"http:\/\/127\.0\.0\.1:\$\(\$config\.Port\)\/"/, 'WSL launcher uses the same 127.0.0.1 host');
  const winBrowsers = launcher.windowsBrowserCandidates({
    ProgramFiles: 'C:\\Program Files',
    'ProgramFiles(x86)': 'C:\\Program Files (x86)',
    LOCALAPPDATA: 'C:\\Users\\lilly\\AppData\\Local',
  }, path.win32);
  const firstChrome = winBrowsers.findIndex(p => /chrome\.exe$/i.test(p));
  const firstEdge = winBrowsers.findIndex(p => /msedge\.exe$/i.test(p));
  assert.ok(firstChrome >= 0 && firstEdge > firstChrome, 'Chrome precedes Edge on Windows, matching windows/launch.ps1');
});

test('Anywhere link 401 recovery, sliding cookie renewal, and non-evicting same-computer handoffs', { skip: rtc.error || false, timeout: 150000 }, async t => {
  const relay = createRelay({ env: {} });
  await new Promise(r => relay.server.listen(0, '127.0.0.1', r));
  t.after(() => relay.close());
  const relayUrl = 'http://127.0.0.1:' + relay.server.address().port;
  const localAppData = fs.mkdtempSync(path.join(os.tmpdir(), 'link-recovery-appdata-'));
  t.after(() => fs.rmSync(localAppData, { recursive: true, force: true }));
  const linkBase = 33000 + Math.floor(Math.random() * 18000);

  const lambda = await bootServer(t, { name: 'lambda' });
  const win = await bootServer(t, { name: 'LILLY-PC', env: { CHATTERING_LOCAL_KIND: 'windows', CHATTERING_LOCAL_APPDATA: localAppData, CHATTERING_LINK_PORT_BASE: String(linkBase) } });
  await until(async () => fs.existsSync(path.join(localAppData, 'Chattering', 'local-machines', 'windows.json')), 'windows card');
  const wsl = await bootServer(t, { name: 'LILLY-PC (Linux)', env: { CHATTERING_LOCAL_KIND: 'wsl', CHATTERING_LOCAL_APPDATA: localAppData, CHATTERING_LINK_PORT_BASE: String(linkBase + 50) } });

  await lambda.api('/api/anywhere/settings', { relay: relayUrl });
  await win.api('/api/anywhere/settings', { relay: relayUrl });
  const code = await lambda.api('/api/anywhere/pair', {});
  const linked = await win.api('/api/anywhere/links/add', { link: code.url });
  assert.equal(linked.error, undefined, linked.error);
  const link = linked.links[0];

  // 1. Unauthenticated API call to link stays plain-text 401.
  const apiUnauth = await req127({ port: link.port, path: '/api/settings', headers: { Host: `127.0.0.1:${link.port}` } });
  assert.equal(apiUnauth.status, 401);
  assert.match(apiUnauth.headers['content-type'], /^text\/plain/);

  // 2. Unauthenticated browser navigation returns an actionable HTML 401 page with same-host sign-in link.
  const html127 = await req127({ port: link.port, path: '/conv/42', headers: { Host: `127.0.0.1:${link.port}`, Accept: 'text/html' } });
  assert.equal(html127.status, 401);
  assert.match(html127.headers['content-type'], /^text\/html/);
  assert.match(html127.body, /Sign in to Chattering on this computer/);
  const expectedSignIn127 = `http://127.0.0.1:${win.port}/?link=${link.id}&next=%2Fconv%2F42`;
  assert.ok(html127.body.includes(expectedSignIn127.replace(/&/g, '&amp;')), 'HTML recovery button points to same-host sign-in: ' + html127.body);

  // Same check when browser arrived on localhost:<port>.
  const htmlLocalhost = await req127({ port: link.port, path: '/conv/42', headers: { Host: `localhost:${link.port}`, Accept: 'text/html' } });
  assert.equal(htmlLocalhost.status, 401);
  const expectedSignInLocalhost = `http://localhost:${win.port}/?link=${link.id}&next=%2Fconv%2F42`;
  assert.ok(htmlLocalhost.body.includes(expectedSignInLocalhost.replace(/&/g, '&amp;')), 'localhost recovery stays on localhost');

  // 3. Following the sign-in link when unauthenticated shows login form preserving link & next.
  const loginPage = await req127({ port: win.port, path: `/?link=${link.id}&next=%2Fconv%2F42`, headers: { Host: `127.0.0.1:${win.port}`, Accept: 'text/html' } });
  assert.equal(loginPage.status, 401);
  assert.ok(loginPage.body.includes(`name="link" value="${link.id}"`), 'login form preserves link id');
  assert.ok(loginPage.body.includes(`name="next" value="/conv/42"`), 'login form preserves next path');

  // 4. Submitting POST /login sets the cookie and redirects straight back into the linked computer.
  const form = new URLSearchParams({ token: win.token(), link: link.id, next: '/conv/42' }).toString();
  const loggedIn = await req127({
    port: win.port, method: 'POST', path: '/login',
    headers: { Host: `127.0.0.1:${win.port}`, 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': String(Buffer.byteLength(form)) },
    body: form,
  });
  assert.equal(loggedIn.status, 302);
  assert.equal(loggedIn.headers.location, `http://127.0.0.1:${link.port}/conv/42`);
  const cookie = cookiePair(loggedIn);
  assert.match(cookie, /^chattering_[0-9a-f]{8}=/);

  // 5. Already-signed-in visit to /?link=...&next=... bounces straight back to the link,
  //    while bad next / remote forwarded requests / unknown links never open-redirect.
  const bounce = await req127({ port: win.port, path: `/?link=${link.id}&next=%2Fconv%2F99`, headers: { Host: `127.0.0.1:${win.port}`, Cookie: cookie } });
  assert.equal(bounce.status, 302);
  assert.equal(bounce.headers.location, `http://127.0.0.1:${link.port}/conv/99`);

  const badNext = await req127({ port: win.port, path: `/?link=${link.id}&next=//evil.example`, headers: { Host: `127.0.0.1:${win.port}`, Cookie: cookie } });
  assert.equal(badNext.status, 302);
  assert.equal(badNext.headers.location, `http://127.0.0.1:${link.port}/`, 'open redirect neutralized by safeNext');

  const remoteAttempt = await req127({ port: win.port, path: `/?link=${link.id}`, headers: { Host: `127.0.0.1:${win.port}`, Cookie: cookie, 'X-Forwarded-For': '203.0.113.5' } });
  assert.equal(remoteAttempt.status, 200, 'forwarded remote visitor is never redirected to a localhost link port');

  // 6. Sliding cookie renewal: immediate follow-up is throttled; after > 60 ms both
  //    server.js and anywhere-link.js re-issue Set-Cookie with fresh Max-Age.
  const immediate = await req127({ port: win.port, path: '/api/settings', headers: { Host: `127.0.0.1:${win.port}`, Cookie: cookie, 'User-Agent': 'test-ua' } });
  assert.equal(immediate.status, 200);
  // First request with this UA triggers renewal or after wait: verify throttle + renewal.
  const immediate2 = await req127({ port: win.port, path: '/api/settings', headers: { Host: `127.0.0.1:${win.port}`, Cookie: cookie, 'User-Agent': 'test-ua' } });
  assert.equal(immediate2.status, 200);
  assert.equal(cookiesOf(immediate2).length, 0, 'cookie renewal is throttled on immediate repeat');

  await new Promise(r => setTimeout(r, 90));
  const renewedOnServer = await req127({ port: win.port, path: '/api/settings', headers: { Host: `127.0.0.1:${win.port}`, Cookie: cookie, 'User-Agent': 'test-ua' } });
  assert.equal(renewedOnServer.status, 200);
  assert.ok(cookiesOf(renewedOnServer).some(c => c.startsWith(cookie + ';') && /Max-Age=2592000/.test(c)), 'server.js renews cookie after window');

  await new Promise(r => setTimeout(r, 90));
  const renewedOnLink = await req127({ port: link.port, path: '/api/settings', headers: { Host: `127.0.0.1:${link.port}`, Cookie: cookie, 'User-Agent': 'test-ua' } });
  assert.equal(renewedOnLink.status, 200);
  assert.equal(JSON.parse(renewedOnLink.body).hostname, 'lambda');
  assert.ok(cookiesOf(renewedOnLink).some(c => c.startsWith(cookie + ';') && /Max-Age=2592000/.test(c)), 'anywhere-link.js renews the local install cookie on proxied requests');

  // Bearer requests never get Set-Cookie renewal.
  await new Promise(r => setTimeout(r, 90));
  const bearerReq = await req127({ port: win.port, path: '/api/settings', headers: { Host: `127.0.0.1:${win.port}`, Authorization: 'Bearer ' + win.token(), 'User-Agent': 'test-ua' } });
  assert.equal(bearerReq.status, 200);
  assert.equal(cookiesOf(bearerReq).length, 0, 'bearer auth does not set cookies');

  // 7. Same-computer owner handoffs (WSL -> Windows -> link) reuse the install token
  //    instead of burning SESSION_CREDENTIALS_KEPT slots on every switch.
  const winSeen = await until(async () => { const s = await wsl.api('/api/settings'); return s.localMachines.length && s.localMachines[0].links.length ? s.localMachines[0] : null; }, 'WSL sees Windows card');
  const rosterBefore = JSON.parse(fs.readFileSync(path.join(win.home, '.config', 'chattering', 'users.json'), 'utf8'));
  const sessionsBefore = rosterBefore.users[0].credentials.filter(c => c.kind === 'session').length;
  const NAV = { 'Sec-Fetch-Site': 'same-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document', Accept: 'text/html' };
  let firstHandoffCookie = '';
  for (let i = 0; i < 8; i++) {
    const hand = await wsl.api('/api/handoff?local=' + encodeURIComponent(winSeen.id));
    const arrive = await req127({ port: win.port, path: hand.path + '&link=' + encodeURIComponent(link.id), headers: { Host: `127.0.0.1:${win.port}`, ...NAV } });
    assert.equal(arrive.status, 302);
    assert.equal(arrive.headers.location, `http://127.0.0.1:${link.port}/`);
    if (i === 0) firstHandoffCookie = cookiePair(arrive);
  }
  const rosterAfter = JSON.parse(fs.readFileSync(path.join(win.home, '.config', 'chattering', 'users.json'), 'utf8'));
  assert.equal(rosterAfter.users[0].credentials.filter(c => c.kind === 'session').length, sessionsBefore, 'same-computer owner handoffs do not mint session credentials');
  const stillValid = await req127({ port: link.port, path: '/api/settings', headers: { Host: `127.0.0.1:${link.port}`, Cookie: firstHandoffCookie } });
  assert.equal(stillValid.status, 200, 'first handoff cookie still valid after 8 more switches');
});
