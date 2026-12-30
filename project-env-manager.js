'use strict';
// Standardized Cloud Project Environments — Workspace & Lifecycle Manager
// (design/121).
//
// Responsibilities:
//   - Pluggable runtime drivers: `docker`, `podman`, `worktree-bwrap`, `mock`
//   - Hub-owned SQLite persistence (`project-envs.db`, WAL mode, crash recovery)
//   - Enforced lifecycle state machine:
//       creating -> ready -> running -> sleeping -> waking -> stopped -> destroyed (+ error)
//   - Background idle reaper (auto-sleep) & transparent fast wake-on-use
//   - Non-destructive workspace forking / teammate handoff from exact commit snapshot
//   - Admin privilege approvals bound strictly to `(projectId, fingerprint)`
//   - Zero direct user-path `fs` or `child_process` touches (design/106):
//     all repo/git/sandbox/container operations execute through an injected
//     per-account Hands executor (`v2/hands/project-env-ops.js`).

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const {
  WORKSPACE_STATES,
  DEFAULT_RESOURCES,
  DEFAULT_IDLE_TIMEOUT_MINUTES,
  discoverProjectEnvFromFiles,
  redactSecrets,
  normalizeExecutionTarget,
} = require('./project-env.js');

const STATE_SET = new Set(WORKSPACE_STATES);
const VALID_TRANSITIONS = Object.freeze({
  creating: new Set(['ready', 'error', 'destroyed']),
  ready: new Set(['running', 'sleeping', 'stopped', 'destroyed', 'error']),
  running: new Set(['ready', 'sleeping', 'stopped', 'destroyed', 'error']),
  sleeping: new Set(['waking', 'stopped', 'destroyed', 'error']),
  waking: new Set(['ready', 'running', 'error', 'destroyed']),
  stopped: new Set(['waking', 'ready', 'destroyed', 'error']),
  error: new Set(['waking', 'destroyed']),
  destroyed: new Set([]),
});

const MAX_STORED_LOG_CHARS = 64 * 1024;

function nowIso() {
  return new Date().toISOString();
}

function makeWorkspaceId() {
  return 'ws_' + crypto.randomBytes(6).toString('hex');
}

function safeParseJson(str, fallback) {
  if (!str) return fallback;
  try { return JSON.parse(str); } catch { return fallback; }
}

function appendClampedLogs(existing, chunk) {
  const parts = [String(existing || '').trimEnd(), String(chunk || '').trimEnd()].filter(Boolean);
  const joined = parts.join('\n');
  if (joined.length <= MAX_STORED_LOG_CHARS) return joined;
  return '…[truncated]\n' + joined.slice(-MAX_STORED_LOG_CHARS);
}

// Built-in in-memory deterministic mock driver for fast unit & API tests.
function createMockDriver() {
  const state = new Map(); // wsId -> { worktreePath, branch, commit, sleeping, logs, files }
  return {
    name: 'mock',
    async probe() {
      return { available: true, version: 'mock-1.0', reason: null };
    },
    async create(ctx, params) {
      const worktreePath = params.mockWorktreePath || path.join('/tmp', 'chattering-mock-env', params.workspaceId);
      const branch = `chattering-env/${params.workspaceId.slice(0, 16)}`;
      const commit = params.baseCommit || crypto.createHash('sha1').update(params.workspaceId).digest('hex');
      const secretValues = Object.values(params.secrets || {});
      const setupLogs = (params.spec && Array.isArray(params.spec.setupCommands) ? params.spec.setupCommands : [])
        .map((c, i) => `[mock setup ${i + 1}] $ ${c}\nok`)
        .join('\n');
      const logs = redactSecrets(
        [`[mock] created ${params.workspaceId} (${params.spec && params.spec.source || 'default'})`, setupLogs].filter(Boolean).join('\n'),
        secretValues
      );
      state.set(params.workspaceId, {
        worktreePath,
        branch,
        baseCommit: commit,
        headCommit: commit,
        sleeping: false,
        logs,
        execHistory: [],
        lastSecretsKeys: Object.keys(params.secrets || {}).sort(),
      });
      return {
        worktreePath,
        baseDir: worktreePath,
        cacheDir: path.join(worktreePath, '.cache'),
        tmpDir: path.join(worktreePath, '.tmp'),
        checkoutKind: 'mock',
        repoRoot: params.projectPath || null,
        branch,
        baseCommit: commit,
        headCommit: commit,
        containerId: `mock_${params.workspaceId}`,
        containerName: `mock-${params.workspaceId}`,
        imageTag: params.imageTag || 'mock:latest',
        forwardedPorts: ((params.spec && params.spec.forwardedPorts) || []).map((p, idx) => ({
          hostPort: 31000 + idx,
          containerPort: p.port,
          label: p.label || '',
          protocol: p.protocol || 'http',
        })),
        logs,
      };
    },
    async exec(ctx, ws, params) {
      const rec = state.get(ws.id);
      const cmd = Array.isArray(params.command) ? params.command.join(' ') : String(params.command || '');
      const secretValues = Object.values(params.secrets || {});
      if (rec) {
        rec.execHistory.push({ command: cmd, secretKeys: Object.keys(params.secrets || {}).sort(), readOnly: Boolean(params.readOnly) });
        rec.logs = appendClampedLogs(rec.logs, `[mock exec] $ ${cmd}`);
      }
      const rawOut = `mock-exec:${cmd}`;
      return {
        ok: true,
        exitCode: 0,
        timedOut: false,
        stdout: redactSecrets(rawOut, secretValues),
        stderr: '',
      };
    },
    async sleep(ctx, ws) {
      const rec = state.get(ws.id);
      if (rec) {
        rec.sleeping = true;
        rec.logs = appendClampedLogs(rec.logs, '[mock] workspace slept');
      }
      return { slept: true, headCommit: (rec && rec.headCommit) || ws.headCommit, dirty: false };
    },
    async wake(ctx, ws, params) {
      const rec = state.get(ws.id);
      if (rec) {
        rec.sleeping = false;
        rec.lastSecretsKeys = Object.keys((params && params.secrets) || {}).sort();
        rec.logs = appendClampedLogs(rec.logs, '[mock] workspace woke');
      }
      return { awake: true, worktreePath: ws.worktreePath, headCommit: (rec && rec.headCommit) || ws.headCommit };
    },
    async snapshot(ctx, ws) {
      const rec = state.get(ws.id);
      const commit = (rec && rec.headCommit) || ws.headCommit || crypto.createHash('sha1').update(ws.id + ':snap').digest('hex');
      return { isGit: true, commit, branch: ws.branch || '', dirty: false, snapshotRef: null, repoRoot: ws.projectPath };
    },
    async logs(ctx, ws) {
      const rec = state.get(ws.id);
      return { logs: (rec && rec.logs) || ws.logs || '' };
    },
    async destroy(ctx, ws) {
      state.delete(ws.id);
      return { removed: true };
    },
    _state: state,
  };
}

