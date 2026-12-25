'use strict';
// Unified Live Event Bus + WebSocket Hub for Chattering v2.
//
// Clients connect once over WebSocket and either:
//   - subscribe globally (sidebar updates, approval badges)
//   - subscribe to a conversation with `afterSeq` (exact monotonic catch-up!)
//
// Zero dual-stream race: every client receives the exact same numbered
// `timeline_events` from the Master Notebook.

const { acceptWebSocket } = require('../../wsserver.js');

class EventBus {
  constructor(notebook, { authorizeEvent = null } = {}) {
    this.notebook = notebook;
    this.authorizeEvent = authorizeEvent;
    this.clients = new Set(); // { ws, conversationId, identity }
    this.unsub = notebook.onEvent(evt => this._broadcast(evt));
    this._pingTimer = setInterval(() => {
      for (const c of this.clients) {
        if (c.ws.readyState === 'open') {
          try { c.ws.ping(); } catch {}
        }
      }
    }, 25000);
    if (this._pingTimer.unref) this._pingTimer.unref();
  }

  close() {
    clearInterval(this._pingTimer);
    if (this.unsub) this.unsub();
    for (const c of this.clients) {
      try { c.ws.close(1001, 'server shutting down'); } catch {}
    }
    this.clients.clear();
  }

  _canSee(client, conversationId, evt = null) {
    if (typeof this.authorizeEvent !== 'function') return true;
    try { return !!this.authorizeEvent(client.identity, conversationId, evt); } catch { return false; }
  }

  handleUpgrade(req, socket, head, identity = null) {
    const ws = acceptWebSocket(req, socket, head);
    if (!ws) return;
    const client = { ws, conversationId: null, identity };
    this.clients.add(client);

    ws.on('message', raw => {
      let msg;
      try { msg = JSON.parse(String(raw)); } catch { return; }
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'subscribe') {
        const wantConv = msg.conversationId || null;
        if (wantConv && !this._canSee(client, wantConv, null)) {
          this._send(ws, { type: 'error', error: 'Forbidden' });
          return;
        }
        client.conversationId = wantConv;
        const afterSeq = Number(msg.afterSeq || 0);
        if (client.conversationId) {
          const prunedFloor = typeof this.notebook.prunedFloorSeq === 'function'
            ? this.notebook.prunedFloorSeq()
            : 0;
          const latest = this.notebook.latestSeq(client.conversationId);
          if (afterSeq > 0 && prunedFloor > 0 && afterSeq < prunedFloor) {
            this._send(ws, { type: 'resync_required', conversationId: client.conversationId, latestSeq: latest });
          } else {
            const missed = this.notebook.eventsSince(afterSeq, { conversationId: client.conversationId, limit: 400 });
            if (afterSeq > 0 && missed.length === 400 && missed[missed.length - 1].seq < latest) {
              // Gap too large: tell client to fetch clean snapshot.
              this._send(ws, { type: 'resync_required', conversationId: client.conversationId, latestSeq: latest });
            } else {
              this._send(ws, { type: 'subscribed', conversationId: client.conversationId, latestSeq: latest, events: missed });
            }
          }
        } else {
          this._send(ws, { type: 'subscribed', conversationId: null, latestSeq: this.notebook.latestSeq() });
        }
      } else if (msg.type === 'ping') {
        this._send(ws, { type: 'pong', ts: Date.now() });
      }
    });

    ws.on('close', () => this.clients.delete(client));
    ws.on('error', () => this.clients.delete(client));
  }

  _send(ws, obj) {
    if (ws.readyState !== 'open') return;
    try { ws.send(JSON.stringify(obj)); } catch {}
  }

  _broadcast(evt) {
    const sidebarEvent = (
      evt.type === 'conversation_created' ||
      evt.type === 'conversation_updated' ||
      evt.type === 'conversation_deleted' ||
      evt.type === 'approval_requested' ||
      evt.type === 'approval_resolved' ||
      evt.type === 'node_status' ||
      evt.type === 'node_created' ||
      evt.type === 'delegation_created' ||
      evt.type === 'delegation_updated'
    );
    const wire = JSON.stringify({ type: 'event', event: evt });
    for (const c of this.clients) {
      if (c.ws.readyState !== 'open') continue;
      if (c.conversationId === evt.conversationId || sidebarEvent) {
        if (!this._canSee(c, evt.conversationId, evt)) continue;
        try { c.ws.send(wire); } catch {}
      }
    }
  }
}

module.exports = { EventBus };
