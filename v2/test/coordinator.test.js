'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { MasterNotebook } = require('../brain/notebook.js');
const { AgentCoordinator } = require('../brain/coordinator.js');
const { makeAdapterDescriptor, capabilitySupported, capabilityUnsupported } = require('../protocol/schema.js');

// Deterministic mock Hands for testing Coordinator guarantees without spawning CLIs.
function createMockHands(behaviorFn) {
  const runs = new Map();
  return {
    runs,
    async call(op) {
      if (op === 'discover') {
        return [
          makeAdapterDescriptor({
            id: 'agy', name: 'Antigravity', maker: 'Google', available: true,
            models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] }],
            capabilities: {
              look: capabilitySupported(),
              ask: capabilityUnsupported('Antigravity headless lacks approvals.'),
              full: capabilitySupported(),
            },
          }),
          makeAdapterDescriptor({
            id: 'claude', name: 'Claude Code', maker: 'Anthropic', available: true,
            models: [{ id: 'claude-opus-4-6', label: 'Claude Opus 4.6', efforts: ['low', 'medium', 'high'] }],
            capabilities: { look: capabilitySupported(), ask: capabilitySupported(), full: capabilitySupported() },
          }),
        ];
      }
      return null;
    },
    async startRun(spec, handlers) {
      const ctrl = { spec, handlers, aborted: false, approvalAnswers: [] };
      runs.set(spec.runId, ctrl);
      behaviorFn(ctrl);
      return { started: true, runId: spec.runId };
    },
    async abortRun(runId) {
      const r = runs.get(runId);
      if (!r) return { ok: false };
      r.aborted = true;
      r.handlers.onDone({ status: 'cancelled', text: 'partial' });
      return { ok: true };
    },
    async respondApproval(runId, nativeRequestId, choiceId) {
      const r = runs.get(runId);
      if (!r) return { ok: false };
      r.approvalAnswers.push({ nativeRequestId, choiceId });
      if (r.onApproval) r.onApproval(choiceId);
      return { ok: true };
    },
  };
}

const wait = ms => new Promise(r => setTimeout(r, ms));

test('Retries keep completed work, retract failed fragments, and leave old gateway errors readable', async t => {
  const nb = new MasterNotebook(':memory:');
  t.after(() => nb.close());
  const conv = nb.createConversation({ title: 'Retry' });
  const hands = createMockHands(() => {});
  const coord = new AgentCoordinator({ notebook: nb, hands });
  const result = await coord.sendMessage(conv.id, { text: 'Go', accessMode: 'full', targets: [{ agentId: 'agy', modelId: 'gemini-4-neon' }] });
  const nodeId = result.assistantNodes[0].id;
  const { onEvent, onDone } = hands.runs.values().next().value.handlers;
  onEvent({ kind: 'text_delta', delta: 'Before. ' });
  onEvent({ kind: 'tool_start', callId: 'read1', name: 'read' });
  onEvent({ kind: 'tool_end', callId: 'read1', output: 'saved' });
  onEvent({ kind: 'thinking_delta', delta: 'test' });
  onEvent({ kind: 'text_delta', delta: 'bad' });
  onEvent({ kind: 'retry', textChars: 3, thinkingChars: 4, attempt: 1, maxAttempts: 2 });
  assert.equal(nb.getNode(nodeId).blocks.at(-1).text, 'Retrying 1 of 2');
  onEvent({ kind: 'text_delta', delta: 'After.' });
  onDone({ status: 'completed' });
  const done = nb.getNode(nodeId);
  assert.equal(done.text, 'Before. After.');
  assert.deepEqual(done.blocks.map(b => b.kind), ['text', 'tool', 'text']);
  assert.equal(done.blocks[1].output, 'saved');
  const html = '<html><svg>secret</svg><h1>Gateway time-out</h1>Ray ID: 12345678abcd1234</html>';
  nb.updateNode(nodeId, { status: 'failed', errorText: html });
  const old = nb.getNode(nodeId);
  assert.match(old.errorText, /HTTP 504.*12345678abcd1234/);
  assert.doesNotMatch(JSON.stringify(old), /secret/);
});

