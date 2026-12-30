'use strict';
// Read-only external session scanner & parser — runs inside the person's Hands
// worker (under their own OS account) so Linux permissions govern every read.
//
// Highlights:
//   - Incremental scanning via `knownMap` (skips unchanged mtimeMs + sizeBytes)
//   - High default limit (500 per agent) so full history is available
//   - Branch-preserving Pi JSONL tree parser (keeps edits, branches, fan-outs)
//   - Full read-only parsers for Pi, Antigravity, Codex, Claude Code, and Muse

const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const agyTranscript = require('./adapters/agy-transcript.js');
const codexTranscript = require('./adapters/codex-transcript.js');
const museTranscript = require('./adapters/muse-transcript.js');
const { normalizeUsage } = require('../protocol/schema.js');
const { summarizeArgs } = require('./adapters/base.js');

function homeDir(env = process.env) {
  return (env && env.HOME) || process.env.HOME || os.homedir();
}

function projectNameOf(cwd) {
  if (!cwd) return '';
  const m = /\/Projects\/([^/]+)/.exec(cwd);
  return m ? m[1] : path.basename(cwd);
}

function stripInjectedXmlWrappers(text) {
  let s = String(text || '');
  // Strip auto-injected v2 prompt wrappers so external-session titles & previews
  // reflect the user's actual message rather than `<project_memory>` XML headers.
  s = s.replace(/<!--\s*chattering-mode\b[\s\S]*?<!--\s*\/chattering-mode\s*-->/g, ' ');
  s = s.replace(/<!--\s*chattering-v2-history\s*-->[\s\S]*?<!--\s*\/chattering-v2-history\s*-->/g, ' ');
  s = s.replace(/<(project_memory|attached_context|attached_file|attached_note|parallel_answers_context)\b[^>]*>[\s\S]*?<\/\1>/g, ' ');
  s = s.replace(/<!--[\s\S]*?-->/g, ' ');
  return s;
}

function cleanTitle(text, fallback = 'Untitled conversation') {
  const s = stripInjectedXmlWrappers(text)
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return fallback;
  return s.length > 76 ? s.slice(0, 75) + '…' : s;
}

function cleanPreview(text, max = 160) {
  const s = stripInjectedXmlWrappers(text)
    .replace(/\s+/g, ' ')
    .trim();
  return s ? s.slice(0, max) : String(text || '').slice(0, max);
}

function extractTextContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map(b => (b && b.type === 'text' ? b.text : ''))
    .filter(Boolean)
    .join('\n');
}

async function collectFiles(dir, matchFn, { maxDepth = 4, limit = 5000 } = {}) {
  const found = [];
  async function walk(cur, depth) {
    if (depth > maxDepth) return;
    let entries;
    try { entries = await fsp.readdir(cur, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(cur, e.name);
      if (e.isDirectory()) {
        if (e.name === 'subagent' || e.name.startsWith('.')) continue;
        await walk(full, depth + 1);
      } else if (e.isFile() && matchFn(full, e.name)) {
        try {
          const st = await fsp.stat(full);
          if (st.size > 0) {
            let mtimeMs = Math.round(st.mtimeMs);
            if (full.endsWith('.db')) {
              try {
                const wal = await fsp.stat(full + '-wal');
                if (Math.round(wal.mtimeMs) > mtimeMs) mtimeMs = Math.round(wal.mtimeMs);
              } catch {}
            }
            found.push({ full, name: e.name, mtimeMs, sizeBytes: st.size });
          }
        } catch {}
      }
    }
  }
  await walk(dir, 0);
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, limit);
}

// Read JSONL records incrementally from the start of a session file up to
// `maxBytes` (2 MB default), stopping as soon as `onRecord(rec)` returns true.
// Unlike a fixed 16 KB buffer, this handles Turn 1 lines carrying a ~100K-token
// `<project_memory>` (~400 KB) cleanly without truncating mid-JSON.
async function scanJsonlHead(file, onRecord, { maxBytes = 2 * 1024 * 1024, chunkSize = 65536 } = {}) {
  const fh = await fsp.open(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(chunkSize);
    let pos = 0;
    let partial = '';
    while (pos < maxBytes) {
      const want = Math.min(chunkSize, maxBytes - pos);
      const { bytesRead } = await fh.read(buf, 0, want, pos);
      if (bytesRead <= 0) break;
      pos += bytesRead;
      partial += buf.subarray(0, bytesRead).toString('utf8');
      let nl;
      while ((nl = partial.indexOf('\n')) >= 0) {
        const line = partial.slice(0, nl).replace(/\r$/, '');
        partial = partial.slice(nl + 1);
        if (!line.trim()) continue;
        let rec;
        try { rec = JSON.parse(line); } catch { continue; }
        if (onRecord(rec) === true) return;
      }
      if (bytesRead < want) break;
    }
    if (partial.trim()) {
      try { onRecord(JSON.parse(partial)); } catch {}
    }
  } finally {
    await fh.close();
  }
}

