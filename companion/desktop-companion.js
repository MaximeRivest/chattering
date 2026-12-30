#!/usr/bin/env node
'use strict';
// companion/desktop-companion.js — Zero-CLI Desktop Companion for Chattering (design/133).
//
// A double-clickable local loopback launcher (`node companion/desktop-companion.js`
// or `chattering companion`) with ZERO external npm dependencies. Opens a calm
// local UI at `http://127.0.0.1:<port>` where a teammate on macOS, Windows, or
// Linux can:
//   1. Paste their Hub URL (or Team Invite link — origin extracted cleanly).
//   2. Pick allowed local folders (default ~/Projects) and access level
//      (`ask` / `look` / `full`) with simple radio cards.
//   3. Click "Connect Laptop" -> runs the real Remote Hands TV-code pairing flow
//      (`POST /api/v2/remote-hands/pair`), shows the code + one-click "Open Hub
//      to Approve", and connects automatically once approved.
//   4. Toggle Pause / Resume live, view connection telemetry, and run a one-click
//      Bot-Free Meeting Capture Readiness Check (`meeting-capture-platform.js`).
//   5. Preview and install/remove OS-native Start on Login manifests
//      (macOS LaunchAgent plist, Linux systemd --user unit, Windows silent VBS).
//
// Standalone client-side daemon — NEVER required by Hub `server.js`
// (zero Hub disk-ratchet impact).

try { require('../win-hide.js'); } catch {}

const fs = require('node:fs');
const os = require('node:os');
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');

const {
  RemoteHandsAgent,
  pairWithHub,
  readNodeConfig,
  writeNodeConfig,
  defaultConfigPath,
  defaultControlSocketPath,
  isLoopbackHost,
  assertSecureHubUrl,
} = require('../v2/hands/remote-agent.js');
const { normalizeAccessLevel, NODE_MODES } = require('../v2/protocol/hands-transport.js');
const { runMeetingsDoctor } = require('../meeting-capture-platform.js');

const DEFAULT_PORT = 17433;
const DEFAULT_HOSTED_HUB_URL = 'https://chattering.rockfrog.ai';
const COMPANION_SCHEME = 'chattering-companion';
const MAX_BODY_BYTES = 64 * 1024;
const UI_HTML_PATH = path.join(__dirname, 'ui.html');

const COMPANION_VERSION = (() => {
  try { return String(require('../package.json').version || '0.1.0'); }
  catch { return '0.1.0'; }
})();

const BLOCKED_METADATA_HOSTS = new Set([
  '169.254.169.254',
  '169.254.170.2',
  '100.100.100.200',
  'metadata.google.internal',
  'metadata.goog',
  'metadata.azure.internal',
  'fd00:ec2::254',
]);

function isBlockedMetadataHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (BLOCKED_METADATA_HOSTS.has(h)) return true;
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(h) || /^::ffff:169\.254\./.test(h) || /^::ffff:a9fe:/.test(h)) return true;
  return false;
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

function maskTokenHint(token) {
  const s = String(token || '').trim();
  if (!s) return '';
  if (s.length <= 10) return 'chn_…';
  return `${s.slice(0, 4)}…${s.slice(-4)}`;
}

function expandHomePath(raw, homeDir = os.homedir()) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (s === '~') return homeDir;
  if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(homeDir, s.slice(2));
  return s;
}

function normalizeFolderList(rawList, { homeDir = os.homedir() } = {}) {
  const items = Array.isArray(rawList)
    ? rawList
    : (typeof rawList === 'string' ? rawList.split(/\r?\n/) : []);
  const out = [];
  const seen = new Set();
  for (const item of items) {
    const exp = expandHomePath(item, homeDir);
    if (!exp || exp.includes('\0')) continue;
    if (!path.isAbsolute(exp)) continue;
    const resolved = path.resolve(exp);
    const key = (process.platform === 'win32' || process.platform === 'darwin')
      ? resolved.toLowerCase()
      : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(resolved);
    if (out.length >= 32) break;
  }
  return out;
}

function describeFolders(dirs) {
  return (Array.isArray(dirs) ? dirs : []).map(dir => {
    let exists = false;
    let isDirectory = false;
    try {
      const st = fs.statSync(dir);
      exists = true;
      isDirectory = st.isDirectory();
    } catch {}
    return {
      path: dir,
      name: path.basename(dir) || dir,
      exists,
      isDirectory,
    };
  });
}

/**
 * Validates and normalizes a Hub URL or pasted Team Invite link into its clean
 * origin (`https://acme.rockfrog.team` or `http://127.0.0.1:7433`).
 * Strips any path, query (`?invite=...`), or hash so invite secrets never leak.
 */
