'use strict';
// End-to-end Chromium browser test against the real server and real rat
// (Python + R):
// 1. Run single line, selected area (indented), and semantic region without
//    overwriting the cell's saved ```output block; Keep in doc promotes it.
// 2. Hover a variable inside a code cell → rich preview card with Explore ↗.
// 3. Alt+Click (and plain click in Inspect-Click mode) on variables & dotted
//    expressions opens the Variable Explorer directly to that symbol.
// 4. Interactive lazy tree drill-down, breadcrumbs, and DataFrame table
//    viewer (sort, filter, Columns schema tab, cell detail, Full-View modal).
const { registerConsole, consoleFetch: fetch } = require('./helpers/console-fetch.js');
const TEST_TOKEN = 'test-install-token';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn, spawnSync } = require('node:child_process');
const { chromiumBinary, chromiumAvailable } = require('./helpers/chromium.js');

const ratHelp = args => String(spawnSync('rat', [...args, '--help'], { encoding: 'utf8' }).stdout || '');
const haveRat = !spawnSync('rat', ['version']).error && /--doc\b/.test(ratHelp(['run']));
const haveR = haveRat && spawnSync('Rscript', ['-e', 'library(jsonlite)'], { stdio: 'ignore' }).status === 0;
const SHOT_DIR = process.env.CHATTERING_SHOT_DIR || '';

