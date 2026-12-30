'use strict';
// OS / Git / Sandbox / Container operations for Standardized Cloud Project
// Environments (design/121).
//
// Runs strictly inside `v2/hands/worker.js` behind the requester's OS account
// walls (never directly required by the hub server process, 100% design/106
// & disk-ratchet clean).

const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { homeDir, findBin, findBwrap, cleanChildEnv } = require('./sandbox.js');
const {
  RECIPE_CANDIDATES,
  LOCKFILE_CANDIDATES,
  parseJsonc,
  normalizeRepoRelativePath,
  formatEnvFile,
  redactSecrets,
  buildContainerBuildArgs,
  buildContainerCreateArgs,
  buildContainerExecArgs,
  buildBwrapExecArgs,
} = require('../../project-env.js');

const MAX_RECIPE_FILE_BYTES = 1024 * 1024;
const MAX_LOG_BYTES = 64 * 1024;
const DEFAULT_SETUP_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_EXEC_TIMEOUT_MS = 2 * 60 * 1000;
const USE_PROCESS_GROUP = process.platform !== 'win32';

function safeStem(raw, fallback = 'ws') {
  return String(raw || fallback).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || fallback;
}

function cacheBaseDir(env = process.env) {
  if (env && env.XDG_CACHE_HOME && path.isAbsolute(env.XDG_CACHE_HOME)) {
    return env.XDG_CACHE_HOME;
  }
  return path.join(homeDir(env), '.cache');
}

function projectEnvsRoot(env = process.env) {
  return path.join(cacheBaseDir(env), 'chattering', 'project-envs');
}

function projectCachesRoot(projectId, env = process.env) {
  return path.join(cacheBaseDir(env), 'chattering', 'project-env-caches', safeStem(projectId, 'project'));
}

function signalProcessTree(child, sig = 'SIGTERM') {
  if (!child || !child.pid) return;
  try {
    if (USE_PROCESS_GROUP) process.kill(-child.pid, sig);
    else child.kill(sig);
  } catch {
    try { child.kill(sig); } catch {}
  }
}

function execProgram(file, args, { cwd = undefined, env = process.env, timeoutMs = 30000, maxBuffer = 8 * 1024 * 1024 } = {}) {
  return new Promise(resolve => {
    execFile(file, args.map(String), { cwd, env, timeout: timeoutMs, maxBuffer, windowsHide: true }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err && typeof err.code === 'number' ? err.code : (err ? 1 : 0),
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
        timedOut: Boolean(err && err.killed && err.signal === 'SIGTERM'),
        error: err ? (err.message || String(err)) : null,
      });
    });
  });
}

function spawnCaptured(file, args, { cwd = undefined, env = process.env, timeoutMs = DEFAULT_EXEC_TIMEOUT_MS, secretValues = [] } = {}) {
  return new Promise(resolve => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const child = spawn(file, args.map(String), {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: USE_PROCESS_GROUP,
      windowsHide: true,
    });

    const clamp = (buf, chunk) => {
      const next = buf + chunk.toString('utf8');
      return next.length > MAX_LOG_BYTES * 2 ? next.slice(-MAX_LOG_BYTES * 2) : next;
    };
    child.stdout.on('data', d => { stdout = clamp(stdout, d); });
    child.stderr.on('data', d => { stderr = clamp(stderr, d); });

    const timer = setTimeout(() => {
      timedOut = true;
      signalProcessTree(child, 'SIGTERM');
      setTimeout(() => signalProcessTree(child, 'SIGKILL'), 1500).unref?.();
    }, Math.max(1000, Number(timeoutMs) || DEFAULT_EXEC_TIMEOUT_MS));
    if (timer.unref) timer.unref();

    const finish = exitCode => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const cleanOut = redactSecrets(
        stdout.length > MAX_LOG_BYTES ? '…' + stdout.slice(-MAX_LOG_BYTES) : stdout,
        secretValues
      );
      const cleanErr = redactSecrets(
        stderr.length > MAX_LOG_BYTES ? '…' + stderr.slice(-MAX_LOG_BYTES) : stderr,
        secretValues
      );
      resolve({
        ok: !timedOut && exitCode === 0,
        exitCode: timedOut ? 124 : (exitCode == null ? 1 : exitCode),
        timedOut,
        stdout: cleanOut,
        stderr: cleanErr,
      });
    };

    child.on('error', err => {
      stderr += `\n[spawn error] ${err && err.message ? err.message : err}`;
      finish(1);
    });
    child.on('close', code => finish(code));
  });
}

