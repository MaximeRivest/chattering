'use strict';
// memory-pyramid.js — pure, zero-I/O helpers for Chattering's memory pyramid
// (design/27-memory-pyramid.md):
//   - Split dialogue vs tools/work leaf freshness so adding/upgrading the
//     tools/work lane never invalidates existing dialogue/intent leaves.
//   - Delegated & Goal-attempt eligibility for non-intent lanes (work,
//     environment, problems) while strictly excluding them from human intent.
//   - Full-span deterministic activity-spine compression so 700–3,600-tool-call
//     conversations retain every phase, pivot, error, edit, and assistant
//     conclusion without middle amputation.
//   - Normalization, short session IDs, work-lane weighing helpers, and dense
//     Markdown rendering for `work.md` (strictly non-authoritative scouting log).

const crypto = require('crypto');

const LEAF_VERSION = 2;       // dialogue/intent extraction version (v2: force + situation + optional atom point/anchor)
const TOOLS_LEAF_VERSION = 3; // tools/work extraction version (v3: full-span activity spine + attempts + mistakes)
const INTENT_PYRAMID_VERSION = 3; // hierarchical thematic Intent Pyramid (Zoom 1/2/3 + anti-drift verifiers)
const MEMORY_DOC_KINDS = Object.freeze(['overview', 'intent', 'environment', 'status', 'work']);

// Intent Pyramid constants (Stage 0 cleaning, taxonomy hysteresis, citation compaction)
const INTENT_ATOM_BATCH_MAX_ITEMS = 42;
const INTENT_ATOM_BATCH_MAX_CHARS = 24000;
const INTENT_MACRO_MIN_CHARS = 70;
const INTENT_MACRO_MIN_SESSIONS = 4;
const INTENT_MACRO_RESIDUAL_DROP_CHARS = 70;
const INTENT_TAXONOMY_GROWTH_RATIO = 0.20;
const INTENT_TAXONOMY_GROWTH_MIN_NEW = 25;
const INTENT_TAXONOMY_UNFIT_THRESHOLD = 5;
const INTENT_UNFIT_PILLAR_ID = '_unfit';
const INTENT_MAX_INLINE_CITES = 3;
const VALID_INTENT_TIERS = Object.freeze(new Set(['core', 'standing', 'pattern', 'superseded', 'one-off']));
const VALID_INTENT_SIGNALS = Object.freeze(new Set(['core', 'standing', 'constraint', 'non-goal', 'evolution', 'trivial']));
const VALID_INTENT_FORCES = Object.freeze(new Set(['reactive-fix', 'local-preference', 'considered-direction', 'core-drive']));

// Live mid-conversation checkpointing for long-running marathon sessions:
// extract a fresh tools/work leaf once a still-open chat adds >=150 tool calls
// and at least 10 minutes have elapsed since its last tools build.
const MARATHON_TOOL_DELTA = 150;
const MARATHON_MIN_INTERVAL_MS = 10 * 60 * 1000;

// Above this many raw attempt+mistake items across a project's leaves, run the
// incremental Layer 1.5 weighing/pruning pass (mirroring intent_weigh) before
// Layer 2 synthesis so obsolete dead ends and noise are pruned globally.
const WORK_WEIGH_THRESHOLD = 25;
// Cap items per `work_weigh` chunk independently of input tokens: each candidate
// is ~100 input tokens, so sizing solely by input budget packs 170+ items into
// one call and creates multi-minute generation stragglers / output-cap risk.
const WORK_WEIGH_MAX_ITEMS = 80;

const VALID_ATTEMPT_OUTCOMES = Object.freeze(new Set(['worked', 'failed', 'mixed', 'reverted', 'abandoned']));
const VALID_CAUGHT_BY = Object.freeze(new Set(['user', 'error', 'test', 'self']));
const VALID_WORK_TIERS = Object.freeze(new Set(['active-finding', 'recurring-mistake', 'milestone', 'superseded', 'noise']));
const SURVIVING_WORK_TIERS = Object.freeze(new Set(['active-finding', 'recurring-mistake', 'milestone']));

const READ_POLL_TOOL_RE = /^(?:read|read_file|view_file|view_file_outline|view_code_item|grep|rg|grep_search|glob|find|find_by_name|list_dir|ls|ls_dir|manage_task|schedule|delegate_status|delegate_wait|delegate_agents|delegate_read|records_search|records_show|chattering_search|chattering_show|chattering_list|chattering_memory|chattering_notes|chattering_epics|chattering_reading|goal_get|list_resources|read_resource)$/i;
const FILE_WRITE_TOOL_RE = /^(?:write|write_file|write_to_file|create_file|edit|edit_file|replace_file_content|multi_replace_file_content|multiedit|multi_edit|notebookedit|notebook_edit|str_replace_editor|apply_patch)$/i;
const SHELL_TOOL_RE = /^(?:bash|shell|exec_command|run_command|local_shell|shell_command|terminal)$/i;

// Commands that are pure read-only inspection (no redirects or destructive ops)
// and succeeded cleanly can safely coalesce into inspect bursts.
const READ_ONLY_CMD_HEAD_RE = /^(?:cd|export|ls|ll|la|cat|head|tail|sed\s+-n|rg|grep|egrep|fgrep|find|fd|wc|pwd|which|type|stat|file|tree|du|df|ps|top|htop|free|uptime|uname|hostname|id|whoami|date|env|printenv|echo|printf|true|sleep|nvidia-smi|ss|lsof|readlink|realpath|basename|dirname|cut|sort|uniq|tr|awk|git\s+(?:status|log|diff|show|branch|rev-parse|ls-files|remote|tag|worktree\s+list|describe|blame))\b/;
const SHELL_MUTATION_RE = /(?:>>?|\btee\b|\brm\b|\bmv\b|\bcp\b|\bmkdir\b|\bchmod\b|\bchown\b|\bgit\s+(?:commit|checkout|switch|reset|rebase|merge|cherry-pick|push|pull|add|stash|clean|worktree\s+(?:add|remove|prune))|\bnpm\b|\bpnpm\b|\byarn\b|\bnode\b|\bpython\d*\b|\bpytest\b|\bcargo\b|\bmake\b|\bnix\b|\bsystemctl\b|\bcurl\b|\bwget\b|\bssh\b|\bscp\b|\brsync\b|\bdocker\b|\bnohup\b|\bkill\b)/;

// Strong failure signals in tool results even when the harness did not set `err: true`.
const OUTPUT_ERROR_RE = /(?:^|\n)\s*(?:Command exited with code [1-9]\d*|Exit code:?\s*[1-9]\d*|Traceback \(most recent call last\):|AssertionError\b|TypeError:|ReferenceError:|SyntaxError:|ValueError:|KeyError:|RuntimeError:|ImportError:|ModuleNotFoundError:|Segmentation fault|panic:|FATAL\b|FAIL\s+\S|✖\s|not ok \d+|error\[E\d+\]:)/m;

const AGY_OK_HEADER_RE = /^Command exited with code 0\.?\s*(?:Command output:\s*)?/i;

function oneLine(s, fallback = '') {
  return String(s == null ? fallback : s).replace(/\s+/g, ' ').trim();
}

function defaultClipped(text, max = 12000) {
  const value = String(text || '');
  if (value.length <= max) return value;
  const side = Math.floor((max - 80) / 2);
  if (side <= 20) return value.slice(0, max);
  return value.slice(0, side) + '\n… [middle omitted for project analysis] …\n' + value.slice(-side);
}

