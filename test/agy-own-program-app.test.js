'use strict';
// Antigravity's own program, through the page, start to end (designs 91,
// 115), with a stand-in that draws what Antigravity draws, keeps its
// conversation as Antigravity does (a SQLite database of steps, the step
// being written already in it) and reads the clipboard tools on its paste
// key (test/fixtures/fake-terminal-agent.js, style agy; no model call):
//   - a new conversation whose first message carries a picture;
//   - while it works, the block under the conversation says what it is
//     doing, from its own record (the server reads it once a second);
//   - a picture pasted into its box goes in as it takes a pasted picture
//     itself, and shows on the message afterwards;
//   - a program that takes no picture says so, where it dropped it in silence.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { chromiumAvailable } = require('./helpers/chromium');
const { viewerBrowser } = require('./helpers/viewer-browser');
const { terminalDeps } = require('../harness/terminal/deps');

const FAKE = path.join(__dirname, 'fixtures', 'fake-terminal-agent.js');
const skip = terminalDeps().error || (process.platform === 'win32' ? 'a Unix pseudoterminal' : !chromiumAvailable() ? 'Chromium is required' : false);

function png(w, h, rgb) {
  const raw = Buffer.concat(Array.from({ length: h }, () => Buffer.concat([Buffer.from([0]), Buffer.concat(Array.from({ length: w }, () => Buffer.from(rgb)))])));
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const body = Buffer.concat([Buffer.from(type), data]); const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(body) >>> 0); return Buffer.concat([len, body, crc]); };
  const head = Buffer.alloc(13); head.writeUInt32BE(w, 0); head.writeUInt32BE(h, 4); head[8] = 8; head[9] = 2;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

