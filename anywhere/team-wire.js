'use strict';
// anywhere/team-wire.js — Zero-dependency wire protocol, stream multiplexer,
// slug validation, header sanitization, and RFC 6455 WebSocket client shared
// between the Rockfrog Team Relay (anywhere/team-relay.js) and the Hub-side
// tunnel client (anywhere/team-tunnel.js) (design/129).
//
// Pure protocol / network helpers only: zero external npm dependencies, zero
// filesystem touches, zero child processes.

const http = require('node:http');
const https = require('node:https');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const WS_OP = { CONT: 0, TEXT: 1, BINARY: 2, CLOSE: 8, PING: 9, PONG: 10 };

// Binary tunnel frame types: [type (1B)][streamId (4B BE)][payload]
// Stream 0 is reserved for control-plane JSON messages (welcome, ping, pong, drain, replaced).
const FT = {
  REQ: 1,        // relay -> hub  JSON { m, p, h, b, ip, host, proto }
  REQ_BODY: 2,   // relay -> hub  raw bytes
  REQ_END: 3,    // relay -> hub  empty
  RES: 4,        // hub -> relay  JSON { s, h }
  RES_BODY: 5,   // hub -> relay  raw bytes
  RES_END: 6,    // hub -> relay  empty
  ABORT: 7,      // either way    JSON { why, status? }
  WS_OPEN: 8,    // relay -> hub  JSON { p, h, protocols }
  WS_OPENED: 9,  // hub -> relay  JSON { protocol, h? }
  WS_REJECT: 10, // hub -> relay  JSON { status, text?, h? }
  WS_TEXT: 11,   // either way    UTF-8 bytes
  WS_BINARY: 12, // either way    raw bytes
  WS_CLOSE: 13,  // either way    JSON { code, reason }
  CREDIT: 14,    // either way    uint32 BE byte credit for streamId
  CTRL: 15,      // stream 0      JSON control frame
};

const FRAME_HEADER = 5;
const CHUNK_SIZE = 64 * 1024;
const STREAM_WINDOW = 1024 * 1024;       // 1 MiB per-stream flow-control window
const CREDIT_THRESHOLD = 128 * 1024;     // send CREDIT after 128 KiB consumed
const MUX_HIGH_WATER = 1024 * 1024;      // pause writing to WS socket above 1 MiB buffered
const STREAM_HIGH_WATER = 512 * 1024;    // pause local producer above 512 KiB queued
const STREAM_LOW_WATER = 256 * 1024;
const MAX_WS_PAYLOAD = 16 * 1024 * 1024; // 16 MiB max single WS message

const SLUG_RE = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;
const RESERVED_SLUGS = new Set([
  // Core infrastructure & prompt-required reserved names
  'www', 'api', 'auth', 'admin', 'status', 'mail', 'relay', 'docs', 'get', 'services',
  // Standard security, email, DNS, Chattering & Rockfrog reserved names
  'app', 'root', 'smtp', 'imap', 'pop', 'ftp', 'ns', 'ns1', 'ns2', 'dns',
  'site', 'sites', 'rockfrog', 'chattering', 'support', 'help', 'security',
  'abuse', 'postmaster', 'hostmaster', 'webmaster', 'login', 'signin', 'signup',
  'oauth', 'sso', 'account', 'accounts', 'billing', 'pay', 'blog', 'static',
  'cdn', 'assets', 'media', 'files', 'previews', 'preview', 'test', 'dev',
  'staging', 'prod', 'internal', 'health', 'healthz', 'metrics',
  'autoconfig', 'autodiscover', 'wpad', 'localhost', 'team', 'teams', 'cloud',
  'hub', 'proxy', 'tunnel', 'ws', 'wss', 'vpn', 'mx', 'spf', 'dkim', 'dmarc',
  'verify', 'console', 'dashboard', 'portal', 'gateway', 'edge', 'cdn1', 'cdn2',
]);

