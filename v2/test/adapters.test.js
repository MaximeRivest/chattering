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
  assert.equal(out.usage && out.usage.output, 3);
  await assert.rejects(agy.runTurn({ ...req, env: { ...req.env, FIXTURE_FAIL: '1' } }, () => {}).done, /Service unavailable/);
});

test('Antigravity invoke_subagent stays running after async launch and extracts conversationId', () => {
  const events = [];
  const merger = agy.createAgyStreamMerger(ev => events.push(ev));
  merger.feedStreamLine(JSON.stringify({
    event: 'step_update',
    step_index: 10,
    state: 'RUNNING',
    tool_name: 'invoke_subagent',
    call_id: 'agy_s10',
    tool_args: { Role: 'PR Loop Maintainer', TypeName: 'self', Model: 'flash', Prompt: 'Watch PR #2899' },
  }));
  merger.feedStreamLine(JSON.stringify({
    event: 'step_update',
    step_index: 10,
    state: 'DONE',
    tool_name: 'invoke_subagent',
    call_id: 'agy_s10',
    tool_output: 'Created the following subagent:\n{"conversationId":"3373bc87-46a8-46a0-b48c-b656e70ca4e3"}',
  }));
  const subEvents = events.filter(e => e.kind === 'subagent_event');
  assert.equal(subEvents.length, 2);
  assert.equal(subEvents[1].status, 'running', 'async invoke_subagent launch must stay running, never premature completed');
  assert.equal(subEvents[1].sessionId, '3373bc87-46a8-46a0-b48c-b656e70ca4e3');
  assert.equal(subEvents[1].model, 'flash');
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
  assert.equal(agy.resolveConcreteModel('gemini-4-neon', 'max', grouped).effortArg, 'xhigh');

  // Cold-cache fallback must never emit unsupported `--effort max`
  assert.deepEqual(agy.resolveConcreteModel('gemini-4-neon', 'max', []), {
    modelArg: 'gemini-4-neon',
    effortArg: 'xhigh',
  });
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
        // Extensions' fire-and-forget status updates: never cards.
        for (const method of ['setStatus', 'setWidget', 'notify', 'setTitle', 'set_editor_text']) {
          console.log(JSON.stringify({ type: 'extension_ui_request', id: 'ui-' + method, method, statusKey: 'k', statusText: 'x' }));
        }
        console.log(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Hello from Pi RPC' } }));
        console.log(JSON.stringify({ type: 'agent_settled' }));
        process.exit(0);
      }
    });
  `);

  // 5. Fake Muse serve (MSP v1 over stdio) with approval + userInput + fork!
  const fakeMuse = makeFakeBin(tmp, 'muse', `
    if (process.argv.includes('--version')) { console.log('muse 1.4.6'); process.exit(0); }
    const rl = require('readline').createInterface({ input: process.stdin });
    let activeSid = 'muse-msp-1';
    rl.on('line', line => {
      if (!line.trim()) return;
      const m = JSON.parse(line);
      if (m.method === 'initialize') {
        console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { grantedCapabilities: ['sessionMcp'], serverInfo: { name: 'muse', version: '1.4.6' } } }));
      } else if (m.method === 'model/list') {
        console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { models: [{ modelId: 'muse-wonder-1.0', displayLabel: 'Muse Wonder 1.0', isDefault: true, variants: ['low', 'medium', 'high', 'xhigh'] }], profileId: null, providerId: 'meta', source: 'live' } }));
      } else if (m.method === 'usage/read') {
        console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { usage: { observedAtMs: Date.now(), tier: 'pro', window: { resetsAtMs: Date.now() + 3600000, usedPercent: 18, windowDurationMins: 300 }, weekly: { resetsAtMs: Date.now() + 86400000, usedPercent: 9 } } } }));
      } else if (m.method === 'session/start') {
        activeSid = 'muse-msp-1';
        console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { session: { sessionId: activeSid, path: '' }, viewCursor: 'v:1' } }));
      } else if (m.method === 'session/fork') {
        activeSid = 'muse-forked-from-' + (m.params.cutPoint ? m.params.cutPoint.lastTurnId : 'tip');
        console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { history: { mode: 'none' }, pendingRequests: [], session: { sessionId: activeSid, path: '' }, viewCursor: 'v:2' } }));
      } else if (m.method === 'session/setApprovalMode' || m.method === 'session/setModel') {
        console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { status: 'accepted' } }));
      } else if (m.method === 'turn/start') {
        const tid = 'mturn-1';
        console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { commandId: m.params.commandId, disposition: 'started', startedNewTurn: true, status: 'accepted', turnId: tid } }));
        if (m.params.input.some(p => p.text && p.text.includes('ask-muse'))) {
          console.log(JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'approval/request', params: {
            approvalId: 'mapr-1', sessionId: activeSid, turnId: tid, itemId: 'it1', toolCallId: 'tc1', toolName: 'bash',
            rawArgs: '{"command":"cargo check"}', subject: { kind: 'shell', command: 'rcargo check' },
            currentRequirementId: { approvalId: 'mapr-1', sourceIndex: 0 },
            availableChoices: [
              { choiceId: 'allow_once', label: 'Allow once', decision: 'approved', scope: 'once' },
              { choiceId: 'deny', label: 'Deny', decision: 'denied', scope: 'once' },
            ],
            viewCursor: 'v:3',
          }}));
        } else {
          console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/delta', params: { sessionId: activeSid, itemId: 'r1', field: 'summary.0', delta: 'Muse reasoning', viewCursor: 'v:3' } }));
          console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/started', params: { sessionId: activeSid, item: { itemId: 'sub1', kind: 'subagent', role: 'Researcher', objective: 'Check schema', revision: 1, status: 'inProgress' }, viewCursor: 'v:3.5' } }));
          console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/completed', params: { sessionId: activeSid, item: { itemId: 'sub1', kind: 'subagent', role: 'Researcher', result: { summary: 'Schema verified' }, revision: 2, status: 'completed' }, sourceRange: {}, viewCursor: 'v:3.6' } }));
          console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/delta', params: { sessionId: activeSid, itemId: 'm1', field: 'text', delta: 'Hello from Muse', viewCursor: 'v:4' } }));
          console.log(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { sessionId: activeSid, turnId: tid, terminal: 'completed', sourceRange: {}, viewCursor: 'v:5' } }));
        }
      } else if (m.method === 'approval/decide') {
        console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { approvalId: m.params.approvalId, commandId: m.params.commandId, status: 'accepted', terminal: true } }));
        console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/delta', params: { sessionId: activeSid, itemId: 'm2', field: 'text', delta: 'Muse decided ' + m.params.choiceId, viewCursor: 'v:6' } }));
        console.log(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { sessionId: activeSid, turnId: 'mturn-1', terminal: 'completed', sourceRange: {}, viewCursor: 'v:7' } }));
      }
    });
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
  const piEvents = [];
  const piOut = await pi.runTurn({ cwd: tmp, promptText: 'hi pi', accessMode: 'full', env: baseEnv }, ev => piEvents.push(ev)).done;
  assert.equal(piOut.text, 'Hello from Pi RPC');
  assert.equal(piEvents.filter(e => e.kind === 'approval_request').length, 0, 'status updates must not become cards');

  // Run Muse MSP (streaming + thinking + subagent + nativeTurnId)
  const museEvents = [];
  const museOut = await muse.runTurn({ cwd: tmp, promptText: 'hi muse', accessMode: 'full', env: baseEnv }, ev => museEvents.push(ev)).done;
  assert.equal(museOut.text, 'Hello from Muse');
  assert.equal(museOut.nativeSessionId, 'muse-msp-1');
  assert.equal(museOut.nativeTurnId, 'mturn-1');
  assert.ok(museEvents.some(e => e.kind === 'thinking_delta' && e.delta.includes('Muse reasoning')));
  assert.ok(museEvents.some(e => e.kind === 'subagent_event' && e.status === 'completed' && e.summary === 'Schema verified'));

  // Run Muse MSP clickable approval (`ask` mode) + native `session/fork` (`cutPoint`)
  const museAskRun = muse.runTurn({
    cwd: tmp,
    promptText: 'ask-muse please',
    accessMode: 'ask',
    forkFrom: { nativeSessionId: 'muse-msp-1', nativeTurnId: 'mturn-1' },
    env: baseEnv,
  }, ev => {
    if (ev.kind === 'approval_request') museAskRun.respondApproval(ev.nativeRequestId, 'allow_once');
  });
  const museAskOut = await museAskRun.done;
  assert.equal(museAskOut.text, 'Muse decided allow_once');
  assert.equal(museAskOut.nativeSessionId, 'muse-forked-from-mturn-1');

  // Verify Muse live quota & capabilities discovery
  const museDesc = (await muse.discover({ cwd: tmp, env: baseEnv, refresh: true }))[0];
  assert.equal(museDesc.capabilities.ask.state, 'supported');
  assert.equal(museDesc.capabilities.nativeFork.state, 'supported');
  assert.match(museDesc.quota.label, /18% of 5h/);
});

