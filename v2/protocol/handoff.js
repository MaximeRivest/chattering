'use strict';
// Cross-agent & branch history projector for Chattering v2.
//
// When a conversation continues with the same agent on the exact branch node
// that agent's native session already holds, zero history projection is needed
// (instant warm native continuity).
//
// When the person switches AI agents mid-chat, asks a second model side by
// side, or branches from an earlier turn where the target agent has no native
// fork, this module builds:
//   1. A structured list of historical turns (quoted data, never re-executed).
//   2. A clean catch-up payload for adapters that accept native history import
//      (Pi JSONL, Claude JSONL, Codex thread/inject_items) OR a clearly marked
//      historical context header for adapters without native import (Agy, Muse).
//   3. An honest, human-readable HandoffReceipt describing exactly what was
//      carried over and what was omitted (private thinking, images, trimmed turns).

const crypto = require('node:crypto');
const {
  DEFAULT_MEMORY_BUDGET_CHARS,
  MIN_MEMORY_BUDGET_CHARS,
  fitProjectMemoryPart,
  memoryBudgetForContextWindow,
  clipCleanMarkdown,
  maxPromptBytesForAgent,
  utf8ByteLength,
} = require('./project-memory.js');

const DEFAULT_BUDGET_CHARS = 600000; // ~150K tokens — carries ~100K-token project memory + turns cleanly
const DEFAULT_USER_MESSAGES_BUDGET_CHARS = 80000; // ~20K tokens — carries hundreds of typical user prompts verbatim
const MIN_USER_MESSAGES_BUDGET_CHARS = 6000;
const MAX_USER_MESSAGES_BUDGET_CHARS = 120000;
const STEP_RESULT_CAP = 480;
const STEP_RESULT_RECENT_CAP = 1600;
const STEP_ERROR_RECENT_CAP = 3200;
const STEP_DIFF_RECENT_CAP = 2000;
const RECENT_DETAILED_TURNS = 4;
const MAX_STEPS_PER_TURN = 60;
const MAX_HANDOFF_IMAGES = 6;
const MAX_HANDOFF_IMAGE_BYTES = 8 * 1024 * 1024;
const PREVIEW_MAX_CHARS = 48000;

function handoffBudgetForContextWindow(contextWindowTokens, { maxChars = DEFAULT_BUDGET_CHARS } = {}) {
  const cap = Number.isFinite(Number(maxChars)) && Number(maxChars) > 0 ? Math.floor(Number(maxChars)) : DEFAULT_BUDGET_CHARS;
  const win = Number(contextWindowTokens);
  if (!Number.isFinite(win) || win <= 0) return cap;
  const scaled = Math.round(win * 0.55 * 4);
  return Math.max(48000, Math.min(cap, scaled));
}

function userMessagesBudgetForContextWindow(contextWindowTokens, { maxChars = DEFAULT_USER_MESSAGES_BUDGET_CHARS } = {}) {
  const cap = Number.isFinite(Number(maxChars)) && Number(maxChars) > 0
    ? Math.min(MAX_USER_MESSAGES_BUDGET_CHARS, Math.floor(Number(maxChars)))
    : DEFAULT_USER_MESSAGES_BUDGET_CHARS;
  const win = Number(contextWindowTokens);
  if (!Number.isFinite(win) || win <= 0) return cap;
  const scaled = Math.round(win * 0.15 * 4);
  return Math.max(MIN_USER_MESSAGES_BUDGET_CHARS, Math.min(cap, scaled));
}

// Strip Chattering-injected context wrappers so extracted human user messages
// never recursively nest `<project_memory>`, earlier carry-overs, or history headers.
const LEADING_INJECTED_WRAPPER_RE =
  /^(?:<!--\s*chattering-mode\b[\s\S]*?<!--\s*\/chattering-mode\s*-->|<!--\s*chattering-v2-history\s*-->[\s\S]*?<!--\s*\/chattering-v2-history\s*-->|<(project_memory|earlier_user_messages|attached_context|attached_file|attached_note|parallel_answers_context|pasted_text)\b[^>]*>[\s\S]*?<\/\1>)/;

function stripInjectedContextWrappers(text) {
  let s = String(text || '');
  s = s.replace(/<!--\s*chattering-mode\b[\s\S]*?<!--\s*\/chattering-mode\s*-->/g, '');
  s = s.replace(/<!--\s*chattering-v2-history\s*-->[\s\S]*?<!--\s*\/chattering-v2-history\s*-->/g, '');
  s = s.replace(/<(project_memory|earlier_user_messages|attached_context|attached_file|attached_note|parallel_answers_context|pasted_text)\b[^>]*>[\s\S]*?<\/\1>/g, '');
  return s.trim();
}

// Split leading Chattering-injected context wrappers (`<!-- chattering-mode -->`,
// `<project_memory>`, `<attached_*>`, `<pasted_text>`, etc.) from the human-authored
// prompt tail so harnesses like Pi can deliver injected context outside human `input`
// hooks without mutating or corrupting the context text.
function splitLeadingInjectedContext(text) {
  const raw = String(text || '');
  let rest = raw;
  const blocks = [];
  for (;;) {
    const trimmedStart = rest.replace(/^\s+/, '');
    const m = LEADING_INJECTED_WRAPPER_RE.exec(trimmedStart);
    if (!m) break;
    blocks.push(m[0]);
    rest = trimmedStart.slice(m[0].length);
  }
  if (!blocks.length) {
    return { injectedContext: '', userText: raw };
  }
  return {
    injectedContext: blocks.join('\n\n'),
    userText: rest.replace(/^\s+/, ''),
  };
}

function extractInlineProjectMemory(text) {
  const s = String(text || '');
  if (!s.includes('<project_memory')) return null;
  const m = /<project_memory(?:\s+label="([^"]*)")?[^>]*>\s*([\s\S]*?)\s*<\/project_memory>/i.exec(s);
  if (!m || !m[2] || !m[2].trim()) return null;
  const body = m[2].trim();
  const label = (m[1] || '').trim() || 'Project Memory';
  return {
    kind: 'project-memory',
    label,
    text: body,
    charCount: body.length,
    estTokens: Math.ceil(body.length / 4),
  };
}

// Find the most recent `project-memory` attachment on `pathNodes[0 .. endIndex - 1]`.
// Checks structured `node.parts` first, with an inline `<project_memory>` XML
// fallback for conversations imported from external CLI sessions.
function extractLatestProjectMemory(pathNodes, { endIndex = null } = {}) {
  const nodes = Array.isArray(pathNodes) ? pathNodes : [];
  const limit = endIndex == null ? nodes.length : Math.min(nodes.length, Math.max(0, endIndex));
  for (let i = limit - 1; i >= 0; i--) {
    const node = nodes[i];
    if (!node || node.kind !== 'user') continue;
    const parts = Array.isArray(node.parts) ? node.parts : [];
    for (let pi = parts.length - 1; pi >= 0; pi--) {
      const p = parts[pi];
      if (p && p.kind === 'project-memory' && typeof p.text === 'string' && p.text.trim()) {
        return { part: p, nodeIndex: i, nodeId: node.id || null };
      }
    }
    const inline = extractInlineProjectMemory(node.text);
    if (inline) return { part: inline, nodeIndex: i, nodeId: node.id || null };
  }
  return null;
}

