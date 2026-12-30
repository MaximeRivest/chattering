'use strict';
// Read-only viewers share the file workspace, not the text editor's lifecycle.
function fileViewerQuery(ws) {
  const from = ws.placement === 'beside' ? (ws.besideKey || ws.back) : ws.back;
  const conv = typeof fbConversationHash === 'function' ? fbConversationHash(from) : null;
  return new URLSearchParams({ id: conv || '', path: ws.path });
}
function fileViewerURL(ws, download = false) {
  const query = fileViewerQuery(ws);
  if (download) query.set('download', '1');
  return '/api/file/media?' + query;
}
async function fileViewerJSON(url, options) {
  const response = await fetch(url, options);
  const data = await response.json().catch(() => ({ error: response.status === 401 ? 'Sign in again, then reload this file.' : 'The server did not return a valid response. Try Reload.' }));
  if (!response.ok || data.error) throw Error(data.error || `Could not open the file (${response.status}).`);
  return data;
}
function fileViewerFrame(ws, kind) {
  ws.mediaView?.dispose();
  ws.readOnly = true;
  $('ffCompare').innerHTML = `<div class="doc-view lf-media-view">
    <header class="live-file-head lf-media-head">
      <button id="liveBack" title="Return to the previous view"><span class="lf-back-arrow">←</span><span class="lf-wide">${esc(liveBackLabel(ws).slice(2))}</span></button>
      ${liveFileNameHtml(ws)}
      <span id="docStatus" role="status">Opening ${kind}…</span>
      <button id="mediaBeside" class="lf-page-only" title="Put it beside, and go back to where you were: read it next to your work">◨ Beside</button>
      <button id="mediaReload">Reload</button>
      <a id="mediaDownload" href="${fgAttr(fileViewerURL(ws, true))}" download>Download</a>
    </header>
    <div id="mediaHost" class="lf-media-host"><p id="mediaMessage" class="lf-media-message" role="status">Opening ${kind}…</p></div>
  </div>`;
  const controller = new AbortController(), cleanups = [];
  const state = ws.mediaView = { disposed: false, controller, cleanups,
    dispose() { if (state.disposed) return; state.disposed = true; controller.abort(); for (const cleanup of cleanups) cleanup(); } };
  state.current = () => fileWs === ws && ws.mediaView === state && !state.disposed;
  state.host = $('mediaHost'); state.message = $('mediaMessage'); state.status = $('docStatus');
  state.fail = text => {
    if (!state.current()) return;
    state.message.textContent = text; state.message.hidden = false; state.status.textContent = 'Could not open ' + kind;
  };
  $('liveBack').onclick = () => liveFileGoBack(ws);
  $('mediaReload').onclick = () => fileWsMountBody(ws, {});
  $('mediaBeside').onclick = () => fileWsToBeside(ws);
  return state;
}
// Where a PDF or a video was left (its page, its time), per file on this
// device, so opening it again, from the side list or anywhere, goes on
// from there, as a text file's cursor does.
function fileViewerPlace(ws) {
  try { return Number(localStorage.getItem('chattering.place:' + ws.path)) || 0; } catch { return 0; }
}
function setFileViewerPlace(ws, value) {
  try { if (value > 0) localStorage.setItem('chattering.place:' + ws.path, String(value)); else localStorage.removeItem('chattering.place:' + ws.path); } catch {}
}
// The last stretch of a video or audio clip counts as its end: two seconds, or
// a tenth of a short clip.
const videoEndMargin = media => Math.min(2, media.duration / 10);
const AUDIO_PLACE_MIN_SEC = 15;
const AUDIO_WAVE_MAX_BYTES = 24 * 1024 * 1024;
const AUDIO_SPEEDS = [0.75, 1, 1.25, 1.5, 2];

