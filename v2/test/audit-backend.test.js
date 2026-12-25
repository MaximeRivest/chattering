'use strict';
// Regression tests for Chattering v2 Backend & Multi-User Audit fixes:
//   - #1 principal.account string extraction & repairEmptyOwnerAccounts
//   - #2 cross-OS-account native session isolation (never drive another user's file)
//   - #5 Muse Code (nativeContinue=unsupported) carries handoffTurns on Turn 2+
//   - #6 Branching/editing an earlier turn starts a clean branch instead of mutating tip session
//   - #7 External / live-terminal delta re-sync appends new turns without duplicating existing ones
//   - #17 UsageIndex parseV2Usage indexes v2 node usage with zero errors

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { MasterNotebook } = require('../brain/notebook.js');
const { AgentCoordinator } = require('../brain/coordinator.js');
const { capabilitySupported, capabilityUnsupported } = require('../protocol/schema.js');
const usageLib = require('../../usageanalytics.js');

function makeFakeHands({ nativeContinue = true } = {}) {
  const calls = [];
  let seq = 0;
  return {
    calls,
    async call(op) {
      if (op === 'discover') {
        return [{
          connectionId: 'mock:default',
          agentId: 'mock',
          account: 'default',
          accountLabel: 'Mock Agent',
          available: true,
          defaultModelId: 'mock-1',
          models: [{ id: 'mock-1', label: 'Mock 1' }],
          capabilities: {
            streaming: capabilitySupported('rpc'),
            images: capabilitySupported('rpc'),
            look: capabilitySupported('bwrap'),
            ask: capabilitySupported('rpc'),
            full: capabilitySupported('rpc'),
            nativeContinue: nativeContinue
              ? capabilitySupported('resume')
              : capabilityUnsupported('Uses MasterNotebook history'),
          },
        }];
      }
      return [];
    },
    async startRun(spec, handlers) {
      calls.push(spec);
      const sid = spec.nativeSessionId || `sess_${++seq}`;
      const spath = spec.nativeSessionPath || `/tmp/${sid}.jsonl`;
      setImmediate(() => {
        handlers.onEvent({ kind: 'native_session', sessionId: sid, sessionPath: spath });
        handlers.onEvent({ kind: 'text_delta', delta: `Reply #${calls.length}` });
        handlers.onEvent({ kind: 'usage', usage: { inputTokens: 120, outputTokens: 40, cost: 0.002 } });
        handlers.onDone({ status: 'completed', nativeSessionId: sid, nativeSessionPath: spath, text: `Reply #${calls.length}` });
      });
      return { started: true, runId: spec.runId };
    },
    abortRun: async () => ({ ok: true }),
    respondApproval: async () => ({ ok: true }),
  };
}

test('Audit #5: adapter with nativeContinue=unsupported (Muse) receives full handoffTurns on Turn 2+', async () => {
  const nb = new MasterNotebook(':memory:');
  const hands = makeFakeHands({ nativeContinue: false });
  const coord = new AgentCoordinator({ notebook: nb, hands });

  const conv = nb.createConversation({ title: 'Muse chat' });
  await coord.sendMessage(conv.id, {
    text: 'First question about elephants',
    targets: [{ agentId: 'mock', accountId: 'default', modelId: 'mock-1' }],
  });
  await new Promise(r => setTimeout(r, 30));

  await coord.sendMessage(conv.id, {
    text: 'Follow-up: how long do they live?',
    targets: [{ agentId: 'mock', accountId: 'default', modelId: 'mock-1' }],
  });
  await new Promise(r => setTimeout(r, 30));

  assert.equal(hands.calls.length, 2);
  assert.equal(hands.calls[1].nativeSessionId, null, 'must not pass unresumable sessionId');
  assert.ok(Array.isArray(hands.calls[1].handoffTurns) && hands.calls[1].handoffTurns.length === 2, 'Turn 2 must carry Turn 1 user+assistant history');
  assert.match(hands.calls[1].handoffTurns[0].text, /elephants/);
  nb.close();
});

