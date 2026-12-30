'use strict';
// What each step of a conversation changed in files, shown where it
// happened: under the steps, in the conversation (design/88).
//
// Evidence, strongest first:
//   observed  the step's own saved snapshots, before and after it ran
//             (checkpoint-extension.js), compared by Git: whatever wrote
//             the file (an edit tool, a shell redirect, a script the agent
//             ran), the change is seen, not guessed.
//   recorded  no snapshots (Claude Code, Pi in a terminal, older
//             conversations): the edit tool's own arguments, exact for what
//             the tool did, silent about anything else.
//   command   read from a shell command's text (a redirect, cp, tee) and
//             the file is there now; not observed.
//
// A snapshot pair covers the whole folder, so it also holds what ran beside
// the step: another conversation, a person, a build. A file the step named
// is the step's. A file it did not name is the step's only if nothing else
// is known to have changed it in that time: other steps' own snapshot pairs
// in the same folder, and other conversations' recorded edits, are
// subtracted; when other work ran there that cannot be accounted for, the
// file is listed apart ("also changed while this ran"), never claimed.
//
// Nothing here is saved. Each finished step's result is kept in memory
// (it cannot change); a box of steps is worked out from them on request.
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const LineDiff = require('./linediff');
const L = require('./task-locations');
const { isScratch } = require('./made');

const SHELL = /^(bash|shell|run_command|exec_command|shell_command|local_shell)$/i;
const FILE_TOOL = /^(write|write_file|write_to_file|create_file|edit|edit_file|replace|replace_file_content|multi_replace_file_content|multiedit|multi_edit|notebookedit|notebook_edit|str_replace_editor|apply_patch)$/i;
// Tools that do not write files themselves. What changed while they ran was
// someone else's work (a sub-agent's for delegate), never theirs.
const NO_WRITES = /^(read|read_file|view_file|view_file_outline|view_code_item|ls|list_dir|find|find_by_name|grep|grep_search|glob|web_?fetch|web_?search|search_web|read_url_content|todo_?write|todo_?read|show|artifact|delegate|delegate_\w+|invoke_subagent|send_message|task|agent_browser|ask_?\w*|chattering_\w+|records_\w+|goal_\w+|list_resources|read_resource|exit_?plan_?mode)$/i;
const TEXT_MAX = 2 * 1024 * 1024;
const IMAGE = /\.(png|jpe?g|gif|webp|avif|bmp|ico|svg)$/i;
const AUDIO = /\.(wav|mp3|ogg|oga|opus|m4a|aac|flac|weba)$/i;
const OTHER_OPEN_MS = 15 * 60 * 1000;   // a step with no end, assumed to run this long

class Lru {
  constructor(max) { this.max = max; this.map = new Map(); }
  get(k) { const v = this.map.get(k); if (v !== undefined) { this.map.delete(k); this.map.set(k, v); } return v; }
  set(k, v) { this.map.delete(k); this.map.set(k, v); while (this.map.size > this.max) this.map.delete(this.map.keys().next().value); }
}

function lineTotal(text) {
  if (!text) return 0;
  let n = 1;
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) n++;
  return text.endsWith('\n') ? n - 1 : n;
}
function lineStats(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length > TEXT_MAX || b.length > TEXT_MAX) return null;
  if (a === '' || b === '') return { add: lineTotal(b), del: lineTotal(a) };
  const { added, removed } = LineDiff.scriptStats(LineDiff.diffLines(a, b));
  return { add: added, del: removed };
}
const isText = buf => !buf.includes(0) && Buffer.from(buf.toString('utf8')).equals(buf);

