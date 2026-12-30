'use strict';
// Isolated workspace git-worktree & verifier command operations for Chattering
// Universal Goals & Cross-Pollinating Autoresearch.
//
// Runs strictly inside the person's `v2/hands/worker.js` process so OS account
// permissions govern every file, git worktree, and benchmark command (design/106).

const fs = require('node:fs');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');
const { homeDir, cleanChildEnv, USE_PROCESS_GROUP, signalProcessTree } = require('./sandbox.js');

const MAX_OUTPUT_BYTES = 16 * 1024;
const MAX_DIFF_BYTES = 24 * 1024;

function execGit(args, cwd, { env = process.env, timeoutMs = 20000, maxBuffer = 4 * 1024 * 1024 } = {}) {
  return new Promise(resolve => {
    execFile('git', args, { cwd, env, timeout: timeoutMs, maxBuffer }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err && typeof err.code === 'number' ? err.code : (err ? 1 : 0),
        stdout: String(stdout || ''),
        stderr: String(stderr || ''),
      });
    });
  });
}

function safeStem(raw, fallback = 'id') {
  return String(raw || fallback).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || fallback;
}

function worktreesBaseDir(env = process.env) {
  const cacheBase = env.XDG_CACHE_HOME && path.isAbsolute(env.XDG_CACHE_HOME)
    ? env.XDG_CACHE_HOME
    : path.join(homeDir(env), '.cache');
  return path.join(cacheBase, 'chattering', 'goal-worktrees');
}

async function goalGitProbe(cwd, env = process.env) {
  if (!cwd || !fs.existsSync(cwd)) {
    return { isGit: false, repoRoot: null, headCommit: null, branch: null, dirty: false };
  }
  const top = await execGit(['rev-parse', '--show-toplevel'], cwd, { env });
  if (!top.ok || !top.stdout.trim()) {
    return { isGit: false, repoRoot: null, headCommit: null, branch: null, dirty: false };
  }
  const repoRoot = top.stdout.trim();
  const head = await execGit(['rev-parse', 'HEAD'], repoRoot, { env });
  if (!head.ok || !head.stdout.trim()) {
    return { isGit: false, repoRoot, headCommit: null, branch: null, dirty: false, reason: 'Repository has no commits yet.' };
  }
  const br = await execGit(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot, { env });
  const st = await execGit(['status', '--porcelain'], repoRoot, { env });
  return {
    isGit: true,
    repoRoot,
    headCommit: head.stdout.trim(),
    branch: br.ok ? br.stdout.trim() : '',
    dirty: Boolean(st.ok && st.stdout.trim().length > 0),
  };
}

async function goalWorktreeCreate({ repoRoot, goalId, attemptId, baseCommit }, env = process.env) {
  if (!repoRoot || !baseCommit) {
    throw Object.assign(new Error('repoRoot and baseCommit are required to create a goal worktree.'), { status: 400 });
  }
  const safeG = safeStem(goalId, 'goal');
  const safeA = safeStem(attemptId, 'att');
  const wtRoot = path.join(worktreesBaseDir(env), safeG);
  fs.mkdirSync(wtRoot, { recursive: true, mode: 0o700 });
  const wtPath = path.join(wtRoot, safeA);

  if (fs.existsSync(wtPath)) {
    await execGit(['worktree', 'remove', '--force', wtPath], repoRoot, { env });
    try { fs.rmSync(wtPath, { recursive: true, force: true }); } catch {}
  }

  const add = await execGit(['worktree', 'add', '--detach', wtPath, baseCommit], repoRoot, { env, timeoutMs: 60000 });
  if (!add.ok) {
    throw Object.assign(new Error(`Could not create isolated git worktree: ${(add.stderr || add.stdout).trim()}`), { status: 500 });
  }

  return {
    worktreePath: wtPath,
    baseCommit,
    refName: `refs/chattering-goals/${safeG}/${safeA}`,
  };
}

