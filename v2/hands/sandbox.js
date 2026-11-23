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

function homeDir(env = process.env) {
  return (env && env.HOME) || process.env.HOME || os.homedir();
}

function findBin(name, env = process.env, extraCandidates = []) {
  if (!name) return null;
  if (name.includes('/')) {
    try { fs.accessSync(name, fs.constants.X_OK); return name; } catch { return null; }
  }
  const pathDirs = String((env && env.PATH) || process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const p = path.join(dir, name);
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch {}
  }
  for (const cand of extraCandidates) {
    if (!cand) continue;
    try { fs.accessSync(cand, fs.constants.X_OK); return cand; } catch {}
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
  if (agentId === 'claude') return [path.join(h, '.claude'), path.join(h, '.claude.json')];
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
    for (const dir of [...new Set([cwd, path.dirname(bin), ...extraReadable].filter(Boolean))]) {
      if (hidden(dir) && exists(dir)) bwrapArgs.push('--ro-bind', dir, dir);
    }
    const writable = [...new Set([...stateDirsForAgent(agentId, env), ...extraWritable].filter(Boolean))];
    for (const dir of writable) {
      if (exists(dir)) bwrapArgs.push('--bind', dir, dir);
    }
    for (const [from, to] of binds || []) {
      if (exists(from)) bwrapArgs.push('--bind', from, to);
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
      if (exists(from)) bwrapArgs.push('--bind', from, to);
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
  findBin,
  findBwrap,
  stateDirsForAgent,
  wrapCommand,
  cleanChildEnv,
};