function normalizeHubUrl(rawInput, { insecureWs = false } = {}) {
  const raw = String(rawInput || '').trim();
  if (!raw) {
    throw Object.assign(new Error('Enter your Chattering Hub URL (e.g. https://acme.rockfrog.team).'), {
      status: 400,
      code: 'INVALID_HUB_URL',
    });
  }
  if (/[\u0000-\u001f\u007f\s]/.test(raw)) {
    throw Object.assign(new Error('Hub URL must not contain spaces or control characters.'), {
      status: 400,
      code: 'INVALID_HUB_URL',
    });
  }
  if (/^[/\\]/.test(raw)) {
    throw Object.assign(new Error('Hub URL must start with https:// (or http:// for localhost).'), {
      status: 400,
      code: 'INVALID_HUB_URL',
    });
  }
  let candidate = raw;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
    // Reject non-URL schemes without slashes (e.g. javascript:alert(1), data:..., mailto:...)
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:(?!\d+(?:[/?#]|$))/.test(candidate)) {
      throw Object.assign(new Error('Hub URL must start with https:// (or http:// for localhost).'), {
        status: 400,
        code: 'INVALID_HUB_URL',
      });
    }
    // Default scheme-less private loopback hosts to http:// and public hosts to https://
    const hostPart = candidate.split(/[/?#]/)[0];
    const bareHost = hostPart.startsWith('[')
      ? hostPart.slice(0, hostPart.indexOf(']') + 1)
      : hostPart.split(':')[0];
    candidate = `${isLoopbackHost(bareHost) ? 'http' : 'https'}://${candidate}`;
  }
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw Object.assign(new Error(`"${raw}" is not a valid Hub URL.`), {
      status: 400,
      code: 'INVALID_HUB_URL',
    });
  }
  if (parsed.username || parsed.password) {
    throw Object.assign(new Error('Hub URL must not contain embedded credentials.'), {
      status: 400,
      code: 'INVALID_HUB_URL',
    });
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw Object.assign(new Error('Hub URL must start with https:// (or http:// for localhost).'), {
      status: 400,
      code: 'INVALID_HUB_URL',
    });
  }
  if (isBlockedMetadataHost(parsed.hostname)) {
    throw Object.assign(new Error('Hub URL cannot point to a cloud metadata address.'), {
      status: 400,
      code: 'BLOCKED_HOST',
    });
  }
  try {
    assertSecureHubUrl(parsed.origin, { insecureWs });
  } catch (err) {
    if (err && typeof err === 'object' && !err.status) err.status = 400;
    throw err;
  }
  const stripped = (parsed.pathname && parsed.pathname !== '/') || Boolean(parsed.search) || Boolean(parsed.hash);
  return {
    origin: parsed.origin,
    hostname: parsed.hostname,
    isHttps: parsed.protocol === 'https:',
    isLoopback: isLoopbackHost(parsed.hostname),
    strippedInviteOrPath: stripped,
  };
}

// ============================================================================
// Deep-Link Parsing (`chattering-companion://connect?hub=...`) & Defaults
// ============================================================================

/**
 * Parses and strictly validates a `chattering-companion://` deep-link URI.
 * Security invariant: deep links NEVER trigger pairing or auto-approve;
 * they ONLY extract a strictly validated Hub origin to pre-fill the local UI.
 */
function parseCompanionDeepLink(rawUrl, { insecureWs = false } = {}) {
  const raw = String(rawUrl || '').trim();
  if (!raw || /[\u0000-\u001f\u007f]/.test(raw)) {
    throw Object.assign(new Error('Invalid chattering-companion:// link.'), {
      status: 400,
      code: 'INVALID_DEEP_LINK',
    });
  }
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw Object.assign(new Error(`Malformed chattering-companion:// link: "${raw}"`), {
      status: 400,
      code: 'INVALID_DEEP_LINK',
    });
  }
  if (parsed.protocol.toLowerCase() !== `${COMPANION_SCHEME}:`) {
    throw Object.assign(new Error(`Expected ${COMPANION_SCHEME}:// link.`), {
      status: 400,
      code: 'INVALID_DEEP_LINK',
    });
  }
  if (parsed.username || parsed.password) {
    throw Object.assign(new Error('Deep link must not contain embedded credentials.'), {
      status: 400,
      code: 'INVALID_DEEP_LINK',
    });
  }
  const pathAction = parsed.pathname.replace(/^\/+/, '').split('/')[0] || '';
  const action = (parsed.hostname || pathAction || 'open').toLowerCase();
  if (action !== 'connect' && action !== 'open') {
    throw Object.assign(new Error(`Unsupported companion link action "${action}".`), {
      status: 400,
      code: 'INVALID_DEEP_LINK',
    });
  }

  const rawHub = parsed.searchParams.get('hub');
  if (rawHub === null || rawHub === '') {
    return {
      action,
      hubOrigin: '',
      hubProvided: false,
      strippedInviteOrPath: false,
      rawDeepLink: raw,
    };
  }

  // Strictly validate through normalizeHubUrl (blocks javascript:, http://evil.com,
  // embedded credentials, cloud metadata IPs, protocol-relative paths, etc.)
  const hub = normalizeHubUrl(rawHub, { insecureWs });
  return {
    action,
    hubOrigin: hub.origin,
    hubProvided: true,
    strippedInviteOrPath: hub.strippedInviteOrPath,
    rawDeepLink: raw,
  };
}

/**
 * Loads optional `companion-defaults.json` placed beside the packaged binary or
 * bundle root (defaulting to `https://chattering.rockfrog.ai` when unpaired).
 * Self-hosted IT deployments can pre-seed `{"hubUrl":"https://chattering.acme.com"}`.
 */
function readCompanionDefaults({
  defaultsPath = '',
  execDir = path.dirname(process.execPath),
  appRoot = path.resolve(__dirname, '..'),
  env = process.env,
} = {}) {
  const candidates = [];
  if (defaultsPath) candidates.push(path.resolve(String(defaultsPath)));
  if (env && env.CHATTERING_COMPANION_DEFAULTS) {
    candidates.push(path.resolve(String(env.CHATTERING_COMPANION_DEFAULTS)));
  }
  if (execDir) candidates.push(path.join(execDir, 'companion-defaults.json'));
  if (appRoot) candidates.push(path.join(appRoot, 'companion-defaults.json'));
  candidates.push(path.join(__dirname, 'companion-defaults.json'));

  const seen = new Set();
  for (const filePath of candidates) {
    if (!filePath || seen.has(filePath)) continue;
    seen.add(filePath);
    let parsed = null;
    try {
      if (!fs.existsSync(filePath)) continue;
      parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object') continue;
    let hubUrl = DEFAULT_HOSTED_HUB_URL;
    if (typeof parsed.hubUrl === 'string' && parsed.hubUrl.trim()) {
      try {
        hubUrl = normalizeHubUrl(parsed.hubUrl).origin;
      } catch {
        hubUrl = DEFAULT_HOSTED_HUB_URL;
      }
    }
    const openBrowser = parsed.openBrowser !== undefined ? Boolean(parsed.openBrowser) : true;
    return {
      hubUrl,
      openBrowser,
      source: 'file',
      filePath,
    };
  }

  return {
    hubUrl: DEFAULT_HOSTED_HUB_URL,
    openBrowser: true,
    source: 'builtin',
    filePath: null,
  };
}

// ============================================================================
// Single-Instance Lock & Live Loopback Focus Hand-Off (design/135)
// ============================================================================

function defaultLockPath(configPath = defaultConfigPath()) {
  const dir = path.dirname(path.resolve(String(configPath || defaultConfigPath())));
  return path.join(dir, 'companion-instance.json');
}

function isProcessAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === 'EPERM');
  }
}

function readInstanceLock(lockPath) {
  if (!lockPath) return null;
  try {
    if (!fs.existsSync(lockPath)) return null;
    const data = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    if (!data || typeof data !== 'object') return null;
    const pid = Number(data.pid);
    const port = Number(data.port);
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(port) || port <= 0 || port > 65535) {
      return null;
    }
    return {
      pid,
      port,
      url: `http://127.0.0.1:${port}`,
      focusToken: typeof data.focusToken === 'string' ? data.focusToken : '',
      configPath: typeof data.configPath === 'string' ? data.configPath : '',
      version: typeof data.version === 'string' ? data.version : '',
      startedAt: typeof data.startedAt === 'string' ? data.startedAt : '',
    };
  } catch {
    return null;
  }
}

