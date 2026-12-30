'use strict';
// Hub-side Remote Hands Node Registry & WebSocket Gateway (design/122).
//
// Manages:
//   - TV-code style one-time node enrollment & pairing (`POST /api/v2/remote-hands/pair` -> approve -> poll)
//   - Revocable per-node bearer credentials (`chn_...`, 256-bit entropy, SHA-256 hashed at rest)
//   - Ironclad two-scope access control:
//       * `personal` (Laptop Bridge): strictly bound to ONE `ownerUserId`.
//         NEVER inspectable, manageable, or usable by Hub admins or teammates!
//       * `team` (Shared Compute / GPU Node): admin-enrolled with group allowlist (`groups` or `everyone`).
//   - Live outbound WebSocket gateway (`/api/v2/remote-hands/ws`) + `RemoteHandsClient` table
//   - Instant pause & instant revocation (closes live WS + aborts active runs immediately)

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { acceptWebSocket, refuseUpgrade } = require('../../wsserver.js');
const {
  HANDS_PROTOCOL_VERSION,
  MAX_FRAME_BYTES,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_TIMEOUT_MS,
  HELLO_TIMEOUT_MS,
  WS_CLOSE,
  MSG_TYPES,
  NODE_SCOPES,
  NODE_MODES,
  normalizeAccessLevel,
  decodeFrame,
} = require('../protocol/hands-transport.js');
const { RemoteHandsClient } = require('./remote-hands-client.js');

const NODE_TOKEN_PREFIX = 'chn_';
const PAIRING_TOKEN_PREFIX = 'rnp_';
const PAIR_TTL_MS = 10 * 60 * 1000;
const PAIR_PENDING_MAX = 32;
// Unambiguous alphabet: no 0/O, 1/I/L.
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

function sha256(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex');
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function fail(message, status = 400, code = null) {
  return Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
}

function cleanText(v, max = 80) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

function cleanStringList(raw, { maxItems = 32, maxLen = 48, lower = true, re = /^[a-z0-9][a-z0-9._:-]{0,47}$/i } = {}) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    let s = cleanText(item, maxLen);
    if (lower) s = s.toLowerCase();
    if (!s || (re && !re.test(s))) continue;
    if (!out.includes(s)) out.push(s);
    if (out.length >= maxItems) break;
  }
  return out;
}

function cleanDirMetaList(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    const s = cleanText(item, 512);
    if (s && !out.includes(s)) out.push(s);
    if (out.length >= 32) break;
  }
  return out;
}

function cleanHardware(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const gpus = Array.isArray(raw.gpus)
    ? raw.gpus.slice(0, 16).filter(g => g && typeof g === 'object').map(g => ({
        name: cleanText(g.name, 100) || 'GPU',
        vramMB: Number.isFinite(Number(g.vramMB ?? g.vramMb)) ? Math.max(0, Math.round(Number(g.vramMB ?? g.vramMb))) : null,
        driverVersion: cleanText(g.driverVersion, 40) || null,
      }))
    : [];
  return {
    hostname: cleanText(raw.hostname, 120) || '',
    platform: cleanText(raw.platform, 32) || '',
    arch: cleanText(raw.arch, 32) || '',
    cpus: Number.isFinite(Number(raw.cpus)) ? Math.max(0, Math.min(4096, Math.round(Number(raw.cpus)))) : 0,
    cpuModel: cleanText(raw.cpuModel, 120) || '',
    memoryBytes: Number.isFinite(Number(raw.memoryBytes)) ? Math.max(0, Math.round(Number(raw.memoryBytes))) : 0,
    gpus,
  };
}

function cleanHarnesses(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const h of raw.slice(0, 24)) {
    if (!h || typeof h !== 'object') continue;
    const agentId = cleanText(h.agentId || h.id, 32).toLowerCase();
    if (!agentId) continue;
    out.push({
      agentId,
      name: cleanText(h.name || agentId, 60),
      available: Boolean(h.available),
      version: cleanText(h.version, 60) || null,
      modelsCount: Number.isFinite(Number(h.modelsCount)) ? Math.max(0, Math.round(Number(h.modelsCount))) : 0,
      defaultModelId: cleanText(h.defaultModelId, 120) || null,
    });
  }
  return out;
}

