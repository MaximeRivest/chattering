'use strict';
// Hub-side RemoteHandsClient — implements the exact same interface as local
// `HandsClient` (`start`, `call`, `startRun`, `abortRun`, `respondApproval`,
// `steerRun`, `close`) over an authenticated outbound WebSocket connection
// from a remote GPU server or employee laptop companion (design/122).
//
// Zero `fs` or `child_process` touches (100% disk-ratchet clean).

const {
  HANDS_PROTOCOL_VERSION,
  MAX_FRAME_BYTES,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_TIMEOUT_MS,
  DEFAULT_RPC_TIMEOUT_MS,
  WS_CLOSE,
  MSG_TYPES,
  HandsRpcSession,
} = require('../protocol/hands-transport.js');

const PAUSE_BLOCKED_OPS = new Set([
  'runStart',
  'filesWrite',
  'rawTerminalCommand',
  'goalWorktreeCreate',
  'goalWorktreeSnapshot',
  'goalWorktreeApply',
  'goalWorktreeCleanup',
  'goalVerifyCommand',
  'cgWorktreeCreate',
  'cgWorktreeSnapshot',
  'cgWorktreeMerge',
  'cgWorktreeApply',
  'cgWorktreePrune',
  'cgRunVerifier',
  'cgSpillContextFile',
]);

// Strip Hub-local credentials/ports before forwarding any run spec to a remote node.
// A shared team GPU server or teammate's laptop must NEVER receive the Hub's
// install token or localhost callback credentials.
function sanitizeRunSpecForRemote(spec) {
  if (!spec || typeof spec !== 'object') return spec;
  const {
    chatteringToken: _omitTok,
    chatteringPort: _omitPort,
    ...safe
  } = spec;
  return safe;
}

class RemoteHandsClient {
  constructor({
    nodeId,
    nodeName = '',
    hubPaused = false,
    maxFrameBytes = MAX_FRAME_BYTES,
    heartbeatIntervalMs = HEARTBEAT_INTERVAL_MS,
    heartbeatTimeoutMs = HEARTBEAT_TIMEOUT_MS,
    onCapabilities = null,
    onAgentPauseChange = null,
    onStateChange = null,
  }) {
    this.nodeId = String(nodeId);
    this.nodeName = String(nodeName || nodeId);
    this.isRemote = true;
    this.hubPaused = Boolean(hubPaused);
    this.agentPaused = false;
    this.connectedAt = null;
    this.lastDisconnectedAt = null;
    this.lastDisconnectReason = null;
    this.closing = false;
    this.revoked = false;

    this._onCapabilities = onCapabilities;
    this._onAgentPauseChange = onAgentPauseChange;
    this._onStateChange = onStateChange;
    this._ws = null;

    this.session = new HandsRpcSession({
      maxFrameBytes,
      heartbeatIntervalMs,
      heartbeatTimeoutMs,
      onFrame: msg => this._handleSessionFrame(msg),
      onDisconnect: info => {
        this._ws = null;
        this.lastDisconnectedAt = new Date().toISOString();
        this.lastDisconnectReason = (info && info.reason) || 'Disconnected';
        this._emitState();
      },
    });
  }

  get isOnline() {
    return !this.closing && !this.revoked && this.session.isOpen;
  }

  get isPaused() {
    return Boolean(this.hubPaused || this.agentPaused);
  }

  get status() {
    if (!this.isOnline) return 'offline';
    if (this.isPaused) return 'paused';
    return 'online';
  }

  get rttMs() {
    return this.session.rttMs;
  }

  get activeRunsCount() {
    return this.session.activeRunsCount;
  }

  _emitState() {
    if (typeof this._onStateChange === 'function') {
      try {
        this._onStateChange({
          nodeId: this.nodeId,
          status: this.status,
          online: this.isOnline,
          hubPaused: this.hubPaused,
          agentPaused: this.agentPaused,
          paused: this.isPaused,
          rttMs: this.rttMs,
          activeRunsCount: this.activeRunsCount,
        });
      } catch {}
    }
  }

