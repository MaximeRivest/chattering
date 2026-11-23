'use strict';
// Antigravity at work, on the page (design/115): the block under the
// conversation that says what the agent is doing now (thinking, writing,
// a command with its output, waiting for an answer, why it stopped), and a
// finished conversation's steps with Antigravity's own summaries and the
// pictures a step looked at. The live strip is a stand-in program's (no
// model call); the Antigravity conversation is a database built in the
// shapes read from real ones.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { DatabaseSync } = require('node:sqlite');
const { chromiumAvailable } = require('./helpers/chromium');
const { viewerBrowser } = require('./helpers/viewer-browser');
const { terminalDeps } = require('../harness/terminal/deps');

const FAKE = path.join(__dirname, 'fixtures', 'fake-terminal-agent.js');
const skip = terminalDeps().error || (process.platform === 'win32' ? 'a Unix pseudoterminal' : !chromiumAvailable() ? 'Chromium is required' : false);
const CID = '31111111-2222-4333-8444-5555555555cd', AID = '22222222-3333-4444-8555-666666666666';

function varint(n) { const out = []; let v = n; do { let b = v % 128; v = Math.floor(v / 128); if (v) b |= 0x80; out.push(b); } while (v); return Buffer.from(out); }
function pb(pairs) {
  return Buffer.concat(pairs.map(([no, v]) => {
    if (typeof v === 'number') return Buffer.concat([varint(no * 8), varint(v)]);
    const b = Buffer.isBuffer(v) ? v : Buffer.from(String(v), 'utf8');
    return Buffer.concat([varint(no * 8 + 2), varint(b.length), b]);
  }));
}
function png(w, h, rgb) {
  const raw = Buffer.concat(Array.from({ length: h }, () => Buffer.concat([Buffer.from([0]), Buffer.concat(Array.from({ length: w }, () => Buffer.from(rgb)))])));
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const body = Buffer.concat([Buffer.from(type), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(body) >>> 0); return Buffer.concat([len, body, crc]); };
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 2;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

test('what the agent is doing now, under the conversation; summaries and pictures on its finished steps', { skip, timeout: 180000 }, async t => {
  let claudeKey;
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-live-bin-'));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\nFAKE_AGENT_STYLE=claude exec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE)} "$@"\n`, { mode: 0o755 });
  const setup = home => {
    const work = path.join(home, 'work');
    const dir = path.join(home, '.claude', 'projects', work.replace(/[^a-zA-Z0-9]/g, '-'));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, CID + '.jsonl'), [
      { type: 'user', uuid: 'u1', parentUuid: null, sessionId: CID, cwd: work, timestamp: '2026-09-01T10:00:00Z', message: { role: 'user', content: 'Explain the kestrel parser' } },
      { type: 'assistant', uuid: 'a1', parentUuid: 'u1', sessionId: CID, cwd: work, timestamp: '2026-09-01T10:00:05Z', message: { role: 'assistant', model: 'claude-fixture', content: [{ type: 'text', text: 'It reads kestrels.' }] } },
    ].map(JSON.stringify).join('\n') + '\n');
    claudeKey = 'claude:' + path.relative(path.join(home, '.claude', 'projects'), path.join(dir, CID + '.jsonl'));
    // An Antigravity conversation: a question, an answer, a command with its
    // summary, a picture looked at.
    const agyRoot = path.join(home, '.gemini', 'antigravity-cli');
    fs.mkdirSync(path.join(agyRoot, 'conversations'), { recursive: true });
    const db = new DatabaseSync(path.join(agyRoot, 'conversations', AID + '.db'));
    db.exec('CREATE TABLE steps (idx integer, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, step_payload blob, PRIMARY KEY (idx)); CREATE TABLE trajectory_metadata_blob (id text, data blob)');
    const ts = sec => pb([[1, sec]]);
    const tool = (id, name, args, result) => pb([[1, 132], [4, 3], [5, pb([[1, ts(1795000020)], [4, pb([[1, id], [2, name], [3, JSON.stringify(args)]])]])],
      [140, pb([...Object.entries(args).map(([k, v]) => [1, pb([[1, k], [2, String(v)]])]), ...(result ? [[2, pb([[1, result]])]] : [])])]]);
    const rows = [
      [14, pb([[1, 14], [4, 3], [5, pb([[1, ts(1795000000)]])], [19, pb([[2, 'Is the iris round?']])]])],
      [15, pb([[1, 15], [4, 3], [5, pb([[1, ts(1795000010)], [9, pb([[2, 2148], [3, 4933], [5, 76426]])]])], [20, pb([[1, 'Let me measure it.']])]])],
      [132, tool('c1', 'run_command', { CommandLine: 'python measure.py', toolSummary: 'Measure the iris outline' }, 'ratio 0.97')],
      [132, tool('c2', 'read_file', { Path: '/tmp/iris.png' }, 'a picture')],
      [15, pb([[1, 15], [4, 3], [5, pb([[1, ts(1795000030)]])], [20, pb([[1, 'Nearly: it is 3% wider than tall.']])]])],
    ];
    const ins = db.prepare('insert into steps (idx, step_type, status, step_payload) values (?, ?, 3, ?)');
    rows.forEach(([type, payload], i) => ins.run(i, type, payload));
    db.close();
    const media = path.join(agyRoot, 'brain', AID, '.system_generated', 'logs', 'media');
    fs.mkdirSync(media, { recursive: true });
    fs.writeFileSync(path.join(media, 'step_3_media_0.png'), png(24, 16, [200, 40, 40]));
  };
  const b = await viewerBrowser(t, { setup, env: { CHATTERING_NO_CGROUP: '1', FAKE_AGENT_DELAY: '300', CHATTERING_NO_WATCH: '', CHATTERING_CLAUDE: path.join(bin, 'claude') } });
  const { evaluate: ev, until } = b;
  await until(`sessions.length && nav.current()`);
  await until(`window.LiveTerminal && LiveTerminal.conf && LiveTerminal.conf.agents`, 'the agents\' settings');

  // ---- a finished Antigravity conversation ----
  const agyKey = 'agy:' + AID + '.db';
  await until(`sessions.some(s => s.key === ${JSON.stringify(agyKey)})`, async () => 'listed: ' + await ev(`sessions.map(s => s.key).join(', ')`));
  await ev(`open(${JSON.stringify(agyKey)}, 'bottom')`);
  await until(`/Nearly: it is 3% wider than tall/.test(document.querySelector('#view').textContent)`, 'its answer');
  // Its steps, opened: the command under Antigravity's own summary.
  await ev(`document.querySelectorAll('#view details').forEach(d => { d.open = true; })`);
  await until(`!!document.querySelector('#view .msg.tool .tsum')`, async () => 'tool rows: ' + await ev(`[...document.querySelectorAll('#view .msg.tool')].map(e => e.textContent.slice(0, 80)).join(' | ')`));
  assert.equal(await ev(`document.querySelector('#view .msg.tool .tsum').textContent`), 'Measure the iris outline');
  assert.match(await ev(`document.querySelector('#view .msg.tool .tsum').closest('summary').textContent`), /bash · python measure\.py/);
  // The picture that step looked at, served and shown.
  await ev(`document.querySelectorAll('#view details').forEach(d => { d.open = true; })`);
  await until(`[...document.querySelectorAll('#view img')].some(i => /media/.test(decodeURIComponent(i.src)) && i.naturalWidth === 24)`, async () => 'pictures: ' + await ev(`[...document.querySelectorAll('#view img')].map(i => i.src.slice(-80) + ' ' + i.naturalWidth).join(' | ')`));
  // Its real context size in the list (what the model had before it).
  assert.equal(await ev(`sessions.find(s => s.key === ${JSON.stringify(agyKey)}).ctx.used`), 2148 + 76426 + 4933);

  // ---- the live block (any agent's strip shows it; fed as the server sends it) ----
  await ev(`open(${JSON.stringify(claudeKey)}, 'bottom')`);
  await until(`document.querySelector('[data-live-terminal="1"]')`, 'the strip');
  // Not running yet: an ordinary box; focusing it starts the program.
  await until(`document.querySelector('.lt-ended') && getComputedStyle(document.getElementById('ltDraft')).display !== 'none'`, 'an ordinary box before it runs');
  await ev(`document.getElementById('ltDraft').focus()`);
  await until(`LiveTerminal.sessions.get(${JSON.stringify(claudeKey)})?.state?.composer && !document.querySelector('.lt-ended')`, 'the program runs');
  const send = live => ev(`LiveTerminal.onLive({ type: 'agent-live', key: ${JSON.stringify(claudeKey)}, live: ${JSON.stringify(live)} })`);
  const block = () => ev(`(() => { const e = document.getElementById('ltLive'); return { hidden: e.hidden, what: e.querySelector('.lt-live-what')?.textContent || '', facts: e.querySelector('.lt-live-facts')?.textContent || '', body: e.querySelector('.lt-live-body')?.hidden ? '' : e.querySelector('.lt-live-body')?.textContent || '', kind: e.dataset.kind || '' }; })()`);
  assert.equal((await block()).hidden, true, 'nothing to say: no block');
  const last = { idx: 4, input: 2148, output: 4933, cacheRead: 76426 };
  // Thinking.
  await send({ model: 'gemini-4-neon-high', call: 3, phase: 'generating', step: { idx: 9, state: 'generating', kind: 'model', think: 'The eyelid hides the top of the iris', text: '', calls: [], out: '' }, tool: null, last, steps: 10, stop: '' });
  await until(`document.getElementById('ltLive').hidden === false && /Thinking/.test(document.getElementById('ltLive').textContent)`, 'thinking shown');
  let now = await block();
  assert.equal(now.what, 'Thinking');
  assert.equal(now.body, 'The eyelid hides the top of the iris');
  assert.match(now.facts, /model call 3 · gemini-4-neon-high · 7\d(\.\d)?k tokens of context \(7\d(\.\d)?k cached\)/i);
  // Writing its answer.
  await send({ model: 'gemini-4-neon-high', call: 3, phase: 'generating', step: { idx: 9, state: 'generating', kind: 'model', think: 'done thinking', text: 'The iris is nearly round', calls: [], out: '' }, tool: null, last, steps: 10, stop: '' });
  await until(`/Writing its answer/.test(document.getElementById('ltLive').textContent)`, 'writing shown');
  assert.equal((await block()).body, 'The iris is nearly round');
  // A command at work, under Antigravity's own summary, with its output so far.
  await send({ model: 'gemini-4-neon-high', call: 3, phase: 'running', step: { idx: 10, state: 'running', kind: 'tool', think: '', text: '', calls: [], out: 'epoch 1\nepoch 2' }, tool: { name: 'bash', summary: 'Fit the 3D eye model', text: 'python fit.py' }, last, steps: 11, stop: '' });
  await until(`/Running: Fit the 3D eye model/.test(document.getElementById('ltLive').textContent)`, 'running shown');
  now = await block();
  assert.equal(now.kind, 'cmd');
  assert.equal(now.body, '$ python fit.py\nepoch 1\nepoch 2');
  // Waiting for the person's answer: which step, in words.
  await send({ model: 'gemini-4-neon-high', call: 3, phase: 'waiting', step: { idx: 10, state: 'waiting', kind: 'tool', think: '', text: '', calls: [], out: '' }, tool: { name: 'bash', summary: 'Delete the old checkpoints', text: 'rm -r runs/old' }, last, steps: 11, stop: '' });
  await until(`/Waiting for your answer: Delete the old checkpoints/.test(document.getElementById('ltLive').textContent)`, 'waiting shown');
  assert.equal((await block()).body, '$ rm -r runs/old');
  // Between two steps: working, with which model call this is.
  await send({ model: 'gemini-4-neon-high', call: 4, phase: 'between', step: null, tool: null, last, steps: 11, stop: '' });
  await until(`/^Working/.test(document.getElementById('ltLive').querySelector('.lt-live-what').textContent)`, 'working shown');
  assert.match((await block()).facts, /model call 4/);
  // The turn ended for a reason worth saying.
  await send({ model: 'gemini-4-neon-high', call: null, phase: 'idle', step: null, tool: null, last, steps: 12, stop: 'it used up its token budget for this turn' });
  await until(`/Stopped: it used up its token budget/.test(document.getElementById('ltLive').textContent)`, 'stop reason shown');
  // An ordinary end, or nothing known: no block.
  await send({ model: 'gemini-4-neon-high', call: null, phase: 'idle', step: null, tool: null, last, steps: 12, stop: '' });
  await until(`document.getElementById('ltLive').hidden === true`, 'hidden when idle');
  // Idle: its model and how full its context is, in the strip's caption.
  assert.match(await ev(`document.getElementById('ltWho').textContent`), /own program · gemini-4-neon-high · 8\d(\.\d)?k tokens of context/i);
  await send(null);
  assert.equal((await block()).hidden, true);
  // A page opened while it works is told at once (the conversation's own data).
  await ev(`(() => { const S = LiveTerminal.sessions.get(${JSON.stringify(claudeKey)}); S.agent = undefined; current.liveTerminal.agent = { model: 'm', call: 1, phase: 'generating', step: { idx: 1, state: 'generating', kind: 'model', think: 'from the page data', text: '', calls: [], out: '' }, tool: null, last: null, steps: 2, stop: '' }; LiveTerminal.mount(); })()`);
  await until(`/from the page data/.test(document.getElementById('ltLive').textContent)`, 'shown from the conversation\'s data');
  await b.screenshot('agy-live-block.png');

  // ---- the program closed from outside Chattering ----
  // (killed in a terminal, a crash): the next message starts it again from
  // the conversation's file and is delivered. Before, the page went on
  // talking to the ended program and the message came back.
  const { execFileSync } = require('node:child_process');
  const pids = () => { try { return execFileSync('pgrep', ['-f', 'fake-terminal-agent.js --resume ' + CID], { encoding: 'utf8' }).trim().split('\n').filter(Boolean); } catch { return []; } };
  assert.equal(pids().length, 1, 'the stand-in program runs');
  const first = pids()[0];
  process.kill(Number(first), 'SIGTERM');
  await until(`!!document.querySelector('.lt-ended')`, 'the strip says it is not running');
  assert.equal(await ev(`document.getElementById('ltLive').hidden`), true, 'nothing "now" of an ended program');
  await ev(`(() => { const d = document.getElementById('ltDraft'); d.value = 'after the kill'; d.dispatchEvent(new Event('input', { bubbles: true })); document.getElementById('ltSend').click(); })()`);
  const file = path.join(b.home, '.claude', 'projects', path.join(b.home, 'work').replace(/[^a-zA-Z0-9]/g, '-'), CID + '.jsonl');
  for (let i = 0; i < 300 && !/after the kill/.test(fs.readFileSync(file, 'utf8')); i++) await new Promise(r => setTimeout(r, 50));
  assert.match(fs.readFileSync(file, 'utf8'), /after the kill/, 'the message reached the program, started again');
  assert.equal(pids().length, 1); assert.notEqual(pids()[0], first, 'a new program');
  assert.equal(await ev(`document.getElementById('ltDraft').value`), '', 'the message did not come back');
  assert.deepEqual(b.exceptions, []);
});