function audioFmtDuration(sec, precise = false) {
  if (!Number.isFinite(sec) || sec < 0) return '';
  const total = Math.floor(sec);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const frac = precise && sec < 60 ? '.' + Math.floor((sec - total) * 10) : '';
  return h > 0
    ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    : `${m}:${String(s).padStart(2, '0')}${frac}`;
}
function audioFmtBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}
function audioFmtRate(hz) {
  const n = Number(hz);
  if (!Number.isFinite(n) || n <= 0) return '';
  return n >= 1000 ? `${Number((n / 1000).toFixed(1))} kHz` : `${n} Hz`;
}
function audioFmtChannels(ch) {
  const n = Number(ch);
  if (n === 1) return 'mono';
  if (n === 2) return 'stereo';
  return n > 2 ? `${n} ch` : '';
}
function parseWavHeaderMeta(buffer) {
  if (!buffer || buffer.byteLength < 44) return null;
  const view = new DataView(buffer);
  const str = (off, len) => {
    let s = '';
    for (let i = 0; i < len; i++) s += String.fromCharCode(view.getUint8(off + i));
    return s;
  };
  if (str(0, 4) !== 'RIFF' || str(8, 4) !== 'WAVE') return null;
  let off = 12;
  while (off + 8 <= buffer.byteLength) {
    const id = str(off, 4);
    const sz = view.getUint32(off + 4, true);
    if (id === 'fmt ' && off + 24 <= buffer.byteLength && sz >= 16) {
      const format = view.getUint16(off + 8, true);
      const channels = view.getUint16(off + 10, true);
      const sampleRate = view.getUint32(off + 12, true);
      const bitsPerSample = view.getUint16(off + 22, true);
      const codec = format === 1 ? `${bitsPerSample}-bit PCM` : format === 3 ? `${bitsPerSample}-bit float` : '';
      return { sampleRate, channels, bitsPerSample, codec };
    }
    const next = off + 8 + sz + (sz & 1);
    if (next <= off) break;
    off = next;
  }
  return null;
}

