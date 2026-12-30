'use strict';
// Regression tests for Antigravity backgrounded commands + head-of-line blocked
// `stream-json`:
//   1. `pollTurnDb` tracks every step after `afterIdx` plus still-open indices
//      in a single read-only SQLite open and skips unchanged rows.
//   2. `createAgyStreamMerger` marks backgrounded commands (`phase: 'background'`),
//      advances subsequent wire `ready to run` tools through `running` -> `done`
//      from DB while `stream-json` is blocked, delivers blocked planner text,
//      and deduplicates the eventual `stream-json` flush burst cleanly.
//   3. End-to-end `agy.runTurn` with a real SQLite DB + `task-<idx>.log` proves
//      live updates arrive BEFORE `stream-json` unblocks, with zero duplicates.
//   4. Coordinator, live-strip, streaming-tool, and timeline render `background`
//      truthfully without showing stale `ready to run` or `Being written…`.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');

const StreamingTool = require('../../streaming-tool.js');
const agy = require('../hands/adapters/agy.js');
const agyTranscript = require('../hands/adapters/agy-transcript.js');
const { MasterNotebook } = require('../brain/notebook.js');
const { EventBus } = require('../brain/event-bus.js');
const { AgentCoordinator } = require('../brain/coordinator.js');
const { diffLive, mirrorLive } = require('../brain/live-patch.js');

// Minimal protobuf encoders matching Antigravity 1.3.4 step payloads
function pbVarint(n) {
  const bytes = [];
  let v = n >>> 0;
  while (v >= 0x80) { bytes.push((v & 0x7f) | 0x80); v >>>= 7; }
  bytes.push(v);
  return Buffer.from(bytes);
}
const pbBytes = (fieldNum, buf) => Buffer.concat([pbVarint((fieldNum << 3) | 2), pbVarint(buf.length), buf]);
const pbStr = (fieldNum, s) => pbBytes(fieldNum, Buffer.from(String(s), 'utf8'));
const pbInt = (fieldNum, n) => Buffer.concat([pbVarint((fieldNum << 3) | 0), pbVarint(n)]);

function makeUserStep(text) {
  return pbBytes(19, pbStr(1, text));
}
function makePlannerStep({ think = '', text = '', inputTokens = 0, outputTokens = 0, cacheRead = 0 } = {}) {
  const parts = [];
  if (inputTokens || outputTokens || cacheRead) {
    const usage = Buffer.concat([
      ...(inputTokens ? [pbInt(2, inputTokens)] : []),
      ...(outputTokens ? [pbInt(3, outputTokens)] : []),
      ...(cacheRead ? [pbInt(5, cacheRead)] : []),
    ]);
    parts.push(pbBytes(5, pbBytes(9, usage)));
  }
  const planner = Buffer.concat([
    ...(think ? [pbStr(3, think)] : []),
    ...(text ? [pbStr(8, text)] : []),
  ]);
  parts.push(pbBytes(20, planner));
  return Buffer.concat(parts);
}
function makeToolStep({ callId = '', name, args = {}, result = '', error = '' }) {
  const toolCall = Buffer.concat([
    ...(callId ? [pbStr(1, callId)] : []),
    pbStr(2, name),
    pbStr(3, JSON.stringify(args)),
  ]);
  const md = pbBytes(5, pbBytes(4, toolCall));
  const genericParts = [];
  for (const [k, v] of Object.entries(args || {})) {
    genericParts.push(pbBytes(1, Buffer.concat([pbStr(1, k), pbStr(2, typeof v === 'string' ? v : JSON.stringify(v))])));
  }
  if (result) {
    genericParts.push(pbBytes(2, pbStr(1, result)));
  }
  const parts = [md, pbBytes(140, Buffer.concat(genericParts))];
  if (error) parts.push(pbBytes(31, pbStr(1, error)));
  return Buffer.concat(parts);
}
function makeSystemStep(text) {
  return pbBytes(114, pbStr(1, text));
}

function createStepsDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('CREATE TABLE steps (idx integer primary key, step_type integer not null default 0, status integer not null default 0, step_payload blob)');
  db.exec('CREATE TABLE gen_metadata (idx integer primary key, data blob)');
  return db;
}

