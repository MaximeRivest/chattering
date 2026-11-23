'use strict';
// Other agents as answerers, through the real server (design/114): the
// model list, one question asked of a Pi model, Antigravity and Muse Code
// at once, each answer folded home under one question; one agent alone; a
// failure, a stop, "look only" kept by the kernel. The two programs are
// stand-ins that write the real programs' lines (test/fixtures/
// fake-guest.js); Pi's model call is replaced. No provider is called.
const { registerConsole, consoleFetch: fetch } = require('./helpers/console-fetch.js');
const TEST_TOKEN = 'test-install-token';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const fss = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { piPackageDir } = require('../pisdk-runtime');

const root = path.join(__dirname, '..');
const FAKE = path.join(__dirname, 'fixtures', 'fake-guest.js');
const AGY_DB = path.join(__dirname, 'fixtures', 'agy', 'a2e5ac21-7dd0-45aa-af46-3efea29c3b28.db');
const b64url = o => Buffer.from(JSON.stringify(o)).toString('base64url');
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function setup(t) {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'guest-answers-')));
  let child;
  t.after(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exit = new Promise(resolve => child.once('exit', resolve));
      child.kill('SIGTERM'); const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
      try { await exit; } finally { clearTimeout(timer); }
    }
    await fs.rm(home, { recursive: true, force: true, maxRetries: 5 });
  });
  const agent = path.join(home, '.pi', 'agent');
  const work = path.join(home, 'work');
  const dir = path.join(agent, 'sessions', 'fixture');
  await fs.mkdir(dir, { recursive: true });
  await fs.mkdir(work, { recursive: true });
  await fs.writeFile(path.join(work, 'note.txt'), 'the secret word is HERON\n');
  const source = path.join(dir, 'source.jsonl');
  const raw = [
    { type: 'session', version: 3, id: 'fixture', cwd: work },
    { type: 'message', id: 'question', parentId: null, timestamp: new Date().toISOString(), message: { role: 'user', content: 'What is the capital of France?' } },
    { type: 'message', id: 'answer', parentId: 'question', timestamp: new Date().toISOString(), message: { role: 'assistant', provider: 'fixture', model: 'pi-model', content: [{ type: 'text', text: 'Paris.' }] } },
  ].map(JSON.stringify).join('\n') + '\n';
  await fs.writeFile(source, raw);
  // The two programs, where Chattering is told to find them, and each one's
  // sign-in and model list where the real program keeps them.
  const bin = path.join(home, 'bin');
  await fs.mkdir(bin, { recursive: true });
  for (const who of ['agy', 'muse']) await fs.writeFile(path.join(bin, who), `#!/bin/sh\n# (the test server's own preload is not for this program)\nunset NODE_OPTIONS\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE)} ${who} "$@"\n`, { mode: 0o755 });
  const agyDir = path.join(home, '.gemini', 'antigravity-cli');
  await fs.mkdir(agyDir, { recursive: true });
  await fs.writeFile(path.join(agyDir, 'antigravity-oauth-token'), JSON.stringify({ token: { access_token: 'a', refresh_token: 'r' }, id_token: 'x.' + b64url({ email: 'person@example.com', sub: '1' }) + '.y' }));
  await fs.mkdir(path.join(home, '.config', 'muse'), { recursive: true });
  await fs.writeFile(path.join(home, '.config', 'muse', 'auth.json'), JSON.stringify({ schema_version: 1, providers: { meta: { access_token: 'a', user_email: 'person@example.org', subs_active: true } } }));
  await fs.mkdir(path.join(home, '.local', 'share', 'muse', 'model-catalog'), { recursive: true });
  await fs.writeFile(path.join(home, '.local', 'share', 'muse', 'model-catalog', 'meta.json'), JSON.stringify({ rows: [
    { model_id: 'fake-muse', display_label: 'fake-muse', visibility: 'visible', context_limit: 1000000, is_default: true, reasoning_effort_variants: [{ tier: 'high' }, { tier: 'max' }] },
    { model_id: 'fake-hidden', visibility: 'hidden', context_limit: 5 }] }));
  // Pi's model call, replaced: it writes the question and an answer as Pi does.
  const preload = path.join(home, 'fake-model.cjs');
  await fs.writeFile(preload, `
if (process.argv[1] === ${JSON.stringify(path.join(root, 'server.js'))}) {
  const fs = require('node:fs');
  const sdk = require(${JSON.stringify(path.join(root, 'pisdk.js'))});
  let n = 0;
  sdk.piHeadlessRun = (target, options) => {
    const lines = fs.readFileSync(target.sessionPath, 'utf8').trim().split('\\n').map(l => JSON.parse(l));
    const parent = lines.at(-1).id, ts = new Date().toISOString(), q = 'piq' + (++n), a = 'pia' + n;
    const done = (async () => {
      options.onEvent({ type: 'message_start', message: { role: 'assistant' } });
      await new Promise(r => setTimeout(r, 150));
      fs.appendFileSync(target.sessionPath,
        JSON.stringify({ type: 'message', id: q, parentId: parent, timestamp: ts, message: { role: 'user', content: [{ type: 'text', text: options.message }] } }) + '\\n' +
        JSON.stringify({ type: 'message', id: a, parentId: q, timestamp: ts, message: { role: 'assistant', provider: options.provider, model: options.modelId, content: [{ type: 'text', text: 'PI ANSWER to ' + options.message }], stopReason: 'stop' } }) + '\\n');
      options.onEvent({ type: 'message_end', message: { role: 'assistant', provider: options.provider, model: options.modelId, content: [{ type: 'text', text: 'PI ANSWER to ' + options.message }], stopReason: 'stop' } });
    })();
    return { done, abort: () => {} };
  };
  sdk.stopWarmSession = () => false;
  sdk.stopAllWarmSessions = () => 0;
}
`);
  const socket = net.createServer();
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port; await new Promise(resolve => socket.close(resolve));
  registerConsole(port, TEST_TOKEN);
  const state = { log: '' };
  child = spawn(process.execPath, ['server.js'], { cwd: root, env: { ...process.env,
    ...require('./helpers/home-env.js').homeEnv(home), PORT: String(port), CHATTERING_TOKEN: TEST_TOKEN, CHATTERING_HOST: '127.0.0.1', CHATTERING_NO_WATCH: '1', CHATTERING_NO_LEDGER: '1',
    CHATTERING_CACHE_DIR: path.join(home, 'cache'), CHATTERING_DELEGATION_ROOT: path.join(home, 'delegations'),
    CHATTERING_AGY: path.join(bin, 'agy'), CHATTERING_MUSE: path.join(bin, 'muse'), FAKE_AGY_DB: AGY_DB,
    PI_CODING_AGENT_DIR: agent, PI_AGENT_DIR: agent, NODE_OPTIONS: '--require=' + preload,
  }, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', b => state.log += b); child.stderr.on('data', b => state.log += b);
  const base = 'http://127.0.0.1:' + port;
  const get = async url => {
    const response = await fetch(base + url, { signal: AbortSignal.timeout(15000) });
    assert.ok(response.ok, url + ': ' + response.status); return response.json();
  };
  const send = async (url, body) => {
    const response = await fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) });
    return { status: response.status, body: await response.json() };
  };
  const post = async (url, body) => { const r = await send(url, body); assert.ok(r.status < 300 && !r.body.error, url + ': ' + JSON.stringify(r.body)); return r.body; };
  const key = 'pi:fixture/source.jsonl';
  let indexed = false;
  for (let i = 0; i < 400; i++) {
    try { if ((await get('/api/sessions')).some(s => s.key === key)) { indexed = true; break; } } catch {}
    if (child.exitCode !== null) break;
    await sleep(50);
  }
  assert.ok(indexed, state.log);
  const entries = async () => (await fs.readFile(source, 'utf8')).trim().split('\n').map(l => JSON.parse(l));
  const jobsDone = async ids => {
    for (let i = 0; i < 300; i++) {
      const jobs = (await get('/api/jobs')).filter(j => ids.includes(j.id));
      if (jobs.length === ids.length && jobs.every(j => j.status !== 'running')) return jobs;
      await sleep(50);
    }
    assert.fail('runs did not finish: ' + state.log.slice(-2000));
  };
  // The copies are folded home once every answer is in.
  const settled = async want => {
    for (let i = 0; i < 300; i++) {
      const list = await entries();
      if (want(list)) return list;
      await sleep(50);
    }
    assert.fail('answers did not fold home: ' + JSON.stringify((await entries()).map(e => [e.type, e.id, e.parentId, e.message && e.message.role])) + '\n' + state.log.slice(-3000));
  };
  const answersOf = list => list.filter(e => e.type === 'message' && e.message.role === 'assistant');
  return { home, work, source, key, get, post, send, entries, jobsDone, settled, answersOf, state, agent };
}

