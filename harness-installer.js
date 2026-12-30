'use strict';
// harness-installer.js — Safe One-Click Harness Installer (design/131).
//
// Manages Chattering's allowlisted coding agent harnesses alongside bundled Pi:
//   - pi     (bundled — always ready)
//   - claude (@anthropic-ai/claude-code — installed into DATA_DIR/harnesses via npm, zero sudo)
//   - codex  (@openai/codex — installed into DATA_DIR/harnesses via npm, zero sudo)
//   - agy    (Antigravity — detected on PATH, manual official install guidance)
//   - muse   (Muse Code — detected on PATH, manual official install guidance)
//
// Security invariants:
//   1. Strict static allowlist only — no arbitrary package names or flags.
//   2. Strictly `execFile(..., { shell: false })` — never `shell: true`.
//   3. Installs only into hub-managed `DATA_DIR/harnesses` — zero `sudo`,
//      zero system-wide mutations, non-destructive for existing installs.
//   4. Owner-only HTTP API enforced in `policy.js` and `server.js`.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const platform = require('./platform.js');
const runtime = require('./runtime.js');

const HARNESS_ORDER = Object.freeze(['pi', 'claude', 'codex', 'agy', 'muse']);

const HARNESS_CATALOG = Object.freeze({
  pi: Object.freeze({
    id: 'pi',
    name: 'Pi',
    maker: 'Multi-provider',
    description: 'Bundled with Chattering — works with Claude, ChatGPT, Gemini, OpenRouter, Ollama, and local models.',
    installability: 'bundled',
    packageName: '@earendil-works/pi-coding-agent',
    binName: 'pi',
    docsUrl: 'https://chattering.rockfrog.ai',
    installGuide: null,
  }),
  claude: Object.freeze({
    id: 'claude',
    name: 'Claude Code',
    maker: 'Anthropic',
    description: 'Anthropic’s native coding agent with Claude Pro/Max subscription or API key.',
    installability: 'npm-managed',
    packageName: '@anthropic-ai/claude-code',
    binName: 'claude',
    docsUrl: 'https://docs.anthropic.com/en/docs/claude-code',
    installGuide: null,
  }),
  codex: Object.freeze({
    id: 'codex',
    name: 'Codex',
    maker: 'OpenAI',
    description: 'OpenAI’s native coding agent with ChatGPT Plus/Pro subscription or API key.',
    installability: 'npm-managed',
    packageName: '@openai/codex',
    binName: 'codex',
    docsUrl: 'https://github.com/openai/codex',
    installGuide: null,
  }),
  agy: Object.freeze({
    id: 'agy',
    name: 'Antigravity',
    maker: 'Google',
    description: 'Google’s Antigravity CLI for Gemini models.',
    installability: 'manual',
    packageName: null,
    binName: 'agy',
    docsUrl: 'https://antigravity.google',
    installGuide: 'Install Antigravity CLI (`agy`) from Google’s official distribution so `agy` is on your PATH, then sign in from Settings → AI accounts.',
  }),
  muse: Object.freeze({
    id: 'muse',
    name: 'Muse Code',
    maker: 'Muse',
    description: 'Muse Code interactive coding agent CLI.',
    installability: 'manual',
    packageName: null,
    binName: 'muse',
    docsUrl: 'https://muse.dev',
    installGuide: 'Install Muse Code (`muse`) from its official release so `muse` is on your PATH, then sign in from Settings → AI accounts.',
  }),
});

const HARNESS_ID_RE = /^[a-z]{2,16}$/;
const MAX_LOG_LINES = 40;
const MAX_LINE_LEN = 240;
const INSTALL_TIMEOUT_MS = 5 * 60 * 1000;
const VERSION_PROBE_TIMEOUT_MS = 4000;
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)/g;

function managedPrefixDir(dataDir) {
  return path.join(path.resolve(String(dataDir)), 'harnesses');
}

