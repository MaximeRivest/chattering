'use strict';
// meeting-capture-platform.js — cross-platform desktop meeting capture adapter
// layer for Linux (PipeWire), macOS (CoreAudio / ScreenCaptureKit / avfoundation),
// and Windows (WASAPI / DirectShow + Win32 ConsentStore) (design/117, design/123).
//
// Client-side device module (used by meeting-capture.js, hotkeys-device.js, and
// `chattering meetings doctor` — NEVER required by hub server.js).
//
// Every platform adapter implements the exact same contract so meeting-capture.js
// keeps its 60 s RAM pre-buffer, adaptive VAD segmentation, offline disk spool,
// device hot-swap handling, and dual-track upload protocol identical across
// Linux, macOS, and Windows:
//   - platform: 'linux' | 'darwin' | 'win32'
//   - driver:   'pipewire' | 'macos-coreaudio' | 'windows-wasapi'
//   - label:    human-readable driver description
//   - isAvailable() -> Promise<{ available, reason, capabilities }>
//   - detectCallState({ systemSpeechActive, chatteringVoiceActive }) -> Promise<Detection>
//   - getDefaultTargets() -> Promise<{ micTarget, sinkTarget }>
//   - spawnTrack(track, target, onData, onExit) -> ChildProcess | null
//   - doctor() -> Promise<DoctorReport>

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');
const pw = require('./pipewire-watch.js');

const RATE = 16000;

const BROWSER_PROC_RE = /\b(chromium|google\s*chrome|chrome|brave|firefox|librewolf|vivaldi|msedge|microsoft\s*edge|edge|arc|safari|zen|opera)\b/i;
const NATIVE_CALL_PROC_RE = /\b(zoom\.us|zoom|cpthost|slack|discord|ms-teams|msteams|teams|microsoft\s*teams|tuple|webex|ciscowebex|facetime|element|signal|telegram|skype|around|pop|whatsapp)\b/i;
const MACOS_LOOPBACK_RE = /\b(blackhole|loopback|soundflower|vb-cable|vbcable|background\s*music|existential|aggregate|multi-output|screencapture|system\s*audio)\b/i;
const WINDOWS_LOOPBACK_RE = /\b(stereo\s*mix|cable\s*output|vb-audio|voicemeeter|loopback|what\s*u\s*hear|wave\s*out|virtual\s*audio)\b/i;

function execText(file, args, { timeout = 3500, env = process.env, allowErrorOutput = false } = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout, maxBuffer: 16 * 1024 * 1024, encoding: 'utf8', env, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        if (allowErrorOutput && (stdout || stderr)) {
          return resolve({ ok: false, stdout: String(stdout || ''), stderr: String(stderr || ''), code: err.code });
        }
        err.stdout = String(stdout || '');
        err.stderr = String(stderr || '');
        return reject(err);
      }
      resolve({ ok: true, stdout: String(stdout || ''), stderr: String(stderr || ''), code: 0 });
    });
  });
}

