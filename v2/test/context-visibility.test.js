'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { chromiumBinary, chromiumAvailable, CHROMIUM_TEST_FLAGS } = require('../../test/helpers/chromium.js');

const { normalizeUsage } = require('../protocol/schema.js');
const { renderUserPartsIntoPrompt, buildHandoffContext } = require('../protocol/handoff.js');
const agyTranscript = require('../hands/adapters/agy-transcript.js');
const { inspectConversationContext } = require('../hands/context-inspector.js');
const { inspectConversationTrace, inspectConversationTraceWire } = require('../hands/trace-engine.js');
const { MasterNotebook } = require('../brain/notebook.js');
const { AgentCoordinator } = require('../brain/coordinator.js');
const { createV2Server } = require('../brain/server.js');
const { createV2Bridge } = require('../brain/v1-bridge.js');

// ---- Minimal protobuf encoder for synthetic Antigravity SQLite test fixtures ----
function encodeVarint(n) {
  let v = BigInt(n);
  const bytes = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) b |= 0x80;
    bytes.push(b);
  } while (v > 0n);
  return Buffer.from(bytes);
}
function pbVarint(fieldNo, val) {
  return Buffer.concat([encodeVarint((fieldNo << 3) | 0), encodeVarint(val)]);
}
function pbBytes(fieldNo, buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8');
  return Buffer.concat([encodeVarint((fieldNo << 3) | 2), encodeVarint(b.length), b]);
}

