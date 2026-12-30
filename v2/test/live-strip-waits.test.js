'use strict';
// What the live line says when nothing streams, and how a step that is still
// being written reads, for harnesses that do and do not stream arguments.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

let ls;
test.before(async () => {
  ls = await import(pathToFileURL(path.join(__dirname, '../ui/live-strip.js')).href);
});

const T0 = Date.parse('2026-12-27T20:00:00Z');
const running = (agentId, blocks, extra = {}) => ({
  id: 'n', agentId, status: 'running', createdAt: new Date(T0).toISOString(),
  updatedAt: new Date(T0 + 2000).toISOString(), blocks, ...extra,
});

test('silent waits say what is happening and why nothing shows yet', () => {
  const thinking = [{ kind: 'thinking', text: 'I will write parser.js now.' }];
  const now = T0 + 33000;

  const agy = ls.summarizeRunningNode(running('agy', thinking), now, new Map(),
    { phase: 'buffering', keepaliveCount: 2, lastDeltaAt: T0 + 2000, phaseSince: T0 + 2000 });
  assert.match(agy.summaryText, /writing next step · 31s · shown when complete · connection alive/);

  const codex = ls.summarizeRunningNode(running('codex', thinking), now, new Map(), null);
  assert.match(codex.summaryText, /writing next step · 31s · shown when complete/);
  assert.doesNotMatch(codex.summaryText, /connection alive/, 'no keep-alive claim without evidence');

  const pi = ls.summarizeRunningNode(running('pi', thinking), now, new Map(), null);
  assert.match(pi.summaryText, /writing next step · 31s/);
  assert.doesNotMatch(pi.summaryText, /shown when complete/, 'Pi streams arguments; no such caveat');

  const asking = ls.summarizeRunningNode(running('agy', []), T0 + 4000, new Map(), { phase: 'request', phaseSince: T0 + 1000 });
  assert.match(asking.summaryText, /waiting for the model · 3s/);

  const sentence = ls.describeQuietWait({ node: running('agy', thinking), activity: { phase: 'buffering', keepaliveCount: 1 }, now, quietMs: 31000, waitMs: 33000, blocksCount: 1 });
  assert.equal(sentence, 'The model is writing its next step · 31s. Antigravity sends a step only once it is complete, so it appears all at once. The connection is alive.');
  assert.equal(ls.describeQuietWait({ node: running('claude', thinking), activity: null, now, quietMs: 8000, waitMs: 9000, blocksCount: 1 }),
    'The model is working on its next step · 8s.');
});

test('a step being written reads "writing…" and counts from its first piece; a complete one "ready to run"', () => {
  const now = T0 + 12500;
  const writing = running('pi', [{ kind: 'tool', callId: 'w', name: 'write', phase: 'args', argsStartedAt: T0 + 2000, rawArgs: '{"path":"a.md","content":"# Title\\n\\nline\\nline\\n', args: {}, done: false }]);
  const w = ls.summarizeRunningNode(writing, now, new Map(), null);
  assert.match(w.summaryText, /⚙ write · writing… · 4 lines · 10s/);

  const ready = running('agy', [{ kind: 'tool', callId: 'r', name: 'write_to_file', phase: 'ready', argsStartedAt: T0 + 12000, args: { TargetFile: '/p/a.js', CodeContent: 'x' }, done: false }]);
  const r = ls.summarizeRunningNode(ready, now, new Map(), null);
  assert.match(r.summaryText, /⚙ write_to_file · ready to run · 0s/);
});
