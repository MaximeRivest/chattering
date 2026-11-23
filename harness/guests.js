'use strict';
// Other agents as answerers beside Pi's models (design/114).
//
// Antigravity CLI (`agy`) and Muse Code (`muse`) each have a mode that
// answers one question without their screen and reports as lines of JSON:
//
//   agy   -p= --input-format stream-json --output-format stream-json
//         the question on stdin as {"event":"user","message":{…}}; events
//         `init`, `step_update` (text deltas, tools), `result`
//   muse  exec --json --prompt-file F
//         an event log: `run.output.delta`, `task.lifecycle.*`,
//         `run.terminal.completed`
//
// (Recorded 2026-11-19 with agy 1.3.4 and Muse Code 1.4.6.) Chattering
// starts one such run per answer, on the person's own sign-in with that
// agent, and turns its lines into the events a Pi run gives (the live
// card), then into one answer saved in the Pi conversation beside the
// others. The agent's own record of the run stays in its own files.
//
// This file is what Chattering knows about the two programs, as pure
// functions: no process is started here (guest-runs.js does that).
//
// In the model picker a guest is a provider: `agy` or `muse`, and
// `agy-NAME` for another Antigravity sign-in (guest-accounts.js).

const path = require('node:path');

const GUESTS = {
  agy: { id: 'agy', name: 'Antigravity', program: 'agy', group: 'Antigravity · Google\u2019s own agent', maker: 'Google' },
  muse: { id: 'muse', name: 'Muse Code', program: 'muse', group: 'Muse Code · Meta\u2019s own agent', maker: 'Meta' },
};
const ACCESS = ['look', 'full'];
const ACCESS_LABELS = { look: 'look only', full: 'full access' };

// provider → { harness, account } ('default': the agent's own sign-in).
function guestOfProvider(provider) {
  const p = String(provider || '');
  if (p === 'agy' || p === 'muse') return { harness: p, account: 'default' };
  const m = /^agy-([a-z0-9][a-z0-9_-]{0,31})$/.exec(p);
  return m ? { harness: 'agy', account: m[1] } : null;
}
const isGuestProvider = provider => !!guestOfProvider(provider);
function providerOf(harness, account = 'default') { return account && account !== 'default' ? harness + '-' + account : harness; }

// ---- the models each agent offers ----
// `agy models` prints one "id<TAB>name" per line (its progress line goes to
// stderr, or to stdout before the list on older versions: not tabbed).
function parseAgyModels(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const m = /^([A-Za-z0-9][\w.:-]*)\t(.+)$/.exec(line.trimEnd());
    if (m) out.push({ id: m[1], name: m[2].trim() });
  }
  return out;
}
// Muse Code keeps its catalogue as JSON (model-catalog/*.json): the models
// it shows, the current one first, each with its reasoning levels.
function parseMuseCatalog(json) {
  const rows = json && Array.isArray(json.rows) ? json.rows : [];
  const shown = rows.filter(r => r && typeof r.model_id === 'string' && r.visibility !== 'hidden' && r.context_limit);
  shown.sort((a, b) => (b.is_default === true) - (a.is_default === true) || (b.is_current === true) - (a.is_current === true) || (Number(a.display_order) || 0) - (Number(b.display_order) || 0));
  return shown.map(r => ({
    id: r.model_id, name: String(r.display_label || r.model_id), context: Number(r.context_limit) || null,
    efforts: Array.isArray(r.reasoning_effort_variants) ? r.reasoning_effort_variants.map(v => v && (v.tier || v.effort)).filter(Boolean) : [],
    isDefault: r.is_default === true,
  }));
}

