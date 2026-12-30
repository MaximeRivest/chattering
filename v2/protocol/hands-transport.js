'use strict';
// Chattering v2 Transport-Agnostic Brain <-> Hands Wire Protocol (design/122).
//
// Pure module: ZERO `fs`, ZERO `child_process`, ZERO network imports.
// Formalizes the JSON-RPC + streaming event framing shared by:
//   - Local Node IPC (`v2/brain/hands-client.js` <-> `v2/hands/worker.js`)
//   - Outbound Networked Remote Hands (`v2/brain/remote-hands-client.js` <-> `v2/hands/remote-agent.js`)
//
// Also defines the canonical `executionTarget` contract shared across
// Wave 1 (Mission 4 cloud project environments & Mission 5 remote compute/laptop nodes):
//   - { kind: 'local' }
//   - { kind: 'project-env', envId?, workspaceId?, projectPath? }
//   - { kind: 'remote-node', nodeId, cwd? }

const HANDS_PROTOCOL_VERSION = 1;

// Framing, concurrency, and liveness limits (defense against runaway payloads or OOM).
const MAX_FRAME_BYTES = 16 * 1024 * 1024;       // 16 MiB max wire frame
const MAX_INFLIGHT_RPCS = 64;                   // max concurrent RPC requests per node
const MAX_CONCURRENT_RUNS = 16;                 // max concurrent agent runs per node
const MAX_OUTBOUND_BUFFER_BYTES = 8 * 1024 * 1024; // backpressure ceiling for streaming events
const HEARTBEAT_INTERVAL_MS = 15 * 1000;
const HEARTBEAT_TIMEOUT_MS = 45 * 1000;
const HELLO_TIMEOUT_MS = 10 * 1000;
const DEFAULT_RPC_TIMEOUT_MS = 45 * 1000;

// WebSocket close codes specific to Remote Hands (4000-4099 application range).
const WS_CLOSE = Object.freeze({
  NORMAL: 1000,
  GOING_AWAY: 1001,
  PROTOCOL_ERROR: 1002,
  TOO_LARGE: 1009,
  UNAUTHORIZED: 4001,
  HELLO_TIMEOUT: 4002,
  REVOKED: 4003,
  HEARTBEAT_TIMEOUT: 4004,
  BACKPRESSURE: 4008,
  SUPERSEDED: 4009,
});

// Close codes that indicate permanent auth failure (agent must NOT auto-reconnect).
const PERMANENT_CLOSE_CODES = new Set([WS_CLOSE.UNAUTHORIZED, WS_CLOSE.REVOKED]);

const MSG_TYPES = Object.freeze({
  HELLO: 'hello',
  HELLO_ACK: 'hello_ack',
  CAPABILITIES: 'capabilities',
  RPC_REQ: 'rpc_req',
  RPC_RES: 'rpc_res',
  RUN_EVENT: 'run_event',
  RUN_DONE: 'run_done',
  RUN_ERROR: 'run_error',
  RUN_ABORT: 'run_abort',
  PAUSE_STATE: 'pause_state',
  FLOW_CREDIT: 'flow_credit',
  PING: 'ping',
  PONG: 'pong',
  GOODBYE: 'goodbye',
});

const VALID_MSG_TYPES = new Set(Object.values(MSG_TYPES));

const EXECUTION_TARGET_KINDS = Object.freeze(['local', 'project-env', 'remote-node']);
const ACCESS_LEVEL_RANK = Object.freeze({ look: 0, ask: 1, full: 2 });
const VALID_ACCESS_LEVELS = new Set(['look', 'ask', 'full']);
const NODE_SCOPES = Object.freeze(['personal', 'team']);
const NODE_MODES = Object.freeze(['server', 'laptop']);

const SECRET_PATTERNS = [
  /\b(chn_[A-Za-z0-9_-]{8,})\b/g,
  /\b(chk_[A-Za-z0-9_-]{8,})\b/g,
  /\b(chwh_[A-Za-z0-9_-]{8,})\b/g,
  /\b(rnp_[A-Za-z0-9_-]{8,})\b/g,
  /(Bearer\s+)[A-Za-z0-9._~+/-]{12,}=*/gi,
];

