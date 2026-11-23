'use strict';
// Unit and integration tests for Antigravity dual-stream event translation
// (`harness/agy-events.js`), composer completion (`harness/agy-composer.js`),
// and hosted run coordination (`harness/agy-runs.js` + `harness/agy-host.js`).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createAgyTranslator, modelsOfAgy, resolveAgyModel, parseAgyUsage } = require('../harness/agy-events.js');
const { createAgyComposer } = require('../harness/agy-composer.js');
const { createAgyRuns } = require('../harness/agy-runs.js');
const agyHost = require('../harness/agy-host.js');
const agyTranscript = require('../harness/agy-transcript.js');

const FAKE_AGY = path.join(__dirname, 'fixtures', 'fake-agy.js');

test('createAgyTranslator merges stream-json token deltas with .db-wal thinking and tool output without duplication', () => {
  const tr = createAgyTranslator({ model: 'gemini-3.1-pro-high', cwd: '/tmp/proj' });
  const events = [];
  const cid = '11111111-2222-4333-8444-555555555555';

  events.push(...tr.feedLine(JSON.stringify({ event: 'init', conversation_id: cid, init: { model: 'gemini-3.1-pro-high', cwd: '/tmp/proj' } })));
  assert.equal(tr.info.sessionId, cid);

  // Sideband thinking grows incrementally on step 1
  events.push(...tr.feedLiveStep({
    step: { idx: 1, kind: 'model', state: 'generating', think: 'First I inspect' },
  }));
  events.push(...tr.feedLiveStep({
    step: { idx: 1, kind: 'model', state: 'generating', think: 'First I inspect the schema.' },
  }));

  // Sideband live command execution starts immediately even with empty stdout, then streams stdout
  events.push(...tr.feedLiveStep({
    step: {
      idx: 2,
      kind: 'tool',
      state: 'running',
      callId: 'cmd-1',
      rawName: 'run_command',
      rawArgs: { CommandLine: 'npm test', toolSummary: 'Run unit tests' },
      tool: { name: 'bash', summary: 'Run unit tests', text: 'npm test' },
      out: '',
    },
  }));
  events.push(...tr.feedLiveStep({
    step: {
      idx: 2,
      kind: 'tool',
      state: 'running',
      callId: 'cmd-1',
      rawName: 'run_command',
      rawArgs: { CommandLine: 'npm test', toolSummary: 'Run unit tests' },
      tool: { name: 'bash', summary: 'Run unit tests', text: 'npm test' },
      out: 'ok 1\nok 2\n',
    },
  }));

  // Reactive-wakeup background task running while foreground step is null
  events.push(...tr.feedLiveStep({ step: null }, [{ pid: 4242, command: 'uv run python verify.py', out: 'epoch 1\n' }]));
  events.push(...tr.feedLiveStep({ step: null }, [{ pid: 4242, command: 'uv run python verify.py', out: 'epoch 1\nepoch 2\n' }]));
  events.push(...tr.feedLiveStep({ step: null }, []));

  // Primary stream-json assistant deltas on step 3
  events.push(...tr.feedLine(JSON.stringify({ event: 'step_update', step_update: { step_index: 3, conversation_id: cid, step_type: 'agent_response', state: 'ACTIVE', text_delta: 'All ' } })));
  events.push(...tr.feedLine(JSON.stringify({ event: 'step_update', step_update: { step_index: 3, conversation_id: cid, step_type: 'agent_response', state: 'DONE', text_delta: 'green!' } })));

  // Final result
  events.push(...tr.feedLine(JSON.stringify({
    event: 'result',
    result: {
      conversation_id: cid,
      status: 'SUCCESS',
      response: 'All green!',
      usage: { input_tokens: 1000, output_tokens: 20, cache_read_tokens: 500 },
    },
  })));

  const thinkDeltas = events
    .filter(e => e.type === 'message_update' && e.assistantMessageEvent?.type === 'thinking_delta')
    .map(e => e.assistantMessageEvent.delta);
  assert.deepEqual(thinkDeltas, ['First I inspect', ' the schema.']);

  const textDeltas = events
    .filter(e => e.type === 'message_update' && e.assistantMessageEvent?.type === 'text_delta')
    .map(e => e.assistantMessageEvent.delta);
  assert.deepEqual(textDeltas, ['All ', 'green!']);

  const toolStarts = events.filter(e => e.type === 'tool_execution_start');
  assert.deepEqual(toolStarts.map(e => [e.toolCallId, e.toolName, e.args.command]), [
    ['cmd-1', 'bash', 'npm test'],
    ['bg:4242', 'background task', 'uv run python verify.py'],
  ]);

  const toolUpdates = events.filter(e => e.type === 'tool_execution_update');
  assert.equal(toolUpdates.length, 3);
  assert.equal(toolUpdates[0].partialResult.content[0].text, 'ok 1\nok 2\n');
  assert.equal(toolUpdates[2].partialResult.content[0].text, 'epoch 1\nepoch 2\n');

  const toolEnds = events.filter(e => e.type === 'tool_execution_end').map(e => e.toolCallId);
  assert.deepEqual(toolEnds, ['bg:4242', 'cmd-1']);

  const agentEnd = events.find(e => e.type === 'agent_end');
  assert.ok(agentEnd);
  assert.equal(agentEnd.usage.totalTokens, 1520);
});