// Shared audio viewer for full-page file view, Beside, Artifacts and Gallery:
// native <audio controls> backed by ranged streaming, plus progressive Web Audio
// waveform scrubbing, speed, loop, and format/rate/channel metadata.
function mountAudioPlayer(host, {
  url,
  name = '',
  size = null,
  place = null,
  id = '',
  signal = null,
  onReady = null,
  onMeta = null,
  onFail = null,
} = {}) {
  const cleanups = [];
  let disposed = false;
  let rafId = 0;
  let peaks = null;
  let hoverFrac = null;
  const details = { duration: 0, size: Number(size) || 0, sampleRate: 0, channels: 0, codec: '' };

  const card = document.createElement('div');
  card.className = 'lf-audio-card';
  card.tabIndex = 0;
  card.setAttribute('aria-label', 'Audio player: ' + (name || 'audio'));

  const ext = (String(name || '').match(/\.([a-z0-9]+)$/i) || [])[1]?.toUpperCase() || 'AUDIO';
  const head = document.createElement('div');
  head.className = 'lf-audio-head';
  const badge = document.createElement('span');
  badge.className = 'lf-audio-badge';
  badge.textContent = ext;
  const titleEl = document.createElement('span');
  titleEl.className = 'lf-audio-title';
  titleEl.textContent = name || 'Audio';
  titleEl.title = name || '';
  const metaEl = document.createElement('span');
  metaEl.className = 'lf-audio-meta';
  head.append(badge, titleEl, metaEl);

  const waveWrap = document.createElement('div');
  waveWrap.className = 'lf-audio-wave-wrap';
  waveWrap.hidden = true;
  const canvas = document.createElement('canvas');
  canvas.className = 'lf-audio-wave';
  canvas.setAttribute('role', 'slider');
  canvas.setAttribute('aria-label', 'Waveform position');
  canvas.setAttribute('aria-valuemin', '0');
  canvas.setAttribute('aria-valuemax', '100');
  canvas.setAttribute('aria-valuenow', '0');
  const timeRow = document.createElement('div');
  timeRow.className = 'lf-audio-times';
  const curTimeEl = document.createElement('span');
  curTimeEl.className = 'lf-audio-time-cur';
  curTimeEl.textContent = '0:00';
  const hoverTimeEl = document.createElement('span');
  hoverTimeEl.className = 'lf-audio-time-hover';
  const durTimeEl = document.createElement('span');
  durTimeEl.className = 'lf-audio-time-dur';
  timeRow.append(curTimeEl, hoverTimeEl, durTimeEl);
  waveWrap.append(canvas, timeRow);

  const audio = document.createElement('audio');
  if (id) audio.id = id;
  audio.className = 'lf-audio-el';
  audio.controls = true;
  audio.preload = 'metadata';
  audio.setAttribute('aria-label', name || 'Audio');

  const controls = document.createElement('div');
  controls.className = 'lf-audio-controls';
  const speedsWrap = document.createElement('div');
  speedsWrap.className = 'lf-audio-speeds';
  speedsWrap.setAttribute('role', 'group');
  speedsWrap.setAttribute('aria-label', 'Playback speed');
  const speedButtons = AUDIO_SPEEDS.map(rate => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'lf-audio-btn';
    btn.textContent = `${rate}×`;
    btn.dataset.rate = String(rate);
    btn.setAttribute('aria-pressed', String(rate === 1));
    btn.onclick = () => {
      audio.playbackRate = rate;
      for (const b of speedButtons) b.setAttribute('aria-pressed', String(b === btn));
    };
    speedsWrap.append(btn);
    return btn;
  });
  const loopBtn = document.createElement('button');
  loopBtn.type = 'button';
  loopBtn.className = 'lf-audio-btn lf-audio-loop';
  loopBtn.textContent = '↻ Loop';
  loopBtn.setAttribute('aria-pressed', 'false');
  loopBtn.onclick = () => {
    audio.loop = !audio.loop;
    loopBtn.setAttribute('aria-pressed', String(audio.loop));
  };
  controls.append(speedsWrap, loopBtn);

  card.append(head, waveWrap, audio, controls);
  host.prepend(card);

  const metaSummary = () => [
    details.duration > 0 ? audioFmtDuration(details.duration, true) : '',
    audioFmtRate(details.sampleRate),
    audioFmtChannels(details.channels),
    details.codec,
    audioFmtBytes(details.size),
  ].filter(Boolean).join(' · ');

  const paintMeta = () => {
    const text = metaSummary();
    metaEl.textContent = text;
    if (details.duration > 0) durTimeEl.textContent = audioFmtDuration(details.duration, true);
    if (typeof onMeta === 'function' && text) onMeta(text, details);
  };
  paintMeta();

  const isBinaryTheme = () => typeof document !== 'undefined' && document.documentElement?.dataset?.themeMode === 'binary';

  const drawWave = () => {
    if (disposed || !peaks || !peaks.length || typeof canvas.getContext !== 'function') return;
    const rect = canvas.getBoundingClientRect ? canvas.getBoundingClientRect() : { width: 320, height: 64 };
    const cssW = Math.max(120, Math.round(rect.width || 320));
    const cssH = Math.max(44, Math.round(rect.height || 64));
    const dpr = Math.min(2, (typeof window !== 'undefined' && window.devicePixelRatio) || 1);
    const targetW = Math.round(cssW * dpr), targetH = Math.round(cssH * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) { canvas.width = targetW; canvas.height = targetH; }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);

    const cs = typeof getComputedStyle === 'function' ? getComputedStyle(card) : null;
    const binary = isBinaryTheme();
    const playedColor = binary
      ? (cs?.getPropertyValue('--text').trim() || '#000')
      : (cs?.getPropertyValue('--accent').trim() || '#3d9a58');
    const restColor = binary
      ? (cs?.getPropertyValue('--text-faint').trim() || '#888')
      : (cs?.getPropertyValue('--border-strong').trim() || '#666');
    const headColor = cs?.getPropertyValue('--text').trim() || '#fff';

    const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : details.duration;
    const frac = dur > 0 ? Math.max(0, Math.min(1, audio.currentTime / dur)) : 0;
    const mid = cssH / 2;
    const maxAmp = Math.max(4, mid - 5);
    const step = cssW / peaks.length;
    const barW = Math.max(1.2, step - 1);

    for (let i = 0; i < peaks.length; i++) {
      const x = i * step;
      const barFrac = (i + 0.5) / peaks.length;
      const amp = Math.max(1.5, peaks[i] * maxAmp);
      ctx.fillStyle = barFrac <= frac ? playedColor : restColor;
      ctx.fillRect(x, mid - amp, barW, amp * 2);
    }
    if (hoverFrac != null) {
      const hx = Math.round(hoverFrac * cssW) + 0.5;
      ctx.strokeStyle = restColor;
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(hx, 2); ctx.lineTo(hx, cssH - 2); ctx.stroke();
    }
    if (dur > 0) {
      const px = Math.round(frac * cssW) + 0.5;
      ctx.strokeStyle = headColor;
      ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.moveTo(px, 1); ctx.lineTo(px, cssH - 1); ctx.stroke();
      canvas.setAttribute('aria-valuenow', String(Math.round(frac * 100)));
    }
    curTimeEl.textContent = audioFmtDuration(audio.currentTime || 0, false);
  };

  const stopRaf = () => { if (rafId) { cancelAnimationFrame(rafId); rafId = 0; } };
  const tickRaf = () => {
    if (disposed || audio.paused || isBinaryTheme()) { rafId = 0; return; }
    drawWave();
    rafId = requestAnimationFrame(tickRaf);
  };

  const seekByClientX = clientX => {
    const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : 0;
    if (!dur || !canvas.getBoundingClientRect) return;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width) return;
    const frac = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    audio.currentTime = frac * dur;
    drawWave();
  };

  let dragging = false;
  if (typeof canvas.addEventListener === 'function') {
    canvas.addEventListener('pointerdown', e => {
      if (e.button && e.button !== 0) return;
      dragging = true;
      try { canvas.setPointerCapture(e.pointerId); } catch {}
      seekByClientX(e.clientX);
    });
    canvas.addEventListener('pointermove', e => {
      const rect = canvas.getBoundingClientRect?.();
      if (rect && rect.width) {
        hoverFrac = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
        const dur = Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : details.duration;
        hoverTimeEl.textContent = dur > 0 ? audioFmtDuration(hoverFrac * dur, true) : '';
      }
      if (dragging) seekByClientX(e.clientX);
      else drawWave();
    });
    canvas.addEventListener('pointerup', () => { dragging = false; });
    canvas.addEventListener('pointercancel', () => { dragging = false; });
    canvas.addEventListener('pointerleave', () => { dragging = false; hoverFrac = null; hoverTimeEl.textContent = ''; drawWave(); });
  }

  const onKeyDown = e => {
    if (e.target && (e.target.tagName === 'BUTTON' || e.target.tagName === 'INPUT' || e.target.tagName === 'AUDIO')) return;
    if (e.key === ' ') {
      e.preventDefault();
      if (audio.paused) audio.play().catch(() => {});
      else audio.pause();
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      if (!Number.isFinite(audio.duration) || audio.duration <= 0) return;
      e.preventDefault();
      const step = audio.duration <= 30 ? 2 : 5;
      audio.currentTime = Math.max(0, Math.min(audio.duration, audio.currentTime + (e.key === 'ArrowRight' ? step : -step)));
      drawWave();
    }
  };
  if (typeof card.addEventListener === 'function') card.addEventListener('keydown', onKeyDown);

  const remember = () => {
    if (!place || !Number.isFinite(audio.duration) || audio.duration <= AUDIO_PLACE_MIN_SEC) return;
    setFileViewerPlace(place, audio.currentTime < audio.duration - videoEndMargin(audio) ? audio.currentTime : 0);
  };
  const onPlay = () => { if (!isBinaryTheme() && typeof requestAnimationFrame === 'function' && peaks) { stopRaf(); rafId = requestAnimationFrame(tickRaf); } };
  const onPause = () => { stopRaf(); remember(); drawWave(); };
  const onSeeked = () => { remember(); drawWave(); };
  const onTimeUpdate = () => { if (isBinaryTheme() || !rafId) drawWave(); };

  audio.onloadedmetadata = () => {
    if (disposed) return;
    if (Number.isFinite(audio.duration) && audio.duration > 0) details.duration = audio.duration;
    if (place && audio.duration > AUDIO_PLACE_MIN_SEC) {
      const at = fileViewerPlace(place);
      if (at > 0 && at < audio.duration - videoEndMargin(audio)) audio.currentTime = at;
    }
    paintMeta();
    drawWave();
    if (typeof onReady === 'function') onReady(audio, metaSummary(), details);
  };
  audio.onerror = () => {
    if (disposed) return;
    const msg = audio.error?.code === 2
      ? 'The audio could not be loaded. Check your connection and try Reload.'
      : 'This device could not play the audio. Its format may be unsupported or the file may be damaged. You can download it to use another player.';
    if (typeof onFail === 'function') onFail(msg);
  };
  if (typeof audio.addEventListener === 'function') {
    audio.addEventListener('play', onPlay);
    audio.addEventListener('pause', onPause);
    audio.addEventListener('ended', onPause);
    audio.addEventListener('seeked', onSeeked);
    audio.addEventListener('timeupdate', onTimeUpdate);
  }

  let ro = null;
  if (typeof ResizeObserver === 'function') {
    ro = new ResizeObserver(() => drawWave());
    ro.observe(waveWrap);
  }

  // Decode waveform asynchronously for files within a safe memory budget so
  // large recordings never stall playback or RAM on low-memory devices.
  const waveAbort = typeof AbortController === 'function' ? new AbortController() : null;
  if (signal && waveAbort) {
    if (signal.aborted) waveAbort.abort();
    else signal.addEventListener('abort', () => waveAbort.abort(), { once: true });
  }
  const AC = typeof window !== 'undefined' && (window.AudioContext || window.webkitAudioContext);
  if (AC && typeof fetch === 'function' && (details.size <= 0 || details.size <= AUDIO_WAVE_MAX_BYTES)) {
    (async () => {
      let ac = null;
      try {
        const resp = await fetch(url, waveAbort ? { signal: waveAbort.signal } : undefined);
        if (!resp.ok || disposed) return;
        const len = Number(resp.headers?.get?.('content-length') || 0);
        if (len > 0 && !details.size) details.size = len;
        if (len > AUDIO_WAVE_MAX_BYTES) return;
        const buf = await resp.arrayBuffer();
        if (disposed || buf.byteLength > AUDIO_WAVE_MAX_BYTES) return;
        if (!details.size && buf.byteLength > 0) details.size = buf.byteLength;
        const wavMeta = parseWavHeaderMeta(buf);
        if (wavMeta) {
          details.sampleRate = wavMeta.sampleRate;
          details.channels = wavMeta.channels;
          if (wavMeta.codec) details.codec = wavMeta.codec;
          paintMeta();
        }
        ac = new AC();
        const decoded = await ac.decodeAudioData(buf.slice(0));
        if (disposed || !decoded || !decoded.length) return;
        if (!details.sampleRate && decoded.sampleRate) details.sampleRate = decoded.sampleRate;
        if (!details.channels && decoded.numberOfChannels) details.channels = decoded.numberOfChannels;
        if (!details.duration && decoded.duration) details.duration = decoded.duration;
        const bars = 180;
        const block = Math.max(1, Math.floor(decoded.length / bars));
        const chCount = Math.min(2, decoded.numberOfChannels);
        const channels = [];
        for (let c = 0; c < chCount; c++) channels.push(decoded.getChannelData(c));
        const raw = new Float32Array(bars);
        let maxVal = 0;
        for (let b = 0; b < bars; b++) {
          const start = b * block;
          const end = Math.min(decoded.length, start + block);
          const stride = Math.max(1, Math.floor((end - start) / 128));
          let peak = 0, sumSq = 0, count = 0;
          for (let i = start; i < end; i += stride) {
            let s = 0;
            for (let c = 0; c < chCount; c++) s += Math.abs(channels[c][i]);
            s /= chCount;
            if (s > peak) peak = s;
            sumSq += s * s;
            count++;
          }
          const rms = count ? Math.sqrt(sumSq / count) : 0;
          const v = 0.6 * peak + 0.4 * rms;
          raw[b] = v;
          if (v > maxVal) maxVal = v;
        }
        const norm = maxVal > 1e-4 ? 1 / maxVal : 1;
        for (let b = 0; b < bars; b++) raw[b] = Math.min(1, raw[b] * norm);
        peaks = raw;
        waveWrap.hidden = false;
        paintMeta();
        drawWave();
      } catch {}
      finally {
        if (ac && typeof ac.close === 'function') ac.close().catch(() => {});
      }
    })();
  }

  audio.src = url;

  cleanups.push(() => {
    disposed = true;
    stopRaf();
    if (ro) try { ro.disconnect(); } catch {}
    if (waveAbort) try { waveAbort.abort(); } catch {}
    remember();
    audio.onloadedmetadata = audio.onerror = null;
    if (typeof audio.removeEventListener === 'function') {
      audio.removeEventListener('play', onPlay);
      audio.removeEventListener('pause', onPause);
      audio.removeEventListener('ended', onPause);
      audio.removeEventListener('seeked', onSeeked);
      audio.removeEventListener('timeupdate', onTimeUpdate);
    }
    if (typeof card.removeEventListener === 'function') card.removeEventListener('keydown', onKeyDown);
    try { audio.pause(); } catch {}
    audio.removeAttribute('src');
    try { audio.load(); } catch {}
  });

  return {
    card,
    audio,
    dispose() { for (const fn of cleanups.splice(0)) { try { fn(); } catch {} } },
  };
}