test('Antigravity\u2019s own program: a first message with a picture, what it is doing while it works, a picture pasted in', { skip, timeout: 240000 }, async t => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-own-bin-'));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  fs.writeFileSync(path.join(bin, 'agy'), `#!/bin/sh\nFAKE_AGENT_STYLE=agy exec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE)} "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\nFAKE_AGENT_STYLE=claude exec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE)} "$@"\n`, { mode: 0o755 });
  // Slow enough to be seen at work (the server looks once a second).
  // A Claude Code conversation, to see a program that takes no picture.
  const CID = '41111111-2222-4333-8444-5555555555ef';
  let claudeKey;
  const setup = home => {
    const work = path.join(home, 'work'), dir = path.join(home, '.claude', 'projects', work.replace(/[^a-zA-Z0-9]/g, '-'));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, CID + '.jsonl'), [
      { type: 'user', uuid: 'u1', parentUuid: null, sessionId: CID, cwd: work, timestamp: '2026-09-01T10:00:00Z', message: { role: 'user', content: 'Explain the kestrel parser' } },
      { type: 'assistant', uuid: 'a1', parentUuid: 'u1', sessionId: CID, cwd: work, timestamp: '2026-09-01T10:00:05Z', message: { role: 'assistant', model: 'claude-fixture', content: [{ type: 'text', text: 'It reads kestrels.' }] } },
    ].map(JSON.stringify).join('\n') + '\n');
    claudeKey = 'claude:' + path.relative(path.join(home, '.claude', 'projects'), path.join(dir, CID + '.jsonl'));
  };
  const b = await viewerBrowser(t, { setup, env: { CHATTERING_NO_CGROUP: '1', FAKE_AGENT_DELAY: '4500', CHATTERING_NO_WATCH: '', CHATTERING_AGY: path.join(bin, 'agy'), CHATTERING_CLAUDE: path.join(bin, 'claude') } });
  const { evaluate: ev, until } = b;
  await until(`sessions.length && nav.current()`);
  await until(`window.LiveTerminal && LiveTerminal.conf && LiveTerminal.conf.agents`, 'the agents\' settings');
  assert.deepEqual(await ev(`LiveTerminal.conf.pictures`), { claude: false, pi: false, codex: false, agy: true, muse: false });
  assert.equal(await ev(`LiveTerminal.takesPictures('agy')`), true);
  const red = png(20, 12, [220, 30, 30]).toString('base64'), blue = png(16, 16, [30, 30, 220]).toString('base64');

  // ---- a new conversation: its first message with a picture ----
  // From the new-conversation page, as a person starts one: its box is
  // what the program's strip takes the place of.
  await ev(`showDraft(null)`);
  await until(`!!document.getElementById('composerDock')`, 'the new-conversation page');
  const started = ev(`LiveTerminal.startNew('agy', ${JSON.stringify(b.work)}, 'What colour is this?', { pictures: [{ data: ${JSON.stringify(red)}, mimeType: 'image/png' }] })`);
  // While it answers: what it is doing, from its own record, on the page.
  await until(`!!document.getElementById('ltLive') && !document.getElementById('ltLive').hidden && /Thinking/.test(document.getElementById('ltLive').textContent)`, async () => 'the block while it works: ' + await ev(`JSON.stringify({ html: (document.getElementById('ltLive') || {}).outerHTML || null, keys: [...LiveTerminal.sessions.keys()], agent: [...LiveTerminal.sessions.values()].map(S => S.agent || null) })`));
  const thought = await ev(`document.querySelector('#ltLive .lt-live-body').textContent`);
  assert.match(thought, /^Weighing/);
  // It grows: read again a moment later.
  await until(`document.querySelector('#ltLive .lt-live-body').textContent.length > ${thought.length}`, 'the thought grows as it is written');
  const key = await started;
  assert.match(key, /^agy:[0-9a-f-]{36}\.db$/);
  await ev(`open(${JSON.stringify(key)}, 'bottom')`);
  await until(`/Done: What colour is this\\?/.test(document.querySelector('#view').textContent)`, 'its answer');
  await until(`document.getElementById('ltLive').hidden`, 'nothing "now" once it is done');
  // The picture went in with the first message, and shows on it.
  const firstMessage = async () => (await (await fetch(b.base + '/api/session?id=' + encodeURIComponent(key), { headers: b.auth })).json()).messages.filter(m => m.role === 'user');
  let users = await firstMessage();
  assert.equal(users.length, 1);
  assert.equal(users[0].text, 'What colour is this?');
  assert.deepEqual(users[0].images.map(i => i.mime), ['image/png']);
  await until(`[...document.querySelectorAll('#view img')].some(i => i.naturalWidth === 20 && i.naturalHeight === 12)`, async () => 'pictures on the page: ' + await ev(`[...document.querySelectorAll('#view img')].map(i => i.naturalWidth + 'x' + i.naturalHeight).join(' ')`));
  // Its context size, counted with what the provider had cached.
  await until(`(sessions.find(s => s.key === ${JSON.stringify(key)}) || {}).ctx && sessions.find(s => s.key === ${JSON.stringify(key)}).ctx.used === 7680`, 'its context size in the list');

  // ---- a picture pasted into its box ----
  await until(`!!document.getElementById('ltKeys') && !document.querySelector('.lt-ended')`, 'its box');
  const S = `LiveTerminal.sessions.get(${JSON.stringify(key)})`;
  await until(`${S} && ${S}.open && ${S}.state.composer && !${S}.state.status`, 'ready');
  const paste = (target, data, type) => ev(`(() => { const bin = atob(${JSON.stringify(data)}); const u8 = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i); const dt = new DataTransfer(); dt.items.add(new File([u8], 'shot.png', { type: ${JSON.stringify(type)} })); document.getElementById(${JSON.stringify(target)}).dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })); })()`);
  await paste('ltKeys', blue, 'image/png');
  await until(`/picture attached in Antigravity/.test(${S}.note || '')`, async () => 'the page says: ' + await ev(`${S}.note`));
  // The program shows it attached, as when pasted in its own terminal.
  const screen = () => fetch(b.base + '/api/live-terminal/status?id=' + encodeURIComponent(key), { headers: b.auth }).then(r => r.json());
  assert.equal((await screen()).running, true);
  // Pasted words still go in as words.
  await ev(`(() => { const dt = new DataTransfer(); dt.setData('text/plain', 'And this one?'); document.getElementById('ltKeys').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })); })()`);
  await until(`${S}.state.composer && ${S}.state.composer.text === 'And this one?'`, async () => 'its box holds: ' + await ev(`JSON.stringify(${S}.state.composer)`));
  await ev(`(async () => { const S = ${S}; S.ws.send(JSON.stringify({ t: 'key', key: 'Enter', seq: 9001 })); })()`);
  await until(`/Done: And this one\\?/.test(document.querySelector('#view').textContent)`, 'its second answer');
  users = await firstMessage();
  assert.equal(users.length, 2);
  assert.deepEqual(users[1].images.map(i => i.mime), ['image/png'], 'the pasted picture is on the message');
  await until(`[...document.querySelectorAll('#view img')].some(i => i.naturalWidth === 16 && i.naturalHeight === 16)`, 'the pasted picture shown');
  // What is not a picture is refused in words, and nothing is handed over.
  const refused = await (await fetch(b.base + '/api/live-terminal/attach', { method: 'POST', headers: { ...b.auth, 'Content-Type': 'application/json', Origin: b.base }, body: JSON.stringify({ id: key, images: [{ data: 'AAAA', mimeType: 'application/pdf' }] }) })).json();
  assert.match(refused.error, /not a picture Antigravity takes/);
  await b.screenshot('agy-own-program.png');

  // ---- a program that takes no picture says so ----
  await until(`sessions.some(s => s.key === ${JSON.stringify(claudeKey)})`, 'the Claude Code conversation listed');
  await ev(`open(${JSON.stringify(claudeKey)}, 'bottom')`);
  await until(`document.querySelector('[data-live-terminal="1"][data-harness="claude"]') && document.querySelector('.lt-ended') && getComputedStyle(document.getElementById('ltDraft')).display !== 'none'`, 'Claude Code\'s strip');
  await paste('ltDraft', blue, 'image/png');
  await until(`/cannot take a picture from here/.test(document.getElementById('ltNote').textContent)`, async () => 'the note: ' + await ev(`document.getElementById('ltNote').textContent`));
  assert.deepEqual(b.exceptions, []);
});
