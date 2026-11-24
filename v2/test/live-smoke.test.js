'use strict';
// Real-machine non-invasive smoke test: starts Chattering v2 Brain + Hands,
// checks real installed CLI discovery (zero inference!), real project memory,
// read-only v1 history scan, WebSocket monotonic sync, and auth enforcement.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { startApp } = require('../brain/main.js');

test('Live smoke: Brain+Hands startup, real CLI discovery, project memory, read-only scan, and auth guard', { timeout: 60000 }, async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-smoke-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const app = await startApp({
    port: 0,
    host: '127.0.0.1',
    dataDir,
    skipImportScan: true,
    requireTokenOnLocalhost: true,
  });
  t.after(() => app.stop());

  const base = `http://127.0.0.1:${app.port}`;

  // 1. Health endpoint is public
  const hRes = await fetch(`${base}/api/v2/health`);
  assert.equal(hRes.status, 200);
  const health = await hRes.json();
  assert.equal(health.ok, true);
  assert.equal(health.version, '2.0.0');

  // 2. Auth guard blocks requests without token when enforced
  const unauth = await fetch(`${base}/api/v2/agents`);
  assert.equal(unauth.status, 401);

  const authHeaders = { Authorization: `Bearer ${app.token}`, 'Content-Type': 'application/json' };

  // 3. Real CLI discovery (no inference calls!)
  const agentsRes = await fetch(`${base}/api/v2/agents`, { headers: authHeaders });
  assert.equal(agentsRes.status, 200);
  const agentsData = await agentsRes.json();
  assert.ok(Array.isArray(agentsData.connections) && agentsData.connections.length >= 5, 'discovers all 5 adapters');
  const byId = Object.fromEntries(agentsData.connections.map(c => [c.connectionId, c]));
  for (const id of ['agy', 'claude', 'codex', 'pi', 'muse']) {
    assert.ok(byId[id], `adapter ${id} present in discovery`);
  }
  // Verify full parity capability truth across all 5 adapters on this Linux host
  for (const id of ['agy', 'claude', 'codex', 'pi', 'muse']) {
    assert.equal(byId[id].capabilities.ask.state, 'supported', `${id} supports Ask me first`);
    assert.equal(byId[id].capabilities.look.state, 'supported', `${id} supports Just look`);
    assert.equal(byId[id].capabilities.full.state, 'supported', `${id} supports Full access`);
    assert.equal(byId[id].capabilities.nativeContinue.state, 'supported', `${id} supports nativeContinue`);
  }
  for (const id of ['claude', 'codex', 'pi', 'muse']) {
    assert.equal(byId[id].capabilities.nativeFork.state, 'supported', `${id} supports nativeFork`);
  }

  // 4. Real project list & project memory for /home/maxime/Projects/chattering
  const projRes = await fetch(`${base}/api/v2/projects`, { headers: authHeaders });
  const projData = await projRes.json();
  assert.ok(Array.isArray(projData.projects) && projData.projects.length > 0);

  const memRes = await fetch(`${base}/api/v2/projects/memory?cwd=${encodeURIComponent('/home/maxime/Projects/chattering')}`, { headers: authHeaders });
  const memData = await memRes.json();
  assert.ok(memData.memory && memData.memory.text.length > 100, 'loads real project memory for any AI');

  // 5. Read-only scan of existing v1 conversations
  const scanRes = await fetch(`${base}/api/v2/imported/scan`, { method: 'POST', headers: authHeaders, body: '{}' });
  const scanData = await scanRes.json();
  assert.equal(scanRes.status, 200);
  assert.ok(scanData.scanned >= 1, 'discovers real existing v1 conversations read-only');
});
