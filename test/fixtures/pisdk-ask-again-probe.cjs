'use strict';
// A real Pi (SDK worker) whose provider accepts the first request and then
// says nothing: "ask again" must cut that call, Pi's own retry must ask
// again in the same run, and the question must reach the model once.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const sdk = require('../../pisdk');
const root = process.env.HOME;
const fixture = path.join(__dirname, 'pisdk-probe.ts');
const sleep = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  const cwd = path.join(root, 'work'); await fs.mkdir(cwd, { recursive: true });
  const target = { cwd, env: process.env, extraArgs: ['-e', fixture] };
  const begun = await sdk.piBeginWarm(target);
  const events = [];
  const run = sdk.piHeadlessRun({ ...target, sessionPath: begun.file }, { provider: 'fixture', modelId: 'one', message: 'hello there', onEvent: e => events.push(e) });
  // The provider accepted the request (Pi's message_start), no word follows.
  for (let i = 0; i < 500 && !events.some(e => e.type === 'message_start' && e.message?.role === 'assistant'); i++) await sleep(10);
  assert.ok(events.some(e => e.type === 'message_start' && e.message?.role === 'assistant'), 'the silent call started');
  await sleep(150);
  assert.ok(!events.some(e => e.type === 'message_update'), 'no word came');
  const asked = await run.askAgain();
  assert.equal(asked && asked.asked, 1, 'one waiting call was asked again');
  await run.done;
  const retry = events.find(e => e.type === 'auto_retry_start');
  assert.ok(retry, "Pi's own retry took over");
  assert.match(retry.errorMessage, /timed out: no word from the model/);
  const ends = events.filter(e => e.type === 'message_end' && e.message?.role === 'assistant');
  assert.equal(ends.at(-1).message.stopReason, 'stop');
  // FIXTURE_ECHO_HISTORY: the model saw the question once.
  assert.equal(ends.at(-1).message.content[0].text, 'Fixture reply after 1 user messages.');
  const marker = await fs.readFile(process.env.FIXTURE_REQUEST_MARKER, 'utf8');
  assert.match(marker, /silent call closed/, 'the silent request was closed, not left open');
  const entries = (await fs.readFile(begun.file, 'utf8')).trim().split('\n').map(JSON.parse);
  const users = entries.filter(e => e.type === 'message' && e.message.role === 'user');
  assert.equal(users.length, 1, 'the question is in the file once');
  assert.ok(entries.some(e => e.type === 'message' && e.message.role === 'assistant' && /timed out: no word/.test(e.message.errorMessage || '')), 'the cut attempt is on record');
  // Once the answer has come, there is nothing to ask again.
  const after = sdk.piHeadlessRun({ ...target, sessionPath: begun.file }, { provider: 'fixture', modelId: 'one', message: 'again' });
  await after.done;
  console.log(JSON.stringify({ asked, retries: events.filter(e => e.type === 'auto_retry_start').length, ok: true }));
})().catch(e => { console.error(e.stack); process.exitCode = 1; }).finally(() => { sdk.stopAllWarmSessions(); });
