'use strict';
// Chattering v2 — Step Ribbon Narration Engine (Two-Pass Full-Context Story & AI Checkup).
//
// Zero direct `fs` or `child_process` calls (design/106 / disk-ratchet clean):
// all conversation data comes from MasterNotebook (SQLite) and all model calls
// go through Chattering's FunctAI runner (`step_ribbon_live` and `step_ribbon_story`).

const crypto = require('node:crypto');
const path = require('node:path');

const PROMPT_VERSION = 'sr-v9.1';

const SHELL_TOOL_NAMES = new Set([
  'bash', 'run_command', 'shell', 'exec_command', 'shell_command', 'local_shell',
  'run_shell_command', 'command_execution', 'command', 'execute_command',
  'terminal', 'execute_shell', 'run_shell', 'cmd',
]);

const EDIT_TOOL_NAMES = new Set([
  'edit', 'write', 'edit_file', 'write_file', 'write_to_file',
  'replace_file_content', 'multi_replace_file_content', 'apply_patch',
  'str_replace', 'str_replace_editor', 'notebookedit', 'create_file',
  'patch_file', 'patch', 'file_change', 'replace', 'replace_in_file',
  'insert_text', 'delete_file', 'rename_file', 'update_file',
]);

const READ_TOOL_NAMES = new Set([
  'read', 'read_file', 'view_file', 'view_file_outline', 'view_code_item',
  'grep', 'grep_search', 'ripgrep', 'rg', 'find', 'find_by_name', 'glob',
  'list_dir', 'ls', 'search', 'web_search', 'search_web', 'read_url_content',
  'records_search', 'records_show', 'goal_get', 'delegate_status',
  'delegate_read', 'list_resources', 'read_resource', 'search_files',
  'get_file', 'read_notebook', 'open_file', 'view_content_chunk',
]);

const DELIVER_TOOL_NAMES = new Set([
  'artifact', 'show', 'ink_draw', 'ink_apply', 'ink_preview',
  'delegate', 'delegate_send', 'goal_complete', 'goal_progress',
  'cg_submit_artifact', 'notify_user', 'task_boundary', 'ask_question',
]);

function normalizeToolName(name) {
  let n = String(name || '').trim().toLowerCase();
  if (n.startsWith('default_api:')) n = n.slice('default_api:'.length);
  if (n.startsWith('mcp_chattering_')) n = n.slice('mcp_chattering_'.length);
  return n;
}

function classifyToolCategory(toolName, args) {
  const n = normalizeToolName(toolName);
  if (SHELL_TOOL_NAMES.has(n)) return 'run';
  if (EDIT_TOOL_NAMES.has(n)) return 'edit';
  if (READ_TOOL_NAMES.has(n)) return 'read';
  if (DELIVER_TOOL_NAMES.has(n)) return 'deliver';
  if (n === 'call_mcp_tool' && args && typeof args === 'object') {
    const inner = normalizeToolName(args.ToolName || args.toolName || args.tool || '');
    if (DELIVER_TOOL_NAMES.has(inner)) return 'deliver';
    if (READ_TOOL_NAMES.has(inner)) return 'read';
    if (EDIT_TOOL_NAMES.has(inner)) return 'edit';
  }
  if (/^(read|view|get|list|search|find|grep|glob|inspect|lookup)_/.test(n)) return 'read';
  if (/(edit|write|patch|replace|create_file|update_file)/.test(n)) return 'edit';
  if (/(shell|bash|exec|run_|command|terminal)/.test(n)) return 'run';
  return 'run';
}

function relPath(filePath, cwd) {
  const raw = String(filePath || '').trim();
  if (!raw) return '';
  const base = String(cwd || '').trim();
  if (base && raw.startsWith(base)) {
    let rel = raw.slice(base.length);
    if (rel.startsWith('/') || rel.startsWith('\\')) rel = rel.slice(1);
    return rel || path.basename(raw);
  }
  return raw;
}

function extractFilePath(args, block) {
  const a = args && typeof args === 'object' ? args : {};
  const direct = a.path || a.Path || a.file_path || a.filePath || a.TargetFile || a.AbsolutePath
    || a.SearchPath || a.DirectoryPath || a.filename || a.file || a.target || '';
  if (direct && typeof direct === 'string') return direct.trim();
  if (Array.isArray(a.changes) && a.changes.length && a.changes[0] && a.changes[0].path) {
    return String(a.changes[0].path).trim();
  }
  if (block && typeof block.diff === 'string') {
    const m = block.diff.match(/^\+\+\+\s+(?:b\/)?(.+)$/m);
    if (m && m[1] && m[1].trim() !== '/dev/null') return m[1].trim();
  }
  return '';
}

function extractShellCmd(args, block) {
  const a = args && typeof args === 'object' ? args : {};
  const c = a.command || a.CommandLine || a.cmd || a.script || a.shell_command || '';
  if (typeof c === 'string' && c.trim()) return c.trim();
  if (Array.isArray(c)) return c.map(String).join(' ').trim();
  if (block && typeof block.summary === 'string' && block.summary.trim()) {
    return block.summary.trim().replace(/^\$\s*/, '');
  }
  return '';
}

function extractTarget(toolName, category, args, block, cwd) {
  const fp = extractFilePath(args, block);
  if (category === 'run') {
    const cmd = extractShellCmd(args, block);
    if (cmd) return cmd.split('\n')[0].trim().slice(0, 120);
  }
  if (fp) {
    const rel = relPath(fp, cwd);
    const a = args && typeof args === 'object' ? args : {};
    if (a.StartLine != null && a.EndLine != null) return `${rel}:${a.StartLine}-${a.EndLine}`;
    if (a.offset != null && a.limit != null) return `${rel}:${a.offset}+${a.limit}`;
    return rel;
  }
  const a = args && typeof args === 'object' ? args : {};
  if (a.Query || a.query || a.pattern) return String(a.Query || a.query || a.pattern).slice(0, 100);
  if (a.ToolName || a.toolName) return String(a.ToolName || a.toolName);
  if (block && block.summary) return String(block.summary).slice(0, 100);
  return String(toolName || 'tool');
}

