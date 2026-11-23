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

const DEFAULT_BUDGET_CHARS = 180000;
const STEP_RESULT_CAP = 360;
const MAX_STEPS_PER_TURN = 35;

function oneLine(v, max = 280) {
  const s = String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}

function summarizeToolBlock(block) {
  const name = String(block.name || 'tool');
  const args = block.args && typeof block.args === 'object' ? block.args : {};
  const cmd = args.command || args.CommandLine || args.cmd || '';
  const filePath = args.path || args.Path || args.file_path || args.TargetFile || '';
  const detail = oneLine(cmd || filePath || block.summary || '', 240);
  let verb;
  if (/^(bash|shell|exec_command|run_command|local_shell|shell_command)$/i.test(name)) verb = detail ? `ran \`${detail}\`` : 'ran command';
  else if (/^(read|read_file|view_file)$/i.test(name)) verb = detail ? `read ${detail}` : 'read file';
  else if (/^(write|write_file|write_to_file|create_file)$/i.test(name)) verb = detail ? `wrote ${detail}` : 'wrote file';
  else if (/^(edit|edit_file|multiedit|apply_patch|replace_file_content|multi_replace_file_content)$/i.test(name)) verb = detail ? `edited ${detail}` : 'edited file';
  else verb = detail ? `used ${name} (${detail})` : `used ${name}`;
  const out = oneLine(block.output || '', STEP_RESULT_CAP);
  const failed = block.isError ? ' [failed]' : '';
  return out ? `${verb}${failed}: ${out}` : `${verb}${failed}`;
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
  targetSupportsImages = false,
} = {}) {
  const rawTurns = [];
  let omittedThinkingCount = 0;
  let omittedImageCount = 0;
  let carriedToolSteps = 0;
  const sourceAgents = new Set();

  const nodes = Array.isArray(pathNodes) ? pathNodes : [];
  // If the user compacted this branch earlier, start from the latest compact summary!
  let startIdx = 0;
  for (let i = nodes.length - 1; i >= 0; i--) {
    if (nodes[i] && nodes[i].kind === 'compact' && nodes[i].status === 'completed' && (nodes[i].text || '').trim()) {
      startIdx = i;
      break;
    }
  }

  for (let idx = startIdx; idx < nodes.length; idx++) {
    const node = nodes[idx];
    if (!node) continue;
    const parts = Array.isArray(node.parts) ? node.parts : [];
    const blocks = Array.isArray(node.blocks) ? node.blocks : [];

    if (node.kind === 'compact') {
      const summary = String(node.text || '').trim();
      if (summary) {
        rawTurns.push({ role: 'user', text: `[Compacted summary of earlier conversation]\n${summary}`, nodeId: node.id });
        rawTurns.push({ role: 'assistant', text: 'Understood — I have the summary of everything up to this point and am ready to continue.', nodeId: node.id });
      }
      continue;
    }

    if (node.kind === 'user') {
      const pieces = [];
      for (const p of parts) {
        if (p.kind === 'project-memory' && p.text) {
          pieces.push(`[Attached Project Memory: ${p.label || 'Project'}]\n${p.text}`);
        } else if (p.kind === 'file' && p.text) {
          const range = p.startLine ? `:${p.startLine}${p.endLine ? '-' + p.endLine : ''}` : '';
          pieces.push(`[Attached File: ${p.path || p.label || 'file'}${range}]\n${p.text}`);
        } else if (p.kind === 'note' && p.text) {
          pieces.push(`[Attached Note: ${p.label || 'Note'}]\n${p.text}`);
        } else if (p.kind === 'include-all' && p.text) {
          pieces.push(`[Earlier parallel answers included in context]\n${p.text}`);
        } else if (p.kind === 'image') {
          omittedImageCount++;
          pieces.push(`[Image attached earlier: ${p.label || 'picture'}; not re-sent in text history]`);
        }
      }
      if (node.text && node.text.trim()) pieces.push(node.text.trim());
      const body = pieces.join('\n\n').trim();
      if (body) rawTurns.push({ role: 'user', text: body, nodeId: node.id });
    } else if (node.kind === 'assistant' || node.kind === 'merge') {
      const who = labelForNode(node);
      if (node.agent_id) sourceAgents.add(node.agent_id);
      const stepLines = [];
      const texts = [];
      for (const b of blocks) {
        if (b.kind === 'thinking' && (b.text || '').trim()) {
          omittedThinkingCount++;
        } else if (b.kind === 'tool') {
          stepLines.push(summarizeToolBlock(b));
          carriedToolSteps++;
        } else if (b.kind === 'text' && (b.text || '').trim()) {
          texts.push(b.text.trim());
        }
      }
      if (!texts.length && node.text && node.text.trim()) texts.push(node.text.trim());
      const bodyParts = [];
      if (stepLines.length) {
        const shown = stepLines.slice(0, MAX_STEPS_PER_TURN);
        const extra = stepLines.length > shown.length ? `\n- … and ${stepLines.length - shown.length} more steps` : '';
        bodyParts.push(`(Work already performed earlier by ${who} — historical record only, do not re-run:\n${shown.map(s => '- ' + s).join('\n')}${extra})`);
      }
      if (texts.length) bodyParts.push(texts.join('\n\n'));
      if (node.status === 'cancelled') bodyParts.push('(Stopped early by the user.)');
      else if (node.status === 'failed' && node.error_text) bodyParts.push(`(Failed: ${oneLine(node.error_text, 200)})`);
      const body = bodyParts.join('\n\n').trim();
      if (body) rawTurns.push({ role: 'assistant', text: `[Answer by ${who}]\n${body}`, who, nodeId: node.id });
    }
  }

  // Ensure starts with user and merges consecutive same-role turns cleanly.
  while (rawTurns.length && rawTurns[0].role !== 'user') rawTurns.shift();
  const merged = [];
  for (const t of rawTurns) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === t.role) prev.text += '\n\n' + t.text;
    else merged.push({ ...t });
  }

  // Enforce character budget keeping the most recent whole turns.
  let used = 0;
  let start = merged.length;
  while (start > 0 && used + merged[start - 1].text.length <= budgetChars) {
    used += merged[start - 1].text.length;
    start--;
  }
  while (start < merged.length && merged[start].role !== 'user') start++;
  const kept = merged.slice(start);
  const droppedTurns = merged.slice(0, start).filter(t => t.role === 'user').length;
  if (droppedTurns > 0 && kept.length) {
    kept[0] = {
      ...kept[0],
      text: `(${droppedTurns} earlier user turn${droppedTurns === 1 ? '' : 's'} omitted to fit history budget.)\n\n${kept[0].text}`,
    };
  }
  if (kept.length && kept[kept.length - 1].role === 'user') {
    kept.push({ role: 'assistant', text: '(No reply recorded for this message.)' });
  }

  const keptUserTurns = kept.filter(t => t.role === 'user').length;
  const omissions = [];
  if (omittedThinkingCount > 0) omissions.push(`${omittedThinkingCount} private reasoning block${omittedThinkingCount === 1 ? '' : 's'}`);
  if (omittedImageCount > 0 && !targetSupportsImages) omissions.push(`${omittedImageCount} earlier image${omittedImageCount === 1 ? '' : 's'}`);
  if (droppedTurns > 0) omissions.push(`${droppedTurns} oldest turn${droppedTurns === 1 ? '' : 's'} (history budget)`);

  const receipt = {
    carriedTurns: keptUserTurns,
    carriedToolSteps,
    sourceAgents: [...sourceAgents],
    omissions,
    summary: keptUserTurns > 0
      ? `Caught up ${targetAgentName} on ${keptUserTurns} earlier turn${keptUserTurns === 1 ? '' : 's'}${omissions.length ? ` (${omissions.join(', ')} omitted)` : ''}.`
      : null,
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
    const message = t.role === 'user'
      ? { role: 'user', content: [{ type: 'text', text: t.text }], timestamp: now.getTime() }
      : { role: 'assistant', content: [{ type: 'text', text: t.text }], api: 'chattering-v2-handoff', provider: 'chattering', model: 'carried-over', usage: zeroUsage, stopReason: 'stop', timestamp: now.getTime() };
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

// Format a user message with attached context parts (project memory, files, notes, include-all).
function renderUserPartsIntoPrompt(text, parts = []) {
  const blocks = [];
  for (const p of parts || []) {
    if (!p || typeof p !== 'object') continue;
    if (p.kind === 'project-memory' && p.text) {
      blocks.push(`<project_memory label="${String(p.label || 'Project Memory').replace(/"/g, '')}">\n${p.text}\n</project_memory>`);
    } else if (p.kind === 'file' && p.text) {
      const range = p.startLine ? ` lines="${p.startLine}-${p.endLine || p.startLine}"` : '';
      blocks.push(`<attached_file path="${String(p.path || p.label || 'file').replace(/"/g, '')}"${range}>\n${p.text}\n</attached_file>`);
    } else if (p.kind === 'note' && p.text) {
      blocks.push(`<attached_note label="${String(p.label || 'Note').replace(/"/g, '')}">\n${p.text}\n</attached_note>`);
    } else if (p.kind === 'include-all' && p.text) {
      blocks.push(`<parallel_answers_context>\n${p.text}\n</parallel_answers_context>`);
    }
  }
  if (!blocks.length) return String(text || '');
  return blocks.join('\n\n') + '\n\n' + String(text || '');
}

module.exports = {
  buildHandoffContext,
  renderPromptWithHistory,
  buildPiImportLines,
  renderUserPartsIntoPrompt,
};
