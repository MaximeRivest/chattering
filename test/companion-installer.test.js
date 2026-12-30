'use strict';
// Comprehensive unit & integration tests for Zero-Terminal Native Desktop
// Companion Installers & One-Click Download UI (design/135):
//   1. parseCompanionLaunchArgs & chattering-companion:// deep-link parsing +
//      strict security rejection (javascript:, file:, data:, http://evil.com,
//      embedded credentials, metadata IPs, protocol-relative URLs, unknown actions).
//   2. companion-defaults.json resolution & https://chattering.rockfrog.ai default.
//   3. Single-instance lock & live /api/focus hand-off (second launch reuses running
//      daemon port, updates pre-filled Hub URL without ever auto-approving, recovers
//      from stale PID lock).
//   4. scripts/build-companion.js --dry-run (all 3 OS targets + deterministic asset
//      names + macOS Info.plist / Windows Inno ISS / Linux .desktop checks) AND
//      real local Linux staging smoke test booting BOTH companion/desktop-companion.js
//      AND v2/hands/worker.js directly from the staged bundle with zero missing requires.
//   5. companion/ui.html inline <script> validation via node:vm vm.Script.
//   6. One-Click OS-auto-detected Download UI (companion-download-ui.js,
//      hosted-hub-ui.js, team-setup-ui.js, v2/ui/remote-nodes-ui.js) +
//      CHATTERING_COMPANION_DOWNLOAD_BASE override + collapsed CLI <details>.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { spawn, spawnSync } = require('node:child_process');

const companionLib = require('../companion/desktop-companion.js');
const buildCompanionLib = require('../scripts/build-companion.js');
const companionDownloadUi = require('../companion-download-ui.js');
const teamAdminRoutes = require('../team-admin-routes.js');
const { chromiumAvailable, chromiumBinary, CHROMIUM_TEST_FLAGS } = require('./helpers/chromium.js');

const REPO_ROOT = path.join(__dirname, '..');

async function waitFor(fn, timeoutMs = 10000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      lastErr = err;
    }
    await new Promise(r => setTimeout(r, 60));
  }
  throw new Error(`Timed out waiting for ${label}${lastErr ? ': ' + lastErr.message : ''}`);
}

// ============================================================================
// 1. parseCompanionLaunchArgs & chattering-companion:// Deep-Link Security
// ============================================================================

test('parseCompanionLaunchArgs parses --hub, --deep-link, and chattering-companion://connect?hub=... cleanly', () => {
  // Standard deep link
  const r1 = companionLib.parseCompanionLaunchArgs([
    'chattering-companion://connect?hub=https%3A%2F%2Fchattering.rockfrog.ai',
  ]);
  assert.equal(r1.hub, 'https://chattering.rockfrog.ai');
  assert.equal(r1.hubSource, 'deep-link');
  assert.equal(r1.deepLink.action, 'connect');
  assert.equal(r1.deepLink.hubProvided, true);
  assert.equal(r1.openBrowser, true);
  assert.equal(r1.noBrowser, false);

  // Deep link with pasted Team Invite query/path strips secrets cleanly
  const r2 = companionLib.parseCompanionLaunchArgs([
    '--deep-link=chattering-companion://connect?hub=https%3A%2F%2Facme.rockfrog.team%2F%3Finvite%3Dsecret-xyz%23welcome',
  ]);
  assert.equal(r2.hub, 'https://acme.rockfrog.team');
  assert.equal(r2.deepLink.strippedInviteOrPath, true);
  assert.equal(r2.hub.includes('secret'), false);

  // Bare deep link without hub param simply opens UI without overriding default
  const r3 = companionLib.parseCompanionLaunchArgs(['chattering-companion://connect']);
  assert.equal(r3.hub, '');
  assert.equal(r3.deepLink.action, 'connect');
  assert.equal(r3.deepLink.hubProvided, false);

  // Loopback HTTP allowed for local dev/testing
  const r4 = companionLib.parseCompanionLaunchArgs([
    'chattering-companion://connect?hub=http%3A%2F%2F127.0.0.1%3A7433',
  ]);
  assert.equal(r4.hub, 'http://127.0.0.1:7433');

  // --hub flag + --open / --no-browser
  const r5 = companionLib.parseCompanionLaunchArgs(['--hub', 'acme.rockfrog.team', '--no-browser', '--port', '17555']);
  assert.equal(r5.hub, 'https://acme.rockfrog.team');
  assert.equal(r5.hubSource, 'flag');
  assert.equal(r5.openBrowser, false);
  assert.equal(r5.noBrowser, true);
  assert.equal(r5.port, 17555);

  const r6 = companionLib.parseCompanionLaunchArgs(['--no-browser', '--open']);
  assert.equal(r6.openBrowser, true);
  assert.equal(r6.noBrowser, false);
});