// Parse diff text into indexed lines `[L0..Ln]` (identical rules on server and client).
// Supports:
//   1. Standard unified diff (`@@ -a,b +c,d @@`)
//   2. Pi line-numbered diff (`+123 code`, `-45 code`, ` 120 code`, `...`)
//   3. Fallback synthesis from `oldText`/`newText` or `write_file` `content`.
function parseDiffLinesFromBlock(block, maxLines = 220) {
  const args = block && block.args && typeof block.args === 'object' ? block.args : {};
  let rawDiff = typeof block?.diff === 'string' ? block.diff : '';
  if (!rawDiff && Array.isArray(args.changes) && args.changes.length) {
    rawDiff = args.changes
      .map(c => (c && (c.diff || c.patch)) ? String(c.diff || c.patch) : '')
      .filter(Boolean)
      .join('\n');
  }
  const lines = [];

  if (rawDiff && rawDiff.trim()) {
    const src = rawDiff.replace(/\r\n/g, '\n').split('\n');
    const isUnified = src.some(l => /^@@\s+-\d+/.test(l));
    if (isUnified) {
      let oldLn = 0;
      let newLn = 0;
      for (const raw of src) {
        if (lines.length >= maxLines) break;
        if (/^(diff --git|index |--- |\+\+\+ |\\ No newline)/.test(raw)) continue;
        const hunk = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/.exec(raw);
        if (hunk) {
          oldLn = parseInt(hunk[1], 10);
          newLn = parseInt(hunk[2], 10);
          if (lines.length > 0) {
            lines.push({ idx: lines.length, type: 'gap', oldLine: null, newLine: null, text: '···' });
          }
          continue;
        }
        if (raw.startsWith('+')) {
          lines.push({ idx: lines.length, type: 'add', oldLine: null, newLine: newLn++, text: raw.slice(1) });
        } else if (raw.startsWith('-')) {
          lines.push({ idx: lines.length, type: 'del', oldLine: oldLn++, newLine: null, text: raw.slice(1) });
        } else if (raw.startsWith(' ')) {
          lines.push({ idx: lines.length, type: 'ctx', oldLine: oldLn++, newLine: newLn++, text: raw.slice(1) });
        }
      }
    } else {
      // Pi numbered diff format: `+123  text`, `-123  text`, ` 123  text`, `...`
      for (const raw of src) {
        if (lines.length >= maxLines) break;
        if (/^\s*\.{3,}\s*$/.test(raw)) {
          lines.push({ idx: lines.length, type: 'gap', oldLine: null, newLine: null, text: '···' });
          continue;
        }
        const m = /^([+\- ])\s*(\d+)\s?(.*)$/.exec(raw);
        if (m) {
          const sign = m[1];
          const num = parseInt(m[2], 10);
          const text = m[3] || '';
          if (sign === '+') lines.push({ idx: lines.length, type: 'add', oldLine: null, newLine: num, text });
          else if (sign === '-') lines.push({ idx: lines.length, type: 'del', oldLine: num, newLine: null, text });
          else lines.push({ idx: lines.length, type: 'ctx', oldLine: num, newLine: num, text });
        } else if (raw.startsWith('+') && !raw.startsWith('+++')) {
          lines.push({ idx: lines.length, type: 'add', oldLine: null, newLine: null, text: raw.slice(1) });
        } else if (raw.startsWith('-') && !raw.startsWith('---')) {
          lines.push({ idx: lines.length, type: 'del', oldLine: null, newLine: null, text: raw.slice(1) });
        }
      }
    }
  }

  // Fallback 1: edit_file / edit / replace_file_content old/new strings
  if (!lines.length) {
    const oldStr = args.oldText ?? args.old_text ?? args.old_string ?? args.Target ?? args.TargetContent ?? null;
    const newStr = args.newText ?? args.new_text ?? args.new_string ?? args.Replacement ?? args.ReplacementContent ?? null;
    if (typeof oldStr === 'string' || typeof newStr === 'string') {
      const oldArr = typeof oldStr === 'string' && oldStr.length ? oldStr.replace(/\r\n/g, '\n').split('\n') : [];
      const newArr = typeof newStr === 'string' && newStr.length ? newStr.replace(/\r\n/g, '\n').split('\n') : [];
      let pref = 0;
      while (pref < oldArr.length && pref < newArr.length && oldArr[pref] === newArr[pref]) pref++;
      let suff = 0;
      while (
        suff < (oldArr.length - pref)
        && suff < (newArr.length - pref)
        && oldArr[oldArr.length - 1 - suff] === newArr[newArr.length - 1 - suff]
      ) suff++;
      const startLine = Number.isFinite(Number(args.StartLine)) ? Math.max(1, Number(args.StartLine)) : 1;
      const ctxBefore = Math.max(0, pref - 2);
      for (let i = ctxBefore; i < pref && lines.length < maxLines; i++) {
        lines.push({ idx: lines.length, type: 'ctx', oldLine: startLine + i, newLine: startLine + i, text: oldArr[i] });
      }
      for (let i = pref; i < oldArr.length - suff && lines.length < maxLines; i++) {
        lines.push({ idx: lines.length, type: 'del', oldLine: startLine + i, newLine: null, text: oldArr[i] });
      }
      for (let i = pref; i < newArr.length - suff && lines.length < maxLines; i++) {
        lines.push({ idx: lines.length, type: 'add', oldLine: null, newLine: startLine + i, text: newArr[i] });
      }
      const ctxAfterEnd = Math.min(suff, 2);
      for (let i = 0; i < ctxAfterEnd && lines.length < maxLines; i++) {
        const oi = oldArr.length - suff + i;
        const ni = newArr.length - suff + i;
        lines.push({ idx: lines.length, type: 'ctx', oldLine: startLine + oi, newLine: startLine + ni, text: newArr[ni] });
      }
    }
  }

  // Fallback 2: write_file / write full content
  if (!lines.length) {
    const content = args.content ?? args.Content ?? args.CodeContent ?? null;
    if (typeof content === 'string' && content.length) {
      const arr = content.replace(/\r\n/g, '\n').split('\n');
      if (arr.length > 1 && arr[arr.length - 1] === '') arr.pop();
      for (let i = 0; i < arr.length && lines.length < maxLines; i++) {
        lines.push({ idx: lines.length, type: 'add', oldLine: null, newLine: i + 1, text: arr[i] });
      }
    }
  }

  let add = 0;
  let del = 0;
  for (const l of lines) {
    if (l.type === 'add') add++;
    else if (l.type === 'del') del++;
  }
  return { diffLines: lines, diffStats: { add, del } };
}

function collectTurnAssistantChain(notebook, terminalNode) {
  if (!terminalNode) return [];
  const chain = [terminalNode];
  const seen = new Set([terminalNode.id]);
  let cur = terminalNode;
  while (cur && cur.parentId) {
    if (seen.has(cur.parentId)) break;
    const parent = notebook.getNode(cur.parentId);
    if (!parent || parent.kind !== 'assistant') break;
    seen.add(parent.id);
    chain.push(parent);
    cur = parent;
  }
  chain.reverse();
  return chain;
}

function extractTurnTrace(notebook, conv, node, { maxAncestors = 6 } = {}) {
  if (!node) return null;
  const cwd = (conv && conv.cwd) || '';
  const chain = collectTurnAssistantChain(notebook, node);
  const firstAssistant = chain[0] || node;

  // Walk preceding turns before this assistant chain for causal context
  const ancestors = [];
  let curParentId = firstAssistant.parentId;
  const seenAnc = new Set();
  while (curParentId && ancestors.length < maxAncestors + 2 && !seenAnc.has(curParentId)) {
    seenAnc.add(curParentId);
    const anc = notebook.getNode(curParentId);
    if (!anc) break;
    ancestors.push(anc);
    curParentId = anc.parentId;
  }
  ancestors.reverse();

  let userPrompt = '';
  const priorTurns = [];
  if (ancestors.length && ancestors[ancestors.length - 1].kind === 'user') {
    const uNode = ancestors.pop();
    userPrompt = String(uNode.text || '').trim();
  }
  for (const anc of ancestors.slice(-maxAncestors)) {
    if (anc.kind === 'user' || anc.kind === 'assistant' || anc.kind === 'merge') {
      const txt = String(anc.text || '').trim();
      if (txt) priorTurns.push({ kind: anc.kind, text: txt.slice(0, 2200) });
    }
  }

  // Merge blocks across the assistant chain in exact UI order
  const allBlocks = [];
  const answerParts = [];
  for (const n of chain) {
    const nBlocks = Array.isArray(n.blocks) && n.blocks.length
      ? n.blocks
      : (n.text ? [{ kind: 'text', text: n.text }] : []);
    for (const b of nBlocks) {
      if (b && typeof b === 'object') allBlocks.push(b);
    }
    if (n.text && String(n.text).trim()) answerParts.push(String(n.text).trim());
  }

  const steps = [];
  let pendingThinking = [];
  let hadCompaction = false;
  let stepNum = 0;

  for (let idx = 0; idx < allBlocks.length; idx++) {
    const b = allBlocks[idx];
    if (!b) continue;
    if (b.kind === 'compaction') {
      hadCompaction = true;
      continue;
    }
    if (b.kind === 'thinking') {
      const t = String(b.text || '').trim();
      if (t) pendingThinking.push(t);
      continue;
    }
    if (b.kind === 'tool') {
      stepNum++;
      const id = `S${stepNum}`;
      const toolName = String(b.name || 'tool');
      const args = (b.args && typeof b.args === 'object') ? b.args : {};
      const category = classifyToolCategory(toolName, args);
      const absPath = extractFilePath(args, b);
      const filePath = absPath ? relPath(absPath, cwd) : '';
      const target = extractTarget(toolName, category, args, b, cwd);
      const { diffLines, diffStats } = category === 'edit'
        ? parseDiffLinesFromBlock(b)
        : { diffLines: [], diffStats: { add: 0, del: 0 } };
      steps.push({
        id,
        index: stepNum - 1,
        callId: String(b.callId || `${node.id}:tool:${idx}`),
        toolName,
        category,
        done: Boolean(b.done || node.status !== 'running'),
        isError: Boolean(b.isError),
        target,
        filePath,
        absPath,
        args,
        output: typeof b.output === 'string' ? b.output : '',
        diffLines,
        diffStats,
        thinkingBefore: pendingThinking.join('\n\n'),
        hadCompactionBefore: hadCompaction,
      });
      pendingThinking = [];
      hadCompaction = false;
    }
  }

  const trailingThinking = pendingThinking.join('\n\n');
  const finalAnswer = answerParts.join('\n\n');

  // Deterministic fingerprint of the steps + turn status so cached narrations
  // match instantaneously across reloads and invalidate cleanly if new steps arrive.
  const fpHash = crypto.createHash('sha256');
  fpHash.update(`${PROMPT_VERSION}|${node.id}|${node.status}|${steps.length}|${finalAnswer.length}`);
  for (const s of steps) {
    fpHash.update(`|${s.id}:${s.callId}:${s.toolName}:${s.category}:${s.done ? 1 : 0}:${s.isError ? 1 : 0}:${s.target}:${s.diffLines.length}:${s.output.length}`);
  }
  const fingerprint = fpHash.digest('hex').slice(0, 24);

  return {
    nodeId: node.id,
    conversationId: conv ? conv.id : node.conversationId,
    project: (conv && conv.projectId) || '',
    cwd,
    title: (conv && conv.title) || 'Conversation',
    agentId: node.agentId || '',
    modelLabel: node.modelLabel || node.modelId || node.agentId || 'AI',
    status: node.status || 'completed',
    priorTurns,
    userPrompt,
    steps,
    trailingThinking,
    finalAnswer,
    fingerprint,
  };
}