function summarizeNonMemoryAttachments(parts, { includePastedLabel = true } = {}) {
  const labels = [];
  for (const p of Array.isArray(parts) ? parts : []) {
    if (!p || typeof p !== 'object' || p.kind === 'project-memory') continue;
    if (p.kind === 'file') labels.push(p.path || p.label || 'file');
    else if (p.kind === 'note') labels.push(p.label || 'note');
    else if (p.kind === 'image') labels.push(p.label || 'image');
    else if (p.kind === 'context-bundle') labels.push(p.label || 'context');
    else if (p.kind === 'include-all') labels.push('parallel answers');
    else if (p.kind === 'pasted' && includePastedLabel) labels.push(p.label || 'pasted text');
  }
  return labels;
}

function extractHumanMessageText(rawText, parts = []) {
  const cleaned = stripInjectedContextWrappers(rawText);
  const safeParts = Array.isArray(parts) ? parts : [];
  if (cleaned) {
    const attached = summarizeNonMemoryAttachments(safeParts, { includePastedLabel: true });
    return attached.length ? `${cleaned}\n(attached: ${attached.join(', ')})` : cleaned;
  }
  const pasted = safeParts
    .filter(p => p && p.kind === 'pasted' && typeof p.text === 'string' && p.text.trim())
    .map(p => p.text.trim());
  if (pasted.length) {
    const attached = summarizeNonMemoryAttachments(safeParts, { includePastedLabel: false });
    const joined = pasted.join('\n\n');
    return attached.length ? `${joined}\n(attached: ${attached.join(', ')})` : joined;
  }
  const attached = summarizeNonMemoryAttachments(safeParts, { includePastedLabel: true });
  if (attached.length) return `(Sent attachment: ${attached.join(', ')})`;
  return '';
}

// Collect all human user messages (including inline mid-turn `steer` blocks on
// assistant nodes) chronologically from `pathNodes[startIndex .. endIndex - 1]`.
function collectUserMessages(pathNodes, { startIndex = 0, endIndex = null } = {}) {
  const nodes = Array.isArray(pathNodes) ? pathNodes : [];
  const lo = Math.max(0, Number(startIndex) || 0);
  const hi = endIndex == null ? nodes.length : Math.min(nodes.length, Math.max(lo, endIndex));
  const out = [];
  for (let i = lo; i < hi; i++) {
    const node = nodes[i];
    if (!node) continue;
    if (node.kind === 'user') {
      const txt = extractHumanMessageText(node.text, node.parts);
      if (txt) out.push({ nodeId: node.id || null, nodeIndex: i, text: txt, isSteer: false });
    } else if (node.kind === 'assistant' || node.kind === 'merge') {
      const blocks = Array.isArray(node.blocks) ? node.blocks : [];
      for (const b of blocks) {
        if (!b || b.kind !== 'steer') continue;
        const txt = extractHumanMessageText(b.text, b.parts);
        if (txt) out.push({ nodeId: node.id || null, nodeIndex: i, text: txt, isSteer: true });
      }
    }
  }
  return out;
}

// Format collected earlier user messages cleanly within budget.
// Typical conversations fit 100% verbatim; if one message is a giant pasted log,
// Stage 1 softly clips only oversized entries while keeping normal messages
// verbatim; Stage 2 (mega-conversations) always preserves Message #1 + latest tail.
function formatEarlierUserMessages(messages, {
  budgetChars = DEFAULT_USER_MESSAGES_BUDGET_CHARS,
  maxUtf8Bytes = null,
  format = 'xml',
} = {}) {
  const list = Array.isArray(messages) ? messages.filter(m => m && typeof m.text === 'string' && m.text.trim()) : [];
  if (!list.length) {
    return { text: '', totalCount: 0, includedCount: 0, omittedCount: 0, trimmed: false };
  }

  const charCap = Number.isFinite(Number(budgetChars)) && Number(budgetChars) > 0
    ? Math.floor(Number(budgetChars))
    : DEFAULT_USER_MESSAGES_BUDGET_CHARS;
  const byteCap = maxUtf8Bytes != null && Number.isFinite(Number(maxUtf8Bytes)) && Number(maxUtf8Bytes) > 0
    ? Math.floor(Number(maxUtf8Bytes))
    : null;
  const effectiveCharCap = byteCap != null ? Math.min(charCap, byteCap) : charCap;

  const fits = str => str.length <= effectiveCharCap && (byteCap == null || utf8ByteLength(str) <= byteCap);

  const renderEntry = (entry, num, textOverride = null) => {
    const body = textOverride != null ? textOverride : entry.text.trim();
    const tag = entry.isSteer ? '[mid-turn steer] ' : '';
    return `${num}. ${tag}${body}`;
  };

  const wrap = (body, includedCount, omittedCount) => {
    const totalCount = list.length;
    if (format === 'handoff') {
      const countLbl = omittedCount > 0 ? `${includedCount} of ${totalCount}` : `${includedCount}`;
      return `[Earlier user messages preserved verbatim across compaction (${countLbl})]\n${body}`;
    }
    const attrs = omittedCount > 0
      ? `count="${includedCount}" total="${totalCount}"`
      : `count="${includedCount}"`;
    return [
      `<earlier_user_messages ${attrs}>`,
      'Earlier messages from the user in this conversation (preserved verbatim across compaction so goals, decisions, and constraints stay intact):',
      '',
      body,
      '</earlier_user_messages>',
    ].join('\n');
  };

  // Fast path: 100% verbatim!
  const allEntries = list.map((m, idx) => renderEntry(m, idx + 1));
  const fullWrapped = wrap(allEntries.join('\n\n'), list.length, 0);
  if (fits(fullWrapped)) {
    return { text: fullWrapped, totalCount: list.length, includedCount: list.length, omittedCount: 0, trimmed: false };
  }

  const overheadEst = wrap('', list.length, list.length).length + 128;
  const availBody = Math.max(400, effectiveCharCap - overheadEst);

  // Stage 1: softly trim only abnormally large individual messages while keeping normal ones verbatim.
  const perEntryCap = Math.max(1200, Math.floor(availBody / Math.min(list.length, 6)));
  const stage1Entries = list.map((m, idx) => {
    const raw = m.text.trim();
    if (raw.length <= perEntryCap) return renderEntry(m, idx + 1, raw);
    const clipped = clipCleanMarkdown(raw, perEntryCap, `[… trimmed from ${raw.length.toLocaleString()} chars to fit compaction carry-over budget]`);
    return renderEntry(m, idx + 1, clipped);
  });
  const stage1Wrapped = wrap(stage1Entries.join('\n\n'), list.length, 0);
  if (fits(stage1Wrapped)) {
    return { text: stage1Wrapped, totalCount: list.length, includedCount: list.length, omittedCount: 0, trimmed: true };
  }

  // Stage 2: preserve Message #1 (opening goal) + as many of the most recent messages as fit.
  const firstEntry = stage1Entries[0];
  const tailIndices = [];
  const makeCombined = (includeFirst, indices) => {
    const omitted = list.length - (includeFirst ? 1 : 0) - indices.length;
    const chunks = [];
    if (includeFirst) chunks.push(firstEntry);
    if (omitted > 0) {
      chunks.push(`… (${omitted} earlier user message${omitted === 1 ? '' : 's'} omitted to fit context budget) …`);
    }
    for (const idx of indices) chunks.push(stage1Entries[idx]);
    return {
      wrapped: wrap(chunks.join('\n\n'), (includeFirst ? 1 : 0) + indices.length, omitted),
      includedCount: (includeFirst ? 1 : 0) + indices.length,
      omittedCount: omitted,
    };
  };

  let includeFirst = list.length > 1 && fits(makeCombined(true, []).wrapped);
  const startIdxForTail = includeFirst ? 1 : 0;
  for (let i = list.length - 1; i >= startIdxForTail; i--) {
    const candIndices = [i, ...tailIndices];
    if (fits(makeCombined(includeFirst, candIndices).wrapped)) {
      tailIndices.unshift(i);
    } else {
      break;
    }
  }

  if (includeFirst || tailIndices.length > 0) {
    const final = makeCombined(includeFirst, tailIndices);
    return {
      text: final.wrapped,
      totalCount: list.length,
      includedCount: final.includedCount,
      omittedCount: final.omittedCount,
      trimmed: true,
    };
  }

  // Ultra-tight fallback: clip the latest user message cleanly to fit inside budget.
  const latest = list[list.length - 1];
  const maxBody = Math.max(120, (byteCap != null ? Math.min(charCap, byteCap) : charCap) - overheadEst);
  const clippedLatest = clipCleanMarkdown(latest.text.trim(), maxBody, '[… trimmed to fit budget]');
  const final = wrap(renderEntry(latest, list.length, clippedLatest), 1, list.length - 1);
  if (!fits(final)) {
    return { text: '', totalCount: list.length, includedCount: 0, omittedCount: list.length, trimmed: true };
  }
  return {
    text: final,
    totalCount: list.length,
    includedCount: 1,
    omittedCount: list.length - 1,
    trimmed: true,
  };
}