function findExecutable(names, env = process.env) {
  const list = Array.isArray(names) ? names : [names];
  const pathDirs = String((env && env.PATH) || '').split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32'
    ? String((env && env.PATHEXT) || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
    : [''];
  for (const name of list) {
    if (!name) continue;
    if (path.isAbsolute(name)) {
      try { fs.accessSync(name, fs.constants.X_OK); return name; } catch {}
      continue;
    }
    for (const dir of pathDirs) {
      for (const ext of exts) {
        const cand = path.join(dir, name.toLowerCase().endsWith(ext.toLowerCase()) ? name : name + ext);
        try { fs.accessSync(cand, fs.constants.X_OK); return cand; } catch {}
      }
    }
  }
  return null;
}

// ============================================================================
// 1. LINUX ADAPTER (PipeWire — wraps pipewire-watch.js + pw-cat unchanged)
// ============================================================================

function spawnPipeWireTrack(track, target, onData, onExit, { spawnImpl = spawn } = {}) {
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

  const child = spawnImpl('pw-cat', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', onData);
  let errText = '';
  child.stderr.on('data', d => { errText = (errText + d).slice(-400); });
  child.on('exit', (code, sig) => onExit(code, sig, errText));
  child.on('error', e => onExit(-1, null, e.message));
  return child;
}

function createLinuxPipeWireAdapter({ pwImpl = pw, spawnImpl = spawn, env = process.env } = {}) {
  return {
    platform: 'linux',
    driver: 'pipewire',
    label: 'Linux PipeWire (pw-cat + pw-dump)',

    async isAvailable() {
      const ok = await pwImpl.hasPipeWire();
      return {
        available: ok,
        reason: ok ? '' : 'PipeWire tools (pw-cat / pw-dump) not found on PATH.',
        capabilities: { mic: ok, systemAudio: ok, callDetection: ok, nativeHelper: ok },
      };
    },

    async detectCallState({ systemSpeechActive = false, chatteringVoiceActive = false } = {}) {
      const [graph, windows] = await Promise.all([
        pwImpl.queryPipeWireGraph(),
        pwImpl.queryWindows(env),
      ]);
      return pwImpl.classifyCallState(graph, { windows, systemSpeechActive, chatteringVoiceActive });
    },

    async getDefaultTargets() {
      const graph = await pwImpl.queryPipeWireGraph().catch(() => null);
      return {
        micTarget: (graph && graph.defaultSource && graph.defaultSource.name) || null,
        sinkTarget: (graph && graph.defaultSink && graph.defaultSink.name) || null,
      };
    },

    spawnTrack(track, target, onData, onExit) {
      return spawnPipeWireTrack(track, target, onData, onExit, { spawnImpl });
    },

    async doctor() {
      const checks = [];
      const hasPw = await pwImpl.hasPipeWire();
      checks.push({
        id: 'pipewire',
        name: 'PipeWire CLI (pw-cat, pw-dump)',
        status: hasPw ? 'ok' : 'error',
        detail: hasPw ? 'pw-cat and pw-dump available' : 'pw-cat or pw-dump missing',
        fix: hasPw ? null : 'Install pipewire-utils / pipewire-audio (e.g. apt install pipewire pipewire-audio).',
      });

      let graph = null;
      let windows = [];
      if (hasPw) {
        try {
          graph = await pwImpl.queryPipeWireGraph();
          checks.push({
            id: 'audio-devices',
            name: 'Default mic & call-audio sink',
            status: (graph.defaultSource && graph.defaultSink) ? 'ok' : 'warn',
            detail: `mic: ${(graph.defaultSource && graph.defaultSource.desc) || 'none'} · sink: ${(graph.defaultSink && graph.defaultSink.desc) || 'none'}`,
            fix: (graph.defaultSource && graph.defaultSink) ? null : 'Verify an active PipeWire input source and output sink with `wpctl status`.',
          });
        } catch (e) {
          checks.push({
            id: 'audio-devices',
            name: 'PipeWire audio graph',
            status: 'error',
            detail: `pw-dump query failed: ${e.message}`,
            fix: 'Ensure the PipeWire user session daemon is running (`systemctl --user status pipewire`).',
          });
        }
      }

      try {
        windows = await pwImpl.queryWindows(env);
      } catch {}
      const desktop = env.XDG_CURRENT_DESKTOP || env.DESKTOP_SESSION || (env.HYPRLAND_INSTANCE_SIGNATURE ? 'Hyprland' : 'unknown');
      checks.push({
        id: 'window-detector',
        name: 'Call window detection (niri / Hyprland)',
        status: windows.length ? 'ok' : 'warn',
        detail: windows.length
          ? `${windows.length} window(s) visible (${desktop})`
          : `No compositor windows queried (${desktop}); native call apps & audio-energy fallback still work`,
        fix: windows.length ? null : 'niri and Hyprland provide instant browser call tab matching; other compositors still detect native Zoom/Slack/Discord calls and browser audio.',
      });

      const ffmpegBin = findExecutable('ffmpeg', env);
      checks.push({
        id: 'ffmpeg',
        name: 'ffmpeg (Opus audio compression)',
        status: ffmpegBin ? 'ok' : 'warn',
        detail: ffmpegBin ? `Found at ${ffmpegBin}` : 'ffmpeg not found (meetings fall back to uncompressed WAV)',
        fix: ffmpegBin ? null : 'Install ffmpeg for ~15 MB/hr Opus audio compression.',
      });

      const ok = checks.every(c => c.status !== 'error');
      return {
        platform: 'linux',
        driver: 'pipewire',
        label: this.label,
        ok,
        summary: ok ? 'Linux PipeWire dual-track capture is ready.' : 'PipeWire capture needs attention.',
        checks,
        devices: {
          mics: graph ? graph.sources.map(s => ({ id: s.name, name: s.desc, isDefault: graph.defaultSource && graph.defaultSource.name === s.name })) : [],
          loopbacks: graph ? graph.sinks.map(s => ({ id: s.name, name: s.desc + ' (monitor)', isDefault: graph.defaultSink && graph.defaultSink.name === s.name })) : [],
        },
      };
    },
  };
}

// ============================================================================
// 2. MACOS ADAPTER (CoreAudio / ScreenCaptureKit / avfoundation)
// ============================================================================

/**
 * Pure parser for `ffmpeg -f avfoundation -list_devices true -i ""` stderr output.
 */
function parseAvfoundationDevices(stderrText) {
  const lines = String(stderrText || '').split(/\r?\n/);
  let inAudio = false;
  const audioInputs = [];
  for (const line of lines) {
    if (/AVFoundation audio devices:/i.test(line)) { inAudio = true; continue; }
    if (/AVFoundation video devices:/i.test(line)) { inAudio = false; continue; }
    if (!inAudio) continue;
    const m = /\[(\d+)\]\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    const index = m[1];
    const name = m[2].trim();
    audioInputs.push({
      index,
      id: `:${index}`,
      name,
      isLoopback: MACOS_LOOPBACK_RE.test(name),
    });
  }
  const mics = audioInputs.filter(d => !d.isLoopback);
  const loopbacks = audioInputs.filter(d => d.isLoopback);
  return {
    audioInputs,
    mics,
    loopbacks,
    defaultMic: mics[0] || audioInputs[0] || null,
    defaultLoopback: loopbacks[0] || null,
  };
}

/**
 * Pure parser for macOS `ioreg -c IOAudioEngine -r` output: detects if any
 * audio input engine is currently running (`"IOAudioEngineState" = 1`).
 */
function parseMacOsAudioActive(ioregText) {
  const s = String(ioregText || '');
  // Look for blocks with IOAudioEngineNumActiveUserClients > 0 or IOAudioEngineState = 1
  return /"IOAudioEngineState"\s*=\s*1\b/.test(s);
}

/**
 * Pure classifier for macOS call detection (Zoom/CptHost, Google Meet, Slack
 * Huddle, Teams, Discord, FaceTime) with Chattering self-dictation exclusion.
 */
function classifyMacOsCallState({
  windows = [],
  processes = [],
  micActive = false,
  frontmostApp = '',
  audioDevices = null,
  systemSpeechActive = false,
  chatteringVoiceActive = false,
  env = process.env,
} = {}) {
  const procs = (Array.isArray(processes) ? processes : []).map(p => String(p || '').trim()).filter(Boolean);
  const wins = Array.isArray(windows) ? windows : [];
  const callWin = pw.matchCallWindow(wins);
  const front = String(frontmostApp || '').trim();
  const chatteringFocused = /\bchattering\b/i.test(front)
    || wins.some(w => w && (w.focused || w.is_focused) && /\bchattering\b/i.test(String(w.title || '')));

  const micTarget = (env && env.CHATTERING_MIC_DEVICE)
    || (audioDevices && audioDevices.defaultMic && audioDevices.defaultMic.id)
    || ':0';
  const sinkTarget = (env && env.CHATTERING_SYSTEM_DEVICE)
    || (audioDevices && audioDevices.defaultLoopback && audioDevices.defaultLoopback.id)
    || null;

  // Zoom spawns `CptHost` exclusively while a meeting call is active.
  const zoomMeetingActive = procs.some(p => /^cpthost$/i.test(path.basename(p)));
  const nativeProc = procs.find(p => NATIVE_CALL_PROC_RE.test(path.basename(p)));
  const browserWin = wins.find(w => BROWSER_PROC_RE.test(String((w && (w.app_id || w.app)) || '')));

  const activeInputs = [];
  if (zoomMeetingActive) activeInputs.push({ app: 'Zoom', binary: 'CptHost' });
  else if (micActive && nativeProc) activeInputs.push({ app: path.basename(nativeProc), binary: path.basename(nativeProc) });
  else if (micActive && browserWin) activeInputs.push({ app: browserWin.app_id || browserWin.app || 'Browser', binary: 'browser' });
  else if (micActive) activeInputs.push({ app: front || 'AudioInput', binary: front || 'coreaudio' });

  const activeOutputs = (zoomMeetingActive || systemSpeechActive || (callWin && micActive))
    ? [{ app: (callWin && callWin.app) || 'SystemAudio' }]
    : [];

  if (zoomMeetingActive) {
    return {
      state: 'in-call',
      reason: 'Zoom active meeting process (CptHost) detected on macOS',
      sourceApp: 'Zoom',
      windowTitle: (callWin && callWin.app === 'Zoom' && callWin.title) ? callWin.title : 'Zoom Meeting',
      micTarget,
      sinkTarget,
      isBrowser: false,
      activeInputs,
      activeOutputs,
    };
  }

  if (!micActive) {
    return {
      state: 'idle',
      reason: 'no active macOS microphone engine detected',
      sourceApp: null,
      windowTitle: callWin ? callWin.title : null,
      micTarget,
      sinkTarget,
      isBrowser: false,
      activeInputs: [],
      activeOutputs: [],
    };
  }

  if (chatteringVoiceActive) {
    if (callWin && callWin.kind === 'call' && systemSpeechActive) {
      return {
        state: 'in-call',
        reason: `active ${callWin.app} call with remote speech`,
        sourceApp: callWin.app,
        windowTitle: callWin.title,
        micTarget,
        sinkTarget,
        isBrowser: !!browserWin,
        activeInputs,
        activeOutputs,
      };
    }
    return {
      state: 'idle',
      reason: 'Chattering voice/dictation active (not a meeting)',
      sourceApp: null,
      windowTitle: null,
      micTarget,
      sinkTarget,
      isBrowser: true,
      activeInputs,
      activeOutputs,
    };
  }

  if (callWin && callWin.kind === 'call') {
    const isBrowser = BROWSER_PROC_RE.test(String(callWin.appId || ''));
    if (isBrowser && chatteringFocused && !systemSpeechActive) {
      return {
        state: 'prebuffer',
        reason: `${callWin.app} tab open while Chattering is focused (pre-buffering until remote speech)`,
        sourceApp: callWin.app,
        windowTitle: callWin.title,
        micTarget,
        sinkTarget,
        isBrowser: true,
        activeInputs,
        activeOutputs,
      };
    }
    return {
      state: 'in-call',
      reason: `macOS mic active with ${callWin.app} window`,
      sourceApp: callWin.app,
      windowTitle: callWin.title,
      micTarget,
      sinkTarget,
      isBrowser,
      activeInputs,
      activeOutputs,
    };
  }

  if (nativeProc && !/^(slack|discord|whatsapp)$/i.test(path.basename(nativeProc))) {
    const app = callWin ? callWin.app : path.basename(nativeProc);
    return {
      state: 'in-call',
      reason: `native macOS call app active with mic (${app})`,
      sourceApp: app,
      windowTitle: callWin ? callWin.title : app,
      micTarget,
      sinkTarget,
      isBrowser: false,
      activeInputs,
      activeOutputs,
    };
  }

  if (callWin && callWin.kind === 'chat') {
    if (systemSpeechActive) {
      return {
        state: 'in-call',
        reason: `macOS mic + remote call speech detected in ${callWin.app}`,
        sourceApp: callWin.app,
        windowTitle: callWin.title,
        micTarget,
        sinkTarget,
        isBrowser: BROWSER_PROC_RE.test(String(callWin.appId || '')),
        activeInputs,
        activeOutputs,
      };
    }
    return {
      state: 'prebuffer',
      reason: `${callWin.app} open with active mic (pre-buffering until remote speech confirms call)`,
      sourceApp: callWin.app,
      windowTitle: callWin.title,
      micTarget,
      sinkTarget,
      isBrowser: BROWSER_PROC_RE.test(String(callWin.appId || '')),
      activeInputs,
      activeOutputs,
    };
  }

  return {
    state: 'idle',
    reason: 'macOS mic active without recognized call app or window',
    sourceApp: null,
    windowTitle: null,
    micTarget,
    sinkTarget,
    isBrowser: !!browserWin,
    activeInputs,
    activeOutputs,
  };
}

const MACOS_JXA_INSPECT = `
ObjC.import('stdlib');
const se = Application('System Events');
const out = { frontmostApp: '', windows: [] };
try {
  const fp = se.applicationProcesses.whose({ frontmost: true })[0];
  if (fp) out.frontmostApp = String(fp.name());
} catch (e) {}
const browsers = ['Google Chrome', 'Chromium', 'Brave Browser', 'Arc', 'Microsoft Edge', 'Safari'];
for (const b of browsers) {
  try {
    const app = Application(b);
    if (!app.running()) continue;
    const focused = out.frontmostApp === b;
    for (const w of app.windows()) {
      let title = '';
      try {
        if (b === 'Safari') title = String(w.currentTab().name() || w.name() || '');
        else title = String(w.activeTab().title() || w.name() || '');
      } catch (e) { try { title = String(w.name() || ''); } catch (e2) {} }
      if (title) out.windows.push({ app_id: b, title, focused });
    }
  } catch (e) {}
}
const natives = ['zoom.us', 'Slack', 'Microsoft Teams', 'Discord', 'FaceTime', 'Webex', 'Tuple'];
for (const n of natives) {
  try {
    const procs = se.applicationProcesses.whose({ name: n });
    if (!procs.length) continue;
    const focused = out.frontmostApp === n;
    for (const w of procs[0].windows()) {
      const title = String(w.name() || n);
      out.windows.push({ app_id: n, title, focused });
    }
  } catch (e) {}
}
JSON.stringify(out);
`.trim();

function findMacOsHelper(env = process.env) {
  const candidates = [
    env.CHATTERING_MACOS_AUDIO_HELPER,
    path.join(os.homedir(), '.local', 'bin', 'chattering-macos-audio'),
    'chattering-macos-audio',
    'audiotee',
  ].filter(Boolean);
  return findExecutable(candidates, env);
}

function createMacOsAdapter({ execImpl = execText, spawnImpl = spawn, env = process.env } = {}) {
  let cachedDevices = null;
  let devicesCheckedAt = 0;

  async function discoverDevices(force = false) {
    if (!force && cachedDevices && (Date.now() - devicesCheckedAt) < 15000) return cachedDevices;
    const ffmpegBin = findExecutable('ffmpeg', env);
    const helperBin = findMacOsHelper(env);
    let parsed = { audioInputs: [], mics: [], loopbacks: [], defaultMic: null, defaultLoopback: null };
    if (ffmpegBin) {
      const res = await execImpl(ffmpegBin, ['-f', 'avfoundation', '-list_devices', 'true', '-i', ''], { timeout: 4000, env, allowErrorOutput: true }).catch(() => ({ stderr: '' }));
      parsed = parseAvfoundationDevices(res.stderr || res.stdout || '');
    }
    cachedDevices = { ...parsed, ffmpegBin, helperBin };
    devicesCheckedAt = Date.now();
    return cachedDevices;
  }

  function spawnTrack(track, target, onData, onExit) {
    const helperBin = findMacOsHelper(env);
    const ffmpegBin = findExecutable('ffmpeg', env) || 'ffmpeg';

    // Priority 1: Native ScreenCaptureKit / CoreAudio Tap helper for system audio (zero BlackHole needed!)
    if (track === 'system' && helperBin) {
      const base = path.basename(helperBin).toLowerCase();
      const args = base === 'audiotee'
        ? ['--sample-rate', String(RATE), '--mono']
        : ['--track', 'system', '--rate', String(RATE), '--channels', '1', '--format', 's16le'];
      const child = spawnImpl(helperBin, args, { stdio: ['ignore', 'pipe', 'pipe'], env });
      child.stdout.on('data', onData);
      let errText = '';
      child.stderr.on('data', d => { errText = (errText + d).slice(-400); });
      child.on('exit', (code, sig) => onExit(code, sig, errText));
      child.on('error', e => onExit(-1, null, e.message));
      return child;
    }

    // Priority 2: ffmpeg avfoundation (mic index or loopback device index)
    if (track === 'system' && !target) {
      // No loopback device & no ScreenCaptureKit helper: degrade cleanly to mic-only without crash loop
      return null;
    }
    const devSpec = String(target || ':0').startsWith(':') ? String(target || ':0') : `:${target}`;
    const args = [
      '-nostdin',
      '-loglevel', 'error',
      '-f', 'avfoundation',
      '-i', devSpec,
      '-ac', '1',
      '-ar', String(RATE),
      '-f', 's16le',
      '-acodec', 'pcm_s16le',
      'pipe:1',
    ];
    const child = spawnImpl(ffmpegBin, args, { stdio: ['ignore', 'pipe', 'pipe'], env });
    child.stdout.on('data', onData);
    let errText = '';
    child.stderr.on('data', d => { errText = (errText + d).slice(-400); });
    child.on('exit', (code, sig) => onExit(code, sig, errText));
    child.on('error', e => onExit(-1, null, e.message));
    return child;
  }

  return {
    platform: 'darwin',
    driver: 'macos-coreaudio',
    label: 'macOS CoreAudio (ScreenCaptureKit / avfoundation)',

    async isAvailable() {
      const devs = await discoverDevices(true);
      const hasAudio = !!(devs.ffmpegBin || devs.helperBin);
      const hasSystem = !!(devs.helperBin || devs.defaultLoopback || env.CHATTERING_SYSTEM_DEVICE);
      return {
        available: hasAudio,
        reason: hasAudio ? '' : 'Install ffmpeg (`brew install ffmpeg`) for macOS meeting capture.',
        capabilities: {
          mic: !!devs.ffmpegBin,
          systemAudio: hasSystem,
          callDetection: !!findExecutable('osascript', env),
          nativeHelper: !!devs.helperBin,
        },
      };
    },

    async detectCallState({ systemSpeechActive = false, chatteringVoiceActive = false } = {}) {
      const [devs, jxaRes, psRes, ioregRes] = await Promise.all([
        discoverDevices(false),
        execImpl('osascript', ['-l', 'JavaScript', '-e', MACOS_JXA_INSPECT], { timeout: 2500, env }).catch(() => ({ stdout: '{}' })),
        execImpl('ps', ['-eo', 'comm'], { timeout: 2000, env }).catch(() => ({ stdout: '' })),
        execImpl('ioreg', ['-c', 'IOAudioEngine', '-r'], { timeout: 2000, env }).catch(() => ({ stdout: '' })),
      ]);
      let inspected = { frontmostApp: '', windows: [] };
      try { inspected = JSON.parse(jxaRes.stdout || '{}'); } catch {}
      const processes = String(psRes.stdout || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
      const micActive = parseMacOsAudioActive(ioregRes.stdout);
      return classifyMacOsCallState({
        windows: inspected.windows || [],
        processes,
        micActive,
        frontmostApp: inspected.frontmostApp || '',
        audioDevices: devs,
        systemSpeechActive,
        chatteringVoiceActive,
        env,
      });
    },

    async getDefaultTargets() {
      const devs = await discoverDevices(true);
      return {
        micTarget: env.CHATTERING_MIC_DEVICE || (devs.defaultMic && devs.defaultMic.id) || ':0',
        sinkTarget: env.CHATTERING_SYSTEM_DEVICE || (devs.defaultLoopback && devs.defaultLoopback.id) || null,
      };
    },

    spawnTrack,

    async doctor() {
      const devs = await discoverDevices(true);
      const checks = [];
      checks.push({
        id: 'ffmpeg',
        name: 'ffmpeg (avfoundation capture + Opus)',
        status: devs.ffmpegBin ? 'ok' : 'error',
        detail: devs.ffmpegBin ? `Found at ${devs.ffmpegBin}` : 'ffmpeg not found on PATH',
        fix: devs.ffmpegBin ? null : 'Install ffmpeg: `brew install ffmpeg`',
      });
      checks.push({
        id: 'mic',
        name: 'Microphone device',
        status: devs.defaultMic ? 'ok' : 'warn',
        detail: devs.defaultMic ? `${devs.defaultMic.name} (${devs.defaultMic.id})` : 'No avfoundation audio input detected (check Microphone permission)',
        fix: devs.defaultMic ? null : 'Grant Terminal / Chattering access under System Settings → Privacy & Security → Microphone.',
      });
      const hasSys = !!(devs.helperBin || devs.defaultLoopback || env.CHATTERING_SYSTEM_DEVICE);
      checks.push({
        id: 'system-audio',
        name: 'System / call audio loopback',
        status: hasSys ? 'ok' : 'warn',
        detail: devs.helperBin
          ? `Native ScreenCaptureKit / CoreAudio Tap helper at ${devs.helperBin}`
          : (devs.defaultLoopback
              ? `Virtual loopback device: ${devs.defaultLoopback.name} (${devs.defaultLoopback.id})`
              : 'No ScreenCaptureKit helper or virtual loopback device found — recordings will capture microphone only'),
        fix: hasSys ? null : 'Install BlackHole (`brew install blackhole-2ch`) and create a Multi-Output Device in Audio MIDI Setup, OR install a macOS 14.2+ CoreAudio Process Tap helper (`audiotee` / `CHATTERING_MACOS_AUDIO_HELPER`).',
      });
      checks.push({
        id: 'macos-permissions',
        name: 'macOS Privacy permissions (TCC)',
        status: 'ok',
        detail: 'Required permissions: Microphone, Screen & System Audio Recording (for native system tap), and Automation (for Chrome/Safari tab title detection).',
        fix: 'Open System Settings → Privacy & Security to verify Microphone, Screen & System Audio Recording, and Automation.',
      });
      const ok = checks.every(c => c.status !== 'error');
      return {
        platform: 'darwin',
        driver: 'macos-coreaudio',
        label: this.label,
        ok,
        summary: ok
          ? (hasSys ? 'macOS dual-track meeting capture is ready.' : 'macOS mic capture ready (configure BlackHole or ScreenCaptureKit helper for remote call audio).')
          : 'macOS meeting capture requires ffmpeg.',
        checks,
        devices: {
          mics: devs.mics.map(d => ({ id: d.id, name: d.name, isDefault: devs.defaultMic && devs.defaultMic.id === d.id })),
          loopbacks: devs.loopbacks.map(d => ({ id: d.id, name: d.name, isDefault: devs.defaultLoopback && devs.defaultLoopback.id === d.id })),
        },
      };
    },
  };
}

// ============================================================================
// 3. WINDOWS ADAPTER (WASAPI / DirectShow + Win32 ConsentStore)
// ============================================================================

/**
 * Pure parser for `ffmpeg -list_devices true -f dshow -i dummy` stderr output.
 */
function parseDshowDevices(stderrText) {
  const lines = String(stderrText || '').split(/\r?\n/);
  let inAudio = false;
  const audioInputs = [];
  for (const line of lines) {
    if (/DirectShow audio devices/i.test(line)) { inAudio = true; continue; }
    if (/DirectShow video devices/i.test(line)) { inAudio = false; continue; }
    // Modern ffmpeg prints `(audio)` inline on every device line even without section headers
    const inlineAudio = /\(audio\)\s*$/i.test(line);
    if (!inAudio && !inlineAudio) continue;
    if (/Alternative name/i.test(line)) continue;
    const m = /"([^"]+)"/.exec(line);
    if (!m) continue;
    const name = m[1].trim();
    if (!name) continue;
    audioInputs.push({
      id: name,
      name,
      isLoopback: WINDOWS_LOOPBACK_RE.test(name),
    });
  }
  const mics = audioInputs.filter(d => !d.isLoopback);
  const loopbacks = audioInputs.filter(d => d.isLoopback);
  return {
    audioInputs,
    mics,
    loopbacks,
    defaultMic: mics[0] || audioInputs[0] || null,
    defaultLoopback: loopbacks[0] || null,
  };
}

/**
 * Pure classifier for Windows call detection using visible Win32 windows +
 * Registry ConsentStore active microphone apps (`LastUsedTimeStop == 0`).
 */
function classifyWindowsCallState({
  windows = [],
  activeMicApps = [],
  foregroundPid = null,
  audioDevices = null,
  systemSpeechActive = false,
  chatteringVoiceActive = false,
  env = process.env,
} = {}) {
  const wins = (Array.isArray(windows) ? windows : []).map(w => ({
    pid: Number(w.pid || w.Id) || null,
    app_id: String(w.process || w.ProcessName || w.app_id || '').trim(),
    title: String(w.title || w.MainWindowTitle || '').trim(),
    focused: w.focused === true || (foregroundPid != null && Number(w.pid || w.Id) === Number(foregroundPid)),
  }));
  const micApps = (Array.isArray(activeMicApps) ? activeMicApps : []).map(a => String(a || '').trim()).filter(Boolean);
  const callWin = pw.matchCallWindow(wins);
  const chatteringFocused = wins.some(w => w.focused && /\bchattering\b/i.test(w.title));

  const micTarget = (env && env.CHATTERING_MIC_DEVICE)
    || (audioDevices && audioDevices.defaultMic && audioDevices.defaultMic.id)
    || null;
  const sinkTarget = (env && env.CHATTERING_SYSTEM_DEVICE)
    || (audioDevices && (audioDevices.hasWasapiLoopback ? 'wasapi:loopback' : (audioDevices.defaultLoopback && audioDevices.defaultLoopback.id)))
    || null;

  const activeInputs = micApps.map(a => ({ app: a, binary: a }));
  const activeOutputs = (systemSpeechActive || (micApps.length && callWin)) ? [{ app: (callWin && callWin.app) || 'WASAPI' }] : [];

  if (!micApps.length) {
    return {
      state: 'idle',
      reason: 'no active Windows microphone session detected',
      sourceApp: null,
      windowTitle: callWin ? callWin.title : null,
      micTarget,
      sinkTarget,
      isBrowser: false,
      activeInputs,
      activeOutputs: [],
    };
  }

  const nativeMic = micApps.find(a => NATIVE_CALL_PROC_RE.test(a));
  const browserMic = micApps.find(a => BROWSER_PROC_RE.test(a));

  if (nativeMic) {
    const cleanName = path.basename(nativeMic, '.exe');
    const app = callWin ? callWin.app : cleanName;
    return {
      state: 'in-call',
      reason: `native Windows call app holding microphone (${app})`,
      sourceApp: app,
      windowTitle: callWin ? callWin.title : app,
      micTarget,
      sinkTarget,
      isBrowser: false,
      activeInputs,
      activeOutputs,
    };
  }

  if (browserMic) {
    if (chatteringVoiceActive) {
      if (callWin && callWin.kind === 'call' && systemSpeechActive) {
        return {
          state: 'in-call',
          reason: `active ${callWin.app} call with remote speech`,
          sourceApp: callWin.app,
          windowTitle: callWin.title,
          micTarget,
          sinkTarget,
          isBrowser: true,
          activeInputs,
          activeOutputs,
        };
      }
      return {
        state: 'idle',
        reason: 'Chattering voice/dictation active in browser (not a meeting)',
        sourceApp: null,
        windowTitle: null,
        micTarget,
        sinkTarget,
        isBrowser: true,
        activeInputs,
        activeOutputs,
      };
    }

    if (callWin && callWin.kind === 'call') {
      if (chatteringFocused && !systemSpeechActive) {
        return {
          state: 'prebuffer',
          reason: `${callWin.app} tab open while Chattering is focused (pre-buffering until remote speech)`,
          sourceApp: callWin.app,
          windowTitle: callWin.title,
          micTarget,
          sinkTarget,
          isBrowser: true,
          activeInputs,
          activeOutputs,
        };
      }
      return {
        state: 'in-call',
        reason: `Windows browser mic active with ${callWin.app} window`,
        sourceApp: callWin.app,
        windowTitle: callWin.title,
        micTarget,
        sinkTarget,
        isBrowser: true,
        activeInputs,
        activeOutputs,
      };
    }

    if (callWin && callWin.kind === 'chat') {
      if (systemSpeechActive) {
        return {
          state: 'in-call',
          reason: `browser mic + remote speech detected in ${callWin.app}`,
          sourceApp: callWin.app,
          windowTitle: callWin.title,
          micTarget,
          sinkTarget,
          isBrowser: true,
          activeInputs,
          activeOutputs,
        };
      }
      return {
        state: 'prebuffer',
        reason: `${callWin.app} chat window open with browser mic (pre-buffering until remote speech)`,
        sourceApp: callWin.app,
        windowTitle: callWin.title,
        micTarget,
        sinkTarget,
        isBrowser: true,
        activeInputs,
        activeOutputs,
      };
    }

    if (systemSpeechActive && !chatteringFocused) {
      return {
        state: 'in-call',
        reason: 'Windows browser mic + remote speech detected',
        sourceApp: 'Browser call',
        windowTitle: 'Browser call',
        micTarget,
        sinkTarget,
        isBrowser: true,
        activeInputs,
        activeOutputs,
      };
    }

    return {
      state: 'idle',
      reason: 'Windows browser mic active without call window or remote speech (likely dictation)',
      sourceApp: null,
      windowTitle: null,
      micTarget,
      sinkTarget,
      isBrowser: true,
      activeInputs,
      activeOutputs,
    };
  }

  return {
    state: 'idle',
    reason: 'non-call Windows application holding microphone',
    sourceApp: null,
    windowTitle: null,
    micTarget,
    sinkTarget,
    isBrowser: false,
    activeInputs,
    activeOutputs,
  };
}

const WINDOWS_PS_INSPECT = [
  "$ErrorActionPreference = 'SilentlyContinue'",
  "$wins = @(Get-Process | Where-Object { $_.MainWindowTitle -and $_.MainWindowTitle.Length -gt 0 } | Select-Object @{n='pid';e={$_.Id}}, @{n='process';e={$_.ProcessName}}, @{n='title';e={$_.MainWindowTitle}})",
  "$micApps = @()",
  "foreach ($root in @('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\microphone\\NonPackaged', 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\CapabilityAccessManager\\ConsentStore\\microphone')) {",
  "  if (Test-Path $root) {",
  "    Get-ChildItem $root | ForEach-Object {",
  "      $p = Get-ItemProperty $_.PSPath",
  "      if ($p.LastUsedTimeStart -gt 0 -and $p.LastUsedTimeStop -eq 0) {",
  "        $name = ($_.PSChildName -split '#')[-1]",
  "        if ($name -and $name -ne 'NonPackaged') { $micApps += $name }",
  "      }",
  "    }",
  "  }",
  "}",
  "@{ windows = $wins; activeMicApps = $micApps } | ConvertTo-Json -Depth 4 -Compress",
].join('; ');

function findWindowsHelper(env = process.env) {
  const candidates = [
    env.CHATTERING_WIN_AUDIO_HELPER,
    'chattering-wasapi-audio.exe',
    'chattering-wasapi-audio',
  ].filter(Boolean);
  return findExecutable(candidates, env);
}

function createWindowsWasapiAdapter({ execImpl = execText, spawnImpl = spawn, env = process.env } = {}) {
  let cachedDevices = null;
  let devicesCheckedAt = 0;

  async function discoverDevices(force = false) {
    if (!force && cachedDevices && (Date.now() - devicesCheckedAt) < 15000) return cachedDevices;
    const ffmpegBin = findExecutable(['ffmpeg.exe', 'ffmpeg'], env);
    const psBin = findExecutable(['powershell.exe', 'pwsh.exe', 'pwsh'], env);
    const helperBin = findWindowsHelper(env);
    let parsed = { audioInputs: [], mics: [], loopbacks: [], defaultMic: null, defaultLoopback: null };
    let hasWasapiFormat = false;
    if (ffmpegBin) {
      const [devRes, fmtRes] = await Promise.all([
        execImpl(ffmpegBin, ['-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'], { timeout: 4000, env, allowErrorOutput: true }).catch(() => ({ stderr: '' })),
        execImpl(ffmpegBin, ['-hide_banner', '-formats'], { timeout: 3000, env, allowErrorOutput: true }).catch(() => ({ stdout: '' })),
      ]);
      parsed = parseDshowDevices(devRes.stderr || devRes.stdout || '');
      hasWasapiFormat = /\bwasapi\b/i.test(fmtRes.stdout || '');
    }
    cachedDevices = {
      ...parsed,
      ffmpegBin,
      psBin,
      helperBin,
      hasWasapiLoopback: !!(helperBin || hasWasapiFormat),
      hasWasapiFormat,
    };
    devicesCheckedAt = Date.now();
    return cachedDevices;
  }

  function spawnTrack(track, target, onData, onExit) {
    const helperBin = findWindowsHelper(env);
    const ffmpegBin = findExecutable(['ffmpeg.exe', 'ffmpeg'], env) || 'ffmpeg';

    // Priority 1: Native WASAPI loopback / mic helper (zero virtual cable required!)
    if (helperBin) {
      const args = ['--track', track === 'system' ? 'loopback' : 'mic', '--rate', String(RATE), '--channels', '1', '--format', 's16le'];
      if (target && target !== 'wasapi:loopback') args.push('--device', String(target));
      const child = spawnImpl(helperBin, args, { stdio: ['ignore', 'pipe', 'pipe'], env, windowsHide: true });
      child.stdout.on('data', onData);
      let errText = '';
      child.stderr.on('data', d => { errText = (errText + d).slice(-400); });
      child.on('exit', (code, sig) => onExit(code, sig, errText));
      child.on('error', e => onExit(-1, null, e.message));
      return child;
    }

    if (track === 'system' && target === 'wasapi:loopback') {
      const args = [
        '-nostdin', '-loglevel', 'error',
        '-f', 'wasapi', '-loopback', '1', '-i', 'default',
        '-ac', '1', '-ar', String(RATE), '-f', 's16le', '-acodec', 'pcm_s16le', 'pipe:1',
      ];
      const child = spawnImpl(ffmpegBin, args, { stdio: ['ignore', 'pipe', 'pipe'], env, windowsHide: true });
      child.stdout.on('data', onData);
      let errText = '';
      child.stderr.on('data', d => { errText = (errText + d).slice(-400); });
      child.on('exit', (code, sig) => onExit(code, sig, errText));
      child.on('error', e => onExit(-1, null, e.message));
      return child;
    }

    if (!target) return null;

    const args = [
      '-nostdin', '-loglevel', 'error',
      '-f', 'dshow', '-i', `audio=${target}`,
      '-ac', '1', '-ar', String(RATE), '-f', 's16le', '-acodec', 'pcm_s16le', 'pipe:1',
    ];
    const child = spawnImpl(ffmpegBin, args, { stdio: ['ignore', 'pipe', 'pipe'], env, windowsHide: true });
    child.stdout.on('data', onData);
    let errText = '';
    child.stderr.on('data', d => { errText = (errText + d).slice(-400); });
    child.on('exit', (code, sig) => onExit(code, sig, errText));
    child.on('error', e => onExit(-1, null, e.message));
    return child;
  }

  return {
    platform: 'win32',
    driver: 'windows-wasapi',
    label: 'Windows WASAPI / DirectShow',

    async isAvailable() {
      const devs = await discoverDevices(true);
      const hasAudio = !!(devs.ffmpegBin || devs.helperBin);
      const hasSys = !!(devs.hasWasapiLoopback || devs.defaultLoopback || env.CHATTERING_SYSTEM_DEVICE);
      return {
        available: hasAudio,
        reason: hasAudio ? '' : 'Install ffmpeg (`winget install Gyan.FFmpeg`) for Windows meeting capture.',
        capabilities: {
          mic: !!(devs.helperBin || (devs.ffmpegBin && devs.defaultMic)),
          systemAudio: hasSys,
          callDetection: !!devs.psBin,
          nativeHelper: !!devs.helperBin,
        },
      };
    },

    async detectCallState({ systemSpeechActive = false, chatteringVoiceActive = false } = {}) {
      const devs = await discoverDevices(false);
      let inspected = { windows: [], activeMicApps: [] };
      if (devs.psBin) {
        const psRes = await execImpl(devs.psBin, ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_PS_INSPECT], { timeout: 3000, env }).catch(() => ({ stdout: '{}' }));
        try {
          const parsed = JSON.parse(psRes.stdout || '{}');
          inspected = {
            windows: Array.isArray(parsed.windows) ? parsed.windows : (parsed.windows ? [parsed.windows] : []),
            activeMicApps: Array.isArray(parsed.activeMicApps) ? parsed.activeMicApps : (parsed.activeMicApps ? [parsed.activeMicApps] : []),
          };
        } catch {}
      }
      return classifyWindowsCallState({
        windows: inspected.windows,
        activeMicApps: inspected.activeMicApps,
        audioDevices: devs,
        systemSpeechActive,
        chatteringVoiceActive,
        env,
      });
    },

    async getDefaultTargets() {
      const devs = await discoverDevices(true);
      return {
        micTarget: env.CHATTERING_MIC_DEVICE || (devs.defaultMic && devs.defaultMic.id) || null,
        sinkTarget: env.CHATTERING_SYSTEM_DEVICE || (devs.hasWasapiLoopback ? 'wasapi:loopback' : (devs.defaultLoopback && devs.defaultLoopback.id)) || null,
      };
    },

    spawnTrack,

    async doctor() {
      const devs = await discoverDevices(true);
      const checks = [];
      checks.push({
        id: 'ffmpeg',
        name: 'ffmpeg (DirectShow / WASAPI + Opus)',
        status: devs.ffmpegBin ? 'ok' : 'error',
        detail: devs.ffmpegBin ? `Found at ${devs.ffmpegBin}` : 'ffmpeg not found on PATH',
        fix: devs.ffmpegBin ? null : 'Install ffmpeg: `winget install Gyan.FFmpeg`',
      });
      checks.push({
        id: 'powershell',
        name: 'PowerShell call-window & mic-consent detector',
        status: devs.psBin ? 'ok' : 'warn',
        detail: devs.psBin ? `Found at ${devs.psBin}` : 'PowerShell not found; automatic call detection disabled',
        fix: devs.psBin ? null : 'Ensure powershell.exe or pwsh is available on PATH.',
      });
      checks.push({
        id: 'mic',
        name: 'Microphone device',
        status: devs.defaultMic ? 'ok' : 'warn',
        detail: devs.defaultMic ? devs.defaultMic.name : 'No DirectShow audio microphone discovered',
        fix: devs.defaultMic ? null : 'Enable microphone access for desktop apps in Windows Settings → Privacy & security → Microphone (`ms-settings:privacy-microphone`).',
      });
      const hasSys = !!(devs.hasWasapiLoopback || devs.defaultLoopback || env.CHATTERING_SYSTEM_DEVICE);
      checks.push({
        id: 'system-audio',
        name: 'WASAPI loopback / system call audio',
        status: hasSys ? 'ok' : 'warn',
        detail: devs.helperBin
          ? `Native WASAPI helper at ${devs.helperBin}`
          : (devs.hasWasapiFormat
              ? 'ffmpeg supports native WASAPI loopback'
              : (devs.defaultLoopback
                  ? `Virtual loopback device: ${devs.defaultLoopback.name}`
                  : 'No WASAPI loopback or Stereo Mix / VB-Cable device found — recordings will capture microphone only')),
        fix: hasSys ? null : 'Enable "Stereo Mix" in Sound Control Panel → Recording, install VB-Audio Virtual Cable, or install `chattering-wasapi-audio.exe` (`CHATTERING_WIN_AUDIO_HELPER`).',
      });
      const ok = checks.every(c => c.status !== 'error');
      return {
        platform: 'win32',
        driver: 'windows-wasapi',
        label: this.label,
        ok,
        summary: ok
          ? (hasSys ? 'Windows dual-track WASAPI/DirectShow capture is ready.' : 'Windows mic capture ready (enable Stereo Mix, VB-Cable, or WASAPI helper for remote call audio).')
          : 'Windows meeting capture requires ffmpeg.',
        checks,
        devices: {
          mics: devs.mics.map(d => ({ id: d.id, name: d.name, isDefault: devs.defaultMic && devs.defaultMic.id === d.id })),
          loopbacks: devs.loopbacks.map(d => ({ id: d.id, name: d.name, isDefault: devs.defaultLoopback && devs.defaultLoopback.id === d.id })),
        },
      };
    },
  };
}

