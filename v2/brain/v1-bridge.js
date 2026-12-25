'use strict';
// Chattering v2 <-> v1 Server Heart-Transplant Bridge.
//
// Zero direct `fs` or `child_process` touches (100% disk-ratchet clean, design/106):
//   - MasterNotebook SQLite DB lives in the hub's own data directory.
//   - Every person's files, external session scans, and AI CLIs run inside
//     their own isolated `v2/hands/worker.js` spawned behind their own OS
//     account walls via `account-manager.js`'s `createHost`.
//   - Every HTTP route and WebSocket event is authorized per `identity`.

const path = require('node:path');
const zlib = require('node:zlib');
const { MasterNotebook, extractNodeImage } = require('./notebook.js');
const { EventBus } = require('./event-bus.js');
const { AgentCoordinator } = require('./coordinator.js');
const { DelegationManager } = require('./delegation-manager.js');
const { ACCESS_MODES, EFFORT_LEVELS } = require('../protocol/schema.js');
const {
  DEFAULT_MEMORY_BUDGET_CHARS,
  clampBudget,
  assembleProjectMemory,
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
    async call(op, args = []) {
      return host.call(op, ...(Array.isArray(args) ? args : [args]));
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
  resolveProjectName = null,
  listPromptModes = () => [],
  getPlanLimits = null,
  observePlanUsage = null,
  resolveV1Session = null,
  parseV1CachedSession = null,
  startLiveTerminalForV2 = null,
  onConversationSynced = null,
  onConversationDeleted = null,
  onRunStateChange = null,
  log = () => {},
}) {
  const notebook = new MasterNotebook(dbPath);
  notebook.recoverInterruptedRuns();
  if (typeof resolveAccountForOwnerId === 'function') {
    try { notebook.repairEmptyOwnerAccounts(resolveAccountForOwnerId); } catch {}
  }

  const pools = new Map(); // poolKey -> { walls, hands, coordinator, lastScanAt, scanning }
  const looseDirs = new Map(); // convId -> isolated loose directory path
  let ownedNativeCache = null;

  function invalidateOwnedNativeCache() {
    ownedNativeCache = null;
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
    if (typeof onConversationDeleted === 'function' && convId) {
      try { onConversationDeleted(convId); } catch {}
    }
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
    if (conv.ownerId === uid) return true;
    if (typeof canAccessConversation === 'function') {
      try { return !!canAccessConversation(identity, conv, 'see'); } catch { return false; }
    }
    return false;
  }

  function canActOnConversation(identity, conv) {
    if (!conv || !identity) return false;
    if (isOwner(identity)) return true;
    const uid = ownerIdOf(identity);
    if (conv.ownerId === uid) return true;
    if (typeof canAccessConversation === 'function') {
      try { return !!canAccessConversation(identity, conv, 'act'); } catch { return false; }
    }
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
    const coordinator = new AgentCoordinator({
      notebook,
      hands,
      osAccount: acctName,
      resolveMode,
      resolveDefaultCwd: conv => (conv && looseDirs.get(conv.id)) || '',
      resolvePiSessionDir: typeof resolvePiSessionDir === 'function'
        ? cwd => resolvePiSessionDir(entry.latestPrincipal || principal, cwd)
        : null,
      onUsage: info => {
        if (typeof observePlanUsage === 'function') {
          try { observePlanUsage(entry.latestIdentity || identity, info); } catch {}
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

  async function ensureRunPrereqs(identity, pool, conv, targets = []) {
    if (typeof assertWithinBudget === 'function') {
      assertWithinBudget(identity);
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
      // Deleted conversation event: allow if it carried no owner mismatch
      if (evt && evt.type === 'conversation_deleted') return true;
      return false;
    },
  });

  const delegations = new DelegationManager({
    notebook,
    onConversationSynced: convId => notifySynced(convId),
  });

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

  async function forkConversationForUser(identity, convId, { nodeId = null, title = null } = {}) {
    const conv = assertCanSee(identity, convId);
    const guest = isGuest(identity);
    if (guest && !canActOnConversation(identity, conv)) {
      throw Object.assign(new Error('You can read this conversation, but not fork it.'), { status: 403 });
    }
    let forkCwd = conv.cwd || '';
    let forkProjectId = syncProjectName(conv.cwd, conv.projectId, conv);
    if (forkCwd) {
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
    const uid = ownerIdOf(identity);
    const pool = await getPool(identity, { project: forkProjectId || null });
    const sameAccount = !guest && String(pool.accountName || '') === String(conv.ownerAccount || '');
    const forked = notebook.forkConversation(convId, {
      nodeId: nodeId || null,
      title: title || null,
      cwd: forkCwd,
      projectId: forkProjectId,
      ownerId: uid,
      ownerAccount: pool.accountName,
      copyNativeBindings: sameAccount,
    });
    notifySynced(forked.conversation.id);
    return {
      conversation: forked.conversation,
      key: 'v2:' + forked.conversation.id,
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
        const project = await resolveProjectFor(identity, { cwd: cwd || '', projectId: u.searchParams.get('projectId') || '' });
        if (isGuest(identity) && !project) {
          return sendJson(res, 200, {
            connections: [],
            accessModes: ACCESS_MODES,
            effortLevels: EFFORT_LEVELS,
          });
        }
        const pool = await getPool(identity, { project: project || null });
        const refresh = u.searchParams.get('refresh') === '1';
        let connections = await pool.coordinator.discover({ cwd, refresh });
        if (pool.isGuest) {
          connections = connections.filter(c => c.agentId === 'pi');
        }
        return sendJson(res, 200, {
          connections,
          accessModes: ACCESS_MODES,
          effortLevels: EFFORT_LEVELS,
        });
      }

      if (method === 'GET' && pathname === '/api/v2/folders') {
        if (isGuest(identity)) return sendJson(res, 403, { error: 'Guests cannot browse folders outside their shared project.' });
        const pool = await getPool(identity);
        const dir = u.searchParams.get('dir') || '';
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
        const [ownProjects, sharedProjects] = await Promise.all([
          pool.hands.call('projectsList', []).catch(() => []),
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

      if (method === 'GET' && pathname === '/api/v2/projects/memory') {
        const cwd = u.searchParams.get('cwd') || '';
        const projectId = u.searchParams.get('projectId') || '';
        const rawBudget = u.searchParams.get('budgetChars');
        const budgetChars = rawBudget ? clampBudget(Number(rawBudget), DEFAULT_MEMORY_BUDGET_CHARS) : DEFAULT_MEMORY_BUDGET_CHARS;
        const project = await resolveProjectFor(identity, { cwd, projectId });
        if (isGuest(identity) && !project) {
          return sendJson(res, 200, { memory: null });
        }
        let pool = null;
        try { pool = await getPool(identity, { project: project || null }); } catch {}
        const hasSharedLoader = typeof loadSharedProjectMemory === 'function';
        const [hubMem, localMem] = await Promise.all([
          hasSharedLoader && (cwd || projectId || project)
            ? Promise.resolve(loadSharedProjectMemory(identity, { cwd, projectId: projectId || project })).catch(() => null)
            : null,
          cwd && pool
            ? pool.hands.call('projectMemory', [cwd, { skipHubNotes: hasSharedLoader, raw: true, budgetChars }]).catch(() => null)
            : null,
        ]);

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
            const mLocal = /^##\s+([^\n]+)\n([\s\S]*)$/.exec(rawLocal);
            if (mLocal) {
              localRules.push({ name: mLocal[1].trim(), text: mLocal[2].trim(), path: (localMem.sources && localMem.sources[0]) || null });
            } else if (rawLocal) {
              localRules.push({ name: 'Local', text: rawLocal, path: (localMem.sources && localMem.sources[0]) || null });
            }
          }
          if (localMem.readme && localMem.readme.text) {
            readme = localMem.readme;
          }
        }

        const name = (hubMem && hubMem.projectName) || (localMem && localMem.projectName) || projectId || (cwd ? path.basename(cwd) : 'project');
        const memory = assembleProjectMemory({
          projectName: name,
          hubDocs,
          localRules,
          readme,
          budgetChars,
        });
        return sendJson(res, 200, { memory });
      }

      if (method === 'GET' && pathname === '/api/v2/files/list') {
        const cwd = u.searchParams.get('cwd') || '';
        const relPath = u.searchParams.get('path') || '';
        checkWorkspaceAccess(identity, cwd, relPath, 'see');
        const pool = await getPool(identity, { project: syncProjectName(cwd) || null });
        const entries = await pool.hands.call('filesList', [cwd, relPath]);
        return sendJson(res, 200, { entries });
      }

      if (method === 'GET' && pathname === '/api/v2/files/search') {
        const cwd = u.searchParams.get('cwd') || '';
        const q = u.searchParams.get('q') || '';
        checkWorkspaceAccess(identity, cwd, '', 'see');
        const pool = await getPool(identity, { project: syncProjectName(cwd) || null });
        const files = await pool.hands.call('filesSearch', [cwd, q, { limit: 40 }]);
        return sendJson(res, 200, { files });
      }

      if (method === 'GET' && pathname === '/api/v2/files/read') {
        const cwd = u.searchParams.get('cwd') || '';
        const relPath = u.searchParams.get('path') || '';
        checkWorkspaceAccess(identity, cwd, relPath, 'see');
        const pool = await getPool(identity, { project: syncProjectName(cwd) || null });
        const startLine = u.searchParams.get('startLine');
        const endLine = u.searchParams.get('endLine');
        const file = await pool.hands.call('filesRead', [cwd, relPath, {
          startLine: startLine ? Number(startLine) : null,
          endLine: endLine ? Number(endLine) : null,
        }]);
        return sendJson(res, 200, { file });
      }

      if (method === 'PUT' && pathname === '/api/v2/files/write') {
        const body = await readJsonBody(req);
        checkWorkspaceAccess(identity, body.cwd || '', body.path || '', 'act', { requireEditable: true });
        const pool = await getPool(identity, { project: syncProjectName(body.cwd || '') || null });
        const result = await pool.hands.call('filesWrite', [body.cwd, body.path, body.content]);
        return sendJson(res, 200, result);
      }

      if (method === 'GET' && pathname === '/api/v2/files/diff') {
        const cwd = u.searchParams.get('cwd') || '';
        checkWorkspaceAccess(identity, cwd, '', 'see');
        const pool = await getPool(identity, { project: syncProjectName(cwd) || null });
        const diff = await pool.hands.call('gitDiff', [cwd]);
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
        const cwd = String(body.cwd || '');
        const projectId = syncProjectName(cwd, body.projectId || '');
        if (cwd) checkWorkspaceAccess(identity, cwd, '', 'act');
        if (isGuest(identity) && !cwd && !projectId) {
          return sendJson(res, 403, { error: 'Guests can only start conversations inside their shared project.' });
        }
        const pool = await getPool(identity, { project: projectId || null });
        const conv = notebook.createConversation({
          title: body.title || 'New conversation',
          cwd,
          projectId,
          ownerId: uid,
          ownerAccount: pool.accountName,
          modeKey: body.modeKey || '',
          meta: body.meta && typeof body.meta === 'object' ? body.meta : {},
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
        const proj = cwd ? syncProjectName(cwd, '') : null;
        const pool = await getPool(identity, { project: proj || null });
        let agents = await delegations.listAvailableAgents(pool.coordinator, { cwd, refresh });
        if (pool.isGuest) agents = agents.filter(a => a.agentId === 'pi');
        return sendJson(res, 200, { agents });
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
        const childCwd = body.cwd ? String(body.cwd) : (parentConv.cwd || '');
        if (body.cwd && String(body.cwd) !== String(parentConv.cwd || '')) {
          const right = String(body.accessMode || body.access_mode || '').toLowerCase() === 'look' ? 'see' : 'act';
          checkWorkspaceAccess(identity, String(body.cwd), '', right);
        }
        const convProj = await resolveProjectFor(identity, { cwd: childCwd, projectId: parentConv.projectId, conv: parentConv });
        const pool = await getPool(identity, { project: convProj || null });
        const authorUser = identity && identity.user
          ? { id: String(identity.user.id), name: String(identity.user.name || '') }
          : null;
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
          accountId: body.accountId || body.account || 'default',
          modelId: body.modelId || body.model || null,
          effort: body.effort || 'normal',
          accessMode: body.accessMode || body.access_mode || '',
          cwd: childCwd,
          projectId: convProj,
          modeKey: body.modeKey || '',
          wait: Boolean(body.wait),
          timeoutMs: body.timeoutMs != null ? Number(body.timeoutMs) : (body.timeoutSec != null ? Number(body.timeoutSec) * 1000 : undefined),
          signal: requestAbortSignal(req, res),
          coordinator: pool.coordinator,
          ownerId: uid,
          ownerAccount: pool.accountName,
          authorUser,
          onBeforeLaunch: async ({ target }) => {
            await ensureRunPrereqs(identity, pool, parentConv, [target]);
          },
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
          const result = delegations.readDelegationTranscript(del.id, { includeTools, tail });
          return sendJson(res, 200, result);
        }

        // Mutating routes require act permission on parent/child conversation
        assertCanAct(identity, del.childConversationId);

        if (dsub === 'send' && method === 'POST') {
          const body = await readJsonBody(req);
          const childConv = notebook.getConversation(del.childConversationId);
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
            onBeforeLaunch: async ({ target }) => {
              await ensureRunPrereqs(identity, pool, childConv, [target]);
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
          const snap = notebook.getConversationSnapshot(convId, { externalizeImages: true });
          return sendJson(res, 200, { ...snap, canAct: canActOnConversation(identity, conv) });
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
          const snap = notebook.getConversationSnapshot(convId, { externalizeImages: true });
          return sendJson(res, 200, { ...snap, syncedAdded: delta.added || 0, canAct: true });
        }
        if (!sub && method === 'PATCH') {
          const body = await readJsonBody(req);
          if (body.cwd !== undefined && body.cwd) {
            checkWorkspaceAccess(identity, String(body.cwd), '', 'act');
          }
          const updated = notebook.updateConversation(convId, body);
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
          await pool.coordinator.stopConversation(convId);
          notebook.deleteConversation(convId);
          notifyDeleted(convId);
          return sendJson(res, 200, { ok: true });
        }
        if (sub === 'send' && method === 'POST') {
          const pool = await needPool();
          const body = await readJsonBody(req);
          await ensureRunPrereqs(identity, pool, conv, body.targets || [{ agentId: body.agentId || 'agy' }]);
          let mergedParts = Array.isArray(body.parts) ? [...body.parts] : [];
          if (typeof getAttachedContextParts === 'function') {
            try {
              const ctxParts = await Promise.resolve(getAttachedContextParts('v2:' + convId, identity));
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
          const authorUser = identity && identity.user
            ? { id: String(identity.user.id), name: String(identity.user.name || '') }
            : null;
          const result = await pool.coordinator.sendMessage(convId, {
            ...body,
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
          return sendJson(res, 200, { stopped });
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
          await ensureRunPrereqs(identity, pool, conv, body.target ? [body.target] : []);
          const result = await pool.coordinator.mergeAnswers(convId, body.userNodeId, body);
          return sendJson(res, 200, result);
        }
        if (sub === 'regenerate' && method === 'POST') {
          const pool = await needPool();
          const body = await readJsonBody(req);
          await ensureRunPrereqs(identity, pool, conv, body.target ? [body.target] : []);
          const result = await pool.coordinator.regenerateAnswer(convId, body.userNodeId, body);
          return sendJson(res, 200, result);
        }
        if (sub === 'ask-again' && method === 'POST') {
          const pool = await needPool();
          const body = await readJsonBody(req);
          await ensureRunPrereqs(identity, pool, conv, []);
          const result = await pool.coordinator.askAgain(convId, body.nodeId);
          return sendJson(res, 200, result);
        }
        if (sub === 'compact' && method === 'POST') {
          const pool = await needPool();
          const body = await readJsonBody(req);
          await ensureRunPrereqs(identity, pool, conv, body.target ? [body.target] : []);
          const result = await pool.coordinator.compactConversation(convId, body);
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
    const all = notebook.listConversations({ ownerId: null, limit: 1000 });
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
    title = '',
    text = '',
    parts = [],
    images = [],
    targets = null,
    accessMode = 'full',
    modeKey = '',
    meta = {},
  } = {}) {
    const uid = ownerIdOf(identity);
    let conv = convId ? assertCanAct(identity, convId) : null;
    const proj = projectId || (conv && conv.projectId) || (cwd ? path.basename(cwd) : '');
    const pool = await getPool(identity, { project: proj || null });
    if (!conv) {
      if (cwd) checkWorkspaceAccess(identity, cwd, '', 'act');
      conv = notebook.createConversation({
        title: title || (text ? String(text).replace(/\s+/g, ' ').trim().slice(0, 64) : 'New conversation'),
        cwd: cwd || '',
        projectId: proj || '',
        ownerId: uid,
        ownerAccount: pool.accountName,
        modeKey: modeKey || '',
        meta: meta || {},
      });
      notifySynced(conv.id);
    }
    const effectiveTargets = Array.isArray(targets) && targets.length
      ? targets
      : [{ agentId: 'pi', accountId: 'default', modelId: null, effort: 'normal' }];
    await ensureRunPrereqs(identity, pool, conv, effectiveTargets);
    const authorUser = identity && identity.user
      ? { id: String(identity.user.id), name: String(identity.user.name || '') }
      : null;
    const res = await pool.coordinator.sendMessage(conv.id, {
      text,
      parts,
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
    return { ok: true, stopped };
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
    delegations.close();
    eventBus.close();
    for (const p of pools.values()) {
      for (const convId of [...p.coordinator.activeByConv.keys()]) {
        try { await p.coordinator.stopConversation(convId); } catch {}
      }
      p.hands.close();
    }
    pools.clear();
    notebook.close();
  }

  function close() {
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
    canSeeConversation,
    canActOnConversation,
    canAccessKey,
    syncAllToV1,
    syncNativeForConversation,
    sendProgrammatic,
    stopProgrammatic,
    forkConversation: forkConversationForUser,
    getRecoveryInfo,
    getWidgetHtml,
    isNativePathOwnedByV2,
    v2IdForV1Key,
    handleRequest,
    handleUpgrade,
    searchForUser,
    notifyExternalChange,
    shutdown,
    close,
  };
}

module.exports = { createV2Bridge };