function nodeHasNativeCompaction(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.usage && node.usage.compacted) return true;
  if (Array.isArray(node.blocks) && node.blocks.some(b => b && b.kind === 'compaction')) return true;
  return false;
}

// Scan `pathBeforeUser` backwards to check if the native session being continued
// (or natively forked) underwent a native compaction that has not yet received a
// post-compaction carry-over on a subsequent completed turn.
function findPendingNativeCompaction(pathBeforeUser, { agentId = '', accountId = '' } = {}) {
  const nodes = Array.isArray(pathBeforeUser) ? pathBeforeUser : [];
  const wantAgent = String(agentId || '');
  const wantAccount = String(accountId || '');

  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i];
    if (!node) continue;
    if (node.kind === 'compact' && node.status === 'completed' && (node.text || '').trim()) {
      // A Chattering `/compact` node triggers `buildHandoffContext`, which already carries
      // `<project_memory>` and earlier user messages across the checkpoint.
      return null;
    }
    if (node.kind !== 'assistant' && node.kind !== 'merge') continue;

    const nodeAgent = String(node.agentId || node.agent_id || '');
    const nodeAccount = String(node.accountId || node.account_id || '');
    const sameTarget = !wantAgent
      || !nodeAgent
      || (nodeAgent === wantAgent && (!wantAccount || !nodeAccount || nodeAccount === wantAccount));
    if (!sameTarget) continue;

    // Check compaction BEFORE `compactionCarryOver` so consecutive-turn compactions
    // (a turn that received carry-over at start, then compacted again during the turn)
    // still trigger a fresh carry-over on the next turn!
    if (nodeHasNativeCompaction(node)) {
      return { compactionNode: node, compactionIndex: i };
    }

    const receipt = node.handoffReceipt || node.handoff_receipt || null;
    const delivered = node.status === 'completed'
      || (node.status === 'cancelled' && Boolean((node.text && node.text.trim()) || (Array.isArray(node.blocks) && node.blocks.length)));
    if (delivered && receipt) {
      if (receipt.compactionCarryOver) return null;
      // A completed non-fork full handoff started a fresh native session with full
      // history already carried in, so any compaction before it belongs to an older session.
      if (!receipt.nativeFork && (receipt.carriedTurns > 0 || receipt.carriedProjectMemory || receipt.summary)) {
        return null;
      }
    }
  }
  return null;
}

// Build post-compaction carry-over (`<project_memory>` + `<earlier_user_messages>`)
// to prepend onto the next user turn after a harness's native compaction.
function buildCompactionCarryOver(pathBeforeUser, {
  targetAgentId = '',
  targetContextWindow = 0,
  currentPromptBytes = 0,
  hasExplicitProjectMemory = false,
  maxPromptBytes = undefined,
} = {}) {
  const nodes = Array.isArray(pathBeforeUser) ? pathBeforeUser : [];
  if (!nodes.length) return null;

  const foundMem = hasExplicitProjectMemory ? null : extractLatestProjectMemory(nodes);
  const memPart = foundMem ? foundMem.part : null;
  const userMessages = collectUserMessages(nodes);
  if (!memPart && !userMessages.length) return null;

  const memCharBudget = memoryBudgetForContextWindow(targetContextWindow, { postCompaction: true });
  const userCharBudget = userMessagesBudgetForContextWindow(targetContextWindow);
  const effectiveMaxBytes = maxPromptBytes !== undefined ? maxPromptBytes : maxPromptBytesForAgent(targetAgentId);

  let availBytes = null;
  if (effectiveMaxBytes != null) {
    // Always protect the user's actual new message first so a single-message
    // harness cap (e.g. Antigravity's 192KB limit) can never truncate the tail.
    availBytes = effectiveMaxBytes - Math.max(0, Number(currentPromptBytes) || 0) - 1024;
    if (availBytes < 512) return null;
  }

  // 1. Format earlier user messages first (human intent is compact & highest value).
  let userMaxBytes = null;
  if (availBytes != null) {
    userMaxBytes = memPart
      ? Math.min(userCharBudget, Math.max(4000, Math.floor(availBytes * 0.35)))
      : Math.min(userCharBudget, availBytes - 128);
  }
  const userRes = formatEarlierUserMessages(userMessages, {
    budgetChars: userCharBudget,
    maxUtf8Bytes: userMaxBytes,
    format: 'xml',
  });

  // 2. Fit `<project_memory>` into post-compaction window budget (and remaining byte budget).
  let fittedMem = null;
  let trimmedProjectMemory = false;
  if (memPart && memPart.text) {
    let memMaxBytes = null;
    if (availBytes != null) {
      const usedByUsers = userRes.text ? utf8ByteLength(userRes.text) + 16 : 0;
      const wrapperReserve = 256;
      memMaxBytes = availBytes - usedByUsers - wrapperReserve;
    }
    if (memMaxBytes == null || memMaxBytes >= 2048) {
      const needFit = memPart.text.length > memCharBudget || (memMaxBytes != null && utf8ByteLength(memPart.text) > memMaxBytes);
      fittedMem = needFit
        ? fitProjectMemoryPart(memPart, memCharBudget, { maxUtf8Bytes: memMaxBytes })
        : memPart;
      if (fittedMem && fittedMem.text && fittedMem.text.length < memPart.text.length) {
        trimmedProjectMemory = true;
      }
      if (!fittedMem || !fittedMem.text) fittedMem = null;
    }
  }

  const blocks = [];
  if (fittedMem) {
    const lbl = String(fittedMem.label || 'Project Memory').replace(/"/g, '');
    blocks.push(`<project_memory label="${lbl}">\n${fittedMem.text}\n</project_memory>`);
  }
  if (userRes.text) {
    blocks.push(userRes.text);
  }
  if (!blocks.length) return null;

  const prefixText = blocks.join('\n\n') + '\n\n';
  const omissions = [];
  if (trimmedProjectMemory) omissions.push('project memory trimmed for post-compaction budget');
  if (userRes.omittedCount > 0) {
    omissions.push(`${userRes.omittedCount} earlier user message${userRes.omittedCount === 1 ? '' : 's'} (budget)`);
  } else if (userRes.trimmed) {
    omissions.push('long user message excerpted (budget)');
  }

  const summaryBits = [];
  if (fittedMem) summaryBits.push(fittedMem.label || 'Project Memory');
  if (userRes.includedCount > 0) {
    summaryBits.push(`${userRes.includedCount} earlier user message${userRes.includedCount === 1 ? '' : 's'}`);
  }
  const summary = `Re-carried ${summaryBits.join(' & ')} after compaction${omissions.length ? ` (${omissions.join(', ')})` : ''}.`;

  const rawPreview = blocks.join('\n\n');
  const previewText = rawPreview.length > PREVIEW_MAX_CHARS
    ? `${rawPreview.slice(0, PREVIEW_MAX_CHARS).trimEnd()}\n\n… (carry-over preview truncated; total carried context was ${rawPreview.length.toLocaleString()} chars)`
    : rawPreview;

  return {
    prefixText,
    carriedMemory: fittedMem,
    carriedUserMessages: userRes,
    receipt: {
      compactionCarryOver: true,
      carriedProjectMemory: Boolean(fittedMem),
      carriedUserMessages: userRes.includedCount,
      totalUserMessages: userRes.totalCount,
      carriedTurns: userRes.includedCount,
      carriedChars: prefixText.length,
      omissions,
      summary,
      ...(previewText ? { preview: previewText } : {}),
    },
  };
}

function oneLine(v, max = 280) {
  const s = String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

function clipHeadTail(raw, max) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s || s.length <= max) return s;
  const headLen = Math.floor(max * 0.58);
  const tailLen = Math.max(80, max - headLen - 40);
  const omitted = s.length - headLen - tailLen;
  return `${s.slice(0, headLen).trimEnd()}\n… (${omitted.toLocaleString()} chars omitted) …\n${s.slice(-tailLen).trimStart()}`;
}

