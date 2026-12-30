'use strict';
// Modular HTTP & WebSocket route handler for the Networked Remote Hands Bridge (design/122).
//
// Zero `fs` or `child_process` calls (100% disk-ratchet clean).
// Mounted cleanly from `server.js`:
//   - Before sign-in: POST /api/v2/remote-hands/pair, POST /api/v2/remote-hands/pair/poll
//   - WebSocket upgrade: GET /api/v2/remote-hands/ws (node bearer token chn_...)
//   - Authenticated (member+): /api/v2/remote-nodes and /api/v2/remote-nodes/*

const MAX_PAIR_BODY_BYTES = 64 * 1024;
const MAX_API_BODY_BYTES = 256 * 1024;
const RATE_MAP_MAX_KEYS = 4096;

function clientIpOf(req) {
  const raw = (req && req.socket && req.socket.remoteAddress) || 'unknown';
  return String(raw).replace(/^::ffff:/, '');
}

function createSlidingWindowLimiter({ max, windowMs }) {
  const hits = new Map();
  return function check(key, nowMs = Date.now()) {
    const k = String(key || 'unknown');
    if (hits.size > RATE_MAP_MAX_KEYS && !hits.has(k)) {
      // Evict stale entries first to bound memory strictly.
      for (const [hk, arr] of hits.entries()) {
        const fresh = arr.filter(ts => nowMs - ts < windowMs);
        if (fresh.length) hits.set(hk, fresh);
        else hits.delete(hk);
      }
      if (hits.size > RATE_MAP_MAX_KEYS) {
        const oldest = hits.keys().next().value;
        if (oldest !== undefined) hits.delete(oldest);
      }
    }
    const prev = hits.get(k) || [];
    const recent = prev.filter(ts => nowMs - ts < windowMs);
    if (recent.length >= max) {
      hits.set(k, recent);
      return false;
    }
    recent.push(nowMs);
    hits.set(k, recent);
    return true;
  };
}

