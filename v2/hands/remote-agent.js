'use strict';
// Standalone Outbound Remote Hands Agent / Daemon (design/122).
//
// Runs on EITHER:
//   - Headless GPU / Build Server (`--mode server`)
//   - Employee Laptop Companion (`--mode laptop`)
//
// Connects OUTBOUND over WebSocket (`ws://` / `wss://` on `/api/v2/remote-hands/ws`)
// using a revocable per-node bearer token (`chn_...`) — zero SSH, zero open inbound
// ports, works behind corporate NAT/firewalls, reconnects with jittered exponential
// backoff, and supervises the real local `v2/hands/worker.js` over Node IPC.
//
// Client-side defense-in-depth (independent of the Hub — protects the laptop even
// against a compromised Hub):
//   1. Canonical realpath folder allowlist (`--allow-dir`) with symlink & non-existent
//      child escape prevention (fail-closed in `laptop` mode!).
//   2. Client-side `--max-access <look|ask|full>` clamp on `runStart` AND direct
//      mutating/exec RPCs.
//   3. Instant local Pause switch (Unix socket / named pipe control + Hub sync)
//      that immediately rejects new runs while staying paired.
//
// Standalone daemon — NEVER required by `server.js` (zero Hub disk-ratchet impact).

const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { fork, execFile } = require('node:child_process');
const {
  HANDS_PROTOCOL_VERSION,
  MAX_FRAME_BYTES,
  HEARTBEAT_TIMEOUT_MS,
  WS_CLOSE,
  PERMANENT_CLOSE_CODES,
  MSG_TYPES,
  NODE_MODES,
  normalizeAccessLevel,
  clampAccessMode,
  accessModeExceeds,
  serializeError,
  encodeFrame,
  decodeFrame,
  redactSecrets,
} = require('../protocol/hands-transport.js');
const { capabilityBlocked } = require('../protocol/schema.js');

const DEFAULT_WORKER_PATH = path.join(__dirname, 'worker.js');

const MUTATING_RPC_OPS = new Set([
  'filesWrite',
  'rawTerminalCommand',
  'goalWorktreeCreate',
  'goalWorktreeSnapshot',
  'goalWorktreeApply',
  'goalWorktreeCleanup',
  'goalVerifyCommand',
  'cgWorktreeCreate',
  'cgWorktreeSnapshot',
  'cgWorktreeMerge',
  'cgWorktreeApply',
  'cgWorktreePrune',
  'cgRunVerifier',
  'cgSpillContextFile',
]);

const ALLOWED_RPC_OPS = new Set([
  'whoami',
  'discover',
  'projectsList',
  'foldersBrowse',
  'ensureLooseDir',
  'projectMemory',
  'filesList',
  'filesSearch',
  'filesRead',
  'filesReadBatch',
  'filesWrite',
  'gitDiff',
  'goalGitProbe',
  'goalWorktreeCreate',
  'goalWorktreeSnapshot',
  'goalVerifyCommand',
  'goalWorktreeApply',
  'goalWorktreeCleanup',
  'cgHarvestGroundTruth',
  'cgReadFileSlice',
  'cgWorktreeCreate',
  'cgWorktreeSnapshot',
  'cgWorktreeMerge',
  'cgWorktreePrune',
  'cgWorktreeApply',
  'cgRunVerifier',
  'cgSpillContextFile',
  'scanExternalSessions',
  'statExternalSession',
  'parseExternalSession',
  'resolveSubagentSession',
  'inspectConversationContext',
  'inspectConversationTrace',
  'inspectConversationTraceWire',
  'runStart',
  'runAbort',
  'runRespondApproval',
  'runSteer',
  'rawTerminalCommand',
]);

function expandHome(p, env = process.env) {
  const s = String(p || '').trim();
  if (!s) return '';
  const home = (env && env.HOME) || os.homedir();
  if (s === '~') return home;
  if (s.startsWith('~/') || s.startsWith('~\\')) return path.join(home, s.slice(2));
  return s;
}

// Resolve a path canonically even when the target file/subdirectory does not
// exist yet or passes through a dangling/broken symlink. Walks up with `lstatSync`,
// follows symlinks recursively (bounded at 40 hops, fail-closed on loops), applies
// `realpathSync` to the deepest existing non-symlink ancestor, and rejoins trailing
// segments. Closes both symlink-parent and broken-symlink write escapes!
function resolveCanonicalPath(rawPath, env = process.env, depth = 0) {
  if (depth > 40) return null;
  const expanded = expandHome(rawPath, env);
  if (!expanded || expanded.includes('\0')) return null;
  if (!path.isAbsolute(expanded)) return null;
  const resolved = path.resolve(expanded);
  try {
    return fs.realpathSync(resolved);
  } catch {
    const tail = [];
    let cur = resolved;
    for (let i = 0; i < 64; i++) {
      try {
        const lst = fs.lstatSync(cur);
        if (lst.isSymbolicLink()) {
          const linkTarget = fs.readlinkSync(cur);
          const nextBase = path.isAbsolute(linkTarget)
            ? linkTarget
            : path.resolve(path.dirname(cur), linkTarget);
          const nextFull = tail.length ? path.join(nextBase, ...tail) : nextBase;
          return resolveCanonicalPath(nextFull, env, depth + 1);
        }
        const realCur = fs.realpathSync(cur);
        return tail.length ? path.join(realCur, ...tail) : realCur;
      } catch {
        const parent = path.dirname(cur);
        if (parent === cur) break;
        tail.unshift(path.basename(cur));
        cur = parent;
      }
    }
    return resolved;
  }
}

function isWithinDir(candidateReal, allowedReal) {
  if (!candidateReal || !allowedReal) return false;
  if (candidateReal === allowedReal) return true;
  if (allowedReal === path.sep) return candidateReal.startsWith(path.sep);
  return candidateReal.startsWith(allowedReal + path.sep);
}

