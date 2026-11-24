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
const { MasterNotebook } = require('./notebook.js');
const { EventBus } = require('./event-bus.js');
const { AgentCoordinator } = require('./coordinator.js');
const { ACCESS_MODES, EFFORT_LEVELS } = require('../protocol/schema.js');

const MAX_BODY_BYTES = 25 * 1024 * 1024;
const AUTO_SCAN_COOLDOWN_MS = 20 * 1000;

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
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(data));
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
  canAccessConversation = null,
  resolvePiSessionDir = null,
  listSharedProjects = null,
  loadSharedProjectMemory = null,
  listPromptModes = () => [],
  getPlanLimits = null,
  observePlanUsage = null,
  resolveV1Session = null,
  startLiveTerminalForV2 = null,
  onConversationSynced = null,
  onConversationDeleted = null,
  onRunStateChange = null,
  log = () => {},
}) {
  const notebook = new MasterNotebook(dbPath);
  notebook.recoverInterruptedRuns();

  const pools = new Map(); // poolKey -> { walls, hands, coordinator, lastScanAt, scanning }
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
    const uid = ownerIdOf(identity);
    if (conv.ownerId === uid) return true;
    if (conv.ownerId === '' && isOwner(identity)) return true;
    if (typeof canAccessConversation === 'function') {
      try { return !!canAccessConversation(identity, conv, 'see'); } catch { return false; }
    }
    return false;
  }

  function canActOnConversation(identity, conv) {
    if (!conv || !identity) return false;
    const uid = ownerIdOf(identity);
    if (conv.ownerId === uid) return true;
    if (conv.ownerId === '' && isOwner(identity)) return true;
    if (typeof canAccessConversation === 'function') {
      try { return !!canAccessConversation(identity, conv, 'act'); } catch { return false; }
    }
    return false;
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

  function getPool(identity) {
    const principal = principalFor(identity, {});
    const isAccount = !!(principal && principal.walls && principal.walls.kind === 'account');
    const isGuest = !!(principal && principal.guest);
    const poolKey = isAccount
      ? `account:${principal.account.name}`
      : isGuest
        ? `guest:${ownerIdOf(identity)}`
        : 'local';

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
    if (existing && (existing.walls === walls || (!isAccount && !isGuest && existing.poolKey === 'local'))) {
      return existing;
    }
    if (existing) existing.hands.close();

    const hands = createAccountHandsAdapter({ walls, appDir, nodePath, createHost, log });
    const coordinator = new AgentCoordinator({
      notebook,
      hands,
      resolveMode,
      resolvePiSessionDir: typeof resolvePiSessionDir === 'function'
        ? cwd => resolvePiSessionDir(principal, cwd)
        : null,
      onUsage: info => {
        if (typeof observePlanUsage === 'function') {
          try { observePlanUsage(identity, info); } catch {}
        }
      },
      onConversationSynced: convId => notifySynced(convId),
      onRunStateChange: info => {
        if (typeof onRunStateChange === 'function') {
          try { onRunStateChange(identity, info); } catch {}
        }
      },
    });
    const entry = {
      poolKey,
      accountName: isAccount ? principal.account.name : '',
      walls,
      hands,
      coordinator,
      lastScanAt: 0,
      scanning: null,
    };
    pools.set(poolKey, entry);
    return entry;
  }

  async function scanExternalFor(identity, { force = false } = {}) {
    const pool = getPool(identity);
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
        const pool = getPool(identity);
        const refresh = u.searchParams.get('refresh') === '1';
        const cwd = u.searchParams.get('cwd') || null;
        const connections = await pool.coordinator.discover({ cwd, refresh });
        return sendJson(res, 200, {
          connections,
          accessModes: ACCESS_MODES,
          effortLevels: EFFORT_LEVELS,
        });
      }

      if (method === 'GET' && pathname === '/api/v2/projects') {
        const pool = getPool(identity);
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
        const pool = getPool(identity);
        const cwd = u.searchParams.get('cwd') || '';
        const projectId = u.searchParams.get('projectId') || '';
        const [hubMem, localMem] = await Promise.all([
          typeof loadSharedProjectMemory === 'function' && (cwd || projectId)
            ? Promise.resolve(loadSharedProjectMemory(identity, { cwd, projectId })).catch(() => null)
            : null,
          cwd
            ? pool.hands.call('projectMemory', [cwd, { skipHubNotes: typeof loadSharedProjectMemory === 'function' }]).catch(() => null)
            : null,
        ]);
        const sections = [];
        const sources = [];
        const seenSources = new Set();
        const addSource = fp => {
          if (fp && !seenSources.has(fp)) {
            seenSources.add(fp);
            sources.push(fp);
          }
        };
        if (hubMem && Array.isArray(hubMem.sections) && hubMem.sections.length) {
          for (const s of hubMem.sections) sections.push(s);
          for (const fp of hubMem.sources || []) addSource(fp);
        }
        if (localMem && localMem.text) {
          sections.push(localMem.text);
          for (const fp of localMem.sources || []) addSource(fp);
        }
        if (!sections.length) {
          return sendJson(res, 200, { memory: null });
        }
        const name = (hubMem && hubMem.projectName) || (localMem && localMem.projectName) || projectId || (cwd ? path.basename(cwd) : 'project');
        const fullText = sections.join('\n\n').slice(0, 24000);
        return sendJson(res, 200, {
          memory: {
            id: `mem_${name}`,
            kind: 'project-memory',
            label: `Project Memory · ${name}`,
            projectName: name,
            sources,
            charCount: fullText.length,
            text: fullText,
          },
        });
      }

      if (method === 'GET' && pathname === '/api/v2/files/list') {
        const pool = getPool(identity);
        const cwd = u.searchParams.get('cwd') || '';
        const relPath = u.searchParams.get('path') || '';
        const entries = await pool.hands.call('filesList', [cwd, relPath]);
        return sendJson(res, 200, { entries });
      }

      if (method === 'GET' && pathname === '/api/v2/files/search') {
        const pool = getPool(identity);
        const cwd = u.searchParams.get('cwd') || '';
        const q = u.searchParams.get('q') || '';
        const files = await pool.hands.call('filesSearch', [cwd, q, { limit: 40 }]);
        return sendJson(res, 200, { files });
      }

      if (method === 'GET' && pathname === '/api/v2/files/read') {
        const pool = getPool(identity);
        const cwd = u.searchParams.get('cwd') || '';
        const relPath = u.searchParams.get('path') || '';
        const startLine = u.searchParams.get('startLine');
        const endLine = u.searchParams.get('endLine');
        const file = await pool.hands.call('filesRead', [cwd, relPath, {
          startLine: startLine ? Number(startLine) : null,
          endLine: endLine ? Number(endLine) : null,
        }]);
        return sendJson(res, 200, { file });
      }

      if (method === 'PUT' && pathname === '/api/v2/files/write') {
        const pool = getPool(identity);
        const body = await readJsonBody(req);
        const result = await pool.hands.call('filesWrite', [body.cwd, body.path, body.content]);
        return sendJson(res, 200, result);
      }

      if (method === 'GET' && pathname === '/api/v2/files/diff') {
        const pool = getPool(identity);
        const cwd = u.searchParams.get('cwd') || '';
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
        const pool = getPool(identity);
        const body = await readJsonBody(req);
        const conv = notebook.createConversation({
          title: body.title || 'New conversation',
          cwd: body.cwd || '',
          projectId: body.projectId || (body.cwd ? path.basename(body.cwd) : ''),
          ownerId: uid,
          ownerAccount: pool.accountName,
          modeKey: body.modeKey || '',
        });
        notifySynced(conv.id);
        return sendJson(res, 201, { conversation: conv });
      }

      if (method === 'GET' && pathname === '/api/v2/search') {
        const q = u.searchParams.get('q') || '';
        const raw = notebook.search(q, 60, { ownerId: null });
        const conversations = (raw.conversations || []).filter(c => canSeeConversation(identity, c)).slice(0, 30);
        const imported = notebook.listImportedIndex({ query: q, ownerId: uid, includeLegacyUnowned: ownerTier, limit: 30 });
        return sendJson(res, 200, { conversations, imported });
      }

      if (method === 'GET' && pathname === '/api/v2/imported') {
        // Trigger non-blocking incremental scan so external terminal sessions stay fresh.
        scanExternalFor(identity, { force: false }).catch(() => {});
        const q = u.searchParams.get('q') || '';
        const harness = u.searchParams.get('harness') || null;
        return sendJson(res, 200, {
          items: notebook.listImportedIndex({ query: q, harness, ownerId: uid, includeLegacyUnowned: ownerTier, limit: 250 }),
        });
      }

      if (method === 'POST' && pathname === '/api/v2/imported/scan') {
        const resScan = await scanExternalFor(identity, { force: true });
        return sendJson(res, 200, {
          ...resScan,
          items: notebook.listImportedIndex({ ownerId: uid, includeLegacyUnowned: ownerTier, limit: 250 }),
        });
      }

      if (method === 'POST' && pathname === '/api/v2/imported/open') {
        const pool = getPool(identity);
        const body = await readJsonBody(req);
        const sourceKey = String(body.sourceKey || '');
        const existing = notebook.getConversationBySourceKey(sourceKey, uid)
          || notebook.getConversationBySourceKey(sourceKey, null);
        if (existing && canSeeConversation(identity, existing)) {
          return sendJson(res, 200, { conversation: existing });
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

      // Open/import any v1 conversation key directly into v2 (preserving full Pi tree!)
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
          return sendJson(res, 200, { conversation: existing });
        }
        const pool = getPool(identity);
        const parsed = await pool.hands.call('parseExternalSession', [info.harness, info.sourcePath, { mtimeMs: info.mtimeMs }]);
        const conv = notebook.importParsedConversation({ ...info, v1Key }, parsed, { ownerId: uid, ownerAccount: pool.accountName });
        notifySynced(conv.id);
        return sendJson(res, 200, { conversation: conv });
      }

      // Approvals
      let m = /^\/api\/v2\/approvals\/([^/]+)\/respond$/.exec(pathname);
      if (m && method === 'POST') {
        const approvalId = decodeURIComponent(m[1]);
        const apr = notebook.getApproval(approvalId);
        if (!apr) return sendJson(res, 404, { error: 'Approval request not found.' });
        assertCanAct(identity, apr.conversationId);
        const pool = getPool(identity);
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
        const pool = getPool(identity);

        if (!sub && method === 'GET') {
          const snap = notebook.getConversationSnapshot(convId);
          return sendJson(res, 200, { ...snap, canAct: canActOnConversation(identity, conv) });
        }
        if (sub === 'raw-terminal' && method === 'POST') {
          const body = await readJsonBody(req);
          const binding = conv.headNodeId
            ? notebook.getNativeBinding(convId, body.agentId || 'agy', body.accountId || 'default', conv.headNodeId)
            : null;
          const cmd = await pool.hands.call('rawTerminalCommand', [{
            agentId: body.agentId || 'agy',
            cwd: conv.cwd,
            nativeSessionId: binding ? binding.nativeSessionId : null,
          }]);
          return sendJson(res, 200, cmd);
        }

        // All remaining routes mutate or run agents on this conversation: require 'act' permission.
        assertCanAct(identity, convId);

        if (!sub && method === 'PATCH') {
          const body = await readJsonBody(req);
          const updated = notebook.updateConversation(convId, body);
          notifySynced(convId);
          return sendJson(res, 200, { conversation: updated });
        }
        if (!sub && method === 'DELETE') {
          await pool.coordinator.stopConversation(convId);
          notebook.deleteConversation(convId);
          notifyDeleted(convId);
          return sendJson(res, 200, { ok: true });
        }
        if (sub === 'send' && method === 'POST') {
          const body = await readJsonBody(req);
          const result = await pool.coordinator.sendMessage(convId, body);
          return sendJson(res, 200, result);
        }
        if (sub === 'stop' && method === 'POST') {
          const body = await readJsonBody(req);
          const result = await pool.coordinator.stopConversation(convId, body.nodeId || null);
          return sendJson(res, 200, result);
        }
        if (sub === 'head' && method === 'POST') {
          const body = await readJsonBody(req);
          const updated = pool.coordinator.selectHead(convId, body.nodeId);
          notifySynced(convId);
          return sendJson(res, 200, { conversation: updated });
        }
        if (sub === 'merge' && method === 'POST') {
          const body = await readJsonBody(req);
          const result = await pool.coordinator.mergeAnswers(convId, body.userNodeId, body);
          return sendJson(res, 200, result);
        }
        if (sub === 'regenerate' && method === 'POST') {
          const body = await readJsonBody(req);
          const result = await pool.coordinator.regenerateAnswer(convId, body.userNodeId, body);
          return sendJson(res, 200, result);
        }
        if (sub === 'ask-again' && method === 'POST') {
          const body = await readJsonBody(req);
          const result = await pool.coordinator.askAgain(convId, body.nodeId);
          return sendJson(res, 200, result);
        }
        if (sub === 'compact' && method === 'POST') {
          const body = await readJsonBody(req);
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
          const result = pool.coordinator.resumeQueue(convId);
          return sendJson(res, 200, result);
        }
        if (sub === 'live-terminal' && method === 'POST') {
          if (typeof startLiveTerminalForV2 !== 'function') {
            return sendJson(res, 501, { error: 'Embedded live terminal is not available on this server.' });
          }
          const body = await readJsonBody(req);
          const agentId = body.agentId || 'agy';
          const accountId = body.accountId || 'default';
          const binding = conv.headNodeId
            ? notebook.getNativeBinding(convId, agentId, accountId, conv.headNodeId)
            : null;
          const started = await startLiveTerminalForV2(identity, {
            conv,
            agentId,
            accountId,
            nativeSessionId: binding ? binding.nativeSessionId : null,
            nativeSessionPath: binding ? binding.nativeSessionPath : null,
          });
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

  function close() {
    eventBus.close();
    for (const p of pools.values()) p.hands.close();
    pools.clear();
    notebook.close();
  }

  return {
    notebook,
    eventBus,
    canSeeConversation,
    canActOnConversation,
    syncAllToV1,
    isNativePathOwnedByV2,
    v2IdForV1Key,
    handleRequest,
    handleUpgrade,
    searchForUser,
    notifyExternalChange,
    close,
  };
}

module.exports = { createV2Bridge };
