'use strict';
// ai-service-providers.js — unified pluggable AI services provider layer
// (design/123). Pure + HTTP-only: zero local fs or child_process usage.
//
// Supports all 4 auxiliary Chattering AI services with seamless Day-1 Cloud API
// ↔ Day-30 Self-Hosted GPU switching while preserving 100% backwards
// compatibility with legacy `speechUrl`, `ttsUrl`, `speakerUrl`, `semanticUrl`
// settings and environment variables (`SPEECH_URL`, `KOKORO_URL`, `SPEAKER_URL`).

const SERVICE_KINDS = Object.freeze(['stt', 'diarization', 'tts', 'semantic']);

const PROVIDER_CATALOG = Object.freeze({
  stt: Object.freeze([
    {
      id: 'none',
      mode: 'off',
      label: 'Off',
      description: 'Disable speech-to-text cleanly. Dictation and live meeting transcripts stay hidden without errors.',
      fields: [],
    },
    {
      id: 'openai',
      mode: 'cloud',
      label: 'OpenAI Audio',
      description: 'Cloud Whisper / GPT-4o Transcribe via /v1/audio/transcriptions. Zero GPUs required.',
      defaultBaseUrl: 'https://api.openai.com/v1',
      defaultModel: 'gpt-4o-mini-transcribe',
      envKey: 'OPENAI_API_KEY',
      secretSlot: 'stt',
      sharedSecretSlot: 'openai',
      supportsNativeDiarization: true,
      streaming: false,
      fields: ['apiKey', 'model', 'language'],
    },
    {
      id: 'deepgram',
      mode: 'cloud',
      label: 'Deepgram',
      description: 'Fast cloud speech-to-text (Nova-3) with native speaker diarization and streaming-ready endpoints.',
      defaultBaseUrl: 'https://api.deepgram.com',
      defaultModel: 'nova-3',
      envKey: 'DEEPGRAM_API_KEY',
      secretSlot: 'stt',
      sharedSecretSlot: 'deepgram',
      supportsNativeDiarization: true,
      streaming: true,
      fields: ['apiKey', 'model', 'language'],
    },
    {
      id: 'openai-compatible',
      mode: 'cloud',
      label: 'OpenAI-Compatible Endpoint',
      description: 'Groq, faster-whisper-server, Speaches, or any custom /v1/audio/transcriptions API.',
      defaultBaseUrl: '',
      defaultModel: 'whisper-1',
      envKey: 'OPENAI_API_KEY',
      secretSlot: 'stt',
      supportsNativeDiarization: true,
      streaming: false,
      fields: ['baseUrl', 'apiKey', 'model', 'language'],
    },
    {
      id: 'local-parakeet',
      mode: 'gpu',
      label: 'Self-Hosted GPU (Parakeet)',
      description: 'Local NVIDIA Parakeet TDT v3 HTTP + WebSocket bridge (/transcribe and /stream).',
      defaultUrl: '',
      legacySetting: 'speechUrl',
      envUrl: 'SPEECH_URL',
      supportsNativeDiarization: false,
      streaming: true,
      fields: ['url'],
    },
  ]),

  diarization: Object.freeze([
    {
      id: 'none',
      mode: 'off',
      label: 'Off (Dual-Track Me / Remote)',
      description: 'No GPU needed: separates your microphone (Me) from call output (Remote) using dual-track capture.',
      fields: [],
    },
    {
      id: 'provider-native',
      mode: 'cloud',
      label: 'Provider-Native Diarization',
      description: 'Uses speaker labels returned directly by Deepgram or a diarizing OpenAI STT model — zero GPU needed.',
      fields: [],
    },
    {
      id: 'local-speaker',
      mode: 'gpu',
      label: 'Self-Hosted GPU (Sortformer + TitaNet)',
      description: 'Local speaker_service.py with NVIDIA Streaming Sortformer diarization and 192-d TitaNet cross-meeting voice prints.',
      defaultUrl: '',
      legacySetting: 'speakerUrl',
      envUrl: 'SPEAKER_URL',
      fields: ['url'],
    },
  ]),

  tts: Object.freeze([
    {
      id: 'none',
      mode: 'off',
      label: 'Off',
      description: 'Disable read-aloud cleanly. Local chime announcements still work with no network.',
      fields: [],
    },
    {
      id: 'openai',
      mode: 'cloud',
      label: 'OpenAI Speech',
      description: 'Cloud text-to-speech via /v1/audio/speech (24 kHz PCM). Zero GPUs required.',
      defaultBaseUrl: 'https://api.openai.com/v1',
      defaultModel: 'gpt-4o-mini-tts',
      defaultVoice: 'alloy',
      envKey: 'OPENAI_API_KEY',
      secretSlot: 'tts',
      sharedSecretSlot: 'openai',
      fields: ['apiKey', 'model', 'voice'],
    },
    {
      id: 'elevenlabs',
      mode: 'cloud',
      label: 'ElevenLabs',
      description: 'Low-latency cloud voices via /v1/text-to-speech/:voice_id (24 kHz PCM).',
      defaultBaseUrl: 'https://api.elevenlabs.io',
      defaultModel: 'eleven_flash_v2_5',
      defaultVoice: '21m00Tcm4TlvDq8ikWAM',
      envKey: 'ELEVENLABS_API_KEY',
      secretSlot: 'tts',
      sharedSecretSlot: 'elevenlabs',
      fields: ['apiKey', 'model', 'voice'],
    },
    {
      id: 'openai-compatible',
      mode: 'cloud',
      label: 'OpenAI-Compatible Endpoint',
      description: 'Kokoro-FastAPI, OpenedAI Speech, or any custom /v1/audio/speech server.',
      defaultBaseUrl: '',
      defaultModel: 'tts-1',
      defaultVoice: 'alloy',
      envKey: 'OPENAI_API_KEY',
      secretSlot: 'tts',
      fields: ['baseUrl', 'apiKey', 'model', 'voice'],
    },
    {
      id: 'local-kokoro',
      mode: 'gpu',
      label: 'Self-Hosted GPU (Kokoro)',
      description: 'Local Kokoro read-aloud server (/tts returning raw PCM).',
      defaultUrl: '',
      legacySetting: 'ttsUrl',
      envUrl: 'KOKORO_URL',
      fields: ['url', 'voice'],
    },
  ]),

  semantic: Object.freeze([
    {
      id: 'none',
      mode: 'off',
      label: 'Off (FTS5 Lexical Only)',
      description: 'Fast local SQLite FTS5 keyword search only — zero external calls or GPUs.',
      fields: [],
    },
    {
      id: 'openai-embeddings',
      mode: 'cloud',
      label: 'OpenAI Embeddings + Local Vectors',
      description: 'Dense embeddings via /v1/embeddings stored in a compact local SQLite vector index with cosine re-ranking over FTS5.',
      defaultBaseUrl: 'https://api.openai.com/v1',
      defaultModel: 'text-embedding-3-small',
      defaultDimensions: 0,
      envKey: 'OPENAI_API_KEY',
      secretSlot: 'semantic',
      sharedSecretSlot: 'openai',
      fields: ['apiKey', 'model', 'dimensions'],
    },
    {
      id: 'openai-compatible',
      mode: 'cloud',
      label: 'OpenAI-Compatible Embeddings',
      description: 'Voyage AI, Jina AI, OpenRouter, Ollama, vLLM, or any /v1/embeddings API + local SQLite vector index.',
      defaultBaseUrl: '',
      defaultModel: 'text-embedding-3-small',
      defaultDimensions: 0,
      envKey: 'OPENAI_API_KEY',
      secretSlot: 'semantic',
      fields: ['baseUrl', 'apiKey', 'model', 'dimensions'],
    },
    {
      id: 'local-colbert',
      mode: 'gpu',
      label: 'Self-Hosted GPU (ColBERT)',
      description: 'Local late-interaction ColBERT MaxSim server (semantic/semantic_server.py).',
      defaultUrl: '',
      legacySetting: 'semanticUrl',
      envUrl: 'SEMANTIC_URL',
      fields: ['url'],
    },
  ]),
});