function makeSyntheticAgyDb(dbPath) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER DEFAULT 0);
  `);
  const ws = pbBytes(1, 'file:///tmp/demo');
  db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run('main', pbBytes(1, ws));

  const insertStep = db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)');
  // idx 0: user input
  insertStep.run(0, 14, 3, Buffer.concat([pbVarint(1, 14), pbVarint(4, 3), pbBytes(19, pbBytes(1, 'Please analyze the big repo'))]));
  // idx 1: system hook message
  insertStep.run(1, 101, 3, Buffer.concat([pbVarint(1, 101), pbVarint(4, 3), pbBytes(114, pbBytes(1, 'The following system message was injected by a PreInvocation hook:\nChattering tools enabled.'))]));
  // idx 2: planner response #1 (480k cached + 12k new = 492k)
  const u1 = Buffer.concat([pbVarint(2, 12000), pbVarint(3, 1800), pbVarint(5, 480000), pbVarint(9, 1000), pbVarint(10, 800)]);
  insertStep.run(2, 15, 3, Buffer.concat([pbVarint(1, 15), pbVarint(4, 3), pbBytes(5, pbBytes(9, u1)), pbBytes(20, pbBytes(1, 'First analysis done.'))]));
  // idx 3: checkpoint / auto-compaction (step_type 23)
  const cpUsage = pbBytes(28, pbBytes(2, Buffer.concat([pbVarint(2, 3000), pbVarint(3, 5000), pbVarint(5, 505000)])));
  const cp30 = Buffer.concat([
    pbBytes(5, '<summary>\n### Task Overview\nCompacted summary of earlier work.\n</summary>'),
    pbVarint(12, 3),
    pbBytes(19, 'Please analyze the big repo'),
    pbBytes(19, 'Keep tests green'),
    pbBytes(21, 'task-1'),
  ]);
  insertStep.run(3, 23, 3, Buffer.concat([pbVarint(1, 23), pbVarint(4, 3), pbBytes(5, cpUsage), pbBytes(30, cp30)]));
  // idx 4: planner response #2 post-compaction (11k new + 4k cached = 15k)
  const u2 = Buffer.concat([pbVarint(2, 11000), pbVarint(3, 950), pbVarint(5, 4000), pbVarint(9, 400), pbVarint(10, 550)]);
  insertStep.run(4, 15, 3, Buffer.concat([pbVarint(1, 15), pbVarint(4, 3), pbBytes(5, pbBytes(9, u2)), pbBytes(20, pbBytes(1, 'Continuing cleanly post-compaction.'))]));

  // gen_metadata with real 512000 window + manifest
  const f1_9_10 = Buffer.concat([pbVarint(1, 15000), pbVarint(4, 512000)]);
  const f1 = Buffer.concat([pbBytes(4, u2), pbBytes(9, pbBytes(10, f1_9_10)), pbBytes(19, 'gemini-4-neon')]);
  const f46 = Buffer.concat([
    pbBytes(2, pbBytes(2, 'identity')),
    pbBytes(2, pbBytes(2, 'artifacts')),
    pbBytes(4, pbBytes(1, 'context_summary')),
  ]);
  const f57 = Buffer.concat([
    pbBytes(1, pbBytes(5, 'agy-customizations')),
    pbBytes(2, pbBytes(2, 'research')),
  ]);
  const f3 = Buffer.concat([pbVarint(6, 262144), pbBytes(28, 'gemini-4-neon-high'), pbBytes(46, f46), pbBytes(57, f57)]);
  const gmRow = Buffer.concat([pbBytes(1, f1), pbBytes(3, f3)]);
  db.prepare('INSERT INTO gen_metadata VALUES (?, ?, ?)').run(0, gmRow, gmRow.length);
  db.close();
}

test('normalizeUsage unifies all 5 harnesses accurately (additive vs inclusive cache, Pi cost object, legacy Agy cumulative)', () => {
  // 1. Pi RPC raw usage (additive cache + cost object)
  const piU = normalizeUsage({
    input: 2,
    output: 755,
    cacheRead: 86745,
    cacheWrite: 1025,
    totalTokens: 88527,
    cost: { input: 0.000008, output: 0.0151, cacheRead: 0.017349, cacheWrite: 0.005125, total: 0.037582 },
  }, { agentId: 'pi', modelId: 'anthropic/claude-opus-5-5', prevContextTokens: 70000 });
  assert.equal(piU.contextTokens, 87772);
  assert.equal(piU.inputNew, 2);
  assert.equal(piU.cacheRead, 86745);
  assert.equal(piU.cacheWrite, 1025);
  assert.equal(piU.output, 755);
  assert.equal(piU.cost, 0.037582);
  assert.equal(piU.contextDelta, 17772);
  assert.equal(piU.contextWindow, 200000);

  // 2. Codex nested usage (inclusive cache + modelContextWindow)
  const codexU = normalizeUsage({
    total: { totalTokens: 3228936, inputTokens: 3214180, cachedInputTokens: 3066880, outputTokens: 14756 },
    last: { totalTokens: 157193, inputTokens: 156889, cachedInputTokens: 156544, outputTokens: 304, reasoningOutputTokens: 170 },
    modelContextWindow: 258400,
  }, { agentId: 'codex', modelId: 'gpt-6-astra' });
  assert.equal(codexU.contextTokens, 156889);
  assert.equal(codexU.inputNew, 345);
  assert.equal(codexU.cacheRead, 156544);
  assert.equal(codexU.output, 304);
  assert.equal(codexU.thinking, 170);
  assert.equal(codexU.contextWindow, 258400);

  // 3. Claude snake_case usage (additive cache + thinking + modelUsage contextWindow)
  const claudeU = normalizeUsage({
    input_tokens: 12,
    cache_creation_input_tokens: 45700,
    cache_read_input_tokens: 10000,
    output_tokens: 310,
    output_tokens_details: { thinking_tokens: 120 },
    total_cost_usd: 0.366,
    modelUsage: { 'claude-opus-5-5': { contextWindow: 200000 } },
  }, { agentId: 'claude', modelId: 'claude-opus-5-5' });
  assert.equal(claudeU.contextTokens, 55712);
  assert.equal(claudeU.inputNew, 12);
  assert.equal(claudeU.cacheRead, 10000);
  assert.equal(claudeU.cacheWrite, 45700);
  assert.equal(claudeU.thinking, 120);
  assert.equal(claudeU.cost, 0.366);
  assert.equal(claudeU.contextWindow, 200000);

  // 4. Muse inclusive usage
  const museU = normalizeUsage({
    input_tokens: 168723,
    cache_read_tokens: 167284,
    output_tokens: 390,
    reasoning_tokens: 9,
  }, { agentId: 'muse', modelId: 'muse-wonder-1.0' });
  assert.equal(museU.contextTokens, 168723);
  assert.equal(museU.inputNew, 1439);
  assert.equal(museU.cacheRead, 167284);
  assert.equal(museU.thinking, 9);

  // 5. Legacy Antigravity cumulative result.usage is flagged `isCumulative` instead of fake 92M context
  const agyCum = normalizeUsage({
    input_tokens: 3744738,
    cache_read_tokens: 89044559,
    output_tokens: 519575,
    thinking_tokens: 166765,
  }, { agentId: 'agy', modelId: 'gemini-4-neon' });
  assert.equal(agyCum.isCumulative, true);
  assert.equal(agyCum.contextTokens, 0);
  assert.equal(agyCum.contextWindow, 512000);
});

test('context-bundle parts are rendered into prompts & handoff receipts carry inspectable preview', () => {
  const prompt = renderUserPartsIntoPrompt('Explain this bug', [
    { kind: 'context-bundle', label: 'Attached context (2)', text: '## Note A\nImportant decision.' },
  ]);
  assert.match(prompt, /<attached_context label="Attached context \(2\)">/);
  assert.match(prompt, /Important decision\./);
  assert.match(prompt, /Explain this bug/);

  const h = buildHandoffContext([
    {
      id: 'u1',
      kind: 'user',
      text: 'Check auth',
      parts: [{ kind: 'context-bundle', label: 'Attached context (1)', text: 'Auth uses cookie tokens.' }],
    },
    { id: 'a1', kind: 'assistant', agent_id: 'pi', model_label: 'Opus', text: 'Verified cookie auth.', blocks: [] },
  ], { targetAgentName: 'Antigravity' });
  assert.equal(h.turns.length, 2);
  assert.match(h.turns[0].text, /Auth uses cookie tokens\./);
  assert.ok(h.receipt.preview && h.receipt.preview.includes('Verified cookie auth.'));
});

test('Antigravity DB telemetry parses step_type 23 compaction, gen_metadata 512K window, and exact per-call context', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-agy-ctx-'));
  try {
    const dbPath = path.join(tmp, '11111111-2222-3333-4444-555555555555.db');
    makeSyntheticAgyDb(dbPath);

    const parsed = agyTranscript.parseAgyConversation(dbPath, { includeAllSystem: true });
    assert.equal(parsed.meta.agy.contextWindow, 512000);
    assert.equal(parsed.meta.agy.concreteModel, 'gemini-4-neon-high');
    assert.deepEqual(parsed.meta.agy.manifest.promptSections, ['identity', 'artifacts']);
    assert.deepEqual(parsed.meta.agy.manifest.skills, ['agy-customizations']);
    assert.deepEqual(parsed.meta.agy.manifest.subagents, ['research']);

    const comp = parsed.messages.find(m => m.role === 'compaction');
    assert.ok(comp);
    assert.equal(comp.beforeTokens, 508000);
    assert.equal(comp.afterTokens, 15000);
    assert.equal(comp.preservedUserCount, 2);
    assert.match(comp.text, /Compacted summary of earlier work/);

    const tel = agyTranscript.readTurnTelemetry(dbPath, -1);
    assert.equal(tel.usage.contextTokens, 15000);
    assert.equal(tel.usage.contextWindow, 512000);
    assert.equal(tel.usage.compacted, true);
    assert.equal(tel.usage.calls.length, 2);
    assert.equal(tel.usage.calls[0].contextTokens, 492000);
    assert.equal(tel.usage.calls[1].contextTokens, 15000);
    assert.equal(tel.compactions.length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('inspectConversationContext returns rich reports for Agy, Pi, Claude, Codex, and Muse', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-ctx-insp-'));
  try {
    // 1. Agy
    const agyDb = path.join(tmp, '11111111-2222-3333-4444-555555555555.db');
    makeSyntheticAgyDb(agyDb);
    const agyRep = await inspectConversationContext({ harness: 'agy', nativeSessionPath: agyDb });
    assert.equal(agyRep.contextTokens, 15000);
    assert.equal(agyRep.contextWindow, 512000);
    assert.equal(agyRep.compactions.length, 1);
    assert.equal(agyRep.system.fullSystemPromptAvailable, false);
    assert.ok(agyRep.system.sections.some(s => s.badge === 'PreInvocation hook'));
    assert.deepEqual(agyRep.system.manifest.skills, ['agy-customizations']);

    // 2. Pi (with prompt-capture wire + pending)
    const piDir = path.join(tmp, 'pi-agent');
    const spDir = path.join(piDir, 'cache', 'sysprompt');
    fs.mkdirSync(spDir, { recursive: true });
    const piSession = path.join(tmp, 'pi-sess.jsonl');
    fs.writeFileSync(piSession, [
      JSON.stringify({ type: 'session', id: 'pi-sid-1', cwd: tmp }),
      JSON.stringify({ type: 'message', id: 'm1', message: { role: 'user', content: [{ type: 'text', text: 'Hello Pi' }] } }),
      JSON.stringify({ type: 'message', id: 'm2', message: { role: 'assistant', provider: 'anthropic', model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Hi!' }], usage: { input: 5, cacheRead: 40000, cacheWrite: 1000, output: 120, cost: { total: 0.05 } } } }),
    ].join('\n') + '\n');
    fs.writeFileSync(path.join(spDir, 'pi-sid-1-wire.md'), '<!-- wire -->\nYou are Pi on the wire.');
    fs.writeFileSync(path.join(spDir, 'pi-sid-1-pending.md'), '<!-- pending -->\nYou are Pi pending.');
    const piRep = await inspectConversationContext({ harness: 'pi', nativeSessionId: 'pi-sid-1', nativeSessionPath: piSession, env: { ...process.env, PI_CODING_AGENT_DIR: piDir } });
    assert.equal(piRep.contextTokens, 41005);
    assert.equal(piRep.costUsd, 0.05);
    assert.equal(piRep.system.fullSystemPromptAvailable, true);
    assert.ok(piRep.system.sections.some(s => s.badge === 'wire' && s.text.includes('You are Pi on the wire.')));
    assert.ok(piRep.system.sections.some(s => s.badge.includes('pending')));

    // 3. Claude Code
    const claudeFile = path.join(tmp, 'claude.jsonl');
    fs.writeFileSync(claudeFile, [
      JSON.stringify({ type: 'api-request-shape', shapeHash: 'h1', shape: { system: [{ type: 'text', text: 'You are Claude Code.' }] } }),
      JSON.stringify({ type: 'api-request-blob', hash: 'b1', message: { role: 'user', content: [{ type: 'text', text: '<system-reminder>Follow AGENTS.md</system-reminder>' }] } }),
      JSON.stringify({ type: 'attachment', attachment: { type: 'skill_listing' } }),
      JSON.stringify({ type: 'cost-state', totalCostUSD: 0.25, modelUsage: { 'claude-opus-5-5': { contextWindow: 200000 } } }),
      JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Done' }], usage: { input_tokens: 10, cache_read_input_tokens: 25000, cache_creation_input_tokens: 500, output_tokens: 80 } } }),
    ].join('\n') + '\n');
    const claudeRep = await inspectConversationContext({ harness: 'claude', nativeSessionPath: claudeFile });
    assert.equal(claudeRep.contextTokens, 25510);
    assert.equal(claudeRep.contextWindow, 200000);
    assert.equal(claudeRep.costUsd, 0.25);
    assert.equal(claudeRep.system.fullSystemPromptAvailable, true);
    assert.ok(claudeRep.system.sections.some(s => s.text.includes('You are Claude Code.')));
    assert.ok(claudeRep.system.sections.some(s => s.text.includes('Follow AGENTS.md')));

    // 4. Codex
    const codexFile = path.join(tmp, 'rollout-codex.jsonl');
    fs.writeFileSync(codexFile, [
      JSON.stringify({ type: 'session_meta', payload: { model: 'gpt-6-astra', base_instructions: { text: 'You are Codex.' } } }),
      JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: '<skills_instructions>Skill A</skills_instructions>' }] } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 120000, cached_input_tokens: 118000, output_tokens: 400, reasoning_output_tokens: 150 }, model_context_window: 258400 } } }),
    ].join('\n') + '\n');
    const codexRep = await inspectConversationContext({ harness: 'codex', nativeSessionPath: codexFile });
    assert.equal(codexRep.contextTokens, 120000);
    assert.equal(codexRep.contextWindow, 258400);
    assert.equal(codexRep.breakdown.cacheRead, 118000);
    assert.equal(codexRep.breakdown.inputNew, 2000);
    assert.equal(codexRep.system.fullSystemPromptAvailable, true);

    // 5. Muse
    const museFile = path.join(tmp, 'session.jsonl');
    fs.writeFileSync(museFile, [
      JSON.stringify({ payload_type: 'runtime.session', payload: { kind: 'run', event: { kind: 'model_request_configured', base_instructions: 'You are Muse Code.' } } }),
      JSON.stringify({ payload_type: 'runtime.session', payload: { kind: 'run', event: { kind: 'context_block_diagnostic', block_id: 'rules_file', source: 'rules_file', text_bytes: 4000, lifecycle: 'session_start' } } }),
      JSON.stringify({ payload_type: 'runtime.session', payload: { kind: 'run', event: { kind: 'model_input_trace_recorded', bounded: { aggregates: [{ byte_count: 20000, logical_lane: { value: 'system_base' }, provider_wire_destination: { value: 'option:meta.instructions' } }] } } } }),
      JSON.stringify({ payload_type: 'runtime.session', payload: { kind: 'run', event: { kind: 'model_completed', model: 'muse-wonder-1.0', usage: { input_tokens: 90000, cache_read_tokens: 88000, output_tokens: 300, reasoning_tokens: 40 } } } }),
    ].join('\n') + '\n');
    const museRep = await inspectConversationContext({ harness: 'muse', nativeSessionPath: museFile });
    assert.equal(museRep.contextTokens, 90000);
    assert.equal(museRep.breakdown.cacheRead, 88000);
    assert.equal(museRep.breakdown.inputNew, 2000);
    assert.equal(museRep.system.fullSystemPromptAvailable, true);
    assert.equal(museRep.system.manifest.lanes.length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Coordinator persists live compaction blocks + normalized usage and standalone/v1-bridge context-inspect endpoints work with guest isolation', async () => {
  const nb = new MasterNotebook(':memory:');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-ctx-api-'));
  const agyDb = path.join(tmp, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.db');
  makeSyntheticAgyDb(agyDb);

  try {
    const fakeHands = {
      async call(op, args) {
        if (op === 'discover') return [];
        if (op === 'inspectConversationContext') return inspectConversationContext(args[0]);
        return null;
      },
      async startRun(spec, { onEvent, onDone }) {
        onEvent({ kind: 'native_session', sessionId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', sessionPath: agyDb });
        onEvent({ kind: 'usage', usage: { contextTokens: 492000, contextWindow: 512000, inputNew: 12000, cacheRead: 480000, output: 1800 } });
        onEvent({ kind: 'compaction', summary: 'Compacted summary.', beforeTokens: 508000, stepIdx: 3, preservedUserCount: 2, source: 'agy-checkpoint' });
        onEvent({ kind: 'usage', usage: { contextTokens: 15000, contextWindow: 512000, inputNew: 11000, cacheRead: 4000, output: 950, compacted: true } });
        onEvent({ kind: 'text_delta', delta: 'Continuing cleanly.' });
        onDone({ status: 'completed', nativeSessionId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', nativeSessionPath: agyDb, text: 'Continuing cleanly.', usage: { contextTokens: 15000, contextWindow: 512000, inputNew: 11000, cacheRead: 4000, output: 950, compacted: true } });
      },
    };

    const coord = new AgentCoordinator({ notebook: nb, hands: fakeHands });
    const conv = nb.createConversation({ title: 'Context test', cwd: tmp });
    await coord.sendMessage(conv.id, { text: 'Go', agentId: 'agy', modelId: 'gemini-4-neon', accessMode: 'full' });

    const snap = nb.getConversationSnapshot(conv.id);
    const asst = snap.nodes.find(n => n.kind === 'assistant');
    assert.ok(asst);
    assert.equal(asst.usage.contextTokens, 15000);
    assert.equal(asst.usage.contextWindow, 512000);
    assert.equal(asst.usage.compacted, true);
    const cmpBlock = asst.blocks.find(b => b.kind === 'compaction');
    assert.ok(cmpBlock);
    assert.equal(cmpBlock.beforeTokens, 508000);
    assert.equal(cmpBlock.afterTokens, 15000);

    // Test standalone HTTP endpoint
    const srv = createV2Server({ notebook: nb, hands: fakeHands, coordinator: coord });
    await new Promise(r => srv.server.listen(0, '127.0.0.1', r));
    const port = srv.server.address().port;
    try {
      const body = await new Promise((resolve, reject) => {
        http.get(`http://127.0.0.1:${port}/api/v2/conversations/${conv.id}/context-inspect`, res => {
          let d = '';
          res.on('data', c => { d += c; });
          res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(d) }));
        }).on('error', reject);
      });
      assert.equal(body.status, 200);
      assert.equal(body.json.report.contextTokens, 15000);
      assert.equal(body.json.report.contextWindow, 512000);
      assert.equal(body.json.report.compactions.length, 1);
    } finally {
      await srv.close();
    }

    // Test v1-bridge guest read-only isolation: guest sees MasterNotebook view, NOT owner's raw native DB
    const bridgeDb = path.join(tmp, 'bridge.db');
    let lastInspectSpec = null;
    const bridge = createV2Bridge({
      dbPath: bridgeDb,
      appDir: path.resolve(__dirname, '..', '..'),
      createHost: () => ({
        async call(op, ...args) {
          if (op === 'inspectConversationContext') {
            lastInspectSpec = args[0];
            return inspectConversationContext(args[0]);
          }
          return [];
        },
        stop() {},
      }),
      principalFor: id => ({
        user: id.user,
        guest: id.role === 'guest',
        walls: id.role === 'guest'
          ? { kind: 'sandbox', id: 'g1', launch: (f, a) => ({ file: f, args: a, env: {} }) }
          : null,
      }),
      isOwnerTier: id => id.role === 'owner',
      isGuestUser: id => id.role === 'guest',
      canAccessConversation: (_id, _c, right) => right === 'see',
    });
    try {
      const ownerConv = bridge.notebook.createConversation({ title: 'Shared RO', cwd: tmp, ownerId: 'owner', ownerAccount: 'maxime' });
      const uNode = bridge.notebook.createNode({ conversationId: ownerConv.id, parentId: null, kind: 'user', text: 'hi', setHead: true });
      const aNode = bridge.notebook.createNode({ conversationId: ownerConv.id, parentId: uNode.id, kind: 'assistant', agentId: 'agy', text: 'hello', usage: { contextTokens: 1234, contextWindow: 512000, inputNew: 1234, cacheRead: 0, output: 10 }, setHead: true });
      bridge.notebook.setNativeBinding({ conversationId: ownerConv.id, agentId: 'agy', accountId: 'default', osAccount: 'maxime', syncedNodeId: aNode.id, nativeSessionId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', nativeSessionPath: agyDb });

      let status = 0, payload = '';
      const urlObj = new URL(`http://127.0.0.1/api/v2/conversations/${ownerConv.id}/context-inspect`);
      const fakeReq = { method: 'GET', url: urlObj.pathname, headers: {} };
      const fakeRes = { writeHead(s) { status = s; }, end(b) { payload = String(b || ''); } };
      await bridge.handleRequest(fakeReq, fakeRes, urlObj, { role: 'guest', user: { id: 'guest-1' } });
      assert.equal(status, 200);
      assert.equal(lastInspectSpec.nativeSessionPath, ''); // owner's private .db was stripped for guest!
      const parsed = JSON.parse(payload);
      assert.equal(parsed.report.contextTokens, 1234);
    } finally {
      bridge.close();
    }
  } finally {
    nb.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

async function launchCdpPage(t, url) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-ctx-chrome-'));
  t.after(() => fs.rmSync(userDataDir, { recursive: true, force: true }));
  const proc = spawn(chromiumBinary(), [
    ...CHROMIUM_TEST_FLAGS,
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--window-size=1280,900',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  t.after(() => { try { proc.kill('SIGKILL'); } catch {} });

  const wsUrl = await new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => reject(new Error('Timed out waiting for Chromium: ' + stderr)), 15000);
    proc.stderr.on('data', d => {
      stderr += d.toString('utf8');
      const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderr);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    proc.on('exit', code => { clearTimeout(timer); reject(new Error(`Chromium exited (${code}): ${stderr}`)); });
  });
  const list = await (await fetch(wsUrl.replace(/^ws:/, 'http:').replace(/\/devtools\/browser\/.*$/, '/json/list'))).json();
  const target = list.find(x => x.type === 'page') || list[0];
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  t.after(() => { try { ws.close(); } catch {} });

  let seq = 1;
  const pending = new Map();
  const pageErrors = [];
  ws.onmessage = ev => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message));
      else p.resolve(msg.result);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      pageErrors.push(msg.params?.exceptionDetails?.text || 'Uncaught exception');
    }
  };
  const cdp = (method, params = {}) => new Promise((resolve, reject) => {
    const id = seq++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  await cdp('Page.enable');
  await cdp('Runtime.enable');
  await cdp('Page.navigate', { url });

  const evalJs = async expr => {
    const res = await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'JS eval failed');
    }
    return res.result ? res.result.value : undefined;
  };
  const waitFor = async (expr, timeoutMs = 8000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const v = await evalJs(`Boolean(${expr})`);
      if (v) return;
      await new Promise(r => setTimeout(r, 40));
    }
    throw new Error(`Timed out waiting for: ${expr}`);
  };
  return { evalJs, waitFor, pageErrors };
}

