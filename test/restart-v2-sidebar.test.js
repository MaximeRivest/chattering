'use strict';
// End-to-end regression test for restart speed, zero v2 blackout, FTS5 NUL
// resilience, legacy v1 mark retirement, crash-recovery activity preservation,
// graceful shutdown flush, and sidebar reload consistency.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

const { MasterNotebook } = require('../v2/brain/notebook.js');
const { ftsCheck } = require('../searchindex.js');
const { homeEnv } = require('./helpers/home-env.js');
const { answerFirstRun } = require('./helpers/first-run.js');
const { chromiumBinary, chromiumAvailable, CHROMIUM_TEST_FLAGS } = require('./helpers/chromium.js');

const ROOT = path.join(__dirname, '..');

async function freePort() {
  const s = net.createServer();
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  const port = s.address().port;
  await new Promise(r => s.close(r));
  return port;
}

const until = async (fn, ms = 30000, what = 'condition') => {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('Timed out waiting for ' + what);
    await new Promise(r => setTimeout(r, 80));
  }
};

function spawnServer({ home, port, previewPort, tlsPort, agentDir, unusedCli }) {
  let log = '';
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
      CHATTERING_DISABLE_DELEGATION_CALLBACKS: '1',
      CHATTERING_CACHE_DIR: path.join(home, 'cache'),
      CHATTERING_CHECKPOINT_DIR: path.join(home, 'checkpoints'),
      CHATTERING_DELEGATION_ROOT: path.join(home, 'delegations'),
      PI_CODING_AGENT_DIR: agentDir,
      PI_AGENT_DIR: agentDir,
      CHATTERING_HOST: '127.0.0.1',
      CHATTERING_LAN: '0',
      CHATTERING_PUBLIC_URL: '',
      CHATTERING_TOKEN: 'test-tok',
      CHATTERING_AGY: unusedCli,
      CHATTERING_CLAUDE: unusedCli,
      CHATTERING_CODEX: unusedCli,
      CHATTERING_PI: unusedCli,
      CHATTERING_MUSE: unusedCli,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', d => { log += d; });
  child.stderr.on('data', d => { log += d; });
  return { child, getLog: () => log };
}

async function stopGracefully(child) {
  if (!child || child.exitCode !== null) return child ? child.exitCode : 0;
  const exited = new Promise(resolve => child.once('exit', code => resolve(code)));
  child.kill('SIGTERM');
  const code = await Promise.race([
    exited,
    new Promise(resolve => setTimeout(() => resolve('timeout'), 8000)),
  ]);
  if (code === 'timeout') {
    try { child.kill('SIGKILL'); } catch {}
    await exited;
  }
  return code;
}

