'use strict';
// Comprehensive tests for Wave 1 · Mission R1 (design/131):
//   1. Allowlist enforcement & shell-metacharacter rejection (400)
//   2. Owner-only RBAC (403 for member & guest on catalog, install, onboarding routes)
//   3. Mocked managed-prefix install (`execFile`, zero sudo) + immediate `v2/hands/adapters/registry.js`
//      & `/api/v2/agents` discovery + idempotent repeat install
//   4. Real headless Chromium UI tests:
//      - Fresh solo install auto-opens 4-step wizard, creates starter folder, installs Claude Code
//        in one click, renders live Anywhere QR code, completes Step 4 (`soloOnboardingDone = true`),
//        and renders cleanly in Light, Dark, and Binary E-Ink with zero console errors & zero failed API calls
//      - Existing user with history auto-skips wizard; Settings → AI accounts & Settings → agents
//        render Harness Installer cards and allow re-opening the 60-second setup wizard

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');

const { homeEnv } = require('./helpers/home-env.js');
const { chromiumAvailable } = require('./helpers/chromium.js');
const { viewerBrowser } = require('./helpers/viewer-browser.js');
const { stopAndRemove } = require('./helpers/cleanup.js');
const installerLib = require('../harness-installer.js');
const registry = require('../v2/hands/adapters/registry.js');

const REPO_ROOT = path.join(__dirname, '..');

async function freePort() {
  const s = net.createServer();
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  const port = s.address().port;
  await new Promise(r => s.close(r));
  return port;
}

function cleanPathWithoutUserAgents(extraFront = []) {
  const raw = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const filtered = raw.filter(dir => {
    // Strip directories where claude or codex exist on the host so tests start clean.
    for (const bin of ['claude', 'codex']) {
      try {
        fs.accessSync(path.join(dir, bin), fs.constants.X_OK);
        return false;
      } catch {}
    }
    return true;
  });
  const nodeDir = path.dirname(process.execPath);
  return [...new Set([...extraFront, nodeDir, ...filtered])].join(path.delimiter);
}

// Writes a deterministic fake `npm` script that records its exact argv and
// installs a mock executable binary into `<prefix>/node_modules/.bin/<bin>`.
function createMockNpm(binDir, logFile) {
  fs.mkdirSync(binDir, { recursive: true });
  const npmPath = path.join(binDir, 'npm');
  const script = `#!${process.execPath}
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const argv = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(argv) + '\\n');
const pIdx = argv.indexOf('--prefix');
const prefix = pIdx >= 0 ? argv[pIdx + 1] : process.cwd();
const pkg = argv[argv.length - 1] || '';
let binName = null;
let verStr = '1.0.0-mock';
if (pkg === '@anthropic-ai/claude-code') {
  binName = 'claude';
  verStr = '1.9.9-mock (Claude Code)';
} else if (pkg === '@openai/codex') {
  binName = 'codex';
  verStr = '0.99.0-mock (codex)';
} else {
  process.stderr.write('unexpected package: ' + pkg + '\\n');
  process.exit(2);
}
console.log('npm http fetch GET 200 https://registry.npmjs.org/' + pkg);
console.log('added 1 package in 120ms');
const outBinDir = path.join(prefix, 'node_modules', '.bin');
fs.mkdirSync(outBinDir, { recursive: true });
const pkgDir = path.join(prefix, 'node_modules', ...pkg.split('/'));
fs.mkdirSync(pkgDir, { recursive: true });
fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ name: pkg, version: verStr.split(' ')[0] }));
const binFile = path.join(outBinDir, binName);
fs.writeFileSync(binFile, '#!${process.execPath}\\nconsole.log(' + JSON.stringify(verStr) + ');\\n', { mode: 0o755 });
fs.chmodSync(binFile, 0o755);
`;
  fs.writeFileSync(npmPath, script, { mode: 0o755 });
  fs.chmodSync(npmPath, 0o755);
  return npmPath;
}

test('allowlist unit checks reject unknown harnesses and shell metacharacters', () => {
  for (const valid of ['pi', 'claude', 'codex', 'agy', 'muse']) {
    const res = installerLib.validateHarnessId(valid);
    assert.equal(res.ok, true, valid + ' should be allowlisted');
    assert.equal(res.id, valid);
  }
  const bad = [
    '',
    ' ',
    null,
    undefined,
    123,
    'bash',
    'curl',
    'evil-pkg',
    'CLAUDE',
    'claude;id',
    'claude && whoami',
    'claude | cat /etc/passwd',
    '$(id)',
    '`id`',
    '../codex',
    'claude\nid',
    'claude --eval',
    '__proto__',
    'constructor',
  ];
  for (const item of bad) {
    const res = installerLib.validateHarnessId(item);
    assert.equal(res.ok, false, `must reject ${JSON.stringify(item)}`);
  }
});