test('agyTranscript.pollTurnDb tracks steps past an earlier RUNNING command and skips unchanged rows', t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-agy-poll-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const dbPath = path.join(tmp, '11111111-2222-3333-4444-555555555555.db');
  const db = createStepsDb(dbPath);
  t.after(() => { try { db.close(); } catch {} });

  const ins = db.prepare('INSERT OR REPLACE INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)');
  // Prior turn (steps 0..2) must be ignored when afterIdx = 2
  ins.run(0, agyTranscript.TYPE.USER_INPUT, agyTranscript.STATUS.DONE, makeUserStep('old'));
  ins.run(1, agyTranscript.TYPE.PLANNER_RESPONSE, agyTranscript.STATUS.DONE, makePlannerStep({ text: 'old answer' }));
  ins.run(2, 132, agyTranscript.STATUS.RUNNING, makeToolStep({ callId: 'old_1', name: 'run_command', args: { CommandLine: 'stale' } }));

  // Current turn starts at step 3
  ins.run(3, agyTranscript.TYPE.USER_INPUT, agyTranscript.STATUS.DONE, makeUserStep('run tests'));
  ins.run(4, agyTranscript.TYPE.PLANNER_RESPONSE, agyTranscript.STATUS.DONE, makePlannerStep({ think: 'Running tests', inputTokens: 1000, outputTokens: 50 }));
  ins.run(5, 132, agyTranscript.STATUS.RUNNING, makeToolStep({
    callId: 'call_bg_5',
    name: 'run_command',
    args: { CommandLine: 'npm test', WaitMsBeforeAsync: 10000 },
    result: 'Tool is running as a background task with task id: conv/task-5\nLog output:\nstarting...',
  }));

  const knownMeta = new Map();
  let cursor = 2;
  const openIndices = new Set();
  const applyPoll = res => {
    for (const r of res.metaRows) {
      if (r.idx > cursor) cursor = r.idx;
      knownMeta.set(r.idx, { status: r.status, len: r.len });
      if (agyTranscript.UNFINISHED.has(r.status)) openIndices.add(r.idx);
      else openIndices.delete(r.idx);
    }
  };

  const p1 = agyTranscript.pollTurnDb(dbPath, { afterIdx: cursor, openIndices: [...openIndices], knownMeta });
  applyPoll(p1);
  assert.deepEqual(p1.steps.map(s => s.idx), [3, 4, 5]);
  assert.equal(p1.steps[2].kind, 'tool');
  assert.equal(p1.steps[2].done, false);
  assert.equal(p1.steps[2].isBackgroundStub, true);
  assert.equal(p1.steps[2].nativeCallId, 'call_bg_5');
  assert.deepEqual([...openIndices], [5]);

  // Idle tick: nothing changed -> zero rows decoded!
  const p2 = agyTranscript.pollTurnDb(dbPath, { afterIdx: cursor, openIndices: [...openIndices], knownMeta });
  applyPoll(p2);
  assert.deepEqual(p2.steps, [], 'unchanged open row must not be re-decoded');

  // Step 5 stays RUNNING while steps 6..8 run and complete
  ins.run(6, agyTranscript.TYPE.PLANNER_RESPONSE, agyTranscript.STATUS.DONE, makePlannerStep({ think: 'Checking themes while suite runs' }));
  ins.run(7, 132, agyTranscript.STATUS.DONE, makeToolStep({
    callId: 'call_rf_7',
    name: 'read_file',
    args: { Path: '/repo/v2/ui/app.js', StartLine: 1, EndLine: 20 },
    result: 'Showing lines 1-20 of 100\n1: const x = 1;',
  }));
  ins.run(8, agyTranscript.TYPE.PLANNER_RESPONSE, agyTranscript.STATUS.DONE, makePlannerStep({ text: 'Waiting for background tests.' }));

  const p3 = agyTranscript.pollTurnDb(dbPath, { afterIdx: cursor, openIndices: [...openIndices], knownMeta });
  applyPoll(p3);
  assert.deepEqual(p3.steps.map(s => s.idx), [6, 7, 8]);
  assert.equal(p3.steps[1].kind, 'tool');
  assert.equal(p3.steps[1].done, true);
  assert.match(p3.steps[1].result, /Showing lines 1-20/);
  assert.equal(p3.steps[2].text, 'Waiting for background tests.');
  assert.deepEqual([...openIndices], [5]);

  // Step 5 finally completes
  ins.run(5, 132, agyTranscript.STATUS.DONE, makeToolStep({
    callId: 'call_bg_5',
    name: 'run_command',
    args: { CommandLine: 'npm test' },
    result: 'Command exited with code 0.\n\nCommand output:\nAll passed',
  }));
  const p4 = agyTranscript.pollTurnDb(dbPath, { afterIdx: cursor, openIndices: [...openIndices], knownMeta });
  applyPoll(p4);
  assert.deepEqual(p4.steps.map(s => s.idx), [5]);
  assert.equal(p4.steps[0].done, true);
  assert.equal(p4.steps[0].isBackgroundStub, false);
  assert.match(p4.steps[0].result, /All passed/);
  assert.deepEqual([...openIndices], []);
});

