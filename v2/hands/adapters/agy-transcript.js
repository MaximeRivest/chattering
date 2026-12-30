'use strict';
// Antigravity CLI conversations (Google's terminal agent, `agy`) read into
// the transcript shape the rest of Chattering reads: { meta, messages,
// entryParents }. Read-only: Antigravity owns its files.
//
// Where they are: ~/.gemini/antigravity-cli/conversations/<id>.db, one
// SQLite database per conversation, in write-ahead mode: while `agy` runs,
// new steps are in <id>.db-wal beside it, and the .db file itself may not
// change until SQLite folds them in (the watcher follows both).
//
// Tables used:
//   steps(idx, step_type, status, step_payload)   one row per step; the
//       payload is a protocol-buffer message gemini_coder.Step
//   trajectory_metadata_blob(id 'main', data)     exa.cortex_pb.
//       CortexTrajectoryMetadata: the workspace folder, its git branch, when
//       it began, the parent conversation of a helper agent
//
// The field numbers below come from the message definitions compiled into
// `agy` 1.3.4 (extracted from its binary, 2026-10-14). Protocol buffers never
// renumber a field, so a newer `agy` adds fields this reader ignores; it
// does not move the ones read here. Unknown fields and step kinds are
// skipped, never guessed at.
//
//   Step: 1 type, 4 status, 5 metadata, 19 user_input, 20 planner_response,
//         24 error_message, 31 error, 140 generic (a tool's arguments and
//         result)
//   metadata: 1 created_at, 8 completed_at, 4 tool_call, 9 model_usage
//   tool_call: 1 id, 2 name, 3 arguments_json
//   model_usage: 2 input_tokens, 3 output_tokens, 5 cache_read_tokens
//   user_input: 1 query, 2 user_response, 3 items (1 text), 5 images
//               (1 base64_data, 2 mime_type), 9 media (1 mime_type, 2 the
//               picture's bytes, 4 where it came from: "clipboard", 5 the
//               file Antigravity kept it in): a picture pasted with its
//               paste key (seen 2026-11-20, agy 1.3.4)
//   planner_response: 1 response, 8 modified_response, 3 thinking,
//               7 tool_calls
//   generic: 1 args (1 key, 2 value), 2 result (1 result text)
//   error details: 1 user_error_message, 2 short_error
//   step status (CORTEX_STEP_STATUS_*, the names in the binary): 1 pending,
//         2 running (a tool at work), 3 done, 6 canceled, 7 error,
//         8 generating (the model is writing this step), 9 waiting (for the
//         person's answer to "may I?"), 11 queued, 12 interrupted
//
// Beside the database, Antigravity keeps the pictures a step looked at as
// files: ../brain/<id>/.system_generated/logs/media/step_<idx>_media_<n>.<ext>
// (seen 2026-11-20, agy 1.3.4). They are shown with that step's result;
// agy-media.js lists and reads them.
//
// A step is in the database while it is still being written (its row is
// updated every two or three seconds): liveStep() reads only the newest
// rows, for the view of a conversation whose program is working.
//   step type: 14 user input, 15 planner response, 17 error message,
//              101 system message (114: 1 its text; a hook's injection)
//
// Entry ids are "s<step index>": a step keeps its index while `agy` updates
// it. A conversation is one line.

const path = require('node:path');
const { fileURLToPath } = require('node:url');

const MAX_TEXT = 4000;
const STATUS = { PENDING: 1, RUNNING: 2, DONE: 3, CANCELED: 6, ERROR: 7, GENERATING: 8, WAITING: 9, QUEUED: 11, INTERRUPTED: 12 };
const UNFINISHED = new Map([[STATUS.PENDING, 'queued'], [STATUS.QUEUED, 'queued'], [STATUS.RUNNING, 'running'], [STATUS.GENERATING, 'generating'], [STATUS.WAITING, 'waiting']]);
const TYPE = { USER_INPUT: 14, PLANNER_RESPONSE: 15, ERROR_MESSAGE: 17, CHECKPOINT: 23, SYSTEM_MESSAGE: 101 };
const { switchOf } = require('../../../agent-modes.js');
const { contextOf } = require('./agy-instructions.js');
const { summarizeFileToolChange } = require('./base.js');

function isAgyConversation(relPath) { return /^[0-9a-f-]{36}\.db$/i.test(String(relPath || '')); }
function agyConversationsDir(home = require('node:os').homedir()) { return path.join(home, '.gemini', 'antigravity-cli', 'conversations'); }
function cap(text, n = MAX_TEXT) { const t = String(text == null ? '' : text); return t.length > n ? t.slice(0, n) + '\n… (truncated)' : t; }
function parseJson(value) { try { return JSON.parse(value); } catch { return null; } }

// ---- a minimal protocol-buffer reader (wire format only) ----
// fields(buf) → Map(field number → [values]); a value is a Number for
// varints and fixed widths, a Buffer for length-delimited fields. A buffer
// that is not a valid message gives what was read before the fault.
function fields(buf) {
  const out = new Map();
  if (!Buffer.isBuffer(buf)) return out;
  let i = 0;
  const varint = () => {
    let r = 0, mul = 1, b;
    do {
      if (i >= buf.length) throw new Error('truncated');
      b = buf[i++]; r += (b & 0x7f) * mul; mul *= 128;
    } while (b & 0x80);
    return r;
  };
  try {
    while (i < buf.length) {
      const key = varint(), no = Math.floor(key / 8), wire = key & 7;
      let v;
      if (wire === 0) v = varint();
      else if (wire === 1) { if (i + 8 > buf.length) break; v = buf.readDoubleLE(i); i += 8; }
      else if (wire === 2) { const n = varint(); if (i + n > buf.length) break; v = buf.subarray(i, i + n); i += n; }
      else if (wire === 5) { if (i + 4 > buf.length) break; v = buf.readUInt32LE(i); i += 4; }
      else break; // groups (3, 4) are not used by these messages
      if (!out.has(no)) out.set(no, []);
      out.get(no).push(v);
    }
  } catch {}
  return out;
}
const one = (f, no) => { const v = f.get(no); return v ? v[0] : undefined; };
const all = (f, no) => f.get(no) || [];
const str = v => (Buffer.isBuffer(v) ? v.toString('utf8') : '');
const msg = v => fields(Buffer.isBuffer(v) ? v : null);
const num = v => (typeof v === 'number' ? v : 0);
function msOf(v) {
  const t = msg(v), s = num(one(t, 1)), n = num(one(t, 2));
  return s > 0 ? s * 1000 + Math.floor(n / 1e6) : null;
}
function isoOf(v) {
  const ms = msOf(v);
  return ms != null ? new Date(ms).toISOString() : null;
}
function folderOf(uri) {
  if (typeof uri !== 'string' || !uri.startsWith('file:')) return null;
  try { return fileURLToPath(uri); } catch { return null; }
}

// ---- reading the database ----
function openDb(absPath) {
  const { DatabaseSync } = require('node:sqlite');
  return new DatabaseSync(absPath, { readOnly: true, timeout: 2000 });
}

// The conversation's own facts (CortexTrajectoryMetadata).
function trajectoryMeta(db) {
  let row = null;
  try { row = db.prepare("select data from trajectory_metadata_blob where id = 'main'").get() || db.prepare('select data from trajectory_metadata_blob limit 1').get(); } catch {}
  const f = msg(row && row.data ? Buffer.from(row.data) : null);
  const ws = msg(one(f, 1));
  return {
    cwd: folderOf(str(one(ws, 1))) || folderOf(str(one(f, 7))),
    gitBranch: str(one(ws, 4)) || null,
    createdAt: isoOf(one(f, 2)),
    parentId: str(one(f, 5)) || null,
    rootId: str(one(f, 6)) || null,
    nesting: num(one(f, 17)),
  };
}