test('parseCompanionLaunchArgs & parseCompanionDeepLink reject malicious deep links and unsafe Hub URLs', () => {
  const maliciousLinks = [
    ['javascript scheme', 'chattering-companion://connect?hub=javascript:alert(1)'],
    ['encoded javascript', 'chattering-companion://connect?hub=javascript%3Aalert(document.domain)'],
    ['data URI', 'chattering-companion://connect?hub=data:text/html,%3Cscript%3Ealert(1)%3C/script%3E'],
    ['file URI', 'chattering-companion://connect?hub=file:///etc/passwd'],
    ['plaintext remote http', 'chattering-companion://connect?hub=http://evil.com'],
    ['plaintext remote IP', 'chattering-companion://connect?hub=http://203.0.113.10:7433'],
    ['embedded credentials in hub', 'chattering-companion://connect?hub=https://user:pass@acme.rockfrog.team'],
    ['embedded credentials on scheme', 'chattering-companion://user:pass@connect?hub=https://chattering.rockfrog.ai'],
    ['AWS/GCP metadata IPv4', 'chattering-companion://connect?hub=http://169.254.169.254/latest/meta-data/'],
    ['metadata IPv4 over HTTPS', 'chattering-companion://connect?hub=https://169.254.169.254/'],
    ['metadata decimal IPv4', 'chattering-companion://connect?hub=https://2852039166/'],
    ['metadata IPv4-mapped IPv6', 'chattering-companion://connect?hub=http://[::ffff:169.254.169.254]/'],
    ['metadata IPv6 AWS', 'chattering-companion://connect?hub=http://[fd00:ec2::254]/'],
    ['GCP metadata hostname', 'chattering-companion://connect?hub=https://metadata.google.internal/'],
    ['Alibaba metadata IP', 'chattering-companion://connect?hub=https://100.100.100.200/'],
    ['protocol-relative hub', 'chattering-companion://connect?hub=//evil.com'],
    ['triple-slash hub', 'chattering-companion://connect?hub=///evil.com'],
    ['unsupported action', 'chattering-companion://exec?hub=https://chattering.rockfrog.ai'],
  ];

  for (const [label, uri] of maliciousLinks) {
    assert.throws(
      () => companionLib.parseCompanionLaunchArgs([uri]),
      err => Boolean(err && err.message),
      `Must reject malicious deep link (${label}): ${uri}`
    );
  }

  // Also reject dangerous --hub values
  for (const badHub of [
    'javascript:alert(1)',
    'http://evil.com',
    'https://admin:secret@evil.com',
    'http://169.254.169.254/',
    '//evil.com',
  ]) {
    assert.throws(
      () => companionLib.parseCompanionLaunchArgs(['--hub', badHub]),
      err => Boolean(err && err.message),
      `Must reject unsafe --hub: ${badHub}`
    );
  }
});

// ============================================================================
// 2. companion-defaults.json Resolution & Hosted Default Fallback
// ============================================================================