test('one question to a Pi model, Antigravity and Muse Code: three answers under one question', { timeout: 90000 }, async t => {
  try { piPackageDir(); } catch { return t.skip('Native Pi package is not installed'); }
  const s = await setup(t);

  // The model menu: each agent that is signed in, as a provider of its own.
  const cat = await s.get('/api/models');
  const ids = cat.models.map(m => m.id);
  for (const id of ['agy/fake-fast', 'agy/fake-deep', 'muse/fake-muse', 'muse/fake-muse:max']) assert.ok(ids.includes(id), id + ' missing from ' + ids.filter(i => /^(agy|muse)/.test(i)).join(', '));
  assert.ok(!ids.includes('muse/fake-hidden'));
  assert.ok(cat.readyProviders.includes('agy') && cat.readyProviders.includes('muse'));
  const agyInfo = cat.guests.find(g => g.provider === 'agy'), museInfo = cat.guests.find(g => g.provider === 'muse');
  assert.equal(agyInfo.email, 'person@example.com');
  assert.equal(agyInfo.name, 'Antigravity');
  assert.equal(museInfo.email, 'person@example.org');
  assert.equal(museInfo.plan, 'subscription');

  const models = [{ provider: 'fixture', modelId: 'pi-model' }, { provider: 'agy', modelId: 'fake-fast', access: 'full' }, { provider: 'muse', modelId: 'fake-muse:max', access: 'full' }];
  const out = await s.post('/api/node/send', { id: s.key, prompt: 'And of Italy?', models });
  assert.equal(out.runs.length, 3);
  assert.deepEqual(out.runs.map(r => r.model), ['fixture/pi-model', 'agy/fake-fast', 'muse/fake-muse:max']);
  const jobs = await s.jobsDone(out.runs.map(r => r.jobId));
  assert.deepEqual(jobs.map(j => j.status), ['done', 'done', 'done'], JSON.stringify(jobs.map(j => [j.model, j.status, j.error])));
  const list = await s.settled(l => s.answersOf(l).length === 4);
  const prompts = list.filter(e => e.type === 'message' && e.message.role === 'user' && JSON.stringify(e.message.content).includes('And of Italy?'));
  assert.equal(prompts.length, 1, 'one question, not one per answerer');
  assert.equal(prompts[0].chattering.kind, 'parallel');
  const byId = new Map(list.filter(e => e.id).map(e => [e.id, e]));
  const under = (id, top) => { for (let cur = byId.get(id); cur; cur = byId.get(cur.parentId)) if (cur.id === top) return true; return false; };
  const answers = s.answersOf(list).filter(a => a.id !== 'answer');
  for (const a of answers) assert.ok(under(a.id, prompts[0].id), a.message.provider + '\u2019s answer hangs from the question');
  const agy = answers.find(a => a.message.provider === 'agy'), muse = answers.find(a => a.message.provider === 'muse'), pi = answers.find(a => a.message.provider === 'fixture');
  assert.ok(pi && /PI ANSWER to And of Italy\?/.test(pi.message.content[0].text));
  // Each agent was given the conversation so far and the question last.
  const agyText = agy.message.content.find(b => b.type === 'text').text;
  assert.match(agyText, /ANTIGRAVITY ANSWER · model=fake-fast · history=yes/);
  assert.match(agyText, /q=And of Italy\?$/);
  assert.equal(agy.message.model, 'fake-fast');
  assert.equal(agy.message.usage.totalTokens, 0);
  assert.equal(agy.chatteringGuest.access, 'full');
  assert.equal(agy.chatteringGuest.usage.total, 7786);
  // What it did, from its own record (a real Antigravity database).
  assert.ok(agy.chatteringGuest.steps.length > 0, 'steps read from its own record');
  assert.equal(agy.chatteringGuest.record.id, 'a2e5ac21-7dd0-45aa-af46-3efea29c3b28');
  const museText = muse.message.content.find(b => b.type === 'text').text;
  assert.match(museText, /MUSE ANSWER · model=fake-muse · history=yes .*effort=max/);
  assert.equal(muse.message.model, 'fake-muse:max', 'the model as it was picked');
  assert.equal(muse.chatteringGuest.effort, 'max');
  // The person who asked is recorded on the question, as for Pi's runs.
  assert.ok(list.some(e => e.type === 'custom' && e.customType === 'chattering-author'));

  // Antigravity's own record of the run is not a conversation of its own in the lists.
  const sessions = await s.get('/api/sessions');
  assert.ok(!sessions.some(x => /a2e5ac21/.test(x.key) && !x.hiddenFanout), 'its record is kept out of the lists');
  // The copies are gone from the lists too.
  assert.deepEqual(sessions.filter(x => x.key.startsWith('pi:') && !x.hiddenFanout).map(x => x.key), [s.key]);

  // Read as a conversation: its steps are shown with its answer.
  // (Once the folded file is read again: a moment after it is written.)
  let view, shown;
  for (let i = 0; i < 100 && !shown; i++) {
    view = await s.get('/api/session?id=' + encodeURIComponent(s.key));
    shown = view.messages.find(m => m.role === 'assistant' && m.provider === 'agy');
    if (!shown) await sleep(50);
  }
  assert.ok(shown, 'the folded conversation shows Antigravity\u2019s answer');
  assert.equal(shown.guest.harness, 'agy');
  assert.equal(shown.guest.access, 'full');
  assert.ok(view.messages.some(m => m.role === 'tool' && m.guestStep), 'its steps are rows of the transcript');
});

