'use strict';
// Unit + real Chromium E2E tests for Chattering v2 live thinking & reasoning UX:
//   1. `summarizeRunningNode` picks the latest streaming block (so thinking after
//      text + completed tool shows `◌ thinking`, never stale `█ writing`).
//   2. `formatTurnUsage` surfaces hidden/encrypted reasoning tokens when
//      `usage.thinking > 0` and no visible thinking text was emitted.
//   3. Real browser E2E: Glass Wall & inline timeline render Markdown thinking,
//      preserve manual scroll position inside `.thinking-body` during live deltas,
//      expand/collapse long thinking height cleanly, and show hidden-thought metadata.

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

const skipBrowser = !chromiumAvailable() ? 'Chromium is required for browser E2E test' : false;

test('live-strip summarizeRunningNode tracks active thinking after prior text and tools', async () => {
  const { summarizeRunningNode } = await import(pathToFileURL(path.join(__dirname, '../ui/live-strip.js')).href);
  const now = Date.now();
  const node = {
    createdAt: new Date(now - 5000).toISOString(),
    blocks: [
      { kind: 'thinking', text: 'First thought step' },
      { kind: 'text', text: 'Let me check that file first.' },
      { kind: 'tool', callId: 't1', name: 'read_file', done: true, output: 'ok' },
      { kind: 'thinking', text: '**Synthesizing** the result from the file' },
    ],
  };
  const info = summarizeRunningNode(node, now, new Map());
  assert.match(info.summaryText, /^2 steps · ◌ thinking · 41 chars — Synthesizing the result from the file$/);
  assert.doesNotMatch(info.summaryText, /writing/);

  // Once a newer text block follows the second thinking block, strip transitions to writing and counts both thinking steps
  node.blocks.push({ kind: 'text', text: 'Here is the final answer.' });
  const info2 = summarizeRunningNode(node, now, new Map());
  assert.match(info2.summaryText, /^3 steps · █ writing · 25 chars — Here is the final answer\.$/);
});

test('usage formatTurnUsage surfaces hidden reasoning tokens only when visible thinking is absent', async () => {
  const { formatTurnUsage } = await import(pathToFileURL(path.join(__dirname, '../ui/usage.js')).href);
  const hidden = formatTurnUsage(
    { contextTokens: 12000, output: 450, thinking: 820 },
    { agentId: 'codex', modelId: 'gpt-6.3-astra', hasVisibleThinking: false }
  );
  assert.match(hidden.text, /820 thought \(hidden\)/);
  assert.match(hidden.title, /kept hidden\/encrypted by provider/);

  const visible = formatTurnUsage(
    { contextTokens: 12000, output: 450, thinking: 820 },
    { agentId: 'codex', modelId: 'gpt-6.3-astra', hasVisibleThinking: true }
  );
  assert.doesNotMatch(visible.text, /hidden/);
});

async function launchCdpPage(t, url) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-think-chrome-'));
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
      throw new Error('Page eval error: ' + (res.exceptionDetails.exception?.description || res.exceptionDetails.text));
    }
    return res.result ? res.result.value : undefined;
  };

  const waitFor = async (expr, timeoutMs = 10000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const v = await evalJs(expr);
      if (v) return v;
      await new Promise(r => setTimeout(r, 40));
    }
    throw new Error('Timed out waiting for: ' + expr);
  };

  return { evalJs, waitFor, pageErrors };
}

