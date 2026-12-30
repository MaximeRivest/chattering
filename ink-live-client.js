'use strict';
// The ordered copy is the last saved SVG plus the edits the server has
// seen. The displayed copy also has this pen's edits still on their way.
// Receiving somebody else's edit never calls the editor's changed()/undo.
(function () {
  const F = window.InkFormat, C = window.InkChanges;
  if (!F || !C) return;
  const url = '/api/ink/live';
  const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');

  function start({ path, note, sha, created, writable, show, status, busy, wet, dry, onView, onViewOff, onCursor, onCursorOff, onDrawing }) {
    const client = newId(), prefix = 'chattering.ink.pending:' + path + ':', draftKey = prefix + client;
    let rev = 0, seen = 0, pending = [];
    let disk = C.copy(note), ordered = disk, shown = disk;
    let socket, ready = false, closed = false, retry, delay = 300, beat, last, backup, saving, checkTimer;
    let queue = [], waiting, unsaved = false, draftError = '';
    let screens = 0, previews = 0, cursorCap = false, legacy = false, lastAckMs = null, fastRetry, retryAfter = 0;
    const sentAt = new Map();
    const report = error => status({ ready, writable, screens, previews, legacy, lastAckMs,
      dirty: !!pending.length, unsaved, error: error || draftError });
    // Only our own operations, including removals. A whole stale SVG draft
    // could bring another pen's erased lines back on the next visit. Each
    // window owns its own counter and draft, even on the same computer.
    function keep() {
      if (!pending.length) return;
      try {
        localStorage.setItem(draftKey, JSON.stringify({ client, rev, edits: pending, created }));
      } catch { report('Could not keep a draft on this device. Leave the note open.'); }
    }
    function saved(n) {
      pending = pending.filter(item => item.rev > n);
      if (!pending.length) {
        clearTimeout(backup); backup = null;
        try { localStorage.removeItem(draftKey); } catch {}
      } else keep();
    }
    function replay() {
      return pending.reduce((n, e) => e.rev > seen ? C.apply(n, e.delta) : n, ordered);
    }
    function receiveEdit(m) {
      const own = m.rev && pending.find(e => e.rev === m.rev);
      // Reuse local objects: undo, the lasso and the text box refer to them.
      const delta = own ? own.delta : m.delta;
      if (!delta) throw new Error('Missing edit');
      ordered = C.apply(ordered, delta);
      if (m.rev) seen = Math.max(seen, m.rev);
      unsaved = true;
    }
    function receive(m) {
      if (['drawing','drawingOff','drawingSaved'].includes(m.type)) { onDrawing?.(m); return; }
      if (m.type === 'screens') {
        screens = m.count; previews = m.previews; cursorCap = !!m.cursor;
        if (screens > 1) legacy = false;
      } else if (m.type === 'sync') {
        if (m.via === 'legacy-pen') legacy = true;
        if (m.sha !== sha) { disk = C.reuse(F.parse(m.text), shown); sha = m.sha; }
        writable = m.writable;
        saved(m.saved); seen = m.saved;
        ordered = disk; unsaved = false;
        for (const e of m.changes) receiveEdit(e);
        if (m.changes.length) ordered = C.reuse(ordered, shown);
        shown = replay();
        show(shown);
        if (socket && !ready) {
          ready = true; delay = 300; retryAfter = 0; clearTimeout(fastRetry); fastRetry = null;
          if (writable) for (const e of pending) if (e.rev > seen) transmit({ type: 'edit', ...e });
        }
      } else if (m.type === 'edit' || m.type === 'ack') {
        receiveEdit(m);
        // The leading optimistic operation just became ordered. No work on
        // the drawing surface for our own echo, not even a repaint.
        if (m.type === 'edit') {
          legacy = false;
          shown = replay(); show(shown, m.delta.page);
          if (m.source) dry(m.source);
        } else if (sentAt.has(m.rev)) {
          lastAckMs = Math.round(performance.now() - sentAt.get(m.rev)); sentAt.delete(m.rev);
        }
      } else if (m.type === 'saved') {
        disk = ordered; sha = m.sha; unsaved = false; saved(m.rev);
      } else if (m.type === 'error') { keep(); return report(m.error); }
      report();
    }
    // An eraser mutates the page under the pointer until lift; a dragged
    // selection still owns its lines. Drain in order right after the gesture.
    function drain() {
      clearTimeout(waiting);
      if (closed) return;
      if (busy()) { waiting = setTimeout(drain, 40); return; }
      try { for (const m of queue.splice(0)) receive(m); }
      catch (e) { console.warn('Ink catch-up failed:', e.message); disconnect(); }
    }
    function transmit(m) {
      if (!ready || socket?.readyState !== 1) return false;
      try {
        if (m.type === 'edit') sentAt.set(m.rev, performance.now());
        socket.send(JSON.stringify(m)); return true;
      }
      catch { disconnect(); return false; }
    }
    function disconnect() {
      const s = socket;
      socket = null; ready = false; queue = []; onDrawing?.(null);
      previews = screens = 0; cursorCap = false; sentAt.clear(); dry(); onViewOff?.(); onCursorOff?.();
      clearInterval(beat); clearTimeout(waiting); clearTimeout(retry);
      try { s?.close(); } catch {}
      if (closed) return;
      keep(); report(); scheduleBackup(); scheduleRetry();
      retry = setTimeout(connect, delay);
      delay = Math.min(10000, delay * 2);
    }
    function connect() {
      if (closed || socket || saving) return;
      clearTimeout(retry);
      const u = new URL(url, location.href);
      u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
      u.search = new URLSearchParams({ path, client, sha, created, preview: '1' });
      try { socket = new WebSocket(u.href); } catch { return disconnect(); }
      const s = socket;
      last = Date.now();
      s.onmessage = e => {
        if (closed || socket !== s) return;
        last = Date.now();
        let m;
        try { m = JSON.parse(e.data); } catch { return disconnect(); }
        // Never replay old motion after a long gesture or a sleeping tab.
        if (m.type === 'wet') { if (!document.hidden && !queue.length) wet(m); return; }
        if (m.type === 'dry') { dry(m.source); return; }
        if (m.type === 'view') { if (!document.hidden) onView?.(m); return; }
        if (m.type === 'viewOff') { onViewOff?.(m.source); return; }
        if (m.type === 'cursor') { if (!document.hidden) onCursor?.(m); return; }
        if (m.type === 'cursorOff') { onCursorOff?.(m.source); return; }
        if (m.type !== 'pong') { queue.push(m); drain(); }
      };
      s.onclose = s.onerror = () => { if (socket === s) disconnect(); };
      beat = setInterval(() => {
        if (Date.now() - last > 30000 || (!ready && Date.now() - last > 10000)) disconnect();
        else transmit({ type: 'ping' });
      }, 12000);
    }
    async function post(id, edits, leaving = false) {
      const body = JSON.stringify({ path, client: id, sha, created, edits });
      if (leaving && new Blob([body]).size > 60000) return null;
      const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body,
        keepalive: leaving, signal: AbortSignal.timeout(15000) });
      const m = await res.json();
      if (!res.ok || m.type !== 'sync') throw new Error(m.error || 'Save failed');
      return m;
    }
    // Even when a proxy refuses WebSockets, save with the same operation
    // ids. A late HTTP response cannot roll a reconnected socket back.
    function scheduleRetry() {
      if (ready || closed || saving || fastRetry || !pending.length || !writable || navigator.onLine === false) return;
      // A blocked socket must not silently turn the drawing into a batch
      // after a pause. Start at the FIRST lift, never debounce later ones.
      fastRetry = setTimeout(() => {
        fastRetry = null;
        if (!ready) submit();
      }, Math.max(100, retryAfter - Date.now()));
    }
    async function submit(leaving = false) {
      if (!pending.length || !writable || saving) return;
      saving = true;
      try {
        const m = await post(client, pending, leaving);
        if (!m) return;
        retryAfter = 0;
        if (closed) saved(m.saved);
        else if (!ready) {
          disconnect();
          queue.push(m); drain();
        }
      } catch (e) {
        retryAfter = Date.now() + 5000;
        if (!closed && !ready) report('Not saved: ' + e.message + '. Retrying.');
      } finally {
        saving = false;
        if (!closed && !socket) { clearTimeout(retry); retry = setTimeout(connect, delay); }
        scheduleBackup(5000); scheduleRetry();
      }
    }
    function scheduleBackup(ms = 1500) {
      if (!pending.length || closed || backup) return;
      backup = setTimeout(() => {
        backup = null;
        if (!pending.length || closed) return;
        keep();
        if (!ready) scheduleRetry();
        scheduleBackup(2500);
      }, ms);
    }
    function flush(leaving = false) {
      if (!pending.length) return;
      keep();
      const sent = transmit({ type: 'flush' });
      if (leaving || !sent) return submit(leaving);
    }
    function local(current, page = 0) {
      if (!writable || closed) return;
      if (page === 'all') {
        const n = Math.max(shown.pages.length, current.pages.length);
        for (let i = 0; i < n; i++) local(current, i);
        return;
      }
      const delta = C.diff(shown, current, page);
      if (!delta) return report();
      const edit = { rev: ++rev, delta };
      pending.push(edit);
      // The editor already made this change; snapshot only this page.
      const pages = shown.pages.slice();
      while (pages.length <= page) pages.push(F.blankPage());
      pages[page] = C.copyPage(current.pages[page] || F.blankPage());
      shown = { ...shown, pages, title: current.title, paper: current.paper, layout: current.layout };
      if (!transmit({ type: 'edit', ...edit })) scheduleRetry();
      report(); scheduleBackup();
    }
    function wake() {
      if (closed) return;
      if (socket && (socket.readyState > 1 || Date.now() - last > 30000)) disconnect();
      if (!socket) connect(); else transmit({ type: 'check' });
      scheduleRetry();
    }
    function diskChanged() {
      clearTimeout(checkTimer);
      checkTimer = setTimeout(wake, 100);
    }
    function close() {
      closed = true; clearTimeout(backup); clearTimeout(checkTimer); clearTimeout(fastRetry);
      disconnect();
    }
    // Re-submit abandoned batches as the original screen, never reuse its
    // counter for new edits. Even if it is still open elsewhere the server
    // recognizes a duplicate. Don't clear a newer draft written meanwhile.
    async function restore() {
      let keys = [];
      try { keys = Object.keys(localStorage).filter(k => k.startsWith(prefix) && k !== draftKey); } catch {}
      for (const key of keys) {
        if (closed || !writable) break;
        try {
          const raw = localStorage.getItem(key), d = JSON.parse(raw);
          if (d?.created !== created || !d.edits?.length || key !== prefix + d.client) continue;
          const m = await post(d.client, d.edits);
          if (localStorage.getItem(key) === raw && m.saved >= d.rev) localStorage.removeItem(key);
          if (!closed && !socket && m.text) { queue.push({ ...m, saved: 0 }); drain(); }
        } catch { draftError = 'An earlier draft is still on this device. Reopen to retry.'; report(); }
      }
      connect();
    }
    restore();
    // Only live viewers need motion. Do not spend the pen's time packing
    // it when alone or add to a backlog the final edit would wait behind.
    return { local, flush, wake, diskChanged, close,
      get streaming() { return ready && writable && previews > 0 && socket.bufferedAmount < 32768; },
      get cursorEnabled() { return ready && cursorCap && previews > 0; },
      get cursorReady() { return ready && cursorCap && previews > 0 && socket.bufferedAmount < 32768; },
      preview: data => transmit(data ? { type: 'wet', ...data } : { type: 'dry' }),
      sendView: data => ready && previews > 0 && socket.bufferedAmount < 32768 ? transmit({ type: 'view', ...data }) : false,
      sendCursor: data => ready && cursorCap && previews > 0 && socket.bufferedAmount < 32768 ? transmit(data ? { type: 'cursor', ...data } : { type: 'cursorOff' }) : false,
      get ready() { return ready; }, get socket() { return socket; } };
  }
  window.InkLive = { start };
})();
