'use strict';
// File changes and tool-call metadata of an Antigravity CLI conversation
// (conversations/<id>.db), turned into the edit operations Chattering uses
// for Files Changed, Review Whole Turn, inline clicked diffs, per-line blame
// history, the file ledger, and StepChanges strips.
//
// Read-only, pure SQLite/protobuf parsing (no fs/child_process touches;
// called through person-ops.js 'agent.diffs' and 'agent.tools' so files on
// another OS account are read as their owner).

const path = require('node:path');
const { fileURLToPath } = require('node:url');
const agy = require('./agy-transcript.js');

const { STATUS } = agy;

function parseJson(s) {
  if (!s || typeof s !== 'string') return null;
  try { return JSON.parse(s); } catch { return null; }
}

function resolveTarget(raw, cwd) {
  if (typeof raw !== 'string' || !raw) return null;
  let p = raw;
  if (p.startsWith('file://')) {
    try { p = fileURLToPath(p); } catch {}
  }
  return path.resolve(cwd || '/', p);
}

function stepOutcome(status, resultText, errorText) {
  if (status === STATUS.ERROR || status === STATUS.CANCELED || status === STATUS.INTERRUPTED) return 'failed';
  if (errorText && String(errorText).trim()) return 'failed';
  const r = String(resultText || '');
  if (/^Error:|failed to |cannot |read-only file system|permission denied/i.test(r)) return 'failed';
  const code = /The command exited with code (-?\d+)/.exec(r);
  if (code) return Number(code[1]) === 0 ? 'applied' : 'failed';
  if (status === STATUS.DONE) return 'applied';
  return 'unknown';
}

// Extract structured edit/write operations from one tool call's arguments.
// Covers both 1.0 tools (write_to_file, replace_file_content,
// multi_replace_file_content) and 1.3+ tools (write_file, edit_file,
// create_file).
function opsFromToolCall({ callId, ts, name, args, cwd, outcome, result }) {
  const ops = [];
  const a = args && typeof args === 'object' ? args : {};
  if (name === 'run_command') {
    const cmd = typeof a.CommandLine === 'string' ? a.CommandLine : typeof a.command === 'string' ? a.command : '';
    if (cmd.trim()) {
      ops.push({ callId, ts, kind: 'shell', path: null, command: cmd, outcome: outcome || 'unknown', result: result ? String(result).slice(0, 2000) : null, editIndex: 0 });
    }
    return ops;
  }
  const target = resolveTarget(a.Path || a.TargetFile || a.AbsolutePath || a.FilePath || null, cwd);
  if (!target) return ops;
  const base = { callId, ts, path: target, outcome: outcome || 'unknown', result: result ? String(result).slice(0, 2000) : null };

  if (name === 'write_file' || name === 'write_to_file' || name === 'create_file') {
    const content = typeof a.Content === 'string' ? a.Content
      : typeof a.CodeContent === 'string' ? a.CodeContent
      : typeof a.content === 'string' ? a.content : '';
    if (a.Append === true || a.append === true) {
      ops.push({ ...base, kind: 'edit', oldText: '', newText: content, editIndex: 0 });
    } else {
      ops.push({ ...base, kind: 'write', oldText: null, newText: content, editIndex: 0 });
    }
    return ops;
  }

  if (name === 'edit_file' || name === 'replace_file_content') {
    const oldText = typeof a.Target === 'string' ? a.Target
      : typeof a.TargetContent === 'string' ? a.TargetContent
      : typeof a.old_string === 'string' ? a.old_string : null;
    const newText = typeof a.Replacement === 'string' ? a.Replacement
      : typeof a.ReplacementContent === 'string' ? a.ReplacementContent
      : typeof a.new_string === 'string' ? a.new_string : '';
    if (oldText != null) {
      ops.push({ ...base, kind: 'edit', oldText, newText, editIndex: 0 });
    }
    return ops;
  }

  if (name === 'multi_replace_file_content') {
    let chunks = a.ReplacementChunks || a.chunks || [];
    if (typeof chunks === 'string') chunks = parseJson(chunks) || [];
    if (Array.isArray(chunks)) {
      let i = 0;
      for (const ch of chunks) {
        if (!ch || typeof ch !== 'object') continue;
        const oldText = typeof ch.TargetContent === 'string' ? ch.TargetContent : typeof ch.Target === 'string' ? ch.Target : null;
        const newText = typeof ch.ReplacementContent === 'string' ? ch.ReplacementContent : typeof ch.Replacement === 'string' ? ch.Replacement : '';
        if (oldText != null) ops.push({ ...base, kind: chunks.length > 1 ? 'multi-edit' : 'edit', oldText, newText, editIndex: i++ });
      }
    }
    return ops;
  }

  return ops;
}

