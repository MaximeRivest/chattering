#!/usr/bin/env node
'use strict';
// A stand-in for an agent's interactive terminal program, for tests that
// must not call a model: it draws what Claude Code, Pi or Codex draw (in the
// shapes recorded from them, test/fixtures/terminal/*.cast) and writes its
// conversation where each writes it, in each one's file format, so
// Chattering's own reader shows it.
//
//   FAKE_AGENT_STYLE=claude|pi|codex|agy  (default claude)
//   claude:  --session-id ID | --resume ID
//   pi:      --session-id ID | --session FILE
//   codex:   (nothing: it picks an id) | resume ID
//   agy:     (nothing: it picks an id) | --conversation ID
//            Antigravity keeps a conversation as a SQLite database of
//            protocol-buffer steps (harness/agy-transcript.js), written as
//            it works: the step being written is there, growing, before
//            it is done. Its paste key (ctrl+v) asks the clipboard tools
//            (wl-paste, xclip) for a picture and shows it attached.
//   FAKE_AGENT_HOOKS=1   agy: runs the hooks of ~/.gemini/config/hooks.json
//                        as Antigravity does (PreInvocation before its model
//                        call, PostInvocation and Stop after), and keeps each
//                        system message they inject as a step (type 101)
//                        "artifact please" in a message: agy writes
//                        page.html and calls Chattering's artifact tool on
//                        it; "widget please": its show tool (call_mcp_tool
//                        steps, as Antigravity 1.3.4 records them);
//                        "cite please": its answer ends with a citation
//   FAKE_AGENT_TRUST=1   asks "trust this folder?" first
//   FAKE_AGENT_LOG=FILE  every key it received, one JSON line each
//   FAKE_AGENT_PRIVATE=1 its folders 0700 and its file 0600, as Claude Code
//                        makes them (explicit modes, whatever the umask)
//
// Like the real ones it ignores keys for its first 400 ms (it is starting),
// then turns on bracketed paste. Its box: a line editor (←/→, Home/End,
// Backspace/Delete, Alt+Enter or Shift+Enter for a line break, paste).
// Typing "/" opens its command list (↑/↓, Tab completes, Enter runs, Esc
// closes); /usage opens a panel with no box (Esc closes). A message works
// for FAKE_AGENT_DELAY ms (default 500; "slow" in it: 15 s, Esc stops);
// "permission" in it asks "Do you want to proceed?" first.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const style = process.env.FAKE_AGENT_STYLE || 'claude';
const argv = process.argv.slice(2);
const opt = k => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
const cwd = process.cwd();
const delay = Number(process.env.FAKE_AGENT_DELAY) || 500;
const keyLog = process.env.FAKE_AGENT_LOG || null;
const out = s => process.stdout.write(s);
const cols = () => process.stdout.columns || 100;
const RULE = () => '─'.repeat(cols());
const DIM = s => '\x1b[2m' + s + '\x1b[22m';
const COMMANDS = [['/clear', 'Start a new conversation'], ['/help', 'Show help'], ['/model', 'Choose the model'], ['/usage', 'Show plan usage']];

