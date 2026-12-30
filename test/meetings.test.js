'use strict';
// Unit & store tests for Meetings, Voice Directory clustering, PipeWire call
// detection, VAD segmentation, and FTS5 meeting search (design/117).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const VC = require('../voice-clusters.js');
const M = require('../meetings.js');
const storeMod = require('../meetings-store.js');
const pipeMod = require('../meeting-pipeline.js');
const pw = require('../pipewire-watch.js');
const cap = require('../meeting-capture.js');
const { openSearchIndex } = require('../searchindex.js');

function mkVec(seed, noise = 0) {
  const v = new Array(VC.DIM);
  let x = seed * 2654435761 >>> 0;
  for (let i = 0; i < VC.DIM; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    const base = (x / 0xffffffff) * 2 - 1;
    v[i] = base + (noise ? ((i % 7) - 3) * noise : 0);
  }
  return VC.unit(v);
}

function mixVec(a, b, alpha = 0.25) {
  return VC.unit(a.map((x, i) => x * (1 - alpha) + b[i] * alpha));
}

function makeSinePcm(secs, freq = 440, amp = 8000) {
  const n = Math.floor(secs * 16000);
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / 16000) * amp), i * 2);
  }
  return buf;
}

// ---- voice-clusters.js -----------------------------------------------------

test('voice-clusters: cross-meeting matching, quality gating, rename, merge, and embedding redaction', () => {
  const vSarahCall = mkVec(101);
  const vSarahCall2 = mixVec(vSarahCall, mkVec(102), 0.15); // ~0.95 cosine
  const vSarahMic = mixVec(vSarahCall, mkVec(103), 0.45);   // ~0.65 cosine (channel shift)
  const vMarc = mkVec(201);
  const vMe = mkVec(301);

  // Meeting 1: Sarah & Marc appear as unnamed recurring voices
  let dir = VC.emptyDirectory();
  const r1 = VC.assignMeetingClusters(dir, '2026-12-28-1000-sync', [
    { id: 'speaker_0', track: 'system', talkSecs: 40, cleanSecs: 30, turnCount: 8, consistency: 0.82, embedding: vSarahCall, sample: { start: 2, end: 7 } },
    { id: 'speaker_1', track: 'system', talkSecs: 25, cleanSecs: 20, turnCount: 5, consistency: 0.78, embedding: vMarc, sample: { start: 10, end: 15 } },
    { id: 'self', track: 'mic', assumeSelf: true, talkSecs: 30, cleanSecs: 30, turnCount: 6, consistency: 0.85, embedding: vMe, sample: { start: 0, end: 5 } },
  ], { selfName: 'Maxime', selfPrints: [vMe] });

  dir = r1.dir;
  assert.equal(r1.speakers['mic:self'].isSelf, true);
  assert.equal(r1.speakers['mic:self'].name, 'Maxime');
  assert.equal(r1.speakers['system:speaker_0'].named, false);
  assert.equal(r1.speakers['system:speaker_1'].named, false);
  assert.notEqual(r1.speakers['system:speaker_0'].clusterId, r1.speakers['system:speaker_1'].clusterId);
  assert.equal(r1.sampleJobs.length, 3);

  // Meeting 2: Sarah speaks again -> automatically links to the SAME recurring unnamed cluster!
  const r2 = VC.assignMeetingClusters(dir, '2026-12-28-1400-pricing', [
    { id: 'speaker_0', track: 'system', talkSecs: 18, cleanSecs: 15, turnCount: 4, consistency: 0.80, embedding: vSarahCall2, sample: { start: 1, end: 6 } },
  ], { selfName: 'Maxime', selfPrints: [vMe] });
  dir = r2.dir;
  assert.equal(r2.speakers['system:speaker_0'].clusterId, r1.speakers['system:speaker_0'].clusterId);

  // Rename Voice #1 -> Sarah
  const sarahId = r1.speakers['system:speaker_0'].clusterId;
  const ren = VC.renameVoice(dir, sarahId, 'Sarah', 'Product lead');
  dir = ren.dir;
  assert.equal(ren.voice.name, 'Sarah');

  // Quality gate: noisy short segment must NOT poison Sarah's exemplars
  const beforeExCount = ren.voice.exemplars.length;
  const addedNoisy = VC.addExemplarIfClean(ren.voice, {
    embedding: mkVec(999), channel: 'call', cleanSecs: 1.0, consistency: 0.30, meetingId: 'm_noisy',
  });
  assert.equal(addedNoisy, false);
  assert.equal(ren.voice.exemplars.length, beforeExCount);

  // Meeting 3: Sarah joins on an in-person mic -> matches Sarah & adds a 'mic' channel exemplar
  const r3 = VC.assignMeetingClusters(dir, '2026-12-28-1600-coffee', [
    { id: 'speaker_0', track: 'mic', talkSecs: 22, cleanSecs: 18, turnCount: 6, consistency: 0.76, embedding: vSarahMic, sample: { start: 0, end: 5 } },
  ], { selfName: 'Maxime', selfPrints: [vMe] });
  dir = r3.dir;
  assert.equal(r3.speakers['mic:speaker_0'].clusterId, sarahId);
  assert.equal(r3.speakers['mic:speaker_0'].name, 'Sarah');

  // Public view MUST strip raw 192-d embeddings!
  const pub = VC.publicDirectory(dir);
  for (const v of pub.voices) {
    assert.equal('exemplars' in v, false);
    assert.equal('embedding' in v, false);
  }
  const pubSarah = pub.voices.find(v => v.id === sarahId);
  assert.equal(pubSarah.meetingCount, 3);
  assert.ok(pubSarah.channels.includes('call'));
  assert.ok(pubSarah.channels.includes('mic'));

  // Merge another voice cluster into Sarah
  const marcId = r1.speakers['system:speaker_1'].clusterId;
  const merged = VC.mergeVoices(dir, marcId, sarahId);
  assert.equal(merged.dir.voices.some(v => v.id === marcId), false);
  assert.equal(merged.target.id, sarahId);
});

// ---- meetings.js -----------------------------------------------------------

