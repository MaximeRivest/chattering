#!/usr/bin/env node
'use strict';
// anywhere/team-relay.js — Rockfrog Team Relay (*.rockfrog.team, design/129):
// Zero-DNS, zero-port-forwarding encrypted outbound tunnel & reverse relay for
// self-hosted Chattering Team Hubs.
//
// Privacy & architectural guarantees:
//   - Zero external npm dependencies (Node.js built-ins + wsserver.js + team-wire.js).
//   - Zero team data storage: no database of conversations, users, or files.
//   - Zero request/response body inspection or logging; no access logs.
//   - Only slug ownership hashes (`sha256(rft_...)`) are persisted in atomic
//     0600 `TEAM_RELAY_STATE_DIR/slugs.json`.
//   - `GET /_team/healthz` returns aggregate `{ ok: true, activeTunnels: N }`
//     only — never lists slugs, IPs, or timestamps.
//
// Environment:
//   PORT                         listen port (default 8792; behind Caddy TLS)
//   HOST                         listen address (default 127.0.0.1)
//   TEAM_RELAY_BASE_DOMAIN       public wildcard domain (default rockfrog.team)
//   TEAM_RELAY_STATE_DIR         directory for atomic 0600 slugs.json (empty = memory only)
//   TEAM_RELAY_INVITE_CODE       optional invite gate for POST /_team/register
//   TEAM_RELAY_INVITE_CODE_FILE  read invite code from file (systemd LoadCredential)
//   TRUST_PROXY                  '1' when behind loopback Caddy (for X-Forwarded-For rate limits)
//   TEAM_RELAY_MAX_SLUGS         maximum registered slugs (default 10000)

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { acceptWebSocket, refuseUpgrade, acceptKey, WsConn } = require('../wsserver.js');
const W = require('./team-wire.js');
const { FT } = W;