test('readCompanionDefaults defaults to https://chattering.rockfrog.ai and honors valid companion-defaults.json', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-comp-defaults-'));
  try {
    // No defaults file present -> builtin https://chattering.rockfrog.ai
    const builtin = companionLib.readCompanionDefaults({
      execDir: tmp,
      appRoot: tmp,
      env: {},
    });
    assert.equal(builtin.hubUrl, 'https://chattering.rockfrog.ai');
    assert.equal(builtin.source, 'builtin');
    assert.equal(builtin.openBrowser, true);

    // Valid companion-defaults.json beside binary (e.g. IT-deployed company Hub)
    const defPath = path.join(tmp, 'companion-defaults.json');
    fs.writeFileSync(defPath, JSON.stringify({ hubUrl: 'https://bigspin.rockfrog.team/?invite=strip-me', openBrowser: true }));
    const fromFile = companionLib.readCompanionDefaults({ execDir: tmp, appRoot: tmp, env: {} });
    assert.equal(fromFile.hubUrl, 'https://bigspin.rockfrog.team');
    assert.equal(fromFile.source, 'file');
    assert.equal(fromFile.filePath, defPath);

    // Unsafe hubUrl in companion-defaults.json safely falls back to https://chattering.rockfrog.ai
    fs.writeFileSync(defPath, JSON.stringify({ hubUrl: 'http://evil.com', openBrowser: false }));
    const sanitized = companionLib.readCompanionDefaults({ execDir: tmp, appRoot: tmp, env: {} });
    assert.equal(sanitized.hubUrl, 'https://chattering.rockfrog.ai');
    assert.equal(sanitized.openBrowser, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ============================================================================
// 3. Single-Instance Lock & Live Deep-Link Focus Hand-Off
// ============================================================================

test('Single-instance lock detects running companion, hands off validated deep link without auto-approving, and cleans stale locks', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-comp-lock-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const cfgPath = path.join(tmp, 'remote-node.json');
  const lockPath = path.join(tmp, 'companion-instance.json');

  // Seed a stale lock with a dead PID -> must be recovered cleanly
  companionLib.writeInstanceLock(lockPath, {
    pid: 99999999,
    port: 17999,
    url: 'http://127.0.0.1:17999',
    focusToken: 'stale-token',
    configPath: cfgPath,
  });
  const staleProbe = await companionLib.probeRunningInstance(lockPath);
  assert.equal(staleProbe, null, 'stale lock must be detected and cleared');
  assert.equal(fs.existsSync(lockPath), false, 'stale lock file must be removed');

  // First launch via runCli (stayAlive: false returns the running companion handle)
  const openedUrls = [];
  const first = await companionLib.runCli(
    ['--port', '0', '--config', cfgPath, '--lock', lockPath, '--open'],
    {
      stayAlive: false,
      autoStartAgent: false,
      execDir: tmp,
      appRoot: tmp,
      env: {},
      outLog: () => {},
      log: () => {},
      openBrowserFn: u => { openedUrls.push(u); return true; },
    }
  );
  assert.equal(first.reused, false);
  assert.ok(first.port > 0);
  t.after(() => first.companion.close());

  assert.equal(openedUrls.length, 1);
  assert.equal(openedUrls[0], first.url);
  assert.equal(fs.existsSync(lockPath), true, 'lock file created on start');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(lockPath).mode & 0o777, 0o600, 'lock file must be 0600');
  }

  // Initial status defaults cleanly to https://chattering.rockfrog.ai
  const st0 = await (await fetch(`${first.url}/api/status`)).json();
  assert.equal(st0.ok, true);
  assert.equal(st0.initialHubUrl, 'https://chattering.rockfrog.ai');
  assert.equal(st0.paired, false);
  assert.equal(st0.focusSeq, 0);

  // Unauthenticated /api/focus must be refused (403)
  const unauthFocus = await fetch(`${first.url}/api/focus`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ hubUrl: 'https://evil.example' }),
  });
  assert.equal(unauthFocus.status, 403);

  // Authenticated /api/focus with unsafe URL must be refused (400)
  const badFocus = await fetch(`${first.url}/api/focus`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Companion-Focus-Token': first.companion.focusToken,
    },
    body: JSON.stringify({ hubUrl: 'http://evil.com' }),
  });
  assert.equal(badFocus.status, 400);

  // Second launch with a chattering-companion:// deep link MUST reuse the first instance!
  const second = await companionLib.runCli(
    ['--config', cfgPath, '--lock', lockPath, 'chattering-companion://connect?hub=https%3A%2F%2Facme.rockfrog.team'],
    {
      stayAlive: false,
      autoStartAgent: false,
      execDir: tmp,
      appRoot: tmp,
      env: {},
      outLog: () => {},
      log: () => {},
      openBrowserFn: u => { openedUrls.push(u); return true; },
    }
  );
  assert.equal(second.reused, true, 'second launch must detect and reuse running companion');
  assert.equal(second.port, first.port, 'second launch must return the existing instance port');
  assert.equal(openedUrls.length, 2, 'second launch must re-open existing local UI URL');
  assert.equal(openedUrls[1], first.url);

  // First instance now has pre-filled Hub URL updated, focusSeq incremented, and STILL never paired/auto-approved
  const st1 = await (await fetch(`${first.url}/api/status`)).json();
  assert.equal(st1.initialHubUrl, 'https://acme.rockfrog.team');
  assert.equal(st1.focusSeq, 1);
  assert.equal(st1.paired, false, 'deep link must NEVER auto-pair');
  assert.equal(st1.pairing.state, 'idle', 'deep link must NEVER auto-start or auto-approve pairing');

  // Closing removes lock file cleanly
  await first.companion.close();
  assert.equal(fs.existsSync(lockPath), false, 'lock file removed cleanly on close');
});

