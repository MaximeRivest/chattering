'use strict';
// End-to-end HTTP integration test for Mission 7 Pluggable AI Services
// (design/123):
//   - Isolated Chattering server + stand-in Cloud (OpenAI, Deepgram, ElevenLabs)
//     and Self-Hosted GPU (Parakeet, Sortformer, Kokoro, ColBERT) HTTP servers.
//   - Verifies strict secret masking (no plaintext keys in GET /api/ai-services,
//     GET /api/settings, or settings.json on disk).
//   - Verifies RBAC: non-admin member may GET /api/ai-services (read-only) but
//     gets 403 on PUT /api/ai-services and POST /api/ai-services/test.
//   - Verifies Day-1 Zero-GPU cloud flow: OpenAI STT, ElevenLabs TTS, Deepgram
//     provider-native diarization in Meetings, and OpenAI Embeddings local SQLite
//     vector search.
//   - Verifies Day-30 GPU cutover via `deploy/gpu-services/register-hub.js` +
//     legacy `speechUrl`/`ttsUrl` backwards compatibility!

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');

const P = require('../ai-service-providers.js');

function listenMock(handler) {
  return new Promise(resolve => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => resolve({
      srv,
      url: `http://127.0.0.1:${srv.address().port}`,
      close: () => new Promise(r => srv.close(r)),
    }));
  });
}

function makePcm(secs = 1.5, freq = 440, rate = 16000) {
  const n = Math.floor(secs * rate);
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / rate) * 7000), i * 2);
  return buf;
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
    try { if ((await fetch(base + '/health')).ok) return; } catch {}
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error('server did not become healthy in time');
}

function deterministicVec(text) {
  // Deterministic 8-dim semantic toy vector based on keywords for repeatable search tests
  const s = String(text || '').toLowerCase();
  return [
    s.includes('cloud') || s.includes('zero-gpu') || s.includes('day 1') ? 1.0 : 0.05,
    s.includes('meeting') || s.includes('deepgram') || s.includes('diarization') ? 1.0 : 0.05,
    s.includes('elevenlabs') || s.includes('speech') ? 1.0 : 0.05,
    s.includes('colbert') || s.includes('parakeet') ? 1.0 : 0.05,
    0.1, 0.1, 0.1, 0.1,
  ];
}