test('Universal Ask me first, structured questions, nativeFork, and subagents across Agy, Pi, Claude, and Codex', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-parity-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const fakeHome = path.join(tmp, 'home');
  fs.mkdirSync(fakeHome, { recursive: true });

  // 1. Antigravity: verify private bwrap hooks.json + Unix socket `agy-ask-hook.js` for BOTH permission & `ask_question`,
  //    while leaving the user's real `~/.gemini/config/hooks.json` completely untouched!
  const fakeAgyAsk = makeFakeBin(tmp, 'agy', `
    const fs = require('fs');
    const path = require('path');
    const { spawnSync } = require('child_process');
    process.stdin.resume();
    process.stdin.on('end', () => {
      const cfgPath = path.join(process.env.HOME, '.gemini', 'config', 'hooks.json');
      const hooks = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      const cmd = hooks['chattering-ask'].PreToolUse[0].hooks[0].command;

      // Call 1: mutating run_command -> awaits user Allow click
      const r1 = spawnSync('sh', ['-c', cmd], {
        input: JSON.stringify({ conversationId: '11111111-2222-3333-4444-555555555555', stepIdx: 1, toolCall: { name: 'run_command', args: { CommandLine: 'echo safe' } } }),
        encoding: 'utf8',
      });
      const d1 = JSON.parse(r1.stdout.trim());

      // Call 2: structured ask_question -> awaits user custom write-in answer
      const r2 = spawnSync('sh', ['-c', cmd], {
        input: JSON.stringify({ conversationId: '11111111-2222-3333-4444-555555555555', stepIdx: 2, toolCall: { name: 'ask_question', args: { questions: [{ question: 'Which port?', options: ['3000', '8080'] }] } } }),
        encoding: 'utf8',
      });
      const d2 = JSON.parse(r2.stdout.trim());

      console.log(JSON.stringify({ event: 'init', conversation_id: '11111111-2222-3333-4444-555555555555' }));
      console.log(JSON.stringify({ event: 'result', result: { conversation_id: '11111111-2222-3333-4444-555555555555', status: 'SUCCESS', response: d1.decision + ' | ' + d2.reason } }));
    });
  `);

  const envAgy = { ...process.env, HOME: fakeHome, XDG_CACHE_HOME: path.join(fakeHome, '.cache'), CHATTERING_AGY: fakeAgyAsk };
  const agyRun = agy.runTurn({ cwd: tmp, promptText: 'deploy app', accessMode: 'ask', env: envAgy }, ev => {
    if (ev.kind === 'approval_request' && ev.approvalKind === 'permission') {
      agyRun.respondApproval(ev.nativeRequestId, 'allow_once');
    } else if (ev.kind === 'approval_request' && ev.approvalKind === 'question') {
      agyRun.respondApproval(ev.nativeRequestId, '__custom__', { freeText: '7550' });
    }
  });
  const agyRes = await agyRun.done;
  assert.match(agyRes.text, /^allow \| .*7550/);
  assert.equal(fs.existsSync(path.join(fakeHome, '.gemini', 'config', 'hooks.json')), false, 'real ~/.gemini/config/hooks.json must NEVER be created or mutated by Ask mode!');

  // 2. Pi: turn-exact `forkPiSessionFile` (slices at Turn 1, never leaking Turn 2) + Ask extension UI cards
  const srcPiPath = path.join(tmp, 'pi-orig.jsonl');
  const piLines = [
    { type: 'session', version: 3, id: 'pi-orig', timestamp: '2026-11-24T00:00:00Z', cwd: tmp },
    { type: 'message', id: 'e1', parentId: null, message: { role: 'user', content: [{ type: 'text', text: 'Turn 1 user' }] } },
    { type: 'message', id: 'e2', parentId: 'e1', message: { role: 'assistant', content: [{ type: 'text', text: 'Turn 1 reply' }] } },
    { type: 'message', id: 'e3', parentId: 'e2', message: { role: 'user', content: [{ type: 'text', text: 'Turn 2 user SECRET' }] } },
    { type: 'message', id: 'e4', parentId: 'e3', message: { role: 'assistant', content: [{ type: 'text', text: 'Turn 2 reply SECRET' }] } },
  ];
  fs.writeFileSync(srcPiPath, piLines.map(l => JSON.stringify(l)).join('\n') + '\n');
  const forkedPiPath = path.join(tmp, 'pi-forked.jsonl');
  assert.equal(pi.forkPiSessionFile({ nativeSessionId: 'pi-orig', nativeSessionPath: srcPiPath, nativeEntryId: 'e2' }, forkedPiPath, 'pi-new', tmp), true);
  const forkedPiText = fs.readFileSync(forkedPiPath, 'utf8');
  assert.match(forkedPiText, /Turn 1 reply/);
  assert.doesNotMatch(forkedPiText, /SECRET/, 'Turn 2 must never leak into forked Pi session');

  // 3. Claude Code: turn-exact `forkClaudeSessionFile` + inline `parent_tool_use_id` subagent events (isolated from parent finalText)
  const srcClaudePath = path.join(tmp, 'claude-orig.jsonl');
  fs.writeFileSync(srcClaudePath, [
    JSON.stringify({ sessionId: 'c-1', type: 'user', message: { content: 'Turn 1' } }),
    JSON.stringify({ sessionId: 'c-1', type: 'assistant', message: { content: [{ type: 'text', text: 'Turn 1 ans' }] } }),
    JSON.stringify({ sessionId: 'c-1', type: 'user', message: { content: 'Turn 2 LEAK' } }),
  ].join('\n') + '\n');
  const forkedClaudePath = path.join(tmp, 'claude-fork.jsonl');
  assert.equal(claude.forkClaudeSessionFile({ nativeSessionPath: srcClaudePath, nativeLineCount: 2 }, forkedClaudePath, 'c-2'), true);
  const forkedClaudeText = fs.readFileSync(forkedClaudePath, 'utf8');
  assert.match(forkedClaudeText, /"sessionId":"c-2"/);
  assert.doesNotMatch(forkedClaudeText, /LEAK/);

  const fakeClaudeSub = makeFakeBin(tmp, 'claude-sub', `
    const rl = require('readline').createInterface({ input: process.stdin });
    rl.on('line', line => {
      const m = JSON.parse(line);
      if (m.type === 'control_request') {
        console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } }));
      } else if (m.type === 'user') {
        console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'task_1', name: 'Task' } } }));
        console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"description":"Audit files","subagent_type":"Explore"}' } } }));
        console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } }));
        // Child subagent stream events carrying parent_tool_use_id
        console.log(JSON.stringify({ type: 'stream_event', parent_tool_use_id: 'task_1', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'CHILD_INTERNAL_TEXT' } } }));
        console.log(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'task_1', content: 'Found 3 files' }] } }));
        console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Parent final answer' } } }));
        console.log(JSON.stringify({ type: 'result', subtype: 'success', session_id: 'c-sub-1' }));
        process.exit(0);
      }
    });
  `);
  const claudeSubEvents = [];
  const claudeSubOut = await claude.runTurn({ cwd: tmp, promptText: 'explore', accessMode: 'full', env: { ...process.env, HOME: fakeHome, CHATTERING_CLAUDE: fakeClaudeSub } }, ev => claudeSubEvents.push(ev)).done;
  assert.equal(claudeSubOut.text, 'Parent final answer', 'subagent text must never pollute parent finalText');
  assert.ok(claudeSubEvents.some(e => e.kind === 'subagent_event' && e.parentCallId === 'task_1' && e.textDelta === 'CHILD_INTERNAL_TEXT'));
  assert.ok(claudeSubEvents.some(e => e.kind === 'subagent_event' && e.parentCallId === 'task_1' && e.status === 'completed'));

  // 4. Codex: `thread/fork` with `lastTurnId` + `~/.codex-accounts` discovery + write-in `requestUserInput`
  fs.mkdirSync(path.join(fakeHome, '.codex-accounts', 'work'), { recursive: true });
  const fakeCodexFork = makeFakeBin(tmp, 'codex-fork', `
    if (process.argv.includes('--version')) { console.log('codex 0.99'); process.exit(0); }
    const rl = require('readline').createInterface({ input: process.stdin });
    let forkedCut = null;
    rl.on('line', line => {
      const m = JSON.parse(line);
      if (m.method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} }));
      else if (m.method === 'model/list') console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { data: [{ id: 'gpt-5.4', displayName: 'GPT-5.4' }] } }));
      else if (m.method === 'account/rateLimits/read') console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} }));
      else if (m.method === 'thread/fork') {
        forkedCut = m.params.lastTurnId;
        console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { thread: { id: 'codex-fork-' + forkedCut } } }));
      } else if (m.method === 'turn/start') {
        console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { turn: { id: 'cturn-2' } } }));
        console.log(JSON.stringify({ jsonrpc: '2.0', id: 55, method: 'item/tool/requestUserInput', params: { questions: [{ id: 'q1', question: 'Database?', options: [{ label: 'sqlite' }] }] } }));
      } else if (m.id === 55 && m.result) {
        const ans = m.result.answers.q1.answers[0];
        console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'i1', delta: 'Forked@' + forkedCut + ':' + ans } }));
        console.log(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: 'cturn-2', status: 'completed' } } }));
      }
    });
  `);
  const envCodex = { ...process.env, HOME: fakeHome, CHATTERING_CODEX: fakeCodexFork };
  const codexDescs = await codex.discover({ cwd: tmp, env: envCodex, refresh: true });
  assert.deepEqual(codexDescs.map(d => d.account), ['default', 'work'], 'discovers default + ~/.codex-accounts/work');
  const cxRun = codex.runTurn({
    cwd: tmp,
    accountId: 'work',
    promptText: 'branch',
    accessMode: 'ask',
    forkFrom: { nativeSessionId: 'thr-orig', nativeTurnId: 'cturn-1' },
    env: envCodex,
  }, ev => {
    if (ev.kind === 'approval_request') cxRun.respondApproval(ev.nativeRequestId, '__custom__', { freeText: 'postgres-17' });
  });
  const cxOut = await cxRun.done;
  assert.equal(cxOut.text, 'Forked@cturn-1:postgres-17');
  assert.equal(cxOut.nativeSessionId, 'codex-fork-cturn-1');
  assert.equal(cxOut.nativeTurnId, 'cturn-2');

  // 5. Verify Pi `extensions/ask-mode.ts` loads cleanly through Pi's real jiti extension loader
  const askExtPath = path.join(__dirname, '../../extensions/ask-mode.ts');
  const prevPiAsk = process.env.CHATTERING_PI_ASK;
  process.env.CHATTERING_PI_ASK = '1';
  try {
    const { pathToFileURL } = require('node:url');
    const piPkg = require('../../test/helpers/pi-package.js').piPackageForTests();
    const loaderPath = piPkg ? path.join(piPkg, 'dist/core/extensions/loader.js') : null;
    let toolCallHandler = null;
    if (loaderPath && fs.existsSync(loaderPath)) {
      const { loadExtensions } = await import(pathToFileURL(loaderPath).href);
      const loaded = await loadExtensions([askExtPath], tmp);
      assert.deepEqual(loaded.errors, []);
      toolCallHandler = loaded.extensions[0].handlers.get('tool_call')[0];
    } else {
      const mod = await import(askExtPath);
      (mod.default || mod)({ on(ev, fn) { if (ev === 'tool_call') toolCallHandler = fn; } });
    }
    assert.equal(typeof toolCallHandler, 'function');

    // Read-only tool passes without prompting
    let prompted = 0;
    const roRes = await toolCallHandler({ toolName: 'read', input: { path: 'README.md' } }, {
      ui: { select: async () => { prompted++; return 'Allow once'; } },
    });
    assert.equal(roRes, undefined);
    assert.equal(prompted, 0);

    // Mutating `bash` tool prompts -> "Allow bash this session" remembers for subsequent calls
    const allowRes = await toolCallHandler({ toolName: 'bash', input: { command: 'rcargo test' } }, {
      ui: { select: async () => { prompted++; return 'Allow bash this session'; } },
    });
    assert.equal(allowRes, undefined);
    assert.equal(prompted, 1);

    const secondBash = await toolCallHandler({ toolName: 'bash', input: { command: 'rcargo check' } }, {
      ui: { select: async () => { prompted++; return 'Deny'; } },
    });
    assert.equal(secondBash, undefined);
    assert.equal(prompted, 1, 'session-allowed tool does not prompt again');

    // Mutating `write` denied -> blocks cleanly with reason
    const denyRes = await toolCallHandler({ toolName: 'write', input: { path: 'x.txt' } }, {
      ui: { select: async () => 'Deny' },
    });
    assert.equal(denyRes.block, true);
    assert.match(denyRes.reason, /denied write/i);
  } finally {
    if (prevPiAsk === undefined) delete process.env.CHATTERING_PI_ASK;
    else process.env.CHATTERING_PI_ASK = prevPiAsk;
  }
});

