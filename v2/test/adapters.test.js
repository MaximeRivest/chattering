'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const agy = require('../hands/adapters/agy.js');
const claude = require('../hands/adapters/claude.js');
const codex = require('../hands/adapters/codex.js');
const pi = require('../hands/adapters/pi.js');
const muse = require('../hands/adapters/muse.js');

function makeFakeBin(dir, name, jsBody) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!${process.execPath}\n'use strict';\n${jsBody}\n`, { mode: 0o755 });
  return file;
}

test('Antigravity reads captured CLI envelopes, tool errors and usage without duplicating the final answer', () => {
  const events = [];
  const merger = agy.createAgyStreamMerger(e => events.push(e));
  const lines = fs.readFileSync(path.join(__dirname, '../../test/fixtures/guests/agy-look-only.jsonl'), 'utf8').trim().split('\n');
  let result;
  for (const line of lines) result = merger.feedStreamLine(line);
  const native = JSON.parse(lines.at(-1)).result;
  assert.equal(events.filter(e => e.kind === 'text_delta').map(e => e.delta).join(''), native.response.trimEnd());
  assert.equal(events.filter(e => e.kind === 'tool_start').length, 3);
  assert.equal(events.find(e => e.kind === 'tool_start').args.Path, '/mnt/scratch/guest-probe/ws/note.txt');
  const failure = events.find(e => e.kind === 'tool_end' && e.isError);
  assert.match(failure.output, /read-only file system/);
  assert.equal(result.conversationId, native.conversation_id);
  assert.deepEqual(result.usage, native.usage);
  assert.equal(result.error, null);

  const deniedLines = fs.readFileSync(path.join(__dirname, '../../test/fixtures/guests/agy-denied.jsonl'), 'utf8').trim().split('\n');
  const denied = agy.createAgyStreamMerger(() => {});
  for (const line of deniedLines) result = denied.feedStreamLine(line);
  assert.match(result.error, /approval.*RunCommand/);
});

test('Antigravity consumes real WAL snapshot shape and keeps lagging snapshots out of the timeline', () => {
  const events = [];
  const merger = agy.createAgyStreamMerger(e => events.push(e));
  merger.feedWalSnapshot({ steps: 2, step: { idx: 1, kind: 'model', think: 'Thinking' } });
  merger.feedStreamLine(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, state: 'DONE', text_delta: 'Hello' } }));
  merger.feedWalSnapshot({ steps: 2, step: { idx: 1, kind: 'model', think: 'Thinking more (stale)' } });
  merger.feedWalSnapshot({ steps: 3, step: { idx: 2, kind: 'tool', rawName: 'run_command', rawArgs: { CommandLine: 'pwd' }, tool: { name: 'bash' }, out: '/work' } });
  merger.feedStreamLine(JSON.stringify({ event: 'step_update', step_update: { step_index: 2, state: 'DONE', tool_name: 'run_command', tool_info: { output: '/work' } } }));
  merger.feedWalSnapshot({ steps: 3, step: null });
  assert.deepEqual(events.filter(e => e.kind === 'thinking_delta').map(e => e.delta), ['Thinking']);
  assert.equal(events.filter(e => e.kind === 'tool_start').length, 1);
  assert.equal(events.find(e => e.kind === 'tool_start').name, 'run_command');
  assert.equal(events.find(e => e.kind === 'tool_end').output, '/work');
});

test('Antigravity handles a final result without a trailing newline, including failure with exit code zero', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-agy-result-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const bin = makeFakeBin(tmp, 'agy', `
    process.stdin.resume();
    process.stdin.on('end', () => process.stdout.write(JSON.stringify({ event: 'result', result: {
      conversation_id: 'result-session', status: process.env.FIXTURE_FAIL ? 'ERROR' : 'SUCCESS',
      error: process.env.FIXTURE_FAIL ? {message: 'Service unavailable'} : undefined,
      response: process.env.FIXTURE_FAIL ? '' : 'Final answer', usage: {output_tokens: 3}
    }})));
  `);
  const req = { cwd: tmp, promptText: 'hi', accessMode: 'full', env: { ...process.env, CHATTERING_AGY: bin } };
  const out = await agy.runTurn(req, () => {}).done;
  assert.equal(out.text, 'Final answer');
  assert.equal(out.nativeSessionId, 'result-session');
  assert.deepEqual(out.usage, { output_tokens: 3 });
  await assert.rejects(agy.runTurn({ ...req, env: { ...req.env, FIXTURE_FAIL: '1' } }, () => {}).done, /Service unavailable/);
});

test('Antigravity high-water-mark merger blocks lagging WAL snapshots from emitting earlier steps out of order', () => {
  const events = [];
  const merger = agy.createAgyStreamMerger(e => events.push(e));

  merger.feedStreamLine(JSON.stringify({ event: 'init', conversation_id: 'c-123' }));
  // Step 5 streams text and finishes with trailing newline
  merger.feedStreamLine(JSON.stringify({ event: 'step_update', step_index: 5, step_type: 'PLANNER_RESPONSE', delta: 'Hello world', status: 'RUNNING' }));
  merger.feedStreamLine(JSON.stringify({ event: 'step_update', step_index: 5, step_type: 'PLANNER_RESPONSE', delta: '\n', status: 'DONE' }));
  // Step 6 starts a tool
  merger.feedStreamLine(JSON.stringify({ event: 'step_update', step_index: 6, tool_name: 'run_command', call_id: 'tc6', tool_args: { CommandLine: 'ls' }, status: 'RUNNING' }));
  // Parallel Step 7 starts another tool — must NOT close Step 6!
  merger.feedStreamLine(JSON.stringify({ event: 'step_update', step_index: 7, tool_name: 'read_file', call_id: 'tc7', tool_args: { Path: 'a.js' }, status: 'RUNNING' }));

  // NOW a lagging 2-second-old `.db-wal` snapshot for Step 5 arrives!
  merger.feedWalSnapshot({ idx: 5, thinking: 'Stale thinking from step 5 that must NOT appear after step 6!' });

  // Step 6 and Step 7 finish cleanly
  merger.feedStreamLine(JSON.stringify({ event: 'step_update', step_index: 6, tool_name: 'run_command', call_id: 'tc6', tool_output: 'file1.js', status: 'DONE' }));
  merger.feedStreamLine(JSON.stringify({ event: 'step_update', step_index: 7, tool_name: 'read_file', call_id: 'tc7', tool_output: 'contents', status: 'DONE' }));

  assert.equal(events.some(e => e.kind === 'thinking_delta'), false, 'stale WAL snapshot from closed step 5 must be ignored');
  const toolEnds = events.filter(e => e.kind === 'tool_end');
  assert.equal(toolEnds.length, 2, 'both parallel tools complete cleanly');
  assert.equal(toolEnds[0].output, 'file1.js');
  assert.equal(toolEnds[1].output, 'contents');

  // Verify model family grouping
  const grouped = agy.groupAgyModels([
    { id: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)' },
    { id: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)' },
    { id: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
  ]);
  assert.equal(grouped.length, 1);
  assert.equal(grouped[0].id, 'gemini-4-neon');
  assert.deepEqual(grouped[0].efforts, ['low', 'high', 'xhigh']);
  assert.equal(agy.resolveConcreteModel('gemini-4-neon', 'max', grouped).modelArg, 'gemini-4-neon-xhigh');
});

test('All 5 Adapters: subprocess protocol tests (Pi, Agy, Claude approvals, Codex approvals, Muse)', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-adapters-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. Fake Agy
  const fakeAgy = makeFakeBin(tmp, 'agy', `
    if (process.argv.includes('models')) { console.log('gemini-4-neon-high\\tGemini 4 Neon (High)'); process.exit(0); }
    process.stdin.resume();
    process.stdin.on('data', () => {
      console.log(JSON.stringify({ event: 'init', conversation_id: 'agy-fake-1' }));
      console.log(JSON.stringify({ event: 'step_update', step_index: 1, delta: 'Hi from Agy', status: 'RUNNING' }));
      console.log(JSON.stringify({ event: 'step_update', step_index: 1, delta: '\\n', status: 'DONE' }));
      console.log(JSON.stringify({ event: 'result', conversation_id: 'agy-fake-1' }));
      process.exit(0);
    });
  `);

  // 2. Fake Claude with real interactive can_use_tool approval!
  const fakeClaude = makeFakeBin(tmp, 'claude', `
    const rl = require('readline').createInterface({ input: process.stdin });
    rl.on('line', line => {
      const m = JSON.parse(line);
      if (m.type === 'control_request' && m.request.subtype === 'initialize') {
        console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } }));
        console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-fake-1' }));
      } else if (m.type === 'user') {
        console.log(JSON.stringify({ type: 'control_request', request_id: 'perm-1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'echo ok' } } }));
      } else if (m.type === 'control_response' && m.response.request_id === 'perm-1') {
        const allow = m.response.response.behavior === 'allow';
        console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: allow ? 'Approved Claude!' : 'Denied!' } } }));
        console.log(JSON.stringify({ type: 'result', subtype: 'success', session_id: 'claude-fake-1' }));
        process.exit(0);
      }
    });
  `);

  // 3. Fake Codex app-server with JSON-RPC approval!
  const fakeCodex = makeFakeBin(tmp, 'codex', `
    const rl = require('readline').createInterface({ input: process.stdin });
    rl.on('line', line => {
      const m = JSON.parse(line);
      if (m.method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { server: 'fake' } }));
      else if (m.method === 'thread/start') console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { thread: { id: 'codex-thr-1' } } }));
      else if (m.method === 'thread/inject_items') console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { ok: true } }));
      else if (m.method === 'turn/start') {
        console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { turn: { id: 'turn-1' } } }));
        console.log(JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'item/commandExecution/requestApproval', params: { command: 'git status' } }));
      } else if (m.id === 99 && m.result) {
        console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'i1', delta: 'Codex ' + m.result.decision } }));
        console.log(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: 'turn-1', status: 'completed' } } }));
      }
    });
  `);

  // 4. Fake Pi --mode rpc
  const fakePi = makeFakeBin(tmp, 'pi', `
    const rl = require('readline').createInterface({ input: process.stdin });
    rl.on('line', line => {
      const m = JSON.parse(line);
      if (m.type === 'prompt') {
        console.log(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Hello from Pi RPC' } }));
        console.log(JSON.stringify({ type: 'agent_settled' }));
        process.exit(0);
      }
    });
  `);

  // 5. Fake Muse exec --json
  const fakeMuse = makeFakeBin(tmp, 'muse', `
    console.log(JSON.stringify({ type: 'run.output.delta', session_id: 'muse-1', payload: { delta: 'Hello from Muse' } }));
    console.log(JSON.stringify({ type: 'run.terminal.completed', session_id: 'muse-1', payload: {} }));
    process.exit(0);
  `);

  const baseEnv = {
    ...process.env,
    CHATTERING_V2_DATA_DIR: path.join(tmp, 'data'),
    CHATTERING_AGY: fakeAgy,
    CHATTERING_CLAUDE: fakeClaude,
    CHATTERING_CODEX: fakeCodex,
    CHATTERING_PI: fakePi,
    CHATTERING_MUSE: fakeMuse,
  };

  // Run Agy
  const agyOut = await agy.runTurn({ cwd: tmp, promptText: 'hi', accessMode: 'full', env: baseEnv }, () => {}).done;
  assert.equal(agyOut.text, 'Hi from Agy');
  assert.equal(agyOut.nativeSessionId, 'agy-fake-1');

  // Run Claude with real clickable approval flow
  const claudeRun = claude.runTurn({ cwd: tmp, promptText: 'run bash', accessMode: 'ask', env: baseEnv }, ev => {
    if (ev.kind === 'approval_request') claudeRun.respondApproval(ev.nativeRequestId, 'allow_once');
  });
  const claudeOut = await claudeRun.done;
  assert.equal(claudeOut.text, 'Approved Claude!');
  assert.equal(claudeOut.nativeSessionId, 'claude-fake-1');

  // Run Codex with real JSON-RPC approval flow
  const codexRun = codex.runTurn({ cwd: tmp, promptText: 'check git', accessMode: 'ask', env: baseEnv }, ev => {
    if (ev.kind === 'approval_request') codexRun.respondApproval(ev.nativeRequestId, 'accept');
  });
  const codexOut = await codexRun.done;
  assert.equal(codexOut.text, 'Codex accept');
  assert.equal(codexOut.nativeSessionId, 'codex-thr-1');

  // Run Pi RPC
  const piOut = await pi.runTurn({ cwd: tmp, promptText: 'hi pi', accessMode: 'full', env: baseEnv }, () => {}).done;
  assert.equal(piOut.text, 'Hello from Pi RPC');

  // Run Muse
  const museOut = await muse.runTurn({ cwd: tmp, promptText: 'hi muse', accessMode: 'full', env: baseEnv }, () => {}).done;
  assert.equal(museOut.text, 'Hello from Muse');
});