function findEnclosingGitRootLocal(dir) {
  if (!dir || !path.isAbsolute(dir)) return null;
  let cur = resolveCanonicalPath(dir);
  for (let i = 0; i < 48 && cur; i++) {
    try {
      const st = fs.statSync(path.join(cur, '.git'));
      if (st.isDirectory() || st.isFile()) return cur;
    } catch {}
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

// ---- Client-side Defense-in-Depth Policy Guard ----

class RemoteNodePolicyGuard {
  constructor({
    mode = 'server',
    allowedDirs = [],
    maxAccess = null,
    paused = false,
    env = process.env,
  } = {}) {
    this.mode = NODE_MODES.includes(mode) ? mode : 'server';
    this.env = env;
    this.maxAccess = normalizeAccessLevel(maxAccess, this.mode === 'laptop' ? 'ask' : 'full');
    this.localPaused = Boolean(paused);
    this.hubPaused = false;
    this.rawAllowedDirs = [];
    this.allowedDirsReal = [];
    this.setAllowedDirs(allowedDirs);
  }

  get enforceAllowDirs() {
    // Laptop mode is ALWAYS fail-closed (even if allowedDirs is empty -> deny all!).
    // Server mode enforces allowDirs whenever at least one --allow-dir is configured.
    return this.mode === 'laptop' || this.allowedDirsReal.length > 0;
  }

  get paused() {
    return Boolean(this.localPaused || this.hubPaused);
  }

  setAllowedDirs(dirs) {
    const list = Array.isArray(dirs) ? dirs : [];
    const raw = [];
    const reals = [];
    for (const d of list) {
      const exp = expandHome(d, this.env);
      if (!exp || !path.isAbsolute(exp)) continue;
      const canon = resolveCanonicalPath(exp, this.env);
      if (canon && !reals.includes(canon)) {
        raw.push(path.resolve(exp));
        reals.push(canon);
      }
    }
    this.rawAllowedDirs = raw;
    this.allowedDirsReal = reals;
  }

  describePolicy() {
    return {
      mode: this.mode,
      paused: this.localPaused,
      hubPaused: this.hubPaused,
      effectivePaused: this.paused,
      maxAccess: this.maxAccess,
      allowedDirs: [...this.allowedDirsReal],
      enforceAllowDirs: this.enforceAllowDirs,
    };
  }

  isPathAllowed(rawPath) {
    if (!this.enforceAllowDirs) return true;
    if (!this.allowedDirsReal.length) return false;
    const real = resolveCanonicalPath(rawPath, this.env);
    if (!real) return false;
    return this.allowedDirsReal.some(root => isWithinDir(real, root));
  }

  assertPathAllowed(rawPath, label = 'Path') {
    if (!this.enforceAllowDirs) return resolveCanonicalPath(rawPath, this.env);
    if (!this.allowedDirsReal.length) {
      throw Object.assign(
        new Error(`${label} refused: laptop mode has no allowed directories configured (--allow-dir).`),
        { status: 403, code: 'DIR_NOT_ALLOWED' }
      );
    }
    if (!rawPath || typeof rawPath !== 'string' || rawPath.includes('\0')) {
      throw Object.assign(new Error(`${label} must be an absolute path inside an allowed directory.`), { status: 403, code: 'DIR_NOT_ALLOWED' });
    }
    const expanded = expandHome(rawPath, this.env);
    if (!path.isAbsolute(expanded)) {
      throw Object.assign(new Error(`${label} must be an absolute path inside an allowed directory.`), { status: 403, code: 'DIR_NOT_ALLOWED' });
    }
    const real = resolveCanonicalPath(expanded, this.env);
    if (!real || !this.allowedDirsReal.some(root => isWithinDir(real, root))) {
      throw Object.assign(
        new Error(`${label} is outside this node's allowed directories.`),
        { status: 403, code: 'DIR_NOT_ALLOWED' }
      );
    }
    return real;
  }

  assertWorkspaceTargetAllowed(cwd, relPath = '', opts = null, { defaultScope = 'cwd' } = {}) {
    if (!this.enforceAllowDirs) return opts;
    const cwdReal = this.assertPathAllowed(cwd, 'Workspace directory');
    let nextOpts = opts && typeof opts === 'object' ? { ...opts } : opts;
    let baseReal = cwdReal;
    const effectiveScope = (opts && typeof opts === 'object' && opts.scope) || defaultScope;
    if (effectiveScope === 'repo') {
      const gitRoot = findEnclosingGitRootLocal(cwdReal);
      if (gitRoot && this.isPathAllowed(gitRoot)) {
        baseReal = gitRoot;
      } else {
        // Never allow `scope: 'repo'` (explicit or default) to escape outside allowed directories!
        nextOpts = { ...(opts && typeof opts === 'object' ? opts : {}), scope: 'cwd' };
      }
    }
    if (opts && typeof opts === 'object' && opts.area !== undefined && opts.area !== null && String(opts.area) !== '') {
      const areaStr = String(opts.area);
      if (areaStr.includes('\0')) {
        throw Object.assign(new Error('Invalid area path.'), { status: 403, code: 'DIR_NOT_ALLOWED' });
      }
      this.assertPathAllowed(path.resolve(baseReal, areaStr), 'Workspace area');
    }
    if (relPath !== undefined && relPath !== null && String(relPath) !== '') {
      const relStr = String(relPath);
      if (relStr.includes('\0')) {
        throw Object.assign(new Error('Invalid path.'), { status: 403, code: 'DIR_NOT_ALLOWED' });
      }
      const joined = path.resolve(baseReal, relStr);
      this.assertPathAllowed(joined, 'File path');
    }
    return nextOpts;
  }

  assertNotPaused(op) {
    if (this.paused && (op === 'runStart' || MUTATING_RPC_OPS.has(op))) {
      throw Object.assign(
        new Error(this.localPaused ? 'Remote node is paused locally.' : 'Remote node is paused.'),
        { status: 409, code: 'NODE_PAUSED' }
      );
    }
  }

  assertAccessAllowsMutation(op) {
    if (!MUTATING_RPC_OPS.has(op)) return;
    if (this.maxAccess === 'look') {
      throw Object.assign(
        new Error(`Operation "${op}" refused: node is capped at read-only (--max-access look).`),
        { status: 403, code: 'ACCESS_CLAMPED_READ_ONLY' }
      );
    }
    if (this.maxAccess === 'ask') {
      throw Object.assign(
        new Error(`Operation "${op}" refused: node requires interactive approval (--max-access ask); direct unapproved mutations are blocked.`),
        { status: 403, code: 'ACCESS_CLAMPED_REQUIRES_APPROVAL' }
      );
    }
  }

  // Enforce policy on EVERY inbound RPC BEFORE it reaches `v2/hands/worker.js`.
  // Returns `{ args, shortCircuit?, postProcess? }`.
  enforceRpc(op, rawArgs = []) {
    if (!ALLOWED_RPC_OPS.has(op)) {
      throw Object.assign(new Error(`Operation "${op}" is not permitted on a Remote Hands node.`), { status: 403, code: 'OP_NOT_ALLOWED' });
    }
    this.assertNotPaused(op);
    this.assertAccessAllowsMutation(op);

    const args = Array.isArray(rawArgs) ? [...rawArgs] : [];

    if (op === 'runStart') {
      const spec = args[0] && typeof args[0] === 'object' ? { ...args[0] } : null;
      if (!spec || !spec.runId || !spec.agentId) {
        throw Object.assign(new Error('Invalid runStart specification.'), { status: 400 });
      }
      // Never accept Hub tokens or localhost ports in remote runs.
      delete spec.chatteringToken;
      delete spec.chatteringPort;
      // Enforce folder allowlist on cwd!
      if (this.enforceAllowDirs) {
        spec.cwd = this.assertPathAllowed(spec.cwd, 'Run working directory');
        if (spec.nativeSessionPath && !this.isPathAllowed(spec.nativeSessionPath)) {
          spec.nativeSessionPath = null;
        }
        if (spec.piSessionDir && !this.isPathAllowed(spec.piSessionDir)) {
          spec.piSessionDir = null;
        }
      }
      // Enforce client-side --max-access clamp (cannot be bypassed by Hub!).
      const requested = spec.accessMode || 'full';
      spec.accessMode = clampAccessMode(requested, this.maxAccess);
      args[0] = spec;
      return { args };
    }

    if (op === 'discover') {
      const opts = args[0] && typeof args[0] === 'object' ? { ...args[0] } : {};
      if (opts.cwd && this.enforceAllowDirs) {
        opts.cwd = this.assertPathAllowed(opts.cwd, 'Discovery working directory');
      }
      args[0] = opts;
      return {
        args,
        postProcess: list => this.clampDiscoveredCapabilities(list),
      };
    }

    if (op === 'filesList' || op === 'filesRead') {
      const [cwd, relPath = '', opts = {}] = args;
      const nextOpts = this.assertWorkspaceTargetAllowed(cwd, relPath, opts);
      args[2] = nextOpts;
      return { args };
    }

    if (op === 'filesWrite') {
      const [cwd, relPath = '', content, opts = {}] = args;
      const nextOpts = this.assertWorkspaceTargetAllowed(cwd, relPath, opts);
      args[3] = nextOpts;
      return { args };
    }

    if (op === 'filesSearch') {
      const [cwd, query, opts = {}] = args;
      const nextOpts = this.assertWorkspaceTargetAllowed(cwd, (opts && opts.dir) || '', opts, { defaultScope: 'repo' });
      args[2] = nextOpts;
      return { args };
    }

    if (op === 'filesReadBatch') {
      const [cwd, spec = {}, opts = {}] = args;
      const nextOpts = this.assertWorkspaceTargetAllowed(cwd, (spec && spec.dir) || '', opts, { defaultScope: 'repo' });
      if (spec && Array.isArray(spec.paths)) {
        for (const p of spec.paths) {
          if (typeof p === 'string' && p.trim()) {
            this.assertWorkspaceTargetAllowed(cwd, p.trim(), nextOpts, { defaultScope: 'repo' });
          }
        }
      }
      args[2] = nextOpts;
      return { args };
    }

    if (op === 'gitDiff') {
      const [cwd, opts = {}] = args;
      if (this.enforceAllowDirs) {
        const cwdReal = this.assertPathAllowed(cwd, 'Workspace directory');
        const gitRoot = findEnclosingGitRootLocal(cwdReal);
        if (gitRoot && !this.isPathAllowed(gitRoot)) {
          throw Object.assign(
            new Error('Git repository root is outside this node\'s allowed directories.'),
            { status: 403, code: 'DIR_NOT_ALLOWED' }
          );
        }
        const base = gitRoot || cwdReal;
        if (opts && opts.file) this.assertPathAllowed(path.resolve(base, String(opts.file)), 'Diff file path');
        if (opts && opts.area) this.assertPathAllowed(path.resolve(base, String(opts.area)), 'Diff area path');
      }
      return { args };
    }

    if (op === 'projectMemory') {
      const [cwd] = args;
      if (this.enforceAllowDirs) {
        args[0] = this.assertPathAllowed(cwd, 'Project memory directory');
      }
      return { args };
    }

    if (op === 'foldersBrowse') {
      const dirPath = args[0] ? String(args[0]).trim() : '';
      if (this.enforceAllowDirs) {
        if (!dirPath) {
          // Return only the explicitly allowed roots — never leak $HOME or /!
          const dirs = this.allowedDirsReal.map(abs => ({
            name: path.basename(abs) || abs,
            path: abs,
            isGit: (() => { try { return fs.existsSync(path.join(abs, '.git')); } catch { return false; } })(),
          }));
          return {
            args,
            shortCircuit: {
              current: dirs[0] ? dirs[0].path : '',
              parent: null,
              home: dirs[0] ? dirs[0].path : '',
              projectsRoot: dirs[0] ? dirs[0].path : '',
              dirs,
              restrictedToAllowedDirs: true,
            },
          };
        }
        const safeDir = this.assertPathAllowed(dirPath, 'Folder');
        args[0] = safeDir;
        return {
          args,
          postProcess: res => {
            if (!res || typeof res !== 'object') return res;
            return {
              ...res,
              parent: res.parent && this.isPathAllowed(res.parent) ? res.parent : null,
              dirs: Array.isArray(res.dirs) ? res.dirs.filter(d => d && this.isPathAllowed(d.path)) : [],
              restrictedToAllowedDirs: true,
            };
          },
        };
      }
      return { args };
    }

    if (op === 'projectsList') {
      if (this.enforceAllowDirs) {
        return {
          args,
          postProcess: list => (Array.isArray(list) ? list.filter(p => p && this.isPathAllowed(p.path)) : []),
        };
      }
      return { args };
    }

    if (op === 'ensureLooseDir') {
      if (this.enforceAllowDirs) {
        throw Object.assign(
          new Error('Loose directories outside allowed folders are disabled on this node. Specify a cwd inside an allowed directory.'),
          { status: 403, code: 'DIR_NOT_ALLOWED' }
        );
      }
      return { args };
    }

    if (op === 'statExternalSession' || op === 'parseExternalSession') {
      if (this.enforceAllowDirs) {
        const sourcePath = op === 'statExternalSession' ? args[0] : args[1];
        this.assertPathAllowed(sourcePath, 'Session path');
      }
      return { args };
    }

    if (op === 'scanExternalSessions' || op === 'resolveSubagentSession') {
      if (this.enforceAllowDirs) {
        return { args, shortCircuit: op === 'scanExternalSessions' ? { scanned: 0, changed: 0, entries: [] } : null };
      }
      return { args };
    }

    if (op === 'inspectConversationContext' || op === 'inspectConversationTrace' || op === 'inspectConversationTraceWire') {
      if (this.enforceAllowDirs && args[0] && typeof args[0] === 'object') {
        const spec = { ...args[0] };
        for (const pathKey of ['nativeSessionPath', 'cwd', 'projectPath', 'transcriptPath', 'sessionPath', 'piSessionDir']) {
          if (spec[pathKey] && !this.isPathAllowed(spec[pathKey])) {
            spec[pathKey] = '';
          }
        }
        args[0] = spec;
      }
      return { args };
    }

    if (op === 'rawTerminalCommand') {
      if (this.enforceAllowDirs) {
        const spec = args[0] && typeof args[0] === 'object' ? { ...args[0] } : null;
        if (!spec || !spec.cwd) {
          throw Object.assign(new Error('Terminal command requires an explicit cwd inside an allowed directory.'), { status: 403, code: 'DIR_NOT_ALLOWED' });
        }
        spec.cwd = this.assertPathAllowed(spec.cwd, 'Terminal directory');
        args[0] = spec;
      }
      return { args };
    }

    // Goal & Compute-Graph worktree/verifier ops: validate every single AND array path field!
    if (op.startsWith('goal') || op.startsWith('cg')) {
      if (this.enforceAllowDirs) {
        let checked = 0;
        if (typeof args[0] === 'string') {
          args[0] = this.assertPathAllowed(args[0], 'Directory');
          checked++;
        } else if (args[0] && typeof args[0] === 'object') {
          const spec = { ...args[0] };
          for (const key of ['cwd', 'repoRoot', 'worktreePath', 'baseDir', 'filePath', 'path', 'dir', 'outDir', 'sourcePath', 'targetPath']) {
            if (spec[key]) {
              spec[key] = this.assertPathAllowed(spec[key], `Field ${key}`);
              checked++;
            }
          }
          const baseCwd = spec.cwd || spec.repoRoot || spec.worktreePath || '';
          for (const arrKey of ['worktreePaths', 'paths', 'files', 'targets']) {
            if (Array.isArray(spec[arrKey])) {
              spec[arrKey] = spec[arrKey].map(entry => {
                if (typeof entry === 'string' && entry.trim()) {
                  const candidate = path.isAbsolute(entry) ? entry : (baseCwd ? path.resolve(baseCwd, entry) : entry);
                  checked++;
                  return this.assertPathAllowed(candidate, `Field ${arrKey}`);
                }
                if (entry && typeof entry === 'object' && typeof entry.path === 'string') {
                  const candidate = path.isAbsolute(entry.path) ? entry.path : (baseCwd ? path.resolve(baseCwd, entry.path) : entry.path);
                  checked++;
                  return { ...entry, path: this.assertPathAllowed(candidate, `Field ${arrKey}.path`) };
                }
                return entry;
              });
            }
          }
          args[0] = spec;
        }
        if (checked === 0) {
          throw Object.assign(new Error(`Operation "${op}" requires a path inside this node's allowed directories.`), { status: 403, code: 'DIR_NOT_ALLOWED' });
        }
      }
      return { args };
    }

    return { args };
  }

  clampDiscoveredCapabilities(connections) {
    if (!Array.isArray(connections)) return connections;
    if (this.maxAccess === 'full') return connections;
    const reason = this.maxAccess === 'look'
      ? 'Restricted by remote node --max-access look (read-only).'
      : 'Restricted by remote node --max-access ask (approval required).';
    return connections.map(conn => {
      if (!conn || typeof conn !== 'object' || !conn.capabilities) return conn;
      const caps = { ...conn.capabilities };
      for (const level of ['look', 'ask', 'full']) {
        if (accessModeExceeds(level, this.maxAccess)) {
          caps[level] = capabilityBlocked(reason, 'remote-node-policy');
        }
      }
      return { ...conn, capabilities: caps };
    });
  }
}

// ---- Hardware & GPU Detection ----

function execFileQuick(bin, args, timeoutMs = 2500) {
  return new Promise(resolve => {
    execFile(bin, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 512 * 1024 }, (err, stdout) => {
      if (err) return resolve(null);
      resolve(String(stdout || ''));
    });
  });
}

async function detectGpus({ env = process.env } = {}) {
  if (env && env.CHATTERING_MOCK_GPUS) {
    try {
      const parsed = JSON.parse(env.CHATTERING_MOCK_GPUS);
      if (Array.isArray(parsed)) return parsed;
    } catch {}
  }
  const out = await execFileQuick('nvidia-smi', [
    '--query-gpu=name,memory.total,driver_version',
    '--format=csv,noheader,nounits',
  ], 2500);
  if (out && out.trim()) {
    const gpus = [];
    for (const line of out.trim().split('\n')) {
      const parts = line.split(',').map(s => s.trim());
      if (!parts[0]) continue;
      const vram = Number(parts[1]);
      gpus.push({
        name: parts[0],
        vramMB: Number.isFinite(vram) ? Math.round(vram) : null,
        driverVersion: parts[2] || null,
      });
    }
    if (gpus.length) return gpus;
  }
  if (process.platform === 'darwin' && process.arch === 'arm64') {
    const cpuModel = (os.cpus()[0] && os.cpus()[0].model) || 'Apple Silicon';
    return [{ name: `${cpuModel} (Metal)`, vramMB: Math.round(os.totalmem() / (1024 * 1024)), driverVersion: null }];
  }
  return [];
}

async function detectHardware({ env = process.env } = {}) {
  const cpus = os.cpus() || [];
  const gpus = await detectGpus({ env });
  const dockerOut = await execFileQuick('docker', ['--version'], 1500);
  const autoTags = [];
  const platTag = process.platform === 'darwin' ? 'macos' : process.platform;
  autoTags.push(`${platTag}-${process.arch}`);
  if (gpus.length) {
    autoTags.push('gpu');
    for (const g of gpus) {
      const slug = String(g.name || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 32);
      if (slug && !autoTags.includes(slug)) autoTags.push(slug);
    }
  }
  if (dockerOut && /Docker version/i.test(dockerOut)) autoTags.push('docker');
  return {
    hardware: {
      hostname: os.hostname(),
      platform: process.platform,
      arch: process.arch,
      cpus: cpus.length,
      cpuModel: (cpus[0] && cpus[0].model) || '',
      memoryBytes: os.totalmem(),
      gpus,
    },
    autoTags,
  };
}

function summarizeHarnesses(connections) {
  if (!Array.isArray(connections)) return [];
  const byAgent = new Map();
  for (const c of connections) {
    if (!c || !c.agentId) continue;
    const prev = byAgent.get(c.agentId);
    const modelsCount = Array.isArray(c.models) ? c.models.length : 0;
    if (!prev || (c.available && !prev.available)) {
      byAgent.set(c.agentId, {
        agentId: c.agentId,
        name: c.name || c.agentId,
        available: Boolean(c.available),
        version: c.version || null,
        modelsCount,
        defaultModelId: c.defaultModelId || null,
      });
    } else if (prev && c.available) {
      prev.modelsCount = Math.max(prev.modelsCount, modelsCount);
    }
  }
  return [...byAgent.values()];
}

// ---- Config & Control Socket Paths ----

function defaultDirs() {
  try { return require('../../platform.js').appDirs(); }
  catch {
    const home = os.homedir();
    return {
      data: path.join(process.env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'chattering'),
      cache: path.join(process.env.XDG_CACHE_HOME || path.join(home, '.cache'), 'chattering'),
    };
  }
}

function defaultConfigPath() {
  return process.env.CHATTERING_NODE_CONFIG || path.join(defaultDirs().data, 'remote-node.json');
}

function defaultControlSocketPath() {
  if (process.env.CHATTERING_NODE_SOCKET) return process.env.CHATTERING_NODE_SOCKET;
  if (process.platform === 'win32') return '\\\\.\\pipe\\chattering-remote-node-' + os.userInfo().username;
  const base = process.env.XDG_RUNTIME_DIR || defaultDirs().cache || os.tmpdir();
  const name = process.env.XDG_RUNTIME_DIR
    ? 'chattering-remote-node.sock'
    : `chattering-remote-node-${typeof process.getuid === 'function' ? process.getuid() : 'user'}.sock`;
  return path.join(base, name);
}

function readNodeConfig(configPath = defaultConfigPath()) {
  try { return JSON.parse(fs.readFileSync(configPath, 'utf8')); }
  catch { return null; }
}

function writeNodeConfig(config, configPath = defaultConfigPath()) {
  fs.mkdirSync(path.dirname(configPath), { recursive: true, mode: 0o700 });
  const tmp = `${configPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, configPath);
}

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || h === '127.0.0.1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

// Per design/122 § 7: refuse plaintext ws:// or http:// to non-loopback hosts
// unless the operator explicitly opts in with `insecureWs: true` (`--insecure-ws`).
function assertSecureHubUrl(rawUrl, { insecureWs = false } = {}) {
  let parsed;
  try { parsed = new URL(String(rawUrl || '').trim()); } catch {
    throw Object.assign(new Error(`Invalid Hub URL "${rawUrl}".`), { code: 'INVALID_HUB_URL' });
  }
  const proto = parsed.protocol.toLowerCase();
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(proto)) {
    throw Object.assign(new Error(`Invalid Hub URL "${rawUrl}". Expected http://, https://, ws://, or wss://.`), { code: 'INVALID_HUB_URL' });
  }
  if ((proto === 'http:' || proto === 'ws:') && !isLoopbackHost(parsed.hostname) && !insecureWs) {
    throw Object.assign(
      new Error(`Refusing insecure plaintext ${proto} connection to non-loopback host "${parsed.hostname}". Use https:// / wss:// (TLS) or pass --insecure-ws to explicitly allow plaintext transport.`),
      { code: 'INSECURE_TRANSPORT' }
    );
  }
  return parsed;
}

