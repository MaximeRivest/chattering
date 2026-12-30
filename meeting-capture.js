'use strict';
// meeting-capture.js — DGX Spark / Linux PipeWire dual-track meeting recorder
// (design/117). Runs inside hotkeys-device.js on the computer where calls happen
// (DGX Spark, lambda, XPSwhite) and streams chunks to Chattering (lambda) over
// the existing device credential (`chk_…`), with a local spool so network blips
// or server restarts never lose audio.
//
// Features:
//   - Watches PipeWire (`pw-dump`) + Wayland windows (`niri` / Hyprland) every 2 s.
//   - 60-second RAM ring buffer for both `mic` and `system` tracks during prebuffer.
//   - Auto-record by default when Zoom / Google Meet / Slack Huddle is detected
//     (configurable from Chattering Settings → Meetings).
//   - Dual-track `pw-cat -r` capture: 16 kHz mono s16le (`mic` + `system` sink monitor).
//   - Adaptive RMS VAD segmentation per track so speech chunks stream live to
//     Parakeet + TitaNet while continuous audio stays aligned for post-meeting
//     Sortformer diarization & Opus compression.
//   - Local disk spool (`~/.cache/chattering/meeting-spool/<localId>/`) for
//     guaranteed offline/restart durability.
//   - Remote commands from Chattering UI (`start`, `stop`, `discard`).

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const pw = require('./pipewire-watch.js');

const RATE = 16000;
const BYTES_PER_SEC = RATE * 2;
const FRAME_MS = 100;
const FRAME_BYTES = (RATE * 2 * FRAME_MS) / 1000;   // 3200 bytes = 100 ms
const PREBUFFER_DEFAULT_SECS = 60;
const CALL_END_GRACE_MS = 15000;                    // 15 s grace for brief tab refresh / mic toggle
const POLL_MS = 2000;

// Adaptive speech segmenter constants (mirrors speech_http_bridge.py)
const SILENCE_RMS_MIN = 180;                        // int16 RMS floor (~-45 dBFS)
const SILENCE_FACTOR = 2.6;
const PAUSE_FRAMES = 8;                             // 800 ms pause closes an utterance
const MIN_SPEECH_FRAMES = 3;                        // >= 300 ms to count as speech
const MAX_SPEECH_FRAMES = 180;                      // 18 s max single live chunk
const QUIET_FLUSH_FRAMES = 60;                      // flush non-speech audio every 6 s for time alignment
const FLOOR_HISTORY = 100;                          // 10 s rolling noise floor

function frameRms(buf, offset = 0, len = buf.length - offset) {
  const samples = Math.floor(len / 2);
  if (samples <= 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples; i++) {
    const s = buf.readInt16LE(offset + i * 2);
    sum += s * s;
  }
  return Math.sqrt(sum / samples);
}

/**
 * Rolling RAM ring buffer of raw PCM frames (never touches disk unless promoted).
 */
class PcmRingBuffer {
  constructor(maxSecs = PREBUFFER_DEFAULT_SECS) {
    this.maxBytes = Math.max(BYTES_PER_SEC, Math.floor(maxSecs * BYTES_PER_SEC));
    this.chunks = [];
    this.bytes = 0;
  }
  push(buf) {
    if (!buf || !buf.length) return;
    this.chunks.push(buf);
    this.bytes += buf.length;
    while (this.bytes > this.maxBytes && this.chunks.length > 1) {
      const old = this.chunks.shift();
      this.bytes -= old.length;
    }
  }
  drain() {
    const out = this.bytes ? Buffer.concat(this.chunks) : Buffer.alloc(0);
    this.chunks = [];
    this.bytes = 0;
    return out;
  }
  clear() { this.chunks = []; this.bytes = 0; }
}

/**
 * End-align two pre-buffer PCM streams that both ended at `now`.
 * If one stream started delivering later (e.g. a suspended PipeWire sink monitor),
 * left-pad the shorter buffer with silence so both tracks align at the moment
 * recording begins instead of start-aligning at t = 0.
 */