test('Audit #6 & #2: branching from an earlier turn or switching OS account starts a clean session via handoffTurns', async () => {
  const nb = new MasterNotebook(':memory:');
  const handsLilly = makeFakeHands({ nativeContinue: true });
  const coordLilly = new AgentCoordinator({ notebook: nb, hands: handsLilly, osAccount: 'lilly' });

  const conv = nb.createConversation({ title: 'Branching test', ownerId: 'u_lilly', ownerAccount: 'lilly' });
  const r1 = await coordLilly.sendMessage(conv.id, {
    text: 'Turn 1',
    targets: [{ agentId: 'mock', accountId: 'default', modelId: 'mock-1' }],
  });
  await new Promise(r => setTimeout(r, 30));
  const a1 = r1.assistantNodes[0];

  // Linear Turn 2 from a1 -> warm native continuation on sess_1
  const r2 = await coordLilly.sendMessage(conv.id, {
    text: 'Turn 2 on main branch',
    targets: [{ agentId: 'mock', accountId: 'default', modelId: 'mock-1' }],
  });
  await new Promise(r => setTimeout(r, 30));
  const a2 = r2.assistantNodes[0];
  assert.equal(handsLilly.calls[1].nativeSessionId, 'sess_1', 'linear continuation reuses sess_1');

  // Branch from a1 AFTER Turn 2 already mutated sess_1 -> must NOT reuse sess_1!
  await coordLilly.sendMessage(conv.id, {
    text: 'Alternative Turn 2 branched from a1',
    parentId: a1.id,
    intent: 'branch',
    targets: [{ agentId: 'mock', accountId: 'default', modelId: 'mock-1' }],
  });
  await new Promise(r => setTimeout(r, 30));
  assert.equal(handsLilly.calls[2].nativeSessionId, null, 'branching from non-tip node must not mutate sess_1');
  assert.equal(handsLilly.calls[2].handoffTurns.length, 2, 'branch carries only Turn 1, never Turn 2');

  // Meanwhile continuing from a2 (still tip of sess_1) by ANOTHER OS account (Maxime, osAccount='')
  // must NOT drive Lilly's native session file!
  const handsMaxime = makeFakeHands({ nativeContinue: true });
  const coordMaxime = new AgentCoordinator({ notebook: nb, hands: handsMaxime, osAccount: '' });
  await coordMaxime.sendMessage(conv.id, {
    text: 'Maxime jumping into shared project chat',
    parentId: a2.id,
    intent: 'branch',
    targets: [{ agentId: 'mock', accountId: 'default', modelId: 'mock-1' }],
  });
  await new Promise(r => setTimeout(r, 30));
  assert.equal(handsMaxime.calls[0].nativeSessionId, null, 'Maxime must not drive Lilly native session');
  assert.equal(handsMaxime.calls[0].handoffTurns.length, 4, 'Maxime receives clean 4-node handoff');

  nb.close();
});

