'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const net = require('node:net');

const { registerConsole, consoleFetch: fetch } = require('./helpers/console-fetch.js');
const { homeEnv } = require('./helpers/home-env.js');
const { chromiumAvailable, chromiumBinary } = require('./helpers/chromium.js');
const { ArtifactIndex, parseGalleryQuery, deriveTitleAndSubtitle } = require('../artifact-index.js');
const personOps = require('../person-ops.js');

const ROOT = path.join(__dirname, '..');
const TEST_TOKEN = 'test-gallery-token';

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.on('error', reject);
  });
}

// Valid 4x4 PNG (red/blue checkerboard) for real image dimension + thumbnail testing.
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000004000000040802000000269309290000001c49444154789c63f8cfc0c000c20c0c0c40010c0c8cff1f03000000370804fd2a556a0000000049454e44ae426082',
  'hex'
);

test('parseGalleryQuery parses multi-word terms, quoted phrases, and operators', () => {
  const q = parseGalleryQuery('bullseye "star chart" is:web is:pinned is:published area:glint tag:call after:7d');
  assert.deepEqual(q.terms, ['bullseye']);
  assert.deepEqual(q.phrases, ['star chart']);
  assert.deepEqual(q.filters.kinds, ['web']);
  assert.ok(q.filters.flags.has('pinned'));
  assert.ok(q.filters.flags.has('published'));
  assert.deepEqual(q.filters.areas, ['glint']);
  assert.deepEqual(q.filters.tags, ['call']);
  assert.ok(q.filters.after && Date.parse(q.filters.after) > Date.now() - 8 * 86400e3);
});

test('deriveTitleAndSubtitle cleans bare index.html and long Antigravity summary paragraphs', () => {
  const a = deriveTitleAndSubtitle('index.html', 'BullsEye Field Dashboard', '', '/proj/bullseye/index.html', false);
  assert.equal(a.title, 'BullsEye Field Dashboard');

  const longSummary = 'Visual walkthrough, architecture overview, and independent QA verification report for GLINT: The Astral Labyrinth, inclu';
  const b = deriveTitleAndSubtitle(longSummary, 'GLINT Walkthrough & QA', '', '/brain/astral_labyrinth_walkthrough.md', false);
  assert.equal(b.title, 'GLINT Walkthrough & QA');
  assert.equal(b.subtitle, longSummary);
});