test('restart preserves v2 index with zero blackout, sound FTS5, retired v1 marks, and flushed state', { timeout: 60000 }, async t => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ch-restart-v2-')));
  const agentDir = path.join(home, '.pi', 'agent');
  const piSessDir = path.join(agentDir, 'sessions', '--tmp-proj--');
  fs.mkdirSync(piSessDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, 'auth.json'), '{}');
  fs.writeFileSync(path.join(agentDir, 'settings.json'), '{}');

  const unusedCli = path.join(home, 'unused-cli');
  fs.writeFileSync(unusedCli, `#!${process.execPath}\nprocess.exit(1);\n`, { mode: 0o755 });

  // 1. Seed two legacy Pi v1 JSONL transcripts on disk.
  const legacy1Rel = '--tmp-proj--/2026-11-10T10-00-00-000Z_legacy1.jsonl';
  const legacy1Abs = path.join(agentDir, 'sessions', legacy1Rel);
  const legacy1Key = 'pi:' + legacy1Rel;
  fs.writeFileSync(legacy1Abs, [
    JSON.stringify({ type: 'session', version: 3, id: 'legacy1', cwd: '/tmp/proj', timestamp: '2026-11-10T10:00:00.000Z' }),
    JSON.stringify({ type: 'message', id: 'u1', parentId: null, timestamp: '2026-11-10T10:00:01.000Z', message: { role: 'user', content: 'Legacy migrated chat question' } }),
    JSON.stringify({ type: 'message', id: 'a1', parentId: 'u1', timestamp: '2026-11-10T10:00:05.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Legacy migrated answer' }] } }),
  ].join('\n') + '\n');

  const legacy2Rel = '--tmp-proj--/2026-11-11T10-00-00-000Z_legacy2.jsonl';
  const legacy2Abs = path.join(agentDir, 'sessions', legacy2Rel);
  const legacy2Key = 'pi:' + legacy2Rel;
  fs.writeFileSync(legacy2Abs, [
    JSON.stringify({ type: 'session', version: 3, id: 'legacy2', cwd: '/tmp/proj', timestamp: '2026-11-11T10:00:00.000Z' }),
    JSON.stringify({ type: 'message', id: 'u1', parentId: null, timestamp: '2026-11-11T10:00:01.000Z', message: { role: 'user', content: 'Legacy archived chat question' } }),
    JSON.stringify({ type: 'message', id: 'a1', parentId: 'u1', timestamp: '2026-11-11T10:00:05.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Legacy archived answer' }] } }),
  ].join('\n') + '\n');

  // 2. Seed v2-notebook.db under XDG_DATA_HOME/chattering/v2-notebook.db.
  const dataDir = path.join(home, '.local', 'share', 'chattering');
  fs.mkdirSync(dataDir, { recursive: true });
  const v2DbPath = path.join(dataDir, 'v2-notebook.db');
  const nb = new MasterNotebook(v2DbPath);

  const convOpen = nb.createConversation({ id: 'conv_open', title: 'Open v2 chat', cwd: '/tmp/proj', projectId: 'proj' });
  const openU = nb.createNode({ conversationId: convOpen.id, kind: 'user', status: 'done', author: 'user', text: 'Check NUL safety' });
  nb.createNode({
    conversationId: convOpen.id, parentId: openU.id, kind: 'assistant', status: 'done', author: 'agent',
    agentId: 'pi', text: 'Payload\0nulmarker_survived_restart cleanly',
  });

  const convOpen2 = nb.createConversation({ id: 'conv_open2', title: 'Second open v2 chat', cwd: '/tmp/proj', projectId: 'proj' });
  const open2U = nb.createNode({ conversationId: convOpen2.id, kind: 'user', status: 'done', author: 'user', text: 'Second open question' });
  nb.createNode({
    conversationId: convOpen2.id, parentId: open2U.id, kind: 'assistant', status: 'done', author: 'agent',
    agentId: 'pi', text: 'Second open answer',
  });

  const convClosed = nb.createConversation({ id: 'conv_closed', title: 'Closed v2 chat with interrupted run', cwd: '/tmp/proj', projectId: 'proj' });
  const closedU = nb.createNode({ conversationId: convClosed.id, kind: 'user', status: 'done', author: 'user', text: 'Run something' });
  const closedA = nb.createNode({
    conversationId: convClosed.id, parentId: closedU.id, kind: 'assistant', status: 'running', author: 'agent',
    agentId: 'pi', text: 'Partial answer before restart',
  });
  // Backdate convClosed's timestamps to 1 hour ago so closing it 30 min ago stays closed even after recoverInterruptedRuns().
  const oneHourAgoIso = new Date(Date.now() - 3600_000).toISOString();
  nb.db.prepare('UPDATE conversations SET created_at = ?, updated_at = ? WHERE id = ?').run(oneHourAgoIso, oneHourAgoIso, convClosed.id);
  nb.db.prepare('UPDATE nodes SET created_at = ?, updated_at = ? WHERE conversation_id = ?').run(oneHourAgoIso, oneHourAgoIso, convClosed.id);

  const convMigrated = nb.createConversation({
    id: 'conv_migrated',
    title: 'Migrated closed chat',
    cwd: '/tmp/proj',
    projectId: 'proj',
    sourceOrigin: 'imported',
    sourceKey: 'pi:' + legacy1Abs,
    meta: { v1Key: legacy1Key, sourcePath: legacy1Abs },
  });
  const migU = nb.createNode({ conversationId: convMigrated.id, kind: 'user', status: 'done', author: 'user', text: 'Legacy migrated chat question' });
  const migA = nb.createNode({ conversationId: convMigrated.id, parentId: migU.id, kind: 'assistant', status: 'done', author: 'agent', agentId: 'pi', text: 'Legacy migrated answer' });
  nb.setNativeBinding({ conversationId: convMigrated.id, agentId: 'pi', accountId: 'default', syncedNodeId: migA.id, nativeSessionId: 'legacy1', nativeSessionPath: legacy1Abs });

  const convArchived = nb.createConversation({
    id: 'conv_archived',
    title: 'Archived v2 owning legacy2',
    cwd: '/tmp/proj',
    projectId: 'proj',
    sourceOrigin: 'imported',
    sourceKey: 'pi:' + legacy2Abs,
    meta: { v1Key: legacy2Key, sourcePath: legacy2Abs },
  });
  nb.createNode({ conversationId: convArchived.id, kind: 'user', status: 'done', author: 'user', text: 'Legacy archived chat question' });
  nb.updateConversation(convArchived.id, { archived: true });
  nb.close();

  answerFirstRun(home);

  // 3. Seed legacy agent-read.json with:
  //    - v2:conv_open & v2:conv_open2 opened
  //    - v2:conv_closed opened & dismissed (30 min ago, AFTER its 1-hour-ago messages)
  //    - v2:conv_migrated opened & dismissed, PLUS orphaned open legacy1Key (reproducing the ghost bug!)
  const notesDir = path.join(home, 'notes', 'chattering');
  fs.mkdirSync(notesDir, { recursive: true });
  const now = Date.now();
  fs.writeFileSync(path.join(notesDir, 'agent-read.json'), JSON.stringify({
    since: now - 86400_000,
    read: { [legacy1Key]: now - 10_000 },
    finished: {},
    opened: {
      'v2:conv_open': now - 5000,
      'v2:conv_open2': now - 4000,
      'v2:conv_closed': now - 2400_000,
      'v2:conv_migrated': now - 2400_000,
      [legacy1Key]: now - 3600_000,
    },
    dismissed: {
      'v2:conv_closed': now - 1800_000,
      'v2:conv_migrated': now + 60_000,
    },
    flagged: {},
    pinned: {},
    groups: {},
    member: {},
  }, null, 2));

  let activeChild = null;
  t.after(async () => {
    await stopGracefully(activeChild);
    fs.rmSync(home, { recursive: true, force: true });
  });

  const auth = { Authorization: 'Bearer test-tok' };
  const port1 = await freePort();
  const base1 = `http://127.0.0.1:${port1}`;
  const s1 = spawnServer({
    home,
    port: port1,
    previewPort: await freePort(),
    tlsPort: await freePort(),
    agentDir,
    unusedCli,
  });
  activeChild = s1.child;

  await until(async () => {
    try { return (await fetch(base1 + '/health')).ok; } catch { return false; }
  }, 30000, 'boot #1 health');

  // Wait for Boot #1's v2 reconciliation + fullScan to settle.
  const sess1 = await until(async () => {
    const r = await fetch(base1 + '/api/sessions', { headers: auth });
    if (!r.ok) return null;
    const list = await r.json();
    return list.some(x => x.key === 'v2:conv_open') && list.some(x => x.key === 'v2:conv_migrated') ? list : null;
  }, 20000, 'boot #1 v2 sessions');

  const keys1 = new Set(sess1.map(x => x.key));
  assert.equal(keys1.has('v2:conv_open'), true, 'conv_open in /api/sessions');
  assert.equal(keys1.has('v2:conv_closed'), true, 'conv_closed in /api/sessions');
  assert.equal(keys1.has('v2:conv_migrated'), true, 'conv_migrated in /api/sessions');
  assert.equal(keys1.has('v2:conv_archived'), false, 'archived v2 chat excluded');
  assert.equal(keys1.has(legacy1Key), false, 'migrated native v1 file must not leak into /api/sessions');
  assert.equal(keys1.has(legacy2Key), false, 'archived v2 native file must not resurrect in /api/sessions');

  // Verify orphaned legacy1Key was retired on server and closed chats stayed closed.
  const ar1 = await (await fetch(base1 + '/api/agent-read', { headers: auth })).json();
  assert.equal(legacy1Key in (ar1.opened || {}), false, 'orphaned v1 opened key retired automatically');
  assert.equal(legacy1Key in (ar1.read || {}), false, 'orphaned v1 read key retired automatically');
  assert.ok(ar1.dismissed['v2:conv_migrated'] > 0, 'migrated closed v2 chat stays closed');

  // Trigger POST /api/rescan and verify v2 entries are NOT dropped and FTS5 stays sound!
  const rescanRes = await fetch(base1 + '/api/rescan', { method: 'POST', headers: auth });
  assert.equal(rescanRes.ok, true);
  const sessAfterRescan = await (await fetch(base1 + '/api/sessions', { headers: auth })).json();
  const keysAfterRescan = new Set(sessAfterRescan.map(x => x.key));
  assert.equal(keysAfterRescan.has('v2:conv_open'), true, 'v2:conv_open survives /api/rescan');
  assert.equal(keysAfterRescan.has(legacy1Key), false, 'legacy1 stays shadowed after /api/rescan');
  assert.equal(keysAfterRescan.has(legacy2Key), false, 'legacy2 stays hidden after /api/rescan');

  // Verify search finds the NUL-containing v2 message and search.db FTS5 is sound.
  const search1 = await until(async () => {
    const r = await fetch(base1 + '/api/search?q=nulmarker_survived_restart', { headers: auth });
    if (!r.ok) return null;
    const d = await r.json();
    return (d.groups && d.groups.length > 0) ? d : null;
  }, 10000, 'search finds v2 message with NUL');
  assert.equal(search1.groups[0].key, 'v2:conv_open');

  // Test graceful shutdown flush: send a pin mutation (which normally debounces 1000ms)
  // AND dismiss v2:conv_closed, then SIGTERM immediately (~30ms later)!
  const pinRes = await fetch(base1 + '/api/agent-read', {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ pin: { 'v2:conv_open': true }, dismiss: ['v2:conv_closed'] }),
  });
  assert.equal(pinRes.ok, true);
  await new Promise(r => setTimeout(r, 30));

  const exitCode1 = await stopGracefully(s1.child);
  activeChild = null;
  assert.equal(exitCode1, 0, 'Boot #1 exited cleanly on SIGTERM:\n' + s1.getLog().slice(-2000));

  // Verify index.json persisted v2:* entries with v2SyncSig on shutdown.
  const diskIndex = JSON.parse(fs.readFileSync(path.join(home, 'cache', 'index.json'), 'utf8'));
  assert.ok(diskIndex['v2:conv_open'], 'index.json kept v2:conv_open across shutdown');
  assert.ok(diskIndex['v2:conv_open'].v2SyncSig, 'v2:conv_open stamped with v2SyncSig');
  assert.ok(diskIndex['v2:conv_closed'], 'index.json kept v2:conv_closed across shutdown');

  // Now simulate a crash-interrupted node on conv_closed BEFORE Boot #2 starts,
  // to prove Boot #2's recoverInterruptedRuns() does NOT reopen a closed chat!
  const nb2 = new MasterNotebook(v2DbPath);
  nb2.db.prepare("UPDATE nodes SET status = 'running' WHERE id = ?").run(closedA.id);
  nb2.close();

  // ---- Boot #2 (Restart against the same isolated state!) ----
  const port2 = await freePort();
  const base2 = `http://127.0.0.1:${port2}`;
  const s2 = spawnServer({
    home,
    port: port2,
    previewPort: await freePort(),
    tlsPort: await freePort(),
    agentDir,
    unusedCli,
  });
  activeChild = s2.child;

  await until(async () => {
    try { return (await fetch(base2 + '/health')).ok; } catch { return false; }
  }, 30000, 'boot #2 health');

  // IMMEDIATELY on T+0 after listen (zero sleep — right during fullScan!):
  // /api/sessions MUST already return all v2 conversations with ZERO blackout!
  const firstRes2 = await fetch(base2 + '/api/sessions', { headers: { ...auth, 'Accept-Encoding': 'gzip' } });
  assert.equal(firstRes2.ok, true);
  const etag2 = firstRes2.headers.get('etag');
  assert.ok(etag2, '/api/sessions returns an ETag');
  const firstList2 = await firstRes2.json();
  const firstKeys2 = new Set(firstList2.map(x => x.key));
  assert.equal(firstKeys2.has('v2:conv_open'), true, 'ZERO blackout: v2:conv_open immediately present on restart');
  assert.equal(firstKeys2.has('v2:conv_closed'), true, 'ZERO blackout: v2:conv_closed immediately present on restart');
  assert.equal(firstKeys2.has('v2:conv_migrated'), true, 'ZERO blackout: v2:conv_migrated immediately present on restart');
  assert.equal(firstKeys2.has(legacy1Key), false, 'ZERO ghost v1: legacy1 never flashes back on restart');
  assert.equal(firstKeys2.has(legacy2Key), false, 'ZERO ghost v1: archived legacy2 never flashes back on restart');

  // Wait briefly for Boot #2's background reconcile + fullScan + search check to settle.
  await new Promise(r => setTimeout(r, 800));

  // Verify 304 Not Modified works with cached ETag.
  const settledRes = await fetch(base2 + '/api/sessions', { headers: auth });
  const settledEtag = settledRes.headers.get('etag');
  const settledList = await settledRes.json();
  const res304 = await fetch(base2 + '/api/sessions', { headers: { ...auth, 'If-None-Match': settledEtag } });
  assert.equal(res304.status, 304, 'If-None-Match returns 304');

  // Verify graceful shutdown flush survived restart AND recoverInterruptedRuns did NOT reopen conv_closed!
  const ar2 = await (await fetch(base2 + '/api/agent-read', { headers: auth })).json();
  assert.ok(ar2.pinned['v2:conv_open'] > 0, 'pin made 30ms before SIGTERM survived restart via graceful flush');
  assert.equal(legacy1Key in (ar2.opened || {}), false, 'retired legacy1Key stayed retired');
  const closedEntry2 = settledList.find(x => x.key === 'v2:conv_closed');
  assert.ok(closedEntry2, 'v2:conv_closed present');
  const closedActivity2 = Number(closedEntry2.activityAt || closedEntry2.mtimeMs) || 0;
  assert.ok(
    closedActivity2 <= Number(ar2.dismissed['v2:conv_closed']),
    `recoverInterruptedRuns must not bump activityAt (${closedActivity2}) above dismissed (${ar2.dismissed['v2:conv_closed']})`
  );

  assert.ok(!s2.getLog().includes('search index damaged'), 'Boot #2 log must not report search index corruption:\n' + s2.getLog());

  // ---- Real Chromium E2E: Ctrl-Shift-R hard reload + listed boot cache + rapid multi-close ----
  if (chromiumAvailable()) {
    const browser = spawn(chromiumBinary(), [
      ...CHROMIUM_TEST_FLAGS,
      '--user-data-dir=' + path.join(home, 'browser'),
      '--remote-debugging-port=0',
      'about:blank',
    ], { stdio: ['ignore', 'ignore', 'pipe'] });
    let ws;
    try {
      const endpoint = await new Promise((resolve, reject) => {
        let out = '';
        const timer = setTimeout(() => reject(new Error('Chromium start timeout: ' + out)), 12000);
        browser.stderr.on('data', b => {
          out += b;
          const m = out.match(/DevTools listening on (ws:\/\/[^\s]+)/);
          if (m) { clearTimeout(timer); resolve(m[1]); }
        });
        browser.on('error', e => { clearTimeout(timer); reject(e); });
      });
      ws = new WebSocket(endpoint);
      await new Promise(r => { ws.onopen = r; });
      let cdpId = 0;
      const pending = new Map();
      const exceptions = [];
      ws.onmessage = ev => {
        const m = JSON.parse(ev.data);
        if (m.method === 'Runtime.exceptionThrown') {
          exceptions.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
        }
        if (pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
      };
      const send = (method, params = {}, sessionId) => new Promise(r => {
        pending.set(++cdpId, r);
        ws.send(JSON.stringify({ id: cdpId, method, params, sessionId }));
      });
      const target = await send('Target.createTarget', { url: 'about:blank' });
      const sid = (await send('Target.attachToTarget', { targetId: target.result.targetId, flatten: true })).result.sessionId;
      const cmd = (method, params) => send(method, params, sid);
      const evalJs = async expr => {
        const out = await cmd('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
        assert.ok(!out.error && !out.result?.exceptionDetails, 'CDP eval failed: ' + JSON.stringify(out));
        return out.result?.result?.value;
      };
      await cmd('Page.enable');
      await cmd('Runtime.enable');
      await cmd('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
      await cmd('Page.navigate', { url: base2 + '/?token=test-tok' });

      // Wait for sessions + sidebar to render both open chats (and neither closed chat).
      try {
        await until(async () => {
          try {
            return await evalJs(`(() => {
              if (typeof sessionsLoaded === 'undefined' || !sessionsLoaded) return false;
              const keys = [...document.querySelectorAll('#agentsUnread .ag-row[data-key]')].map(r => r.dataset.key);
              return keys.includes('v2:conv_open') && keys.includes('v2:conv_open2');
            })()`);
          } catch { return false; }
        }, 20000, 'initial sidebar rows');
      } catch (e) {
        const diag = await evalJs(`JSON.stringify({
          sessionsLoaded: typeof sessionsLoaded !== 'undefined' ? sessionsLoaded : null,
          agentReadLoaded: typeof agentReadLoaded !== 'undefined' ? agentReadLoaded : null,
          sessCount: typeof sessions !== 'undefined' ? sessions.length : null,
          listed: typeof listedSessions === 'function' ? listedSessions().map(s => s.key) : null,
          popHidden: document.querySelector('#agentsPop')?.hidden,
          domKeys: [...document.querySelectorAll('#agentsUnread .ag-row[data-key]')].map(r => r.dataset.key),
          tailText: document.querySelector('#agentsUnread .ag-tail')?.textContent,
        })`).catch(() => 'diag failed');
        throw new Error(e.message + ' | diag=' + diag + ' | exceptions=' + JSON.stringify(exceptions));
      }

      const initialKeys = await evalJs(`[...document.querySelectorAll('#agentsUnread .ag-row[data-key]')].map(r => r.dataset.key)`);
      assert.deepEqual(initialKeys.sort(), ['v2:conv_open', 'v2:conv_open2'], 'sidebar shows only open v2 chats');
      const bootCacheRaw = await evalJs(`localStorage.getItem('chattering.listedBoot.v1')`);
      const bootCache = JSON.parse(bootCacheRaw || 'null');
      assert.ok(bootCache && Array.isArray(bootCache.items) && bootCache.items.length === 2, 'listedBoot cache saved both open chats');

      // Simulate Ctrl-Shift-R (ignoreCache: true) and confirm exact sidebar stability
      // on the newly loaded document (guard with a marker so `until` never reads the pre-reload page).
      await evalJs(`window.__beforeReloadMarker = 1`);
      await cmd('Page.reload', { ignoreCache: true });
      await until(async () => {
        try {
          return await evalJs(`(() => {
            if (window.__beforeReloadMarker) return false;
            if (typeof sessionsLoaded === 'undefined' || !sessionsLoaded) return false;
            if (typeof agentReadLoaded === 'undefined' || !agentReadLoaded) return false;
            const keys = [...document.querySelectorAll('#agentsUnread .ag-row[data-key]')].map(r => r.dataset.key);
            return keys.includes('v2:conv_open') && keys.includes('v2:conv_open2');
          })()`);
        } catch { return false; }
      }, 20000, 'post-reload sidebar rows');

      const reloadedKeys = await evalJs(`[...document.querySelectorAll('#agentsUnread .ag-row[data-key]')].map(r => r.dataset.key)`);
      assert.deepEqual(reloadedKeys.sort(), ['v2:conv_open', 'v2:conv_open2'], 'Ctrl-Shift-R keeps exact open chats with zero closed/ghost resurrection');

      // Rapidly close BOTH open chats back-to-back without awaiting between clicks:
      // serialized postAgentMarks must converge with BOTH closed (neither flashing back open).
      await evalJs(`(async () => {
        const p1 = dismissAgentConversation('v2:conv_open', { undo: false });
        const p2 = dismissAgentConversation('v2:conv_open2', { undo: false });
        await Promise.all([p1, p2]);
      })()`);
      const afterCloseAr = await (await fetch(base2 + '/api/agent-read', { headers: auth })).json();
      assert.ok(afterCloseAr.dismissed['v2:conv_open'] > 0, 'first rapid close persisted');
      assert.ok(afterCloseAr.dismissed['v2:conv_open2'] > 0, 'second rapid close persisted');
      const afterCloseKeys = await evalJs(`listedSessions().map(s => s.key)`);
      assert.deepEqual(afterCloseKeys, [], 'both rapidly closed chats stay closed locally');
      assert.deepEqual(exceptions, [], 'zero uncaught browser exceptions: ' + exceptions.join('; '));
    } finally {
      try { ws?.close(); } catch {}
      await stopGracefully(browser);
    }
  }

  await stopGracefully(s2.child);
  activeChild = null;

  // Verify search.db FTS5 integrity is sound after restart (zero corruption / zero rebuild loop!).
  const sdb = new DatabaseSync(path.join(home, 'cache', 'search.db'));
  try {
    const chk = ftsCheck(sdb);
    assert.equal(chk.ok, true, 'search.db FTS5 must be sound after restart: ' + (chk.error || ''));
  } finally {
    sdb.close();
  }
});
