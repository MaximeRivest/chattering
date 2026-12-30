'use strict';
// End-to-end & unit tests for Wave 1 · Mission R3 (design/133):
//   1. Zero-CLI Desktop Companion (`companion/desktop-companion.js` + `companion/ui.html`):
//      - Hub URL validation & Team Invite link origin extraction
//      - Cross-platform Start on Login manifests (macOS LaunchAgent, Linux systemd --user, Windows silent VBS)
//      - Inline <script> syntax validation with node:vm `vm.Script` + Light/Dark/Binary E-Ink checks
//      - Loopback HTTP security (DNS rebinding Host guard, cross-origin/Sec-Fetch-Site block, CSRF token)
//      - Live TV-code pairing against a REAL in-process Chattering Hub (`POST /api/v2/remote-hands/pair`
//        -> approve -> automatic outbound WS connect -> pause -> resume -> live folder/access config update
//        -> Meeting Capture Readiness Check -> autostart install/remove -> forget)
//   2. Unified Team & Personal Mobile QR Onboarding (`GET /api/team/mobile-qr` + UI + Android OIDC checks):
//      - Policy classification (`member`, `ACCOUNT_ROUTES: 'index'`)
//      - Live Hub RBAC: Owner 200, Member 200, Guest 403; admin routes stay 403 for Member
//      - Valid SVG QR encoding Hub URL, Android APK URL & QR, iPhone PWA steps, oidcEnabled flag,
//        and Desktop Companion launch commands
//      - `TeamSetupUI` renders "Get Chattering on your phone & laptop" for BOTH admins and regular members
//      - Android OIDC & direct Hub QR static regression checks (`MainActivity.kt`, `ServerReach.kt`, `AndroidManifest.xml`)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const http = require('node:http');
const vm = require('node:vm');
const { spawn } = require('node:child_process');

const policy = require('../policy.js');
const {
  normalizeHubUrl,
  buildAutostartSpec,
  getAutostartStatus,
  installAutostart,
  removeAutostart,
  createDesktopCompanion,
} = require('../companion/desktop-companion.js');
const { homeEnv } = require('./helpers/home-env.js');
const { registerConsole, consoleFetch } = require('./helpers/console-fetch.js');
const { stopAndRemove } = require('./helpers/cleanup.js');

const REPO_ROOT = path.join(__dirname, '..');

async function freePort() {
  return new Promise(resolve => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
  });
}

async function waitFor(fn, timeoutMs = 12000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      lastErr = err;
    }
    await new Promise(r => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? ': ' + lastErr.message : ''}`);
}

function writeMockWorkerScript(dir) {
  const p = path.join(dir, 'mock-hands-worker.js');
  fs.writeFileSync(p, `'use strict';