const DEFAULT_LIMITS = {
  maxRegisterBodyBytes: 4 * 1024,
  maxSlugs: 10000,
  maxConcurrentStreams: 256,
  maxWsPayload: W.MAX_WS_PAYLOAD,
  regRateLimit: 10,
  regRateWindowMs: 15 * 60 * 1000,
  authFailLimit: 20,
  authFailWindowMs: 15 * 60 * 1000,
  heartbeatMs: 25 * 1000,
  idleMs: 90 * 1000,
  requestHeaderTimeoutMs: 30 * 1000,
  wsOpenTimeoutMs: 15 * 1000,
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

function createSlidingRateLimiter({ limit, windowMs, now = () => Date.now(), maxKeys = 20000 }) {
  const buckets = new Map(); // key -> number[] timestamps
  function prune(list, t) {
    const cut = t - windowMs;
    let i = 0;
    while (i < list.length && list[i] <= cut) i++;
    return i ? list.slice(i) : list;
  }
  return {
    check(key) {
      const t = now();
      const list = prune(buckets.get(key) || [], t);
      if (list.length) buckets.set(key, list);
      else buckets.delete(key);
      if (list.length >= limit) {
        const retryAfterSec = Math.max(1, Math.ceil((list[0] + windowMs - t) / 1000));
        return { ok: false, retryAfterSec };
      }
      return { ok: true, remaining: limit - list.length };
    },
    hit(key) {
      const t = now();
      const list = prune(buckets.get(key) || [], t);
      list.push(t);
      buckets.set(key, list);
      if (buckets.size > maxKeys) buckets.delete(buckets.keys().next().value);
      if (list.length > limit) {
        const retryAfterSec = Math.max(1, Math.ceil((list[0] + windowMs - t) / 1000));
        return { ok: false, retryAfterSec };
      }
      return { ok: true, remaining: Math.max(0, limit - list.length) };
    },
    clear(key) {
      buckets.delete(key);
    },
  };
}

function escapeHtml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function offlineHtmlPage(publicHost) {
  const safeHost = escapeHtml(publicHost || 'this team hub');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>Team Hub Offline · Chattering</title>
<style>
  :root { color-scheme: light dark; --bg: #fafaf9; --card: #ffffff; --text: #141413; --dim: #5c5b57; --border: #d6d3cd; }
  @media (prefers-color-scheme: dark) {
    :root { --bg: #111110; --card: #1a1a18; --text: #f2f1ed; --dim: #a3a19a; --border: #33322e; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; background: var(--bg); color: var(--text); font: 15px/1.55 system-ui, -apple-system, sans-serif; }
  main { width: min(460px, 100%); background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 24px; }
  h1 { margin: 0 0 8px; font-size: 18px; font-weight: 650; }
  p { margin: 0 0 12px; color: var(--dim); }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; color: var(--text); }
  .hint { font-size: 13px; margin-bottom: 0; }
</style>
</head>
<body>
  <main>
    <h1>Team Hub Offline</h1>
    <p><code>${safeHost}</code> is not currently connected to the Rockfrog Team Relay.</p>
    <p class="hint">If this is your team&rsquo;s hub, make sure the Chattering server is running and connected in <strong>Settings &rarr; team</strong>. This relay keeps no copy of your team&rsquo;s data and will resume traffic automatically as soon as your hub reconnects.</p>
  </main>
</body>
</html>`;
}

function createTeamRelay(opts = {}) {
  const env = opts.env || process.env;
  const now = opts.now || (() => Date.now());
  const baseDomain = String(opts.baseDomain || env.TEAM_RELAY_BASE_DOMAIN || 'rockfrog.team')
    .trim().toLowerCase().replace(/^\.+|\.+$/g, '');
  const stateDir = opts.stateDir !== undefined ? String(opts.stateDir || '') : String(env.TEAM_RELAY_STATE_DIR || '');
  const stateFile = stateDir ? path.join(stateDir, 'slugs.json') : '';
  const trustProxy = opts.trustProxy !== undefined
    ? Boolean(opts.trustProxy)
    : (env.TRUST_PROXY === '1' || env.TEAM_RELAY_TRUST_PROXY === '1');

  let inviteCode = String(opts.inviteCode !== undefined ? opts.inviteCode : (env.TEAM_RELAY_INVITE_CODE || '')).trim();
  if (!inviteCode && env.TEAM_RELAY_INVITE_CODE_FILE) {
    inviteCode = fs.readFileSync(env.TEAM_RELAY_INVITE_CODE_FILE, 'utf8').trim();
  }

  const limits = {
    ...DEFAULT_LIMITS,
    ...(env.TEAM_RELAY_MAX_SLUGS ? { maxSlugs: Math.max(1, Number(env.TEAM_RELAY_MAX_SLUGS) || DEFAULT_LIMITS.maxSlugs) } : {}),
    ...(env.TEAM_RELAY_REG_RATE_LIMIT ? { regRateLimit: Math.max(1, Number(env.TEAM_RELAY_REG_RATE_LIMIT) || DEFAULT_LIMITS.regRateLimit) } : {}),
    ...(env.TEAM_RELAY_REG_RATE_WINDOW_MS ? { regRateWindowMs: Math.max(1000, Number(env.TEAM_RELAY_REG_RATE_WINDOW_MS) || DEFAULT_LIMITS.regRateWindowMs) } : {}),
    ...(env.TEAM_RELAY_HEARTBEAT_MS ? { heartbeatMs: Math.max(1000, Number(env.TEAM_RELAY_HEARTBEAT_MS) || DEFAULT_LIMITS.heartbeatMs) } : {}),
    ...(env.TEAM_RELAY_IDLE_MS ? { idleMs: Math.max(2000, Number(env.TEAM_RELAY_IDLE_MS) || DEFAULT_LIMITS.idleMs) } : {}),
    ...(opts.limits || {}),
  };

  // Registry: slug -> { tokenHash: 64-hex sha256, createdAt: ISO string }
  // NEVER stores plaintext rft_... tokens, IPs, or team data.
  const slugs = new Map();
  // Active live tunnels: slug -> TunnelSession
  const tunnels = new Map();

  const regLimiter = createSlidingRateLimiter({ limit: limits.regRateLimit, windowMs: limits.regRateWindowMs, now });
  const authFailLimiter = createSlidingRateLimiter({ limit: limits.authFailLimit, windowMs: limits.authFailWindowMs, now });

  function loadRegistry() {
    if (!stateFile) return;
    try {
      const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      const table = raw && typeof raw === 'object' && raw.slugs && typeof raw.slugs === 'object' ? raw.slugs : {};
      for (const [slug, rec] of Object.entries(table)) {
        const v = W.validateSlug(slug);
        if (!v.ok) continue;
        if (!rec || typeof rec !== 'object' || typeof rec.tokenHash !== 'string' || !/^[0-9a-f]{64}$/i.test(rec.tokenHash)) continue;
        slugs.set(v.slug, {
          tokenHash: rec.tokenHash.toLowerCase(),
          createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : new Date(now()).toISOString(),
        });
      }
    } catch {}
  }

  function saveRegistry() {
    if (!stateFile) return;
    fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
    const tmp = `${stateFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    const body = JSON.stringify({ v: 1, slugs: Object.fromEntries(slugs) }, null, 2) + '\n';
    fs.writeFileSync(tmp, body, { mode: 0o600 });
    if (process.platform !== 'win32') {
      try { fs.chmodSync(tmp, 0o600); } catch {}
    }
    fs.renameSync(tmp, stateFile);
  }

  loadRegistry();

  function parseBearer(req) {
    const auth = String((req.headers && req.headers.authorization) || '').trim();
    const m = /^Bearer\s+(\S+)$/i.exec(auth);
    return m ? m[1] : '';
  }

  function verifySlugToken(slugRaw, tokenRaw) {
    const v = W.validateSlug(slugRaw);
    const token = String(tokenRaw || '');
    const providedHash = W.sha256Hex(token);
    const rec = v.ok ? slugs.get(v.slug) : null;
    // Always run constant-time comparison even when slug is missing to avoid timing leaks.
    const storedHash = rec ? rec.tokenHash : '0'.repeat(64);
    const match = W.timingSafeEqualHex(providedHash, storedHash);
    if (!v.ok || !rec || !token.startsWith('rft_') || !match) return null;
    return v.slug;
  }

  function addressOf(req) {
    const rawIp = String((req.socket && req.socket.remoteAddress) || '').replace(/^::ffff:/, '') || 'unknown';
    if (trustProxy && (rawIp === '127.0.0.1' || rawIp === '::1')) {
      const fwd = String((req.headers && req.headers['x-forwarded-for']) || '').split(',')[0].trim();
      if (fwd) return fwd.replace(/^::ffff:/, '');
    }
    return rawIp;
  }

  function parsePath(rawUrl) {
    const s = String(rawUrl || '/');
    try { return new URL('http://relay' + (s.startsWith('/') ? s : '/' + s)); }
    catch { return null; }
  }

  // Classify Host header:
  //   - `<slug>.<baseDomain>` (single label, valid non-reserved slug) -> tenant ingress
  //   - `relay.<baseDomain>`, `<baseDomain>`, loopback, or custom relay hostname -> control plane
  //   - multi-level `a.b.<baseDomain>` or reserved `<reserved>.<baseDomain>` -> invalid (404)
  function classifyHost(hostHeader) {
    let host = String(hostHeader || '').trim().toLowerCase();
    if (host.startsWith('[')) {
      const end = host.indexOf(']');
      host = end > 0 ? host.slice(0, end + 1) : host;
    } else {
      host = host.replace(/:\d+$/, '');
    }
    host = host.replace(/\.$/, '');
    if (!host || host === baseDomain || host === 'relay.' + baseDomain) {
      return { kind: 'control', host };
    }
    if (host.endsWith('.' + baseDomain)) {
      const sub = host.slice(0, -(baseDomain.length + 1));
      if (!sub || sub.includes('.')) return { kind: 'invalid', host };
      const v = W.validateSlug(sub);
      if (!v.ok) return { kind: 'invalid', host };
      return { kind: 'tenant', slug: v.slug, publicHost: `${v.slug}.${baseDomain}` };
    }
    return { kind: 'control', host };
  }

  function sendJson(res, status, data, extraHeaders = {}) {
    if (res.writableEnded) return;
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...SECURITY_HEADERS,
      ...extraHeaders,
    });
    res.end(JSON.stringify(data));
  }

  function readJsonBody(req, maxBytes = limits.maxRegisterBodyBytes) {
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
        const text = Buffer.concat(chunks).toString('utf8').trim();
        if (!text) return resolve({});
        try {
          const parsed = JSON.parse(text);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            return reject(Object.assign(new Error('JSON body must be an object.'), { status: 400 }));
          }
          resolve(parsed);
        } catch {
          reject(Object.assign(new Error('Invalid JSON body.'), { status: 400 }));
        }
      });
      req.on('error', reject);
    });
  }

  /* ---- Live Tunnel Session (one per connected team Hub) ---- */

  class TunnelSession {
    constructor(slug, conn) {
      this.slug = slug;
      this.publicHost = `${slug}.${baseDomain}`;
      this.conn = conn;
      this.mux = new W.StreamMux(conn, (type, streamId, payload) => this._onFrame(type, streamId, payload));
      this.nextStreamId = 1;
      this.streams = new Map(); // streamId -> http or ws stream state
      this.alive = now();
      this.closed = false;

      conn.on('pong', () => { this.alive = now(); });
      conn.on('close', () => this._teardown('tunnel closed'));
      conn.on('error', () => {});

      this.mux.onDrain(() => {
        for (const s of this.streams.values()) {
          if (s.resumeInput) s.resumeInput();
        }
      });
    }

    sendWelcome() {
      this.mux.send(FT.CTRL, 0, {
        t: 'welcome',
        slug: this.slug,
        baseDomain,
        publicUrl: `https://${this.publicHost}`,
        heartbeatMs: limits.heartbeatMs,
      }, { urgent: true });
    }

    ping() {
      if (this.closed) return;
      try { this.conn.ping(); } catch {}
      this.mux.send(FT.CTRL, 0, { t: 'ping', n: now() }, { urgent: true });
    }

    replace() {
      if (this.closed) return;
      this.mux.send(FT.CTRL, 0, { t: 'replaced', why: 'replaced by a newer tunnel connection' }, { urgent: true });
      this.close(1000, 'replaced by a newer tunnel connection');
    }

    close(code = 1000, reason = 'closing') {
      if (this.closed) return;
      try { this.conn.close(code, reason); } catch {}
      this._teardown(reason);
    }

    _teardown(reason) {
      if (this.closed) return;
      this.closed = true;
      if (tunnels.get(this.slug) === this) tunnels.delete(this.slug);
      for (const s of [...this.streams.values()]) {
        try { s.onTunnelLost(reason); } catch {}
      }
      this.streams.clear();
      this.mux.close();
    }

    _allocStreamId() {
      let id = this.nextStreamId;
      this.nextStreamId = (this.nextStreamId + 1) >>> 0;
      if (this.nextStreamId === 0) this.nextStreamId = 1;
      while (this.streams.has(id)) {
        id = (id + 1) >>> 0;
        if (id === 0) id = 1;
      }
      return id;
    }

    _dropStream(id) {
      const s = this.streams.get(id);
      if (!s) return null;
      this.streams.delete(id);
      if (s.timer) clearTimeout(s.timer);
      this.mux.drop(id);
      return s;
    }

    _onFrame(type, id, payload) {
      this.alive = now();
      if (id === 0) {
        if (type !== FT.CTRL) return;
        let m;
        try { m = W.decodeJson(payload); } catch { return; }
        if (!m || typeof m !== 'object') return;
        if (m.t === 'ping') {
          this.mux.send(FT.CTRL, 0, { t: 'pong', n: m.n }, { urgent: true });
        } else if (m.t === 'pong') {
          this.alive = now();
        } else if (m.t === 'drain') {
          // Hub is shutting down gracefully: stop routing new streams immediately.
          if (tunnels.get(this.slug) === this) tunnels.delete(this.slug);
        }
        return;
      }

      const s = this.streams.get(id);
      if (!s) return;

      if (type === FT.CREDIT) {
        if (s.onCredit) s.onCredit(W.decodeU32(payload));
        return;
      }

      if (s.kind === 'http') {
        if (type === FT.RES) {
          let meta;
          try { meta = W.decodeJson(payload); } catch { return s.abort('malformed response head'); }
          s.onResHead(meta);
        } else if (type === FT.RES_BODY) {
          s.onResBody(payload);
        } else if (type === FT.RES_END) {
          s.onResEnd();
        } else if (type === FT.ABORT) {
          let why = 'upstream aborted';
          let status = 502;
          try {
            const m = W.decodeJson(payload);
            if (m && m.why) why = String(m.why);
            if (m && Number.isInteger(m.status)) status = m.status;
          } catch {}
          s.onAbort(why, status);
        }
        return;
      }

      if (s.kind === 'ws') {
        if (type === FT.WS_OPENED) {
          let meta = {};
          try { meta = W.decodeJson(payload); } catch {}
          s.onWsOpened(meta);
        } else if (type === FT.WS_REJECT) {
          let meta = { status: 502, text: 'Bad Gateway' };
          try { meta = W.decodeJson(payload); } catch {}
          s.onWsReject(meta);
        } else if (type === FT.WS_TEXT) {
          s.onWsMessage(payload.toString('utf8'), false);
        } else if (type === FT.WS_BINARY) {
          s.onWsMessage(payload, true);
        } else if (type === FT.WS_CLOSE) {
          let meta = { code: 1000, reason: '' };
          try { meta = W.decodeJson(payload); } catch {}
          s.onWsClose(meta.code, meta.reason);
        } else if (type === FT.ABORT) {
          s.onWsAbort();
        }
      }
    }

    handleHttp(req, res, visitorIp) {
      if (this.closed) return sendOffline(req, res, this.publicHost);
      if (this.streams.size >= limits.maxConcurrentStreams) {
        return sendJson(res, 503, { error: 'Too many concurrent requests to this team hub.', code: 'OVERLOADED' }, { 'Retry-After': '2' });
      }
      const reqPath = String(req.url || '/');
      if (!W.isSafeRequestPath(reqPath)) {
        return sendJson(res, 400, { error: 'Malformed request path.' });
      }

      const id = this._allocStreamId();
      const cleanHeaders = W.sanitizeRawHeaders(req.rawHeaders, { stripIngress: true });
      cleanHeaders.push(['host', this.publicHost]);
      cleanHeaders.push(['x-forwarded-host', this.publicHost]);
      cleanHeaders.push(['x-forwarded-proto', 'https']);
      cleanHeaders.push(['x-forwarded-for', visitorIp || 'unknown']);

      const method = String(req.method || 'GET').toUpperCase();
      const cl = Number(req.headers['content-length'] || 0);
      const hasTransferEnc = Boolean(req.headers['transfer-encoding']);
      const hasBody = hasTransferEnc || cl > 0 || (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS');

      let ended = false;
      let headersSent = false;
      let uploadAllowance = W.STREAM_WINDOW;
      let resOwedCredit = 0;
      let resDrainPending = 0;
      let waitingResDrain = false;

      const finish = () => {
        if (ended) return;
        ended = true;
        this._dropStream(id);
      };

      const flushResCredit = () => {
        if (ended || this.closed) return;
        if (resOwedCredit >= W.CREDIT_THRESHOLD) {
          const n = resOwedCredit;
          resOwedCredit = 0;
          this.mux.send(FT.CREDIT, id, W.encodeU32(n), { urgent: true });
        }
      };

      const stream = {
        kind: 'http',
        timer: setTimeout(() => {
          if (ended || headersSent) return;
          finish();
          this.mux.send(FT.ABORT, id, { why: 'upstream header timeout' });
          if (!res.headersSent) {
            sendJson(res, 504, { error: 'Team Hub did not respond in time.', code: 'GATEWAY_TIMEOUT' });
          } else {
            try { res.destroy(); } catch {}
          }
        }, limits.requestHeaderTimeoutMs),
        onCredit: n => {
          uploadAllowance += n;
          stream.resumeInput();
        },
        resumeInput: () => {
          if (!ended && hasBody && req.isPaused && req.isPaused() && uploadAllowance > 0 && this.mux.waiting(id) < W.STREAM_LOW_WATER) {
            req.resume();
          }
        },
        onResHead: meta => {
          if (ended || headersSent) return;
          headersSent = true;
          if (stream.timer) { clearTimeout(stream.timer); stream.timer = null; }
          const status = Number.isInteger(meta && meta.s) && meta.s >= 100 && meta.s <= 599 ? meta.s : 502;
          const sanitized = W.sanitizeHeaderEntries(meta && meta.h);
          const headerObj = W.pairsToHeaderObject(sanitized);
          try {
            res.writeHead(status, headerObj);
            // Flush response headers immediately so SSE streams receive headers with zero buffering.
            if (typeof res.flushHeaders === 'function') res.flushHeaders();
          } catch {
            finish();
            this.mux.send(FT.ABORT, id, { why: 'failed writing response head' });
          }
        },
        onResBody: chunk => {
          if (ended) return;
          if (!headersSent) {
            stream.onResHead({ s: 200, h: [] });
          }
          if (!chunk || !chunk.length) return;
          try {
            const ok = res.write(chunk);
            if (ok) {
              resOwedCredit += chunk.length;
              flushResCredit();
            } else {
              resDrainPending += chunk.length;
              if (!waitingResDrain) {
                waitingResDrain = true;
                res.once('drain', () => {
                  waitingResDrain = false;
                  resOwedCredit += resDrainPending;
                  resDrainPending = 0;
                  flushResCredit();
                });
              }
            }
          } catch {
            finish();
            this.mux.send(FT.ABORT, id, { why: 'visitor write error' });
          }
        },
        onResEnd: () => {
          if (ended) return;
          finish();
          try { res.end(); } catch {}
        },
        onAbort: (why, status) => {
          if (ended) return;
          finish();
          if (!res.headersSent) {
            sendJson(res, status >= 400 && status <= 599 ? status : 502, { error: why || 'Upstream hub error.', code: 'BAD_GATEWAY' });
          } else {
            try { res.destroy(); } catch {}
          }
        },
        abort: why => {
          if (ended) return;
          finish();
          this.mux.send(FT.ABORT, id, { why });
          if (!res.headersSent) sendJson(res, 502, { error: why || 'Bad gateway.' });
          else try { res.destroy(); } catch {}
        },
        onTunnelLost: () => {
          if (ended) return;
          ended = true;
          if (stream.timer) { clearTimeout(stream.timer); stream.timer = null; }
          if (!res.headersSent) {
            sendOffline(req, res, this.publicHost);
          } else {
            try { res.destroy(); } catch {}
          }
        },
      };
      if (stream.timer.unref) stream.timer.unref();
      this.streams.set(id, stream);

      // Premature client disconnect (important: use res 'close' + !res.writableEnded,
      // NOT req 'close', because Node fires req 'close' as soon as a GET body ends).
      res.on('close', () => {
        if (ended || res.writableEnded) return;
        finish();
        this.mux.send(FT.ABORT, id, { why: 'visitor disconnected' });
      });

      this.mux.send(FT.REQ, id, {
        m: method,
        p: reqPath,
        h: cleanHeaders,
        b: hasBody,
        ip: visitorIp || 'unknown',
        host: this.publicHost,
        proto: 'https',
      });

      if (hasBody) {
        req.on('data', chunk => {
          if (ended) return;
          this.mux.send(FT.REQ_BODY, id, chunk);
          uploadAllowance -= chunk.length;
          if (uploadAllowance <= 0 || this.mux.waiting(id) > W.STREAM_HIGH_WATER) {
            req.pause();
          }
        });
        req.on('end', () => {
          if (!ended) this.mux.send(FT.REQ_END, id, null);
        });
        req.on('error', () => {
          if (!ended) {
            finish();
            this.mux.send(FT.ABORT, id, { why: 'visitor request stream error' });
          }
        });
      }
    }

    handleUpgrade(req, socket, head, visitorIp) {
      if (this.closed) return refuseUpgrade(socket, 503, 'Service Unavailable');
      const wsKey = req.headers['sec-websocket-key'];
      const wsVer = req.headers['sec-websocket-version'];
      if (!/websocket/i.test(String(req.headers.upgrade || '')) || !wsKey || wsVer !== '13') {
        return refuseUpgrade(socket, 400, 'Bad Request');
      }
      const reqPath = String(req.url || '/');
      if (!W.isSafeRequestPath(reqPath)) {
        return refuseUpgrade(socket, 400, 'Bad Request');
      }
      if (this.streams.size >= limits.maxConcurrentStreams) {
        return refuseUpgrade(socket, 503, 'Service Unavailable');
      }

      const id = this._allocStreamId();
      const protocols = String(req.headers['sec-websocket-protocol'] || '')
        .split(',').map(s => s.trim()).filter(x => /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(x));
      const cleanHeaders = W.sanitizeRawHeaders(req.rawHeaders, { stripIngress: true });
      cleanHeaders.push(['host', this.publicHost]);
      cleanHeaders.push(['x-forwarded-host', this.publicHost]);
      cleanHeaders.push(['x-forwarded-proto', 'https']);
      cleanHeaders.push(['x-forwarded-for', visitorIp || 'unknown']);

      socket.pause();
      let opened = false;
      let ended = false;
      let visitorConn = null;

      const finish = () => {
        if (ended) return;
        ended = true;
        this._dropStream(id);
      };

      const onEarlyClose = () => {
        if (opened || ended) return;
        finish();
        this.mux.send(FT.ABORT, id, { why: 'visitor closed before ws open' });
      };
      socket.once('close', onEarlyClose);
      socket.on('error', () => {});

      const stream = {
        kind: 'ws',
        timer: setTimeout(() => {
          if (ended || opened) return;
          finish();
          this.mux.send(FT.ABORT, id, { why: 'ws open timeout' });
          refuseUpgrade(socket, 504, 'Gateway Timeout');
        }, limits.wsOpenTimeoutMs),
        resumeInput: () => {
          if (!ended && opened && visitorConn && !visitorConn.closed && this.mux.waiting(id) < W.STREAM_LOW_WATER) {
            try { visitorConn.socket.resume(); } catch {}
          }
        },
        onWsReject: meta => {
          if (ended || opened) return;
          finish();
          socket.removeListener('close', onEarlyClose);
          const status = Number.isInteger(meta && meta.status) && meta.status >= 400 && meta.status <= 599 ? meta.status : 502;
          const text = String((meta && meta.text) || http.STATUS_CODES[status] || 'Forbidden').replace(/[\r\n]/g, ' ');
          refuseUpgrade(socket, status, text);
        },
        onWsOpened: meta => {
          if (ended || opened) return;
          opened = true;
          if (stream.timer) { clearTimeout(stream.timer); stream.timer = null; }
          socket.removeListener('close', onEarlyClose);
          if (socket.destroyed) {
            finish();
            this.mux.send(FT.WS_CLOSE, id, { code: 1001, reason: 'visitor gone' });
            return;
          }
          const selectedProto = String((meta && meta.protocol) || '').trim();
          const lines = [
            'HTTP/1.1 101 Switching Protocols',
            'Upgrade: websocket',
            'Connection: Upgrade',
            'Sec-WebSocket-Accept: ' + acceptKey(wsKey),
          ];
          if (selectedProto && /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(selectedProto)) {
            lines.push('Sec-WebSocket-Protocol: ' + selectedProto);
          }
          socket.write(lines.join('\r\n') + '\r\n\r\n');
          socket.setNoDelay(true);

          visitorConn = new WsConn(socket, { maxPayload: limits.maxWsPayload });
          visitorConn.on('message', (data, binary) => {
            if (ended) return;
            this.mux.send(binary ? FT.WS_BINARY : FT.WS_TEXT, id, data);
            if (this.mux.waiting(id) > W.STREAM_HIGH_WATER) {
              try { visitorConn.socket.pause(); } catch {}
            }
          });
          visitorConn.on('close', () => {
            if (ended) return;
            finish();
            this.mux.send(FT.WS_CLOSE, id, { code: 1000, reason: '' });
          });
          visitorConn.on('error', () => {});
          if (head && head.length) visitorConn._feed(head);
          socket.resume();
        },
        onWsMessage: (data, binary) => {
          if (ended || !visitorConn || visitorConn.closed) return;
          visitorConn.send(binary ? data : String(data));
        },
        onWsClose: (code, reason) => {
          if (ended) return;
          finish();
          if (visitorConn && !visitorConn.closed) {
            try { visitorConn.close(code || 1000, reason || ''); } catch {}
          } else if (!opened) {
            refuseUpgrade(socket, 502, 'Bad Gateway');
          }
        },
        onWsAbort: () => {
          if (ended) return;
          finish();
          if (visitorConn && !visitorConn.closed) {
            try { visitorConn.close(1011, 'upstream aborted'); } catch {}
          } else if (!opened) {
            refuseUpgrade(socket, 502, 'Bad Gateway');
          }
        },
        onTunnelLost: () => {
          if (ended) return;
          ended = true;
          if (stream.timer) { clearTimeout(stream.timer); stream.timer = null; }
          if (visitorConn && !visitorConn.closed) {
            try { visitorConn.close(1001, 'hub disconnected'); } catch {}
          } else if (!opened) {
            refuseUpgrade(socket, 503, 'Service Unavailable');
          }
        },
      };
      if (stream.timer.unref) stream.timer.unref();
      this.streams.set(id, stream);

      this.mux.send(FT.WS_OPEN, id, {
        p: reqPath,
        h: cleanHeaders,
        protocols,
      });
    }
  }

  function sendOffline(req, res, publicHost) {
    if (res.writableEnded) return;
    const u = parsePath(req.url);
    const accept = String((req.headers && req.headers.accept) || '');
    const wantsJson = (u && u.pathname.startsWith('/api/')) || (accept.includes('application/json') && !accept.includes('text/html'));
    if (wantsJson) {
      return sendJson(res, 503, {
        error: 'This Chattering Team Hub is currently offline.',
        code: 'HUB_OFFLINE',
      }, { 'Retry-After': '5' });
    }
    res.writeHead(503, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Retry-After': '5',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
      ...SECURITY_HEADERS,
    });
    res.end(req.method === 'HEAD' ? undefined : offlineHtmlPage(publicHost));
  }

  /* ---- HTTP request dispatcher ---- */

  async function handleControl(req, res, u) {
    const method = String(req.method || 'GET').toUpperCase();
    const pathname = u.pathname;
    const ip = addressOf(req);

    // Aggregate health endpoint only — never exposes slugs, IPs, or timestamps.
    if ((pathname === '/_team/healthz' || pathname === '/healthz') && (method === 'GET' || method === 'HEAD')) {
      const payload = JSON.stringify({ ok: true, activeTunnels: tunnels.size });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        ...SECURITY_HEADERS,
      });
      return res.end(method === 'HEAD' ? undefined : payload);
    }

    if (pathname === '/_team/tunnel') {
      return sendJson(res, 426, { error: 'WebSocket upgrade required.' }, { Upgrade: 'websocket' });
    }

    if (pathname === '/_team/register' && method === 'POST') {
      const rl = regLimiter.hit(ip);
      if (!rl.ok) {
        return sendJson(res, 429, { error: 'Too many registration requests. Try again later.', code: 'RATE_LIMITED' }, { 'Retry-After': String(rl.retryAfterSec) });
      }
      let body;
      try { body = await readJsonBody(req); }
      catch (err) { return sendJson(res, err.status || 400, { error: err.message }); }

      if (inviteCode) {
        const provided = String(body.inviteCode || '');
        if (!provided) {
          return sendJson(res, 403, { error: 'An invite code is required to register on this relay.', code: 'INVITE_REQUIRED' });
        }
        if (!W.timingSafeEqualStr(provided, inviteCode)) {
          return sendJson(res, 403, { error: 'Invalid invite code.', code: 'INVALID_INVITE' });
        }
      }

      const v = W.validateSlug(body.slug);
      if (!v.ok) {
        return sendJson(res, 400, { error: v.error, code: v.code });
      }
      if (slugs.has(v.slug)) {
        return sendJson(res, 409, { error: `${v.slug}.${baseDomain} is already claimed.`, code: 'SLUG_TAKEN' });
      }
      if (slugs.size >= limits.maxSlugs) {
        return sendJson(res, 503, { error: 'Relay capacity reached.', code: 'RELAY_FULL' });
      }

      // 256-bit cryptographically random tunnel credential, stored hash-only.
      const token = 'rft_' + crypto.randomBytes(32).toString('base64url');
      const tokenHash = W.sha256Hex(token);
      slugs.set(v.slug, { tokenHash, createdAt: new Date(now()).toISOString() });
      saveRegistry();

      return sendJson(res, 201, {
        ok: true,
        slug: v.slug,
        baseDomain,
        publicUrl: `https://${v.slug}.${baseDomain}`,
        token,
      });
    }

    if (pathname === '/_team/register' && method === 'DELETE') {
      const rl = authFailLimiter.check(ip);
      if (!rl.ok) {
        return sendJson(res, 429, { error: 'Too many failed attempts. Try again later.', code: 'RATE_LIMITED' }, { 'Retry-After': String(rl.retryAfterSec) });
      }
      let body = {};
      try { body = await readJsonBody(req); } catch {}
      const rawSlug = req.headers['x-team-slug'] || u.searchParams.get('slug') || body.slug || '';
      const token = parseBearer(req);
      const slug = verifySlugToken(rawSlug, token);
      if (!slug) {
        authFailLimiter.hit(ip);
        return sendJson(res, 401, { error: 'Invalid slug or tunnel token.', code: 'UNAUTHORIZED' });
      }
      authFailLimiter.clear(ip);

      const live = tunnels.get(slug);
      if (live) live.close(1000, 'slug released');
      slugs.delete(slug);
      saveRegistry();
      return sendJson(res, 200, { ok: true, released: true, slug });
    }

    return sendJson(res, 404, { error: 'Not found.' });
  }

  function onRequest(req, res) {
    Promise.resolve().then(async () => {
      const u = parsePath(req.url);
      if (!u) return sendJson(res, 400, { error: 'Bad request.' });
      const hostInfo = classifyHost(req.headers.host);
      if (hostInfo.kind === 'invalid') {
        return sendJson(res, 404, { error: 'Unknown team address.' });
      }
      if (hostInfo.kind === 'tenant') {
        const tunnel = tunnels.get(hostInfo.slug);
        if (!tunnel || tunnel.closed) return sendOffline(req, res, hostInfo.publicHost);
        return tunnel.handleHttp(req, res, addressOf(req));
      }
      return handleControl(req, res, u);
    }).catch(() => {
      try {
        if (!res.headersSent) sendJson(res, 500, { error: 'Internal relay error.' });
        else res.end();
      } catch {}
    });
  }

  /* ---- WebSocket upgrade dispatcher ---- */

  function onUpgrade(req, socket, head) {
    try {
      const u = parsePath(req.url);
      if (!u) return refuseUpgrade(socket, 400, 'Bad Request');
      const hostInfo = classifyHost(req.headers.host);
      if (hostInfo.kind === 'invalid') {
        return refuseUpgrade(socket, 404, 'Not Found');
      }
      if (hostInfo.kind === 'tenant') {
        const tunnel = tunnels.get(hostInfo.slug);
        if (!tunnel || tunnel.closed) return refuseUpgrade(socket, 503, 'Service Unavailable');
        return tunnel.handleUpgrade(req, socket, head, addressOf(req));
      }

      if (u.pathname !== '/_team/tunnel') {
        return refuseUpgrade(socket, 404, 'Not Found');
      }

      const ip = addressOf(req);
      const rl = authFailLimiter.check(ip);
      if (!rl.ok) return refuseUpgrade(socket, 429, 'Too Many Requests');

      const rawSlug = req.headers['x-team-slug'] || '';
      const token = parseBearer(req);
      const slug = verifySlugToken(rawSlug, token);
      if (!slug) {
        authFailLimiter.hit(ip);
        return refuseUpgrade(socket, 401, 'Unauthorized');
      }
      authFailLimiter.clear(ip);

      const conn = acceptWebSocket(req, socket, head, { maxPayload: limits.maxWsPayload });
      if (!conn) return;

      const prev = tunnels.get(slug);
      const session = new TunnelSession(slug, conn);
      // Install new session BEFORE closing old session so old's close handler never deletes new.
      tunnels.set(slug, session);
      if (prev && prev !== session) prev.replace();
      session.sendWelcome();
    } catch {
      try { socket.destroy(); } catch {}
    }
  }

  // Heartbeat & dead-tunnel sweeper
  const sweeper = setInterval(() => {
    const t = now();
    for (const session of [...tunnels.values()]) {
      if (t - session.alive > limits.idleMs) {
        try { session.conn.socket.destroy(); } catch {}
        session._teardown('idle timeout');
        continue;
      }
      session.ping();
    }
  }, limits.heartbeatMs);
  if (sweeper.unref) sweeper.unref();

  const server = http.createServer(onRequest);
  // Slowloris defense: bound HTTP header delivery without cutting off live SSE streams.
  server.headersTimeout = 15000;
  server.requestTimeout = 0;
  server.keepAliveTimeout = 60000;
  server.on('upgrade', onUpgrade);
  server.on('clientError', (_e, socket) => { try { socket.destroy(); } catch {} });

  function close() {
    clearInterval(sweeper);
    for (const session of [...tunnels.values()]) {
      session.close(1001, 'relay shutting down');
    }
    tunnels.clear();
    return new Promise(resolve => {
      try {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      } catch {
        resolve();
      }
    });
  }

  return {
    server,
    baseDomain,
    stateFile,
    slugs,
    tunnels,
    limits,
    close,
  };
}

if (require.main === module) {
  const relay = createTeamRelay();
  const port = Number(process.env.PORT || 8792);
  const host = process.env.HOST || '127.0.0.1';
  const shutdown = () => {
    relay.close().finally(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  relay.server.listen(port, host, () => {
    // Single startup line only; zero per-request logs.
    process.stdout.write(`rockfrog team relay on ${host}:${port} (*.${relay.baseDomain}${relay.stateFile ? ', state ' + relay.stateFile : ', memory-only'})\n`);
  });
}

module.exports = { createTeamRelay, DEFAULT_LIMITS, offlineHtmlPage };