// ---------------------------------------------------------------- its file
const now = () => new Date().toISOString();
let sessionId = opt('--session-id') || opt('--resume') || opt('--conversation') || (style === 'codex' && argv[0] === 'resume' ? argv[1] : null);
let file = null, lastId = null;
function locate() {
  if (style === 'pi' && opt('--session')) return opt('--session');
  if (style === 'claude') {
    const root = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
    if (opt('--resume')) for (const d of fs.existsSync(root) ? fs.readdirSync(root) : []) { const f = path.join(root, d, sessionId + '.jsonl'); if (fs.existsSync(f)) return f; }
    return path.join(root, cwd.replace(/[^a-zA-Z0-9]/g, '-'), sessionId + '.jsonl');
  }
  if (style === 'pi') {
    const dir = path.join(process.env.PI_CODING_AGENT_DIR || path.join(os.homedir(), '.pi', 'agent'), 'sessions', '--' + cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-') + '--');
    fs.mkdirSync(dir, { recursive: true }); // Pi makes the folder at start, the file at the first message
    return path.join(dir, now().replace(/[:.]/g, '-') + '_' + sessionId + '.jsonl');
  }
  if (style === 'codex') {
    const root = path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'sessions');
    if (sessionId) { const found = findCodex(root, sessionId); if (found) return found; }
    sessionId = sessionId || crypto.randomUUID();
    const d = new Date(), day = path.join(root, String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
    return path.join(day, 'rollout-' + d.toISOString().slice(0, 19).replace(/:/g, '-') + '-' + sessionId + '.jsonl');
  }
}
function findCodex(dir, id) {
  if (!fs.existsSync(dir)) return null;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) { const f = findCodex(p, id); if (f) return f; }
    else if (e.name.endsWith(id + '.jsonl')) return p;
  }
  return null;
}
// ---- Antigravity's database ----
// Protocol-buffer messages written by field number, as its reader reads them.
function pbVarint(n) { const o = []; let v = n; do { let b = v % 128; v = Math.floor(v / 128); if (v) b |= 0x80; o.push(b); } while (v); return Buffer.from(o); }
function pb(pairs) {
  return Buffer.concat(pairs.map(([no, v]) => {
    if (typeof v === 'number') return Buffer.concat([pbVarint(no * 8), pbVarint(v)]);
    const b = Buffer.isBuffer(v) ? v : Buffer.from(String(v), 'utf8');
    return Buffer.concat([pbVarint(no * 8 + 2), pbVarint(b.length), b]);
  }));
}
const pbTime = () => pb([[1, Math.floor(Date.now() / 1000)]]);
let agyDb = null, agyNext = 0;
function agyOpen() {
  if (agyDb) return;
  if (!sessionId) sessionId = crypto.randomUUID();
  file = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'conversations', sessionId + '.db');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fresh = !fs.existsSync(file);
  const { DatabaseSync } = require('node:sqlite');
  agyDb = new DatabaseSync(file);
  agyDb.exec('PRAGMA journal_mode=WAL');
  if (fresh) {
    agyDb.exec('CREATE TABLE steps (idx integer, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, step_payload blob, PRIMARY KEY (idx)); CREATE TABLE trajectory_metadata_blob (id text, data blob)');
    agyDb.prepare('insert into trajectory_metadata_blob (id, data) values (?, ?)').run('main', pb([[1, pb([[1, 'file://' + cwd]])], [2, pbTime()]]));
  }
  agyNext = Number((agyDb.prepare('select coalesce(max(idx), -1) + 1 as n from steps').get() || {}).n) || 0;
}
function agyPut(idx, type, status, payload) { agyDb.prepare('insert or replace into steps (idx, step_type, status, step_payload) values (?, ?, ?, ?)').run(idx, type, status, payload); }
// The model's step: status 8 while it is written (its thinking so far), 3 when done.
const agyModel = (status, thinking, text) => pb([[1, 15], [4, status], [5, pb([[1, pbTime()], ...(status === 3 ? [[9, pb([[2, 1200], [3, 80], [5, 6400]])]] : [])])], [20, pb([...(thinking ? [[3, thinking]] : []), ...(text ? [[1, text]] : [])])]]);
let agyWriting = null; // { idx, thinking } of the step being written
let pendingMedia = []; // pictures taken from the clipboard for the next message