const DEFAULT_AI_SERVICES = Object.freeze({
  stt: Object.freeze({ provider: 'auto', url: '', baseUrl: '', model: '', language: '' }),
  diarization: Object.freeze({ provider: 'auto', url: '' }),
  tts: Object.freeze({ provider: 'auto', url: '', baseUrl: '', model: '', voice: '' }),
  semantic: Object.freeze({ provider: 'auto', url: '', baseUrl: '', model: '', dimensions: 0 }),
});

const SERVICE_URL_RE = /^https?:\/\/[^\s/]+(?:\/\S*)?$/i;

function trimSlash(s) {
  return String(s || '').trim().replace(/\/+$/, '');
}

const BLOCKED_METADATA_HOSTS = new Set([
  '169.254.169.254',
  '169.254.170.2',
  '169.254.169.253',
  '100.100.100.200',
  'metadata.google.internal',
  'metadata.goog',
  'metadata.azure.internal',
  'fd00:ec2::254',
]);

function isBlockedMetadataHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return true;
  if (BLOCKED_METADATA_HOSTS.has(h)) return true;
  // IPv4 link-local 169.254.0.0/16 (AWS/GCP/Azure IMDS) and IPv4-mapped IPv6
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^::ffff:169\.254\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^::ffff:a9fe:[0-9a-f]{1,4}$/.test(h)) return true;
  // IPv6 link-local fe80::/10
  if (/^fe[89ab][0-9a-f]:/.test(h)) return true;
  return false;
}

function validateServiceUrl(raw) {
  const s = trimSlash(raw);
  if (!s) return { ok: true, url: '' };
  if (/[\s\u0000-\u001f\u007f]/.test(s) || !SERVICE_URL_RE.test(s)) {
    return { ok: false, error: 'must start with http:// or https:// and contain no spaces' };
  }
  let u;
  try { u = new URL(s); } catch {
    return { ok: false, error: 'must be a valid http:// or https:// URL' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, error: 'only http:// and https:// URLs are allowed' };
  }
  if (u.username || u.password) {
    return { ok: false, error: 'must not include embedded username or password credentials' };
  }
  if (isBlockedMetadataHost(u.hostname)) {
    return { ok: false, error: 'cloud metadata and link-local addresses are blocked' };
  }
  return { ok: true, url: trimSlash(u.toString()), origin: u.origin };
}

function cleanUrl(raw) {
  const v = validateServiceUrl(raw);
  return v.ok ? v.url : '';
}

function scrubSecretText(text, secrets = []) {
  let out = String(text || '');
  for (const s of secrets) {
    const k = String(s || '').trim();
    if (k.length >= 6) out = out.split(k).join('[REDACTED]');
  }
  out = out
    .replace(/\b(sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{12,})\b/g, '[REDACTED]')
    .replace(/\b((?:xi|dg|gsk|xoxb|xoxp|ghp|ghs|cgw|chn)_[A-Za-z0-9_-]{10,})\b/g, '[REDACTED]')
    .replace(/(Bearer|Token)\s+[A-Za-z0-9._~+/=-]{12,}/gi, '$1 [REDACTED]')
    .replace(/(https?:\/\/)[^/\s:@]+:[^/\s@]+@/gi, '$1[REDACTED]@');
  return out;
}

// Safe outbound fetch for all pluggable AI services:
//   - Re-validates URL scheme, credentials, and cloud-metadata SSRF blocklist.
//   - Forces `redirect: 'manual'` and REFUSES 3xx redirects so Authorization /
//     x-api-key / xi-api-key headers can NEVER be exfiltrated cross-origin or
//     redirected onto 169.254.169.254!
async function safeProviderFetch(fetchImpl, url, opts = {}) {
  const v = validateServiceUrl(url);
  if (!v.ok || !v.url) {
    throw Object.assign(new Error(`Blocked outbound AI service URL: ${v.error || 'invalid URL'}`), { code: 'SSRF_BLOCKED' });
  }
  const res = await fetchImpl(url, { ...opts, redirect: 'manual' });
  if (res && (res.type === 'opaqueredirect' || (Number(res.status) >= 300 && Number(res.status) < 400))) {
    throw Object.assign(
      new Error(`Upstream answered HTTP ${res.status || 302} redirect; redirects are refused to prevent credential leakage and SSRF.`),
      { code: 'REDIRECT_BLOCKED' }
    );
  }
  return res;
}

function cleanToken(raw, max = 160) {
  return String(raw == null ? '' : raw).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
}

function providerMeta(kind, providerId) {
  const list = PROVIDER_CATALOG[kind] || [];
  return list.find(p => p.id === providerId) || null;
}

function isValidProvider(kind, providerId) {
  if (providerId === 'auto') return true;
  return !!providerMeta(kind, providerId);
}

/**
 * Pure secret masker: never returns plaintext.
 */
function maskSecret(raw) {
  const s = String(raw || '').trim();
  if (!s) return { configured: false, hint: '' };
  if (s.length >= 8) return { configured: true, hint: '...' + s.slice(-4) };
  return { configured: true, hint: '••••' };
}

/**
 * Pure normalizer for settings.aiServices (never holds API keys!).
 */
function normalizeAiServices(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const norm = (kind, base) => {
    const s = src[kind] && typeof src[kind] === 'object' ? src[kind] : {};
    const provider = isValidProvider(kind, String(s.provider || '').trim()) ? String(s.provider).trim() : 'auto';
    const out = { provider };
    if ('url' in base) out.url = cleanUrl(s.url);
    if ('baseUrl' in base) out.baseUrl = cleanUrl(s.baseUrl);
    if ('model' in base) out.model = cleanToken(s.model, 160);
    if ('language' in base) out.language = cleanToken(s.language, 24);
    if ('voice' in base) out.voice = cleanToken(s.voice, 120);
    if ('dimensions' in base) {
      const d = Math.round(Number(s.dimensions));
      out.dimensions = Number.isFinite(d) && d >= 32 && d <= 4096 ? d : 0;
    }
    return out;
  };
  return {
    stt: norm('stt', DEFAULT_AI_SERVICES.stt),
    diarization: norm('diarization', DEFAULT_AI_SERVICES.diarization),
    tts: norm('tts', DEFAULT_AI_SERVICES.tts),
    semantic: norm('semantic', DEFAULT_AI_SERVICES.semantic),
  };
}

