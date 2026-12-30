'use strict';
// meeting-pipeline.js — hub-side orchestration for live transcription,
// post-meeting Sortformer + TitaNet diarization, 2-pass progressive ASR
// (Pass 1: instant per-cluster Parakeet; Pass 2: background local 3-ASR
// ensemble + zero-audio cross-track phonetic reconciliation + millisecond
// forced alignment), cross-meeting Voice Directory clustering, Granola-style
// AI Enhance, and search indexing (design/117).
//
// Zero direct fs or child_process usage: every disk operation goes through
// `meetingsOp(lib, ...)` (the person's own actor, design/106) and every GPU
// model call goes over HTTP to the local speech/speaker services.

const http = require('http');
const https = require('https');
const M = require('./meetings.js');
const VC = require('./voice-clusters.js');
const aiProviders = require('./ai-service-providers.js');

const RATE = 16000;
const BYTES_PER_SEC = RATE * 2;
const MIN_EMBED_BYTES = Math.floor(0.8 * BYTES_PER_SEC);
const MIN_SPEECH_BYTES = Math.floor(0.25 * BYTES_PER_SEC);

// Verified Pass-1 / Pass-2 concatenation defaults (empirically minimized WER
// across real narrowband calls without triggering Parakeet's >0.8s silence drop).
const CLUSTER_PAD_LEFT_SEC = 0.20;
const CLUSTER_PAD_RIGHT_SEC = 0.20;
const CLUSTER_GAP_SEC = 0.45;
const MAX_WINDOW_SPEECH_SEC = 55;
const RECONCILE_BLOCK_SPAN_SEC = 300; // 5-min dialogue blocks for very long meetings

// ---- HTTP helpers (zero fs / child_process) --------------------------------

function postPcm(url, pcm, { headers = {}, timeoutMs = 60000, expectJson = false } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = (u.protocol === 'https:' ? https : http).request(u, {
      method: 'POST',
      headers: {
        'Content-Type': 'audio/L16;rate=16000;channels=1',
        'Content-Length': pcm.length,
        ...headers,
      },
      timeout: timeoutMs,
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode < 200 || res.statusCode >= 300) {
          let errMsg = text.slice(0, 240);
          try { const j = JSON.parse(text); if (j && j.error) errMsg = j.error; } catch {}
          return reject(new Error(`${u.pathname} answered ${res.statusCode}: ${errMsg}`));
        }
        if (!expectJson) {
          const ct = String(res.headers['content-type'] || '').toLowerCase();
          if (ct.includes('json')) {
            try {
              const j = JSON.parse(text);
              if (j && typeof j.text === 'string') return resolve(j.text.trim());
            } catch {}
          }
          return resolve(text.trim());
        }
        try { resolve(JSON.parse(text)); } catch (e) { reject(new Error(`${u.pathname} invalid JSON: ${e.message}`)); }
      });
    });
    req.on('timeout', () => req.destroy(new Error(`${u.pathname} timed out after ${timeoutMs} ms`)));
    req.on('error', reject);
    req.end(pcm);
  });
}

function requestJson(url, { method = 'GET', body = null, timeoutMs = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const payload = body != null ? Buffer.from(JSON.stringify(body), 'utf8') : null;
    const headers = payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {};
    const req = (u.protocol === 'https:' ? https : http).request(u, {
      method,
      headers,
      timeout: timeoutMs,
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        if (res.statusCode < 200 || res.statusCode >= 300) {
          let errMsg = text.slice(0, 240);
          try { const j = JSON.parse(text); if (j && j.error) errMsg = j.error; } catch {}
          const err = new Error(`${u.pathname} answered ${res.statusCode}: ${errMsg}`);
          err.statusCode = res.statusCode;
          return reject(err);
        }
        try { resolve(JSON.parse(text)); } catch (e) { reject(new Error(`${u.pathname} invalid JSON: ${e.message}`)); }
      });
    });
    req.on('timeout', () => req.destroy(new Error(`${u.pathname} timed out after ${timeoutMs} ms`)));
    req.on('error', reject);
    req.end(payload || undefined);
  });
}

// ---- PCM & Diarization Grouping Helpers ------------------------------------

function slicePcm(pcm, startSec, endSec, padSec = 0.12) {
  const totalSecs = pcm.length / BYTES_PER_SEC;
  const s = Math.max(0, startSec - padSec);
  const e = Math.min(totalSecs, endSec + padSec);
  const sb = Math.floor(s * BYTES_PER_SEC) & ~1;
  const eb = Math.min(pcm.length, Math.ceil(e * BYTES_PER_SEC) & ~1);
  return eb > sb ? pcm.subarray(sb, eb) : Buffer.alloc(0);
}

/**
 * Coalesce adjacent same-speaker diarization segments separated by short pauses
 * so ASR gets full sentence context rather than choppy sub-second fragments.
 */
function groupDiarizedSegments(segments, { maxGapSec = 1.2, maxSpanSec = 26 } = {}) {
  const sorted = [...(segments || [])].sort((a, b) => a.start - b.start);
  const groups = [];
  for (const seg of sorted) {
    const prev = groups[groups.length - 1];
    if (prev && prev.speaker === seg.speaker && (seg.start - prev.end) <= maxGapSec && (seg.end - prev.start) <= maxSpanSec) {
      prev.end = Math.max(prev.end, seg.end);
      prev.overlap = prev.overlap || !!seg.overlap;
    } else {
      groups.push({ start: seg.start, end: seg.end, speaker: seg.speaker, overlap: !!seg.overlap });
    }
  }
  return groups;
}

/**
 * Collapse all segments on a single-owner track (e.g. `mic` during a dual-track
 * call) into non-overlapping intervals attributed to `speakerId` ('self').
 */
function collapseSegmentsToSingleSpeaker(segments, speakerId = 'self', { maxGapSec = 1.2, maxSpanSec = 26 } = {}) {
  const sorted = [...(segments || [])]
    .filter(s => s && Number.isFinite(Number(s.start)) && Number.isFinite(Number(s.end)) && s.end > s.start)
    .map(s => ({ start: Number(s.start), end: Number(s.end), speaker: speakerId, overlap: false }))
    .sort((a, b) => a.start - b.start);
  return groupDiarizedSegments(sorted, { maxGapSec, maxSpanSec });
}

/**
 * Estimate active voiced seconds inside a 16kHz s16le PCM slice (20ms frames)
 * so duration weighting measures actual speech rather than quiet padding.
 */
function estimateActiveSpeechSecs(pcmSlice) {
  const frameBytes = 640; // 20ms @ 16kHz s16le
  const nFrames = Math.floor(pcmSlice.length / frameBytes);
  if (nFrames <= 0) return pcmSlice.length / BYTES_PER_SEC;
  const rmsVals = new Array(nFrames);
  for (let f = 0; f < nFrames; f++) {
    let sumSq = 0;
    const base = f * frameBytes;
    for (let i = 0; i < frameBytes; i += 2) {
      const s = pcmSlice.readInt16LE(base + i) / 32768;
      sumSq += s * s;
    }
    rmsVals[f] = Math.sqrt(sumSq / (frameBytes / 2));
  }
  const sorted = [...rmsVals].sort((a, b) => a - b);
  const p85 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.85))] || 0;
  const thresh = Math.max(0.010, p85 * 0.25);
  let active = 0;
  for (let f = 0; f < nFrames; f++) if (rmsVals[f] >= thresh) active++;
  return Math.max(0.15, active * 0.02);
}

/**
 * Build per-speaker concatenated speech windows (bounded to `maxWindowSecs` so
 * both 30-second phone calls and 2-hour meetings get full paragraph context
 * without exceeding ASR memory/window ceilings).
 *
 * Each window:
 *   { key, track, speaker, localKey, pcm, durSec, t0, t1,
 *     spans: [{ c0, c1, t0, t1, activeSec, speaker, overlap }] }
 */