function extractImagePartData(part) {
  if (!part || typeof part !== 'object' || part.kind !== 'image') return null;
  let data = typeof part.data === 'string' && part.data ? part.data : null;
  let mimeType = typeof part.mimeType === 'string' && part.mimeType.startsWith('image/') ? part.mimeType : 'image/png';
  if (!data && typeof part.preview === 'string' && part.preview.startsWith('data:')) {
    const m = /^data:([^;,]+);base64,(.+)$/s.exec(part.preview);
    if (m) {
      mimeType = m[1] || mimeType;
      data = m[2];
    }
  }
  if (!data) return null;
  return { mimeType, data, label: part.label || 'image' };
}

function summarizeToolBlock(block, { detailed = false } = {}) {
  const name = String(block.name || 'tool');
  const args = block.args && typeof block.args === 'object' ? block.args : {};
  const cmd = args.command || args.CommandLine || args.cmd || '';
  const filePath = args.path || args.Path || args.file_path || args.TargetFile || '';
  const detail = oneLine(cmd || filePath || block.summary || '', detailed ? 400 : 240);
  let verb;
  if (/^(bash|shell|exec_command|run_command|local_shell|shell_command)$/i.test(name)) verb = detail ? `ran \`${detail}\`` : 'ran command';
  else if (/^(read|read_file|view_file)$/i.test(name)) verb = detail ? `read ${detail}` : 'read file';
  else if (/^(write|write_file|write_to_file|create_file)$/i.test(name)) verb = detail ? `wrote ${detail}` : 'wrote file';
  else if (/^(edit|edit_file|multiedit|apply_patch|replace_file_content|multi_replace_file_content)$/i.test(name)) verb = detail ? `edited ${detail}` : 'edited file';
  else verb = detail ? `used ${name} (${detail})` : `used ${name}`;
  const failed = block.isError ? ' [failed]' : '';
  const outCap = detailed
    ? (block.isError ? STEP_ERROR_RECENT_CAP : STEP_RESULT_RECENT_CAP)
    : (block.isError ? STEP_RESULT_CAP * 2 : STEP_RESULT_CAP);
  const rawOut = String(block.output || '').trim();
  const out = detailed && rawOut.includes('\n')
    ? clipHeadTail(rawOut, outCap)
    : oneLine(rawOut, outCap);
  const diffRaw = typeof block.diff === 'string' && block.diff.trim() ? block.diff.trim() : '';
  const diffSnippet = detailed && diffRaw
    ? `\n  diff:\n${clipHeadTail(diffRaw, STEP_DIFF_RECENT_CAP).split('\n').map(l => '    ' + l).join('\n')}`
    : '';
  if (detailed && out && out.includes('\n')) {
    return `${verb}${failed}:\n${out.split('\n').map(l => '  ' + l).join('\n')}${diffSnippet}`;
  }
  const base = out ? `${verb}${failed}: ${out}` : `${verb}${failed}`;
  return diffSnippet ? base + diffSnippet : base;
}

function labelForNode(node) {
  if (node.kind === 'merge') return `Merged answer (${node.model_label || node.agent_id || 'AI'})`;
  if (node.model_label && node.agent_id) return `${node.model_label} via ${node.agent_id}`;
  return node.model_label || node.agent_id || 'AI';
}

