'use strict';
// The reading list in the real server (design/111): saving from the page and
// from a linked browser, the library on disk, the browser's credential that
// opens only its own routes, and a saved address that is never fetched when
// it points inside this network.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { registerConsole, consoleFetch: fetch } = require('./helpers/console-fetch.js');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const TOKEN = 'reading-token';
const PDF = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n');

test('the reading list: save, read, mark, link a browser', { timeout: 90000 }, async t => {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'reading-server-')));
  const agent = path.join(home, '.pi', 'agent');
  fs.mkdirSync(path.join(agent, 'sessions'), { recursive: true });
  require('./helpers/first-run.js').answerFirstRun(home);
  const s = net.createServer(); await new Promise(r => s.listen(0, '127.0.0.1', r));
  const port = s.address().port; await new Promise(r => s.close(r));
  registerConsole(port, TOKEN);
  const env = { ...process.env, ...require('./helpers/home-env.js').homeEnv(home), PORT: String(port), CHATTERING_TLS_PORT: '0',
    CHATTERING_HOST: '127.0.0.1', CHATTERING_LAN: '', CHATTERING_TOKEN: TOKEN, CHATTERING_PUBLIC_URL: '', CHATTERING_NO_WATCH: '1', CHATTERING_NO_SYNC: '1',
    CHATTERING_CACHE_DIR: path.join(home, '.cache', 'chattering'), CHATTERING_CHECKPOINT_DIR: path.join(home, 'checkpoints'), CHATTERING_DELEGATION_ROOT: path.join(home, 'delegations'),
    // No paper lookups leave this test: an address that answers nothing.
    CHATTERING_PAPERS_API: 'http://127.0.0.1:9/none',
    PI_CODING_AGENT_DIR: agent, PI_AGENT_DIR: agent };
  let log = '';
  const child = spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'), env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', b => log += b); child.stderr.on('data', b => log += b);
  t.after(() => require('./helpers/cleanup.js').stopAndRemove(child, home));
  const base = 'http://127.0.0.1:' + port;
  for (let i = 0; i < 400; i++) { try { if ((await fetch(base + '/health')).ok) break; } catch {} await sleep(50); }
  const post = async (p, body, headers = {}) => { const r = await fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) }); return { status: r.status, data: await r.json() }; };
  const get = async (p, headers = {}) => { const r = await fetch(base + p, { headers }); return { status: r.status, data: await r.json().catch(() => null) }; };

  // An empty list, at the owner's notes folder.
  let list = await get('/api/reading');
  assert.equal(list.status, 200, JSON.stringify(list.data) + log);
  assert.deepEqual(list.data.items, []);
  const root = list.data.root;
  assert.equal(root, path.join(home, 'notes', 'chattering', 'reading'));

  // An article from a page: kept, its picture with it, the selection a mark.
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const body = 'Reading lists help researchers. '.repeat(40);
  const saved = await post('/api/reading/save', { url: 'https://blog.example.com/reading', title: 'A post', savedFrom: 'test',
    article: { title: 'Why reading lists', byline: 'Ada', content: `<p>${body}</p><p>The <b>key idea</b> is here.</p><img src="data:image/png;base64,${png}">`, textContent: body + ' The key idea is here.' },
    selection: 'The key idea is here.' });
  assert.equal(saved.status, 200, JSON.stringify(saved.data) + log);
  const art = saved.data.item;
  assert.equal(art.kind, 'article');
  assert.equal(art.title, 'Why reading lists');
  assert.ok(fs.existsSync(path.join(root, art.id, 'images', '001.png')));
  assert.match(fs.readFileSync(path.join(root, art.id, 'article.md'), 'utf8'), /\*\*key idea\*\*/);
  const got = await get('/api/reading/item?id=' + encodeURIComponent(art.id) + '&article=1');
  assert.equal(got.data.marks.article.length, 1);
  assert.match(got.data.html, /src="images\/001\.png"/);
  const img = await fetch(base + '/api/reading/file?' + new URLSearchParams({ id: art.id, name: 'images/001.png' }));
  assert.equal(img.status, 200);
  assert.equal(img.headers.get('content-type'), 'image/png');
  assert.match(img.headers.get('content-security-policy'), /sandbox/);
  assert.equal((await fetch(base + '/api/reading/file?' + new URLSearchParams({ id: art.id, name: '../../../etc/passwd' }))).status, 400);

  // A PDF dropped on the page: a new item; the same bytes' marked copy later.
  const up = await fetch(base + '/api/reading/upload?' + new URLSearchParams({ title: 'some_paper.pdf' }), { method: 'PUT', headers: { 'Content-Type': 'application/pdf' }, body: PDF });
  const upd = await up.json();
  assert.equal(up.status, 200, JSON.stringify(upd));
  assert.equal(upd.item.kind, 'pdf');
  assert.equal(upd.item.title, 'some paper');
  const notPdf = await fetch(base + '/api/reading/upload?title=x', { method: 'PUT', body: 'hello' });
  assert.equal(notPdf.status, 400);
  const marked = await fetch(base + '/api/reading/upload?' + new URLSearchParams({ id: upd.item.id, name: 'paper.marked.pdf' }), { method: 'PUT', body: PDF });
  assert.equal(marked.status, 200);
  const summary = await post('/api/reading/mark?id=' + encodeURIComponent(upd.item.id), { op: { pdf: [{ page: 1, kind: 'highlight', text: 'the catalog', note: 'n' }] } });
  assert.equal(summary.status, 200);
  assert.match(fs.readFileSync(path.join(root, upd.item.id, 'notes.md'), 'utf8'), /Page 1, highlight:\n> the catalog/);

  // Projects: only ones the person may see are kept.
  const proj = await post('/api/reading/update', { id: art.id, projects: ['no-such-project'], state: 'done', place: { fraction: 0.4 } });
  assert.deepEqual(proj.data.item.projects, []);
  assert.equal(proj.data.item.state, 'done');
  assert.equal(proj.data.item.place.fraction, 0.4);

  // An address inside this network is never fetched for anyone.
  const inside = await post('/api/reading/save', { url: `http://127.0.0.1:${port}/api/settings` });
  assert.equal(inside.status, 200);
  let problem = '';
  for (let i = 0; i < 100 && !problem; i++) { await sleep(100); problem = ((await get('/api/reading/item?id=' + encodeURIComponent(inside.data.item.id))).data.item.problem) || ''; }
  assert.match(problem, /public internet/);
  assert.equal((await post('/api/reading/fetch', { id: inside.data.item.id })).status, 403);

  // A browser links itself: a code, approved by the person, then its credential.
  const pair = await (await fetch(base + '/api/browser/pair', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: '' }, body: JSON.stringify({ name: 'Chromium on Linux' }) })).json();
  assert.match(pair.code, /^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
  assert.equal((await get('/api/hotkeys/code?code=' + pair.code)).status, 404, 'a browser code is not a hotkey helper\u2019s');
  assert.equal((await get('/api/reading/link?code=' + pair.code)).data.kind, 'browser');
  assert.equal((await post('/api/reading/link', { code: pair.code })).status, 200);
  const polled = await (await fetch(base + '/api/browser/pair/poll', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: '' }, body: JSON.stringify({ pairing: pair.pairing }) })).json();
  assert.equal(polled.state, 'linked');
  const cred = { Authorization: 'Bearer ' + polled.credential };
  const dev = await get('/api/browser/device', cred);
  assert.equal(dev.status, 200);
  assert.ok(dev.data.person.name);
  const fromBrowser = await post('/api/browser/device/save', { url: 'https://journal.example.org/article/1', meta: { title: 'A paper', doi: '10.1234/paper.1', authors: ['Ada Lovelace'] } }, cred);
  assert.equal(fromBrowser.status, 200, JSON.stringify(fromBrowser.data));
  assert.equal(fromBrowser.data.item.doi, '10.1234/paper.1');
  assert.match(fromBrowser.data.item.savedFrom, /Chromium on Linux/);
  const pdfUp = await fetch(base + '/api/browser/device/upload?' + new URLSearchParams({ id: fromBrowser.data.item.id }), { method: 'PUT', headers: cred, body: PDF });
  assert.equal(pdfUp.status, 200);
  // The browser's credential opens its own routes and nothing else.
  assert.equal((await get('/api/hotkeys/device', cred)).status, 401);
  assert.equal((await get('/api/sessions', cred)).status, 401);
  assert.equal((await get('/api/browser/device', { Authorization: 'Bearer chk_wrong' })).status, 401);
  list = await get('/api/reading');
  assert.equal(list.data.browsers.length, 1);
  assert.equal(list.data.items.length, 4);

  // The extension, to load in a browser.
  const zip = await fetch(base + '/api/reading/extension.zip');
  assert.equal(zip.status, 200);
  const bytes = Buffer.from(await zip.arrayBuffer());
  assert.equal(bytes.readUInt32LE(0), 0x04034b50);
  assert.ok(bytes.includes(Buffer.from('chattering-browser-extension/manifest.json')));
  // Set up for this Chattering: its addresses are in the copy handed out.
  assert.ok(bytes.includes(Buffer.from('chattering-browser-extension/server.json')));
  assert.equal(pair.app, null, 'no public address here: the extension approves where it saves');

  // Unlinked from the page: its credential stops working.
  assert.equal((await post('/api/reading/unlink', { browser: list.data.browsers[0].id })).status, 200);
  assert.equal((await get('/api/browser/device', cred)).status, 401);

  // Removed, then back.
  assert.equal((await post('/api/reading/remove', { id: art.id })).status, 200);
  assert.equal((await get('/api/reading/item?id=' + encodeURIComponent(art.id))).status, 404);
  assert.equal((await post('/api/reading/restore', { id: art.id })).status, 200);
});