function redactSecrets(input) {
  let out = String(input == null ? '' : input);
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, (match, p1) => {
      if (/^Bearer\s+/i.test(match)) return `${p1}[REDACTED]`;
      return `${String(p1 || match).slice(0, 8)}…[REDACTED]`;
    });
  }
  return out;
}

function cleanNodeId(raw) {
  const s = String(raw || '').trim();
  if (!s || s.length > 80) return '';
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(s)) return '';
  return s;
}

function cleanOptionalPath(raw) {
  if (raw == null) return '';
  const s = String(raw).trim();
  if (!s || s.includes('\0') || s.length > 4096) return '';
  return s;
}

// Canonical `executionTarget` normalizer shared between Mission 4 & Mission 5:
//   - { kind: 'local' }
//   - { kind: 'project-env', envId?, workspaceId?, projectPath? }
//   - { kind: 'remote-node', nodeId, cwd? }
function normalizeExecutionTarget(raw, { strict = true } = {}) {
  if (raw == null || raw === '' || raw === 'local') {
    return { kind: 'local' };
  }
  if (raw === 'project-env') {
    return { kind: 'project-env' };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    if (strict) throw Object.assign(new Error('executionTarget must be an object.'), { status: 400, code: 'INVALID_EXECUTION_TARGET' });
    return { kind: 'local' };
  }
  const kind = String(raw.kind || 'local').trim().toLowerCase();
  if (kind === 'local') {
    return { kind: 'local' };
  }
  if (kind === 'project-env') {
    const out = { kind: 'project-env' };
    if (raw.envId != null && String(raw.envId).trim()) out.envId = String(raw.envId).trim().slice(0, 128);
    if (raw.workspaceId != null && String(raw.workspaceId).trim()) out.workspaceId = String(raw.workspaceId).trim().slice(0, 128);
    if (raw.projectPath != null && String(raw.projectPath).trim()) {
      const p = cleanOptionalPath(raw.projectPath);
      if (p) out.projectPath = p;
    }
    return out;
  }
  if (kind === 'remote-node') {
    const nodeId = cleanNodeId(raw.nodeId);
    if (!nodeId) {
      if (strict) {
        throw Object.assign(
          new Error('executionTarget with kind "remote-node" requires a valid nodeId.'),
          { status: 400, code: 'INVALID_EXECUTION_TARGET' }
        );
      }
      return { kind: 'local' };
    }
    const cwd = cleanOptionalPath(raw.cwd);
    return cwd ? { kind: 'remote-node', nodeId, cwd } : { kind: 'remote-node', nodeId };
  }
  if (strict) {
    throw Object.assign(
      new Error(`Unsupported executionTarget.kind "${kind}". Expected local, project-env, or remote-node.`),
      { status: 400, code: 'INVALID_EXECUTION_TARGET' }
    );
  }
  return { kind: 'local' };
}

function isRemoteExecutionTarget(target) {
  return Boolean(target && typeof target === 'object' && target.kind === 'remote-node' && cleanNodeId(target.nodeId));
}

function executionTargetKey(target) {
  const norm = normalizeExecutionTarget(target, { strict: false });
  if (norm.kind === 'remote-node') return `remote-node:${norm.nodeId}`;
  if (norm.kind === 'project-env') return `project-env:${norm.envId || norm.workspaceId || norm.projectPath || 'default'}`;
  return 'local';
}

function normalizeAccessLevel(raw, fallback = 'full') {
  const s = String(raw || '').trim().toLowerCase();
  if (VALID_ACCESS_LEVELS.has(s)) return s;
  return fallback;
}

function clampAccessMode(requested, maxAllowed) {
  const req = normalizeAccessLevel(requested, 'full');
  const max = normalizeAccessLevel(maxAllowed, 'full');
  return ACCESS_LEVEL_RANK[req] <= ACCESS_LEVEL_RANK[max] ? req : max;
}

function accessModeExceeds(requested, maxAllowed) {
  const req = normalizeAccessLevel(requested, 'full');
  const max = normalizeAccessLevel(maxAllowed, 'full');
  return ACCESS_LEVEL_RANK[req] > ACCESS_LEVEL_RANK[max];
}