function append(role, text) {
  if (style === 'agy') {
    agyOpen();
    if (role === 'user') {
      agyPut(agyNext++, 14, 3, pb([[1, 14], [4, 3], [5, pb([[1, pbTime()]])], [19, pb([[2, text], ...pendingMedia.map(m => [9, pb([[1, m.mime], [2, m.bytes], [4, 'clipboard']])])])]]));
      pendingMedia = [];
    } else {
      const idx = agyWriting ? agyWriting.idx : agyNext++;
      agyPut(idx, 15, 3, agyModel(3, agyWriting ? agyWriting.thinking : '', text));
      agyWriting = null;
    }
    return;
  }
  if (!file) file = locate();
  const fresh = !fs.existsSync(file);
  const priv = process.env.FAKE_AGENT_PRIVATE === '1';
  fs.mkdirSync(path.dirname(file), { recursive: true, ...(priv ? { mode: 0o700 } : {}) });
  const lines = [];
  const id = crypto.randomUUID();
  if (style === 'claude') {
    lines.push({ type: role, uuid: id, parentUuid: lastId, sessionId, cwd, timestamp: now(), message: role === 'user' ? { role, content: text } : { role, model: 'fake-1', content: [{ type: 'text', text }] } });
  } else if (style === 'pi') {
    if (fresh) lines.push({ type: 'session', version: 3, id: sessionId, timestamp: now(), cwd });
    lines.push({ type: 'message', id: id.slice(0, 8), parentId: lastId, timestamp: now(), message: role === 'user' ? { role, content: [{ type: 'text', text }], timestamp: Date.now() } : { role, content: [{ type: 'text', text }], provider: 'fake', model: 'fake-1', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: 'stop', timestamp: Date.now() } });
  } else {
    if (fresh) lines.push({ timestamp: now(), type: 'session_meta', payload: { id: sessionId, session_id: sessionId, timestamp: now(), cwd, originator: 'codex-tui', cli_version: '0.0.0-fake', source: 'cli', model_provider: 'openai' } });
    if (role === 'user') lines.push({ timestamp: now(), type: 'event_msg', payload: { type: 'user_message', message: text, images: [] } });
    lines.push({ timestamp: now(), type: 'response_item', payload: { type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }] } });
  }
  lastId = style === 'pi' ? id.slice(0, 8) : id;
  fs.appendFileSync(file, lines.map(l => JSON.stringify(l)).join('\n') + '\n', priv ? { mode: 0o600 } : undefined);
}
if (style === 'agy' && opt('--conversation')) agyOpen();
else if (sessionId && (opt('--resume') || opt('--session') || argv[0] === 'resume')) {
  file = locate();
  // Continue the chain where the file left it.
  try { const last = fs.readFileSync(file, 'utf8').trim().split('\n').map(l => JSON.parse(l)).pop(); lastId = last.uuid || last.id || null; } catch {}
}