// ============================================================================
// Factory & Doctor Runner
// ============================================================================

function createPlatformAdapter({ platform = process.platform, ...opts } = {}) {
  if (platform === 'linux') return createLinuxPipeWireAdapter(opts);
  if (platform === 'darwin') return createMacOsAdapter(opts);
  if (platform === 'win32') return createWindowsWasapiAdapter(opts);
  return {
    platform,
    driver: 'unsupported',
    label: `Unsupported platform (${platform})`,
    async isAvailable() {
      return {
        available: false,
        reason: `Desktop meeting capture is supported on Linux (PipeWire), macOS (CoreAudio), and Windows (WASAPI) — not ${platform}.`,
        capabilities: { mic: false, systemAudio: false, callDetection: false, nativeHelper: false },
      };
    },
    async detectCallState() {
      return { state: 'idle', reason: 'unsupported platform', sourceApp: null, windowTitle: null, micTarget: null, sinkTarget: null, activeInputs: [], activeOutputs: [] };
    },
    async getDefaultTargets() { return { micTarget: null, sinkTarget: null }; },
    spawnTrack() { return null; },
    async doctor() {
      return {
        platform,
        driver: 'unsupported',
        label: `Unsupported platform (${platform})`,
        ok: false,
        summary: `Platform ${platform} is not supported for desktop call capture.`,
        checks: [{ id: 'platform', name: 'Operating system', status: 'error', detail: `Unsupported OS: ${platform}`, fix: 'Use Linux, macOS, Windows, or browser/Android capture.' }],
        devices: { mics: [], loopbacks: [] },
      };
    },
  };
}