test('createAgyTranslator prevents stale .db-wal snapshots from re-opening closed steps and preserves parallel tool calls', () => {
  const tr = createAgyTranslator({ model: 'gemini-3.1-pro-high', cwd: '/tmp/proj' });
  const cid = '22222222-3333-4444-8555-666666666666';
  const events = [];

  events.push(...tr.feedLine(JSON.stringify({ event: 'init', conversation_id: cid, init: { model: 'gemini-3.1-pro-high', cwd: '/tmp/proj' } })));
  // Step 5: model streams commentary and finishes via stream-json
  events.push(...tr.feedLine(JSON.stringify({ event: 'step_update', step_update: { step_index: 5, conversation_id: cid, step_type: 'agent_response', state: 'ACTIVE', text_delta: 'Checking files...' } })));
  events.push(...tr.feedLine(JSON.stringify({ event: 'step_update', step_update: { step_index: 5, conversation_id: cid, step_type: 'agent_response', state: 'DONE', text_delta: '\n' } })));

  // Steps 6, 7, 8: three parallel tool calls start concurrently
  events.push(...tr.feedLine(JSON.stringify({ event: 'step_update', step_update: { step_index: 6, conversation_id: cid, step_type: 'tool', state: 'ACTIVE', tool_name: 'read_file', tool_info: { id: 'c6', parameters: { Path: '/tmp/proj/a.js' } } } })));
  events.push(...tr.feedLine(JSON.stringify({ event: 'step_update', step_update: { step_index: 7, conversation_id: cid, step_type: 'tool', state: 'ACTIVE', tool_name: 'read_file', tool_info: { id: 'c7', parameters: { Path: '/tmp/proj/b.js' } } } })));
  events.push(...tr.feedLine(JSON.stringify({ event: 'step_update', step_update: { step_index: 8, conversation_id: cid, step_type: 'tool', state: 'ACTIVE', tool_name: 'run_command', tool_info: { id: 'c8', parameters: { CommandLine: 'npm test' } } } })));

  // Lagging .db-wal still shows step 5 as generating: MUST emit nothing!
  const staleModel = tr.feedLiveStep({ step: { idx: 5, kind: 'model', state: 'generating', think: 'late thought', text: 'Checking files...' } });
  assert.deepEqual(staleModel, [], 'stale WAL model snapshot must not re-open step 5 after tools started');

  // Parallel tools finish out of order (7, then 6 with error, then 8)
  events.push(...tr.feedLine(JSON.stringify({ event: 'step_update', step_update: { step_index: 7, conversation_id: cid, step_type: 'tool', state: 'DONE', tool_name: 'read_file', tool_info: { id: 'c7', output: 'file b' } } })));
  events.push(...tr.feedLine(JSON.stringify({ event: 'step_update', step_update: { step_index: 6, conversation_id: cid, step_type: 'tool', state: 'ERROR', tool_name: 'read_file', tool_info: { id: 'c6', error: 'ENOENT' } } })));
  events.push(...tr.feedLine(JSON.stringify({ event: 'step_update', step_update: { step_index: 8, conversation_id: cid, step_type: 'tool', state: 'DONE', tool_name: 'run_command', tool_info: { id: 'c8', output: 'tests ok' } } })));

  // Stale WAL for already-closed tool 8 must emit nothing
  const staleTool = tr.feedLiveStep({ step: { idx: 8, kind: 'tool', state: 'running', callId: 'c8', rawName: 'run_command', out: 'late chunk' } });
  assert.deepEqual(staleTool, [], 'closed tool must ignore stale WAL output');

  const ends = events.filter(e => e.type === 'tool_execution_end');
  assert.equal(ends.length, 3, 'each parallel tool ends exactly once (never prematurely closed)');
  assert.deepEqual(
    ends.map(e => [e.toolCallId, e.result.content[0].text, e.isError]),
    [
      ['c7', 'file b', false],
      ['c6', 'ENOENT', true],
      ['c8', 'tests ok', false],
    ]
  );

  // Result ends run; any late WAL snapshot after result emits nothing
  events.push(...tr.feedLine(JSON.stringify({ event: 'result', result: { conversation_id: cid, status: 'SUCCESS', response: 'Done.' } })));
  assert.deepEqual(tr.feedLiveStep({ step: { idx: 9, kind: 'model', state: 'generating', think: 'after end' } }), []);
});

