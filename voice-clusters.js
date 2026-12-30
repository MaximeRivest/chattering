'use strict';
// voice-clusters.js — persistent cross-meeting voice directory & clustering math
// (design/117). Pure, zero I/O: all file persistence happens in meetings-store.js
// under the person's own actor (design/106).
//
// Calibrated to TitaNet-large 192-dim cosine similarities measured on real AMI
// meetings (design/102):
//   - Same person, same channel (call↔call or mic↔mic), >= 2 s: typically 0.55–0.88.
//   - Same person across channels (headset↔table mic): typically 0.34–0.60.
//   - Different people: typically -0.10 to +0.24 (99th percentile ~0.32).
//
// To avoid the print drift uncovered in design/102, exemplars are only added from
// clean, non-overlapping speech >= MIN_EXEMPLAR_SECS with internal consistency
// >= MIN_EXEMPLAR_CONSISTENCY. Up to MAX_EXEMPLARS per voice are retained, preserving
// channel diversity (call vs mic) instead of blurring channels together.

const crypto = require('crypto');

const DIM = 192;
const MAX_EXEMPLARS = 6;
const MIN_EXEMPLAR_SECS = 2.5;
const MIN_EXEMPLAR_CONSISTENCY = 0.58;

// Matching thresholds (cosine similarity on unit 192-dim TitaNet vectors)
const THRESHOLDS = Object.freeze({
  selfSameChannel: 0.34,
  selfCrossChannel: 0.40,
  namedAutoSame: 0.44,
  namedAutoCross: 0.50,
  namedSuggestSame: 0.35,
  namedSuggestCross: 0.41,
  unnamedClusterSame: 0.44,
  unnamedClusterCross: 0.52,
  liveCluster: 0.45,
  mergeSuggestMin: 0.38,
});

function isEmbedding(v) {
  return Array.isArray(v) && v.length === DIM && v.every(x => typeof x === 'number' && Number.isFinite(x));
}

function unit(v) {
  let sum = 0;
  for (let i = 0; i < v.length; i++) sum += v[i] * v[i];
  const n = Math.sqrt(sum);
  if (n < 1e-12) return v.map(() => 0);
  const out = new Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = Math.round((v[i] / n) * 1e5) / 1e5;
  return out;
}

function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return -1;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i], y = b[i];
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  const d = Math.sqrt(na * nb);
  return d > 1e-12 ? dot / d : -1;
}

function meanUnit(vecs) {
  if (!vecs || !vecs.length) return null;
  const acc = new Array(DIM).fill(0);
  for (const v of vecs) {
    if (!isEmbedding(v)) continue;
    for (let i = 0; i < DIM; i++) acc[i] += v[i];
  }
  return unit(acc);
}

function newVoiceId() {
  return 'v_' + crypto.randomBytes(6).toString('hex');
}

function emptyDirectory() {
  return { v: 1, nextNumber: 1, voices: [] };
}

function normalizeDirectory(raw) {
  if (!raw || typeof raw !== 'object') return emptyDirectory();
  const voices = Array.isArray(raw.voices) ? raw.voices.filter(v => v && typeof v.id === 'string').map(v => ({
    id: v.id,
    name: typeof v.name === 'string' && v.name.trim() ? v.name.trim().slice(0, 80) : null,
    label: typeof v.label === 'string' && v.label.trim() ? v.label.trim().slice(0, 80) : 'Voice',
    isSelf: !!v.isSelf,
    notes: typeof v.notes === 'string' ? v.notes.trim().slice(0, 240) : '',
    exemplars: Array.isArray(v.exemplars) ? v.exemplars.filter(e => e && isEmbedding(e.embedding)).slice(-MAX_EXEMPLARS) : [],
    sample: v.sample && typeof v.sample === 'object' ? { ...v.sample } : null,
    meetings: Array.isArray(v.meetings) ? [...new Set(v.meetings.map(String))] : [],
    totalTalkSec: Number.isFinite(Number(v.totalTalkSec)) ? Math.round(Number(v.totalTalkSec) * 10) / 10 : 0,
    firstSeenAt: v.firstSeenAt || null,
    lastSeenAt: v.lastSeenAt || null,
  })) : [];
  const maxNum = voices.reduce((m, v) => {
    const hit = /^Voice #(\d+)$/.exec(v.label || '');
    return hit ? Math.max(m, Number(hit[1])) : m;
  }, 0);
  const nextNumber = Math.max(Number(raw.nextNumber) || 1, maxNum + 1);
  return { v: 1, nextNumber, voices };
}