async function liveFileMountAudio(ws) {
  if (fileWs !== ws || !$('ffCompare')) return;
  const state = fileViewerFrame(ws, 'audio');
  try {
    const info = await fileViewerJSON('/api/path/info?' + fileViewerQuery(ws), { signal: state.controller.signal });
    if (!state.current()) return;
    state.host.classList.add('lf-audio-host');
    const name = ws.path.split(/[\\/]/).pop();
    const player = mountAudioPlayer(state.host, {
      url: fileViewerURL(ws) + '&v=' + Date.now(),
      name,
      size: info?.size || null,
      place: ws,
      id: 'fileAudio',
      signal: state.controller.signal,
      onReady: (_el, summary) => {
        if (!state.current()) return;
        state.message.hidden = true;
        state.status.textContent = (summary ? summary + ' · ' : '') + 'Read-only';
        liveFileRememberOpen(ws);
      },
      onMeta: summary => {
        if (!state.current() || !state.message.hidden) return;
        state.status.textContent = (summary ? summary + ' · ' : '') + 'Read-only';
      },
      onFail: msg => state.fail(msg),
    });
    state.cleanups.push(player.dispose);
  } catch (error) { if (state.current()) state.fail(error.message); }
}
async function liveFileMountVideo(ws) {
  if (fileWs !== ws || !$('ffCompare')) return;
  const state = fileViewerFrame(ws, 'video');
  try {
    await fileViewerJSON('/api/path/info?' + fileViewerQuery(ws), { signal: state.controller.signal });
    if (!state.current()) return;
    const video = document.createElement('video');
    video.id = 'fileVideo'; video.controls = true; video.playsInline = true; video.preload = 'metadata';
    video.setAttribute('aria-label', ws.path.split(/[\\/]/).pop());
    state.host.classList.add('lf-video-host'); state.host.prepend(video);
    video.onloadedmetadata = () => {
      if (!state.current()) return;
      const at = fileViewerPlace(ws);
      if (at > 0 && Number.isFinite(video.duration) && at < video.duration - videoEndMargin(video)) video.currentTime = at;
      state.message.hidden = true;
      state.status.textContent = `${video.videoWidth} × ${video.videoHeight} · Read-only`;
      liveFileRememberOpen(ws);
    };
    video.onerror = () => state.fail(video.error?.code === 2
      ? 'The video could not be loaded. Check your connection and try Reload.'
      : 'This device could not play the video. Its format may be unsupported or the file may be damaged. You can download it to use another player.');
    // The time, when it settles: a pause, a seek, and the leaving itself.
    // Near the end counts as watched: next time starts from the beginning.
    const remember = () => { if (Number.isFinite(video.duration) && video.duration > 0) setFileViewerPlace(ws, video.currentTime < video.duration - videoEndMargin(video) ? video.currentTime : 0); };
    video.addEventListener('pause', remember);
    video.addEventListener('seeked', remember);
    state.cleanups.push(() => { remember(); video.onloadedmetadata = video.onerror = null; video.removeEventListener('pause', remember); video.removeEventListener('seeked', remember); video.pause(); video.removeAttribute('src'); video.load(); });
    video.src = fileViewerURL(ws) + '&v=' + Date.now();
  } catch (error) { if (state.current()) state.fail(error.message); }
}
async function liveFileMountPDF(ws) {
  if (fileWs !== ws || !$('ffCompare')) return;
  const state = fileViewerFrame(ws, 'PDF');
  try {
    await fileViewerJSON('/api/path/info?' + fileViewerQuery(ws), { signal: state.controller.signal });
    if (!state.current()) return;
    const reader = pdfReaderFrame(ws, fileViewerURL(ws), {
      live: state.current,
      fail: state.fail,
      ready: pages => { state.message.hidden = true; state.status.textContent = `${pages} pages · Read-only`; liveFileRememberOpen(ws); },
    });
    reader.frame.id = 'filePDF';
    state.cleanups.push(reader.dispose);
    state.host.append(reader.frame);
  } catch (error) { if (state.current()) state.fail(error.message); }
}
// The PDF reader (pdf.js), at the page this file was left on, telling
// where the reader is as it moves. One reader for the page and for Beside.
// place: { path } (the key of the remembered page). Returns { frame, dispose }.
function pdfReaderFrame(place, url, { live = () => true, fail = () => {}, ready = () => {} } = {}) {
  const frame = document.createElement('iframe');
  frame.className = 'lf-preview-frame';
  frame.title = 'PDF reader: ' + String(place.path).split(/[\\/]/).pop();
  frame.referrerPolicy = 'no-referrer';
  const onMessage = event => {
    if (!live() || event.origin !== location.origin || event.source !== frame.contentWindow || event.data?.type !== 'chattering:pdf') return;
    if (event.data.error) return fail(event.data.error);
    if (event.data.page) return setFileViewerPlace(place, event.data.page > 1 ? event.data.page : 0);
    ready(event.data.pages);
  };
  window.addEventListener('message', onMessage);
  const query = new URLSearchParams({ file: url, eink: document.documentElement.dataset.themeMode === 'binary' ? '1' : '0', page: String(fileViewerPlace(place) || '') });
  frame.src = '/vendor/pdfjs/6.3.289/web/viewer.html?' + query;
  return { frame, dispose: () => { window.removeEventListener('message', onMessage); frame.remove(); } };
}