async function peekPiJsonl(file) {
  let cwd = '', firstUser = '', sessionId = path.basename(file, '.jsonl');
  await scanJsonlHead(file, rec => {
    if (rec.type === 'session') {
      if (rec.cwd) cwd = rec.cwd;
      if (rec.id) sessionId = rec.id;
    } else if (rec.type === 'message' && rec.message && rec.message.role === 'user' && !firstUser) {
      firstUser = extractTextContent(rec.message.content);
    }
    return Boolean(cwd && firstUser);
  });
  return { cwd, title: cleanTitle(firstUser, path.basename(file, '.jsonl')), preview: cleanPreview(firstUser, 160), sessionId };
}

async function peekClaudeJsonl(file) {
  let cwd = '', firstUser = '', sessionId = path.basename(file, '.jsonl');
  await scanJsonlHead(file, rec => {
    if (rec.cwd && !cwd) cwd = rec.cwd;
    if (rec.sessionId) sessionId = rec.sessionId;
    if (rec.isSidechain) return false;
    if (rec.type === 'user' && !rec.isMeta && rec.message && !firstUser) {
      firstUser = extractTextContent(rec.message.content);
    }
    return Boolean(cwd && firstUser);
  });
  return { cwd, title: cleanTitle(firstUser, 'Claude conversation'), preview: cleanPreview(firstUser, 160), sessionId };
}