function validateSlug(raw) {
  const slug = String(raw == null ? '' : raw).trim().toLowerCase();
  if (!slug || !SLUG_RE.test(slug) || slug.startsWith('xn--')) {
    return {
      ok: false,
      code: 'INVALID_SLUG',
      error: 'Team slug must be 3–32 lowercase letters, digits, or hyphens, starting and ending with a letter or digit.',
    };
  }
  if (RESERVED_SLUGS.has(slug)) {
    return {
      ok: false,
      code: 'RESERVED_SLUG',
      error: `The address "${slug}" is reserved. Choose another team slug.`,
    };
  }
  return { ok: true, slug };
}

function maskToken(token) {
  const s = String(token || '');
  if (!s) return '';
  if (s.length <= 12) return 'rft_…';
  return s.slice(0, 8) + '…' + s.slice(-4);
}

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value || ''), 'utf8').digest('hex');
}

function timingSafeEqualStr(a, b) {
  const ha = crypto.createHash('sha256').update(String(a || ''), 'utf8').digest();
  const hb = crypto.createHash('sha256').update(String(b || ''), 'utf8').digest();
  return crypto.timingSafeEqual(ha, hb);
}

function timingSafeEqualHex(hexA, hexB) {
  const sa = typeof hexA === 'string' && /^[0-9a-f]{64}$/i.test(hexA) ? hexA : '0'.repeat(64);
  const sb = typeof hexB === 'string' && /^[0-9a-f]{64}$/i.test(hexB) ? hexB : 'f'.repeat(64);
  const valid = typeof hexA === 'string' && /^[0-9a-f]{64}$/i.test(hexA) && typeof hexB === 'string' && /^[0-9a-f]{64}$/i.test(hexB);
  const eq = crypto.timingSafeEqual(Buffer.from(sa, 'hex'), Buffer.from(sb, 'hex'));
  return valid && eq;
}

/* ---- binary tunnel frames ---- */

function toBuffer(payload) {
  if (payload == null) return Buffer.alloc(0);
  if (Buffer.isBuffer(payload)) return payload;
  if (payload instanceof Uint8Array) return Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
  if (payload instanceof ArrayBuffer) return Buffer.from(payload);
  if (ArrayBuffer.isView(payload)) return Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
  if (typeof payload === 'string') return Buffer.from(payload, 'utf8');
  return Buffer.from(JSON.stringify(payload), 'utf8');
}

function encodeFrame(type, streamId, payload) {
  const body = toBuffer(payload);
  const out = Buffer.allocUnsafe(FRAME_HEADER + body.length);
  out[0] = type & 0xff;
  out.writeUInt32BE(streamId >>> 0, 1);
  if (body.length) body.copy(out, FRAME_HEADER);
  return out;
}

function decodeFrame(raw) {
  const buf = toBuffer(raw);
  if (buf.length < FRAME_HEADER) throw new Error('short tunnel frame');
  return {
    type: buf[0],
    streamId: buf.readUInt32BE(1),
    payload: buf.subarray(FRAME_HEADER),
  };
}

function encodeU32(n) {
  const b = Buffer.allocUnsafe(4);
  b.writeUInt32BE(n >>> 0, 0);
  return b;
}

function decodeU32(buf) {
  const b = toBuffer(buf);
  return b.length >= 4 ? b.readUInt32BE(0) : 0;
}

function decodeJson(buf) {
  return JSON.parse(toBuffer(buf).toString('utf8'));
}

/* ---- HTTP header sanitization ---- */

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

// Headers stripped on public ingress before the relay stamps authoritative values
// so visitors cannot spoof forwarded identity, TLS state, or Tailscale headers.
const STRIP_INGRESS_HEADERS = new Set([
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-port',
  'x-real-ip',
  'x-chattering-console',
  'tailscale-user-login',
  'tailscale-user-name',
  'tailscale-user-profile-pic',
  'sec-websocket-key',
  'sec-websocket-version',
  'sec-websocket-extensions',
  'sec-websocket-accept',
]);

const SINGLETON_HEADERS = new Set([
  'host',
  'content-length',
  'content-type',
  'authorization',
  'user-agent',
  'origin',
  'referer',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'location',
]);

