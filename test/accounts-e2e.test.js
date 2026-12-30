'use strict';
// A person on their own computer account, for real (design/105): a server
// on a throwaway home, a person linked to the machine's `chattering-test`
// account (declared by the system configuration: in the people group, a
// conversation folder in /var/lib/chattering/people), and everything they
// do through the routes the browser uses. Skips where the machine does not
// offer it (no sudo rule, no account, no node every account may run).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawn, spawnSync, execFileSync } = require('node:child_process');
const { registerConsole, consoleFetch: fetch } = require('./helpers/console-fetch.js');
const { fakeOpenAI } = require('./helpers/fake-openai.js');
const accounts = require('../accounts.js');

const root = path.join(__dirname, '..');
const ACCOUNT = 'chattering-test';
const sudo = accounts.findSudo();
const mediator = accounts.findMediator();
const sessionsRoot = path.join(accounts.DEFAULT_PEOPLE_DIR, ACCOUNT, 'sessions');

// A node every account may run (the Nix store): the server's workers start
// with the server's own node, and a person cannot run one from a home.
function worldNode() {
  if (process.execPath.startsWith('/nix/store/')) return process.execPath;
  try { const out = execFileSync('nix', ['eval', '--raw', 'nixpkgs#nodejs_22.outPath'], { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); const n = path.join(out, 'bin', 'node'); if (fs.existsSync(n)) return n; } catch {}
  return null;
}
function lanIp() {
  for (const list of Object.values(os.networkInterfaces())) for (const n of list || []) if (!n.internal && n.family === 'IPv4' && !n.address.startsWith('172.')) return n.address;
  return null;
}
async function freePort() {
  const s = net.createServer(); await new Promise(r => s.listen(0, '0.0.0.0', r));
  const port = s.address().port; await new Promise(r => s.close(r));
  return port;
}
// A shell command as the test account, through the same rule the server uses.
const asTest = cmd => spawnSync(sudo, ['-n', '-u', ACCOUNT, '--', mediator, '/', '--', 'sh', '-c', cmd], { encoding: 'utf8' });

function why() {
  if (process.platform !== 'linux') return 'Linux only';
  if (!sudo || !mediator) return 'no sudo or no chattering-as on this machine (services.chattering.accounts)';
  if (asTest('true').status !== 0) return 'this account may not run as ' + ACCOUNT + ' (services.chattering.accounts.testAccount)';
  try { fs.accessSync(sessionsRoot, fs.constants.R_OK | fs.constants.X_OK); } catch { return sessionsRoot + ' is not readable here'; }
  if (!lanIp()) return 'no LAN address';
  return null;
}
const skip = why();
const node = skip ? null : worldNode();

const until = async (fn, ms = 20000, what = 'condition') => { const t0 = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error('timed out waiting for ' + what); await new Promise(r => setTimeout(r, 150)); } };
const line = o => JSON.stringify(o) + '\n';

test('a person runs as their own account: commands, conversations, forks, the stop button, and the walls', { skip: skip || (!node && 'no node in the Nix store'), timeout: 240000 }, async t => {
  const tag = 'e2e-' + process.pid + '-' + Date.now().toString(36);
  const TMP = path.join(os.homedir(), '.cache', 'chattering-test-homes');
  fs.mkdirSync(TMP, { recursive: true });
  const home = fs.mkdtempSync(path.join(TMP, 'accounts-'));
  const agent = path.join(home, '.pi', 'agent');
  fs.mkdirSync(path.join(agent, 'extensions'), { recursive: true });
  fs.writeFileSync(path.join(agent, 'auth.json'), '{}');
  fs.writeFileSync(path.join(agent, 'settings.json'), '{}');
  const secretDir = path.join(home, 'Projects', 'secret');
  fs.mkdirSync(secretDir, { recursive: true });
  fs.writeFileSync(path.join(secretDir, 'plan.md'), 'THE OWNER SECRET PLAN\n');
  // The owner's conversation, in a folder both can read (/tmp), to fork.
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-shared-'));
  fs.chmodSync(shared, 0o755);
  const ownerSessDir = path.join(agent, 'sessions', accounts.sessionsRootFor ? require('../runtime.js').piSessionDirName(shared) : '');
  fs.mkdirSync(ownerSessDir, { recursive: true });
  const ownerId = '01a0owner' + '0'.repeat(27);
  fs.writeFileSync(path.join(ownerSessDir, `2026-10-24T10-00-00-000Z_${ownerId}.jsonl`), line({ type: 'session', version: 3, id: ownerId, timestamp: '2026-10-24T10:00:00.000Z', cwd: shared })
    + line({ type: 'message', id: 'm1', parentId: null, timestamp: '2026-10-24T10:00:01.000Z', message: { role: 'user', content: 'the owner asks' } })
    + line({ type: 'message', id: 'm2', parentId: 'm1', timestamp: '2026-10-24T10:00:02.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'the owner hears' }], model: 'x' } }));
  // The person's project, in their home: this server cannot even see it.
  const proj = path.join('/home', ACCOUNT, 'Projects', tag);
  assert.equal(asTest(`mkdir -p ${proj} && echo hers > ${proj}/notes.md`).status, 0);

  // The project used to be the owner's: his old conversation there, and the
  // record that its folder moved into her home (scripts/account-move.js).
  const oldPlace = path.join(home, 'Projects', tag);
  const oldDir = path.join(agent, 'sessions', require('../runtime.js').piSessionDirName(oldPlace));
  fs.mkdirSync(oldDir, { recursive: true });
  fs.writeFileSync(path.join(oldDir, '2026-10-20T10-00-00-000Z_01a0moved00000000000000000000000.jsonl'), line({ type: 'session', version: 3, id: '01a0moved00000000000000000000000', timestamp: '2026-10-20T10:00:00.000Z', cwd: oldPlace })
    + line({ type: 'message', id: 'm1', parentId: null, timestamp: '2026-10-20T10:00:01.000Z', message: { role: 'user', content: 'before the move' } }));
  fs.mkdirSync(path.join(home, 'notes', 'chattering', 'projects'), { recursive: true });
  fs.writeFileSync(path.join(home, 'notes', 'chattering', 'projects', 'folder-moves.json'), JSON.stringify({ v: 1, moves: { [oldPlace]: { to: proj, at: new Date().toISOString() } } }));

  const model = await fakeOpenAI({ reply: 'Hello from the fixture, as asked.' });
  const port = await freePort(), tlsPort = await freePort();
  registerConsole(port, 'install-tok');
  let log = '';
  const child = spawn(node, ['server.js'], { cwd: root, env: { ...process.env, ...require('./helpers/home-env.js').homeEnv(home), PORT: String(port), CHATTERING_TLS_PORT: String(tlsPort),
    CHATTERING_NO_WATCH: '1', CHATTERING_NO_LEDGER: '1', CHATTERING_NO_SYNC: '1', CHATTERING_CACHE_DIR: path.join(home, 'cache'), CHATTERING_CHECKPOINT_DIR: path.join(home, 'checkpoints'),
    CHATTERING_DELEGATION_ROOT: path.join(home, 'delegations'), PI_CODING_AGENT_DIR: agent, PI_AGENT_DIR: agent,
    CHATTERING_HOST: '', CHATTERING_LAN: '1', CHATTERING_PUBLIC_URL: '', CHATTERING_TOKEN: 'install-tok', CHATTERING_NODE: node }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', b => log += b); child.stderr.on('data', b => log += b);
  t.after(async () => {
    await require('./helpers/cleanup.js').stopAndRemove(child, home);
    await model.close();
    fs.rmSync(shared, { recursive: true, force: true });
    // What the person left: their project and their conversations from this test.
    asTest(`rm -rf ${proj}; rmdir /home/${ACCOUNT}/Projects 2>/dev/null; for d in ${sessionsRoot}/*; do grep -l '${tag}' "$d"/*.jsonl 2>/dev/null; done | xargs -r rm -f; find ${sessionsRoot} -mindepth 1 -type d -empty -delete`);
  });
  const local = 'http://127.0.0.1:' + port, remote = 'http://' + lanIp() + ':' + port;
  const post = (url, body, cookie) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });
  const get = (url, cookie) => fetch(url, { headers: cookie ? { Cookie: cookie } : {} });
  await until(async () => { try { return (await get(local + '/api/sessions')).ok; } catch { return false; } }, 30000, 'the server');
  const fail = what => what + '\n--- server log ---\n' + log.slice(-4000);

  // The owner adds a model server and a person, Tess, and links her to the account.
  const ai = await (await post(local + '/api/ai/server', { baseUrl: model.baseUrl })).json();
  assert.ok(ai.name, JSON.stringify(ai));
  const added = await (await post(local + '/api/users/add', { name: 'Tess' })).json();
  const tessIn = await fetch(remote + '/?token=' + encodeURIComponent(new URL(added.inviteLink).searchParams.get('token')), { redirect: 'manual' });
  const tess = (tessIn.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(tess, 'Tess has a session');
  const linked = await (await post(local + '/api/users/account', { id: added.user.id, account: ACCOUNT, models: 'shared' })).json();
  assert.equal(linked.account && linked.account.status, 'ready', fail(JSON.stringify(linked)));
  // A member cannot link anyone, themselves included.
  assert.equal((await post(remote + '/api/users/account', { id: added.user.id, account: 'root' }, tess)).status, 403);
  const overview = await (await get(local + '/api/accounts')).json();
  assert.equal(overview.people.find(p => p.id === added.user.id).status, 'ready');
  assert.equal((await get(remote + '/api/accounts', tess)).status, 403, 'administrators only');

  // Her commands run as her account, in her home, without the owner's secrets.
  const run = async (cmd, cwd) => (await (await post(remote + '/api/exec', { cmd, cwd }, tess)).json());
  const who = await run(`id -un; echo "HOME=$HOME"; cat notes.md; cat ${path.join(secretDir, 'plan.md')} 2>&1; ls ${home} 2>&1 | head -1; [ "$CHATTERING_TOKEN" = install-tok ] && echo HAS-INSTALL-TOKEN; env | grep -c '^SUDO_' || true`, proj);
  assert.equal(who.code, 0, fail(JSON.stringify(who)));
  const out = who.out.split('\n');
  assert.equal(out[0], ACCOUNT);
  assert.equal(out[1], 'HOME=/home/' + ACCOUNT);
  assert.equal(out[2], 'hers', 'her own files');
  assert.match(who.out, /Permission denied/, 'the owner\u2019s files are closed to her');
  assert.doesNotMatch(who.out, /THE OWNER SECRET PLAN|HAS-INSTALL-TOKEN/);
  assert.equal(out[out.length - 2] || out[out.length - 1], '0', 'nothing tells her programs they run under sudo');
  // From her processes the API answers as Tess, never as the owner.
  const api = await run(`curl -s -H "Authorization: Bearer $CHATTERING_TOKEN" http://127.0.0.1:${port}/api/users`, proj);
  assert.match(api.out, /"name":"Tess"/);
  assert.doesNotMatch(api.out, /"tier":"console"/);

  // Her files, through Chattering, as her: read, saved, listed, served.
  const notes = path.join(proj, 'notes.md');
  const read = await (await get(remote + '/api/file/read?path=' + encodeURIComponent(notes), tess)).json();
  assert.equal(read.text, 'hers\n', fail(JSON.stringify(read)));
  assert.equal(read.canAct, true);
  const saved = await (await post(remote + '/api/file/save', { path: notes, text: 'hers, edited\n', baseSha: read.sha }, tess)).json();
  assert.ok(saved.ok, fail(JSON.stringify(saved)));
  assert.equal(asTest(`cat ${notes}; stat -c %U ${notes}`).stdout, 'hers, edited\n' + ACCOUNT + '\n', 'written as her, owned by her');
  const stale = await post(remote + '/api/file/save', { path: notes, text: 'late', baseSha: read.sha }, tess);
  assert.equal(stale.status, 400, 'a save over a newer file is refused');
  const listing = await (await get(remote + '/api/fs/dirs?path=' + encodeURIComponent('/home/' + ACCOUNT + '/Projects'), tess)).json();
  assert.ok(listing.dirs.some(d => d.name === tag), JSON.stringify(listing));
  const info = await (await get(remote + '/api/path/info?path=' + encodeURIComponent(notes), tess)).json();
  assert.equal(info.kind, 'file');
  asTest(`printf '\\x89PNG\\r\\n\\x1a\\n0123456789' > ${proj}/pic.png`);
  const ranged = await fetch(remote + '/api/file/media?path=' + encodeURIComponent(path.join(proj, 'pic.png')), { headers: { Cookie: tess, Range: 'bytes=8-11' } });
  assert.equal(ranged.status, 206);
  assert.equal(await ranged.text(), '0123');
  // The owner's files stay closed: Linux says no, as it would to her shell.
  const refused = await get(remote + '/api/file/read?path=' + encodeURIComponent(path.join(secretDir, 'plan.md')), tess);
  assert.equal(refused.status, 404);
  assert.match((await refused.json()).error, /not yours|not found/);
  // A link of hers to the owner's file is followed as her: still closed.
  asTest(`ln -sf ${path.join(secretDir, 'plan.md')} ${proj}/link.md`);
  const viaLink = await (await get(remote + '/api/file/read?path=' + encodeURIComponent(path.join(proj, 'link.md')), tess)).json();
  assert.doesNotMatch(JSON.stringify(viaLink), /THE OWNER SECRET PLAN/);
  // What acts on this computer's own screen is refused, with the reason.
  const desk = await post(remote + '/api/path/action', { path: path.join(proj, 'notes.md'), action: 'open' }, tess);
  assert.equal(desk.status, 403);
  assert.match((await desk.json()).error, /screen of the computer Chattering runs on/);

  // A conversation as her: in her folder, written by her account, answered
  // through the key proxy (her Pi holds a placeholder, never a key).
  const started = await (await post(remote + '/api/conversation/start-loose', { folder: proj, prompt: 'say hello ' + tag, models: [{ provider: ai.name, modelId: 'fixture-chat' }] }, tess)).json();
  assert.ok(started.key && started.key.startsWith('pi@' + ACCOUNT + ':'), fail(JSON.stringify(started)));
  assert.equal(started.cwd, proj);
  assert.ok(!started.runError, fail(started.runError));
  const jobDone = await until(async () => { const jobs = await (await get(local + '/api/jobs')).json(); const j = jobs.find(x => x.key === started.key); return j && j.status !== 'running' && j; }, 90000, 'her run');
  assert.equal(jobDone.status, 'done', fail(JSON.stringify(jobDone)));
  const conv = await (await get(remote + '/api/session?id=' + encodeURIComponent(started.key), tess)).json();
  assert.match(JSON.stringify(conv.messages), /Hello from the fixture, as asked/, fail('the reply is in her conversation'));
  const file = path.join(sessionsRoot, started.key.slice(started.key.indexOf(':') + 1));
  assert.equal(fs.statSync(file).uid, Number(execFileSync('id', ['-u', ACCOUNT], { encoding: 'utf8' })), 'the file is her account\u2019s');
  assert.ok(model.requests.length >= 1, 'the model was asked');
  // She edits her conversation (2026-10-26: refused, then written with this
  // server's rights, which her folder does not give): a corrected reply is
  // kept beside the original, and an edited question is asked at the same
  // point. The file stays hers, and the owner changes neither.
  const replyAt = conv.messages.findIndex(m => m.role === 'assistant');
  const raw = await (await get(remote + '/api/transcript/raw?id=' + encodeURIComponent(started.key) + '&i=' + replyAt, tess)).json();
  assert.ok(raw.eid && raw.sha, fail('raw: ' + JSON.stringify(raw)));
  const edited = await (await post(remote + '/api/transcript/edit', { id: started.key, i: replyAt, eid: raw.eid, baseSha: raw.sha, text: raw.raw.replace('Hello from the fixture', 'Corrected by Tess'), branch: true }, tess)).json();
  assert.equal(edited.branched, true, fail('edit: ' + JSON.stringify(edited)));
  assert.match(fs.readFileSync(file, 'utf8'), /Corrected by Tess/);
  assert.equal(fs.statSync(file).uid, Number(execFileSync('id', ['-u', ACCOUNT], { encoding: 'utf8' })), 'still her file after the edit');
  // Going on from the original reply moves where the conversation continues.
  const reask = await post(remote + '/api/node/send', { id: started.key, node: raw.eid, prompt: 'say hello again ' + tag, models: [{ provider: ai.name, modelId: 'fixture-chat' }] }, tess);
  assert.ok(reask.ok, fail('re-ask: ' + await reask.clone().text()));
  await until(async () => { const jobs = await (await get(local + '/api/jobs')).json(); return !jobs.some(x => x.key === started.key && x.status === 'running'); }, 90000, 'the re-asked question');
  assert.match(fs.readFileSync(file, 'utf8'), /say hello again/);
  const ownerEdit = await post(local + '/api/transcript/edit', { id: started.key, i: replyAt, eid: raw.eid, baseSha: raw.sha, text: 'the owner was here', branch: true });
  assert.equal(ownerEdit.status, 409, 'the owner forks her conversation, never edits it');
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /the owner was here/);
  // Her Pi folder holds a placeholder the key proxy swaps, never a key.
  const herAuth = asTest('cat ~/.local/state/chattering/pi-agent/auth.json');
  assert.equal(herAuth.status, 0, herAuth.stderr);
  assert.match(herAuth.stdout, /"guest-[A-Za-z0-9_-]+"/);
  assert.equal(asTest('readlink ~/.pi/agent/sessions').stdout.trim(), sessionsRoot, 'her terminal\u2019s Pi lists the same conversations');

  // Her project's files, listed as her (the project is known from her conversation).
  const browsed = await (await get(remote + '/api/files/browse?name=' + encodeURIComponent(tag), tess)).json();
  assert.ok((browsed.entries || []).some(e => e.name === 'notes.md'), fail(JSON.stringify(browsed)));
  const found = await (await get(remote + '/api/files/browse?name=' + encodeURIComponent(tag) + '&q=edited&contents=1', tess)).json();
  assert.ok((found.entries || []).some(e => e.name === 'notes.md' && e.line === 1), 'search reads her files as her');
  // The project page and its new-conversation button, as her: the project
  // is where its folder is now, its context is prepared, and the
  // conversation starts there as her (2026-10-26: recorn could not).
  const projInfo = await (await get(remote + '/api/project?name=' + encodeURIComponent(tag), tess)).json();
  assert.equal(projInfo.cwd, proj, 'the folder follows its move: ' + JSON.stringify(projInfo).slice(0, 300));
  const ctx = await post(remote + '/api/project/context', { project: tag, name: '', include: { map: true } }, tess);
  assert.equal(ctx.status, 200, fail('context: ' + await ctx.clone().text()));
  const defaults = await (await get(remote + '/api/conversation/draft-defaults', tess)).json();
  assert.equal(defaults.folder.path, '/home/' + ACCOUNT, 'a new draft starts in her home, not the server\u2019s');
  const folderInfo = await (await get(remote + '/api/conversation/folder-info?path=' + encodeURIComponent(proj), tess)).json();
  assert.equal(folderInfo.exists, true, JSON.stringify(folderInfo));
  assert.equal(folderInfo.project, tag);
  const pstart = await (await post(remote + '/api/project/start', { project: tag, agent: 'pi', name: '', surface: 'rpc', mode: null, models: [], context: 'project context', include: { map: true }, silent: true }, tess)).json();
  assert.ok(pstart.key && pstart.key.startsWith('pi@' + ACCOUNT + ':'), fail('project start: ' + JSON.stringify(pstart)));
  assert.equal(pstart.cwd, proj);
  asTest(`sed -i '1s/"cwd"/"tag":"${tag}","cwd"/' ${path.join(sessionsRoot, pstart.key.slice(pstart.key.indexOf(':') + 1))}`); // for the cleanup

  // The owner cannot drive her conversation (it is hers); a fork is theirs.
  const ownerSend = await post(local + '/api/conversation/send', { id: started.key, text: 'as the owner' });
  assert.equal(ownerSend.status, 409, fail(await ownerSend.text()));
  // She forks the owner's conversation: the copy is hers, in her folder.
  const ownerKey = Object.keys(await (await get(local + '/api/sessions')).json().then(list => Object.fromEntries((Array.isArray(list) ? list : list.sessions || []).map(s => [s.key || s.id, s])))).find(k => k.includes(ownerId));
  assert.ok(ownerKey, 'the owner\u2019s conversation is listed');
  const forked = await (await post(remote + '/api/fork', { id: ownerKey, node: 'm2' }, tess)).json();
  assert.ok(forked.key && forked.key.startsWith('pi@' + ACCOUNT + ':'), fail(JSON.stringify(forked)));
  assert.equal(fs.statSync(forked.path).uid, Number(execFileSync('id', ['-u', ACCOUNT], { encoding: 'utf8' })));
  asTest(`sed -i '1s/"cwd"/"tag":"${tag}","cwd"/' ${forked.path}`); // marks it for the cleanup

  // A conversation from before the move: its folder no longer exists, and
  // Pi refuses to resume a session whose folder is gone (2026-10-26: forks
  // and replies in recorn failed). Her fork of it works where the folder
  // is now, and she can go on in it.
  const movedKey = Object.keys(await (await get(local + '/api/sessions')).json().then(list => Object.fromEntries((Array.isArray(list) ? list : list.sessions || []).map(s => [s.key || s.id, s])))).find(k => k.includes('01a0moved'));
  assert.ok(movedKey, 'the conversation from before the move is listed');
  const movedFork = await (await post(remote + '/api/fork', { id: movedKey, node: 'm1' }, tess)).json();
  assert.ok(movedFork.key && movedFork.key.startsWith('pi@' + ACCOUNT + ':'), fail(JSON.stringify(movedFork)));
  assert.equal(JSON.parse(asTest(`head -1 ${movedFork.path}`).stdout).cwd, proj, 'the copy works where the folder is now');
  asTest(`sed -i '1s/"cwd"/"tag":"${tag}","cwd"/' ${movedFork.path}`); // for the cleanup
  const goOn = await post(remote + '/api/node/send', { id: movedFork.key, prompt: 'after the move ' + tag, models: [{ provider: ai.name, modelId: 'fixture-chat' }] }, tess);
  assert.ok(goOn.ok, fail('send: ' + await goOn.clone().text()));
  const goOnJob = await until(async () => { const jobs = await (await get(local + '/api/jobs')).json(); const j = jobs.find(x => x.key === movedFork.key); return j && j.status !== 'running' && j; }, 90000, 'the reply after the move');
  assert.equal(goOnJob.status, 'done', fail(JSON.stringify(goOnJob)));

  // A file in her folder that is not hers is never read: a symlink to the
  // owner's secret, planted as her, does not reach the index.
  const plant = path.join(sessionsRoot, '--planted--');
  asTest(`mkdir -p ${plant} && ln -sf ${path.join(secretDir, 'plan.md')} ${plant}/2026-10-24T00-00-00-000Z_${tag}.jsonl`);
  t.after(() => asTest(`rm -rf ${plant}`));
  // A real file of hers beside it is indexed by the same scan: the scan ran.
  asTest(`cp ${file} ${plant}/2026-10-24T00-00-01-000Z_${tag}-real.jsonl`);
  const rescan = await post(local + '/api/rescan', {});
  assert.ok(rescan.ok, await rescan.text());
  const keys = await until(async () => { const list = await (await get(local + '/api/sessions')).json(); const ks = (Array.isArray(list) ? list : list.sessions || []).map(s => s.key || s.id); return ks.some(k => k.includes(tag + '-real')) && ks; }, 20000, 'the rescan');
  assert.ok(!keys.some(k => k.includes('--planted--/2026-10-24T00-00-00-000Z_')), 'the symlink is not a conversation of hers');

  // The stop button reaches her processes, which signals from here cannot.
  const slow = post(remote + '/api/exec', { cmd: `sleep 40; echo ${tag}-survived`, cwd: proj }, tess);
  await until(() => spawnSync('pgrep', ['-u', ACCOUNT, '-f', 'sleep 40']).status === 0, 10000, 'her sleep');
  const stopped = await (await post(local + '/api/users/stop', { id: added.user.id })).json();
  assert.ok(stopped.stopped >= 1, JSON.stringify(stopped));
  const slowOut = await (await slow).json();
  assert.doesNotMatch(slowOut.out, new RegExp(tag + '-survived'));
  await until(() => spawnSync('pgrep', ['-u', ACCOUNT, '-f', 'sleep 40']).status !== 0, 10000, 'her sleep to be gone');

  // Unlinked, she runs as nothing of hers until linked again; required
  // accounts: someone with none runs nothing.
  await post(local + '/api/users/account', { id: added.user.id, account: null });
  const put = await fetch(local + '/api/settings', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ accountsRequired: true }) });
  assert.ok(put.ok, await put.text());
  const none = await post(remote + '/api/exec', { cmd: 'id -un', cwd: '/tmp' }, tess);
  assert.equal(none.status, 403, 'no account of her own, none of the server\u2019s');
  assert.match((await none.json()).error, /has none yet/);
});

