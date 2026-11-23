'use strict';
require('./win-hide.js'); // first: on Windows nothing this starts opens a window (design/70)
// ai-accounts-worker.js — Pi's own sign-in, key and model code, run in a
// process of its own for the server's AI accounts (ai-accounts.js,
// design/73). One operation per process:
//
//   node ai-accounts-worker.js <authPath> <modelsPath> list
//   node ai-accounts-worker.js <authPath> <modelsPath> login <provider> <oauth|api_key>
//   node ai-accounts-worker.js <authPath> <modelsPath> logout <provider>
//   node ai-accounts-worker.js <authPath> <modelsPath> test <provider> <model>
//   node ai-accounts-worker.js <authPath> <modelsPath> vertex <project> <location> <credentials file>
//   node ai-accounts-worker.js <authPath> <modelsPath> vertex-models <project> <location> <credentials file>
//
// Lines of JSON go out on stdout:
//   { t: 'event', event }            a step to show (auth_url, device_code, info, progress)
//   { t: 'prompt', id, prompt }      a question for the person (text, secret, select, manual_code)
//   { t: 'withdraw', id }            that question no longer needs an answer
//   { t: 'result', ... }             the answer; the process then ends
//   { t: 'error', message }          the failure; the process then ends
// and in on stdin: { t: 'answer', id, value } or { t: 'cancel' }.
//
// Secrets typed by the person travel on stdin only, and go from Pi's own
// code into Pi's own auth file. Nothing here writes them anywhere else.
const path = require('path');
const { pathToFileURL } = require('url');
const readline = require('readline');
const { piPackageDir } = require('./runtime.js');

const [authPath, modelsPath, op, a1, a2, a3] = process.argv.slice(2);
const out = msg => process.stdout.write(JSON.stringify(msg) + '\n');
const quit = code => process.stdout.write('', () => process.exit(code));

const cancel = new AbortController();
const waiting = new Map(); // prompt id → { resolve, reject }
let promptSeq = 0;
readline.createInterface({ input: process.stdin }).on('line', line => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.t === 'cancel') { cancel.abort(new Error('Login cancelled')); for (const w of waiting.values()) w.reject(new Error('Login cancelled')); waiting.clear(); }
  if (m.t === 'answer' && waiting.has(m.id)) { const w = waiting.get(m.id); waiting.delete(m.id); w.resolve(String(m.value ?? '')); }
});
// The server holds this pipe open for as long as it wants the answer. Its
// end means the server is gone (it exited or crashed, on any system): stop
// at once, so nothing keeps writing into Pi's folder for a server that left.
process.stdin.on('end', () => { cancel.abort(new Error('Login cancelled')); process.exit(1); });

// The person's side of a Pi login: questions go to the page, answers come back.
const interaction = {
  signal: cancel.signal,
  notify: event => out({ t: 'event', event: plainEvent(event) }),
  prompt: prompt => new Promise((resolve, reject) => {
    const id = 'p' + (++promptSeq);
    waiting.set(id, { resolve, reject });
    out({ t: 'prompt', id, prompt: plainPrompt(prompt) });
    // A login that no longer needs this answer (the browser came back to
    // Pi's own callback first) withdraws it.
    prompt.signal?.addEventListener('abort', () => {
      if (!waiting.has(id)) return;
      waiting.delete(id);
      out({ t: 'withdraw', id });
      reject(prompt.signal.reason instanceof Error ? prompt.signal.reason : new Error('withdrawn'));
    }, { once: true });
  }),
};
const plainEvent = e => {
  if (e.type === 'auth_url') return { type: e.type, url: String(e.url), instructions: e.instructions || '' };
  if (e.type === 'device_code') return { type: e.type, userCode: String(e.userCode), verificationUri: String(e.verificationUri), expiresInSeconds: e.expiresInSeconds || null };
  if (e.type === 'info') return { type: e.type, message: String(e.message || ''), links: (e.links || []).map(l => ({ url: String(l.url), label: l.label || '' })) };
  return { type: 'progress', message: String(e.message || '') };
};
const plainPrompt = p => ({ type: p.type, message: String(p.message || ''), placeholder: p.placeholder || '',
  options: p.type === 'select' ? (p.options || []).map(o => ({ id: String(o.id), label: String(o.label || o.id), description: o.description || '' })) : undefined });