function buildSpeakerAudioWindows(pcm, segments, {
  track = 'system',
  padLeft = CLUSTER_PAD_LEFT_SEC,
  padRight = CLUSTER_PAD_RIGHT_SEC,
  gapSec = CLUSTER_GAP_SEC,
  maxWindowSecs = MAX_WINDOW_SPEECH_SEC,
  maxGapSec = 1.2,
  maxSpanSec = 26,
} = {}) {
  if (!pcm || pcm.length < MIN_SPEECH_BYTES || !Array.isArray(segments) || !segments.length) return [];
  const totalSec = pcm.length / BYTES_PER_SEC;

  // Group per speaker first so overlapping segments from different speakers
  // NEVER duplicate audio inside the same speaker's concatenated stream.
  const bySpeaker = new Map();
  for (const seg of segments) {
    if (!seg || !Number.isFinite(Number(seg.start)) || !Number.isFinite(Number(seg.end))) continue;
    const spk = String(seg.speaker || 'speaker_0');
    if (!bySpeaker.has(spk)) bySpeaker.set(spk, []);
    bySpeaker.get(spk).push({ start: Number(seg.start), end: Number(seg.end), speaker: spk, overlap: !!seg.overlap });
  }

  const gapBytes = (Math.round(gapSec * RATE) * 2) & ~1;
  const gapBuf = Buffer.alloc(gapBytes);
  const windows = [];
  let winSeq = 0;

  for (const [speaker, rawSegs] of bySpeaker.entries()) {
    const grouped = groupDiarizedSegments(rawSegs, { maxGapSec, maxSpanSec });
    if (!grouped.length) continue;

    // Pre-slice each turn with non-overlapping clamped padding
    const items = [];
    for (let i = 0; i < grouped.length; i++) {
      const g = grouped[i];
      const prevEnd = i > 0 ? grouped[i - 1].end : 0;
      const nextStart = i + 1 < grouped.length ? grouped[i + 1].start : totalSec;
      const s0 = Math.max(prevEnd, g.start - padLeft, 0);
      const s1 = Math.min(nextStart, g.end + padRight, totalSec);
      const sb = Math.floor(s0 * BYTES_PER_SEC) & ~1;
      const eb = Math.min(pcm.length, Math.ceil(s1 * BYTES_PER_SEC) & ~1);
      if (eb - sb < MIN_SPEECH_BYTES) continue;
      const slice = pcm.subarray(sb, eb);
      items.push({
        slice,
        dur: slice.length / BYTES_PER_SEC,
        activeSec: estimateActiveSpeechSecs(slice),
        t0: Math.round(g.start * 100) / 100,
        t1: Math.round(g.end * 100) / 100,
        overlap: !!g.overlap,
      });
    }
    if (!items.length) continue;

    // Pack consecutive turns into windows <= maxWindowSecs without ever splitting mid-turn
    let batch = [];
    let batchDur = 0;
    const flush = () => {
      if (!batch.length) return;
      const pieces = [];
      const spans = [];
      let cursor = 0;
      for (let i = 0; i < batch.length; i++) {
        if (i > 0 && gapBuf.length) {
          pieces.push(gapBuf);
          cursor += gapSec;
        }
        const it = batch[i];
        pieces.push(it.slice);
        spans.push({
          c0: Math.round(cursor * 1000) / 1000,
          c1: Math.round((cursor + it.dur) * 1000) / 1000,
          t0: it.t0,
          t1: it.t1,
          activeSec: it.activeSec,
          speaker,
          overlap: it.overlap,
        });
        cursor += it.dur;
      }
      const cat = Buffer.concat(pieces);
      windows.push({
        key: `w${winSeq++}_${track}_${speaker.replace(/[^a-zA-Z0-9_-]/g, '')}`,
        track,
        speaker,
        localKey: `${track}:${speaker}`,
        pcm: cat,
        durSec: Math.round(cursor * 100) / 100,
        t0: spans[0].t0,
        t1: spans[spans.length - 1].t1,
        spans,
      });
      batch = [];
      batchDur = 0;
    };

    for (const it of items) {
      const addDur = it.dur + (batch.length ? gapSec : 0);
      if (batch.length && (batchDur + addDur) > maxWindowSecs) flush();
      batch.push(it);
      batchDur += (batch.length > 1 ? gapSec : 0) + it.dur;
    }
    flush();
  }

  windows.sort((a, b) => a.t0 - b.t0);
  return windows;
}

// ---- Turn Alignment Helpers (Pass 1 DP + Pass 2 ForcedAligner + ROVER) -----

/**
 * Partition a full-context speaker window transcript across its K Sortformer
 * spans using monotonic dynamic programming that matches active speech duration
 * while strongly snapping cuts to sentence (.?!) and clause (,;:) boundaries.
 *
 * Used for instant Pass-1 turns (<1ms, zero VRAM) and as a safe fallback if
 * ForcedAligner is unavailable during Pass 2.
 */
