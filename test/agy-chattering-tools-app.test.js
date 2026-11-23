'use strict';
// Chattering's tools, links and citations in Antigravity's own program
// (design/87, "Chattering's tools in Antigravity"), through the page, start
// to end, with a stand-in that runs Antigravity's hooks from its settings
// and records Chattering's MCP tool calls as Antigravity 1.3.4 does
// (test/fixtures/fake-terminal-agent.js, style agy; no model call):
//   - starting it writes Antigravity's settings as Chattering wants them:
//     its hook and Chattering's MCP server (other entries kept);
//   - the note on Chattering is given once, before the first answer;
//   - an artifact and a widget it shows become a card and a widget in the
//     conversation (the widget's page read from its database);
//   - file:// links and #L line anchors open the file, at the line;
//   - numbered citations become citation buttons.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromiumAvailable } = require('./helpers/chromium');
const { viewerBrowser } = require('./helpers/viewer-browser');
const { terminalDeps } = require('../harness/terminal/deps');

const FAKE = path.join(__dirname, 'fixtures', 'fake-terminal-agent.js');
const skip = terminalDeps().error || (process.platform === 'win32' ? 'a Unix pseudoterminal' : !chromiumAvailable() ? 'Chromium is required' : false);

test('Antigravity\u2019s own program: Chattering\u2019s settings, note, artifact, widget, file links and citations', { skip, timeout: 240000 }, async t => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-tools-bin-'));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  fs.writeFileSync(path.join(bin, 'agy'), `#!/bin/sh\nFAKE_AGENT_STYLE=agy FAKE_AGENT_HOOKS=1 exec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE)} "$@"\n`, { mode: 0o755 });
  // Settings Antigravity already had: kept as they are.
  const setup = home => {
    const dir = path.join(home, '.gemini', 'config');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'mcp_config.json'), JSON.stringify({ mcpServers: { other: { url: 'https://example.invalid/mcp' } } }));
    fs.writeFileSync(path.join(dir, 'hooks.json'), JSON.stringify({ mine: { Stop: [{ type: 'command', command: 'true' }] } }));
    fs.writeFileSync(path.join(home, 'work', 'notes file.md'), 'one\ntwo\nthree\n');
  };
  const freePort = () => new Promise(resolve => { const s = require('node:net').createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  const b = await viewerBrowser(t, { setup, env: { CHATTERING_NO_CGROUP: '1', CHATTERING_NO_WATCH: '', CHATTERING_AGY: path.join(bin, 'agy'), CHATTERING_PREVIEW_PORT: String(await freePort()) } });
  const { evaluate: ev, until } = b, J = JSON.stringify;
  const api = async p => { const r = await fetch(b.base + p, { headers: b.auth }); return { status: r.status, body: await r.json() }; };
  await until(`sessions.length && nav.current() && window.LiveTerminal && LiveTerminal.conf && LiveTerminal.conf.agents`, 'the page and the agents\u2019 settings');

  const notes = path.join(b.work, 'notes file.md');
  const message = 'artifact please, widget please, cite please';
  await ev(`showDraft(null)`);
  await until(`!!document.getElementById('composerDock')`, 'the new-conversation page');
  const key = await ev(`LiveTerminal.startNew('agy', ${J(b.work)}, ${J(message)}, {})`);
  assert.match(key, /^agy:[0-9a-f-]{36}\.db$/);

  // ---- Antigravity's settings, as Chattering wants them; theirs kept ----
  const cfg = JSON.parse(fs.readFileSync(path.join(b.home, '.gemini', 'config', 'mcp_config.json'), 'utf8'));
  assert.deepEqual(Object.keys(cfg.mcpServers).sort(), ['chattering', 'other']);
  assert.match(cfg.mcpServers.chattering.args[0], /harness\/terminal\/chattering-mcp\.js$/);
  assert.equal(cfg.mcpServers.chattering.env.CHATTERING_PORT, String(new URL(b.base).port));
  assert.ok(cfg.mcpServers.chattering.env.CHATTERING_TOKEN_FILE, 'its token as a file');
  assert.ok(!JSON.stringify(cfg).includes(b.token), 'never the token itself');
  const hooks = JSON.parse(fs.readFileSync(path.join(b.home, '.gemini', 'config', 'hooks.json'), 'utf8'));
  assert.deepEqual(Object.keys(hooks).sort(), ['chattering-live', 'chattering-modes', 'mine']);

  await ev(`open(${J(key)}, 'bottom')`);
  await until(`/Done: artifact please/.test(document.querySelector('#view').textContent)`, 'its answer');

  // ---- the note, given once before the answer (not shown: it is Chattering's own) ----
  const { DatabaseSync } = require('node:sqlite');
  const notesGiven = () => { const db = new DatabaseSync(path.join(b.home, '.gemini', 'antigravity-cli', 'conversations', key.slice(4)), { readOnly: true }); try { return db.prepare('select idx, step_payload from steps where step_type = 101').all().filter(r => Buffer.from(r.step_payload).toString('utf8').includes('This conversation runs in Chattering')).length; } finally { db.close(); } };
  assert.equal(notesGiven(), 1);
  let msgs = (await api('/api/session?id=' + encodeURIComponent(key))).body.messages;
  assert.equal(msgs.filter(m => m.role === 'event').length, 0, 'the note is not shown as a message');

  // ---- an artifact and a widget, as Pi's and Claude Code's are ----
  const tools = msgs.filter(m => m.role === 'tool');
  const art = tools.find(m => m.name === 'artifact'), widget = tools.find(m => m.name === 'show');
  assert.deepEqual(art.artifact, { kind: 'files', path: 'page.html', title: 'Kestrel page', type: 'auto' });
  assert.equal(art.path, path.join(b.work, 'page.html'));
  assert.equal(widget.artifact.kind, 'widget');
  const w = await api(`/api/artifacts/widget?id=${encodeURIComponent(key)}&entry=${encodeURIComponent(widget.eid)}&call=${encodeURIComponent(widget.id)}`);
  assert.equal(w.status, 200);
  assert.equal(w.body.html, '<p id="kw">Kestrel widget</p>');
  await until(`!!document.querySelector('#view .art-card[data-art-path="page.html"]') && !!document.querySelector('#view .art-widget[data-art-call=${J(widget.id)}]')`, 'the artifact card and the widget in the conversation');
  // The widget drawn from its page (read from the database), sized to it.
  const fig = `document.querySelector('#view .art-widget[data-art-call=${J(widget.id)}]')`;
  await until(`${fig}.dataset.loaded === '1' && ${fig}.querySelector('iframe') && parseInt(${fig}.querySelector('iframe').style.height) >= 40`, async () => 'the widget loaded: ' + await ev(`${fig}.outerHTML.slice(0, 600)`));
  const entry = (await api('/api/sessions')).body.find(s => s.key === key);
  assert.deepEqual((entry.artifacts || []).map(a => a.widget ? 'widget:' + a.title : path.basename(a.path)).sort(), ['page.html', 'widget:Kestrel widget']);

  // ---- links as Antigravity writes them: file:// and #L, file buttons at the line ----
  // (Rendered as every answer is; the stand-in cannot type a line this long.)
  const linked = src => ev(`(() => { const d = document.createElement('div'); d.innerHTML = mdRender(${J('x')}.replace('x', ${J(src)})); return [...d.querySelectorAll('.msg-path')].map(e => [e.dataset.transcriptPath, e.textContent]); })()`);
  assert.deepEqual(await linked(`See [the notes](file://${encodeURI(notes)}#L2).`), [[notes + ':2', 'the notes']], 'file:// decoded, at line 2');
  assert.deepEqual(await linked(`[\`step\`](file:///home/u/a.py#L515-L625) and [b](file:///home/u/b%20c.md)`), [['/home/u/a.py:515', 'step'], ['/home/u/b c.md', 'b']]);
  assert.deepEqual(await linked(`[page](${path.join(b.work, 'page.html')}#L3-L5)`), [[path.join(b.work, 'page.html') + ':3', 'page']], 'a path with #L3-L5 at line 3');
  assert.deepEqual(await linked('[w](file:///C:/Users/a/b.txt#L4)'), [['C:/Users/a/b.txt:4', 'w']], 'Windows');
  assert.deepEqual(await linked('[x](file:///tmp/%3Cb%3E.md)'), [['/tmp/&lt;b&gt;.md', 'x']].map(([p, l]) => [p.replace(/&lt;/g, '<').replace(/&gt;/g, '>'), l]), 'decoded, never markup');
  const info = await api(`/api/path/info?id=${encodeURIComponent(key)}&path=${encodeURIComponent(notes + ':2')}`);
  assert.equal(info.body.path, notes, 'the file a link names opens');
  // Its own artifacts folder (brain/<id>/), which its answers link, opens too.
  // (Asked from this computer, as here, anything in the home would; from
  // another device it is allowed as part of the conversation,
  // agyArtifactsDirOf, which a test on one computer cannot ask.)
  const brain = path.join(b.home, '.gemini', 'antigravity-cli', 'brain', key.slice(4, -3));
  fs.mkdirSync(brain, { recursive: true });
  fs.writeFileSync(path.join(brain, 'walkthrough.md'), '# Walkthrough\n');
  const plan = await api(`/api/path/info?id=${encodeURIComponent(key)}&path=${encodeURIComponent(path.join(brain, 'walkthrough.md'))}`);
  assert.equal(plan.body.path, path.join(brain, 'walkthrough.md'), J(plan.body));
  // ---- a citation: a button for the paper ----
  await until(`document.querySelectorAll('#view [data-cite-ids]').length > 0`, 'the citation');

  // ---- a second answer: the note is not given again ----
  const S = `LiveTerminal.sessions.get(${J(key)})`;
  await until(`${S} && ${S}.open && ${S}.state.composer && !${S}.state.status`, 'its box ready');
  await ev(`(() => { const S = ${S}; S.ws.send(JSON.stringify({ t: 'text', text: 'And then?', seq: 9001 })); S.ws.send(JSON.stringify({ t: 'key', key: 'Enter', seq: 9002 })); })()`);
  await until(`/Done: And then\\?/.test(document.querySelector('#view').textContent)`, 'its second answer');
  assert.equal(notesGiven(), 1, 'once');

  // ---- the strip's restart: once idle, never in the middle of a reply ----
  const status = async () => (await api('/api/live-terminal/status?id=' + encodeURIComponent(key))).body;
  const before = (await status()).startedAt;
  await until(`${S} && ${S}.open && ${S}.state.composer && !${S}.state.status`, 'its box ready');
  await ev(`(() => { const S = ${S}; S.ws.send(JSON.stringify({ t: 'text', text: 'slow work', seq: 9101 })); S.ws.send(JSON.stringify({ t: 'key', key: 'Enter', seq: 9102 })); })()`);
  await until(`${S}.state.status`, 'working');
  await ev(`document.getElementById('ltRestart').click()`);
  await until(`document.getElementById('ltRestart').disabled && /restarts when idle/.test(document.getElementById('ltRestart').textContent)`, 'the button says it waits');
  assert.equal((await status()).startedAt, before, 'the reply is not cut off');
  await until(`/Done: slow work/.test(document.querySelector('#view').textContent)`, 'the reply, whole');
  const after = await (async () => { for (let i = 0; i < 200; i++) { const x = await status(); if (x.running && x.startedAt !== before) return x; await new Promise(r => setTimeout(r, 100)); } return null; })();
  assert.ok(after, 'a new program, once idle');
  await until(`!document.getElementById('ltRestart').disabled && document.getElementById('ltRestart').textContent === '↻ restart' && ${S}.open && ${S}.state.composer && !${S}.state.status`, 'the strip on the new program');
  // The new program has the note already (in the conversation): not again.
  await ev(`(() => { const S = ${S}; S.ws.send(JSON.stringify({ t: 'text', text: 'And again?', seq: 9201 })); S.ws.send(JSON.stringify({ t: 'key', key: 'Enter', seq: 9202 })); })()`);
  await until(`/Done: And again\\?/.test(document.querySelector('#view').textContent)`, 'an answer from the new program');
  assert.equal(notesGiven(), 1, 'the note still once');
  // The panel shows the page from the disk (no version kept: the stand-in
  // does not declare it, as a run outside Chattering may not).
  const resolved = await api(`/api/artifacts/resolve?id=${encodeURIComponent(key)}&path=page.html`);
  assert.equal(resolved.body.path, path.join(b.work, 'page.html'));
  assert.equal(resolved.body.show, 'live');
  await until(`[...document.querySelectorAll('#artifactPane iframe')].some(f => f.src.endsWith('/live/page.html'))`, 'the page in the panel');
  await b.screenshot('agy-chattering-tools.png');
  assert.deepEqual(b.exceptions, []);
});
