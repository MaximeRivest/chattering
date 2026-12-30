'use strict';
// Chattering v2 HTTP + WebSocket Server.
//
// Clean, zero-dependency Node HTTP server serving:
//   - Static modular UI from `v2/ui/`
//   - JSON REST API under `/api/v2/*`
//   - Live monotonic event WebSocket at `/ws`
//   - Safe-by-default authentication (loopback seamless; non-loopback requires
//     auto-generated 0600 token / HttpOnly cookie + Origin CSRF verification)

const fs = require('node:fs');
const fsp = fs.promises;
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { URL } = require('node:url');
const { EventBus } = require('./event-bus.js');
const { extractNodeImage } = require('./notebook.js');
const { DelegationManager } = require('./delegation-manager.js');
const { GoalManager } = require('./goal-manager.js');
const { ComputeGraphManager } = require('../../compute-graph/manager.js');
const { createStepRibbonManager } = require('./step-ribbon.js');
const { scanExternalSessions, importExternalConversation } = require('./importer.js');
const { ACCESS_MODES, EFFORT_LEVELS } = require('../protocol/schema.js');
const {
  DEFAULT_MEMORY_BUDGET_CHARS,
  clampBudget,
  normalizeProjectMemoryMode,
} = require('../protocol/project-memory.js');

function requestAbortSignal(req, res) {
  const ac = new AbortController();
  const onClose = () => { if (!res.writableEnded) ac.abort(); };
  req.on('aborted', onClose);
  res.on('close', onClose);
  return ac.signal;
}

const UI_DIR = path.join(__dirname, '..', 'ui');
const VENDOR_KATEX_DIR = path.join(__dirname, '..', '..', 'vendor', 'katex', '0.19.1');
const MAX_BODY_BYTES = 25 * 1024 * 1024; // allows pasted screenshots
const GZIP_THRESHOLD_BYTES = 2048;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function isLoopbackReq(req) {
  if (req.headers['x-forwarded-for'] || req.headers['tailscale-user-login']) return false;
  const addr = req.socket && req.socket.remoteAddress;
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    out[part.slice(0, eq).trim()] = decodeURIComponent(part.slice(eq + 1).trim());
  }
  return out;
}

function timingSafeEq(a, b) {
  const ab = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  if (ab.length !== bb.length || ab.length === 0) return false;
  return crypto.timingSafeEqual(ab, bb);
}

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

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  const baseHeaders = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    ...extraHeaders,
  };
  const acceptEnc = String((res && res.req && res.req.headers && res.req.headers['accept-encoding']) || '');
  if (body.length >= GZIP_THRESHOLD_BYTES && /\bgzip\b/i.test(acceptEnc)) {
    return new Promise(resolve => {
      zlib.gzip(Buffer.from(body, 'utf8'), { level: 4 }, (err, gz) => {
        if (!res.writableEnded) {
          if (err) {
            res.writeHead(status, baseHeaders);
            res.end(body);
          } else {
            res.writeHead(status, { ...baseHeaders, 'Content-Encoding': 'gzip', 'Vary': 'Accept-Encoding' });
            res.end(gz);
          }
        }
        resolve();
      });
    });
  }
  res.writeHead(status, baseHeaders);
  res.end(body);
}

