'use strict';
// ai-services-routes.js — modular HTTP route handler for /api/ai-services and
// /api/ai-services/test (design/123). Pure HTTP / state orchestration: zero
// direct fs or child_process usage.

const providers = require('./ai-service-providers.js');

const SERVICE_URL_RE = /^https?:\/\/[^\s/]+(?:\/\S*)?$/i;

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(Object.assign(new Error('request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text.trim()) return resolve({});
      try { resolve(JSON.parse(text)); }
      catch { reject(Object.assign(new Error('invalid JSON body'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

function validateServicePatch(kind, patch) {
  if (!providers.SERVICE_KINDS.includes(kind)) {
    return `unknown service kind: ${kind}`;
  }
  if (!patch || typeof patch !== 'object') return `${kind} config must be an object`;
  if (patch.provider !== undefined && !providers.isValidProvider(kind, String(patch.provider).trim())) {
    return `unknown ${kind} provider: ${patch.provider}`;
  }
  for (const field of ['url', 'baseUrl']) {
    if (patch[field] !== undefined) {
      const v = String(patch[field] || '').trim();
      if (v) {
        const check = providers.validateServiceUrl(v);
        if (!check.ok) return `${kind}.${field} ${check.error}`;
      }
    }
  }
  if (patch.dimensions !== undefined && patch.dimensions !== '' && patch.dimensions !== null) {
    const n = Number(patch.dimensions);
    if (!Number.isFinite(n) || (n !== 0 && (n < 32 || n > 4096))) {
      return `${kind}.dimensions must be 0 (provider default) or between 32 and 4096`;
    }
  }
  return null;
}

function semanticFingerprint(resolved, ns) {
  if (!resolved) return 'none';
  return [
    resolved.provider || 'none',
    resolved.url || resolved.baseUrl || '',
    resolved.model || '',
    resolved.dimensions || 0,
    ns || 'default',
  ].join('|');
}

function createAiServicesRoutes({
  getSettings,
  saveSettings,
  secretsStore,
  canManageUsers,
  getSearchStats = () => null,
  getVectorStats = () => null,
  onSemanticChanged = () => {},
  onServicesChanged = () => {},
  onAudit = () => {},
  env = process.env,
  sendJson,
  fetchImpl = fetch,
}) {
  function buildPayload(identity) {
    const settings = getSettings() || {};
    const secrets = secretsStore.getAllSecrets();
    const canEdit = !!canManageUsers(identity);
    const rawAll = providers.normalizeAiServices(settings.aiServices);
    const services = {};
    for (const kind of providers.SERVICE_KINDS) {
      const resolved = providers.resolveServiceConfig(kind, settings, secrets, env);
      services[kind] = {
        config: rawAll[kind],
        resolved: providers.publicResolvedConfig(resolved),
      };
    }
    const semResolved = services.semantic.resolved;
    const ns = String(settings.semanticNs || 'default');
    return {
      canEdit,
      catalog: providers.PROVIDER_CATALOG,
      services,
      secrets: secretsStore.maskedSummary(),
      semanticNs: ns,
      semanticSync: getSearchStats(),
      vectorStats: (semResolved.provider === 'openai-embeddings' || semResolved.provider === 'openai-compatible')
        ? getVectorStats(ns)
        : null,
    };
  }

  async function handle(u, req, res, identity) {
    const at = u.pathname;

    if (at === '/api/ai-services' && req.method === 'GET') {
      return sendJson(res, 200, buildPayload(identity));
    }

    if (at === '/api/ai-services' && (req.method === 'PUT' || req.method === 'POST')) {
      if (!canManageUsers(identity)) {
        return sendJson(res, 403, { error: 'only the owner or an admin can change AI service settings' });
      }
      let body;
      try { body = await readJsonBody(req); }
      catch (e) { return sendJson(res, e.status || 400, { error: e.message }); }

      const settings = getSettings() || {};
      const secretsBefore = secretsStore.getAllSecrets();
      const prevSemFp = semanticFingerprint(
        providers.resolveServiceConfig('semantic', settings, secretsBefore, env),
        settings.semanticNs || 'default',
      );

      const curAi = providers.normalizeAiServices(settings.aiServices);
      const nextAi = {
        stt: { ...curAi.stt },
        diarization: { ...curAi.diarization },
        tts: { ...curAi.tts },
        semantic: { ...curAi.semantic },
      };
      const secretUpdates = {};
      const extraSettings = {};

      // Single-service update form: { kind, config, apiKey?, clearApiKey? }
      if (typeof body.kind === 'string' && body.kind.trim()) {
        const kind = body.kind.trim();
        const patch = body.config && typeof body.config === 'object' ? body.config : body;
        const err = validateServicePatch(kind, patch);
        if (err) return sendJson(res, 400, { error: err });
        const merged = { ...nextAi[kind] };
        for (const k of Object.keys(nextAi[kind])) {
          if (patch[k] !== undefined) merged[k] = patch[k];
        }
        nextAi[kind] = merged;
        if (body.clearApiKey === true) secretUpdates[kind] = null;
        else if (typeof body.apiKey === 'string' && body.apiKey.trim()) secretUpdates[kind] = body.apiKey.trim();
      }

      // Bulk update form: { services: { stt, diarization, tts, semantic }, secrets: {...}, semanticNs? }
      if (body.services && typeof body.services === 'object') {
        for (const [kind, patch] of Object.entries(body.services)) {
          const err = validateServicePatch(kind, patch);
          if (err) return sendJson(res, 400, { error: err });
          const merged = { ...nextAi[kind] };
          for (const k of Object.keys(nextAi[kind])) {
            if (patch[k] !== undefined) merged[k] = patch[k];
          }
          nextAi[kind] = merged;
          if (patch.clearApiKey === true) secretUpdates[kind] = null;
          else if (typeof patch.apiKey === 'string' && patch.apiKey.trim()) secretUpdates[kind] = patch.apiKey.trim();
        }
      }

      if (body.secrets && typeof body.secrets === 'object') {
        for (const [slot, val] of Object.entries(body.secrets)) {
          if (val === null || val === '') secretUpdates[slot] = null;
          else if (typeof val === 'string' && val.trim()) secretUpdates[slot] = val.trim();
        }
      }

      if (typeof body.semanticNs === 'string' && body.semanticNs.trim()) {
        extraSettings.semanticNs = body.semanticNs.trim();
      }

      const normalizedAi = providers.normalizeAiServices(nextAi);

      // Keep legacy semanticSearch boolean aligned when user explicitly picks a semantic provider
      if (normalizedAi.semantic.provider === 'none') {
        extraSettings.semanticSearch = false;
      } else if (normalizedAi.semantic.provider !== 'auto') {
        extraSettings.semanticSearch = true;
      }

      // Update encrypted secrets store BEFORE saving/broadcasting so resolved state is immediate
      if (Object.keys(secretUpdates).length) {
        secretsStore.updateSecrets(secretUpdates);
      }

      saveSettings({
        ...extraSettings,
        aiServices: normalizedAi,
      });

      const updatedSettings = getSettings() || {};
      const secretsAfter = secretsStore.getAllSecrets();
      const nextSemResolved = providers.resolveServiceConfig('semantic', updatedSettings, secretsAfter, env);
      const nextSemFp = semanticFingerprint(nextSemResolved, updatedSettings.semanticNs || 'default');
      if (nextSemFp !== prevSemFp) {
        onSemanticChanged(nextSemResolved, updatedSettings.semanticNs || 'default');
      }
      onServicesChanged();
      try {
        onAudit({
          action: 'ai_services.updated',
          actor: identity && identity.user,
          targetType: 'ai-services',
          targetId: typeof body.kind === 'string' && body.kind.trim() ? body.kind.trim() : 'bulk',
          ok: true,
          detail: {
            providers: Object.fromEntries(providers.SERVICE_KINDS.map(k => [k, normalizedAi[k].provider])),
            secretSlotsChanged: Object.keys(secretUpdates),
          },
        });
      } catch {}

      return sendJson(res, 200, buildPayload(identity));
    }

    if (at === '/api/ai-services/test' && req.method === 'POST') {
      if (!canManageUsers(identity)) {
        return sendJson(res, 403, { error: 'only the owner or an admin can test AI services' });
      }
      let body;
      try { body = await readJsonBody(req); }
      catch (e) { return sendJson(res, e.status || 400, { error: e.message }); }

      const kind = String(body.kind || '').trim();
      if (!providers.SERVICE_KINDS.includes(kind)) {
        return sendJson(res, 400, { error: 'kind must be one of: ' + providers.SERVICE_KINDS.join(', ') });
      }

      const settings = getSettings() || {};
      const mergedSettings = {
        ...settings,
        aiServices: providers.normalizeAiServices(settings.aiServices),
      };
      if (body.config && typeof body.config === 'object') {
        const err = validateServicePatch(kind, body.config);
        if (err) return sendJson(res, 400, { error: err });
        mergedSettings.aiServices = providers.normalizeAiServices({
          ...mergedSettings.aiServices,
          [kind]: { ...mergedSettings.aiServices[kind], ...body.config },
        });
      }
      const savedResolved = providers.resolveServiceConfig(kind, settings, {}, env);
      const secrets = { ...secretsStore.getAllSecrets() };
      const suppliedFreshKey = typeof body.apiKey === 'string' && body.apiKey.trim().length > 0;
      if (body.clearApiKey === true) {
        delete secrets[kind];
      } else if (suppliedFreshKey) {
        secrets[kind] = body.apiKey.trim();
      } else if (body.config && typeof body.config === 'object' && (body.config.baseUrl !== undefined || body.config.url !== undefined)) {
        // Never send a stored vault API key to a DIFFERENT custom origin in a test draft!
        const draftResolved = providers.resolveServiceConfig(kind, mergedSettings, {}, env);
        const meta = providers.providerMeta(kind, draftResolved.provider);
        const savedTarget = savedResolved.baseUrl || savedResolved.url || '';
        const draftTarget = draftResolved.baseUrl || draftResolved.url || '';
        const defaultTarget = (meta && (meta.defaultBaseUrl || meta.defaultUrl)) || '';
        const originOf = u => { try { return u ? new URL(u).origin : ''; } catch { return ''; } };
        const draftOrigin = originOf(draftTarget);
        const allowedOrigins = new Set([originOf(savedTarget), originOf(defaultTarget)].filter(Boolean));
        if (draftOrigin && !allowedOrigins.has(draftOrigin)) {
          delete secrets[kind];
          if (meta && meta.sharedSecretSlot) delete secrets[meta.sharedSecretSlot];
        }
      }

      const effective = providers.resolveServiceConfig(kind, mergedSettings, secrets, env);
      const result = await providers.probeService(kind, effective, { timeoutMs: 8000, fetchImpl });
      return sendJson(res, 200, result);
    }

    return sendJson(res, 404, { error: 'unknown ai-services route' });
  }

  return { handle, buildPayload };
}

module.exports = {
  createAiServicesRoutes,
  validateServicePatch,
  semanticFingerprint,
};
