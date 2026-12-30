'use strict';
// meetings-store.js — the files of a person's meetings & voice clusters (design/117).
//
// Runs as the library's owner, always: the hub reaches it only through an actor
// (person-ops.js 'meetings'), in its own process for the owner and in a person's
// host process for someone on their own account, so Linux decides what it may
// touch (design/106).
//
// Layout under `<root>` (e.g. ~/notes/chattering/meetings):
//   voices.json                         (0600: Voice Directory with 192-d prints)
//   voice-samples/<voiceId>.ogg|.wav    (4–6 s clean voice sample clips)
//   <meetingId>/
//     meeting.json                      (metadata, speakers, projects, audio info)
//     raw-notes.md                      (human-written bullets — never overwritten by AI)
//     enhanced.md                       (AI-enhanced Markdown with provenance)
//     enhanced.json                     (structured human-vs-AI items for UI)
//     transcript.jsonl                  (one JSON turn per line)
//     notes/                            (optional handwritten .ink.svg / .md notes)
//     audio/
//       mic.ogg | mic.wav               (compressed microphone track)
//       system.ogg | system.wav         (compressed call/system track)
//       spool/mic.pcm, spool/system.pcm (live raw 16kHz s16le PCM while recording)

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
const M = require('./meetings.js');
const VC = require('./voice-clusters.js');

const { fail, clean, checkId, checkVoiceId, meetingDir, makeMeetingId, STATUSES, TRACKS, DEFAULT_RECIPE } = M;
const PLAYABLE_TRACKS = Object.freeze(['mic', 'system', 'mix']);

const RATE = 16000;
const BYTES_PER_SEC = RATE * 2;
const MAX_MEETINGS = 5000;
const MAX_RANGE_CHUNK = 2 * 1024 * 1024; // 2 MiB per ranged audio read over actor IPC
const TRASH = '.trash';
const VOICES_FILE = 'voices.json';
const SAMPLES_DIR = 'voice-samples';
const nowIso = () => new Date().toISOString();

const absRoot = root => {
  if (typeof root !== 'string' || !path.isAbsolute(root) || root.includes('\0')) throw fail('a meetings library must be an absolute folder');
  return path.resolve(root);
};

// ---- atomic I/O & serialization --------------------------------------------

async function writeAtomic(file, data, mode = null) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const tmp = path.join(path.dirname(file), '.' + path.basename(file) + '.' + process.pid + '-' + crypto.randomBytes(4).toString('hex'));
  await fsp.writeFile(tmp, data, mode ? { mode } : undefined);
  try { await fsp.rename(tmp, file); } catch (e) { await fsp.rm(tmp, { force: true }); throw e; }
}

async function readJson(file, fallback) {
  try { return JSON.parse(await fsp.readFile(file, 'utf8')); } catch { return fallback; }
}

async function readText(file, fallback = '') {
  try { return await fsp.readFile(file, 'utf8'); } catch { return fallback; }
}

const exists = p => fsp.stat(p).then(() => true, () => false);

const queues = new Map();
function serial(key, job) {
  const prev = queues.get(key) || Promise.resolve();
  const run = prev.then(job, job);
  const tail = run.catch(() => {});
  queues.set(key, tail);
  tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
  return run;
}

// ---- ffmpeg / WAV helpers --------------------------------------------------

let ffmpegChecked = null;
function hasFfmpeg() {
  if (ffmpegChecked !== null) return Promise.resolve(ffmpegChecked);
  return new Promise(resolve => {
    execFile('ffmpeg', ['-version'], { timeout: 3000, windowsHide: true }, err => {
      ffmpegChecked = !err;
      resolve(ffmpegChecked);
    });
  });
}

function runFfmpeg(args, { timeout = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile('ffmpeg', args, { timeout, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      if (err) return reject(new Error(String(stderr || err.message).trim().slice(-400)));
      resolve(stdout);
    });
  });
}

function pcmToWav(pcm) {
  const buf = Buffer.alloc(44 + pcm.length);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + pcm.length, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);        // PCM chunk size
  buf.writeUInt16LE(1, 20);         // PCM format
  buf.writeUInt16LE(1, 22);         // mono
  buf.writeUInt32LE(RATE, 24);      // 16000 Hz
  buf.writeUInt32LE(BYTES_PER_SEC, 28);
  buf.writeUInt16LE(2, 32);         // block align
  buf.writeUInt16LE(16, 34);        // bits per sample
  buf.write('data', 36);
  buf.writeUInt32LE(pcm.length, 40);
  pcm.copy(buf, 44);
  return buf;
}

function wavDataSpan(buf, totalSize = buf.length) {
  if (buf.length < 44 || buf.subarray(0, 4).toString('latin1') !== 'RIFF') return { offset: 0, length: totalSize };
  let pos = 12;
  while (pos + 8 <= buf.length) {
    const id = buf.subarray(pos, pos + 4).toString('latin1');
    const len = buf.readUInt32LE(pos + 4);
    pos += 8;
    if (id === 'data') return { offset: pos, length: Math.min(Math.max(0, totalSize - pos), len) };
    pos += len + (len & 1);
  }
  return { offset: 44, length: Math.max(0, totalSize - 44) };
}

function wavToPcm(wav) {
  const { offset, length } = wavDataSpan(wav);
  return wav.subarray(offset, offset + length);
}

// O(1)-memory streaming 20ms speech-level & noise-floor analyzer for 16kHz mono s16le PCM.
function recommendedSpeechGain({ activeDb, noiseDb, peakDb }) {
  if (!Number.isFinite(activeDb) || activeDb <= -60) return 1;
  const TARGET_DB = -18;
  const desired = TARGET_DB - activeDb;
  const noiseCap = Number.isFinite(noiseDb) ? Math.max(0, -42 - noiseDb) : 9.5;
  const peakCap = Number.isFinite(peakDb) ? Math.max(0, (-1.5 - peakDb) + 3) : 9.5;
  const boostDb = Math.max(-6, Math.min(9.5, desired, noiseCap, peakCap));
  return Math.round(Math.pow(10, boostDb / 20) * 100) / 100;
}