test('Coordinator: idempotency, strict queue-below-running, warm continuity, and cross-agent handoff receipt', async () => {
  const nb = new MasterNotebook(':memory:');
  const specsSeen = [];
  let releaseFirstTurn = null;

  const hands = createMockHands(ctrl => {
    specsSeen.push(ctrl.spec);
    if (specsSeen.length === 1) {
      // Hold turn 1 open so we can queue turn 2 while turn 1 is running!
      ctrl.handlers.onEvent({ kind: 'thinking_delta', delta: 'private thought' });
      ctrl.handlers.onEvent({ kind: 'text_delta', delta: 'Answer 1\n' });
      releaseFirstTurn = () => ctrl.handlers.onDone({ status: 'completed', nativeSessionId: 'agy-conv-99', text: 'Answer 1\n' });
    } else if (specsSeen.length === 2) {
      // Turn 2 with SAME agent -> warm nativeSessionId, NO handoffTurns!
      ctrl.handlers.onEvent({ kind: 'text_delta', delta: 'Answer 2 warm' });
      setTimeout(() => ctrl.handlers.onDone({ status: 'completed', nativeSessionId: 'agy-conv-99', text: 'Answer 2 warm' }), 10);
    } else {
      // Turn 3 switched to Claude -> receives handoffTurns automatically!
      ctrl.handlers.onEvent({ kind: 'text_delta', delta: 'Claude caught up!' });
      setTimeout(() => ctrl.handlers.onDone({ status: 'completed', nativeSessionId: 'claude-sess-7', text: 'Claude caught up!' }), 10);
    }
  });

  const coord = new AgentCoordinator({ notebook: nb, hands });
  const conv = nb.createConversation({ title: 'New conversation', cwd: '/tmp' });

  // Capability check: Antigravity rejects `ask` honestly before creating any node
  await assert.rejects(
    coord.sendMessage(conv.id, { text: 'Hi', accessMode: 'ask', targets: [{ agentId: 'agy', modelId: 'gemini-4-neon', modelLabel: 'Gemini 4 Neon' }] }),
    /Antigravity headless lacks approvals/
  );
  assert.equal(nb.getConversationNodes(conv.id).length, 0);

  // Send Turn 1 with idempotency key
  const r1 = await coord.sendMessage(conv.id, {
    idempotencyKey: 'idem-1',
    text: 'Turn 1',
    accessMode: 'full',
    targets: [{ agentId: 'agy', modelId: 'gemini-4-neon', modelLabel: 'Gemini 4 Neon' }],
  });
  assert.equal(r1.queued, false);
  // Retrying same idempotency key returns cached receipt without spawning another run!
  const r1Dup = await coord.sendMessage(conv.id, {
    idempotencyKey: 'idem-1',
    text: 'Turn 1',
    accessMode: 'full',
    targets: [{ agentId: 'agy', modelId: 'gemini-4-neon', modelLabel: 'Gemini 4 Neon' }],
  });
  assert.equal(r1Dup.userNode.id, r1.userNode.id);
  assert.equal(specsSeen.length, 1);

  // Send Turn 2 WHILE Turn 1 is still running -> queues cleanly!
  const r2 = await coord.sendMessage(conv.id, {
    text: 'Turn 2 queued',
    accessMode: 'full',
    targets: [{ agentId: 'agy', modelId: 'gemini-4-neon', modelLabel: 'Gemini 4 Neon' }],
  });
  assert.equal(r2.queued, true);
  assert.equal(nb.listQueue(conv.id).length, 1);

  // Finish Turn 1 -> trims trailing newline, records native binding, auto-drains Turn 2!
  releaseFirstTurn();
  await wait(80);

  assert.equal(nb.listQueue(conv.id).length, 0);
  assert.equal(specsSeen.length, 2);
  assert.equal(specsSeen[1].nativeSessionId, 'agy-conv-99', 'same agent reuses warm native session');
  assert.equal(specsSeen[1].handoffTurns, null, 'same agent needs no handoff');

  // Verify Turn 1 trailing newline stripped cleanly
  assert.equal(nb.getNode(r1.assistantNodes[0].id).text, 'Answer 1');

  // Turn 3: switch mid-chat to Claude Code!
  const r3 = await coord.sendMessage(conv.id, {
    text: 'Now Claude help',
    accessMode: 'ask',
    targets: [{ agentId: 'claude', modelId: 'claude-opus-4-6', modelLabel: 'Claude Opus 4.6' }],
  });
  await wait(60);

  assert.equal(specsSeen.length, 3);
  assert.equal(specsSeen[2].nativeSessionId, null);
  assert.ok(Array.isArray(specsSeen[2].handoffTurns) && specsSeen[2].handoffTurns.length >= 4, 'Claude received turns 1-2');
  const claudeNode = nb.getNode(r3.assistantNodes[0].id);
  assert.ok(claudeNode.handoffReceipt && claudeNode.handoffReceipt.carriedTurns === 2);
  assert.ok(claudeNode.handoffReceipt.omissions.some(o => /private reasoning/i.test(o)));

  // Verify final linear path order: u1 -> a1 -> u2 -> a2 -> u3 -> a3
  const finalConv = nb.getConversation(conv.id);
  const path = nb.getPathToNode(conv.id, finalConv.headNodeId);
  assert.deepEqual(path.map(n => n.text), ['Turn 1', 'Answer 1', 'Turn 2 queued', 'Answer 2 warm', 'Now Claude help', 'Claude caught up!']);

  nb.close();
});