function serializeError(err) {
  const rawMessage = (err && typeof err === 'object' && err.message) ? String(err.message) : String(err || 'Unknown error');
  return {
    message: redactSecrets(rawMessage).slice(0, 4000),
    code: (err && typeof err === 'object' && err.code) ? String(err.code).slice(0, 80) : null,
    status: (err && typeof err === 'object' && Number.isInteger(err.status) && err.status >= 100 && err.status <= 599)
      ? err.status
      : 500,
  };
}

function deserializeError(obj, fallbackMessage = 'Hands operation failed') {
  const e = obj && typeof obj === 'object' ? obj : {};
  return Object.assign(
    new Error(redactSecrets(e.message || fallbackMessage)),
    {
      code: e.code || null,
      status: Number.isInteger(e.status) ? e.status : 500,
    }
  );
}

function hasUnsafeKey(val, depth = 0) {
  if (!val || typeof val !== 'object') return false;
  if (depth > 32) return true;
  if (Array.isArray(val)) {
    for (let i = 0; i < val.length; i++) {
      if (hasUnsafeKey(val[i], depth + 1)) return true;
    }
    return false;
  }
  if (
    Object.prototype.hasOwnProperty.call(val, '__proto__')
    || Object.prototype.hasOwnProperty.call(val, 'constructor')
    || Object.prototype.hasOwnProperty.call(val, 'prototype')
  ) {
    return true;
  }
  for (const k of Object.keys(val)) {
    if (hasUnsafeKey(val[k], depth + 1)) return true;
  }
  return false;
}

function encodeFrame(msg, { maxBytes = MAX_FRAME_BYTES } = {}) {
  if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string' || !VALID_MSG_TYPES.has(msg.type)) {
    throw Object.assign(new Error(`Invalid Hands wire frame type: ${msg && msg.type}`), { code: 'INVALID_FRAME', status: 400 });
  }
  const framed = msg.v === undefined ? { v: HANDS_PROTOCOL_VERSION, ...msg } : msg;
  const text = JSON.stringify(framed);
  const byteLen = Buffer.byteLength(text, 'utf8');
  if (byteLen > maxBytes) {
    throw Object.assign(
      new Error(`Hands wire frame exceeds limit (${byteLen} > ${maxBytes} bytes).`),
      { code: 'FRAME_TOO_LARGE', status: 413 }
    );
  }
  return text;
}

function decodeFrame(raw, { maxBytes = MAX_FRAME_BYTES } = {}) {
  const str = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw == null ? '' : raw);
  const byteLen = Buffer.byteLength(str, 'utf8');
  if (byteLen > maxBytes) {
    throw Object.assign(
      new Error(`Hands wire frame exceeds limit (${byteLen} > ${maxBytes} bytes).`),
      { code: 'FRAME_TOO_LARGE', status: 413 }
    );
  }
  let msg;
  try {
    msg = JSON.parse(str);
  } catch {
    throw Object.assign(new Error('Malformed JSON in Hands wire frame.'), { code: 'INVALID_FRAME', status: 400 });
  }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || hasUnsafeKey(msg)) {
    throw Object.assign(new Error('Invalid Hands wire frame object.'), { code: 'INVALID_FRAME', status: 400 });
  }
  if (typeof msg.type !== 'string' || !VALID_MSG_TYPES.has(msg.type)) {
    throw Object.assign(new Error(`Unknown Hands wire frame type: ${String(msg.type)}`), { code: 'UNKNOWN_FRAME_TYPE', status: 400 });
  }
  if (msg.v != null && msg.v !== HANDS_PROTOCOL_VERSION) {
    throw Object.assign(
      new Error(`Unsupported Hands wire protocol version: ${msg.v}`),
      { code: 'UNSUPPORTED_PROTOCOL', status: 400 }
    );
  }
  return msg;
}