async function runMeetingsDoctor(opts = {}) {
  const adapter = createPlatformAdapter(opts);
  return adapter.doctor();
}

function formatDoctorReport(report) {
  const icon = s => (s === 'ok' ? '✓' : s === 'warn' ? '!' : '✗');
  const lines = [
    `Chattering Meetings Capture Doctor (${report.label})`,
    `Status: ${report.ok ? 'READY' : 'NEEDS SETUP'} — ${report.summary}`,
    '',
  ];
  for (const c of (report.checks || [])) {
    lines.push(`  [${icon(c.status)}] ${c.name}: ${c.detail}`);
    if (c.fix) lines.push(`      → ${c.fix}`);
  }
  if (report.devices) {
    const mics = report.devices.mics || [];
    const loops = report.devices.loopbacks || [];
    lines.push('');
    lines.push(`  Microphones (${mics.length}): ${mics.length ? mics.map(d => d.name + (d.isDefault ? ' [default]' : '')).join(', ') : 'none'}`);
    lines.push(`  System/Loopback (${loops.length}): ${loops.length ? loops.map(d => d.name + (d.isDefault ? ' [default]' : '')).join(', ') : 'none'}`);
  }
  return lines.join('\n');
}

module.exports = {
  RATE,
  createPlatformAdapter,
  createLinuxPipeWireAdapter,
  createMacOsAdapter,
  createWindowsWasapiAdapter,
  runMeetingsDoctor,
  formatDoctorReport,
  parseAvfoundationDevices,
  parseMacOsAudioActive,
  classifyMacOsCallState,
  parseDshowDevices,
  classifyWindowsCallState,
  spawnPipeWireTrack,
};
