'use strict';
// Real headless Chromium E2E test for:
// 1. Conversation switch landing: lands at the end — or just below the last
//    message read / sent when an unread reply is taller than the viewport —
//    NEVER stranded at the top of the conversation.
// 2. Cleanly collapsed tool steps, errored tools, subagents, long user folds,
//    and StepChanges cards whenever switching conversations (no wall of text).
// 3. Minimal right-side step-dots navigation rail: hidden for <2 steps, tiny
//    dots, hover preview tooltip, instant jump (including older turns above
//    INITIAL_VISIBLE_ROWS), active-scroll sync, binary E-Ink support, and
//    auto-hide on narrow mobile viewports.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { chromiumBinary, chromiumAvailable, CHROMIUM_TEST_FLAGS } = require('../../test/helpers/chromium.js');
const { MasterNotebook } = require('../brain/notebook.js');

const ROOT = path.join(__dirname, '..', '..');
const skipBrowser = !chromiumAvailable() ? 'Chromium is required for browser E2E test' : false;
const SHOT_DIR = process.env.CHATTERING_SHOT_DIR || '';

async function freePort() {
  const s = net.createServer();
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  const port = s.address().port;
  await new Promise(r => s.close(r));
  return port;
}

async function until(fn, ms = 25000, what = 'condition') {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('Timed out waiting for ' + what);
    await new Promise(r => setTimeout(r, 80));
  }
}

async function launchCdpPage(t, url) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-rail-chrome-'));
  t.after(() => fs.rmSync(userDataDir, { recursive: true, force: true }));

  const bin = chromiumBinary();
  const proc = spawn(bin, [
    ...CHROMIUM_TEST_FLAGS,
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--window-size=1360,900',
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
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  t.after(() => { try { ws.close(); } catch {} });

  let nextId = 1;
  const pending = new Map();
  const consoleErrors = [];
  ws.addEventListener('message', ev => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else p.resolve(msg.result);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      consoleErrors.push(msg.params?.exceptionDetails?.text || 'Runtime exception');
    }
  });
  const send = (method, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evalJs = async expression => {
    const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'JS error');
    }
    return res.result ? res.result.value : undefined;
  };
  const waitFor = (expr, ms = 15000) => until(() => evalJs(`Boolean(${expr})`), ms, expr);
  const saveShot = async name => {
    if (!SHOT_DIR) return;
    await fsp.mkdir(SHOT_DIR, { recursive: true });
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    await fsp.writeFile(path.join(SHOT_DIR, name), Buffer.from(data, 'base64'));
  };

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1360, height: 900, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url });
  await waitFor(`document.readyState === 'complete'`);

  return { send, evalJs, waitFor, consoleErrors, saveShot };
}