test('server API: allowlist 400s, owner-only RBAC 403s, mocked managed-prefix install & live v2 discovery', { timeout: 60000 }, async t => {
  const homeBase = path.join(os.homedir(), '.cache');
  fs.mkdirSync(homeBase, { recursive: true });
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(homeBase, '.solo-onboard-api-')));
  const dataDir = path.join(home, 'data');
  const mockBinDir = path.join(home, 'mock-bin');
  const npmLogFile = path.join(home, 'npm-invocations.jsonl');
  createMockNpm(mockBinDir, npmLogFile);

  const agentDir = path.join(home, '.pi', 'agent');
  fs.mkdirSync(path.join(agentDir, 'sessions'), { recursive: true });
  // Seed a project under non-tmp? We only need a project folder for guest invite; seed a v1 session.
  const projDir = path.join(home, 'work');
  fs.mkdirSync(projDir, { recursive: true });
  const sessDir = path.join(agentDir, 'sessions', 's1');
  fs.mkdirSync(sessDir, { recursive: true });
  fs.writeFileSync(path.join(sessDir, 'seed.jsonl'), [
    { type: 'session', version: 3, id: 'seed', cwd: projDir },
    { type: 'message', id: 'u1', timestamp: '2026-10-01T12:00:00Z', message: { role: 'user', content: [{ type: 'text', text: 'seed' }] } },
  ].map(JSON.stringify).join('\n') + '\n');

  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const token = 'solo-api-owner-token';
  const cleanPath = cleanPathWithoutUserAgents([mockBinDir]);
  let serverLog = '';
  const serverEnv = {
    ...process.env,
    ...homeEnv(home),
    PATH: cleanPath,
    PORT: String(port),
    CHATTERING_HOST: '127.0.0.1',
    CHATTERING_TLS_PORT: '0',
    CHATTERING_PREVIEW_PORT: '0',
    CHATTERING_PREVIEW_TLS_PORT: '0',
    CHATTERING_PUBLIC_URL: '',
    CHATTERING_TOKEN: token,
    CHATTERING_NO_WATCH: '1',
    CHATTERING_NO_SYNC: '1',
    CHATTERING_DISABLE_DELEGATION_CALLBACKS: '1',
    CHATTERING_DATA_DIR: dataDir,
    CHATTERING_CACHE_DIR: path.join(home, 'cache'),
    CHATTERING_CHECKPOINT_DIR: path.join(home, 'checkpoints'),
    CHATTERING_DELEGATION_ROOT: path.join(home, 'delegations'),
    PI_CODING_AGENT_DIR: agentDir,
    PI_AGENT_DIR: agentDir,
  };
  delete serverEnv.CHATTERING_CLAUDE;
  delete serverEnv.CHATTERING_CODEX;

  const child = spawn(process.execPath, ['server.js'], {
    cwd: REPO_ROOT,
    env: serverEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', d => { serverLog += d; });
  child.stderr.on('data', d => { serverLog += d; });
  t.after(async () => { await stopAndRemove(child, home); });

  const ownerHeaders = { Authorization: `Bearer ${token}`, Origin: base };
  let ready = false;
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(base + '/health');
      if (r.ok) { ready = true; break; }
    } catch {}
    if (child.exitCode !== null) break;
    await new Promise(r => setTimeout(r, 100));
  }
  assert.ok(ready, 'server started: ' + serverLog);

  const callAs = async (headers, method, urlPath, body) => {
    const r = await fetch(base + urlPath, {
      method,
      headers: {
        ...headers,
        Origin: base,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let data = null;
    try { data = JSON.parse(text); } catch {}
    return { status: r.status, data, text };
  };

  // 1. Catalog before install: pi is bundled & installed; claude & codex are npm-managed & not installed; agy & muse are manual
  const catBefore = await callAs(ownerHeaders, 'GET', '/api/harnesses/catalog');
  assert.equal(catBefore.status, 200, catBefore.text);
  assert.equal(catBefore.data.npmAvailable, true);
  const byIdBefore = Object.fromEntries(catBefore.data.harnesses.map(h => [h.id, h]));
  assert.equal(byIdBefore.pi.installability, 'bundled');
  assert.equal(byIdBefore.pi.installed, true);
  assert.equal(byIdBefore.claude.installability, 'npm-managed');
  assert.equal(byIdBefore.claude.installed, false);
  assert.equal(byIdBefore.codex.installability, 'npm-managed');
  assert.equal(byIdBefore.codex.installed, false);
  assert.equal(byIdBefore.agy.installability, 'manual');
  assert.equal(byIdBefore.muse.installability, 'manual');
  assert.ok(byIdBefore.agy.installGuide && byIdBefore.muse.installGuide);

  // Confirm registry.discoverAll before install reports claude as not installed
  const regBefore = await registry.discoverAll({ env: serverEnv, refresh: true });
  const claudeRegBefore = regBefore.find(c => c.agentId === 'claude');
  assert.ok(claudeRegBefore, 'registry includes claude entry');
  assert.equal(claudeRegBefore.available, false);
  assert.match(claudeRegBefore.unavailableReason || '', /not installed/i);

  // 2. Allowlist rejection (400) for unknown names, shell metacharacters, and non-npm-managed harnesses
  for (const badHarness of ['evil', 'bash', 'claude;id', 'claude && whoami', '$(id)', '`id`', '../codex', 'claude|cat', 'pi', 'agy', 'muse', '']) {
    const res = await callAs(ownerHeaders, 'POST', '/api/harnesses/install', { harness: badHarness });
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(badHarness)}, got ${res.status}: ${res.text}`);
  }
  assert.equal(fs.existsSync(npmLogFile), false, 'rejected requests must never spawn npm');

  // 3. Owner-only RBAC (403 for member & guest)
  const addMember = await callAs(ownerHeaders, 'POST', '/api/users/add', { name: 'MemberAlice' });
  assert.equal(addMember.status, 200, addMember.text);
  const memberTok = new URL(addMember.data.inviteLink).searchParams.get('token');
  const memberSignIn = await fetch(base + '/?token=' + encodeURIComponent(memberTok), { redirect: 'manual' });
  const memberCookie = (memberSignIn.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(memberCookie);
  const memberHeaders = { Cookie: memberCookie };

  const invGuest = await callAs(ownerHeaders, 'POST', '/api/invites', { project: 'work', right: 'see', name: 'GuestBob' });
  assert.equal(invGuest.status, 200, invGuest.text);
  const guestSecret = new URL(invGuest.data.link).searchParams.get('invite');
  const guestClaim = await fetch(base + '/invite/claim', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base },
    body: new URLSearchParams({ invite: guestSecret, name: 'GuestBob' }).toString(),
    redirect: 'manual',
  });
  const guestCookie = (guestClaim.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(guestCookie);
  const guestHeaders = { Cookie: guestCookie };

  for (const [label, hdrs] of [['member', memberHeaders], ['guest', guestHeaders]]) {
    const rCat = await callAs(hdrs, 'GET', '/api/harnesses/catalog');
    assert.equal(rCat.status, 403, `${label} must get 403 on GET /api/harnesses/catalog`);
    const rInst = await callAs(hdrs, 'POST', '/api/harnesses/install', { harness: 'claude' });
    assert.equal(rInst.status, 403, `${label} must get 403 on POST /api/harnesses/install`);
    const rOnb = await callAs(hdrs, 'POST', '/api/settings/solo-onboarding', { done: true });
    assert.equal(rOnb.status, 403, `${label} must get 403 on POST /api/settings/solo-onboarding`);
  }

  // 4. Mocked managed-prefix install of `claude` -> verifies safe argv + immediate discovery
  const instRes = await callAs(ownerHeaders, 'POST', '/api/harnesses/install', { harness: 'claude' });
  assert.equal(instRes.status, 202, instRes.text);
  assert.equal(instRes.data.ok, true);
  assert.equal(instRes.data.harness, 'claude');
  assert.equal(instRes.data.job.status, 'running');

  let claudeAfter = null;
  for (let i = 0; i < 80; i++) {
    const c = await callAs(ownerHeaders, 'GET', '/api/harnesses/catalog');
    assert.equal(c.status, 200);
    const entry = c.data.harnesses.find(h => h.id === 'claude');
    if (entry && entry.job && entry.job.status !== 'running') {
      claudeAfter = entry;
      break;
    }
    await new Promise(r => setTimeout(r, 100));
  }
  assert.ok(claudeAfter, 'install job finished');
  assert.equal(claudeAfter.job.status, 'done', JSON.stringify(claudeAfter.job));
  assert.equal(claudeAfter.installed, true);
  assert.equal(claudeAfter.managed, true);
  assert.equal(claudeAfter.source, 'managed');
  assert.equal(claudeAfter.version, '1.9.9-mock (Claude Code)');

  // Check exact npm argv (no shell metacharacters, pinned allowlisted package, managed prefix)
  const npmCalls = fs.readFileSync(npmLogFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(npmCalls.length, 1);
  assert.deepEqual(npmCalls[0], [
    'install',
    '--prefix',
    path.join(dataDir, 'harnesses'),
    '--no-audit',
    '--no-fund',
    '--no-save',
    '--loglevel=info',
    '@anthropic-ai/claude-code',
  ]);

  // Verify `v2/hands/adapters/registry.js` discovers the managed binary immediately!
  const regAfter = await registry.discoverAll({ env: { ...serverEnv, ANTHROPIC_API_KEY: 'sk-test-mock' }, refresh: true });
  const claudeRegAfter = regAfter.find(c => c.agentId === 'claude');
  assert.ok(claudeRegAfter, 'registry discovers managed claude');
  assert.equal(claudeRegAfter.available, true, JSON.stringify(claudeRegAfter));
  assert.equal(claudeRegAfter.version, '1.9.9-mock (Claude Code)');

  // Verify live running server `/api/v2/agents?refresh=1` ALSO discovers the newly installed claude without restart!
  const agentsAfter = await callAs(ownerHeaders, 'GET', '/api/v2/agents?refresh=1');
  assert.equal(agentsAfter.status, 200, agentsAfter.text);
  const v2Claude = (agentsAfter.data.connections || []).find(c => c.agentId === 'claude');
  assert.ok(v2Claude, 'live /api/v2/agents includes claude');
  assert.equal(v2Claude.version, '1.9.9-mock (Claude Code)');
  assert.doesNotMatch(v2Claude.unavailableReason || '', /not installed/i);

  // 5. Idempotent second install returns 200 alreadyInstalled without re-running npm
  const repeat = await callAs(ownerHeaders, 'POST', '/api/harnesses/install', { harness: 'claude' });
  assert.equal(repeat.status, 200, repeat.text);
  assert.equal(repeat.data.alreadyInstalled, true);
  assert.equal(fs.readFileSync(npmLogFile, 'utf8').trim().split('\n').length, 1, 'idempotent install did not re-run npm');

  // 6. Owner can update soloOnboardingDone flag
  const doneRes = await callAs(ownerHeaders, 'POST', '/api/settings/solo-onboarding', { done: true });
  assert.equal(doneRes.status, 200, doneRes.text);
  assert.equal(doneRes.data.settings.soloOnboardingDone, true);
});

test('browser E2E: 4-step solo wizard walkthrough + Light, Dark, and Binary E-Ink themes with zero errors', { skip: !chromiumAvailable() && 'chromium is not installed', timeout: 120000 }, async t => {
  const homeBase = path.join(os.homedir(), '.cache');
  fs.mkdirSync(homeBase, { recursive: true });
  const mockRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'solo-ui-npm-'));
  const npmLog = path.join(mockRoot, 'npm.log');
  createMockNpm(mockRoot, npmLog);
  t.after(() => { try { fs.rmSync(mockRoot, { recursive: true, force: true }); } catch {} });

  const b = await viewerBrowser(t, {
    homeBase,
    fixture: false,
    firstRun: true,
    env: {
      PATH: cleanPathWithoutUserAgents([mockRoot]),
      CHATTERING_CLAUDE: '',
      CHATTERING_CODEX: '',
    },
  });
  const { evaluate: ev, until } = b;

  // Capture browser console errors and failed HTTP API calls (>= 400)
  const consoleErrors = [];
  const failedApi = [];
  const reqUrls = new Map();
  await b.command('Log.enable');
  b.onEvent(m => {
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      consoleErrors.push((m.params.args || []).map(a => a.value || a.description || '').join(' '));
    }
    if (m.method === 'Log.entryAdded' && m.params.entry && m.params.entry.level === 'error') {
      consoleErrors.push(m.params.entry.text || 'log error');
    }
    if (m.method === 'Network.requestWillBeSent') {
      reqUrls.set(m.params.requestId, m.params.request.url);
    }
    if (m.method === 'Network.responseReceived') {
      const url = m.params.response.url || reqUrls.get(m.params.requestId) || '';
      const status = m.params.response.status;
      if (status >= 400 && url.includes('/api/')) {
        failedApi.push({ url, status });
      }
    }
  });

  // 1. Fresh empty solo install auto-opens Step 1 of the 4-step wizard
  await until(`document.querySelector('[data-solo-wizard="1"] .so-wizard[data-so-step="1"]')`, 'solo wizard auto-opens at Step 1');

  // Verify Light, Dark, and Binary E-Ink theme rendering cleanly on Step 1
  for (const [themeId, expectedMode] of [['rockfrog-light', 'color'], ['rockfrog-dark', 'color'], ['eink', 'binary']]) {
    await ev(`selectTheme(${JSON.stringify(themeId)})`);
    await until(`document.documentElement.dataset.theme === ${JSON.stringify(themeId)}`, `theme switched to ${themeId}`);
    const probe = await ev(`(() => {
      const wiz = document.querySelector('.so-wizard');
      const btn = document.querySelector('.so-btn.primary');
      const csWiz = getComputedStyle(wiz);
      const csBtn = getComputedStyle(btn);
      const rect = wiz.getBoundingClientRect();
      return {
        mode: document.documentElement.dataset.themeMode || '',
        w: Math.round(rect.width),
        h: Math.round(rect.height),
        wizBg: csWiz.backgroundColor,
        wizBorder: csWiz.borderTopWidth,
        btnBg: csBtn.backgroundColor,
        btnColor: csBtn.color,
      };
    })()`);
    assert.equal(probe.mode, expectedMode, `theme ${themeId} mode`);
    assert.ok(probe.w >= 300 && probe.h >= 250, `wizard visible in ${themeId}: ${JSON.stringify(probe)}`);
    assert.notEqual(probe.btnBg, probe.btnColor, `primary button readable contrast in ${themeId}`);
    if (themeId === 'eink') {
      assert.equal(probe.wizBorder, '2px', 'Binary E-Ink uses crisp 2px border');
    }
  }
  await ev(`selectTheme('rockfrog-light')`);

  // Step 1: default starter folder is getting-started -> click Create folder & continue -> moves to Step 2
  assert.equal(await ev(`document.querySelector('#soFolderName').value`), 'getting-started');
  await ev(`document.querySelector('[data-so-step1-next]').click()`);
  await until(`document.querySelector('.so-wizard[data-so-step="2"]')`, 'advanced to Step 2 after creating starter folder');

  // Step 2: bundled Pi is ready, Claude & Codex have one-click Install buttons, Settings → AI accounts link exists
  await until(`document.querySelector('[data-hi-card="pi"]') && document.querySelector('[data-hi-install="claude"]') && document.querySelector('[data-hi-install="codex"]')`, 'Step 2 shows Pi + Claude/Codex install cards');
  assert.match(await ev(`document.querySelector('[data-hi-card="pi"]').textContent`), /Bundled · Ready/);
  assert.ok(await ev(`!!document.querySelector('[data-so-open-ai-settings]')`), 'Settings → AI accounts link exists');

  // Click one-click Install for Claude Code -> verify it transitions to Installed ✓ live!
  await ev(`document.querySelector('[data-hi-install="claude"]').click()`);
  await until(`/Installed ✓/.test(document.querySelector('[data-hi-card="claude"]')?.textContent || '')`, 'Claude Code flips to Installed ✓ live');
  assert.match(await ev(`document.querySelector('[data-hi-card="claude"]').textContent`), /1\.9\.9-mock/);

  // Advance to Step 3 (Pair your phone)
  await ev(`document.querySelector('[data-so-next]').click()`);
  await until(`document.querySelector('.so-wizard[data-so-step="3"]')`, 'advanced to Step 3');
  await until(`document.querySelector('[data-so-qr="1"] svg')`, 'live Anywhere QR SVG rendered in Step 3');

  // Verify QR box keeps pure white quiet-zone even in Dark and Binary E-Ink themes
  for (const themeId of ['rockfrog-dark', 'eink', 'rockfrog-light']) {
    await ev(`selectTheme(${JSON.stringify(themeId)})`);
    const qrBg = await ev(`getComputedStyle(document.querySelector('.so-qr-box')).backgroundColor`);
    assert.equal(qrBg, 'rgb(255, 255, 255)', `QR box stays pure white in ${themeId}`);
  }
  const step3Text = await ev(`document.querySelector('.so-wizard').textContent`);
  assert.match(step3Text, /iPhone.*PWA/i);
  assert.match(step3Text, /Android.*APK/i);

  // Click "Skip for now" -> advances to Step 4
  await ev(`document.querySelector('[data-so-skip-phone]').click()`);
  await until(`document.querySelector('.so-wizard[data-so-step="4"]')`, 'advanced to Step 4');
  const step4Text = await ev(`document.querySelector('.so-wizard').textContent`);
  assert.match(step4Text, /getting-started/);
  assert.match(step4Text, /Claude Code/);

  // Click "Start your first chat" -> marks soloOnboardingDone = true, closes wizard, opens fresh chat
  await ev(`document.querySelector('[data-so-finish]').click()`);
  await until(`!document.querySelector('[data-solo-wizard="1"]')`, 'wizard closed after finishing Step 4');

  const settingsAfter = await (await fetch(b.base + '/api/settings', { headers: b.auth })).json();
  assert.equal(settingsAfter.settings.soloOnboardingDone, true, 'soloOnboardingDone persisted as true');

  assert.deepEqual(b.exceptions.filter(e => !/ResizeObserver/.test(e)), [], 'zero uncaught page exceptions');
  assert.deepEqual(consoleErrors, [], 'zero console errors');
  assert.deepEqual(failedApi, [], 'zero broken API calls: ' + JSON.stringify(failedApi));
});

test('browser E2E: existing user auto-skips wizard; Settings AI accounts & agents expose Harness Installer + re-open', { skip: !chromiumAvailable() && 'chromium is not installed', timeout: 120000 }, async t => {
  const b = await viewerBrowser(t, {
    fixture: true,   // existing conversation present!
    firstRun: true,  // even with soloOnboardingDone: false, existing history auto-skips!
  });
  const { evaluate: ev, until } = b;

  const consoleErrors = [];
  const failedApi = [];
  b.onEvent(m => {
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
      consoleErrors.push((m.params.args || []).map(a => a.value || a.description || '').join(' '));
    }
    if (m.method === 'Network.responseReceived' && m.params.response.status >= 400 && (m.params.response.url || '').includes('/api/')) {
      failedApi.push({ url: m.params.response.url, status: m.params.response.status });
    }
  });

  // Wait for home & settings to load; verify solo wizard did NOT auto-open
  await until(`typeof settingsState === 'object' && !!settingsState && sessionsLoaded && projectFoldsLoaded`, 'home loaded');
  await new Promise(r => setTimeout(r, 250));
  assert.equal(await ev(`!!document.querySelector('[data-solo-wizard="1"]')`), false, 'existing user with conversations auto-skips solo wizard');

  // Open Settings → AI accounts -> Harness Installer cards + Re-open wizard button present
  await ev(`showSettingsPane('ai')`);
  await until(`document.querySelector('#harnessInstallerHost [data-hi-card="pi"]') && document.querySelector('#harnessInstallerHost [data-so-open-wizard]')`, 'Settings → AI accounts mounts Harness Installer + re-open button');

  // Open Settings → agents -> Harness Installer cards + Re-open wizard button present
  await ev(`showSettingsPane('agents')`);
  await until(`document.querySelector('#harnessInstallerAgentsHost [data-hi-card="pi"]') && document.querySelector('#harnessInstallerAgentsHost [data-so-open-wizard]')`, 'Settings → agents mounts Harness Installer + re-open button');

  // Re-open the 60-second setup wizard from Settings → agents
  await ev(`document.querySelector('#harnessInstallerAgentsHost [data-so-open-wizard]').click()`);
  await until(`document.querySelector('[data-solo-wizard="1"] .so-wizard[data-so-step="1"]')`, 'wizard re-opened cleanly from Settings');

  // Dismiss via Close button
  await ev(`document.querySelector('[data-solo-wizard="1"] .so-close').click()`);
  await until(`!document.querySelector('[data-solo-wizard="1"]')`, 'wizard dismissed cleanly');

  assert.deepEqual(b.exceptions.filter(e => !/ResizeObserver/.test(e)), [], 'zero uncaught page exceptions');
  assert.deepEqual(consoleErrors, [], 'zero console errors');
  assert.deepEqual(failedApi, [], 'zero broken API calls: ' + JSON.stringify(failedApi));
});