const VALID_HEADER_NAME_RE = /^[a-z0-9!#$%&'*+.^_`|~-]+$/;

function cleanHeaderValue(v) {
  return String(v == null ? '' : v).replace(/[\r\n\u0000]+/g, ' ').trim();
}

function connectionTokenSet(rawHeaders) {
  const extra = new Set();
  if (!Array.isArray(rawHeaders)) return extra;
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    if (String(rawHeaders[i] || '').toLowerCase() === 'connection') {
      for (const tok of String(rawHeaders[i + 1] || '').split(',')) {
        const t = tok.trim().toLowerCase();
        if (t) extra.add(t);
      }
    }
  }
  return extra;
}

function sanitizeRawHeaders(rawHeaders, { stripIngress = false, stripExtra = null } = {}) {
  const connDrop = connectionTokenSet(rawHeaders);
  const out = [];
  if (!Array.isArray(rawHeaders)) return out;
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const name = String(rawHeaders[i] || '').toLowerCase();
    if (!name || !VALID_HEADER_NAME_RE.test(name)) continue;
    if (HOP_BY_HOP_HEADERS.has(name) || connDrop.has(name)) continue;
    if (stripIngress && (STRIP_INGRESS_HEADERS.has(name) || name.startsWith('tailscale-') || name.startsWith('x-chattering-'))) continue;
    if (stripExtra && stripExtra.has(name)) continue;
    out.push([name, cleanHeaderValue(rawHeaders[i + 1])]);
  }
  return out;
}

function sanitizeHeaderEntries(entries, { stripIngress = false, stripExtra = null } = {}) {
  const raw = [];
  if (Array.isArray(entries)) {
    for (const pair of entries) {
      if (!Array.isArray(pair) || pair.length < 2) continue;
      raw.push(pair[0], pair[1]);
    }
  } else if (entries && typeof entries === 'object') {
    for (const [k, v] of Object.entries(entries)) {
      if (Array.isArray(v)) {
        for (const item of v) raw.push(k, item);
      } else if (v !== undefined && v !== null) {
        raw.push(k, v);
      }
    }
  }
  return sanitizeRawHeaders(raw, { stripIngress, stripExtra });
}

function pairsToHeaderObject(pairs) {
  const out = {};
  for (const pair of (Array.isArray(pairs) ? pairs : [])) {
    if (!Array.isArray(pair) || pair.length < 2) continue;
    const name = String(pair[0] || '').toLowerCase();
    if (!name || !VALID_HEADER_NAME_RE.test(name)) continue;
    const val = cleanHeaderValue(pair[1]);
    if (SINGLETON_HEADERS.has(name)) {
      out[name] = val;
    } else if (out[name] === undefined) {
      out[name] = name === 'set-cookie' ? [val] : val;
    } else if (Array.isArray(out[name])) {
      out[name].push(val);
    } else {
      out[name] = [out[name], val];
    }
  }
  return out;
}

function isSafeRequestPath(p) {
  if (typeof p !== 'string' || !p.startsWith('/') || p.startsWith('//')) return false;
  if (p.length > 16384) return false;
  if (/[\r\n\u0000]/.test(p)) return false;
  return true;
}

/* ---- Multiplexed round-robin frame scheduler over a single WebSocket ---- */

class StreamMux {
  constructor(conn, onFrame) {
    this.conn = conn;
    this.onFrame = onFrame;
    this.urgent = [];
    this.queues = new Map(); // streamId -> Buffer[]
    this.turns = [];         // active streamIds in round-robin order
    this.bytes = new Map();  // streamId -> queued payload bytes
    this.drainHooks = new Set();
    this.closed = false;
    this._waitingDrain = false;
    this._onDrainBound = () => {
      this._waitingDrain = false;
      this.pump();
    };
    if (conn && conn.on) {
      conn.on('message', (data, binary) => {
        if (!binary || this.closed) return;
        let f;
        try { f = decodeFrame(data); } catch { return; }
        try { this.onFrame(f.type, f.streamId, f.payload); } catch {}
      });
      conn.on('close', () => this.close());
    }
  }