// Incremental scan: skips re-parsing files whose (mtimeMs, sizeBytes) match `knownMap`.
async function scanExternalFiles(env = process.env, { perAgentLimit = 500, knownMap = {} } = {}) {
  const h = homeDir(env);
  const entries = [];
  let unchanged = 0;

  const isUnchanged = (sourceKey, f) => {
    const k = knownMap && knownMap[sourceKey];
    return !!(k && Number(k.mtimeMs) === f.mtimeMs && Number(k.sizeBytes) === f.sizeBytes);
  };

  // 1. Pi sessions
  const piDir = path.join(env.PI_CODING_AGENT_DIR || path.join(h, '.pi', 'agent'), 'sessions');
  const piFiles = await collectFiles(piDir, (full, name) => name.endsWith('.jsonl') && !name.includes('.merged'), { maxDepth: 3, limit: perAgentLimit });
  for (const f of piFiles) {
    const sourceKey = `pi:${f.full}`;
    if (isUnchanged(sourceKey, f)) { unchanged++; continue; }
    try {
      const info = await peekPiJsonl(f.full);
      entries.push({
        sourceKey,
        harness: 'pi',
        sourcePath: f.full,
        title: info.title,
        cwd: info.cwd,
        projectId: projectNameOf(info.cwd),
        mtimeMs: f.mtimeMs,
        sizeBytes: f.sizeBytes,
        preview: info.preview,
        updatedAt: new Date(f.mtimeMs).toISOString(),
      });
    } catch {}
  }

  // 2. Antigravity conversations (.db) — default + alternate ~/.gemini-accounts/<acct>
  const agyRoots = [{ accountId: 'default', dir: path.join(h, '.gemini', 'antigravity-cli', 'conversations') }];
  try {
    for (const d of fs.readdirSync(path.join(h, '.gemini-accounts'), { withFileTypes: true })) {
      if (d.isDirectory() && !d.name.startsWith('.')) {
        agyRoots.push({ accountId: d.name, dir: path.join(h, '.gemini-accounts', d.name, 'conversations') });
      }
    }
  } catch {}
  for (const { accountId, dir: agyDir } of agyRoots) {
    const agyFiles = await collectFiles(agyDir, (full, name) => name.endsWith('.db'), { maxDepth: 1, limit: perAgentLimit });
    for (const f of agyFiles) {
      const sourceKey = `agy:${f.full}`;
      if (isUnchanged(sourceKey, f)) { unchanged++; continue; }
      try {
        const parsed = agyTranscript.parseAgyConversation(f.full, { mtimeMs: f.mtimeMs });
        const firstUser = (parsed.messages || []).find(m => m.role === 'user' && m.text);
        const cwd = (parsed.meta && parsed.meta.cwd) || '';
        entries.push({
          sourceKey,
          harness: 'agy',
          accountId,
          sourcePath: f.full,
          title: cleanTitle((parsed.meta && parsed.meta.title) || (firstUser && firstUser.text), path.basename(f.full, '.db').slice(0, 12)),
          cwd,
          projectId: projectNameOf(cwd),
          mtimeMs: f.mtimeMs,
          sizeBytes: f.sizeBytes,
          messageCount: (parsed.messages || []).length,
          preview: firstUser ? cleanPreview(firstUser.text, 160) : '',
          updatedAt: new Date(f.mtimeMs).toISOString(),
        });
      } catch {}
    }
  }

  // 3. Codex sessions — default + alternate ~/.codex-accounts/<acct>
  const codexRoots = [{ accountId: 'default', dir: path.join(env.CODEX_HOME || path.join(h, '.codex'), 'sessions') }];
  try {
    for (const d of fs.readdirSync(path.join(h, '.codex-accounts'), { withFileTypes: true })) {
      if (d.isDirectory() && !d.name.startsWith('.')) {
        codexRoots.push({ accountId: d.name, dir: path.join(h, '.codex-accounts', d.name, 'sessions') });
      }
    }
  } catch {}
  for (const { accountId, dir: codexDir } of codexRoots) {
    const codexFiles = await collectFiles(codexDir, (full, name) => /^rollout-.*\.(jsonl|json)$/.test(name), { maxDepth: 4, limit: perAgentLimit });
    for (const f of codexFiles) {
      const sourceKey = `codex:${f.full}`;
      if (isUnchanged(sourceKey, f)) { unchanged++; continue; }
      try {
        const parsed = await codexTranscript.parseCodexRollout(f.full, { mtimeMs: f.mtimeMs });
        const firstUser = (parsed.messages || []).find(m => m.role === 'user' && m.text);
        const cwd = (parsed.meta && parsed.meta.cwd) || '';
        entries.push({
          sourceKey,
          harness: 'codex',
          accountId,
          sourcePath: f.full,
          title: cleanTitle(firstUser && firstUser.text, 'Codex conversation'),
          cwd,
          projectId: projectNameOf(cwd),
          mtimeMs: f.mtimeMs,
          sizeBytes: f.sizeBytes,
          messageCount: (parsed.messages || []).length,
          preview: firstUser ? cleanPreview(firstUser.text, 160) : '',
          updatedAt: new Date(f.mtimeMs).toISOString(),
        });
      } catch {}
    }
  }

  // 4. Claude Code sessions — default + alternate ~/.claude-accounts/<acct>
  const claudeRoots = [{ accountId: 'default', dir: path.join(h, '.claude', 'projects') }];
  try {
    for (const d of fs.readdirSync(path.join(h, '.claude-accounts'), { withFileTypes: true })) {
      if (d.isDirectory() && !d.name.startsWith('.')) {
        claudeRoots.push({ accountId: d.name, dir: path.join(h, '.claude-accounts', d.name, 'projects') });
      }
    }
  } catch {}
  for (const { accountId, dir: claudeDir } of claudeRoots) {
    const claudeFiles = await collectFiles(claudeDir, (full, name) => name.endsWith('.jsonl') && !name.startsWith('agent-'), { maxDepth: 3, limit: perAgentLimit });
    for (const f of claudeFiles) {
      const sourceKey = `claude:${f.full}`;
      if (isUnchanged(sourceKey, f)) { unchanged++; continue; }
      try {
        const info = await peekClaudeJsonl(f.full);
        entries.push({
          sourceKey,
          harness: 'claude',
          accountId,
          sourcePath: f.full,
          title: info.title,
          cwd: info.cwd,
          projectId: projectNameOf(info.cwd),
          mtimeMs: f.mtimeMs,
          sizeBytes: f.sizeBytes,
          preview: info.preview,
          updatedAt: new Date(f.mtimeMs).toISOString(),
        });
      } catch {}
    }
  }

  // 5. Muse Code sessions — default + alternate ~/.muse-accounts/<acct>
  const museRoots = [{ accountId: 'default', dir: museTranscript.museSessionsDir(env, h) }];
  try {
    for (const d of fs.readdirSync(path.join(h, '.muse-accounts'), { withFileTypes: true })) {
      if (d.isDirectory() && !d.name.startsWith('.')) {
        museRoots.push({ accountId: d.name, dir: path.join(h, '.muse-accounts', d.name, 'data', 'muse', 'sessions') });
        museRoots.push({ accountId: d.name, dir: path.join(h, '.muse-accounts', d.name, 'sessions') });
      }
    }
  } catch {}
  for (const { accountId, dir: museDir } of museRoots) {
    const museFiles = await collectFiles(museDir, (full, name) => name === 'session.jsonl' && !full.includes('/subagent/'), { maxDepth: 5, limit: perAgentLimit });
    for (const f of museFiles) {
      const sourceKey = `muse:${f.full}`;
      if (isUnchanged(sourceKey, f)) { unchanged++; continue; }
      try {
        const parsed = await museTranscript.parseMuseSession(f.full);
        const firstUser = (parsed.messages || []).find(m => m.role === 'user' && m.text);
        const cwd = (parsed.meta && parsed.meta.cwd) || '';
        entries.push({
          sourceKey,
          harness: 'muse',
          accountId,
          sourcePath: f.full,
          title: cleanTitle(firstUser && firstUser.text, 'Muse conversation'),
          cwd,
          projectId: projectNameOf(cwd),
          mtimeMs: f.mtimeMs,
          sizeBytes: f.sizeBytes,
          messageCount: (parsed.messages || []).length,
          preview: firstUser ? cleanPreview(firstUser.text, 160) : '',
          updatedAt: new Date(f.mtimeMs).toISOString(),
        });
      } catch {}
    }
  }

  return { entries, scanned: entries.length + unchanged, changed: entries.length, unchanged };
}