test('meetings: Granola provenance preservation, generic titles, and @-context depths', () => {
  assert.equal(M.isGenericTitle('Meet – abc-defg-hij'), true);
  assert.equal(M.isGenericTitle('Zoom Workplace'), true);
  assert.equal(M.isGenericTitle('Slack Huddle'), true);
  assert.equal(M.isGenericTitle('Q3 Pricing Architecture Review'), false);

  // Even if LLM omits human bullets, normalizeEnhanced preserves them verbatim as kind='human'
  const enh = M.normalizeEnhanced({
    title: 'Pricing tier discussion',
    summary: 'Aligned on pro tier.',
    sections: [{ heading: 'Pricing', items: [{ kind: 'ai', text: 'Sarah suggested $29/mo', quoteRef: { t0: 75, speaker: 'Sarah' } }] }],
    decisions: ['Launch at $29/mo'],
    action_items: [{ owner: 'Maxime', text: 'Update billing page', t0: 120 }],
  }, { recipe: 'general', rawNotes: '- check enterprise margin\n- keep local-first free tier' });

  assert.ok(enh.sections.some(s => s.items.some(i => i.kind === 'human' && i.text.includes('enterprise margin'))));
  const md = M.renderEnhancedMarkdown({ title: 'Pricing tier discussion', startedAt: '2026-12-28T15:00:00Z', durationSec: 320, speakers: { a: { name: 'Sarah' } }, projects: ['chattering'] }, enh);
  assert.ok(md.includes('**[my note]** check enterprise margin'));
  assert.ok(md.includes('[01:15 · Sarah]'));

  const turns = [
    { id: 't1', t0: 10, t1: 14, track: 'mic', clusterId: 'v_self', speakerName: 'Maxime', text: 'Let us keep local-first free.' },
    { id: 't2', t0: 15, t1: 18, track: 'mic', clusterId: 'v_self', speakerName: 'Maxime', text: 'And charge for hosted sync.' },
    { id: 't3', t0: 20, t1: 25, track: 'system', clusterId: 'v_1', speakerName: 'Sarah', text: 'Agreed, $29 makes sense.' },
  ];
  const merged = M.mergeTranscriptTurns(turns);
  assert.equal(merged.length, 2);
  assert.ok(merged[0].text.includes('local-first free. And charge'));

  const linkCtx = M.renderMeetingContext({ id: '2026-12-28-1000-pricing', title: 'Pricing', durationSec: 320, summary: 'Aligned on $29' }, { depth: 'link' });
  assert.ok(linkCtx.link.includes('chattering meeting show 2026-12-28-1000-pricing'));
  const fullCtx = M.renderMeetingContext({ id: '2026-12-28-1000-pricing', title: 'Pricing', durationSec: 320 }, { depth: 'full', rawNotes: '- my note', enhancedMd: md, turns });
  assert.ok(fullCtx.text.includes('My notes (verbatim)'));
  assert.ok(fullCtx.text.includes('[00:20] Sarah: Agreed, $29 makes sense.'));
});

// ---- pipewire-watch.js & meeting-capture.js --------------------------------

