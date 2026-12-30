'use strict';
// 25-Concurrent-User Startup Hub Load, Event-Loop Delay & Graceful Drain Test
// (Wave 3 · Mission 8B)
//
// Proves against a real isolated `server.js` under `CHATTERING_HUB_DIR`:
//   - 25 concurrent team users connected simultaneously via live SSE (/api/events)
//   - Concurrent mixed read/write load across ALL startup subsystems:
//       /health, /ready, /api/v2/conversations (read + write),
//       /api/project-envs, /api/ai-gateway, /api/ai-gateway/spend,
//       /api/ai-gateway/my-standing, /api/tool-credentials (concurrent reads + writes),
//       /api/team/audit, /api/team/setup-status, /api/team/backup-info,
//       /api/team-signals, signed POST /api/webhooks/slack/:id bursts, /api/search,
//       AND concurrent real v2 agent turns routing through the Company AI Gateway
//       loopback proxy (writing concurrently into spend.db + v2-notebook.db)!
//   - Asserts:
//       * 0% error rate (ZERO 500s, ZERO SQLITE_BUSY across all DBs)
//       * Bounded request latency distribution (p50, p95, p99)
//       * Healthy main-thread event-loop delay via `perf_hooks.monitorEventLoopDelay`
//       * Clean SSE fan-out and zero connection leaks
//       * Graceful SIGTERM drain: /ready returns 503 { draining: true }, all SSE streams
//         close cleanly, process exits 0 fast, and every SQLite DB passes PRAGMA integrity_check!

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { performance } = require('node:perf_hooks');

const ROOT = path.resolve(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function freePort() {
  const s = net.createServer();
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  const p = s.address().port;
  await new Promise(r => s.close(r));
  return p;
}

async function until(fn, timeoutMs = 20000, what = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {}
    await sleep(60);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

function pct(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx] * 100) / 100;
}

function summarizeLatencies(arr) {
  const s = [...arr].sort((a, b) => a - b);
  return {
    count: s.length,
    p50Ms: pct(s, 50),
    p95Ms: pct(s, 95),
    p99Ms: pct(s, 99),
    maxMs: s.length ? Math.round(s[s.length - 1] * 100) / 100 : 0,
  };
}

// Lightweight executable fixture Pi CLI that fires 3 concurrent gateway requests per turn
// so `spend.db` and `v2-notebook.db` experience real concurrent write contention!
function createLoadFixturePi(dir) {
  const scriptPath = path.join(dir, 'load-pi.js');
  const code = `#!${process.execPath}
'use strict';
const readline = require('node:readline');
const args = process.argv.slice(2);
if (args.includes('--version')) { process.stdout.write('pi 1.10.0\\n'); process.exit(0); }
if (args.includes('--list-models')) {
  process.stdout.write('provider  model  context  max-out  thinking  images\\n');
  process.stdout.write('openai  gpt-4o-mini  128K  16K  no  no\\n');
  process.exit(0);
}
const emit = o => process.stdout.write(JSON.stringify(o) + '\\n');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async line => {
  let msg;
  try { msg = JSON.parse(line.trim()); } catch { return; }
  if (!msg || msg.type !== 'prompt') return;
  const baseUrl = process.env.OPENAI_BASE_URL || '';
  const apiKey = process.env.OPENAI_API_KEY || '';
  let okCalls = 0;
  if (baseUrl && apiKey) {
    const calls = [1, 2, 3].map(async i => {
      const r = await fetch(baseUrl.replace(/\\/+$/, '') + '/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
        body: JSON.stringify({ model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'load-' + i }] }),
      });
      if (!r.ok) throw new Error('gateway status ' + r.status);
      await r.text();
      okCalls++;
    });
    await Promise.all(calls);
  }
  emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Load turn complete (' + okCalls + ' gateway calls)' } });
  emit({ type: 'agent_settled' });
});
`;
  fs.writeFileSync(scriptPath, code, { mode: 0o755 });
  return scriptPath;
}