// Always disable repo hooks, fsmonitor, external protocols, credential helpers,
// and custom ssh/askpass commands on automated git operations so a cloned/untrusted
// repository `.git/config` cannot execute arbitrary code on the host during checkout/snapshot.
function execGitSafe(args, cwd, opts = {}) {
  const safeEnv = {
    ...(opts.env || process.env),
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  return execProgram('git', [
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.fsmonitor=false',
    '-c', 'core.sshCommand=/bin/false',
    '-c', 'core.askPass=',
    '-c', 'core.pager=cat',
    '-c', 'credential.helper=',
    '-c', 'protocol.ext.allow=never',
    ...args,
  ], { cwd, ...opts, env: safeEnv });
}

const SAFE_GIT_REF_RE = /^[A-Za-z0-9._/@^~+-]{1,160}$/;
function validateGitRef(ref) {
  const s = String(ref || '').trim();
  if (!s) return null;
  if (s.startsWith('-') || s.includes('..') || s.includes('@{') || /[\0\r\n\\]/.test(s) || !SAFE_GIT_REF_RE.test(s)) {
    throw Object.assign(new Error(`Invalid git ref / baseCommit: "${s.slice(0, 64)}"`), { status: 400, code: 'INVALID_GIT_REF' });
  }
  return s;
}

function allocateLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function isInsideRealDir(realRoot, candidatePath) {
  try {
    const real = fs.realpathSync(candidatePath);
    return real === realRoot || real.startsWith(realRoot + path.sep);
  } catch {
    return false;
  }
}

function readConfinedTextFile(realRoot, relPosixPath, { throwOnEscape = false } = {}) {
  const rel = normalizeRepoRelativePath(relPosixPath);
  if (!rel) return null;
  const full = path.join(realRoot, ...rel.split('/'));
  try {
    const lst = fs.lstatSync(full);
    if (!lst.isFile() && !lst.isSymbolicLink()) return null;
    if (!isInsideRealDir(realRoot, full)) {
      if (throwOnEscape && lst.isSymbolicLink()) {
        throw Object.assign(
          new Error(`Refusing to read symlinked recipe "${rel}" resolving outside repository root.`),
          { status: 403, code: 'RECIPE_SYMLINK_ESCAPE' }
        );
      }
      return null;
    }
    const st = fs.statSync(full);
    if (!st.isFile() || st.size > MAX_RECIPE_FILE_BYTES) return null;
    return fs.readFileSync(full, 'utf8');
  } catch (err) {
    if (err && err.code === 'RECIPE_SYMLINK_ESCAPE') throw err;
    return null;
  }
}

async function probeGitRepo(projectPath, env = process.env) {
  if (!projectPath || !fs.existsSync(projectPath)) {
    return { isGit: false, repoRoot: null, headCommit: null, branch: '', dirty: false };
  }
  const top = await execGitSafe(['rev-parse', '--show-toplevel'], projectPath, { env, timeoutMs: 8000 });
  if (!top.ok || !top.stdout.trim()) {
    return { isGit: false, repoRoot: null, headCommit: null, branch: '', dirty: false };
  }
  const repoRoot = top.stdout.trim();
  const head = await execGitSafe(['rev-parse', 'HEAD'], repoRoot, { env, timeoutMs: 8000 });
  if (!head.ok || !head.stdout.trim()) {
    return { isGit: true, repoRoot, headCommit: null, branch: '', dirty: false, hasCommits: false };
  }
  const br = await execGitSafe(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot, { env, timeoutMs: 8000 });
  const st = await execGitSafe(['status', '--porcelain'], repoRoot, { env, timeoutMs: 8000 });
  return {
    isGit: true,
    hasCommits: true,
    repoRoot,
    headCommit: head.stdout.trim(),
    branch: br.ok ? br.stdout.trim() : '',
    dirty: Boolean(st.ok && st.stdout.trim().length > 0),
  };
}

// Probe installed & reachable runtime drivers on this host.
async function probeDrivers(env = process.env) {
  const results = {};

  // 1. Docker
  const dockerBin = findBin('docker', env, ['/run/current-system/sw/bin/docker', '/usr/bin/docker', '/usr/local/bin/docker']);
  if (!dockerBin) {
    results.docker = { available: false, binary: null, version: null, reason: 'docker CLI not installed' };
  } else {
    const info = await execProgram(dockerBin, ['info', '--format', '{{.ServerVersion}}'], { env, timeoutMs: 4000 });
    results.docker = info.ok
      ? { available: true, binary: dockerBin, version: info.stdout.trim() || 'available', reason: null }
      : { available: false, binary: dockerBin, version: null, reason: (info.stderr || info.error || 'docker daemon unreachable').trim().slice(0, 200) };
  }

  // 2. Podman
  const podmanBin = findBin('podman', env, ['/run/current-system/sw/bin/podman', '/usr/bin/podman', '/usr/local/bin/podman']);
  if (!podmanBin) {
    results.podman = { available: false, binary: null, version: null, reason: 'podman CLI not installed' };
  } else {
    const info = await execProgram(podmanBin, ['info', '--format', '{{.Version.Version}}'], { env, timeoutMs: 4000 });
    results.podman = info.ok
      ? { available: true, binary: podmanBin, version: info.stdout.trim() || 'available', rootless: true, reason: null }
      : { available: false, binary: podmanBin, version: null, reason: (info.stderr || info.error || 'podman unavailable').trim().slice(0, 200) };
  }

  // 3. Worktree + Bubblewrap (lightweight Linux namespace/mount sandbox)
  const gitBin = findBin('git', env, ['/run/current-system/sw/bin/git', '/usr/bin/git']);
  const bwrapBin = findBwrap(env);
  if (!gitBin) {
    results['worktree-bwrap'] = { available: false, binary: null, version: null, reason: 'git is not installed' };
  } else if (!bwrapBin) {
    results['worktree-bwrap'] = { available: false, binary: null, version: null, reason: 'bubblewrap (bwrap) is not available on this host' };
  } else {
    const smoke = await execProgram(bwrapBin, ['--ro-bind', '/', '/', '--unshare-pid', '--die-with-parent', '--', 'true'], { env, timeoutMs: 3000 });
    const ver = smoke.ok ? await execProgram(bwrapBin, ['--version'], { env, timeoutMs: 2000 }) : null;
    results['worktree-bwrap'] = smoke.ok
      ? { available: true, binary: bwrapBin, version: (ver && ver.stdout.trim()) || 'bwrap', reason: null }
      : { available: false, binary: bwrapBin, version: null, reason: (smoke.stderr || smoke.error || 'bwrap user namespaces unavailable').trim().slice(0, 200) };
  }

  // 4. Nix (optional toolchain enhancer for flake.nix projects)
  const nixBin = findBin('nix', env, ['/run/current-system/sw/bin/nix', '/nix/var/nix/profiles/default/bin/nix']);
  if (nixBin) {
    const ver = await execProgram(nixBin, ['--version'], { env, timeoutMs: 3000 });
    results.nix = { available: ver.ok, binary: nixBin, version: ver.ok ? ver.stdout.trim() : null };
  } else {
    results.nix = { available: false, binary: null, version: null };
  }

  return results;
}

// Safely read recipe files & lockfiles from a project directory (strictly
// confined to realRoot via realpath checks).
async function readProjectRecipeFiles({ projectPath }, env = process.env) {
  if (!projectPath || typeof projectPath !== 'string' || !path.isAbsolute(projectPath)) {
    throw Object.assign(new Error('An absolute projectPath is required.'), { status: 400 });
  }
  if (!fs.existsSync(projectPath)) {
    throw Object.assign(new Error(`Project directory does not exist: ${projectPath}`), { status: 404 });
  }
  const realRoot = fs.realpathSync(projectPath);
  const files = {};

  for (const rel of RECIPE_CANDIDATES) {
    const text = readConfinedTextFile(realRoot, rel, { throwOnEscape: true });
    if (text != null) files[rel] = text;
  }

  // Read any custom Dockerfile / Nix path referenced inside the primary recipe
  // so deterministic fingerprinting includes the referenced file contents too.
  const maybeReadReferenced = (rawObj, baseDir = '') => {
    if (!rawObj || typeof rawObj !== 'object') return;
    const refs = [
      rawObj.dockerfile,
      rawObj.dockerFile,
      rawObj.build && rawObj.build.dockerfile,
      rawObj.nix && rawObj.nix.flake,
      rawObj.nix && rawObj.nix.shell,
    ];
    for (const r of refs) {
      if (!r || typeof r !== 'string') continue;
      const norm = normalizeRepoRelativePath(r, { baseDir });
      if (norm && !(norm in files)) {
        const text = readConfinedTextFile(realRoot, norm);
        if (text != null) files[norm] = text;
      }
    }
  };

  if (typeof files['.chattering/env.json'] === 'string') {
    try { maybeReadReferenced(parseJsonc(files['.chattering/env.json']), ''); } catch {}
  } else if (typeof files['.devcontainer/devcontainer.json'] === 'string') {
    try { maybeReadReferenced(parseJsonc(files['.devcontainer/devcontainer.json']), '.devcontainer'); } catch {}
  } else if (typeof files['.devcontainer.json'] === 'string') {
    try { maybeReadReferenced(parseJsonc(files['.devcontainer.json']), ''); } catch {}
  }

  for (const lf of LOCKFILE_CANDIDATES) {
    const text = readConfinedTextFile(realRoot, lf);
    if (text != null) files[lf] = text;
  }

  const git = await probeGitRepo(realRoot, env);
  return { projectPath: realRoot, files, git };
}

function copyProjectFallback(srcDir, dstDir) {
  const SKIP = new Set(['.git', 'node_modules', '.next', 'dist', 'target', '.venv', '__pycache__']);
  fs.mkdirSync(dstDir, { recursive: true, mode: 0o700 });
  const copyRec = (from, to) => {
    for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
      if (SKIP.has(entry.name)) continue;
      const s = path.join(from, entry.name);
      const d = path.join(to, entry.name);
      if (entry.isDirectory()) {
        fs.mkdirSync(d, { recursive: true });
        copyRec(s, d);
      } else if (entry.isFile()) {
        fs.copyFileSync(s, d);
      }
    }
  };
  copyRec(srcDir, dstDir);
}