function createBwrapDriver() {
  return {
    name: 'worktree-bwrap',
    async probe(ctx) {
      const probed = await ctx.execOp('projectEnvProbeDrivers', []);
      return (probed && probed['worktree-bwrap']) || { available: false, reason: 'probe failed' };
    },
    async create(ctx, params) {
      return ctx.execOp('projectEnvBwrapCreate', [{
        workspaceId: params.workspaceId,
        projectPath: params.projectPath,
        spec: params.spec,
        baseCommit: params.baseCommit || null,
        secrets: params.secrets || {},
        setupTimeoutMs: params.setupTimeoutMs,
      }], { timeoutMs: 12 * 60 * 1000 });
    },
    async exec(ctx, ws, params) {
      return ctx.execOp('projectEnvBwrapExec', [{
        worktreePath: ws.worktreePath,
        cacheDir: ws.meta && ws.meta.cacheDir,
        tmpDir: ws.meta && ws.meta.tmpDir,
        command: params.command,
        envVars: (ws.spec && ws.spec.env) || {},
        secrets: params.secrets || {},
        timeoutMs: params.timeoutMs,
        readOnly: Boolean(params.readOnly),
      }], { timeoutMs: (params.timeoutMs || 120000) + 15000 });
    },
    async sleep(ctx, ws) {
      return ctx.execOp('projectEnvBwrapSleep', [{
        workspaceId: ws.id,
        worktreePath: ws.worktreePath,
        repoRoot: (ws.meta && ws.meta.repoRoot) || ws.projectPath,
      }]);
    },
    async wake(ctx, ws) {
      return ctx.execOp('projectEnvBwrapWake', [{
        workspaceId: ws.id,
        worktreePath: ws.worktreePath,
      }]);
    },
    async snapshot(ctx, ws, { label = '' } = {}) {
      return ctx.execOp('projectEnvSnapshot', [{
        repoRoot: (ws.meta && ws.meta.repoRoot) || ws.projectPath,
        worktreePath: ws.worktreePath,
        workspaceId: ws.id,
        label,
      }]);
    },
    async logs(ctx, ws) {
      return { logs: ws.logs || '' };
    },
    async destroy(ctx, ws) {
      return ctx.execOp('projectEnvBwrapDestroy', [{
        workspaceId: ws.id,
        repoRoot: (ws.meta && ws.meta.repoRoot) || ws.projectPath,
        worktreePath: ws.worktreePath,
        baseDir: ws.meta && ws.meta.baseDir,
        branch: ws.branch,
      }]);
    },
  };
}

function createContainerDriver(engineName) {
  const driverName = engineName === 'podman' ? 'podman' : 'docker';
  return {
    name: driverName,
    async probe(ctx) {
      const probed = await ctx.execOp('projectEnvProbeDrivers', []);
      return (probed && probed[driverName]) || { available: false, reason: 'probe failed' };
    },
    async create(ctx, params) {
      return ctx.execOp('projectEnvContainerCreate', [{
        driver: driverName,
        workspaceId: params.workspaceId,
        projectId: params.projectId,
        projectPath: params.projectPath,
        spec: params.spec,
        fingerprint: params.fingerprint,
        imageTag: params.imageTag,
        baseCommit: params.baseCommit || null,
        secrets: params.secrets || {},
        approvedPrivileges: params.approvedPrivileges || [],
        setupTimeoutMs: params.setupTimeoutMs,
      }], { timeoutMs: 20 * 60 * 1000 });
    },
    async exec(ctx, ws, params) {
      return ctx.execOp('projectEnvContainerExec', [{
        driver: driverName,
        containerName: ws.containerName,
        workdir: (ws.spec && ws.spec.workspaceFolder) || '/workspace',
        command: params.command,
        envVars: (ws.spec && ws.spec.env) || {},
        secrets: params.secrets || {},
        tmpDir: ws.meta && ws.meta.tmpDir,
        timeoutMs: params.timeoutMs,
      }], { timeoutMs: (params.timeoutMs || 120000) + 15000 });
    },
    async sleep(ctx, ws) {
      return ctx.execOp('projectEnvContainerSleep', [{
        driver: driverName,
        containerName: ws.containerName,
        worktreePath: ws.worktreePath,
      }]);
    },
    async wake(ctx, ws) {
      return ctx.execOp('projectEnvContainerWake', [{
        driver: driverName,
        containerName: ws.containerName,
        worktreePath: ws.worktreePath,
      }]);
    },
    async snapshot(ctx, ws, { label = '' } = {}) {
      return ctx.execOp('projectEnvSnapshot', [{
        repoRoot: (ws.meta && ws.meta.repoRoot) || ws.projectPath,
        worktreePath: ws.worktreePath,
        workspaceId: ws.id,
        label,
      }]);
    },
    async logs(ctx, ws, { tail = 200, secretValues = [] } = {}) {
      const live = await ctx.execOp('projectEnvContainerLogs', [{
        driver: driverName,
        containerName: ws.containerName,
        tail,
        secretValues,
      }]).catch(() => ({ logs: '' }));
      const combined = [ws.logs || '', (live && live.logs) || ''].filter(Boolean).join('\n');
      return { logs: combined };
    },
    async destroy(ctx, ws) {
      return ctx.execOp('projectEnvContainerDestroy', [{
        driver: driverName,
        containerName: ws.containerName,
        workspaceId: ws.id,
        repoRoot: (ws.meta && ws.meta.repoRoot) || ws.projectPath,
        worktreePath: ws.worktreePath,
        baseDir: ws.meta && ws.meta.baseDir,
        branch: ws.branch,
      }]);
    },
  };
}

