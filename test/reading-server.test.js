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
  // A paper that came as a bare file (opened from a folder, dropped): the DOI
  // and the title its metadata carries are its own; the same file again is the same item.
  const local = Buffer.from('%PDF-1.7\n1 0 obj<</Type/Metadata>>stream\n<x:xmpmeta xmlns:x="adobe:ns:meta/"><prism:doi>10.1016/j.test.2024.1</prism:doi><dc:title><rdf:Alt><rdf:li xml:lang="x-default">A paper from a folder</rdf:li></rdf:Alt></dc:title></x:xmpmeta>\nendstream\n%%EOF\n');
  const fromFile = await (await fetch(base + '/api/reading/upload?' + new URLSearchParams({ title: 'A-paper-from-a-folder.pdf' }), { method: 'PUT', body: local })).json();
  assert.equal(fromFile.item.doi, '10.1016/j.test.2024.1');
  assert.equal(fromFile.item.title, 'A paper from a folder');
  const fromFileAgain = await (await fetch(base + '/api/reading/upload?' + new URLSearchParams({ title: 'copy.pdf' }), { method: 'PUT', body: local })).json();
  assert.equal(fromFileAgain.again, true);
  assert.equal(fromFileAgain.item.id, fromFile.item.id);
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
  assert.equal(list.data.items.length, 5);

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

// Which project is a model's judgement (ai-programs.js reading_project): a
// saved paper that names no project is filed where the model plainly says,
// and stays in the inbox, with its guess first, when it is not certain.
test('which project a saved paper is for is asked of a model, and filed only when it is certain', { timeout: 90000 }, async t => {
  // Under the real home: a folder there is a project (one under /tmp is a loose conversation's).
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.homedir(), '.reading-ai-')));
  const agent = path.join(home, '.pi', 'agent');
  const work = path.join(home, 'Projects', 'cornfield');
  fs.mkdirSync(work, { recursive: true });
  const sessions = path.join(agent, 'sessions', 'fixture');
  fs.mkdirSync(sessions, { recursive: true });
  fs.writeFileSync(path.join(sessions, 'corn.jsonl'), [
    { type: 'session', version: 3, id: 'corn', cwd: work },
    { type: 'message', id: 'u1', parentId: null, timestamp: '2026-09-27T10:00:00Z', message: { role: 'user', content: [{ type: 'text', text: 'Count the corn plants in the drone images.' }] } },
  ].map(JSON.stringify).join('\n') + '\n');
  // Automatic names on: the person agreed to small background model calls.
  fs.mkdirSync(path.join(home, '.config', 'chattering'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'chattering', 'settings.json'), JSON.stringify({ backgroundAi: { decidedAt: '2026-09-26T00:00:00Z', names: true, memory: false } }));
  require('./helpers/first-run.js').answerFirstRun(home);
  // A Pi that answers what answer.txt says, and records what it was asked.
  const cli = path.join(home, 'bin', 'fake-pi.js');
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(cli, `#!/usr/bin/env node
const fs = require('fs');
const input = fs.readFileSync(0, 'utf8');
fs.appendFileSync(${JSON.stringify(path.join(home, 'pi-calls.jsonl'))}, JSON.stringify({ input }) + '\\n');
const answer = fs.readFileSync(${JSON.stringify(path.join(home, 'answer.txt'))}, 'utf8');
process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: answer }], stopReason: 'stop',
  provider: 'fake', model: 'fake-1', timestamp: Date.now(), usage: { input: 40, output: 6, cacheRead: 0, cacheWrite: 0, totalTokens: 46 } } }) + '\\n');
`);
  const answer = (project, certain) => fs.writeFileSync(path.join(home, 'answer.txt'), `<project>\n${project}\n</project>\n<certain>\n${certain}\n</certain>\n<also_possible>\n[]\n</also_possible>`);
  answer('none', 'no');
  const s = net.createServer(); await new Promise(r => s.listen(0, '127.0.0.1', r));
  const port = s.address().port; await new Promise(r => s.close(r));
  registerConsole(port, TOKEN);
  const env = { ...process.env, ...require('./helpers/home-env.js').homeEnv(home), CHATTERING_PI_CLI: cli, PORT: String(port), CHATTERING_TLS_PORT: '0',
    CHATTERING_HOST: '127.0.0.1', CHATTERING_LAN: '', CHATTERING_TOKEN: TOKEN, CHATTERING_PUBLIC_URL: '', CHATTERING_NO_WATCH: '1', CHATTERING_NO_SYNC: '1',
    CHATTERING_CACHE_DIR: path.join(home, '.cache', 'chattering'), CHATTERING_CHECKPOINT_DIR: path.join(home, 'checkpoints'), CHATTERING_DELEGATION_ROOT: path.join(home, 'delegations'),
    CHATTERING_PAPERS_API: 'http://127.0.0.1:9/none', PI_CODING_AGENT_DIR: agent, PI_AGENT_DIR: agent };
  let log = '';
  const child = spawn(process.execPath, ['server.js'], { cwd: path.join(__dirname, '..'), env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', b => log += b); child.stderr.on('data', b => log += b);
  t.after(() => require('./helpers/cleanup.js').stopAndRemove(child, home));
  const base = 'http://127.0.0.1:' + port;
  let project = null;
  for (let i = 0; i < 400 && !project; i++) {
    try { project = ((await (await fetch(base + '/api/reading')).json()).projects || []).map(p => p.name).find(n => /cornfield/.test(n)) || null; } catch {}
    if (!project) await sleep(50);
  }
  assert.ok(project, 'the project is known: ' + JSON.stringify(await (await fetch(base + '/api/reading')).json()).slice(0, 400) + log.slice(-1500));
  const upload = async name => (await (await fetch(base + '/api/reading/upload?' + new URLSearchParams({ title: name }), { method: 'PUT', body: Buffer.from('%PDF-1.4\n' + name + '\n%%EOF\n') })).json()).item;
  const settled = async id => { for (let i = 0; i < 150; i++) { const it = (await (await fetch(base + '/api/reading/item?id=' + encodeURIComponent(id))).json()).item; if (!it.pending) return it; await sleep(100); } assert.fail('still finding the rest' + log); };

  answer(project, 'yes');
  const a = await upload('Maize stand counts from aerial photographs');
  assert.deepEqual(a.projects, [], 'nothing in its words names a project: not filed at once');
  assert.deepEqual((await settled(a.id)).projects, [project], 'the model was certain: filed' + log);
  const asked = fs.readFileSync(path.join(home, 'pi-calls.jsonl'), 'utf8');
  assert.match(asked, /Maize stand counts from aerial photographs/);
  assert.match(asked, new RegExp(project));

  answer(project, 'no');
  const b = await settled((await upload('Reading soil maps with a neural network')).id);
  assert.deepEqual(b.projects, [], 'a best guess is not filed');
  assert.equal(b.suggested[0].project, project, 'it is the first suggestion');

  answer('a-project-that-does-not-exist', 'yes');
  const c = await settled((await upload('Something unrelated entirely')).id);
  assert.deepEqual(c.projects, [], 'a name it invented files nothing');
});