function stepsOf(db) {
  return db.prepare('select idx, step_payload from steps order by idx').all()
    .map(r => ({ idx: Number(r.idx), f: fields(r.step_payload ? Buffer.from(r.step_payload) : null) }));
}

// A tool call as Chattering shows any: its name, what it was asked, the
// files it wrote. Arguments from its JSON when there is one (typed), else
// from the step's own list of arguments.
// Its file tools by version: view_file, write_to_file, replace_file_content
// with TargetFile or AbsolutePath (1.0, 2026-10); read_file, write_file,
// edit_file with Path (1.3.4, 2026-11).
const WRITING = /^(write_to_file|replace_file_content|multi_replace_file_content|edit_file|create_file|write_file)$/;
const SHOWN_AS = { view_file: 'read', read_file: 'read', write_to_file: 'write', write_file: 'write', replace_file_content: 'edit', multi_replace_file_content: 'edit', edit_file: 'edit', run_command: 'bash' };
function brainArtifactOf(name, args, target, brainDir) {
  if (!WRITING.test(name) || !target) return null;
  const rawMeta = args && args.ArtifactMetadata;
  const artMeta = rawMeta && typeof rawMeta === 'object' ? rawMeta : typeof rawMeta === 'string' ? parseJson(rawMeta) : null;
  const rel = brainDir && target.startsWith(brainDir + path.sep) ? target.slice(brainDir.length + 1) : null;
  const inBrain = !!(rel && !rel.startsWith('.system_generated' + path.sep) && rel !== '.system_generated' && !rel.startsWith('scratch' + path.sep) && rel !== 'scratch');
  if (artMeta && artMeta.UserFacing === false) return null;
  if (!artMeta && !inBrain) return null;
  const base = path.basename(target);
  const summary = artMeta && typeof artMeta.Summary === 'string' ? artMeta.Summary.trim() : '';
  const firstLine = summary ? summary.split('\n')[0].trim().slice(0, 120) : '';
  return {
    kind: 'files',
    path: target,
    title: firstLine || base,
    type: /\.(md|markdown)$/i.test(base) ? 'markdown' : 'auto',
    ...(summary ? { summary: summary.slice(0, 600) } : {}),
    ...(artMeta && artMeta.RequestFeedback === true ? { requestFeedback: true } : {}),
  };
}
function subagentIdFromResult(resultText) {
  const m = /"conversationId"\s*:\s*"([0-9a-f]{8}-[0-9a-f-]{27})"/i.exec(String(resultText || ''));
  return m ? m[1] : null;
}
function askQuestionSummary(args) {
  const qs = Array.isArray(args && args.questions) ? args.questions : [];
  if (!qs.length) return null;
  const first = qs[0] && typeof qs[0].question === 'string' ? qs[0].question.trim() : '';
  const body = qs.map((q, idx) => {
    const head = (qs.length > 1 ? `${idx + 1}. ` : '') + String((q && q.question) || '').trim();
    const opts = Array.isArray(q && q.options) ? q.options.map(o => `  • ${String(o)}`).join('\n') : '';
    return opts ? `${head}\n${opts}` : head;
  }).filter(Boolean).join('\n\n');
  return { summary: first ? first.slice(0, 120) : 'Question for you', text: body };
}
function toolMessageOf(call, genericArgs, cwd, opts = {}) {
  const args = parseJson(call.args) || genericArgs || {};
  const abs = p => (typeof p === 'string' && p ? path.resolve(cwd || '/', p.startsWith('file://') ? folderOf(p) || p : p) : null);
  // A tool of an MCP server, asked through Antigravity's call_mcp_tool.
  // Chattering's own (server "chattering", harness/terminal/chattering-mcp.js)
  // read as they are for Pi and Claude Code: artifact opens files in the
  // panel, show draws a widget (its page read from here, agyToolArgs).
  const mcp = call.name === 'call_mcp_tool' ? mcpCallOf(args) : null;
  if (mcp && mcp.server === 'chattering') return chatteringToolMessage(call, mcp, abs);
  const name = call.name || 'tool';
  const target = abs(args.TargetFile || args.AbsolutePath || args.FilePath || args.Path || args.DirectoryPath || args.SearchPath || null);
  const command = typeof args.CommandLine === 'string' ? args.CommandLine : null;
  let text = command || (args.TargetFile || args.AbsolutePath || args.FilePath || args.Path || args.DirectoryPath) || args.Query || args.Url || args.query || '';
  if (name === 'invoke_subagent') text = String(args.Prompt || args.Role || args.TypeName || '');
  else if (name === 'schedule') text = String(args.Prompt || args.CronExpression || '');
  else if (name === 'ask_question') { const aq = askQuestionSummary(args); if (aq && aq.text) text = aq.text; }
  if (!text) { const shown = { ...args }; delete shown.toolAction; delete shown.toolSummary; text = JSON.stringify(shown); }
  let writes = [];
  if (WRITING.test(name) && target) writes = [target];
  if (command) {
    try {
      const located = require('../../../task-locations.js').inspectShell(command, { host: 'local', cwd: abs(args.Cwd) || cwd });
      writes = [...new Set(located.locations.filter(l => l.host === 'local' && l.path && l.role !== 'copy-source').map(l => l.path))].slice(0, 6);
    } catch {}
  }
  // Chattering's own names for reading, writing and editing a file and for
  // a shell command, so "files changed" and the edit links treat them as
  // they treat the other agents'.
  const shown = SHOWN_AS[name] || name;
  const out = { role: 'tool', name: shown, text: cap(text, 2000), path: target, paths: writes.length ? writes : (target ? [target] : []), id: call.id || null };
  if (typeof args.toolSummary === 'string' && args.toolSummary) out.summary = args.toolSummary;
  else if (name === 'invoke_subagent') {
    const role = typeof args.Role === 'string' && args.Role.trim() ? args.Role.trim() : '';
    const typeName = typeof args.TypeName === 'string' && args.TypeName.trim() ? args.TypeName.trim() : '';
    out.summary = role && typeName ? `${role} (${typeName})` : (role || typeName || 'Subagent');
  } else if (name === 'ask_question') {
    const aq = askQuestionSummary(args);
    if (aq && aq.summary) out.summary = aq.summary;
  } else if (name === 'schedule') {
    out.summary = args.CronExpression ? `Schedule ${args.CronExpression}` : args.DurationSeconds ? `Timer (${args.DurationSeconds}s)` : 'Schedule';
  } else if (name === 'manage_task' && typeof args.Action === 'string') {
    out.summary = `Task ${args.Action}` + (args.TaskId ? ` · ${String(args.TaskId).split('/').pop()}` : '');
  }
  if (name === 'invoke_subagent') {
    const childId = subagentIdFromResult(opts.resultText);
    out.subagent = {
      id: childId,
      role: typeof args.Role === 'string' ? args.Role.trim().slice(0, 120) : '',
      type: typeof args.TypeName === 'string' ? args.TypeName.trim().slice(0, 80) : '',
      prompt: cap(args.Prompt || '', 1000),
    };
  }
  const brainArt = brainArtifactOf(name, args, target, opts.brainDir || null);
  if (brainArt) out.artifact = brainArt;
  if (writes.length) out.writes = writes;
  if (WRITING.test(name)) {
    const change = summarizeFileToolChange(name, args, opts.resultText || '');
    if (change) {
      if (change.diff) out.diff = change.diff;
      out.diffStats = { add: change.add, del: change.del };
      if (change.overwrite) out.overwrite = true;
      if (change.append) out.append = true;
    }
  }
  return out;
}
// call_mcp_tool's arguments: { ServerName, ToolName, Arguments } (Arguments
// an object, or its JSON when read from the step's own list).
function mcpCallOf(args) {
  if (!args || typeof args.ServerName !== 'string' || typeof args.ToolName !== 'string') return null;
  const inner = typeof args.Arguments === 'string' ? parseJson(args.Arguments) : args.Arguments;
  return { server: args.ServerName, tool: args.ToolName, args: inner && typeof inner === 'object' ? inner : {} };
}
function chatteringToolMessage(call, mcp, abs) {
  const a = mcp.args;
  const out = { role: 'tool', name: mcp.tool, text: '', path: null, paths: [], id: call.id || null };
  if (mcp.tool === 'show' && typeof a.html === 'string') {
    out.text = String(a.title || 'widget');
    out.artifact = { kind: 'widget', title: String(a.title || '').slice(0, 120), bytes: a.html.length };
  } else if (mcp.tool === 'artifact' && typeof a.path === 'string' && a.path) {
    out.text = cap(JSON.stringify(a), 2000);
    out.path = abs(a.path.replace(/^~(?=\/|$)/, require('node:os').homedir()));
    out.artifact = { kind: 'files', path: a.path, title: String(a.title || '').slice(0, 120), type: typeof a.type === 'string' ? a.type : 'auto' };
  } else out.text = cap(JSON.stringify(a), 2000);
  return out;
}
function callOf(v) { const c = msg(v); return { id: str(one(c, 1)), name: str(one(c, 2)), args: str(one(c, 3)) }; }
function errorText(v) { const e = msg(v); return str(one(e, 1)) || str(one(e, 2)) || ''; }

