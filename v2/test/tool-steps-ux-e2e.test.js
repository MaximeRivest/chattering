'use strict';
// Real headless Chromium E2E tests for Chattering v2's upgraded live Glass Wall,
// collapsible thinking, transparent multi-harness tool steps, clickable paths,
// Classic StepChanges + ± changes integration (embedded), and WorkspacePanel
// file opening (standalone).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { chromiumBinary, chromiumAvailable, CHROMIUM_TEST_FLAGS } = require('../../test/helpers/chromium.js');
const { CheckpointStore } = require('../../checkpoint-store.js');
const { MasterNotebook } = require('../brain/notebook.js');
const { AgentCoordinator } = require('../brain/coordinator.js');
const { createV2Server } = require('../brain/server.js');
const { makeAdapterDescriptor, capabilitySupported } = require('../protocol/schema.js');

const ROOT = path.join(__dirname, '..', '..');
const skipBrowser = !chromiumAvailable() ? 'Chromium is required for browser E2E test' : false;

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
    await new Promise(r => setTimeout(r, 100));
  }
}

async function launchCdpPage(t, url) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-steps-chrome-'));
  t.after(() => fs.rmSync(userDataDir, { recursive: true, force: true }));

  const bin = chromiumBinary();
  const proc = spawn(bin, [
    ...CHROMIUM_TEST_FLAGS,
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--window-size=1360,920',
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

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Page.navigate', { url });
  await waitFor(`document.readyState === 'complete'`);

  return { evalJs, waitFor, consoleErrors };
}

test('Embedded app.html Chromium E2E: StepChanges, sticky header, collapsible thinking, tool args/results, Glass Wall, fold persistence, and ± changes', { skip: skipBrowser, timeout: 90000 }, async t => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-emb-ux-'));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

  const xdgConfig = path.join(tmpHome, '.config');
  const xdgData = path.join(tmpHome, '.local', 'share');
  const xdgCache = path.join(tmpHome, '.cache');
  const workDir = path.join(tmpHome, 'demo-repo');
  const cpDir = path.join(xdgData, 'chattering', 'checkpoints');
  const v2DbPath = path.join(xdgData, 'chattering', 'v2-notebook.db');
  await fsp.mkdir(xdgConfig, { recursive: true });
  await fsp.mkdir(path.join(xdgData, 'chattering'), { recursive: true });
  await fsp.mkdir(xdgCache, { recursive: true });
  await fsp.mkdir(workDir, { recursive: true });

  // Create real files & real turn-level checkpoints before starting server.js!
  const appJs = path.join(workDir, 'app.js');
  const notesMd = path.join(workDir, 'notes.md');
  const sideTxt = path.join(workDir, 'side.txt');
  await fsp.writeFile(appJs, 'const x = 1;\nconst y = 2;\nexport default x + y;\n');
  await fsp.writeFile(notesMd, Array.from({ length: 25 }, (_, i) => `Line ${i + 1}: see app.js`).join('\n') + '\n');

  const nb = new MasterNotebook(v2DbPath);
  const conv1 = nb.createConversation({ title: 'Multi-harness UX check', cwd: workDir, projectId: 'demo-repo' });
  const conv2 = nb.createConversation({ title: 'Second conversation', cwd: workDir, projectId: 'demo-repo' });
  const u1 = nb.createNode({ conversationId: conv1.id, kind: 'user', status: 'completed', text: 'Inspect and update app.js', setHead: true });
  const a1 = nb.createNode({
    conversationId: conv1.id,
    parentId: u1.id,
    kind: 'assistant',
    status: 'completed',
    agentId: 'agy',
    modelId: 'google/gemini-3-pro',
    modelLabel: 'Gemini 3 Pro',
    text: 'Updated app.js and generated side.txt.',
    blocks: [],
    setHead: true,
  });

  // Capture real before/after turn checkpoint under 'v2:' + conv1.id with call 'turn:' + a1.id
  const cp = new CheckpointStore(cpDir, { owner: true });
  await cp.capture(workDir, { session: 'v2:' + conv1.id, run: 'run1', call: 'turn:' + a1.id, tool: 'turn', phase: 'before' });
  await fsp.writeFile(appJs, 'const x = 10;\nconst y = 2;\nconst z = 3;\nexport default x + y + z;\n');
  await fsp.writeFile(sideTxt, 'generated line 1\ngenerated line 2\n');
  await cp.capture(workDir, { session: 'v2:' + conv1.id, run: 'run1', call: 'turn:' + a1.id, tool: 'turn', phase: 'after' });
  cp.close();

  const longReadOutput = Array.from({ length: 25 }, (_, i) => `Line ${i + 1}: see app.js`).join('\n');
  nb.updateNode(a1.id, {
    blocks: [
      { kind: 'thinking', text: 'First I should **read** `notes.md`, then edit `app.js` and run a shell command.' },
      { kind: 'tool', callId: 'c_read', name: 'read_file', args: { Path: notesMd, StartLine: 1, EndLine: 25 }, output: longReadOutput, done: true },
      { kind: 'tool', callId: 'c_grep', name: 'grep_search', args: { SearchPath: workDir, Query: 'export default' }, output: 'app.js:3:export default x + y;', done: true },
      { kind: 'tool', callId: 'c_edit', name: 'edit_file', args: { Path: appJs, Target: 'const x = 1;\nconst y = 2;\nexport default x + y;', Replacement: 'const x = 10;\nconst y = 2;\nconst z = 3;\nexport default x + y + z;' }, output: 'Edited app.js', done: true },
      { kind: 'tool', callId: 'c_sh', name: 'run_command', args: { CommandLine: 'printf "generated line 1\\ngenerated line 2\\n" > side.txt' }, output: 'ok', done: true },
      { kind: 'text', text: 'Updated app.js and generated side.txt.' },
    ],
    nativeBookmark: { checkpoint: { call: 'turn:' + a1.id } },
  });

  nb.createNode({ conversationId: conv2.id, kind: 'user', status: 'completed', text: 'Other thread', setHead: true });
  nb.close();

  const port = await freePort();
  const server = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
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
      CHATTERING_CHECKPOINT_DIR: cpDir,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLogs = '';
  server.stdout.on('data', d => { serverLogs += d.toString('utf8'); });
  server.stderr.on('data', d => { serverLogs += d.toString('utf8'); });
  t.after(() => { try { server.kill('SIGKILL'); } catch {} });

  await until(async () => {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`);
      return r.ok;
    } catch { return false; }
  }, 20000, 'server.js /health');

  // Verify backend POST /api/reviews/conversation works natively on v2: conv1!
  const revRes = await fetch(`http://127.0.0.1:${port}/api/reviews/conversation`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-tok', Origin: `http://127.0.0.1:${port}` },
    body: JSON.stringify({ key: 'v2:' + conv1.id }),
  });
  assert.equal(revRes.status, 200, 'POST /api/reviews/conversation must succeed for native v2 conversation');
  const revData = await revRes.json();
  assert.ok(revData.id, 'conversation review created');
  assert.ok(revData.files >= 1, `expected at least 1 explicit edited file in review, got ${revData.files}`);
  const revDetailRes = await fetch(`http://127.0.0.1:${port}/api/reviews?id=${encodeURIComponent(revData.id)}`, {
    headers: { Authorization: 'Bearer test-tok' },
  });
  assert.equal(revDetailRes.status, 200);
  const revDetail = await revDetailRes.json();
  assert.ok(revDetail.files.some(f => f.path.endsWith('app.js')), 'review.files contains app.js');
  assert.ok(revDetail.artifacts.some(f => f.path.endsWith('side.txt')), 'review.artifacts contains bash-created side.txt');

  const { evalJs, waitFor, consoleErrors } = await launchCdpPage(t, `http://127.0.0.1:${port}/?token=test-tok`);
  await waitFor(`typeof open === 'function' && window.StepChanges && document.querySelector('#view')`, 20000);
  await evalJs(`open('v2:' + ${JSON.stringify(conv1.id)})`);
  await waitFor(`window._v2ChatHandle && document.querySelector('.v2-chat-root [data-node-id="${a1.id}"]')`, 20000);

  // 1) Classic StepChanges .sc-strip hydrates over /api/conversation/changes with BOTH app.js AND bash-created side.txt!
  await waitFor(`document.querySelectorAll('[data-node-id="${a1.id}"] .sc-strip .sc-row:not(.sc-wait)').length >= 2`, 15000);
  const stripInfo = await evalJs(`(() => {
    const rows = [...document.querySelectorAll('[data-node-id="${a1.id}"] .sc-strip .sc-row')];
    return rows.map(r => ({ path: r.dataset.fileDiff, text: r.textContent.replace(/\\s+/g, ' ').trim() }));
  })()`);
  assert.ok(stripInfo.some(r => r.path.endsWith('/app.js') && r.text.includes('+3') && r.text.includes('−2')), `app.js row missing counts: ${JSON.stringify(stripInfo)}`);
  assert.ok(stripInfo.some(r => r.path.endsWith('/side.txt') && r.text.includes('+2')), `bash-created side.txt missing from StepChanges strip: ${JSON.stringify(stripInfo)}`);

  // Clicking a .sc-row opens Classic's inline .sc-card with real diff content!
  await evalJs(`document.querySelector('[data-node-id="${a1.id}"] .sc-strip .sc-row[data-file-diff$="/app.js"]').click()`);
  await waitFor(`document.querySelector('[data-node-id="${a1.id}"] .sc-card[data-ready="1"]')`, 10000);
  const cardText = await evalJs(`document.querySelector('[data-node-id="${a1.id}"] .sc-card[data-ready="1"]').textContent`);
  assert.ok(cardText.includes('const x = 10;'), 'inline StepChanges card shows real diff content');

  // 2) Open .v2-steps group and verify sticky header CSS fix + collapsible thinking + 1-line edit + tool args/resfold!
  await evalJs(`document.querySelector('[data-node-id="${a1.id}"] details.v2-steps > summary').click()`);
  await waitFor(`document.querySelector('[data-node-id="${a1.id}"] details.v2-steps')?.open`);

  const stepsCheck = await evalJs(`(() => {
    const det = document.querySelector('[data-node-id="${a1.id}"] details.v2-steps');
    const sum = det.querySelector(':scope > summary');
    const detCs = getComputedStyle(det);
    const sumCs = getComputedStyle(sum);
    const thinkDet = det.querySelector('details.v2-step-think');
    const thinkOpenInitially = thinkDet ? thinkDet.open : null;
    const thinkSnip = thinkDet ? (thinkDet.querySelector('.v2-step-think-snip')?.textContent || '') : '';
    const editLine = det.querySelector('.v2-tool-line');
    const editBtn = editLine ? editLine.querySelector('.msg-file-inline') : null;
    const readRow = [...det.querySelectorAll('details.v2-tool-row')].find(r => r.textContent.includes('read_file'));
    const grepRow = [...det.querySelectorAll('details.v2-tool-row')].find(r => r.textContent.includes('grep_search'));
    if (readRow) readRow.open = true;
    if (grepRow) grepRow.open = true;
    const readArgs = readRow ? (readRow.querySelector('.v2-tool-args-pre')?.textContent || '') : '';
    const readArgsHasPathBtn = Boolean(readRow && readRow.querySelector('.v2-tool-args-pre .v2-inline-path[data-transcript-path]'));
    const readResFold = readRow ? readRow.querySelector('details.v2-resfold') : null;
    const grepResFold = grepRow ? grepRow.querySelector('details.v2-resfold') : null;
    const grepHint = grepRow ? (grepRow.querySelector('.v2-tool-res-hint')?.textContent || '') : '';
    return {
      marginLeft: detCs.marginLeft,
      stickyPos: sumCs.position,
      stickyTop: sumCs.top,
      thinkOpenInitially,
      thinkSnip,
      hasEditLine: Boolean(editLine && editBtn && editBtn.dataset.fileDiff?.endsWith('/app.js')),
      readArgsHasStartLine: readArgs.includes('StartLine'),
      readArgsHasPathBtn,
      readResFoldOpen: readResFold ? readResFold.open : null,
      readResFoldSum: readResFold ? readResFold.querySelector('summary')?.textContent : '',
      grepResFoldOpen: grepResFold ? grepResFold.open : null,
      grepHint,
    };
  })()`);

  assert.equal(stepsCheck.marginLeft, '0px', 'app.html .toolgroup 14px left margin collision must be overridden');
  assert.equal(stepsCheck.stickyPos, 'sticky', 'open .v2-steps summary must be sticky');
  assert.equal(stepsCheck.stickyTop, '0px', 'open .v2-steps summary must stick at top: 0px (never negative)');
  assert.equal(stepsCheck.thinkOpenInitially, false, 'finished thinking in multi-step group starts cleanly collapsed');
  assert.ok(stepsCheck.thinkSnip.includes('read'), 'collapsed thinking shows readable snippet');
  assert.equal(stepsCheck.hasEditLine, true, 'embedded single-file finished edit renders Classic 1-line ✎ row');
  assert.equal(stepsCheck.readArgsHasStartLine, true, 'read_file displays structured arguments');
  assert.equal(stepsCheck.readArgsHasPathBtn, true, 'read_file arguments linkify file paths');
  assert.equal(stepsCheck.readResFoldOpen, false, '25-line read_file result starts neatly folded');
  assert.match(stepsCheck.readResFoldSum, /25 lines/);
  assert.equal(stepsCheck.grepResFoldOpen, true, '1-line grep_search result auto-opens');
  assert.ok(stepsCheck.grepHint.includes('app.js:3'), 'grep_search summary shows → first line hint');

  // 3) Clicking Classic 1-line .v2-tool-line opens single-step .sc-card directly under .v2-tool-line!
  await evalJs(`document.querySelector('[data-node-id="${a1.id}"] .v2-tool-line .msg-file-inline').click()`);
  await waitFor(`document.querySelector('[data-node-id="${a1.id}"] .v2-tool-line + .sc-card.sc-step-card[data-ready="1"]')`, 10000);

  // 4) Switching conversations resets folds cleanly so tool groups and diff cards start collapsed (no wall of text)
  await evalJs(`window._v2ChatHandle.openConversation(${JSON.stringify(conv2.id)})`);
  await waitFor(`window._v2ChatHandle.store.activeConvId === ${JSON.stringify(conv2.id)}`);
  await evalJs(`window._v2ChatHandle.openConversation(${JSON.stringify(conv1.id)})`);
  await waitFor(`document.querySelector('[data-node-id="${a1.id}"] details.v2-steps')`);
  const afterSwitchState = await evalJs(`(() => ({
    stepsOpen: Boolean(document.querySelector('[data-node-id="${a1.id}"] details.v2-steps')?.open),
    openCards: document.querySelectorAll('[data-node-id="${a1.id}"] .sc-card').length,
  }))()`);
  assert.equal(afterSwitchState.stepsOpen, false, 'switching conversations starts with .v2-steps collapsed');
  assert.equal(afterSwitchState.openCards, 0, 'switching conversations collapses open StepChanges inline diff cards');

  // 5) Auto-open running tool folds cleanly when done; errored step group stays collapsed with has-err pill; Glass Wall multi-harness streaming!
  const liveTest = await evalJs(`(() => {
    const s = window._v2ChatHandle.store;
    s.nodes.set('u_live', { id: 'u_live', parentId: ${JSON.stringify(a1.id)}, kind: 'user', status: 'completed', text: 'Live multi-harness test' });
    s.nodes.set('a_live', {
      id: 'a_live', parentId: 'u_live', kind: 'assistant', status: 'running', agentId: 'claude', modelLabel: 'Claude Opus',
      text: '',
      blocks: [
        { kind: 'tool', callId: 'c_bash', name: 'Bash', args: { command: 'npm test' }, output: 'running tests...', done: false, phase: 'running' },
        { kind: 'tool', callId: 'c_agy_prep', name: 'edit_file', rawArgs: '{"Path":"${appJs}","Target":"old","Replacement":"new"}', phase: 'args', done: false },
        { kind: 'tool', callId: 'c_patch', name: 'apply_patch', args: { changes: [{ path: '${appJs}', kind: 'update', diff: '@@ -1 +1 @@\\n-a\\n+b' }, { path: '${notesMd}', kind: 'update', diff: '@@ -1 +1 @@\\n-c\\n+d' }] }, done: true },
      ],
      updatedAt: new Date().toISOString(),
    });
    s.conversation.headNodeId = 'a_live';
    s.emit('timeline');

    // Open Glass Wall via live strip
    document.querySelector('[data-v2-ls-line]').click();
    const gw = document.querySelector('[data-v2-ls-full]');
    const gwOpen = Boolean(gw && !gw.hidden);
    const gwGroup = gw.querySelector('details.v2-ls-group');
    const hasClaudeBashShell = Boolean(gw.querySelector('.st-shell') && gw.querySelector('[data-ls-explain-call="c_bash"]'));
    const hasPreparingTitle = gw.textContent.includes('Being written…');
    const hasClickablePathBtn = Boolean(gw.querySelector('.st-path-btn[data-transcript-path]'));
    const gwHasStepChanges = Boolean(gw.querySelector('.sc-strip, .v2-ls-changes, .v2-ls-ch-row'));
    // Clicking group summary collapses ONLY the group, NOT the whole Glass Wall!
    gwGroup.querySelector('summary').click();
    const groupCollapsedGwStillOpen = !gwGroup.open && !gw.hidden;
    // Clicking × closes the Glass Wall cleanly!
    gw.querySelector('[data-v2-ls-close]').click();
    const gwClosedByX = gw.hidden;

    // Check inline running tool auto-opened while running
    const liveGroup = document.querySelector('[data-node-id="a_live"] details.v2-steps');
    const bashRowBefore = liveGroup.querySelector('[data-tool-call="c_bash"]');
    const runningAutoOpened = Boolean(bashRowBefore && bashRowBefore.open);

    // Finish tools (c_bash ok, c_agy_prep errored) -> both tools & step group stay cleanly collapsed (has-err pill signals the error without a wall of text)!
    s.nodes.set('a_live', {
      ...s.nodes.get('a_live'),
      status: 'completed',
      blocks: [
        { kind: 'tool', callId: 'c_bash', name: 'Bash', args: { command: 'npm test' }, output: 'All passed', done: true, phase: 'done' },
        { kind: 'tool', callId: 'c_agy_prep', name: 'edit_file', args: { Path: '${appJs}', Target: 'old', Replacement: 'new' }, output: 'Target not found', done: true, isError: true, phase: 'done' },
      ],
      updatedAt: new Date(Date.now() + 1000).toISOString(),
    });
    s.emit('timeline');
    const liveGroupAfter = document.querySelector('[data-node-id="a_live"] details.v2-steps');
    const bashRowAfter = liveGroupAfter.querySelector('[data-tool-call="c_bash"]');
    const errRowAfter = liveGroupAfter.querySelector('[data-tool-call="c_agy_prep"]');

    // Toggle binary E-Ink mode and verify zero crashes
    document.documentElement.dataset.themeMode = 'binary';

    return {
      gwOpen,
      hasClaudeBashShell,
      hasPreparingTitle,
      hasClickablePathBtn,
      gwHasStepChanges,
      groupCollapsedGwStillOpen,
      gwClosedByX,
      runningAutoOpened,
      bashAutoFoldedWhenDone: Boolean(bashRowAfter && !bashRowAfter.open),
      groupStaysCollapsedWithErrBadge: Boolean(liveGroupAfter && !liveGroupAfter.open && liveGroupAfter.classList.contains('has-err') && liveGroupAfter.querySelector(':scope > summary')?.textContent.includes('error')),
      errRowCollapsedWithOutputInside: Boolean(errRowAfter && !errRowAfter.open && errRowAfter.classList.contains('is-err') && errRowAfter.textContent.includes('Target not found')),
    };
  })()`);

  assert.equal(liveTest.gwOpen, true, 'Glass Wall opened');
  assert.equal(liveTest.hasClaudeBashShell, true, 'Claude uppercase Bash renders shell card with explain/copy in Glass Wall');
  assert.equal(liveTest.hasPreparingTitle, true, 'Tool arguments still being written show "Being written…" in the Glass Wall');
  assert.equal(liveTest.hasClickablePathBtn, true, 'StreamingTool title renders clickable .st-path-btn');
  assert.equal(liveTest.gwHasStepChanges, false, 'Glass Wall omits cumulative StepChanges file list (shown outside in timeline)');
  assert.equal(liveTest.groupCollapsedGwStillOpen, true, 'Clicking Glass Wall group summary folds ONLY that group');
  assert.equal(liveTest.gwClosedByX, true, 'Clicking × closes the Glass Wall');
  assert.equal(liveTest.runningAutoOpened, true, 'Running tool auto-opens inside step group');
  assert.equal(liveTest.bashAutoFoldedWhenDone, true, 'Auto-opened running tool folds cleanly once finished (no fold-state poisoning)');
  assert.equal(liveTest.groupStaysCollapsedWithErrBadge, true, 'Closed step group stays collapsed on error while showing has-err summary badge');
  assert.equal(liveTest.errRowCollapsedWithOutputInside, true, 'Failed edit tool stays collapsed with is-err marker and keeps error output accessible when expanded');
  assert.deepEqual(consoleErrors, [], `Unexpected browser runtime errors: ${consoleErrors.join('; ')}`);
});

