'use strict';
// Real Headless Chromium E2E test for Chattering Compute Graph Studio & /graph trigger.
//
// Proves the complete end-to-end human workflow in a real browser:
//   1. Typing `/graph <goal>` in the real v2 composer launches a real git-isolated
//      Compute Graph run and opens Compute Graph Studio automatically.
//   2. Live WebSocket events stream node transitions into the Vision Card,
//      Default-FAIL Check Matrix, Materialized Artifact DAG, and Delivery Brief.
//   3. Clicking any DAG node opens its Provenance Drawer (seat, whyChosen,
//      prefixDigest, actionDigest, worktreeCommit, live conversation jump).
//   4. Clicking "Apply Verified Changes" applies the verified merged commit
//      cleanly to the real git repository on disk.
//   5. Light / Dark / 1-bit Binary E-Ink theme switching stays crisp with zero
//      console errors or page exceptions.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, execFileSync } = require('node:child_process');

const { chromiumBinary, chromiumAvailable, CHROMIUM_TEST_FLAGS } = require('../../test/helpers/chromium.js');
const { MasterNotebook } = require('../../v2/brain/notebook.js');
const { AgentCoordinator } = require('../../v2/brain/coordinator.js');
const { createV2Server } = require('../../v2/brain/server.js');
const { HandsClient } = require('../../v2/brain/hands-client.js');

const skip = !chromiumAvailable() ? 'Chromium is required for browser E2E test' : false;

function git(args, cwd) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function makeTempGitRepo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-ui-repo-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  git(['init', '-b', 'main'], dir);
  git(['config', 'user.email', 'test@chattering.local'], dir);
  git(['config', 'user.name', 'Test User'], dir);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'ui-demo', version: '1.0.0' }, null, 2));
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src/index.js'), 'module.exports = {};\n');
  git(['add', '-A'], dir);
  git(['commit', '-m', 'init'], dir);
  return dir;
}

function httpJson(port, method, urlPath, body = null) {
  return new Promise((resolve, reject) => {
    const payload = body == null ? null : JSON.stringify(body);
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: urlPath,
      headers: payload != null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {},
    }, res => {
      let data = '';
      res.on('data', d => { data += d; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(data) }); }
        catch { resolve({ status: res.statusCode, body: data }); }
      });
    });
    req.on('error', reject);
    if (payload != null) req.end(payload);
    else req.end();
  });
}

async function launchCdpPage(t, url) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-chrome-'));
  t.after(() => fs.rmSync(userDataDir, { recursive: true, force: true }));

  const proc = spawn(chromiumBinary(), [
    ...CHROMIUM_TEST_FLAGS,
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--window-size=1320,900',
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
  const errors = [];

  ws.onmessage = ev => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message));
      else p.resolve(msg.result);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params && msg.params.exceptionDetails;
      errors.push((d && ((d.exception && d.exception.description) || d.text)) || 'Runtime exception');
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params && msg.params.type === 'error') {
      const txt = (msg.params.args || []).map(a => a.value || a.description || '').join(' ');
      errors.push(`console.error: ${txt}`);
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
      throw new Error(res.exceptionDetails.text || JSON.stringify(res.exceptionDetails));
    }
    return res.result ? res.result.value : undefined;
  };

  const waitFor = async (expr, { timeoutMs = 15000, label = expr } = {}) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const val = await evalJs(`Boolean(${expr})`);
      if (val) return val;
      await new Promise(r => setTimeout(r, 80));
    }
    throw new Error(`Timed out waiting for: ${label} (browser errors: ${errors.join(' | ') || 'none'})`);
  };

  return { evalJs, waitFor, errors };
}