// Convert a root-to-parent chain of Master Notebook nodes into alternating turns
// plus an honest receipt of everything preserved or omitted.
function buildHandoffContext(pathNodes, {
  targetAgentName = 'AI',
  budgetChars = DEFAULT_BUDGET_CHARS,
  projectMemoryBudgetChars = null,
  userMessagesBudgetChars = null,
  targetSupportsImages = false,
  includeProjectMemory = true,
  skipCarriedProjectMemory = false,
} = {}) {
  const rawTurns = [];
  let omittedThinkingCount = 0;
  let omittedImageCount = 0;
  let carriedImageCount = 0;
  let carriedToolSteps = 0;
  let trimmedProjectMemory = false;
  let carriedProjectMemoryAcrossCompact = false;
  let carriedUserMessagesCount = 0;
  let totalEarlierUserMessagesCount = 0;
  let omittedEarlierUserMessagesCount = 0;
  let trimmedEarlierUserMessages = false;
  const sourceAgents = new Set();
  const effectiveMemCap = projectMemoryBudgetChars != null
    ? Math.max(2048, Math.floor(Number(projectMemoryBudgetChars) || MIN_MEMORY_BUDGET_CHARS))
    : Math.min(DEFAULT_MEMORY_BUDGET_CHARS, Math.max(MIN_MEMORY_BUDGET_CHARS, Math.floor(budgetChars * 0.68)));
  const effectiveUserMsgCap = userMessagesBudgetChars != null
    ? Math.max(1000, Math.floor(Number(userMessagesBudgetChars) || MIN_USER_MESSAGES_BUDGET_CHARS))
    : Math.min(DEFAULT_USER_MESSAGES_BUDGET_CHARS, Math.max(MIN_USER_MESSAGES_BUDGET_CHARS, Math.floor(budgetChars * 0.25)));

  const nodes = Array.isArray(pathNodes) ? pathNodes : [];
  // If the user compacted this branch earlier, start from the latest compact summary!
  let startIdx = 0;
  for (let i = nodes.length - 1; i >= 0; i--) {
    if (nodes[i] && nodes[i].kind === 'compact' && nodes[i].status === 'completed' && (nodes[i].text || '').trim()) {
      startIdx = i;
      break;
    }
  }

  // Identify the last RECENT_DETAILED_TURNS assistant nodes so recent tool diffs/errors stay rich
  // while distant turns stay compact.
  const assistantIndices = [];
  for (let idx = startIdx; idx < nodes.length; idx++) {
    const n = nodes[idx];
    if (n && (n.kind === 'assistant' || n.kind === 'merge')) assistantIndices.push(idx);
  }
  const detailedAssistantSet = new Set(assistantIndices.slice(-RECENT_DETAILED_TURNS));

  const formatUserPieces = (node, memLimit, { carriedImageRefs = null } = {}) => {
    const parts = Array.isArray(node.parts) ? node.parts : [];
    const pieces = [];
    const imageCandidates = [];
    let hasMem = false;
    let didTrimMem = false;
    for (let pi = 0; pi < parts.length; pi++) {
      const p = parts[pi];
      if (!p || typeof p !== 'object') continue;
      if (p.kind === 'project-memory' && p.text) {
        if (!includeProjectMemory) {
          pieces.push(`[Project Memory attached: ${p.label || 'Project'} — carried forward separately]`);
          continue;
        }
        hasMem = true;
        const fitted = (memLimit != null && p.text.length > memLimit) ? fitProjectMemoryPart(p, memLimit) : p;
        if (fitted !== p && fitted.text.length < p.text.length) didTrimMem = true;
        pieces.push(`[Attached Project Memory: ${fitted.label || 'Project'}]\n${fitted.text}`);
      } else if (p.kind === 'file' && p.mode === 'link' && (p.path || p.absPath || p.label)) {
        const range = p.startLine ? `:${p.startLine}${p.endLine ? '-' + p.endLine : ''}` : '';
        pieces.push(`[Linked File: ${p.absPath || p.path || p.label}${range} — open with your tools if needed]`);
      } else if (p.kind === 'file' && p.text) {
        const range = p.startLine ? `:${p.startLine}${p.endLine ? '-' + p.endLine : ''}` : '';
        pieces.push(`[Attached File: ${p.path || p.label || 'file'}${range}]\n${p.text}`);
      } else if (p.kind === 'note' && p.text) {
        pieces.push(`[Attached Note: ${p.label || 'Note'}]\n${p.text}`);
      } else if (p.kind === 'context-bundle' && p.text) {
        pieces.push(`[Attached Context: ${p.label || 'Context'}]\n${p.text}`);
      } else if (p.kind === 'include-all' && p.text) {
        pieces.push(`[Earlier parallel answers included in context]\n${p.text}`);
      } else if (p.kind === 'pasted' && p.text) {
        pieces.push(`[Pasted text: ${p.label || 'Pasted text'}]\n${p.text}`);
      } else if (p.kind === 'image') {
        const imgPayload = extractImagePartData(p);
        const refKey = `${node.id || 'u'}:${pi}`;
        imageCandidates.push({ refKey, label: p.label || 'picture', payload: imgPayload });
        if (carriedImageRefs && carriedImageRefs.has(refKey)) {
          pieces.push(`[Image attached: ${p.label || 'picture'}]`);
        } else {
          pieces.push(`[Image attached earlier: ${p.label || 'picture'}; not re-sent in text history]`);
        }
      }
    }
    if (node.text && node.text.trim()) pieces.push(node.text.trim());
    return { body: pieces.join('\n\n').trim(), hasMem, didTrimMem, imageCandidates };
  };

  for (let idx = startIdx; idx < nodes.length; idx++) {
    const node = nodes[idx];
    if (!node) continue;
    const blocks = Array.isArray(node.blocks) ? node.blocks : [];

    if (node.kind === 'compact') {
      const summary = String(node.text || '').trim();
      if (summary) {
        const preCompactNodes = idx > 0 ? nodes.slice(0, idx) : [];
        const hasLaterMem = Boolean(extractLatestProjectMemory(nodes.slice(idx + 1)));
        const foundPreMem = (includeProjectMemory && !skipCarriedProjectMemory && !hasLaterMem && preCompactNodes.length)
          ? extractLatestProjectMemory(preCompactNodes)
          : null;
        const preUserMsgs = preCompactNodes.length ? collectUserMessages(preCompactNodes) : [];

        const tailPieces = [];
        if (preUserMsgs.length) {
          const userRes = formatEarlierUserMessages(preUserMsgs, {
            budgetChars: effectiveUserMsgCap,
            format: 'handoff',
          });
          if (userRes.text) {
            tailPieces.push(userRes.text);
            carriedUserMessagesCount = userRes.includedCount;
            totalEarlierUserMessagesCount = userRes.totalCount;
            omittedEarlierUserMessagesCount = userRes.omittedCount;
            if (userRes.trimmed) trimmedEarlierUserMessages = true;
          }
        }
        tailPieces.push(`[Compacted summary of earlier conversation]\n${summary}`);
        const compactTailText = tailPieces.join('\n\n');

        let carriedMemPart = null;
        let compactTurnText = compactTailText;
        if (foundPreMem && foundPreMem.part && foundPreMem.part.text) {
          carriedMemPart = foundPreMem.part;
          const fitted = carriedMemPart.text.length > effectiveMemCap
            ? fitProjectMemoryPart(carriedMemPart, effectiveMemCap)
            : carriedMemPart;
          if (fitted !== carriedMemPart && fitted.text.length < carriedMemPart.text.length) {
            trimmedProjectMemory = true;
          }
          if (fitted && fitted.text) {
            carriedProjectMemoryAcrossCompact = true;
            compactTurnText = `[Attached Project Memory: ${fitted.label || 'Project'}]\n${fitted.text}\n\n${compactTailText}`;
          }
        }

        rawTurns.push({
          role: 'user',
          text: compactTurnText,
          nodeId: node.id,
          _nodeIndex: idx,
          _hasMem: Boolean(carriedMemPart),
          _carriedMemPart: carriedMemPart,
          _compactTailText: compactTailText,
        });
        rawTurns.push({
          role: 'assistant',
          text: 'Understood — I have the summary of everything up to this point and am ready to continue.',
          nodeId: node.id,
          _nodeIndex: idx,
        });
      }
      continue;
    }

    if (node.kind === 'user') {
      const { body, hasMem, didTrimMem, imageCandidates } = formatUserPieces(node, effectiveMemCap);
      if (didTrimMem) trimmedProjectMemory = true;
      if (body) rawTurns.push({ role: 'user', text: body, nodeId: node.id, _nodeIndex: idx, _userNodes: [node], _hasMem: hasMem, _imageCandidates: imageCandidates });
    } else if (node.kind === 'assistant' || node.kind === 'merge') {
      const who = labelForNode(node);
      const agId = node.agent_id || node.agentId;
      if (agId) sourceAgents.add(agId);
      const detailed = detailedAssistantSet.has(idx);
      const stepLines = [];
      const toolBlocks = [];
      const texts = [];
      for (const b of blocks) {
        if (!b || typeof b !== 'object') continue;
        if (b.kind === 'thinking' && (b.text || '').trim()) {
          omittedThinkingCount++;
        } else if (b.kind === 'tool') {
          stepLines.push(summarizeToolBlock(b, { detailed }));
          if (toolBlocks.length < MAX_STEPS_PER_TURN) {
            toolBlocks.push({
              callId: b.callId || null,
              name: String(b.name || 'tool'),
              args: (b.args && typeof b.args === 'object') ? b.args : {},
              output: String(b.output || ''),
              isError: Boolean(b.isError),
              diff: typeof b.diff === 'string' && b.diff ? b.diff : null,
              summary: b.summary || '',
              detailed,
            });
          }
          carriedToolSteps++;
        } else if (b.kind === 'steer') {
          const steerTxt = extractHumanMessageText(b.text, b.parts);
          if (steerTxt) texts.push(`[Mid-turn user steer]: ${steerTxt}`);
        } else if (b.kind === 'text' && (b.text || '').trim()) {
          texts.push(b.text.trim());
        }
      }
      if (!texts.length && node.text && node.text.trim()) texts.push(node.text.trim());
      const answerParts = [];
      if (texts.length) answerParts.push(texts.join('\n\n'));
      const errTxt = node.errorText || node.error_text || '';
      if (node.status === 'cancelled') answerParts.push('(Stopped early by the user.)');
      else if (node.status === 'failed' && errTxt) answerParts.push(`(Failed: ${oneLine(errTxt, 200)})`);
      const answerText = answerParts.join('\n\n').trim();
      const bodyParts = [];
      if (stepLines.length) {
        const shown = stepLines.slice(0, MAX_STEPS_PER_TURN);
        const extra = stepLines.length > shown.length ? `\n- … and ${stepLines.length - shown.length} more steps` : '';
        bodyParts.push(`(Work already performed earlier by ${who} — historical record only, do not re-run:\n${shown.map(s => '- ' + s).join('\n')}${extra})`);
      }
      if (answerText) bodyParts.push(answerText);
      const body = bodyParts.join('\n\n').trim();
      if (body) {
        rawTurns.push({
          role: 'assistant',
          text: `[Answer by ${who}]\n${body}`,
          ...(answerText ? { answerText } : {}),
          ...(toolBlocks.length ? { toolBlocks } : {}),
          who,
          nodeId: node.id,
          _nodeIndex: idx,
        });
      }
    }
  }

  // Ensure starts with user and merges consecutive same-role turns cleanly.
  while (rawTurns.length && rawTurns[0].role !== 'user') rawTurns.shift();
  const merged = [];
  for (const t of rawTurns) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === t.role) {
      prev.text += '\n\n' + t.text;
      if (t.answerText) prev.answerText = prev.answerText ? `${prev.answerText}\n\n${t.answerText}` : t.answerText;
      if (t.toolBlocks && t.toolBlocks.length) prev.toolBlocks = [...(prev.toolBlocks || []), ...t.toolBlocks];
      if (t._userNodes) prev._userNodes = [...(prev._userNodes || []), ...t._userNodes];
      if (t._imageCandidates && t._imageCandidates.length) prev._imageCandidates = [...(prev._imageCandidates || []), ...t._imageCandidates];
      if (t._hasMem) prev._hasMem = true;
      if (t._carriedMemPart && !prev._carriedMemPart) {
        prev._carriedMemPart = t._carriedMemPart;
        prev._compactTailText = t._compactTailText;
      }
    } else {
      merged.push({ ...t });
    }
  }

  // Enforce character budget keeping the most recent whole turns.
  // If the next oldest user turn overflows solely because of its `<project_memory>`
  // payload (either on Turn 1 or carried across a `/compact` node), shrink that
  // project memory cleanly to fit the remaining budget rather than dropping the
  // turn's actual question, earlier user messages, or compact summary wholesale.
  let used = 0;
  let start = merged.length;
  while (start > 0) {
    const cand = merged[start - 1];
    if (used + cand.text.length <= budgetChars) {
      used += cand.text.length;
      start--;
      continue;
    }
    if (cand.role === 'user' && cand._carriedMemPart && cand._compactTailText) {
      const rem = budgetChars - used;
      const tailLen = cand._compactTailText.length;
      const availForMem = rem - tailLen - 128;
      if (availForMem >= 2048) {
        const memLimit = Math.min(effectiveMemCap, availForMem);
        const fitted = fitProjectMemoryPart(cand._carriedMemPart, memLimit);
        const rebuiltText = fitted && fitted.text
          ? `[Attached Project Memory: ${fitted.label || 'Project'}]\n${fitted.text}\n\n${cand._compactTailText}`
          : cand._compactTailText;
        if (rebuiltText && used + rebuiltText.length <= budgetChars) {
          merged[start - 1] = { ...cand, text: rebuiltText };
          trimmedProjectMemory = true;
          used += rebuiltText.length;
          start--;
          continue;
        }
      } else if (used + tailLen <= budgetChars) {
        // Not enough room for carried project memory alongside later turns,
        // but keep the compact summary and earlier user messages intact!
        merged[start - 1] = { ...cand, text: cand._compactTailText, _hasMem: false, _carriedMemPart: null };
        carriedProjectMemoryAcrossCompact = false;
        trimmedProjectMemory = true;
        used += tailLen;
        start--;
        continue;
      }
    }
    if (cand.role === 'user' && cand._hasMem && Array.isArray(cand._userNodes)) {
      const rem = budgetChars - used;
      const totalMemChars = cand._userNodes.reduce((sum, uNode) =>
        sum + (uNode.parts || []).filter(p => p && p.kind === 'project-memory' && p.text).reduce((s, p) => s + p.text.length, 0),
      0);
      const nonMemChars = Math.max(0, cand.text.length - totalMemChars);
      const availForMem = rem - nonMemChars - 128;
      if (availForMem >= MIN_MEMORY_BUDGET_CHARS) {
        const memLimit = Math.min(effectiveMemCap, availForMem);
        const rebuiltText = cand._userNodes
          .map(uNode => formatUserPieces(uNode, memLimit).body)
          .filter(Boolean)
          .join('\n\n');
        if (rebuiltText && used + rebuiltText.length <= budgetChars) {
          merged[start - 1] = { ...cand, text: rebuiltText };
          trimmedProjectMemory = true;
          used += rebuiltText.length;
          start--;
          continue;
        }
      }
    }
    break;
  }
  while (start < merged.length && merged[start].role !== 'user') start++;
  const keptMeta = merged.slice(start);

  // Select historical images across kept turns newest-first within budget,
  // and track omitted images honestly (never silently dropping images).
  const carriedImageRefs = new Set();
  const carriedImagesByTurnIdx = new Map();
  let imageBytesUsed = 0;
  for (let ti = keptMeta.length - 1; ti >= 0; ti--) {
    const cands = keptMeta[ti] && Array.isArray(keptMeta[ti]._imageCandidates) ? keptMeta[ti]._imageCandidates : [];
    for (let ci = cands.length - 1; ci >= 0; ci--) {
      const cand = cands[ci];
      const payload = cand && cand.payload;
      const bytes = payload && payload.data ? payload.data.length : 0;
      if (
        targetSupportsImages
        && payload
        && bytes > 0
        && carriedImageCount < MAX_HANDOFF_IMAGES
        && (imageBytesUsed + bytes <= MAX_HANDOFF_IMAGE_BYTES)
      ) {
        carriedImageRefs.add(cand.refKey);
        carriedImageCount++;
        imageBytesUsed += bytes;
        const arr = carriedImagesByTurnIdx.get(ti) || [];
        arr.unshift(payload);
        carriedImagesByTurnIdx.set(ti, arr);
      } else {
        omittedImageCount++;
      }
    }
  }
  if (carriedImageRefs.size > 0) {
    for (let ti = 0; ti < keptMeta.length; ti++) {
      const imgs = carriedImagesByTurnIdx.get(ti);
      if (!imgs || !imgs.length) continue;
      // Replace the "not re-sent in text history" placeholder for carried images
      let updatedText = keptMeta[ti].text;
      for (const img of imgs) {
        const lbl = img.label || 'picture';
        updatedText = updatedText.replace(
          `[Image attached earlier: ${lbl}; not re-sent in text history]`,
          `[Image attached: ${lbl}]`
        );
      }
      keptMeta[ti] = { ...keptMeta[ti], text: updatedText, images: imgs };
    }
  }

  const kept = keptMeta.map(({ _userNodes, _hasMem, _carriedMemPart, _compactTailText, _nodeIndex, _imageCandidates, ...rest }) => rest);
  const droppedTurns = merged.slice(0, start).filter(t => t.role === 'user').length;
  if (droppedTurns > 0 && kept.length) {
    const firstKeptNodeIdx = keptMeta[0] && Number.isInteger(keptMeta[0]._nodeIndex) ? keptMeta[0]._nodeIndex : 0;
    const droppedNodes = firstKeptNodeIdx > 0 ? nodes.slice(0, firstKeptNodeIdx) : [];
    const keptAlreadyHasMem = keptMeta.some(t => t._hasMem);
    const prefixParts = [];
    let rem = Math.max(0, budgetChars - used - 160);

    if (includeProjectMemory && !skipCarriedProjectMemory && !keptAlreadyHasMem && droppedNodes.length && rem >= 2048) {
      const droppedMem = extractLatestProjectMemory(droppedNodes);
      if (droppedMem && droppedMem.part && droppedMem.part.text) {
        const memCap = Math.min(effectiveMemCap, Math.floor(rem * 0.65));
        if (memCap >= 2048) {
          const fitted = droppedMem.part.text.length > memCap
            ? fitProjectMemoryPart(droppedMem.part, memCap)
            : droppedMem.part;
          if (fitted && fitted.text) {
            const memChunk = `[Attached Project Memory: ${fitted.label || 'Project'}]\n${fitted.text}`;
            if (memChunk.length <= rem) {
              prefixParts.push(memChunk);
              rem -= memChunk.length + 2;
              carriedProjectMemoryAcrossCompact = true;
              if (fitted.text.length < droppedMem.part.text.length) trimmedProjectMemory = true;
            }
          }
        }
      }
    }

    if (droppedNodes.length && rem >= 300) {
      const droppedUsers = collectUserMessages(droppedNodes);
      if (droppedUsers.length) {
        const uRes = formatEarlierUserMessages(droppedUsers, {
          budgetChars: Math.min(effectiveUserMsgCap, rem),
          format: 'handoff',
        });
        if (uRes.text && uRes.text.length <= rem) {
          prefixParts.push(uRes.text);
          rem -= uRes.text.length + 2;
          carriedUserMessagesCount = Math.max(carriedUserMessagesCount, uRes.includedCount);
          totalEarlierUserMessagesCount = Math.max(totalEarlierUserMessagesCount, uRes.totalCount);
          if (uRes.omittedCount > 0) omittedEarlierUserMessagesCount = Math.max(omittedEarlierUserMessagesCount, uRes.omittedCount);
          if (uRes.trimmed) trimmedEarlierUserMessages = true;
        }
      }
    }

    prefixParts.push(`(${droppedTurns} earlier user turn${droppedTurns === 1 ? '' : 's'} omitted to fit history budget.)`);
    const prepended = prefixParts.join('\n\n');
    used += prepended.length + 2;
    kept[0] = {
      ...kept[0],
      text: `${prepended}\n\n${kept[0].text}`,
    };
  }
  if (kept.length && kept[kept.length - 1].role === 'user') {
    kept.push({ role: 'assistant', text: '(No reply recorded for this message.)' });
  }

  const keptUserTurns = kept.filter(t => t.role === 'user').length;
  const omissions = [];
  const omittedItems = [];
  const trimmedNotes = [];
  if (omittedThinkingCount > 0) {
    const s = `${omittedThinkingCount} private reasoning block${omittedThinkingCount === 1 ? '' : 's'}`;
    omissions.push(s);
    omittedItems.push(s);
  }
  if (omittedImageCount > 0) {
    const s = `${omittedImageCount} earlier image${omittedImageCount === 1 ? '' : 's'}`;
    omissions.push(s);
    omittedItems.push(s);
  }
  if (trimmedProjectMemory) {
    const s = 'project memory trimmed to fit handoff budget';
    omissions.push(s);
    trimmedNotes.push(s);
  }
  if (omittedEarlierUserMessagesCount > 0) {
    const s = `${omittedEarlierUserMessagesCount} earlier user message${omittedEarlierUserMessagesCount === 1 ? '' : 's'} (budget)`;
    omissions.push(s);
    omittedItems.push(s);
  } else if (trimmedEarlierUserMessages) {
    const s = 'long user message excerpted (budget)';
    omissions.push(s);
    trimmedNotes.push(s);
  }
  if (droppedTurns > 0) {
    const s = `${droppedTurns} oldest turn${droppedTurns === 1 ? '' : 's'} (history budget)`;
    omissions.push(s);
    omittedItems.push(s);
  }
  const summaryNotes = [];
  if (omittedItems.length) summaryNotes.push(`${omittedItems.join(', ')} omitted`);
  if (trimmedNotes.length) summaryNotes.push(...trimmedNotes);

  const rawPreview = kept.length
    ? kept.map(t => `${t.role === 'user' ? '### User' : '### Earlier Answer'}\n${t.text}`).join('\n\n')
    : '';
  const previewText = rawPreview.length > PREVIEW_MAX_CHARS
    ? `${rawPreview.slice(0, PREVIEW_MAX_CHARS).trimEnd()}\n\n… (handoff preview truncated; total carried context was ${rawPreview.length.toLocaleString()} chars)`
    : rawPreview;

  const carriedExtras = [];
  if (carriedProjectMemoryAcrossCompact) carriedExtras.push('project memory');
  if (carriedUserMessagesCount > 0) carriedExtras.push(`${carriedUserMessagesCount} earlier user message${carriedUserMessagesCount === 1 ? '' : 's'}`);
  if (carriedImageCount > 0) carriedExtras.push(`${carriedImageCount} image${carriedImageCount === 1 ? '' : 's'}`);
  const extrasText = carriedExtras.length ? ` with ${carriedExtras.join(' & ')}` : '';

  const receipt = {
    carriedTurns: keptUserTurns,
    carriedToolSteps,
    carriedChars: used,
    ...(carriedImageCount > 0 ? { carriedImages: carriedImageCount } : {}),
    sourceAgents: [...sourceAgents],
    omissions,
    ...(carriedProjectMemoryAcrossCompact ? { carriedProjectMemory: true } : {}),
    ...(carriedUserMessagesCount > 0 ? { carriedUserMessages: carriedUserMessagesCount, totalUserMessages: totalEarlierUserMessagesCount } : {}),
    summary: keptUserTurns > 0
      ? `Caught up ${targetAgentName} on ${keptUserTurns} earlier turn${keptUserTurns === 1 ? '' : 's'}${extrasText}${summaryNotes.length ? ` (${summaryNotes.join('; ')})` : ''}.`
      : null,
    ...(previewText ? { preview: previewText } : {}),
  };

  return { turns: kept, receipt };
}

