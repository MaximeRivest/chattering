'use strict';
// Antigravity at work, as it happens (design/115): the step in progress read
// from its database, the pictures its steps looked at, its real context
// size, and what its hooks tell (the model, the call, why a turn ended).
// The database here is built in the shapes read from real ones (agy 1.3.4:
// table `steps`, protocol-buffer payloads, the field numbers documented in
// harness/agy-transcript.js). No model is called.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const agy = require('../harness/agy-transcript.js');
const live = require('../harness/agy-live.js');
const hook = require('../harness/agy-live-hook.js');
const personOps = require('../person-ops.js');

// ---- a minimal protocol-buffer writer ----
function varint(n) { const out = []; let v = n; do { let b = v % 128; v = Math.floor(v / 128); if (v) b |= 0x80; out.push(b); } while (v); return Buffer.from(out); }
// pb([[field, value], …]): a string or Buffer is length-delimited, a number a varint.
function pb(pairs) {
  return Buffer.concat(pairs.map(([no, v]) => {
    if (typeof v === 'number') return Buffer.concat([varint(no * 8), varint(v)]);
    const b = Buffer.isBuffer(v) ? v : Buffer.from(String(v), 'utf8');
    return Buffer.concat([varint(no * 8 + 2), varint(b.length), b]);
  }));
}
const ts = sec => pb([[1, sec]]);
const call = (id, name, args) => pb([[1, id], [2, name], [3, JSON.stringify(args)]]);
// Steps: a user message, a model call, a tool.
const userStep = text => pb([[1, 14], [4, 3], [5, pb([[1, ts(1795000000)]])], [19, pb([[2, text]])]]);
const modelStep = ({ status, thinking = '', text = '', calls = [], usage = null }) => pb([[1, 15], [4, status],
  [5, pb([[1, ts(1795000010)], ...(usage ? [[9, pb([[2, usage.input], [3, usage.output], [5, usage.cacheRead]])]] : [])])],
  [20, pb([...(thinking ? [[3, thinking]] : []), ...(text ? [[1, text]] : []), ...calls.map(c => [7, c])])]]);
const toolStep = ({ status, id, name, args, result = '' }) => pb([[1, 132], [4, status],
  [5, pb([[1, ts(1795000020)], [4, call(id, name, args)]])],
  [140, pb([...Object.entries(args).map(([k, v]) => [1, pb([[1, k], [2, String(v)]])]), ...(result ? [[2, pb([[1, result]])]] : [])])]]);

function makeConversation(t, steps) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-live-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const id = '11111111-2222-4333-8444-555555555555';
  fs.mkdirSync(path.join(root, 'conversations'), { recursive: true });
  const file = path.join(root, 'conversations', id + '.db');
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE steps (idx integer, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, step_payload blob, PRIMARY KEY (idx)); CREATE TABLE trajectory_metadata_blob (id text, data blob)');
  const ins = db.prepare('insert into steps (idx, step_type, status, step_payload) values (?, ?, ?, ?)');
  steps.forEach((s, i) => ins.run(i, s.type, s.status, s.payload));
  db.close();
  return { root, id, file };
}
const S = agy.STATUS;

test('the step in progress: the model thinking, then writing, with the last call\'s tokens', t => {
  const usage = { input: 4078, output: 150, cacheRead: 192623 };
  const { file } = makeConversation(t, [
    { type: 14, status: S.DONE, payload: userStep('go') },
    { type: 15, status: S.DONE, payload: modelStep({ status: S.DONE, thinking: 'earlier thought', text: 'earlier answer', usage }) },
    { type: 15, status: S.GENERATING, payload: modelStep({ status: S.GENERATING, thinking: 'Looking at the eyelid curve' }) },
  ]);
  const l = agy.liveStep(file);
  assert.equal(l.steps, 3);
  assert.deepEqual(l.last, { idx: 1, ...usage });
  assert.equal(l.step.idx, 2);
  assert.equal(l.step.state, 'generating');
  assert.equal(l.step.kind, 'model');
  assert.equal(l.step.think, 'Looking at the eyelid curve');
  assert.equal(l.step.text, '');
  // What the page is told, with the hook's notes.
  const view = live.compose(l, { model: 'gemini-4-neon-high', phase: 'model', call: 3 });
  assert.equal(view.phase, 'generating');
  assert.equal(view.model, 'gemini-4-neon-high');
  assert.equal(view.call, 3);
  assert.equal(view.step.think, 'Looking at the eyelid curve');
  assert.equal(view.stop, '');
});