// The tool calls of one conversation file: Pi, Claude Code, Codex,
// Antigravity (.db SQLite) and Muse Code.
const sessions = new Lru(64);
async function sessionTools(file, readText = f => fsp.readFile(f, 'utf8'), { stat = f => fsp.stat(f), readDbTools = null } = {}) {
  const st = await stat(file);
  const wal = /\.db$/i.test(String(file || '')) ? await Promise.resolve().then(() => stat(file + '-wal')).catch(() => null) : null;
  const sig = (wal ? Math.max(st.mtimeMs, wal.mtimeMs) : st.mtimeMs) + ':' + (st.size + (wal ? wal.size : 0));
  const hit = sessions.get(file);
  if (hit && hit.sig === sig) return hit;
  const tools = new Map();
  if (/\.db$/i.test(String(file || ''))) {
    const rawTools = readDbTools ? await readDbTools(file) : require('./harness/agy-diffs.js').agyToolList(file);
    const list = Array.isArray(rawTools) ? rawTools : (rawTools && rawTools.tools) || [];
    for (const t of list) if (t && t.id) tools.set(t.id, t);
    const out = { sig, tools };
    sessions.set(file, out);
    return out;
  }
  const raw = await readText(file);
  for (const line of raw.split('\n')) {
    if (!line) continue;
    let row; try { row = JSON.parse(line); } catch { continue; }
    // Codex rollout JSONL (response_item function_call / custom_tool_call / local_shell_call).
    if (row.type === 'response_item' && row.payload && typeof row.payload === 'object') {
      const it = row.payload, itTs = row.timestamp || '';
      const id = it.call_id || it.id || null;
      if ((it.type === 'function_call' || it.type === 'custom_tool_call' || it.type === 'local_shell_call') && id) {
        let input = {};
        if (it.type === 'function_call') { try { input = JSON.parse(it.arguments || '{}') || {}; } catch {} }
        else if (it.type === 'custom_tool_call') input = { patch: it.input || '' };
        else if (it.type === 'local_shell_call' && it.action) input = { command: Array.isArray(it.action.command) ? it.action.command.join(' ') : String(it.action.command || '') };
        tools.set(id, { id, name: String(it.name || (it.type === 'local_shell_call' ? 'shell' : 'tool')), input, ts: itTs, done: false, success: null });
        continue;
      }
      if ((it.type === 'function_call_output' || it.type === 'custom_tool_call_output' || it.type === 'local_shell_call_output') && it.call_id) {
        const t = tools.get(it.call_id);
        if (t) {
          const outText = typeof it.output === 'string' ? it.output : JSON.stringify(it.output || '');
          const failed = /verification failed|^Error|Process exited with code [1-9]/im.test(outText);
          Object.assign(t, { done: true, success: !failed, endTs: itTs });
        }
        continue;
      }
    }
    const m = row.message || {}, ts = row.timestamp || (m.timestamp ? new Date(m.timestamp).toISOString() : '');
    if (m.role === 'toolResult' && m.toolCallId) {
      const t = tools.get(m.toolCallId); if (t) Object.assign(t, { done: true, success: !m.isError, endTs: ts });
    }
    if (!Array.isArray(m.content) || row.isSidechain) continue;
    for (const c of m.content) {
      if (!c) continue;
      if (c.type === 'tool_result' && c.tool_use_id) {
        const t = tools.get(c.tool_use_id); if (t) Object.assign(t, { done: true, success: !c.is_error, endTs: ts });
      } else if ((c.type === 'toolCall' || c.type === 'tool_use') && c.id && (m.role === 'assistant' || row.type === 'assistant')) {
        tools.set(c.id, { id: c.id, name: String(c.name || ''), input: c.arguments || c.input || {}, ts, done: false, success: null });
      }
    }
  }
  const out = { sig, tools };
  sessions.set(file, out);
  return out;
}

function hunksFromUnifiedDiff(diffText) {
  const lines = String(diffText || '').replace(/\r\n/g, '\n').split('\n');
  const hunks = [];
  let curOld = [];
  let curNew = [];
  let add = 0;
  let del = 0;
  const flush = () => {
    if (!curOld.length && !curNew.length) return;
    hunks.push({ old: curOld.join('\n'), next: curNew.join('\n') });
    curOld = [];
    curNew = [];
  };
  for (const ln of lines) {
    if (ln.startsWith('@@')) { flush(); continue; }
    if (ln.startsWith('+++') || ln.startsWith('---') || ln.startsWith('diff --git ') || ln.startsWith('index ')) continue;
    if (ln.startsWith('+')) { curNew.push(ln.slice(1)); add++; }
    else if (ln.startsWith('-')) { curOld.push(ln.slice(1)); del++; }
    else if (ln.startsWith(' ')) { curOld.push(ln.slice(1)); curNew.push(ln.slice(1)); }
    else if (ln === '\\ No newline at end of file') continue;
  }
  flush();
  return { hunks, add, del };
}

// The files a step names as what it writes: the edit tool's path, a shell
// command's outputs. Absolute paths on this machine.
function namedPaths(tool, cwd) {
  const out = new Set();
  const name = String(tool.name || '').replace(/^mcp__chattering__/, '').toLowerCase();
  const input = tool.input || {};
  const addPath = raw => {
    if (typeof raw !== 'string' || !raw.trim()) return;
    let p = raw.trim();
    if (p.startsWith('@')) p = p.slice(1);
    if (p.startsWith('~/')) p = path.join(os.homedir(), p.slice(2));
    out.add(path.resolve(cwd || '/', p));
  };
  if (FILE_TOOL.test(name)) {
    if (Array.isArray(input.changes)) {
      for (const ch of input.changes) if (ch && typeof ch.path === 'string') addPath(ch.path);
    }
    addPath(input.path || input.file_path || input.notebook_path || input.Path || input.TargetFile || input.AbsolutePath || input.FilePath);
  } else if (SHELL.test(name) && typeof (input.command || input.CommandLine || input.cmd) === 'string') {
    try {
      for (const l of L.inspectShell(input.command || input.CommandLine || input.cmd, { host: 'local', cwd }).locations)
        if (l.host === 'local' && l.path && (l.role === 'output' || l.role === 'copy-destination')) out.add(l.path);
    } catch {}
  }
  return out;
}