test('pipewire-watch: detects Zoom / Google Meet / Slack Huddle and ignores Chattering dictation', () => {
  const dump = [
    { type: 'PipeWire:Interface:Metadata', info: { props: { 'metadata.name': 'default' } }, metadata: [
      { key: 'default.audio.sink', value: { name: 'alsa_output.kraken' } },
      { key: 'default.audio.source', value: { name: 'alsa_input.kraken' } },
    ] },
    { id: 48, type: 'PipeWire:Interface:Node', info: { state: 'running', props: { 'media.class': 'Audio/Sink', 'node.name': 'alsa_output.kraken', 'node.description': 'Razer Kraken' } } },
    { id: 49, type: 'PipeWire:Interface:Node', info: { state: 'running', props: { 'media.class': 'Audio/Source', 'node.name': 'alsa_input.kraken', 'node.description': 'Razer Kraken Mic' } } },
    { id: 59, type: 'PipeWire:Interface:Node', info: { state: 'running', props: { 'media.class': 'Audio/Source', 'node.name': 'alsa_input.mk08', 'node.description': 'MK08 Mono' } } },
    { id: 98, type: 'PipeWire:Interface:Node', info: { state: 'running', props: { 'media.class': 'Stream/Output/Audio', 'application.name': 'Chromium', 'node.name': 'Chromium', 'media.name': 'Playback' } } },
    { id: 99, type: 'PipeWire:Interface:Node', info: { state: 'running', props: { 'media.class': 'Stream/Input/Audio', 'application.name': 'Chromium input', 'node.name': 'Chromium', 'media.name': 'RecordStream' } } },
    // Own capture nodes must be ignored!
    { id: 200, type: 'PipeWire:Interface:Node', info: { state: 'running', props: { 'media.class': 'Stream/Input/Audio', 'node.name': 'chattering-meeting-mic', 'media.name': 'Chattering Meeting Mic' } } },
    // Link Chromium input specifically to MK08 mic!
    { id: 300, type: 'PipeWire:Interface:Link', info: { 'output-node-id': 59, 'input-node-id': 99, state: 'active' } },
    { id: 301, type: 'PipeWire:Interface:Link', info: { 'output-node-id': 98, 'input-node-id': 48, state: 'active' } },
  ];

  const graph = pw.parsePipeWireDump(dump);
  assert.equal(graph.defaultSink.name, 'alsa_output.kraken');
  assert.equal(graph.defaultSource.name, 'alsa_input.kraken');

  // 1. Google Meet in Chromium -> in-call, following linked MK08 mic!
  const meet = pw.classifyCallState(graph, { windows: [{ title: 'Meet – abc-defg-hij - Chromium', app_id: 'chromium' }] });
  assert.equal(meet.state, 'in-call');
  assert.equal(meet.sourceApp, 'Google Meet');
  assert.equal(meet.micTarget, 'alsa_input.mk08');
  assert.equal(meet.sinkTarget, 'alsa_output.kraken');

  // 2. Slack Huddle & explicit Messenger Call popup -> in-call!
  const huddle = pw.classifyCallState(graph, { windows: [{ title: 'Slack | #eng — Huddle - Chromium', app_id: 'chromium' }] });
  assert.equal(huddle.state, 'in-call');
  assert.equal(huddle.sourceApp, 'Slack Huddle');
  const messengerCallPopup = pw.classifyCallState(graph, { windows: [{ title: 'Messenger Call - Chromium', app_id: 'chromium' }] });
  assert.equal(messengerCallPopup.state, 'in-call');
  assert.equal(messengerCallPopup.sourceApp, 'Messenger');

  // 2b. Dual-purpose chat tabs (Messenger / WhatsApp / Slack text chat) NEVER auto-record
  //     on dictation or without remote speech! They pre-buffer in RAM until remote speech arrives.
  const messengerChatNoSpeech = pw.classifyCallState(graph, {
    windows: [{ title: 'Daphné, Chantal, Jonatan | Messenger - Chromium', app_id: 'chromium', is_focused: true }],
    systemSpeechActive: false,
  });
  assert.equal(messengerChatNoSpeech.state, 'prebuffer');
  const messengerChatDictating = pw.classifyCallState(graph, {
    windows: [
      { title: 'Daphné, Chantal, Jonatan | Messenger - Chromium', app_id: 'chromium', is_focused: false },
      { title: 'Chattering', app_id: 'chrome-lambda.tail69222b.ts.net__-Default', is_focused: true },
    ],
    systemSpeechActive: false,
  });
  assert.equal(messengerChatDictating.state, 'idle');
  const messengerChatChatteringMic = pw.classifyCallState(graph, {
    windows: [{ title: 'Daphné, Chantal, Jonatan | Messenger - Chromium', app_id: 'chromium', is_focused: true }],
    chatteringVoiceActive: true,
    systemSpeechActive: false,
  });
  assert.equal(messengerChatChatteringMic.state, 'idle');
  // Once real remote speech starts inside a Messenger/WhatsApp chat tab (actual call!), it promotes!
  const messengerChatLiveCall = pw.classifyCallState(graph, {
    windows: [{ title: 'Daphné, Chantal, Jonatan | Messenger - Chromium', app_id: 'chromium', is_focused: true }],
    systemSpeechActive: true,
  });
  assert.equal(messengerChatLiveCall.state, 'in-call');
  assert.equal(messengerChatLiveCall.sourceApp, 'Messenger');
  const whatsappLiveCall = pw.classifyCallState(graph, {
    windows: [{ title: 'WhatsApp - Chromium', app_id: 'chromium', is_focused: true }],
    systemSpeechActive: true,
  });
  assert.equal(whatsappLiveCall.state, 'in-call');
  assert.equal(whatsappLiveCall.sourceApp, 'WhatsApp');

  // 3. Backgrounded call tab (coding editor focused, NOT Chattering) -> prebuffer until remote speech, then in-call!
  const pre = pw.classifyCallState(graph, { windows: [{ title: 'nvim — foot', app_id: 'foot', is_focused: true }], systemSpeechActive: false });
  assert.equal(pre.state, 'prebuffer');
  const bgCall = pw.classifyCallState(graph, { windows: [{ title: 'nvim — foot', app_id: 'foot', is_focused: true }], systemSpeechActive: true });
  assert.equal(bgCall.state, 'in-call');

  // 4. Chattering Frog call / dictation + Kokoro TTS in same Chromium -> idle (NO false meeting!)
  const frogFocused = pw.classifyCallState(graph, {
    windows: [{ title: 'Chattering', app_id: 'chrome-lambda.tail69222b.ts.net__-Default', is_focused: true }],
    systemSpeechActive: true,
  });
  assert.equal(frogFocused.state, 'idle');
  const frogServerFlag = pw.classifyCallState(graph, {
    windows: [{ title: 'nvim — foot', app_id: 'foot', is_focused: true }],
    systemSpeechActive: true,
    chatteringVoiceActive: true,
  });
  assert.equal(frogServerFlag.state, 'idle');

  // 5. Real Google Meet window open while typing notes in Chattering -> STILL in-call!
  //    And if dictating in Chattering while an idle Meet tab is silent -> idle!
  const meetWhileNotes = pw.classifyCallState(graph, {
    windows: [
      { title: 'Chattering', app_id: 'chrome-lambda.tail69222b.ts.net__-Default', is_focused: true },
      { title: 'Meet – abc-defg-hij - Chromium', app_id: 'chromium-browser', is_focused: false },
    ],
    chatteringVoiceActive: false,
  });
  assert.equal(meetWhileNotes.state, 'in-call');
  assert.equal(meetWhileNotes.sourceApp, 'Google Meet');
  const idleMeetWhileDictating = pw.classifyCallState(graph, {
    windows: [
      { title: 'Chattering', app_id: 'chrome-lambda.tail69222b.ts.net__-Default', is_focused: true },
      { title: 'Meet – abc-defg-hij - Chromium', app_id: 'chromium-browser', is_focused: false },
    ],
    chatteringVoiceActive: true,
    systemSpeechActive: false,
  });
  assert.equal(idleMeetWhileDictating.state, 'idle');

  // 6. Chattering browser dictation ONLY (mic open, no Chromium playback, no call window) -> idle!
  const dictGraph = { ...graph, outputs: [] };
  const dict = pw.classifyCallState(dictGraph, { windows: [{ title: 'Chattering · Zoom discussion - Chromium', app_id: 'chromium' }] });
  assert.equal(dict.state, 'idle');

  // 7. Robust multi-array pw-dump parsing & internal PipeWire filter-chain node exclusion
  const multi = pw.parseJsonDump('[{"id":1}]\n[{"id":2,"info":{"state":"running","props":{"media.class":"Stream/Input/Audio","node.name":"spark_input.kraken_voice"}}}]');
  assert.equal(multi.length, 2);
  const filterGraph = pw.parsePipeWireDump([
    { id: 64, type: 'PipeWire:Interface:Node', info: { state: 'running', props: { 'media.class': 'Stream/Input/Audio', 'node.name': 'spark_input.kraken_voice' } } },
  ]);
  const filterDet = pw.classifyCallState(filterGraph, { windows: [{ title: 'Meet – abc-defg-hij - Chromium', app_id: 'chromium' }] });
  assert.equal(filterDet.state, 'idle');
});

