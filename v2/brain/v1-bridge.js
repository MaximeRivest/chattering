'use strict';
// Chattering v2 <-> v1 Server Heart-Transplant Bridge.
//
// Zero direct `fs` or `child_process` touches (100% disk-ratchet clean, design/106):
//   - MasterNotebook SQLite DB lives in the hub's own data directory.
//   - Every person's files, external session scans, and AI CLIs run inside
//     their own isolated `v2/hands/worker.js` spawned behind their own OS
//     account walls via `account-manager.js`'s `createHost`.
//   - Every HTTP route and WebSocket event is authorized per `identity`.

const crypto = require('node:crypto');
const path = require('node:path');
const zlib = require('node:zlib');
const { MasterNotebook, extractNodeImage } = require('./notebook.js');
const { EventBus } = require('./event-bus.js');
const { AgentCoordinator } = require('./coordinator.js');
const { DelegationManager } = require('./delegation-manager.js');
const { GoalManager } = require('./goal-manager.js');
const { ComputeGraphManager } = require('../../compute-graph/manager.js');
const { createStepRibbonManager } = require('./step-ribbon.js');
const { ACCESS_MODES, EFFORT_LEVELS } = require('../protocol/schema.js');
const { normalizeExecutionTarget, isRemoteExecutionTarget } = require('../protocol/hands-transport.js');
const {
  DEFAULT_MEMORY_BUDGET_CHARS,
  clampBudget,
  assembleProjectMemory,
  parseAssembledProjectMemory,
  normalizeProjectMemoryMode,
} = require('../protocol/project-memory.js');

function requestAbortSignal(req, res) {
  const ac = new AbortController();
  const onClose = () => { if (!res.writableEnded) ac.abort(); };
  req.on('aborted', onClose);
  res.on('close', onClose);
  return ac.signal;
}

const MAX_BODY_BYTES = 25 * 1024 * 1024;
const AUTO_SCAN_COOLDOWN_MS = 20 * 1000;
const GZIP_THRESHOLD_BYTES = 2048;

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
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

function sendJson(res, status, data) {
  const json = JSON.stringify(data);
  const acceptEnc = String((res && res.req && res.req.headers && res.req.headers['accept-encoding']) || '');
  if (json.length >= GZIP_THRESHOLD_BYTES && /\bgzip\b/i.test(acceptEnc)) {
    return new Promise(resolve => {
      zlib.gzip(Buffer.from(json, 'utf8'), { level: 4 }, (err, gz) => {
        if (!res.writableEnded) {
          if (err) {
            res.writeHead(status, {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'no-store',
              'X-Content-Type-Options': 'nosniff',
            });
            res.end(json);
          } else {
            res.writeHead(status, {
              'Content-Type': 'application/json; charset=utf-8',
              'Content-Encoding': 'gzip',
              'Vary': 'Accept-Encoding',
              'Cache-Control': 'no-store',
              'X-Content-Type-Options': 'nosniff',
            });
            res.end(gz);
          }
        }
        resolve();
      });
    });
  }
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(json);
}

// Wrap `account-manager.js`'s `createHost` into the exact HandsClient interface
// expected by `AgentCoordinator`.
function createAccountHandsAdapter({ walls, appDir, nodePath, createHost, log }) {
  const runListeners = new Map(); // runId -> { onEvent, onDone, onError }

  const host = createHost(walls, {
    appDir,
    script: path.join('v2', 'hands', 'worker.js'),
    nodePath,
    log,
    idleMs: 20 * 60 * 1000,
    callMs: 90 * 1000,
    isBusy: () => runListeners.size > 0,
    onEvent: msg => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'run_event') {
        const l = runListeners.get(msg.runId);
        if (l && l.onEvent) l.onEvent(msg.event);
      } else if (msg.type === 'run_done') {
        const l = runListeners.get(msg.runId);
        runListeners.delete(msg.runId);
        if (l && l.onDone) l.onDone(msg.outcome);
      } else if (msg.type === 'run_error') {
        const l = runListeners.get(msg.runId);
        runListeners.delete(msg.runId);
        const err = Object.assign(new Error((msg.error && msg.error.message) || 'Run failed'), {
          code: msg.error && msg.error.code,
          status: (msg.error && msg.error.status) || 500,
        });
        if (l && l.onError) l.onError(err);
      }
    },
    onExit: err => {
      for (const [runId, l] of runListeners) {
        runListeners.delete(runId);
        if (l && l.onError) l.onError(err);
      }
    },
  });

  return {
    async call(op, args = [], timeoutMs = null) {
      const list = Array.isArray(args) ? args : [args];
      if (timeoutMs != null && Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 && typeof host.callWithTimeout === 'function') {
        return host.callWithTimeout(Number(timeoutMs), op, ...list);
      }
      return host.call(op, ...list);
    },
    async startRun(spec, handlers) {
      runListeners.set(spec.runId, handlers);
      try {
        return await host.call('runStart', spec);
      } catch (e) {
        runListeners.delete(spec.runId);
        throw e;
      }
    },
    abortRun(runId) {
      return host.call('runAbort', runId).catch(() => ({ ok: false }));
    },
    respondApproval(runId, nativeRequestId, choiceId, extra = {}) {
      return host.call('runRespondApproval', runId, nativeRequestId, choiceId, extra);
    },
    steerRun(runId, promptText, images = []) {
      return host.call('runSteer', runId, promptText, images).catch(() => ({ ok: false }));
    },
    close() {
      host.stop();
    },
  };
}