function populateConversation(nb, { title, cwd, turns, tailLongReply = false, includeErrors = true, baseTimeMs = Date.now() - 3600_000 }) {
  const conv = nb.createConversation({ title, cwd, projectId: 'demo-repo' });
  let parentId = null;
  const userIds = [];
  const asstIds = [];
  for (let i = 1; i <= turns; i++) {
    const tUser = new Date(baseTimeMs + i * 20_000).toISOString();
    const tAsst = new Date(baseTimeMs + i * 20_000 + 8_000).toISOString();
    const userText = i === 2
      ? Array.from({ length: 18 }, (_, k) => `Long user specification line ${k + 1} for turn ${i} in ${title}.`).join('\n')
      : `Step ${i} request: check subsystem #${i} in ${title}`;
    const u = nb.createNode({
      conversationId: conv.id,
      parentId,
      kind: 'user',
      status: 'completed',
      text: userText,
      setHead: true,
    });
    nb.db.prepare('UPDATE nodes SET created_at = ?, updated_at = ? WHERE id = ?').run(tUser, tUser, u.id);
    userIds.push(u.id);

    const isFinalLong = tailLongReply && i === turns;
    const replyBody = isFinalLong
      ? Array.from({ length: 34 }, (_, p) => `### Section ${p + 1}\n\nDetailed findings for turn ${i}, paragraph ${p + 1}. Everything here is carefully explained so the final answer spans multiple screen heights and lets us test landing right at the start of the unread reply.`).join('\n\n')
      : `Completed step ${i} cleanly.\n\n` + Array.from({ length: 3 }, (_, p) => `Paragraph ${p + 1} for turn ${i} in ${title}: verified invariants and updated references.`).join('\n\n');

    const blocks = [
      { kind: 'thinking', text: `Reasoning carefully about step ${i} across files and state transitions.` },
      { kind: 'tool', callId: `c_${conv.id}_${i}_1`, name: 'read_file', args: { Path: path.join(cwd, 'app.js') }, output: 'const x = 1;', done: true },
    ];
    if (includeErrors && i % 2 === 0) {
      blocks.push({
        kind: 'tool',
        callId: `c_${conv.id}_${i}_err`,
        name: 'run_command',
        args: { CommandLine: `grep -n missing_${i} app.js` },
        output: 'Exit code 1: no matches',
        done: true,
        isError: true,
      });
    }
    blocks.push({ kind: 'text', text: replyBody });

    const a = nb.createNode({
      conversationId: conv.id,
      parentId: u.id,
      kind: 'assistant',
      status: 'completed',
      agentId: 'agy',
      modelId: 'gemini-4-neon',
      modelLabel: 'Gemini Neon',
      text: replyBody,
      blocks,
      setHead: true,
    });
    nb.db.prepare('UPDATE nodes SET created_at = ?, updated_at = ? WHERE id = ?').run(tAsst, tAsst, a.id);
    asstIds.push(a.id);
    parentId = a.id;
  }
  return { conv, userIds, asstIds };
}

