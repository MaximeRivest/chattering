'use strict';
// End-to-end API integration test for Meetings & Voice Clusters (design/117):
// boots an isolated Chattering server + mock Parakeet ASR + mock TitaNet/Sortformer
// diarizer, exercises the full Spark device-helper flow (/api/hotkeys/device/meetings/*),
// cross-meeting voice clustering, sample playback, byte-range Opus audio streaming,
// Granola Enhance, @ Context Finder attachment, and FTS5 search.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const VC = require('../voice-clusters.js');

function mkVec(seed) {
  const v = new Array(VC.DIM);
  let x = seed * 2654435761 >>> 0;
  for (let i = 0; i < VC.DIM; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    v[i] = (x / 0xffffffff) * 2 - 1;
  }
  return VC.unit(v);
}

function makeTone(secs, freq, amp = 7000) {
  const n = Math.floor(secs * 16000);
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / 16000) * amp), i * 2);
  return buf;
}

function listenMock(handler) {
  return new Promise(resolve => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => resolve({ srv, url: `http://127.0.0.1:${srv.address().port}` }));
  });
}

async function reqJson(base, route, { method = 'GET', body = null, headers = {} } = {}) {
  const r = await fetch(base + route, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let data = null;
  try { data = JSON.parse(text); } catch {}
  return { status: r.status, data, text, headers: r.headers };
}

async function waitHealth(base, timeoutMs = 20000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try {
      const r = await fetch(base + '/health');
      if (r.ok) return;
    } catch {}
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error('server did not become healthy in time');
}

test('meetings E2E: Spark device auto-record -> Parakeet + Sortformer + cross-meeting voice clustering + @ context', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-meetings-e2e-'));
  const sarahEmb = mkVec(701);
  const bobEmb = mkVec(802);

  // Mock Parakeet HTTP bridge
  let asrCalls = 0;
  const parakeet = await listenMock((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      asrCalls++;
      const bytes = Buffer.concat(chunks).length;
      const text = bytes > 50000
        ? 'We should roll out dual-track PipeWire recording on DGX Spark first.'
        : 'Sounds great, let us ship voice clustering too.';
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end(text);
    });
  });

  // Mock TitaNet + Sortformer speaker service
  let diarizeCalls = 0;
  const speaker = await listenMock((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const pcm = Buffer.concat(chunks);
      const secs = pcm.length / 32000;
      if (req.url.startsWith('/health')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ model: 'mock-titanet', diarizer: 'mock-sortformer', dim: 192 }));
      }
      if (req.url.startsWith('/embed')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ secs, embedding: sarahEmb, windows: [sarahEmb], ms: 5 }));
      }
      if (req.url.startsWith('/diarize')) {
        diarizeCalls++;
        const mid = Math.max(1.2, secs / 2);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          secs,
          method: 'mock-sortformer',
          ms: 12,
          segments: diarizeCalls === 1
            ? [
                { start: 0.1, end: mid, speaker: 'speaker_0', overlap: false },
                { start: mid + 0.1, end: Math.max(mid + 1.2, secs - 0.1), speaker: 'speaker_1', overlap: false },
              ]
            : [
                { start: 0.1, end: Math.max(1.5, secs - 0.1), speaker: 'speaker_0', overlap: false },
              ],
          speakers: diarizeCalls === 1
            ? [
                { id: 'speaker_0', talkSecs: mid, cleanSecs: mid, turnCount: 1, consistency: 0.85, sample: { start: 0.1, end: Math.min(mid, 3.0) }, embedding: sarahEmb },
                { id: 'speaker_1', talkSecs: Math.max(1.2, secs - mid), cleanSecs: Math.max(1.2, secs - mid), turnCount: 1, consistency: 0.82, sample: { start: mid, end: secs }, embedding: bobEmb },
              ]
            : [
                { id: 'speaker_0', talkSecs: secs, cleanSecs: secs, turnCount: 1, consistency: 0.86, sample: { start: 0.1, end: Math.min(secs, 3.0) }, embedding: sarahEmb },
              ],
        }));
      }
      res.writeHead(404); res.end('{}');
    });
  });

  // Boot isolated Chattering server
  const port = 17400 + Math.floor(Math.random() * 1000);
  const base = `http://127.0.0.1:${port}`;
  const ownerToken = 'test-meetings-owner-token';
  const ownerHeaders = { Authorization: 'Bearer ' + ownerToken };
  const apiJson = (p, opts = {}) => reqJson(base, p, {
    ...opts,
    headers: { ...ownerHeaders, ...(opts.headers || {}) },
  });
  const cleanEnv = { ...process.env };
  for (const k of Object.keys(cleanEnv)) {
    if (k.startsWith('CHATTERING_') || k === 'PI_DELEGATION_ROOT') delete cleanEnv[k];
  }
  const env = {
    ...cleanEnv,
    HOME: tmp,
    XDG_CONFIG_HOME: path.join(tmp, '.config'),
    XDG_CACHE_HOME: path.join(tmp, '.cache'),
    XDG_DATA_HOME: path.join(tmp, '.local/share'),
    XDG_STATE_HOME: path.join(tmp, '.local/state'),
    PORT: String(port),
    CHATTERING_TOKEN: ownerToken,
    CHATTERING_HOST: '',
    CHATTERING_LAN: '',
    CHATTERING_PUBLIC_URL: '',
    CHATTERING_TLS_PORT: '0',
    CHATTERING_PREVIEW_PORT: '0',
    CHATTERING_PREVIEW_TLS_PORT: '0',
    CHATTERING_NO_SYNC: '1',
    CHATTERING_NO_WATCH: '1',
    CHATTERING_DISABLE_DELEGATION_CALLBACKS: '1',
    SPEECH_URL: parakeet.url,
    SPEAKER_URL: speaker.url,
  };
  const srvProc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  srvProc.stderr.on('data', d => { stderr += d; });

  try {
    await waitHealth(base);

    // 1. Pair a mock DGX Spark device helper (exact same flow as hotkeys-device.js!)
    const pair = await reqJson(base, '/api/hotkeys/pair', { method: 'POST', body: { name: 'spark-ffb0', os: 'linux', desktop: 'niri' } });
    assert.equal(pair.status, 200, pair.text);
    const approve = await apiJson('/api/hotkeys/approve', { method: 'POST', body: { code: pair.data.code } });
    assert.equal(approve.status, 200, approve.text);
    const poll = await reqJson(base, '/api/hotkeys/pair/poll', { method: 'POST', body: { pairing: pair.data.pairing } });
    assert.equal(poll.data.state, 'linked');
    const devHeaders = { Authorization: 'Bearer ' + poll.data.credential };

    // Verify device receives `meetings` settings (autoRecord: true by default!)
    const devCfg = await reqJson(base, '/api/hotkeys/device?since=-1', { headers: devHeaders });
    assert.equal(devCfg.status, 200);
    assert.equal(devCfg.data.meetings.autoRecord, true);
    assert.equal(devCfg.data.meetings.keepAudio, true);

    // 2. Spark starts auto-recording a Google Meet call & streams mic + system chunks
    const start1 = await reqJson(base, '/api/hotkeys/device/meetings/start', {
      method: 'POST',
      headers: devHeaders,
      body: { title: 'Google Meet', sourceApp: 'Google Meet', windowTitle: 'Meet – abc-defg-hij', machine: 'spark-ffb0', captureMode: 'auto' },
    });
    assert.equal(start1.status, 200, start1.text);
    const id1 = start1.data.meeting.id;

    // Report device recording status
    const st1 = await reqJson(base, '/api/hotkeys/device/meetings/status', {
      method: 'POST',
      headers: devHeaders,
      body: { machine: 'spark-ffb0', mode: 'recording', meetingId: id1, sourceApp: 'Google Meet' },
    });
    assert.equal(st1.status, 200);

    // User jots rough Granola notes during the call
    const notesSave = await apiJson('/api/meetings/notes', {
      method: 'POST',
      body: { id: id1, text: '- prioritize DGX Spark PipeWire\n- keep dual-track compressed audio' },
    });
    assert.equal(notesSave.status, 200, notesSave.text);

    // Stream mic & system PCM chunks
    const cMic = await reqJson(base, '/api/hotkeys/device/meetings/chunk', {
      method: 'POST',
      headers: devHeaders,
      body: { id: id1, track: 'mic', startSec: 0, endSec: 2, isSpeech: true, pcmBase64: makeTone(2.0, 300).toString('base64') },
    });
    assert.equal(cMic.status, 200);
    assert.ok(cMic.data.turn && cMic.data.turn.text.length > 0);

    const cSys = await reqJson(base, '/api/hotkeys/device/meetings/chunk', {
      method: 'POST',
      headers: devHeaders,
      body: { id: id1, track: 'system', startSec: 0, endSec: 4.5, isSpeech: true, pcmBase64: makeTone(4.5, 520).toString('base64') },
    });
    assert.equal(cSys.status, 200);
    assert.ok(cSys.data.turn);

    // Finalize Meeting 1 synchronously via /api/meetings/finish?sync=1
    const fin1 = await apiJson('/api/meetings/finish', {
      method: 'POST',
      body: { id: id1, sync: true, keepAudio: true, autoEnhance: true },
    });
    assert.equal(fin1.status, 200, fin1.text);
    assert.equal(fin1.data.meeting.status, 'ready');
    assert.ok(diarizeCalls >= 1);
    assert.ok(asrCalls >= 3);

    const item1 = await apiJson('/api/meetings/item?id=' + encodeURIComponent(id1));
    assert.equal(item1.status, 200);
    assert.ok(item1.data.enhancedJson, 'enhancedJson created');
    assert.ok(item1.data.enhancedMd.includes('**[my note]** prioritize DGX Spark PipeWire'));
    const sysSpeakers1 = Object.values(item1.data.meeting.speakers).filter(s => s.track === 'system');
    assert.equal(sysSpeakers1.length, 2, 'Sortformer split 2 remote speakers');
    const sarahClusterId = item1.data.meeting.speakers['system:speaker_0'].clusterId;

    // 3. Byte-range dual-track audio streaming (system, mix & download) + 5s voice sample playback
    assert.equal(item1.data.meeting.audio.canMix, true, 'dual-track meeting exposes canMix');
    const audioRes = await fetch(`${base}/api/meetings/audio?id=${encodeURIComponent(id1)}&track=system`, {
      headers: { ...ownerHeaders, Range: 'bytes=0-511' },
    });
    assert.equal(audioRes.status, 206);
    assert.equal(audioRes.headers.get('x-audio-track'), 'system');
    assert.ok((await audioRes.arrayBuffer()).byteLength > 0);

    const mixRes = await fetch(`${base}/api/meetings/audio?id=${encodeURIComponent(id1)}&track=mix`, {
      headers: { ...ownerHeaders, Range: 'bytes=0-511' },
    });
    assert.equal(mixRes.status, 206);
    assert.equal(mixRes.headers.get('x-audio-track'), 'mix');
    assert.ok((await mixRes.arrayBuffer()).byteLength > 0);

    const dlRes = await fetch(`${base}/api/meetings/audio?id=${encodeURIComponent(id1)}&track=mix&download=1`, {
      headers: ownerHeaders,
    });
    assert.equal(dlRes.status, 200);
    assert.match(String(dlRes.headers.get('content-disposition') || ''), /attachment; filename=".*-mix\.(ogg|wav)"/);
    assert.ok((await dlRes.arrayBuffer()).byteLength > 100);

    const sampleRes = await fetch(`${base}/api/meetings/voices/sample?id=${encodeURIComponent(sarahClusterId)}`, {
      headers: ownerHeaders,
    });
    assert.equal(sampleRes.status, 200);
    assert.ok((await sampleRes.arrayBuffer()).byteLength > 100);

    // 4. Meeting 2 with the same voice -> automatically resolves to the SAME voice cluster!
    const start2 = await reqJson(base, '/api/hotkeys/device/meetings/start', {
      method: 'POST',
      headers: devHeaders,
      body: { title: 'Slack Huddle', sourceApp: 'Slack Huddle', machine: 'spark-ffb0' },
    });
    const id2 = start2.data.meeting.id;
    await reqJson(base, '/api/hotkeys/device/meetings/chunk', {
      method: 'POST',
      headers: devHeaders,
      body: { id: id2, track: 'system', startSec: 0, endSec: 3.0, isSpeech: true, pcmBase64: makeTone(3.0, 520).toString('base64') },
    });
    await apiJson('/api/meetings/finish', { method: 'POST', body: { id: id2, sync: true } });

    const item2Before = await apiJson('/api/meetings/item?id=' + encodeURIComponent(id2));
    assert.equal(item2Before.data.meeting.speakers['system:speaker_0'].clusterId, sarahClusterId);

    // 5. Name that voice cluster ONCE ("Sarah") -> BOTH Meeting 1 & Meeting 2 update!
    const ren = await apiJson('/api/meetings/voices/rename', {
      method: 'POST',
      body: { id: sarahClusterId, name: 'Sarah' },
    });
    assert.equal(ren.status, 200);
    assert.equal(ren.data.affected.length, 2);

    const item1After = await apiJson('/api/meetings/item?id=' + encodeURIComponent(id1));
    const item2After = await apiJson('/api/meetings/item?id=' + encodeURIComponent(id2));
    assert.equal(item1After.data.meeting.speakers['system:speaker_0'].name, 'Sarah');
    assert.equal(item2After.data.meeting.speakers['system:speaker_0'].name, 'Sarah');
    assert.ok(item2After.data.transcript.some(t => t.speakerName === 'Sarah'));

    // 6. Search & @ Context Finder integration!
    const srch = await apiJson('/api/search?q=' + encodeURIComponent('PipeWire type:meeting speaker:Sarah'));
    assert.equal(srch.status, 200);
    assert.ok(srch.data.groups.length >= 1, 'FTS5 search finds meeting by speaker:Sarah');

    const ctxFind = await apiJson('/api/context/find', {
      method: 'POST',
      body: { q: 'PipeWire', types: ['meeting'] },
    });
    assert.equal(ctxFind.status, 200);
    const flatRows = (ctxFind.data.groups || []).flatMap(g => g.rows || []);
    assert.ok(flatRows.some(r => r.id === 'meeting:' + id1), '@ Context Finder surfaces meeting');

    const ctxSrc = await apiJson('/api/context/source?id=' + encodeURIComponent('meeting:' + id1));
    assert.equal(ctxSrc.status, 200);
    assert.equal(ctxSrc.data.type, 'meeting');
    assert.ok(ctxSrc.data.messages.length >= 1);

    const ctxPrev = await apiJson('/api/conversation/context-preview', {
      method: 'POST',
      body: { context: [{ type: 'meeting', id: id1, depth: 'full' }] },
    });
    assert.equal(ctxPrev.status, 200, ctxPrev.text);
    assert.ok(ctxPrev.data.text.includes('Attached meetings'));
    assert.ok(ctxPrev.data.text.includes('prioritize DGX Spark PipeWire'));
    assert.ok(ctxPrev.data.text.includes('Sarah:'));

    // 7. Import an audio file (WAV) via POST /api/meetings/import -> ffmpeg decode + diarize + cluster!
    const rawPcm = makeTone(2.2, 480);
    const wavHdr = Buffer.alloc(44);
    wavHdr.write('RIFF', 0);
    wavHdr.writeUInt32LE(36 + rawPcm.length, 4);
    wavHdr.write('WAVE', 8);
    wavHdr.write('fmt ', 12);
    wavHdr.writeUInt32LE(16, 16);
    wavHdr.writeUInt16LE(1, 20); // PCM
    wavHdr.writeUInt16LE(1, 22); // mono
    wavHdr.writeUInt32LE(16000, 24);
    wavHdr.writeUInt32LE(32000, 28);
    wavHdr.writeUInt16LE(2, 32);
    wavHdr.writeUInt16LE(16, 34);
    wavHdr.write('data', 36);
    wavHdr.writeUInt32LE(rawPcm.length, 40);
    const wavBuf = Buffer.concat([wavHdr, rawPcm]);
    const imp = await apiJson('/api/meetings/import', {
      method: 'POST',
      body: {
        title: 'Imported phone memo',
        fileName: 'memo.wav',
        audioBase64: wavBuf.toString('base64'),
        sync: true,
      },
    });
    assert.equal(imp.status, 200, imp.text);
    assert.equal(imp.data.meeting.status, 'ready');
    assert.equal(imp.data.meeting.speakers['system:speaker_0'].name, 'Sarah');

    // 8. Remote stop feedback: /api/meetings/chunk returns remoteStopped=true once a meeting is
    // finalized, discarded, or missing so a phone recorder halts on the next chunk.
    const lateReady = await apiJson('/api/meetings/chunk', {
      method: 'POST',
      body: { id: imp.data.meeting.id, track: 'mic', startSec: 5, endSec: 7, isSpeech: true, pcmBase64: makeTone(1, 300).toString('base64') },
    });
    assert.equal(lateReady.status, 200, lateReady.text);
    assert.equal(lateReady.data.remoteStopped, true);
    assert.equal(lateReady.data.remoteStatus, 'ready');

    const startedDisc = await apiJson('/api/meetings/start', { method: 'POST', body: { title: 'Bogus auto', sourceApp: 'Epic Games' } });
    assert.equal(startedDisc.status, 200, startedDisc.text);
    const discId = startedDisc.data.meeting.id;
    const discRes = await apiJson('/api/meetings/discard', { method: 'POST', body: { id: discId } });
    assert.equal(discRes.status, 200, discRes.text);
    const lateDisc = await apiJson('/api/meetings/chunk', {
      method: 'POST',
      body: { id: discId, track: 'mic', startSec: 0, endSec: 2, isSpeech: true, pcmBase64: makeTone(1, 300).toString('base64') },
    });
    assert.equal(lateDisc.status, 200, lateDisc.text);
    assert.equal(lateDisc.data.remoteStopped, true);
    assert.equal(lateDisc.data.remoteStatus, 'discarded');

    const lateMissing = await apiJson('/api/meetings/chunk', {
      method: 'POST',
      body: { id: '2026-12-30-0000-does-not-exist', track: 'mic', startSec: 0, endSec: 2, isSpeech: true, pcmBase64: makeTone(1, 300).toString('base64') },
    });
    assert.equal(lateMissing.status, 200, lateMissing.text);
    assert.equal(lateMissing.data.remoteStopped, true);
    assert.equal(lateMissing.data.remoteStatus, 'deleted');
  } finally {
    srvProc.kill('SIGTERM');
    await new Promise(r => srvProc.once('exit', r));
    parakeet.srv.close();
    speaker.srv.close();
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    if (stderr && /ReferenceError|SyntaxError|TypeError/.test(stderr)) {
      console.error('Server stderr:', stderr);
    }
  }
});