function createV2Bridge({
  dbPath,
  appDir,
  nodePath = () => process.execPath,
  createHost,
  principalFor,
  localAgentEnv = principal => ({ ...process.env, ...(principal && principal.env) }),
  isOwnerTier = () => true,
  isGuestUser = () => false,
  canAccessConversation = null,
  assertPathAccess = null,
  assertEditableFile = null,
  assertWithinBudget = null,
  getAttachedContextParts = null,
  resolveAccountForOwnerId = null,
  onConversationRenamed = null,
  onConversationProjectChanged = null,
  resolvePiSessionDir = null,
  listSharedProjects = null,
  loadSharedProjectMemory = null,
  resolveWorkspaceContext = null,
  createRepoWorktree = null,
  resolveProjectName = null,
  listPromptModes = () => [],
  getPlanLimits = null,
  observePlanUsage = null,
  observePlanEvent = null,
  runAiProgram = null,
  getStepRibbonConfig = () => ({ on: false, model: null, modelLabel: '', thinking: 'low', health: null }),
  getDelegationFavorites = () => [],
  resolveV1Session = null,
  parseV1CachedSession = null,
  startLiveTerminalForV2 = null,
  onConversationSynced = null,
  onConversationDeleted = null,
  onRunStateChange = null,
  projectEnvManager = null,
  remoteHandsRegistry = null,
  prepareRunEnv = null,
  releaseRunEnv = null,
  defaultWorkspaceFor = null,
  resolveUser = null,
  watchHooks = null,
  log = () => {},
}) {
  const notebook = new MasterNotebook(dbPath);
  notebook.recoverInterruptedRuns();
  if (typeof resolveAccountForOwnerId === 'function') {
    try { notebook.repairEmptyOwnerAccounts(resolveAccountForOwnerId); } catch {}
  }

  const pools = new Map(); // poolKey -> { walls, hands, coordinator, lastScanAt, scanning }
  const looseDirs = new Map(); // convId -> isolated loose directory path
  const toolExplainCache = new Map(); // sha256(convId|callId|cmd) -> { summary, details, sideEffects }
  const stepRibbon = createStepRibbonManager({
    notebook,
    runAiProgram,
    getConfig: getStepRibbonConfig,
    assertWithinBudget,
    log,
  });
  let ownedNativeCache = null;
  let ownedNativeRevision = 0;

  function invalidateOwnedNativeCache() {
    ownedNativeCache = null;
    ownedNativeRevision++;
  }

  function getOwnedNativeCache() {
    if (!ownedNativeCache) ownedNativeCache = notebook.getOwnedNativePathMap();
    return ownedNativeCache;
  }

  function notifySynced(convId) {
    invalidateOwnedNativeCache();
    if (typeof onConversationSynced === 'function' && convId) {
      try {
        const snap = notebook.getConversationSnapshot(convId);
        if (snap) {
          snap.nativePaths = notebook.listNativePathsForConversation(convId);
          onConversationSynced(convId, snap);
        }
      } catch {}
    }
  }

  function notifyDeleted(convId) {
    invalidateOwnedNativeCache();
    if (watchHooks && typeof watchHooks.onDeleted === 'function' && convId) {
      try { watchHooks.onDeleted('v2:' + convId); } catch {}
    }
    if (typeof onConversationDeleted === 'function' && convId) {
      try { onConversationDeleted(convId); } catch {}
    }
  }

  function safeResolvedUser(userId, fallback = null) {
    const id = String(userId || '').trim();
    if (!id) return null;
    let rec = null;
    if (typeof resolveUser === 'function') {
      try { rec = resolveUser(id); } catch {}
    }
    if (rec && rec.id) {
      return {
        id: String(rec.id),
        name: String(rec.name || ''),
        ...(rec.glyph ? { glyph: String(rec.glyph) } : {}),
        ...(rec.color ? { color: String(rec.color) } : {}),
        ...(rec.scope ? { scope: String(rec.scope) } : {}),
        ...(rec.avatar && /^[a-f0-9]{64}$/.test(String(rec.avatar)) ? { avatar: String(rec.avatar) } : {}),
      };
    }
    if (fallback && typeof fallback === 'object') {
      return {
        id,
        name: String(fallback.name || ''),
        ...(fallback.glyph ? { glyph: String(fallback.glyph) } : {}),
        ...(fallback.color ? { color: String(fallback.color) } : {}),
        ...(fallback.scope ? { scope: String(fallback.scope) } : {}),
        ...(fallback.avatar && /^[a-f0-9]{64}$/.test(String(fallback.avatar)) ? { avatar: String(fallback.avatar) } : {}),
      };
    }
    return { id, name: '' };
  }

  function publicAuthorOf(identity) {
    if (!identity || !identity.user || !identity.user.id) return null;
    return safeResolvedUser(identity.user.id, {
      name: identity.user.name || '',
      glyph: identity.user.glyph || '',
      color: identity.user.color || '',
      scope: identity.user.scope || 'household',
    });
  }

  function enrichSnapshotAuthors(snap) {
    if (!snap || typeof snap !== 'object') return snap;
    const conv = snap.conversation || null;
    const nodes = Array.isArray(snap.nodes) ? snap.nodes : [];
    const byId = new Map();
    const existing = (conv && conv.meta && Array.isArray(conv.meta.participants))
      ? conv.meta.participants
      : [];
    for (const p of existing) {
      if (!p || !p.id) continue;
      const resolved = safeResolvedUser(p.id, p);
      if (resolved && !byId.has(resolved.id)) byId.set(resolved.id, resolved);
    }
    const enrichedNodes = nodes.map(n => {
      if (!n || n.kind !== 'user' || typeof n.author !== 'string' || !n.author.startsWith('user:')) return n;
      const rawId = n.author.slice(5);
      const existingHit = existing.find(p => p && String(p.id) === rawId) || null;
      const resolved = safeResolvedUser(rawId, existingHit);
      if (resolved) {
        if (!byId.has(resolved.id)) byId.set(resolved.id, resolved);
        return { ...n, authorUser: resolved };
      }
      return n;
    });
    const participants = [...byId.values()];
    const nextConv = conv
      ? { ...conv, meta: { ...(conv.meta && typeof conv.meta === 'object' ? conv.meta : {}), participants } }
      : conv;
    return {
      ...snap,
      conversation: nextConv,
      nodes: enrichedNodes,
      participants,
    };
  }

  function ownerIdOf(identity) {
    if (identity && identity.user && identity.user.id) return String(identity.user.id);
    return 'owner';
  }

  function isOwner(identity) {
    return !!(identity && isOwnerTier(identity));
  }

  function canSeeConversation(identity, conv) {
    if (!conv || !identity) return false;
    if (isOwner(identity)) return true;
    const uid = ownerIdOf(identity);
    if (typeof canAccessConversation === 'function') {
      try { return !!canAccessConversation(identity, conv, 'see'); } catch { return false; }
    }
    if (conv.ownerId === uid) return true;
    return false;
  }

  function canActOnConversation(identity, conv) {
    if (!conv || !identity) return false;
    if (isOwner(identity)) return true;
    const uid = ownerIdOf(identity);
    if (typeof canAccessConversation === 'function') {
      try { return !!canAccessConversation(identity, conv, 'act'); } catch { return false; }
    }
    if (conv.ownerId === uid) return true;
    return false;
  }

  function syncProjectName(cwd = '', projectId = '', conv = null) {
    const key = conv && conv.id ? 'v2:' + conv.id : '';
    if (typeof resolveProjectName === 'function') {
      const named = resolveProjectName(cwd || (conv && conv.cwd) || '', key);
      if (named) return named;
    }
    if (projectId) return projectId;
    if (conv && conv.projectId) return conv.projectId;
    const dir = cwd || (conv && conv.cwd) || '';
    return dir ? path.basename(dir) : '';
  }

  async function resolveProjectFor(identity, { cwd = '', projectId = '', conv = null } = {}) {
    const direct = syncProjectName(cwd, projectId, conv);
    if (direct) return direct;
    if (isGuest(identity) && typeof listSharedProjects === 'function') {
      try {
        const shared = await Promise.resolve(listSharedProjects(identity));
        if (Array.isArray(shared) && shared.length) {
          const first = shared[0];
          return (first && (first.name || first.id)) || '';
        }
      } catch {}
    }
    return '';
  }

  function resolveMode(modeKey) {
    if (!modeKey) return null;
    try {
      const list = listPromptModes() || [];
      return list.find(m => m && (m.key === modeKey || m.id === modeKey)) || null;
    } catch {
      return null;
    }
  }

  function isGuest(identity) {
    if (!identity) return false;
    try { return !!isGuestUser(identity); } catch { return false; }
  }

  function extractAccountName(principal) {
    if (!principal) return '';
    if (principal.walls && principal.walls.kind === 'account' && principal.walls.account && principal.walls.account.name) {
      return String(principal.walls.account.name);
    }
    if (typeof principal.account === 'string' && principal.account) return principal.account;
    if (principal.account && typeof principal.account.name === 'string') return principal.account.name;
    return '';
  }

  function checkWorkspaceAccess(identity, cwd, relPath = '', right = 'see', { requireEditable = false } = {}) {
    if (!cwd || !path.isAbsolute(cwd)) {
      throw Object.assign(new Error('Invalid workspace folder.'), { status: 400 });
    }
    const target = relPath ? path.resolve(cwd, String(relPath)) : path.resolve(cwd);
    if (typeof assertPathAccess === 'function') {
      assertPathAccess(identity, target, right);
    }
    if (requireEditable && typeof assertEditableFile === 'function') {
      assertEditableFile(identity, target);
    }
    return target;
  }

  async function getPool(identity, { project = null } = {}) {
    const uid = ownerIdOf(identity);
    const rawPrincipal = principalFor(identity, { project });
    const resolvedWalls = rawPrincipal && rawPrincipal.walls ? await Promise.resolve(rawPrincipal.walls) : null;
    const principal = rawPrincipal ? { ...rawPrincipal, walls: resolvedWalls } : rawPrincipal;
    const isAccount = !!(principal && principal.walls && principal.walls.kind === 'account');
    const guest = !!(principal && principal.guest) || isGuest(identity);
    const acctName = isAccount ? extractAccountName(principal) : '';
    if (guest && (!principal || !principal.walls)) {
      throw Object.assign(new Error('Guests can only work inside their shared project.'), { status: 403 });
    }
    const poolKey = isAccount
      ? `account:${acctName}`
      : guest
        ? `guest:${uid}:${project || 'default'}`
        : `local:${uid}`;

    let walls;
    if (principal && principal.walls) {
      if (principal.walls.blocked) principal.walls.launch(); // throws clean 503 with reason
      walls = principal.walls;
    } else {
      // principal.env contains identity overrides, not a complete launch
      // environment. Keep the owner's HOME, PATH, XDG and agent configuration.
      // Account/guest workers above still get only their own walls' environment.
      const env = localAgentEnv(principal);
      walls = {
        kind: 'local',
        account: { name: 'local' },
        launch: (file, args) => ({ file, args, env }),
      };
    }

    const existing = pools.get(poolKey);
    const sameSandbox = guest && existing && existing.walls && walls && existing.walls.id && existing.walls.id === walls.id;
    if (existing && (existing.walls === walls || sameSandbox || (!isAccount && !guest && existing.poolKey === poolKey))) {
      existing.latestIdentity = identity;
      existing.latestPrincipal = principal;
      return existing;
    }
    if (existing) existing.hands.close();

    const hands = createAccountHandsAdapter({ walls, appDir, nodePath, createHost, log });
    const entry = {
      poolKey,
      accountName: acctName,
      isGuest: guest,
      walls,
      hands,
      coordinator: null,
      latestIdentity: identity,
      latestPrincipal: principal,
      lastScanAt: 0,
      scanning: null,
    };
    const handsExecutorForEntry = () => (op, args = [], opts = {}) =>
      entry.hands.call(op, args, opts && opts.timeoutMs != null ? opts.timeoutMs : null);
    const coordinator = new AgentCoordinator({
      notebook,
      hands,
      resolveHands: (execTarget, ctx = {}) => {
        if (isRemoteExecutionTarget(execTarget)) {
          if (!remoteHandsRegistry) {
            throw Object.assign(new Error('Remote Hands bridge is not configured on this server.'), { status: 501, code: 'REMOTE_HANDS_UNAVAILABLE' });
          }
          const callerIdentity = (ctx && ctx.identity) || entry.latestIdentity || identity;
          return remoteHandsRegistry.getAuthorizedClient(callerIdentity, execTarget.nodeId).client;
        }
        return hands;
      },
      osAccount: acctName,
      resolveMode,
      resolveDefaultCwd: conv => {
        if (conv && looseDirs.get(conv.id)) return looseDirs.get(conv.id);
        if (typeof defaultWorkspaceFor === 'function') {
          try { return defaultWorkspaceFor(entry.latestIdentity || identity) || ''; } catch {}
        }
        return '';
      },
      prepareExecutionTarget: projectEnvManager
        ? async ({ conv, runId, executionTarget }) => {
            if (!executionTarget || executionTarget.kind !== 'project-env') return null;
            const activeIdentity = entry.latestIdentity || identity;
            const callerOwnerId = ownerIdOf(activeIdentity) || conv.ownerId || '';
            const callerIsAdmin = Boolean(activeIdentity && (activeIdentity.tier === 'owner' || activeIdentity.tier === 'admin' || activeIdentity.tier === 'console'));
            const resolved = await projectEnvManager.resolveExecutionTargetForRun({
              executionTarget,
              projectId: conv.projectId || syncProjectName(conv.cwd, conv.projectId, conv),
              projectPath: (conv.meta && conv.meta.projectPath) || executionTarget.projectPath || conv.cwd || '',
              ownerId: callerOwnerId,
              ownerAccount: entry.accountName,
              isAdmin: callerIsAdmin,
              executor: handsExecutorForEntry(),
            });
            if (resolved && resolved.workspace) {
              const prevTarget = conv.meta && conv.meta.executionTarget;
              const needPersist = conv.cwd !== resolved.cwd
                || !prevTarget
                || prevTarget.workspaceId !== resolved.executionTarget.workspaceId
                || prevTarget.envId !== resolved.executionTarget.envId;
              if (needPersist) {
                notebook.updateConversation(conv.id, {
                  cwd: resolved.cwd,
                  meta: {
                    ...(conv.meta || {}),
                    executionTarget: resolved.executionTarget,
                    projectPath: resolved.workspace.projectPath || (conv.meta && conv.meta.projectPath) || '',
                  },
                });
              }
              projectEnvManager.markWorkspaceRunning(resolved.workspace.id, runId);
              return {
                cwd: resolved.cwd,
                executionTarget: resolved.executionTarget,
                extraEnv: resolved.runtimeEnv || {},
                lease: { workspaceId: resolved.workspace.id },
              };
            }
            return null;
          }
        : null,
      releaseExecutionTarget: projectEnvManager
        ? ({ runId, lease }) => {
            if (lease && lease.workspaceId) {
              projectEnvManager.markWorkspaceIdle(lease.workspaceId, runId);
            }
          }
        : null,
      prepareRunEnv: typeof prepareRunEnv === 'function'
        ? async ctx => prepareRunEnv({
            ...ctx,
            identity: entry.latestIdentity || identity,
            accountName: entry.accountName || '',
            projectId: (ctx.conv && ctx.conv.projectId) || syncProjectName(ctx.conv && ctx.conv.cwd, ctx.conv && ctx.conv.projectId, ctx.conv),
          })
        : null,
      releaseRunEnv: typeof releaseRunEnv === 'function'
        ? ctx => releaseRunEnv(ctx)
        : null,
      resolvePiSessionDir: typeof resolvePiSessionDir === 'function'
        ? cwd => resolvePiSessionDir(entry.latestPrincipal || principal, cwd)
        : null,
      onUsage: info => {
        if (typeof observePlanUsage === 'function') {
          try { observePlanUsage(entry.latestIdentity || identity, info); } catch {}
        }
      },
      onPlanEvent: info => {
        if (typeof observePlanEvent === 'function') {
          try { observePlanEvent(entry.latestIdentity || identity, info); } catch {}
        }
      },
      onConversationSynced: convId => notifySynced(convId),
      onRunStateChange: info => {
        if (typeof onRunStateChange === 'function') {
          try { onRunStateChange(entry.latestIdentity || identity, info); } catch {}
        }
      },
    });
    entry.coordinator = coordinator;
    pools.set(poolKey, entry);
    return entry;
  }

  function parseRequestedExecutionTarget(body, fallbackConv = null) {
    if (body && body.executionTarget !== undefined && body.executionTarget !== null) {
      return normalizeExecutionTarget(body.executionTarget, { strict: true });
    }
    const rawNodeId = body && (body.remoteNodeId || body.remote_node || body.remoteNode || body.nodeId);
    if (rawNodeId && String(rawNodeId).trim()) {
      return normalizeExecutionTarget({
        kind: 'remote-node',
        nodeId: String(rawNodeId).trim(),
        ...(body.cwd ? { cwd: String(body.cwd).trim() } : {}),
      }, { strict: true });
    }
    if (fallbackConv && fallbackConv.meta && fallbackConv.meta.executionTarget) {
      return normalizeExecutionTarget(fallbackConv.meta.executionTarget, { strict: false });
    }
    return { kind: 'local' };
  }

  function authorizeRemoteTarget(identity, execTarget) {
    if (!isRemoteExecutionTarget(execTarget)) return null;
    if (!remoteHandsRegistry) {
      throw Object.assign(new Error('Remote Hands bridge is not configured on this server.'), { status: 501, code: 'REMOTE_HANDS_UNAVAILABLE' });
    }
    return remoteHandsRegistry.getAuthorizedClient(identity, execTarget.nodeId);
  }

  async function ensureRunPrereqs(identity, pool, conv, targets = [], { accessMode = 'full', executionTarget = null } = {}) {
    if (typeof assertWithinBudget === 'function') {
      assertWithinBudget(identity);
    }
    const effectiveTarget = executionTarget !== null && executionTarget !== undefined
      ? normalizeExecutionTarget(executionTarget, { strict: true })
      : normalizeExecutionTarget(conv && conv.meta && conv.meta.executionTarget, { strict: false });
    if (isRemoteExecutionTarget(effectiveTarget)) {
      authorizeRemoteTarget(identity, effectiveTarget);
      if (pool.isGuest) {
        throw Object.assign(new Error('Guests cannot execute on remote compute nodes.'), { status: 403 });
      }
      return;
    }
    if (conv && conv.cwd && path.isAbsolute(conv.cwd)) {
      const right = String(accessMode || '').toLowerCase() === 'look' ? 'see' : 'act';
      checkWorkspaceAccess(identity, conv.cwd, '', right);
    }
    for (const t of targets || []) {
      if (!t || !t.agentId) continue;
      if (pool.isGuest && t.agentId !== 'pi') {
        throw Object.assign(new Error('Guests can only run Pi inside their shared project.'), { status: 403 });
      }
      if (t.agentId !== 'pi' && pool.walls && typeof pool.walls.agentProblem === 'function') {
        const prob = pool.walls.agentProblem(t.agentId);
        if (prob) throw Object.assign(new Error(prob), { status: 409, code: 'AGENT_FOLDER_UNLINKED' });
      }
    }
    if (conv && !conv.cwd && !looseDirs.has(conv.id)) {
      try {
        const dir = await pool.hands.call('ensureLooseDir', [conv.id]);
        if (dir) looseDirs.set(conv.id, dir);
      } catch {}
    }
  }

  const bgNativeSyncInFlight = new Set();
  function triggerBackgroundNativeSync(identity, conv) {
    if (!conv || !conv.id || bgNativeSyncInFlight.has(conv.id)) return;
    bgNativeSyncInFlight.add(conv.id);
    Promise.resolve()
      .then(() => syncNativeForConversation(identity, conv))
      .catch(() => {})
      .finally(() => { bgNativeSyncInFlight.delete(conv.id); });
  }

  async function syncNativeForConversation(identity, conv, { force = false } = {}) {
    if (!conv || !identity) return { added: 0 };
    const proj = syncProjectName(conv.cwd, conv.projectId, conv) || null;
    let pool;
    try { pool = await getPool(identity, { project: proj }); } catch { return { added: 0 }; }
    if (pool.coordinator.isConversationBusy(conv.id)) return { added: 0 };

    let harness = null;
    let sourcePath = null;
    let accountId = (conv.meta && conv.meta.accountId) || 'default';
    let hasExternalSource = false;

    if (conv.meta && conv.meta.liveTerminalSession && conv.meta.liveTerminalSession.sourcePath) {
      harness = conv.meta.liveTerminalSession.harness;
      sourcePath = conv.meta.liveTerminalSession.sourcePath;
      accountId = conv.meta.liveTerminalSession.accountId || accountId;
      hasExternalSource = true;
    }
    if (!sourcePath && conv.meta && conv.meta.rawTerminalSession && conv.meta.rawTerminalSession.sourcePath) {
      harness = conv.meta.rawTerminalSession.harness;
      sourcePath = conv.meta.rawTerminalSession.sourcePath;
      accountId = conv.meta.rawTerminalSession.accountId || accountId;
      hasExternalSource = true;
    }
    const latestBind = notebook.getLatestNativeBinding(conv.id, { osAccount: pool.accountName });
    if (!sourcePath && conv.sourceKey) {
      const idx = conv.sourceKey.indexOf(':');
      if (idx > 0) {
        harness = conv.sourceKey.slice(0, idx);
        sourcePath = conv.sourceKey.slice(idx + 1);
        if (latestBind && latestBind.nativeSessionPath === sourcePath && latestBind.accountId) {
          accountId = latestBind.accountId;
        }
        hasExternalSource = true;
      }
    }
    if (!sourcePath && force && latestBind && latestBind.nativeSessionPath) {
      harness = latestBind.agentId;
      sourcePath = latestBind.nativeSessionPath;
      accountId = latestBind.accountId || accountId;
    }
    if (!harness || !sourcePath) return { added: 0 };
    // Pure v2 conversations with no external/live/raw terminal attached are authored solely
    // by Chattering v2 — never auto-delta-sync their native files on routine GET reloads.
    if (!force && !hasExternalSource) return { added: 0 };
    // Never touch another OS account's private session file.
    if (conv.ownerAccount && pool.accountName !== conv.ownerAccount && !conv.sourceKey) return { added: 0 };

    try {
      const st = await pool.hands.call('statExternalSession', [sourcePath]);
      if (!st || !st.exists) return { added: 0 };
      const syncedMtimes = conv.meta && conv.meta.syncedMtimes && typeof conv.meta.syncedMtimes === 'object'
        ? conv.meta.syncedMtimes
        : null;
      const isPrimaryImported = Boolean(
        (conv.meta && conv.meta.sourcePath === sourcePath)
        || (conv.sourceKey && conv.sourceKey.slice(conv.sourceKey.indexOf(':') + 1) === sourcePath)
      );
      const lastSynced = Number(
        (syncedMtimes && syncedMtimes[sourcePath])
        || (isPrimaryImported && conv.meta && conv.meta.syncedMtimeMs)
        || 0
      );
      if (!force && lastSynced > 0 && st.mtimeMs <= lastSynced) return { added: 0 };
      const parsed = await pool.hands.call('parseExternalSession', [harness, sourcePath, { mtimeMs: st.mtimeMs }]);
      const delta = notebook.syncParsedConversationDelta(conv.id, {
        harness,
        sourcePath,
        accountId,
        mtimeMs: st.mtimeMs,
      }, parsed, { ownerAccount: pool.accountName });
      if (delta && delta.added > 0) notifySynced(conv.id);
      return delta || { added: 0 };
    } catch {
      return { added: 0 };
    }
  }

  async function scanExternalFor(identity, { force = false } = {}) {
    const pool = await getPool(identity);
    const uid = ownerIdOf(identity);
    const now = Date.now();
    if (!force && (pool.scanning || now - pool.lastScanAt < AUTO_SCAN_COOLDOWN_MS)) {
      return { skipped: true };
    }
    pool.lastScanAt = now;
    pool.scanning = (async () => {
      try {
        const knownMap = notebook.getImportedKnownMap({ ownerId: uid });
        const res = await pool.hands.call('scanExternalSessions', [{ perAgentLimit: 500, knownMap }]);
        if (res && Array.isArray(res.entries) && res.entries.length) {
          notebook.upsertImportedIndex(res.entries, { ownerId: uid });
        }
        return res || { scanned: 0, changed: 0 };
      } catch (e) {
        log('[v2] external scan failed: ' + (e && e.message));
        return { scanned: 0, changed: 0, error: e && e.message };
      } finally {
        pool.scanning = null;
      }
    })();
    return pool.scanning;
  }

  const eventBus = new EventBus(notebook, {
    authorizeEvent: (identity, conversationId, evt) => {
      if (!identity) return false;
      if (!conversationId) return true;
      const conv = notebook.getConversation(conversationId);
      if (conv) return canSeeConversation(identity, conv);
      // Deleted conversation event: check the deleted conversation's metadata so
      // private conversation IDs never leak to unauthorized clients.
      if (evt && evt.type === 'conversation_deleted') {
        const p = evt.payload || {};
        if (p.ownerId || p.ownerAccount || p.projectId || p.cwd) {
          return canSeeConversation(identity, {
            id: conversationId,
            ownerId: p.ownerId || 'owner',
            ownerAccount: p.ownerAccount || '',
            projectId: p.projectId || '',
            cwd: p.cwd || '',
          });
        }
        return isOwner(identity);
      }
      if (evt && (evt.type === 'graph_run_updated' || evt.type === 'graph_node_updated')) {
        const p = evt.payload || {};
        return canSeeGraphRun(identity, {
          id: p.runId || conversationId,
          conversationId: p.conversationId || null,
          ownerId: p.ownerId || 'owner',
          ownerAccount: p.ownerAccount || '',
          projectId: p.projectId || '',
          cwd: p.cwd || '',
        });
      }
      return false;
    },
  });

  const pendingParentCallbacks = new Map(); // parentConversationId -> [{ text, delegations, batchId }]
  const flushingParentCallbacks = new Set();

  async function flushParentCallbacks(parentConversationId) {
    if (!parentConversationId || flushingParentCallbacks.has(parentConversationId)) return;
    const queued = pendingParentCallbacks.get(parentConversationId);
    if (!queued || !queued.length) return;
    const parentConv = notebook.getConversation(parentConversationId);
    if (!parentConv) {
      pendingParentCallbacks.delete(parentConversationId);
      return;
    }
    const gate = notebook.isDelegationGateBlocked(parentConversationId);
    if (gate && gate.blocked) {
      pendingParentCallbacks.delete(parentConversationId);
      return;
    }
    flushingParentCallbacks.add(parentConversationId);
    try {
      const ownerId = parentConv.ownerId || '';
      const ownerAccount = parentConv.ownerAccount || '';
      const syntheticIdentity = {
        user: ownerId ? { id: ownerId, name: '' } : null,
        account: ownerAccount || null,
        owner: true,
      };
      const pool = await getPool(syntheticIdentity, { project: parentConv.projectId || null });
      if (!pool || !pool.coordinator) return;
      if (typeof pool.coordinator.getActiveNodeForConversation === 'function'
        && pool.coordinator.getActiveNodeForConversation(parentConversationId)) {
        return; // Still busy — will flush when active node settles.
      }
      const items = pendingParentCallbacks.get(parentConversationId) || [];
      pendingParentCallbacks.delete(parentConversationId);
      if (!items.length) return;

      const combinedText = items.map(x => x.text).join('\n\n');
      // Inherit the parent conversation's last-used harness/model/account/effort/accessMode
      let lastNode = parentConv.headNodeId ? notebook.getNode(parentConv.headNodeId) : null;
      if (lastNode && lastNode.kind !== 'assistant' && lastNode.kind !== 'merge') {
        const allNodes = notebook.listNodes(parentConversationId);
        for (let i = allNodes.length - 1; i >= 0; i--) {
          if (allNodes[i].kind === 'assistant' || allNodes[i].kind === 'merge') {
            lastNode = allNodes[i];
            break;
          }
        }
      }
      const target = {
        agentId: (lastNode && lastNode.agentId) || 'pi',
        accountId: (lastNode && lastNode.accountId) || 'default',
        modelId: (lastNode && lastNode.modelId) || null,
        modelLabel: (lastNode && lastNode.modelLabel) || null,
        effort: (lastNode && lastNode.effort) || 'normal',
      };
      const accessMode = (lastNode && lastNode.accessMode) || 'full';
      await ensureRunPrereqs(syntheticIdentity, pool, parentConv, [target]);
      await pool.coordinator.sendMessage(parentConversationId, {
        text: combinedText,
        targets: [target],
        accessMode,
      });
      notifySynced(parentConversationId);
    } catch {
      // Best-effort wakeup; never crash the hub on a callback delivery error.
    } finally {
      flushingParentCallbacks.delete(parentConversationId);
    }
  }

  notebook.onEvent(evt => {
    if (!evt || evt.transient || evt.type !== 'node_status' || !evt.conversationId) return;
    const p = evt.payload || {};
    if (!p.node || (p.node.kind !== 'assistant' && p.node.kind !== 'merge')) return;
    if (!['completed', 'failed', 'cancelled', 'incomplete'].includes(p.node.status)) return;
    if (pendingParentCallbacks.has(evt.conversationId)) {
      setTimeout(() => { flushParentCallbacks(evt.conversationId); }, 150);
    }
  });

  const delegations = new DelegationManager({
    notebook,
    onConversationSynced: convId => notifySynced(convId),
    getDelegationFavorites: () => {
      try { return typeof getDelegationFavorites === 'function' ? getDelegationFavorites() : []; }
      catch { return []; }
    },
    onDelegationCallback: async ({ parentConversationId, text, delegations: doneList, batchId }) => {
      if (!parentConversationId || !text) return;
      if (!pendingParentCallbacks.has(parentConversationId)) {
        pendingParentCallbacks.set(parentConversationId, []);
      }
      pendingParentCallbacks.get(parentConversationId).push({ text, delegations: doneList, batchId });
      await flushParentCallbacks(parentConversationId);
    },
  });

  const goals = new GoalManager({
    notebook,
    delegations,
    onConversationSynced: convId => notifySynced(convId),
  });

  const graphs = new ComputeGraphManager({
    notebook,
    onConversationSynced: convId => notifySynced(convId),
  });

  // Single shared server-side project memory loader used by:
  //   - GET /api/v2/projects/memory (browser draft composer)
  //   - POST /api/v2/delegations (universal cross-harness subagents, core profile by default)
  //   - GoalManager (Universal Goal / Autoresearch workers, crossovers, and independent judges)
  //   - sendProgrammatic (Frog / Ask starting brand-new conversations)
  async function loadProjectMemoryPart(identity, {
    cwd = '',
    memoryCwd = '',
    projectId = '',
    area = '',
    budgetChars = DEFAULT_MEMORY_BUDGET_CHARS,
    includeEvidence = true,
    pool = null,
  } = {}) {
    const hubCwd = String(memoryCwd || cwd || '').trim();
    const localCwd = String(cwd || memoryCwd || '').trim();
    const safeBudget = clampBudget(budgetChars, DEFAULT_MEMORY_BUDGET_CHARS);
    const project = await resolveProjectFor(identity, { cwd: hubCwd, projectId });
    if (isGuest(identity) && !project) return null;
    let activePool = pool;
    if (!activePool) {
      try { activePool = await getPool(identity, { project: project || null }); } catch {}
    }
    const hasSharedLoader = typeof loadSharedProjectMemory === 'function';
    const resolvedProj = String(projectId || project || '').trim();
    const [hubMem, localMem] = await Promise.all([
      hasSharedLoader && (hubCwd || resolvedProj)
        ? Promise.resolve(loadSharedProjectMemory(identity, { cwd: hubCwd, projectId: resolvedProj, area })).catch(() => null)
        : null,
      localCwd && activePool
        ? activePool.hands.call('projectMemory', [localCwd, {
            skipHubNotes: hasSharedLoader,
            raw: true,
            budgetChars: safeBudget,
            includeEvidence,
            ...(resolvedProj ? { projectName: resolvedProj } : {}),
          }]).catch(() => null)
        : null,
    ]);

    const areaDocs = [];
    if (hubMem && Array.isArray(hubMem.areaDocs) && hubMem.areaDocs.length) {
      for (const d of hubMem.areaDocs) {
        if (d && d.text) areaDocs.push({ kind: d.kind || 'doc', text: d.text, path: d.path || null });
      }
    }
    const hubDocs = [];
    if (hubMem && Array.isArray(hubMem.docs) && hubMem.docs.length) {
      for (const d of hubMem.docs) {
        if (d && d.text) hubDocs.push({ kind: d.kind || 'doc', text: d.text, path: d.path || null });
      }
    } else if (hubMem && Array.isArray(hubMem.sections) && hubMem.sections.length) {
      const srcs = Array.isArray(hubMem.sources) ? hubMem.sources : [];
      for (let i = 0; i < hubMem.sections.length; i++) {
        const rawSec = String(hubMem.sections[i] || '').trim();
        const mSec = /^##\s+([^\n]+)\n([\s\S]*)$/.exec(rawSec);
        if (mSec) hubDocs.push({ kind: mSec[1].trim(), text: mSec[2].trim(), path: srcs[i] || null });
        else if (rawSec) hubDocs.push({ kind: `doc_${i + 1}`, text: rawSec, path: srcs[i] || null });
      }
    }

    const localRules = [];
    let readme = null;
    if (localMem) {
      if (Array.isArray(localMem.hubDocs) && localMem.hubDocs.length && !hubDocs.length) {
        for (const d of localMem.hubDocs) {
          if (d && d.text) hubDocs.push(d);
        }
      }
      if (Array.isArray(localMem.localRules) && localMem.localRules.length) {
        for (const r of localMem.localRules) {
          if (r && r.text) localRules.push(r);
        }
      } else if (localMem.text) {
        // Backwards compatibility with mock/legacy Hands responses returning pre-joined `{ text, sources }`.
        const rawLocal = String(localMem.text).trim();
        const parsedLocal = parseAssembledProjectMemory(rawLocal, localMem.sources || []);
        if (parsedLocal) {
          if (!areaDocs.length && parsedLocal.areaDocs.length) areaDocs.push(...parsedLocal.areaDocs);
          if (!hubDocs.length && parsedLocal.hubDocs.length) hubDocs.push(...parsedLocal.hubDocs);
          if (parsedLocal.localRules.length) localRules.push(...parsedLocal.localRules);
          if (!readme && parsedLocal.readme) readme = parsedLocal.readme;
        } else {
          const mLocal = /^##\s+([^\n]+)\n([\s\S]*)$/.exec(rawLocal);
          if (mLocal) {
            localRules.push({ name: mLocal[1].trim(), text: mLocal[2].trim(), path: (localMem.sources && localMem.sources[0]) || null });
          } else if (rawLocal) {
            localRules.push({ name: 'Local', text: rawLocal, path: (localMem.sources && localMem.sources[0]) || null });
          }
        }
      }
      if (!readme && localMem.readme && localMem.readme.text) {
        readme = localMem.readme;
      }
    }

    const name = (hubMem && hubMem.projectName)
      || (localMem && localMem.projectName)
      || resolvedProj
      || (hubCwd ? path.basename(hubCwd) : (localCwd ? path.basename(localCwd) : 'project'));
    const areaName = (hubMem && hubMem.areaName) || area || '';
    return assembleProjectMemory({
      projectName: name,
      areaName,
      areaDocs,
      hubDocs,
      localRules,
      readme,
      budgetChars: safeBudget,
      includeEvidence,
    });
  }

  async function buildGoalRuntimeCtx(identity, conv) {
    const convProj = await resolveProjectFor(identity, { cwd: conv.cwd, projectId: conv.projectId, conv });
    const pool = await getPool(identity, { project: convProj || null });
    const authorUser = identity && identity.user
      ? { id: String(identity.user.id), name: String(identity.user.name || '') }
      : null;
    return {
      pool,
      runtimeCtx: {
        coordinator: pool.coordinator,
        hands: pool.hands,
        ownerId: ownerIdOf(identity),
        ownerAccount: pool.accountName,
        authorUser,
        allowNonPi: !pool.isGuest,
        getPlanLimits: typeof getPlanLimits === 'function'
          ? () => Promise.resolve(getPlanLimits(identity)).catch(() => null)
          : null,
        onBeforeLaunch: async ({ target }) => {
          await ensureRunPrereqs(identity, pool, conv, [target]);
        },
        stopConversation: stopConversationAcrossPools,
        loadProjectMemory: opts => loadProjectMemoryPart(identity, { ...opts, pool }),
      },
    };
  }

  async function stopConversationAcrossPools(convId) {
    let stopped = 0;
    for (const p of pools.values()) {
      const r = await p.coordinator.stopConversation(convId);
      stopped += Number((r && r.stopped) || 0);
    }
    return stopped;
  }

  function assertCanSee(identity, convId) {
    const conv = notebook.getConversation(convId);
    if (!conv) throw Object.assign(new Error('Conversation not found.'), { status: 404 });
    if (!canSeeConversation(identity, conv)) {
      throw Object.assign(new Error('You do not have access to this conversation.'), { status: 403 });
    }
    return conv;
  }

  function assertCanAct(identity, convId) {
    const conv = assertCanSee(identity, convId);
    if (!canActOnConversation(identity, conv)) {
      throw Object.assign(new Error('You can read this conversation, but not change it.'), { status: 403 });
    }
    return conv;
  }

  function graphRunAccessTarget(run) {
    if (!run) return null;
    if (run.conversationId) {
      const conv = notebook.getConversation(run.conversationId);
      if (conv) return conv;
    }
    return {
      id: run.conversationId || `cg:${run.id}`,
      ownerId: run.ownerId || 'owner',
      ownerAccount: run.ownerAccount || '',
      projectId: run.projectId || '',
      cwd: run.cwd || '',
    };
  }

  function canSeeGraphRun(identity, run) {
    const target = graphRunAccessTarget(run);
    return target ? canSeeConversation(identity, target) : false;
  }

  function canActOnGraphRun(identity, run) {
    const target = graphRunAccessTarget(run);
    return target ? canActOnConversation(identity, target) : false;
  }

  function assertCanSeeGraphRun(identity, runId) {
    const run = graphs.getRun(runId);
    if (!run) throw Object.assign(new Error('Compute graph run not found.'), { status: 404 });
    if (!canSeeGraphRun(identity, run)) {
      throw Object.assign(new Error('You do not have access to this compute graph run.'), { status: 403 });
    }
    return run;
  }

  function assertCanActOnGraphRun(identity, runId) {
    const run = assertCanSeeGraphRun(identity, runId);
    if (!canActOnGraphRun(identity, run)) {
      throw Object.assign(new Error('You can view this compute graph run, but not modify it.'), { status: 403 });
    }
    return run;
  }

  async function buildGraphRuntimeCtx(identity, { cwd = '', projectId = '', conv = null } = {}) {
    const convProj = await resolveProjectFor(identity, { cwd, projectId, conv });
    const pool = await getPool(identity, { project: convProj || null });
    const authorUser = identity && identity.user
      ? { id: String(identity.user.id), name: String(identity.user.name || '') }
      : null;
    return {
      pool,
      project: convProj || projectId || '',
      runtimeCtx: {
        coordinator: pool.coordinator,
        hands: pool.hands,
        ownerId: ownerIdOf(identity),
        ownerAccount: pool.accountName,
        authorUser,
        allowNonPi: !pool.isGuest,
        getPlanLimits: typeof getPlanLimits === 'function'
          ? () => Promise.resolve(getPlanLimits(identity)).catch(() => null)
          : null,
        onBeforeLaunch: async ({ target, conv: childConv }) => {
          await ensureRunPrereqs(identity, pool, childConv || conv || { cwd, projectId: convProj || projectId || '' }, [target]);
        },
        stopConversation: stopConversationAcrossPools,
        loadProjectMemory: opts => loadProjectMemoryPart(identity, { ...opts, pool }),
        runAiProgram: typeof runAiProgram === 'function'
          ? (name, inputs, opts) => runAiProgram(identity, name, inputs, opts)
          : null,
      },
    };
  }

  async function callHands(identity, op, args = [], { project = null, timeoutMs = null } = {}) {
    const pool = await getPool(identity, { project: project || null });
    return pool.hands.call(op, args, timeoutMs);
  }

  async function resolveConversationExecutionTarget(identity, pool, { cwd = '', projectId = '', executionTarget = undefined, meta = {} } = {}) {
    const rawTarget = executionTarget !== undefined ? executionTarget : (meta && meta.executionTarget);
    if (rawTarget === undefined || rawTarget === null) {
      return { cwd, projectId, meta };
    }
    const normalized = normalizeExecutionTarget(rawTarget, { strict: true });
    const nextMeta = { ...(meta || {}), executionTarget: normalized };
    if (normalized.kind === 'project-env' && projectEnvManager) {
      if (isGuest(identity)) {
        throw Object.assign(new Error('Project environments are not available to guests.'), { status: 403 });
      }
      const uid = ownerIdOf(identity);
      const ownerTier = isOwner(identity);
      let basePath = normalized.projectPath || cwd || '';
      if (normalized.workspaceId) {
        const existingWs = projectEnvManager.getWorkspace(normalized.workspaceId);
        if (!existingWs) throw Object.assign(new Error('Workspace not found.'), { status: 404 });
        if (!ownerTier && existingWs.ownerId && existingWs.ownerId !== uid) {
          throw Object.assign(new Error('Only the workspace owner or an administrator can attach a conversation to this workspace. Fork the workspace instead.'), { status: 403 });
        }
        basePath = existingWs.projectPath || basePath;
      }
      if (basePath) checkWorkspaceAccess(identity, basePath, '', 'act');
      const executor = (op, args = [], opts = {}) =>
        pool.hands.call(op, args, opts && opts.timeoutMs != null ? opts.timeoutMs : null);
      const resolved = await projectEnvManager.resolveExecutionTargetForRun({
        executionTarget: normalized,
        projectId: projectId || syncProjectName(basePath, ''),
        projectPath: basePath,
        ownerId: uid,
        ownerAccount: pool.accountName,
        executor,
      });
      nextMeta.executionTarget = resolved.executionTarget;
      if (resolved.workspace && resolved.workspace.projectPath) {
        nextMeta.projectPath = resolved.workspace.projectPath;
      }
      return {
        cwd: resolved.cwd || cwd,
        projectId: (resolved.workspace && resolved.workspace.projectId) || projectId,
        meta: nextMeta,
      };
    }
    return { cwd, projectId, meta: nextMeta };
  }

  async function forkConversationForUser(identity, convId, { nodeId = null, title = null } = {}) {
    const conv = assertCanSee(identity, convId);
    const guest = isGuest(identity);
    if (guest && !canActOnConversation(identity, conv)) {
      throw Object.assign(new Error('You can read this conversation, but not fork it.'), { status: 403 });
    }
    let forkCwd = conv.cwd || '';
    let forkProjectId = syncProjectName(conv.cwd, conv.projectId, conv);
    const uid = ownerIdOf(identity);
    const pool = await getPool(identity, { project: forkProjectId || null });
    let forkedEnvMeta = null;
    const srcTarget = conv.meta && conv.meta.executionTarget && conv.meta.executionTarget.kind === 'project-env'
      ? conv.meta.executionTarget
      : null;
    if (srcTarget && srcTarget.workspaceId && projectEnvManager && !guest) {
      const srcWs = projectEnvManager.getWorkspace(srcTarget.workspaceId);
      if (srcWs && srcWs.state !== 'destroyed') {
        if (srcWs.projectPath) checkWorkspaceAccess(identity, srcWs.projectPath, '', 'act');
        const executor = (op, args = [], opts = {}) =>
          pool.hands.call(op, args, opts && opts.timeoutMs != null ? opts.timeoutMs : null);
        const forkedWsRes = await projectEnvManager.forkWorkspace(srcWs.id, {
          ownerId: uid,
          ownerAccount: pool.accountName,
          executor,
        });
        if (forkedWsRes && forkedWsRes.workspace) {
          const fw = forkedWsRes.workspace;
          forkCwd = fw.worktreePath;
          forkProjectId = fw.projectId || forkProjectId;
          forkedEnvMeta = {
            executionTarget: {
              kind: 'project-env',
              envId: fw.envId,
              workspaceId: fw.id,
              projectPath: fw.projectPath,
            },
            projectPath: fw.projectPath,
          };
        }
      }
    } else if (forkCwd) {
      try {
        checkWorkspaceAccess(identity, forkCwd, '', 'act');
      } catch (err) {
        if (guest) throw err;
        // A member (e.g. a second household account) forking a conversation from
        // another person's private folder gets their own copy and can pick their
        // own folder/checkout to continue in.
        forkCwd = '';
        forkProjectId = '';
      }
    }
    const sameAccount = !guest && !forkedEnvMeta && String(pool.accountName || '') === String(conv.ownerAccount || '');
    const forked = notebook.forkConversation(convId, {
      nodeId: nodeId || null,
      title: title || null,
      cwd: forkCwd,
      projectId: forkProjectId,
      ownerId: uid,
      ownerAccount: pool.accountName,
      copyNativeBindings: sameAccount,
    });
    let finalConv = forked.conversation;
    if (forkedEnvMeta) {
      finalConv = notebook.updateConversation(finalConv.id, {
        meta: { ...(finalConv.meta || {}), ...forkedEnvMeta },
      });
    }
    notifySynced(finalConv.id);
    return {
      conversation: finalConv,
      key: 'v2:' + finalConv.id,
      headNodeId: forked.headNodeId,
      copiedNodes: forked.copiedNodes,
    };
  }

  async function handleRequest(req, res, u, identity) {
    const pathname = u.pathname;
    const method = req.method || 'GET';
    const uid = ownerIdOf(identity);
    const ownerTier = isOwner(identity);

    try {
      if (method === 'GET' && pathname === '/api/v2/health') {
        return sendJson(res, 200, {
          ok: true,
          version: '2.0.0',
          embedded: true,
          latestSeq: notebook.latestSeq(),
          uptimeSec: Math.round(process.uptime()),
        });
      }

      if (method === 'GET' && pathname === '/api/v2/modes') {
        const modes = (listPromptModes() || []).map(m => ({
          key: m.key || m.id,
          label: m.label || m.name || m.key || m.id,
          description: m.description || '',
          hasInstructions: !!(m.instructions && String(m.instructions).trim()),
        }));
        return sendJson(res, 200, { modes });
      }

      if (method === 'GET' && pathname === '/api/v2/plan-limits') {
        const data = typeof getPlanLimits === 'function' ? await Promise.resolve(getPlanLimits(identity)).catch(() => null) : null;
        return sendJson(res, 200, { planLimits: data });
      }

      if (method === 'GET' && pathname === '/api/v2/agents') {
        const cwd = u.searchParams.get('cwd') || null;
        const remoteNodeId = u.searchParams.get('nodeId') || '';
        const refresh = u.searchParams.get('refresh') === '1';
        if (remoteNodeId) {
          const remoteTarget = normalizeExecutionTarget({ kind: 'remote-node', nodeId: remoteNodeId, ...(cwd ? { cwd } : {}) }, { strict: true });
          authorizeRemoteTarget(identity, remoteTarget);
          const pool = await getPool(identity);
          const connections = await pool.coordinator.discover({ cwd, refresh, executionTarget: remoteTarget, identity });
          return sendJson(res, 200, {
            connections,
            executionTarget: remoteTarget,
            accessModes: ACCESS_MODES,
            effortLevels: EFFORT_LEVELS,
          });
        }
        const project = await resolveProjectFor(identity, { cwd: cwd || '', projectId: u.searchParams.get('projectId') || '' });
        if (isGuest(identity) && !project) {
          return sendJson(res, 200, {
            connections: [],
            accessModes: ACCESS_MODES,
            effortLevels: EFFORT_LEVELS,
          });
        }
        const pool = await getPool(identity, { project: project || null });
        let connections = await pool.coordinator.discover({ cwd, refresh });
        if (pool.isGuest) {
          connections = connections.filter(c => c.agentId === 'pi');
        }
        if (pool.walls && typeof pool.walls.agentProblem === 'function') {
          connections = connections.map(c => {
            if (!c || c.agentId === 'pi') return c;
            const prob = pool.walls.agentProblem(c.agentId);
            return prob ? { ...c, agentProblem: prob } : c;
          });
        }
        return sendJson(res, 200, {
          connections,
          accessModes: ACCESS_MODES,
          effortLevels: EFFORT_LEVELS,
        });
      }

      if (method === 'GET' && pathname === '/api/v2/folders') {
        if (isGuest(identity)) return sendJson(res, 403, { error: 'Guests cannot browse folders outside their shared project.' });
        const dir = u.searchParams.get('dir') || '';
        const remoteNodeId = u.searchParams.get('nodeId') || '';
        if (remoteNodeId) {
          const { client } = authorizeRemoteTarget(identity, { kind: 'remote-node', nodeId: remoteNodeId });
          const browsed = await client.call('foldersBrowse', [dir]);
          return sendJson(res, 200, browsed);
        }
        const pool = await getPool(identity);
        if (dir && path.isAbsolute(dir) && typeof assertPathAccess === 'function') {
          assertPathAccess(identity, dir, 'see');
        }
        const browsed = await pool.hands.call('foldersBrowse', [dir]);
        if (browsed && Array.isArray(browsed.dirs) && typeof assertPathAccess === 'function') {
          browsed.dirs = browsed.dirs.filter(d => {
            try { assertPathAccess(identity, d.path, 'see'); return true; } catch { return false; }
          });
        }
        return sendJson(res, 200, browsed);
      }

      if (method === 'GET' && pathname === '/api/v2/projects') {
        if (isGuest(identity)) {
          const sharedOnly = typeof listSharedProjects === 'function'
            ? await Promise.resolve(listSharedProjects(identity)).catch(() => [])
            : [];
          return sendJson(res, 200, { projects: sharedOnly });
        }
        const pool = await getPool(identity);
        const PROJECTS_FRESH_MS = 30 * 1000;
        const PROJECTS_SWR_MS = 5 * 60 * 1000;
        const refreshOwnProjects = () => {
          if (pool._projectsInflight) return pool._projectsInflight;
          const p = pool.hands.call('projectsList', [])
            .then(res => {
              const list = Array.isArray(res) ? res : [];
              pool._projectsCache = { at: Date.now(), list };
              return list;
            })
            .catch(() => (pool._projectsCache ? pool._projectsCache.list : []))
            .finally(() => { if (pool._projectsInflight === p) pool._projectsInflight = null; });
          pool._projectsInflight = p;
          return p;
        };
        const getOwnProjects = () => {
          const refresh = u.searchParams.get('refresh') === '1';
          if (!refresh && pool._projectsCache) {
            const age = Date.now() - pool._projectsCache.at;
            if (age < PROJECTS_FRESH_MS) return Promise.resolve(pool._projectsCache.list);
            if (age < PROJECTS_SWR_MS) {
              refreshOwnProjects().catch(() => {});
              return Promise.resolve(pool._projectsCache.list);
            }
          }
          return refreshOwnProjects();
        };
        const [ownProjects, sharedProjects] = await Promise.all([
          getOwnProjects(),
          typeof listSharedProjects === 'function'
            ? Promise.resolve(listSharedProjects(identity)).catch(() => [])
            : [],
        ]);
        // Merge the person's own ~/Projects folders with Chattering's real shared/registered projects.
        const byPath = new Map();
        const normPath = p => String(p || '').replace(/\/+$/, '');
        for (const p of Array.isArray(ownProjects) ? ownProjects : []) {
          const key = normPath(p && p.path);
          if (!key) continue;
          byPath.set(key, { ...p, path: key });
        }
        for (const sp of Array.isArray(sharedProjects) ? sharedProjects : []) {
          const key = normPath(sp && (sp.path || sp.cwd));
          if (!key) continue;
          const prev = byPath.get(key);
          if (prev) {
            byPath.set(key, {
              ...prev,
              id: sp.id || sp.name || prev.id,
              name: sp.name || prev.name,
              title: sp.title || prev.title || null,
              hasMemory: !!(prev.hasMemory || sp.hasMemory),
              sharing: sp.sharing || prev.sharing || null,
              conversations: Math.max(Number(prev.conversations || 0), Number(sp.conversations || 0)),
            });
          } else {
            byPath.set(key, {
              id: sp.id || sp.name || path.basename(key),
              name: sp.name || path.basename(key),
              title: sp.title || null,
              path: key,
              isGit: !!sp.isGit,
              hasMemory: !!sp.hasMemory,
              sharing: sp.sharing || null,
              conversations: Number(sp.conversations || 0),
              mtimeMs: Number(sp.mtimeMs || 0),
            });
          }
        }
        const projects = [...byPath.values()].sort((a, b) =>
          (Number(b.conversations || 0) - Number(a.conversations || 0))
          || (Number(b.mtimeMs || 0) - Number(a.mtimeMs || 0))
          || String(a.name || '').localeCompare(String(b.name || ''))
        );
        return sendJson(res, 200, { projects });
      }

      if (method === 'GET' && pathname === '/api/v2/projects/resolve') {
        const cwd = u.searchParams.get('cwd') || '';
        if (cwd) checkWorkspaceAccess(identity, cwd, '', 'see');
        if (typeof resolveWorkspaceContext === 'function') {
          const resolved = await resolveWorkspaceContext(identity, cwd);
          return sendJson(res, 200, resolved);
        }
        const project = syncProjectName(cwd, '');
        return sendJson(res, 200, {
          cwd, project, projectRoot: cwd, area: '', areas: [],
          repoRoot: cwd, mainRoot: cwd, repoId: '', branch: null, worktrees: [], worktreeBaseDir: '',
        });
      }

      if (method === 'GET' && pathname === '/api/v2/projects/memory') {
        const cwd = u.searchParams.get('cwd') || '';
        const projectId = u.searchParams.get('projectId') || '';
        const area = u.searchParams.get('area') || '';
        const rawBudget = u.searchParams.get('budgetChars');
        const budgetChars = rawBudget ? clampBudget(Number(rawBudget), DEFAULT_MEMORY_BUDGET_CHARS) : DEFAULT_MEMORY_BUDGET_CHARS;
        const rawProfile = u.searchParams.get('profile') || '';
        const rawIncludeEv = u.searchParams.get('includeEvidence');
        const includeEvidence = rawIncludeEv === '0' || rawIncludeEv === 'false'
          ? false
          : (rawProfile ? normalizeProjectMemoryMode(rawProfile, 'full') !== 'core' : true);
        const memory = await loadProjectMemoryPart(identity, {
          cwd,
          projectId,
          area,
          budgetChars,
          includeEvidence,
        });
        return sendJson(res, 200, { memory });
      }

      if (method === 'GET' && pathname === '/api/v2/files/list') {
        const cwd = u.searchParams.get('cwd') || '';
        const relPath = u.searchParams.get('path') || '';
        const scope = u.searchParams.get('scope') === 'repo' ? 'repo' : 'cwd';
        const rich = u.searchParams.get('rich') === '1';
        const remoteNodeId = u.searchParams.get('nodeId') || '';
        let hands;
        if (remoteNodeId) {
          hands = authorizeRemoteTarget(identity, { kind: 'remote-node', nodeId: remoteNodeId }).client;
        } else {
          let accessBase = cwd;
          if (scope === 'repo' && typeof resolveWorkspaceContext === 'function') {
            const info = await resolveWorkspaceContext(identity, cwd).catch(() => null);
            if (info && info.repoRoot) accessBase = info.repoRoot;
          }
          checkWorkspaceAccess(identity, accessBase, relPath, 'see');
          const pool = await getPool(identity, { project: syncProjectName(cwd) || null });
          hands = pool.hands;
        }
        const result = await hands.call('filesList', [cwd, relPath, { scope, rich }]);
        if (rich && result && !Array.isArray(result)) return sendJson(res, 200, result);
        const entries = Array.isArray(result) ? result : (result && result.entries) || [];
        return sendJson(res, 200, { entries });
      }

      if (method === 'GET' && pathname === '/api/v2/files/search') {
        const cwd = u.searchParams.get('cwd') || '';
        const q = u.searchParams.get('q') || '';
        const scope = u.searchParams.get('scope') === 'cwd' ? 'cwd' : 'repo';
        const area = u.searchParams.get('area') || '';
        const rich = u.searchParams.get('rich') === '1';
        const dir = u.searchParams.has('dir') ? (u.searchParams.get('dir') || '') : undefined;
        const filter = u.searchParams.get('filter') || '';
        const rawLimit = Number(u.searchParams.get('limit') || 0);
        const limit = rawLimit > 0 ? Math.min(200, Math.floor(rawLimit)) : (rich ? 60 : 40);
        const remoteNodeId = u.searchParams.get('nodeId') || '';
        let hands;
        if (remoteNodeId) {
          hands = authorizeRemoteTarget(identity, { kind: 'remote-node', nodeId: remoteNodeId }).client;
        } else {
          let accessBase = cwd;
          if (scope === 'repo' && typeof resolveWorkspaceContext === 'function') {
            const info = await resolveWorkspaceContext(identity, cwd).catch(() => null);
            if (info && info.repoRoot) accessBase = info.repoRoot;
          }
          checkWorkspaceAccess(identity, accessBase, dir || '', 'see');
          const pool = await getPool(identity, { project: syncProjectName(cwd) || null });
          hands = pool.hands;
        }
        const result = await hands.call('filesSearch', [cwd, q, { limit, scope, area, rich, dir, filter }]);
        if (rich && result && !Array.isArray(result)) return sendJson(res, 200, result);
        const files = Array.isArray(result) ? result : (result && result.files) || [];
        return sendJson(res, 200, { files });
      }

      if (method === 'GET' && pathname === '/api/v2/files/read') {
        const cwd = u.searchParams.get('cwd') || '';
        const relPath = u.searchParams.get('path') || '';
        const scope = u.searchParams.get('scope') === 'repo' ? 'repo' : 'cwd';
        const remoteNodeId = u.searchParams.get('nodeId') || '';
        let hands;
        if (remoteNodeId) {
          hands = authorizeRemoteTarget(identity, { kind: 'remote-node', nodeId: remoteNodeId }).client;
        } else {
          let accessBase = cwd;
          if (scope === 'repo' && typeof resolveWorkspaceContext === 'function') {
            const info = await resolveWorkspaceContext(identity, cwd).catch(() => null);
            if (info && info.repoRoot) accessBase = info.repoRoot;
          }
          checkWorkspaceAccess(identity, accessBase, relPath, 'see');
          const pool = await getPool(identity, { project: syncProjectName(cwd) || null });
          hands = pool.hands;
        }
        const startLine = u.searchParams.get('startLine');
        const endLine = u.searchParams.get('endLine');
        const file = await hands.call('filesRead', [cwd, relPath, {
          scope,
          startLine: startLine ? Number(startLine) : null,
          endLine: endLine ? Number(endLine) : null,
        }]);
        return sendJson(res, 200, { file });
      }

      if (method === 'POST' && pathname === '/api/v2/files/read-batch') {
        const body = await readJsonBody(req);
        const cwd = String((body && body.cwd) || '');
        const scope = body && body.scope === 'cwd' ? 'cwd' : 'repo';
        const remoteNodeId = String((body && body.nodeId) || '');
        let hands;
        if (remoteNodeId) {
          hands = authorizeRemoteTarget(identity, { kind: 'remote-node', nodeId: remoteNodeId }).client;
        } else {
          let accessBase = cwd;
          if (scope === 'repo' && typeof resolveWorkspaceContext === 'function') {
            const info = await resolveWorkspaceContext(identity, cwd).catch(() => null);
            if (info && info.repoRoot) accessBase = info.repoRoot;
          }
          checkWorkspaceAccess(identity, accessBase, '', 'see');
          if (body && typeof body.dir === 'string' && body.dir) {
            checkWorkspaceAccess(identity, accessBase, body.dir, 'see');
          }
          if (body && Array.isArray(body.paths)) {
            for (const p of body.paths.slice(0, 60)) {
              if (typeof p === 'string' && p.trim()) checkWorkspaceAccess(identity, accessBase, p.trim(), 'see');
            }
          }
          const pool = await getPool(identity, { project: syncProjectName(cwd) || null });
          hands = pool.hands;
        }
        const result = await hands.call('filesReadBatch', [cwd, {
          paths: Array.isArray(body && body.paths) ? body.paths : undefined,
          dir: body && typeof body.dir === 'string' ? body.dir : undefined,
          recursive: Boolean(body && body.recursive),
          modified: Boolean(body && body.modified),
          maxFiles: body && body.maxFiles ? Number(body.maxFiles) : undefined,
        }, { scope }]);
        return sendJson(res, 200, result);
      }

      if (method === 'PUT' && pathname === '/api/v2/files/write') {
        const body = await readJsonBody(req);
        const scope = body.scope === 'repo' ? 'repo' : 'cwd';
        const remoteNodeId = String((body && body.nodeId) || '');
        let hands;
        if (remoteNodeId) {
          hands = authorizeRemoteTarget(identity, { kind: 'remote-node', nodeId: remoteNodeId }).client;
        } else {
          let accessBase = body.cwd || '';
          if (scope === 'repo' && typeof resolveWorkspaceContext === 'function') {
            const info = await resolveWorkspaceContext(identity, body.cwd || '').catch(() => null);
            if (info && info.repoRoot) accessBase = info.repoRoot;
          }
          checkWorkspaceAccess(identity, accessBase, body.path || '', 'act', { requireEditable: true });
          const pool = await getPool(identity, { project: syncProjectName(body.cwd || '') || null });
          hands = pool.hands;
        }
        const result = await hands.call('filesWrite', [body.cwd, body.path, body.content, { scope }]);
        return sendJson(res, 200, result);
      }

      if (method === 'GET' && pathname === '/api/v2/files/diff') {
        const cwd = u.searchParams.get('cwd') || '';
        const mode = u.searchParams.get('mode') === 'branch' ? 'branch' : 'working';
        const area = u.searchParams.get('area') || '';
        const file = u.searchParams.get('file') || '';
        const remoteNodeId = u.searchParams.get('nodeId') || '';
        let hands;
        if (remoteNodeId) {
          hands = authorizeRemoteTarget(identity, { kind: 'remote-node', nodeId: remoteNodeId }).client;
        } else {
          checkWorkspaceAccess(identity, cwd, '', 'see');
          const pool = await getPool(identity, { project: syncProjectName(cwd) || null });
          hands = pool.hands;
        }
        const diff = await hands.call('gitDiff', [cwd, { mode, area, file }]);
        return sendJson(res, 200, diff);
      }

      if (method === 'GET' && pathname === '/api/v2/conversations') {
        const projectId = u.searchParams.get('projectId') || null;
        const all = notebook.listConversations({ projectId, ownerId: null, limit: 400 });
        const conversations = all.filter(c => canSeeConversation(identity, c)).slice(0, 200);
        return sendJson(res, 200, { conversations, latestSeq: notebook.latestSeq() });
      }

      if (method === 'POST' && pathname === '/api/v2/conversations') {
        const body = await readJsonBody(req);
        const execTarget = parseRequestedExecutionTarget(body);
        const isRemoteTarget = isRemoteExecutionTarget(execTarget);
        if (isRemoteTarget) {
          authorizeRemoteTarget(identity, execTarget);
        }
        let cwd = String((isRemoteTarget && execTarget.cwd) || body.cwd || '');
        if (!isRemoteTarget && !cwd && typeof defaultWorkspaceFor === 'function') {
          try { cwd = String(defaultWorkspaceFor(identity) || ''); } catch {}
        }
        let projectId = isRemoteTarget ? String(body.projectId || '') : syncProjectName(cwd, body.projectId || '');
        if (!isRemoteTarget && cwd) checkWorkspaceAccess(identity, cwd, '', 'act');
        if (isGuest(identity)) {
          if (!cwd && !projectId) {
            return sendJson(res, 403, { error: 'Guests can only start conversations inside their shared project.' });
          }
          if (!cwd && projectId && typeof listSharedProjects === 'function') {
            try {
              const shared = await Promise.resolve(listSharedProjects(identity));
              const match = Array.isArray(shared) ? shared.find(p => p && (p.name === projectId || p.id === projectId)) : null;
              if (match && match.path) cwd = String(match.path);
            } catch {}
          }
          if (cwd) checkWorkspaceAccess(identity, cwd, '', 'act');
          const probeConv = { id: '_new', projectId, cwd, ownerId: '', ownerAccount: '' };
          if (!canActOnConversation(identity, probeConv)) {
            return sendJson(res, 403, { error: 'You do not have permission to start new conversations in this project.' });
          }
        }
        const pool = await getPool(identity, { project: projectId || null });
        let initMeta = body.meta && typeof body.meta === 'object' ? { ...body.meta } : {};
        const focusArea = String(body.focusArea || body.area || initMeta.focusArea || '').trim();
        if (focusArea) initMeta.focusArea = focusArea;
        if (isRemoteTarget) {
          initMeta.executionTarget = cwd ? { ...execTarget, cwd } : execTarget;
        } else if (body.executionTarget !== undefined || initMeta.executionTarget !== undefined) {
          const resolved = await resolveConversationExecutionTarget(identity, pool, {
            cwd,
            projectId,
            executionTarget: body.executionTarget !== undefined ? body.executionTarget : initMeta.executionTarget,
            meta: initMeta,
          });
          cwd = resolved.cwd;
          projectId = resolved.projectId;
          initMeta = resolved.meta;
        }
        const conv = notebook.createConversation({
          title: body.title || 'New conversation',
          cwd,
          projectId,
          ownerId: uid,
          ownerAccount: pool.accountName,
          modeKey: body.modeKey || '',
          meta: initMeta,
        });
        notifySynced(conv.id);
        return sendJson(res, 201, { conversation: conv });
      }

      if (method === 'GET' && pathname === '/api/v2/search') {
        const q = u.searchParams.get('q') || '';
        const raw = notebook.search(q, 60, { ownerId: null });
        const conversations = (raw.conversations || []).filter(c => canSeeConversation(identity, c)).slice(0, 30);
        const imported = isGuest(identity)
          ? []
          : notebook.listImportedIndex({ query: q, ownerId: uid, includeLegacyUnowned: ownerTier, limit: 30 });
        return sendJson(res, 200, { conversations, imported });
      }

      if (method === 'GET' && pathname === '/api/v2/imported') {
        if (isGuest(identity)) return sendJson(res, 200, { items: [] });
        // Trigger non-blocking incremental scan so external terminal sessions stay fresh.
        scanExternalFor(identity, { force: false }).catch(() => {});
        const q = u.searchParams.get('q') || '';
        const harness = u.searchParams.get('harness') || null;
        return sendJson(res, 200, {
          items: notebook.listImportedIndex({ query: q, harness, ownerId: uid, includeLegacyUnowned: ownerTier, limit: 250 }),
        });
      }

      if (method === 'POST' && pathname === '/api/v2/imported/scan') {
        if (isGuest(identity)) return sendJson(res, 403, { error: 'Not available to guests.' });
        const resScan = await scanExternalFor(identity, { force: true });
        return sendJson(res, 200, {
          ...resScan,
          items: notebook.listImportedIndex({ ownerId: uid, includeLegacyUnowned: ownerTier, limit: 250 }),
        });
      }

      if (method === 'POST' && pathname === '/api/v2/imported/open') {
        if (isGuest(identity)) return sendJson(res, 403, { error: 'Not available to guests.' });
        const pool = await getPool(identity);
        const body = await readJsonBody(req);
        const sourceKey = String(body.sourceKey || '');
        const existing = notebook.getConversationBySourceKey(sourceKey, uid)
          || notebook.getConversationBySourceKey(sourceKey, null);
        if (existing && canSeeConversation(identity, existing)) {
          await syncNativeForConversation(identity, existing);
          return sendJson(res, 200, { conversation: notebook.getConversation(existing.id) });
        }
        const entry = notebook.getImportedEntry(sourceKey);
        if (!entry || (entry.ownerId && entry.ownerId !== uid && !ownerTier)) {
          return sendJson(res, 404, { error: 'Imported conversation not found.' });
        }
        const parsed = await pool.hands.call('parseExternalSession', [entry.harness, entry.sourcePath, { mtimeMs: entry.mtimeMs }]);
        const conv = notebook.importParsedConversation(entry, parsed, { ownerId: uid, ownerAccount: pool.accountName });
        notifySynced(conv.id);
        return sendJson(res, 200, { conversation: conv });
      }

      if (method === 'POST' && pathname === '/api/v2/open-subagent') {
        if (isGuest(identity)) return sendJson(res, 403, { error: 'Not available to guests.' });
        const pool = await getPool(identity);
        const body = await readJsonBody(req);
        const agentId = String(body.agentId || 'agy');
        const sessionId = String(body.sessionId || '').trim();
        if (!sessionId) return sendJson(res, 400, { error: 'Missing subagent sessionId.' });
        const found = await pool.hands.call('resolveSubagentSession', [agentId, sessionId]);
        if (!found || !found.sourcePath) {
          return sendJson(res, 404, { error: 'Subagent conversation file not found yet.' });
        }
        const existing = notebook.getConversationBySourceKey(found.sourceKey, uid)
          || notebook.getConversationBySourceKey(found.sourceKey, null);
        if (existing && canSeeConversation(identity, existing)) {
          await syncNativeForConversation(identity, existing, { force: true });
          return sendJson(res, 200, { conversation: notebook.getConversation(existing.id) });
        }
        const parsed = await pool.hands.call('parseExternalSession', [found.harness, found.sourcePath, { mtimeMs: found.mtimeMs, accountId: found.accountId }]);
        const title = String(body.title || (parsed && parsed.meta && parsed.meta.title) || 'Subagent').slice(0, 140);
        const cwd = (parsed && parsed.meta && parsed.meta.cwd) || String(body.cwd || '');
        const projectId = syncProjectName(cwd, body.projectId || '');
        const conv = notebook.importParsedConversation({
          ...found,
          title,
          cwd,
          projectId,
        }, parsed, { ownerId: uid, ownerAccount: pool.accountName });
        notifySynced(conv.id);
        return sendJson(res, 200, { conversation: conv });
      }

      // Open/import any v1 conversation key directly into v2 (preserving full Pi tree + syncing external turns!)
      if (method === 'POST' && pathname === '/api/v2/open-v1') {
        const body = await readJsonBody(req);
        const v1Key = String(body.key || '');
        if (!v1Key || typeof resolveV1Session !== 'function') {
          return sendJson(res, 400, { error: 'Missing conversation key.' });
        }
        const info = await resolveV1Session(identity, v1Key);
        if (!info) return sendJson(res, 404, { error: 'Conversation not found or access denied.' });
        const existing = notebook.getConversationBySourceKey(info.sourceKey, uid)
          || notebook.getConversationBySourceKey(info.sourceKey, null);
        if (existing && canSeeConversation(identity, existing)) {
          const snap = notebook.getConversationSnapshot(existing.id, { externalizeImages: true });
          triggerBackgroundNativeSync(identity, existing);
          return sendJson(res, 200, { ...snap, canAct: canActOnConversation(identity, existing) });
        }
        const principal = principalFor(identity, { project: info.projectId || null });
        const viewerAccount = extractAccountName(principal);
        const guest = !!(principal && principal.guest) || isGuest(identity);
        const isForeignFile = guest || (info.ownerAccount !== undefined && info.ownerAccount !== viewerAccount);
        let parsed = null;
        if (!isForeignFile) {
          try {
            const pool = await getPool(identity, { project: info.projectId || null });
            parsed = await pool.hands.call('parseExternalSession', [info.harness, info.sourcePath, { mtimeMs: info.mtimeMs }]);
          } catch {}
        }
        if (!parsed && typeof parseV1CachedSession === 'function') {
          parsed = await parseV1CachedSession(v1Key);
        }
        if (!parsed) {
          const pool = await getPool(identity, { project: info.projectId || null });
          parsed = await pool.hands.call('parseExternalSession', [info.harness, info.sourcePath, { mtimeMs: info.mtimeMs }]);
        }
        const convOwnerId = info.ownerId || uid;
        const convOwnerAccount = info.ownerAccount !== undefined ? info.ownerAccount : viewerAccount;
        const conv = notebook.importParsedConversation({ ...info, v1Key }, parsed, {
          ownerId: convOwnerId,
          ownerAccount: convOwnerAccount,
        });
        notifySynced(conv.id);
        const snap = notebook.getConversationSnapshot(conv.id, { externalizeImages: true });
        return sendJson(res, 200, { ...snap, canAct: canActOnConversation(identity, conv) });
      }

      // Universal cross-harness delegations (/api/v2/delegations/*)
      if (method === 'GET' && pathname === '/api/v2/delegations/agents') {
        const cwd = u.searchParams.get('cwd') || null;
        const refresh = u.searchParams.get('refresh') === '1';
        const provider = u.searchParams.get('provider') || '';
        const filter = u.searchParams.get('filter') || '';
        const remoteNodeId = u.searchParams.get('nodeId') || '';
        const remoteTarget = remoteNodeId
          ? normalizeExecutionTarget({ kind: 'remote-node', nodeId: remoteNodeId, ...(cwd ? { cwd } : {}) }, { strict: true })
          : null;
        if (remoteTarget) authorizeRemoteTarget(identity, remoteTarget);
        const proj = (!remoteTarget && cwd) ? syncProjectName(cwd, '') : null;
        const pool = await getPool(identity, { project: proj || null });
        let agents = await delegations.listAvailableAgents(pool.coordinator, {
          cwd, refresh, provider, filter,
          ...(remoteTarget ? { executionTarget: remoteTarget, identity } : {}),
        });
        if (pool.isGuest) agents = agents.filter(a => a.agentId === 'pi');
        const favorites = pool.isGuest
          ? delegations.getFavorites().filter(f => f.agent === 'pi')
          : delegations.getFavorites();
        const remoteNodes = (!pool.isGuest && remoteHandsRegistry)
          ? remoteHandsRegistry.listNodesFor(identity).filter(n => n.canUse)
          : [];
        return sendJson(res, 200, { agents, favorites, remoteNodes });
      }

      if (method === 'POST' && pathname === '/api/v2/delegations') {
        const body = await readJsonBody(req);
        const parentConv = delegations.resolveParentConversation({
          parentConversationId: body.parentConversationId || body.conversationId || null,
          session: body.session || null,
          nativeSessionId: body.nativeSessionId || null,
        });
        if (!parentConv) {
          return sendJson(res, 404, { error: 'Parent conversation not found. Pass parentConversationId or run inside a Chattering v2 conversation.' });
        }
        assertCanAct(identity, parentConv.id);
        const requestedExecTarget = parseRequestedExecutionTarget(body, parentConv);
        const isRemoteTarget = isRemoteExecutionTarget(requestedExecTarget);
        if (isRemoteTarget) {
          authorizeRemoteTarget(identity, requestedExecTarget);
        }
        const explicitCwd = body.cwd ? String(body.cwd).trim() : (isRemoteTarget && requestedExecTarget.cwd ? String(requestedExecTarget.cwd).trim() : '');
        const childCwd = explicitCwd || (isRemoteTarget ? '' : (parentConv.cwd || ''));
        const cwdChanged = Boolean(explicitCwd && explicitCwd !== String(parentConv.cwd || '').trim());
        if (!isRemoteTarget && cwdChanged) {
          const right = String(body.accessMode || body.access_mode || '').toLowerCase() === 'look' ? 'see' : 'act';
          checkWorkspaceAccess(identity, explicitCwd, '', right);
        }
        let convProj = '';
        let memoryCwd = childCwd;
        if (body.projectId) {
          convProj = String(body.projectId).trim();
        } else if (cwdChanged) {
          const namedFromCwd = typeof resolveProjectName === 'function' ? resolveProjectName(childCwd, '') : '';
          if (namedFromCwd) {
            convProj = namedFromCwd;
          } else if (typeof resolveProjectName === 'function') {
            // `childCwd` did not map to another known project (e.g. an isolated git worktree under ~/.cache or /tmp):
            // inherit the parent's project identity for hub memory while keeping `cwd` at the worktree!
            convProj = parentConv.projectId || (await resolveProjectFor(identity, { cwd: parentConv.cwd, conv: parentConv }));
            if (parentConv.cwd) memoryCwd = parentConv.cwd;
          } else {
            convProj = path.basename(childCwd) || parentConv.projectId || '';
          }
        } else {
          convProj = await resolveProjectFor(identity, { cwd: childCwd, projectId: parentConv.projectId, conv: parentConv });
          memoryCwd = parentConv.cwd || childCwd;
        }
        const pool = await getPool(identity, { project: convProj || null });
        const authorUser = identity && identity.user
          ? { id: String(identity.user.id), name: String(identity.user.name || '') }
          : null;
        const reqProjectMemory = body.projectMemory !== undefined ? body.projectMemory : body.project_memory;
        const resDel = await delegations.spawnDelegation({
          parentConversationId: parentConv.id,
          parentNodeId: body.parentNodeId || null,
          parentToolCallId: body.parentToolCallId || null,
          parentAgentId: body.parentAgentId || '',
          parentAccessMode: body.parentAccessMode || '',
          title: body.title || '',
          role: body.role || '',
          prompt: body.prompt || '',
          agentId: body.agentId || body.agent || '',
          accountId: body.accountId || body.account || '',
          modelId: body.modelId || body.model || null,
          effort: body.effort || 'normal',
          accessMode: body.accessMode || body.access_mode || '',
          cwd: childCwd,
          memoryCwd,
          projectId: convProj,
          area: body.area || '',
          ...(reqProjectMemory !== undefined ? { projectMemory: reqProjectMemory } : {}),
          modeKey: body.modeKey || '',
          favorite: body.favorite != null ? body.favorite : null,
          topN: body.topN != null ? body.topN : (body.top_n != null ? body.top_n : null),
          notifyParent: body.notifyParent || body.notify_parent || body.notify || 'batch',
          batchId: body.batchId || body.batch_id || null,
          wait: Boolean(body.wait),
          timeoutMs: body.timeoutMs != null ? Number(body.timeoutMs) : (body.timeoutSec != null ? Number(body.timeoutSec) * 1000 : undefined),
          signal: requestAbortSignal(req, res),
          coordinator: pool.coordinator,
          ownerId: uid,
          ownerAccount: pool.accountName,
          authorUser,
          identity,
          executionTarget: requestedExecTarget,
          onBeforeLaunch: async ({ target, executionTarget: effTarget }) => {
            await ensureRunPrereqs(identity, pool, parentConv, [target], { executionTarget: effTarget });
          },
          loadProjectMemory: opts => (isRemoteTarget ? Promise.resolve(null) : loadProjectMemoryPart(identity, { ...opts, pool })),
        });
        return sendJson(res, 201, resDel);
      }

      if (method === 'GET' && pathname === '/api/v2/delegations') {
        const qConvId = u.searchParams.get('conversationId') || u.searchParams.get('parentConversationId') || u.searchParams.get('rootConversationId') || '';
        const qSess = u.searchParams.get('session') || '';
        const qNative = u.searchParams.get('nativeSessionId') || '';
        const conv = delegations.resolveParentConversation({
          parentConversationId: qConvId || null,
          session: qSess || null,
          nativeSessionId: qNative || null,
        });
        if (!conv) return sendJson(res, 404, { error: 'Conversation not found.' });
        assertCanSee(identity, conv.id);
        const graph = notebook.getDelegationGraphForConversation(conv.id);
        const text = delegations.formatStatusText(graph);
        return sendJson(res, 200, { graph, text });
      }

      if (method === 'POST' && pathname === '/api/v2/delegations/wait') {
        const body = await readJsonBody(req);
        const ids = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean) : (body.id ? [String(body.id)] : []);
        let parentConv = null;
        if (body.parentConversationId || body.conversationId || body.session || body.nativeSessionId) {
          parentConv = delegations.resolveParentConversation({
            parentConversationId: body.parentConversationId || body.conversationId || null,
            session: body.session || null,
            nativeSessionId: body.nativeSessionId || null,
          });
          if (parentConv) assertCanSee(identity, parentConv.id);
        }
        for (const id of ids) {
          const d = notebook.getDelegation(id);
          if (!d) return sendJson(res, 404, { error: `Delegation not found: ${id}` });
          assertCanSee(identity, d.parentConversationId);
        }
        const out = await delegations.waitForDelegations({
          ids,
          parentConversationId: parentConv ? parentConv.id : null,
          mode: body.mode || 'all',
          timeoutMs: body.timeoutMs != null ? Number(body.timeoutMs) : (body.timeoutSec != null ? Number(body.timeoutSec) * 1000 : undefined),
          signal: requestAbortSignal(req, res),
        });
        return sendJson(res, 200, out);
      }

      let dm = /^\/api\/v2\/delegations\/([^/]+)(?:\/(.*))?$/.exec(pathname);
      if (dm) {
        const delId = decodeURIComponent(dm[1]);
        const dsub = dm[2] || '';
        const del = notebook.getDelegation(delId);
        if (!del) return sendJson(res, 404, { error: 'Delegation not found.' });
        assertCanSee(identity, del.childConversationId);

        if (!dsub && method === 'GET') {
          const graph = notebook.getDelegationGraphForConversation(del.childConversationId);
          const enriched = (graph && graph.delegations && graph.delegations.find(x => x.id === del.id))
            || notebook._enrichDelegationStats(del);
          return sendJson(res, 200, {
            delegation: enriched,
            graph,
            text: delegations.formatStatusText(graph, del.id),
          });
        }
        if (dsub === 'transcript' && method === 'GET') {
          const includeTools = u.searchParams.get('includeTools') !== '0';
          const tail = u.searchParams.get('tail') ? Number(u.searchParams.get('tail')) : 20;
          const offset = u.searchParams.get('offset') ? Number(u.searchParams.get('offset')) : 0;
          const maxChars = u.searchParams.get('maxChars') ? Number(u.searchParams.get('maxChars')) : undefined;
          const result = delegations.readDelegationTranscript(del.id, { includeTools, tail, offset, maxChars });
          return sendJson(res, 200, result);
        }

        // Mutating routes require act permission on parent/child conversation
        assertCanAct(identity, del.childConversationId);

        if (dsub === 'send' && method === 'POST') {
          const body = await readJsonBody(req);
          const childConv = notebook.getConversation(del.childConversationId);
          const execTarget = parseRequestedExecutionTarget(body, childConv);
          if (isRemoteExecutionTarget(execTarget)) authorizeRemoteTarget(identity, execTarget);
          const convProj = await resolveProjectFor(identity, { cwd: childConv && childConv.cwd, projectId: childConv && childConv.projectId, conv: childConv });
          const pool = await getPool(identity, { project: convProj || null });
          const authorUser = identity && identity.user
            ? { id: String(identity.user.id), name: String(identity.user.name || '') }
            : null;
          const out = await delegations.sendToDelegation(del.id, {
            message: body.message || body.text || body.prompt || '',
            agentId: body.agentId || body.agent || '',
            accountId: body.accountId || body.account || '',
            modelId: body.modelId || body.model || null,
            effort: body.effort || '',
            accessMode: body.accessMode || body.access_mode || '',
            wait: Boolean(body.wait),
            timeoutMs: body.timeoutMs != null ? Number(body.timeoutMs) : (body.timeoutSec != null ? Number(body.timeoutSec) * 1000 : undefined),
            signal: requestAbortSignal(req, res),
            coordinator: pool.coordinator,
            authorUser,
            identity,
            executionTarget: execTarget,
            onBeforeLaunch: async ({ target, executionTarget: effTarget }) => {
              await ensureRunPrereqs(identity, pool, childConv, [target], { executionTarget: effTarget });
            },
          });
          return sendJson(res, 200, out);
        }
        if (dsub === 'control' && method === 'POST') {
          const body = await readJsonBody(req);
          const out = await delegations.controlDelegation(del.id, body.action, {
            stopConversation: stopConversationAcrossPools,
          });
          return sendJson(res, 200, out);
        }
        if (dsub === 'review' && method === 'POST') {
          const body = await readJsonBody(req);
          const out = delegations.reviewDelegation(del.id, {
            review: body.review || body.decision || '',
            note: body.note || body.evidence || '',
          });
          return sendJson(res, 200, out);
        }
      }

      // Universal Goal & Cross-Pollinating Autoresearch routes (/api/v2/goals/*)
      if (method === 'GET' && pathname === '/api/v2/goals/context') {
        const conv = delegations.resolveParentConversation({
          parentConversationId: u.searchParams.get('conversationId') || u.searchParams.get('parentConversationId') || null,
          session: u.searchParams.get('session') || null,
          nativeSessionId: u.searchParams.get('nativeSessionId') || null,
        });
        if (!conv) return sendJson(res, 404, { error: 'Conversation not found.' });
        assertCanSee(identity, conv.id);
        const goal = notebook.getGoalByConversation(conv.id);
        const attempts = goal ? notebook.listGoalAttempts(goal.id) : [];
        return sendJson(res, 200, {
          goal,
          attempts,
          text: goals.getGoalContextText(conv.id),
        });
      }

      if (method === 'POST' && pathname === '/api/v2/goals/progress') {
        const body = await readJsonBody(req);
        const conv = delegations.resolveParentConversation({
          parentConversationId: body.conversationId || body.parentConversationId || null,
          session: body.session || null,
          nativeSessionId: body.nativeSessionId || null,
        });
        if (!conv) return sendJson(res, 404, { error: 'Conversation not found.' });
        assertCanAct(identity, conv.id);
        const out = goals.reportProgress({
          conversationId: conv.id,
          currentWork: body.currentWork ?? body.current_work ?? '',
          nextWork: body.nextWork ?? body.next_work ?? '',
          percentComplete: body.percentComplete ?? body.percent_complete ?? null,
          hypothesis: body.hypothesis ?? '',
          keyInsight: body.keyInsight ?? body.key_insight ?? '',
          snoozeMinutes: body.snoozeMinutes ?? body.snooze_minutes ?? null,
        });
        return sendJson(res, 200, out);
      }

      if (method === 'POST' && pathname === '/api/v2/goals/complete') {
        const body = await readJsonBody(req);
        const conv = delegations.resolveParentConversation({
          parentConversationId: body.conversationId || body.parentConversationId || null,
          session: body.session || null,
          nativeSessionId: body.nativeSessionId || null,
        });
        if (!conv) return sendJson(res, 404, { error: 'Conversation not found.' });
        assertCanAct(identity, conv.id);
        const out = goals.declareOutcome({
          conversationId: conv.id,
          status: body.status || 'complete',
          summary: body.summary || '',
          evidence: body.evidence || '',
        });
        return sendJson(res, 200, out);
      }

      const gm = /^\/api\/v2\/goals\/([^/]+)(?:\/(.*))?$/.exec(pathname);
      if (gm) {
        const goalId = decodeURIComponent(gm[1]);
        const gsub = gm[2] || '';
        const goal = notebook.getGoal(goalId);
        if (!goal) return sendJson(res, 404, { error: 'Goal not found.' });
        assertCanSee(identity, goal.conversationId);

        if (!gsub && method === 'GET') {
          const attempts = notebook.listGoalAttempts(goal.id);
          return sendJson(res, 200, {
            goal,
            attempts,
            text: goals.getGoalContextText(goal.conversationId),
          });
        }

        const goalConv = assertCanAct(identity, goal.conversationId);

        if (!gsub && method === 'PATCH') {
          const body = await readJsonBody(req);
          const { pool } = await buildGoalRuntimeCtx(identity, goalConv);
          const out = await goals.editGoal(goal.id, body, {
            allowNonPi: !pool.isGuest,
            coordinator: pool.coordinator,
          });
          return sendJson(res, 200, out);
        }
        if (gsub === 'pause' && method === 'POST') {
          const out = await goals.pauseGoal(goal.id, { stopConversation: stopConversationAcrossPools });
          return sendJson(res, 200, out);
        }
        if (gsub === 'resume' && method === 'POST') {
          if (goalConv.cwd) checkWorkspaceAccess(identity, goalConv.cwd, '', 'act');
          const { runtimeCtx } = await buildGoalRuntimeCtx(identity, goalConv);
          const out = await goals.resumeGoal(goal.id, runtimeCtx);
          return sendJson(res, 200, out);
        }
        if (gsub === 'crossover' && method === 'POST') {
          if (goalConv.cwd) checkWorkspaceAccess(identity, goalConv.cwd, '', 'act');
          const body = await readJsonBody(req);
          const { runtimeCtx } = await buildGoalRuntimeCtx(identity, goalConv);
          const out = await goals.triggerCrossover(goal.id, {
            attemptIds: Array.isArray(body.attemptIds) ? body.attemptIds.map(String) : [],
            target: body.target || null,
            ...runtimeCtx,
          });
          return sendJson(res, 200, out);
        }
        if (gsub === 'apply' && method === 'POST') {
          if (goalConv.cwd) checkWorkspaceAccess(identity, goalConv.cwd, '', 'act');
          const body = await readJsonBody(req);
          const { pool } = await buildGoalRuntimeCtx(identity, goalConv);
          const out = await goals.applyChampion(goal.id, {
            hands: pool.hands,
            attemptId: body.attemptId || null,
          });
          return sendJson(res, 200, out);
        }
        if (!gsub && method === 'DELETE') {
          const { pool } = await buildGoalRuntimeCtx(identity, goalConv);
          const out = await goals.clearGoal(goal.id, {
            hands: pool.hands,
            stopConversation: stopConversationAcrossPools,
          });
          return sendJson(res, 200, out);
        }
      }

      // Compute Graph Orchestration routes (/api/v2/graphs/*)
      if (method === 'GET' && pathname === '/api/v2/graphs/seats') {
        const cwd = String(u.searchParams.get('cwd') || '').trim();
        const projectId = String(u.searchParams.get('projectId') || '').trim();
        if (cwd) checkWorkspaceAccess(identity, cwd, '', 'see');
        const { pool, project, runtimeCtx } = await buildGraphRuntimeCtx(identity, { cwd, projectId });
        if (pool.isGuest && !project) {
          return sendJson(res, 200, { recommended: [], other: [] });
        }
        const seats = await graphs.getRecommendedSeats(runtimeCtx, cwd);
        return sendJson(res, 200, seats);
      }

      if (method === 'GET' && pathname === '/api/v2/graphs/runs') {
        const conversationId = u.searchParams.get('conversationId') || null;
        const projectId = u.searchParams.get('projectId') || null;
        const limit = Number(u.searchParams.get('limit') || 30);
        if (conversationId) assertCanSee(identity, conversationId);
        const visible = graphs.listRuns({ conversationId, projectId, limit: Math.min(200, Math.max(1, limit) * 2) })
          .filter(r => canSeeGraphRun(identity, r))
          .slice(0, Math.max(1, Math.min(100, limit)));
        return sendJson(res, 200, { runs: visible });
      }

      if (method === 'POST' && pathname === '/api/v2/graphs/runs') {
        const body = await readJsonBody(req);
        if (typeof assertWithinBudget === 'function') assertWithinBudget(identity);
        let parentConv = null;
        if (body.conversationId) {
          parentConv = assertCanAct(identity, String(body.conversationId));
        }
        const cwd = String(body.cwd || (parentConv && parentConv.cwd) || '').trim();
        const projectId = String(body.projectId || (parentConv && parentConv.projectId) || '').trim();
        if (cwd) checkWorkspaceAccess(identity, cwd, '', 'act');
        const { pool, project, runtimeCtx } = await buildGraphRuntimeCtx(identity, { cwd, projectId, conv: parentConv });
        if (pool.isGuest && !project) {
          return sendJson(res, 403, { error: 'Guests can only run Compute Graphs inside a shared workspace project.' });
        }
        const out = await graphs.startRun({
          goal: body.goal,
          cwd,
          projectId: project,
          conversationId: parentConv ? parentConv.id : null,
          sizing: body.sizing || 'auto',
          pauseAtGate: Boolean(body.pauseAtGate),
          autoApply: Boolean(body.autoApply),
          webSearch: body.webSearch,
          offline: Boolean(body.offline),
          maxBudgetUsd: body.maxBudgetUsd,
          maxConcurrency: body.maxConcurrency,
          freshHarvest: Boolean(body.freshHarvest),
          planHarness: body.planHarness || null,
          planModel: body.planModel || null,
          planAccountId: body.planAccountId || null,
          implementHarness: body.implementHarness || null,
          implementModel: body.implementModel || null,
          implementAccountId: body.implementAccountId || null,
          simplifyHarness: body.simplifyHarness || null,
          simplifyModel: body.simplifyModel || null,
          presentModel: body.presentModel || null,
          skipSimplify: Boolean(body.skipSimplify),
          skipAudit: Boolean(body.skipAudit),
          multiModelVision: body.multiModelVision === true || body.multiModelVision === false ? body.multiModelVision : 'auto',
          maxRepairRounds: body.maxRepairRounds,
          roster: Array.isArray(body.roster) ? body.roster : [],
          ...runtimeCtx,
        });
        return sendJson(res, 201, out);
      }

      const cgm = /^\/api\/v2\/graphs\/runs\/([^/]+)(?:\/(.*))?$/.exec(pathname);
      if (cgm) {
        const runId = decodeURIComponent(cgm[1]);
        const cgsub = cgm[2] || '';

        if (!cgsub && method === 'GET') {
          assertCanSeeGraphRun(identity, runId);
          const includePayloads = u.searchParams.get('includePayloads') === '1';
          const detail = graphs.getRunDetail(runId, { includeOutputs: true, includeArtifactPayloads: includePayloads });
          return sendJson(res, 200, detail);
        }

        const run = assertCanActOnGraphRun(identity, runId);

        if (cgsub === 'artifacts' && method === 'POST') {
          const body = await readJsonBody(req);
          const out = graphs.submitArtifact({
            runId: run.id,
            nodeId: body.nodeId || body.node_id || '',
            name: body.name,
            payload: body.payload,
            conversationId: body.conversationId || null,
          });
          return sendJson(res, 200, out);
        }
        if (cgsub === 'approve' && method === 'POST') {
          const body = await readJsonBody(req);
          if (run.cwd) checkWorkspaceAccess(identity, run.cwd, '', 'act');
          const { runtimeCtx } = await buildGraphRuntimeCtx(identity, { cwd: run.cwd, projectId: run.projectId });
          const out = await graphs.approveGate(run.id, { patch: body.patch || (body.visionPlan ? { visionPlan: body.visionPlan } : null) }, runtimeCtx);
          return sendJson(res, 200, out);
        }
        if (cgsub === 'cancel' && method === 'POST') {
          const body = await readJsonBody(req);
          const out = await graphs.cancelRun(run.id, { reason: body.reason || 'Cancelled by user' });
          return sendJson(res, 200, out);
        }
        if (cgsub === 'resume' && method === 'POST') {
          const body = await readJsonBody(req);
          if (run.cwd) checkWorkspaceAccess(identity, run.cwd, '', 'act');
          if (typeof assertWithinBudget === 'function') assertWithinBudget(identity);
          const { runtimeCtx } = await buildGraphRuntimeCtx(identity, { cwd: run.cwd, projectId: run.projectId });
          const out = await graphs.resumeRun(run.id, runtimeCtx, {
            retryFailed: body.retryFailed !== false,
            ...('maxBudgetUsd' in body ? { maxBudgetUsd: body.maxBudgetUsd } : {}),
            ...('roster' in body && Array.isArray(body.roster) ? { roster: body.roster } : {}),
          });
          return sendJson(res, 200, out);
        }
        if (cgsub === 'apply' && method === 'POST') {
          const body = await readJsonBody(req);
          if (run.cwd) checkWorkspaceAccess(identity, run.cwd, '', 'act');
          const { pool } = await buildGraphRuntimeCtx(identity, { cwd: run.cwd, projectId: run.projectId });
          const out = await graphs.applyRun(run.id, {
            hands: pool.hands,
            allowDirty: Boolean(body.allowDirty),
          });
          return sendJson(res, 200, out);
        }
      }

      // Approvals
      let m = /^\/api\/v2\/approvals\/([^/]+)\/respond$/.exec(pathname);
      if (m && method === 'POST') {
        const approvalId = decodeURIComponent(m[1]);
        const apr = notebook.getApproval(approvalId);
        if (!apr) return sendJson(res, 404, { error: 'Approval request not found.' });
        const conv = assertCanAct(identity, apr.conversationId);
        const convProj = await resolveProjectFor(identity, { cwd: conv.cwd, projectId: conv.projectId, conv });
        const pool = await getPool(identity, { project: convProj || null });
        const body = await readJsonBody(req);
        const approval = await pool.coordinator.respondApproval(approvalId, body.choiceId, body.extra || {});
        return sendJson(res, 200, { approval });
      }

      // Single conversation routes
      m = /^\/api\/v2\/conversations\/([^/]+)(?:\/(.*))?$/.exec(pathname);
      if (m) {
        const convId = decodeURIComponent(m[1]);
        const sub = m[2] || '';
        const conv = assertCanSee(identity, convId);
        const convProj = syncProjectName(conv.cwd, conv.projectId, conv);
        const needPool = () => getPool(identity, { project: convProj || null });

        if (!sub && method === 'GET') {
          const syncParam = u.searchParams.get('sync');
          if (syncParam === '1') {
            await syncNativeForConversation(identity, conv);
          } else if (syncParam !== '0') {
            triggerBackgroundNativeSync(identity, conv);
          }
          const snap = enrichSnapshotAuthors(notebook.getConversationSnapshot(convId, { externalizeImages: true }));
          const srCfg = (typeof getStepRibbonConfig === 'function' ? getStepRibbonConfig() : null) || {};
          return sendJson(res, 200, {
            ...snap,
            canAct: canActOnConversation(identity, conv),
            stepRibbonConfig: {
              enabled: Boolean(srCfg.on),
              modelLabel: String(srCfg.modelLabel || ''),
              available: typeof runAiProgram === 'function',
            },
          });
        }
        const imgMatch = method === 'GET' ? /^nodes\/([^/]+)\/images\/(\d+)$/.exec(sub) : null;
        if (imgMatch) {
          const node = notebook.getNode(decodeURIComponent(imgMatch[1]));
          if (!node || node.conversationId !== convId) {
            return sendJson(res, 404, { error: 'Image not found.' });
          }
          const img = extractNodeImage(node, Number(imgMatch[2]));
          if (!img) return sendJson(res, 404, { error: 'Image not found.' });
          res.writeHead(200, {
            'Content-Type': img.mimeType,
            'Content-Length': img.buffer.length,
            'Cache-Control': 'private, max-age=31536000, immutable',
            'X-Content-Type-Options': 'nosniff',
          });
          res.end(img.buffer);
          return;
        }
        if (sub === 'raw-terminal' && method === 'POST') {
          const pool = await needPool();
          const body = await readJsonBody(req);
          const rawAgentId = body.agentId || 'agy';
          const rawAccountId = body.accountId || 'default';
          const binding = conv.headNodeId
            ? notebook.getNativeBinding(convId, rawAgentId, rawAccountId, conv.headNodeId, { osAccount: pool.accountName })
            : null;
          const cmd = await pool.hands.call('rawTerminalCommand', [{
            agentId: rawAgentId,
            accountId: rawAccountId,
            cwd: conv.cwd,
            nativeSessionId: binding ? binding.nativeSessionId : null,
          }]);
          if (binding && binding.nativeSessionPath) {
            const nextMeta = {
              ...(conv.meta || {}),
              rawTerminalSession: {
                harness: rawAgentId,
                accountId: rawAccountId,
                sessionId: binding.nativeSessionId || null,
                sourcePath: binding.nativeSessionPath,
              },
            };
            notebook.updateConversation(convId, { meta: nextMeta });
          }
          return sendJson(res, 200, cmd);
        }

        if (sub === 'context-inspect' && method === 'GET') {
          const pool = await needPool();
          const pathNodes = conv.headNodeId ? notebook.getPathToNode(convId, conv.headNodeId) : [];
          const lastAsst = [...pathNodes].reverse().find(n => n && (n.kind === 'assistant' || n.kind === 'merge'));
          const latestBind = notebook.getLatestNativeBinding(convId, { osAccount: pool.accountName });
          let harness = (lastAsst && lastAsst.agentId) || (latestBind && latestBind.agentId) || '';
          let nativeSessionId = (latestBind && latestBind.nativeSessionId) || '';
          let nativeSessionPath = (latestBind && latestBind.nativeSessionPath) || '';
          if (!nativeSessionPath && conv.sourceKey && conv.sourceKey.includes(':')) {
            const idx = conv.sourceKey.indexOf(':');
            if (!harness) harness = conv.sourceKey.slice(0, idx);
            nativeSessionPath = conv.sourceKey.slice(idx + 1);
          }
          // Guests and non-owners never read another OS account's private native session files.
          const isSameOwner = isOwner(identity) || (conv.ownerId && conv.ownerId === ownerIdOf(identity));
          if (!isSameOwner || (conv.ownerAccount && pool.accountName !== conv.ownerAccount && !conv.sourceKey)) {
            nativeSessionPath = '';
          }
          const modeObj = conv.modeKey ? resolveMode(conv.modeKey) : null;
          const report = await pool.hands.call('inspectConversationContext', [{
            harness,
            nativeSessionId,
            nativeSessionPath,
            modelId: (lastAsst && (lastAsst.modelId || lastAsst.modelLabel)) || '',
            modeKey: conv.modeKey || '',
            modeLabel: (modeObj && modeObj.label) || '',
            modeInstructions: (modeObj && modeObj.instructions) || '',
            notebookNodes: pathNodes,
          }], 15000);
          return sendJson(res, 200, { report });
        }

        if ((sub === 'trace' || sub === 'trace/wire') && method === 'GET') {
          const pool = await needPool();
          const pathNodes = conv.headNodeId ? notebook.getPathToNode(convId, conv.headNodeId) : [];
          const lastAsst = [...pathNodes].reverse().find(n => n && (n.kind === 'assistant' || n.kind === 'merge'));
          const latestBind = notebook.getLatestNativeBinding(convId, { osAccount: pool.accountName });
          let harness = (lastAsst && lastAsst.agentId) || (latestBind && latestBind.agentId) || '';
          let nativeSessionId = (latestBind && latestBind.nativeSessionId) || '';
          let nativeSessionPath = (latestBind && latestBind.nativeSessionPath) || '';
          if (!nativeSessionPath && conv.sourceKey && conv.sourceKey.includes(':')) {
            const idx = conv.sourceKey.indexOf(':');
            if (!harness) harness = conv.sourceKey.slice(0, idx);
            nativeSessionPath = conv.sourceKey.slice(idx + 1);
          }
          // Guests and non-owners never read another OS account's private native session files.
          const isSameOwner = isOwner(identity) || (conv.ownerId && conv.ownerId === ownerIdOf(identity));
          if (!isSameOwner || (conv.ownerAccount && pool.accountName !== conv.ownerAccount && !conv.sourceKey)) {
            nativeSessionPath = '';
          }
          const modeObj = conv.modeKey ? resolveMode(conv.modeKey) : null;
          const callParam = u.searchParams.get('call');
          const callIdx = callParam != null && callParam !== '' && Number.isFinite(Number(callParam)) ? Number(callParam) : null;
          const format = u.searchParams.get('format') || null;
          const sectionId = u.searchParams.get('section') || null;
          const spec = {
            harness,
            nativeSessionId,
            nativeSessionPath,
            modelId: (lastAsst && (lastAsst.modelId || lastAsst.modelLabel)) || '',
            modeKey: conv.modeKey || '',
            modeLabel: (modeObj && modeObj.label) || '',
            modeInstructions: (modeObj && modeObj.instructions) || '',
            notebookNodes: pathNodes,
            callIdx,
            format,
            sectionId,
          };
          if (sub === 'trace/wire') {
            const wire = await pool.hands.call('inspectConversationTraceWire', [spec], 25000);
            return sendJson(res, 200, { wire });
          }
          const trace = await pool.hands.call('inspectConversationTrace', [spec], 20000);
          return sendJson(res, 200, { trace });
        }

        if (sub === 'delegations' && method === 'GET') {
          const graph = notebook.getDelegationGraphForConversation(convId);
          return sendJson(res, 200, { graph });
        }

        if (sub === 'goal' && method === 'GET') {
          const goal = notebook.getGoalByConversation(convId);
          const attempts = goal ? notebook.listGoalAttempts(goal.id) : [];
          return sendJson(res, 200, {
            goal,
            attempts,
            text: goals.getGoalContextText(convId),
          });
        }

        if (sub === 'watch' && method === 'GET') {
          const convKey = 'v2:' + convId;
          if (!watchHooks || typeof watchHooks.getWatch !== 'function') {
            return sendJson(res, 200, { convId, key: convKey, watching: false, notifyOnReply: true, notifyOnArtifact: true, watcherCount: 0 });
          }
          const state = watchHooks.getWatch(identity, convKey, convId);
          return sendJson(res, 200, state);
        }

        if (sub === 'watch' && method === 'PUT') {
          const convKey = 'v2:' + convId;
          if (!watchHooks || typeof watchHooks.setWatch !== 'function') {
            return sendJson(res, 501, { error: 'Conversation watch is not available on this server.' });
          }
          const body = await readJsonBody(req);
          const state = watchHooks.setWatch(identity, convKey, convId, body || {});
          return sendJson(res, 200, { ok: true, ...state });
        }

        if (sub === 'fork' && method === 'POST') {
          const body = await readJsonBody(req);
          const result = await forkConversationForUser(identity, convId, {
            nodeId: body.nodeId || body.node || null,
            title: body.title || null,
          });
          return sendJson(res, 201, result);
        }

        // All remaining routes mutate or run agents on this conversation: require 'act' permission.
        assertCanAct(identity, convId);

        if (sub === 'sync-native' && method === 'POST') {
          const delta = await syncNativeForConversation(identity, conv, { force: true });
          const snap = enrichSnapshotAuthors(notebook.getConversationSnapshot(convId, { externalizeImages: true }));
          return sendJson(res, 200, { ...snap, syncedAdded: delta.added || 0, canAct: true });
        }
        if (!sub && method === 'PATCH') {
          const body = await readJsonBody(req);
          const nextExecTarget = body.executionTarget !== undefined
            ? normalizeExecutionTarget(body.executionTarget, { strict: true })
            : normalizeExecutionTarget(conv.meta && conv.meta.executionTarget, { strict: false });
          const nextIsRemote = isRemoteExecutionTarget(nextExecTarget);
          if (nextIsRemote) authorizeRemoteTarget(identity, nextExecTarget);
          if (!nextIsRemote && body.cwd !== undefined && body.cwd) {
            checkWorkspaceAccess(identity, String(body.cwd), '', 'act');
          }
          const patch = { ...body };
          if ('focusArea' in body || 'area' in body || 'executionTarget' in body) {
            patch.meta = { ...(conv.meta || {}), ...(body.meta && typeof body.meta === 'object' ? body.meta : {}) };
            if ('focusArea' in body || 'area' in body) {
              const nextArea = String(body.focusArea !== undefined ? body.focusArea : body.area || '').trim();
              if (nextArea) patch.meta.focusArea = nextArea;
              else delete patch.meta.focusArea;
              delete patch.focusArea;
              delete patch.area;
            }
            if ('executionTarget' in body) {
              if (nextExecTarget.kind === 'local') delete patch.meta.executionTarget;
              else patch.meta.executionTarget = nextExecTarget;
              if (nextIsRemote && nextExecTarget.cwd && body.cwd === undefined) {
                patch.cwd = nextExecTarget.cwd;
              }
              delete patch.executionTarget;
            }
          }
          if ('executionTarget' in body) {
            const normTarget = normalizeExecutionTarget(body.executionTarget, { strict: true });
            patch.meta = { ...(patch.meta || conv.meta || {}), ...(body.meta && typeof body.meta === 'object' ? body.meta : {}), executionTarget: normTarget };
            delete patch.executionTarget;
          }
          const updated = notebook.updateConversation(convId, patch);
          if (body.title !== undefined && typeof onConversationRenamed === 'function') {
            try { onConversationRenamed(convId, updated.title); } catch {}
          }
          if (body.projectId !== undefined && typeof onConversationProjectChanged === 'function') {
            try { onConversationProjectChanged(convId, updated.projectId); } catch {}
          }
          notifySynced(convId);
          return sendJson(res, 200, { conversation: updated });
        }
        if (!sub && method === 'DELETE') {
          const pool = await needPool();
          const activeGoal = notebook.getDirectGoalForConversation(convId);
          if (activeGoal) {
            await goals.clearGoal(activeGoal.id, {
              hands: pool.hands,
              stopConversation: stopConversationAcrossPools,
            }).catch(() => {});
          }
          await delegations.cancelChildrenOfConversation(convId, {
            stopConversation: stopConversationAcrossPools,
          }).catch(() => {});
          await pool.coordinator.stopConversation(convId);
          notebook.deleteConversation(convId);
          notifyDeleted(convId);
          return sendJson(res, 200, { ok: true });
        }
        if (sub === 'goal' && method === 'POST') {
          const body = await readJsonBody(req);
          if (conv.cwd) {
            const right = String(body.accessMode || body.access_mode || '').toLowerCase() === 'look' ? 'see' : 'act';
            checkWorkspaceAccess(identity, conv.cwd, '', right);
          }
          const { runtimeCtx } = await buildGoalRuntimeCtx(identity, conv);
          const out = await goals.startGoal({
            conversationId: convId,
            objective: body.objective || body.prompt || '',
            mode: body.mode || 'goal',
            strategy: body.strategy || '',
            metricName: body.metricName || '',
            metricDirection: body.metricDirection || 'maximize',
            metricRegex: body.metricRegex || '',
            metricTarget: body.metricTarget != null && body.metricTarget !== '' ? Number(body.metricTarget) : null,
            verifyCmd: body.verifyCmd || '',
            verifyTimeoutSec: body.verifyTimeoutSec != null ? Number(body.verifyTimeoutSec) : 120,
            roster: Array.isArray(body.roster) ? body.roster : (Array.isArray(body.targets) ? body.targets : []),
            judge: body.judge || null,
            accessMode: body.accessMode || body.access_mode || 'full',
            maxRounds: body.maxRounds != null ? Number(body.maxRounds) : 12,
            maxTokens: body.maxTokens != null && body.maxTokens !== '' ? Number(body.maxTokens) : null,
            maxMinutes: body.maxMinutes != null && body.maxMinutes !== '' ? Number(body.maxMinutes) : null,
            plateauRounds: body.plateauRounds != null ? Number(body.plateauRounds) : 0,
            autoApply: Boolean(body.autoApply),
            ...runtimeCtx,
          });
          return sendJson(res, 201, out);
        }
        if (sub === 'send' && method === 'POST') {
          const pool = await needPool();
          const body = await readJsonBody(req);
          const execTarget = parseRequestedExecutionTarget(body, conv);
          await ensureRunPrereqs(identity, pool, conv, body.targets || [{ agentId: body.agentId || 'agy' }], {
            accessMode: body.accessMode || 'full',
            executionTarget: execTarget,
          });
          const explicitContextItems = Array.isArray(body.contextItems) ? body.contextItems : null;
          let mergedParts = Array.isArray(body.parts) ? [...body.parts] : [];
          if (typeof getAttachedContextParts === 'function') {
            // Context Finder placeholder chips (`kind: 'context-ref'`) are materialized server-side
            // into a real `context-bundle` via `getAttachedContextParts`; strip empty placeholders
            // so we never forward blank `<context>` blocks to models.
            mergedParts = mergedParts.filter(p => !(p && p.kind === 'context-ref'));
            try {
              const ctxParts = await Promise.resolve(getAttachedContextParts('v2:' + convId, identity, explicitContextItems));
              if (Array.isArray(ctxParts) && ctxParts.length) {
                const seenIds = new Set(mergedParts.map(p => p && p.id).filter(Boolean));
                // Avoid re-injecting an identical context-bundle already sent on an earlier user turn of this branch.
                const sentBundleTexts = new Set();
                const curParent = body.parentId !== undefined ? body.parentId : conv.headNodeId;
                if (curParent) {
                  for (const n of notebook.getPathToNode(convId, curParent)) {
                    if (n && n.kind === 'user' && Array.isArray(n.parts)) {
                      for (const p of n.parts) {
                        if (p && p.kind === 'context-bundle' && p.text) sentBundleTexts.add(p.text);
                      }
                    }
                  }
                }
                for (const cp of ctxParts) {
                  if (!cp) continue;
                  if (cp.id && seenIds.has(cp.id)) continue;
                  if (cp.kind === 'context-bundle' && cp.text && sentBundleTexts.has(cp.text)) continue;
                  mergedParts.push(cp);
                }
              }
            } catch {}
          }
          const authorUser = publicAuthorOf(identity);
          const result = await pool.coordinator.sendMessage(convId, {
            ...body,
            executionTarget: execTarget,
            identity,
            parts: mergedParts,
            authorUser,
          });
          return sendJson(res, 200, result);
        }
        if ((sub === 'stop' || sub === 'cancel') && method === 'POST') {
          const body = await readJsonBody(req);
          const targetNodeId = body.nodeId || null;
          let stopped = 0;
          for (const p of pools.values()) {
            const r = await p.coordinator.stopConversation(convId, targetNodeId);
            stopped += Number((r && r.stopped) || 0);
          }
          // If no in-memory run matched (e.g. orphaned running node after worker crash),
          // still honor the user's abort so the timeline never stays stuck in "working…".
          if (stopped === 0) {
            const nodes = notebook.getConversationNodes(convId);
            for (const n of nodes) {
              if (!n || (n.status !== 'running' && n.status !== 'waiting_approval')) continue;
              if (targetNodeId && n.id !== targetNodeId) continue;
              notebook.updateNode(n.id, { status: 'cancelled', errorText: n.errorText || 'Stopped by user.' });
              stopped++;
            }
            if (stopped > 0) {
              notebook.holdQueue(convId);
              notifySynced(convId);
            }
          }
          const childCancel = await delegations.cancelChildrenOfConversation(convId, {
            stopConversation: stopConversationAcrossPools,
            parentNodeId: targetNodeId,
          }).catch(() => ({ cancelledIds: [] }));
          return sendJson(res, 200, {
            stopped,
            cancelledDelegations: (childCancel && childCancel.cancelledIds) || [],
          });
        }
        if (sub === 'head' && method === 'POST') {
          const pool = await needPool();
          const body = await readJsonBody(req);
          const updated = pool.coordinator.selectHead(convId, body.nodeId);
          notifySynced(convId);
          return sendJson(res, 200, { conversation: updated });
        }
        if (sub === 'merge' && method === 'POST') {
          const pool = await needPool();
          const body = await readJsonBody(req);
          const execTarget = parseRequestedExecutionTarget(body, conv);
          await ensureRunPrereqs(identity, pool, conv, body.target ? [body.target] : [], { executionTarget: execTarget });
          const result = await pool.coordinator.mergeAnswers(convId, body.userNodeId, { ...body, executionTarget: execTarget, identity });
          return sendJson(res, 200, result);
        }
        if (sub === 'regenerate' && method === 'POST') {
          const pool = await needPool();
          const body = await readJsonBody(req);
          const execTarget = parseRequestedExecutionTarget(body, conv);
          await ensureRunPrereqs(identity, pool, conv, body.target ? [body.target] : [], { executionTarget: execTarget });
          const result = await pool.coordinator.regenerateAnswer(convId, body.userNodeId, { ...body, executionTarget: execTarget, identity });
          return sendJson(res, 200, result);
        }
        if (sub === 'ask-again' && method === 'POST') {
          const pool = await needPool();
          const body = await readJsonBody(req);
          const execTarget = parseRequestedExecutionTarget(body, conv);
          await ensureRunPrereqs(identity, pool, conv, [], { executionTarget: execTarget });
          const result = await pool.coordinator.askAgain(convId, body.nodeId, { identity });
          return sendJson(res, 200, result);
        }
        if (sub === 'explain-tool' && method === 'POST') {
          if (typeof runAiProgram !== 'function') {
            return sendJson(res, 501, { error: 'Command explanation is not available on this server.' });
          }
          const body = await readJsonBody(req);
          const nodeId = String(body.nodeId || '').trim();
          const callId = String(body.callId || '').trim();
          let command = '';
          let cwd = conv.cwd || '';
          let context = '';
          let request = '';
          if (nodeId) {
            const node = notebook.getNode(nodeId);
            if (node && node.conversationId === convId) {
              const blocks = Array.isArray(node.blocks) ? node.blocks : [];
              const idx = callId
                ? blocks.findIndex(b => b && b.kind === 'tool' && b.callId === callId)
                : -1;
              const blk = idx >= 0 ? blocks[idx] : null;
              if (blk && blk.args && typeof blk.args === 'object') {
                command = String(blk.args.command || blk.args.CommandLine || blk.args.cmd || '').trim();
                if (blk.args.Cwd || blk.args.cwd) cwd = String(blk.args.Cwd || blk.args.cwd);
              }
              if (!command && blk && blk.summary) command = String(blk.summary).trim();
              for (let i = (idx >= 0 ? idx - 1 : blocks.length - 1); i >= 0; i--) {
                const prev = blocks[i];
                if (prev && prev.kind === 'thinking' && prev.text) {
                  context = String(prev.text).slice(-1200);
                  break;
                }
              }
              if (node.parentId) {
                const parent = notebook.getNode(node.parentId);
                if (parent && parent.kind === 'user' && parent.text) {
                  request = String(parent.text).slice(0, 700);
                }
              }
            }
          }
          if (!command && typeof body.command === 'string') {
            command = body.command.trim();
          }
          if (!command) {
            return sendJson(res, 400, { error: 'No command found to explain.' });
          }
          const clippedCmd = command.slice(0, 8000);
          const cacheKey = crypto.createHash('sha256')
            .update(`${convId}|${callId}|${clippedCmd}`)
            .digest('hex');
          const cached = toolExplainCache.get(cacheKey);
          if (cached && !body.refresh) {
            toolExplainCache.delete(cacheKey);
            toolExplainCache.set(cacheKey, cached);
            return sendJson(res, 200, { ...cached, cached: true });
          }
          if (typeof assertWithinBudget === 'function') assertWithinBudget(identity);
          const progRes = await runAiProgram(identity, 'explain_command', {
            command: clippedCmd,
            cwd: String(cwd || ''),
            context,
            request,
          }, { thinking: 'off', timeoutMs: 45000 });
          const out = (progRes && progRes.outputs) ? progRes.outputs : (progRes || {});
          const explanation = {
            summary: String(out.summary || '').trim(),
            details: Array.isArray(out.details) ? out.details.map(x => String(x || '').trim()).filter(Boolean).slice(0, 8) : [],
            sideEffects: String(out.sideEffects || '').trim(),
          };
          toolExplainCache.set(cacheKey, explanation);
          while (toolExplainCache.size > 200) {
            toolExplainCache.delete(toolExplainCache.keys().next().value);
          }
          return sendJson(res, 200, { ...explanation, cached: false });
        }
        if (sub === 'step-ribbon' && method === 'GET') {
          const srCfg = (typeof getStepRibbonConfig === 'function' ? getStepRibbonConfig() : null) || {};
          return sendJson(res, 200, {
            narrations: notebook.getStepNarrationsForConversation(convId),
            config: {
              enabled: Boolean(srCfg.on),
              modelLabel: String(srCfg.modelLabel || ''),
              available: typeof runAiProgram === 'function',
            },
          });
        }
        if (sub === 'step-ribbon' && method === 'POST') {
          const body = await readJsonBody(req);
          const nodeId = String(body.nodeId || '').trim();
          if (!nodeId) {
            return sendJson(res, 400, { error: 'nodeId is required.' });
          }
          const result = await stepRibbon.generateForNode(identity, convId, nodeId, {
            force: Boolean(body.force),
            pass: body.pass === 'pass1' || body.pass === 'pass2' ? body.pass : 'auto',
            automatic: false,
          });
          return sendJson(res, 200, result || { narration: null });
        }
        if (sub === 'compact' && method === 'POST') {
          const pool = await needPool();
          const body = await readJsonBody(req);
          const execTarget = parseRequestedExecutionTarget(body, conv);
          await ensureRunPrereqs(identity, pool, conv, body.target ? [body.target] : [], { executionTarget: execTarget });
          const result = await pool.coordinator.compactConversation(convId, { ...body, executionTarget: execTarget, identity });
          return sendJson(res, 200, result);
        }
        if (sub === 'mode' && method === 'POST') {
          const body = await readJsonBody(req);
          const updated = notebook.updateConversation(convId, { modeKey: String(body.modeKey || '') });
          notifySynced(convId);
          return sendJson(res, 200, { conversation: updated });
        }
        if (sub === 'queue/resume' && method === 'POST') {
          const pool = await needPool();
          const result = pool.coordinator.resumeQueue(convId);
          return sendJson(res, 200, result);
        }
        if (sub === 'live-terminal' && method === 'POST') {
          const pool = await needPool();
          if (typeof startLiveTerminalForV2 !== 'function') {
            return sendJson(res, 501, { error: 'Embedded live terminal is not available on this server.' });
          }
          const body = await readJsonBody(req);
          const agentId = body.agentId || 'agy';
          const accountId = body.accountId || 'default';
          const binding = conv.headNodeId
            ? notebook.getNativeBinding(convId, agentId, accountId, conv.headNodeId, { osAccount: pool.accountName })
            : null;
          const started = await startLiveTerminalForV2(identity, {
            conv,
            agentId,
            accountId,
            nativeSessionId: binding ? binding.nativeSessionId : null,
            nativeSessionPath: binding ? binding.nativeSessionPath : null,
          });
          if (started && started.sessionPath) {
            const nextMeta = {
              ...(conv.meta || {}),
              liveTerminalSession: {
                harness: agentId,
                accountId,
                sessionId: started.sessionId || null,
                sourcePath: started.sessionPath,
              },
            };
            notebook.updateConversation(convId, { meta: nextMeta });
          }
          return sendJson(res, 200, started);
        }
        const qm = /^queue\/([^/]+)$/.exec(sub);
        if (qm && method === 'DELETE') {
          const ok = notebook.cancelQueueItem(convId, decodeURIComponent(qm[1]));
          return sendJson(res, 200, { ok, queue: notebook.listQueue(convId) });
        }
      }

      return sendJson(res, 404, { error: `Unknown v2 route: ${method} ${pathname}` });
    } catch (e) {
      return sendJson(res, e.status || 500, { error: e.message || 'Server error', code: e.code || null });
    }
  }

  function handleUpgrade(req, socket, head, identity) {
    eventBus.handleUpgrade(req, socket, head, identity);
  }

  function searchForUser(identity, q, limit = 15) {
    if (!q || !String(q).trim()) return [];
    const res = notebook.search(q, Math.max(limit * 3, 45), { ownerId: null });
    return (res.conversations || [])
      .filter(c => canSeeConversation(identity, c))
      .slice(0, limit)
      .map(c => ({
        v2: true,
        v2Id: c.id,
        key: 'v2:' + c.id,
        title: c.title,
        project: c.projectId || '',
        cwd: c.cwd || '',
        snippet: c.snippet || '',
        mtime: c.updatedAt,
      }));
  }

  function syncAllToV1() {
    if (typeof onConversationSynced !== 'function') return 0;
    const all = notebook.listConversations({ ownerId: null, limit: 100000 });
    let count = 0;
    for (const c of all) {
      const snap = notebook.getConversationSnapshot(c.id);
      if (snap) {
        snap.nativePaths = notebook.listNativePathsForConversation(c.id);
        onConversationSynced(c.id, snap);
        count++;
      }
    }
    return count;
  }

  // Incremental, event-loop-friendly v2 -> v1 index reconciliation for boot and
  // rescan. Only conversations whose lightweight sync summary disagrees with
  // the cached v1 index are loaded and parsed, yielding between conversations
  // so HTTP/SSE requests never stall behind multi-hundred-MB snapshot parses.
  async function syncToV1Async({ shouldSync = null, onActiveIds = null, broadcastThreshold = 10 } = {}) {
    if (typeof onConversationSynced !== 'function') return { total: 0, synced: 0, skipped: 0, bulk: false };
    const summaries = notebook.listConversationSyncSummaries();
    const active = [];
    const activeIds = new Set();
    for (const s of summaries) {
      if (!s.archived) {
        active.push(s);
        activeIds.add(s.id);
      }
    }
    if (typeof onActiveIds === 'function') onActiveIds(activeIds);

    const toSync = [];
    for (const s of active) {
      if (!shouldSync || (await shouldSync(s))) toSync.push(s);
    }
    const bulk = toSync.length > broadcastThreshold;
    let synced = 0;
    for (const s of toSync) {
      await new Promise(r => setImmediate(r));
      const snap = notebook.getConversationSnapshot(s.id);
      if (snap) {
        snap.nativePaths = notebook.listNativePathsForConversation(s.id);
        onConversationSynced(s.id, snap, { silent: bulk });
        synced++;
      }
    }
    return { total: active.length, synced, skipped: active.length - synced, bulk };
  }

  function isNativePathOwnedByV2(absPath) {
    if (!absPath) return null;
    const cache = getOwnedNativeCache();
    return cache.byPath.get(absPath) || null;
  }

  function v2IdForV1Key(v1Key) {
    if (!v1Key) return null;
    const cache = getOwnedNativeCache();
    return cache.byV1Key.get(v1Key) || null;
  }

  function notifyExternalChange(identity) {
    if (!identity) return;
    scanExternalFor(identity, { force: false }).catch(() => {});
  }

  function canAccessKey(identity, key, right = 'see') {
    if (!key || typeof key !== 'string' || !key.startsWith('v2:')) return false;
    const conv = notebook.getConversation(key.slice(3));
    if (!conv) return false;
    return right === 'act' ? canActOnConversation(identity, conv) : canSeeConversation(identity, conv);
  }

  async function sendProgrammatic(identity, {
    convId = null,
    cwd = '',
    projectId = '',
    area = '',
    projectMemory = 'full',
    title = '',
    text = '',
    parts = [],
    images = [],
    targets = null,
    targetSpec = null,
    accessMode = 'full',
    modeKey = '',
    executionTarget = undefined,
    meta = {},
  } = {}) {
    const uid = ownerIdOf(identity);
    let conv = convId ? assertCanAct(identity, convId) : null;
    const isNewConv = !conv;
    const proj = projectId || (conv && conv.projectId) || (cwd ? path.basename(cwd) : '');
    const pool = await getPool(identity, { project: proj || null });
    let effectiveTargets = Array.isArray(targets) && targets.length ? targets : null;
    if (!effectiveTargets && targetSpec && (targetSpec.agentId || targetSpec.accountId || targetSpec.modelId)) {
      const existingInfo = conv ? getRecoveryInfo(conv.id) : null;
      const parentNode = existingInfo && existingInfo.target ? existingInfo.target : null;
      const resolved = await delegations.resolveTarget(pool.coordinator, {
        cwd: (conv && conv.cwd) || cwd || '',
        agentId: targetSpec.agentId || '',
        accountId: targetSpec.accountId || '',
        modelId: targetSpec.modelId || null,
        effort: targetSpec.effort || 'normal',
        accessMode: accessMode || 'full',
        parentNode,
      });
      effectiveTargets = [resolved];
    }
    if (!effectiveTargets && conv) {
      // Preserve an existing conversation's active harness, subscription account, and model
      // instead of silently switching Claude/Codex/Agy/Muse conversations back to Pi!
      const existingInfo = getRecoveryInfo(conv.id);
      if (existingInfo && existingInfo.target) {
        effectiveTargets = [existingInfo.target];
      }
    }
    if (!effectiveTargets) {
      effectiveTargets = [{ agentId: 'pi', accountId: 'default', modelId: null, effort: 'normal' }];
    }
    if (!conv) {
      if (cwd) checkWorkspaceAccess(identity, cwd, '', 'act');
      let effectiveCwd = cwd || '';
      let effectiveProj = proj || '';
      let initMeta = meta && typeof meta === 'object' ? { ...meta } : {};
      const cleanArea = String(area || initMeta.focusArea || '').trim();
      if (cleanArea) initMeta.focusArea = cleanArea;
      if (executionTarget !== undefined || initMeta.executionTarget !== undefined) {
        const resolved = await resolveConversationExecutionTarget(identity, pool, {
          cwd: effectiveCwd,
          projectId: effectiveProj,
          executionTarget: executionTarget !== undefined ? executionTarget : initMeta.executionTarget,
          meta: initMeta,
        });
        effectiveCwd = resolved.cwd;
        effectiveProj = resolved.projectId;
        initMeta = resolved.meta;
      }
      conv = notebook.createConversation({
        title: title || (text ? String(text).replace(/\s+/g, ' ').trim().slice(0, 64) : 'New conversation'),
        cwd: effectiveCwd,
        projectId: effectiveProj,
        ownerId: uid,
        ownerAccount: pool.accountName,
        modeKey: modeKey || '',
        meta: initMeta,
      });
      notifySynced(conv.id);
    }
    await ensureRunPrereqs(identity, pool, conv, effectiveTargets);
    let effectiveParts = Array.isArray(parts) ? [...parts] : [];
    const memMode = normalizeProjectMemoryMode(projectMemory, 'full') || 'full';
    const hasMemoryPart = effectiveParts.some(p => p && p.kind === 'project-memory' && p.text);
    if (isNewConv && memMode !== 'none' && !hasMemoryPart && (conv.cwd || conv.projectId)) {
      try {
        const memPart = await loadProjectMemoryPart(identity, {
          cwd: conv.cwd,
          memoryCwd: (conv.meta && conv.meta.projectPath) || conv.cwd,
          projectId: conv.projectId,
          area: String(area || (conv.meta && conv.meta.focusArea) || '').trim(),
          includeEvidence: memMode === 'full',
          pool,
        });
        if (memPart && memPart.text) effectiveParts.unshift(memPart);
      } catch {}
    }
    const authorUser = publicAuthorOf(identity);
    const res = await pool.coordinator.sendMessage(conv.id, {
      text,
      parts: effectiveParts,
      images,
      targets: effectiveTargets,
      accessMode,
      modeKey: modeKey || conv.modeKey || '',
      authorUser,
    });
    return { conversation: notebook.getConversation(conv.id), key: 'v2:' + conv.id, ...res };
  }

  async function stopProgrammatic(identity, convId) {
    const conv = assertCanAct(identity, convId);
    let stopped = 0;
    for (const p of pools.values()) {
      const r = await p.coordinator.stopConversation(conv.id);
      stopped += Number((r && r.stopped) || 0);
    }
    const childCancel = await delegations.cancelChildrenOfConversation(conv.id, {
      stopConversation: stopConversationAcrossPools,
    }).catch(() => ({ cancelledIds: [] }));
    const cancelledDelegations = (childCancel && childCancel.cancelledIds) || [];
    return { ok: true, stopped, cancelledDelegations };
  }

  async function selectHeadProgrammatic(identity, convId, nodeId) {
    const conv = assertCanAct(identity, convId);
    const pool = await getPool(identity, { project: conv.projectId || null });
    const updated = pool.coordinator.selectHead(conv.id, nodeId);
    notifySynced(conv.id);
    return { conversation: updated };
  }

  function getRecoveryInfo(convId) {
    const conv = notebook.getConversation(convId);
    if (!conv) return null;
    const nodes = notebook.getConversationNodes(convId);
    const headNode = conv.headNodeId ? nodes.find(n => n.id === conv.headNodeId) : null;
    const lastAssistant = [...nodes].reverse().find(n => n.kind === 'assistant');
    const source = (headNode && headNode.kind === 'assistant') ? headNode : lastAssistant;
    return {
      headNodeId: conv.headNodeId || '',
      nodeCount: nodes.length,
      version: `${conv.headNodeId || ''}:${nodes.length}`,
      modeKey: conv.modeKey || '',
      target: source && source.agentId ? {
        agentId: source.agentId,
        accountId: source.accountId || 'default',
        modelId: source.modelId || null,
        modelLabel: source.modelLabel || source.modelId || source.agentId,
        effort: source.effort || 'normal',
      } : null,
      accessMode: (source && source.meta && source.meta.accessMode) || 'full',
    };
  }

  function getWidgetHtml(convId, callId) {
    const conv = notebook.getConversation(convId);
    const ownedPaths = conv && conv.meta && Array.isArray(conv.meta.ownedNativePaths) ? conv.meta.ownedNativePaths : [];
    const fallbackNativePath = ownedPaths.length ? ownedPaths[ownedPaths.length - 1] : '';
    const nodes = notebook.getConversationNodes(convId);
    for (const n of nodes) {
      const list = n.blocks || [];
      for (let idx = 0; idx < list.length; idx++) {
        const b = list[idx];
        if (!b || b.kind !== 'tool') continue;
        const bid = b.callId || b.id || `${n.id}:tool:${idx}`;
        if (bid !== callId) continue;
        const toolName = String(b.name || '').replace(/^mcp__chattering__/, '');
        const args = b.args || {};
        let mcpShow = null;
        if (toolName === 'call_mcp_tool' && args.ServerName === 'chattering' && args.ToolName === 'show') {
          let inner = args.Arguments;
          if (typeof inner === 'string') { try { inner = JSON.parse(inner); } catch { inner = {}; } }
          mcpShow = (inner && typeof inner === 'object') ? inner : {};
        }
        const showArgs = toolName === 'show' ? args : mcpShow;
        const isWidget = !!showArgs || (b.artifact && b.artifact.kind === 'widget');
        if (!isWidget) continue;
        const title = String((showArgs && showArgs.title) || (b.artifact && b.artifact.title) || '');
        const nativeSessionPath = (n.nativeBookmark && n.nativeBookmark.sessionPath) || fallbackNativePath || '';
        if (showArgs && typeof showArgs.html === 'string') {
          const html = showArgs.html;
          const looksTruncated = html.endsWith('…') && (
            (n.agentId === 'agy' && html.length <= 520)
            || !/<\/(?:html|body|svg|div|section|main|article|table|script|style)\s*>/i.test(html)
          );
          return { html, title, looksTruncated, agentId: n.agentId || '', nativeSessionPath };
        }
        return { html: null, title, looksTruncated: true, agentId: n.agentId || '', nativeSessionPath };
      }
    }
    return null;
  }

  async function shutdown() {
    await graphs.shutdown().catch(() => {});
    goals.close();
    // Unblock in-flight wait calls immediately, but keep `delegations` subscribed
    // while active runs settle so child nodes & delegations are both recorded as
    // `incomplete` (not `cancelled` or out of sync).
    delegations.abortWaiters('Server shutting down.');
    eventBus.close();
    const stopPromises = [];
    for (const p of pools.values()) {
      for (const convId of [...p.coordinator.activeByConv.keys()]) {
        stopPromises.push(p.coordinator.stopConversation(convId, null, { reason: 'shutdown' }).catch(() => {}));
      }
    }
    if (stopPromises.length) {
      await Promise.allSettled(stopPromises);
      // Give fast-settling adapters (e.g. Pi) a brief window to flush partial text
      // and native bindings as `incomplete` before tearing down workers and SQLite.
      const deadline = Date.now() + 2500;
      while (Date.now() < deadline) {
        let anyActive = false;
        for (const p of pools.values()) {
          if (p.coordinator.activeRuns.size > 0) { anyActive = true; break; }
        }
        if (!anyActive) break;
        await new Promise(r => setTimeout(r, 40));
      }
    }
    // Runs that did not settle in time keep streaming state only in memory.
    try { notebook.persistLiveNodes(); } catch {}
    for (const p of pools.values()) {
      p.hands.close();
    }
    pools.clear();
    delegations.close();
    notebook.close();
  }

  async function abortRunById(runId, opts = null) {
    const rid = String(runId || '');
    if (!rid) return false;
    for (const p of pools.values()) {
      if (p && p.coordinator && typeof p.coordinator.abortRunById === 'function') {
        const stopped = await p.coordinator.abortRunById(rid, opts).catch(() => false);
        if (stopped) return true;
      }
    }
    return false;
  }

  async function stopUser(userId, accountName = null) {
    if (!userId && !accountName) return 0;
    const uid = userId ? String(userId) : '';
    const acct = accountName ? String(accountName) : '';
    let stopped = 0;
    if (uid) {
      stopped += graphs.stopUser(uid);
      stopped += goals.stopUser(uid);
      stopped += eventBus.closeUser(uid);
    }
    for (const [poolKey, p] of [...pools.entries()]) {
      const matchesUser = uid && (poolKey.startsWith(`guest:${uid}:`) || poolKey === `local:${uid}`);
      const matchesAcct = acct && poolKey === `account:${acct}`;
      if (!matchesUser && !matchesAcct) continue;
      for (const convId of [...p.coordinator.activeByConv.keys()]) {
        try {
          const r = await p.coordinator.stopConversation(convId);
          stopped += Number((r && r.stopped) || 0);
        } catch {}
        await delegations.cancelChildrenOfConversation(convId, {
          stopConversation: stopConversationAcrossPools,
        }).catch(() => {});
      }
      try { p.hands.close(); } catch {}
      pools.delete(poolKey);
      stopped++;
    }
    return stopped;
  }

  function invalidateDiscovery(accountName = null) {
    const acct = accountName ? String(accountName) : '';
    for (const p of pools.values()) {
      if (acct && p.accountName !== acct) continue;
      if (p.coordinator) {
        if (typeof p.coordinator.invalidateCatalog === 'function') p.coordinator.invalidateCatalog();
        else p.coordinator.catalogCache = null;
        try { p.coordinator.discover({ refresh: true }).catch(() => {}); } catch {}
      } else {
        try { p.hands.call('discover', [{ refresh: true }], 15000).catch(() => {}); } catch {}
      }
    }
  }

  function invalidateUserDiscovery(userId) {
    const uid = String(userId || '').trim();
    if (!uid) return;
    const pool = pools.get(`local:${uid}`);
    if (!pool) return;
    if (pool.coordinator) {
      if (typeof pool.coordinator.invalidateCatalog === 'function') pool.coordinator.invalidateCatalog();
      else pool.coordinator.catalogCache = null;
      try { pool.coordinator.discover({ refresh: true }).catch(() => {}); } catch {}
    } else {
      try { pool.hands.call('discover', [{ refresh: true }], 15000).catch(() => {}); } catch {}
    }
  }

  function hasActiveClaudeAccountRun(accountId) {
    const target = String(accountId || 'default');
    for (const p of pools.values()) {
      if (!p.coordinator || !p.coordinator.activeRuns) continue;
      for (const r of p.coordinator.activeRuns.values()) {
        if (r && r.agentId === 'claude' && String(r.accountId || 'default') === target) return true;
      }
    }
    return false;
  }

  function getActiveRunCount() {
    let total = 0;
    for (const p of pools.values()) {
      if (p && p.coordinator && p.coordinator.activeRuns) {
        total += p.coordinator.activeRuns.size;
      }
    }
    return total;
  }

  function close() {
    stepRibbon.close();
    graphs.close();
    goals.close();
    delegations.close();
    eventBus.close();
    for (const p of pools.values()) p.hands.close();
    pools.clear();
    notebook.close();
  }

  return {
    notebook,
    eventBus,
    delegations,
    goals,
    graphs,
    stepRibbon,
    canSeeConversation,
    canActOnConversation,
    canAccessKey,
    syncAllToV1,
    syncToV1Async,
    syncNativeForConversation,
    sendProgrammatic,
    stopProgrammatic,
    selectHeadProgrammatic,
    forkConversation: forkConversationForUser,
    getRecoveryInfo,
    getWidgetHtml,
    isNativePathOwnedByV2,
    v2IdForV1Key,
    getOwnedNativePathMap: () => getOwnedNativeCache(),
    getOwnedNativeRevision: () => ownedNativeRevision,
    handleRequest,
    handleUpgrade,
    callHands,
    searchForUser,
    notifyExternalChange,
    abortRunById,
    stopUser,
    invalidateDiscovery,
    invalidateUserDiscovery,
    hasActiveClaudeAccountRun,
    getActiveRunCount,
    shutdown,
    close,
  };
}

module.exports = { createV2Bridge };