test('Real Muse binary MSP integration (echo provider): durable start, warm resume, and turn-exact session/fork', async t => {
  const { findBin } = require('../hands/sandbox.js');
  const realMuse = findBin('muse', process.env, ['/run/current-system/sw/bin/muse']);
  if (!realMuse) return t.skip('real muse binary not installed');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-real-muse-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // Thin wrapper forwarding `muse serve` to the real binary with `--provider echo` (offline, instant, deterministic!)
  const echoMuse = makeFakeBin(tmp, 'muse-echo', `
    const { spawn } = require('child_process');
    const args = process.argv.slice(2);
    const fullArgs = args[0] === 'serve' ? ['serve', '--provider', 'echo', ...args.slice(1)] : args;
    const c = spawn(${JSON.stringify(realMuse)}, fullArgs, { stdio: 'inherit', env: process.env });
    c.on('exit', code => process.exit(code || 0));
  `);

  const envMuse = {
    ...process.env,
    HOME: tmp,
    XDG_DATA_HOME: path.join(tmp, 'data'),
    XDG_STATE_HOME: path.join(tmp, 'state'),
    XDG_CACHE_HOME: path.join(tmp, 'cache'),
    XDG_CONFIG_HOME: path.join(tmp, 'config'),
    CHATTERING_MUSE: echoMuse,
  };

  // Turn 1: fresh durable MSP session (also verifies `sessionMcp` injected `chatteringToolNote`!)
  const t1 = await muse.runTurn({ cwd: tmp, promptText: 'first real msp turn', accessMode: 'full', env: envMuse }, () => {}).done;
  assert.match(t1.text, /echo:[\s\S]*first real msp turn/);
  assert.ok(t1.nativeSessionId && t1.nativeTurnId && t1.nativeSessionPath);
  assert.equal(fs.existsSync(t1.nativeSessionPath), true);

  // Turn 2: warm `session/resume` on same session (no duplicate tool note!)
  const t2 = await muse.runTurn({
    cwd: tmp,
    promptText: 'second resumed turn',
    accessMode: 'full',
    nativeSessionId: t1.nativeSessionId,
    nativeSessionPath: t1.nativeSessionPath,
    env: envMuse,
  }, () => {}).done;
  assert.equal(t2.nativeSessionId, t1.nativeSessionId);
  assert.match(t2.text, /echo:[\s\S]*second resumed turn/);

  // Branch from Turn 1 via real `session/fork` (`cutPoint: { lastTurnId: t1.nativeTurnId }`)!
  const tFork = await muse.runTurn({
    cwd: tmp,
    promptText: 'branched from turn 1',
    accessMode: 'full',
    forkFrom: { nativeSessionId: t1.nativeSessionId, nativeSessionPath: t1.nativeSessionPath, nativeTurnId: t1.nativeTurnId },
    env: envMuse,
  }, () => {}).done;
  assert.notEqual(tFork.nativeSessionId, t1.nativeSessionId, 'fork mints a distinct durable Muse session');
  assert.match(tFork.text, /echo:[\s\S]*branched from turn 1/);
  assert.equal(fs.existsSync(tFork.nativeSessionPath), true);
});

test('Agy hydrateAgyToolEvent recovers full untruncated show widget HTML from native SQLite DB', () => {
  const { DatabaseSync } = require('node:sqlite');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-agy-widget-'));
  try {
    const dbFile = path.join(tmp, 'conv.db');
    const db = new DatabaseSync(dbFile);
    db.exec('create table steps (idx integer primary key, step_type integer, status integer, step_payload blob)');
    const encVarint = n => { const out = []; let v = BigInt(n); do { let b = Number(v & 0x7fn); v >>= 7n; if (v) b |= 0x80; out.push(b); } while (v); return Buffer.from(out); };
    const encField = (num, buf) => Buffer.concat([encVarint((num << 3) | 2), encVarint(buf.length), buf]);
    const encStr = (num, s) => encField(num, Buffer.from(String(s), 'utf8'));
    const fullHtml = '<!doctype html><html><head><style>' + '/* padding */\n'.repeat(60) + '</style></head><body><h1>Full Widget</h1></body></html>';
    const rawCallArgs = JSON.stringify({ ServerName: 'chattering', ToolName: 'show', Arguments: { title: 'Tracker Comparison', html: fullHtml } });
    const callBuf = Buffer.concat([encStr(1, 'call_999'), encStr(2, 'call_mcp_tool'), encStr(3, rawCallArgs)]);
    const mdBuf = encField(4, callBuf);
    const stepPayload = encField(5, mdBuf);
    db.prepare('insert into steps (idx, step_type, status, step_payload) values (?, ?, ?, ?)').run(7, 25, 3, stepPayload);
    db.close();

    const truncatedHtml = fullHtml.slice(0, 512) + '…';
    const ev = {
      kind: 'tool_end',
      callId: 'agy_s7',
      name: 'call_mcp_tool',
      args: { ServerName: 'chattering', ToolName: 'show', Arguments: { title: 'Tracker Comparison', html: truncatedHtml } },
      output: 'shown',
      isError: false,
    };
    const hydrated = agy.hydrateAgyToolEvent(ev, dbFile);
    assert.equal(hydrated.args.ServerName, 'chattering');
    assert.equal(hydrated.args.ToolName, 'show');
    assert.equal(hydrated.args.Arguments.title, 'Tracker Comparison');
    assert.equal(hydrated.args.Arguments.html, fullHtml);
    assert.ok(hydrated.args.Arguments.html.length > 800);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Agy hydrateAgyToolEvent recovers exact diff + diffStats for write_file and edit_file without bloating args', () => {
  const { DatabaseSync } = require('node:sqlite');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-agy-filediff-'));
  try {
    const dbFile = path.join(tmp, 'conv.db');
    const db = new DatabaseSync(dbFile);
    db.exec('create table steps (idx integer primary key, step_type integer, status integer, step_payload blob)');
    const encVarint = n => { const out = []; let v = BigInt(n); do { let b = Number(v & 0x7fn); v >>= 7n; if (v) b |= 0x80; out.push(b); } while (v); return Buffer.from(out); };
    const encField = (num, buf) => Buffer.concat([encVarint((num << 3) | 2), encVarint(buf.length), buf]);
    const encStr = (num, s) => encField(num, Buffer.from(String(s), 'utf8'));
    const putStep = (idx, callId, toolName, argsObj, resultText) => {
      const callBuf = Buffer.concat([encStr(1, callId), encStr(2, toolName), encStr(3, JSON.stringify(argsObj))]);
      const mdBuf = encField(4, callBuf);
      const resBuf = encField(2, encStr(1, resultText));
      const stepPayload = Buffer.concat([encField(5, mdBuf), encField(140, resBuf)]);
      db.prepare('insert into steps (idx, step_type, status, step_payload) values (?, ?, ?, ?)').run(idx, 132, 3, stepPayload);
    };

    const bigContent = Array.from({ length: 250 }, (_, i) => `line_${i + 1} = ${i}`).join('\n') + '\n';
    putStep(22, 'call_w1', 'write_file', { Path: '/tmp/work/big.py', Overwrite: true, Content: bigContent }, 'Created file.');
    putStep(25, 'call_e1', 'edit_file', {
      Path: '/tmp/work/big.py',
      Target: 'line_1 = 0',
      Replacement: 'line_1 = 99',
    }, 'Made 2 replacements in /tmp/work/big.py starting at line 1 (+2/-2 lines).');
    db.close();

    // Stream-json only sent { Path } and empty output.
    const wHydrated = agy.hydrateAgyToolEvent({
      kind: 'tool_end',
      callId: 'agy_s22',
      name: 'write_file',
      args: { Path: '/tmp/work/big.py' },
      output: '',
      isError: false,
    }, dbFile);
    assert.deepEqual(wHydrated.diffStats, { add: 250, del: 0 });
    assert.equal(wHydrated.args.Path, '/tmp/work/big.py');
    assert.equal(wHydrated.args.Overwrite, true);
    assert.equal(wHydrated.args.Content, undefined, 'must not copy full file Content into blocks_json');
    assert.equal(wHydrated.output, 'Created file.');
    assert.ok(wHydrated.diff.startsWith('+line_1 = 0\n+line_2 = 1'));
    assert.equal(wHydrated.diff.split('\n').length, 120, 'diff preview is capped while diffStats stays exact');

    const eHydrated = agy.hydrateAgyToolEvent({
      kind: 'tool_end',
      callId: 'agy_s25',
      name: 'edit_file',
      args: { Path: '/tmp/work/big.py' },
      output: '',
      isError: false,
    }, dbFile);
    assert.deepEqual(eHydrated.diffStats, { add: 2, del: 2 });
    assert.equal(eHydrated.diff, '-line_1 = 0\n+line_1 = 99');
    assert.match(eHydrated.output, /Made 2 replacements/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('timeline computeStepFileChanges handles agy overwrites, pi multi-edits, codex apply_patch, and unknown counts', async () => {
  const { computeStepFileChanges } = await import('../ui/timeline.js');
  const items = [
    // Agy write_file followed by Overwrite write_file + edit_file on same path
    { block: { kind: 'tool', name: 'write_file', args: { Path: '/w/plot.py', Overwrite: true }, diff: '+a\n+b', diffStats: { add: 48, del: 0 } } },
    { block: { kind: 'tool', name: 'write_file', args: { Path: '/w/plot.py', Overwrite: true }, diff: '+x\n+y\n+z', diffStats: { add: 73, del: 0 } } },
    { block: { kind: 'tool', name: 'edit_file', args: { Path: '/w/plot.py' }, diff: '-y\n+y2\n+y3', diffStats: { add: 2, del: 1 } } },
    // Pi multi-edit (`args.edits`)
    { block: { kind: 'tool', name: 'edit', args: { path: '/w/app.js', edits: [{ oldText: 'a\nb', newText: 'a\nb2\nb3' }, { oldText: 'c', newText: 'c2' }] } } },
    // Codex apply_patch (`args.changes`)
    { block: { kind: 'tool', name: 'apply_patch', args: { changes: [{ path: '/w/codex.ts', kind: { type: 'update' }, diff: '@@ -1 +1,2 @@\n-old\n+new1\n+new2' }] } } },
    // Legacy/unhydrated write_file with only Path (must NOT report fake +0)
    { block: { kind: 'tool', name: 'write_file', args: { Path: '/w/legacy.py' } } },
  ];
  const files = computeStepFileChanges(items, '/w');
  const byBase = Object.fromEntries(files.map(f => [f.base, f]));

  assert.equal(byBase['plot.py'].steps, 3);
  assert.equal(byBase['plot.py'].add, 75);
  assert.equal(byBase['plot.py'].del, 1);
  assert.equal(byBase['plot.py'].hasCounts, true);

  assert.equal(byBase['app.js'].kind, 'modified');
  assert.equal(byBase['app.js'].add, 3);
  assert.equal(byBase['app.js'].del, 2);
  assert.equal(byBase['app.js'].hasCounts, true);

  assert.equal(byBase['codex.ts'].kind, 'modified');
  assert.equal(byBase['codex.ts'].add, 2);
  assert.equal(byBase['codex.ts'].del, 1);
  assert.equal(byBase['codex.ts'].hasCounts, true);

  assert.equal(byBase['legacy.py'].hasCounts, false);
});

async function waitForProcessDead(pid, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (e) {
      if (e && e.code === 'ESRCH') return true;
    }
    await new Promise(r => setTimeout(r, 20));
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return !!(e && e.code === 'ESRCH');
  }
}

test('Agy abort kills the full process tree under bwrap even after bwrap exits and child ignores SIGINT', async t => {
  if (process.platform === 'win32') return t.skip('POSIX process-group test');
  const { findBwrap } = require('../hands/sandbox.js');
  if (!findBwrap(process.env)) return t.skip('bwrap not installed');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-agy-abort-'));
  const pidFile = path.join(tmp, 'worker.pid');
  try {
    fs.mkdirSync(path.join(tmp, '.gemini', 'config'), { recursive: true });
    const mockAgy = makeFakeBin(tmp, 'mock-agy-stubborn', `
      const fs = require('node:fs');
      const { spawn } = require('node:child_process');
      // Spawn a grandchild that inherits stdout and ignores SIGINT (mirrors
      // lm15-gateway / wrapper processes where PR_SET_PDEATHSIG is 0 and bwrap
      // exits immediately on SIGINT while the real agent keeps running).
      const worker = spawn(process.execPath, ['-e', ${JSON.stringify(`
        const fs = require('node:fs');
        process.on('SIGINT', () => {});
        fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
        console.log(JSON.stringify({ event: 'init', conversation_id: 'agy-abort-test' }));
        console.log(JSON.stringify({ event: 'step_update', step_index: 1, step_type: 'PLANNER', state: 'RUNNING', text_delta: 'partial output' }));
        setInterval(() => {
          console.log(JSON.stringify({ event: 'step_update', step_index: 1, step_type: 'PLANNER', state: 'RUNNING', text_delta: '.' }));
        }, 150);
        setTimeout(() => process.exit(0), 30000);
      `)}], { stdio: ['ignore', 'inherit', 'inherit'] });
      worker.on('exit', code => process.exit(code || 0));
    `);

    const envAgy = {
      ...process.env,
      HOME: tmp,
      XDG_CACHE_HOME: path.join(tmp, 'cache'),
      XDG_STATE_HOME: path.join(tmp, 'state'),
      CHATTERING_AGY: mockAgy,
      CHATTERING_PORT: '1', // triggers private ~/.gemini/config bwrap overlay like production
    };

    const events = [];
    let sawPartial;
    const partialReady = new Promise(r => { sawPartial = r; });
    const run = agy.runTurn({
      cwd: tmp,
      promptText: 'do long work',
      accessMode: 'full',
      env: envAgy,
    }, ev => {
      events.push(ev);
      if (ev.kind === 'text_delta' && ev.delta.includes('partial output')) sawPartial();
    });

    await partialReady;
    const grandchildPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(grandchildPid > 0, 'grandchild pid recorded');

    const startedAbort = Date.now();
    run.abort();
    const outcome = await run.done;
    const elapsedMs = Date.now() - startedAbort;

    assert.equal(outcome.status, 'cancelled');
    assert.ok(elapsedMs < 5000, `abort should settle promptly via PGID escalation (took ${elapsedMs}ms)`);
    assert.match(outcome.text, /partial output/);

    // Confirm the surviving grandchild was actually killed (no orphan left behind).
    assert.equal(await waitForProcessDead(grandchildPid), true, 'grandchild process must be dead after abort');
  } finally {
    try {
      if (fs.existsSync(pidFile)) {
        const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
        if (pid > 0) process.kill(pid, 'SIGKILL');
      }
    } catch {}
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('terminateProcessTree force-settles if a detached grandchild holds stdio open past SIGKILL', async t => {
  if (process.platform === 'win32') return t.skip('POSIX process-group test');
  const { spawn } = require('node:child_process');
  const { USE_PROCESS_GROUP, terminateProcessTree } = require('../hands/adapters/base.js');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-force-settle-'));
  const roguePidFile = path.join(tmp, 'rogue.pid');
  try {
    const child = spawn(process.execPath, ['-e', `
      const fs = require('node:fs');
      const { spawn } = require('node:child_process');
      const rogue = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
        detached: true,
        stdio: ['ignore', 1, 2],
      });
      rogue.unref();
      fs.writeFileSync(${JSON.stringify(roguePidFile)}, String(rogue.pid));
      console.log('READY');
      setTimeout(() => {}, 30000);
    `], { stdio: ['pipe', 'pipe', 'pipe'], detached: USE_PROCESS_GROUP });

    await new Promise(resolve => {
      child.stdout.on('data', d => { if (String(d).includes('READY')) resolve(); });
    });

    let settled = false;
    let forceSettled = false;
    await new Promise(resolve => {
      terminateProcessTree(child, {
        isSettled: () => settled,
        signals: [
          { signal: 'SIGINT', delayMs: 0 },
          { signal: 'SIGTERM', delayMs: 80 },
          { signal: 'SIGKILL', delayMs: 160 },
        ],
        forceSettleDelayMs: 280,
        onForceSettle: () => {
          settled = true;
          forceSettled = true;
          resolve();
        },
      });
    });

    assert.equal(forceSettled, true, 'must force-settle even when a detached grandchild keeps stdout open');
  } finally {
    try {
      if (fs.existsSync(roguePidFile)) {
        const pid = Number(fs.readFileSync(roguePidFile, 'utf8').trim());
        if (pid > 0) process.kill(pid, 'SIGKILL');
      }
    } catch {}
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Claude abort escalates to SIGKILL for a stubborn grandchild even after wrapper exits on SIGTERM', async t => {
  if (process.platform === 'win32') return t.skip('POSIX process-group test');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-claude-abort-'));
  const pidFile = path.join(tmp, 'grandchild.pid');
  try {
    // Wrapper dies immediately on SIGTERM (like bwrap), while the grandchild
    // ignores SIGTERM and keeps stdout open. SIGKILL must still reach the PGID.
    const mockClaude = makeFakeBin(tmp, 'mock-claude-stubborn', `
      const fs = require('node:fs');
      const { spawn } = require('node:child_process');
      const worker = spawn(process.execPath, ['-e', ${JSON.stringify(`
        const fs = require('node:fs');
        process.on('SIGTERM', () => {});
        fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
        console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-abort-test' }));
        console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'text' } } }));
        console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'working...' } } }));
        setTimeout(() => process.exit(0), 30000);
      `)}], { stdio: ['ignore', 'inherit', 'inherit'] });
      process.on('SIGTERM', () => process.exit(143));
      worker.on('exit', code => process.exit(code || 0));
    `);

    const envClaude = {
      ...process.env,
      HOME: tmp,
      CHATTERING_CLAUDE: mockClaude,
    };

    let sawText;
    const ready = new Promise(r => { sawText = r; });
    const run = claude.runTurn({
      cwd: tmp,
      promptText: 'run forever',
      accessMode: 'full',
      env: envClaude,
    }, ev => {
      if (ev.kind === 'text_delta' && ev.delta.includes('working')) sawText();
    });

    await ready;
    const grandchildPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(grandchildPid > 0, 'grandchild pid recorded');

    const startedAt = Date.now();
    run.abort();
    const outcome = await run.done;
    const elapsedMs = Date.now() - startedAt;

    assert.equal(outcome.status, 'cancelled');
    assert.ok(elapsedMs < 5000, `abort should escalate to SIGKILL promptly (took ${elapsedMs}ms)`);
    assert.match(outcome.text, /working/);

    assert.equal(await waitForProcessDead(grandchildPid), true, 'SIGTERM-ignoring grandchild must be dead after SIGKILL escalation');
  } finally {
    try {
      if (fs.existsSync(pidFile)) {
        const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
        if (pid > 0) process.kill(pid, 'SIGKILL');
      }
    } catch {}
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('createAbortEscalator accelerates monotonically on repeat aborts without delaying SIGKILL', async t => {
  if (process.platform === 'win32') return t.skip('POSIX process-group test');
  const { spawn } = require('node:child_process');
  const { USE_PROCESS_GROUP, createAbortEscalator } = require('../hands/adapters/base.js');

  // Child ignores SIGINT and SIGTERM so only SIGKILL can stop it.
  const child = spawn(process.execPath, ['-e', `
    process.on('SIGINT', () => {});
    process.on('SIGTERM', () => {});
    console.log('READY');
    setTimeout(() => {}, 30000);
  `], { stdio: ['pipe', 'pipe', 'pipe'], detached: USE_PROCESS_GROUP });

  try {
    await new Promise(resolve => {
      child.stdout.on('data', d => { if (String(d).includes('READY')) resolve(); });
    });

    let settled = false;
    let gracefulCalls = 0;
    const closed = new Promise(resolve => {
      child.on('close', () => { settled = true; resolve(); });
    });

    const aborter = createAbortEscalator({
      getChild: () => child,
      isSettled: () => settled,
      onGraceful: () => { gracefulCalls++; },
      signals: [
        { signal: 'SIGTERM', delayMs: 5000 },
        { signal: 'SIGKILL', delayMs: 10000 },
      ],
      forceSettleDelayMs: 12000,
      debounceMs: 60,
    });

    const t0 = Date.now();
    aborter.trigger(); // stage 1 (graceful)
    aborter.trigger(); // bounce (<60ms) -> ignored
    assert.equal(gracefulCalls, 1);

    await new Promise(r => setTimeout(r, 80));
    aborter.trigger(); // stage 2 (SIGTERM immediately, SIGKILL in 1000ms)

    await new Promise(r => setTimeout(r, 80));
    aborter.trigger(); // stage 3 (SIGKILL immediately)

    await closed;
    aborter.cancel();
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 1000, `3rd abort should escalate immediately to SIGKILL (took ${elapsed}ms)`);
  } finally {
    try { process.kill(-child.pid, 'SIGKILL'); } catch {}
  }
});