function partitionTranscriptToSpans(text, spans) {
  const list = Array.isArray(spans) ? spans : [];
  const clean = String(text || '').trim();
  if (!list.length) return [];
  if (!clean) return list.map(() => '');
  if (list.length === 1) return [clean];

  const words = clean.split(/\s+/).filter(Boolean);
  const M_len = words.length;
  const K = list.length;
  if (!M_len) return list.map(() => '');

  // Spoken weight per word + cumulative prefix sums
  const pref = new Array(M_len + 1).fill(0);
  const cutPen = new Array(M_len + 1).fill(0);
  let totalWeight = 0;
  for (let j = 0; j < M_len; j++) {
    const w = words[j];
    const letters = w.replace(/[^\p{L}\p{N}]/gu, '').length;
    const wt = Math.max(2, letters) + 1.5;
    totalWeight += wt;
    pref[j + 1] = totalWeight;
  }
  const avgWord = totalWeight / Math.max(1, M_len);
  for (let j = 1; j < M_len; j++) {
    const prev = words[j - 1];
    if (/[.!?…]["'»”)\]]*$/.test(prev)) cutPen[j] = 0;
    else if (/[,;:]["'»”)\]]*$/.test(prev)) cutPen[j] = 3.0 * avgWord;
    else cutPen[j] = 8.0 * avgWord;
  }

  // Expected spoken weight per span proportional to voiced activeSec (or span duration)
  const durs = list.map(s => Math.max(0.2, Number(s.activeSec || ((s.t1 || 0) - (s.t0 || 0)) || 0.5)));
  const totalDur = durs.reduce((a, b) => a + b, 0) || 1;
  const expW = durs.map(d => (d / totalDur) * totalWeight);

  // dp[i][j] = min cost assigning words[0..j-1] to spans[0..i-1]
  const INF = 1e12;
  const dp = Array.from({ length: K + 1 }, () => new Float64Array(M_len + 1).fill(INF));
  const back = Array.from({ length: K + 1 }, () => new Int32Array(M_len + 1));
  dp[0][0] = 0;

  for (let i = 1; i <= K; i++) {
    const target = expW[i - 1];
    for (let j = 0; j <= M_len; j++) {
      let bestCost = INF;
      let bestPrev = j;
      for (let p = 0; p <= j; p++) {
        if (dp[i - 1][p] >= INF) continue;
        const segW = pref[j] - pref[p];
        // Slight penalty for leaving a span completely empty when words remain
        const emptyPen = (p === j) ? target * 0.65 : 0;
        const pen = (i < K && j > p) ? cutPen[j] : 0;
        const cost = dp[i - 1][p] + Math.abs(segW - target) + emptyPen + pen;
        if (cost < bestCost) {
          bestCost = cost;
          bestPrev = p;
        }
      }
      dp[i][j] = bestCost;
      back[i][j] = bestPrev;
    }
  }

  const cuts = new Array(K + 1);
  cuts[K] = M_len;
  for (let i = K; i >= 1; i--) cuts[i - 1] = back[i][cuts[i]];

  const out = new Array(K);
  for (let i = 0; i < K; i++) {
    out[i] = words.slice(cuts[i], cuts[i + 1]).join(' ').trim();
  }
  return out;
}

/**
 * Snap millisecond-aligned words (`[{ word, start, end }]`) from
 * Qwen3-ForcedAligner-0.6B onto the window's Sortformer turn spans (`c0..c1`).
 * Keeps word order monotonic and nudges boundary-straddling onset words across
 * sentence-ending punctuation (`.?!`) out of the inter-span silence/padding gap
 * into the following span where they belong.
 */
function alignWordsToSpans(alignedWords, spans) {
  const list = Array.isArray(spans) ? spans : [];
  if (!list.length) return [];
  const buckets = list.map(() => []);
  let minIdx = 0;
  for (const item of (alignedWords || [])) {
    const word = String(item && (item.word || item.text) || '').trim();
    if (!word) continue;
    const s = Number(item.start != null ? item.start : item.start_time) || 0;
    const e = Number(item.end != null ? item.end : item.end_time) || s;
    const mid = 0.5 * (s + e);
    let bestIdx = minIdx;
    let bestDist = Infinity;
    for (let i = minIdx; i < list.length; i++) {
      const sp = list[i];
      const d = (mid >= sp.c0 && mid <= sp.c1) ? 0 : Math.min(Math.abs(mid - sp.c0), Math.abs(mid - sp.c1));
      if (d < bestDist) { bestDist = d; bestIdx = i; }
    }
    minIdx = bestIdx;
    buckets[bestIdx].push({ word, s, e, mid });
  }
  const endsSentence = w => /[.!?…]["'»”)\]]*$/.test(w);
  for (let i = 0; i + 1 < list.length; i++) {
    const cur = buckets[i];
    const next = buckets[i + 1];
    if (cur.length < 2 || !next.length) continue;
    const last = cur[cur.length - 1];
    const prev = cur[cur.length - 2];
    // Qwen3-ForcedAligner's 80 ms grid occasionally lands the first short word of
    // span i+1 inside the inter-span silence/padding gap; when preceded by sentence-ending
    // punctuation and sitting near the end of span i, snap it onto span i+1.
    if (endsSentence(prev.word) && !endsSentence(last.word) && last.mid >= list[i].c1 - 0.35) {
      next.unshift(cur.pop());
    }
  }
  return buckets.map(b => b.map(x => x.word).join(' ').trim());
}

/**
 * Pure-JS 3-way ROVER (word-level majority voting) fallback when no LLM
 * reconciler is enabled/available. Never invents words; picks 2-of-3 consensus.
 */
function normTokenKey(tok) {
  return String(tok || '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/’/g, "'")
    .replace(/[^\p{L}\p{N}']/gu, '');
}

function alignTokensToBackbone(bbKeys, otherRaw, otherKeys) {
  const n = bbKeys.length;
  const m = otherKeys.length;
  // Standard LCS DP over bounded window (~150 words -> ~22k ops, <1ms)
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      if (bbKeys[i] && bbKeys[i] === otherKeys[j]) dp[i][j] = dp[i + 1][j + 1] + 1;
      else dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
    }
  }
  const aligned = new Array(n).fill('');
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (bbKeys[i] && bbKeys[i] === otherKeys[j]) {
      aligned[i] = otherRaw[j];
      i++; j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      // Backbone word mismatched or deleted — check if next aligns as substitution
      if (i + 1 < n && j + 1 < m && dp[i + 1][j + 1] === dp[i][j] && dp[i + 1][j] === dp[i][j + 1]) {
        aligned[i] = otherRaw[j];
        i++; j++;
      } else {
        i++;
      }
    } else {
      j++;
    }
  }
  return aligned;
}

function rover3Way(hypA, hypB, hypC) {
  const aRaw = String(hypA || '').trim().split(/\s+/).filter(Boolean);
  const bRaw = String(hypB || '').trim().split(/\s+/).filter(Boolean);
  const cRaw = String(hypC || '').trim().split(/\s+/).filter(Boolean);
  if (!aRaw.length) return String(hypB || hypC || '').trim();
  if (!bRaw.length && !cRaw.length) return aRaw.join(' ');
  const aKey = aRaw.map(normTokenKey);
  const bKey = bRaw.map(normTokenKey);
  const cKey = cRaw.map(normTokenKey);
  const bAl = bRaw.length ? alignTokensToBackbone(aKey, bRaw, bKey) : new Array(aRaw.length).fill('');
  const cAl = cRaw.length ? alignTokensToBackbone(aKey, cRaw, cKey) : new Array(aRaw.length).fill('');
  const out = [];
  for (let i = 0; i < aRaw.length; i++) {
    const cands = [
      { tok: aRaw[i], k: aKey[i], w: 1.05 },
      { tok: bAl[i], k: normTokenKey(bAl[i]), w: 1.0 },
      { tok: cAl[i], k: normTokenKey(cAl[i]), w: 0.95 },
    ];
    const scores = new Map();
    const rep = new Map();
    for (const c of cands) {
      // Empty string "" also casts a deletion vote when 2/3 models omitted/merged this slot
      scores.set(c.k, (scores.get(c.k) || 0) + c.w);
      if (!rep.has(c.k) || c.tok.length > rep.get(c.k).length) rep.set(c.k, c.tok);
    }
    let bestK = aKey[i], bestS = -1;
    for (const [k, s] of scores.entries()) {
      if (s > bestS) { bestS = s; bestK = k; }
    }
    if (bestK) out.push(rep.get(bestK) || aRaw[i]);
  }
  return out.join(' ').trim();
}

/**
 * Group speaker windows into chronological dialogue blocks (~5 min each) so
 * even multi-hour meetings stay well inside LLM reconciliation token limits
 * while keeping both sides of every exchange visible together.
 */
function groupWindowsForReconciliation(windows, blockSpanSec = RECONCILE_BLOCK_SPAN_SEC) {
  const sorted = [...(windows || [])].sort((a, b) => a.t0 - b.t0);
  if (!sorted.length) return [];
  const blocks = [];
  let cur = [];
  let blockStart = sorted[0].t0;
  for (const w of sorted) {
    if (cur.length && (w.t0 - blockStart) > blockSpanSec) {
      blocks.push(cur);
      cur = [];
      blockStart = w.t0;
    }
    cur.push(w);
  }
  if (cur.length) blocks.push(cur);
  return blocks;
}

/**
 * Deterministic fallback when no LLM / background AI is configured or available,
 * so Enhance always returns a useful structured view preserving human notes.
 */
function fallbackEnhanced(meeting, rawNotes, turns, recipe) {
  const humanBullets = String(rawNotes || '')
    .split(/\r?\n/)
    .map(l => l.replace(/^\s*[-*•]\s*/, '').trim())
    .filter(l => l.length >= 2 && !/^#+\s/.test(l));
  const merged = M.mergeTranscriptTurns(turns);
  const sections = [];
  if (humanBullets.length) {
    sections.push({
      heading: 'Your notes',
      items: humanBullets.map(text => ({ kind: 'human', text, quoteRef: null })),
    });
  }
  if (merged.length) {
    const highlights = merged.slice(0, 12).map(t => ({
      kind: 'ai',
      text: `${t.speakerName}: ${t.text.slice(0, 260)}${t.text.length > 260 ? '…' : ''}`,
      quoteRef: { t0: t.t0, speaker: t.speakerName, turnId: t.id },
    }));
    sections.push({ heading: 'Transcript highlights', items: highlights });
  }
  const speakers = [...new Set(merged.map(t => t.speakerName))];
  const summary = merged.length
    ? `${M.formatDuration(meeting.durationSec || 0)} conversation${speakers.length ? ' with ' + speakers.join(', ') : ''} (${merged.length} turns).`
    : (humanBullets.length ? 'Human notes recorded; no transcript captured.' : 'Empty meeting.');
  return M.normalizeEnhanced({ title: meeting.title, summary, sections, decisions: [], action_items: [] }, { recipe, model: 'fallback', rawNotes });
}

// ---- Pipeline Factory ------------------------------------------------------

function createMeetingPipeline({
  meetingsOp,
  getSpeechUrl = () => '',
  getSpeakerUrl = () => '',
  getSttConfig = null,
  getDiarizationConfig = null,
  getSelfPrints = () => [],
  aiProgram = null,
  backgroundAllowed = () => false,
  programPerson = p => p && p.name,
  broadcast = () => {},
  notifyDesktop = () => {},
  indexMeeting = () => {},
  projectAboutList = () => [],
  log = (...a) => console.error('[meetings]', ...a),
}) {
  const liveStates = new Map(); // `${lib.root}|${id}` -> { clusters: [] }
  const activeFinalizers = new Map();
  const activeRefiners = new Map();
  let pass2Queue = Promise.resolve();

  function keyOf(lib, id) { return `${lib.root}|${id}`; }

  function sttConfigFor(userId) {
    if (typeof getSttConfig === 'function') return getSttConfig(userId);
    const url = String(getSpeechUrl(userId) || '').trim().replace(/\/+$/, '');
    if (!url) return { provider: 'none', configured: false, url: '', model: '' };
    return { provider: 'local-parakeet', configured: true, url, model: 'parakeet-tdt-0.6b-v3' };
  }

  function diarConfig() {
    if (typeof getDiarizationConfig === 'function') return getDiarizationConfig();
    const url = String(getSpeakerUrl() || '').trim().replace(/\/+$/, '');
    if (!url) return { provider: 'none', configured: false, url: '' };
    return { provider: 'local-speaker', configured: true, url };
  }

  async function transcribePcm(pcm, userId) {
    if (!pcm || pcm.length < MIN_SPEECH_BYTES) return '';
    const cfg = sttConfigFor(userId);
    if (!cfg || !cfg.configured || cfg.provider === 'none') return '';
    if (cfg.provider === 'local-parakeet') {
      return postPcm(cfg.url.replace(/\/+$/, '') + '/transcribe', pcm, { timeoutMs: 90000 });
    }
    const r = await aiProviders.transcribeAudio(cfg, pcm, { timeoutMs: 120000 });
    return String((r && r.text) || '').trim();
  }

  async function embedPcm(pcm) {
    const cfg = diarConfig();
    if (!cfg || !cfg.configured || cfg.provider !== 'local-speaker' || !pcm || pcm.length < MIN_EMBED_BYTES) return null;
    try {
      const r = await postPcm(cfg.url.replace(/\/+$/, '') + '/embed', pcm, { timeoutMs: 20000, expectJson: true });
      return r && VC.isEmbedding(r.embedding) ? r.embedding : null;
    } catch (e) {
      log('embed warn:', e.message);
      return null;
    }
  }

  async function diarizePcm(pcm, userId = null) {
    const cfg = diarConfig();
    if (!cfg || !cfg.configured || cfg.provider === 'none' || !pcm || pcm.length < BYTES_PER_SEC) return null;
    try {
      if (cfg.provider === 'local-speaker') {
        return await postPcm(cfg.url.replace(/\/+$/, '') + '/diarize', pcm, { timeoutMs: 10 * 60 * 1000, expectJson: true });
      }
      if (cfg.provider === 'provider-native') {
        return await aiProviders.diarizeAudio(cfg, pcm, { sttConfig: sttConfigFor(userId) });
      }
      return null;
    } catch (e) {
      log('diarize warn:', e.message);
      return null;
    }
  }

  async function speakerHealth() {
    const cfg = diarConfig();
    if (!cfg || !cfg.configured || cfg.provider !== 'local-speaker') return null;
    try {
      return await requestJson(cfg.url.replace(/\/+$/, '') + '/health', { method: 'GET', timeoutMs: 4000 });
    } catch {
      return null;
    }
  }

  async function runAsrEnsemble(windows) {
    const cfg = diarConfig();
    if (!cfg || !cfg.configured || cfg.provider !== 'local-speaker' || !windows.length) return null;
    const clips = windows.map(w => ({
      key: w.key,
      pcmBase64: w.pcm.toString('base64'),
      language: '',
    }));
    return requestJson(cfg.url.replace(/\/+$/, '') + '/asr-ensemble', {
      method: 'POST',
      body: { clips },
      timeoutMs: 12 * 60 * 1000,
    });
  }

  async function runForcedAlign(items) {
    const cfg = diarConfig();
    if (!cfg || !cfg.configured || cfg.provider !== 'local-speaker' || !items.length) return null;
    return requestJson(cfg.url.replace(/\/+$/, '') + '/align', {
      method: 'POST',
      body: { items },
      timeoutMs: 4 * 60 * 1000,
    });
  }

  /**
   * Ingest one live PCM chunk from Spark / browser capture.
   * Always spools audio; if `isSpeech` is true, runs Parakeet + TitaNet live
   * and broadcasts the new turn immediately.
   */
  async function ingestChunk(lib, id, { track = 'mic', pcm, startSec = 0, endSec = 0, isSpeech = true, appendAudio = true } = {}) {
    const buf = Buffer.isBuffer(pcm) ? pcm : Buffer.from(String(pcm || ''), 'base64');
    if (!buf.length) return { ok: true, turn: null };
    if (appendAudio) {
      await meetingsOp(lib, 'appendAudio', id, track, buf, { startSec });
    }
    if (!isSpeech || buf.length < MIN_SPEECH_BYTES) return { ok: true, turn: null };

    const [text, embedding] = await Promise.all([
      transcribePcm(buf, lib.person.id).catch(e => { log('live asr warn:', e.message); return ''; }),
      buf.length >= MIN_EMBED_BYTES ? embedPcm(buf) : Promise.resolve(null),
    ]);
    const cleaned = String(text || '').trim();
    if (!cleaned) return { ok: true, turn: null };

    const k = keyOf(lib, id);
    let ls = liveStates.get(k);
    if (!ls) { ls = { clusters: [] }; liveStates.set(k, ls); }

    const dir = await meetingsOp(lib, 'getVoices').catch(() => VC.emptyDirectory());
    const selfPrints = getSelfPrints(lib.person.id) || [];
    const who = VC.matchLiveSegment(dir, ls, embedding, {
      track,
      selfName: (lib.person && lib.person.name) || 'Me',
      selfPrints,
    });

    const dur = buf.length / BYTES_PER_SEC;
    const t0 = Math.max(0, Number(startSec) || 0);
    const t1 = Math.max(t0 + 0.1, Number(endSec) || (t0 + dur));
    const turn = await meetingsOp(lib, 'appendTurn', id, {
      t0,
      t1,
      track,
      localSpeaker: who.liveCluster,
      clusterId: who.clusterId,
      speakerName: who.name,
      confidence: who.confidence,
      score: who.score,
      text: cleaned,
      live: true,
    });
    if (turn) broadcast(lib.person.id, { type: 'meetings', action: 'turn', id, turn });
    return { ok: true, turn };
  }

  /**
   * Run Granola-style AI Enhance using the chosen recipe, preserving human
   * raw notes verbatim and marking AI-expanded details separately.
   */
  async function enhanceMeeting(lib, id, { recipe = null, customPrompt = '', automatic = false } = {}) {
    const data = await meetingsOp(lib, 'get', id, { transcript: true });
    const meeting = data.meeting;
    const rawNotes = data.rawNotes || '';
    const turns = data.transcript || [];
    const chosenRecipe = M.recipeById(recipe || meeting.recipe || M.DEFAULT_RECIPE);

    if (!rawNotes.trim() && !turns.length) {
      const fb = fallbackEnhanced(meeting, rawNotes, turns, chosenRecipe.id);
      const saved = await meetingsOp(lib, 'saveEnhanced', id, { json: fb, recipe: chosenRecipe.id });
      broadcast(lib.person.id, { type: 'meetings', action: 'enhanced', id });
      return saved;
    }

    const transcriptText = M.renderTranscriptMarkdown(meeting, turns, { maxChars: 90000 });
    const speakersList = [...new Set(Object.values(meeting.speakers || {}).map(s => s.name).filter(Boolean))].join(', ');
    let enhanced = null;

    if (aiProgram && (!automatic || backgroundAllowed('memory') || backgroundAllowed('names'))) {
      try {
        const res = await aiProgram('meeting_enhance', {
          current_title: meeting.title || 'Meeting',
          source: meeting.sourceApp || '',
          speakers: speakersList || 'Unknown',
          recipe_name: chosenRecipe.name,
          recipe_guidance: customPrompt ? `${chosenRecipe.guidance}\nAdditional focus: ${customPrompt}` : chosenRecipe.guidance,
          human_notes: rawNotes.trim() || '(none written during meeting)',
          transcript: transcriptText || '(no transcript)',
        }, {
          automatic,
          background: automatic ? 'names' : null,
          thinking: 'off',
          timeoutMs: 120000,
          person: lib.person.id,
          caller: { user: programPerson(lib.person) },
        });
        enhanced = M.normalizeEnhanced(res && res.outputs, {
          recipe: chosenRecipe.id,
          model: res && res.model,
          rawNotes,
        });
      } catch (e) {
        log('enhance AI warn:', e.message);
      }
    }
    if (!enhanced) {
      enhanced = fallbackEnhanced(meeting, rawNotes, turns, chosenRecipe.id);
    }
    const saved = await meetingsOp(lib, 'saveEnhanced', id, {
      json: enhanced,
      recipe: chosenRecipe.id,
      titleIfGeneric: enhanced.suggestedTitle,
    });
    try { await indexMeeting(lib, saved.meeting.id); } catch (e) { log('index warn:', e.message); }
    broadcast(lib.person.id, { type: 'meetings', action: 'enhanced', id });
    return saved;
  }

  /**
   * Build turns for one set of per-speaker windows given window->per-span text map.
   */
  function materializeWindowTurns(windows, textsByKey, speakersMap) {
    const out = [];
    for (const w of windows) {
      const spanTexts = textsByKey.get(w.key) || [];
      const spk = speakersMap && speakersMap[w.localKey];
      for (let i = 0; i < w.spans.length; i++) {
        const sp = w.spans[i];
        const text = String(spanTexts[i] || '').trim();
        if (!text) continue;
        const suffix = w.track === 'mic' ? 'mic' : 'sys';
        const turn = {
          id: `t_${Math.round(sp.t0 * 1000)}_${suffix}_${i}`,
          t0: sp.t0,
          t1: sp.t1,
          track: w.track,
          localSpeaker: w.speaker,
          text,
          live: false,
        };
        if (spk) {
          turn.clusterId = spk.clusterId;
          turn.speakerName = spk.name;
          turn.confidence = spk.confidence;
          turn.score = spk.score;
        }
        out.push(turn);
      }
    }
    out.sort((a, b) => (a.t0 || 0) - (b.t0 || 0));
    return out;
  }

  /**
   * Pass 2 (background, serialized on GPU 1):
   *   1. Run Qwen3-ASR-1.7B + Whisper-large-v3-turbo locally on Pass-1 PCM windows
   *   2. Reconcile all 3 hypotheses across tracks (zero-audio text LLM via
   *      `meeting_reconcile`, or deterministic 3-way ROVER fallback if AI off)
   *   3. Snap reconciled text to exact millisecond Sortformer spans with
   *      Qwen3-ForcedAligner-0.6B (or sentence-DP fallback)
   *   4. Race-safely commit upgraded transcript (preserving user speaker renames
   *      and raw notes) + re-enhance + re-index + broadcast `refined`.
   */
  function schedulePass2Refinement(lib, id, { windows, pass1Texts, autoEnhance, recipe, isReprocess }) {
    const k = keyOf(lib, id);
    const run = async () => {
      try {
        const ens = await runAsrEnsemble(windows);
        if (!ens || !ens.ok || !ens.results) {
          await meetingsOp(lib, 'update', id, { transcriptRefining: false }).catch(() => {});
          return null;
        }
        const dominantLang = String(ens.dominantLanguage || '').trim();
        const modelsUsed = ['parakeet-tdt-0.6b-v3', 'qwen3-asr-1.7b', 'whisper-large-v3-turbo'];

        // Re-fetch latest meeting state right before reconciliation (also gives latest speaker names!)
        let curData;
        try {
          curData = await meetingsOp(lib, 'get', id, { transcript: false });
        } catch {
          return null; // deleted while GPU pass ran
        }
        if (!curData || !curData.meeting || curData.meeting.status === 'discarded') return null;
        const latestSpeakers = curData.meeting.speakers || {};

        // Step 2.2: Zero-audio cross-track phonetic reconciliation in chronological dialogue blocks
        const reconciledByKey = new Map();
        const canAi = !!(aiProgram && (!(!isReprocess) || backgroundAllowed('memory') || backgroundAllowed('names')));
        const blocks = groupWindowsForReconciliation(windows);
        let reconcileModel = null;

        for (const block of blocks) {
          let blockOk = false;
          if (canAi) {
            try {
              const spkSummary = [...new Set(block.map(w => {
                const sp = latestSpeakers[w.localKey];
                const nm = (sp && sp.name) || (w.track === 'mic' ? 'Speaker A' : w.speaker);
                return `${w.key}: ${nm} (${w.track}, ${M.formatTime(w.t0)}-${M.formatTime(w.t1)})`;
              }))].join('\n');

              const winLines = [];
              for (const w of block) {
                const sp = latestSpeakers[w.localKey];
                const nm = (sp && sp.name) || w.speaker;
                const pkText = pass1Texts.get(w.key) || '';
                const r = ens.results[w.key] || {};
                const qText = String(r.qwen3 || '').trim();
                const whText = String(r.whisper || '').trim();
                winLines.push(`=== Window ${w.key} · ${nm} (${w.track}, ${M.formatTime(w.t0)}-${M.formatTime(w.t1)}) ===`);
                winLines.push(`  [Parakeet-TDT-v3]: ${pkText}`);
                if (qText) winLines.push(`  [Qwen3-ASR-1.7B]: ${qText}`);
                if (whText) winLines.push(`  [Whisper-large-v3-turbo]: ${whText}`);
                winLines.push('');
              }

              const aiRes = await aiProgram('meeting_reconcile', {
                speakers: spkSummary,
                windows: winLines.join('\n'),
              }, {
                automatic: !isReprocess,
                background: !isReprocess ? 'names' : null,
                thinking: 'off',
                timeoutMs: 120000,
                person: lib.person.id,
                caller: { user: programPerson(lib.person) },
              });
              const list = aiRes && aiRes.outputs && Array.isArray(aiRes.outputs.reconciled) ? aiRes.outputs.reconciled : [];
              const got = new Map();
              for (const item of list) {
                if (item && typeof item.key === 'string' && typeof item.text === 'string' && item.text.trim()) {
                  got.set(item.key.trim(), item.text.trim());
                }
              }
              if (got.size > 0) {
                for (const w of block) {
                  if (got.has(w.key)) reconciledByKey.set(w.key, got.get(w.key));
                }
                if (aiRes && aiRes.model) reconcileModel = aiRes.model;
                blockOk = true;
              }
            } catch (e) {
              log('pass2 reconcile AI warn:', e.message);
            }
          }
          // Fill any missing window (or whole block when AI off/errored) with deterministic 3-way ROVER
          for (const w of block) {
            if (!reconciledByKey.has(w.key)) {
              const r = ens.results[w.key] || {};
              reconciledByKey.set(w.key, rover3Way(pass1Texts.get(w.key) || '', r.qwen3 || '', r.whisper || ''));
            }
          }
          if (!blockOk && !reconcileModel) reconcileModel = 'rover-3way';
        }
        if (reconcileModel) modelsUsed.push(reconcileModel);

        // Step 2.3: Millisecond word alignment via Qwen3-ForcedAligner-0.6B (only multi-span windows need it!)
        const multiSpanWindows = windows.filter(w => w.spans.length > 1 && (reconciledByKey.get(w.key) || '').trim());
        let alignedWordsByKey = {};
        if (multiSpanWindows.length) {
          try {
            const alignRes = await runForcedAlign(multiSpanWindows.map(w => ({
              key: w.key,
              pcmBase64: w.pcm.toString('base64'),
              text: reconciledByKey.get(w.key),
              language: (ens.results[w.key] && ens.results[w.key].language) || dominantLang || 'English',
            })));
            if (alignRes && alignRes.ok && alignRes.results) {
              alignedWordsByKey = alignRes.results;
              modelsUsed.push('qwen3-forced-aligner-0.6b');
            }
          } catch (e) {
            log('pass2 align warn (using sentence-DP fallback):', e.message);
          }
        }

        // Map each window's reconciled text back onto its Sortformer turn spans
        const spanTextsByKey = new Map();
        for (const w of windows) {
          const text = reconciledByKey.get(w.key) || '';
          const aligned = alignedWordsByKey[w.key];
          if (w.spans.length > 1 && Array.isArray(aligned) && aligned.length) {
            spanTextsByKey.set(w.key, alignWordsToSpans(aligned, w.spans));
          } else {
            spanTextsByKey.set(w.key, partitionTranscriptToSpans(text, w.spans));
          }
        }

        // Step 2.4: Race-safe commit — re-read latest meeting & voices so we NEVER clobber
        // a speaker rename, project link, or discard made while Pass 2 was running!
        let fresh;
        try {
          fresh = await meetingsOp(lib, 'get', id, { transcript: false });
        } catch {
          return null;
        }
        if (!fresh || !fresh.meeting || fresh.meeting.status === 'discarded') return null;

        const dir = await meetingsOp(lib, 'getVoices').catch(() => VC.emptyDirectory());
        const voiceById = new Map((dir.voices || []).map(v => [v.id, v]));
        const freshSpeakers = {};
        for (const [lk, sp] of Object.entries(fresh.meeting.speakers || {})) {
          const v = sp && sp.clusterId ? voiceById.get(sp.clusterId) : null;
          freshSpeakers[lk] = v ? { ...sp, name: VC.displayNameOf(v), named: !!v.name } : { ...sp };
        }

        const refinedTurns = materializeWindowTurns(windows, spanTextsByKey, freshSpeakers);
        if (refinedTurns.length) {
          await meetingsOp(lib, 'replaceTranscript', id, refinedTurns, freshSpeakers);
        }
        const updated = await meetingsOp(lib, 'update', id, {
          transcriptStage: 'pass2',
          transcriptRefining: false,
          transcriptModels: modelsUsed,
        });

        if (autoEnhance && (refinedTurns.length || (fresh.rawNotes && fresh.rawNotes.trim()))) {
          await enhanceMeeting(lib, id, { recipe: recipe || fresh.meeting.recipe, automatic: !isReprocess });
        } else {
          try { await indexMeeting(lib, id); } catch (e) { log('index warn:', e.message); }
        }
        const finalMeta = await meetingsOp(lib, 'get', id, { transcript: false }).then(d => d.meeting).catch(() => updated);
        broadcast(lib.person.id, { type: 'meetings', action: 'refined', id, meeting: finalMeta });
        return finalMeta;
      } catch (e) {
        log('pass2 refine warn:', e.message);
        await meetingsOp(lib, 'update', id, { transcriptRefining: false }).catch(() => {});
        broadcast(lib.person.id, { type: 'meetings', action: 'updated', id });
        return null;
      } finally {
        activeRefiners.delete(k);
      }
    };

    // Serialize Pass-2 GPU jobs strictly one-at-a-time so two simultaneous call
    // completions never compete for GPU 1 VRAM.
    const chained = pass2Queue.then(run, run);
    pass2Queue = chained.catch(() => {});
    activeRefiners.set(k, chained);
    return chained;
  }

  /**
   * Post-meeting refinement pipeline (2-pass progressive):
   *  Pass 1 (immediate, <1s, 0 extra VRAM, 100% local):
   *    1. Diarize `system` + `mic` via Sortformer + TitaNet.
   *    2. Concatenate per-speaker speech windows (`pad 0.20s`, `gap 0.45s`)
   *       and transcribe each window in one full-context Parakeet call.
   *    3. Partition words onto Sortformer turns via sentence-boundary DP.
   *    4. Match against persistent Voice Directory & extract 5s samples.
   *    5. Compress dual-track audio & run initial Granola Enhance -> READY!
   *  Pass 2 (automatic background upgrade, zero audio leaves host):
   *    6. Run local Qwen3-ASR-1.7B + Whisper-large-v3-turbo on Pass-1 windows,
   *       reconcile all 3 hypotheses across tracks via `meeting_reconcile`
   *       (text-only!), snap words to exact millisecond timestamps via
   *       Qwen3-ForcedAligner-0.6B, and refresh transcript + enhanced notes.
   */
  async function finalizeMeeting(lib, id, {
    keepAudio = true,
    autoEnhance = true,
    refineTranscript = true,
    waitForPass2 = false,
    recipe = null,
    isReprocess = false,
  } = {}) {
    const k = keyOf(lib, id);
    if (activeFinalizers.has(k)) return activeFinalizers.get(k);

    const job = (async () => {
      try {
        await meetingsOp(lib, 'update', id, {
          status: 'processing',
          ...(isReprocess ? {} : { endedAt: new Date().toISOString() }),
          problem: null,
          transcriptRefining: false,
        });
        broadcast(lib.person.id, { type: 'meetings', action: 'processing', id });

        const before = await meetingsOp(lib, 'get', id, { transcript: true });
        const selfName = (lib.person && lib.person.name) || 'Me';
        const selfPrints = getSelfPrints(lib.person.id) || [];

        const [micPcm, sysPcm] = await Promise.all([
          meetingsOp(lib, 'readAudioPcm', id, 'mic').catch(() => null),
          meetingsOp(lib, 'readAudioPcm', id, 'system').catch(() => null),
        ]);

        const hasSys = !!(sysPcm && sysPcm.length >= BYTES_PER_SEC);
        const hasMic = !!(micPcm && micPcm.length >= BYTES_PER_SEC);

        const sttCfg = sttConfigFor(lib.person.id);
        const dCfg = diarConfig();
        const sttReady = !!(sttCfg && sttCfg.configured && sttCfg.provider !== 'none');

        const buildWholeTrackSegments = (pcm, speakerId) => {
          const totalSecs = pcm.length / BYTES_PER_SEC;
          const out = [];
          for (let s = 0; s < totalSecs; s += MAX_WINDOW_SPEECH_SEC) {
            const e = Math.min(totalSecs, s + MAX_WINDOW_SPEECH_SEC);
            if (e - s >= 0.25) out.push({ start: s, end: e, speaker: speakerId, overlap: false });
          }
          return out;
        };

        const localSpeakers = [];
        const allWindows = [];
        const fallbackTurns = [];

        // ---- Track 1: system (remote call participants) ----
        let sysDiarized = false;
        let sysDiarRan = false;
        const liveSysTurns = before.transcript.filter(x => x.track === 'system');
        if (hasSys) {
          const diar = await diarizePcm(sysPcm, lib.person.id);
          if (diar && Array.isArray(diar.speakers) && Array.isArray(diar.segments)) {
            sysDiarRan = true;
            if (diar.speakers.length && diar.segments.length) {
              sysDiarized = true;
              for (const s of diar.speakers) {
                localSpeakers.push({ ...s, track: 'system', assumeSelf: false });
              }
              if (diar.hasProviderText) {
                diar.segments.forEach((seg, idx) => {
                  const text = String(seg.text || '').trim();
                  if (!text) return;
                  fallbackTurns.push({
                    id: `t_${Math.round((seg.start || 0) * 1000)}_sys_${idx}`,
                    t0: Math.round(Number(seg.start || 0) * 100) / 100,
                    t1: Math.round(Number(seg.end || seg.start || 0) * 100) / 100,
                    track: 'system',
                    localSpeaker: seg.speaker || 'speaker_0',
                    localKey: `system:${seg.speaker || 'speaker_0'}`,
                    text,
                    live: false,
                  });
                });
              } else {
                allWindows.push(...buildSpeakerAudioWindows(sysPcm, diar.segments, { track: 'system' }));
              }
            }
          }
        }
        // Fallback: keep live system turns ONLY if the diarizer wasn't available/failed,
        // or transcribe the track cleanly when diarization is off (dual-track Me vs Remote).
        if (!sysDiarized && !sysDiarRan) {
          if (liveSysTurns.length) {
            const sysTalk = liveSysTurns.reduce((n, t) => n + Math.max(0.2, (t.t1 || 0) - (t.t0 || 0)), 0);
            const firstKey = liveSysTurns[0].localSpeaker || liveSysTurns[0].clusterId || 'speaker_0';
            if (dCfg.provider === 'none') {
              localSpeakers.push({
                id: firstKey,
                track: 'system',
                assumeSelf: false,
                talkSecs: Math.round(sysTalk * 10) / 10,
                cleanSecs: Math.round(sysTalk * 10) / 10,
                turnCount: liveSysTurns.length,
                consistency: 0.7,
                embedding: null,
                sample: { start: liveSysTurns[0].t0 || 0, end: Math.min(liveSysTurns[0].t1 || 5, (liveSysTurns[0].t0 || 0) + 5.5) },
              });
            }
            for (const t of liveSysTurns) {
              fallbackTurns.push({ ...t, live: false, localKey: `system:${t.localSpeaker || t.clusterId || 'speaker_0'}` });
            }
          } else if (hasSys && sttReady) {
            const segs = buildWholeTrackSegments(sysPcm, 'speaker_0');
            const dur = Math.round((sysPcm.length / BYTES_PER_SEC) * 10) / 10;
            localSpeakers.push({
              id: 'speaker_0',
              track: 'system',
              assumeSelf: false,
              talkSecs: dur,
              cleanSecs: dur,
              turnCount: segs.length,
              consistency: 0.7,
              embedding: null,
              sample: { start: 0, end: Math.min(dur, 5.5) },
            });
            allWindows.push(...buildSpeakerAudioWindows(sysPcm, segs, { track: 'system' }));
          }
        }

        // ---- Track 2: mic (you on dual-track calls, or room speakers if single-track) ----
        let micDiarized = false;
        const liveMicTurns = before.transcript.filter(x => x.track === 'mic');
        if (hasMic) {
          const diar = await diarizePcm(micPcm, lib.person.id);
          if (diar && Array.isArray(diar.speakers) && diar.speakers.length && Array.isArray(diar.segments) && diar.segments.length) {
            micDiarized = true;
            if (!hasSys) {
              // Single-track in-person room conversation: separate everyone in the room
              for (const s of diar.speakers) {
                localSpeakers.push({
                  ...s,
                  track: 'mic',
                  assumeSelf: diar.speakers.length === 1,
                });
              }
              if (diar.hasProviderText) {
                diar.segments.forEach((seg, idx) => {
                  const text = String(seg.text || '').trim();
                  if (!text) return;
                  fallbackTurns.push({
                    id: `t_${Math.round((seg.start || 0) * 1000)}_mic_${idx}`,
                    t0: Math.round(Number(seg.start || 0) * 100) / 100,
                    t1: Math.round(Number(seg.end || seg.start || 0) * 100) / 100,
                    track: 'mic',
                    localSpeaker: seg.speaker || 'speaker_0',
                    localKey: `mic:${seg.speaker || 'speaker_0'}`,
                    text,
                    live: false,
                  });
                });
              } else {
                allWindows.push(...buildSpeakerAudioWindows(micPcm, diar.segments, { track: 'mic' }));
              }
            } else {
              // Dual-track call: mic belongs to self; collapse all speech intervals so offline
              // uploads & reprocessing get full-context per-cluster ASR too!
              const collapsed = collapseSegmentsToSingleSpeaker(diar.segments, 'self');
              const primary = [...diar.speakers].sort((a, b) => (b.cleanSecs || b.talkSecs || 0) - (a.cleanSecs || a.talkSecs || 0))[0];
              const talkSecs = collapsed.reduce((n, g) => n + Math.max(0.2, g.end - g.start), 0);
              localSpeakers.push({
                id: 'self',
                track: 'mic',
                assumeSelf: true,
                talkSecs: Math.round(talkSecs * 10) / 10,
                cleanSecs: Math.round(talkSecs * 10) / 10,
                turnCount: collapsed.length,
                consistency: (primary && primary.consistency) || 0.8,
                embedding: (primary && primary.embedding) || null,
                sample: (primary && primary.sample) || (collapsed.length ? { start: collapsed[0].start, end: Math.min(collapsed[0].end, collapsed[0].start + 5.5) } : null),
              });
              if (diar.hasProviderText) {
                diar.segments.forEach((seg, idx) => {
                  const text = String(seg.text || '').trim();
                  if (!text) return;
                  fallbackTurns.push({
                    id: `t_${Math.round((seg.start || 0) * 1000)}_mic_${idx}`,
                    t0: Math.round(Number(seg.start || 0) * 100) / 100,
                    t1: Math.round(Number(seg.end || seg.start || 0) * 100) / 100,
                    track: 'mic',
                    localSpeaker: 'self',
                    localKey: 'mic:self',
                    text,
                    live: false,
                  });
                });
              } else {
                allWindows.push(...buildSpeakerAudioWindows(micPcm, collapsed, { track: 'mic' }));
              }
            }
          }
        }
        if (!micDiarized) {
          // Diarizer unavailable or off: preserve live mic turns, or transcribe mic track cleanly on upload/import
          if (liveMicTurns.length) {
            const micTalk = liveMicTurns.reduce((n, t) => n + Math.max(0.2, (t.t1 || 0) - (t.t0 || 0)), 0);
            let micEmb = null;
            if (hasMic) {
              const firstLong = liveMicTurns.find(t => (t.t1 - t.t0) >= 2.0) || liveMicTurns[0];
              const clip = slicePcm(micPcm, firstLong.t0, Math.min(firstLong.t1, firstLong.t0 + 15), 0.1);
              if (clip.length >= MIN_EMBED_BYTES) micEmb = await embedPcm(clip);
            }
            localSpeakers.push({
              id: 'self',
              track: 'mic',
              assumeSelf: true,
              talkSecs: micTalk,
              cleanSecs: micTalk,
              turnCount: liveMicTurns.length,
              consistency: 0.75,
              embedding: micEmb,
              sample: { start: liveMicTurns[0].t0, end: Math.min(liveMicTurns[0].t1, liveMicTurns[0].t0 + 5.5) },
            });
            for (const t of liveMicTurns) {
              fallbackTurns.push({
                ...t,
                localSpeaker: 'self',
                localKey: 'mic:self',
                clusterId: 'v_self',
                speakerName: selfName,
                live: false,
              });
            }
          } else if (hasMic && sttReady) {
            const segs = buildWholeTrackSegments(micPcm, 'self');
            const dur = Math.round((micPcm.length / BYTES_PER_SEC) * 10) / 10;
            localSpeakers.push({
              id: 'self',
              track: 'mic',
              assumeSelf: true,
              talkSecs: dur,
              cleanSecs: dur,
              turnCount: segs.length,
              consistency: 0.75,
              embedding: null,
              sample: { start: 0, end: Math.min(dur, 5.5) },
            });
            allWindows.push(...buildSpeakerAudioWindows(micPcm, segs, { track: 'mic' }));
          }
        }

        // ---- Pass 1 ASR: Per-cluster Parakeet v3 (1 call per speaker window -> ~0.57s!) ----
        const pass1Texts = new Map();
        const pass1SpanTexts = new Map();
        for (const w of allWindows) {
          const text = await transcribePcm(w.pcm, lib.person.id).catch(e => { log('pass1 asr warn:', e.message); return ''; });
          const cleaned = String(text || '').trim();
          pass1Texts.set(w.key, cleaned);
          pass1SpanTexts.set(w.key, partitionTranscriptToSpans(cleaned, w.spans));
        }

        // ---- Cross-meeting Voice Directory assignment & 5s sample extraction ----
        let speakersMap = before.meeting.speakers || {};
        if (localSpeakers.length) {
          const curVoices = await meetingsOp(lib, 'getVoices').catch(() => VC.emptyDirectory());
          const assigned = VC.assignMeetingClusters(curVoices, id, localSpeakers, { selfName, selfPrints });
          for (const sjob of assigned.sampleJobs) {
            try {
              const sampleInfo = await meetingsOp(lib, 'extractSample', id, sjob.track, sjob.start, sjob.end, sjob.voiceId);
              if (sampleInfo) {
                const v = assigned.dir.voices.find(x => x.id === sjob.voiceId);
                if (v) v.sample = sampleInfo;
              }
            } catch (e) {
              log('sample extract warn:', e.message);
            }
          }
          await meetingsOp(lib, 'saveVoices', assigned.dir);
          speakersMap = assigned.speakers;
        }

        const refinedTurns = materializeWindowTurns(allWindows, pass1SpanTexts, speakersMap);
        for (const t of fallbackTurns) {
          const spk = speakersMap[t.localKey];
          if (spk) {
            t.clusterId = spk.clusterId;
            t.speakerName = spk.name;
            t.confidence = spk.confidence;
            t.score = spk.score;
          }
          delete t.localKey;
          refinedTurns.push(t);
        }
        refinedTurns.sort((a, b) => (a.t0 || 0) - (b.t0 || 0));
        await meetingsOp(lib, 'replaceTranscript', id, refinedTurns, speakersMap);

        // ---- Compress dual-track audio (~15 MB/hr) & clear spool ----
        if (!isReprocess) {
          await meetingsOp(lib, 'finalizeAudio', id, { keepAudio });
        }

        // ---- Suggest matching Chattering projects (stays private in inbox until linked) ----
        try {
          const projects = projectAboutList(lib.person);
          const docText = [
            before.meeting.title,
            before.meeting.windowTitle,
            before.rawNotes,
            refinedTurns.slice(0, 60).map(t => t.text).join(' '),
          ].filter(Boolean).join('\n');
          const guessed = M.guessProjects(docText, projects);
          if (guessed.suggestions.length) {
            await meetingsOp(lib, 'update', id, { suggestedProjects: guessed.suggestions });
          }
        } catch (e) {
          log('project guess warn:', e.message);
        }

        // ---- Initial Granola Enhance (on Pass 1 transcript) ----
        if (autoEnhance && (refinedTurns.length || (before.rawNotes && before.rawNotes.trim()))) {
          await enhanceMeeting(lib, id, { recipe, automatic: !isReprocess });
        }

        // Check whether Pass-2 local GPU ensemble is available on this host
        let willRefine = false;
        if (refineTranscript && allWindows.length > 0 && dCfg.provider === 'local-speaker' && sttCfg.provider === 'local-parakeet') {
          const h = await speakerHealth();
          willRefine = !!(h && h.asrEnsembleAvailable);
        }

        const primaryModelTag = !sttReady
          ? []
          : (sttCfg.provider === 'local-parakeet'
              ? ['parakeet-tdt-0.6b-v3']
              : [`${sttCfg.provider}/${sttCfg.model || 'default'}`]);
        const done = await meetingsOp(lib, 'update', id, {
          status: 'ready',
          transcriptStage: 'pass1',
          transcriptRefining: willRefine,
          transcriptModels: (allWindows.length || fallbackTurns.length) ? primaryModelTag : [],
        });
        try { await indexMeeting(lib, id); } catch (e) { log('index warn:', e.message); }
        liveStates.delete(k);
        broadcast(lib.person.id, { type: 'meetings', action: 'ready', id, meeting: done });
        notifyDesktop(lib.person.id, {
          title: `Meeting ready: ${done.title}`,
          body: done.summary || `${M.formatDuration(done.durationSec || 0)} · ${Object.keys(done.speakers || {}).length} speaker(s)`,
          url: `/#meetings=${encodeURIComponent(id)}`,
          tag: `meeting-ready:${id}`,
        });

        // ---- Launch Pass 2 automatically in background (zero audio leaves host) ----
        if (willRefine) {
          const p2 = schedulePass2Refinement(lib, id, {
            windows: allWindows,
            pass1Texts,
            autoEnhance,
            recipe,
            isReprocess,
          });
          if (waitForPass2) {
            const upgraded = await p2;
            if (upgraded) return upgraded;
          }
        }
        return done;
      } catch (e) {
        log('finalize error:', e.message);
        await meetingsOp(lib, 'update', id, { status: 'ready', transcriptRefining: false, problem: e.message }).catch(() => {});
        broadcast(lib.person.id, { type: 'meetings', action: 'error', id, error: e.message });
        throw e;
      } finally {
        activeFinalizers.delete(k);
      }
    })();

    activeFinalizers.set(k, job);
    return job;
  }

  return {
    ingestChunk,
    finalizeMeeting,
    enhanceMeeting,
    transcribePcm,
    embedPcm,
    diarizePcm,
    speakerHealth,
    clearLiveState: (lib, id) => liveStates.delete(keyOf(lib, id)),
    waitForRefinements: () => pass2Queue,
  };
}

module.exports = {
  createMeetingPipeline,
  groupDiarizedSegments,
  collapseSegmentsToSingleSpeaker,
  buildSpeakerAudioWindows,
  partitionTranscriptToSpans,
  alignWordsToSpans,
  rover3Way,
  groupWindowsForReconciliation,
  slicePcm,
  fallbackEnhanced,
};
