'use strict';
// End-to-end tests for ai-gateway-proxy.js with real stand-in streaming
// Anthropic + OpenAI HTTP & WebSocket upstream servers:
//   - In-memory cgw_... -> real company key swap (client/sandbox never sees real key)
//   - True zero-buffering SSE streaming (latch proves chunk #1 reaches client before chunk #2 is sent)
//   - Exact SSE & JSON token usage extraction into hub-owned SQLite WAL spend ledger
//   - Multi-dimensional attribution (person, project, team groups, provider, model)
//   - Soft warning alert at 80%, mid-run hard budget cutoff (429 BUDGET_EXCEEDED) + onRunTrip
//   - Runaway loop circuit breakers (identical errors + rapid identical requests -> 429 RUNAWAY_LOOP_TRIPPED)
//   - Instant grant revocation + provider allowlist + WebSocket passthrough (Codex)
//   - Seamless drop-in with Mission 7 ai-service-providers.js embeddings

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const gw = require('../ai-gateway.js');
const { createAiGatewayVault } = require('../ai-gateway-vault.js');
const { createAiGatewayProxy } = require('../ai-gateway-proxy.js');
const aiServiceProviders = require('../ai-service-providers.js');

function mkTmp(prefix) {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function startServer(handler, onUpgrade = null) {
  return new Promise(resolve => {
    const srv = http.createServer(handler);
    if (onUpgrade) srv.on('upgrade', onUpgrade);
    srv.listen(0, '127.0.0.1', () => resolve({
      srv,
      port: srv.address().port,
      url: `http://127.0.0.1:${srv.address().port}`,
      close: () => new Promise(r => {
        if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections();
        srv.close(r);
      }),
    }));
  });
}

test('Company AI Gateway Proxy: zero-buffering Anthropic SSE streaming, OpenAI + Mission 7 embeddings, SQLite WAL spend ledger', { timeout: 30000 }, async t => {
  const dir = mkTmp('chattering-gw-proxy-');
  const ANT_REAL_KEY = 'sk-ant-company-real-9999';
  const OAI_REAL_KEY = 'sk-openai-company-real-8888';

  let releaseChunk2 = null;
  const chunk2Gate = new Promise(r => { releaseChunk2 = r; });
  const observedUpstreamHeaders = { anthropic: null, openai: null };

  const antUpstream = await startServer((req, res) => {
    observedUpstreamHeaders.anthropic = { ...req.headers };
    if (req.headers['x-api-key'] !== ANT_REAL_KEY) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'bad anthropic key' } }));
    }
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', async () => {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
      });
      res.write('event: message_start\n');
      res.write('data: ' + JSON.stringify({
        type: 'message_start',
        message: {
          model: 'claude-sonnet-4-6',
          usage: {
            input_tokens: 100000,
            cache_read_input_tokens: 50000,
            cache_creation_input_tokens: 10000,
            output_tokens: 1,
          },
        },
      }) + '\n\n');
      res.write('event: content_block_delta\n');
      res.write('data: ' + JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'CHUNK_ONE ' } }) + '\n\n');

      // Wait until the downstream client confirms it received CHUNK_ONE!
      // This proves true zero-buffering SSE passthrough.
      await chunk2Gate;

      res.write('event: content_block_delta\n');
      res.write('data: ' + JSON.stringify({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'CHUNK_TWO' } }) + '\n\n');
      res.write('event: message_delta\n');
      res.write('data: ' + JSON.stringify({ type: 'message_delta', usage: { output_tokens: 20000 } }) + '\n\n');
      res.end();
    });
  });

  const oaiUpstream = await startServer((req, res) => {
    observedUpstreamHeaders.openai = { ...req.headers };
    if (req.headers.authorization !== 'Bearer ' + OAI_REAL_KEY) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: { message: 'bad openai key' } }));
    }
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      if (req.url === '/v1/embeddings') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          model: body.model || 'text-embedding-3-small',
          data: [{ index: 0, embedding: [0.6, 0.8, 0.0, 0.0] }],
          usage: { prompt_tokens: 50000, total_tokens: 50000 },
        }));
      }
      if (req.url === '/v1/chat/completions') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: ' + JSON.stringify({ model: 'gpt-5.4', choices: [{ delta: { content: 'hi' } }] }) + '\n\n');
        res.write('data: ' + JSON.stringify({ model: 'gpt-5.4', choices: [], usage: { prompt_tokens: 40000, completion_tokens: 10000 } }) + '\n\n');
        res.write('data: [DONE]\n\n');
        return res.end();
      }
      res.writeHead(404);
      res.end('{}');
    });
  });

  const vault = createAiGatewayVault({ dataDir: dir });
  vault.setProviderSecret('anthropic', ANT_REAL_KEY, { label: 'Anthropic Pool' });
  vault.setProviderSecret('openai', OAI_REAL_KEY, { label: 'OpenAI Pool' });

  const cfg = gw.normalizeAiGatewayConfig({
    enabled: true,
    providers: {
      anthropic: { id: 'anthropic', type: 'anthropic', baseUrl: antUpstream.url, enabled: true },
      openai: { id: 'openai', type: 'openai', baseUrl: oaiUpstream.url + '/v1', enabled: true },
    },
    billingPolicy: { defaultMode: 'company-pool' },
  });

  const proxy = createAiGatewayProxy({
    dataDir: dir,
    vault,
    getConfig: () => cfg,
  });

  t.after(async () => {
    await proxy.close();
    await antUpstream.close();
    await oaiUpstream.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const gwUrl = await proxy.url();
  const { token, grant } = proxy.issueGrant({
    userId: 'u_alice',
    userName: 'Alice',
    projectId: 'payments',
    groups: ['engineering', 'backend'],
    runId: 'run_stream_1',
    harness: 'claude',
  });
  assert.ok(token.startsWith('cgw_'));
  assert.equal(JSON.stringify(grant).includes(token), false, 'public grant metadata never leaks raw cgw_ token');

  // 1. Anthropic zero-buffering SSE streaming test
  const antResp = await fetch(`${gwUrl}/p/anthropic/v1/messages`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': token,
    },
    body: JSON.stringify({ model: 'claude-sonnet-4-6', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(antResp.status, 200);
  const reader = antResp.body.getReader();
  const decoder = new TextDecoder();
  let accumulated = '';
  let released = false;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    accumulated += decoder.decode(value, { stream: true });
    if (!released && accumulated.includes('CHUNK_ONE')) {
      // Chunk 1 reached client BEFORE upstream even emitted chunk 2!
      released = true;
      releaseChunk2();
    }
  }
  assert.equal(released, true, 'CHUNK_ONE streamed to client before upstream sent CHUNK_TWO');
  assert.ok(accumulated.includes('CHUNK_TWO'));
  assert.equal(accumulated.includes(ANT_REAL_KEY), false, 'real upstream key never leaked to client');
  assert.equal(observedUpstreamHeaders.anthropic['x-api-key'], ANT_REAL_KEY);
  assert.equal(JSON.stringify(observedUpstreamHeaders.anthropic).includes(token), false, 'cgw_ placeholder never reaches upstream');

  // 2. OpenAI SSE streaming test
  const oaiResp = await fetch(`${gwUrl}/p/openai/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ model: 'gpt-5.4', stream: true, messages: [{ role: 'user', content: 'yo' }] }),
  });
  assert.equal(oaiResp.status, 200);
  const oaiText = await oaiResp.text();
  assert.ok(oaiText.includes('"hi"'));
  assert.equal(observedUpstreamHeaders.openai.authorization, 'Bearer ' + OAI_REAL_KEY);
  assert.equal(JSON.stringify(observedUpstreamHeaders.openai).includes(token), false);

  // 3. Mission 7 ai-service-providers.js drop-in test!
  const m7Cfg = gw.buildAiServicesGatewayConfig({ gatewayUrl: gwUrl, grantToken: token, providers: cfg.providers });
  const embRes = await aiServiceProviders.embedTexts({
    ...m7Cfg,
    model: 'text-embedding-3-small',
  }, ['startup gateway test']);
  assert.equal(embRes.vectors.length, 1);
  assert.equal(embRes.dim, 4);

  // Give async post-response ledger write a tick to commit
  await new Promise(r => setTimeout(r, 50));

  // 4. Verify SQLite WAL spend ledger recorded all 3 calls across person, project, groups & models
  const summary = proxy.getSpendSummary();
  assert.equal(summary.totals.requests, 3);
  assert.equal(summary.totals.blocked, 0);
  assert.ok(summary.totals.costUsd > 0.7, `expected accurate USD cost > 0.70, got ${summary.totals.costUsd}`);
  assert.equal(summary.byPerson[0].userId, 'u_alice');
  assert.equal(summary.byProject[0].projectId, 'payments');
  assert.deepEqual(summary.byGroup.map(g => g.groupId).sort(), ['backend', 'engineering']);
  assert.equal(summary.byProvider.length, 2);
});

test('Mid-run budget cutoff (80% soft warning -> 100% 429 BUDGET_EXCEEDED + onRunTrip) and runaway loop circuit breakers', { timeout: 30000 }, async t => {
  const dir = mkTmp('chattering-gw-breakers-');
  const REAL_KEY = 'sk-openai-breaker-test-7777';
  let upstreamHits = 0;
  let forceStatus = 200;

  const upstream = await startServer((req, res) => {
    upstreamHits++;
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      if (forceStatus !== 200) {
        res.writeHead(forceStatus, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'upstream overloaded' } }));
      }
      // Each call reports 100k input + 40k output on gpt-5.4:
      // 100k * $2.50/1M = $0.25 + 40k * $10/1M = $0.40 => $0.65 per call!
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        model: 'gpt-5.4',
        choices: [{ message: { role: 'assistant', content: 'ok' } }],
        usage: { prompt_tokens: 100000, completion_tokens: 40000 },
      }));
    });
  });

  const vault = createAiGatewayVault({ dataDir: dir });
  vault.setProviderSecret('openai', REAL_KEY);

  let cfg = gw.normalizeAiGatewayConfig({
    enabled: true,
    providers: {
      openai: { id: 'openai', type: 'openai', baseUrl: upstream.url + '/v1', enabled: true },
    },
    budgets: {
      defaultPerson: { dailyUsd: 1.00, monthlyUsd: 50.00 },
    },
    circuitBreakers: {
      enabled: true,
      softWarnPct: 60, // 0.65 / 1.00 = 65% triggers soft warning on call #1!
      maxRunUsd: 10,
      maxRunRequests: 50,
      maxRequestsPerMinute: 30,
      maxIdenticalErrors: 3,
      maxRapidIdenticalRequests: 3,
    },
  });

  const alerts = [];
  const trips = [];
  const proxy = createAiGatewayProxy({
    dataDir: dir,
    vault,
    getConfig: () => cfg,
    onAlert: ev => alerts.push(ev),
    onRunTrip: info => trips.push(info),
  });

  t.after(async () => {
    await proxy.close();
    await upstream.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const gwUrl = await proxy.url();

  // --- Scenario A: Soft warning at >=60%, hard cutoff at 100% mid-run ---
  const g1 = proxy.issueGrant({ userId: 'u_bob', userName: 'Bob', projectId: 'web', runId: 'run_budget_1', harness: 'codex' });

  // Call 1 ($0.65 of $1.00 = 65% -> succeeds + fires soft warning!)
  const r1 = await fetch(`${gwUrl}/p/openai/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${g1.token}` },
    body: JSON.stringify({ model: 'gpt-5.4', messages: [{ role: 'user', content: 'step 1' }] }),
  });
  assert.equal(r1.status, 200);
  await new Promise(r => setTimeout(r, 30));
  assert.equal(alerts.some(a => a.severity === 'warning' && a.code === 'BUDGET_SOFT_WARN'), true, 'soft warning fired');
  assert.equal(trips.length, 0);

  // Call 2 ($1.30 of $1.00 -> completes in-flight, proactively trips run!)
  const r2 = await fetch(`${gwUrl}/p/openai/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${g1.token}` },
    body: JSON.stringify({ model: 'gpt-5.4', messages: [{ role: 'user', content: 'step 2' }] }),
  });
  assert.equal(r2.status, 200);
  await new Promise(r => setTimeout(r, 30));
  assert.equal(trips.length, 1, 'proactive mid-run trip fired after spend crossed 100%');
  assert.equal(trips[0].code, 'BUDGET_EXCEEDED');
  assert.equal(trips[0].runId, 'run_budget_1');

  // Call 3 -> refused IMMEDIATELY with 429 BUDGET_EXCEEDED without touching upstream!
  const hitsBefore = upstreamHits;
  const r3 = await fetch(`${gwUrl}/p/openai/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${g1.token}` },
    body: JSON.stringify({ model: 'gpt-5.4', messages: [{ role: 'user', content: 'step 3' }] }),
  });
  assert.equal(r3.status, 429);
  const body3 = await r3.json();
  assert.equal(body3.error.code, 'BUDGET_EXCEEDED');
  assert.equal(upstreamHits, hitsBefore, 'blocked 429 must NEVER forward to upstream');

  // --- Scenario B: Runaway identical-request loop -> 429 RUNAWAY_LOOP_TRIPPED ---
  const g2 = proxy.issueGrant({ userId: 'u_carol', userName: 'Carol', projectId: 'web', runId: 'run_loop_req', harness: 'pi' });
  const samePayload = JSON.stringify({ model: 'gpt-5.4', messages: [{ role: 'user', content: 'infinite loop prompt' }] });
  // Raise Carol's personal budget so we specifically test runaway-loop breaker
  cfg = gw.normalizeAiGatewayConfig({ ...cfg, budgets: { defaultPerson: { dailyUsd: 100 } } });

  const l1 = await fetch(`${gwUrl}/p/openai/v1/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${g2.token}` }, body: samePayload });
  assert.equal(l1.status, 200);
  const l2 = await fetch(`${gwUrl}/p/openai/v1/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${g2.token}` }, body: samePayload });
  assert.equal(l2.status, 200);
  const hitsBeforeLoop = upstreamHits;
  const l3 = await fetch(`${gwUrl}/p/openai/v1/chat/completions`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${g2.token}` }, body: samePayload });
  assert.equal(l3.status, 429);
  const loopBody = await l3.json();
  assert.equal(loopBody.error.code, 'RUNAWAY_LOOP_TRIPPED');
  assert.equal(upstreamHits, hitsBeforeLoop, 'runaway loop blocked before upstream');

  // --- Scenario C: Identical upstream error loop -> 429 RUNAWAY_LOOP_TRIPPED ---
  forceStatus = 500;
  const g3 = proxy.issueGrant({ userId: 'u_dave', userName: 'Dave', runId: 'run_loop_err', harness: 'claude' });
  for (let i = 0; i < 3; i++) {
    const er = await fetch(`${gwUrl}/p/openai/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${g3.token}` },
      body: JSON.stringify({ model: 'gpt-5.4', messages: [{ role: 'user', content: `try ${i}` }] }),
    });
    assert.equal(er.status, 500);
  }
  await new Promise(r => setTimeout(r, 30));
  const hitsBeforeErrCut = upstreamHits;
  const er4 = await fetch(`${gwUrl}/p/openai/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${g3.token}` },
    body: JSON.stringify({ model: 'gpt-5.4', messages: [{ role: 'user', content: 'try 4' }] }),
  });
  assert.equal(er4.status, 429);
  assert.equal((await er4.json()).error.code, 'RUNAWAY_LOOP_TRIPPED');
  assert.equal(upstreamHits, hitsBeforeErrCut);
});