function writeInstanceLock(lockPath, info) {
  if (!lockPath) return;
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
  const tmp = `${lockPath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(info, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, lockPath);
  if (process.platform !== 'win32') {
    try { fs.chmodSync(lockPath, 0o600); } catch {}
  }
}

function removeInstanceLock(lockPath, expectedPid = process.pid) {
  if (!lockPath) return false;
  try {
    const cur = readInstanceLock(lockPath);
    if (cur && expectedPid != null && cur.pid !== Number(expectedPid)) return false;
    if (fs.existsSync(lockPath)) {
      fs.unlinkSync(lockPath);
      return true;
    }
  } catch {}
  return false;
}

function loopbackRequest({ port, method = 'GET', reqPath = '/api/ping', headers = {}, body = null, timeoutMs = 1500 }) {
  return new Promise(resolve => {
    let settled = false;
    const done = val => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const payload = body !== null && body !== undefined ? JSON.stringify(body) : null;
    const reqHeaders = {
      Host: `127.0.0.1:${port}`,
      Connection: 'close',
      ...headers,
    };
    if (payload !== null) {
      reqHeaders['Content-Type'] = 'application/json';
      reqHeaders['Content-Length'] = Buffer.byteLength(payload);
    }
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers: reqHeaders,
      timeout: timeoutMs,
    }, res => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', chunk => {
        if (text.length < 32768) text += chunk;
      });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(text); } catch {}
        done({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, json, text });
      });
    });
    req.on('timeout', () => {
      try { req.destroy(); } catch {}
      done({ ok: false, status: 0, json: null, text: '' });
    });
    req.on('error', () => done({ ok: false, status: 0, json: null, text: '' }));
    if (payload !== null) req.write(payload);
    req.end();
  });
}

async function probeRunningInstance(lockPath, { timeoutMs = 1500 } = {}) {
  const lock = readInstanceLock(lockPath);
  if (!lock) return null;
  if (!isProcessAlive(lock.pid)) {
    removeInstanceLock(lockPath, lock.pid);
    return null;
  }
  const ping = await loopbackRequest({ port: lock.port, method: 'GET', reqPath: '/api/ping', timeoutMs });
  if (
    ping.ok
    && ping.json
    && ping.json.ok === true
    && ping.json.app === 'chattering-companion'
    && Number(ping.json.pid) === lock.pid
    && Number(ping.json.port) === lock.port
  ) {
    return {
      running: true,
      ...lock,
    };
  }
  removeInstanceLock(lockPath, lock.pid);
  return null;
}

async function notifyRunningInstance(instance, { hubUrl = '', timeoutMs = 1500 } = {}) {
  if (!instance || !instance.port || !instance.focusToken) {
    return { ok: false, status: 0, json: null };
  }
  return loopbackRequest({
    port: instance.port,
    method: 'POST',
    reqPath: '/api/focus',
    headers: { 'X-Companion-Focus-Token': instance.focusToken },
    body: hubUrl ? { hubUrl } : {},
    timeoutMs,
  });
}

// ============================================================================
// Cross-Platform Start on Login Manifests (macOS / Linux / Windows)
// ============================================================================

function xmlEscape(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function systemdQuote(arg) {
  const s = String(arg == null ? '' : arg)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/%/g, '%%');
  return `"${s}"`;
}

function vbsEscape(s) {
  return String(s == null ? '' : s).replace(/"/g, '""');
}

function buildCompanionExecArgs({ scriptPath = __filename, configPath = '', port = DEFAULT_PORT } = {}) {
  const args = [scriptPath, '--no-browser'];
  if (Number.isInteger(Number(port)) && Number(port) > 0) {
    args.push('--port', String(Number(port)));
  }
  if (configPath) {
    args.push('--config', String(configPath));
  }
  return args;
}

/**
 * Pure cross-platform Start on Login manifest generator.
 * Previewable before writing and cleanly reversible via `removeAutostart()`.
 */
function buildAutostartSpec({
  platform = process.platform,
  homeDir = os.homedir(),
  appDataDir = '',
  nodePath = process.execPath,
  scriptPath = __filename,
  configPath = '',
  port = DEFAULT_PORT,
  env = process.env,
} = {}) {
  const execArgs = buildCompanionExecArgs({ scriptPath, configPath, port });
  const fullArgv = [nodePath, ...execArgs];

  if (platform === 'darwin') {
    const label = 'ai.rockfrog.chattering.companion';
    const filePath = path.posix.join(homeDir.replace(/\\/g, '/'), 'Library', 'LaunchAgents', `${label}.plist`);
    const logPath = path.posix.join(homeDir.replace(/\\/g, '/'), 'Library', 'Logs', 'chattering-companion.log');
    const progArgsXml = fullArgv.map(a => `    <string>${xmlEscape(a)}</string>`).join('\n');
    const content = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      '<dict>',
      '  <key>Label</key>',
      `  <string>${xmlEscape(label)}</string>`,
      '  <key>ProgramArguments</key>',
      '  <array>',
      progArgsXml,
      '  </array>',
      '  <key>RunAtLoad</key>',
      '  <true/>',
      '  <key>KeepAlive</key>',
      '  <dict>',
      '    <key>SuccessfulExit</key>',
      '    <false/>',
      '  </dict>',
      '  <key>StandardOutPath</key>',
      `  <string>${xmlEscape(logPath)}</string>`,
      '  <key>StandardErrorPath</key>',
      `  <string>${xmlEscape(logPath)}</string>`,
      '</dict>',
      '</plist>',
      '',
    ].join('\n');
    return {
      supported: true,
      platform: 'darwin',
      kind: 'macos-launch-agent',
      label: 'macOS LaunchAgent',
      filename: `${label}.plist`,
      filePath,
      content,
      activateHint: `launchctl load -w "${filePath}"`,
      removeHint: `launchctl unload -w "${filePath}" && rm -f "${filePath}"`,
    };
  }

  if (platform === 'linux') {
    const configHome = (env && env.XDG_CONFIG_HOME) || path.posix.join(homeDir.replace(/\\/g, '/'), '.config');
    const filename = 'chattering-companion.service';
    const filePath = path.posix.join(configHome.replace(/\\/g, '/'), 'systemd', 'user', filename);
    const execStart = fullArgv.map(systemdQuote).join(' ');
    const content = [
      '[Unit]',
      'Description=Chattering Desktop Companion (Remote Hands & Meeting Capture)',
      'After=network-online.target',
      'Wants=network-online.target',
      '',
      '[Service]',
      'Type=simple',
      `ExecStart=${execStart}`,
      'Restart=on-failure',
      'RestartSec=5',
      '',
      '[Install]',
      'WantedBy=default.target',
      '',
    ].join('\n');
    return {
      supported: true,
      platform: 'linux',
      kind: 'linux-systemd-user',
      label: 'Linux systemd --user service',
      filename,
      filePath,
      content,
      activateHint: 'systemctl --user daemon-reload && systemctl --user enable --now chattering-companion.service',
      removeHint: `systemctl --user disable --now chattering-companion.service && rm -f "${filePath}"`,
    };
  }

  if (platform === 'win32') {
    const roaming = appDataDir || (env && env.APPDATA) || path.win32.join(homeDir, 'AppData', 'Roaming');
    const filename = 'Chattering Companion.vbs';
    const filePath = path.win32.join(roaming, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', filename);
    const cmdLine = fullArgv.map(a => `"${String(a).replace(/"/g, '\\"')}"`).join(' ');
    const content = [
      "' Chattering Desktop Companion — silent Windows Startup launcher (design/133)",
      "' Starts the local companion without popping a console window. Delete this file to disable.",
      'Set shell = CreateObject("WScript.Shell")',
      `shell.Run "${vbsEscape(cmdLine)}", 0, False`,
      '',
    ].join('\r\n');
    return {
      supported: true,
      platform: 'win32',
      kind: 'windows-startup-vbs',
      label: 'Windows Startup folder launcher (no console popup)',
      filename,
      filePath,
      content,
      activateHint: 'Runs automatically on next Windows sign-in (or double-click the Startup script).',
      removeHint: `Remove "${filePath}" from your Startup folder.`,
    };
  }

  return {
    supported: false,
    platform,
    kind: 'unsupported',
    label: `Unsupported OS (${platform})`,
    filename: '',
    filePath: '',
    content: '',
    activateHint: '',
    removeHint: '',
  };
}

function getAutostartStatus(opts = {}) {
  const spec = buildAutostartSpec(opts);
  let installed = false;
  if (spec.supported && spec.filePath) {
    try { installed = fs.existsSync(spec.filePath); } catch {}
  }
  return { ...spec, installed };
}

function execBestEffort(file, args, env = process.env) {
  return new Promise(resolve => {
    execFile(file, args, { timeout: 4000, env, windowsHide: true }, err => {
      resolve(!err);
    });
  });
}

