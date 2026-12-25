'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { chromiumBinary, chromiumAvailable, CHROMIUM_TEST_FLAGS } = require('../../test/helpers/chromium.js');
const { renderUserPartsIntoPrompt, buildHandoffContext } = require('../protocol/handoff.js');
const { MasterNotebook } = require('../brain/notebook.js');
const { AgentCoordinator } = require('../brain/coordinator.js');
const { createV2Server } = require('../brain/server.js');
const { makeAdapterDescriptor, capabilitySupported } = require('../protocol/schema.js');

const skip = !chromiumAvailable() ? 'Chromium is required for browser E2E test' : false;

test('handoff formats pasted parts cleanly for both standalone pastes and paste+instruction', () => {
  const pasted = { id: 'p1', kind: 'pasted', label: 'Pasted · 50 lines (2 KB)', text: 'Line 1\nLine 2\nFull prompt here' };

  // Standalone single pasted prompt: delivered directly without XML wrapper
  assert.equal(renderUserPartsIntoPrompt('', [pasted]), 'Line 1\nLine 2\nFull prompt here');

  // Pasted prompt + project memory with no separate instruction: keeps memory XML + raw pasted body
  const mem = { id: 'm1', kind: 'project-memory', label: 'Project Memory', text: 'Use strict mode.' };
  const withMem = renderUserPartsIntoPrompt('', [mem, pasted]);
  assert.match(withMem, /<project_memory label="Project Memory">\nUse strict mode\.\n<\/project_memory>\n\nLine 1\nLine 2\nFull prompt here$/);

  // Pasted text + explicit user instruction: wraps pasted text cleanly
  const withInstr = renderUserPartsIntoPrompt('Summarize the error above.', [pasted]);
  assert.match(withInstr, /<pasted_text label="Pasted · 50 lines \(2 KB\)">\nLine 1\nLine 2\nFull prompt here\n<\/pasted_text>\n\nSummarize the error above\./);

  // Cross-agent handoff preserves pasted text
  const handoff = buildHandoffContext([
    { id: 'u1', kind: 'user', text: 'Summarize this', parts: [pasted], blocks: [] },
    { id: 'a1', kind: 'assistant', agent_id: 'pi', text: 'Done.', parts: [], blocks: [{ kind: 'text', text: 'Done.' }] },
  ]);
  assert.equal(handoff.turns.length, 2);
  assert.match(handoff.turns[0].text, /\[Pasted text: Pasted · 50 lines \(2 KB\)\]/);
  assert.match(handoff.turns[0].text, /Full prompt here/);
});

async function launchCdpPage(t, url) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-longprompt-'));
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
      if (await evalJs(`Boolean(${expr})`)) return true;
      await new Promise(r => setTimeout(r, 50));
    }
    throw new Error(`Timed out waiting for: ${label}`);
  };

  return { evalJs, waitFor, pageErrors };
}