function newPairingCode() {
  const bytes = crypto.randomBytes(8);
  let s = '';
  for (let i = 0; i < 8; i++) s += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return s.slice(0, 4) + '-' + s.slice(4);
}

function normalizePairingCode(raw) {
  return String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '').replace(/^(.{4})(.{4})$/, '$1-$2');
}

function extractBearerToken(req) {
  const auth = String((req && req.headers && req.headers.authorization) || '').trim();
  const m = /^Bearer\s+(\S+)$/i.exec(auth);
  return m ? m[1] : '';
}

function createRemoteHandsRegistry({
  file = null,
  now = () => Date.now(),
  isOwnerTier = () => false,
  isGuestUser = () => false,
  resolveUser = null,
  heartbeatIntervalMs = HEARTBEAT_INTERVAL_MS,
  heartbeatTimeoutMs = HEARTBEAT_TIMEOUT_MS,
  helloTimeoutMs = HELLO_TIMEOUT_MS,
  maxFrameBytes = MAX_FRAME_BYTES,
  onNodeChange = null,
  log = () => {},
} = {}) {
  const persistFile = file && file !== ':memory:' ? String(file) : null;

  // hub-own: remote hands enrolled node registry persistence (hashed tokens & metadata)
  function loadState() {
    if (!persistFile) return { v: 1, nodes: [] };
    try {
      const raw = JSON.parse(fs.readFileSync(persistFile, 'utf8'));
      const nodes = Array.isArray(raw && raw.nodes) ? raw.nodes : [];
      return { v: 1, nodes: nodes.map(normalizeStoredNode).filter(Boolean) };
    } catch {
      return { v: 1, nodes: [] };
    }
  }

  // hub-own: remote hands enrolled node registry atomic persistence (0600, hashes only)
  function saveState() {
    if (!persistFile) return;
    fs.mkdirSync(path.dirname(persistFile), { recursive: true, mode: 0o700 });
    const tmp = `${persistFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const serialized = JSON.stringify({ v: 1, nodes: state.nodes }, null, 2) + '\n';
    fs.writeFileSync(tmp, serialized, { mode: 0o600 });
    fs.renameSync(tmp, persistFile);
  }

  function normalizeStoredNode(raw) {
    if (!raw || typeof raw !== 'object' || !raw.id || !raw.tokenHash) return null;
    const scope = NODE_SCOPES.includes(raw.scope) ? raw.scope : 'personal';
    const mode = NODE_MODES.includes(raw.mode) ? raw.mode : (scope === 'personal' ? 'laptop' : 'server');
    const rawGroups = cleanStringList(raw.groups);
    const hasEveryone = Boolean(raw.allowEveryone) || rawGroups.includes('everyone') || rawGroups.includes('*');
    const groups = scope === 'team' ? rawGroups.filter(g => g !== 'everyone' && g !== '*') : [];
    return {
      id: String(raw.id),
      name: cleanText(raw.name, 80) || String(raw.id),
      scope,
      mode,
      ownerUserId: String(raw.ownerUserId || ''),
      ownerUserName: cleanText(raw.ownerUserName, 80) || '',
      groups,
      allowEveryone: scope === 'team' ? hasEveryone : false,
      tags: cleanStringList(raw.tags, { maxItems: 24, maxLen: 48 }),
      tokenHash: String(raw.tokenHash),
      tokenPrefix: cleanText(raw.tokenPrefix, 16) || 'chn_…',
      hubPaused: Boolean(raw.hubPaused),
      allowedDirsMeta: cleanDirMetaList(raw.allowedDirsMeta),
      maxAccessMeta: normalizeAccessLevel(raw.maxAccessMeta, mode === 'laptop' ? 'ask' : 'full'),
      hardware: cleanHardware(raw.hardware),
      harnesses: cleanHarnesses(raw.harnesses),
      createdAt: raw.createdAt || new Date(now()).toISOString(),
      lastSeenAt: raw.lastSeenAt || null,
    };
  }

  let state = loadState();
  const pending = new Map(); // sha256(pairingToken) -> pending pairing record
  const clients = new Map(); // nodeId -> RemoteHandsClient

  function notifyChange(node, kind) {
    if (!node || typeof onNodeChange !== 'function') return;
    try {
      onNodeChange({
        nodeId: node.id,
        scope: node.scope,
        ownerUserId: node.ownerUserId,
        kind,
      });
    } catch {}
  }

  function ensureClient(node) {
    let client = clients.get(node.id);
    if (client) {
      client.nodeName = node.name;
      return client;
    }
    client = new RemoteHandsClient({
      nodeId: node.id,
      nodeName: node.name,
      hubPaused: node.hubPaused,
      maxFrameBytes,
      heartbeatIntervalMs,
      heartbeatTimeoutMs,
      onCapabilities: msg => {
        const cur = findNodeById(node.id);
        if (!cur) return;
        let changed = false;
        if (msg.hardware) {
          cur.hardware = cleanHardware(msg.hardware);
          changed = true;
        }
        if (Array.isArray(msg.harnesses)) {
          cur.harnesses = cleanHarnesses(msg.harnesses);
          changed = true;
        }
        if (msg.policy && typeof msg.policy === 'object') {
          if (Array.isArray(msg.policy.allowedDirs)) {
            cur.allowedDirsMeta = cleanDirMetaList(msg.policy.allowedDirs);
            changed = true;
          }
          if (msg.policy.maxAccess) {
            cur.maxAccessMeta = normalizeAccessLevel(msg.policy.maxAccess, cur.maxAccessMeta);
            changed = true;
          }
        }
        cur.lastSeenAt = new Date(now()).toISOString();
        if (changed) saveState();
        notifyChange(cur, 'capabilities');
      },
      onAgentPauseChange: () => {
        const cur = findNodeById(node.id);
        if (cur) notifyChange(cur, 'pause');
      },
      onStateChange: () => {
        const cur = findNodeById(node.id);
        if (cur) notifyChange(cur, 'status');
      },
    });
    clients.set(node.id, client);
    return client;
  }

  function findNodeById(nodeId) {
    const id = String(nodeId || '');
    return state.nodes.find(n => n.id === id) || null;
  }

  // ---- Identity & Zero-Trust Access Control ----

  function viewerInfo(identity) {
    if (!identity || !identity.user || !identity.user.id) return null;
    const uid = String(identity.user.id);
    let liveUser = null;
    if (typeof resolveUser === 'function') {
      try { liveUser = resolveUser(uid) || null; } catch {}
    }
    const disabled = Boolean(identity.user.disabled || (liveUser && liveUser.disabled));
    const guest = Boolean(isGuestUser(identity) || (liveUser && liveUser.scope === 'guest'));
    const admin = Boolean(isOwnerTier(identity)) && !disabled && !guest;
    const rawGroups = (liveUser && Array.isArray(liveUser.groups))
      ? liveUser.groups
      : (Array.isArray(identity.user.groups) ? identity.user.groups : []);
    const groups = cleanStringList(rawGroups);
    return {
      userId: uid,
      name: cleanText((liveUser && liveUser.name) || identity.user.name, 80) || uid,
      disabled,
      guest,
      admin,
      groups,
    };
  }

  // IRONCLAD RULE:
  //   - `personal` nodes are EXCLUSIVELY accessible by `ownerUserId`.
  //     NOT EVEN Hub admins/owners may inspect, manage, pause, or run on them.
  //   - `team` nodes are never accessible by guests/walled users; execution requires
  //     either `allowEveryone`, membership in `node.groups`, or (when `groups` is
  //     empty and `!allowEveryone`) admin role.
  function canManageNode(identity, node) {
    const v = viewerInfo(identity);
    if (!v || v.disabled || v.guest || !node) return false;
    if (node.scope === 'personal') {
      return v.userId === node.ownerUserId;
    }
    return v.admin;
  }

  function canUseNode(identity, node) {
    const v = viewerInfo(identity);
    if (!v || v.disabled || v.guest || !node) return false;
    if (node.scope === 'personal') {
      return v.userId === node.ownerUserId;
    }
    // Team node
    if (node.allowEveryone) return true;
    if (Array.isArray(node.groups) && node.groups.length > 0) {
      return node.groups.some(g => v.groups.includes(g));
    }
    // Team node with empty groups and allowEveryone=false -> admin-only compute server.
    return v.admin;
  }

  function canSeeNode(identity, node) {
    const v = viewerInfo(identity);
    if (!v || v.disabled || v.guest || !node) return false;
    if (node.scope === 'personal') {
      return v.userId === node.ownerUserId;
    }
    return canUseNode(identity, node) || canManageNode(identity, node);
  }

  function assertCanSeeNode(identity, nodeId) {
    const node = findNodeById(nodeId);
    if (!node) throw fail(`Remote node "${nodeId}" not found.`, 404, 'NODE_NOT_FOUND');
    if (!canSeeNode(identity, node)) {
      if (node.scope === 'personal') {
        throw fail('Access denied: personal remote nodes can only be accessed by their owner.', 403, 'PERSONAL_NODE_FORBIDDEN');
      }
      throw fail('Access denied: you do not belong to an authorized group for this team compute node.', 403, 'TEAM_NODE_FORBIDDEN');
    }
    return node;
  }

  function assertCanUseNode(identity, nodeId) {
    const node = findNodeById(nodeId);
    if (!node) throw fail(`Remote node "${nodeId}" not found.`, 404, 'NODE_NOT_FOUND');
    if (!canUseNode(identity, node)) {
      if (node.scope === 'personal') {
        throw fail('Access denied: personal remote nodes can only be used by their owner.', 403, 'PERSONAL_NODE_FORBIDDEN');
      }
      throw fail('Access denied: you are not authorized to run work on this team compute node.', 403, 'TEAM_NODE_GROUP_FORBIDDEN');
    }
    return node;
  }

  function assertCanManageNode(identity, nodeId) {
    const node = findNodeById(nodeId);
    if (!node) throw fail(`Remote node "${nodeId}" not found.`, 404, 'NODE_NOT_FOUND');
    if (!canManageNode(identity, node)) {
      if (node.scope === 'personal') {
        throw fail('Access denied: only the laptop owner can manage their personal remote node.', 403, 'PERSONAL_NODE_FORBIDDEN');
      }
      throw fail('Access denied: only a Hub admin can manage shared team compute nodes.', 403, 'ADMIN_REQUIRED');
    }
    return node;
  }

  // Public view of a node for an authorized viewer. NEVER includes `tokenHash` or `token`.
  function publicNode(node, identity = null) {
    const client = clients.get(node.id) || null;
    const online = Boolean(client && client.isOnline);
    const agentPaused = Boolean(client && client.agentPaused);
    const paused = Boolean(node.hubPaused || agentPaused);
    const status = !online ? 'offline' : paused ? 'paused' : 'online';
    return {
      id: node.id,
      name: node.name,
      scope: node.scope,
      mode: node.mode,
      ownerUserId: node.ownerUserId,
      ownerUserName: node.ownerUserName || '',
      groups: node.scope === 'team' ? [...node.groups] : [],
      allowEveryone: node.scope === 'team' ? Boolean(node.allowEveryone) : false,
      tags: [...node.tags],
      tokenPrefix: node.tokenPrefix,
      status,
      online,
      paused,
      hubPaused: Boolean(node.hubPaused),
      agentPaused,
      rttMs: online && client ? client.rttMs : null,
      activeRunsCount: client ? client.activeRunsCount : 0,
      allowedDirsMeta: [...(node.allowedDirsMeta || [])],
      maxAccessMeta: node.maxAccessMeta || (node.mode === 'laptop' ? 'ask' : 'full'),
      hardware: node.hardware || null,
      harnesses: Array.isArray(node.harnesses) ? node.harnesses : [],
      createdAt: node.createdAt,
      lastSeenAt: node.lastSeenAt || null,
      connectedAt: online && client ? client.connectedAt : null,
      ...(identity ? {
        canUse: canUseNode(identity, node),
        canManage: canManageNode(identity, node),
      } : {}),
    };
  }

  function listNodesFor(identity) {
    return state.nodes
      .filter(n => canSeeNode(identity, n))
      .map(n => publicNode(n, identity));
  }

  function getNodeFor(identity, nodeId) {
    const node = assertCanSeeNode(identity, nodeId);
    return publicNode(node, identity);
  }

  function getAuthorizedClient(identity, nodeId) {
    const node = assertCanUseNode(identity, nodeId);
    return { node, client: ensureClient(node) };
  }

  // ---- One-Time Pairing Flow ----

  function prunePending() {
    const t = now();
    for (const [h, p] of pending.entries()) {
      if (t - p.createdAt > PAIR_TTL_MS) pending.delete(h);
    }
  }

  function startPairing(raw = {}, { clientIp = '' } = {}) {
    prunePending();
    if (pending.size >= PAIR_PENDING_MAX) {
      throw fail('Too many nodes are currently waiting to pair; try again in a few minutes.', 429, 'PAIRING_BUSY');
    }
    const normIp = String(clientIp || '').trim();
    if (normIp) {
      let fromIp = 0;
      for (const p of pending.values()) {
        if (p.clientIp === normIp && !p.approved && !p.denied) fromIp++;
      }
      if (fromIp >= 4) {
        throw fail('Too many pending pairing requests from this address; approve or wait for existing codes to expire.', 429, 'PAIRING_RATE_LIMITED');
      }
    }
    const mode = NODE_MODES.includes(String(raw.mode || '').toLowerCase())
      ? String(raw.mode).toLowerCase()
      : 'server';
    const requestedScope = NODE_SCOPES.includes(String(raw.requestedScope || raw.scope || '').toLowerCase())
      ? String(raw.requestedScope || raw.scope).toLowerCase()
      : (mode === 'laptop' ? 'personal' : 'team');
    const hardware = cleanHardware(raw.hardware);
    const defaultName = (hardware && hardware.hostname) || (mode === 'laptop' ? 'laptop' : 'compute-node');
    const name = cleanText(raw.name, 80) || defaultName;
    const tags = cleanStringList(raw.tags, { maxItems: 24, maxLen: 48 });
    const harnesses = cleanHarnesses(raw.harnesses);
    const policy = raw.policy && typeof raw.policy === 'object' ? raw.policy : {};
    const allowedDirsMeta = cleanDirMetaList(policy.allowedDirs || raw.allowedDirs);
    const maxAccessMeta = normalizeAccessLevel(policy.maxAccess || raw.maxAccess, mode === 'laptop' ? 'ask' : 'full');

    const pairing = PAIRING_TOKEN_PREFIX + crypto.randomBytes(24).toString('base64url');
    let code;
    do { code = newPairingCode(); } while ([...pending.values()].some(p => p.code === code));

    pending.set(sha256(pairing), {
      code,
      clientIp: normIp,
      name,
      mode,
      requestedScope,
      tags,
      hardware,
      harnesses,
      allowedDirsMeta,
      maxAccessMeta,
      createdAt: now(),
      approved: false,
      denied: false,
      nodeId: null,
      token: null,
      finalScope: null,
      finalName: null,
    });

    return {
      pairing,
      code,
      expiresIn: Math.round(PAIR_TTL_MS / 1000),
    };
  }

  function findPendingByCode(code) {
    prunePending();
    const norm = normalizePairingCode(code);
    if (!norm) return null;
    for (const [h, p] of pending.entries()) {
      if (p.code === norm) return [h, p];
    }
    return null;
  }

  function describePairingCode(code, identity) {
    const v = viewerInfo(identity);
    if (!v || v.disabled || v.guest) {
      throw fail('Guests cannot enroll remote compute nodes.', 403, 'GUEST_FORBIDDEN');
    }
    const hit = findPendingByCode(code);
    if (!hit) return null;
    const p = hit[1];
    return {
      code: p.code,
      name: p.name,
      mode: p.mode,
      requestedScope: p.requestedScope,
      tags: [...p.tags],
      hardware: p.hardware,
      harnesses: p.harnesses,
      allowedDirsMeta: [...p.allowedDirsMeta],
      maxAccessMeta: p.maxAccessMeta,
      approved: p.approved,
      denied: p.denied,
      canApproveTeam: v.admin,
    };
  }

  function approvePairing(identity, {
    code,
    deny = false,
    name = null,
    scope = null,
    groups = null,
    allowEveryone = undefined,
    tags = null,
  } = {}) {
    const v = viewerInfo(identity);
    if (!v || v.disabled || v.guest) {
      throw fail('Guests cannot approve remote node pairing.', 403, 'GUEST_FORBIDDEN');
    }
    const hit = findPendingByCode(code);
    if (!hit) {
      throw fail('This pairing code is not waiting here or has expired. Ask the remote node for a new code.', 404, 'PAIR_CODE_NOT_FOUND');
    }
    const [, p] = hit;
    if (p.approved || p.denied) {
      throw fail('This pairing code has already been answered.', 409, 'PAIR_CODE_USED');
    }
    if (deny) {
      p.denied = true;
      return { denied: true, code: p.code };
    }

    const chosenScope = scope
      ? String(scope).toLowerCase()
      : p.requestedScope;
    if (!NODE_SCOPES.includes(chosenScope)) {
      throw fail('Node scope must be "personal" or "team".', 400, 'INVALID_SCOPE');
    }
    if (chosenScope === 'team' && !v.admin) {
      throw fail('Only a Hub admin can enroll shared team compute nodes. Enroll your own device as "personal" instead.', 403, 'ADMIN_REQUIRED');
    }

    const rawGroups = Array.isArray(groups) ? cleanStringList(groups) : [];
    const hasEveryoneGroup = rawGroups.includes('everyone') || rawGroups.includes('*');
    const finalAllowEveryone = chosenScope === 'team'
      ? (allowEveryone !== undefined ? Boolean(allowEveryone) : (hasEveryoneGroup || rawGroups.length === 0))
      : false;
    const finalGroups = chosenScope === 'team'
      ? rawGroups.filter(g => g !== 'everyone' && g !== '*')
      : [];
    const finalTags = Array.isArray(tags) ? cleanStringList(tags, { maxItems: 24, maxLen: 48 }) : [...p.tags];
    const finalName = cleanText(name || p.name, 80) || p.name;

    const token = NODE_TOKEN_PREFIX + crypto.randomBytes(32).toString('base64url');
    const node = {
      id: 'rn_' + crypto.randomBytes(8).toString('hex'),
      name: finalName,
      scope: chosenScope,
      mode: p.mode,
      // Personal nodes are ALWAYS bound to the approving user — never caller-supplied!
      ownerUserId: v.userId,
      ownerUserName: v.name,
      groups: finalGroups,
      allowEveryone: finalAllowEveryone,
      tags: finalTags,
      tokenHash: sha256(token),
      tokenPrefix: token.slice(0, 10),
      hubPaused: false,
      allowedDirsMeta: [...p.allowedDirsMeta],
      maxAccessMeta: p.maxAccessMeta,
      hardware: p.hardware,
      harnesses: p.harnesses,
      createdAt: new Date(now()).toISOString(),
      lastSeenAt: null,
    };

    state.nodes.push(node);
    saveState();

    p.approved = true;
    p.nodeId = node.id;
    p.token = token;
    p.finalScope = node.scope;
    p.finalName = node.name;

    notifyChange(node, 'enrolled');
    return { node: publicNode(node, identity) };
  }

  function pollPairing(pairing) {
    prunePending();
    const h = sha256(String(pairing || ''));
    const p = pending.get(h);
    if (!p || now() - p.createdAt > PAIR_TTL_MS) {
      pending.delete(h);
      return { state: 'expired' };
    }
    if (p.denied) {
      pending.delete(h);
      return { state: 'denied' };
    }
    if (!p.approved) {
      return { state: 'waiting', code: p.code };
    }
    // One-time credential delivery: burn pending entry immediately!
    const result = {
      state: 'enrolled',
      nodeId: p.nodeId,
      token: p.token,
      name: p.finalName,
      scope: p.finalScope,
    };
    p.token = null;
    pending.delete(h);
    return result;
  }

  // ---- Node Management (Pause / Update / Revoke) ----

  function setNodePaused(identity, nodeId, paused, { reason = '', abortActive = false } = {}) {
    const node = assertCanManageNode(identity, nodeId);
    node.hubPaused = Boolean(paused);
    saveState();
    const client = clients.get(node.id);
    if (client) {
      client.setHubPaused(node.hubPaused, { reason, abortActive });
    } else {
      notifyChange(node, 'pause');
    }
    return publicNode(node, identity);
  }

  function updateNode(identity, nodeId, patch = {}) {
    const node = assertCanManageNode(identity, nodeId);
    if (patch.name !== undefined) {
      const n = cleanText(patch.name, 80);
      if (!n) throw fail('Node name cannot be empty.', 400);
      node.name = n;
      const c = clients.get(node.id);
      if (c) c.nodeName = n;
    }
    if (patch.tags !== undefined) {
      node.tags = cleanStringList(patch.tags, { maxItems: 24, maxLen: 48 });
    }
    if (patch.allowedDirsMeta !== undefined) {
      node.allowedDirsMeta = cleanDirMetaList(patch.allowedDirsMeta);
    }
    if (node.scope === 'team') {
      if (patch.groups !== undefined) {
        const cleaned = cleanStringList(patch.groups);
        if (cleaned.includes('everyone') || cleaned.includes('*')) {
          node.allowEveryone = true;
          node.groups = cleaned.filter(g => g !== 'everyone' && g !== '*');
        } else {
          node.groups = cleaned;
          if (patch.allowEveryone === undefined && cleaned.length > 0) {
            node.allowEveryone = false;
          }
        }
      }
      if (patch.allowEveryone !== undefined) {
        node.allowEveryone = Boolean(patch.allowEveryone);
      }
    }
    saveState();
    notifyChange(node, 'updated');
    return publicNode(node, identity);
  }

  function revokeNode(identity, nodeId, { reason = 'Revoked by user' } = {}) {
    const node = assertCanManageNode(identity, nodeId);
    return _revokeNodeInternal(node, reason);
  }

  function _revokeNodeInternal(node, reason = 'Node revoked') {
    state.nodes = state.nodes.filter(n => n.id !== node.id);
    saveState();
    const client = clients.get(node.id);
    if (client) {
      clients.delete(node.id);
      try { client.revokeAndClose(reason); } catch {}
    }
    notifyChange(node, 'revoked');
    return { revoked: true, nodeId: node.id, name: node.name, scope: node.scope };
  }

  // Called when a user is deleted or disabled from the Hub roster:
  // immediately disconnects and revokes all of their personal laptop nodes.
  function revokeAllForUser(userId, reason = 'User access removed') {
    const uid = String(userId || '');
    if (!uid) return 0;
    const ownedPersonal = state.nodes.filter(n => n.scope === 'personal' && n.ownerUserId === uid);
    for (const node of ownedPersonal) {
      _revokeNodeInternal(node, reason);
    }
    return ownedPersonal.length;
  }

  // ---- Token Auth & Outbound WebSocket Gateway ----

  function authenticateNodeToken(rawToken) {
    const tok = String(rawToken || '').trim();
    if (!tok.startsWith(NODE_TOKEN_PREFIX) || tok.length < 20) return null;
    const h = sha256(tok);
    for (const node of state.nodes) {
      if (safeEqual(node.tokenHash, h)) {
        // Fail closed for personal nodes whose owner has been disabled or removed.
        if (node.scope === 'personal' && node.ownerUserId && typeof resolveUser === 'function') {
          try {
            const owner = resolveUser(node.ownerUserId);
            if (!owner || owner.disabled) return null;
          } catch { return null; }
        }
        return node;
      }
    }
    return null;
  }

  function handleWsUpgrade(req, socket, head) {
    const token = extractBearerToken(req);
    const node = authenticateNodeToken(token);
    if (!node) {
      refuseUpgrade(socket, 401, 'Unauthorized');
      return false;
    }
    const ws = acceptWebSocket(req, socket, head, { maxPayload: maxFrameBytes });
    if (!ws) return false;

    let handshakeDone = false;
    const helloTimer = setTimeout(() => {
      if (!handshakeDone) {
        try { ws.close(WS_CLOSE.HELLO_TIMEOUT, 'Hello handshake timed out'); } catch {}
        try { if (ws.socket) ws.socket.destroy(); } catch {}
      }
    }, helloTimeoutMs);
    if (helloTimer.unref) helloTimer.unref();

    const onFirstMessage = raw => {
      if (handshakeDone) return;
      handshakeDone = true;
      clearTimeout(helloTimer);
      ws.removeListener('message', onFirstMessage);

      // Re-verify node was not revoked while hello was in flight.
      const liveNode = findNodeById(node.id);
      if (!liveNode) {
        try { ws.close(WS_CLOSE.REVOKED, 'Node revoked'); } catch {}
        try { if (ws.socket) ws.socket.destroy(); } catch {}
        return;
      }

      let msg;
      try {
        msg = decodeFrame(raw, { maxBytes: maxFrameBytes });
      } catch (err) {
        try { ws.close(WS_CLOSE.PROTOCOL_ERROR, (err && err.message) || 'Invalid hello frame'); } catch {}
        return;
      }

      if (msg.type !== MSG_TYPES.HELLO) {
        try { ws.close(WS_CLOSE.PROTOCOL_ERROR, 'First frame must be hello'); } catch {}
        return;
      }

      // Update node telemetry from hello.
      if (msg.hardware) liveNode.hardware = cleanHardware(msg.hardware);
      if (Array.isArray(msg.harnesses)) liveNode.harnesses = cleanHarnesses(msg.harnesses);
      if (msg.policy && typeof msg.policy === 'object') {
        if (Array.isArray(msg.policy.allowedDirs)) {
          liveNode.allowedDirsMeta = cleanDirMetaList(msg.policy.allowedDirs);
        }
        if (msg.policy.maxAccess) {
          liveNode.maxAccessMeta = normalizeAccessLevel(msg.policy.maxAccess, liveNode.maxAccessMeta);
        }
      }
      liveNode.lastSeenAt = new Date(now()).toISOString();
      saveState();

      const client = ensureClient(liveNode);
      client.attachWebSocket(ws, msg, {
        ackPayload: {
          nodeId: liveNode.id,
          name: liveNode.name,
          scope: liveNode.scope,
          mode: liveNode.mode,
          paused: Boolean(liveNode.hubPaused),
          heartbeatIntervalMs,
          maxFrameBytes,
          protocolVersion: HANDS_PROTOCOL_VERSION,
          serverTime: new Date(now()).toISOString(),
        },
      });
      log(`[remote-hands] connected: ${liveNode.name} (${liveNode.id}, ${liveNode.scope}/${liveNode.mode})`);
    };

    ws.on('message', onFirstMessage);
    ws.once('close', () => { clearTimeout(helloTimer); });
    ws.once('error', () => { clearTimeout(helloTimer); });
    return true;
  }

  function close() {
    for (const c of clients.values()) {
      try { c.close('Hub shutting down'); } catch {}
    }
    clients.clear();
    pending.clear();
  }

  return {
    // Pairing
    startPairing,
    describePairingCode,
    approvePairing,
    pollPairing,
    // Auth & Lookup
    authenticateNodeToken,
    canSeeNode,
    canUseNode,
    canManageNode,
    assertCanSeeNode,
    assertCanUseNode,
    assertCanManageNode,
    listNodesFor,
    getNodeFor,
    getAuthorizedClient,
    // Management
    setNodePaused,
    updateNode,
    revokeNode,
    revokeAllForUser,
    // Live gateway
    handleWsUpgrade,
    // Lifecycle
    close,
    reload() { state = loadState(); },
  };
}

module.exports = {
  createRemoteHandsRegistry,
  NODE_TOKEN_PREFIX,
  PAIRING_TOKEN_PREFIX,
  PAIR_TTL_MS,
  PAIR_PENDING_MAX,
  normalizePairingCode,
  extractBearerToken,
};
