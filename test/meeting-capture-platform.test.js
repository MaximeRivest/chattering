'use strict';
// Unit & integration tests for cross-platform meeting capture
// (meeting-capture-platform.js + meeting-capture.js): Linux PipeWire,
// macOS CoreAudio/ScreenCaptureKit, Windows WASAPI/DirectShow, call detection,
// Chattering self-dictation exclusion, dual-track pre-buffer/spool/upload, and
// platform doctor diagnostics.

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CP = require('../meeting-capture-platform.js');
const MC = require('../meeting-capture.js');

function makeFakeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = () => { child.killed = true; };
  return child;
}

function makeTone(secs, freq = 440, amp = 7000) {
  const n = Math.floor(secs * 16000);
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / 16000) * amp), i * 2);
  return buf;
}

test('macOS: parseAvfoundationDevices discovers microphones and virtual loopback devices', () => {
  const stderr = `
[AVFoundation indev @ 0x7f9] AVFoundation video devices:
[AVFoundation indev @ 0x7f9] [0] FaceTime HD Camera
[AVFoundation indev @ 0x7f9] [1] Capture screen 0
[AVFoundation indev @ 0x7f9] AVFoundation audio devices:
[AVFoundation indev @ 0x7f9] [0] MacBook Pro Microphone
[AVFoundation indev @ 0x7f9] [1] BlackHole 2ch
[AVFoundation indev @ 0x7f9] [2] AirPods Pro
`;
  const parsed = CP.parseAvfoundationDevices(stderr);
  assert.equal(parsed.audioInputs.length, 3);
  assert.equal(parsed.defaultMic.id, ':0');
  assert.equal(parsed.defaultMic.name, 'MacBook Pro Microphone');
  assert.equal(parsed.defaultLoopback.id, ':1');
  assert.equal(parsed.defaultLoopback.name, 'BlackHole 2ch');
  assert.equal(parsed.mics.length, 2);
  assert.equal(parsed.loopbacks.length, 1);
});

test('macOS: classifyMacOsCallState detects Zoom CptHost, Meet tabs, Slack prebuffer, and excludes Chattering dictation', () => {
  const devs = { defaultMic: { id: ':0', name: 'MacBook Mic' }, defaultLoopback: { id: ':1', name: 'BlackHole 2ch' } };

  // 1. Zoom active meeting process CptHost
  const zoom = CP.classifyMacOsCallState({
    processes: ['/Applications/zoom.us.app/Contents/MacOS/zoom.us', '/Applications/zoom.us.app/Contents/Frameworks/CptHost.app/Contents/MacOS/CptHost'],
    windows: [{ app_id: 'zoom.us', title: 'Zoom Meeting', focused: true }],
    micActive: true,
    audioDevices: devs,
  });
  assert.equal(zoom.state, 'in-call');
  assert.equal(zoom.sourceApp, 'Zoom');
  assert.equal(zoom.micTarget, ':0');
  assert.equal(zoom.sinkTarget, ':1');

  // 2. Google Meet in Chrome with active mic
  const meet = CP.classifyMacOsCallState({
    processes: ['Google Chrome'],
    windows: [{ app_id: 'Google Chrome', title: 'Meet - abc-defg-hij', focused: true }],
    micActive: true,
    audioDevices: devs,
  });
  assert.equal(meet.state, 'in-call');
  assert.equal(meet.sourceApp, 'Google Meet');

  // 3. Chattering voice dictation active with idle Meet tab -> MUST stay idle
  const dictating = CP.classifyMacOsCallState({
    processes: ['Google Chrome'],
    windows: [{ app_id: 'Google Chrome', title: 'Meet - abc-defg-hij', focused: false }],
    micActive: true,
    chatteringVoiceActive: true,
    systemSpeechActive: false,
    audioDevices: devs,
  });
  assert.equal(dictating.state, 'idle');

  // 4. Slack chat tab -> prebuffers until remote speech arrives
  const slackPre = CP.classifyMacOsCallState({
    processes: ['Slack'],
    windows: [{ app_id: 'Slack', title: 'Slack - #engineering', focused: true }],
    micActive: true,
    systemSpeechActive: false,
    audioDevices: devs,
  });
  assert.equal(slackPre.state, 'prebuffer');

  const slackCall = CP.classifyMacOsCallState({
    processes: ['Slack'],
    windows: [{ app_id: 'Slack', title: 'Slack - #engineering', focused: true }],
    micActive: true,
    systemSpeechActive: true,
    audioDevices: devs,
  });
  assert.equal(slackCall.state, 'in-call');
  assert.equal(slackCall.sourceApp, 'Slack');
});