function parseCheckpoint(f, md) {
  const c30 = msg(one(f, 30));
  if (!c30.size) return null;
  const summary = str(one(c30, 5)).trim();
  const checkpointStepIdx = num(one(c30, 12));
  const preservedUserIntents = all(c30, 19).map(str).map(s => s.trim()).filter(Boolean);
  const backgroundTasks = all(c30, 21).length;
  const extras = all(c30, 26);
  let fileDiffsCount = 0;
  for (const ex of extras) {
    const t = str(ex);
    if (t.includes('file_diffs')) {
      const m = t.match(/file:\/\/\//g);
      fileDiffsCount += m ? m.length : 1;
    }
  }
  const usageWrap = msg(one(md, 28));
  const u = msg(one(usageWrap, 2));
  const compInput = num(one(u, 2)), compCache = num(one(u, 5)), compOut = num(one(u, 3));
  const beforeTokens = compInput + compCache > 0 ? compInput + compCache : 0;
  return {
    summary,
    checkpointStepIdx,
    preservedUserIntents,
    tasksCount: backgroundTasks,
    fileDiffsCount,
    beforeTokens,
    compactionOutputTokens: compOut,
  };
}

function decodeGenMetadataRow(buf) {
  if (!buf) return null;
  const top = fields(Buffer.isBuffer(buf) ? buf : Buffer.from(buf));
  const f1 = msg(one(top, 1));
  const f3 = msg(one(top, 3));
  const model = str(one(f1, 19)) || null;
  const concreteModel = str(one(f3, 28)) || null;
  const u = msg(one(f1, 4));
  const f1_9 = msg(one(f1, 9));
  const f1_9_10 = msg(one(f1_9, 10));
  const estTokens = num(one(f1_9_10, 1)) || null;
  const contextWindow = num(one(f1_9_10, 4)) || null;
  const maxOutput = num(one(f3, 6)) || null;
  const input = num(one(u, 2));
  const output = num(one(u, 3));
  const cacheRead = num(one(u, 5));
  const thinking = num(one(u, 9));

  const promptSections = [];
  const middlewares = [];
  const f46 = msg(one(f3, 46));
  if (f46.size) {
    for (const v of all(f46, 2)) {
      const nm = str(one(msg(v), 2));
      if (nm && !promptSections.includes(nm)) promptSections.push(nm);
    }
    for (const mwField of [3, 4, 5, 6, 7, 8, 11]) {
      for (const v of all(f46, mwField)) {
        const nm = str(one(msg(v), 1));
        if (nm && !middlewares.includes(nm)) middlewares.push(nm);
      }
    }
  }
  const skills = [];
  const subagents = [];
  const f57 = msg(one(f3, 57));
  if (f57.size) {
    const sk = msg(one(f57, 1));
    for (const k of [5, 6]) {
      for (const v of all(sk, k)) {
        const nm = str(v);
        if (nm && !skills.includes(nm)) skills.push(nm);
      }
    }
    const sa = msg(one(f57, 2));
    for (const v of all(sa, 2)) {
      const nm = str(v);
      if (nm && !subagents.includes(nm)) subagents.push(nm);
    }
  }
  const workspaceRoots = [];
  const f42 = msg(one(f3, 42));
  for (const v of all(f42, 11)) {
    const p = str(one(msg(v), 1));
    if (p && !workspaceRoots.includes(p)) workspaceRoots.push(p);
  }

  return {
    model,
    concreteModel,
    estTokens,
    contextWindow,
    maxOutput,
    usage: input + output + cacheRead > 0
      ? { input, output, cacheRead, thinking, contextTokens: input + cacheRead }
      : null,
    manifest: (promptSections.length || skills.length || subagents.length || middlewares.length)
      ? { promptSections, skills, subagents, middlewares, workspaceRoots }
      : null,
  };
}

// Decode the complete verbatim prompt snapshot stored in Antigravity's latest
// `gen_metadata` row (`f1[1]` full system prompt, `f1[16]` named system sections,
// `f1[8]` full tool JSON schemas, `f1[2]` every wire message with exact Google
// token count & thought signatures, and `f1[9][10][3]` hierarchical token budget).
function decodeFullGenMetadataRow(buf) {
  if (!buf) return null;
  const base = decodeGenMetadataRow(buf);
  const top = fields(Buffer.isBuffer(buf) ? buf : Buffer.from(buf));
  const f1 = msg(one(top, 1));
  if (!f1.size) return base;

  const systemPrompt = str(one(f1, 1));

  // f1[16]: named system prompt sections (1: name, 2: exact text)
  const systemSections = [];
  for (const sb of all(f1, 16)) {
    const sf = msg(sb);
    const name = str(one(sf, 1));
    const text = str(one(sf, 2));
    if (name || text) systemSections.push({ name: name || `section_${systemSections.length}`, text });
  }

  // f1[8]: tool declarations (1: name, 2: description, 3: JSON Schema string)
  const tools = [];
  for (const tb of all(f1, 8)) {
    const tf = msg(tb);
    const name = str(one(tf, 1));
    const description = str(one(tf, 2));
    const schemaRaw = str(one(tf, 3));
    let parameters = null;
    if (schemaRaw) {
      parameters = parseJson(schemaRaw);
    }
    if (name) {
      tools.push({
        name,
        description,
        parameters: parameters || (schemaRaw ? { _raw: schemaRaw } : {}),
      });
    }
  }

  // f1[9][10][3]: exact hierarchical token breakdown tree (System Prompt / Tools / Chat Messages)
  const tokenTree = { totalTokens: 0, categories: [] };
  const f9_10 = msg(one(msg(one(f1, 9)), 10));
  const f9_10_3 = msg(one(f9_10, 3));
  if (f9_10_3.size) {
    tokenTree.totalTokens = num(one(f9_10_3, 2)) || num(one(f9_10, 1)) || 0;
    for (const catBuf of all(f9_10_3, 1)) {
      const cf = msg(catBuf);
      const name = str(one(cf, 1));
      const tokens = num(one(cf, 4));
      const children = all(cf, 5).map(childBuf => {
        const ch = msg(childBuf);
        return {
          name: str(one(ch, 1)),
          tokens: num(one(ch, 3)),
        };
      });
      tokenTree.categories.push({ name, tokens, children });
    }
  }

  // Map exact token counts from tokenTree onto systemSections and tools
  const sysTokMap = new Map();
  const toolTokMap = new Map();
  for (const cat of tokenTree.categories) {
    if (/system/i.test(cat.name)) {
      for (const ch of cat.children) sysTokMap.set(ch.name, ch.tokens);
    } else if (/tool/i.test(cat.name)) {
      for (const ch of cat.children) toolTokMap.set(ch.name, ch.tokens);
    }
  }
  for (const sec of systemSections) {
    if (sysTokMap.has(sec.name)) sec.tokens = sysTokMap.get(sec.name);
  }
  for (const t of tools) {
    if (toolTokMap.has(t.name)) t.tokens = toolTokMap.get(t.name);
  }

  // f1[2]: exact wire messages sent to the model
  const wireMessages = [];
  for (let i = 0; i < all(f1, 2).length; i++) {
    const mb = all(f1, 2)[i];
    const mf = msg(mb);
    const roleCode = num(one(mf, 2)); // 1 = user, 2 = model/bot, 4 = tool_response
    const role = roleCode === 1 ? 'user' : roleCode === 2 ? 'model' : roleCode === 4 ? 'tool_response' : `role_${roleCode}`;
    const botId = str(one(mf, 1)) || null;
    const text = str(one(mf, 3));
    const tokens = num(one(mf, 4));
    const toolCallId = str(one(mf, 7)) || null;
    const thinking = str(one(mf, 11));
    const stepIdxRaw = one(mf, 18);
    const stepIdx = typeof stepIdxRaw === 'number' ? stepIdxRaw : null;
    const thoughtSigBuf = one(mf, 20);
    const thoughtSignatureB64 = Buffer.isBuffer(thoughtSigBuf) && thoughtSigBuf.length
      ? thoughtSigBuf.toString('base64')
      : null;

    const toolCalls = [];
    for (const tcb of all(mf, 6)) {
      const tcf = msg(tcb);
      const id = str(one(tcf, 1));
      const name = str(one(tcf, 2));
      const argsRaw = str(one(tcf, 3));
      const args = parseJson(argsRaw);
      const tcSigBuf = one(tcf, 7);
      const tcSigB64 = Buffer.isBuffer(tcSigBuf) && tcSigBuf.length ? tcSigBuf.toString('base64') : null;
      if (name || id) {
        toolCalls.push({
          id,
          name,
          args: args && typeof args === 'object' ? args : argsRaw,
          argsRaw,
          ...(tcSigB64 ? { thoughtSignature: tcSigB64 } : {}),
        });
      }
    }

    wireMessages.push({
      idx: i,
      botId,
      roleCode,
      role,
      text,
      tokens,
      thinking,
      toolCalls,
      toolCallId,
      stepIdx,
      ...(thoughtSignatureB64 ? { thoughtSignature: thoughtSignatureB64 } : {}),
    });
  }

  return {
    ...(base || {}),
    hasFullPrompt: Boolean(systemPrompt || systemSections.length || wireMessages.length),
    systemPrompt,
    systemSections,
    tools,
    wireMessages,
    tokenTree,
  };
}

function readFullGenMetadata(absPath) {
  let db;
  try {
    db = openDb(absPath);
    const totalRow = db.prepare('select count(*) as c from gen_metadata').get();
    const rowCount = Number((totalRow && totalRow.c) || 0);
    const bigRow = db.prepare('select idx, data from gen_metadata where length(data) > 2000 order by idx desc limit 1').get()
      || db.prepare('select idx, data from gen_metadata order by idx desc limit 1').get();
    if (!bigRow || !bigRow.data) return null;
    const decoded = decodeFullGenMetadataRow(bigRow.data);
    if (!decoded) return null;
    decoded.genMetadataIdx = Number(bigRow.idx);
    decoded.genMetadataCount = rowCount;
    return decoded;
  } catch {
    return null;
  } finally {
    try { db && db.close(); } catch {}
  }
}

function latestGenMetadataFromDb(db) {
  try {
    // Newest rows have the latest model/window; scan up to last 4 rows to find
    // one that carries the full config manifest (`f3`) as well as `contextWindow`.
    const rows = db.prepare('select idx, data from gen_metadata order by idx desc limit 4').all();
    let merged = null;
    for (const r of rows) {
      if (!r || !r.data) continue;
      const dec = decodeGenMetadataRow(r.data);
      if (!dec) continue;
      if (!merged) {
        merged = { ...dec };
      } else {
        if (!merged.model && dec.model) merged.model = dec.model;
        if (!merged.concreteModel && dec.concreteModel) merged.concreteModel = dec.concreteModel;
        if (!merged.contextWindow && dec.contextWindow) merged.contextWindow = dec.contextWindow;
        if (!merged.maxOutput && dec.maxOutput) merged.maxOutput = dec.maxOutput;
        if (!merged.manifest && dec.manifest) merged.manifest = dec.manifest;
      }
      if (merged.model && merged.contextWindow && merged.manifest) break;
    }
    return merged;
  } catch {
    return null;
  }
}

function classifySystemMessage(text) {
  const s = String(text || '');
  if (!s.trim()) return { kind: 'notice', label: 'System message' };
  const given = contextOf(s);
  if (given) return { kind: 'context-given', label: 'Attached context', given };
  const mode = switchOf(s);
  if (mode) return { kind: 'mode-switch', label: mode.key ? `Mode: ${mode.label || mode.key}` : 'No prompt mode', mode };
  if (/PreInvocation hook:/i.test(s)) return { kind: 'hook', label: 'PreInvocation hook (Chattering)' };
  const subM = /sender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/([^\s]+))?/i.exec(s);
  if (subM) {
    return {
      kind: subM[2] ? 'task-notice' : 'subagent-report',
      label: subM[2] ? `Background task (${subM[2]})` : `Subagent report (${subM[1].slice(0, 8)})`,
      senderId: subM[1],
    };
  }
  if (/sender=system\b/i.test(s)) return { kind: 'notice', label: 'Antigravity notice' };
  return { kind: 'system', label: 'System message' };
}

