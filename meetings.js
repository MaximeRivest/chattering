'use strict';
// meetings.js — pure domain model for Chattering Meetings (design/117):
// Granola-style recipes, human-vs-AI enhanced note formatting, transcript
// coalescing, project guessing, and @-context rendering. Zero I/O.

const path = require('path');

const ID_RE = /^\d{4}-\d{2}-\d{2}-\d{4}-[a-z0-9][a-z0-9-]{0,70}$/;
const VOICE_ID_RE = /^v_[a-z0-9_]{2,32}$/;
const STATUSES = Object.freeze(['recording', 'processing', 'ready', 'discarded']);
const TRACKS = Object.freeze(['mic', 'system']);

const RECIPES = Object.freeze([
  Object.freeze({
    id: 'general',
    name: 'General meeting',
    description: 'Key takeaways, decisions, action items with owners, and open questions — anchored around your rough notes.',
    guidance: 'Structure into concise thematic sections covering what mattered most, decisions made, concrete action items (with speaker/owner), and open questions.',
  }),
  Object.freeze({
    id: 'engineering',
    name: 'Engineering & architecture',
    description: 'Technical decisions, trade-offs discussed, system constraints, risks, and concrete next steps.',
    guidance: 'Focus on architecture decisions, concrete trade-offs, technical constraints, exact component/tool/API names mentioned, risks or bugs surfaced, and follow-up engineering tasks.',
  }),
  Object.freeze({
    id: 'one_on_one',
    name: '1:1',
    description: 'Topics discussed, alignment & feedback, blockers, commitments, and follow-ups.',
    guidance: 'Capture priorities, candid feedback, blockers, mutual commitments, and follow-ups for next time without corporate fluff.',
  }),
  Object.freeze({
    id: 'discovery',
    name: 'User / discovery call',
    description: 'Problems & workflow, notable verbatim quotes, unmet needs, and product insights.',
    guidance: 'Highlight the interviewee’s actual workflow, pain points, exact notable quotes (with speaker & timestamp), workarounds they use, and product implications.',
  }),
  Object.freeze({
    id: 'standup',
    name: 'Quick sync / standup',
    description: 'Tight bullets: progress, blockers, decisions, and immediate next actions.',
    guidance: 'Keep it ultra-compact: what moved, what is blocked, decisions made, and who is doing what next.',
  }),
]);

const DEFAULT_RECIPE = 'general';
const recipeById = id => RECIPES.find(r => r.id === id) || RECIPES[0];

const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const clean = (v, max = 200) => String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

