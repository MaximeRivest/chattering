'use strict';
// End-to-end browser verification of Antigravity's first-class hosted harness
// in Chattering (`agy-ui.js`, `harness/agy-runs.js`, `harness/agy-diffs.js`,
// `artifacts.js` Proceed workflow, `invoke_subagent` delegation cards, zero
// full-DOM `renderConv` wipes during streaming, and 1-click switch to/from
// Antigravity's own terminal program).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromiumAvailable } = require('./helpers/chromium');
const { viewerBrowser } = require('./helpers/viewer-browser');
const { terminalDeps } = require('../harness/terminal/deps');

const FAKE_AGY = path.join(__dirname, 'fixtures', 'fake-agy.js');
const skip = terminalDeps().error || (process.platform === 'win32' ? 'a Unix pseudoterminal' : !chromiumAvailable() ? 'Chromium is required' : false);

test('Antigravity in Chattering: native composer, dual-stream live turn with zero DOM wipes, diffs, Plan Proceed, subagent cards, and own-program switch', { skip, timeout: 180000 }, async t => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-native-bin-'));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  fs.writeFileSync(path.join(bin, 'agy'), `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE_AGY)} "$@"\n`, { mode: 0o755 });

  const setup = home => {
    const work = path.join(home, 'work');
    fs.mkdirSync(work, { recursive: true });
    fs.writeFileSync(path.join(work, 'hello.txt'), 'hello world\n');
    const agyDir = path.join(home, '.gemini', 'antigravity-cli');
    fs.mkdirSync(path.join(agyDir, 'conversations'), { recursive: true });
    fs.writeFileSync(path.join(agyDir, 'antigravity-oauth-token'), JSON.stringify({ email: 'test@example.com' }));
  };

  const b = await viewerBrowser(t, {
    setup,
    env: {
      CHATTERING_NO_CGROUP: '1',
      CHATTERING_NO_WATCH: '',
      CHATTERING_AGY: path.join(bin, 'agy'),
    },
  });
  const { evaluate: ev, until } = b, J = JSON.stringify;
  const api = async (p, body, method) => {
    const r = await fetch(b.base + p, {
      method: method || (body ? 'POST' : 'GET'),
      headers: { ...b.auth, 'Content-Type': 'application/json', Origin: b.base },
      ...(body ? { body: J(body) } : {}),
    });
    return { status: r.status, body: await r.json() };
  };

  await until(`sessions.length && nav.current() && window.LiveTerminal && LiveTerminal.conf`, 'app booted');
  await ev(`localStorage.setItem('chattering.chatV2', '0')`);

  // 1. Open + new draft in b.work, pick Antigravity: defaults to Chattering's native box!
  await ev(`showDraft(null)`);
  await until(`viewKind === 'draft' && !!document.querySelector('.ds-harness [data-harness="agy"]')`, 'draft screen');
  await ev(`draftState.d.folder = ${J(b.work)}; saveDraft(draftState.d); document.querySelector('.ds-harness [data-harness="agy"]').click()`);
  await until(`draftState && draftState.d.harness === 'agy' && !!document.querySelector('#agentText')`, 'Antigravity native draft composer');
  assert.equal(await ev(`!!draftState.d.inProgram`), false, 'defaults to Chattering native composer box');

  // Model strip & effort button populate from `agy --output-format json models`
  await until(`/Antigravity/.test(document.querySelector('#modelStrip')?.textContent || '') && /Gemini 3\\.1 Pro/.test(document.querySelector('#modelStrip')?.textContent || '')`, 'Antigravity model strip');
  assert.equal(await ev(`document.querySelector('#agentThink')?.hidden`), false, 'reasoning effort button visible');

  // 2. Send Turn 1 with EDIT_TEST + PLAN_TEST + SUBAGENT_TEST
  await ev(`$('agentText').value = 'Run EDIT_TEST PLAN_TEST SUBAGENT_TEST now'; $('agentText').dispatchEvent(new Event('input'))`);
  await ev(`sendDraft($('agentRun'))`);
  await until(`typeof current !== 'undefined' && current && /^agy:/.test(current.key || '') && !!document.getElementById('composerDock')`, 'Antigravity conversation opened');
  const key = await ev(`current.key`);

  // Plant a DOM sentinel on #composerDock to prove zero full-DOM renderConv wipes!
  await ev(`window.__dockSentinel = document.getElementById('composerDock')`);

  await until(`/Answered by gemini-3\\.1-pro-high/.test(document.querySelector('#conversationTranscript')?.textContent || '')`, 'Turn 1 settled in transcript');
  assert.equal(await ev(`document.getElementById('composerDock') === window.__dockSentinel`), true, 'composerDock survived Turn 1 settlement without DOM wipe');
  await until(`document.querySelectorAll('#liveReplies > *').length === 0`, 'Turn 1 cleared from #liveReplies even with trailing newline in stream-json');

  // 3. Verify quota meter & context tokens
  await until(`!document.getElementById('ctxMeter')?.hidden && /of 5h/.test(document.getElementById('ctxMeter')?.textContent || '')`, 'Antigravity 5h/wk quota meter');

  // 4. Verify SQLite diffs & StepChanges
  const diffs = await api('/api/conversation/diffs?id=' + encodeURIComponent(key));
  assert.equal(diffs.status, 200);
  assert.ok(diffs.body.events.some(e => e.path === path.join(b.work, 'hello.txt') && e.kind === 'edit' && e.outcome === 'applied'), 'hello.txt edit extracted from .db');
  await until(`document.querySelectorAll('#conversationTranscript .sc-strip').length > 0 && /hello\\.txt/.test(document.querySelector('#conversationTranscript .sc-strip').textContent)`, 'StepChanges strip rendered');

  // 5. Verify Subagent delegation card rendered & helper .db excluded from main list
  await until(`document.querySelectorAll('#conversationTranscript .dg-card').length === 1 && /✓ done/.test(document.querySelector('#conversationTranscript .dg-card').textContent) && /Subagent audit complete/.test(document.querySelector('#conversationTranscript .dg-card').textContent)`, 'subagent .dg-card rendered with live status & result');
  const visibleSubagents = await ev(`sessions.filter(s => s.key !== ${J(key)} && String(s.key).startsWith('agy:') && !s.delegationId).length`);
  assert.equal(visibleSubagents, 0, 'subagent helper .db is marked with delegationId so it does not pollute main lists');

  // 6. Verify Plan artifact card with `Proceed` button -> clicking Proceed sends Turn 2!
  await until(`!!document.querySelector('#conversationTranscript .art-card .art-proceed')`, 'Plan artifact Proceed button rendered');
  await ev(`window.__dockSentinel2 = document.getElementById('composerDock')`);
  await ev(`document.querySelector('#conversationTranscript .art-card .art-proceed').click()`);

  await until(`/Answered by gemini-3\\.1-pro-high[^]*Proceed/.test(document.querySelector('#conversationTranscript')?.textContent || '') && document.querySelectorAll('#conversationTranscript .msg.assistant').length >= 2`, 'Proceed sent Turn 2 and settled');
  assert.equal(await ev(`document.getElementById('composerDock') === window.__dockSentinel2`), true, 'composerDock survived Turn 2 streaming & settlement with zero DOM wipes');
  await until(`document.querySelectorAll('#liveReplies > *').length === 0`, 'Turn 2 cleared from #liveReplies with no stale Turn 1 prompt stuck below');

  // 7. Verify 1-click switch into Antigravity's own program and back to Chattering's box
  await until(`!!document.getElementById('ltUseHere')`, 'Continue in Antigravity\'s own program offered in + menu');
  assert.match(await ev(`document.getElementById('agyTerminal')?.textContent || ''`), /desktop terminal/i, 'desktop terminal menu item clearly distinguished from embedded own program');
  await ev(`document.getElementById('ltUseHere').click()`);
  await until(`!!document.querySelector('[data-live-terminal="1"]') && !!document.getElementById('ltLeave')`, 'switched to Antigravity\'s own program');
  await ev(`document.getElementById('ltLeave').click()`);
  await until(`!document.querySelector('[data-live-terminal="1"]') && !!document.getElementById('agentText')`, 'returned cleanly to Chattering\'s native composer');

  // 8. Verify live-run visibility, queued follow-up order (below #liveReplies), and clean abort
  await ev(`$('agentText').value = 'Run SLOW_TEST'; $('agentText').dispatchEvent(new Event('input')); $('agentRun').click()`);
  await until(`!document.getElementById('liveStrip')?.hidden && agentBusyKeys().has(${J(key)})`, 'live strip and busy state active');
  const active = await api('/api/agents/active');
  assert.equal(active.status, 200);
  const proc = (active.body.procs || []).find(p => p.key === key && p.owner === 'web' && p.busy === true);
  assert.ok(proc, 'hosted agy run appears in /api/agents/active procs as web + busy');
  assert.equal((active.body.running || []).some(r => r.key === key), false, 'hosted agy -p= run is not misclassified as external interactive terminal');

  // Queue a follow-up while SLOW_TEST is still running: it must render in #queuedPrompts BELOW #liveReplies, never inside #conversationTranscript!
  await ev(`$('agentText').value = 'Queued follow-up question'; $('agentText').dispatchEvent(new Event('input')); $('agentRun').click()`);
  await until(`/Queued follow-up question/.test(document.querySelector('#queuedPrompts')?.textContent || '')`, 'queued follow-up rendered in #queuedPrompts below #liveReplies');
  assert.equal(await ev(`/Queued follow-up question/.test(document.querySelector('#conversationTranscript')?.textContent || '')`), false, 'queued follow-up was not inserted into #conversationTranscript above #liveReplies');

  await ev(`document.getElementById('lsAbort').click()`);
  // Aborting SLOW_TEST lets the queued follow-up run and settle in order!
  await until(`/Answered by gemini-3\\.1-pro-high[^]*Queued follow-up question/.test(document.querySelector('#conversationTranscript')?.textContent || '')`, 'queued follow-up ran and settled in order');
  await until(`document.getElementById('liveStrip')?.hidden && !agentBusyKeys().has(${J(key)}) && document.querySelectorAll('#liveReplies > *').length === 0 && document.querySelectorAll('#queuedPrompts > *').length === 0`, 'all runs settled cleanly with empty #liveReplies and #queuedPrompts');

  assert.deepEqual(b.exceptions, []);
});