test('Coordinator: clickable approval card lifecycle, parallel multi-model fan-out, and merge', async () => {
  const nb = new MasterNotebook(':memory:');
  const hands = createMockHands(ctrl => {
    if (ctrl.spec.accessMode === 'ask') {
      ctrl.handlers.onEvent({
        kind: 'approval_request',
        nativeRequestId: 'perm_42',
        approvalKind: 'permission',
        subject: 'Allow Claude to run npm test?',
        choices: [
          { id: 'allow_once', label: 'Allow once', effect: 'allow', scope: 'once' },
          { id: 'deny', label: 'Deny', effect: 'deny', scope: 'once' },
        ],
      });
      ctrl.onApproval = choice => {
        ctrl.handlers.onEvent({ kind: 'text_delta', delta: `Ran with ${choice}` });
        ctrl.handlers.onDone({ status: 'completed', text: `Ran with ${choice}` });
      };
    } else {
      const label = ctrl.spec.agentId === 'agy' ? 'Neon says X' : 'Claude says Y';
      setTimeout(() => {
        ctrl.handlers.onEvent({ kind: 'text_delta', delta: label });
        ctrl.handlers.onDone({ status: 'completed', text: label });
      }, 10);
    }
  });

  const coord = new AgentCoordinator({ notebook: nb, hands });
  const conv = nb.createConversation({ title: 'Approval & Fanout', cwd: '/tmp' });

  // 1. Approval card lifecycle
  const resApr = await coord.sendMessage(conv.id, {
    text: 'Run tests',
    accessMode: 'ask',
    targets: [{ agentId: 'claude', modelId: 'claude-opus-4-6', modelLabel: 'Claude Opus 4.6' }],
  });
  const pending = nb.listApprovals(conv.id, { pendingOnly: true });
  assert.equal(pending.length, 1);
  assert.equal(nb.getNode(resApr.assistantNodes[0].id).status, 'waiting_approval');

  const resolved = await coord.respondApproval(pending[0].id, 'allow_once');
  assert.equal(resolved.state, 'resolved');
  assert.equal(nb.getNode(resApr.assistantNodes[0].id).text, 'Ran with allow_once');
  // Responding a second time is safely rejected
  await assert.rejects(coord.respondApproval(pending[0].id, 'deny'), /already resolved/);

  // 2. Parallel multi-model fan-out (2 AIs answering side by side)
  const fan = await coord.sendMessage(conv.id, {
    text: 'Compare two approaches',
    accessMode: 'full',
    targets: [
      { agentId: 'agy', modelId: 'gemini-4-neon', modelLabel: 'Gemini 4 Neon' },
      { agentId: 'claude', modelId: 'claude-opus-4-6', modelLabel: 'Claude Opus 4.6' },
    ],
  });
  await wait(60);
  assert.equal(fan.assistantNodes.length, 2);
  assert.equal(nb.getNode(fan.assistantNodes[0].id).text, 'Neon says X');
  assert.equal(nb.getNode(fan.assistantNodes[1].id).text, 'Claude says Y');

  // 3. Merge parallel answers into one
  const merged = await coord.mergeAnswers(conv.id, fan.userNode.id, {
    target: { agentId: 'agy', modelId: 'gemini-4-neon', modelLabel: 'Gemini 4 Neon' },
    accessMode: 'look',
  });
  await wait(60);
  const mNode = nb.getNode(merged.mergeNode.id);
  assert.equal(mNode.kind, 'merge');
  assert.equal(mNode.status, 'completed');
  assert.equal(nb.getConversation(conv.id).headNodeId, mNode.id);

  nb.close();
});