function toWsUrl(hubUrl, { insecureWs = false } = {}) {
  const clean = String(hubUrl || '').trim().replace(/\/+$/, '');
  if (!clean) throw new Error('Hub URL is required (e.g. https://hub.example.com).');
  assertSecureHubUrl(clean, { insecureWs });
  if (/^wss?:\/\//i.test(clean)) {
    return clean.endsWith('/api/v2/remote-hands/ws') ? clean : `${clean}/api/v2/remote-hands/ws`;
  }
  if (/^https:\/\//i.test(clean)) {
    return clean.replace(/^https:\/\//i, 'wss://') + '/api/v2/remote-hands/ws';
  }
  if (/^http:\/\//i.test(clean)) {
    return clean.replace(/^http:\/\//i, 'ws://') + '/api/v2/remote-hands/ws';
  }
  throw new Error(`Invalid Hub URL "${hubUrl}". Expected http://, https://, ws://, or wss://.`);
}

// ---- Outbound Pairing Helper ----

async function pairWithHub({
  hubUrl,
  name = '',
  mode = 'server',
  scope = '',
  tags = [],
  allowedDirs = [],
  maxAccess = null,
  insecureWs = false,
  configPath = defaultConfigPath(),
  pollIntervalMs = 1500,
  onCode = null,
  signal = null,
} = {}) {
  const base = String(hubUrl || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(base)) {
    throw new Error(`Invalid Hub URL "${hubUrl}". Expected http:// or https://.`);
  }
  assertSecureHubUrl(base, { insecureWs });
  const cleanMode = NODE_MODES.includes(mode) ? mode : 'server';
  const guard = new RemoteNodePolicyGuard({
    mode: cleanMode,
    allowedDirs,
    maxAccess,
  });
  const { hardware, autoTags } = await detectHardware();
  const mergedTags = [...new Set([...autoTags, ...(Array.isArray(tags) ? tags : [])])];

  const startRes = await fetch(`${base}/api/v2/remote-hands/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name: name || hardware.hostname || (cleanMode === 'laptop' ? 'laptop' : 'compute-node'),
      mode: cleanMode,
      requestedScope: scope || (cleanMode === 'laptop' ? 'personal' : 'team'),
      tags: mergedTags,
      hardware,
      policy: {
        allowedDirs: guard.allowedDirsReal,
        maxAccess: guard.maxAccess,
        paused: false,
      },
    }),
    signal: signal || AbortSignal.timeout(15000),
  });
  const startData = await startRes.json().catch(() => ({}));
  if (!startRes.ok) {
    throw new Error(startData.error || `Pairing start failed (HTTP ${startRes.status})`);
  }

  const approveUrl = `${base}/#remote-node-pair=${encodeURIComponent(startData.code)}`;
  if (typeof onCode === 'function') {
    onCode({ code: startData.code, approveUrl, expiresIn: startData.expiresIn });
  }

  const deadline = Date.now() + (Number(startData.expiresIn || 600) * 1000);
  while (Date.now() < deadline) {
    if (signal && signal.aborted) throw new Error('Pairing cancelled.');
    await new Promise(r => setTimeout(r, pollIntervalMs));
    let pollRes;
    try {
      pollRes = await fetch(`${base}/api/v2/remote-hands/pair/poll`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pairing: startData.pairing }),
        signal: signal || AbortSignal.timeout(15000),
      });
    } catch {
      continue;
    }
    const pollData = await pollRes.json().catch(() => ({}));
    if (!pollRes.ok) {
      if (pollRes.status < 500) throw new Error(pollData.error || `Pairing poll failed (HTTP ${pollRes.status})`);
      continue;
    }
    if (pollData.state === 'waiting') continue;
    if (pollData.state === 'denied') throw new Error('Pairing request was denied in Chattering.');
    if (pollData.state === 'expired') throw new Error('Pairing code expired. Please run pair again.');
    if (pollData.state === 'enrolled' && pollData.token) {
      const saved = {
        hubUrl: base,
        nodeId: pollData.nodeId,
        token: pollData.token,
        name: pollData.name || name || hardware.hostname,
        scope: pollData.scope,
        mode: cleanMode,
        tags: mergedTags,
        allowedDirs: guard.allowedDirsReal,
        maxAccess: guard.maxAccess,
        ...(insecureWs ? { insecureWs: true } : {}),
        pairedAt: new Date().toISOString(),
      };
      if (configPath) writeNodeConfig(saved, configPath);
      return saved;
    }
  }
  throw new Error('Pairing code expired. Please run pair again.');
}