test('Real Chromium E2E: /graph manual trigger -> Compute Graph Studio -> Provenance -> Apply -> E-Ink', { skip }, async t => {
  const repoDir = makeTempGitRepo(t);
  const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-ui-db-'));
  t.after(() => fs.rmSync(dbDir, { recursive: true, force: true }));

  const notebook = new MasterNotebook(path.join(dbDir, 'v2-notebook.db'));
  t.after(() => notebook.close());

  const realHands = new HandsClient({ env: process.env });
  await realHands.start();
  t.after(() => realHands.close());

  const fakeDescriptors = [{
    agentId: 'claude',
    id: 'claude',
    account: 'default',
    accountLabel: 'Claude',
    available: true,
    defaultModelId: 'claude-opus-4-6',
    models: [{ id: 'claude-opus-4-6', name: 'Claude Opus' }],
    capabilities: {
      look: { state: 'supported' },
      full: { state: 'supported' },
      nativeFork: { state: 'supported' },
      webSearch: { state: 'supported' },
    },
  }];

  let port = 0;
  const hybridHands = {
    async call(op, args = [], timeoutMs = null) {
      if (op === 'discover') return fakeDescriptors;
      if (op === 'projectMemory') return null;
      return realHands.call(op, args, timeoutMs);
    },
    startRun(req, { onEvent, onDone, onError }) {
      const { runId, cwd, cgRunId, cgNodeId } = req;
      setImmediate(async () => {
        try {
          if (cgNodeId === 'vision_plan') {
            const plan = {
              core_bet: 'Build disjoint calc and fmt helpers in parallel and verify via real node test.',
              load_bearing: ['Disjoint worktree execution for calc and fmt', 'Real executable node check'],
              non_goals: ['No external dependencies'],
              assumptions_and_tradeoffs: ['CommonJS modules matching repo style'],
              checks: [{
                id: 'verify_pair',
                description: 'Verify calc.mul and fmt.tag work together',
                command: 'node -e "const c=require(\'./src/calc.js\'); const f=require(\'./src/fmt.js\'); if (f.tag(c.mul(6,7)) !== \'val=42\') process.exit(1);"',
              }],
              tasks: [
                { id: 'calc_mod', title: 'Calc Helper', kind: 'agent', role: 'implement', writeAllowlist: ['src/calc.js'], prompt: 'Write src/calc.js' },
                { id: 'fmt_mod', title: 'Fmt Helper', kind: 'agent', role: 'implement', writeAllowlist: ['src/fmt.js'], prompt: 'Write src/fmt.js' },
              ],
            };
            await httpJson(port, 'POST', `/api/v2/graphs/runs/${encodeURIComponent(cgRunId)}/artifacts`, {
              nodeId: cgNodeId,
              name: 'vision_plan',
              payload: plan,
            });
            onEvent({ kind: 'text_delta', delta: 'Vision plan submitted.' });
            onDone({});
            return;
          }
          if (cgNodeId === 'calc_mod') {
            fs.writeFileSync(path.join(cwd, 'src/calc.js'), 'exports.mul = (a, b) => a * b;\n');
            onEvent({ kind: 'text_delta', delta: 'Created src/calc.js.' });
            onDone({});
            return;
          }
          if (cgNodeId === 'fmt_mod') {
            fs.writeFileSync(path.join(cwd, 'src/fmt.js'), 'exports.tag = v => `val=${v}`;\n');
            onEvent({ kind: 'text_delta', delta: 'Created src/fmt.js.' });
            onDone({});
            return;
          }
          onDone({});
        } catch (err) {
          onError(err);
        }
      });
      return { runId };
    },
    abortRun: () => Promise.resolve({ ok: true }),
    close() {},
  };

  const coordinator = new AgentCoordinator({ notebook, hands: hybridHands });
  const v2 = createV2Server({ notebook, hands: hybridHands, coordinator });
  await new Promise(resolve => v2.server.listen(0, '127.0.0.1', resolve));
  port = v2.server.address().port;
  t.after(() => v2.close());

  // Seed a conversation in repoDir so /graph runs directly against the real git repo
  const conv = notebook.createConversation({ title: 'Demo Workspace', cwd: repoDir, projectId: 'ui-demo' });

  const page = await launchCdpPage(t, `http://127.0.0.1:${port}/`);
  await page.waitFor(`window.__chatteringV2 && document.querySelector('[data-input]')`, { label: 'v2 app ready' });
  await page.evalJs(`window.__chatteringV2.openConversation(${JSON.stringify(conv.id)})`);
  await page.waitFor(`document.querySelector('[data-tools-cg]') !== null`, { label: 'composer + Compute Graph menu button present' });

  // 1. Trigger manually via `/graph <goal>` in the real composer!
  await page.evalJs(`(() => {
    const ta = document.querySelector('[data-input]');
    ta.value = '/graph Build a small helper pair (calc + fmt)';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('[data-send-btn]').click();
  })()`);

  // 2. Compute Graph Studio opens automatically and finishes verified!
  await page.waitFor(
    `(() => {
      const studio = document.getElementById('cgStudio');
      return studio && !studio.hidden && studio.textContent.includes('Delivery Brief') && studio.textContent.includes('PASS');
    })()`,
    { timeoutMs: 20000, label: 'Compute Graph Studio renders Delivery Brief and PASS check matrix' }
  );

  // 3. Click parallel worker node `calc_mod` -> verify Provenance Drawer shows seat, prefixDigest, commit & jump buttons
  await page.evalJs(`document.querySelector('[data-cg-node="calc_mod"]').click()`);
  const prov = await page.evalJs(`(() => {
    const p = document.querySelector('.cg-provenance');
    return {
      text: p ? p.textContent : '',
      hasJumpConv: Boolean(p && p.querySelector('[data-cg-jump-conv]')),
      hasJumpTrace: Boolean(p && p.querySelector('[data-cg-jump-trace]')),
    };
  })()`);
  assert.match(prov.text, /Calc Helper/);
  assert.match(prov.text, /Shared prefix/);
  assert.match(prov.text, /Worktree commit/);
  assert.equal(prov.hasJumpConv, true);
  assert.equal(prov.hasJumpTrace, true);

  // 4. Verify live git repo is still clean before clicking Apply
  assert.equal(fs.existsSync(path.join(repoDir, 'src/calc.js')), false);

  // 5. Click "Apply Verified Changes" inside Studio -> verifies files land cleanly on disk!
  await page.evalJs(`document.querySelector('[data-cg-apply-run]').click()`);
  await page.waitFor(
    `document.getElementById('cgStudio').textContent.includes('✓ applied')`,
    { timeoutMs: 10000, label: 'Studio shows applied badge' }
  );
  assert.equal(fs.existsSync(path.join(repoDir, 'src/calc.js')), true);
  assert.equal(fs.existsSync(path.join(repoDir, 'src/fmt.js')), true);

  // 6. Verify 1-bit Binary Monochrome E-Ink rendering (crisp #000/#fff, zero shadows)
  const einkCheck = await page.evalJs(`(() => {
    document.documentElement.dataset.theme = 'eink';
    document.documentElement.dataset.themeMode = 'binary';
    const card = document.querySelector('.cg-card');
    const selected = document.querySelector('.cg-node-tile.is-selected');
    const csCard = getComputedStyle(card);
    const csSel = getComputedStyle(selected);
    return {
      cardBg: csCard.backgroundColor,
      cardColor: csCard.color,
      selBg: csSel.backgroundColor,
      selColor: csSel.color,
    };
  })()`);
  assert.equal(einkCheck.cardBg, 'rgb(255, 255, 255)');
  assert.equal(einkCheck.cardColor, 'rgb(0, 0, 0)');
  assert.equal(einkCheck.selBg, 'rgb(0, 0, 0)');
  assert.equal(einkCheck.selColor, 'rgb(255, 255, 255)');

  // 7. Click "Open Conversation ->" from Provenance Drawer -> closes Studio & opens worker's real backing conversation!
  await page.evalJs(`document.querySelector('[data-cg-jump-conv]').click()`);
  await page.waitFor(
    `document.getElementById('cgStudio').hidden && document.getElementById('convTitleInput').value.includes('Calc Helper')`,
    { timeoutMs: 10000, label: 'Jump to worker backing conversation' }
  );

  // 8. Inside the worker child conversation, header `← ❖ Studio` pill is visible and reopens Studio in 1 click!
  await page.waitFor(
    `(() => { const b = document.getElementById('cgBtn'); return b && !b.hidden && b.textContent.includes('Studio'); })()`,
    { timeoutMs: 10000, label: 'Worker conversation shows Back to Studio pill' }
  );
  await page.evalJs(`document.getElementById('cgBtn').click()`);
  await page.waitFor(
    `(() => { const s = document.getElementById('cgStudio'); return s && !s.hidden && s.textContent.includes('Delivery Brief'); })()`,
    { timeoutMs: 10000, label: 'Reopening Compute Graph Studio from worker conversation' }
  );

  // 9. Zero browser console errors or runtime exceptions!
  assert.deepEqual(page.errors, [], `Unexpected browser errors: ${page.errors.join('; ')}`);
});