function displayNameOf(voice) {
  if (!voice) return 'Unknown speaker';
  return voice.name || voice.label || 'Voice';
}

/**
 * Best similarity between `embedding` (from `channel`: 'call' | 'mic') and a
 * voice's stored exemplars, tracking whether the winning exemplar came from
 * the same channel or a different channel.
 */
function scoreVoice(voice, embedding, channel = 'call') {
  if (!voice || !Array.isArray(voice.exemplars) || !voice.exemplars.length || !isEmbedding(embedding)) {
    return { score: -1, sameChannel: false };
  }
  let bestSame = -1, bestCross = -1;
  for (const ex of voice.exemplars) {
    const s = cosine(embedding, ex.embedding);
    if ((ex.channel || 'call') === channel) {
      if (s > bestSame) bestSame = s;
    } else {
      if (s > bestCross) bestCross = s;
    }
  }
  // Prefer same-channel if within 0.05 of cross-channel since thresholds are stricter cross-channel.
  if (bestSame >= 0 && bestSame >= bestCross - 0.05) return { score: bestSame, sameChannel: true };
  if (bestCross >= 0) return { score: bestCross, sameChannel: false };
  return { score: bestSame, sameChannel: true };
}

/**
 * Score `embedding` against a person's enrolled voice prints from voice-prints.json.
 */
function scoreSelfPrints(selfPrints, embedding) {
  if (!Array.isArray(selfPrints) || !selfPrints.length || !isEmbedding(embedding)) return -1;
  let best = -1;
  for (const p of selfPrints) {
    const emb = Array.isArray(p) ? p : (p && p.embedding);
    if (!isEmbedding(emb)) continue;
    const s = cosine(embedding, emb);
    if (s > best) best = s;
  }
  return best;
}

/**
 * Match a single embedding against the Voice Directory and optional self prints.
 * Returns { match: voice | null, isSelf: boolean, score: number, confidence: 'high'|'suggested'|'none', sameChannel }.
 */
function matchEmbedding(dir, embedding, { channel = 'call', selfPrints = [], th = THRESHOLDS } = {}) {
  if (!isEmbedding(embedding)) return { match: null, isSelf: false, score: 0, confidence: 'none', sameChannel: false };
  const d = normalizeDirectory(dir);
  const selfVoice = d.voices.find(v => v.isSelf) || null;
  const selfPrintScore = scoreSelfPrints(selfPrints, embedding);
  const selfDirScore = selfVoice ? scoreVoice(selfVoice, embedding, channel) : { score: -1, sameChannel: false };
  const selfScore = Math.max(selfPrintScore, selfDirScore.score);
  const selfBar = channel === 'mic' ? th.selfSameChannel : th.selfCrossChannel;

  let bestNamed = null, bestNamedScore = -1, bestNamedSame = false;
  let bestUnnamed = null, bestUnnamedScore = -1, bestUnnamedSame = false;

  for (const v of d.voices) {
    if (v.isSelf) continue;
    const r = scoreVoice(v, embedding, channel);
    if (v.name) {
      if (r.score > bestNamedScore) { bestNamed = v; bestNamedScore = r.score; bestNamedSame = r.sameChannel; }
    } else {
      if (r.score > bestUnnamedScore) { bestUnnamed = v; bestUnnamedScore = r.score; bestUnnamedSame = r.sameChannel; }
    }
  }

  // Self beats others if above bar and clearly highest
  if (selfScore >= selfBar && selfScore >= bestNamedScore - 0.02 && selfScore >= bestUnnamedScore - 0.02) {
    return { match: selfVoice, isSelf: true, score: round4(selfScore), confidence: 'high', sameChannel: channel === 'mic' || selfDirScore.sameChannel };
  }

  if (bestNamed) {
    const autoBar = bestNamedSame ? th.namedAutoSame : th.namedAutoCross;
    const sugBar = bestNamedSame ? th.namedSuggestSame : th.namedSuggestCross;
    if (bestNamedScore >= autoBar && bestNamedScore >= bestUnnamedScore - 0.04) {
      return { match: bestNamed, isSelf: false, score: round4(bestNamedScore), confidence: 'high', sameChannel: bestNamedSame };
    }
    if (bestNamedScore >= sugBar && bestNamedScore >= bestUnnamedScore) {
      return { match: bestNamed, isSelf: false, score: round4(bestNamedScore), confidence: 'suggested', sameChannel: bestNamedSame };
    }
  }

  if (bestUnnamed) {
    const uBar = bestUnnamedSame ? th.unnamedClusterSame : th.unnamedClusterCross;
    if (bestUnnamedScore >= uBar) {
      return { match: bestUnnamed, isSelf: false, score: round4(bestUnnamedScore), confidence: 'high', sameChannel: bestUnnamedSame };
    }
  }

  return { match: null, isSelf: false, score: round4(Math.max(0, bestNamedScore, bestUnnamedScore, selfScore)), confidence: 'none', sameChannel: false };
}

