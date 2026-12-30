'use strict';
// Opt-in Real-Subscription, Multi-Account & Cross-Harness Delegation E2E Smoke Suite.
//
// Skipped by default so standard offline `node --test` remains instant and free.
// Run manually to prove real subscriptions, real CLIs, real cross-harness delegation,
// and real Trace Studio / Context Inspector vertical zoom on this machine:
//
//   CHATTERING_LIVE_TESTS=1 node --test v2/test/live-harness-e2e.test.js
//
// Optional filters:
//   CHATTERING_LIVE_HARNESSES=claude,codex,agy,pi,muse
//   CHATTERING_LIVE_ACCOUNTS=default,bigspin,personal-me,agy-bigspin
//   CHATTERING_LIVE_MAX_CONNS=10

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { startApp } = require('../brain/main.js');

const ENABLED = process.env.CHATTERING_LIVE_TESTS === '1';
const SKIP_REASON = !ENABLED
  ? 'Set CHATTERING_LIVE_TESTS=1 to run live CLI/subscription/delegation verification'
  : false;

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitForNodeDone(base, headers, convId, nodeId, timeoutMs = 90_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const r = await fetch(`${base}/api/v2/conversations/${encodeURIComponent(convId)}`, { headers });
    if (r.ok) {
      const snap = await r.json();
      const node = (snap.nodes || []).find(n => n.id === nodeId);
      if (node && ['completed', 'failed', 'cancelled', 'incomplete'].includes(node.status)) {
        return { node, snap };
      }
    }
    await sleep(400);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for node ${nodeId} in ${convId}`);
}

function pickModelForConn(conn) {
  const models = Array.isArray(conn.models) ? conn.models : [];
  if (conn.id === 'claude') {
    const haiku = models.find(m => /haiku/i.test(m.id));
    if (haiku) return haiku;
  }
  if (conn.id === 'pi') {
    if (process.env.CHATTERING_LIVE_PI_MODEL) {
      const want = process.env.CHATTERING_LIVE_PI_MODEL;
      return models.find(m => m.id === want) || { id: want, label: want };
    }
    const preferred = models.find(m => /^claude-code\/.*haiku/i.test(m.id))
      || models.find(m => /^openai-codex\//i.test(m.id))
      || models.find(m => /^claude-code\//i.test(m.id))
      || models.find(m => /haiku|mini|flash|nano/i.test(m.id) && /anthropic|openai|google|claude-code/i.test(m.id));
    if (preferred) return preferred;
  }
  if (conn.defaultModelId) {
    const hit = models.find(m => m.id === conn.defaultModelId);
    if (hit) return hit;
  }
  return models[0] || { id: conn.defaultModelId || null, label: conn.accountLabel || conn.id };
}

test('Live E2E: real subscriptions across harnesses, vertical zoom (Context + Trace Studio), cross-harness delegation, and clean abort', {
  skip: SKIP_REASON,
  timeout: 420_000,
}, async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-live-e2e-data-'));
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-live-e2e-ws-'));
  fs.writeFileSync(path.join(workDir, 'README.md'), '# Live Smoke Workspace\nMagic token: SMOKE_42\n');
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  const app = await startApp({
    port: 0,
    host: '127.0.0.1',
    dataDir,
    skipImportScan: true,
    requireTokenOnLocalhost: true,
  });
  t.after(() => app.stop());

  const base = `http://127.0.0.1:${app.port}`;
  const headers = { Authorization: `Bearer ${app.token}`, 'Content-Type': 'application/json' };
  const api = async (method, p, body) => {
    const r = await fetch(`${base}${p}`, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };

  // 1. Live discovery
  const agentsRes = await api('GET', `/api/v2/agents?cwd=${encodeURIComponent(workDir)}`);
  assert.equal(agentsRes.status, 200);
  const allConns = agentsRes.body.connections || [];
  assert.ok(allConns.length >= 1, 'discovered at least one harness');

  const harnessFilter = process.env.CHATTERING_LIVE_HARNESSES
    ? new Set(process.env.CHATTERING_LIVE_HARNESSES.split(',').map(s => s.trim().toLowerCase()).filter(Boolean))
    : null;
  const accountFilter = process.env.CHATTERING_LIVE_ACCOUNTS
    ? new Set(process.env.CHATTERING_LIVE_ACCOUNTS.split(',').map(s => s.trim()).filter(Boolean))
    : null;
  const maxConns = Math.max(1, Number(process.env.CHATTERING_LIVE_MAX_CONNS) || 12);

  const selected = allConns
    .filter(c => c.available)
    .filter(c => !harnessFilter || harnessFilter.has(c.id))
    .filter(c => !accountFilter || accountFilter.has(c.account || 'default'))
    .slice(0, maxConns);

  assert.ok(selected.length >= 1, 'at least one available connection matches live test filters');

  const results = [];

  // 2. Real minimal turn + vertical zoom (Context Inspector + Trace Studio) for each selected harness/account
  for (const conn of selected) {
    const tag = crypto.randomBytes(3).toString('hex').toUpperCase();
    const expected = `LIVE_OK_${tag}`;
    const runOne = async chosenModel => {
      const created = await api('POST', '/api/v2/conversations', {
        title: `Live Smoke ${conn.connectionId}`,
        cwd: workDir,
        projectId: 'live-smoke',
      });
      assert.equal(created.status, 201);
      const convId = created.body.conversation.id;

      const sent = await api('POST', `/api/v2/conversations/${convId}/send`, {
        text: `Reply with ONLY the exact text "${expected}". Do not call any tools or add explanation.`,
        accessMode: 'look',
        targets: [{
          agentId: conn.id,
          accountId: conn.account || 'default',
          modelId: chosenModel.id,
          modelLabel: chosenModel.label || chosenModel.id || conn.accountLabel,
          effort: 'quick',
        }],
      });
      assert.equal(sent.status, 200, `${conn.connectionId} send accepted`);
      const nodeId = sent.body.assistantNodes[0].id;
      const { node } = await waitForNodeDone(base, headers, convId, nodeId, 90_000);
      return { convId, node, chosenModel };
    };

    let attempt = await runOne(pickModelForConn(conn));
    // If the default model hit a transient 503 capacity error and this account has another model, retry once on it.
    if (attempt.node.status === 'failed' && /\b(503|no capacity|high traffic|overloaded)\b/i.test(attempt.node.errorText || '')) {
      const altModel = (conn.models || []).find(m => m && m.id && m.id !== attempt.chosenModel.id);
      if (altModel) {
        attempt = await runOne(altModel);
      }
    }
    const { convId, node, chosenModel } = attempt;

    // Record result & assert clean completion
    const ok = node.status === 'completed' && node.text.includes(expected);

    // Verify 1-foot vertical zoom: Context Inspector + Trace Studio on the real native session
    const ctxRes = await api('GET', `/api/v2/conversations/${convId}/context-inspect`);
    const traceRes = await api('GET', `/api/v2/conversations/${convId}/trace`);
    const traceObj = (traceRes.body && traceRes.body.trace) || {};

    results.push({
      connectionId: conn.connectionId,
      modelId: chosenModel.id,
      status: node.status,
      ok,
      matchedToken: node.text.includes(expected),
      errorText: node.errorText || null,
      textPreview: (node.text || '').slice(0, 120),
      contextStatus: ctxRes.status,
      traceStatus: traceRes.status,
      traceCalls: Array.isArray(traceObj.calls) ? traceObj.calls.length : 0,
      wireFidelity: (traceObj.fidelity && (traceObj.fidelity.badge || traceObj.fidelity.level)) || null,
    });
  }

  // 3. Real cross-harness 1-hop delegation + child trace inspection (when >= 2 distinct harnesses succeeded)
  const distinctHarnesses = [];
  const seenH = new Set();
  for (const c of selected) {
    const r = results.find(x => x.connectionId === c.connectionId);
    if (r && r.ok && !seenH.has(c.id)) {
      seenH.add(c.id);
      distinctHarnesses.push(c);
    }
  }
  let delegationResult = null;
  if (process.env.CHATTERING_LIVE_DELEGATE !== '0' && distinctHarnesses.length >= 2) {
    const parentConn = distinctHarnesses[0];
    const childConn = distinctHarnesses[1];
    const childModel = pickModelForConn(childConn);
    const parentConv = (await api('POST', '/api/v2/conversations', {
      title: `Live Delegation ${parentConn.connectionId} -> ${childConn.connectionId}`,
      cwd: workDir,
      projectId: 'live-smoke',
    })).body.conversation;

    const delTag = crypto.randomBytes(3).toString('hex').toUpperCase();
    const delRes = await api('POST', '/api/v2/delegations', {
      parentConversationId: parentConv.id,
      parentAgentId: parentConn.id,
      title: `Cross-harness check on ${childConn.connectionId}`,
      role: 'Verifier',
      prompt: `Reply with ONLY the exact text "DEL_OK_${delTag}" without calling any tools.`,
      agent: childConn.id,
      account: childConn.account || 'default',
      model: childModel.id,
      effort: 'quick',
      access_mode: 'look',
      wait: true,
      timeoutSec: 90,
    });
    const readRes = delRes.status === 201
      ? await api('GET', `/api/v2/delegations/${delRes.body.delegation.id}/transcript`)
      : { status: 0, body: {} };
    const childTrace = delRes.status === 201
      ? await api('GET', `/api/v2/conversations/${delRes.body.delegation.childConversationId}/trace`)
      : { status: 0, body: {} };
    const childTraceObj = (childTrace.body && childTrace.body.trace) || {};
    delegationResult = {
      pair: `${parentConn.connectionId} -> ${childConn.connectionId}`,
      status: delRes.body && delRes.body.delegation ? delRes.body.delegation.status : `HTTP ${delRes.status}`,
      matched: Boolean(delRes.body && delRes.body.delegation && (delRes.body.delegation.resultSummary || '').includes(`DEL_OK_${delTag}`)),
      readStatus: readRes.status,
      childTraceStatus: childTrace.status,
      childTraceCalls: Array.isArray(childTraceObj.calls) ? childTraceObj.calls.length : 0,
      childWireFidelity: (childTraceObj.fidelity && (childTraceObj.fidelity.badge || childTraceObj.fidelity.level)) || null,
      errorText: delRes.body && delRes.body.delegation ? delRes.body.delegation.errorText : delRes.body.error,
    };
  }

  // Print full diagnostic summary BEFORE asserting so every harness/subscription outcome is visible!
  console.log('\nLive harness E2E summary:');
  for (const r of results) {
    console.log(`  - ${r.connectionId} (${r.modelId}): ${r.ok ? 'PASS' : 'FAIL'} [${r.status}] | ctx=${r.contextStatus} trace=${r.traceStatus} (${r.traceCalls} calls, ${r.wireFidelity || 'n/a'})${r.errorText ? ' | err: ' + r.errorText.slice(0, 140) : ''}`);
  }
  if (delegationResult) {
    console.log(`  - Delegation (${delegationResult.pair}): ${delegationResult.matched ? 'PASS' : 'FAIL'} [${delegationResult.status}] | read=${delegationResult.readStatus} trace=${delegationResult.childTraceStatus} (${delegationResult.childTraceCalls} calls, ${delegationResult.childWireFidelity || 'n/a'})`);
  }

  const failures = results.filter(r => !r.ok || r.contextStatus !== 200 || r.traceStatus !== 200 || r.traceCalls < 1);
  assert.equal(failures.length, 0, 'Some live harness checks failed:\n' + failures.map(f => `  ${f.connectionId} (${f.modelId}): status=${f.status} ctx=${f.contextStatus} trace=${f.traceStatus} calls=${f.traceCalls} err=${f.errorText || f.textPreview}`).join('\n'));
  if (delegationResult) {
    assert.equal(delegationResult.status, 'completed', `Cross-harness delegation failed: ${delegationResult.errorText || ''}`);
    assert.equal(delegationResult.matched, true, 'Cross-harness delegation output did not match expected token');
    assert.equal(delegationResult.readStatus, 200);
    assert.equal(delegationResult.childTraceStatus, 200);
    assert.ok(delegationResult.childTraceCalls >= 1, 'delegated child conversation has real inspectable Trace Studio calls');
  }
});
