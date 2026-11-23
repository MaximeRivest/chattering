'use strict';
// The context attached on the draft reaches Antigravity's own program
// (design/87, "Attached context for Antigravity"), through the page, start
// to end, with a stand-in that runs Antigravity's hooks as Antigravity does
// (test/fixtures/fake-terminal-agent.js, style agy, FAKE_AGENT_HOOKS; no
// model call):
//   - a new project's purpose stays a chip when Antigravity is picked (it
//     was taken off: Antigravity was given nothing from Chattering);
//   - the first message starts its program; Chattering's hook gives it the
//     context as one system message, before its first answer, kept in its
//     own conversation, once (a second message gives nothing again);
//   - the conversation shows where it was given and what, folded;
//   - the conversation keeps its chips;
//   - an own program that takes no context is refused it, not dropped.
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
const PURPOSE = 'Train agents that find the simplest solution: attention and objectness first (codename KESTREL-9).';

test('Antigravity\u2019s own program is given the context attached on the draft, once, and shows it', { skip, timeout: 240000 }, async t => {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ctx-bin-'));
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  fs.writeFileSync(path.join(bin, 'agy'), `#!/bin/sh\nFAKE_AGENT_STYLE=agy FAKE_AGENT_HOOKS=1 exec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE)} "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'claude'), `#!/bin/sh\nFAKE_AGENT_STYLE=claude exec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE)} "$@"\n`, { mode: 0o755 });
  // Under the real home: a temporary folder is never a project.
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.homedir(), '.agy-context-app-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const b = await viewerBrowser(t, { env: { CHATTERING_NO_CGROUP: '1', CHATTERING_NO_WATCH: '', CHATTERING_AGY: path.join(bin, 'agy'), CHATTERING_CLAUDE: path.join(bin, 'claude') } });
  const { evaluate: ev, until } = b, J = JSON.stringify;
  const api = async (p, body) => { const r = await fetch(b.base + p, { method: body ? 'POST' : 'GET', headers: { ...b.auth, 'Content-Type': 'application/json', Origin: b.base }, ...(body ? { body: J(body) } : {}) }); return { status: r.status, body: await r.json() }; };
  await until(`sessions.length && nav.current()`);
  await until(`window.LiveTerminal && LiveTerminal.conf && LiveTerminal.conf.agents`, 'the agents\' settings');
  assert.deepEqual(await ev(`LiveTerminal.conf.contexts`), { claude: false, pi: false, codex: false, agy: true, muse: false });

  // ---- a new project, its purpose written; Antigravity picked ----
  await ev(`goHome(); renderTabList()`);
  await until(`!!document.querySelector('.project-new-cell')`);
  await ev(`document.querySelector('.project-new-cell').click()`);
  await until(`!!document.querySelector('.ps-card')`);
  await ev(`(() => { const q = s => document.querySelector(s);
    q('.ps-name').value = 'Robust AI'; q('.ps-name').dispatchEvent(new Event('input'));
    q('.ps-where-toggle').click(); q('.ps-parent').value = ${J(root)}; q('.ps-parent').dispatchEvent(new Event('input'));
    q('.ps-intent').value = ${J(PURPOSE)}; q('.ps-card').requestSubmit(); })()`);
  await until(`viewKind === 'draft' && document.querySelector('.agent-ctx-chip')?.textContent.includes('purpose')`, 'the draft with its purpose chip');
  await until(`!!document.querySelector('.ds-harness [data-harness="agy"]')`, 'Antigravity offered');
  await ev(`document.querySelector('.ds-harness [data-harness="agy"]').click()`);
  await until(`draftState && draftState.d.harness === 'agy' && !!document.querySelector('.ds-own-input')`, 'the own-program toggle');
  await ev(`(() => { const cb = document.querySelector('.ds-own-input'); cb.checked = true; cb.dispatchEvent(new Event('change', { bubbles: true })); })()`);
  await until(`draftState && draftState.d.ownProgram === true && !!document.querySelector('.agent-ctx-chip')`, async () => 'chips after picking Antigravity: ' + await ev(`JSON.stringify(attachedContext())`));
  assert.deepEqual(await ev(`attachedContext()`), [{ project: 'Robust-AI', kind: 'intent', depth: 'auto' }], 'the purpose stays: Antigravity is given it');
  // Instructions written on the draft ride along, in the same words.
  await ev(`(() => { const t = document.getElementById('dsInstr'); t.value = 'Answer in French.'; t.dispatchEvent(new Event('blur')); })()`);
  await until(`attachedContext().some(c => c.type === 'note')`, 'the instructions as a chip');

  // ---- the first message ----
  await ev(`$('agentText').value = 'What is this project about?'; $('agentText').dispatchEvent(new Event('input'))`);
  await ev(`sendDraft(document.createElement('button'))`);
  await until(`typeof current !== 'undefined' && current && /^agy:/.test(current.key || '')`, 'the conversation opens');
  const key = await ev(`current.key`);
  const session = async () => (await api('/api/session?id=' + encodeURIComponent(key))).body.messages;
  await until(`/Done: What is this project about\\?/.test(document.querySelector('#view').textContent)`, 'its answer');
  // Given once, right after the first message, before the answer.
  let msgs = await session();
  assert.deepEqual(msgs.map(m => m.role + (m.customType ? ':' + m.customType : '')).filter(r => r !== 'thinking'), ['user', 'event:context-given', 'assistant']);
  const given = msgs[1];
  assert.deepEqual(given.labels, ['Robust-AI purpose', 'instructions']);
  assert.ok(given.tokens > 0);
  assert.ok(given.text.includes(PURPOSE), 'the purpose, whole');
  assert.ok(given.text.includes('Answer in French.'), 'the instructions');
  assert.match(given.text, /^Given by Chattering/);
  // On the page: one quiet mark, folded, its words a click away.
  await until(`!!document.querySelector('#view details.context-given-mark')`, 'the mark where it was given');
  const mark = await ev(`(() => { const d = document.querySelector('#view details.context-given-mark'); return { open: d.open, summary: d.querySelector('summary').textContent, body: d.querySelector('.tool-out').textContent }; })()`);
  assert.equal(mark.open, false, 'folded');
  assert.match(mark.summary, /given: Robust-AI purpose, instructions · about \d+ tokens/);
  assert.ok(mark.body.includes(PURPOSE));
  // The conversation keeps its chips.
  assert.deepEqual((await api('/api/session?id=' + encodeURIComponent(key))).body.attachedContext.map(c => c.type || c.kind), ['intent', 'note']);

  // ---- a second message: nothing given again ----
  const S = `LiveTerminal.sessions.get(${J(key)})`;
  await until(`${S} && ${S}.open && ${S}.state.composer && !${S}.state.status`, 'its box ready');
  await ev(`(() => { const S = ${S}; S.ws.send(JSON.stringify({ t: 'text', text: 'And then?', seq: 9001 })); S.ws.send(JSON.stringify({ t: 'key', key: 'Enter', seq: 9002 })); })()`);
  await until(`/Done: And then\\?/.test(document.querySelector('#view').textContent)`, 'its second answer');
  msgs = await session();
  assert.equal(msgs.filter(m => m.customType === 'context-given').length, 1, 'given once');
  await b.screenshot('agy-context-given.png');

  // ---- an own program that takes no context: refused, never dropped ----
  const refused = await api('/api/live-terminal/new', { harness: 'claude', folder: b.work, context: [{ type: 'note', text: 'Answer in French.' }] });
  assert.equal(refused.status, 400);
  assert.match(refused.body.error, /Claude Code.s own program takes no attached context/);
  assert.deepEqual(b.exceptions, []);
});