test('Antigravity marks a subagent completed mid-turn once its report arrives in the parent DB and child DB is idle', async t => {
  const { DatabaseSync } = require('node:sqlite');
  const agyTranscript = require('../hands/adapters/agy-transcript.js');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-agy-sub-done-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const fakeHome = path.join(tmp, 'home');
  const convDir = path.join(fakeHome, '.gemini', 'antigravity-cli', 'conversations');
  fs.mkdirSync(convDir, { recursive: true });

  const parentId = '11111111-1111-4111-8111-111111111111';
  const childId = '22222222-2222-4222-8222-222222222222';
  const parentDbPath = path.join(convDir, `${parentId}.db`);
  const childDbPath = path.join(convDir, `${childId}.db`);

  const initDb = dbPath => {
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)');
    db.close();
  };
  initDb(parentDbPath);
  initDb(childDbPath);

  // Child DB starts with an unfinished RUNNING step (status=2).
  {
    const db = new DatabaseSync(childDbPath);
    db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)').run(0, 15, 2, Buffer.from('working'));
    db.close();
  }

  // Unit check subagentReportSenders before and after parent receives system_message.
  assert.equal(agyTranscript.subagentReportSenders(parentDbPath).has(childId), false);

  const bin = makeFakeBin(tmp, 'agy', `
    const { DatabaseSync } = require('node:sqlite');
    const parentDb = ${JSON.stringify(parentDbPath)};
    const childDb = ${JSON.stringify(childDbPath)};
    const parentId = ${JSON.stringify(parentId)};
    const childId = ${JSON.stringify(childId)};
    const send = o => process.stdout.write(JSON.stringify(o) + '\\n');
    process.stdin.resume();
    process.stdin.on('end', () => {
      send({ event: 'init', conversation_id: parentId });
      send({
        event: 'step_update',
        step_update: {
          step_index: 2,
          step_type: 'tool',
          state: 'ACTIVE',
          tool_info: { name: 'invoke_subagent', parameters: { Role: 'Visual Designer', TypeName: 'self', Prompt: 'Design it' } },
        },
      });
      send({
        event: 'step_update',
        step_update: {
          step_index: 2,
          step_type: 'subagent',
          state: 'DONE',
          tool_info: { name: 'invoke_subagent', output: JSON.stringify({ conversationId: childId }) },
        },
      });
      // Finish child step + deliver system_message to parent DB while parent turn is STILL open!
      setTimeout(() => {
        const cdb = new DatabaseSync(childDb);
        cdb.prepare('UPDATE steps SET status = 3 WHERE idx = 0').run();
        cdb.close();
        const pdb = new DatabaseSync(parentDb);
        pdb.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)').run(
          4, 101, 3, Buffer.from('[Message] timestamp=2026-11-26T20:00:00Z sender=' + childId + ' content=DONE')
        );
        pdb.close();
        send({ event: 'step_update', step_update: { step_index: 4, step_type: 'system_message', state: 'DONE' } });
      }, 120);
      // Parent replies 250ms later and finishes.
      setTimeout(() => {
        send({ event: 'step_update', step_update: { step_index: 5, step_type: 'agent_response', state: 'DONE', text_delta: 'All set!' } });
        send({ event: 'result', result: { conversation_id: parentId, status: 'SUCCESS', response: 'All set!' } });
        process.exit(0);
      }, 360);
    });
  `);

  const events = [];
  let completedBeforeParentReply = false;
  const run = agy.runTurn({
    cwd: tmp,
    promptText: 'launch subagent',
    accessMode: 'full',
    env: { ...process.env, HOME: fakeHome, CHATTERING_AGY: bin },
  }, ev => {
    events.push(ev);
    if (ev.kind === 'subagent_event' && ev.status === 'completed' && !events.some(e => e.kind === 'text_delta')) {
      completedBeforeParentReply = true;
    }
  });

  const out = await run.done;
  assert.equal(out.status, 'completed');
  assert.equal(completedBeforeParentReply, true, 'subagent must flip to completed mid-turn as soon as its report arrives, before parent finishes');
});