test('Windows: parseDshowDevices and classifyWindowsCallState detect WASAPI/DirectShow calls & exclude dictation', () => {
  const stderr = `
[dshow @ 000001] "Integrated Webcam" (video)
[dshow @ 000001]   Alternative name "@device_pnp_..."
[dshow @ 000001] "Microphone Array (Realtek(R) Audio)" (audio)
[dshow @ 000001]   Alternative name "@device_cm_..."
[dshow @ 000001] "Stereo Mix (Realtek(R) Audio)" (audio)
[dshow @ 000001] "CABLE Output (VB-Audio Virtual Cable)" (audio)
`;
  const parsed = CP.parseDshowDevices(stderr);
  assert.equal(parsed.mics.length, 1);
  assert.equal(parsed.defaultMic.name, 'Microphone Array (Realtek(R) Audio)');
  assert.equal(parsed.loopbacks.length, 2);
  assert.equal(parsed.defaultLoopback.name, 'Stereo Mix (Realtek(R) Audio)');

  // 1. Native Microsoft Teams holding mic via Windows Registry ConsentStore
  const teams = CP.classifyWindowsCallState({
    windows: [{ pid: 400, process: 'ms-teams', title: 'Weekly Sync | Microsoft Teams', focused: true }],
    activeMicApps: ['ms-teams.exe'],
    audioDevices: { ...parsed, hasWasapiLoopback: true },
  });
  assert.equal(teams.state, 'in-call');
  assert.equal(teams.sourceApp, 'Microsoft Teams');
  assert.equal(teams.sinkTarget, 'wasapi:loopback');

  // 2. Chrome Google Meet call
  const meet = CP.classifyWindowsCallState({
    windows: [{ pid: 500, process: 'chrome', title: 'Meet - xyz-abcd-efg - Google Chrome', focused: true }],
    activeMicApps: ['chrome.exe'],
    audioDevices: parsed,
  });
  assert.equal(meet.state, 'in-call');
  assert.equal(meet.sourceApp, 'Google Meet');
  assert.equal(meet.sinkTarget, 'Stereo Mix (Realtek(R) Audio)');

  // 3. Chrome dictating into Chattering -> stays idle
  const dict = CP.classifyWindowsCallState({
    windows: [{ pid: 500, process: 'chrome', title: 'Chattering - Google Chrome', focused: true }],
    activeMicApps: ['chrome.exe'],
    chatteringVoiceActive: true,
    audioDevices: parsed,
  });
  assert.equal(dict.state, 'idle');

  // 4. Idle when no app holds microphone
  const idle = CP.classifyWindowsCallState({
    windows: [{ pid: 500, process: 'chrome', title: 'Meet - xyz-abcd-efg', focused: true }],
    activeMicApps: [],
    audioDevices: parsed,
  });
  assert.equal(idle.state, 'idle');
});

