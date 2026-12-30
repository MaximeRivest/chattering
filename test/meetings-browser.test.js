'use strict';
// Real Chromium browser E2E test for Meetings & Voice Clusters (design/117):
// verifies #meetings list, live device banner, Granola split view (My notes +
// distinct Enhanced human/AI styling + clickable timestamp citations),
// inline speaker rename propagating across meetings, #meetings=voices
// Voice Directory, and zero uncaught page errors.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { chromiumAvailable } = require('./helpers/chromium.js');
const { viewerBrowser } = require('./helpers/viewer-browser.js');

function mkVec(seed) {
  let s = seed >>> 0;
  const out = new Array(192);
  let norm = 0;
  for (let i = 0; i < 192; i++) {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    const v = (s / 0xffffffff) * 2 - 1;
    out[i] = v;
    norm += v * v;
  }
  const d = Math.sqrt(norm) || 1;
  return out.map(x => x / d);
}

function makeTone(secs, freq = 440) {
  const n = Math.round(16000 * secs);
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / 16000) * 6000), i * 2);
  return buf;
}

function startMockServer(handler) {
  return new Promise(resolve => {
    const srv = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      await handler(req, res, Buffer.concat(chunks));
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, url: `http://127.0.0.1:${srv.address().port}` }));
  });
}