test('createAgyStreamMerger advances tools past a backgrounded run_command and deduplicates stream-json replay burst', () => {
  const events = [];
  const merger = agy.createAgyStreamMerger(ev => events.push(ev));

  // Step 243: wire_tool_call -> stream-json ACTIVE (normal foreground start)
  merger.feedWireEvent({ type: 'wire_request_start', model: 'gemini-4-neon' });
  merger.feedWireEvent({ type: 'sse_start' });
  merger.feedWireEvent({ type: 'wire_tool_call', callId: 'wire_243', name: 'run_command', args: { CommandLine: 'npm test', WaitMsBeforeAsync: 10000 } });
  merger.feedWireEvent({ type: 'sse_end' });
  merger.feedStreamLine(JSON.stringify({
    event: 'step_update',
    step_update: { step_index: 243, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'npm test' } } },
  }));

  // Step 243 backgrounds -> model thinks and calls run_command #2 + 2 parallel read_files
  // `stream-json` is now completely head-of-line blocked behind step 243!
  merger.feedWireEvent({ type: 'wire_request_start', model: 'gemini-4-neon' });
  merger.feedWireEvent({ type: 'sse_start' });
  merger.feedWireEvent({ type: 'thought', text: 'Multiple validation suites pass; running theme checks.' });
  merger.feedWireEvent({ type: 'wire_tool_call', callId: 'wire_245', name: 'run_command', args: { CommandLine: 'node test/themes.test.js' } });
  merger.feedWireEvent({ type: 'sse_end' });

  // DB poller sees step 243 background stub, step 244 planner, step 245 running
  merger.feedDbSteps([
    { idx: 243, kind: 'tool', name: 'run_command', done: false, isBackgroundStub: true, args: { CommandLine: 'npm test' }, result: 'Tool is running as a background task...' },
    { idx: 244, kind: 'model', done: true, think: 'Multiple validation suites pass; running theme checks.', text: '' },
    { idx: 245, kind: 'tool', name: 'run_command', done: false, isBackgroundStub: false, args: { CommandLine: 'node test/themes.test.js' }, result: '' },
  ]);

  const bgUpdates = events.filter(e => e.kind === 'tool_update' && e.callId === 'agy_s243' && e.phase === 'background');
  assert.equal(bgUpdates.length, 1, 'step 243 transitions to phase=background once');
  assert.equal(
    events.some(e => e.kind === 'tool_update' && e.callId === 'agy_s243' && /Tool is running as a background task/.test(e.output || '')),
    false,
    'background stub text must NOT clobber live task-243.log output'
  );
  const start245 = events.find(e => e.kind === 'tool_start' && e.callId === 'agy_s245');
  assert.ok(start245, 'step 245 upgrades from ready to running via DB while stream-json is blocked');
  assert.equal(start245.tempCallId, 'wire_245');

  // Next model turn emits 2 parallel read_files (same planner step -> sibling tools must NOT be marked background)
  merger.feedWireEvent({ type: 'wire_request_start', model: 'gemini-4-neon' });
  merger.feedWireEvent({ type: 'sse_start' });
  merger.feedWireEvent({ type: 'thought', text: 'Inspecting app.js sections.' });
  merger.feedWireEvent({ type: 'wire_tool_call', callId: 'wire_247', name: 'read_file', args: { Path: '/repo/v2/ui/app.js', StartLine: 1, EndLine: 50 } });
  merger.feedWireEvent({ type: 'wire_tool_call', callId: 'wire_248', name: 'read_file', args: { Path: '/repo/v2/ui/app.js', StartLine: 51, EndLine: 100 } });
  merger.feedWireEvent({ type: 'sse_end' });

  merger.feedDbSteps([
    { idx: 245, kind: 'tool', name: 'run_command', done: true, isError: false, args: { CommandLine: 'node test/themes.test.js' }, result: 'Command exited with code 1.\nliteral hex color' },
    { idx: 246, kind: 'model', done: true, think: 'Inspecting app.js sections.', text: '' },
    { idx: 247, kind: 'tool', name: 'read_file', done: false, args: { Path: '/repo/v2/ui/app.js', StartLine: 1, EndLine: 50 }, result: '' },
    { idx: 248, kind: 'tool', name: 'read_file', done: true, args: { Path: '/repo/v2/ui/app.js', StartLine: 51, EndLine: 100 }, result: 'Showing lines 51-100' },
  ]);
  assert.equal(
    events.some(e => e.kind === 'tool_update' && e.callId === 'agy_s247' && e.phase === 'background'),
    false,
    'parallel sibling tool 247 must NOT be falsely marked background when 248 finishes'
  );
  // Both parallel read_files matched their exact wire callIds even though 248 finished first
  assert.equal(events.find(e => e.kind === 'tool_start' && e.callId === 'agy_s247').tempCallId, 'wire_247');
  assert.equal(events.find(e => e.kind === 'tool_start' && e.callId === 'agy_s248').tempCallId, 'wire_248');

  // Step 247 completes and step 249 planner emits waiting text while step 243 is STILL running
  merger.feedWireEvent({ type: 'wire_request_start', model: 'gemini-4-neon' });
  merger.feedWireEvent({ type: 'sse_start' });
  merger.feedWireEvent({ type: 'sse_end' });
  merger.feedDbSteps([
    { idx: 247, kind: 'tool', name: 'read_file', done: true, args: { Path: '/repo/v2/ui/app.js', StartLine: 1, EndLine: 50 }, result: 'Showing lines 1-50' },
    { idx: 249, kind: 'model', done: true, think: '', text: 'Waiting for background tests to finish.\n' },
  ]);

  assert.equal(events.filter(e => e.kind === 'tool_end' && e.callId === 'agy_s245').length, 1);
  assert.equal(events.filter(e => e.kind === 'tool_end' && e.callId === 'agy_s247').length, 1);
  assert.equal(events.filter(e => e.kind === 'tool_end' && e.callId === 'agy_s248').length, 1);
  assert.equal(
    events.filter(e => e.kind === 'text_delta').map(e => e.delta).join(''),
    'Waiting for background tests to finish.',
    'blocked planner text appears immediately while step 243 is still in background'
  );
  assert.equal(events.filter(e => e.kind === 'activity_hint').at(-1).phase, 'idle');

  // Now step 243 finishes, and a brand new wire tool (wire_251) arrives right as
  // `stream-json` flushes its buffered steps 243..249 in a burst!
  merger.feedWireEvent({ type: 'wire_tool_call', callId: 'wire_251', name: 'read_file', args: { Path: '/repo/after.js' } });

  for (const line of [
    { step_index: 243, state: 'DONE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', output: 'All 8 suites finished' } },
    { step_index: 244, state: 'DONE', step_type: 'agent_response' },
    { step_index: 245, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command' },
    { step_index: 245, state: 'DONE', step_type: 'tool', tool_name: 'run_command', tool_info: { output: 'Command exited with code 1.' } },
    { step_index: 246, state: 'DONE', step_type: 'agent_response' },
    { step_index: 247, state: 'ACTIVE', step_type: 'tool', tool_name: 'read_file' },
    { step_index: 247, state: 'DONE', step_type: 'tool', tool_name: 'read_file', tool_info: { output: '50 lines' } },
    { step_index: 248, state: 'ACTIVE', step_type: 'tool', tool_name: 'read_file' },
    { step_index: 248, state: 'DONE', step_type: 'tool', tool_name: 'read_file', tool_info: { output: '50 lines' } },
    { step_index: 249, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Waiting for background tests to finish.' },
    { step_index: 249, state: 'DONE', step_type: 'agent_response', text_delta: '\n' },
    { step_index: 251, state: 'ACTIVE', step_type: 'tool', tool_name: 'read_file', tool_info: { name: 'read_file', parameters: { Path: '/repo/after.js' } } },
    { step_index: 251, state: 'DONE', step_type: 'tool', tool_name: 'read_file', tool_info: { output: 'ok' } },
  ]) {
    merger.feedStreamLine(JSON.stringify({ event: 'step_update', step_update: line }));
  }

  assert.equal(events.filter(e => e.kind === 'tool_start' && e.callId === 'agy_s245').length, 1, 'no duplicate tool_start for 245');
  assert.equal(events.filter(e => e.kind === 'tool_end' && e.callId === 'agy_s245').length, 1, 'no duplicate tool_end for 245');
  assert.equal(events.filter(e => e.kind === 'tool_start' && e.callId === 'agy_s247').length, 1, 'no duplicate tool_start for 247');
  assert.equal(events.filter(e => e.kind === 'tool_end' && e.callId === 'agy_s247').length, 1, 'no duplicate tool_end for 247');
  assert.equal(events.filter(e => e.kind === 'tool_end' && e.callId === 'agy_s243').length, 1, 'step 243 closes once');
  assert.equal(
    events.filter(e => e.kind === 'text_delta').map(e => e.delta).join(''),
    'Waiting for background tests to finish.',
    'no duplicate text_delta when stream-json replays step 249'
  );
  const start251 = events.find(e => e.kind === 'tool_start' && e.callId === 'agy_s251');
  assert.ok(start251, 'step 251 starts cleanly after replay burst');
  assert.equal(start251.tempCallId, 'wire_251', 'replayed stream-json burst did NOT steal pending wire_251');
});