function managedBinDir(dataDir) {
  return path.join(managedPrefixDir(dataDir), 'node_modules', '.bin');
}

function validateHarnessId(raw) {
  if (typeof raw !== 'string') return { ok: false, error: 'Harness name must be a string.' };
  const trimmed = raw.trim();
  if (!trimmed || !HARNESS_ID_RE.test(trimmed)) {
    return { ok: false, error: 'Invalid harness identifier. Allowed values: pi, claude, codex, agy, muse.' };
  }
  if (!Object.prototype.hasOwnProperty.call(HARNESS_CATALOG, trimmed)) {
    return { ok: false, error: `Unknown harness "${trimmed}". Allowed values: ${HARNESS_ORDER.join(', ')}.` };
  }
  return { ok: true, id: trimmed, entry: HARNESS_CATALOG[trimmed] };
}

function cleanLogLine(raw) {
  return String(raw || '').replace(ANSI_RE, '').replace(/\r/g, '').trim().slice(0, MAX_LINE_LEN);
}

// hub-own: checks whether Chattering's hub-managed harness prefix bin directory exists
function safeIsExecutable(filePath) {
  if (!filePath) return false;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    if (platform.IS_WIN) return true;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// hub-own: reads mtime of a detected harness binary for version cache keying
function safeMtimeMs(filePath) {
  if (!filePath) return 0;
  try { return Math.round(fs.statSync(filePath).mtimeMs || 0); } catch { return 0; }
}

// hub-own: checks whether a directory exists inside Chattering's hub DATA_DIR/harnesses
function safeDirExists(dirPath) {
  if (!dirPath) return false;
  try { return fs.statSync(dirPath).isDirectory(); } catch { return false; }
}

function resolveManagedBin(dataDir, binName) {
  const dirs = [managedBinDir(dataDir), path.join(managedPrefixDir(dataDir), 'bin')];
  const exts = platform.IS_WIN ? ['.cmd', '.exe', '.bat', ''] : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, binName + ext);
      if (safeIsExecutable(candidate)) return candidate;
    }
  }
  return null;
}

// hub-own: reads package.json version from Chattering's managed DATA_DIR/harnesses/node_modules
function readManagedPackageVersion(dataDir, packageName) {
  if (!packageName) return null;
  try {
    const pkgPath = path.join(managedPrefixDir(dataDir), 'node_modules', ...packageName.split('/'), 'package.json');
    const raw = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return typeof raw.version === 'string' && raw.version.trim() ? raw.version.trim().slice(0, 64) : null;
  } catch {
    return null;
  }
}

function extraSystemCandidates(id, env) {
  const home = (env && env.HOME) || os.homedir();
  if (id === 'claude') {
    return [
      path.join(home, '.local', 'bin', 'claude'),
      '/run/current-system/sw/bin/claude',
      '/usr/local/bin/claude',
    ];
  }
  if (id === 'codex') {
    return [
      path.join(home, '.nix-profile', 'bin', 'codex'),
      '/run/current-system/sw/bin/codex',
      '/usr/local/bin/codex',
    ];
  }
  if (id === 'agy') {
    return [
      '/run/current-system/sw/bin/agy',
      path.join(home, '.local', 'bin', 'agy'),
      '/usr/local/bin/agy',
    ];
  }
  if (id === 'muse') {
    return [
      '/run/current-system/sw/bin/muse',
      path.join(home, '.local', 'bin', 'muse'),
      '/usr/local/bin/muse',
    ];
  }
  return [];
}