test('a command at work, and one waiting for the person\'s answer, with Antigravity\'s own summary', t => {
  const args = { CommandLine: 'python fit.py', toolSummary: 'Fit the 3D eye model' };
  const running = makeConversation(t, [
    { type: 14, status: S.DONE, payload: userStep('go') },
    { type: 132, status: S.RUNNING, payload: toolStep({ status: S.RUNNING, id: 'c1', name: 'run_command', args, result: 'epoch 1\nepoch 2' }) },
  ]);
  let l = agy.liveStep(running.file);
  assert.equal(l.step.state, 'running');
  assert.equal(l.step.kind, 'tool');
  assert.deepEqual(l.step.tool, { name: 'bash', summary: 'Fit the 3D eye model', text: 'python fit.py' });
  assert.equal(l.step.out, 'epoch 1\nepoch 2');
  const waiting = makeConversation(t, [
    { type: 14, status: S.DONE, payload: userStep('go') },
    { type: 132, status: S.WAITING, payload: toolStep({ status: S.WAITING, id: 'c1', name: 'run_command', args }) },
  ]);
  l = agy.liveStep(waiting.file);
  assert.equal(l.step.state, 'waiting');
  assert.equal(live.compose(l, null).phase, 'waiting');
  assert.equal(live.compose(l, null).model, null, 'without the hook: no model named, never guessed');
});

test('nothing in progress: no step; an older unfinished row is not "now"; a long thought is cut to its end', t => {
  const done = makeConversation(t, [
    { type: 14, status: S.DONE, payload: userStep('go') },
    { type: 15, status: S.GENERATING, payload: modelStep({ status: S.GENERATING, thinking: 'left behind' }) },
    { type: 15, status: S.DONE, payload: modelStep({ status: S.DONE, text: 'done', usage: { input: 10, output: 2, cacheRead: 0 } }) },
  ]);
  const l = agy.liveStep(done.file);
  assert.equal(l.step, null);
  assert.equal(l.last.idx, 2);
  // The turn ended: why, in words, only when it is not the ordinary end.
  assert.equal(live.compose(l, { phase: 'idle', model: 'm', stop: { reason: 'NO_TOOL_CALL' } }).stop, '');
  assert.equal(live.compose(l, { phase: 'idle', model: 'm', stop: { reason: 'MAX_TOKEN_BUDGET_EXCEEDED' } }).stop, 'it used up its token budget for this turn');
  assert.equal(live.compose(l, { phase: 'idle', stop: { reason: 'ERROR', error: 'quota' } }).stop, 'an error ended the turn: quota');
  assert.equal(live.compose(l, { phase: 'tools', call: 2 }).phase, 'between');
  const long = makeConversation(t, [{ type: 15, status: S.GENERATING, payload: modelStep({ status: S.GENERATING, thinking: 'x'.repeat(9000) + 'END' }) }]);
  const cut = agy.liveStep(long.file).step.think;
  assert.ok(cut.length < 6100 && cut.endsWith('END') && cut.startsWith('\u2026'));
  // A file that is no database: said, not thrown.
  const bad = path.join(done.root, 'conversations', 'bad.db');
  fs.writeFileSync(bad, 'not a database');
  assert.equal(agy.liveStep(bad).step, null);
});

