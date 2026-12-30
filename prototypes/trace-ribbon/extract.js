#!/usr/bin/env node
'use strict';
// Read-only trace extractor for the Trace Ribbon prototype.
// Reads selected completed turns from ~/.local/share/chattering/v2-notebook.db,
// normalizes blocks, tool categories, unified/numbered diffs, and prior conversation
// context, and writes clean JSON bundles to ./data/raw/.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const DB_PATH = path.join(os.homedir(), '.local/share/chattering/v2-notebook.db');
const OUT_DIR = path.join(__dirname, 'data', 'raw');

const DEFAULT_TARGETS = [
  { slug: 'chattering-slash-fix', nodeId: 'n_b320f5d2ef8e9c38' },
  { slug: 'zebratts-attenborough', nodeId: 'n_a717ede96692bc2a' },
  { slug: 'dplyr2julia-tier1-fusion', nodeId: 'n_358e6b56852a0d76' },
];

function classifyTool(name, args = {}) {
  const n = String(name || '').toLowerCase();
  if (/^(edit|edit_file|replace_file_content|multi_replace_file_content|multiedit|write|write_file|write_to_file|create_file|apply_patch|patch)$/.test(n)) {
    return 'edit';
  }
  if (/^(read|read_file|view_file|view_file_outline|view_code_item|glob|grep|grep_search|find_by_name|list_dir|ls|search)$/.test(n)) {
    return 'read';
  }
  if (/^(bash|run_command|shell|exec_command|shell_command|local_shell|command_status)$/.test(n)) {
    return 'run';
  }
  if (/mcp|artifact|submit|delegate|goal|browser/.test(n)) {
    return 'deliver';
  }
  return 'run';
}

function detectError(block) {
  if (block.isError) return true;
  const out = String(block.output || '');
  const head = out.slice(0, 1500);
  if (/Command exited with code [1-9]\d*/i.test(head)) return true;
  if (/^(Error:|ERROR:|FAIL\b|SyntaxError|TypeError|AssertionError|ReferenceError|LoadError|ENOENT)/m.test(head)) return true;
  if (/Error During Test|Test Failed|tests? failed|\b[1-9]\d* failed\b/i.test(head)) return true;
  if (/invalid line range|not found|No such file or directory/i.test(head) && block.name && /read|edit/i.test(block.name)) return true;
  return false;
}

// Parse both unified (+/-) diffs (Agy) and Pi line-numbered diffs (- 84 ... / + 84 ...)
// into an array of structured diff lines with stable 0-based `idx`.
function parseDiffLines(block) {
  const rawDiff = typeof block.diff === 'string' ? block.diff : '';
  const args = block.args && typeof block.args === 'object' ? block.args : {};
  const output = String(block.output || '');

  // Starting line hint from Agy output: "starting at line 703 (+20/-0 lines)"
  let startHint = 1;
  const startMatch = output.match(/starting at line (\d+)/i);
  if (startMatch) startHint = parseInt(startMatch[1], 10) || 1;

  if (rawDiff.trim()) {
    const rawLines = rawDiff.replace(/\r\n/g, '\n').split('\n');
    const lines = [];
    let oldLine = startHint;
    let newLine = startHint;
    // Detect Pi style: lines like "  80   foo", "- 84 bar", "+ 84 baz", "     ..."
    const piNumbered = rawLines.some(l => /^([ +-])\s*(\d+)\s/.test(l));

    for (const raw of rawLines) {
      if (piNumbered) {
        if (/^\s+\.\.\.\s*$/.test(raw)) {
          lines.push({ idx: lines.length, type: 'gap', oldLine: null, newLine: null, text: '···' });
          continue;
        }
        const m = raw.match(/^([ +-])\s*(\d+)\s?(.*)$/);
        if (m) {
          const sign = m[1];
          const num = parseInt(m[2], 10);
          const text = m[3];
          if (sign === '-') {
            lines.push({ idx: lines.length, type: 'del', oldLine: num, newLine: null, text });
          } else if (sign === '+') {
            lines.push({ idx: lines.length, type: 'add', oldLine: null, newLine: num, text });
          } else {
            lines.push({ idx: lines.length, type: 'ctx', oldLine: num, newLine: num, text });
          }
          continue;
        }
      }
      if (raw.startsWith('@@')) {
        const hm = raw.match(/@@\s*-(\d+)(?:,\d+)?\s*\+(\d+)(?:,\d+)?\s*@@/);
        if (hm) {
          oldLine = parseInt(hm[1], 10);
          newLine = parseInt(hm[2], 10);
        }
        lines.push({ idx: lines.length, type: 'hunk', oldLine: null, newLine: null, text: raw });
      } else if (raw.startsWith('+++') || raw.startsWith('---')) {
        continue;
      } else if (raw.startsWith('+')) {
        lines.push({ idx: lines.length, type: 'add', oldLine: null, newLine: newLine++, text: raw.slice(1) });
      } else if (raw.startsWith('-')) {
        lines.push({ idx: lines.length, type: 'del', oldLine: oldLine++, newLine: null, text: raw.slice(1) });
      } else {
        const text = raw.startsWith(' ') ? raw.slice(1) : raw;
        lines.push({ idx: lines.length, type: 'ctx', oldLine: oldLine++, newLine: newLine++, text });
      }
    }
    return lines;
  }

  // Fallback for write / write_file (brand-new file content in args.content / args.Content)
  const content = args.content || args.Content || '';
  if (typeof content === 'string' && content.length > 0) {
    const rawLines = content.replace(/\r\n/g, '\n').split('\n');
    const maxLines = 160;
    const sliced = rawLines.slice(0, maxLines);
    const lines = sliced.map((text, i) => ({
      idx: i,
      type: 'add',
      oldLine: null,
      newLine: i + 1,
      text,
    }));
    if (rawLines.length > maxLines) {
      lines.push({
        idx: lines.length,
        type: 'gap',
        oldLine: null,
        newLine: null,
        text: `··· ${rawLines.length - maxLines} more lines in new file (${rawLines.length} lines total) ···`,
      });
    }
    return lines;
  }

  return [];
}