function mergedToolArgs(call, genericMsg) {
  const typed = parseJson(call.args);
  if (typed && typeof typed === 'object') return typed;
  const out = {};
  for (const v of agy.all(genericMsg, 1)) {
    const kv = agy.msg(v);
    const k = agy.str(agy.one(kv, 1));
    const rawVal = agy.str(agy.one(kv, 2));
    if (!k) continue;
    const parsed = (rawVal.startsWith('{') || rawVal.startsWith('[')) ? parseJson(rawVal) : null;
    out[k] = parsed != null ? parsed : rawVal;
  }
  return out;
}

// Read all file-change edit operations from an Antigravity SQLite database.
function agyEditOps(absPath, { cwd: fallbackCwd = null } = {}) {
  let db, steps = [], cwd = fallbackCwd;
  try { db = agy.openDb(absPath); } catch { return []; }
  try {
    const meta = agy.trajectoryMeta(db);
    cwd = meta.cwd || fallbackCwd;
    steps = agy.stepsOf(db);
  } finally { try { db.close(); } catch {} }

  const stepped = new Set();
  for (const s of steps) {
    const c = agy.callOf(agy.one(agy.msg(agy.one(s.f, 5)), 4));
    if (c.id) stepped.add(c.id);
  }

  const ops = [];
  for (const s of steps) {
    const f = s.f, status = agy.num(agy.one(f, 4)), md = agy.msg(agy.one(f, 5));
    const ts = agy.isoOf(agy.one(md, 1));
    const p = agy.msg(agy.one(f, 20));
    // Unstepped tool calls still attached only to a planner response.
    for (const v of agy.all(p, 7)) {
      const c = agy.callOf(v);
      if (!c.name || stepped.has(c.id)) continue;
      const args = parseJson(c.args) || {};
      ops.push(...opsFromToolCall({ callId: c.id || ('s' + s.idx), ts, name: c.name, args, cwd, outcome: 'unknown', result: null }));
    }
    const call = agy.callOf(agy.one(md, 4));
    if (!call.name) continue;
    const g = agy.msg(agy.one(f, 140));
    const args = mergedToolArgs(call, g);
    const result = agy.str(agy.one(agy.msg(agy.one(g, 2)), 1));
    const err = agy.errorText(agy.one(f, 31));
    const outcome = stepOutcome(status, result, err);
    ops.push(...opsFromToolCall({
      callId: call.id || ('s' + s.idx),
      ts,
      name: call.name,
      args,
      cwd,
      outcome,
      result: result || err || null,
    }));
  }
  return ops;
}

// Tool map for step-changes.js: [{ id, name, input, ts, done, success, endTs }]
// normalized to the input keys step-changes.js expects (path, command).
function normalizeStepToolInput(name, args) {
  const a = args && typeof args === 'object' ? args : {};
  const p = a.Path || a.TargetFile || a.AbsolutePath || a.FilePath || a.path || a.file_path || null;
  if (name === 'run_command') {
    return { ...a, command: typeof a.CommandLine === 'string' ? a.CommandLine : (a.command || '') };
  }
  if (p) return { ...a, path: p };
  return a;
}

function agyToolList(absPath) {
  let db, steps = [], cwd = null;
  try { db = agy.openDb(absPath); } catch { return { cwd: null, tools: [] }; }
  try {
    const meta = agy.trajectoryMeta(db);
    cwd = meta.cwd || null;
    steps = agy.stepsOf(db);
  } finally { try { db.close(); } catch {} }

  const tools = [];
  for (const s of steps) {
    const f = s.f, status = agy.num(agy.one(f, 4)), md = agy.msg(agy.one(f, 5));
    const call = agy.callOf(agy.one(md, 4));
    if (!call.name) continue;
    const id = call.id || ('s' + s.idx);
    const ts = agy.isoOf(agy.one(md, 1)) || '';
    const endTs = agy.isoOf(agy.one(md, 8)) || ts;
    const g = agy.msg(agy.one(f, 140));
    const args = mergedToolArgs(call, g);
    const result = agy.str(agy.one(agy.msg(agy.one(g, 2)), 1));
    const err = agy.errorText(agy.one(f, 31));
    const outcome = stepOutcome(status, result, err);
    const done = status === STATUS.DONE || status === STATUS.ERROR || status === STATUS.CANCELED || status === STATUS.INTERRUPTED;
    const shown = ({ view_file: 'read', read_file: 'read', write_to_file: 'write', write_file: 'write', create_file: 'write', replace_file_content: 'edit', multi_replace_file_content: 'edit', edit_file: 'edit', run_command: 'bash' })[call.name] || call.name;
    tools.push({
      id,
      name: shown,
      rawName: call.name,
      input: normalizeStepToolInput(call.name, args),
      ts,
      done,
      success: done ? outcome !== 'failed' : null,
      endTs,
    });
  }
  return { cwd, tools };
}

module.exports = { agyEditOps, agyToolList, opsFromToolCall, stepOutcome };