async function createCheckout({ projectPath, workspaceId, baseCommit = null }, env = process.env) {
  const safeId = safeStem(workspaceId, 'ws');
  const baseDir = path.join(projectEnvsRoot(env), safeId);
  const worktreePath = path.join(baseDir, 'worktree');
  const cacheDir = path.join(baseDir, 'cache');
  const tmpDir = path.join(baseDir, 'tmp');

  fs.mkdirSync(baseDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });

  if (fs.existsSync(worktreePath)) {
    fs.rmSync(worktreePath, { recursive: true, force: true });
  }

  const git = await probeGitRepo(projectPath, env);
  const branch = `chattering-env/${safeId.slice(0, 28)}`;

  if (git.isGit && git.hasCommits && git.repoRoot) {
    const startRef = baseCommit ? validateGitRef(baseCommit) : validateGitRef(git.headCommit);
    // Remove stale branch if reusing an ID
    await execGitSafe(['branch', '-D', branch], git.repoRoot, { env, timeoutMs: 10000 }).catch(() => {});
    const wt = await execGitSafe(
      ['worktree', 'add', '-b', branch, worktreePath, startRef],
      git.repoRoot,
      { env, timeoutMs: 60000 }
    );
    if (wt.ok) {
      const head = await execGitSafe(['rev-parse', 'HEAD'], worktreePath, { env, timeoutMs: 8000 });
      return {
        baseDir,
        worktreePath,
        cacheDir,
        tmpDir,
        checkoutKind: 'git-worktree',
        repoRoot: git.repoRoot,
        branch,
        baseCommit: startRef,
        headCommit: head.ok ? head.stdout.trim() : startRef,
      };
    }

    // Fallback when `.git` is read-only (e.g. cross-account shared repo): local clone
    try { fs.rmSync(worktreePath, { recursive: true, force: true }); } catch {}
    const cl = await execGitSafe(
      ['clone', '--local', '--no-hardlinks', git.repoRoot, worktreePath],
      baseDir,
      { env, timeoutMs: 120000 }
    );
    if (!cl.ok) {
      throw Object.assign(
        new Error(`Could not provision isolated workspace checkout: ${(wt.stderr || cl.stderr || wt.stdout).trim()}`),
        { status: 500, code: 'CHECKOUT_FAILED' }
      );
    }
    const co = await execGitSafe(['checkout', '-b', branch, startRef], worktreePath, { env, timeoutMs: 30000 });
    if (!co.ok) {
      throw Object.assign(
        new Error(`Could not check out base commit ${startRef}: ${(co.stderr || co.stdout).trim()}`),
        { status: 500, code: 'CHECKOUT_FAILED' }
      );
    }
    const head = await execGitSafe(['rev-parse', 'HEAD'], worktreePath, { env, timeoutMs: 8000 });
    return {
      baseDir,
      worktreePath,
      cacheDir,
      tmpDir,
      checkoutKind: 'git-clone',
      repoRoot: git.repoRoot,
      branch,
      baseCommit: startRef,
      headCommit: head.ok ? head.stdout.trim() : startRef,
    };
  }

  // Non-git project fallback: isolated copy
  copyProjectFallback(projectPath, worktreePath);
  return {
    baseDir,
    worktreePath,
    cacheDir,
    tmpDir,
    checkoutKind: 'copy',
    repoRoot: null,
    branch: '',
    baseCommit: null,
    headCommit: null,
  };
}