const seen = r => !!r && (!!r.oid || !!r.absent);
function kindOf(old, next) {
  if (!old || old.unknown) return next && next.absent ? 'deleted' : 'written';
  if (old.absent) return next && !next.absent ? 'added' : null;
  return next && next.absent ? 'deleted' : 'modified';
}

// The latest before of a call, and the after that ends it (same run).
function pairOf(rows) {
  const before = rows.filter(r => r.phase === 'before').at(-1);
  if (!before) return { before: null, after: null, settled: false };
  const later = rows.filter(r => r.run === before.run && r.id > before.id);
  return { before, after: later.filter(r => r.phase === 'after' || r.phase === 'after-error').at(-1) || null, settled: later.some(r => r.phase === 'settled-incomplete') };
}

function createStepChanges(deps) {
  const stepCache = new Lru(40000);    // session \0 call → a finished step
  const groupCache = new Lru(4000);    // session \0 calls → a box of finished steps
  const running = new Map();

  const store = () => deps.store();

  // deps.io: whose disk a file is read from now (a person on their own
  // account: their host, design/105); this process's by default.
  const io = deps.io || { stat: p => fsp.stat(p), readFile: p => fsp.readFile(p) };
  async function readDisk(abs) {
    try {
      const st = await io.stat(abs);
      if (!st.isFile()) return { missing: true };
      if (st.size > TEXT_MAX) return { tooLarge: true, size: st.size };
      const buf = Buffer.from(await io.readFile(abs));
      return isText(buf) ? { text: buf.toString('utf8'), size: st.size } : { binary: true, size: st.size };
    } catch (e) { return e.code === 'ENOENT' ? { missing: true } : { unreadable: e.message }; }
  }

  // ---- one conversation's steps ----
  async function computeSteps(ctx, calls) {
    const cp = store(), out = new Map();
    const { tools } = (ctx.source === 'v2' && typeof deps.readV2Tools === 'function')
      ? { tools: await deps.readV2Tools(ctx.key) }
      : await sessionTools(ctx.file, deps.readSession, { stat: p => io.stat(p), readDbTools: deps.readTools || null });
    const rowsAll = await cp.boundariesByCalls(calls);
    const rowsBy = new Map();
    for (const r of rowsAll) {
      // A call ID belongs to this conversation or to a fork folded into it.
      if (!rowsBy.has(r.call)) rowsBy.set(r.call, []);
      rowsBy.get(r.call).push(r);
    }
    const ownSession = sess => sess === ctx.file || (ctx.nativeFiles && ctx.nativeFiles.has(sess));
    const pairs = new Map();
    const ownPairs = new Set();
    for (const call of calls) {
      const rows = rowsBy.get(call) || [];
      const own = rows.filter(r => ownSession(r.session));
      if (own.length) ownPairs.add(call);
      pairs.set(call, pairOf(own.length ? own : rows));
    }
    const heads = await cp.snapshotHeads([...pairs.values()].flatMap(p => [p.before?.snapshot, p.after?.snapshot]));
    const observable = p => p.before?.snapshot && p.after?.snapshot && p.before.root === p.after.root && heads.has(p.before.snapshot) && heads.has(p.after.snapshot);
    const byRoot = new Map();
    for (const p of pairs.values()) if (observable(p)) {
      if (!byRoot.has(p.before.root)) byRoot.set(p.before.root, []);
      byRoot.get(p.before.root).push([heads.get(p.before.snapshot).tree, heads.get(p.after.snapshot).tree]);
    }
    const diffs = new Map();
    for (const [root, list] of byRoot) for (const [k, v] of await cp.diffTrees(root, list)) diffs.set(root + '\0' + k, v);
    const recorded = await deps.recorded(ctx.key).catch(() => []);
    const recordedBy = new Map();
    for (const e of recorded) if (e.callId) { if (!recordedBy.has(e.callId)) recordedBy.set(e.callId, []); recordedBy.get(e.callId).push(e); }

    const unnamed = [];   // [step, change] waiting for the concurrency check
    for (const call of calls) {
      const pair = pairs.get(call);
      const recordedTool = tools.get(call);
      // A live tool may finish its checkpoint before the debounced v2 DB flush writes its block;
      // if this conversation owns a checkpoint boundary for `call`, compute from it right away.
      const syntheticTool = !recordedTool && ownPairs.has(call) && Boolean(pair && (pair.before || pair.after));
      const tool = recordedTool || (syntheticTool
        ? { name: (pair.before && pair.before.tool) || (pair.after && pair.after.tool) || 'tool', args: {}, done: Boolean(observable(pair) || pair.settled) }
        : null);
      if (!tool) continue;
      const name = tool.name.toLowerCase();
      const named = namedPaths(tool, ctx.cwd);
      const step = { call, tool: tool.name, files: new Map(), during: new Map(), observed: false,
        done: !!tool.done && (!pair.before || !!pair.after || pair.settled), from: null, to: null, root: null };
      out.set(call, step);
      if (observable(pair)) {
        step.observed = true;
        const root = step.root = pair.before.root;
        step.from = pair.before.started; step.to = pair.after.finished;
        step.trees = [heads.get(pair.before.snapshot).tree, heads.get(pair.after.snapshot).tree];
        const hb = heads.get(pair.before.snapshot), ha = heads.get(pair.after.snapshot);
        const changes = new Map();
        for (const item of diffs.get(root + '\0' + hb.tree + ' ' + ha.tree) || []) {
          const abs = path.join(root, item.path);
          changes.set(abs, { abs, add: item.add, del: item.del, binary: item.binary,
            old: item.old ? { root, oid: item.old } : { absent: true }, next: item.next ? { root, oid: item.next } : { absent: true } });
        }
        // Files the snapshot could not keep (binary, too large) are listed by
        // name only: their appearing or leaving is seen, not their contents.
        for (const [rel, why] of ha.unsaved) if (!hb.unsaved.has(rel)) {
          const abs = path.join(root, rel), c = changes.get(abs);
          if (c) Object.assign(c, { next: { unknown: why }, binary: true, add: null, del: null });
          else changes.set(abs, { abs, add: null, del: null, binary: true, old: { absent: true }, next: { unknown: why } });
        }
        for (const [rel, why] of hb.unsaved) if (!ha.unsaved.has(rel)) {
          const abs = path.join(root, rel), c = changes.get(abs);
          if (c) Object.assign(c, { old: { unknown: why }, binary: true, add: null, del: null });
          else changes.set(abs, { abs, add: null, del: null, binary: true, old: { unknown: why }, next: { absent: true } });
        }
        // Files saved by name before and after (outside the folder, ignored
        // by Git, or a command's named outputs).
        const tb = new Map((await cp.targets(pair.before.id)).filter(t => t.version && t.storage === 'git').map(t => [t.location.path, t.version]));
        for (const t of await cp.targets(pair.after.id)) {
          if (!t.version || t.storage !== 'git' || !tb.has(t.location.path) || changes.has(t.location.path)) continue;
          const a = await cp.targetVersion(tb.get(t.location.path)), b = await cp.targetVersion(t.version);
          if (!a || !b || (a.oid === b.oid && a.state === b.state)) continue;
          const ref = v => v.state === 'deleted' ? { absent: true } : { root: v.root, oid: v.oid };
          const c = { abs: t.location.path, add: null, del: null, binary: false, old: ref(a), next: ref(b), byName: true };
          try {
            const [x, y] = await Promise.all([c.old, c.next].map(r => r.absent ? '' : cp.blob(r.root, r.oid).then(b => b.toString('utf8'))));
            Object.assign(c, lineStats(x, y) || {});
          } catch {}
          changes.set(c.abs, c);
        }
        for (const c of changes.values()) {
          c.kind = kindOf(c.old, c.next);
          if (!c.kind) continue;
          if (named.has(c.abs)) { c.how = 'named'; step.files.set(c.abs, c); }
          else if (syntheticTool || (!FILE_TOOL.test(name) && !NO_WRITES.test(name))) unnamed.push([step, c]);
        }
        // A command's named output that no snapshot covered (ignored by Git,
        // outside the folder and not saved by name) is read from the command.
        if (SHELL.test(name)) for (const abs of named) {
          if (step.files.has(abs) || tb.has(abs)) continue;
          if (platform().isInside(abs, root) && await coveredBySnapshot(cp, pair.after.snapshot, root, abs)) continue;
          const now = await readDisk(abs);
          if (now.missing || now.unreadable) continue;
          step.files.set(abs, { abs, kind: 'written', how: 'command', add: now.text != null ? lineTotal(now.text) : null, del: null, binary: !!now.binary, old: { unknown: 'not saved' }, next: { now: true } });
        }
        continue;
      }
      // No snapshots: what the conversation itself recorded.
      for (const e of recordedBy.get(call) || []) {
        if (e.outcome === 'failed' || e.outcome === 'error') continue;
        const abs = e.path;
        if (e.kind === 'shell') {
          if (step.files.has(abs)) continue;
          const now = await readDisk(abs);
          if (now.missing || now.unreadable) continue;
          step.files.set(abs, { abs, kind: 'written', how: 'command', add: now.text != null ? lineTotal(now.text) : null, del: null, binary: !!now.binary, old: { unknown: 'not saved' }, next: { now: true } });
          continue;
        }
        let c = step.files.get(abs);
        if (!c) { c = { abs, kind: 'modified', how: 'recorded', add: 0, del: 0, binary: false, old: { recorded: true }, next: { recorded: true } }; step.files.set(abs, c); }
        if (e.kind === 'write') {
          c.kind = 'written';
          if (e.diffStats && typeof e.diffStats.add === 'number') {
            c.add = e.diffStats.add;
            c.del = e.diffStats.del || 0;
          } else if (e.newText) {
            c.add = lineTotal(e.newText);
            c.del = 0;
          } else if (e.diff) {
            const hd = hunksFromUnifiedDiff(e.diff);
            c.add = hd.add;
            c.del = hd.del;
          } else {
            c.add = null;
            c.del = 0;
          }
          c.old = { unknown: 'not recorded' };
        } else {
          if (e.oldText || e.newText) {
            const s = lineStats(e.oldText || '', e.newText || '');
            if (s) { c.add += s.add; c.del += s.del; }
          } else if (e.diffStats && typeof e.diffStats.add === 'number') {
            c.add += e.diffStats.add;
            c.del += e.diffStats.del || 0;
          } else if (e.diff) {
            const hd = hunksFromUnifiedDiff(e.diff);
            c.add += hd.add;
            c.del += hd.del;
          }
        }
      }
    }

    // Unnamed changes: the step's, unless other work in the folder did them.
    if (unnamed.length) {
      const byRootSteps = new Map();
      for (const [step] of unnamed) {
        if (!byRootSteps.has(step.root)) byRootSteps.set(step.root, new Set());
        byRootSteps.get(step.root).add(step);
      }
      for (const [root, steps] of byRootSteps) {
        const from = Math.min(...[...steps].map(s => s.from)), to = Math.max(...[...steps].map(s => s.to));
        const others = new Map();
        for (const r of await cp.boundariesBetween(root, from - OTHER_OPEN_MS, to)) {
          const k = r.session + '\0' + r.run + '\0' + r.call;
          if (!others.has(k)) others.set(k, []);
          others.get(k).push(r);
        }
        const intervals = [];
        for (const [k, rows] of others) {
          const p = pairOf(rows);
          if (!p.before) continue;
          intervals.push({ k, session: p.before.session, call: p.before.call, start: p.before.started,
            end: p.after ? p.after.finished : p.before.started + OTHER_OPEN_MS, before: p.before, after: p.after });
        }
        const oHeads = await cp.snapshotHeads(intervals.flatMap(i => [i.before.snapshot, i.after?.snapshot]));
        const overlapping = new Map();
        const treePairs = [];
        for (const step of steps) {
          const list = intervals.filter(i => !(ownSession(i.session) && (i.call === step.call || step.call.startsWith('turn:'))) && i.start < step.to && i.end > step.from);
          overlapping.set(step, list);
          for (const i of list) {
            const a = oHeads.get(i.before.snapshot), b = i.after && oHeads.get(i.after.snapshot);
            i.complete = !!(a && b);
            if (i.complete) { i.trees = [a.tree, b.tree]; treePairs.push(i.trees); }
          }
        }
        const oDiffs = await cp.diffTrees(root, treePairs);
        const peers = await Promise.resolve(deps.peerEdits ? deps.peerEdits(ctx.key, from, to) : []).catch(() => []);
        for (const [step, c] of unnamed) {
          if (step.root !== root) continue;
          const list = overlapping.get(step) || [];
          const theirs = list.some(i => i.complete && (oDiffs.get(i.trees.join(' ')) || []).some(d => path.join(root, d.path) === c.abs))
            || peers.some(e => e.path === c.abs && Date.parse(e.ts) >= step.from - 2000 && Date.parse(e.ts) <= step.to + 2000);
          if (theirs) continue;
          c.how = 'observed';
          if (list.some(i => !i.complete)) step.during.set(c.abs, c);
          else step.files.set(c.abs, c);
        }
        // Another step in the folder changed a file this step named too.
        for (const step of steps) for (const c of step.files.values()) {
          if ((overlapping.get(step) || []).some(i => i.complete && (oDiffs.get(i.trees.join(' ')) || []).some(d => path.join(root, d.path) === c.abs))) c.shared = true;
        }
      }
    }
    return out;
  }

  let platformMod = null;
  function platform() { return platformMod ||= require('./platform.js'); }
  async function coveredBySnapshot(cp, snapshot, root, abs) {
    try {
      const rel = path.relative(root, abs).split(path.sep).join('/');
      return (await cp.snapshot(snapshot)).manifest.some(f => f.path === rel);
    } catch { return false; }
  }

  async function stepsOf(ctx, calls) {
    const out = new Map(), missing = [];
    for (const call of calls) {
      const hit = stepCache.get(ctx.file + '\0' + call);
      if (hit) out.set(call, hit); else missing.push(call);
    }
    if (missing.length) {
      const fresh = await computeSteps(ctx, missing);
      for (const [call, step] of fresh) {
        out.set(call, step);
        if (step.done) stepCache.set(ctx.file + '\0' + call, step);
      }
    }
    return out;
  }

  // ---- a box of steps: what it changed, file by file ----
  async function groupOf(ctx, calls, steps) {
    const ck = ctx.file + '\0' + calls.join(',');
    const hit = groupCache.get(ck);
    if (hit) return hit;
    const touched = new Map(), during = new Map();
    for (const call of calls) {
      const step = steps.get(call);
      if (!step) continue;
      for (const c of step.files.values()) {
        if (!touched.has(c.abs)) touched.set(c.abs, []);
        touched.get(c.abs).push({ step, c });
      }
      for (const c of step.during.values()) during.set(c.abs, { step, c });
    }
    const files = new Map(), netPairs = new Map();
    for (const [abs, list] of touched) {
      const obsList = list.filter(x => x.step.observed && seen(x.c.old) && seen(x.c.next));
      const nonTurnList = list.filter(x => !String(x.step.call || '').startsWith('turn:'));
      const hasNamedOrRecorded = list.some(x => x.c.how === 'named' || x.c.how === 'recorded');
      const useObs = obsList.length > 0 && (list.every(x => x.step.observed) || list.some(x => String(x.step.call || '').startsWith('turn:')));
      const refList = useObs ? obsList : list;
      const first = refList[0], last = refList.at(-1);
      const countCalls = nonTurnList.length ? [...new Set(nonTurnList.map(x => x.step.call))] : [...new Set(list.map(x => x.step.call))];
      const net = {
        abs,
        how: useObs
          ? (hasNamedOrRecorded ? 'named' : last.c.how)
          : (hasNamedOrRecorded ? (list.find(x => x.c.how === 'recorded') ? 'recorded' : 'named') : last.c.how),
        old: first.c.old, next: last.c.next, add: first.c.add, del: first.c.del,
        binary: list.some(x => x.c.binary), shared: list.some(x => x.c.shared),
        calls: countCalls, first: first.step.call, last: last.step.call,
      };
      if (refList.length > 1) {
        if (refList.every(x => x.c.how === 'command')) { net.add = last.c.add; net.del = null; }
        else if (refList.every(x => x.c.how === 'recorded')) { net.add = refList.reduce((n, x) => n + (x.c.add || 0), 0); net.del = refList.reduce((n, x) => n + (x.c.del || 0), 0); }
        else if (first.step.observed && last.step.observed && first.step.root === last.step.root && seen(first.c.old) && seen(last.c.next)) {
          if (!first.c.byName && !last.c.byName) {
            // Inside the folder: the two snapshots' trees, compared by Git.
            const trees = [first.step.trees[0], last.step.trees[1]];
            if (!netPairs.has(first.step.root)) netPairs.set(first.step.root, []);
            netPairs.get(first.step.root).push(trees);
            net.netTrees = trees; net.root = first.step.root;
          } else net.countBlobs = true;   // saved by name (ignored by Git, or outside): compared here
        } else { net.add = null; net.del = null; }
      }
      net.kind = kindOf(net.old, net.next) || (first.c.kind === 'written' ? 'written' : null);
      if (!useObs && list.some(x => x.c.kind === 'written') && net.old.unknown) net.kind = 'written';
      files.set(abs, net);
    }
    const cp = netPairs.size ? store() : null;
    for (const [root, list] of netPairs) {
      const d = await cp.diffTrees(root, list);
      for (const f of files.values()) if (f.netTrees && f.root === root) {
        const rel = path.relative(root, f.abs).split(path.sep).join('/');
        const item = (d.get(f.netTrees.join(' ')) || []).find(x => x.path === rel);
        if (!item && !f.next.unknown && !f.old.unknown) { files.delete(f.abs); continue; }   // changed, then changed back
        if (item) { f.add = item.add; f.del = item.del; f.binary = f.binary || item.binary; }
      }
    }
    for (const f of [...files.values()].filter(f => f.countBlobs)) {
      const [a, b] = await Promise.all([f.old, f.next].map(r => r.absent ? { text: '' } : readRef(ctx, r, null, f)));
      if (a.text != null && b.text != null) {
        if (a.text === b.text && !f.old.absent === !f.next.absent) { files.delete(f.abs); continue; }
        Object.assign(f, lineStats(a.text, b.text) || { add: null, del: null });
      } else Object.assign(f, { add: null, del: null });
    }
    for (const [abs, f] of files) if (!f.kind) files.delete(abs);
    for (const abs of files.keys()) during.delete(abs);
    const group = { calls, files, during, done: calls.every(c => !steps.has(c) || steps.get(c).done) };
    if (group.done) groupCache.set(ck, group);
    return group;
  }

  function publicFile(ctx, f, extra = {}) {
    const cwd = ctx.cwd || '';
    const rel = cwd && platform().isInside(f.abs, cwd) && f.abs !== cwd ? path.relative(cwd, f.abs).split(path.sep).join('/')
      : f.abs.startsWith(os.homedir() + path.sep) ? '~/' + path.relative(os.homedir(), f.abs).split(path.sep).join('/') : f.abs;
    const slash = rel.lastIndexOf('/');
    return { path: f.abs, rel, name: slash >= 0 ? rel.slice(slash + 1) : rel, dir: slash >= 0 ? rel.slice(0, slash + 1) : '',
      kind: f.kind || 'modified', how: f.how, add: f.add ?? null, del: f.del ?? null, binary: !!f.binary, image: IMAGE.test(f.abs), audio: AUDIO.test(f.abs),
      scratch: !!(deps.isScratch || isScratch)(f.abs) && !(cwd && (deps.isScratch || isScratch)(cwd)), shared: !!f.shared,
      steps: f.calls ? f.calls.length : 1, ...extra };
  }
  const byName = (a, b) => (a.scratch - b.scratch) || a.rel.localeCompare(b.rel);

  async function contextOf(key) {
    const s = await deps.session(key);
    const nativeFiles = new Set((s.nativeFiles || []).filter(Boolean));
    return { key, file: s.file, cwd: s.cwd || '', source: s.source || '', nativeFiles };
  }

  /**
   * groups: [[callId, …], …] as the conversation shows them. For each, the
   * files it changed (net, file by file) and what else changed meanwhile;
   * for each step with files, its own list.
   */
  async function changes(key, groups) {
    const ctx = await contextOf(key);
    const all = [...new Set(groups.flat())];
    // One computation per conversation at a time; a second request waits.
    const prior = running.get(key) || Promise.resolve();
    const work = prior.catch(() => {}).then(() => stepsOf(ctx, all));
    running.set(key, work);
    let steps;
    try { steps = await work; } finally { if (running.get(key) === work) running.delete(key); }
    const outGroups = [];
    for (const calls of groups) {
      const g = await groupOf(ctx, calls, steps);
      outGroups.push({ files: [...g.files.values()].map(f => publicFile(ctx, f)).sort(byName),
        during: [...g.during.values()].map(({ step, c }) => publicFile(ctx, c, { calls: [step.call] })).sort(byName), pending: !g.done });
    }
    const outSteps = {};
    for (const [call, step] of steps) if (step.files.size)
      outSteps[call] = [...step.files.values()].map(c => publicFile(ctx, c)).sort(byName);
    let observed = 0, total = 0;
    for (const s of steps.values()) { total++; if (s.observed) observed++; }
    return { groups: outGroups, steps: outSteps, observed, total };
  }

  // ---- one file's change, to read ----
  async function readRef(ctx, ref, group, f, side) {
    if (!ref) return { unavailable: 'not on record' };
    if (ref.absent) return { absent: true };
    if (ref.unknown) return { unavailable: ref.unknown };
    if (ref.now) {
      const d = await readDisk(f.abs);
      return d.text != null ? { text: d.text, now: true } : d.binary ? { binary: true, now: true } : { unavailable: d.missing ? 'no longer on disk' : 'too large or unreadable', now: true };
    }
    if (ref.recorded) return (await rebuild(ctx, group, f))[side];
    const buf = await store().blob(ref.root, ref.oid);
    if (!isText(buf) || buf.length > TEXT_MAX) return { binary: !isText(buf), tooLarge: buf.length > TEXT_MAX, size: buf.length, blob: true };
    return { text: buf.toString('utf8') };
  }

  // A file changed by recorded edits only: its versions rebuilt from the
  // file as it is now, undoing the later recorded edits and then this box's
  // (or, failing that, from an earlier recorded write, going forward).
  // Failing both, the edits alone, without their surroundings.
  const rebuilt = new Lru(200);
  async function rebuild(ctx, group, f) {
    const ck = ctx.file + '\0' + group.calls.join(',') + '\0' + f.abs;
    const hit = rebuilt.get(ck);
    if (hit && Date.now() - hit.at < 5000) return hit.value;
    const events = (await deps.recorded(ctx.key)).filter(e => e.path === f.abs && e.kind !== 'shell' && e.outcome !== 'failed' && e.outcome !== 'error');
    const inGroup = e => group.calls.includes(e.callId);
    const firstAt = events.findIndex(inGroup), lastAt = events.findLastIndex(inGroup);
    const mine = events.filter(inGroup);
    const unapply = (text, e) => {
      const next = e.newText || '', old = e.oldText || '';
      if (!next) return null;
      const at = text.indexOf(next);
      if (at < 0 || text.indexOf(next, at + 1) >= 0) return null;
      return text.slice(0, at) + old + text.slice(at + next.length);
    };
    const apply = (text, e) => {
      if (e.kind === 'write') return e.newText || '';
      const old = e.oldText || '';
      if (!old) return null;
      const at = text.indexOf(old);
      if (at < 0 || text.indexOf(old, at + 1) >= 0) return null;
      return text.slice(0, at) + (e.newText || '') + text.slice(at + old.length);
    };
    let value = null;
    const disk = await readDisk(f.abs);
    if (firstAt >= 0 && disk.text != null) {
      let s = disk.text;
      for (let i = events.length - 1; i > lastAt && s != null; i--) s = events[i].kind === 'write' ? null : unapply(s, events[i]);
      if (s != null) {
        const next = s;
        let old = s, unknownOld = false;
        for (let i = lastAt; i >= firstAt && old != null; i--) {
          if (events[i].kind === 'write') { unknownOld = true; break; }
          old = unapply(old, events[i]);
        }
        if (unknownOld) value = { old: { unavailable: 'not recorded (the file was written whole)' }, next: { text: next }, rebuilt: true };
        else if (old != null) value = { old: { text: old }, next: { text: next }, rebuilt: true };
      }
    }
    if (!value && firstAt >= 0) {
      const w = events.slice(0, firstAt + 1).findLastIndex(e => e.kind === 'write');
      if (w >= 0) {
        let s = events[w].newText || '', old = w === firstAt ? null : undefined;
        for (let i = w + 1; i <= lastAt && s != null; i++) {
          if (i === firstAt) old = s;
          s = apply(s, events[i]);
        }
        if (s != null) value = { old: old == null ? { unavailable: 'not recorded (the file was written whole)' } : { text: old }, next: { text: s }, rebuilt: true };
      }
    }
    if (!value) {
      const writes = mine.filter(e => e.kind === 'write');
      if (writes.length && mine.at(-1).kind === 'write') {
        const lastW = mine.at(-1);
        if (lastW.newText) {
          value = { old: { unavailable: 'not recorded' }, next: { text: lastW.newText } };
        } else if (lastW.diff) {
          const hd = hunksFromUnifiedDiff(lastW.diff);
          if (hd.hunks.length) value = { old: { unavailable: 'not recorded' }, next: { unavailable: 'not recorded' }, hunks: hd.hunks };
          else if (disk.text != null) value = { old: { unavailable: 'not recorded' }, next: { text: disk.text } };
          else value = { old: { unavailable: 'not recorded' }, next: { unavailable: 'not recorded' } };
        } else if (disk.text != null) {
          value = { old: { unavailable: 'not recorded' }, next: { text: disk.text } };
        } else {
          value = { old: { unavailable: 'not recorded' }, next: { text: '' } };
        }
      } else {
        const hunks = [];
        for (const e of mine) {
          if (e.kind === 'write') continue;
          if (e.oldText || e.newText) {
            hunks.push({ old: e.oldText || '', next: e.newText || '' });
          } else if (e.diff) {
            const hd = hunksFromUnifiedDiff(e.diff);
            hunks.push(...hd.hunks);
          }
        }
        value = { old: { unavailable: 'not recorded' }, next: { unavailable: 'not recorded' }, hunks };
      }
    }
    rebuilt.set(ck, { at: Date.now(), value });
    return value;
  }

  async function findFile(key, calls, abs) {
    const ctx = await contextOf(key);
    const steps = await stepsOf(ctx, calls);
    const group = await groupOf(ctx, calls, steps);
    const f = group.files.get(abs) || group.during.get(abs)?.c;
    if (!f) throw Object.assign(Error('This file did not change in these steps'), { status: 404 });
    return { ctx, group, f };
  }

  async function content(key, calls, abs) {
    const { ctx, group, f } = await findFile(key, calls, abs);
    const pub = publicFile(ctx, f);
    let old, next, hunks = null, rebuiltFlag = false;
    if (f.old?.recorded || f.next?.recorded) {
      const r = await rebuild(ctx, group, f);
      old = r.old; next = r.next; hunks = r.hunks || null; rebuiltFlag = !!r.rebuilt;
    } else {
      [old, next] = await Promise.all([readRef(ctx, f.old, group, f, 'old'), readRef(ctx, f.next, group, f, 'next')]);
    }
    // The file now, against the version this change produced.
    const disk = await readDisk(abs);
    let current = 'unknown', now = null;
    if (disk.missing) current = next.absent ? 'same' : 'deleted';
    else if (disk.text != null && next.text != null) { current = disk.text === next.text ? 'same' : 'changed'; if (current === 'changed') now = disk.text; }
    else if (disk.text != null && next.absent) current = 'recreated';
    else if (next.now) current = 'same';
    return { ...pub, old, next, hunks, rebuilt: rebuiltFlag, current, now, editable: disk.text != null };
  }

  // A saved picture (or other binary) of one side, for showing it.
  async function blob(key, calls, abs, side) {
    const { f } = await findFile(key, calls, abs);
    const ref = side === 'old' ? f.old : f.next;
    if (!ref || !ref.oid) throw Object.assign(Error('No saved version of this file'), { status: 404 });
    return store().blob(ref.root, ref.oid);
  }

  return { changes, content, blob };
}

module.exports = { createStepChanges, sessionTools, namedPaths, lineTotal };