function resolveApiKey(kind, providerId, secrets = {}, env = process.env) {
  const meta = providerMeta(kind, providerId);
  if (!meta || (!meta.secretSlot && !meta.envKey)) {
    return { apiKey: '', source: 'none', mask: { configured: false, hint: '' } };
  }
  const slotKey = meta.secretSlot ? String(secrets[meta.secretSlot] || '').trim() : '';
  if (slotKey) return { apiKey: slotKey, source: 'store', mask: maskSecret(slotKey) };
  const sharedKey = meta.sharedSecretSlot ? String(secrets[meta.sharedSecretSlot] || '').trim() : '';
  if (sharedKey) return { apiKey: sharedKey, source: 'store', mask: maskSecret(sharedKey) };
  const envKey = meta.envKey && env ? String(env[meta.envKey] || '').trim() : '';
  if (envKey) return { apiKey: envKey, source: 'env', envName: meta.envKey, mask: maskSecret(envKey) };
  return { apiKey: '', source: 'none', envName: meta.envKey || null, mask: { configured: false, hint: '' } };
}

function sttSupportsNativeDiarization(sttCfg) {
  if (!sttCfg || !sttCfg.configured) return false;
  if (sttCfg.provider === 'deepgram') return true;
  if (sttCfg.provider === 'openai' || sttCfg.provider === 'openai-compatible') {
    const m = String(sttCfg.model || '').toLowerCase();
    // OpenAI gpt-4o-transcribe-diarize or whisper / compatible diarizing endpoints
    return /diarize|whisper|transcribe/.test(m);
  }
  return false;
}

/**
 * Resolve effective runtime config for one capability (`stt`, `diarization`, `tts`, `semantic`),
 * maintaining 100% backwards compatibility with legacy settings & env vars.
 */
function resolveServiceConfig(kind, settings = {}, secrets = {}, env = process.env) {
  const s = settings && typeof settings === 'object' ? settings : {};
  const all = normalizeAiServices(s.aiServices);
  const cfg = all[kind] || {};
  const chosen = cfg.provider || 'auto';

  const legacyUrl = {
    stt: cleanUrl((env && env.SPEECH_URL) || s.speechUrl),
    diarization: cleanUrl((env && env.SPEAKER_URL) || s.speakerUrl),
    tts: cleanUrl((env && env.KOKORO_URL) || s.ttsUrl),
    semantic: (s.semanticSearch || (env && env.SEMANTIC_URL)) ? cleanUrl((env && env.SEMANTIC_URL) || s.semanticUrl) : '',
  }[kind] || '';

  const envUrlKey = { stt: 'SPEECH_URL', diarization: 'SPEAKER_URL', tts: 'KOKORO_URL', semantic: 'SEMANTIC_URL' }[kind];
  const fromEnvUrl = !!(env && envUrlKey && cleanUrl(env[envUrlKey]));

  let provider = chosen;
  if (chosen === 'auto') {
    if (kind === 'stt') provider = legacyUrl ? 'local-parakeet' : 'none';
    else if (kind === 'tts') provider = legacyUrl ? 'local-kokoro' : 'none';
    else if (kind === 'semantic') provider = legacyUrl ? 'local-colbert' : 'none';
    else if (kind === 'diarization') {
      if (legacyUrl) provider = 'local-speaker';
      else {
        const sttResolved = resolveServiceConfig('stt', s, secrets, env);
        provider = sttResolved.provider === 'deepgram' ? 'provider-native' : 'none';
      }
    }
  }

  const meta = providerMeta(kind, provider) || providerMeta(kind, 'none');
  const keyInfo = resolveApiKey(kind, provider, secrets, env);

  if (provider === 'none') {
    return {
      kind,
      provider: 'none',
      mode: 'off',
      label: meta.label,
      chosen,
      configured: false,
      reason: `${kind} is disabled`,
      url: '',
      baseUrl: '',
      model: '',
      voice: '',
      language: '',
      dimensions: 0,
      apiKey: '',
      apiKeySource: 'none',
      apiKeyMask: { configured: false, hint: '' },
      streaming: false,
    };
  }

  if (provider.startsWith('local-')) {
    // Environment URL still wins when present (preserving systemd unit overrides),
    // otherwise explicit aiServices url, otherwise legacy setting url.
    const url = fromEnvUrl ? cleanUrl(env[envUrlKey]) : (cfg.url || legacyUrl);
    const voice = kind === 'tts'
      ? cleanToken((env && env.KOKORO_VOICE) || cfg.voice || s.ttsVoice || '', 120)
      : '';
    const ns = kind === 'semantic' ? cleanToken(s.semanticNs || 'default', 120) : '';
    const configured = !!url;
    return {
      kind,
      provider,
      mode: 'gpu',
      label: meta.label,
      chosen,
      configured,
      reason: configured ? '' : `${meta.label} needs a server URL (e.g. http://gpu-box:${kind === 'stt' ? 8078 : kind === 'diarization' ? 8079 : kind === 'tts' ? 8880 : 8090})`,
      url,
      baseUrl: url,
      urlSource: fromEnvUrl ? 'environment' : (cfg.url ? 'aiServices' : (legacyUrl ? 'settings' : 'none')),
      model: cfg.model || (kind === 'stt' ? 'parakeet-tdt-0.6b-v3' : kind === 'diarization' ? 'sortformer+titanet' : kind === 'tts' ? 'kokoro' : 'colbert'),
      voice,
      ns,
      language: cfg.language || '',
      dimensions: 0,
      apiKey: '',
      apiKeySource: 'none',
      apiKeyMask: { configured: false, hint: '' },
      streaming: !!meta.streaming,
    };
  }

  if (provider === 'provider-native') {
    const sttCfg = resolveServiceConfig('stt', s, secrets, env);
    const ok = sttSupportsNativeDiarization(sttCfg);
    return {
      kind,
      provider: 'provider-native',
      mode: 'cloud',
      label: meta.label,
      chosen,
      configured: ok,
      reason: ok ? '' : 'Provider-native diarization requires Deepgram or a diarizing OpenAI/compatible STT provider.',
      pairedSttProvider: sttCfg.provider,
      url: '',
      baseUrl: '',
      model: sttCfg.model || '',
      voice: '',
      language: '',
      dimensions: 0,
      apiKey: '',
      apiKeySource: 'none',
      apiKeyMask: { configured: false, hint: '' },
      streaming: false,
    };
  }

  // Cloud / OpenAI-compatible HTTP APIs
  const baseUrl = cleanUrl(cfg.baseUrl || meta.defaultBaseUrl || '');
  const model = cleanToken(cfg.model || meta.defaultModel || '', 160);
  const voice = kind === 'tts' ? cleanToken(cfg.voice || meta.defaultVoice || '', 120) : '';
  const language = kind === 'stt' ? cleanToken(cfg.language || '', 24) : '';
  const dimensions = kind === 'semantic' ? (cfg.dimensions || meta.defaultDimensions || 0) : 0;
  const needsKey = provider !== 'openai-compatible';
  const configured = !!baseUrl && (!needsKey || !!keyInfo.apiKey);
  let reason = '';
  if (!baseUrl) reason = `${meta.label} needs a base URL (e.g. https://api.example.com/v1)`;
  else if (needsKey && !keyInfo.apiKey) reason = `${meta.label} needs an API key (configure in Settings → AI services or set ${meta.envKey})`;

  return {
    kind,
    provider,
    mode: 'cloud',
    label: meta.label,
    chosen,
    configured,
    reason,
    url: baseUrl,
    baseUrl,
    model,
    voice,
    language,
    dimensions,
    ns: kind === 'semantic' ? cleanToken(s.semanticNs || 'default', 120) : '',
    apiKey: keyInfo.apiKey,
    apiKeySource: keyInfo.source,
    apiKeyEnvName: keyInfo.envName || meta.envKey || null,
    apiKeyMask: keyInfo.mask,
    streaming: !!meta.streaming,
  };
}

