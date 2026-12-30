/* Headless background Anywhere uploader for Android MeetingRecorderService (design/117).
 *
 * Served from the APK's own signed assets at https://<relay>/_anywhere/uploader.html
 * inside a tiny off-screen WebView owned by MeetingRecorderService. Because it shares
 * the relay origin with shell.js, it can use the non-extractable ECDSA pairing key
 * stored in IndexedDB('chattering-anywhere') to open an end-to-end encrypted WebRTC
 * tunnel to the paired home computer — over home Wi-Fi or 5G — without MainActivity
 * ever needing to be open.
 *
 * Spun up on demand when a call starts or spooled chunks are pending, and shuts itself
 * down cleanly once the spool is empty and no recording is active. */
(function () {
  'use strict';

  const P = window.AnywhereProtocol;
  const C = window.AnywhereClient;
  const bg = window.ChatteringMeetingsBg;
  if (!P || !C || !bg) return;

  const RELAY = location.origin;
  const IDLE_CLOSE_MS = 20000;
  const REQ_TIMEOUT_MS = 45000;
  const MAX_RETRY_MS = 30000;

  let tunnel = null;
  let connecting = null;
  let ctl = null;
  let draining = false;
  let drainAgain = false;
  let stopped = false;
  let retryTimer = null;
  let idleTimer = null;
  let backoffMs = 2000;
  let consecutiveFails = 0;

  const noteState = (st, detail) => {
    try { bg.onState(String(st || ''), String(detail || '')); } catch {}
  };
  const noteProgress = () => {
    try { bg.onProgress(); } catch {}
  };
  const isRecording = () => {
    try { return !!bg.isRecording(); } catch { return false; }
  };

  function concatBytes(parts) {
    let n = 0;
    for (const p of parts) n += p.length;
    const out = new Uint8Array(n);
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
  }

  /* ---- IndexedDB: read the paired home & non-extractable ECDSA key ---- */
  let dbp = null;
  function openDb() {
    return dbp || (dbp = new Promise((res, rej) => {
      const r = indexedDB.open('chattering-anywhere', 1);
      r.onupgradeneeded = () => {
        if (!r.result.objectStoreNames.contains('kv')) r.result.createObjectStore('kv');
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    }));
  }
  async function kvGet(k) {
    const d = await openDb();
    return new Promise((res, rej) => {
      const tx = d.transaction('kv', 'readonly');
      const r = tx.objectStore('kv').get(k);
      tx.oncomplete = () => res(r && r.result);
      tx.onerror = () => rej(tx.error);
    });
  }
  async function loadHome() {
    const homes = (await kvGet('homes')) || [];
    const active = (await kvGet('active')) || null;
    if (!Array.isArray(homes) || !homes.length) return null;
    return homes.find(h => h && h.homeId === active && h.deviceId && h.key)
      || homes.find(h => h && h.deviceId && h.key)
      || null;
  }

  /* ---- Tunnel management ---- */
  function closeTunnel() {
    if (ctl) { const c = ctl; ctl = null; try { c.abort(); } catch {} }
    connecting = null;
    if (tunnel) { const t = tunnel; tunnel = null; try { t.close(); } catch {} }
  }

  async function ensureTunnel() {
    if (stopped) throw new Error('uploader stopped');
    if (tunnel && !tunnel.lost) return tunnel;
    if (connecting) return connecting;

    const home = await loadHome();
    if (!home) {
      shutdownNow('unpaired', 'no paired Anywhere computer', false);
      throw new Error('unpaired');
    }

    const myCtl = ctl = new AbortController();
    noteState('connecting', home.name || home.homeId);
    const p = C.connect({
      relay: RELAY,
      homeId: home.homeId,
      name: P.deviceLabel(navigator.userAgent),
      device: { id: home.deviceId, privateKey: home.key.privateKey, spki: home.key.spki },
      wait: false,
      timeoutMs: 25000,
      signal: myCtl.signal,
      onStatus: s => {
        if (!myCtl.signal.aborted && !stopped) {
          noteState('connect:' + s, home.name || '');
          noteProgress();
        }
      },
    }).then(t => {
      if (stopped || myCtl.signal.aborted) { try { t.close(); } catch {} throw new Error('aborted'); }
      tunnel = t;
      backoffMs = 2000;
      consecutiveFails = 0;
      noteState('connected', home.name || '');
      noteProgress();
      t.onLost(why => {
        if (tunnel === t) tunnel = null;
        if (stopped) return;
        noteState('lost', why || '');
        if (hasPendingWork()) scheduleRetry();
        else scheduleIdleShutdown();
      });
      return t;
    }).finally(() => {
      if (connecting === p) connecting = null;
      if (ctl === myCtl) ctl = null;
    });

    connecting = p;
    return p;
  }

  function tunnelPostJson(t, path, obj) {
    return new Promise((resolve, reject) => {
      const bodyBytes = P.toBytes(JSON.stringify(obj));
      let status = 0;
      let headers = {};
      const chunks = [];
      let done = false;
      let req = null;

      const finish = (err, val) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (err) reject(err);
        else resolve(val);
      };

      const timer = setTimeout(() => {
        if (done) return;
        try { req && req.cancel(); } catch {}
        finish(new Error('timeout ' + path));
      }, REQ_TIMEOUT_MS);

      try {
        req = t.request({
          method: 'POST',
          path,
          headers: { 'content-type': 'application/json', 'accept': 'application/json' },
          body: bodyBytes,
        }, {
          onHead: h => { status = (h && h.status) || 0; headers = (h && h.headers) || {}; },
          onChunk: b => {
            chunks.push(b.slice());
            try { req && req.consumed(b.length); } catch {}
          },
          onEnd: async () => {
            try {
              let bytes = concatBytes(chunks);
              const ce = String(headers['content-encoding'] || headers['Content-Encoding'] || '');
              if (/gzip/i.test(ce) && typeof DecompressionStream !== 'undefined' && bytes.length) {
                const ds = new DecompressionStream('gzip');
                const w = ds.writable.getWriter();
                w.write(bytes);
                w.close();
                bytes = new Uint8Array(await new Response(ds.readable).arrayBuffer());
              }
              const text = new TextDecoder().decode(bytes);
              if (status < 200 || status >= 300) {
                return finish(new Error(`${path} HTTP ${status}: ${text.slice(0, 200)}`));
              }
              finish(null, text ? JSON.parse(text) : {});
            } catch (e) {
              finish(e);
            }
          },
          onError: e => finish(e instanceof Error ? e : new Error(String(e || 'request failed'))),
        });
      } catch (e) {
        finish(e);
      }
    });
  }

  /* ---- Spool draining ---- */
  function readSpoolList() {
    try {
      const list = JSON.parse(bg.pendingSpool() || '[]');
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  function hasPendingWork() {
    if (isRecording()) return true;
    const list = readSpoolList();
    for (const s of list) {
      if (!s || !s.localId) continue;
      if (s.discarded || s.finished || (Array.isArray(s.chunks) && s.chunks.length > 0)) return true;
    }
    return false;
  }

  function clearTimers() {
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  }

  function shutdownNow(finalState, finalDetail, restartIfPending) {
    if (stopped) return;
    stopped = true;
    clearTimers();
    closeTunnel();
    const st = finalState || 'idle';
    const dt = finalDetail != null ? finalDetail : (st === 'idle' ? 'done' : '');
    noteState(st, dt);
    try { bg.requestShutdown(st, !!restartIfPending); } catch {}
  }

  function scheduleIdleShutdown() {
    if (stopped || idleTimer) return;
    if (hasPendingWork()) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (stopped) return;
      if (hasPendingWork()) { kick(); return; }
      shutdownNow('idle', 'done', true);
    }, IDLE_CLOSE_MS);
  }

  function scheduleRetry(err) {
    if (stopped) return;
    clearTimeout(idleTimer); idleTimer = null;
    if (retryTimer) return;
    consecutiveFails++;
    const code = err && err.code;
    // Permanent pairing failure: stop immediately until user re-pairs.
    if (code === 'refused' || code === 'forged') {
      shutdownNow('error', (err && err.message) || code, false);
      return;
    }
    // If no call is active and we failed several times (e.g. offline/home asleep),
    // shut down cleanly so we hold no wake lock; NetworkCallback or next kick retries.
    if (!isRecording() && consecutiveFails >= 4) {
      shutdownNow('offline', (err && err.message) || 'will retry on network', false);
      return;
    }
    const wait = backoffMs;
    backoffMs = Math.min(MAX_RETRY_MS, Math.round(backoffMs * 1.8));
    noteState('retry', `in ${Math.round(wait / 1000)}s: ${(err && err.message) || ''}`);
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (!stopped) drain();
    }, wait);
  }

  async function drain() {
    if (stopped) return;
    if (draining) { drainAgain = true; return; }
    clearTimeout(idleTimer); idleTimer = null;
    clearTimeout(retryTimer); retryTimer = null;

    if (!hasPendingWork()) {
      scheduleIdleShutdown();
      return;
    }

    draining = true;
    try {
      let pass = 0;
      while (!stopped && pass < 200) {
        pass++;
        const list = readSpoolList();
        const actionable = list.filter(s => s && s.localId && (s.discarded || s.finished || (Array.isArray(s.chunks) && s.chunks.length > 0)));
        if (!actionable.length) break;

        const t = await ensureTunnel();
        noteState('uploading', `${actionable.length} session(s)`);

        let didAny = false;
        for (const s of actionable) {
          if (stopped) break;
          let remoteId = s.remoteId && s.remoteId !== 'null' ? String(s.remoteId) : null;
          const chunks = Array.isArray(s.chunks) ? s.chunks : [];

          if (s.discarded) {
            if (remoteId) {
              await tunnelPostJson(t, '/api/meetings/discard', { id: remoteId }).catch(() => {});
            }
            bg.ackSpoolDone(s.localId);
            noteProgress();
            didAny = true;
            continue;
          }

          // Stale/empty finished spool that never had audio uploaded: drop quietly.
          if (!remoteId && s.finished && !chunks.length && !s.active) {
            bg.ackSpoolDone(s.localId);
            noteProgress();
            didAny = true;
            continue;
          }

          if (!remoteId) {
            const startPayload = {
              title: s.title || s.sourceApp || 'Phone call',
              sourceApp: s.sourceApp || 'Phone',
              machine: s.machine || 'Android',
              captureMode: s.captureMode || 'auto',
            };
            if (s.startedAt) startPayload.startedAt = s.startedAt;
            const created = await tunnelPostJson(t, '/api/meetings/start', startPayload);
            remoteId = created && created.meeting && created.meeting.id;
            if (!remoteId) throw new Error('server did not return meeting id');
            bg.setSpoolRemoteId(s.localId, remoteId);
            noteProgress();
            didAny = true;
          }

          let remoteStopped = false;
          for (const c of chunks) {
            if (stopped) break;
            const b64 = bg.readSpoolPcm(s.localId, c.pcmName);
            if (!b64) {
              bg.ackSpoolChunk(s.localId, c.metaName, c.pcmName);
              continue;
            }
            const chunkResp = await tunnelPostJson(t, '/api/meetings/chunk', {
              id: remoteId,
              track: c.track || 'mic',
              startSec: Number(c.startSec) || 0,
              endSec: Number(c.endSec) || 0,
              isSpeech: c.isSpeech !== false,
              pcmBase64: b64,
            });
            if (chunkResp && chunkResp.remoteStopped) {
              if (typeof bg.onRemoteStop === 'function') bg.onRemoteStop(s.localId, remoteId);
              else bg.ackSpoolDone(s.localId);
              remoteStopped = true;
              noteProgress();
              didAny = true;
              break;
            }
            bg.ackSpoolChunk(s.localId, c.metaName, c.pcmName);
            noteProgress();
            didAny = true;
          }
          if (remoteStopped) continue;

          if (s.finished && !s.active) {
            // Confirm no newly written chunk landed while we were uploading.
            const fresh = readSpoolList().find(x => x && x.localId === s.localId);
            if (!fresh || !(fresh.chunks && fresh.chunks.length)) {
              const finPayload = { id: remoteId };
              if (s.endedAt) finPayload.endedAt = s.endedAt;
              await tunnelPostJson(t, '/api/meetings/finish', finPayload);
              bg.ackSpoolDone(s.localId);
              noteProgress();
              didAny = true;
            }
          }
        }

        if (!didAny) break;
      }

      if (!stopped) {
        if (isRecording()) {
          noteState('streaming', 'waiting for next chunk');
        } else if (!hasPendingWork()) {
          noteState('ready', 'spool drained');
          scheduleIdleShutdown();
        }
      }
    } catch (e) {
      if (!stopped && (!e || e.message !== 'unpaired')) {
        // Drop broken tunnel before retry so next pass negotiates cleanly.
        if (tunnel && tunnel.lost) tunnel = null;
        scheduleRetry(e);
      }
    } finally {
      draining = false;
      if (!stopped && drainAgain) {
        drainAgain = false;
        setTimeout(() => drain(), 150);
      }
    }
  }

  function kick() {
    if (stopped) return;
    backoffMs = 2000;
    consecutiveFails = 0;
    clearTimeout(retryTimer); retryTimer = null;
    clearTimeout(idleTimer); idleTimer = null;
    drain();
  }

  function onNetworkChanged() {
    if (stopped) return;
    backoffMs = 2000;
    consecutiveFails = 0;
    clearTimeout(retryTimer); retryTimer = null;
    if (tunnel && !tunnel.lost) {
      tunnel.ping(4000).then(() => { kick(); }, () => { closeTunnel(); kick(); });
      return;
    }
    if (connecting) closeTunnel();
    kick();
  }

  window.anywhereBgKick = () => { kick(); return true; };
  window.anywhereBgNetwork = () => { onNetworkChanged(); return true; };
  window.anywhereBgStop = () => { stopped = true; clearTimers(); closeTunnel(); return true; };

  // Quietly upgrade any older SW cached before uploader bypass was added.
  try {
    if (navigator.serviceWorker && navigator.serviceWorker.getRegistration) {
      navigator.serviceWorker.getRegistration('/').then(r => { if (r) r.update().catch(() => {}); }).catch(() => {});
    }
  } catch {}

  kick();
})();