test('Coordinator: turn-exact nativeFork, inline subagent_event blocks, and question custom write-in', async () => {
  const nb = new MasterNotebook(':memory:');
  const specs = [];
  const runs = new Map();
  let turnCounter = 0;

  const hands = {
    async call(op) {
      if (op === 'discover') {
        return [
          makeAdapterDescriptor({
            id: 'codex', name: 'Codex', maker: 'OpenAI', available: true,
            models: [{ id: 'gpt-5.4', label: 'GPT-5.4', efforts: ['low', 'medium', 'high'] }],
            capabilities: {
              look: capabilitySupported(),
              ask: capabilitySupported(),
              full: capabilitySupported(),
              nativeContinue: capabilitySupported(),
              nativeFork: capabilitySupported(),
            },
          }),
        ];
      }
      return null;
    },
    async startRun(spec, handlers) {
      specs.push(spec);
      const n = ++turnCounter;
      runs.set(spec.runId, { spec, handlers });
      if (spec.promptText.includes('Ask DB')) {
        handlers.onEvent({
          kind: 'approval_request',
          nativeRequestId: 'q_db',
          approvalKind: 'question',
          subject: 'Which engine should we use?',
          detail: { allowFreeText: true },
          choices: [{ id: 'sqlite', label: 'SQLite', effect: 'other', scope: 'once' }],
        });
      } else {
        setTimeout(() => {
          handlers.onEvent({ kind: 'tool_start', callId: `tc_${n}`, name: 'Task', args: { description: 'Inspect repo' }, summary: 'Inspect repo' });
          handlers.onEvent({ kind: 'subagent_event', subagentId: `tc_${n}`, parentCallId: `tc_${n}`, title: 'Codebase Scout', role: 'research', status: 'running', thinkingDelta: 'Scanning files…', toolSummary: 'read: server.js' });
          handlers.onEvent({ kind: 'subagent_event', subagentId: `tc_${n}`, parentCallId: `tc_${n}`, status: 'completed', textDelta: 'Found 4 adapters', summary: 'All adapters located' });
          handlers.onEvent({ kind: 'tool_end', callId: `tc_${n}`, name: 'Task', output: 'All adapters located', isError: false });
          const sid = spec.forkFrom ? `forked_from_${spec.forkFrom.nativeTurnId}` : (spec.nativeSessionId || 'thr_main');
          handlers.onEvent({ kind: 'text_delta', delta: `Reply ${n} on ${sid}` });
          handlers.onDone({
            status: 'completed',
            nativeSessionId: sid,
            nativeTurnId: `turn_${n}`,
            text: `Reply ${n} on ${sid}`,
          });
        }, 10);
      }
      return { started: true, runId: spec.runId };
    },
    async abortRun() { return { ok: true }; },
    async respondApproval(runId, _reqId, _choiceId, extra = {}) {
      const r = runs.get(runId);
      if (!r) return { ok: false };
      const ans = extra.freeText || 'default';
      r.handlers.onEvent({ kind: 'text_delta', delta: `Chose: ${ans}` });
      r.handlers.onDone({ status: 'completed', nativeSessionId: 'thr_q', nativeTurnId: 'turn_q', text: `Chose: ${ans}` });
      return { ok: true };
    },
  };

  const coord = new AgentCoordinator({ notebook: nb, hands });
  const conv = nb.createConversation({ title: 'Native fork & subagents', cwd: '/tmp' });

  // Turn 1 -> creates `thr_main` at `turn_1` with nested subagent block
  const r1 = await coord.sendMessage(conv.id, {
    text: 'Turn 1',
    targets: [{ agentId: 'codex', modelId: 'gpt-5.4' }],
  });
  await wait(40);
  const a1 = nb.getNode(r1.assistantNodes[0].id);
  assert.equal(a1.blocks[0].subagents.length, 1);
  assert.equal(a1.blocks[0].subagents[0].title, 'Codebase Scout');
  assert.equal(a1.blocks[0].subagents[0].status, 'completed');
  assert.deepEqual(a1.blocks[0].subagents[0].steps, ['read: server.js']);

  // Turn 2 on tip -> warm continuation on `thr_main` (`turn_2`)
  await coord.sendMessage(conv.id, {
    text: 'Turn 2 linear',
    targets: [{ agentId: 'codex', modelId: 'gpt-5.4' }],
  });
  await wait(40);
  assert.equal(specs[1].nativeSessionId, 'thr_main');
  assert.equal(specs[1].forkFrom, null);

  // Branch from earlier node `a1` -> receives `forkFrom` cut at `turn_1` (NOT `turn_2`!)
  const rBranch = await coord.sendMessage(conv.id, {
    text: 'Branch from Turn 1',
    parentId: a1.id,
    intent: 'branch',
    targets: [{ agentId: 'codex', modelId: 'gpt-5.4' }],
  });
  await wait(40);
  assert.equal(specs[2].nativeSessionId, null);
  assert.ok(specs[2].forkFrom, 'branching on nativeFork-capable adapter receives forkFrom');
  assert.equal(specs[2].forkFrom.nativeSessionId, 'thr_main');
  assert.equal(specs[2].forkFrom.nativeTurnId, 'turn_1', 'cuts cleanly at a1 turn_1');
  assert.equal(specs[2].forkFrom.isTip, false);
  const branchedNode = nb.getNode(rBranch.assistantNodes[0].id);
  assert.equal(branchedNode.text, 'Reply 3 on forked_from_turn_1');
  assert.equal(branchedNode.handoffReceipt.nativeFork, true);

  // Custom write-in answer on `question` card
  const rQ = await coord.sendMessage(conv.id, {
    text: 'Ask DB',
    accessMode: 'ask',
    targets: [{ agentId: 'codex', modelId: 'gpt-5.4' }],
  });
  const pending = nb.listApprovals(conv.id, { pendingOnly: true });
  assert.equal(pending.length, 1);
  const resCustom = await coord.respondApproval(pending[0].id, '__custom__', { freeText: 'DuckDB + Parquet' });
  assert.equal(resCustom.resolution.label, 'DuckDB + Parquet');
  assert.equal(nb.getNode(rQ.assistantNodes[0].id).text, 'Chose: DuckDB + Parquet');

  nb.close();
});