function formatDiffForPrompt(diffLines, maxLines = 110) {
  if (!Array.isArray(diffLines) || !diffLines.length) return '';
  const slice = diffLines.slice(0, maxLines);
  const formatted = slice.map(l => {
    const marker = l.type === 'add' ? '+' : l.type === 'del' ? '-' : l.type === 'gap' ? '…' : ' ';
    const ln = l.newLine != null ? `n${l.newLine}` : l.oldLine != null ? `o${l.oldLine}` : '--';
    return `  [L${l.idx} ${ln}] ${marker} ${String(l.text || '').slice(0, 180)}`;
  }).join('\n');
  if (diffLines.length > maxLines) {
    return `${formatted}\n  … (${diffLines.length - maxLines} more diff lines omitted)`;
  }
  return formatted;
}

function formatStepForPrompt(step, { fullDetail = true } = {}) {
  const lines = [];
  lines.push(`### ${step.id} · ${step.toolName} [cat=${step.category}${step.isError ? ' · ERROR' : ''}] · ${step.target}`);
  if (step.hadCompactionBefore) lines.push('(Context compaction occurred right before this step.)');
  if (step.thinkingBefore) {
    const cap = fullDetail ? 2600 : 900;
    const th = step.thinkingBefore.length > cap ? step.thinkingBefore.slice(0, cap) + '…' : step.thinkingBefore;
    lines.push(`Thinking before ${step.id}:\n${th}`);
  }
  if (step.category === 'edit' && step.diffLines.length) {
    lines.push(`Numbered diff (${step.filePath || step.target}, +${step.diffStats.add}/-${step.diffStats.del}):\n${formatDiffForPrompt(step.diffLines, fullDetail ? 110 : 60)}`);
  } else {
    let argStr = '';
    try { argStr = JSON.stringify(step.args); } catch { argStr = '{}'; }
    lines.push(`Args: ${argStr.slice(0, fullDetail ? 1400 : 600)}`);
  }
  if (step.output) {
    const outCap = step.isError ? 2200 : (fullDetail ? 1300 : 500);
    const out = step.output.length > outCap ? step.output.slice(0, outCap) + '…' : step.output;
    lines.push(`Output (${step.isError ? 'ERROR' : 'ok'}): ${out}`);
  }
  return lines.join('\n');
}

function formatContextHeader(trace) {
  const parts = [
    `Project: ${trace.project || '(loose)'}${trace.cwd ? ` (${trace.cwd})` : ''}`,
    `Conversation title: ${trace.title}`,
    `Agent: ${trace.agentId || 'agent'} (${trace.modelLabel})`,
  ];
  if (trace.priorTurns && trace.priorTurns.length) {
    parts.push('\n## Preceding Conversation Context');
    for (const pt of trace.priorTurns) {
      parts.push(`[${String(pt.kind || '').toUpperCase()}]: ${String(pt.text || '').slice(0, 1800)}`);
    }
  }
  parts.push('\n## Current User Request');
  parts.push(trace.userPrompt ? trace.userPrompt.slice(0, 3500) : '(empty)');
  return parts.join('\n');
}

function sanitizeDiffNotes(notes, diffLen) {
  if (!Array.isArray(notes) || !diffLen) return [];
  const validTags = new Set(['core', 'fix', 'guard', 'test', 'refactor', 'ui', 'style']);
  const out = [];
  for (const n of notes) {
    if (!n || typeof n !== 'object') continue;
    const rawS = parseInt(n.startIdx, 10);
    if (!Number.isFinite(rawS) || rawS < 0 || rawS >= diffLen) continue;
    const s = rawS;
    const rawE = parseInt(n.endIdx ?? s, 10);
    const e = Math.max(s, Math.min(diffLen - 1, Number.isFinite(rawE) ? rawE : s));
    const why = String(n.why || '').trim();
    if (!why) continue;
    out.push({
      startIdx: s,
      endIdx: e,
      tag: validTags.has(n.tag) ? n.tag : 'core',
      why,
    });
  }
  out.sort((a, b) => a.startIdx - b.startIdx || a.endIdx - b.endIdx);
  return out;
}

function sanitizeAiMistake(m, rawById) {
  if (!m || typeof m !== 'object') return null;
  const what = String(m.whatTheAiDid || m.whatWentWrong || '').trim();
  const prev = String(m.howToPrevent || m.whyItHappened || '').trim();
  const label = String(m.label || 'AI misstep').trim().slice(0, 44);
  if (!what && !prev) return null;
  const rec = m.recoveredBy ? String(m.recoveredBy).trim() : '';
  return {
    label: label || 'AI misstep',
    whatTheAiDid: what,
    howToPrevent: prev,
    recoveredBy: rec && rawById.has(rec) ? rec : null,
  };
}

function hasSummarizedStepEntry(entry, raw) {
  if (!entry || typeof entry !== 'object' || entry.summarized === false) return false;
  const why = String(entry.why || '').trim();
  if (why) return true;
  const hl = String(entry.headline || '').trim();
  return Boolean(hl && (!raw || hl !== String(raw.target || '').trim()));
}

function validateAndRepairPass1(rawSteps, prevPass1Steps, p1Out) {
  const prevById = new Map((Array.isArray(prevPass1Steps) ? prevPass1Steps : []).map(s => [s.id, s]));
  const gotById = new Map((Array.isArray(p1Out?.steps) ? p1Out.steps : []).filter(x => x && x.id).map(x => [x.id, x]));
  const validCat = new Set(['read', 'edit', 'run', 'deliver']);

  const steps = rawSteps.map(raw => {
    const got = gotById.get(raw.id);
    const prev = prevById.get(raw.id);
    const hasGot = Boolean(got && (String(got.headline || '').trim() || String(got.why || '').trim()));
    if (!hasGot && hasSummarizedStepEntry(prev, raw)) return prev;
    const src = hasGot ? got : {};
    // Ground truth: shell tools are ALWAYS 'run', never 'read'.
    const category = raw.category === 'run'
      ? 'run'
      : (validCat.has(src.category) ? src.category : raw.category);
    const isAiMistake = Boolean(src.isAiMistake);
    const runFailed = category === 'run' && Boolean(src.runFailed || raw.isError);
    return {
      id: raw.id,
      callId: raw.callId,
      headline: String(src.headline || raw.target).trim(),
      why: String(src.why || '').trim(),
      category,
      runFailed,
      isAiMistake,
      aiMistakeNote: isAiMistake ? String(src.aiMistakeNote || '').trim() : '',
      diffNotes: sanitizeDiffNotes(src.diffNotes, raw.diffLines.length),
      summarized: hasGot,
    };
  });

  return {
    currentActivity: String(p1Out?.currentActivity || '').trim(),
    steps,
  };
}