function createProjectEnvManager({
  dbPath = ':memory:',
  vault = null,
  defaultExecutor = null,
  executorForWorkspace = null,
  drivers: customDrivers = null,
  allowMockDriver = false,
  allowDriverFallback = true,
  idleReaperMs = 30 * 1000,
  probeCacheMs = 30 * 1000,
  onEvent = null,
  log = () => {},
} = {}) {
  // hub-own: ensure parent directory exists for the hub's project environments SQLite DB
  function ensureDbDir() {
    if (dbPath && dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true, mode: 0o700 });
    }
  }
  ensureDbDir();

  const db = new DatabaseSync(dbPath);
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
  }
  db.exec('PRAGMA busy_timeout = 10000;');
  db.exec('PRAGMA foreign_keys = ON;');

  db.exec(`
    CREATE TABLE IF NOT EXISTS workspaces (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      project_path TEXT NOT NULL,
      env_id TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      owner_id TEXT NOT NULL DEFAULT '',
      owner_account TEXT NOT NULL DEFAULT '',
      driver TEXT NOT NULL,
      state TEXT NOT NULL,
      recipe_source TEXT NOT NULL DEFAULT 'default',
      fingerprint TEXT NOT NULL DEFAULT '',
      image_tag TEXT NOT NULL DEFAULT '',
      spec_json TEXT NOT NULL DEFAULT '{}',
      worktree_path TEXT NOT NULL DEFAULT '',
      container_id TEXT,
      container_name TEXT,
      branch TEXT NOT NULL DEFAULT '',
      base_commit TEXT,
      head_commit TEXT,
      forked_from_id TEXT,
      forked_from_commit TEXT,
      forwarded_ports_json TEXT NOT NULL DEFAULT '[]',
      resources_json TEXT NOT NULL DEFAULT '{}',
      idle_timeout_minutes INTEGER NOT NULL DEFAULT ${DEFAULT_IDLE_TIMEOUT_MINUTES},
      error_text TEXT,
      diagnostics_json TEXT NOT NULL DEFAULT '{}',
      logs_text TEXT NOT NULL DEFAULT '',
      meta_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_active_at TEXT NOT NULL,
      slept_at TEXT,
      destroyed_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_ws_project ON workspaces(project_id, state);
    CREATE INDEX IF NOT EXISTS idx_ws_owner ON workspaces(owner_id, state);
    CREATE INDEX IF NOT EXISTS idx_ws_worktree ON workspaces(worktree_path);

    CREATE TABLE IF NOT EXISTS admin_approvals (
      project_id TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      approved_flags_json TEXT NOT NULL DEFAULT '[]',
      approved_by TEXT NOT NULL DEFAULT '',
      approved_at TEXT NOT NULL,
      PRIMARY KEY (project_id, fingerprint)
    );

    CREATE TABLE IF NOT EXISTS lifecycle_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      from_state TEXT,
      to_state TEXT NOT NULL,
      actor_id TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_ws_events ON lifecycle_events(workspace_id, id DESC);
  `);

  const driverRegistry = new Map();
  driverRegistry.set('docker', createContainerDriver('docker'));
  driverRegistry.set('podman', createContainerDriver('podman'));
  driverRegistry.set('worktree-bwrap', createBwrapDriver());
  if (allowMockDriver || (customDrivers && customDrivers.mock)) {
    driverRegistry.set('mock', createMockDriver());
  }
  if (customDrivers && typeof customDrivers === 'object') {
    for (const [k, drv] of Object.entries(customDrivers)) {
      if (drv) driverRegistry.set(k, drv);
    }
  }

  const workspaceLocks = new Map(); // wsId -> Promise chain
  const activeRunsByWorkspace = new Map(); // wsId -> Set<runId>
  const pathIndex = new Map(); // resolved worktreePath -> workspace summary

  function emit(evt) {
    if (typeof onEvent === 'function') {
      try { onEvent(evt); } catch {}
    }
  }

  function hydrateWorkspace(row) {
    if (!row) return null;
    const spec = safeParseJson(row.spec_json, {});
    const resources = safeParseJson(row.resources_json, { ...DEFAULT_RESOURCES });
    const forwardedPorts = safeParseJson(row.forwarded_ports_json, []);
    const diagnostics = safeParseJson(row.diagnostics_json, {});
    const meta = safeParseJson(row.meta_json, {});
    const activeRuns = activeRunsByWorkspace.has(row.id) ? activeRunsByWorkspace.get(row.id).size : 0;
    return {
      id: row.id,
      projectId: row.project_id,
      projectPath: row.project_path,
      envId: row.env_id,
      name: row.name,
      ownerId: row.owner_id,
      ownerAccount: row.owner_account,
      driver: row.driver,
      state: row.state,
      recipeSource: row.recipe_source,
      fingerprint: row.fingerprint,
      shortFingerprint: row.fingerprint ? row.fingerprint.slice(0, 12) : '',
      imageTag: row.image_tag,
      spec,
      worktreePath: row.worktree_path,
      containerId: row.container_id || null,
      containerName: row.container_name || null,
      branch: row.branch || '',
      baseCommit: row.base_commit || null,
      headCommit: row.head_commit || null,
      forkedFromId: row.forked_from_id || null,
      forkedFromCommit: row.forked_from_commit || null,
      forwardedPorts,
      resources,
      idleTimeoutMinutes: Number(row.idle_timeout_minutes || DEFAULT_IDLE_TIMEOUT_MINUTES),
      errorText: row.error_text || null,
      diagnostics,
      logs: row.logs_text || '',
      meta,
      activeRuns,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      lastActiveAt: row.last_active_at,
      sleptAt: row.slept_at || null,
      destroyedAt: row.destroyed_at || null,
    };
  }

  function toPublicWorkspace(ws) {
    if (!ws) return null;
    const { logs, ...rest } = ws;
    return {
      ...rest,
      hasLogs: Boolean(logs && logs.length > 0),
    };
  }

  function refreshPathIndexEntry(ws) {
    if (!ws || !ws.worktreePath) return;
    const norm = path.resolve(ws.worktreePath);
    if (ws.state === 'destroyed') {
      pathIndex.delete(norm);
    } else {
      pathIndex.set(norm, {
        id: ws.id,
        projectId: ws.projectId,
        projectPath: ws.projectPath,
        ownerId: ws.ownerId,
        ownerAccount: ws.ownerAccount,
        worktreePath: norm,
        state: ws.state,
      });
    }
  }

  function rebuildPathIndex() {
    pathIndex.clear();
    const rows = db.prepare("SELECT * FROM workspaces WHERE state != 'destroyed' AND worktree_path != ''").all();
    for (const r of rows) refreshPathIndexEntry(hydrateWorkspace(r));
  }

  // Boot-time crash recovery: clean up transient states interrupted by a hub restart.
  function recoverAfterRestart() {
    const ts = nowIso();
    const staleCreating = db.prepare("SELECT id, state FROM workspaces WHERE state IN ('creating', 'waking')").all();
    for (const row of staleCreating) {
      const msg = row.state === 'creating'
        ? 'Hub restarted while workspace was being created. Destroy or recreate to recover.'
        : 'Hub restarted while workspace was waking. Wake again to resume.';
      db.prepare('UPDATE workspaces SET state = ?, error_text = ?, updated_at = ? WHERE id = ?')
        .run('error', msg, ts, row.id);
      recordLifecycleEvent(row.id, row.state, 'error', 'system', 'hub-restart-recovery');
    }
    const staleRunning = db.prepare("SELECT id FROM workspaces WHERE state = 'running'").all();
    for (const row of staleRunning) {
      db.prepare('UPDATE workspaces SET state = ?, updated_at = ? WHERE id = ?').run('ready', ts, row.id);
      recordLifecycleEvent(row.id, 'running', 'ready', 'system', 'hub-restart-recovery');
    }
    rebuildPathIndex();
  }

  function recordLifecycleEvent(workspaceId, fromState, toState, actorId = '', reason = '') {
    try {
      db.prepare(
        'INSERT INTO lifecycle_events (workspace_id, from_state, to_state, actor_id, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(workspaceId, fromState || null, toState, String(actorId || ''), String(reason || ''), nowIso());
    } catch {}
  }

  function listLifecycleEvents(workspaceId, limit = 40) {
    return db.prepare(
      'SELECT id, workspace_id, from_state, to_state, actor_id, reason, created_at FROM lifecycle_events WHERE workspace_id = ? ORDER BY id DESC LIMIT ?'
    ).all(workspaceId, Math.max(1, Math.min(200, Number(limit) || 40))).map(r => ({
      id: r.id,
      workspaceId: r.workspace_id,
      fromState: r.from_state || null,
      toState: r.to_state,
      actorId: r.actor_id || '',
      reason: r.reason || '',
      createdAt: r.created_at,
    }));
  }

  async function withWorkspaceLock(wsId, fn) {
    const prev = workspaceLocks.get(wsId) || Promise.resolve();
    let release;
    const next = new Promise(resolve => { release = resolve; });
    const chain = prev.then(() => next);
    workspaceLocks.set(wsId, chain);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (workspaceLocks.get(wsId) === chain) {
        workspaceLocks.delete(wsId);
      }
    }
  }

  function resolveExecCtx(executor, ws = null) {
    const fn = executor
      || (ws && typeof executorForWorkspace === 'function' ? executorForWorkspace(ws) : null)
      || defaultExecutor;
    return {
      async execOp(op, args = [], opts = {}) {
        if (typeof fn !== 'function') {
          throw Object.assign(new Error(`No runtime executor configured for project environment operation "${op}".`), { status: 503, code: 'EXECUTOR_UNAVAILABLE' });
        }
        return fn(op, args, opts);
      },
    };
  }

  function getDriver(name) {
    const d = driverRegistry.get(name);
    if (!d) {
      throw Object.assign(new Error(`Unknown project environment driver "${name}".`), { status: 400, code: 'UNKNOWN_DRIVER' });
    }
    return d;
  }

  function getWorkspace(id) {
    const row = db.prepare('SELECT * FROM workspaces WHERE id = ?').get(String(id || ''));
    return hydrateWorkspace(row);
  }

  function listWorkspaces({ projectId = null, ownerId = null, includeDestroyed = false } = {}) {
    const where = [];
    const params = [];
    if (!includeDestroyed) where.push("state != 'destroyed'");
    if (projectId) { where.push('project_id = ?'); params.push(String(projectId)); }
    if (ownerId) { where.push('owner_id = ?'); params.push(String(ownerId)); }
    const sql = `SELECT * FROM workspaces ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY updated_at DESC`;
    return db.prepare(sql).all(...params).map(hydrateWorkspace);
  }

  function findWorkspaceByPath(absPath) {
    if (!absPath || !path.isAbsolute(String(absPath))) return null;
    const norm = path.resolve(String(absPath));
    for (const [wt, info] of pathIndex.entries()) {
      if (norm === wt || norm.startsWith(wt + path.sep)) return info;
    }
    return null;
  }

  function transitionState(wsId, toState, { actorId = '', reason = '', patch = {} } = {}) {
    if (!STATE_SET.has(toState)) {
      throw Object.assign(new Error(`Invalid workspace state "${toState}".`), { status: 400 });
    }
    const cur = getWorkspace(wsId);
    if (!cur) throw Object.assign(new Error(`Workspace not found: ${wsId}`), { status: 404 });
    if (cur.state !== toState && !VALID_TRANSITIONS[cur.state].has(toState)) {
      throw Object.assign(
        new Error(`Invalid workspace state transition: ${cur.state} -> ${toState}.`),
        { status: 409, code: 'INVALID_STATE_TRANSITION' }
      );
    }
    const ts = nowIso();
    const fields = {
      state: toState,
      updated_at: ts,
    };
    if ('worktreePath' in patch) fields.worktree_path = String(patch.worktreePath || '');
    if ('containerId' in patch) fields.container_id = patch.containerId || null;
    if ('containerName' in patch) fields.container_name = patch.containerName || null;
    if ('imageTag' in patch) fields.image_tag = String(patch.imageTag || '');
    if ('branch' in patch) fields.branch = String(patch.branch || '');
    if ('baseCommit' in patch) fields.base_commit = patch.baseCommit || null;
    if ('headCommit' in patch) fields.head_commit = patch.headCommit || null;
    if ('forwardedPorts' in patch) fields.forwarded_ports_json = JSON.stringify(patch.forwardedPorts || []);
    if ('errorText' in patch) fields.error_text = patch.errorText || null;
    if ('diagnostics' in patch) fields.diagnostics_json = JSON.stringify(patch.diagnostics || {});
    if ('logs' in patch) fields.logs_text = String(patch.logs || '').slice(-MAX_STORED_LOG_CHARS);
    if ('appendLogs' in patch && patch.appendLogs) {
      fields.logs_text = appendClampedLogs(cur.logs, patch.appendLogs);
    }
    if ('meta' in patch) fields.meta_json = JSON.stringify({ ...(cur.meta || {}), ...(patch.meta || {}) });
    if ('lastActiveAt' in patch) fields.last_active_at = patch.lastActiveAt || ts;
    if (toState === 'ready' || toState === 'running' || toState === 'waking') {
      fields.last_active_at = ts;
      if (toState === 'ready' || toState === 'running') fields.slept_at = null;
    }
    if (toState === 'sleeping') fields.slept_at = ts;
    if (toState === 'destroyed') fields.destroyed_at = ts;

    const cols = Object.keys(fields);
    const sql = `UPDATE workspaces SET ${cols.map(c => `${c} = ?`).join(', ')} WHERE id = ?`;
    db.prepare(sql).run(...cols.map(c => fields[c]), wsId);

    if (cur.state !== toState) {
      recordLifecycleEvent(wsId, cur.state, toState, actorId, reason);
    }
    const updated = getWorkspace(wsId);
    refreshPathIndexEntry(updated);
    emit({
      type: 'project-env',
      action: toState,
      project: updated.projectId,
      workspaceId: updated.id,
      state: updated.state,
    });
    return updated;
  }

  // ---- Admin Privilege Approvals (bound strictly to projectId + fingerprint) ----

  function getApprovedPrivileges(projectId, fingerprint) {
    if (!projectId || !fingerprint) return [];
    const row = db.prepare('SELECT approved_flags_json FROM admin_approvals WHERE project_id = ? AND fingerprint = ?')
      .get(String(projectId), String(fingerprint));
    return row ? safeParseJson(row.approved_flags_json, []) : [];
  }

  function approvePrivileges({ projectId, fingerprint, flags = [], approvedBy = '' }) {
    if (!projectId || !fingerprint) {
      throw Object.assign(new Error('projectId and fingerprint are required to approve privileged options.'), { status: 400 });
    }
    const cleanFlags = [...new Set((Array.isArray(flags) ? flags : []).map(String).filter(Boolean))].sort();
    if (!cleanFlags.length) {
      throw Object.assign(new Error('At least one privilege flag is required.'), { status: 400 });
    }
    const ts = nowIso();
    db.prepare(`
      INSERT INTO admin_approvals (project_id, fingerprint, approved_flags_json, approved_by, approved_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(project_id, fingerprint) DO UPDATE SET
        approved_flags_json = excluded.approved_flags_json,
        approved_by = excluded.approved_by,
        approved_at = excluded.approved_at
    `).run(String(projectId), String(fingerprint), JSON.stringify(cleanFlags), String(approvedBy || ''), ts);
    return { projectId: String(projectId), fingerprint: String(fingerprint), approvedFlags: cleanFlags, approvedBy: String(approvedBy || ''), approvedAt: ts };
  }

  function revokePrivileges({ projectId, fingerprint }) {
    const info = db.prepare('DELETE FROM admin_approvals WHERE project_id = ? AND fingerprint = ?')
      .run(String(projectId || ''), String(fingerprint || ''));
    return { revoked: Number(info.changes || 0) > 0 };
  }

  // ---- Drivers & Project Inspection ----

  const probeCache = new Map();    // cacheKey -> { at, result }
  const probeInflight = new Map(); // cacheKey -> Promise

  async function probeDrivers({ executor = null, cacheKey = null, refresh = false } = {}) {
    const ttl = Number(probeCacheMs) > 0 ? Number(probeCacheMs) : 0;
    const key = cacheKey ? String(cacheKey) : null;
    if (key && ttl > 0 && !refresh) {
      const hit = probeCache.get(key);
      if (hit && (Date.now() - hit.at) < ttl) {
        return { ...hit.result };
      }
      const pending = probeInflight.get(key);
      if (pending) return pending.then(r => ({ ...r }));
    }

    const run = (async () => {
      const ctx = resolveExecCtx(executor);
      let hostProbe = {};
      try {
        hostProbe = await ctx.execOp('projectEnvProbeDrivers', []);
      } catch (err) {
        hostProbe = {
          docker: { available: false, reason: err.message },
          podman: { available: false, reason: err.message },
          'worktree-bwrap': { available: false, reason: err.message },
          nix: { available: false },
        };
      }
      const out = {
        docker: hostProbe.docker || { available: false, reason: 'unavailable' },
        podman: hostProbe.podman || { available: false, reason: 'unavailable' },
        'worktree-bwrap': hostProbe['worktree-bwrap'] || { available: false, reason: 'unavailable' },
        nix: hostProbe.nix || { available: false },
      };
      if (driverRegistry.has('mock')) {
        out.mock = await driverRegistry.get('mock').probe(ctx);
      }
      if (key && ttl > 0) {
        probeCache.set(key, { at: Date.now(), result: out });
      }
      return out;
    })();

    if (key && ttl > 0) {
      probeInflight.set(key, run);
      try {
        return { ...(await run) };
      } finally {
        if (probeInflight.get(key) === run) probeInflight.delete(key);
      }
    }
    return run;
  }

  function selectDriver({ requestedDriver = 'auto', spec, driversStatus }) {
    const req = String(requestedDriver || (spec && spec.driver) || 'auto').toLowerCase();
    const warnings = [];

    if (req !== 'auto') {
      if (!driverRegistry.has(req)) {
        throw Object.assign(new Error(`Driver "${req}" is not enabled on this Hub.`), { status: 400, code: 'UNKNOWN_DRIVER' });
      }
      const st = driversStatus[req];
      if (!st || !st.available) {
        throw Object.assign(
          new Error(`Requested driver "${req}" is unavailable: ${(st && st.reason) || 'not installed or unreachable'}.`),
          { status: 409, code: 'DRIVER_UNAVAILABLE' }
        );
      }
      return { driver: req, warnings };
    }

    const wantsContainer = Boolean(spec && (spec.kind === 'image' || spec.kind === 'dockerfile'));
    if (wantsContainer) {
      if (driversStatus.docker && driversStatus.docker.available) return { driver: 'docker', warnings };
      if (driversStatus.podman && driversStatus.podman.available) return { driver: 'podman', warnings };
      if (allowDriverFallback && driversStatus['worktree-bwrap'] && driversStatus['worktree-bwrap'].available) {
        warnings.push('No container daemon (Docker/Podman) is available; falling back to worktree-bwrap sandbox isolation.');
        return { driver: 'worktree-bwrap', warnings };
      }
      if (allowMockDriver && driversStatus.mock && driversStatus.mock.available) {
        warnings.push('Using mock driver (test mode).');
        return { driver: 'mock', warnings };
      }
      throw Object.assign(
        new Error('Container recipe requires Docker or Podman, and no fallback sandbox driver is available on this host.'),
        { status: 409, code: 'NO_DRIVER_AVAILABLE' }
      );
    }

    if (driversStatus['worktree-bwrap'] && driversStatus['worktree-bwrap'].available) {
      return { driver: 'worktree-bwrap', warnings };
    }
    if (driversStatus.docker && driversStatus.docker.available) return { driver: 'docker', warnings };
    if (driversStatus.podman && driversStatus.podman.available) return { driver: 'podman', warnings };
    if (allowMockDriver && driversStatus.mock && driversStatus.mock.available) return { driver: 'mock', warnings };

    throw Object.assign(
      new Error('No environment runtime driver (worktree-bwrap, docker, or podman) is available on this host.'),
      { status: 409, code: 'NO_DRIVER_AVAILABLE' }
    );
  }

  async function inspectProject({ projectId = '', projectPath, executor = null, filesOverride = null, cacheKey = null, refresh = false } = {}) {
    const ctx = resolveExecCtx(executor);
    let scanned;
    if (filesOverride && typeof filesOverride === 'object') {
      scanned = { projectPath: projectPath || '', files: filesOverride, git: { isGit: false } };
    } else {
      scanned = await ctx.execOp('projectEnvReadRecipes', [{ projectPath }]);
    }
    const effectiveProjectId = String(projectId || (scanned.projectPath ? path.basename(scanned.projectPath) : 'project')).trim();

    // First pass computes deterministic fingerprint; second pass checks admin privilege approvals for that exact fingerprint.
    const initial = discoverProjectEnvFromFiles(scanned.files || {}, {
      projectId: effectiveProjectId,
      projectPath: scanned.projectPath || projectPath || '',
    });
    const approvedFlags = getApprovedPrivileges(effectiveProjectId, initial.fingerprint);
    const discovery = approvedFlags.length
      ? discoverProjectEnvFromFiles(scanned.files || {}, {
          projectId: effectiveProjectId,
          projectPath: scanned.projectPath || projectPath || '',
          approvedFlags,
        })
      : initial;

    const driversStatus = await probeDrivers({ executor, cacheKey, refresh });
    let recommendedDriver = null;
    const driverWarnings = [];
    if (discovery.valid) {
      try {
        const picked = selectDriver({ requestedDriver: 'auto', spec: discovery.spec, driversStatus });
        recommendedDriver = picked.driver;
        driverWarnings.push(...picked.warnings);
      } catch (e) {
        driverWarnings.push(e.message);
      }
    }

    const secretsStatus = vault
      ? vault.statusForRequired(effectiveProjectId, (discovery.spec && discovery.spec.requiredSecrets) || [])
      : { configured: [], required: [], missing: (discovery.spec && discovery.spec.requiredSecrets) || [] };

    return {
      projectId: effectiveProjectId,
      projectPath: scanned.projectPath || projectPath || '',
      git: scanned.git || { isGit: false },
      ...discovery,
      warnings: [...(discovery.warnings || []), ...driverWarnings],
      recommendedDriver,
      drivers: driversStatus,
      secrets: secretsStatus,
      workspaces: listWorkspaces({ projectId: effectiveProjectId }).map(toPublicWorkspace),
    };
  }

  // ---- Workspace Lifecycle Operations ----

  async function createWorkspace({
    projectId = '',
    projectPath,
    name = '',
    ownerId = '',
    ownerAccount = '',
    driver = 'auto',
    baseCommit = null,
    forkedFromId = null,
    forkedFromCommit = null,
    executor = null,
    filesOverride = null,
    setupTimeoutMs = undefined,
    idleTimeoutMinutes = undefined,
  } = {}) {
    if (!projectPath) {
      throw Object.assign(new Error('projectPath is required to create a project environment workspace.'), { status: 400 });
    }

    const inspection = await inspectProject({ projectId, projectPath, executor, filesOverride });
    if (!inspection.valid) {
      throw Object.assign(
        new Error(`Invalid project environment specification: ${inspection.errors.join(' ')}`),
        {
          status: 400,
          code: inspection.privilegeRequest && !inspection.privilegeRequest.approved ? 'PRIVILEGE_APPROVAL_REQUIRED' : 'INVALID_ENV_SPEC',
          errors: inspection.errors,
          privilegeRequest: inspection.privilegeRequest,
        }
      );
    }

    const { driver: chosenDriver, warnings: driverWarnings } = selectDriver({
      requestedDriver: driver,
      spec: inspection.spec,
      driversStatus: inspection.drivers,
    });
    const drv = getDriver(chosenDriver);

    const wsId = makeWorkspaceId();
    const ts = nowIso();
    const effectiveIdle = idleTimeoutMinutes != null && Number.isFinite(Number(idleTimeoutMinutes)) && Number(idleTimeoutMinutes) >= 1
      ? Math.min(1440, Math.round(Number(idleTimeoutMinutes)))
      : (inspection.spec.idleTimeoutMinutes || DEFAULT_IDLE_TIMEOUT_MINUTES);
    const displayName = String(name || `${inspection.projectId}-${wsId.slice(-4)}`).trim().slice(0, 80);

    db.prepare(`
      INSERT INTO workspaces (
        id, project_id, project_path, env_id, name, owner_id, owner_account,
        driver, state, recipe_source, fingerprint, image_tag, spec_json,
        worktree_path, branch, base_commit, head_commit, forked_from_id, forked_from_commit,
        forwarded_ports_json, resources_json, idle_timeout_minutes, diagnostics_json,
        logs_text, meta_json, created_at, updated_at, last_active_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', ?, ?, ?, ?, '[]', ?, ?, ?, '', '{}', ?, ?, ?)
    `).run(
      wsId,
      inspection.projectId,
      inspection.projectPath,
      inspection.envId,
      displayName,
      String(ownerId || ''),
      String(ownerAccount || ''),
      chosenDriver,
      'creating',
      inspection.source,
      inspection.fingerprint,
      inspection.imageTag,
      JSON.stringify(inspection.spec),
      baseCommit || (inspection.git && inspection.git.headCommit) || null,
      baseCommit || (inspection.git && inspection.git.headCommit) || null,
      forkedFromId || null,
      forkedFromCommit || null,
      JSON.stringify(inspection.spec.resources || DEFAULT_RESOURCES),
      effectiveIdle,
      JSON.stringify({ warnings: [...(inspection.warnings || []), ...driverWarnings] }),
      ts,
      ts,
      ts
    );
    recordLifecycleEvent(wsId, null, 'creating', ownerId, forkedFromId ? `fork:${forkedFromId}` : 'create');

    const ctx = resolveExecCtx(executor, getWorkspace(wsId));
    const resolvedSecrets = vault
      ? vault.resolveForRuntime(inspection.projectId, inspection.spec.requiredSecrets || [])
      : { secrets: {}, missingRequired: [] };
    const approvedPrivileges = getApprovedPrivileges(inspection.projectId, inspection.fingerprint);

    return withWorkspaceLock(wsId, async () => {
      try {
        const res = await drv.create(ctx, {
          workspaceId: wsId,
          projectId: inspection.projectId,
          projectPath: inspection.projectPath,
          spec: inspection.spec,
          fingerprint: inspection.fingerprint,
          imageTag: inspection.imageTag,
          baseCommit: baseCommit || null,
          secrets: resolvedSecrets.secrets,
          approvedPrivileges,
          setupTimeoutMs,
        });

        const updated = transitionState(wsId, 'ready', {
          actorId: ownerId,
          reason: 'provisioned',
          patch: {
            worktreePath: res.worktreePath,
            containerId: res.containerId || null,
            containerName: res.containerName || null,
            imageTag: res.imageTag || inspection.imageTag,
            branch: res.branch || '',
            baseCommit: res.baseCommit || baseCommit || null,
            headCommit: res.headCommit || baseCommit || null,
            forwardedPorts: res.forwardedPorts || [],
            logs: res.logs || '',
            errorText: null,
            diagnostics: {
              warnings: [...(inspection.warnings || []), ...driverWarnings],
              missingSecrets: resolvedSecrets.missingRequired,
              checkoutKind: res.checkoutKind || chosenDriver,
            },
            meta: {
              baseDir: res.baseDir || null,
              cacheDir: res.cacheDir || null,
              tmpDir: res.tmpDir || null,
              repoRoot: res.repoRoot || inspection.projectPath,
            },
          },
        });
        return updated;
      } catch (err) {
        const secretValues = Object.values((resolvedSecrets && resolvedSecrets.secrets) || {});
        const errMsg = redactSecrets((err && err.message) || String(err), secretValues);
        const failLogs = redactSecrets((err && err.logs) || errMsg, secretValues);
        transitionState(wsId, 'error', {
          actorId: ownerId,
          reason: 'create-failed',
          patch: {
            errorText: errMsg,
            appendLogs: failLogs,
            diagnostics: {
              code: (err && err.code) || 'CREATE_FAILED',
              warnings: [...(inspection.warnings || []), ...driverWarnings],
            },
          },
        });
        if (err && typeof err.message === 'string' && secretValues.length) {
          err.message = errMsg;
          if (typeof err.logs === 'string') err.logs = failLogs;
        }
        throw err;
      }
    });
  }

  async function sleepWorkspace(wsId, { actorId = '', reason = 'manual', executor = null, force = false } = {}) {
    return withWorkspaceLock(wsId, async () => {
      const ws = getWorkspace(wsId);
      if (!ws) throw Object.assign(new Error(`Workspace not found: ${wsId}`), { status: 404 });
      if (ws.state === 'sleeping') return ws;
      if (ws.state === 'destroyed') {
        throw Object.assign(new Error('Cannot sleep a destroyed workspace.'), { status: 409 });
      }
      if (force) {
        activeRunsByWorkspace.delete(wsId);
      } else if (ws.state === 'running' || (activeRunsByWorkspace.get(wsId)?.size || 0) > 0) {
        throw Object.assign(new Error('Workspace has an active run in progress; wait or stop the run before sleeping.'), { status: 409, code: 'WORKSPACE_BUSY' });
      }
      const drv = getDriver(ws.driver);
      const ctx = resolveExecCtx(executor, ws);
      const res = await drv.sleep(ctx, ws);
      return transitionState(wsId, 'sleeping', {
        actorId,
        reason,
        patch: {
          headCommit: (res && res.headCommit) || ws.headCommit,
          appendLogs: `[lifecycle] slept (${reason})${res && res.dirty ? ' · uncommitted changes preserved on disk' : ''}`,
        },
      });
    });
  }

  async function wakeWorkspace(wsId, { actorId = '', reason = 'manual', executor = null } = {}) {
    return withWorkspaceLock(wsId, async () => {
      const ws = getWorkspace(wsId);
      if (!ws) throw Object.assign(new Error(`Workspace not found: ${wsId}`), { status: 404 });
      if (ws.state === 'ready' || ws.state === 'running') {
        return touchWorkspace(wsId);
      }
      if (ws.state === 'destroyed') {
        throw Object.assign(new Error('Workspace has been destroyed and cannot be woken.'), { status: 409, code: 'WORKSPACE_DESTROYED' });
      }
      const drv = getDriver(ws.driver);
      const ctx = resolveExecCtx(executor, ws);
      transitionState(wsId, 'waking', { actorId, reason });
      let wakeSecretValues = [];
      try {
        const resolvedSecrets = vault
          ? vault.resolveForRuntime(ws.projectId, (ws.spec && ws.spec.requiredSecrets) || [])
          : { secrets: {}, missingRequired: [] };
        wakeSecretValues = Object.values((resolvedSecrets && resolvedSecrets.secrets) || {});
        const res = await drv.wake(ctx, ws, { secrets: resolvedSecrets.secrets });
        return transitionState(wsId, 'ready', {
          actorId,
          reason: 'woke',
          patch: {
            errorText: null,
            headCommit: (res && res.headCommit) || ws.headCommit,
            appendLogs: `[lifecycle] woke (${reason})`,
          },
        });
      } catch (err) {
        const errMsg = redactSecrets((err && err.message) || String(err), wakeSecretValues);
        transitionState(wsId, 'error', {
          actorId,
          reason: 'wake-failed',
          patch: {
            errorText: errMsg,
            appendLogs: `[lifecycle error] wake failed: ${errMsg}`,
          },
        });
        if (err && typeof err.message === 'string' && wakeSecretValues.length) {
          err.message = errMsg;
        }
        throw err;
      }
    });
  }

  function touchWorkspace(wsId) {
    const ts = nowIso();
    db.prepare('UPDATE workspaces SET last_active_at = ?, updated_at = ? WHERE id = ?').run(ts, ts, wsId);
    return getWorkspace(wsId);
  }

  async function ensureWorkspaceReady(wsId, { actorId = '', reason = 'auto-wake', executor = null } = {}) {
    const ws = getWorkspace(wsId);
    if (!ws) throw Object.assign(new Error(`Workspace not found: ${wsId}`), { status: 404 });
    if (ws.state === 'destroyed') {
      throw Object.assign(new Error('Workspace has been destroyed.'), { status: 409, code: 'WORKSPACE_DESTROYED' });
    }
    if (ws.state === 'ready' || ws.state === 'running') {
      return touchWorkspace(wsId);
    }
    if (ws.state === 'creating' || ws.state === 'waking') {
      // Wait for in-flight provision/wake lock, then re-read state
      await withWorkspaceLock(wsId, async () => {});
      const after = getWorkspace(wsId);
      if (after && (after.state === 'ready' || after.state === 'running')) return touchWorkspace(wsId);
      if (after && after.state === 'error') {
        throw Object.assign(new Error(after.errorText || 'Workspace failed to become ready.'), { status: 500 });
      }
    }
    return wakeWorkspace(wsId, { actorId, reason, executor });
  }

  function markWorkspaceRunning(wsId, runId) {
    if (!wsId || !runId) return null;
    let set = activeRunsByWorkspace.get(wsId);
    if (!set) { set = new Set(); activeRunsByWorkspace.set(wsId, set); }
    set.add(String(runId));
    const ws = getWorkspace(wsId);
    if (!ws) return null;
    if (ws.state === 'ready') {
      return transitionState(wsId, 'running', { reason: `run:${runId}` });
    }
    return touchWorkspace(wsId);
  }

  function markWorkspaceIdle(wsId, runId, { force = false } = {}) {
    if (!wsId) return null;
    const set = activeRunsByWorkspace.get(wsId);
    if (force) {
      activeRunsByWorkspace.delete(wsId);
    } else if (set && runId) {
      set.delete(String(runId));
      if (set.size === 0) activeRunsByWorkspace.delete(wsId);
    }
    const ws = getWorkspace(wsId);
    if (!ws) return null;
    if (ws.state === 'running' && (!activeRunsByWorkspace.has(wsId) || activeRunsByWorkspace.get(wsId).size === 0)) {
      return transitionState(wsId, 'ready', { reason: `run-done:${runId || ''}` });
    }
    return touchWorkspace(wsId);
  }

  function getRuntimeEnvForWorkspace(ws) {
    if (!ws) return {};
    const specEnv = (ws.spec && ws.spec.env) || {};
    const resolved = vault
      ? vault.resolveForRuntime(ws.projectId, (ws.spec && ws.spec.requiredSecrets) || [])
      : { secrets: {} };
    return { ...specEnv, ...resolved.secrets };
  }

  async function execInWorkspace(wsId, { command, timeoutMs = 120000, readOnly = false, actorId = '', executor = null } = {}) {
    const ready = await ensureWorkspaceReady(wsId, { actorId, reason: 'exec', executor });
    const drv = getDriver(ready.driver);
    const ctx = resolveExecCtx(executor, ready);
    const resolvedSecrets = vault
      ? vault.resolveForRuntime(ready.projectId, (ready.spec && ready.spec.requiredSecrets) || [])
      : { secrets: {} };
    const runTag = 'exec_' + crypto.randomBytes(4).toString('hex');
    markWorkspaceRunning(wsId, runTag);
    try {
      const res = await drv.exec(ctx, ready, {
        command,
        timeoutMs,
        readOnly,
        secrets: resolvedSecrets.secrets,
      });
      const secretValues = Object.values(resolvedSecrets.secrets || {});
      return {
        ...res,
        stdout: redactSecrets(res.stdout || '', secretValues),
        stderr: redactSecrets(res.stderr || '', secretValues),
      };
    } finally {
      markWorkspaceIdle(wsId, runTag);
    }
  }

  // Handoff & Forking: non-destructively snapshot `sourceId` (capturing any
  // uncommitted edits into an anchored commit without altering the source
  // workspace's working tree) and launch an identical clean workspace from it.
  async function forkWorkspace(sourceId, {
    ownerId = '',
    ownerAccount = '',
    name = '',
    driver = null,
    executor = null,
    sourceExecutor = null,
    filesOverride = null,
  } = {}) {
    const source = getWorkspace(sourceId);
    if (!source) throw Object.assign(new Error(`Source workspace not found: ${sourceId}`), { status: 404 });
    if (source.state === 'destroyed') {
      throw Object.assign(new Error('Cannot fork a destroyed workspace.'), { status: 409 });
    }

    const snap = await withWorkspaceLock(sourceId, async () => {
      const drv = getDriver(source.driver);
      const srcCtx = resolveExecCtx(sourceExecutor || executor, source);
      if (typeof drv.snapshot === 'function') {
        return drv.snapshot(srcCtx, source, { label: `fork-for-${ownerId || 'teammate'}` });
      }
      return { isGit: Boolean(source.headCommit), commit: source.headCommit, branch: source.branch, dirty: false };
    });

    const forkName = String(name || `${source.name || source.projectId}-fork`).trim().slice(0, 80);
    const created = await createWorkspace({
      projectId: source.projectId,
      projectPath: (snap && snap.repoRoot) || source.projectPath,
      name: forkName,
      ownerId: ownerId || source.ownerId,
      ownerAccount: ownerAccount || source.ownerAccount,
      driver: driver || source.driver,
      baseCommit: (snap && snap.commit) || source.headCommit || source.baseCommit,
      forkedFromId: source.id,
      forkedFromCommit: (snap && snap.commit) || source.headCommit || null,
      executor: executor || sourceExecutor,
      filesOverride,
    });

    return {
      workspace: created,
      snapshot: snap,
    };
  }

  async function destroyWorkspace(wsId, { actorId = '', reason = 'manual', executor = null } = {}) {
    return withWorkspaceLock(wsId, async () => {
      const ws = getWorkspace(wsId);
      if (!ws) throw Object.assign(new Error(`Workspace not found: ${wsId}`), { status: 404 });
      if (ws.state === 'destroyed') return ws;
      const drv = getDriver(ws.driver);
      const ctx = resolveExecCtx(executor, ws);
      try {
        await drv.destroy(ctx, ws);
      } catch (err) {
        log(`[project-env] destroy warning for ${wsId}: ${err && err.message}`);
      }
      activeRunsByWorkspace.delete(wsId);
      return transitionState(wsId, 'destroyed', {
        actorId,
        reason,
        patch: {
          appendLogs: `[lifecycle] destroyed (${reason})`,
        },
      });
    });
  }

  async function getWorkspaceLogs(wsId, { tail = 200, executor = null } = {}) {
    const ws = getWorkspace(wsId);
    if (!ws) throw Object.assign(new Error(`Workspace not found: ${wsId}`), { status: 404 });
    const drv = getDriver(ws.driver);
    const ctx = resolveExecCtx(executor, ws);
    const secretValues = vault
      ? Object.values(vault.resolveForRuntime(ws.projectId).secrets || {})
      : [];
    let logsText = ws.logs || '';
    if (typeof drv.logs === 'function' && ws.state !== 'destroyed') {
      try {
        const res = await drv.logs(ctx, ws, { tail, secretValues });
        if (res && typeof res.logs === 'string' && res.logs.length >= logsText.length) {
          logsText = res.logs;
        }
      } catch {}
    }
    return {
      workspaceId: ws.id,
      state: ws.state,
      logs: redactSecrets(logsText, secretValues),
      events: listLifecycleEvents(ws.id, 50),
    };
  }

  // ---- Auto-Sleep Idle Reaper ----

  async function reapIdleWorkspaces({ nowMs = Date.now(), executor = null } = {}) {
    const candidates = db.prepare("SELECT * FROM workspaces WHERE state = 'ready' AND idle_timeout_minutes > 0").all()
      .map(hydrateWorkspace);
    const slept = [];
    for (const ws of candidates) {
      if (activeRunsByWorkspace.has(ws.id) && activeRunsByWorkspace.get(ws.id).size > 0) continue;
      const lastMs = Date.parse(ws.lastActiveAt || ws.updatedAt || ws.createdAt) || 0;
      const idleMs = nowMs - lastMs;
      const limitMs = ws.idleTimeoutMinutes * 60 * 1000;
      if (idleMs >= limitMs) {
        try {
          const updated = await sleepWorkspace(ws.id, {
            actorId: 'idle-reaper',
            reason: `idle-timeout (${ws.idleTimeoutMinutes}m)`,
            executor,
          });
          slept.push(updated.id);
        } catch (err) {
          log(`[project-env] idle sleep failed for ${ws.id}: ${err && err.message}`);
        }
      }
    }
    return { checked: candidates.length, slept };
  }

  async function reconcileOrphans({ executor = null } = {}) {
    const ctx = resolveExecCtx(executor);
    const cleaned = [];
    for (const eng of ['docker', 'podman']) {
      let managed = [];
      try {
        managed = await ctx.execOp('projectEnvContainerListManaged', [{ driver: eng }]);
      } catch {
        continue;
      }
      for (const c of Array.isArray(managed) ? managed : []) {
        const ws = c.workspaceId ? getWorkspace(c.workspaceId) : null;
        if (!ws || ws.state === 'destroyed') {
          try {
            await ctx.execOp('projectEnvContainerDestroy', [{
              driver: eng,
              containerName: c.name,
              workspaceId: c.workspaceId || '',
            }]);
            cleaned.push({ driver: eng, containerName: c.name, workspaceId: c.workspaceId || null });
          } catch {}
        }
      }
    }
    return { cleaned };
  }

  // ---- Unified Execution Target Resolution (v2 integration) ----

  async function resolveExecutionTargetForRun({
    executionTarget,
    projectId = '',
    projectPath = '',
    ownerId = '',
    ownerAccount = '',
    isAdmin = false,
    executor = null,
    autoCreate = true,
  } = {}) {
    const target = normalizeExecutionTarget(executionTarget, { strict: true });
    if (target.kind !== 'project-env') {
      return { executionTarget: target, workspace: null, cwd: null, runtimeEnv: {} };
    }

    let ws = null;
    if (target.workspaceId) {
      const existingWs = getWorkspace(target.workspaceId);
      if (!existingWs) {
        throw Object.assign(new Error(`Workspace not found: ${target.workspaceId}`), { status: 404, code: 'WORKSPACE_NOT_FOUND' });
      }
      if (!isAdmin && existingWs.ownerId && ownerId && existingWs.ownerId !== ownerId) {
        throw Object.assign(
          new Error('You cannot attach to another person’s project environment workspace; fork it instead.'),
          { status: 403, code: 'WORKSPACE_FORBIDDEN' }
        );
      }
      ws = await ensureWorkspaceReady(target.workspaceId, {
        actorId: ownerId,
        reason: 'conversation-run',
        executor,
      });
    } else {
      const effPath = target.projectPath || projectPath || '';
      const effProj = projectId || (effPath ? path.basename(effPath) : '');
      // Reuse an existing non-destroyed workspace owned by this person for this project (preferring ready, then sleeping)
      const existing = listWorkspaces({ projectId: effProj, ownerId })
        .filter(w => (!target.envId || w.envId === target.envId) && ['ready', 'running', 'sleeping', 'stopped'].includes(w.state));
      const preferred = existing.find(w => w.state === 'ready' || w.state === 'running') || existing[0] || null;
      if (preferred) {
        ws = await ensureWorkspaceReady(preferred.id, {
          actorId: ownerId,
          reason: 'conversation-run',
          executor,
        });
      } else if (autoCreate && effPath) {
        ws = await createWorkspace({
          projectId: effProj,
          projectPath: effPath,
          ownerId,
          ownerAccount,
          executor,
        });
      } else {
        throw Object.assign(
          new Error('No project environment workspace available; provide workspaceId or projectPath.'),
          { status: 400, code: 'WORKSPACE_REQUIRED' }
        );
      }
    }

    return {
      workspace: ws,
      cwd: ws.worktreePath,
      runtimeEnv: getRuntimeEnvForWorkspace(ws),
      executionTarget: {
        kind: 'project-env',
        envId: ws.envId,
        workspaceId: ws.id,
        projectPath: ws.projectPath,
      },
    };
  }

  recoverAfterRestart();

  let reaperTimer = null;
  if (Number(idleReaperMs) > 0) {
    reaperTimer = setInterval(() => {
      reapIdleWorkspaces().catch(() => {});
    }, Math.max(50, Number(idleReaperMs)));
    if (reaperTimer.unref) reaperTimer.unref();
  }

  function close() {
    if (reaperTimer) {
      clearInterval(reaperTimer);
      reaperTimer = null;
    }
    probeCache.clear();
    probeInflight.clear();
    try { if (dbPath !== ':memory:') db.exec('PRAGMA wal_checkpoint(PASSIVE)'); } catch {}
    try { db.close(); } catch {}
  }

  return {
    db,
    vault,
    driverRegistry,
    probeDrivers,
    inspectProject,
    createWorkspace,
    getWorkspace,
    toPublicWorkspace,
    listWorkspaces,
    findWorkspaceByPath,
    sleepWorkspace,
    wakeWorkspace,
    ensureWorkspaceReady,
    touchWorkspace,
    markWorkspaceRunning,
    markWorkspaceIdle,
    getRuntimeEnvForWorkspace,
    execInWorkspace,
    forkWorkspace,
    destroyWorkspace,
    getWorkspaceLogs,
    listLifecycleEvents,
    approvePrivileges,
    revokePrivileges,
    getApprovedPrivileges,
    reapIdleWorkspaces,
    reconcileOrphans,
    resolveExecutionTargetForRun,
    close,
  };
}

module.exports = {
  createProjectEnvManager,
  createMockDriver,
  VALID_TRANSITIONS,
};