test('Coordinator: intent=steer injects into steer-capable active run, queues when unsupported, and dispatches if turn just ended', async () => {
  const nb = new MasterNotebook(':memory:');

  const active = new Map();
  const steeredCalls = [];
  let failNextSteerAndFinish = false;

  const fakeHands = {
    async call(op) {
      if (op === 'discover') {
        return [
          makeAdapterDescriptor({
            id: 'pi', name: 'Pi', maker: 'Pi', available: true,
            models: [{ id: 'anthropic/sonnet', label: 'Sonnet', efforts: ['medium'] }],
            capabilities: { steer: capabilitySupported('pi-rpc-steer') },
          }),
          makeAdapterDescriptor({
            id: 'agy', name: 'Antigravity', maker: 'Google', available: true,
            models: [{ id: 'gemini-4-neon', label: 'Neon', efforts: ['medium'] }],
            capabilities: { steer: capabilityUnsupported('Antigravity waits for active turn and subagents.') },
          }),
        ];
      }
      return {};
    },
    async startRun(spec, handlers) {
      active.set(spec.runId, { spec, handlers });
      handlers.onEvent({ kind: 'text_delta', delta: 'Working on ' + spec.promptText });
      return { started: true, runId: spec.runId };
    },
    async steerRun(runId, promptText) {
      const entry = active.get(runId);
      if (!entry) return { ok: false };
      if (failNextSteerAndFinish) {
        failNextSteerAndFinish = false;
        active.delete(runId);
        entry.handlers.onDone({ status: 'completed', text: 'Working on ' + entry.spec.promptText });
        return { ok: false };
      }
      steeredCalls.push({ runId, promptText });
      entry.handlers.onEvent({ kind: 'text_delta', delta: ' -> steered: ' + promptText });
      return { ok: true };
    },
    async abortRun(runId) {
      const entry = active.get(runId);
      active.delete(runId);
      if (entry) entry.handlers.onDone({ status: 'cancelled', text: '' });
      return { ok: true };
    },
  };

  const coord = new AgentCoordinator({ notebook: nb, hands: fakeHands });
  const conv = nb.createConversation({ title: 'Steer test', cwd: '/tmp' });

  // 1. Active Pi run supports steering -> intent: 'steer' injects directly and records inline steer block
  const r1 = await coord.sendMessage(conv.id, {
    text: 'Draft v1',
    targets: [{ agentId: 'pi', modelId: 'anthropic/sonnet' }],
  });
  const a1Id = r1.assistantNodes[0].id;
  const rSteer = await coord.sendMessage(conv.id, {
    text: 'Keep it brief',
    intent: 'steer',
    targets: [{ agentId: 'pi', modelId: 'anthropic/sonnet' }],
  });
  assert.equal(rSteer.steered, true);
  assert.equal(rSteer.queued, false);
  assert.equal(nb.listQueue(conv.id).length, 0);
  assert.equal(steeredCalls.length, 1);
  assert.equal(steeredCalls[0].promptText, 'Keep it brief');

  // Finish the Pi run and confirm the inline steer block persisted chronologically in blocks
  const piRun = [...active.values()][0];
  active.delete(piRun.spec.runId);
  piRun.handlers.onDone({ status: 'completed', text: 'Working on Draft v1 -> steered: Keep it brief' });
  const a1 = nb.getNode(a1Id);
  assert.ok(a1.blocks.some(b => b.kind === 'steer' && b.text === 'Keep it brief'));

  // 2. If steerRun fails because the turn settled mid-flight, Coordinator dispatches cleanly as the next turn
  await coord.sendMessage(conv.id, {
    text: 'Race turn',
    targets: [{ agentId: 'pi', modelId: 'anthropic/sonnet' }],
  });
  failNextSteerAndFinish = true;
  const rRace = await coord.sendMessage(conv.id, {
    text: 'Arrived right at end',
    intent: 'steer',
    targets: [{ agentId: 'pi', modelId: 'anthropic/sonnet' }],
  });
  assert.equal(rRace.queued, false);
  assert.ok(rRace.userNode && rRace.userNode.text === 'Arrived right at end');
  const raceRun = [...active.values()][0];
  active.delete(raceRun.spec.runId);
  raceRun.handlers.onDone({ status: 'completed', text: 'Done' });

  // 3. Active Antigravity run does NOT support steering -> intent: 'steer' falls back cleanly to queue
  await coord.sendMessage(conv.id, {
    text: 'Agy subagent task',
    targets: [{ agentId: 'agy', modelId: 'gemini-4-neon' }],
  });
  const rAgy = await coord.sendMessage(conv.id, {
    text: 'Follow up during agy',
    intent: 'steer',
    targets: [{ agentId: 'agy', modelId: 'gemini-4-neon' }],
  });
  assert.equal(rAgy.queued, true);
  assert.equal(nb.listQueue(conv.id).length, 1);

  await coord.stopConversation(conv.id);
  for (const [, entry] of [...active]) {
    active.delete(entry.spec.runId);
    entry.handlers.onDone({ status: 'cancelled', text: '' });
  }
  nb.close();
});