test('Real Chromium E2E: live context meter, inline compaction card, clickable handoff receipt, and 3-tab Context Inspector modal', async t => {
  if (!chromiumAvailable()) return t.skip('Chromium not installed');

  const nb = new MasterNotebook(':memory:');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-ctx-e2e-'));
  const agyDb = path.join(tmp, 'cccccccc-dddd-eeee-ffff-000000000001.db');
  makeSyntheticAgyDb(agyDb);

  const fakeHands = {
    async call(op, args) {
      if (op === 'discover') {
        return [{
          id: 'agy', connectionId: 'agy', agentId: 'agy', account: 'default',
          name: 'Antigravity', maker: 'Google', accountLabel: 'Antigravity', available: true,
          models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', group: 'Antigravity', efforts: ['low', 'medium', 'high'] }],
          defaultModelId: 'gemini-4-neon',
          capabilities: { streaming: { state: 'supported' }, full: { state: 'supported' }, look: { state: 'supported' }, ask: { state: 'supported' }, nativeContinue: { state: 'supported' } },
        }];
      }
      if (op === 'projectsList') return [];
      if (op === 'inspectConversationContext') return inspectConversationContext(args[0]);
      if (op === 'inspectConversationTrace') return inspectConversationTrace(args[0]);
      if (op === 'inspectConversationTraceWire') return inspectConversationTraceWire(args[0]);
      return null;
    },
    async startRun() {},
  };

  const coord = new AgentCoordinator({ notebook: nb, hands: fakeHands });
  const conv = nb.createConversation({ title: 'Agy Context E2E', cwd: tmp });
  const u1 = nb.createNode({ conversationId: conv.id, parentId: null, kind: 'user', text: 'Please analyze the big repo', setHead: true });
  const a1 = nb.createNode({
    conversationId: conv.id,
    parentId: u1.id,
    kind: 'assistant',
    status: 'completed',
    agentId: 'agy',
    modelId: 'gemini-4-neon',
    modelLabel: 'Gemini 4 Neon',
    text: 'Continuing cleanly post-compaction.',
    handoffReceipt: { summary: 'Caught up Antigravity on 2 earlier turns.', carriedTurns: 2, carriedChars: 1200, omissions: ['1 private reasoning block'], preview: '### User\nEarlier question\n\n### Earlier Answer\nEarlier reply' },
    blocks: [
      { kind: 'compaction', summary: '### Task Overview\nCompacted summary of earlier work.', beforeTokens: 508000, afterTokens: 15000, stepIdx: 3, preservedUserCount: 2, source: 'agy-checkpoint' },
      { kind: 'text', text: 'Continuing cleanly post-compaction.' },
    ],
    usage: { contextTokens: 15000, contextWindow: 512000, inputNew: 11000, cacheRead: 4000, output: 950, thinking: 400, compacted: true },
    setHead: true,
  });
  nb.setNativeBinding({
    conversationId: conv.id,
    agentId: 'agy',
    accountId: 'default',
    osAccount: '',
    syncedNodeId: a1.id,
    nativeSessionId: 'cccccccc-dddd-eeee-ffff-000000000001',
    nativeSessionPath: agyDb,
  });

  const srv = createV2Server({ notebook: nb, hands: fakeHands, coordinator: coord });
  await new Promise(r => srv.server.listen(0, '127.0.0.1', r));
  const port = srv.server.address().port;

  try {
    const { evalJs, waitFor, pageErrors } = await launchCdpPage(t, `http://127.0.0.1:${port}/`);
    await waitFor(`document.querySelector('[data-open-conv="${conv.id}"]')`);
    await evalJs(`document.querySelector('[data-open-conv="${conv.id}"]').click()`);
    await waitFor(`document.querySelector('.v2-inline-compact')`);

    // 1. Check composer context meter & per-turn usage button
    const meterText = await evalJs(`document.querySelector('[data-usage-meter]').textContent`);
    assert.match(meterText, /15K\/512K \(3%\)/);
    assert.match(meterText, /27% cached/);

    const turnUsageText = await evalJs(`document.querySelector('.turn-usage').textContent`);
    assert.match(turnUsageText, /ctx 15k/i);

    // 2. Check inline compaction card expands to show summary
    const compSummary = await evalJs(`document.querySelector('.v2-inline-compact > summary').textContent`);
    assert.match(compSummary, /Antigravity compacted/);
    assert.match(compSummary, /508K → 15K/);
    await evalJs(`document.querySelector('.v2-inline-compact > summary').click()`);
    const compBody = await evalJs(`document.querySelector('.v2-inline-compact .v2-compact-body').textContent`);
    assert.match(compBody, /Compacted summary of earlier work/);

    // 3. Click handoff receipt -> opens modal with carried-over preview
    await evalJs(`document.querySelector('[data-inspect-handoff]').click()`);
    await waitFor(`document.querySelector('.modal-pre')?.textContent.includes('Earlier question')`);
    await evalJs(`document.querySelector('[data-close-modal]').click()`);

    // 4. Click composer context meter -> opens full-workspace Trace Studio
    await evalJs(`document.querySelector('[data-usage-meter]').click()`);
    await waitFor(`document.querySelector('.ts-ctx-big')`);
    const heroText = await evalJs(`document.querySelector('.ts-ctx-big').textContent`);
    assert.match(heroText, /15K \/ 512K/);

    // Outline shows the PreInvocation hook injection section
    await waitFor(`document.querySelector('.ts-tree')?.textContent.includes('PreInvocation') || document.querySelector('.ts-tree')?.textContent.includes('hook') || document.querySelector('.ts-tree')?.textContent.includes('Injections')`);
    // Switch to Call Diff & Cache tab -> shows manifest skills, compaction & preserved intents
    await evalJs(`document.querySelector('[data-ts-tab="diff"]').click()`);
    await waitFor(`document.querySelector('.ts-detail-body')?.textContent.includes('Compaction #1')`);
    const diffText = await evalJs(`document.querySelector('.ts-detail-body').textContent`);
    assert.match(diffText, /agy-customizations/);
    assert.match(diffText, /Keep tests green/);

    assert.deepEqual(pageErrors, []);
  } finally {
    await srv.close();
    nb.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