// ---- starting one ----
// The arguments after the program's name. `access`: 'look' (inside the
// wall below, where nothing can be changed, so the agent need not ask) or
// 'full' (no wall, never asks). Either way it never stops to ask: nobody
// is at its screen.
function guestArgs(harness, { model = null, effort = null, promptFile = null, promptText = null, images = [] } = {}) {
  if (harness === 'agy') {
    // -p= (an empty prompt attached to the flag): the question comes on
    // stdin. A bare -p would take the next flag as its prompt.
    const args = ['-p=', '--input-format', 'stream-json', '--output-format', 'stream-json', '--dangerously-skip-permissions'];
    if (model) args.push('--model', model);
    if (effort) args.push('--effort', effort);
    return args;
  }
  if (harness === 'muse') {
    const args = ['exec', '--json', '--yolo'];
    if (model) args.push('--model', model);
    if (effort) args.push('--reasoning-effort', effort);
    for (const file of images) args.push('--image', file);
    if (promptFile) args.push('--prompt-file', promptFile);
    else args.push(String(promptText == null ? '' : promptText));
    return args;
  }
  throw new Error('no such agent: ' + harness);
}
// What goes on the program's stdin (then stdin ends).
function guestStdin(harness, prompt) {
  if (harness === 'agy') return JSON.stringify({ event: 'user', message: { role: 'user', content: [{ type: 'text', text: String(prompt) }] } }) + '\n';
  return '';
}

// Where each program keeps what it must be able to write even when it may
// change nothing else: its sign-in (renewed as it runs), its record of the
// run, its caches.
function stateDirs(harness, { home, env = {} }) {
  const xdg = (name, fallback) => (env[name] && path.isAbsolute(env[name]) ? env[name] : path.join(home, fallback));
  if (harness === 'agy') return [path.join(home, '.gemini')];
  if (harness === 'muse') return [path.join(xdg('XDG_CONFIG_HOME', '.config'), 'muse'), path.join(xdg('XDG_DATA_HOME', '.local/share'), 'muse'), path.join(xdg('XDG_CACHE_HOME', '.cache'), 'muse'), path.join(xdg('XDG_STATE_HOME', '.local/state'), 'muse')];
  return [];
}

// "Look only", kept by the kernel (bubblewrap): the whole computer as it
// is, read-only; the program's own folders writable; a private /tmp; no
// reach into the session's services (the user's D-Bus and systemd, which
// would start programs outside the wall) or other processes. The network
// stays on: the agent talks to its maker's servers. So: no file on this
// computer changes; it is not a wall against sending things out.
//   readable  folders shown again, read-only, where the private /tmp (or
//             the emptied session folder) would hide them: the folder it
//             works in, the program itself, what it was handed
//   binds     extra [source, destination] pairs, writable (another
//             sign-in's folder shown in the agent's usual place)
function wallArgs({ cwd, writable = [], readable = [], binds = [], runtimeDir = null, exists = () => true }) {
  const args = ['--ro-bind', '/', '/', '--dev', '/dev', '--proc', '/proc', '--tmpfs', '/tmp', '--unshare-pid', '--die-with-parent', '--new-session'];
  if (runtimeDir) args.push('--tmpfs', runtimeDir);
  const hidden = p => p === '/tmp' || p.startsWith('/tmp/') || (runtimeDir && (p === runtimeDir || p.startsWith(runtimeDir + '/')));
  for (const dir of [...new Set(readable)]) if (dir && hidden(dir) && exists(dir)) args.push('--ro-bind', dir, dir);
  for (const dir of writable) if (exists(dir)) args.push('--bind', dir, dir);
  for (const [from, to] of binds) args.push('--bind', from, to);
  args.push('--unsetenv', 'DBUS_SESSION_BUS_ADDRESS');
  if (cwd) args.push('--chdir', cwd);
  return args;
}
// Another sign-in only (full access): the computer as it is, that
// sign-in's folder in the agent's usual place.
function accountArgs({ cwd, binds = [] }) {
  const args = ['--dev-bind', '/', '/', '--die-with-parent'];
  for (const [from, to] of binds) args.push('--bind', from, to);
  if (cwd) args.push('--chdir', cwd);
  return args;
}

