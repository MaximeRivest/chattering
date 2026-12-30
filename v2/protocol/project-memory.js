'use strict';
// Pure, section- and tier-aware Project Memory assembler for Chattering v2.
//
// Zero filesystem or child-process I/O (100% disk-ratchet clean, design/106).
// Shared single source of truth used by:
//   - v2/hands/files.js          (standalone v2 + Hands worker)
//   - v2/brain/v1-bridge.js      (bridged v2 combining hub memory + workspace rules)
//   - v2/brain/coordinator.js    (per-target context-window fitting on send/fan-out)
//   - v2/protocol/handoff.js     (cross-harness handoff / branch memory fitting)
//
// Design invariants:
//   1. High-density synthesized docs (`overview`, `intent` synthesis + human seed,
//      `environment`, `status`, and local `AGENTS.md`/`CLAUDE.md`) ALWAYS come
//      before the raw `## Intent evidence` quote archive, so large evidence logs
//      can NEVER starve environment/status/rules.
//   2. Default budget is ~100K tokens (~400,000 chars) for large-window models,
//      scaling down cleanly for smaller-window models (~35% of contextWindow).
//   3. Never cut blindly mid-word, mid-backtick, mid-code-fence, or mid-quote:
//      evidence trims strictly on whole-quote boundaries using deterministic
//      full-span bisection (preserving oldest, newest, and middle coverage),
//      and core docs trim on markdown paragraph/line boundaries if a tiny model
//      window requires it.
//   4. Honest provenance: `sources` contains ONLY files whose content actually
//      made it into `text`, and any omission emits an explicit notice naming
//      what was omitted and how to retrieve it (`records_search` + file path).

const DEFAULT_MEMORY_BUDGET_CHARS = 400000; // ~100K tokens
const MIN_MEMORY_BUDGET_CHARS = 12000;      // ~3K tokens
const MAX_MEMORY_BUDGET_CHARS = 600000;     // ~150K tokens
const LOCAL_RULE_MAX_CHARS = 24000;
const WORK_DOC_MAX_CHARS = 14000;           // ~3.5K tokens hard cap for non-authoritative agent scouting log
const CORE_INTENT_BRIEF_CHARS = 24000;      // in `core` profile (subagents/goals), compact Zoom 2 pyramids above this size cleanly to Zoom 1 brief
const README_FALLBACK_MAX_CHARS = 16000;

// Empirical per-harness single-message UTF-8 byte limits.
// Antigravity (`agy` TrajectoryTruncator.truncateStepInternal) hard-truncates
// any single USER_INPUT wire message (`<USER_REQUEST>\n` + body + metadata) at
// exactly 192,000 UTF-8 bytes, replacing everything past byte 192,000 with
// `\n<truncated N bytes>` — which would chop off the user's actual prompt at
// the tail. 186,000 bytes leaves 6,000 bytes of headroom for Antigravity's own
// tags, metadata, settings notices, and image paths.
const HARNESS_MAX_PROMPT_BYTES = Object.freeze({
  agy: 186000,
});

function maxPromptBytesForAgent(agentId) {
  const key = String(agentId || '').trim().toLowerCase();
  return HARNESS_MAX_PROMPT_BYTES[key] || null;
}

function utf8ByteLength(text) {
  return Buffer.byteLength(String(text || ''), 'utf8');
}

const CORE_DOC_ORDER = Object.freeze(['overview', 'intent', 'environment', 'status', 'work']);
const PROJECT_MEMORY_MODES = Object.freeze(['core', 'full', 'none']);
const EVIDENCE_FOOTER_PREFIX = '> _[Project memory budget:';
const CORE_EVIDENCE_FOOTER_PREFIX = '> _[Project memory (core):';

function normalizeProjectMemoryMode(raw, fallback = 'core') {
  if (raw === undefined || raw === null || raw === '') return fallback;
  if (raw === false) return 'none';
  if (raw === true) return fallback;
  const s = String(raw).trim().toLowerCase();
  if (!s) return fallback;
  if (s === 'core' || s === 'summary' || s === 'compact') return 'core';
  if (s === 'full' || s === 'all' || s === 'complete') return 'full';
  if (s === 'none' || s === 'off' || s === 'false' || s === 'skip') return 'none';
  return null;
}

const TIER_PRIORITY = new Map([
  ['core drives', 0],
  ['standing directions', 1],
  ['repeated patterns', 2],
  ['superseded directions (historical)', 4],
  ['superseded directions', 4],
]);

function clampBudget(n, fallback = DEFAULT_MEMORY_BUDGET_CHARS) {
  const num = Number(n);
  if (!Number.isFinite(num) || num <= 0) return fallback;
  return Math.max(MIN_MEMORY_BUDGET_CHARS, Math.min(MAX_MEMORY_BUDGET_CHARS, Math.floor(num)));
}

// Compute a safe char budget for `<project_memory>` given a target model's
// context window in tokens. Large-window models (>= ~286K tokens, e.g. 512K
// Agy Neon and 1M Claude/Gemini) receive the full default (~100K tokens / 400K
// chars); smaller models scale proportionally (~35% on Turn 1, ~25% after
// compaction so the freshly freed window stays roomy and avoids immediate
// re-compaction loops).
function memoryBudgetForContextWindow(contextWindowTokens, { maxChars = DEFAULT_MEMORY_BUDGET_CHARS, postCompaction = false } = {}) {
  const cap = clampBudget(maxChars, DEFAULT_MEMORY_BUDGET_CHARS);
  const win = Number(contextWindowTokens);
  if (!Number.isFinite(win) || win <= 0) return cap;
  const ratio = postCompaction ? 0.25 : 0.35;
  const scaled = Math.round(win * ratio * 4);
  return Math.max(MIN_MEMORY_BUDGET_CHARS, Math.min(cap, scaled));
}

