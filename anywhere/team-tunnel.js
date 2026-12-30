'use strict';
// anywhere/team-tunnel.js — Hub-side outbound encrypted tunnel client for
// Rockfrog Team Relay (*.rockfrog.team, design/129).
//
// Connects outbound over wss://<relayHost>/_team/tunnel (or ws:// on loopback
// for local dev/tests) using the hub's stored 256-bit `rft_...` credential in
// `DATA_DIR/team-relay.json` (0600, hub-owned). Multiplexes HTTP, unbuffered
// SSE (/api/events), and WebSocket upgrades (/api/v2/ws, /api/collab/*) to the
// local Chattering Hub on loopback with backpressure, heartbeat monitoring,
// exponential backoff + jitter reconnect, and graceful shutdown drain.
//
// Zero external npm dependencies (Node.js built-ins + ./team-wire.js only).

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const W = require('./team-wire.js');
const { FT } = W;

const DEFAULT_TEAM_RELAY_URL = 'https://relay.rockfrog.team';
const STATE_FILENAME = 'team-relay.json';

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

function normalizeRelayUrl(raw, fallback = DEFAULT_TEAM_RELAY_URL) {
  const s = String(raw == null || raw === '' ? fallback : raw).trim();
  let u;
  try { u = new URL(s); } catch {
    throw Object.assign(new Error('Relay URL must be a valid https:// URL.'), { status: 400, code: 'INVALID_RELAY_URL' });
  }
  if (u.username || u.password) {
    throw Object.assign(new Error('Relay URL must not include embedded credentials.'), { status: 400, code: 'INVALID_RELAY_URL' });
  }
  if (u.protocol === 'https:') {
    return u.origin + u.pathname.replace(/\/+$/, '');
  }
  if (u.protocol === 'http:' && isLoopbackHost(u.hostname)) {
    return u.origin + u.pathname.replace(/\/+$/, '');
  }
  throw Object.assign(new Error('Relay URL must use https:// (http:// is allowed only on loopback for local testing).'), { status: 400, code: 'INVALID_RELAY_URL' });
}

function tunnelWsUrlOf(relayUrl) {
  return String(relayUrl).replace(/\/+$/, '').replace(/^https:/, 'wss:').replace(/^http:/, 'ws:') + '/_team/tunnel';
}