async function installAutostart(opts = {}) {
  const spec = buildAutostartSpec(opts);
  if (!spec.supported || !spec.filePath) {
    throw Object.assign(new Error(`Start on Login is not supported on ${spec.platform}.`), { status: 400 });
  }
  fs.mkdirSync(path.dirname(spec.filePath), { recursive: true, mode: 0o700 });
  const tmp = `${spec.filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, spec.content, { mode: 0o644 });
  fs.renameSync(tmp, spec.filePath);

  let activated = false;
  if (opts.activate && spec.platform === process.platform) {
    if (spec.platform === 'linux') {
      const reloaded = await execBestEffort('systemctl', ['--user', 'daemon-reload'], opts.env);
      const enabled = reloaded && await execBestEffort('systemctl', ['--user', 'enable', 'chattering-companion.service'], opts.env);
      activated = Boolean(enabled);
    } else if (spec.platform === 'darwin') {
      activated = await execBestEffort('launchctl', ['load', '-w', spec.filePath], opts.env);
    } else if (spec.platform === 'win32') {
      activated = true;
    }
  }
  return {
    ...spec,
    installed: true,
    activated,
  };
}

async function removeAutostart(opts = {}) {
  const spec = buildAutostartSpec(opts);
  if (!spec.supported || !spec.filePath) {
    throw Object.assign(new Error(`Start on Login is not supported on ${spec.platform}.`), { status: 400 });
  }
  if (opts.deactivate && spec.platform === process.platform) {
    if (spec.platform === 'linux') {
      await execBestEffort('systemctl', ['--user', 'disable', 'chattering-companion.service'], opts.env);
    } else if (spec.platform === 'darwin') {
      await execBestEffort('launchctl', ['unload', '-w', spec.filePath], opts.env);
    }
  }
  let removed = false;
  if (fs.existsSync(spec.filePath)) {
    fs.unlinkSync(spec.filePath);
    removed = true;
  }
  if (opts.deactivate && spec.platform === process.platform && spec.platform === 'linux') {
    await execBestEffort('systemctl', ['--user', 'daemon-reload'], opts.env);
  }
  return {
    ...spec,
    installed: false,
    removed,
  };
}

// ============================================================================
// Local Folder Browser (for zero-CLI folder picker in ui.html)
// ============================================================================

function browseLocalFolders(rawDir, { homeDir = os.homedir() } = {}) {
  const target = rawDir ? path.resolve(expandHomePath(rawDir, homeDir)) : path.resolve(homeDir);
  let st;
  try {
    st = fs.statSync(target);
  } catch {
    throw Object.assign(new Error(`Folder not found: ${target}`), { status: 404 });
  }
  if (!st.isDirectory()) {
    throw Object.assign(new Error(`Not a folder: ${target}`), { status: 400 });
  }
  let entries = [];
  try {
    entries = fs.readdirSync(target, { withFileTypes: true });
  } catch (err) {
    throw Object.assign(new Error(`Cannot read folder: ${err.message}`), { status: 403 });
  }
  const dirs = [];
  for (const ent of entries) {
    if (!ent.name || ent.name.startsWith('.')) continue;
    const full = path.join(target, ent.name);
    let isDir = ent.isDirectory();
    if (!isDir && ent.isSymbolicLink()) {
      try { isDir = fs.statSync(full).isDirectory(); } catch {}
    }
    if (!isDir) continue;
    let isGit = false;
    try { isGit = fs.existsSync(path.join(full, '.git')); } catch {}
    dirs.push({ name: ent.name, path: full, isGit });
  }
  dirs.sort((a, b) => a.name.localeCompare(b.name));
  const parent = path.dirname(target);
  return {
    current: target,
    parent: parent !== target ? parent : null,
    home: path.resolve(homeDir),
    dirs: dirs.slice(0, 200),
  };
}

// ============================================================================
// Desktop Companion Local Loopback Server
// ============================================================================

function openInBrowser(url) {
  try {
    const cmd = require('../platform.js').openCommand(url);
    if (!cmd) return false;
    spawn(cmd.file, cmd.args, { stdio: 'ignore', detached: true, windowsHide: true }).unref();
    return true;
  } catch {
    return false;
  }
}

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(Object.assign(new Error('Request body too large.'), { status: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); }
      catch { reject(Object.assign(new Error('Invalid JSON body.'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  if (res.writableEnded) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
  });
  res.end(JSON.stringify(payload));
}

function createDesktopCompanion({
  port = 0,
  initialHubUrl = '',
  defaultHubUrl = DEFAULT_HOSTED_HUB_URL,
  prefillSource: initialPrefillSource = '',
  configPath = defaultConfigPath(),
  lockPath = null,
  focusToken: suppliedFocusToken = '',
  controlSocketPath = null,
  workerPath = undefined,
  workerEnv = process.env,
  homeDir = os.homedir(),
  appDataDir = '',
  platform = process.platform,
  env = process.env,
  pollIntervalMs = 1500,
  detectHardwareFn = null,
  runDoctorFn = null,
  openBrowserFn = openInBrowser,
  autoStartAgent = true,
  activateAutostartOnInstall = true,
  log = () => {},
} = {}) {
  const csrfToken = crypto.randomBytes(24).toString('base64url');
  const focusToken = String(suppliedFocusToken || '').trim() || crypto.randomBytes(24).toString('base64url');
  const defaultProjectsDir = path.join(homeDir, 'Projects');

  let actualPort = Number(port) || 0;
  let prefillHubUrl = String(initialHubUrl || '').trim() || String(defaultHubUrl || DEFAULT_HOSTED_HUB_URL);
  let prefillSource = initialPrefillSource || (initialHubUrl ? 'cli' : 'defaults');
  let focusSeq = 0;
  let agent = null;
  let agentState = {
    running: false,
    starting: false,
    connected: false,
    revoked: false,
    scope: '',
    lastError: '',
    lastConnectedAt: null,
    lastDisconnectedAt: null,
  };
  let pairing = {
    state: 'idle',
    code: '',
    approveUrl: '',
    hubUrl: '',
    expiresIn: 0,
    expiresAt: null,
    error: '',
    startedAt: null,
  };
  let pairingAbort = null;
  let lastDoctor = null;
  let lastDoctorAt = null;
  let closing = false;

  const autostartOpts = () => ({
    platform,
    homeDir,
    appDataDir,
    nodePath: process.execPath,
    scriptPath: __filename,
    configPath: configPath !== defaultConfigPath() ? configPath : '',
    port: actualPort || DEFAULT_PORT,
    env,
  });

  function sanitizeConfig(cfg) {
    if (!cfg || typeof cfg !== 'object') return null;
    const allowedDirs = Array.isArray(cfg.allowedDirs) ? cfg.allowedDirs : [];
    return {
      hubUrl: cfg.hubUrl || '',
      nodeId: cfg.nodeId || '',
      name: cfg.name || os.hostname(),
      scope: cfg.scope || 'personal',
      mode: cfg.mode || 'laptop',
      maxAccess: normalizeAccessLevel(cfg.maxAccess, (cfg.mode || 'laptop') === 'laptop' ? 'ask' : 'full'),
      allowedDirs,
      allowedFolders: describeFolders(allowedDirs),
      tags: Array.isArray(cfg.tags) ? cfg.tags : [],
      pairedAt: cfg.pairedAt || null,
      tokenHint: maskTokenHint(cfg.token),
      insecureWs: Boolean(cfg.insecureWs),
      paused: Boolean(cfg.paused),
    };
  }

  function buildStatus() {
    const cfg = readNodeConfig(configPath);
    const live = agent ? agent.getStatus() : null;
    const policy = live ? live.policy : null;
    const paused = Boolean(policy ? policy.effectivePaused : (cfg && cfg.paused));
    const localPaused = Boolean(policy ? policy.paused : (cfg && cfg.paused));
    const hubPaused = Boolean(policy ? policy.hubPaused : false);

    let connectionBadge = 'not-paired';
    if (pairing.state === 'waiting') connectionBadge = 'pairing';
    else if (cfg && cfg.token) {
      if (agentState.revoked) connectionBadge = 'revoked';
      else if (live && live.connected && paused) connectionBadge = 'paused';
      else if (live && live.connected) connectionBadge = 'connected';
      else if (agentState.starting || agentState.running) connectionBadge = 'connecting';
      else connectionBadge = 'disconnected';
    }

    return {
      ok: true,
      version: COMPANION_VERSION,
      platform,
      hostname: os.hostname(),
      homeDir,
      defaultProjectsDir,
      defaultProjectsExists: (() => { try { return fs.existsSync(defaultProjectsDir); } catch { return false; } })(),
      initialHubUrl: String(prefillHubUrl || ''),
      defaultHubUrl: String(defaultHubUrl || DEFAULT_HOSTED_HUB_URL),
      prefillSource,
      focusSeq,
      configPath,
      port: actualPort,
      paired: Boolean(cfg && cfg.hubUrl && cfg.token),
      connectionBadge,
      config: sanitizeConfig(cfg),
      pairing: { ...pairing },
      agent: {
        running: agentState.running,
        starting: agentState.starting,
        connected: Boolean(live && live.connected),
        revoked: agentState.revoked,
        scope: agentState.scope || (cfg && cfg.scope) || '',
        paused,
        localPaused,
        hubPaused,
        activeRuns: live ? live.activeRuns : 0,
        policy,
        hardware: live ? live.hardware : null,
        harnesses: live ? live.harnesses : [],
        lastError: agentState.lastError,
        lastConnectedAt: agentState.lastConnectedAt,
        lastDisconnectedAt: agentState.lastDisconnectedAt,
      },
      autostart: getAutostartStatus(autostartOpts()),
      meetingsDoctor: lastDoctor ? { ...lastDoctor, checkedAt: lastDoctorAt } : null,
    };
  }

  async function stopAgent() {
    const cur = agent;
    agent = null;
    agentState.running = false;
    agentState.starting = false;
    agentState.connected = false;
    if (cur) {
      try { await cur.stop(); } catch {}
    }
  }

  async function startAgentFromConfig(cfg) {
    if (closing) return null;
    if (!cfg || !cfg.hubUrl || !cfg.token) {
      throw Object.assign(new Error('This laptop is not paired yet.'), { status: 400 });
    }
    await stopAgent();
    agentState.starting = true;
    agentState.revoked = false;
    agentState.lastError = '';
    const mode = NODE_MODES.includes(cfg.mode) ? cfg.mode : 'laptop';
    const nextAgent = new RemoteHandsAgent({
      hubUrl: cfg.hubUrl,
      token: cfg.token,
      nodeId: cfg.nodeId || '',
      name: cfg.name || os.hostname(),
      mode,
      allowedDirs: Array.isArray(cfg.allowedDirs) ? cfg.allowedDirs : [],
      maxAccess: normalizeAccessLevel(cfg.maxAccess, mode === 'laptop' ? 'ask' : 'full'),
      tags: Array.isArray(cfg.tags) ? cfg.tags : [],
      paused: Boolean(cfg.paused),
      insecureWs: Boolean(cfg.insecureWs),
      ...(workerPath ? { workerPath } : {}),
      workerEnv,
      controlSocketPath,
      detectHardwareFn,
      log,
    });
    agent = nextAgent;
    nextAgent.on('connected', info => {
      if (agent !== nextAgent) return;
      agentState.connected = true;
      agentState.starting = false;
      agentState.running = true;
      agentState.scope = (info && info.scope) || cfg.scope || 'personal';
      agentState.lastError = '';
      agentState.lastConnectedAt = new Date().toISOString();
    });
    nextAgent.on('disconnected', info => {
      if (agent !== nextAgent) return;
      agentState.connected = false;
      agentState.lastDisconnectedAt = new Date().toISOString();
      if (info && info.reason) agentState.lastError = info.reason;
    });
    nextAgent.on('revoked', info => {
      if (agent !== nextAgent) return;
      agentState.connected = false;
      agentState.running = false;
      agentState.revoked = true;
      agentState.lastError = (info && info.reason) || 'This laptop was revoked on the Hub.';
    });
    nextAgent.on('stopped', () => {
      if (agent !== nextAgent) return;
      agentState.connected = false;
      agentState.running = false;
      agentState.starting = false;
    });
    try {
      await nextAgent.start();
      if (agent === nextAgent) {
        agentState.running = true;
        agentState.starting = false;
      }
      return nextAgent;
    } catch (err) {
      if (agent === nextAgent) {
        agentState.running = false;
        agentState.starting = false;
        agentState.lastError = (err && err.message) || 'Could not start Remote Hands bridge.';
        agent = null;
      }
      throw err;
    }
  }

  function cancelPairing() {
    if (pairingAbort) {
      try { pairingAbort.abort(); } catch {}
      pairingAbort = null;
    }
    if (pairing.state === 'waiting') {
      pairing = {
        state: 'cancelled',
        code: '',
        approveUrl: '',
        hubUrl: pairing.hubUrl,
        expiresIn: 0,
        expiresAt: null,
        error: '',
        startedAt: null,
      };
    }
  }

  async function startPairingFlow(body = {}) {
    const insecureWs = Boolean(body.insecureWs);
    const hub = normalizeHubUrl(body.hubUrl, { insecureWs });
    const mode = body.mode === 'server' ? 'server' : 'laptop';
    const maxAccess = normalizeAccessLevel(body.maxAccess, mode === 'laptop' ? 'ask' : 'full');
    const rawDirs = body.allowedDirs !== undefined ? body.allowedDirs : [defaultProjectsDir];
    const allowedDirs = normalizeFolderList(rawDirs, { homeDir });
    const name = String(body.name || os.hostname() || 'laptop').trim().slice(0, 80) || 'laptop';
    const tags = Array.isArray(body.tags)
      ? body.tags.map(t => String(t || '').trim()).filter(Boolean).slice(0, 16)
      : [];

    cancelPairing();
    const ac = new AbortController();
    pairingAbort = ac;

    let resolveCode;
    let rejectCode;
    const codeReady = new Promise((res, rej) => {
      resolveCode = res;
      rejectCode = rej;
    });
    let codeEmitted = false;

    pairing = {
      state: 'starting',
      code: '',
      approveUrl: '',
      hubUrl: hub.origin,
      expiresIn: 0,
      expiresAt: null,
      error: '',
      startedAt: new Date().toISOString(),
    };

    const runPromise = pairWithHub({
      hubUrl: hub.origin,
      name,
      mode,
      scope: mode === 'laptop' ? 'personal' : 'team',
      tags,
      allowedDirs,
      maxAccess,
      insecureWs,
      configPath,
      pollIntervalMs,
      signal: ac.signal,
      onCode: ({ code, approveUrl, expiresIn }) => {
        codeEmitted = true;
        const ttlSec = Number(expiresIn) || 600;
        pairing = {
          state: 'waiting',
          code,
          approveUrl,
          hubUrl: hub.origin,
          expiresIn: ttlSec,
          expiresAt: new Date(Date.now() + ttlSec * 1000).toISOString(),
          error: '',
          startedAt: pairing.startedAt || new Date().toISOString(),
        };
        resolveCode({ ...pairing, strippedInviteOrPath: hub.strippedInviteOrPath });
      },
    });

    runPromise.then(async saved => {
      if (pairingAbort === ac) pairingAbort = null;
      pairing = {
        state: 'enrolled',
        code: pairing.code,
        approveUrl: '',
        hubUrl: saved.hubUrl,
        expiresIn: 0,
        expiresAt: null,
        error: '',
        startedAt: pairing.startedAt,
      };
      try {
        await startAgentFromConfig(saved);
      } catch (err) {
        log('auto-connect after pair failed:', err && err.message);
      }
    }).catch(err => {
      if (pairingAbort === ac) pairingAbort = null;
      const msg = (err && err.message) || 'Pairing failed.';
      if (!codeEmitted) {
        pairing = {
          state: 'error',
          code: '',
          approveUrl: '',
          hubUrl: hub.origin,
          expiresIn: 0,
          expiresAt: null,
          error: msg,
          startedAt: null,
        };
        rejectCode(Object.assign(new Error(msg), { status: (err && err.status) || 502 }));
        return;
      }
      if (ac.signal.aborted) {
        pairing = { ...pairing, state: 'cancelled', error: '' };
      } else if (/denied/i.test(msg)) {
        pairing = { ...pairing, state: 'denied', error: msg };
      } else if (/expired/i.test(msg)) {
        pairing = { ...pairing, state: 'expired', error: msg };
      } else {
        pairing = { ...pairing, state: 'error', error: msg };
      }
    });

    return codeReady;
  }

  function isAllowedLoopbackHostHeader(hostHeader) {
    const raw = String(hostHeader || '').trim().toLowerCase();
    if (!raw) return false;
    const expected = new Set([
      `127.0.0.1:${actualPort}`,
      `localhost:${actualPort}`,
      `[::1]:${actualPort}`,
    ]);
    return expected.has(raw);
  }

  function isAllowedLoopbackOrigin(originHeader) {
    if (!originHeader) return true;
    const raw = String(originHeader).trim().toLowerCase();
    return raw === `http://127.0.0.1:${actualPort}`
      || raw === `http://localhost:${actualPort}`
      || raw === `http://[::1]:${actualPort}`;
  }

  function renderUiHtml() {
    const template = fs.readFileSync(UI_HTML_PATH, 'utf8');
    return template.replace(/__COMPANION_TOKEN__/g, csrfToken);
  }

  const server = http.createServer(async (req, res) => {
    try {
      // 1. Strict DNS-rebinding defense: only accept Host matching our bound loopback address & port.
      if (!isAllowedLoopbackHostHeader(req.headers.host)) {
        return sendJson(res, 403, { error: 'Forbidden Host header (loopback only).' });
      }

      const method = String(req.method || 'GET').toUpperCase();
      const u = new URL(req.url || '/', `http://127.0.0.1:${actualPort}`);
      const pathname = u.pathname;

      // 2. Serve the self-contained local UI at `/`
      if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        const html = renderUiHtml();
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY',
          'Referrer-Policy': 'no-referrer',
          'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        });
        return res.end(html);
      }

      if (!pathname.startsWith('/api/')) {
        return sendJson(res, 404, { error: 'Not found.' });
      }

      // 3. Cross-site & CSRF protection on all /api/* routes
      const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
      if (fetchSite === 'cross-site' || fetchSite === 'same-site') {
        return sendJson(res, 403, { error: 'Cross-site requests to Desktop Companion are refused.' });
      }
      if (req.headers.origin && !isAllowedLoopbackOrigin(req.headers.origin)) {
        return sendJson(res, 403, { error: 'Cross-origin requests to Desktop Companion are refused.' });
      }

      // Single-instance loopback liveness probe & local-user-only focus IPC (design/135)
      if (method === 'GET' && pathname === '/api/ping') {
        return sendJson(res, 200, {
          ok: true,
          app: 'chattering-companion',
          version: COMPANION_VERSION,
          pid: process.pid,
          port: actualPort,
        });
      }

      if (method === 'POST' && pathname === '/api/focus') {
        const suppliedFocus = req.headers['x-companion-focus-token'];
        if (!safeEqual(suppliedFocus, focusToken)) {
          return sendJson(res, 403, { error: 'Missing or invalid companion focus token.' });
        }
        const body = await readJsonBody(req);
        if (body && typeof body.hubUrl === 'string' && body.hubUrl.trim()) {
          // Strict validation only: NEVER auto-pairs or auto-approves!
          const validated = normalizeHubUrl(body.hubUrl, { insecureWs: Boolean(body.insecureWs) });
          prefillHubUrl = validated.origin;
          prefillSource = 'deep-link';
        }
        focusSeq += 1;
        return sendJson(res, 200, {
          ok: true,
          port: actualPort,
          url: `http://127.0.0.1:${actualPort}`,
          initialHubUrl: prefillHubUrl,
          focusSeq,
        });
      }

      if (method !== 'GET' && method !== 'HEAD') {
        const supplied = req.headers['x-companion-token'];
        if (!safeEqual(supplied, csrfToken)) {
          return sendJson(res, 403, { error: 'Missing or invalid companion session token.' });
        }
      }

      // ---- API Routes ----

      if (method === 'GET' && pathname === '/api/status') {
        return sendJson(res, 200, buildStatus());
      }

      if (method === 'POST' && pathname === '/api/hub/validate') {
        const body = await readJsonBody(req);
        const info = normalizeHubUrl(body.hubUrl, { insecureWs: Boolean(body.insecureWs) });
        return sendJson(res, 200, { ok: true, ...info });
      }

      if (method === 'POST' && pathname === '/api/folders/browse') {
        const body = await readJsonBody(req);
        const listing = browseLocalFolders(body.path || '', { homeDir });
        return sendJson(res, 200, { ok: true, ...listing });
      }

      if (method === 'POST' && pathname === '/api/pair/start') {
        const body = await readJsonBody(req);
        const started = await startPairingFlow(body);
        return sendJson(res, 200, { ok: true, pairing: started, status: buildStatus() });
      }

      if (method === 'POST' && pathname === '/api/pair/cancel') {
        cancelPairing();
        return sendJson(res, 200, { ok: true, status: buildStatus() });
      }

      if (method === 'POST' && pathname === '/api/open-approve') {
        if (pairing.state !== 'waiting' || !pairing.approveUrl) {
          return sendJson(res, 409, { error: 'No active pairing code to approve.' });
        }
        const opened = Boolean(openBrowserFn(pairing.approveUrl));
        return sendJson(res, 200, { ok: true, opened, approveUrl: pairing.approveUrl });
      }

      if (method === 'POST' && pathname === '/api/connect') {
        const cfg = readNodeConfig(configPath);
        if (!cfg || !cfg.hubUrl || !cfg.token) {
          return sendJson(res, 400, { error: 'No paired laptop config found. Pair with your Hub first.' });
        }
        await startAgentFromConfig(cfg);
        return sendJson(res, 200, { ok: true, status: buildStatus() });
      }

      if (method === 'POST' && pathname === '/api/disconnect') {
        await stopAgent();
        return sendJson(res, 200, { ok: true, status: buildStatus() });
      }

      if (method === 'POST' && pathname === '/api/config') {
        const body = await readJsonBody(req);
        const cfg = readNodeConfig(configPath);
        if (!cfg || !cfg.hubUrl || !cfg.token) {
          return sendJson(res, 400, { error: 'Pair this laptop first before editing folder settings.' });
        }
        const next = { ...cfg };
        if (body.name !== undefined) {
          const cleanName = String(body.name || '').trim().slice(0, 80);
          if (cleanName) next.name = cleanName;
        }
        if (body.allowedDirs !== undefined) {
          next.allowedDirs = normalizeFolderList(body.allowedDirs, { homeDir });
        }
        if (body.maxAccess !== undefined) {
          next.maxAccess = normalizeAccessLevel(body.maxAccess, 'ask');
        }
        writeNodeConfig(next, configPath);
        if (agent && agentState.running) {
          // Reconnect cleanly so Hub sees updated folder/access policy metadata
          await startAgentFromConfig(next);
        }
        return sendJson(res, 200, { ok: true, status: buildStatus() });
      }

      if (method === 'POST' && (pathname === '/api/pause' || pathname === '/api/resume')) {
        const wantPaused = pathname === '/api/pause';
        const cfg = readNodeConfig(configPath);
        if (cfg && cfg.hubUrl && cfg.token) {
          writeNodeConfig({ ...cfg, paused: wantPaused }, configPath);
        }
        if (agent) {
          agent.setLocalPaused(wantPaused, wantPaused ? 'Paused via Desktop Companion' : 'Resumed via Desktop Companion');
        } else if (!cfg || !cfg.token) {
          return sendJson(res, 400, { error: 'Pair this laptop before pausing or resuming.' });
        }
        return sendJson(res, 200, { ok: true, paused: wantPaused, status: buildStatus() });
      }

      if (method === 'POST' && pathname === '/api/forget') {
        cancelPairing();
        await stopAgent();
        if (fs.existsSync(configPath)) {
          fs.unlinkSync(configPath);
        }
        pairing = { state: 'idle', code: '', approveUrl: '', hubUrl: '', expiresIn: 0, expiresAt: null, error: '', startedAt: null };
        agentState.revoked = false;
        agentState.lastError = '';
        return sendJson(res, 200, { ok: true, status: buildStatus() });
      }

      if ((method === 'GET' || method === 'POST') && pathname === '/api/meetings/doctor') {
        const doctorRunner = runDoctorFn || (() => runMeetingsDoctor({ platform, env }));
        const report = await doctorRunner();
        lastDoctor = report;
        lastDoctorAt = new Date().toISOString();
        return sendJson(res, 200, { ok: true, report: { ...report, checkedAt: lastDoctorAt } });
      }

      if (method === 'GET' && pathname === '/api/autostart') {
        return sendJson(res, 200, { ok: true, autostart: getAutostartStatus(autostartOpts()) });
      }

      if (method === 'POST' && pathname === '/api/autostart/install') {
        const body = await readJsonBody(req);
        const activate = body.activate !== undefined ? Boolean(body.activate) : activateAutostartOnInstall;
        const result = await installAutostart({ ...autostartOpts(), activate });
        return sendJson(res, 200, { ok: true, autostart: result });
      }

      if (method === 'POST' && pathname === '/api/autostart/remove') {
        const body = await readJsonBody(req);
        const deactivate = body.deactivate !== undefined ? Boolean(body.deactivate) : activateAutostartOnInstall;
        const result = await removeAutostart({ ...autostartOpts(), deactivate });
        return sendJson(res, 200, { ok: true, autostart: result });
      }

      return sendJson(res, 404, { error: `Unknown companion route: ${method} ${pathname}` });
    } catch (err) {
      return sendJson(res, (err && err.status) || 500, {
        error: (err && err.message) || 'Companion request failed.',
        ...(err && err.code ? { code: err.code } : {}),
      });
    }
  });

  async function start() {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(actualPort, '127.0.0.1', () => {
        server.removeListener('error', reject);
        const addr = server.address();
        actualPort = (addr && typeof addr === 'object') ? addr.port : actualPort;
        resolve();
      });
    });

    // Write single-instance lock (0600) so subsequent launches reuse this daemon.
    if (lockPath) {
      writeInstanceLock(lockPath, {
        pid: process.pid,
        port: actualPort,
        url: `http://127.0.0.1:${actualPort}`,
        focusToken,
        configPath,
        version: COMPANION_VERSION,
        startedAt: new Date().toISOString(),
      });
    }

    // If this laptop is already paired, auto-connect cleanly in the background.
    if (autoStartAgent) {
      const saved = readNodeConfig(configPath);
      if (saved && saved.hubUrl && saved.token) {
        startAgentFromConfig(saved).catch(err => log('initial auto-connect error:', err && err.message));
      }
    }

    return {
      port: actualPort,
      url: `http://127.0.0.1:${actualPort}`,
      csrfToken,
      focusToken,
      lockPath: lockPath || null,
    };
  }

  async function close() {
    closing = true;
    cancelPairing();
    await stopAgent();
    if (lockPath) {
      removeInstanceLock(lockPath, process.pid);
    }
    if (typeof server.closeAllConnections === 'function') {
      try { server.closeAllConnections(); } catch {}
    }
    await new Promise(resolve => server.close(() => resolve()));
  }

  return {
    server,
    start,
    close,
    get port() { return actualPort; },
    get url() { return actualPort ? `http://127.0.0.1:${actualPort}` : ''; },
    get csrfToken() { return csrfToken; },
    get focusToken() { return focusToken; },
    get lockPath() { return lockPath; },
    getStatus: buildStatus,
    get agent() { return agent; },
  };
}