function piThinkingToEffort(lvl) {
  const s = String(lvl || '').toLowerCase().trim();
  if (!s) return null;
  if (s === 'off' || s === 'minimal' || s === 'low') return 'quick';
  if (s === 'medium') return 'normal';
  if (s === 'high' || s === 'xhigh') return 'deep';
  if (s === 'max') return 'max';
  return null;
}

// Branch-preserving Pi JSONL tree parser: keeps every edit, branch, and
// parallel multi-model reply intact instead of flattening into a straight line.
async function parsePiFullTree(file) {
  const raw = await fsp.readFile(file, 'utf8');
  let cwd = '', sessionId = path.basename(file, '.jsonl');
  let currentThinking = null;
  let currentModeKey = '';
  const rawParentById = new Map();
  const keptById = new Map();
  const nodes = [];
  let lastKeptEntryId = null;

  function resolveParentMessage(parentId) {
    let cur = parentId || null;
    const seen = new Set();
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      if (keptById.has(cur)) return cur;
      cur = rawParentById.get(cur) || null;
    }
    return null;
  }

  let syntheticIdx = 0;
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (rec.type === 'session') {
      if (rec.cwd) cwd = rec.cwd;
      if (rec.id) sessionId = rec.id;
      continue;
    }
    const entryId = rec.id || `e_${++syntheticIdx}`;
    const hasExplicitParent = Object.prototype.hasOwnProperty.call(rec, 'parentId');
    rawParentById.set(entryId, hasExplicitParent ? (rec.parentId || null) : lastKeptEntryId);

    if (rec.type === 'thinking_level_change' && rec.thinkingLevel) {
      currentThinking = piThinkingToEffort(rec.thinkingLevel);
      continue;
    }
    if (rec.type === 'custom') {
      if (rec.customType === 'mode-switch') {
        const modeName = (rec.data && (rec.data.mode || rec.data.key)) || '';
        if (modeName) currentModeKey = String(modeName);
      }
      continue;
    }

    if (rec.type === 'compaction') {
      const parentEntryId = hasExplicitParent ? resolveParentMessage(rec.parentId) : lastKeptEntryId;
      const summary = String(rec.summary || rec.text || 'Pi compacted earlier conversation history.').trim();
      const node = {
        entryId,
        parentEntryId,
        role: 'assistant',
        text: '',
        blocks: [{
          kind: 'compaction',
          summary,
          beforeTokens: Number(rec.tokensBefore || 0),
          source: 'pi-compaction',
        }],
      };
      nodes.push(node);
      keptById.set(entryId, node);
      lastKeptEntryId = entryId;
      continue;
    }

    if (rec.type !== 'message' || !rec.message) continue;
    const m = rec.message;
    const parentEntryId = hasExplicitParent ? resolveParentMessage(rec.parentId) : lastKeptEntryId;

    if (m.role === 'user') {
      const text = extractTextContent(m.content);
      if (text.trim()) {
        const node = { entryId, parentEntryId, role: 'user', text };
        nodes.push(node);
        keptById.set(entryId, node);
        lastKeptEntryId = entryId;
      }
    } else if (m.role === 'assistant') {
      const blocks = [];
      let fullText = '';
      for (const c of Array.isArray(m.content) ? m.content : []) {
        if (!c) continue;
        if (c.type === 'thinking' && c.thinking) blocks.push({ kind: 'thinking', text: c.thinking });
        else if (c.type === 'text' && c.text) {
          fullText += (fullText ? '\n\n' : '') + c.text;
          blocks.push({ kind: 'text', text: c.text });
        } else if (c.type === 'toolCall') {
          const toolArgs = c.arguments || {};
          blocks.push({ kind: 'tool', callId: c.id, name: c.name, args: toolArgs, summary: summarizeArgs(c.name, toolArgs), output: '', done: true });
        }
      }
      if (fullText || blocks.length) {
        const fullModelId = m.provider && m.model ? `${m.provider}/${m.model}` : m.model || null;
        const usage = m.usage && typeof m.usage === 'object'
          ? normalizeUsage(m.usage, { agentId: 'pi', modelId: fullModelId, source: 'pi-jsonl' })
          : null;
        const node = {
          entryId,
          parentEntryId,
          role: 'assistant',
          text: fullText,
          blocks,
          modelId: fullModelId,
          ...(currentThinking ? { effort: currentThinking } : {}),
          ...(usage ? { usage } : {}),
        };
        nodes.push(node);
        keptById.set(entryId, node);
        lastKeptEntryId = entryId;
      }
    } else if (m.role === 'toolResult') {
      // Attach tool output to the nearest ancestor assistant message matching toolCallId.
      const parentNode = parentEntryId ? keptById.get(parentEntryId) : null;
      const target = parentNode && parentNode.role === 'assistant'
        ? parentNode
        : [...nodes].reverse().find(n => n.role === 'assistant');
      if (target && Array.isArray(target.blocks)) {
        const tool = target.blocks.find(b => b.kind === 'tool' && b.callId === m.toolCallId);
        if (tool) {
          tool.output = extractTextContent(m.content).slice(0, 6000);
          tool.isError = !!m.isError;
          if (m.details && typeof m.details.diff === 'string' && m.details.diff) {
            tool.diff = m.details.diff.slice(0, 16000);
          }
        }
      }
    }
  }

  return {
    meta: {
      cwd,
      sessionId,
      headEntryId: lastKeptEntryId,
      ...(currentModeKey ? { modeKey: currentModeKey } : {}),
      ...(currentThinking ? { effort: currentThinking } : {}),
    },
    isTree: true,
    nodes,
    messages: nodes,
  };
}

