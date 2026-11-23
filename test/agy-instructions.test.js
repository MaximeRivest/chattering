'use strict';
// What Chattering gives Antigravity's own program, through its hook
// (harness/agy-instructions.js, harness/agy-mode-hook.js; design/87):
// the attached context once, each mode switch once, in that order; files
// written before the context existed (a mode only) still read the same.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const ai = require('../harness/agy-instructions.js');
const modes = require('../agent-modes.js');
const { switchOf } = modes;

const PLAN = { key: 'plan', label: 'Plan', opener: 'Plan first.' };
const BUNDLE = '# Chattering attached context\n\n## robustai\n\nThe purpose: simplest solutions.';

test('the context, as given and as read back: what, how big, its words', () => {
  const text = ai.contextText(BUNDLE, { labels: ['robustai purpose', 'instructions'], tokens: 41.6 });
  assert.match(text, /^<!-- chattering-context \{/);
  assert.ok(text.includes(BUNDLE));
  // Antigravity puts its own line before what a hook said.
  const back = ai.contextOf('The following system message was injected by a PreInvocation hook:\n' + text);
  assert.deepEqual(back.labels, ['robustai purpose', 'instructions']);
  assert.equal(back.tokens, 42);
  assert.match(back.text, /^Given by Chattering/);
  assert.ok(back.text.endsWith('simplest solutions.'));
  // A mode switch is not a context, and a context is not a mode switch.
  assert.equal(ai.contextOf(modes.switchText(PLAN)), undefined);
  assert.equal(switchOf(text), undefined);
  assert.equal(ai.contextOf('plain words'), undefined);
});

test('the file: context before mode; v1 files (a mode only) read the same', () => {
  const file = ai.hookFile({ context: { id: 'c1', text: 'C' }, mode: { id: 'm1', text: 'M' } });
  assert.deepEqual(file, { v: 2, steps: [{ slot: 'context', id: 'c1', text: 'C' }, { slot: 'mode', id: 'm1', text: 'M' }] });
  assert.deepEqual(ai.hookFile({ mode: { id: 'm1', text: 'M' } }).steps.map(s => s.slot), ['mode']);
  assert.deepEqual(ai.hookFile({}), { v: 2, steps: [] });
  assert.deepEqual(ai.stepsOf({ id: 'm0', text: 'old mode' }), [{ slot: 'mode', id: 'm0', text: 'old mode' }]);
  // Out of order, unknown slots, empty words: kept to what can be given.
  assert.deepEqual(ai.stepsOf({ v: 2, steps: [{ slot: 'mode', id: 'm', text: 'M' }, { slot: 'x', id: 'x', text: 'X' }, { slot: 'context', id: 'c', text: '' }, null] }), [{ slot: 'mode', id: 'm', text: 'M' }]);
  assert.deepEqual(ai.stepsOf(null), []);
});

test('what is still to give: each slot once, a v1 record of a mode honoured', () => {
  const file = ai.hookFile({ context: { id: 'c1', text: 'C' }, mode: { id: 'm1', text: 'M' } });
  let r = ai.pendingSteps(file, '');
  assert.deepEqual(r.steps.map(s => s.slot), ['context', 'mode']);
  assert.deepEqual(r.sent, { context: 'c1', mode: 'm1' });
  r = ai.pendingSteps(file, JSON.stringify(r.sent));
  assert.deepEqual(r.steps, []);
  // Written by the earlier hook: the mode's id alone.
  r = ai.pendingSteps(file, 'm1\n');
  assert.deepEqual(r.steps.map(s => s.slot), ['context']);
  assert.deepEqual(r.sent, { mode: 'm1', context: 'c1' });
  // A new mode later: only it.
  r = ai.pendingSteps(ai.hookFile({ context: { id: 'c1', text: 'C' }, mode: { id: 'm2', text: 'M2' } }), JSON.stringify({ context: 'c1', mode: 'm1' }));
  assert.deepEqual(r.steps.map(s => s.id), ['m2']);
  // A record that cannot be read gives everything again rather than nothing.
  assert.deepEqual(ai.pendingSteps(file, '{broken').steps.length, 2);
});

test('the hook as Antigravity runs it: nothing outside Chattering; context and mode once, in order; then only what is new', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-instr-'));
  const hook = path.join(__dirname, '..', 'harness', 'agy-mode-hook.js');
  const run = env => JSON.parse(execFileSync(process.execPath, [hook], { input: '{"conversationId":"c","invocationNum":0}', env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' }));
  const said = out => (out.injectSteps || []).map(s => s.systemMessage.systemMessage);
  try {
    assert.deepEqual(run({}), {});
    const f = path.join(dir, 'agy.json');
    assert.deepEqual(run({ CHATTERING_MODE_FILE: f }), {}, 'no file yet');
    fs.writeFileSync(f, '{not json');
    assert.deepEqual(run({ CHATTERING_MODE_FILE: f }), {}, 'a broken file gives nothing');
    const context = { id: 'c1', text: ai.contextText(BUNDLE, { labels: ['robustai purpose'], tokens: 20 }) };
    fs.writeFileSync(f, JSON.stringify(ai.hookFile({ context, mode: { id: 'm1', text: modes.switchText(PLAN) } })));
    const first = said(run({ CHATTERING_MODE_FILE: f }));
    assert.equal(first.length, 2);
    assert.deepEqual(ai.contextOf(first[0]).labels, ['robustai purpose']);
    assert.equal(switchOf(first[1]).key, 'plan');
    assert.deepEqual(run({ CHATTERING_MODE_FILE: f }), {}, 'given once');
    // A mode switch later: the file keeps the context; only the mode goes.
    fs.writeFileSync(f, JSON.stringify(ai.hookFile({ context, mode: { id: 'm2', text: modes.switchText(null) } })));
    const next = said(run({ CHATTERING_MODE_FILE: f }));
    assert.equal(next.length, 1);
    assert.match(next[0], /no prompt mode from now on/);
    // Its record cannot be written: nothing is given (it would be at every call).
    const ro = path.join(dir, 'ro');
    fs.mkdirSync(ro);
    const g = path.join(ro, 'agy.json');
    fs.writeFileSync(g, JSON.stringify(ai.hookFile({ context })));
    fs.chmodSync(ro, 0o500);
    try { if (process.getuid && process.getuid() !== 0) assert.deepEqual(run({ CHATTERING_MODE_FILE: g }), {}); }
    finally { fs.chmodSync(ro, 0o700); }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
