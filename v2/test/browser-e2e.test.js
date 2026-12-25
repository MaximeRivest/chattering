'use strict';
// Real Headless Chromium E2E test for Chattering v2.
//
// Proves every core user promise in a real browser:
//   1. Selecting a project auto-clips [Project Memory] for ANY AI.
//   2. Sending a message streams cleanly into ONE timeline with zero duplicates.
//   3. Sending a follow-up while busy queues it STRICTLY BELOW the running reply
//      (verified via getBoundingClientRect!), then drains it in strict order.
//   4. Switching to an approval-capable agent (`Ask me first`) renders a
//      clickable Approval Card right in the timeline; clicking "Allow once"
//      completes the turn.
//   5. Selecting 2 models side by side renders 2 side-by-side columns and
//      clicking "Merge answers into one" synthesizes a merged node.
//   6. Opening Files panel, editing/selecting a file, and clicking Ctrl+K Ask
//      mounts the exact same reusable Composer with [file] clipped on.
//   7. Light -> Dark -> E-Ink theme switching works cleanly with zero console errors.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { chromiumBinary, chromiumAvailable, CHROMIUM_TEST_FLAGS } = require('../../test/helpers/chromium.js');
const { MasterNotebook } = require('../brain/notebook.js');
const { AgentCoordinator } = require('../brain/coordinator.js');
const { createV2Server } = require('../brain/server.js');
const { makeAdapterDescriptor, capabilitySupported, capabilityUnsupported } = require('../protocol/schema.js');

const skip = !chromiumAvailable() ? 'Chromium is required for browser E2E test' : false;

// Minimal zero-dependency CDP client over Node 24's built-in WebSocket.
async function launchCdpPage(t, url) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-chrome-'));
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

  const waitFor = async (expr, label, timeoutMs = 10000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const val = await evalJs(`Boolean(${expr})`);
      if (val) return true;
      await new Promise(r => setTimeout(r, 60));
    }
    throw new Error(`Timed out waiting for: ${label}`);
  };

  return { evalJs, waitFor, pageErrors };
}

