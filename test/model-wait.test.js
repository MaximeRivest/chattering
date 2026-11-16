'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { pathToFileURL } = require('node:url');
const { createModelWait, askedAgainMessage } = require('../model-wait.js');
const piDir = require('./helpers/pi-package.js').piPackageForTests();

// A provider stream as Pi's providers return it: async iteration + result().
function fakeStream() {
  const queue = [], waiters = [];
  let done = false, settle;
  const final = new Promise(r => { settle = r; });
  return {
    push(e) {
      if (e.type === 'done') settle(e.message);
      if (e.type === 'error') settle(e.error);
      const w = waiters.shift(); if (w) w({ value: e, done: false }); else queue.push(e);
    },
    end() { done = true; while (waiters.length) waiters.shift()({ value: undefined, done: true }); },
    [Symbol.asyncIterator]() {
      return { next: () => queue.length ? Promise.resolve({ value: queue.shift(), done: false })
        : done ? Promise.resolve({ value: undefined, done: true }) : new Promise(r => waiters.push(r)) };
    },
    result: () => final,
  };
}
const model = { api: 'anthropic-messages', provider: 'anthropic', id: 'm' };
const msg = (extra = {}) => ({ role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id, stopReason: 'stop', ...extra });
async function collect(stream) { const out = []; for await (const e of stream) { out.push(e); if (e.type === 'done' || e.type === 'error') break; } return out; }

test('a call that answers passes through untouched, and is not waiting afterwards', async () => {
  const mw = createModelWait();
  const inner = fakeStream();
  const wrapped = mw.wrap(async () => inner);
  const stream = await wrapped(model, {}, {});
  assert.ok(mw.oldest(), 'waiting before the first word');
  const final = msg({ content: [{ type: 'text', text: 'hi' }] });
  inner.push({ type: 'start', partial: msg() });
  inner.push({ type: 'text_start', contentIndex: 0, partial: final });
  inner.push({ type: 'done', reason: 'stop', message: final });
  inner.end();
  const events = await collect(stream);
  assert.deepEqual(events.map(e => e.type), ['start', 'text_start', 'done']);
  assert.equal(await stream.result(), final);
  assert.equal(mw.oldest(), null);
  assert.equal(mw.askAgain(), null, 'nothing to ask again');
});

test('asked again before the first word: the provider request is closed and Pi gets a retryable error', async () => {
  let t = 1000;
  const mw = createModelWait({ now: () => t });
  const inner = fakeStream();
  let seenSignal;
  const outer = new AbortController();
  const stream = await mw.wrap(async (_m, _c, o) => { seenSignal = o.signal; return inner; })(model, {}, { signal: outer.signal });
  inner.push({ type: 'start', partial: msg() });
  const events = [];
  const reading = (async () => { for await (const e of stream) { events.push(e); if (e.type === 'error') break; } })();
  await new Promise(r => setTimeout(r, 5));
  t += 130000;
  assert.deepEqual(mw.oldest(), { since: 1000, waitedMs: 130000 });
  assert.deepEqual(mw.askAgain(), { asked: 1, waitedMs: 130000 });
  await reading;
  assert.equal(seenSignal.aborted, true, 'the HTTP request is cancelled');
  assert.equal(outer.signal.aborted, false, 'the run itself is not aborted');
  assert.deepEqual(events.map(e => e.type), ['start', 'error']);
  const error = await stream.result();
  assert.equal(error.stopReason, 'error');
  assert.equal(error.errorMessage, askedAgainMessage(130000));
  assert.match(error.errorMessage, /2 min 10 s/);
  assert.equal(mw.askAgain(), null, 'once only');
});

test('after the first word nothing is asked again and the answer keeps coming', async () => {
  const mw = createModelWait();
  const inner = fakeStream();
  const stream = await mw.wrap(async () => inner)(model, {}, {});
  inner.push({ type: 'start', partial: msg() });
  inner.push({ type: 'thinking_start', contentIndex: 0, partial: msg() });
  const it = stream[Symbol.asyncIterator]();
  await it.next(); await it.next();
  assert.equal(mw.askAgain(), null);
  const final = msg({ content: [{ type: 'text', text: 'ok' }] });
  inner.push({ type: 'done', reason: 'stop', message: final });
  assert.equal((await it.next()).value.type, 'done');
  assert.equal(await stream.result(), final);
});