// media: Map(step index → [{ n, mime }]), the pictures each step looked at
// (agy-media.js reads them, as the account that keeps the conversation).
function parseAgyConversation(absPath, { mtimeMs = null, media = new Map(), includeAllSystem = false } = {}) {
  const messages = [];
  const sessionId = path.basename(absPath).replace(/\.db$/i, '');
  const brainDir = path.join(path.dirname(path.dirname(absPath)), 'brain', sessionId);
  const meta = { sessionId, cwd: null, gitBranch: null, firstTs: null, lastTs: null, rootId: null, parentSession: null, ctx: null,
    agy: { parentId: null, helper: false, model: null, concreteModel: null, contextWindow: null, manifest: null } };
  const order = [];
  let db;
  try { db = openDb(absPath); } catch (e) { throw new Error('cannot open this Antigravity conversation: ' + e.message); }
  let steps;
  let gm = null;
  try {
    const t = trajectoryMeta(db);
    meta.cwd = t.cwd; meta.gitBranch = t.gitBranch; meta.firstTs = t.createdAt;
    meta.agy.parentId = t.parentId; meta.agy.helper = !!t.parentId || t.nesting > 0;
    meta.rootId = 'agy:' + (t.rootId || meta.sessionId);
    gm = latestGenMetadataFromDb(db);
    if (gm) {
      meta.agy.model = gm.model;
      meta.agy.concreteModel = gm.concreteModel;
      meta.agy.contextWindow = gm.contextWindow;
      meta.agy.maxOutput = gm.maxOutput;
      meta.agy.manifest = gm.manifest;
    }
    steps = stepsOf(db);
  } finally { try { db.close(); } catch {} }

  // Tool calls that have a step of their own: shown from that step (with
  // its result), not again from the answer that asked for them.
  const stepped = new Set();
  for (const s of steps) { const c = callOf(one(msg(one(s.f, 5)), 4)); if (c.id) stepped.add(c.id); }
  let lastTs = null;
  let lastContextTokens = 0;
  let pendingCompactionMsg = null;
  for (const s of steps) {
    const f = s.f, type = num(one(f, 1)), status = num(one(f, 4)), md = msg(one(f, 5));
    const ts = isoOf(one(md, 1));
    const eid = 's' + s.idx;
    const isUnfinished = UNFINISHED.has(status);
    const before = messages.length;
    const push = m => { m.eid = eid; m.ts = ts; if (isUnfinished) m.unfinished = true; messages.push(m); };
    if (ts) { if (!meta.firstTs) meta.firstTs = ts; lastTs = isoOf(one(md, 8)) || ts; }
    if (type === TYPE.USER_INPUT || one(f, 19)) {
      const u = msg(one(f, 19));
      // A history Chattering put before the first message when the
      // conversation moved here (harness/handoff.js): taken off.
      const text = require('../../../harness/handoff.js').splitPrompt(str(one(u, 2)) || all(u, 3).map(v => str(one(msg(v), 1))).filter(Boolean).join('\n') || str(one(u, 1))).text;
      const images = userPictures(u).map((p, i) => (p ? { entry: eid, path: String(i), mime: p.mime } : null)).filter(Boolean);
      if (text.trim() || images.length) push({ role: 'user', text, images });
    } else if (type === TYPE.PLANNER_RESPONSE || one(f, 20)) {
      const p = msg(one(f, 20));
      const usage = usageOf(md);
      const stepModel = (gm && (gm.concreteModel || gm.model)) || null;
      const stepWin = (gm && gm.contextWindow) || null;
      let stepUsage = null;
      if (usage) {
        const ctxTok = usage.input + usage.cacheRead;
        if (pendingCompactionMsg && !pendingCompactionMsg.afterTokens && ctxTok > 0) {
          pendingCompactionMsg.afterTokens = ctxTok;
          pendingCompactionMsg = null;
        }
        const delta = lastContextTokens > 0 ? ctxTok - lastContextTokens : null;
        lastContextTokens = ctxTok;
        stepUsage = {
          contextTokens: ctxTok,
          ...(stepWin ? { contextWindow: stepWin } : {}),
          input: ctxTok,
          inputNew: usage.input,
          cacheRead: usage.cacheRead,
          cacheWrite: 0,
          output: usage.output,
          ...(usage.thinking > 0 ? { thinking: usage.thinking } : {}),
          ...(delta != null ? { contextDelta: delta } : {}),
          stepIdx: s.idx,
          source: 'agy-db',
        };
        meta.ctx = { used: ctxTok + usage.output, contextTokens: ctxTok, provider: 'agy', model: stepModel, window: stepWin, input: usage.input, cacheRead: usage.cacheRead, output: usage.output, thinking: usage.thinking };
      }
      const thinking = str(one(p, 3));
      if (thinking.trim()) push({ role: 'thinking', text: cap(thinking, 64000), ...(stepUsage ? { usage: stepUsage } : {}), ...(stepModel ? { model: stepModel } : {}) });
      const text = str(one(p, 8)) || str(one(p, 1));
      if (text.trim()) push({ role: 'assistant', text, provider: 'agy', ...(stepModel ? { model: stepModel } : {}), ...(stepUsage ? { usage: stepUsage } : {}) });
      else if (stepUsage && !thinking.trim()) {
        // Tool-only planner response: still record usage marker for accurate per-turn tracking
        push({ role: 'usage', usage: stepUsage, ...(stepModel ? { model: stepModel } : {}) });
      }
      for (const v of all(p, 7)) { const c = callOf(v); if (c.name && !stepped.has(c.id)) push(toolMessageOf(c, null, meta.cwd, { brainDir })); }
    } else if (type === TYPE.CHECKPOINT || one(f, 30)) {
      const cp = parseCheckpoint(f, md);
      if (cp && (cp.summary || cp.beforeTokens > 0)) {
        const beforeTok = cp.beforeTokens || lastContextTokens || 0;
        const cMsg = {
          role: 'compaction',
          text: cp.summary || 'Antigravity compacted earlier conversation steps.',
          stepIdx: s.idx,
          beforeTokens: beforeTok,
          afterTokens: 0,
          preservedUserIntents: cp.preservedUserIntents,
          preservedUserCount: cp.preservedUserIntents.length,
          tasksCount: cp.tasksCount,
          fileDiffsCount: cp.fileDiffsCount,
          source: 'agy-checkpoint',
        };
        push(cMsg);
        pendingCompactionMsg = cMsg;
      }
    } else if (type === TYPE.SYSTEM_MESSAGE || one(f, 114)) {
      const said = str(one(msg(one(f, 114)), 1));
      const cls = classifySystemMessage(said);
      if (cls.kind === 'context-given') {
        push({ role: 'event', customType: 'context-given', text: cls.given.text, labels: cls.given.labels, tokens: cls.given.tokens });
      } else if (cls.kind === 'mode-switch') {
        push({ role: 'event', customType: 'mode-switch', text: cls.mode.key ? 'mode: ' + (cls.mode.label || cls.mode.key) : 'no prompt mode', mode: cls.mode });
        meta.agy.mode = cls.mode;
      } else if (includeAllSystem && said.trim()) {
        push({ role: 'event', customType: 'agy-' + cls.kind, label: cls.label, text: said, ...(cls.senderId ? { senderId: cls.senderId } : {}) });
      }
    } else if (type === TYPE.ERROR_MESSAGE || one(f, 24)) {
      const text = errorText(one(msg(one(f, 24)), 3));
      push({ role: 'abort', text: cap('stopped' + (text ? ': ' + text : ''), 500) });
    } else {
      const call = callOf(one(md, 4));
      if (call.name) {
        const g = msg(one(f, 140));
        const args = {};
        for (const v of all(g, 1)) { const kv = msg(v); args[str(one(kv, 1))] = str(one(kv, 2)); }
        const result = str(one(msg(one(g, 2)), 1));
        const tool = toolMessageOf(call, Object.keys(args).length ? args : null, meta.cwd, { brainDir, resultText: result });
        if (!tool.id) tool.id = eid;
        push(tool);
        const code = /The command exited with code (-?\d+)/.exec(result);
        const failed = status === STATUS.ERROR || (code && Number(code[1]) !== 0);
        // The pictures this step looked at (files beside the database).
        const seen = (media.get(s.idx) || []).map(m => ({ entry: eid, path: 'media:' + m.n, mime: m.mime }));
        if (result.trim() || failed || seen.length) push({ role: 'toolresult', text: cap(result || errorText(one(f, 31))), images: seen, paths: [], tid: tool.id, err: !!failed });
      }
    }
    if (status === STATUS.CANCELED || status === STATUS.INTERRUPTED) push({ role: 'abort', text: 'interrupted by you' });
    else if (status === STATUS.ERROR && type !== TYPE.ERROR_MESSAGE && !one(md, 4)) {
      const text = errorText(one(f, 31));
      push({ role: 'abort', text: cap('stopped' + (text ? ': ' + text : ''), 500) });
    }
    if (messages.length > before) order.push(eid);
  }
  meta.lastTs = lastTs || (mtimeMs ? new Date(mtimeMs).toISOString() : null);
  if (!meta.firstTs) meta.firstTs = meta.lastTs;
  const entryParents = order.map((id, i) => [id, i ? order[i - 1] : null]);
  return { meta, messages, entryParents };
}

