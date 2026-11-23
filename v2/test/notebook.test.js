'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { MasterNotebook } = require('../brain/notebook.js');

test('MasterNotebook: branching tree, monotonic seq, FTS5 search, bindings, queue, and crash recovery', () => {
  const nb = new MasterNotebook(':memory:');
  try {
    const conv = nb.createConversation({ title: 'Architecture chat', cwd: '/tmp/proj', projectId: 'proj' });
    assert.equal(conv.title, 'Architecture chat');
    assert.ok(nb.latestSeq(conv.id) >= 1);

    const u1 = nb.createNode({ conversationId: conv.id, parentId: null, kind: 'user', text: 'First question about quantum widgets', setHead: true });
    const a1 = nb.createNode({ conversationId: conv.id, parentId: u1.id, kind: 'assistant', agentId: 'agy', modelLabel: 'Gemini 4 Neon', text: 'First answer', setHead: true });
    const u2 = nb.createNode({ conversationId: conv.id, parentId: a1.id, kind: 'user', text: 'Follow up question', setHead: true });
    const a2 = nb.createNode({ conversationId: conv.id, parentId: u2.id, kind: 'assistant', agentId: 'claude', modelLabel: 'Claude Opus', text: 'Second answer', setHead: true });

    // Branch off u1 with an alternative answer
    const a1Alt = nb.createNode({ conversationId: conv.id, parentId: u1.id, kind: 'assistant', agentId: 'codex', modelLabel: 'GPT-5.4', text: 'Parallel answer', setHead: false });

    const mainPath = nb.getPathToNode(conv.id, a2.id);
    assert.deepEqual(mainPath.map(n => n.id), [u1.id, a1.id, u2.id, a2.id]);

    const altPath = nb.getPathToNode(conv.id, a1Alt.id);
    assert.deepEqual(altPath.map(n => n.id), [u1.id, a1Alt.id]);

    // Native bindings stay isolated per (agent, syncedNodeId)
    nb.setNativeBinding({ conversationId: conv.id, agentId: 'agy', accountId: 'default', syncedNodeId: a1.id, nativeSessionId: 'agy-sess-1' });
    assert.equal(nb.getNativeBinding(conv.id, 'agy', 'default', a1.id).nativeSessionId, 'agy-sess-1');
    assert.equal(nb.getNativeBinding(conv.id, 'agy', 'default', a2.id), null);

    // Strictly monotonic timeline events
    const evts = nb.eventsSince(0, { conversationId: conv.id });
    assert.ok(evts.length >= 6);
    for (let i = 1; i < evts.length; i++) {
      assert.ok(evts[i].seq > evts[i - 1].seq, 'seq must strictly increase');
    }

    // FTS5 search finds conversation by body text
    const found = nb.search('quantum widgets');
    assert.equal(found.conversations.length, 1);
    assert.equal(found.conversations[0].id, conv.id);

    // Queue order + hold + resume + cancel
    const q1 = nb.enqueueMessage({ conversationId: conv.id, envelope: { text: 'Queued 1' } });
    const q2 = nb.enqueueMessage({ conversationId: conv.id, envelope: { text: 'Queued 2' } });
    assert.deepEqual(nb.listQueue(conv.id).map(q => q.id), [q1.id, q2.id]);
    nb.holdQueue(conv.id);
    assert.equal(nb.popNextQueued(conv.id), null);
    nb.resumeQueue(conv.id);
    assert.equal(nb.popNextQueued(conv.id).id, q1.id);
    assert.equal(nb.cancelQueueItem(conv.id, q2.id), true);
    assert.equal(nb.listQueue(conv.id).length, 0);

    // Crash recovery marks running nodes incomplete and expires pending approvals
    const runningNode = nb.createNode({ conversationId: conv.id, parentId: a2.id, kind: 'assistant', status: 'running', text: 'Halfway...' });
    const apr = nb.createApproval({ conversationId: conv.id, nodeId: runningNode.id, runId: 'run_1', agentId: 'claude', nativeRequestId: 'req_1', subject: 'Allow ls?' });
    const recovered = nb.recoverInterruptedRuns();
    assert.equal(recovered, 1);
    assert.equal(nb.getNode(runningNode.id).status, 'incomplete');
    assert.equal(nb.getApproval(apr.id).state, 'expired');
  } finally {
    nb.close();
  }
});