  send(type, streamId, payload, { urgent = false } = {}) {
    if (this.closed || !this.conn || this.conn.closed) return false;
    const raw = toBuffer(payload);
    // Split large REQ_BODY / RES_BODY into CHUNK_SIZE frames so streams interleave fairly.
    if ((type === FT.REQ_BODY || type === FT.RES_BODY) && raw.length > CHUNK_SIZE) {
      for (let off = 0; off < raw.length; off += CHUNK_SIZE) {
        this._enqueue(streamId, encodeFrame(type, streamId, raw.subarray(off, off + CHUNK_SIZE)), Math.min(CHUNK_SIZE, raw.length - off), false);
      }
    } else {
      const highPriority = urgent || streamId === 0 || type === FT.CTRL || type === FT.CREDIT;
      this._enqueue(streamId, encodeFrame(type, streamId, raw), raw.length, highPriority);
    }
    this.pump();
    return true;
  }

  _enqueue(streamId, frameBuf, payloadLen, highPriority) {
    if (highPriority) {
      this.urgent.push(frameBuf);
      return;
    }
    let q = this.queues.get(streamId);
    if (!q) {
      q = [];
      this.queues.set(streamId, q);
    }
    if (!q.length) this.turns.push(streamId);
    q.push({ buf: frameBuf, len: payloadLen });
    this.bytes.set(streamId, (this.bytes.get(streamId) || 0) + payloadLen);
  }

  waiting(streamId) {
    return this.bytes.get(streamId) || 0;
  }

  drop(streamId) {
    this.queues.delete(streamId);
    this.bytes.delete(streamId);
    if (this.turns.length) this.turns = this.turns.filter(s => s !== streamId);
  }

  onDrain(fn) {
    this.drainHooks.add(fn);
    return () => this.drainHooks.delete(fn);
  }

  pump() {
    if (this.closed || !this.conn || this.conn.closed) return;
    const sock = this.conn.socket;
    let sent = false;
    try {
      while (!this.closed && !this.conn.closed) {
        if (sock && sock.writableLength >= MUX_HIGH_WATER) {
          if (!this._waitingDrain) {
            this._waitingDrain = true;
            sock.once('drain', this._onDrainBound);
          }
          break;
        }
        let buf = null;
        if (this.urgent.length) {
          buf = this.urgent.shift();
        } else if (this.turns.length) {
          const s = this.turns.shift();
          const q = this.queues.get(s);
          if (!q || !q.length) continue;
          const item = q.shift();
          buf = item.buf;
          const left = Math.max(0, (this.bytes.get(s) || 0) - item.len);
          if (q.length) {
            this.turns.push(s);
            this.bytes.set(s, left);
          } else {
            this.queues.delete(s);
            this.bytes.delete(s);
          }
        } else {
          break;
        }
        const ok = this.conn.send(buf);
        sent = true;
        if (ok === false && sock && sock.writableLength >= MUX_HIGH_WATER) {
          if (!this._waitingDrain) {
            this._waitingDrain = true;
            sock.once('drain', this._onDrainBound);
          }
          break;
        }
      }
    } catch {
      this.close();
      return;
    }
    if (sent || !this.turns.length) {
      for (const fn of [...this.drainHooks]) {
        try { fn(); } catch {}
      }
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.urgent = [];
    this.queues.clear();
    this.turns = [];
    this.bytes.clear();
    if (this.conn && this.conn.socket && this._waitingDrain) {
      try { this.conn.socket.removeListener('drain', this._onDrainBound); } catch {}
      this._waitingDrain = false;
    }
    this.drainHooks.clear();
  }
}

/* ---- Zero-dependency RFC 6455 WebSocket Client ---- */

function wsAcceptKey(key) {
  return crypto.createHash('sha1').update(String(key) + WS_GUID).digest('base64');
}

function encodeClientWsFrame(opcode, payload, fin = true) {
  const data = toBuffer(payload);
  const len = data.length;
  let headerLen = 2;
  if (len >= 126 && len < 65536) headerLen = 4;
  else if (len >= 65536) headerLen = 10;

  const out = Buffer.allocUnsafe(headerLen + 4 + len);
  out[0] = (fin ? 0x80 : 0) | (opcode & 0x0f);
  if (len < 126) {
    out[1] = 0x80 | len;
  } else if (len < 65536) {
    out[1] = 0x80 | 126;
    out.writeUInt16BE(len, 2);
  } else {
    out[1] = 0x80 | 127;
    out.writeBigUInt64BE(BigInt(len), 2);
  }
  const mask = crypto.randomBytes(4);
  mask.copy(out, headerLen);
  const payloadOff = headerLen + 4;
  for (let i = 0; i < len; i++) {
    out[payloadOff + i] = data[i] ^ mask[i & 3];
  }
  return out;
}

class WsClientConn extends EventEmitter {
  constructor(socket, { maxPayload = MAX_WS_PAYLOAD, protocol = '', responseHeaders = {}, head = null } = {}) {
    super();
    this.socket = socket;
    this.maxPayload = maxPayload;
    this.protocol = protocol;
    this.responseHeaders = responseHeaders;
    this.buf = Buffer.alloc(0);
    this.fragments = null;
    this.closed = false;
    this.closeSent = false;
    this._started = false;
    this._pendingHead = head && head.length ? Buffer.from(head) : null;

    // Pause socket until caller attaches listeners and calls start() (or attaches 'message').
    socket.pause();
    socket.on('data', chunk => this._feed(chunk));
    socket.on('close', () => this._finish());
    socket.on('end', () => this._finish());
    socket.on('error', e => {
      this.error = e;
      if (this.listenerCount('error')) this.emit('error', e);
      this._finish();
    });
    this.on('newListener', event => {
      if (event === 'message' && !this._started) {
        process.nextTick(() => this.start());
      }
    });
  }