function resolveHarnessBinary(id, dataDir, env = process.env, { fresh = false } = {}) {
  const e = env || process.env;
  if (id === 'pi') {
    const home = e.HOME || os.homedir();
    const located = runtime.locatePi({ env: e, home, fresh });
    if (located) {
      let version = null;
      try { version = runtime.piVersion({ env: e, home, fresh }); } catch {}
      return {
        installed: true,
        source: located.source || 'bundled',
        managed: located.source === 'bundled',
        binPath: located.dir,
        version,
      };
    }
    const onPath = platform.findOnPath('pi', e);
    if (onPath) return { installed: true, source: 'system', managed: false, binPath: onPath, version: null };
    return { installed: false, source: null, managed: false, binPath: null, version: null };
  }

  const envKey = id === 'claude' ? 'CHATTERING_CLAUDE'
    : id === 'codex' ? 'CHATTERING_CODEX'
    : id === 'agy' ? 'CHATTERING_AGY'
    : id === 'muse' ? 'CHATTERING_MUSE'
    : null;
  if (envKey && e[envKey] && safeIsExecutable(e[envKey])) {
    return { installed: true, source: 'env', managed: false, binPath: path.resolve(e[envKey]), version: null };
  }

  const entry = HARNESS_CATALOG[id];
  const managed = resolveManagedBin(dataDir, entry.binName);
  if (managed) {
    return { installed: true, source: 'managed', managed: true, binPath: managed, version: null };
  }

  const onPath = platform.findOnPath(entry.binName, e);
  if (onPath) {
    return { installed: true, source: 'system', managed: false, binPath: onPath, version: null };
  }

  for (const cand of extraSystemCandidates(id, e)) {
    if (safeIsExecutable(cand)) {
      return { installed: true, source: 'system', managed: false, binPath: cand, version: null };
    }
  }

  return { installed: false, source: null, managed: false, binPath: null, version: null };
}

// hub-own: resolves npm CLI executable for hub-managed DATA_DIR/harnesses installation
function resolveNpmCommand(env = process.env, nodeExec = process.execPath) {
  const e = env || process.env;
  const onPath = platform.findOnPath('npm', e);
  const nodeDir = path.dirname(nodeExec);

  if (platform.IS_WIN) {
    // Avoid .cmd shims on Windows so execFile always runs with shell: false.
    const cliCandidates = [
      onPath ? path.join(path.dirname(onPath), 'node_modules', 'npm', 'bin', 'npm-cli.js') : null,
      path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    ].filter(Boolean);
    for (const cli of cliCandidates) {
      try {
        if (fs.statSync(cli).isFile()) return { file: nodeExec, prefixArgs: [cli] };
      } catch {}
    }
    return null;
  }

  if (onPath) return { file: onPath, prefixArgs: [] };
  const sibling = path.join(nodeDir, 'npm');
  if (safeIsExecutable(sibling)) return { file: sibling, prefixArgs: [] };
  const cli = path.join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  try {
    if (fs.statSync(cli).isFile()) return { file: nodeExec, prefixArgs: [cli] };
  } catch {}
  return null;
}

// hub-own: probes --version of an installed harness CLI with shell: false
function probeBinaryVersion(binPath, env = process.env) {
  return new Promise(resolve => {
    if (!binPath) return resolve(null);
    // On Windows, .cmd/.bat shims cannot be execFile'd without a shell; skip direct probe and fall back to package.json.
    if (platform.IS_WIN && /\.(cmd|bat)$/i.test(binPath)) return resolve(null);
    execFile(binPath, ['--version'], {
      env: { ...(env || process.env), NO_COLOR: '1', TERM: 'dumb' },
      shell: false,
      timeout: VERSION_PROBE_TIMEOUT_MS,
      maxBuffer: 256 * 1024,
      windowsHide: true,
    }, (err, stdout) => {
      if (err) return resolve(null);
      const line = String(stdout || '').split(/\r?\n/).map(cleanLogLine).find(Boolean) || null;
      resolve(line ? line.slice(0, 80) : null);
    });
  });
}