function alignPreBuffers(preMic, preSys) {
  let m = Buffer.isBuffer(preMic) ? preMic : Buffer.alloc(0);
  let s = Buffer.isBuffer(preSys) ? preSys : Buffer.alloc(0);
  if (m.length & 1) m = m.subarray(0, m.length - 1);
  if (s.length & 1) s = s.subarray(0, s.length - 1);
  const maxBytes = Math.max(m.length, s.length);
  if (maxBytes === 0) return { preMic: m, preSys: s, maxBytes: 0 };
  if (m.length < maxBytes) m = Buffer.concat([Buffer.alloc(maxBytes - m.length), m]);
  if (s.length < maxBytes) s = Buffer.concat([Buffer.alloc(maxBytes - s.length), s]);
  return { preMic: m, preSys: s, maxBytes };
}

/**
 * Per-track adaptive VAD chunker.
 * Emits `{ pcm, startSec, endSec, isSpeech }` whenever an utterance closes or
 * quiet audio reaches QUIET_FLUSH_FRAMES.
 */
class TrackSegmenter {
  constructor(track, onChunk, { timelineOriginMs = null } = {}) {
    this.track = track;
    this.onChunk = onChunk;
    this.timelineOriginMs = Number.isFinite(timelineOriginMs) ? timelineOriginMs : null;
    this.carry = Buffer.alloc(0);
    this.recentRms = [];
    this.speechFrames = [];
    this.quietFrames = [];
    this.inSpeech = false;
    this.silenceRun = 0;
    this.speechCount = 0;
    this.totalFrames = 0;
    this.speechStartFrame = 0;
    this.quietStartFrame = 0;
    this.lastSpeechAt = 0;
    this.recentSpeechFrames = 0; // frames of speech in last ~3 s (for remote speech detection)
    this.recentSpeechWindow = [];
    this._stallHits = 0;
    this._minStallSec = Infinity;
  }

  threshold() {
    if (this.recentRms.length < 5) return SILENCE_RMS_MIN;
    const sorted = [...this.recentRms].sort((a, b) => a - b);
    const floor = sorted[Math.floor(sorted.length * 0.15)] || 0;
    return Math.max(SILENCE_RMS_MIN, floor * SILENCE_FACTOR);
  }

  hasRecentSpeech(minFrames = 8) {
    return this.recentSpeechFrames >= minFrames;
  }

  /**
   * Advance the timeline cursor forward after a genuine stream gap (e.g. a
   * `pw-cat` restart on device hot-swap or a suspended PipeWire sink monitor).
   */
  advanceToElapsedSec(elapsedSec) {
    if (!Number.isFinite(elapsedSec) || elapsedSec <= 0) return false;
    const wantFrames = Math.round(elapsedSec * (1000 / FRAME_MS));
    const jump = wantFrames - this.totalFrames;
    if (jump < 5 || jump > 3000) return false; // ignore <0.5s jitter or >5min bogus clock jumps
    this.flush();
    this.carry = Buffer.alloc(0);
    this.totalFrames = wantFrames;
    this._stallHits = 0;
    this._minStallSec = Infinity;
    return true;
  }

  feed(buf, nowMs = null) {
    if (!buf || !buf.length) return;
    if (this.timelineOriginMs !== null && Number.isFinite(nowMs)) {
      const elapsedSec = (nowMs - this.timelineOriginMs) / 1000;
      const trackEndSec = (this.totalFrames * FRAME_MS) / 1000 + (this.carry.length + buf.length) / BYTES_PER_SEC;
      const lagSec = elapsedSec - trackEndSec;
      // Require 3 consecutive lagged feeds so brief scheduler bursts never trigger false jumps,
      // while genuine PipeWire sink-suspend pauses re-lock within ~300 ms.
      if (lagSec >= 0.6) {
        this._stallHits++;
        if (lagSec < this._minStallSec) this._minStallSec = lagSec;
        if (this._stallHits >= 3) {
          const targetSec = (this.totalFrames * FRAME_MS) / 1000 + this._minStallSec;
          this.advanceToElapsedSec(targetSec);
        }
      } else {
        this._stallHits = 0;
        this._minStallSec = Infinity;
      }
    }
    this.carry = this.carry.length ? Buffer.concat([this.carry, buf]) : Buffer.from(buf);
    while (this.carry.length >= FRAME_BYTES) {
      const frame = this.carry.subarray(0, FRAME_BYTES);
      this.carry = this.carry.subarray(FRAME_BYTES);
      this._step(frame);
    }
  }

