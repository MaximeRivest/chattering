'use strict';
// Kernel sandbox (bubblewrap) and alternate-account bind-mount helpers for
// Chattering v2's Hands worker.
//
// `Just look` mode (`access = 'look'`) puts the whole filesystem behind a
// read-only bind mount while leaving ONLY the agent's own state/auth directory
// writable — enforced by the Linux kernel, never by asking the AI politely.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const platform = require('../../platform.js');

function homeDir(env = process.env) {
  return (env && env.HOME) || process.env.HOME || os.homedir();
}

function managedHarnessBinDirs(env = process.env) {
  const e = env || process.env;
  const dirs = [];
  if (e && e.CHATTERING_HARNESS_BIN_DIR && String(e.CHATTERING_HARNESS_BIN_DIR).trim()) {
    dirs.push(path.resolve(String(e.CHATTERING_HARNESS_BIN_DIR).trim()));
  }
  try {
    const dataDir = platform.appDirs(e, homeDir(e)).data;
    if (dataDir) {
      dirs.push(path.join(dataDir, 'harnesses', 'node_modules', '.bin'));
      dirs.push(path.join(dataDir, 'harnesses', 'bin'));
    }
  } catch {}
  return [...new Set(dirs)];
}

function managedHarnessBinCandidates(name, env = process.env) {
  if (!name) return [];
  const exts = platform.IS_WIN && !path.extname(name) ? ['.cmd', '.exe', '.bat', ''] : [''];
  const out = [];
  for (const dir of managedHarnessBinDirs(env)) {
    for (const ext of exts) out.push(path.join(dir, name + ext));
  }
  return out;
}

function withManagedHarnessPath(env = process.env) {
  const baseEnv = env || process.env;
  const existing = managedHarnessBinDirs(baseEnv).filter(d => {
    try { return fs.statSync(d).isDirectory(); } catch { return false; }
  });
  if (!existing.length) return baseEnv;
  return platform.withPath(baseEnv, [...existing, ...platform.pathEntries(baseEnv)]);
}

function findBin(name, env = process.env, extraCandidates = []) {
  if (!name) return null;
  if (name.includes('/') || (platform.IS_WIN && name.includes('\\'))) {
    return platform.isExecutable(name) ? name : null;
  }
  const foundOnPath = platform.findOnPath(name, env || process.env);
  if (foundOnPath) return foundOnPath;
  for (const cand of extraCandidates) {
    if (!cand) continue;
    if (platform.isExecutable(cand)) return cand;
  }
  return null;
}

function findBwrap(env = process.env) {
  if (process.platform !== 'linux') return null;
  const override = (env && env.CHATTERING_BWRAP) || process.env.CHATTERING_BWRAP;
  if (override) {
    try { fs.accessSync(override, fs.constants.X_OK); return override; } catch {}
  }
  return findBin('bwrap', env, ['/run/current-system/sw/bin/bwrap', '/usr/bin/bwrap', '/usr/local/bin/bwrap']);
}

function stateDirsForAgent(agentId, env = process.env) {
  const h = homeDir(env);
  const xdg = (k, fallback) => (env && env[k] && path.isAbsolute(env[k]) ? env[k] : path.join(h, fallback));
  if (agentId === 'agy') return [path.join(h, '.gemini')];
  if (agentId === 'claude') {
    const dirs = [path.join(h, '.claude'), path.join(h, '.claude.json')];
    if (env && env.CLAUDE_CONFIG_DIR) dirs.push(env.CLAUDE_CONFIG_DIR);
    return dirs;
  }
  if (agentId === 'codex') return [env.CODEX_HOME || path.join(h, '.codex')];
  if (agentId === 'pi') return [env.PI_CODING_AGENT_DIR || path.join(h, '.pi')];
  if (agentId === 'muse') {
    return [
      path.join(xdg('XDG_CONFIG_HOME', '.config'), 'muse'),
      path.join(xdg('XDG_DATA_HOME', '.local/share'), 'muse'),
      path.join(xdg('XDG_CACHE_HOME', '.cache'), 'muse'),
      path.join(xdg('XDG_STATE_HOME', '.local/state'), 'muse'),
    ];
  }
  return [];
}