test('a call cut before even the provider accepted it still ends as one error', async () => {
  const mw = createModelWait();
  const inner = fakeStream();
  const stream = await mw.wrap(async () => inner)(model, {}, {});
  const reading = collect(stream);
  await new Promise(r => setTimeout(r, 5));
  assert.equal(mw.askAgain().asked, 1);
  const events = await reading;
  assert.deepEqual(events.map(e => e.type), ['error']);
  assert.equal(events[0].error.provider, 'anthropic');
});

test('a reader that only awaits result() (compaction, summaries) gets the answer, and can be asked again', async () => {
  const mw = createModelWait();
  const inner = fakeStream();
  const answered = await mw.wrap(async () => inner)(model, {}, {});
  const final = msg({ content: [{ type: 'text', text: 'summary' }] });
  inner.push({ type: 'start', partial: msg() });
  inner.push({ type: 'text_start', contentIndex: 0, partial: final });
  inner.push({ type: 'done', reason: 'stop', message: final });
  inner.end();
  assert.equal(await answered.result(), final);

  const silent = fakeStream();
  const cut = await mw.wrap(async () => silent)(model, {}, {});
  silent.push({ type: 'start', partial: msg() });
  await new Promise(r => setTimeout(r, 5));
  assert.equal(mw.askAgain().asked, 1);
  const error = await cut.result();
  assert.equal(error.stopReason, 'error');
  assert.match(error.errorMessage, /^timed out/);
});

test('wrapping is idempotent (sessions rebind)', () => {
  const mw = createModelWait();
  const once = mw.wrap(async () => fakeStream());
  assert.equal(mw.wrap(once), once);
});

test("the message is one Pi's own retry classifier accepts", { skip: !piDir && 'Pi is not installed here' }, async () => {
  // The same pi-ai the app's Pi loads (its own copy first, else the hoisted one).
  const candidates = [path.join(piDir, 'node_modules', '@earendil-works', 'pi-ai', 'dist', 'utils', 'retry.js'),
    path.join(piDir, '..', 'pi-ai', 'dist', 'utils', 'retry.js')];
  let file = null;
  for (const c of candidates) { try { await fs.access(c); file = c; break; } catch {} }
  assert.ok(file, 'pi-ai retry.js found');
  const { isRetryableAssistantError } = await import(pathToFileURL(file).href);
  assert.equal(isRetryableAssistantError({ stopReason: 'error', errorMessage: askedAgainMessage(125000) }), true);
});

test('real SDK: ask again on a silent call retries in the same run, the question sent once', {
  skip: !piDir && 'Pi executable is unavailable; real SDK integration is not validated', timeout: 60000,
}, async t => {
  const root = await fs.mkdtemp(path.join(os.homedir(), '.model-wait-test-'));
  t.after(() => require('./helpers/cleanup.js').stopAndRemove(null, root));
  const agent = path.join(root, '.pi', 'agent'); await fs.mkdir(agent, { recursive: true });
  await fs.writeFile(path.join(agent, 'settings.json'), JSON.stringify({ defaultProvider: 'fixture', defaultModel: 'one', defaultThinkingLevel: 'off', retry: { enabled: true, baseDelayMs: 50 } }));
  const env = { ...require('./helpers/home-env.js').systemEnv(), ...require('./helpers/home-env.js').homeEnv(root), PATH: process.env.PATH, PI_CODING_AGENT_DIR: agent, PI_AGENT_DIR: agent,
    PI_OFFLINE: '1', JITI_FS_CACHE: 'false', NODE_NO_WARNINGS: '1', FIXTURE_SILENT_ONCE: '1', FIXTURE_ECHO_HISTORY: '1', FIXTURE_REQUEST_MARKER: path.join(root, 'requests.txt') };
  const { stdout, stderr } = await promisify(execFile)(process.execPath, [path.join(__dirname, 'fixtures/pisdk-ask-again-probe.cjs')], { env, timeout: 55000, maxBuffer: 2 * 1024 * 1024 })
    .catch(e => { throw new Error((e.stderr || '') + (e.stdout || '') + e.message); });
  assert.ok(!stderr.includes('AssertionError'), stderr);
  const result = JSON.parse(stdout.trim().split('\n').at(-1));
  assert.equal(result.ok, true);
  assert.equal(result.retries, 1);
});