test('platform doctor produces actionable structured diagnostics on macOS, Windows, and Linux', async () => {
  // Fake executable bin dir so doctor checks can be exercised deterministically on Linux
  const tmpBin = fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-doc-bin-'));
  try {
    const fakeFfmpeg = path.join(tmpBin, 'ffmpeg');
    fs.writeFileSync(fakeFfmpeg, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const fakeEnv = { PATH: tmpBin };

    const macAdapter = CP.createMacOsAdapter({
      env: fakeEnv,
      execImpl: async () => ({
        ok: true,
        stdout: '',
        stderr: 'AVFoundation audio devices:\n[0] MacBook Pro Microphone\n[1] BlackHole 2ch\n',
      }),
    });
    const macDoc = await macAdapter.doctor();
    assert.equal(macDoc.platform, 'darwin');
    assert.equal(macDoc.driver, 'macos-coreaudio');
    assert.equal(macDoc.ok, true);
    assert.equal(macDoc.devices.mics.length, 1);
    assert.equal(macDoc.devices.loopbacks.length, 1);
    const macText = CP.formatDoctorReport(macDoc);
    assert.match(macText, /macOS CoreAudio/);
    assert.match(macText, /BlackHole 2ch/);

    const winAdapter = CP.createWindowsWasapiAdapter({
      env: fakeEnv,
      execImpl: async (_file, args) => {
        if (args.includes('-formats')) return { ok: true, stdout: ' D wasapi Windows Audio Session API\n', stderr: '' };
        return { ok: true, stdout: '', stderr: '"USB Mic" (audio)\n"Stereo Mix" (audio)\n' };
      },
    });
    const winDoc = await winAdapter.doctor();
    assert.equal(winDoc.platform, 'win32');
    assert.equal(winDoc.driver, 'windows-wasapi');
    assert.equal(winDoc.ok, true);
    assert.equal(winDoc.devices.mics[0].name, 'USB Mic');
    assert.match(CP.formatDoctorReport(winDoc), /Windows WASAPI/);

    // Linux adapter wraps pipewire-watch cleanly
    const linAdapter = CP.createLinuxPipeWireAdapter({
      env: fakeEnv,
      pwImpl: {
        hasPipeWire: async () => true,
        queryPipeWireGraph: async () => ({
          sources: [{ name: 'mic1', desc: 'USB Mic' }],
          sinks: [{ name: 'sink1', desc: 'Headset' }],
          defaultSource: { name: 'mic1', desc: 'USB Mic' },
          defaultSink: { name: 'sink1', desc: 'Headset' },
          inputs: [],
          outputs: [],
        }),
        queryWindows: async () => [{ app_id: 'chromium', title: 'Google Meet' }],
        classifyCallState: () => ({ state: 'idle' }),
      },
    });
    const linDoc = await linAdapter.doctor();
    assert.equal(linDoc.platform, 'linux');
    assert.equal(linDoc.driver, 'pipewire');
    assert.equal(linDoc.ok, true);
  } finally {
    fs.rmSync(tmpBin, { recursive: true, force: true });
  }
});

test('meeting-capture.js keeps pre-buffer, spool, dual-track upload & discard identical across non-Linux adapters', async () => {
  const spoolDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-spool-'));
  try {
    const spawned = [];
    const apiCalls = [];
    let currentState = {
      state: 'prebuffer',
      sourceApp: 'Google Meet',
      windowTitle: 'Meet - team-sync',
      micTarget: ':0',
      sinkTarget: ':1',
      isBrowser: true,
      activeInputs: [{ app: 'Google Chrome' }],
      activeOutputs: [{ app: 'Google Chrome' }],
    };

    const mockAdapter = {
      platform: 'darwin',
      driver: 'macos-coreaudio',
      label: 'Mock macOS',
      isAvailable: async () => ({ available: true, reason: '', capabilities: { mic: true, systemAudio: true, callDetection: true } }),
      detectCallState: async () => currentState,
      getDefaultTargets: async () => ({ micTarget: ':0', sinkTarget: ':1' }),
      spawnTrack: (track, target, onData) => {
        const ch = makeFakeChild();
        ch.track = track;
        ch.target = target;
        ch.emitAudio = buf => onData(buf);
        spawned.push(ch);
        return ch;
      },
      doctor: async () => ({ platform: 'darwin', driver: 'macos-coreaudio', ok: true, checks: [] }),
    };

    const cap = MC.createMeetingCapture({
      desk: null,
      adapter: mockAdapter,
      spoolDir,
      getLink: () => ({ server: 'http://127.0.0.1:9999', credential: 'chk_test' }),
      callApi: async (_link, _method, route, body) => {
        apiCalls.push({ route, body });
        if (route.endsWith('/start')) return { ok: true, meeting: { id: 'm_cross_1' } };
        return { ok: true };
      },
      getSettings: () => ({ autoRecord: true, keepAudio: true, preBufferSec: 30 }),
      log: () => {},
    });

    const ok = await cap.start();
    assert.equal(ok, true);
    assert.equal(cap.status().platform, 'darwin');
    assert.equal(cap.status().driver, 'macos-coreaudio');

    // Run one tick to enter prebuffer and feed 1s of audio
    await cap.tick();
    assert.equal(cap.mode, 'prebuffer');
    const preMic = spawned.find(c => c.track === 'mic');
    const preSys = spawned.find(c => c.track === 'system');
    assert.ok(preMic && preSys);
    preMic.emitAudio(makeTone(1.0, 320));
    preSys.emitAudio(makeTone(1.0, 520));

    // Transition to in-call -> promotes pre-buffer + opens recording streams
    currentState = { ...currentState, state: 'in-call' };
    await cap.tick();
    assert.equal(cap.mode, 'recording');
    assert.equal(preMic.killed, true);
    assert.equal(preSys.killed, true);

    const recMic = spawned.filter(c => c.track === 'mic').at(-1);
    const recSys = spawned.filter(c => c.track === 'system').at(-1);
    recMic.emitAudio(makeTone(1.2, 340));
    recSys.emitAudio(makeTone(1.2, 540));

    cap.stopRecording({ discard: false });
    // Wait briefly for async upload queue drain
    for (let i = 0; i < 40; i++) {
      if (apiCalls.some(c => c.route.endsWith('/finish'))) break;
      await new Promise(r => setTimeout(r, 25));
    }
    cap.stop();

    assert.ok(apiCalls.some(c => c.route === '/api/hotkeys/device/meetings/start'));
    const chunks = apiCalls.filter(c => c.route === '/api/hotkeys/device/meetings/chunk');
    assert.ok(chunks.some(c => c.body.track === 'mic'), 'mic chunks uploaded');
    assert.ok(chunks.some(c => c.body.track === 'system'), 'system chunks uploaded');
    assert.ok(apiCalls.some(c => c.route === '/api/hotkeys/device/meetings/finish' && c.body.id === 'm_cross_1'));
  } finally {
    fs.rmSync(spoolDir, { recursive: true, force: true });
  }
});