// ============================================================================
// 4. Native Companion Packager (--dry-run + Real Linux Staging Smoke Test)
// ============================================================================

test('scripts/build-companion.js --dry-run produces deterministic OS assets with zero server bloat & valid OS metadata', () => {
  const cliDry = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'build-companion.js'), '--dry-run'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  });
  assert.equal(cliDry.status, 0, cliDry.stderr);
  const parsed = JSON.parse(cliDry.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.defaultHubUrl, 'https://chattering.rockfrog.ai');
  assert.ok(parsed.files.includes('companion/desktop-companion.js'));
  assert.ok(parsed.files.includes('companion/ui.html'));
  assert.ok(parsed.files.includes('v2/hands/worker.js'));
  assert.ok(parsed.files.includes('v2/hands/remote-agent.js'));
  assert.ok(parsed.files.includes('meeting-capture-platform.js'));
  assert.ok(parsed.files.includes('chattering-node.js'));
  assert.equal(parsed.files.includes('server.js'), false, 'Hub server.js must NOT be bundled');
  assert.equal(parsed.files.includes('app.html'), false, 'Hub app.html must NOT be bundled');
  assert.equal(parsed.files.some(f => f.startsWith('runtime/node_modules/')), false, 'runtime/node_modules bloat must NOT be bundled');

  // Deterministic asset naming across all platforms
  assert.equal(buildCompanionLib.assetNameForTarget('macos', 'arm64'), 'Chattering-Companion-mac-arm64.dmg');
  assert.equal(buildCompanionLib.assetNameForTarget('macos', 'x64'), 'Chattering-Companion-mac-x64.dmg');
  assert.equal(buildCompanionLib.assetNameForTarget('win', 'x64'), 'Chattering-Companion-win-x64.exe');
  assert.equal(buildCompanionLib.assetNameForTarget('linux', 'x64'), 'Chattering-Companion-linux-x64.tar.gz');
  assert.equal(buildCompanionLib.assetNameForTarget('linux', 'arm64'), 'Chattering-Companion-linux-arm64.tar.gz');

  // macOS Info.plist registers LSUIElement + frog icon + chattering-companion:// URL scheme
  const plist = buildCompanionLib.renderMacInfoPlist({ version: '0.1.7' });
  assert.match(plist, /<key>CFBundleIdentifier<\/key><string>ai\.rockfrog\.chattering\.companion<\/string>/);
  assert.match(plist, /<key>LSUIElement<\/key><true\/>/);
  assert.match(plist, /<key>CFBundleURLTypes<\/key>/);
  assert.match(plist, /<string>chattering-companion<\/string>/);

  // Linux .desktop entry sets Terminal=false + x-scheme-handler/chattering-companion
  const desktop = buildCompanionLib.renderLinuxDesktopEntry({ installDir: '/opt/companion' });
  assert.match(desktop, /Terminal=false/);
  assert.match(desktop, /MimeType=x-scheme-handler\/chattering-companion;/);
  assert.match(desktop, /Exec="\/opt\/companion\/chattering-companion" %u/);

  // Windows Inno Setup script registers per-user HKCU chattering-companion:// protocol + zero UAC
  const iss = fs.readFileSync(path.join(REPO_ROOT, 'install', 'windows', 'companion.iss'), 'utf8');
  assert.match(iss, /PrivilegesRequired=lowest/);
  assert.match(iss, /Software\\Classes\\chattering-companion/);
  assert.match(iss, /Chattering Companion\.exe/);

  // GitHub Actions workflow publishes deterministic asset names on companion-v* & workflow_dispatch
  const wf = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'companion-release.yml'), 'utf8');
  assert.match(wf, /companion-v\*/);
  assert.match(wf, /workflow_dispatch/);
  assert.match(wf, /Chattering-Companion-mac-arm64\.dmg/);
  assert.match(wf, /Chattering-Companion-mac-x64\.dmg/);
  assert.match(wf, /Chattering-Companion-win-x64\.exe/);
  assert.match(wf, /Chattering-Companion-linux-x64\.tar\.gz/);
});

