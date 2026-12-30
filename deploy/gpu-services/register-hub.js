#!/usr/bin/env node
'use strict';
// deploy/gpu-services/register-hub.js — probe a Chattering self-hosted GPU
// services stack and optionally register all healthy endpoints on a Chattering
// Hub in one command (Day-1 Cloud APIs -> Day-30 Self-Hosted GPU cutover).
//
// Usage:
//   node deploy/gpu-services/register-hub.js --host 100.86.49.54 --check-only
//   node deploy/gpu-services/register-hub.js --host 100.86.49.54 --hub http://127.0.0.1:7433 --token "$CHATTERING_TOKEN"

const path = require('path');
const providers = require(path.join(__dirname, '..', '..', 'ai-service-providers.js'));

function parseArgs(argv) {
  const opts = {
    host: '127.0.0.1',
    scheme: 'http',
    speechUrl: '',
    speakerUrl: '',
    ttsUrl: '',
    semanticUrl: '',
    ttsVoice: '',
    semanticNs: '',
    hub: '',
    token: process.env.CHATTERING_TOKEN || '',
    checkOnly: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i] || '';
    if (a === '--host') opts.host = next();
    else if (a === '--scheme') opts.scheme = next();
    else if (a === '--speech-url') opts.speechUrl = next();
    else if (a === '--speaker-url') opts.speakerUrl = next();
    else if (a === '--tts-url') opts.ttsUrl = next();
    else if (a === '--semantic-url') opts.semanticUrl = next();
    else if (a === '--tts-voice') opts.ttsVoice = next();
    else if (a === '--semantic-ns') opts.semanticNs = next();
    else if (a === '--hub') opts.hub = next().replace(/\/+$/, '');
    else if (a === '--token') opts.token = next();
    else if (a === '--check-only') opts.checkOnly = true;
    else if (a === '--json') opts.json = true;
    else if (a === '-h' || a === '--help') opts.help = true;
  }
  const base = port => `${opts.scheme}://${opts.host}:${port}`;
  opts.targets = {
    stt: { provider: 'local-parakeet', url: (opts.speechUrl || base(process.env.PARAKEET_PORT || 8078)).replace(/\/+$/, '') },
    diarization: { provider: 'local-speaker', url: (opts.speakerUrl || base(process.env.SPEAKER_PORT || 8079)).replace(/\/+$/, '') },
    tts: { provider: 'local-kokoro', url: (opts.ttsUrl || base(process.env.KOKORO_PORT || 8880)).replace(/\/+$/, ''), voice: opts.ttsVoice },
    semantic: { provider: 'local-colbert', url: (opts.semanticUrl || base(process.env.SEMANTIC_PORT || 8090)).replace(/\/+$/, '') },
  };
  return opts;
}

const USAGE = `Chattering GPU Services Health Check & Hub Registration

Usage:
  node deploy/gpu-services/register-hub.js [options]

Options:
  --host <ip|hostname>     GPU host address (default: 127.0.0.1)
  --scheme <http|https>    URL scheme (default: http)
  --speech-url <url>       Override Parakeet STT URL (:8078)
  --speaker-url <url>      Override Sortformer/TitaNet URL (:8079)
  --tts-url <url>          Override Kokoro TTS URL (:8880)
  --semantic-url <url>     Override ColBERT Semantic URL (:8090)
  --tts-voice <voice>      Optional Kokoro voice name (e.g. bm_george)
  --semantic-ns <ns>       Optional ColBERT namespace
  --hub <url>              Chattering Hub URL to register healthy services on
  --token <token>          Chattering Hub admin/install Bearer token
  --check-only             Probe services only; do not modify Hub settings
  --json                   Output JSON report`;

async function probeStack(targets) {
  const results = {};
  for (const kind of providers.SERVICE_KINDS) {
    const t = targets[kind];
    const cfg = {
      kind,
      provider: t.provider,
      configured: !!t.url,
      url: t.url,
      baseUrl: t.url,
      voice: t.voice || '',
    };
    results[kind] = {
      url: t.url,
      provider: t.provider,
      probe: await providers.probeService(kind, cfg, { timeoutMs: 5000 }),
    };
  }
  return results;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(USAGE);
    return;
  }

  const results = await probeStack(opts.targets);
  const healthyKinds = providers.SERVICE_KINDS.filter(k => results[k].probe.ok);

  if (!opts.json) {
    console.log(`Chattering GPU Stack Probe (${opts.host})\n`);
    for (const kind of providers.SERVICE_KINDS) {
      const r = results[kind];
      const mark = r.probe.ok ? '✓' : '✗';
      console.log(`  [${mark}] ${kind.padEnd(11)} ${r.url.padEnd(32)} ${r.probe.message}`);
    }
  }

  let registered = null;
  if (!opts.checkOnly && opts.hub) {
    if (!healthyKinds.length) {
      throw new Error('No healthy GPU services found to register on Hub.');
    }
    const servicesPatch = {};
    for (const kind of healthyKinds) {
      const t = opts.targets[kind];
      servicesPatch[kind] = {
        provider: t.provider,
        url: t.url,
        ...(t.voice ? { voice: t.voice } : {}),
      };
    }
    const payload = {
      services: servicesPatch,
      ...(opts.semanticNs ? { semanticNs: opts.semanticNs } : {}),
    };
    const res = await fetch(`${opts.hub}/api/ai-services`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        ...(opts.token ? { Authorization: 'Bearer ' + opts.token } : {}),
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch {}
    if (!res.ok) {
      throw new Error(`Hub registration failed (HTTP ${res.status}): ${(data && data.error) || text.slice(0, 200)}`);
    }
    registered = { hub: opts.hub, kinds: healthyKinds };
    if (!opts.json) {
      console.log(`\nRegistered ${healthyKinds.join(', ')} on ${opts.hub} via PUT /api/ai-services.`);
    }
  }

  if (opts.json) {
    console.log(JSON.stringify({ host: opts.host, results, healthyKinds, registered }, null, 2));
  }

  if (healthyKinds.length === 0) process.exitCode = 1;
}

if (require.main === module) {
  main().catch(e => {
    console.error('register-hub:', e.message);
    process.exit(1);
  });
}

module.exports = { parseArgs, probeStack };