// ---- reading what it says ----
// One translator per run: feed(line) gives the Pi-shaped events for the
// live card; summary() what the run came to.
function oneLine(v, n = 300) { const s = String(v == null ? '' : v).replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; }

function createTranslator(harness, { provider, model }) {
  const out = { text: '', texts: [], sessionId: null, model: model || null, usage: null, error: null, denied: [], ended: false, steps: 0 };
  let open = false;   // an assistant message is streaming
  let cur = '';       // its text so far
  const assistant = (extra = {}) => ({ role: 'assistant', provider, model: out.model || model || 'default', content: [{ type: 'text', text: cur }], ...extra });
  const begin = ev => { if (!open) { open = true; cur = ''; ev.push({ type: 'message_start', message: assistant() }); } };
  const delta = (ev, text) => { if (!text) return; begin(ev); cur += text; ev.push({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: text } }); };
  const close = ev => {
    if (!open) return;
    open = false;
    if (cur.trim()) out.texts.push(cur);
    ev.push({ type: 'message_end', message: assistant({ stopReason: 'stop' }) });
  };
  const toolStart = (ev, id, name, args) => { out.steps++; ev.push({ type: 'tool_execution_start', toolCallId: id, toolName: name, args: args || {} }); };
  const toolEnd = (ev, id, text, isError) => ev.push({ type: 'tool_execution_end', toolCallId: id, result: { content: [{ type: 'text', text: String(text || '') }] }, isError: !!isError });

  // ---- Antigravity ----
  const agyTools = new Set();
  function agy(d) {
    const ev = [];
    if (d.event === 'init') {
      out.sessionId = d.conversation_id || out.sessionId;
      if (d.init && d.init.model) out.model = d.init.model;
    } else if (d.event === 'step_update' && d.step_update) {
      const s = d.step_update;
      out.sessionId = s.conversation_id || out.sessionId;
      if (s.step_type === 'agent_response') {
        if (typeof s.text_delta === 'string') delta(ev, s.text_delta);
        if (s.state === 'DONE') close(ev);
      } else if (s.step_type === 'tool') {
        close(ev);
        const id = 'agy:' + s.step_index, info = s.tool_info || {};
        if (!agyTools.has(id)) { agyTools.add(id); toolStart(ev, id, s.tool_name || info.name || 'tool', info.parameters); }
        if (s.state && s.state !== 'ACTIVE') {
          // A failed step: { type: 'TOOL_ERROR', message } on its tool_info.
          const err = info.error || s.error || null;
          toolEnd(ev, id, info.output || (err && (err.message || (typeof err === 'string' ? err : JSON.stringify(err)))) || '', !!err || s.state === 'ERROR' || s.state === 'FAILED');
        }
      }
    } else if (d.event === 'result' && d.result) {
      const r = d.result;
      close(ev);
      out.ended = true;
      out.sessionId = r.conversation_id || out.sessionId;
      out.usage = usageOf(r.usage);
      out.denied = Array.isArray(r.denied_actions) ? r.denied_actions.map(a => String(a.display_name || a.action || '')).filter(Boolean) : [];
      if (typeof r.response === 'string' && r.response.trim()) out.text = r.response.trim();
      if (r.status && r.status !== 'SUCCESS') out.error = oneLine(r.error || ('ended as ' + r.status), 1000);
    }
    return ev;
  }
  function usageOf(u) {
    if (!u || typeof u !== 'object') return null;
    const n = k => Number(u[k]) || 0;
    return { input: n('input_tokens'), output: n('output_tokens'), thinking: n('thinking_tokens'), cacheRead: n('cache_read_tokens'), total: n('total_tokens') || n('input_tokens') + n('output_tokens') };
  }

  // ---- Muse Code ----
  const museTasks = new Map(); // task id → { name, out }
  function muse(d) {
    const ev = [], p = d.payload || {}, t = d.payload_type || '';
    if (d.stream && d.stream.kind === 'session' && d.stream.id) out.sessionId = out.sessionId || d.stream.id;
    if (t === 'run.model.configured') { if (p.model_id) out.model = p.model_id; }
    else if (t === 'run.output.delta') { if (typeof p.text === 'string') delta(ev, p.text); }
    else if (t.startsWith('task.lifecycle.') && p.event) {
      const e = p.event, id = p.task_id || e.task_id;
      if (e.kind === 'proposed') { const m = /^tool\.(.+)$/.exec(String(e.task_kind || '')); if (m && id) museTasks.set(id, { name: m[1], out: '', started: false }); return ev; }
      const task = museTasks.get(id);
      if (!task) return ev;
      if (e.kind === 'started') { close(ev); task.started = true; toolStart(ev, 'muse:' + id, task.name, {}); }
      else if (e.kind === 'output' && typeof e.chunk === 'string') task.out = e.final_result ? e.chunk : task.out + e.chunk;
      else if (['completed', 'failed', 'cancelled', 'rejected'].includes(e.kind)) {
        if (task.started) toolEnd(ev, 'muse:' + id, task.out || e.reason || '', e.kind !== 'completed');
        museTasks.delete(id);
      }
    } else if (t.startsWith('run.terminal.')) {
      close(ev);
      out.ended = true;
      if (typeof p.text === 'string' && p.text.trim()) out.text = p.text.trim();
      const how = String(p.terminal || t.slice('run.terminal.'.length));
      if (how !== 'completed') out.error = oneLine(p.reason || p.text || ('ended as ' + how), 1000);
    }
    return ev;
  }

  function feed(line) {
    const s = String(line || '').trim();
    if (!s || s[0] !== '{') return [];
    let d; try { d = JSON.parse(s); } catch { return []; }
    return harness === 'agy' ? agy(d) : muse(d);
  }
  // The answer: what the program called its response, else every piece of
  // text it wrote.
  function summary() { return { ...out, text: out.text || out.texts.join('\n\n').trim() }; }
  return { feed, summary };
}

