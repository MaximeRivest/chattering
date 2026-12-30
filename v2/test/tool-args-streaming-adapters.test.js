'use strict';
// Pi and Claude Code pass on the arguments a model is writing as pieces with
// their offset (`argsDelta`/`argsOffset`): joined in order they must give
// exactly what the model wrote, with no piece sent twice, and the complete
// call must follow.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const claude = require('../hands/adapters/claude.js');
const pi = require('../hands/adapters/pi.js');

function makeFakeBin(dir, name, jsBody) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!${process.execPath}\n'use strict';\n${jsBody}\n`, { mode: 0o755 });
  return file;
}

const RAW = JSON.stringify({ path: 'notes/plan.md', content: Array.from({ length: 40 }, (_, i) => `- step ${i}: do the thing carefully`).join('\n') });
const PIECES = [];
for (let i = 0; i < RAW.length; i += 97) PIECES.push(RAW.slice(i, i + 97));

function joinPieces(events, callIds) {
  let text = '';
  for (const ev of events) {
    if (ev.kind !== 'tool_args_delta' || !callIds.includes(ev.callId) || typeof ev.argsDelta !== 'string') continue;
    assert.equal(ev.argsOffset, text.length, 'each piece starts where the previous one ended');
    text += ev.argsDelta;
  }
  return text;
}

test('Pi sends the arguments being written as contiguous pieces, then the complete call', { timeout: 15000 }, async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-pi-args-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const fakePi = makeFakeBin(tmp, 'pi', `
    const send = e => console.log(JSON.stringify(e));
    const pieces = ${JSON.stringify(PIECES)};
    process.stdin.once('data', async () => {
      send({ type: 'message_start', message: { role: 'assistant' } });
      send({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_start', contentIndex: 0, toolCall: { id: 'call_pi_1', name: 'write' } } });
      for (const p of pieces) {
        send({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_delta', contentIndex: 0, delta: p } });
        await new Promise(r => setTimeout(r, 20));
      }
      send({ type: 'message_update', assistantMessageEvent: { type: 'toolcall_end', contentIndex: 0, toolCall: { id: 'call_pi_1', name: 'write', arguments: JSON.parse(pieces.join('')) } } });
      send({ type: 'message_end', message: { role: 'assistant', stopReason: 'toolUse' } });
      send({ type: 'agent_end', willRetry: false });
      send({ type: 'agent_settled' });
    });
  `);
  const events = [];
  await pi.runTurn({ cwd: tmp, promptText: 'Write the plan', accessMode: 'full', piSessionDir: tmp, env: { ...process.env, CHATTERING_PI: fakePi } }, ev => events.push(ev)).done;

  const argEvents = events.filter(e => e.kind === 'tool_args_delta');
  assert.ok(argEvents.length >= 3, 'several pieces while writing');
  assert.ok(argEvents.every(e => typeof e.rawArgs !== 'string'), 'never the whole text again while streaming');
  assert.equal(joinPieces(events, ['call_pi_1']), RAW, 'the pieces join into exactly what the model wrote');
  const ready = argEvents.at(-1);
  assert.equal(ready.phase, 'ready');
  assert.deepEqual(ready.args, JSON.parse(RAW), 'the complete call follows');
});

test('Claude Code sends the arguments being written as contiguous pieces, then the tool start', { timeout: 15000 }, async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-claude-args-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const fakeHome = path.join(tmp, 'home');
  fs.mkdirSync(fakeHome, { recursive: true });
  const fakeClaude = makeFakeBin(tmp, 'claude', `
    const pieces = ${JSON.stringify(PIECES)};
    const send = e => console.log(JSON.stringify(e));
    const rl = require('readline').createInterface({ input: process.stdin });
    rl.on('line', async line => {
      const m = JSON.parse(line);
      if (m.type === 'control_request') {
        send({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } });
      } else if (m.type === 'user') {
        send({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_1', name: 'Write' } } });
        for (const p of pieces) {
          send({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: p } } });
          await new Promise(r => setTimeout(r, 20));
        }
        send({ type: 'stream_event', event: { type: 'content_block_stop', index: 0 } });
        send({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'File written' }] } });
        send({ type: 'stream_event', event: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Written.' } } });
        send({ type: 'result', subtype: 'success', session_id: 'c-args-1' });
        process.exit(0);
      }
    });
  `);
  const events = [];
  await claude.runTurn({ cwd: tmp, promptText: 'Write the plan', accessMode: 'full', env: { ...process.env, HOME: fakeHome, CHATTERING_CLAUDE: fakeClaude } }, ev => events.push(ev)).done;

  const argEvents = events.filter(e => e.kind === 'tool_args_delta');
  assert.ok(argEvents.length >= 3, 'several pieces while writing');
  assert.ok(argEvents.every(e => typeof e.rawArgs !== 'string'), 'never the whole text again while streaming');
  const streamed = joinPieces(events, ['toolu_1']);
  assert.ok(RAW.startsWith(streamed) && streamed.length > RAW.length * 0.7, 'the pieces are an exact prefix of what the model wrote');
  const start = events.find(e => e.kind === 'tool_start' && e.callId === 'toolu_1');
  assert.ok(start, 'the tool start follows');
  assert.deepEqual(start.args, JSON.parse(RAW), 'with the complete arguments');
});