function tierPriorityOf(headingText) {
  const norm = String(headingText || '').replace(/^###\s+/, '').trim().toLowerCase();
  if (TIER_PRIORITY.has(norm)) return TIER_PRIORITY.get(norm);
  if (norm.startsWith('core')) return 0;
  if (norm.startsWith('standing')) return 1;
  if (norm.startsWith('pattern') || norm.startsWith('repeated')) return 2;
  if (norm.startsWith('superseded')) return 4;
  return 3;
}

function tierDisplayName(headingText) {
  return String(headingText || '').replace(/^###\s+/, '').trim() || 'evidence';
}

// Trim markdown cleanly on a paragraph, line, or word boundary and close any
// dangling triple-backtick code fence before appending an explicit notice.
function clipCleanMarkdown(text, maxChars, notice = '') {
  const src = String(text || '').trim();
  const limit = Math.max(0, Math.floor(Number(maxChars) || 0));
  if (!src || limit <= 0) return '';
  if (src.length <= limit) return src;

  const cleanNotice = String(notice || '').trim();
  const suffix = cleanNotice ? `\n\n${cleanNotice}` : '';
  const fenceReserve = 5; // "\n```"
  let bodyBudget = limit - suffix.length - fenceReserve;
  if (bodyBudget < 80) {
    // Extremely tight budget: fit whatever clean slice we can without exceeding limit.
    const raw = src.slice(0, Math.max(0, limit - 1)).trimEnd();
    return raw ? raw + '…' : '';
  }

  let cut = bodyBudget;
  const windowMin = Math.floor(bodyBudget * 0.65);

  const paraBreak = src.lastIndexOf('\n\n', cut);
  if (paraBreak >= windowMin) {
    cut = paraBreak;
  } else {
    const lineBreak = src.lastIndexOf('\n', cut);
    if (lineBreak >= windowMin) {
      cut = lineBreak;
    } else {
      const spaceBreak = src.lastIndexOf(' ', cut);
      if (spaceBreak >= windowMin) cut = spaceBreak;
    }
  }

  let out = src.slice(0, cut).trimEnd();
  // Close any unclosed fenced code block so downstream markdown/XML stays well-formed.
  const fenceCount = (out.match(/^```/gm) || []).length;
  if (fenceCount % 2 === 1) {
    out += '\n```';
  }
  const combined = suffix ? `${out}${suffix}` : out;
  return combined.length <= limit ? combined : combined.slice(0, limit).trimEnd();
}

// Detect an Intent Pyramid v3 document (`<!-- intent-pyramid:v3 -->` or `## Pillar map`).
function isIntentPyramidDoc(rawText) {
  const src = String(rawText || '');
  if (!src) return false;
  if (/<!--\s*intent-pyramid:v\d+\s*-->/i.test(src)) return true;
  return /(?:^|\n)## Pillar map\s*\n/.test(src) && /(?:^|\n)## Core intent\s*\n/.test(src);
}

// Pure zero-I/O Zoom 2 -> Zoom 1 projection for Intent Pyramid `intent.md`:
// keeps the Executive Apex (Core intent, Current direction, Standing mantras,
// Human intent seed, Pillar map, Global non-goals) + all `[hard]` constraints
// extracted from individual pillars, replacing verbose pillar bodies with a
// crisp retrieval pointer to full `intent.md` and `intent-atoms.md`.
function compressIntentPyramidToBrief(rawText, { projectName = '', intentPath = '' } = {}) {
  const src = String(rawText || '').replace(/\r\n/g, '\n').trim();
  if (!src || !isIntentPyramidDoc(src)) return src;

  const chunks = src.split(/\n(?=## )/);
  const preamble = chunks[0] || '';
  const keptApexTitles = new Set([
    'human intent seed (vouched)',
    'core intent',
    'current direction',
    'standing mantras',
    'pillar map',
  ]);
  const keptTailTitles = new Set([
    'global non-goals',
  ]);
  const skipTitles = new Set([
    'cross-cutting tensions & trade-offs',
    'open intent questions',
    'intent evidence',
  ]);

  const apexBlocks = [preamble.trim()];
  const tailBlocks = [];
  const hardConstraints = [];
  let pillarCount = 0;

  for (let i = 1; i < chunks.length; i++) {
    const block = chunks[i].trim();
    if (!block) continue;
    const nl = block.indexOf('\n');
    const heading = (nl >= 0 ? block.slice(0, nl) : block).replace(/^##\s+/, '').trim();
    const normHead = heading.toLowerCase();
    const body = nl >= 0 ? block.slice(nl + 1).trim() : '';

    if (keptApexTitles.has(normHead)) {
      apexBlocks.push(block);
    } else if (keptTailTitles.has(normHead)) {
      // Strip any trailing pyramid footer attached to the last section
      const cleaned = body.replace(/\n*> _\[Intent pyramid[\s\S]*$/i, '').trim();
      if (cleaned) tailBlocks.push(`## ${heading}\n\n${cleaned}`);
    } else if (!skipTitles.has(normHead)) {
      pillarCount++;
      for (const line of body.split('\n')) {
        const m = /^-\s+\[hard\]\s+(.+)$/i.exec(line.trim());
        if (m && hardConstraints.length < 16) {
          hardConstraints.push(`- **${heading}:** ${m[1].trim()}`);
        }
      }
    }
  }

  const out = [...apexBlocks];
  if (hardConstraints.length) {
    out.push(`## Hard constraints\n\n${hardConstraints.join('\n')}`);
  }
  out.push(...tailBlocks);

  const retrieval = [];
  if (projectName) retrieval.push(`use \`records_search\` scoped to project \`${projectName}\``);
  if (intentPath) retrieval.push(`read \`${intentPath}\``);
  const howTo = retrieval.length ? ` To inspect all ${pillarCount} full pillars and citations, ${retrieval.join(' or ')}.` : '';
  out.push(`> _[Intent pyramid (Zoom 1 brief): compacted ${pillarCount} thematic pillars to apex + pillar map + hard constraints.${howTo}]_`);
  return out.filter(Boolean).join('\n\n');
}

// Split an `intent.md` document into:
//   - synthesis: everything before `## Intent evidence` (all 11 synthesized
//     intent sections plus any human-written creation seed)
//   - evidenceIntro: short intro paragraph under `## Intent evidence`
//   - tiers: ordered array of `{ heading, name, priority, quotes: string[] }`
//
// Handles all 3 real formats on disk:
//   1. Pyramid v2 tiered (`### Core drives` / `### Standing directions` / ... -> `#### ...`)
//   2. Pre-pyramid flat (`### YYYY-MM-DD — ...` directly under `## Intent evidence`)
//   3. Minimal / human-seeded `intent.md` (no `## Intent evidence` heading)
function splitIntentDocument(rawText) {
  const src = String(rawText || '').replace(/\r\n/g, '\n').trim();
  if (!src) return { synthesis: '', evidenceIntro: '', tiers: [] };

  const evMatch = /(?:^|\n)## Intent evidence\b[^\n]*/.exec(src);
  if (!evMatch) {
    return { synthesis: src, evidenceIntro: '', tiers: [] };
  }

  const synthesis = src.slice(0, evMatch.index).trim();
  let evBody = src.slice(evMatch.index + evMatch[0].length).trim();

  // Strip any previously-appended budget/core footer if re-fitting an already assembled block.
  const budgetFooterIdx = evBody.lastIndexOf(EVIDENCE_FOOTER_PREFIX);
  const coreFooterIdx = evBody.lastIndexOf(CORE_EVIDENCE_FOOTER_PREFIX);
  const footerIdx = Math.max(budgetFooterIdx, coreFooterIdx);
  if (footerIdx >= 0) {
    evBody = evBody.slice(0, footerIdx).trim();
  }

  if (!evBody) {
    return { synthesis, evidenceIntro: '', tiers: [] };
  }

  // Detect whether `### ` headings are pyramid tiers or flat dated quotes.
  const hasKnownTiers = /^### (?:Core drives|Standing directions|Repeated patterns|Superseded directions\b)/m.test(evBody);

  if (hasKnownTiers) {
    const blocks = evBody.split(/\n(?=### )/);
    let evidenceIntro = '';
    const tiers = [];
    for (const block of blocks) {
      const trimmed = block.trim();
      if (!trimmed) continue;
      if (!trimmed.startsWith('### ')) {
        evidenceIntro = trimmed;
        continue;
      }
      const nl = trimmed.indexOf('\n');
      const heading = nl >= 0 ? trimmed.slice(0, nl).trim() : trimmed;
      const body = nl >= 0 ? trimmed.slice(nl + 1).trim() : '';
      const quotes = body
        ? body.split(/\n(?=#### )/).map(q => q.trim()).filter(Boolean)
        : [];
      if (quotes.length) {
        tiers.push({
          heading,
          name: tierDisplayName(heading),
          priority: tierPriorityOf(heading),
          quotes,
        });
      }
    }
    tiers.sort((a, b) => a.priority - b.priority);
    return { synthesis, evidenceIntro, tiers };
  }

  // Legacy flat format: `### YYYY-MM-DD — ...` directly under `## Intent evidence`.
  const flatBlocks = evBody.split(/\n(?=### )/);
  let evidenceIntro = '';
  const quotes = [];
  for (const b of flatBlocks) {
    const t = b.trim();
    if (!t) continue;
    if (t.startsWith('### ')) quotes.push(t);
    else if (!quotes.length) evidenceIntro = t;
    else quotes[quotes.length - 1] += '\n\n' + t;
  }
  if (!quotes.length) {
    return { synthesis, evidenceIntro: evBody, tiers: [] };
  }
  return {
    synthesis,
    evidenceIntro,
    tiers: [{ heading: null, name: 'Intent evidence quotes', priority: 1, quotes }],
  };
}

// Deterministic full-span bisection index ordering over [0 .. count - 1].
// Yields indices starting with oldest (0), newest (count - 1), then midpoint
// of the widest remaining gap, recursively (BFS). Selecting a prefix of this
// ordering preserves foundational quotes, current direction, and uniform
// coverage across the full project timeline without overweighting one end.
function selectSpanIndices(count) {
  if (count <= 0) return [];
  if (count === 1) return [0];
  const order = [0, count - 1];
  if (count === 2) return order;
  const queue = [[0, count - 1]];
  let head = 0;
  while (head < queue.length) {
    const [lo, hi] = queue[head++];
    if (hi - lo <= 1) continue;
    const mid = Math.floor((lo + hi) / 2);
    order.push(mid);
    if (mid - lo > 1) queue.push([lo, mid]);
    if (hi - mid > 1) queue.push([mid, hi]);
  }
  return order;
}

function buildEvidenceFooter({
  projectName,
  intentPath,
  includedByTier = [],
  omittedByTier = [],
  priorOmittedNote = '',
  profile = 'full',
  totalOmittedQuotes = 0,
}) {
  const incBits = includedByTier
    .filter(x => x.included > 0)
    .map(x => `${x.included}/${x.total} ${x.name}`);
  const omitBits = omittedByTier
    .filter(x => x.omitted > 0)
    .map(x => `${x.omitted} ${x.name}`);

  const summaryParts = [];
  if (profile === 'core' && !incBits.length) {
    if (totalOmittedQuotes > 0) {
      summaryParts.push(
        `omitted ${totalOmittedQuotes} verbatim intent evidence quote${totalOmittedQuotes === 1 ? '' : 's'}`
        + (omitBits.length ? ` (${omitBits.join(', ')})` : '')
      );
    } else if (omitBits.length) {
      summaryParts.push(`omitted ${omitBits.join(', ')}`);
    }
    if (priorOmittedNote) summaryParts.push(priorOmittedNote);
  } else {
    if (incBits.length) summaryParts.push(`included ${incBits.join(', ')} across the full project span`);
    if (omitBits.length) summaryParts.push(`omitted ${omitBits.join(', ')}`);
    if (priorOmittedNote) summaryParts.push(priorOmittedNote);
  }

  const retrieval = [];
  if (projectName) retrieval.push(`use \`records_search\` scoped to project \`${projectName}\``);
  if (intentPath) retrieval.push(`read \`${intentPath}\``);
  const howTo = retrieval.length
    ? (profile === 'core'
        ? ` To inspect verbatim evidence, ${retrieval.join(' or ')}.`
        : ` To inspect omitted evidence, ${retrieval.join(' or ')}.`)
    : '';

  const prefix = profile === 'core' ? CORE_EVIDENCE_FOOTER_PREFIX : EVIDENCE_FOOTER_PREFIX;
  return `${prefix} ${summaryParts.join('; ')}.${howTo}]_`;
}

// Assemble project memory cleanly from optional area docs, hub documents, and local workspace rules.
function assembleProjectMemory({
  projectName = 'project',
  areaName = '',
  areaDocs = [],      // [{ kind: 'overview'|'intent'|'environment'|'status', text, path? }]
  hubDocs = [],       // [{ kind: 'overview'|'intent'|'environment'|'status', text, path? }]
  localRules = [],    // [{ name: 'AGENTS.md'|'CLAUDE.md', text, path? }]
  readme = null,      // { name?: 'README.md', text, path? } (fallback ONLY if no hubDocs, no areaDocs, and no localRules)
  budgetChars = DEFAULT_MEMORY_BUDGET_CHARS,
  includeEvidence = true,
  priorOmittedNote = '',
} = {}) {
  const budget = clampBudget(budgetChars, DEFAULT_MEMORY_BUDGET_CHARS);
  const wantEvidence = includeEvidence !== false;
  const profile = wantEvidence ? 'full' : 'core';
  const name = String(projectName || 'project').trim() || 'project';
  const cleanArea = String(areaName || '').trim();

  const normalizedArea = (Array.isArray(areaDocs) ? areaDocs : [])
    .filter(d => d && typeof d.text === 'string' && d.text.trim())
    .map(d => ({
      kind: String(d.kind || '').trim().toLowerCase(),
      text: d.text.replace(/\r\n/g, '\n').trim(),
      path: d.path || null,
    }));

  const normalizedHub = (Array.isArray(hubDocs) ? hubDocs : [])
    .filter(d => d && typeof d.text === 'string' && d.text.trim())
    .map(d => ({
      kind: String(d.kind || '').trim().toLowerCase(),
      text: d.text.replace(/\r\n/g, '\n').trim(),
      path: d.path || null,
    }));

  const normalizedRules = (Array.isArray(localRules) ? localRules : [])
    .filter(r => r && typeof r.text === 'string' && r.text.trim())
    .map(r => ({
      name: String(r.name || 'AGENTS.md').trim(),
      text: r.text.replace(/\r\n/g, '\n').trim(),
      path: r.path || null,
    }));

  const cleanReadme = (readme && typeof readme.text === 'string' && readme.text.trim())
    ? { name: String(readme.name || 'README.md').trim(), text: readme.text.replace(/\r\n/g, '\n').trim(), path: readme.path || null }
    : null;

  // Separate `intent.md` into synthesis (Phase 1) and `## Intent evidence` (Phase 2).
  // Narrow before wide: when area docs exist, area docs ride first and area
  // evidence takes priority over parent-project evidence.
  let intentEvidence = null; // { intro, tiers, path, rawChars }
  let totalRawChars = 0;

  // Build Phase 1 candidate sections in canonical display order.
  // Priority weights control which sections stay protected if Phase 1 itself
  // overflows a very tight budget (e.g. a 32K local model).
  const phase1 = [];
  let anyRuleTruncated = false;
  const truncatedSections = [];

  if (normalizedArea.length) {
    const areaByKind = new Map();
    for (const d of normalizedArea) {
      if (!areaByKind.has(d.kind)) areaByKind.set(d.kind, d);
    }
    const areaTag = cleanArea ? ` (${cleanArea})` : '';
    for (const kind of CORE_DOC_ORDER) {
      const doc = areaByKind.get(kind);
      if (!doc) continue;
      totalRawChars += doc.text.length + kind.length + areaTag.length + 10;
      if (kind === 'intent') {
        const split = splitIntentDocument(doc.text);
        if (split.synthesis) {
          let body = split.synthesis;
          const isPyr = isIntentPyramidDoc(body);
          if (!wantEvidence && isPyr && body.length > CORE_INTENT_BRIEF_CHARS) {
            body = compressIntentPyramidToBrief(body, { projectName: name, intentPath: doc.path || '' });
            anyRuleTruncated = true;
            truncatedSections.push(`area:${kind}`);
          }
          phase1.push({
            key: `area:${kind}`,
            header: `## area ${kind}${areaTag}`,
            body,
            path: doc.path,
            priority: 0,
            isIntentPyramid: isPyr,
          });
        }
        if (split.tiers.length) {
          const rawEvChars = split.tiers.reduce((s, t) => s + t.quotes.reduce((qs, q) => qs + q.length + 2, 0), 0);
          intentEvidence = {
            intro: split.evidenceIntro,
            tiers: split.tiers,
            path: doc.path,
            rawChars: rawEvChars,
          };
        }
      } else {
        let body = doc.text;
        if (kind === 'work' && body.length > WORK_DOC_MAX_CHARS) {
          const note = `> _[Truncated area \`work\` cleanly at ${WORK_DOC_MAX_CHARS.toLocaleString()} chars (full file is ${doc.text.length.toLocaleString()} chars${doc.path ? `: \`${doc.path}\`` : ''}).]_`;
          body = clipCleanMarkdown(body, WORK_DOC_MAX_CHARS, note);
          anyRuleTruncated = true;
          truncatedSections.push(`area:${kind}`);
        }
        phase1.push({
          key: `area:${kind}`,
          header: `## area ${kind}${areaTag}`,
          body,
          path: doc.path,
          priority: kind === 'overview' ? 0 : kind === 'work' ? 4 : 1,
        });
      }
    }
  }

  const docByKind = new Map();
  for (const d of normalizedHub) {
    if (!docByKind.has(d.kind)) docByKind.set(d.kind, d);
  }

  for (const kind of CORE_DOC_ORDER) {
    const doc = docByKind.get(kind);
    if (!doc) continue;
    totalRawChars += doc.text.length + kind.length + 4;
    if (kind === 'intent') {
      const split = splitIntentDocument(doc.text);
      if (split.synthesis) {
        let body = split.synthesis;
        const isPyr = isIntentPyramidDoc(body);
        if (!wantEvidence && isPyr && body.length > CORE_INTENT_BRIEF_CHARS) {
          body = compressIntentPyramidToBrief(body, { projectName: name, intentPath: doc.path || '' });
          anyRuleTruncated = true;
          truncatedSections.push('intent');
        }
        phase1.push({
          key: 'intent',
          header: '## intent',
          body,
          path: doc.path,
          priority: normalizedArea.length ? 2 : 1,
          isIntentPyramid: isPyr,
        });
      }
      if (split.tiers.length && !intentEvidence) {
        const rawEvChars = split.tiers.reduce((s, t) => s + t.quotes.reduce((qs, q) => qs + q.length + 2, 0), 0);
        intentEvidence = {
          intro: split.evidenceIntro,
          tiers: split.tiers,
          path: doc.path,
          rawChars: rawEvChars,
        };
      }
    } else {
      let body = doc.text;
      if (kind === 'work' && body.length > WORK_DOC_MAX_CHARS) {
        const note = `> _[Truncated \`work\` cleanly at ${WORK_DOC_MAX_CHARS.toLocaleString()} chars (full file is ${doc.text.length.toLocaleString()} chars${doc.path ? `: \`${doc.path}\`` : ''}).]_`;
        body = clipCleanMarkdown(body, WORK_DOC_MAX_CHARS, note);
        anyRuleTruncated = true;
        truncatedSections.push('work');
      }
      phase1.push({
        key: kind,
        header: `## ${kind}`,
        body,
        path: doc.path,
        priority: kind === 'work'
          ? 5
          : (normalizedArea.length ? (kind === 'overview' ? 2 : 3) : (kind === 'overview' ? 0 : kind === 'status' ? 2 : 3)),
      });
    }
  }

  // Include any non-standard hub docs if present.
  for (const doc of normalizedHub) {
    if (CORE_DOC_ORDER.includes(doc.kind)) continue;
    totalRawChars += doc.text.length + doc.kind.length + 4;
    phase1.push({
      key: doc.kind || 'doc',
      header: `## ${doc.kind || 'doc'}`,
      body: doc.text,
      path: doc.path,
      priority: 4,
    });
  }

  // Local project rules (AGENTS.md / CLAUDE.md) — cleanly bounded, placed BEFORE evidence.
  for (const rule of normalizedRules) {
    totalRawChars += rule.text.length + rule.name.length + 4;
    let body = rule.text;
    if (body.length > LOCAL_RULE_MAX_CHARS) {
      const note = `> _[Truncated ${rule.name} cleanly at ${LOCAL_RULE_MAX_CHARS.toLocaleString()} chars (full file is ${rule.text.length.toLocaleString()} chars${rule.path ? `: \`${rule.path}\`` : ''}).]_`;
      body = clipCleanMarkdown(body, LOCAL_RULE_MAX_CHARS, note);
      anyRuleTruncated = true;
      truncatedSections.push(rule.name);
    }
    phase1.push({
      key: rule.name,
      header: `## ${rule.name}`,
      body,
      path: rule.path,
      priority: 2,
    });
  }

  // README.md fallback ONLY when NO hub memory AND NO local AGENTS.md/CLAUDE.md exist.
  if (!phase1.length && !intentEvidence && cleanReadme) {
    totalRawChars += cleanReadme.text.length + cleanReadme.name.length + 4;
    let body = cleanReadme.text;
    if (body.length > README_FALLBACK_MAX_CHARS) {
      const note = `> _[Truncated ${cleanReadme.name} cleanly at ${README_FALLBACK_MAX_CHARS.toLocaleString()} chars (full file is ${cleanReadme.text.length.toLocaleString()} chars${cleanReadme.path ? `: \`${cleanReadme.path}\`` : ''}).]_`;
      body = clipCleanMarkdown(body, README_FALLBACK_MAX_CHARS, note);
      anyRuleTruncated = true;
      truncatedSections.push(cleanReadme.name);
    }
    phase1.push({
      key: cleanReadme.name,
      header: `## ${cleanReadme.name}`,
      body,
      path: cleanReadme.path,
      priority: 5,
    });
  }

  if (!phase1.length && !intentEvidence) return null;

  // ---- Phase 1 allocation (core docs + local rules) ----
  const sepLen = 2; // '\n\n'
  let renderedPhase1 = phase1.map(sec => ({
    ...sec,
    rendered: `${sec.header}\n${sec.body}`,
  }));
  let phase1TotalLen = renderedPhase1.reduce((acc, s, i) => acc + s.rendered.length + (i > 0 ? sepLen : 0), 0);

  let phase1Truncated = anyRuleTruncated;
  let coreDocsTrimmed = false;
  const keptPhase1 = [];

  // Tight-window graceful zoom-down: before slicing any Phase 1 doc by paragraph,
  // try projecting any Zoom 2 Intent Pyramid down to Zoom 1 Ultra-Dense Brief!
  if (phase1TotalLen > budget) {
    let zoomed = false;
    renderedPhase1 = renderedPhase1.map(sec => {
      if (sec.isIntentPyramid && !sec.body.includes('Intent pyramid (Zoom 1 brief):')) {
        const brief = compressIntentPyramidToBrief(sec.body, { projectName: name, intentPath: sec.path || '' });
        if (brief && brief.length < sec.body.length) {
          zoomed = true;
          if (!truncatedSections.includes(sec.key)) truncatedSections.push(sec.key);
          return { ...sec, body: brief, rendered: `${sec.header}\n${brief}` };
        }
      }
      return sec;
    });
    if (zoomed) {
      phase1Truncated = true;
      phase1TotalLen = renderedPhase1.reduce((acc, s, i) => acc + s.rendered.length + (i > 0 ? sepLen : 0), 0);
    }
  }

  if (phase1TotalLen <= budget) {
    for (const s of renderedPhase1) keptPhase1.push(s);
  } else {
    // Tight budget (e.g., tiny local model with huge environment.md):
    // Water-fill smallest sections first (within priority) so compact high-signal
    // docs (AGENTS.md, status, overview) stay 100% intact and only the oversized
    // docs trim cleanly on markdown paragraph/line boundaries.
    phase1Truncated = true;
    coreDocsTrimmed = true;
    const footerReserve = (intentEvidence || priorOmittedNote) ? 380 : 0;
    const usable = Math.max(2000, budget - footerReserve);
    const alloc = new Map();
    let remaining = usable - Math.max(0, renderedPhase1.length - 1) * sepLen;
    let pool = [...renderedPhase1];

    // Iteratively lock in every section whose full length fits in the current fair share.
    while (pool.length > 0) {
      const fairShare = Math.floor(remaining / pool.length);
      const small = pool.filter(s => s.rendered.length <= fairShare);
      if (!small.length) break;
      for (const s of small) {
        alloc.set(s.key, s.rendered.length);
        remaining -= s.rendered.length;
      }
      pool = pool.filter(s => s.rendered.length > fairShare);
    }

    // Divide remaining budget among the overflowing sections, weighted slightly by priority.
    if (pool.length > 0) {
      pool.sort((a, b) => a.priority - b.priority);
      const weights = pool.map(s => (s.priority <= 1 ? 1.25 : s.priority === 2 ? 1.0 : s.priority <= 3 ? 0.85 : 0.6));
      const totalW = weights.reduce((a, b) => a + b, 0);
      let left = remaining;
      for (let i = 0; i < pool.length; i++) {
        const sec = pool[i];
        const share = i === pool.length - 1
          ? left
          : Math.min(sec.rendered.length, Math.floor((remaining * weights[i]) / totalW));
        alloc.set(sec.key, Math.max(0, share));
        left -= Math.max(0, share);
      }
    }

    for (const sec of renderedPhase1) {
      const cap = alloc.get(sec.key) || 0;
      if (sec.rendered.length <= cap) {
        keptPhase1.push(sec);
        continue;
      }
      if (cap < sec.header.length + 60) {
        truncatedSections.push(sec.key);
        continue;
      }
      const bodyBudget = cap - sec.header.length - 1;
      const note = `> _[Truncated \`${sec.key}\` cleanly to fit context budget (full section is ${sec.body.length.toLocaleString()} chars${sec.path ? `: \`${sec.path}\`` : ''}).]_`;
      const clippedBody = clipCleanMarkdown(sec.body, bodyBudget, note);
      if (clippedBody) {
        keptPhase1.push({ ...sec, body: clippedBody, rendered: `${sec.header}\n${clippedBody}` });
        if (!truncatedSections.includes(sec.key)) truncatedSections.push(sec.key);
      }
    }
  }

  const outputSections = keptPhase1.map(s => s.rendered);
  const includedSources = [];
  const seenSources = new Set();
  const addSource = fp => {
    if (fp && !seenSources.has(fp)) {
      seenSources.add(fp);
      includedSources.push(fp);
    }
  };
  for (const s of keptPhase1) addSource(s.path);

  let usedChars = outputSections.reduce((acc, s, i) => acc + s.length + (i > 0 ? sepLen : 0), 0);

  // ---- Phase 2 allocation (`## Intent evidence`, tier-prioritized, whole-quote boundaries) ----
  let evidenceQuotesIncluded = 0;
  let evidenceQuotesTotal = 0;
  let evidenceQuotesOmitted = 0;
  const omittedTiers = [];
  const includedByTier = [];
  const omittedByTier = [];

  if (intentEvidence && intentEvidence.tiers.length) {
    for (const t of intentEvidence.tiers) evidenceQuotesTotal += t.quotes.length;

    const evHeader = '## Intent evidence';
    const evIntro = intentEvidence.intro
      ? `${evHeader}\n\n${intentEvidence.intro}`
      : evHeader;

    // Worst-case footer length estimate so we never overflow budget when adding the footer.
    const worstFooter = buildEvidenceFooter({
      projectName: name,
      intentPath: intentEvidence.path,
      includedByTier: intentEvidence.tiers.map(t => ({ name: t.name, included: t.quotes.length, total: t.quotes.length })),
      omittedByTier: intentEvidence.tiers.map(t => ({ name: t.name, omitted: t.quotes.length })),
      priorOmittedNote,
    });
    const footerReserve = worstFooter.length + 4;

    const evOverhead = (outputSections.length ? sepLen : 0) + evIntro.length;
    const availForEvidenceBody = budget - usedChars - evOverhead;

    // First check if ALL tiers fit without needing any footer at all!
    const allTierBlocks = intentEvidence.tiers.map(t =>
      (t.heading ? `${t.heading}\n\n` : '') + t.quotes.join('\n\n')
    );
    const fullEvidenceBlock = `${evIntro}\n\n${allTierBlocks.join('\n\n')}`;
    const fullWithPriorFooter = priorOmittedNote
      ? `${fullEvidenceBlock}\n\n${buildEvidenceFooter({
          projectName: name,
          intentPath: intentEvidence.path,
          includedByTier: intentEvidence.tiers.map(t => ({ name: t.name, included: t.quotes.length, total: t.quotes.length })),
          omittedByTier: [],
          priorOmittedNote,
        })}`
      : fullEvidenceBlock;

    if (!wantEvidence) {
      for (const tier of intentEvidence.tiers) {
        evidenceQuotesOmitted += tier.quotes.length;
        includedByTier.push({ name: tier.name, included: 0, total: tier.quotes.length });
        omittedByTier.push({ name: tier.name, omitted: tier.quotes.length });
        omittedTiers.push(tier.name);
      }
      const footer = buildEvidenceFooter({
        projectName: name,
        intentPath: intentEvidence.path,
        includedByTier,
        omittedByTier,
        priorOmittedNote,
        profile: 'core',
        totalOmittedQuotes: evidenceQuotesTotal,
      });
      if (usedChars + sepLen + evHeader.length + 2 + footer.length <= budget) {
        outputSections.push(`${evHeader}\n\n${footer}`);
      } else if (usedChars + sepLen + footer.length <= budget) {
        outputSections.push(footer);
      }
    } else if (!coreDocsTrimmed && usedChars + (outputSections.length ? sepLen : 0) + fullWithPriorFooter.length <= budget) {
      outputSections.push(fullWithPriorFooter);
      addSource(intentEvidence.path);
      evidenceQuotesIncluded = evidenceQuotesTotal;
      for (const t of intentEvidence.tiers) {
        includedByTier.push({ name: t.name, included: t.quotes.length, total: t.quotes.length });
      }
      usedChars += (outputSections.length > 1 ? sepLen : 0) + fullWithPriorFooter.length;
    } else {
      // Budgeted tier-by-tier whole-quote packing with full-span bisection.
      // When core docs already had to be trimmed for a tiny budget, keep zero
      // raw evidence quotes and emit only the retrieval pointer footer.
      let rem = coreDocsTrimmed ? 0 : (availForEvidenceBody - footerReserve);
      const builtTierChunks = [];

      for (const tier of intentEvidence.tiers) {
        const tierPrefix = tier.heading ? `${tier.heading}\n\n` : '';
        const tierFull = tierPrefix + tier.quotes.join('\n\n');
        const neededFull = sepLen + tierFull.length;

        if (rem >= neededFull) {
          builtTierChunks.push(tierFull);
          rem -= neededFull;
          evidenceQuotesIncluded += tier.quotes.length;
          includedByTier.push({ name: tier.name, included: tier.quotes.length, total: tier.quotes.length });
          continue;
        }

        // Partial tier fit: select whole quotes across the full timeline via deterministic bisection.
        const minForTier = sepLen + tierPrefix.length;
        if (rem > minForTier + 80) {
          let tierRem = rem - minForTier;
          const chosenIndices = [];
          const spanOrder = selectSpanIndices(tier.quotes.length);
          for (const idx of spanOrder) {
            const q = tier.quotes[idx];
            const cost = q.length + (chosenIndices.length > 0 ? sepLen : 0);
            if (cost <= tierRem) {
              chosenIndices.push(idx);
              tierRem -= cost;
            }
          }
          if (chosenIndices.length > 0) {
            chosenIndices.sort((a, b) => a - b);
            const partialText = tierPrefix + chosenIndices.map(i => tier.quotes[i]).join('\n\n');
            builtTierChunks.push(partialText);
            rem -= (sepLen + partialText.length);
            evidenceQuotesIncluded += chosenIndices.length;
            const omittedCount = tier.quotes.length - chosenIndices.length;
            evidenceQuotesOmitted += omittedCount;
            includedByTier.push({ name: tier.name, included: chosenIndices.length, total: tier.quotes.length });
            omittedByTier.push({ name: tier.name, omitted: omittedCount });
            if (omittedCount > 0) omittedTiers.push(tier.name);
            continue;
          }
        }

        // Tier does not fit at all.
        evidenceQuotesOmitted += tier.quotes.length;
        includedByTier.push({ name: tier.name, included: 0, total: tier.quotes.length });
        omittedByTier.push({ name: tier.name, omitted: tier.quotes.length });
        omittedTiers.push(tier.name);
      }

      const footer = buildEvidenceFooter({
        projectName: name,
        intentPath: intentEvidence.path,
        includedByTier,
        omittedByTier,
        priorOmittedNote,
        profile,
      });

      if (builtTierChunks.length > 0) {
        const block = `${evIntro}\n\n${builtTierChunks.join('\n\n')}\n\n${footer}`;
        outputSections.push(block);
        addSource(intentEvidence.path);
      } else if (usedChars + sepLen + evHeader.length + 2 + footer.length <= budget) {
        // Zero quotes fit on this tiny window, but leave the explicit pointer!
        outputSections.push(`${evHeader}\n\n${footer}`);
      } else if (usedChars + sepLen + footer.length <= budget) {
        outputSections.push(footer);
      }
    }
  } else if (priorOmittedNote) {
    const intentSec = phase1.find(s => s.key === 'area:intent' || s.key === 'intent');
    const note = buildEvidenceFooter({
      projectName: name,
      intentPath: (intentSec && intentSec.path) || null,
      priorOmittedNote,
      profile,
    });
    if (usedChars + sepLen + note.length <= budget) outputSections.push(note);
  }

  const fullText = outputSections.join('\n\n');
  if (!fullText.trim()) return null;

  const truncated = Boolean(phase1Truncated || evidenceQuotesOmitted > 0 || priorOmittedNote);
  const omitted = truncated ? {
    ...(truncatedSections.length ? { sections: truncatedSections } : {}),
    ...(evidenceQuotesOmitted > 0 ? {
      evidenceQuotesIncluded,
      evidenceQuotesTotal,
      evidenceQuotesOmitted,
      evidenceTiersOmitted: omittedTiers,
      ...(profile === 'core' ? { reason: 'core-profile' } : {}),
    } : {}),
  } : null;

  return {
    id: cleanArea ? `mem_${name}_${cleanArea.replace(/[^a-zA-Z0-9_-]+/g, '_')}` : `mem_${name}`,
    kind: 'project-memory',
    profile,
    label: cleanArea ? `Project Memory · ${name} / ${cleanArea}` : `Project Memory · ${name}`,
    projectName: name,
    ...(cleanArea ? { areaName: cleanArea } : {}),
    sources: includedSources,
    charCount: fullText.length,
    estTokens: Math.ceil(fullText.length / 4),
    totalRawChars: Math.max(totalRawChars, fullText.length),
    budgetChars: budget,
    truncated,
    ...(omitted ? { omitted } : {}),
    text: fullText,
  };
}

