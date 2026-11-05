'use strict';
// A project's records on a real server: its epics and notes are found as
// the project's own (the finder's "this project", its opening list, the
// search dialog's project: filter, the records API), and a guest of the
// project reads only the records made wholly from what they may see.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { registerConsole, consoleFetch: fetch } = require('./helpers/console-fetch.js');

const root = path.join(__dirname, '..');
const line = o => JSON.stringify(o) + '\n';
const post = (url, body, cookie) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });
const until = async (fn, ms = 20000) => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timed out'); await new Promise(r => setTimeout(r, 150)); } };
function lanIp() {
  for (const list of Object.values(os.networkInterfaces())) for (const n of list || []) if (!n.internal && n.family === 'IPv4' && !n.address.startsWith('172.')) return n.address;
  return null;
}
async function freePort() {
  const s = net.createServer(); await new Promise(r => s.listen(0, '0.0.0.0', r));
  const port = s.address().port; await new Promise(r => s.close(r));
  return port;
}
// Under the real home: a project's folder there is a project, not a loose
// conversation's temporary folder.
const TMP_ROOT = path.join(os.homedir(), '.cache', 'chattering-test-homes');

test('a project\u2019s epics and notes are found as its own, and read only by who may read their conversations', { skip: !lanIp() && 'no LAN address', timeout: 90000 }, async t => {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const home = fs.mkdtempSync(path.join(TMP_ROOT, 'records-'));
  const agent = path.join(home, '.pi', 'agent'), cache = path.join(home, 'cache'), notes = path.join(home, 'notes', 'chattering');
  const open = path.join(home, 'Projects', 'open'), secret = path.join(home, 'Projects', 'secret');
  for (const d of [open, secret, cache, path.join(notes, 'epics', 'mixed-mem')]) fs.mkdirSync(d, { recursive: true });
  const keys = {};
  const sess = (name, cwd, text) => {
    const dir = path.join(agent, 'sessions', 'fixture'), file = `2026-10-01T10-00-00-000Z_${name}.jsonl`;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, file), line({ type: 'session', version: 3, id: name, timestamp: '2026-10-01T10:00:00.000Z', cwd })
      + line({ type: 'message', id: 'm1', parentId: null, timestamp: '2026-10-01T10:00:01.000Z', message: { role: 'user', content: text } })
      + line({ type: 'message', id: 'm2', parentId: 'm1', timestamp: '2026-10-01T10:00:02.000Z', message: { role: 'assistant', content: 'ok', model: 'test' } }));
    keys[name] = 'pi:fixture/' + file;
  };
  sess('o1', open, 'first open talk'); sess('o2', open, 'second open talk'); sess('s1', secret, 'the secret talk');
  // Two epics: one of the open project alone, one across both projects.
  fs.writeFileSync(path.join(cache, 'epics.json'), JSON.stringify({
    solo: { id: 'solo', title: 'Okapi rollout', abstract: '', sessionIds: [keys.o1, keys.o2], updatedAt: 2, notePath: path.join(notes, 'epics', 'solo.md') },
    mixed: { id: 'mixed', title: 'Okapi and the vault', abstract: '', sessionIds: [keys.o1, keys.s1], updatedAt: 1, notePath: path.join(notes, 'epics', 'mixed.md') },
  }));
  fs.writeFileSync(path.join(notes, 'epics', 'solo.md'), '# Okapi rollout\n\nThe okapi rollout went in two steps.\n');
  fs.writeFileSync(path.join(notes, 'epics', 'mixed.md'), '# Okapi and the vault\n\nThe okapi met the vault.\n');
  fs.writeFileSync(path.join(notes, 'epics', 'mixed-mem', 'intent.md'), '# Intent\n\nKeep the okapi out of the vault.\n');
  // Distilled notes name their conversation in their header.
  const note = (file, key, cwd, body) => fs.writeFileSync(path.join(notes, file), `# ${body}\n\n- **Directory:** \`${cwd}\`\n- **Date:** 2026-10-01\n- **Session:** ${key}\n\n${body} about the okapi.\n`);
  note('2026-10-01-open-note.md', keys.o2, open, 'Open note');
  note('2026-10-01-secret-note.md', keys.s1, secret, 'Secret note');

  const port = await freePort(), tlsPort = await freePort();
  registerConsole(port, 'install-tok');
  let log = '';
  const child = spawn(process.execPath, ['server.js'], { cwd: root, env: { ...process.env, ...require('./helpers/home-env.js').homeEnv(home), PORT: String(port), CHATTERING_TLS_PORT: String(tlsPort), CHATTERING_NO_WATCH: '1', CHATTERING_NO_LEDGER: '1', CHATTERING_NO_SYNC: '1',
    CHATTERING_CACHE_DIR: cache, CHATTERING_CHECKPOINT_DIR: path.join(home, 'checkpoints'), CHATTERING_DELEGATION_ROOT: path.join(home, 'delegations'), PI_CODING_AGENT_DIR: agent, PI_AGENT_DIR: agent,
    CHATTERING_HOST: '', CHATTERING_LAN: '1', CHATTERING_PUBLIC_URL: '', CHATTERING_TOKEN: 'install-tok', CHATTERING_NO_CGROUP: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', b => log += b); child.stderr.on('data', b => log += b);
  t.after(() => require('./helpers/cleanup.js').stopAndRemove(child, home));
  const local = 'http://127.0.0.1:' + port, remote = 'http://' + lanIp() + ':' + port;
  const ids = rows => rows.map(r => r.id).sort();
  const rowsOf = out => (out.groups || []).flatMap(g => g.rows);
  const find = (body, cookie, base = local) => post(base + '/api/context/find', body, cookie).then(r => r.json());
  // Indexed (records included) once the first scan is done.
  await until(async () => { try { return (await (await fetch(local + '/api/search?q=okapi')).json()).groups.some(g => g.file === 'epics/solo.md'); } catch { return false; } });

  // The finder, in the project: its epics and notes match, the other project's note does not.
  const inOpen = await find({ key: keys.o1, project: 'open', inProject: true, q: 'okapi' });
  assert.deepEqual(ids(rowsOf(inOpen)), ['doc:2026-10-01-open-note.md', 'doc:epics/mixed-mem/intent.md', 'doc:epics/mixed.md', 'doc:epics/solo.md'], log.slice(-3000));
  const solo = rowsOf(inOpen).find(r => r.id === 'doc:epics/solo.md');
  assert.equal(solo.find, 'epic'); assert.equal(solo.project, 'open'); assert.equal(solo.title, 'Okapi rollout');
  const mixedMem = rowsOf(inOpen).find(r => r.id === 'doc:epics/mixed-mem/intent.md');
  assert.equal(mixedMem.title, 'Okapi and the vault · intent', 'an epic\u2019s memory reads as the epic\u2019s');
  // From the other side, the shared epic is the other project's too.
  assert.ok(ids(rowsOf(await find({ project: 'secret', inProject: true, q: 'okapi' }))).includes('doc:epics/mixed.md'));
  // Chips: epics and notes apart.
  assert.deepEqual(ids(rowsOf(await find({ project: 'open', inProject: true, q: 'okapi', types: ['doc'] }))), ['doc:2026-10-01-open-note.md']);
  // The opening list, before any word: the project's epics, newest first.
  const opening = await find({ key: keys.o1, project: 'open' });
  const epicsGroup = opening.groups.find(g => g.id === 'epics');
  assert.ok(epicsGroup, JSON.stringify(opening.groups.map(g => g.id)));
  assert.deepEqual(epicsGroup.rows.map(r => r.id), ['doc:epics/solo.md', 'doc:epics/mixed.md']);

  // The search dialog and the records API: project: takes its records along.
  const dialog = await (await fetch(local + '/api/search?q=' + encodeURIComponent('okapi project:open'))).json();
  const files = dialog.groups.filter(g => g.file).map(g => g.file).sort();
  assert.deepEqual(files, ['2026-10-01-open-note.md', 'epics/mixed-mem/intent.md', 'epics/mixed.md', 'epics/solo.md']);
  assert.deepEqual(dialog.groups.find(g => g.file === 'epics/mixed.md').projects.sort(), ['open', 'secret']);
  const recs = await (await fetch(local + '/api/records/search?q=okapi&project=open&semantic=0')).json();
  assert.match(recs.text, /\[epic\] open · Okapi rollout/, recs.text);
  assert.doesNotMatch(recs.text, /Secret note/);

  // A guest of the open project: its own epic and note, nothing made from the secret project.
  const invited = await (await post(local + '/api/invites', { project: 'open', right: 'see', name: 'Sam' })).json();
  assert.ok(invited.link, JSON.stringify(invited));
  const claim = await fetch(remote + '/invite/claim', { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ invite: new URL(invited.link).searchParams.get('invite'), name: 'Sam' }) });
  const sam = (claim.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(sam, 'the guest is signed in');
  const samFind = await find({ project: 'open', q: 'okapi' }, sam, remote);
  assert.deepEqual(ids(rowsOf(samFind)), ['doc:2026-10-01-open-note.md', 'doc:epics/solo.md'], JSON.stringify(samFind));
  const samSearch = await (await fetch(remote + '/api/search?q=okapi', { headers: { Cookie: sam } })).json();
  assert.deepEqual(samSearch.groups.filter(g => g.file).map(g => g.file).sort(), ['2026-10-01-open-note.md', 'epics/solo.md'], 'the search dialog shows a guest no record made from what they may not see');
  const peek = await fetch(remote + '/api/context/source?id=' + encodeURIComponent('doc:epics/mixed.md'), { headers: { Cookie: sam } });
  assert.equal(peek.status, 404);
  const own = await fetch(remote + '/api/context/source?id=' + encodeURIComponent('doc:epics/solo.md'), { headers: { Cookie: sam } });
  assert.equal(own.status, 200);
  // Attached anyway (an old page, a hand-made request): dropped before the model sees it.
  const sent = await (await post(remote + '/api/conversation/context-preview', { id: keys.o1, context: [{ type: 'doc', file: 'epics/mixed.md', depth: 'full' }, { type: 'doc', file: 'epics/solo.md', depth: 'full' }] }, sam)).json();
  assert.doesNotMatch(sent.text || '', /met the vault/);
  assert.match(sent.text || '', /two steps/, JSON.stringify(sent));
});
