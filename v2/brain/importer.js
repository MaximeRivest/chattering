'use strict';
// Read-only importer for existing conversations from Pi, Antigravity, Codex,
// Claude Code, and Muse Code.
//
// Guarantees:
//   - NEVER modifies any existing v1 file or agent session file during scan/import.
//   - Indexes metadata quickly so all past conversations are immediately visible
//     and searchable on day one.
//   - On click, imports the full transcript into the Master Notebook once and
//     binds the final node to the original native session so continuing with
//     the same agent stays warm, while switching agents catches up cleanly.

const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const agyTranscript = require('../hands/adapters/agy-transcript.js');
const codexTranscript = require('../hands/adapters/codex-transcript.js');
const museTranscript = require('../hands/adapters/muse-transcript.js');

function homeDir(env = process.env) {
  return (env && env.HOME) || process.env.HOME || os.homedir();
}

function projectNameOf(cwd) {
  if (!cwd) return '';
  const m = /\/Projects\/([^/]+)/.exec(cwd);
  return m ? m[1] : path.basename(cwd);
}

function cleanTitle(text, fallback = 'Untitled conversation') {
  const s = String(text || '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return fallback;
  return s.length > 76 ? s.slice(0, 75) + '…' : s;
}

// ---- Fast metadata scanning (read-only) ----
async function collectFiles(dir, matchFn, { maxDepth = 4, limit = 200 } = {}) {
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
          if (st.size > 0) found.push({ full, name: e.name, mtimeMs: Math.round(st.mtimeMs), sizeBytes: st.size });
        } catch {}
      }
    }
  }
  await walk(dir, 0);
  found.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return found.slice(0, limit);
}

async function peekPiJsonl(file) {
  const fh = await fsp.open(file, 'r');
  try {
    const buf = Buffer.alloc(16384);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    const lines = buf.subarray(0, bytesRead).toString('utf8').split('\n');
    let cwd = '', firstUser = '', sessionId = path.basename(file, '.jsonl');
    for (const line of lines) {
      if (!line.trim()) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      if (rec.type === 'session') {
        if (rec.cwd) cwd = rec.cwd;
        if (rec.id) sessionId = rec.id;
      } else if (rec.type === 'message' && rec.message && rec.message.role === 'user' && !firstUser) {
        firstUser = extractTextContent(rec.message.content);
      }
    }
    return { cwd, title: cleanTitle(firstUser, path.basename(file, '.jsonl')), preview: firstUser.slice(0, 160), sessionId };
  } finally {
    await fh.close();
  }
}

async function peekClaudeJsonl(file) {
  const fh = await fsp.open(file, 'r');
  try {
    const buf = Buffer.alloc(16384);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    const lines = buf.subarray(0, bytesRead).toString('utf8').split('\n');
    let cwd = '', firstUser = '', sessionId = path.basename(file, '.jsonl');
    for (const line of lines) {
      if (!line.trim()) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      if (rec.cwd && !cwd) cwd = rec.cwd;
      if (rec.sessionId) sessionId = rec.sessionId;
      if (rec.type === 'user' && !rec.isMeta && rec.message && !firstUser) {
        firstUser = extractTextContent(rec.message.content);
      }
    }
    return { cwd, title: cleanTitle(firstUser, 'Claude conversation'), preview: firstUser.slice(0, 160), sessionId };
  } finally {
    await fh.close();
  }
}

function extractTextContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map(b => (b && b.type === 'text' ? b.text : ''))
    .filter(Boolean)
    .join('\n');
}