async function parseClaudeFull(file) {
  const raw = await fsp.readFile(file, 'utf8');
  let cwd = '', sessionId = path.basename(file, '.jsonl');
  const messages = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (rec.cwd && !cwd) cwd = rec.cwd;
    if (rec.sessionId) sessionId = rec.sessionId;
    if (rec.isSidechain) continue;
    if (rec.type === 'system' && rec.subtype === 'compact_boundary') {
      const preTok = Number((rec.compactMetadata && rec.compactMetadata.preTokens) || 0);
      const prev = messages[messages.length - 1];
      const block = {
        kind: 'compaction',
        summary: String(rec.summary || 'Claude Code compacted earlier conversation history.'),
        beforeTokens: preTok,
        source: 'claude-compact',
      };
      if (prev && prev.role === 'assistant') {
        prev.blocks = [...(prev.blocks || []), block];
      } else {
        messages.push({ role: 'assistant', text: '', blocks: [block], modelId: null });
      }
      continue;
    }
    if (rec.type === 'user' && !rec.isMeta && rec.message) {
      if (rec.isCompactSummary) {
        const sumText = extractTextContent(rec.message.content).trim();
        const prev = messages[messages.length - 1];
        if (sumText && prev && prev.role === 'assistant' && Array.isArray(prev.blocks)) {
          const cb = [...prev.blocks].reverse().find(b => b && b.kind === 'compaction');
          if (cb) { cb.summary = sumText; continue; }
        }
      }
      const content = rec.message.content;
      if (Array.isArray(content) && content.every(c => c && c.type === 'tool_result')) {
        const prev = messages[messages.length - 1];
        if (prev && prev.role === 'assistant') {
          for (const tr of content) {
            const tool = (prev.blocks || []).find(b => b.kind === 'tool' && b.callId === tr.tool_use_id);
            if (tool) {
              tool.output = extractTextContent(tr.content).slice(0, 6000);
              tool.isError = !!tr.is_error;
            }
          }
        }
      } else {
        const text = extractTextContent(content);
        if (text.trim()) messages.push({ role: 'user', text });
      }
    } else if (rec.type === 'assistant' && rec.message) {
      const m = rec.message;
      const blocks = [];
      let fullText = '';
      for (const c of Array.isArray(m.content) ? m.content : []) {
        if (!c) continue;
        if (c.type === 'thinking' && c.thinking) blocks.push({ kind: 'thinking', text: c.thinking });
        else if (c.type === 'text' && c.text) {
          fullText += (fullText ? '\n\n' : '') + c.text;
          blocks.push({ kind: 'text', text: c.text });
        } else if (c.type === 'tool_use') {
          const toolArgs = c.input || {};
          blocks.push({ kind: 'tool', callId: c.id, name: c.name, args: toolArgs, summary: summarizeArgs(c.name, toolArgs), output: '', done: true });
        }
      }
      if (fullText || blocks.length) {
        const callUsage = m.usage && typeof m.usage === 'object'
          ? normalizeUsage(m.usage, { agentId: 'claude', modelId: m.model || null, source: 'claude-jsonl' })
          : null;
        const prev = messages[messages.length - 1];
        if (prev && prev.role === 'assistant') {
          if (fullText) prev.text = prev.text ? `${prev.text}\n\n${fullText}` : fullText;
          prev.blocks = [...(prev.blocks || []), ...blocks];
          if (m.model) prev.modelId = m.model;
          if (callUsage) prev.usage = callUsage;
        } else {
          messages.push({ role: 'assistant', text: fullText, blocks, modelId: m.model || null, ...(callUsage ? { usage: callUsage } : {}) });
        }
      }
    }
  }
  return { meta: { cwd, sessionId }, isTree: false, messages };
}