/**
 * Strip sensitive plaintext apiKey before returning resolved config over HTTP.
 */
function publicResolvedConfig(resolved) {
  if (!resolved) return null;
  const { apiKey, ...pub } = resolved;
  return pub;
}

// ---- Pure Audio & Multipart Helpers ----------------------------------------

function pcmToWav(pcm, sampleRate = 16000, channels = 1) {
  const buf = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm || []);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + buf.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(buf.length, 40);
  return Buffer.concat([header, buf]);
}

/**
 * Parse a RIFF/WAVE buffer into raw s16le PCM + sampleRate, or return raw buffer
 * as-is if it is already headerless PCM.
 */
function decodePcmOrWav(buf, defaultSampleRate = 24000) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
  if (b.length >= 44 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WAVE') {
    let sampleRate = defaultSampleRate;
    let pos = 12;
    while (pos + 8 <= b.length) {
      const id = b.toString('ascii', pos, pos + 4);
      const size = b.readUInt32LE(pos + 4);
      const dataStart = pos + 8;
      if (id === 'fmt ' && size >= 16 && dataStart + 8 <= b.length) {
        sampleRate = b.readUInt32LE(dataStart + 4) || defaultSampleRate;
      } else if (id === 'data') {
        const end = Math.min(b.length, dataStart + size);
        return { pcm: b.subarray(dataStart, end), sampleRate };
      }
      pos = dataStart + size + (size & 1);
    }
  }
  return { pcm: b, sampleRate: defaultSampleRate };
}

function buildMultipartFormData(fields = {}, files = []) {
  const boundary = '----ChatteringForm' + Math.random().toString(36).slice(2) + Date.now().toString(36);
  const parts = [];
  for (const [name, value] of Object.entries(fields)) {
    if (value === undefined || value === null || value === '') continue;
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${String(value)}\r\n`,
      'utf8',
    ));
  }
  for (const f of files) {
    parts.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${f.name}"; filename="${f.filename}"\r\nContent-Type: ${f.contentType}\r\n\r\n`,
      'utf8',
    ));
    parts.push(Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data));
    parts.push(Buffer.from('\r\n', 'utf8'));
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat(parts),
  };
}

function normalizeSpeakerStatsFromSegments(segments) {
  const bySpk = new Map();
  for (const seg of (segments || [])) {
    const id = String(seg.speaker || 'speaker_0');
    const dur = Math.max(0.1, Number(seg.end || 0) - Number(seg.start || 0));
    let cur = bySpk.get(id);
    if (!cur) {
      cur = {
        id,
        talkSecs: 0,
        cleanSecs: 0,
        turnCount: 0,
        consistency: 0.75,
        sample: null,
        embedding: null,
      };
      bySpk.set(id, cur);
    }
    cur.talkSecs = Math.round((cur.talkSecs + dur) * 10) / 10;
    cur.cleanSecs = cur.talkSecs;
    cur.turnCount++;
    const curSampleDur = cur.sample ? (cur.sample.end - cur.sample.start) : 0;
    if (dur > curSampleDur && dur >= 0.6) {
      cur.sample = {
        start: Math.round(Number(seg.start || 0) * 100) / 100,
        end: Math.round(Math.min(Number(seg.end || 0), Number(seg.start || 0) + 5.5) * 100) / 100,
      };
    }
  }
  return [...bySpk.values()];
}

function parseDeepgramResponse(data, totalSecs = 0) {
  const results = data && data.results ? data.results : {};
  const alt = results.channels && results.channels[0] && results.channels[0].alternatives && results.channels[0].alternatives[0];
  const text = String((alt && alt.transcript) || '').trim();
  const segments = [];

  if (Array.isArray(results.utterances) && results.utterances.length) {
    for (const u of results.utterances) {
      const t = String(u.transcript || '').trim();
      if (!t) continue;
      const spkIdx = u.speaker != null ? u.speaker : 0;
      segments.push({
        start: Math.max(0, Number(u.start) || 0),
        end: Math.max(Number(u.start) || 0, Number(u.end) || 0),
        speaker: `speaker_${spkIdx}`,
        overlap: false,
        text: t,
      });
    }
  } else if (alt && Array.isArray(alt.words) && alt.words.length) {
    // Group contiguous same-speaker words into turn segments
    let cur = null;
    for (const w of alt.words) {
      const spk = `speaker_${w.speaker != null ? w.speaker : 0}`;
      const word = String(w.punctuated_word || w.word || '').trim();
      if (!word) continue;
      const ws = Number(w.start) || 0;
      const we = Number(w.end) || ws;
      if (cur && cur.speaker === spk && (ws - cur.end) <= 1.2) {
        cur.end = Math.max(cur.end, we);
        cur.words.push(word);
      } else {
        if (cur) segments.push({ start: cur.start, end: cur.end, speaker: cur.speaker, overlap: false, text: cur.words.join(' ') });
        cur = { start: ws, end: we, speaker: spk, words: [word] };
      }
    }
    if (cur) segments.push({ start: cur.start, end: cur.end, speaker: cur.speaker, overlap: false, text: cur.words.join(' ') });
  } else if (text) {
    segments.push({ start: 0, end: Math.max(0.5, totalSecs), speaker: 'speaker_0', overlap: false, text });
  }

  return {
    text,
    segments,
    speakers: normalizeSpeakerStatsFromSegments(segments),
    language: (results.channels && results.channels[0] && results.channels[0].detected_language) || null,
  };
}