// The parts of the app around files, for the same person: artifacts and
// their previews, a conversation's pictures and changes, the composer's @
// files and snippets, documents, notes, the Files browser's operations and
// HTML previews. Each was refused to Lilly until 2026-10-26 ("it would touch
// files with this server's rights"); each now runs as the person, and what
// it makes is theirs. In this file, not its own: both use the one test
// account, and the stop button above stops everything that account runs.
test('a person on their own account: artifacts, pictures, changes, documents and files, as them', { skip: skip || (!node && 'no node in the Nix store'), timeout: 240000 }, async t => {
  const tag = 'e2e-' + process.pid + '-' + Date.now().toString(36);
  const TMP = path.join(os.homedir(), '.cache', 'chattering-test-homes');
  fs.mkdirSync(TMP, { recursive: true });
  const home = fs.mkdtempSync(path.join(TMP, 'accounts-'));
  const agent = path.join(home, '.pi', 'agent');
  fs.mkdirSync(path.join(agent, 'extensions'), { recursive: true });
  fs.writeFileSync(path.join(agent, 'auth.json'), '{}');
  fs.writeFileSync(path.join(agent, 'settings.json'), '{}');
  const secretDir = path.join(home, 'Projects', 'secret');
  fs.mkdirSync(secretDir, { recursive: true });
  fs.writeFileSync(path.join(secretDir, 'plan.md'), 'THE OWNER SECRET PLAN\n');
  // The owner's conversation, in a folder both can read (/tmp), to fork.
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-shared-'));
  fs.chmodSync(shared, 0o755);
  const ownerSessDir = path.join(agent, 'sessions', accounts.sessionsRootFor ? require('../runtime.js').piSessionDirName(shared) : '');
  fs.mkdirSync(ownerSessDir, { recursive: true });
  const ownerId = '01a0owner' + '0'.repeat(27);
  // The owner's private repository, known to the app (a conversation worked there).
  execFileSync('git', ['init', '-q', secretDir]); execFileSync('git', ['-C', secretDir, '-c', 'user.name=o', '-c', 'user.email=o@x', 'commit', '-q', '--allow-empty', '-m', 'owner secret commit']);
  const secretSess = path.join(agent, 'sessions', require('../runtime.js').piSessionDirName(secretDir));
  fs.mkdirSync(secretSess, { recursive: true });
  fs.writeFileSync(path.join(secretSess, '2026-10-24T09-00-00-000Z_01a0secret00000000000000000000000.jsonl'), JSON.stringify({ type: 'session', version: 3, id: '01a0secret00000000000000000000000', timestamp: '2026-10-24T09:00:00.000Z', cwd: secretDir }) + '\n');
  fs.writeFileSync(path.join(ownerSessDir, `2026-10-24T10-00-00-000Z_${ownerId}.jsonl`), line({ type: 'session', version: 3, id: ownerId, timestamp: '2026-10-24T10:00:00.000Z', cwd: shared })
    + line({ type: 'message', id: 'm1', parentId: null, timestamp: '2026-10-24T10:00:01.000Z', message: { role: 'user', content: 'the owner asks' } })
    + line({ type: 'message', id: 'm2', parentId: 'm1', timestamp: '2026-10-24T10:00:02.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'the owner hears' }], model: 'x' } }));
  // The person's project, in their home: this server cannot even see it.
  const proj = path.join('/home', ACCOUNT, 'Projects', tag);
  assert.equal(asTest(`mkdir -p ${proj} && echo hers > ${proj}/notes.md`).status, 0);

  // The project used to be the owner's: his old conversation there, and the
  // record that its folder moved into her home (scripts/account-move.js).
  const oldPlace = path.join(home, 'Projects', tag);
  const oldDir = path.join(agent, 'sessions', require('../runtime.js').piSessionDirName(oldPlace));
  fs.mkdirSync(oldDir, { recursive: true });
  fs.writeFileSync(path.join(oldDir, '2026-10-20T10-00-00-000Z_01a0moved00000000000000000000000.jsonl'), line({ type: 'session', version: 3, id: '01a0moved00000000000000000000000', timestamp: '2026-10-20T10:00:00.000Z', cwd: oldPlace })
    + line({ type: 'message', id: 'm1', parentId: null, timestamp: '2026-10-20T10:00:01.000Z', message: { role: 'user', content: 'before the move' } }));
  fs.mkdirSync(path.join(home, 'notes', 'chattering', 'projects'), { recursive: true });
  fs.writeFileSync(path.join(home, 'notes', 'chattering', 'projects', 'folder-moves.json'), JSON.stringify({ v: 1, moves: { [oldPlace]: { to: proj, at: new Date().toISOString() } } }));

  const model = await fakeOpenAI({ reply: p => { const all = JSON.stringify(p.messages); if (/make a page/.test(all) && !p.messages.some(m => m.role === 'tool')) return { tool: { name: 'write', arguments: { path: 'site/index.html', content: '<h1>made by the agent</h1>' } } }; return 'Done.'; } });
  const previewPort = await freePort();
  const port = await freePort(), tlsPort = await freePort();
  registerConsole(port, 'install-tok');
  let log = '';
  const child = spawn(node, ['server.js'], { cwd: root, env: { ...process.env, ...require('./helpers/home-env.js').homeEnv(home), PORT: String(port), CHATTERING_TLS_PORT: String(tlsPort),
    CHATTERING_NO_WATCH: '1', CHATTERING_NO_LEDGER: '1', CHATTERING_NO_SYNC: '1', CHATTERING_CACHE_DIR: path.join(home, 'cache'), CHATTERING_CHECKPOINT_DIR: path.join(home, 'checkpoints'),
    CHATTERING_DELEGATION_ROOT: path.join(home, 'delegations'), PI_CODING_AGENT_DIR: agent, PI_AGENT_DIR: agent,
    CHATTERING_HOST: '', CHATTERING_LAN: '1', CHATTERING_PUBLIC_URL: '', CHATTERING_TOKEN: 'install-tok', CHATTERING_NODE: node, CHATTERING_PREVIEW_PORT: String(previewPort),
    // A loaded test machine must not skip the history the versions come from.
    CHATTERING_CHECKPOINT_WAIT_MS: '30000', CHATTERING_CHECKPOINT_BEHIND_MS: '60000' }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', b => log += b); child.stderr.on('data', b => log += b);
  t.after(async () => {
    await require('./helpers/cleanup.js').stopAndRemove(child, home);
    await model.close();
    fs.rmSync(shared, { recursive: true, force: true });
    // What the person left: their project and their conversations from this test.
    asTest(`rm -rf ${proj}; rmdir /home/${ACCOUNT}/Projects 2>/dev/null; for d in ${sessionsRoot}/*; do grep -l '${tag}' "$d"/*.jsonl 2>/dev/null; done | xargs -r rm -f; find ${sessionsRoot} -mindepth 1 -type d -empty -delete`);
  });
  const local = 'http://127.0.0.1:' + port, remote = 'http://' + lanIp() + ':' + port;
  const post = (url, body, cookie) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });
  const get = (url, cookie) => fetch(url, { headers: cookie ? { Cookie: cookie } : {} });
  await until(async () => { try { return (await get(local + '/api/sessions')).ok; } catch { return false; } }, 30000, 'the server');
  const fail = what => what + '\n--- server log ---\n' + log.slice(-4000);

  // The owner adds a model server and a person, Tess, and links her to the account.
  const ai = await (await post(local + '/api/ai/server', { baseUrl: model.baseUrl })).json();
  assert.ok(ai.name, JSON.stringify(ai));
  const added = await (await post(local + '/api/users/add', { name: 'Tess' })).json();
  const tessIn = await fetch(remote + '/?token=' + encodeURIComponent(new URL(added.inviteLink).searchParams.get('token')), { redirect: 'manual' });
  const tess = (tessIn.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(tess, 'Tess has a session');
  const linked = await (await post(local + '/api/users/account', { id: added.user.id, account: ACCOUNT, models: 'shared' })).json();
  assert.equal(linked.account && linked.account.status, 'ready', fail(JSON.stringify(linked)));
  // A member cannot link anyone, themselves included.
  assert.equal((await post(remote + '/api/users/account', { id: added.user.id, account: 'root' }, tess)).status, 403);
  const overview = await (await get(local + '/api/accounts')).json();
  assert.equal(overview.people.find(p => p.id === added.user.id).status, 'ready');
  assert.equal((await get(remote + '/api/accounts', tess)).status, 403, 'administrators only');



  const run = async (cmd, cwd) => (await (await post(remote + '/api/exec', { cmd, cwd }, tess)).json());
  const ok = async (what, resP) => { const res = await resP; const text = await res.clone().text(); assert.equal(res.status, 200, fail(what + ': ' + text.slice(0, 400))); return res; };
  const okJson = async (what, resP) => (await ok(what, resP)).json();
  const theirs = rel => assert.equal(asTest(`stat -c %U '${path.join(proj, rel)}'`).stdout.trim(), ACCOUNT, rel + ' is hers');

  // Her project is a repository of hers (git views, below).
  asTest(`cd ${proj} && git init -q && git add notes.md && git -c user.name=Tess -c user.email=tess@example.org commit -q -m 'first notes' && git config user.name Tess && git config user.email tess@example.org`);
  // Her agent makes a page; the artifact tool (her token) declares it.
  const started = await okJson('start', post(remote + '/api/conversation/start-loose', { folder: proj, prompt: 'make a page ' + tag, models: [{ provider: ai.name, modelId: 'fixture-chat' }] }, tess));
  await until(async () => { const jobs = await (await get(local + '/api/jobs')).json(); return !jobs.some(x => x.key === started.key && x.status === 'running'); }, 90000, 'her run');
  const sess = path.join(sessionsRoot, started.key.slice(started.key.indexOf(':') + 1));
  const decl = JSON.parse((await run(`curl -s -X POST -H "Authorization: Bearer $CHATTERING_TOKEN" -H 'Content-Type: application/json' -d '{"session":"${sess}","path":"site"}' http://127.0.0.1:${port}/api/artifacts/declare`, proj)).out);
  assert.equal(decl.kind, 'web', fail(JSON.stringify(decl)));
  assert.equal(decl.versioned, true, 'kept in her own file history');
  const k = encodeURIComponent(started.key);
  const art = await okJson('resolve', get(remote + `/api/artifacts/resolve?id=${k}&path=site`, tess));
  assert.equal(art.versions.length, 1, 'the version her agent wrote, from her file history');
  assert.equal(await (await ok('blob', get(remote + `/api/artifacts/blob?id=${k}&path=site&file=index.html`, tess))).text(), '<h1>made by the agent</h1>');
  assert.equal(await (await ok('blob version', get(remote + `/api/artifacts/blob?id=${k}&path=site&file=index.html&version=${art.versions[0].id}`, tess))).text(), '<h1>made by the agent</h1>');
  // Read by the owner, her conversation's versions come from her history
  // (2026-10-27: the reader's own history was asked, and the owner saw none).
  const asOwner = await okJson('resolve as the owner', get(local + `/api/artifacts/resolve?id=${k}&path=site`));
  assert.deepEqual(asOwner.versions.map(v => v.id), art.versions.map(v => v.id), 'the keeper\u2019s versions, whoever reads');
  for (const v of ['live', art.versions[0].id]) {
    const page = await fetch(`http://127.0.0.1:${previewPort}/a/${art.cap}/${v}/`, { headers: { Host: art.site + '.localhost:' + previewPort } });
    assert.equal(page.status, 200, v);
    assert.match(await page.text(), /made by the agent/, 'the preview address reads as her: ' + v);
  }
  // What the step changed, the file now, and the conversation's own records.
  const call = art.versions[0].call;
  const changes = await okJson('changes', post(remote + '/api/conversation/changes', { id: started.key, groups: [[call]] }, tess));
  assert.equal(changes.groups[0].files[0].rel, 'site/index.html');
  assert.equal(changes.groups[0].files[0].kind, 'added');
  const change = await okJson('change', get(remote + `/api/conversation/change?id=${k}&calls=${call}&path=${encodeURIComponent(proj + '/site/index.html')}`, tess));
  assert.match(JSON.stringify(change), /made by the agent/);
  await ok('diffs', get(remote + `/api/conversation/diffs?id=${k}`, tess));
  const event = await okJson('file-event', get(remote + `/api/conversation/file-event?id=${k}&call=${call}`, tess));
  assert.equal(event.disk && event.disk.text, '<h1>made by the agent</h1>', 'the file now, read as her');
  await ok('sysprompt', get(remote + `/api/conversation/sysprompt?id=${k}`, tess));
  // A picture she sends shows in her conversation.
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const sent = await post(remote + '/api/node/send', { id: started.key, prompt: 'look ' + tag, images: [{ mime: 'image/png', data: png }], models: [{ provider: ai.name, modelId: 'fixture-chat' }] }, tess);
  assert.ok(sent.ok, fail('send picture: ' + await sent.text()));
  await until(async () => { const jobs = await (await get(local + '/api/jobs')).json(); return !jobs.some(x => x.key === started.key && x.status === 'running'); }, 90000, 'the picture turn');
  const withPic = asTest(`cat ${sess}`).stdout.split('\n').filter(Boolean).map(l => JSON.parse(l)).find(x => x.message && Array.isArray(x.message.content) && x.message.content.some(c => c.type === 'image'));
  const at = withPic.message.content.findIndex(c => c.type === 'image');
  const pic = await ok('media', get(remote + `/api/conversation/media?id=${k}&entry=${withPic.id}&path=${at}`, tess));
  assert.equal(Buffer.from(await pic.arrayBuffer()).toString('base64'), png);

  // The composer: @ files of her folder, her snippets.
  const files = await okJson('complete', get(remote + `/api/files/complete?id=${k}&q=site/`, tess));
  assert.deepEqual(files.items.map(i => i.label), ['index.html']);
  // The context finder (design/110): her file found by name and weighed as
  // her (her host reads it), sent as a link with its size, and her own
  // conversation read for the preview; a summary is a call of hers.
  const found = await okJson('context find', post(remote + '/api/context/find', { key: started.key, project: tag, q: 'index.html', types: ['file'] }, tess));
  const fileRow = found.groups.flatMap(g => g.rows).find(r => r.path === proj + '/site/index.html');
  assert.ok(fileRow, fail('her file in the finder: ' + JSON.stringify(found).slice(0, 600)));
  assert.ok(fileRow.sizes.full > 0, 'weighed as her');
  const asLink = await okJson('context link', post(remote + '/api/conversation/context-preview', { id: started.key, context: [{ type: 'file', path: proj + '/site/index.html', depth: 'link' }] }, tess));
  assert.match(asLink.text, /A file the user pointed you to · 0 KB/, 'its size read as her');
  const suggested = await okJson('context suggestions', post(remote + '/api/context/find', { key: started.key, project: tag, draft: 'what did the page say about the agent' }, tess));
  assert.ok(Array.isArray(suggested.groups), JSON.stringify(suggested).slice(0, 300));
  const src = await okJson('context source', get(remote + `/api/context/source?id=${encodeURIComponent('chat:' + started.key)}`, tess));
  assert.ok(src.messages.some(m => m.role === 'user' && m.text.includes(tag)), 'her conversation read for the preview');
  const whole = await okJson('context whole', post(remote + '/api/conversation/context-preview', { id: started.key, context: [{ type: 'chat', key: started.key, depth: 'full' }] }, tess));
  assert.match(whole.text, /The whole conversation: \d+ messages/);
  await okJson('snippet', post(remote + '/api/snippets', { id: started.key, scope: 'project', name: 'hello', body: 'Say hello', kind: 'snippet' }, tess));
  const snippets = await okJson('snippets', get(remote + `/api/snippets?id=${k}`, tess));
  assert.ok(snippets.items.some(i => i.name === 'hello'), JSON.stringify(snippets));
  theirs('.pi/prompts/hello.md');

  // Documents and notes, made and saved as her.
  await okJson('doc save', post(remote + '/api/doc/save', { path: proj + '/notes.md', text: '# saved by tess\n', actor: 'human', input: 'keyboard' }, tess));
  assert.equal(asTest(`cat ${proj}/notes.md`).stdout, '# saved by tess\n');
  theirs('notes.md');
  const doc = await okJson('doc create', post(remote + '/api/doc/create', { project: tag, name: 'Plan' }, tess));
  assert.equal(doc.path, proj + '/documents/Plan.md');
  theirs('documents/Plan.md');
  const note = await okJson('note', post(remote + '/api/notes/new', { project: tag, kind: 'text' }, tess));
  const page = await okJson('note to a page', post(remote + '/api/notes/convert', { path: note.path, to: 'ink', project: tag }, tess));
  theirs(path.relative(proj, page.path));
  const ink = await okJson('live ink', post(remote + '/api/ink/live', {
    path: page.path, client: 'ink-account-test-01', sha: page.sha,
    edits: [{ rev: 1, delta: { page: 0, add: [{ value: { pts: [100, 100, 0.5, 250, 200, 0.7], t0: 20, dur: 10, w: 2, color: '' } }] } }],
  }, tess));
  assert.equal(ink.saved, 1);
  assert.equal(require('../ink-format.js').parse(ink.text).pages[0].strokes.length, 1);
  const drawing = (op, extra = {}) => okJson('ink drawing ' + op, post(remote + '/api/ink/drawing', { path: page.path, op, ...extra }, tess));
  const snapshot = await drawing('read');
  const source = require('../ink-format.js').parse(snapshot.text);
  const staged = await drawing('stage', { page: 0, created: source.created, layout: source.layout,
    lines: [{ pts: [10, 12, .4, 110, 112, .5], w: 3, color: '', t0: Date.now(), dur: 0 }] });
  const applied = await drawing('apply', { draft: staged.draft });
  assert.equal(require('../ink-format.js').parse((await drawing('read')).text).pages[0].strokes.length, 2);
  await drawing('undo', { undo: applied.undo });
  assert.equal((await drawing('read')).text, snapshot.text, 'the account restored its own ink');
  theirs(path.relative(proj, page.path));
  const loose = await okJson('loose note', post(remote + '/api/notes/new', { kind: 'text' }, tess));
  assert.ok(loose.path.startsWith('/home/' + ACCOUNT + '/'), 'a note without a project is in her home: ' + loose.path);
  const readme = await okJson('files project', get(remote + `/api/files/project?name=${tag}`, tess));
  assert.equal(readme.readme && readme.readme.text, '# saved by tess\n');

  // The Files browser: rename, copy, delete into her own "recently deleted", bring back.
  await okJson('rename', post(remote + '/api/files/op', { name: tag, op: 'rename', rel: 'documents/Plan.md', to: 'Plan2.md' }, tess));
  await okJson('duplicate', post(remote + '/api/files/op', { name: tag, op: 'duplicate', rel: 'documents/Plan2.md' }, tess));
  theirs('documents/Plan2 copy.md');
  const gone = await okJson('delete', post(remote + '/api/files/op', { name: tag, op: 'delete', rel: 'documents/Plan2.md' }, tess));
  assert.equal(asTest(`test -e ${proj}/documents/Plan2.md`).status, 1);
  assert.equal(asTest(`ls ~/.local/share/chattering/deleted-files/${gone.id}`).stdout.trim(), 'Plan2.md', 'kept in her home');
  const deleted = await okJson('deleted', get(remote + `/api/files/deleted?name=${tag}`, tess));
  assert.deepEqual(deleted.items.map(i => i.rel), ['documents/Plan2.md']);
  await okJson('restore', post(remote + '/api/files/op', { name: tag, op: 'restore', id: gone.id }, tess));
  theirs('documents/Plan2.md');
  t.after(() => asTest(`rm -rf ~/.local/share/chattering/deleted-files ~/notes/chattering/notes/$(basename ${loose.path})`));

  // An HTML file's preview and its assets, read as her.
  asTest(`printf 'body{color:red}' > ${proj}/site/style.css`);
  const grant = await okJson('file preview', post(remote + '/api/file/preview', { id: started.key, path: proj + '/site/index.html' }, tess));
  assert.equal(await (await ok('asset', get(remote + grant.base + 'style.css'))).text(), 'body{color:red}');

  // Git, as the repository's owner (her), and history views of her project.
  const repos = await okJson('git repos', get(remote + '/api/git/repos?refresh=1', tess));
  assert.ok(repos.repos.some(r => r.root === proj), fail('her repository is listed: ' + JSON.stringify(repos.repos.map(r => r.root))));
  assert.ok(!repos.repos.some(r => r.root === secretDir), 'a repository her account cannot open is not listed');
  const hist = await okJson('git history', get(remote + `/api/git/file-history?repo=${encodeURIComponent(proj)}`, tess));
  assert.ok(hist.rows.some(r => r.relativePath === 'notes.md'), JSON.stringify(hist.rows.map(r => r.relativePath)));
  const commits = hist.repositories[0].commitCount;
  assert.ok(commits >= 1);
  await okJson('project history', get(remote + `/api/project/file-history?name=${tag}&light=1`, tess));
  const docs = await okJson('project docs', get(remote + `/api/project/docs?name=${tag}`, tess));
  assert.ok(docs.docs.some(d => d.rel === 'notes.md'), JSON.stringify(docs.docs.map(d => d.rel)));
  await okJson('history scope', get(remote + `/api/file/history-scope?path=${encodeURIComponent(proj + '/notes.md')}&project=${tag}`, tess));
  // The file ledger is off in this test server: the route answers, it is not refused.
  const touched = await get(remote + `/api/files/touched?path=${encodeURIComponent(proj + '/notes.md')}`, tess);
  assert.ok(touched.status === 200 || /ledger is unavailable/.test(await touched.text()), 'touched: ' + touched.status);
  const text = asTest(`cat ${proj}/notes.md`).stdout;
  const lineInfo = await okJson('line info', get(remote + `/api/file/line-info?path=${encodeURIComponent(proj + '/notes.md')}&sha=${require('crypto').createHash('sha256').update(text).digest('hex')}&line=1`, tess));
  assert.ok(lineInfo.kind, JSON.stringify(lineInfo));
  const committed = await okJson('doc commit', post(remote + '/api/doc/commit', { path: proj + '/notes.md', text: text + 'more\n' }, tess));
  assert.ok(committed.hash, JSON.stringify(committed));
  assert.equal(asTest(`git -C ${proj} log -1 --format=%an`).stdout.trim(), 'Tess', 'committed with her own git identity, by her account');
  // The owner's repository: closed to her, as Linux closes it.
  const closed = await get(remote + `/api/git/file-history?repo=${encodeURIComponent(secretDir)}`, tess);
  assert.equal(closed.status, 403);
  assert.doesNotMatch(await closed.text(), /owner secret commit/);
  const injected = await get(remote + `/api/git/file-history/interval?repo=${encodeURIComponent(proj)}&from=git:--output=${encodeURIComponent(proj + '/x')}&to=git:HEAD`, tess);
  assert.notEqual(injected.status, 200, 'an option is never passed to git as a commit');
  assert.equal(asTest(`test -e ${proj}/x`).status, 1);

  // Notebooks: her own rat (a stand-in in her ~/.local/bin, on her PATH)
  // runs her kernels, as her; a run's plot is read from her rat's folder and
  // kept with her project, as her.
  asTest(`mkdir -p ~/.local/bin && cat > ~/.local/bin/rat <<'SH'
#!/bin/sh
case "$1" in
  run) mkdir -p ~/.cache/rat/plots; printf 'PLOT-OF-%s' "$(id -un)" > ~/.cache/rat/plots/p1.png; echo "ran as $(id -un) in $(pwd)" ;;
  resolve) printf '{"name":"stub","cwd":"%s"}\\n' "$(pwd)" ;;
  doctor) printf '{"who":"%s"}\\n' "$(id -un)" ;;
  status) echo '[]' ;;
  *) echo '{}' ;;
esac
SH
chmod +x ~/.local/bin/rat && printf '# A notebook\\n' > ${proj}/nb.md`);
  t.after(() => asTest('rm -rf ~/.local/bin/rat ~/.cache/rat'));
  const ran = await okJson('run cell', post(remote + '/api/doc/run-cell', { doc: proj + '/nb.md', lang: 'python', code: 'print(1)' }, tess));
  assert.match(ran.out, new RegExp('ran as ' + ACCOUNT + ' in ' + proj), JSON.stringify(ran));
  const doctor = await okJson('doctor', get(remote + `/api/doc/doctor?doc=${encodeURIComponent(proj + '/nb.md')}`, tess));
  assert.equal(doctor.who, ACCOUNT);
  const plotPath = `/home/${ACCOUNT}/.cache/rat/plots/p1.png`;
  assert.equal(await (await ok('plot', get(remote + `/api/doc/plot?path=${encodeURIComponent(plotPath)}`, tess))).text(), 'PLOT-OF-' + ACCOUNT);
  const kept = await okJson('keep plots', post(remote + '/api/doc/plots', { doc: proj + '/nb.md', lang: 'python', paths: [plotPath] }, tess));
  assert.match(kept.images[0].src, /^_assets\/generated\/[0-9a-f]{12}\.png$/);
  theirs(kept.images[0].src);
  const notAPlot = await get(remote + `/api/doc/plot?path=${encodeURIComponent(path.join(secretDir, 'plan.md'))}`, tess);
  assert.notEqual(notAPlot.status, 200, 'only her rat\u2019s plot folder');

  // Projects: the folder pickers search her home; a project, an area and a
  // README are made as her; undoing a setup removes only her empty folder.
  const typed = await okJson('folders typed', get(remote + `/api/fs/folders?q=${encodeURIComponent('~/Projects/')}&for=add`, tess));
  assert.ok(typed.results.some(r => r.path === proj), fail('her Projects folder, listed as her: ' + JSON.stringify(typed).slice(0, 400)));
  const ownedBy = p => asTest(`stat -c %U '${p}'`).stdout.trim();
  const made = await okJson('create project', post(remote + '/api/project/create', { operation: 'create', name: tag + '-new', parent: '~/Projects' }, tess));
  assert.equal(made.cwd, `/home/${ACCOUNT}/Projects/${tag}-new`);
  assert.equal(ownedBy(made.cwd), ACCOUNT);
  assert.equal(ownedBy(made.cwd + '/.git'), ACCOUNT, 'git init ran as her');
  await okJson('readme', post(remote + '/api/files/readme', { project: made.project }, tess));
  assert.equal(ownedBy(made.cwd + '/README.md'), ACCOUNT);
  const undone = await post(remote + '/api/project/undo-setup', { project: made.project }, tess);
  assert.equal(undone.status, 200, await undone.clone().text());
  assert.equal((await undone.json()).folderRemoved, false, 'a folder with a README in it is kept');
  asTest(`rm -rf '${made.cwd}'`);
  const empty = await okJson('create empty', post(remote + '/api/project/create', { operation: 'create', name: tag + '-empty', parent: '~/Projects', git: false }, tess));
  assert.equal((await okJson('undo', post(remote + '/api/project/undo-setup', { project: empty.project }, tess))).folderRemoved, true);
  assert.equal(asTest(`test -e '${empty.cwd}'`).status, 1);
  const area = await okJson('area', post(remote + '/api/area/create', { project: tag, rel: 'analysis' }, tess));
  assert.equal(ownedBy(area.cwd), ACCOUNT);
  const areas = await okJson('area folders', get(remote + `/api/area/folders?project=${tag}`, tess));
  assert.ok(areas.folders.some(f => f.rel === 'analysis'), JSON.stringify(areas.folders).slice(0, 300));
  const outside = await post(remote + '/api/project/create', { operation: 'add', path: secretDir }, tess);
  assert.notEqual(outside.status, 200, 'a folder her account cannot open is not added for her');

  // A file this server can read but her account cannot stays closed.
  const secret = await get(remote + `/api/artifacts/blob?id=${k}&path=${encodeURIComponent(path.join(secretDir, 'plan.md'))}`, tess);
  assert.notEqual(secret.status, 200);
  assert.doesNotMatch(await secret.text(), /THE OWNER SECRET PLAN/);
  const complete = await get(remote + `/api/files/complete?id=${k}&q=${encodeURIComponent(secretDir + '/')}`, tess);
  assert.doesNotMatch(await complete.text(), /plan\.md/);
});

// Every agent's own program as the person (design/108): their Claude Code
// (a stand-in drawn and written like it, fixtures/fake-terminal-agent.js) on
// their own PATH, its conversations in their folder beside their Pi ones,
// Chattering's tools given their token's file; another account's
// conversation forked, never driven; a folder of an agent's own moved on
// purpose (scripts/account-agent-folders.js), then read as them.
test('a person on their own account: their own Claude Code and Codex, their folders, as them', { skip: skip || (!node && 'no node in the Nix store'), timeout: 240000 }, async t => {
  const tag = 'e2e-agents-' + process.pid + '-' + Date.now().toString(36);
  const TMP = path.join(os.homedir(), '.cache', 'chattering-test-homes');
  fs.mkdirSync(TMP, { recursive: true });
  const home = fs.mkdtempSync(path.join(TMP, 'accounts-'));
  const agent = path.join(home, '.pi', 'agent');
  fs.mkdirSync(path.join(agent, 'extensions'), { recursive: true });
  fs.writeFileSync(path.join(agent, 'auth.json'), '{}');
  fs.writeFileSync(path.join(agent, 'settings.json'), '{}');
  // The owner's own Claude Code: never the one started for her.
  const ownerClaude = path.join(home, 'owner-claude');
  fs.writeFileSync(ownerClaude, `#!/bin/sh\ntouch ${JSON.stringify(path.join(home, 'OWNER-CLAUDE-RAN'))}\nexit 3\n`, { mode: 0o755 });
  const people = path.join(accounts.DEFAULT_PEOPLE_DIR, ACCOUNT);
  const clean = () => asTest(`for l in ~/.gemini/antigravity-cli/conversations ~/.local/share/muse/sessions; do [ -L "$l" ] && rm "$l"; done; rm -rf ~/.claude ~/.codex ~/.local/bin/claude ~/.local/bin/codex ~/.local/share/chattering-fake-agent.js ~/.local/share/chattering-fake-codex.js ~/.local/state/chattering ~/fake-claude.who ~/fake-claude.argv ${people}/claude ${people}/codex ${people}/agy ${people}/muse`);
  clean();
  // Her Claude Code, on her PATH (~/.local/bin), and one Codex conversation
  // she had before, in Codex's own folder.
  const proj = path.join('/home', ACCOUNT, 'Projects', tag);
  const fake = fs.readFileSync(path.join(__dirname, 'fixtures', 'fake-terminal-agent.js')).toString('base64');
  const wrapper = `#!/bin/sh\nid -un > "$HOME/fake-claude.who"\nfor a in "$@"; do printf '%s\\n' "$a"; done > "$HOME/fake-claude.argv"\nFAKE_AGENT_STYLE=claude FAKE_AGENT_DELAY=200 FAKE_AGENT_PRIVATE=1 exec ${node} "$HOME/.local/share/chattering-fake-agent.js" "$@"\n`;
  assert.equal(asTest(`mkdir -p ${proj} ~/.local/bin ~/.local/share && echo ${fake} | base64 -d > ~/.local/share/chattering-fake-agent.js && echo ${Buffer.from(wrapper).toString('base64')} | base64 -d > ~/.local/bin/claude && chmod 755 ~/.local/bin/claude`).status, 0);
  const rollout = require('./helpers/codex-fixtures.js').currentRollout(proj, '01a0f000-0000-7000-8000-0000000000e2');
  const rolloutRel = '2026/10/30/rollout-2026-10-30T10-00-00-01a0f000-0000-7000-8000-0000000000e2.jsonl';
  assert.equal(asTest(`umask 077; mkdir -p ~/.codex/sessions/2026/10/30 && echo ${Buffer.from(rollout).toString('base64')} | base64 -d > ~/.codex/sessions/${rolloutRel}`).status, 0);

  const port = await freePort(), tlsPort = await freePort();
  registerConsole(port, 'install-tok');
  let log = '';
  const child = spawn(node, ['server.js'], { cwd: root, env: { ...process.env, ...require('./helpers/home-env.js').homeEnv(home), PORT: String(port), CHATTERING_TLS_PORT: String(tlsPort),
    CHATTERING_NO_WATCH: '1', CHATTERING_NO_LEDGER: '1', CHATTERING_NO_SYNC: '1', CHATTERING_CACHE_DIR: path.join(home, 'cache'), CHATTERING_CHECKPOINT_DIR: path.join(home, 'checkpoints'),
    CHATTERING_DELEGATION_ROOT: path.join(home, 'delegations'), PI_CODING_AGENT_DIR: agent, PI_AGENT_DIR: agent, CHATTERING_CLAUDE: ownerClaude, CHATTERING_LIVE_TERMINAL_IN_PROCESS: '1',
    CHATTERING_HOST: '', CHATTERING_LAN: '1', CHATTERING_PUBLIC_URL: '', CHATTERING_TOKEN: 'install-tok', CHATTERING_NODE: node, CHATTERING_PREVIEW_PORT: '0', CHATTERING_PREVIEW_TLS_PORT: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', b => log += b); child.stderr.on('data', b => log += b);
  t.after(async () => {
    await require('./helpers/cleanup.js').stopAndRemove(child, home);
    asTest(`rm -rf ${proj}; rmdir /home/${ACCOUNT}/Projects 2>/dev/null`);
    clean();
  });
  const local = 'http://127.0.0.1:' + port, remote = 'http://' + lanIp() + ':' + port;
  const post = (url, body, cookie) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });
  const get = (url, cookie) => fetch(url, { headers: cookie ? { Cookie: cookie } : {} });
  await until(async () => { try { return (await get(local + '/api/sessions')).ok; } catch { return false; } }, 30000, 'the server');
  const fail = what => what + '\n--- server log ---\n' + log.slice(-4000);

  const added = await (await post(local + '/api/users/add', { name: 'Tess' })).json();
  const tessIn = await fetch(remote + '/?token=' + encodeURIComponent(new URL(added.inviteLink).searchParams.get('token')), { redirect: 'manual' });
  const tess = (tessIn.headers.get('set-cookie') || '').split(';')[0];
  const linked = await (await post(local + '/api/users/account', { id: added.user.id, account: ACCOUNT, models: 'own' })).json();
  assert.equal(linked.account && linked.account.status, 'ready', fail(JSON.stringify(linked)));
  // Her Claude Code's folder became the link; Codex's, holding a
  // conversation, stays hers until moved on purpose.
  assert.equal(linked.account.agents.claude, 'linked', JSON.stringify(linked.account));
  assert.equal(linked.account.agents.codex, 'own-folder', JSON.stringify(linked.account));
  assert.equal(linked.account.programs.claude, `/home/${ACCOUNT}/.local/bin/claude`);
  assert.equal(asTest('readlink ~/.claude/projects').stdout.trim(), path.join(people, 'claude'));
  assert.equal(asTest('stat -c %a ~/.local/state/chattering/token').stdout.trim(), '600', 'her token, in a file only she reads');
  const status = await (await get(remote + '/api/live-terminal/status', tess)).json();
  assert.equal(status.installed.claude, true, 'her own Claude Code is offered to her');

  // A new Claude Code conversation, as her.
  const started = await post(remote + '/api/live-terminal/new', { harness: 'claude', folder: proj }, tess);
  const out = await started.json();
  assert.equal(started.status, 200, fail(JSON.stringify(out)));
  const ws = new WebSocket(remote.replace('http', 'ws') + '/api/live-terminal/ws?id=' + encodeURIComponent(out.key), { headers: { Cookie: tess } });
  const state = {}, answers = new Map();
  ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.t === 'patch') Object.assign(state, m.set); else if (answers.has(m.seq)) { answers.get(m.seq)(m); answers.delete(m.seq); } };
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  t.after(() => ws.close());
  ws.send(JSON.stringify({ t: 'hello', clientId: 'tess-' + tag, name: 'laptop' }));
  await until(() => state.composer && state.mode === 'compose', 20000, 'her Claude Code\u2019s box').catch(e => { throw new Error(fail(e.message + " state=" + JSON.stringify(state))); });
  const done = await new Promise(r => { answers.set(1, r); ws.send(JSON.stringify({ t: 'submit', text: 'hello ' + tag, seq: 1 })); });
  assert.equal(done.t, 'done', JSON.stringify(done));
  const st = await until(async () => { const x = await (await get(remote + '/api/live-terminal/status?id=' + encodeURIComponent(out.key), tess)).json(); return x.resolvedKey && x.indexed && x; }, 30000, 'its file found');
  const key = st.resolvedKey;
  assert.ok(key.startsWith('claude@' + ACCOUNT + ':'), key);
  assert.equal(asTest('cat ~/fake-claude.who').stdout.trim(), ACCOUNT, 'her program, as her');
  assert.ok(!fs.existsSync(path.join(home, 'OWNER-CLAUDE-RAN')), 'the owner\u2019s Claude Code was not started for her');
  const file = path.join(people, 'claude', key.slice(key.indexOf(':') + 1));
  // Made as Claude Code makes them (0700, 0600, FAKE_AGENT_PRIVATE): read
  // here all the same, the people folder's grant put back by her host.
  assert.equal(fs.statSync(file).uid, Number(execFileSync('id', ['-u', ACCOUNT], { encoding: 'utf8' })), 'the conversation is her account\u2019s');
  // Chattering's tools for her run: the copy every account may run, her
  // token's file (never the install's), this conversation's file.
  const argv = asTest('cat ~/fake-claude.argv').stdout.split('\n');
  const mcp = JSON.parse(argv.find(a => a.startsWith('--mcp-config=')).slice('--mcp-config='.length)).mcpServers.chattering;
  assert.ok(mcp.args[0].startsWith(accounts.DEFAULT_RUNTIME_DIR + '/'), mcp.args[0]);
  assert.equal(mcp.env.CHATTERING_TOKEN_FILE, `/home/${ACCOUNT}/.local/state/chattering/token`);
  assert.equal(mcp.env.CHATTERING_SESSION, file);
  assert.doesNotMatch(argv.join('\n'), /install-tok/);
  await until(async () => /Done: hello/.test(JSON.stringify((await (await get(remote + '/api/session?id=' + encodeURIComponent(key), tess)).json()).messages || [])), 20000, 'the reply in her view');

  // The owner reads it, and is told whose it is: a fork, never her program.
  const ownerPage = await (await get(local + '/api/session?id=' + encodeURIComponent(key))).json();
  assert.deepEqual([ownerPage.otherAccount && ownerPage.otherAccount.account, ownerPage.otherAccount && ownerPage.otherAccount.fork], [ACCOUNT, true]);
  const drive = await post(local + '/api/live-terminal/send', { id: key, text: 'as the owner' });
  assert.equal(drive.status, 409, 'the owner does not drive her conversation');
  // He may watch her program, not type into it.
  const watch = new WebSocket(local.replace('http', 'ws') + '/api/live-terminal/ws?id=' + encodeURIComponent(key), { headers: { Authorization: 'Bearer install-tok' } });
  const watched = new Map();
  watch.onmessage = ev => { const m = JSON.parse(ev.data); if (watched.has(m.seq)) { watched.get(m.seq)(m); watched.delete(m.seq); } };
  await new Promise((resolve, reject) => { watch.onopen = resolve; watch.onerror = reject; });
  watch.send(JSON.stringify({ t: 'hello', clientId: 'owner-' + tag, name: 'owner' }));
  const typed = await new Promise(r => { watched.set(1, r); watch.send(JSON.stringify({ t: 'submit', text: 'typed by the owner', seq: 1 })); });
  assert.equal(typed.t, 'refused', JSON.stringify(typed));
  assert.match(typed.error, /Tess|own account/);
  watch.close();
  const lastEid = [...ownerPage.messages].reverse().find(m => m.eid).eid;
  const ownerFork = await (await post(local + '/api/fork', { id: key, node: lastEid })).json();
  assert.ok(ownerFork.key && ownerFork.key.startsWith('claude:'), fail(JSON.stringify(ownerFork)));
  assert.ok(ownerFork.path.startsWith(path.join(home, '.claude', 'projects') + '/'), 'the owner\u2019s copy is in his folder');
  // Her own fork: in her folder, written as her.
  const herFork = await (await post(remote + '/api/fork', { id: key, node: lastEid }, tess)).json();
  assert.ok(herFork.key && herFork.key.startsWith('claude@' + ACCOUNT + ':'), fail(JSON.stringify(herFork)));
  assert.equal(fs.statSync(herFork.path).uid, Number(execFileSync('id', ['-u', ACCOUNT], { encoding: 'utf8' })));
  // She cannot drive the owner's copy either.
  assert.equal((await post(remote + '/api/live-terminal/send', { id: ownerFork.key, text: 'as Tess' }, tess)).status, 409);
  await post(remote + '/api/live-terminal/stop', { id: key }, tess);

  // Codex: its own folder still holds her conversation: not listed, not
  // started, said why. Moved on purpose, then read as her (her host).
  const sessions = async () => (await (await get(remote + '/api/sessions', tess)).json()).map(s => s.key);
  assert.ok(!(await sessions()).some(k => k.startsWith('codex@' + ACCOUNT + ':')));
  const move = spawnSync(process.execPath, [path.join(root, 'scripts', 'account-agent-folders.js'), ACCOUNT, '--yes', '--server', local], { encoding: 'utf8', env: { ...process.env, CHATTERING_TOKEN: 'install-tok' } });
  assert.equal(move.status, 0, move.stdout + move.stderr);
  assert.match(move.stdout, /Codex: moved/);
  assert.match(move.stdout, /Chattering: ok: .*Codex (linked|already)/);
  assert.equal(asTest('readlink ~/.codex/sessions').stdout.trim(), path.join(people, 'codex'));
  await post(local + '/api/rescan', {});
  const codexKey = 'codex@' + ACCOUNT + ':' + rolloutRel;
  await until(async () => (await sessions()).includes(codexKey), 20000, 'her Codex conversation listed');
  const codexPage = await (await get(remote + '/api/session?id=' + encodeURIComponent(codexKey), tess)).json();
  assert.match(JSON.stringify(codexPage.messages), /it now says squawk/, fail('read as her: ' + JSON.stringify(codexPage).slice(0, 300)));
  assert.equal(codexPage.otherAccount, null);

  // Her own Codex in Chattering's box (codex app-server, as her): menus,
  // a new conversation, a follow-up.
  const fakeCodex = fs.readFileSync(path.join(__dirname, 'fixtures', 'fake-codex.js')).toString('base64');
  assert.equal(asTest(`echo ${fakeCodex} | base64 -d > ~/.local/share/chattering-fake-codex.js && printf '#!/bin/sh\nexec ${node} "$HOME/.local/share/chattering-fake-codex.js" "$@"\n' > ~/.local/bin/codex && chmod 755 ~/.local/bin/codex`).status, 0);
  const rechecked = await (await post(local + '/api/users/account-check', { id: added.user.id })).json();
  assert.equal(rechecked.account.programs.codex, `/home/${ACCOUNT}/.local/bin/codex`, JSON.stringify(rechecked));
  const menus = await get(remote + '/api/codex/menus?cwd=' + encodeURIComponent(proj), tess);
  assert.equal(menus.status, 200, fail(await menus.clone().text()));
  const codexStart = await (await post(remote + '/api/conversation/start-loose', { harness: 'codex', folder: proj, prompt: 'Count the owls ' + tag }, tess)).json();
  assert.ok(codexStart.key && codexStart.key.startsWith('codex@' + ACCOUNT + ':'), fail(JSON.stringify(codexStart)));
  const codexFile = path.join(people, 'codex', codexStart.key.slice(codexStart.key.indexOf(':') + 1));
  assert.equal(fs.statSync(codexFile).uid, Number(execFileSync('id', ['-u', ACCOUNT], { encoding: 'utf8' })), 'written by her Codex');
  await until(async () => /Fake Codex heard: Count the owls/.test(JSON.stringify((await (await get(remote + '/api/session?id=' + encodeURIComponent(codexStart.key), tess)).json()).messages || [])), 30000, 'her Codex reply');
  const followUp = await post(remote + '/api/node/send', { id: codexStart.key, prompt: 'And the herons?' }, tess);
  assert.equal(followUp.status, 202, fail(await followUp.clone().text()));
  await until(async () => /Fake Codex heard: And the herons/.test(JSON.stringify((await (await get(remote + '/api/session?id=' + encodeURIComponent(codexStart.key), tess)).json()).messages || [])), 30000, 'her follow-up');
  // The owner reads her Codex conversation; he continues a copy, not hers.
  const ownerSend = await post(local + '/api/node/send', { id: codexStart.key, prompt: 'as the owner' });
  assert.equal(ownerSend.status, 409, await ownerSend.clone().text());
  assert.equal((await (await get(local + '/api/session?id=' + encodeURIComponent(codexStart.key))).json()).otherAccount.fork, false);

  // Her plans (design/109) are read by a process of hers, from her own
  // sign-ins: her Claude Code login (expired, so no network) is found and
  // said not readable; the owner's view has nothing of hers.
  assert.equal(asTest(`mkdir -p ~/.claude && umask 077 && echo '{"claudeAiOauth":{"accessToken":"sk-ant-oat-her","refreshToken":"r","expiresAt":1}}' > ~/.claude/.credentials.json && echo '{"oauthAccount":{"accountUuid":"acc-her","organizationUuid":"org-her"}}' > ~/.claude.json`).status, 0);
  const herPlans = await until(async () => {
    const r = await get(remote + '/api/plan-limits?wait=1', tess);
    assert.equal(r.status, 200, fail(await r.clone().text()));
    const v = await r.json();
    const u = (v.unread || []).find(x => x.cred === 'claude:default');
    return u && u.error && v;
  }, 90000, 'her plans read as her');
  assert.equal(herPlans.level, 'full');
  assert.match(herPlans.unread.find(x => x.cred === 'claude:default').error.code, /^(expired|renew)$/);
  assert.ok(!JSON.stringify(herPlans).includes('sk-ant-oat-her'), 'no token in the answer');
  const ownerPlans = await (await get(local + '/api/plan-limits')).json();
  assert.ok(!JSON.stringify(ownerPlans).includes('claude:default'), 'the owner sees none of her sign-ins');
  asTest('rm -f ~/.claude/.credentials.json ~/.claude.json');
});

// Claude subscriptions of her own (claude-accounts.js): a work one beside
// her personal one, made in her home, signed in by her own Claude Code as
// her, chosen for a conversation; never the owner's, never seen by him.
test('a person on their own account: Claude accounts of her own, signed in and chosen, as her', { skip: skip || (!node && 'no node in the Nix store'), timeout: 240000 }, async t => {
  const tag = 'e2e-claude-' + process.pid + '-' + Date.now().toString(36);
  const TMP = path.join(os.homedir(), '.cache', 'chattering-test-homes');
  fs.mkdirSync(TMP, { recursive: true });
  const home = fs.mkdtempSync(path.join(TMP, 'accounts-'));
  const agent = path.join(home, '.pi', 'agent');
  fs.mkdirSync(path.join(agent, 'extensions'), { recursive: true });
  fs.writeFileSync(path.join(agent, 'auth.json'), '{}');
  fs.writeFileSync(path.join(agent, 'settings.json'), '{}');
  // The owner's own Claude Code and his own other account: never hers.
  const ownerClaude = path.join(home, 'owner-claude');
  fs.writeFileSync(ownerClaude, `#!/bin/sh\ntouch ${JSON.stringify(path.join(home, 'OWNER-CLAUDE-RAN'))}\nexit 3\n`, { mode: 0o755 });
  fs.mkdirSync(path.join(home, '.claude-accounts', 'bigboss'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude-accounts', 'bigboss', '.credentials.json'), '{}', { mode: 0o600 });
  const people = path.join(accounts.DEFAULT_PEOPLE_DIR, ACCOUNT);
  const clean = () => asTest(`rm -rf ~/.claude ~/.claude.json ~/.claude-accounts ~/.local/bin/claude ~/.local/share/chattering-fake-agent.js ~/.local/share/chattering-fake-auth.js ~/.local/state/chattering ~/fake-claude.who ~/fake-claude.argv ~/fake-claude.configdir ${people}/claude`);
  clean();
  // Her Claude Code: `auth login` shows a link and takes the code (as the
  // real one: the login saved in CLAUDE_CONFIG_DIR), `auth status` says who;
  // otherwise the fake agent, noting which folder it was given.
  const proj = path.join('/home', ACCOUNT, 'Projects', tag);
  const fake = fs.readFileSync(path.join(__dirname, 'fixtures', 'fake-terminal-agent.js')).toString('base64');
  const auth = `const fs = require('fs'), path = require('path'), dir = process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME, '.claude');
if (process.argv[3] === 'status') { const ok = fs.existsSync(path.join(dir, '.credentials.json')); process.stdout.write(JSON.stringify({ loggedIn: ok, email: ok ? path.basename(dir) + '@work.example' : null, subscriptionType: ok ? 'team' : null })); process.exit(ok ? 0 : 1); }
process.stdin.setRawMode && process.stdin.setRawMode(true);
let code = '';
process.stdin.on('data', d => { code += d; if (!/[\\r\\n]/.test(code)) return; code = code.trim();
  if (code === 'good#abc') { fs.writeFileSync(path.join(dir, '.credentials.json'), '{"claudeAiOauth":{"accessToken":"sk-ant-oat-work"}}', { mode: 0o600 }); process.stdout.write('\\r\\nLogin successful.\\r\\n'); process.exit(0); }
  process.stdout.write('\\r\\nLogin failed: Request failed with status code 400\\r\\n'); process.exit(1); });
process.stdout.write('If the browser didn\\'t open, visit: https://claude.com/cai/oauth/authorize?code=true&client_id=x&state=' + require('os').userInfo().username + '\\r\\nPaste code here if prompted > ');
`;
  const wrapper = `#!/bin/sh\nif [ "$1" = auth ]; then exec ${node} "$HOME/.local/share/chattering-fake-auth.js" "$@"; fi\nid -un > "$HOME/fake-claude.who"\nprintf '%s' "\${CLAUDE_CONFIG_DIR:-main}" > "$HOME/fake-claude.configdir"\nFAKE_AGENT_STYLE=claude FAKE_AGENT_DELAY=200 FAKE_AGENT_PRIVATE=1 exec ${node} "$HOME/.local/share/chattering-fake-agent.js" "$@"\n`;
  const b64 = x => Buffer.from(x).toString('base64');
  assert.equal(asTest(`mkdir -p ${proj} ~/.local/bin ~/.local/share && echo ${fake} | base64 -d > ~/.local/share/chattering-fake-agent.js && echo ${b64(auth)} | base64 -d > ~/.local/share/chattering-fake-auth.js && echo ${b64(wrapper)} | base64 -d > ~/.local/bin/claude && chmod 755 ~/.local/bin/claude`).status, 0);

  const port = await freePort(), tlsPort = await freePort();
  registerConsole(port, 'install-tok');
  let log = '';
  const child = spawn(node, ['server.js'], { cwd: root, env: { ...process.env, ...require('./helpers/home-env.js').homeEnv(home), PORT: String(port), CHATTERING_TLS_PORT: String(tlsPort),
    CHATTERING_NO_WATCH: '1', CHATTERING_NO_LEDGER: '1', CHATTERING_NO_SYNC: '1', CHATTERING_CACHE_DIR: path.join(home, 'cache'), CHATTERING_CHECKPOINT_DIR: path.join(home, 'checkpoints'),
    CHATTERING_DELEGATION_ROOT: path.join(home, 'delegations'), PI_CODING_AGENT_DIR: agent, PI_AGENT_DIR: agent, CHATTERING_CLAUDE: ownerClaude, CHATTERING_LIVE_TERMINAL_IN_PROCESS: '1',
    CHATTERING_HOST: '', CHATTERING_LAN: '1', CHATTERING_PUBLIC_URL: '', CHATTERING_TOKEN: 'install-tok', CHATTERING_NODE: node, CHATTERING_PREVIEW_PORT: '0', CHATTERING_PREVIEW_TLS_PORT: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', b => log += b); child.stderr.on('data', b => log += b);
  t.after(async () => {
    await require('./helpers/cleanup.js').stopAndRemove(child, home);
    asTest(`rm -rf ${proj}; rmdir /home/${ACCOUNT}/Projects 2>/dev/null`);
    clean();
  });
  const local = 'http://127.0.0.1:' + port, remote = 'http://' + lanIp() + ':' + port;
  const post = (url, body, cookie) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });
  const get = (url, cookie) => fetch(url, { headers: cookie ? { Cookie: cookie } : {} });
  await until(async () => { try { return (await get(local + '/api/sessions')).ok; } catch { return false; } }, 30000, 'the server');
  const fail = what => what + '\n--- server log ---\n' + log.slice(-4000);
  const added = await (await post(local + '/api/users/add', { name: 'Tess' })).json();
  const tessIn = await fetch(remote + '/?token=' + encodeURIComponent(new URL(added.inviteLink).searchParams.get('token')), { redirect: 'manual' });
  const tess = (tessIn.headers.get('set-cookie') || '').split(';')[0];
  const linked = await (await post(local + '/api/users/account', { id: added.user.id, account: ACCOUNT, models: 'own' })).json();
  assert.equal(linked.account && linked.account.status, 'ready', fail(JSON.stringify(linked)));
  const as = async (p, body) => { const r = body === undefined ? await get(remote + p, tess) : await post(remote + p, body, tess); return { status: r.status, body: await r.json().catch(() => ({})) }; };
  const ids = list => (list || []).map(a => [a.id, a.signedIn]);

  // Hers: her personal login only, at first; none of the owner's.
  let mine = await as('/api/claude-accounts');
  assert.equal(mine.status, 200, fail(JSON.stringify(mine.body)));
  assert.equal(mine.body.own, true);
  assert.deepEqual(ids(mine.body.accounts), [['default', false]]);
  // A work account, made in her home, as her.
  mine = await as('/api/claude-accounts/add', { name: 'work' });
  assert.equal(mine.status, 200, fail(JSON.stringify(mine.body)));
  assert.deepEqual(ids(mine.body.accounts), [['default', false], ['work', false]]);
  assert.equal(asTest('stat -c %U ~/.claude-accounts/work').stdout.trim(), ACCOUNT, 'made as her');
  // Signed in by her own Claude Code: the link, a wrong code, then the right one.
  let login = await as('/api/claude-accounts/login', { id: 'work' });
  assert.equal(login.status, 200, fail(JSON.stringify(login.body)));
  assert.equal(login.body.url, 'https://claude.com/cai/oauth/authorize?code=true&client_id=x&state=' + ACCOUNT, 'her program, as her');
  const wrong = await as('/api/claude-accounts/code', { id: 'work', code: 'wrong#abc' });
  assert.deepEqual([wrong.body.ok, wrong.body.error], [false, 'Login failed: Request failed with status code 400']);
  await as('/api/claude-accounts/login', { id: 'work' });
  const right = await as('/api/claude-accounts/code', { id: 'work', code: 'good#abc' });
  assert.equal(right.body.ok, true, fail(JSON.stringify(right.body)));
  const work = right.body.accounts.find(a => a.id === 'work');
  assert.deepEqual([work.signedIn, work.email, work.plan], [true, 'work@work.example', 'team']);
  assert.equal(asTest('stat -c %U:%a ~/.claude-accounts/work/.credentials.json').stdout.trim(), ACCOUNT + ':600', 'her login, in her home');
  // Hers to pick, and her models; the owner's other account is not.
  const st = await as('/api/live-terminal/status');
  assert.deepEqual(st.body.claudeAccounts, [{ id: 'default', name: 'personal' }, { id: 'work', name: 'work' }]);
  const ready = (await as('/api/settings')).body.readyProviders;
  assert.ok(ready.includes('claude-code-work') && !ready.includes('claude-code-bigboss'), JSON.stringify(ready));
  // A Claude Code conversation answering as her work account.
  const started = await as('/api/live-terminal/new', { harness: 'claude', folder: proj, account: 'work' });
  assert.equal(started.status, 200, fail(JSON.stringify(started.body)));
  await until(() => asTest('cat ~/fake-claude.configdir').stdout.trim(), 20000, 'her Claude Code started');
  assert.equal(asTest('cat ~/fake-claude.configdir').stdout.trim(), `/home/${ACCOUNT}/.claude-accounts/work`, 'as her work account');
  assert.equal(asTest('cat ~/fake-claude.who').stdout.trim(), ACCOUNT);
  assert.ok(!fs.existsSync(path.join(home, 'OWNER-CLAUDE-RAN')));
  // Nor can she pick the owner's for it.
  assert.equal((await as('/api/conversation/claude-account', { id: started.body.key, account: 'bigboss' })).status, 403);
  // Removing it while it answers: refused, said why; then gone.
  const busy = await as('/api/claude-accounts/remove', { id: 'work' });
  assert.equal(busy.status, 409, JSON.stringify(busy.body));
  await as('/api/live-terminal/stop', { id: started.body.key });
  await until(async () => (await as('/api/claude-accounts/remove', { id: 'work' })).status === 200, 20000, 'removed once stopped');
  assert.equal(asTest('test -e ~/.claude-accounts/work && echo there || echo gone').stdout.trim(), 'gone');

  // The owner sees his, never hers (asking his own Claude Code who is signed in).
  await as('/api/claude-accounts/add', { name: 'work' });
  const his = await (await get(local + '/api/claude-accounts')).json();
  assert.deepEqual(ids(his.accounts).map(x => x[0]), ['default', 'bigboss']);
  assert.equal(his.own, false);
});

// The rest of design/108 as the person: the editor's AI commands on their
// own Pi and models; reviews kept by their own process beside their file
// history; a document shared by link, read as them; their delegated work,
// from their own records; vouching a file read as them; ink feedback sent to
// their conversation; the program log narrowed to their own calls.
test('a person on their own account: the editor\u2019s AI, reviews, links, delegated work, vouching, feedback and programs, as them', { skip: skip || (!node && 'no node in the Nix store'), timeout: 240000 }, async t => {
  const tag = 'e2e-rest-' + process.pid + '-' + Date.now().toString(36);
  const TMP = path.join(os.homedir(), '.cache', 'chattering-test-homes');
  fs.mkdirSync(TMP, { recursive: true });
  const home = fs.mkdtempSync(path.join(TMP, 'accounts-'));
  const agent = path.join(home, '.pi', 'agent');
  fs.mkdirSync(path.join(agent, 'extensions'), { recursive: true });
  fs.writeFileSync(path.join(agent, 'auth.json'), '{}');
  fs.writeFileSync(path.join(agent, 'settings.json'), '{}');
  const secretDir = path.join(home, 'Projects', 'secret');
  fs.mkdirSync(secretDir, { recursive: true });
  fs.writeFileSync(path.join(secretDir, 'plan.md'), 'THE OWNER SECRET PLAN\n');
  // The owner's conversation and delegated work: never hers to see or review.
  const ownerSess = path.join(agent, 'sessions', require('../runtime.js').piSessionDirName(secretDir));
  fs.mkdirSync(ownerSess, { recursive: true });
  const ownerId = '01a0owner' + '1'.repeat(27);
  fs.writeFileSync(path.join(ownerSess, `2026-10-24T10-00-00-000Z_${ownerId}.jsonl`), line({ type: 'session', version: 3, id: ownerId, timestamp: '2026-10-24T10:00:00.000Z', cwd: secretDir })
    + line({ type: 'message', id: 'm1', parentId: null, timestamp: '2026-10-24T10:00:01.000Z', message: { role: 'user', content: 'the owner asks' } }));
  const ownerTask = require('node:crypto').randomUUID();
  fs.mkdirSync(path.join(home, 'delegations', ownerTask), { recursive: true });
  fs.writeFileSync(path.join(home, 'delegations', ownerTask, 'request.json'), JSON.stringify({ id: ownerTask, sessionPath: path.join(ownerSess, 'x_' + ownerTask + '.jsonl'), status: 'succeeded', title: 'the owner\u2019s worker', createdAt: Date.now(), parentTaskId: null }));
  const proj = path.join('/home', ACCOUNT, 'Projects', tag);
  const TEXT = '# Essay\n\nTheir going to the store.\n';
  assert.equal(asTest(`mkdir -p ${proj} && echo ${Buffer.from(TEXT).toString('base64')} | base64 -d > ${proj}/notes.md`).status, 0);
  const herTask = require('node:crypto').randomUUID();
  const herRoot = `/home/${ACCOUNT}/.local/share/chattering/delegations`;

  const model = await fakeOpenAI({ reply: 'They are going to the store.' });
  const port = await freePort(), tlsPort = await freePort();
  registerConsole(port, 'install-tok');
  let log = '';
  const child = spawn(node, ['server.js'], { cwd: root, env: { ...process.env, ...require('./helpers/home-env.js').homeEnv(home), PORT: String(port), CHATTERING_TLS_PORT: String(tlsPort),
    CHATTERING_NO_WATCH: '1', CHATTERING_NO_LEDGER: '1', CHATTERING_NO_SYNC: '1', CHATTERING_CACHE_DIR: path.join(home, 'cache'), CHATTERING_CHECKPOINT_DIR: path.join(home, 'checkpoints'),
    CHATTERING_DELEGATION_ROOT: path.join(home, 'delegations'), PI_CODING_AGENT_DIR: agent, PI_AGENT_DIR: agent, CHATTERING_DISABLE_DELEGATION_CALLBACKS: '1',
    CHATTERING_HOST: '', CHATTERING_LAN: '1', CHATTERING_PUBLIC_URL: '', CHATTERING_TOKEN: 'install-tok', CHATTERING_NODE: node, CHATTERING_PREVIEW_PORT: '0', CHATTERING_PREVIEW_TLS_PORT: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', b => log += b); child.stderr.on('data', b => log += b);
  t.after(async () => {
    await require('./helpers/cleanup.js').stopAndRemove(child, home);
    await model.close();
    asTest(`rm -rf ${proj} ${herRoot}/${herTask} ~/.cache/chattering/feedback; rmdir /home/${ACCOUNT}/Projects 2>/dev/null; for d in ${sessionsRoot}/*; do grep -l '${tag}' "$d"/*.jsonl 2>/dev/null; done | xargs -r rm -f; find ${sessionsRoot} -mindepth 1 -type d -empty -delete`);
  });
  const local = 'http://127.0.0.1:' + port, remote = 'http://' + lanIp() + ':' + port;
  const post = (url, body, cookie) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });
  const get = (url, cookie) => fetch(url, { headers: cookie ? { Cookie: cookie } : {} });
  await until(async () => { try { return (await get(local + '/api/sessions')).ok; } catch { return false; } }, 30000, 'the server');
  const fail = what => what + '\n--- server log ---\n' + log.slice(-4000);
  const okJson = async (what, p) => { const r = await p; const text = await r.text(); assert.equal(r.status, 200, fail(what + ': ' + text.slice(0, 600))); return JSON.parse(text); };
  const uid = Number(execFileSync('id', ['-u', ACCOUNT], { encoding: 'utf8' }));

  const ai = await (await post(local + '/api/ai/server', { baseUrl: model.baseUrl })).json();
  const added = await (await post(local + '/api/users/add', { name: 'Tess' })).json();
  const tessIn = await fetch(remote + '/?token=' + encodeURIComponent(new URL(added.inviteLink).searchParams.get('token')), { redirect: 'manual' });
  const tess = (tessIn.headers.get('set-cookie') || '').split(';')[0];
  const linked = await (await post(local + '/api/users/account', { id: added.user.id, account: ACCOUNT, models: 'shared' })).json();
  assert.equal(linked.account && linked.account.status, 'ready', fail(JSON.stringify(linked)));
  // On the owner's models, the owner's plans are not hers to read in full (design/109).
  assert.equal((await okJson('plans', get(remote + '/api/plan-limits', tess))).level, 'status');
  // Her conversation in her project (it makes the project known here).
  const started = await okJson('start', post(remote + '/api/conversation/start-loose', { folder: proj, prompt: 'hello ' + tag, models: [{ provider: ai.name, modelId: 'fixture-chat' }] }, tess));
  const key = started.key;
  await until(async () => { const jobs = await (await get(local + '/api/jobs')).json(); const j = jobs.find(x => x.key === key); return j && j.status !== 'running' && j; }, 90000, 'her first run');
  const doc = path.join(proj, 'notes.md');

  // 1. The editor's AI command: her own Pi, her model, as her.
  const asked = model.requests.length;
  const res = await post(remote + '/api/doc/ai', { doc, command: 'grammar', request: { command: 'grammar', scope: 'prose', instruction: '', target: { from: 9, to: 34, text: 'Their going to the store.' }, block: { type: 'prose', text: 'Their going to the store.' }, document: TEXT } }, tess);
  assert.equal(res.status, 200, fail(await res.clone().text()));
  const events = (await res.text()).split('\n').filter(Boolean).map(l => JSON.parse(l));
  const done = events.find(e => e.type === 'done');
  assert.ok(done && /going to the store/.test(done.text), fail('doc ai: ' + JSON.stringify(events).slice(0, 600)));
  assert.ok(model.requests.length > asked, 'answered through her models (the key proxy)');
  assert.equal(asTest('ls -A ~/.cache/chattering/tmp 2>/dev/null').stdout.trim(), '', 'its system prompt file is gone');

  // 2. Reviews: kept by her own process; the owner's work is not hers to review.
  const review = await okJson('review', post(remote + '/api/reviews/conversation', { key }, tess));
  assert.ok(review.id, JSON.stringify(review));
  const opened = await okJson('open review', get(remote + '/api/reviews?id=' + encodeURIComponent(review.id), tess));
  assert.equal(opened.key, key);
  await okJson('comment', post(remote + '/api/reviews/comment', { id: review.id, text: 'looks right' }, tess));
  // Kept in her own store (her saved file history's database), read as her.
  const inStore = asTest(`${node} -e "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(require('os').homedir()+'/.local/share/chattering/checkpoints/metadata.sqlite',{readOnly:true});process.stdout.write(String(!!d.prepare('SELECT 1 FROM change_reviews WHERE id=?').get('${review.id}')))" 2>/dev/null`);
  assert.equal(inStore.stdout.trim(), 'true', 'her review is in her own store: ' + inStore.stderr);
  const ownerKey = (await (await get(local + '/api/sessions')).json()).find(s => s.key.includes(ownerId)).key;
  const theirs = await post(remote + '/api/reviews/conversation', { key: ownerKey }, tess);
  assert.notEqual(theirs.status, 200, 'the owner\u2019s conversation is not reviewed by her');
  assert.equal((await get(local + '/api/reviews?id=' + encodeURIComponent(review.id))).status, 200, 'the owner tier opens it from her store');

  // 3. A document shared by link: found as her; the owner's file is not hers to share.
  const share = await okJson('share', post(remote + '/api/shares', { path: doc, role: 'view' }, tess));
  assert.equal(share.share.path, doc);
  assert.notEqual((await post(remote + '/api/shares', { path: path.join(secretDir, 'plan.md'), role: 'view' }, tess)).status, 200);

  // 4. Delegated work: her own records, read by her process; not the owner's.
  assert.equal(asTest(`mkdir -p ${herRoot}/${herTask} && printf '%s' '${JSON.stringify({ id: herTask, sessionPath: '/nowhere/x_' + herTask + '.jsonl', status: 'succeeded', title: 'her worker', createdAt: Date.now(), parentTaskId: null })}' > ${herRoot}/${herTask}/request.json`).status, 0);
  const hers = await okJson('delegations', get(remote + '/api/delegations', tess));
  assert.ok(hers.tasks.some(x => x.id === herTask), fail(JSON.stringify(hers).slice(0, 400)));
  assert.ok(!hers.tasks.some(x => x.id === ownerTask), 'not the owner\u2019s workers');
  const ownerView = await okJson('owner delegations', get(local + '/api/delegations'));
  assert.ok(ownerView.tasks.some(x => x.id === ownerTask) && !ownerView.tasks.some(x => x.id === herTask));
  const detail = await okJson('detail', get(remote + '/api/delegations/detail?id=' + herTask, tess));
  assert.equal(detail.title, 'her worker');
  assert.notEqual((await get(remote + '/api/delegations/detail?id=' + ownerTask, tess)).status, 200);

  // 5. Vouching: the file read as her; the owner's file stays closed.
  const vouched = await okJson('vouch', post(remote + '/api/vouch', { path: doc, action: 'vouch' }, tess));
  assert.equal(vouched.text, TEXT);
  const status = await okJson('vouch status', post(remote + '/api/vouch/status', { path: doc }, tess));
  assert.ok(status.summary.vouched > 0, JSON.stringify(status).slice(0, 300));
  assert.notEqual((await post(remote + '/api/vouch', { path: path.join(secretDir, 'plan.md'), action: 'vouch' }, tess)).status, 200);
  const all = await okJson('vouch all', get(remote + '/api/vouch/all', tess));
  assert.ok(all.paths[doc], JSON.stringify(all));

  // 6. Ink feedback: kept in her home, sent to her conversation as a message.
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j0V8AAAAASUVORK5CYII=';
  const fed = await okJson('feedback', post(remote + '/api/file-feedback', { key, image: 'data:image/png;base64,' + png, path: doc, fromLine: 1, toLine: 3, page: 1, pages: 1 }, tess));
  assert.equal(fed.via, 'run', JSON.stringify(fed));
  assert.equal(asTest(`stat -c %U '${fed.pngPath}'`).stdout.trim(), ACCOUNT);

  // 8. Shared editing of her file: joined as her (read by her process), and
  // what she types is saved by her process, as her.
  {
    const { Y, syncProtocol, encoding, decoding } = require('../vendor/yjs-server/13.6.29/yjs-server.cjs');
    const ydoc = new Y.Doc();
    const ws = new WebSocket(remote.replace('http', 'ws') + '/api/collab/' + encodeURIComponent('file:' + doc), { headers: { Cookie: tess } });
    ws.binaryType = 'arraybuffer';
    let synced = false;
    const send = enc => { if (ws.readyState === 1) ws.send(encoding.toUint8Array(enc)); };
    ws.onmessage = ev => {
      const dec = decoding.createDecoder(new Uint8Array(ev.data));
      if (decoding.readVarUint(dec) !== 0) return;
      const enc = encoding.createEncoder(); encoding.writeVarUint(enc, 0);
      if (syncProtocol.readSyncMessage(dec, enc, ydoc, ws) === syncProtocol.messageYjsSyncStep2) synced = true;
      if (encoding.length(enc) > 1) send(enc);
    };
    ydoc.on('update', (update, origin) => { if (origin === ws) return; const enc = encoding.createEncoder(); encoding.writeVarUint(enc, 0); syncProtocol.writeUpdate(enc, update); send(enc); });
    await new Promise((resolve, reject) => { ws.onopen = () => { const enc = encoding.createEncoder(); encoding.writeVarUint(enc, 0); syncProtocol.writeSyncStep1(enc, ydoc); send(enc); resolve(); }; ws.onerror = () => reject(new Error('collab socket refused')); });
    await until(() => synced && ydoc.getText('content').toString() === TEXT, 15000, 'her file in the shared copy');
    ydoc.getText('content').insert(TEXT.length, 'Typed together.\n');
    await until(() => asTest(`cat ${doc}`).stdout.includes('Typed together.'), 20000, 'the shared copy saved');
    assert.equal(asTest(`stat -c %U ${doc}`).stdout.trim(), ACCOUNT, 'saved by her process: still her file');
    // An outside write on disk (agent, git, terminal) reaches her open/parked
    // shared editor even though the hub cannot watch or read her home folder.
    asTest(`printf '%s\n' '# Updated on disk' 'From her agent.' > '${doc}'`);
    await until(() => ydoc.getText('content').toString() === '# Updated on disk\nFrom her agent.\n', 10000, 'outside disk edit synced to her open collab doc');
    // Opening the file again (or reading it) while an existing tab/parked editor
    // holds the collab doc open reconciles with disk immediately.
    asTest(`printf '%s\n' '# Latest version' 'Fresh on disk.' > '${doc}'`);
    const reread = await okJson('re-read reconciles collab', get(remote + '/api/file/read?path=' + encodeURIComponent(doc), tess));
    assert.equal(reread.text, '# Latest version\nFresh on disk.\n');
    await until(() => ydoc.getText('content').toString() === '# Latest version\nFresh on disk.\n', 5000, 're-read immediately reconciled open collab doc');
    // A second tab joining while the first is still open also sees disk changes on join.
    asTest(`printf '%s\n' '# Third version' 'On second join.' > '${doc}'`);
    const ydoc2 = new Y.Doc();
    const ws2 = new WebSocket(remote.replace('http', 'ws') + '/api/collab/' + encodeURIComponent('file:' + doc), { headers: { Cookie: tess } });
    ws2.binaryType = 'arraybuffer';
    let synced2 = false;
    const send2 = enc => { if (ws2.readyState === 1) ws2.send(encoding.toUint8Array(enc)); };
    ws2.onmessage = ev => {
      const dec = decoding.createDecoder(new Uint8Array(ev.data));
      if (decoding.readVarUint(dec) !== 0) return;
      const enc = encoding.createEncoder(); encoding.writeVarUint(enc, 0);
      if (syncProtocol.readSyncMessage(dec, enc, ydoc2, ws2) === syncProtocol.messageYjsSyncStep2) synced2 = true;
      if (encoding.length(enc) > 1) send2(enc);
    };
    await new Promise((resolve, reject) => { ws2.onopen = () => { const enc = encoding.createEncoder(); encoding.writeVarUint(enc, 0); syncProtocol.writeSyncStep1(enc, ydoc2); send2(enc); resolve(); }; ws2.onerror = () => reject(new Error('second collab socket refused')); });
    await until(() => synced2 && ydoc2.getText('content').toString() === '# Third version\nOn second join.\n', 5000, 'second collab join reconciled disk immediately');
    await until(() => ydoc.getText('content').toString() === '# Third version\nOn second join.\n', 5000, 'first collab socket also updated on second join');
    ws2.close();
    ws.close();
    // The owner's file is not opened for her.
    const refused = new WebSocket(remote.replace('http', 'ws') + '/api/collab/' + encodeURIComponent('file:' + path.join(secretDir, 'plan.md')), { headers: { Cookie: tess } });
    const outcome = await new Promise(r => { refused.onopen = () => r('open'); refused.onerror = () => r('refused'); });
    assert.equal(outcome, 'refused');
  }

  // 7. Programs: her own calls of the log.
  const programs = await okJson('programs', get(remote + '/api/programs', tess));
  assert.ok(programs.programs.some(p => p.name === 'doc_grammar'), fail(JSON.stringify(programs).slice(0, 400)));
  const runs = await okJson('runs', get(remote + '/api/programs/runs?name=doc_grammar&module=chattering&purpose=all', tess));
  assert.ok(runs.total >= 1 && runs.runs.every(r => r.person === 'Tess'), JSON.stringify(runs).slice(0, 400));

  // 8. Her reading list (design/111): in her home, written by her process;
  // the owner's library is not hers, and hers is not the owner's.
  const library = `/home/${ACCOUNT}/notes/chattering/reading`;
  t.after(() => asTest(`rm -rf ${library}`));
  const mine = await okJson('reading', get(remote + '/api/reading', tess));
  assert.equal(mine.root, library);
  const body = 'Reading on her own account. '.repeat(40);
  const saved = await okJson('reading save', post(remote + '/api/reading/save', { url: 'https://example.org/' + tag, title: tag,
    article: { title: 'Hers ' + tag, content: `<p>${body}</p>`, textContent: body }, projects: [] }, tess));
  const dir = path.join(library, saved.item.id);
  assert.equal(asTest(`stat -c %U ${dir}/item.json ${dir}/article.md ${dir}/notes.md | sort -u`).stdout.trim(), ACCOUNT, 'kept by her process: her files');
  assert.equal(fs.existsSync(path.join(home, 'notes', 'chattering', 'reading', saved.item.id)), false, 'not in the owner’s library');
  const pdf = await fetch(remote + '/api/reading/upload?title=hers.pdf', { method: 'PUT', headers: { Cookie: tess, 'Content-Type': 'application/pdf' }, body: '%PDF-1.4\n%%EOF\n' });
  const pdfItem = (await pdf.json()).item;
  assert.equal(pdf.status, 200);
  const served = await fetch(remote + '/api/reading/file?' + new URLSearchParams({ id: pdfItem.id, name: 'paper.pdf' }), { headers: { Cookie: tess } });
  assert.equal(served.status, 200);
  assert.match(await served.text(), /^%PDF-1\.4/);
  const marked = await okJson('reading mark', post(remote + '/api/reading/mark', { id: saved.item.id, op: { add: { quote: 'Reading on her own account.', note: 'mine' } } }, tess));
  assert.equal(marked.marks.article.length, 1);
  assert.match(asTest(`cat ${dir}/notes.md`).stdout, /Note: mine/);
  // The owner's list does not show hers.
  assert.equal((await okJson('owner reading', get(local + '/api/reading'))).items.length, 0);
  // A browser she links saves to her list, as her.
  const pairing = await (await fetch(remote + '/api/browser/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Her browser' }) })).json();
  await okJson('link', post(remote + '/api/reading/link', { code: pairing.code }, tess));
  const cred = (await (await fetch(remote + '/api/browser/pair/poll', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pairing: pairing.pairing }) })).json()).credential;
  const viaBrowser = await (await fetch(remote + '/api/browser/device/save', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + cred },
    body: JSON.stringify({ url: 'https://example.org/browser-' + tag, title: 'From her browser' }) })).json();
  assert.ok(viaBrowser.item && viaBrowser.item.dir.startsWith(library + '/'), JSON.stringify(viaBrowser));
  assert.equal(asTest(`stat -c %U ${viaBrowser.item.dir}/item.json`).stdout.trim(), ACCOUNT);
});