test('Pi keeps the same RPC turn through gateway retries and reports only the final outcome', { timeout: 5000 }, async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-retry-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const fakePi = makeFakeBin(tmp, 'pi', `
    const send = event => console.log(JSON.stringify(event));
    const fail = { role: 'assistant', stopReason: 'error', errorMessage: '<html><svg>12345</svg><div class="cf-error-504">Your IP address: private</div></html>' };
    process.stdin.once('data', () => {
      send({ type: 'message_start', message: { role: 'assistant' } });
      send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'partial' } });
      send({ type: 'message_end', message: fail });
      send({ type: 'agent_end', willRetry: true });
      send({ type: 'auto_retry_start', attempt: 1, maxAttempts: 1, errorMessage: fail.errorMessage });
      setTimeout(() => {
        send({ type: 'message_start', message: { role: 'assistant' } });
        if (!process.env.TEST_FAIL) send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Recovered' } });
        send({ type: 'message_end', message: process.env.TEST_FAIL ? fail : { role: 'assistant', stopReason: 'stop' } });
        send({ type: 'agent_end', willRetry: false });
        send({ type: 'agent_settled' });
      }, 50);
    });
  `);
  const events = [];
  const run = fail => pi.runTurn({ cwd: tmp, promptText: 'Start', accessMode: 'full', piSessionDir: tmp,
    env: { ...process.env, CHATTERING_PI: fakePi, TEST_FAIL: fail ? '1' : '' } }, ev => events.push(ev)).done;
  const out = await run(false);
  assert.equal(out.status, 'completed');
  assert.equal(out.text, 'Recovered');
  assert.equal(events.find(ev => ev.kind === 'retry').textChars, 7);
  await assert.rejects(run(true), { message: 'The model service timed out (HTTP 504).' });
  assert.doesNotMatch(JSON.stringify(events), /<svg>|private/);
});

test('Pi and Codex adapters support mid-turn steer() over their native structured RPC protocols', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-steer-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. Fake Pi RPC binary that echoes steer commands and completes the turn
  const fakePi = makeFakeBin(tmp, 'pi', `
    const readline = require('node:readline');
    const rl = readline.createInterface({ input: process.stdin });
    rl.on('line', line => {
      const msg = JSON.parse(line);
      if (msg.type === 'prompt') {
        process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Part 1. ' } }) + '\\n');
      } else if (msg.type === 'steer') {
        process.stdout.write(JSON.stringify({ type: 'response', command: 'steer', id: msg.id, success: true, data: { disposition: 'queued' } }) + '\\n');
        process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Steered: ' + msg.message } }) + '\\n');
        process.stdout.write(JSON.stringify({ type: 'agent_end' }) + '\\n');
        process.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\\n');
      }
    });
  `);

  let piSawDelta = null;
  const piReady = new Promise(r => { piSawDelta = r; });
  const piRun = pi.runTurn({
    cwd: tmp,
    promptText: 'Start work',
    accessMode: 'full',
    piSessionDir: tmp,
    env: { ...process.env, CHATTERING_PI: fakePi },
  }, ev => {
    if (ev.kind === 'text_delta' && piSawDelta) { piSawDelta(); piSawDelta = null; }
  });
  await piReady;
  assert.equal(piRun.steer('Focus on mobile'), true);
  const piOut = await piRun.done;
  assert.equal(piOut.text, 'Part 1. Steered: Focus on mobile');

  // 2. Fake Codex app-server binary verifying `turn/steer` JSON-RPC params
  const fakeCodex = makeFakeBin(tmp, 'codex', `
    const readline = require('node:readline');
    const rl = readline.createInterface({ input: process.stdin });
    const send = o => process.stdout.write(JSON.stringify(o) + '\\n');
    rl.on('line', line => {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
      } else if (msg.method === 'thread/start') {
        send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr_steer' } } });
      } else if (msg.method === 'turn/start') {
        send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn_99' } } });
        send({ jsonrpc: '2.0', method: 'turn/started', params: { turn: { id: 'turn_99' } } });
        send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { delta: 'Initial. ' } });
      } else if (msg.method === 'turn/steer') {
        const p = msg.params || {};
        if (p.threadId !== 'thr_steer' || p.expectedTurnId !== 'turn_99') {
          send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'turn mismatch' } });
          return;
        }
        send({ jsonrpc: '2.0', id: msg.id, result: { turnId: 'turn_99' } });
        send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { delta: 'Steered: ' + p.input[0].text } });
        send({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: 'turn_99', status: 'completed' } } });
      }
    });
  `);

  let codexSawDelta = null;
  const codexReady = new Promise(r => { codexSawDelta = r; });
  const codexRun = codex.runTurn({
    cwd: tmp,
    promptText: 'Start work',
    accessMode: 'full',
    env: { ...process.env, CHATTERING_CODEX: fakeCodex },
  }, ev => {
    if (ev.kind === 'text_delta' && codexSawDelta) { codexSawDelta(); codexSawDelta = null; }
  });
  await codexReady;
  assert.equal(await codexRun.steer('Switch to tests'), true);
  const codexOut = await codexRun.done;
  assert.equal(codexOut.text, 'Initial. Steered: Switch to tests');
});

test('Antigravity ignores stale historical ERROR_MESSAGE poisoning on result when current turn completed cleanly in DB, while preserving real failures', async t => {
  const { DatabaseSync } = require('node:sqlite');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-agy-stale-err-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const convDir = path.join(tmp, '.gemini', 'antigravity-cli', 'conversations');
  fs.mkdirSync(convDir, { recursive: true });

  // Minimal protobuf encoders matching agy-transcript.js fields:
  //   step field 20 = planner_response (field 8 = response text)
  //   step field 24 = error_message (field 3 = error_details { field 1 = user_error_message })
  const varint = n => {
    const bytes = [];
    let v = n >>> 0;
    while (v >= 0x80) { bytes.push((v & 0x7f) | 0x80); v >>>= 7; }
    bytes.push(v);
    return Buffer.from(bytes);
  };
  const pbBytes = (fieldNum, buf) => Buffer.concat([varint((fieldNum << 3) | 2), varint(buf.length), buf]);
  const pbStr = (fieldNum, s) => pbBytes(fieldNum, Buffer.from(String(s), 'utf8'));
  const plannerPayload = text => pbBytes(20, pbStr(8, text));
  const errorPayload = msg => pbBytes(24, pbBytes(3, pbStr(1, msg)));
  const userPayload = text => pbBytes(19, pbStr(1, text));

  const createConvDb = (cid, rows) => {
    const dbPath = path.join(convDir, `${cid}.db`);
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE steps (idx integer primary key, step_type integer not null default 0, status integer not null default 0, step_payload blob)');
    const ins = db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)');
    for (const r of rows) ins.run(r.idx, r.type, r.status, r.payload);
    db.close();
    return dbPath;
  };

  const STALE_ERR = 'The stream was interrupted. Please continue the task you were working on.';

  // Fake agy CLI whose behavior is controlled via env vars so we can exercise all 5 scenarios:
  const fakeAgy = makeFakeBin(tmp, 'agy', `
    const { DatabaseSync } = require('node:sqlite');
    const path = require('node:path');
    process.stdin.resume();
    process.stdin.on('end', () => {
      const cid = process.env.TEST_CID;
      const mode = process.env.TEST_MODE;
      const dbPath = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'conversations', cid + '.db');
      const append = JSON.parse(process.env.TEST_APPEND_JSON || '[]');
      if (append.length) {
        const db = new DatabaseSync(dbPath);
        const ins = db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)');
        for (const r of append) ins.run(r.idx, r.type, r.status, Buffer.from(r.payloadB64, 'base64'));
        db.close();
      }
      console.log(JSON.stringify({ event: 'init', conversation_id: cid }));
      if (process.env.TEST_TEXT) {
        console.log(JSON.stringify({ event: 'step_update', step_index: Number(process.env.TEST_STEP_IDX || 4), step_type: 'PLANNER_RESPONSE', delta: process.env.TEST_TEXT, status: 'DONE' }));
      }
      if (process.env.TEST_STDERR) process.stderr.write(process.env.TEST_STDERR);
      const res = {
        conversation_id: cid,
        status: mode === 'denied' ? 'SUCCESS' : 'ERROR',
        error: mode === 'denied' ? undefined : ${JSON.stringify(STALE_ERR)},
        response: process.env.TEST_TEXT || '',
        denied_actions: mode === 'denied' ? [{ action: 'command', display_name: 'RunCommand' }] : [],
      };
      console.log(JSON.stringify({ event: 'result', result: res }));
      process.exit(Number(process.env.TEST_EXIT || 0));
    });
  `);

  const runCase = ({ cid, nativeSessionId = cid, mode = 'stale', append = [], text = 'All done.', stderr = '', exit = 0, stepIdx = 4 }) => {
    const appendEnv = append.map(r => ({ idx: r.idx, type: r.type, status: r.status, payloadB64: r.payload.toString('base64') }));
    return agy.runTurn({
      cwd: tmp,
      promptText: 'yes',
      accessMode: 'full',
      nativeSessionId,
      env: {
        ...process.env,
        HOME: tmp,
        CHATTERING_AGY: fakeAgy,
        TEST_CID: cid,
        TEST_MODE: mode,
        TEST_APPEND_JSON: JSON.stringify(appendEnv),
        TEST_TEXT: text,
        TEST_STDERR: stderr,
        TEST_EXIT: String(exit),
        TEST_STEP_IDX: String(stepIdx),
      },
    }, () => {}).done;
  };

  // Case 1: Stale ERROR_MESSAGE in an earlier turn (idx 1), clean new turn (idx 3 user, idx 4 DONE planner)
  const cid1 = '11111111-1111-4111-8111-111111111111';
  createConvDb(cid1, [
    { idx: 0, type: 14, status: 3, payload: userPayload('first') },
    { idx: 1, type: 17, status: 3, payload: errorPayload(STALE_ERR) },
    { idx: 2, type: 15, status: 3, payload: plannerPayload('Recovered earlier turn') },
  ]);
  const out1 = await runCase({
    cid: cid1,
    append: [
      { idx: 3, type: 14, status: 3, payload: userPayload('yes') },
      { idx: 4, type: 15, status: 3, payload: plannerPayload('All done.') },
    ],
    text: 'All done.',
    stepIdx: 4,
  });
  assert.equal(out1.status, 'completed');
  assert.equal(out1.text, 'All done.');

  // Case 2: Transient ERROR_MESSAGE mid-turn (idx 1) followed by auto-recovery DONE planner (idx 2)
  const cid2 = '22222222-2222-4222-8222-222222222222';
  createConvDb(cid2, []);
  const out2 = await runCase({
    cid: cid2,
    nativeSessionId: null,
    append: [
      { idx: 0, type: 14, status: 3, payload: userPayload('go') },
      { idx: 1, type: 17, status: 3, payload: errorPayload(STALE_ERR) },
      { idx: 2, type: 15, status: 3, payload: plannerPayload('Recovered in same turn.') },
    ],
    text: 'Recovered in same turn.',
    stepIdx: 2,
  });
  assert.equal(out2.status, 'completed');
  assert.equal(out2.text, 'Recovered in same turn.');

  // Case 3: Real unrecovered ERROR_MESSAGE *after* partial planner response -> MUST still fail
  const cid3 = '33333333-3333-4333-8333-333333333333';
  createConvDb(cid3, []);
  await assert.rejects(
    runCase({
      cid: cid3,
      nativeSessionId: null,
      append: [
        { idx: 0, type: 14, status: 3, payload: userPayload('go') },
        { idx: 1, type: 15, status: 3, payload: plannerPayload('Partial reply...') },
        { idx: 2, type: 17, status: 3, payload: errorPayload(STALE_ERR) },
      ],
      text: 'Partial reply...',
      stepIdx: 1,
    }),
    /stream was interrupted/
  );

  // Case 4: Real failure signaled by AGY_ERROR: on stderr or non-zero exit code -> MUST still fail
  const cid4 = '44444444-4444-4444-8444-444444444444';
  createConvDb(cid4, [
    { idx: 0, type: 14, status: 3, payload: userPayload('first') },
  ]);
  await assert.rejects(
    runCase({
      cid: cid4,
      append: [
        { idx: 1, type: 14, status: 3, payload: userPayload('next') },
        { idx: 2, type: 15, status: 3, payload: plannerPayload('Looks done') },
      ],
      text: 'Looks done',
      stderr: 'AGY_ERROR: {"status":"UNAVAILABLE"}\n',
      exit: 0,
      stepIdx: 2,
    }),
    /stream was interrupted/
  );

  // Case 5: Permission denial (denied_actions) with exit 0 -> MUST still fail
  const cid5 = '55555555-5555-4555-8555-555555555555';
  createConvDb(cid5, [
    { idx: 0, type: 14, status: 3, payload: userPayload('first') },
  ]);
  await assert.rejects(
    runCase({
      cid: cid5,
      mode: 'denied',
      append: [
        { idx: 1, type: 14, status: 3, payload: userPayload('run it') },
        { idx: 2, type: 15, status: 3, payload: plannerPayload('Need permission') },
      ],
      text: 'Need permission',
      stepIdx: 2,
    }),
    /approval.*RunCommand/
  );
});

