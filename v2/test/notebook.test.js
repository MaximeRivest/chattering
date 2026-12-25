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

test('MasterNotebook: forkConversation duplicates root->node cleanly with forkOnly binding isolation', () => {
  const nb = new MasterNotebook(':memory:');
  try {
    const src = nb.createConversation({
      title: 'Design sprint',
      cwd: '/tmp/proj',
      projectId: 'proj',
      ownerId: 'maxime',
      ownerAccount: 'maxime',
      modeKey: 'strict',
      meta: { v1Key: 'pi:old.jsonl', sourcePath: '/tmp/old.jsonl' },
    });
    const u1 = nb.createNode({
      conversationId: src.id,
      parentId: null,
      kind: 'user',
      text: 'Question one with attachment',
      parts: [{ kind: 'image', mimeType: 'image/png', data: 'aGVsbG8=' }],
      setHead: true,
    });
    const a1 = nb.createNode({
      conversationId: src.id,
      parentId: u1.id,
      kind: 'assistant',
      agentId: 'codex',
      accountId: 'default',
      modelId: 'gpt-5.4',
      modelLabel: 'GPT-5.4',
      text: 'Answer one',
      nativeBookmark: { sessionId: 'thr_src', sessionPath: '/tmp/thr_src.jsonl', turnId: 'turn_1' },
      setHead: true,
    });
    nb.setNativeBinding({
      conversationId: src.id,
      agentId: 'codex',
      accountId: 'default',
      osAccount: 'maxime',
      syncedNodeId: a1.id,
      nativeSessionId: 'thr_src',
      nativeSessionPath: '/tmp/thr_src.jsonl',
      meta: { nativeTurnId: 'turn_1' },
    });
    const u2 = nb.createNode({ conversationId: src.id, parentId: a1.id, kind: 'user', text: 'Turn two secret', setHead: true });
    const a2 = nb.createNode({ conversationId: src.id, parentId: u2.id, kind: 'assistant', status: 'running', text: 'Streaming…', setHead: true });
    // Sibling branch off u1 that must NOT leak into a fork at a1
    nb.createNode({ conversationId: src.id, parentId: u1.id, kind: 'assistant', text: 'Other sibling branch', setHead: false });

    // 1. Fork at earlier turn a1 (same OS account)
    const f1 = nb.forkConversation(src.id, { nodeId: a1.id, ownerId: 'maxime', ownerAccount: 'maxime', copyNativeBindings: true });
    assert.notEqual(f1.conversation.id, src.id);
    assert.equal(f1.conversation.title, '⤔ Design sprint');
    assert.equal(f1.conversation.cwd, '/tmp/proj');
    assert.equal(f1.conversation.projectId, 'proj');
    assert.equal(f1.conversation.modeKey, 'strict');
    assert.equal(f1.conversation.sourceKey, null);
    assert.equal(f1.conversation.meta.v1Key, undefined, 'fork must not inherit source v1Key');
    assert.equal(f1.conversation.meta.forkedFrom.conversationId, src.id);
    assert.equal(f1.conversation.meta.forkedFrom.nodeId, a1.id);
    assert.equal(f1.copiedNodes, 2);

    const f1Nodes = nb.getConversationNodes(f1.conversation.id);
    assert.equal(f1Nodes.length, 2);
    assert.deepEqual(f1Nodes.map(n => n.text), ['Question one with attachment', 'Answer one']);
    assert.notEqual(f1Nodes[0].id, u1.id);
    assert.notEqual(f1Nodes[1].id, a1.id);
    assert.equal(f1Nodes[1].parentId, f1Nodes[0].id);
    assert.equal(f1.conversation.headNodeId, f1Nodes[1].id);
    assert.equal(f1Nodes[0].parts[0].data, 'aGVsbG8=', 'raw image payload preserved in fork');

    // Fork-only binding safety: never resume source session in-place, never steal path ownership
    assert.equal(nb.getNativeBinding(f1.conversation.id, 'codex', 'default', f1Nodes[1].id, { osAccount: 'maxime', onlyIfTip: true }), null);
    const forkBind = nb.getNativeBinding(f1.conversation.id, 'codex', 'default', f1Nodes[1].id, { osAccount: 'maxime', onlyIfTip: false });
    assert.ok(forkBind);
    assert.equal(forkBind.nativeSessionId, 'thr_src');
    assert.equal(forkBind.meta.forkOnly, true);
    assert.equal(forkBind.meta.nativeTurnId, 'turn_1');
    assert.equal(nb.getLatestNativeBinding(f1.conversation.id, { osAccount: 'maxime' }), null);
    assert.deepEqual(nb.listNativePathsForConversation(f1.conversation.id), []);
    const owned = nb.getOwnedNativePathMap();
    assert.equal(owned.byPath.get('/tmp/thr_src.jsonl'), src.id, 'source conversation keeps sole ownership of native path');

    // 2. Forking a fork does not double-prefix ⤔, and freezes running nodes to incomplete
    const fRunning = nb.forkConversation(src.id, { nodeId: a2.id });
    const fRunNodes = nb.getConversationNodes(fRunning.conversation.id);
    assert.equal(fRunNodes.length, 4);
    assert.equal(fRunNodes[3].status, 'incomplete');
    const fOfF = nb.forkConversation(f1.conversation.id);
    assert.equal(fOfF.conversation.title, '⤔ Design sprint');

    // 3. Cross-account fork strips native bindings & bookmarks completely
    const fOther = nb.forkConversation(src.id, {
      nodeId: a1.id,
      cwd: '',
      projectId: '',
      ownerId: 'lilly',
      ownerAccount: 'lilly',
      copyNativeBindings: false,
    });
    const fOtherNodes = nb.getConversationNodes(fOther.conversation.id);
    assert.equal(fOther.conversation.ownerId, 'lilly');
    assert.equal(fOther.conversation.ownerAccount, 'lilly');
    assert.equal(fOtherNodes[1].nativeBookmark, null);
    assert.equal(nb.getNativeBinding(fOther.conversation.id, 'codex', 'default', fOtherNodes[1].id, { osAccount: 'lilly', onlyIfTip: false }), null);
  } finally {
    nb.close();
  }
});