function usageOf(md) {
  const u = msg(one(md, 9));
  const input = num(one(u, 2)), output = num(one(u, 3)), cacheRead = num(one(u, 5));
  const thinking = num(one(u, 9)), textOut = num(one(u, 10));
  return input + output + cacheRead > 0
    ? { input, output, cacheRead, thinking, textOut, contextTokens: input + cacheRead }
    : null;
}

// ---- the step in progress ----
// What the program is doing now, from the newest rows only (cheap whatever
// the conversation's length): null when its newest step is finished, else
//   { idx, state: 'generating' | 'running' | 'waiting' | 'queued',
//     kind: 'model' | 'tool', think, text, tool: { name, summary, text },
//     out, startedAt }
// with the words so far (their end, when long), and `last`: the newest
// finished model call's tokens. `steps`: how many steps there are.
const LIVE_TEXT = 6000, LIVE_OUT = 4000;
const tail = (t, n) => { const v = String(t || ''); return v.length > n ? '\u2026' + v.slice(v.length - n) : v; };
function liveStep(absPath) {
  let db, rows = [], total = 0, gm = null;
  try {
    db = openDb(absPath);
    rows = db.prepare('select idx, step_type, status, step_payload from steps order by idx desc limit 8').all();
    total = rows.length ? Number(rows[0].idx) + 1 : 0;
    gm = latestGenMetadataFromDb(db);
  } catch (e) { return { steps: 0, step: null, last: null, contextWindow: null, model: null, checkpoint: null, error: e.message }; }
  finally { try { db && db.close(); } catch {} }
  let step = null, last = null, checkpoint = null;
  for (const r of rows) {
    const f = fields(r.step_payload ? Buffer.from(r.step_payload) : null), md = msg(one(f, 5));
    const status = Number(r.status), state = UNFINISHED.get(status) || null;
    const stepType = Number(r.step_type);
    const planner = stepType === TYPE.PLANNER_RESPONSE || one(f, 20);
    if (!checkpoint && (stepType === TYPE.CHECKPOINT || one(f, 30)) && !state) {
      const cp = parseCheckpoint(f, md);
      if (cp) checkpoint = { idx: Number(r.idx), ...cp };
    }
    if (planner && !last && !state) {
      const u = usageOf(md);
      if (u) last = { idx: Number(r.idx), ...u, contextWindow: (gm && gm.contextWindow) || null };
    }
    if (!state || step) continue;
    // Only the newest step counts as "now": an older unfinished row is a
    // step the program left behind.
    if (Number(r.idx) !== total - 1) continue;
    const startedAt = isoOf(one(md, 1));
    if (planner) {
      const p = msg(one(f, 20));
      const rawThink = str(one(p, 3));
      const calls = all(p, 7).map(callOf).filter(c => c.name).map(c => { const t = toolMessageOf(c, null, null); return { name: t.name, summary: t.summary || '', text: tail(t.text, 400) }; });
      step = { idx: Number(r.idx), state, kind: 'model', think: tail(rawThink, LIVE_TEXT), thinkFull: rawThink, text: tail(str(one(p, 8)) || str(one(p, 1)), LIVE_TEXT), calls, startedAt };
    } else {
      const call = callOf(one(md, 4));
      if (!call.name) continue;
      const g = msg(one(f, 140));
      const args = {};
      for (const v of all(g, 1)) { const kv = msg(v); args[str(one(kv, 1))] = str(one(kv, 2)); }
      const t = toolMessageOf(call, Object.keys(args).length ? args : null, null);
      step = { idx: Number(r.idx), callId: call.id || ('s' + r.idx), rawName: call.name, rawArgs: parseJson(call.args) || args, state, kind: 'tool', tool: { name: t.name, summary: t.summary || '', text: tail(t.text, 2000) }, out: tail(str(one(msg(one(g, 2)), 1)), LIVE_OUT), startedAt };
    }
  }
  return {
    steps: total,
    step,
    last,
    contextWindow: (gm && gm.contextWindow) || null,
    model: (gm && (gm.concreteModel || gm.model)) || null,
    checkpoint,
  };
}