async function main() {
  const dir = piPackageDir();
  const SDK = await import(pathToFileURL(path.join(dir, 'dist', 'index.js')).href);
  // Listing reads what is on disk (Pi's catalog, its accounts, models.json);
  // signing in and saying hello may refresh from the network.
  const rt = await SDK.ModelRuntime.create({ authPath, modelsPath, signal: AbortSignal.timeout(30000), ...(op === 'list' ? { allowModelNetwork: false } : {}) });
  if (op === 'list') {
    let defaults = {};
    try { defaults = (await import(pathToFileURL(path.join(dir, 'dist', 'core', 'model-resolver.js')).href)).defaultModelPerProvider || {}; } catch {}
    const providers = rt.getProviders().map(p => {
      const status = rt.getProviderAuthStatus(p.id) || {};
      const models = rt.getModels(p.id);
      return {
        id: p.id, name: p.name,
        oauth: p.auth && p.auth.oauth ? { name: p.auth.oauth.name, label: p.auth.oauth.loginLabel || '', subscription: !!p.auth.oauth.isSubscription } : null,
        apiKey: p.auth && p.auth.apiKey ? { name: p.auth.apiKey.name, canLogin: typeof p.auth.apiKey.login === 'function' } : null,
        configured: !!status.configured, source: status.label || status.source || '',
        using: status.configured ? (rt.isUsingOAuth(p.id) ? 'oauth' : 'api_key') : null,
        models: models.length,
        defaultModel: defaults[p.id] && models.some(m => m.id === defaults[p.id]) ? defaults[p.id] : (models[0] && models[0].id) || null,
      };
    });
    const available = rt.getAvailableSnapshot().map(m => ({ provider: m.provider, id: m.id, name: m.name || m.id }));
    out({ t: 'result', providers, available });
    return;
  }
  if (op === 'login') {
    const type = a2 === 'api_key' ? 'api_key' : 'oauth';
    await rt.login(a1, type, interaction);
    out({ t: 'result', provider: a1, type });
    return;
  }
  if (op === 'logout') { await rt.logout(a1, { signal: AbortSignal.timeout(15000) }); out({ t: 'result', provider: a1 }); return; }
  // Google Cloud without a key (design/114): Pi's own Vertex sign-in, its
  // questions answered from what Chattering was given: a credentials file
  // (a Google sign-in, never a key), the project, the place. Pi stores it
  // in its own auth file, in its own form.
  if (op === 'vertex') {
    const scripted = { signal: cancel.signal, notify: () => {}, prompt: async p => {
      const said = String(p.message || '');
      if (p.type === 'select') return 'service-account'; // Pi's name for "a credentials file": any file Google's libraries take
      if (/project/i.test(said)) return a1;
      if (/location/i.test(said)) return a2;
      if (/credential|file/i.test(said)) return a3;
      throw new Error('Pi asked something this version of Chattering does not know how to answer: ' + said);
    } };
    await rt.login('google-vertex', 'api_key', scripted);
    out({ t: 'result', provider: 'google-vertex' });
    return;
  }
  // The Gemini models that project can call, asked of Google with the same
  // sign-in (Pi's own list is fixed at its release).
  if (op === 'vertex-models') {
    const { GoogleAuth } = require(require.resolve('google-auth-library', { paths: [dir] }));
    const client = await new GoogleAuth({ keyFilename: a3, scopes: ['https://www.googleapis.com/auth/cloud-platform'] }).getClient();
    const hostName = a2 === 'global' ? 'aiplatform.googleapis.com' : a2 + '-aiplatform.googleapis.com';
    const found = [];
    let pageToken = '';
    for (let page = 0; page < 10; page++) {
      const res = await client.request({ url: 'https://' + hostName + '/v1beta1/publishers/google/models', params: { pageSize: 200, ...(pageToken ? { pageToken } : {}) }, headers: { 'x-goog-user-project': a1 }, timeout: 20000 });
      for (const m of (res.data && res.data.publisherModels) || []) {
        const id = String(m.name || '').split('/').pop();
        if (/^gemini-/.test(id)) found.push({ id, stage: m.launchStage || '', version: m.versionId || '' });
      }
      pageToken = (res.data && res.data.nextPageToken) || '';
      if (!pageToken) break;
    }
    // The models Pi ships itself: read without the models file, where
    // Chattering's own earlier entries would pass for Pi's.
    const fs = require('fs'), os = require('os');
    const bare = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pi-catalog-')), 'models.json');
    fs.writeFileSync(bare, '{}');
    let known;
    try {
      const own = await SDK.ModelRuntime.create({ authPath, modelsPath: bare, allowModelNetwork: false, signal: AbortSignal.timeout(30000) });
      known = new Set(own.getModels('google-vertex').map(m => m.id));
    } finally { fs.rmSync(path.dirname(bare), { recursive: true, force: true }); }
    out({ t: 'result', provider: 'google-vertex', models: found, known: [...known], shipped: true });
    return;
  }
  if (op === 'test') {
    const model = rt.getModel(a1, a2);
    // A provider that an extension of Pi adds (Claude Code's subscriptions)
    // is known only to Pi itself, started with its extensions: ask there.
    if (!model) {
      const { execFile } = require('child_process');
      const { piCommand } = require('./runtime.js');
      const cmd = piCommand(['-p', '--no-session', '--no-tools', '--provider', a1, '--model', a2, 'Reply with one short friendly sentence that says you are ready to help.']);
      const started = Date.now();
      const text = await new Promise((resolve, reject) => execFile(cmd.file, cmd.args, { timeout: 90000, maxBuffer: 1024 * 1024, windowsHide: true },
        (error, stdout, stderr) => error ? reject(new Error(String(stderr || stdout || error.message).trim().split('\n').filter(Boolean).pop() || `${a1} has no model ${a2}`)) : resolve(String(stdout).trim())));
      if (!text) throw new Error('the model did not answer');
      out({ t: 'result', provider: a1, model: a2, text: text.split('\n').filter(Boolean).pop(), ms: Date.now() - started });
      return;
    }
    const started = Date.now();
    const reply = await rt.completeSimple(model, {
      messages: [{ role: 'user', content: 'Reply with one short friendly sentence that says you are ready to help.', timestamp: Date.now() }],
    // Room to think first: a model that reasons before it writes spent 200
    // tokens thinking and said nothing (Gemini 4 on Vertex, 2026-11-19).
    }, { signal: AbortSignal.timeout(90000), maxTokens: 2000 });
    if (reply.stopReason === 'error' || reply.stopReason === 'aborted') throw new Error(reply.errorMessage || 'the model did not answer');
    const text = (reply.content || []).filter(c => c.type === 'text').map(c => c.text).join('').trim();
    if (!text) throw new Error('the model answered without a word (it may have spent its turn thinking); it is reachable');
    out({ t: 'result', provider: a1, model: a2, text, ms: Date.now() - started });
    return;
  }
  throw new Error('unknown operation ' + op);
}
main().then(() => quit(0), e => { out({ t: 'error', message: String(e && e.message || e) }); quit(1); });