test('modelsOfAgy, resolveAgyModel, parseAgyUsage, and createAgyComposer structure Antigravity menus & completions', async () => {
  const models = modelsOfAgy([
    { id: 'gemini-3.1-pro-high', label: 'Gemini 3.1 Pro (High)' },
    { id: 'gemini-3.1-pro-low', label: 'Gemini 3.1 Pro (Low)' },
    { id: 'claude-opus-4-6-thinking', label: 'Claude Opus 4.6 (Thinking)' },
    { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6' },
  ], { defaultModelLabel: 'Gemini 3.1 Pro (High)' });

  const gemPro = models.find(m => m.id === 'gemini-3.1-pro');
  assert.ok(gemPro, 'Gemini 3.1 Pro grouped into one family');
  assert.equal(gemPro.isDefault, true);
  assert.deepEqual(gemPro.efforts.map(e => e.effort), ['low', 'high']);

  const resolvedLow = resolveAgyModel(models, 'gemini-3.1-pro', 'low');
  assert.equal(resolvedLow.modelArg, 'gemini-3.1-pro-low');
  assert.equal(resolvedLow.effortArg, null);

  const opus = models.find(m => m.id === 'claude-opus-4-6-thinking');
  assert.ok(opus && opus.efforts.some(e => e.effort === 'max'));
  const resolvedOpus = resolveAgyModel(models, 'claude-opus-4-6-thinking', 'max');
  assert.equal(resolvedOpus.modelArg, 'claude-opus-4-6-thinking');
  assert.equal(resolvedOpus.effortArg, 'max');

  const usage = parseAgyUsage({
    groups: [
      { name: 'Gemini Models', buckets: [{ window: '5h', remaining_fraction: 0.82, reset_time: '2026-11-22T04:00:00Z' }] },
    ],
  });
  assert.ok(usage);
  assert.equal(usage.primary.usedPercent, 18);
  assert.match(usage.text, /18% of 5h/);

  const comp = createAgyComposer({
    models: async () => models,
    skills: async () => [{ name: 'workshop', description: 'CAD verification' }],
    fileSearch: async q => [{ path: 'src/' + q + '.js', isDir: false }],
  });
  const cmds = await comp.commands();
  assert.ok(cmds.some(c => c.name === 'plan'));
  assert.ok(cmds.some(c => c.name === 'workshop'));

  const mComp = await comp.complete({ clientId: 'c1', text: '/model gem', cursor: 10, model: 'gemini-3.1-pro' });
  assert.ok(mComp.items.some(i => i.value.includes('gemini-3.1-pro')));

  const atComp = await comp.complete({ clientId: 'c1', text: 'check @app', cursor: 10 });
  assert.ok(atComp.items.some(i => i.value.includes('src/app.js')));
});

test('createAgyRuns drives Turn 1 start, Turn 2 resume, follow-up queue, and clean abort via fake-agy', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-runs-home-'));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-runs-work-'));
  t.after(() => {
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
  });

  const index = {};
  const headlessRuns = new Map();
  const agentRunJobs = new Map();
  const prefStore = new Map();
  const forwarded = [];

  const env = { ...process.env, HOME: home, CHATTERING_AGY: FAKE_AGY };
  const actor = {
    op: async (name, a, b) => {
      if (name === 'agy.menus') return agyHost.menus({ ...a, bin: FAKE_AGY, env });
      if (name === 'agy.run.start') return agyHost.start({ ...a, bin: FAKE_AGY, env });
      if (name === 'agy.run.read') return agyHost.read(a, b);
      if (name === 'agy.run.stop') return agyHost.stop(a);
      throw new Error('unexpected op: ' + name);
    },
  };

  const indexFile = absDb => {
    const parsed = agyTranscript.parseAgyConversation(absDb);
    const key = 'agy:' + path.basename(absDb);
    index[key] = {
      source: 'agy',
      sessionId: parsed.meta.sessionId,
      cwd: parsed.meta.cwd || work,
      ctx: parsed.meta.ctx || null,
      messages: parsed.messages,
    };
    return key;
  };

  const runs = createAgyRuns({
    index,
    headlessRuns,
    agentRunJobs,
    prefs: {
      get: k => prefStore.get(k) || {},
      set: (k, v) => prefStore.set(k, { ...(prefStore.get(k) || {}), ...v }),
    },
    actorOfPrincipal: () => actor,
    ensureAgySettings: async () => {},
    prepareAgyTurnHooks: async () => null,
    agyLiveDirFor: () => path.join(home, 'live'),
    agyMenusFor: cwd => actor.op('agy.menus', { cwd }),
    sessionPathsFor: key => ({
      entry: index[key],
      sessionPath: path.join(home, '.gemini', 'antigravity-cli', 'conversations', key.slice(4)),
      cwd: index[key].cwd,
    }),
    jobChanged: () => {},
    runEventForwarder: job => ev => forwarded.push({ jobId: job.id, ev }),
    reindexIfChanged: async key => {
      const dbFile = path.join(home, '.gemini', 'antigravity-cli', 'conversations', key.slice(4));
      indexFile(dbFile);
    },
    refreshUsageForKey: () => {},
    endLiveRunTail: () => {},
    broadcastRunFinal: () => {},
    speakRunDone: () => {},
    recordAuthorship: () => {},
    indexNewSessionFile: async dbFile => indexFile(dbFile),
  });

  // Turn 1: start new conversation
  const started = await runs.start({
    folder: work,
    message: 'Hello Antigravity!',
    principal: { user: { id: 'u1', name: 'Maxime' } },
    model: 'gemini-3.1-pro',
    effort: 'low',
    access: 'full',
    describeStartFolder: async raw => ({ exists: true, path: raw, display: raw }),
  });
  assert.match(started.key, /^agy:[0-9a-f-]{36}\.db$/);
  const sessionPath = path.join(home, '.gemini', 'antigravity-cli', 'conversations', started.key.slice(4));
  await headlessRuns.get(sessionPath)?.completion;

  assert.equal(started.job.status, 'done');
  assert.match(started.job.lastAssistantText, /Answered by gemini-3\.1-pro-low/);
  assert.ok(forwarded.some(x => x.ev.type === 'message_update' && x.ev.assistantMessageEvent?.type === 'thinking_delta'), 'captured live thinking_delta from SQLite WAL');
  assert.ok(forwarded.some(x => x.ev.type === 'message_update' && x.ev.assistantMessageEvent?.type === 'text_delta'), 'captured live text_delta from stream-json');

  // Turn 2: resume existing conversation
  const job2 = await runs.send(started.key, {
    message: 'Second turn question',
    principal: { user: { id: 'u1', name: 'Maxime' } },
  });
  await headlessRuns.get(sessionPath)?.completion;
  assert.equal(job2.status, 'done');
  assert.equal(index[started.key].messages.filter(m => m.role === 'user').length, 2);

  // Turn 3: slow run + clean abort
  const slowJob = await runs.send(started.key, {
    message: 'SLOW_TEST please wait',
    principal: { user: { id: 'u1', name: 'Maxime' } },
  });
  await new Promise(r => setTimeout(r, 220));
  const active = headlessRuns.get(sessionPath);
  assert.ok(active && active.handle, 'slow run is active');
  await active.handle.abort();
  await active.completion;
  assert.equal(slowJob.status, 'done');
  assert.equal(slowJob.statusText, 'stopped');
});