// ============================================================================
// CLI Entrypoint (`chattering companion` / `node companion/desktop-companion.js`)
// ============================================================================

function printHelp() {
  console.log(`chattering companion — Zero-CLI Desktop Companion (design/133, design/135)

Opens a local loopback web UI (http://127.0.0.1:${DEFAULT_PORT}) so you can pair
your laptop with a Chattering Hub, pick allowed local folders, toggle Pause/Resume,
check bot-free meeting capture readiness, and enable Start on Login — no CLI flags needed.

Usage:
  chattering companion [options] [chattering-companion://connect?hub=<url>]
  node companion/desktop-companion.js [options]

Options:
  --hub <url>             Pre-fill the Hub URL in the local setup UI (validated HTTPS)
  --deep-link <uri>       Handle a chattering-companion://connect?hub=<url> URI
  --port <port>           Local loopback port (default: ${DEFAULT_PORT}; falls back to free port if busy)
  --config <path>         Path to remote-node.json credentials file
  --socket <path>         Path to local Remote Hands control socket
  --defaults <path>       Path to companion-defaults.json (default Hub URL when unpaired)
  --lock <path>           Path to single-instance lock file
  --open                  Open the companion UI in your default browser (default)
  --no-browser            Do not auto-open the companion UI in your browser
  --headless              Alias for --no-browser (used by Start on Login services)
  --no-single-instance    Do not check or hand off to an already-running companion
  --help, -h              Show this help message
`);
}

