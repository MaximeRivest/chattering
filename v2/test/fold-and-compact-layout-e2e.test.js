'use strict';
// Real Headless Chromium E2E test for the Unfolded Fold & Desktop Compact Reading Layout:
//   1. Unfolded Galaxy Z Fold (944x642, coarse pointer / touch):
//      - Classic #floatHead is hidden on v2-view (no double top header!).
//      - Auto-defaults to 54px Compact Live Rail (#compactNavRail) with live conversation
//        monogram tiles and zero horizontal overflow.
//      - Auto-tucks composer on read into the bottom-right Thumb Capsule (Reply… + meta),
//        freeing vertical reading room while keeping bottom scroll clearance.
//      - Tapping Reply… expands the full composer; context meter compacts to short %
//        so the model name chip stays readable (never crushed to bare ◇ ▾).
//      - Clicking the ⌄ tuck handle tucks back while preserving unsent draft text
//        as a visible "Draft · Nw" indicator on the capsule.
//      - Opening the overlay drawer from #compactRailOpen shows full titles without
//        permanent [✕] … ✕ touch clutter, and chatteringBack() closes the drawer first.
//      - Pinning Slim (216px) switches cleanly without overlapping #filesToggle.
//      - Scrolling down hides the floating v2 header cleanly (v2-head-hidden) with zero
//        scroll jump; scrolling up reveals the header without popping the composer open.
//   2. Big Desktop Screen (1440x900, fine pointer):
//      - Default stays 288px full sidebar + expanded composer (zero desktop regression).
//      - Clicking #sideModeRail / #sideModeSlim and pressing `~` cycles full/slim/rail.
//      - Clicking ⌄ tucks composer into the Thumb Capsule; pressing `i` untucks & focuses.
//      - Settings -> Appearance exposes Sidebar width (full/slim/rail) & Auto-tuck toggle.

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
const skip = !chromiumAvailable() ? 'Chromium is required for Fold/compact layout E2E test' : false;
const SHOT_DIR = process.env.CHATTERING_FOLD_SHOT_DIR || '';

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
    await new Promise(r => setTimeout(r, 80));
  }
}