function collapseFlatMessages(flatMessages, harness) {
  const turns = [];
  let curAssistant = null;
  const toolById = new Map();
  let prevTurnCtx = 0;
  const flush = () => {
    if (!curAssistant) return;
    if (curAssistant.usage && curAssistant.usage.contextTokens > 0) {
      if (prevTurnCtx > 0 && curAssistant.usage.contextDelta == null) {
        curAssistant.usage = { ...curAssistant.usage, contextDelta: curAssistant.usage.contextTokens - prevTurnCtx };
      }
      prevTurnCtx = curAssistant.usage.contextTokens;
    }
    turns.push(curAssistant);
    curAssistant = null;
  };
  const applyUsage = (target, rawU, modelId) => {
    if (!rawU || typeof rawU !== 'object') return;
    const norm = normalizeUsage(rawU, { agentId: harness, modelId: modelId || target.modelId || null });
    if (norm) target.usage = norm;
  };
  for (const m of flatMessages || []) {
    if (!m) continue;
    if (m.role === 'user') {
      flush();
      if (String(m.text || '').trim()) turns.push({ role: 'user', text: String(m.text) });
    } else if (m.role === 'compaction' || (m.role === 'event' && m.customType === 'compaction')) {
      curAssistant ||= { role: 'assistant', text: '', blocks: [], modelId: m.model || null };
      curAssistant.blocks.push({
        kind: 'compaction',
        summary: String(m.text || 'Compacted earlier conversation history.'),
        beforeTokens: Number(m.beforeTokens || 0),
        afterTokens: Number(m.afterTokens || 0),
        stepIdx: m.stepIdx != null ? Number(m.stepIdx) : undefined,
        preservedUserCount: Number(m.preservedUserCount || 0),
        tasksCount: Number(m.tasksCount || 0),
        fileDiffsCount: Number(m.fileDiffsCount || 0),
        source: m.source || `${harness}-compact`,
      });
    } else if (m.role === 'usage') {
      if (curAssistant) {
        if (m.model && !curAssistant.modelId) curAssistant.modelId = m.model;
        applyUsage(curAssistant, m.usage, m.model);
      } else if (turns.length && turns[turns.length - 1].role === 'assistant') {
        applyUsage(turns[turns.length - 1], m.usage, m.model);
      }
    } else if (m.role === 'thinking') {
      curAssistant ||= { role: 'assistant', text: '', blocks: [], modelId: m.model || null };
      if (m.model && !curAssistant.modelId) curAssistant.modelId = m.model;
      if (m.usage) applyUsage(curAssistant, m.usage, m.model);
      if (m.text) curAssistant.blocks.push({ kind: 'thinking', text: String(m.text) });
    } else if (m.role === 'tool') {
      curAssistant ||= { role: 'assistant', text: '', blocks: [], modelId: m.model || null };
      let synthArgs = {};
      let synthName = m.name || 'tool';
      if (m.artifact && m.artifact.kind === 'files' && m.artifact.path) {
        synthName = 'artifact';
        synthArgs = {
          path: m.artifact.path,
          title: m.artifact.title || '',
          type: m.artifact.type || 'auto',
          ...(m.artifact.requestFeedback ? { requestFeedback: true } : {}),
        };
      } else if (m.artifact && m.artifact.kind === 'widget') {
        synthName = 'show';
        synthArgs = { title: m.artifact.title || '' };
      } else if (m.path) {
        synthArgs = {
          path: m.path,
          ...(m.overwrite ? { Overwrite: true } : {}),
          ...(m.append ? { Append: true } : {}),
        };
      }
      // Preserve full shell commands and structured arguments from native transcripts
      // instead of clipping them down to a 200-char summary.
      const lowerTool = String(synthName || '').toLowerCase();
      if (/^(bash|shell|run_command|exec_command|shell_command|local_shell)$/.test(lowerTool)) {
        if (!synthArgs.command && !synthArgs.CommandLine && m.text) {
          synthArgs = { ...synthArgs, command: String(m.text) };
        }
      } else if (m.text && !m.artifact) {
        const trimmed = String(m.text).trim();
        if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
          try {
            const parsedObj = JSON.parse(trimmed);
            if (parsedObj && typeof parsedObj === 'object' && !Array.isArray(parsedObj)) {
              synthArgs = { ...parsedObj, ...synthArgs };
            }
          } catch {}
        } else if (!Object.keys(synthArgs).length && trimmed) {
          synthArgs = { input: trimmed };
        }
      }
      const b = {
        kind: 'tool',
        callId: m.id || '',
        name: synthName,
        args: synthArgs,
        ...(Array.isArray(m.paths) && m.paths.length ? { paths: m.paths.slice(0, 24) } : {}),
        ...(m.diff ? { diff: m.diff } : {}),
        ...(m.diffStats ? { diffStats: m.diffStats } : {}),
        ...(m.artifact ? { artifact: m.artifact } : {}),
        ...(m.subagent ? {
          subagents: [{
            id: m.subagent.id || m.id || 'sub',
            title: m.subagent.role || m.subagent.type || 'Subagent',
            role: m.subagent.type || '',
            status: 'completed',
            thinking: '',
            text: '',
            steps: [],
            summary: String(m.subagent.prompt || '').slice(0, 600),
            sessionId: m.subagent.id || null,
          }],
        } : {}),
        summary: String(m.summary || summarizeArgs(synthName, synthArgs) || m.text || '').slice(0, 200),
        output: '',
        done: true,
      };
      curAssistant.blocks.push(b);
      if (m.id) toolById.set(m.id, b);
    } else if (m.role === 'toolresult') {
      const b = m.tid ? toolById.get(m.tid) : null;
      if (b) {
        b.output = String(m.text || '').slice(0, 6000);
        b.isError = !!m.err;
      }
    } else if (m.role === 'assistant') {
      curAssistant ||= { role: 'assistant', text: '', blocks: [], modelId: m.model || null };
      if (m.model) curAssistant.modelId = m.model;
      if (m.usage) applyUsage(curAssistant, m.usage, m.model);
      if (m.text) {
        curAssistant.text += (curAssistant.text ? '\n\n' : '') + String(m.text);
        curAssistant.blocks.push({ kind: 'text', text: String(m.text) });
      }
    }
  }
  flush();
  return turns.map(t => ({ ...t, agentId: t.role === 'assistant' ? harness : null }));
}