test('Instant grant revocation, provider allowlist, and WebSocket upgrade passthrough (Codex)', { timeout: 30000 }, async t => {
  const dir = mkTmp('chattering-gw-ws-');
  const REAL_KEY = 'sk-codex-ws-real-5555';
  let wsAuthSeen = '';
  let wsSocketClosedOnUpstream = false;

  const upstream = await startServer(
    (req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    },
    (req, socket) => {
      wsAuthSeen = String(req.headers.authorization || '');
      if (wsAuthSeen !== 'Bearer ' + REAL_KEY) {
        socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        return;
      }
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        'Sec-WebSocket-Accept: fake-accept\r\n\r\n'
      );
      socket.on('data', d => {
        socket.write(Buffer.concat([Buffer.from('ECHO:'), d]));
      });
      socket.on('end', () => { socket.end(); });
      socket.on('close', () => { wsSocketClosedOnUpstream = true; });
    }
  );

  const vault = createAiGatewayVault({ dataDir: dir });
  vault.setProviderSecret('openai', REAL_KEY);
  const cfg = gw.normalizeAiGatewayConfig({
    enabled: true,
    providers: {
      openai: { id: 'openai', type: 'openai', baseUrl: upstream.url + '/v1', enabled: true },
      anthropic: { id: 'anthropic', type: 'anthropic', baseUrl: upstream.url, enabled: true },
    },
  });

  const proxy = createAiGatewayProxy({ dataDir: dir, vault, getConfig: () => cfg });
  t.after(async () => {
    await proxy.close();
    await upstream.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const gwUrl = await proxy.url();
  const { token, grant } = proxy.issueGrant({
    userId: 'u_codex',
    runId: 'run_ws_1',
    harness: 'codex',
    allowedProviders: ['openai'],
  });

  // Disallowed provider -> 403 PROVIDER_FORBIDDEN
  const forb = await fetch(`${gwUrl}/p/anthropic/v1/messages`, {
    method: 'POST',
    headers: { 'x-api-key': token },
    body: '{}',
  });
  assert.equal(forb.status, 403);
  assert.equal((await forb.json()).error.code, 'PROVIDER_FORBIDDEN');

  // Raw WebSocket upgrade through proxy swaps cgw_ -> REAL_KEY and splices tunnel
  const wsResult = await new Promise((resolve, reject) => {
    const client = net.connect(proxy.port, '127.0.0.1', () => {
      client.write(
        `GET /p/openai/v1/responses HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${proxy.port}\r\n` +
        `Upgrade: websocket\r\n` +
        `Connection: Upgrade\r\n` +
        `Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
        `Sec-WebSocket-Version: 13\r\n` +
        `Authorization: Bearer ${token}\r\n\r\n`
      );
    });
    let stage = 'handshake';
    let buf = '';
    client.on('data', chunk => {
      const s = chunk.toString('utf8');
      buf += s;
      if (stage === 'handshake' && buf.includes('\r\n\r\n')) {
        assert.ok(buf.startsWith('HTTP/1.1 101 Switching Protocols'), 'upgrade succeeded');
        stage = 'echo';
        buf = '';
        client.write('PING_CODEX');
      } else if (stage === 'echo' && buf.includes('ECHO:PING_CODEX')) {
        resolve({ client, echoed: buf });
      }
    });
    client.on('error', reject);
  });

  assert.equal(wsAuthSeen, 'Bearer ' + REAL_KEY);

  // Instant revocation destroys the live WebSocket tunnel AND blocks future HTTP calls!
  const clientClosed = new Promise(r => wsResult.client.once('close', r));
  proxy.revokeGrant(grant.grantId, 'admin_revoked');
  await clientClosed;
  await new Promise(r => setTimeout(r, 30));
  assert.equal(wsSocketClosedOnUpstream, true, 'revoking grant closes active upstream WS socket');

  const afterRevoke = await fetch(`${gwUrl}/p/openai/v1/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: '{}',
  });
  assert.equal(afterRevoke.status, 401);
  assert.equal((await afterRevoke.json()).error.code, 'GRANT_INVALID');
});