test('Coordinator: continuing a forked conversation natively forks without mutating source, or hands off cleanly', async () => {
  const nb = new MasterNotebook(':memory:');
  const specs = [];
  let turnSeq = 0;

  const fakeHands = {
    async call(op) {
      if (op === 'discover') {
        return [
          makeAdapterDescriptor({
            id: 'codex', name: 'Codex', maker: 'OpenAI', available: true,
            models: [{ id: 'gpt-5.4', label: 'GPT-5.4', efforts: ['medium'] }],
            capabilities: { nativeFork: capabilitySupported('codex-thread-fork') },
          }),
          makeAdapterDescriptor({
            id: 'agy', name: 'Antigravity', maker: 'Google', available: true,
            models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['medium'] }],
            capabilities: { nativeFork: capabilityUnsupported('Uses Master Notebook handoff.') },
          }),
        ];
      }
      return {};
    },
    async startRun(spec, handlers) {
      specs.push(spec);
      turnSeq++;
      const sid = spec.forkFrom
        ? `forked_${spec.forkFrom.nativeSessionId}_${spec.forkFrom.nativeTurnId}`
        : (spec.nativeSessionId || `${spec.agentId}_sess_${turnSeq}`);
      const tid = `turn_${turnSeq}`;
      setImmediate(() => {
        handlers.onEvent({ kind: 'session_bound', nativeSessionId: sid, nativeSessionPath: `/tmp/${sid}.jsonl`, nativeTurnId: tid });
        handlers.onDone({
          status: 'completed',
          text: `Reply on ${sid}: ${spec.promptText}`,
          nativeSessionId: sid,
          nativeSessionPath: `/tmp/${sid}.jsonl`,
          nativeTurnId: tid,
        });
      });
      return { started: true, runId: spec.runId };
    },
    async abortRun() { return { ok: true }; },
  };

  const coord = new AgentCoordinator({ notebook: nb, hands: fakeHands });
  const src = nb.createConversation({ title: 'Main thread', cwd: '/tmp' });

  // Turn 1 on Codex (turn_1)
  const r1 = await coord.sendMessage(src.id, {
    text: 'Initial architecture',
    targets: [{ agentId: 'codex', modelId: 'gpt-5.4' }],
  });
  await wait(40);
  const a1Id = r1.assistantNodes[0].id;

  // Fork the conversation at Turn 1 into a separate conversation BEFORE Turn 2 advances source
  const forked = nb.forkConversation(src.id, { nodeId: a1Id });

  // Advance the ORIGINAL conversation to Turn 2 (mutating codex_sess_1)
  await coord.sendMessage(src.id, {
    text: 'Continue original only',
    targets: [{ agentId: 'codex', modelId: 'gpt-5.4' }],
  });
  await wait(40);
  assert.equal(specs[1].nativeSessionId, 'codex_sess_1');
  assert.equal(specs[1].forkFrom, null);

  // Now continue the FORKED conversation: MUST nativeFork at turn_1, NEVER resume codex_sess_1!
  const rf1 = await coord.sendMessage(forked.conversation.id, {
    text: 'Explore alternative B',
    targets: [{ agentId: 'codex', modelId: 'gpt-5.4' }],
  });
  await wait(40);
  assert.equal(specs[2].nativeSessionId, null, 'fork must never resume source session in-place');
  assert.ok(specs[2].forkFrom, 'nativeFork adapter receives forkFrom');
  assert.equal(specs[2].forkFrom.nativeSessionId, 'codex_sess_1');
  assert.equal(specs[2].forkFrom.nativeTurnId, 'turn_1');
  assert.equal(specs[2].forkFrom.isTip, false);
  const forkNode1 = nb.getNode(rf1.assistantNodes[0].id);
  assert.equal(forkNode1.handoffReceipt.nativeFork, true);

  // Second turn on the forked conversation warmly resumes its OWN newly forked native session!
  await coord.sendMessage(forked.conversation.id, {
    text: 'Second turn on fork',
    targets: [{ agentId: 'codex', modelId: 'gpt-5.4' }],
  });
  await wait(40);
  assert.equal(specs[3].nativeSessionId, 'forked_codex_sess_1_turn_1');
  assert.equal(specs[3].forkFrom, null);

  // Forking and continuing on Antigravity (no nativeFork) hands off copied history cleanly
  const forkedAgy = nb.forkConversation(src.id, { nodeId: a1Id });
  const rfAgy = await coord.sendMessage(forkedAgy.conversation.id, {
    text: 'Continue with Antigravity',
    targets: [{ agentId: 'agy', modelId: 'gemini-4-neon' }],
  });
  await wait(40);
  assert.equal(specs[4].nativeSessionId, null);
  assert.equal(specs[4].forkFrom, null);
  assert.ok(Array.isArray(specs[4].handoffTurns) && specs[4].handoffTurns.length >= 2, 'carries copied history via handoff');
  assert.equal(nb.getNode(rfAgy.assistantNodes[0].id).handoffReceipt.nativeFork, undefined);
  assert.deepEqual(specs[4].modelDescriptor, { id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['medium'] }, 'forwards modelDescriptor from catalogCache to hands worker');

  nb.close();
});