  _step(frame) {
    const idx = this.totalFrames++;
    const rms = frameRms(frame);
    this.recentRms.push(rms);
    if (this.recentRms.length > FLOOR_HISTORY) this.recentRms.shift();
    const isVoice = rms >= this.threshold();

    this.recentSpeechWindow.push(isVoice ? 1 : 0);
    if (isVoice) this.recentSpeechFrames++;
    if (this.recentSpeechWindow.length > 30) {
      this.recentSpeechFrames -= this.recentSpeechWindow.shift();
    }

    if (isVoice) {
      this.lastSpeechAt = Date.now();
      if (!this.inSpeech) {
        // Flush accumulated quiet frames before speech starts
        if (this.quietFrames.length) {
          // Keep last 2 quiet frames (200 ms) as lead-in padding for crisp Parakeet onset
          const lead = this.quietFrames.splice(-2);
          if (this.quietFrames.length) this._emitQuiet();
          this.speechFrames = lead;
          this.speechStartFrame = idx - lead.length;
        } else {
          this.speechFrames = [];
          this.speechStartFrame = idx;
        }
        this.inSpeech = true;
        this.speechCount = 0;
      }
      this.silenceRun = 0;
      this.speechCount++;
      this.speechFrames.push(Buffer.from(frame));
      if (this.speechFrames.length >= MAX_SPEECH_FRAMES) {
        this._emitSpeech();
      }
    } else if (this.inSpeech) {
      this.silenceRun++;
      this.speechFrames.push(Buffer.from(frame));
      if (this.silenceRun >= PAUSE_FRAMES) {
        this._emitSpeech();
      }
    } else {
      if (!this.quietFrames.length) this.quietStartFrame = idx;
      this.quietFrames.push(Buffer.from(frame));
      if (this.quietFrames.length >= QUIET_FLUSH_FRAMES + 2) {
        // Keep the trailing 2 frames buffered so an imminent speech onset still gets
        // 200 ms lead-in without ever duplicating a single emitted byte.
        this._emitQuiet(this.quietFrames.length - 2);
      }
    }
  }

  _emitSpeech() {
    const frames = this.speechFrames;
    const isRealSpeech = this.speechCount >= MIN_SPEECH_FRAMES;
    const startSec = (this.speechStartFrame * FRAME_MS) / 1000;
    const endSec = ((this.speechStartFrame + frames.length) * FRAME_MS) / 1000;
    this.speechFrames = [];
    this.inSpeech = false;
    this.silenceRun = 0;
    this.speechCount = 0;
    if (frames.length) {
      this.onChunk({ track: this.track, pcm: Buffer.concat(frames), startSec, endSec, isSpeech: isRealSpeech });
    }
  }

  _emitQuiet(count = this.quietFrames.length) {
    const n = Math.min(count, this.quietFrames.length);
    if (n <= 0) return;
    const frames = this.quietFrames.splice(0, n);
    const startSec = (this.quietStartFrame * FRAME_MS) / 1000;
    const endSec = ((this.quietStartFrame + frames.length) * FRAME_MS) / 1000;
    this.quietStartFrame += frames.length;
    this.onChunk({ track: this.track, pcm: Buffer.concat(frames), startSec, endSec, isSpeech: false });
  }

