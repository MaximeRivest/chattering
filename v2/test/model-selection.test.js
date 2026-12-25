'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawn } = require('node:child_process');
const { chromiumBinary, chromiumAvailable, CHROMIUM_TEST_FLAGS } = require('../../test/helpers/chromium.js');
const { MasterNotebook } = require('../brain/notebook.js');
const { AgentCoordinator } = require('../brain/coordinator.js');
const { createV2Server } = require('../brain/server.js');
const { makeAdapterDescriptor, capabilitySupported } = require('../protocol/schema.js');

const skip = !chromiumAvailable() ? 'Chromium is required for browser E2E test' : false;

function makeFakeStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: k => map.delete(k),
    clear: () => map.clear(),
  };
}

test('findMatchingModel & Store preserve exact Pi provider and isolate saved defaults', async () => {
  const prevStorage = globalThis.localStorage;
  globalThis.localStorage = makeFakeStorage();
  try {
    const stateMod = await import(pathToFileURL(path.resolve(__dirname, '../ui/state.js')).href);
    const composerMod = await import(pathToFileURL(path.resolve(__dirname, '../ui/composer.js')).href);
    const timelineMod = await import(pathToFileURL(path.resolve(__dirname, '../ui/timeline.js')).href);

    const { Store, findMatchingModel } = stateMod;
    const { formatTargetLabel } = composerMod;
    const { modelLabelFor } = timelineMod;

    const piModels = [
      { id: 'anthropic/claude-opus-5-5', provider: 'anthropic', modelId: 'claude-opus-5-5', label: 'claude-opus-5-5', group: 'anthropic' },
      { id: 'claude-code-urlscan/claude-opus-5-5', provider: 'claude-code-urlscan', modelId: 'claude-opus-5-5', label: 'claude-opus-5-5', group: 'claude-code-urlscan' },
      { id: 'openai/gpt-5', provider: 'openai', modelId: 'gpt-5', label: 'gpt-5', group: 'openai' },
    ];

    // 1. Exact provider/model match must beat earlier bare-model-name collisions
    const exact = findMatchingModel(piModels, 'claude-code-urlscan/claude-opus-5-5');
    assert.equal(exact && exact.id, 'claude-code-urlscan/claude-opus-5-5');

    // 2. Explicit unknown provider must NOT silently remap onto anthropic
    assert.equal(findMatchingModel(piModels, 'other-proxy/claude-opus-5-5'), null);

    // 3. Unqualified model id still resolves by modelId/label
    const unqual = findMatchingModel(piModels, 'gpt-5');
    assert.equal(unqual && unqual.id, 'openai/gpt-5');

    // 4. Store._syncSelectionFromConversation keeps claude-code-urlscan/claude-opus-5-5
    const store = new Store();
    store.agents = [
      {
        connectionId: 'pi:default',
        agentId: 'pi',
        account: 'default',
        accountLabel: 'Pi',
        available: true,
        models: piModels,
      },
      {
        connectionId: 'agy:default',
        agentId: 'agy',
        account: 'default',
        accountLabel: 'Antigravity',
        available: true,
        models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon' }],
      },
    ];

    // User explicitly picked urlscan as their preferred model
    store.selectedTargets = [{
      agentId: 'pi',
      accountId: 'default',
      modelId: 'claude-code-urlscan/claude-opus-5-5',
      modelLabel: 'claude-opus-5-5',
    }];
    store.savePreferences('targets');

    // Syncing from a conversation that used claude-code-urlscan keeps urlscan
    store.conversation = { id: 'c1', headNodeId: 'a1' };
    store.nodes = new Map([
      ['u1', { id: 'u1', parentId: null, kind: 'user', text: 'hi' }],
      ['a1', {
        id: 'a1',
        parentId: 'u1',
        kind: 'assistant',
        agentId: 'pi',
        accountId: 'default',
        modelId: 'claude-code-urlscan/claude-opus-5-5',
        modelLabel: 'claude-opus-5-5',
        effort: 'deep',
      }],
    ]);
    store._syncSelectionFromConversation();
    assert.equal(store.selectedTargets[0].modelId, 'claude-code-urlscan/claude-opus-5-5');

    // Opening an older conversation with a different model and changing effort must NOT clobber ch2_targets
    store.conversation = { id: 'c2', headNodeId: 'a2' };
    store.nodes = new Map([
      ['u2', { id: 'u2', parentId: null, kind: 'user', text: 'old' }],
      ['a2', {
        id: 'a2',
        parentId: 'u2',
        kind: 'assistant',
        agentId: 'pi',
        accountId: 'default',
        modelId: 'anthropic/claude-opus-5-5',
        modelLabel: 'claude-opus-5-5',
      }],
    ]);
    store._syncSelectionFromConversation();
    assert.equal(store.selectedTargets[0].modelId, 'anthropic/claude-opus-5-5');
    store.selectedEffort = 'max';
    store.savePreferences('effort');

    // Starting a new blank draft restores the user's saved default (urlscan), not the old conv's model
    store.startBlankDraft({ cwd: '/tmp' });
    assert.equal(store.selectedTargets[0].modelId, 'claude-code-urlscan/claude-opus-5-5');
    assert.equal(store.selectedEffort, 'max');

    // 5. UI label disambiguation for duplicate model names vs unique names
    const urlscanLbl = formatTargetLabel(store, {
      agentId: 'pi',
      accountId: 'default',
      modelId: 'claude-code-urlscan/claude-opus-5-5',
      modelLabel: 'claude-opus-5-5',
    });
    assert.equal(urlscanLbl.chipText, 'claude-opus-5-5 · claude-code-urlscan');
    assert.equal(urlscanLbl.titleText, 'Pi · claude-code-urlscan/claude-opus-5-5');

    const uniqueLbl = formatTargetLabel(store, {
      agentId: 'pi',
      accountId: 'default',
      modelId: 'openai/gpt-5',
      modelLabel: 'gpt-5',
    });
    assert.equal(uniqueLbl.chipText, 'gpt-5');
    assert.equal(uniqueLbl.titleText, 'Pi · openai/gpt-5');

    const agyLbl = formatTargetLabel(store, {
      agentId: 'agy',
      accountId: 'default',
      modelId: 'gemini-4-neon',
      modelLabel: 'Gemini 4 Neon',
    });
    assert.equal(agyLbl.chipText, 'Gemini 4 Neon');

    // 6. Timeline model switch divider includes provider when modelId is provider-qualified
    assert.equal(
      modelLabelFor({ agentId: 'pi', modelId: 'claude-code-urlscan/claude-opus-5-5', modelLabel: 'claude-opus-5-5', effort: 'normal' }),
      'claude-opus-5-5 · claude-code-urlscan · pi'
    );
    assert.equal(
      modelLabelFor({ agentId: 'agy', modelId: 'gemini-4-neon', modelLabel: 'Gemini 4 Neon', effort: 'normal' }),
      'Gemini 4 Neon · agy'
    );
  } finally {
    globalThis.localStorage = prevStorage;
  }
});

