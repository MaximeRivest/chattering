'use strict';
// Real Headless Chromium Phone E2E test for Chattering v2 embedded in app.html:
//   1. Android native image bridge (`window.chatteringAcceptImage`) routes to V2,
//      attaches a clickable preview chip, opens lightbox, closes via `chatteringBack`,
//      sends image through `/api/v2/conversations/:id/send`, persists & serves it.
//   2. Browser `paste` event with `clipboardData.files` + mixed text attaches image
//      and prevents text leak into the composer.
//   3. Scrolling all the way down at 360x740 & 390x844 keeps the last message
//      strictly ABOVE the floating `.composer-dock` (both idle and after composer
//      grows with attached chips + multiline text).
//   4. Composer toolbar never overflows horizontally at 360px width.
//   5. Coarse-pointer touch keyboard keeps `Enter` as newline (no accidental send),
//      hides `#phoneBar`/header via `chrome-min` while typing, and restores on blur.
//   6. Android Back (`window.chatteringBack`) closes open V2 popovers, `+` menu,
//      and right drawer before navigating away.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { chromiumBinary, chromiumAvailable, CHROMIUM_TEST_FLAGS } = require('../../test/helpers/chromium.js');
const { homeEnv } = require('../../test/helpers/home-env.js');

const ROOT = path.join(__dirname, '..', '..');
const skip = !chromiumAvailable() ? 'Chromium is required for phone E2E test' : false;

// Valid 1x1 red PNG as base64 (decodes cleanly in Chromium Image/Canvas & ImageIngest contract)
const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

async function freePort() {
  const s = net.createServer();
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  const port = s.address().port;
  await new Promise(r => s.close(r));
  return port;
}

async function until(fn, ms = 15000, what = 'condition') {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('Timed out waiting for ' + what);
    await new Promise(r => setTimeout(r, 100));
  }
}