test('Standalone V2 Chromium E2E: Myers diff strip and clickable file paths open directly in WorkspacePanel', { skip: skipBrowser, timeout: 60000 }, async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-standalone-ux-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const workDir = path.join(tmpDir, 'proj');
  await fsp.mkdir(workDir, { recursive: true });
  const targetFile = path.join(workDir, 'hello.js');
  await fsp.writeFile(targetFile, 'export function greet() {\n  return "hello v2";\n}\n');

  const nb = new MasterNotebook(path.join(tmpDir, 'nb.db'));
  t.after(() => nb.close());
  const hands = {
    async call(op, payload) {
      if (op === 'discover') {
        return [makeAdapterDescriptor({
          id: 'pi', name: 'Pi', maker: 'Pi', available: true,
          models: [{ id: 'test/m', label: 'Test', efforts: ['normal'] }],
          capabilities: { look: capabilitySupported(), ask: capabilitySupported(), full: capabilitySupported() },
        })];
      }
      if (op === 'filesRead') {
        const rel = String(Array.isArray(payload) ? payload[1] : ((payload && payload.path) || ''));
        const abs = path.resolve(workDir, rel);
        return { path: rel, content: await fsp.readFile(abs, 'utf8') };
      }
      if (op === 'filesList') return { root: workDir, entries: [{ name: 'hello.js', path: 'hello.js', type: 'file', size: 60 }] };
      if (op === 'projectsList') return [{ id: 'proj', name: 'proj', path: workDir, isGit: false, hasMemory: false, mtimeMs: Date.now() }];
      return null;
    },
    async startRun() { return { cancel: () => {} }; },
  };
  const coord = new AgentCoordinator({ notebook: nb, hands });
  const srv = createV2Server({ notebook: nb, coordinator: coord, hands });
  await new Promise(r => srv.server.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const sPort = srv.server.address().port;

  const conv = nb.createConversation({ title: 'Standalone click test', cwd: workDir });
  const u1 = nb.createNode({ conversationId: conv.id, kind: 'user', status: 'completed', text: 'Update hello.js', setHead: true });
  const a1 = nb.createNode({
    conversationId: conv.id,
    parentId: u1.id,
    kind: 'assistant',
    status: 'completed',
    agentId: 'pi',
    modelId: 'test/m',
    modelLabel: 'Test',
    text: 'Done.',
    blocks: [
      { kind: 'tool', callId: 't1', name: 'edit_file', args: { Path: targetFile, Target: 'return "hello v1";', Replacement: 'return "hello v2";' }, output: 'ok', done: true },
      { kind: 'text', text: 'Done.' },
    ],
    setHead: true,
  });

  const { evalJs, waitFor, consoleErrors } = await launchCdpPage(t, `http://127.0.0.1:${sPort}/`);
  await waitFor(`window.__chatteringV2 && window.__chatteringV2.store.wsState === 'live'`, 15000);
  await evalJs(`window.__chatteringV2.openConversation(${JSON.stringify(conv.id)})`);
  try {
    await waitFor(`document.querySelector('[data-node-id="${a1.id}"] .v2-sc-strip .v2-sc-row')`, 8000);
  } catch (e) {
    const dbg = await evalJs(`({ active: window.__chatteringV2?.store?.activeConvId, nodes: [...(window.__chatteringV2?.store?.nodes?.keys() || [])], html: document.querySelector('#timelineList')?.innerHTML?.slice(0, 600) })`);
    throw new Error(`${e.message} | dbg=${JSON.stringify(dbg)} | errs=${JSON.stringify(consoleErrors)}`);
  }

  // Open standalone diff strip and verify Myers diff + Open file button
  await evalJs(`document.querySelector('[data-node-id="${a1.id}"] .v2-sc-strip .v2-sc-row').click()`);
  await waitFor(`document.querySelector('[data-node-id="${a1.id}"] .v2-diff-l.is-add')`, 5000);

  // Click Open file button -> opens hello.js in WorkspacePanel editor!
  await evalJs(`document.querySelector('[data-node-id="${a1.id}"] .v2-sc-open-btn[data-transcript-path]').click()`);
  await waitFor(`document.querySelector('[data-file-textarea]') && document.querySelector('[data-file-textarea]').value.includes('hello v2')`, 10000);
  const editorVal = await evalJs(`document.querySelector('[data-file-textarea]').value`);
  assert.ok(editorVal.includes('export function greet()'), 'WorkspacePanel opened clicked file from standalone v2');
  assert.deepEqual(consoleErrors, [], `Unexpected browser runtime errors: ${consoleErrors.join('; ')}`);
});

