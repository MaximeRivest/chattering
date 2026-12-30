/* meetings-ui.js — Granola-style Meetings & Voice Clusters UI (design/117).
 *
 * Routes:
 *   #meetings          List of meetings, live recording banner, quick record
 *   #meetings=voices   Persistent cross-meeting Voice Directory (play 5s sample,
 *                      name once to update past & future meetings, merge clusters)
 *   #meetings=<id>     Granola workspace: My notes (verbatim Markdown + optional
 *                      AINOTE ink note) + Enhanced notes (human vs AI distinction,
 *                      clickable timestamp citations) + Live diarized transcript +
 *                      Dual-track audio player & inline speaker naming.
 */
(function () {
  'use strict';

  const h = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fn = name => (typeof window[name] === 'function' ? window[name] : null);
  const call = (name, ...args) => { const f = fn(name); return f ? f(...args) : undefined; };
  const view = () => document.getElementById('view');
  const toast = m => call('toast', m);
  const errToast = m => (fn('errToast') ? fn('errToast')(m) : console.error(m));

  async function api(url, opts) {
    const r = await fetch(url, opts);
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(data.error || r.statusText || 'request failed'), { status: r.status });
    return data;
  }
  const post = (url, body) => api(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });

  function fmtTime(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const hr = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    const r = s % 60;
    const p = n => String(n).padStart(2, '0');
    return hr > 0 ? `${hr}:${p(m)}:${p(r)}` : `${p(m)}:${p(r)}`;
  }
  function fmtDur(sec) {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    if (s < 60) return s + 's';
    const m = Math.floor(s / 60);
    if (m < 60) return m + ' min';
    const hr = Math.floor(m / 60), rem = m % 60;
    return rem ? `${hr}h ${rem}m` : `${hr}h`;
  }
  function ago(ts) {
    if (!ts) return '';
    const d = Date.parse(ts);
    if (!Number.isFinite(d)) return '';
    const m = Math.round((Date.now() - d) / 60000);
    if (m < 1) return 'just now';
    if (m < 60) return m + 'm ago';
    const hr = Math.round(m / 60);
    if (hr < 24) return hr + 'h ago';
    const days = Math.round(hr / 24);
    if (days === 1) return 'yesterday';
    if (days < 14) return days + 'd ago';
    return new Date(d).toLocaleDateString();
  }
  function mergeTurns(turns) {
    const sorted = [...(turns || [])].filter(t => t && t.text).sort((a, b) => (a.t0 || 0) - (b.t0 || 0));
    const out = [];
    for (const t of sorted) {
      const prev = out[out.length - 1];
      const same = prev && prev.track === t.track && ((prev.clusterId && t.clusterId && prev.clusterId === t.clusterId) || (!prev.clusterId && prev.speakerName === t.speakerName));
      if (same && (t.t0 - prev.t1) <= 1.6 && (t.t1 - prev.t0) <= 45) {
        prev.t1 = Math.max(prev.t1, t.t1);
        prev.text = (prev.text + ' ' + t.text.trim()).replace(/\s+/g, ' ');
        prev.ids.push(t.id);
      } else {
        out.push({ ...t, ids: [t.id] });
      }
    }
    return out;
  }

  // ---- cached state ----
  const state = {
    listData: null,
    listAt: 0,
    detail: null,      // { meeting, rawNotes, enhancedMd, enhancedJson, transcript, recipes, voices, projects }
    screen: null,      // { kind: 'list' | 'voices' | 'item', id?, noteMode?, activeSpeakerKey?, audioTrack?, hlTurnId? }
    filters: { q: '', project: '', speaker: '' },
    browserRec: null,  // active browser fallback recorder
    phoneStatus: null, // Android ChatteringMeetings status snapshot
    sampleAudio: null,
  };

  function phoneBridge() {
    try {
      if (window.ChatteringMeetings && typeof window.ChatteringMeetings.status === 'function') return window.ChatteringMeetings;
      if (window.parent && window.parent !== window && window.parent.ChatteringMeetings && typeof window.parent.ChatteringMeetings.status === 'function') return window.parent.ChatteringMeetings;
    } catch {}
    return null;
  }

  function readPhoneStatus() {
    const b = phoneBridge();
    if (!b) return null;
    try {
      const parsed = JSON.parse(b.status() || '{}');
      state.phoneStatus = parsed;
      return parsed;
    } catch { return state.phoneStatus || null; }
  }

  function syncPhoneServer() {
    const b = phoneBridge();
    if (!b || typeof b.syncServer !== 'function') return;
    try { b.syncServer(location.origin || '', document.cookie || ''); } catch {}
  }

  let spoolDraining = false;
  let spoolDrainAgain = false;
  async function drainPhoneSpool() {
    const b = phoneBridge();
    if (!b || typeof b.pendingSpool !== 'function') return;
    if (spoolDraining) { spoolDrainAgain = true; return; }
    const st = readPhoneStatus();
    if (!st || st.canUploadDirect) return;
    // Newer Android APKs own a single headless Anywhere background uploader
    // inside MeetingRecorderService so calls sync even with Chattering closed.
    // Just nudge it instead of racing a second drain loop from the UI WebView.
    if (st.bgUploader) {
      if (typeof b.kickUpload === 'function' && (st.queuedChunks > 0 || st.pendingSessions > 0 || st.mode === 'recording')) {
        try { b.kickUpload(); } catch {}
      }
      return;
    }
    spoolDraining = true;
    spoolDrainAgain = false;
    let finishedAny = false;
    try {
      const list = JSON.parse(b.pendingSpool() || '[]');
      for (const s of list) {
        if (!s || !s.localId) continue;
        try {
          let remoteId = s.remoteId && s.remoteId !== 'null' ? s.remoteId : null;
          if (s.discarded) {
            if (remoteId) await post('/api/meetings/discard', { id: remoteId }).catch(() => {});
            b.ackSpoolDone(s.localId);
            finishedAny = true;
            continue;
          }
          if (!remoteId) {
            if (s.finished && !(s.chunks && s.chunks.length)) {
              b.ackSpoolDone(s.localId);
              continue;
            }
            const startPayload = {
              title: s.title || 'Meeting',
              sourceApp: s.sourceApp || 'Phone',
              machine: s.machine || 'Android',
              captureMode: s.captureMode || 'auto',
            };
            if (s.startedAt) startPayload.startedAt = s.startedAt;
            const created = await post('/api/meetings/start', startPayload);
            remoteId = created && created.meeting && created.meeting.id;
            if (!remoteId) continue;
            b.setSpoolRemoteId(s.localId, remoteId);
          }
          let remoteStopped = false;
          for (const c of (s.chunks || [])) {
            const pcmBase64 = b.readSpoolPcm(s.localId, c.pcmName);
            if (pcmBase64) {
              const chunkResp = await post('/api/meetings/chunk', {
                id: remoteId,
                track: c.track || 'mic',
                startSec: Number(c.startSec) || 0,
                endSec: Number(c.endSec) || 0,
                isSpeech: c.isSpeech !== false,
                pcmBase64,
              });
              if (chunkResp && chunkResp.remoteStopped) {
                if (typeof b.onRemoteStop === 'function') b.onRemoteStop(s.localId, remoteId);
                else b.ackSpoolDone(s.localId);
                remoteStopped = true;
                finishedAny = true;
                break;
              }
            }
            b.ackSpoolChunk(s.localId, c.metaName, c.pcmName);
          }
          if (remoteStopped) continue;
          // Re-read phone status fresh AFTER chunk uploads (call may have ended mid-upload!)
          const liveSt = readPhoneStatus() || st;
          const stillRec = liveSt.mode === 'recording' && liveSt.localId === s.localId;
          if (s.finished && !stillRec) {
            await post('/api/meetings/finish', { id: remoteId, endedAt: s.endedAt || new Date().toISOString() });
            b.ackSpoolDone(s.localId);
            finishedAny = true;
          }
        } catch {}
      }
    } catch {} finally {
      spoolDraining = false;
      readPhoneStatus();
      if (finishedAny) {
        loadList(true).then(() => { if (onPage() && state.screen && state.screen.kind === 'list') renderList(); }).catch(() => {});
      }
      if (spoolDrainAgain) {
        spoolDrainAgain = false;
        setTimeout(() => drainPhoneSpool().catch(() => {}), 250);
      }
    }
  }

  window.chatteringPhoneMeetingStatus = function (st) {
    if (st && typeof st === 'object') state.phoneStatus = st;
    else readPhoneStatus();
    updateRailRecDot();
    const ps = state.phoneStatus;
    if (ps && !ps.canUploadDirect && !ps.bgUploader && (ps.queuedChunks > 0 || ps.pendingSessions > 0 || ps.mode === 'recording')) {
      drainPhoneSpool().catch(() => {});
    }
    if (onPage() && state.screen && state.screen.kind === 'list') renderList();
  };

  async function importAudioFile(file) {
    if (!file) return;
    if (file.size > 70 * 1024 * 1024) {
      return errToast('Audio file is over 70 MB — please trim or compress it first.');
    }
    toast(`Importing ${file.name}…`);
    try {
      const buf = await file.arrayBuffer();
      const b64 = bytesToBase64(new Uint8Array(buf));
      const baseTitle = file.name.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim() || 'Imported audio';
      const r = await post('/api/meetings/import', {
        title: baseTitle,
        sourceApp: 'Imported audio',
        fileName: file.name,
        audioBase64: b64,
      });
      toast('Audio imported — transcribing & clustering voices on lambda…');
      await loadList(true);
      if (r && r.meeting && r.meeting.id) open(r.meeting.id);
    } catch (e) {
      errToast('Import failed: ' + e.message);
    }
  }

  const onPage = () => typeof viewKind !== 'undefined' && viewKind === 'meetings';

  async function loadList(force = false) {
    if (!force && state.listData && Date.now() - state.listAt < 2500) return state.listData;
    const d = await api('/api/meetings');
    state.listData = d;
    state.listAt = Date.now();
    updateRailRecDot();
    return d;
  }

  async function loadItem(id) {
    const d = await api('/api/meetings/item?id=' + encodeURIComponent(id));
    state.detail = d;
    return d;
  }

  const STALE_REC_MS = 3 * 60 * 1000;
  function isStaleRecording(m, devices) {
    if (!m || m.status !== 'recording') return false;
    if (state.browserRec && state.browserRec.id === m.id) return false;
    if (state.phoneStatus && state.phoneStatus.mode === 'recording' && state.phoneStatus.meetingId === m.id) return false;
    if ((devices || []).some(d => d.mode === 'recording' && d.meetingId === m.id)) return false;
    const t = Date.parse(m.updatedAt || m.startedAt || '');
    return Number.isFinite(t) && (Date.now() - t) > STALE_REC_MS;
  }

  function updateRailRecDot() {
    const devices = (state.listData && state.listData.devices) || [];
    const items = (state.listData && state.listData.items) || [];
    if (typeof window.recordSpaceProjectCounts === 'function' && state.listData && Array.isArray(state.listData.items)) {
      window.recordSpaceProjectCounts('meetings', items);
    }
    const phoneRec = !!(state.phoneStatus && state.phoneStatus.mode === 'recording');
    const live = !!(state.browserRec || phoneRec || devices.some(d => d.mode === 'recording') || items.some(m => m.status === 'recording' && !isStaleRecording(m, devices)));
    if (typeof window.updateSpaceBadges === 'function') {
      window.updateSpaceBadges({ recording: live });
    }
  }

  // ---- play 5s voice sample ----
  function playVoiceSample(voiceId) {
    try { if (activePlayer && activePlayer.wantPlay) activePlayer.pause(); } catch {}
    try { if (state.sampleAudio) { state.sampleAudio.pause(); state.sampleAudio = null; } } catch {}
    const a = new Audio('/api/meetings/voices/sample?id=' + encodeURIComponent(voiceId) + '&t=' + Date.now());
    state.sampleAudio = a;
    a.play().catch(e => errToast('Could not play voice sample: ' + e.message));
  }

  // ---- browser fallback recorder (mic + optional tab audio) ----
  async function startBrowserRecording({ withSystemTab = false, title = 'Browser recording' } = {}) {
    if (state.browserRec) return errToast('Already recording in this browser.');
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      return errToast('Microphone recording needs HTTPS or localhost.');
    }
    let micStream = null, sysStream = null;
    try {
      micStream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (withSystemTab && navigator.mediaDevices.getDisplayMedia) {
        try {
          sysStream = await navigator.mediaDevices.getDisplayMedia({ audio: true, video: true });
          // Stop video tracks immediately; we only want the tab/system audio
          sysStream.getVideoTracks().forEach(t => t.stop());
          if (!sysStream.getAudioTracks().length) sysStream = null;
        } catch { sysStream = null; }
      }
      const created = await post('/api/meetings/start', {
        title,
        sourceApp: sysStream ? 'Browser call' : 'Browser microphone',
        captureMode: 'browser',
      });
      const id = created.meeting.id;
      const startedMs = Date.now();
      const ctx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 16000 });
      const streams = [{ track: 'mic', stream: micStream }];
      if (sysStream) streams.push({ track: 'system', stream: sysStream });
      const actualRate = ctx.sampleRate || 16000;

      const cleanups = [];
      for (const { track, stream } of streams) {
        const src = ctx.createMediaStreamSource(stream);
        const proc = ctx.createScriptProcessor(4096, 1, 1);
        let chunks = [], samples = 0, emittedSamples16k = 0;
        const flush = async () => {
          if (!samples) return;
          const totalIn = samples;
          const merged = new Float32Array(totalIn);
          let off = 0;
          for (const f of chunks) { merged.set(f, off); off += f.length; }
          chunks = []; samples = 0;

          // Linearly resample to 16 kHz if the browser ignored the 16 kHz AudioContext hint
          const ratio = actualRate / 16000;
          const outLen = Math.max(1, Math.round(totalIn / ratio));
          const pcm = new Int16Array(outLen);
          let sumSq = 0;
          if (Math.abs(ratio - 1) < 0.001) {
            for (let i = 0; i < outLen; i++) {
              const s = Math.max(-1, Math.min(1, merged[i]));
              const v = s < 0 ? s * 32768 : s * 32767;
              pcm[i] = v;
              sumSq += v * v;
            }
          } else {
            for (let i = 0; i < outLen; i++) {
              const pos = i * ratio;
              const lo = Math.min(totalIn - 1, Math.floor(pos));
              const hi = Math.min(totalIn - 1, lo + 1);
              const frac = pos - lo;
              const s = Math.max(-1, Math.min(1, merged[lo] * (1 - frac) + merged[hi] * frac));
              const v = s < 0 ? s * 32768 : s * 32767;
              pcm[i] = v;
              sumSq += v * v;
            }
          }
          const startSec = emittedSamples16k / 16000;
          emittedSamples16k += outLen;
          const endSec = emittedSamples16k / 16000;
          const rms = Math.sqrt(sumSq / Math.max(1, outLen));
          const b64 = bytesToBase64(new Uint8Array(pcm.buffer));
          try {
            await post('/api/meetings/chunk', { id, track, startSec, endSec, isSpeech: rms >= 160, pcmBase64: b64 });
          } catch {}
        };
        proc.onaudioprocess = ev => {
          const data = ev.inputBuffer.getChannelData(0);
          chunks.push(new Float32Array(data));
          samples += data.length;
          if (samples >= actualRate * 6) flush();
        };
        src.connect(proc);
        proc.connect(ctx.destination);
        cleanups.push(async () => {
          proc.disconnect(); src.disconnect();
          await flush();
          stream.getTracks().forEach(t => t.stop());
        });
      }

      state.browserRec = {
        id,
        startedAt: new Date(startedMs).toISOString(),
        async stop(discard = false) {
          state.browserRec = null;
          updateRailRecDot();
          for (const c of cleanups) await c().catch(() => {});
          try { await ctx.close(); } catch {}
          if (discard) await post('/api/meetings/discard', { id }).catch(() => {});
          else await post('/api/meetings/finish', { id }).catch(() => {});
        },
      };
      updateRailRecDot();
      open(id);
    } catch (e) {
      if (micStream) micStream.getTracks().forEach(t => t.stop());
      if (sysStream) sysStream.getTracks().forEach(t => t.stop());
      errToast('Could not start recording: ' + e.message);
    }
  }

  function bytesToBase64(u8) {
    let bin = '';
    const step = 0x8000;
    for (let i = 0; i < u8.length; i += step) bin += String.fromCharCode.apply(null, u8.subarray(i, i + step));
    return btoa(bin);
  }

  // ---- routes ----
  function describe(hash) {
    if (hash === 'meetings=voices') return { kind: 'meetings', title: 'voice clusters' };
    if (hash.startsWith('meetings=')) {
      let id = hash.slice(9); try { id = decodeURIComponent(id); } catch {}
      const it = (state.listData && state.listData.items.find(x => x.id === id)) || (state.detail && state.detail.meeting.id === id ? state.detail.meeting : null);
      return { kind: 'meetings', title: 'meeting · ' + ((it && it.title) || id) };
    }
    return { kind: 'meetings', title: 'meetings' };
  }

  function dispatch(hash) {
    if (hash === 'meetings=voices') return showVoices();
    if (hash.startsWith('meetings&')) {
      const params = new URLSearchParams(hash.slice('meetings&'.length));
      const proj = params.get('project') || '';
      if (proj) state.filters.project = proj;
      return showList({ hash });
    }
    if (hash.startsWith('meetings=')) {
      let id = hash.slice(9); try { id = decodeURIComponent(id); } catch {}
      return showItem(id);
    }
    return showList();
  }

  function open(id) {
    location.hash = id ? '#meetings=' + encodeURIComponent(id) : '#meetings';
  }
  function currentId() {
    return state.screen && state.screen.kind === 'item' ? state.screen.id : '';
  }

  // ---- Screen 1: Meetings list ----
  async function showList({ hash = 'meetings' } = {}) {
    if (activePlayer && !activePlayer.isBeside) disposeAudioPlayer();
    call('markSettingsClosed');
    call('setRoute', 'meetings', hash || 'meetings');
    state.screen = { kind: 'list' };
    syncPhoneServer();
    readPhoneStatus();
    if (!state.listData) view().innerHTML = '<div class="empty">opening meetings…</div>';
    else renderList();
    try { await loadList(true); } catch (e) {
      if (onPage() && state.screen && state.screen.kind === 'list') view().innerHTML = `<div class="empty">${h(e.message)}</div>`;
      return;
    }
    drainPhoneSpool().catch(() => {});
    if (onPage() && state.screen && state.screen.kind === 'list') renderList();
  }

  function renderPhoneBanner() {
    if (!phoneBridge()) return '';
    const ps = readPhoneStatus();
    if (!ps) return '';
    const machine = ps.machine || 'This phone';
    if (ps.mode === 'recording') {
      const kindLabel = ps.captureKind === 'cellular' ? 'dual-track phone call'
        : ps.captureKind === 'voip' ? 'dual-track call audio' : 'in-person mic';
      return `<div class="mt-live-banner">
        <div>
          <span class="mt-live-dot"></span><strong>Recording · ${h(ps.sourceApp || ps.title || 'Call')}</strong>
          <span class="mt-dim"> on ${h(machine)} (${h(kindLabel)})</span>
          ${ps.queuedChunks ? `<span class="mt-dim"> · syncing ${ps.queuedChunks}</span>` : ''}
        </div>
        <div class="mt-head-actions">
          ${ps.meetingId ? `<button type="button" class="mt-btn mt-btn-primary" data-mt-open="${h(ps.meetingId)}">Open notes</button>` : ''}
          <button type="button" class="mt-btn" data-mt-phone-stop="1">Stop &amp; enhance</button>
          <button type="button" class="mt-btn mt-btn-danger" data-mt-phone-discard="1">Discard</button>
        </div>
      </div>`;
    }

    let dotCls = 'mt-live-dot mt-warn-dot';
    let msg = '';
    let shizukuBtn = '';
    if (ps.shizukuBound) {
      dotCls = 'mt-live-dot mt-ready-dot';
      msg = ps.autoRecord
        ? 'auto-recording phone calls, Messenger &amp; VoIP via Shizuku'
        : 'Shizuku ready (auto-record paused)';
      if (ps.shizukuSleeping) {
        msg += ' · wake Shizuku from Deep Sleep so it survives reboots';
      }
    } else if (ps.shizukuRunning && ps.shizukuPermitted) {
      if (ps.shizukuSleeping) {
        msg = 'Shizuku is in Deep Sleep — tap Wake Shizuku once (and remove it from Deep sleeping apps)';
        shizukuBtn = '<button type="button" class="mt-btn mt-btn-primary" data-mt-phone-shizuku-open="1">Wake Shizuku</button>';
      } else {
        msg = 'connecting to Shizuku call-capture service…';
      }
    } else if (ps.shizukuRunning && !ps.shizukuPermitted) {
      if (ps.shizukuSleeping) {
        msg = 'Shizuku is in Deep Sleep — open Shizuku once to wake it, then tap Allow';
        shizukuBtn = '<button type="button" class="mt-btn mt-btn-primary" data-mt-phone-shizuku-open="1">Wake Shizuku</button>';
      } else {
        msg = 'Shizuku is running — tap Allow once to auto-record calls';
        shizukuBtn = '<button type="button" class="mt-btn mt-btn-primary" data-mt-phone-shizuku-perm="1">Allow Shizuku</button>';
      }
    } else if (ps.shizukuInstalled && !ps.shizukuRunning) {
      msg = ps.shizukuSleeping
        ? 'Shizuku is in Deep Sleep — open Shizuku once and remove it from Deep sleeping apps'
        : 'Shizuku is stopped — open Shizuku once to enable call capture';
      shizukuBtn = '<button type="button" class="mt-btn" data-mt-phone-shizuku-open="1">Open Shizuku</button>';
    } else {
      dotCls = 'mt-live-dot mt-ready-dot';
      msg = 'in-person mic ready (install Shizuku for phone &amp; Messenger calls)';
    }

    return `<div class="mt-live-banner mt-device-ready">
      <div>
        <span class="${dotCls}"></span><strong>${h(machine)}</strong>
        <span class="mt-dim"> · ${msg}</span>
        ${ps.queuedChunks ? `<span class="mt-dim"> · syncing ${ps.queuedChunks} queued chunk${ps.queuedChunks === 1 ? '' : 's'}…</span>` : ''}
        ${ps.lastError ? `<div class="mt-bad" style="font-size:var(--fs-micro);margin-top:3px">${h(ps.lastError)}</div>` : ''}
      </div>
      <div class="mt-head-actions">
        ${shizukuBtn}
        ${ps.shizukuInstalled ? `<label class="mt-toggle"><input type="checkbox" id="mtPhoneAutoChk"${ps.autoRecord ? ' checked' : ''}> Auto-record calls</label>` : ''}
        <button type="button" class="mt-btn mt-btn-primary" data-mt-phone-manual="1">● Record in-person</button>
      </div>
    </div>`;
  }

  function renderLiveBanner(data) {
    const parts = [];
    const phoneHtml = renderPhoneBanner();
    if (phoneHtml) parts.push(phoneHtml);
    const devices = (data && data.devices) || [];
    const activeDev = devices.find(d => d.mode === 'recording');
    const recMeeting = (data && data.items || []).find(m => m.status === 'recording');
    const phoneMid = state.phoneStatus && state.phoneStatus.mode === 'recording' ? state.phoneStatus.meetingId : null;
    if (state.browserRec) {
      parts.push(`<div class="mt-live-banner">
        <div><span class="mt-live-dot"></span><strong>Recording in browser</strong> <span class="mt-dim">· live Parakeet captions active</span></div>
        <div class="mt-head-actions">
          <button type="button" class="mt-btn mt-btn-primary" data-mt-open="${h(state.browserRec.id)}">Open notes</button>
          <button type="button" class="mt-btn" data-mt-browser-stop="1">Stop &amp; enhance</button>
          <button type="button" class="mt-btn mt-btn-danger" data-mt-browser-discard="1">Discard</button>
        </div>
      </div>`);
    } else if (activeDev) {
      const mid = activeDev.meetingId || (recMeeting && recMeeting.id);
      const label = activeDev.sourceApp || activeDev.title || (recMeeting && recMeeting.title) || 'Call';
      const machine = activeDev.machine || (recMeeting && recMeeting.machine) || '';
      parts.push(`<div class="mt-live-banner">
        <div><span class="mt-live-dot"></span><strong>Recording · ${h(label)}</strong>${machine ? ` <span class="mt-dim">on ${h(machine)}</span>` : ''}</div>
        <div class="mt-head-actions">
          ${mid ? `<button type="button" class="mt-btn mt-btn-primary" data-mt-open="${h(mid)}">Open notes</button>` : ''}
          <button type="button" class="mt-btn" data-mt-dev-cmd="stop">Stop &amp; enhance</button>
          <button type="button" class="mt-btn mt-btn-danger" data-mt-dev-cmd="discard">Discard</button>
        </div>
      </div>`);
    } else if (recMeeting && recMeeting.id !== phoneMid) {
      const stale = isStaleRecording(recMeeting, devices);
      const label = recMeeting.sourceApp || recMeeting.title || 'Call';
      const machine = recMeeting.machine || '';
      parts.push(`<div class="mt-live-banner${stale ? ' mt-device-ready' : ''}">
        <div><span class="mt-live-dot${stale ? ' mt-warn-dot' : ''}"></span><strong>${stale ? 'Unfinished recording' : 'Recording'} · ${h(label)}</strong>${machine ? ` <span class="mt-dim">on ${h(machine)}${stale ? ' · no audio recently' : ''}</span>` : ''}</div>
        <div class="mt-head-actions">
          <button type="button" class="mt-btn mt-btn-primary" data-mt-open="${h(recMeeting.id)}">Open notes</button>
          <button type="button" class="mt-btn" data-mt-finish-id="${h(recMeeting.id)}">${stale ? 'Finalize &amp; enhance' : 'Stop &amp; enhance'}</button>
          <button type="button" class="mt-btn mt-btn-danger" data-mt-discard-id="${h(recMeeting.id)}">Discard</button>
        </div>
      </div>`);
    } else if (devices.length) {
      const d = devices[0];
      const auto = !data.settings || data.settings.autoRecord !== false;
      parts.push(`<div class="mt-live-banner mt-device-ready">
        <div><span class="mt-live-dot mt-ready-dot"></span><strong>${h(d.machine)}</strong> <span class="mt-dim">· PipeWire watcher ${auto ? 'auto-recording Zoom, Meet, Slack &amp; Messenger' : 'watching for calls (prompt mode)'}</span></div>
        <div class="mt-head-actions">
          <button type="button" class="mt-btn" data-mt-dev-cmd="start">Record now on ${h(d.machine)}</button>
        </div>
      </div>`);
    }
    return parts.join('');
  }

  function renderList() {
    const data = state.listData;
    if (!data) return;
    const items = data.items || [];
    const voices = (data.voices && data.voices.voices) || [];
    const unnamedCount = voices.filter(v => !v.name && !v.isSelf).length;
    const fq = state.filters.q.trim().toLowerCase();
    const fp = state.filters.project;
    const fs = state.filters.speaker;

    const filtered = items.filter(m => {
      if (fp && !(m.projects || []).includes(fp)) return false;
      if (fs && !Object.values(m.speakers || {}).some(s => s && s.clusterId === fs)) return false;
      if (fq) {
        const hay = [m.title, m.summary, m.sourceApp, m.machine, ...Object.values(m.speakers || {}).map(s => s && s.name)].filter(Boolean).join(' ').toLowerCase();
        if (!hay.includes(fq)) return false;
      }
      return true;
    });

    const speakerOptions = voices.map(v => `<option value="${h(v.id)}"${fs === v.id ? ' selected' : ''}>${h(v.displayName)} (${v.meetingCount})</option>`).join('');
    const projOptions = (data.projects || []).map(p => `<option value="${h(p.name)}"${fp === p.name ? ' selected' : ''}>${h(p.title || p.name)}</option>`).join('');

    const rowsHtml = filtered.length ? `<ul class="mt-list">${filtered.map(m => {
      const spks = Object.values(m.speakers || {});
      const uniqueSpks = [];
      const seen = new Set();
      for (const s of spks) {
        const k = (s && (s.clusterId || s.name)) || '';
        if (!k || seen.has(k)) continue;
        seen.add(k);
        uniqueSpks.push(s);
      }
      const badge = m.status === 'recording' ? '<span class="mt-badge mt-badge-rec">REC</span>'
        : m.status === 'processing' ? '<span class="mt-badge mt-badge-proc">Processing…</span>'
        : m.transcriptRefining ? '<span class="mt-badge mt-badge-proc">Refining…</span>' : '';
      return `<li class="mt-row">
        <a class="mt-row-main" href="#meetings=${encodeURIComponent(m.id)}">
          <div class="mt-row-title">${badge}${h(m.title)}</div>
          <div class="mt-row-meta">
            <span>${h(ago(m.startedAt))}</span>
            <span>· ${h(fmtDur(m.durationSec || 0))}</span>
            ${m.sourceApp ? `<span>· ${h(m.sourceApp)}${m.machine ? ' (' + h(m.machine) + ')' : ''}</span>` : ''}
            ${m.hasRawNotes ? '<span>· has your notes</span>' : ''}
          </div>
          ${m.summary ? `<div class="mt-row-summary">${h(m.summary)}</div>` : ''}
        </a>
        <div class="mt-row-side">
          <div class="mt-row-chips">
            ${uniqueSpks.slice(0, 5).map(s => `<span class="mt-chip${s.isSelf ? ' mt-chip-self' : !s.named && !s.isSelf ? ' mt-chip-unnamed' : ''}">${h(s.name)}</span>`).join('')}
          </div>
          <div class="mt-row-chips">
            ${(m.projects || []).map(p => `<span class="mt-chip">${h(p)}</span>`).join('')}
            ${!m.projects.length && m.suggestedProjects && m.suggestedProjects[0]
              ? `<button type="button" class="mt-chip mt-chip-maybe" data-mt-link-proj="${h(m.id)}" data-proj="${h(m.suggestedProjects[0].project)}" title="Link to project ${h(m.suggestedProjects[0].project)}">+ ${h(m.suggestedProjects[0].project)}?</button>` : ''}
          </div>
        </div>
      </li>`;
    }).join('')}</ul>` : `<div class="mt-empty">
      <p><strong>No meetings yet${fq || fp || fs ? ' matching that filter' : ''}.</strong></p>
      <p class="mt-dim">Calls on DGX Spark (Zoom, Google Meet, Slack Huddle, Messenger) and on your phone (cellular &amp; Messenger via Shizuku) auto-record dual-track audio, transcribe with Parakeet, cluster voices with Sortformer + TitaNet, and appear here automatically.</p>
    </div>`;

    const hasPhone = !!phoneBridge();
    view().innerHTML = `<div class="mt-view">
      <div class="mt-head">
        <h1>Meetings</h1>
        <div class="mt-head-actions">
          <button type="button" class="mt-btn mt-btn-primary" id="mtNewNoteBtn">+ New note</button>
          ${hasPhone ? '' : '<button type="button" class="mt-btn" id="mtBrowserRecBtn">● Record in browser</button>'}
          <button type="button" class="mt-btn" id="mtImportAudioBtn" title="Import an audio file (m4a, mp3, wav, ogg, webm)">↑ Import audio</button>
          <input type="file" id="mtImportAudioInput" accept="audio/*,.m4a,.mp3,.wav,.ogg,.webm,.amr,.aac,.flac,.opus" hidden>
        </div>
      </div>
      ${renderLiveBanner(data)}
      <div class="mt-bar">
        <div class="mt-tabs" role="tablist">
          <button type="button" role="tab" aria-selected="true" data-mt-tab="list">Meetings<span class="mt-count">${items.length}</span></button>
          <button type="button" role="tab" aria-selected="false" data-mt-tab="voices">Voice clusters<span class="mt-count">${voices.length}${unnamedCount ? ' · ' + unnamedCount + ' unnamed' : ''}</span></button>
        </div>
        <div class="mt-filters">
          <input type="search" id="mtFilterQ" placeholder="Filter meetings…" value="${h(state.filters.q)}" aria-label="Filter meetings">
          <select id="mtFilterProj" aria-label="Filter by project"><option value="">All projects</option>${projOptions}</select>
          <select id="mtFilterSpk" aria-label="Filter by speaker"><option value="">All voices</option>${speakerOptions}</select>
        </div>
      </div>
      ${rowsHtml}
    </div>`;

    wireListEvents();
  }

  function wireListEvents() {
    const root = view();
    const newBtn = root.querySelector('#mtNewNoteBtn');
    if (newBtn) newBtn.onclick = async () => {
      try {
        const r = await post('/api/meetings/start', { title: 'Meeting notes', sourceApp: 'Manual note', captureMode: 'manual' });
        open(r.meeting.id);
      } catch (e) { errToast(e.message); }
    };
    const recBtn = root.querySelector('#mtBrowserRecBtn');
    if (recBtn) recBtn.onclick = () => startBrowserRecording({ withSystemTab: true });

    const impBtn = root.querySelector('#mtImportAudioBtn');
    const impIn = root.querySelector('#mtImportAudioInput');
    if (impBtn && impIn) {
      impBtn.onclick = () => { impIn.value = ''; impIn.click(); };
      impIn.onchange = () => { if (impIn.files && impIn.files[0]) importAudioFile(impIn.files[0]); };
    }

    const pb = phoneBridge();
    if (pb) {
      const autoChk = root.querySelector('#mtPhoneAutoChk');
      if (autoChk) autoChk.onchange = () => { try { pb.setAutoRecord(!!autoChk.checked); } catch {} };
      root.querySelectorAll('[data-mt-phone-shizuku-perm]').forEach(b => {
        b.onclick = () => { try { pb.requestShizukuPermission(); } catch {} };
      });
      root.querySelectorAll('[data-mt-phone-shizuku-open]').forEach(b => {
        b.onclick = () => { try { pb.openShizuku(); } catch {} };
      });
      root.querySelectorAll('[data-mt-phone-manual]').forEach(b => {
        b.onclick = () => { try { pb.startManual('In-person meeting'); } catch {} };
      });
      root.querySelectorAll('[data-mt-phone-stop]').forEach(b => {
        b.onclick = () => { try { pb.stop(); } catch {} };
      });
      root.querySelectorAll('[data-mt-phone-discard]').forEach(b => {
        b.onclick = () => { if (confirm('Discard this phone recording?')) { try { pb.discard(); } catch {} } };
      });
    }

    root.querySelectorAll('[data-mt-tab]').forEach(b => {
      b.onclick = () => {
        if (b.dataset.mtTab === 'voices') location.hash = '#meetings=voices';
        else location.hash = '#meetings';
      };
    });
    root.querySelectorAll('[data-mt-open]').forEach(b => { b.onclick = () => open(b.dataset.mtOpen); });
    root.querySelectorAll('[data-mt-browser-stop]').forEach(b => {
      b.onclick = async () => { if (state.browserRec) await state.browserRec.stop(false); await loadList(true); renderList(); };
    });
    root.querySelectorAll('[data-mt-browser-discard]').forEach(b => {
      b.onclick = async () => { if (state.browserRec) await state.browserRec.stop(true); await loadList(true); renderList(); };
    });
    root.querySelectorAll('[data-mt-dev-cmd]').forEach(b => {
      b.onclick = async () => {
        try {
          await post('/api/meetings/device-command', { action: b.dataset.mtDevCmd });
          toast(`Sent "${b.dataset.mtDevCmd}" to desktop recorder`);
        } catch (e) { errToast(e.message); }
      };
    });
    root.querySelectorAll('[data-mt-finish-id]').forEach(b => {
      b.onclick = async () => {
        const id = b.dataset.mtFinishId;
        b.disabled = true;
        try {
          await post('/api/meetings/finish', { id });
          toast('Finalizing & enhancing recording…');
          await loadList(true);
          renderList();
        } catch (e) { b.disabled = false; errToast(e.message); }
      };
    });
    root.querySelectorAll('[data-mt-discard-id]').forEach(b => {
      b.onclick = async () => {
        const id = b.dataset.mtDiscardId;
        if (!confirm('Discard this unfinished recording?')) return;
        b.disabled = true;
        try {
          await post('/api/meetings/discard', { id });
          toast('Recording discarded');
          await loadList(true);
          renderList();
        } catch (e) { b.disabled = false; errToast(e.message); }
      };
    });
    root.querySelectorAll('[data-mt-link-proj]').forEach(b => {
      b.onclick = async ev => {
        ev.preventDefault(); ev.stopPropagation();
        try {
          await post('/api/meetings/update', { id: b.dataset.mtLinkProj, projects: [b.dataset.proj] });
          toast('Linked to ' + b.dataset.proj);
          await loadList(true);
          renderList();
        } catch (e) { errToast(e.message); }
      };
    });
    const fq = root.querySelector('#mtFilterQ');
    if (fq) fq.oninput = () => { state.filters.q = fq.value; renderList(); const el = view().querySelector('#mtFilterQ'); if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length); } };
    const fp = root.querySelector('#mtFilterProj');
    if (fp) fp.onchange = () => { state.filters.project = fp.value; renderList(); };
    const fs = root.querySelector('#mtFilterSpk');
    if (fs) fs.onchange = () => { state.filters.speaker = fs.value; renderList(); };
  }

  // ---- Screen 2: Voice Clusters Directory (#meetings=voices) ----
  async function showVoices() {
    if (activePlayer && !activePlayer.isBeside) disposeAudioPlayer();
    call('markSettingsClosed');
    call('setRoute', 'meetings', 'meetings=voices');
    state.screen = { kind: 'voices' };
    view().innerHTML = '<div class="empty">loading voice clusters…</div>';
    try { await loadList(true); } catch (e) {
      if (onPage() && state.screen && state.screen.kind === 'voices') view().innerHTML = `<div class="empty">${h(e.message)}</div>`;
      return;
    }
    if (onPage() && state.screen && state.screen.kind === 'voices') renderVoices();
  }

  function renderVoices() {
    const data = state.listData;
    if (!data) return;
    const dir = data.voices || { voices: [], mergeSuggestions: [] };
    const voices = dir.voices || [];
    const merges = dir.mergeSuggestions || [];
    const byId = new Map((data.items || []).map(m => [m.id, m]));

    const mergeHtml = merges.length ? `<div class="mt-merge-bar">
      <h3>Possible same voice across meetings</h3>
      <div class="mt-merge-list">${merges.map(s => `<div class="mt-merge-item">
        <span><strong>${h(s.sourceName)}</strong> looks like <strong>${h(s.targetName)}</strong> <span class="mt-dim">(${Math.round(s.score * 100)}% voice match)</span></span>
        <span class="mt-head-actions">
          <button type="button" class="mt-btn" data-mt-play-sample="${h(s.sourceId)}">▶ ${h(s.sourceName)}</button>
          <button type="button" class="mt-btn" data-mt-play-sample="${h(s.targetId)}">▶ ${h(s.targetName)}</button>
          <button type="button" class="mt-btn mt-btn-primary" data-mt-merge-src="${h(s.sourceId)}" data-mt-merge-dst="${h(s.targetId)}">Merge</button>
        </span>
      </div>`).join('')}</div>
    </div>` : '';

    const cardsHtml = voices.length ? `<div class="mt-voices-grid">${voices.map(v => {
      const others = voices.filter(o => o.id !== v.id);
      const cls = v.isSelf ? 'mt-voice-card mt-voice-self' : !v.name ? 'mt-voice-card mt-voice-unnamed' : 'mt-voice-card';
      return `<div class="${cls}" data-voice-id="${h(v.id)}">
        <div class="mt-voice-head">
          <input type="text" class="mt-voice-name" value="${h(v.name || '')}" placeholder="${h(v.label)} — type name…" aria-label="Voice name">
          <button type="button" class="mt-btn" data-mt-voice-save="${h(v.id)}">Save</button>
        </div>
        <div class="mt-voice-meta">
          <span>${v.isSelf ? 'Your voice' : v.name ? 'Named' : 'Unnamed cluster'}</span>
          <span>· ${v.meetingCount} meeting${v.meetingCount === 1 ? '' : 's'}</span>
          <span>· ${h(fmtDur(v.totalTalkSec || 0))}</span>
          ${v.channels && v.channels.length ? `<span>· ${h(v.channels.join(', '))}</span>` : ''}
          <span>· ${v.exemplarCount} print${v.exemplarCount === 1 ? '' : 's'}</span>
        </div>
        <div class="mt-voice-actions">
          ${v.hasSample ? `<button type="button" class="mt-btn" data-mt-play-sample="${h(v.id)}">▶ Play ${v.sampleSecs ? Math.round(v.sampleSecs) + 's ' : ''}sample</button>` : '<span class="mt-faint">no sample clip yet</span>'}
          ${!v.isSelf && others.length ? `<select class="mt-merge-sel" data-mt-merge-pick="${h(v.id)}" aria-label="Merge into another voice"><option value="">Merge into…</option>${others.map(o => `<option value="${h(o.id)}">${h(o.displayName)}</option>`).join('')}</select>` : ''}
          ${!v.isSelf ? `<button type="button" class="mt-btn mt-btn-ghost mt-btn-danger" data-mt-voice-del="${h(v.id)}">Forget</button>` : ''}
        </div>
        ${v.meetings && v.meetings.length ? `<div class="mt-voice-meetings">${v.meetings.slice(-6).reverse().map(mid => {
          const m = byId.get(mid);
          return `<a href="#meetings=${encodeURIComponent(mid)}">${h((m && m.title) || mid)}</a>`;
        }).join('')}</div>` : ''}
      </div>`;
    }).join('')}</div>` : `<div class="mt-empty">No voice clusters yet. Once a meeting finishes processing on <code>lambda</code>, each speaker gets a TitaNet voice cluster and a 5-second audio clip so you can name them once across all past and future calls.</div>`;

    view().innerHTML = `<div class="mt-view">
      <div class="mt-head">
        <h1>Voice clusters</h1>
        <div class="mt-head-actions">
          <button type="button" class="mt-btn" data-mt-tab="list">← Meetings</button>
        </div>
      </div>
      <div class="mt-bar">
        <div class="mt-tabs" role="tablist">
          <button type="button" role="tab" aria-selected="false" data-mt-tab="list">Meetings<span class="mt-count">${(data.items || []).length}</span></button>
          <button type="button" role="tab" aria-selected="true" data-mt-tab="voices">Voice clusters<span class="mt-count">${voices.length}</span></button>
        </div>
      </div>
      ${mergeHtml}
      ${cardsHtml}
    </div>`;

    const root = view();
    root.querySelectorAll('[data-mt-tab]').forEach(b => {
      b.onclick = () => { location.hash = b.dataset.mtTab === 'voices' ? '#meetings=voices' : '#meetings'; };
    });
    root.querySelectorAll('[data-mt-play-sample]').forEach(b => { b.onclick = () => playVoiceSample(b.dataset.mtPlaySample); });
    root.querySelectorAll('[data-mt-voice-save]').forEach(b => {
      const save = async () => {
        const card = b.closest('.mt-voice-card');
        const input = card && card.querySelector('.mt-voice-name');
        try {
          await post('/api/meetings/voices/rename', { id: b.dataset.mtVoiceSave, name: input ? input.value : '' });
          toast('Voice updated across all meetings');
          await loadList(true);
          renderVoices();
        } catch (e) { errToast(e.message); }
      };
      b.onclick = save;
      const card = b.closest('.mt-voice-card');
      const input = card && card.querySelector('.mt-voice-name');
      if (input) input.onkeydown = ev => { if (ev.key === 'Enter') { ev.preventDefault(); save(); } };
    });
    root.querySelectorAll('[data-mt-merge-src]').forEach(b => {
      b.onclick = async () => {
        try {
          await post('/api/meetings/voices/merge', { sourceId: b.dataset.mtMergeSrc, targetId: b.dataset.mtMergeDst });
          toast('Merged voice clusters across meetings');
          await loadList(true);
          renderVoices();
        } catch (e) { errToast(e.message); }
      };
    });
    root.querySelectorAll('[data-mt-merge-pick]').forEach(sel => {
      sel.onchange = async () => {
        if (!sel.value) return;
        try {
          await post('/api/meetings/voices/merge', { sourceId: sel.dataset.mtMergePick, targetId: sel.value });
          toast('Merged voice clusters across meetings');
          await loadList(true);
          renderVoices();
        } catch (e) { errToast(e.message); }
      };
    });
    root.querySelectorAll('[data-mt-voice-del]').forEach(b => {
      b.onclick = async () => {
        if (!confirm('Forget this voice cluster? (Existing meeting transcripts stay intact.)')) return;
        try {
          await post('/api/meetings/voices/delete', { id: b.dataset.mtVoiceDel });
          toast('Voice cluster removed');
          await loadList(true);
          renderVoices();
        } catch (e) { errToast(e.message); }
      };
    });
  }

  // ---- Dual-track synchronized Meeting Audio Player ----
  const AUDIO_RATES = [0.75, 1, 1.25, 1.5, 2];
  const AUDIO_RATE_KEY = 'chattering.meetings.rate';
  const AUDIO_STEREO_KEY = 'chattering.meetings.stereo';
  const STEREO_PAN_AMOUNT = 0.25; // subtle constant-power ±0.25 pan (3.5 dB ILD, >70% audible in single earbud)
  const PLAY_SVG = '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M4 2.6v10.8a.6.6 0 0 0 .92.51l8.5-5.4a.6.6 0 0 0 0-1.02l-8.5-5.4A.6.6 0 0 0 4 2.6z"/></svg>';
  const PAUSE_SVG = '<svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><rect x="3.5" y="2.5" width="3.2" height="11" rx="0.8"/><rect x="9.3" y="2.5" width="3.2" height="11" rx="0.8"/></svg>';
  const MIXER_SVG = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><path d="M2.5 4.5h11M2.5 11.5h11"/><circle cx="6" cy="4.5" r="1.7" fill="var(--bg)"/><circle cx="10.5" cy="11.5" r="1.7" fill="var(--bg)"/></svg>';

  const isIOSWebKit = (() => {
    try {
      const ua = navigator.userAgent || '';
      return /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    } catch { return false; }
  })();

  function loadSavedRate() {
    try {
      const v = Number(localStorage.getItem(AUDIO_RATE_KEY));
      if (AUDIO_RATES.includes(v)) return v;
    } catch {}
    return 1;
  }

  function saveRate(v) {
    try { localStorage.setItem(AUDIO_RATE_KEY, String(v)); } catch {}
  }

  function loadSavedStereo() {
    try {
      const v = localStorage.getItem(AUDIO_STEREO_KEY);
      if (v === '0' || v === 'false') return false;
    } catch {}
    return true;
  }

  function saveStereo(on) {
    try { localStorage.setItem(AUDIO_STEREO_KEY, on ? '1' : '0'); } catch {}
  }

  function fmtRate(v) {
    return (Number(v) || 1) + '×';
  }

  function buildTimelineSegments(turns, track, duration) {
    const dur = Math.max(1, Number(duration) || 1);
    const minGap = dur * 0.003;
    const minSpan = Math.min(0.4, dur * 0.004);
    const raw = (turns || [])
      .filter(t => t && t.track === track && Number.isFinite(Number(t.t0)))
      .map(t => {
        const t0 = Math.max(0, Math.min(dur, Number(t.t0) || 0));
        const t1 = Math.max(t0 + minSpan, Math.min(dur, Number(t.t1) || (t0 + 0.4)));
        return { t0, t1 };
      })
      .sort((a, b) => a.t0 - b.t0);
    const out = [];
    for (const s of raw) {
      const prev = out[out.length - 1];
      if (prev && s.t0 <= prev.t1 + minGap) prev.t1 = Math.max(prev.t1, s.t1);
      else out.push({ t0: s.t0, t1: s.t1 });
    }
    return out;
  }

  function renderLaneSegs(segs, duration, cls) {
    const dur = Math.max(1, Number(duration) || 1);
    return segs.map(s => {
      const left = ((s.t0 / dur) * 100).toFixed(3);
      const width = Math.max(0.35, ((s.t1 - s.t0) / dur) * 100).toFixed(3);
      return `<span class="mt-tl-seg mt-tl-seg-${cls}" style="left:${left}%;width:${width}%"></span>`;
    }).join('');
  }

  function speakersAtTime(turns, sec) {
    const names = [];
    const seen = new Set();
    for (const t of (turns || [])) {
      if (!t || !t.speakerName) continue;
      const t0 = Number(t.t0) || 0;
      const t1 = Math.max(t0 + 0.5, Number(t.t1) || (t0 + 0.5));
      if (sec >= t0 - 0.25 && sec <= t1 + 0.25 && !seen.has(t.speakerName)) {
        seen.add(t.speakerName);
        names.push(t.speakerName);
      }
    }
    return names;
  }

  function scrollTurnIntoBox(box, el, { smooth = false } = {}) {
    if (!box || !el) return;
    const br = box.getBoundingClientRect();
    const er = el.getBoundingClientRect();
    if (er.top >= br.top + 8 && er.bottom <= br.bottom - 8) return;
    const target = box.scrollTop + (er.top - br.top) - Math.max(16, (box.clientHeight - er.height) * 0.35);
    const top = Math.max(0, Math.min(box.scrollHeight - box.clientHeight, target));
    if (smooth && typeof box.scrollTo === 'function') {
      try { box.scrollTo({ top, behavior: 'smooth' }); return; } catch {}
    }
    box.scrollTop = top;
  }

  let activePlayer = null;

  function disposeAudioPlayer() {
    if (activePlayer) {
      activePlayer.dispose();
      activePlayer = null;
    }
  }

  function meetingAudioKey(m, isBeside) {
    const a = (m && m.audio) || {};
    return `${m.id}:${a.system ? (a.system.bytes || 1) : 0}:${a.mic ? (a.mic.bytes || 1) : 0}:${a.canMix ? 1 : 0}:${isBeside ? 1 : 0}`;
  }

  function createAudioPlayer(meeting, isBeside) {
    const a = meeting.audio || {};
    const hasSystem = !!a.system;
    const hasMic = !!a.mic;
    const hasBoth = hasSystem && hasMic;
    const canServerMix = !!(hasBoth && a.canMix);
    const singleTrack = hasSystem ? 'system' : 'mic';
    const useSingleStream = !hasBoth || (isIOSWebKit && canServerMix);

    const trackUrl = (track, download = false) =>
      `/api/meetings/audio?id=${encodeURIComponent(meeting.id)}&track=${encodeURIComponent(track)}${download ? '&download=1' : ''}`;

    const baseGainOf = t => {
      const g = Number(a[t] && a[t].gain);
      return Number.isFinite(g) && g > 0.1 && g <= 4 ? g : 1;
    };
    const hasAutoLevels = hasBoth && (
      (a.system && Number.isFinite(Number(a.system.gain)) && Math.abs(Number(a.system.gain) - 1) >= 0.08) ||
      (a.mic && Number.isFinite(Number(a.mic.gain)) && Math.abs(Number(a.mic.gain) - 1) >= 0.08)
    );

    const ctrl = {
      key: meetingAudioKey(meeting, isBeside),
      meetingId: meeting.id,
      isBeside: !!isBeside,
      hasSystem,
      hasMic,
      hasBoth,
      canServerMix,
      useSingleStream,
      singleTrack,
      hasAutoLevels,
      mode: hasBoth ? 'both' : singleTrack,
      rate: loadSavedRate(),
      autoLevel: true,
      stereoSep: loadSavedStereo(),
      userGain: { system: 1, mic: 1 },
      mixerOpen: false,
      wantPlay: false,
      buffering: false,
      stallHeld: false,
      disposed: false,
      pos: 0,
      duration: Math.max(
        Number(a.system && a.system.secs) || 0,
        Number(a.mic && a.mic.secs) || 0,
        Number(meeting.durationSec) || 0,
        1
      ),
      els: { system: null, mic: null, single: null },
      audioCtx: null,
      webAudioFailed: false,
      nodes: { system: null, mic: null, single: null, panSystem: null, panMic: null, limiter: null },
      playSeq: 0,
      rafId: 0,
      bgTimer: 0,
      scrubbing: false,
      ui: null,
      lastManualScrollAt: 0,
      lastActiveTurnId: null,
      _cleanups: [],
    };

    const trackDur = el => {
      if (!el) return 0;
      const d = el.duration;
      return Number.isFinite(d) && d > 0 ? d : 0;
    };

    const recalcDuration = () => {
      const d = Math.max(
        trackDur(ctrl.els.system),
        trackDur(ctrl.els.mic),
        trackDur(ctrl.els.single),
        Number(a.system && a.system.secs) || 0,
        Number(a.mic && a.mic.secs) || 0,
        Number(meeting.durationSec) || 0,
        1
      );
      if (Math.abs(d - ctrl.duration) > 0.05) {
        ctrl.duration = d;
        ctrl.updateTimeUi();
      }
    };

    const allEls = () => {
      if (ctrl.useSingleStream) return ctrl.els.single ? [ctrl.els.single] : [];
      return [ctrl.els.system, ctrl.els.mic].filter(Boolean);
    };

    const isAudible = track => {
      if (!ctrl.hasBoth) return track === ctrl.singleTrack;
      return ctrl.mode === 'both' || ctrl.mode === track;
    };

    const effectiveGain = track => {
      if (!isAudible(track)) return 0;
      const base = (ctrl.hasAutoLevels && ctrl.autoLevel) ? baseGainOf(track) : 1;
      const user = Number(ctrl.userGain[track]);
      return Math.max(0, Math.min(4, base * (Number.isFinite(user) ? user : 1)));
    };

    const effectivePan = track => {
      // Gentle spatial separation in Both mode; auto-center when soloing one side.
      if (!ctrl.hasBoth || ctrl.mode !== 'both' || !ctrl.stereoSep) return 0;
      return track === 'system' ? STEREO_PAN_AMOUNT : -STEREO_PAN_AMOUNT;
    };

    const applyGains = (immediate = false) => {
      if (ctrl.audioCtx && !ctrl.webAudioFailed) {
        const now = ctrl.audioCtx.currentTime;
        const instant = immediate || ctrl.audioCtx.state !== 'running';
        const setParam = (param, val) => {
          if (!param) return;
          try {
            param.cancelScheduledValues(now);
            if (instant) param.setValueAtTime(val, now);
            else param.setTargetAtTime(val, now, 0.015);
          } catch {
            param.value = val;
          }
        };
        if (ctrl.useSingleStream) {
          const t = ctrl.mode === 'both' ? ctrl.singleTrack : ctrl.mode;
          setParam(ctrl.nodes.single && ctrl.nodes.single.gain, Math.max(0, Math.min(3, Number(ctrl.userGain[t]) || 1)));
          if (ctrl.els.single) { ctrl.els.single.muted = false; ctrl.els.single.volume = 1; }
        } else {
          setParam(ctrl.nodes.system && ctrl.nodes.system.gain, effectiveGain('system'));
          setParam(ctrl.nodes.mic && ctrl.nodes.mic.gain, effectiveGain('mic'));
          setParam(ctrl.nodes.panSystem && ctrl.nodes.panSystem.pan, effectivePan('system'));
          setParam(ctrl.nodes.panMic && ctrl.nodes.panMic.pan, effectivePan('mic'));
          if (ctrl.els.system) { ctrl.els.system.muted = false; ctrl.els.system.volume = 1; }
          if (ctrl.els.mic) { ctrl.els.mic.muted = false; ctrl.els.mic.volume = 1; }
        }
        return;
      }
      // Fallback without Web Audio API
      if (ctrl.useSingleStream && ctrl.els.single) {
        const t = ctrl.mode === 'both' ? ctrl.singleTrack : ctrl.mode;
        const g = Number(ctrl.userGain[t]);
        ctrl.els.single.muted = g <= 0.001;
        try { ctrl.els.single.volume = Math.max(0, Math.min(1, g)); } catch {}
      } else {
        for (const t of ['system', 'mic']) {
          const el = ctrl.els[t];
          if (!el) continue;
          const g = effectiveGain(t);
          el.muted = g <= 0.001;
          try { el.volume = Math.max(0, Math.min(1, g)); } catch {}
        }
      }
    };

    const ensureWebAudio = () => {
      if (ctrl.webAudioFailed || ctrl.audioCtx) return ctrl.audioCtx;
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) { ctrl.webAudioFailed = true; return null; }
      try {
        const ctx = new AC();
        const limiter = typeof ctx.createDynamicsCompressor === 'function' ? ctx.createDynamicsCompressor() : null;
        if (limiter) {
          limiter.threshold.value = -6;
          limiter.knee.value = 10;
          limiter.ratio.value = 12;
          limiter.attack.value = 0.004;
          limiter.release.value = 0.12;
          limiter.connect(ctx.destination);
        }
        const dest = limiter || ctx.destination;
        const wireEl = (key, el, panKey = null) => {
          if (!el) return;
          const src = ctx.createMediaElementSource(el);
          const gain = ctx.createGain();
          src.connect(gain);
          if (panKey && typeof ctx.createStereoPanner === 'function') {
            const pan = ctx.createStereoPanner();
            gain.connect(pan);
            pan.connect(dest);
            ctrl.nodes[panKey] = pan;
          } else {
            gain.connect(dest);
          }
          ctrl.nodes[key] = gain;
        };
        if (ctrl.useSingleStream) wireEl('single', ctrl.els.single);
        else {
          wireEl('system', ctrl.els.system, 'panSystem');
          wireEl('mic', ctrl.els.mic, 'panMic');
        }
        ctrl.audioCtx = ctx;
        ctrl.nodes.limiter = limiter;
        applyGains(true);
        return ctx;
      } catch {
        ctrl.webAudioFailed = true;
        return null;
      }
    };

    const inRangeEls = t => allEls().filter(el => {
      const d = trackDur(el);
      return d <= 0 || t < d - 0.05;
    });

    const masterEl = () => {
      if (ctrl.useSingleStream) return ctrl.els.single;
      const s = ctrl.els.system, m = ctrl.els.mic;
      const sd = trackDur(s), md = trackDur(m);
      const sOk = s && (sd <= 0 || ctrl.pos < sd - 0.05);
      const mOk = m && (md <= 0 || ctrl.pos < md - 0.05);
      if (ctrl.mode === 'mic' && mOk) return m;
      if (ctrl.mode === 'system' && sOk) return s;
      if (sOk && mOk) return md > sd ? m : s;
      return sOk ? s : (mOk ? m : (s || m));
    };

    const waitReady = (el, timeoutMs = 2500) => {
      if (!el || (!el.seeking && el.readyState >= 2)) return Promise.resolve();
      return new Promise(resolve => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          el.removeEventListener('canplay', check);
          el.removeEventListener('seeked', check);
          el.removeEventListener('loadeddata', check);
          el.removeEventListener('error', finish);
          resolve();
        };
        const check = () => {
          if (!el.seeking && el.readyState >= 2) finish();
        };
        const timer = setTimeout(finish, timeoutMs);
        el.addEventListener('canplay', check);
        el.addEventListener('seeked', check);
        el.addEventListener('loadeddata', check);
        el.addEventListener('error', finish, { once: true });
      });
    };

    const stopLoop = () => {
      if (ctrl.rafId) { cancelAnimationFrame(ctrl.rafId); ctrl.rafId = 0; }
      if (ctrl.bgTimer) { clearInterval(ctrl.bgTimer); ctrl.bgTimer = 0; }
    };

    const stepSync = () => {
      if (ctrl.disposed || !ctrl.wantPlay) { stopLoop(); return; }
      if (!ctrl.scrubbing) {
        const master = masterEl();
        if (master && Number.isFinite(master.currentTime)) {
          const t = Math.max(0, Math.min(ctrl.duration, master.currentTime));
          ctrl.pos = t;
          if (!ctrl.useSingleStream) {
            for (const other of allEls()) {
              if (other === master) continue;
              const od = trackDur(other);
              if (od > 0 && t >= od - 0.05) {
                if (!other.paused) other.pause();
              } else if (!other.seeking && other.readyState >= 2 && !ctrl.stallHeld) {
                const target = od > 0 ? Math.min(t, Math.max(0, od - 0.04)) : t;
                if (other.paused) {
                  try { other.currentTime = target; } catch {}
                  other.playbackRate = ctrl.rate;
                  other.play().catch(() => {});
                } else if (Math.abs(other.currentTime - target) > 0.045) {
                  try { other.currentTime = target; } catch {}
                }
              }
            }
          }
          ctrl.updateTimeUi();
          ctrl.syncTranscriptHighlight(t);
        }
      }
      ctrl.rafId = requestAnimationFrame(stepSync);
    };

    const startLoop = () => {
      stopLoop();
      ctrl.rafId = requestAnimationFrame(stepSync);
      ctrl.bgTimer = setInterval(() => {
        if (document.hidden && ctrl.wantPlay && !ctrl.disposed) stepSync();
      }, 250);
    };

    const mkAudioEl = (url, role) => {
      const el = new Audio();
      el.preload = 'metadata';
      el.src = url;
      el.playbackRate = ctrl.rate;
      const onMeta = () => recalcDuration();
      const onEnded = () => {
        if (ctrl.disposed || !ctrl.wantPlay) return;
        const stillGoing = allEls().some(o => o !== el && !o.paused && !o.ended && (trackDur(o) <= 0 || o.currentTime < trackDur(o) - 0.08));
        if (!stillGoing) {
          ctrl.wantPlay = false;
          ctrl.buffering = false;
          ctrl.stallHeld = false;
          ctrl.pos = ctrl.duration;
          stopLoop();
          ctrl.updatePlayUi();
          ctrl.updateTimeUi();
        }
      };
      const onWaiting = () => {
        if (ctrl.disposed || !ctrl.wantPlay || ctrl.useSingleStream) return;
        const d = trackDur(el);
        if (d > 0 && ctrl.pos >= d - 0.08) return;
        ctrl.stallHeld = true;
        ctrl.buffering = true;
        for (const o of allEls()) { if (o !== el && !o.paused) o.pause(); }
        ctrl.updatePlayUi();
      };
      const onReady = () => {
        if (ctrl.disposed || !ctrl.wantPlay || !ctrl.stallHeld) return;
        const needed = inRangeEls(ctrl.pos);
        if (needed.every(o => o.readyState >= 2 && !o.seeking)) {
          ctrl.stallHeld = false;
          ctrl.buffering = false;
          for (const o of needed) {
            const od = trackDur(o);
            const target = od > 0 ? Math.min(ctrl.pos, Math.max(0, od - 0.04)) : ctrl.pos;
            if (Math.abs(o.currentTime - target) > 0.05) { try { o.currentTime = target; } catch {} }
            o.playbackRate = ctrl.rate;
          }
          for (const o of needed) o.play().catch(() => {});
          ctrl.updatePlayUi();
        }
      };
      const onError = () => {
        if (role === 'single' && ctrl.wantPlay) {
          ctrl.wantPlay = false;
          ctrl.buffering = false;
          stopLoop();
          ctrl.updatePlayUi();
        }
      };
      el.addEventListener('loadedmetadata', onMeta);
      el.addEventListener('durationchange', onMeta);
      el.addEventListener('ended', onEnded);
      el.addEventListener('waiting', onWaiting);
      el.addEventListener('canplay', onReady);
      el.addEventListener('playing', onReady);
      el.addEventListener('error', onError);
      ctrl._cleanups.push(() => {
        el.removeEventListener('loadedmetadata', onMeta);
        el.removeEventListener('durationchange', onMeta);
        el.removeEventListener('ended', onEnded);
        el.removeEventListener('waiting', onWaiting);
        el.removeEventListener('canplay', onReady);
        el.removeEventListener('playing', onReady);
        el.removeEventListener('error', onError);
        try { el.pause(); el.removeAttribute('src'); el.load(); } catch {}
      });
      return el;
    };

    if (ctrl.useSingleStream) {
      const initTrack = ctrl.hasBoth ? 'mix' : ctrl.singleTrack;
      ctrl.els.single = mkAudioEl(trackUrl(initTrack), 'single');
    } else {
      ctrl.els.system = mkAudioEl(trackUrl('system'), 'system');
      ctrl.els.mic = mkAudioEl(trackUrl('mic'), 'mic');
    }
    applyGains(true);

    ctrl.play = async () => {
      if (ctrl.disposed) return;
      try { if (state.sampleAudio) { state.sampleAudio.pause(); state.sampleAudio = null; } } catch {}
      const seq = ++ctrl.playSeq;
      ctrl.wantPlay = true;
      ctrl.stallHeld = false;
      if (ctrl.pos >= ctrl.duration - 0.15) ctrl.pos = 0;

      const ctx = ensureWebAudio();
      if (ctx && ctx.state === 'suspended') {
        try { ctx.resume().catch(() => {}); } catch {}
      }
      applyGains(true);

      const needed = inRangeEls(ctrl.pos);
      if (!needed.length) {
        ctrl.pos = 0;
      }
      const active = inRangeEls(ctrl.pos);
      const needsSyncWait = active.length > 1 && active.some(el => el.readyState < 2 || el.seeking);

      for (const el of allEls()) {
        if (el.preload === 'metadata') el.preload = 'auto';
        el.playbackRate = ctrl.rate;
      }

      if (needsSyncWait) {
        ctrl.buffering = true;
        ctrl.updatePlayUi();
        // Synchronously touch play() inside the user gesture to unlock autoplay on all tracks,
        // then immediately pause until every active track is buffered at target pos.
        for (const el of active) {
          try {
            const p = el.play();
            if (p && typeof p.catch === 'function') p.catch(() => {});
          } catch {}
          el.pause();
        }
        await Promise.all(active.map(el => waitReady(el, 2500)));
        if (ctrl.disposed || seq !== ctrl.playSeq || !ctrl.wantPlay) return;
      }

      ctrl.buffering = false;
      let reseeked = false;
      for (const el of allEls()) {
        const d = trackDur(el);
        if (d > 0 && ctrl.pos >= d - 0.05) {
          el.pause();
          continue;
        }
        const target = d > 0 ? Math.min(ctrl.pos, Math.max(0, d - 0.04)) : ctrl.pos;
        if (Math.abs(el.currentTime - target) > 0.05) {
          try { el.currentTime = target; reseeked = true; } catch {}
        }
        el.playbackRate = ctrl.rate;
      }
      if (reseeked) {
        const waiting = inRangeEls(ctrl.pos).filter(el => el.seeking || el.readyState < 2);
        if (waiting.length) {
          await Promise.all(waiting.map(el => waitReady(el, 1500)));
          if (ctrl.disposed || seq !== ctrl.playSeq || !ctrl.wantPlay) return;
        }
      }
      const toStart = inRangeEls(ctrl.pos);
      const results = await Promise.allSettled(toStart.map(el => {
        try { return Promise.resolve(el.play()); } catch (e) { return Promise.reject(e); }
      }));
      if (ctrl.disposed || seq !== ctrl.playSeq || !ctrl.wantPlay) return;
      const anyOk = results.some(r => r.status === 'fulfilled');
      if (!anyOk && toStart.length) {
        ctrl.wantPlay = false;
        stopLoop();
        ctrl.updatePlayUi();
        return;
      }
      startLoop();
      ctrl.updatePlayUi();
      ctrl.updateTimeUi();
      ctrl.syncTranscriptHighlight(ctrl.pos);
    };

    ctrl.pause = () => {
      ctrl.playSeq++;
      ctrl.wantPlay = false;
      ctrl.buffering = false;
      ctrl.stallHeld = false;
      stopLoop();
      for (const el of allEls()) { try { el.pause(); } catch {} }
      ctrl.updatePlayUi();
    };

    ctrl.toggle = () => {
      if (ctrl.wantPlay) ctrl.pause();
      else ctrl.play();
    };

    ctrl.seek = (sec, { autoplay = false } = {}) => {
      if (ctrl.disposed) return;
      const t = Math.max(0, Math.min(ctrl.duration, Number(sec) || 0));
      ctrl.pos = t;
      for (const el of allEls()) {
        const d = trackDur(el);
        if (d > 0 && t >= d - 0.05) {
          el.pause();
          try { el.currentTime = Math.max(0, d - 0.02); } catch {}
        } else {
          try { el.currentTime = t; } catch {}
        }
      }
      ctrl.updateTimeUi();
      ctrl.syncTranscriptHighlight(t, { forceScroll: true });
      if (autoplay || ctrl.wantPlay) ctrl.play();
    };

    ctrl.skip = deltaSec => {
      ctrl.seek(ctrl.pos + deltaSec, { autoplay: false });
    };

    ctrl.setMode = nextMode => {
      if (!ctrl.hasBoth) return;
      if (!['both', 'system', 'mic'].includes(nextMode)) return;
      if (ctrl.mode === nextMode) return;
      ctrl.mode = nextMode;
      if (state.screen && state.screen.kind === 'item') state.screen.audioTrack = nextMode;

      if (ctrl.useSingleStream && ctrl.els.single) {
        const wasPlaying = ctrl.wantPlay;
        const savedPos = ctrl.pos;
        const apiTrack = nextMode === 'both' ? 'mix' : nextMode;
        const el = ctrl.els.single;
        el.pause();
        el.src = trackUrl(apiTrack);
        const onLoaded = () => {
          recalcDuration();
          const d = trackDur(el);
          try { el.currentTime = d > 0 ? Math.min(savedPos, Math.max(0, d - 0.04)) : savedPos; } catch {}
          el.playbackRate = ctrl.rate;
          if (wasPlaying && !ctrl.disposed) ctrl.play();
        };
        el.addEventListener('loadedmetadata', onLoaded, { once: true });
      } else {
        applyGains(false);
      }
      ctrl.updateModeUi();
    };

    ctrl.setRate = nextRate => {
      const r = AUDIO_RATES.includes(Number(nextRate)) ? Number(nextRate) : 1;
      ctrl.rate = r;
      saveRate(r);
      for (const el of allEls()) el.playbackRate = r;
      ctrl.updateRateUi();
    };

    ctrl.setUserGain = (track, val) => {
      const g = Math.max(0, Math.min(2, Number(val)));
      if (!Number.isFinite(g)) return;
      ctrl.userGain[track] = g;
      applyGains(false);
      ctrl.updateMixerUi();
    };

    ctrl.setAutoLevel = on => {
      ctrl.autoLevel = !!on;
      applyGains(false);
      ctrl.updateMixerUi();
    };

    ctrl.setStereoSep = on => {
      ctrl.stereoSep = !!on;
      saveStereo(ctrl.stereoSep);
      applyGains(false);
      ctrl.updateMixerUi();
    };

    ctrl.resetMixer = () => {
      ctrl.userGain.system = 1;
      ctrl.userGain.mic = 1;
      ctrl.autoLevel = true;
      ctrl.stereoSep = true;
      saveStereo(true);
      if (ctrl.hasBoth && ctrl.mode !== 'both') ctrl.setMode('both');
      else applyGains(false);
      ctrl.updateMixerUi();
    };

    ctrl.downloadInfo = () => {
      if (ctrl.hasBoth && ctrl.canServerMix) {
        return { url: trackUrl('mix', true), label: 'Download combined audio' };
      }
      const t = ctrl.hasBoth ? (ctrl.mode === 'mic' ? 'mic' : 'system') : ctrl.singleTrack;
      const lbl = t === 'mic' ? 'Download mic audio' : 'Download call audio';
      return { url: trackUrl(t, true), label: lbl };
    };

    ctrl.updatePlayUi = () => {
      if (!ctrl.ui || !ctrl.ui.playBtn) return;
      const btn = ctrl.ui.playBtn;
      btn.innerHTML = ctrl.wantPlay ? PAUSE_SVG : PLAY_SVG;
      btn.classList.toggle('is-playing', ctrl.wantPlay);
      btn.classList.toggle('is-loading', ctrl.buffering);
      btn.setAttribute('aria-label', ctrl.wantPlay ? 'Pause' : 'Play');
      btn.title = ctrl.wantPlay ? 'Pause (Space)' : 'Play (Space)';
    };

    ctrl.updateTimeUi = () => {
      if (!ctrl.ui) return;
      const pct = Math.max(0, Math.min(100, (ctrl.pos / Math.max(1, ctrl.duration)) * 100));
      if (ctrl.ui.timeEl) {
        ctrl.ui.timeEl.innerHTML = `${h(fmtTime(ctrl.pos))} <span class="mt-faint">/ ${h(fmtTime(ctrl.duration))}</span>`;
      }
      if (ctrl.ui.fillEl) ctrl.ui.fillEl.style.width = pct.toFixed(3) + '%';
      if (ctrl.ui.headEl) ctrl.ui.headEl.style.left = pct.toFixed(3) + '%';
      if (ctrl.ui.scrubEl) {
        ctrl.ui.scrubEl.setAttribute('aria-valuemax', String(Math.round(ctrl.duration)));
        ctrl.ui.scrubEl.setAttribute('aria-valuenow', String(Math.round(ctrl.pos)));
        ctrl.ui.scrubEl.setAttribute('aria-valuetext', `${fmtTime(ctrl.pos)} of ${fmtTime(ctrl.duration)}`);
      }
    };

    ctrl.updateModeUi = () => {
      if (!ctrl.ui || !ctrl.ui.root) return;
      ctrl.ui.root.dataset.mtMode = ctrl.mode;
      ctrl.ui.root.querySelectorAll('[data-mt-track]').forEach(b => {
        b.setAttribute('aria-pressed', String(b.dataset.mtTrack === ctrl.mode));
      });
      const sysLane = ctrl.ui.root.querySelector('.mt-tl-lane-sys');
      const micLane = ctrl.ui.root.querySelector('.mt-tl-lane-mic');
      const sysLbl = ctrl.ui.root.querySelector('[data-mt-lane-lbl="system"]');
      const micLbl = ctrl.ui.root.querySelector('[data-mt-lane-lbl="mic"]');
      if (sysLane) sysLane.classList.toggle('mt-tl-muted', ctrl.mode === 'mic');
      if (micLane) micLane.classList.toggle('mt-tl-muted', ctrl.mode === 'system');
      if (sysLbl) sysLbl.classList.toggle('mt-tl-muted', ctrl.mode === 'mic');
      if (micLbl) micLbl.classList.toggle('mt-tl-muted', ctrl.mode === 'system');
      const modeNote = ctrl.ui.root.querySelector('#mtAudioModeNote');
      if (modeNote) {
        modeNote.textContent = ctrl.mode === 'both'
          ? 'Both sides together'
          : (ctrl.mode === 'system' ? 'Call only · mic muted' : 'My mic only · call muted');
      }
      if (ctrl.ui.downloadLink) {
        const dl = ctrl.downloadInfo();
        ctrl.ui.downloadLink.href = dl.url;
        ctrl.ui.downloadLink.textContent = dl.label;
      }
    };

    ctrl.updateRateUi = () => {
      if (!ctrl.ui) return;
      if (ctrl.ui.rateBtn) ctrl.ui.rateBtn.textContent = fmtRate(ctrl.rate);
      if (ctrl.ui.rateMenu) {
        ctrl.ui.rateMenu.querySelectorAll('[data-mt-rate]').forEach(b => {
          const on = Number(b.dataset.mtRate) === ctrl.rate;
          b.classList.toggle('on', on);
          b.setAttribute('aria-checked', String(on));
        });
      }
    };

    ctrl.updateMixerUi = () => {
      if (!ctrl.ui) return;
      if (ctrl.ui.sysSlider) ctrl.ui.sysSlider.value = String(Math.round(ctrl.userGain.system * 100));
      if (ctrl.ui.micSlider) ctrl.ui.micSlider.value = String(Math.round(ctrl.userGain.mic * 100));
      if (ctrl.ui.sysVal) ctrl.ui.sysVal.textContent = Math.round(ctrl.userGain.system * 100) + '%';
      if (ctrl.ui.micVal) ctrl.ui.micVal.textContent = Math.round(ctrl.userGain.mic * 100) + '%';
      if (ctrl.ui.singleSlider) ctrl.ui.singleSlider.value = String(Math.round(ctrl.userGain[ctrl.singleTrack] * 100));
      if (ctrl.ui.singleVal) ctrl.ui.singleVal.textContent = Math.round(ctrl.userGain[ctrl.singleTrack] * 100) + '%';
      if (ctrl.ui.autoChk) ctrl.ui.autoChk.checked = ctrl.autoLevel;
      if (ctrl.ui.stereoChk) ctrl.ui.stereoChk.checked = ctrl.stereoSep;
      if (ctrl.ui.mixBtn) {
        ctrl.ui.mixBtn.classList.toggle('on', ctrl.mixerOpen);
        ctrl.ui.mixBtn.setAttribute('aria-expanded', String(ctrl.mixerOpen));
      }
      if (ctrl.ui.mixerEl) ctrl.ui.mixerEl.hidden = !ctrl.mixerOpen;
    };

    ctrl.syncTranscriptHighlight = (t, { forceScroll = false } = {}) => {
      const box = ctrl.ui && ctrl.ui.transcriptBox;
      if (!box || !box.isConnected) return;
      let firstActive = null;
      box.querySelectorAll('.mt-turn').forEach(el => {
        const t0 = Number(el.dataset.t0 || 0);
        const t1 = Math.max(t0 + 0.6, Number(el.dataset.t1 || (t0 + 0.6)));
        const active = (ctrl.wantPlay || ctrl.pos > 0) && t >= t0 - 0.12 && t <= t1 + 0.12;
        el.classList.toggle('mt-turn-playing', active);
        if (active && !firstActive) firstActive = el;
      });
      const activeId = firstActive ? firstActive.dataset.turnId : null;
      if (firstActive && (forceScroll || (ctrl.wantPlay && activeId !== ctrl.lastActiveTurnId && Date.now() - ctrl.lastManualScrollAt > 4000))) {
        scrollTurnIntoBox(box, firstActive, { smooth: !forceScroll });
      }
      ctrl.lastActiveTurnId = activeId;
    };

    ctrl.bindUi = (playerEl, transcriptBox, rawTurns) => {
      if (!playerEl) { ctrl.ui = null; return; }
      const ui = {
        root: playerEl,
        playBtn: playerEl.querySelector('#mtAudioPlay'),
        timeEl: playerEl.querySelector('#mtAudioTime'),
        scrubEl: playerEl.querySelector('#mtAudioScrub'),
        fillEl: playerEl.querySelector('#mtAudioFill'),
        headEl: playerEl.querySelector('#mtAudioHead'),
        tipEl: playerEl.querySelector('#mtAudioTip'),
        rateBtn: playerEl.querySelector('#mtAudioRate'),
        rateMenu: playerEl.querySelector('#mtAudioRateMenu'),
        mixBtn: playerEl.querySelector('#mtAudioMixBtn'),
        mixerEl: playerEl.querySelector('#mtAudioMixer'),
        sysSlider: playerEl.querySelector('#mtGainSys'),
        micSlider: playerEl.querySelector('#mtGainMic'),
        sysVal: playerEl.querySelector('#mtGainSysVal'),
        micVal: playerEl.querySelector('#mtGainMicVal'),
        singleSlider: playerEl.querySelector('#mtGainSingle'),
        singleVal: playerEl.querySelector('#mtGainSingleVal'),
        autoChk: playerEl.querySelector('#mtAutoLevelChk'),
        stereoChk: playerEl.querySelector('#mtStereoChk'),
        resetBtn: playerEl.querySelector('#mtMixReset'),
        downloadLink: playerEl.querySelector('#mtAudioDownload'),
        transcriptBox,
        rawTurns: rawTurns || [],
      };
      ctrl.ui = ui;

      if (transcriptBox) {
        const markScroll = () => { ctrl.lastManualScrollAt = Date.now(); };
        transcriptBox.addEventListener('wheel', markScroll, { passive: true });
        transcriptBox.addEventListener('touchstart', markScroll, { passive: true });
      }

      if (ui.playBtn) ui.playBtn.onclick = () => ctrl.toggle();
      playerEl.querySelectorAll('[data-mt-skip]').forEach(b => {
        b.onclick = () => ctrl.skip(Number(b.dataset.mtSkip) || 0);
      });
      playerEl.querySelectorAll('[data-mt-track]').forEach(b => {
        b.onclick = () => ctrl.setMode(b.dataset.mtTrack);
      });

      if (ui.rateBtn && ui.rateMenu) {
        ui.rateBtn.onclick = ev => {
          ev.stopPropagation();
          const open = ui.rateMenu.hidden;
          ui.rateMenu.hidden = !open;
          ui.rateBtn.setAttribute('aria-expanded', String(open));
        };
        ui.rateMenu.querySelectorAll('[data-mt-rate]').forEach(opt => {
          opt.onclick = ev => {
            ev.stopPropagation();
            ctrl.setRate(Number(opt.dataset.mtRate) || 1);
            ui.rateMenu.hidden = true;
            ui.rateBtn.setAttribute('aria-expanded', 'false');
            ui.rateBtn.focus();
          };
        });
        playerEl.addEventListener('focusout', () => setTimeout(() => {
          if (ui.rateMenu && !playerEl.contains(document.activeElement)) {
            ui.rateMenu.hidden = true;
            ui.rateBtn.setAttribute('aria-expanded', 'false');
          }
        }, 0));
      }

      if (ui.mixBtn && ui.mixerEl) {
        ui.mixBtn.onclick = () => {
          ctrl.mixerOpen = !ctrl.mixerOpen;
          ctrl.updateMixerUi();
        };
      }
      if (ui.sysSlider) ui.sysSlider.oninput = () => ctrl.setUserGain('system', Number(ui.sysSlider.value) / 100);
      if (ui.micSlider) ui.micSlider.oninput = () => ctrl.setUserGain('mic', Number(ui.micSlider.value) / 100);
      if (ui.singleSlider) ui.singleSlider.oninput = () => ctrl.setUserGain(ctrl.singleTrack, Number(ui.singleSlider.value) / 100);
      if (ui.autoChk) ui.autoChk.onchange = () => ctrl.setAutoLevel(ui.autoChk.checked);
      if (ui.stereoChk) ui.stereoChk.onchange = () => ctrl.setStereoSep(ui.stereoChk.checked);
      if (ui.resetBtn) ui.resetBtn.onclick = () => ctrl.resetMixer();

      if (ui.scrubEl) {
        const secFromEvent = ev => {
          const rect = ui.scrubEl.getBoundingClientRect();
          const frac = rect.width > 0 ? Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width)) : 0;
          return { frac, sec: frac * ctrl.duration };
        };
        const showTip = (frac, sec) => {
          if (!ui.tipEl) return;
          const who = speakersAtTime(ui.rawTurns, sec);
          ui.tipEl.textContent = who.length ? `${fmtTime(sec)} · ${who.join(' + ')}` : fmtTime(sec);
          ui.tipEl.style.left = Math.max(8, Math.min(92, frac * 100)).toFixed(1) + '%';
          ui.tipEl.hidden = false;
        };
        ui.scrubEl.addEventListener('pointermove', ev => {
          const { frac, sec } = secFromEvent(ev);
          showTip(frac, sec);
          if (ctrl.scrubbing) {
            ctrl.pos = sec;
            ctrl.updateTimeUi();
          }
        });
        ui.scrubEl.addEventListener('pointerleave', () => {
          if (!ctrl.scrubbing && ui.tipEl) ui.tipEl.hidden = true;
        });
        ui.scrubEl.addEventListener('pointerdown', ev => {
          if (ev.button && ev.button !== 0) return;
          ev.preventDefault();
          ctrl.scrubbing = true;
          try { ui.scrubEl.setPointerCapture(ev.pointerId); } catch {}
          ui.scrubEl.focus();
          const { frac, sec } = secFromEvent(ev);
          ctrl.pos = sec;
          ctrl.updateTimeUi();
          showTip(frac, sec);
        });
        const finishScrub = ev => {
          if (!ctrl.scrubbing) return;
          ctrl.scrubbing = false;
          try { ui.scrubEl.releasePointerCapture(ev.pointerId); } catch {}
          const { sec } = secFromEvent(ev);
          if (ui.tipEl) ui.tipEl.hidden = true;
          ctrl.seek(sec, { autoplay: false });
        };
        ui.scrubEl.addEventListener('pointerup', finishScrub);
        ui.scrubEl.addEventListener('pointercancel', finishScrub);
        ui.scrubEl.addEventListener('keydown', ev => {
          const step = ev.shiftKey ? 15 : 5;
          if (ev.key === ' ' || ev.key === 'Enter') { ev.preventDefault(); ctrl.toggle(); }
          else if (ev.key === 'ArrowLeft') { ev.preventDefault(); ctrl.skip(-step); }
          else if (ev.key === 'ArrowRight') { ev.preventDefault(); ctrl.skip(step); }
          else if (ev.key === 'Home') { ev.preventDefault(); ctrl.seek(0); }
          else if (ev.key === 'End') { ev.preventDefault(); ctrl.seek(ctrl.duration); }
        });
      }

      ctrl.updatePlayUi();
      ctrl.updateTimeUi();
      ctrl.updateModeUi();
      ctrl.updateRateUi();
      ctrl.updateMixerUi();
      ctrl.syncTranscriptHighlight(ctrl.pos);
    };

    ctrl.debugState = () => ({
      meetingId: ctrl.meetingId,
      mode: ctrl.mode,
      playing: ctrl.wantPlay,
      currentTime: Math.round(ctrl.pos * 1000) / 1000,
      duration: Math.round(ctrl.duration * 1000) / 1000,
      rate: ctrl.rate,
      hasBoth: ctrl.hasBoth,
      canServerMix: ctrl.canServerMix,
      dualStream: !ctrl.useSingleStream,
      autoLevel: ctrl.autoLevel,
      stereoSep: ctrl.stereoSep,
      userGain: { ...ctrl.userGain },
      tracks: Object.fromEntries(Object.entries(ctrl.els).filter(([, el]) => !!el).map(([k, el]) => [k, {
        paused: el.paused,
        currentTime: Math.round((el.currentTime || 0) * 1000) / 1000,
        readyState: el.readyState,
        muted: el.muted,
        playbackRate: el.playbackRate,
        gain: ctrl.nodes[k] ? Math.round(ctrl.nodes[k].gain.value * 100) / 100 : null,
        pan: (k === 'system' && ctrl.nodes.panSystem) ? Math.round(ctrl.nodes.panSystem.pan.value * 100) / 100
          : ((k === 'mic' && ctrl.nodes.panMic) ? Math.round(ctrl.nodes.panMic.pan.value * 100) / 100 : null),
      }])),
    });

    ctrl.dispose = () => {
      ctrl.disposed = true;
      ctrl.pause();
      for (const c of ctrl._cleanups) { try { c(); } catch {} }
      ctrl._cleanups = [];
      if (ctrl.audioCtx) {
        try { ctrl.audioCtx.close().catch(() => {}); } catch {}
        ctrl.audioCtx = null;
      }
      ctrl.ui = null;
    };

    return ctrl;
  }

  function ensureAudioPlayer(meeting, isBeside) {
    const hasAudio = !!(meeting && meeting.audio && (meeting.audio.mic || meeting.audio.system));
    if (!hasAudio) {
      disposeAudioPlayer();
      return null;
    }
    const key = meetingAudioKey(meeting, isBeside);
    if (activePlayer && activePlayer.key === key && !activePlayer.disposed) return activePlayer;
    disposeAudioPlayer();
    activePlayer = createAudioPlayer(meeting, isBeside);
    return activePlayer;
  }

  function renderAudioPlayerHtml(meeting, rawTurns, player) {
    if (!player) return '';
    const dur = Math.max(1, player.duration);
    const pct = Math.max(0, Math.min(100, (player.pos / dur) * 100)).toFixed(3);
    const sysSegs = player.hasSystem ? buildTimelineSegments(rawTurns, 'system', dur) : [];
    const micSegs = player.hasMic ? buildTimelineSegments(rawTurns, 'mic', dur) : [];
    const dl = player.downloadInfo();

    return `<div class="mt-audio-bar" id="mtAudioPlayer" data-mt-mode="${h(player.mode)}" data-mt-dual="${player.hasBoth ? '1' : '0'}">
      <div class="mt-audio-row">
        <button type="button" class="mt-play-btn${player.wantPlay ? ' is-playing' : ''}" id="mtAudioPlay" aria-label="${player.wantPlay ? 'Pause' : 'Play'}" title="${player.wantPlay ? 'Pause (Space)' : 'Play (Space)'}">${player.wantPlay ? PAUSE_SVG : PLAY_SVG}</button>
        <button type="button" class="mt-audio-step" data-mt-skip="-10" title="Back 10 seconds" aria-label="Back 10 seconds">-10s</button>
        <button type="button" class="mt-audio-step" data-mt-skip="10" title="Forward 10 seconds" aria-label="Forward 10 seconds">+10s</button>
        <span class="mt-audio-time" id="mtAudioTime">${h(fmtTime(player.pos))} <span class="mt-faint">/ ${h(fmtTime(dur))}</span></span>
        <span class="mt-audio-spacer"></span>
        <span class="mt-rate-wrap">
          <button type="button" class="mt-audio-ctl" id="mtAudioRate" aria-haspopup="menu" aria-expanded="false" title="Playback speed">${h(fmtRate(player.rate))}</button>
          <div class="mt-rate-menu" id="mtAudioRateMenu" role="menu" hidden>
            ${AUDIO_RATES.map(r => `<button type="button" role="menuitemradio" aria-checked="${r === player.rate}" data-mt-rate="${r}" class="${r === player.rate ? 'on' : ''}">${r}×</button>`).join('')}
          </div>
        </span>
        <button type="button" class="mt-audio-ctl${player.mixerOpen ? ' on' : ''}" id="mtAudioMixBtn" aria-expanded="${player.mixerOpen ? 'true' : 'false'}" title="${player.hasBoth && !player.useSingleStream ? 'Voice levels & download' : 'Volume & download'}" aria-label="${player.hasBoth && !player.useSingleStream ? 'Voice levels and download' : 'Volume and download'}">${MIXER_SVG}</button>
      </div>
      <div class="mt-tl-wrap">
        ${player.hasBoth ? `<div class="mt-tl-labels" aria-hidden="true">
          <span data-mt-lane-lbl="system" class="${player.mode === 'mic' ? 'mt-tl-muted' : ''}">Call</span>
          <span data-mt-lane-lbl="mic" class="${player.mode === 'system' ? 'mt-tl-muted' : ''}">Mic</span>
        </div>` : ''}
        <div class="mt-tl-scrub${player.hasBoth ? ' mt-tl-dual' : ''}" id="mtAudioScrub" role="slider" tabindex="0" aria-label="Meeting audio timeline" aria-valuemin="0" aria-valuemax="${Math.round(dur)}" aria-valuenow="${Math.round(player.pos)}" aria-valuetext="${h(fmtTime(player.pos))} of ${h(fmtTime(dur))}">
          ${player.hasBoth ? `
            <div class="mt-tl-lane mt-tl-lane-sys${player.mode === 'mic' ? ' mt-tl-muted' : ''}">${renderLaneSegs(sysSegs, dur, 'sys')}</div>
            <div class="mt-tl-lane mt-tl-lane-mic${player.mode === 'system' ? ' mt-tl-muted' : ''}">${renderLaneSegs(micSegs, dur, 'mic')}</div>
          ` : `
            <div class="mt-tl-lane mt-tl-lane-single">${renderLaneSegs(player.hasMic ? micSegs : sysSegs, dur, player.hasMic ? 'mic' : 'sys')}</div>
          `}
          <div class="mt-tl-fill" id="mtAudioFill" style="width:${pct}%"></div>
          <div class="mt-tl-head" id="mtAudioHead" style="left:${pct}%"></div>
          <div class="mt-tl-tip" id="mtAudioTip" hidden></div>
        </div>
      </div>
      ${player.hasBoth ? `<div class="mt-audio-tracks">
        <span class="mt-seg mt-audio-seg" role="group" aria-label="Audio tracks">
          <button type="button" data-mt-track="both" aria-pressed="${player.mode === 'both'}">Both</button>
          <button type="button" data-mt-track="system" aria-pressed="${player.mode === 'system'}"><span class="mt-track-dot mt-track-dot-sys" aria-hidden="true"></span>Call</button>
          <button type="button" data-mt-track="mic" aria-pressed="${player.mode === 'mic'}"><span class="mt-track-dot mt-track-dot-mic" aria-hidden="true"></span>My mic</button>
        </span>
        <span class="mt-audio-mode-note" id="mtAudioModeNote">${player.mode === 'both' ? 'Both sides together' : (player.mode === 'system' ? 'Call only · mic muted' : 'My mic only · call muted')}</span>
      </div>` : ''}
      <div class="mt-audio-mixer" id="mtAudioMixer"${player.mixerOpen ? '' : ' hidden'}>
        ${player.hasBoth && !player.useSingleStream ? `
          <label class="mt-mix-row">
            <span class="mt-mix-lbl">Call</span>
            <input type="range" id="mtGainSys" min="0" max="200" step="5" value="${Math.round(player.userGain.system * 100)}" aria-label="Call volume">
            <span class="mt-mix-val" id="mtGainSysVal">${Math.round(player.userGain.system * 100)}%</span>
          </label>
          <label class="mt-mix-row">
            <span class="mt-mix-lbl">My mic</span>
            <input type="range" id="mtGainMic" min="0" max="200" step="5" value="${Math.round(player.userGain.mic * 100)}" aria-label="My mic volume">
            <span class="mt-mix-val" id="mtGainMicVal">${Math.round(player.userGain.mic * 100)}%</span>
          </label>
        ` : `
          <label class="mt-mix-row">
            <span class="mt-mix-lbl">Volume</span>
            <input type="range" id="mtGainSingle" min="0" max="200" step="5" value="${Math.round(player.userGain[player.singleTrack] * 100)}" aria-label="Audio volume">
            <span class="mt-mix-val" id="mtGainSingleVal">${Math.round(player.userGain[player.singleTrack] * 100)}%</span>
          </label>
        `}
        <div class="mt-mix-foot">
          ${player.hasAutoLevels && !player.useSingleStream ? `<label class="mt-toggle mt-mix-auto"><input type="checkbox" id="mtAutoLevelChk"${player.autoLevel ? ' checked' : ''}> Auto-balance voices</label>` : ''}
          ${player.hasBoth && !player.useSingleStream ? `<label class="mt-toggle mt-mix-auto" title="Subtly pan Call slightly right and My mic slightly left when playing both"><input type="checkbox" id="mtStereoChk"${player.stereoSep ? ' checked' : ''}> Separate voices (L/R)</label>` : ''}
          <span class="mt-audio-spacer"></span>
          ${player.hasBoth && !player.useSingleStream ? `<button type="button" class="mt-btn mt-btn-ghost mt-mix-btn" id="mtMixReset">Reset</button>` : ''}
          <a class="mt-btn mt-btn-ghost mt-mix-btn" id="mtAudioDownload" href="${h(dl.url)}" download>${h(dl.label)}</a>
        </div>
      </div>
    </div>`;
  }

  window.addEventListener('hashchange', () => {
    if (!activePlayer || activePlayer.isBeside) return;
    const hash = String(location.hash || '').replace(/^#/, '');
    const expected = 'meetings=' + encodeURIComponent(activePlayer.meetingId);
    let decoded = '';
    if (hash.startsWith('meetings=')) {
      try { decoded = decodeURIComponent(hash.slice(9)); } catch { decoded = hash.slice(9); }
    }
    if (hash !== expected && decoded !== activePlayer.meetingId) {
      disposeAudioPlayer();
    }
  });

  // ---- Screen 3: Single Meeting Granola Workspace (#meetings=<id>) ----
  let notesSaveTimer = 0;

  async function showItem(id, { host = null } = {}) {
    if (!host) {
      call('markSettingsClosed');
      call('setRoute', 'meetings', 'meetings=' + encodeURIComponent(id));
    }
    if (activePlayer && activePlayer.meetingId !== id) disposeAudioPlayer();
    state.screen = {
      kind: 'item',
      id,
      host,
      noteMode: null, // auto-pick: 'raw' while recording or no enhanced yet, else 'enhanced'
      activeSpeakerKey: null,
      audioTrack: 'both',
      hlTurnId: null,
    };
    const target = host || view();
    target.innerHTML = '<div class="empty">loading meeting…</div>';
    try { await loadItem(id); } catch (e) {
      target.innerHTML = `<div class="empty">${h(e.message)}</div>`;
      return;
    }
    const d = state.detail;
    state.screen.noteMode = (d.meeting.status === 'recording' || !d.enhancedJson) ? 'raw' : 'enhanced';
    const aud = d.meeting.audio || {};
    state.screen.audioTrack = (aud.system && aud.mic) ? 'both' : (aud.mic && !aud.system ? 'mic' : 'system');
    renderItem();
  }

  function trackForSpeakerName(meeting, name) {
    if (!meeting || !name) return '';
    const lower = String(name).trim().toLowerCase();
    for (const s of Object.values(meeting.speakers || {})) {
      if (s && s.name && s.name.trim().toLowerCase() === lower && (s.track === 'mic' || s.track === 'system')) {
        return s.track;
      }
    }
    return '';
  }

  function renderEnhancedHtml(enhanced, meeting) {
    if (!enhanced) return '<div class="mt-empty">No enhanced notes yet. Click <strong>Enhance</strong> to merge your rough bullets with the diarized transcript.</div>';
    const secsHtml = (enhanced.sections || []).map(sec => `<div class="mt-sec">
      <h3>${h(sec.heading)}</h3>
      <ul>${(sec.items || []).map(it => {
        const cls = it.kind === 'human' ? 'mt-item-human' : 'mt-item-ai';
        const trk = it.quoteRef && it.quoteRef.speaker ? trackForSpeakerName(meeting, it.quoteRef.speaker) : '';
        const ref = it.quoteRef && it.quoteRef.t0 != null
          ? `<button type="button" class="mt-cite" data-mt-seek="${h(it.quoteRef.t0)}"${trk ? ` data-mt-seek-track="${h(trk)}"` : ''} title="Jump to transcript & audio at ${h(fmtTime(it.quoteRef.t0))}">${h(fmtTime(it.quoteRef.t0))}${it.quoteRef.speaker ? ' · ' + h(it.quoteRef.speaker) : ''}</button>`
          : '';
        return `<li class="${cls}">${h(it.text)}${ref}</li>`;
      }).join('')}</ul>
    </div>`).join('');

    const decHtml = (enhanced.decisions && enhanced.decisions.length)
      ? `<div class="mt-sec"><h3>Decisions</h3><ul>${enhanced.decisions.map(d => `<li class="mt-item-human">${h(d)}</li>`).join('')}</ul></div>` : '';

    const actHtml = (enhanced.actionItems && enhanced.actionItems.length)
      ? `<div class="mt-sec"><h3>Action items</h3><ul class="mt-actions-list">${enhanced.actionItems.map(a => {
        const trk = a.owner ? trackForSpeakerName(meeting, a.owner) : '';
        return `<li><span>☐</span><span>${a.owner ? `<span class="mt-owner">${h(a.owner)}:</span> ` : ''}${h(a.text)}${a.t0 != null ? `<button type="button" class="mt-cite" data-mt-seek="${h(a.t0)}"${trk ? ` data-mt-seek-track="${h(trk)}"` : ''}>${h(fmtTime(a.t0))}</button>` : ''}</span></li>`;
      }).join('')}</ul></div>` : '';

    return `<div class="mt-legend">
      <span class="mt-legend-human">Your notes (verbatim)</span>
      <span class="mt-legend-ai">AI-expanded from transcript</span>
      ${enhanced.model ? `<span class="mt-faint">· ${h(enhanced.model)}</span>` : ''}
    </div>
    ${enhanced.summary ? `<p class="mt-summary">${h(enhanced.summary)}</p>` : ''}
    ${secsHtml}${decHtml}${actHtml}`;
  }

  function renderSpeakerPopover(m, voices, activeKey) {
    if (!activeKey || !m.speakers || !m.speakers[activeKey]) return '';
    const spk = m.speakers[activeKey];
    const v = voices.find(x => x.id === spk.clusterId);
    const others = voices.filter(x => x.id !== spk.clusterId);
    return `<div class="mt-spk-popover">
      <div class="mt-spk-pop-row">
        <strong>${h(spk.name)}</strong>
        <span class="mt-dim">${h(fmtDur(spk.talkSec || 0))} · ${spk.track === 'mic' ? 'your mic' : 'call audio'}${spk.score ? ' · ' + Math.round(spk.score * 100) + '% match' : ''}</span>
        <button type="button" class="mt-btn mt-btn-ghost" id="mtSpkPopClose">✕</button>
      </div>
      <div class="mt-spk-pop-row">
        ${v && v.hasSample ? `<button type="button" class="mt-btn" data-mt-play-sample="${h(v.id)}">▶ Play sample</button>` : ''}
        <input type="text" id="mtSpkRenameInput" value="${h(v && v.name ? v.name : '')}" placeholder="Name this person across all meetings…">
        <button type="button" class="mt-btn mt-btn-primary" id="mtSpkRenameSave">Save name</button>
      </div>
      ${others.length ? `<div class="mt-spk-pop-row">
        <span class="mt-dim">Or reassign to existing person:</span>
        <select id="mtSpkReassignSel"><option value="">Choose person…</option>${others.map(o => `<option value="${h(o.id)}">${h(o.displayName)}</option>`).join('')}</select>
      </div>` : ''}
    </div>`;
  }

  function renderItem() {
    const sc = state.screen;
    const d = state.detail;
    if (!sc || sc.kind !== 'item' || !d) return;
    const target = sc.host || view();
    const m = d.meeting;
    const voices = (d.voices && d.voices.voices) || [];
    const recipes = d.recipes || [];
    const turns = mergeTurns(d.transcript || []);
    const isRec = m.status === 'recording';
    const isProc = m.status === 'processing';
    const hasAudio = !!(m.audio && (m.audio.mic || m.audio.system));
    const spkEntries = Object.entries(m.speakers || {});
    const projList = d.projects || [];
    const availableProjs = projList.filter(p => !(m.projects || []).includes(p.name));

    const prevBox = target.querySelector('#mtTranscriptBox');
    const prevScrollTop = prevBox ? prevBox.scrollTop : 0;
    const rawTurns = d.transcript || [];
    const player = ensureAudioPlayer(m, !!sc.host);

    const notesPaneBody = sc.noteMode === 'raw'
      ? `<textarea class="mt-notepad" id="mtRawNotes" placeholder="Jot messy bullets while you talk… when you click Enhance, your bullets stay prominent and Chattering expands the details from the transcript.">${h(d.rawNotes || '')}</textarea>`
      : `${renderEnhancedHtml(d.enhancedJson, m)}
         <div class="mt-reenhance-row">
           <input type="text" id="mtCustomFocus" placeholder="Optional focus for re-enhance (e.g. pull out pricing & risks)…">
           <button type="button" class="mt-btn" id="mtReenhanceBtn">Re-enhance</button>
         </div>`;

    const audioHtml = renderAudioPlayerHtml(m, rawTurns, player);

    target.innerHTML = `<div class="mt-view mt-view-wide${sc.host ? ' mt-beside' : ''}">
      <div class="mt-detail-head">
        <div class="mt-detail-top">
          ${sc.host ? '' : '<button type="button" class="mt-btn mt-btn-ghost" id="mtBackBtn">← Meetings</button>'}
          <input type="text" class="mt-title-input" id="mtTitleInput" value="${h(m.title)}" aria-label="Meeting title">
          <div class="mt-head-actions">
            ${isRec ? `<button type="button" class="mt-btn mt-btn-primary" id="mtStopBtn">■ Stop &amp; enhance</button><button type="button" class="mt-btn mt-btn-danger" id="mtDiscardBtn">Discard</button>` : ''}
            <button type="button" class="mt-btn" id="mtAskAgentBtn" title="Start a Chattering conversation with this meeting attached as context">Ask agent</button>
            <button type="button" class="mt-btn" id="mtInkNoteBtn" title="Open a handwritten or typed note beside this meeting">✎ Note</button>
          </div>
        </div>
        <div class="mt-detail-meta">
          ${isRec ? '<span class="mt-badge mt-badge-rec">RECORDING</span>' : isProc ? '<span class="mt-badge mt-badge-proc">DIARIZING &amp; CLUSTERING…</span>' : m.transcriptRefining ? '<span class="mt-badge mt-badge-proc">REFINING TRANSCRIPT…</span>' : ''}
          <span>${h(m.startedAt ? new Date(m.startedAt).toLocaleString() : '')}</span>
          <span>· ${h(fmtDur(m.durationSec || 0))}</span>
          ${m.sourceApp ? `<span>· ${h(m.sourceApp)}${m.machine ? ' on ' + h(m.machine) : ''}</span>` : ''}
          ${m.problem ? `<span class="mt-bad">· ${h(m.problem)}</span>` : ''}
        </div>
        <div class="mt-detail-controls">
          ${(m.projects || []).map(p => `<span class="mt-chip">${h(p)} <button type="button" class="mt-btn-ghost" data-mt-rm-proj="${h(p)}" title="Unlink project" style="padding:0 2px">×</button></span>`).join('')}
          ${(m.suggestedProjects || []).filter(s => !(m.projects || []).includes(s.project)).slice(0, 2).map(s => `<button type="button" class="mt-chip mt-chip-maybe" data-mt-add-proj="${h(s.project)}">+ ${h(s.project)}?</button>`).join('')}
          ${availableProjs.length ? `<select id="mtProjAddSel" aria-label="Link to project"><option value="">+ Link project…</option>${availableProjs.map(p => `<option value="${h(p.name)}">${h(p.title || p.name)}</option>`).join('')}</select>` : ''}
          <span style="flex:1"></span>
          <select id="mtRecipeSel" aria-label="Enhancement recipe">${recipes.map(r => `<option value="${h(r.id)}"${r.id === m.recipe ? ' selected' : ''}>${h(r.name)}</option>`).join('')}</select>
          <button type="button" class="mt-btn mt-btn-primary" id="mtEnhanceBtn"${isProc ? ' disabled' : ''}>✦ Enhance</button>
          ${hasAudio ? `<button type="button" class="mt-btn" id="mtReprocessBtn" title="Re-run diarization, 2-pass transcription &amp; voice clustering"${isProc ? ' disabled' : ''}>↻ Re-cluster</button>` : ''}
          ${hasAudio ? `<button type="button" class="mt-btn mt-btn-ghost" id="mtDelAudioBtn">Delete audio</button>` : ''}
          <button type="button" class="mt-btn mt-btn-ghost mt-btn-danger" id="mtRemoveBtn">Delete</button>
        </div>
      </div>

      <div class="mt-split">
        <section class="mt-pane">
          <div class="mt-pane-head">
            <div class="mt-seg" role="group" aria-label="Notes mode">
              <button type="button" data-mt-note-mode="raw" aria-pressed="${sc.noteMode === 'raw'}">My notes</button>
              <button type="button" data-mt-note-mode="enhanced" aria-pressed="${sc.noteMode === 'enhanced'}">Enhanced</button>
            </div>
            <span class="mt-save-state" id="mtSaveState">${sc.noteMode === 'raw' ? 'Saved verbatim · never overwritten by AI' : (m.enhancedAt ? 'Enhanced ' + ago(m.enhancedAt) : '')}</span>
          </div>
          ${notesPaneBody}
          ${(m.notesFiles && m.notesFiles.length) ? `<div style="margin-top:12px;display:flex;gap:6px;flex-wrap:wrap;align-items:center"><span class="mt-faint">Attached notes:</span>${m.notesFiles.map(f => `<a class="mt-chip" href="#file=${encodeURIComponent(f)}">✎ ${h(f.split('/').pop())}</a>`).join('')}</div>` : ''}
        </section>

        <aside class="mt-pane">
          <div class="mt-pane-head">
            <strong>Transcript &amp; voices</strong>
            <span class="mt-dim">${turns.length} turn${turns.length === 1 ? '' : 's'}</span>
          </div>
          ${spkEntries.length ? `<div class="mt-speakers">${spkEntries.map(([k, s]) => `<button type="button" class="mt-chip mt-chip-btn${s.isSelf ? ' mt-chip-self' : !s.named && !s.isSelf ? ' mt-chip-unnamed' : ''}" data-mt-spk-key="${h(k)}" title="Click to play sample, name or merge this voice">${h(s.name)} <span class="mt-dim">${h(fmtDur(s.talkSec || 0))}</span></button>`).join('')}</div>` : ''}
          ${renderSpeakerPopover(m, voices, sc.activeSpeakerKey)}
          ${audioHtml}
          <div class="mt-transcript" id="mtTranscriptBox">
            ${turns.length ? turns.map(t => `<div class="mt-turn${sc.hlTurnId === t.id ? ' mt-turn-hl' : ''}" data-turn-id="${h(t.id)}" data-t0="${h(t.t0)}" data-t1="${h(t.t1)}" data-track="${h(t.track)}">
              <div class="mt-turn-head">
                <button type="button" class="mt-turn-ts" data-mt-seek="${h(t.t0)}" data-mt-seek-track="${h(t.track)}" title="Play conversation from ${h(fmtTime(t.t0))}"><span class="mt-ts-play" aria-hidden="true">▶</span>${h(fmtTime(t.t0))}</button>
                <button type="button" class="mt-turn-spk${t.clusterId === 'v_self' ? ' mt-self' : ''}" data-mt-turn-spk="${h(t.id)}" title="Click to change speaker">${h(t.speakerName)}</button>
                <span>${t.track === 'mic' ? 'mic' : 'call'}</span>
              </div>
              <div class="mt-turn-text">${h(t.text)}</div>
            </div>`).join('') : `<div class="mt-dim">${isRec ? 'Listening… live Parakeet captions will appear here as people speak.' : 'No transcript turns recorded.'}</div>`}
          </div>
        </aside>
      </div>
    </div>`;

    const nextBox = target.querySelector('#mtTranscriptBox');
    if (nextBox && prevScrollTop > 0) nextBox.scrollTop = prevScrollTop;
    if (player) player.bindUi(target.querySelector('#mtAudioPlayer'), nextBox, rawTurns);
    wireItemEvents(target);
  }

  function seekTo(sec, track) {
    const sc = state.screen;
    if (!sc || sc.kind !== 'item') return;
    const root = sc.host || view();
    const targetSec = Math.max(0, Number(sec) || 0);
    if (activePlayer && activePlayer.meetingId === sc.id) {
      // If user had soloed one side and clicks a turn from the other side, switch back to Both
      // so they hear the clicked quote AND the reply naturally.
      if (activePlayer.hasBoth && (track === 'mic' || track === 'system') && activePlayer.mode !== 'both' && activePlayer.mode !== track) {
        activePlayer.setMode('both');
      }
      activePlayer.seek(targetSec, { autoplay: true });
    }
    // Highlight nearest transcript turn inside #mtTranscriptBox without scrolling outer page
    const box = root.querySelector('#mtTranscriptBox');
    if (box) {
      let best = null, bestDiff = Infinity;
      box.querySelectorAll('.mt-turn').forEach(el => {
        el.classList.remove('mt-turn-hl');
        const diff = Math.abs(Number(el.dataset.t0 || 0) - targetSec);
        const trackBonus = (track && el.dataset.track === track) ? -0.15 : 0;
        if (diff + trackBonus < bestDiff) { bestDiff = diff + trackBonus; best = el; }
      });
      if (best) {
        best.classList.add('mt-turn-hl');
        sc.hlTurnId = best.dataset.turnId || null;
        scrollTurnIntoBox(box, best, { smooth: true });
      }
    }
  }

  function wireItemEvents(root) {
    const sc = state.screen;
    const m = state.detail.meeting;
    const back = root.querySelector('#mtBackBtn');
    if (back) back.onclick = () => { location.hash = '#meetings'; };

    const titleIn = root.querySelector('#mtTitleInput');
    if (titleIn) {
      const saveTitle = async () => {
        const next = titleIn.value.trim();
        if (!next || next === m.title) return;
        try { const r = await post('/api/meetings/update', { id: m.id, title: next }); state.detail.meeting = r.meeting; }
        catch (e) { errToast(e.message); }
      };
      titleIn.onblur = saveTitle;
      titleIn.onkeydown = ev => { if (ev.key === 'Enter') { ev.preventDefault(); titleIn.blur(); } };
    }

    const rawBox = root.querySelector('#mtRawNotes');
    if (rawBox) {
      const saveEl = root.querySelector('#mtSaveState');
      rawBox.oninput = () => {
        state.detail.rawNotes = rawBox.value;
        if (saveEl) saveEl.textContent = 'Saving…';
        clearTimeout(notesSaveTimer);
        notesSaveTimer = setTimeout(async () => {
          try {
            await post('/api/meetings/notes', { id: m.id, text: rawBox.value });
            if (saveEl && saveEl.isConnected) saveEl.textContent = 'Saved verbatim';
          } catch (e) { if (saveEl) saveEl.textContent = 'Save failed: ' + e.message; }
        }, 600);
      };
    }

    root.querySelectorAll('[data-mt-note-mode]').forEach(b => {
      b.onclick = () => { sc.noteMode = b.dataset.mtNoteMode; renderItem(); };
    });

    const recipeSel = root.querySelector('#mtRecipeSel');
    if (recipeSel) recipeSel.onchange = async () => {
      try { const r = await post('/api/meetings/update', { id: m.id, recipe: recipeSel.value }); state.detail.meeting = r.meeting; }
      catch (e) { errToast(e.message); }
    };

    const runEnhance = async (customPrompt = '') => {
      const btn = root.querySelector('#mtEnhanceBtn');
      if (btn) { btn.disabled = true; btn.textContent = 'Enhancing…'; }
      try {
        const recipe = recipeSel ? recipeSel.value : m.recipe;
        const r = await post('/api/meetings/enhance', { id: m.id, recipe, customPrompt });
        state.detail.meeting = r.meeting;
        state.detail.enhancedMd = r.enhancedMd;
        state.detail.enhancedJson = r.enhancedJson;
        sc.noteMode = 'enhanced';
        renderItem();
        toast('Notes enhanced');
      } catch (e) {
        errToast('Enhance failed: ' + e.message);
        if (btn) { btn.disabled = false; btn.textContent = '✦ Enhance'; }
      }
    };
    const enhBtn = root.querySelector('#mtEnhanceBtn');
    if (enhBtn) enhBtn.onclick = () => runEnhance('');
    const reenhBtn = root.querySelector('#mtReenhanceBtn');
    if (reenhBtn) reenhBtn.onclick = () => {
      const f = root.querySelector('#mtCustomFocus');
      runEnhance(f ? f.value.trim() : '');
    };

    const reprocBtn = root.querySelector('#mtReprocessBtn');
    if (reprocBtn) reprocBtn.onclick = async () => {
      try {
        await post('/api/meetings/reprocess', { id: m.id });
        toast('Re-running diarization & voice clustering on lambda…');
        await loadItem(m.id);
        renderItem();
      } catch (e) { errToast(e.message); }
    };

    const stopBtn = root.querySelector('#mtStopBtn');
    if (stopBtn) stopBtn.onclick = async () => {
      try {
        const pb = phoneBridge();
        if (state.browserRec && state.browserRec.id === m.id) await state.browserRec.stop(false);
        else if (pb && state.phoneStatus && state.phoneStatus.mode === 'recording' && state.phoneStatus.meetingId === m.id) {
          pb.stop();
        } else {
          await post('/api/meetings/device-command', { action: 'stop' }).catch(() => {});
          await post('/api/meetings/finish', { id: m.id });
        }
        toast('Finishing recording & running diarization…');
        await loadItem(m.id);
        renderItem();
      } catch (e) { errToast(e.message); }
    };
    const discBtn = root.querySelector('#mtDiscardBtn');
    if (discBtn) discBtn.onclick = async () => {
      if (!confirm('Discard this recording and delete its audio?')) return;
      try {
        const pb = phoneBridge();
        if (state.browserRec && state.browserRec.id === m.id) await state.browserRec.stop(true);
        else if (pb && state.phoneStatus && state.phoneStatus.mode === 'recording' && state.phoneStatus.meetingId === m.id) {
          pb.discard();
        } else {
          await post('/api/meetings/device-command', { action: 'discard' }).catch(() => {});
          await post('/api/meetings/discard', { id: m.id });
        }
        toast('Recording discarded');
        location.hash = '#meetings';
      } catch (e) { errToast(e.message); }
    };

    const askBtn = root.querySelector('#mtAskAgentBtn');
    if (askBtn) askBtn.onclick = () => {
      const proj = (m.projects && m.projects[0]) || '';
      const item = { type: 'meeting', id: m.id, depth: 'summary', title: m.title };
      if (fn('startDraftIn')) {
        call('startDraftIn', proj, { context: [item], prompt: `Using the notes from "${m.title}", ` });
      } else {
        location.hash = '#new';
      }
    };

    const inkBtn = root.querySelector('#mtInkNoteBtn');
    if (inkBtn) inkBtn.onclick = async () => {
      try {
        const r = await post('/api/meetings/note', { id: m.id, kind: (window.Notes && Notes.defaultKind()) || 'ink', title: m.title, when: Date.now(), tzOffset: new Date().getTimezoneOffset() });
        if (r && r.path && fn('openLiveFile')) call('openLiveFile', r.path, { project: (m.projects && m.projects[0]) || null, back: location.hash.slice(1) });
      } catch (e) { errToast(e.message); }
    };

    const projAdd = root.querySelector('#mtProjAddSel');
    if (projAdd) projAdd.onchange = async () => {
      if (!projAdd.value) return;
      try {
        const next = [...new Set([...(m.projects || []), projAdd.value])];
        const r = await post('/api/meetings/update', { id: m.id, projects: next });
        state.detail.meeting = r.meeting;
        renderItem();
      } catch (e) { errToast(e.message); }
    };
    root.querySelectorAll('[data-mt-add-proj]').forEach(b => {
      b.onclick = async () => {
        try {
          const next = [...new Set([...(m.projects || []), b.dataset.mtAddProj])];
          const r = await post('/api/meetings/update', { id: m.id, projects: next });
          state.detail.meeting = r.meeting;
          renderItem();
        } catch (e) { errToast(e.message); }
      };
    });
    root.querySelectorAll('[data-mt-rm-proj]').forEach(b => {
      b.onclick = async () => {
        try {
          const next = (m.projects || []).filter(x => x !== b.dataset.mtRmProj);
          const r = await post('/api/meetings/update', { id: m.id, projects: next });
          state.detail.meeting = r.meeting;
          renderItem();
        } catch (e) { errToast(e.message); }
      };
    });

    const delAudioBtn = root.querySelector('#mtDelAudioBtn');
    if (delAudioBtn) delAudioBtn.onclick = async () => {
      if (!confirm('Delete the audio files for this meeting? Transcript, notes and voice clusters will stay.')) return;
      try {
        disposeAudioPlayer();
        const r = await post('/api/meetings/audio/delete', { id: m.id });
        state.detail.meeting = r.meeting;
        toast('Audio deleted');
        renderItem();
      } catch (e) { errToast(e.message); }
    };
    const remBtn = root.querySelector('#mtRemoveBtn');
    if (remBtn) remBtn.onclick = async () => {
      if (!confirm('Delete this meeting?')) return;
      try {
        disposeAudioPlayer();
        await post('/api/meetings/remove', { id: m.id });
        toast('Meeting deleted');
        location.hash = '#meetings';
      } catch (e) { errToast(e.message); }
    };

    // Speaker chip popover
    root.querySelectorAll('[data-mt-spk-key]').forEach(b => {
      b.onclick = () => {
        sc.activeSpeakerKey = sc.activeSpeakerKey === b.dataset.mtSpkKey ? null : b.dataset.mtSpkKey;
        renderItem();
      };
    });
    const popClose = root.querySelector('#mtSpkPopClose');
    if (popClose) popClose.onclick = () => { sc.activeSpeakerKey = null; renderItem(); };
    root.querySelectorAll('[data-mt-play-sample]').forEach(b => { b.onclick = () => playVoiceSample(b.dataset.mtPlaySample); });
    const renSave = root.querySelector('#mtSpkRenameSave');
    if (renSave && sc.activeSpeakerKey && m.speakers[sc.activeSpeakerKey]) {
      const spk = m.speakers[sc.activeSpeakerKey];
      const save = async () => {
        const inp = root.querySelector('#mtSpkRenameInput');
        const val = inp ? inp.value.trim() : '';
        if (!val) return;
        try {
          if (spk.clusterId && /^v_/.test(spk.clusterId)) {
            await post('/api/meetings/voices/rename', { id: spk.clusterId, name: val });
          } else {
            await post('/api/meetings/speaker/reassign', { id: m.id, localKey: sc.activeSpeakerKey, newName: val });
          }
          sc.activeSpeakerKey = null;
          toast(`Named "${val}" across meetings`);
          await loadItem(m.id);
          renderItem();
        } catch (e) { errToast(e.message); }
      };
      renSave.onclick = save;
      const inp = root.querySelector('#mtSpkRenameInput');
      if (inp) inp.onkeydown = ev => { if (ev.key === 'Enter') { ev.preventDefault(); save(); } };
    }
    const reass = root.querySelector('#mtSpkReassignSel');
    if (reass && sc.activeSpeakerKey) {
      reass.onchange = async () => {
        if (!reass.value) return;
        try {
          await post('/api/meetings/speaker/reassign', { id: m.id, localKey: sc.activeSpeakerKey, targetVoiceId: reass.value });
          sc.activeSpeakerKey = null;
          toast('Speaker reassigned');
          await loadItem(m.id);
          renderItem();
        } catch (e) { errToast(e.message); }
      };
    }

    // Timestamp seeking (audio track switching is bound directly on activePlayer)
    root.querySelectorAll('[data-mt-seek]').forEach(b => {
      b.onclick = () => seekTo(Number(b.dataset.mtSeek), b.dataset.mtSeekTrack || null);
    });
  }

  // ---- live SSE updates (never steal focus or disrupt typing!) ----
  function changed(ev) {
    if (!ev) return;
    if (ev.action === 'device' && state.listData && Array.isArray(ev.devices)) {
      state.listData.devices = ev.devices;
      updateRailRecDot();
    } else {
      state.listAt = 0;
    }
    if (!onPage() && !(state.screen && state.screen.host)) {
      loadList(true).catch(() => {});
      return;
    }
    if (state.screen && state.screen.kind === 'item' && ev.id === state.screen.id) {
      if (ev.action === 'turn' && ev.turn && state.detail) {
        // Append turn live to transcript pane WITHOUT re-rendering the notepad textarea!
        state.detail.transcript.push(ev.turn);
        const box = (state.screen.host || view()).querySelector('#mtTranscriptBox');
        if (box) {
          const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
          const el = document.createElement('div');
          el.className = 'mt-turn';
          el.dataset.turnId = ev.turn.id;
          el.dataset.t0 = ev.turn.t0;
          el.innerHTML = `<div class="mt-turn-head"><span class="mt-turn-ts">${h(fmtTime(ev.turn.t0))}</span><span class="mt-turn-spk${ev.turn.clusterId === 'v_self' ? ' mt-self' : ''}">${h(ev.turn.speakerName)}</span><span>${ev.turn.track === 'mic' ? 'mic' : 'call'}</span></div><div class="mt-turn-text">${h(ev.turn.text)}</div>`;
          if (box.querySelector('.mt-dim')) box.innerHTML = '';
          box.appendChild(el);
          if (atBottom) box.scrollTop = box.scrollHeight;
        }
        return;
      }
      if (ev.action === 'ready' || ev.action === 'enhanced' || ev.action === 'refined' || ev.action === 'processing' || ev.action === 'updated') {
        const focused = document.activeElement;
        const editingNotes = focused && focused.id === 'mtRawNotes';
        loadItem(state.screen.id).then(() => {
          if (!editingNotes) renderItem();
        }).catch(() => {});
        return;
      }
    }
    if (state.screen && state.screen.kind === 'list') {
      loadList(true).then(() => { if (onPage() && state.screen && state.screen.kind === 'list') renderList(); }).catch(() => {});
    } else if (state.screen && state.screen.kind === 'voices' && ev.action === 'voices') {
      loadList(true).then(() => { if (onPage() && state.screen && state.screen.kind === 'voices') renderVoices(); }).catch(() => {});
    }
  }

  // Beside mount support
  function mountBeside(host, id) {
    showItem(id, { host });
    return () => {
      if (activePlayer && activePlayer.isBeside) disposeAudioPlayer();
      if (state.screen && state.screen.host === host) state.screen = null;
    };
  }

  // Warm the rail recording indicator lightly after shell boot + sync Android phone bridge
  setTimeout(() => {
    syncPhoneServer();
    readPhoneStatus();
    loadList(false).catch(() => {});
    drainPhoneSpool().catch(() => {});
  }, 2500);
  if (phoneBridge()) {
    setInterval(() => { drainPhoneSpool().catch(() => {}); }, 10000);
    window.addEventListener('focus', () => { readPhoneStatus(); drainPhoneSpool().catch(() => {}); });
    window.addEventListener('online', () => { drainPhoneSpool().catch(() => {}); });
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        readPhoneStatus();
        drainPhoneSpool().catch(() => {});
      }
    });
  }

  window.MeetingsUI = {
    dispatch,
    describe,
    open,
    currentId,
    changed,
    mountBeside,
    startBrowserRecording,
    audioState: () => (activePlayer ? activePlayer.debugState() : null),
  };
})();