test('Coordinator: askAgain on a failed node preserves original error & regenerateAnswer preserves attached images and Turn 1 mode', async () => {
  const nb = new MasterNotebook(':memory:');
  const specs = [];
  let attempt = 0;
  const hands = createMockHands(ctrl => {
    specs.push(ctrl.spec);
    attempt++;
    if (attempt === 1) {
      setTimeout(() => ctrl.handlers.onError(new Error('prompt is too long: 1031190 tokens > 1000000 maximum')), 10);
    } else {
      setTimeout(() => ctrl.handlers.onDone({ status: 'completed', text: 'Recovered with image!' }), 10);
    }
  });

  const coord = new AgentCoordinator({
    notebook: nb,
    hands,
    resolveMode: key => key === 'coding' ? { key: 'coding', label: 'Coding', instructions: 'Be thorough.' } : null,
  });
  const conv = nb.createConversation({ title: 'Retry test', cwd: '/tmp' });
  const imgB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

  const r1 = await coord.sendMessage(conv.id, {
    text: 'Look at this screenshot',
    modeKey: 'coding',
    images: [{ label: 'screen.png', mimeType: 'image/png', data: imgB64 }],
    targets: [{ agentId: 'pi', modelId: 'claude-code/claude-opus-5-6', modelLabel: 'claude-opus-5-6' }],
  });
  await wait(40);

  const firstNode = nb.getNode(r1.assistantNodes[0].id);
  assert.equal(firstNode.status, 'failed');
  assert.match(firstNode.errorText, /prompt is too long/);

  // Clicking Retry on an already-failed node must NOT overwrite its status/errorText with a timeout message
  const r2 = await coord.askAgain(conv.id, firstNode.id);
  await wait(40);

  const afterRetryFirst = nb.getNode(firstNode.id);
  assert.equal(afterRetryFirst.status, 'failed', 'failed node keeps failed status on Retry');
  assert.match(afterRetryFirst.errorText, /prompt is too long/, 'failed node preserves real error text');

  const secondNode = nb.getNode(r2.assistantNode.id);
  assert.equal(secondNode.status, 'completed');
  assert.equal(specs.length, 2);
  assert.equal(specs[1].images.length, 1, 'Retry preserves attached user images');
  assert.equal(specs[1].images[0].data, imgB64);
  assert.equal(specs[1].images[0].mimeType, 'image/png');
  assert.ok(specs[1].modeStep, 'Turn 1 Retry preserves active prompt mode in modeStep');
  assert.match(specs[1].modeStep.text, /Current prompt mode: Coding/, 'Turn 1 Retry preserves active prompt mode');
  assert.equal(specs[1].promptText, 'Look at this screenshot', 'user prompt stays clean without mode wrapper');

  nb.close();
});

