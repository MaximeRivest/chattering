'use strict';
// team-signals-routes.js — Modular HTTP API & Cryptographically Signed Webhook Router (design/126).
//
// ZERO `fs` and ZERO `child_process` touches (100% disk-ratchet clean).
// Wired cleanly into `server.js` and classified in `policy.js`:
//   - Before sign-in (cryptographically signed HMAC + replay guard BEFORE parsing/trusting):
//       POST /api/webhooks/slack[/:connectorId]
//       POST /api/webhooks/github[/:connectorId]
//       POST /api/webhooks/linear[/:connectorId]
//   - Authenticated (member minimum; guests & walled accounts denied):
//       /api/team-signals, /api/team-signals/*
//       /api/team-connectors, /api/team-connectors/* (GET masked for members; mutations/test/poll admin-only!)
//       /api/team-systems, /api/team-systems/* (project owners & admins manage; authorized approvers decide!)

const S = require('./signals.js');
const CC = require('./company-connectors.js');
const TSE = require('./team-systems-engine.js');

const MAX_JSON_BYTES = 512 * 1024;
const MAX_WEBHOOK_BYTES = 1024 * 1024;
const WEBHOOK_RATE_MAP_MAX = 4096;

function clientIpOf(req) {
  const raw = (req && req.socket && req.socket.remoteAddress) || 'unknown';
  return String(raw).replace(/^::ffff:/, '');
}

function createWindowLimiter({ max, windowMs }) {
  const buckets = new Map();
  return function hit(key, nowMs = Date.now(), { peekOnly = false } = {}) {
    const k = String(key || 'unknown');
    if (buckets.size > WEBHOOK_RATE_MAP_MAX && !buckets.has(k)) {
      for (const [bk, arr] of buckets.entries()) {
        const fresh = arr.filter(ts => nowMs - ts < windowMs);
        if (fresh.length) buckets.set(bk, fresh);
        else buckets.delete(bk);
      }
      if (buckets.size > WEBHOOK_RATE_MAP_MAX) {
        const oldest = buckets.keys().next().value;
        if (oldest !== undefined) buckets.delete(oldest);
      }
    }
    const prev = buckets.get(k) || [];
    const recent = prev.filter(ts => nowMs - ts < windowMs);
    if (recent.length >= max) {
      buckets.set(k, recent);
      return false;
    }
    if (!peekOnly) recent.push(nowMs);
    buckets.set(k, recent);
    return true;
  };
}

function safeDecodeParam(raw) {
  try { return decodeURIComponent(String(raw || '')); } catch {
    throw Object.assign(new Error('Malformed URL parameter.'), { status: 400 });
  }
}

function readRawBody(req, maxBytes = MAX_JSON_BYTES) {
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
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJsonBody(req, maxBytes = MAX_JSON_BYTES) {
  const buf = await readRawBody(req, maxBytes);
  const text = buf.toString('utf8').trim();
  if (!text) return {};
  try { return JSON.parse(text); }
  catch { throw Object.assign(new Error('Invalid JSON body.'), { status: 400 }); }
}

function sendJson(res, status, data) {
  if (res.writableEnded) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(data));
}

function userIdOf(identity) {
  return (identity && identity.user && identity.user.id) ? String(identity.user.id) : 'owner';
}

