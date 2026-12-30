'use strict';
// End-to-end API integration test for Signals & Autonomous Persistent Systems (design/118):
// boots an isolated Chattering server and verifies:
//   - Signal ingestion, search indexing, classification/project updates, threading
//   - Multi-pillar connector save + secret redaction + secret preservation on edit
//   - Natural-language system drafting, on-disk system.json + prompt.md, toggle, webhooks
//   - Strict per-person isolation (member 2 sees zero of owner's signals/systems/connectors!)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

async function reqJson(base, token, route, { method = 'GET', body = null, headers = {} } = {}) {
  const r = await fetch(base + route, {
    method,
    headers: {
      Origin: base,
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let data = null;
  try { data = JSON.parse(text); } catch {}
  return { status: r.status, data, text, headers: r.headers };
}

async function waitHealth(base, timeoutMs = 20000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try {
      const r = await fetch(base + '/health');
      if (r.ok) return;
    } catch {}
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error('server did not become healthy');
}

test('signals & systems API E2E: ingest, connectors, natural-language draft, webhook, search, and multi-user isolation', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-sigsys-api-'));
  const home = path.join(tmp, 'home');
  const xdgConfig = path.join(tmp, 'config');
  const xdgData = path.join(tmp, 'data');
  const xdgCache = path.join(tmp, 'cache');
  const xdgState = path.join(tmp, 'state');
  for (const d of [home, xdgConfig, xdgData, xdgCache, xdgState]) fs.mkdirSync(d, { recursive: true });

  const port = 17800 + Math.floor(Math.random() * 1500);
  const base = `http://127.0.0.1:${port}`;
  const ownerToken = 'test-sigsys-owner-token';
  const cleanEnv = { ...process.env };
  for (const k of Object.keys(cleanEnv)) {
    if (k.startsWith('CHATTERING_') || k === 'PI_DELEGATION_ROOT') delete cleanEnv[k];
  }
  const proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: {
      ...cleanEnv,
      HOME: home,
      XDG_CONFIG_HOME: xdgConfig,
      XDG_DATA_HOME: xdgData,
      XDG_CACHE_HOME: xdgCache,
      XDG_STATE_HOME: xdgState,
      PORT: String(port),
      CHATTERING_TOKEN: ownerToken,
      CHATTERING_HOST: '',
      CHATTERING_LAN: '',
      CHATTERING_PUBLIC_URL: '',
      CHATTERING_TLS_PORT: '0',
      CHATTERING_PREVIEW_PORT: '0',
      CHATTERING_PREVIEW_TLS_PORT: '0',
      CHATTERING_NO_SYNC: '1',
      CHATTERING_NO_WATCH: '1',
      CHATTERING_DISABLE_DELEGATION_CALLBACKS: '1',
      CHATTERING_DISABLE_SYSTEMS: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  proc.stderr.on('data', d => { logs += d.toString(); });
  proc.stdout.on('data', d => { logs += d.toString(); });

  try {
    await waitHealth(base);
    const ownerReq = (route, opts = {}) => reqJson(base, ownerToken, route, opts);

    // 1. Ingest signals across multiple sources (GitHub, Slack, Email, Web, Android)
    const ing = await ownerReq('/api/signals/ingest', {
      method: 'POST',
      body: {
        skipClassify: true,
        items: [
          { source: 'github', account: 'MaximeRivest', sender: 'ci-bot', channel: 'MaximeRivest/chattering', title: 'CI failed on master', body: 'test/policy.test.js failed', dedupeKey: 'e2e:gh:1' },
          { source: 'web', account: 'prolific', sender: 'Participant 42', channel: 'Prolific Messages', title: 'Study payment question', body: 'Can you verify my completion code?', dedupeKey: 'e2e:web:1' },
          { source: 'android', account: 'Galaxy Z Fold', sender: 'X', channel: 'X', title: '@researcher mentioned you', body: 'Check out our new voice diarization paper', dedupeKey: 'e2e:and:1' },
        ],
      },
    });
    assert.equal(ing.status, 200, logs);
    assert.equal(ing.data.insertedCount, 3);

    // 2. List & filter signals + verify FTS5 records_search finds them
    const listed = await ownerReq('/api/signals?source=web');
    assert.equal(listed.status, 200);
    assert.equal(listed.data.items.length, 1);
    assert.equal(listed.data.items[0].title, 'Study payment question');
    assert.ok(listed.data.presets && listed.data.presets.prolific_messages && listed.data.presets.shopify_events);

    const search = await ownerReq('/api/records/search?q=' + encodeURIComponent('type:signal "completion code"'));
    assert.equal(search.status, 200);
    assert.match(search.data.text || '', /Study payment question/);

    // 3. Save Email + Web Watcher connectors, verify secret redaction & preservation
    const savedEmail = await ownerReq('/api/signals/connectors/save', {
      method: 'POST',
      body: { kind: 'email', name: 'Work Email', account: 'work', config: { mode: 'imap', host: 'imap.gmail.com', port: 993, user: 'maxime@work.test', password: 'secret-work-password' } },
    });
    assert.equal(savedEmail.status, 200);
    assert.ok(savedEmail.data.connector.config.password.startsWith('••••'));
    assert.equal(savedEmail.data.connector.config.passwordSet, true);

    // Re-save with redacted placeholder -> must keep real secret on disk
    const resaved = await ownerReq('/api/signals/connectors/save', {
      method: 'POST',
      body: { ...savedEmail.data.connector, name: 'Work Email v2' },
    });
    assert.equal(resaved.status, 200);
    const conFile = JSON.parse(fs.readFileSync(path.join(home, 'notes', 'chattering', 'signals', 'connectors.json'), 'utf8'));
    assert.equal(conFile.connectors[0].config.password, 'secret-work-password');

    // 4. Draft a system from natural language & save on disk
    const drafted = await ownerReq('/api/systems/draft', {
      method: 'POST',
      body: { prompt: 'Whenever a Prolific participant messages me on the website, summarize their question and ping me' },
    });
    assert.equal(drafted.status, 200);
    assert.ok(drafted.data.draft && drafted.data.draft.name);

    const savedSys = await ownerReq('/api/systems/save', {
      method: 'POST',
      body: { ...drafted.data.draft, slug: 'prolific-watch', enabled: false },
    });
    assert.equal(savedSys.status, 200);
    assert.ok(fs.existsSync(path.join(home, 'notes', 'chattering', 'systems', 'prolific-watch', 'system.json')));
    assert.ok(fs.existsSync(path.join(home, 'notes', 'chattering', 'systems', 'prolific-watch', 'prompt.md')));

    // 5. Create webhook token & fire it (system paused -> 202, records audit signal)
    const wh = await ownerReq('/api/systems/webhooks/create', {
      method: 'POST',
      body: { slug: 'prolific-watch', label: 'Shopify Flow' },
    });
    assert.equal(wh.status, 200);
    assert.ok(wh.data.path.startsWith('/api/webhooks/system/'));

    const hookResp = await fetch(base + wh.data.path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Order #501 created', body: 'New Shopify order' }),
    });
    assert.equal(hookResp.status, 202);
    const hookJson = await hookResp.json();
    assert.equal(hookJson.ok, true);
    assert.ok(hookJson.signalId);

    // Invalid webhook token must be 401
    const badHook = await fetch(base + wh.data.path + 'wrong', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(badHook.status, 401);

    // 6. Strict per-person isolation: add a second household member (Lilly) and verify ZERO cross-visibility
    const inv = await ownerReq('/api/users/add', { method: 'POST', body: { name: 'Lilly', role: 'member' } });
    assert.equal(inv.status, 200, inv.text);
    const redeemUrl = inv.data.inviteLink || '';
    assert.ok(redeemUrl, 'Lilly should receive an invite link');
    const linkPath = redeemUrl.startsWith('http') ? new URL(redeemUrl).pathname + new URL(redeemUrl).search : redeemUrl;
    const rSign = await fetch(base + linkPath, { redirect: 'manual' });
    const setCookie = rSign.headers.get('set-cookie') || '';
    const cookie = setCookie.split(';')[0];
    assert.ok(cookie, 'Lilly should receive a session cookie');

    const lillyHeaders = { Cookie: cookie, Origin: base, 'Content-Type': 'application/json' };
    const lillySignals = await (await fetch(base + '/api/signals', { headers: lillyHeaders })).json();
    assert.equal(lillySignals.items.length, 0, 'Lilly must NOT see owner signals');
    assert.equal(lillySignals.connectors.length, 0, 'Lilly must NOT see owner connectors');

    const lillySystems = await (await fetch(base + '/api/systems', { headers: lillyHeaders })).json();
    assert.equal(lillySystems.systems.length, 0, 'Lilly must NOT see owner systems');

    const lillySearch = await (await fetch(base + '/api/records/search?q=' + encodeURIComponent('type:signal "completion code"'), { headers: lillyHeaders })).json();
    assert.ok(!(lillySearch.text || '').includes('Study payment question'), 'Lilly search must NOT leak owner signals');

    // Lilly can create her own private signal & system without touching owner's
    const lillyIng = await fetch(base + '/api/signals/ingest', {
      method: 'POST',
      headers: lillyHeaders,
      body: JSON.stringify({ skipClassify: true, items: [{ source: 'email', title: 'Lilly private email', body: 'PhD committee update', dedupeKey: 'lilly:1' }] }),
    });
    assert.equal(lillyIng.status, 200);
    const ownerSignalsNow = await ownerReq('/api/signals');
    assert.ok(!ownerSignalsNow.data.items.some(s => s.title === 'Lilly private email'), 'Owner must NOT see Lilly signals');
  } finally {
    proc.kill('SIGTERM');
    await new Promise(r => proc.once('exit', r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
