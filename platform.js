'use strict';
// platform.js — where Chattering meets the operating system (design/70).
//
// Every question whose answer depends on Linux, macOS or Windows is asked
// here, once: which system this is, how PATH is spelled and split, where
// an executable is, whether one path is inside another, where Chattering
// keeps its own files, how a file is opened or shown in the desktop's file
// manager. Other modules ask; they do not test process.platform
// themselves, so a port is a change to this file and its tests, not a
// hunt through the codebase.
const fs = require('fs');
const os = require('os');
const path = require('path');

const PLATFORM = process.platform;
const IS_WIN = PLATFORM === 'win32';
const IS_MAC = PLATFORM === 'darwin';
const IS_LINUX = PLATFORM === 'linux';
// WSL is Linux with a Windows desktop beside it: files open through the
// Windows side. Detected once.
const IS_WSL = IS_LINUX && (() => {
  if (process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP) return true;
  try { return /microsoft/i.test(fs.readFileSync('/proc/version', 'utf8')); } catch { return false; }
})();

function hostKind() { return IS_WIN ? 'windows' : IS_MAC ? 'macos' : IS_WSL ? 'wsl' : IS_LINUX ? 'linux' : PLATFORM; }

// ---- environment ----------------------------------------------------------

// The name PATH has in this environment. Windows keys are case-insensitive
// and usually spelled "Path"; writing "PATH" beside it makes two entries.
function pathKey(env = process.env) {
  if (!IS_WIN) return 'PATH';
  return Object.keys(env).find(k => k.toUpperCase() === 'PATH') || 'Path';
}
function pathEntries(env = process.env) {
  return String(env[pathKey(env)] || '').split(path.delimiter).filter(Boolean);
}
// A copy of env whose PATH is `entries` (deduplicated, order kept).
function withPath(env, entries) {
  const out = { ...env };
  const key = pathKey(out);
  if (IS_WIN) for (const k of Object.keys(out)) if (k.toUpperCase() === 'PATH' && k !== key) delete out[k];
  const seen = new Set();
  out[key] = entries.filter(e => {
    const id = IS_WIN ? e.toLowerCase() : e;
    if (!e || seen.has(id)) return false;
    seen.add(id); return true;
  }).join(path.delimiter);
  return out;
}

// The first executable called `name` on PATH, or null. On Windows the
// PATHEXT extensions are tried (pi.cmd, git.exe); a name with an extension
// is taken as is.
function findOnPath(name, env = process.env) {
  if (!name) return null;
  if (path.isAbsolute(name)) return isExecutable(name) ? name : null;
  const exts = IS_WIN && !path.extname(name)
    ? String(env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : [''];
  for (const dir of pathEntries(env)) {
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      if (isExecutable(candidate)) return candidate;
    }
  }
  return null;
}
function isExecutable(file) {
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return false;
    if (IS_WIN) return true;
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch { return false; }
}

// ---- paths ----------------------------------------------------------------

// Whether filesystems here compare names without case: Windows and the
// default macOS volume. A guess by platform; precise enough for access
// checks, which also resolve real paths first.
const CASE_INSENSITIVE = IS_WIN || IS_MAC;
const sameCase = p => CASE_INSENSITIVE ? p.toLowerCase() : p;