function parseCompanionLaunchArgs(argv, { strictHub = true, insecureWs = false } = {}) {
  const args = Array.isArray(argv) ? argv : [];
  const opts = {
    hub: '',
    hubSource: '',
    deepLink: null,
    port: null,
    config: '',
    socket: '',
    defaultsPath: '',
    lockPath: '',
    openBrowser: true,
    noBrowser: false,
    browserFlagSet: false,
    singleInstance: true,
    help: false,
  };
  const valued = new Set(['hub', 'deep-link', 'port', 'config', 'socket', 'defaults', 'lock']);
  let rawHub = '';
  let rawHubSource = '';
  let rawDeepLink = '';

  for (let i = 0; i < args.length; i++) {
    const a = String(args[i] ?? '');
    if (!a) continue;
    if (a === '-h' || a === '--help') { opts.help = true; continue; }
    if (a === '--open') { opts.openBrowser = true; opts.noBrowser = false; opts.browserFlagSet = true; continue; }
    if (a === '--no-browser' || a === '--headless') { opts.openBrowser = false; opts.noBrowser = true; opts.browserFlagSet = true; continue; }
    if (a === '--no-single-instance') { opts.singleInstance = false; continue; }
    if (!a.startsWith('--')) {
      if (/^chattering-companion:/i.test(a)) {
        rawDeepLink = a;
      } else if (!rawHub) {
        rawHub = a;
        rawHubSource = 'positional';
      }
      continue;
    }
    const eq = a.indexOf('=');
    const key = eq > 0 ? a.slice(2, eq) : a.slice(2);
    let val = eq > 0 ? a.slice(eq + 1) : undefined;
    if (valued.has(key)) {
      if (val === undefined) {
        if (i + 1 >= args.length) throw new Error(`Option --${key} requires a value.`);
        val = String(args[++i] ?? '');
      }
      if (key === 'port') opts.port = Number(val);
      else if (key === 'hub') { rawHub = val; rawHubSource = 'flag'; }
      else if (key === 'deep-link') rawDeepLink = val;
      else if (key === 'defaults') opts.defaultsPath = val;
      else if (key === 'lock') opts.lockPath = val;
      else opts[key] = val;
    }
  }

  if (rawDeepLink) {
    const parsedLink = parseCompanionDeepLink(rawDeepLink, { insecureWs });
    opts.deepLink = parsedLink;
    if (parsedLink.hubProvided) {
      opts.hub = parsedLink.hubOrigin;
      opts.hubSource = 'deep-link';
    }
  }

  if (rawHub && !opts.hub) {
    if (strictHub) {
      opts.hub = normalizeHubUrl(rawHub, { insecureWs }).origin;
    } else {
      try { opts.hub = normalizeHubUrl(rawHub, { insecureWs }).origin; }
      catch { opts.hub = rawHub; }
    }
    opts.hubSource = rawHubSource || 'flag';
  }

  return opts;
}