  start() {
    if (this._started || this.closed) return;
    this._started = true;
    const h = this._pendingHead;
    this._pendingHead = null;
    if (h && h.length) this._feed(h);
    if (!this.closed && !this.socket.destroyed) this.socket.resume();
  }

  get readyState() {
    return this.closed ? 'closed' : 'open';
  }

  send(data) {
    if (this.closed || this.closeSent) return false;
    const isText = typeof data === 'string';
    const payload = isText ? Buffer.from(data, 'utf8') : toBuffer(data);
    return this.socket.write(encodeClientWsFrame(isText ? WS_OP.TEXT : WS_OP.BINARY, payload));
  }

  ping(payload = Buffer.alloc(0)) {
    if (!this.closed && !this.closeSent) {
      this.socket.write(encodeClientWsFrame(WS_OP.PING, toBuffer(payload).subarray(0, 125)));
    }
  }

  close(code = 1000, reason = '') {
    if (this.closed || this.closeSent) return;
    this.closeSent = true;
    const safeCode = (code === 1000 || (code >= 3000 && code <= 4999) || code === 1001 || code === 1008 || code === 1011) ? code : 1000;
    const r = Buffer.from(String(reason || '').slice(0, 120), 'utf8');
    const p = Buffer.allocUnsafe(2 + r.length);
    p.writeUInt16BE(safeCode, 0);
    r.copy(p, 2);
    try { this.socket.write(encodeClientWsFrame(WS_OP.CLOSE, p)); } catch {}
    const t = setTimeout(() => { try { this.socket.destroy(); } catch {} }, 2000);
    if (t.unref) t.unref();
  }

  _fail(code, why) {
    this.close(code, why);
    try { this.socket.destroy(); } catch {}
    this._finish();
  }

  _finish() {
    if (this.closed) return;
    this.closed = true;
    this.emit('close', this.closeCode || 1006, this.closeReason || '');
  }