function createPcmLevelAnalyzer() {
  const FRAME_BYTES = 640; // 20ms @ 16kHz s16le
  const hist = new Uint32Array(97); // index 0 = -96 dBFS .. 96 = 0 dBFS
  let totalFrames = 0;
  let maxAmp = 0;
  let carry = Buffer.alloc(0);

  const stepFrame = (buf, off) => {
    let sumSq = 0;
    for (let i = 0; i < FRAME_BYTES; i += 2) {
      const s = buf.readInt16LE(off + i) / 32768;
      const a = Math.abs(s);
      if (a > maxAmp) maxAmp = a;
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / 320);
    const db = rms > 1e-5 ? 20 * Math.log10(rms) : -96;
    const bin = Math.max(0, Math.min(96, Math.round(db + 96)));
    hist[bin]++;
    totalFrames++;
  };

  return {
    push(chunk) {
      if (!chunk || !chunk.length) return;
      const data = carry.length ? Buffer.concat([carry, chunk]) : chunk;
      let off = 0;
      while (off + FRAME_BYTES <= data.length) {
        stepFrame(data, off);
        off += FRAME_BYTES;
      }
      carry = off < data.length ? Buffer.from(data.subarray(off)) : Buffer.alloc(0);
    },
    finish() {
      const peakDb = maxAmp > 1e-5 ? Math.round(20 * Math.log10(maxAmp) * 10) / 10 : -96;
      if (!totalFrames) return { activeDb: null, noiseDb: -96, peakDb, gain: 1 };
      const pct = p => {
        const target = Math.max(1, Math.ceil(totalFrames * p));
        let acc = 0;
        for (let b = 0; b <= 96; b++) {
          acc += hist[b];
          if (acc >= target) return b - 96;
        }
        return 0;
      };
      const noiseDb = pct(0.15);
      const p90Db = pct(0.90);
      const thrBin = Math.max(96 - 40, Math.min(96, Math.round((p90Db - 12) + 96)));
      let activeCount = 0;
      for (let b = thrBin; b <= 96; b++) activeCount += hist[b];
      let activeDb = null;
      if (activeCount >= 10) {
        const mid = Math.ceil(activeCount * 0.5);
        let acc = 0;
        for (let b = thrBin; b <= 96; b++) {
          acc += hist[b];
          if (acc >= mid) { activeDb = b - 96; break; }
        }
      }
      const gain = recommendedSpeechGain({ activeDb, noiseDb, peakDb });
      return { activeDb, noiseDb, peakDb, gain };
    },
  };
}

async function analyzePcmFile(pcmFile, { startOffset = 0, byteLength = null } = {}) {
  const analyzer = createPcmLevelAnalyzer();
  const fh = await fsp.open(pcmFile, 'r');
  try {
    const st = await fh.stat();
    const total = byteLength == null ? Math.max(0, st.size - startOffset) : Math.min(byteLength, Math.max(0, st.size - startOffset));
    const buf = Buffer.allocUnsafe(64000);
    let pos = startOffset;
    let remaining = total;
    while (remaining > 0) {
      const want = Math.min(buf.length, remaining);
      const { bytesRead } = await fh.read(buf, 0, want, pos);
      if (bytesRead <= 0) break;
      analyzer.push(buf.subarray(0, bytesRead));
      pos += bytesRead;
      remaining -= bytesRead;
    }
    return analyzer.finish();
  } finally {
    await fh.close();
  }
}