test('agy.runTurn end-to-end: DB poller + task log deliver live background and subsequent steps before stream-json unblocks', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-agy-bg-e2e-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const cid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const convDir = path.join(tmp, '.gemini', 'antigravity-cli', 'conversations');
  const tasksDir = path.join(tmp, '.gemini', 'antigravity-cli', 'brain', cid, '.system_generated', 'tasks');
  fs.mkdirSync(convDir, { recursive: true });
  fs.mkdirSync(tasksDir, { recursive: true });

  const dbPath = path.join(convDir, `${cid}.db`);
  const gateFile = path.join(tmp, 'release.gate');
  const db = createStepsDb(dbPath);
  db.close();

  const payloadB64 = buf => buf.toString('base64');
  const step0 = payloadB64(makeUserStep('run suite'));
  const step1 = payloadB64(makePlannerStep({ think: 'Starting suite' }));
  const step2Run = payloadB64(makeToolStep({ callId: 'c2', name: 'run_command', args: { CommandLine: 'npm test', WaitMsBeforeAsync: 1000 } }));
  const step2Bg = payloadB64(makeToolStep({
    callId: 'c2',
    name: 'run_command',
    args: { CommandLine: 'npm test', WaitMsBeforeAsync: 1000 },
    result: 'Tool is running as a background task with task id: ' + cid + '/task-2',
  }));
  const step3 = payloadB64(makePlannerStep({ think: 'Checking file while test runs' }));
  const step4 = payloadB64(makeToolStep({
    callId: 'c4',
    name: 'read_file',
    args: { Path: '/repo/app.js' },
    result: 'Showing lines 1-10 of 10\n1: ok',
  }));
  const step5 = payloadB64(makePlannerStep({ text: 'Waiting on background tests.' }));
  const step2Done = payloadB64(makeToolStep({
    callId: 'c2',
    name: 'run_command',
    args: { CommandLine: 'npm test', WaitMsBeforeAsync: 1000 },
    result: 'Command exited with code 0.\n\nCommand output:\nALL GREEN',
  }));

  const fakeAgy = path.join(tmp, 'agy');
  fs.writeFileSync(fakeAgy, `#!${process.execPath}
'use strict';
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(${JSON.stringify(dbPath)});
const ins = db.prepare('INSERT OR REPLACE INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)');
const b = s => Buffer.from(s, 'base64');
process.stdin.resume();
process.stdin.on('end', () => {
  console.log(JSON.stringify({ event: 'init', conversation_id: ${JSON.stringify(cid)} }));
  ins.run(0, 14, 3, b(${JSON.stringify(step0)}));
  ins.run(1, 15, 3, b(${JSON.stringify(step1)}));
  ins.run(2, 132, 2, b(${JSON.stringify(step2Run)}));
  console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', parameters: { CommandLine: 'npm test' } } } }));
  fs.writeFileSync(${JSON.stringify(path.join(tasksDir, 'task-2.log'))}, 'suite-1: ok\\n');
  setTimeout(() => {
    // Background step 2 and execute steps 3, 4, 5 in DB while holding stream-json!
    ins.run(2, 132, 2, b(${JSON.stringify(step2Bg)}));
    ins.run(3, 15, 3, b(${JSON.stringify(step3)}));
    ins.run(4, 132, 3, b(${JSON.stringify(step4)}));
    ins.run(5, 15, 3, b(${JSON.stringify(step5)}));
    fs.appendFileSync(${JSON.stringify(path.join(tasksDir, 'task-2.log'))}, 'suite-2: ok\\n');
  }, 120);
  const pollGate = setInterval(() => {
    if (!fs.existsSync(${JSON.stringify(gateFile)})) return;
    clearInterval(pollGate);
    ins.run(2, 132, 3, b(${JSON.stringify(step2Done)}));
    // Flush the buffered stream-json burst just like real agy 1.3.4
    console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'run_command', tool_info: { name: 'run_command', output: 'Command exited with code 0.\\n\\nCommand output:\\nALL GREEN' } } }));
    console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 4, state: 'ACTIVE', step_type: 'tool', tool_name: 'read_file' } }));
    console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 4, state: 'DONE', step_type: 'tool', tool_name: 'read_file', tool_info: { output: '10 lines' } } }));
    console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 5, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Waiting on background tests.' } }));
    console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 5, state: 'DONE', step_type: 'agent_response', text_delta: '\\n' } }));
    console.log(JSON.stringify({ event: 'result', result: { conversation_id: ${JSON.stringify(cid)}, status: 'SUCCESS', response: 'Waiting on background tests.' } }));
    db.close();
    process.exit(0);
  }, 30);
});
`, { mode: 0o755 });

  const events = [];
  let sawBeforeRelease = false;
  const checkRelease = () => {
    if (sawBeforeRelease) return;
    const hasBg = events.some(e => e.kind === 'tool_update' && e.callId === 'agy_s2' && e.phase === 'background');
    const hasLiveLog = events.some(e => e.kind === 'tool_update' && e.callId === 'agy_s2' && /suite-2: ok/.test(e.output || ''));
    const hasStep4Done = events.some(e => e.kind === 'tool_end' && e.callId === 'agy_s4');
    const hasStep5Text = events.filter(e => e.kind === 'text_delta').map(e => e.delta).join('').includes('Waiting on background tests.');
    if (hasBg && hasLiveLog && hasStep4Done && hasStep5Text) {
      sawBeforeRelease = true;
      fs.writeFileSync(gateFile, 'go');
    }
  };

  const turn = agy.runTurn({
    cwd: tmp,
    promptText: 'run suite',
    accessMode: 'full',
    env: {
      ...process.env,
      HOME: tmp,
      XDG_CACHE_HOME: path.join(tmp, 'cache'),
      CHATTERING_AGY: fakeAgy,
      CHATTERING_AGY_WIRE_FILTER: '0',
      CHATTERING_PORT: '',
      CHATTERING_TOKEN: '',
      CHATTERING_TOKEN_FILE: '',
    },
  }, ev => {
    events.push(ev);
    checkRelease();
  });

  // Safety timeout so a regression fails cleanly instead of hanging forever
  const guard = setTimeout(() => {
    if (!fs.existsSync(gateFile)) fs.writeFileSync(gateFile, 'timeout');
  }, 5000);
  let out;
  try {
    out = await turn.done;
  } finally {
    clearTimeout(guard);
  }

  assert.equal(sawBeforeRelease, true, 'background phase, live task log, step 4 completion, and step 5 text MUST arrive BEFORE stream-json unblocks');
  assert.equal(out.status, 'completed');
  assert.equal(events.filter(e => e.kind === 'tool_start' && e.callId === 'agy_s4').length, 1, 'step 4 tool_start emitted once');
  assert.equal(events.filter(e => e.kind === 'tool_end' && e.callId === 'agy_s4').length, 1, 'step 4 tool_end emitted once');
  assert.equal(events.filter(e => e.kind === 'tool_end' && e.callId === 'agy_s2').length, 1, 'step 2 tool_end emitted once');
  assert.equal(events.filter(e => e.kind === 'text_delta').map(e => e.delta).join(''), 'Waiting on background tests.');
});