function parseCompanionArgs(argv, options) {
  return parseCompanionLaunchArgs(argv, options);
}

async function runCli(argv = process.argv.slice(2), deps = {}) {
  const env = deps.env || process.env;
  const openBrowserFn = deps.openBrowserFn || openInBrowser;
  const logFn = deps.log || ((...a) => console.error('[companion]', ...a));
  const outLog = deps.outLog || ((...a) => console.log(...a));
  const stayAlive = deps.stayAlive !== undefined ? Boolean(deps.stayAlive) : true;

  const opts = parseCompanionLaunchArgs(argv, { strictHub: true });
  if (opts.help) {
    printHelp();
    return 0;
  }

  const defaults = readCompanionDefaults({
    defaultsPath: opts.defaultsPath || deps.defaultsPath || '',
    execDir: deps.execDir !== undefined ? deps.execDir : path.dirname(process.execPath),
    appRoot: deps.appRoot !== undefined ? deps.appRoot : path.resolve(__dirname, '..'),
    env,
  });

  const configPath = opts.config || deps.configPath || defaultConfigPath();
  const lockPath = opts.singleInstance
    ? (opts.lockPath || deps.lockPath || defaultLockPath(configPath))
    : null;

  const envNoBrowser = env && (env.CHATTERING_NO_BROWSER === '1' || env.CHATTERING_NO_BROWSER === 'true');
  const shouldOpenBrowser = opts.browserFlagSet
    ? opts.openBrowser
    : (!envNoBrowser && defaults.openBrowser !== false);

  // Single-instance check: if an instance is already alive for this config,
  // hand off any validated deep-link Hub URL and bring the existing UI up.
  if (opts.singleInstance && lockPath) {
    const existing = await probeRunningInstance(lockPath);
    if (existing) {
      if (opts.hub) {
        await notifyRunningInstance(existing, { hubUrl: opts.hub });
      }
      if (shouldOpenBrowser) {
        openBrowserFn(existing.url);
      }
      outLog(`Chattering Desktop Companion is already running at ${existing.url}`);
      return { reused: true, port: existing.port, url: existing.url, pid: existing.pid };
    }
  }

  const initialHub = opts.hub || defaults.hubUrl || DEFAULT_HOSTED_HUB_URL;
  const prefillSource = opts.hub ? (opts.hubSource || 'cli') : defaults.source;

  const explicitPort = Number.isInteger(opts.port) && opts.port >= 0;
  const requestedPort = explicitPort ? opts.port : DEFAULT_PORT;

  const createOpts = {
    port: requestedPort,
    initialHubUrl: initialHub,
    defaultHubUrl: defaults.hubUrl || DEFAULT_HOSTED_HUB_URL,
    prefillSource,
    configPath,
    lockPath,
    controlSocketPath: opts.socket || deps.controlSocketPath || defaultControlSocketPath(),
    openBrowserFn,
    autoStartAgent: deps.autoStartAgent !== undefined ? deps.autoStartAgent : true,
    log: logFn,
  };

  let companion = createDesktopCompanion(createOpts);
  let info;
  try {
    info = await companion.start();
  } catch (err) {
    if (err && err.code === 'EADDRINUSE' && !explicitPort) {
      // Re-check single-instance lock in case two launches raced on DEFAULT_PORT.
      if (opts.singleInstance && lockPath) {
        const raced = await probeRunningInstance(lockPath);
        if (raced) {
          if (opts.hub) await notifyRunningInstance(raced, { hubUrl: opts.hub });
          if (shouldOpenBrowser) openBrowserFn(raced.url);
          outLog(`Chattering Desktop Companion is already running at ${raced.url}`);
          return { reused: true, port: raced.port, url: raced.url, pid: raced.pid };
        }
      }
      companion = createDesktopCompanion({ ...createOpts, port: 0 });
      info = await companion.start();
    } else {
      throw err;
    }
  }

  outLog(`\nChattering Desktop Companion running at ${info.url}`);
  outLog(`  Loopback-only (127.0.0.1) · Config: ${createOpts.configPath}`);
  if (shouldOpenBrowser) {
    if (openBrowserFn(info.url)) {
      outLog('  Opening setup UI in your browser…');
    } else {
      outLog(`  Open ${info.url} in your browser to continue.`);
    }
  }
  outLog('  Press Ctrl+C to stop.\n');

  if (!stayAlive) {
    return { reused: false, port: info.port, url: info.url, companion };
  }

  const shutdown = async () => {
    await companion.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  // Stay alive until SIGINT/SIGTERM
  await new Promise(() => {});
}

if (require.main === module) {
  runCli().then(
    res => {
      if (typeof res === 'number' && res !== 0) process.exit(res);
      if (res && res.reused) process.exit(0);
    },
    err => { console.error('chattering-companion:', err && err.message ? err.message : err); process.exit(1); }
  );
}

module.exports = {
  DEFAULT_PORT,
  DEFAULT_HOSTED_HUB_URL,
  COMPANION_SCHEME,
  COMPANION_VERSION,
  normalizeHubUrl,
  parseCompanionDeepLink,
  readCompanionDefaults,
  defaultLockPath,
  isProcessAlive,
  readInstanceLock,
  writeInstanceLock,
  removeInstanceLock,
  probeRunningInstance,
  notifyRunningInstance,
  normalizeFolderList,
  expandHomePath,
  maskTokenHint,
  buildAutostartSpec,
  getAutostartStatus,
  installAutostart,
  removeAutostart,
  browseLocalFolders,
  createDesktopCompanion,
  parseCompanionLaunchArgs,
  parseCompanionArgs,
  runCli,
};