// Non-destructive git snapshot: captures uncommitted edits AND untracked files
// into an anchored commit using a temporary GIT_INDEX_FILE so the source
// workspace's working tree and staging area are NEVER modified!
async function snapshotCheckout({ repoRoot = null, worktreePath, workspaceId, label = '' }, env = process.env) {
  if (!worktreePath || !fs.existsSync(worktreePath)) {
    throw Object.assign(new Error('Workspace checkout directory no longer exists on disk.'), { status: 404 });
  }
  const git = await probeGitRepo(worktreePath, env);
  if (!git.isGit || !git.hasCommits) {
    return { isGit: false, commit: null, branch: '', dirty: false, snapshotRef: null, worktreePath };
  }

  if (!git.dirty) {
    return {
      isGit: true,
      commit: git.headCommit,
      branch: git.branch,
      dirty: false,
      snapshotRef: null,
      repoRoot: repoRoot || git.repoRoot,
    };
  }

  const tmpIndex = path.join(os.tmpdir(), `ch-env-idx-${safeStem(workspaceId)}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
  const snapEnv = {
    ...env,
    GIT_INDEX_FILE: tmpIndex,
    GIT_AUTHOR_NAME: 'Chattering Env Snapshot',
    GIT_AUTHOR_EMAIL: 'env@chattering.local',
    GIT_COMMITTER_NAME: 'Chattering Env Snapshot',
    GIT_COMMITTER_EMAIL: 'env@chattering.local',
  };

  try {
    const rt = await execGitSafe(['read-tree', 'HEAD'], worktreePath, { env: snapEnv, timeoutMs: 20000 });
    if (!rt.ok) throw new Error(`read-tree failed: ${rt.stderr}`);
    const add = await execGitSafe(['add', '-A'], worktreePath, { env: snapEnv, timeoutMs: 30000 });
    if (!add.ok) throw new Error(`add -A failed: ${add.stderr}`);
    const wt = await execGitSafe(['write-tree'], worktreePath, { env: snapEnv, timeoutMs: 20000 });
    if (!wt.ok || !wt.stdout.trim()) throw new Error(`write-tree failed: ${wt.stderr}`);
    const treeHash = wt.stdout.trim();
    const msg = `chattering-env snapshot: ${String(label || workspaceId || 'handoff').replace(/[\r\n]+/g, ' ').slice(0, 120)}`;
    const ct = await execGitSafe(['commit-tree', treeHash, '-p', git.headCommit, '-m', msg], worktreePath, { env: snapEnv, timeoutMs: 20000 });
    if (!ct.ok || !ct.stdout.trim()) throw new Error(`commit-tree failed: ${ct.stderr}`);
    const snapCommit = ct.stdout.trim();

    const snapshotRef = `refs/chattering-envs/snapshots/${safeStem(workspaceId)}/${Date.now()}`;
    const refTarget = repoRoot && fs.existsSync(repoRoot) ? repoRoot : worktreePath;
    await execGitSafe(['update-ref', snapshotRef, snapCommit], refTarget, { env, timeoutMs: 10000 }).catch(() => {});

    // If checkout was an independent git-clone (not sharing object store with repoRoot),
    // fetch the snapshot commit into repoRoot if writable so forks from repoRoot find it.
    if (repoRoot && fs.existsSync(repoRoot) && path.resolve(repoRoot) !== path.resolve(git.repoRoot)) {
      const checkObj = await execGitSafe(['cat-file', '-e', `${snapCommit}^{commit}`], repoRoot, { env, timeoutMs: 5000 });
      if (!checkObj.ok) {
        await execGitSafe(['fetch', worktreePath, `${snapCommit}:${snapshotRef}`], repoRoot, { env, timeoutMs: 20000 }).catch(() => {});
      }
    }

    return {
      isGit: true,
      commit: snapCommit,
      branch: git.branch,
      dirty: true,
      snapshotRef,
      repoRoot: repoRoot || git.repoRoot,
      sourceWorktreePath: worktreePath,
    };
  } finally {
    try { fs.rmSync(tmpIndex, { force: true }); } catch {}
  }
}

async function removeCheckout({ repoRoot = null, worktreePath = null, branch = '', workspaceId = '', baseDir = null }, env = process.env) {
  if (repoRoot && fs.existsSync(repoRoot)) {
    if (worktreePath) {
      await execGitSafe(['worktree', 'remove', '--force', worktreePath], repoRoot, { env, timeoutMs: 20000 }).catch(() => {});
    }
    await execGitSafe(['worktree', 'prune'], repoRoot, { env, timeoutMs: 15000 }).catch(() => {});
    if (branch && String(branch).startsWith('chattering-env/')) {
      await execGitSafe(['branch', '-D', branch], repoRoot, { env, timeoutMs: 10000 }).catch(() => {});
    }
    if (workspaceId) {
      const refs = await execGitSafe(
        ['for-each-ref', '--format=%(refname)', `refs/chattering-envs/snapshots/${safeStem(workspaceId)}`],
        repoRoot,
        { env, timeoutMs: 10000 }
      );
      if (refs.ok && refs.stdout.trim()) {
        for (const r of refs.stdout.trim().split('\n').filter(Boolean)) {
          await execGitSafe(['update-ref', '-d', r], repoRoot, { env, timeoutMs: 5000 }).catch(() => {});
        }
      }
    }
  }
  const targetDir = baseDir || (workspaceId ? path.join(projectEnvsRoot(env), safeStem(workspaceId)) : worktreePath);
  if (targetDir && fs.existsSync(targetDir)) {
    try { fs.rmSync(targetDir, { recursive: true, force: true }); } catch {}
  }
  return { removed: true };
}

// ---- Worktree + Bubblewrap Driver ----

async function bwrapExec({
  worktreePath,
  cacheDir = null,
  tmpDir = null,
  command,
  envVars = {},
  secrets = {},
  timeoutMs = DEFAULT_EXEC_TIMEOUT_MS,
  readOnly = false,
}, env = process.env) {
  const bwrapBin = findBwrap(env);
  if (!bwrapBin) {
    throw Object.assign(new Error('Linux bubblewrap (bwrap) is not available on this host.'), { status: 409, code: 'DRIVER_UNAVAILABLE' });
  }
  if (!worktreePath || !fs.existsSync(worktreePath)) {
    throw Object.assign(new Error('Workspace worktree does not exist.'), { status: 404 });
  }
  const mergedEnv = cleanChildEnv(env, {
    ...(envVars || {}),
    ...(secrets || {}),
    ...(cacheDir ? { XDG_CACHE_HOME: cacheDir } : {}),
  });
  const secretValues = Object.values(secrets || {}).filter(v => typeof v === 'string' && v.length >= 4);
  const { file, args } = buildBwrapExecArgs({
    bwrapBin,
    worktreePath,
    cacheDir,
    tmpDir,
    command,
    readOnly,
  });
  return spawnCaptured(file, args, {
    cwd: worktreePath,
    env: mergedEnv,
    timeoutMs,
    secretValues,
  });
}

async function bwrapCreate({
  workspaceId,
  projectPath,
  spec,
  baseCommit = null,
  secrets = {},
  setupTimeoutMs = DEFAULT_SETUP_TIMEOUT_MS,
}, env = process.env) {
  const bwrapBin = findBwrap(env);
  if (!bwrapBin) {
    throw Object.assign(new Error('Linux bubblewrap (bwrap) is not available on this host.'), { status: 409, code: 'DRIVER_UNAVAILABLE' });
  }

  const checkout = await createCheckout({ projectPath, workspaceId, baseCommit }, env);
  const logLines = [
    `[env] driver=worktree-bwrap checkout=${checkout.checkoutKind} branch=${checkout.branch || 'none'} commit=${checkout.headCommit ? checkout.headCommit.slice(0, 10) : 'none'}`,
  ];

  try {
    if (spec && spec.kind === 'nix') {
      const nixBin = findBin('nix', env);
      logLines.push(nixBin ? `[env] nix flake detected (${spec.nix && spec.nix.flake || 'flake.nix'}) via ${nixBin}` : '[env] nix flake detected (nix binary not on PATH; running in host toolchain)');
    }

    const cmds = Array.isArray(spec && spec.setupCommands) ? spec.setupCommands : [];
    for (let i = 0; i < cmds.length; i++) {
      const cmd = cmds[i];
      logLines.push(`[setup ${i + 1}/${cmds.length}] $ ${cmd}`);
      const res = await bwrapExec({
        worktreePath: checkout.worktreePath,
        cacheDir: checkout.cacheDir,
        tmpDir: checkout.tmpDir,
        command: cmd,
        envVars: (spec && spec.env) || {},
        secrets,
        timeoutMs: setupTimeoutMs,
      }, env);
      if (res.stdout.trim()) logLines.push(res.stdout.trimEnd());
      if (res.stderr.trim()) logLines.push(res.stderr.trimEnd());
      if (!res.ok) {
        const msg = `Setup command ${i + 1} exited with code ${res.exitCode}${res.timedOut ? ' (timed out)' : ''}.`;
        logLines.push(`[setup error] ${msg}`);
        throw Object.assign(new Error(msg), {
          status: 500,
          code: 'SETUP_FAILED',
          logs: logLines.join('\n'),
        });
      }
    }

    return {
      ...checkout,
      forwardedPorts: [],
      logs: logLines.join('\n'),
    };
  } catch (err) {
    // Roll back checkout cleanly so failed provisions never leave orphan worktrees.
    await removeCheckout(checkout, env).catch(() => {});
    throw err;
  }
}

async function bwrapSleep({ worktreePath, repoRoot = null }, env = process.env) {
  if (!worktreePath || !fs.existsSync(worktreePath)) {
    return { slept: true, preserved: false, headCommit: null, dirty: false };
  }
  const git = await probeGitRepo(worktreePath, env);
  return {
    slept: true,
    preserved: true,
    repoRoot: repoRoot || git.repoRoot,
    headCommit: git.headCommit,
    dirty: git.dirty,
  };
}

async function bwrapWake({ worktreePath }, env = process.env) {
  if (!worktreePath || !fs.existsSync(worktreePath)) {
    throw Object.assign(new Error('Workspace worktree missing on disk; recreate workspace.'), { status: 404, code: 'WORKTREE_MISSING' });
  }
  const git = await probeGitRepo(worktreePath, env);
  return {
    awake: true,
    worktreePath,
    headCommit: git.headCommit,
    dirty: git.dirty,
  };
}

async function bwrapDestroy(params, env = process.env) {
  return removeCheckout(params, env);
}

// ---- Container Driver (Docker / Podman) ----

function resolveContainerBinary(driverName, env = process.env) {
  const name = driverName === 'podman' ? 'podman' : 'docker';
  const bin = findBin(name, env, [`/run/current-system/sw/bin/${name}`, `/usr/bin/${name}`, `/usr/local/bin/${name}`]);
  if (!bin) {
    throw Object.assign(new Error(`${name} CLI is not installed on this host.`), { status: 409, code: 'DRIVER_UNAVAILABLE' });
  }
  return bin;
}

async function writeEphemeralEnvFile(envMap, dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const envFile = path.join(dir, `.env.${process.pid}.${crypto.randomBytes(6).toString('hex')}`);
  const content = formatEnvFile(envMap);
  fs.writeFileSync(envFile, content, { mode: 0o600 });
  return envFile;
}

async function containerEnsureImage({ driver = 'docker', spec, repoRoot, imageTag }, env = process.env) {
  const binary = resolveContainerBinary(driver, env);
  const targetImage = spec && spec.dockerfile ? imageTag : (spec && spec.image);
  if (!targetImage) {
    throw Object.assign(new Error('Container driver requires an image or Dockerfile in the project environment spec.'), { status: 400 });
  }

  const inspect = await execProgram(binary, ['image', 'inspect', targetImage], { env, timeoutMs: 10000 });
  if (inspect.ok) {
    return { imageTag: targetImage, cached: true, logs: `[image] cache hit: ${targetImage}` };
  }

  if (spec && spec.dockerfile) {
    // Re-verify realpath confinement of both Dockerfile and buildContext strictly
    // inside realRepoRoot BEFORE invoking docker/podman build so a symlinked
    // Dockerfile or buildContext can NEVER expose host files to the build context!
    const realRepoRoot = fs.realpathSync(repoRoot);
    const dfCandidate = path.resolve(realRepoRoot, spec.dockerfile);
    const ctxCandidate = path.resolve(realRepoRoot, spec.buildContext || '.');
    if (!isInsideRealDir(realRepoRoot, dfCandidate)) {
      throw Object.assign(
        new Error(`Refusing container build: Dockerfile "${spec.dockerfile}" resolves outside repository root.`),
        { status: 403, code: 'DOCKERFILE_ESCAPE' }
      );
    }
    if (!isInsideRealDir(realRepoRoot, ctxCandidate)) {
      throw Object.assign(
        new Error(`Refusing container build: buildContext "${spec.buildContext || '.'}" resolves outside repository root.`),
        { status: 403, code: 'BUILD_CONTEXT_ESCAPE' }
      );
    }
    const built = buildContainerBuildArgs({ binary, spec, repoRoot: realRepoRoot, imageTag: targetImage });
    const res = await spawnCaptured(built.file, built.args, { cwd: realRepoRoot, env, timeoutMs: 15 * 60 * 1000 });
    if (!res.ok) {
      throw Object.assign(
        new Error(`Container image build failed (exit ${res.exitCode}): ${(res.stderr || res.stdout).slice(-600)}`),
        { status: 500, code: 'IMAGE_BUILD_FAILED', logs: [res.stdout, res.stderr].filter(Boolean).join('\n') }
      );
    }
    return { imageTag: targetImage, cached: false, logs: `[image] built ${targetImage}\n${res.stdout}\n${res.stderr}`.trim() };
  }

  const pull = await spawnCaptured(binary, ['pull', targetImage], { env, timeoutMs: 10 * 60 * 1000 });
  if (!pull.ok) {
    throw Object.assign(
      new Error(`Container image pull failed for ${targetImage}: ${(pull.stderr || pull.stdout).slice(-400)}`),
      { status: 500, code: 'IMAGE_PULL_FAILED', logs: [pull.stdout, pull.stderr].filter(Boolean).join('\n') }
    );
  }
  return { imageTag: targetImage, cached: false, logs: `[image] pulled ${targetImage}\n${pull.stdout}`.trim() };
}

async function containerCreate({
  driver = 'docker',
  workspaceId,
  projectId,
  projectPath,
  spec,
  fingerprint,
  imageTag,
  baseCommit = null,
  secrets = {},
  approvedPrivileges = [],
  setupTimeoutMs = DEFAULT_SETUP_TIMEOUT_MS,
}, env = process.env) {
  const binary = resolveContainerBinary(driver, env);
  const checkout = await createCheckout({ projectPath, workspaceId, baseCommit }, env);
  const containerName = `chattering-env-${safeStem(workspaceId).slice(0, 40)}`;
  const cacheRoot = projectCachesRoot(projectId, env);
  fs.mkdirSync(cacheRoot, { recursive: true, mode: 0o700 });
  for (const cm of (spec && spec.cacheMounts) || []) {
    if (cm && cm.name) fs.mkdirSync(path.join(cacheRoot, cm.name), { recursive: true, mode: 0o700 });
  }

  const logLines = [];
  let containerCreated = false;
  let envFilePath = null;

  try {
    const imgRes = await containerEnsureImage({ driver, spec, repoRoot: checkout.repoRoot || projectPath, imageTag }, env);
    logLines.push(imgRes.logs);

    const portMappings = [];
    for (const fp of (spec && spec.forwardedPorts) || []) {
      const hostPort = await allocateLoopbackPort();
      portMappings.push({ hostPort, containerPort: fp.port, label: fp.label || '', protocol: fp.protocol || 'http' });
    }

    const runtimeEnv = {
      ...((spec && spec.env) || {}),
      ...(secrets || {}),
    };
    const secretValues = Object.values(secrets || {}).filter(v => typeof v === 'string' && v.length >= 4);
    if (Object.keys(runtimeEnv).length > 0) {
      envFilePath = await writeEphemeralEnvFile(runtimeEnv, checkout.tmpDir);
    }

    const uid = typeof process.getuid === 'function' ? process.getuid() : 1000;
    const gid = typeof process.getgid === 'function' ? process.getgid() : 1000;
    const createCmd = buildContainerCreateArgs({
      binary,
      spec,
      containerName,
      imageTag: imgRes.imageTag,
      worktreePath: checkout.worktreePath,
      cacheRoot,
      envFilePath,
      uid,
      gid,
      labels: {
        'chattering.workspace': workspaceId,
        'chattering.project': projectId || '',
        'chattering.fingerprint': fingerprint || '',
      },
      portMappings,
      approvedPrivileges,
    });

    const runRes = await spawnCaptured(createCmd.file, createCmd.args, { env, timeoutMs: 60000, secretValues });
    if (envFilePath) {
      try { fs.unlinkSync(envFilePath); } catch {}
      envFilePath = null;
    }
    if (!runRes.ok) {
      throw Object.assign(
        new Error(`Failed to start ${driver} container: ${(runRes.stderr || runRes.stdout).trim().slice(0, 400)}`),
        { status: 500, code: 'CONTAINER_START_FAILED', logs: [logLines.join('\n'), runRes.stderr].filter(Boolean).join('\n') }
      );
    }
    containerCreated = true;
    const containerId = runRes.stdout.trim().split('\n')[0] || containerName;
    logLines.push(`[container] started ${containerName} (${containerId.slice(0, 12)}) image=${imgRes.imageTag}`);

    // Execute postCreate / setup commands inside the running container
    const cmds = Array.isArray(spec && spec.setupCommands) ? spec.setupCommands : [];
    for (let i = 0; i < cmds.length; i++) {
      const cmd = cmds[i];
      logLines.push(`[setup ${i + 1}/${cmds.length}] $ ${cmd}`);
      const execCmd = buildContainerExecArgs({
        binary,
        containerName,
        workdir: (spec && spec.workspaceFolder) || '/workspace',
        command: cmd,
      });
      const res = await spawnCaptured(execCmd.file, execCmd.args, { env, timeoutMs: setupTimeoutMs, secretValues });
      if (res.stdout.trim()) logLines.push(res.stdout.trimEnd());
      if (res.stderr.trim()) logLines.push(res.stderr.trimEnd());
      if (!res.ok) {
        const msg = `Container setup command ${i + 1} failed with exit ${res.exitCode}.`;
        logLines.push(`[setup error] ${msg}`);
        throw Object.assign(new Error(msg), { status: 500, code: 'SETUP_FAILED', logs: logLines.join('\n') });
      }
    }

    return {
      ...checkout,
      containerId,
      containerName,
      imageTag: imgRes.imageTag,
      forwardedPorts: portMappings,
      logs: logLines.join('\n'),
    };
  } catch (err) {
    if (envFilePath) {
      try { fs.unlinkSync(envFilePath); } catch {}
    }
    if (containerCreated) {
      await execProgram(binary, ['rm', '-f', containerName], { env, timeoutMs: 15000 }).catch(() => {});
    }
    await removeCheckout(checkout, env).catch(() => {});
    throw err;
  }
}

async function containerExec({
  driver = 'docker',
  containerName,
  workdir = '/workspace',
  command,
  secrets = {},
  envVars = {},
  tmpDir = os.tmpdir(),
  timeoutMs = DEFAULT_EXEC_TIMEOUT_MS,
}, env = process.env) {
  const binary = resolveContainerBinary(driver, env);
  const merged = { ...(envVars || {}), ...(secrets || {}) };
  const secretValues = Object.values(secrets || {}).filter(v => typeof v === 'string' && v.length >= 4);
  let envFilePath = null;
  try {
    if (Object.keys(merged).length > 0) {
      envFilePath = await writeEphemeralEnvFile(merged, tmpDir);
    }
    const cmd = buildContainerExecArgs({ binary, containerName, workdir, command, envFilePath });
    return await spawnCaptured(cmd.file, cmd.args, { env, timeoutMs, secretValues });
  } finally {
    if (envFilePath) {
      try { fs.unlinkSync(envFilePath); } catch {}
    }
  }
}

async function containerSleep({ driver = 'docker', containerName, worktreePath }, env = process.env) {
  const binary = resolveContainerBinary(driver, env);
  // Stop (rather than pause) frees memory while keeping container filesystem + host worktree intact.
  const res = await execProgram(binary, ['stop', '-t', '5', containerName], { env, timeoutMs: 20000 });
  const git = worktreePath && fs.existsSync(worktreePath) ? await probeGitRepo(worktreePath, env) : { headCommit: null, dirty: false };
  return {
    slept: true,
    ok: res.ok,
    headCommit: git.headCommit,
    dirty: git.dirty,
    note: res.ok ? 'Container stopped; worktree preserved on disk.' : (res.stderr || '').trim(),
  };
}

async function containerWake({ driver = 'docker', containerName, worktreePath }, env = process.env) {
  const binary = resolveContainerBinary(driver, env);
  const res = await execProgram(binary, ['start', containerName], { env, timeoutMs: 20000 });
  if (!res.ok) {
    throw Object.assign(
      new Error(`Failed to wake ${driver} container ${containerName}: ${(res.stderr || res.stdout).trim()}`),
      { status: 500, code: 'CONTAINER_WAKE_FAILED' }
    );
  }
  const git = worktreePath && fs.existsSync(worktreePath) ? await probeGitRepo(worktreePath, env) : { headCommit: null, dirty: false };
  return { awake: true, worktreePath, headCommit: git.headCommit, dirty: git.dirty };
}

async function containerLogs({ driver = 'docker', containerName, tail = 200, secretValues = [] }, env = process.env) {
  const binary = resolveContainerBinary(driver, env);
  const res = await execProgram(binary, ['logs', '--tail', String(Math.max(10, Math.min(2000, Number(tail) || 200))), containerName], { env, timeoutMs: 10000 });
  const combined = [res.stdout, res.stderr].filter(Boolean).join('\n');
  return { logs: redactSecrets(combined, secretValues) };
}

async function containerDestroy({ driver = 'docker', containerName, repoRoot, worktreePath, branch, workspaceId, baseDir }, env = process.env) {
  try {
    const binary = resolveContainerBinary(driver, env);
    if (containerName) {
      await execProgram(binary, ['rm', '-f', containerName], { env, timeoutMs: 15000 }).catch(() => {});
    }
  } catch {}
  return removeCheckout({ repoRoot, worktreePath, branch, workspaceId, baseDir }, env);
}

async function containerListManaged({ driver = 'docker' }, env = process.env) {
  try {
    const binary = resolveContainerBinary(driver, env);
    const res = await execProgram(binary, [
      'ps', '-a',
      '--filter', 'label=chattering.managed=true',
      '--format', '{{.ID}}\t{{.Names}}\t{{.State}}\t{{.Label "chattering.workspace"}}',
    ], { env, timeoutMs: 10000 });
    if (!res.ok) return [];
    return res.stdout.trim().split('\n').filter(Boolean).map(line => {
      const [id, name, state, workspaceId] = line.split('\t');
      return { driver, id, name, state, workspaceId: workspaceId || '' };
    });
  } catch {
    return [];
  }
}

module.exports = {
  probeDrivers,
  readProjectRecipeFiles,
  probeGitRepo,
  createCheckout,
  snapshotCheckout,
  removeCheckout,
  bwrapCreate,
  bwrapExec,
  bwrapSleep,
  bwrapWake,
  bwrapDestroy,
  containerEnsureImage,
  containerCreate,
  containerExec,
  containerSleep,
  containerWake,
  containerLogs,
  containerDestroy,
  containerListManaged,
};