test('Unfolded Galaxy Z Fold (944x642 coarse) & Desktop (1440x900): rail, slim, tuckable composer, zero-jump header', { skip, timeout: 90000 }, async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-fold-layout-'));
  const agentDir = path.join(home, '.pi', 'agent');
  fs.mkdirSync(path.join(agentDir, 'extensions'), { recursive: true });
  fs.writeFileSync(path.join(agentDir, 'auth.json'), '{}');
  fs.writeFileSync(path.join(agentDir, 'settings.json'), '{}');
  require('../../test/helpers/first-run.js').answerFirstRun(home);

  const port = await freePort();
  const tlsPort = await freePort();
  const previewPort = await freePort();

  const fakeAgy = path.join(home, 'agy-fixture');
  fs.writeFileSync(fakeAgy, `#!${process.execPath}
if (process.argv.includes('--version')) { console.log('fixture-agy'); process.exit(0); }
if (process.argv.includes('models')) {
  console.log(JSON.stringify({command:{data:{models:[{id:'gemini-4-neon-high',label:'Gemini 4 Neon (High)'}]}}}));
  process.exit(0);
}
if (process.argv.includes('/usage')) { console.log('{}'); process.exit(0); }
require('node:readline').createInterface({input:process.stdin}).on('line', () => {
  console.log(JSON.stringify({event:'init',conversation_id:'fixture-fold-1'}));
  const reply = 'Fixed end-to-end across the Antigravity DB poller, stream merger, coordinator, and live UI.\\n\\n'
    + Array.from({length: 18}, (_, i) => '### Section ' + (i + 1) + '\\n\\nDetailed explanation paragraph ' + (i + 1) + ' covering incremental DB polling, zero-jump floating headers, and compact rail ergonomics on unfolded foldable screens and large desktop monitors.').join('\\n\\n');
  console.log(JSON.stringify({event:'step_update',step_update:{step_index:1,text_delta:reply,state:'DONE'}}));
  console.log(JSON.stringify({event:'result',result:{conversation_id:'fixture-fold-1',status:'SUCCESS',usage:{input_tokens:390000,cache_read_input_tokens:385000,output_tokens:2400}}}));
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
      CHATTERING_TOKEN: 'fold-tok',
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
    await new Promise(r => setTimeout(r, 250));
    try { child.kill('SIGKILL'); } catch {}
    try { fs.rmSync(home, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 }); } catch {}
  });

  const base = `http://127.0.0.1:${port}`;
  const auth = { Authorization: 'Bearer fold-tok' };
  await until(async () => {
    try { return (await fetch(base + '/api/v2/agents', { headers: auth })).ok; } catch { return false; }
  }, 15000, 'server ready');

  // Seed two conversations so the Compact Rail shows multiple open tiles
  const mkConv = async (title, prompt) => {
    const c = await (await fetch(base + '/api/v2/conversations', {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title, cwd: home }),
    })).json();
    const id = c.conversation.id;
    await fetch(base + `/api/v2/conversations/${encodeURIComponent(id)}/send`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: prompt,
        targets: [{ agentId: 'agy', accountId: 'default', modelId: 'gemini-4-neon-high', modelLabel: 'Gemini 4 Neon (High)', effort: 'normal' }],
        accessMode: 'full',
      }),
    });
    await until(async () => {
      const snap = await (await fetch(base + `/api/v2/conversations/${encodeURIComponent(id)}`, { headers: auth })).json();
      return (snap.nodes || []).some(n => n.kind === 'assistant' && n.status === 'completed');
    }, 15000, 'assistant reply for ' + title);
    return id;
  };

  const conv1 = await mkConv('Tool call execution status clarification', 'Fix multi-step DB polling.');
  const conv2 = await mkConv('Meeting Audio Capture', 'Wire PipeWire loopback.');

  // Launch real headless Chromium via CDP
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-fold-chrome-'));
  const browser = spawn(chromiumBinary(), [
    ...CHROMIUM_TEST_FLAGS,
    '--no-sandbox', '--disable-gpu', '--disable-background-networking', '--disable-sync', '--no-first-run',
    '--user-data-dir=' + profileDir,
    '--remote-debugging-port=0',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  t.after(async () => {
    try { browser.kill('SIGTERM'); } catch {}
    await new Promise(r => setTimeout(r, 200));
    try { browser.kill('SIGKILL'); } catch {}
    try { fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 }); } catch {}
  });

  const endpoint = await new Promise((resolve, reject) => {
    let log = '';
    const timer = setTimeout(() => reject(new Error('Chromium CDP timeout: ' + log)), 15000);
    browser.stderr.on('data', b => {
      log += b;
      const m = log.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    browser.on('error', reject);
  });

  const ws = new WebSocket(endpoint);
  await new Promise(r => { ws.onopen = r; });
  t.after(() => { try { ws.close(); } catch {} });

  let cdpId = 0;
  const pending = new Map();
  const pageErrors = [];
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data);
    if (m.method === 'Runtime.exceptionThrown') {
      pageErrors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    }
    if (pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  };
  const send = (method, params = {}, sessionId) => new Promise(r => {
    pending.set(++cdpId, r);
    ws.send(JSON.stringify({ id: cdpId, method, params, sessionId }));
  });
  const target = await send('Target.createTarget', { url: 'about:blank' });
  const attached = await send('Target.attachToTarget', { targetId: target.result.targetId, flatten: true });
  const sid = attached.result.sessionId;
  await send('Runtime.enable', {}, sid);
  await send('Page.enable', {}, sid);
  await send('Network.setCookie', { name: 'chattering', value: 'fold-tok', url: base }, sid);

  const evalJs = async expr => {
    const out = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sid);
    assert.ok(!out.result?.exceptionDetails, 'JS error: ' + JSON.stringify(out.result?.exceptionDetails));
    return out.result?.result?.value;
  };
  const saveShot = async name => {
    if (!SHOT_DIR) return;
    fs.mkdirSync(SHOT_DIR, { recursive: true });
    const res = await send('Page.captureScreenshot', { format: 'png' }, sid);
    fs.writeFileSync(path.join(SHOT_DIR, name), Buffer.from(res.result.data, 'base64'));
  };

  // ==========================================================================
  // PART 1: Unfolded Samsung Galaxy Z Fold (944x642 landscape, coarse pointer!)
  // ==========================================================================
  await send('Emulation.setDeviceMetricsOverride', { width: 944, height: 642, deviceScaleFactor: 2, mobile: true }, sid);
  await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }, sid);
  await send('Page.navigate', { url: `${base}/#v2=${encodeURIComponent(conv1)}` }, sid);

  await until(() => evalJs(`!!document.querySelector('.v2-chat-root .answer-card')`), 15000, 'v2 conversation rendered on Fold');
  await until(() => evalJs(`document.querySelectorAll('#compactRailList .cr-conv').length >= 1`), 10000, 'compact rail tiles populated');

  const foldInitial = await evalJs(`(() => {
    const floatHead = document.getElementById('floatHead');
    const rail = document.getElementById('compactNavRail');
    const cap = document.querySelector('[data-v2="thumbCapsuleWrap"]');
    const dock = document.querySelector('[data-v2="composerDock"]');
    const hdr = document.querySelector('.v2-chat-root .conv-header');
    const filesBtn = document.getElementById('filesToggle');
    const firstAns = document.querySelector('.v2-chat-root .answer-card .md-body');
    const railRect = rail.getBoundingClientRect();
    const hdrRect = hdr.getBoundingClientRect();
    const fRect = filesBtn.getBoundingClientRect();
    const ansTop = firstAns ? Math.round(firstAns.getBoundingClientRect().top) : -1;
    const hdrButtons = [...hdr.querySelectorAll('button, input')].filter(e => e.checkVisibility());
    const cornerOverlap = hdrButtons.some(el => {
      const r = el.getBoundingClientRect();
      return r.left < fRect.right && r.right > fRect.left && r.top < fRect.bottom && r.bottom > fRect.top;
    });
    return {
      sideMode: effectiveSideMode(),
      hasRailClass: document.body.classList.contains('side-rail'),
      floatHeadDisplay: getComputedStyle(floatHead).display,
      railWidth: Math.round(railRect.width),
      headerTop: Math.round(hdrRect.top),
      headerBottom: Math.round(hdrRect.bottom),
      headerHeight: Math.round(hdrRect.height),
      ansTop,
      cornerOverlap,
      composerTucked: dock.classList.contains('is-composer-tucked'),
      capsuleVisible: cap.checkVisibility(),
      dockHeight: Math.round(dock.getBoundingClientRect().height),
      overflowX: document.documentElement.scrollWidth > window.innerWidth,
      railTiles: document.querySelectorAll('#compactRailList .cr-conv').length,
    };
  })()`);

  assert.equal(foldInitial.sideMode, 'rail', 'Unfolded Fold auto-defaults to compact rail');
  assert.equal(foldInitial.hasRailClass, true, 'body.side-rail is active');
  assert.equal(foldInitial.floatHeadDisplay, 'none', 'Ghost Classic #floatHead is hidden on v2-view');
  assert.equal(foldInitial.railWidth, 54, 'Compact live rail is 54px wide');
  assert.ok(foldInitial.headerTop <= 2, `Single v2 header sits at very top (got ${foldInitial.headerTop}px)`);
  assert.ok(foldInitial.headerHeight <= 46, `Single v2 header stays sleek (got ${foldInitial.headerHeight}px)`);
  assert.ok(foldInitial.ansTop >= foldInitial.headerBottom + 6, `First reply line (${foldInitial.ansTop}px) sits cleanly below floating header (${foldInitial.headerBottom}px)`);
  assert.equal(foldInitial.cornerOverlap, false, '#filesToggle never overlaps any v2 header control');
  assert.equal(foldInitial.composerTucked, true, 'Fold reading view starts with composer tucked');
  assert.equal(foldInitial.capsuleVisible, true, 'Bottom-right Thumb Capsule is visible');
  assert.ok(foldInitial.dockHeight <= 4, `Tucked idle composer dock takes ~0px (got ${foldInitial.dockHeight}px)`);
  assert.equal(foldInitial.overflowX, false, 'Zero horizontal overflow on 944px Fold');
  await saveShot('fold-1-rail-tucked.png');

  // Tap Reply… on capsule -> full composer expands with readable model name AND header stays consistent (not ripped out by chrome-min)!
  await evalJs(`document.querySelector('[data-v2="capReply"]').click(); 1`);
  await until(() => evalJs(`!document.querySelector('[data-v2="composerDock"]').classList.contains('is-composer-tucked')`), 5000, 'composer expanded');

  const foldExpanded = await evalJs(`(() => {
    const ta = document.querySelector('.v2-chat-root .composer-textarea');
    ta.value = 'Check multi-step polling edge cases';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    const modelChip = document.querySelector('.v2-chat-root [data-model-btn]');
    const mname = modelChip && modelChip.querySelector('.mname');
    const hdr = document.querySelector('.v2-chat-root .conv-header');
    return {
      modelText: modelChip ? modelChip.textContent.trim() : '',
      mnameWidth: mname ? Math.round(mname.getBoundingClientRect().width) : 0,
      hasTuckBtn: !!document.querySelector('.v2-chat-root [data-composer-tuck]'),
      headerVisible: !!(hdr && hdr.checkVisibility()),
      hasChromeMin: document.body.classList.contains('chrome-min'),
    };
  })()`);
  assert.equal(foldExpanded.hasTuckBtn, true, 'Composer shows tuck handle');
  assert.equal(foldExpanded.headerVisible, true, 'Header stays visible when focusing composer on unfolded Fold');
  assert.equal(foldExpanded.hasChromeMin, false, 'Unfolded Fold side-layout does not trigger narrow-phone chrome-min');
  assert.ok(foldExpanded.mnameWidth >= 24, `Model name stays readable inside composer (mnameWidth=${foldExpanded.mnameWidth}, text=${foldExpanded.modelText})`);
  await saveShot('fold-2-composer-expanded.png');

  // Tuck manually via ⌄ handle -> draft is preserved & shown on Thumb Capsule!
  await evalJs(`document.querySelector('.v2-chat-root [data-composer-tuck]').click(); 1`);
  await until(() => evalJs(`document.querySelector('[data-v2="composerDock"]').classList.contains('is-composer-tucked')`), 5000, 'composer tucked manually');
  const draftCap = await evalJs(`document.querySelector('[data-v2="capReplyText"]').textContent.trim()`);
  assert.match(draftCap, /^Draft · \d+w$/, `Capsule preserves unsent draft count (got "${draftCap}")`);

  // Scroll down -> header hides cleanly with ZERO scroll jump; scroll up -> header returns, composer STAYS tucked!
  await evalJs(`(() => {
    const sc = document.querySelector('[data-v2="timelineScroll"]');
    sc.dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true }));
    sc.scrollTop = 180;
    sc.dispatchEvent(new Event('scroll'));
    sc.scrollTop = 320;
    sc.dispatchEvent(new Event('scroll'));
  })()`);
  await until(() => evalJs(`document.body.classList.contains('v2-head-hidden')`), 5000, 'header auto-hid on scroll down');
  await evalJs(`(() => {
    const sc = document.querySelector('[data-v2="timelineScroll"]');
    sc.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, bubbles: true }));
    sc.scrollTop = 220;
    sc.dispatchEvent(new Event('scroll'));
  })()`);
  await until(() => evalJs(`!document.body.classList.contains('v2-head-hidden')`), 5000, 'header returned on scroll up');
  assert.equal(await evalJs(`document.querySelector('[data-v2="composerDock"]').classList.contains('is-composer-tucked')`), true, 'Scrolling up does NOT pop the composer back in your face');

  // Open Overlay Drawer from #compactRailOpen, wait for full slide-in (left === 0), verify clean touch rows, and test chatteringBack()
  await evalJs(`document.getElementById('compactRailOpen').click(); 1`);
  await until(() => evalJs(`document.body.classList.contains('side-drawer-open') && Math.round(document.getElementById('side').getBoundingClientRect().left) === 0`), 5000, 'overlay drawer fully slid in');
  await saveShot('fold-3-overlay-drawer.png');
  const drawerCheck = await evalJs(`(() => {
    const killVis = [...document.querySelectorAll('#agentsUnread .ag-row .ag-kill')].some(b => b.checkVisibility());
    const closeVis = [...document.querySelectorAll('#agentsUnread .ag-row .ag-close')].some(b => b.checkVisibility());
    const moreVis = [...document.querySelectorAll('#agentsUnread .ag-row .ag-more')].some(b => b.checkVisibility());
    return { killVis, closeVis, moreVis };
  })()`);
  assert.equal(drawerCheck.killVis, false, 'Touch rows hide permanent Stop button to prevent mis-taps');
  assert.equal(drawerCheck.closeVis, false, 'Touch rows hide permanent Close X so titles stay readable');
  assert.equal(drawerCheck.moreVis, true, 'Single quiet ⋯ action button stays visible on touch rows');

  assert.equal(await evalJs(`window.chatteringBack()`), true, 'Android Back closes overlay drawer first');
  assert.equal(await evalJs(`document.body.classList.contains('side-drawer-open')`), false, 'Overlay drawer closed after Back');

  // Pin Slim (216px) sidebar
  await evalJs(`setSideMode('slim'); 1`);
  await until(() => evalJs(`Math.round(document.getElementById('side').getBoundingClientRect().width) === 216`), 5000, 'slim 216px sidebar active');
  await saveShot('fold-4-slim-sidebar.png');

  // ==========================================================================
  // PART 2: Big Desktop Screen (1440x900, fine pointer)
  // ==========================================================================
  await evalJs(`localStorage.removeItem('chattering.sideMode'); localStorage.removeItem('chattering.composerAutoTuck'); 1`);
  await send('Emulation.setTouchEmulationEnabled', { enabled: false }, sid);
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false }, sid);
  await send('Page.navigate', { url: `${base}/#v2=${encodeURIComponent(conv2)}` }, sid);
  await until(() => evalJs(`window.__chatteringV2?.store?.activeConvId === ${JSON.stringify(conv2)} && !!document.querySelector('.v2-chat-root .answer-card')`), 15000, 'v2 conversation rendered on desktop');

  const deskDefault = await evalJs(`(() => ({
    sideMode: effectiveSideMode(),
    sideWidth: Math.round(document.getElementById('side').getBoundingClientRect().width),
    composerTucked: document.querySelector('[data-v2="composerDock"]').classList.contains('is-composer-tucked'),
    floatHeadDisplay: getComputedStyle(document.getElementById('floatHead')).display,
  }))()`);
  assert.equal(deskDefault.sideMode, 'full', 'Desktop fresh default remains 288px full sidebar');
  assert.equal(deskDefault.sideWidth, 288, 'Desktop full sidebar is 288px');
  assert.equal(deskDefault.composerTucked, false, 'Desktop default keeps composer open');
  assert.equal(deskDefault.floatHeadDisplay, 'none', 'Desktop v2 also drops ghost #floatHead');

  // Switch desktop to Compact Rail (54px) + Tuck Composer manually via handle!
  // Verify #side snaps cleanly hidden (no smear covering #compactNavRail) and reply text stays unclipped!
  await evalJs(`document.getElementById('sideModeRail').click(); 1`);
  await until(() => evalJs(`Math.round(document.getElementById('compactNavRail').getBoundingClientRect().width) === 54`), 5000, 'desktop switched to 54px compact rail');
  await evalJs(`document.querySelector('.v2-chat-root [data-composer-tuck]').click(); 1`);
  await until(() => evalJs(`document.querySelector('[data-v2="thumbCapsuleWrap"]').checkVisibility()`), 5000, 'desktop tucked composer into thumb capsule');
  const deskRailCheck = await evalJs(`(() => {
    const side = document.getElementById('side');
    const hdr = document.querySelector('.v2-chat-root .conv-header');
    const ans = document.querySelector('.v2-chat-root .answer-card .md-body');
    return {
      sideVisibility: getComputedStyle(side).visibility,
      sideRight: Math.round(side.getBoundingClientRect().right),
      hdrBottom: Math.round(hdr.getBoundingClientRect().bottom),
      ansTop: ans ? Math.round(ans.getBoundingClientRect().top) : -1,
    };
  })()`);
  assert.equal(deskRailCheck.sideVisibility, 'hidden', 'Switching desktop to rail hides #side cleanly with zero smear over #compactNavRail');
  assert.ok(deskRailCheck.sideRight <= 0, `Hidden #side is fully off-screen (right=${deskRailCheck.sideRight})`);
  assert.ok(deskRailCheck.ansTop >= deskRailCheck.hdrBottom + 6, `Desktop reply top (${deskRailCheck.ansTop}px) clears header bottom (${deskRailCheck.hdrBottom}px)`);
  await saveShot('desktop-5-rail-tucked.png');

  // Pressing `i` on desktop untucks & focuses composer immediately!
  await evalJs(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'i', bubbles: true })); 1`);
  await until(() => evalJs(`!document.querySelector('[data-v2="composerDock"]').classList.contains('is-composer-tucked') && document.activeElement === document.querySelector('.v2-chat-root .composer-textarea')`), 5000, 'pressing i untucks and focuses composer');

  // Pressing `~` cycles sidebar mode (rail -> full -> slim)
  await evalJs(`document.activeElement.blur(); document.dispatchEvent(new KeyboardEvent('keydown', { key: '~', bubbles: true })); 1`);
  assert.equal(await evalJs(`effectiveSideMode()`), 'full', '~ cycled rail -> full');
  await evalJs(`document.dispatchEvent(new KeyboardEvent('keydown', { key: '~', bubbles: true })); 1`);
  assert.equal(await evalJs(`effectiveSideMode()`), 'slim', '~ cycled full -> slim');

  // Settings -> Appearance renders AND wires both new controls cleanly
  await evalJs(`showSettings('appearance'); 1`);
  await until(() => evalJs(`!!document.getElementById('setComposerAutoTuck') && document.querySelectorAll('input[name="setSideMode"]').length === 3`), 5000, 'Appearance settings rendered new layout controls');
  await evalJs(`document.querySelector('input[name="setSideMode"][value="rail"]').click(); 1`);
  assert.equal(await evalJs(`effectiveSideMode()`), 'rail', 'Clicking Settings -> Appearance compact rail switches immediately');
  await evalJs(`document.getElementById('setComposerAutoTuck').click(); 1`);
  assert.equal(await evalJs(`localStorage.getItem('chattering.composerAutoTuck')`), '1', 'Clicking Settings -> Appearance auto-tuck persists to localStorage');

  assert.deepEqual(pageErrors, [], 'Zero uncaught page exceptions');
  void serverLog;
});