// Strip Chattering-injected context wrappers so leaves never recursively ingest
// `<project_memory>`, `<attached_*>`, or cross-harness carry-over blocks.
function stripInjectedWrappers(text) {
  let s = String(text || '');
  if (!s) return '';
  s = s.replace(/<!--\s*chattering-mode\b[\s\S]*?<!--\s*\/chattering-mode\s*-->/g, '');
  s = s.replace(/<!--\s*chattering-v2-history\s*-->[\s\S]*?<!--\s*\/chattering-v2-history\s*-->/g, '');
  s = s.replace(/<!--\s*chattering-guest-history\s*-->[\s\S]*?<!--\s*\/chattering-guest-history\s*-->/g, '');
  s = s.replace(/<!--\s*chattering-delegation\b[\s\S]*?<!--\s*\/chattering-delegation\s*-->/g, '');
  s = s.replace(/<(project_memory|earlier_user_messages|attached_context|attached_file|attached_note|parallel_answers_context|pasted_text)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
  return s.trim();
}

// ---- Eligibility & split freshness (dialogue vs tools/work) ----

function isDelegatedOnly(entry) {
  if (!entry || entry.v2Empty || entry.hiddenFanout || entry.importCopyOf) return false;
  if ((entry.realUserCount || 0) > 0) return false;
  return (entry.toolCount || 0) > 0 || ((entry.assistantCount || 0) > 0 && (entry.userCount || 0) > 0);
}

function isLeafEligible(entry) {
  if (!entry || entry.v2Empty || entry.hiddenFanout || entry.importCopyOf) return false;
  return (entry.realUserCount || 0) > 0 || isDelegatedOnly(entry);
}

function hasToolsWork(entry) {
  if (!entry || entry.v2Empty || entry.hiddenFanout || entry.importCopyOf) return false;
  return (entry.toolCount || 0) > 0 || (entry.assistantCount || 0) > 0;
}

function leafNeedsDialogue(entry, leaf) {
  if (!entry || (entry.realUserCount || 0) <= 0) return false;
  if (!leaf || leaf.partial) return true;
  if ((leaf.v || 1) < LEAF_VERSION) return true;
  return !(leaf.memoryHash && entry.memoryHash && leaf.memoryHash === entry.memoryHash);
}

function leafNeedsTools(entry, leaf) {
  if (!hasToolsWork(entry)) return false;
  if (!leaf || leaf.partial) return true;
  if ((leaf.toolsV || 0) < TOOLS_LEAF_VERSION) return true;
  if (entry.toolsHash && leaf.toolsHash) return leaf.toolsHash !== entry.toolsHash;
  if (entry.memoryHash && leaf.memoryHash) return leaf.memoryHash !== entry.memoryHash;
  if (entry.toolCount != null && leaf.toolCount != null) return leaf.toolCount !== entry.toolCount;
  return false;
}

function leafStateFor(entry, leaf) {
  if (!leaf) return 'missing';
  if (leaf.partial) return 'seeded';
  if (leafNeedsDialogue(entry, leaf) || leafNeedsTools(entry, leaf)) return 'stale';
  return 'fresh';
}

function isMarathonCheckpointDue(entry, leaf, nowMs = Date.now()) {
  if (!hasToolsWork(entry)) return false;
  const prevTools = leaf && Number.isFinite(leaf.toolCount) ? leaf.toolCount : 0;
  const curTools = Number(entry.toolCount || 0);
  if (curTools - prevTools < MARATHON_TOOL_DELTA) return false;
  if (!leaf) return true;
  const lastBuilt = Number(leaf.toolsBuiltAt || leaf.builtAt || 0);
  return nowMs - lastBuilt >= MARATHON_MIN_INTERVAL_MS;
}

// ---- Dialogue input builder (fixes missing final assistant reply) ----

function buildDialogueItems(messages, { isBootstrapMessage = () => false } = {}) {
  const intentItems = [];
  let prevAssistant = '';
  let lastUserIdx = -1;
  let finalAssistant = '';
  (Array.isArray(messages) ? messages : []).forEach((m, i) => {
    if (!m) return;
    if (m.role === 'assistant') {
      const clean = String(m.text || '').trim();
      if (clean) {
        prevAssistant = clean;
        if (lastUserIdx >= 0 && !m.off) finalAssistant = clean;
      }
      return;
    }
    if (m.role !== 'user' || m.origin === 'delegation') return;
    const stripped = stripInjectedWrappers(m.text || '');
    if (!stripped || isBootstrapMessage(stripped)) return;
    intentItems.push({ id: i, ts: m.ts || null, user: stripped, assistantBefore: prevAssistant });
    lastUserIdx = i;
    finalAssistant = '';
  });
  return { intentItems, finalAssistant };
}

// ---- Full-span deterministic activity-spine compression ----

function shortPathLabel(p) {
  const s = String(p || '').trim();
  if (!s) return '';
  const parts = s.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts.length > 2 ? parts.slice(-2).join('/') : s;
}

function looksReadOnlyShell(cmdText) {
  const cmd = oneLine(cmdText, '');
  if (!cmd || cmd.length > 420) return false;
  const unquoted = cmd.replace(/'[^']*'/g, "''").replace(/"(?:\\.|[^"\\])*"/g, '""');
  if (SHELL_MUTATION_RE.test(unquoted)) return false;
  const parts = unquoted.split(/\s*(?:&&|\|\||;|\|)\s*/).map(s => s.trim()).filter(Boolean);
  return parts.length > 0 && parts.every(p => READ_ONLY_CMD_HEAD_RE.test(p));
}

function hasOutputError(res) {
  if (!res) return false;
  if (res.err) return true;
  const txt = String(res.text || '');
  if (!txt) return false;
  return OUTPUT_ERROR_RE.test(txt);
}

function compactHeadTail(text, max = 360) {
  const s = String(text || '').replace(/\r\n?/g, '\n').replace(AGY_OK_HEADER_RE, '').trim();
  if (!s) return '';
  if (s.length <= max) return s.replace(/\n{3,}/g, '\n\n');
  const head = Math.floor(max * 0.42);
  const tail = Math.max(80, max - head - 22);
  return s.slice(0, head).trimEnd() + '\n… [trimmed] …\n' + s.slice(-tail).trimStart();
}

function buildActivitySpine(messages, { isBootstrapMessage = () => false, clipped = defaultClipped } = {}) {
  const list = Array.isArray(messages) ? messages : [];
  if (!list.length) return [];

  // Index tool results by `tid` so each tool call pairs cleanly with its result,
  // even when parallel tool calls interleave.
  const resultByTid = new Map();
  const consumedResultIdx = new Set();
  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    if (m && m.role === 'toolresult' && m.tid) {
      resultByTid.set(m.tid, { msg: m, idx: i });
    }
  }

  // Locate last active assistant message so it gets a generous summary budget.
  let lastActiveAssistantIdx = -1;
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    if (m && m.role === 'assistant' && !m.off && String(m.text || '').trim()) {
      lastActiveAssistantIdx = i;
      break;
    }
  }

  const lines = [];
  let inspectBurst = null; // { ts, off, total, byTool: Map<name, count>, files: Set<string> }
  let editBurst = null;    // { ts, off, name, path, count, lastHint }

  const flushInspect = () => {
    if (!inspectBurst) return;
    const b = inspectBurst;
    inspectBurst = null;
    const offTag = b.off ? '[off-branch] ' : '';
    const toolBits = [...b.byTool.entries()]
      .sort((a, b2) => b2[1] - a[1])
      .slice(0, 5)
      .map(([n, c]) => (c > 1 ? `${n} ×${c}` : n));
    const fileArr = [...b.files];
    const fileStr = fileArr.length
      ? ` [${fileArr.slice(0, 6).join(', ')}${fileArr.length > 6 ? `, +${fileArr.length - 6} more` : ''}]`
      : '';
    lines.push(`[${b.ts || '?'}] ${offTag}inspect ×${b.total} (${toolBits.join(', ')})${fileStr}`);
  };

  const flushEdit = () => {
    if (!editBurst) return;
    const b = editBurst;
    editBurst = null;
    const offTag = b.off ? '[off-branch] ' : '';
    const countBit = b.count > 1 ? ` ×${b.count}` : '';
    const hintBit = b.count === 1 && b.lastHint ? `: ${b.lastHint}` : '';
    lines.push(`[${b.ts || '?'}] ${offTag}${b.name}${countBit} ${b.path}${hintBit}`);
  };

  const flushAll = () => { flushInspect(); flushEdit(); };

  for (let i = 0; i < list.length; i++) {
    const m = list[i];
    if (!m) continue;
    if (m.role === 'thinking' || m.role === 'usage' || m.role === 'event') continue;

    if (m.role === 'toolresult') {
      if (consumedResultIdx.has(i)) continue;
      // Orphan toolresult (rare): keep only if it's an error.
      if (hasOutputError(m)) {
        flushAll();
        const offTag = m.off ? '[off-branch] ' : '';
        lines.push(`[${m.ts || '?'}] ${offTag}TOOL ERROR: ${compactHeadTail(m.text, 450)}`);
      }
      continue;
    }

    if (m.role === 'abort') {
      flushAll();
      const offTag = m.off ? '[off-branch] ' : '';
      lines.push(`[${m.ts || '?'}] ${offTag}ABORTED: ${clipped(m.text || 'aborted', 220)}`);
      continue;
    }

    if (m.role === 'user') {
      const stripped = stripInjectedWrappers(m.text || '');
      if (!stripped || isBootstrapMessage(stripped)) continue;
      flushAll();
      const offTag = m.off ? '[off-branch] ' : '';
      const roleTag = m.origin === 'delegation' ? 'DELEGATED TASK' : `USER[#${i}]`;
      lines.push(`[${m.ts || '?'}] ${offTag}${roleTag}: ${clipped(stripped, m.origin === 'delegation' ? 900 : 750)}`);
      continue;
    }

    if (m.role === 'assistant') {
      const clean = String(m.text || '').trim();
      if (!clean) continue;
      flushAll();
      const offTag = m.off ? '[off-branch] ' : '';
      const isFinal = i === lastActiveAssistantIdx;
      const cap = isFinal ? 2400 : 1100;
      lines.push(`[${m.ts || '?'}] ${offTag}${isFinal ? 'FINAL ASSISTANT' : 'ASSISTANT'}: ${clipped(clean, cap)}`);
      continue;
    }

    if (m.role === 'tool') {
      let res = null;
      if (m.id && resultByTid.has(m.id)) {
        const hit = resultByTid.get(m.id);
        res = hit.msg;
        consumedResultIdx.add(hit.idx);
      } else if (i + 1 < list.length && list[i + 1] && list[i + 1].role === 'toolresult' && !list[i + 1].tid) {
        res = list[i + 1];
        consumedResultIdx.add(i + 1);
      }

      const name = String(m.name || 'tool');
      const isOff = !!m.off;
      const isErr = hasOutputError(res);
      const isShell = SHELL_TOOL_RE.test(name);
      const isWrite = FILE_WRITE_TOOL_RE.test(name);
      const isReadPoll = READ_POLL_TOOL_RE.test(name) || (isShell && !isErr && looksReadOnlyShell(m.text));

      // Tier C: read-only / polling / pure inspection burst (when no error).
      if (isReadPoll && !isErr) {
        flushEdit();
        if (!inspectBurst || inspectBurst.off !== isOff) {
          flushInspect();
          inspectBurst = { ts: m.ts || null, off: isOff, total: 0, byTool: new Map(), files: new Set() };
        }
        inspectBurst.total++;
        inspectBurst.byTool.set(name, (inspectBurst.byTool.get(name) || 0) + 1);
        if (m.path) inspectBurst.files.add(shortPathLabel(m.path));
        continue;
      }

      // Tier B1: non-error file writes/edits coalesce consecutively on the same path.
      if (isWrite && !isErr && m.path) {
        flushInspect();
        const normPath = String(m.path).trim();
        const rawHint = m.summary ? oneLine(m.summary, '').slice(0, 140) : '';
        const hint = rawHint && rawHint !== normPath && !normPath.endsWith('/' + rawHint) ? rawHint : '';
        if (editBurst && editBurst.off === isOff && editBurst.path === normPath) {
          editBurst.count++;
          if (hint) editBurst.lastHint = hint;
        } else {
          flushEdit();
          editBurst = { ts: m.ts || null, off: isOff, name, path: normPath, count: 1, lastHint: hint };
        }
        continue;
      }

      // Tier A / B2: errors, substantive shell commands, delegations, goals, artifacts, custom tools.
      flushAll();
      const offTag = isOff ? '[off-branch] ' : '';
      const pathBit = m.path ? ` ${m.path}` : '';
      const argCap = isErr ? 420 : (isShell ? 280 : 240);
      const resCap = isErr ? 560 : (isShell ? 360 : 220);
      const argText = oneLine(m.text, '').slice(0, argCap);
      const resText = res ? compactHeadTail(res.text, resCap) : '';
      const errPrefix = isErr ? 'ERROR ' : '';
      let row = `[${m.ts || '?'}] ${offTag}${errPrefix}${name}${pathBit}${argText ? ': ' + argText : ''}`;
      if (resText) row += `\n  -> ${resText}`;
      lines.push(row);
    }
  }

  flushAll();
  return lines;
}