function readJsonBody(req, maxBytes = MAX_API_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', chunk => {
      total += chunk.length;
      if (total > maxBytes) {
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
  if (res.writableEnded) return;
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

function createRemoteHandsRoutes({
  registry,
  isOwnerTier = () => false,
  isGuestUser = () => false,
  listRosterGroups = () => [],
  onAudit = () => {},
  pairStartRateMax = 10,
  pairPollRateMax = 180,
  pairCodeLookupMax = 30,
} = {}) {
  const allowPairStart = createSlidingWindowLimiter({ max: pairStartRateMax, windowMs: 10 * 60 * 1000 });
  const allowPairPoll = createSlidingWindowLimiter({ max: pairPollRateMax, windowMs: 5 * 60 * 1000 });
  const allowCodeLookup = createSlidingWindowLimiter({ max: pairCodeLookupMax, windowMs: 10 * 60 * 1000 });

  async function handleBeforeSignIn(req, res, u) {
    const pathname = u.pathname;
    const method = req.method || 'GET';
    if (pathname !== '/api/v2/remote-hands/pair' && pathname !== '/api/v2/remote-hands/pair/poll') {
      return false;
    }
    const ip = clientIpOf(req);
    try {
      if (pathname === '/api/v2/remote-hands/pair' && method === 'POST') {
        if (!allowPairStart(ip)) {
          sendJson(res, 429, { error: 'Too many pairing requests from this address; try again later.', code: 'PAIR_RATE_LIMITED' });
          return true;
        }
        const body = await readJsonBody(req, MAX_PAIR_BODY_BYTES);
        const started = registry.startPairing(body, { clientIp: ip });
        sendJson(res, 200, started);
        return true;
      }
      if (pathname === '/api/v2/remote-hands/pair/poll' && method === 'POST') {
        if (!allowPairPoll(ip)) {
          sendJson(res, 429, { error: 'Too many pairing poll requests; slow down and retry.', code: 'PAIR_RATE_LIMITED' });
          return true;
        }
        const body = await readJsonBody(req, 4096);
        const state = registry.pollPairing(body && body.pairing);
        sendJson(res, 200, state);
        return true;
      }
      sendJson(res, 405, { error: 'Method not allowed' });
      return true;
    } catch (err) {
      sendJson(res, err.status || 400, { error: err.message || 'Bad request', code: err.code || null });
      return true;
    }
  }

  function handleWsUpgrade(req, socket, head, u = null) {
    if (u && u.pathname !== '/api/v2/remote-hands/ws') return false;
    return registry.handleWsUpgrade(req, socket, head);
  }

  async function handleRequest(req, res, u, identity) {
    const pathname = u.pathname;
    const method = req.method || 'GET';
    if (pathname !== '/api/v2/remote-nodes' && !pathname.startsWith('/api/v2/remote-nodes/')) {
      return false;
    }

    if (isGuestUser(identity) || (identity && identity.user && identity.user.scope === 'guest')) {
      sendJson(res, 403, { error: 'Guest accounts cannot access remote compute nodes.', code: 'GUEST_FORBIDDEN' });
      return true;
    }

    try {
      if (pathname === '/api/v2/remote-nodes' && method === 'GET') {
        const nodes = registry.listNodesFor(identity);
        let groups = [];
        try { groups = listRosterGroups() || []; } catch {}
        sendJson(res, 200, {
          nodes,
          canEnrollTeam: Boolean(isOwnerTier(identity)),
          groups,
        });
        return true;
      }

      if (pathname === '/api/v2/remote-nodes/pair-code' && method === 'GET') {
        const lookupKey = `${(identity && identity.user && identity.user.id) || ''}:${clientIpOf(req)}`;
        if (!allowCodeLookup(lookupKey)) {
          sendJson(res, 429, { error: 'Too many pairing code lookup attempts; wait a few minutes.', code: 'PAIR_RATE_LIMITED' });
          return true;
        }
        const code = u.searchParams.get('code') || '';
        const info = registry.describePairingCode(code, identity);
        if (!info) {
          sendJson(res, 404, { error: 'This pairing code is not waiting here or has expired.', code: 'PAIR_CODE_NOT_FOUND' });
          return true;
        }
        sendJson(res, 200, { pending: info });
        return true;
      }

      if (pathname === '/api/v2/remote-nodes/pair/approve' && method === 'POST') {
        const lookupKey = `approve:${(identity && identity.user && identity.user.id) || ''}:${clientIpOf(req)}`;
        if (!allowCodeLookup(lookupKey)) {
          sendJson(res, 429, { error: 'Too many pairing approval attempts; wait a few minutes.', code: 'PAIR_RATE_LIMITED' });
          return true;
        }
        const body = await readJsonBody(req, MAX_API_BODY_BYTES);
        const result = registry.approvePairing(identity, {
          code: body.code,
          deny: Boolean(body.deny || body.decision === 'deny'),
          name: body.name,
          scope: body.scope,
          groups: body.groups,
          allowEveryone: body.allowEveryone,
          tags: body.tags,
        });
        try {
          const denied = Boolean(body.deny || body.decision === 'deny');
          onAudit({
            action: denied ? 'remote_node.pairing_denied' : 'remote_node.enrolled',
            actor: identity && identity.user,
            targetType: 'remote-node',
            targetId: (result && result.node && result.node.id) || String(body.code || ''),
            ok: true,
            detail: denied ? { denied: true } : {
              name: result && result.node && result.node.name,
              scope: result && result.node && result.node.scope,
              mode: result && result.node && result.node.mode,
              groups: result && result.node && result.node.groups,
            },
          });
        } catch {}
        sendJson(res, 200, result);
        return true;
      }

      const m = /^\/api\/v2\/remote-nodes\/([^/]+)(?:\/(.*))?$/.exec(pathname);
      if (m) {
        const nodeId = decodeURIComponent(m[1]);
        const sub = m[2] || '';

        if (!sub && method === 'GET') {
          const node = registry.getNodeFor(identity, nodeId);
          sendJson(res, 200, { node });
          return true;
        }

        if (sub === 'capabilities' && method === 'GET') {
          const node = registry.getNodeFor(identity, nodeId);
          const refresh = u.searchParams.get('refresh') === '1';
          let connections = null;
          if (refresh && node.online && node.canUse) {
            try {
              const { client } = registry.getAuthorizedClient(identity, nodeId);
              connections = await client.call('discover', [{ refresh: true }], 25000);
            } catch {}
          }
          sendJson(res, 200, {
            node: registry.getNodeFor(identity, nodeId),
            hardware: node.hardware,
            harnesses: node.harnesses,
            allowedDirsMeta: node.allowedDirsMeta,
            maxAccessMeta: node.maxAccessMeta,
            ...(connections ? { connections } : {}),
          });
          return true;
        }

        if (sub === 'pause' && method === 'POST') {
          const body = await readJsonBody(req, 16 * 1024);
          const paused = body.paused !== undefined ? Boolean(body.paused) : true;
          const node = registry.setNodePaused(identity, nodeId, paused, {
            reason: body.reason || '',
            abortActive: Boolean(body.abortActive),
          });
          sendJson(res, 200, { node });
          return true;
        }

        if (!sub && method === 'PATCH') {
          const body = await readJsonBody(req, 64 * 1024);
          const node = registry.updateNode(identity, nodeId, body);
          sendJson(res, 200, { node });
          return true;
        }

        if ((!sub && method === 'DELETE') || (sub === 'revoke' && method === 'POST')) {
          const body = method === 'POST' ? await readJsonBody(req, 16 * 1024) : {};
          const reason = (body && body.reason) || 'Revoked by user';
          const result = registry.revokeNode(identity, nodeId, { reason });
          try {
            onAudit({
              action: 'remote_node.revoked',
              actor: identity && identity.user,
              targetType: 'remote-node',
              targetId: nodeId,
              ok: true,
              detail: { name: result && result.name, scope: result && result.scope, reason },
            });
          } catch {}
          sendJson(res, 200, result);
          return true;
        }
      }

      sendJson(res, 404, { error: `Unknown remote-nodes route: ${method} ${pathname}` });
      return true;
    } catch (err) {
      sendJson(res, err.status || 500, { error: err.message || 'Server error', code: err.code || null });
      return true;
    }
  }

  return {
    handleBeforeSignIn,
    handleWsUpgrade,
    handleRequest,
  };
}

module.exports = { createRemoteHandsRoutes };