// Is `child` the folder `parent` or inside it? Both are resolved first; a
// sibling that merely starts with the same letters ("/a/b" vs "/a/bc") is
// outside. This is the one containment test for access checks.
function isInside(child, parent) {
  if (!child || !parent) return false;
  const rel = path.relative(sameCase(path.resolve(parent)), sameCase(path.resolve(child)));
  return rel === '' || (!!rel && !rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}
// The same test for many pairs: each path made comparable once
// (comparablePath), then a string comparison. For resolved paths it answers
// as isInside does, without resolving both again for every pair.
const comparablePath = p => sameCase(path.resolve(p));
function isInsideComparable(child, parent) {
  if (!child || !parent) return false;
  return child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
}
function samePath(a, b) {
  return !!a && !!b && sameCase(path.resolve(a)) === sameCase(path.resolve(b));
}
// A folder's name on disk: `dir` with every link in it resolved, or `dir`
// itself when it does not exist. On macOS os.tmpdir() is /var/folders/…,
// which the disk names /private/var/folders/…; on Windows it can be a short
// name (RUNNER~1). A file's real path starts with the disk's name.
function realFolder(dir) {
  try { return fs.realpathSync.native(dir); } catch { return dir; }
}
// A path as it appears in records and URLs: forward slashes everywhere.
// Records stay comparable across machines; native paths are for the disk.
function toPortable(p) { return String(p || '').split(path.sep).join('/'); }
function fromPortable(p) { return IS_WIN ? String(p || '').split('/').join(path.sep) : String(p || ''); }
// Is this string an absolute path on this system? ("C:\x", "\\server\share"
// on Windows; "/x" elsewhere.)
function isAbsolutePath(p) { return typeof p === 'string' && !!p && path.isAbsolute(p); }

// ---- Chattering's own folders ---------------------------------------------

const DEFAULT_HUB_DIR = '/var/lib/chattering';

// Unprivileged hub deployment mode (design/106, design/120): the hub runs as a
// dedicated system service account whose state lives under one hub root
// (CHATTERING_HUB_DIR, default /var/lib/chattering when CHATTERING_UNPRIVILEGED_HUB=1),
// completely decoupled from any person's $HOME.
function hubModeEnv(env = process.env) {
  const flag = String(env.CHATTERING_UNPRIVILEGED_HUB || '').trim().toLowerCase();
  const unprivileged = flag === '1' || flag === 'true' || flag === 'yes';
  const rawDir = String(env.CHATTERING_HUB_DIR || '').trim();
  const hubDir = rawDir ? path.resolve(rawDir) : (unprivileged ? DEFAULT_HUB_DIR : null);
  return { unprivileged, hubDir };
}

// Where Chattering keeps what it makes.
//   config: settings, people, peers (small, precious)
//   data:   reading heads, guests' homes, preview secrets (precious)
//   cache:  indexes and derived files (rebuildable)
//   notes:  notes and memory (the person's; visible on purpose)
// Precedence:
//   1. Explicit per-folder env override (CHATTERING_CONFIG_DIR, …)
//   2. Dedicated hub state root (CHATTERING_HUB_DIR, or /var/lib/chattering
//      when CHATTERING_UNPRIVILEGED_HUB=1) — decoupled from $HOME
//   3. Existing per-user legacy (~/.config, ~/.local/share, ~/.cache) or
//      native macOS/Windows folders (household mode, unchanged).
function appDirs(env = process.env, home = os.homedir(), exists = fs.existsSync) {
  const { hubDir } = hubModeEnv(env);
  const legacy = {
    config: path.join(home, '.config', 'chattering'),
    data: path.join(home, '.local', 'share', 'chattering'),
    cache: path.join(home, '.cache', 'chattering'),
  };
  let native = legacy;
  if (IS_WIN) {
    const roaming = env.APPDATA || path.join(home, 'AppData', 'Roaming');
    const local = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    native = { config: path.join(roaming, 'Chattering'), data: path.join(local, 'Chattering', 'data'), cache: path.join(local, 'Chattering', 'cache') };
  } else if (IS_MAC) {
    const support = path.join(home, 'Library', 'Application Support', 'Chattering');
    native = { config: support, data: path.join(support, 'data'), cache: path.join(home, 'Library', 'Caches', 'Chattering') };
  }
  const choose = k => {
    const override = env['CHATTERING_' + k.toUpperCase() + '_DIR'];
    if (override && String(override).trim()) return String(override).trim();
    if (hubDir) return path.join(hubDir, k);
    return exists(legacy[k]) ? legacy[k] : native[k];
  };
  return {
    config: choose('config'), data: choose('data'), cache: choose('cache'),
    notes: (env.CHATTERING_NOTES_DIR && String(env.CHATTERING_NOTES_DIR).trim())
      || (hubDir ? path.join(hubDir, 'notes') : path.join(home, 'notes', 'chattering')),
  };
}

// Hub-owned Pi/key-proxy credential store (design/106 #5, design/120):
// independent of any person's ~/.pi/agent. Null in household mode unless
// explicitly configured via CHATTERING_HUB_AGENT_DIR.
function hubAgentDir(env = process.env, dirs = null) {
  const explicit = String(env.CHATTERING_HUB_AGENT_DIR || '').trim();
  if (explicit) return path.resolve(explicit);
  const { unprivileged, hubDir } = hubModeEnv(env);
  if (!unprivileged && !hubDir) return null;
  const resolved = dirs || appDirs(env);
  return path.join(resolved.config, 'pi-agent');
}

// The FunctAI call log (design/74): the folder every FunctAI, in any
// language, writes its calls and ratings to, by FunctAI's own rule
// (functai contract/calls.md, "Where"). $FUNCTAI_LOG_CALLS naming a folder
// wins; on/off words there only switch logging and leave the default.
const FUNCTAI_SWITCH_WORDS = new Set(['', '0', 'false', 'no', 'off', '1', 'true', 'yes', 'on']);
function functaiCallsDir(env = process.env, home = os.homedir()) {
  const raw = String(env.FUNCTAI_LOG_CALLS || '').trim();
  if (!FUNCTAI_SWITCH_WORDS.has(raw.toLowerCase())) return path.resolve(raw === '~' || raw.startsWith('~/') ? home + raw.slice(1) : raw);
  const { unprivileged, hubDir } = hubModeEnv(env);
  if (unprivileged || hubDir) return path.join(appDirs(env, home).data, 'functai', 'calls');
  let base;
  if (IS_MAC) base = path.join(home, 'Library', 'Application Support');
  else if (IS_WIN) base = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  else base = (env.XDG_DATA_HOME && String(env.XDG_DATA_HOME).trim()) || path.join(home, '.local', 'share');
  return path.join(base, 'functai', 'calls');
}

// ---- the desktop ------------------------------------------------------------

// How to open a file with its default application, or show it in the file
// manager: { file, args } to spawn, or null when this host has no desktop
// to ask. Never a shell string: paths with spaces, quotes and & stay
// arguments.
function openCommand(abs, { reveal = false, env = process.env } = {}) {
  if (IS_WIN) {
    // explorer.exe returns 1 even on success; callers must not treat that as failure.
    return reveal ? { file: 'explorer.exe', args: ['/select,', abs], exitOk: [0, 1] } : { file: 'explorer.exe', args: [abs], exitOk: [0, 1] };
  }
  if (IS_MAC) return reveal ? { file: 'open', args: ['-R', abs] } : { file: 'open', args: [abs] };
  if (IS_WSL) return null; // the server asks the Windows side (wslpath + explorer) itself
  const opener = findOnPath('xdg-open', env) || findOnPath('gio', env);
  if (!opener) return null;
  const target = reveal ? path.dirname(abs) : abs;
  return path.basename(opener) === 'gio' ? { file: opener, args: ['open', target] } : { file: opener, args: [target] };
}

// ---- the shell commands run in ----------------------------------------------

// bash, where commands from replies run. Unix: bash on PATH. Windows: Git
// Bash, found as Pi finds it (Git's install folders first, then PATH), or
// null: commands cannot run, and the person is told what to install.
function bashPath(env = process.env) {
  if (!IS_WIN) return findOnPath('bash', env) || null;
  const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs')].filter(Boolean);
  for (const r of roots) { const b = path.join(r, 'Git', 'bin', 'bash.exe'); if (isExecutable(b)) return b; }
  const onPath = findOnPath('bash.exe', env);
  // System32\bash.exe starts WSL, a different machine's shell: not that one.
  return onPath && !/[\\/]system32[\\/]bash\.exe$/i.test(onPath) ? onPath : null;
}

// ---- replacing a file ----------------------------------------------------------

// Rename over an existing file. Windows refuses while another process has
// the target open (a reader, an antivirus scan): EPERM, EACCES or EBUSY
// for a moment. Retry for about two seconds there; Unix renames at once.
const RENAME_RETRY = new Set(['EPERM', 'EACCES', 'EBUSY']);
// A folder onto an existing folder is refused for good on Windows (EPERM),
// where Unix would say ENOTEMPTY: that is an answer, not a moment's lock.
const lastingRefusal = (from, to) => { try { return fs.statSync(from).isDirectory() && fs.statSync(to).isDirectory(); } catch { return false; } };
function renameSyncRetry(from, to) {
  for (let i = 0; ; i++) {
    try { return fs.renameSync(from, to); }
    catch (e) {
      if (!IS_WIN || !RENAME_RETRY.has(e.code) || i >= 40 || lastingRefusal(from, to)) throw e;
      const until = Date.now() + 50; while (Date.now() < until) { /* a short, bounded wait */ }
    }
  }
}
async function renameRetry(from, to) {
  for (let i = 0; ; i++) {
    try { return await fs.promises.rename(from, to); }
    catch (e) {
      if (!IS_WIN || !RENAME_RETRY.has(e.code) || i >= 40 || lastingRefusal(from, to)) throw e;
      await new Promise(r => setTimeout(r, 50));
    }
  }
}
// Make a directory's entries durable after a rename. Windows journals the
// rename itself and refuses fsync on a directory: nothing to do there.
function syncDirSync(dir) {
  if (IS_WIN) return;
  const fd = fs.openSync(dir, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

// ---- git without the person's configuration ------------------------------------

// A git run that ignores the person's global config and hooks (checkpoints,
// file history) points both at nothing. /dev/null on Unix; on Windows git
// cannot open the NUL device as a file, so an empty config file and an
// empty hooks folder stand in.
let gitNothing = null;
function gitNothingPaths() {
  if (!IS_WIN) return { config: '/dev/null', hooks: '/dev/null' };
  if (gitNothing) return gitNothing;
  const base = path.join(os.tmpdir(), 'chattering-git-nothing');
  const config = path.join(base, 'empty.gitconfig'), hooks = path.join(base, 'no-hooks');
  fs.mkdirSync(hooks, { recursive: true });
  if (!fs.existsSync(config)) fs.writeFileSync(config, '');
  return (gitNothing = { config, hooks });
}

// ---- sound on this machine ----------------------------------------------------

// How to play a WAV file on this machine's speakers: { file, args } or null.
// Linux: PipeWire, else PulseAudio, else ALSA; macOS: afplay; Windows: the
// .NET sound player through PowerShell (plays WAV, waits until done).
function audioPlayCommand(wav, env = process.env) {
  if (IS_MAC) return { file: 'afplay', args: [wav] };
  if (IS_WIN) return { file: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', `(New-Object Media.SoundPlayer '${String(wav).replace(/'/g, "''")}').PlaySync()`] };
  for (const [name, args] of [['pw-play', [wav]], ['paplay', [wav]], ['aplay', ['-q', wav]]]) {
    const found = findOnPath(name, env);
    if (found) return { file: found, args };
  }
  return null;
}
// Recording the microphone on this machine (16 kHz mono s16 to stdout):
// PipeWire only, for now; elsewhere the browser's microphone is used.
function audioRecordCommand(env = process.env) {
  const found = IS_LINUX && findOnPath('pw-record', env);
  return found ? { file: found, args: ['--raw', '--format', 's16', '--rate', '16000', '--channels', '1', '-'] } : null;
}

module.exports = {
  renameSyncRetry, renameRetry, syncDirSync, gitNothingPaths, bashPath, audioPlayCommand, audioRecordCommand,
  PLATFORM, IS_WIN, IS_MAC, IS_LINUX, IS_WSL, hostKind,
  pathKey, pathEntries, withPath, findOnPath, isExecutable,
  CASE_INSENSITIVE, isInside, comparablePath, isInsideComparable, samePath, realFolder, toPortable, fromPortable, isAbsolutePath,
  appDirs, hubModeEnv, hubAgentDir, DEFAULT_HUB_DIR, openCommand, functaiCallsDir,
};