test('pluggable AI services E2E: RBAC, secret masking, Day-1 Cloud APIs, Day-30 GPU cutover & legacy compatibility', { timeout: 60000 }, async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-aiservices-e2e-'));
  const counters = { openaiStt: 0, openaiEmb: 0, deepgram: 0, elevenTts: 0, parakeet: 0, kokoro: 0, colbertSearch: 0, speakerDiar: 0 };

  // Stand-in Cloud APIs (OpenAI + Deepgram + ElevenLabs)
  const openaiSrv = await listenMock((req, res) => {
    if (req.headers.authorization !== 'Bearer sk-cloud-openai-secret-8888') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'Invalid OpenAI API key' } }));
    }
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const buf = Buffer.concat(chunks);
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ data: [{ id: 'gpt-4o-mini-transcribe' }, { id: 'text-embedding-3-small' }] }));
      }
      if (req.url === '/v1/audio/transcriptions') {
        counters.openaiStt++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ text: 'Transcribed cleanly via OpenAI Cloud STT.' }));
      }
      if (req.url === '/v1/embeddings') {
        counters.openaiEmb++;
        const body = JSON.parse(buf.toString('utf8'));
        const inputs = Array.isArray(body.input) ? body.input : [body.input];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          model: body.model,
          data: inputs.map((t, index) => ({ index, embedding: deterministicVec(t) })),
        }));
      }
      res.writeHead(404); res.end('{}');
    });
  });

  const deepgramSrv = await listenMock((req, res) => {
    if (req.headers.authorization !== 'Token dg-cloud-secret-4444') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ err_msg: 'Bad Deepgram token' }));
    }
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      if (req.url.startsWith('/v1/projects')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ projects: [{ project_id: 'dg-proj-1' }] }));
      }
      if (req.url.startsWith('/v1/listen')) {
        counters.deepgram++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          results: {
            channels: [{ alternatives: [{ transcript: 'Cloud launch looks green. Let us ship zero-GPU meetings.' }] }],
            utterances: [
              { start: 0.1, end: 1.0, speaker: 0, transcript: 'Cloud launch looks green.' },
              { start: 1.1, end: 2.1, speaker: 1, transcript: 'Let us ship zero-GPU meetings.' },
            ],
          },
        }));
      }
      res.writeHead(404); res.end('{}');
    });
  });

  const elevenSrv = await listenMock((req, res) => {
    if (req.headers['xi-api-key'] !== 'el-cloud-secret-3333') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ detail: { message: 'Bad ElevenLabs key' } }));
    }
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/v1/user') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ subscription: { tier: 'pro' } }));
      }
      if (req.url.startsWith('/v1/text-to-speech/')) {
        counters.elevenTts++;
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        return res.end(makePcm(0.25, 520, 24000));
      }
      res.writeHead(404); res.end('{}');
    });
  });

  // Stand-in Self-Hosted GPU services (Parakeet, Sortformer, Kokoro, ColBERT)
  const parakeetSrv = await listenMock((req, res) => {
    const chunks = []; req.on('data', c => chunks.push(c)); req.on('end', () => {
      if (req.url === '/health') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: true, model: 'parakeet-tdt-0.6b-v3', device: 'cuda' })); }
      if (req.url === '/transcribe') { counters.parakeet++; res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('Transcribed locally on Parakeet GPU.'); }
      res.writeHead(404); res.end('');
    });
  });

  const speakerSrv = await listenMock((req, res) => {
    const chunks = []; req.on('data', c => chunks.push(c)); req.on('end', () => {
      if (req.url === '/health') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ model: 'titanet-large', diarizer: 'sortformer', device: 'cuda', dim: 192 })); }
      if (req.url === '/diarize') { counters.speakerDiar++; res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ secs: 2, method: 'sortformer', segments: [{ start: 0, end: 2, speaker: 'speaker_0' }], speakers: [{ id: 'speaker_0', talkSecs: 2, cleanSecs: 2, turnCount: 1, consistency: 0.9, embedding: new Array(192).fill(0.07) }] })); }
      res.writeHead(404); res.end('{}');
    });
  });

  const kokoroSrv = await listenMock((req, res) => {
    const chunks = []; req.on('data', c => chunks.push(c)); req.on('end', () => {
      if (req.url === '/health') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: true, model: 'kokoro-82m', sampleRate: 24000 })); }
      if (req.url === '/tts') { counters.kokoro++; res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'X-Sample-Rate': '24000' }); return res.end(makePcm(0.2, 330, 24000)); }
      res.writeHead(404); res.end('');
    });
  });

  const colbertUnits = [];
  const colbertSrv = await listenMock((req, res) => {
    const chunks = []; req.on('data', c => chunks.push(c)); req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (req.url === '/health') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: true, model: 'GTE-ModernColBERT-v1', device: 'cuda', units: colbertUnits.length, spaces: { default: colbertUnits.length } })); }
      if (req.url === '/upsert') { const j = JSON.parse(text || '{}'); colbertUnits.push(...(j.units || [])); res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: true, n: (j.units || []).length })); }
      if (req.url === '/remove') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ ok: true, n: 0 })); }
      if (req.url === '/search') {
        counters.colbertSearch++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ hits: colbertUnits.slice(0, 5).map(u => ({ id: u.id, score: 12.5, meta: u.meta })) }));
      }
      res.writeHead(404); res.end('{}');
    });
  });

  // Boot isolated Chattering server with NO legacy env URLs first (clean Day-1 startup install!)
  const port = 18100 + Math.floor(Math.random() * 1000);
  const base = `http://127.0.0.1:${port}`;
  const ownerToken = 'm7-owner-test-token';
  const ownerHeaders = { Authorization: 'Bearer ' + ownerToken };

  const cleanEnv = { ...process.env };
  for (const k of Object.keys(cleanEnv)) {
    if (k.startsWith('CHATTERING_') || ['SPEECH_URL', 'KOKORO_URL', 'SPEAKER_URL', 'SEMANTIC_URL', 'OPENAI_API_KEY', 'DEEPGRAM_API_KEY', 'ELEVENLABS_API_KEY', 'PI_DELEGATION_ROOT'].includes(k)) {
      delete cleanEnv[k];
    }
  }

  const notesDir = path.join(tmp, 'notes', 'chattering');
  require('./helpers/first-run.js').answerFirstRun(tmp);

  const env = {
    ...cleanEnv,
    ...require('./helpers/home-env.js').homeEnv(tmp),
    PORT: String(port),
    CHATTERING_TOKEN: ownerToken,
    CHATTERING_HOST: '127.0.0.1',
    CHATTERING_LAN: '',
    CHATTERING_PUBLIC_URL: '',
    CHATTERING_TLS_PORT: '0',
    CHATTERING_PREVIEW_PORT: '0',
    CHATTERING_PREVIEW_TLS_PORT: '0',
    CHATTERING_NO_SYNC: '1',
    CHATTERING_NO_WATCH: '1',
    CHATTERING_DISABLE_DELEGATION_CALLBACKS: '1',
  };

  const srvProc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  srvProc.stderr.on('data', d => { stderr += d; });

  try {
    await waitHealth(base);

    // Create a real non-admin member user via /api/users/add so RBAC is tested end-to-end
    const added = await reqJson(base, '/api/users/add', {
      method: 'POST',
      headers: ownerHeaders,
      body: { name: 'Alex Member' },
    });
    assert.equal(added.status, 200, added.text);
    const memberSecret = new URL(added.data.inviteLink).searchParams.get('token');
    assert.ok(memberSecret, 'member received personal credential');
    const memAuth = { Authorization: 'Bearer ' + memberSecret };

    // 1. Fresh install: all 4 services start cleanly Off ('none'), zero errors
    const init = await reqJson(base, '/api/ai-services', { headers: ownerHeaders });
    assert.equal(init.status, 200, init.text);
    assert.equal(init.data.canEdit, true);
    for (const k of ['stt', 'diarization', 'tts', 'semantic']) {
      assert.equal(init.data.services[k].resolved.provider, 'none');
    }

    // 2. Day-1 Cloud APIs setup via PUT /api/ai-services (OpenAI STT + OpenAI Embeddings + ElevenLabs TTS)
    const putCloud = await reqJson(base, '/api/ai-services', {
      method: 'PUT',
      headers: ownerHeaders,
      body: {
        services: {
          stt: { provider: 'openai', baseUrl: openaiSrv.url + '/v1', model: 'gpt-4o-mini-transcribe', apiKey: 'sk-cloud-openai-secret-8888' },
          diarization: { provider: 'none' },
          tts: { provider: 'elevenlabs', baseUrl: elevenSrv.url, model: 'eleven_flash_v2_5', voice: 'rachel', apiKey: 'el-cloud-secret-3333' },
          semantic: { provider: 'openai-embeddings', baseUrl: openaiSrv.url + '/v1', model: 'text-embedding-3-small', apiKey: 'sk-cloud-openai-secret-8888' },
        },
      },
    });
    assert.equal(putCloud.status, 200, putCloud.text);
    assert.equal(putCloud.data.services.stt.resolved.provider, 'openai');
    assert.equal(putCloud.data.services.stt.resolved.configured, true);
    assert.equal(putCloud.data.services.stt.resolved.apiKeyMask.hint, '...8888');
    assert.equal(putCloud.data.services.tts.resolved.apiKeyMask.hint, '...3333');

    // 3. STRICT SECRET HYGIENE: plaintext API keys NEVER appear in /api/ai-services, /api/settings, or settings.json!
    assert.equal(putCloud.text.includes('sk-cloud-openai-secret-8888'), false, 'no plaintext OpenAI key in /api/ai-services');
    assert.equal(putCloud.text.includes('el-cloud-secret-3333'), false, 'no plaintext ElevenLabs key in /api/ai-services');
    const getSettingsOwner = await reqJson(base, '/api/settings', { headers: ownerHeaders });
    assert.equal(getSettingsOwner.text.includes('sk-cloud-openai-secret-8888'), false, 'no plaintext key in GET /api/settings');
    assert.equal(getSettingsOwner.text.includes('el-cloud-secret-3333'), false);
    const settingsDisk = fs.readFileSync(path.join(tmp, '.config', 'chattering', 'settings.json'), 'utf8');
    assert.equal(settingsDisk.includes('sk-cloud-openai-secret-8888'), false, 'no plaintext key in settings.json');
    assert.equal(settingsDisk.includes('el-cloud-secret-3333'), false);

    // 4. RBAC: member can read masked status, CANNOT mutate or probe!
    const memGet = await reqJson(base, '/api/ai-services', { headers: memAuth });
    assert.equal(memGet.status, 200, memGet.text);
    assert.equal(memGet.data.canEdit, false);
    assert.equal(memGet.text.includes('sk-cloud-openai-secret-8888'), false);
    assert.equal(memGet.data.services.stt.resolved.apiKeyMask.hint, '...8888');

    const memPut = await reqJson(base, '/api/ai-services', {
      method: 'PUT',
      headers: memAuth,
      body: { kind: 'stt', config: { provider: 'none' } },
    });
    assert.equal(memPut.status, 403, 'member denied PUT /api/ai-services');

    const memTest = await reqJson(base, '/api/ai-services/test', {
      method: 'POST',
      headers: memAuth,
      body: { kind: 'stt' },
    });
    assert.equal(memTest.status, 403, 'member denied POST /api/ai-services/test');

    // 5. Live connectivity probes via POST /api/ai-services/test
    const testStt = await reqJson(base, '/api/ai-services/test', { method: 'POST', headers: ownerHeaders, body: { kind: 'stt' } });
    assert.equal(testStt.status, 200);
    assert.equal(testStt.data.ok, true);
    assert.equal(typeof testStt.data.latencyMs, 'number');

    const testBadKey = await reqJson(base, '/api/ai-services/test', {
      method: 'POST',
      headers: ownerHeaders,
      body: { kind: 'stt', apiKey: 'sk-bad-key-0000' },
    });
    assert.equal(testBadKey.status, 200);
    assert.equal(testBadKey.data.ok, false);
    assert.match(testBadKey.data.message, /401/);

    // 6. End-to-end Cloud STT (/api/speech/transcribe -> OpenAI)
    const sttHttp = await fetch(base + '/api/speech/transcribe', {
      method: 'POST',
      headers: { ...ownerHeaders, 'Content-Type': 'audio/L16;rate=16000;channels=1' },
      body: makePcm(0.6, 440, 16000),
    });
    assert.equal(sttHttp.status, 200);
    assert.equal((await sttHttp.text()).trim(), 'Transcribed cleanly via OpenAI Cloud STT.');
    assert.equal(counters.openaiStt, 1);

    // 7. End-to-end Cloud TTS (/api/tts -> ElevenLabs -> /api/tts/audio WAV)
    const ttsRes = await reqJson(base, '/api/tts', {
      method: 'POST',
      headers: ownerHeaders,
      body: { text: 'Day one zero GPU read aloud works!', rewrite: false },
    });
    assert.equal(ttsRes.status, 200, ttsRes.text);
    assert.ok(ttsRes.data.url && ttsRes.data.url.startsWith('/api/tts/audio?id='));
    assert.equal(counters.elevenTts, 1);
    const wavRes = await fetch(base + ttsRes.data.url, { headers: ownerHeaders });
    assert.equal(wavRes.status, 200);
    const wavBuf = Buffer.from(await wavRes.arrayBuffer());
    assert.equal(wavBuf.toString('ascii', 0, 4), 'RIFF');

    // 8. End-to-end Cloud Semantic Search (OpenAI Embeddings + local SQLite vector index!)
    // Write a note and trigger rescan so cloud-plan.md is indexed, then wait for vector push
    fs.mkdirSync(notesDir, { recursive: true });
    fs.writeFileSync(path.join(notesDir, 'cloud-plan.md'), '# Day 1 Cloud Launch\n\nOur startup runs zero-GPU cloud AI services with Deepgram meetings and ElevenLabs voice.\n');
    await reqJson(base, '/api/rescan', { method: 'POST', headers: ownerHeaders });
    let semReady = false;
    for (let i = 0; i < 40; i++) {
      const st = await reqJson(base, '/api/search/semantic-status', { headers: ownerHeaders });
      if (st.data && st.data.health && st.data.health.units > 0) { semReady = true; break; }
      await new Promise(r => setTimeout(r, 150));
    }
    assert.equal(semReady, true, 'local SQLite dense vector index synced');
    const semStatus = await reqJson(base, '/api/search/semantic-status', { headers: ownerHeaders });
    assert.equal(semStatus.data.provider, 'openai-embeddings');
    assert.equal(semStatus.data.health.device, 'local-sqlite-vectors');

    const semSearch = await reqJson(base, '/api/search/semantic?q=' + encodeURIComponent('day 1 zero-gpu cloud launch'), { headers: ownerHeaders });
    assert.equal(semSearch.status, 200);
    assert.equal(semSearch.data.provider, 'openai-embeddings');
    assert.ok(semSearch.data.groups.some(g => g.file === 'cloud-plan.md'), 'semantic vector search finds cloud-plan.md');
    assert.ok(counters.openaiEmb >= 2);

    // 9. Deepgram STT + provider-native diarization in Meetings (zero GPU speaker service!)
    const putDg = await reqJson(base, '/api/ai-services', {
      method: 'PUT',
      headers: ownerHeaders,
      body: {
        services: {
          stt: { provider: 'deepgram', baseUrl: deepgramSrv.url, model: 'nova-3', apiKey: 'dg-cloud-secret-4444' },
          diarization: { provider: 'provider-native' },
        },
      },
    });
    assert.equal(putDg.status, 200, putDg.text);
    assert.equal(putDg.data.services.diarization.resolved.configured, true);

    const wavImport = P.pcmToWav(makePcm(2.2, 480, 16000), 16000, 1);
    const imp = await reqJson(base, '/api/meetings/import', {
      method: 'POST',
      headers: ownerHeaders,
      body: { title: 'Deepgram Zero-GPU Call', fileName: 'call.wav', audioBase64: wavImport.toString('base64'), sync: true },
    });
    assert.equal(imp.status, 200, imp.text);
    assert.equal(imp.data.meeting.status, 'ready');
    assert.equal(counters.deepgram, 1, 'Deepgram called once for diarized transcription (no double billing)');
    assert.equal(Object.keys(imp.data.meeting.speakers).length, 2, 'provider-native separated 2 speakers');
    const item = await reqJson(base, '/api/meetings/item?id=' + encodeURIComponent(imp.data.meeting.id), { headers: ownerHeaders });
    assert.equal(item.data.transcript.length, 2);
    assert.match(item.data.transcript[0].text, /Cloud launch looks green/);
    assert.match(item.data.transcript[1].text, /zero-GPU meetings/);

    // 10. Day-30 Self-Hosted GPU cutover via deploy/gpu-services/register-hub.js!
    await new Promise((resolve, reject) => {
      execFile(process.execPath, [
        path.join(__dirname, '..', 'deploy', 'gpu-services', 'register-hub.js'),
        '--speech-url', parakeetSrv.url,
        '--speaker-url', speakerSrv.url,
        '--tts-url', kokoroSrv.url,
        '--semantic-url', colbertSrv.url,
        '--hub', base,
        '--token', ownerToken,
        '--json',
      ], { timeout: 15000 }, (err, stdout, stderrOut) => {
        if (err) return reject(new Error(`register-hub failed: ${err.message}\n${stderrOut}`));
        const rep = JSON.parse(stdout);
        assert.deepEqual(rep.healthyKinds.sort(), ['diarization', 'semantic', 'stt', 'tts']);
        assert.equal(rep.registered.hub, base);
        resolve();
      });
    });

    // Verify Hub now routes STT -> Parakeet, TTS -> Kokoro, Semantic -> ColBERT!
    const sttGpu = await fetch(base + '/api/speech/transcribe', {
      method: 'POST',
      headers: { ...ownerHeaders, 'Content-Type': 'audio/L16;rate=16000;channels=1' },
      body: makePcm(0.6, 440, 16000),
    });
    assert.equal(sttGpu.status, 200);
    assert.equal((await sttGpu.text()).trim(), 'Transcribed locally on Parakeet GPU.');
    assert.equal(counters.parakeet, 1);

    const ttsGpu = await reqJson(base, '/api/tts', {
      method: 'POST',
      headers: ownerHeaders,
      body: { text: 'Day thirty self-hosted Kokoro works!', rewrite: false },
    });
    assert.equal(ttsGpu.status, 200, ttsGpu.text);
    assert.equal(counters.kokoro, 1);

    // Wait briefly for ColBERT re-push after semantic switch, then search
    for (let i = 0; i < 40; i++) {
      if (colbertUnits.length > 0) break;
      await new Promise(r => setTimeout(r, 100));
    }
    const semGpu = await reqJson(base, '/api/search/semantic?q=' + encodeURIComponent('cloud launch'), { headers: ownerHeaders });
    assert.equal(semGpu.status, 200);
    assert.equal(semGpu.data.provider, 'local-colbert');
    assert.ok(counters.colbertSearch >= 1);

    // 11. Legacy settings backwards compatibility: switching back to 'auto' honors legacy speechUrl/ttsUrl!
    await reqJson(base, '/api/settings', {
      method: 'PUT',
      headers: ownerHeaders,
      body: {
        ...getSettingsOwner.data.settings,
        speechUrl: parakeetSrv.url,
        ttsUrl: kokoroSrv.url,
        aiServices: {
          stt: { provider: 'auto' },
          diarization: { provider: 'auto' },
          tts: { provider: 'auto' },
          semantic: { provider: 'auto' },
        },
      },
    });
    const afterLegacy = await reqJson(base, '/api/ai-services', { headers: ownerHeaders });
    assert.equal(afterLegacy.data.services.stt.resolved.provider, 'local-parakeet');
    assert.equal(afterLegacy.data.services.stt.resolved.url, parakeetSrv.url);
    assert.equal(afterLegacy.data.services.tts.resolved.provider, 'local-kokoro');
    assert.equal(afterLegacy.data.services.tts.resolved.url, kokoroSrv.url);
  } finally {
    srvProc.kill('SIGTERM');
    await new Promise(r => srvProc.once('exit', r));
    await Promise.all([openaiSrv.close(), deepgramSrv.close(), elevenSrv.close(), parakeetSrv.close(), speakerSrv.close(), kokoroSrv.close(), colbertSrv.close()]);
    try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    if (stderr && /ReferenceError|SyntaxError|TypeError/.test(stderr)) {
      console.error('Server stderr:', stderr);
    }
  }
});