test('Coordinator propagates tool_update phase=background and live-patch preserves it cleanly', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-coord-bg-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const nb = new MasterNotebook(path.join(tmp, 'nb.db'));
  t.after(() => nb.close());
  const bus = new EventBus(nb);

  const runStatuses = [];
  let capturedHandlers = null;
  const hands = {
    async listAgents() {
      return [{ id: 'agy', name: 'Antigravity', accounts: [{ id: 'default', models: [{ id: 'gemini-4-neon', label: 'Gemini Neon' }] }] }];
    },
    startRun(_req, handlers) {
      capturedHandlers = handlers;
      return { cancel() {} };
    },
  };

  const coord = new AgentCoordinator({
    notebook: nb,
    bus,
    hands,
    flushIntervalMs: 10,
    onRunStateChange: st => { if (st && st.statusText) runStatuses.push(st.statusText); },
  });
  const conv = nb.createConversation({ title: 'BG test', cwd: tmp });
  const sent = await coord.sendMessage(conv.id, {
    text: 'go',
    accessMode: 'full',
    targets: [{ agentId: 'agy', accountId: 'default', modelId: 'gemini-4-neon' }],
  });
  const nodeId = sent.assistantNodes[0].id;
  assert.ok(capturedHandlers);

  capturedHandlers.onEvent({ kind: 'tool_args_delta', callId: 'w1', name: 'run_command', args: { CommandLine: 'npm test' }, phase: 'ready' });
  capturedHandlers.onEvent({ kind: 'tool_start', callId: 'agy_s1', tempCallId: 'w1', name: 'run_command', args: { CommandLine: 'npm test' } });
  capturedHandlers.onEvent({ kind: 'tool_update', callId: 'agy_s1', output: 'suite-1: ok\n' });
  capturedHandlers.onEvent({ kind: 'tool_update', callId: 'agy_s1', phase: 'background' });
  capturedHandlers.onEvent({ kind: 'tool_args_delta', callId: 'w2', name: 'read_file', args: { Path: '/repo/a.js' }, phase: 'ready' });
  capturedHandlers.onEvent({ kind: 'tool_start', callId: 'agy_s2', tempCallId: 'w2', name: 'read_file', args: { Path: '/repo/a.js' } });
  capturedHandlers.onEvent({ kind: 'tool_end', callId: 'agy_s2', name: 'read_file', args: { Path: '/repo/a.js' }, output: 'ok', isError: false });

  const mid = (nb.getLiveNodesForConversation(conv.id) || []).find(n => n.id === nodeId) || nb.getNode(nodeId);
  assert.equal(mid.blocks[0].phase, 'background', 'tool_update transitions block to phase=background');
  assert.equal(mid.blocks[0].done, false);
  assert.ok(Number.isFinite(mid.blocks[0].backgroundedAt));
  assert.equal(mid.blocks[1].done, true);
  assert.equal(mid.blocks[1].phase, 'done');

  // Verify live-patch diff captures running -> background transition cleanly
  const m0 = mirrorLive({ text: '', blocks: [{ kind: 'tool', callId: 'agy_s1', phase: 'running', done: false }] });
  const d1 = diffLive(m0, { text: '', blocks: [{ kind: 'tool', callId: 'agy_s1', phase: 'background', done: false }] });
  assert.ok(d1.ops.some(op => op.p.join('.') === 'blocks.0.phase' && op.v === 'background'));

  capturedHandlers.onEvent({ kind: 'tool_end', callId: 'agy_s1', name: 'run_command', output: 'done', isError: false });
  capturedHandlers.onDone({ status: 'completed', text: 'Done.' });

  const doneNode = nb.getNode(nodeId);
  assert.equal(doneNode.status, 'completed');
  assert.equal(doneNode.blocks[0].done, true);
  assert.equal(doneNode.blocks[0].phase, 'done');
  assert.ok(runStatuses.includes('running run_command (background)'), 'sidebar status reflects still-running background command after foreground read_file ends');
});