test('Embedded app.html Chromium E2E: zero-jitter streaming, DOM identity, async-toggle immunity, sc-card migration, and scroll stability', { skip: skipBrowser, timeout: 90000 }, async t => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-jitter-e2e-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const workDir = path.join(tmpDir, 'proj');
  await fsp.mkdir(workDir, { recursive: true });
  const appJs = path.join(workDir, 'app.js');
  const extraJs = path.join(workDir, 'extra.js');
  await fsp.writeFile(appJs, 'export const v = 1;\n');
  await fsp.writeFile(extraJs, 'export const extra = 0;\n');

  const homeDir = path.join(tmpDir, 'home');
  const xdgData = path.join(tmpDir, 'xdg-data');
  const xdgConfig = path.join(tmpDir, 'xdg-config');
  const xdgCache = path.join(tmpDir, 'xdg-cache');
  const cpDir = path.join(tmpDir, 'checkpoints');
  for (const d of [homeDir, xdgData, xdgConfig, xdgCache, cpDir]) await fsp.mkdir(d, { recursive: true });

  const v2DbPath = path.join(xdgData, 'chattering', 'v2-notebook.db');
  await fsp.mkdir(path.dirname(v2DbPath), { recursive: true });
  const nb = new MasterNotebook(v2DbPath);
  const conv = nb.createConversation({ title: 'Zero-jitter live stream E2E', cwd: workDir });

  // Seed 4 tall completed turns so .timeline-scroll genuinely overflows (> 1200px)
  let prevId = null;
  for (let i = 1; i <= 4; i++) {
    const u = nb.createNode({
      conversationId: conv.id,
      parentId: prevId,
      kind: 'user',
      status: 'completed',
      text: `Earlier question #${i}: please explain section ${i} in detail.`,
      setHead: true,
    });
    const filler = Array.from({ length: 12 }, (_, k) => `Paragraph ${i}.${k + 1}: steady anchor content that must not jump while new tokens stream below.`).join('\n\n');
    const a = nb.createNode({
      conversationId: conv.id,
      parentId: u.id,
      kind: 'assistant',
      status: 'completed',
      agentId: 'pi',
      modelId: 'anthropic/claude-opus-5-5',
      modelLabel: 'Opus 5.5',
      text: filler,
      blocks: [{ kind: 'text', text: filler }],
      setHead: true,
    });
    prevId = a.id;
  }

  // Record real checkpoints for live_c1 (edits app.js) and live_c3 (edits extra.js)
  const cp = new CheckpointStore(cpDir, { owner: true });
  const convKey = 'v2:' + conv.id;
  await cp.capture(workDir, { session: convKey, run: 'run1', call: 'live_c1', tool: 'edit', phase: 'before' });
  await fsp.writeFile(appJs, 'export const v = 2;\nexport const stable = true;\n');
  await cp.capture(workDir, { session: convKey, run: 'run1', call: 'live_c1', tool: 'edit', phase: 'after' });

  await cp.capture(workDir, { session: convKey, run: 'run1', call: 'live_c3', tool: 'edit', phase: 'before' });
  await fsp.writeFile(extraJs, 'export const extra = 42;\n');
  await cp.capture(workDir, { session: convKey, run: 'run1', call: 'live_c3', tool: 'edit', phase: 'after' });
  cp.close();

  const uLive = nb.createNode({
    conversationId: conv.id,
    parentId: prevId,
    kind: 'user',
    status: 'completed',
    text: 'Refactor app.js and verify with tests.',
    setHead: true,
  });
  const aLive = nb.createNode({
    conversationId: conv.id,
    parentId: uLive.id,
    kind: 'assistant',
    status: 'running',
    agentId: 'pi',
    modelId: 'anthropic/claude-opus-5-5',
    modelLabel: 'Opus 5.5',
    text: 'Phase 1 complete, running verification.',
    blocks: [
      { kind: 'thinking', text: 'Phase 1 reasoning: inspect app.js carefully before changing anything.' },
      { kind: 'tool', callId: 'p1_read', name: 'read', args: { path: appJs }, output: 'line 1\nline 2\nline 3\nline 4\nline 5\nline 6\nline 7\nline 8\nline 9\nline 10', done: true },
      { kind: 'text', text: 'Phase 1 complete, running verification.' },
      { kind: 'tool', callId: 'live_c1', name: 'edit', args: { path: appJs, oldText: 'v = 1;', newText: 'v = 2;' }, output: 'edited', done: true },
      { kind: 'tool', callId: 'live_c2', name: 'bash', args: { command: 'npm test' }, output: 'running suite 1...\n', done: false },
    ],
    setHead: true,
  });
  nb.close();

  const port = await freePort();
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOME: homeDir,
      XDG_DATA_HOME: xdgData,
      XDG_CONFIG_HOME: xdgConfig,
      XDG_CACHE_HOME: xdgCache,
      PORT: String(port),
      CHATTERING_HOST: '127.0.0.1',
      CHATTERING_TLS_PORT: '0',
      CHATTERING_PREVIEW_PORT: '0',
      CHATTERING_PREVIEW_TLS_PORT: '0',
      CHATTERING_LAN: '0',
      CHATTERING_NO_SYNC: '1',
      CHATTERING_NO_WATCH: '1',
      CHATTERING_NO_FILE_HISTORY: '1',
      CHATTERING_NO_LEDGER: '1',
      CHATTERING_DISABLE_DELEGATION_CALLBACKS: '1',
      CHATTERING_CHECKPOINT_DIR: cpDir,
      CHATTERING_V2_DB: v2DbPath,
      CHATTERING_TOKEN: 'test-tok',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverErr = '';
  child.stderr.on('data', d => { serverErr += d.toString(); });
  t.after(() => { try { child.kill('SIGKILL'); } catch {} });

  await until(async () => {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`);
      return r.ok;
    } catch { return false; }
  }, 20000, 'server.js /health');
  const { evalJs, waitFor, consoleErrors } = await launchCdpPage(t, `http://127.0.0.1:${port}/?token=test-tok`);

  await waitFor(`typeof window.open === 'function' && window.StepChanges && document.querySelector('#view')`, 15000);
  await evalJs(`window.open(${JSON.stringify('v2:' + conv.id)})`);
  await waitFor(`document.querySelector('[data-node-id="${aLive.id}"] details.v2-steps')`, 15000);
  // Wait for sc:1 (.sc-strip for live_c1) to hydrate with app.js
  await waitFor(`document.querySelector('[data-node-id="${aLive.id}"] .sc-strip .sc-row[data-file-diff$="/app.js"]:not(.sc-wait)')`, 15000);

  // 1) Mark turn actively running (server startup reconciles DB-orphaned running nodes to incomplete),
  //    then open Phase 1 step group, its thinking block, its read tool, its ↳ result fold,
  //    open Phase 2 step group (to observe streaming bash row), AND open app.js .sc-card!
  await evalJs(`(() => {
    const h = window._v2ChatHandle;
    const s = h.store;
    const n = s.nodes.get(${JSON.stringify(aLive.id)});
    n.status = 'running';
    n.blocks[4].done = false;
    s.emit('timeline');
    const card = document.querySelector('[data-node-id="${aLive.id}"]');
    const groups = card.querySelectorAll(':scope > details.v2-steps');
    groups[0].querySelector(':scope > summary').click();
    groups[1].querySelector(':scope > summary').click();
    const think0 = groups[0].querySelector('details.v2-step-think');
    if (think0 && !think0.open) think0.querySelector(':scope > summary').click();
    const readTool = groups[0].querySelector('details.v2-tool-row');
    readTool.querySelector(':scope > summary').click();
    const resFold = readTool.querySelector('details.v2-resfold');
    if (resFold && !resFold.open) resFold.querySelector(':scope > summary').click();
    const scRow = card.querySelector('.sc-strip .sc-row[data-file-diff$="/app.js"]');
    scRow.click();
  })()`);
  await waitFor(`document.querySelector('[data-node-id="${aLive.id}"] .sc-card[data-ready="1"]')`, 10000);

  // Stash exact DOM references and fire 10 rapid streaming chunks + a new finished edit tool live_c3!
  const identityResult = await evalJs(`(async () => {
    const h = window._v2ChatHandle;
    const s = h.store;
    const n = s.nodes.get(${JSON.stringify(aLive.id)});
    const card = document.querySelector('[data-node-id="${aLive.id}"]');
    const groups = card.querySelectorAll(':scope > details.v2-steps');
    const steps0 = groups[0];
    const think0 = steps0.querySelector('details.v2-step-think');
    const read0 = steps0.querySelector('details.v2-tool-row');
    const res0 = read0.querySelector('details.v2-resfold');
    const bashRow = groups[1].querySelector('details.v2-tool-row.is-shell');
    const scStrip1 = card.querySelector('.sc-strip[data-seg-key="sc:1"]');
    const scCard1 = scStrip1.querySelector('.sc-card[data-ready="1"]');

    // Stream 8 rapid bash output chunks + prose chunks
    for (let k = 1; k <= 8; k++) {
      n.blocks[4].output += 'pass test #' + k + '\\n';
      n.updatedAt = Date.now() + k;
      s.emit('timeline');
    }
    // Finish bash AND add a new finished edit tool live_c3 (growing sc:1 calls from live_c1 -> live_c1,live_c2,live_c3)
    n.blocks[4].done = true;
    n.blocks.push({ kind: 'tool', callId: 'live_c3', name: 'edit', args: { path: ${JSON.stringify(extraJs)}, oldText: 'extra = 0;', newText: 'extra = 42;' }, output: 'ok', done: true });
    n.blocks.push({ kind: 'text', text: 'Streaming final summary line 1.\\n\\nLine 2.\\n\\nLine 3.' });
    n.text = 'Streaming final summary line 1.\\n\\nLine 2.\\n\\nLine 3.';
    n.updatedAt = Date.now() + 100;
    s.emit('timeline');

    // Wait for liveStrip hydration microtask + fetch of live_c1,live_c2,live_c3
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (scStrip1.querySelector('.sc-row[data-file-diff$="/extra.js"]:not(.sc-wait)')) break;
      await new Promise(r => setTimeout(r, 40));
    }

    const curGroups = card.querySelectorAll(':scope > details.v2-steps');
    const curScCard = scStrip1.querySelector('.sc-card[data-ready="1"]');
    return {
      sameSteps0: curGroups[0] === steps0,
      steps0Open: curGroups[0].open,
      sameThink0: curGroups[0].querySelector('details.v2-step-think') === think0,
      think0Open: Boolean(think0 && think0.open),
      sameRead0: curGroups[0].querySelector('details.v2-tool-row') === read0,
      read0Open: Boolean(read0 && read0.open),
      sameRes0: read0.querySelector('details.v2-resfold') === res0,
      res0Open: Boolean(res0 && res0.open),
      sameBashRow: curGroups[1].querySelector('details.v2-tool-row.is-shell') === bashRow,
      sameScStrip1: card.querySelector('.sc-strip[data-seg-key="sc:1"]') === scStrip1,
      sameScCard1: curScCard === scCard1,
      migratedCardId: curScCard ? curScCard.dataset.scCard : '',
      hasExtraFile: Boolean(scStrip1.querySelector('.sc-row[data-file-diff$="/extra.js"]')),
    };
  })()`);

  assert.equal(identityResult.sameSteps0, true, 'Finished Phase 1 step group kept EXACT DOM node across live streaming');
  assert.equal(identityResult.steps0Open, true, 'User-opened Phase 1 step group stayed OPEN');
  assert.equal(identityResult.sameThink0, true, 'Thinking block kept EXACT DOM node');
  assert.equal(identityResult.think0Open, true, 'User-opened thinking block stayed OPEN');
  assert.equal(identityResult.sameRead0, true, 'Read tool kept EXACT DOM node');
  assert.equal(identityResult.read0Open, true, 'User-opened read tool stayed OPEN');
  assert.equal(identityResult.sameRes0, true, '↳ result fold kept EXACT DOM node');
  assert.equal(identityResult.res0Open, true, 'User-opened ↳ result fold stayed OPEN');
  assert.equal(identityResult.sameBashRow, true, 'Streaming bash tool kept EXACT <details> DOM node across stdout chunks');
  assert.equal(identityResult.sameScStrip1, true, 'Growing .sc-strip updated in place via liveStrip');
  assert.equal(identityResult.sameScCard1, true, 'Open .sc-card migrated in place across growing calls list with ZERO flash or close');
  assert.ok(identityResult.migratedCardId.includes('live_c3'), `Open .sc-card ID migrated to include live_c3 (got ${identityResult.migratedCardId})`);
  assert.equal(identityResult.hasExtraFile, true, 'Newly edited extra.js appeared in the same live .sc-strip');

  // 2) Synchronous click race test + running edit kept open on finish:
  //    Add a running edit tool, click a closed <details> and IMMEDIATELY emit timeline in the SAME tick
  //    (before the HTML async `toggle` task can fire!).
  const raceResult = await evalJs(`(async () => {
    const h = window._v2ChatHandle;
    const s = h.store;
    const n = s.nodes.get(${JSON.stringify(aLive.id)});
    const card = document.querySelector('[data-node-id="${aLive.id}"]');
    const groups = card.querySelectorAll(':scope > details.v2-steps');

    // Close read0 first, wait a tick, then click read0 AND synchronously emit timeline!
    const read0 = groups[0].querySelector('details.v2-tool-row');
    read0.querySelector(':scope > summary').click();
    await new Promise(r => setTimeout(r, 30));
    const wasClosed = !read0.open;

    // Click to open AND immediately trigger a streaming render in the exact same JS turn!
    read0.querySelector(':scope > summary').click();
    n.blocks[n.blocks.length - 1].text += '\\n\\nSync chunk right after click!';
    n.text = n.blocks[n.blocks.length - 1].text;
    n.updatedAt = Date.now() + 200;
    s.emit('timeline');
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const stayedOpenAfterSyncRace = read0.open;

    // Now add a running edit tool, user explicitly clicks to keep it open (toggle closed then open),
    // then mark it done: true -> must remain <details class="v2-tool-row" open> instead of morphing!
    n.blocks.push({ kind: 'tool', callId: 'live_watch_edit', name: 'edit', args: { path: ${JSON.stringify(appJs)}, oldText: 'v = 2;', newText: 'v = 3;' }, output: '', done: false });
    n.updatedAt = Date.now() + 210;
    s.emit('timeline');
    const watchGroup = card.querySelectorAll(':scope > details.v2-steps')[2];
    watchGroup.querySelector(':scope > summary').click();
    const watchDet = watchGroup.querySelector('details.v2-tool-row[data-tool-call="live_watch_edit"]');
    // Toggle closed then open so user explicitly opened it
    watchDet.querySelector(':scope > summary').click();
    watchDet.querySelector(':scope > summary').click();
    n.blocks[n.blocks.length - 1].done = true;
    n.blocks[n.blocks.length - 1].output = 'ok';
    n.updatedAt = Date.now() + 220;
    s.emit('timeline');
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const watchAfter = watchGroup.querySelector('details.v2-tool-row[data-tool-call="live_watch_edit"]');
    return {
      wasClosed,
      stayedOpenAfterSyncRace,
      keptAsOpenDetailsWhenFinished: Boolean(watchAfter && watchAfter.open),
    };
  })()`);

  assert.equal(raceResult.wasClosed, true, 'Pre-check: read tool was closed before sync race test');
  assert.equal(raceResult.stayedOpenAfterSyncRace, true, 'Synchronous click immediately before streaming render stayed OPEN (async toggle race defeated)');
  assert.equal(raceResult.keptAsOpenDetailsWhenFinished, true, 'User-opened edit tool did NOT morph/collapse into 1-line .v2-tool-line when finished');

  // 3) Scroll stability: scroll up ONLY 45px (inside the old <90px trap!) + also 300px,
  //    then stream 10 paragraphs AND open the Glass Wall (growing dock height!).
  const scrollResult = await evalJs(`(async () => {
    const h = window._v2ChatHandle;
    const s = h.store;
    const n = s.nodes.get(${JSON.stringify(aLive.id)});
    const sc = document.querySelector('#view .timeline-scroll');

    // First ensure we start at the bottom
    sc.scrollTop = sc.scrollHeight;
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const maxBefore = sc.scrollHeight - sc.clientHeight;

    // Scroll up 45px (previously yanked back by <90px trap!)
    sc.dispatchEvent(new WheelEvent('wheel', { deltaY: -45, bubbles: true }));
    sc.scrollTop = Math.max(0, maxBefore - 45);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

    const topAt45 = sc.scrollTop;
    // Stream 6 paragraphs below
    n.blocks.push({ kind: 'text', text: 'Incoming streaming text 0.' });
    for (let k = 1; k <= 6; k++) {
      n.blocks[n.blocks.length - 1].text += '\\n\\nIncoming paragraph #' + k + ' with plenty of text to expand the page height significantly below the fold.';
      n.text = n.blocks[n.blocks.length - 1].text;
      n.updatedAt = Date.now() + 300 + k;
      s.emit('timeline');
      await new Promise(r => requestAnimationFrame(r));
    }
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const topAfter45 = sc.scrollTop;
    const gapAfter45 = sc.scrollHeight - sc.scrollTop - sc.clientHeight;

    // Now scroll up 350px to read an earlier turn, capture its exact top coordinate,
    // stream more + open the Glass Wall (dock ResizeObserver fires!).
    sc.dispatchEvent(new WheelEvent('wheel', { deltaY: -300, bubbles: true }));
    sc.scrollTop = Math.max(0, sc.scrollTop - 300);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));

    const anchorEl = document.querySelectorAll('.timeline-row')[2];
    const anchorTopBefore = anchorEl.getBoundingClientRect().top;
    const scrollBefore350 = sc.scrollTop;

    // Open Glass Wall while scrolled up (grows composer dock height by ~260px!)
    const lsLine = document.querySelector('[data-v2-ls-line]');
    if (lsLine) lsLine.click();
    for (let k = 1; k <= 5; k++) {
      n.blocks[n.blocks.length - 1].text += '\\n\\nMore streamed content #' + k + ' while reading earlier turn.';
      n.text = n.blocks[n.blocks.length - 1].text;
      n.updatedAt = Date.now() + 400 + k;
      s.emit('timeline');
      await new Promise(r => requestAnimationFrame(r));
    }
    await new Promise(r => setTimeout(r, 80));
    const anchorTopAfter = anchorEl.getBoundingClientRect().top;
    const scrollAfter350 = sc.scrollTop;

    // 4) Glass Wall fold stability & scroll-up pinning
    const gw = document.querySelector('[data-v2-ls-full]');
    const gwGroup = gw.querySelector('details.v2-ls-group');
    gwGroup.querySelector(':scope > summary').click();
    // Immediately force 5 sync ticks (simulating 1s waitTimer + incoming WS chunks before async toggle)
    for (let k = 1; k <= 5; k++) {
      n.blocks[n.blocks.length - 1].text += ' tick' + k;
      n.updatedAt = Date.now() + 500 + k;
      s.emit('timeline');
    }
    await new Promise(r => setTimeout(r, 60));
    const gwGroupStayedClosed = !gwGroup.open;

    // Re-open group and test Glass Wall scroll-up pinning
    gwGroup.querySelector(':scope > summary').click();
    const gwBlocks = gw.querySelector('[data-v2-ls-blocks]');
    // Ensure enough content to overflow Glass Wall
    n.blocks[4].output += Array.from({ length: 40 }, (_, i) => 'output line ' + i).join('\\n') + '\\n';
    n.updatedAt = Date.now() + 600;
    s.emit('timeline');
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const gwCanScroll = gwBlocks.scrollHeight > gwBlocks.clientHeight + 30;
    let gwStayedPinnedUp = true;
    let gwChipShown = false;
    if (gwCanScroll) {
      gwBlocks.dispatchEvent(new WheelEvent('wheel', { deltaY: -80, bubbles: true }));
      gwBlocks.scrollTop = Math.max(0, gwBlocks.scrollHeight - gwBlocks.clientHeight - 80);
      await new Promise(r => requestAnimationFrame(r));
      const gwTopBefore = gwBlocks.scrollTop;
      n.blocks[n.blocks.length - 1].text += '\\n\\nExtra Glass Wall line after scrolling up!';
      n.updatedAt = Date.now() + 610;
      s.emit('timeline');
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      gwStayedPinnedUp = Math.abs(gwBlocks.scrollTop - gwTopBefore) < 5;
      gwChipShown = !gw.querySelector('[data-v2-ls-chip]').hidden;
    }

    return {
      maxBefore,
      topAt45,
      topAfter45,
      gapAfter45,
      anchorDriftPx: Math.abs(anchorTopAfter - anchorTopBefore),
      scrollDrift350: Math.abs(scrollAfter350 - scrollBefore350),
      gwGroupStayedClosed,
      gwCanScroll,
      gwStayedPinnedUp,
      gwChipShown,
    };
  })()`);

  assert.ok(scrollResult.maxBefore > 200, `Conversation overflowed as expected (maxBefore=${scrollResult.maxBefore})`);
  assert.ok(scrollResult.gapAfter45 > 80, `Scrolling up 45px disengaged auto-follow instead of yanking to bottom (gap=${scrollResult.gapAfter45})`);
  assert.ok(Math.abs(scrollResult.topAfter45 - scrollResult.topAt45) <= 2, `Scroll position stayed pinned at -45px (${scrollResult.topAt45} -> ${scrollResult.topAfter45})`);
  assert.ok(scrollResult.anchorDriftPx <= 2, `Reading anchor stayed steady within 2px during streaming + Glass Wall open (drift=${scrollResult.anchorDriftPx}px)`);
  assert.ok(scrollResult.scrollDrift350 <= 2, `ScrollTop stayed steady when reading earlier turn (drift=${scrollResult.scrollDrift350}px)`);
  assert.equal(scrollResult.gwGroupStayedClosed, true, 'Glass Wall folded group stayed closed across rapid streaming ticks');
  assert.equal(scrollResult.gwCanScroll, true, 'Glass Wall overflowed to test scroll-up pinning');
  assert.equal(scrollResult.gwStayedPinnedUp, true, 'Scrolling up inside Glass Wall stayed pinned during new chunks');
  assert.equal(scrollResult.gwChipShown, true, 'Glass Wall shows ⤓ live jump chip when scrolled up');
  assert.deepEqual(consoleErrors, [], `Unexpected browser runtime errors: ${consoleErrors.join('; ')} | stderr=${serverErr}`);
});