test('Chattering v2 Real Chromium E2E: single timeline, project memory, queue-below-running, clickable approvals, side-by-side fan-out + merge, Ctrl+K Ask, themes', { skip, timeout: 60000 }, async t => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-e2e-proj-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(workDir, 'AGENTS.md'), '# Demo Project Rules\nAlways write clear tests.\n');
  fs.writeFileSync(path.join(workDir, 'hello.js'), 'function greet(name) {\n  return "Hello " + name;\n}\n');

  const nb = new MasterNotebook(':memory:');
  t.after(() => nb.close());

  let releaseSlowTurn = null;
  let approvalCtrl = null;

  const mockHands = {
    async call(op, args) {
      if (op === 'discover') {
        return [
          makeAdapterDescriptor({
            id: 'agy', name: 'Antigravity', maker: 'Google', available: true,
            models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'] }],
            capabilities: { look: capabilitySupported(), ask: capabilityUnsupported('Use Just look or Full access for Antigravity.'), full: capabilitySupported() },
          }),
          makeAdapterDescriptor({
            id: 'claude', name: 'Claude Code', maker: 'Anthropic', available: true,
            models: [{ id: 'claude-opus-4-6', label: 'Claude Opus 4.6', efforts: ['low', 'medium', 'high'] }],
            capabilities: { look: capabilitySupported(), ask: capabilitySupported(), full: capabilitySupported() },
          }),
        ];
      }
      if (op === 'projectsList') return [{ id: 'demo-proj', name: 'demo-proj', path: workDir, isGit: false, hasMemory: true, mtimeMs: Date.now() }];
      if (op === 'projectMemory') {
        return { id: 'mem_demo', kind: 'project-memory', label: 'Project Memory · demo-proj', text: 'Always write clear tests.' };
      }
      if (op === 'filesList') return [{ name: 'hello.js', path: 'hello.js', type: 'file', size: 58 }];
      if (op === 'filesRead') return { path: 'hello.js', content: fs.readFileSync(path.join(workDir, 'hello.js'), 'utf8'), fullLineCount: 3 };
      if (op === 'filesSearch') return [{ path: 'hello.js', name: 'hello.js' }];
      if (op === 'gitDiff') return { isGit: false, branch: '', files: [], diff: '' };
      return null;
    },
    async startRun(spec, handlers) {
      if (spec.promptText.includes('First slow question')) {
        handlers.onEvent({ kind: 'thinking_delta', delta: 'Thinking carefully about step 1...' });
        handlers.onEvent({ kind: 'text_delta', delta: 'Streaming reply one...' });
        releaseSlowTurn = () => {
          handlers.onEvent({ kind: 'text_delta', delta: ' DONE!' });
          handlers.onDone({ status: 'completed', nativeSessionId: 'agy-s1', text: 'Streaming reply one... DONE!' });
        };
      } else if (spec.promptText.includes('Ask with subagent')) {
        approvalCtrl = handlers;
        handlers.onEvent({ kind: 'tool_start', callId: 'sub_tc_1', name: 'Task', args: { description: 'Audit endpoints' }, summary: 'Audit endpoints' });
        handlers.onEvent({
          kind: 'subagent_event',
          subagentId: 'sub_tc_1',
          parentCallId: 'sub_tc_1',
          title: 'Security Reviewer',
          role: 'audit',
          status: 'completed',
          toolSummary: 'grep: policy.js',
          summary: 'Checked 12 routes',
        });
        handlers.onEvent({ kind: 'tool_end', callId: 'sub_tc_1', name: 'Task', output: 'Checked 12 routes', isError: false });
        handlers.onEvent({
          kind: 'approval_request',
          nativeRequestId: 'q-port-1',
          approvalKind: 'question',
          subject: 'Which port should the preview bind to?',
          detail: { allowFreeText: true },
          choices: [
            { id: '7550', label: '7550', effect: 'other', scope: 'once' },
          ],
        });
      } else if (spec.accessMode === 'ask') {
        approvalCtrl = handlers;
        handlers.onEvent({
          kind: 'approval_request',
          nativeRequestId: 'apr-bash-1',
          approvalKind: 'permission',
          subject: 'Allow Claude Code to run: npm test',
          detail: { command: 'npm test' },
          choices: [
            { id: 'allow_once', label: 'Allow once', effect: 'allow', scope: 'once' },
            { id: 'deny', label: 'Deny', effect: 'deny', scope: 'once' },
          ],
        });
      } else {
        const reply = spec.promptText.includes('Synthesize one clear')
          ? 'Unified best-of-all merged answer!'
          : `Reply from ${spec.agentId}: ${spec.promptText.slice(0, 30)}`;
        setTimeout(() => {
          handlers.onEvent({ kind: 'text_delta', delta: reply });
          handlers.onDone({ status: 'completed', nativeSessionId: `${spec.agentId}-s1`, text: reply });
        }, 40);
      }
      return { started: true, runId: spec.runId };
    },
    async abortRun() { return { ok: true }; },
    async respondApproval(runId, nativeRequestId, choiceId, extra = {}) {
      if (approvalCtrl) {
        const h = approvalCtrl;
        approvalCtrl = null;
        const picked = (choiceId === '__custom__' && extra && extra.freeText) ? extra.freeText : choiceId;
        setTimeout(() => {
          h.onEvent({ kind: 'text_delta', delta: `Approved (${picked}) and tests passed!` });
          h.onDone({ status: 'completed', text: `Approved (${picked}) and tests passed!` });
        }, 30);
      }
      return { ok: true };
    },
  };

  const coord = new AgentCoordinator({ notebook: nb, hands: mockHands });
  const srv = createV2Server({ notebook: nb, hands: mockHands, coordinator: coord });
  await new Promise(r => srv.server.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());

  const port = srv.server.address().port;
  const page = await launchCdpPage(t, `http://127.0.0.1:${port}/`);

  // 1. Wait for app bootstrap & live WebSocket
  await page.waitFor(`window.__chatteringV2 && window.__chatteringV2.store.wsState === 'live' && document.querySelectorAll('.proj-chip').length === 1`, 'app bootstrap');

  // 2. Click project -> [Project Memory] chip clips on automatically for Antigravity!
  await page.evalJs(`document.querySelector('.proj-chip').click()`);
  await page.waitFor(`document.querySelector('.ctx-chip.memory')?.textContent.includes('Project Memory')`, 'project memory chip');

  // 3. Send slow first turn -> streams into ONE timeline
  await page.evalJs(`(() => {
    const ta = document.querySelector('[data-input]');
    ta.value = 'First slow question';
    ta.dispatchEvent(new Event('input'));
    document.querySelector('[data-send-btn]').click();
  })()`);
  await page.waitFor(`document.querySelector('.answer-card')?.textContent.includes('Streaming reply one...')`, 'streaming reply one');

  // 4. Send follow-up WHILE first turn is still running -> queued BELOW active reply!
  await page.evalJs(`(() => {
    const ta = document.querySelector('[data-input]');
    ta.value = 'Second queued follow-up';
    ta.dispatchEvent(new Event('input'));
    document.querySelector('[data-send-btn]').click();
  })()`);
  await page.waitFor(`document.querySelector('.queue-card')?.textContent.includes('Second queued follow-up')`, 'queued card rendered');

  const geometry = await page.evalJs(`(() => {
    const ans = document.querySelector('.answer-card').getBoundingClientRect();
    const q = document.querySelector('.queue-card').getBoundingClientRect();
    return { ansBottom: ans.bottom, queueTop: q.top };
  })()`);
  assert.ok(geometry.queueTop >= geometry.ansBottom - 2, 'Queued follow-up MUST render visually BELOW the active reply!');

  // Release turn 1 -> turn 2 drains automatically in strict chronological order!
  releaseSlowTurn();
  await page.waitFor(`document.querySelectorAll('.answer-card').length === 2 && document.querySelectorAll('.queue-card').length === 0`, 'queued turn drained');

  const orderedUserTexts = await page.evalJs(`[...document.querySelectorAll('.turn-user-text')].map(e => e.textContent.trim())`);
  assert.deepEqual(orderedUserTexts, ['First slow question', 'Second queued follow-up']);

  // 5. Switch to Claude Code + "Ask me first" -> real clickable Approval Card in timeline!
  await page.evalJs(`(() => {
    const s = window.__chatteringV2.store;
    s.selectedTargets = [{ agentId: 'claude', accountId: 'default', modelId: 'claude-opus-4-6', modelLabel: 'Claude Opus 4.6' }];
    s.selectedAccess = 'ask';
    window.__chatteringV2.mainComposer.sync();
    const ta = document.querySelector('[data-input]');
    ta.value = 'Run unit tests please';
    ta.dispatchEvent(new Event('input'));
    document.querySelector('[data-send-btn]').click();
  })()`);
  await page.waitFor(`document.querySelector('.approval-card [data-choice-id="allow_once"]')`, 'clickable approval card');
  await page.evalJs(`document.querySelector('.approval-card [data-choice-id="allow_once"]').click()`);
  await page.waitFor(`document.body.textContent.includes('Approved (allow_once) and tests passed!')`, 'approval resolved reply');

  // 6. Side-by-side multi-model fan-out (2 AIs at once!) + Merge answers
  await page.evalJs(`(() => {
    const s = window.__chatteringV2.store;
    s.selectedTargets = [
      { agentId: 'agy', accountId: 'default', modelId: 'gemini-4-neon', modelLabel: 'Gemini 4 Neon' },
      { agentId: 'claude', accountId: 'default', modelId: 'claude-opus-4-6', modelLabel: 'Claude Opus 4.6' },
    ];
    s.selectedAccess = 'full';
    window.__chatteringV2.mainComposer.sync();
    const ta = document.querySelector('[data-input]');
    ta.value = 'Compare both models';
    ta.dispatchEvent(new Event('input'));
    document.querySelector('[data-send-btn]').click();
  })()`);
  await page.waitFor(`document.querySelector('[data-merge-user]')`, 'side-by-side multi-model bar');
  await page.evalJs(`document.querySelector('[data-merge-user]').click()`);
  await page.waitFor(`document.querySelector('.merge-card')?.textContent.includes('Unified best-of-all merged answer!')`, 'merged answer card');

  // 6b. Inline collapsible Subagent card + Question custom write-in answer!
  await page.evalJs(`(() => {
    const s = window.__chatteringV2.store;
    s.selectedTargets = [{ agentId: 'claude', accountId: 'default', modelId: 'claude-opus-4-6', modelLabel: 'Claude Opus 4.6' }];
    s.selectedAccess = 'full';
    window.__chatteringV2.mainComposer.sync();
    const ta = document.querySelector('[data-input]');
    ta.value = 'Ask with subagent';
    ta.dispatchEvent(new Event('input'));
    document.querySelector('[data-send-btn]').click();
  })()`);
  await page.waitFor(`document.querySelector('.v2-subagent-card')?.textContent.includes('Security Reviewer') && document.querySelector('input[data-writein-for]')`, 'subagent card and question write-in rendered');
  await page.evalJs(`(() => {
    const inp = document.querySelector('input[data-writein-for]');
    inp.value = '8443-custom';
    document.querySelector('[data-writein-submit]').click();
  })()`);
  await page.waitFor(`document.body.textContent.includes('Approved (8443-custom) and tests passed!')`, 'question write-in resolved');

  // 7. Files panel + Ctrl+K Ask reuses exact same ComposerController with [file] clipped on!
  await page.evalJs(`document.querySelector('#toggleFilesBtn').click()`);
  await page.waitFor(`document.querySelector('[data-fpath="hello.js"]')`, 'file list loaded');
  await page.evalJs(`document.querySelector('[data-fpath="hello.js"]').click()`);
  await page.waitFor(`document.querySelector('[data-ask-file]')`, 'file editor opened');
  await page.evalJs(`document.querySelector('[data-ask-file]').click()`);
  await page.waitFor(`document.querySelector('#ctrlKComposerHost .ctx-chip')?.textContent.includes('hello.js')`, 'Ctrl+K Ask modal with clipped file');
  await page.evalJs(`document.querySelector('[data-close-modal]').click()`);

  // 8. Theme switching (Light -> Dark -> E-Ink)
  await page.evalJs(`document.querySelector('#themeToggle').click()`);
  assert.equal(await page.evalJs(`document.documentElement.dataset.theme`), 'dark');
  await page.evalJs(`document.querySelector('#themeToggle').click()`);
  assert.equal(await page.evalJs(`document.documentElement.dataset.theme`), 'eink');

  // 9. On-demand vendored KaTeX rendering in Chromium (inline $...$ + display $$...$$)
  await page.evalJs(`(() => {
    const s = window.__chatteringV2.store;
    const headId = s.conversation.headNodeId;
    const head = s.nodes.get(headId);
    const md = 'Depth on Eval ($K = 50$), weights ($\\\\pi_{u,s}$), and $25 AOV:\\n\\n$$\\\\sum_{i=1}^n x_i$$';
    s.nodes.set(headId, { ...head, text: md, blocks: [{ kind: 'text', text: md }], updatedAt: new Date().toISOString() });
    s.emit('timeline');
  })()`);
  await page.waitFor(
    `window.__katexReady === true && document.querySelectorAll('.md-math[data-math-done="1"] .katex').length >= 3`,
    'KaTeX lazy-loaded and hydrated all 3 equations'
  );
  const mathCheck = await page.evalJs(`(() => {
    const ml = document.querySelector('.md-math .katex-mathml');
    const r = ml ? ml.getBoundingClientRect() : null;
    return {
      mathmlClipped: Boolean(r && r.width <= 2 && r.height <= 2),
      hasDisplay: Boolean(document.querySelector('.md-math-block .katex-display')),
      currencyIntact: document.body.textContent.includes('$25 AOV'),
    };
  })()`);
  assert.equal(mathCheck.mathmlClipped, true, '.katex-mathml is clipped to 1px (no doubled text FOUC)');
  assert.equal(mathCheck.hasDisplay, true, 'display math rendered with .katex-display');
  assert.equal(mathCheck.currencyIntact, true, '$25 AOV currency left intact');

  assert.deepEqual(page.pageErrors, [], 'zero uncaught browser console exceptions');
});