function shortPath(p, cwd) {
  const s = String(p || '');
  if (!s) return '';
  if (cwd && s.startsWith(cwd + '/')) return s.slice(cwd.length + 1);
  return s.replace(/^\/home\/[^/]+\//, '~/');
}

function extractTarget(block, cwd) {
  const args = block.args && typeof block.args === 'object' ? block.args : {};
  const fp = args.Path || args.path || args.file_path || args.TargetFile || args.AbsolutePath;
  if (fp) {
    let label = shortPath(fp, cwd);
    if (args.StartLine || args.EndLine) label += `:${args.StartLine || 1}-${args.EndLine || ''}`;
    else if (args.offset || args.limit) label += `:${args.offset || 1}+${args.limit || ''}`;
    return label;
  }
  const cmd = args.CommandLine || args.command;
  if (cmd) return String(cmd).replace(/\s+/g, ' ').trim().slice(0, 120);
  if (args.ToolName) return `${args.ServerName || 'mcp'}:${args.ToolName}`;
  if (block.summary) return shortPath(block.summary, cwd).slice(0, 120);
  return block.name || 'step';
}

function redactSecrets(text) {
  let s = String(text || '');
  // Defensive hygiene in case any tool output echoed a bearer/key pattern
  s = s.replace(/(Bearer\s+)[A-Za-z0-9._-]{16,}/gi, '$1[REDACTED]');
  s = s.replace(/(sk-[A-Za-z0-9_-]{16,})/g, '[REDACTED_KEY]');
  return s;
}

function trimPromptKeepEnds(text, maxChars = 11000) {
  const s = redactSecrets(text || '');
  if (s.length <= maxChars) return s;
  const headLen = Math.floor(maxChars * 0.28);
  const tailLen = maxChars - headLen;
  return `${s.slice(0, headLen)}\n\n… [${s.length - maxChars} middle chars omitted] …\n\n${s.slice(-tailLen)}`;
}

function extractTrace(db, slug, nodeId) {
  const node = db.prepare(`
    SELECT n.*, c.title, c.cwd, c.project_id
    FROM nodes n JOIN conversations c ON c.id = n.conversation_id
    WHERE n.id = ?
  `).get(nodeId);
  if (!node) throw new Error(`Node not found: ${nodeId}`);

  // Walk up to 6 ancestor messages for generous conversational context
  const ancestors = [];
  let cur = node.parent_id;
  for (let i = 0; i < 6 && cur; i++) {
    const p = db.prepare('SELECT id, parent_id, kind, text, created_at FROM nodes WHERE id = ?').get(cur);
    if (!p) break;
    const budget = i === 0 ? 11000 : 4500;
    ancestors.unshift({
      id: p.id,
      kind: p.kind,
      createdAt: p.created_at,
      text: trimPromptKeepEnds(p.text || '', budget),
      fullLength: (p.text || '').length,
    });
    cur = p.parent_id;
  }

  const rawBlocks = JSON.parse(node.blocks_json || '[]');
  const steps = [];
  let pendingThinking = [];
  let pendingEvents = [];
  let stepIndex = 0;

  for (let i = 0; i < rawBlocks.length; i++) {
    const b = rawBlocks[i];
    if (!b || typeof b !== 'object') continue;
    if (b.kind === 'thinking') {
      const t = redactSecrets(b.text || '').trim();
      if (t) pendingThinking.push(t);
      continue;
    }
    if (b.kind === 'compaction') {
      pendingEvents.push('compaction');
      continue;
    }
    if (b.kind === 'text') {
      const t = redactSecrets(b.text || '').trim();
      if (t && i < rawBlocks.length - 1) {
        pendingThinking.push('[Interim reply to user]: ' + t);
      }
      continue;
    }
    if (b.kind === 'tool') {
      stepIndex++;
      const args = b.args && typeof b.args === 'object' ? b.args : {};
      const baseCat = classifyTool(b.name, args);
      const isErr = detectError(b);
      const diffLines = baseCat === 'edit' ? parseDiffLines(b) : [];
      const addCount = diffLines.filter(l => l.type === 'add').length;
      const delCount = diffLines.filter(l => l.type === 'del').length;

      // Trim massive write_file content in args display since diffLines carries it cleanly
      const cleanArgs = {};
      for (const [k, v] of Object.entries(args)) {
        if (typeof v === 'string' && v.length > 4000) {
          cleanArgs[k] = redactSecrets(v.slice(0, 4000)) + `\n… [${v.length - 4000} more chars]`;
        } else if (typeof v === 'string') {
          cleanArgs[k] = redactSecrets(v);
        } else {
          cleanArgs[k] = v;
        }
      }

      const filePath = args.Path || args.path || args.file_path || args.TargetFile || args.AbsolutePath || null;

      steps.push({
        id: `S${stepIndex}`,
        stepNum: stepIndex,
        callId: b.callId || `call_${stepIndex}`,
        toolName: b.name || 'tool',
        category: baseCat,
        isError: isErr,
        target: extractTarget(b, node.cwd),
        filePath: filePath ? shortPath(filePath, node.cwd) : null,
        thinkingBefore: pendingThinking.join('\n\n'),
        hadCompactionBefore: pendingEvents.includes('compaction'),
        args: cleanArgs,
        output: redactSecrets(String(b.output || '')).slice(0, 6000),
        outputFullLength: String(b.output || '').length,
        diffStats: diffLines.length ? { add: addCount, del: delCount, lines: diffLines.length } : null,
        diffLines,
      });
      pendingThinking = [];
      pendingEvents = [];
    }
  }

  const trailingThinking = pendingThinking.join('\n\n');
  const userMessage = ancestors.length ? ancestors[ancestors.length - 1] : null;
  const priorTurns = ancestors.slice(0, -1);

  return {
    slug,
    nodeId: node.id,
    conversationId: node.conversation_id,
    project: path.basename(node.cwd || '') || 'unknown',
    cwd: node.cwd || '',
    title: node.title || slug,
    agentId: node.agent_id || '',
    modelLabel: node.model_label || node.model_id || '',
    createdAt: node.created_at,
    finishedAt: node.finished_at,
    priorTurns,
    userPrompt: userMessage ? userMessage.text : '',
    finalAnswer: redactSecrets(node.text || '').slice(0, 6000),
    trailingThinking,
    stats: {
      totalSteps: steps.length,
      reads: steps.filter(s => s.category === 'read').length,
      edits: steps.filter(s => s.category === 'edit').length,
      runs: steps.filter(s => s.category === 'run').length,
      delivers: steps.filter(s => s.category === 'deliver').length,
      errors: steps.filter(s => s.isError).length,
      diffLines: steps.reduce((acc, s) => acc + s.diffLines.length, 0),
    },
    steps,
  };
}

function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const db = new DatabaseSync(DB_PATH, { open: true, readOnly: true });
  try {
    for (const t of DEFAULT_TARGETS) {
      const trace = extractTrace(db, t.slug, t.nodeId);
      const outPath = path.join(OUT_DIR, `${t.slug}.json`);
      fs.writeFileSync(outPath, JSON.stringify(trace, null, 2));
      console.log(`Extracted ${t.slug}: ${trace.stats.totalSteps} steps (${trace.stats.reads} read, ${trace.stats.edits} edit, ${trace.stats.runs} run, ${trace.stats.errors} err, ${trace.stats.diffLines} diff lines) -> ${outPath}`);
    }
  } finally {
    db.close();
  }
}

if (require.main === module) main();
module.exports = { extractTrace, parseDiffLines, classifyTool };