test('UI rendering: live-strip and streaming-tool display background phase accurately', async () => {
  const ls = await import(pathToFileURL(path.join(__dirname, '../ui/live-strip.js')).href);

  // 1. live-strip summarizeRunningNode
  const T0 = Date.parse('2026-12-28T14:52:00Z');
  const now = T0 + 166_000;
  const bgBlock = {
    kind: 'tool',
    callId: 'agy_s243',
    name: 'run_command',
    phase: 'background',
    startedAt: T0 + 4000,
    args: { CommandLine: 'npm test' },
    output: '=== test/disk-ratchet.test.js: ok (6 passed, 4s)',
    done: false,
  };
  const doneRead = {
    kind: 'tool',
    callId: 'agy_s262',
    name: 'read_file',
    phase: 'done',
    args: { Path: '/repo/v2/ui/app.js' },
    output: 'Showing lines 2425-2510',
    done: true,
  };
  const waitText = { kind: 'text', text: 'Waiting for remaining tests to finish.' };
  const parkedNode = {
    id: 'n1',
    agentId: 'agy',
    status: 'running',
    createdAt: new Date(T0).toISOString(),
    updatedAt: new Date(now - 5000).toISOString(),
    blocks: [bgBlock, doneRead, waitText],
  };

  // Parked waiting on background task (model idle after sse_end)
  const parked = ls.summarizeRunningNode(parkedNode, now, new Map(), { phase: 'idle', lastDeltaAt: now - 5000, phaseSince: now - 5000 });
  assert.match(parked.summaryText, /⚙ run_command · in background · 2m42s — === test\/disk-ratchet\.test\.js: ok/);

  // Multiple background tasks
  const twoBg = ls.summarizeRunningNode({
    ...parkedNode,
    blocks: [bgBlock, { ...bgBlock, callId: 'agy_s245', startedAt: T0 + 20_000 }, doneRead, waitText],
  }, now, new Map(), { phase: 'idle', lastDeltaAt: now - 5000, phaseSince: now - 5000 });
  assert.match(twoBg.summaryText, /in background \(2\)/);

  // Foreground active tool takes precedence over background command
  const fgNode = {
    ...parkedNode,
    blocks: [bgBlock, { kind: 'tool', callId: 'agy_s254', name: 'read_file', phase: 'running', startedAt: now - 1000, args: { Path: '/repo/v2/ui/app.js' }, done: false }],
  };
  const fg = ls.summarizeRunningNode(fgNode, now, new Map(), { phase: 'streaming', lastDeltaAt: now - 200 });
  assert.match(fg.summaryText, /⚙ read_file · 1s/);
  assert.doesNotMatch(fg.summaryText, /in background/);

  // Active model request takes precedence over background command
  const reqNode = { ...parkedNode, blocks: [bgBlock, doneRead] };
  const req = ls.summarizeRunningNode(reqNode, now, new Map(), { phase: 'request', phaseSince: now - 3000, lastDeltaAt: now - 3000 });
  assert.match(req.summaryText, /waiting for the model · 3s/);

  // 2. streaming-tool.js status label for phase=background
  const hostChildren = [];
  const textStore = {};
  const makeEl = key => ({
    hidden: false,
    classList: { toggle() {} },
    querySelector(sel) { return els[sel] || makeEl(sel); },
    get children() { return hostChildren; },
    get lastElementChild() { return hostChildren[hostChildren.length - 1]; },
    appendChild(c) { hostChildren.push(c); },
    set textContent(v) { textStore[key] = v; },
    get textContent() { return textStore[key] || ''; },
  });
  const els = {
    '.ls-args': makeEl('ls-args'),
    '.st-title': makeEl('st-title'),
    '.st-limit': makeEl('st-limit'),
    '.st-parts': makeEl('st-parts'),
  };
  const host = {
    firstChild: true,
    classList: { toggle() {} },
    querySelector: sel => els[sel] || makeEl(sel),
  };
  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement: () => ({
      innerHTML: '',
      classList: { toggle() {} },
      querySelector: sel => makeEl(sel),
    }),
  };
  try {
    StreamingTool.render(
      host,
      { kind: 'tool', name: 'run_command', rawArgs: '{"CommandLine":"npm test"}', argsObj: { CommandLine: 'npm test' }, phase: 'background' },
      (el, txt) => { el.textContent = txt; },
      () => Promise.reject(new Error('no diff'))
    );
  } finally {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
  assert.equal(textStore['st-title'], 'Shell command · Running in background…');
});