function round4(n) { return Math.round(Number(n || 0) * 10000) / 10000; }

/**
 * Quality-gated exemplar addition: keeps up to MAX_EXEMPLARS per voice,
 * preserving both `call` and `mic` exemplars and replacing redundant/weaker
 * ones in the same channel instead of drifting blindly.
 */
function addExemplarIfClean(voice, { embedding, channel = 'call', cleanSecs = 0, consistency = 0, meetingId = null, at = null, force = false }) {
  if (!isEmbedding(embedding)) return false;
  if (!force && (cleanSecs < MIN_EXEMPLAR_SECS || consistency < MIN_EXEMPLAR_CONSISTENCY)) return false;
  const vec = unit(embedding);
  const ex = {
    id: crypto.randomBytes(4).toString('hex'),
    channel: channel === 'mic' ? 'mic' : 'call',
    embedding: vec,
    secs: Math.round(cleanSecs * 10) / 10,
    consistency: Math.round(consistency * 1000) / 1000,
    meetingId: meetingId || null,
    at: at || new Date().toISOString(),
  };
  const sameChan = voice.exemplars.filter(e => (e.channel || 'call') === ex.channel);
  // Skip near-duplicate exemplar from the same meeting or identical recording
  if (sameChan.some(e => (meetingId && e.meetingId === meetingId) || cosine(e.embedding, vec) > 0.96)) {
    // Still upgrade if this meeting's exemplar is substantially longer & cleaner
    const idx = voice.exemplars.findIndex(e => (e.channel || 'call') === ex.channel && meetingId && e.meetingId === meetingId);
    if (idx >= 0 && ex.secs > (voice.exemplars[idx].secs || 0) + 2) {
      voice.exemplars[idx] = ex;
      return true;
    }
    return false;
  }
  voice.exemplars.push(ex);
  if (voice.exemplars.length > MAX_EXEMPLARS) {
    // Keep at least 2 of each channel if both exist; drop weakest from over-represented channel
    const counts = { call: 0, mic: 0 };
    for (const e of voice.exemplars) counts[e.channel === 'mic' ? 'mic' : 'call']++;
    const dropChan = counts.call >= counts.mic ? 'call' : 'mic';
    let worstIdx = -1, worstScore = Infinity;
    voice.exemplars.forEach((e, i) => {
      if ((e.channel === 'mic' ? 'mic' : 'call') !== dropChan) return;
      const q = (e.consistency || 0.5) * Math.min(1, (e.secs || 1) / 15);
      if (q < worstScore) { worstScore = q; worstIdx = i; }
    });
    if (worstIdx >= 0) voice.exemplars.splice(worstIdx, 1);
    else voice.exemplars.shift();
  }
  return true;
}

/**
 * Ensure the owner's own voice entry exists in the Voice Directory.
 */