// Incremental turn step poller for `agy.js` (150ms WAL sideband).
// Unlike `liveStep()`, which only inspects the single newest unfinished row,
// `pollTurnDb()` tracks EVERY step created after `afterIdx` plus any earlier
// still-unfinished `openIndices` (e.g. a backgrounded `run_command`). This
// bypasses `agy --output-format stream-json`'s strict sequential cursor, which
// head-of-line blocks all later `step_update` envelopes until an earlier
// backgrounded task finishes.
//
// Performance: first runs a metadata-only query (`idx, step_type, status,
// length(step_payload)`) and only fetches/decodes `step_payload` BLOBs for rows
// that are new or whose `(status, len)` changed since `knownMeta`.
const BG_TASK_STUB_RE = /Tool is running as a background task\b/i;
function pollTurnDb(absPath, { afterIdx = -1, openIndices = [], knownMeta = null, needGenMeta = false } = {}) {
  let db;
  try {
    db = openDb(absPath);
    const maxRow = db.prepare('select coalesce(max(idx), -1) as max_idx from steps').get();
    const maxIdx = maxRow && Number.isFinite(Number(maxRow.max_idx)) ? Number(maxRow.max_idx) : -1;
    const total = maxIdx + 1;

    const after = Number.isInteger(afterIdx) ? afterIdx : -1;
    const watch = [...new Set(
      (Array.isArray(openIndices) ? openIndices : [])
        .map(Number)
        .filter(n => Number.isInteger(n) && n >= 0 && n <= after)
    )].sort((a, b) => a - b);

    const metaSql = watch.length
      ? `select idx, step_type, status, length(step_payload) as len from steps where idx > ? or idx in (${watch.map(() => '?').join(',')}) order by idx`
      : 'select idx, step_type, status, length(step_payload) as len from steps where idx > ? order by idx';
    const rawMeta = db.prepare(metaSql).all(after, ...watch);
    const metaRows = [];
    const changedIndices = [];
    let wantGenMeta = Boolean(needGenMeta);

    for (const r of rawMeta) {
      const idx = Number(r.idx);
      const stepType = Number(r.step_type);
      const status = Number(r.status);
      const len = Number(r.len || 0);
      metaRows.push({ idx, stepType, status, len });
      const prev = knownMeta && typeof knownMeta.get === 'function' ? knownMeta.get(idx) : null;
      if (!prev || prev.status !== status || prev.len !== len || idx > after) {
        changedIndices.push(idx);
        if (stepType === TYPE.PLANNER_RESPONSE || stepType === TYPE.CHECKPOINT) wantGenMeta = true;
      }
    }

    if (!changedIndices.length) {
      return {
        total,
        maxIdx,
        metaRows,
        steps: [],
        checkpoints: [],
        lastUsage: null,
        model: null,
        contextWindow: null,
      };
    }

    const gm = wantGenMeta ? latestGenMetadataFromDb(db) : null;
    const contextWindow = (gm && gm.contextWindow) || null;
    const model = (gm && (gm.concreteModel || gm.model)) || null;

    const payloadRows = db.prepare(
      `select idx, step_type, status, step_payload from steps where idx in (${changedIndices.map(() => '?').join(',')}) order by idx`
    ).all(...changedIndices);

    const steps = [];
    const checkpoints = [];
    let lastUsage = null;

    for (const r of payloadRows) {
      const idx = Number(r.idx);
      const stepType = Number(r.step_type);
      const status = Number(r.status);
      const f = fields(r.step_payload ? Buffer.from(r.step_payload) : null);
      const md = msg(one(f, 5));
      const unfinishedState = UNFINISHED.get(status) || null;
      const done = !unfinishedState;
      const state = unfinishedState
        || (status === STATUS.ERROR ? 'error'
          : status === STATUS.CANCELED ? 'canceled'
            : status === STATUS.INTERRUPTED ? 'interrupted'
              : 'done');
      const isError = status === STATUS.ERROR;
      const createdAtMs = msOf(one(md, 1));
      const completedAtMs = msOf(one(md, 8));

      if (stepType === TYPE.CHECKPOINT || one(f, 30)) {
        const cp = parseCheckpoint(f, md);
        if (cp && done) checkpoints.push({ idx, ...cp });
        steps.push({ idx, stepType, status, state, done, isError, kind: 'checkpoint', checkpoint: cp, createdAtMs, completedAtMs });
        continue;
      }
      if (stepType === TYPE.USER_INPUT || one(f, 19)) {
        steps.push({ idx, stepType, status, state, done, isError, kind: 'user', createdAtMs, completedAtMs });
        continue;
      }
      if (stepType === TYPE.SYSTEM_MESSAGE || one(f, 114)) {
        const text = str(one(msg(one(f, 114)), 1));
        steps.push({ idx, stepType, status, state, done, isError, kind: 'system', text, createdAtMs, completedAtMs });
        continue;
      }
      if (stepType === TYPE.ERROR_MESSAGE || one(f, 24)) {
        const error = errorText(one(msg(one(f, 24)), 3));
        steps.push({ idx, stepType, status, state, done, isError: true, kind: 'error', error, createdAtMs, completedAtMs });
        continue;
      }
      if (stepType === TYPE.PLANNER_RESPONSE || one(f, 20)) {
        const p = msg(one(f, 20));
        const think = str(one(p, 3));
        const text = str(one(p, 8)) || str(one(p, 1));
        const u = usageOf(md);
        const hasToolCalls = all(p, 7).length > 0;
        if (u && done) {
          lastUsage = { idx, ...u, contextWindow };
        }
        steps.push({ idx, stepType, status, state, done, isError, kind: 'model', think, text, usage: u, hasToolCalls, createdAtMs, completedAtMs });
        continue;
      }

      const call = callOf(one(md, 4));
      if (!call.name) continue;
      const g = msg(one(f, 140));
      let args = parseJson(call.args);
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        const genericArgs = {};
        for (const v of all(g, 1)) {
          const kv = msg(v);
          const k = str(one(kv, 1));
          if (k) genericArgs[k] = str(one(kv, 2));
        }
        args = genericArgs;
      }
      const rawResult = str(one(msg(one(g, 2)), 1));
      const errMsg = errorText(one(f, 31));
      const isBackgroundStub = Boolean(rawResult && BG_TASK_STUB_RE.test(rawResult));
      const isShell = call.name === 'run_command';
      const result = rawResult
        ? ((isShell || isError)
          ? (rawResult.length > 16000 ? rawResult.slice(-16000) : rawResult)
          : cap(rawResult, MAX_TEXT))
        : '';
      steps.push({
        idx,
        stepType,
        status,
        state,
        done,
        isError,
        kind: 'tool',
        nativeCallId: call.id || null,
        name: call.name,
        args,
        result,
        error: errMsg,
        isBackgroundStub,
        createdAtMs,
        completedAtMs,
      });
    }

    return {
      total,
      maxIdx,
      metaRows,
      steps,
      checkpoints,
      lastUsage,
      model,
      contextWindow,
    };
  } catch {
    return null;
  } finally {
    try { db && db.close(); } catch {}
  }
}