// ---- Normalization & short session IDs ----

function shortSessionId(key) {
  const s = String(key || '').trim();
  if (!s) return '?';
  if (s.startsWith('v2:conv_')) return s.slice(8, 16);
  if (s.startsWith('v2:')) return s.slice(3, 11);
  // Pi: ".../2026-08-23T..._01a02f25-xxxx.jsonl" -> "01a02f25"
  const uuidUnder = /_([0-9a-f]{8})-[0-9a-f]{4}-/i.exec(s);
  if (uuidUnder) return uuidUnder[1];
  // Claude / Agy / Codex: ".../<uuid>.jsonl|.db"
  const uuidAny = /([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.exec(s);
  if (uuidAny) return uuidAny[1];
  const base = s.split(/[\/:]/).pop().replace(/\.(jsonl|db|json)$/i, '');
  return base.slice(-10) || s.slice(0, 10);
}

function normalizeAttempts(raw, cap = 12) {
  const out = [];
  const seen = new Set();
  for (const r of Array.isArray(raw) ? raw : []) {
    if (!r || typeof r !== 'object') continue;
    const approach = oneLine(r.approach, '').slice(0, 180);
    const outcome = VALID_ATTEMPT_OUTCOMES.has(r.outcome) ? r.outcome : 'mixed';
    const fact = oneLine(r.fact, '').slice(0, 500);
    if (!approach && !fact) continue;
    const k = `${outcome}\x00${approach.toLowerCase()}\x00${fact.toLowerCase()}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ approach: approach || fact.slice(0, 80), outcome, fact: fact || approach });
    if (out.length >= cap) break;
  }
  return out;
}

function normalizeMistakes(raw, cap = 8) {
  const out = [];
  const seen = new Set();
  for (const r of Array.isArray(raw) ? raw : []) {
    if (!r || typeof r !== 'object') continue;
    const mistake = oneLine(r.mistake, '').slice(0, 360);
    const reality = oneLine(r.reality, '').slice(0, 360);
    const caughtBy = VALID_CAUGHT_BY.has(r.caughtBy) ? r.caughtBy : 'error';
    if (!mistake) continue;
    const k = `${mistake.toLowerCase()}\x00${reality.toLowerCase()}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ mistake, reality, caughtBy });
    if (out.length >= cap) break;
  }
  return out;
}

function mergeWorkSummaries(summaries, maxChars = 900) {
  const clean = [];
  const seen = new Set();
  for (const raw of Array.isArray(summaries) ? summaries : []) {
    const s = oneLine(raw, '');
    if (!s || seen.has(s.toLowerCase())) continue;
    seen.add(s.toLowerCase());
    clean.push(s);
  }
  if (!clean.length) return '';
  const joined = clean.join(' ');
  return joined.length <= maxChars ? joined : joined.slice(0, maxChars - 1).replace(/\s+\S*$/, '') + '…';
}

// Collect flat, chronologically ordered work candidates across a scope's leaves
// for Layer 1.5 weighing and Layer 2 synthesis.
function sortRowsByLatestActivity(rows) {
  return [...(Array.isArray(rows) ? rows : [])].sort((a, b) => {
    const aLast = String(a && a.leaf && a.leaf.span && (a.leaf.span.lastTs || a.leaf.span.firstTs) || '');
    const bLast = String(b && b.leaf && b.leaf.span && (b.leaf.span.lastTs || b.leaf.span.firstTs) || '');
    if (aLast !== bLast) return aLast.localeCompare(bLast);
    const aFirst = String(a && a.leaf && a.leaf.span && a.leaf.span.firstTs || '');
    const bFirst = String(b && b.leaf && b.leaf.span && b.leaf.span.firstTs || '');
    if (aFirst !== bFirst) return aFirst.localeCompare(bFirst);
    return String(a && a.key || '').localeCompare(String(b && b.key || ''));
  });
}

function workCandidateFingerprint(c) {
  const payload = c && c.kind === 'mistake'
    ? `m\0${oneLine(c.caughtBy, '')}\0${oneLine(c.mistake, '')}\0${oneLine(c.reality, '')}`
    : `a\0${oneLine(c && c.outcome, '')}\0${oneLine(c && c.approach, '')}\0${oneLine(c && c.fact, '')}`;
  return crypto.createHash('sha1').update(payload).digest('hex').slice(0, 8);
}

function collectWorkLaneInputs(rows) {
  const dated = ts => String(ts || '?').slice(0, 10);
  const candidates = [];
  const recentSummaries = [];

  for (const r of sortRowsByLatestActivity(rows)) {
    const leaf = r && r.leaf;
    if (!leaf) continue;
    const w = leaf.work && typeof leaf.work === 'object' ? leaf.work : null;
    if (!w) continue;
    const date = dated(leaf.span && (leaf.span.lastTs || leaf.span.firstTs));
    const sid = shortSessionId(r.key);
    const title = oneLine(leaf.title, '(untitled)').slice(0, 120);
    const delegated = !!leaf.delegated;

    const attempts = normalizeAttempts(w.attempts, 12);
    attempts.forEach((a, idx) => {
      const item = {
        id: `${r.key}:a:${idx}`,
        kind: 'attempt',
        key: r.key,
        sid,
        date,
        title,
        delegated,
        approach: a.approach,
        outcome: a.outcome,
        fact: a.fact,
      };
      item.fp = workCandidateFingerprint(item);
      candidates.push(item);
    });

    const mistakes = normalizeMistakes(w.mistakes, 8);
    mistakes.forEach((m, idx) => {
      const item = {
        id: `${r.key}:m:${idx}`,
        kind: 'mistake',
        key: r.key,
        sid,
        date,
        title,
        delegated,
        mistake: m.mistake,
        reality: m.reality,
        caughtBy: m.caughtBy,
      };
      item.fp = workCandidateFingerprint(item);
      candidates.push(item);
    });

    const summary = oneLine(w.summary, '');
    if (summary) {
      recentSummaries.push({
        key: r.key,
        sid,
        date,
        title,
        delegated,
        summary,
      });
    }
  }

  return {
    candidates,
    recentSummaries: recentSummaries.slice(-20),
  };
}