function inferAccountFromPath(sourcePath) {
  const s = String(sourcePath || '');
  const m = /[\\/](?:\.gemini-accounts|\.claude-accounts|\.codex-accounts|\.muse-accounts)[\\/]([^\\/]+)[\\/]/.exec(s);
  return m ? m[1] : 'default';
}

function enrichAgyHookModels(raw, env = process.env) {
  const sid = raw && raw.meta && raw.meta.sessionId;
  if (!sid || !/^[0-9a-f-]{36}$/i.test(sid)) return raw;
  const h = homeDir(env);
  const stateRoot = (env && env.XDG_STATE_HOME && path.isAbsolute(env.XDG_STATE_HOME))
    ? env.XDG_STATE_HOME
    : path.join(h, '.local', 'state');
  const candidates = [
    path.join(stateRoot, 'chattering', 'agy-live', `${sid}.json`),
    path.join(h, '.local', 'share', 'chattering', 'agy-live', `${sid}.json`),
  ];
  let hook = null;
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) {
        hook = JSON.parse(fs.readFileSync(c, 'utf8'));
        if (hook) break;
      }
    } catch {}
  }
  if (!hook) return raw;
  const agyLive = require('../../harness/agy-live.js');
  for (const m of raw.messages || []) {
    if (m.role !== 'assistant' || m.model) continue;
    const idx = /^s(\d+)$/.exec(String(m.eid || ''));
    const model = idx ? agyLive.modelOfStep(hook, Number(idx[1])) : null;
    if (model) m.model = model;
  }
  return raw;
}