test('Pi adapter surfaces stopReason=length (empty and partial) and honors models.json contextWindow overrides', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-pi-len-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const piAgentDir = path.join(tmp, 'pi-agent');
  fs.mkdirSync(piAgentDir, { recursive: true });
  fs.writeFileSync(path.join(piAgentDir, 'models.json'), JSON.stringify({
    providers: {
      'openai-codex': {
        modelOverrides: {
          'gpt-6.3-astra': { contextWindow: 872000 },
        },
      },
    },
  }));

  const fakePi = makeFakeBin(tmp, 'fake-pi-len', `
    const rl = require('node:readline').createInterface({ input: process.stdin });
    rl.on('line', line => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.type !== 'prompt') return;
      console.log(JSON.stringify({ type: 'response', id: msg.id, command: 'prompt', success: true }));
      if (msg.message === 'empty-length') {
        console.log(JSON.stringify({
          type: 'message_end',
          message: {
            role: 'assistant',
            provider: 'openai-codex',
            model: 'gpt-6.3-astra',
            stopReason: 'length',
            rawStopReason: 'incomplete.max_output_tokens',
            usage: { input: 139, cacheRead: 268800, cacheWrite: 0, output: 16, totalTokens: 268955, cost: { total: 0.109 } },
            content: [{ type: 'thinking', thinking: '' }],
          },
        }));
      } else {
        console.log(JSON.stringify({
          type: 'message_update',
          assistantMessageEvent: { type: 'text_delta', delta: 'Partial table...' },
        }));
        console.log(JSON.stringify({
          type: 'message_end',
          message: {
            role: 'assistant',
            provider: 'openai-codex',
            model: 'gpt-6.3-astra',
            stopReason: 'length',
            rawStopReason: 'incomplete.max_output_tokens',
            usage: { input: 200, cacheRead: 860000, cacheWrite: 0, output: 120, totalTokens: 860320, cost: { total: 0.5 } },
            content: [{ type: 'text', text: 'Partial table...' }],
          },
        }));
      }
      console.log(JSON.stringify({ type: 'agent_end' }));
      process.exit(0);
    });
  `);

  const env = {
    ...process.env,
    CHATTERING_V2_DATA_DIR: path.join(tmp, 'data'),
    CHATTERING_PI: fakePi,
    PI_CODING_AGENT_DIR: piAgentDir,
  };

  // Case 1: Empty reply truncated by output token limit -> MUST reject with diagnostic error (not silent completed)
  const ev1 = [];
  await assert.rejects(
    pi.runTurn({
      cwd: tmp,
      modelId: 'openai-codex/gpt-6.3-astra',
      promptText: 'empty-length',
      accessMode: 'full',
      env,
    }, e => ev1.push(e)).done,
    /output token limit before producing any text \(16 output tokens at 269K\/872K context\)/
  );
  const usageEv1 = ev1.find(e => e.kind === 'usage');
  assert.ok(usageEv1, 'usage event emitted before length error');
  assert.equal(usageEv1.usage.contextWindow, 872000, 'reads models.json modelOverrides.contextWindow when catalog is cold');

  // Case 2: Partial reply truncated by output token limit -> resolves incomplete with errorText so UI shows Resume banner
  const out2 = await pi.runTurn({
    cwd: tmp,
    modelId: 'openai-codex/gpt-6.3-astra',
    promptText: 'partial-length',
    accessMode: 'full',
    env,
  }, () => {}).done;
  assert.equal(out2.status, 'incomplete');
  assert.equal(out2.text, 'Partial table...');
  assert.match(out2.errorText, /cut off by the output token limit \(120 output tokens at 860K\/872K context\)/);
  assert.equal(out2.usage.contextWindow, 872000);
});

test('v2 Store persists bootstrap/snapshot to localStorage and wakeReconnect catches up immediately', async () => {
  const storage = new Map();
  globalThis.localStorage = {
    getItem: k => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: k => storage.delete(k),
  };
  globalThis.location = { protocol: 'https:', host: 'example.test' };

  const sockets = [];
  class FakeWS {
    constructor(url) {
      this.url = url;
      this.readyState = FakeWS.CONNECTING;
      this.sent = [];
      this.closed = false;
      sockets.push(this);
    }
    send(d) { this.sent.push(JSON.parse(d)); }
    close() { this.closed = true; this.readyState = FakeWS.CLOSED; if (this.onclose) this.onclose(); }
    open() { this.readyState = FakeWS.OPEN; if (this.onopen) this.onopen(); }
  }
  FakeWS.CONNECTING = 0; FakeWS.OPEN = 1; FakeWS.CLOSING = 2; FakeWS.CLOSED = 3;
  globalThis.WebSocket = FakeWS;

  const { Store, clearClientCaches } = await import('../ui/state.js');
  clearClientCaches();

  const origFetch = globalThis.fetch;
  try {
    const snap = {
      conversation: { id: 'conv_wake_1', title: 'Wake test', headNodeId: 'n1', updatedAt: new Date().toISOString() },
      nodes: [{ id: 'n1', parentId: null, kind: 'assistant', status: 'completed', text: 'Cached reply', blocks: [] }],
      approvals: [],
      queue: [],
      latestSeq: 7,
      canAct: true,
    };
    let fetchCalls = 0;
    globalThis.fetch = async url => {
      fetchCalls++;
      if (String(url).includes('/api/v2/conversations/conv_wake_1')) {
        return { ok: true, status: 200, json: async () => snap };
      }
      return { ok: true, status: 200, json: async () => ({ connections: [], projects: [], modes: [] }) };
    };

    const s1 = new Store({ wsPath: '/api/v2/ws', embedded: true });
    await s1.openConversation('conv_wake_1');
    assert.equal(s1.nodes.get('n1').text, 'Cached reply');
    s1.destroy();

    // Simulate cold reload (in-memory caches wiped, localStorage intact)
    const persisted = storage.get('ch2_snap_cache_v1');
    assert.ok(persisted, 'snapshot persisted to localStorage');
    clearClientCaches();
    storage.set('ch2_snap_cache_v1', persisted);

    let failNetwork = true;
    globalThis.fetch = async () => {
      if (failNetwork) throw new Error('offline');
      return { ok: true, status: 200, json: async () => snap };
    };
    const s2 = new Store({ wsPath: '/api/v2/ws', embedded: true });
    s2.connectWs();
    const ws1 = sockets.at(-1);
    ws1.open();
    const res = await s2.openConversation('conv_wake_1');
    assert.equal(res._fromStorage, true, 'cold reload paints from persisted localStorage snapshot');
    assert.equal(s2.nodes.get('n1').text, 'Cached reply');

    // Simulate phone wake on an open socket -> immediately re-subscribes with afterSeq
    const beforeSub = ws1.sent.length;
    s2._lastWakeAt = 0;
    s2.wakeReconnect('visible');
    assert.equal(ws1.sent.length, beforeSub + 1);
    assert.equal(ws1.sent.at(-1).type, 'subscribe');
    assert.equal(ws1.sent.at(-1).afterSeq, 7);

    // Simulate wake after WS closed -> cancels 1500ms timer and opens new WS immediately
    ws1.close();
    const countBefore = sockets.length;
    s2._lastWakeAt = 0;
    s2.wakeReconnect('online');
    assert.equal(sockets.length, countBefore + 1, 'wakeReconnect opens fresh WS immediately without waiting 1500ms');
    s2.destroy();
  } finally {
    globalThis.fetch = origFetch;
    clearClientCaches();
  }
});