test('Real Chromium E2E: Markdown thinking in Glass Wall & timeline, scroll preservation during live deltas, expand toggle, and hidden thought badge', { skip: skipBrowser, timeout: 45000 }, async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-think-e2e-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  let pushMoreThinking = null;
  let finishLiveTurn = null;

  const mockHands = {
    async call(op) {
      if (op === 'discover') {
        return [
          makeAdapterDescriptor({
            id: 'pi',
            name: 'Pi',
            maker: 'Pi',
            available: true,
            models: [{ id: 'mock-thinker', label: 'Mock Thinker', group: 'Test', efforts: ['low', 'medium', 'high'], supportsImages: true }],
            defaultModelId: 'mock-thinker',
            capabilities: {
              streaming: capabilitySupported('mock'),
              thinking: capabilitySupported('mock'),
              look: capabilitySupported('mock'),
              ask: capabilitySupported('mock'),
              full: capabilitySupported('mock'),
            },
          }),
        ];
      }
      if (op === 'projectsList') return [{ id: 'demo', name: 'demo', path: tmp, isGit: false, hasMemory: false, mtimeMs: Date.now() }];
      if (op === 'filesList') return [];
      if (op === 'gitDiff') return { isGit: false, branch: '', files: [], diff: '' };
      return null;
    },
    async startRun(spec, handlers) {
      if (String(spec.promptText || '').includes('hidden-reasoning')) {
        setTimeout(() => {
          handlers.onEvent({ kind: 'text_delta', delta: 'Quick answer with hidden chain of thought.' });
          const usage = { contextTokens: 5000, inputNew: 5000, output: 120, thinking: 512 };
          handlers.onEvent({ kind: 'usage', usage });
          handlers.onDone({ status: 'completed', text: 'Quick answer with hidden chain of thought.', usage });
        }, 40);
      } else {
        // Multi-step turn: text -> completed tool -> long Markdown thinking (controlled by test!)
        setTimeout(() => {
          handlers.onEvent({ kind: 'text_delta', delta: 'Let me inspect the codebase first.' });
          handlers.onEvent({ kind: 'tool_start', callId: 'c1', name: 'read_file', args: { Path: 'a.js' }, summary: 'a.js' });
          handlers.onEvent({ kind: 'tool_end', callId: 'c1', name: 'read_file', output: 'file ok', isError: false });
          const longMd = '**Analyzing Architecture**\n\n- Check `live-strip.js` ordering\n- Check scroll retention\n\n'
            + Array.from({ length: 30 }, (_, i) => `Paragraph ${i + 1}: Detailed reasoning line with **emphasis** and \`code_${i + 1}\` to ensure the thinking box is tall enough to scroll smoothly.`).join('\n\n');
          handlers.onEvent({ kind: 'thinking_delta', delta: longMd });
        }, 40);
        pushMoreThinking = extra => {
          handlers.onEvent({ kind: 'thinking_delta', delta: extra });
        };
        finishLiveTurn = () => {
          handlers.onEvent({ kind: 'text_delta', delta: 'Final answer after deep thinking.' });
          handlers.onDone({ status: 'completed', text: 'Let me inspect the codebase first.Final answer after deep thinking.' });
        };
      }
      return { started: true, runId: spec.runId };
    },
    async abortRun() { return { ok: true }; },
    async respondApproval() { return { ok: true }; },
  };

  const notebook = new MasterNotebook(path.join(tmp, 'v2.db'));
  t.after(() => notebook.close());
  const coordinator = new AgentCoordinator({ notebook, hands: mockHands });
  const srv = createV2Server({ notebook, coordinator, hands: mockHands });
  await new Promise(r => srv.server.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());

  const port = srv.server.address().port;
  const { evalJs, waitFor, pageErrors } = await launchCdpPage(t, `http://127.0.0.1:${port}/`);
  await waitFor(`window.__chatteringV2 && window.__chatteringV2.store.wsState === 'live' && document.querySelector('[data-input]')`);

  // 1. Trigger live multi-step turn
  await evalJs(`(() => {
    const inp = document.querySelector('[data-input]');
    inp.value = 'test live thinking';
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('[data-send-btn]').click();
  })()`);

  // Folded Live Strip must show active `◌ thinking`, NOT stale `█ writing` from the earlier text block
  await waitFor(`(document.querySelector('[data-v2-ls-sum]')?.textContent || '').includes('◌ thinking')`);
  const stripSum = await evalJs(`document.querySelector('[data-v2-ls-sum]').textContent`);
  assert.match(stripSum, /◌ thinking/);
  assert.doesNotMatch(stripSum, /█ writing/);

  // Open Glass Wall and verify Markdown rendering (strong + code, no raw **)
  await evalJs(`document.querySelector('[data-v2-ls-line]').click()`);
  await waitFor(`document.querySelector('.v2-ls-blocks .ls-think.md-think strong')`);
  const glassCheck = await evalJs(`(() => {
    const el = document.querySelector('.v2-ls-blocks .ls-think.md-think');
    return {
      strong: el.querySelector('strong')?.textContent || '',
      codeCount: el.querySelectorAll('code').length,
      hasRawStars: el.textContent.includes('**'),
    };
  })()`);
  assert.equal(glassCheck.strong, 'Analyzing Architecture');
  assert.ok(glassCheck.codeCount >= 5);
  assert.equal(glassCheck.hasRawStars, false);

  // Close Glass Wall, open inline steps box, scroll halfway down `.thinking-body`, and verify scrollTop survives live streaming deltas!
  await evalJs(`document.querySelector('[data-v2-ls-line]').click()`);
  await evalJs(`(() => {
    const det = document.querySelector('.timeline-row details.v2-steps');
    if (det && !det.open) det.querySelector('summary').click();
  })()`);
  await waitFor(`document.querySelector('.thinking-body.md-think strong')`);

  const scrollSetup = await evalJs(`(() => {
    const box = document.querySelector('.thinking-body.md-think');
    box.scrollTop = 180;
    return { scrollHeight: box.scrollHeight, clientHeight: box.clientHeight, scrollTop: box.scrollTop };
  })()`);
  assert.ok(scrollSetup.scrollHeight > scrollSetup.clientHeight + 100, 'thinking box should be scrollable');
  assert.equal(scrollSetup.scrollTop, 180);

  // Stream another live thinking delta and verify scrollTop stays at 180 (not reset to 0!)
  pushMoreThinking('\n\n**Appended live chunk** while user is reading earlier paragraphs.');
  await waitFor(`(document.querySelector('.thinking-body.md-think')?.textContent || '').includes('Appended live chunk')`);
  const afterDeltaTop = await evalJs(`document.querySelector('.thinking-body.md-think').scrollTop`);
  assert.ok(Math.abs(afterDeltaTop - 180) <= 2, `expected scrollTop ~180 after live delta, got ${afterDeltaTop}`);

  // Finish live turn and verify `full` / `compact` expand toggle works
  finishLiveTurn();
  await waitFor(`(document.body.textContent || '').includes('Final answer after deep thinking.')`);
  const expandBefore = await evalJs(`(() => {
    const btn = document.querySelector('[data-toggle-think-expand]');
    const box = document.querySelector('.thinking-body.md-think');
    return { btnText: btn?.textContent, expanded: box.classList.contains('is-expanded') };
  })()`);
  assert.equal(expandBefore.btnText, 'full');
  assert.equal(expandBefore.expanded, false);

  await evalJs(`document.querySelector('[data-toggle-think-expand]').click()`);
  await waitFor(`document.querySelector('.thinking-body.md-think.is-expanded')`);
  const expandAfter = await evalJs(`document.querySelector('[data-toggle-think-expand]').textContent`);
  assert.equal(expandAfter, 'compact');

  // 2. Second turn with hidden reasoning tokens (usage.thinking = 512, zero thinking blocks)
  await evalJs(`(() => {
    const inp = document.querySelector('[data-input]');
    inp.value = 'hidden-reasoning check';
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('[data-send-btn]').click();
  })()`);
  await waitFor(`(document.body.textContent || '').includes('512 thought (hidden)')`);

  assert.deepEqual(pageErrors, [], 'zero runtime exceptions in browser');
});