// A PDF, a picture or a video beside (design/104): read, no editor, and no
// hold on the file workspace, so a file can be edited full page meanwhile.
// The same readers and the same remembered page or time as full page.
// Returns dispose().
function mountFileReader(host, { path, id = '' }) {
  const kind = typeof fileWsKind === 'function' ? fileWsKind(path) : 'code';
  const url = '/api/file/media?' + new URLSearchParams({ id, path });
  const place = { path };
  let disposed = false;
  const cleanups = [];
  host.innerHTML = `<div class="bs-reader"><p class="bs-reader-message" role="status">Opening…</p></div>`;
  const box = host.firstElementChild, message = box.firstElementChild;
  const fail = text => { if (!disposed) { message.hidden = false; message.textContent = text; } };
  const ok = () => { if (!disposed) message.hidden = true; };
  if (kind === 'pdf') {
    const reader = pdfReaderFrame(place, url, { live: () => !disposed, fail, ready: ok });
    box.append(reader.frame);
    cleanups.push(reader.dispose);
  } else if (kind === 'image') {
    const img = document.createElement('img');
    img.alt = String(path).split(/[\\/]/).pop();
    img.onload = ok;
    img.onerror = () => fail('The browser could not show this picture.');
    img.src = url;
    box.append(img);
  } else if (kind === 'video') {
    const video = document.createElement('video');
    video.controls = true; video.playsInline = true; video.preload = 'metadata';
    video.setAttribute('aria-label', String(path).split(/[\\/]/).pop());
    video.onloadedmetadata = () => {
      const at = fileViewerPlace(place);
      if (at > 0 && Number.isFinite(video.duration) && at < video.duration - videoEndMargin(video)) video.currentTime = at;
      ok();
    };
    video.onerror = () => fail('This device could not play the video.');
    const remember = () => { if (Number.isFinite(video.duration) && video.duration > 0) setFileViewerPlace(place, video.currentTime < video.duration - videoEndMargin(video) ? video.currentTime : 0); };
    video.addEventListener('pause', remember);
    video.addEventListener('seeked', remember);
    cleanups.push(() => { remember(); video.pause(); video.removeAttribute('src'); video.load(); });
    video.src = url;
    box.append(video);
  } else if (kind === 'audio') {
    const player = mountAudioPlayer(box, {
      url,
      name: String(path).split(/[\\/]/).pop(),
      place,
      onReady: ok,
      onFail: fail,
    });
    cleanups.push(player.dispose);
  } else {
    fail('This file has no reader here.');
  }
  return () => { if (disposed) return; disposed = true; for (const c of cleanups) { try { c(); } catch {} } host.replaceChildren(); };
}

