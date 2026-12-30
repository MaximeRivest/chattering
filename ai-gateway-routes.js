'use strict';
// ai-gateway-routes.js — Modular HTTP API routes for Company AI Gateway &
// Per-Person Tool Credentials Vault (design/125).
//
// ZERO `fs` and ZERO `child_process` touches (100% disk-ratchet clean).
//
// RBAC & Privacy Invariants:
//   - All `/api/ai-gateway/*` admin endpoints (except `GET /api/ai-gateway/my-standing`)
//     strictly require owner/admin tier (`canManageGateway(identity)`).
//   - `GET /api/ai-gateway/my-standing` requires non-guest `member` and returns
//     ONLY the caller's own standing and allowed providers.
//   - `/api/tool-credentials` & `/api/tool-credentials/:id` require non-guest
//     `member` and are STRICTLY isolated to `identity.user.id`. Not even a Hub
//     owner/admin can list, read, write, or delete another person's personal
//     tool credentials (`403 PERSONAL_CREDENTIALS_PRIVATE`).
//   - Plaintext API keys and tool secrets are NEVER serialized in any response.

const gw = require('./ai-gateway.js');

const MAX_BODY_BYTES = 128 * 1024;

function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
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

function defaultSendJson(res, status, data) {
  if (res.writableEnded) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(data));
}

function userIdOf(identity) {
  return identity && identity.user && identity.user.id ? String(identity.user.id) : '';
}

function userNameOf(identity) {
  return identity && identity.user && identity.user.name ? String(identity.user.name) : userIdOf(identity);
}