function knownSymlinkSessionDirs(agentId, env = process.env) {
  const h = homeDir(env);
  const xdg = (k, fallback) => (env && env[k] && path.isAbsolute(env[k]) ? env[k] : path.join(h, fallback));
  if (agentId === 'agy') return [path.join(h, '.gemini', 'antigravity-cli', 'conversations')];
  if (agentId === 'claude') return [path.join(h, '.claude', 'projects')];
  if (agentId === 'codex') return [path.join(env.CODEX_HOME || path.join(h, '.codex'), 'sessions')];
  if (agentId === 'pi') {
    const base = env.PI_CODING_AGENT_DIR || path.join(h, '.pi', 'agent');
    return [path.join(base, 'sessions'), path.join(h, '.pi', 'agent', 'sessions')];
  }
  if (agentId === 'muse') return [path.join(xdg('XDG_DATA_HOME', '.local/share'), 'muse', 'sessions')];
  return [];
}

// Expand writable paths for bwrap `--ro-bind / /`:
// On multi-account machines (design/105, design/108), a person's agent session
// folders in $HOME (e.g. ~/.pi/agent/sessions, ~/.claude/projects,
// ~/.gemini/antigravity-cli/conversations) are symlinks into
// /var/lib/chattering/people/<account>/<folder>. Binding only ~/.pi leaves the
// symlink target read-only under `--ro-bind / /`, crashing `Just look` mode.
// Resolve every symlink target (explicit + top-2-level scan inside state dirs)
// and bind the real target directories writable too!
function expandWritablePaths(rawPaths, { agentId = null, env = process.env } = {}) {
  const exists = p => { try { return !!p && fs.existsSync(p); } catch { return false; } };
  const isSymlink = p => { try { return !!p && fs.lstatSync(p).isSymbolicLink(); } catch { return false; } };
  const realOf = p => { try { return fs.realpathSync(p); } catch { return null; } };

  const bound = new Set();
  const addPath = p => {
    if (!p || !exists(p)) return;
    const real = realOf(p);
    if (isSymlink(p)) {
      // Keep the symlink itself intact inside its parent, and unlock its real target.
      if (real && exists(real)) bound.add(real);
    } else {
      bound.add(path.resolve(p));
      if (real && real !== path.resolve(p) && exists(real)) bound.add(real);
    }
  };

  // Scan top 2 levels of each state directory for symlinks pointing outside $HOME.
  const scanSymlinks = (dir, depth = 0) => {
    if (depth > 2 || !dir || !exists(dir)) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name === 'node_modules' || e.name === '.git') continue;
      const full = path.join(dir, e.name);
      if (e.isSymbolicLink()) {
        const real = realOf(full);
        if (real && exists(real)) bound.add(real);
      } else if (e.isDirectory() && depth < 2) {
        scanSymlinks(full, depth + 1);
      }
    }
  };

  for (const p of rawPaths || []) {
    addPath(p);
    if (p && exists(p)) {
      try {
        if (fs.statSync(p).isDirectory()) scanSymlinks(p, 0);
      } catch {}
    }
  }
  for (const p of knownSymlinkSessionDirs(agentId, env)) {
    addPath(p);
  }

  // Sort shortest first and drop redundant children whose parent is already bound.
  const sorted = [...bound].sort((a, b) => a.length - b.length || a.localeCompare(b));
  const pruned = [];
  for (const p of sorted) {
    if (pruned.some(parent => p === parent || p.startsWith(parent + path.sep))) continue;
    pruned.push(p);
  }
  return pruned;
}