async function analyzeAudioFile(file) {
  if (file.endsWith('.pcm')) return analyzePcmFile(file);
  if (file.endsWith('.wav')) {
    const { offset, length } = await readWavHeaderInfo(file);
    return analyzePcmFile(file, { startOffset: offset, byteLength: length });
  }
  if (!(await hasFfmpeg())) return { activeDb: null, noiseDb: -96, peakDb: -96, gain: 1 };
  return new Promise(resolve => {
    const analyzer = createPcmLevelAnalyzer();
    const child = spawn('ffmpeg', [
      '-hide_banner', '-loglevel', 'error',
      '-i', file, '-f', 's16le', '-ar', String(RATE), '-ac', '1', '-',
    ], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    child.stdout.on('data', chunk => analyzer.push(chunk));
    child.on('error', () => resolve({ activeDb: null, noiseDb: -96, peakDb: -96, gain: 1 }));
    child.on('close', () => resolve(analyzer.finish()));
  });
}

function softLimitSample(x) {
  const ax = Math.abs(x);
  if (ax <= 0.85) return x;
  const excess = ax - 0.85;
  const limited = 0.85 + 0.13 * Math.tanh(excess / 0.13);
  return x < 0 ? -limited : limited;
}

async function readWavHeaderInfo(file) {
  const fh = await fsp.open(file, 'r');
  try {
    const st = await fh.stat();
    const head = Buffer.alloc(Math.min(256, st.size));
    const { bytesRead } = await fh.read(head, 0, head.length, 0);
    return wavDataSpan(head.subarray(0, bytesRead), st.size);
  } finally {
    await fh.close();
  }
}

async function mixWavFilesStreaming(sysFile, micFile, outWav, sysGain = 1, micGain = 1) {
  const [si, mi] = await Promise.all([readWavHeaderInfo(sysFile), readWavHeaderInfo(micFile)]);
  const totalBytes = Math.max(si.length, mi.length) & ~1;
  const tmpWav = outWav + '.' + process.pid + '-' + crypto.randomBytes(3).toString('hex') + '.tmp.wav';
  const [sfh, mfh, ofh] = await Promise.all([fsp.open(sysFile, 'r'), fsp.open(micFile, 'r'), fsp.open(tmpWav, 'w')]);
  try {
    const header = pcmToWav(Buffer.alloc(0));
    header.writeUInt32LE(36 + totalBytes, 4);
    header.writeUInt32LE(totalBytes, 40);
    await ofh.write(header, 0, 44, 0);
    const CHUNK = 65536;
    const sBuf = Buffer.allocUnsafe(CHUNK);
    const mBuf = Buffer.allocUnsafe(CHUNK);
    const oBuf = Buffer.allocUnsafe(CHUNK);
    let pos = 0;
    while (pos < totalBytes) {
      const nBytes = Math.min(CHUNK, totalBytes - pos);
      const sWant = Math.max(0, Math.min(nBytes, si.length - pos));
      const mWant = Math.max(0, Math.min(nBytes, mi.length - pos));
      const sr = sWant > 0 ? (await sfh.read(sBuf, 0, sWant, si.offset + pos)).bytesRead : 0;
      const mr = mWant > 0 ? (await mfh.read(mBuf, 0, mWant, mi.offset + pos)).bytesRead : 0;
      for (let i = 0; i < nBytes; i += 2) {
        const sv = i + 1 < sr ? (sBuf.readInt16LE(i) / 32768) * sysGain : 0;
        const mv = i + 1 < mr ? (mBuf.readInt16LE(i) / 32768) * micGain : 0;
        const mixed = softLimitSample(sv + mv);
        const q = Math.max(-32768, Math.min(32767, Math.round(mixed * 32767)));
        oBuf.writeInt16LE(q, i);
      }
      await ofh.write(oBuf, 0, nBytes, 44 + pos);
      pos += nBytes;
    }
  } catch (e) {
    await fsp.rm(tmpWav, { force: true }).catch(() => {});
    throw e;
  } finally {
    await Promise.all([sfh.close(), mfh.close(), ofh.close()]);
  }
  await fsp.rename(tmpWav, outWav);
  const ost = await fsp.stat(outWav);
  return { file: path.basename(outWav), format: 'wav', bytes: ost.size, secs: Math.round((totalBytes / BYTES_PER_SEC) * 10) / 10 };
}

async function encodePcmFile(pcmFile, outBase) {
  const st = await fsp.stat(pcmFile).catch(() => null);
  if (!st || st.size < 640) return null;
  const levels = await analyzePcmFile(pcmFile).catch(() => ({ activeDb: null, noiseDb: -96, peakDb: -96, gain: 1 }));
  const levelFields = {
    ...(levels.activeDb != null ? { activeDb: levels.activeDb } : {}),
    ...(Number.isFinite(levels.peakDb) && levels.peakDb > -96 ? { peakDb: levels.peakDb } : {}),
    gain: levels.gain || 1,
  };
  if (await hasFfmpeg()) {
    const outOgg = outBase + '.ogg';
    const tmpOgg = outOgg + '.' + process.pid + '.tmp.ogg';
    try {
      await runFfmpeg([
        '-hide_banner', '-loglevel', 'error', '-y',
        '-f', 's16le', '-ar', String(RATE), '-ac', '1', '-i', pcmFile,
        '-c:a', 'libopus', '-b:a', '32k', '-vbr', 'on', '-application', 'voip',
        tmpOgg,
      ]);
      await fsp.rename(tmpOgg, outOgg);
      const ost = await fsp.stat(outOgg);
      return { file: path.basename(outOgg), format: 'ogg-opus', bytes: ost.size, secs: Math.round((st.size / BYTES_PER_SEC) * 10) / 10, ...levelFields };
    } catch {
      await fsp.rm(tmpOgg, { force: true }).catch(() => {});
    }
  }
  const pcm = await fsp.readFile(pcmFile);
  const outWav = outBase + '.wav';
  const wav = pcmToWav(pcm);
  await writeAtomic(outWav, wav);
  return { file: path.basename(outWav), format: 'wav', bytes: wav.length, secs: Math.round((pcm.length / BYTES_PER_SEC) * 10) / 10, ...levelFields };
}

async function encodePcmBuffer(pcmBuf, outBase) {
  if (!pcmBuf || pcmBuf.length < 640) return null;
  await fsp.mkdir(path.dirname(outBase), { recursive: true });
  const tmpPcm = outBase + '.' + process.pid + '-' + crypto.randomBytes(3).toString('hex') + '.pcm';
  await fsp.writeFile(tmpPcm, pcmBuf);
  try {
    return await encodePcmFile(tmpPcm, outBase);
  } finally {
    await fsp.rm(tmpPcm, { force: true }).catch(() => {});
  }
}

async function decodeAudioToPcm(file) {
  if (file.endsWith('.pcm')) return fsp.readFile(file);
  if (file.endsWith('.wav')) return wavToPcm(await fsp.readFile(file));
  if (!(await hasFfmpeg())) throw fail('ffmpeg is needed to decode compressed audio', 500);
  const tmpPcm = file + '.' + process.pid + '-' + crypto.randomBytes(3).toString('hex') + '.pcm';
  try {
    await runFfmpeg([
      '-hide_banner', '-loglevel', 'error', '-y',
      '-i', file, '-f', 's16le', '-ar', String(RATE), '-ac', '1', tmpPcm,
    ]);
    return await fsp.readFile(tmpPcm);
  } finally {
    await fsp.rm(tmpPcm, { force: true }).catch(() => {});
  }
}

async function findTrackFile(dir, track) {
  const candidates = [
    path.join(dir, 'audio', 'spool', `${track}.pcm`),
    path.join(dir, 'audio', `${track}.ogg`),
    path.join(dir, 'audio', `${track}.wav`),
  ];
  for (const c of candidates) if (await exists(c)) return c;
  return null;
}

async function findPlayableTrackFile(dir, track) {
  const candidates = [
    { file: path.join(dir, 'audio', `${track}.ogg`), mime: 'audio/ogg' },
    { file: path.join(dir, 'audio', `${track}.wav`), mime: 'audio/wav' },
  ];
  for (const c of candidates) if (await exists(c.file)) return c;
  return null;
}

async function ensureMixAudio(dir, audioMeta = null, { forceRebuild = false } = {}) {
  const [sysFound, micFound] = await Promise.all([
    findPlayableTrackFile(dir, 'system'),
    findPlayableTrackFile(dir, 'mic'),
  ]);
  if (!sysFound && !micFound) return null;
  if (sysFound && !micFound) return { ...sysFound, track: 'system', meta: null };
  if (micFound && !sysFound) return { ...micFound, track: 'mic', meta: null };

  return serial(dir + ':audio:mix', async () => {
    const [sysStat, micStat] = await Promise.all([
      fsp.stat(sysFound.file).catch(() => null),
      fsp.stat(micFound.file).catch(() => null),
    ]);
    if (!sysStat || !micStat) {
      return sysStat ? { ...sysFound, track: 'system', meta: null } : (micStat ? { ...micFound, track: 'mic', meta: null } : null);
    }
    const newestSrcMs = Math.max(sysStat.mtimeMs, micStat.mtimeMs);
    if (!forceRebuild) {
      const existing = await findPlayableTrackFile(dir, 'mix');
      if (existing) {
        const mst = await fsp.stat(existing.file).catch(() => null);
        if (mst && mst.size > 0 && mst.mtimeMs >= newestSrcMs - 10) {
          return { ...existing, track: 'mix', meta: null };
        }
      }
    }

    const meta = audioMeta || (await readJson(path.join(dir, 'meeting.json'), null))?.audio || {};
    const sysGainRaw = Number(meta.system && meta.system.gain);
    const micGainRaw = Number(meta.mic && meta.mic.gain);
    const [sysLvl, micLvl] = await Promise.all([
      Number.isFinite(sysGainRaw) && sysGainRaw > 0 ? { gain: sysGainRaw } : analyzeAudioFile(sysFound.file).catch(() => ({ gain: 1 })),
      Number.isFinite(micGainRaw) && micGainRaw > 0 ? { gain: micGainRaw } : analyzeAudioFile(micFound.file).catch(() => ({ gain: 1 })),
    ]);
    const sysGain = Math.max(0.25, Math.min(3.5, Number(sysLvl.gain) || 1));
    const micGain = Math.max(0.25, Math.min(3.5, Number(micLvl.gain) || 1));
    const secs = Math.max(Number(meta.system && meta.system.secs) || 0, Number(meta.mic && meta.mic.secs) || 0);

    const outBase = path.join(dir, 'audio', 'mix');
    if (await hasFfmpeg()) {
      const outOgg = outBase + '.ogg';
      const tmpOgg = outOgg + '.' + process.pid + '-' + crypto.randomBytes(3).toString('hex') + '.tmp.ogg';
      // Subtle constant-power stereo separation (pan ±0.25: 0.831 / 0.556 = 3.5 dB ILD):
      // remote call gently right, user mic gently left — distinct on headphones/speakers,
      // >70% audible in a single earbud, and sums cleanly to balanced mono on phone speakers.
      const filter = `[0:a]volume=${sysGain.toFixed(3)},pan=stereo|c0=0.556*c0|c1=0.831*c0[s];[1:a]volume=${micGain.toFixed(3)},pan=stereo|c0=0.831*c0|c1=0.556*c0[m];[s][m]amix=inputs=2:duration=longest:dropout_transition=0:normalize=0,alimiter=limit=0.89:level=disabled:attack=5:release=50[out]`;
      try {
        await runFfmpeg([
          '-hide_banner', '-loglevel', 'error', '-y',
          '-i', sysFound.file, '-i', micFound.file,
          '-filter_complex', filter,
          '-map', '[out]',
          '-c:a', 'libopus', '-b:a', '48k', '-vbr', 'on', '-application', 'voip',
          tmpOgg,
        ]);
        await fsp.rename(tmpOgg, outOgg);
        await fsp.rm(outBase + '.wav', { force: true }).catch(() => {});
        const ost = await fsp.stat(outOgg);
        return {
          file: outOgg,
          mime: 'audio/ogg',
          track: 'mix',
          meta: { file: path.basename(outOgg), format: 'ogg-opus', bytes: ost.size, secs: Math.round(secs * 10) / 10, stereo: true },
        };
      } catch {
        await fsp.rm(tmpOgg, { force: true }).catch(() => {});
      }
    }

    if (sysFound.file.endsWith('.wav') && micFound.file.endsWith('.wav')) {
      const outWav = outBase + '.wav';
      const info = await mixWavFilesStreaming(sysFound.file, micFound.file, outWav, sysGain, micGain);
      await fsp.rm(outBase + '.ogg', { force: true }).catch(() => {});
      return { file: outWav, mime: 'audio/wav', track: 'mix', meta: info };
    }
    return { ...sysFound, track: 'system', meta: null };
  });
}

async function findSampleFile(root, voiceId) {
  checkVoiceId(voiceId);
  const base = path.join(root, SAMPLES_DIR, voiceId);
  for (const [ext, mime] of [['.ogg', 'audio/ogg'], ['.wav', 'audio/wav']]) {
    if (await exists(base + ext)) return { file: base + ext, mime };
  }
  return null;
}

async function readTranscriptLines(dir) {
  const text = await readText(path.join(dir, 'transcript.jsonl'), '');
  if (!text.trim()) return [];
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch {}
  }
  return out;
}

