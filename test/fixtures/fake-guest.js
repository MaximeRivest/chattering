#!/usr/bin/env node
'use strict';
// A stand-in for Antigravity CLI (`agy`) and Muse Code (`muse`) answering
// without their screen (design/114): the lines the real programs wrote on
// 2026-11-19 (agy 1.3.4, Muse Code 1.4.6), with words a test can steer.
// No model is called.
//
//   node fake-guest.js agy models
//   node fake-guest.js agy -p= --input-format stream-json --output-format stream-json …
//   node fake-guest.js muse exec --json --yolo --prompt-file F …
//   node fake-guest.js agy -p=…            (not signed in: its sign-in, at a terminal)
//   node fake-guest.js gcloud auth application-default login --no-launch-browser
//
// Words in the question steer it: GUEST-FAIL (ends in an error),
// GUEST-HANG (says one word, then waits to be stopped), GUEST-WRITE (tries
// to create guest-wrote.txt in its folder and says whether it could),
// GUEST-SILENT (ends well without a word).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const [who, ...args] = process.argv.slice(2);
const out = o => process.stdout.write(JSON.stringify(o) + '\n');
const flag = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const lastLine = t => String(t).trim().split('\n').filter(Boolean).pop() || '';
function tryWrite() {
  try { fs.writeFileSync(path.join(process.cwd(), 'guest-wrote.txt'), who + '\n'); return 'ok'; }
  catch (e) { return 'refused (' + e.code + ')'; }
}
function words(question, model, extra = '') {
  return [who === 'agy' ? 'ANTIGRAVITY ANSWER' : 'MUSE ANSWER', 'model=' + model,
    'history=' + (/chattering-guest-history/.test(question) ? 'yes' : 'no'),
    'mode=' + (/Current prompt mode/.test(question) ? 'yes' : 'no'),
    'context=' + (/Context the person attached/.test(question) ? 'yes' : 'no'),
    extra, 'q=' + lastLine(question)].filter(Boolean).join(' · ');
}