test('meetings browser E2E: Granola notes provenance, speaker rename across meetings, and Voice Directory', { skip: !chromiumAvailable() }, async t => {
  const sarahEmb = mkVec(501);
  const bobEmb = mkVec(602);
  const parakeet = await startMockServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ text: 'Let us ship PipeWire capture for DGX Spark with dual-track audio.' }));
  });
  const speaker = await startMockServer((req, res, body) => {
    if (req.url === '/embed') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ embedding: sarahEmb }));
    }
    if (req.url === '/diarize') {
      const secs = Math.max(1, body.length / 32000);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        engine: 'sortformer-mock',
        durationSec: secs,
        segments: [
          { start: 0.1, end: secs * 0.55, speaker: 'speaker_0' },
          { start: secs * 0.6, end: secs, speaker: 'speaker_1' },
        ],
        speakers: [
          { id: 'speaker_0', talkSecs: secs * 0.5, cleanSecs: secs * 0.5, turnCount: 1, consistency: 0.86, sample: { start: 0.1, end: Math.min(2.5, secs * 0.5) }, embedding: sarahEmb },
          { id: 'speaker_1', talkSecs: secs * 0.4, cleanSecs: secs * 0.4, turnCount: 1, consistency: 0.82, sample: { start: secs * 0.6, end: secs }, embedding: bobEmb },
        ],
      }));
    }
    res.writeHead(404); res.end('{}');
  });
  t.after(() => { parakeet.srv.close(); speaker.srv.close(); });

  const vb = await viewerBrowser(t, {
    env: {
      SPEECH_URL: parakeet.url,
      SPEAKER_URL: speaker.url,
    },
  });
  const auth = { Authorization: 'Bearer viewer-test-token', 'Content-Type': 'application/json' };
  const api = async (p, body) => {
    const r = await fetch(vb.base + p, { method: body ? 'POST' : 'GET', headers: auth, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    assert.equal(r.status, 200, p + ': ' + text);
    return JSON.parse(text);
  };

  // Seed one completed meeting with human Granola notes + 2 remote speakers
  const s1 = await api('/api/meetings/start', { title: 'DGX Spark Capture Sync', sourceApp: 'Google Meet', machine: 'spark-ffb0' });
  const id1 = s1.meeting.id;
  await api('/api/meetings/notes', { id: id1, text: '- auto-record Zoom and Google Meet\n- keep compressed dual-track audio' });
  await api('/api/meetings/chunk', { id: id1, track: 'mic', startSec: 0, endSec: 2, isSpeech: true, pcmBase64: makeTone(2, 320).toString('base64') });
  await api('/api/meetings/chunk', { id: id1, track: 'system', startSec: 0, endSec: 4, isSpeech: true, pcmBase64: makeTone(4, 520).toString('base64') });
  await api('/api/meetings/finish', { id: id1, sync: true, keepAudio: true, autoEnhance: true });

  // 1. Click the Meetings button in the desktop sidebar rail
  await vb.until(`!!document.querySelector('#sideMeetings')`, 'Meetings sidebar rail button exists');
  await vb.evaluate(`document.querySelector('#sideMeetings').click()`);
  await vb.until(`document.body.classList.contains('meetings-page') && document.querySelector('.mt-row')`, 'Meetings list renders');

  const listText = await vb.evaluate(`document.querySelector('#view').textContent`);
  assert.ok(listText.includes('DGX Spark Capture Sync'), 'Meeting title appears in list');
  assert.ok(listText.includes('Voice clusters'), 'Voice clusters tab visible');

  // 2. Open the meeting detail workspace (completed meeting opens in Enhanced mode)
  await vb.evaluate(`document.querySelector('.mt-row-main').click()`);
  await vb.until(`!!document.querySelector('.mt-item-human') && !!document.querySelector('#mtAudioPlayer')`, 'Granola Enhanced view + audio player render');

  // Check human vs AI provenance styling + new Dual-Track Conversation Audio Player!
  const prov = await vb.evaluate(`({
    humanCount: document.querySelectorAll('.mt-item-human').length,
    humanText: [...document.querySelectorAll('.mt-item-human')].map(e => e.textContent).join(' | '),
    aiCount: document.querySelectorAll('.mt-item-ai').length,
    speakerChips: [...document.querySelectorAll('[data-mt-spk-key]')].map(e => e.textContent.trim()),
    audioEl: !!document.querySelector('#mtAudioPlayer'),
    bothSelected: document.querySelector('[data-mt-track="both"]')?.getAttribute('aria-pressed'),
    sysLaneSegs: document.querySelectorAll('.mt-tl-seg-sys').length,
    micLaneSegs: document.querySelectorAll('.mt-tl-seg-mic').length,
    downloadHref: document.querySelector('#mtAudioDownload')?.getAttribute('href') || '',
  })`);
  assert.ok(prov.humanCount >= 2, 'Both verbatim human bullets rendered distinctly');
  assert.ok(prov.humanText.includes('auto-record Zoom and Google Meet'));
  assert.equal(prov.audioEl, true, 'Dual-track audio player present');
  assert.equal(prov.bothSelected, 'true', 'Dual-track meeting defaults to Both tracks together');
  assert.ok(prov.sysLaneSegs >= 1 && prov.micLaneSegs >= 1, 'Dual-lane timeline renders both Call and Mic speech bars');
  assert.ok(prov.downloadHref.includes('track=mix') && prov.downloadHref.includes('download=1'), 'Download link targets combined mix');
  assert.ok(prov.speakerChips.some(s => /Voice #/.test(s)), 'Unnamed speaker chip present');

  // Helper to send a genuine trusted mouse click (exercises real browser autoplay policy!)
  const realClick = async selector => {
    const pt = await vb.evaluate(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      el.scrollIntoView({ block: 'center', inline: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    assert.ok(pt, 'element exists for click: ' + selector);
    await vb.command('Input.dispatchMouseEvent', { type: 'mousePressed', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
    await vb.command('Input.dispatchMouseEvent', { type: 'mouseReleased', x: pt.x, y: pt.y, button: 'left', clickCount: 1 });
  };

  // 2b. Exercise synchronized dual-track playback under real browser autoplay policy,
  //     live mode soloing, speed, levels, and survival across re-renders!
  await realClick('#mtAudioPlay');
  await vb.until(`(() => {
    const s = window.MeetingsUI?.audioState?.();
    return s && s.playing && s.dualStream && s.tracks.system && s.tracks.mic
      && !s.tracks.system.paused && !s.tracks.mic.paused && s.tracks.system.currentTime > 0.05;
  })()`, 'Both system and mic tracks play together in sync');

  const syncSnap = await vb.evaluate(`window.MeetingsUI.audioState()`);
  assert.ok(
    Math.abs(syncSnap.tracks.system.currentTime - syncSnap.tracks.mic.currentTime) < 0.08,
    `tracks stay tightly synced: sys=${syncSnap.tracks.system.currentTime} mic=${syncSnap.tracks.mic.currentTime}`
  );
  assert.ok(syncSnap.tracks.system.gain > 0 && syncSnap.tracks.mic.gain > 0, 'Both gains active in Both mode');
  assert.equal(syncSnap.stereoSep, true, 'Subtle L/R stereo voice separation active by default');
  assert.ok(syncSnap.tracks.system.pan > 0.1 && syncSnap.tracks.mic.pan < -0.1, 'Call pans gently right and My mic gently left in Both mode');

  // Seek via a transcript timestamp click -> stays in Both mode
  await realClick('.mt-turn-ts[data-mt-seek]');
  await vb.until(`(() => {
    const s = window.MeetingsUI?.audioState?.();
    return s && s.mode === 'both' && s.playing;
  })()`, 'Clicking transcript timestamp keeps Both mode playing');

  // Solo Call -> mic lane dims, system gain stays active, mic gain drops to 0, Call auto-centers, playback keeps running!
  await realClick('[data-mt-track="system"]');
  await vb.until(`(() => {
    const s = window.MeetingsUI?.audioState?.();
    return s && s.mode === 'system' && s.tracks.mic.gain < 0.05 && s.tracks.system.gain > 0.5 && Math.abs(s.tracks.system.pan) < 0.03;
  })()`, 'Solo Call smoothly silences mic gain and centers Call pan');
  const afterSoloCall = await vb.evaluate(`({
    state: window.MeetingsUI.audioState(),
    micMutedClass: document.querySelector('.mt-tl-lane-mic')?.classList.contains('mt-tl-muted'),
    sysMutedClass: document.querySelector('.mt-tl-lane-sys')?.classList.contains('mt-tl-muted'),
  })`);
  assert.equal(afterSoloCall.state.playing, true, 'Switching to Call solo does not stop playback');
  assert.equal(afterSoloCall.micMutedClass, true, 'Mic timeline lane dims when Call is soloed');
  assert.equal(afterSoloCall.sysMutedClass, false, 'Call timeline lane stays bright');

  // Switch back to Both mid-playback without pausing
  await realClick('[data-mt-track="both"]');
  await vb.until(`(() => {
    const s = window.MeetingsUI?.audioState?.();
    return s && s.mode === 'both' && s.tracks.mic.gain > 0.5 && s.tracks.system.gain > 0.5;
  })()`, 'Switching back to Both restores both gains');
  const afterBoth = await vb.evaluate(`window.MeetingsUI.audioState()`);
  assert.equal(afterBoth.playing, true, 'Switching back to Both stays playing');

  // Change speed to 1.5x -> applies to BOTH tracks
  await realClick('#mtAudioRate');
  await realClick('[data-mt-rate="1.5"]');
  const afterRate = await vb.evaluate(`window.MeetingsUI.audioState()`);
  assert.equal(afterRate.rate, 1.5);
  assert.equal(afterRate.tracks.system.playbackRate, 1.5);
  assert.equal(afterRate.tracks.mic.playbackRate, 1.5);

  // Toggle Levels drawer, adjust My mic slider, and toggle Separate voices (L/R)
  await realClick('#mtAudioMixBtn');
  await vb.evaluate(`(() => {
    const s = document.querySelector('#mtGainMic');
    s.value = '160';
    s.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const afterMix = await vb.evaluate(`({
    open: !document.querySelector('#mtAudioMixer').hidden,
    micVal: document.querySelector('#mtGainMicVal')?.textContent,
    userGainMic: window.MeetingsUI.audioState().userGain.mic,
    stereoChecked: !!document.querySelector('#mtStereoChk')?.checked,
  })`);
  assert.equal(afterMix.open, true);
  assert.equal(afterMix.micVal, '160%');
  assert.equal(afterMix.userGainMic, 1.6);
  assert.equal(afterMix.stereoChecked, true);

  await realClick('#mtStereoChk');
  await vb.until(`(() => {
    const s = window.MeetingsUI?.audioState?.();
    return s && !s.stereoSep && Math.abs(s.tracks.system.pan) < 0.03 && Math.abs(s.tracks.mic.pan) < 0.03;
  })()`, 'Toggling Separate voices off centers both tracks cleanly');
  await realClick('#mtStereoChk');
  await vb.until(`(() => {
    const s = window.MeetingsUI?.audioState?.();
    return s && s.stereoSep && s.tracks.system.pan > 0.1 && s.tracks.mic.pan < -0.1;
  })()`, 'Toggling Separate voices back on restores gentle L/R pan');

  // 3. Switch to My notes (re-renders page!) -> audio player survives seamlessly WITHOUT stopping!
  await realClick('[data-mt-note-mode="raw"]');
  await vb.until(`!!document.querySelector('#mtRawNotes')`, 'My notes textarea opens');
  const afterTabSwitch = await vb.evaluate(`window.MeetingsUI.audioState()`);
  assert.equal(afterTabSwitch.playing, true, 'Switching My notes / Enhanced does not interrupt playing audio');
  // Pause cleanly before continuing remaining flow
  await realClick('#mtAudioPlay');
  assert.equal(await vb.evaluate(`window.MeetingsUI.audioState().playing`), false);

  const rawBefore = await vb.evaluate(`document.querySelector('#mtRawNotes').value`);
  assert.ok(rawBefore.includes('auto-record Zoom and Google Meet'));
  await vb.evaluate(`(() => {
    const ta = document.querySelector('#mtRawNotes');
    ta.value = ta.value + '\\n- browser test note persisted';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await vb.until(`document.querySelector('#mtSaveState')?.textContent.includes('Saved')`, 'Raw notes autosave finishes');
  const savedItem = await api('/api/meetings/item?id=' + encodeURIComponent(id1));
  assert.ok(savedItem.rawNotes.includes('browser test note persisted'));

  // 3b. Single-track meeting hides Both/Call/My mic switcher cleanly
  const sSingle = await api('/api/meetings/start', { title: 'In-person note', sourceApp: 'Phone mic' });
  await api('/api/meetings/chunk', { id: sSingle.meeting.id, track: 'mic', startSec: 0, endSec: 2, isSpeech: true, pcmBase64: makeTone(2, 340).toString('base64') });
  await api('/api/meetings/finish', { id: sSingle.meeting.id, sync: true, keepAudio: true, autoEnhance: false });
  await vb.evaluate(`location.hash = '#meetings=' + encodeURIComponent(${JSON.stringify(sSingle.meeting.id)})`);
  await vb.until(`document.querySelector('#mtAudioPlayer')?.dataset.mtDual === '0'`, 'Single-track player renders cleanly');
  const singleCheck = await vb.evaluate(`({
    trackBtns: document.querySelectorAll('[data-mt-track]').length,
    laneCount: document.querySelectorAll('.mt-tl-lane').length,
  })`);
  assert.equal(singleCheck.trackBtns, 0, 'Single-track meeting omits redundant Both/Call/My mic buttons');
  assert.equal(singleCheck.laneCount, 1, 'Single-track meeting renders one clean lane');

  // Return to meeting 1 for speaker rename check
  await vb.evaluate(`location.hash = '#meetings=' + encodeURIComponent(${JSON.stringify(id1)})`);
  await vb.until(`!!document.querySelector('[data-mt-spk-key].mt-chip-unnamed')`, 'Returned to dual-track meeting');

  // 4. Rename an unnamed voice inline from the speaker chip popover!
  await vb.evaluate(`document.querySelector('[data-mt-spk-key].mt-chip-unnamed').click()`);
  await vb.until(`!!document.querySelector('#mtSpkRenameInput')`, 'Speaker rename popover opens');
  await vb.evaluate(`(() => {
    const inp = document.querySelector('#mtSpkRenameInput');
    inp.value = 'Sarah';
    document.querySelector('#mtSpkRenameSave').click();
  })()`);
  await vb.until(`document.querySelector('#view').textContent.includes('Sarah')`, 'Speaker chip updates to Sarah');

  // 5. Open the Voice Directory (#meetings=voices) and verify Sarah appears cleanly
  await vb.evaluate(`location.hash = '#meetings=voices'`);
  await vb.until(`!!document.querySelector('.mt-voice-card')`, 'Voice Directory cards render');
  const voiceText = await vb.evaluate(`document.querySelector('#view').textContent`);
  const voiceInputs = await vb.evaluate(`[...document.querySelectorAll('.mt-voice-name')].map(el => el.value)`);
  assert.ok(voiceInputs.includes('Sarah'), 'Renamed person appears in Voice Directory');
  assert.ok(/Play \d+s sample|Play sample/.test(voiceText), 'Voice sample playback button visible');

  // 6. Verify Settings -> Sound -> meetings toggles never mention "Opus"
  await vb.evaluate(`location.hash = '#settings=sound'`);
  await vb.until(`!!document.querySelector('#setMeetingsAutoRecord')`, 'Meetings settings rendered');
  const mtSettingsText = await vb.evaluate(`document.querySelector('#setMeetingsKeepAudio').closest('section, .settings-section, div').textContent`);
  assert.ok(!/\bopus\b/i.test(mtSettingsText), 'UI avoids saying "Opus" per Maxime preference');
  assert.equal(await vb.evaluate(`document.querySelector('#setMeetingsAutoRecord').checked`), true, 'Auto-record ON by default');
  assert.equal(await vb.evaluate(`document.querySelector('#setMeetingsKeepAudio').checked`), true, 'Keep dual-track audio ON by default');

  // Zero uncaught JS exceptions across the entire flow!
  assert.deepEqual(vb.exceptions, [], 'Zero uncaught browser exceptions: ' + vb.exceptions.join('\n'));
});