function slugify(text, fallback = 'meeting') {
  const s = String(text || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return s || fallback;
}

function stampOf(ts = Date.now()) {
  const d = new Date(ts);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

function makeMeetingId(title, ts = Date.now()) {
  return `${stampOf(ts)}-${slugify(title, 'meeting')}`;
}

function checkId(id) {
  if (typeof id !== 'string' || !ID_RE.test(id)) throw fail('invalid meeting id', 400);
  return id;
}

function checkVoiceId(id) {
  if (typeof id !== 'string' || !VOICE_ID_RE.test(id)) throw fail('invalid voice id', 400);
  return id;
}

function meetingDir(root, id) {
  return path.join(root, checkId(id));
}

function formatTime(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const p = n => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${p(m)}:${p(r)}` : `${p(m)}:${p(r)}`;
}

function formatDuration(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return rem ? `${h}h ${rem}m` : `${h}h`;
}

const GENERIC_TITLE_RE = /^(untitled|meeting|call|google meet|meet|zoom|zoom meeting|zoom workplace|slack|slack huddle|huddle|chromium|chrome|browser call|in-person meeting|audio note)(\s*[–—\-·:].{0,18})?$/i;

function isGenericTitle(title) {
  const t = clean(title, 120);
  if (!t) return true;
  if (GENERIC_TITLE_RE.test(t)) return true;
  // Google Meet room code like "Meet – abc-defg-hij"
  if (/^meet\s*[–—\-]\s*[a-z]{3}-[a-z]{4}-[a-z]{3}\b/i.test(t)) return true;
  return false;
}

/**
 * Coalesce consecutive transcript turns from the same speaker & track separated
 * by <= `maxGapSec` so transcripts read naturally while preserving turn IDs.
 */
function mergeTranscriptTurns(turns, { maxGapSec = 1.6, maxChunkSec = 45 } = {}) {
  const sorted = [...(Array.isArray(turns) ? turns : [])]
    .filter(t => t && typeof t.text === 'string' && t.text.trim())
    .sort((a, b) => (Number(a.t0) || 0) - (Number(b.t0) || 0));
  const out = [];
  for (const t of sorted) {
    const prev = out[out.length - 1];
    const sameSpeaker = prev
      && prev.track === t.track
      && ((prev.clusterId && t.clusterId && prev.clusterId === t.clusterId)
        || (!prev.clusterId && prev.speakerName === t.speakerName));
    const gap = prev ? (Number(t.t0) || 0) - (Number(prev.t1) || 0) : Infinity;
    const span = prev ? (Number(t.t1) || 0) - (Number(prev.t0) || 0) : Infinity;
    if (sameSpeaker && gap <= maxGapSec && span <= maxChunkSec) {
      prev.t1 = Math.max(Number(prev.t1) || 0, Number(t.t1) || 0);
      prev.text = (prev.text + ' ' + t.text.trim()).replace(/\s+/g, ' ').trim();
      if (Array.isArray(prev.mergedIds)) prev.mergedIds.push(t.id);
    } else {
      out.push({
        id: t.id,
        t0: Number(t.t0) || 0,
        t1: Number(t.t1) || Number(t.t0) || 0,
        track: t.track === 'mic' ? 'mic' : 'system',
        localSpeaker: t.localSpeaker || null,
        clusterId: t.clusterId || null,
        speakerName: t.speakerName || (t.track === 'mic' ? 'Me' : 'Speaker'),
        confidence: t.confidence || null,
        text: t.text.trim(),
        live: !!t.live,
        mergedIds: [t.id],
      });
    }
  }
  return out;
}

/**
 * Normalize structured Granola-style enhanced output from `meeting_enhance`.
 * Every item explicitly carries `kind: 'human' | 'ai'` so human-written notes
 * stay visually distinct from AI-expanded transcript context.
 */
function normalizeEnhanced(raw, { recipe = DEFAULT_RECIPE, model = null, rawNotes = '' } = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const sections = (Array.isArray(r.sections) ? r.sections : [])
    .map(sec => ({
      heading: clean(sec && sec.heading, 120) || 'Notes',
      items: (Array.isArray(sec && sec.items) ? sec.items : [])
        .map(it => {
          if (typeof it === 'string') return { kind: 'ai', text: it.trim(), quoteRef: null };
          if (!it || typeof it !== 'object') return null;
          const text = String(it.text || '').trim();
          if (!text) return null;
          const kind = it.kind === 'human' ? 'human' : 'ai';
          const ref = it.quoteRef && typeof it.quoteRef === 'object' ? {
            t0: Number.isFinite(Number(it.quoteRef.t0)) ? Number(it.quoteRef.t0) : null,
            speaker: clean(it.quoteRef.speaker, 80) || null,
            turnId: clean(it.quoteRef.turnId, 60) || null,
          } : null;
          return { kind, text, quoteRef: ref && (ref.t0 != null || ref.speaker) ? ref : null };
        })
        .filter(Boolean),
    }))
    .filter(sec => sec.items.length > 0);

  const actionItems = (Array.isArray(r.action_items || r.actionItems) ? (r.action_items || r.actionItems) : [])
    .map(a => {
      if (typeof a === 'string') return { owner: null, text: a.trim(), kind: 'ai', t0: null };
      if (!a || typeof a !== 'object') return null;
      const text = String(a.text || a.task || '').trim();
      if (!text) return null;
      return {
        owner: clean(a.owner, 80) || null,
        text,
        kind: a.kind === 'human' ? 'human' : 'ai',
        t0: Number.isFinite(Number(a.t0)) ? Number(a.t0) : null,
      };
    })
    .filter(Boolean);

  const decisions = (Array.isArray(r.decisions) ? r.decisions : [])
    .map(d => (typeof d === 'string' ? d.trim() : d && typeof d.text === 'string' ? d.text.trim() : ''))
    .filter(Boolean);

  // Guarantee human raw-note bullets are never silently dropped if the model omitted them
  const humanLines = String(rawNotes || '')
    .split(/\r?\n/)
    .map(l => l.replace(/^\s*[-*•]\s*/, '').trim())
    .filter(l => l.length >= 3 && !/^#+\s/.test(l));
  if (humanLines.length && !sections.some(s => s.items.some(i => i.kind === 'human'))) {
    sections.unshift({
      heading: 'Your notes',
      items: humanLines.map(text => ({ kind: 'human', text, quoteRef: null })),
    });
  }

  return {
    v: 1,
    recipe: recipeById(recipe).id,
    generatedAt: new Date().toISOString(),
    model: model || null,
    suggestedTitle: clean(r.title || r.suggestedTitle, 100) || null,
    summary: String(r.summary || '').trim(),
    sections,
    decisions,
    actionItems,
  };
}

/**
 * Render enhanced notes to clean, inspectable Markdown (enhanced.md).
 * Human-written anchor lines are marked cleanly so agents and readers know
 * what the person wrote vs what AI expanded from the transcript.
 */
function renderEnhancedMarkdown(meeting, enhanced) {
  const e = enhanced || {};
  const lines = [];
  lines.push(`# ${meeting.title || e.suggestedTitle || 'Meeting'}`);
  lines.push('');
  const meta = [];
  if (meeting.startedAt) meta.push(`**When:** ${String(meeting.startedAt).slice(0, 16).replace('T', ' ')}`);
  if (meeting.durationSec) meta.push(`**Duration:** ${formatDuration(meeting.durationSec)}`);
  if (meeting.sourceApp) meta.push(`**Source:** ${meeting.sourceApp}${meeting.machine ? ' · ' + meeting.machine : ''}`);
  const speakerNames = Object.values(meeting.speakers || {}).map(s => s.name).filter(Boolean);
  if (speakerNames.length) meta.push(`**Speakers:** ${[...new Set(speakerNames)].join(', ')}`);
  if (meeting.projects && meeting.projects.length) meta.push(`**Projects:** ${meeting.projects.join(', ')}`);
  lines.push(meta.join(' · '));
  lines.push('');
  lines.push('> *Human notes are marked `[my note]`; expanded bullets are AI-synthesized from the local transcript.*');
  lines.push('');
  if (e.summary) {
    lines.push(e.summary);
    lines.push('');
  }
  for (const sec of (e.sections || [])) {
    lines.push(`## ${sec.heading}`);
    lines.push('');
    for (const it of sec.items) {
      const cite = it.quoteRef && it.quoteRef.t0 != null
        ? ` [${formatTime(it.quoteRef.t0)}${it.quoteRef.speaker ? ' · ' + it.quoteRef.speaker : ''}]`
        : '';
      if (it.kind === 'human') {
        lines.push(`- **[my note]** ${it.text}${cite}`);
      } else {
        lines.push(`  - ${it.text}${cite}`);
      }
    }
    lines.push('');
  }
  if (e.decisions && e.decisions.length) {
    lines.push('## Decisions');
    lines.push('');
    for (const d of e.decisions) lines.push(`- ${d}`);
    lines.push('');
  }
  if (e.actionItems && e.actionItems.length) {
    lines.push('## Action items');
    lines.push('');
    for (const a of e.actionItems) {
      const who = a.owner ? `**${a.owner}:** ` : '';
      const cite = a.t0 != null ? ` [${formatTime(a.t0)}]` : '';
      lines.push(`- [ ] ${who}${a.text}${cite}`);
    }
    lines.push('');
  }
  return lines.join('\n').trimEnd() + '\n';
}

function renderTranscriptMarkdown(meeting, turns, { maxChars = 120000 } = {}) {
  const merged = mergeTranscriptTurns(turns);
  const lines = [];
  let len = 0;
  for (let i = 0; i < merged.length; i++) {
    const t = merged[i];
    const line = `[${formatTime(t.t0)}] ${t.speakerName}: ${t.text}`;
    if (len + line.length + 1 > maxChars) {
      lines.push(`\n… (${merged.length - i} later turns omitted; inspect full transcript via chattering meeting show ${meeting.id} --transcript)`);
      break;
    }
    lines.push(line);
    len += line.length + 1;
  }
  return lines.join('\n');
}

/**
 * Format a meeting for Chattering's @ Context Finder & writeAttachedContextFile
 * at any of the 4 standard depths: link | summary | excerpt | full.
 */
function renderMeetingContext(meeting, { depth = 'summary', rawNotes = '', enhancedMd = '', turns = [], pick = [] } = {}) {
  const speakers = [...new Set(Object.values(meeting.speakers || {}).map(s => s.name).filter(Boolean))];
  const when = meeting.startedAt ? String(meeting.startedAt).slice(0, 16).replace('T', ' ') : '?';
  const header = [
    `### meeting · ${meeting.title || meeting.id}`,
    '',
    `- Id: ${meeting.id} · ${when} · ${formatDuration(meeting.durationSec || 0)}${speakers.length ? ' · Speakers: ' + speakers.join(', ') : ''}${meeting.projects && meeting.projects.length ? ' · Projects: ' + meeting.projects.join(', ') : ''}`,
  ];

  if (depth === 'link') {
    const gist = (meeting.summary || '').trim() || String(rawNotes || '').replace(/\s+/g, ' ').trim().slice(0, 220);
    if (gist) header.push(`- Gist: ${gist}`);
    header.push(`- To read it: run \`chattering meeting show ${meeting.id}\` (notes) or \`chattering meeting show ${meeting.id} --transcript\`.`);
    return { link: header.join('\n') };
  }

  const out = [...header, ''];
  if (depth === 'summary') {
    if (enhancedMd && enhancedMd.trim()) {
      out.push(enhancedMd.trim());
    } else if (rawNotes && rawNotes.trim()) {
      out.push('#### My notes (verbatim)', '', rawNotes.trim());
    } else {
      out.push('#### Transcript preview', '', renderTranscriptMarkdown(meeting, turns, { maxChars: 6000 }));
    }
    return { text: out.join('\n') };
  }

  if (depth === 'excerpt') {
    if (rawNotes && rawNotes.trim()) {
      out.push('#### My notes (verbatim)', '', rawNotes.trim(), '');
    }
    const pickSet = new Set(Array.isArray(pick) ? pick.map(Number) : []);
    const merged = mergeTranscriptTurns(turns);
    const picked = pickSet.size ? merged.filter((_, i) => pickSet.has(i)) : merged.slice(0, 30);
    out.push('#### Selected transcript turns', '');
    for (const t of picked) out.push(`[${formatTime(t.t0)}] ${t.speakerName}: ${t.text}`);
    return { text: out.join('\n') };
  }

  // depth === 'full'
  if (rawNotes && rawNotes.trim()) {
    out.push('#### My notes (verbatim)', '', rawNotes.trim(), '');
  }
  if (enhancedMd && enhancedMd.trim()) {
    out.push('#### Enhanced notes (AI-expanded from transcript)', '', enhancedMd.trim(), '');
  }
  if (turns && turns.length) {
    out.push('#### Transcript', '', renderTranscriptMarkdown(meeting, turns));
  }
  return { text: out.join('\n') };
}

/**
 * Lexical project matcher (mirrors reading.js guessProjects):
 * matches project names, titles, and tf-idf words from project overview/intent.
 */
const STOP = new Set('the and for that with this from have been were will would could should about into their there these those what when where which while your our they them just like very more some than then also here only over such most into onto'.split(' '));
function wordsOf(text) {
  return (String(text || '').toLowerCase().match(/[a-z][a-z0-9_-]{2,}/g) || []).filter(w => !STOP.has(w));
}

function guessProjects(docText, projects = []) {
  if (!docText || !Array.isArray(projects) || !projects.length) return { suggestions: [], sure: null };
  const lower = String(docText).toLowerCase();
  const docWords = wordsOf(docText);
  if (!docWords.length) return { suggestions: [], sure: null };
  const docFreq = new Map();
  for (const w of docWords) docFreq.set(w, (docFreq.get(w) || 0) + 1);

  // Inverse document frequency across projects
  const projSets = projects.map(p => ({ p, words: new Set(wordsOf((p.title || '') + ' ' + (p.text || ''))) }));
  const df = new Map();
  for (const { words } of projSets) for (const w of words) df.set(w, (df.get(w) || 0) + 1);
  const N = projects.length;

  const scored = [];
  for (const { p, words } of projSets) {
    let score = 0;
    const nameRe = new RegExp(`(?<![a-z0-9_-])${p.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9_-])`, 'i');
    const nameHits = (lower.match(new RegExp(nameRe.source, 'gi')) || []).length;
    if (nameHits > 0 && p.name.length >= 3) score += 6 + Math.min(8, nameHits * 2);
    if (p.title && p.title.length >= 4 && lower.includes(p.title.toLowerCase())) score += 5;
    for (const [w, tf] of docFreq) {
      if (!words.has(w)) continue;
      const idf = Math.log(1 + N / ((df.get(w) || 1) + 0.5));
      score += Math.min(3, tf) * idf;
    }
    if (p.recent) score *= 1 + 0.15 * p.recent;
    if (score >= 3) scored.push({ project: p.name, title: p.title || p.name, score: Math.round(score * 100) / 100 });
  }
  scored.sort((a, b) => b.score - a.score);
  const top = scored.slice(0, 4);
  const sure = top.length && top[0].score >= 10 && (!top[1] || top[0].score >= top[1].score * 1.6) ? top[0].project : null;
  return { suggestions: top, sure };
}

module.exports = {
  ID_RE,
  VOICE_ID_RE,
  STATUSES,
  TRACKS,
  RECIPES,
  DEFAULT_RECIPE,
  recipeById,
  fail,
  clean,
  slugify,
  stampOf,
  makeMeetingId,
  checkId,
  checkVoiceId,
  meetingDir,
  formatTime,
  formatDuration,
  isGenericTitle,
  mergeTranscriptTurns,
  normalizeEnhanced,
  renderEnhancedMarkdown,
  renderTranscriptMarkdown,
  renderMeetingContext,
  guessProjects,
};