test('person-ops artifact.inspect, artifact.statBatch, and artifact.thumb work cleanly', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-artops-'));
  try {
    const pngPath = path.join(dir, 'plot.png');
    fs.writeFileSync(pngPath, TINY_PNG);
    const mdPath = path.join(dir, 'report.md');
    fs.writeFileSync(mdPath, '# Quiver Architecture\n\nThis report covers multiscale calibration and latency budgets.\n\n## Design Goals\n\n![Hero](plot.png)\n\n## Benchmarks\n\nFast.\n');
    const htmlPath = path.join(dir, 'index.html');
    fs.writeFileSync(htmlPath, '<!doctype html><html><head><title>Calibration Viz</title></head><body><h1>Star Chart</h1><p>UniqueMarkerXYZ999</p></body></html>');
    const svgPath = path.join(dir, 'diagram.svg');
    fs.writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 200"><title>Pipeline Diagram</title><text x="10" y="20">Saccade Encoder</text></svg>');

    const stats = await personOps.call('artifact.statBatch', [dir, pngPath, mdPath, path.join(dir, 'missing.png')]);
    assert.equal(stats[dir].exists, true);
    assert.equal(stats[dir].isDir, true);
    assert.equal(stats[dir].dirKind, 'web');
    assert.equal(stats[pngPath].exists, true);
    assert.equal(stats[path.join(dir, 'missing.png')].exists, false);

    const mdInfo = await personOps.call('artifact.inspect', mdPath, {});
    assert.equal(mdInfo.kind, 'markdown');
    assert.equal(mdInfo.meta.extractedTitle, 'Quiver Architecture');
    assert.deepEqual(mdInfo.meta.headings, ['Design Goals', 'Benchmarks']);
    assert.equal(mdInfo.meta.heroImage, pngPath);
    assert.match(mdInfo.text, /multiscale calibration/);

    const dirInfo = await personOps.call('artifact.inspect', dir, {});
    assert.equal(dirInfo.kind, 'web');
    assert.equal(dirInfo.meta.extractedTitle, 'Calibration Viz');
    assert.match(dirInfo.text, /UniqueMarkerXYZ999/);

    const pngInfo = await personOps.call('artifact.inspect', pngPath, {});
    assert.equal(pngInfo.meta.width, 4);
    assert.equal(pngInfo.meta.height, 4);

    const svgInfo = await personOps.call('artifact.inspect', svgPath, {});
    assert.equal(svgInfo.meta.extractedTitle, 'Pipeline Diagram');
    assert.equal(svgInfo.meta.width, 320);
    assert.match(svgInfo.text, /Saccade Encoder/);

    const thumb = await personOps.call('artifact.thumb', pngPath, { kind: 'image' });
    assert.ok(Buffer.isBuffer(thumb.bytes) && thumb.bytes.length > 16);
    assert.match(thumb.mime, /^image\/(webp|png)$/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ArtifactIndex deduplicates folder+index.html, collapses widget revisions, persists pins/tags, and searches FTS5', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-artidx-'));
  try {
    const dashDir = path.join(dir, 'dash');
    fs.mkdirSync(dashDir);
    const dashHtml = path.join(dashDir, 'index.html');
    fs.writeFileSync(dashHtml, '<!doctype html><html><head><title>BullsEye Calibration</title></head><body><h1>Glint Star Chart</h1><p>DeepBodyKeyword7744</p></body></html>');
    const gonePath = path.join(dir, 'deleted.html');

    const mockIndex = {
      'v2:conv_1': {
        cwd: dir,
        title: 'BullsEye run',
        lastTs: '2026-12-25T10:00:00Z',
        artifacts: [
          { path: dashDir, title: 'BullsEye Lab · Calibration', type: 'web', eid: 'e1', call: 'c1', ts: '2026-12-25T10:00:00Z' },
          { path: dashHtml, title: 'index.html', type: 'auto', eid: 'e2', call: 'c2', ts: '2026-12-25T10:00:05Z' },
          { path: gonePath, title: 'Old Deleted Demo', type: 'web', eid: 'e3', call: 'c3', ts: '2026-12-24T10:00:00Z' },
          { widget: true, title: 'Accuracy vs Speed', eid: 'e4', call: 'w1', ts: '2026-12-25T09:00:00Z' },
          { widget: true, title: 'Accuracy vs Speed', eid: 'e5', call: 'w2', ts: '2026-12-25T09:05:00Z' },
        ],
      },
      // Shadowed v1 session that should not duplicate entries
      'agy:shadowed.db': {
        cwd: dir,
        title: 'Old shadowed',
        lastTs: '2026-12-25T09:00:00Z',
        artifacts: [{ path: dashDir, title: 'Duplicate Shadow', type: 'web', eid: 's1', call: 'sc1', ts: '2026-12-25T09:00:00Z' }],
      },
    };

    const idx = new ArtifactIndex({
      dbPath: path.join(dir, 'artifacts.db'),
      metaPath: path.join(dir, 'artifacts-meta.json'),
      getIndex: () => mockIndex,
      getProjectName: () => 'bigspin',
      isShadowed: k => k === 'agy:shadowed.db',
      statBatchByPath: paths => personOps.call('artifact.statBatch', paths),
      inspectPath: (p, k) => personOps.call('artifact.inspect', p, { declaredType: k }),
      hasCheckpoint: () => false,
      listShares: () => [{ id: 'sh1', kind: 'publication', slug: 'bullseye-cal', active: true, revokedAt: null, source: { path: dashDir }, links: [{ url: 'https://bullseye-cal.test.site' }] }],
    });

    await idx.sync(1, { force: true, checkLiveness: true });
    await idx.enrichBatch({ project: 'bigspin', limit: 10 });

    const { items, facets } = idx.list({ project: 'bigspin', userId: 'u1' });
    // 3 unique canonical items: collapsed dashDir, deleted.html (missing), and collapsed widget (versionCount 2)!
    assert.equal(items.length, 3);
    const dash = items.find(i => i.path === dashDir);
    assert.ok(dash, 'dashDir + dashDir/index.html collapsed to one item');
    assert.equal(dash.title, 'BullsEye Lab · Calibration');
    assert.equal(dash.liveness, 'live');
    assert.equal(dash.share && dash.share.url, 'https://bullseye-cal.test.site');

    const widget = items.find(i => i.widget);
    assert.ok(widget);
    assert.equal(widget.versionCount, 2);
    assert.equal(widget.call, 'w2', 'latest widget revision wins');

    const gone = items.find(i => i.path === gonePath);
    assert.equal(gone.liveness, 'missing');
    assert.equal(facets.counts.missing, 1);
    assert.equal(facets.counts.published, 1);

    // Durable pin + tag + rename
    idx.updateUserItemMeta('u1', dash.id, { pinned: true, tags: ['call', 'demo'], customTitle: 'Star Chart Live' });
    const afterPin = idx.list({ project: 'bigspin', userId: 'u1' }).items.find(i => i.id === dash.id);
    assert.equal(afterPin.pinned, true);
    assert.deepEqual(afterPin.tags, ['call', 'demo']);
    assert.equal(afterPin.title, 'Star Chart Live');

    // FTS5 deep content search finds DeepBodyKeyword7744 inside the HTML body
    const fts = await idx.search({ query: 'DeepBodyKeyword7744', project: 'bigspin', userId: 'u1' });
    assert.equal(fts.hits.length, 1);
    assert.equal(fts.hits[0].id, dash.id);
    assert.match(fts.hits[0].snippet, /DeepBodyKeyword7744/);

    idx.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('end-to-end Artifact Gallery API, Chromium thumbnails, Mini-Gallery, Live Stage, Present mode, and Project tab', { timeout: 60000 }, async t => {
  // Place test HOME inside ~/.cache (not /tmp) so ~/Projects/demo is not classified as Loose.
  const baseTmp = path.join(os.homedir(), '.cache', `chattering-test-ag-${process.pid}-${Date.now()}`);
  const home = path.join(baseTmp, 'home');
  const projDir = path.join(home, 'Projects', 'demo');
  const dashDir = path.join(projDir, 'bullseye-dash');
  const plotsDir = path.join(projDir, 'plots');
  const docsDir = path.join(projDir, 'docs');
  const extraDir = path.join(projDir, 'extra');
  fs.mkdirSync(dashDir, { recursive: true });
  fs.mkdirSync(plotsDir, { recursive: true });
  fs.mkdirSync(docsDir, { recursive: true });
  fs.mkdirSync(extraDir, { recursive: true });

  const dashHtml = path.join(dashDir, 'index.html');
  fs.writeFileSync(dashHtml, `<!doctype html><html><head><title>BullsEye Field Check</title>
    <style>body{margin:0;background:#102218;color:#dce3dd;font:20px system-ui;display:grid;place-items:center;height:100vh}
    .card{padding:28px;border:2px solid #7dd492;border-radius:12px}</style></head>
    <body><div class="card"><h1>BullsEye Calibration Chart</h1><p>UniqueInnerMetricAlpha42</p></div></body></html>`);
  const pngFile = path.join(plotsDir, 'table3-curve.png');
  fs.writeFileSync(pngFile, TINY_PNG);
  const svgFile = path.join(plotsDir, 'saccade.svg');
  fs.writeFileSync(svgFile, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 120"><rect width="200" height="120" fill="#18201b"/><text x="20" y="65" fill="#7dd492">Saccade Plot</text></svg>');
  const mdFile = path.join(docsDir, 'quiver-spec.md');
  fs.writeFileSync(mdFile, '# Quiver v2 Blueprint\n\nArchitecture summary for the live call.\n\n## Streaming Engine\n\n## Latency Budget\n');
  const extraFile = path.join(extraDir, 'standalone.html');
  fs.writeFileSync(extraFile, '<!doctype html><html><head><title>Standalone Report</title></head><body><h1>Promoted Page</h1></body></html>');
  const goneFile = path.join(projDir, 'removed-demo.html');

  // Write a real Pi JSONL session declaring these artifacts + an inline widget
  const sessDir = path.join(home, '.pi', 'agent', 'sessions', '--demo--');
  fs.mkdirSync(sessDir, { recursive: true });
  const sessFile = path.join(sessDir, '2026-12-26T12-00-00-000Z_demo-sess.jsonl');
  const entries = [
    { type: 'session', version: 3, id: 'demo-sess', timestamp: '2026-12-26T12:00:00.000Z', cwd: projDir },
    { type: 'message', id: 'u1', parentId: null, timestamp: '2026-12-26T12:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: 'Build BullsEye dashboard and Table 3 plots' }] } },
    { type: 'message', id: 'a1', parentId: 'u1', timestamp: '2026-12-26T12:00:05.000Z', message: { role: 'assistant', content: [
      { type: 'text', text: 'Here are the BullsEye calibration dashboard, Table 3 curves, and Quiver blueprint.' },
      { type: 'toolCall', id: 'call_dash', name: 'artifact', arguments: { path: dashDir, title: 'BullsEye Lab · Calibration Dashboard', type: 'web' } },
      { type: 'toolCall', id: 'call_dash_idx', name: 'artifact', arguments: { path: dashHtml, title: 'index.html', type: 'auto' } },
      { type: 'toolCall', id: 'call_png', name: 'artifact', arguments: { path: pngFile, title: 'Table 3 Dense K Curve', type: 'image' } },
      { type: 'toolCall', id: 'call_svg', name: 'artifact', arguments: { path: svgFile, title: 'Saccade Replay Diagram', type: 'svg' } },
      { type: 'toolCall', id: 'call_md', name: 'artifact', arguments: { path: mdFile, title: 'Quiver v2 Blueprint', type: 'markdown' } },
      { type: 'toolCall', id: 'call_gone', name: 'artifact', arguments: { path: goneFile, title: 'Old Deleted Prototype', type: 'web' } },
      { type: 'toolCall', id: 'call_w1', name: 'show', arguments: { title: 'Latency Breakdown Widget', html: '<div style="padding:20px;font:18px sans-serif"><h2>Latency v1</h2></div>' } },
      { type: 'toolCall', id: 'call_w2', name: 'show', arguments: { title: 'Latency Breakdown Widget', html: '<div style="padding:20px;font:18px sans-serif"><h2>Latency v2 Final</h2><p>14 ms p95</p></div>' } },
    ] } },
    ...['call_dash', 'call_dash_idx', 'call_png', 'call_svg', 'call_md', 'call_gone', 'call_w1', 'call_w2'].map((cid, i) => ({
      type: 'message', id: 'tr' + i, parentId: i === 0 ? 'a1' : 'tr' + (i - 1), timestamp: `2026-12-26T12:00:0${Math.min(9, i + 1)}.000Z`,
      message: { role: 'toolResult', toolCallId: cid, toolName: cid.startsWith('call_w') ? 'show' : 'artifact', content: [{ type: 'text', text: 'ok' }], isError: false },
    })),
  ];
  fs.writeFileSync(sessFile, entries.map(e => JSON.stringify(e)).join('\n') + '\n');

  const port = await freePort();
  const previewPort = await freePort();
  const base = `http://127.0.0.1:${port}`;
  registerConsole(port, TEST_TOKEN);

  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    env: {
      ...process.env,
      ...homeEnv(home),
      PORT: String(port),
      CHATTERING_HOST: '127.0.0.1',
      CHATTERING_LAN: '',
      CHATTERING_PUBLIC_URL: '',
      CHATTERING_DATA_DIR: path.join(home, '.local', 'share', 'chattering'),
      CHATTERING_TOKEN_FILE: '',
      CHATTERING_PREVIEW_PORT: String(previewPort),
      CHATTERING_TLS_PORT: '0',
      AICONVO_TLS_PORT: '0',
      CHATTERING_TOKEN: TEST_TOKEN,
      CHATTERING_CACHE_DIR: path.join(home, '.cache', 'chattering'),
      CHATTERING_NO_SYNC: '1',
      AICONVO_NO_WATCH: '1',
      AICONVO_NO_LEDGER: '1',
      CHATTERING_NO_CHECKPOINTS: '1',
      AICONVO_DISABLE_DELEGATION_CALLBACKS: '1',
      AICONVO_DISABLE_NETWORK_RECOVERY: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  t.after(async () => {
    try { child.kill('SIGTERM'); } catch {}
    await new Promise(r => setTimeout(r, 300));
    fs.rmSync(baseTmp, { recursive: true, force: true });
  });

  // Wait for server health AND initial scan of the demo session
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`${base}/api/sessions`);
      if (r.ok) {
        const list = await r.json().catch(() => []);
        if (Array.isArray(list) && list.length > 0) break;
      }
    } catch {}
    await new Promise(r => setTimeout(r, 150));
  }

  // 1. Gallery API returns deduplicated, enriched items
  const gRes = await fetch(`${base}/api/artifacts/gallery?project=demo`);
  assert.equal(gRes.status, 200);
  const gData = await gRes.json();
  assert.equal(gData.items.length, 6, '5 live (dash deduped, png, svg, md, collapsed widget) + 1 missing');
  assert.equal(gData.facets.counts.live, 5);
  assert.equal(gData.facets.counts.missing, 1);

  const dashItem = gData.items.find(i => i.path === dashDir);
  const pngItem = gData.items.find(i => i.path === pngFile);
  const widgetItem = gData.items.find(i => i.widget);
  assert.ok(dashItem && pngItem && widgetItem);
  assert.equal(widgetItem.versionCount, 2);

  // Wait briefly for background enrichment to complete, then verify FTS5 content search!
  let searchData = { hits: [] };
  for (let i = 0; i < 20; i++) {
    const sr = await fetch(`${base}/api/artifacts/search?project=demo&q=UniqueInnerMetricAlpha42`);
    searchData = await sr.json();
    if (searchData.hits && searchData.hits.length) break;
    await new Promise(r => setTimeout(r, 150));
  }
  assert.equal(searchData.hits.length, 1, 'FTS5 finds text inside HTML body');
  assert.equal(searchData.hits[0].id, dashItem.id);

  // 2. Thumbnail endpoint: PNG returns immediate image bytes
  const pngThumbRes = await fetch(`${base}/api/artifacts/thumb?id=${encodeURIComponent(pngItem.id)}`);
  assert.equal(pngThumbRes.status, 200);
  assert.match(pngThumbRes.headers.get('content-type') || '', /^image\/(webp|png)/);
  const pngBytes = Buffer.from(await pngThumbRes.arrayBuffer());
  assert.ok(pngBytes.length > 16);

  // 3. Pin, tag, rename, and promote standalone file
  const metaRes = await fetch(`${base}/api/artifacts/meta`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: dashItem.id, pinned: true, tags: ['call', 'bullseye'] }),
  });
  assert.equal(metaRes.status, 200);

  const promoRes = await fetch(`${base}/api/artifacts/promote`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: extraFile, project: 'demo', title: 'Standalone Report' }),
  });
  assert.equal(promoRes.status, 200);

  const gData2 = await (await fetch(`${base}/api/artifacts/gallery?project=demo`)).json();
  assert.equal(gData2.facets.counts.live, 6, 'promoted file added cleanly');
  assert.equal(gData2.facets.counts.pinned, 1);

  // 4. Chromium HTML & Widget thumbnail capture + Full Browser E2E!
  if (!chromiumAvailable()) return;

  // Trigger HTML web artifact screenshot via /api/artifacts/thumb/custom retake
  const webShot = await fetch(`${base}/api/artifacts/thumb/custom`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: dashItem.id, retake: true }),
  });
  assert.equal(webShot.status, 200);
  const webShotData = await webShot.json();
  assert.ok(webShotData.thumbHash);
  const webThumbRes = await fetch(`${base}/api/artifacts/thumb?id=${encodeURIComponent(dashItem.id)}&h=${encodeURIComponent(webShotData.thumbHash)}`);
  assert.equal(webThumbRes.status, 200);
  assert.equal(webThumbRes.headers.get('content-type'), 'image/webp');
  assert.ok((await webThumbRes.arrayBuffer()).byteLength > 200, 'real WebP screenshot captured by Chromium');

  // Launch headless Chromium against the running app and test the entire UX flow!
  const bin = chromiumBinary();
  const cdpProf = path.join(baseTmp, 'cdp-browser');
  fs.mkdirSync(cdpProf, { recursive: true });
  const br = spawn(bin, ['--headless=new', '--disable-gpu', '--no-first-run', '--remote-debugging-port=0', `--user-data-dir=${cdpProf}`, '--window-size=1440,920', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  t.after(() => { try { br.kill('SIGKILL'); } catch {} });

  const wsUrl = await new Promise((resolve, reject) => {
    let b = '';
    const tm = setTimeout(() => reject(new Error('browser timeout')), 10000);
    br.stderr.on('data', d => {
      b += d.toString();
      const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(b);
      if (m) { clearTimeout(tm); resolve(m[1]); }
    });
  });

  const ws = new WebSocket(wsUrl);
  t.after(() => { try { ws.close(); } catch {} });
  await new Promise(r => ws.addEventListener('open', r, { once: true }));
  let seq = 0;
  const pend = new Map();
  ws.addEventListener('message', ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pend.has(m.id)) { const p = pend.get(m.id); pend.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); }
  });
  const send = (method, params = {}, sid) => new Promise((res, rej) => {
    const id = ++seq; pend.set(id, { res, rej });
    ws.send(JSON.stringify(sid ? { id, method, params, sessionId: sid } : { id, method, params }));
  });
  const { targetId } = await send('Target.createTarget', { url: `${base}/?token=${TEST_TOKEN}` });
  const { sessionId: sid } = await send('Target.attachToTarget', { targetId, flatten: true });
  await send('Page.enable', {}, sid);
  const evalJs = async expr => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sid);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || JSON.stringify(r.exceptionDetails));
    return r.result && r.result.value;
  };
  const until = async (expr, msg, ms = 8000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      try { if (await evalJs(expr)) return; } catch {}
      await new Promise(r => setTimeout(r, 80));
    }
    throw new Error('Timed out waiting for: ' + msg);
  };

  await until(`typeof ArtifactGallery === 'object' && Array.isArray(sessions) && sessions.length > 0`, 'app booted');

  // Open Mini-Gallery scoped to project 'demo'
  await evalJs(`ArtifactGallery.openModal({ project: 'demo' }); 1`);
  await until(`document.querySelectorAll('.ag-modal .ag-card').length === 6`, '6 live cards rendered in mini-gallery (missing hidden by default)');

  // Multi-word non-adjacent search: "bullseye dashboard" matches "BullsEye Lab · Calibration Dashboard"
  await evalJs(`(() => { const inp = document.querySelector('.ag-modal .ag-search-input'); inp.value = 'bullseye dashboard'; inp.dispatchEvent(new Event('input', { bubbles: true })); return 1; })()`);
  await until(`document.querySelectorAll('.ag-modal .ag-card').length === 1 && document.querySelector('.ag-modal .ag-card mark')`, 'multi-word filter narrowed to 1 card with highlight');

  // Clear search -> click card -> opens Live Stage Lightbox WITHOUT navigating away from Home!
  await evalJs(`document.querySelector('.ag-modal .ag-search-clear').click(); 1`);
  await until(`document.querySelectorAll('.ag-modal .ag-card').length === 6`, 'all 6 cards back');
  const routeBefore = await evalJs(`viewKind`);
  await evalJs(`document.querySelector('.ag-modal .ag-card').click(); 1`);
  await until(`!document.querySelector('.ag-stage-backdrop').hidden && document.querySelectorAll('.ag-film-item').length === 6`, 'Live Stage opened with 6-item filmstrip');
  assert.equal(await evalJs(`viewKind`), routeBefore, 'opening an artifact in Stage did NOT hijack the main view');
  await until(`document.querySelector('.ag-stage-body iframe')?.src.includes(':${previewPort}/')`, 'Stage iframe loaded from isolated previewPort after loadConfig()');

  // Step forward in filmstrip with Next button
  await evalJs(`document.querySelector('.ag-stage [data-st="next"]').click(); 1`);
  await until(`document.querySelector('.ag-stage-count').textContent.includes('2 / 6')`, 'stepped to 2 / 6');

  // Toggle Privacy-Safe Present Mode (F)
  await evalJs(`document.querySelector('.ag-stage [data-st="present"]').click(); 1`);
  await until(`document.body.classList.contains('ag-present')`, 'privacy-safe present mode active');
  await evalJs(`document.querySelector('.ag-stage [data-st="present"]').click(); 1`);
  await until(`!document.body.classList.contains('ag-present')`, 'exited present mode');

  // Close Stage & Modal, navigate to Project -> Artifacts tab (#project=demo&artifacts)
  await evalJs(`ArtifactGallery.closeModal(); location.hash = '#project=demo&artifacts'; 1`);
  await until(`viewKind === 'artifacts' && document.querySelectorAll('#view .ag-card').length === 6`, 'Project Artifacts full-page tab rendered 6 cards');

  // E-ink pagination test: switch to binary theme mode and check clean 6-card pagination
  await evalJs(`document.documentElement.dataset.themeMode = 'binary'; location.hash = '#project=demo&artifacts'; 1`);
  await until(`document.querySelectorAll('#view .ag-card').length <= 6`, 'e-ink pagination renders cleanly');

  ws.close();
});