async function statExternalFile(sourcePath) {
  if (!sourcePath) return { exists: false, mtimeMs: 0, sizeBytes: 0 };
  try {
    const st = await fsp.stat(sourcePath);
    let mtimeMs = st.mtimeMs;
    if (sourcePath.endsWith('.db')) {
      try {
        const wal = await fsp.stat(sourcePath + '-wal');
        if (wal.mtimeMs > mtimeMs) mtimeMs = wal.mtimeMs;
      } catch {}
    }
    return { exists: true, mtimeMs, sizeBytes: st.size };
  } catch {
    return { exists: false, mtimeMs: 0, sizeBytes: 0 };
  }
}

async function parseExternalSessionFile(harness, sourcePath, { mtimeMs = null } = {}) {
  const accountId = inferAccountFromPath(sourcePath);
  if (harness === 'pi') {
    const res = await parsePiFullTree(sourcePath);
    res.meta = { ...(res.meta || {}), accountId };
    return res;
  }
  if (harness === 'claude') {
    const res = await parseClaudeFull(sourcePath);
    res.meta = { ...(res.meta || {}), accountId };
    return res;
  }
  if (harness === 'agy') {
    const raw = enrichAgyHookModels(agyTranscript.parseAgyConversation(sourcePath, { mtimeMs }), process.env);
    return {
      meta: { cwd: raw.meta && raw.meta.cwd, sessionId: path.basename(sourcePath, '.db'), title: raw.meta && raw.meta.title, accountId },
      isTree: false,
      messages: collapseFlatMessages(raw.messages, 'agy'),
    };
  }
  if (harness === 'codex') {
    const raw = await codexTranscript.parseCodexRollout(sourcePath, { mtimeMs });
    return {
      meta: { cwd: raw.meta && raw.meta.cwd, sessionId: (raw.meta && raw.meta.id) || path.basename(sourcePath, '.jsonl'), accountId },
      isTree: false,
      messages: collapseFlatMessages(raw.messages, 'codex'),
    };
  }
  if (harness === 'muse') {
    const raw = await museTranscript.parseMuseSession(sourcePath);
    return {
      meta: { cwd: raw.meta && raw.meta.cwd, sessionId: path.basename(path.dirname(sourcePath)), accountId },
      isTree: false,
      messages: collapseFlatMessages(raw.messages, 'muse'),
    };
  }
  throw Object.assign(new Error(`Unsupported import harness: ${harness}`), { status: 400 });
}

async function resolveSubagentSessionFile(agentId, sessionId, env = process.env) {
  const harness = String(agentId || 'agy').toLowerCase();
  const cleanId = String(sessionId || '').trim();
  if (!/^[a-zA-Z0-9_-]{8,128}$/.test(cleanId)) return null;
  const h = homeDir(env);
  if (harness === 'agy') {
    const roots = [{ accountId: 'default', dir: path.join(h, '.gemini', 'antigravity-cli', 'conversations') }];
    try {
      for (const d of fs.readdirSync(path.join(h, '.gemini-accounts'), { withFileTypes: true })) {
        if (d.isDirectory() && !d.name.startsWith('.')) {
          roots.push({ accountId: d.name, dir: path.join(h, '.gemini-accounts', d.name, 'conversations') });
        }
      }
    } catch {}
    for (const r of roots) {
      const full = path.join(r.dir, `${cleanId}.db`);
      try {
        const st = await fsp.stat(full);
        if (st.isFile()) {
          return {
            sourceKey: `agy:${full}`,
            harness: 'agy',
            accountId: r.accountId,
            sourcePath: full,
            mtimeMs: st.mtimeMs,
          };
        }
      } catch {}
    }
  }
  return null;
}

module.exports = {
  scanExternalFiles,
  statExternalFile,
  parseExternalSessionFile,
  resolveSubagentSessionFile,
  parsePiFullTree,
  peekPiJsonl,
  peekClaudeJsonl,
  stripInjectedXmlWrappers,
  projectNameOf,
  cleanTitle,
};