  _feed(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      const b = this.buf;
      if (b.length < 2) return;
      const fin = (b[0] & 0x80) !== 0;
      const rsv = b[0] & 0x70;
      const opcode = b[0] & 0x0f;
      const masked = (b[1] & 0x80) !== 0;
      let len = b[1] & 0x7f;
      let off = 2;
      if (rsv) return this._fail(1002, 'reserved bits set');
      if (masked) return this._fail(1002, 'server frames must not be masked');
      if (len === 126) {
        if (b.length < 4) return;
        len = b.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (b.length < 10) return;
        const big = b.readBigUInt64BE(2);
        if (big > BigInt(this.maxPayload)) return this._fail(1009, 'frame too large');
        len = Number(big);
        off = 10;
      }
      if (len > this.maxPayload) return this._fail(1009, 'frame too large');
      if (b.length < off + len) return;
      const payload = Buffer.from(b.subarray(off, off + len));
      this.buf = b.subarray(off + len);

      if (opcode >= 8) {
        if (!fin || len > 125) return this._fail(1002, 'bad control frame');
        if (opcode === WS_OP.CLOSE) {
          const code = len >= 2 ? payload.readUInt16BE(0) : 1005;
          const reason = len > 2 ? payload.subarray(2).toString('utf8') : '';
          this.closeCode = code;
          this.closeReason = reason;
          if (!this.closeSent) {
            this.closeSent = true;
            try { this.socket.write(encodeClientWsFrame(WS_OP.CLOSE, payload.subarray(0, Math.min(len, 2)))); } catch {}
          }
          try { this.socket.end(); } catch {}
          this.emit('closing', code, reason);
          return this._finish();
        }
        if (opcode === WS_OP.PING) {
          if (!this.closeSent) {
            try { this.socket.write(encodeClientWsFrame(WS_OP.PONG, payload)); } catch {}
          }
          continue;
        }
        if (opcode === WS_OP.PONG) {
          this.emit('pong', payload);
          continue;
        }
        return this._fail(1002, 'unknown control opcode');
      }

      if (opcode === WS_OP.CONT) {
        if (!this.fragments) return this._fail(1002, 'continuation without start');
        this.fragments.parts.push(payload);
        this.fragments.size += len;
        if (this.fragments.size > this.maxPayload) return this._fail(1009, 'message too large');
        if (fin) {
          const m = this.fragments;
          this.fragments = null;
          this._deliver(m.opcode, Buffer.concat(m.parts));
        }
        continue;
      }
      if (opcode !== WS_OP.TEXT && opcode !== WS_OP.BINARY) return this._fail(1002, 'unknown opcode');
      if (this.fragments) return this._fail(1002, 'new message inside fragmented one');
      if (fin) this._deliver(opcode, payload);
      else this.fragments = { opcode, parts: [payload], size: len };
    }
  }

  _deliver(opcode, payload) {
    if (opcode === WS_OP.TEXT) {
      let text;
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(payload); }
      catch { return this._fail(1007, 'invalid utf-8'); }
      this.emit('message', text, false);
    } else {
      this.emit('message', payload, true);
    }
  }
}

function connectWebSocket(urlStr, opts = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(String(urlStr)); } catch (e) { return reject(new Error('Invalid WebSocket URL: ' + e.message)); }
    const isSecure = u.protocol === 'wss:' || u.protocol === 'https:';
    if (!isSecure && u.protocol !== 'ws:' && u.protocol !== 'http:') {
      return reject(new Error('Unsupported WebSocket protocol: ' + u.protocol));
    }

    const key = crypto.randomBytes(16).toString('base64');
    const hdrs = { ...(opts.headers || {}) };
    hdrs.Connection = 'Upgrade';
    hdrs.Upgrade = 'websocket';
    hdrs['Sec-WebSocket-Version'] = '13';
    hdrs['Sec-WebSocket-Key'] = key;
    if (Array.isArray(opts.protocols) && opts.protocols.length) {
      const cleanProtos = opts.protocols.map(String).filter(x => /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(x));
      if (cleanProtos.length) hdrs['Sec-WebSocket-Protocol'] = cleanProtos.join(', ');
    }

    const mod = isSecure ? https : http;
    const reqOpts = {
      hostname: u.hostname,
      port: u.port ? Number(u.port) : (isSecure ? 443 : 80),
      path: (u.pathname || '/') + (u.search || ''),
      method: 'GET',
      headers: hdrs,
      ...(isSecure && opts.tls ? opts.tls : {}),
    };

    let settled = false;
    const timeoutMs = opts.timeoutMs || 15000;
    const req = mod.request(reqOpts);
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { req.destroy(); } catch {}
      reject(Object.assign(new Error('WebSocket handshake timed out'), { code: 'ETIMEDOUT' }));
    }, timeoutMs);
    if (timer.unref) timer.unref();

    const finishErr = err => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };

    req.on('error', finishErr);

    req.on('response', res => {
      const chunks = [];
      let total = 0;
      res.on('data', c => {
        total += c.length;
        if (total <= 8192) chunks.push(c);
      });
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf8');
        finishErr(Object.assign(
          new Error(`WebSocket upgrade rejected (${res.statusCode} ${res.statusMessage || ''})`.trim()),
          { statusCode: res.statusCode, statusMessage: res.statusMessage || '', headers: res.headers, body }
        ));
      });
      res.on('error', finishErr);
    });

    req.on('upgrade', (res, socket, head) => {
      if (settled) {
        try { socket.destroy(); } catch {}
        return;
      }
      const accept = String(res.headers['sec-websocket-accept'] || '');
      if (accept !== wsAcceptKey(key)) {
        try { socket.destroy(); } catch {}
        return finishErr(new Error('Invalid Sec-WebSocket-Accept header'));
      }
      settled = true;
      clearTimeout(timer);
      socket.setNoDelay(true);
      const conn = new WsClientConn(socket, {
        maxPayload: opts.maxPayload || MAX_WS_PAYLOAD,
        protocol: String(res.headers['sec-websocket-protocol'] || ''),
        responseHeaders: res.headers,
        head,
      });
      resolve(conn);
    });

    req.end();
  });
}

