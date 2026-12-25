'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const previewLib = require('../preview.js');

function startPreview(handler) {
  return new Promise(resolve => {
    const srv = http.createServer(handler);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      resolve({ srv, base: `http://127.0.0.1:${port}` });
    });
  });
}

test('browser-link (/b/) rejects normal /a/ caps, sandboxes HTML without kit.js, and enforces single-file boundary', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-blink-'));
  try {
    const dir = path.join(tmp, 'art');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html><head><title>Hi</title></head><body>ok</body></html>');
    fs.writeFileSync(path.join(dir, 'secret.txt'), 'sibling-secret');
    const caps = new previewLib.Capabilities(path.join(tmp, 'secret'));
    const handler = previewLib.createPreviewHandler({
      caps,
      store: { snapshot: async () => null, blob: async () => Buffer.alloc(0) },
      authorize: async () => {},
      network: () => 'open',
      ancestors: () => ['http://localhost:7433'],
      typeViewer: () => null,
    });
    const { srv, base } = await startPreview(handler);
    try {
      // 1. A regular /a/ cap (no b:1) is refused on /b/.
      const regularCap = caps.sign({ u: 'u1', k: 'v2:c1', r: dir, e: 'index.html' });
      const r1 = await fetch(`${base}/b/${regularCap}/live/index.html`);
      assert.equal(r1.status, 403);

      // 2. A browser-link cap (b:1) serves HTML sandboxed (no allow-same-origin), noindex, no kit.js.
      const browserCap = caps.sign({ u: 'u1', k: 'v2:c1', r: dir, e: 'index.html', b: 1 }, 60_000);
      const r2 = await fetch(`${base}/b/${browserCap}/live/index.html`);
      assert.equal(r2.status, 200);
      assert.equal(r2.headers.get('x-robots-tag'), 'noindex');
      assert.equal(r2.headers.get('access-control-allow-origin'), '*');
      assert.equal(r2.headers.get('cache-control'), 'private, no-store');
      const csp = r2.headers.get('content-security-policy') || '';
      assert.match(csp, /sandbox allow-scripts/);
      assert.doesNotMatch(csp, /allow-same-origin/);
      const html = await r2.text();
      assert.ok(html.includes('<body>ok</body>'));
      assert.ok(!html.includes('/_c/kit.js'));

      // 3. A single-file browser-link cap (f:1, b:1) serves only that file and blocks siblings.
      const fileCap = caps.sign({ u: 'u1', k: '', r: dir, e: 'index.html', f: 1, b: 1 }, 60_000);
      const r3 = await fetch(`${base}/b/${fileCap}/live/index.html`);
      assert.equal(r3.status, 200);
      const r4 = await fetch(`${base}/b/${fileCap}/live/secret.txt`);
      assert.equal(r4.status, 403);
    } finally {
      srv.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('v2 handleV2RunStateChange wires pushRunFinal, agentReadFinished, and pushQuestion', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8');
  const start = src.indexOf('function handleV2RunStateChange(');
  assert.ok(start > 0);
  const block = src.slice(start, start + 3800);
  assert.match(block, /agentReadFinished\(key,\s*job\.finishedAt\)/);
  assert.match(block, /pushRunFinal\(job,\s*key\)/);
  assert.match(block, /if \(info\.status === 'waiting_approval'\)\s*\{\s*pushQuestion\(/);
});