function ensureSelfVoice(dir, { selfName = 'Me', selfPrints = [], now = new Date().toISOString() } = {}) {
  const d = normalizeDirectory(dir);
  let self = d.voices.find(v => v.isSelf);
  if (!self) {
    self = {
      id: 'v_self',
      name: String(selfName || 'Me').trim() || 'Me',
      label: String(selfName || 'Me').trim() || 'Me',
      isSelf: true,
      notes: 'Your voice',
      exemplars: [],
      sample: null,
      meetings: [],
      totalTalkSec: 0,
      firstSeenAt: now,
      lastSeenAt: now,
    };
    d.voices.unshift(self);
  } else if (selfName && (!self.name || self.name === 'Me')) {
    self.name = String(selfName).trim();
  }
  for (const p of (Array.isArray(selfPrints) ? selfPrints : [])) {
    const isArr = Array.isArray(p);
    const emb = isArr ? p : (p && p.embedding);
    if (!isEmbedding(emb)) continue;
    let at = now;
    if (!isArr && p && p.at && (typeof p.at === 'string' || typeof p.at === 'number')) {
      const parsed = new Date(p.at);
      if (Number.isFinite(parsed.getTime())) at = parsed.toISOString();
    }
    addExemplarIfClean(self, {
      embedding: emb,
      channel: 'mic',
      cleanSecs: (!isArr && p && p.secs) || 30,
      consistency: (!isArr && p && p.consistency) || 0.8,
      at,
      force: true,
    });
  }
  return { dir: d, self };
}

/**
 * Assign diarized local speakers from one meeting into the persistent Voice Directory.
 *
 * localSpeakers: [{ id: 'speaker_0', track: 'system'|'mic', talkSecs, cleanSecs,
 *                   turnCount, consistency, embedding, sample: { start, end } | null }]
 *
 * Returns:
 *   {
 *     dir: updatedVoiceDirectory,
 *     speakers: { [localKey]: { clusterId, name, label, isSelf, confidence, score, suggested, track, talkSec, turnCount, sample } },
 *     sampleJobs: [{ voiceId, track, start, end }]
 *   }
 */