async function launchCdpPage(t, url) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-modelsel-'));
  t.after(() => fs.rmSync(userDataDir, { recursive: true, force: true }));

  const bin = chromiumBinary();
  const proc = spawn(bin, [
    ...CHROMIUM_TEST_FLAGS,
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--window-size=1280,900',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  t.after(() => { try { proc.kill('SIGKILL'); } catch {} });

  const wsUrl = await new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => reject(new Error('Timed out waiting for Chromium DevTools URL: ' + stderr)), 15000);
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
  ws.onmessage = ev => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message));
      else p.resolve(msg.result);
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
      throw new Error('Page eval error: ' + (res.exceptionDetails.exception?.description || res.exceptionDetails.text));
    }
    return res.result ? res.result.value : undefined;
  };

  const waitFor = async (expr, label, timeoutMs = 10000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (await evalJs(`Boolean(${expr})`)) return true;
      await new Promise(r => setTimeout(r, 50));
    }
    throw new Error(`Timed out waiting for: ${label}`);
  };

  return { evalJs, waitFor, cdp };
}

test('Real Chromium E2E: Pi provider selection survives refresh, reopen, and new conversations', { skip, timeout: 60000 }, async t => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-ms-proj-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-ms-db-'));
  t.after(() => fs.rmSync(dbDir, { recursive: true, force: true }));

  const seenModelIds = [];
  const notebook = new MasterNotebook(path.join(dbDir, 'nb.db'));
  t.after(() => notebook.close());

  // Seed an older conversation that used anthropic/claude-opus-5-5
  const oldConv = notebook.createConversation({ title: 'Old anthropic chat', cwd: workDir, projectId: 'proj' });
  const oldU = notebook.createNode({ conversationId: oldConv.id, parentId: null, kind: 'user', status: 'completed', text: 'old q', setHead: true });
  notebook.createNode({
    conversationId: oldConv.id,
    parentId: oldU.id,
    kind: 'assistant',
    status: 'completed',
    agentId: 'pi',
    accountId: 'default',
    modelId: 'anthropic/claude-opus-5-5',
    modelLabel: 'claude-opus-5-5',
    text: 'old reply',
    setHead: true,
  });

  const mockHands = {
    async call(op) {
      if (op === 'discover') {
        return [makeAdapterDescriptor({
          id: 'pi',
          name: 'Pi',
          maker: 'All configured providers',
          available: true,
          models: [
            { id: 'anthropic/claude-opus-5-5', provider: 'anthropic', modelId: 'claude-opus-5-5', label: 'claude-opus-5-5', group: 'anthropic' },
            { id: 'claude-code-urlscan/claude-opus-5-5', provider: 'claude-code-urlscan', modelId: 'claude-opus-5-5', label: 'claude-opus-5-5', group: 'claude-code-urlscan' },
          ],
          defaultModelId: 'anthropic/claude-opus-5-5',
          capabilities: {
            streaming: capabilitySupported('mock'),
            images: capabilitySupported('mock'),
            thinking: capabilitySupported('mock'),
            look: capabilitySupported('mock'),
            ask: capabilitySupported('mock'),
            full: capabilitySupported('mock'),
            nativeContinue: capabilitySupported('mock'),
            nativeFork: capabilitySupported('mock'),
          },
        })];
      }
      if (op === 'projectsList') return [{ id: 'proj', name: 'proj', path: workDir, hasMemory: false }];
      if (op === 'projectMemory') return null;
      return [];
    },
    async startRun(spec, { onEvent, onDone }) {
      seenModelIds.push(spec.modelId);
      setTimeout(() => {
        onEvent({ kind: 'text_delta', delta: `Answered with ${spec.modelId}` });
        onDone({ status: 'completed', text: `Answered with ${spec.modelId}` });
      }, 20);
      return { started: true };
    },
    async abortRun() { return { ok: true }; },
    async respondApproval() { return { ok: true }; },
  };

  const coordinator = new AgentCoordinator({ notebook, hands: mockHands });
  const srv = createV2Server({ notebook, coordinator, hands: mockHands });
  await new Promise(r => srv.server.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const port = srv.server.address().port;

  const { evalJs, waitFor, cdp } = await launchCdpPage(t, `http://127.0.0.1:${port}/`);
  await waitFor(`window.__chatteringV2 && window.__chatteringV2.store.agents.length > 0`, 'agents loaded');

  // 1. Pick claude-code-urlscan/claude-opus-5-5 from the model picker
  await evalJs(`document.querySelector('[data-model-btn]').click()`);
  await waitFor(`document.querySelector('[data-model-id="claude-code-urlscan/claude-opus-5-5"]')`, 'urlscan option rendered');
  await evalJs(`document.querySelector('[data-model-id="claude-code-urlscan/claude-opus-5-5"]').click()`);

  const chipAfterPick = await evalJs(`document.querySelector('[data-model-btn]').textContent.trim()`);
  assert.match(chipAfterPick, /claude-opus-5-5 · claude-code-urlscan/);

  // 2. Send Turn 1 in a new conversation
  await evalJs(`(() => {
    const ta = document.querySelector('[data-input]');
    ta.value = 'Turn 1 question';
    ta.dispatchEvent(new Event('input'));
    document.querySelector('[data-send-btn]').click();
  })()`);
  await waitFor(`document.querySelector('.md-body')?.textContent?.includes('Answered with claude-code-urlscan/claude-opus-5-5')`, 'turn 1 answered');
  const urlscanConvId = await evalJs(`window.__chatteringV2.store.activeConvId`);

  // 3. Reload the page completely and reopen the conversation (simulates Lilly refreshing Chattering!)
  await cdp('Page.reload', { ignoreCache: true });
  await waitFor(`window.__chatteringV2 && window.__chatteringV2.store.agents.length > 0`, 'reloaded agents');
  await evalJs(`window.__chatteringV2.openConversation(${JSON.stringify(urlscanConvId)})`);
  await waitFor(`window.__chatteringV2.store.activeConvId === ${JSON.stringify(urlscanConvId)}`, 'reopened conversation');

  const chipAfterReload = await evalJs(`document.querySelector('[data-model-btn]').textContent.trim()`);
  assert.match(chipAfterReload, /claude-opus-5-5 · claude-code-urlscan/, 'provider must stay claude-code-urlscan after refresh + reopen');

  // 4. Send Turn 2 and verify it STILL routes to claude-code-urlscan/claude-opus-5-5
  await evalJs(`(() => {
    const ta = document.querySelector('[data-input]');
    ta.value = 'Turn 2 follow-up';
    ta.dispatchEvent(new Event('input'));
    document.querySelector('[data-send-btn]').click();
  })()`);
  await waitFor(`document.querySelectorAll('.md-body').length >= 2`, 'turn 2 answered');
  assert.deepEqual(seenModelIds, ['claude-code-urlscan/claude-opus-5-5', 'claude-code-urlscan/claude-opus-5-5']);

  // 5. Open the older anthropic conversation, change effort (Shift+Tab), then start a new chat from scratch
  await evalJs(`window.__chatteringV2.openConversation(${JSON.stringify(oldConv.id)})`);
  await waitFor(`window.__chatteringV2.store.activeConvId === ${JSON.stringify(oldConv.id)}`, 'opened old anthropic conv');
  assert.match(
    await evalJs(`document.querySelector('[data-model-btn]').textContent.trim()`),
    /claude-opus-5-5 · anthropic/,
    'old anthropic conversation displays anthropic provider'
  );
  // Adjust thinking depth inside the old conversation (must NOT clobber saved ch2_targets!)
  await evalJs(`document.querySelector('[data-effort-btn]').click()`);
  await evalJs(`document.querySelector('[data-effort="deep"]').click()`);

  // Start a new conversation from scratch
  await evalJs(`document.getElementById('newChatBtn').click()`);
  await waitFor(`window.__chatteringV2.store.activeConvId === null`, 'started new blank draft');
  assert.match(
    await evalJs(`document.querySelector('[data-model-btn]').textContent.trim()`),
    /claude-opus-5-5 · claude-code-urlscan/,
    'new chat restores saved urlscan provider instead of leaking old anthropic conversation'
  );

  // Send in the brand-new conversation and verify it uses claude-code-urlscan/claude-opus-5-5
  await evalJs(`(() => {
    const ta = document.querySelector('[data-input]');
    ta.value = 'Fresh conversation question';
    ta.dispatchEvent(new Event('input'));
    document.querySelector('[data-send-btn]').click();
  })()`);
  await waitFor(`document.querySelector('.md-body')?.textContent?.includes('Answered with claude-code-urlscan/claude-opus-5-5')`, 'fresh conv answered with urlscan');
  assert.deepEqual(seenModelIds, [
    'claude-code-urlscan/claude-opus-5-5',
    'claude-code-urlscan/claude-opus-5-5',
    'claude-code-urlscan/claude-opus-5-5',
  ]);
});
