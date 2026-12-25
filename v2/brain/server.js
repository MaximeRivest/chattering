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
const { scanExternalSessions, importExternalConversation } = require('./importer.js');
const { ACCESS_MODES, EFFORT_LEVELS } = require('../protocol/schema.js');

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

function createV2Server({ notebook, hands, coordinator, authToken = null, requireTokenOnLocalhost = false, env = process.env } = {}) {
  const token = authToken || crypto.randomBytes(24).toString('hex');
  const eventBus = new EventBus(notebook);
  const delegations = new DelegationManager({ notebook });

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

      if (method === 'GET' && pathname === '/api/v2/projects/memory') {
        const cwd = urlObj.searchParams.get('cwd') || '';
        const rawBudget = urlObj.searchParams.get('budgetChars');
        const callArgs = rawBudget ? [cwd, { budgetChars: Number(rawBudget) }] : [cwd];
        const memory = cwd ? await hands.call('projectMemory', callArgs) : null;
        return sendJson(res, 200, { memory }, cookieHeaders);
      }

      if (method === 'GET' && pathname === '/api/v2/files/list') {
        const cwd = urlObj.searchParams.get('cwd') || '';
        const relPath = urlObj.searchParams.get('path') || '';
        const entries = await hands.call('filesList', [cwd, relPath]);
        return sendJson(res, 200, { entries }, cookieHeaders);
      }

      if (method === 'GET' && pathname === '/api/v2/files/search') {
        const cwd = urlObj.searchParams.get('cwd') || '';
        const q = urlObj.searchParams.get('q') || '';
        const files = await hands.call('filesSearch', [cwd, q, { limit: 40 }]);
        return sendJson(res, 200, { files }, cookieHeaders);
      }

      if (method === 'GET' && pathname === '/api/v2/files/read') {
        const cwd = urlObj.searchParams.get('cwd') || '';
        const relPath = urlObj.searchParams.get('path') || '';
        const startLine = urlObj.searchParams.get('startLine');
        const endLine = urlObj.searchParams.get('endLine');
        const file = await hands.call('filesRead', [cwd, relPath, {
          startLine: startLine ? Number(startLine) : null,
          endLine: endLine ? Number(endLine) : null,
        }]);
        return sendJson(res, 200, { file }, cookieHeaders);
      }

      if (method === 'PUT' && pathname === '/api/v2/files/write') {
        const body = await readJsonBody(req);
        const result = await hands.call('filesWrite', [body.cwd, body.path, body.content]);
        return sendJson(res, 200, result, cookieHeaders);
      }

      if (method === 'GET' && pathname === '/api/v2/files/diff') {
        const cwd = urlObj.searchParams.get('cwd') || '';
        const diff = await hands.call('gitDiff', [cwd]);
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
        const agents = await delegations.listAvailableAgents(coordinator, { cwd, refresh });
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
          accountId: body.accountId || body.account || 'default',
          modelId: body.modelId || body.model || null,
          effort: body.effort || 'normal',
          accessMode: body.accessMode || body.access_mode || '',
          cwd: body.cwd || parentConv.cwd || '',
          projectId: body.projectId || parentConv.projectId || '',
          modeKey: body.modeKey || '',
          wait: Boolean(body.wait),
          timeoutMs: body.timeoutMs != null ? Number(body.timeoutMs) : (body.timeoutSec != null ? Number(body.timeoutSec) * 1000 : undefined),
          signal: requestAbortSignal(req, res),
          coordinator,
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
          return sendJson(res, 200, delegations.readDelegationTranscript(del.id, { includeTools, tail }), cookieHeaders);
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
          return sendJson(res, 200, snap, cookieHeaders);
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
          await coordinator.stopConversation(convId);
          notebook.deleteConversation(convId);
          return sendJson(res, 200, { ok: true }, cookieHeaders);
        }
        if (sub === 'send' && method === 'POST') {
          const body = await readJsonBody(req);
          const result = await coordinator.sendMessage(convId, body);
          return sendJson(res, 200, result, cookieHeaders);
        }
        if ((sub === 'stop' || sub === 'cancel') && method === 'POST') {
          const body = await readJsonBody(req);
          const result = await coordinator.stopConversation(convId, body.nodeId || null);
          return sendJson(res, 200, result, cookieHeaders);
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
          const binding = conv.headNodeId
            ? notebook.getNativeBinding(convId, body.agentId || 'agy', body.accountId || 'default', conv.headNodeId)
            : null;
          const cmd = await hands.call('rawTerminalCommand', [{
            agentId: body.agentId || 'agy',
            cwd: conv.cwd,
            nativeSessionId: binding ? binding.nativeSessionId : null,
          }]);
          return sendJson(res, 200, cmd, cookieHeaders);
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
    token,
    close() {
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