  _handleSessionFrame(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === MSG_TYPES.CAPABILITIES) {
      if (msg.policy && typeof msg.policy.paused === 'boolean') {
        const prev = this.agentPaused;
        this.agentPaused = msg.policy.paused;
        if (prev !== this.agentPaused && typeof this._onAgentPauseChange === 'function') {
          try { this._onAgentPauseChange(this.agentPaused, 'agent'); } catch {}
        }
      }
      if (typeof this._onCapabilities === 'function') {
        try { this._onCapabilities(msg); } catch {}
      }
      this._emitState();
      return;
    }
    if (msg.type === MSG_TYPES.PAUSE_STATE) {
      const nextPaused = Boolean(msg.paused);
      if (nextPaused !== this.agentPaused) {
        this.agentPaused = nextPaused;
        if (typeof this._onAgentPauseChange === 'function') {
          try { this._onAgentPauseChange(this.agentPaused, msg.source || 'local'); } catch {}
        }
        this._emitState();
      }
    }
  }

  attachWebSocket(ws, helloMsg = null, { ackPayload = null } = {}) {
    if (this.revoked || this.closing) {
      try { ws.close(WS_CLOSE.REVOKED, 'Node revoked'); } catch {}
      return false;
    }
    // Supersede any existing live connection cleanly (e.g., laptop woke on new Wi-Fi).
    if (this._ws && this._ws !== ws) {
      this.session.detach(WS_CLOSE.SUPERSEDED, 'Superseded by new connection');
    }
    this._ws = ws;
    this.connectedAt = new Date().toISOString();
    this.lastDisconnectReason = null;
    if (helloMsg && helloMsg.policy && typeof helloMsg.policy.paused === 'boolean') {
      this.agentPaused = helloMsg.policy.paused;
    } else {
      this.agentPaused = false;
    }

    const transport = {
      send: frameStr => ws.send(frameStr),
      close: (code, reason) => {
        try { ws.close(code || WS_CLOSE.NORMAL, reason || ''); } catch {}
        if (code === WS_CLOSE.REVOKED || code === WS_CLOSE.HEARTBEAT_TIMEOUT) {
          try { if (ws.socket) ws.socket.destroy(); } catch {}
        }
      },
      isOpen: () => ws.readyState === 'open',
      bufferedAmount: () => (ws.socket && typeof ws.socket.writableLength === 'number' ? ws.socket.writableLength : 0),
    };

    this.session.attach(transport);

    ws.on('message', raw => {
      if (this._ws !== ws) return;
      this.session.handleRawMessage(raw);
    });
    ws.on('close', () => {
      if (this._ws !== ws) return;
      this.session.detach(WS_CLOSE.GOING_AWAY, `Remote node "${this.nodeName}" disconnected.`);
    });
    ws.on('error', err => {
      if (this._ws !== ws) return;
      this.session.detach(WS_CLOSE.GOING_AWAY, `Remote node "${this.nodeName}" connection error: ${(err && err.message) || 'socket error'}`);
    });

    if (ackPayload) {
      try {
        this.session.sendFrame({
          v: HANDS_PROTOCOL_VERSION,
          type: MSG_TYPES.HELLO_ACK,
          ...ackPayload,
        });
      } catch {}
    }

    this._emitState();
    return true;
  }

  setHubPaused(paused, { reason = '', abortActive = false } = {}) {
    this.hubPaused = Boolean(paused);
    if (this.isOnline) {
      try {
        this.session.sendFrame({
          type: MSG_TYPES.PAUSE_STATE,
          paused: this.hubPaused,
          reason: String(reason || ''),
          source: 'hub',
          updatedAt: new Date().toISOString(),
        });
      } catch {}
      if (this.hubPaused && abortActive) {
        for (const runId of [...this.session.runListeners.keys()]) {
          this.abortRun(runId, 'paused').catch(() => {});
        }
      }
    }
    this._emitState();
  }

  // ---- Standard HandsClient interface ----

  async start() {
    if (this.revoked) {
      throw Object.assign(new Error(`Remote node "${this.nodeName}" has been revoked.`), { code: 'NODE_REVOKED', status: 403 });
    }
    if (!this.isOnline) {
      throw Object.assign(
        new Error(`Remote node "${this.nodeName}" is offline. Make sure the node agent is running and connected.`),
        { code: 'REMOTE_NODE_OFFLINE', status: 503 }
      );
    }
    return { nodeId: this.nodeId, remote: true };
  }

  async call(op, args = [], timeoutMs = DEFAULT_RPC_TIMEOUT_MS, opts = {}) {
    await this.start();
    if (this.isPaused && PAUSE_BLOCKED_OPS.has(op)) {
      throw Object.assign(
        new Error(`Remote node "${this.nodeName}" is paused and not accepting new work.`),
        { code: 'NODE_PAUSED', status: 409 }
      );
    }
    return this.session.call(op, args, timeoutMs, opts);
  }

  async startRun(spec, handlers, opts = {}) {
    await this.start();
    if (this.isPaused) {
      throw Object.assign(
        new Error(`Remote node "${this.nodeName}" is paused and not accepting new runs.`),
        { code: 'NODE_PAUSED', status: 409 }
      );
    }
    const safeSpec = sanitizeRunSpecForRemote(spec);
    return this.session.startRun(safeSpec, handlers, { timeoutMs: 25000, ...opts });
  }

  abortRun(runId, reason = 'user') {
    return this.session.abortRun(runId, reason);
  }

  respondApproval(runId, nativeRequestId, choiceId, extra = {}) {
    return this.session.call('runRespondApproval', [runId, nativeRequestId, choiceId, extra], 10000);
  }

  steerRun(runId, promptText, images = []) {
    return this.session.call('runSteer', [runId, promptText, images], 12000).catch(() => ({ ok: false }));
  }

  revokeAndClose(reason = 'Node revoked') {
    this.revoked = true;
    this.closing = true;
    if (this.isOnline) {
      for (const runId of [...this.session.runListeners.keys()]) {
        try { this.session.sendFrame({ type: MSG_TYPES.RUN_ABORT, runId, reason: 'revoked' }); } catch {}
      }
      try {
        this.session.sendFrame({ type: MSG_TYPES.GOODBYE, code: WS_CLOSE.REVOKED, reason });
      } catch {}
    }
    this.session.detach(WS_CLOSE.REVOKED, reason);
  }

  close(reason = 'Hub shutting down') {
    this.closing = true;
    if (this.isOnline) {
      try {
        this.session.sendFrame({ type: MSG_TYPES.GOODBYE, code: WS_CLOSE.GOING_AWAY, reason });
      } catch {}
    }
    this.session.detach(WS_CLOSE.GOING_AWAY, reason);
  }
}

module.exports = {
  RemoteHandsClient,
  PAUSE_BLOCKED_OPS,
  sanitizeRunSpecForRemote,
};