// Translate between `v2/hands/worker.js` Node IPC messages and canonical wire frames.
function ipcToWire(msg) {
  if (!msg || typeof msg !== 'object') return null;
  if (msg.type === 'run_event') {
    return { v: HANDS_PROTOCOL_VERSION, type: MSG_TYPES.RUN_EVENT, runId: msg.runId, event: msg.event };
  }
  if (msg.type === 'run_done') {
    return { v: HANDS_PROTOCOL_VERSION, type: MSG_TYPES.RUN_DONE, runId: msg.runId, outcome: msg.outcome };
  }
  if (msg.type === 'run_error') {
    return { v: HANDS_PROTOCOL_VERSION, type: MSG_TYPES.RUN_ERROR, runId: msg.runId, error: serializeError(msg.error) };
  }
  if (msg.id != null) {
    return msg.ok
      ? { v: HANDS_PROTOCOL_VERSION, type: MSG_TYPES.RPC_RES, id: msg.id, ok: true, result: msg.result }
      : { v: HANDS_PROTOCOL_VERSION, type: MSG_TYPES.RPC_RES, id: msg.id, ok: false, error: serializeError(msg.error) };
  }
  return null;
}

function wireToIpc(frame) {
  if (!frame || typeof frame !== 'object') return null;
  if (frame.type === MSG_TYPES.RPC_REQ) {
    return { id: frame.id, op: frame.op, args: Array.isArray(frame.args) ? frame.args : [] };
  }
  if (frame.type === MSG_TYPES.RUN_ABORT) {
    return { id: null, op: 'runAbort', args: [frame.runId] };
  }
  return null;
}

// Transport-agnostic RPC + streaming-run session used by Brain-side clients
// (and testable directly over in-memory mock transports with zero sockets).
class HandsRpcSession {
  constructor({
    maxFrameBytes = MAX_FRAME_BYTES,
    maxInflightRpcs = MAX_INFLIGHT_RPCS,
    maxConcurrentRuns = MAX_CONCURRENT_RUNS,
    heartbeatIntervalMs = HEARTBEAT_INTERVAL_MS,
    heartbeatTimeoutMs = HEARTBEAT_TIMEOUT_MS,
    onFrame = null,
    onDisconnect = null,
  } = {}) {
    this.maxFrameBytes = maxFrameBytes;
    this.maxInflightRpcs = maxInflightRpcs;
    this.maxConcurrentRuns = maxConcurrentRuns;
    this.heartbeatIntervalMs = heartbeatIntervalMs;
    this.heartbeatTimeoutMs = heartbeatTimeoutMs;
    this.onFrame = onFrame;
    this.onDisconnect = onDisconnect;

    this.transport = null; // { send(str), close(code, reason), isOpen(), bufferedAmount?() }
    this.nextId = 1;
    this.pending = new Map();       // reqId -> { op, resolve, reject, timer }
    this.runListeners = new Map();  // runId -> { onEvent, onDone, onError }
    this.lastActivityAt = 0;
    this.lastPongAt = 0;
    this.rttMs = null;
    this._pingTimer = null;
    this._pingSeq = 0;
    this._lastPingSentAt = 0;
  }

  get isOpen() {
    return Boolean(this.transport && this.transport.isOpen());
  }

  get activeRunsCount() {
    return this.runListeners.size;
  }

  attach(transport) {
    if (this.transport && this.transport !== transport) {
      this.detach(WS_CLOSE.SUPERSEDED, 'Superseded by a newer connection');
    }
    this.transport = transport;
    const now = Date.now();
    this.lastActivityAt = now;
    this.lastPongAt = now;
    this._startHeartbeat();
  }

  _startHeartbeat() {
    this._stopHeartbeat();
    if (!this.heartbeatIntervalMs || this.heartbeatIntervalMs <= 0) return;
    this._pingTimer = setInterval(() => {
      if (!this.isOpen) {
        this._stopHeartbeat();
        return;
      }
      const now = Date.now();
      if (this.heartbeatTimeoutMs > 0 && now - this.lastActivityAt > this.heartbeatTimeoutMs) {
        this.detach(WS_CLOSE.HEARTBEAT_TIMEOUT, 'Remote node heartbeat timed out');
        return;
      }
      this._pingSeq++;
      this._lastPingSentAt = now;
      try {
        this.sendFrame({ type: MSG_TYPES.PING, ts: now, seq: this._pingSeq });
      } catch {}
    }, this.heartbeatIntervalMs);
    if (this._pingTimer.unref) this._pingTimer.unref();
  }