test('the conversation read: the real context size, summaries on steps, the pictures a step looked at', async t => {
  const { root, id, file } = makeConversation(t, [
    { type: 14, status: S.DONE, payload: userStep('look at the eye') },
    { type: 15, status: S.DONE, payload: modelStep({ status: S.DONE, text: 'Looking.', usage: { input: 2148, output: 4933, cacheRead: 76426 } }) },
    { type: 132, status: S.DONE, payload: toolStep({ status: S.DONE, id: 'c1', name: 'run_command', args: { CommandLine: 'ls', toolSummary: 'List the folder' }, result: 'a b' }) },
    { type: 132, status: S.DONE, payload: toolStep({ status: S.DONE, id: 'c2', name: 'read_file', args: { Path: '/tmp/eye.png' } }) },
  ]);
  const media = path.join(root, 'brain', id, '.system_generated', 'logs', 'media');
  fs.mkdirSync(media, { recursive: true });
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  const wav = Buffer.from('RIFF$\x00\x00\x00WAVEfmt ', 'latin1');
  fs.writeFileSync(path.join(media, 'step_3_media_0.png'), png);
  fs.writeFileSync(path.join(media, 'step_3_media_1.jpg'), 'jpg');
  fs.writeFileSync(path.join(media, 'step_3_media_2.wav'), wav);
  fs.writeFileSync(path.join(media, 'notes.txt'), 'not a picture');
  // Through the operation the server uses (as the account that keeps it).
  const parsed = await personOps.call('agent.transcript', 'agy', file, {});
  // What the model had before it: read anew + kept by the provider + written.
  assert.equal(parsed.meta.ctx.used, 2148 + 76426 + 4933);
  assert.equal(parsed.meta.ctx.cacheRead, 76426);
  const tools = parsed.messages.filter(m => m.role === 'tool');
  assert.equal(tools[0].summary, 'List the folder');
  assert.equal(tools[1].summary, undefined);
  const seen = parsed.messages.find(m => m.role === 'toolresult' && m.eid === 's3');
  assert.deepEqual(seen.images, [
    { entry: 's3', path: 'media:0', mime: 'image/png' },
    { entry: 's3', path: 'media:1', mime: 'image/jpeg' },
    { entry: 's3', path: 'media:2', mime: 'audio/wav' },
  ]);
  const pic = await personOps.call('agent.image', 'agy', file, 's3', 'media:0');
  assert.equal(pic.mime, 'image/png');
  assert.ok(Buffer.from(pic.body).equals(png));
  const clip = await personOps.call('agent.image', 'agy', file, 's3', 'media:2');
  assert.equal(clip.mime, 'audio/wav');
  assert.ok(Buffer.from(clip.body).equals(wav));
  assert.equal(await personOps.call('agent.image', 'agy', file, 's3', 'media:7'), null);
  assert.equal(await personOps.call('agent.image', 'agy', file, 's2', 'media:0'), null);
  // The reader alone (no pictures handed in) reads the same words.
  assert.equal(agy.parseAgyConversation(file, {}).messages.filter(m => m.images && m.images.length).length, 0);
  // The step in progress, through its operation.
  assert.equal((await personOps.call('agent.live', 'agy', file)).step, null);
  await assert.rejects(() => personOps.call('agent.live', 'muse', file), /no live reader/);
});

