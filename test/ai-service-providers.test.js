'use strict';
// Unit + mock-HTTP tests for ai-service-providers.js and ai-services-secrets.js
// (design/123). Exercises every provider (Parakeet, OpenAI, Deepgram,
// OpenAI-compatible, Sortformer/TitaNet, provider-native, Kokoro, ElevenLabs,
// ColBERT, OpenAI embeddings, none) against local stand-in HTTP servers.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const P = require('../ai-service-providers.js');
const { createSecretsStore } = require('../ai-services-secrets.js');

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

function makePcm(secs = 1.0, rate = 16000) {
  const n = Math.floor(secs * rate);
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 6000), i * 2);
  }
  return buf;
}

test('resolveServiceConfig preserves 100% legacy backwards compatibility in auto mode', () => {
  const legacySettings = {
    speechUrl: 'http://100.86.49.54:8078',
    speakerUrl: 'http://100.86.49.54:8079',
    ttsUrl: 'http://100.86.49.54:8880',
    ttsVoice: 'bm_george',
    semanticSearch: true,
    semanticUrl: 'http://100.86.49.54:8090',
    semanticNs: 'maxime',
  };

  const stt = P.resolveServiceConfig('stt', legacySettings, {}, {});
  assert.equal(stt.provider, 'local-parakeet');
  assert.equal(stt.configured, true);
  assert.equal(stt.url, 'http://100.86.49.54:8078');
  assert.equal(stt.streaming, true);

  const diar = P.resolveServiceConfig('diarization', legacySettings, {}, {});
  assert.equal(diar.provider, 'local-speaker');
  assert.equal(diar.configured, true);
  assert.equal(diar.url, 'http://100.86.49.54:8079');

  const tts = P.resolveServiceConfig('tts', legacySettings, {}, {});
  assert.equal(tts.provider, 'local-kokoro');
  assert.equal(tts.configured, true);
  assert.equal(tts.voice, 'bm_george');

  const sem = P.resolveServiceConfig('semantic', legacySettings, {}, {});
  assert.equal(sem.provider, 'local-colbert');
  assert.equal(sem.configured, true);
  assert.equal(sem.ns, 'maxime');

  // Env vars override stored legacy URLs (systemd unit compatibility)
  const sttEnv = P.resolveServiceConfig('stt', legacySettings, {}, { SPEECH_URL: 'http://127.0.0.1:9999' });
  assert.equal(sttEnv.url, 'http://127.0.0.1:9999');
  assert.equal(sttEnv.urlSource, 'environment');

  // Empty settings resolve cleanly to off ('none')
  for (const kind of P.SERVICE_KINDS) {
    const empty = P.resolveServiceConfig(kind, {}, {}, {});
    assert.equal(empty.provider, 'none');
    assert.equal(empty.configured, false);
  }
});

test('maskSecret & publicResolvedConfig never expose plaintext keys and support env fallback', () => {
  assert.deepEqual(P.maskSecret(''), { configured: false, hint: '' });
  assert.deepEqual(P.maskSecret('sk-1234567890abcd'), { configured: true, hint: '...abcd' });
  assert.deepEqual(P.maskSecret('short'), { configured: true, hint: '••••' });

  const cfgEnv = P.resolveServiceConfig(
    'stt',
    { aiServices: { stt: { provider: 'openai', model: 'gpt-4o-transcribe' } } },
    {},
    { OPENAI_API_KEY: 'sk-env-secret-9876' },
  );
  assert.equal(cfgEnv.configured, true);
  assert.equal(cfgEnv.apiKeySource, 'env');
  assert.equal(cfgEnv.apiKeyMask.hint, '...9876');

  const pub = P.publicResolvedConfig(cfgEnv);
  assert.equal('apiKey' in pub, false, 'publicResolvedConfig strips apiKey');
  assert.equal(JSON.stringify(pub).includes('sk-env-secret-9876'), false);
});