function httpJsonRequest(urlStr, { method = 'GET', headers = {}, body = null, timeoutMs = 15000, maxResponseBytes = 64 * 1024, tls = null } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(String(urlStr)); } catch (e) { return reject(new Error('Invalid URL: ' + e.message)); }
    const isSecure = u.protocol === 'https:';
    if (!isSecure && u.protocol !== 'http:') {
      return reject(new Error('Unsupported protocol: ' + u.protocol));
    }
    const payload = body != null ? Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8') : null;
    const hdrs = { Accept: 'application/json', ...headers };
    if (payload) {
      if (!hdrs['Content-Type'] && !hdrs['content-type']) hdrs['Content-Type'] = 'application/json';
      hdrs['Content-Length'] = String(payload.length);
    }

    const mod = isSecure ? https : http;
    const req = mod.request({
      hostname: u.hostname,
      port: u.port ? Number(u.port) : (isSecure ? 443 : 80),
      path: (u.pathname || '/') + (u.search || ''),
      method,
      headers: hdrs,
      ...(isSecure && tls ? tls : {}),
    });

    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { req.destroy(); } catch {}
      reject(Object.assign(new Error('Request timed out'), { code: 'ETIMEDOUT' }));
    }, timeoutMs);
    if (timer.unref) timer.unref();

    const done = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };

    req.on('error', err => done(err));
    req.on('response', res => {
      const chunks = [];
      let total = 0;
      res.on('data', chunk => {
        total += chunk.length;
        if (total <= maxResponseBytes) chunks.push(chunk);
      });
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : {}; } catch {}
        done(null, { status: res.statusCode, headers: res.headers, text, json });
      });
      res.on('error', err => done(err));
    });

    if (payload) req.write(payload);
    req.end();
  });
}

module.exports = {
  FT,
  WS_OP,
  FRAME_HEADER,
  CHUNK_SIZE,
  STREAM_WINDOW,
  CREDIT_THRESHOLD,
  MUX_HIGH_WATER,
  STREAM_HIGH_WATER,
  STREAM_LOW_WATER,
  MAX_WS_PAYLOAD,
  SLUG_RE,
  RESERVED_SLUGS,
  HOP_BY_HOP_HEADERS,
  validateSlug,
  maskToken,
  sha256Hex,
  timingSafeEqualStr,
  timingSafeEqualHex,
  toBuffer,
  encodeFrame,
  decodeFrame,
  encodeU32,
  decodeU32,
  decodeJson,
  sanitizeRawHeaders,
  sanitizeHeaderEntries,
  pairsToHeaderObject,
  isSafeRequestPath,
  StreamMux,
  WsClientConn,
  connectWebSocket,
  httpJsonRequest,
  wsAcceptKey,
};