  flush() {
    if (this.inSpeech && this.speechFrames.length) this._emitSpeech();
    if (this.quietFrames.length) this._emitQuiet();
  }
}

/**
 * Spawn one PipeWire `pw-cat -r` 16 kHz mono s16le stream.
 */
function spawnPwTrack(track, target, onData, onExit) {
  const props = track === 'system'
    ? `{ stream.capture.sink = true node.name = "${pw.OWN_NODE_PREFIX}system" media.name = "Chattering Meeting Call Audio" }`
    : `{ node.name = "${pw.OWN_NODE_PREFIX}mic" media.name = "Chattering Meeting Mic" }`;
  const args = [
    '-r',
    '--rate', String(RATE),
    '--channels', '1',
    '--format', 's16',
    '--latency', '100ms',
    '-P', props,
  ];
  if (target) args.push('--target', String(target));
  args.push('-');

  const child = spawn('pw-cat', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', onData);
  let errText = '';
  child.stderr.on('data', d => { errText = (errText + d).slice(-400); });
  child.on('exit', (code, sig) => onExit(code, sig, errText));
  child.on('error', e => onExit(-1, null, e.message));
  return child;
}

/**
 * Meeting capture controller for a Linux PipeWire desktop (DGX Spark / lambda).
 */
function createMeetingCapture({
  desk,
  getLink,
  callApi,
  spoolDir,
  getSettings = () => ({ autoRecord: true, keepAudio: true, preBufferSec: PREBUFFER_DEFAULT_SECS }),
  openMeetingUrl = null,
  log = (...a) => console.error('[meeting-capture]', ...a),
}) {
  let enabled = true;
  let running = false;
  let mode = 'idle'; // 'idle' | 'prebuffer' | 'recording'
  let session = null;
  let preStreams = null; // { micChild, sysChild, micRing, sysRing, sysVad, micTarget, sinkTarget }
  let promptCooldownUntil = 0;
  let callQuietSince = 0;
  let pollTimer = null;
  let uploaderRunning = false;
  let lastStatusPush = 0;
  let chatteringVoiceActive = false;
  const uploadQueue = [];

  const ensureSpoolDir = dir => { try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch {} };

  function stopPrebuffer() {
    if (!preStreams) return;
    try { preStreams.micChild && preStreams.micChild.kill('SIGTERM'); } catch {}
    try { preStreams.sysChild && preStreams.sysChild.kill('SIGTERM'); } catch {}
    preStreams = null;
    if (mode === 'prebuffer') mode = 'idle';
  }

  function startPrebuffer(micTarget, sinkTarget) {
    if (mode === 'recording') return;
    const cfg = getSettings() || {};
    const preSecs = Math.max(10, Math.min(120, Number(cfg.preBufferSec) || PREBUFFER_DEFAULT_SECS));
    if (preStreams && preStreams.micTarget === micTarget && preStreams.sinkTarget === sinkTarget) return;
    stopPrebuffer();
    mode = 'prebuffer';
    const micRing = new PcmRingBuffer(preSecs);
    const sysRing = new PcmRingBuffer(preSecs);
    const sysVad = new TrackSegmenter('system', () => {});
    const micChild = spawnPwTrack('mic', micTarget, buf => micRing.push(buf), () => {});
    const sysChild = spawnPwTrack('system', sinkTarget, buf => { sysRing.push(buf); sysVad.feed(buf); }, () => {});
    preStreams = { micChild, sysChild, micRing, sysRing, sysVad, micTarget, sinkTarget, startedAt: Date.now() };
    log(`pre-buffering mic=${micTarget || 'default'} system=${sinkTarget || 'default'}`);
  }

  // ---- Reliable upload queue with local spool persistence ----
  function enqueue(item) {
    uploadQueue.push(item);
    drainQueue().catch(() => {});
  }

  async function drainQueue() {
    if (uploaderRunning) return;
    uploaderRunning = true;
    try {
      while (uploadQueue.length) {
        const link = getLink();
        if (!link) break;
        const job = uploadQueue[0];
        try {
          if (job.type === 'start') {
            const res = await callApi(link, 'POST', '/api/hotkeys/device/meetings/start', job.body, { timeoutMs: 20000 });
            if (job.onStarted) job.onStarted(res);
          } else if (job.type === 'chunk') {
            const remoteId = job.getRemoteId();
            if (!remoteId) break; // wait until start finishes
            const pcm = job.file ? fs.readFileSync(job.file) : job.pcm;
            await callApi(link, 'POST', '/api/hotkeys/device/meetings/chunk', {
              id: remoteId,
              track: job.track,
              startSec: job.startSec,
              endSec: job.endSec,
              isSpeech: job.isSpeech,
              pcmBase64: pcm.toString('base64'),
            }, { timeoutMs: 60000 });
            if (job.file) { try { fs.unlinkSync(job.file); } catch {} }
          } else if (job.type === 'finish') {
            const remoteId = job.getRemoteId();
            if (!remoteId) break;
            await callApi(link, 'POST', '/api/hotkeys/device/meetings/finish', {
              id: remoteId,
              endedAt: job.endedAt,
              keepAudio: job.keepAudio,
            }, { timeoutMs: 30000 });
            if (job.spoolDir) { try { fs.rmSync(job.spoolDir, { recursive: true, force: true }); } catch {} }
          } else if (job.type === 'discard') {
            const remoteId = job.getRemoteId();
            if (remoteId) {
              await callApi(link, 'POST', '/api/hotkeys/device/meetings/discard', { id: remoteId }, { timeoutMs: 15000 }).catch(() => {});
            }
            if (job.spoolDir) { try { fs.rmSync(job.spoolDir, { recursive: true, force: true }); } catch {} }
          }
          uploadQueue.shift();
        } catch (e) {
          log(`upload ${job.type} retry later: ${e.message}`);
          await new Promise(r => setTimeout(r, 3000));
        }
      }
    } finally {
      uploaderRunning = false;
    }
  }

  function startRecording({ sourceApp = 'Meeting', windowTitle = null, captureMode = 'auto', micTarget = null, sinkTarget = null } = {}) {
    if (mode === 'recording' && session) return session;
    const rawPreMic = preStreams ? preStreams.micRing.drain() : Buffer.alloc(0);
    const rawPreSys = preStreams ? preStreams.sysRing.drain() : Buffer.alloc(0);
    stopPrebuffer();

    const { preMic, preSys, maxBytes: maxPreBytes } = alignPreBuffers(rawPreMic, rawPreSys);

    const localId = 'loc_' + Date.now().toString(36) + '_' + crypto.randomBytes(3).toString('hex');
    const localSpool = path.join(spoolDir, localId);
    ensureSpoolDir(localSpool);

    const preSecs = maxPreBytes / BYTES_PER_SEC;
    const timelineOriginMs = Date.now() - Math.round(preSecs * 1000);
    const startedAt = new Date(timelineOriginMs).toISOString();
    const title = windowTitle && windowTitle.length >= 3 ? windowTitle : (sourceApp || 'Meeting');

    const s = {
      localId,
      remoteId: null,
      spoolDir: localSpool,
      title,
      sourceApp,
      windowTitle,
      captureMode,
      startedAt,
      timelineOriginMs,
      micTarget,
      sinkTarget,
      micChild: null,
      sysChild: null,
      chunkSeq: 0,
      stopped: false,
    };
    session = s;
    mode = 'recording';
    callQuietSince = 0;

    const handleChunk = ({ track, pcm, startSec, endSec, isSpeech }) => {
      if (s.stopped || !pcm || !pcm.length) return;
      const seq = ++s.chunkSeq;
      const file = path.join(localSpool, `${String(seq).padStart(6, '0')}_${track}.pcm`);
      try { fs.writeFileSync(file, pcm); } catch {}
      enqueue({
        type: 'chunk',
        localId: s.localId,
        file,
        track,
        startSec,
        endSec,
        isSpeech,
        getRemoteId: () => s.remoteId,
      });
    };

    s.micSeg = new TrackSegmenter('mic', handleChunk, { timelineOriginMs });
    s.sysSeg = new TrackSegmenter('system', handleChunk, { timelineOriginMs });

    // Enqueue remote meeting creation first so all chunks know s.remoteId
    enqueue({
      type: 'start',
      localId: s.localId,
      body: {
        title,
        sourceApp,
        windowTitle,
        machine: os.hostname(),
        captureMode,
        startedAt,
      },
      onStarted: res => {
        if (res && res.meeting && res.meeting.id) {
          s.remoteId = res.meeting.id;
          if (s.discarded) {
            log(`recording ${s.remoteId} was discarded while starting; requesting remote discard`);
            return;
          }
          log(`recording active: ${s.remoteId} (${sourceApp})`);
          notifyStarted(s);
          pushCaptureStatus(true);
        }
      },
    });

    // Flush the end-aligned 60s RAM pre-buffer through both segmenters so opening words aren't lost!
    if (preMic.length) s.micSeg.feed(preMic);
    if (preSys.length) s.sysSeg.feed(preSys);

    const launchTrack = (track, target, isRestart = false) => {
      let awaitingFirstData = isRestart;
      const child = spawnPwTrack(
        track,
        target,
        buf => {
          if (s.stopped) return;
          const nowMs = Date.now();
          const seg = track === 'mic' ? s.micSeg : s.sysSeg;
          if (awaitingFirstData) {
            awaitingFirstData = false;
            // Re-anchor timeline after a pw-cat restart / device hot-swap so this track
            // never shifts early relative to the other track!
            const elapsedSec = Math.max(0, (nowMs - s.timelineOriginMs) / 1000 - buf.length / BYTES_PER_SEC);
            seg.advanceToElapsedSec(elapsedSec);
          }
          seg.feed(buf, nowMs);
        },
        (code, sig, errText) => {
          if (s.stopped) return;
          log(`pw-cat ${track} exited (${code || sig}): ${errText || ''}; restarting in 1.5s`);
          setTimeout(() => {
            if (!s.stopped && session === s) {
              const t = track === 'mic' ? s.micTarget : s.sinkTarget;
              if (track === 'mic') s.micChild = launchTrack('mic', t, true);
              else s.sysChild = launchTrack('system', t, true);
            }
          }, 1500);
        },
      );
      return child;
    };

    s.micChild = launchTrack('mic', micTarget, false);
    s.sysChild = launchTrack('system', sinkTarget, false);
    pushCaptureStatus(true);
    return s;
  }

  function notifyStarted(s) {
    if (!desk || !desk.notify) return;
    const link = getLink();
    const url = `/#meetings=${encodeURIComponent(s.remoteId)}`;
    desk.notify(
      `Recording · ${s.sourceApp || 'Meeting'}`,
      'Auto-recording mic + call audio. Click Open to take notes.',
      {
        ms: 10000,
        action: 'Open notes',
        onClick: async () => {
          if (openMeetingUrl) return openMeetingUrl(url);
          if (link) {
            try { await callApi(link, 'POST', '/api/hotkeys/device/open', { url }); } catch {}
          }
          if (desk.focusChattering) await desk.focusChattering().catch(() => false);
        },
      },
    ).catch(() => {});
  }

  function stopRecording({ discard = false } = {}) {
    if (!session) return false;
    const s = session;
    session = null;
    mode = 'idle';
    s.stopped = true;
    try { s.micChild && s.micChild.kill('SIGTERM'); } catch {}
    try { s.sysChild && s.sysChild.kill('SIGTERM'); } catch {}
    if (!discard) {
      s.micSeg.flush();
      s.sysSeg.flush();
      const cfg = getSettings() || {};
      enqueue({
        type: 'finish',
        localId: s.localId,
        endedAt: new Date().toISOString(),
        keepAudio: cfg.keepAudio !== false,
        spoolDir: s.spoolDir,
        getRemoteId: () => s.remoteId,
      });
      log(`stopped recording ${s.remoteId || s.localId}; finalizing on server`);
    } else {
      s.discarded = true;
      // Drop any pending chunks/finish jobs belonging to this session from queue
      let startWasQueued = false;
      for (let i = uploadQueue.length - 1; i >= 0; i--) {
        const j = uploadQueue[i];
        if (j.localId !== s.localId) continue;
        if (j.type === 'chunk' || j.type === 'finish') {
          if (j.file) { try { fs.unlinkSync(j.file); } catch {} }
          uploadQueue.splice(i, 1);
        } else if (j.type === 'start' && i > 0) {
          // Start hasn't even begun uploading yet — drop it completely!
          uploadQueue.splice(i, 1);
          startWasQueued = true;
        }
      }
      if (!startWasQueued || s.remoteId) {
        enqueue({
          type: 'discard',
          localId: s.localId,
          spoolDir: s.spoolDir,
          getRemoteId: () => s.remoteId,
        });
      } else {
        try { fs.rmSync(s.spoolDir, { recursive: true, force: true }); } catch {}
      }
      log(`discarded recording ${s.remoteId || s.localId}`);
    }
    pushCaptureStatus(true);
    return true;
  }

  function statusSnapshot() {
    return {
      supported: enabled,
      mode,
      machine: os.hostname(),
      meetingId: session ? session.remoteId : null,
      title: session ? session.title : null,
      sourceApp: session ? session.sourceApp : null,
      startedAt: session ? session.startedAt : null,
      queuedChunks: uploadQueue.length,
    };
  }

  async function pushCaptureStatus(force = false) {
    const link = getLink();
    if (!link) return;
    if (!force && Date.now() - lastStatusPush < 10000) return;
    lastStatusPush = Date.now();
    try {
      const r = await callApi(link, 'POST', '/api/hotkeys/device/meetings/status', statusSnapshot(), { timeoutMs: 8000 });
      if (r && typeof r.chatteringVoiceActive === 'boolean') chatteringVoiceActive = r.chatteringVoiceActive;
      if (r && r.command) await handleRemoteCommand(r.command);
    } catch {}
  }

  async function handleRemoteCommand(cmd) {
    if (!cmd || typeof cmd !== 'object') return;
    if (cmd.action === 'start') {
      const graph = await pw.queryPipeWireGraph().catch(() => null);
      const micTarget = graph && graph.defaultSource ? graph.defaultSource.name : null;
      const sinkTarget = graph && graph.defaultSink ? graph.defaultSink.name : null;
      startRecording({
        sourceApp: cmd.sourceApp || 'Manual recording',
        windowTitle: cmd.title || 'Meeting',
        captureMode: 'manual',
        micTarget,
        sinkTarget,
      });
    } else if (cmd.action === 'stop') {
      stopRecording({ discard: false });
    } else if (cmd.action === 'discard') {
      stopRecording({ discard: true });
    }
  }

  async function tick() {
    if (!running || !enabled) return;
    try {
      const [graph, windows] = await Promise.all([
        pw.queryPipeWireGraph(),
        pw.queryWindows(),
      ]);
      const sysSpeech = !!(preStreams && preStreams.sysVad && preStreams.sysVad.hasRecentSpeech(8));
      const det = pw.classifyCallState(graph, { windows, systemSpeechActive: sysSpeech, chatteringVoiceActive });
      const cfg = getSettings() || {};
      const autoRecord = cfg.autoRecord !== false; // default ON per Maxime's choice

      if (mode === 'recording' && session) {
        // Follow audio device hot-swaps seamlessly mid-call!
        if (det.micTarget && det.micTarget !== session.micTarget) {
          log(`mic switched: ${session.micTarget} -> ${det.micTarget}`);
          session.micTarget = det.micTarget;
          try { session.micChild && session.micChild.kill('SIGTERM'); } catch {}
        }
        if (det.sinkTarget && det.sinkTarget !== session.sinkTarget) {
          log(`sink switched: ${session.sinkTarget} -> ${det.sinkTarget}`);
          session.sinkTarget = det.sinkTarget;
          try { session.sysChild && session.sysChild.kill('SIGTERM'); } catch {}
        }
        // Only auto-stop auto-started recordings when the call actually releases
        // the microphone (NOT merely when switching focus to Chattering to type notes!).
        if (session.captureMode === 'auto') {
          if (!det.activeInputs || !det.activeInputs.length) {
            if (!callQuietSince) callQuietSince = Date.now();
            else if (Date.now() - callQuietSince >= CALL_END_GRACE_MS) {
              log('call ended (mic closed > 15s); finishing meeting');
              stopRecording({ discard: false });
            }
          } else {
            callQuietSince = 0;
          }
        }
      } else {
        // Before acting on a browser mic trigger (entering prebuffer or starting
        // a recording), fetch a fresh chatteringVoiceActive check so we never
        // race the 10-second status heartbeat when the user clicks Chattering's mic!
        let nextDet = det;
        if (det.isBrowser && (det.state === 'in-call' || (det.state === 'prebuffer' && mode === 'idle'))) {
          await pushCaptureStatus(true);
          nextDet = pw.classifyCallState(graph, { windows, systemSpeechActive: sysSpeech, chatteringVoiceActive });
        }
        if (nextDet.state === 'prebuffer') {
          startPrebuffer(nextDet.micTarget, nextDet.sinkTarget);
        } else if (nextDet.state === 'in-call') {
          if (autoRecord) {
            startRecording({
              sourceApp: nextDet.sourceApp || 'Call',
              windowTitle: nextDet.windowTitle || nextDet.sourceApp || 'Call',
              captureMode: 'auto',
              micTarget: nextDet.micTarget,
              sinkTarget: nextDet.sinkTarget,
            });
          } else {
            startPrebuffer(nextDet.micTarget, nextDet.sinkTarget);
            if (Date.now() >= promptCooldownUntil && desk && desk.notify) {
              promptCooldownUntil = Date.now() + 5 * 60 * 1000;
              desk.notify(
                `${nextDet.sourceApp || 'Meeting'} detected`,
                'Last 60s buffered in RAM. Click Record to save notes.',
                {
                  ms: 20000,
                  action: 'Record',
                  onClick: () => startRecording({
                    sourceApp: nextDet.sourceApp || 'Call',
                    windowTitle: nextDet.windowTitle || nextDet.sourceApp || 'Call',
                    captureMode: 'prompted',
                    micTarget: nextDet.micTarget,
                    sinkTarget: nextDet.sinkTarget,
                  }),
                },
              ).catch(() => {});
            }
          }
        } else if (mode === 'prebuffer') {
          stopPrebuffer();
        }
      }
      await pushCaptureStatus(false);
    } catch (e) {
      log('watch warn:', e.message);
    }
  }

  async function start() {
    enabled = await pw.hasPipeWire();
    if (!enabled) {
      log('PipeWire pw-cat/pw-dump not found on this machine; automatic desktop call capture disabled');
      return false;
    }
    running = true;
    log('PipeWire call watcher active (auto-record ready)');
    pollTimer = setInterval(() => { tick().catch(() => {}); }, POLL_MS);
    if (pollTimer.unref) pollTimer.unref();
    tick().catch(() => {});
    return true;
  }

  function stop() {
    running = false;
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null; }
    stopPrebuffer();
    if (mode === 'recording') stopRecording({ discard: false });
  }

  return {
    start,
    stop,
    tick,
    startRecording,
    stopRecording,
    handleRemoteCommand,
    status: statusSnapshot,
    get mode() { return mode; },
  };
}

module.exports = {
  createMeetingCapture,
  PcmRingBuffer,
  TrackSegmenter,
  alignPreBuffers,
  frameRms,
  RATE,
  BYTES_PER_SEC,
};