test('ai-services-secrets encrypts keys at rest (0600) and supports CHATTERING_SECRETS_KEY', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-secrets-'));
  try {
    const store = createSecretsStore({ dataDir: tmp, env: {} });
    const mask = store.setSecret('stt', 'sk-super-secret-value-4321');
    assert.deepEqual(mask, { configured: true, hint: '...4321' });
    assert.equal(store.getSecret('stt'), 'sk-super-secret-value-4321');

    // On-disk ciphertext must NOT contain plaintext secret and must be 0600
    const rawDisk = fs.readFileSync(store.filePath, 'utf8');
    assert.equal(rawDisk.includes('sk-super-secret-value-4321'), false, 'secret is encrypted at rest');
    const mode = fs.statSync(store.filePath).mode & 0o777;
    assert.equal(mode, 0o600, 'secrets file is mode 0600');
    const keyMode = fs.statSync(store.keyPath).mode & 0o777;
    assert.equal(keyMode, 0o600, 'master key file is mode 0600');

    // Reload from fresh store instance
    const store2 = createSecretsStore({ dataDir: tmp, env: {} });
    assert.equal(store2.getSecret('stt'), 'sk-super-secret-value-4321');
    assert.equal(store2.maskedSummary().stt.hint, '...4321');

    // Clear secret
    store2.setSecret('stt', '');
    assert.equal(store2.getSecret('stt'), '');
    assert.equal(store2.maskedSummary().stt.configured, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('pcmToWav and decodePcmOrWav round-trip cleanly', () => {
  const pcm = makePcm(0.25, 24000);
  const wav = P.pcmToWav(pcm, 24000, 1);
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  const decoded = P.decodePcmOrWav(wav, 16000);
  assert.equal(decoded.sampleRate, 24000);
  assert.equal(Buffer.compare(decoded.pcm, pcm), 0);

  // Headerless raw PCM passes through untouched
  const raw = P.decodePcmOrWav(pcm, 24000);
  assert.equal(raw.sampleRate, 24000);
  assert.equal(Buffer.compare(raw.pcm, pcm), 0);
});

test('end-to-end provider adapters & live probes against stand-in Cloud + GPU servers', async () => {
  // 1. Mock OpenAI-compatible API (STT + TTS + Embeddings + /models)
  const openaiMock = await listenMock((req, res) => {
    const auth = String(req.headers.authorization || '');
    if (auth !== 'Bearer sk-openai-test-9999') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'Incorrect API key provided' } }));
    }
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const buf = Buffer.concat(chunks);
      if (req.url === '/v1/models' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ data: [{ id: 'gpt-4o-mini-transcribe' }, { id: 'text-embedding-3-small' }] }));
      }
      if (req.url === '/v1/audio/transcriptions') {
        const textBody = buf.toString('latin1');
        assert.ok(textBody.includes('RIFF') && textBody.includes('WAVE'), 'sends WAV audio in multipart form');
        const isDiarized = textBody.includes('diarized_json') || textBody.includes('verbose_json');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (isDiarized) {
          return res.end(JSON.stringify({
            text: 'Hello team. Let us ship Mission 7.',
            segments: [
              { start: 0.0, end: 1.2, speaker: 'A', text: 'Hello team.' },
              { start: 1.3, end: 3.1, speaker: 'B', text: 'Let us ship Mission 7.' },
            ],
          }));
        }
        return res.end(JSON.stringify({ text: 'Hello from OpenAI Whisper.' }));
      }
      if (req.url === '/v1/audio/speech') {
        const body = JSON.parse(buf.toString('utf8'));
        assert.equal(body.response_format, 'pcm');
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        return res.end(makePcm(0.2, 24000));
      }
      if (req.url === '/v1/embeddings') {
        const body = JSON.parse(buf.toString('utf8'));
        const inputs = Array.isArray(body.input) ? body.input : [body.input];
        const data = inputs.map((txt, idx) => ({
          index: idx,
          embedding: [txt.length % 7 + 1, 2, 3, 4],
        }));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ model: body.model, data }));
      }
      res.writeHead(404); res.end('{}');
    });
  });

  // 2. Mock Deepgram API (/v1/listen with diarization + /v1/projects)
  const deepgramMock = await listenMock((req, res) => {
    if (req.headers.authorization !== 'Token dg-test-key-7777') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ err_msg: 'Invalid credentials' }));
    }
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      if (req.url.startsWith('/v1/projects')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ projects: [{ project_id: 'p1' }] }));
      }
      if (req.url.startsWith('/v1/listen')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          results: {
            channels: [{
              detected_language: 'en',
              alternatives: [{ transcript: 'Welcome everyone. Ready to launch.' }],
            }],
            utterances: [
              { start: 0.1, end: 1.4, speaker: 0, transcript: 'Welcome everyone.' },
              { start: 1.6, end: 3.0, speaker: 1, transcript: 'Ready to launch.' },
            ],
          },
        }));
      }
      res.writeHead(404); res.end('{}');
    });
  });

  // 3. Mock ElevenLabs API (/v1/text-to-speech/:voice_id + /v1/user)
  const elevenMock = await listenMock((req, res) => {
    if (req.headers['xi-api-key'] !== 'el-test-key-5555') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ detail: { message: 'Invalid xi-api-key' } }));
    }
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/v1/user') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ subscription: { tier: 'starter' } }));
      }
      if (req.url.startsWith('/v1/text-to-speech/')) {
        assert.ok(req.url.includes('output_format=pcm_24000'));
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        return res.end(makePcm(0.25, 24000));
      }
      res.writeHead(404); res.end('{}');
    });
  });

  // 4. Mock Local GPU stack (Parakeet, Sortformer/TitaNet, Kokoro, ColBERT)
  const gpuMock = await listenMock((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/parakeet/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, model: 'parakeet-tdt-0.6b-v3', device: 'cuda' }));
      }
      if (req.url === '/parakeet/transcribe') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        return res.end('Local Parakeet transcription.');
      }
      if (req.url === '/speaker/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ model: 'titanet-large', diarizer: 'sortformer-v2.1', device: 'cuda', dim: 192 }));
      }
      if (req.url === '/speaker/diarize') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          secs: 2.0,
          method: 'sortformer',
          segments: [{ start: 0, end: 2.0, speaker: 'speaker_0', overlap: false }],
          speakers: [{ id: 'speaker_0', talkSecs: 2.0, cleanSecs: 2.0, turnCount: 1, consistency: 0.9, embedding: new Array(192).fill(0.07) }],
        }));
      }
      if (req.url === '/kokoro/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, model: 'kokoro-82m', sampleRate: 24000 }));
      }
      if (req.url === '/kokoro/tts') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'X-Sample-Rate': '24000' });
        return res.end(makePcm(0.15, 24000));
      }
      if (req.url === '/colbert/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ ok: true, model: 'GTE-ModernColBERT-v1', device: 'cuda', units: 42, spaces: { team: 42 } }));
      }
      res.writeHead(404); res.end('{}');
    });
  });

  try {
    const pcm = makePcm(1.0, 16000);

    // OpenAI STT + probe (valid & invalid key)
    const oaiStt = { kind: 'stt', provider: 'openai', configured: true, baseUrl: openaiMock.url + '/v1', apiKey: 'sk-openai-test-9999', model: 'gpt-4o-mini-transcribe' };
    const sttRes = await P.transcribeAudio(oaiStt, pcm);
    assert.equal(sttRes.text, 'Hello from OpenAI Whisper.');
    const oaiProbeOk = await P.probeService('stt', oaiStt);
    assert.equal(oaiProbeOk.ok, true);
    assert.equal(oaiProbeOk.status, 'ok');
    const oaiProbeBad = await P.probeService('stt', { ...oaiStt, apiKey: 'sk-wrong' });
    assert.equal(oaiProbeBad.ok, false);
    assert.match(oaiProbeBad.message, /401/);

    // Deepgram STT + provider-native diarization + streaming URL builder
    const dgStt = { kind: 'stt', provider: 'deepgram', configured: true, baseUrl: deepgramMock.url, apiKey: 'dg-test-key-7777', model: 'nova-3' };
    const dgRes = await P.transcribeAudio(dgStt, pcm, { diarize: true });
    assert.equal(dgRes.text, 'Welcome everyone. Ready to launch.');
    assert.equal(dgRes.speakers.length, 2);
    assert.equal(dgRes.segments.length, 2);
    assert.match(P.buildDeepgramStreamUrl(dgStt, { diarize: true }), /^ws:\/\/127\.0\.0\.1:\d+\/v1\/listen\?.*diarize=true/);
    const dgProbe = await P.probeService('stt', dgStt);
    assert.equal(dgProbe.ok, true);

    const nativeDiar = await P.diarizeAudio(
      { kind: 'diarization', provider: 'provider-native', configured: true, pairedSttProvider: 'deepgram' },
      pcm,
      { sttConfig: dgStt },
    );
    assert.equal(nativeDiar.method, 'provider-native:deepgram');
    assert.equal(nativeDiar.hasProviderText, true);
    assert.equal(nativeDiar.speakers.length, 2);
    assert.equal(nativeDiar.segments[1].text, 'Ready to launch.');

    // OpenAI diarize provider-native
    const oaiDiarStt = { ...oaiStt, model: 'gpt-4o-transcribe-diarize' };
    const oaiDiar = await P.diarizeAudio(
      { kind: 'diarization', provider: 'provider-native', configured: true, pairedSttProvider: 'openai' },
      pcm,
      { sttConfig: oaiDiarStt },
    );
    assert.equal(oaiDiar.speakers.length, 2);
    assert.equal(oaiDiar.segments[0].speaker, 'speaker_0');
    assert.equal(oaiDiar.segments[1].speaker, 'speaker_1');

    // OpenAI TTS + ElevenLabs TTS
    const oaiTts = { kind: 'tts', provider: 'openai', configured: true, baseUrl: openaiMock.url + '/v1', apiKey: 'sk-openai-test-9999', model: 'gpt-4o-mini-tts', voice: 'alloy' };
    const oaiAudio = await P.synthesizeSpeechChunk(oaiTts, 'Hello world');
    assert.equal(oaiAudio.sampleRate, 24000);
    assert.ok(oaiAudio.pcm.length > 1000);

    const elTts = { kind: 'tts', provider: 'elevenlabs', configured: true, baseUrl: elevenMock.url, apiKey: 'el-test-key-5555', model: 'eleven_flash_v2_5', voice: 'rachel' };
    const elAudio = await P.synthesizeSpeechChunk(elTts, 'Hello from ElevenLabs');
    assert.equal(elAudio.sampleRate, 24000);
    assert.ok(elAudio.pcm.length > 1000);
    assert.equal((await P.probeService('tts', elTts)).ok, true);

    // OpenAI Embeddings
    const oaiEmb = { kind: 'semantic', provider: 'openai-embeddings', configured: true, baseUrl: openaiMock.url + '/v1', apiKey: 'sk-openai-test-9999', model: 'text-embedding-3-small' };
    const embOut = await P.embedTexts(oaiEmb, ['first document', 'second doc']);
    assert.equal(embOut.vectors.length, 2);
    assert.equal(embOut.dim, 4);
    // Check unit-norm L2 normalization
    const norm = Math.sqrt(embOut.vectors[0].reduce((a, x) => a + x * x, 0));
    assert.ok(Math.abs(norm - 1) < 1e-4);

    // Local GPU services (Parakeet, Sortformer, Kokoro, ColBERT)
    const pkCfg = { kind: 'stt', provider: 'local-parakeet', configured: true, url: gpuMock.url + '/parakeet' };
    assert.equal((await P.transcribeAudio(pkCfg, pcm)).text, 'Local Parakeet transcription.');
    assert.equal((await P.probeService('stt', pkCfg)).ok, true);

    const spkCfg = { kind: 'diarization', provider: 'local-speaker', configured: true, url: gpuMock.url + '/speaker' };
    assert.equal((await P.diarizeAudio(spkCfg, pcm)).method, 'sortformer');
    assert.equal((await P.probeService('diarization', spkCfg)).ok, true);

    const kokCfg = { kind: 'tts', provider: 'local-kokoro', configured: true, url: gpuMock.url + '/kokoro', voice: 'bm_george' };
    assert.ok((await P.synthesizeSpeechChunk(kokCfg, 'Hi')).pcm.length > 500);
    assert.equal((await P.probeService('tts', kokCfg)).ok, true);

    const colCfg = { kind: 'semantic', provider: 'local-colbert', configured: true, url: gpuMock.url + '/colbert' };
    const colProbe = await P.probeService('semantic', colCfg);
    assert.equal(colProbe.ok, true);
    assert.match(colProbe.message, /42 units/);

    // Disabled service probe
    const offProbe = await P.probeService('tts', { provider: 'none', configured: false });
    assert.equal(offProbe.ok, true);
    assert.equal(offProbe.status, 'off');
  } finally {
    await Promise.all([openaiMock.close(), deepgramMock.close(), elevenMock.close(), gpuMock.close()]);
  }
});