function wrapCommand(bin, args, {
  agentId,
  cwd,
  access = 'full',
  binds = [],
  extraWritable = [],
  extraReadable = [],
  env = process.env,
} = {}) {
  const bwrap = findBwrap(env);
  const exists = p => { try { return !!p && fs.existsSync(p); } catch { return false; } };

  if (access === 'look') {
    if (!bwrap) {
      const err = new Error('Just look mode requires Linux bubblewrap (bwrap), which is not available on this host.');
      err.code = 'SANDBOX_UNAVAILABLE';
      err.status = 409;
      throw err;
    }
    const runtimeDir = (env && env.XDG_RUNTIME_DIR) || null;
    const bwrapArgs = [
      '--ro-bind', '/', '/',
      '--dev', '/dev',
      '--proc', '/proc',
      '--tmpfs', '/tmp',
      '--unshare-pid',
      '--die-with-parent',
      '--new-session',
    ];
    if (runtimeDir) bwrapArgs.push('--tmpfs', runtimeDir);

    const hidden = p => p === '/tmp' || p.startsWith('/tmp/') || (runtimeDir && (p === runtimeDir || p.startsWith(runtimeDir + '/')));
    const caFiles = env
      ? [env.NODE_EXTRA_CA_CERTS, env.SSL_CERT_FILE, env.REQUESTS_CA_BUNDLE, env.CURL_CA_BUNDLE].filter(Boolean)
      : [];
    for (const p of [...new Set([cwd, path.dirname(bin), ...extraReadable, ...caFiles].filter(Boolean))]) {
      if (hidden(p) && exists(p)) bwrapArgs.push('--ro-bind', p, p);
    }
    const bindSources = (binds || []).map(pair => pair && pair[0]).filter(Boolean);
    const writable = expandWritablePaths([...stateDirsForAgent(agentId, env), ...extraWritable, ...bindSources], { agentId, env });
    for (const dir of writable) {
      if (exists(dir)) bwrapArgs.push('--bind', dir, dir);
    }
    for (const [from, to] of binds || []) {
      if (exists(from)) {
        try {
          const st = fs.statSync(from);
          if (st.isDirectory()) fs.mkdirSync(to, { recursive: true });
          else {
            fs.mkdirSync(path.dirname(to), { recursive: true });
            if (!exists(to)) fs.writeFileSync(to, '', { mode: 0o600 });
          }
        } catch {}
        bwrapArgs.push('--bind', from, to);
      }
    }
    bwrapArgs.push('--unsetenv', 'DBUS_SESSION_BUS_ADDRESS');
    if (cwd && exists(cwd)) bwrapArgs.push('--chdir', cwd);
    return { file: bwrap, args: [...bwrapArgs, '--', bin, ...args] };
  }

  if (binds && binds.length) {
    if (!bwrap) {
      const err = new Error('Alternate accounts require Linux bubblewrap (bwrap).');
      err.code = 'SANDBOX_UNAVAILABLE';
      err.status = 409;
      throw err;
    }
    const bwrapArgs = ['--dev-bind', '/', '/', '--die-with-parent'];
    for (const [from, to] of binds) {
      if (exists(from)) {
        try {
          const st = fs.statSync(from);
          if (st.isDirectory()) fs.mkdirSync(to, { recursive: true });
          else {
            fs.mkdirSync(path.dirname(to), { recursive: true });
            if (!exists(to)) fs.writeFileSync(to, '', { mode: 0o600 });
          }
        } catch {}
        bwrapArgs.push('--bind', from, to);
      }
    }
    if (cwd && exists(cwd)) bwrapArgs.push('--chdir', cwd);
    return { file: bwrap, args: [...bwrapArgs, '--', bin, ...args] };
  }

  return { file: bin, args };
}

function cleanChildEnv(env = process.env, extra = {}) {
  const out = { ...env, ...extra };
  for (const k of Object.keys(out)) {
    if (k.startsWith('CHATTERING_V2_')) delete out[k];
  }
  out.NO_COLOR = '1';
  out.TERM = out.TERM || 'dumb';
  return out;
}

module.exports = {
  homeDir,
  managedHarnessBinDirs,
  managedHarnessBinCandidates,
  withManagedHarnessPath,
  findBin,
  findBwrap,
  stateDirsForAgent,
  expandWritablePaths,
  wrapCommand,
  cleanChildEnv,
};