// Build paired per-session status blocks sorted by latest activity (`lastTs`),
// pairing Dialogue (`leaf.abstract`) with Observed work (`leaf.work.summary`)
// under one session header so `project_status` reconciles both channels instead
// of mistaking tool-completed work or subagent runs for unstarted tasks.
function buildNewestStatusBlocks(rows, limit = 12) {
  const dated = ts => String(ts || '?').slice(0, 10);
  const blocks = [];
  for (const r of sortRowsByLatestActivity(rows)) {
    const leaf = r && r.leaf;
    if (!leaf) continue;
    const dialogue = oneLine(leaf.abstract, '');
    const observed = oneLine(leaf.work && leaf.work.summary, '');
    if (!dialogue && !observed) continue;
    const date = dated(leaf.span && (leaf.span.lastTs || leaf.span.firstTs));
    const sid = shortSessionId(r.key);
    const title = oneLine(leaf.title, '(untitled)').slice(0, 120);
    const delTag = leaf.delegated ? ' [subagent]' : '';
    const lines = [`[${date}] (${sid}${delTag}) ${title}`];
    if (dialogue) lines.push(`  Dialogue: ${dialogue}`);
    if (observed) lines.push(`  Observed work: ${observed}`);
    blocks.push(lines.join('\n'));
  }
  return blocks.slice(-Math.max(1, limit));
}

function defaultEstimateTokens(text) {
  return Math.ceil(String(text || '').length / 3.2);
}

function parseWorkCandidateId(id) {
  const m = /^(.*):([am]):\d+$/.exec(String(id || ''));
  if (!m) return null;
  return { key: m[1], kind: m[2] === 'm' ? 'mistake' : 'attempt' };
}

// Partition candidates into content-verified cache hits vs fresh items.
// Verifies content fingerprint `fp` so re-extracting a growing/marathon leaf
// never reuses a stale tier when `a:0` or `m:0` changes text, while still
// hitting the cache if an unchanged item merely shifts index within the same
// session. Legacy entries lacking `fp` miss once so they upgrade cleanly.
function partitionCachedWorkCandidates(candidates, prevTiers) {
  const list = Array.isArray(candidates) ? candidates : [];
  const prevMap = prevTiers instanceof Map ? prevTiers : new Map();
  const prevBySessionFp = new Map();
  for (const [id, info] of prevMap.entries()) {
    if (!info || !VALID_WORK_TIERS.has(info.tier) || !info.fp) continue;
    const parsed = parseWorkCandidateId(id);
    if (!parsed) continue;
    const sk = `${parsed.key}:${parsed.kind}:${info.fp}`;
    if (!prevBySessionFp.has(sk)) prevBySessionFp.set(sk, info);
  }
  const cachedRows = [];
  const fresh = [];
  for (const c of list) {
    const id = String(c.id);
    const fp = c.fp || workCandidateFingerprint(c);
    const exact = prevMap.get(id);
    if (exact && VALID_WORK_TIERS.has(exact.tier) && exact.fp && exact.fp === fp) {
      cachedRows.push({ id, tier: exact.tier, note: oneLine(exact.note, ''), fp });
      continue;
    }
    const shifted = fp ? prevBySessionFp.get(`${c.key}:${c.kind}:${fp}`) : null;
    if (shifted) {
      cachedRows.push({ id, tier: shifted.tier, note: oneLine(shifted.note, ''), fp });
      continue;
    }
    fresh.push(c);
  }
  return { cachedRows, fresh };
}

function packWorkWeighChunks(items, { tokenBudget = 20000, maxItems = WORK_WEIGH_MAX_ITEMS, estimateTokens = defaultEstimateTokens } = {}) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return [];
  const capTokens = Math.max(1000, Number(tokenBudget) || 20000);
  const capItems = Math.max(1, Number(maxItems) || WORK_WEIGH_MAX_ITEMS);
  const chunks = [];
  let chunk = [];
  let tokens = 0;
  for (const item of list) {
    const n = estimateTokens(item);
    if (chunk.length && (chunk.length >= capItems || tokens + n > capTokens)) {
      chunks.push(chunk);
      chunk = [];
      tokens = 0;
    }
    chunk.push(item);
    tokens += n;
  }
  if (chunk.length) chunks.push(chunk);
  return chunks;
}

function fallbackDeltaNote(candidate) {
  if (!candidate) return '';
  if (candidate.kind === 'mistake') {
    const m = oneLine(candidate.mistake, '');
    const r = oneLine(candidate.reality, '');
    return oneLine(r ? `${m} -> ${r}` : m, '').slice(0, 120);
  }
  const a = oneLine(candidate.approach, '');
  const f = oneLine(candidate.fact, '');
  return oneLine(a && f ? `${a}: ${f}` : (a || f), '').slice(0, 120);
}

function formatWorkDeltaRow(row, candidate = null) {
  const note = oneLine(row && row.note, '') || fallbackDeltaNote(candidate);
  const date = oneLine((row && row.date) || (candidate && candidate.date), '?');
  return JSON.stringify({
    id: String(row && row.id || ''),
    date,
    tier: row && row.tier,
    note,
  });
}

// Plan cross-section delta batches over SURVIVING work tiers only.
// Normally everything fits in one single call (up to ~2,000+ surviving items).
// If a massive project overflows `tokenBudget`, pin the newest surviving tail
// (up to 35% of budget) as read-only supersession context on every older batch
// while keeping `ownIds` strictly disjoint so batches never race on edits.
function planWorkWeighDeltaBatches(rows, { tokenBudget = 40000, estimateTokens = defaultEstimateTokens } = {}) {
  const surviving = (Array.isArray(rows) ? rows : []).filter(r => r && SURVIVING_WORK_TIERS.has(r.tier));
  if (surviving.length <= 1) return [];
  const cap = Math.max(2000, Number(tokenBudget) || 40000);
  const textOf = r => (typeof r.compact === 'string' ? r.compact : formatWorkDeltaRow(r));
  const costs = surviving.map(r => estimateTokens(textOf(r)) + 2);
  const total = costs.reduce((s, n) => s + n, 0);
  if (total <= cap) {
    return [{ rows: surviving, ownIds: new Set(surviving.map(r => String(r.id))) }];
  }

  const anchorBudget = Math.max(800, Math.floor(cap * 0.35));
  let anchorStart = surviving.length;
  let anchorTokens = 0;
  for (let i = surviving.length - 1; i >= 0; i--) {
    const count = surviving.length - i;
    if (count > 2 && anchorTokens + costs[i] > anchorBudget) break;
    anchorTokens += costs[i];
    anchorStart = i;
  }
  const anchor = surviving.slice(anchorStart);
  const earlier = surviving.slice(0, anchorStart);
  if (!earlier.length) {
    return [{ rows: surviving, ownIds: new Set(surviving.map(r => String(r.id))) }];
  }

  const earlierBudget = Math.max(1000, cap - anchorTokens);
  const batches = [];
  let chunk = [];
  let chunkTokens = 0;
  for (let i = 0; i < earlier.length; i++) {
    const n = costs[i];
    if (chunk.length && chunkTokens + n > earlierBudget) {
      batches.push({
        rows: chunk.concat(anchor),
        ownIds: new Set(chunk.map(r => String(r.id))),
      });
      chunk = [];
      chunkTokens = 0;
    }
    chunk.push(earlier[i]);
    chunkTokens += n;
  }
  if (chunk.length) {
    batches.push({
      rows: chunk.concat(anchor),
      ownIds: new Set(chunk.map(r => String(r.id))),
    });
  }
  batches.push({
    rows: anchor,
    ownIds: new Set(anchor.map(r => String(r.id))),
  });
  return batches;
}

function formatWorkCandidateForWeigh(c) {
  if (c.kind === 'mistake') {
    return JSON.stringify({
      id: c.id,
      date: c.date,
      sid: c.sid,
      kind: 'mistake',
      caughtBy: c.caughtBy,
      mistake: c.mistake,
      reality: c.reality,
    });
  }
  return JSON.stringify({
    id: c.id,
    date: c.date,
    sid: c.sid,
    kind: 'attempt',
    outcome: c.outcome,
    approach: c.approach,
    fact: c.fact,
  });
}

function formatWorkCandidateForSynthesis(c, tierInfo) {
  const tierTag = tierInfo && tierInfo.tier ? `[${tierInfo.tier}${tierInfo.note ? ': ' + tierInfo.note : ''}] ` : '';
  const delTag = c.delegated ? ' [subagent]' : '';
  if (c.kind === 'mistake') {
    return `[${c.date}] (${c.sid}${delTag}) ${tierTag}MISTAKE (caught by ${c.caughtBy}): ${c.mistake}${c.reality ? ' -> REALITY: ' + c.reality : ''}`;
  }
  return `[${c.date}] (${c.sid}${delTag}) ${tierTag}TRIED [${c.outcome}] ${c.approach}: ${c.fact}`;
}

// ---- Rendering `work.md` (strictly bounded, explicitly non-authoritative) ----

function mdListCapped(items, maxItems, empty = 'None recorded yet.') {
  const values = (Array.isArray(items) ? items : [])
    .map(x => oneLine(x, ''))
    .filter(Boolean)
    .slice(0, maxItems);
  return values.length ? values.map(v => `- ${v}`).join('\n') : `- ${empty}`;
}