process.send({ type: 'ready', pid: process.pid });
process.on('message', msg => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'shutdown') { process.exit(0); }
  if (msg.id != null) {
    if (msg.op === 'discover') {
      process.send({
        id: msg.id,
        ok: true,
        result: [{ agentId: 'pi', name: 'Pi', available: true, version: '1.0.0', models: [{ id: 'mock-1' }], capabilities: { look: { ok: true }, ask: { ok: true }, full: { ok: true } } }],
      });
      return;
    }
    if (msg.op === 'whoami') {
      process.send({ id: msg.id, ok: true, result: { user: 'laptop-tester', pid: process.pid } });
      return;
    }
    process.send({ id: msg.id, ok: true, result: { op: msg.op, ok: true } });
  }
});
`);
  return p;
}

function rawHttpRequest({ port, method = 'GET', reqPath = '/', headers = {}, body = null }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers,
    }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

// ============================================================================
// 1. Hub URL Validation & Team Invite Origin Extraction
// ============================================================================

test('normalizeHubUrl validates TLS, auto-schemes public hosts, and strips Team Invite secrets', () => {
  const clean = normalizeHubUrl('https://acme.rockfrog.team/');
  assert.equal(clean.origin, 'https://acme.rockfrog.team');
  assert.equal(clean.isHttps, true);
  assert.equal(clean.isLoopback, false);
  assert.equal(clean.strippedInviteOrPath, false);

  const bare = normalizeHubUrl('chattering.yourcompany.com');
  assert.equal(bare.origin, 'https://chattering.yourcompany.com');
  assert.equal(bare.isHttps, true);

  // Team Invite link pasted by non-technical teammate: query secret stripped cleanly!
  const pastedInvite = normalizeHubUrl('https://acme.rockfrog.team/?invite=super-secret-invite-xyz#welcome');
  assert.equal(pastedInvite.origin, 'https://acme.rockfrog.team');
  assert.equal(pastedInvite.strippedInviteOrPath, true);
  assert.equal(pastedInvite.origin.includes('super-secret'), false);

  // Loopback dev allowed without TLS
  const loop = normalizeHubUrl('127.0.0.1:7433');
  assert.equal(loop.origin, 'http://127.0.0.1:7433');
  assert.equal(loop.isLoopback, true);

  // Non-loopback plaintext HTTP rejected unless explicitly allowed
  assert.throws(() => normalizeHubUrl('http://acme.rockfrog.team'), err => err.code === 'INSECURE_TRANSPORT');
  assert.equal(normalizeHubUrl('http://acme.rockfrog.team', { insecureWs: true }).origin, 'http://acme.rockfrog.team');

  // Dangerous inputs rejected
  assert.throws(() => normalizeHubUrl(''), /Enter your Chattering Hub URL/);
  assert.throws(() => normalizeHubUrl('https://user:pass@acme.rockfrog.team'), /embedded credentials/);
  assert.throws(() => normalizeHubUrl('javascript:alert(1)'), /must start with https/);
  assert.throws(() => normalizeHubUrl('file:///etc/passwd'), /must start with https/);
  assert.throws(() => normalizeHubUrl('http://169.254.169.254/latest/meta-data/'), /metadata/);
});

// ============================================================================
// 2. Cross-Platform Start on Login Manifest Generators (macOS / Linux / Windows)
// ============================================================================

test('Start on Login generates valid previewable manifests for macOS, Linux, and Windows and installs/removes cleanly', async () => {
  const mac = buildAutostartSpec({
    platform: 'darwin',
    homeDir: '/Users/alice',
    nodePath: '/usr/local/bin/node',
    scriptPath: '/Applications/Chattering & Co/companion/desktop-companion.js',
    port: 17433,
  });
  assert.equal(mac.supported, true);
  assert.equal(mac.kind, 'macos-launch-agent');
  assert.equal(mac.filePath, '/Users/alice/Library/LaunchAgents/ai.rockfrog.chattering.companion.plist');
  assert.match(mac.content, /<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.match(mac.content, /<string>ai\.rockfrog\.chattering\.companion<\/string>/);
  assert.match(mac.content, /Chattering &amp; Co/); // XML escaped!
  assert.match(mac.content, /<string>--no-browser<\/string>/);
  assert.match(mac.content, /<key>RunAtLoad<\/key>\s*<true\/>/);

  const lin = buildAutostartSpec({
    platform: 'linux',
    homeDir: '/home/bob',
    env: { XDG_CONFIG_HOME: '/home/bob/.config' },
    nodePath: '/usr/bin/node',
    scriptPath: '/opt/chattering 100%/companion/desktop-companion.js',
    port: 17433,
  });
  assert.equal(lin.supported, true);
  assert.equal(lin.kind, 'linux-systemd-user');
  assert.equal(lin.filePath, '/home/bob/.config/systemd/user/chattering-companion.service');
  assert.match(lin.content, /\[Unit\]/);
  assert.match(lin.content, /\[Service\]/);
  assert.match(lin.content, /ExecStart="\/usr\/bin\/node" "\/opt\/chattering 100%%\/companion\/desktop-companion\.js" "--no-browser" "--port" "17433"/);
  assert.match(lin.content, /WantedBy=default\.target/);

  const win = buildAutostartSpec({
    platform: 'win32',
    homeDir: 'C:\\Users\\Carol',
    appDataDir: 'C:\\Users\\Carol\\AppData\\Roaming',
    nodePath: 'C:\\Program Files\\nodejs\\node.exe',
    scriptPath: 'C:\\Program Files\\Chattering\\companion\\desktop-companion.js',
    port: 17433,
  });
  assert.equal(win.supported, true);
  assert.equal(win.kind, 'windows-startup-vbs');
  assert.equal(win.filePath, 'C:\\Users\\Carol\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Startup\\Chattering Companion.vbs');
  assert.match(win.content, /CreateObject\("WScript\.Shell"\)/);
  assert.match(win.content, /, 0, False/); // Silent window style 0: zero terminal popups!
  assert.match(win.content, /--no-browser/);

  // Real install -> status -> remove round-trip in isolated temp HOME
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-autostart-'));
  try {
    const opts = {
      platform: 'linux',
      homeDir: tmpHome,
      env: { XDG_CONFIG_HOME: path.join(tmpHome, '.config') },
      nodePath: process.execPath,
      scriptPath: path.join(REPO_ROOT, 'companion', 'desktop-companion.js'),
      port: 17433,
      activate: false,
      deactivate: false,
    };
    assert.equal(getAutostartStatus(opts).installed, false);
    const installed = await installAutostart(opts);
    assert.equal(installed.installed, true);
    assert.equal(fs.existsSync(installed.filePath), true);
    assert.equal(fs.readFileSync(installed.filePath, 'utf8'), installed.content);
    assert.equal(getAutostartStatus(opts).installed, true);

    const removed = await removeAutostart(opts);
    assert.equal(removed.installed, false);
    assert.equal(removed.removed, true);
    assert.equal(fs.existsSync(removed.filePath), false);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. companion/ui.html Inline <script> vm.Script Validation & Themes Check
// ============================================================================

test('companion/ui.html inline <script> compiles cleanly with vm.Script and supports Light, Dark, and Binary E-Ink', () => {
  const html = fs.readFileSync(path.join(REPO_ROOT, 'companion', 'ui.html'), 'utf8');
  const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)];
  assert.ok(scripts.length >= 1, 'companion/ui.html must contain an inline <script>');
  for (let i = 0; i < scripts.length; i++) {
    const code = scripts[i][1];
    assert.doesNotThrow(
      () => new vm.Script(code, { filename: `companion/ui.html#script-${i}` }),
      `inline script #${i} in companion/ui.html must be syntactically valid JS`
    );
  }

  // Zero external CDN script or stylesheet dependencies
  assert.doesNotMatch(html, /<(?:script|link)\b[^>]+(?:src|href)\s*=\s*["']https?:\/\//i);

  // CSRF placeholder + Light, Dark, and Binary E-Ink theme rules & switcher
  assert.match(html, /name="companion-token" content="__COMPANION_TOKEN__"/);
  assert.match(html, /:root\[data-theme="light"\]/);
  assert.match(html, /:root\[data-theme="dark"\]/);
  assert.match(html, /:root\[data-theme="eink"\]/);
  assert.match(html, /data-theme-mode="binary"/);
  assert.match(html, /data-theme-choice="eink"/);
});

