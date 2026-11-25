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
const { URL } = require('node:url');
const { EventBus } = require('./event-bus.js');
const { scanExternalSessions, importExternalConversation } = require('./importer.js');
const { ACCESS_MODES, EFFORT_LEVELS } = require('../protocol/schema.js');

const UI_DIR = path.join(__dirname, '..', 'ui');
const MAX_BODY_BYTES = 25 * 1024 * 1024; // allows pasted screenshots

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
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
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    ...extraHeaders,
  });
  res.end(body);
}

function createV2Server({ notebook, hands, coordinator, authToken = null, requireTokenOnLocalhost = false, env = process.env } = {}) {
  const token = authToken || crypto.randomBytes(24).toString('hex');
  const eventBus = new EventBus(notebook);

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
      const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const full = path.resolve(UI_DIR, rel);
      if (!full.startsWith(UI_DIR + path.sep) && full !== UI_DIR) {
        return sendJson(res, 403, { error: 'Forbidden' });
      }
      try {
        const data = await fsp.readFile(full);
        const ext = path.extname(full).toLowerCase();
        res.writeHead(200, {
          ...cookieHeaders,
          'Content-Type': MIME[ext] || 'application/octet-stream',
          'Cache-Control': 'no-cache',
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
        const memory = cwd ? await hands.call('projectMemory', [cwd]) : null;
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
          const snap = notebook.getConversationSnapshot(convId);
          if (!snap) return sendJson(res, 404, { error: 'Conversation not found.' });
          return sendJson(res, 200, snap, cookieHeaders);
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
    token,
    close() {
      eventBus.close();
      return new Promise(resolve => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      });
    },
  };
}

module.exports = { createV2Server };