test('meeting-capture: PcmRingBuffer and TrackSegmenter separate speech bursts cleanly', () => {
  const ring = new cap.PcmRingBuffer(2); // 2 seconds max = 64000 bytes
  ring.push(Buffer.alloc(40000, 1));
  ring.push(Buffer.alloc(40000, 2));
  const drained = ring.drain();
  assert.equal(drained.length, 40000);
  assert.equal(drained[0], 2);

  const chunks = [];
  const seg = new cap.TrackSegmenter('system', c => chunks.push(c));
  seg.feed(Buffer.alloc(16000 * 2 * 1, 0));     // 1 s silence
  seg.feed(makeSinePcm(1.2, 440, 6000));        // 1.2 s speech
  seg.feed(Buffer.alloc(16000 * 2 * 1, 0));     // 1 s pause -> closes speech utterance!
  seg.flush();

  const speech = chunks.filter(c => c.isSpeech);
  assert.equal(speech.length, 1);
  assert.ok(speech[0].startSec >= 0.7 && speech[0].startSec <= 1.1);
  assert.ok(speech[0].endSec >= 2.0);

  // Zero-duplication invariant: total emitted PCM across quiet flushes & multiple speech onsets
  // must equal the exact fed duration with contiguous startSec/endSec boundaries!
  const chunks2 = [];
  const seg2 = new cap.TrackSegmenter('mic', c => chunks2.push(c));
  seg2.feed(Buffer.alloc(16000 * 2 * 7, 0));    // 7s quiet (> 6s QUIET_FLUSH_FRAMES)
  seg2.feed(makeSinePcm(1.0, 440, 6000));       // 1s speech
  seg2.feed(Buffer.alloc(16000 * 2 * 1.5, 0));  // 1.5s quiet
  seg2.feed(makeSinePcm(1.0, 520, 6000));       // 1s speech
  seg2.feed(Buffer.alloc(16000 * 2 * 1.0, 0));  // 1s quiet
  seg2.flush();
  const totalBytes = chunks2.reduce((n, c) => n + c.pcm.length, 0);
  assert.equal(totalBytes, 16000 * 2 * 11.5, 'zero bytes duplicated or dropped across quiet flushes and speech onsets');
  for (let i = 1; i < chunks2.length; i++) {
    assert.ok(Math.abs(chunks2[i].startSec - chunks2[i - 1].endSec) < 1e-6, 'chunk boundaries stay strictly contiguous');
  }

  // Pre-buffer end-alignment: shorter stream is left-padded with silence so both end at `now`
  const preMic = makeSinePcm(5.0, 320, 4000);
  const preSys = makeSinePcm(2.0, 520, 5000);
  const aligned = cap.alignPreBuffers(preMic, preSys);
  assert.equal(aligned.preMic.length, preMic.length);
  assert.equal(aligned.preSys.length, preMic.length, 'shorter pre-buffer left-padded to match longer');
  assert.equal(aligned.preSys.subarray(0, 16000 * 2 * 3).every(b => b === 0), true, 'leading 3s of shorter pre-buffer is silence');
  assert.deepEqual(aligned.preSys.subarray(16000 * 2 * 3), preSys, 'trailing 2s preserves exact audio');

  // Stream restart / sustained stall re-anchors timeline forward cleanly
  const stallChunks = [];
  const segStall = new cap.TrackSegmenter('system', c => stallChunks.push(c), { timelineOriginMs: 100000 });
  segStall.feed(Buffer.alloc(16000 * 2 * 1.0, 0), 101000);
  assert.equal(segStall.advanceToElapsedSec(4.0), true, 'restart advances timeline across 3s gap');
  segStall.feed(makeSinePcm(1.0, 440, 6000), 105000);
  segStall.flush();
  const afterGap = stallChunks.find(c => c.isSpeech);
  assert.ok(afterGap && Math.abs(afterGap.startSec - 4.0) < 0.05, 'speech after restart starts at wall-clock 4.0s: ' + afterGap?.startSec);
});

// ---- meetings-store.js & searchindex.js ------------------------------------