// ============================================================================
// 4 & 5. Full E2E: Desktop Companion <-> Real Hub + GET /api/team/mobile-qr RBAC
// ============================================================================

test('E2E: Desktop Companion live pairing/pause/resume/doctor/autostart + GET /api/team/mobile-qr RBAC & UI', { timeout: 55000 }, async t => {
  // Place hubHome outside os.tmpdir() so seeded project is indexed under its real name (not Loose)
  const testBase = path.join(os.homedir(), '.cache');
  fs.mkdirSync(testBase, { recursive: true });
  const hubHome = fs.realpathSync.native(fs.mkdtempSync(path.join(testBase, 'chattering-r3-hub-')));
  const compHome = fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-r3-comp-'));
  const allowedProjDir = path.join(compHome, 'Projects', 'demo-app');
  fs.mkdirSync(allowedProjDir, { recursive: true });
  fs.writeFileSync(path.join(allowedProjDir, 'README.md'), '# Demo App\n');
  const mockWorkerPath = writeMockWorkerScript(compHome);

  // Seed one project + Pi session in hubHome so Guest invite RBAC can be tested end-to-end
  const guestProjDir = path.join(hubHome, 'Projects', 'shared-proj');
  fs.mkdirSync(guestProjDir, { recursive: true });
  const seedSessDir = path.join(hubHome, '.pi', 'agent', 'sessions', 'shared-proj');
  fs.mkdirSync(seedSessDir, { recursive: true });
  fs.writeFileSync(path.join(seedSessDir, 'kickoff.jsonl'), [
    { type: 'session', version: 3, id: 'shared-kickoff', cwd: guestProjDir },
    { type: 'message', id: 'u1', timestamp: '2026-10-01T12:00:00Z', message: { role: 'user', content: [{ type: 'text', text: 'Kickoff shared-proj' }] } },
  ].map(JSON.stringify).join('\n') + '\n');

  const hubPort = await freePort();
  const ownerTok = 'owner-r3-secret-token';
  registerConsole(hubPort, ownerTok);

  const hubChild = spawn(process.execPath, ['server.js'], {
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      ...homeEnv(hubHome),
      PI_CODING_AGENT_DIR: path.join(hubHome, '.pi', 'agent'),
      PORT: String(hubPort),
      CHATTERING_HOST: '127.0.0.1',
      CHATTERING_TLS_PORT: '0',
      CHATTERING_PREVIEW_PORT: '0',
      CHATTERING_PREVIEW_TLS_PORT: '0',
      CHATTERING_PUBLIC_URL: 'https://acme.rockfrog.team',
      CHATTERING_LAN: '',
      CHATTERING_TOKEN: ownerTok,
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
  let hubLogs = '';
  hubChild.stdout.on('data', b => { hubLogs += b; });
  hubChild.stderr.on('data', b => { hubLogs += b; });
  t.after(() => stopAndRemove(hubChild, hubHome));

  const hubBase = `http://127.0.0.1:${hubPort}`;
  await waitFor(async () => {
    try {
      const r = await fetch(`${hubBase}/health`);
      return r.ok;
    } catch { return false; }
  }, 15000, `real Hub ready (${hubLogs.slice(-400)})`);

  // ---- Start Desktop Companion in-process ----
  const compConfigPath = path.join(compHome, 'remote-node.json');
  const companion = createDesktopCompanion({
    port: 0,
    initialHubUrl: 'https://acme.rockfrog.team',
    configPath: compConfigPath,
    controlSocketPath: null,
    workerPath: mockWorkerPath,
    homeDir: compHome,
    platform: 'linux',
    env: { ...process.env, XDG_CONFIG_HOME: path.join(compHome, '.config') },
    pollIntervalMs: 100,
    detectHardwareFn: async () => ({
      hardware: { hostname: 'test-laptop', platform: 'linux', arch: 'x64', cpus: 8, cpuModel: 'TestCPU', memoryBytes: 16 * 1024 ** 3, gpus: [] },
      autoTags: ['linux-x64'],
    }),
    activateAutostartOnInstall: false,
    autoStartAgent: false,
  });
  const compInfo = await companion.start();
  t.after(async () => {
    await companion.close();
    fs.rmSync(compHome, { recursive: true, force: true });
  });

  const compHeaders = {
    'X-Companion-Token': compInfo.csrfToken,
    'Content-Type': 'application/json',
  };

  // A. Loopback HTTP UI & security controls (Host, Origin, Sec-Fetch-Site, CSRF)
  const uiRes = await fetch(`${compInfo.url}/`);
  assert.equal(uiRes.status, 200);
  assert.equal(uiRes.headers.get('x-frame-options'), 'DENY');
  assert.match(uiRes.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
  const uiHtml = await uiRes.text();
  assert.ok(uiHtml.includes(compInfo.csrfToken), 'UI HTML must inject the session CSRF token');
  assert.equal(uiHtml.includes('__COMPANION_TOKEN__'), false, 'placeholder must be replaced');

  // DNS rebinding Host rejected
  const rebindRes = await rawHttpRequest({
    port: compInfo.port,
    method: 'GET',
    reqPath: '/api/status',
    headers: { Host: `evil.example:${compInfo.port}` },
  });
  assert.equal(rebindRes.status, 403);

  // Cross-site & missing CSRF rejected
  const crossSiteRes = await rawHttpRequest({
    port: compInfo.port,
    method: 'POST',
    reqPath: '/api/hub/validate',
    headers: {
      Host: `127.0.0.1:${compInfo.port}`,
      'Sec-Fetch-Site': 'cross-site',
      'X-Companion-Token': compInfo.csrfToken,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ hubUrl: 'https://acme.rockfrog.team' }),
  });
  assert.equal(crossSiteRes.status, 403);

  const noCsrfRes = await fetch(`${compInfo.url}/api/hub/validate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hubUrl: 'https://acme.rockfrog.team' }),
  });
  assert.equal(noCsrfRes.status, 403);

  // B. Initial status + Hub URL validation + folder browser
  const st0 = await (await fetch(`${compInfo.url}/api/status`)).json();
  assert.equal(st0.ok, true);
  assert.equal(st0.paired, false);
  assert.equal(st0.connectionBadge, 'not-paired');
  assert.equal(st0.initialHubUrl, 'https://acme.rockfrog.team');
  assert.equal(st0.defaultProjectsDir, path.join(compHome, 'Projects'));

  const valOk = await (await fetch(`${compInfo.url}/api/hub/validate`, {
    method: 'POST',
    headers: compHeaders,
    body: JSON.stringify({ hubUrl: 'https://acme.rockfrog.team/?invite=secret-abc' }),
  })).json();
  assert.equal(valOk.ok, true);
  assert.equal(valOk.origin, 'https://acme.rockfrog.team');
  assert.equal(valOk.strippedInviteOrPath, true);

  const valBad = await fetch(`${compInfo.url}/api/hub/validate`, {
    method: 'POST',
    headers: compHeaders,
    body: JSON.stringify({ hubUrl: 'http://acme.rockfrog.team' }),
  });
  assert.equal(valBad.ok, false);
  assert.equal((await valBad.json()).code, 'INSECURE_TRANSPORT');

  const browseRes = await (await fetch(`${compInfo.url}/api/folders/browse`, {
    method: 'POST',
    headers: compHeaders,
    body: JSON.stringify({ path: path.join(compHome, 'Projects') }),
  })).json();
  assert.equal(browseRes.ok, true);
  assert.ok(browseRes.dirs.some(d => d.name === 'demo-app'));

  // C. Live TV-code pairing against REAL Chattering Hub -> approve -> auto-connect!
  const pairStartRes = await fetch(`${compInfo.url}/api/pair/start`, {
    method: 'POST',
    headers: compHeaders,
    body: JSON.stringify({
      hubUrl: hubBase,
      name: 'Grace-Laptop',
      allowedDirs: [allowedProjDir],
      maxAccess: 'ask',
      mode: 'laptop',
    }),
  });
  assert.equal(pairStartRes.status, 200, await pairStartRes.clone().text());
  const pairStartData = await pairStartRes.json();
  assert.equal(pairStartData.ok, true);
  assert.match(pairStartData.pairing.code, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  assert.ok(pairStartData.pairing.approveUrl.includes('#remote-node-pair='));

  // Inspect pending pairing code on real Hub
  const inspectRes = await consoleFetch(`${hubBase}/api/v2/remote-nodes/pair-code?code=${encodeURIComponent(pairStartData.pairing.code)}`);
  assert.equal(inspectRes.status, 200);
  const inspected = await inspectRes.json();
  assert.equal(inspected.pending.mode, 'laptop');
  assert.equal(inspected.pending.maxAccessMeta, 'ask');
  assert.deepEqual(inspected.pending.allowedDirsMeta, [fs.realpathSync(allowedProjDir)]);

  // Approve on real Hub
  const approveRes = await consoleFetch(`${hubBase}/api/v2/remote-nodes/pair/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: pairStartData.pairing.code, scope: 'personal', name: 'Grace-Laptop' }),
  });
  assert.equal(approveRes.status, 200, await approveRes.clone().text());
  const approvedNodeId = (await approveRes.json()).node.id;

  // Companion automatically finishes polling AND connects outbound WS to real Hub!
  const connectedStatus = await waitFor(async () => {
    const s = await (await fetch(`${compInfo.url}/api/status`)).json();
    return s.paired && s.connectionBadge === 'connected' && s.agent.connected ? s : null;
  }, 12000, 'companion auto-connected to Hub');
  assert.equal(connectedStatus.config.nodeId, approvedNodeId);
  assert.equal(connectedStatus.config.maxAccess, 'ask');
  assert.ok(connectedStatus.config.tokenHint.startsWith('chn_'));
  // Ensure raw bearer token is NEVER exposed over companion HTTP API!
  const rawSaved = JSON.parse(fs.readFileSync(compConfigPath, 'utf8'));
  assert.ok(rawSaved.token && rawSaved.token.startsWith('chn_'));
  assert.equal(JSON.stringify(connectedStatus).includes(rawSaved.token), false, 'raw chn_ token must never appear in /api/status');

  // Hub confirms laptop is online
  await waitFor(async () => {
    const r = await (await consoleFetch(`${hubBase}/api/v2/remote-nodes`)).json();
    const hit = (r.nodes || []).find(n => n.id === approvedNodeId);
    return hit && hit.status === 'online';
  }, 8000, 'Hub reports laptop online');

  // D. Live Pause -> Hub sees paused -> Live Resume -> Hub sees online
  const pauseRes = await (await fetch(`${compInfo.url}/api/pause`, {
    method: 'POST',
    headers: compHeaders,
    body: '{}',
  })).json();
  assert.equal(pauseRes.ok, true);
  assert.equal(pauseRes.paused, true);
  assert.equal(pauseRes.status.connectionBadge, 'paused');

  await waitFor(async () => {
    const r = await (await consoleFetch(`${hubBase}/api/v2/remote-nodes`)).json();
    const hit = (r.nodes || []).find(n => n.id === approvedNodeId);
    return hit && hit.status === 'paused' && hit.agentPaused === true;
  }, 8000, 'Hub sees laptop paused');

  const resumeRes = await (await fetch(`${compInfo.url}/api/resume`, {
    method: 'POST',
    headers: compHeaders,
    body: '{}',
  })).json();
  assert.equal(resumeRes.ok, true);
  assert.equal(resumeRes.paused, false);
  assert.equal(resumeRes.status.connectionBadge, 'connected');

  await waitFor(async () => {
    const r = await (await consoleFetch(`${hubBase}/api/v2/remote-nodes`)).json();
    const hit = (r.nodes || []).find(n => n.id === approvedNodeId);
    return hit && hit.status === 'online' && hit.agentPaused === false;
  }, 8000, 'Hub sees laptop resumed');

  // E. Live folder & access cap update without re-pairing
  const cfgRes = await (await fetch(`${compInfo.url}/api/config`, {
    method: 'POST',
    headers: compHeaders,
    body: JSON.stringify({ maxAccess: 'look', allowedDirs: [allowedProjDir] }),
  })).json();
  assert.equal(cfgRes.ok, true);
  assert.equal(cfgRes.status.config.maxAccess, 'look');
  assert.equal(cfgRes.status.agent.policy.maxAccess, 'look');

  // F. Meeting Capture Readiness Check (`meeting-capture-platform.js`)
  const docRes = await (await fetch(`${compInfo.url}/api/meetings/doctor`, {
    method: 'POST',
    headers: compHeaders,
    body: '{}',
  })).json();
  assert.equal(docRes.ok, true);
  assert.equal(docRes.report.platform, 'linux');
  assert.equal(docRes.report.driver, 'pipewire');
  assert.ok(Array.isArray(docRes.report.checks) && docRes.report.checks.length >= 2);

  // G. Autostart API install & remove round-trip
  const auto0 = await (await fetch(`${compInfo.url}/api/autostart`)).json();
  assert.equal(auto0.autostart.installed, false);
  assert.match(auto0.autostart.content, /\[Service\]/);

  const autoInst = await (await fetch(`${compInfo.url}/api/autostart/install`, {
    method: 'POST',
    headers: compHeaders,
    body: JSON.stringify({ activate: false }),
  })).json();
  assert.equal(autoInst.autostart.installed, true);
  assert.equal(fs.existsSync(autoInst.autostart.filePath), true);

  const autoRem = await (await fetch(`${compInfo.url}/api/autostart/remove`, {
    method: 'POST',
    headers: compHeaders,
    body: JSON.stringify({ deactivate: false }),
  })).json();
  assert.equal(autoRem.autostart.installed, false);
  assert.equal(fs.existsSync(autoRem.autostart.filePath), false);

  // H. Forget removes saved credentials cleanly
  const forgetRes = await (await fetch(`${compInfo.url}/api/forget`, {
    method: 'POST',
    headers: compHeaders,
    body: '{}',
  })).json();
  assert.equal(forgetRes.ok, true);
  assert.equal(forgetRes.status.paired, false);
  assert.equal(fs.existsSync(compConfigPath), false);

  // ---- Part 2: GET /api/team/mobile-qr RBAC, SVG QR & TeamSetupUI ----

  // Policy unit assertions
  assert.equal(policy.ACCOUNT_ROUTES['GET /api/team/mobile-qr'], 'index');
  const ownerId = { tier: 'owner', user: { id: 'o', role: 'owner', scope: 'household' } };
  const memberId = { tier: 'member', user: { id: 'm', role: 'member', scope: 'household' } };
  const guestId = { tier: 'member', user: { id: 'g', role: 'member', scope: 'guest' } };
  assert.equal(policy.checkRoute(ownerId, 'GET', '/api/team/mobile-qr', new URLSearchParams(), () => true).ok, true);
  assert.equal(policy.checkRoute(memberId, 'GET', '/api/team/mobile-qr', new URLSearchParams(), () => true).ok, true);
  assert.equal(policy.checkRoute(guestId, 'GET', '/api/team/mobile-qr', new URLSearchParams(), () => true).ok, false);
  assert.equal(policy.checkRoute(memberId, 'POST', '/api/team/mobile-qr', new URLSearchParams(), () => true).ok, false);

  // Owner fetches GET /api/team/mobile-qr on real Hub
  const ownerQrRes = await consoleFetch(`${hubBase}/api/team/mobile-qr`);
  assert.equal(ownerQrRes.status, 200, await ownerQrRes.clone().text());
  const qr = await ownerQrRes.json();
  assert.equal(qr.ok, true);
  assert.equal(qr.hubUrl, 'https://acme.rockfrog.team');
  assert.equal(qr.isHttps, true);
  assert.equal(qr.isLoopback, false);
  assert.equal(qr.oidcEnabled, false);
  assert.ok(qr.qrSvg.startsWith('<svg ') && qr.qrSvg.endsWith('</svg>'), 'qrSvg must be valid SVG');
  assert.match(qr.qrSvg, /<path d="M/);
  assert.ok(qr.androidApkUrl.startsWith('https://'));
  assert.equal(qr.android.deepLink, 'chattering://hub?url=https%3A%2F%2Facme.rockfrog.team');
  assert.ok(qr.android.apkQrSvg.startsWith('<svg ') && qr.android.apkQrSvg.endsWith('</svg>'));
  assert.equal(qr.iphonePwa.steps.length, 2);
  assert.match(qr.iphonePwa.steps[1], /Add to Home Screen/);
  assert.match(qr.companion.command, /chattering companion --hub https:\/\/acme\.rockfrog\.team/);
  assert.match(qr.companion.npxCommand, /npx /);

  // Create real non-admin Member (Alice) and Guest (Bob) on Hub
  const addMemberRes = await consoleFetch(`${hubBase}/api/users/add`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'MemberAlice' }),
  });
  assert.equal(addMemberRes.status, 200, await addMemberRes.clone().text());
  const memberTok = new URL((await addMemberRes.json()).inviteLink).searchParams.get('token');
  const memberSignIn = await fetch(`${hubBase}/?token=${encodeURIComponent(memberTok)}`, { redirect: 'manual' });
  const memberCookie = (memberSignIn.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(memberCookie);

  // Member CAN call GET /api/team/mobile-qr (200), but CANNOT call admin routes (403)!
  const memberQrRes = await fetch(`${hubBase}/api/team/mobile-qr`, { headers: { Cookie: memberCookie } });
  assert.equal(memberQrRes.status, 200);
  const memberQr = await memberQrRes.json();
  assert.equal(memberQr.hubUrl, 'https://acme.rockfrog.team');
  assert.ok(memberQr.qrSvg.startsWith('<svg '));

  const memberAdminDenied = await fetch(`${hubBase}/api/team/setup-status`, { headers: { Cookie: memberCookie } });
  assert.equal(memberAdminDenied.status, 403);

  // Create real Guest (Bob) via project invite on seeded `shared-proj`
  await waitFor(async () => {
    const rows = await (await consoleFetch(`${hubBase}/api/sessions`)).json();
    return Array.isArray(rows) && rows.some(s => s.project === 'shared-proj');
  }, 8000, 'seeded shared-proj indexed');
  const invGuestRes = await consoleFetch(`${hubBase}/api/invites`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ project: 'shared-proj', right: 'see', name: 'GuestBob' }),
  });
  assert.equal(invGuestRes.status, 200, await invGuestRes.clone().text());
  const guestSecret = new URL((await invGuestRes.json()).link).searchParams.get('invite');
  const guestClaim = await fetch(`${hubBase}/invite/claim`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ invite: guestSecret, name: 'GuestBob' }).toString(),
    redirect: 'manual',
  });
  const guestCookie = (guestClaim.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(guestCookie);

  // Guest MUST be refused on GET /api/team/mobile-qr (403)
  const guestQrRes = await fetch(`${hubBase}/api/team/mobile-qr`, { headers: { Cookie: guestCookie } });
  assert.equal(guestQrRes.status, 403);

  // Enable OIDC SSO on Hub (skip live probe) -> oidcEnabled flips to true!
  const wizSave = await consoleFetch(`${hubBase}/api/team/setup-wizard`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      skipSsoProbe: true,
      sso: {
        name: 'Acme Okta',
        issuer: 'https://acme.okta.com/oauth2/default',
        clientId: 'client-123',
      },
    }),
  });
  assert.equal(wizSave.status, 200, await wizSave.clone().text());
  const oidcQr = await (await fetch(`${hubBase}/api/team/mobile-qr`, { headers: { Cookie: memberCookie } })).json();
  assert.equal(oidcQr.oidcEnabled, true);
  assert.equal(oidcQr.oidcName, 'Acme Okta');

  // TeamSetupUI renders "Get Chattering on your phone & laptop" for BOTH admin and non-admin member!
  const uiSrc = fs.readFileSync(path.join(REPO_ROOT, 'team-setup-ui.js'), 'utf8');
  for (const canManageUsers of [true, false]) {
    const sandbox = {
      window: {},
      URLSearchParams,
      location: { origin: 'https://acme.rockfrog.team' },
      settingsState: { canManageUsers },
      fetch: async url => {
        if (url.startsWith('/api/team/mobile-qr')) return { ok: true, status: 200, json: async () => oidcQr };
        if (url.startsWith('/api/team/setup-status')) {
          return { ok: true, status: 200, json: async () => ({ checklist: [], domain: {}, isolation: {}, budgets: {}, sso: {}, backup: {}, users: [] }) };
        }
        if (url.startsWith('/api/team/relay')) return { ok: true, status: 200, json: async () => ({ state: 'disconnected', configured: false }) };
        return { ok: true, status: 200, json: async () => ({ entries: [], total: 0 }) };
      },
    };
    vm.runInNewContext(uiSrc, sandbox);
    const fakeRoot = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
    sandbox.window.TeamSetupUI.bindPane(fakeRoot);
    await waitFor(() => fakeRoot.innerHTML.includes('Get Chattering on your phone &amp; laptop'), 2000, `TeamSetupUI render (admin=${canManageUsers})`);
    assert.match(fakeRoot.innerHTML, /<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    assert.match(fakeRoot.innerHTML, /Download Android APK/);
    assert.match(fakeRoot.innerHTML, /Add to Home Screen/);
    assert.match(fakeRoot.innerHTML, /SSO · Acme Okta/);
    assert.match(fakeRoot.innerHTML, /chattering companion --hub https:\/\/acme\.rockfrog\.team/);
    if (!canManageUsers) {
      assert.equal(fakeRoot.innerHTML.includes('tswSaveWizard'), false, 'non-admin member must not see admin wizard controls');
    } else {
      assert.match(fakeRoot.innerHTML, /tswSaveWizard/);
    }
  }
});