test('Agy adapter: cold worker cache uses modelDescriptor from Brain and avoids invalid --effort max', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-agy-cold-'));
  const argvLog = path.join(tmp, 'argv.json');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const fakeAgy = makeFakeBin(tmp, 'agy', `
    const fs = require('node:fs');
    fs.writeFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)));
    process.stdin.resume();
    process.stdin.on('data', () => {
      console.log(JSON.stringify({ event: 'init', conversation_id: 'agy-cold-1' }));
      console.log(JSON.stringify({ event: 'step_update', step_index: 1, delta: 'ok', status: 'DONE' }));
      console.log(JSON.stringify({ event: 'result', conversation_id: 'agy-cold-1' }));
      process.exit(0);
    });
  `);

  // Use a fresh HOME that has never had `discover()` called in this process (cold modelCache).
  const coldEnv = { ...process.env, HOME: tmp, CHATTERING_AGY: fakeAgy, PATH: `${tmp}:${process.env.PATH || ''}` };
  const [neonFam] = agy.groupAgyModels([
    { id: 'gemini-4-neon-low', label: 'Gemini Neon (Low)' },
    { id: 'gemini-4-neon-medium', label: 'Gemini Neon (Medium)' },
    { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' },
    { id: 'gemini-4-neon-xhigh', label: 'Gemini Neon (XHigh)' },
  ]);
  const [opusFam] = agy.groupAgyModels([
    { id: 'claude-opus-5-5-low', label: 'Claude Opus 5.5 (Low)' },
    { id: 'claude-opus-5-5-medium', label: 'Claude Opus 5.5 (Medium)' },
    { id: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
  ]);

  // 1. With modelDescriptor forwarded from Brain, Gemini Neon + max -> gemini-4-neon-xhigh + xhigh
  await agy.runTurn({
    cwd: tmp,
    env: coldEnv,
    modelId: 'gemini-4-neon',
    modelDescriptor: neonFam,
    effort: 'max',
    accessMode: 'full',
    promptText: 'hi',
  }, () => {}).done;
  let argv = JSON.parse(fs.readFileSync(argvLog, 'utf8'));
  assert.equal(argv[argv.indexOf('--model') + 1], 'gemini-4-neon-xhigh');
  assert.equal(argv[argv.indexOf('--effort') + 1], 'xhigh');

  // 2. With modelDescriptor for a high-capped model, Claude Opus + max -> claude-opus-5-5-high + high
  await agy.runTurn({
    cwd: tmp,
    env: coldEnv,
    modelId: 'claude-opus-5-5',
    modelDescriptor: opusFam,
    effort: 'max',
    accessMode: 'full',
    promptText: 'hi',
  }, () => {}).done;
  argv = JSON.parse(fs.readFileSync(argvLog, 'utf8'));
  assert.equal(argv[argv.indexOf('--model') + 1], 'claude-opus-5-5-high');
  assert.equal(argv[argv.indexOf('--effort') + 1], 'high');

  // 3. Even with NO modelDescriptor and cold cache, max falls back to xhigh (never max)
  await agy.runTurn({
    cwd: tmp,
    env: coldEnv,
    modelId: 'gemini-4-neon',
    effort: 'max',
    accessMode: 'full',
    promptText: 'hi',
  }, () => {}).done;
  argv = JSON.parse(fs.readFileSync(argvLog, 'utf8'));
  assert.equal(argv[argv.indexOf('--model') + 1], 'gemini-4-neon');
  assert.equal(argv[argv.indexOf('--effort') + 1], 'xhigh');
});

test('Antigravity disables slash-command expansion unless the user prompt explicitly invokes one, and neutralizes injected /goal tokens', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-agy-slash-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const captureFile = path.join(tmp, 'capture.json');
  const bin = makeFakeBin(tmp, 'agy', `
    const fs = require('node:fs');
    const chunks = [];
    process.stdin.on('data', c => chunks.push(c));
    process.stdin.on('end', () => {
      fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
        argv: process.argv.slice(2),
        stdin: Buffer.concat(chunks).toString('utf8'),
      }));
      console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-slash' }));
      console.log(JSON.stringify({ event: 'step_update', step_index: 1, delta: 'ok', status: 'DONE' }));
      console.log(JSON.stringify({ event: 'result', conversation_id: 'conv-slash' }));
    });
  `);
  const env = { ...process.env, HOME: tmp, CHATTERING_AGY: bin };

  // 1. Plain user prompt with /goal buried inside <project_memory> -> --disable-slash-commands is passed
  const memWithGoal = '<project_memory label="Project Memory · chattering">\nCore vision: a Chattering-owned /goal loop.\n</project_memory>\n\nFind the root cause in /home/maxime/Projects/chattering or https://example.com/plan.';
  assert.equal(agy.hasExplicitUserSlashCommand(memWithGoal), false);
  await agy.runTurn({ cwd: tmp, env, accessMode: 'full', promptText: memWithGoal }, () => {}).done;
  let cap = JSON.parse(fs.readFileSync(captureFile, 'utf8'));
  assert.ok(cap.argv.includes('--disable-slash-commands'), 'ordinary turn with /goal in project_memory passes --disable-slash-commands');
  assert.ok(cap.stdin.includes('/goal'), 'project memory text stays unmodified when slash commands are disabled');

  // 2. Explicit user slash command (/plan) with /goal in <project_memory> -> slash commands stay enabled,
  //    user /plan is preserved, and injected /goal is neutralized with U+200B so it cannot hijack the turn.
  const explicitPlan = '<project_memory label="Project Memory · chattering">\nCore vision: a Chattering-owned /goal loop.\n</project_memory>\n\n/plan refactor auth';
  assert.equal(agy.hasExplicitUserSlashCommand(explicitPlan), true);
  await agy.runTurn({ cwd: tmp, env, accessMode: 'full', promptText: explicitPlan }, () => {}).done;
  cap = JSON.parse(fs.readFileSync(captureFile, 'utf8'));
  assert.equal(cap.argv.includes('--disable-slash-commands'), false, 'explicit user /plan keeps slash commands enabled');
  const sent = JSON.parse(cap.stdin.trim()).message.content[0].text;
  assert.ok(sent.includes('/plan refactor auth'), 'user /plan command is preserved');
  assert.ok(sent.includes('/\u200Bgoal'), 'injected /goal inside <project_memory> is neutralized');
  assert.equal(sent.includes('Chattering-owned /goal'), false, 'raw /goal no longer appears inside <project_memory>');
});