function validateAndRepairPass2(trace, p2Out, prevPass1Steps) {
  const rawSteps = trace.steps;
  const rawById = new Map(rawSteps.map(s => [s.id, s]));
  const p1ById = new Map((Array.isArray(prevPass1Steps) ? prevPass1Steps : []).map(s => [s.id, s]));
  const p2ById = new Map((Array.isArray(p2Out?.steps) ? p2Out.steps : []).filter(x => x && x.id && rawById.has(x.id)).map(x => [x.id, x]));
  const validCat = new Set(['read', 'edit', 'run', 'deliver']);
  const validStatus = new Set(['ok', 'ai-mistake', 'recovery']);

  const steps = rawSteps.map(raw => {
    const p2Raw = p2ById.get(raw.id);
    const p1Raw = p1ById.get(raw.id);
    const hasP2 = Boolean(p2Raw && (String(p2Raw.headline || '').trim() || String(p2Raw.why || '').trim()));
    const hasP1 = hasSummarizedStepEntry(p1Raw, raw);
    const p2 = hasP2 ? p2Raw : {};
    const p1 = hasP1 ? p1Raw : {};
    // Ground truth: shell tools (bash/run_command/shell) are ALWAYS 'run', never 'read'.
    const category = raw.category === 'run'
      ? 'run'
      : (validCat.has(p2.category) ? p2.category : raw.category);
    const isMistake = p2.status === 'ai-mistake' || p2.status === 'mistake' || Boolean(p2.aiMistake);
    const status = isMistake ? 'ai-mistake' : (validStatus.has(p2.status) ? p2.status : 'ok');
    const rawRunOut = p2.runOutcome === 'failed' || p2.runOutcome === 'passed' ? p2.runOutcome : null;
    const runOutcome = category === 'run'
      ? (rawRunOut || (raw.isError ? 'failed' : 'passed'))
      : null;
    const diffNotes = sanitizeDiffNotes(
      (Array.isArray(p2.diffNotes) && p2.diffNotes.length) ? p2.diffNotes : p1.diffNotes,
      raw.diffLines.length,
    );
    const aiMistake = isMistake
      ? (sanitizeAiMistake(p2.aiMistake || p2.mistake, rawById) || {
          label: 'AI misstep',
          whatTheAiDid: p1.aiMistakeNote || String(p2.why || p1.why || '').trim(),
          howToPrevent: '',
          recoveredBy: null,
        })
      : null;
    return {
      id: raw.id,
      callId: raw.callId,
      headline: String(p2.headline || p1.headline || raw.target).trim(),
      why: String(p2.why || p1.why || '').trim(),
      category,
      runOutcome,
      status,
      aiMistake,
      diffNotes,
      summarized: hasP2 ? 'pass2' : (hasP1 ? 'pass1' : false),
    };
  });

  const mistakeCount = steps.filter(s => s.status === 'ai-mistake').length;
  const failedRunCount = steps.filter(s => s.category === 'run' && s.runOutcome === 'failed').length;
  const rawRev = (p2Out?.aiReview && typeof p2Out.aiReview === 'object') ? p2Out.aiReview : {};
  const validHealth = new Set(['smooth', 'bumpy', 'struggling']);
  const validLessonKind = new Set(['prompt', 'context', 'system']);

  const aiReview = {
    health: validHealth.has(rawRev.health)
      ? rawRev.health
      : (mistakeCount <= 1 ? 'smooth' : mistakeCount <= 3 ? 'bumpy' : 'struggling'),
    verdict: String(rawRev.verdict || '').trim(),
    lessons: Array.isArray(rawRev.lessons)
      ? rawRev.lessons
          .filter(l => l && typeof l === 'object' && String(l.text || '').trim())
          .slice(0, 4)
          .map(l => ({ kind: validLessonKind.has(l.kind) ? l.kind : 'context', text: String(l.text).trim() }))
      : [],
  };

  const glossary = Array.isArray(p2Out?.glossary)
    ? p2Out.glossary
        .filter(t => t && typeof t === 'object' && String(t.sourceTerm || '').trim() && String(t.plainTerm || '').trim())
        .slice(0, 8)
        .map(t => ({
          sourceTerm: String(t.sourceTerm).trim(),
          plainTerm: String(t.plainTerm).trim(),
          explanation: String(t.explanation || '').trim(),
        }))
    : [];

  return {
    glossary,
    turnStory: String(p2Out?.turnStory || '').trim(),
    aiReview,
    highlights: {
      filesChanged: [...new Set(rawSteps.filter(s => s.category === 'edit' && s.filePath).map(s => s.filePath))],
      mistakeCount,
      failedRunCount,
    },
    steps,
  };
}

const DEFAULT_PASS1_CHUNK_SIZE = 4;
const DEFAULT_PASS1_DEBOUNCE_MS = 450;
const DEFAULT_PASS1_RECENT_PRIOR = 6;
const DEFAULT_MAX_PASS1_NODE_CONCURRENCY = 6;
const DEFAULT_PASS2_PARALLEL_THRESHOLD = 14;
const DEFAULT_PASS2_CHUNK_SIZE = 10;
const DEFAULT_MAX_PASS2_NODE_CONCURRENCY = 6;
const DEFAULT_MAX_GLOBAL_CONCURRENCY = Math.max(
  2,
  Number.parseInt(process.env.CHATTERING_STEP_RIBBON_CONCURRENCY || '12', 10) || 12,
);