async function goalWorktreeSnapshot({ repoRoot, worktreePath, baseCommit, goalId, attemptId, label = '' }, env = process.env) {
  if (!worktreePath || !fs.existsSync(worktreePath)) {
    return { headCommit: baseCommit || null, hasChanges: false, diffStat: '', diffPreview: '', refName: null };
  }
  const st = await execGit(['status', '--porcelain'], worktreePath, { env });
  if (st.ok && st.stdout.trim()) {
    await execGit(['add', '-A'], worktreePath, { env });
    const msg = `chattering-goal: ${String(label || attemptId || 'candidate').replace(/[\r\n]+/g, ' ').slice(0, 120)}`;
    await execGit([
      '-c', 'user.name=Chattering Goal',
      '-c', 'user.email=goal@chattering.local',
      'commit', '--no-verify', '-m', msg,
    ], worktreePath, { env, timeoutMs: 30000 });
  }
  const head = await execGit(['rev-parse', 'HEAD'], worktreePath, { env });
  const headCommit = head.ok ? head.stdout.trim() : (baseCommit || null);

  let refName = null;
  if (repoRoot && headCommit && goalId && attemptId) {
    refName = `refs/chattering-goals/${safeStem(goalId, 'goal')}/${safeStem(attemptId, 'att')}`;
    await execGit(['update-ref', refName, headCommit], repoRoot, { env });
  }

  const hasChanges = Boolean(baseCommit && headCommit && headCommit !== baseCommit);
  let diffStat = '';
  let diffPreview = '';
  if (hasChanges) {
    const ds = await execGit(['diff', '--stat', `${baseCommit}..${headCommit}`], worktreePath, { env });
    if (ds.ok) diffStat = ds.stdout.trim().slice(0, 4000);
    const dp = await execGit(['diff', '--no-color', `${baseCommit}..${headCommit}`], worktreePath, { env });
    if (dp.ok) {
      diffPreview = dp.stdout.length > MAX_DIFF_BYTES
        ? dp.stdout.slice(0, MAX_DIFF_BYTES) + '\n…[diff truncated]'
        : dp.stdout;
    }
  }

  return {
    headCommit,
    refName,
    hasChanges,
    diffStat,
    diffPreview,
  };
}

function extractMetricFromOutput(text, metricRegex = '') {
  const s = String(text || '');
  if (!s) return null;
  if (metricRegex && String(metricRegex).trim()) {
    try {
      const re = new RegExp(String(metricRegex).trim(), 'gm');
      let last = null;
      let m;
      while ((m = re.exec(s)) !== null) {
        const raw = m[1] !== undefined ? m[1] : m[0];
        const num = Number(String(raw).replace(/,/g, '').trim());
        if (Number.isFinite(num)) last = num;
        if (m.index === re.lastIndex) re.lastIndex++;
      }
      if (last != null) return last;
    } catch {}
  }
  // Structured fallback patterns: `METRIC=12.34`, `SCORE: 98.5`, `"metric": 12.34`, `"score": 0.91`
  const patterns = [
    /"(?:metric|score|value)"\s*:\s*([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)/gi,
    /\b(?:metric|score)\s*[:=]\s*([-+]?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?)/gi,
  ];
  for (const re of patterns) {
    let last = null;
    let m;
    while ((m = re.exec(s)) !== null) {
      const num = Number(m[1]);
      if (Number.isFinite(num)) last = num;
    }
    if (last != null) return last;
  }
  return null;
}

async function goalVerifyCommand({ cwd, command, timeoutSec = 120, metricRegex = '' }, env = process.env) {
  const cmd = String(command || '').trim();
  if (!cmd) {
    return { exitCode: 0, passed: true, timedOut: false, metricValue: null, output: '', durationSec: 0 };
  }
  if (!cwd || !fs.existsSync(cwd)) {
    throw Object.assign(new Error('Verifier working directory does not exist.'), { status: 400 });
  }
  const timeoutMs = Math.max(2000, Math.min(3600000, (Number(timeoutSec) || 120) * 1000));
  const startedAt = Date.now();

  return new Promise(resolve => {
    let out = '';
    let timedOut = false;
    let settled = false;
    const child = spawn('/bin/sh', ['-c', cmd], {
      cwd,
      env: cleanChildEnv(env),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: USE_PROCESS_GROUP,
    });

    const append = chunk => {
      out += chunk.toString('utf8');
      if (out.length > MAX_OUTPUT_BYTES * 2) {
        out = out.slice(-MAX_OUTPUT_BYTES * 2);
      }
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);

    const timer = setTimeout(() => {
      timedOut = true;
      signalProcessTree(child, 'SIGTERM');
      setTimeout(() => signalProcessTree(child, 'SIGKILL'), 1500).unref?.();
    }, timeoutMs);
    if (timer.unref) timer.unref();

    const done = exitCode => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const durationSec = Math.max(0, Math.round((Date.now() - startedAt) / 1000));
      const trimmedOut = out.length > MAX_OUTPUT_BYTES ? '…' + out.slice(-MAX_OUTPUT_BYTES) : out;
      const metricValue = extractMetricFromOutput(out, metricRegex);
      resolve({
        exitCode: timedOut ? 124 : (exitCode == null ? 1 : exitCode),
        passed: !timedOut && exitCode === 0,
        timedOut,
        metricValue,
        output: trimmedOut,
        durationSec,
      });
    };

    child.on('error', err => {
      append(`\n[verifier spawn error] ${err && err.message ? err.message : err}`);
      done(1);
    });
    child.on('close', code => done(code));
  });
}