function createTeamTunnel(opts = {}) {
  const {
    dataDir,
    localTarget, // () => { host, port }
    defaultRelayUrl = DEFAULT_TEAM_RELAY_URL,
    heartbeatMs: optHeartbeatMs = 25000,
    reconnectBaseMs = 1000,
    reconnectMaxMs = 60000,
    tls = null,
    onChange = () => {},
    log = () => {},
  } = opts;

  if (!dataDir) throw new Error('createTeamTunnel requires dataDir');
  if (typeof localTarget !== 'function') throw new Error('createTeamTunnel requires localTarget()');

  const stateFile = path.join(String(dataDir), STATE_FILENAME);

  // hub-own: reads hub-owned DATA_DIR/team-relay.json tunnel registration and credential
  function loadState() {
    try {
      const raw = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      if (!raw || typeof raw !== 'object') return emptyState();
      return {
        v: 1,
        relayUrl: typeof raw.relayUrl === 'string' ? raw.relayUrl : '',
        baseDomain: typeof raw.baseDomain === 'string' ? raw.baseDomain : '',
        slug: typeof raw.slug === 'string' ? raw.slug : '',
        publicUrl: typeof raw.publicUrl === 'string' ? raw.publicUrl : '',
        token: typeof raw.token === 'string' ? raw.token : '',
        enabled: Boolean(raw.enabled),
        claimedAt: typeof raw.claimedAt === 'string' ? raw.claimedAt : null,
      };
    } catch {
      return emptyState();
    }
  }

  // hub-own: writes hub-owned DATA_DIR/team-relay.json atomically with strict 0600 permissions
  function saveState(next) {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
    const tmp = `${stateFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
    if (process.platform !== 'win32') {
      try { fs.chmodSync(tmp, 0o600); } catch {}
    }
    fs.renameSync(tmp, stateFile);
  }

  // hub-own: deletes hub-owned DATA_DIR/team-relay.json when a team slug is released
  function deleteStateFile() {
    try { fs.unlinkSync(stateFile); } catch {}
  }

  function emptyState() {
    return {
      v: 1,
      relayUrl: '',
      baseDomain: '',
      slug: '',
      publicUrl: '',
      token: '',
      enabled: false,
      claimedAt: null,
    };
  }

  let state = loadState();
  let tunnelState = 'disconnected'; // 'disconnected' | 'connecting' | 'connected' | 'reconnecting'
  let conn = null;
  let mux = null;
  let streams = new Map(); // streamId -> local http or ws stream
  let retry = 0;
  let retryTimer = null;
  let beatTimer = null;
  let lastHeard = 0;
  let lastError = '';
  let connectedAt = null;
  let stopped = false;
  let connectAttemptId = 0;
  let activeHeartbeatMs = optHeartbeatMs;
  const connectWaiters = new Set();

  function notifyChange() {
    try { onChange(status()); } catch {}
  }

  function resolveConnectWaiters(err = null) {
    for (const w of [...connectWaiters]) {
      connectWaiters.delete(w);
      w(err);
    }
  }

  function status() {
    const configured = Boolean(state.slug && state.token && state.relayUrl);
    return {
      state: tunnelState,
      configured,
      enabled: Boolean(state.enabled && configured),
      slug: state.slug || '',
      baseDomain: state.baseDomain || '',
      publicUrl: state.publicUrl || '',
      relayUrl: state.relayUrl || defaultRelayUrl,
      defaultRelayUrl,
      tokenHint: W.maskToken(state.token),
      claimedAt: state.claimedAt || null,
      connectedAt,
      activeStreams: streams.size,
      reconnectAttempts: retry,
      lastError: lastError || '',
    };
  }

  function clearTimers() {
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    if (beatTimer) { clearInterval(beatTimer); beatTimer = null; }
  }

  function abortAllStreams() {
    for (const s of [...streams.values()]) {
      try { s.abort(); } catch {}
    }
    streams.clear();
  }

  function tearDownConnection({ sendDrain = false, closeCode = 1000, closeReason = 'closing' } = {}) {
    if (beatTimer) { clearInterval(beatTimer); beatTimer = null; }
    const activeConn = conn;
    const activeMux = mux;
    conn = null;
    mux = null;
    connectedAt = null;
    if (sendDrain && activeMux && !activeMux.closed) {
      try { activeMux.send(FT.CTRL, 0, { t: 'drain', why: closeReason }, { urgent: true }); } catch {}
    }
    abortAllStreams();
    if (activeMux) { try { activeMux.close(); } catch {} }
    if (activeConn && !activeConn.closed) { try { activeConn.close(closeCode, closeReason); } catch {} }
  }

  function scheduleReconnect(why) {
    if (stopped || !state.enabled || !state.slug || !state.token || !state.relayUrl) {
      tunnelState = 'disconnected';
      notifyChange();
      resolveConnectWaiters();
      return;
    }
    lastError = why || 'Connection lost';
    tunnelState = 'reconnecting';
    notifyChange();
    resolveConnectWaiters();

    const base = Math.min(reconnectMaxMs, reconnectBaseMs * (2 ** Math.min(retry, 6)));
    retry++;
    const jittered = Math.max(50, Math.round(base * (0.7 + Math.random() * 0.6)));
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (!stopped && state.enabled) _openTunnel();
    }, jittered);
    if (retryTimer.unref) retryTimer.unref();
  }

  function startHeartbeat(activeConn, activeMux, intervalMs) {
    if (beatTimer) clearInterval(beatTimer);
    lastHeard = Date.now();
    beatTimer = setInterval(() => {
      if (conn !== activeConn || activeConn.closed) {
        clearInterval(beatTimer);
        beatTimer = null;
        return;
      }
      if (Date.now() - lastHeard > intervalMs * 2.5) {
        tearDownConnection({ closeCode: 1001, closeReason: 'heartbeat timeout' });
        scheduleReconnect('Relay stopped answering heartbeats');
        return;
      }
      try { activeConn.ping(); } catch {}
      activeMux.send(FT.CTRL, 0, { t: 'ping', n: Date.now() }, { urgent: true });
    }, intervalMs);
    if (beatTimer.unref) beatTimer.unref();
  }

  /* ---- Local Hub HTTP / SSE / WS Forwarding ---- */

  function onTunnelFrame(activeMux, type, id, payload) {
    lastHeard = Date.now();
    if (id === 0) {
      if (type !== FT.CTRL) return;
      let m;
      try { m = W.decodeJson(payload); } catch { return; }
      if (!m || typeof m !== 'object') return;
      if (m.t === 'welcome') {
        retry = 0;
        lastError = '';
        tunnelState = 'connected';
        connectedAt = new Date().toISOString();
        if (typeof m.publicUrl === 'string' && m.publicUrl) state.publicUrl = m.publicUrl;
        if (typeof m.baseDomain === 'string' && m.baseDomain) state.baseDomain = m.baseDomain;
        if (Number.isFinite(m.heartbeatMs) && m.heartbeatMs >= 1000 && optHeartbeatMs >= 5000) {
          activeHeartbeatMs = Math.min(60000, Math.max(5000, Number(m.heartbeatMs)));
          if (conn) startHeartbeat(conn, activeMux, activeHeartbeatMs);
        }
        notifyChange();
        resolveConnectWaiters();
      } else if (m.t === 'ping') {
        activeMux.send(FT.CTRL, 0, { t: 'pong', n: m.n }, { urgent: true });
      } else if (m.t === 'pong') {
        lastHeard = Date.now();
      } else if (m.t === 'replaced') {
        // Another instance with the same token replaced this tunnel; back off gently.
        lastError = m.why || 'Tunnel replaced by another connection';
      }
      return;
    }

    if (type === FT.REQ) {
      let reqMeta;
      try { reqMeta = W.decodeJson(payload); } catch { return activeMux.send(FT.ABORT, id, { why: 'malformed request', status: 400 }); }
      return startLocalHttp(activeMux, id, reqMeta);
    }

    if (type === FT.WS_OPEN) {
      let wsMeta;
      try { wsMeta = W.decodeJson(payload); } catch { return activeMux.send(FT.WS_REJECT, id, { status: 400, text: 'Bad Request' }); }
      return startLocalWs(activeMux, id, wsMeta);
    }

    const s = streams.get(id);
    if (!s) return;
    if (type === FT.REQ_BODY) {
      if (s.writeBody) s.writeBody(payload);
    } else if (type === FT.REQ_END) {
      if (s.endBody) s.endBody();
    } else if (type === FT.CREDIT) {
      if (s.onCredit) s.onCredit(W.decodeU32(payload));
    } else if (type === FT.ABORT) {
      streams.delete(id);
      activeMux.drop(id);
      s.abort();
    } else if (type === FT.WS_TEXT) {
      if (s.sendText) s.sendText(payload.toString('utf8'));
    } else if (type === FT.WS_BINARY) {
      if (s.sendBinary) s.sendBinary(payload);
    } else if (type === FT.WS_CLOSE) {
      streams.delete(id);
      activeMux.drop(id);
      let code = 1000, reason = '';
      try {
        const m = W.decodeJson(payload);
        if (m && Number.isInteger(m.code)) code = m.code;
        if (m && typeof m.reason === 'string') reason = m.reason;
      } catch {}
      if (s.close) s.close(code, reason);
      else s.abort();
    }
  }

  function buildForwardHeaders(rawPairs, reqMeta) {
    const publicHost = String((reqMeta && reqMeta.host) || (state.slug && state.baseDomain ? `${state.slug}.${state.baseDomain}` : '')).trim();
    const cleaned = W.sanitizeHeaderEntries(rawPairs);
    const hdrObj = W.pairsToHeaderObject(cleaned);
    if (publicHost) {
      hdrObj.host = publicHost;
      hdrObj['x-forwarded-host'] = publicHost;
    }
    hdrObj['x-forwarded-proto'] = 'https';
    // Always ensure X-Forwarded-For is set so local Hub NEVER classifies
    // tunnelled internet requests as local console requests.
    if (!hdrObj['x-forwarded-for']) {
      hdrObj['x-forwarded-for'] = String((reqMeta && reqMeta.ip) || 'team-relay');
    }
    return hdrObj;
  }

  function startLocalHttp(activeMux, id, reqMeta) {
    const reqPath = String((reqMeta && reqMeta.p) || '/');
    if (!W.isSafeRequestPath(reqPath)) {
      return activeMux.send(FT.ABORT, id, { why: 'bad path', status: 400 });
    }
    const method = String((reqMeta && reqMeta.m) || 'GET').toUpperCase();
    if (!/^[A-Z]{2,16}$/.test(method)) {
      return activeMux.send(FT.ABORT, id, { why: 'bad method', status: 400 });
    }

    const target = localTarget();
    const headers = buildForwardHeaders(reqMeta && reqMeta.h, reqMeta);
    const hasBody = Boolean(reqMeta && reqMeta.b);

    let localReq = null;
    let localRes = null;
    let ended = false;
    let resAllowance = W.STREAM_WINDOW;
    let reqOwedCredit = 0;
    let reqDrainPending = 0;
    let waitingReqDrain = false;

    const finish = () => {
      if (ended) return;
      ended = true;
      streams.delete(id);
      activeMux.drop(id);
    };

    const flushReqCredit = () => {
      if (ended || activeMux.closed) return;
      if (reqOwedCredit >= W.CREDIT_THRESHOLD) {
        const n = reqOwedCredit;
        reqOwedCredit = 0;
        activeMux.send(FT.CREDIT, id, W.encodeU32(n), { urgent: true });
      }
    };

    const s = {
      writeBody: chunk => {
        if (ended || !localReq || localReq.destroyed) return;
        const ok = localReq.write(chunk);
        if (ok) {
          reqOwedCredit += chunk.length;
          flushReqCredit();
        } else {
          reqDrainPending += chunk.length;
          if (!waitingReqDrain) {
            waitingReqDrain = true;
            localReq.once('drain', () => {
              waitingReqDrain = false;
              reqOwedCredit += reqDrainPending;
              reqDrainPending = 0;
              flushReqCredit();
            });
          }
        }
      },
      endBody: () => {
        if (!ended && localReq && !localReq.writableEnded) {
          try { localReq.end(); } catch {}
        }
      },
      onCredit: n => {
        resAllowance += n;
        s.resumeRes();
      },
      resumeRes: () => {
        if (!ended && localRes && localRes.isPaused && localRes.isPaused() && resAllowance > 0 && activeMux.waiting(id) < W.STREAM_LOW_WATER) {
          localRes.resume();
        }
      },
      abort: () => {
        ended = true;
        try { localReq && localReq.destroy(); } catch {}
        try { localRes && localRes.destroy(); } catch {}
      },
    };
    streams.set(id, s);

    localReq = http.request({
      host: target.host,
      port: target.port,
      method,
      path: reqPath,
      headers,
    });

    localReq.on('error', err => {
      if (ended) return;
      finish();
      activeMux.send(FT.ABORT, id, { why: 'Local hub unreachable: ' + (err && err.message || 'error'), status: 502 });
    });

    localReq.on('response', res => {
      if (ended) {
        try { res.destroy(); } catch {}
        return;
      }
      localRes = res;
      const resPairs = W.sanitizeRawHeaders(res.rawHeaders);
      activeMux.send(FT.RES, id, { s: res.statusCode, h: resPairs });

      res.on('data', chunk => {
        if (ended) return;
        activeMux.send(FT.RES_BODY, id, chunk);
        resAllowance -= chunk.length;
        if (resAllowance <= 0 || activeMux.waiting(id) > W.STREAM_HIGH_WATER) {
          res.pause();
        }
      });
      res.on('end', () => {
        if (ended) return;
        finish();
        activeMux.send(FT.RES_END, id, null);
      });
      res.on('error', err => {
        if (ended) return;
        finish();
        activeMux.send(FT.ABORT, id, { why: (err && err.message) || 'local response error', status: 502 });
      });
    });

    if (!hasBody) localReq.end();
  }

  function startLocalWs(activeMux, id, wsMeta) {
    const reqPath = String((wsMeta && wsMeta.p) || '/');
    if (!W.isSafeRequestPath(reqPath)) {
      return activeMux.send(FT.WS_REJECT, id, { status: 400, text: 'Bad Request' });
    }
    const target = localTarget();
    const headers = buildForwardHeaders(wsMeta && wsMeta.h, wsMeta);
    const protocols = Array.isArray(wsMeta && wsMeta.protocols) ? wsMeta.protocols : [];

    let localWs = null;
    let ended = false;
    const pendingOut = [];

    const s = {
      sendText: text => {
        if (ended) return;
        if (localWs && !localWs.closed) localWs.send(String(text));
        else if (pendingOut.length < 64) pendingOut.push(String(text));
      },
      sendBinary: buf => {
        if (ended) return;
        const b = Buffer.from(buf);
        if (localWs && !localWs.closed) localWs.send(b);
        else if (pendingOut.length < 64) pendingOut.push(b);
      },
      resumeRes: () => {
        if (!ended && localWs && !localWs.closed && activeMux.waiting(id) < W.STREAM_LOW_WATER) {
          try { localWs.socket.resume(); } catch {}
        }
      },
      close: (code, reason) => {
        ended = true;
        if (localWs && !localWs.closed) {
          try { localWs.close(code || 1000, reason || ''); } catch {}
        }
      },
      abort: () => {
        ended = true;
        if (localWs && !localWs.closed) {
          try { localWs.close(1001, 'tunnel closed'); } catch {}
        }
      },
    };
    streams.set(id, s);

    W.connectWebSocket(`ws://${target.host}:${target.port}${reqPath}`, {
      headers,
      protocols,
      timeoutMs: 12000,
    }).then(wsConn => {
      if (ended || activeMux.closed) {
        try { wsConn.close(1001, 'aborted'); } catch {}
        return;
      }
      localWs = wsConn;
      wsConn.on('message', (data, binary) => {
        if (ended) return;
        activeMux.send(binary ? FT.WS_BINARY : FT.WS_TEXT, id, data);
        if (activeMux.waiting(id) > W.STREAM_HIGH_WATER) {
          try { wsConn.socket.pause(); } catch {}
        }
      });
      wsConn.on('close', (code, reason) => {
        if (ended) return;
        ended = true;
        streams.delete(id);
        activeMux.drop(id);
        activeMux.send(FT.WS_CLOSE, id, { code: code === 1005 || code === 1006 ? 1000 : code, reason: reason || '' });
      });
      wsConn.on('error', () => {});

      activeMux.send(FT.WS_OPENED, id, { protocol: wsConn.protocol || '' });
      for (const item of pendingOut.splice(0)) {
        wsConn.send(item);
      }
      wsConn.start();
    }).catch(err => {
      if (ended) return;
      ended = true;
      streams.delete(id);
      activeMux.drop(id);
      const status = Number.isInteger(err && err.statusCode) ? err.statusCode : 502;
      const text = (err && err.statusMessage) || (status === 401 ? 'Unauthorized' : status === 403 ? 'Forbidden' : 'Bad Gateway');
      activeMux.send(FT.WS_REJECT, id, { status, text });
    });
  }

  /* ---- Outbound Tunnel Connection Lifecycle ---- */

  function _openTunnel() {
    if (stopped || !state.enabled || !state.slug || !state.token || !state.relayUrl) return;
    if (conn && !conn.closed) return;

    const myAttempt = ++connectAttemptId;
    if (tunnelState !== 'reconnecting') tunnelState = 'connecting';
    notifyChange();

    const wsUrl = tunnelWsUrlOf(state.relayUrl);
    W.connectWebSocket(wsUrl, {
      headers: {
        Authorization: 'Bearer ' + state.token,
        'X-Team-Slug': state.slug,
      },
      timeoutMs: 15000,
      tls,
    }).then(wsConn => {
      if (stopped || myAttempt !== connectAttemptId || !state.enabled) {
        try { wsConn.close(1000, 'stale attempt'); } catch {}
        return;
      }
      conn = wsConn;
      mux = new W.StreamMux(wsConn, (type, id, payload) => onTunnelFrame(mux, type, id, payload));
      mux.onDrain(() => {
        for (const s of streams.values()) {
          if (s.resumeRes) s.resumeRes();
        }
      });

      wsConn.on('pong', () => { lastHeard = Date.now(); });
      wsConn.on('close', () => {
        if (conn !== wsConn) return;
        tearDownConnection();
        if (stopped || !state.enabled) {
          tunnelState = 'disconnected';
          notifyChange();
          resolveConnectWaiters();
          return;
        }
        scheduleReconnect(lastError || 'Relay connection closed');
      });
      wsConn.on('error', () => {});

      activeHeartbeatMs = optHeartbeatMs;
      startHeartbeat(wsConn, mux, activeHeartbeatMs);
      wsConn.start();
    }).catch(err => {
      if (stopped || myAttempt !== connectAttemptId || !state.enabled) return;
      const sc = err && err.statusCode;
      if (sc === 401 || sc === 403) {
        // Credential revoked or slug deleted on relay: stop tight retry loops.
        lastError = `Relay rejected tunnel credential (${sc}). Release and re-claim a team address.`;
        tunnelState = 'disconnected';
        state.enabled = false;
        saveState(state);
        notifyChange();
        resolveConnectWaiters(Object.assign(new Error(lastError), { status: sc, code: 'TUNNEL_UNAUTHORIZED' }));
        return;
      }
      const msg = (err && err.message) || 'Could not reach relay';
      log('[team-relay] connect failed: ' + msg);
      scheduleReconnect(msg);
    });
  }

  function waitUntilSettled(waitMs = 3000) {
    if (tunnelState === 'connected') return Promise.resolve(status());
    return new Promise((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        connectWaiters.delete(onDone);
        resolve(status());
      }, waitMs);
      if (timer.unref) timer.unref();
      const onDone = err => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(status());
      };
      connectWaiters.add(onDone);
    });
  }

  async function claimSlug({ relayUrl, slug, inviteCode } = {}) {
    const cleanRelayUrl = normalizeRelayUrl(relayUrl, defaultRelayUrl);
    const v = W.validateSlug(slug);
    if (!v.ok) {
      throw Object.assign(new Error(v.error), { status: 400, code: v.code });
    }

    const body = { slug: v.slug };
    if (inviteCode != null && String(inviteCode).trim() !== '') {
      body.inviteCode = String(inviteCode).trim();
    }

    let res;
    try {
      res = await W.httpJsonRequest(`${cleanRelayUrl}/_team/register`, {
        method: 'POST',
        body,
        timeoutMs: 15000,
        tls,
      });
    } catch (err) {
      throw Object.assign(new Error('Could not reach team relay: ' + ((err && err.message) || 'network error')), {
        status: 502,
        code: 'RELAY_UNREACHABLE',
      });
    }

    if (res.status < 200 || res.status >= 300 || !res.json || !res.json.token) {
      const errMsg = (res.json && res.json.error) || `Relay registration failed (HTTP ${res.status}).`;
      const errCode = (res.json && res.json.code) || 'REGISTER_FAILED';
      throw Object.assign(new Error(errMsg), { status: res.status || 502, code: errCode });
    }

    // Disconnect any previous tunnel cleanly before adopting the new claim.
    clearTimers();
    tearDownConnection({ sendDrain: true, closeCode: 1000, closeReason: 'switching slug' });

    const claimedSlug = String(res.json.slug || v.slug);
    const baseDomain = String(res.json.baseDomain || 'rockfrog.team');
    const publicUrl = String(res.json.publicUrl || `https://${claimedSlug}.${baseDomain}`);
    const token = String(res.json.token);

    state = {
      v: 1,
      relayUrl: cleanRelayUrl,
      baseDomain,
      slug: claimedSlug,
      publicUrl,
      token,
      enabled: true,
      claimedAt: new Date().toISOString(),
    };
    saveState(state);
    stopped = false;
    retry = 0;
    lastError = '';

    await connect({ waitMs: 3000 });
    return status();
  }

  async function connect({ waitMs = 3000 } = {}) {
    if (!state.slug || !state.token || !state.relayUrl) {
      throw Object.assign(new Error('No team address is claimed yet.'), { status: 400, code: 'NOT_CLAIMED' });
    }
    stopped = false;
    retry = 0;
    lastError = '';
    if (!state.enabled) {
      state.enabled = true;
      saveState(state);
    }
    clearTimers();
    if (conn && !conn.closed && tunnelState === 'connected') {
      return status();
    }
    const waiter = waitMs > 0 ? waitUntilSettled(waitMs) : null;
    _openTunnel();
    if (waiter) await waiter;
    return status();
  }

  async function disconnect({ persist = true } = {}) {
    clearTimers();
    connectAttemptId++;
    if (persist && state.enabled) {
      state.enabled = false;
      saveState(state);
    }
    tearDownConnection({ sendDrain: true, closeCode: 1000, closeReason: 'disconnected by admin' });
    tunnelState = 'disconnected';
    lastError = '';
    retry = 0;
    notifyChange();
    resolveConnectWaiters();
    return status();
  }

  async function releaseSlug({ force = false } = {}) {
    const prevSlug = state.slug;
    const prevRelayUrl = state.relayUrl;
    const prevToken = state.token;

    await disconnect({ persist: false });

    if (prevSlug && prevToken && prevRelayUrl) {
      try {
        const res = await W.httpJsonRequest(`${prevRelayUrl}/_team/register`, {
          method: 'DELETE',
          headers: {
            Authorization: 'Bearer ' + prevToken,
            'X-Team-Slug': prevSlug,
          },
          timeoutMs: 12000,
          tls,
        });
        // 200 = released; 401/404 = already released or unknown on relay.
        if (res.status !== 200 && res.status !== 401 && res.status !== 404 && !force) {
          throw Object.assign(
            new Error((res.json && res.json.error) || `Relay refused release (HTTP ${res.status}).`),
            { status: res.status || 502, code: (res.json && res.json.code) || 'RELEASE_FAILED' }
          );
        }
      } catch (err) {
        if (!force) {
          throw Object.assign(
            new Error('Could not release slug on relay: ' + ((err && err.message) || 'network error')),
            { status: (err && err.status) || 502, code: (err && err.code) || 'RELEASE_FAILED' }
          );
        }
      }
    }

    state = emptyState();
    deleteStateFile();
    tunnelState = 'disconnected';
    lastError = '';
    retry = 0;
    notifyChange();
    return { ok: true, released: true, slug: prevSlug, relay: status() };
  }

  function autoStart() {
    if (stopped) return;
    if (state.enabled && state.slug && state.token && state.relayUrl) {
      _openTunnel();
    }
  }

  function stop() {
    stopped = true;
    clearTimers();
    connectAttemptId++;
    tearDownConnection({ sendDrain: true, closeCode: 1001, closeReason: 'hub shutting down' });
    tunnelState = 'disconnected';
    resolveConnectWaiters();
  }

  return {
    claimSlug,
    connect,
    disconnect,
    releaseSlug,
    status,
    autoStart,
    stop,
    stateFile,
  };
}

module.exports = {
  createTeamTunnel,
  DEFAULT_TEAM_RELAY_URL,
  normalizeRelayUrl,
  tunnelWsUrlOf,
};
