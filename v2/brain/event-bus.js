'use strict';
// Unified Live Event Bus + WebSocket Hub for Chattering v2.
//
// Clients connect once over WebSocket and either:
//   - subscribe globally (sidebar updates, approval badges)
//   - subscribe to a conversation with `afterSeq` (exact monotonic catch-up!)
//
// Zero dual-stream race: every client receives the exact same numbered
// `timeline_events` from the Master Notebook.
//
// Running answers also stream as unnumbered `node_stream` patches (see
// v2/brain/live-patch.js) to clients that announce `features.nodeStream`.
// For those clients the bus remembers, per running node, the patch number
// (`liveSeq`) it last delivered, and skips a durable `node_updated` snapshot
// that would only repeat that exact state. Older clients keep receiving the
// durable snapshots (about once a second while an answer streams).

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

  closeUser(userId) {
    if (!userId) return 0;
    const target = String(userId);
    let closed = 0;
    for (const c of [...this.clients]) {
      const uid = c && c.identity && c.identity.user && c.identity.user.id ? String(c.identity.user.id) : '';
      if (uid === target) {
        try { c.ws.close(4003, 'access revoked'); } catch {}
        this.clients.delete(c);
        closed++;
      }
    }
    return closed;
  }

  _canSee(client, conversationId, evt = null) {
    if (typeof this.authorizeEvent !== 'function') return true;
    try { return !!this.authorizeEvent(client.identity, conversationId, evt); } catch { return false; }
  }

  handleUpgrade(req, socket, head, identity = null) {
    const ws = acceptWebSocket(req, socket, head);
    if (!ws) return;
    const client = { ws, conversationId: null, identity, nodeStream: false, liveSent: new Map() };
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
        client.nodeStream = Boolean(msg.features && msg.features.nodeStream);
        client.liveSent = new Map();
        // Capture running answers first: taking their snapshot sends any
        // pending patch to the screens already watching, and this client
        // (not yet attached) receives the same state in `liveNodes` instead.
        const liveNodes = wantConv && client.nodeStream && typeof this.notebook.getLiveNodesForConversation === 'function'
          ? this.notebook.getLiveNodesForConversation(wantConv)
          : [];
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
              const liveActivity = typeof this.notebook.getLiveActivityForConversation === 'function'
                ? this.notebook.getLiveActivityForConversation(client.conversationId)
                : {};
              // The exact current state of each running answer (with its patch
              // number), so the next `node_stream` patch applies cleanly.
              for (const n of liveNodes) client.liveSent.set(n.id, n.liveSeq);
              this._send(ws, { type: 'subscribed', conversationId: client.conversationId, latestSeq: latest, events: missed, liveActivity, ...(liveNodes.length ? { liveNodes } : {}) });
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
    if (evt.transient && evt.type === 'node_stream') {
      this._broadcastNodeStream(evt);
      return;
    }
    const sidebarEvent = (
      evt.type === 'conversation_created' ||
      evt.type === 'conversation_updated' ||
      evt.type === 'conversation_deleted' ||
      evt.type === 'approval_requested' ||
      evt.type === 'approval_resolved' ||
      evt.type === 'node_status' ||
      evt.type === 'node_created' ||
      evt.type === 'delegation_created' ||
      evt.type === 'delegation_updated' ||
      evt.type === 'goal_updated' ||
      evt.type === 'goal_attempt_updated' ||
      evt.type === 'goal_cleared' ||
      evt.type === 'graph_run_updated' ||
      evt.type === 'graph_node_updated'
    );
    const nodeEvent = (evt.type === 'node_updated' || evt.type === 'node_status') && evt.payload && evt.payload.node
      ? evt.payload.node
      : null;
    const liveSeq = nodeEvent && Number.isInteger(nodeEvent.liveSeq) ? nodeEvent.liveSeq : null;
    let wire = null;
    for (const c of this.clients) {
      if (c.ws.readyState !== 'open') continue;
      if (c.conversationId === evt.conversationId || sidebarEvent) {
        if (nodeEvent && c.nodeStream && c.conversationId === evt.conversationId) {
          if (liveSeq == null) {
            c.liveSent.delete(nodeEvent.id);
          } else if (evt.type === 'node_updated' && c.liveSent.get(nodeEvent.id) === liveSeq) {
            continue; // this client already holds exactly this state
          }
        }
        if (!this._canSee(c, evt.conversationId, evt)) continue;
        if (nodeEvent && liveSeq != null && c.nodeStream && c.conversationId === evt.conversationId) {
          c.liveSent.set(nodeEvent.id, liveSeq);
        }
        if (wire == null) wire = JSON.stringify({ type: 'event', event: evt });
        try { c.ws.send(wire); } catch {}
      }
    }
  }

  _broadcastNodeStream(evt) {
    const p = evt.payload || {};
    if (!p.nodeId || !Number.isInteger(p.liveSeq)) return;
    let wire = null;
    for (const c of this.clients) {
      if (c.ws.readyState !== 'open' || !c.nodeStream || c.conversationId !== evt.conversationId) continue;
      if (!this._canSee(c, evt.conversationId, evt)) continue;
      if (wire == null) wire = JSON.stringify({ type: 'event', event: evt });
      try { c.ws.send(wire); } catch { continue; }
      c.liveSent.set(p.nodeId, p.liveSeq);
    }
  }
}

module.exports = { EventBus };