function assignMeetingClusters(rawDir, meetingId, localSpeakers, { selfName = 'Me', selfPrints = [], now = new Date().toISOString() } = {}) {
  const { dir, self } = ensureSelfVoice(rawDir, { selfName, selfPrints, now });
  const speakers = {};
  const sampleJobs = [];
  const usedVoices = new Set(); // avoid assigning two distinct diarized speakers in the same call to the same voice unless similarity is very high

  // Process cleanest, longest speakers first so they claim their matching voices cleanly
  const ordered = [...(localSpeakers || [])].sort((a, b) => (b.cleanSecs || b.talkSecs || 0) - (a.cleanSecs || a.talkSecs || 0));

  for (const spk of ordered) {
    const track = spk.track === 'mic' ? 'mic' : 'system';
    const channel = track === 'mic' ? 'mic' : 'call';
    const localKey = `${track}:${spk.id}`;
    const talkSec = Math.round(Number(spk.talkSecs || 0) * 10) / 10;
    const cleanSecs = Number(spk.cleanSecs != null ? spk.cleanSecs : talkSec);
    const consistency = Number(spk.consistency || 0);
    const turnCount = Number(spk.turnCount || 0);

    // If this is the sole mic speaker and we have no contradicting embedding (or it matches self), bind to self
    let chosen = null;
    let confidence = 'none';
    let score = 0;
    let suggested = false;

    if (track === 'mic' && spk.assumeSelf) {
      chosen = self;
      confidence = 'high';
      score = isEmbedding(spk.embedding) ? Math.max(0.8, scoreVoice(self, spk.embedding, 'mic').score) : 1;
    } else if (isEmbedding(spk.embedding)) {
      const m = matchEmbedding(dir, spk.embedding, { channel, selfPrints });
      if (m.isSelf) {
        chosen = self;
        confidence = m.confidence;
        score = m.score;
      } else if (m.match && (!usedVoices.has(m.match.id) || m.score >= 0.62)) {
        chosen = dir.voices.find(v => v.id === m.match.id) || null;
        if (chosen) {
          confidence = m.confidence;
          score = m.score;
          suggested = m.confidence === 'suggested';
        }
      }
    }

    let isNew = false;
    if (!chosen) {
      const num = dir.nextNumber++;
      chosen = {
        id: newVoiceId(),
        name: null,
        label: `Voice #${num}`,
        isSelf: false,
        notes: '',
        exemplars: [],
        sample: null,
        meetings: [],
        totalTalkSec: 0,
        firstSeenAt: now,
        lastSeenAt: now,
      };
      dir.voices.push(chosen);
      isNew = true;
      confidence = 'new';
      score = 1;
    }

    usedVoices.add(chosen.id);
    if (!chosen.meetings.includes(meetingId)) {
      chosen.meetings.push(meetingId);
      chosen.totalTalkSec = Math.round(((chosen.totalTalkSec || 0) + talkSec) * 10) / 10;
    }
    chosen.lastSeenAt = now;
    if (!chosen.firstSeenAt) chosen.firstSeenAt = now;

    // Only update voice exemplars when confident (or brand new with usable audio)
    if (isEmbedding(spk.embedding) && (isNew || (confidence === 'high' && !suggested))) {
      addExemplarIfClean(chosen, {
        embedding: spk.embedding,
        channel,
        cleanSecs,
        consistency,
        meetingId,
        at: now,
        // For brand new voice with >=1.2s audio, store its initial seed embedding even if short
        force: isNew && cleanSecs >= 1.2 && chosen.exemplars.length === 0,
      });
    }

    // Queue a clean 4–6 s sample clip when this voice has no sample yet (or this one is cleaner/longer)
    if (spk.sample && Number.isFinite(spk.sample.start) && Number.isFinite(spk.sample.end) && spk.sample.end > spk.sample.start + 0.5) {
      const dur = Math.round((spk.sample.end - spk.sample.start) * 10) / 10;
      const prevDur = (chosen.sample && chosen.sample.secs) || 0;
      if (!chosen.sample || (!chosen.sample.file) || (dur >= 3.5 && prevDur < 3.0 && confidence !== 'suggested')) {
        sampleJobs.push({ voiceId: chosen.id, track, start: spk.sample.start, end: spk.sample.end, secs: dur });
      }
    }

    speakers[localKey] = {
      localKey,
      localId: spk.id,
      clusterId: chosen.id,
      name: chosen.name || chosen.label,
      label: chosen.label,
      named: !!chosen.name,
      isSelf: !!chosen.isSelf,
      confidence,
      suggested,
      score: round4(score),
      track,
      talkSec,
      turnCount,
      sample: spk.sample || null,
    };
  }

  return { dir, speakers, sampleJobs };
}

/**
 * Lightweight online speaker assignment during live streaming (before post-meeting
 * Sortformer refinement). Matches against Voice Directory + ephemeral live clusters.
 */