// ---- Local Worker Supervisor + Outbound WebSocket Daemon ----

class RemoteHandsAgent extends EventEmitter {
  constructor({
    hubUrl,
    token,
    nodeId = '',
    name = '',
    mode = 'server',
    allowedDirs = [],
    maxAccess = null,
    tags = [],
    paused = false,
    insecureWs = false,
    workerPath = DEFAULT_WORKER_PATH,
    workerEnv = process.env,
    controlSocketPath = null,
    reconnectBaseMs = 1000,
    reconnectMaxMs = 30000,
    heartbeatTimeoutMs = HEARTBEAT_TIMEOUT_MS,
    maxFrameBytes = MAX_FRAME_BYTES,
    detectHardwareFn = null,
    log = (...a) => console.error('[remote-hands-agent]', ...a),
  } = {}) {
    super();
    this.hubUrl = String(hubUrl || '').trim();
    this.insecureWs = Boolean(insecureWs);
    this.wsUrl = toWsUrl(this.hubUrl, { insecureWs: this.insecureWs });
    this.token = String(token || '').trim();
    this.nodeId = String(nodeId || '');
    this.name = String(name || os.hostname());
    this.mode = NODE_MODES.includes(mode) ? mode : 'server';
    this.tags = Array.isArray(tags) ? [...tags] : [];
    this.workerPath = workerPath;
    this.workerEnv = workerEnv;
    this.controlSocketPath = controlSocketPath;
    this.reconnectBaseMs = Math.max(50, Number(reconnectBaseMs) || 1000);
    this.reconnectMaxMs = Math.max(this.reconnectBaseMs, Number(reconnectMaxMs) || 30000);
    this.heartbeatTimeoutMs = Number(heartbeatTimeoutMs) || HEARTBEAT_TIMEOUT_MS;
    this.maxFrameBytes = maxFrameBytes;
    this.detectHardwareFn = detectHardwareFn || (() => detectHardware({ env: this.workerEnv }));
    this.log = (...args) => log(...args.map(a => (typeof a === 'string' ? redactSecrets(a) : a)));

    this.policy = new RemoteNodePolicyGuard({
      mode: this.mode,
      allowedDirs,
      maxAccess,
      paused,
      env: this.workerEnv,
    });

    this.worker = null;
    this.workerReady = null;
    this.workerNextId = 1;
    this.workerPending = new Map(); // internalId -> { resolve, reject, timer }
    this.activeRunIds = new Set();
    this.runSeqs = new Map();       // runId -> seq

    this.ws = null;
    this.connected = false;
    this.stopped = false;
    this.revoked = false;
    this.reconnectAttempt = 0;
    this.reconnectTimer = null;
    this.livenessTimer = null;
    this.lastInboundAt = 0;
    this.controlServer = null;
    this.hardware = null;
    this.harnesses = [];
  }