// Read exact per-call context usage & compactions from an Antigravity SQLite DB
// starting after `afterStepIdx` (used at turn completion by `agy.js` so `node.usage`
// always holds the true last-call context fill instead of stream-json's cumulative sum).
function readTurnTelemetry(absPath, afterStepIdx = -1) {
  let db;
  try {
    db = openDb(absPath);
    const gm = latestGenMetadataFromDb(db);
    const rows = db.prepare('select idx, step_type, status, step_payload from steps where idx > ? order by idx').all(Number(afterStepIdx));
    let prevCtx = 0;
    if (afterStepIdx >= 0) {
      const prevRow = db.prepare('select step_payload from steps where idx <= ? and step_type = ? order by idx desc limit 1').get(Number(afterStepIdx), TYPE.PLANNER_RESPONSE);
      if (prevRow && prevRow.step_payload) {
        const pu = usageOf(msg(one(fields(Buffer.from(prevRow.step_payload)), 5)));
        if (pu) prevCtx = pu.contextTokens;
      }
    }
    const calls = [];
    const compactions = [];
    let turnOutputTotal = 0;
    let turnThinkingTotal = 0;
    let lastUsage = null;
    let runningPrev = prevCtx;
    let lastResponseIdx = -1;
    let lastTurnErrorIdx = -1;
    let lastTurnErrorText = '';
    for (const r of rows) {
      if (!r || !r.step_payload) continue;
      const idx = Number(r.idx);
      const status = Number(r.status);
      const f = fields(Buffer.from(r.step_payload));
      const md = msg(one(f, 5));
      const st = Number(r.step_type);
      if (st === TYPE.PLANNER_RESPONSE || one(f, 20)) {
        const p = msg(one(f, 20));
        const respText = (str(one(p, 8)) || str(one(p, 1)) || '').trim();
        const toolCalls = all(p, 7).map(callOf).filter(c => c.name);
        if (status === STATUS.DONE && (respText.length > 0 || toolCalls.length === 0)) {
          lastResponseIdx = idx;
        } else if (status === STATUS.ERROR) {
          lastTurnErrorIdx = idx;
          lastTurnErrorText = errorText(one(f, 31)) || lastTurnErrorText;
        } else if (status === STATUS.CANCELED || status === STATUS.INTERRUPTED) {
          lastTurnErrorIdx = idx;
        }
        const u = usageOf(md);
        if (!u) continue;
        const delta = runningPrev > 0 ? u.contextTokens - runningPrev : null;
        if (compactions.length && !compactions[compactions.length - 1].afterTokens) {
          compactions[compactions.length - 1].afterTokens = u.contextTokens;
        }
        runningPrev = u.contextTokens;
        turnOutputTotal += u.output;
        turnThinkingTotal += u.thinking;
        calls.push({
          idx,
          contextTokens: u.contextTokens,
          inputNew: u.input,
          cacheRead: u.cacheRead,
          output: u.output,
          thinking: u.thinking,
          ...(delta != null ? { delta } : {}),
        });
        lastUsage = u;
      } else if (st === TYPE.CHECKPOINT || one(f, 30)) {
        const cp = parseCheckpoint(f, md);
        if (cp) {
          compactions.push({
            stepIdx: idx,
            summary: cp.summary,
            beforeTokens: cp.beforeTokens || runningPrev || 0,
            afterTokens: 0,
            preservedUserIntents: cp.preservedUserIntents,
            preservedUserCount: cp.preservedUserIntents.length,
            tasksCount: cp.tasksCount,
            fileDiffsCount: cp.fileDiffsCount,
          });
        }
      } else if (st === TYPE.ERROR_MESSAGE || one(f, 24)) {
        lastTurnErrorIdx = idx;
        lastTurnErrorText = errorText(one(msg(one(f, 24)), 3)) || lastTurnErrorText;
      } else if (status === STATUS.ERROR && !one(md, 4)) {
        lastTurnErrorIdx = idx;
        lastTurnErrorText = errorText(one(f, 31)) || lastTurnErrorText;
      } else if (status === STATUS.CANCELED || status === STATUS.INTERRUPTED) {
        lastTurnErrorIdx = idx;
      }
    }
    const turnHealth = {
      stepCount: rows.length,
      lastResponseIdx,
      lastTurnErrorIdx,
      lastTurnErrorText: lastTurnErrorText || null,
      cleanCompletion: lastResponseIdx >= 0 && lastTurnErrorIdx < lastResponseIdx,
    };
    if (!lastUsage) return { usage: null, compactions, genMeta: gm, turnHealth };
    const ctxWin = (gm && gm.contextWindow) || 0;
    const contextDelta = prevCtx > 0 ? lastUsage.contextTokens - prevCtx : null;
    return {
      usage: {
        contextTokens: lastUsage.contextTokens,
        ...(ctxWin > 0 ? { contextWindow: ctxWin } : {}),
        input: lastUsage.contextTokens,
        inputNew: lastUsage.input,
        cacheRead: lastUsage.cacheRead,
        cacheWrite: 0,
        output: turnOutputTotal || lastUsage.output,
        ...(turnThinkingTotal > 0 ? { thinking: turnThinkingTotal } : {}),
        ...(contextDelta != null ? { contextDelta } : {}),
        ...(compactions.length ? { compacted: true } : {}),
        source: 'agy-db',
        calls: calls.slice(-40),
      },
      compactions,
      genMeta: gm,
      turnHealth,
    };
  } catch {
    return null;
  } finally {
    try { db && db.close(); } catch {}
  }
}