test('Real Chromium E2E: paste-as-chip, Ctrl+Z undo, inline, modal inspect, and auto-folding long user turns', { skip, timeout: 60000 }, async t => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-lp-proj-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));

  const receivedPrompts = [];
  const mockHands = {
    async call(op) {
      if (op === 'discover') {
        return [
          makeAdapterDescriptor({
            id: 'mock',
            name: 'Mock AI',
            maker: 'Test',
            available: true,
            models: [{ id: 'mock-1', label: 'Mock 1', efforts: ['low', 'medium', 'high'] }],
            capabilities: { look: capabilitySupported(), ask: capabilitySupported(), full: capabilitySupported() },
          }),
        ];
      }
      if (op === 'projectsList') return [{ id: 'demo-proj', name: 'demo-proj', path: workDir, isGit: false, hasMemory: false, mtimeMs: Date.now() }];
      if (op === 'projectMemory') return null;
      if (op === 'filesList' || op === 'filesSearch') return [];
      if (op === 'gitDiff') return { isGit: false, branch: '', files: [], diff: '' };
      return null;
    },
    async startRun(spec, handlers) {
      receivedPrompts.push(spec.promptText);
      setTimeout(() => {
        handlers.onEvent({ kind: 'text_delta', delta: 'Got it! Processed your long input.' });
        handlers.onDone({ status: 'completed', nativeSessionId: 'mock-s1', text: 'Got it! Processed your long input.' });
      }, 30);
      return { started: true, runId: spec.runId };
    },
    async abortRun() { return { ok: true }; },
    async respondApproval() { return { ok: true }; },
  };

  const notebook = new MasterNotebook(':memory:');
  t.after(() => notebook.close());
  const coordinator = new AgentCoordinator({ notebook, hands: mockHands });
  const srv = createV2Server({ notebook, hands: mockHands, coordinator });
  await new Promise(r => srv.server.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const port = srv.server.address().port;

  const { evalJs, waitFor, pageErrors } = await launchCdpPage(t, `http://127.0.0.1:${port}/`);
  await waitFor(`window.__chatteringV2 && window.__chatteringV2.store.wsState === 'live' && document.querySelector('[data-input]')`, 'composer input');

  const bigPaste = Array.from({ length: 50 }, (_, i) => `Line ${i + 1}: detailed specification paragraph for Quiver architecture review.`).join('\n');

  // 1. Pasting a large block turns it into a clickable chip without flooding the textarea
  const afterPaste = await evalJs(`(() => {
    const ta = document.querySelector('[data-input]');
    ta.focus();
    const dt = new DataTransfer();
    dt.setData('text/plain', ${JSON.stringify(bigPaste)});
    const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
    ta.dispatchEvent(ev);
    const chip = document.querySelector('.ctx-chip.pasted');
    return {
      taValue: ta.value,
      chipText: chip ? chip.querySelector('.ctx-chip-label').textContent.trim() : '',
      hasInlineBtn: Boolean(chip && chip.querySelector('[data-inline-part]')),
    };
  })()`);
  assert.equal(afterPaste.taValue, '', 'textarea stays clean when huge text is pasted');
  assert.match(afterPaste.chipText, /Pasted · 50 lines/);
  assert.equal(afterPaste.hasInlineBtn, true);

  // 2. Pressing Ctrl+Z right after pasting unwraps the chip straight back into the textarea
  const afterUndo = await evalJs(`(() => {
    const ta = document.querySelector('[data-input]');
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, bubbles: true, cancelable: true }));
    return {
      taLen: ta.value.length,
      chipsLeft: document.querySelectorAll('.ctx-chip.pasted').length,
    };
  })()`);
  assert.equal(afterUndo.taLen, bigPaste.length, 'Ctrl+Z restores full pasted text into textarea');
  assert.equal(afterUndo.chipsLeft, 0);

  // 3. Send that huge direct text prompt -> should auto-fold in the timeline!
  await evalJs(`document.querySelector('[data-send-btn]').click()`);
  await waitFor(`document.querySelectorAll('.answer-card').length === 1 && document.querySelector('.answer-card').dataset.status === 'completed'`, 'first answer completed');

  const foldCheck = await evalJs(`(() => {
    const turn = document.querySelector('.turn-user');
    const foldedHeight = turn.getBoundingClientRect().height;
    const isFolded = turn.classList.contains('is-folded');
    const btnText = turn.querySelector('[data-toggle-user-fold]')?.textContent.trim() || '';
    turn.querySelector('[data-toggle-user-fold]').click();
    const expandedHeight = document.querySelector('.turn-user').getBoundingClientRect().height;
    const hasStickyBar = Boolean(document.querySelector('.turn-user.is-expanded .turn-user-sticky-bar'));
    const hasJumpReply = Boolean(document.querySelector('.turn-user.is-expanded [data-jump-reply]'));
    document.querySelector('.turn-user.is-expanded [data-toggle-user-fold]').click();
    const collapsedAgain = document.querySelector('.turn-user').classList.contains('is-folded');
    return { isFolded, foldedHeight, btnText, expandedHeight, hasStickyBar, hasJumpReply, collapsedAgain };
  })()`);
  assert.equal(foldCheck.isFolded, true, 'long direct prompt folds by default');
  assert.ok(foldCheck.foldedHeight < 360, `folded user turn stays compact (was ${foldCheck.foldedHeight}px)`);
  assert.match(foldCheck.btnText, /Show all · 50 lines/);
  assert.ok(foldCheck.expandedHeight > foldCheck.foldedHeight + 300, 'expanding reveals full prompt');
  assert.equal(foldCheck.hasStickyBar, true, 'expanded turn shows sticky Collapse bar');
  assert.equal(foldCheck.hasJumpReply, true, 'expanded turn shows jump-to-reply button');
  assert.equal(foldCheck.collapsedAgain, true, 'clicking Collapse folds the turn back');

  // 4. Now paste as chip + short instruction, send, and verify clickable chip modal in timeline
  await evalJs(`(() => {
    const ta = document.querySelector('[data-input]');
    ta.focus();
    const dt = new DataTransfer();
    dt.setData('text/plain', ${JSON.stringify(bigPaste)});
    ta.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    ta.value = 'Please review the attached spec.';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('[data-send-btn]').click();
  })()`);
  await waitFor(`document.querySelectorAll('.answer-card').length === 2 && document.querySelectorAll('.answer-card')[1].dataset.status === 'completed'`, 'second answer completed');

  assert.equal(receivedPrompts.length, 2);
  assert.match(receivedPrompts[1], /<pasted_text label="Pasted · 50 lines/);
  assert.match(receivedPrompts[1], /Please review the attached spec\./);

  const chipModalCheck = await evalJs(`(() => {
    const turns = document.querySelectorAll('.turn-user');
    const second = turns[1];
    const chipBtn = second.querySelector('button[data-inspect-turn-part]');
    const turnHeight = second.getBoundingClientRect().height;
    chipBtn.click();
    const modalOpen = !document.getElementById('modalBackdrop').hidden;
    const modalText = document.querySelector('#modalCard .modal-pre')?.textContent || '';
    return {
      turnHeight,
      chipLabel: chipBtn.textContent.trim(),
      modalOpen,
      hasLine50: modalText.includes('Line 50:'),
    };
  })()`);
  assert.ok(chipModalCheck.turnHeight < 180, 'pasted-chip turn stays super compact in timeline');
  assert.match(chipModalCheck.chipLabel, /Pasted · 50 lines/);
  assert.equal(chipModalCheck.modalOpen, true);
  assert.equal(chipModalCheck.hasLine50, true);
  assert.deepEqual(pageErrors, [], 'zero page errors');
});