test('Embedded app.html Chromium E2E: conversation switch landing, collapsed tools, and step-dots jump rail', { skip: skipBrowser, timeout: 90000 }, async t => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-rail-e2e-'));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

  const xdgConfig = path.join(tmpHome, '.config');
  const xdgData = path.join(tmpHome, '.local', 'share');
  const xdgCache = path.join(tmpHome, '.cache');
  const workDir = path.join(tmpHome, 'demo-repo');
  const v2DbPath = path.join(xdgData, 'chattering', 'v2-notebook.db');
  await fsp.mkdir(xdgConfig, { recursive: true });
  await fsp.mkdir(path.join(xdgData, 'chattering'), { recursive: true });
  await fsp.mkdir(xdgCache, { recursive: true });
  await fsp.mkdir(workDir, { recursive: true });
  await fsp.writeFile(path.join(workDir, 'app.js'), 'export const x = 1;\n');

  const nb = new MasterNotebook(v2DbPath);
  const now = Date.now();
  // Conv A: tall (14 turns), includes errored tools & long user message
  const A = populateConversation(nb, { title: 'Tall Conversation A', cwd: workDir, turns: 14, baseTimeMs: now - 500_000 });
  // Conv B: medium (8 turns, shorter than A's scrollTop — reproduces the old scroll-clamp-to-top bug!)
  const B = populateConversation(nb, { title: 'Medium Conversation B', cwd: workDir, turns: 8, baseTimeMs: now - 400_000 });
  // Conv C: 10 turns with a very tall final unread reply (multi-screen)
  const C = populateConversation(nb, { title: 'Unread Long Reply C', cwd: workDir, turns: 10, tailLongReply: true, baseTimeMs: now - 300_000 });
  // Conv D: 55 turns (> INITIAL_VISIBLE_ROWS=40) to test jumping to hidden older turn #1 via step rail
  const D = populateConversation(nb, { title: 'Deep History D', cwd: workDir, turns: 55, includeErrors: false, baseTimeMs: now - 2_000_000 });
  // Conv Single: 1 turn only (step rail must stay hidden!)
  const Single = populateConversation(nb, { title: 'Single Turn Chat', cwd: workDir, turns: 1, includeErrors: false, baseTimeMs: now - 100_000 });
  nb.close();

  const port = await freePort();
  const srv = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOME: tmpHome,
      XDG_CONFIG_HOME: xdgConfig,
      XDG_DATA_HOME: xdgData,
      XDG_CACHE_HOME: xdgCache,
      PORT: String(port),
      CHATTERING_HOST: '127.0.0.1',
      CHATTERING_LAN: '0',
      CHATTERING_PUBLIC_URL: '',
      CHATTERING_TOKEN: 'test-tok',
      CHATTERING_TLS_PORT: '0',
      CHATTERING_PREVIEW_PORT: '0',
      CHATTERING_PREVIEW_TLS_PORT: '0',
      CHATTERING_NO_SYNC: '1',
      CHATTERING_NO_WATCH: '1',
      CHATTERING_NO_LEDGER: '1',
      CHATTERING_DISABLE_DELEGATION_CALLBACKS: '1',
      CHATTERING_V2_DB: v2DbPath,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let srvLogs = '';
  srv.stdout.on('data', d => { srvLogs += d.toString(); });
  srv.stderr.on('data', d => { srvLogs += d.toString(); });
  t.after(() => { try { srv.kill('SIGKILL'); } catch {} });

  await until(async () => {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`);
      return r.ok;
    } catch { return false; }
  }, 20000, 'server.js /health\n' + srvLogs);

  const { send, evalJs, waitFor, consoleErrors, saveShot } = await launchCdpPage(
    t,
    `http://127.0.0.1:${port}/?token=test-tok`
  );
  await waitFor(`typeof open === 'function' && document.querySelector('#view')`, 20000);
  // Explicitly select classic step list so this test verifies classic .v2-steps collapse behavior.
  await evalJs(`localStorage.setItem('ch2_step_display', 'classic')`);
  await evalJs(`open('v2:' + ${JSON.stringify(A.conv.id)})`);

  await waitFor(`window._v2ChatHandle && window._v2ChatHandle.store.activeConvId === ${JSON.stringify(A.conv.id)}`);
  await waitFor(`document.querySelectorAll('#view .timeline-row').length >= 28`);
  await new Promise(r => setTimeout(r, 250));

  // 1) Conv A: landed at bottom (NOT top!), ALL step groups (including errored ones) & long user prompt collapsed!
  const stateA = await evalJs(`(() => {
    const sc = document.querySelector('#view .timeline-scroll');
    const openSteps = [...document.querySelectorAll('#view details.v2-steps')].filter(d => d.open).length;
    const totalSteps = document.querySelectorAll('#view details.v2-steps').length;
    const errSteps = document.querySelectorAll('#view details.v2-steps.has-err').length;
    const openTools = [...document.querySelectorAll('#view details.v2-tool-row')].filter(d => d.open).length;
    const userFolded = Boolean(document.querySelector('#view .turn-user.is-folded'));
    const maxScroll = Math.max(0, sc.scrollHeight - sc.clientHeight);
    return {
      scrollTop: Math.round(sc.scrollTop),
      maxScroll: Math.round(maxScroll),
      gap: Math.round(maxScroll - sc.scrollTop),
      openSteps,
      totalSteps,
      errSteps,
      openTools,
      userFolded,
    };
  })()`);
  assert.ok(stateA.maxScroll > 1200, `Conv A should be tall and scrollable, got maxScroll=${stateA.maxScroll}`);
  assert.ok(stateA.gap <= 24, `Conv A should land at the bottom, got scrollTop=${stateA.scrollTop} / maxScroll=${stateA.maxScroll}`);
  assert.ok(stateA.errSteps > 0, 'Conv A has errored step groups');
  assert.equal(stateA.openSteps, 0, 'ALL .v2-steps (including errored ones) must start collapsed');
  assert.equal(stateA.openTools, 0, 'ALL completed tool rows must start collapsed');
  assert.equal(stateA.userFolded, true, 'Long user prompt must start folded');

  // Open a step group in Conv A, then switch from tall Conv A (scrollTop > 1200) to shorter Conv B!
  await evalJs(`document.querySelector('#view details.v2-steps > summary').click()`);
  await waitFor(`[...document.querySelectorAll('#view details.v2-steps')].some(d => d.open)`);
  await evalJs(`window._v2ChatHandle.openConversation(${JSON.stringify(B.conv.id)})`);
  await waitFor(`window._v2ChatHandle.store.activeConvId === ${JSON.stringify(B.conv.id)}`);
  await new Promise(r => setTimeout(r, 250));

  const stateB = await evalJs(`(() => {
    const sc = document.querySelector('#view .timeline-scroll');
    const maxScroll = Math.max(0, sc.scrollHeight - sc.clientHeight);
    return {
      scrollTop: Math.round(sc.scrollTop),
      maxScroll: Math.round(maxScroll),
      gap: Math.round(maxScroll - sc.scrollTop),
      openSteps: [...document.querySelectorAll('#view details.v2-steps')].filter(d => d.open).length,
      totalSteps: document.querySelectorAll('#view details.v2-steps').length,
    };
  })()`);
  assert.ok(stateB.maxScroll > 400, `Conv B should be scrollable, got maxScroll=${stateB.maxScroll}`);
  assert.ok(stateB.scrollTop > 300 && stateB.gap <= 24, `Switching from tall Conv A to shorter Conv B must land at the END (not top!), got scrollTop=${stateB.scrollTop}, maxScroll=${stateB.maxScroll}`);
  assert.equal(stateB.openSteps, 0, 'All .v2-steps in Conv B must be collapsed on switch');

  // Switch back to Conv A -> previously opened step group must be collapsed again & landed at bottom!
  await evalJs(`window._v2ChatHandle.openConversation(${JSON.stringify(A.conv.id)})`);
  await waitFor(`window._v2ChatHandle.store.activeConvId === ${JSON.stringify(A.conv.id)}`);
  await new Promise(r => setTimeout(r, 250));
  const stateA2 = await evalJs(`(() => {
    const sc = document.querySelector('#view .timeline-scroll');
    const maxScroll = Math.max(0, sc.scrollHeight - sc.clientHeight);
    return {
      gap: Math.round(maxScroll - sc.scrollTop),
      openSteps: [...document.querySelectorAll('#view details.v2-steps')].filter(d => d.open).length,
    };
  })()`);
  assert.ok(stateA2.gap <= 24, `Returning to already-read Conv A must land at bottom, gap=${stateA2.gap}`);
  assert.equal(stateA2.openSteps, 0, 'Switching back to Conv A must collapse previously opened step groups');

  // 2) Unread Conv C with a multi-screen final reply -> via real app.html open(key, 'reply') must land JUST BELOW last user message (top of unread reply)!
  await evalJs(`open('v2:' + ${JSON.stringify(C.conv.id)}, 'reply')`);
  await waitFor(`window._v2ChatHandle.store.activeConvId === ${JSON.stringify(C.conv.id)}`);
  await new Promise(r => setTimeout(r, 250));

  const stateCUnread = await evalJs(`(() => {
    const sc = document.querySelector('#view .timeline-scroll');
    const replyEl = document.querySelector('#view [data-node-id="${C.asstIds[C.asstIds.length - 1]}"]');
    const rowEl = replyEl && replyEl.closest('.timeline-row');
    const scRect = sc.getBoundingClientRect();
    const rowRect = rowEl ? rowEl.getBoundingClientRect() : null;
    const maxScroll = Math.max(0, sc.scrollHeight - sc.clientHeight);
    return {
      scrollTop: Math.round(sc.scrollTop),
      maxScroll: Math.round(maxScroll),
      replyOffsetFromTop: rowRect ? Math.round(rowRect.top - scRect.top) : null,
      replyHeight: rowRect ? Math.round(rowRect.height) : 0,
      viewportHeight: Math.round(scRect.height),
    };
  })()`);
  assert.ok(stateCUnread.replyHeight > stateCUnread.viewportHeight, `Final reply in C must exceed viewport (${stateCUnread.replyHeight} > ${stateCUnread.viewportHeight})`);
  assert.ok(stateCUnread.scrollTop > 500, `Unread Conv C must NOT land at top of conversation (scrollTop=${stateCUnread.scrollTop})`);
  assert.ok(stateCUnread.replyOffsetFromTop != null && Math.abs(stateCUnread.replyOffsetFromTop - 16) <= 20, `Unread tall reply must start right below last message sent/read (~16px from viewport top), got ${stateCUnread.replyOffsetFromTop}`);

  // Switch away BEFORE scrolling to bottom of C, then return -> should STILL land right at start of unread reply A10!
  await evalJs(`window._v2ChatHandle.openConversation(${JSON.stringify(B.conv.id)})`);
  await waitFor(`window._v2ChatHandle.store.activeConvId === ${JSON.stringify(B.conv.id)}`);
  await evalJs(`window._v2ChatHandle.openConversation(${JSON.stringify(C.conv.id)})`);
  await waitFor(`window._v2ChatHandle.store.activeConvId === ${JSON.stringify(C.conv.id)}`);
  await new Promise(r => setTimeout(r, 250));
  const stateCStillUnread = await evalJs(`(() => {
    const sc = document.querySelector('#view .timeline-scroll');
    const rowEl = document.querySelector('#view [data-node-id="${C.asstIds[C.asstIds.length - 1]}"]')?.closest('.timeline-row');
    return {
      scrollTop: Math.round(sc.scrollTop),
      replyOffsetFromTop: rowEl ? Math.round(rowEl.getBoundingClientRect().top - sc.getBoundingClientRect().top) : null,
    };
  })()`);
  assert.ok(Math.abs(stateCStillUnread.replyOffsetFromTop - 16) <= 20, `Returning before finishing tall unread reply should still land at its start, got ${stateCStillUnread.replyOffsetFromTop}`);

  // Now scroll all the way to the bottom of C (finishing reading A10), switch away & back -> lands at the END (bottom)!
  await evalJs(`(() => {
    const sc = document.querySelector('#view .timeline-scroll');
    sc.dispatchEvent(new WheelEvent('wheel', { deltaY: 200, bubbles: true }));
    sc.scrollTop = sc.scrollHeight;
  })()`);
  await new Promise(r => setTimeout(r, 260));
  await evalJs(`window._v2ChatHandle.openConversation(${JSON.stringify(B.conv.id)})`);
  await waitFor(`window._v2ChatHandle.store.activeConvId === ${JSON.stringify(B.conv.id)}`);
  await evalJs(`window._v2ChatHandle.openConversation(${JSON.stringify(C.conv.id)})`);
  await waitFor(`window._v2ChatHandle.store.activeConvId === ${JSON.stringify(C.conv.id)}`);
  await new Promise(r => setTimeout(r, 250));
  const stateCAfterRead = await evalJs(`(() => {
    const sc = document.querySelector('#view .timeline-scroll');
    const maxScroll = Math.max(0, sc.scrollHeight - sc.clientHeight);
    return { gap: Math.round(maxScroll - sc.scrollTop), scrollTop: Math.round(sc.scrollTop), maxScroll: Math.round(maxScroll) };
  })()`);
  assert.ok(stateCAfterRead.gap <= 24, `After reading A10 to the bottom, returning to C must land at the bottom (gap=${stateCAfterRead.gap})`);

  // 3) Right-side Step-Dots Navigation Rail:
  // 3a) Hidden on 1-turn conversation
  await evalJs(`window._v2ChatHandle.openConversation(${JSON.stringify(Single.conv.id)})`);
  await waitFor(`window._v2ChatHandle.store.activeConvId === ${JSON.stringify(Single.conv.id)}`);
  const singleRailHidden = await evalJs(`Boolean(document.querySelector('#view .v2-step-rail')?.hidden)`);
  assert.equal(singleRailHidden, true, 'Step-dots rail must be hidden on a 1-turn conversation');

  // 3b) Visible, ultra-small, non-overlapping on multi-turn Conv A; hover tooltip + click jump + active dot sync!
  await evalJs(`window._v2ChatHandle.openConversation(${JSON.stringify(A.conv.id)})`);
  await waitFor(`window._v2ChatHandle.store.activeConvId === ${JSON.stringify(A.conv.id)}`);
  await new Promise(r => setTimeout(r, 250));

  const railCheckA = await evalJs(`(() => {
    const rail = document.querySelector('#view .v2-step-rail');
    const dots = [...rail.querySelectorAll('.v2-sr-dot')];
    const pip = dots[0]?.querySelector('.v2-sr-pip');
    const pipRect = pip ? pip.getBoundingClientRect() : null;
    const railRect = rail.getBoundingClientRect();
    const dockRect = document.querySelector('#view .composer-dock')?.getBoundingClientRect();
    const activeIdx = dots.findIndex(d => d.classList.contains('is-active'));
    return {
      hidden: rail.hidden,
      dotCount: dots.length,
      pipW: pipRect ? Math.round(pipRect.width * 10) / 10 : 0,
      pipH: pipRect ? Math.round(pipRect.height * 10) / 10 : 0,
      aboveComposer: dockRect ? railRect.bottom <= dockRect.top + 2 : true,
      activeIdx,
    };
  })()`);
  assert.equal(railCheckA.hidden, false, 'Step rail visible on 14-turn conversation');
  assert.equal(railCheckA.dotCount, 14, '14-turn conversation renders 14 step dots');
  assert.ok(railCheckA.pipW <= 5 && railCheckA.pipH <= 5, `Inactive dot must be very small (<=5px), got ${railCheckA.pipW}x${railCheckA.pipH}`);
  assert.equal(railCheckA.aboveComposer, true, 'Step rail must stay strictly above the floating composer dock');
  assert.equal(railCheckA.activeIdx, 13, 'Last dot must be active when landed at bottom of Conv A');

  // Hover dot #4 (index 3) via real pointermove & inspect floating tooltip!
  const hoverResult = await evalJs(`(() => {
    const rail = document.querySelector('#view .v2-step-rail');
    const track = rail.querySelector('.v2-step-rail-track');
    const dot = track.querySelectorAll('.v2-sr-dot')[3];
    const r = dot.getBoundingClientRect();
    track.dispatchEvent(new PointerEvent('pointermove', { clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, pointerType: 'mouse', bubbles: true }));
    const tip = rail.querySelector('.v2-step-rail-tip');
    const tipRect = tip.getBoundingClientRect();
    const railRect = rail.getBoundingClientRect();
    return {
      tipVisible: !tip.hidden,
      tipText: tip.textContent.replace(/\\s+/g, ' ').trim(),
      tipLeftOfRail: tipRect.right <= railRect.right,
      tipWithinStage: tipRect.top >= railRect.top - 2 && tipRect.bottom <= railRect.bottom + 2,
    };
  })()`);
  assert.equal(hoverResult.tipVisible, true, 'Hovering a dot reveals the preview tooltip');
  assert.ok(hoverResult.tipText.includes('4 / 14') && hoverResult.tipText.includes('Step 4 request'), `Tooltip shows step number and prompt preview: ${hoverResult.tipText}`);
  assert.equal(hoverResult.tipLeftOfRail, true, 'Tooltip opens cleanly to the left of the rail');
  assert.equal(hoverResult.tipWithinStage, true, 'Tooltip stays clamped within the timeline stage');

  await saveShot('step-rail-hover-light.png');

  // Dark theme screenshot
  await evalJs(`document.documentElement.dataset.theme = 'dark';`);
  await new Promise(r => setTimeout(r, 80));
  await saveShot('step-rail-hover-dark.png');

  // Binary E-Ink mode check + screenshot
  await evalJs(`document.documentElement.dataset.theme = 'light'; document.documentElement.dataset.themeMode = 'binary';`);
  await new Promise(r => setTimeout(r, 80));
  const einkCheck = await evalJs(`(() => {
    const pip = document.querySelector('#view .v2-sr-dot:not(.is-active):not(.is-hover) .v2-sr-pip');
    const cs = getComputedStyle(pip);
    return { borderWidth: cs.borderTopWidth, opacity: cs.opacity };
  })()`);
  assert.equal(einkCheck.borderWidth, '1px', 'Binary E-Ink inactive pip uses crisp 1px hollow border');
  assert.equal(einkCheck.opacity, '1', 'Binary E-Ink inactive pip uses full opacity (no grey wash)');
  await saveShot('step-rail-hover-eink.png');
  await evalJs(`delete document.documentElement.dataset.themeMode;`);

  // Click dot #4 -> jumps cleanly straight to Step 4!
  await evalJs(`document.querySelectorAll('#view .v2-sr-dot')[3].click()`);
  await new Promise(r => setTimeout(r, 350));
  const jumpCheck = await evalJs(`(() => {
    const sc = document.querySelector('#view .timeline-scroll');
    const row = document.querySelector('#view .timeline-row[data-row-key="user:${A.userIds[3]}"]');
    const offset = row ? Math.round(row.getBoundingClientRect().top - sc.getBoundingClientRect().top) : null;
    const activeIdx = [...document.querySelectorAll('#view .v2-sr-dot')].findIndex(d => d.classList.contains('is-active'));
    return { offset, activeIdx };
  })()`);
  assert.ok(jumpCheck.offset != null && Math.abs(jumpCheck.offset - 16) <= 24, `Clicking dot #4 must jump Step 4 to top of reading area, got offset=${jumpCheck.offset}`);
  assert.equal(jumpCheck.activeIdx, 3, 'Active dot updates to dot #4 after jumping');

  // 3c) Deep 55-turn history D: turn #1 is hidden behind _visibleTail=40; clicking dot #1 expands & jumps directly to turn #1!
  await evalJs(`window._v2ChatHandle.openConversation(${JSON.stringify(D.conv.id)})`);
  await waitFor(`window._v2ChatHandle.store.activeConvId === ${JSON.stringify(D.conv.id)}`);
  await new Promise(r => setTimeout(r, 200));

  const deepBefore = await evalJs(`(() => ({
    hasOlderBar: Boolean(document.querySelector('#view [data-load-older]')),
    hasTurn1Before: Boolean(document.querySelector('#view .timeline-row[data-row-key="user:${D.userIds[0]}"]')),
    dotCount: document.querySelectorAll('#view .v2-sr-dot').length,
  }))()`);
  assert.equal(deepBefore.hasOlderBar, true, '55-turn conversation initially tail-windows older turns');
  assert.equal(deepBefore.hasTurn1Before, false, 'Turn #1 is initially above the tail window');
  assert.ok(deepBefore.dotCount >= 12 && deepBefore.dotCount <= 60, `Step rail compresses 55 turns cleanly within viewport bounds (got ${deepBefore.dotCount} dots)`);

  await evalJs(`document.querySelector('#view .v2-sr-dot[data-sr-idx="0"]').click()`);
  await waitFor(`document.querySelector('#view .timeline-row[data-row-key="user:${D.userIds[0]}"]')`);
  await new Promise(r => setTimeout(r, 200));
  const deepAfter = await evalJs(`(() => {
    const sc = document.querySelector('#view .timeline-scroll');
    const row = document.querySelector('#view .timeline-row[data-row-key="user:${D.userIds[0]}"]');
    return {
      offset: row ? Math.round(row.getBoundingClientRect().top - sc.getBoundingClientRect().top) : null,
      scrollTop: Math.round(sc.scrollTop),
    };
  })()`);
  assert.ok(deepAfter.offset != null && Math.abs(deepAfter.offset - 16) <= 30, `Clicking first dot in 55-turn chat expands history and jumps straight to Turn #1 (offset=${deepAfter.offset})`);

  // 3d) Narrow phone viewport hides step rail so phone reading width stays untouched
  await send('Emulation.setDeviceMetricsOverride', { width: 412, height: 915, deviceScaleFactor: 2, mobile: true });
  await new Promise(r => setTimeout(r, 100));
  const mobileDisplay = await evalJs(`getComputedStyle(document.querySelector('#view .v2-step-rail')).display`);
  assert.equal(mobileDisplay, 'none', 'Step rail auto-hides on narrow mobile screens (<=640px)');

  assert.deepEqual(consoleErrors, [], `Unexpected browser runtime errors: ${consoleErrors.join('; ')}`);
});