test('Linux staging smoke test: staged companion bundle boots desktop-companion.js and v2/hands/worker.js with zero missing requires', { timeout: 30000 }, async t => {
  const stageOut = fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-comp-stage-'));
  const isoHome = fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-comp-home-'));
  t.after(() => {
    fs.rmSync(stageOut, { recursive: true, force: true });
    fs.rmSync(isoHome, { recursive: true, force: true });
  });

  const built = buildCompanionLib.buildCompanion({
    target: 'linux',
    arch: process.arch === 'arm64' ? 'arm64' : 'x64',
    outDir: stageOut,
    stageOnly: true,
    includeNode: true,
    anyNode: true,
  });

  assert.equal(built.ok, true);
  assert.ok(fs.existsSync(built.stageDir));
  const bundledNode = path.join(built.stageDir, 'runtime', 'node', 'bin', 'node');
  assert.ok(fs.existsSync(bundledNode), 'bundled Node binary exists');
  assert.ok(fs.existsSync(path.join(built.stageDir, 'companion-defaults.json')), 'companion-defaults.json exists');
  assert.ok(fs.existsSync(path.join(built.stageDir, 'chattering-companion')), 'chattering-companion launcher exists');
  assert.ok(fs.existsSync(path.join(built.stageDir, 'chattering-companion.desktop')), '.desktop template exists');
  assert.ok(fs.existsSync(path.join(built.stageDir, 'install-companion.sh')), 'install-companion.sh exists');
  assert.equal(fs.existsSync(path.join(built.stageDir, 'server.js')), false, 'server.js excluded from staged bundle');

  // 1. Boot companion/desktop-companion.js directly using the staged bundle's own Node binary
  const cfgPath = path.join(isoHome, '.config', 'chattering', 'remote-node.json');
  const lockPath = path.join(isoHome, '.config', 'chattering', 'companion-instance.json');
  const child = spawn(bundledNode, [
    path.join(built.stageDir, 'companion', 'desktop-companion.js'),
    '--port', '0',
    '--no-browser',
    '--config', cfgPath,
    '--lock', lockPath,
  ], {
    cwd: built.stageDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      PATH: '/usr/bin:/bin',
      HOME: isoHome,
      XDG_CONFIG_HOME: path.join(isoHome, '.config'),
      XDG_DATA_HOME: path.join(isoHome, '.local', 'share'),
      XDG_CACHE_HOME: path.join(isoHome, '.cache'),
      CHATTERING_NO_BROWSER: '1',
    },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', d => { stdout += d; });
  child.stderr.on('data', d => { stderr += d; });
  t.after(() => {
    try { child.kill('SIGTERM'); } catch {}
  });

  const baseUrl = await waitFor(() => {
    if (child.exitCode !== null) {
      throw new Error(`Staged companion exited prematurely (${child.exitCode}): ${stderr}`);
    }
    const m = stdout.match(/running at (http:\/\/127\.0\.0\.1:\d+)/);
    return m ? m[1] : null;
  }, 10000, `staged companion ready (stderr=${stderr})`);

  const st = await (await fetch(`${baseUrl}/api/status`)).json();
  assert.equal(st.ok, true);
  assert.equal(st.paired, false);
  assert.equal(st.initialHubUrl, 'https://chattering.rockfrog.ai', 'staged bundle defaults to https://chattering.rockfrog.ai');

  const htmlRes = await fetch(`${baseUrl}/`);
  assert.equal(htmlRes.status, 200);
  const htmlText = await htmlRes.text();
  assert.match(htmlText, /Chattering Desktop Companion/);

  // Terminate cleanly
  child.kill('SIGTERM');
  await waitFor(() => child.exitCode !== null, 5000, 'staged companion exit');

  // 2. Also verify v2/hands/worker.js in the staged bundle boots with ZERO missing requires!
  const workerCheck = await new Promise((resolve, reject) => {
    const w = spawn(bundledNode, [path.join(built.stageDir, 'v2', 'hands', 'worker.js')], {
      cwd: built.stageDir,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: {
        PATH: '/usr/bin:/bin',
        HOME: isoHome,
      },
    });
    let wErr = '';
    w.stderr.on('data', d => { wErr += d; });
    const timer = setTimeout(() => {
      try { w.kill('SIGKILL'); } catch {}
      reject(new Error(`Staged worker timed out: ${wErr}`));
    }, 8000);
    w.on('message', msg => {
      if (msg && msg.type === 'ready') {
        w.send({ id: 1, op: 'whoami', args: [] });
      } else if (msg && msg.id === 1) {
        clearTimeout(timer);
        w.send({ type: 'shutdown' });
        resolve(msg);
      }
    });
    w.on('exit', code => {
      if (code && code !== 0) {
        clearTimeout(timer);
        reject(new Error(`Staged worker exited with code ${code}: ${wErr}`));
      }
    });
  });
  assert.equal(workerCheck.ok, true, 'staged v2/hands/worker.js booted and answered whoami cleanly');
});

// ============================================================================
// 5. companion/ui.html Inline <script> vm.Script Validation
// ============================================================================

test('companion/ui.html inline <script> compiles cleanly with node:vm vm.Script and handles focusSeq deep links', () => {
  const html = fs.readFileSync(path.join(REPO_ROOT, 'companion', 'ui.html'), 'utf8');
  const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)];
  assert.ok(scripts.length >= 1, 'companion/ui.html must include inline <script>');
  for (let i = 0; i < scripts.length; i++) {
    assert.doesNotThrow(
      () => new vm.Script(scripts[i][1], { filename: `companion/ui.html#script-${i}` }),
      `inline script #${i} must be valid JS`
    );
  }
  assert.match(html, /https:\/\/chattering\.rockfrog\.ai/);
  assert.match(html, /lastFocusSeq/);
  assert.match(html, /:root\[data-theme="light"\]/);
  assert.match(html, /:root\[data-theme="dark"\]/);
  assert.match(html, /:root\[data-theme="eink"\]/);
  assert.match(html, /data-theme-mode="binary"/);
});

