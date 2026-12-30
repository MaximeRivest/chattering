'use strict';
// Real Chromium E2E test for target-bound composer dictation across navigation:
//   1. Start dictation in V2 Conversation A → navigate to Home (V2 unmounts):
//      - #dictationPill appears naming Conv A, with live preview tail and Stop.
//      - Streaming previews persist into Conv A's draft in localStorage.
//   2. Navigate to V2 Conversation B (with its own unsent draft) while Conv A
//      is still dictating:
//      - Conv B's mic button stays idle; #dictationPill stays visible for Conv A.
//      - Further previews NEVER clobber Conv B's textarea; they keep accumulating
//        in Conv A's draft.
//      - Clicking Conv B's mic refuses cleanly and nudges #dictationPill.
//   3. Click #dictationPill .dp-main to jump back to Conv A:
//      - Conv B's draft stays preserved.
//      - Conv A re-attaches live: textarea shows accumulated text, mic is
//        .recording, and #dictationPill disappears.
//      - Ctrl+M stops dictation, transcribes, writes final text, closes mic.
//   4. Start dictation in Conv A → switch directly to Conv B (V2 stays mounted)
//      → click Stop on #dictationPill:
//      - Transcribes and saves final text directly into Conv A's draft.
//      - Navigating Home and back to Conv A (full V2 remount) restores Conv A's
//        finalized draft intact (never wiped on initial open).
//   5. Pressing `m` on Home while dictating stops dictation cleanly.
//   6. Binary e-ink mode renders #dictationPill without animation.
//   7. Cancelling during async getUserMedia startup immediately closes the
//      late-resolving MediaStream tracks (zero leaked microphone).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { viewerBrowser } = require('./helpers/viewer-browser');