function createTeamSignalsRoutes({
  store,
  engine,
  isOwnerTier = id => Boolean(id && ['console', 'owner', 'admin'].includes(id.tier)),
  isProjectOwner = () => false,
  canSeeProject = () => true,
  listProjectsFor = () => [],
  listGroups = () => [],
  removeTeamSignalIndex = null,
  broadcast = null,
  webhookRateMaxPerMin = 120,
  webhookAuthFailMaxPer5Min = 25,
} = {}) {
  if (!store || !engine) throw new Error('createTeamSignalsRoutes requires store and engine.');

  const allowWebhookReq = createWindowLimiter({ max: webhookRateMaxPerMin, windowMs: 60 * 1000 });
  const allowWebhookFail = createWindowLimiter({ max: webhookAuthFailMaxPer5Min, windowMs: 5 * 60 * 1000 });

  function isGuestOrWalled(identity) {
    return !identity || !identity.user || Boolean(identity.user.disabled)
      || identity.user.scope === 'guest' || identity.user.walled === true;
  }

  function visibilityOpts(identity) {
    return { identity, isOwnerTier, canSeeProject };
  }

  function canSeeSystem(identity, sys) {
    if (!sys || isGuestOrWalled(identity)) return false;
    if (isOwnerTier(identity)) return true;
    const groups = CC.normalizeGroups(sys.allowedGroups || []);
    if (groups.length) {
      const ug = new Set(CC.normalizeGroups((identity.user && identity.user.groups) || []));
      if (!groups.some(g => ug.has(g))) return false;
    }
    if (sys.project) {
      try { return Boolean(canSeeProject(identity, sys.project)); } catch { return false; }
    }
    return true;
  }

  function canManageSystem(identity, project) {
    if (isGuestOrWalled(identity)) return false;
    if (isOwnerTier(identity)) return true;
    if (project) {
      try { return Boolean(isProjectOwner(identity, project)); } catch { return false; }
    }
    return false;
  }

  function canDecideApproval(identity, appr) {
    if (!appr || isGuestOrWalled(identity)) return false;
    if (isOwnerTier(identity)) return true;
    if (appr.project) {
      try { if (isProjectOwner(identity, appr.project)) return true; } catch {}
    }
    const uid = userIdOf(identity);
    if (Array.isArray(appr.approverUserIds) && appr.approverUserIds.includes(uid)) return true;
    const ug = new Set(CC.normalizeGroups((identity.user && identity.user.groups) || []));
    return Array.isArray(appr.approverGroups) && appr.approverGroups.some(g => ug.has(g));
  }

  function canSeeApproval(identity, appr) {
    if (!appr || isGuestOrWalled(identity)) return false;
    if (isOwnerTier(identity)) return true;
    if (canDecideApproval(identity, appr)) return true;
    if (appr.project && !canSeeProject(identity, appr.project)) return false;
    const sys = appr.systemSlug ? store.getTeamSystem(appr.systemSlug) : null;
    if (sys) return canSeeSystem(identity, sys);
    return !appr.approverGroups || appr.approverGroups.length === 0;
  }

  // ---- Before-Sign-In Cryptographically Signed Inbound Webhooks ------------

  async function handleWebhookRequest(req, res, u) {
    const method = String(req.method || 'GET').toUpperCase();
    if (method !== 'POST') {
      return sendJson(res, 405, { error: 'Webhooks require POST.' });
    }
    const m = /^\/api\/webhooks\/(slack|github|linear)(?:\/([^/]+))?\/?$/.exec(u.pathname);
    if (!m) {
      return sendJson(res, 404, { error: 'Unknown webhook provider.' });
    }
    const ip = clientIpOf(req);
    if (!allowWebhookReq(ip) || !allowWebhookFail(ip, Date.now(), { peekOnly: true })) {
      return sendJson(res, 429, { error: 'Too many webhook requests from this address; slow down and retry.' });
    }
    const provider = m[1];
    let connectorId = null;
    try { connectorId = m[2] ? safeDecodeParam(m[2]) : null; } catch (e) {
      return sendJson(res, 400, { error: e.message });
    }
    try {
      const rawBody = await readRawBody(req, MAX_WEBHOOK_BYTES);
      const out = await engine.handleWebhook(provider, {
        connectorId,
        headers: req.headers,
        rawBody,
      });
      if (!out.ok && (out.status === 401 || !out.status)) {
        allowWebhookFail(ip);
      }
      return sendJson(res, out.status || (out.ok ? 200 : 401), out.body || { ok: out.ok });
    } catch (err) {
      return sendJson(res, err.status || 500, { error: (err && err.message) || 'Webhook error' });
    }
  }

  // ---- Authenticated Team Signals / Connectors / Systems Routes ------------

  async function handleRequest(req, res, u, identity) {
    const method = String(req.method || 'GET').toUpperCase();
    const pathname = u.pathname;
    const uid = userIdOf(identity);
    const admin = Boolean(isOwnerTier(identity));

    if (isGuestOrWalled(identity)) {
      return sendJson(res, 403, { error: 'Team signals, connectors, and automations are not available to guests.' });
    }

    try {
      // =====================================================================
      // 1. /api/team-signals
      // =====================================================================
      if (pathname === '/api/team-signals' && method === 'GET') {
        const vis = visibilityOpts(identity);
        const items = store.listTeamSignals({
          source: u.searchParams.get('source') || undefined,
          project: u.searchParams.get('project') || undefined,
          connectorId: u.searchParams.get('connectorId') || undefined,
          channelOrRepo: u.searchParams.get('channel') || undefined,
          trust: u.searchParams.get('trust') || undefined,
          since: u.searchParams.get('since') || undefined,
          until: u.searchParams.get('until') || undefined,
          q: u.searchParams.get('q') || undefined,
          includeArchived: u.searchParams.get('includeArchived') === '1',
          compact: u.searchParams.get('compact') === '1',
          limit: Number(u.searchParams.get('limit')) || 80,
          offset: Number(u.searchParams.get('offset')) || 0,
        }, vis);
        const stats = store.teamSignalStats(vis);
        return sendJson(res, 200, {
          scope: 'team',
          items,
          stats,
          canAdmin: admin,
          projects: typeof listProjectsFor === 'function' ? listProjectsFor(identity) : [],
          groups: typeof listGroups === 'function' ? listGroups() : [],
        });
      }

      if (pathname === '/api/team-signals/item' && method === 'GET') {
        const id = u.searchParams.get('id') || '';
        const item = store.getTeamSignal(id);
        if (!item) return sendJson(res, 404, { error: 'Team signal not found.' });
        if (!store.canSeeTeamSignal(identity, item, visibilityOpts(identity))) {
          return sendJson(res, 403, { error: 'You do not have permission to view this team signal.' });
        }
        return sendJson(res, 200, { scope: 'team', item });
      }

      if (pathname === '/api/team-signals/project' && method === 'GET') {
        const project = u.searchParams.get('project') || '';
        if (!project) return sendJson(res, 400, { error: 'project query parameter is required.' });
        if (!admin && !canSeeProject(identity, project)) {
          return sendJson(res, 403, { error: 'You do not have access to this project.' });
        }
        const out = store.getTeamSignalsForProject(project, {
          since: u.searchParams.get('since') || null,
          limit: Number(u.searchParams.get('limit')) || 30,
          identity,
          isOwnerTier,
          canSeeProject,
        });
        return sendJson(res, 200, { scope: 'team', ...out });
      }

      if (pathname === '/api/team-signals/compact' && method === 'POST') {
        if (!admin) {
          return sendJson(res, 403, { error: 'Only administrators can compact or deduplicate team signals.' });
        }
        const body = await readJsonBody(req);
        const result = await store.compactDuplicates({
          dryRun: Boolean(body.dryRun),
          windowMs: body.windowMs ? Number(body.windowMs) : undefined,
        });
        if (!result.dryRun && typeof removeTeamSignalIndex === 'function') {
          for (const g of (result.merged || [])) {
            for (const rid of (g.removedIds || [])) {
              try { removeTeamSignalIndex(rid); } catch {}
            }
          }
        }
        engine.audit({
          action: 'team_signals.compacted',
          actorId: uid,
          dryRun: result.dryRun,
          scanned: result.scanned,
          duplicateGroups: result.duplicateGroups,
          removed: result.removed,
        });
        if (!result.dryRun && result.removed > 0 && typeof broadcast === 'function') {
          broadcast({ type: 'team-signals', action: 'compacted', removed: result.removed });
        }
        return sendJson(res, 200, { ok: true, ...result });
      }

      if (pathname === '/api/team-signals/archive' && method === 'POST') {
        const body = await readJsonBody(req);
        const item = store.getTeamSignal(String(body.id || ''));
        if (!item) return sendJson(res, 404, { error: 'Team signal not found.' });
        if (!canManageSystem(identity, item.project)) {
          return sendJson(res, 403, { error: 'Only project owners or administrators can archive team signals.' });
        }
        const updated = store.updateTeamSignal(item.id, { archived: body.archived !== false });
        if (typeof broadcast === 'function') {
          broadcast({ type: 'team-signals', action: 'updated', project: item.project || undefined });
        }
        return sendJson(res, 200, { ok: true, item: updated });
      }

      if (pathname === '/api/team-signals/ingest' && method === 'POST') {
        if (!admin) {
          return sendJson(res, 403, { error: 'Only administrators can directly ingest team signals.' });
        }
        const body = await readJsonBody(req);
        const items = Array.isArray(body.items) ? body.items : (body.signal ? [body.signal] : [body]);
        const out = await engine.ingestTeamSignals(items, { skipSystems: body.skipSystems === true });
        return sendJson(res, 200, { ok: true, ...out });
      }

      // =====================================================================
      // 2. /api/team-connectors
      // =====================================================================
      if (pathname === '/api/team-connectors' && method === 'GET') {
        const connectors = store.listConnectors();
        return sendJson(res, 200, {
          scope: 'team',
          connectors,
          kinds: CC.COMPANY_CONNECTOR_KINDS,
          webhookBase: {
            slack: '/api/webhooks/slack',
            github: '/api/webhooks/github',
            linear: '/api/webhooks/linear',
          },
          canAdmin: admin,
        });
      }

      if (pathname === '/api/team-connectors' || pathname.startsWith('/api/team-connectors/')) {
        if (!admin) {
          return sendJson(res, 403, { error: 'Only administrators can configure, test, or poll company connectors.' });
        }

        if (pathname === '/api/team-connectors' && (method === 'POST' || method === 'PUT')) {
          const body = await readJsonBody(req);
          const existed = Boolean(body.id && store.getConnectorWithSecrets(body.id));
          const saved = store.saveConnector(body, { updatedBy: uid });
          engine.audit({
            action: existed ? 'team_connector.updated' : 'team_connector.created',
            actorId: uid,
            connectorId: saved.id,
            kind: saved.kind,
            name: saved.name,
          });
          if (typeof broadcast === 'function') broadcast({ type: 'team-signals', action: 'connectors' });
          return sendJson(res, existed ? 200 : 201, { ok: true, connector: saved });
        }

        if (pathname === '/api/team-connectors/test' && method === 'POST') {
          const body = await readJsonBody(req);
          const resTest = await engine.testConnector(body.id && !body.config ? String(body.id) : body, { actorId: uid });
          return sendJson(res, 200, { ok: true, result: resTest });
        }

        if (pathname === '/api/team-connectors/poll' && method === 'POST') {
          const body = await readJsonBody(req);
          const out = await engine.pollConnector(String(body.id || ''), { actorId: uid });
          return sendJson(res, 200, out);
        }

        if (pathname === '/api/team-connectors/delete' && method === 'POST') {
          const body = await readJsonBody(req);
          const out = store.deleteConnector(String(body.id || ''));
          engine.audit({ action: 'team_connector.deleted', actorId: uid, connectorId: out.id });
          if (typeof broadcast === 'function') broadcast({ type: 'team-signals', action: 'connectors' });
          return sendJson(res, 200, { ok: true, ...out });
        }

        const cm = /^\/api\/team-connectors\/([^/]+)(?:\/(test|poll))?$/.exec(pathname);
        if (cm) {
          const conId = decodeURIComponent(cm[1]);
          const action = cm[2] || '';
          if (!action && method === 'GET') {
            const conn = store.getConnector(conId);
            if (!conn) return sendJson(res, 404, { error: 'Company connector not found.' });
            return sendJson(res, 200, { connector: conn });
          }
          if (!action && (method === 'PUT' || method === 'POST')) {
            const body = await readJsonBody(req);
            const saved = store.saveConnector({ ...body, id: conId }, { updatedBy: uid });
            engine.audit({ action: 'team_connector.updated', actorId: uid, connectorId: saved.id, kind: saved.kind });
            if (typeof broadcast === 'function') broadcast({ type: 'team-signals', action: 'connectors' });
            return sendJson(res, 200, { ok: true, connector: saved });
          }
          if (!action && method === 'DELETE') {
            const out = store.deleteConnector(conId);
            engine.audit({ action: 'team_connector.deleted', actorId: uid, connectorId: conId });
            if (typeof broadcast === 'function') broadcast({ type: 'team-signals', action: 'connectors' });
            return sendJson(res, 200, { ok: true, ...out });
          }
          if (action === 'test' && method === 'POST') {
            const resTest = await engine.testConnector(conId, { actorId: uid });
            return sendJson(res, 200, { ok: true, result: resTest });
          }
          if (action === 'poll' && method === 'POST') {
            const out = await engine.pollConnector(conId, { actorId: uid });
            return sendJson(res, 200, out);
          }
        }
      }

      // =====================================================================
      // 3. /api/team-systems
      // =====================================================================
      if (pathname === '/api/team-systems' && method === 'GET') {
        const allSystems = store.listTeamSystems().filter(s => canSeeSystem(identity, s)).map(s => ({
          ...s,
          canManage: canManageSystem(identity, s.project),
        }));
        const allApprovals = store.listTeamApprovals({ limit: 50 }).filter(a => canSeeApproval(identity, a))
          .map(a => ({ ...a, canDecide: canDecideApproval(identity, a) }));
        return sendJson(res, 200, {
          scope: 'team',
          systems: allSystems,
          approvals: allApprovals,
          canAdmin: admin,
          projects: typeof listProjectsFor === 'function' ? listProjectsFor(identity) : [],
          groups: typeof listGroups === 'function' ? listGroups() : [],
        });
      }

      if (pathname === '/api/team-systems/approvals' && method === 'GET') {
        const status = u.searchParams.get('status') || null;
        const approvals = store.listTeamApprovals({ status, limit: 80 }).filter(a => canSeeApproval(identity, a))
          .map(a => ({ ...a, canDecide: canDecideApproval(identity, a) }));
        return sendJson(res, 200, { approvals });
      }

      const apprM = /^\/api\/team-systems\/approvals\/([^/]+)\/decide$/.exec(pathname);
      if (apprM && method === 'POST') {
        const apprId = safeDecodeParam(apprM[1]);
        const appr = store.getTeamApproval(apprId);
        if (!appr) return sendJson(res, 404, { error: 'Approval request not found.' });
        const body = await readJsonBody(req);
        const decided = await engine.decideApproval(identity, apprId, {
          decision: String(body.decision || ''),
          note: String(body.note || ''),
        }, {
          isAdmin: admin,
          isProjectOwner: Boolean(appr.project && isProjectOwner(identity, appr.project)),
        });
        return sendJson(res, 200, { ok: true, approval: decided });
      }

      if (pathname === '/api/team-systems' && method === 'POST') {
        const body = await readJsonBody(req);
        const existing = body.slug || body.id ? store.getTeamSystem(body.slug || body.id) : null;
        const targetProject = body.project !== undefined ? (body.project || null) : (existing && existing.project) || null;
        // Check management rights on BOTH existing.project (prevents cross-project takeover!)
        // AND targetProject (prevents reassigning an automation onto another team's project!).
        if ((existing && !canManageSystem(identity, existing.project)) || !canManageSystem(identity, targetProject)) {
          return sendJson(res, 403, { error: 'Only project owners or administrators can create or edit team automations.' });
        }
        const normalized = TSE.normalizeTeamSystem(body, existing, { isAdmin: admin });
        if (normalized.execution.allowExternalFull && admin) {
          normalized.execution.allowExternalFullApprovedBy = uid;
        }
        const saved = store.saveTeamSystem(normalized, { updatedBy: uid });
        engine.audit({
          action: existing ? 'team_system.updated' : 'team_system.created',
          actorId: uid,
          systemId: saved.id,
          systemSlug: saved.slug,
          project: saved.project,
        });
        if (normalized.execution.allowExternalFull && (!existing || !(existing.execution && existing.execution.allowExternalFull))) {
          engine.audit({
            action: 'team_system.external_full_override',
            actorId: uid,
            systemId: saved.id,
            systemSlug: saved.slug,
            justification: normalized.execution.allowExternalFullJustification,
          });
        }
        if (typeof broadcast === 'function') {
          broadcast({ type: 'team-systems', action: 'saved', project: saved.project || undefined, slug: saved.slug });
        }
        return sendJson(res, existing ? 200 : 201, { ok: true, system: saved });
      }

      if (pathname === '/api/team-systems/toggle' && method === 'POST') {
        const body = await readJsonBody(req);
        const existing = store.getTeamSystem(String(body.slug || body.id || ''));
        if (!existing) return sendJson(res, 404, { error: 'Team automation not found.' });
        if (!canManageSystem(identity, existing.project)) {
          return sendJson(res, 403, { error: 'Only project owners or administrators can toggle this team automation.' });
        }
        const normalized = TSE.normalizeTeamSystem(
          { ...existing, enabled: body.enabled !== undefined ? Boolean(body.enabled) : !existing.enabled },
          existing,
          { isAdmin: admin }
        );
        const saved = store.saveTeamSystem(normalized, { updatedBy: uid });
        engine.audit({ action: 'team_system.toggled', actorId: uid, systemSlug: saved.slug, enabled: saved.enabled });
        if (typeof broadcast === 'function') {
          broadcast({ type: 'team-systems', action: 'saved', project: saved.project || undefined, slug: saved.slug });
        }
        return sendJson(res, 200, { ok: true, system: saved });
      }

      if (pathname === '/api/team-systems/delete' && method === 'POST') {
        const body = await readJsonBody(req);
        const existing = store.getTeamSystem(String(body.slug || body.id || ''));
        if (!existing) return sendJson(res, 404, { error: 'Team automation not found.' });
        if (!canManageSystem(identity, existing.project)) {
          return sendJson(res, 403, { error: 'Only project owners or administrators can delete this team automation.' });
        }
        const out = store.deleteTeamSystem(existing.slug);
        engine.audit({ action: 'team_system.deleted', actorId: uid, systemSlug: existing.slug, project: existing.project });
        if (typeof broadcast === 'function') {
          broadcast({ type: 'team-systems', action: 'deleted', project: existing.project || undefined, slug: existing.slug });
        }
        return sendJson(res, 200, { ok: true, ...out });
      }

      if (pathname === '/api/team-systems/run' && method === 'POST') {
        const body = await readJsonBody(req);
        const existing = store.getTeamSystem(String(body.slug || body.id || ''));
        if (!existing) return sendJson(res, 404, { error: 'Team automation not found.' });
        if (!canManageSystem(identity, existing.project)) {
          return sendJson(res, 403, { error: 'Only project owners or administrators can trigger this team automation.' });
        }
        const sig = body.signalId ? store.getTeamSignal(String(body.signalId)) : null;
        if (body.signalId && (!sig || !store.canSeeTeamSignal(identity, sig, visibilityOpts(identity)))) {
          return sendJson(res, 403, { error: 'You do not have permission to trigger a run with that team signal.' });
        }
        const run = await engine.fireTeamSystem(existing, {
          triggerKind: sig ? 'signal' : 'manual',
          signal: sig || null,
          dedupeKey: sig ? sig.dedupeKey : `manual:${Date.now()}`,
        }, { actorIdentity: identity });
        return sendJson(res, 200, { ok: true, run });
      }

      const sm = /^\/api\/team-systems\/([^/]+)(?:\/(toggle|run))?$/.exec(pathname);
      if (sm) {
        const slug = safeDecodeParam(sm[1]);
        const action = sm[2] || '';
        const existing = store.getTeamSystem(slug);
        if (!existing) return sendJson(res, 404, { error: 'Team automation not found.' });

        if (!action && method === 'GET') {
          if (!canSeeSystem(identity, existing)) {
            return sendJson(res, 403, { error: 'You do not have permission to view this team automation.' });
          }
          return sendJson(res, 200, {
            system: { ...existing, canManage: canManageSystem(identity, existing.project) },
          });
        }

        if (!canManageSystem(identity, existing.project)) {
          return sendJson(res, 403, { error: 'Only project owners or administrators can manage this team automation.' });
        }

        if (!action && (method === 'PUT' || method === 'POST')) {
          const body = await readJsonBody(req);
          const nextProj = body.project !== undefined ? (body.project || null) : existing.project;
          if (!canManageSystem(identity, nextProj)) {
            return sendJson(res, 403, { error: 'Only project owners or administrators can assign this team automation to that project.' });
          }
          const normalized = TSE.normalizeTeamSystem({ ...body, slug: existing.slug }, existing, { isAdmin: admin });
          if (normalized.execution.allowExternalFull && admin) {
            normalized.execution.allowExternalFullApprovedBy = uid;
          }
          const saved = store.saveTeamSystem(normalized, { updatedBy: uid });
          engine.audit({ action: 'team_system.updated', actorId: uid, systemId: saved.id, systemSlug: saved.slug });
          if (normalized.execution.allowExternalFull && !(existing.execution && existing.execution.allowExternalFull)) {
            engine.audit({
              action: 'team_system.external_full_override',
              actorId: uid,
              systemId: saved.id,
              systemSlug: saved.slug,
              justification: normalized.execution.allowExternalFullJustification,
            });
          }
          if (typeof broadcast === 'function') {
            broadcast({ type: 'team-systems', action: 'saved', project: saved.project || undefined, slug: saved.slug });
          }
          return sendJson(res, 200, { ok: true, system: saved });
        }

        if (!action && method === 'DELETE') {
          const out = store.deleteTeamSystem(existing.slug);
          engine.audit({ action: 'team_system.deleted', actorId: uid, systemSlug: existing.slug });
          if (typeof broadcast === 'function') {
            broadcast({ type: 'team-systems', action: 'deleted', project: existing.project || undefined, slug: existing.slug });
          }
          return sendJson(res, 200, { ok: true, ...out });
        }

        if (action === 'toggle' && method === 'POST') {
          const body = await readJsonBody(req);
          const normalized = TSE.normalizeTeamSystem(
            { ...existing, enabled: body.enabled !== undefined ? Boolean(body.enabled) : !existing.enabled },
            existing,
            { isAdmin: admin }
          );
          const saved = store.saveTeamSystem(normalized, { updatedBy: uid });
          engine.audit({ action: 'team_system.toggled', actorId: uid, systemSlug: saved.slug, enabled: saved.enabled });
          if (typeof broadcast === 'function') {
            broadcast({ type: 'team-systems', action: 'saved', project: saved.project || undefined, slug: saved.slug });
          }
          return sendJson(res, 200, { ok: true, system: saved });
        }

        if (action === 'run' && method === 'POST') {
          const body = await readJsonBody(req);
          const sig = body.signalId ? store.getTeamSignal(String(body.signalId)) : null;
          if (body.signalId && (!sig || !store.canSeeTeamSignal(identity, sig, visibilityOpts(identity)))) {
            return sendJson(res, 403, { error: 'You do not have permission to trigger a run with that team signal.' });
          }
          const run = await engine.fireTeamSystem(existing, {
            triggerKind: sig ? 'signal' : 'manual',
            signal: sig || null,
            dedupeKey: sig ? sig.dedupeKey : `manual:${Date.now()}`,
          }, { actorIdentity: identity });
          return sendJson(res, 200, { ok: true, run });
        }
      }

      return sendJson(res, 404, { error: `Unknown team signals route: ${method} ${pathname}` });
    } catch (err) {
      return sendJson(res, err.status || 500, {
        error: (err && err.message) || 'Internal error',
        code: (err && err.code) || null,
      });
    }
  }

  return {
    handleWebhookRequest,
    handleRequest,
  };
}

module.exports = {
  createTeamSignalsRoutes,
};