// ---- the answer, in a Pi conversation file ----
// The steps of its own record (the common transcript shape, read by
// agy-transcript.js / muse-transcript.js) as short notes: what it did and
// a bit of what came back. Its typed message and final words are not steps.
const MAX_STEPS = 60, STEP_TEXT = 1200, STEP_RESULT = 1600;
function stepsOf(messages) {
  const results = new Map();
  for (const m of messages || []) if (m.role === 'toolresult' && m.tid) results.set(m.tid, m);
  const steps = [];
  for (const m of messages || []) {
    if (m.role !== 'tool') continue;
    const r = m.id ? results.get(m.id) : null;
    steps.push({ name: String(m.name || 'tool').slice(0, 80), text: String(m.text || m.path || '').slice(0, STEP_TEXT), ...(r ? { result: String(r.text || '').slice(0, STEP_RESULT), ...(r.err ? { err: true } : {}) } : {}) });
  }
  const more = Math.max(0, steps.length - MAX_STEPS);
  return { steps: steps.slice(0, MAX_STEPS), more };
}
// Its visible reasoning, when its record keeps any.
function thinkingOf(messages) {
  return (messages || []).filter(m => m.role === 'thinking' && String(m.text || '').trim()).map(m => String(m.text)).join('\n\n').slice(0, 16000);
}