// ============================================================================
// 6. One-Click OS-Detected Download UI & CHATTERING_COMPANION_DOWNLOAD_BASE
// ============================================================================

test('CompanionDownloadUI auto-detects Mac, Windows, and Linux, honors CHATTERING_COMPANION_DOWNLOAD_BASE, and hides CLI inside collapsed <details>', () => {
  // Server-side base resolution
  assert.equal(
    teamAdminRoutes.resolveCompanionDownloadBase('', {}),
    'https://github.com/MaximeRivest/chattering/releases/download/companion-latest'
  );
  assert.equal(
    teamAdminRoutes.resolveCompanionDownloadBase('', { CHATTERING_COMPANION_DOWNLOAD_BASE: 'https://downloads.rockfrog.ai/companion/' }),
    'https://downloads.rockfrog.ai/companion'
  );
  const meta = teamAdminRoutes.buildCompanionDownloadMeta({
    hubUrl: 'https://chattering.rockfrog.ai',
    env: { CHATTERING_COMPANION_DOWNLOAD_BASE: 'https://cdn.acme.test/companion' },
  });
  assert.equal(meta.deepLink, 'chattering-companion://connect?hub=https%3A%2F%2Fchattering.rockfrog.ai');
  assert.equal(meta.downloads.macArm64, 'https://cdn.acme.test/companion/Chattering-Companion-mac-arm64.dmg');
  assert.equal(meta.downloads.macX64, 'https://cdn.acme.test/companion/Chattering-Companion-mac-x64.dmg');
  assert.equal(meta.downloads.winX64, 'https://cdn.acme.test/companion/Chattering-Companion-win-x64.exe');
  assert.equal(meta.downloads.linuxX64, 'https://cdn.acme.test/companion/Chattering-Companion-linux-x64.tar.gz');

  // OS auto-detection across all 3 platforms
  const macHtml = companionDownloadUi.renderDownloadHtml({
    hubUrl: 'https://chattering.rockfrog.ai',
    navigatorObj: { platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' },
  });
  assert.match(macHtml, /Download Chattering Companion for Mac/);
  assert.match(macHtml, /Chattering-Companion-mac-arm64\.dmg/);
  assert.match(macHtml, /chattering-companion:\/\/connect\?hub=https%3A%2F%2Fchattering\.rockfrog\.ai/);
  assert.match(macHtml, /<details class="cdl-cli-details" data-companion-cli-details="1">/);
  assert.doesNotMatch(macHtml, /<details[^>]*\bopen\b/, 'CLI <details> must be collapsed by default');

  const winHtml = companionDownloadUi.renderDownloadHtml({
    hubUrl: 'https://chattering.rockfrog.ai',
    navigatorObj: { platform: 'Win32', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
  });
  assert.match(winHtml, /Download Chattering Companion for Windows/);
  assert.match(winHtml, /Chattering-Companion-win-x64\.exe/);

  const linuxHtml = companionDownloadUi.renderDownloadHtml({
    hubUrl: 'https://chattering.rockfrog.ai',
    navigatorObj: { platform: 'Linux x86_64', userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' },
  });
  assert.match(linuxHtml, /Download Chattering Companion for Linux/);
  assert.match(linuxHtml, /Chattering-Companion-linux-x64\.tar\.gz/);

  // Verify RemoteNodesUI renders OS download UI + collapsed CLI <details>
  const dlUiSrc = fs.readFileSync(path.join(REPO_ROOT, 'companion-download-ui.js'), 'utf8');
  const rnSrc = fs.readFileSync(path.join(REPO_ROOT, 'v2', 'ui', 'remote-nodes-ui.js'), 'utf8');
  const rnSandbox = {
    window: {},
    URL,
    location: { origin: 'https://chattering.rockfrog.ai' },
    settingsState: { companionDownloadBase: 'https://downloads.rockfrog.ai/companion' },
    navigator: { platform: 'Win32', userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
  };
  vm.runInNewContext(dlUiSrc, rnSandbox);
  vm.runInNewContext(rnSrc, rnSandbox);
  const rnHtml = rnSandbox.window.RemoteNodesUI.settingsHtml();
  assert.match(rnHtml, /Download Chattering Companion for Windows/);
  assert.match(rnHtml, /https:\/\/downloads\.rockfrog\.ai\/companion\/Chattering-Companion-win-x64\.exe/);
  assert.match(rnHtml, /chattering-companion:\/\/connect\?hub=https%3A%2F%2Fchattering\.rockfrog\.ai/);
  assert.match(rnHtml, /<details class="rn-cli-details" data-companion-cli-details="1">/);
  assert.doesNotMatch(rnHtml, /<details[^>]*\bopen\b/, 'RemoteNodesUI CLI <details> must be collapsed by default');
});

// ============================================================================
// 7. Live Headless Chromium Check: companion/ui.html Default + Live Deep-Link
//    Focus Update Across Light, Dark, and Binary E-Ink Themes
// ============================================================================

test('Headless Chromium: companion/ui.html pre-fills https://chattering.rockfrog.ai, updates live on /api/focus, and renders cleanly in Light/Dark/E-Ink', { timeout: 30000 }, async t => {
  if (!chromiumAvailable()) return;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-comp-chrome-'));
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-comp-profile-'));
  t.after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.rmSync(userDataDir, { recursive: true, force: true });
  });

  const comp = companionLib.createDesktopCompanion({
    port: 0,
    configPath: path.join(tmp, 'remote-node.json'),
    lockPath: path.join(tmp, 'companion-instance.json'),
    homeDir: tmp,
    autoStartAgent: false,
  });
  const info = await comp.start();
  t.after(() => comp.close());

  const proc = spawn(chromiumBinary(), [
    ...CHROMIUM_TEST_FLAGS,
    `--user-data-dir=${userDataDir}`,
    '--remote-debugging-port=0',
    '--window-size=1024,800',
    info.url + '/',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  proc.stderr.on('data', b => { stderr += b; });
  t.after(async () => {
    try { proc.kill('SIGTERM'); } catch {}
    await new Promise(r => setTimeout(r, 120));
    try { proc.kill('SIGKILL'); } catch {}
  });

  const wsBase = await waitFor(() => {
    const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
    return m ? m[1] : null;
  }, 8000, 'Chromium DevTools');
  const debugOrigin = wsBase.replace(/^ws:/, 'http:').replace(/\/devtools\/.*$/, '');
  const pageWsUrl = await waitFor(async () => {
    const list = await (await fetch(debugOrigin + '/json/list')).json();
    const page = list.find(x => x.type === 'page' && x.webSocketDebuggerUrl);
    return page ? page.webSocketDebuggerUrl : null;
  }, 6000, 'Chromium page target');

  const ws = new WebSocket(pageWsUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  t.after(() => { try { ws.close(); } catch {} });

  let nextId = 1;
  const pending = new Map();
  const pageErrors = [];
  ws.addEventListener('message', ev => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else resolve(msg.result);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      pageErrors.push(msg.params.exceptionDetails?.exception?.description || 'exception');
    }
  });
  const cmd = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evalJs = async expr => {
    const r = await cmd('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result ? r.result.value : undefined;
  };

  await cmd('Runtime.enable');
  await waitFor(async () => (await evalJs(`document.getElementById('hubUrlInput')?.value || ''`)) === 'https://chattering.rockfrog.ai', 8000, 'initial https://chattering.rockfrog.ai pre-fill');

  // Verify Light, Dark, and Binary E-Ink themes in companion/ui.html
  for (const theme of ['light', 'dark', 'eink']) {
    await evalJs(`document.querySelector('[data-theme-choice="${theme}"]').click()`);
    const probe = await evalJs(`(() => {
      const btn = document.getElementById('connectLaptopBtn');
      const card = document.getElementById('connectionCard');
      return {
        theme: document.documentElement.dataset.theme || '',
        mode: document.documentElement.dataset.themeMode || '',
        btnBg: getComputedStyle(btn).backgroundColor,
        btnColor: getComputedStyle(btn).color,
        cardBorder: getComputedStyle(card).borderTopWidth,
      };
    })()`);
    assert.equal(probe.theme, theme);
    assert.notEqual(probe.btnBg, probe.btnColor, `Connect Laptop button readable in ${theme}`);
    if (theme === 'eink') {
      assert.equal(probe.mode, 'binary');
      assert.equal(probe.cardBorder, '2px');
    }
  }

  // Trigger a live deep-link handoff via /api/focus -> open browser tab updates Hub URL automatically!
  const focusRes = await fetch(`${info.url}/api/focus`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Companion-Focus-Token': info.focusToken,
    },
    body: JSON.stringify({ hubUrl: 'https://bigspin.rockfrog.team' }),
  });
  assert.equal(focusRes.status, 200);

  await waitFor(async () => (await evalJs(`document.getElementById('hubUrlInput')?.value || ''`)) === 'https://bigspin.rockfrog.team', 8000, 'live focusSeq update to https://bigspin.rockfrog.team');
  const noticeText = await evalJs(`document.querySelector('.notice.ok')?.textContent || ''`);
  assert.match(noticeText, /Pre-filled Hub URL https:\/\/bigspin\.rockfrog\.team/);
  assert.deepEqual(pageErrors, [], 'zero uncaught JS exceptions in companion/ui.html');
});
