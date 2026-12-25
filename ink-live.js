'use strict';
// One ordered stream per open .ink.svg. Between disk checkpoints the only
// extra state is a short log of page edits. A join gets the checkpoint
// (only if different) and that log, in the same order as existing screens.
// Acknowledging receipt is NOT acknowledging a save: the pen keeps edits
// for retry until 'saved'. HTTP retries and sockets use the same queue.
const { sep } = require('node:path');
const F = require('./ink-format.js');
const Changes = require('./ink-changes.js');
const { INK_EDIT_MAX } = require('./ink-notes.js');
const MAX_EDIT = 4 * 1024 * 1024;
const fail = (message, status = 400) => Object.assign(new Error(message), { status });

function createInkLive({ quietMs = 1400, maxWaitMs = 5000, log = () => {} } = {}) {
  const rooms = new Map(), queues = new Map(), receipts = new Map();
  let nextSource = 0;
  // Also used by whole-file saves and note conversion. Never run two
  // read/compare/replace sequences for this note at the same time.
  function serial(path, fn) {
    const run = (queues.get(path) || Promise.resolve()).then(fn);
    const tail = run.catch(() => {}).finally(() => { if (queues.get(path) === tail) queues.delete(path); });
    queues.set(path, tail);
    return run;
  }
  function send(p, msg) {
    if (!p.conn || p.conn.closed) return;
    try {
      p.check(false);
      if (p.conn.socket?.writableLength > 8 * 1024 * 1024) return p.conn.close(1013, 'rejoin to catch up');
      p.conn.send(JSON.stringify(msg));
    } catch { p.conn.close(1008, 'cannot read this note'); }
  }
  // Only opt-in viewers receive the moving pen. No names or credentials
  // cross the wire: `source` identifies one socket for its lifetime.
  function audience(r) {
    const viewers = [...r.clients].filter(p => p.preview);
    for (const p of viewers) send(p, { type: 'screens', count: r.clients.size, previews: viewers.length - 1 });
  }
  function dry(r, p) {
    if (!p.wet) return;
    p.wet = false;
    for (const other of r.clients) if (other !== p && other.preview) send(other, { type: 'dry', source: p.source });
  }
  // Transient samples only. Don't put these in the edit log, the retry
  // queue or the SVG. A slow viewer can miss a preview, never a final line.
  function preview(r, p, m) {
    if (!p.preview || !p.writable) throw fail('Not a live pen', 403);
    p.check(true);
    if (m.type === 'dry') return dry(r, p);
    if (!Array.isArray(m.pts) || m.pts.length > 3 * 128 || !Number.isFinite(m.w) || m.w > 100 ||
        !Number.isInteger(m.page) || m.page < 0 || m.page > 4095) throw fail('Invalid live pen');
    const line = Changes.stroke({ pts: m.pts, pen: m.pen, color: m.color, w: m.w, t0: 0, dur: 0 });
    const packet = { type: 'wet', source: p.source, page: m.page, start: !!m.start, ...line };
    p.wet = true;
    for (const other of r.clients) if (other !== p && other.preview && !(other.conn.socket?.writableLength > 65536)) send(other, packet);
  }
  const saved = p => receipts.get(p.key) || 0;
  function seen(r, p) {
    for (let i = r.pending.length - 1; i >= 0; i--) if (r.pending[i].peer.key === p.key) return r.pending[i].rev;
    return saved(p);
  }
  const packet = (edit, p) => ({ rev: edit.peer.key === p.key ? edit.rev : 0, delta: edit.delta });
  function sync(r, p, sha) {
    return { type: 'sync', sha: r.sha, ...(sha === r.sha ? {} : { text: r.text }), writable: p.writable,
      saved: saved(p), changes: r.pending.map(edit => packet(edit, p)) };
  }
  function discard(r) {
    clearTimeout(r.timer);
    if (rooms.get(r.path) === r) rooms.delete(r.path);
  }
  // Read as the joining screen, or the writer on a save conflict. An
  // outside edit becomes the new base, never a reason to drop the log.
  async function open(p, checkOnly = false, via = 'disk') {
    p.check(false);
    let r = rooms.get(p.path);
    const file = await p.read(checkOnly ? r?.stamp : null);
    if (!file) return r; // unchanged stat; never used to authorize a new reader
    const { text, sha, stamp } = file;
    const header = /<svg\b[^>]*>/.exec(text)?.[0];
    if (!header || !/\bdata-ink-format\s*=\s*['"]1['"]/.test(header) || !/<\/svg>\s*$/.test(text)) throw fail('The file is no longer an ink note', 409);
    const created = /\bdata-created=['"]([^'"]*)['"]/.exec(header)?.[1];
    if (created && ((p.created && p.created !== created) || (r?.created && r.created !== created))) throw fail('Another note replaced this file', 409);
    if (r && r.sha === sha) { r.stamp = stamp; return r; }
    if (!r) {
      r = { path: p.path, pending: [], clients: new Set(), bytes: 0, timer: null, text, sha, stamp, created };
      rooms.set(p.path, r);
    } else {
      r.text = text; r.sha = sha; r.stamp = stamp; r.created = created;
      // A changed file might now belong to a different account. Recheck
      // each reader's disk access before sending the new contents.
      for (const member of r.clients) {
        if (member !== p && member.readable && !await member.readable()) member.conn.close(1008, 'cannot read this note');
        else send(member, { ...sync(r, member), via });
      }
    }
    return r;
  }
  function schedule(r, delay) {
    clearTimeout(r.timer);
    r.timer = setTimeout(() => {
      serial(r.path, () => flush(r)).catch(e => log(e.message));
    }, delay);
    r.timer.unref?.();
  }
  function accept(r, p, edits) {
    p.check(true);
    if (!p.writable) throw fail('Read-only note', 403);
    // Validate the entire batch before publishing even its first edit.
    const entries = [];
    let bytes = r.bytes, last = seen(r, p);
    for (const edit of edits) {
      if (!edit || !Number.isSafeInteger(edit.rev) || edit.rev < 1) throw fail('Invalid edit number');
      if (edit.rev <= last) continue; // socket + HTTP retry, or a lost reply
      const delta = Changes.validate(edit.delta);
      const size = Buffer.byteLength(JSON.stringify(delta));
      bytes += size;
      if (size > MAX_EDIT || bytes > MAX_EDIT * 2 || r.pending.length + entries.length >= 4096) throw fail('Too much unsaved ink; retry after saving', 413);
      entries.push({ peer: p, rev: edit.rev, delta });
      last = edit.rev;
    }
    if (!entries.length) return;
    if (!r.pending.length) r.first = Date.now();
    r.bytes = bytes;
    for (const entry of entries) {
      r.pending.push(entry);
      for (const member of r.clients) {
        if (member === p) send(member, { type: 'ack', rev: entry.rev });
        else send(member, { type: 'edit', ...packet(entry, member), ...(p.wet && member.preview ? { source: p.source } : {}) });
      }
      p.wet = false;
    }
    schedule(r, r.bytes > MAX_EDIT / 2 ? 0 : Math.min(quietMs, Math.max(0, r.first + maxWaitMs - Date.now())));
  }
  // Called only inside serial(). The send order is edit*, saved, edit*;
  // a later stroke cannot be mistaken for part of an earlier save.
  async function flush(r) {
    if (!r || rooms.get(r.path) !== r || !r.pending.length) return;
    clearTimeout(r.timer);
    const p = r.pending.at(-1).peer;
    try {
      for (let i = 0; ; i++) {
        p.check(true);
        const base = F.parse(r.text);
        if (base.format !== F.FORMAT) throw fail('Unknown ink format', 409);
        const note = r.pending.reduce((n, e) => Changes.apply(n, e.delta), base);
        const text = F.serialize(note);
        if (Buffer.byteLength(text) > INK_EDIT_MAX) throw fail('Note is too large to save', 413);
        let result;
        try { result = await p.write(text, r.sha); }
        catch (e) {
          if (i >= 2 || !/changed on disk/.test(e.message)) throw e;
          await open(p);
          continue;
        }
        r.text = text; r.sha = result.sha; r.stamp = null;
        for (const { peer, rev } of r.pending) {
          receipts.delete(peer.key); receipts.set(peer.key, rev);
          if (receipts.size > 4096) receipts.delete(receipts.keys().next().value);
        }
        r.pending = []; r.bytes = 0;
        for (const member of r.clients) send(member, { type: 'saved', sha: r.sha, rev: saved(member) });
        break;
      }
    } catch (err) {
      for (const member of r.clients) send(member, { type: 'error', error: 'Could not save the note. Retrying.' });
      if (r.clients.size) schedule(r, 5000);
      throw err;
    }
  }
  function join(conn, peer, sha) {
    const p = { ...peer, conn, source: ++nextSource, wet: false };
    const run = fn => serial(p.path, fn).catch(e => {
      log(e.message);
      conn.close(1008, 'cannot sync this note');
    });
    let r;
    run(async () => {
      r = await open(p);
      r.clients.add(p);
      send(p, sync(r, p, sha));
      audience(r);
    });
    let queued = 0;
    conn.on('message', (data, binary) => {
      if (conn.closeSent) return;
      if (binary) return conn.close(1003, 'expected text');
      queued += data.length;
      if (queued > MAX_EDIT * 2) return conn.close(1013, 'rejoin to catch up');
      run(async () => {
        queued -= data.length;
        if (!r || !r.clients.has(p)) return;
        const m = JSON.parse(data);
        if (m.type === 'wet' || m.type === 'dry') preview(r, p, m);
        else if (m.type === 'edit') accept(r, p, [m]);
        else if (m.type === 'flush') await flush(r).catch(e => log(e.message));
        else if (m.type === 'check' || m.type === 'ping') {
          await open(p, true);
          send(p, { type: 'pong' });
        } else conn.close(1008, 'unknown message');
      });
    });
    conn.on('close', () => run(async () => {
      if (!r) return;
      r.clients.delete(p);
      dry(r, p); audience(r);
      try { if (r.pending.some(x => x.peer === p)) await flush(r); }
      finally { if (!r.clients.size) discard(r); }
    }));
  }
  // A proxy without sockets, or a browser leaving with unconfirmed edits.
  function submit(p, edits, sha) {
    return serial(p.path, async () => {
      if (!Array.isArray(edits) || edits.length > 4096) throw fail('Invalid batch');
      const r = await open(p);
      try {
        accept(r, p, edits);
        await flush(r);
        return sync(r, p, sha);
      } finally { if (!r.clients.size) discard(r); }
    });
  }
  // A conversion or a whole-file save must first see the latest strokes.
  function beforeChange(path, fn, via = 'disk') {
    return serial(path, async () => {
      const r = rooms.get(path);
      await flush(r);
      const result = await fn();
      if (r) {
        const p = r.clients.values().next().value;
        if (p) await open(p, false, via).catch(() => { for (const m of r.clients) m.conn.close(1008, 'note changed'); });
      }
      return result;
    });
  }
  async function releaseUnder(path) {
    for (const r of rooms.values()) if (r.path === path || r.path.startsWith(path + sep)) {
      await serial(r.path, async () => {
        if (rooms.get(r.path) !== r) return;
        await flush(r);
        for (const p of r.clients) p.conn.close(1008, 'note moved or removed');
        r.clients.clear();
        discard(r);
      });
    }
  }
  function flushAll() {
    return Promise.allSettled([...rooms.values()].map(r => serial(r.path, () => flush(r))));
  }
  return { join, submit, beforeChange, releaseUnder, flushAll };
}
module.exports = { createInkLive, MAX_EDIT };