const ZERO_USAGE = () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
// The entries one answer adds to a Pi session file, after `parentId`: who
// asked (as Pi's runs record it), the question, the answer. `guest` is kept
// on the answer's entry (chatteringGuest): which agent, with what access,
// what it did, where its own record is. Pi's token fields stay zero (they
// size Pi's own context; this answer's real numbers are in guest.usage).
function answerEntries({ parentId, prompt, images = [], author = null, provider, model, text, thinking = '', stopReason = 'stop', errorMessage = null, guest, now = new Date(), newId }) {
  const ts = now.toISOString();
  const entries = [];
  let parent = parentId || null;
  const add = e => { const id = newId(); entries.push({ ...e, id, parentId: parent, timestamp: ts }); parent = id; return id; };
  if (author && author.id) add({ type: 'custom', customType: 'chattering-author', data: { v: 1, user: { id: String(author.id), name: String(author.name || '') }, input: String(author.input || 'keyboard'), coauthors: Array.isArray(author.coauthors) ? author.coauthors.slice(0, 20) : undefined, at: ts } });
  const userContent = [{ type: 'text', text: String(prompt) }, ...images.filter(i => i && i.data).map(i => ({ type: 'image', data: i.data, mimeType: i.mimeType || 'image/png' }))];
  const promptId = add({ type: 'message', message: { role: 'user', content: userContent, timestamp: now.getTime() } });
  const content = [];
  if (thinking && thinking.trim()) content.push({ type: 'thinking', thinking });
  if (text && text.trim()) content.push({ type: 'text', text });
  const answerId = add({ type: 'message', chatteringGuest: guest,
    message: { role: 'assistant', content, api: 'chattering-guest', provider, model: model || 'default', usage: ZERO_USAGE(), stopReason, ...(errorMessage ? { errorMessage } : {}), timestamp: now.getTime() } });
  return { entries, promptId, answerId };
}

// Muse Code's reasoning level rides in the picked model's name
// (name:level); Antigravity's is part of its model names already.
function splitModel(harness, modelId) {
  const id = String(modelId || '');
  const cut = harness === 'muse' ? id.lastIndexOf(':') : -1;
  const model = cut > 0 ? id.slice(0, cut) : id;
  return { model: model === 'default' ? null : model, effort: cut > 0 ? id.slice(cut + 1) : null };
}

// The conversation so far, as words before the question. `turns`: from
// handoff.js turnsOf ({ role, text, agent }; answers already labelled).
const HISTORY_MARK = 'chattering-guest-history';
function historyText(turns) {
  if (!turns || !turns.length) return '';
  const lines = ['<!-- ' + HISTORY_MARK + ' -->',
    'You are one of several agents asked the same message, side by side, in Chattering (the app this conversation runs in). Here is the conversation so far: the person\'s messages and the answers given, each labelled with who gave it; work done is carried as notes and must not be run again.', ''];
  for (const t of turns) lines.push(t.role === 'user' ? '### The person' : '### Answer' + (t.agent ? ' (' + t.agent + ')' : ''), t.text, '');
  lines.push('<!-- /' + HISTORY_MARK + ' -->', '', 'The message below is the one to answer. Answer it yourself, in full, as you would had the conversation been with you.');
  return lines.join('\n');
}

// The words a guest is given: the conversation's instructions (its prompt
// mode), the conversation so far, what the person attached, the question.
function guestPrompt({ modePrefix = '', history = '', context = '', pictures = [], question }) {
  const parts = [];
  if (modePrefix) parts.push(modePrefix.trimEnd());
  if (history) parts.push(history.trimEnd());
  if (context && context.trim()) parts.push('Context the person attached in Chattering:\n\n' + context.trim());
  if (pictures.length) parts.push('Pictures attached to this message, as files you can open:\n' + pictures.map(p => '- ' + p).join('\n'));
  parts.push(String(question || '').trim());
  return parts.join('\n\n');
}

module.exports = {
  GUESTS, ACCESS, ACCESS_LABELS, guestOfProvider, isGuestProvider, providerOf,
  parseAgyModels, parseMuseCatalog, guestArgs, guestStdin, stateDirs, wallArgs, accountArgs,
  createTranslator, stepsOf, thinkingOf, answerEntries, guestPrompt, historyText, splitModel, ZERO_USAGE, HISTORY_MARK,
};