// Source stays mounted while Preview is visible: switching never discards edits,
// changes their base hash, or saves them implicitly.
function liveFileEnableHTML(ws, opts = {}) {
  if (fileWs !== ws || !ws.editor || !$('htmlPreview')) return;
  $('htmlSource').onclick = () => liveFileShowHTML(ws, false);
  $('htmlPreview').onclick = () => liveFileShowHTML(ws, true);
  if (opts.preview === '1') liveFileShowHTML(ws, true);
}
async function liveFileShowHTML(ws, preview, { route = true } = {}) {
  if (fileWs !== ws || !ws.editor) return;
  ws.htmlPreview?.dispose();
  ws.htmlPreview = null;
  ws.htmlPreviewOpen = preview;
  const code = $('ffCompare')?.querySelector('.code-host');
  if (!code) return;
  code.hidden = preview;
  code.parentElement?.querySelector('.lf-html-preview')?.remove();
  $('htmlSource')?.setAttribute('aria-pressed', String(!preview));
  $('htmlPreview')?.setAttribute('aria-pressed', String(preview));
  // Beside a conversation (or any other page) the route belongs to the middle.
  if (route && ws.placement !== 'beside') setRoute('file', fileWsHash(ws));
  if (!preview) { ws.editor.focus(); return; }
  const host = document.createElement('section'); host.className = 'lf-html-preview';
  const saving = ws.collab ? 'Shared editor — edits save as you type.' : 'Preview of current edits — not saved automatically.';
  host.innerHTML = `<div class="lf-html-note"><span>${saving} Scripts, forms, outside websites and links are disabled; assets stay inside this file’s folder (32 MB per asset).</span><button id="htmlRefresh">Refresh preview</button></div><p class="lf-media-message" role="status">Preparing preview…</p>`;
  code.after(host);
  const message = host.querySelector('[role=status]');
  const state = ws.htmlPreview = { disposed: false, token: null, dispose() {
    if (state.disposed) return;
    state.disposed = true; host.remove();
    if (state.token) fetch('/api/file/preview?token=' + state.token, { method: 'DELETE', keepalive: true }).catch(() => {});
  } };
  const current = () => fileWs === ws && ws.htmlPreview === state && !state.disposed;
  $('htmlRefresh').onclick = () => liveFileShowHTML(ws, true, { route: false });
  const source = ws.editor.getContent();
  try {
    const module = await import('/html-preview.js');
    if (!current()) return;
    // Do not abort this small grant request: always receive and revoke a grant
    // that arrived after navigation, rather than leaving it alive until expiry.
    const grant = await fileViewerJSON('/api/file/preview', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(Object.fromEntries(fileViewerQuery(ws))) });
    state.token = grant.token;
    if (!current()) { fetch('/api/file/preview?token=' + grant.token, { method: 'DELETE', keepalive: true }).catch(() => {}); return; }
    const frame = document.createElement('iframe'); frame.id = 'fileHTML'; frame.className = 'lf-preview-frame';
    frame.title = 'HTML preview: ' + ws.path.split(/[\\/]/).pop();
    frame.setAttribute('sandbox', ''); frame.referrerPolicy = 'no-referrer';
    frame.onload = () => { if (current()) { message.hidden = true; liveFileRememberOpen(ws); } };
    frame.srcdoc = module.prepareHTML(source, new URL(grant.base, location.origin).href);
    host.append(frame);
  } catch (error) { if (current()) message.textContent = 'Could not prepare the preview. ' + error.message; }
}