// ---------------------------------------------------------------- its screen
const st = { mode: process.env.FAKE_AGENT_TRUST === '1' ? 'trust' : 'compose', text: '', caret: 0, sel: 0, menuClosed: false, spin: 0, choiceFor: null };
// Pi's /settings (as recorded from Pi 1.0.0): a search line, a list of
// twelve shown five at a time around the highlight ("→"), a value beside
// each that Enter turns over in place, the list's position, the
// highlighted setting's description, how to answer; between frame lines.
const SETTINGS = Array.from({ length: 12 }, (_, i) => ({ name: 'Setting ' + String.fromCharCode(65 + i), on: i % 2 === 0 }));
let drawnHeight = 0, caretRow = 0;
const menuItems = () => st.mode === 'compose' && st.text.startsWith('/') && !st.text.includes(' ') && !st.menuClosed ? COMMANDS.filter(c => c[0].startsWith(st.text)) : [];
const SPIN = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
function region() {
  const L = []; let caret = null;
  // As recorded from Claude Code: a frame line above the question.
  const options = (q, opts) => { L.push(RULE()); L.push(' ' + q); opts.forEach((o, i) => L.push((i === st.sel ? ' ❯ ' : '   ') + (i + 1) + '. ' + o)); L.push(''); L.push(DIM(' Enter to confirm · Esc to cancel')); };
  if (st.mode === 'trust') { options('Do you trust the files in this folder?', ['Yes, proceed', 'No, exit']); return { L, caret: null }; }
  if (st.mode === 'choice') { options('Do you want to proceed?', ['Yes', 'No']); return { L, caret: null }; }
  if (st.mode === 'settings') {
    const n = SETTINGS.length, shown = 5, from = Math.max(0, Math.min(st.sel - Math.floor(shown / 2), n - shown));
    L.push(RULE()); L.push('> \x1b[7m \x1b[27m'); L.push('');
    for (let i = from; i < from + shown; i++) { const it = SETTINGS[i], sel = i === st.sel; L.push((sel ? '\x1b[36m→ ' : '  ') + it.name.padEnd(32) + (sel ? '  ' : '\x1b[90m  ') + String(it.on) + '\x1b[39m'); }
    const about = '  What ' + SETTINGS[st.sel].name + ' does';
    L.push(DIM('  (' + (st.sel + 1) + '/' + n + ')')); L.push(''); L.push(DIM(about)); L.push('');
    L.push(DIM('  Type to search · Enter/Space to change · Esc to cancel')); L.push(RULE());
    // Pi leaves its cursor where it last wrote: after the description.
    return { L, caret: { row: L.length - 4, col: about.length } };
  }
  if (st.mode === 'panel') { L.push(RULE()); L.push(' Usage'); L.push(''); L.push(' Current session   0 tokens'); L.push(' Current week      1% used'); L.push(''); L.push(DIM(' Esc to close')); return { L, caret: null }; }
  const working = st.mode === 'working';
  if (working && style === 'agy') { L.push(''); L.push('⣽⣾⣷⣯⣟⡿⢿⣻'[st.spin % 8] + '  Generating...'); }
  else if (working && style !== 'pi') { L.push(''); L.push((style === 'codex' ? '• Working (' : '✻ Thinking… (') + Math.floor(st.spin / 10) + 's · esc to interrupt)'); }
  // Antigravity: what was pasted from the clipboard, above its box.
  if (style === 'agy' && pendingMedia.length) L.push('  ▸ ' + pendingMedia.length + ' media attached (clipboard, ' + pendingMedia.reduce((n, m) => n + m.bytes.length, 0) + ' B, ' + pendingMedia[pendingMedia.length - 1].mime + ')  (ctrl+o to expand)');
  const lines = st.text.split('\n');
  let row = 0, col = st.caret;
  for (const l of lines) { if (col <= l.length) break; col -= l.length + 1; row++; }
  const placeholder = !st.text;
  if (style === 'codex') {
    L.push('');
    lines.forEach((l, i) => { if (i === row) caret = { row: L.length, col: 2 + col }; L.push((i ? '  ' : '› ') + (placeholder && !i ? DIM('Ask Codex to do anything') : l)); });
    L.push(''); // as recorded: a blank line between its box and what is under it
  } else {
    L.push(working && style === 'pi' ? '── ' + SPIN[st.spin % SPIN.length] + ' Working ' + '─'.repeat(cols() - 13) : RULE());
    const pad = style === 'pi' ? ' ' : style === 'agy' ? '> ' : '❯ ';
    lines.forEach((l, i) => { if (i === row) caret = { row: L.length, col: pad.length + col }; L.push((i && style !== 'pi' ? '  ' : pad) + (placeholder && !i ? (style === 'agy' ? '' : DIM(style === 'pi' ? 'Ready when you are' : 'Try "fix the tests"')) : l)); });
    L.push(RULE());
  }
  const items = menuItems();
  if (items.length) {
    st.sel = Math.min(st.sel, items.length - 1);
    // The selected row: another colour (Claude Code, Codex) or a marker (Pi).
    items.forEach(([c, d], i) => L.push(style === 'pi' ? (i === st.sel ? '→ ' : '  ') + c.padEnd(20) + d : (i === st.sel ? '\x1b[38;5;12m' : '\x1b[38;5;7m') + '  ' + c.padEnd(20) + d + '\x1b[39m'));
  } else if (style === 'agy') L.push((working ? 'esc to cancel' : '? for shortcuts').padEnd(Math.max(20, cols() - 16)) + 'Fake 1 · low');
  else L.push(DIM(style === 'codex' ? '  fake-1 low · ' + cwd : '  ? for shortcuts'));
  return { L, caret };
}
// Like Ink: the live region is redrawn in place under what was printed.
function draw(printed = []) {
  let s = '\x1b[?25l';
  if (drawnHeight) s += (caretRow ? '\x1b[' + caretRow + 'A' : '') + '\r\x1b[J';
  for (const p of printed) s += p + '\r\n';
  const { L, caret } = region();
  s += L.join('\r\n');
  drawnHeight = L.length;
  const at = caret || { row: L.length - 1, col: 0 };
  const up = L.length - 1 - at.row;
  s += (up ? '\x1b[' + up + 'A' : '') + '\r' + (at.col ? '\x1b[' + at.col + 'C' : '');
  caretRow = at.row;
  s += caret ? '\x1b[?25h' : '';
  out(s);
}
const say = text => style === 'claude' || style === 'agy' ? '● ' + text : style === 'codex' ? '• ' + text : ' ' + text;