test('dictation stays bound to origin conversation across navigation, V2 unmount/remount, and conversation switches', { timeout: 90000 }, async t => {
  let transcribeCount = 0;
  let nextTranscript = 'finalized dictated words';
  const speechSrv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      if (req.url.startsWith('/transcribe')) {
        transcribeCount++;
        res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(nextTranscript);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
  });
  await new Promise(r => speechSrv.listen(0, '127.0.0.1', r));
  t.after(() => speechSrv.close());

  const b = await viewerBrowser(t, {
    setup: home => {
      fs.mkdirSync(path.join(home, '.config', 'chattering'), { recursive: true });
      fs.writeFileSync(
        path.join(home, '.config', 'chattering', 'settings.json'),
        JSON.stringify({ speechUrl: 'http://127.0.0.1:' + speechSrv.address().port }),
      );
    },
  });
  const { evaluate: ev, until, base, auth, exceptions } = b;
  await until(`sessions.length && nav.current()`);
  await ev(`document.querySelector('dialog.bg-ask [data-none]')?.click()`);
  await until(`settingsState && capabilityOn('speech')`, 'speech capability loaded');

  // Create two real V2 conversations on the server.
  const createConv = async title => {
    const r = await fetch(base + '/api/v2/conversations', {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title, cwd: '' }),
    });
    const d = await r.json();
    assert.ok(r.ok && d.conversation?.id, JSON.stringify(d));
    return d.conversation;
  };
  const convA = await createConv('Alpha Architecture');
  const convB = await createConv('Beta Investigation');

  // Install deterministic microphone / AudioContext instrumentation inside the page
  // so we can feed PCM frames, inspect track stop counts, and test async startup cancellation.
  await ev(`(() => {
    window.__micLog = { opens: 0, stops: 0, activeTracks: 0, delayResolve: null };
    navigator.mediaDevices = navigator.mediaDevices || {};
    navigator.mediaDevices.getUserMedia = async () => {
      window.__micLog.opens++;
      if (window.__micLog.delayResolve) {
        await new Promise(r => { window.__micLog._release = r; });
      }
      window.__micLog.activeTracks++;
      let stopped = false;
      const track = {
        stop() {
          if (stopped) return;
          stopped = true;
          window.__micLog.stops++;
          window.__micLog.activeTracks--;
        },
      };
      return { getTracks: () => [track] };
    };
    window.AudioContext = class FakeAudioContext {
      constructor() { this.sampleRate = 16000; this.destination = {}; }
      async resume() {}
      async close() { if (this._timer) clearInterval(this._timer); }
      createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
      createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} }; }
      createScriptProcessor() {
        const node = { onaudioprocess: null, connect() {}, disconnect() {} };
        const buf = new Float32Array(4096);
        for (let i = 0; i < buf.length; i++) buf[i] = 0.05;
        this._timer = setInterval(() => {
          if (node.onaudioprocess) node.onaudioprocess({ inputBuffer: { getChannelData: () => buf } });
        }, 25);
        return node;
      }
    };
    window.webkitAudioContext = window.AudioContext;
  })()`);

  // Seed Conv B with its own unsent draft so we prove it is NEVER clobbered.
  await ev(`localStorage.setItem('ch2_drafts_v1', JSON.stringify({
    ${JSON.stringify(convB.id)}: { text: 'existing draft for B', parts: [], at: Date.now() }
  }))`);

  // 1. Open Conv A in V2, type base text, and start dictation.
  await ev(`showV2Chat({ convId: ${JSON.stringify(convA.id)} })`);
  await until(`window._v2ChatHandle?.store?.activeConvId === ${JSON.stringify(convA.id)}`, 'conv A opened');
  await until(`(() => { const m = document.querySelector('.v2-chat-root [data-mic-btn]'); return m && !m.hidden; })()`, 'V2 mic visible');
  await ev(`(() => {
    const ta = document.querySelector('.v2-chat-root [data-input]');
    ta.value = 'Note:';
    document.querySelector('.v2-chat-root [data-mic-btn]').click();
  })()`);
  await until(`window._agentSpeechState === 'recording'`, 'dictation recording started');
  assert.equal(await ev(`document.querySelector('.v2-chat-root [data-mic-btn]').classList.contains('recording')`), true);
  assert.equal(await ev(`Boolean(document.getElementById('dictationPill'))`), false, 'pill stays hidden while on active conversation');

  // Feed a preview while on Conv A.
  await ev(`window.agentSpeechEvent({ type: 'preview', text: 'check the routing' })`);
  assert.equal(await ev(`document.querySelector('.v2-chat-root [data-input]').value`), 'Note: check the routing');

  // 2. Navigate to Home (unmounts V2 completely!).
  await ev(`goHome()`);
  await until(`viewKind === 'home' && !document.querySelector('.v2-chat-root')`, 'navigated home and unmounted V2');
  await until(`Boolean(document.getElementById('dictationPill'))`, 'global dictation pill appeared on Home');
  assert.equal(await ev(`document.getElementById('dictationPill').dataset.state`), 'recording');
  assert.match(await ev(`document.getElementById('dictationPill').textContent`), /Alpha Architecture/);

  // Feed more streaming preview words while on Home.
  await ev(`window.agentSpeechEvent({ type: 'preview', text: 'check the routing and retries' })`);
  assert.match(await ev(`document.querySelector('#dictationPill .dp-preview').textContent`), /routing and retries/);
  assert.equal(
    await ev(`JSON.parse(localStorage.getItem('ch2_drafts_v1') || '{}')[${JSON.stringify(convA.id)}]?.text`),
    'Note: check the routing and retries',
    'Conv A draft updated in localStorage while off-screen',
  );

  // Check binary monochrome e-ink styling on #dictationPill.
  await ev(`document.documentElement.dataset.themeMode = 'binary'`);
  assert.equal(await ev(`getComputedStyle(document.querySelector('#dictationPill .dp-dot')).animationName`), 'none');
  await ev(`delete document.documentElement.dataset.themeMode`);

  // 3. Navigate from Home to Conv B (V2 remounts with brand-new DOM nodes!).
  await ev(`showV2Chat({ convId: ${JSON.stringify(convB.id)} })`);
  await until(`window._v2ChatHandle?.store?.activeConvId === ${JSON.stringify(convB.id)}`, 'conv B opened');
  await until(`document.querySelector('.v2-chat-root [data-input]')?.value === 'existing draft for B'`, 'conv B draft restored');
  assert.equal(await ev(`document.querySelector('.v2-chat-root [data-mic-btn]').classList.contains('recording')`), false, 'Conv B mic is idle');
  assert.equal(await ev(`Boolean(document.getElementById('dictationPill'))`), true, 'pill stays visible while on Conv B');

  // More preview words arrive while looking at Conv B: Conv B's textarea must remain untouched!
  await ev(`window.agentSpeechEvent({ type: 'preview', text: 'check the routing and retries carefully' })`);
  assert.equal(await ev(`document.querySelector('.v2-chat-root [data-input]').value`), 'existing draft for B', 'Conv B draft was NOT clobbered');
  assert.equal(
    await ev(`JSON.parse(localStorage.getItem('ch2_drafts_v1') || '{}')[${JSON.stringify(convA.id)}]?.text`),
    'Note: check the routing and retries carefully',
  );

  // Clicking Conv B's mic refuses cleanly and nudges the pill instead of stranding or hijacking.
  await ev(`document.querySelector('.v2-chat-root [data-mic-btn]').click()`);
  assert.equal(await ev(`window._agentSpeechState`), 'recording');
  assert.equal(await ev(`document.getElementById('dictationPill').classList.contains('dp-nudge')`), true);

  // 4. Click the dictation pill to jump back to Conv A while still recording.
  await ev(`document.querySelector('#dictationPill .dp-main').click()`);
  await until(`window._v2ChatHandle?.store?.activeConvId === ${JSON.stringify(convA.id)}`, 'jumped back to Conv A');
  await until(`!document.getElementById('dictationPill')`, 'pill hid once back on Conv A');
  assert.equal(await ev(`document.querySelector('.v2-chat-root [data-input]').value`), 'Note: check the routing and retries carefully');
  assert.equal(await ev(`document.querySelector('.v2-chat-root [data-mic-btn]').classList.contains('recording')`), true, 'Conv A mic re-attached as recording');
  // Conv B's draft is still intact!
  assert.equal(
    await ev(`JSON.parse(localStorage.getItem('ch2_drafts_v1') || '{}')[${JSON.stringify(convB.id)}]?.text`),
    'existing draft for B',
  );

  // Stop via Ctrl+M inside V2 textarea!
  await until(`(window._agentBrowserSpeech?.chunks?.reduce((n, c) => n + c.length, 0) || 0) >= 3200`, 'PCM chunks captured');
  nextTranscript = 'check the routing and retries carefully.';
  await ev(`(() => {
    const ta = document.querySelector('.v2-chat-root [data-input]');
    ta.focus();
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', ctrlKey: true, bubbles: true, cancelable: true }));
  })()`);
  await until(`window._agentSpeechState === ''`, 'dictation finalized via Ctrl+M');
  assert.equal(await ev(`document.querySelector('.v2-chat-root [data-input]').value`), 'Note: check the routing and retries carefully.');
  assert.equal(await ev(`window.__micLog.activeTracks`), 0, 'all microphone tracks closed');
  assert.equal(transcribeCount, 1);

  // 5. Start dictation in Conv A → switch directly to Conv B (V2 stays mounted) → Stop from #dictationPill.
  await ev(`(() => {
    const ta = document.querySelector('.v2-chat-root [data-input]');
    ta.value = 'Follow-up:';
    document.querySelector('.v2-chat-root [data-mic-btn]').click();
  })()`);
  await until(`window._agentSpeechState === 'recording'`, 'second dictation started');
  await ev(`showV2Chat({ convId: ${JSON.stringify(convB.id)} })`);
  await until(`window._v2ChatHandle?.store?.activeConvId === ${JSON.stringify(convB.id)}`, 'switched directly to Conv B');
  await until(`Boolean(document.getElementById('dictationPill'))`, 'pill appeared on V2->V2 switch');
  assert.equal(await ev(`document.querySelector('.v2-chat-root [data-input]').value`), 'existing draft for B');

  await until(`(window._agentBrowserSpeech?.chunks?.reduce((n, c) => n + c.length, 0) || 0) >= 3200`, 'second PCM chunks captured');
  nextTranscript = 'remember to verify mobile layout';
  await ev(`document.querySelector('#dictationPill .dp-stop').click()`);
  await until(`window._agentSpeechState === '' && !document.getElementById('dictationPill')`, 'stopped and finalized from pill');
  assert.equal(transcribeCount, 2);
  assert.equal(await ev(`window.__micLog.activeTracks`), 0);
  assert.equal(await ev(`document.querySelector('.v2-chat-root [data-input]').value`), 'existing draft for B', 'Conv B still untouched after pill stop');
  assert.equal(
    await ev(`JSON.parse(localStorage.getItem('ch2_drafts_v1') || '{}')[${JSON.stringify(convA.id)}]?.text`),
    'Follow-up: remember to verify mobile layout',
  );

  // Navigate Home (unmount V2) and back to Conv A (fresh V2 mount) — finalized draft MUST survive!
  await ev(`goHome()`);
  await until(`viewKind === 'home' && !document.querySelector('.v2-chat-root')`);
  await ev(`showV2Chat({ convId: ${JSON.stringify(convA.id)} })`);
  await until(`window._v2ChatHandle?.store?.activeConvId === ${JSON.stringify(convA.id)}`);
  assert.equal(
    await ev(`document.querySelector('.v2-chat-root [data-input]').value`),
    'Follow-up: remember to verify mobile layout',
    'finalized draft restored intact after full V2 unmount/remount',
  );

  // 6. Pressing `m` on Home stops an active dictation cleanly.
  await ev(`document.querySelector('.v2-chat-root [data-mic-btn]').click()`);
  await until(`window._agentSpeechState === 'recording'`);
  await until(`(window._agentBrowserSpeech?.chunks?.reduce((n, c) => n + c.length, 0) || 0) >= 3200`);
  await ev(`goHome()`);
  await until(`viewKind === 'home' && Boolean(document.getElementById('dictationPill'))`);
  nextTranscript = 'stopped by shortcut';
  await ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', bubbles: true, cancelable: true }))`);
  await until(`window._agentSpeechState === '' && !document.getElementById('dictationPill')`, 'm shortcut stopped dictation from Home');
  assert.equal(await ev(`window.__micLog.activeTracks`), 0);

  // 7. Cancelling while getUserMedia is still pending never leaks the late-resolving stream.
  await ev(`showV2Chat({ convId: ${JSON.stringify(convA.id)} })`);
  await until(`window._v2ChatHandle?.store?.activeConvId === ${JSON.stringify(convA.id)}`);
  await ev(`(() => {
    window.__micLog.delayResolve = true;
    document.querySelector('.v2-chat-root [data-mic-btn]').click();
  })()`);
  await until(`window._agentSpeechState === 'starting'`, 'entered starting state');
  await ev(`document.querySelector('.v2-chat-root [data-mic-btn]').click()`); // cancel while starting
  assert.equal(await ev(`window._agentSpeechState`), '');
  await ev(`(() => { window.__micLog.delayResolve = false; window.__micLog._release?.(); })()`);
  await until(`window.__micLog.activeTracks === 0`, 'late-resolving stream closed immediately');
  assert.equal(await ev(`window._agentSpeechState`), '');
  assert.equal(await ev(`Boolean(window._agentBrowserSpeech)`), false);

  // 8. V2 New Draft ('v2:draft'): dictate → go Home → Stop on pill → re-open blank draft → text restored!
  await ev(`showV2Chat({})`);
  await until(`window._v2ChatHandle && window._v2ChatHandle.store.activeConvId === null`, 'blank draft opened');
  await ev(`document.querySelector('.v2-chat-root [data-mic-btn]').click()`);
  await until(`window._agentSpeechState === 'recording'`, 'draft dictation started');
  await until(`(window._agentBrowserSpeech?.chunks?.reduce((n, c) => n + c.length, 0) || 0) >= 3200`);
  await ev(`goHome()`);
  await until(`viewKind === 'home' && Boolean(document.getElementById('dictationPill'))`);
  assert.match(await ev(`document.getElementById('dictationPill').textContent`), /New conversation/);
  nextTranscript = 'fresh draft spoken while browsing';
  await ev(`document.querySelector('#dictationPill .dp-stop').click()`);
  await until(`window._agentSpeechState === '' && !document.getElementById('dictationPill')`);
  await ev(`showV2Chat({})`);
  await until(`document.querySelector('.v2-chat-root [data-input]')?.value === 'fresh draft spoken while browsing'`, 'dictated new draft restored on return');

  // 9. Scoped cancel (e.g., on message send) only cancels matching target, never another conversation's dictation.
  await ev(`showV2Chat({ convId: ${JSON.stringify(convA.id)} })`);
  await until(`window._v2ChatHandle?.store?.activeConvId === ${JSON.stringify(convA.id)}`);
  await ev(`document.querySelector('.v2-chat-root [data-mic-btn]').click()`);
  await until(`window._agentSpeechState === 'recording'`);
  await ev(`cancelAgentSpeechFor(${JSON.stringify('v2:' + convB.id)})`);
  assert.equal(await ev(`window._agentSpeechState`), 'recording', 'cancelling Conv B does not stop Conv A dictation');
  await ev(`cancelAgentSpeechFor(${JSON.stringify('v2:' + convA.id)})`);
  await until(`window._agentSpeechState === '' && window.__micLog.activeTracks === 0`, 'cancelling Conv A stops and releases mic');

  assert.deepEqual(exceptions, [], 'zero uncaught page exceptions');
});