// Subagent conversation IDs that have delivered a `[Message] ... sender=<uuid>`
// system_message step back to a parent Antigravity conversation DB.
const SENDER_UUID_RE = /sender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;
function subagentReportSenders(absPath) {
  const senders = new Set();
  let db;
  try {
    db = openDb(absPath);
    const rows = db.prepare('select step_payload from steps where step_type = ? order by idx').all(TYPE.SYSTEM_MESSAGE);
    for (const r of rows) {
      if (!r || !r.step_payload) continue;
      const text = Buffer.from(r.step_payload).toString('utf8');
      SENDER_UUID_RE.lastIndex = 0;
      let m;
      while ((m = SENDER_UUID_RE.exec(text)) !== null) {
        senders.add(m[1].toLowerCase());
      }
    }
  } catch {}
  finally { try { db && db.close(); } catch {} }
  return senders;
}

// The pictures of a message, in one numbering: those given as base64
// (field 5), then those pasted with the program's paste key (field 9, their
// bytes as they are). An entry that is no picture keeps its place (null),
// so a number always names the same one.
function userPictures(u) {
  const out = [];
  for (const v of all(u, 5)) { const im = msg(v), data = str(one(im, 1)), mime = str(one(im, 2)) || 'image/png'; out.push(data && /^image\//.test(mime) ? { mime, body: () => Buffer.from(data, 'base64') } : null); }
  for (const v of all(u, 9)) { const im = msg(v), mime = str(one(im, 1)), bytes = one(im, 2); out.push(Buffer.isBuffer(bytes) && bytes.length && /^image\//.test(mime) ? { mime, body: () => Buffer.from(bytes) } : null); }
  return out;
}

// A picture the person pasted: step "s<idx>", picture number `index`.
// (Those a step looked at are files: harness/agy-media.js.)
function agyImageAt(absPath, entry, index) {
  const m = /^s(\d+)$/.exec(String(entry || ''));
  if (!m) return null;
  let db;
  try {
    db = openDb(absPath);
    const row = db.prepare('select step_payload from steps where idx = ?').get(Number(m[1]));
    if (!row || !row.step_payload) return null;
    const pic = userPictures(msg(one(fields(Buffer.from(row.step_payload)), 19)))[Number(index)];
    if (!pic || !/^image\/(png|jpeg|gif|webp)$/.test(pic.mime)) return null;
    return { body: pic.body(), mime: pic.mime };
  } catch { return null; } finally { try { db && db.close(); } catch {} }
}

// The arguments of one tool call, whole (the transcript keeps them cut):
// the page of a widget Chattering's show tool drew. `entry`: its step
// ("s<idx>"), when known; `callId`: the call. For call_mcp_tool, the
// arguments given to the server's tool. null when there is no such call.
function agyToolArgs(absPath, entry, callId) {
  const synthM = /^agy_s(\d+)$/.exec(String(callId || ''));
  const m = /^s(\d+)$/.exec(String(entry || '')) || synthM;
  let db;
  try {
    db = openDb(absPath);
    const rows = m ? [db.prepare('select step_payload from steps where idx = ?').get(Number(m[1]))].filter(Boolean)
      : db.prepare('select step_payload from steps order by idx').all();
    for (const row of rows) {
      if (!row.step_payload) continue;
      const f = fields(Buffer.from(row.step_payload));
      const calls = [callOf(one(msg(one(f, 5)), 4)), ...all(msg(one(f, 20)), 7).map(callOf)];
      const call = calls.find(c => c.id && c.id === String(callId))
        || (synthM ? calls.find(c => c.name) : null);
      if (!call) continue;
      const g = msg(one(f, 140));
      let args = parseJson(call.args);
      if (!args || typeof args !== 'object') {
        const genericArgs = {};
        for (const v of all(g, 1)) {
          const kv = msg(v);
          const k = str(one(kv, 1));
          if (k) genericArgs[k] = str(one(kv, 2));
        }
        args = genericArgs;
      }
      const result = str(one(msg(one(g, 2)), 1));
      const mcp = call.name === 'call_mcp_tool' ? mcpCallOf(args) : null;
      return mcp
        ? { server: mcp.server, tool: mcp.tool, args: mcp.args, ...(result ? { result } : {}) }
        : { tool: call.name, args, ...(result ? { result } : {}) };
    }
    return null;
  } catch { return null; } finally { try { db && db.close(); } catch {} }
}

// Read full thinking text for a single planner step by index (read-only).
// Used by `agy.js` as a non-wire-filter backfill when a planner step finishes
// faster than the 150 ms `.db-wal` poll or emits its final thinking tokens right
// before text / tool calls.
function readStepThinking(absPath, stepIdx) {
  if (!absPath || !Number.isInteger(stepIdx) || stepIdx < 0) return '';
  let db;
  try {
    db = openDb(absPath);
    const row = db.prepare('select step_type, step_payload from steps where idx = ?').get(stepIdx);
    if (!row || !row.step_payload) return '';
    const f = fields(Buffer.from(row.step_payload));
    if (Number(row.step_type) !== TYPE.PLANNER_RESPONSE && !one(f, 20)) return '';
    return str(one(msg(one(f, 20)), 3));
  } catch {
    return '';
  } finally {
    try { db && db.close(); } catch {}
  }
}

module.exports = {
  parseAgyConversation,
  agyImageAt,
  agyToolArgs,
  readStepThinking,
  isAgyConversation,
  agyConversationsDir,
  fields,
  one,
  all,
  str,
  msg,
  num,
  isoOf,
  msOf,
  openDb,
  trajectoryMeta,
  stepsOf,
  callOf,
  errorText,
  toolMessageOf,
  usageOf,
  parseCheckpoint,
  decodeGenMetadataRow,
  decodeFullGenMetadataRow,
  latestGenMetadataFromDb,
  readFullGenMetadata,
  classifySystemMessage,
  liveStep,
  pollTurnDb,
  readTurnTelemetry,
  subagentReportSenders,
  TYPE,
  STATUS,
  UNFINISHED,
};