// Render historical turns as a clearly delimited prompt prefix for agents
// that do not have a native session import API (e.g. Antigravity, Muse).
function renderPromptWithHistory(turns, currentUserText, targetAgentName = 'AI') {
  if (!turns || !turns.length) return String(currentUserText || '');
  const lines = [
    '<!-- chattering-v2-history -->',
    `Earlier conversation history from Chattering (carried over as read-only context for ${targetAgentName}; earlier tool actions were already executed and must not be re-run unless asked):`,
    '',
  ];
  for (const t of turns) {
    lines.push(t.role === 'user' ? '### User' : '### Earlier Answer');
    lines.push(t.text);
    lines.push('');
  }
  lines.push('<!-- /chattering-v2-history -->');
  lines.push('');
  lines.push('Now answer the user\'s new message below normally as yourself (without adding an "[Answer by …]" prefix):');
  lines.push('');
  lines.push(String(currentUserText || ''));
  return lines.join('\n');
}

// Build Pi native JSONL lines so Pi can resume a caught-up session natively.
function buildPiImportLines({ sessionId, cwd, turns, targetAgentName = 'Pi', now = new Date() }) {
  const ts = now.toISOString();
  const id = () => crypto.randomBytes(4).toString('hex');
  const out = [{ type: 'session', version: 3, id: sessionId, timestamp: ts, cwd }];
  let parent = null;
  const add = entry => {
    const eid = id();
    out.push({ ...entry, id: eid, parentId: parent, timestamp: ts });
    parent = eid;
  };
  const zeroUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  for (const t of turns) {
    let message;
    if (t.role === 'user') {
      const content = [{ type: 'text', text: t.text }];
      for (const img of Array.isArray(t.images) ? t.images : []) {
        if (img && img.data) {
          content.push({ type: 'image', data: String(img.data), mimeType: img.mimeType || 'image/png' });
        }
      }
      message = { role: 'user', content, timestamp: now.getTime() };
    } else {
      message = { role: 'assistant', content: [{ type: 'text', text: t.text }], api: 'chattering-v2-handoff', provider: 'chattering', model: 'carried-over', usage: zeroUsage, stopReason: 'stop', timestamp: now.getTime() };
    }
    add({ type: 'message', message, chatteringCarried: true });
  }
  if (turns.length) {
    add({
      type: 'custom_message',
      customType: 'chattering-handoff',
      content: `(From Chattering: the messages above are earlier turns carried into ${targetAgentName}. Reply normally as yourself.)`,
      display: false,
      chatteringCarried: true,
    });
  }
  return out;
}