// CSV and TSV (table-view.js): Table or Text, like HTML's Preview or Source.
// The text editor stays mounted under the table: switching never loses
// edits, and the table shows the text as it is in the editor, saved or not.
// The choice is the device's (a reader of data opens tables; someone who
// edits them may prefer the text), and the route's when a link names it.
const TABLE_PREF_KEY = 'chattering.tableView.v1';
function liveFileEnableTable(ws, opts = {}) {
  if (fileWs !== ws || !ws.editor || !$('tableOn')) return;
  $('tableOn').onclick = () => liveFileShowTable(ws, true, { remember: true });
  $('tableOff').onclick = () => liveFileShowTable(ws, false, { remember: true });
  let pref = 'table';
  try { pref = localStorage.getItem(TABLE_PREF_KEY) || 'table'; } catch {}
  const asked = opts.table === '1' || opts.table === 1 ? true : opts.table === '0' || opts.table === 0 ? false : null;
  // Back from the side list (parked), it shows as it was left.
  const on = asked ?? (opts.resumed && ws.tableOpen != null ? ws.tableOpen : pref !== 'text');
  liveFileShowTable(ws, on, { route: false });
}
function liveFileShowTable(ws, on, { remember = false, route = true } = {}) {
  if (fileWs !== ws || !ws.editor) return;
  ws.tableView?.dispose();
  ws.tableView = null;
  ws.tableOpen = on;
  if (remember) { try { localStorage.setItem(TABLE_PREF_KEY, on ? 'table' : 'text'); } catch {} }
  const code = $('ffCompare').querySelector('.code-host');
  if (!code) return;
  code.hidden = on;
  code.parentElement.querySelector('.lf-table-view')?.remove();
  $('tableOn').setAttribute('aria-pressed', String(on));
  $('tableOff').setAttribute('aria-pressed', String(!on));
  // Beside a conversation the route is the conversation's.
  if (route && ws.placement !== 'beside') setRoute('file', fileWsHash(ws));
  if (!on) { ws.editor.focus(); return; }
  const host = document.createElement('section');
  host.className = 'lf-table-view';
  code.after(host);
  const state = ws.tableState || (ws.tableState = {});
  const view = TableView.mount(host, ws.editor.getContent(), { path: ws.path, state });
  let timer = 0;
  ws.tableView = {
    changed() { clearTimeout(timer); timer = setTimeout(() => { if (ws.tableView && fileWs === ws && ws.editor) view.update(ws.editor.getContent()); }, 250); },
    focusFilter: () => view.focusFilter(),
    dispose() { clearTimeout(timer); view.dispose(); host.remove(); },
  };
  liveFileRememberOpen(ws);
}