// ============================================================================
// 6. Android Direct Company HTTPS + OIDC + QR Static Compatibility Audit
// ============================================================================

test('Android app supports direct company HTTPS Hubs, OIDC redirects, and Hub QR deep links', () => {
  const mainKt = fs.readFileSync(path.join(REPO_ROOT, 'android/app/src/main/java/app/rockfrog/chattering/MainActivity.kt'), 'utf8');
  const reachKt = fs.readFileSync(path.join(REPO_ROOT, 'android/app/src/main/java/app/rockfrog/chattering/ServerReach.kt'), 'utf8');
  const manifestXml = fs.readFileSync(path.join(REPO_ROOT, 'android/app/src/main/AndroidManifest.xml'), 'utf8');

  // 1. Empty-token probe accepts 401/403 so OIDC login page loads instead of failing with "token is wrong"
  assert.match(mainKt, /pin\.isEmpty\(\)\s*&&\s*\(probe\.status == 401 \|\| probe\.status == 403\)/);
  // 2. WebView strips `; wv)` UA token and keeps third-party cookies + CookieManager.flush()
  assert.match(mainKt, /replace\("; wv\)", "\)"\)/);
  assert.match(mainKt, /setAcceptThirdPartyCookies\(web,\s*true\)/);
  assert.match(mainKt, /CookieManager\.getInstance\(\)\.flush\(\)/);
  // 3. deviceScript() and sensitive AppBridge methods are scoped to Chattering's own origin (never third-party IdPs)
  assert.match(mainKt, /if \(isChatteringOrigin\(url\)\)/);
  assert.match(mainKt, /if \(!isChatteringOrigin\(currentPageUrl\)\) return/);
  // 4. Direct Company Hub QR / chattering://hub deep link supported in scanner, intent handling, and manifest
  assert.match(mainKt, /extractDirectHubUrl/);
  assert.match(reachKt, /fun normalizeHubOrigin/);
  assert.match(reachKt, /if \(isPrivateHost\(bareHost\)\) "http" else "https"/);
  assert.match(manifestXml, /android:scheme="chattering"\s+android:host="hub"/);
  assert.match(manifestXml, /android:scheme="https"\s+android:host="\*\.rockfrog\.team"/);
});