// Render attached user context parts into discrete labelled XML blocks + user body.
// Shared single source of truth used by both flat prompt rendering and multi-part wire hydration.
function renderUserPartsAsBlocks(text, parts = []) {
  const trimmedText = String(text || '').trim();
  const pastedParts = (parts || []).filter(p => p && p.kind === 'pasted' && p.text);
  // If the user pasted a single large prompt and sent it with no extra text,
  // deliver it directly as the prompt body rather than wrapping it in XML tags.
  const unwrapSinglePaste = !trimmedText && pastedParts.length === 1;
  const blocks = [];
  for (const p of parts || []) {
    if (!p || typeof p !== 'object') continue;
    if (p.kind === 'project-memory' && p.text) {
      const label = String(p.label || 'Project Memory').replace(/"/g, '');
      blocks.push({
        kind: 'project-memory',
        label,
        text: `<project_memory label="${label}">\n${p.text}\n</project_memory>`,
      });
    } else if (p.kind === 'earlier-user-messages' && p.text) {
      blocks.push({
        kind: 'earlier-user-messages',
        label: p.label || 'Earlier user messages',
        text: String(p.text),
      });
    } else if (p.kind === 'file' && p.mode === 'link' && (p.path || p.absPath || p.label)) {
      const range = p.startLine ? ` lines="${p.startLine}-${p.endLine || p.startLine}"` : '';
      const target = String(p.absPath || p.path || p.label || 'file').replace(/"/g, '');
      const reason = p.linkReason ? String(p.linkReason) : 'Linked file (not inlined).';
      blocks.push({
        kind: 'file',
        label: p.path || p.label || target,
        path: target,
        mode: 'link',
        text: `<attached_file path="${target}"${range} mode="link">\n${reason} Read ${target} with your file tools if you need its contents.\n</attached_file>`,
      });
    } else if (p.kind === 'file' && p.text) {
      const range = p.startLine ? ` lines="${p.startLine}-${p.endLine || p.startLine}"` : '';
      const target = String(p.path || p.label || 'file').replace(/"/g, '');
      blocks.push({
        kind: 'file',
        label: target,
        path: target,
        text: `<attached_file path="${target}"${range}>\n${p.text}\n</attached_file>`,
      });
    } else if (p.kind === 'note' && p.text) {
      const label = String(p.label || 'Note').replace(/"/g, '');
      blocks.push({
        kind: 'note',
        label,
        text: `<attached_note label="${label}">\n${p.text}\n</attached_note>`,
      });
    } else if (p.kind === 'context-bundle' && p.text) {
      const label = String(p.label || 'Context').replace(/"/g, '');
      blocks.push({
        kind: 'context-bundle',
        label,
        text: `<attached_context label="${label}">\n${p.text}\n</attached_context>`,
      });
    } else if (p.kind === 'include-all' && p.text) {
      blocks.push({
        kind: 'include-all',
        label: 'Parallel answers',
        text: `<parallel_answers_context>\n${p.text}\n</parallel_answers_context>`,
      });
    } else if (p.kind === 'pasted' && p.text && !unwrapSinglePaste) {
      const label = String(p.label || 'Pasted text').replace(/"/g, '');
      blocks.push({
        kind: 'pasted',
        label,
        text: `<pasted_text label="${label}">\n${p.text}\n</pasted_text>`,
      });
    }
  }
  const body = unwrapSinglePaste ? String(pastedParts[0].text) : String(text || '');
  return { blocks, body };
}

// Format a user message with attached context parts (project memory, files, notes, pasted text, include-all).
function renderUserPartsIntoPrompt(text, parts = []) {
  const { blocks, body } = renderUserPartsAsBlocks(text, parts);
  if (!blocks.length) return body;
  const joined = blocks.map(b => b.text).join('\n\n');
  return body ? (joined + '\n\n' + body) : joined;
}

module.exports = {
  DEFAULT_BUDGET_CHARS,
  DEFAULT_USER_MESSAGES_BUDGET_CHARS,
  MIN_USER_MESSAGES_BUDGET_CHARS,
  MAX_USER_MESSAGES_BUDGET_CHARS,
  handoffBudgetForContextWindow,
  userMessagesBudgetForContextWindow,
  stripInjectedContextWrappers,
  splitLeadingInjectedContext,
  extractLatestProjectMemory,
  collectUserMessages,
  formatEarlierUserMessages,
  nodeHasNativeCompaction,
  findPendingNativeCompaction,
  buildCompactionCarryOver,
  buildHandoffContext,
  renderPromptWithHistory,
  buildPiImportLines,
  renderUserPartsAsBlocks,
  renderUserPartsIntoPrompt,
  summarizeToolBlock,
  extractImagePartData,
};