  _stopHeartbeat() {
    if (this._pingTimer) {
      clearInterval(this._pingTimer);
      this._pingTimer = null;
    }
  }

  sendFrame(msg) {
    if (!this.isOpen) {
      throw Object.assign(new Error('Remote Hands node is offline.'), { code: 'REMOTE_NODE_OFFLINE', status: 503 });
    }
    if (typeof this.transport.bufferedAmount === 'function' && this.transport.bufferedAmount() > MAX_OUTBOUND_BUFFER_BYTES) {
      throw Object.assign(new Error('Remote Hands transport backpressure exceeded.'), { code: 'TRANSPORT_BACKPRESSURE', status: 503 });
    }
    const wire = encodeFrame(msg, { maxBytes: this.maxFrameBytes });
    const ok = this.transport.send(wire);
    if (ok === false) {
      throw Object.assign(new Error('Failed to write frame to Remote Hands transport.'), { code: 'REMOTE_NODE_DISCONNECTED', status: 503 });
    }
    return true;
  }

  handleRawMessage(raw) {
    this.lastActivityAt = Date.now();
    let msg;
    try {
      msg = decodeFrame(raw, { maxBytes: this.maxFrameBytes });
    } catch (err) {
      const code = err && err.code === 'FRAME_TOO_LARGE' ? WS_CLOSE.TOO_LARGE : WS_CLOSE.PROTOCOL_ERROR;
      this.detach(code, (err && err.message) || 'Protocol error');
      return;
    }

    if (msg.type === MSG_TYPES.PING) {
      try { this.sendFrame({ type: MSG_TYPES.PONG, ts: msg.ts || Date.now(), seq: msg.seq }); } catch {}
      return;
    }
    if (msg.type === MSG_TYPES.PONG) {
      const now = Date.now();
      this.lastPongAt = now;
      if (typeof msg.ts === 'number' && Number.isFinite(msg.ts)) {
        this.rttMs = Math.max(0, now - msg.ts);
      } else if (this._lastPingSentAt) {
        this.rttMs = Math.max(0, now - this._lastPingSentAt);
      }
      return;
    }
    if (msg.type === MSG_TYPES.RUN_EVENT) {
      const l = this.runListeners.get(msg.runId);
      if (l && l.onEvent) {
        try { l.onEvent(msg.event); } catch {}
      }
      return;
    }
    if (msg.type === MSG_TYPES.RUN_DONE) {
      const l = this.runListeners.get(msg.runId);
      this.runListeners.delete(msg.runId);
      if (l && l.onDone) {
        try { l.onDone(msg.outcome); } catch {}
      }
      return;
    }
    if (msg.type === MSG_TYPES.RUN_ERROR) {
      const l = this.runListeners.get(msg.runId);
      this.runListeners.delete(msg.runId);
      const err = deserializeError(msg.error, 'Remote run failed');
      if (l && l.onError) {
        try { l.onError(err); } catch {}
      }
      return;
    }
    if (msg.type === MSG_TYPES.RPC_RES) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.ok) p.resolve(msg.result);
      else p.reject(deserializeError(msg.error, `Remote Hands op "${p.op}" failed`));
      return;
    }
    if (msg.type === MSG_TYPES.GOODBYE) {
      this.detach(msg.code || WS_CLOSE.NORMAL, msg.reason || 'Remote node disconnected');
      return;
    }
    if (typeof this.onFrame === 'function') {
      try { this.onFrame(msg); } catch {}
    }
  }

  call(op, args = [], timeoutMs = DEFAULT_RPC_TIMEOUT_MS, { caller = null } = {}) {
    if (!this.isOpen) {
      return Promise.reject(Object.assign(new Error('Remote Hands node is offline.'), { code: 'REMOTE_NODE_OFFLINE', status: 503 }));
    }
    if (this.pending.size >= this.maxInflightRpcs) {
      return Promise.reject(Object.assign(new Error('Remote Hands node has too many in-flight RPCs.'), { code: 'TOO_MANY_INFLIGHT_RPCS', status: 429 }));
    }
    const id = this.nextId++;
    const effectiveTimeout = Math.max(500, Number(timeoutMs) || DEFAULT_RPC_TIMEOUT_MS);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Object.assign(
          new Error(`Remote Hands op "${op}" timed out after ${effectiveTimeout}ms`),
          { code: 'REMOTE_RPC_TIMEOUT', status: 504 }
        ));
      }, effectiveTimeout);
      if (timer.unref) timer.unref();
      this.pending.set(id, { op, resolve, reject, timer });
      try {
        this.sendFrame({
          type: MSG_TYPES.RPC_REQ,
          id,
          op,
          args: Array.isArray(args) ? args : [args],
          timeoutMs: effectiveTimeout,
          ...(caller ? { caller } : {}),
        });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  async startRun(spec, handlers, { timeoutMs = 20000, caller = null } = {}) {
    if (!this.isOpen) {
      throw Object.assign(new Error('Remote Hands node is offline.'), { code: 'REMOTE_NODE_OFFLINE', status: 503 });
    }
    if (this.runListeners.size >= this.maxConcurrentRuns) {
      throw Object.assign(new Error('Remote Hands node concurrent run limit reached.'), { code: 'TOO_MANY_CONCURRENT_RUNS', status: 429 });
    }
    this.runListeners.set(spec.runId, handlers);
    try {
      return await this.call('runStart', [spec], timeoutMs, { caller });
    } catch (err) {
      this.runListeners.delete(spec.runId);
      throw err;
    }
  }

  abortRun(runId, reason = 'user') {
    if (this.isOpen) {
      try { this.sendFrame({ type: MSG_TYPES.RUN_ABORT, runId, reason }); } catch {}
      return this.call('runAbort', [runId], 10000).catch(() => ({ ok: false }));
    }
    return Promise.resolve({ ok: false });
  }

  detach(code = WS_CLOSE.GOING_AWAY, reason = 'Remote node disconnected') {
    this._stopHeartbeat();
    const prev = this.transport;
    this.transport = null;
    if (prev) {
      try { prev.close(code, reason); } catch {}
    }
    const errCode = code === WS_CLOSE.REVOKED ? 'NODE_REVOKED' : 'REMOTE_NODE_DISCONNECTED';
    const why = Object.assign(
      new Error(reason || 'Remote Hands node disconnected.'),
      { code: errCode, status: code === WS_CLOSE.REVOKED ? 403 : 503 }
    );
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(why);
    }
    this.pending.clear();
    for (const [runId, l] of [...this.runListeners.entries()]) {
      this.runListeners.delete(runId);
      if (l && l.onError) {
        try { l.onError(why); } catch {}
      }
    }
    if (typeof this.onDisconnect === 'function') {
      try { this.onDisconnect({ code, reason }); } catch {}
    }
  }
}

module.exports = {
  HANDS_PROTOCOL_VERSION,
  MAX_FRAME_BYTES,
  MAX_INFLIGHT_RPCS,
  MAX_CONCURRENT_RUNS,
  MAX_OUTBOUND_BUFFER_BYTES,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_TIMEOUT_MS,
  HELLO_TIMEOUT_MS,
  DEFAULT_RPC_TIMEOUT_MS,
  WS_CLOSE,
  PERMANENT_CLOSE_CODES,
  MSG_TYPES,
  VALID_MSG_TYPES,
  EXECUTION_TARGET_KINDS,
  ACCESS_LEVEL_RANK,
  VALID_ACCESS_LEVELS,
  NODE_SCOPES,
  NODE_MODES,
  redactSecrets,
  cleanNodeId,
  cleanOptionalPath,
  normalizeExecutionTarget,
  isRemoteExecutionTarget,
  executionTargetKey,
  normalizeAccessLevel,
  clampAccessMode,
  accessModeExceeds,
  serializeError,
  deserializeError,
  encodeFrame,
  decodeFrame,
  ipcToWire,
  wireToIpc,
  HandsRpcSession,
};