test('Phone E2E (360x740 & 390x844): Android image attach/paste, bottom scroll clearance, toolbar fit, touch Enter, Back', { skip, timeout: 90000 }, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-phone-e2e-'));
  const agentDir = path.join(home, '.pi', 'agent');
  fs.mkdirSync(path.join(agentDir, 'extensions'), { recursive: true });
  fs.writeFileSync(path.join(agentDir, 'auth.json'), '{}');
  fs.writeFileSync(path.join(agentDir, 'settings.json'), '{}');

  const port = await freePort();
  const tlsPort = await freePort();
  const previewPort = await freePort();
  const seenPromptsFile = path.join(home, 'seen-prompts.jsonl');

  const fakeAgy = path.join(home, 'agy-fixture');
  fs.writeFileSync(fakeAgy, `#!${process.execPath}
const fs = require('node:fs');
if (process.argv.includes('--version')) { console.log('fixture-agy'); process.exit(0); }
if (process.argv.includes('models')) {
  console.log(JSON.stringify({command:{data:{models:[{id:'gemini-4-neon-high',label:'Gemini 4 Neon (High)'}]}}}));
  process.exit(0);
}
if (process.argv.includes('/usage')) { console.log('{}'); process.exit(0); }
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const msg = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(seenPromptsFile)}, JSON.stringify(msg) + '\\n');
  console.log(JSON.stringify({event:'init',conversation_id:'fixture-phone-1'}));
  const reply = 'Received your message cleanly.\\n\\n' + Array.from({length: 14}, (_, i) => 'Paragraph ' + (i + 1) + ': verifying full bottom scroll clearance above the floating composer on phone screens.').join('\\n\\n');
  console.log(JSON.stringify({event:'step_update',step_update:{step_index:1,text_delta:reply,state:'DONE'}}));
  console.log(JSON.stringify({event:'result',result:{conversation_id:'fixture-phone-1',status:'SUCCESS'}}));
});
`, { mode: 0o755 });

  const unusedCli = path.join(home, 'unused-cli');
  fs.writeFileSync(unusedCli, `#!${process.execPath}\nprocess.exit(1);\n`, { mode: 0o755 });

  let serverLog = '';
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env: {
      ...process.env,
      ...homeEnv(home),
      PORT: String(port),
      CHATTERING_PREVIEW_PORT: String(previewPort),
      CHATTERING_TLS_PORT: String(tlsPort),
      CHATTERING_NO_WATCH: '1',
      CHATTERING_NO_LEDGER: '1',
      CHATTERING_NO_SYNC: '1',
      CHATTERING_CACHE_DIR: path.join(home, 'cache'),
      CHATTERING_CHECKPOINT_DIR: path.join(home, 'checkpoints'),
      CHATTERING_DELEGATION_ROOT: path.join(home, 'delegations'),
      PI_CODING_AGENT_DIR: agentDir,
      PI_AGENT_DIR: agentDir,
      CHATTERING_HOST: '127.0.0.1',
      CHATTERING_LAN: '0',
      CHATTERING_PUBLIC_URL: '',
      CHATTERING_TOKEN: 'phone-tok',
      CHATTERING_AGY: fakeAgy,
      CHATTERING_CLAUDE: unusedCli,
      CHATTERING_CODEX: unusedCli,
      CHATTERING_PI: unusedCli,
      CHATTERING_MUSE: unusedCli,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', d => { serverLog += d; });
  child.stderr.on('data', d => { serverLog += d; });

  t.after(async () => {
    try { child.kill('SIGTERM'); } catch {}
    await new Promise(r => setTimeout(r, 300));
    try { child.kill('SIGKILL'); } catch {}
    fs.rmSync(home, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${port}`;
  const auth = { Authorization: 'Bearer phone-tok' };
  await until(async () => {
    try { return (await fetch(base + '/api/v2/agents', { headers: auth })).ok; } catch { return false; }
  }, 15000, 'test server ready');

  // Create a v2 conversation with several long turns so timeline definitely scrolls.
  const created = await (await fetch(base + '/api/v2/conversations', {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Phone Test Thread', cwd: home }),
  })).json();
  const convId = created.conversation.id;

  await fetch(base + `/api/v2/conversations/${encodeURIComponent(convId)}/send`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      text: 'Initial long phone message',
      targets: [{ agentId: 'agy', accountId: 'default', modelId: 'gemini-4-neon-high', modelLabel: 'Gemini 4 Neon (High)', effort: 'normal' }],
      accessMode: 'full',
    }),
  });
  await until(async () => {
    const snap = await (await fetch(base + `/api/v2/conversations/${encodeURIComponent(convId)}`, { headers: auth })).json();
    return snap.nodes.some(n => n.kind === 'assistant' && n.status === 'completed');
  }, 10000, 'initial turn completed');

  // Launch Chromium with mobile emulation (360x740, touch / coarse pointer)
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-phone-chrome-'));
  t.after(() => fs.rmSync(userDataDir, { recursive: true, force: true }));
  const proc = spawn(chromiumBinary(), [
    ...CHROMIUM_TEST_FLAGS,
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--window-size=360,740',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  t.after(() => { try { proc.kill('SIGKILL'); } catch {} });

  const wsUrl = await new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => reject(new Error('Chromium DevTools timeout: ' + stderr)), 15000);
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
  const evalJs = async expr => {
    const res = await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) throw new Error(res.exceptionDetails.text + ': ' + JSON.stringify(res.exceptionDetails.exception));
    return res.result ? res.result.value : undefined;
  };

  await cdp('Page.enable');
  await cdp('Runtime.enable');
  await cdp('Page.bringToFront');
  await cdp('Emulation.setFocusEmulationEnabled', { enabled: true });
  await cdp('Emulation.setDeviceMetricsOverride', {
    width: 360,
    height: 740,
    deviceScaleFactor: 2,
    mobile: true,
  });
  await cdp('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });

  await cdp('Page.navigate', { url: `${base}/?token=phone-tok#v2=${encodeURIComponent(convId)}` });
  await until(() => evalJs(`Boolean(window.__chatteringV2 && document.querySelector('.v2-chat-root .answer-card') && document.body.classList.contains('phone-shell'))`), 15000, 'embedded v2 loaded in phone-shell');

  // Wait one frame for dock ResizeObserver to sync `--v2-compose-h`.
  await until(() => evalJs(`Boolean(document.querySelector('.v2-chat-root').style.getPropertyValue('--v2-compose-h'))`), 5000, '--v2-compose-h set by ResizeObserver');

  // 1. Scroll all the way down at 360x740: last message must sit strictly ABOVE composer dock!
  const checkBottomClearance = async label => {
    const geom = await evalJs(`(async () => {
      const sc = document.querySelector('.v2-chat-root .timeline-scroll');
      const dock = document.querySelector('.v2-chat-root .composer-dock');
      const cards = document.querySelectorAll('.v2-chat-root .timeline-row');
      const last = cards[cards.length - 1];
      sc.scrollTop = sc.scrollHeight;
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const lastRect = last.getBoundingClientRect();
      const dockRect = dock.getBoundingClientRect();
      const scRect = sc.getBoundingClientRect();
      const padBottom = parseFloat(getComputedStyle(sc).paddingBottom) || 0;
      return {
        scrollable: sc.scrollHeight > sc.clientHeight,
        lastBottom: Math.round(lastRect.bottom),
        dockTop: Math.round(dockRect.top),
        dockHeight: Math.round(dockRect.height),
        scBottom: Math.round(scRect.bottom),
        padBottom: Math.round(padBottom),
      };
    })()`);
    assert.equal(geom.scrollable, true, `${label}: timeline is scrollable`);
    assert.ok(geom.padBottom >= geom.dockHeight, `${label}: padding-bottom (${geom.padBottom}) >= dock height (${geom.dockHeight})`);
    assert.ok(geom.lastBottom <= geom.dockTop + 1, `${label}: last message bottom (${geom.lastBottom}) must clear floating composer top (${geom.dockTop})`);
    return geom;
  };
  await checkBottomClearance('360x740 idle');

  // 2. Composer toolbar at 360px must have ZERO horizontal overflow!
  const toolbarFit = await evalJs(`(() => {
    const box = document.querySelector('.v2-chat-root .composer-box');
    const br = box.getBoundingClientRect();
    const btns = [...box.querySelectorAll('.composer-controls button, .composer-controls summary')].filter(el => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    });
    const clipped = btns.filter(el => {
      const r = el.getBoundingClientRect();
      return r.right > br.right + 1 || r.left < br.left - 1;
    }).map(el => el.textContent.trim());
    return { scrollW: box.scrollWidth, clientW: box.clientWidth, btnCount: btns.length, clipped };
  })()`);
  assert.ok(toolbarFit.btnCount >= 4, 'composer controls visible');
  assert.deepEqual(toolbarFit.clipped, [], 'no composer controls clipped horizontally at 360px');
  assert.ok(toolbarFit.scrollW <= toolbarFit.clientW + 1, `composer box does not overflow (${toolbarFit.scrollW} <= ${toolbarFit.clientW})`);

  // 3. Android native hook `window.chatteringAcceptImage` attaches image into V2, opens lightbox, closes with Back!
  const nativeAttach = await evalJs(`(() => {
    window.chatteringAcceptImage('image/png', ${JSON.stringify(TINY_PNG_B64)}, 'pixel-photo.png');
    const chips = document.querySelectorAll('.v2-chat-root [data-chips] .ctx-chip');
    const v1Imgs = (window._agentImages || []).length;
    const v2Imgs = window.__chatteringV2.mainComposer.images.length;
    const chipLabel = chips[0]?.textContent || '';
    const previewBtn = document.querySelector('.v2-chat-root [data-inspect-img]');
    if (previewBtn) previewBtn.click();
    const lightboxOpen = Boolean(document.querySelector('.media-lightbox'));
    const backClosedLightbox = window.chatteringBack();
    const lightboxAfterBack = Boolean(document.querySelector('.media-lightbox'));
    return { chipCount: chips.length, v1Imgs, v2Imgs, chipLabel, lightboxOpen, backClosedLightbox, lightboxAfterBack };
  })()`);
  assert.equal(nativeAttach.v1Imgs, 0, 'Android hook does not leak into v1 _agentImages while in V2');
  assert.equal(nativeAttach.v2Imgs, 1, 'Android hook attaches image to V2 composer');
  assert.equal(nativeAttach.chipCount, 1, 'image chip renders in V2 composer');
  assert.match(nativeAttach.chipLabel, /pixel-photo\.png/);
  assert.equal(nativeAttach.lightboxOpen, true, 'tapping image chip opens lightbox');
  assert.equal(nativeAttach.backClosedLightbox, true, 'chatteringBack closes image lightbox');
  assert.equal(nativeAttach.lightboxAfterBack, false, 'lightbox removed after Back');

  // 4. Browser `paste` event with `clipboardData.files` + mixed text attaches compressed image & prevents text leak!
  const browserPaste = await evalJs(`(async () => {
    const bin = atob(${JSON.stringify(TINY_PNG_B64)});
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const file = new File([bytes], 'clipboard-shot.png', { type: 'image/png' });
    const dt = new DataTransfer();
    dt.items.add(file);
    dt.setData('text/plain', 'SHOULD_NOT_LEAK');
    const ta = document.querySelector('.v2-chat-root [data-input]');
    ta.focus();
    const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
    ta.dispatchEvent(ev);
    await new Promise(r => setTimeout(r, 250));
    return {
      defaultPrevented: ev.defaultPrevented,
      v2Imgs: window.__chatteringV2.mainComposer.images.length,
      taValue: ta.value,
      labels: window.__chatteringV2.mainComposer.images.map(i => i.label),
    };
  })()`);
  assert.equal(browserPaste.defaultPrevented, true, 'image paste calls preventDefault()');
  assert.equal(browserPaste.v2Imgs, 2, 'browser paste added 2nd image via clipboardData.files');
  assert.equal(browserPaste.taValue, '', 'mixed clipboard text did not leak into textarea');
  assert.ok(browserPaste.labels.includes('clipboard-shot.png'));

  // 5. After attaching 2 images + growing textarea to 4 lines, bottom scroll clearance STILL holds!
  await evalJs(`(() => {
    const ta = document.querySelector('.v2-chat-root [data-input]');
    ta.value = 'Line 1\\nLine 2\\nLine 3\\nLine 4\\nLine 5';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await new Promise(r => setTimeout(r, 150));
  await checkBottomClearance('360x740 with 2 image chips + 5-line textarea');

  // 6. Coarse-pointer touch keyboard: focus hides chrome-min, Enter does NOT submit, blur restores chrome-min!
  const touchKb = await evalJs(`(async () => {
    const ta = document.querySelector('.v2-chat-root [data-input]');
    ta.blur();
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    ta.focus();
    const focusedChromeMin = document.body.classList.contains('chrome-min');
    const isCoarse = matchMedia('(pointer: coarse)').matches;
    const enterEv = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    ta.dispatchEvent(enterEv);
    const enterPrevented = enterEv.defaultPrevented;
    ta.blur();
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const blurredChromeMin = document.body.classList.contains('chrome-min');
    return { isCoarse, focusedChromeMin, enterPrevented, blurredChromeMin };
  })()`);
  assert.equal(touchKb.isCoarse, true, 'Chromium touch emulation activates (pointer: coarse)');
  assert.equal(touchKb.focusedChromeMin, true, 'focusing V2 textarea on phone hides chrome (header + phoneBar)');
  assert.equal(touchKb.enterPrevented, false, 'Enter on touch keyboard keeps newline instead of submitting');
  assert.equal(touchKb.blurredChromeMin, false, 'blurring V2 textarea restores phone chrome');

  // 6b. Touch tap-to-reveal message actions (both assistant & user turns)
  const tapActions = await evalJs(`(() => {
    const card = document.querySelector('.v2-chat-root .answer-card');
    const body = card.querySelector('.md-body');
    const acts = card.querySelector('.turn-actions');
    body.click();
    const openCls = card.classList.contains('actions-open');
    const afterVis = getComputedStyle(acts).visibility;
    const userCard = document.querySelector('.v2-chat-root .turn-user');
    userCard.querySelector('.turn-user-text').click();
    const userOpen = userCard.classList.contains('actions-open');
    const ansClosed = !card.classList.contains('actions-open');
    return { openCls, afterVis, userOpen, ansClosed };
  })()`);
  assert.equal(tapActions.openCls, true, 'tapping assistant message on touch toggles .actions-open');
  assert.equal(tapActions.afterVis, 'visible', 'assistant message actions become visible on tap');
  assert.equal(tapActions.userOpen, true, 'tapping user message on touch toggles .actions-open');
  assert.equal(tapActions.ansClosed, true, 'tapping another message closes previous .actions-open');

  // 7. Send the message with both attached images -> verify backend receives & serves them!
  await evalJs(`document.querySelector('.v2-chat-root [data-send-btn]').click()`);
  await until(() => evalJs(`document.querySelectorAll('.v2-chat-root [data-inspect-turn-img]').length >= 2`), 10000, 'sent images appear as clickable chips in timeline');
  const imgSrc = await evalJs(`document.querySelector('.v2-chat-root [data-inspect-turn-img]').dataset.inspectTurnImg`);
  const imgResp = await fetch(base + imgSrc, { headers: auth });
  assert.equal(imgResp.status, 200, 'externalized V2 node image serves HTTP 200');
  assert.ok((imgResp.headers.get('content-type') || '').startsWith('image/'), 'served content-type is image/*');
  const seenPrompts = fs.readFileSync(seenPromptsFile, 'utf8');
  assert.match(seenPrompts, /Attached images \(inspect with read_file\):/, 'adapter received staged image paths');

  // 8. Android Back (`window.chatteringBack`) closes V2 model picker, `+` menu, and Files drawer!
  const backChecks = await evalJs(`(() => {
    // Model picker
    document.querySelector('.v2-chat-root [data-model-btn]').click();
    const pickerOpen = !document.querySelector('.v2-chat-root [data-picker]').hidden;
    const back1 = window.chatteringBack();
    const pickerClosed = document.querySelector('.v2-chat-root [data-picker]').hidden;

    // '+' tools menu
    const det = document.querySelector('.v2-chat-root [data-tools-details]');
    det.open = true;
    const back2 = window.chatteringBack();
    const detClosed = !det.open;

    // Right panel (Tree — embedded Files routes into unified Beside)
    window.__chatteringV2.openRightPanel('tree');
    const rpOpen = !document.querySelector('.v2-chat-root [data-v2="rightPanel"]').hidden;
    const back3 = window.chatteringBack();
    const rpClosed = document.querySelector('.v2-chat-root [data-v2="rightPanel"]').hidden;

    // Nothing left open
    const back4 = window.chatteringBack();
    return { pickerOpen, back1, pickerClosed, back2, detClosed, rpOpen, back3, rpClosed, back4 };
  })()`);
  assert.equal(backChecks.pickerOpen, true);
  assert.equal(backChecks.back1, true);
  assert.equal(backChecks.pickerClosed, true);
  assert.equal(backChecks.back2, true);
  assert.equal(backChecks.detClosed, true);
  assert.equal(backChecks.rpOpen, true);
  assert.equal(backChecks.back3, true);
  assert.equal(backChecks.rpClosed, true);
  assert.equal(backChecks.back4, false);

  // 9. Resize to 390x844 phone viewport and re-verify bottom clearance!
  await cdp('Emulation.setDeviceMetricsOverride', {
    width: 390,
    height: 844,
    deviceScaleFactor: 3,
    mobile: true,
  });
  await new Promise(r => setTimeout(r, 150));
  await checkBottomClearance('390x844 standard phone');

  assert.deepEqual(pageErrors, [], 'Zero uncaught runtime errors: ' + pageErrors.join('; ') + '\n' + serverLog.slice(-1000));
});