async function summarizeMeeting(root, id, meta) {
  const dir = meetingDir(root, id);
  const hasRawNotes = await fsp.stat(path.join(dir, 'raw-notes.md')).then(s => s.size > 0, () => false);
  const hasEnhanced = await exists(path.join(dir, 'enhanced.md'));
  let notesFiles = [];
  try {
    notesFiles = (await fsp.readdir(path.join(dir, 'notes')))
      .filter(n => /\.(ink\.svg|md)$/i.test(n))
      .sort()
      .map(n => path.join(dir, 'notes', n));
  } catch {}
  const audio = meta.audio && typeof meta.audio === 'object'
    ? { ...meta.audio }
    : { mic: null, system: null, mix: null, deleted: false };
  audio.canMix = !!(audio.mic && audio.system);
  return {
    ...meta,
    id,
    dir,
    status: STATUSES.includes(meta.status) ? meta.status : 'ready',
    projects: Array.isArray(meta.projects) ? meta.projects : [],
    suggestedProjects: Array.isArray(meta.suggestedProjects) ? meta.suggestedProjects : [],
    speakers: meta.speakers && typeof meta.speakers === 'object' ? meta.speakers : {},
    audio,
    hasRawNotes,
    hasEnhanced,
    notesFiles,
  };
}

// ---- the store (invoked via person-ops 'meetings') -------------------------