test('partial execution (line/selection/region) and click-to-explore variable viewer end to end', { timeout: 150000, skip: !haveRat && 'rat is not installed' }, async t => {
  if (!chromiumAvailable()) return t.skip('chromium is not installed');
  const root = path.join(__dirname, '..');
  const home = fs.mkdtempSync(path.join(os.homedir(), '.notebook-exp-test-'));
  let server, browser, ws;
  const stop = async child => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
    try { await exited; } finally { clearTimeout(timer); }
  };
  const isolated = {
    ...require('./helpers/home-env.js').homeEnv(home),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'),
  };
  t.after(async () => {
    ws?.close();
    spawnSync('rat', ['stop', '--all'], { env: { ...process.env, ...isolated }, stdio: 'ignore' });
    await require('./helpers/cleanup.js').stopAndRemove(browser, null);
    await stop(server);
    await require('./helpers/cleanup.js').stopAndRemove(null, home);
  });

  const agent = path.join(home, '.pi/agent');
  const sessionDir = path.join(agent, 'sessions/fixture');
  const work = path.join(home, 'work');
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.mkdirSync(work, { recursive: true });
  const notebook = path.join(work, 'explore.md');
  const nbContent = [
    '# Exploration Notebook',
    '',
    '```python',
    'class ModelCfg:',
    '    def __init__(self):',
    '        self.lr = 0.0025',
    '        self.heads = [4, 8, 16]',
    '',
    'cfg = {"model": ModelCfg(), "tags": ["fast", "local"], "epochs": 12}',
    '',
    'def summarize(items):',
    '    total = sum(items)',
    '    print("SUM:", total)',
    '    return total',
    '',
    'vals = [10, 20, 30]',
    'print("DONE:", cfg["epochs"])',
    '```',
    '',
    '```output',
    'original persisted output',
    '```',
    ...(haveR ? [
      '',
      '```r',
      'sales <- data.frame(',
      '  region = c("East", "West", "North", "South", "East"),',
      '  revenue = c(120, 840, 310, 450, 290),',
      '  units = c(4L, 19L, 7L, 11L, 6L),',
      '  stringsAsFactors = FALSE',
      ')',
      'top_region <- sales$region[which.max(sales$revenue)]',
      'cat("TOP:", top_region, "\\n")',
      '```',
    ] : []),
    '',
  ].join('\n');
  fs.writeFileSync(notebook, nbContent);

  for (const args of [['init'], ['add', '.'], ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'Initial']]) {
    const r = spawnSync('git', args, { cwd: work });
    assert.equal(r.status, 0, String(r.stderr));
  }
  const msg = (id, parentId, role, text) => ({ type: 'message', id, parentId, timestamp: '2026-09-01T12:00:00Z', message: { role, content: [{ type: 'text', text }], model: 'fixture' } });
  fs.writeFileSync(path.join(sessionDir, 'chat.jsonl'), [{ type: 'session', version: 3, id: 'fixture', cwd: work }, msg('p', null, 'user', 'Hello'), msg('a', 'p', 'assistant', 'Hi.')].map(JSON.stringify).join('\n') + '\n');

  const socket = net.createServer(); await new Promise(r => socket.listen(0, '127.0.0.1', r));
  const port = socket.address().port; await new Promise(r => socket.close(r));
  registerConsole(port, TEST_TOKEN);
  let serverLog = '';
  require('./helpers/first-run.js').answerFirstRun(home);
  server = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: {
      ...process.env, ...isolated,
      PORT: String(port), CHATTERING_TOKEN: TEST_TOKEN, CHATTERING_TLS_PORT: '0',
      CHATTERING_HOST: '127.0.0.1', CHATTERING_NO_WATCH: '0',
      CHATTERING_CACHE_DIR: path.join(home, 'cache'),
      CHATTERING_CHECKPOINT_DIR: path.join(home, 'checkpoints'),
      CHATTERING_DELEGATION_ROOT: path.join(home, 'delegations'),
      PI_CODING_AGENT_DIR: agent, PI_AGENT_DIR: agent,
      RAT_NOTEBOOK_REQUIREMENTS: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', b => serverLog += b);
  server.stderr.on('data', b => serverLog += b);
  const base = 'http://127.0.0.1:' + port;
  const key = 'pi:fixture/chat.jsonl';
  let indexed = false;
  for (let i = 0; i < 200; i++) {
    try { const rows = await (await fetch(base + '/api/sessions')).json(); if (rows.some(s => s.key === key)) { indexed = true; break; } } catch {}
    if (server.exitCode != null) break;
    await new Promise(r => setTimeout(r, 100));
  }
  assert.ok(indexed, serverLog);

  browser = spawn(chromiumBinary(), [...require('./helpers/chromium.js').CHROMIUM_TEST_FLAGS, '--no-sandbox', '--disable-gpu', '--disable-background-networking', '--disable-sync', '--no-first-run', '--user-data-dir=' + path.join(home, 'browser'), '--remote-debugging-port=0', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const endpoint = await new Promise((resolve, reject) => {
    let log = ''; const timer = setTimeout(() => reject(Error(log)), 10000);
    browser.stderr.on('data', b => { log += b; const m = log.match(/DevTools listening on (ws:\/\/[^\s]+)/); if (m) { clearTimeout(timer); resolve(m[1]); } });
    browser.on('error', reject);
  });
  ws = new WebSocket(endpoint); await new Promise(r => ws.onopen = r);
  let id = 0; const pending = new Map(), exceptions = [];
  ws.onmessage = event => {
    const m = JSON.parse(event.data);
    if (m.method === 'Runtime.exceptionThrown') exceptions.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    if (pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  };
  const send = (method, params = {}, sessionId) => new Promise(r => { pending.set(++id, r); ws.send(JSON.stringify({ id, method, params, sessionId })); });
  const target = await send('Target.createTarget', { url: 'about:blank' });
  const sid = (await send('Target.attachToTarget', { targetId: target.result.targetId, flatten: true })).result.sessionId;
  const evaluate = async expression => {
    const out = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sid);
    assert.ok(!out.result?.exceptionDetails, JSON.stringify(out.result));
    return out.result?.result?.value;
  };
  const until = async (expr, what) => {
    for (let i = 0; i < 400; i++) {
      if (await evaluate(`(()=>{try{return !!(${expr})}catch{return false}})()`)) return;
      await new Promise(r => setTimeout(r, 50));
    }
    assert.fail(what + '\n' + exceptions.join('\n'));
  };
  const shot = async name => {
    if (!SHOT_DIR) return;
    fs.mkdirSync(SHOT_DIR, { recursive: true });
    const r = await send('Page.captureScreenshot', { format: 'png' }, sid);
    fs.writeFileSync(path.join(SHOT_DIR, name), Buffer.from(r.result.data, 'base64'));
  };

  await send('Runtime.enable', {}, sid);
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 960, deviceScaleFactor: 1, mobile: false }, sid);
  await send('Network.setCookie', { name: 'chattering', value: TEST_TOKEN, url: base }, sid);
  await send('Page.navigate', { url: base + '/#' + encodeURIComponent(key) }, sid);
  await until(`typeof NotebookExplorer !== 'undefined' && typeof openLiveFile === 'function' && (viewKind === 'conversation' || viewKind === 'v2')`, 'app did not load');

  await evaluate(`openLiveFile(${JSON.stringify(notebook)}, { project: 'work' })`);
  await until(`!!(docState && docState.editor && docState.path === ${JSON.stringify(notebook)} && typeof docState.editor.cellTarget === 'function')`, 'notebook with mrmd-document 0.27.0 did not open');

  // 1. Run semantic region: `class ModelCfg:` (multi-line class definition).
  await evaluate(`(() => {
    const idx = docState.editor.getContent().indexOf('self.lr = 0.0025');
    docState.editor.view.dispatch({ selection: { anchor: idx + 2 } });
    const reg = docState.editor.cellTarget('region');
    window.reg1 = reg;
    runDocSnippet(reg, { advance: true }).then(r => { window.r1 = r; });
  })(); 0`);
  await until(`window.r1 && !docState.running`, 'semantic region run 1 did not finish');
  assert.equal(await evaluate(`window.r1.ok`), true);
  assert.ok((await evaluate(`window.reg1.code`)).startsWith('class ModelCfg:'), 'class ModelCfg resolved as semantic region');
  // Saved output was NOT clobbered by the partial run!
  assert.ok((await evaluate(`docState.editor.getContent()`)).includes('original persisted output'), 'saved cell output preserved after partial run');
  // Cursor advanced to the next semantic region (`cfg = ...`)!
  assert.match(await evaluate(`docState.editor.selection().lineText`), /^cfg = /);

  // 2. Run the line we advanced to (`cfg = ...`) via line target, then run `vals = [10, 20, 30]`.
  await evaluate(`runDocSnippet(docState.editor.cellTarget('line'), { advance: false }).then(r => { window.r2 = r; }); 0`);
  await until(`window.r2 && !docState.running`, 'cfg line run did not finish');
  assert.equal(await evaluate(`window.r2.ok`), true);

  await evaluate(`(() => {
    const idx = docState.editor.getContent().indexOf('vals = [10, 20, 30]');
    docState.editor.view.dispatch({ selection: { anchor: idx + 1 } });
    runDocSnippet(docState.editor.cellTarget('line'), { advance: true }).then(r => { window.r3 = r; });
  })(); 0`);
  await until(`window.r3 && !docState.running`, 'vals line run did not finish');
  assert.equal(await evaluate(`window.r3.ok`), true);

  // 3. Run selected area: select `print("DONE:", cfg["epochs"])` and run via selection target → ephemeral output panel appears with `Keep in doc` while saved output stays intact.
  await evaluate(`(() => {
    const text = docState.editor.getContent();
    const from = text.indexOf('print("DONE:"');
    const to = text.indexOf('\\n\\x60\\x60\\x60', from);
    docState.editor.view.dispatch({ selection: { anchor: from, head: to } });
    runDocSnippet(docState.editor.cellTarget('selection'), { advance: false }).then(r => { window.r4 = r; });
  })(); 0`);
  await until(`window.r4 && !docState.running && document.querySelector('.mrmd-cell-run-output')?.textContent.includes('DONE: 12')`, 'selection run ephemeral output did not appear');
  assert.ok((await evaluate(`docState.editor.getContent()`)).includes('original persisted output'), 'saved output still untouched by ephemeral selection run');
  assert.match(await evaluate(`document.querySelector('.mrmd-cell-run-footer')?.textContent || ''`), /not saved to document/);
  await shot('01-partial-run-ephemeral.png');

  // 4. Alt+Click on `cfg` inside the Python cell → opens Variable Explorer directly to `cfg`!
  const cfgCoords = await evaluate(`(() => {
    const idx = docState.editor.getContent().indexOf('cfg["epochs"]') + 1;
    const c = docState.editor.view.coordsAtPos(idx);
    const x = (c.left + c.right) / 2, y = (c.top + c.bottom) / 2;
    const el = document.elementFromPoint(x, y);
    return { idx, x, y, el: el && el.outerHTML.slice(0, 80), pe: el && getComputedStyle(el).pointerEvents, ver: window.mrmdDocument?.version };
  })()`);
  // Dispatch real mouse event with Alt modifier (modifiers: 1 = Alt in CDP).
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: cfgCoords.x, y: cfgCoords.y, modifiers: 1 }, sid);
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: cfgCoords.x, y: cfgCoords.y, button: 'left', clickCount: 1, modifiers: 1 }, sid);
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cfgCoords.x, y: cfgCoords.y, button: 'left', clickCount: 1, modifiers: 1 }, sid);
  await until(`document.querySelector('.nv-crumbs')?.textContent.includes('cfg') && document.querySelector('.nv-tree-key')?.textContent`, 'Alt+Click on cfg did not open Variable Explorer tree');
  await shot('02-variable-explorer-tree.png');

  // 5. Lazy tree drill-down: click twisty on `model` inside `cfg` → expands inline showing `lr` and `heads`!
  await evaluate(`[...document.querySelectorAll('.nv-tree-row')].find(r => r.textContent.includes('model'))?.querySelector('.nv-tree-twisty')?.click(); 0`);
  await until(`document.querySelector('.nv-tree-children')?.textContent.includes('0.0025')`, 'lazy tree expand did not load ModelCfg attributes');
  // Click on `heads` to push breadcrumb `All › cfg › ['model'] › .heads`!
  await evaluate(`[...document.querySelectorAll('.nv-tree-children .nv-tree-main')].find(b => b.textContent.includes('heads'))?.click(); 0`);
  await until(`document.querySelector('.nv-crumbs')?.textContent.includes('.heads') && document.querySelector('.nv-tree')?.textContent.includes('16')`, 'drilling into cfg["model"].heads failed');

  // 6. Test R DataFrame table viewer (sort, filter, Columns tab, Full-View modal) if R is available.
  if (haveR) {
    await evaluate(`(() => {
      const idx = docState.editor.getContent().indexOf('revenue = c(120');
      docState.editor.view.dispatch({ selection: { anchor: idx + 2 } });
      const reg = docState.editor.cellTarget('region');
      window.rReg = reg;
      runDocSnippet(reg, { advance: false }).then(r => { window.rRun = r; });
    })(); 0`);
    await until(`window.rRun && !docState.running`, 'R semantic region run did not finish');
    assert.equal(await evaluate(`window.rRun.ok`), true);

    // Enable plain click-to-inspect mode (`⌖`) and plain-click on `sales` in the R cell!
    await evaluate(`NotebookExplorer.setInspectClickMode(docState, true); 0`);
    const salesCoords = await evaluate(`(() => {
      const idx = docState.editor.getContent().indexOf('sales$region') + 2;
      const c = docState.editor.view.coordsAtPos(idx);
      return c ? { x: (c.left + c.right) / 2, y: (c.top + c.bottom) / 2 } : null;
    })()`);
    assert.ok(salesCoords, 'could not locate sales symbol on screen');
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: salesCoords.x, y: salesCoords.y, button: 'left', clickCount: 1 }, sid);
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: salesCoords.x, y: salesCoords.y, button: 'left', clickCount: 1 }, sid);
    await until(`document.querySelector('.nv-table tbody tr td')?.textContent === 'East'`, 'plain click in inspect mode did not open R DataFrame table viewer');

    // Drag the Variables side panel handle left by 260px to make it wider beside the notebook, verify it persists across close/reopen, and double-click resets it.
    const grip = await evaluate(`(() => {
      const el = document.querySelector('.doc-vars-resize');
      const r = el && el.getBoundingClientRect();
      const w = document.querySelector('.doc-vars')?.getBoundingClientRect().width || 0;
      return r ? { x: (r.left + r.right) / 2, y: (r.top + r.bottom) / 2, w } : null;
    })()`);
    assert.ok(grip, 'side panel resize handle missing');
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: grip.x, y: grip.y }, sid);
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: grip.x, y: grip.y, button: 'left', clickCount: 1 }, sid);
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: grip.x - 260, y: grip.y, buttons: 1 }, sid);
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: grip.x - 260, y: grip.y, button: 'left', clickCount: 1 }, sid);
    const wideW = await evaluate(`Math.round(document.querySelector('.doc-vars').getBoundingClientRect().width)`);
    assert.ok(wideW >= grip.w + 220, `expected resized panel >= ${grip.w + 220}, got ${wideW}`);
    assert.equal(Number(await evaluate(`localStorage.getItem('chattering.docVarsWidth')`)), wideW);
    await shot('05-resized-side-panel.png');
    // Close and reopen: custom width is preserved.
    await evaluate(`NotebookExplorer.toggleDrawer(docState, false); NotebookExplorer.toggleDrawer(docState, true); 0`);
    const reopenedW = await evaluate(`Math.round(document.querySelector('.doc-vars').getBoundingClientRect().width)`);
    assert.equal(reopenedW, wideW, 'custom panel width did not persist across reopen');
    // Double-click the handle: resets to default width (380px).
    await evaluate(`document.querySelector('.doc-vars-resize').dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true })); 0`);
    assert.equal(await evaluate(`localStorage.getItem('chattering.docVarsWidth')`), null, 'double-click did not clear saved width');
    const resetW = await evaluate(`Math.round(document.querySelector('.doc-vars').getBoundingClientRect().width)`);
    assert.equal(resetW, 380, 'double-click did not reset width to default 380px');

    // Open Full-Size modal (`⤢ Full table`), sort by `revenue` descending, verify West (840) is first row!
    await evaluate(`document.querySelector('[data-nv-open-full]')?.click(); 0`);
    await until(`!!document.querySelector('.nv-modal .nv-table')`, 'full variable viewer modal did not open');
    // Click revenue header twice (asc -> desc)
    await evaluate(`document.querySelector('.nv-modal [data-nv-sort="revenue"]')?.click(); 0`);
    await until(`document.querySelector('.nv-modal .nv-table tbody tr td')?.textContent === 'East' && document.querySelector('.nv-modal [data-nv-sort="revenue"] .nv-th-arrow')?.textContent === '▲'`, 'sort asc did not update');
    await evaluate(`document.querySelector('.nv-modal [data-nv-sort="revenue"]')?.click(); 0`);
    await until(`document.querySelector('.nv-modal .nv-table tbody tr td')?.textContent === 'West'`, 'sort desc did not place West first');
    await shot('03-dataframe-full-modal.png');

    // Filter rows inside the modal (`North` -> 1 of 5 rows), then clear filter.
    await evaluate(`(() => {
      const inp = document.querySelector('.nv-modal .nv-table-filter');
      inp.value = 'North';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
    })(); 0`);
    await until(`document.querySelector('.nv-modal .nv-table-stat')?.textContent.includes('of 1 (from 5)') && document.querySelector('.nv-modal .nv-table tbody tr td')?.textContent === 'North'`, 'row filter in modal did not narrow to North');
    await evaluate(`(() => {
      const inp = document.querySelector('.nv-modal .nv-table-filter');
      inp.value = '';
      inp.dispatchEvent(new Event('input', { bubbles: true }));
    })(); 0`);
    await until(`document.querySelector('.nv-modal .nv-table-stat')?.textContent.includes('of 5 rows')`, 'clearing row filter did not restore all 5 rows');

    // Switch to Columns schema tab and verify summary stats (`min`, `mean`, `max`).
    await evaluate(`document.querySelector('.nv-modal [data-nv-tab="columns"]')?.click(); 0`);
    await until(`document.querySelector('.nv-modal .nv-table')?.textContent.includes('840')`, 'Columns schema tab did not render stats');
    await shot('04-dataframe-columns-tab.png');

    // Press Escape to close the Full-View modal cleanly.
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, sid);
    await until(`!document.querySelector('.nv-modal-backdrop')`, 'Escape did not close the full viewer modal');

    // Test real keyboard shortcuts: Alt+Enter runs semantic region (`top_region <- ...`) and advances to `cat(...)`, then Ctrl+Shift+Enter runs that line!
    await evaluate(`(() => {
      const idx = docState.editor.getContent().indexOf('top_region <-') + 2;
      docState.editor.focus();
      docState.editor.view.dispatch({ selection: { anchor: idx } });
    })(); 0`);
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 1 }, sid); // Alt+Enter
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 1 }, sid);
    await until(`!docState.running && docState.editor.selection().lineText.startsWith('cat("TOP:"')`, 'Alt+Enter did not run top_region and advance to cat()');
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 2 | 8 }, sid); // Ctrl+Shift+Enter
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 2 | 8 }, sid);
    await until(`!docState.running && [...document.querySelectorAll('.mrmd-cell-run-output')].some(el => el.textContent.includes('TOP: West'))`, 'Ctrl+Shift+Enter did not run cat() line and display TOP: West');
  }

  // 7. Hover preview card in code cell: trigger language service hover on `cfg`.
  const hoverHtml = await evaluate(`(async () => {
    const pos = docState.editor.getContent().indexOf('cfg["epochs"]') + 1;
    const res = await docCompletionService(docState).hover({ text: docState.editor.getContent(), pos, signal: new AbortController().signal });
    return res && res.dom ? res.dom.outerHTML : null;
  })()`);
  assert.ok(hoverHtml && hoverHtml.includes('nv-hover') && hoverHtml.includes('Explore'), 'hover tooltip did not render rich preview card: ' + hoverHtml);

  // 8. Promote the Python cell's ephemeral partial output into the document via `Keep in doc`.
  await evaluate(`document.querySelector('.mrmd-cell-run-action')?.click(); 0`);
  await until(`docState.editor.getContent().includes('DONE: 12')`, 'Keep in doc did not persist ephemeral output into the notebook');

  assert.deepEqual(exceptions, []);
});