test('the hook: what it keeps at each moment, which model wrote which steps, and nothing outside Chattering', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hook-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const id = '5bf14db9-2f60-40b5-a971-cea495a16845';
  const base = { conversationId: id, modelName: 'gemini-4-neon-high', workspacePaths: ['/w'] };
  // The payloads Antigravity sent (recorded 2026-11-20, agy 1.3.4).
  hook.update(dir, 'SessionStart', base);
  let st = hook.update(dir, 'PreInvocation', { ...base, invocationNum: 0, initialNumSteps: 1 });
  assert.equal(st.phase, 'model'); assert.equal(st.call, 1);
  st = hook.update(dir, 'PostInvocation', { ...base, invocationNum: 0, initialNumSteps: 1 });
  assert.equal(st.phase, 'tools');
  // Never the hook before a tool: nothing is kept for it, and it is not registered (below).
  assert.equal(hook.EVENTS.has('PreToolUse'), false);
  // The person switched model mid-conversation.
  st = hook.update(dir, 'PreInvocation', { ...base, modelName: 'gemini-4-hydrogen-low', invocationNum: 1, initialNumSteps: 5 });
  assert.equal(st.call, 2);
  assert.deepEqual(st.models, [[1, 'gemini-4-neon-high'], [5, 'gemini-4-hydrogen-low']]);
  st = hook.update(dir, 'Stop', { ...base, modelName: 'gemini-4-hydrogen-low', executionNum: 0, terminationReason: 'NO_TOOL_CALL', error: '', fullyIdle: true });
  assert.equal(st.phase, 'idle'); assert.equal(st.stop.reason, 'NO_TOOL_CALL');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, id + '.json'), 'utf8')).models, st.models);
  assert.equal(fs.statSync(path.join(dir, id + '.json')).mode & 0o077, 0);
  assert.equal(live.modelOfStep(st, 0), null);
  assert.equal(live.modelOfStep(st, 1), 'gemini-4-neon-high');
  assert.equal(live.modelOfStep(st, 4), 'gemini-4-neon-high');
  assert.equal(live.modelOfStep(st, 5), 'gemini-4-hydrogen-low');
  assert.equal(live.modelOfStep(null, 5), null);
  // "auto" is not a model's name; an id that is not one is not a file name.
  assert.equal(hook.update(dir, 'SessionStart', { conversationId: '6841a031-ee16-4221-ad69-ff94fdb9bf64', modelName: 'auto' }).model, undefined);
  assert.equal(hook.update(dir, 'Stop', { conversationId: '../../etc/x' }), null);

  // As Antigravity runs it: always "{}", whatever happens.
  const script = path.join(__dirname, '..', 'harness', 'agy-live-hook.js');
  const run = (event, input, env) => spawnSync(process.execPath, [script, event], { input, env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' });
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-hook-run-'));
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  let r = run('PreInvocation', JSON.stringify({ ...base, invocationNum: 4, initialNumSteps: 9 }), { CHATTERING_AGY_LIVE: other });
  assert.equal(r.stdout, '{}\n'); assert.equal(r.status, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(other, id + '.json'), 'utf8')).call, 5);
  r = run('Stop', 'this is not JSON', { CHATTERING_AGY_LIVE: other });
  assert.equal(r.stdout, '{}\n'); assert.equal(r.status, 0);
  // Asked about a tool (it never is): nothing is written, "{}" all the same.
  const kept = fs.readFileSync(path.join(other, id + '.json'), 'utf8');
  r = run('PreToolUse', JSON.stringify({ ...base, stepIdx: 9, toolCall: { name: 'read_file', args: {} } }), { CHATTERING_AGY_LIVE: other });
  assert.equal(r.stdout, '{}\n');
  assert.equal(fs.readFileSync(path.join(other, id + '.json'), 'utf8'), kept);
  // A folder that cannot be made (a file is in the way): still "{}".
  fs.writeFileSync(path.join(other, 'in-the-way'), '');
  r = run('Stop', JSON.stringify(base), { CHATTERING_AGY_LIVE: path.join(other, 'in-the-way', 'sub') });
  assert.equal(r.stdout, '{}\n'); assert.equal(r.status, 0);
  // Not started by Chattering: nothing is written anywhere.
  const before = fs.readdirSync(other).join();
  r = run('Stop', JSON.stringify(base), {});
  assert.equal(r.stdout, '{}\n');
  assert.equal(fs.readdirSync(other).join(), before);

  // The entry in Antigravity's hooks.json: four moments, each answering
  // "{}" by itself when Chattering did not start it. Never the hook before
  // a tool: without a decision Antigravity refuses the tool (it did, for
  // every tool of a running conversation, on 2026-11-20).
  const group = live.hooksGroup('/usr/bin/node', '/c/harness/agy-live-hook.js');
  assert.deepEqual(Object.keys(group).sort(), ['PostInvocation', 'PreInvocation', 'SessionStart', 'Stop']);
  assert.ok(!JSON.stringify(group).includes('ToolUse'));
  assert.equal(group.Stop[0].command, '[ -z "$CHATTERING_AGY_LIVE" ] && echo "{}" || "/usr/bin/node" "/c/harness/agy-live-hook.js" Stop 2>/dev/null || echo "{}"');
  assert.equal(group.Stop[0].type, 'command');
  // The shell line alone, as Antigravity runs it outside Chattering: "{}", no program.
  const line = group.Stop[0].command.replace('/usr/bin/node', '/nonexistent/node');
  let sh = spawnSync('sh', ['-c', line], { env: { PATH: process.env.PATH }, encoding: 'utf8' });
  assert.equal(sh.stdout.trim(), '{}'); assert.equal(sh.status, 0);
  // Started by Chattering, but its program is gone (moved, uninstalled): "{}" still.
  sh = spawnSync('sh', ['-c', line], { env: { PATH: process.env.PATH, CHATTERING_AGY_LIVE: other }, encoding: 'utf8' });
  assert.equal(sh.stdout.trim(), '{}'); assert.equal(sh.status, 0);
});