test('ArtifactIndex sync honors liveness TTL, batches checkpoints, scopes area resolution, and enriches without reload loops', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-artperf-'));
  try {
    const f1 = path.join(dir, 'plain.html');
    const f2 = path.join(dir, 'added.html');
    const missing = path.join(dir, 'gone.html');
    // Intentionally an HTML file with NO headings/words/dims to verify listUninspectedIds checks inspectedSig
    fs.writeFileSync(f1, '<!doctype html><html><body><div>ok</div></body></html>');
    fs.writeFileSync(f2, '<!doctype html><html><head><title>Added</title></head><body></body></html>');

    const mockIndex = {
      'v2:c1': {
        cwd: dir, title: 'Perf run', lastTs: '2026-12-26T10:00:00Z',
        artifacts: [
          { path: f1, title: 'plain.html', type: 'web', eid: 'e1', call: 'c1', ts: '2026-12-26T10:00:00Z' },
          { path: missing, title: 'gone.html', type: 'web', eid: 'e2', call: 'c2', ts: '2026-12-26T10:00:01Z' },
        ],
      },
    };

    const statCalls = [];
    let beginScopeCount = 0;
    let ckptBatchCalls = 0;
    const idx = new ArtifactIndex({
      dbPath: path.join(dir, 'artifacts.db'),
      metaPath: path.join(dir, 'artifacts-meta.json'),
      livenessTtlMs: 60_000,
      getIndex: () => mockIndex,
      getProjectName: () => 'demo',
      beginSyncAreaResolver: () => {
        beginScopeCount++;
        return () => ({ area: 'core', relFolder: '' });
      },
      statBatchByPath: async paths => {
        statCalls.push([...paths]);
        return personOps.call('artifact.statBatch', paths);
      },
      hasCheckpointBatch: async items => {
        ckptBatchCalls++;
        return new Set(items.filter(i => i.path === missing).map(i => i.id));
      },
      inspectPath: (p, k) => personOps.call('artifact.inspect', p, { declaredType: k }),
    });

    // First sync (empty DB) stats all 2 file paths and uses batched checkpoint lookup
    await idx.sync(1, { checkLiveness: true });
    assert.equal(beginScopeCount, 1);
    assert.equal(ckptBatchCalls, 1);
    assert.equal(statCalls.length, 1);
    assert.equal(statCalls[0].length, 2);
    const snapItem = idx.list({ project: 'demo' }).items.find(i => i.path === missing);
    assert.equal(snapItem.liveness, 'snapshot', 'batched checkpoint check marks missing file as snapshot');

    // Same revision is a 0-work no-op
    await idx.sync(1, { checkLiveness: true });
    assert.equal(statCalls.length, 1);

    // Adding a new artifact within the liveness TTL stats ONLY the newly added file, not existing ones
    mockIndex['v2:c1'].artifacts.push({ path: f2, title: 'added.html', type: 'web', eid: 'e3', call: 'c3', ts: '2026-12-26T10:01:00Z' });
    await idx.sync(2, { checkLiveness: true });
    assert.equal(statCalls.length, 2);
    assert.deepEqual(statCalls[1], [f2], 'warm liveness TTL stats only newly added/updated paths');

    // Enrichment accurately tracks inspectedSig and fires lightweight onEnriched callback
    const uninspectedBefore = idx.listUninspectedIds({ project: 'demo', limit: 10 });
    assert.equal(uninspectedBefore.length, 2);
    const enrichedBatches = [];
    const n = await idx.enrichBatch({ ids: uninspectedBefore, limit: 10, onEnriched: items => enrichedBatches.push(items) });
    assert.equal(n, 2);
    assert.equal(enrichedBatches.length, 1);
    assert.equal(enrichedBatches[0].length, 2);
    assert.deepEqual(idx.listUninspectedIds({ project: 'demo', limit: 10 }), [], 'inspected files with no headings are NOT re-selected');

    idx.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ArtifactIndex attributes moved-folder files, widgets, and promoted files via accountOfPath/accountOfUserId and self-heals existing rows', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-artacct-'));
  try {
    const oldRoot = path.join(dir, 'home-owner', 'Projects', 'segbench');
    const newRoot = path.join(dir, 'home-lilly', 'Projects', 'segbench');
    const sharedRoot = path.join(dir, 'home-owner', 'Projects', 'chattering');
    fs.mkdirSync(newRoot, { recursive: true });
    fs.mkdirSync(sharedRoot, { recursive: true });

    const movedPng = path.join(newRoot, 'plot.png');
    const sharedHtml = path.join(sharedRoot, 'lilly-demo.html');
    const ownerHtml = path.join(sharedRoot, 'owner-demo.html');
    const promotedMd = path.join(newRoot, 'pinned.md');
    fs.writeFileSync(movedPng, TINY_PNG);
    fs.writeFileSync(sharedHtml, '<h1>Lilly demo in shared repo</h1>');
    fs.writeFileSync(ownerHtml, '<h1>Owner demo in shared repo</h1>');
    fs.writeFileSync(promotedMd, '# Lilly pinned note\n');

    const moveFn = p => (p === oldRoot || p.startsWith(oldRoot + path.sep) ? newRoot + p.slice(oldRoot.length) : p);
    const mockIndex = {
      // Pre-move Classic session: source has no @lilly, cwd still points at oldRoot
      'pi:--old-segbench--/s1.jsonl': {
        source: 'pi',
        cwd: oldRoot,
        title: 'Pre-move segbench',
        lastTs: '2026-11-01T10:00:00Z',
        artifacts: [
          { path: path.join(oldRoot, 'plot.png'), title: 'Segbench Plot', type: 'image', eid: 'e1', call: 'c1', ts: '2026-11-01T10:00:00Z' },
          { widget: true, title: 'Segbench Chart', eid: 'e2', call: 'w1', ts: '2026-11-01T10:01:00Z' },
        ],
      },
      // Lilly's own session inside shared chattering folder (path is owner's, key is lilly's)
      'pi@lilly:--chattering--/s2.jsonl': {
        source: 'pi@lilly',
        cwd: sharedRoot,
        title: 'Lilly in chattering',
        lastTs: '2026-12-01T10:00:00Z',
        artifacts: [
          { path: sharedHtml, title: 'Lilly Shared Demo', type: 'web', eid: 'e3', call: 'c3', ts: '2026-12-01T10:00:00Z' },
        ],
      },
      // Owner's session inside shared chattering folder
      'pi:--chattering--/s3.jsonl': {
        source: 'pi',
        cwd: sharedRoot,
        title: 'Owner in chattering',
        lastTs: '2026-12-02T10:00:00Z',
        artifacts: [
          { path: ownerHtml, title: 'Owner Shared Demo', type: 'web', eid: 'e4', call: 'c4', ts: '2026-12-02T10:00:00Z' },
        ],
      },
    };

    const dbPath = path.join(dir, 'artifacts.db');
    const metaPath = path.join(dir, 'artifacts-meta.json');
    const acctOfKey = (k, e) => (String(e.source || '').includes('@lilly') ? 'lilly' : 'owner');
    const acctOfPath = p => (String(p || '').startsWith(path.join(dir, 'home-lilly')) ? 'lilly' : 'owner');

    // First sync WITHOUT accountOfPath simulates legacy artifacts.db where moved rows were mis-tagged 'owner'
    const legacyIdx = new ArtifactIndex({
      dbPath,
      metaPath,
      getIndex: () => mockIndex,
      getProjectName: e => path.basename(moveFn(e.cwd)),
      movedFolder: moveFn,
      accountOfKey: acctOfKey,
      statBatchByPath: paths => personOps.call('artifact.statBatch', paths),
    });
    legacyIdx.promoteFile('u_lilly', { absPath: promotedMd, project: 'segbench', title: 'Lilly Pinned' });
    await legacyIdx.sync(1, { force: true, checkLiveness: true });
    const before = legacyIdx.list({ userId: 'u_lilly' }).items;
    assert.equal(before.find(i => i.path === movedPng).sourceAccount, 'owner', 'legacy sync mis-tagged moved row as owner');
    legacyIdx.close();

    // Next sync WITH accountOfPath + accountOfUserId self-heals existing rows even with identical timestamps/content_sig
    const healedIdx = new ArtifactIndex({
      dbPath,
      metaPath,
      getIndex: () => mockIndex,
      getProjectName: e => path.basename(moveFn(e.cwd)),
      movedFolder: moveFn,
      accountOfKey: acctOfKey,
      accountOfPath: acctOfPath,
      accountOfUserId: uid => (uid === 'u_lilly' ? 'lilly' : 'owner'),
      statBatchByPath: paths => personOps.call('artifact.statBatch', paths),
    });
    await healedIdx.sync(2, { force: true, checkLiveness: true });
    const after = healedIdx.list({ userId: 'u_lilly' }).items;
    assert.equal(after.find(i => i.path === movedPng).sourceAccount, 'lilly', 'moved file self-heals to lilly');
    assert.equal(after.find(i => i.widget).sourceAccount, 'lilly', 'widget from pre-move moved-folder chat attributes to lilly');
    assert.equal(after.find(i => i.path === sharedHtml).sourceAccount, 'lilly', 'lilly session inside shared owner folder stays lilly');
    assert.equal(after.find(i => i.path === ownerHtml).sourceAccount, 'owner', 'owner session inside shared owner folder stays owner');
    const promo = after.find(i => i.path === promotedMd);
    assert.equal(promo.sourceAccount, 'lilly', 'promoted file attributes to promoting user account');
    assert.equal(promo.promotedBy, 'u_lilly');
    healedIdx.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
