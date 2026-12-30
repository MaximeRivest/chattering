'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { MasterNotebook } = require('../brain/notebook.js');
const { DelegationManager, buildDelegationCallbackPrompt } = require('../brain/delegation-manager.js');
const { normalizeSettings, normalizeDelegationFavorites } = require('../../settings.js');

function makeTmpDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-deleg-fav-'));
  return { dir, dbPath: path.join(dir, 'nb.db') };
}

function makeFakeCoordinator(nb) {
  const sent = [];
  const catalogCache = [
    {
      agentId: 'pi',
      account: 'default',
      accountLabel: 'Pi',
      available: true,
      defaultModelId: 'openai-codex/gpt-6.3-astra',
      capabilities: { look: { state: 'supported' }, ask: { state: 'supported' }, full: { state: 'supported' } },
      models: [
        { id: 'openai-codex/gpt-6.3-astra', label: 'GPT-6.3 Astra' },
        { id: 'anthropic/claude-opus-5-6', label: 'Claude Opus 5.6' },
      ],
    },
    {
      agentId: 'agy',
      account: 'default',
      accountLabel: 'Antigravity',
      available: true,
      defaultModelId: 'gemini-neon',
      capabilities: { look: { state: 'supported' }, ask: { state: 'supported' }, full: { state: 'supported' } },
      models: [{ id: 'gemini-neon', label: 'Gemini Neon' }],
    },
    {
      agentId: 'claude',
      account: 'bigspin',
      accountLabel: 'Claude (bigspin)',
      available: true,
      defaultModelId: 'claude-opus-5-6',
      capabilities: { look: { state: 'supported' }, ask: { state: 'supported' }, full: { state: 'supported' } },
      models: [{ id: 'claude-opus-5-6', label: 'Claude Opus 5.6' }],
    },
  ];

  return {
    sent,
    catalogCache,
    async discover() { return catalogCache; },
    getActiveNodeForConversation() { return null; },
    async sendMessage(convId, opts) {
      const target = (opts.targets && opts.targets[0]) || { agentId: 'pi', accountId: 'default', modelId: 'openai-codex/gpt-6.3-astra', effort: 'normal' };
      const uNode = nb.createNode({
        conversationId: convId,
        kind: 'user',
        text: opts.text || '',
        status: 'completed',
      });
      const aNode = nb.createNode({
        conversationId: convId,
        parentId: uNode.id,
        kind: 'assistant',
        agentId: target.agentId,
        accountId: target.accountId || 'default',
        modelId: target.modelId || null,
        modelLabel: target.modelLabel || target.modelId || target.agentId,
        effort: target.effort || 'normal',
        accessMode: opts.accessMode || 'full',
        status: 'running',
        text: '',
      });
      sent.push({ convId, opts, userNode: uNode, assistantNode: aNode });
      return { userNode: uNode, assistantNodes: [aNode] };
    },
  };
}

test('settings normalizeDelegationFavorites normalizes aliases, effort, and dedupes', () => {
  const out = normalizeDelegationFavorites([
    { agent: 'antigravity', model: 'gemini-neon', effort: 'deep' },
    { agent: 'agy', model: 'gemini-neon', effort: 'deep' }, // duplicate
    { agent: 'pi', model: 'openai-codex/gpt-6.3-astra', effort: 'invalid' },
    { agent: 'claude-code', account: 'bigspin', model: 'claude-opus-5-6', effort: 'max', label: 'Opus' },
    { agent: 'bogus', model: 'nope' },
  ]);
  assert.equal(out.length, 3);
  assert.deepEqual(out[0], { agent: 'agy', account: 'default', model: 'gemini-neon', effort: 'deep' });
  assert.deepEqual(out[1], { agent: 'pi', account: 'default', model: 'openai-codex/gpt-6.3-astra', effort: 'normal' });
  assert.deepEqual(out[2], { agent: 'claude', account: 'bigspin', model: 'claude-opus-5-6', effort: 'max', label: 'Opus' });

  const s = normalizeSettings({ delegationFavorites: out });
  assert.equal(s.delegationFavorites.length, 3);
});