function createAiGatewayRoutes({
  vault,
  proxy,
  getConfig,
  saveConfig,
  getLegacyBudgets = () => null,
  canManageGateway = identity => !!identity && ['console', 'owner', 'admin'].includes(identity.tier),
  isGuest = identity => !!(identity && identity.user && (identity.user.scope === 'guest' || identity.user.walled === true)),
  resolveUser = () => null,
  listRosterSummary = () => ({ users: [], groups: [] }),
  onConfigChanged = () => {},
  recordAuditEvent = () => {},
  sendJson = defaultSendJson,
} = {}) {
  if (!vault) throw new Error('createAiGatewayRoutes requires vault.');
  if (!proxy) throw new Error('createAiGatewayRoutes requires proxy.');
  if (typeof getConfig !== 'function' || typeof saveConfig !== 'function') {
    throw new Error('createAiGatewayRoutes requires getConfig and saveConfig.');
  }

  function audit(action, identity, details = {}) {
    try {
      recordAuditEvent({
        action,
        actorId: userIdOf(identity) || 'system',
        actorName: userNameOf(identity) || 'system',
        ts: new Date().toISOString(),
        ...details,
      });
    } catch {}
  }

  function mergedProvidersList(cfg) {
    const secretsById = new Map(vault.listProviderSecrets().map(s => [s.id, s]));
    return Object.values(cfg.providers || {})
      .sort((a, b) => a.id.localeCompare(b.id))
      .map(p => {
        const sec = secretsById.get(p.id) || {
          id: p.id,
          kind: 'company-provider',
          label: p.label,
          configured: false,
          hint: '',
          keyVersion: 0,
          updatedAt: null,
          updatedBy: null,
        };
        return {
          ...p,
          secret: sec,
          ready: p.enabled && (p.authMode === 'none' || sec.configured),
        };
      });
  }

  function buildAdminOverview(cfg) {
    return {
      canManage: true,
      enabled: cfg.enabled,
      proxy: {
        running: proxy.running,
        port: proxy.port || null,
      },
      catalog: {
        providerTypes: gw.PROVIDER_CATALOG,
        billingModes: gw.BILLING_MODES,
        harnesses: gw.HARNESS_IDS,
      },
      providers: mergedProvidersList(cfg),
      billingPolicy: cfg.billingPolicy,
      budgets: cfg.budgets,
      circuitBreakers: proxy.getCircuitBreakerStatus(),
      pricingOverrides: cfg.pricingOverrides,
      spend: proxy.getSpendSummary({ limitRecent: 30 }),
      grants: proxy.listGrants({ includeRevoked: false }),
      roster: listRosterSummary(),
    };
  }

  function buildMyStanding(identity, projectId = null) {
    const uid = userIdOf(identity);
    const uObj = resolveUser(uid) || (identity && identity.user) || { id: uid, name: userNameOf(identity), groups: [] };
    const groups = Array.isArray(uObj.groups) ? uObj.groups : [];
    const cfg = gw.normalizeAiGatewayConfig(getConfig());
    const billingPolicy = gw.resolveEffectiveBillingPolicy(cfg, { userId: uid, groups });
    const standing = proxy.evaluateStandingForContext({
      userId: uid,
      userName: uObj.name || uid,
      projectId: projectId || null,
      groups,
    });
    const secretsById = new Map(vault.listProviderSecrets().map(s => [s.id, s]));
    const allowedProviders = billingPolicy.allowedProviders
      .map(id => cfg.providers[id])
      .filter(p => p && p.enabled)
      .map(p => ({
        id: p.id,
        type: p.type,
        label: p.label,
        defaultModel: p.defaultModel,
        models: p.models,
        configured: p.authMode === 'none' || Boolean(secretsById.get(p.id)?.configured),
      }));

    // Return personal checks + caller's group checks + project check (if requested) + company ceiling flag
    const visibleChecks = standing.checks.filter(c =>
      (c.dimension === 'person' && c.scopeId === uid)
      || (c.dimension === 'group' && groups.includes(c.scopeId))
      || (c.dimension === 'project' && projectId && c.scopeId === projectId)
      || c.dimension === 'company'
    );

    return {
      user: { id: uid, name: uObj.name || uid, groups },
      billingPolicy,
      allowedProviders,
      spend: {
        day: standing.spend.day,
        month: standing.spend.month,
        dailyUsd: Math.round((standing.spend.person.dailyUsd || 0) * 10000) / 10000,
        monthlyUsd: Math.round((standing.spend.person.monthlyUsd || 0) * 10000) / 10000,
      },
      standing: {
        allowed: standing.allowed,
        checks: visibleChecks,
        softWarnings: standing.softWarnings.filter(w =>
          w.dimension !== 'person' || w.scopeId === uid
        ),
        hardViolations: standing.hardViolations.filter(v =>
          v.dimension !== 'person' || v.scopeId === uid
        ),
      },
      circuitBreakers: {
        enabled: cfg.circuitBreakers.enabled,
        softWarnPct: cfg.circuitBreakers.softWarnPct,
        maxRunUsd: cfg.circuitBreakers.maxRunUsd,
        maxRunRequests: cfg.circuitBreakers.maxRunRequests,
      },
    };
  }

  function assertNotCrossUserToolRequest(identity, requestedUserId) {
    const callerUid = userIdOf(identity);
    const target = requestedUserId != null ? String(requestedUserId).trim() : '';
    if (target && target !== callerUid) {
      throw Object.assign(
        new Error('Personal tool credentials are strictly private to each person; even administrators cannot view or modify another person\u2019s credentials.'),
        { status: 403, code: 'PERSONAL_CREDENTIALS_PRIVATE' }
      );
    }
  }

  async function handleRequest(req, res, u, identity) {
    const method = String(req.method || 'GET').toUpperCase();
    const pathname = u.pathname;
    const callerUid = userIdOf(identity);

    try {
      // ---- Member route: Personal Budget Standing -------------------------
      if (pathname === '/api/ai-gateway/my-standing') {
        if (method !== 'GET') {
          return sendJson(res, 405, { error: 'Method not allowed.' });
        }
        if (!callerUid || isGuest(identity)) {
          return sendJson(res, 403, { error: 'This is not available to guests.' });
        }
        const project = u.searchParams.get('project') || u.searchParams.get('projectId') || null;
        return sendJson(res, 200, buildMyStanding(identity, project));
      }

      // ---- Member routes: Per-Person Tool Credentials Vault ---------------
      if (pathname === '/api/tool-credentials' || pathname.startsWith('/api/tool-credentials/')) {
        if (!callerUid || isGuest(identity)) {
          return sendJson(res, 403, { error: 'Personal tool credentials are only available to signed-in team members.' });
        }
        // Reject any attempt (including by Hub admin!) to target another userId via query param
        assertNotCrossUserToolRequest(identity, u.searchParams.get('userId') || u.searchParams.get('user'));

        if (pathname === '/api/tool-credentials' && method === 'GET') {
          return sendJson(res, 200, {
            userId: callerUid,
            catalog: gw.TOOL_CREDENTIAL_CATALOG,
            credentials: vault.listToolCredentials(callerUid),
            privacyNotice: 'Your tool credentials are encrypted with your user ID bound in AES-256-GCM AAD. Neither teammates nor Hub administrators can view your plaintext tokens.',
          });
        }

        if (pathname === '/api/tool-credentials' && (method === 'POST' || method === 'PUT')) {
          const body = await readJsonBody(req);
          assertNotCrossUserToolRequest(identity, body.userId || body.user);
          const saved = vault.setToolCredential(callerUid, {
            id: body.id || undefined,
            kind: body.kind,
            label: body.label,
            secret: body.secret,
            meta: body.meta,
          });
          audit('tool_credentials.saved', identity, {
            credId: saved.id,
            kind: saved.kind,
            keyVersion: saved.keyVersion,
          });
          return sendJson(res, 200, {
            credential: saved,
            credentials: vault.listToolCredentials(callerUid),
          });
        }

        if (pathname === '/api/tool-credentials/delete' && method === 'POST') {
          const body = await readJsonBody(req);
          assertNotCrossUserToolRequest(identity, body.userId || body.user);
          const removed = vault.deleteToolCredential(callerUid, body.id);
          audit('tool_credentials.deleted', identity, { credId: removed.id, removed: removed.removed });
          return sendJson(res, 200, {
            ...removed,
            credentials: vault.listToolCredentials(callerUid),
          });
        }

        const credMatch = /^\/api\/tool-credentials\/([^/]+)$/.exec(pathname);
        if (credMatch) {
          const credId = decodeURIComponent(credMatch[1]);
          if (method === 'PUT' || method === 'POST') {
            const body = await readJsonBody(req);
            assertNotCrossUserToolRequest(identity, body.userId || body.user);
            const saved = vault.setToolCredential(callerUid, {
              id: credId,
              kind: body.kind,
              label: body.label,
              secret: body.secret,
              meta: body.meta,
            });
            audit('tool_credentials.updated', identity, {
              credId: saved.id,
              kind: saved.kind,
              keyVersion: saved.keyVersion,
            });
            return sendJson(res, 200, {
              credential: saved,
              credentials: vault.listToolCredentials(callerUid),
            });
          }
          if (method === 'DELETE') {
            const removed = vault.deleteToolCredential(callerUid, credId);
            audit('tool_credentials.deleted', identity, { credId: removed.id, removed: removed.removed });
            return sendJson(res, 200, {
              ...removed,
              credentials: vault.listToolCredentials(callerUid),
            });
          }
        }

        return sendJson(res, 404, { error: `Unknown tool credentials route: ${method} ${pathname}` });
      }

      // ---- Owner/Admin routes: Company AI Gateway -------------------------
      if (!canManageGateway(identity)) {
        return sendJson(res, 403, { error: 'Only the owner or an administrator can manage the Company AI Gateway.' });
      }

      const cfg = gw.normalizeAiGatewayConfig(getConfig());

      // GET /api/ai-gateway
      if (pathname === '/api/ai-gateway' && method === 'GET') {
        return sendJson(res, 200, buildAdminOverview(cfg));
      }

      // GET /api/ai-gateway/providers
      if (pathname === '/api/ai-gateway/providers' && method === 'GET') {
        return sendJson(res, 200, {
          providers: mergedProvidersList(cfg),
          catalog: gw.PROVIDER_CATALOG,
        });
      }

      // POST /api/ai-gateway/providers (create/upsert) OR PUT /api/ai-gateway/providers/:id
      const provMatch = /^\/api\/ai-gateway\/providers(?:\/([^/]+)(?:\/(test))?)?$/.exec(pathname);
      if (provMatch) {
        const pathId = provMatch[1] ? decodeURIComponent(provMatch[1]).toLowerCase() : null;
        const action = provMatch[2] || '';

        if (action === 'test' && method === 'POST') {
          const body = await readJsonBody(req);
          const existing = pathId ? cfg.providers[pathId] : null;
          const draft = {
            ...(existing || {}),
            ...(body.provider && typeof body.provider === 'object' ? body.provider : body),
            id: pathId || (body.provider && body.provider.id) || body.id || '',
          };
          const apiKeyOverride = typeof body.apiKey === 'string' && body.apiKey.trim() ? body.apiKey.trim() : null;
          // Prevent vault-key exfiltration: if a test draft changes the upstream
          // baseUrl origin relative to the saved provider, NEVER send the stored
          // company vault key to the new origin unless apiKey is explicitly provided!
          if (!apiKeyOverride && existing && existing.baseUrl && draft.baseUrl) {
            let savedOrigin = '';
            let draftOrigin = '';
            try { savedOrigin = new URL(existing.baseUrl).origin; } catch {}
            try { draftOrigin = new URL(draft.baseUrl).origin; } catch {}
            if (draftOrigin && savedOrigin && draftOrigin !== savedOrigin) {
              return sendJson(res, 400, {
                error: 'Testing a different baseUrl origin requires supplying apiKey explicitly (stored vault secrets are never sent to a different origin).',
                code: 'ORIGIN_CHANGE_REQUIRES_KEY',
              });
            }
          }
          const result = await proxy.probeProvider(draft, { apiKeyOverride });
          audit('ai_gateway.provider_tested', identity, {
            providerId: draft.id,
            ok: result.ok,
            httpStatus: result.httpStatus || null,
          });
          return sendJson(res, 200, result);
        }

        if (!action && (method === 'POST' || method === 'PUT')) {
          const body = await readJsonBody(req);
          const incoming = body.provider && typeof body.provider === 'object' ? body.provider : body;
          const candidate = {
            ...(pathId && cfg.providers[pathId] ? cfg.providers[pathId] : {}),
            ...incoming,
            id: pathId || incoming.id,
            updatedAt: new Date().toISOString(),
          };
          // Strip secrets from candidate before persisting to settings
          delete candidate.apiKey;
          delete candidate.secret;
          delete candidate.clearApiKey;

          const valid = gw.validateProviderConfig(candidate);
          if (!valid.ok) {
            return sendJson(res, 400, { error: valid.error, code: 'INVALID_PROVIDER' });
          }
          const prov = valid.provider;

          let secretMeta = vault.getProviderSecretMeta(prov.id);
          let secretChanged = false;
          if (body.clearApiKey === true) {
            vault.deleteProviderSecret(prov.id);
            secretMeta = vault.getProviderSecretMeta(prov.id);
            secretChanged = true;
          } else if (typeof body.apiKey === 'string' && body.apiKey.trim()) {
            secretMeta = vault.setProviderSecret(prov.id, body.apiKey.trim(), {
              label: prov.label,
              updatedBy: callerUid,
            });
            secretChanged = true;
          }

          const nextProviders = { ...cfg.providers, [prov.id]: prov };
          const nextCfg = gw.normalizeAiGatewayConfig({
            ...cfg,
            enabled: Object.values(nextProviders).some(p => p.enabled),
            providers: nextProviders,
          });
          saveConfig(nextCfg);
          onConfigChanged({ kind: 'provider', providerId: prov.id });
          audit('ai_gateway.provider_saved', identity, {
            providerId: prov.id,
            type: prov.type,
            enabled: prov.enabled,
            secretRotated: secretChanged,
            keyVersion: secretMeta.keyVersion,
          });

          return sendJson(res, 200, {
            provider: { ...prov, secret: secretMeta, ready: prov.enabled && (prov.authMode === 'none' || secretMeta.configured) },
            providers: mergedProvidersList(nextCfg),
          });
        }

        if (pathId && !action && method === 'DELETE') {
          const existed = Boolean(cfg.providers[pathId]);
          const nextProviders = { ...cfg.providers };
          delete nextProviders[pathId];
          vault.deleteProviderSecret(pathId);
          const nextCfg = gw.normalizeAiGatewayConfig({
            ...cfg,
            enabled: Object.values(nextProviders).some(p => p.enabled),
            providers: nextProviders,
          });
          saveConfig(nextCfg);
          onConfigChanged({ kind: 'provider-deleted', providerId: pathId });
          audit('ai_gateway.provider_deleted', identity, { providerId: pathId, existed });
          return sendJson(res, 200, {
            removed: existed,
            id: pathId,
            providers: mergedProvidersList(nextCfg),
          });
        }
      }

      // GET|PUT|POST /api/ai-gateway/budgets
      if (pathname === '/api/ai-gateway/budgets') {
        if (method === 'GET') {
          return sendJson(res, 200, {
            budgets: cfg.budgets,
            legacyBudgets: getLegacyBudgets(),
            billingPolicy: cfg.billingPolicy,
            pricingOverrides: cfg.pricingOverrides,
          });
        }
        if (method === 'PUT' || method === 'POST') {
          const body = await readJsonBody(req);
          const nextCfg = gw.normalizeAiGatewayConfig({
            ...cfg,
            ...(body.budgets !== undefined ? { budgets: body.budgets } : {}),
            ...(body.billingPolicy !== undefined ? { billingPolicy: body.billingPolicy } : {}),
            ...(body.circuitBreakers !== undefined ? { circuitBreakers: body.circuitBreakers } : {}),
            ...(body.pricingOverrides !== undefined ? { pricingOverrides: body.pricingOverrides } : {}),
          });
          saveConfig(nextCfg);
          onConfigChanged({ kind: 'budgets' });
          audit('ai_gateway.budgets_updated', identity, {
            hasCompanyBudget: nextCfg.budgets.company.dailyUsd != null || nextCfg.budgets.company.monthlyUsd != null,
            defaultMode: nextCfg.billingPolicy.defaultMode,
          });
          return sendJson(res, 200, {
            budgets: nextCfg.budgets,
            billingPolicy: nextCfg.billingPolicy,
            circuitBreakers: nextCfg.circuitBreakers,
            pricingOverrides: nextCfg.pricingOverrides,
          });
        }
      }

      // GET|PUT|POST /api/ai-gateway/billing-policy
      if (pathname === '/api/ai-gateway/billing-policy') {
        if (method === 'GET') {
          return sendJson(res, 200, { billingPolicy: cfg.billingPolicy });
        }
        if (method === 'PUT' || method === 'POST') {
          const body = await readJsonBody(req);
          const nextCfg = gw.normalizeAiGatewayConfig({
            ...cfg,
            billingPolicy: body.billingPolicy || body,
          });
          saveConfig(nextCfg);
          onConfigChanged({ kind: 'billing-policy' });
          audit('ai_gateway.billing_policy_updated', identity, {
            defaultMode: nextCfg.billingPolicy.defaultMode,
          });
          return sendJson(res, 200, { billingPolicy: nextCfg.billingPolicy });
        }
      }

      // GET /api/ai-gateway/spend
      if (pathname === '/api/ai-gateway/spend' && method === 'GET') {
        const month = u.searchParams.get('month') || null;
        const day = u.searchParams.get('day') || null;
        const limitRecent = Number(u.searchParams.get('limit')) || 50;
        return sendJson(res, 200, proxy.getSpendSummary({ month, day, limitRecent }));
      }

      // GET|PUT|POST /api/ai-gateway/circuit-breakers & /reset
      if (pathname === '/api/ai-gateway/circuit-breakers') {
        if (method === 'GET') {
          return sendJson(res, 200, proxy.getCircuitBreakerStatus());
        }
        if (method === 'PUT' || method === 'POST') {
          const body = await readJsonBody(req);
          const nextCfg = gw.normalizeAiGatewayConfig({
            ...cfg,
            circuitBreakers: body.circuitBreakers || body,
          });
          saveConfig(nextCfg);
          onConfigChanged({ kind: 'circuit-breakers' });
          audit('ai_gateway.circuit_breakers_updated', identity, {
            enabled: nextCfg.circuitBreakers.enabled,
            softWarnPct: nextCfg.circuitBreakers.softWarnPct,
            maxRunUsd: nextCfg.circuitBreakers.maxRunUsd,
          });
          return sendJson(res, 200, proxy.getCircuitBreakerStatus());
        }
      }

      if (pathname === '/api/ai-gateway/circuit-breakers/reset' && method === 'POST') {
        const body = await readJsonBody(req);
        const runId = String(body.runId || '').trim();
        if (!runId) return sendJson(res, 400, { error: 'runId is required.' });
        const reset = proxy.resetRunBreaker(runId);
        audit('ai_gateway.circuit_breaker_reset', identity, { runId, reset });
        return sendJson(res, 200, { ok: reset, runId, status: proxy.getCircuitBreakerStatus() });
      }

      // GET /api/ai-gateway/grants & POST /api/ai-gateway/grants/revoke
      if (pathname === '/api/ai-gateway/grants' && method === 'GET') {
        const includeRevoked = u.searchParams.get('all') === '1';
        return sendJson(res, 200, { grants: proxy.listGrants({ includeRevoked }) });
      }

      if (pathname === '/api/ai-gateway/grants/revoke' && method === 'POST') {
        const body = await readJsonBody(req);
        const reason = String(body.reason || 'revoked_by_admin').slice(0, 120);
        if (body.grantId) {
          const r = proxy.revokeGrant(body.grantId, reason);
          audit('ai_gateway.grant_revoked_admin', identity, { grantId: body.grantId, revoked: r.revoked });
          return sendJson(res, 200, { ...r, grants: proxy.listGrants({ includeRevoked: false }) });
        }
        if (body.runId) {
          const count = proxy.revokeGrantsForRun(body.runId, reason);
          audit('ai_gateway.run_grants_revoked_admin', identity, { runId: body.runId, count });
          return sendJson(res, 200, { revoked: count > 0, count, runId: body.runId, grants: proxy.listGrants({ includeRevoked: false }) });
        }
        if (body.userId) {
          const count = proxy.revokeGrantsForUser(body.userId, reason);
          audit('ai_gateway.user_grants_revoked_admin', identity, { userId: body.userId, count });
          return sendJson(res, 200, { revoked: count > 0, count, userId: body.userId, grants: proxy.listGrants({ includeRevoked: false }) });
        }
        return sendJson(res, 400, { error: 'Provide grantId, runId, or userId to revoke.' });
      }

      return sendJson(res, 404, { error: `Unknown Company AI Gateway route: ${method} ${pathname}` });
    } catch (err) {
      return sendJson(res, err.status || 500, {
        error: gw.redactGatewaySecrets((err && err.message) || 'Internal error'),
        code: (err && err.code) || null,
      });
    }
  }

  return {
    handleRequest,
    buildAdminOverview,
    buildMyStanding,
  };
}

module.exports = {
  createAiGatewayRoutes,
};