function createV2Server({ notebook, hands, coordinator, delegations: customDelegations = null, goals: customGoals = null, graphs: customGraphs = null, authToken = null, requireTokenOnLocalhost = false, env = process.env, getPlanLimits = null, runAiProgram = null, getStepRibbonConfig = null } = {}) {
  const token = authToken || crypto.randomBytes(24).toString('hex');
  const eventBus = new EventBus(notebook);
  const stepRibbonCfg = typeof getStepRibbonConfig === 'function'
    ? getStepRibbonConfig
    : () => ({ on: false, model: null, modelLabel: '', thinking: 'low', health: null });
  const stepRibbon = createStepRibbonManager({
    notebook,
    runAiProgram,
    getConfig: stepRibbonCfg,
  });
  const loadProjectMemoryPart = async ({
    cwd = '',
    memoryCwd = '',
    projectId = '',
    budgetChars = DEFAULT_MEMORY_BUDGET_CHARS,
    includeEvidence = true,
  } = {}) => {
    const effectiveCwd = String(cwd || memoryCwd || '').trim();
    if (!effectiveCwd || !hands || typeof hands.call !== 'function') return null;
    const opts = {
      budgetChars: clampBudget(budgetChars, DEFAULT_MEMORY_BUDGET_CHARS),
      includeEvidence: includeEvidence !== false,
      ...(projectId ? { projectName: String(projectId).trim() } : {}),
    };
    return hands.call('projectMemory', [effectiveCwd, opts]).catch(() => null);
  };
  const delegations = customDelegations || new DelegationManager({ notebook, loadProjectMemory: loadProjectMemoryPart });
  const goals = customGoals || new GoalManager({ notebook, delegations });
  const graphs = customGraphs || new ComputeGraphManager({ notebook });
  const goalRuntimeCtx = () => ({
    coordinator,
    hands,
    getPlanLimits: typeof getPlanLimits === 'function' ? () => Promise.resolve(getPlanLimits()).catch(() => null) : null,
    stopConversation: cid => coordinator.stopConversation(cid),
    loadProjectMemory: loadProjectMemoryPart,
    runAiProgram: typeof runAiProgram === 'function' ? runAiProgram : null,
  });

  function checkAuth(req, urlObj) {
    if (!requireTokenOnLocalhost && isLoopbackReq(req)) return { ok: true, setCookie: false };
    const cookies = parseCookies(req.headers.cookie);
    if (timingSafeEq(cookies.chattering_v2, token)) return { ok: true, setCookie: false };
    const authHdr = String(req.headers.authorization || '');
    if (authHdr.startsWith('Bearer ') && timingSafeEq(authHdr.slice(7).trim(), token)) {
      return { ok: true, setCookie: false };
    }
    const qTok = urlObj.searchParams.get('token');
    if (qTok && timingSafeEq(qTok, token)) return { ok: true, setCookie: true };
    return { ok: false, setCookie: false };
  }

  function checkOrigin(req) {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return true;
    const origin = req.headers.origin;
    if (!origin) return true;
    try {
      const o = new URL(origin);
      const host = req.headers.host || '';
      return o.host === host;
    } catch {
      return false;
    }
  }

  async function handleRequest(req, res) {
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    const pathname = urlObj.pathname;
    const method = req.method || 'GET';

    // Public health check (no secrets)
    if (method === 'GET' && pathname === '/api/v2/health') {
      return sendJson(res, 200, {
        ok: true,
        version: '2.0.0',
        latestSeq: notebook.latestSeq(),
        uptimeSec: Math.round(process.uptime()),
      });
    }

    const auth = checkAuth(req, urlObj);
    if (!auth.ok) {
      if (pathname.startsWith('/api/')) return sendJson(res, 401, { error: 'Authentication required. Open the tokenized URL printed by the server.' });
      res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Chattering v2: sign-in token required. Open the URL with ?token=... printed when the server started.');
      return;
    }

    const cookieHeaders = auth.setCookie
      ? { 'Set-Cookie': `chattering_v2=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/` }
      : {};

    if (auth.setCookie && !pathname.startsWith('/api/')) {
      // Redirect cleanly to strip ?token from the browser address bar.
      urlObj.searchParams.delete('token');
      res.writeHead(302, { ...cookieHeaders, Location: urlObj.pathname + (urlObj.search || '') });
      res.end();
      return;
    }

    if (!checkOrigin(req)) {
      return sendJson(res, 403, { error: 'Cross-origin mutation rejected.' });
    }

    // ---- Static UI files ----
    if (!pathname.startsWith('/api/')) {
      const isKatex = pathname.startsWith('/vendor/katex/0.19.1/');
      const baseDir = isKatex ? VENDOR_KATEX_DIR : UI_DIR;
      const rel = isKatex
        ? pathname.slice('/vendor/katex/0.19.1/'.length)
        : (pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, ''));
      const full = path.resolve(baseDir, rel);
      if (!full.startsWith(baseDir + path.sep) && full !== baseDir) {
        return sendJson(res, 403, { error: 'Forbidden' });
      }
      try {
        const data = await fsp.readFile(full);
        const ext = path.extname(full).toLowerCase();
        res.writeHead(200, {
          ...cookieHeaders,
          'Content-Type': MIME[ext] || 'application/octet-stream',
          'Cache-Control': isKatex ? 'public, max-age=86400' : 'no-cache',
          'X-Content-Type-Options': 'nosniff',
          'Referrer-Policy': 'no-referrer',
          'X-Frame-Options': 'DENY',
        });
        res.end(data);
        return;
      } catch {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Not found');
        return;
      }
    }

    // ---- REST API (/api/v2/*) ----
    try {
      if (method === 'GET' && pathname === '/api/v2/modes') {
        return sendJson(res, 200, { modes: [] }, cookieHeaders);
      }

      if (method === 'GET' && pathname === '/api/v2/plan-limits') {
        return sendJson(res, 200, { planLimits: null }, cookieHeaders);
      }

      if (method === 'GET' && pathname === '/api/v2/agents') {
        const refresh = urlObj.searchParams.get('refresh') === '1';
        const cwd = urlObj.searchParams.get('cwd') || null;
        const connections = await coordinator.discover({ cwd, refresh });
        return sendJson(res, 200, {
          connections,
          accessModes: ACCESS_MODES,
          effortLevels: EFFORT_LEVELS,
        }, cookieHeaders);
      }

      if (method === 'GET' && pathname === '/api/v2/projects') {
        const projects = await hands.call('projectsList', []);
        return sendJson(res, 200, { projects }, cookieHeaders);
      }

      if (method === 'GET' && pathname === '/api/v2/projects/resolve') {
        const cwd = urlObj.searchParams.get('cwd') || '';
        return sendJson(res, 200, {
          cwd, project: cwd ? path.basename(cwd) : '', projectRoot: cwd,
          area: '', areas: [], repoRoot: cwd, mainRoot: cwd, repoId: '', branch: null, worktrees: [], worktreeBaseDir: '',
        }, cookieHeaders);
      }

      if (method === 'GET' && pathname === '/api/v2/projects/memory') {
        const cwd = urlObj.searchParams.get('cwd') || '';
        const projectId = urlObj.searchParams.get('projectId') || '';
        const rawBudget = urlObj.searchParams.get('budgetChars');
        const rawProfile = urlObj.searchParams.get('profile') || '';
        const rawIncludeEv = urlObj.searchParams.get('includeEvidence');
        const includeEvidence = rawIncludeEv === '0' || rawIncludeEv === 'false'
          ? false
          : (rawProfile ? normalizeProjectMemoryMode(rawProfile, 'full') !== 'core' : true);
        const memory = await loadProjectMemoryPart({
          cwd,
          projectId,
          budgetChars: rawBudget ? Number(rawBudget) : DEFAULT_MEMORY_BUDGET_CHARS,
          includeEvidence,
        });
        return sendJson(res, 200, { memory }, cookieHeaders);
      }

      if (method === 'GET' && pathname === '/api/v2/files/list') {
        const cwd = urlObj.searchParams.get('cwd') || '';
        const relPath = urlObj.searchParams.get('path') || '';
        const scope = urlObj.searchParams.get('scope') === 'repo' ? 'repo' : 'cwd';
        const rich = urlObj.searchParams.get('rich') === '1';
        const result = await hands.call('filesList', [cwd, relPath, { scope, rich }]);
        if (rich && result && !Array.isArray(result)) return sendJson(res, 200, result, cookieHeaders);
        const entries = Array.isArray(result) ? result : (result && result.entries) || [];
        return sendJson(res, 200, { entries }, cookieHeaders);
      }

      if (method === 'GET' && pathname === '/api/v2/files/search') {
        const cwd = urlObj.searchParams.get('cwd') || '';
        const q = urlObj.searchParams.get('q') || '';
        const scope = urlObj.searchParams.get('scope') === 'cwd' ? 'cwd' : 'repo';
        const area = urlObj.searchParams.get('area') || '';
        const rich = urlObj.searchParams.get('rich') === '1';
        const dir = urlObj.searchParams.has('dir') ? (urlObj.searchParams.get('dir') || '') : undefined;
        const filter = urlObj.searchParams.get('filter') || '';
        const rawLimit = Number(urlObj.searchParams.get('limit') || 0);
        const limit = rawLimit > 0 ? Math.min(200, Math.floor(rawLimit)) : (rich ? 60 : 40);
        const result = await hands.call('filesSearch', [cwd, q, { limit, scope, area, rich, dir, filter }]);
        if (rich && result && !Array.isArray(result)) return sendJson(res, 200, result, cookieHeaders);
        const files = Array.isArray(result) ? result : (result && result.files) || [];
        return sendJson(res, 200, { files }, cookieHeaders);
      }

      if (method === 'GET' && pathname === '/api/v2/files/read') {
        const cwd = urlObj.searchParams.get('cwd') || '';
        const relPath = urlObj.searchParams.get('path') || '';
        const scope = urlObj.searchParams.get('scope') === 'repo' ? 'repo' : 'cwd';
        const startLine = urlObj.searchParams.get('startLine');
        const endLine = urlObj.searchParams.get('endLine');
        const file = await hands.call('filesRead', [cwd, relPath, {
          scope,
          startLine: startLine ? Number(startLine) : null,
          endLine: endLine ? Number(endLine) : null,
        }]);
        return sendJson(res, 200, { file }, cookieHeaders);
      }

      if (method === 'POST' && pathname === '/api/v2/files/read-batch') {
        const body = await readJsonBody(req);
        const cwd = String((body && body.cwd) || '');
        const scope = body && body.scope === 'cwd' ? 'cwd' : 'repo';
        const result = await hands.call('filesReadBatch', [cwd, {
          paths: Array.isArray(body && body.paths) ? body.paths : undefined,
          dir: body && typeof body.dir === 'string' ? body.dir : undefined,
          recursive: Boolean(body && body.recursive),
          modified: Boolean(body && body.modified),
          maxFiles: body && body.maxFiles ? Number(body.maxFiles) : undefined,
        }, { scope }]);
        return sendJson(res, 200, result, cookieHeaders);
      }

      if (method === 'PUT' && pathname === '/api/v2/files/write') {
        const body = await readJsonBody(req);
        const scope = body.scope === 'repo' ? 'repo' : 'cwd';
        const result = await hands.call('filesWrite', [body.cwd, body.path, body.content, { scope }]);
        return sendJson(res, 200, result, cookieHeaders);
      }

      if (method === 'GET' && pathname === '/api/v2/files/diff') {
        const cwd = urlObj.searchParams.get('cwd') || '';
        const mode = urlObj.searchParams.get('mode') === 'branch' ? 'branch' : 'working';
        const area = urlObj.searchParams.get('area') || '';
        const file = urlObj.searchParams.get('file') || '';
        const diff = await hands.call('gitDiff', [cwd, { mode, area, file }]);
        return sendJson(res, 200, diff, cookieHeaders);
      }

      if (method === 'GET' && pathname === '/api/v2/conversations') {
        const projectId = urlObj.searchParams.get('projectId') || null;
        const conversations = notebook.listConversations({ projectId });
        return sendJson(res, 200, { conversations, latestSeq: notebook.latestSeq() }, cookieHeaders);
      }

      if (method === 'POST' && pathname === '/api/v2/conversations') {
        const body = await readJsonBody(req);
        const conv = notebook.createConversation({
          title: body.title || 'New conversation',
          cwd: body.cwd || '',
          projectId: body.projectId || (body.cwd ? path.basename(body.cwd) : ''),
        });
        return sendJson(res, 201, { conversation: conv }, cookieHeaders);
      }

      if (method === 'GET' && pathname === '/api/v2/search') {
        const q = urlObj.searchParams.get('q') || '';
        return sendJson(res, 200, notebook.search(q), cookieHeaders);
      }

      if (method === 'GET' && pathname === '/api/v2/imported') {
        const q = urlObj.searchParams.get('q') || '';
        const harness = urlObj.searchParams.get('harness') || null;
        return sendJson(res, 200, { items: notebook.listImportedIndex({ query: q, harness }) }, cookieHeaders);
      }

      if (method === 'POST' && pathname === '/api/v2/imported/scan') {
        const resScan = await scanExternalSessions(notebook, env);
        return sendJson(res, 200, { ...resScan, items: notebook.listImportedIndex({}) }, cookieHeaders);
      }

      if (method === 'POST' && pathname === '/api/v2/imported/open') {
        const body = await readJsonBody(req);
        const conv = await importExternalConversation(notebook, body.sourceKey);
        return sendJson(res, 200, { conversation: conv }, cookieHeaders);
      }

      // Universal cross-harness delegations (/api/v2/delegations/*)
      if (method === 'GET' && pathname === '/api/v2/delegations/agents') {
        const cwd = urlObj.searchParams.get('cwd') || null;
        const refresh = urlObj.searchParams.get('refresh') === '1';
        const provider = urlObj.searchParams.get('provider') || '';
        const filter = urlObj.searchParams.get('filter') || '';
        const agents = await delegations.listAvailableAgents(coordinator, { cwd, refresh, provider, filter });
        return sendJson(res, 200, { agents }, cookieHeaders);
      }

      if (method === 'POST' && pathname === '/api/v2/delegations') {
        const body = await readJsonBody(req);
        const parentConv = delegations.resolveParentConversation({
          parentConversationId: body.parentConversationId || body.conversationId || null,
          session: body.session || null,
          nativeSessionId: body.nativeSessionId || null,
        });
        if (!parentConv) {
          return sendJson(res, 404, { error: 'Parent conversation not found.' }, cookieHeaders);
        }
        const explicitCwd = body.cwd ? String(body.cwd).trim() : '';
        const childCwd = explicitCwd || parentConv.cwd || '';
        const cwdChanged = Boolean(explicitCwd && explicitCwd !== String(parentConv.cwd || '').trim());
        const resolvedProjectId = body.projectId
          ? String(body.projectId).trim()
          : (cwdChanged ? (path.basename(childCwd) || parentConv.projectId || '') : (parentConv.projectId || ''));
        const reqProjectMemory = body.projectMemory !== undefined ? body.projectMemory : body.project_memory;
        const out = await delegations.spawnDelegation({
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
          memoryCwd: cwdChanged ? childCwd : (parentConv.cwd || childCwd),
          projectId: resolvedProjectId,
          area: body.area || '',
          ...(reqProjectMemory !== undefined ? { projectMemory: reqProjectMemory } : {}),
          modeKey: body.modeKey || '',
          wait: Boolean(body.wait),
          timeoutMs: body.timeoutMs != null ? Number(body.timeoutMs) : (body.timeoutSec != null ? Number(body.timeoutSec) * 1000 : undefined),
          signal: requestAbortSignal(req, res),
          coordinator,
          loadProjectMemory: loadProjectMemoryPart,
        });
        return sendJson(res, 201, out, cookieHeaders);
      }

      if (method === 'GET' && pathname === '/api/v2/delegations') {
        const qConvId = urlObj.searchParams.get('conversationId') || urlObj.searchParams.get('parentConversationId') || urlObj.searchParams.get('rootConversationId') || '';
        const qSess = urlObj.searchParams.get('session') || '';
        const qNative = urlObj.searchParams.get('nativeSessionId') || '';
        const conv = delegations.resolveParentConversation({
          parentConversationId: qConvId || null,
          session: qSess || null,
          nativeSessionId: qNative || null,
        });
        if (!conv) return sendJson(res, 404, { error: 'Conversation not found.' }, cookieHeaders);
        const graph = notebook.getDelegationGraphForConversation(conv.id);
        return sendJson(res, 200, { graph, text: delegations.formatStatusText(graph) }, cookieHeaders);
      }

      if (method === 'POST' && pathname === '/api/v2/delegations/wait') {
        const body = await readJsonBody(req);
        const ids = Array.isArray(body.ids) ? body.ids.map(String).filter(Boolean) : (body.id ? [String(body.id)] : []);
        const parentConv = (body.parentConversationId || body.conversationId || body.session || body.nativeSessionId)
          ? delegations.resolveParentConversation({
              parentConversationId: body.parentConversationId || body.conversationId || null,
              session: body.session || null,
              nativeSessionId: body.nativeSessionId || null,
            })
          : null;
        const out = await delegations.waitForDelegations({
          ids,
          parentConversationId: parentConv ? parentConv.id : null,
          mode: body.mode || 'all',
          timeoutMs: body.timeoutMs != null ? Number(body.timeoutMs) : (body.timeoutSec != null ? Number(body.timeoutSec) * 1000 : undefined),
          signal: requestAbortSignal(req, res),
        });
        return sendJson(res, 200, out, cookieHeaders);
      }

      let dm = /^\/api\/v2\/delegations\/([^/]+)(?:\/(.*))?$/.exec(pathname);
      if (dm) {
        const delId = decodeURIComponent(dm[1]);
        const dsub = dm[2] || '';
        const del = notebook.getDelegation(delId);
        if (!del) return sendJson(res, 404, { error: 'Delegation not found.' }, cookieHeaders);
        if (!dsub && method === 'GET') {
          const graph = notebook.getDelegationGraphForConversation(del.childConversationId);
          const enriched = (graph && graph.delegations && graph.delegations.find(x => x.id === del.id))
            || notebook._enrichDelegationStats(del);
          return sendJson(res, 200, { delegation: enriched, graph, text: delegations.formatStatusText(graph, del.id) }, cookieHeaders);
        }
        if (dsub === 'transcript' && method === 'GET') {
          const includeTools = urlObj.searchParams.get('includeTools') !== '0';
          const tail = urlObj.searchParams.get('tail') ? Number(urlObj.searchParams.get('tail')) : 20;
          const offset = urlObj.searchParams.get('offset') ? Number(urlObj.searchParams.get('offset')) : 0;
          const maxChars = urlObj.searchParams.get('maxChars') ? Number(urlObj.searchParams.get('maxChars')) : undefined;
          return sendJson(res, 200, delegations.readDelegationTranscript(del.id, { includeTools, tail, offset, maxChars }), cookieHeaders);
        }
        if (dsub === 'send' && method === 'POST') {
          const body = await readJsonBody(req);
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
            coordinator,
          });
          return sendJson(res, 200, out, cookieHeaders);
        }
        if (dsub === 'control' && method === 'POST') {
          const body = await readJsonBody(req);
          const out = await delegations.controlDelegation(del.id, body.action, {
            stopConversation: cid => coordinator.stopConversation(cid),
          });
          return sendJson(res, 200, out, cookieHeaders);
        }
        if (dsub === 'review' && method === 'POST') {
          const body = await readJsonBody(req);
          const out = delegations.reviewDelegation(del.id, {
            review: body.review || body.decision || '',
            note: body.note || body.evidence || '',
          });
          return sendJson(res, 200, out, cookieHeaders);
        }
      }

      // Universal Goal & Cross-Pollinating Autoresearch routes (/api/v2/goals/*)
      if (method === 'GET' && pathname === '/api/v2/goals/context') {
        const conv = delegations.resolveParentConversation({
          parentConversationId: urlObj.searchParams.get('conversationId') || urlObj.searchParams.get('parentConversationId') || null,
          session: urlObj.searchParams.get('session') || null,
          nativeSessionId: urlObj.searchParams.get('nativeSessionId') || null,
        });
        if (!conv) return sendJson(res, 404, { error: 'Conversation not found.' }, cookieHeaders);
        const goal = notebook.getGoalByConversation(conv.id);
        const attempts = goal ? notebook.listGoalAttempts(goal.id) : [];
        return sendJson(res, 200, { goal, attempts, text: goals.getGoalContextText(conv.id) }, cookieHeaders);
      }

      if (method === 'POST' && pathname === '/api/v2/goals/progress') {
        const body = await readJsonBody(req);
        const conv = delegations.resolveParentConversation({
          parentConversationId: body.conversationId || body.parentConversationId || null,
          session: body.session || null,
          nativeSessionId: body.nativeSessionId || null,
        });
        if (!conv) return sendJson(res, 404, { error: 'Conversation not found.' }, cookieHeaders);
        const out = goals.reportProgress({
          conversationId: conv.id,
          currentWork: body.currentWork ?? body.current_work ?? '',
          nextWork: body.nextWork ?? body.next_work ?? '',
          percentComplete: body.percentComplete ?? body.percent_complete ?? null,
          hypothesis: body.hypothesis ?? '',
          keyInsight: body.keyInsight ?? body.key_insight ?? '',
          snoozeMinutes: body.snoozeMinutes ?? body.snooze_minutes ?? null,
        });
        return sendJson(res, 200, out, cookieHeaders);
      }

      if (method === 'POST' && pathname === '/api/v2/goals/complete') {
        const body = await readJsonBody(req);
        const conv = delegations.resolveParentConversation({
          parentConversationId: body.conversationId || body.parentConversationId || null,
          session: body.session || null,
          nativeSessionId: body.nativeSessionId || null,
        });
        if (!conv) return sendJson(res, 404, { error: 'Conversation not found.' }, cookieHeaders);
        const out = goals.declareOutcome({
          conversationId: conv.id,
          status: body.status || 'complete',
          summary: body.summary || '',
          evidence: body.evidence || '',
        });
        return sendJson(res, 200, out, cookieHeaders);
      }

      const gm = /^\/api\/v2\/goals\/([^/]+)(?:\/(.*))?$/.exec(pathname);
      if (gm) {
        const goalId = decodeURIComponent(gm[1]);
        const gsub = gm[2] || '';
        const goal = notebook.getGoal(goalId);
        if (!goal) return sendJson(res, 404, { error: 'Goal not found.' }, cookieHeaders);

        if (!gsub && method === 'GET') {
          const attempts = notebook.listGoalAttempts(goal.id);
          return sendJson(res, 200, { goal, attempts, text: goals.getGoalContextText(goal.conversationId) }, cookieHeaders);
        }
        if (!gsub && method === 'PATCH') {
          const body = await readJsonBody(req);
          const out = await goals.editGoal(goal.id, body, { coordinator });
          return sendJson(res, 200, out, cookieHeaders);
        }
        if (gsub === 'pause' && method === 'POST') {
          const out = await goals.pauseGoal(goal.id, { stopConversation: cid => coordinator.stopConversation(cid) });
          return sendJson(res, 200, out, cookieHeaders);
        }
        if (gsub === 'resume' && method === 'POST') {
          const out = await goals.resumeGoal(goal.id, goalRuntimeCtx());
          return sendJson(res, 200, out, cookieHeaders);
        }
        if (gsub === 'crossover' && method === 'POST') {
          const body = await readJsonBody(req);
          const out = await goals.triggerCrossover(goal.id, {
            attemptIds: Array.isArray(body.attemptIds) ? body.attemptIds.map(String) : [],
            target: body.target || null,
            ...goalRuntimeCtx(),
          });
          return sendJson(res, 200, out, cookieHeaders);
        }
        if (gsub === 'apply' && method === 'POST') {
          const body = await readJsonBody(req);
          const out = await goals.applyChampion(goal.id, { hands, attemptId: body.attemptId || null });
          return sendJson(res, 200, out, cookieHeaders);
        }
        if (!gsub && method === 'DELETE') {
          const out = await goals.clearGoal(goal.id, { hands, stopConversation: cid => coordinator.stopConversation(cid) });
          return sendJson(res, 200, out, cookieHeaders);
        }
      }

      // Compute Graph Orchestration routes (/api/v2/graphs/*)
      if (method === 'GET' && pathname === '/api/v2/graphs/seats') {
        const cwd = String(urlObj.searchParams.get('cwd') || '').trim();
        const seats = await graphs.getRecommendedSeats(goalRuntimeCtx(), cwd);
        return sendJson(res, 200, seats, cookieHeaders);
      }

      if (method === 'GET' && pathname === '/api/v2/graphs/runs') {
        const conversationId = urlObj.searchParams.get('conversationId') || null;
        const projectId = urlObj.searchParams.get('projectId') || null;
        const limit = Number(urlObj.searchParams.get('limit') || 30);
        const runs = graphs.listRuns({ conversationId, projectId, limit });
        return sendJson(res, 200, { runs }, cookieHeaders);
      }

      if (method === 'POST' && pathname === '/api/v2/graphs/runs') {
        const body = await readJsonBody(req);
        const parentConv = body.conversationId ? notebook.getConversation(String(body.conversationId)) : null;
        const cwd = String(body.cwd || (parentConv && parentConv.cwd) || '').trim();
        const projectId = String(body.projectId || (parentConv && parentConv.projectId) || '').trim();
        const out = await graphs.startRun({
          goal: body.goal,
          cwd,
          projectId,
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
          ...goalRuntimeCtx(),
        });
        return sendJson(res, 201, out, cookieHeaders);
      }

      const cgm = /^\/api\/v2\/graphs\/runs\/([^/]+)(?:\/(.*))?$/.exec(pathname);
      if (cgm) {
        const runId = decodeURIComponent(cgm[1]);
        const cgsub = cgm[2] || '';
        const run = graphs.getRun(runId);
        if (!run) return sendJson(res, 404, { error: 'Compute graph run not found.' }, cookieHeaders);

        if (!cgsub && method === 'GET') {
          const includePayloads = urlObj.searchParams.get('includePayloads') === '1';
          const detail = graphs.getRunDetail(runId, { includeOutputs: true, includeArtifactPayloads: includePayloads });
          return sendJson(res, 200, detail, cookieHeaders);
        }
        if (cgsub === 'artifacts' && method === 'POST') {
          const body = await readJsonBody(req);
          const out = graphs.submitArtifact({
            runId: run.id,
            nodeId: body.nodeId || body.node_id || '',
            name: body.name,
            payload: body.payload,
            conversationId: body.conversationId || null,
          });
          return sendJson(res, 200, out, cookieHeaders);
        }
        if (cgsub === 'approve' && method === 'POST') {
          const body = await readJsonBody(req);
          const out = await graphs.approveGate(run.id, { patch: body.patch || (body.visionPlan ? { visionPlan: body.visionPlan } : null) }, goalRuntimeCtx());
          return sendJson(res, 200, out, cookieHeaders);
        }
        if (cgsub === 'cancel' && method === 'POST') {
          const body = await readJsonBody(req);
          const out = await graphs.cancelRun(run.id, { reason: body.reason || 'Cancelled by user' });
          return sendJson(res, 200, out, cookieHeaders);
        }
        if (cgsub === 'resume' && method === 'POST') {
          const body = await readJsonBody(req);
          const out = await graphs.resumeRun(run.id, goalRuntimeCtx(), {
            retryFailed: body.retryFailed !== false,
            ...('maxBudgetUsd' in body ? { maxBudgetUsd: body.maxBudgetUsd } : {}),
            ...('roster' in body && Array.isArray(body.roster) ? { roster: body.roster } : {}),
          });
          return sendJson(res, 200, out, cookieHeaders);
        }
        if (cgsub === 'apply' && method === 'POST') {
          const body = await readJsonBody(req);
          const out = await graphs.applyRun(run.id, { hands, allowDirty: Boolean(body.allowDirty) });
          return sendJson(res, 200, out, cookieHeaders);
        }
      }

      // Approvals
      let m = /^\/api\/v2\/approvals\/([^/]+)\/respond$/.exec(pathname);
      if (m && method === 'POST') {
        const body = await readJsonBody(req);
        const approval = await coordinator.respondApproval(decodeURIComponent(m[1]), body.choiceId, body.extra || {});
        return sendJson(res, 200, { approval }, cookieHeaders);
      }

      // Single conversation routes
      m = /^\/api\/v2\/conversations\/([^/]+)(?:\/(.*))?$/.exec(pathname);
      if (m) {
        const convId = decodeURIComponent(m[1]);
        const sub = m[2] || '';

        if (!sub && method === 'GET') {
          const snap = notebook.getConversationSnapshot(convId, { externalizeImages: true });
          if (!snap) return sendJson(res, 404, { error: 'Conversation not found.' });
          const srCfg = stepRibbonCfg() || {};
          return sendJson(res, 200, {
            ...snap,
            stepRibbonConfig: {
              enabled: Boolean(srCfg.on),
              modelLabel: String(srCfg.modelLabel || ''),
              available: typeof runAiProgram === 'function',
            },
          }, cookieHeaders);
        }
        const imgMatch = method === 'GET' ? /^nodes\/([^/]+)\/images\/(\d+)$/.exec(sub) : null;
        if (imgMatch) {
          const node = notebook.getNode(decodeURIComponent(imgMatch[1]));
          if (!node || node.conversationId !== convId) {
            return sendJson(res, 404, { error: 'Image not found.' }, cookieHeaders);
          }
          const img = extractNodeImage(node, Number(imgMatch[2]));
          if (!img) return sendJson(res, 404, { error: 'Image not found.' }, cookieHeaders);
          res.writeHead(200, {
            'Content-Type': img.mimeType,
            'Content-Length': img.buffer.length,
            'Cache-Control': 'private, max-age=31536000, immutable',
            'X-Content-Type-Options': 'nosniff',
            ...cookieHeaders,
          });
          res.end(img.buffer);
          return;
        }
        if (!sub && method === 'PATCH') {
          const body = await readJsonBody(req);
          const updated = notebook.updateConversation(convId, body);
          if (!updated) return sendJson(res, 404, { error: 'Conversation not found.' });
          return sendJson(res, 200, { conversation: updated }, cookieHeaders);
        }
        if (!sub && method === 'DELETE') {
          const activeGoal = notebook.getDirectGoalForConversation(convId);
          if (activeGoal) {
            await goals.clearGoal(activeGoal.id, { hands, stopConversation: cid => coordinator.stopConversation(cid) }).catch(() => {});
          }
          await delegations.cancelChildrenOfConversation(convId, {
            stopConversation: cid => coordinator.stopConversation(cid),
          }).catch(() => {});
          await coordinator.stopConversation(convId);
          notebook.deleteConversation(convId);
          return sendJson(res, 200, { ok: true }, cookieHeaders);
        }
        if (sub === 'goal' && method === 'GET') {
          const goal = notebook.getGoalByConversation(convId);
          const attempts = goal ? notebook.listGoalAttempts(goal.id) : [];
          return sendJson(res, 200, { goal, attempts, text: goals.getGoalContextText(convId) }, cookieHeaders);
        }
        if (sub === 'goal' && method === 'POST') {
          const body = await readJsonBody(req);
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
            ...goalRuntimeCtx(),
          });
          return sendJson(res, 201, out, cookieHeaders);
        }
        if (sub === 'send' && method === 'POST') {
          const body = await readJsonBody(req);
          const result = await coordinator.sendMessage(convId, body);
          return sendJson(res, 200, result, cookieHeaders);
        }
        if ((sub === 'stop' || sub === 'cancel') && method === 'POST') {
          const body = await readJsonBody(req);
          const targetNodeId = body.nodeId || null;
          const result = await coordinator.stopConversation(convId, targetNodeId);
          const childCancel = await delegations.cancelChildrenOfConversation(convId, {
            stopConversation: cid => coordinator.stopConversation(cid),
            parentNodeId: targetNodeId,
          }).catch(() => ({ cancelledIds: [] }));
          return sendJson(res, 200, {
            ...result,
            cancelledDelegations: (childCancel && childCancel.cancelledIds) || [],
          }, cookieHeaders);
        }
        if (sub === 'head' && method === 'POST') {
          const body = await readJsonBody(req);
          const conv = coordinator.selectHead(convId, body.nodeId);
          return sendJson(res, 200, { conversation: conv }, cookieHeaders);
        }
        if (sub === 'delegations' && method === 'GET') {
          const graph = notebook.getDelegationGraphForConversation(convId);
          return sendJson(res, 200, { graph }, cookieHeaders);
        }
        if (sub === 'fork' && method === 'POST') {
          const body = await readJsonBody(req);
          const forked = notebook.forkConversation(convId, {
            nodeId: body.nodeId || body.node || null,
            title: body.title || null,
          });
          return sendJson(res, 201, {
            conversation: forked.conversation,
            key: 'v2:' + forked.conversation.id,
            headNodeId: forked.headNodeId,
            copiedNodes: forked.copiedNodes,
          }, cookieHeaders);
        }
        if (sub === 'merge' && method === 'POST') {
          const body = await readJsonBody(req);
          const result = await coordinator.mergeAnswers(convId, body.userNodeId, body);
          return sendJson(res, 200, result, cookieHeaders);
        }
        if (sub === 'regenerate' && method === 'POST') {
          const body = await readJsonBody(req);
          const result = await coordinator.regenerateAnswer(convId, body.userNodeId, body);
          return sendJson(res, 200, result, cookieHeaders);
        }
        if (sub === 'ask-again' && method === 'POST') {
          const body = await readJsonBody(req);
          const result = await coordinator.askAgain(convId, body.nodeId);
          return sendJson(res, 200, result, cookieHeaders);
        }
        if (sub === 'compact' && method === 'POST') {
          const body = await readJsonBody(req);
          const result = await coordinator.compactConversation(convId, body);
          return sendJson(res, 200, result, cookieHeaders);
        }
        if (sub === 'context-inspect' && method === 'GET') {
          const conv = notebook.getConversation(convId);
          if (!conv) return sendJson(res, 404, { error: 'Conversation not found.' });
          const pathNodes = conv.headNodeId ? notebook.getPathToNode(convId, conv.headNodeId) : [];
          const lastAsst = [...pathNodes].reverse().find(n => n && (n.kind === 'assistant' || n.kind === 'merge'));
          const latestBind = notebook.getLatestNativeBinding(convId);
          let harness = (lastAsst && lastAsst.agentId) || (latestBind && latestBind.agentId) || '';
          let nativeSessionId = (latestBind && latestBind.nativeSessionId) || '';
          let nativeSessionPath = (latestBind && latestBind.nativeSessionPath) || '';
          if (!nativeSessionPath && conv.sourceKey && conv.sourceKey.includes(':')) {
            const idx = conv.sourceKey.indexOf(':');
            if (!harness) harness = conv.sourceKey.slice(0, idx);
            nativeSessionPath = conv.sourceKey.slice(idx + 1);
          }
          const report = await hands.call('inspectConversationContext', [{
            harness,
            nativeSessionId,
            nativeSessionPath,
            modelId: (lastAsst && (lastAsst.modelId || lastAsst.modelLabel)) || '',
            modeKey: conv.modeKey || '',
            notebookNodes: pathNodes,
          }], 15000);
          return sendJson(res, 200, { report }, cookieHeaders);
        }
        if ((sub === 'trace' || sub === 'trace/wire') && method === 'GET') {
          const conv = notebook.getConversation(convId);
          if (!conv) return sendJson(res, 404, { error: 'Conversation not found.' });
          const pathNodes = conv.headNodeId ? notebook.getPathToNode(convId, conv.headNodeId) : [];
          const lastAsst = [...pathNodes].reverse().find(n => n && (n.kind === 'assistant' || n.kind === 'merge'));
          const latestBind = notebook.getLatestNativeBinding(convId);
          let harness = (lastAsst && lastAsst.agentId) || (latestBind && latestBind.agentId) || '';
          let nativeSessionId = (latestBind && latestBind.nativeSessionId) || '';
          let nativeSessionPath = (latestBind && latestBind.nativeSessionPath) || '';
          if (!nativeSessionPath && conv.sourceKey && conv.sourceKey.includes(':')) {
            const idx = conv.sourceKey.indexOf(':');
            if (!harness) harness = conv.sourceKey.slice(0, idx);
            nativeSessionPath = conv.sourceKey.slice(idx + 1);
          }
          const callParam = urlObj.searchParams.get('call');
          const callIdx = callParam != null && callParam !== '' && Number.isFinite(Number(callParam)) ? Number(callParam) : null;
          const format = urlObj.searchParams.get('format') || null;
          const sectionId = urlObj.searchParams.get('section') || null;
          const spec = {
            harness,
            nativeSessionId,
            nativeSessionPath,
            modelId: (lastAsst && (lastAsst.modelId || lastAsst.modelLabel)) || '',
            modeKey: conv.modeKey || '',
            notebookNodes: pathNodes,
            callIdx,
            format,
            sectionId,
          };
          if (sub === 'trace/wire') {
            const wire = await hands.call('inspectConversationTraceWire', [spec], 25000);
            return sendJson(res, 200, { wire }, cookieHeaders);
          }
          const trace = await hands.call('inspectConversationTrace', [spec], 20000);
          return sendJson(res, 200, { trace }, cookieHeaders);
        }
        if (sub === 'mode' && method === 'POST') {
          const body = await readJsonBody(req);
          const updated = notebook.updateConversation(convId, { modeKey: String(body.modeKey || '') });
          return sendJson(res, 200, { conversation: updated }, cookieHeaders);
        }
        if (sub === 'queue/resume' && method === 'POST') {
          const result = coordinator.resumeQueue(convId);
          return sendJson(res, 200, result, cookieHeaders);
        }
        if (sub === 'raw-terminal' && method === 'POST') {
          const body = await readJsonBody(req);
          const conv = notebook.getConversation(convId);
          if (!conv) return sendJson(res, 404, { error: 'Conversation not found.' });
          const rawAgentId = body.agentId || 'agy';
          const rawAccountId = body.accountId || 'default';
          const binding = conv.headNodeId
            ? notebook.getNativeBinding(convId, rawAgentId, rawAccountId, conv.headNodeId)
            : null;
          const cmd = await hands.call('rawTerminalCommand', [{
            agentId: rawAgentId,
            accountId: rawAccountId,
            cwd: conv.cwd,
            nativeSessionId: binding ? binding.nativeSessionId : null,
          }]);
          return sendJson(res, 200, cmd, cookieHeaders);
        }
        if (sub === 'step-ribbon' && method === 'GET') {
          const conv = notebook.getConversation(convId);
          if (!conv) return sendJson(res, 404, { error: 'Conversation not found.' });
          const srCfg = stepRibbonCfg() || {};
          return sendJson(res, 200, {
            narrations: notebook.getStepNarrationsForConversation(convId),
            config: {
              enabled: Boolean(srCfg.on),
              modelLabel: String(srCfg.modelLabel || ''),
              available: typeof runAiProgram === 'function',
            },
          }, cookieHeaders);
        }
        if (sub === 'step-ribbon' && method === 'POST') {
          const conv = notebook.getConversation(convId);
          if (!conv) return sendJson(res, 404, { error: 'Conversation not found.' });
          const body = await readJsonBody(req);
          const nodeId = String(body.nodeId || '').trim();
          if (!nodeId) return sendJson(res, 400, { error: 'nodeId is required.' });
          const result = await stepRibbon.generateForNode(null, convId, nodeId, {
            force: Boolean(body.force),
            pass: body.pass === 'pass1' || body.pass === 'pass2' ? body.pass : 'auto',
            automatic: false,
          });
          return sendJson(res, 200, result || { narration: null }, cookieHeaders);
        }
        const qm = /^queue\/([^/]+)$/.exec(sub);
        if (qm && method === 'DELETE') {
          const ok = notebook.cancelQueueItem(convId, decodeURIComponent(qm[1]));
          return sendJson(res, 200, { ok, queue: notebook.listQueue(convId) }, cookieHeaders);
        }
      }

      return sendJson(res, 404, { error: `Unknown route: ${method} ${pathname}` });
    } catch (e) {
      return sendJson(res, e.status || 500, { error: e.message || 'Server error', code: e.code || null });
    }
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch(e => {
      try { sendJson(res, 500, { error: e.message || 'Internal error' }); } catch {}
    });
  });

  server.on('upgrade', (req, socket, head) => {
    const urlObj = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
    if (urlObj.pathname !== '/ws') { socket.destroy(); return; }
    const auth = checkAuth(req, urlObj);
    if (!auth.ok) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    eventBus.handleUpgrade(req, socket, head);
  });

  return {
    server,
    eventBus,
    delegations,
    goals,
    graphs,
    stepRibbon,
    token,
    close() {
      stepRibbon.close();
      graphs.close();
      goals.close();
      delegations.close();
      eventBus.close();
      return new Promise(resolve => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      });
    },
  };
}

module.exports = { createV2Server };