function parseOpenAiTranscriptionResponse(data, totalSecs = 0) {
  if (typeof data === 'string') {
    const text = data.trim();
    return { text, segments: [], speakers: [], language: null };
  }
  const text = String((data && data.text) || '').trim();
  const rawSegs = Array.isArray(data && data.segments) ? data.segments
    : (Array.isArray(data && data.utterances) ? data.utterances : []);
  const segments = [];
  const speakerMap = new Map();
  const mapSpeaker = raw => {
    if (raw == null || raw === '') return 'speaker_0';
    const key = String(raw).trim();
    if (/^speaker_\d+$/.test(key)) return key;
    if (!speakerMap.has(key)) speakerMap.set(key, `speaker_${speakerMap.size}`);
    return speakerMap.get(key);
  };
  for (const s of rawSegs) {
    const segText = String(s.text || s.transcript || '').trim();
    if (!segText) continue;
    segments.push({
      start: Math.max(0, Number(s.start) || 0),
      end: Math.max(Number(s.start) || 0, Number(s.end) || totalSecs),
      speaker: mapSpeaker(s.speaker != null ? s.speaker : s.speaker_label),
      overlap: false,
      text: segText,
    });
  }
  const hasExplicitSpeakers = rawSegs.some(s => s && (s.speaker != null || s.speaker_label != null));
  return {
    text: text || segments.map(s => s.text).join(' ').trim(),
    segments,
    speakers: segments.length ? normalizeSpeakerStatsFromSegments(segments) : [],
    hasExplicitSpeakers,
    language: (data && data.language) || null,
  };
}