  // ---- Local Worker Supervision ----

  ensureWorker() {
    if (this.workerReady) return this.workerReady;
    this.workerReady = new Promise((resolve, reject) => {
      const child = fork(this.workerPath, [], {
        env: { ...this.workerEnv },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      this.worker = child;
      let ready = false;
      let stderr = '';
      child.stderr.on('data', d => { stderr = (stderr + d.toString('utf8')).slice(-4000); });

      child.on('message', msg => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'ready' && !ready) {
          ready = true;
          resolve({ pid: msg.pid });
          return;
        }
        if (msg.type === 'run_event') {
          const seq = (this.runSeqs.get(msg.runId) || 0) + 1;
          this.runSeqs.set(msg.runId, seq);
          this._sendWs({ type: MSG_TYPES.RUN_EVENT, runId: msg.runId, seq, event: msg.event });
          return;
        }
        if (msg.type === 'run_done') {
          this.activeRunIds.delete(msg.runId);
          this.runSeqs.delete(msg.runId);
          this._sendWs({ type: MSG_TYPES.RUN_DONE, runId: msg.runId, outcome: msg.outcome });
          return;
        }
        if (msg.type === 'run_error') {
          this.activeRunIds.delete(msg.runId);
          this.runSeqs.delete(msg.runId);
          this._sendWs({ type: MSG_TYPES.RUN_ERROR, runId: msg.runId, error: serializeError(msg.error) });
          return;
        }
        if (msg.id != null) {
          const p = this.workerPending.get(msg.id);
          if (!p) return;
          this.workerPending.delete(msg.id);
          clearTimeout(p.timer);
          if (msg.ok) p.resolve(msg.result);
          else p.reject(Object.assign(new Error((msg.error && msg.error.message) || 'Worker op failed'), {
            code: msg.error && msg.error.code,
            status: (msg.error && msg.error.status) || 500,
          }));
        }
      });

      child.on('exit', code => {
        const why = new Error(`Local Hands worker exited (code ${code})${stderr ? ': ' + stderr.trim().split('\n').pop() : ''}`);
        this.worker = null;
        this.workerReady = null;
        if (!ready) reject(why);
        for (const p of this.workerPending.values()) {
          clearTimeout(p.timer);
          p.reject(why);
        }
        this.workerPending.clear();
        for (const runId of [...this.activeRunIds]) {
          this.activeRunIds.delete(runId);
          this.runSeqs.delete(runId);
          this._sendWs({ type: MSG_TYPES.RUN_ERROR, runId, error: serializeError(why) });
        }
      });
    });
    return this.workerReady;
  }