test('Audit #1 & #7 & #17: repairEmptyOwnerAccounts, external delta sync, and UsageIndex parseV2Usage', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-audit-'));
  try {
    const nb = new MasterNotebook(path.join(tmp, 'v2.db'));
    // Simulate Lilly row saved with empty owner_account
    const c = nb.createConversation({ title: 'Lilly chat', ownerId: 'u_lilly', ownerAccount: '' });
    assert.equal(c.ownerAccount, '');
    const fixed = nb.repairEmptyOwnerAccounts(uid => (uid === 'u_lilly' ? 'lilly' : ''));
    assert.equal(fixed, 1);
    assert.equal(nb.getConversation(c.id).ownerAccount, 'lilly');

    // Initial import + subsequent external CLI turn delta sync (#7)
    const entry = {
      sourceKey: 'agy:/var/lib/chattering/people/lilly/agy/abc.db',
      harness: 'agy',
      sourcePath: '/var/lib/chattering/people/lilly/agy/abc.db',
      altPaths: ['/home/lilly/.gemini/antigravity-cli/conversations/abc.db'],
      accountId: 'work',
      mtimeMs: 1000,
    };
    const imported = nb.importParsedConversation(entry, {
      meta: { sessionId: 'abc', cwd: '/home/lilly/Projects/demo' },
      isTree: false,
      messages: [
        { role: 'user', text: 'Hello in terminal' },
        { role: 'assistant', text: 'Hi back!', modelId: 'gemini-4' },
      ],
    }, { ownerId: 'u_lilly', ownerAccount: 'lilly' });

    // Both symlink path and canonical path are registered as owned by v2 (#15)
    const map = nb.getOwnedNativePathMap();
    assert.equal(map.byPath.get('/var/lib/chattering/people/lilly/agy/abc.db'), imported.id);
    assert.equal(map.byPath.get('/home/lilly/.gemini/antigravity-cli/conversations/abc.db'), imported.id);

    // Simulate user running Turn 2 inside interactive terminal -> delta sync appends only Turn 2!
    const delta = nb.syncParsedConversationDelta(imported.id, { ...entry, mtimeMs: 2000 }, {
      meta: { sessionId: 'abc', cwd: '/home/lilly/Projects/demo' },
      isTree: false,
      messages: [
        { role: 'user', text: 'Hello in terminal' },
        { role: 'assistant', text: 'Hi back!', modelId: 'gemini-4' },
        { role: 'user', text: 'Turn 2 from live terminal' },
        { role: 'assistant', text: 'Turn 2 reply from live terminal', modelId: 'gemini-4' },
      ],
    }, { ownerAccount: 'lilly' });
    assert.equal(delta.added, 2);
    const nodes = nb.getConversationNodes(imported.id);
    assert.equal(nodes.length, 4);
    assert.equal(nodes[3].text, 'Turn 2 reply from live terminal');
    assert.equal(nodes[3].accountId, 'work');

    // UsageIndex (#17): indexes v2 conversation nodes with zero errors and attributes to u_lilly
    nb.updateNode(nodes[3].id, { usage: { inputTokens: 1500, outputTokens: 500, cost: 0.015 } });
    const uIdx = usageLib.openUsageIndex(path.join(tmp, 'usage.db'));
    uIdx.readV2Nodes = async key => ({
      conv: nb.getConversation(key.slice(3)),
      nodes: nb.getConversationNodes(key.slice(3)),
    });
    const catalog = usageLib.loadPricingCatalog();
    await uIdx.updateFile('v2:' + imported.id, {
      source: 'v2',
      mtimeMs: 2000,
      size: 100,
      project: 'demo',
      firstTs: new Date(1000).toISOString(),
      createdBy: 'u_lilly',
    }, null, catalog);
    const st = uIdx.status();
    assert.equal(st.storedErrors, 0);
    assert.equal(st.indexedEvents, 1);
    const facts = uIdx.facts(0, Date.now() + 10000);
    assert.equal(facts.length, 1);
    assert.equal(facts[0].person, 'u_lilly');
    assert.equal(facts[0].estimatedCost, 0.015);
    nb.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('v2 restart recovery: structural version stays stable across recoverInterruptedRuns and preserves exact target', async () => {
  const { createV2Bridge } = require('../brain/v1-bridge.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-recov-'));
  try {
    const dbPath = path.join(tmp, 'v2.db');
    const bridge = createV2Bridge({ dbPath });
    try {
      const conv = bridge.notebook.createConversation({ title: 'Interrupted chat', cwd: tmp, ownerId: 'owner', modeKey: 'coding' });
      const u1 = bridge.notebook.createNode({ conversationId: conv.id, kind: 'user', text: 'Run long task' });
      const a1 = bridge.notebook.createNode({
        conversationId: conv.id,
        parentId: u1.id,
        kind: 'assistant',
        status: 'running',
        agentId: 'agy',
        accountId: 'default',
        modelId: 'gemini-4-neon-xhigh',
        modelLabel: 'Gemini 4 Neon',
        effort: 'max',
        meta: { accessMode: 'full' },
      });
      const before = bridge.getRecoveryInfo(conv.id);
      assert.equal(before.target.modelId, 'gemini-4-neon-xhigh');
      assert.equal(before.target.effort, 'max');
      assert.equal(before.modeKey, 'coding');

      // Simulate server restart: recoverInterruptedRuns flips a1 -> 'incomplete' (bumping updated_at)
      bridge.notebook.recoverInterruptedRuns();
      const afterBoot = bridge.getRecoveryInfo(conv.id);
      assert.equal(afterBoot.version, before.version, 'boot recovery must not invalidate structural recovery version');
      assert.equal(bridge.notebook.getNode(a1.id).status, 'incomplete');

      // Simulate user sending a brand-new message: structural version MUST change
      bridge.notebook.createNode({ conversationId: conv.id, parentId: a1.id, kind: 'user', text: 'New message' });
      const afterNewTurn = bridge.getRecoveryInfo(conv.id);
      assert.notEqual(afterNewTurn.version, before.version, 'adding a new turn must change structural recovery version');
    } finally {
      bridge.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Multi-user OS account Antigravity hook enrichment populates per-step model names and stop reasons', async () => {
  const { DatabaseSync } = require('node:sqlite');
  const personOps = require('../../person-ops.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-agy-hook-acct-'));
  const prevStateHome = process.env.XDG_STATE_HOME;
  try {
    const stateHome = path.join(tmp, 'state');
    process.env.XDG_STATE_HOME = stateHome;
    const sid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const convDir = path.join(tmp, 'conversations');
    fs.mkdirSync(convDir, { recursive: true });
    const dbFile = path.join(convDir, `${sid}.db`);

    // Build a minimal real-shaped Antigravity `.db` with step 0 (user) and step 1 (planner_response)
    const varint = n => {
      const out = [];
      let v = n;
      while (v >= 0x80) { out.push((v & 0x7f) | 0x80); v = Math.floor(v / 128); }
      out.push(v);
      return Buffer.from(out);
    };
    const lenField = (no, buf) => Buffer.concat([varint(no * 8 + 2), varint(buf.length), buf]);
    const intField = (no, n) => Buffer.concat([varint(no * 8), varint(n)]);
    const strField = (no, s) => lenField(no, Buffer.from(s, 'utf8'));

    const db = new DatabaseSync(dbFile);
    db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)');
    db.exec('CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB)');
    const userPayload = Buffer.concat([intField(1, 14), intField(4, 3), lenField(19, strField(2, 'Hello from Lilly'))]);
    const asstPayload = Buffer.concat([intField(1, 15), intField(4, 3), lenField(20, strField(1, 'Answer from Carbon'))]);
    db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)').run(0, 14, 3, userPayload);
    db.prepare('INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)').run(1, 15, 3, asstPayload);
    db.close();

    // Write hook state in this OS account's XDG_STATE_HOME/chattering/agy-live/<sid>.json
    const liveDir = path.join(stateHome, 'chattering', 'agy-live');
    fs.mkdirSync(liveDir, { recursive: true });
    fs.writeFileSync(path.join(liveDir, `${sid}.json`), JSON.stringify({
      v: 1,
      at: Date.now(),
      model: 'gemini-4-carbon-high',
      phase: 'idle',
      models: [[0, 'gemini-4-carbon-high']],
      stop: { reason: 'MAX_INVOCATIONS', error: '', idle: true, at: Date.now() },
    }));

    // 1. Verify v1 person-ops `agent.transcript` enriches assistant model & hookStop for non-owner OS accounts
    const v1Parsed = await personOps.call('agent.transcript', 'agy', dbFile, {});
    const v1Asst = v1Parsed.messages.find(m => m.role === 'assistant');
    assert.equal(v1Asst.model, 'gemini-4-carbon-high');
    assert.equal(v1Parsed.meta.agy.hookStop.reason, 'MAX_INVOCATIONS');

    // 2. Verify v2 external-sessions `parseExternalSessionFile` enriches modelId on imported turns
    const ext = require('../hands/external-sessions.js');
    const v2Parsed = await ext.parseExternalSessionFile('agy', dbFile, {});
    const v2Asst = v2Parsed.messages.find(m => m.role === 'assistant');
    assert.equal(v2Asst.modelId, 'gemini-4-carbon-high');
  } finally {
    if (prevStateHome === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = prevStateHome;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('syncParsedConversationDelta does not duplicate multi-step Pi turns or carried-over handoff entries, and appends genuine external turns cleanly', async () => {
  const nb = new MasterNotebook(':memory:');
  try {
    const conv = nb.createConversation({ title: 'Fanout test', cwd: '/tmp/proj', ownerId: 'u1', ownerAccount: '' });
    // Turn 1 on Agy
    const u1 = nb.createNode({ conversationId: conv.id, parentId: null, kind: 'user', text: 'First question', setHead: true });
    const a1 = nb.createNode({ conversationId: conv.id, parentId: u1.id, kind: 'assistant', agentId: 'agy', modelId: 'gemini-4-neon', modelLabel: 'Gemini 4 Neon', effort: 'deep', text: 'Agy answer 1', setHead: true });
    // Turn 2 fanned out to Agy (head) + Pi (sibling with handoff + 3 tool-call steps + final reply)
    const u2 = nb.createNode({ conversationId: conv.id, parentId: a1.id, kind: 'user', text: 'Give me options', setHead: true });
    const a2Agy = nb.createNode({ conversationId: conv.id, parentId: u2.id, kind: 'assistant', agentId: 'agy', modelId: 'gemini-4-neon', modelLabel: 'Gemini 4 Neon', effort: 'deep', text: 'Agy options', setHead: true });
    const piPath = '/tmp/pi-sess-1.jsonl';
    const a2Pi = nb.createNode({
      conversationId: conv.id,
      parentId: u2.id,
      kind: 'assistant',
      agentId: 'pi',
      modelId: 'claude-code-bigspin/claude-fable-5-2',
      modelLabel: 'claude-fable-5-2',
      effort: 'deep',
      text: 'Pi options',
      nativeBookmark: { sessionId: 'pi-sess-1', sessionPath: piPath, lineCount: 10, entryId: 'e_final' },
      setHead: false,
    });
    nb.setNativeBinding({
      conversationId: conv.id,
      agentId: 'pi',
      accountId: 'default',
      syncedNodeId: a2Pi.id,
      nativeSessionId: 'pi-sess-1',
      nativeSessionPath: piPath,
      meta: { nativeEntryId: 'e_final', nativeLineCount: 10 },
    });

    // Exact Pi JSONL shape written by v2: wrapped memory prompt + carried-over + Turn 2 user + 2 empty tool steps + final entry
    const parsedFromV2 = {
      meta: { cwd: '/tmp/proj', sessionId: 'pi-sess-1', headEntryId: 'e_final', effort: 'deep' },
      isTree: true,
      nodes: [
        { entryId: 'e_u1', parentEntryId: null, role: 'user', text: '[Attached Project Memory]\nFirst question' },
        { entryId: 'e_a1', parentEntryId: 'e_u1', role: 'assistant', modelId: 'chattering/carried-over', text: '[Answer by Gemini 4 Neon via agy]\nAgy answer 1' },
        { entryId: 'e_u2', parentEntryId: 'e_a1', role: 'user', text: 'Give me options' },
        { entryId: 'e_step1', parentEntryId: 'e_u2', role: 'assistant', modelId: 'claude-code-bigspin/claude-fable-5-2', text: '', blocks: [{ kind: 'tool', name: 'bash', done: true }] },
        { entryId: 'e_step2', parentEntryId: 'e_step1', role: 'assistant', modelId: 'claude-code-bigspin/claude-fable-5-2', text: '', blocks: [{ kind: 'tool', name: 'read', done: true }] },
        { entryId: 'e_final', parentEntryId: 'e_step2', role: 'assistant', modelId: 'claude-code-bigspin/claude-fable-5-2', text: 'Pi options', blocks: [{ kind: 'text', text: 'Pi options' }] },
      ],
    };

    const delta1 = nb.syncParsedConversationDelta(conv.id, { harness: 'pi', sourcePath: piPath, accountId: 'default', mtimeMs: 1000 }, parsedFromV2);
    assert.equal(delta1.added, 0, 'Must add 0 nodes when Pi JSONL only contains already-synced v2 turns and tool steps');
    assert.equal(nb.getConversationNodes(conv.id).length, 5);
    assert.equal(nb.getConversation(conv.id).headNodeId, a2Agy.id, 'Must NOT hijack headNodeId');
    assert.equal(nb.getConversationNodes(conv.id).filter(n => n.parentId === u2.id).length, 2, 'Must keep exactly 2 sibling panels');

    // Now simulate a genuine external Turn 3 appended in Pi CLI after e_final
    const parsedWithExtTurn = {
      meta: { cwd: '/tmp/proj', sessionId: 'pi-sess-1', headEntryId: 'e_a3', effort: 'deep' },
      isTree: true,
      nodes: [
        ...parsedFromV2.nodes,
        { entryId: 'e_u3', parentEntryId: 'e_final', role: 'user', text: 'Follow-up in terminal' },
        { entryId: 'e_a3', parentEntryId: 'e_u3', role: 'assistant', modelId: 'claude-code-bigspin/claude-fable-5-2', effort: 'deep', text: 'External reply' },
      ],
    };
    const delta2 = nb.syncParsedConversationDelta(conv.id, { harness: 'pi', sourcePath: piPath, accountId: 'default', mtimeMs: 2000 }, parsedWithExtTurn);
    assert.equal(delta2.added, 2, 'Should add only the 2 genuinely new external nodes');
    const allNodes = nb.getConversationNodes(conv.id);
    assert.equal(allNodes.length, 7);
    const u3 = allNodes.find(n => n.text === 'Follow-up in terminal');
    const a3 = allNodes.find(n => n.text === 'External reply');
    assert.ok(u3 && a3);
    assert.equal(u3.parentId, a2Pi.id, 'External turn must attach under the Pi sibling node, not Agy');
    assert.equal(a3.parentId, u3.id);
    assert.equal(a3.modelLabel, 'claude-fable-5-2', 'Delta-synced node must use short modelLabel');
    assert.equal(a3.effort, 'deep', 'Delta-synced node must preserve effort');
  } finally {
    nb.close();
  }
});

test('parseExternalSessionFile collapses consecutive Claude Code multi-step assistant entries into one turn', async () => {
  const ext = require('../hands/external-sessions.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-claude-collapse-'));
  try {
    const file = path.join(tmp, 'sess.jsonl');
    const lines = [
      JSON.stringify({ type: 'user', sessionId: 'c1', cwd: tmp, message: { content: 'Inspect files' } }),
      JSON.stringify({ type: 'assistant', sessionId: 'c1', message: { model: 'claude-opus-5-5', content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: 'a.js' } }] } }),
      JSON.stringify({ type: 'user', sessionId: 'c1', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } }),
      JSON.stringify({ type: 'assistant', sessionId: 'c1', message: { model: 'claude-opus-5-5', content: [{ type: 'text', text: 'Done reading.' }] } }),
    ];
    fs.writeFileSync(file, lines.join('\n') + '\n');
    const parsed = await ext.parseExternalSessionFile('claude', file);
    assert.equal(parsed.messages.length, 2, 'Multi-step Claude tool turn must collapse into 1 user + 1 assistant message');
    assert.equal(parsed.messages[1].text, 'Done reading.');
    assert.equal(parsed.messages[1].blocks.length, 3);
    assert.equal(parsed.messages[1].blocks[1].output, 'ok');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