const store = {
  async list(root, { includeDiscarded = false } = {}) {
    root = absRoot(root);
    let names = [];
    try { names = await fsp.readdir(root); } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
    const out = [];
    for (const id of names) {
      if (!M.ID_RE.test(id)) continue;
      const meta = await readJson(path.join(root, id, 'meeting.json'), null);
      if (!meta) continue;
      if (!includeDiscarded && meta.status === 'discarded') continue;
      out.push(await summarizeMeeting(root, id, meta));
      if (out.length >= MAX_MEETINGS) break;
    }
    out.sort((a, b) => String(b.startedAt || '').localeCompare(String(a.startedAt || '')));
    return out;
  },

  async get(root, id, { transcript = true } = {}) {
    root = absRoot(root);
    const dir = meetingDir(root, id);
    let meta = await readJson(path.join(dir, 'meeting.json'), null);
    if (!meta) throw fail('meeting not found', 404);
    // Lazily backfill speech-level gain metadata once for older dual-track recordings
    // so live dual-track playback auto-balances mic & call loudness immediately.
    if (meta.status === 'ready' && meta.audio && !meta.audio.deleted && meta.audio.mic && meta.audio.system &&
        (!Number.isFinite(Number(meta.audio.mic.gain)) || !Number.isFinite(Number(meta.audio.system.gain)))) {
      meta = await serial(dir, async () => {
        const cur = await readJson(path.join(dir, 'meeting.json'), null);
        if (!cur || !cur.audio || cur.audio.deleted || !cur.audio.mic || !cur.audio.system) return cur || meta;
        let changed = false;
        for (const tr of TRACKS) {
          if (cur.audio[tr] && !Number.isFinite(Number(cur.audio[tr].gain))) {
            const found = await findPlayableTrackFile(dir, tr);
            if (found) {
              const lvl = await analyzeAudioFile(found.file).catch(() => null);
              if (lvl) {
                if (lvl.activeDb != null) cur.audio[tr].activeDb = lvl.activeDb;
                if (Number.isFinite(lvl.peakDb) && lvl.peakDb > -96) cur.audio[tr].peakDb = lvl.peakDb;
                cur.audio[tr].gain = lvl.gain || 1;
                changed = true;
              }
            }
          }
        }
        if (changed) {
          await writeAtomic(path.join(dir, 'meeting.json'), JSON.stringify(cur, null, 2) + '\n');
        }
        return cur;
      });
    }
    const summary = await summarizeMeeting(root, id, meta);
    const rawNotes = await readText(path.join(dir, 'raw-notes.md'), '');
    const enhancedMd = await readText(path.join(dir, 'enhanced.md'), '');
    const enhancedJson = await readJson(path.join(dir, 'enhanced.json'), null);
    const turns = transcript ? await readTranscriptLines(dir) : [];
    return { meeting: summary, rawNotes, enhancedMd, enhancedJson, transcript: turns };
  },

  async create(root, meta = {}) {
    root = absRoot(root);
    await fsp.mkdir(root, { recursive: true });
    const startedAt = meta.startedAt || nowIso();
    const title = clean(meta.title, 120) || clean(meta.sourceApp, 80) || 'Meeting';
    const base = makeMeetingId(title, Date.parse(startedAt) || Date.now());
    let id = base, n = 1, dir;
    for (;;) {
      dir = path.join(root, id);
      try { await fsp.mkdir(dir); break; } catch (e) { if (e.code !== 'EEXIST') throw e; }
      id = `${base}-${++n}`;
      if (n > 999) throw fail('too many meetings with this stamp', 409);
    }
    const item = {
      v: 1,
      id,
      title,
      startedAt,
      endedAt: meta.endedAt || null,
      durationSec: Number(meta.durationSec) || 0,
      status: STATUSES.includes(meta.status) ? meta.status : 'recording',
      sourceApp: clean(meta.sourceApp, 80) || null,
      windowTitle: clean(meta.windowTitle, 160) || null,
      machine: clean(meta.machine, 80) || null,
      captureMode: clean(meta.captureMode, 40) || 'auto',
      projects: Array.isArray(meta.projects) ? [...new Set(meta.projects.map(p => clean(p, 80)).filter(Boolean))] : [],
      suggestedProjects: [],
      speakers: {},
      turnCount: 0,
      recipe: M.recipeById(meta.recipe || DEFAULT_RECIPE).id,
      summary: '',
      enhancedAt: null,
      transcriptStage: null,
      transcriptRefining: false,
      transcriptModels: [],
      audio: { mic: null, system: null, deleted: false },
      problem: null,
      by: clean(meta.by, 80) || null,
    };
    await writeAtomic(path.join(dir, 'meeting.json'), JSON.stringify(item, null, 2) + '\n');
    await writeAtomic(path.join(dir, 'raw-notes.md'), typeof meta.rawNotes === 'string' ? meta.rawNotes : '');
    await writeAtomic(path.join(dir, 'transcript.jsonl'), '');
    return summarizeMeeting(root, id, item);
  },

  async update(root, id, patch = {}) {
    root = absRoot(root);
    const dir = meetingDir(root, id);
    return serial(dir, async () => {
      const meta = await readJson(path.join(dir, 'meeting.json'), null);
      if (!meta) throw fail('meeting not found', 404);
      if (patch.title !== undefined) meta.title = clean(patch.title, 120) || meta.title;
      if (patch.status !== undefined && STATUSES.includes(patch.status)) meta.status = patch.status;
      if (patch.endedAt !== undefined) meta.endedAt = patch.endedAt || null;
      if (patch.durationSec !== undefined && Number.isFinite(Number(patch.durationSec))) meta.durationSec = Math.max(0, Math.round(Number(patch.durationSec) * 10) / 10);
      if (patch.projects !== undefined) meta.projects = [...new Set((Array.isArray(patch.projects) ? patch.projects : []).map(p => clean(p, 80)).filter(Boolean))];
      if (patch.suggestedProjects !== undefined) meta.suggestedProjects = Array.isArray(patch.suggestedProjects) ? patch.suggestedProjects.slice(0, 5) : [];
      if (patch.speakers !== undefined && patch.speakers && typeof patch.speakers === 'object') meta.speakers = patch.speakers;
      if (patch.recipe !== undefined) meta.recipe = M.recipeById(patch.recipe).id;
      if (patch.summary !== undefined) meta.summary = clean(patch.summary, 600);
      if (patch.sourceApp !== undefined) meta.sourceApp = clean(patch.sourceApp, 80) || meta.sourceApp;
      if (patch.windowTitle !== undefined) meta.windowTitle = clean(patch.windowTitle, 160) || meta.windowTitle;
      if (patch.problem !== undefined) meta.problem = patch.problem ? clean(patch.problem, 300) : null;
      if (patch.transcriptStage !== undefined) meta.transcriptStage = patch.transcriptStage ? clean(patch.transcriptStage, 24) : null;
      if (patch.transcriptRefining !== undefined) meta.transcriptRefining = !!patch.transcriptRefining;
      if (patch.transcriptModels !== undefined) meta.transcriptModels = Array.isArray(patch.transcriptModels) ? patch.transcriptModels.map(x => clean(x, 60)).filter(Boolean).slice(0, 8) : [];
      meta.updatedAt = nowIso();
      await writeAtomic(path.join(dir, 'meeting.json'), JSON.stringify(meta, null, 2) + '\n');
      return summarizeMeeting(root, id, meta);
    });
  },

  async saveRawNotes(root, id, text) {
    root = absRoot(root);
    const dir = meetingDir(root, id);
    return serial(dir, async () => {
      const meta = await readJson(path.join(dir, 'meeting.json'), null);
      if (!meta) throw fail('meeting not found', 404);
      const body = String(text ?? '').replace(/\r\n?/g, '\n').slice(0, 500000);
      await writeAtomic(path.join(dir, 'raw-notes.md'), body);
      meta.updatedAt = nowIso();
      await writeAtomic(path.join(dir, 'meeting.json'), JSON.stringify(meta, null, 2) + '\n');
      return { ok: true, length: body.length, updatedAt: meta.updatedAt };
    });
  },

  async saveEnhanced(root, id, { md, json: enhancedJson, recipe, titleIfGeneric } = {}) {
    root = absRoot(root);
    const dir = meetingDir(root, id);
    return serial(dir, async () => {
      const meta = await readJson(path.join(dir, 'meeting.json'), null);
      if (!meta) throw fail('meeting not found', 404);
      if (titleIfGeneric && M.isGenericTitle(meta.title)) {
        meta.title = clean(titleIfGeneric, 120) || meta.title;
      }
      if (recipe) meta.recipe = M.recipeById(recipe).id;
      if (enhancedJson && enhancedJson.summary) meta.summary = clean(enhancedJson.summary, 600);
      meta.enhancedAt = nowIso();
      meta.updatedAt = meta.enhancedAt;
      const finalMd = typeof md === 'string' && md.trim() ? md : M.renderEnhancedMarkdown(meta, enhancedJson);
      await writeAtomic(path.join(dir, 'enhanced.md'), finalMd);
      if (enhancedJson) await writeAtomic(path.join(dir, 'enhanced.json'), JSON.stringify(enhancedJson, null, 2) + '\n');
      await writeAtomic(path.join(dir, 'meeting.json'), JSON.stringify(meta, null, 2) + '\n');
      return { meeting: await summarizeMeeting(root, id, meta), enhancedMd: finalMd, enhancedJson };
    });
  },

  async appendTurn(root, id, turn) {
    root = absRoot(root);
    const dir = meetingDir(root, id);
    return serial(dir, async () => {
      const meta = await readJson(path.join(dir, 'meeting.json'), null);
      if (!meta) throw fail('meeting not found', 404);
      const t = {
        id: turn.id || ('t_' + crypto.randomBytes(5).toString('hex')),
        t0: Math.max(0, Math.round(Number(turn.t0 || 0) * 100) / 100),
        t1: Math.max(0, Math.round(Number(turn.t1 || turn.t0 || 0) * 100) / 100),
        track: turn.track === 'mic' ? 'mic' : 'system',
        localSpeaker: turn.localSpeaker || null,
        clusterId: turn.clusterId || null,
        speakerName: clean(turn.speakerName, 80) || (turn.track === 'mic' ? 'Me' : 'Speaker'),
        confidence: turn.confidence || 'live',
        score: Number.isFinite(Number(turn.score)) ? Number(turn.score) : null,
        text: String(turn.text || '').trim(),
        live: turn.live !== false,
        at: turn.at || nowIso(),
      };
      if (!t.text) return null;
      await fsp.appendFile(path.join(dir, 'transcript.jsonl'), JSON.stringify(t) + '\n');
      meta.turnCount = (meta.turnCount || 0) + 1;
      meta.durationSec = Math.max(meta.durationSec || 0, Math.round(t.t1 * 10) / 10);
      const spkKey = `${t.track}:${t.clusterId || t.localSpeaker || t.speakerName}`;
      const prev = meta.speakers[spkKey] || {
        localKey: spkKey,
        clusterId: t.clusterId,
        name: t.speakerName,
        isSelf: t.clusterId === 'v_self',
        track: t.track,
        talkSec: 0,
        turnCount: 0,
      };
      prev.name = t.speakerName;
      prev.talkSec = Math.round(((prev.talkSec || 0) + Math.max(0.2, t.t1 - t.t0)) * 10) / 10;
      prev.turnCount = (prev.turnCount || 0) + 1;
      meta.speakers[spkKey] = prev;
      meta.updatedAt = nowIso();
      await writeAtomic(path.join(dir, 'meeting.json'), JSON.stringify(meta, null, 2) + '\n');
      return t;
    });
  },

  async replaceTranscript(root, id, turns, speakers) {
    root = absRoot(root);
    const dir = meetingDir(root, id);
    return serial(dir, async () => {
      const meta = await readJson(path.join(dir, 'meeting.json'), null);
      if (!meta) throw fail('meeting not found', 404);
      const list = Array.isArray(turns) ? turns : [];
      const body = list.map(t => JSON.stringify(t)).join('\n') + (list.length ? '\n' : '');
      await writeAtomic(path.join(dir, 'transcript.jsonl'), body);
      meta.turnCount = list.length;
      if (speakers && typeof speakers === 'object') meta.speakers = speakers;
      const maxEnd = list.reduce((m, t) => Math.max(m, Number(t.t1) || 0), 0);
      if (maxEnd > (meta.durationSec || 0)) meta.durationSec = Math.round(maxEnd * 10) / 10;
      meta.updatedAt = nowIso();
      await writeAtomic(path.join(dir, 'meeting.json'), JSON.stringify(meta, null, 2) + '\n');
      return summarizeMeeting(root, id, meta);
    });
  },

  async appendAudio(root, id, track, pcmData, { startSec = null } = {}) {
    root = absRoot(root);
    if (!TRACKS.includes(track)) throw fail('invalid audio track');
    const dir = meetingDir(root, id);
    const bytes = Buffer.isBuffer(pcmData) ? pcmData : Buffer.from(String(pcmData || ''), 'base64');
    if (!bytes.length) return { size: 0, secs: 0 };
    return serial(dir + ':audio:' + track, async () => {
      if (!(await exists(path.join(dir, 'meeting.json')))) throw fail('meeting not found', 404);
      const spoolDir = path.join(dir, 'audio', 'spool');
      await fsp.mkdir(spoolDir, { recursive: true });
      const file = path.join(spoolDir, `${track}.pcm`);
      const curSize = await fsp.stat(file).then(s => s.size, () => 0);

      // Anchor chunks to their timeline startSec so mic & system tracks stay
      // locked across pre-roll lead-in overlaps, network upload retries,
      // out-of-order deliveries, and stream pauses/restarts.
      if (startSec !== null && startSec !== undefined && Number.isFinite(Number(startSec)) && Number(startSec) >= 0) {
        const wantByte = Math.round(Number(startSec) * BYTES_PER_SEC) & ~1;
        if (wantByte > curSize) {
          // Pad silence for genuine gaps (>= 50 ms, capped at 5 min) so micro timer
          // jitter doesn't insert clicks while every 100 ms frame gap stays aligned.
          const gap = wantByte - curSize;
          if (gap >= 1600 && gap <= BYTES_PER_SEC * 300) {
            await fsp.appendFile(file, Buffer.alloc(gap));
          }
          await fsp.appendFile(file, bytes);
        } else if (wantByte < curSize) {
          const overlap = curSize - wantByte;
          if (overlap < bytes.length) {
            // Partial overlap (e.g., pre-roll lead-in already present at tail of spool):
            // append ONLY the non-overlapping tail so we never stretch the track!
            await fsp.appendFile(file, bytes.subarray(overlap));
          } else if (bytes.length <= BYTES_PER_SEC * 60) {
            // Chunk falls completely inside [0, curSize]: idempotent no-op for duplicate
            // upload retries, OR splice into place if that span was a zero-padded gap
            // from an out-of-order arrival.
            const fh = await fsp.open(file, 'r+');
            try {
              const existing = Buffer.allocUnsafe(bytes.length);
              const { bytesRead } = await fh.read(existing, 0, bytes.length, wantByte);
              let allZero = bytesRead === bytes.length;
              for (let i = 0; allZero && i < bytesRead; i++) {
                if (existing[i] !== 0) allZero = false;
              }
              if (allZero) await fh.write(bytes, 0, bytes.length, wantByte);
            } finally {
              await fh.close();
            }
          }
        } else {
          await fsp.appendFile(file, bytes);
        }
      } else {
        await fsp.appendFile(file, bytes);
      }

      const newSize = await fsp.stat(file).then(s => s.size, () => curSize + bytes.length);
      return { size: newSize, secs: Math.round((newSize / BYTES_PER_SEC) * 10) / 10 };
    });
  },

  async readAudioPcm(root, id, track) {
    root = absRoot(root);
    if (!TRACKS.includes(track)) throw fail('invalid audio track');
    const dir = meetingDir(root, id);
    const file = await findTrackFile(dir, track);
    if (!file) return null;
    return decodeAudioToPcm(file);
  },

  async finalizeAudio(root, id, { keepAudio = true } = {}) {
    root = absRoot(root);
    const dir = meetingDir(root, id);
    return serial(dir, async () => {
      const meta = await readJson(path.join(dir, 'meeting.json'), null);
      if (!meta) throw fail('meeting not found', 404);
      const spoolDir = path.join(dir, 'audio', 'spool');
      const audioMeta = {
        mic: meta.audio && meta.audio.mic || null,
        system: meta.audio && meta.audio.system || null,
        mix: meta.audio && meta.audio.mix || null,
        deleted: !keepAudio,
      };
      let maxSecs = meta.durationSec || 0;
      let encodedAny = false;
      for (const track of TRACKS) {
        const pcmFile = path.join(spoolDir, `${track}.pcm`);
        if (await exists(pcmFile)) {
          if (keepAudio) {
            const encoded = await encodePcmFile(pcmFile, path.join(dir, 'audio', track));
            if (encoded) {
              audioMeta[track] = encoded;
              encodedAny = true;
              if (encoded.secs > maxSecs) maxSecs = encoded.secs;
            }
          }
          await fsp.rm(pcmFile, { force: true }).catch(() => {});
        }
      }
      await fsp.rm(spoolDir, { recursive: true, force: true }).catch(() => {});
      if (!keepAudio) {
        for (const track of PLAYABLE_TRACKS) {
          await fsp.rm(path.join(dir, 'audio', `${track}.ogg`), { force: true }).catch(() => {});
          await fsp.rm(path.join(dir, 'audio', `${track}.wav`), { force: true }).catch(() => {});
          audioMeta[track] = null;
        }
      } else if (audioMeta.mic && audioMeta.system && (encodedAny || !audioMeta.mix)) {
        const mixed = await ensureMixAudio(dir, audioMeta, { forceRebuild: encodedAny }).catch(() => null);
        if (mixed && mixed.track === 'mix' && mixed.meta) audioMeta.mix = mixed.meta;
      }
      meta.audio = audioMeta;
      meta.durationSec = Math.max(meta.durationSec || 0, maxSecs);
      meta.updatedAt = nowIso();
      await writeAtomic(path.join(dir, 'meeting.json'), JSON.stringify(meta, null, 2) + '\n');
      return summarizeMeeting(root, id, meta);
    });
  },

  async extractSample(root, id, track, startSec, endSec, voiceId) {
    root = absRoot(root);
    if (!TRACKS.includes(track)) throw fail('invalid audio track');
    checkVoiceId(voiceId);
    const dir = meetingDir(root, id);
    const file = await findTrackFile(dir, track);
    if (!file) return null;
    const pcm = await decodeAudioToPcm(file);
    const sByte = Math.max(0, Math.floor(Number(startSec || 0) * BYTES_PER_SEC) & ~1);
    const maxEnd = Number(startSec || 0) + 6.5;
    const eSec = Math.min(maxEnd, Math.max(Number(startSec || 0) + 0.8, Number(endSec || 0)));
    const eByte = Math.min(pcm.length, Math.ceil(eSec * BYTES_PER_SEC) & ~1);
    if (eByte - sByte < 6400) return null;
    const slice = pcm.subarray(sByte, eByte);
    const outBase = path.join(root, SAMPLES_DIR, voiceId);
    // Clean any old extension so there's only one canonical sample file
    await fsp.rm(outBase + '.ogg', { force: true }).catch(() => {});
    await fsp.rm(outBase + '.wav', { force: true }).catch(() => {});
    const encoded = await encodePcmBuffer(slice, outBase);
    if (!encoded) return null;
    return {
      file: `${SAMPLES_DIR}/${encoded.file}`,
      format: encoded.format,
      meetingId: id,
      track,
      startSec: Math.round((sByte / BYTES_PER_SEC) * 100) / 100,
      endSec: Math.round((eByte / BYTES_PER_SEC) * 100) / 100,
      secs: encoded.secs,
    };
  },

  async deleteAudio(root, id) {
    root = absRoot(root);
    const dir = meetingDir(root, id);
    return serial(dir, async () => {
      const meta = await readJson(path.join(dir, 'meeting.json'), null);
      if (!meta) throw fail('meeting not found', 404);
      await fsp.rm(path.join(dir, 'audio'), { recursive: true, force: true }).catch(() => {});
      meta.audio = { mic: null, system: null, mix: null, deleted: true };
      meta.updatedAt = nowIso();
      await writeAtomic(path.join(dir, 'meeting.json'), JSON.stringify(meta, null, 2) + '\n');
      return summarizeMeeting(root, id, meta);
    });
  },

  async readAudioChunk(root, id, track, { start = 0, end = null } = {}) {
    root = absRoot(root);
    if (!PLAYABLE_TRACKS.includes(track)) throw fail('invalid audio track');
    const dir = meetingDir(root, id);
    const found = track === 'mix'
      ? await ensureMixAudio(dir)
      : await findPlayableTrackFile(dir, track);
    if (!found) throw fail('audio not available for this track', 404);
    const actualTrack = found.track || track;
    const st = await fsp.stat(found.file);
    const total = st.size;
    const s = Math.max(0, Math.min(total - 1, Number(start) || 0));
    const wantEnd = end == null ? Math.min(total - 1, s + MAX_RANGE_CHUNK - 1) : Math.min(total - 1, Number(end));
    const e = Math.max(s, Math.min(wantEnd, s + MAX_RANGE_CHUNK - 1));
    const len = e - s + 1;
    const fh = await fsp.open(found.file, 'r');
    try {
      const buf = Buffer.alloc(len);
      const { bytesRead } = await fh.read(buf, 0, len, s);
      return { chunk: buf.subarray(0, bytesRead), total, start: s, end: s + bytesRead - 1, mime: found.mime, track: actualTrack };
    } finally {
      await fh.close();
    }
  },

  async readSample(root, voiceId) {
    root = absRoot(root);
    const found = await findSampleFile(root, voiceId);
    if (!found) throw fail('no audio sample for this voice yet', 404);
    const bytes = await fsp.readFile(found.file);
    return { bytes, mime: found.mime, size: bytes.length };
  },

  async remove(root, id) {
    root = absRoot(root);
    const dir = meetingDir(root, id);
    return serial(dir, async () => {
      if (!(await exists(dir))) throw fail('meeting not found', 404);
      const trashDir = path.join(root, TRASH);
      await fsp.mkdir(trashDir, { recursive: true });
      const dest = path.join(trashDir, id);
      await fsp.rm(dest, { recursive: true, force: true }).catch(() => {});
      await fsp.rename(dir, dest);
      return { ok: true, id };
    });
  },

  async restore(root, id) {
    root = absRoot(root);
    checkId(id);
    const src = path.join(root, TRASH, id);
    const dest = meetingDir(root, id);
    if (!(await exists(src))) throw fail('deleted meeting not found', 404);
    if (await exists(dest)) throw fail('a meeting with this id already exists', 409);
    await fsp.rename(src, dest);
    const meta = await readJson(path.join(dest, 'meeting.json'), {});
    return summarizeMeeting(root, id, meta);
  },

  async notesFolder(root, id) {
    root = absRoot(root);
    const dir = meetingDir(root, id);
    if (!(await exists(path.join(dir, 'meeting.json')))) throw fail('meeting not found', 404);
    const folder = path.join(dir, 'notes');
    await fsp.mkdir(folder, { recursive: true });
    return folder;
  },

  // ---- Voice Directory operations -----------------------------------------

  async getVoices(root) {
    root = absRoot(root);
    const raw = await readJson(path.join(root, VOICES_FILE), null);
    return VC.normalizeDirectory(raw);
  },

  async saveVoices(root, dirObj) {
    root = absRoot(root);
    const normalized = VC.normalizeDirectory(dirObj);
    return serial(path.join(root, VOICES_FILE), async () => {
      await writeAtomic(path.join(root, VOICES_FILE), JSON.stringify(normalized, null, 2) + '\n', 0o600);
      return normalized;
    });
  },

  async renameVoice(root, voiceId, name, notes) {
    root = absRoot(root);
    return serial(path.join(root, VOICES_FILE), async () => {
      const cur = await store.getVoices(root);
      const { dir, voice } = VC.renameVoice(cur, voiceId, name, notes);
      await writeAtomic(path.join(root, VOICES_FILE), JSON.stringify(dir, null, 2) + '\n', 0o600);
      const displayName = VC.displayNameOf(voice);
      // Propagate across every meeting referencing this voice cluster!
      const affected = [];
      for (const mid of (voice.meetings || [])) {
        if (!M.ID_RE.test(mid)) continue;
        const mdir = meetingDir(root, mid);
        if (!(await exists(path.join(mdir, 'meeting.json')))) continue;
        await serial(mdir, async () => {
          const meta = await readJson(path.join(mdir, 'meeting.json'), null);
          if (!meta) return;
          let changed = false;
          for (const spk of Object.values(meta.speakers || {})) {
            if (spk && spk.clusterId === voiceId) {
              spk.name = displayName;
              spk.named = !!voice.name;
              spk.suggested = false;
              changed = true;
            }
          }
          const turns = await readTranscriptLines(mdir);
          let turnsChanged = false;
          for (const t of turns) {
            if (t.clusterId === voiceId) {
              t.speakerName = displayName;
              turnsChanged = true;
            }
          }
          if (turnsChanged) {
            await writeAtomic(path.join(mdir, 'transcript.jsonl'), turns.map(t => JSON.stringify(t)).join('\n') + (turns.length ? '\n' : ''));
          }
          if (changed || turnsChanged) {
            meta.updatedAt = nowIso();
            await writeAtomic(path.join(mdir, 'meeting.json'), JSON.stringify(meta, null, 2) + '\n');
            affected.push(mid);
          }
        });
      }
      return { voice: VC.publicDirectory({ ...dir, voices: [voice] }).voices[0], directory: VC.publicDirectory(dir), affected };
    });
  },

  async mergeVoices(root, sourceId, targetId) {
    root = absRoot(root);
    return serial(path.join(root, VOICES_FILE), async () => {
      const cur = await store.getVoices(root);
      const { dir, target, sourceMeetings } = VC.mergeVoices(cur, sourceId, targetId);
      await writeAtomic(path.join(root, VOICES_FILE), JSON.stringify(dir, null, 2) + '\n', 0o600);
      // Remove orphaned sample of merged source if target already has one; else move sample to target
      const srcSample = await findSampleFile(root, sourceId).catch(() => null);
      const dstSample = await findSampleFile(root, targetId).catch(() => null);
      if (srcSample && !dstSample) {
        const ext = path.extname(srcSample.file);
        const destFile = path.join(root, SAMPLES_DIR, targetId + ext);
        await fsp.rename(srcSample.file, destFile).catch(() => {});
        target.sample = { ...(target.sample || {}), file: `${SAMPLES_DIR}/${targetId}${ext}` };
        await writeAtomic(path.join(root, VOICES_FILE), JSON.stringify(dir, null, 2) + '\n', 0o600);
      } else if (srcSample) {
        await fsp.rm(srcSample.file, { force: true }).catch(() => {});
      }
      const displayName = VC.displayNameOf(target);
      const affected = [];
      for (const mid of sourceMeetings) {
        if (!M.ID_RE.test(mid)) continue;
        const mdir = meetingDir(root, mid);
        if (!(await exists(path.join(mdir, 'meeting.json')))) continue;
        await serial(mdir, async () => {
          const meta = await readJson(path.join(mdir, 'meeting.json'), null);
          if (!meta) return;
          for (const spk of Object.values(meta.speakers || {})) {
            if (spk && spk.clusterId === sourceId) {
              spk.clusterId = target.id;
              spk.name = displayName;
              spk.named = !!target.name;
              spk.isSelf = !!target.isSelf;
              spk.suggested = false;
            }
          }
          const turns = await readTranscriptLines(mdir);
          for (const t of turns) {
            if (t.clusterId === sourceId) {
              t.clusterId = target.id;
              t.speakerName = displayName;
            }
          }
          await writeAtomic(path.join(mdir, 'transcript.jsonl'), turns.map(t => JSON.stringify(t)).join('\n') + (turns.length ? '\n' : ''));
          meta.updatedAt = nowIso();
          await writeAtomic(path.join(mdir, 'meeting.json'), JSON.stringify(meta, null, 2) + '\n');
          affected.push(mid);
        });
      }
      return { directory: VC.publicDirectory(dir), targetId: target.id, affected };
    });
  },

  async deleteVoice(root, voiceId) {
    root = absRoot(root);
    return serial(path.join(root, VOICES_FILE), async () => {
      const cur = await store.getVoices(root);
      const { dir } = VC.deleteVoice(cur, voiceId);
      await writeAtomic(path.join(root, VOICES_FILE), JSON.stringify(dir, null, 2) + '\n', 0o600);
      const sample = await findSampleFile(root, voiceId).catch(() => null);
      if (sample) await fsp.rm(sample.file, { force: true }).catch(() => {});
      return { directory: VC.publicDirectory(dir) };
    });
  },

  async reassignSpeaker(root, id, { localKey = null, turnIds = null, targetVoiceId = null, newName = null } = {}) {
    root = absRoot(root);
    const dir = meetingDir(root, id);
    return serial(dir, async () => {
      const meta = await readJson(path.join(dir, 'meeting.json'), null);
      if (!meta) throw fail('meeting not found', 404);
      const vdir = await store.getVoices(root);
      let targetVoice = targetVoiceId ? vdir.voices.find(v => v.id === targetVoiceId) : null;
      if (!targetVoice && newName && String(newName).trim()) {
        const cleaned = clean(newName, 80);
        targetVoice = vdir.voices.find(v => v.name && v.name.toLowerCase() === cleaned.toLowerCase()) || null;
        if (!targetVoice) {
          const num = vdir.nextNumber++;
          targetVoice = {
            id: 'v_' + crypto.randomBytes(6).toString('hex'),
            name: cleaned,
            label: `Voice #${num}`,
            isSelf: false,
            notes: '',
            exemplars: [],
            sample: null,
            meetings: [id],
            totalTalkSec: 0,
            firstSeenAt: nowIso(),
            lastSeenAt: nowIso(),
          };
          vdir.voices.push(targetVoice);
        }
      }
      if (!targetVoice) throw fail('specify targetVoiceId or newName', 400);
      if (!targetVoice.meetings.includes(id)) targetVoice.meetings.push(id);
      const displayName = VC.displayNameOf(targetVoice);

      const turns = await readTranscriptLines(dir);
      const idSet = Array.isArray(turnIds) && turnIds.length ? new Set(turnIds.map(String)) : null;
      const oldCluster = localKey && meta.speakers[localKey] ? meta.speakers[localKey].clusterId : null;
      for (const t of turns) {
        const hit = idSet
          ? idSet.has(String(t.id))
          : (localKey && ((`${t.track}:${t.localSpeaker}` === localKey) || (oldCluster && t.clusterId === oldCluster && `${t.track}:${t.clusterId}` === localKey) || (oldCluster && t.clusterId === oldCluster)));
        if (hit) {
          t.clusterId = targetVoice.id;
          t.speakerName = displayName;
        }
      }
      if (localKey && meta.speakers[localKey]) {
        meta.speakers[localKey].clusterId = targetVoice.id;
        meta.speakers[localKey].name = displayName;
        meta.speakers[localKey].named = !!targetVoice.name;
        meta.speakers[localKey].isSelf = !!targetVoice.isSelf;
        meta.speakers[localKey].suggested = false;
      }
      await writeAtomic(path.join(dir, 'transcript.jsonl'), turns.map(t => JSON.stringify(t)).join('\n') + (turns.length ? '\n' : ''));
      meta.updatedAt = nowIso();
      await writeAtomic(path.join(dir, 'meeting.json'), JSON.stringify(meta, null, 2) + '\n');
      await writeAtomic(path.join(root, VOICES_FILE), JSON.stringify(vdir, null, 2) + '\n', 0o600);
      return { meeting: await summarizeMeeting(root, id, meta), transcript: turns, directory: VC.publicDirectory(vdir) };
    });
  },

  async importAudio(root, id, track, base64OrBuf, ext = '.m4a') {
    root = absRoot(root);
    const t = track === 'mic' ? 'mic' : 'system';
    const raw = Buffer.isBuffer(base64OrBuf) ? base64OrBuf : Buffer.from(String(base64OrBuf || ''), 'base64');
    if (!raw.length) throw fail('empty audio file', 400);
    const safeExt = /^\.[a-z0-9]{1,8}$/i.test(String(ext || '')) ? String(ext).toLowerCase() : '.audio';
    const dir = meetingDir(root, id);
    return serial(dir + ':audio:' + t, async () => {
      if (!(await exists(path.join(dir, 'meeting.json')))) throw fail('meeting not found', 404);
      const spoolDir = path.join(dir, 'audio', 'spool');
      await fsp.mkdir(spoolDir, { recursive: true });
      const tmpIn = path.join(spoolDir, `import_${process.pid}_${crypto.randomBytes(3).toString('hex')}${safeExt}`);
      await fsp.writeFile(tmpIn, raw);
      try {
        const pcm = await decodeAudioToPcm(tmpIn);
        if (!pcm.length) throw fail('could not decode audio file', 400);
        await fsp.writeFile(path.join(spoolDir, `${t}.pcm`), pcm);
        return { bytes: pcm.length, secs: Math.round((pcm.length / BYTES_PER_SEC) * 10) / 10 };
      } finally {
        await fsp.rm(tmpIn, { force: true }).catch(() => {});
      }
    });
  },
};

const STORE_METHODS = Object.freeze(Object.keys(store));

module.exports = {
  store,
  STORE_METHODS,
  pcmToWav,
  wavToPcm,
  recommendedSpeechGain,
  analyzePcmFile,
  mixWavFilesStreaming,
};