async function scanExternalSessions(notebook, env = process.env, { perAgentLimit = 60 } = {}) {
  const h = homeDir(env);
  const entries = [];

  // 1. Pi sessions
  const piDir = path.join(env.PI_CODING_AGENT_DIR || path.join(h, '.pi', 'agent'), 'sessions');
  const piFiles = await collectFiles(piDir, (full, name) => name.endsWith('.jsonl') && !name.includes('.merged'), { maxDepth: 3, limit: perAgentLimit });
  for (const f of piFiles) {
    try {
      const info = await peekPiJsonl(f.full);
      entries.push({
        sourceKey: `pi:${f.full}`,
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

  // 2. Antigravity conversations (.db)
  const agyDir = path.join(h, '.gemini', 'antigravity-cli', 'conversations');
  const agyFiles = await collectFiles(agyDir, (full, name) => name.endsWith('.db'), { maxDepth: 1, limit: perAgentLimit });
  for (const f of agyFiles) {
    try {
      const parsed = agyTranscript.parseAgyConversation(f.full, { mtimeMs: f.mtimeMs });
      const firstUser = (parsed.messages || []).find(m => m.role === 'user' && m.text);
      const cwd = (parsed.meta && parsed.meta.cwd) || '';
      entries.push({
        sourceKey: `agy:${f.full}`,
        harness: 'agy',
        sourcePath: f.full,
        title: cleanTitle((parsed.meta && parsed.meta.title) || (firstUser && firstUser.text), path.basename(f.full, '.db').slice(0, 12)),
        cwd,
        projectId: projectNameOf(cwd),
        mtimeMs: f.mtimeMs,
        sizeBytes: f.sizeBytes,
        messageCount: (parsed.messages || []).length,
        preview: firstUser ? String(firstUser.text).slice(0, 160) : '',
        updatedAt: new Date(f.mtimeMs).toISOString(),
      });
    } catch {}
  }

  // 3. Codex sessions
  const codexDir = path.join(env.CODEX_HOME || path.join(h, '.codex'), 'sessions');
  const codexFiles = await collectFiles(codexDir, (full, name) => /^rollout-.*\.(jsonl|json)$/.test(name), { maxDepth: 4, limit: perAgentLimit });
  for (const f of codexFiles) {
    try {
      const parsed = await codexTranscript.parseCodexRollout(f.full, { mtimeMs: f.mtimeMs });
      const firstUser = (parsed.messages || []).find(m => m.role === 'user' && m.text);
      const cwd = (parsed.meta && parsed.meta.cwd) || '';
      entries.push({
        sourceKey: `codex:${f.full}`,
        harness: 'codex',
        sourcePath: f.full,
        title: cleanTitle(firstUser && firstUser.text, 'Codex conversation'),
        cwd,
        projectId: projectNameOf(cwd),
        mtimeMs: f.mtimeMs,
        sizeBytes: f.sizeBytes,
        messageCount: (parsed.messages || []).length,
        preview: firstUser ? String(firstUser.text).slice(0, 160) : '',
        updatedAt: new Date(f.mtimeMs).toISOString(),
      });
    } catch {}
  }

  // 4. Claude Code sessions
  const claudeDir = path.join(h, '.claude', 'projects');
  const claudeFiles = await collectFiles(claudeDir, (full, name) => name.endsWith('.jsonl') && !name.startsWith('agent-'), { maxDepth: 3, limit: perAgentLimit });
  for (const f of claudeFiles) {
    try {
      const info = await peekClaudeJsonl(f.full);
      entries.push({
        sourceKey: `claude:${f.full}`,
        harness: 'claude',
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

  // 5. Muse Code sessions
  const museDir = museTranscript.museSessionsDir(env, h);
  const museFiles = await collectFiles(museDir, (full, name) => name === 'session.jsonl' && !full.includes('/subagent/'), { maxDepth: 5, limit: perAgentLimit });
  for (const f of museFiles) {
    try {
      const parsed = await museTranscript.parseMuseSession(f.full);
      const firstUser = (parsed.messages || []).find(m => m.role === 'user' && m.text);
      const cwd = (parsed.meta && parsed.meta.cwd) || '';
      entries.push({
        sourceKey: `muse:${f.full}`,
        harness: 'muse',
        sourcePath: f.full,
        title: cleanTitle(firstUser && firstUser.text, 'Muse conversation'),
        cwd,
        projectId: projectNameOf(cwd),
        mtimeMs: f.mtimeMs,
        sizeBytes: f.sizeBytes,
        messageCount: (parsed.messages || []).length,
        preview: firstUser ? String(firstUser.text).slice(0, 160) : '',
        updatedAt: new Date(f.mtimeMs).toISOString(),
      });
    } catch {}
  }

  if (entries.length) notebook.upsertImportedIndex(entries);
  return { scanned: entries.length };
}

// ---- Full on-demand import into Master Notebook (read-only on source) ----
async function parsePiFull(file) {
  const raw = await fsp.readFile(file, 'utf8');
  let cwd = '', sessionId = path.basename(file, '.jsonl');
  const messages = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let rec;
    try { rec = JSON.parse(line); } catch { continue; }
    if (rec.type === 'session') {
      if (rec.cwd) cwd = rec.cwd;
      if (rec.id) sessionId = rec.id;
    } else if (rec.type === 'message' && rec.message) {
      const m = rec.message;
      if (m.role === 'user') {
        const text = extractTextContent(m.content);
        if (text.trim()) messages.push({ role: 'user', text });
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
            blocks.push({ kind: 'tool', callId: c.id, name: c.name, args: c.arguments || {}, output: '', done: true });
          }
        }
        if (fullText || blocks.length) {
          messages.push({ role: 'assistant', text: fullText, blocks, modelId: m.provider && m.model ? `${m.provider}/${m.model}` : m.model || null });
        }
      } else if (m.role === 'toolResult') {
        const prev = messages[messages.length - 1];
        if (prev && prev.role === 'assistant' && Array.isArray(prev.blocks)) {
          const tool = prev.blocks.find(b => b.kind === 'tool' && b.callId === m.toolCallId);
          if (tool) {
            tool.output = extractTextContent(m.content).slice(0, 6000);
            tool.isError = !!m.isError;
          }
        }
      }
    }
  }
  return { meta: { cwd, sessionId }, messages };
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
    if (rec.type === 'user' && !rec.isMeta && rec.message) {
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
          blocks.push({ kind: 'tool', callId: c.id, name: c.name, args: c.input || {}, output: '', done: true });
        }
      }
      if (fullText || blocks.length) messages.push({ role: 'assistant', text: fullText, blocks, modelId: m.model || null });
    }
  }
  return { meta: { cwd, sessionId }, messages };
}

function collapseFlatMessages(flatMessages, harness) {
  const turns = [];
  let curAssistant = null;
  const toolById = new Map();
  const flush = () => {
    if (!curAssistant) return;
    turns.push(curAssistant);
    curAssistant = null;
  };
  for (const m of flatMessages || []) {
    if (!m) continue;
    if (m.role === 'user') {
      flush();
      if (String(m.text || '').trim()) turns.push({ role: 'user', text: String(m.text) });
    } else if (m.role === 'thinking') {
      curAssistant ||= { role: 'assistant', text: '', blocks: [], modelId: m.model || null };
      if (m.text) curAssistant.blocks.push({ kind: 'thinking', text: String(m.text) });
    } else if (m.role === 'tool') {
      curAssistant ||= { role: 'assistant', text: '', blocks: [], modelId: m.model || null };
      const b = { kind: 'tool', callId: m.id || '', name: m.name || 'tool', args: {}, summary: String(m.summary || m.text || '').slice(0, 200), output: '', done: true };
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
      if (m.text) {
        curAssistant.text += (curAssistant.text ? '\n\n' : '') + String(m.text);
        curAssistant.blocks.push({ kind: 'text', text: String(m.text) });
      }
    }
  }
  flush();
  return turns.map(t => ({ ...t, agentId: t.role === 'assistant' ? harness : null }));
}

async function importExternalConversation(notebook, sourceKey) {
  const already = notebook.getConversationBySourceKey(sourceKey);
  if (already) return already;

  const entry = notebook.getImportedEntry(sourceKey);
  if (!entry) throw Object.assign(new Error('Imported conversation not found in index.'), { status: 404 });

  let parsed;
  if (entry.harness === 'pi') {
    parsed = await parsePiFull(entry.sourcePath);
  } else if (entry.harness === 'claude') {
    parsed = await parseClaudeFull(entry.sourcePath);
  } else if (entry.harness === 'agy') {
    const raw = agyTranscript.parseAgyConversation(entry.sourcePath, { mtimeMs: entry.mtimeMs });
    parsed = {
      meta: { cwd: raw.meta && raw.meta.cwd, sessionId: path.basename(entry.sourcePath, '.db') },
      messages: collapseFlatMessages(raw.messages, 'agy'),
    };
  } else if (entry.harness === 'codex') {
    const raw = await codexTranscript.parseCodexRollout(entry.sourcePath, { mtimeMs: entry.mtimeMs });
    parsed = {
      meta: { cwd: raw.meta && raw.meta.cwd, sessionId: (raw.meta && raw.meta.id) || path.basename(entry.sourcePath, '.jsonl') },
      messages: collapseFlatMessages(raw.messages, 'codex'),
    };
  } else if (entry.harness === 'muse') {
    const raw = await museTranscript.parseMuseSession(entry.sourcePath);
    parsed = {
      meta: { cwd: raw.meta && raw.meta.cwd, sessionId: path.basename(path.dirname(entry.sourcePath)) },
      messages: collapseFlatMessages(raw.messages, 'muse'),
    };
  } else {
    throw Object.assign(new Error(`Unsupported import harness: ${entry.harness}`), { status: 400 });
  }

  const cwd = (parsed.meta && parsed.meta.cwd) || entry.cwd || '';
  const conv = notebook.createConversation({
    title: entry.title,
    cwd,
    projectId: projectNameOf(cwd) || entry.projectId,
    sourceOrigin: `imported:${entry.harness}`,
    sourceKey,
    meta: { importedFrom: entry.harness, sourcePath: entry.sourcePath },
  });

  let parentId = null;
  for (const m of parsed.messages) {
    const node = notebook.createNode({
      conversationId: conv.id,
      parentId,
      kind: m.role === 'user' ? 'user' : 'assistant',
      status: 'completed',
      author: m.role === 'user' ? 'user' : entry.harness,
      agentId: m.role === 'assistant' ? entry.harness : null,
      accountId: m.role === 'assistant' ? 'default' : null,
      modelId: m.modelId || null,
      modelLabel: m.modelId || entry.harness,
      text: m.text || '',
      blocks: m.blocks || (m.text && m.role === 'assistant' ? [{ kind: 'text', text: m.text }] : []),
      setHead: true,
      silent: true,
    });
    parentId = node.id;
  }

  // Bind final imported node to the original native session for warm same-agent continuation.
  if (parentId && parsed.meta && parsed.meta.sessionId) {
    notebook.setNativeBinding({
      conversationId: conv.id,
      agentId: entry.harness,
      accountId: 'default',
      syncedNodeId: parentId,
      nativeSessionId: parsed.meta.sessionId,
      nativeSessionPath: entry.sourcePath,
      meta: { imported: true },
    });
  }

  return notebook.getConversation(conv.id);
}

module.exports = {
  scanExternalSessions,
  importExternalConversation,
};