function renderProjectWorkDoc(project, workDoc, builtAt, sourceHash) {
  const w = workDoc || {};
  const summary = oneLine(w.summary, 'Dense, non-authoritative log of recent agent work, approaches tried, and mistakes.');
  const meta = `- **Project:** ${project}\n- **Generated:** ${new Date(builtAt).toISOString()}\n- **Source snapshot:** ${sourceHash}`;
  return [
    `# Agent work & trials: ${project}`,
    '',
    `**Abstract.** ${summary}`,
    '',
    meta,
    '',
    '> **Not a source of truth and not guidance.** This is a dense, unverified summary of what prior AI agents built, tried, and got wrong. Earlier failures may reflect bugs, stale code, wrong setup, or weak evaluation rather than impossibility. Treat entries as scouting notes and verify against current files or primary records (`chattering show <id>` / `records_show`).',
    '',
    '## Recent work & trajectory',
    '',
    mdListCapped(w.recentWork, 8, 'No recent agent work recorded yet.'),
    '',
    '## Approaches tried & observed outcomes',
    '',
    mdListCapped(w.triedAndOutcomes, 14, 'None recorded yet.'),
    '',
    '## Agent mistakes & false leads',
    '',
    mdListCapped(w.mistakesAndTraps, 12, 'None recorded yet.'),
    '',
    '## Major completed work & pivots',
    '',
    mdListCapped(w.majorPivots, 8, 'None recorded yet.'),
    '',
  ].join('\n');
}

// ---- Intent Pyramid v3 (hierarchical thematic grouping + anti-drift gates) ----