test('one agent alone answers on a copy; a failure and a stop say so; a merge is Pi\u2019s', { timeout: 90000 }, async t => {
  try { piPackageDir(); } catch { return t.skip('Native Pi package is not installed'); }
  const s = await setup(t);
  await s.get('/api/models');

  // Alone: still its own program, on a copy that folds home.
  const solo = await s.post('/api/node/send', { id: s.key, prompt: 'Only you: and of Spain?', models: [{ provider: 'muse', modelId: 'fake-muse', access: 'full' }] });
  assert.equal(solo.job.model, 'muse/fake-muse');
  assert.equal(solo.job.fanoutRootKey, s.key);
  await s.jobsDone([solo.job.id]);
  let list = await s.settled(l => s.answersOf(l).length === 2);
  const answer = s.answersOf(list).find(a => a.message.provider === 'muse');
  assert.match(answer.message.content[0].text, /MUSE ANSWER · model=fake-muse · history=yes/);
  assert.equal(answer.chatteringGuest.access, 'full');
  // The next one reads that answer as part of the conversation.
  const next = await s.post('/api/node/send', { id: s.key, prompt: 'And of Portugal?', models: [{ provider: 'agy', modelId: 'fake-deep', access: 'full' }] });
  await s.jobsDone([next.job.id]);
  list = await s.settled(l => s.answersOf(l).length === 3);
  const question = list.find(e => e.type === 'message' && e.message.role === 'user' && JSON.stringify(e.message.content).includes('Portugal'));
  const byId = new Map(list.filter(e => e.id).map(e => [e.id, e]));
  let cur = question, sawSpain = false;
  while (cur) { if (cur.id === answer.id) sawSpain = true; cur = byId.get(cur.parentId); }
  assert.ok(sawSpain, 'the conversation went on from the first agent\u2019s answer');

  // It fails: the run says why, in the program's words; nothing is written.
  const failed = await s.post('/api/node/send', { id: s.key, prompt: 'GUEST-FAIL please', models: [{ provider: 'agy', modelId: 'fake-fast', access: 'full' }] });
  const [failJob] = await s.jobsDone([failed.job.id]);
  assert.equal(failJob.status, 'error');
  assert.match(failJob.error, /quota exhausted for fake/);
  // It ends without a word: said, with what it was refused.
  const silent = await s.post('/api/node/send', { id: s.key, prompt: 'GUEST-SILENT please', models: [{ provider: 'agy', modelId: 'fake-fast', access: 'full' }] });
  const [silentJob] = await s.jobsDone([silent.job.id]);
  assert.equal(silentJob.status, 'error');
  assert.match(silentJob.error, /gave no answer/);
  await sleep(300);
  assert.equal(s.answersOf(await s.entries()).length, 3, 'no answer was invented for the failures');

  // Stopped while it works: its program is gone, the run says stopped.
  const hung = await s.post('/api/node/send', { id: s.key, prompt: 'GUEST-HANG please', models: [{ provider: 'muse', modelId: 'fake-muse', access: 'full' }] });
  let running = null;
  for (let i = 0; i < 100 && !running; i++) { running = (await s.get('/api/jobs')).find(j => j.id === hung.job.id && /streaming|running/.test(j.statusText || '') && j.status === 'running'); if (!running) await sleep(50); }
  assert.ok(running, 'the run started');
  await sleep(300);
  await s.post('/api/run/abort', { jobId: hung.job.id });
  const [stopped] = await s.jobsDone([hung.job.id]);
  assert.equal(stopped.status, 'done');
  assert.match(stopped.statusText, /stopped|aborted/);

  // Not signed in: refused before any copy is made, with what to do.
  await fs.rm(path.join(s.home, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'));
  await s.get('/api/models?refresh=1');
  const before = (await s.get('/api/sessions')).length;
  const refused = await s.send('/api/node/send', { id: s.key, prompt: 'Anyone?', models: [{ provider: 'fixture', modelId: 'pi-model' }, { provider: 'agy', modelId: 'fake-fast', access: 'full' }] });
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /Antigravity is not signed in/);
  assert.equal((await s.get('/api/sessions')).length, before, 'no copy was made for a question that could not be asked of everyone');
});

test('"look only" is kept by the kernel: the agent runs, reads, and cannot create a file', { timeout: 90000 }, async t => {
  try { piPackageDir(); } catch { return t.skip('Native Pi package is not installed'); }
  if (!require('../harness/guest-host.js').findBwrap()) return t.skip('bubblewrap is not on this system');
  const s = await setup(t);
  await s.get('/api/models');
  const made = path.join(s.work, 'guest-wrote.txt');

  const look = await s.post('/api/node/send', { id: s.key, prompt: 'GUEST-WRITE now', models: [{ provider: 'agy', modelId: 'fake-fast' }, { provider: 'muse', modelId: 'fake-muse' }] });
  const jobs = await s.jobsDone(look.runs.map(r => r.jobId));
  assert.deepEqual(jobs.map(j => j.status), ['done', 'done'], JSON.stringify(jobs.map(j => [j.model, j.status, j.error])) + s.state.log.slice(-1500));
  let list = await s.settled(l => s.answersOf(l).length === 3);
  for (const a of s.answersOf(list).filter(x => x.chatteringGuest)) {
    assert.equal(a.chatteringGuest.access, 'look', 'look only unless full access was chosen');
    assert.match(a.message.content.find(b => b.type === 'text').text, /write=refused \(EROFS\)/, a.message.provider);
  }
  assert.equal(fss.existsSync(made), false);

  // Full access, chosen: the same request is carried out.
  const full = await s.post('/api/node/send', { id: s.key, prompt: 'GUEST-WRITE again', models: [{ provider: 'muse', modelId: 'fake-muse', access: 'full' }] });
  await s.jobsDone([full.job.id]);
  list = await s.settled(l => s.answersOf(l).length === 4);
  assert.match(s.answersOf(list).at(-1).message.content[0].text, /write=ok/);
  assert.equal(fss.readFileSync(made, 'utf8'), 'muse\n');
});