async function goalWorktreeApply({ repoRoot, baseCommit, championCommit }, env = process.env) {
  if (!repoRoot || !baseCommit || !championCommit) {
    throw Object.assign(new Error('repoRoot, baseCommit, and championCommit are required to apply a champion.'), { status: 400 });
  }
  const st = await execGit(['status', '--porcelain'], repoRoot, { env });
  if (!st.ok) {
    throw Object.assign(new Error('Could not inspect target git repository status.'), { status: 500 });
  }
  if (st.stdout.trim()) {
    throw Object.assign(
      new Error(`Target repository has uncommitted changes. Commit or stash them first (Champion commit is preserved at ${championCommit.slice(0, 10)}).`),
      { status: 409, code: 'DIRTY_WORKTREE' }
    );
  }
  const diffRes = await execGit(['diff', '--binary', `${baseCommit}..${championCommit}`], repoRoot, { env, maxBuffer: 25 * 1024 * 1024 });
  if (!diffRes.ok) {
    throw Object.assign(new Error(`Could not compute champion patch: ${(diffRes.stderr || '').trim()}`), { status: 500 });
  }
  if (!diffRes.stdout) {
    return { applied: true, empty: true, stat: '' };
  }

  // Apply via stdin to `git apply --3way` so the user gets clean, reviewable working-tree edits.
  const applied = await new Promise(resolve => {
    const p = spawn('git', ['apply', '--3way', '-'], { cwd: repoRoot, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let errOut = '';
    p.stderr.on('data', d => { errOut += d.toString('utf8'); });
    p.on('close', code => resolve({ ok: code === 0, stderr: errOut.trim() }));
    p.on('error', e => resolve({ ok: false, stderr: e.message }));
    p.stdin.end(diffRes.stdout);
  });
  if (!applied.ok) {
    throw Object.assign(
      new Error(`Could not apply champion patch cleanly: ${applied.stderr || 'merge conflict'} (commit preserved at ${championCommit.slice(0, 10)}).`),
      { status: 409, code: 'APPLY_CONFLICT' }
    );
  }
  const statRes = await execGit(['diff', '--stat'], repoRoot, { env });
  return { applied: true, empty: false, stat: statRes.ok ? statRes.stdout.trim() : '' };
}

async function goalWorktreeCleanup({ repoRoot, goalId, worktreePaths = [] }, env = process.env) {
  const safeG = safeStem(goalId, 'goal');
  if (repoRoot && fs.existsSync(repoRoot)) {
    for (const wt of worktreePaths || []) {
      if (wt) await execGit(['worktree', 'remove', '--force', wt], repoRoot, { env }).catch(() => {});
    }
    await execGit(['worktree', 'prune'], repoRoot, { env }).catch(() => {});
    const refs = await execGit(['for-each-ref', '--format=%(refname)', `refs/chattering-goals/${safeG}`], repoRoot, { env });
    if (refs.ok && refs.stdout.trim()) {
      for (const r of refs.stdout.trim().split('\n').filter(Boolean)) {
        await execGit(['update-ref', '-d', r], repoRoot, { env }).catch(() => {});
      }
    }
  }
  try {
    fs.rmSync(path.join(worktreesBaseDir(env), safeG), { recursive: true, force: true });
  } catch {}
  return { cleaned: true };
}

module.exports = {
  goalGitProbe,
  goalWorktreeCreate,
  goalWorktreeSnapshot,
  goalVerifyCommand,
  goalWorktreeApply,
  goalWorktreeCleanup,
  extractMetricFromOutput,
};