function normalizeForMatch(s) {
  return String(s || '')
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function stripLegacyCarryOver(text) {
  let s = stripInjectedWrappers(text || '');
  if (!s) return '';
  let prev = '';
  while (s && s !== prev) {
    prev = s;
    s = s
      .replace(/^Now answer the user's new message below normally as yourself[^:\n]*:\s*/i, '')
      .replace(/^The message below is the one to answer\.[^\n]*\n+/i, '')
      .trim();
  }
  return s;
}

function intentQuoteFingerprint(cleanText) {
  return crypto.createHash('sha256').update('iq-v1\x00' + normalizeForMatch(cleanText)).digest('hex').slice(0, 8);
}

// Verify that `quote` is an actual substring of `rawText` (tolerant to smart
// quotes, dash variants, whitespace, and outer quote/punctuation trim).
function verifyVerbatimSubstring(quote, rawText) {
  const qNorm = normalizeForMatch(quote).replace(/^["'“”‘’.,;:!?()\s]+|["'“”‘’.,;:!?()\s]+$/g, '');
  if (qNorm.length < 4) return false;
  const rNorm = normalizeForMatch(rawText);
  if (!rNorm) return false;
  if (rNorm.includes(qNorm)) return true;
  // Also allow ellipsis-joined snippet (`a ... b`) if BOTH sides are real verbatim substrings >= 8 chars
  const parts = qNorm.split(/\s*\.\.\.\s*/).map(p => p.trim()).filter(p => p.length >= 8);
  if (parts.length >= 2) {
    let pos = 0;
    for (const part of parts) {
      const idx = rNorm.indexOf(part, pos);
      if (idx < 0) return false;
      pos = idx + part.length;
    }
    return true;
  }
  return false;
}

// Auto-discover repeated prompt-picker macros / standing mantras across >= minSessions
// distinct conversations with zero hardcoded strings.
function detectRepeatedMacros(quotes, { minChars = INTENT_MACRO_MIN_CHARS, minSessions = INTENT_MACRO_MIN_SESSIONS } = {}) {
  const candMap = new Map();
  for (const q of Array.isArray(quotes) ? quotes : []) {
    const parts = String(q.cleanRaw || '').split(/\n+/).map(s => s.trim()).filter(s => s.length >= minChars);
    const seenInQ = new Set();
    for (const p of parts) {
      const k = normalizeForMatch(p);
      if (k.length < minChars || seenInQ.has(k)) continue;
      seenInQ.add(k);
      let rec = candMap.get(k);
      if (!rec) {
        rec = { raw: p, norm: k, sessions: new Set(), count: 0, firstDate: q.date || '?', lastDate: q.date || '?', ids: [] };
        candMap.set(k, rec);
      }
      rec.sessions.add(q.sid || q.key);
      rec.count++;
      if (q.date && q.date !== '?' && (!rec.firstDate || rec.firstDate === '?' || q.date < rec.firstDate)) rec.firstDate = q.date;
      if (q.date && q.date !== '?' && (!rec.lastDate || rec.lastDate === '?' || q.date > rec.lastDate)) rec.lastDate = q.date;
      rec.ids.push(q.shortId);
    }
  }
  const rawMacros = [...candMap.values()]
    .filter(m => m.sessions.size >= minSessions)
    .sort((a, b) => b.norm.length - a.norm.length || b.sessions.size - a.sessions.size);
  const kept = [];
  for (const m of rawMacros) {
    if (kept.some(k => k.norm.includes(m.norm))) continue;
    const sampleIds = [...new Set([
      m.ids[0],
      m.ids[Math.floor(m.ids.length / 2)],
      m.ids[m.ids.length - 1],
    ].filter(Boolean))];
    kept.push({
      text: m.raw,
      norm: m.norm,
      sessionCount: m.sessions.size,
      occurrences: m.count,
      firstDate: m.firstDate,
      lastDate: m.lastDate,
      sampleIds,
    });
  }
  return kept.map(({ norm: _n, ...rest }) => rest);
}

// Stage 0 deterministic intent cleaning across a project/area/epic's leaves:
//   - Preserves real `force`, `situation`, and optional leaf-extracted `point`/`anchor`
//   - Strips injected context wrappers & legacy carry-over boilerplate
//   - Collapses exact duplicates across forked/cloned/mirrored sessions
//   - Auto-factors repeated prompt macros into Standing Mantras and drops trivial macro-only approvals
function prepareIntentQuotes(rows) {
  const rawList = [];
  const usedShortIds = new Map(); // baseShortId -> count (collision guard)

  for (const r of Array.isArray(rows) ? rows : []) {
    const leaf = r && r.leaf;
    if (!leaf || !Array.isArray(leaf.intent) || !leaf.intent.length) continue;
    const sid = shortSessionId(r.key);
    const title = oneLine(leaf.title, '(untitled)').slice(0, 120);
    for (const q of leaf.intent) {
      if (!q) continue;
      const msgIdx = Number.isFinite(Number(q.messageIndex)) ? Number(q.messageIndex) : 0;
      const id = `${r.key}:${msgIdx}`;
      const baseShort = `${sid}#${msgIdx}`;
      const prevCount = usedShortIds.get(baseShort) || 0;
      usedShortIds.set(baseShort, prevCount + 1);
      const shortId = prevCount === 0 ? baseShort : `${sid}_${prevCount + 1}#${msgIdx}`;
      const rawUser = String(q.user || '');
      const cleanRaw = stripLegacyCarryOver(rawUser) || rawUser.trim();
      if (!cleanRaw) continue;
      const ts = q.ts || (leaf.span && (leaf.span.lastTs || leaf.span.firstTs)) || null;
      const date = String(ts || '?').slice(0, 10);
      const force = VALID_INTENT_FORCES.has(q.force) ? q.force : '';
      const rawAnchor = oneLine(q.anchor, '').replace(/^["']|["']$/g, '').trim();
      const verifiedAnchor = rawAnchor && verifyVerbatimSubstring(rawAnchor, cleanRaw) ? rawAnchor : '';
      rawList.push({
        id,
        key: r.key,
        sid,
        shortId,
        messageIndex: msgIdx,
        ts,
        date,
        title,
        kind: oneLine(q.kind, 'outcome'),
        force,
        situation: oneLine(q.situation, '').slice(0, 180),
        confidence: Number(q.confidence) || 0,
        reason: oneLine(q.reason, '').slice(0, 200),
        leafPoint: oneLine(q.point, '').slice(0, 220),
        leafAnchor: verifiedAnchor,
        user: cleanRaw,
        cleanRaw,
        assistantBefore: String(q.assistantBefore || ''),
      });
    }
  }

  rawList.sort((a, b) => String(a.ts || '').localeCompare(String(b.ts || '')) || a.id.localeCompare(b.id));

  // Step 1: Exact deduplication across forked/branched/mirrored sessions
  const forceRank = { 'core-drive': 4, 'considered-direction': 3, 'local-preference': 2, 'reactive-fix': 1, '': 0 };
  const seenBody = new Map();
  const deduped = [];
  let exactDupsRemoved = 0;
  for (const q of rawList) {
    const k = normalizeForMatch(q.cleanRaw);
    const hit = seenBody.get(k);
    if (hit) {
      hit.occurrences++;
      if (!hit.alsoIn.includes(q.shortId)) hit.alsoIn.push(q.shortId);
      if ((forceRank[q.force] || 0) > (forceRank[hit.force] || 0)) hit.force = q.force;
      if (!hit.leafPoint && q.leafPoint) hit.leafPoint = q.leafPoint;
      if (!hit.leafAnchor && q.leafAnchor) hit.leafAnchor = q.leafAnchor;
      exactDupsRemoved++;
    } else {
      const item = { ...q, occurrences: 1, alsoIn: [] };
      seenBody.set(k, item);
      deduped.push(item);
    }
  }

  // Step 2: Automatic repeated-macro detection & factoring
  const macros = detectRepeatedMacros(deduped);
  let macroOnlyDropped = 0;
  const quotes = [];
  for (const q of deduped) {
    let txt = q.cleanRaw;
    let matchedMacro = false;
    for (const m of macros) {
      const esc = m.text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
      const re = new RegExp(esc, 'gi');
      if (re.test(txt)) {
        txt = txt.replace(re, '').trim();
        matchedMacro = true;
      }
    }
    const residual = txt.replace(/\s+/g, ' ').trim();
    if (matchedMacro && residual.length < INTENT_MACRO_RESIDUAL_DROP_CHARS) {
      macroOnlyDropped++;
      continue;
    }
    const effectiveText = residual || q.cleanRaw;
    const fp = intentQuoteFingerprint(effectiveText);
    quotes.push({
      ...q,
      user: effectiveText,
      fp,
      matchedMacro,
    });
  }

  return {
    quotes,
    macros,
    stats: {
      rawQuotes: rawList.length,
      exactDupsRemoved,
      macrosFound: macros.length,
      macroOnlyDropped,
      cleanedQuotes: quotes.length,
    },
  };
}

function targetPillarRange(atomCount) {
  const n = Math.max(0, Number(atomCount) || 0);
  if (n <= 3) return { min: 1, max: 1, label: '1' };
  if (n <= 8) return { min: 1, max: 2, label: '1 to 2' };
  if (n <= 25) return { min: 2, max: 4, label: '2 to 4' };
  if (n <= 80) return { min: 4, max: 6, label: '4 to 6' };
  if (n <= 250) return { min: 6, max: 9, label: '6 to 9' };
  return { min: 9, max: 13, label: '9 to 13' };
}

// Anchored taxonomy hysteresis: keep existing pillars stable across daily
// incremental rebuilds; trigger full re-discovery only on genuine structural shift.
function shouldRediscoverTaxonomy({ prevTaxonomy = null, atomCount = 0, unfitCount = 0, forceTaxonomy = false } = {}) {
  if (forceTaxonomy) return true;
  if (!prevTaxonomy || !Array.isArray(prevTaxonomy.pillars) || !prevTaxonomy.pillars.length) return true;
  if (unfitCount >= INTENT_TAXONOMY_UNFIT_THRESHOLD) return true;
  const prevCount = Math.max(0, Number(prevTaxonomy.atomCountAtDiscovery) || 0);
  const delta = atomCount - prevCount;
  if (atomCount >= 12 && delta >= INTENT_TAXONOMY_GROWTH_MIN_NEW && (delta / Math.max(1, prevCount)) >= INTENT_TAXONOMY_GROWTH_RATIO) {
    return true;
  }
  return false;
}

// Partition weighed quotes against cached atoms & leaf-native atoms.
//   - `reusable`: have verified `point` + valid `pillar` in current taxonomy -> 0 LLM calls!
//   - `needAssign`: already have verified `point` (from leaf or fp-matched cache) but need pillar routing
//   - `needDistill`: need both `point`/`anchor` distillation AND pillar routing
function partitionCachedIntentAtoms(quotes, prevAtomsMap, { taxonomyChanged = false, validPillarIds = null } = {}) {
  const list = Array.isArray(quotes) ? quotes : [];
  const prevMap = prevAtomsMap instanceof Map ? prevAtomsMap : new Map();
  const validSet = validPillarIds instanceof Set ? validPillarIds : null;

  const reusable = [];
  const needAssign = [];
  const needDistill = [];

  for (const q of list) {
    const prev = prevMap.get(q.id) || prevMap.get(q.shortId) || null;
    const fpMatch = prev && prev.fp && q.fp && prev.fp === q.fp && prev.point;
    const validPrevPillar = !taxonomyChanged && fpMatch && prev.pillar && (!validSet || validSet.has(prev.pillar) || prev.pillar === INTENT_UNFIT_PILLAR_ID);

    if (validPrevPillar) {
      reusable.push({
        id: q.id,
        shortId: q.shortId,
        fp: q.fp,
        date: q.date,
        kind: q.kind,
        force: q.force,
        tier: q.tier || 'standing',
        occurrences: q.occurrences || 1,
        pillar: prev.pillar,
        signal: VALID_INTENT_SIGNALS.has(prev.signal) ? prev.signal : 'standing',
        point: oneLine(prev.point, ''),
        anchor: prev.anchor && verifyVerbatimSubstring(prev.anchor, q.cleanRaw || q.user) ? prev.anchor : '',
      });
      continue;
    }

    // Reuse existing verified point (prefer leaf-extracted point, else fp-matched cached point)
    const knownPoint = q.leafPoint || (fpMatch ? oneLine(prev.point, '') : '');
    const rawKnownAnchor = q.leafAnchor || (fpMatch ? oneLine(prev.anchor, '') : '');
    const knownAnchor = rawKnownAnchor && verifyVerbatimSubstring(rawKnownAnchor, q.cleanRaw || q.user) ? rawKnownAnchor : '';
    const knownSignal = fpMatch && VALID_INTENT_SIGNALS.has(prev.signal) ? prev.signal : '';

    if (knownPoint) {
      needAssign.push({
        ...q,
        knownPoint,
        knownAnchor,
        knownSignal,
      });
    } else {
      needDistill.push(q);
    }
  }

  return { reusable, needAssign, needDistill };
}

function packIntentAtomBatches(items, { maxItems = INTENT_ATOM_BATCH_MAX_ITEMS, maxChars = INTENT_ATOM_BATCH_MAX_CHARS, format = x => String(x) } = {}) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return [];
  const batches = [];
  let cur = [];
  let curChars = 0;
  for (const item of list) {
    const line = format(item);
    if (cur.length && (cur.length >= maxItems || curChars + line.length > maxChars)) {
      batches.push(cur);
      cur = [];
      curChars = 0;
    }
    cur.push({ item, line });
    curChars += line.length;
  }
  if (cur.length) batches.push(cur);
  return batches;
}

function pillarInputHash(pillarDef, atoms) {
  const rows = (Array.isArray(atoms) ? atoms : []).map(a => [
    a.shortId, a.date, a.signal, a.tier, a.force, a.occurrences || 1, a.point, a.anchor || '',
  ]);
  return crypto.createHash('sha256')
    .update('pillar-v3\x00' + JSON.stringify({ id: pillarDef.id, title: pillarDef.title, scope: pillarDef.scope, rows }))
    .digest('hex')
    .slice(0, 24);
}

// Validate and compact inline citations inside a single markdown bullet:
//   - Keeps `[hard]` prefixes untouched.
//   - Validates every `sid#msg` token inside `[...]` against `validIdSet` (strips hallucinated IDs).
//   - Compacts groups with > `maxInline` citations to `[first, …, last (+N)]`.
const SHORT_ID_RE = /\b([a-zA-Z0-9_-]{2,24}#\d+)\b/g;

function extractCitationIds(text) {
  const out = [];
  const seen = new Set();
  const s = String(text || '');
  let m;
  SHORT_ID_RE.lastIndex = 0;
  while ((m = SHORT_ID_RE.exec(s)) !== null) {
    if (!seen.has(m[1])) { seen.add(m[1]); out.push(m[1]); }
  }
  return out;
}

function compactInlineCitations(text, validIdSet, dateByShortId = new Map(), maxInline = INTENT_MAX_INLINE_CITES) {
  const src = String(text || '').trim();
  if (!src) return { text: '', validIds: [], strippedCount: 0 };
  const allValid = [];
  const seenGlobal = new Set();
  let strippedCount = 0;

  // Inspect every [...] bracket that looks like a citation group (contains `#\d+` and is not `[hard]`)
  const out = src.replace(/\[([^\[\]]+)\]/g, (full, inner) => {
    if (/^hard$/i.test(inner.trim())) return full;
    if (!/#\d+/.test(inner)) return full;
    const rawTokens = extractCitationIds(inner);
    if (!rawTokens.length) return full;

    const kept = [];
    const seenHere = new Set();
    for (const id of rawTokens) {
      if (validIdSet.has(id)) {
        if (!seenHere.has(id)) { seenHere.add(id); kept.push(id); }
        if (!seenGlobal.has(id)) { seenGlobal.add(id); allValid.push(id); }
      } else {
        strippedCount++;
      }
    }
    if (!kept.length) return '';

    // Sort kept citations chronologically when dates are known
    kept.sort((a, b) => String(dateByShortId.get(a) || '').localeCompare(String(dateByShortId.get(b) || '')) || a.localeCompare(b));
    const fmt = id => {
      const d = String(dateByShortId.get(id) || '').slice(0, 7);
      return d && d !== '?' ? `${d} ${id}` : id;
    };
    if (kept.length <= maxInline) {
      return `[${kept.map(fmt).join(', ')}]`;
    }
    const extra = kept.length - 2;
    return `[${fmt(kept[0])} … ${fmt(kept[kept.length - 1])}, +${extra}]`;
  });

  const cleaned = out.replace(/\s{2,}/g, ' ').replace(/\s+([.,;:])/g, '$1').trim();
  return { text: cleaned, validIds: allValid, strippedCount };
}

// Anti-drift deterministic verifier for a synthesized Level-2 thematic pillar:
//   1. Strips hallucinated citations and compacts >3 inline citations per bullet.
//   2. Verifies every signatureQuote is an authentic verbatim substring of its source leaf quote
//      (falling back to verified atom anchors if a quote was altered/invented).
//   3. Audits core-drive coverage across the pillar so no core drive can silently vanish.
function verifyAndNormalizePillar(rawPillar, pillarMeta, atoms, rawQuoteByShortId = new Map()) {
  const safe = rawPillar && typeof rawPillar === 'object' ? rawPillar : {};
  const atomList = Array.isArray(atoms) ? atoms : [];
  const validIdSet = new Set(atomList.map(a => a.shortId));
  const dateByShortId = new Map(atomList.map(a => [a.shortId, a.date || '']));
  const coveredSet = new Set();
  let strippedCitations = 0;
  let droppedQuotes = 0;

  const cleanList = (arr, maxItems) => {
    const out = [];
    for (const raw of Array.isArray(arr) ? arr : []) {
      const s = oneLine(raw, '');
      if (!s) continue;
      const res = compactInlineCitations(s, validIdSet, dateByShortId, INTENT_MAX_INLINE_CITES);
      strippedCitations += res.strippedCount;
      for (const id of res.validIds) coveredSet.add(id);
      if (res.text) out.push(res.text);
      if (out.length >= maxItems) break;
    }
    return out;
  };

  const commitments = cleanList(safe.commitments, 8);
  const evolution = cleanList(safe.evolution, 4);
  const nonGoals = cleanList(safe.nonGoals, 4);

  // Honor explicit `coveredIds` returned by the model (filtered to valid pillar atom IDs)
  for (const rawId of Array.isArray(safe.coveredIds) ? safe.coveredIds : []) {
    const id = oneLine(rawId, '');
    if (validIdSet.has(id)) coveredSet.add(id);
  }

  // Verify every signature quote is a genuine verbatim substring of its raw quote!
  const verifiedQuotes = [];
  const seenQuoteNorm = new Set();
  for (const sq of Array.isArray(safe.signatureQuotes) ? safe.signatureQuotes : []) {
    if (!sq || typeof sq !== 'object') continue;
    const qText = oneLine(sq.quote, '').replace(/^["'“”]+|["'“”]+$/g, '').trim();
    if (qText.length < 4) continue;
    let id = oneLine(sq.id, '');
    let matchedId = '';
    if (id && validIdSet.has(id)) {
      const raw = rawQuoteByShortId.get(id) || '';
      if (verifyVerbatimSubstring(qText, raw)) matchedId = id;
    }
    if (!matchedId) {
      // Check if the verbatim phrase belongs to another quote in this pillar (repair misattributed ID)
      for (const a of atomList) {
        const raw = rawQuoteByShortId.get(a.shortId) || '';
        if (raw && verifyVerbatimSubstring(qText, raw)) {
          matchedId = a.shortId;
          break;
        }
      }
    }
    if (!matchedId) {
      droppedQuotes++;
      continue;
    }
    const qk = normalizeForMatch(qText);
    if (seenQuoteNorm.has(qk)) continue;
    seenQuoteNorm.add(qk);
    coveredSet.add(matchedId);
    verifiedQuotes.push({
      quote: qText,
      id: matchedId,
      date: dateByShortId.get(matchedId) || oneLine(sq.date, '?'),
    });
    if (verifiedQuotes.length >= 2) break;
  }

  // Deterministic fallback: if all LLM signature quotes failed verification,
  // pick up to 2 verified atom anchors from the highest-force atoms in this pillar.
  if (!verifiedQuotes.length) {
    const ranked = [...atomList]
      .filter(a => a.anchor && verifyVerbatimSubstring(a.anchor, rawQuoteByShortId.get(a.shortId) || ''))
      .sort((a, b) => ((b.force === 'core-drive' ? 2 : b.signal === 'core' ? 1 : 0) - (a.force === 'core-drive' ? 2 : a.signal === 'core' ? 1 : 0)));
    for (const a of ranked) {
      const qk = normalizeForMatch(a.anchor);
      if (seenQuoteNorm.has(qk)) continue;
      seenQuoteNorm.add(qk);
      coveredSet.add(a.shortId);
      verifiedQuotes.push({ quote: a.anchor, id: a.shortId, date: a.date || '?' });
      if (verifiedQuotes.length >= 2) break;
    }
  }

  // Audit core-drive coverage: every non-superseded core-drive atom should be accounted for!
  const uncoveredCoreIds = [];
  for (const a of atomList) {
    if (a.tier === 'superseded' || a.signal === 'evolution' || a.signal === 'trivial') continue;
    if (a.force === 'core-drive' || (a.signal === 'core' && a.tier === 'core')) {
      if (!coveredSet.has(a.shortId)) uncoveredCoreIds.push(a.shortId);
    }
  }

  const dates = atomList.map(a => a.date).filter(d => d && d !== '?').sort();
  const coreCount = atomList.filter(a => a.force === 'core-drive' || a.signal === 'core' || a.tier === 'core').length;

  return {
    pillar: {
      id: pillarMeta.id,
      title: oneLine(pillarMeta.title, pillarMeta.id),
      scope: oneLine(pillarMeta.scope, ''),
      atomCount: atomList.length,
      coreCount,
      firstDate: dates[0] || '?',
      lastDate: dates[dates.length - 1] || '?',
      summary: oneLine(safe.summary, pillarMeta.scope || pillarMeta.title).slice(0, 220),
      drive: oneLine(safe.drive, safe.summary || pillarMeta.scope || ''),
      commitments,
      evolution,
      nonGoals,
      signatureQuotes: verifiedQuotes,
      coveredIds: [...coveredSet],
    },
    audit: {
      strippedCitations,
      droppedQuotes,
      uncoveredCoreIds,
    },
  };
}

// Preserve human-written project/area creation seed across regenerations (design/27).
function extractHumanIntentSeed(existingIntentMd) {
  const src = String(existingIntentMd || '').replace(/\r\n/g, '\n').trim();
  if (!src) return null;
  // Already wrapped by a previous pyramid regeneration:
  const wrapped = /(?:^|\n)## Human intent seed \(vouched\)\n+([\s\S]*?)(?=\n## |\n---|$)/.exec(src);
  if (wrapped && wrapped[1].trim()) {
    return wrapped[1].trim();
  }
  // Original file written at project/area creation:
  const created = /^Written by the user at (?:project|area) creation \(([^)]+)\)\.\n+([\s\S]+)$/m.exec(src);
  if (created && created[2].trim()) {
    return `Written by the user at creation (${created[1]}):\n\n${created[2].trim()}`;
  }
  return null;
}

// Render Zoom 2 Compact Pyramid (`intent.md`) — dense, structured, citation-backed,
// compatible with `app.html`'s `cleanProjectDoc` and foldable TOC subsections.
function renderIntentPyramidDoc(project, pyramid, builtAt, sourceHash, { humanSeed = null, atomsPath = null } = {}) {
  const p = pyramid || {};
  const apex = p.apex || {};
  const pillars = Array.isArray(p.pillars) ? p.pillars : [];
  const macros = Array.isArray(p.macros) ? p.macros : [];
  const stats = p.stats || {};
  const abstract = oneLine(apex.coreIntent, apex.identity || 'Deep project intent.');
  const meta = `- **Project:** ${project}\n- **Generated:** ${new Date(builtAt).toISOString()}\n- **Source snapshot:** ${sourceHash}`;

  const lines = [
    `# Deep project intent: ${project}`,
    '',
    `<!-- intent-pyramid:v${INTENT_PYRAMID_VERSION} -->`,
    '',
    `**Abstract.** ${abstract}`,
    '',
    meta,
    '',
  ];

  if (apex.identity) {
    lines.push(`**Identity.** ${oneLine(apex.identity, '')}`, '');
  }
  if (stats.substantiveAtoms != null) {
    const folded = (stats.exactDupsRemoved || 0) + (stats.macroOnlyDropped || 0) + (stats.trivialAtoms || 0);
    lines.push(
      `- **Evidence base:** ${stats.leaves || 0} sessions · ${stats.weighedQuotes || stats.rawQuotes || 0} weighed quotes`
      + (folded > 0 ? ` (${folded} dupes/macros/trivial folded)` : '')
      + ` → **${stats.substantiveAtoms} substantive intent points** across **${pillars.length} pillars**`,
      ''
    );
  }

  if (humanSeed) {
    lines.push('## Human intent seed (vouched)', '', humanSeed.trim(), '');
  }

  lines.push('## Core intent', '', oneLine(apex.coreIntent, '(not established)'), '');
  if (apex.currentDirection) {
    lines.push('## Current direction', '', oneLine(apex.currentDirection, ''), '');
  }

  if (macros.length) {
    lines.push('## Standing mantras', '');
    for (const m of macros) {
      const span = m.firstDate && m.lastDate ? `${m.firstDate.slice(0, 7)}–${m.lastDate.slice(0, 7)}` : '';
      lines.push(`- **(×${m.sessionCount} sessions${span ? `, ${span}` : ''}):** "${oneLine(m.text, '')}"`);
    }
    lines.push('');
  }

  if (pillars.length) {
    lines.push('## Pillar map', '');
    for (const pil of pillars) {
      const span = pil.firstDate && pil.lastDate ? `${pil.firstDate.slice(0, 7)}–${pil.lastDate.slice(0, 7)}` : '?';
      lines.push(`- **${pil.title}** (${pil.atomCount}q · ${pil.coreCount} core · ${span}): ${pil.summary}`);
    }
    lines.push('');
  }

  for (const pil of pillars) {
    const span = pil.firstDate && pil.lastDate ? `${pil.firstDate.slice(0, 7)}–${pil.lastDate.slice(0, 7)}` : '?';
    lines.push(`## ${pil.title}`, '');
    lines.push(`_${pil.atomCount} quotes (${pil.coreCount} core) · ${span}_`, '');
    if (pil.drive) lines.push(pil.drive, '');
    for (const c of pil.commitments || []) lines.push(`- ${c}`);
    if (pil.evolution && pil.evolution.length) {
      lines.push('');
      for (const e of pil.evolution) lines.push(`- **Evolution:** ${e}`);
    }
    if (pil.nonGoals && pil.nonGoals.length) {
      lines.push('');
      for (const ng of pil.nonGoals) lines.push(`- **Non-goal:** ${ng}`);
    }
    if (pil.signatureQuotes && pil.signatureQuotes.length) {
      lines.push('');
      for (const sq of pil.signatureQuotes.slice(0, 2)) {
        lines.push(`> "${sq.quote}" — \`${sq.date || '?'} ${sq.id || ''}\``);
      }
    }
    lines.push('');
  }

  if (Array.isArray(apex.keyTensions) && apex.keyTensions.length) {
    lines.push('## Cross-cutting tensions & trade-offs', '', ...apex.keyTensions.map(x => `- ${oneLine(x, '')}`), '');
  }
  if (Array.isArray(apex.globalNonGoals) && apex.globalNonGoals.length) {
    lines.push('## Global non-goals', '', ...apex.globalNonGoals.map(x => `- ${oneLine(x, '')}`), '');
  }
  if (Array.isArray(apex.openQuestions) && apex.openQuestions.length) {
    lines.push('## Open intent questions', '', ...apex.openQuestions.map(x => `- ${oneLine(x, '')}`), '');
  }

  const pointerBits = [];
  if (atomsPath) pointerBits.push(`full grouped atom ledger in \`${atomsPath}\``);
  pointerBits.push('use `records_search` or `records_show <sid>` for verbatim transcripts');
  lines.push(`> _[Intent pyramid v${INTENT_PYRAMID_VERSION}: ${pointerBits.join('; ')}.]_`, '');
  return lines.join('\n');
}

// Render Zoom 3 Grouped Atom Ledger (`intent-atoms.md`) — lossless 1-line index of
// every non-trivial intent point grouped by pillar, auto-indexed by FTS5 & semantic search.
function renderIntentAtomsDoc(project, pyramid, atoms, builtAt, sourceHash) {
  const p = pyramid || {};
  const pillars = Array.isArray(p.pillars) ? p.pillars : [];
  const macros = Array.isArray(p.macros) ? p.macros : [];
  const nonTrivial = (Array.isArray(atoms) ? atoms : []).filter(a => a && a.signal !== 'trivial');
  const byPillar = new Map(pillars.map(pil => [pil.id, []]));
  const ungrouped = [];
  for (const a of nonTrivial) {
    const arr = byPillar.get(a.pillar);
    if (arr) arr.push(a);
    else ungrouped.push(a);
  }
  const meta = `- **Project:** ${project}\n- **Generated:** ${new Date(builtAt).toISOString()}\n- **Source snapshot:** ${sourceHash}`;
  const lines = [
    `# Intent atom ledger: ${project}`,
    '',
    `**Abstract.** Complete Level-1 ledger of ${nonTrivial.length} substantive user-intent points grouped into ${pillars.length} thematic pillars, with short session provenance for \`records_show\`.`,
    '',
    meta,
    '',
  ];
  if (macros.length) {
    lines.push('## Standing mantras', '');
    for (const m of macros) {
      lines.push(`- **(×${m.sessionCount} sessions, ${m.firstDate}–${m.lastDate}):** "${oneLine(m.text, '')}"`);
    }
    lines.push('');
  }
  const sigGlyph = sig => (sig === 'core' ? '★' : sig === 'constraint' ? '!' : sig === 'non-goal' ? '✕' : sig === 'evolution' ? '↻' : '·');
  const pushGroup = (title, list) => {
    if (!list.length) return;
    lines.push(`## ${title} (${list.length})`, '');
    for (const a of list) {
      const ym = String(a.date || '?').slice(0, 7);
      const occ = (a.occurrences || 1) > 1 ? ` ×${a.occurrences}` : '';
      const anchor = a.anchor ? ` — "${a.anchor}"` : '';
      lines.push(`- ${sigGlyph(a.signal)} \`${ym} ${a.shortId}${occ}\` ${a.point}${anchor}`);
    }
    lines.push('');
  };
  for (const pil of pillars) pushGroup(pil.title, byPillar.get(pil.id) || []);
  if (ungrouped.length) pushGroup('Other / emerging', ungrouped);
  return lines.join('\n');
}

// Render concise `overview.md` without duplicating Intent Pyramid sections
// (keeps identity, honest abstract, purpose, and chronological arc; leaves
// Vision / Outcomes / Principles / Non-goals authoritatively owned by `intent.md`).
function renderCompactOverviewDoc(project, profile, builtAt, sourceHash) {
  const o = (profile && profile.overview) || {};
  const meta = `- **Project:** ${project}\n- **Generated:** ${new Date(builtAt).toISOString()}\n- **Source snapshot:** ${sourceHash}`;
  const evo = (Array.isArray(o.evolution) ? o.evolution : []).map(x => oneLine(x, '')).filter(Boolean);
  return [
    `# Project overview: ${project}`,
    '',
    `**Abstract.** ${oneLine(o.summary, '')}`,
    '',
    meta,
    '',
    '## What this is',
    '',
    oneLine(o.identity, '(not established)'),
    '',
    '## Purpose',
    '',
    oneLine(o.purpose, '(not established)'),
    '',
    '## Evolution',
    '',
    evo.length ? evo.map(e => `- ${e}`).join('\n') : '- No direction changes found.',
    '',
  ].join('\n');
}

module.exports = {
  LEAF_VERSION,
  TOOLS_LEAF_VERSION,
  INTENT_PYRAMID_VERSION,
  MEMORY_DOC_KINDS,
  MARATHON_TOOL_DELTA,
  MARATHON_MIN_INTERVAL_MS,
  WORK_WEIGH_THRESHOLD,
  WORK_WEIGH_MAX_ITEMS,
  INTENT_ATOM_BATCH_MAX_ITEMS,
  INTENT_ATOM_BATCH_MAX_CHARS,
  INTENT_MACRO_MIN_CHARS,
  INTENT_MACRO_MIN_SESSIONS,
  INTENT_MACRO_RESIDUAL_DROP_CHARS,
  INTENT_TAXONOMY_GROWTH_RATIO,
  INTENT_TAXONOMY_GROWTH_MIN_NEW,
  INTENT_TAXONOMY_UNFIT_THRESHOLD,
  INTENT_UNFIT_PILLAR_ID,
  INTENT_MAX_INLINE_CITES,
  VALID_ATTEMPT_OUTCOMES,
  VALID_CAUGHT_BY,
  VALID_WORK_TIERS,
  SURVIVING_WORK_TIERS,
  VALID_INTENT_TIERS,
  VALID_INTENT_SIGNALS,
  VALID_INTENT_FORCES,
  stripInjectedWrappers,
  stripLegacyCarryOver,
  normalizeForMatch,
  isDelegatedOnly,
  isLeafEligible,
  hasToolsWork,
  leafNeedsDialogue,
  leafNeedsTools,
  leafStateFor,
  isMarathonCheckpointDue,
  buildDialogueItems,
  buildActivitySpine,
  shortSessionId,
  normalizeAttempts,
  normalizeMistakes,
  mergeWorkSummaries,
  sortRowsByLatestActivity,
  workCandidateFingerprint,
  partitionCachedWorkCandidates,
  collectWorkLaneInputs,
  buildNewestStatusBlocks,
  packWorkWeighChunks,
  formatWorkDeltaRow,
  planWorkWeighDeltaBatches,
  formatWorkCandidateForWeigh,
  formatWorkCandidateForSynthesis,
  renderProjectWorkDoc,
  intentQuoteFingerprint,
  verifyVerbatimSubstring,
  detectRepeatedMacros,
  prepareIntentQuotes,
  targetPillarRange,
  shouldRediscoverTaxonomy,
  partitionCachedIntentAtoms,
  packIntentAtomBatches,
  pillarInputHash,
  extractCitationIds,
  compactInlineCitations,
  verifyAndNormalizePillar,
  extractHumanIntentSeed,
  renderIntentPyramidDoc,
  renderIntentAtomsDoc,
  renderCompactOverviewDoc,
};