  async callWorker(op, args = [], timeoutMs = 45000) {
    await this.ensureWorker();
    const id = this.workerNextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.workerPending.delete(id);
        reject(Object.assign(new Error(`Local Hands worker op "${op}" timed out after ${timeoutMs}ms`), { code: 'WORKER_TIMEOUT', status: 504 }));
      }, timeoutMs);
      if (timer.unref) timer.unref();
      this.workerPending.set(id, { resolve, reject, timer });
      try {
        this.worker.send({ id, op, args });
      } catch (err) {
        clearTimeout(timer);
        this.workerPending.delete(id);
        reject(err);
      }
    });
  }

  stopWorker() {
    if (!this.worker) return;
    const c = this.worker;
    this.worker = null;
    this.workerReady = null;
    try { c.send({ type: 'shutdown' }); } catch {}
    const t = setTimeout(() => { try { c.kill('SIGTERM'); } catch {} }, 400);
    if (t.unref) t.unref();
  }

  // ---- Local Control Socket (Pause / Resume / Status) ----

  async startControlSocket() {
    if (!this.controlSocketPath) return;
    const sock = this.controlSocketPath;
    if (process.platform !== 'win32') {
      fs.mkdirSync(path.dirname(sock), { recursive: true, mode: 0o700 });
      if (fs.existsSync(sock)) {
        const alive = await new Promise(r => {
          const c = net.connect(sock, () => { c.end(); r(true); });
          c.on('error', () => r(false));
        });
        if (alive) throw new Error('A Remote Hands agent is already running on this control socket.');
        try { fs.unlinkSync(sock); } catch {}
      }
    }
    this.controlServer = net.createServer(conn => {
      let buf = '';
      conn.on('data', d => {
        buf += d.toString('utf8');
        if (buf.length > 4096) conn.destroy();
      });
      conn.on('end', () => {
        const cmd = buf.trim();
        let reply = { ok: false, error: 'unknown command' };
        if (cmd === 'status') {
          reply = { ok: true, ...this.getStatus() };
        } else if (cmd === 'pause') {
          this.setLocalPaused(true, 'Paused locally via CLI');
          reply = { ok: true, paused: true, ...this.getStatus() };
        } else if (cmd === 'resume') {
          this.setLocalPaused(false, 'Resumed locally via CLI');
          reply = { ok: true, paused: false, ...this.getStatus() };
        } else if (cmd === 'stop') {
          reply = { ok: true, stopping: true };
          setTimeout(() => this.stop(), 50);
        }
        try { conn.end(JSON.stringify(reply) + '\n'); } catch {}
      });
      conn.on('error', () => {});
    });
    await new Promise((resolve, reject) => {
      this.controlServer.once('error', reject);
      this.controlServer.listen(sock, resolve);
    });
    if (process.platform !== 'win32') {
      try { fs.chmodSync(sock, 0o600); } catch {}
    }
  }

  stopControlSocket() {
    if (!this.controlServer) return;
    try { this.controlServer.close(); } catch {}
    this.controlServer = null;
    if (this.controlSocketPath && process.platform !== 'win32') {
      try { fs.unlinkSync(this.controlSocketPath); } catch {}
    }
  }

  setLocalPaused(paused, reason = '') {
    this.policy.localPaused = Boolean(paused);
    this._sendWs({
      type: MSG_TYPES.PAUSE_STATE,
      paused: this.policy.localPaused,
      reason: String(reason || ''),
      source: 'local',
      updatedAt: new Date().toISOString(),
    });
    this.emit('pause', { localPaused: this.policy.localPaused, effectivePaused: this.policy.paused });
  }

  getStatus() {
    return {
      nodeId: this.nodeId,
      name: this.name,
      mode: this.mode,
      hubUrl: this.hubUrl,
      connected: this.connected,
      revoked: this.revoked,
      activeRuns: this.activeRunIds.size,
      policy: this.policy.describePolicy(),
      hardware: this.hardware,
      harnesses: this.harnesses,
    };
  }

  // ---- Outbound WebSocket Transport ----

  _sendWs(msg) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(encodeFrame(msg, { maxBytes: this.maxFrameBytes }));
      return true;
    } catch {
      return false;
    }
  }

  async _refreshTelemetry() {
    try {
      const det = await this.detectHardwareFn();
      if (det && det.hardware) this.hardware = det.hardware;
    } catch {}
    try {
      const conns = await this.callWorker('discover', [{ refresh: false }], 20000);
      this.harnesses = summarizeHarnesses(this.policy.clampDiscoveredCapabilities(conns));
    } catch {}
  }

  async _handleHubFrame(raw) {
    this.lastInboundAt = Date.now();
    let msg;
    try {
      msg = decodeFrame(raw, { maxBytes: this.maxFrameBytes });
    } catch (err) {
      this.log('Invalid frame from Hub:', err && err.message);
      try { if (this.ws) this.ws.close(WS_CLOSE.PROTOCOL_ERROR, 'Invalid frame'); } catch {}
      return;
    }

    if (msg.type === MSG_TYPES.HELLO_ACK) {
      this.connected = true;
      this.reconnectAttempt = 0;
      if (msg.nodeId) this.nodeId = String(msg.nodeId);
      if (msg.name) this.name = String(msg.name);
      this.policy.hubPaused = Boolean(msg.paused);
      this.emit('connected', {
        nodeId: this.nodeId,
        name: this.name,
        scope: msg.scope,
        paused: this.policy.paused,
      });
      return;
    }

    if (msg.type === MSG_TYPES.PING) {
      this._sendWs({ type: MSG_TYPES.PONG, ts: msg.ts || Date.now(), seq: msg.seq });
      return;
    }

    if (msg.type === MSG_TYPES.PAUSE_STATE) {
      this.policy.hubPaused = Boolean(msg.paused);
      this.emit('pause', { hubPaused: this.policy.hubPaused, effectivePaused: this.policy.paused });
      return;
    }

    if (msg.type === MSG_TYPES.RUN_ABORT) {
      if (msg.runId) {
        this.callWorker('runAbort', [msg.runId], 10000).catch(() => {});
      }
      return;
    }

    if (msg.type === MSG_TYPES.GOODBYE) {
      if (PERMANENT_CLOSE_CODES.has(msg.code)) {
        this.revoked = true;
        this.emit('revoked', { code: msg.code, reason: msg.reason || 'Node revoked' });
      }
      try { if (this.ws) this.ws.close(msg.code || WS_CLOSE.NORMAL, msg.reason || ''); } catch {}
      return;
    }

    if (msg.type === MSG_TYPES.RPC_REQ) {
      await this._handleRpcRequest(msg);
    }
  }

  async _handleRpcRequest(msg) {
    const { id, op, args, timeoutMs } = msg;
    try {
      const enforced = this.policy.enforceRpc(op, args);
      if (enforced.shortCircuit !== undefined) {
        this._sendWs({ type: MSG_TYPES.RPC_RES, id, ok: true, result: enforced.shortCircuit });
        return;
      }
      if (op === 'runStart' && enforced.args[0] && enforced.args[0].runId) {
        this.activeRunIds.add(enforced.args[0].runId);
      }
      let result = await this.callWorker(op, enforced.args, Number(timeoutMs) || 45000);
      if (typeof enforced.postProcess === 'function') {
        result = enforced.postProcess(result);
      }
      if (op === 'discover' && Array.isArray(result)) {
        this.harnesses = summarizeHarnesses(result);
      }
      this._sendWs({ type: MSG_TYPES.RPC_RES, id, ok: true, result });
    } catch (err) {
      if (op === 'runStart' && Array.isArray(args) && args[0] && args[0].runId) {
        this.activeRunIds.delete(args[0].runId);
      }
      this._sendWs({ type: MSG_TYPES.RPC_RES, id, ok: false, error: serializeError(err) });
    }
  }

  _startLivenessWatch() {
    this._stopLivenessWatch();
    if (!this.heartbeatTimeoutMs || this.heartbeatTimeoutMs <= 0) return;
    this.livenessTimer = setInterval(() => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      if (Date.now() - this.lastInboundAt > this.heartbeatTimeoutMs) {
        this.log('Hub heartbeat timed out; reconnecting...');
        try { this.ws.close(WS_CLOSE.HEARTBEAT_TIMEOUT, 'Hub heartbeat timeout'); } catch {}
      }
    }, Math.min(10000, Math.max(200, Math.floor(this.heartbeatTimeoutMs / 3))));
    if (this.livenessTimer.unref) this.livenessTimer.unref();
  }

  _stopLivenessWatch() {
    if (this.livenessTimer) {
      clearInterval(this.livenessTimer);
      this.livenessTimer = null;
    }
  }

  _scheduleReconnect() {
    if (this.stopped || this.revoked || this.reconnectTimer) return;
    const exp = Math.min(this.reconnectMaxMs, this.reconnectBaseMs * Math.pow(2, Math.min(this.reconnectAttempt, 10)));
    const jitter = exp * (0.75 + Math.random() * 0.5);
    const delayMs = Math.max(50, Math.round(jitter));
    this.reconnectAttempt++;
    this.emit('reconnecting', { attempt: this.reconnectAttempt, delayMs });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopped && !this.revoked) this._connectOnce();
    }, delayMs);
    if (this.reconnectTimer.unref) this.reconnectTimer.unref();
  }

  _connectOnce() {
    if (this.stopped || this.revoked) return;
    const ws = new WebSocket(this.wsUrl, {
      headers: { Authorization: `Bearer ${this.token}` },
    });
    this.ws = ws;
    this.lastInboundAt = Date.now();

    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      this.lastInboundAt = Date.now();
      this._startLivenessWatch();
      this._sendWs({
        type: MSG_TYPES.HELLO,
        protocolVersion: HANDS_PROTOCOL_VERSION,
        nodeId: this.nodeId || undefined,
        name: this.name,
        mode: this.mode,
        tags: this.tags,
        hardware: this.hardware,
        harnesses: this.harnesses,
        policy: {
          paused: this.policy.localPaused,
          maxAccess: this.policy.maxAccess,
          allowedDirs: this.policy.allowedDirsReal,
        },
        clientVersion: '1.0.0',
      });
    });

    ws.addEventListener('message', ev => {
      if (this.ws !== ws) return;
      const data = typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8');
      this._handleHubFrame(data).catch(err => this.log('Frame handler error:', err && err.message));
    });

    ws.addEventListener('close', ev => {
      if (this.ws !== ws) return;
      this._stopLivenessWatch();
      this.ws = null;
      const wasConnected = this.connected;
      this.connected = false;
      const code = ev.code || 1006;
      const reason = ev.reason || '';
      // Abort any active local runs whose Hub stream was lost so we don't leave
      // orphan runaway processes burning GPU/CPU silently after disconnect.
      for (const runId of [...this.activeRunIds]) {
        this.activeRunIds.delete(runId);
        this.runSeqs.delete(runId);
        this.callWorker('runAbort', [runId], 5000).catch(() => {});
      }
      if (PERMANENT_CLOSE_CODES.has(code)) {
        this.revoked = true;
        this.log(`Connection closed permanently (${code}${reason ? ': ' + reason : ''}). Stopping reconnect.`);
        this.emit('revoked', { code, reason });
        this.emit('disconnected', { code, reason, permanent: true });
        return;
      }
      if (wasConnected) {
        this.emit('disconnected', { code, reason, permanent: false });
      }
      this._scheduleReconnect();
    });

    ws.addEventListener('error', err => {
      this.emit('ws_error', err);
    });
  }

  async start() {
    if (!this.token) {
      throw new Error('Missing node bearer token (chn_...). Pair this node first.');
    }
    this.stopped = false;
    this.revoked = false;
    await this.ensureWorker();
    await this._refreshTelemetry();
    await this.startControlSocket();
    this._connectOnce();
    return this;
  }

  async stop() {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this._stopLivenessWatch();
    this.stopControlSocket();
    if (this.ws) {
      try {
        this._sendWs({ type: MSG_TYPES.GOODBYE, code: WS_CLOSE.GOING_AWAY, reason: 'Agent shutting down' });
        this.ws.close(WS_CLOSE.GOING_AWAY, 'Agent shutting down');
      } catch {}
      this.ws = null;
    }
    this.connected = false;
    this.stopWorker();
    this.emit('stopped');
  }
}