test('25-Concurrent-User Load, Event-Loop Delay, SQLite Contention & Graceful Drain', { timeout: 120000 }, async t => {
  const tmpBase = path.join(os.homedir(), '.cache', 'chattering-test-homes');
  fs.mkdirSync(tmpBase, { recursive: true });
  const rootTmp = fs.realpathSync.native(fs.mkdtempSync(path.join(tmpBase, 'startup-load-')));
  const hubDir = path.join(rootTmp, 'hub');
  const homeDir = path.join(rootTmp, 'home');
  const workDir = path.join(homeDir, 'Projects', 'startup-load-app');
  for (const d of [
    hubDir,
    path.join(hubDir, 'config'),
    path.join(hubDir, 'data'),
    path.join(hubDir, 'notes'),
    homeDir,
    workDir,
  ]) fs.mkdirSync(d, { recursive: true });

  // Pre-seed realistic startup hub footprint: 2,500 audit log entries + 1,000 hub state files
  const auditLines = [];
  for (let i = 0; i < 2500; i++) {
    auditLines.push(JSON.stringify({
      id: `aud_seed_${i}`,
      ts: new Date(Date.now() - (2500 - i) * 1000).toISOString(),
      action: i % 5 === 0 ? 'sso.signin' : (i % 3 === 0 ? 'ai_gateway.provider_saved' : 'team_webhook.ingested'),
      actorId: `u_${i % 25}`,
      actorName: `Engineer ${i % 25}`,
      targetType: 'system',
      targetId: `t_${i}`,
      ok: true,
      detail: { seq: i },
    }));
  }
  fs.writeFileSync(path.join(hubDir, 'data', 'audit-log.jsonl'), auditLines.join('\n') + '\n', 'utf8');

  const notesBulk = path.join(hubDir, 'notes', 'bulk-notes');
  fs.mkdirSync(notesBulk, { recursive: true });
  for (let i = 0; i < 1000; i++) {
    fs.writeFileSync(path.join(notesBulk, `note-${i}.md`), `# Startup Note ${i}\nOperational metrics and sprint plan.\n`, 'utf8');
  }

  fs.writeFileSync(path.join(hubDir, 'config', 'settings.json'), JSON.stringify({
    settingsVersion: require('../settings.js').SETTINGS_VERSION,
    backgroundAi: { decidedAt: '2026-12-30T00:00:00Z', names: false, memory: false },
  }));

  // Stand-in fast OpenAI-compatible AI Gateway upstream
  let gwUpstreamCalls = 0;
  const gwUpstream = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      if (req.headers.authorization !== 'Bearer sk-load-company-key-999') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end('{"error":"unauthorized"}');
      }
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ data: [{ id: 'gpt-4o-mini' }] }));
      }
      if (req.url === '/v1/chat/completions') {
        gwUpstreamCalls++;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          id: 'chatcmpl-load-' + gwUpstreamCalls,
          model: 'gpt-4o-mini',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 200, completion_tokens: 60, total_tokens: 260 },
        }));
      }
      res.writeHead(404);
      res.end('{}');
    });
  });
  await new Promise(r => gwUpstream.listen(0, '127.0.0.1', r));
  const gwUpstreamUrl = `http://127.0.0.1:${gwUpstream.address().port}`;
  t.after(() => new Promise(r => {
    if (typeof gwUpstream.closeAllConnections === 'function') gwUpstream.closeAllConnections();
    gwUpstream.close(r);
  }));

  const loadPi = createLoadFixturePi(rootTmp);
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const ownerToken = 'load-test-owner-token';
  const ownerAuth = { Authorization: 'Bearer ' + ownerToken };

  const cleanEnv = { ...process.env };
  for (const k of Object.keys(cleanEnv)) {
    if (k.startsWith('CHATTERING_') || k === 'PI_DELEGATION_ROOT' || k === 'PI_CODING_AGENT_DIR' || k === 'PI_AGENT_DIR') {
      delete cleanEnv[k];
    }
  }

  let serverStderr = '';
  const srvProc = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...cleanEnv,
      HOME: homeDir,
      CHATTERING_HUB_DIR: hubDir,
      CHATTERING_UNPRIVILEGED_HUB: '0',
      CHATTERING_HOST: '127.0.0.1',
      PORT: String(port),
      CHATTERING_TOKEN: ownerToken,
      CHATTERING_LAN: '',
      CHATTERING_PUBLIC_URL: '',
      CHATTERING_TLS_PORT: '0',
      CHATTERING_PREVIEW_PORT: '0',
      CHATTERING_PREVIEW_TLS_PORT: '0',
      CHATTERING_NO_SYNC: '1',
      CHATTERING_NO_WATCH: '1',
      CHATTERING_DISABLE_DELEGATION_CALLBACKS: '1',
      CHATTERING_DISABLE_SYSTEMS: '1',
      CHATTERING_DRAIN_GRACE_MS: '300',
      CHATTERING_PI: loadPi,
    },
  });
  srvProc.stderr.on('data', d => { serverStderr += d.toString(); });
  srvProc.stdout.on('data', d => { serverStderr += d.toString(); });

  let serverStopped = false;
  t.after(async () => {
    if (!serverStopped && srvProc.exitCode === null) {
      try { srvProc.kill('SIGTERM'); } catch {}
      await new Promise(resolve => {
        const tm = setTimeout(() => { try { srvProc.kill('SIGKILL'); } catch {} resolve(); }, 4000);
        srvProc.once('exit', () => { clearTimeout(tm); resolve(); });
      });
    }
    fs.rmSync(rootTmp, { recursive: true, force: true });
  });

  await until(async () => {
    if (srvProc.exitCode !== null) throw new Error('server crashed:\n' + serverStderr.slice(-2000));
    const r = await fetch(base + '/ready');
    return r.ok;
  }, 20000, 'Hub /ready');

  const api = async (authHeaders, method, route, body = undefined, extraHeaders = {}) => {
    const r = await fetch(base + route, {
      method,
      headers: {
        Origin: base,
        ...authHeaders,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...extraHeaders,
      },
      body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
    });
    const text = await r.text();
    let data = null;
    try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
    return { status: r.status, ok: r.ok, data, text };
  };

  // Configure Company AI Gateway + Slack webhook connector + 25 simulated startup users
  const gwProv = await api(ownerAuth, 'POST', '/api/ai-gateway/providers', {
    id: 'openai-pool',
    type: 'openai-compatible',
    label: 'Load Pooled OpenAI',
    baseUrl: gwUpstreamUrl + '/v1',
    defaultModel: 'gpt-4o-mini',
    models: ['gpt-4o-mini'],
    enabled: true,
    apiKey: 'sk-load-company-key-999',
  });
  assert.equal(gwProv.status, 200, gwProv.text);

  const gwBud = await api(ownerAuth, 'PUT', '/api/ai-gateway/budgets', {
    billingPolicy: { defaultMode: 'company-pool', allowedProviders: ['openai-pool'] },
    budgets: { company: { dailyUsd: 1000, monthlyUsd: 10000 } },
  });
  assert.equal(gwBud.status, 200, gwBud.text);

  const slackSecret = 'load_slack_hmac_secret_1234';
  const conRes = await api(ownerAuth, 'POST', '/api/team-connectors', {
    kind: 'slack',
    name: 'Load Slack',
    account: 'LoadCo',
    defaultProject: 'startup-load-app',
    allowedGroups: ['eng'],
    config: { botToken: 'xoxb-load-bot', signingSecret: slackSecret },
  });
  assert.equal(conRes.status, 201, conRes.text);
  const slackConId = conRes.data.connector.id;

  const USER_COUNT = 25;
  const users = [];
  for (let i = 0; i < USER_COUNT; i++) {
    const uRes = await api(ownerAuth, 'POST', '/api/users/add', {
      name: `LoadEng${i}`,
      role: i === 0 ? 'admin' : 'member',
      groups: ['eng'],
    });
    assert.equal(uRes.status, 200, uRes.text);
    const tok = new URL(uRes.data.inviteLink).searchParams.get('token');
    users.push({ idx: i, id: uRes.data.user.id, isAdmin: i === 0, auth: { Authorization: 'Bearer ' + tok } });
  }

  // Open 25 simultaneous SSE connections (/api/events)
  const sseAc = new AbortController();
  t.after(() => sseAc.abort());
  let sseConnected = 0;
  let sseClosedCount = 0;
  let sseFrames = 0;
  const ssePromises = users.map(u => (async () => {
    try {
      const r = await fetch(base + '/api/events', {
        headers: { ...u.auth, Accept: 'text/event-stream' },
        signal: sseAc.signal,
      });
      assert.equal(r.status, 200);
      const reader = r.body.getReader();
      let first = false;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.length) {
          sseFrames++;
          if (!first) { first = true; sseConnected++; }
        }
      }
    } catch {}
    sseClosedCount++;
  })());

  await until(() => sseConnected === USER_COUNT, 10000, 'all 25 SSE clients connected');

  // Warm caches once & reset server event-loop histogram right before measured load window
  await api(ownerAuth, 'GET', '/api/project-envs');
  await api(ownerAuth, 'GET', '/api/team/setup-status');
  await api(ownerAuth, 'GET', '/api/team/backup-info');
  const resetSt = await api(ownerAuth, 'GET', '/api/app/status?resetPerf=1');
  assert.equal(resetSt.status, 200, resetSt.text);
  assert.ok(resetSt.data.sseClients >= USER_COUNT, `Expected >=${USER_COUNT} sseClients, got ${resetSt.data.sseClients}`);

  const allLatencies = [];
  const byEndpoint = new Map();
  const errors = [];

  const timedReq = async (label, fn) => {
    const t0 = performance.now();
    try {
      const res = await fn();
      const dt = performance.now() - t0;
      allLatencies.push(dt);
      if (!byEndpoint.has(label)) byEndpoint.set(label, []);
      byEndpoint.get(label).push(dt);
      if (res.status >= 500 || (res.text && /SQLITE_BUSY|database is locked/i.test(res.text))) {
        errors.push({ label, status: res.status, detail: String(res.text || '').slice(0, 240) });
      } else if (!res.ok) {
        errors.push({ label, status: res.status, detail: String(res.text || '').slice(0, 240) });
      }
      return res;
    } catch (err) {
      errors.push({ label, status: 0, detail: err.message });
      return null;
    }
  };

  const signSlack = (raw, ts) => 'v0=' + crypto.createHmac('sha256', slackSecret).update(`v0:${ts}:${raw}`).digest('hex');

  const loadT0 = performance.now();

  // Launch 5 concurrent real v2 agent turns routing through Company AI Gateway (15 concurrent spend.db writes!)
  const agentTurnPromises = users.slice(0, 5).map(async u => {
    const created = await timedReq('POST /api/v2/conversations', () =>
      api(u.auth, 'POST', '/api/v2/conversations', { title: `Load Turn ${u.idx}`, cwd: workDir, projectId: 'startup-load-app' }),
    );
    if (!created || !created.ok) return;
    const convId = created.data.conversation.id;
    const sent = await timedReq('POST /api/v2/conversations/:id/send', () =>
      api(u.auth, 'POST', `/api/v2/conversations/${encodeURIComponent(convId)}/send`, {
        text: `Concurrent load turn ${u.idx}`,
        targets: [{ agentId: 'pi', modelId: 'openai/gpt-4o-mini' }],
        accessMode: 'full',
      }),
    );
    if (!sent || !sent.ok) return;
    const asstId = sent.data.assistantNodes[0].id;
    await until(async () => {
      const snap = await api(u.auth, 'GET', `/api/v2/conversations/${encodeURIComponent(convId)}?sync=0`);
      const node = (snap.data?.nodes || []).find(n => n.id === asstId);
      return node && (node.status === 'completed' || node.status === 'failed');
    }, 25000, `agent load turn ${u.idx}`);
  });

  // Launch 25 concurrent user request loops in parallel with the SSE streams and agent turns!
  const userLoopPromises = users.map(async u => {
    for (let round = 0; round < 4; round++) {
      await timedReq('GET /health', () => api({}, 'GET', '/health'));
      await timedReq('GET /ready', () => api({}, 'GET', '/ready'));
      await timedReq('GET /api/v2/conversations', () => api(u.auth, 'GET', '/api/v2/conversations'));
      await timedReq('GET /api/project-envs', () => api(u.auth, 'GET', '/api/project-envs'));
      await timedReq('GET /api/ai-gateway/my-standing', () => api(u.auth, 'GET', '/api/ai-gateway/my-standing'));
      await timedReq('GET /api/team-signals', () => api(u.auth, 'GET', '/api/team-signals?limit=30'));
      await timedReq('GET /api/search', () => api(u.auth, 'GET', '/api/search?q=startup'));

      // Concurrent per-user Tool Vault write + read (round 0)
      if (round === 0) {
        await timedReq('POST /api/tool-credentials', () =>
          api(u.auth, 'POST', '/api/tool-credentials', {
            kind: 'github',
            label: `Eng ${u.idx} GH`,
            secret: `ghp_load_user_${u.idx}_secret_token`,
          }),
        );
      } else {
        await timedReq('GET /api/tool-credentials', () => api(u.auth, 'GET', '/api/tool-credentials'));
      }

      // Signed inbound Slack webhook burst (writes concurrently to team-signals/signals.sqlite!)
      if (u.idx % 3 === 0) {
        const nowSec = Math.floor(Date.now() / 1000);
        const raw = JSON.stringify({
          type: 'event_callback',
          team_id: 'T_LOAD',
          event_id: `Ev_LOAD_${u.idx}_${round}`,
          event: {
            type: 'message',
            channel: 'C_ENG',
            channel_type: 'channel',
            user: `U_${u.idx}`,
            ts: `${nowSec}.${String(u.idx * 100 + round).padStart(6, '0')}`,
            text: `Concurrent webhook burst u=${u.idx} r=${round}`,
          },
        });
        await timedReq('POST /api/webhooks/slack/:id', () =>
          api({}, 'POST', `/api/webhooks/slack/${encodeURIComponent(slackConId)}`, raw, {
            'X-Slack-Request-Timestamp': String(nowSec),
            'X-Slack-Signature': signSlack(raw, nowSec),
          }),
        );
      }

      // Admin endpoints hammered concurrently by admin & owner
      if (u.isAdmin || u.idx % 8 === 0) {
        const adm = u.isAdmin ? u.auth : ownerAuth;
        await timedReq('GET /api/team/audit', () => api(adm, 'GET', '/api/team/audit?limit=50'));
        await timedReq('GET /api/team/setup-status', () => api(adm, 'GET', '/api/team/setup-status'));
        await timedReq('GET /api/team/backup-info', () => api(adm, 'GET', '/api/team/backup-info'));
        await timedReq('GET /api/ai-gateway', () => api(adm, 'GET', '/api/ai-gateway'));
        await timedReq('GET /api/ai-gateway/spend', () => api(adm, 'GET', '/api/ai-gateway/spend'));
      }
    }
  });

  await Promise.all([...userLoopPromises, ...agentTurnPromises]);
  const loadWallMs = Math.round(performance.now() - loadT0);

  // Sample server main-thread event-loop delay & memory right after load burst!
  const statusAfter = await api(ownerAuth, 'GET', '/api/app/status');
  assert.equal(statusAfter.status, 200, statusAfter.text);
  const el = statusAfter.data.eventLoop;
  assert.ok(el && Number.isFinite(el.p99Ms), 'GET /api/app/status must expose eventLoop monitor stats');

  const overall = summarizeLatencies(allLatencies);
  const endpointSummary = {};
  for (const [k, vals] of [...byEndpoint.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    endpointSummary[k] = summarizeLatencies(vals);
  }

  t.diagnostic(`25-User Load Summary: wall=${loadWallMs}ms reqs=${overall.count} errors=${errors.length} sseConnected=${sseConnected}/${USER_COUNT} sseFrames=${sseFrames} gwUpstreamCalls=${gwUpstreamCalls}`);
  t.diagnostic(`Overall HTTP Latency: p50=${overall.p50Ms}ms p95=${overall.p95Ms}ms p99=${overall.p99Ms}ms max=${overall.maxMs}ms`);
  t.diagnostic(`Server Event-Loop Delay: p50=${el.p50Ms}ms p95=${el.p95Ms}ms p99=${el.p99Ms}ms max=${el.maxMs}ms (rss=${statusAfter.data.memoryMB?.rss}MB heap=${statusAfter.data.memoryMB?.heapUsed}MB)`);
  for (const [k, s] of Object.entries(endpointSummary)) {
    t.diagnostic(`  ${k}: n=${s.count} p50=${s.p50Ms}ms p95=${s.p95Ms}ms p99=${s.p99Ms}ms max=${s.maxMs}ms`);
  }

  // Hard SRE assertions!
  assert.equal(errors.length, 0, 'Expected 0% error rate under 25-user load, got: ' + JSON.stringify(errors.slice(0, 10)));
  assert.ok(!/SQLITE_BUSY|database is locked/i.test(serverStderr), 'Server stderr must have ZERO SQLITE_BUSY errors:\n' + serverStderr.slice(-1500));
  assert.ok(gwUpstreamCalls >= 15, `Expected >=15 concurrent AI Gateway upstream calls, got ${gwUpstreamCalls}`);
  assert.ok(overall.p95Ms < 500, `Overall p95 latency too high: ${overall.p95Ms}ms`);
  assert.ok(el.p99Ms < 250, `Server event-loop p99 delay too high: ${el.p99Ms}ms`);

  const spendCheck = await api(ownerAuth, 'GET', '/api/ai-gateway/spend');
  assert.equal(spendCheck.status, 200);
  assert.ok((spendCheck.data?.totals?.requests || 0) >= 15, `spend.db should record >=15 concurrent gateway calls, got ${spendCheck.data?.totals?.requests}`);

  // Graceful SIGTERM drain with all 25 SSE clients STILL CONNECTED!
  const drainT0 = performance.now();
  const exitPromise = new Promise(resolve => srvProc.once('exit', (code, sig) => resolve({ code, sig })));
  srvProc.kill('SIGTERM');

  const drainingRes = await until(async () => {
    try {
      const r = await api({}, 'GET', '/ready');
      return r.status === 503 ? r : null;
    } catch { return null; }
  }, 3000, '/ready 503 during drain');
  assert.equal(drainingRes.data.ok, false);
  assert.equal(drainingRes.data.ready, false);
  assert.equal(drainingRes.data.draining, true);

  const exited = await exitPromise;
  serverStopped = true;
  const drainMs = Math.round(performance.now() - drainT0);
  await Promise.all(ssePromises);

  t.diagnostic(`Graceful Drain: exitCode=${exited.code} drainMs=${drainMs}ms sseClosed=${sseClosedCount}/${USER_COUNT}`);
  assert.equal(exited.code, 0, `Server must exit cleanly with code 0 (got code=${exited.code}, sig=${exited.sig})`);
  assert.equal(sseClosedCount, USER_COUNT, 'All 25 SSE connections must close cleanly on graceful drain');
  assert.ok(drainMs < 10000, `Graceful drain took too long: ${drainMs}ms`);

  // Verify ALL SQLite databases pass PRAGMA integrity_check after 25-user load + graceful shutdown!
  for (const rel of ['v2-notebook.db', 'ai-gateway/spend.db', 'team-signals/signals.sqlite']) {
    const dbPath = path.join(hubDir, 'data', rel);
    assert.ok(fs.existsSync(dbPath), `Expected SQLite DB: ${dbPath}`);
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = db.prepare('PRAGMA integrity_check;').all();
      assert.equal(rows.map(r => Object.values(r)[0]).join('\n'), 'ok', `PRAGMA integrity_check failed for ${rel}`);
    } finally {
      db.close();
    }
  }
});