// Parse an already-assembled `<project_memory>` text back into structured inputs
// so we can cleanly re-budget it for a smaller target model window without
// mid-word/mid-quote slicing.
const TOP_SECTION_RE = /(?:^|\n\n)## ((?:area )?(?:overview|intent|environment|status|work)(?: \([^)\n]+\))?|(?:AGENTS|CLAUDE)\.md(?: \([^)\n]+\))?|README\.md|Intent evidence)\n/g;

function parseAssembledProjectMemory(text, sources = []) {
  const src = String(text || '').replace(/\r\n/g, '\n');
  const matches = [];
  TOP_SECTION_RE.lastIndex = 0;
  let m;
  while ((m = TOP_SECTION_RE.exec(src)) !== null) {
    matches.push({
      key: m[1],
      start: m.index,
      bodyStart: m.index + m[0].length,
    });
  }
  if (!matches.length) return null;

  const findSource = name => {
    const low = name.toLowerCase();
    return (Array.isArray(sources) ? sources : []).find(s => {
      const base = String(s || '').split(/[\\/]/).pop().toLowerCase();
      return base === low || base === `${low}.md`;
    }) || null;
  };

  const areaDocs = [];
  let areaName = '';
  const hubDocs = [];
  const localRules = [];
  let readme = null;
  let areaIntentDoc = null;
  let intentDoc = null;
  let evidenceBody = '';

  for (let i = 0; i < matches.length; i++) {
    const cur = matches[i];
    const nextStart = i + 1 < matches.length ? matches[i + 1].start : src.length;
    const body = src.slice(cur.bodyStart, nextStart).trim();
    if (!body) continue;
    const areaMatch = /^area (overview|intent|environment|status|work)(?: \(([^)\n]+)\))?$/.exec(cur.key);
    if (areaMatch) {
      const kind = areaMatch[1];
      if (areaMatch[2] && !areaName) areaName = areaMatch[2].trim();
      const entry = { kind, text: body, path: findSource(kind) };
      areaDocs.push(entry);
      if (kind === 'intent') areaIntentDoc = entry;
    } else if (CORE_DOC_ORDER.includes(cur.key)) {
      const entry = { kind: cur.key, text: body, path: findSource(cur.key) };
      hubDocs.push(entry);
      if (cur.key === 'intent') intentDoc = entry;
    } else if (/^(?:AGENTS|CLAUDE)\.md(?: \([^)\n]+\))?$/.test(cur.key)) {
      const base = cur.key.split(' ')[0];
      localRules.push({ name: cur.key, text: body, path: findSource(base) });
    } else if (cur.key === 'README.md') {
      readme = { name: 'README.md', text: body, path: findSource('README.md') };
    } else if (cur.key === 'Intent evidence') {
      evidenceBody = body;
    }
  }

  if (evidenceBody) {
    const targetIntent = areaIntentDoc || intentDoc;
    if (targetIntent) {
      targetIntent.text = `${targetIntent.text}\n\n## Intent evidence\n\n${evidenceBody}`;
    } else {
      hubDocs.push({ kind: 'intent', text: `## Intent evidence\n\n${evidenceBody}`, path: findSource('intent') });
    }
  }

  if (!areaDocs.length && !hubDocs.length && !localRules.length && !readme) return null;
  return { areaName, areaDocs, hubDocs, localRules, readme };
}