function chunkArray(arr, size) {
  const n = Math.max(1, Number(size) || 1);
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

function createSemaphore(limit) {
  const cap = Math.max(1, Number(limit) || 1);
  let active = 0;
  const queue = [];

  function acquire(signal) {
    if (signal && signal.aborted) {
      return Promise.reject(Object.assign(new Error('aborted'), { code: 'ABORTED' }));
    }
    if (active < cap) {
      active++;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject, signal: signal || null, onAbort: null };
      if (signal) {
        waiter.onAbort = () => {
          const idx = queue.indexOf(waiter);
          if (idx >= 0) queue.splice(idx, 1);
          reject(Object.assign(new Error('aborted'), { code: 'ABORTED' }));
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      queue.push(waiter);
    });
  }

  function release() {
    while (queue.length > 0) {
      const next = queue.shift();
      if (next.signal && next.onAbort) {
        try { next.signal.removeEventListener('abort', next.onAbort); } catch {}
      }
      next.resolve();
      return;
    }
    active = Math.max(0, active - 1);
  }

  async function run(fn, signal) {
    await acquire(signal);
    try {
      return await fn();
    } finally {
      release();
    }
  }

  return { run, stats: () => ({ active, queued: queue.length, cap }) };
}

function formatStepOneLiner(step, liveNote = null) {
  const diffTag = step.category === 'edit' && (step.diffStats.add || step.diffStats.del)
    ? ` +${step.diffStats.add}/-${step.diffStats.del}`
    : '';
  const errTag = step.isError ? ' · ERR' : '';
  if (hasSummarizedStepEntry(liveNote, step)) {
    const whyClip = liveNote.why ? ` — ${String(liveNote.why).trim().slice(0, 140)}` : '';
    return `- ${step.id} [${step.category}${errTag}${diffTag}] ${liveNote.headline}${whyClip}`;
  }
  const targetClip = String(step.filePath || step.target || step.toolName).slice(0, 120);
  return `- ${step.id} [${step.category}${errTag}${diffTag}] ${step.toolName}: ${targetClip}`;
}

function formatPass1PriorSteps(priorSteps, prevById, recentCount = DEFAULT_PASS1_RECENT_PRIOR) {
  if (!Array.isArray(priorSteps) || !priorSteps.length) return 'none';
  const splitAt = Math.max(0, priorSteps.length - Math.max(1, recentCount));
  const older = priorSteps.slice(0, splitAt);
  const recent = priorSteps.slice(splitAt);
  const parts = [];
  if (older.length) {
    parts.push('## Earlier Turn Steps (compact summary)\n' + older.map(s => formatStepOneLiner(s, prevById.get(s.id))).join('\n'));
  }
  if (recent.length) {
    parts.push(recent.map(s => {
      const prevNote = prevById.get(s.id);
      const noteLine = hasSummarizedStepEntry(prevNote, s)
        ? `\n[Live note so far: ${prevNote.headline} — ${prevNote.why}]`
        : '';
      return `${formatStepForPrompt(s, { fullDetail: false })}${noteLine}`;
    }).join('\n\n'));
  }
  return parts.join('\n\n');
}

function formatTraceOverviewForArc(trace, p1ById) {
  const total = trace.steps.length;
  // Scale per-step excerpts so even 140-step turns stay crisp and well within context.
  const thinkCap = total > 60 ? 160 : 280;
  const errCap = total > 60 ? 220 : 420;
  return trace.steps.map(s => {
    const p1 = p1ById.get(s.id);
    const lines = [formatStepOneLiner(s, p1)];
    if (p1 && p1.isAiMistake && p1.aiMistakeNote) {
      lines.push(`  [Pass 1 flagged slip: ${String(p1.aiMistakeNote).slice(0, 180)}]`);
    }
    if (s.thinkingBefore) {
      const th = s.thinkingBefore.replace(/\s+/g, ' ').trim();
      if (th) lines.push(`  thinking: ${th.slice(0, thinkCap)}${th.length > thinkCap ? '…' : ''}`);
    }
    if (s.isError && s.output) {
      const out = s.output.replace(/\s+/g, ' ').trim();
      if (out) lines.push(`  error: ${out.slice(0, errCap)}${out.length > errCap ? '…' : ''}`);
    }
    return lines.join('\n');
  }).join('\n');
}

function formatTurnArcForChunk(arcOut) {
  const lines = [];
  const glossary = Array.isArray(arcOut?.glossary) ? arcOut.glossary : [];
  if (glossary.length) {
    lines.push('## Shared Glossary (use these exact plain terms consistently)');
    for (const g of glossary) {
      if (!g || !g.sourceTerm || !g.plainTerm) continue;
      lines.push(`- \`${g.sourceTerm}\` → "${g.plainTerm}"${g.explanation ? ` (${g.explanation})` : ''}`);
    }
  }
  if (arcOut?.turnStory) {
    lines.push(`\n## Overall Turn Story\n${String(arcOut.turnStory).trim()}`);
  }
  const rev = arcOut?.aiReview;
  if (rev && (rev.verdict || rev.health)) {
    lines.push(`\n## Overall AI Checkup (${rev.health || 'smooth'})\n${String(rev.verdict || '').trim()}`);
  }
  return lines.join('\n') || '(none)';
}

function formatSurroundingStepsForChunk(traceSteps, startIdx, endIdx, p1ById) {
  const parts = [];
  if (startIdx > 0) {
    parts.push('## Steps Before This Slice\n' + traceSteps.slice(0, startIdx).map(s => formatStepOneLiner(s, p1ById.get(s.id))).join('\n'));
  }
  const firstId = traceSteps[startIdx]?.id || '';
  const lastId = traceSteps[endIdx - 1]?.id || '';
  parts.push(`>>> TARGET SLICE TO REWRITE NOW: ${firstId}..${lastId} (full detail in target_steps) <<<`);
  if (endIdx < traceSteps.length) {
    parts.push('## Steps After This Slice (for hindsight & recoveredBy ids)\n' + traceSteps.slice(endIdx).map(s => formatStepOneLiner(s, p1ById.get(s.id))).join('\n'));
  }
  return parts.join('\n\n');
}

function isAbortLikeError(err) {
  if (!err) return false;
  return err.code === 'ABORTED' || err.name === 'AbortError';
}

function createStepRibbonManager({
  notebook,
  runAiProgram = null,
  getConfig = () => ({ on: false, model: null, modelLabel: '', thinking: 'low', health: null }),
  assertWithinBudget = null,
  log = () => {},
  pass1ChunkSize = DEFAULT_PASS1_CHUNK_SIZE,
  pass1DebounceMs = DEFAULT_PASS1_DEBOUNCE_MS,
  pass1RecentPrior = DEFAULT_PASS1_RECENT_PRIOR,
  maxPass1Concurrency = DEFAULT_MAX_PASS1_NODE_CONCURRENCY,
  pass2ParallelThreshold = DEFAULT_PASS2_PARALLEL_THRESHOLD,
  pass2ChunkSize = DEFAULT_PASS2_CHUNK_SIZE,
  maxPass2Concurrency = DEFAULT_MAX_PASS2_NODE_CONCURRENCY,
  maxGlobalConcurrency = DEFAULT_MAX_GLOBAL_CONCURRENCY,
} = {}) {
  const semaphore = createSemaphore(maxGlobalConcurrency);
  const nodeStates = new Map(); // nodeId -> per-node concurrency & epoch state
  let closed = false;

  function getNodeState(nodeId) {
    let st = nodeStates.get(nodeId);
    if (!st) {
      st = {
        epoch: 0,
        pass1InFlight: new Set(),
        pass1ActiveChunks: 0,
        pass1Promises: new Set(),
        pass1Controllers: new Set(),
        pass1Failures: new Map(),
        pass1ActivityMaxIdx: -1,
        pass1Timer: null,
        lastOwnDoneCount: -1,
        lastUnclaimedCount: -1,
        pass2Flight: null, // { fingerprint, epoch, promise, controller }
      };
      nodeStates.set(nodeId, st);
    }
    return st;
  }

  function clearPass1Timer(st) {
    if (st && st.pass1Timer) {
      clearTimeout(st.pass1Timer);
      st.pass1Timer = null;
    }
  }

  function abortPass1Work(st) {
    clearPass1Timer(st);
    for (const ctrl of st.pass1Controllers) {
      try { ctrl.abort(); } catch {}
    }
    st.pass1Controllers.clear();
    st.pass1InFlight.clear();
    st.pass1ActiveChunks = 0;
  }

  function abortPass2Work(st) {
    if (st.pass2Flight && st.pass2Flight.controller) {
      try { st.pass2Flight.controller.abort(); } catch {}
    }
    st.pass2Flight = null;
  }

  function emitUpdate(convId, nodeId, narration) {
    if (closed || !notebook || typeof notebook.emitTransient !== 'function') return;
    try {
      notebook.emitTransient(convId, 'step_ribbon_updated', { nodeId, narration });
    } catch {}
  }

  function countSummarizedSteps(steps, rawById) {
    if (!Array.isArray(steps)) return 0;
    let n = 0;
    for (const s of steps) {
      if (s && hasSummarizedStepEntry(s, rawById ? rawById.get(s.id) : null)) n++;
    }
    return n;
  }

  function summarizedPass1Map(existing, rawById) {
    const map = new Map();
    const arr = Array.isArray(existing?.pass1?.steps) ? existing.pass1.steps : [];
    for (const s of arr) {
      if (s && s.id && hasSummarizedStepEntry(s, rawById ? rawById.get(s.id) : null)) {
        map.set(s.id, s);
      }
    }
    return map;
  }

  async function runPass1Parallel(identity, convId, nodeId, trace, doneSteps, { force = false, automatic = false } = {}) {
    const st = getNodeState(nodeId);
    const existing = notebook.getStepNarration(nodeId);

    // Never overwrite a completed or active Pass 2 unless explicitly forced.
    if (!force && existing && existing.pass === 'pass2' && (existing.status === 'ready' || existing.status === 'pending')) {
      return { narration: existing, cached: true };
    }
    if (!force && st.pass2Flight) {
      return st.pass2Flight.promise;
    }

    if (force) {
      st.epoch++;
      abortPass1Work(st);
      abortPass2Work(st);
      st.pass1Failures.clear();
      st.pass1ActivityMaxIdx = -1;
    }

    const myEpoch = st.epoch;
    const doneById = new Map(doneSteps.map(s => [s.id, s]));
    const alreadyMap = force ? new Map() : summarizedPass1Map(existing, doneById);

    const unclaimed = doneSteps.filter(s => {
      if (!force && alreadyMap.has(s.id)) return false;
      if (st.pass1InFlight.has(s.id)) return false;
      if (automatic && (st.pass1Failures.get(s.id) || 0) >= 2) return false;
      return true;
    });

    if (!unclaimed.length) {
      if (st.pass1Promises.size > 0) {
        await Promise.allSettled([...st.pass1Promises]);
        return { narration: notebook.getStepNarration(nodeId), cached: false };
      }
      if (existing && existing.status === 'pending' && existing.pass === 'pass1' && st.pass1ActiveChunks === 0) {
        const settled = notebook.upsertStepNarration({
          nodeId,
          conversationId: convId,
          pass: 'pass1',
          stepCount: alreadyMap.size,
          fingerprint: trace.fingerprint,
          status: 'ready',
          model: existing.model || '',
          pass1: existing.pass1,
          pass2: existing.pass2,
          stats: existing.stats || null,
        });
        emitUpdate(convId, nodeId, settled);
        return { narration: settled, cached: true };
      }
      return { narration: existing, cached: true };
    }

    const availSlots = Math.max(0, maxPass1Concurrency - st.pass1ActiveChunks);
    if (availSlots === 0) {
      // Wait for active chunks; their completion will drain remaining unclaimed steps.
      await Promise.allSettled([...st.pass1Promises]);
      return { narration: notebook.getStepNarration(nodeId), cached: false };
    }

    const allChunks = chunkArray(unclaimed, pass1ChunkSize);
    const launchChunks = allChunks.slice(0, availSlots);
    const hasMoreQueued = allChunks.length > launchChunks.length;

    const cfg = getConfig() || {};
    const modelOpt = cfg.model || undefined;
    const thinkingOpt = cfg.thinking || 'low';
    const healthOpt = cfg.health || undefined;
    const modelLabel = cfg.modelLabel || '';
    const context = formatContextHeader(trace);

    // Claim step IDs synchronously BEFORE any await so concurrent events never double-claim them.
    for (const chunk of launchChunks) {
      for (const s of chunk) st.pass1InFlight.add(s.id);
      st.pass1ActiveChunks++;
    }

    const basePass1 = force ? null : (existing && existing.pass1 ? existing.pass1 : null);
    const pendingRec = notebook.upsertStepNarration({
      nodeId,
      conversationId: convId,
      pass: 'pass1',
      stepCount: force ? 0 : alreadyMap.size,
      fingerprint: trace.fingerprint,
      status: 'pending',
      model: modelLabel || (existing && existing.model) || '',
      pass1: basePass1,
      pass2: force ? null : (existing && existing.pass2 ? existing.pass2 : null),
      stats: existing ? existing.stats : null,
      error: null,
    });
    emitUpdate(convId, nodeId, pendingRec);

    const runChunk = async chunk => {
      const startedAt = Date.now();
      const ctrl = new AbortController();
      st.pass1Controllers.add(ctrl);
      const chunkFirstIdx = chunk[0].index;
      const chunkLastIdx = chunk[chunk.length - 1].index;
      try {
        const progRes = await semaphore.run(async () => {
          if (closed || st.epoch !== myEpoch || ctrl.signal.aborted) return null;
          // Refresh prior live notes right when the semaphore slot is acquired so we benefit
          // from any earlier parallel chunk that just finished!
          const curRec = notebook.getStepNarration(nodeId);
          const curPrevMap = force ? new Map() : summarizedPass1Map(curRec, doneById);
          const priorSteps = doneSteps.filter(s => s.index < chunkFirstIdx);
          const priorText = formatPass1PriorSteps(priorSteps, curPrevMap, pass1RecentPrior);
          const newText = chunk.map(s => formatStepForPrompt(s, { fullDetail: true })).join('\n\n');
          return runAiProgram(identity, 'step_ribbon_live', {
            context,
            prior_steps: priorText,
            new_steps: newText,
          }, {
            automatic,
            background: automatic ? 'step-ribbon' : undefined,
            model: modelOpt,
            thinking: thinkingOpt,
            health: healthOpt,
            timeoutMs: 120000,
            signal: ctrl.signal,
          });
        }, ctrl.signal);

        if (closed || st.epoch !== myEpoch || ctrl.signal.aborted || !progRes) {
          return { superseded: true };
        }

        const out = (progRes && progRes.outputs) ? progRes.outputs : (progRes || {});
        const repairedChunk = validateAndRepairPass1(chunk, [], out);

        // Atomic read-modify-write merge against latest SQLite record so parallel chunks
        // finishing in any order never clobber each other!
        const latestRec = notebook.getStepNarration(nodeId);
        const latestNodeRaw = notebook.getNode(nodeId);
        const latestNode = latestNodeRaw && notebook._overlayLive ? notebook._overlayLive(latestNodeRaw) : latestNodeRaw;
        const latestConv = notebook.getConversation(convId);
        const latestTrace = latestNode && latestConv ? extractTurnTrace(notebook, latestConv, latestNode) : trace;
        const latestDone = latestTrace ? latestTrace.steps.filter(s => s.done) : doneSteps;
        const latestDoneById = new Map(latestDone.map(s => [s.id, s]));

        const mergedById = new Map();
        const latestExistingSteps = Array.isArray(latestRec?.pass1?.steps) ? latestRec.pass1.steps : [];
        for (const s of latestExistingSteps) {
          if (s && s.id && hasSummarizedStepEntry(s, latestDoneById.get(s.id))) {
            mergedById.set(s.id, s);
          }
        }
        for (const s of repairedChunk.steps) {
          if (s.summarized) {
            mergedById.set(s.id, s);
            st.pass1Failures.delete(s.id);
          } else {
            st.pass1Failures.set(s.id, (st.pass1Failures.get(s.id) || 0) + 1);
            if (!mergedById.has(s.id)) mergedById.set(s.id, s);
          }
        }

        const orderedSteps = latestDone
          .map(raw => mergedById.get(raw.id))
          .filter(Boolean);

        let currentActivity = (latestRec && latestRec.pass1 && latestRec.pass1.currentActivity) || '';
        if (repairedChunk.currentActivity && chunkLastIdx >= st.pass1ActivityMaxIdx) {
          st.pass1ActivityMaxIdx = chunkLastIdx;
          currentActivity = repairedChunk.currentActivity;
        }

        const summarizedN = countSummarizedSteps(orderedSteps, latestDoneById);
        // Release claimed steps before checking whether any other chunk is still running
        for (const s of chunk) st.pass1InFlight.delete(s.id);
        st.pass1ActiveChunks = Math.max(0, st.pass1ActiveChunks - 1);

        const stillRunning = latestNode && (latestNode.status === 'running' || latestNode.status === 'waiting_approval');
        const remainingUnclaimed = latestDone.filter(s => {
          const m = mergedById.get(s.id);
          if (hasSummarizedStepEntry(m, s)) return false;
          if (st.pass1InFlight.has(s.id)) return false;
          if (automatic && (st.pass1Failures.get(s.id) || 0) >= 2) return false;
          return true;
        });
        const willDrainMore = Boolean(
          remainingUnclaimed.length > 0
          && (hasMoreQueued || (automatic && stillRunning && Boolean((getConfig() || {}).on))),
        );
        const nextStatus = (st.pass1ActiveChunks > 0 || willDrainMore) ? 'pending' : 'ready';

        const prevStats = latestRec && latestRec.stats ? latestRec.stats : {};
        const saved = notebook.upsertStepNarration({
          nodeId,
          conversationId: convId,
          pass: 'pass1',
          stepCount: summarizedN,
          fingerprint: latestTrace ? latestTrace.fingerprint : trace.fingerprint,
          status: nextStatus,
          model: modelLabel || (progRes && progRes.model) || (latestRec && latestRec.model) || '',
          pass1: { currentActivity, steps: orderedSteps },
          pass2: null,
          stats: {
            ...prevStats,
            pass1Ms: Date.now() - startedAt,
            waves: Number(prevStats.waves || 0) + 1,
          },
        });
        emitUpdate(convId, nodeId, saved);

        if (willDrainMore && !closed && st.epoch === myEpoch) {
          schedulePass1Drain(identity, convId, nodeId, { automatic });
        }
        return { narration: saved, cached: false };
      } catch (err) {
        for (const s of chunk) st.pass1InFlight.delete(s.id);
        st.pass1ActiveChunks = Math.max(0, st.pass1ActiveChunks - 1);

        if (isAbortLikeError(err) || closed || st.epoch !== myEpoch) {
          return { superseded: true };
        }
        for (const s of chunk) {
          st.pass1Failures.set(s.id, (st.pass1Failures.get(s.id) || 0) + 1);
        }
        log('step-ribbon pass1 chunk error', { convId, nodeId, steps: chunk.map(s => s.id), error: err && err.message });

        if (st.pass1ActiveChunks === 0) {
          const latestRec = notebook.getStepNarration(nodeId);
          const hasAnyNotes = countSummarizedSteps(latestRec?.pass1?.steps, doneById) > 0;
          const msg = String(err && err.message ? err.message : err || 'Narration failed').slice(0, 300);
          const rec = notebook.upsertStepNarration({
            nodeId,
            conversationId: convId,
            pass: 'pass1',
            stepCount: countSummarizedSteps(latestRec?.pass1?.steps, doneById),
            fingerprint: trace.fingerprint,
            status: hasAnyNotes ? 'ready' : 'error',
            model: modelLabel || (latestRec && latestRec.model) || '',
            pass1: latestRec ? latestRec.pass1 : basePass1,
            pass2: latestRec ? latestRec.pass2 : null,
            stats: latestRec ? latestRec.stats : null,
            error: hasAnyNotes ? null : msg,
          });
          emitUpdate(convId, nodeId, rec);
        }
        return { error: err };
      } finally {
        st.pass1Controllers.delete(ctrl);
      }
    };

    const chunkPromises = launchChunks.map(ch => {
      const p = runChunk(ch);
      st.pass1Promises.add(p);
      p.finally(() => st.pass1Promises.delete(p));
      return p;
    });

    const results = await Promise.all(chunkPromises);
    // If all chunks failed and no Pass 1 steps exist, rethrow the first error for explicit API callers.
    const latestRec = notebook.getStepNarration(nodeId);
    const firstErr = results.find(r => r && r.error)?.error;
    if (firstErr && !automatic && (!latestRec || latestRec.status === 'error')) {
      throw firstErr;
    }
    return { narration: latestRec, cached: false };
  }

  function schedulePass1Drain(identity, convId, nodeId, { automatic = false } = {}) {
    if (closed) return;
    const st = getNodeState(nodeId);
    if (st.pass2Flight) return;
    if (st.pass1ActiveChunks >= maxPass1Concurrency) return;
    queueMicrotask(() => {
      if (closed || st.pass2Flight) return;
      if (automatic && !(getConfig() || {}).on) return;
      generateForNode(identity, convId, nodeId, { pass: 'pass1', automatic }).catch(() => {});
    });
  }

  async function runPass2(identity, convId, nodeId, trace, { force = false, automatic = false } = {}) {
    const st = getNodeState(nodeId);
    const existing = notebook.getStepNarration(nodeId);

    if (!force && existing && existing.status === 'ready' && existing.pass === 'pass2' && existing.fingerprint === trace.fingerprint) {
      return { narration: existing, cached: true };
    }
    if (!force && st.pass2Flight && st.pass2Flight.fingerprint === trace.fingerprint) {
      return st.pass2Flight.promise;
    }

    // Bump epoch & abort any in-flight Pass 1 chunks (and any stale Pass 2) so Pass 2 owns this turn.
    st.epoch++;
    abortPass1Work(st);
    abortPass2Work(st);
    const myEpoch = st.epoch;
    const ctrl = new AbortController();

    const cfg = getConfig() || {};
    const modelOpt = cfg.model || undefined;
    const thinkingOpt = cfg.thinking || 'low';
    const healthOpt = cfg.health || undefined;
    const modelLabel = cfg.modelLabel || '';

    const prevPass1 = existing && existing.pass1 ? existing.pass1 : null;
    const prevPass2 = existing && existing.pass2 ? existing.pass2 : null;
    const prevP1Steps = Array.isArray(prevPass1?.steps) ? prevPass1.steps : [];
    const p1ById = new Map(prevP1Steps.map(s => [s.id, s]));

    const pendingRec = notebook.upsertStepNarration({
      nodeId,
      conversationId: convId,
      pass: 'pass2',
      stepCount: trace.steps.length,
      fingerprint: trace.fingerprint,
      status: 'pending',
      model: modelLabel || (existing && existing.model) || '',
      pass1: prevPass1,
      pass2: force ? null : prevPass2,
      stats: existing ? existing.stats : null,
      error: null,
    });
    emitUpdate(convId, nodeId, pendingRec);

    const runPromise = (async () => {
      const startedAt = Date.now();
      try {
        const context = formatContextHeader(trace);
        const finalParts = [];
        if (trace.trailingThinking) {
          finalParts.push(`## Final Thinking Before Answering\n${trace.trailingThinking.slice(0, 2200)}`);
        }
        finalParts.push(`## Final Assistant Reply\n${(trace.finalAnswer || '(no final text)').slice(0, 4000)}`);
        const finalAnswerText = finalParts.join('\n\n');

        const callOpts = timeoutMs => ({
          automatic,
          background: automatic ? 'step-ribbon' : undefined,
          model: modelOpt,
          thinking: thinkingOpt,
          health: healthOpt,
          timeoutMs,
          signal: ctrl.signal,
        });

        // Short & medium turns: fast single full-trace call.
        if (trace.steps.length <= pass2ParallelThreshold) {
          const traceText = trace.steps.map(s => {
            const p1 = p1ById.get(s.id);
            const draftNote = hasSummarizedStepEntry(p1, s)
              ? `\n[Pass 1 live draft: "${p1.headline}" — ${p1.why}${p1.isAiMistake ? ` (flagged AI misstep: ${p1.aiMistakeNote})` : ''}]`
              : '';
            return `${formatStepForPrompt(s, { fullDetail: true })}${draftNote}`;
          }).join('\n\n');

          const progRes = await semaphore.run(() => runAiProgram(identity, 'step_ribbon_story', {
            context,
            trace: traceText,
            final_answer: finalAnswerText,
          }, callOpts(180000)), ctrl.signal);

          if (closed || st.epoch !== myEpoch || ctrl.signal.aborted) {
            return { narration: notebook.getStepNarration(nodeId), superseded: true };
          }
          const out = (progRes && progRes.outputs) ? progRes.outputs : (progRes || {});
          const pass2 = validateAndRepairPass2(trace, out, prevP1Steps);
          const saved = notebook.upsertStepNarration({
            nodeId,
            conversationId: convId,
            pass: 'pass2',
            stepCount: trace.steps.length,
            fingerprint: trace.fingerprint,
            status: 'ready',
            model: modelLabel || (progRes && progRes.model) || '',
            pass1: prevPass1,
            pass2,
            stats: {
              ...(existing && existing.stats ? existing.stats : {}),
              pass2Ms: Date.now() - startedAt,
              pass2Chunks: 1,
            },
          });
          emitUpdate(convId, nodeId, saved);
          return { narration: saved, cached: false };
        }

        // Large turns (> pass2ParallelThreshold steps): two-stage map-reduce Pass 2!
        // Phase 2A: synthesize global glossary, turnStory, and aiReview from compact full trace.
        const traceOverview = formatTraceOverviewForArc(trace, p1ById);
        const arcRes = await semaphore.run(() => runAiProgram(identity, 'step_ribbon_story_arc', {
          context,
          trace_overview: traceOverview,
          final_answer: finalAnswerText,
        }, callOpts(120000)), ctrl.signal);

        if (closed || st.epoch !== myEpoch || ctrl.signal.aborted) {
          return { narration: notebook.getStepNarration(nodeId), superseded: true };
        }
        const arcOut = (arcRes && arcRes.outputs) ? arcRes.outputs : (arcRes || {});
        const turnArcText = formatTurnArcForChunk(arcOut);
        const collectedStepsById = new Map();
        const usedModel = modelLabel || (arcRes && arcRes.model) || '';

        // Immediately publish the turn story + glossary + Pass 1 drafts while step chunks run in parallel.
        const initialPass2 = validateAndRepairPass2(trace, { ...arcOut, steps: [] }, prevP1Steps);
        const arcSaved = notebook.upsertStepNarration({
          nodeId,
          conversationId: convId,
          pass: 'pass2',
          stepCount: trace.steps.length,
          fingerprint: trace.fingerprint,
          status: 'pending',
          model: usedModel,
          pass1: prevPass1,
          pass2: initialPass2,
          stats: {
            ...(existing && existing.stats ? existing.stats : {}),
            pass2ArcMs: Date.now() - startedAt,
          },
          error: null,
        });
        emitUpdate(convId, nodeId, arcSaved);

        // Phase 2B: rewrite all step slices in parallel with shared glossary, arc, and full timeline map.
        const sliceDefs = [];
        for (let start = 0; start < trace.steps.length; start += pass2ChunkSize) {
          const end = Math.min(trace.steps.length, start + pass2ChunkSize);
          sliceDefs.push({ start, end, steps: trace.steps.slice(start, end) });
        }

        let failedChunks = 0;
        let lastChunkErr = null;
        let nextSliceCursor = 0;

        const runOneSlice = async slice => {
          const surroundingText = formatSurroundingStepsForChunk(trace.steps, slice.start, slice.end, p1ById);
          const targetText = slice.steps.map(s => {
            const p1 = p1ById.get(s.id);
            const draftNote = hasSummarizedStepEntry(p1, s)
              ? `\n[Pass 1 live draft: "${p1.headline}" — ${p1.why}${p1.isAiMistake ? ` (flagged AI misstep: ${p1.aiMistakeNote})` : ''}]`
              : '';
            return `${formatStepForPrompt(s, { fullDetail: true })}${draftNote}`;
          }).join('\n\n');

          let attemptErr = null;
          for (let attempt = 0; attempt < 2; attempt++) {
            if (closed || st.epoch !== myEpoch || ctrl.signal.aborted) return;
            try {
              const chunkRes = await semaphore.run(() => runAiProgram(identity, 'step_ribbon_story_chunk', {
                context,
                turn_arc: turnArcText,
                surrounding_steps: surroundingText,
                target_steps: targetText,
              }, callOpts(150000)), ctrl.signal);

              if (closed || st.epoch !== myEpoch || ctrl.signal.aborted) return;
              const chOut = (chunkRes && chunkRes.outputs) ? chunkRes.outputs : (chunkRes || {});
              const sliceIds = new Set(slice.steps.map(s => s.id));
              for (const item of (Array.isArray(chOut.steps) ? chOut.steps : [])) {
                if (item && item.id && sliceIds.has(item.id)) {
                  collectedStepsById.set(item.id, item);
                }
              }

              // Stream progressive Pass 2 chunk completion straight to SQLite + WebSocket!
              const partialPass2 = validateAndRepairPass2(
                trace,
                { ...arcOut, steps: [...collectedStepsById.values()] },
                prevP1Steps,
              );
              const progSaved = notebook.upsertStepNarration({
                nodeId,
                conversationId: convId,
                pass: 'pass2',
                stepCount: trace.steps.length,
                fingerprint: trace.fingerprint,
                status: 'pending',
                model: usedModel || (chunkRes && chunkRes.model) || '',
                pass1: prevPass1,
                pass2: partialPass2,
                stats: {
                  ...(existing && existing.stats ? existing.stats : {}),
                  pass2ChunksDone: collectedStepsById.size,
                  pass2Chunks: sliceDefs.length,
                },
                error: null,
              });
              emitUpdate(convId, nodeId, progSaved);
              return;
            } catch (err) {
              if (isAbortLikeError(err) || closed || st.epoch !== myEpoch) return;
              attemptErr = err;
            }
          }
          failedChunks++;
          lastChunkErr = attemptErr;
          log('step-ribbon pass2 chunk error', {
            convId,
            nodeId,
            range: `${slice.steps[0]?.id}..${slice.steps[slice.steps.length - 1]?.id}`,
            error: attemptErr && attemptErr.message,
          });
        };

        const workerCount = Math.min(maxPass2Concurrency, sliceDefs.length);
        await Promise.all(Array.from({ length: workerCount }, async () => {
          while (true) {
            if (closed || st.epoch !== myEpoch || ctrl.signal.aborted) return;
            const idx = nextSliceCursor++;
            if (idx >= sliceDefs.length) return;
            await runOneSlice(sliceDefs[idx]);
          }
        }));

        if (closed || st.epoch !== myEpoch || ctrl.signal.aborted) {
          return { narration: notebook.getStepNarration(nodeId), superseded: true };
        }

        const finalPass2 = validateAndRepairPass2(
          trace,
          { ...arcOut, steps: [...collectedStepsById.values()] },
          prevP1Steps,
        );
        const finalStatus = failedChunks === 0 ? 'ready' : 'error';
        const finalError = failedChunks > 0
          ? `${failedChunks} of ${sliceDefs.length} rewrite slices failed${lastChunkErr && lastChunkErr.message ? `: ${String(lastChunkErr.message).slice(0, 180)}` : ''}`
          : null;
        const saved = notebook.upsertStepNarration({
          nodeId,
          conversationId: convId,
          pass: 'pass2',
          stepCount: trace.steps.length,
          fingerprint: trace.fingerprint,
          status: finalStatus,
          model: usedModel,
          pass1: prevPass1,
          pass2: finalPass2,
          stats: {
            ...(existing && existing.stats ? existing.stats : {}),
            pass2Ms: Date.now() - startedAt,
            pass2Chunks: sliceDefs.length,
            pass2FailedChunks: failedChunks,
          },
          error: finalError,
        });
        emitUpdate(convId, nodeId, saved);
        if (failedChunks > 0 && lastChunkErr && !automatic) {
          throw lastChunkErr;
        }
        return { narration: saved, cached: false };
      } catch (err) {
        if (!isAbortLikeError(err) && !closed && st.epoch === myEpoch) {
          const msg = String(err && err.message ? err.message : err || 'Narration failed').slice(0, 300);
          const curRec = notebook.getStepNarration(nodeId);
          const errRec = notebook.upsertStepNarration({
            nodeId,
            conversationId: convId,
            pass: 'pass2',
            stepCount: trace.steps.length,
            fingerprint: trace.fingerprint,
            status: 'error',
            model: modelLabel || (curRec && curRec.model) || '',
            pass1: curRec ? curRec.pass1 : prevPass1,
            pass2: curRec ? curRec.pass2 : prevPass2,
            stats: curRec ? curRec.stats : (existing ? existing.stats : null),
            error: msg,
          });
          emitUpdate(convId, nodeId, errRec);
        }
        log('step-ribbon error', { convId, nodeId, pass: 'pass2', error: err && err.message });
        throw err;
      } finally {
        if (st.pass2Flight && st.pass2Flight.epoch === myEpoch) {
          st.pass2Flight = null;
        }
      }
    })();

    st.pass2Flight = {
      fingerprint: trace.fingerprint,
      epoch: myEpoch,
      controller: ctrl,
      promise: runPromise,
    };
    return runPromise;
  }

  async function generateForNode(identity, convId, nodeId, { force = false, pass = 'auto', automatic = false } = {}) {
    if (closed) return null;
    if (typeof runAiProgram !== 'function') {
      const err = new Error('Step Ribbon AI narration is not available on this server.');
      err.status = 501;
      throw err;
    }
    const conv = notebook.getConversation(convId);
    const rawNode = notebook.getNode(nodeId);
    if (!conv || !rawNode || rawNode.conversationId !== convId) {
      const err = new Error('Turn node not found.');
      err.status = 404;
      throw err;
    }
    const node = notebook._overlayLive ? notebook._overlayLive(rawNode) : rawNode;
    const trace = extractTurnTrace(notebook, conv, node);
    if (!trace || !trace.steps.length) {
      return { narration: null, skipped: true, reason: 'no_tool_steps' };
    }

    const isRunning = node.status === 'running' || node.status === 'waiting_approval';
    const doneSteps = trace.steps.filter(s => s.done);
    const targetPass = pass === 'pass1'
      ? 'pass1'
      : pass === 'pass2'
        ? 'pass2'
        : (isRunning ? 'pass1' : 'pass2');

    if (targetPass === 'pass1' && !doneSteps.length) {
      return { narration: notebook.getStepNarration(nodeId), skipped: true, reason: 'no_completed_steps' };
    }

    if (typeof assertWithinBudget === 'function' && identity) {
      assertWithinBudget(identity);
    }

    if (targetPass === 'pass1') {
      return runPass1Parallel(identity, convId, nodeId, trace, doneSteps, { force, automatic });
    }
    return runPass2(identity, convId, nodeId, trace, { force, automatic });
  }

  // Automatic background trigger ONLY when owner explicitly enabled `stepRibbon.on`
  // in Settings → Model (fresh installs default to `on: false` → zero background calls).
  // Runs across ALL active conversations in parallel (even unopened ones):
  //   - Pass 1 launches as soon as 1 tool completes (tiny 450ms coalescing window,
  //     or immediately once a full 4-step chunk accumulates), claiming disjoint steps
  //     in parallel so fast tool bursts stay nearly live!
  //   - Pass 2 runs automatically on turn completion (two-stage parallel on large turns).
  let unsubNotebook = null;
  if (notebook && typeof notebook.onEvent === 'function' && typeof runAiProgram === 'function') {
    unsubNotebook = notebook.onEvent(evt => {
      if (closed || !evt || !evt.conversationId) return;
      const cfg = getConfig() || {};
      if (!cfg.on) return;

      if (evt.type === 'node_status') {
        const node = evt.payload && evt.payload.node;
        if (!node || node.kind !== 'assistant') return;
        const st = node.status;
        if (st === 'completed' || st === 'failed' || st === 'cancelled' || st === 'incomplete') {
          const ns = nodeStates.get(node.id);
          if (ns) clearPass1Timer(ns);
          const chain = collectTurnAssistantChain(notebook, node);
          const hasAnyTool = chain.some(n => Array.isArray(n.blocks) && n.blocks.some(b => b && b.kind === 'tool'));
          if (!hasAnyTool) return;
          generateForNode(null, evt.conversationId, node.id, { pass: 'pass2', automatic: true }).catch(() => {});
        }
      } else if (evt.type === 'node_updated' || (evt.transient && evt.type === 'node_stream')) {
        const nodeId = (evt.payload && evt.payload.node && evt.payload.node.id)
          || (evt.payload && evt.payload.nodeId);
        if (!nodeId) return;
        const raw = notebook.getNode(nodeId);
        const node = raw && notebook._overlayLive ? notebook._overlayLive(raw) : raw;
        if (!node || node.kind !== 'assistant' || (node.status !== 'running' && node.status !== 'waiting_approval')) return;

        const ns = getNodeState(nodeId);
        if (ns.pass2Flight || ns.pass1ActiveChunks >= maxPass1Concurrency) return;

        // Fast O(1) count on current node's blocks; skip repeated text-stream ticks when nothing new finished.
        const ownBlocks = Array.isArray(node.blocks) ? node.blocks : [];
        let ownDone = 0;
        for (const b of ownBlocks) if (b && b.kind === 'tool' && b.done) ownDone++;
        if (ownDone === ns.lastOwnDoneCount && ns.lastUnclaimedCount === 0) return;

        const chain = collectTurnAssistantChain(notebook, node);
        const doneStepIds = [];
        let sNum = 0;
        for (const cn of chain) {
          const cBlocks = Array.isArray(cn.blocks) ? cn.blocks : [];
          for (const b of cBlocks) {
            if (!b || b.kind !== 'tool') continue;
            sNum++;
            if (b.done || cn.id !== node.id) doneStepIds.push(`S${sNum}`);
          }
        }
        if (doneStepIds.length < 1) {
          ns.lastOwnDoneCount = ownDone;
          ns.lastUnclaimedCount = 0;
          return;
        }

        const existing = notebook.getStepNarration(nodeId);
        const alreadyMap = summarizedPass1Map(existing, null);
        let unclaimedCount = 0;
        for (const sid of doneStepIds) {
          if (!alreadyMap.has(sid) && !ns.pass1InFlight.has(sid) && (ns.pass1Failures.get(sid) || 0) < 2) {
            unclaimedCount++;
          }
        }
        ns.lastOwnDoneCount = ownDone;
        ns.lastUnclaimedCount = unclaimedCount;
        if (unclaimedCount < 1) return;

        // If a full chunk is already waiting, launch immediately; otherwise coalesce briefly.
        if (unclaimedCount >= pass1ChunkSize) {
          clearPass1Timer(ns);
          generateForNode(null, evt.conversationId, nodeId, { pass: 'pass1', automatic: true }).catch(() => {});
          return;
        }
        if (!ns.pass1Timer) {
          const timer = setTimeout(() => {
            ns.pass1Timer = null;
            if (closed || ns.pass2Flight) return;
            const latestCfg = getConfig() || {};
            if (!latestCfg.on) return;
            generateForNode(null, evt.conversationId, nodeId, { pass: 'pass1', automatic: true }).catch(() => {});
          }, pass1DebounceMs);
          if (timer.unref) timer.unref();
          ns.pass1Timer = timer;
        }
      }
    });
  }

  function close() {
    closed = true;
    if (typeof unsubNotebook === 'function') {
      try { unsubNotebook(); } catch {}
      unsubNotebook = null;
    }
    for (const st of nodeStates.values()) {
      st.epoch++;
      abortPass1Work(st);
      abortPass2Work(st);
    }
    nodeStates.clear();
  }

  return {
    generateForNode,
    getConfig,
    getStats: () => ({ semaphore: semaphore.stats(), activeNodes: nodeStates.size }),
    close,
  };
}

module.exports = {
  PROMPT_VERSION,
  SHELL_TOOL_NAMES,
  EDIT_TOOL_NAMES,
  READ_TOOL_NAMES,
  DELIVER_TOOL_NAMES,
  classifyToolCategory,
  parseDiffLinesFromBlock,
  extractTurnTrace,
  validateAndRepairPass1,
  validateAndRepairPass2,
  sanitizeDiffNotes,
  sanitizeAiMistake,
  createStepRibbonManager,
};