function matchLiveSegment(rawDir, liveState, embedding, { track = 'system', selfName = 'Me', selfPrints = [] } = {}) {
  const channel = track === 'mic' ? 'mic' : 'call';
  if (track === 'mic') {
    const selfScore = scoreSelfPrints(selfPrints, embedding);
    if (!isEmbedding(embedding) || selfScore < 0 || selfScore >= 0.22) {
      return { clusterId: 'v_self', name: selfName || 'Me', isSelf: true, confidence: 'high', score: round4(Math.max(0, selfScore)), liveCluster: 'mic_self' };
    }
  }
  if (isEmbedding(embedding)) {
    const m = matchEmbedding(rawDir, embedding, { channel, selfPrints });
    if (m.isSelf) return { clusterId: 'v_self', name: selfName || 'Me', isSelf: true, confidence: 'high', score: m.score, liveCluster: 'self' };
    if (m.match && (m.confidence === 'high' || m.confidence === 'suggested')) {
      return {
        clusterId: m.match.id,
        name: displayNameOf(m.match),
        isSelf: false,
        confidence: m.confidence,
        score: m.score,
        liveCluster: m.match.id,
      };
    }
    // Online clustering against current meeting's ephemeral speakers
    const clusters = liveState.clusters || (liveState.clusters = []);
    let best = null, bestScore = -1;
    for (const c of clusters) {
      if (c.track !== track) continue;
      const s = cosine(embedding, c.centroid);
      if (s > bestScore) { bestScore = s; best = c; }
    }
    if (best && bestScore >= THRESHOLDS.liveCluster) {
      best.vecs.push(unit(embedding));
      if (best.vecs.length > 8) best.vecs.shift();
      best.centroid = meanUnit(best.vecs);
      return { clusterId: best.id, name: best.name, isSelf: false, confidence: 'live', score: round4(bestScore), liveCluster: best.id };
    }
    const idx = clusters.filter(c => c.track === track).length + 1;
    const c = {
      id: `live_${track}_${idx}`,
      track,
      name: track === 'mic' ? `Room Speaker ${idx}` : `Speaker ${idx}`,
      vecs: [unit(embedding)],
      centroid: unit(embedding),
    };
    clusters.push(c);
    return { clusterId: c.id, name: c.name, isSelf: false, confidence: 'live', score: 1, liveCluster: c.id };
  }
  return {
    clusterId: track === 'mic' ? 'v_self' : 'live_system_1',
    name: track === 'mic' ? (selfName || 'Me') : 'Speaker 1',
    isSelf: track === 'mic',
    confidence: 'live',
    score: 0,
    liveCluster: track === 'mic' ? 'mic_self' : 'live_system_1',
  };
}

function renameVoice(rawDir, voiceId, newName, notes) {
  const dir = normalizeDirectory(rawDir);
  const v = dir.voices.find(x => x.id === voiceId);
  if (!v) throw Object.assign(new Error('voice cluster not found'), { status: 404 });
  const cleaned = String(newName || '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 80);
  v.name = cleaned || null;
  if (typeof notes === 'string') v.notes = notes.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 240);
  return { dir, voice: v };
}

function mergeVoices(rawDir, sourceId, targetId) {
  if (!sourceId || !targetId || sourceId === targetId) throw Object.assign(new Error('choose two different voice clusters to merge'), { status: 400 });
  const dir = normalizeDirectory(rawDir);
  const srcIdx = dir.voices.findIndex(x => x.id === sourceId);
  const dst = dir.voices.find(x => x.id === targetId);
  if (srcIdx < 0 || !dst) throw Object.assign(new Error('voice cluster not found'), { status: 404 });
  const src = dir.voices[srcIdx];
  if (src.isSelf && !dst.isSelf) throw Object.assign(new Error('cannot merge your own voice into another person; merge the other cluster into yours instead'), { status: 400 });
  // Merge exemplars, keeping diverse channels
  for (const ex of src.exemplars) {
    addExemplarIfClean(dst, {
      embedding: ex.embedding,
      channel: ex.channel || 'call',
      cleanSecs: ex.secs || 3,
      consistency: ex.consistency || 0.7,
      meetingId: ex.meetingId,
      at: ex.at,
      force: true,
    });
  }
  const affectedMeetings = [...new Set([...(dst.meetings || []), ...(src.meetings || [])])];
  dst.meetings = affectedMeetings;
  dst.totalTalkSec = Math.round(((dst.totalTalkSec || 0) + (src.totalTalkSec || 0)) * 10) / 10;
  if (!dst.name && src.name) dst.name = src.name;
  if (!dst.notes && src.notes) dst.notes = src.notes;
  if (!dst.sample && src.sample) dst.sample = src.sample;
  if (src.firstSeenAt && (!dst.firstSeenAt || src.firstSeenAt < dst.firstSeenAt)) dst.firstSeenAt = src.firstSeenAt;
  if (src.lastSeenAt && (!dst.lastSeenAt || src.lastSeenAt > dst.lastSeenAt)) dst.lastSeenAt = src.lastSeenAt;
  dir.voices.splice(srcIdx, 1);
  return { dir, target: dst, sourceMeetings: src.meetings || [] };
}