test('meetings-store: dual-track Opus encoding, sample extraction, voice rename/merge propagation, and FTS5 search', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-meetings-store-'));
  const dbFile = path.join(root, 'search.db');
  try {
    const m1 = await storeMod.store.create(root, { title: 'Google Meet', sourceApp: 'Google Meet', machine: 'spark-ffb0', projects: ['chattering'] });
    await storeMod.store.saveRawNotes(root, m1.id, '- check PipeWire dual track\n- add voice clustering');
    await storeMod.store.appendAudio(root, m1.id, 'mic', makeSinePcm(2.0, 320, 4000));
    await storeMod.store.appendAudio(root, m1.id, 'system', makeSinePcm(3.0, 520, 5000));

    const v1 = mkVec(42);
    const v2 = mkVec(99);
    const assigned = VC.assignMeetingClusters(await storeMod.store.getVoices(root), m1.id, [
      { id: 'speaker_0', track: 'system', talkSecs: 3.0, cleanSecs: 3.0, turnCount: 1, consistency: 0.85, embedding: v1, sample: { start: 0.2, end: 2.8 } },
    ], { selfName: 'Maxime' });
    const voiceId = assigned.speakers['system:speaker_0'].clusterId;
    const sample = await storeMod.store.extractSample(root, m1.id, 'system', 0.2, 2.8, voiceId);
    assert.ok(sample && sample.file.startsWith('voice-samples/'));
    assigned.dir.voices.find(v => v.id === voiceId).sample = sample;
    await storeMod.store.saveVoices(root, assigned.dir);

    await storeMod.store.replaceTranscript(root, m1.id, [
      { id: 't1', t0: 0.2, t1: 2.8, track: 'system', localSpeaker: 'speaker_0', clusterId: voiceId, speakerName: 'Voice #1', text: 'Sortformer diarization works well on GPU 1.' },
    ], assigned.speakers);

    // Finalize dual-track compressed audio (Opus via ffmpeg on lambda, or WAV fallback)
    const fin = await storeMod.store.finalizeAudio(root, m1.id, { keepAudio: true });
    assert.ok(fin.audio.mic && fin.audio.mic.bytes > 0);
    assert.ok(fin.audio.system && fin.audio.system.bytes > 0);

    // Byte-range read & decode back to PCM for re-processing
    const range = await storeMod.store.readAudioChunk(root, m1.id, 'system', { start: 0, end: 1023 });
    assert.ok(range.chunk.length > 0 && range.total >= range.chunk.length);
    const decoded = await storeMod.store.readAudioPcm(root, m1.id, 'system');
    assert.ok(decoded.length >= 16000 * 2 * 2.5);

    // Voice sample readable
    const sampBytes = await storeMod.store.readSample(root, voiceId);
    assert.ok(sampBytes.bytes.length > 100);

    // Rename voice -> propagates into meeting.json & transcript.jsonl!
    const ren = await storeMod.store.renameVoice(root, voiceId, 'Alice');
    assert.deepEqual(ren.affected, [m1.id]);
    const got = await storeMod.store.get(root, m1.id);
    assert.equal(got.transcript[0].speakerName, 'Alice');
    assert.equal(got.meeting.speakers['system:speaker_0'].name, 'Alice');

    // Second meeting + merge another voice into Alice
    const m2 = await storeMod.store.create(root, { title: 'Follow-up', sourceApp: 'Zoom' });
    const a2 = VC.assignMeetingClusters(await storeMod.store.getVoices(root), m2.id, [
      { id: 'speaker_0', track: 'system', talkSecs: 5, cleanSecs: 5, turnCount: 1, consistency: 0.8, embedding: v2, sample: null },
    ], { selfName: 'Maxime' });
    const otherId = a2.speakers['system:speaker_0'].clusterId;
    await storeMod.store.saveVoices(root, a2.dir);
    await storeMod.store.replaceTranscript(root, m2.id, [
      { id: 't2', t0: 0, t1: 5, track: 'system', localSpeaker: 'speaker_0', clusterId: otherId, speakerName: 'Voice #2', text: 'Let us ship it.' },
    ], a2.speakers);
    const mrg = await storeMod.store.mergeVoices(root, otherId, voiceId);
    assert.deepEqual(mrg.affected, [m2.id]);
    const got2 = await storeMod.store.get(root, m2.id);
    assert.equal(got2.transcript[0].speakerName, 'Alice');
    assert.equal(got2.transcript[0].clusterId, voiceId);

    // Search index: type:meeting & speaker:Alice
    const idx = openSearchIndex(dbFile);
    if (idx) {
      idx.putMeeting('u_maxime', m1.id, got.meeting, { rawNotes: got.rawNotes, enhancedMd: '', turns: got.transcript });
      const r = idx.search('Sortformer type:meeting speaker:Alice');
      assert.equal(r.groups.length, 1);
      assert.equal(r.groups[0].file, `meetings/u_maxime/${m1.id}`);
      const rMiss = idx.search('Sortformer type:meeting speaker:Bob');
      assert.equal(rMiss.groups.length, 0);
      idx.close();
    }

    // Delete audio preserves notes & transcript
    const noAud = await storeMod.store.deleteAudio(root, m1.id);
    assert.equal(noAud.audio.deleted, true);
    assert.equal((await storeMod.store.get(root, m1.id)).transcript.length, 1);

    // Soft remove & restore
    await storeMod.store.remove(root, m2.id);
    assert.equal((await storeMod.store.list(root)).some(x => x.id === m2.id), false);
    await storeMod.store.restore(root, m2.id);
    assert.equal((await storeMod.store.list(root)).some(x => x.id === m2.id), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---- 2-pass progressive meeting pipeline -----------------------------------

test('meeting-pipeline helpers: per-speaker windowing, sentence-DP alignment, forced-align mapping & 3-way ROVER', () => {
  // 10s PCM with active speech in two bursts
  const pcm = Buffer.concat([
    Buffer.alloc(16000 * 2 * 1, 0),
    makeSinePcm(2.0, 440, 6000),
    Buffer.alloc(16000 * 2 * 2, 0),
    makeSinePcm(3.0, 520, 6000),
    Buffer.alloc(16000 * 2 * 2, 0),
  ]);
  const segs = [
    { start: 1.0, end: 3.0, speaker: 'speaker_0', overlap: false },
    { start: 2.2, end: 2.9, speaker: 'speaker_1', overlap: true }, // overlaps speaker_0 -> separate window!
    { start: 5.0, end: 8.0, speaker: 'speaker_0', overlap: false },
  ];
  const wins = pipeMod.buildSpeakerAudioWindows(pcm, segs, { track: 'system', maxWindowSecs: 55 });
  assert.equal(wins.length, 2);
  const w0 = wins.find(w => w.speaker === 'speaker_0');
  const w1 = wins.find(w => w.speaker === 'speaker_1');
  assert.equal(w0.spans.length, 2);
  assert.equal(w1.spans.length, 1);
  // Second span starts strictly after first span + gapSec (0.45s), never duplicated
  assert.ok(w0.spans[1].c0 > w0.spans[0].c1 + 0.4);

  // Sentence-boundary DP snaps cleanly at punctuation instead of cutting mid-sentence
  const parts = pipeMod.partitionTranscriptToSpans(
    'Salut ça va bien? Oui merci, je prépare le souper pour six heures.',
    [
      { t0: 1.0, t1: 3.0, activeSec: 2.0 },
      { t0: 5.0, t1: 8.0, activeSec: 3.4 },
    ],
  );
  assert.equal(parts[0], 'Salut ça va bien?');
  assert.equal(parts[1], 'Oui merci, je prépare le souper pour six heures.');

  // Millisecond forced-aligner mapping snaps words cleanly into their exact spans
  const aligned = pipeMod.alignWordsToSpans([
    { word: 'Allô,', start: 0.1, end: 0.4 },
    { word: 'ça', start: 0.45, end: 0.6 },
    { word: 'va?', start: 0.65, end: 0.9 },
    { word: 'Super,', start: 3.1, end: 3.5 },
    { word: 'on', start: 3.55, end: 3.7 },
    { word: 'fait', start: 3.75, end: 4.0 },
    { word: 'ça.', start: 4.05, end: 4.3 },
  ], [
    { c0: 0.0, c1: 1.2 },
    { c0: 2.8, c1: 4.6 },
  ]);
  assert.deepEqual(aligned, ['Allô, ça va?', 'Super, on fait ça.']);

  // Onset word sitting in trailing pad/silence gap right after sentence punctuation snaps onto next span
  const gapSnapped = pipeMod.alignWordsToSpans([
    { word: 'Oui.', start: 0.1, end: 0.5 },
    { word: 'Je', start: 1.05, end: 1.25 },
    { word: "t'aime", start: 2.9, end: 3.3 },
    { word: 'fort.', start: 3.35, end: 3.7 },
  ], [
    { c0: 0.0, c1: 1.2 },
    { c0: 2.8, c1: 4.6 },
  ]);
  assert.deepEqual(gapSnapped, ['Oui.', "Je t'aime fort."]);

  // Pure-JS 3-way ROVER consensus picks 2-of-3 agreed words without an LLM
  const voted = pipeMod.rover3Way(
    'il reste de la sauce avec des potes tu fais encore ça',
    'il reste de la sauce avec des pâtes tu veux encore ça',
    'il reste de la sauce avec des pâtes tu veux encore ça',
  );
  assert.ok(voted.includes('pâtes'));
  assert.ok(voted.includes('veux'));
});

test('meeting-pipeline: Pass 1 immediate ready + Pass 2 background refinement preserves live speaker renames & raw notes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-meetings-2pass-'));
  let releaseEnsemble;
  const ensembleGate = new Promise(r => { releaseEnsemble = r; });
  let ensembleCalled = false;
  let alignCalled = false;
  const transcribeCalls = [];

  const mockSrv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const buf = Buffer.concat(chunks);
    const jsonOut = (code, obj) => {
      const b = Buffer.from(JSON.stringify(obj));
      res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': b.length });
      res.end(b);
    };
    if (req.url === '/health') {
      return jsonOut(200, { ok: true, asrEnsembleAvailable: true, forcedAlignerAvailable: true });
    }
    if (req.url === '/transcribe') {
      transcribeCalls.push(buf.length);
      // Distinguish mic (~4.8s) vs system (~4.8s) by call order (system first, then mic)
      const txt = transcribeCalls.length === 1
        ? 'Il reste de la sauce avec des potes. J aime pas. Bye.'
        : 'Je prendrais des pâtes. OK je t aime faire bail à tantôt.';
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      return res.end(txt);
    }
    if (req.url === '/diarize') {
      const vSpk = mkVec(transcribeCalls.length === 0 ? 501 : 502);
      return jsonOut(200, {
        secs: 8.0,
        method: 'mock',
        ms: 5,
        segments: [
          { start: 0.5, end: 2.5, speaker: 'speaker_0', overlap: false },
          { start: 4.5, end: 6.5, speaker: 'speaker_0', overlap: false },
        ],
        speakers: [
          { id: 'speaker_0', talkSecs: 4.0, cleanSecs: 4.0, turnCount: 2, consistency: 0.85, embedding: vSpk, sample: { start: 0.5, end: 2.5 } },
        ],
      });
    }
    if (req.url === '/asr-ensemble') {
      ensembleCalled = true;
      await ensembleGate;
      const body = JSON.parse(buf.toString('utf8'));
      const results = {};
      for (const c of body.clips) {
        results[c.key] = c.key.includes('_mic_')
          ? { qwen3: 'Je prendrais des pâtes. OK bye à bientôt.', whisper: "Je prendrais des pâtes. OK je t'aime fort. Bye à bientôt.", language: 'French' }
          : { qwen3: 'Il reste de la sauce avec des pâtes. D abord. Bye.', whisper: 'Il reste de la sauce avec des pâtes. J aime pas. Bye.', language: 'French' };
      }
      return jsonOut(200, { ok: true, results, dominantLanguage: 'French', ms: { qwen3: 10, whisper: 5 } });
    }
    if (req.url === '/align') {
      alignCalled = true;
      const body = JSON.parse(buf.toString('utf8'));
      const results = {};
      for (const it of body.items) {
        const ws = it.text.split(/\s+/);
        const half = Math.ceil(ws.length / 2);
        results[it.key] = ws.map((word, idx) => ({
          word,
          start: idx < half ? 0.2 + idx * 0.2 : 3.0 + (idx - half) * 0.2,
          end: idx < half ? 0.35 + idx * 0.2 : 3.15 + (idx - half) * 0.2,
        }));
      }
      return jsonOut(200, { ok: true, results, ms: 4 });
    }
    res.writeHead(404); res.end();
  });

  await new Promise(r => mockSrv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${mockSrv.address().port}`;
  const events = [];
  const reconcileCalls = [];
  const enhanceCalls = [];

  try {
    const lib = { root, person: { id: 'u_maxime', name: 'Maxime' } };
    const meetingsOp = (_lib, method, ...args) => storeMod.store[method](_lib.root, ...args);
    const pipeline = pipeMod.createMeetingPipeline({
      meetingsOp,
      getSpeechUrl: () => baseUrl,
      getSpeakerUrl: () => baseUrl,
      backgroundAllowed: () => true,
      broadcast: (_pid, ev) => events.push(ev),
      aiProgram: async (name, inputs) => {
        if (name === 'meeting_reconcile') {
          reconcileCalls.push(inputs);
          // Parse keys from inputs.windows
          const keys = [...inputs.windows.matchAll(/=== Window (\S+)/g)].map(m => m[1]);
          return {
            model: 'openai-codex/gpt-6.3-astra',
            outputs: {
              reconciled: keys.map(key => ({
                key,
                text: key.includes('_mic_')
                  ? "Je prendrais des pâtes. OK, je t'aime fort, bye, à tantôt."
                  : "Il reste de la sauce avec des pâtes. Je t'aime fort. Bye.",
              })),
            },
          };
        }
        if (name === 'meeting_enhance') {
          enhanceCalls.push(inputs);
          return {
            model: 'openai-codex/gpt-6.3-astra',
            outputs: {
              title: 'Dinner plan',
              summary: 'Pasta for dinner.',
              sections: [{ heading: 'Plan', items: [{ kind: 'ai', text: 'Pasta with sauce.' }] }],
              decisions: [],
              action_items: [],
            },
          };
        }
        throw new Error('unexpected program ' + name);
      },
      log: () => {},
    });

    const m = await storeMod.store.create(root, { title: 'Phone call', sourceApp: 'Phone call' });
    await storeMod.store.saveRawNotes(root, m.id, '- keep my bullet untouched');
    const audioBuf = Buffer.concat([
      Buffer.alloc(16000 * 2 * 0.5, 0),
      makeSinePcm(2.0, 400, 6000),
      Buffer.alloc(16000 * 2 * 2.0, 0),
      makeSinePcm(2.0, 480, 6000),
      Buffer.alloc(16000 * 2 * 1.5, 0),
    ]);
    await storeMod.store.appendAudio(root, m.id, 'mic', audioBuf);
    await storeMod.store.appendAudio(root, m.id, 'system', audioBuf);

    // Pass 1 returns IMMEDIATELY without waiting on Pass 2!
    const afterPass1 = await pipeline.finalizeMeeting(lib, m.id, { keepAudio: true, autoEnhance: true, refineTranscript: true });
    assert.equal(afterPass1.status, 'ready');
    assert.equal(afterPass1.transcriptStage, 'pass1');
    assert.equal(afterPass1.transcriptRefining, true);
    assert.equal(transcribeCalls.length, 2, 'Pass 1 should call Parakeet ONCE per speaker window (2 total, not 4 chopped turns)');

    const p1Data = await storeMod.store.get(root, m.id, { transcript: true });
    assert.equal(p1Data.transcript.length, 4);
    const sysVoiceId = p1Data.meeting.speakers['system:speaker_0'].clusterId;
    assert.ok(sysVoiceId && sysVoiceId !== 'v_self');

    // Simulate user renaming Voice #1 -> "Aurelie" WHILE Pass 2 is running in the background!
    await storeMod.store.renameVoice(root, sysVoiceId, 'Aurelie');

    // Release Pass 2 and await background completion cleanly
    releaseEnsemble();
    await pipeline.waitForRefinements();

    assert.equal(ensembleCalled, true);
    assert.equal(alignCalled, true);
    assert.equal(reconcileCalls.length, 1);
    assert.ok(reconcileCalls[0].windows.includes('[Parakeet-TDT-v3]:'));
    assert.ok(reconcileCalls[0].windows.includes('[Qwen3-ASR-1.7B]:'));
    assert.ok(reconcileCalls[0].windows.includes('[Whisper-large-v3-turbo]:'));
    assert.equal(enhanceCalls.length, 2, 'Enhance runs once on Pass 1 and refreshes on Pass 2');

    const p2Data = await storeMod.store.get(root, m.id, { transcript: true });
    assert.equal(p2Data.meeting.transcriptStage, 'pass2');
    assert.equal(p2Data.meeting.transcriptRefining, false);
    assert.equal(p2Data.rawNotes, '- keep my bullet untouched', 'raw notes never overwritten');
    const allText = p2Data.transcript.map(t => t.text).join(' ');
    assert.ok(allText.includes("Je t'aime fort."), 'Pass 2 reconciled transcript committed');
    assert.ok(allText.includes('à tantôt.'), 'Pass 2 mic transcript committed');
    // Crucial race check: user rename during Pass 2 MUST survive!
    const sysTurns = p2Data.transcript.filter(t => t.track === 'system');
    assert.ok(sysTurns.length >= 1 && sysTurns.every(t => t.speakerName === 'Aurelie'), 'live speaker rename preserved across Pass 2 commit');
    assert.ok(events.some(e => e.action === 'ready'));
    assert.ok(events.some(e => e.action === 'refined'));
  } finally {
    mockSrv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('meetings-store: speech-level gain matching, combined mix audio, lazy rebuild, WAV streaming mix & single-track fallback', async () => {
  // 1. Speech-level gain matching guards noise floor and peaks
  assert.ok(storeMod.recommendedSpeechGain({ activeDb: -29, noiseDb: -70, peakDb: -8 }) > 2.2, 'quiet clean mic gets boosted');
  assert.equal(storeMod.recommendedSpeechGain({ activeDb: -26, noiseDb: -42, peakDb: -6 }), 1, 'noisy mic floor is protected');
  assert.equal(storeMod.recommendedSpeechGain({ activeDb: null, noiseDb: -96, peakDb: -96 }), 1, 'silent track stays unity');
  assert.equal(storeMod.recommendedSpeechGain({ activeDb: -18, noiseDb: -65, peakDb: -2 }), 1, 'already-balanced track stays unity');

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-meetings-mix-'));
  try {
    // 2. Dual-track meeting with unequal durations & loudness -> finalize produces mix + level metadata
    const m1 = await storeMod.store.create(root, { title: 'Dual track mix test', sourceApp: 'Phone call' });
    const quietMic = Buffer.concat([Buffer.alloc(16000 * 2 * 0.5, 0), makeSinePcm(1.2, 300, 1800), Buffer.alloc(16000 * 2 * 0.3, 0)]);
    const loudSys = Buffer.concat([Buffer.alloc(16000 * 2 * 0.8, 0), makeSinePcm(1.5, 520, 7500), Buffer.alloc(16000 * 2 * 0.7, 0)]);
    await storeMod.store.appendAudio(root, m1.id, 'mic', quietMic);
    await storeMod.store.appendAudio(root, m1.id, 'system', loudSys);

    const fin = await storeMod.store.finalizeAudio(root, m1.id, { keepAudio: true });
    assert.equal(fin.audio.canMix, true);
    assert.ok(fin.audio.mic && fin.audio.mic.gain > 1.5, 'quiet mic receives auto-level boost: ' + fin.audio.mic?.gain);
    assert.ok(fin.audio.mix && fin.audio.mix.bytes > 0, 'finalizeAudio builds combined mix');

    // Read combined mix via readAudioChunk
    const mixChunk = await storeMod.store.readAudioChunk(root, m1.id, 'mix', { start: 0, end: 1023 });
    assert.equal(mixChunk.track, 'mix');
    assert.ok(mixChunk.chunk.length > 0 && mixChunk.total >= mixChunk.chunk.length);

    // Simulate legacy meeting without mix file -> readAudioChunk('mix') lazily builds & caches it!
    const audioDir = path.join(root, m1.id, 'audio');
    fs.rmSync(path.join(audioDir, 'mix.ogg'), { force: true });
    fs.rmSync(path.join(audioDir, 'mix.wav'), { force: true });
    const lazyMix = await storeMod.store.readAudioChunk(root, m1.id, 'mix', { start: 0, end: 511 });
    assert.equal(lazyMix.track, 'mix');
    assert.ok(lazyMix.total > 100);
    assert.ok(fs.existsSync(path.join(audioDir, 'mix.ogg')) || fs.existsSync(path.join(audioDir, 'mix.wav')));

    // Pure-JS streaming WAV fallback works with unequal lengths and soft limiting
    const wavSys = path.join(root, 'sys.wav');
    const wavMic = path.join(root, 'mic.wav');
    const wavMix = path.join(root, 'mix.wav');
    fs.writeFileSync(wavSys, storeMod.pcmToWav(loudSys));
    fs.writeFileSync(wavMic, storeMod.pcmToWav(quietMic));
    const wavInfo = await storeMod.mixWavFilesStreaming(wavSys, wavMic, wavMix, 1.5, 2.0);
    assert.equal(wavInfo.format, 'wav');
    assert.equal(wavInfo.secs, 3, 'mix preserves full length of longer track (3.0s)');
    const mixPcm = storeMod.wavToPcm(fs.readFileSync(wavMix));
    assert.equal(mixPcm.length, Math.max(quietMic.length, loudSys.length));

    // 3. Single-track meeting -> canMix is false and readAudioChunk('mix') gracefully serves the single track
    const m2 = await storeMod.store.create(root, { title: 'Mic only', sourceApp: 'In-person' });
    await storeMod.store.appendAudio(root, m2.id, 'mic', quietMic);
    const fin2 = await storeMod.store.finalizeAudio(root, m2.id, { keepAudio: true });
    assert.equal(fin2.audio.canMix, false);
    const singleMix = await storeMod.store.readAudioChunk(root, m2.id, 'mix', { start: 0, end: 511 });
    assert.equal(singleMix.track, 'mic');
    assert.ok(singleMix.chunk.length > 0);

    // 4. appendAudio timeline anchoring: pre-roll overlap deduplication, idempotent retries,
    //    forward silence padding, and out-of-order gap fill!
    const m3 = await storeMod.store.create(root, { title: 'Alignment test', sourceApp: 'Phone call' });
    const quietA = Buffer.alloc(16000 * 2 * 2.0, 0);
    const preRoll = makeSinePcm(0.3, 250, 900);
    const speechA = makeSinePcm(1.2, 440, 6000);
    const chunkQuiet = Buffer.concat([quietA, preRoll]); // 0.0 .. 2.3s
    const chunkSpeech = Buffer.concat([preRoll, speechA]); // 2.0 .. 3.5s (0.3s preRoll overlap!)
    await storeMod.store.appendAudio(root, m3.id, 'system', chunkQuiet, { startSec: 0.0 });
    const afterOverlap = await storeMod.store.appendAudio(root, m3.id, 'system', chunkSpeech, { startSec: 2.0 });
    assert.equal(afterOverlap.size, 16000 * 2 * 3.5, 'overlapping 0.3s preRoll does NOT stretch the track');

    // Exact duplicate retry is idempotent
    const afterRetry = await storeMod.store.appendAudio(root, m3.id, 'system', chunkSpeech, { startSec: 2.0 });
    assert.equal(afterRetry.size, 16000 * 2 * 3.5, 'retried chunk upload is idempotent');

    // Forward 1.5s gap (3.5 .. 5.0s) pads silence, and late chunk arriving for 3.5 .. 5.0s splices in cleanly!
    const laterSpeech = makeSinePcm(1.0, 660, 5000);
    const afterGap = await storeMod.store.appendAudio(root, m3.id, 'system', laterSpeech, { startSec: 5.0 });
    assert.equal(afterGap.size, 16000 * 2 * 6.0, 'forward gap pads to 5.0s + 1.0s = 6.0s');
    const gapFill = makeSinePcm(1.5, 380, 4000);
    const afterFill = await storeMod.store.appendAudio(root, m3.id, 'system', gapFill, { startSec: 3.5 });
    assert.equal(afterFill.size, 16000 * 2 * 6.0, 'out-of-order gap fill does not change total length');
    const fullPcm = await storeMod.store.readAudioPcm(root, m3.id, 'system');
    assert.deepEqual(fullPcm.subarray(16000 * 2 * 2.0, 16000 * 2 * 2.3), preRoll);
    assert.deepEqual(fullPcm.subarray(16000 * 2 * 2.3, 16000 * 2 * 3.5), speechA);
    assert.deepEqual(fullPcm.subarray(16000 * 2 * 3.5, 16000 * 2 * 5.0), gapFill);
    assert.deepEqual(fullPcm.subarray(16000 * 2 * 5.0, 16000 * 2 * 6.0), laterSpeech);

    // 5. Legacy dual-track meeting missing audio.*.gain gets lazily backfilled on store.get()
    const metaPath = path.join(root, m1.id, 'meeting.json');
    const rawMeta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    rawMeta.status = 'ready';
    delete rawMeta.audio.mic.gain;
    delete rawMeta.audio.system.gain;
    fs.writeFileSync(metaPath, JSON.stringify(rawMeta, null, 2));
    const backfilled = await storeMod.store.get(root, m1.id, { transcript: false });
    assert.ok(backfilled.meeting.audio.mic.gain > 1.5, 'legacy dual-track meeting lazily backfills mic gain');
    assert.ok(Number.isFinite(backfilled.meeting.audio.system.gain), 'legacy dual-track meeting lazily backfills system gain');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