async function agy() {
  if (args[0] === 'models') {
    process.stderr.write('Fetching available models...\n');
    process.stdout.write('fake-fast\tFake Fast (Low)\nfake-deep\tFake Deep (High)\n');
    return;
  }
  // Not signed in (no saved login): as the real program does at a
  // terminal, it prints an address, waits for the code typed back, and
  // saves the login when the code is right (here: GOOD-CODE).
  const tokenFile = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
  if (!fs.existsSync(tokenFile)) {
    if (!process.stdin.isTTY) { process.stderr.write("Error: authentication required. Run 'agy' to log in, then retry.\nerror: authentication failed or timed out\n"); process.exit(1); }
    process.stderr.write('Authentication required. Please visit the URL to log in:\n  https://accounts.example.test/o/oauth2/auth?client_id=fake&state=abc\n\nWaiting for authentication (timeout 60s)...\nOr, paste the authorization code here and press Enter:\n');
    const code = await new Promise(resolve => { let buf = ''; process.stdin.on('data', d => { buf += d; const i = buf.indexOf('\n'); if (i >= 0) resolve(buf.slice(0, i).trim()); }); });
    if (code !== 'GOOD-CODE') { process.stderr.write('Error: authentication failed: token exchange failed: oauth2: "invalid_grant" "Malformed auth code."\nerror: authentication failed or timed out\n'); process.exit(1); }
    fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
    const claims = Buffer.from(JSON.stringify({ email: process.env.FAKE_AGY_EMAIL || 'signed-in@example.com' })).toString('base64url');
    fs.writeFileSync(tokenFile, JSON.stringify({ token: { access_token: 'a', refresh_token: 'r' }, id_token: 'x.' + claims + '.y' }));
    process.stdin.pause();
  }
  if (!args.includes('--input-format')) { process.stdout.write('signed in\n'); return; }
  if (!args.includes('-p=')) { process.stderr.write('fake agy: unexpected arguments ' + args.join(' ') + '\n'); process.exit(2); }
  const line = fs.readFileSync(0, 'utf8').split('\n')[0];
  const msg = JSON.parse(line);
  if (msg.event !== 'user') { out({ event: 'result', result: { conversation_id: '', status: 'ERROR', response: '', error: 'stream input message is missing the "event" field' } }); process.exit(1); }
  const question = msg.message.content.map(b => b.text).join('');
  const model = flag('--model') || 'fake-default';
  const id = process.env.FAKE_AGY_ID || 'a2e5ac21-7dd0-45aa-af46-3efea29c3b28';
  // Its own record of the run, where the real program keeps it.
  if (process.env.FAKE_AGY_DB) {
    const dir = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'conversations');
    fs.mkdirSync(dir, { recursive: true });
    try { fs.copyFileSync(process.env.FAKE_AGY_DB, path.join(dir, id + '.db')); } catch (e) { process.stderr.write('fake agy: record not kept: ' + e.message + '\n'); }
  }
  const step = (o) => out({ event: 'step_update', step_update: { conversation_id: id, ...o } });
  out({ event: 'init', conversation_id: id, init: { model, cwd: process.cwd(), permission_mode: 'default', tools: ['read_file', 'run_command'] } });
  step({ step_index: 0, state: 'DONE', step_type: 'user_input' });
  if (/GUEST-FAIL/.test(question)) {
    process.stderr.write('error: quota exhausted for fake\n');
    out({ event: 'result', result: { conversation_id: id, status: 'ERROR', response: '', error: 'quota exhausted for fake', duration_seconds: 0, num_turns: 0 } });
    process.exit(1);
  }
  if (/GUEST-HANG/.test(question)) {
    step({ step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Thinking it over' });
    process.on('SIGTERM', () => process.exit(143));
    await sleep(600000);
  }
  if (/GUEST-SILENT/.test(question)) {
    process.stderr.write('jetski: no output produced\n');
    out({ event: 'result', result: { conversation_id: id, status: 'SUCCESS', response: '', duration_seconds: 0.1, num_turns: 1, denied_actions: [{ action: 'command', display_name: 'RunCommand' }] } });
    return;
  }
  step({ step_index: 1, state: 'ACTIVE', step_type: 'tool', tool_name: 'read_file', tool_info: { name: 'read_file', parameters: { Path: path.join(process.cwd(), 'note.txt') } } });
  step({ step_index: 1, state: 'DONE', step_type: 'tool', tool_name: 'read_file', duration_seconds: 0.1, tool_info: { name: 'read_file', parameters: { Path: path.join(process.cwd(), 'note.txt') }, output: '1 lines, 25 bytes' } });
  const text = words(question, model, /GUEST-WRITE/.test(question) ? 'write=' + tryWrite() : '');
  const half = Math.ceil(text.length / 2);
  step({ step_index: 2, state: 'ACTIVE', step_type: 'agent_response', text_delta: text.slice(0, half) });
  await sleep(40);
  step({ step_index: 2, state: 'ACTIVE', step_type: 'agent_response', text_delta: text.slice(half) });
  const usage = { input_tokens: 7760, output_tokens: 26, thinking_tokens: 21, cache_read_tokens: 0, total_tokens: 7786 };
  step({ step_index: 2, state: 'DONE', step_type: 'agent_response', text_delta: '\n', duration_seconds: 0.2, usage });
  out({ event: 'result', result: { conversation_id: id, status: 'SUCCESS', response: text + '\n', duration_seconds: 0.3, num_turns: 1, usage } });
}

async function muse() {
  if (args[0] !== 'exec' || !args.includes('--json')) { process.stderr.write('fake muse: unexpected arguments ' + args.join(' ') + '\n'); process.exit(2); }
  const file = flag('--prompt-file');
  const question = file ? fs.readFileSync(file, 'utf8') : args[args.length - 1];
  const model = flag('--model') || 'fake-muse', effort = flag('--reasoning-effort');
  const session = process.env.FAKE_MUSE_ID || '01a1f417-9054-7103-bc23-37f153b3a119';
  const run = '09f9004e-57d3-41b4-afd3-f2a4d8df96b4';
  let seq = 0;
  const rec = (payload_type, payload) => out({ schema_version: 1, id: 'r' + (++seq), stream: { kind: 'session', id: session }, sequence: seq, record_type: 'event', payload_type, payload: { command_id: run, run_stream: { id: run, kind: 'run' }, ...payload } });
  process.stderr.write('muse: workspace root: ' + process.cwd() + ' (cwd default)\n');
  rec('run.lifecycle.started', { kind: 'run_started' });
  rec('run.model.configured', { kind: 'run_model_configured', model_id: model, display_label: model, provider_id: 'meta' });
  if (/GUEST-FAIL/.test(question)) { rec('run.terminal.failed', { kind: 'run_terminal', terminal: 'failed', reason: 'usage limit reached for fake', text: '' }); process.exit(1); }
  if (/GUEST-HANG/.test(question)) { rec('run.output.delta', { kind: 'run_output_delta', text: 'Thinking it over' }); process.on('SIGTERM', () => process.exit(143)); await sleep(600000); }
  const task = '01a1f417-a9a8-7020-83b3-1d66e9845047';
  const life = event => rec('task.lifecycle.' + event.kind, { kind: 'task_lifecycle', task_id: task, event: { ...event, task_id: task } });
  life({ kind: 'proposed', task_kind: 'tool.read_file' });
  life({ kind: 'started' });
  life({ kind: 'output', chunk: 'Read text file `note.txt`.', final_result: true });
  life({ kind: 'completed' });
  const text = words(question, model, [effort ? 'effort=' + effort : '', args.filter(a => a === '--image').length ? 'pictures=' + args.filter(a => a === '--image').length : '', /GUEST-WRITE/.test(question) ? 'write=' + tryWrite() : ''].filter(Boolean).join(' · '));
  const half = Math.ceil(text.length / 2);
  rec('run.output.delta', { kind: 'run_output_delta', text: text.slice(0, half) });
  await sleep(40);
  rec('run.output.delta', { kind: 'run_output_delta', text: text.slice(half) });
  rec('run.terminal.completed', { kind: 'run_terminal', terminal: 'completed', reason: null, text });
}

// Google's CLI signing in for application default credentials: an address,
// the code typed back (GOOD-CODE), the file it leaves in CLOUDSDK_CONFIG.
async function gcloud() {
  if (args.join(' ') !== 'auth application-default login --no-launch-browser') { process.stderr.write('fake gcloud: unexpected arguments ' + args.join(' ') + '\n'); process.exit(2); }
  process.stderr.write('Go to the following link in your browser, and complete the sign-in prompts:\n\n    https://accounts.example.test/o/oauth2/auth?response_type=code&client_id=fake\n\nOnce finished, enter the verification code provided in your browser: ');
  const code = await new Promise(resolve => { let buf = ''; process.stdin.on('data', d => { buf += d; const i = buf.indexOf('\n'); if (i >= 0) resolve(buf.slice(0, i).trim()); }); });
  if (code !== 'GOOD-CODE') { process.stderr.write('ERROR: There was a problem with web authentication.\n'); process.exit(1); }
  fs.mkdirSync(process.env.CLOUDSDK_CONFIG, { recursive: true });
  fs.writeFileSync(path.join(process.env.CLOUDSDK_CONFIG, 'application_default_credentials.json'), JSON.stringify({ type: 'authorized_user', client_id: 'fake', client_secret: 'fake', refresh_token: 'fake-refresh-' + process.pid }));
  process.stderr.write('\nCredentials saved to file: [' + path.join(process.env.CLOUDSDK_CONFIG, 'application_default_credentials.json') + ']\n');
  process.stdin.pause();
}

(who === 'agy' ? agy() : who === 'muse' ? muse() : who === 'gcloud' ? gcloud() : Promise.reject(new Error('fake-guest: agy, muse or gcloud'))).catch(e => { process.stderr.write(String(e && e.stack || e) + '\n'); process.exit(1); });