test('Chattering v2 on her own Linux account: Hands worker, shared projects, hub project memory, sharing, single-truth index, and Just look symlinks', { skip: skip || (!node && 'no node in the Nix store'), timeout: 180000 }, async t => {
  const crypto = require('node:crypto');
  const tag = 'v2acct-' + process.pid + '-' + Date.now().toString(36);
  const TMP = path.join(os.homedir(), '.cache', 'chattering-test-homes');
  fs.mkdirSync(TMP, { recursive: true });
  const home = fs.mkdtempSync(path.join(TMP, 'accounts-v2-'));
  const agent = path.join(home, '.pi', 'agent');
  fs.mkdirSync(path.join(agent, 'extensions'), { recursive: true });
  fs.writeFileSync(path.join(agent, 'auth.json'), '{}');
  fs.writeFileSync(path.join(agent, 'settings.json'), '{}');
  const secretDir = path.join(home, 'Projects', 'secret');
  fs.mkdirSync(secretDir, { recursive: true });
  fs.writeFileSync(path.join(secretDir, 'plan.md'), 'THE OWNER SECRET PLAN\n');
  const shared = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-v2-shared-'));
  fs.chmodSync(shared, 0o755);

  // Her private project in /home/chattering-test/Projects/<tag> (unreadable by the hub)
  const proj = path.join('/home', ACCOUNT, 'Projects', tag);
  assert.equal(asTest(`mkdir -p ${proj} && echo "Tess local project rules for ${tag}" > ${proj}/AGENTS.md`).status, 0);

  // Hub shared project memory in owner's NOTES_DIR/projects/<slug>
  const tagSlug = `${tag.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 50)}-${crypto.createHash('sha256').update(tag).digest('hex').slice(0, 8)}`;
  const hubMemDir = path.join(home, 'notes', 'chattering', 'projects', tagSlug);
  fs.mkdirSync(hubMemDir, { recursive: true });
  fs.writeFileSync(path.join(hubMemDir, 'overview.md'), `Hub shared memory overview for ${tag}.\n`);

  // One existing Pi session owned by chattering-test in her real /var/lib/chattering/people/chattering-test/sessions folder
  const piDirName = require('../runtime.js').piSessionDirName(proj);
  const herSessDir = path.join(sessionsRoot, piDirName);
  const sessId = '01a0v2test' + crypto.randomBytes(8).toString('hex');
  const herSessFile = path.join(herSessDir, `2026-11-23T10-00-00-000Z_${sessId}.jsonl`);
  const seedLines = [
    JSON.stringify({ type: 'session', version: 3, id: sessId, timestamp: '2026-11-23T10:00:00.000Z', cwd: proj, tag }),
    JSON.stringify({ type: 'message', id: 'u1', parentId: null, timestamp: '2026-11-23T10:00:01.000Z', message: { role: 'user', content: `Hello from ${tag}` } }),
    JSON.stringify({ type: 'message', id: 'a1', parentId: 'u1', timestamp: '2026-11-23T10:00:02.000Z', message: { role: 'assistant', content: [{ type: 'text', text: `Verified reply for ${tag}` }], model: 'fixture-chat' } }),
  ].join('\n') + '\n';
  assert.equal(asTest(`mkdir -p ${herSessDir} && cat > ${herSessFile} <<'EOF'\n${seedLines}EOF`).status, 0);

  const model = await fakeOpenAI({ reply: 'Hello from the fixture, as asked.' });
  const port = await freePort(), tlsPort = await freePort();
  registerConsole(port, 'install-tok');
  let log = '';
  const child = spawn(node, ['server.js'], {
    cwd: root,
    env: {
      ...process.env,
      ...require('./helpers/home-env.js').homeEnv(home),
      PORT: String(port),
      CHATTERING_TLS_PORT: String(tlsPort),
      CHATTERING_PREVIEW_PORT: '0',
      CHATTERING_PREVIEW_TLS_PORT: '0',
      CHATTERING_NO_WATCH: '1',
      CHATTERING_NO_LEDGER: '1',
      CHATTERING_NO_SYNC: '1',
      CHATTERING_CACHE_DIR: path.join(home, 'cache'),
      CHATTERING_CHECKPOINT_DIR: path.join(home, 'checkpoints'),
      CHATTERING_DELEGATION_ROOT: path.join(home, 'delegations'),
      PI_CODING_AGENT_DIR: agent,
      PI_AGENT_DIR: agent,
      CHATTERING_HOST: '',
      CHATTERING_LAN: '1',
      CHATTERING_PUBLIC_URL: '',
      CHATTERING_TOKEN: 'install-tok',
      CHATTERING_NODE: node,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', b => log += b);
  child.stderr.on('data', b => log += b);

  const probeFile = `bwrap-probe-${tag}.txt`;
  t.after(async () => {
    await require('./helpers/cleanup.js').stopAndRemove(child, home);
    await model.close();
    fs.rmSync(shared, { recursive: true, force: true });
    asTest(`rm -rf ${proj} ${herSessDir} ${path.join(sessionsRoot, probeFile)}; rmdir /home/${ACCOUNT}/Projects 2>/dev/null || true`);
  });

  const local = 'http://127.0.0.1:' + port, remote = 'http://' + lanIp() + ':' + port;
  const post = (url, body, cookie) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });
  const get = (url, cookie) => fetch(url, { headers: cookie ? { Cookie: cookie } : {} });
  const fail = what => what + '\n--- server log ---\n' + log.slice(-3000);
  const okJson = async (label, p) => { const r = await p; const txt = await r.text(); assert.equal(r.status, 200, fail(`${label}: HTTP ${r.status}: ${txt}`)); return JSON.parse(txt); };

  await until(async () => { try { return (await get(local + '/api/v2/health')).ok; } catch { return false; } }, 30000, 'the server');

  const ai = await okJson('add ai server', post(local + '/api/ai/server', { baseUrl: model.baseUrl }));
  const added = await okJson('add Tess', post(local + '/api/users/add', { name: 'Tess' }));
  const tessIn = await fetch(remote + '/?token=' + encodeURIComponent(new URL(added.inviteLink).searchParams.get('token')), { redirect: 'manual' });
  const tess = (tessIn.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(tess, 'Tess has a session cookie');
  const linked = await okJson('link account', post(local + '/api/users/account', { id: added.user.id, account: ACCOUNT, models: 'shared' }));
  assert.equal(linked.account && linked.account.status, 'ready', fail(JSON.stringify(linked)));

  // Wait for her seeded Pi session to be scanned
  const key = await until(async () => {
    const list = await (await get(remote + '/api/sessions', tess)).json();
    const hit = Array.isArray(list) && list.find(s => s.key && s.key.includes(sessId));
    return hit ? hit.key : null;
  }, 20000, 'seeded account session in /api/sessions');

  // 1. Health & Projects (her private ~/Projects/<tag> via Hands worker + hub shared project)
  const v2Health = await okJson('v2 health', get(remote + '/api/v2/health', tess));
  assert.equal(v2Health.ok, true);
  assert.equal(v2Health.embedded, true);

  // Register a shared project on the hub so we verify BOTH her private folder and hub-registered shared projects appear!
  await okJson('create shared project', post(local + '/api/project/create', { name: 'shared-' + tag, cwd: shared }));
  const v2Projs = await okJson('v2 projects', get(remote + '/api/v2/projects', tess));
  assert.ok((v2Projs.projects || []).some(p => p.path === proj && p.hasMemory === true), 'v2 lists her private project with hub hasMemory via her account Hands worker: ' + JSON.stringify(v2Projs.projects).slice(0, 500));
  assert.ok((v2Projs.projects || []).some(p => p.name === 'shared-' + tag), 'v2 ALSO lists hub-registered shared projects: ' + JSON.stringify(v2Projs.projects).slice(0, 500));

  // 2. Hub shared project memory (NOTES_DIR/projects/<slug>) + her own local AGENTS.md!
  const v2Mem = await okJson('v2 memory', get(remote + '/api/v2/projects/memory?cwd=' + encodeURIComponent(proj) + '&projectId=' + encodeURIComponent(tag), tess));
  assert.ok(v2Mem.memory && v2Mem.memory.text.includes(`Hub shared memory overview for ${tag}`), 'hub NOTES_DIR project memory loads for account user: ' + JSON.stringify(v2Mem));
  assert.ok(v2Mem.memory.text.includes(`Tess local project rules for ${tag}`), 'account user local AGENTS.md merges with hub memory');

  // 3. Linux OS enforcement inside her Hands worker: reads her own files, denied owner's private secret!
  const v2ReadHers = await okJson('v2 read hers', get(remote + '/api/v2/files/read?cwd=' + encodeURIComponent(proj) + '&path=AGENTS.md', tess));
  assert.match(v2ReadHers.file.content, new RegExp(tag));
  const v2ReadSecret = await get(remote + '/api/v2/files/read?cwd=' + encodeURIComponent(secretDir) + '&path=plan.md', tess);
  assert.notEqual(v2ReadSecret.status, 200, 'her Hands worker cannot read the owner’s private folder');

  // 4. Isolation + explicit sharing via /api/access (see -> 403 on PATCH, act -> 200 on PATCH)
  const ownerV2Resp = await post(local + '/api/v2/conversations', { title: 'Owner private v2 ' + tag, cwd: shared });
  assert.equal(ownerV2Resp.status, 201);
  const ownerV2 = (await ownerV2Resp.json()).conversation;
  assert.equal((await get(remote + '/api/v2/conversations/' + encodeURIComponent(ownerV2.id), tess)).status, 403, 'unshared owner v2 chat is 403 for Tess');

  const shareSee = await fetch(local + '/api/access', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'v2:' + ownerV2.id, mode: 'listed', listed: { ['user:' + added.user.id]: 'see' } }),
  });
  assert.equal(shareSee.status, 200, 'owner shares v2 chat read-only with Tess');
  const tessSee = await okJson('tess reads shared v2', get(remote + '/api/v2/conversations/' + encodeURIComponent(ownerV2.id), tess));
  assert.equal(tessSee.canAct, false);
  const tessPatchBlocked = await fetch(remote + '/api/v2/conversations/' + encodeURIComponent(ownerV2.id), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Cookie: tess },
    body: JSON.stringify({ title: 'Should fail' }),
  });
  assert.equal(tessPatchBlocked.status, 403, 'read-only share blocks mutation');

  const shareAct = await fetch(local + '/api/access', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'v2:' + ownerV2.id, mode: 'listed', listed: { ['user:' + added.user.id]: 'act' } }),
  });
  assert.equal(shareAct.status, 200);
  const tessPatchOk = await fetch(remote + '/api/v2/conversations/' + encodeURIComponent(ownerV2.id), {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Cookie: tess },
    body: JSON.stringify({ title: 'Shared v2 edited by Tess ' + tag }),
  });
  assert.equal(tessPatchOk.status, 200, 'act share allows Tess to edit');

  // 5. Single storage truth: open her v1 conversation in v2 -> ONE row in /api/sessions (zero duplicates), searchable & readable via /api/records!
  const importedV2 = (await okJson('open-v1 in v2', post(remote + '/api/v2/open-v1', { key }, tess))).conversation;
  assert.ok(importedV2 && importedV2.id, JSON.stringify(importedV2));
  const v2Key = 'v2:' + importedV2.id;
  const tessSessions = await okJson('tess sessions', get(remote + '/api/sessions', tess));
  assert.ok(tessSessions.some(s => s.key === v2Key), 'unified v2 conversation appears in main /api/sessions sidebar');
  assert.equal(tessSessions.some(s => s.key === key), false, 'raw v1 duplicate is deduplicated from /api/sessions once opened in v2');
  const recShow = await okJson('records show v2', get(remote + '/api/records/show?id=' + encodeURIComponent(v2Key), tess));
  assert.match(recShow.text || '', new RegExp(`Verified reply for ${tag}`), 'chattering show reads v2 conversation: ' + JSON.stringify(recShow).slice(0, 300));
  const recSearch = await okJson('records search v2', get(remote + '/api/records/search?q=' + encodeURIComponent(tag), tess));
  assert.match(recSearch.text || '', new RegExp(tag), 'chattering search finds v2 conversation: ' + JSON.stringify(recSearch).slice(0, 300));

  // 6. Real Linux bwrap `Just look` check as ACCOUNT with her REAL ~/.pi/agent/sessions -> /var/lib/chattering/people/chattering-test/sessions symlink!
  const pubDir = fs.readdirSync(accounts.DEFAULT_RUNTIME_DIR).filter(d => d.startsWith('app-')).sort((a, b) =>
    fs.statSync(path.join(accounts.DEFAULT_RUNTIME_DIR, b)).mtimeMs - fs.statSync(path.join(accounts.DEFAULT_RUNTIME_DIR, a)).mtimeMs
  )[0];
  assert.ok(pubDir, 'published runtime dir exists for account');
  const sandboxMod = path.join(accounts.DEFAULT_RUNTIME_DIR, pubDir, 'v2', 'hands', 'sandbox.js');
  const probeScript = [
    `const sb = require(${JSON.stringify(sandboxMod)});`,
    `const { execFileSync } = require('node:child_process');`,
    `if (!sb.findBwrap(process.env)) { console.log('NO_BWRAP'); process.exit(0); }`,
    `const cmd = ${JSON.stringify(`echo ok > ~/.pi/agent/sessions/${probeFile} && (echo bad > ${proj}/blocked.txt 2>/dev/null && echo WROTE_PROJ || echo BLOCKED_PROJ)`)};`,
    `const w = sb.wrapCommand('/bin/sh', ['-c', cmd], { agentId: 'pi', cwd: ${JSON.stringify(proj)}, access: 'look', env: process.env });`,
    `process.stdout.write(execFileSync(w.file, w.args, { encoding: 'utf8' }));`,
  ].join(' ');
  const b64 = Buffer.from(probeScript, 'utf8').toString('base64');
  const lookRes = asTest(`${node} -e "eval(Buffer.from('${b64}','base64').toString('utf8'))"`);
  assert.equal(lookRes.status, 0, 'Just look bwrap as real account failed: ' + lookRes.stderr + '\n' + lookRes.stdout);
  if (!lookRes.stdout.includes('NO_BWRAP')) {
    assert.match(lookRes.stdout, /BLOCKED_PROJ/, 'Just look blocks project writes as real account');
    assert.equal(asTest(`cat ${path.join(sessionsRoot, probeFile)}`).stdout.trim(), 'ok', 'Just look writes through her real ~/.pi/agent/sessions symlink');
  }

  // 7. Sending a live v2 Pi message as Tess (`chattering-test`) succeeds without false "Pi is not installed for Tess" popup!
  const tessV2CreateResp = await post(remote + '/api/v2/conversations', { title: 'Tess v2 Pi ' + tag, cwd: proj, projectId: tag }, tess);
  assert.equal(tessV2CreateResp.status, 201, fail('tess create v2 conv failed: ' + await tessV2CreateResp.clone().text()));
  const tessV2Conv = (await tessV2CreateResp.json()).conversation;
  const tessV2Send = await post(remote + '/api/v2/conversations/' + encodeURIComponent(tessV2Conv.id) + '/send', {
    clientMsgId: 'msg-' + tag,
    text: 'hello from v2 ' + tag,
    accessMode: 'full',
    targets: [{ agentId: 'pi', accountId: 'default', modelId: ai.name + '/fixture-chat', modelLabel: 'fixture-chat' }],
  }, tess);
  assert.equal(tessV2Send.status, 200, fail('tess v2 pi send failed: ' + await tessV2Send.clone().text()));
  const tessV2Done = await until(async () => {
    const snap = await okJson('tess v2 snap', get(remote + '/api/v2/conversations/' + encodeURIComponent(tessV2Conv.id), tess));
    const reply = (snap.nodes || []).find(n => n.kind === 'assistant' && n.status === 'completed');
    return reply && snap;
  }, 60000, 'tess v2 pi reply');
  assert.ok(tessV2Done.nodes.some(n => n.kind === 'assistant' && /Hello from the fixture, as asked/.test(n.text || '')), 'Tess v2 Pi reply completed as her account');
});