function buildDeepgramStreamUrl(cfg, { interim = true, diarize = false } = {}) {
  const base = cleanUrl((cfg && (cfg.baseUrl || cfg.url)) || 'https://api.deepgram.com');
  const wsBase = base.replace(/^https:\/\//i, 'wss://').replace(/^http:\/\//i, 'ws://');
  const qs = new URLSearchParams({
    model: (cfg && cfg.model) || 'nova-3',
    encoding: 'linear16',
    sample_rate: '16000',
    channels: '1',
    smart_format: 'true',
    punctuate: 'true',
    interim_results: interim ? 'true' : 'false',
  });
  if (diarize) qs.set('diarize', 'true');
  if (cfg && cfg.language) qs.set('language', cfg.language);
  return `${wsBase}/v1/listen?${qs.toString()}`;
}

function formatHttpError(label, status, bodyText, secretValues = []) {
  let detail = '';
  try {
    const j = JSON.parse(bodyText);
    detail = (j && ((j.error && (j.error.message || j.error)) || j.err_msg || j.detail && (j.detail.message || j.detail) || j.message)) || '';
  } catch {}
  detail = scrubSecretText(String(detail || bodyText || '').replace(/\s+/g, ' ').trim().slice(0, 220), secretValues);
  if (status === 401) return `${label} rejected credentials (HTTP 401${detail ? ': ' + detail : ' — check API key'})`;
  if (status === 403) return `${label} refused access (HTTP 403${detail ? ': ' + detail : ''})`;
  if (status === 429) return `${label} rate-limited (HTTP 429${detail ? ': ' + detail : ''})`;
  return `${label} answered HTTP ${status}${detail ? ': ' + detail : ''}`;
}

// ---- Unified Async Provider Operations -------------------------------------

/**
 * Transcribe 16 kHz mono s16le PCM through the configured STT provider.
 * Returns { text, segments, speakers, language, provider, model }.
 */
async function transcribeAudio(cfg, pcm, {
  sampleRate = 16000,
  diarize = false,
  language = '',
  timeoutMs = 90000,
  fetchImpl = fetch,
} = {}) {
  if (!cfg || !cfg.configured || cfg.provider === 'none') {
    const err = new Error((cfg && cfg.reason) || 'Speech-to-text is not configured.');
    err.code = 'VOICE_NOT_SET_UP';
    throw err;
  }
  const buf = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm || []);
  const totalSecs = buf.length / (sampleRate * 2);
  const lang = cleanToken(language || cfg.language || '', 24);
  const doFetch = (u, o) => safeProviderFetch(fetchImpl, u, o);
  const secrets = cfg.apiKey ? [cfg.apiKey] : [];

  if (cfg.provider === 'local-parakeet') {
    const res = await doFetch(trimSlash(cfg.url) + '/transcribe', {
      method: 'POST',
      headers: { 'Content-Type': `audio/L16;rate=${sampleRate};channels=1` },
      body: buf,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const raw = await res.text();
    if (!res.ok) throw new Error(formatHttpError('Parakeet STT', res.status, raw, secrets));
    let text = raw.trim();
    const ct = String(res.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('json')) {
      try { const j = JSON.parse(raw); if (j && typeof j.text === 'string') text = j.text.trim(); } catch {}
    }
    return { text, segments: [], speakers: [], language: null, provider: 'local-parakeet', model: cfg.model || 'parakeet-tdt-0.6b-v3' };
  }

  if (cfg.provider === 'deepgram') {
    const base = trimSlash(cfg.baseUrl || 'https://api.deepgram.com');
    const qs = new URLSearchParams({
      model: cfg.model || 'nova-3',
      smart_format: 'true',
      punctuate: 'true',
      utterances: 'true',
      diarize: diarize ? 'true' : 'false',
      encoding: 'linear16',
      sample_rate: String(sampleRate),
      channels: '1',
    });
    if (lang) qs.set('language', lang);
    const res = await doFetch(`${base}/v1/listen?${qs.toString()}`, {
      method: 'POST',
      headers: {
        Authorization: 'Token ' + cfg.apiKey,
        'Content-Type': 'audio/l16',
      },
      body: buf,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const raw = await res.text();
    if (!res.ok) throw new Error(formatHttpError('Deepgram STT', res.status, raw, secrets));
    const json = JSON.parse(raw);
    const parsed = parseDeepgramResponse(json, totalSecs);
    return { ...parsed, provider: 'deepgram', model: cfg.model || 'nova-3' };
  }

  if (cfg.provider === 'openai' || cfg.provider === 'openai-compatible') {
    const base = trimSlash(cfg.baseUrl);
    const endpoint = /\/audio\/transcriptions$/i.test(base) ? base : `${base}/audio/transcriptions`;
    const model = cfg.model || (cfg.provider === 'openai' ? 'gpt-4o-mini-transcribe' : 'whisper-1');
    const wav = pcmToWav(buf, sampleRate, 1);
    let responseFormat = 'json';
    if (diarize) {
      responseFormat = /diarize/i.test(model) ? 'diarized_json' : 'verbose_json';
    }
    const { contentType, body } = buildMultipartFormData(
      {
        model,
        response_format: responseFormat,
        ...(lang ? { language: lang } : {}),
      },
      [{ name: 'file', filename: 'audio.wav', contentType: 'audio/wav', data: wav }],
    );
    const headers = { 'Content-Type': contentType };
    if (cfg.apiKey) headers.Authorization = 'Bearer ' + cfg.apiKey;
    const res = await doFetch(endpoint, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const raw = await res.text();
    if (!res.ok) throw new Error(formatHttpError(cfg.label || 'OpenAI STT', res.status, raw, secrets));
    let data = raw;
    try { data = JSON.parse(raw); } catch {}
    const parsed = parseOpenAiTranscriptionResponse(data, totalSecs);
    return { ...parsed, provider: cfg.provider, model };
  }

  throw new Error('Unsupported STT provider: ' + cfg.provider);
}

/**
 * Diarize 16 kHz mono s16le PCM.
 * - `local-speaker`: posts PCM to Sortformer + TitaNet `/diarize`.
 * - `provider-native`: runs diarizing STT (`deepgram` or OpenAI diarize) and
 *   returns segments (carrying `.text`) + speakers.
 * - `none`: returns null so caller uses clean dual-track Me/Remote separation.
 */
async function diarizeAudio(cfg, pcm, {
  sttConfig = null,
  sampleRate = 16000,
  timeoutMs = 10 * 60 * 1000,
  fetchImpl = fetch,
} = {}) {
  if (!cfg || !cfg.configured || cfg.provider === 'none') return null;
  const buf = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm || []);
  const secs = buf.length / (sampleRate * 2);

  if (cfg.provider === 'local-speaker') {
    const res = await safeProviderFetch(fetchImpl, trimSlash(cfg.url) + '/diarize', {
      method: 'POST',
      headers: { 'Content-Type': `audio/L16;rate=${sampleRate};channels=1` },
      body: buf,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const raw = await res.text();
    if (!res.ok) throw new Error(formatHttpError('Speaker diarization', res.status, raw));
    return JSON.parse(raw);
  }

  if (cfg.provider === 'provider-native') {
    if (!sttSupportsNativeDiarization(sttConfig)) return null;
    const t0 = Date.now();
    const tr = await transcribeAudio(sttConfig, buf, { sampleRate, diarize: true, timeoutMs, fetchImpl });
    const segments = tr.segments && tr.segments.length
      ? tr.segments
      : (tr.text ? [{ start: 0, end: Math.max(0.5, secs), speaker: 'speaker_0', overlap: false, text: tr.text }] : []);
    const speakers = tr.speakers && tr.speakers.length
      ? tr.speakers
      : normalizeSpeakerStatsFromSegments(segments);
    return {
      secs: Math.round(secs * 100) / 100,
      method: `provider-native:${tr.provider}`,
      ms: Date.now() - t0,
      segments,
      speakers,
      text: tr.text,
      hasProviderText: true,
      model: `${tr.provider}/${tr.model}`,
    };
  }

  return null;
}

/**
 * Extract 192-d speaker embedding when local TitaNet service is active.
 */
async function embedVoice(cfg, pcm, { sampleRate = 16000, timeoutMs = 20000, fetchImpl = fetch } = {}) {
  if (!cfg || !cfg.configured || cfg.provider !== 'local-speaker') return null;
  const buf = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm || []);
  const res = await safeProviderFetch(fetchImpl, trimSlash(cfg.url) + '/embed', {
    method: 'POST',
    headers: { 'Content-Type': `audio/L16;rate=${sampleRate};channels=1` },
    body: buf,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const raw = await res.text();
  if (!res.ok) throw new Error(formatHttpError('Speaker embed', res.status, raw));
  const j = JSON.parse(raw);
  return j && Array.isArray(j.embedding) ? j.embedding : null;
}

/**
 * Synthesize one speech segment to raw 16-bit signed LE mono PCM.
 * Returns { pcm: Buffer, sampleRate: number, provider, model, voice }.
 */
async function synthesizeSpeechChunk(cfg, text, {
  voice = '',
  speed = 1.0,
  timeoutMs = 180000,
  fetchImpl = fetch,
} = {}) {
  if (!cfg || !cfg.configured || cfg.provider === 'none') {
    const err = new Error((cfg && cfg.reason) || 'Read-aloud is not configured.');
    err.code = 'VOICE_NOT_SET_UP';
    throw err;
  }
  const spoken = String(text || '').trim();
  if (!spoken) return { pcm: Buffer.alloc(0), sampleRate: 24000, provider: cfg.provider, model: cfg.model || '', voice: '' };
  const chosenVoice = cleanToken(voice || cfg.voice || '', 120);
  const clampedSpeed = Math.max(0.5, Math.min(2.0, Number(speed) || 1.0));

  const doFetch = (u, o) => safeProviderFetch(fetchImpl, u, o);
  const secrets = cfg.apiKey ? [cfg.apiKey] : [];

  if (cfg.provider === 'local-kokoro') {
    const res = await doFetch(trimSlash(cfg.url) + '/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: spoken, ...(chosenVoice ? { voice: chosenVoice } : {}), speed: clampedSpeed }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const rawBuf = Buffer.from(await res.arrayBuffer());
    if (!res.ok || !rawBuf.length) {
      throw new Error(formatHttpError('Kokoro TTS', res.status, rawBuf.toString('utf8'), secrets));
    }
    const headerRate = Number(res.headers.get('x-sample-rate') || 24000);
    const decoded = decodePcmOrWav(rawBuf, headerRate);
    return { pcm: decoded.pcm, sampleRate: decoded.sampleRate, provider: 'local-kokoro', model: 'kokoro', voice: chosenVoice };
  }

  if (cfg.provider === 'openai' || cfg.provider === 'openai-compatible') {
    const base = trimSlash(cfg.baseUrl);
    const endpoint = /\/audio\/speech$/i.test(base) ? base : `${base}/audio/speech`;
    const model = cfg.model || (cfg.provider === 'openai' ? 'gpt-4o-mini-tts' : 'tts-1');
    const v = chosenVoice || 'alloy';
    const headers = { 'Content-Type': 'application/json' };
    if (cfg.apiKey) headers.Authorization = 'Bearer ' + cfg.apiKey;
    const res = await doFetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model,
        input: spoken,
        voice: v,
        speed: clampedSpeed,
        response_format: 'pcm',
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const rawBuf = Buffer.from(await res.arrayBuffer());
    if (!res.ok || !rawBuf.length) {
      throw new Error(formatHttpError(cfg.label || 'OpenAI TTS', res.status, rawBuf.toString('utf8'), secrets));
    }
    const headerRate = Number(res.headers.get('x-sample-rate') || 24000);
    const decoded = decodePcmOrWav(rawBuf, headerRate);
    return { pcm: decoded.pcm, sampleRate: decoded.sampleRate, provider: cfg.provider, model, voice: v };
  }

  if (cfg.provider === 'elevenlabs') {
    const base = trimSlash(cfg.baseUrl || 'https://api.elevenlabs.io');
    const voiceId = chosenVoice || '21m00Tcm4TlvDq8ikWAM';
    const modelId = cfg.model || 'eleven_flash_v2_5';
    const endpoint = `${base}/v1/text-to-speech/${encodeURIComponent(voiceId)}?output_format=pcm_24000`;
    const res = await doFetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'xi-api-key': cfg.apiKey,
      },
      body: JSON.stringify({
        text: spoken,
        model_id: modelId,
        voice_settings: {
          stability: 0.5,
          similarity_boost: 0.75,
          speed: Math.max(0.7, Math.min(1.2, clampedSpeed)),
        },
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const rawBuf = Buffer.from(await res.arrayBuffer());
    if (!res.ok || !rawBuf.length) {
      throw new Error(formatHttpError('ElevenLabs TTS', res.status, rawBuf.toString('utf8'), secrets));
    }
    const decoded = decodePcmOrWav(rawBuf, 24000);
    return { pcm: decoded.pcm, sampleRate: decoded.sampleRate, provider: 'elevenlabs', model: modelId, voice: voiceId };
  }

  throw new Error('Unsupported TTS provider: ' + cfg.provider);
}

/**
 * Embed one or more texts via OpenAI or OpenAI-compatible `/embeddings`.
 * Returns { vectors: Float32Array[], dim: number, provider, model }.
 */
async function embedTexts(cfg, texts, { timeoutMs = 60000, fetchImpl = fetch } = {}) {
  if (!cfg || !cfg.configured || (cfg.provider !== 'openai-embeddings' && cfg.provider !== 'openai-compatible')) {
    throw new Error((cfg && cfg.reason) || 'Dense embedding provider is not configured.');
  }
  const list = Array.isArray(texts) ? texts.map(t => String(t || '').slice(0, 8000)) : [];
  if (!list.length) return { vectors: [], dim: 0, provider: cfg.provider, model: cfg.model || '' };
  const base = trimSlash(cfg.baseUrl);
  const endpoint = /\/embeddings$/i.test(base) ? base : `${base}/embeddings`;
  const model = cfg.model || 'text-embedding-3-small';
  const payload = { model, input: list };
  if (cfg.dimensions && Number(cfg.dimensions) > 0) payload.dimensions = Math.round(Number(cfg.dimensions));
  const headers = { 'Content-Type': 'application/json' };
  if (cfg.apiKey) headers.Authorization = 'Bearer ' + cfg.apiKey;

  const res = await safeProviderFetch(fetchImpl, endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const raw = await res.text();
  if (!res.ok) throw new Error(formatHttpError(cfg.label || 'Embeddings API', res.status, raw, cfg.apiKey ? [cfg.apiKey] : []));
  const json = JSON.parse(raw);
  const rows = Array.isArray(json && json.data) ? [...json.data].sort((a, b) => (a.index || 0) - (b.index || 0)) : [];
  if (rows.length !== list.length) {
    throw new Error(`Embeddings API returned ${rows.length} vectors for ${list.length} inputs.`);
  }
  const vectors = rows.map(r => {
    const arr = Array.isArray(r.embedding) ? r.embedding : [];
    const vec = new Float32Array(arr.length);
    let normSq = 0;
    for (let i = 0; i < arr.length; i++) {
      const v = Number(arr[i]) || 0;
      vec[i] = v;
      normSq += v * v;
    }
    const norm = Math.sqrt(normSq);
    if (norm > 1e-12) {
      for (let i = 0; i < vec.length; i++) vec[i] /= norm;
    }
    return vec;
  });
  const dim = vectors[0] ? vectors[0].length : 0;
  return { vectors, dim, provider: cfg.provider, model: (json && json.model) || model };
}

// ---- Unified Live Connectivity & Health Probe ------------------------------

async function probeService(kind, cfg, { timeoutMs = 8000, fetchImpl = fetch } = {}) {
  const t0 = Date.now();
  const ms = () => Date.now() - t0;

  if (!cfg || cfg.provider === 'none') {
    return {
      ok: true,
      status: 'off',
      kind,
      provider: 'none',
      latencyMs: 0,
      message: 'Service is off.',
    };
  }

  if (cfg.provider === 'provider-native') {
    return {
      ok: !!cfg.configured,
      status: cfg.configured ? 'ok' : 'warn',
      kind,
      provider: 'provider-native',
      latencyMs: 0,
      model: cfg.model || '',
      message: cfg.configured
        ? `Using native speaker labels from ${cfg.pairedSttProvider || 'configured STT'}.`
        : (cfg.reason || 'Select Deepgram or a diarizing OpenAI STT provider to enable native diarization.'),
    };
  }

  if (!cfg.configured) {
    return {
      ok: false,
      status: 'warn',
      kind,
      provider: cfg.provider,
      latencyMs: 0,
      message: cfg.reason || 'Incomplete configuration.',
    };
  }

  const doFetch = (u, o) => safeProviderFetch(fetchImpl, u, o);
  const secrets = cfg.apiKey ? [cfg.apiKey] : [];

  try {
    if (cfg.provider === 'local-parakeet') {
      const base = trimSlash(cfg.url);
      let res = await doFetch(base + '/health', { method: 'GET', signal: AbortSignal.timeout(timeoutMs) });
      if (res.ok) {
        const raw = await res.text();
        let info = null;
        try { info = JSON.parse(raw); } catch {}
        return {
          ok: true,
          status: 'ok',
          kind,
          provider: cfg.provider,
          latencyMs: ms(),
          model: (info && info.model) || 'parakeet',
          message: `Reachable (${ms()} ms)${info && info.model ? ' · ' + info.model : ''}`,
          detail: info,
        };
      }
      // Older Parakeet bridges may not expose /health; verify HTTP endpoint responds rather than refusing connection.
      res = await doFetch(base + '/transcribe', { method: 'OPTIONS', signal: AbortSignal.timeout(timeoutMs) });
      return {
        ok: true,
        status: 'ok',
        kind,
        provider: cfg.provider,
        latencyMs: ms(),
        model: 'parakeet',
        message: `Reachable (${ms()} ms · HTTP ${res.status})`,
      };
    }

    if (cfg.provider === 'local-speaker') {
      const res = await doFetch(trimSlash(cfg.url) + '/health', { method: 'GET', signal: AbortSignal.timeout(timeoutMs) });
      const raw = await res.text();
      if (!res.ok) throw new Error(formatHttpError('Speaker service', res.status, raw, secrets));
      const info = JSON.parse(raw);
      return {
        ok: true,
        status: 'ok',
        kind,
        provider: cfg.provider,
        latencyMs: ms(),
        model: [info.model, info.diarizer].filter(Boolean).join(' + ') || 'speaker',
        message: `Reachable (${ms()} ms) · ${info.model || 'TitaNet'}${info.diarizer ? ' + ' + info.diarizer : ''}${info.device ? ' on ' + info.device : ''}`,
        detail: info,
      };
    }

    if (cfg.provider === 'local-kokoro') {
      const base = trimSlash(cfg.url);
      let res = await doFetch(base + '/health', { method: 'GET', signal: AbortSignal.timeout(timeoutMs) });
      if (res.ok) {
        let info = null;
        try { info = await res.json(); } catch {}
        return {
          ok: true,
          status: 'ok',
          kind,
          provider: cfg.provider,
          latencyMs: ms(),
          model: (info && info.model) || 'kokoro',
          message: `Reachable (${ms()} ms)${cfg.voice ? ' · voice ' + cfg.voice : ''}`,
          detail: info,
        };
      }
      // Some Kokoro HTTP servers only implement POST /tts and return 405 on GET /tts
      res = await doFetch(base + '/tts', { method: 'GET', signal: AbortSignal.timeout(timeoutMs) });
      if (res.status < 500) {
        return {
          ok: true,
          status: 'ok',
          kind,
          provider: cfg.provider,
          latencyMs: ms(),
          model: 'kokoro',
          message: `Reachable (${ms()} ms · HTTP ${res.status})`,
        };
      }
      throw new Error(formatHttpError('Kokoro TTS', res.status, await res.text(), secrets));
    }

    if (cfg.provider === 'local-colbert') {
      const res = await doFetch(trimSlash(cfg.url) + '/health', { method: 'GET', signal: AbortSignal.timeout(timeoutMs) });
      const raw = await res.text();
      if (!res.ok) throw new Error(formatHttpError('ColBERT semantic service', res.status, raw, secrets));
      const info = JSON.parse(raw);
      return {
        ok: true,
        status: 'ok',
        kind,
        provider: cfg.provider,
        latencyMs: ms(),
        model: info.model || 'colbert',
        message: `Reachable (${ms()} ms) · ${String(info.model || 'ColBERT').split(/[\\/]/).pop()} on ${info.device || 'gpu'} · ${info.units ?? 0} units`,
        detail: info,
      };
    }

    if (cfg.provider === 'deepgram') {
      const base = trimSlash(cfg.baseUrl || 'https://api.deepgram.com');
      const res = await doFetch(base + '/v1/projects', {
        method: 'GET',
        headers: { Authorization: 'Token ' + cfg.apiKey },
        signal: AbortSignal.timeout(timeoutMs),
      });
      const raw = await res.text();
      if (!res.ok) throw new Error(formatHttpError('Deepgram', res.status, raw, secrets));
      let info = null;
      try { info = JSON.parse(raw); } catch {}
      const nProj = info && Array.isArray(info.projects) ? info.projects.length : null;
      return {
        ok: true,
        status: 'ok',
        kind,
        provider: 'deepgram',
        latencyMs: ms(),
        model: cfg.model || 'nova-3',
        message: `Authenticated (${ms()} ms) · model ${cfg.model || 'nova-3'}${nProj != null ? ` · ${nProj} project(s)` : ''}`,
      };
    }

    if (cfg.provider === 'elevenlabs') {
      const base = trimSlash(cfg.baseUrl || 'https://api.elevenlabs.io');
      const res = await doFetch(base + '/v1/user', {
        method: 'GET',
        headers: { 'xi-api-key': cfg.apiKey },
        signal: AbortSignal.timeout(timeoutMs),
      });
      const raw = await res.text();
      if (!res.ok) throw new Error(formatHttpError('ElevenLabs', res.status, raw, secrets));
      let info = null;
      try { info = JSON.parse(raw); } catch {}
      const tier = info && info.subscription && info.subscription.tier;
      return {
        ok: true,
        status: 'ok',
        kind,
        provider: 'elevenlabs',
        latencyMs: ms(),
        model: cfg.model || 'eleven_flash_v2_5',
        message: `Authenticated (${ms()} ms)${tier ? ' · tier ' + tier : ''} · voice ${cfg.voice || 'default'}`,
      };
    }

    if (cfg.provider === 'openai' || cfg.provider === 'openai-embeddings' || cfg.provider === 'openai-compatible') {
      const base = trimSlash(cfg.baseUrl);
      const headers = {};
      if (cfg.apiKey) headers.Authorization = 'Bearer ' + cfg.apiKey;
      // For semantic embeddings on OpenAI-compatible servers that don't expose /models,
      // test /models first and fall back to /health or a tiny 1-token /embeddings probe.
      const modelsUrl = base.replace(/\/(audio\/transcriptions|audio\/speech|embeddings)$/i, '') + '/models';
      const res = await doFetch(modelsUrl, { method: 'GET', headers, signal: AbortSignal.timeout(timeoutMs) });
      const raw = await res.text();
      if (res.ok) {
        let count = null;
        try { const j = JSON.parse(raw); if (j && Array.isArray(j.data)) count = j.data.length; } catch {}
        return {
          ok: true,
          status: 'ok',
          kind,
          provider: cfg.provider,
          latencyMs: ms(),
          model: cfg.model || '',
          message: `Reachable (${ms()} ms) · model ${cfg.model || 'default'}${count != null ? ` · ${count} models available` : ''}`,
        };
      }
      if (res.status === 401 || res.status === 403) {
        throw new Error(formatHttpError(cfg.label || 'API', res.status, raw, secrets));
      }
      if (cfg.provider === 'openai-compatible' && kind === 'semantic') {
        const emb = await embedTexts(cfg, ['ping'], { timeoutMs, fetchImpl });
        return {
          ok: true,
          status: 'ok',
          kind,
          provider: cfg.provider,
          latencyMs: ms(),
          model: emb.model,
          message: `Reachable (${ms()} ms) · ${emb.model} (${emb.dim} dims)`,
        };
      }
      if (cfg.provider === 'openai-compatible') {
        const healthUrl = base.replace(/\/v1$/i, '') + '/health';
        const hres = await doFetch(healthUrl, { method: 'GET', headers, signal: AbortSignal.timeout(timeoutMs) });
        if (hres.ok) {
          return {
            ok: true,
            status: 'ok',
            kind,
            provider: cfg.provider,
            latencyMs: ms(),
            model: cfg.model || '',
            message: `Reachable via /health (${ms()} ms) · model ${cfg.model || 'default'}`,
          };
        }
      }
      throw new Error(formatHttpError(cfg.label || 'API', res.status, raw, secrets));
    }

    return { ok: false, status: 'error', kind, provider: cfg.provider, latencyMs: ms(), message: 'Unknown provider: ' + cfg.provider };
  } catch (e) {
    const timedOut = e && (e.name === 'TimeoutError' || /timeout|aborted/i.test(String(e.message || '')));
    const cause = e && e.cause && e.cause.code ? ` (${e.cause.code})` : '';
    const safeMsg = scrubSecretText((e && e.message) || 'Connection failed', secrets);
    return {
      ok: false,
      status: 'error',
      kind,
      provider: cfg.provider,
      latencyMs: ms(),
      message: timedOut ? `Timed out after ${timeoutMs} ms` : `${safeMsg}${cause}`,
    };
  }
}

module.exports = {
  SERVICE_KINDS,
  PROVIDER_CATALOG,
  DEFAULT_AI_SERVICES,
  providerMeta,
  isValidProvider,
  isBlockedMetadataHost,
  validateServiceUrl,
  scrubSecretText,
  normalizeAiServices,
  maskSecret,
  resolveServiceConfig,
  publicResolvedConfig,
  sttSupportsNativeDiarization,
  pcmToWav,
  decodePcmOrWav,
  buildMultipartFormData,
  parseDeepgramResponse,
  parseOpenAiTranscriptionResponse,
  buildDeepgramStreamUrl,
  transcribeAudio,
  diarizeAudio,
  embedVoice,
  synthesizeSpeechChunk,
  embedTexts,
  probeService,
};