// ---------------------------------------------------------------- its loop
let workTimer = null, spinTimer = null, pendingText = null;
// Antigravity: the model's step is in its database while it is written,
// its thinking growing word by word.
const AGY_THOUGHT = 'Weighing what was asked before answering. Checking the folder first, then the file, then the result. '.split(' ');
function agyThink() {
  if (style !== 'agy') return;
  if (!agyWriting) { agyOpen(); agyWriting = { idx: agyNext++, thinking: '', words: 0 }; }
  agyWriting.thinking += (agyWriting.thinking ? ' ' : '') + AGY_THOUGHT[agyWriting.words++ % AGY_THOUGHT.length];
  agyPut(agyWriting.idx, 15, 8, agyModel(8, agyWriting.thinking, ''));
}
// Antigravity's hooks before a model call (its documented contract): each
// command of each named group gets the event on stdin and may answer
// { injectSteps: [{ systemMessage: { systemMessage } }] }, kept in the
// conversation as Antigravity keeps it.
let agyCalls = 0;
function agyHooks(event, extra = {}) {
  if (style !== 'agy' || process.env.FAKE_AGENT_HOOKS !== '1') return;
  agyOpen();
  let groups = {};
  try { groups = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.gemini', 'config', 'hooks.json'), 'utf8')) || {}; } catch { return; }
  const input = JSON.stringify({ conversationId: sessionId, workspacePaths: [cwd], modelName: 'fake-1', invocationNum: agyCalls, initialNumSteps: agyNext, ...extra });
  for (const group of Object.values(groups)) for (const h of (group && group[event]) || []) {
    let said = {};
    try { said = JSON.parse(require('node:child_process').execSync(h.command, { input, shell: '/bin/sh', encoding: 'utf8', timeout: (h.timeout || 10) * 1000 }) || '{}'); } catch { continue; }
    for (const step of said.injectSteps || []) {
      const text = step && step.systemMessage && step.systemMessage.systemMessage;
      if (typeof text === 'string') agyPut(agyNext++, 101, 3, pb([[1, 101], [4, 3], [5, pb([[1, pbTime()]])], [114, pb([[1, 'The following system message was injected by a ' + event + ' hook:\n' + text]])]]));
    }
  }
  // Its model calls are counted per turn (invocationNum: 0 for the first).
  if (event === 'PreInvocation') agyCalls++;
  if (event === 'Stop') agyCalls = 0;
}
function startWork(text) {
  st.mode = 'working'; st.spin = 0;
  agyHooks('PreInvocation');
  agyThink();
  spinTimer = setInterval(() => { st.spin++; if (st.spin % 2 === 0) agyThink(); draw(); }, 100);
  const ms = /slow/.test(text) ? 15000 : delay;
  if (/permission/.test(text)) { workTimer = setTimeout(() => { clearInterval(spinTimer); st.mode = 'choice'; st.sel = 0; st.choiceFor = text; draw(); }, Math.min(ms, 300)); return; }
  if (/pause/.test(text)) {
    // Two steps with an idle moment between them (Claude Code's hooks, a retry).
    workTimer = setTimeout(() => { clearInterval(spinTimer); st.mode = 'compose'; draw(); workTimer = setTimeout(() => { st.mode = 'working'; spinTimer = setInterval(() => { st.spin++; draw(); }, 100); workTimer = setTimeout(() => finish(text, 'Done: ' + text), 400); draw(); }, 300); }, 400);
    draw(); return;
  }
  workTimer = setTimeout(() => finish(text, 'Done: ' + text), ms);
  draw();
}
// A tool step of Chattering's MCP server, as Antigravity records one: the
// call (call_mcp_tool { ServerName, ToolName, Arguments }) and its result.
function agyMcpStep(tool, args, result) {
  agyOpen();
  const call = pb([[1, 'call_' + crypto.randomBytes(6).toString('hex')], [2, 'call_mcp_tool'], [3, JSON.stringify({ Arguments: args, ServerName: 'chattering', ToolName: tool })]]);
  agyPut(agyNext++, 21, 3, pb([[1, 21], [4, 3], [5, pb([[1, pbTime()], [4, call]])], [140, pb([[2, pb([[1, result]])]])]]));
}
function finish(text, reply) {
  clearInterval(spinTimer); clearTimeout(workTimer);
  st.mode = 'compose';
  if (style === 'agy' && /artifact please/.test(text)) {
    fs.writeFileSync(path.join(cwd, 'page.html'), '<!doctype html><title>Kestrel</title><h1>Kestrel page</h1>\n');
    agyMcpStep('artifact', { path: 'page.html', title: 'Kestrel page' }, 'Opened "Kestrel page" in Chattering\'s artifact panel.');
  }
  if (style === 'agy' && /widget please/.test(text)) agyMcpStep('show', { html: '<p id="kw">Kestrel widget</p>', title: 'Kestrel widget' }, 'Shown inline in the conversation.');
  // "cite please": the answer ends with a numbered citation and its list.
  if (/cite please/.test(text)) reply += '\n\nAbout 15% weight loss [1].\n\n## References\n- [1] https://doi.org/10.1056/nejmoa2032183 \u2014 Wilding 2021, NEJM';
  append('assistant', reply);
  agyHooks('PostInvocation'); agyHooks('Stop', { executionNum: 1, terminationReason: 'NO_TOOL_CALL', fullyIdle: true });
  draw(['', say(reply), '']);
}
function submit() {
  const text = st.text;
  st.text = ''; st.caret = 0; st.sel = 0; st.menuClosed = false;
  if (!text.trim()) return draw();
  if (text.trim() === '/usage') { st.mode = 'panel'; return draw(['❯ /usage']); }
  if (text.trim() === '/settings' && style === 'pi') { st.mode = 'settings'; st.sel = 0; return draw(); }
  if (text.startsWith('/')) return draw(['❯ ' + text, '  ⎿  ' + (text.startsWith('/model') ? 'Model: fake-1' : 'ok')]);
  append('user', text);
  draw([(style === 'codex' ? '› ' : style === 'agy' ? '> ' : '❯ ') + text.split('\n').join('\n  ')]);
  startWork(text);
}
function insert(s) { st.text = st.text.slice(0, st.caret) + s + st.text.slice(st.caret); st.caret += s.length; st.menuClosed = false; }
function key(k) {
  if (keyLog) fs.appendFileSync(keyLog, JSON.stringify(k) + '\n');
  if (st.mode === 'trust' || st.mode === 'choice') {
    if (k === '\x1b[A' || k === '\x1bOA') st.sel = (st.sel + 1) % 2; // wraps around, like the real ones
    else if (k === '\x1b[B' || k === '\x1bOB') st.sel = (st.sel + 1) % 2;
    else if (k === '1' || k === '2') st.sel = +k - 1;
    if (k === '\r' || k === '\x1b') {
      const yes = k === '\r' && st.sel === 0;
      if (st.mode === 'trust') { if (!yes) { out('\r\n'); process.exit(1); } st.mode = 'compose'; return draw(); }
      st.mode = 'working';
      if (yes) { const t = st.choiceFor; workTimer = setTimeout(() => finish(t, 'Done: ' + t), 300); spinTimer = setInterval(() => { st.spin++; draw(); }, 100); return draw(['  ⎿  Allowed']); }
      return finish(st.choiceFor, 'Not done: you said no.');
    }
    return draw();
  }
  if (st.mode === 'panel') { if (k === '\x1b') { st.mode = 'compose'; draw(); } return; }
  if (st.mode === 'settings') {
    const n = SETTINGS.length;
    if (k === '\x1b[A' || k === '\x1bOA') st.sel = (st.sel + n - 1) % n;
    else if (k === '\x1b[B' || k === '\x1bOB') st.sel = (st.sel + 1) % n;
    else if (k === '\r' || k === ' ') { SETTINGS[st.sel].on = !SETTINGS[st.sel].on; if (keyLog) fs.appendFileSync(keyLog, JSON.stringify({ toggled: SETTINGS[st.sel].name, on: SETTINGS[st.sel].on }) + '\n'); }
    else if (k === '\x1b') { st.mode = 'compose'; st.sel = 0; }
    return draw();
  }
  if (st.mode === 'working') {
    if (k === '\x1b') {
      clearInterval(spinTimer); clearTimeout(workTimer); st.mode = 'compose';
      // Antigravity: the step it was writing is marked cancelled (6).
      if (style === 'agy' && agyWriting) { agyPut(agyWriting.idx, 15, 6, agyModel(6, agyWriting.thinking, '')); agyWriting = null; }
      return draw(['  ⎿  Interrupted by user']);
    }
    // Typing while it works goes into the box (queued, like the real ones).
  }
  // Antigravity's paste key: a picture from the system clipboard, asked of
  // wl-paste (a Wayland desktop) or xclip, as the real one asks them.
  if (style === 'agy' && k === '\x16') {
    const { execFileSync } = require('node:child_process');
    const wl = !!process.env.WAYLAND_DISPLAY;
    try {
      const types = String(execFileSync(wl ? 'wl-paste' : 'xclip', wl ? ['--list-types'] : ['-selection', 'clipboard', '-t', 'TARGETS', '-o'], { stdio: ['ignore', 'pipe', 'ignore'] })).split('\n').map(x => x.trim()).filter(Boolean);
      const mime = types.find(x => /^image\//.test(x));
      if (mime) pendingMedia.push({ mime, bytes: execFileSync(wl ? 'wl-paste' : 'xclip', wl ? ['--type', mime] : ['-selection', 'clipboard', '-t', mime, '-o'], { stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 }) });
    } catch {}
    if (keyLog) fs.appendFileSync(keyLog, JSON.stringify({ pasted: pendingMedia.length }) + '\n');
    return draw();
  }
  const items = menuItems();
  if (k === '\r') { if (items.length && st.mode !== 'working') { st.text = items[st.sel][0]; } if (st.mode === 'working') return; return submit(); }
  if (k === '\t') { if (items.length) { st.text = items[st.sel][0] + ' '; st.caret = st.text.length; } return draw(); }
  if (k === '\x1b') { if (items.length) st.menuClosed = true; return draw(); }
  if (k === '\x1b[A' || k === '\x1bOA') { if (items.length) st.sel = (st.sel + items.length - 1) % items.length; return draw(); }
  if (k === '\x1b[B' || k === '\x1bOB') { if (items.length) st.sel = (st.sel + 1) % items.length; return draw(); }
  if (k === '\x1b[D' || k === '\x1bOD') { st.caret = Math.max(0, st.caret - 1); return draw(); }
  if (k === '\x1b[C' || k === '\x1bOC') { st.caret = Math.min(st.text.length, st.caret + 1); return draw(); }
  if (k === '\x1b[H' || k === '\x1b[1~' || k === '\x01') { st.caret = st.text.lastIndexOf('\n', st.caret - 1) + 1; return draw(); }
  if (k === '\x1b[F' || k === '\x1b[4~' || k === '\x05') { const e = st.text.indexOf('\n', st.caret); st.caret = e < 0 ? st.text.length : e; return draw(); }
  if (k === '\x7f' || k === '\b') { if (st.caret) { st.text = st.text.slice(0, st.caret - 1) + st.text.slice(st.caret); st.caret--; st.menuClosed = false; } return draw(); }
  if (k === '\x1b[3~') { st.text = st.text.slice(0, st.caret) + st.text.slice(st.caret + 1); return draw(); }
  if (k === '\x1b\r' || k === '\n') { insert('\n'); return draw(); }
  if (k.startsWith('\x1b[200~')) { insert(k.slice(6).replace(/\x1b\[201~$/, '').replace(/\r\n?/g, '\n')); return draw(); }
  if (k.length === 1 && k >= ' ') { insert(k); return draw(); }
}
// A chunk of input, split into keys as a terminal program reads them.
function keys(data) {
  const out = [];
  for (let i = 0; i < data.length;) {
    if (data.startsWith('\x1b[200~', i)) { const e = data.indexOf('\x1b[201~', i); const end = e < 0 ? data.length : e + 6; out.push(data.slice(i, end)); i = end; continue; }
    if (data[i] === '\x1b') {
      const m = /^\x1b(\[[0-9;]*[~A-Za-z]|O[A-Za-z]|\r)/.exec(data.slice(i));
      if (m) { out.push(m[0]); i += m[0].length; continue; }
      out.push('\x1b'); i++; continue;
    }
    out.push(data[i]); i++;
  }
  return out;
}

if (keyLog) fs.appendFileSync(keyLog, JSON.stringify({ argv, configDir: process.env.CLAUDE_CONFIG_DIR || null }) + '\n'); // how it was started (and as which Claude account)
let listening = false;
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.setEncoding('utf8');
process.stdin.on('data', d => {
  if (!listening) return; // still starting: keys are lost, as with the real ones
  if (d === '\x03') { out('\x1b[?2004l\r\n'); process.exit(0); }
  for (const k of keys(d)) key(k);
});
out((style === 'claude' ? ' ✻ Fake Code v0.0.0' : style === 'codex' ? '>_ Fake Codex (v0.0.0)' : style === 'agy' ? ' Fake Antigravity CLI 0.0.0' : ' fake pi v0.0.0') + '\r\n\r\n');
draw();
setTimeout(() => { listening = true; out('\x1b[?2004h\x1b[?1004h'); }, 400);
// FAKE_AGENT_TRUST=late: like Codex, its box first, the question a moment later.
if (process.env.FAKE_AGENT_TRUST === 'late') { st.mode = 'compose'; draw(); setTimeout(() => { st.mode = 'trust'; st.sel = 0; draw(); }, 600); }
process.stdout.on('resize', () => draw());
process.on('SIGHUP', () => process.exit(0));