test('DelegationManager: favorite=1, topN=3 fan-out, and batch auto-wakeup callback', async () => {
  const prevDisable = process.env.CHATTERING_DISABLE_DELEGATION_CALLBACKS;
  delete process.env.CHATTERING_DISABLE_DELEGATION_CALLBACKS;
  const { dir, dbPath } = makeTmpDb();
  const nb = new MasterNotebook(dbPath);
  const coord = makeFakeCoordinator(nb);
  const callbacks = [];

  const favorites = [
    { agent: 'pi', account: 'default', model: 'openai-codex/gpt-6.3-astra', effort: 'deep', label: 'Astra' },
    { agent: 'agy', account: 'default', model: 'gemini-neon', effort: 'normal', label: 'Neon' },
    { agent: 'claude', account: 'bigspin', model: 'claude-opus-5-6', effort: 'max', label: 'Opus' },
  ];

  const dm = new DelegationManager({
    notebook: nb,
    getDelegationFavorites: () => favorites,
    onDelegationCallback: payload => { callbacks.push(payload); },
  });

  try {
    const parent = nb.createConversation({ title: 'Parent', cwd: dir, sourceOrigin: 'v2' });

    // 1. Single favorite=1 delegation -> wakes parent automatically on completion
    const single = await dm.spawnDelegation({
      parentConversationId: parent.id,
      title: 'Check clip',
      prompt: 'Inspect clip 0',
      favorite: 1,
      coordinator: coord,
    });
    assert.equal(single.delegation.agentId, 'pi');
    assert.equal(single.delegation.modelId, 'openai-codex/gpt-6.3-astra');
    assert.equal(single.delegation.effort, 'deep');
    assert.equal(single.delegation.meta.favoriteRank, 1);

    const singleNode = coord.sent[coord.sent.length - 1].assistantNode;
    nb.updateNode(singleNode.id, { status: 'completed', text: 'Found root cause in clip 0.' }, { eventType: 'node_status' });
    await new Promise(r => setTimeout(r, 20));
    assert.equal(callbacks.length, 1);
    assert.equal(callbacks[0].parentConversationId, parent.id);
    assert.match(callbacks[0].text, /<!-- chattering-delegation-callback -->/);
    assert.match(callbacks[0].text, /Found root cause in clip 0/);

    // 2. Fan-out topN=3 with batch wakeup -> fires ONCE after all 3 finish
    const fanout = await dm.spawnDelegation({
      parentConversationId: parent.id,
      title: 'Compare architectures',
      prompt: 'Propose best architecture',
      topN: 3,
      notifyParent: 'batch',
      coordinator: coord,
    });
    assert.equal(fanout.count, 3);
    assert.equal(fanout.delegations.length, 3);
    assert.ok(fanout.batchId);

    const nodes = coord.sent.slice(-3).map(s => s.assistantNode);
    nb.updateNode(nodes[0].id, { status: 'completed', text: 'Astra proposal' }, { eventType: 'node_status' });
    await new Promise(r => setTimeout(r, 20));
    assert.equal(callbacks.length, 1, 'batch callback must not fire while siblings are still running');

    nb.updateNode(nodes[1].id, { status: 'completed', text: 'Neon proposal' }, { eventType: 'node_status' });
    await new Promise(r => setTimeout(r, 20));
    assert.equal(callbacks.length, 1, 'batch callback must wait for 3rd sibling');

    nb.updateNode(nodes[2].id, { status: 'completed', text: 'Opus proposal' }, { eventType: 'node_status' });
    await new Promise(r => setTimeout(r, 20));
    assert.equal(callbacks.length, 2, 'batch callback fires once all 3 finish');
    assert.equal(callbacks[1].delegations.length, 3);
    assert.match(callbacks[1].text, /3 delegated subagents finished/);
    assert.match(callbacks[1].text, /Astra proposal/);
    assert.match(callbacks[1].text, /Neon proposal/);
    assert.match(callbacks[1].text, /Opus proposal/);

    // 3. notifyParent='none' does not trigger callback
    const silent = await dm.spawnDelegation({
      parentConversationId: parent.id,
      title: 'Silent task',
      prompt: 'Do silently',
      favorite: 2,
      notifyParent: 'none',
      coordinator: coord,
    });
    const silentNode = coord.sent[coord.sent.length - 1].assistantNode;
    nb.updateNode(silentNode.id, { status: 'completed', text: 'Done silently' }, { eventType: 'node_status' });
    await new Promise(r => setTimeout(r, 20));
    assert.equal(callbacks.length, 2);
  } finally {
    dm.close();
    nb.close();
    if (prevDisable !== undefined) process.env.CHATTERING_DISABLE_DELEGATION_CALLBACKS = prevDisable;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