// hub-own: ensures hub-managed DATA_DIR/harnesses prefix directory and package.json exist
function ensureManagedPrefix(dataDir) {
  const prefixDir = managedPrefixDir(dataDir);
  fs.mkdirSync(prefixDir, { recursive: true, mode: 0o755 });
  const pkgPath = path.join(prefixDir, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    const manifest = {
      name: 'chattering-managed-harnesses',
      private: true,
      description: 'Allowlisted coding agent CLIs managed locally by Chattering (zero sudo).',
    };
    const tmp = pkgPath + '.' + crypto.randomUUID() + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2) + '\n', { mode: 0o644 });
    platform.renameSyncRetry(tmp, pkgPath);
  }
  return prefixDir;
}

function publicJob(job) {
  if (!job) return null;
  return {
    id: job.id,
    harness: job.harness,
    packageName: job.packageName,
    status: job.status,
    phase: job.phase,
    percent: job.percent,
    startedAt: job.startedAt,
    finishedAt: job.finishedAt,
    lines: job.lines.slice(-MAX_LOG_LINES),
    error: job.error,
    version: job.version,
  };
}

function createHarnessInstaller({
  dataDir,
  getEnv = () => process.env,
  nodePath = process.execPath,
  onProgress = () => {},
  onInstalled = () => {},
  log = () => {},
} = {}) {
  if (!dataDir) throw new Error('harness-installer requires dataDir');
  const jobs = new Map();         // harnessId -> latest job object
  const versionCache = new Map(); // harnessId -> { binPath, mtimeMs, version }
  const CATALOG_FRESH_MS = 60 * 1000;
  const CATALOG_SWR_MS = 10 * 60 * 1000;
  let catalogCache = null;        // { at, data }
  let catalogInflight = null;
  let installChain = Promise.resolve();

  function invalidateCatalog() {
    catalogCache = null;
  }

  function withLiveJobs(data) {
    return {
      ...data,
      harnesses: (data.harnesses || []).map(h => ({
        ...h,
        job: publicJob(jobs.get(h.id) || null),
      })),
    };
  }

  function emitProgress(job, force = false) {
    const now = Date.now();
    if (!force && job._lastEmitAt && now - job._lastEmitAt < 200) return;
    job._lastEmitAt = now;
    try {
      onProgress({
        harness: job.harness,
        jobId: job.id,
        status: job.status,
        phase: job.phase,
        percent: job.percent,
        error: job.error,
        version: job.version,
      });
    } catch {}
  }

  function appendOutput(job, chunk) {
    const text = String(chunk || '');
    for (const raw of text.split(/\r?\n/)) {
      const line = cleanLogLine(raw);
      if (!line) continue;
      job.lines.push(line);
      if (job.lines.length > MAX_LOG_LINES) job.lines.splice(0, job.lines.length - MAX_LOG_LINES);
      if (/added \d+ package|up to date|changed \d+ package/i.test(line)) {
        job.percent = Math.max(job.percent, 85);
      } else if (/reify|idealTree|http fetch|extract/i.test(line)) {
        job.percent = Math.min(80, Math.max(job.percent + 4, 25));
      } else if (job.percent < 75) {
        job.percent = Math.min(75, job.percent + 3);
      }
    }
    emitProgress(job, false);
  }

  async function detectOne(id, { refresh = false } = {}) {
    const entry = HARNESS_CATALOG[id];
    const env = getEnv();
    const detected = resolveHarnessBinary(id, dataDir, env, { fresh: refresh });
    let version = detected.version || null;

    if (detected.installed && !version && id !== 'pi') {
      const mtimeMs = safeMtimeMs(detected.binPath);
      const cached = versionCache.get(id);
      if (!refresh && cached && cached.binPath === detected.binPath && cached.mtimeMs === mtimeMs) {
        version = cached.version;
      } else {
        version = await probeBinaryVersion(detected.binPath, env);
        if (!version && detected.managed && entry.packageName) {
          version = readManagedPackageVersion(dataDir, entry.packageName);
        }
        versionCache.set(id, { binPath: detected.binPath, mtimeMs, version });
      }
    }

    const job = jobs.get(id) || null;
    return {
      id: entry.id,
      name: entry.name,
      maker: entry.maker,
      description: entry.description,
      installability: entry.installability,
      packageName: entry.packageName,
      docsUrl: entry.docsUrl,
      installGuide: entry.installGuide,
      installed: detected.installed,
      managed: detected.managed,
      source: detected.source,
      version,
      job: publicJob(job),
    };
  }

  function computeCatalog({ refresh = false } = {}) {
    if (!refresh && catalogInflight) return catalogInflight;
    const p = (async () => {
      const env = getEnv();
      const npmCmd = resolveNpmCommand(env, nodePath);
      const harnesses = await Promise.all(HARNESS_ORDER.map(id => detectOne(id, { refresh })));
      const data = {
        managedPrefix: managedPrefixDir(dataDir),
        managedBinDir: managedBinDir(dataDir),
        npmAvailable: Boolean(npmCmd),
        harnesses,
      };
      catalogCache = { at: Date.now(), data };
      return withLiveJobs(data);
    })().finally(() => {
      if (catalogInflight === p) catalogInflight = null;
    });
    catalogInflight = p;
    return p;
  }

  async function catalog({ refresh = false } = {}) {
    const now = Date.now();
    if (!refresh && catalogCache) {
      const age = now - catalogCache.at;
      if (age < CATALOG_FRESH_MS) return withLiveJobs(catalogCache.data);
      if (age < CATALOG_SWR_MS) {
        computeCatalog({ refresh: false }).catch(() => {});
        return withLiveJobs(catalogCache.data);
      }
    }
    return computeCatalog({ refresh });
  }

  // hub-own: executes npm install strictly for an allowlisted harness inside hub DATA_DIR/harnesses
  function runNpmInstall(job, entry) {
    return new Promise((resolve, reject) => {
      const env = getEnv();
      const npmCmd = resolveNpmCommand(env, nodePath);
      if (!npmCmd) {
        return reject(new Error('npm was not found on this machine. Install Node.js (with npm) and try again.'));
      }
      job.phase = 'preparing';
      job.percent = 12;
      emitProgress(job, true);

      let prefixDir;
      try {
        prefixDir = ensureManagedPrefix(dataDir);
      } catch (e) {
        return reject(new Error('Could not prepare Chattering harness directory: ' + e.message));
      }

      const args = [
        ...npmCmd.prefixArgs,
        'install',
        '--prefix',
        prefixDir,
        '--no-audit',
        '--no-fund',
        '--no-save',
        '--loglevel=info',
        entry.packageName,
      ];
      job.phase = 'installing';
      job.percent = 20;
      job.lines.push(`Installing ${entry.packageName} into ${prefixDir}…`);
      emitProgress(job, true);

      const childEnv = {
        ...env,
        NO_COLOR: '1',
        FORCE_COLOR: '0',
        NPM_CONFIG_UPDATE_NOTIFIER: 'false',
        NPM_CONFIG_FUND: 'false',
        NPM_CONFIG_AUDIT: 'false',
      };

      const child = execFile(npmCmd.file, args, {
        cwd: prefixDir,
        env: childEnv,
        shell: false,
        timeout: INSTALL_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      }, (err) => {
        if (err) {
          const tail = job.lines.slice(-3).join(' · ');
          const msg = err.killed
            ? `Installation of ${entry.name} timed out after ${Math.round(INSTALL_TIMEOUT_MS / 60000)} minutes.`
            : (tail || err.message || `npm exited with code ${err.code}`);
          return reject(new Error(msg));
        }
        resolve();
      });

      if (child.stdout) child.stdout.on('data', d => appendOutput(job, d));
      if (child.stderr) child.stderr.on('data', d => appendOutput(job, d));
    });
  }

  async function install(rawHarness, { force = false } = {}) {
    const check = validateHarnessId(rawHarness);
    if (!check.ok) {
      throw Object.assign(new Error(check.error), { status: 400 });
    }
    const { id, entry } = check;
    if (entry.installability !== 'npm-managed') {
      const why = entry.installability === 'bundled'
        ? `${entry.name} is already bundled with Chattering and ready to use.`
        : `${entry.name} cannot be installed via npm. ${entry.installGuide || 'Follow its official installation instructions.'}`;
      throw Object.assign(new Error(why), { status: 400 });
    }

    const existingJob = jobs.get(id);
    if (existingJob && existingJob.status === 'running') {
      return {
        ok: true,
        status: 'running',
        alreadyRunning: true,
        alreadyInstalled: false,
        harness: id,
        job: publicJob(existingJob),
      };
    }

    const env = getEnv();
    const detected = resolveHarnessBinary(id, dataDir, env);
    if (detected.installed && !force) {
      const item = await detectOne(id, { refresh: true });
      return {
        ok: true,
        status: 'installed',
        alreadyRunning: false,
        alreadyInstalled: true,
        harness: id,
        source: item.source,
        managed: item.managed,
        version: item.version,
        job: null,
      };
    }

    const job = {
      id: 'hinst_' + crypto.randomBytes(6).toString('hex'),
      harness: id,
      packageName: entry.packageName,
      status: 'running',
      phase: 'queued',
      percent: 5,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      lines: [],
      error: null,
      version: null,
      _lastEmitAt: 0,
    };
    jobs.set(id, job);
    emitProgress(job, true);

    const run = async () => {
      try {
        await runNpmInstall(job, entry);
        job.phase = 'verifying';
        job.percent = 92;
        emitProgress(job, true);

        const bin = resolveManagedBin(dataDir, entry.binName);
        if (!bin) {
          throw new Error(`${entry.packageName} finished installing, but "${entry.binName}" was not found in ${managedBinDir(dataDir)}.`);
        }
        versionCache.delete(id);
        let version = await probeBinaryVersion(bin, getEnv());
        if (!version) version = readManagedPackageVersion(dataDir, entry.packageName);
        versionCache.set(id, { binPath: bin, mtimeMs: safeMtimeMs(bin), version });

        // Invalidate catalog BEFORE marking job done so the next poll immediately
        // discovers the newly installed binary with zero stale-cache race.
        invalidateCatalog();
        job.status = 'done';
        job.phase = 'done';
        job.percent = 100;
        job.version = version;
        job.finishedAt = new Date().toISOString();
        job.lines.push(`${entry.name}${version ? ' (' + version + ')' : ''} is ready.`);
        emitProgress(job, true);
        log(`[harness-installer] installed ${id} (${entry.packageName}${version ? ', ' + version : ''}) at ${bin}`);
        try { await Promise.resolve(onInstalled({ harness: id, binPath: bin, version, packageName: entry.packageName })); } catch {}
      } catch (err) {
        invalidateCatalog();
        job.status = 'error';
        job.phase = 'error';
        job.error = String((err && err.message) || err || 'Installation failed.');
        job.finishedAt = new Date().toISOString();
        emitProgress(job, true);
        log(`[harness-installer] failed ${id}: ${job.error}`);
      }
    };

    installChain = installChain.then(run, run);

    return {
      ok: true,
      status: 'running',
      alreadyRunning: false,
      alreadyInstalled: false,
      harness: id,
      job: publicJob(job),
    };
  }

  function managedBinDirIfExists() {
    const dir = managedBinDir(dataDir);
    return safeDirExists(dir) ? dir : null;
  }

  return {
    catalog,
    install,
    invalidateCatalog,
    managedPrefixDir: () => managedPrefixDir(dataDir),
    managedBinDir: () => managedBinDir(dataDir),
    managedBinDirIfExists,
    getJob: id => publicJob(jobs.get(id) || null),
  };
}

module.exports = {
  HARNESS_ORDER,
  HARNESS_CATALOG,
  validateHarnessId,
  managedPrefixDir,
  managedBinDir,
  createHarnessInstaller,
};