// Fit a `project-memory` part cleanly into `targetBudgetChars` (and optional
// hard UTF-8 byte ceiling `maxUtf8Bytes`, e.g. Antigravity's 192,000-byte
// TrajectoryTruncator limit on a single USER_INPUT step).
// Never mutates the input part; returns the original part unchanged when it
// already fits.
function fitProjectMemoryPart(part, targetBudgetChars, { maxUtf8Bytes = null } = {}) {
  if (!part || typeof part !== 'object' || !part.text) return part;
  const raw = String(part.text);
  const byteCap = Number.isFinite(Number(maxUtf8Bytes)) && Number(maxUtf8Bytes) > 0
    ? Math.floor(Number(maxUtf8Bytes))
    : null;
  const requestedChars = Number.isFinite(Number(targetBudgetChars)) && Number(targetBudgetChars) > 0
    ? Math.floor(Number(targetBudgetChars))
    : DEFAULT_MEMORY_BUDGET_CHARS;
  const charCap = byteCap != null ? Math.min(requestedChars, byteCap) : requestedChars;

  if (raw.length <= charCap && (byteCap == null || utf8ByteLength(raw) <= byteCap)) {
    return part;
  }

  const projectName = part.projectName
    || String(part.label || '').replace(/^Project Memory\s*·\s*/i, '').trim()
    || 'project';

  const isCoreProfile = part.profile === 'core';
  const priorOmittedCount = Number(part.omitted && part.omitted.evidenceQuotesOmitted) || 0;
  const priorOmitted = priorOmittedCount > 0
    ? (isCoreProfile
        ? `omitted ${priorOmittedCount} verbatim intent evidence quote${priorOmittedCount === 1 ? '' : 's'}`
        : `plus ${priorOmittedCount} earlier-omitted evidence quotes`)
    : '';

  const parsed = parseAssembledProjectMemory(raw, part.sources || []);

  const buildAtChars = (budgetChars) => {
    const safeChars = Math.max(512, Math.floor(budgetChars));
    if (parsed && safeChars >= MIN_MEMORY_BUDGET_CHARS) {
      const fitted = assembleProjectMemory({
        projectName,
        areaName: part.areaName || parsed.areaName || '',
        areaDocs: parsed.areaDocs || [],
        hubDocs: parsed.hubDocs,
        localRules: parsed.localRules,
        readme: parsed.readme,
        budgetChars: safeChars,
        includeEvidence: !isCoreProfile,
        priorOmittedNote: priorOmitted,
      });
      if (fitted) {
        return {
          ...part,
          ...fitted,
          id: part.id || fitted.id,
          label: part.label || fitted.label,
          totalRawChars: Math.max(Number(part.totalRawChars || 0), raw.length, fitted.totalRawChars),
          ...(priorOmittedCount > 0 && !(fitted.omitted && fitted.omitted.evidenceQuotesOmitted > 0) ? {
            omitted: {
              ...(fitted.omitted || {}),
              evidenceQuotesIncluded: 0,
              evidenceQuotesTotal: Number((part.omitted && part.omitted.evidenceQuotesTotal) || priorOmittedCount),
              evidenceQuotesOmitted: priorOmittedCount,
              ...(isCoreProfile ? { reason: 'core-profile' } : {}),
            },
          } : {}),
        };
      }
    }
    // Structured sub-12K fallback (e.g. giant user paste crowding Antigravity's 192KB step cap)
    // or unstructured custom project-memory text: clip cleanly on markdown boundaries.
    const note = `> _[Project memory trimmed cleanly to ~${Math.ceil(safeChars / 4).toLocaleString()} tokens to fit target prompt budget (original was ${raw.length.toLocaleString()} chars).]_`;
    const clipped = clipCleanMarkdown(raw, safeChars, note);
    return {
      ...part,
      text: clipped,
      charCount: clipped.length,
      estTokens: Math.ceil(clipped.length / 4),
      totalRawChars: Math.max(Number(part.totalRawChars || 0), raw.length),
      budgetChars: safeChars,
      truncated: true,
    };
  };

  let curChars = charCap;
  let out = buildAtChars(curChars);
  if (byteCap != null) {
    // Iteratively tighten if multibyte UTF-8 characters (—, ·, →, emojis, CJK)
    // push UTF-8 byte length above `byteCap`.
    for (let pass = 0; pass < 5; pass++) {
      const curBytes = utf8ByteLength(out.text);
      if (curBytes <= byteCap) break;
      const ratio = byteCap / Math.max(1, curBytes);
      const nextChars = Math.max(256, Math.min(curChars - 64, Math.floor(out.text.length * ratio * 0.98)));
      if (nextChars >= curChars) break;
      curChars = nextChars;
      out = buildAtChars(curChars);
    }
    // Absolute last-resort UTF-8 byte clamp (never allow exceeding `byteCap`).
    if (utf8ByteLength(out.text) > byteCap) {
      let lo = 0;
      let hi = out.text.length;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (utf8ByteLength(out.text.slice(0, mid)) <= Math.max(0, byteCap - 160)) lo = mid;
        else hi = mid - 1;
      }
      const note = '\n\n> _[Project memory trimmed to fit harness single-message byte limit.]_';
      const base = clipCleanMarkdown(out.text, Math.max(0, lo), '');
      const text = utf8ByteLength(base + note) <= byteCap ? (base + note) : base;
      out = {
        ...out,
        text,
        charCount: text.length,
        estTokens: Math.ceil(text.length / 4),
        truncated: true,
      };
    }
  }
  return out;
}

module.exports = {
  DEFAULT_MEMORY_BUDGET_CHARS,
  MIN_MEMORY_BUDGET_CHARS,
  MAX_MEMORY_BUDGET_CHARS,
  LOCAL_RULE_MAX_CHARS,
  WORK_DOC_MAX_CHARS,
  CORE_INTENT_BRIEF_CHARS,
  README_FALLBACK_MAX_CHARS,
  HARNESS_MAX_PROMPT_BYTES,
  CORE_DOC_ORDER,
  PROJECT_MEMORY_MODES,
  normalizeProjectMemoryMode,
  clampBudget,
  maxPromptBytesForAgent,
  utf8ByteLength,
  memoryBudgetForContextWindow,
  clipCleanMarkdown,
  isIntentPyramidDoc,
  compressIntentPyramidToBrief,
  splitIntentDocument,
  selectSpanIndices,
  assembleProjectMemory,
  parseAssembledProjectMemory,
  fitProjectMemoryPart,
};