test('Pi stages leading Chattering context wrappers via extensions/v2-context.ts so input hooks only see human text', async t => {
  const { splitLeadingInjectedContext } = require('../protocol/handoff.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-pi-ctx-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // Unit-check splitLeadingInjectedContext edge cases
  const plain = splitLeadingInjectedContext('Check @server.js please');
  assert.equal(plain.injectedContext, '');
  assert.equal(plain.userText, 'Check @server.js please');

  const mixed = splitLeadingInjectedContext(
    '<!-- chattering-mode {"key":"coding"} -->\n# Mode\n<!-- /chattering-mode -->\n\n' +
    '<project_memory label="Project Memory · chattering">\n> @README.md @server.js quote\n</project_memory>\n\n' +
    '<attached_file path="a.py">\n@dataclass\nclass A: pass\n</attached_file>\n\n' +
    'Inspect @AGENTS.md and keep <attached_file> literal in user text'
  );
  assert.ok(mixed.injectedContext.includes('@README.md @server.js'));
  assert.ok(mixed.injectedContext.includes('@dataclass'));
  assert.equal(mixed.userText, 'Inspect @AGENTS.md and keep <attached_file> literal in user text');

  // Adapter-level check: stages context file, passes -e extensions/v2-context.ts, keeps RPC prompt clean, and cleans up temp file
  const captureFile = path.join(tmp, 'capture.json');
  const fakePi = makeFakeBin(tmp, 'pi', `
    const fs = require('node:fs');
    const rl = require('node:readline').createInterface({ input: process.stdin });
    rl.on('line', line => {
      if (!line.trim()) return;
      const m = JSON.parse(line);
      if (m.type === 'prompt') {
        const ctxPath = process.env.CHATTERING_PI_CONTEXT_FILE || '';
        const staged = ctxPath && fs.existsSync(ctxPath) ? fs.readFileSync(ctxPath, 'utf8') : null;
        fs.writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
          argv: process.argv.slice(2),
          ctxPath,
          staged,
          promptMessage: m.message,
        }));
        console.log(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'ok' } }));
        console.log(JSON.stringify({ type: 'agent_settled' }));
      }
    });
  `);
  const env = { ...process.env, HOME: tmp, CHATTERING_V2_DATA_DIR: path.join(tmp, 'v2data'), CHATTERING_PI: fakePi };

  // 1. Prompt with <project_memory> + <attached_file> containing @paths
  const wrappedPrompt =
    '<project_memory label="Project Memory · chattering">\n> @README.md @server.js\n</project_memory>\n\n' +
    '<attached_file path="foo.py">\n@dataclass\nclass Foo: pass\n</attached_file>\n\n' +
    'Please inspect @AGENTS.md';
  await pi.runTurn({ cwd: tmp, env, accessMode: 'full', promptText: wrappedPrompt }, () => {}).done;
  const cap1 = JSON.parse(fs.readFileSync(captureFile, 'utf8'));
  assert.ok(cap1.argv.some(a => a.endsWith(path.join('extensions', 'v2-context.ts'))), 'passes -e extensions/v2-context.ts');
  assert.equal(cap1.promptMessage, 'Please inspect @AGENTS.md', 'RPC prompt carries only human text');
  assert.ok(cap1.staged.includes('@README.md @server.js'), 'staged context keeps @README.md @server.js intact without U+200B corruption');
  assert.ok(cap1.staged.includes('@dataclass'), 'staged context keeps @dataclass intact');
  assert.equal(fs.existsSync(cap1.ctxPath), false, 'staged context temp file is deleted on finish');

  // 2. Plain prompt without injected wrappers -> no v2-context.ts loaded and empty CHATTERING_PI_CONTEXT_FILE
  await pi.runTurn({ cwd: tmp, env, accessMode: 'full', promptText: 'Plain follow-up @foo.js' }, () => {}).done;
  const cap2 = JSON.parse(fs.readFileSync(captureFile, 'utf8'));
  assert.equal(cap2.argv.some(a => a.endsWith('v2-context.ts')), false, 'does not load v2-context.ts when no wrappers exist');
  assert.equal(cap2.ctxPath, '', 'clears CHATTERING_PI_CONTEXT_FILE when unused');
  assert.equal(cap2.promptMessage, 'Plain follow-up @foo.js');

  // 3. Image-only turn with <project_memory> still separates <project_memory> cleanly
  await pi.runTurn({
    cwd: tmp,
    env,
    accessMode: 'full',
    promptText: '<project_memory label="PM">\n@server.js\n</project_memory>',
    images: [{ mimeType: 'image/png', data: 'iVBORw0KGgo=' }],
  }, () => {}).done;
  const cap3 = JSON.parse(fs.readFileSync(captureFile, 'utf8'));
  assert.equal(cap3.promptMessage, '', 'image-only turn keeps RPC text empty while staging project_memory');
  assert.ok(cap3.staged.includes('@server.js'));
});

test('Antigravity stream merger: wire SSE thought tap, WAL deduplication, >6KB thinkFull, and step-end DB backfill', () => {
  // 1. Wire SSE thought tap streams cleanly, separates back-to-back calls, and suppresses duplicate WAL thinking
  const wireEvents = [];
  const wireMerger = agy.createAgyStreamMerger(e => wireEvents.push(e));
  wireMerger.feedWireEvent({ type: 'sse_start' });
  wireMerger.feedWireEvent({ type: 'thought', text: '**Step 1**\nInspect files.' });
  wireMerger.feedWireEvent({ type: 'thought', text: ' Check tests.' });
  wireMerger.feedWireEvent({ type: 'sse_end' });
  // Lagging WAL snapshot during/after wire tap must NOT duplicate thinking, while tool output still works
  wireMerger.feedWalSnapshot({ step: { idx: 1, kind: 'model', thinkFull: '**Step 1**\nInspect files. Check tests.' } });
  wireMerger.feedWireEvent({ type: 'sse_start' });
  wireMerger.feedWireEvent({ type: 'thought', text: '**Step 2**\nVerify.' });
  wireMerger.feedWireEvent({ type: 'sse_end' });
  wireMerger.feedWalSnapshot({ step: { idx: 2, kind: 'tool', rawName: 'run_command', rawArgs: { CommandLine: 'ls' }, tool: { name: 'bash' }, out: 'ok' } });

  assert.equal(
    wireEvents.filter(e => e.kind === 'thinking_delta').map(e => e.delta).join(''),
    '**Step 1**\nInspect files. Check tests.\n\n**Step 2**\nVerify.'
  );
  assert.equal(wireEvents.filter(e => e.kind === 'tool_update').length, 1);

  // 2. Fallback WAL without wire tap handles >6KB thinkFull without truncation or duplication
  const walEvents = [];
  const walMerger = agy.createAgyStreamMerger(e => walEvents.push(e));
  const chunkA = 'A'.repeat(5500);
  const chunkB = 'B'.repeat(1800);
  const chunkC = 'C'.repeat(900);
  walMerger.feedWalSnapshot({ step: { idx: 1, kind: 'model', think: chunkA, thinkFull: chunkA } });
  walMerger.feedWalSnapshot({ step: { idx: 1, kind: 'model', think: '\u2026' + (chunkA + chunkB).slice(-6000), thinkFull: chunkA + chunkB } });
  walMerger.feedWalSnapshot({ step: { idx: 1, kind: 'model', think: '\u2026' + (chunkA + chunkB + chunkC).slice(-6000), thinkFull: chunkA + chunkB + chunkC } });
  assert.equal(
    walEvents.filter(e => e.kind === 'thinking_delta').map(e => e.delta).join(''),
    chunkA + chunkB + chunkC
  );

  // 3. Legacy …-prefixed tail snapshot without thinkFull computes overlap cleanly without duplicating 6KB
  const tailEvents = [];
  const tailMerger = agy.createAgyStreamMerger(e => tailEvents.push(e));
  const prefix = '0123456789'.repeat(600); // 6000 chars
  tailMerger.feedWalSnapshot({ step: { idx: 1, kind: 'model', think: prefix } });
  tailMerger.feedWalSnapshot({ step: { idx: 1, kind: 'model', think: '\u2026' + prefix.slice(25) + 'EXTRA_TAIL' } });
  assert.equal(
    tailEvents.filter(e => e.kind === 'thinking_delta').map(e => e.delta).join(''),
    prefix + 'EXTRA_TAIL'
  );

  // 4. Fallback readStepThinking backfills fast planner steps BEFORE text_delta and on tool-only DONE
  const dbEvents = [];
  const dbMerger = agy.createAgyStreamMerger(e => dbEvents.push(e), {
    readStepThinking: idx => (idx === 1 ? 'Fast step 1 thought.' : idx === 2 ? 'Tool planner thought.' : ''),
  });
  dbMerger.feedStreamLine(JSON.stringify({ event: 'step_update', step_index: 1, step_type: 'PLANNER_RESPONSE', delta: 'Hello!', status: 'RUNNING' }));
  dbMerger.feedStreamLine(JSON.stringify({ event: 'step_update', step_index: 1, step_type: 'PLANNER_RESPONSE', delta: '\n', status: 'DONE' }));
  dbMerger.feedStreamLine(JSON.stringify({ event: 'step_update', step_index: 2, step_type: 'PLANNER_RESPONSE', status: 'DONE' }));
  assert.deepEqual(
    dbEvents.map(e => `${e.kind}:${e.delta}`),
    ['thinking_delta:Fast step 1 thought.', 'text_delta:Hello!', 'thinking_delta:Tool planner thought.']
  );
});

test('Claude, Codex, Muse, and Pi adapters: thinking configuration, multi-part separators, and zero duplication', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-think-adapters-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // 1. Claude Code: passes --settings enabling alwaysThinkingEnabled + showThinkingSummaries (or disables on off), separates consecutive thinking blocks
  const claudeArgLog = [];
  const fakeClaude = makeFakeBin(tmp, 'claude', `
    const fs = require('node:fs');
    const outPath = process.env.CAPTURE_ARGS;
    if (outPath) fs.writeFileSync(outPath, JSON.stringify(process.argv.slice(2)));
    const rl = require('node:readline').createInterface({ input: process.stdin });
    rl.on('line', line => {
      const m = JSON.parse(line);
      if (m.type === 'control_request' && m.request.subtype === 'initialize') {
        console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } }));
        console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'cl-think-1' }));
      } else if (m.type === 'user') {
        console.log(JSON.stringify({ type: 'stream_event', event: { type: 'message_start', message: { usage: { input_tokens: 10, output_tokens: 1 } } } }));
        console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'thinking' } } }));
        console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'First thought' } } }));
        console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } }));
        console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_start', index: 1, content_block: { type: 'thinking' } } }));
        console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'thinking_delta', thinking: 'Second thought' } } }));
        console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_stop', index: 1 } }));
        console.log(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'Done' } } }));
        console.log(JSON.stringify({ type: 'result', subtype: 'success', session_id: 'cl-think-1' }));
        process.exit(0);
      }
    });
  `);

  const claudeCap1 = path.join(tmp, 'claude-args-on.json');
  const claudeEvents = [];
  await claude.runTurn({
    cwd: tmp, promptText: 'hi', effort: 'deep', accessMode: 'full',
    env: { ...process.env, CHATTERING_CLAUDE: fakeClaude, CAPTURE_ARGS: claudeCap1 },
  }, ev => claudeEvents.push(ev)).done;
  const cArgs1 = JSON.parse(fs.readFileSync(claudeCap1, 'utf8'));
  const sIdx1 = cArgs1.indexOf('--settings');
  assert.ok(sIdx1 >= 0, 'Claude passes --settings');
  assert.deepEqual(JSON.parse(cArgs1[sIdx1 + 1]), { alwaysThinkingEnabled: true, showThinkingSummaries: true });
  assert.equal(cArgs1[cArgs1.indexOf('--effort') + 1], 'high');
  assert.equal(
    claudeEvents.filter(e => e.kind === 'thinking_delta').map(e => e.delta).join(''),
    'First thought\n\nSecond thought'
  );

  const claudeCap2 = path.join(tmp, 'claude-args-off.json');
  await claude.runTurn({
    cwd: tmp, promptText: 'hi', effort: 'off', accessMode: 'full',
    env: { ...process.env, CHATTERING_CLAUDE: fakeClaude, CAPTURE_ARGS: claudeCap2 },
  }, () => {}).done;
  const cArgs2 = JSON.parse(fs.readFileSync(claudeCap2, 'utf8'));
  assert.deepEqual(JSON.parse(cArgs2[cArgs2.indexOf('--settings') + 1]), { alwaysThinkingEnabled: false });
  assert.equal(cArgs2.includes('--effort'), false, 'Claude omits --effort when effort=off');

  // 2. Codex: passes -c model_reasoning_effort, -c model_reasoning_summary="auto", -c features.concurrent_reasoning_summaries=false, turn/start summary, and handles summaryPartAdded without duplication
  const codexCap = path.join(tmp, 'codex-cap.json');
  const fakeCodex = makeFakeBin(tmp, 'codex', `
    const fs = require('node:fs');
    const rl = require('node:readline').createInterface({ input: process.stdin });
    rl.on('line', line => {
      const m = JSON.parse(line);
      if (m.method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { server: 'fake' } }));
      else if (m.method === 'thread/start') console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { thread: { id: 'cx-thr-think' } } }));
      else if (m.method === 'turn/start') {
        fs.writeFileSync(process.env.CAPTURE_CODEX, JSON.stringify({ argv: process.argv.slice(2), turnParams: m.params }));
        console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { turn: { id: 'cx-turn-1' } } }));
        console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/reasoning/summaryPartAdded', params: { itemId: 'r1', summaryIndex: 0 } }));
        console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/reasoning/summaryTextDelta', params: { itemId: 'r1', summaryIndex: 0, delta: '**Part A**' } }));
        console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/reasoning/summaryPartAdded', params: { itemId: 'r1', summaryIndex: 1 } }));
        console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/reasoning/summaryTextDelta', params: { itemId: 'r1', summaryIndex: 1, delta: '**Part B**' } }));
        console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/completed', params: { item: { id: 'r1', type: 'reasoning', summary: ['**Part A**', '**Part B**'], content: [] } } }));
        console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { itemId: 'm1', delta: 'Codex answer' } }));
        console.log(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: 'cx-turn-1', status: 'completed' } } }));
      }
    });
  `);
  const codexEvents = [];
  await codex.runTurn({
    cwd: tmp, promptText: 'solve', effort: 'deep', accessMode: 'full',
    env: { ...process.env, CHATTERING_CODEX: fakeCodex, CAPTURE_CODEX: codexCap },
  }, ev => codexEvents.push(ev)).done;
  const cxInfo = JSON.parse(fs.readFileSync(codexCap, 'utf8'));
  assert.ok(cxInfo.argv.includes('model_reasoning_effort="high"'), 'Codex CLI passes model_reasoning_effort');
  assert.ok(cxInfo.argv.includes('model_reasoning_summary="auto"'), 'Codex CLI passes model_reasoning_summary="auto"');
  assert.ok(cxInfo.argv.includes('features.concurrent_reasoning_summaries=false'), 'Codex CLI disables sequential_cutoff');
  assert.ok(cxInfo.argv.includes('show_raw_agent_reasoning=true'), 'Codex CLI enables show_raw_agent_reasoning');
  assert.equal(cxInfo.turnParams.effort, 'high');
  assert.equal(cxInfo.turnParams.summary, 'auto');
  assert.equal(
    codexEvents.filter(e => e.kind === 'thinking_delta').map(e => e.delta).join(''),
    '**Part A**\n\n**Part B**'
  );

  // 3. Muse: multi-part summary.0 + summary.1 inserts \n\n and item/completed NEVER duplicates!
  const fakeMuse = makeFakeBin(tmp, 'muse', `
    const rl = require('node:readline').createInterface({ input: process.stdin });
    rl.on('line', line => {
      if (!line.trim()) return;
      const m = JSON.parse(line);
      if (m.method === 'initialize') console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { grantedCapabilities: [] } }));
      else if (m.method === 'session/start') console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { session: { sessionId: 'm-think-1', path: '' } } }));
      else if (m.method === 'turn/start') {
        console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { turnId: 'mt-1', status: 'accepted' } }));
        console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/delta', params: { itemId: 'r1', field: 'summary.0', delta: 'First summary' } }));
        console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/delta', params: { itemId: 'r1', field: 'summary.1', delta: 'Second summary' } }));
        console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/completed', params: { item: { itemId: 'r1', kind: 'reasoning', summary: ['First summary', 'Second summary'] } } }));
        console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/delta', params: { itemId: 'm1', field: 'text', delta: 'Muse answer' } }));
        console.log(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { turnId: 'mt-1', terminal: 'completed' } }));
      }
    });
  `);
  const museEvents = [];
  await muse.runTurn({
    cwd: tmp, promptText: 'think', accessMode: 'full',
    env: { ...process.env, HOME: tmp, CHATTERING_MUSE: fakeMuse },
  }, ev => museEvents.push(ev)).done;
  assert.equal(
    museEvents.filter(e => e.kind === 'thinking_delta').map(e => e.delta).join(''),
    'First summary\n\nSecond summary',
    'Muse inserts \\n\\n between summary.0 and summary.1 and never duplicates on item/completed'
  );

  // 4. Pi: consecutive thinking_delta blocks with distinct contentIndex get separated cleanly
  const fakePi = makeFakeBin(tmp, 'pi', `
    const rl = require('node:readline').createInterface({ input: process.stdin });
    rl.on('line', line => {
      const m = JSON.parse(line);
      if (m.type === 'prompt') {
        console.log(JSON.stringify({ type: 'message_start', message: { role: 'assistant' } }));
        console.log(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 0, delta: 'Block 0' } }));
        console.log(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'thinking_delta', contentIndex: 1, delta: 'Block 1' } }));
        console.log(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Pi answer' } }));
        console.log(JSON.stringify({ type: 'agent_settled' }));
      }
    });
  `);
  const piEvents = [];
  await pi.runTurn({
    cwd: tmp, promptText: 'hi', accessMode: 'full',
    env: { ...process.env, HOME: tmp, CHATTERING_V2_DATA_DIR: path.join(tmp, 'pi-v2'), CHATTERING_PI: fakePi },
  }, ev => piEvents.push(ev)).done;
  assert.equal(
    piEvents.filter(e => e.kind === 'thinking_delta').map(e => e.delta).join(''),
    'Block 0\n\nBlock 1'
  );
  void claudeArgLog;
});