// Local CLI helper to send a command (`status` | `pause` | `resume` | `stop`)
// to a running RemoteHandsAgent over its 0600 local control socket.
function sendControlCommand(cmd, socketPath = defaultControlSocketPath()) {
  return new Promise((resolve, reject) => {
    const conn = net.connect(socketPath, () => {
      conn.end(String(cmd || 'status'));
    });
    let buf = '';
    conn.on('data', d => { buf += d.toString('utf8'); });
    conn.on('end', () => {
      try { resolve(JSON.parse(buf.trim())); }
      catch { resolve({ ok: true, raw: buf.trim() }); }
    });
    conn.on('error', err => reject(err));
  });
}

// Clean integration hook for `hotkeys-device.js`:
// If this laptop has an enrolled `remote-node.json` config (with `mode: 'laptop'`),
// start the Remote Hands Bridge alongside hotkeys & meeting capture!
function startCompanionBridgeIfConfigured({
  configPath = defaultConfigPath(),
  controlSocketPath = defaultControlSocketPath(),
  log = (...a) => console.error('[remote-hands]', ...a),
} = {}) {
  const cfg = readNodeConfig(configPath);
  if (!cfg || !cfg.hubUrl || !cfg.token) return null;
  const agent = new RemoteHandsAgent({
    hubUrl: cfg.hubUrl,
    token: cfg.token,
    nodeId: cfg.nodeId || '',
    name: cfg.name || os.hostname(),
    mode: cfg.mode || 'laptop',
    allowedDirs: Array.isArray(cfg.allowedDirs) ? cfg.allowedDirs : [],
    maxAccess: cfg.maxAccess || 'ask',
    tags: Array.isArray(cfg.tags) ? cfg.tags : [],
    controlSocketPath,
    log,
  });
  agent.on('connected', info => log(`connected to ${cfg.hubUrl} as ${info.name} (${info.nodeId})`));
  agent.on('revoked', () => log('node was revoked in Chattering; bridge stopped'));
  agent.start().catch(err => log('bridge start error:', err && err.message));
  return agent;
}

module.exports = {
  RemoteNodePolicyGuard,
  RemoteHandsAgent,
  detectHardware,
  detectGpus,
  summarizeHarnesses,
  pairWithHub,
  readNodeConfig,
  writeNodeConfig,
  defaultConfigPath,
  defaultControlSocketPath,
  sendControlCommand,
  startCompanionBridgeIfConfigured,
  resolveCanonicalPath,
  isWithinDir,
  isLoopbackHost,
  assertSecureHubUrl,
  toWsUrl,
  MUTATING_RPC_OPS,
  ALLOWED_RPC_OPS,
};