function deleteVoice(rawDir, voiceId) {
  const dir = normalizeDirectory(rawDir);
  const idx = dir.voices.findIndex(x => x.id === voiceId);
  if (idx < 0) throw Object.assign(new Error('voice cluster not found'), { status: 404 });
  if (dir.voices[idx].isSelf) throw Object.assign(new Error('cannot delete your own voice entry'), { status: 400 });
  const [removed] = dir.voices.splice(idx, 1);
  return { dir, removed };
}

/**
 * Find similar voice pairs that might be the same person across calls/devices
 * (e.g., an unnamed Voice #7 whose embedding resembles Sarah at 0.42–0.65).
 */
function suggestMerges(rawDir, { minScore = THRESHOLDS.mergeSuggestMin, limit = 12 } = {}) {
  const dir = normalizeDirectory(rawDir);
  const out = [];
  for (let i = 0; i < dir.voices.length; i++) {
    const a = dir.voices[i];
    if (!a.exemplars.length) continue;
    for (let j = i + 1; j < dir.voices.length; j++) {
      const b = dir.voices[j];
      if (!b.exemplars.length) continue;
      // Don't suggest merging two distinct already-named people unless very high similarity
      let best = -1;
      for (const ea of a.exemplars) {
        for (const eb of b.exemplars) {
          const s = cosine(ea.embedding, eb.embedding);
          if (s > best) best = s;
        }
      }
      const floor = (a.name && b.name && a.name.toLowerCase() !== b.name.toLowerCase()) ? 0.56 : minScore;
      if (best >= floor) {
        // Put the named / self / more-frequent voice as `target`
        const bFirst = b.isSelf || (!a.isSelf && ((!!b.name && !a.name) || (!!b.name === !!a.name && b.meetings.length > a.meetings.length)));
        const source = bFirst ? a : b;
        const target = bFirst ? b : a;
        out.push({
          sourceId: source.id,
          sourceName: displayNameOf(source),
          targetId: target.id,
          targetName: displayNameOf(target),
          score: round4(best),
        });
      }
    }
  }
  out.sort((x, y) => y.score - x.score);
  return out.slice(0, limit);
}

/**
 * Browser-safe view of the Voice Directory: raw 192-dim embeddings NEVER leave the server.
 */
function publicDirectory(rawDir) {
  const dir = normalizeDirectory(rawDir);
  const voices = dir.voices.map(v => ({
    id: v.id,
    name: v.name,
    label: v.label,
    displayName: displayNameOf(v),
    isSelf: v.isSelf,
    notes: v.notes,
    channels: [...new Set(v.exemplars.map(e => e.channel || 'call'))],
    exemplarCount: v.exemplars.length,
    hasSample: !!(v.sample && v.sample.file),
    sampleSecs: (v.sample && v.sample.secs) || null,
    meetingCount: v.meetings.length,
    meetings: v.meetings,
    totalTalkSec: v.totalTalkSec,
    firstSeenAt: v.firstSeenAt,
    lastSeenAt: v.lastSeenAt,
  }));
  voices.sort((a, b) => {
    if (a.isSelf !== b.isSelf) return a.isSelf ? -1 : 1;
    if (b.meetingCount !== a.meetingCount) return b.meetingCount - a.meetingCount;
    return String(b.lastSeenAt || '').localeCompare(String(a.lastSeenAt || ''));
  });
  return { voices, mergeSuggestions: suggestMerges(dir) };
}

module.exports = {
  DIM,
  MAX_EXEMPLARS,
  MIN_EXEMPLAR_SECS,
  MIN_EXEMPLAR_CONSISTENCY,
  THRESHOLDS,
  isEmbedding,
  unit,
  cosine,
  meanUnit,
  emptyDirectory,
  normalizeDirectory,
  displayNameOf,
  scoreVoice,
  scoreSelfPrints,
  matchEmbedding,
  addExemplarIfClean,
  ensureSelfVoice,
  assignMeetingClusters,
  matchLiveSegment,
  renameVoice,
  mergeVoices,
  deleteVoice,
  suggestMerges,
  publicDirectory,
};
