'use strict';
// install/windows/companion-open.js — Silent launcher for Chattering Companion.exe (design/135).
//
// `Chattering Companion.exe` is a copy of bundled `node.exe` whose PE subsystem
// has been flipped to IMAGE_SUBSYSTEM_WINDOWS_GUI (2) via scripts/pe-windowed.js,
// so double-clicking Start Menu / Desktop shortcuts or clicking a
// `chattering-companion://connect?hub=...` link opens ZERO black console window.
//
// Usage:
//   Chattering Companion.exe companion-open.js
//   Chattering Companion.exe companion-open.js --no-browser
//   Chattering Companion.exe companion-open.js "chattering-companion://connect?hub=https://chattering.rockfrog.ai"

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const home = path.join(__dirname, '..');

function tell(message) {
  const script = "[void][Reflection.Assembly]::LoadWithPartialName('System.Windows.Forms'); [void][System.Windows.Forms.MessageBox]::Show($env:CHATTERING_MESSAGE, 'Chattering Companion')";
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  spawnSync(ps, ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true,
    env: { ...process.env, CHATTERING_MESSAGE: String(message || 'Chattering Companion could not start.') },
  });
}

function resolveAppDir() {
  const currentTxt = path.join(home, 'current.txt');
  if (fs.existsSync(currentTxt)) {
    const ver = fs.readFileSync(currentTxt, 'utf8').trim();
    const verDir = path.join(home, 'versions', ver);
    if (ver && fs.existsSync(path.join(verDir, 'companion', 'desktop-companion.js'))) {
      return verDir;
    }
  }
  const direct = path.join(home, 'app');
  if (fs.existsSync(path.join(direct, 'companion', 'desktop-companion.js'))) {
    return direct;
  }
  return null;
}

function resolveLogPath() {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const dir = path.join(localAppData, 'Chattering', 'logs');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, 'companion.log');
}

function buildSafeForwardArgs(rawArgs, appDir) {
  const out = [];
  let explicitBrowserFlag = false;
  let sawDeepLink = false;

  for (const raw of rawArgs) {
    const a = String(raw || '').trim();
    if (!a) continue;
    if (a === '--no-browser' || a === '--headless') {
      out.push('--no-browser');
      explicitBrowserFlag = true;
    } else if (a === '--open') {
      out.push('--open');
      explicitBrowserFlag = true;
    } else if (!sawDeepLink && /^chattering-companion:/i.test(a)) {
      // Pass protocol URI strictly as a single valued option to prevent flag injection.
      out.push(`--deep-link=${a}`);
      sawDeepLink = true;
    }
  }

  if (!explicitBrowserFlag) {
    out.unshift('--open');
  }

  const defaultsCandidates = [
    path.join(home, 'companion-defaults.json'),
    path.join(appDir, 'companion-defaults.json'),
  ];
  const defaultsFile = defaultsCandidates.find(p => fs.existsSync(p));
  if (defaultsFile) {
    out.push(`--defaults=${defaultsFile}`);
  }
  return out;
}

const appDir = resolveAppDir();
if (!appDir) {
  tell('Chattering Companion is not installed correctly in ' + home + '. Run its Setup again.');
  process.exit(1);
}

const windowedExe = path.join(home, 'Chattering Companion.exe');
const fallbackNode = path.join(appDir, 'runtime', 'node', 'node.exe');
const runner = fs.existsSync(windowedExe) ? windowedExe : fallbackNode;
const entry = path.join(appDir, 'companion', 'desktop-companion.js');

if (!fs.existsSync(runner) || !fs.existsSync(entry)) {
  tell('Chattering Companion files are missing. Run its Setup again.');
  process.exit(1);
}

const logPath = resolveLogPath();
let logFd = null;
try {
  logFd = fs.openSync(logPath, 'a');
  fs.writeSync(logFd, `\n--- ${new Date().toISOString()}: Chattering Companion opened\n`);
} catch {
  logFd = null;
}

const forwardArgs = buildSafeForwardArgs(process.argv.slice(2), appDir);
const child = spawn(runner, [entry, ...forwardArgs], {
  cwd: appDir,
  detached: true,
  windowsHide: true,
  stdio: ['ignore', logFd != null ? logFd : 'ignore', logFd != null ? logFd : 'ignore'],
});

let done = false;
const finish = code => {
  if (done) return;
  done = true;
  if (logFd != null) { try { fs.closeSync(logFd); } catch {} }
  process.exit(code);
};

child.on('error', err => {
  tell('Chattering Companion could not start: ' + err.message);
  finish(1);
});

child.on('exit', code => {
  if (done) return;
  if (code && code !== 0) {
    let tail = '';
    try {
      tail = fs.readFileSync(logPath, 'utf8').trim().split(/\r?\n/).slice(-4).join('\n');
    } catch {}
    tell('Chattering Companion could not start.\n\n' + (tail || ('Exited with code ' + code + '.')) + '\n\nLog: ' + logPath);
    finish(code);
    return;
  }
  // Exited cleanly (e.g. single-instance handoff to already-running companion).
  finish(0);
});

// If still running cleanly after 1.5s, detach and return immediately.
setTimeout(() => {
  if (done) return;
  try { child.unref(); } catch {}
  finish(0);
}, 1500);