test('Coordinator + Notebook: failed runs stamp failed bindings so continuing or retrying never resumes a poisoned native session', async () => {
  const nb = new MasterNotebook(':memory:');
  const specs = [];
  let seq = 0;

  const hands = createMockHands(ctrl => {
    specs.push(ctrl.spec);
    const n = ++seq;
    const sid = ctrl.spec.nativeSessionId || `agy-sess-${n}`;
    setTimeout(() => {
      ctrl.handlers.onEvent({ kind: 'native_session', sessionId: sid, sessionPath: `/tmp/${sid}.db` });
      if (n === 1) {
        ctrl.handlers.onEvent({ kind: 'text_delta', delta: 'Turn 1 succeeded.' });
        ctrl.handlers.onDone({ status: 'completed', nativeSessionId: sid, nativeSessionPath: `/tmp/${sid}.db`, text: 'Turn 1 succeeded.' });
      } else if (n === 2) {
        // Turn 2 runs a tool then fails via onDone({ status: 'failed' }) (like Gemini 400 corrupt media)
        ctrl.handlers.onEvent({ kind: 'tool_start', callId: 't1', name: 'read_file', args: { Path: 'fold.png' } });
        ctrl.handlers.onEvent({ kind: 'tool_end', callId: 't1', output: '' });
        ctrl.handlers.onDone({
          status: 'failed',
          nativeSessionId: sid,
          nativeSessionPath: `/tmp/${sid}.db`,
          errorText: 'INVALID_ARGUMENT (code 400): Unable to process input: media data is corrupted.',
        });
      } else if (n === 3) {
        // Turn 3 continues from failed Turn 2 -> must NOT reuse poisoned agy-sess-1!
        ctrl.handlers.onEvent({ kind: 'text_delta', delta: 'Fresh session recovered!' });
        ctrl.handlers.onDone({ status: 'completed', nativeSessionId: sid, nativeSessionPath: `/tmp/${sid}.db`, text: 'Fresh session recovered!' });
      } else if (n === 4) {
        // Turn 4 fails via onError path -> also must stamp failed binding
        ctrl.handlers.onError(new Error('INVALID_ARGUMENT (code 400): stream rejected'));
      } else {
        ctrl.handlers.onEvent({ kind: 'text_delta', delta: 'Turn 5 recovered cleanly!' });
        ctrl.handlers.onDone({ status: 'completed', nativeSessionId: sid, nativeSessionPath: `/tmp/${sid}.db`, text: 'Turn 5 recovered cleanly!' });
      }
    }, 5);
  });

  const coord = new AgentCoordinator({ notebook: nb, hands });
  const conv = nb.createConversation({ title: 'Poisoned session guard', cwd: '/tmp' });
  const target = { agentId: 'agy', modelId: 'gemini-4-neon', modelLabel: 'Gemini Neon' };

  // Turn 1: succeeds on agy-sess-1
  const t1 = await coord.sendMessage(conv.id, { text: 'First turn', targets: [target] });
  await wait(30);
  const n1 = t1.assistantNodes[0].id;
  assert.equal(nb.getNode(n1).status, 'completed');
  assert.equal(nb.getNativeBinding(conv.id, 'agy', 'default', n1, { onlyIfTip: true }).nativeSessionId, 'agy-sess-1');

  // Turn 2: continues warmly on agy-sess-1, then fails with 400
  const t2 = await coord.sendMessage(conv.id, { text: 'Inspect screenshot', parentId: n1, targets: [target] });
  await wait(30);
  const n2 = t2.assistantNodes[0].id;
  assert.equal(specs[1].nativeSessionId, 'agy-sess-1', 'Turn 2 resumed clean Turn 1 session');
  assert.equal(nb.getNode(n2).status, 'failed');

  // Critical invariants after Turn 2 fails:
  // 1. Failed node n2 is NOT resumable for warm continuation or native fork
  assert.equal(nb.getNativeBinding(conv.id, 'agy', 'default', n2, { onlyIfTip: true }), null, 'failed node binding excluded from warm continuation');
  assert.equal(nb.getNativeBinding(conv.id, 'agy', 'default', n2, { onlyIfTip: false, excludeFailed: true }), null, 'failed node binding excluded from native fork');
  // 2. Earlier node n1 is ALSO fenced from onlyIfTip because agy-sess-1 already mutated on disk during Turn 2!
  assert.equal(nb.getNativeBinding(conv.id, 'agy', 'default', n1, { onlyIfTip: true }), null, 'Turn 1 is fenced once agy-sess-1 advanced into failed Turn 2');
  // 3. Raw/live terminal debugging (excludeFailed=false) and session ownership STILL find the binding with meta.failed=true
  const rawBind = nb.getNativeBinding(conv.id, 'agy', 'default', n2, { onlyIfTip: false });
  assert.ok(rawBind && rawBind.nativeSessionId === 'agy-sess-1' && rawBind.meta.failed === true, 'binding preserved with meta.failed=true for inspection/ownership');

  // Turn 3: user sends follow-up continuing directly from failed n2 -> starts fresh session with handoff including failure note!
  const t3 = await coord.sendMessage(conv.id, { text: 'Try again without stderr', parentId: n2, targets: [target] });
  await wait(30);
  const n3 = t3.assistantNodes[0].id;
  assert.equal(specs[2].nativeSessionId, null, 'Turn 3 does NOT resume poisoned agy-sess-1');
  assert.ok(Array.isArray(specs[2].handoffTurns) && specs[2].handoffTurns.length >= 2, 'Turn 3 receives clean handoffTurns');
  assert.ok(
    specs[2].handoffTurns.some(t => t.role === 'assistant' && t.text.includes('INVALID_ARGUMENT (code 400)')),
    'handoff informs fresh session why previous attempt failed'
  );
  assert.equal(nb.getNode(n3).status, 'completed');
  assert.equal(nb.getNativeBinding(conv.id, 'agy', 'default', n3, { onlyIfTip: true }).nativeSessionId, 'agy-sess-3');

  // Turn 4: fails via onError path -> also must stamp meta.failed and never be resumed on Turn 5
  const t4 = await coord.sendMessage(conv.id, { text: 'Trigger onError', parentId: n3, targets: [target] });
  await wait(30);
  const n4 = t4.assistantNodes[0].id;
  assert.equal(nb.getNode(n4).status, 'failed');
  assert.equal(nb.getNativeBinding(conv.id, 'agy', 'default', n4, { onlyIfTip: true }), null, 'onError failed node is not resumable');
  assert.equal(nb.getNativeBinding(conv.id, 'agy', 'default', n4, { onlyIfTip: false }).meta.failed, true);

  const t5 = await coord.sendMessage(conv.id, { text: 'Continue after onError', parentId: n4, targets: [target] });
  await wait(30);
  assert.equal(specs[4].nativeSessionId, null, 'Turn 5 starts fresh instead of resuming onError-failed session');
  assert.equal(nb.getNode(t5.assistantNodes[0].id).status, 'completed');

  // Legacy pre-existing failed node (without meta.failed in native_bindings, or only via nativeBookmark) is ALSO blocked!
  const legacyFailed = nb.createNode({
    conversationId: conv.id,
    parentId: t5.assistantNodes[0].id,
    kind: 'assistant',
    status: 'failed',
    author: 'agy',
    agentId: 'agy',
    accountId: 'default',
    nativeBookmark: { sessionId: 'legacy-poisoned-sess', sessionPath: '/tmp/legacy.db' },
    errorText: '400 corrupt',
  });
  assert.equal(nb.getNativeBinding(conv.id, 'agy', 'default', legacyFailed.id, { onlyIfTip: true }), null, 'legacy failed node bookmark fallback blocked');
  nb.setNativeBinding({
    conversationId: conv.id,
    agentId: 'agy',
    accountId: 'default',
    syncedNodeId: legacyFailed.id,
    nativeSessionId: 'legacy-poisoned-sess',
    meta: {}, // no meta.failed flag (simulates pre-fix DB row!)
  });
  assert.equal(nb.getNativeBinding(conv.id, 'agy', 'default', legacyFailed.id, { onlyIfTip: true }), null, 'legacy failed binding row without meta.failed also blocked');

  nb.close();
});
