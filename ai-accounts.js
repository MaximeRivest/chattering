'use strict';
// ai-accounts.js — connecting this machine to an AI (design/73).
//
// What a person needs before the first reply: an account or key with a
// model provider, a model server of their own (Ollama, LM Studio, any
// OpenAI-compatible address), and a default model. All of it is Pi's: Pi's
// sign-in code runs in ai-accounts-worker.js, keys go to Pi's auth file,
// model servers to Pi's models.json, the default to Pi's settings.json.
// Chattering adds the page's side of a login (questions and answers over
// HTTP) and the checks a newcomer needs: is anything connected, does it
// answer.
//
//   const ai = createAiAccounts({ agentDir, authPath, modelsPath, settingsPath, onChange })
//   await ai.summary()                 providers, what is connected, the default, model servers found
//   ai.startLogin(provider, method)    → login id; ai.loginState(id), ai.answer(id, prompt, value), ai.cancel(id)
//   await ai.logout(provider)
//   await ai.addServer({ baseUrl, apiKey }) / ai.removeServer(name)
//   await ai.test(provider, model)     → { text, ms } from the model itself
//   ai.setDefault(provider, model)
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');

const WORKER = path.join(__dirname, 'ai-accounts-worker.js');
const LOGIN_MAX_MS = 15 * 60 * 1000; // a sign-in page left open is given up after this
const KEEP_FINISHED_MS = 10 * 60 * 1000;

// Model servers people run on their own computer, where they listen by default.
const LOCAL_SERVERS = [
  { kind: 'ollama', label: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1' },
  { kind: 'lm-studio', label: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1' },
];

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.' + crypto.randomUUID() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  require('./platform.js').renameSyncRetry(tmp, file);
}
const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } };

// A model server's address as Pi wants it: http(s), no query, ending in its
// API root (…/v1). A bare host gets /v1, as Ollama, LM Studio and vLLM use.
function normalizeBaseUrl(raw) {
  let u;
  try { u = new URL(String(raw || '').trim()); } catch { throw new Error('Enter the server’s address, like http://127.0.0.1:11434'); }
  if (!/^https?:$/.test(u.protocol)) throw new Error('The address must start with http:// or https://');
  u.search = ''; u.hash = '';
  let p = u.pathname.replace(/\/+$/, '').replace(/\/(chat\/completions|models)$/, '');
  if (!p) p = '/v1';
  return u.origin + p;
}
// A provider name for a model server: its kind, else its host; unique.
function serverName(baseUrl, taken) {
  const u = new URL(baseUrl);
  const known = LOCAL_SERVERS.find(s => new URL(s.baseUrl).port === u.port && /^(127\.0\.0\.1|localhost|\[::1\])$/.test(u.hostname));
  const loopback = /^(127\.0\.0\.1|localhost|\[::1\])$/.test(u.hostname);
  const base = (known ? known.kind : loopback ? 'local' : u.hostname.replace(/[^a-z0-9]+/gi, '-').toLowerCase().replace(/^-|-$/g, '') || 'server').slice(0, 40);
  let name = base, i = 2;
  while (taken.has(name)) name = base + '-' + i++;
  return name;
}

async function listServerModels(baseUrl, apiKey, { timeout = 4000, fetchImpl = fetch } = {}) {
  let r;
  try { r = await fetchImpl(baseUrl + '/models', { headers: apiKey ? { Authorization: 'Bearer ' + apiKey } : {}, signal: AbortSignal.timeout(timeout) }); }
  catch (e) { throw new Error(`Nothing answered at ${baseUrl} (${e.cause?.code || e.name === 'TimeoutError' ? 'no answer' : e.message}). Is the server running?`); }
  if (r.status === 401 || r.status === 403) throw new Error('The server refused the key (' + r.status + ').');
  if (!r.ok) throw new Error(`The server answered ${r.status} at ${baseUrl}/models; is this an OpenAI-compatible address?`);
  const body = await r.json().catch(() => null);
  const ids = (body && Array.isArray(body.data) ? body.data : Array.isArray(body?.models) ? body.models : []).map(m => String(m.id || m.name || '')).filter(Boolean);
  if (!ids.length) throw new Error('The server answered but lists no models. Load or download a model in it first.');
  return [...new Set(ids)].slice(0, 200);
}

function createAiAccounts({ agentDir, authPath, modelsPath, settingsPath, onChange = () => {}, nodePath = process.execPath, env = process.env, fetchImpl = fetch }) {
  const logins = new Map();
  let listCache = null; // { at, promise }

  function runWorker(args, { onMessage } = {}) {
    const child = spawn(nodePath, [WORKER, authPath, modelsPath, ...args], {
      env: { ...env, PI_CODING_AGENT_DIR: agentDir }, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    let buf = '', errText = '', result = null, error = null;
    child.stdout.on('data', d => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        let m; try { m = JSON.parse(line); } catch { continue; }
        if (m.t === 'result') result = m;
        else if (m.t === 'error') error = m.message;
        else if (onMessage) onMessage(m);
      }
    });
    child.stderr.on('data', d => { errText = (errText + d).slice(-4000); });
    // stdin stays open: its end tells the helper this server is gone.
    child.stdin.on('error', () => {});
    const done = new Promise(resolve => {
      child.on('error', e => { error = error || e.message; resolve(); });
      child.on('close', () => resolve());
    }).then(() => {
      if (result) return result;
      throw new Error(error || errText.trim().split('\n').pop() || 'the AI helper stopped without an answer');
    });
    return { child, done };
  }
  const changed = () => { listCache = null; try { onChange(); } catch {} };

  function list(force = false) {
    if (!force && listCache && Date.now() - listCache.at < 15000) return listCache.promise;
    const promise = runWorker(['list']).done;
    listCache = { at: Date.now(), promise };
    promise.catch(() => { if (listCache && listCache.promise === promise) listCache = null; });
    return promise;
  }

  function piDefault() {
    const s = readJson(settingsPath, {});
    return { provider: s.defaultProvider || '', model: s.defaultModel || '' };
  }
  function setDefault(provider, model) {
    if (!/^[\w.@:-]+$/.test(String(provider || '')) || !String(model || '').trim() || String(model).length > 200) throw new Error('Choose a model');
    const s = readJson(settingsPath, {});
    writeJsonAtomic(settingsPath, { ...s, defaultProvider: provider, defaultModel: String(model) });
    changed();
    return { provider, model: String(model) };
  }
  // After a sign-in: a newcomer's first provider becomes the default, and a
  // default whose provider is no longer connected moves to one that is.
  async function adoptDefault(provider) {
    const listed = await list(true);
    const cur = piDefault();
    const usable = listed.available || [];
    if (cur.provider && cur.model && usable.some(m => m.provider === cur.provider && m.id === cur.model)) return cur;
    const p = (listed.providers || []).find(x => x.id === provider);
    const pick = p && p.defaultModel && usable.some(m => m.provider === provider && m.id === p.defaultModel) ? p.defaultModel
      : (usable.find(m => m.provider === provider) || {}).id;
    return pick ? setDefault(provider, pick) : cur;
  }

  async function detectServers() {
    const configured = new Set(Object.values(readJson(modelsPath, {}).providers || {}).map(p => { try { return normalizeBaseUrl(p.baseUrl); } catch { return ''; } }));
    const found = await Promise.all(LOCAL_SERVERS.map(async s => {
      if (configured.has(s.baseUrl)) return null;
      try { return { ...s, models: await listServerModels(s.baseUrl, null, { timeout: 700, fetchImpl }) }; } catch { return null; }
    }));
    return found.filter(Boolean);
  }

  async function summary() {
    const [listed, found] = await Promise.all([list(), detectServers()]);
    const servers = Object.entries(readJson(modelsPath, {}).providers || {}).filter(([, p]) => p && p.baseUrl)
      .map(([name, p]) => ({ name, baseUrl: p.baseUrl, models: (p.models || []).map(m => m.id), hasKey: !!p.apiKey && p.apiKey !== 'none' }));
    return {
      providers: listed.providers,
      available: listed.available,
      ready: (listed.available || []).length > 0,
      default: piDefault(),
      servers,
      detected: found,
      logins: [...logins.values()].filter(l => l.status === 'running').map(l => ({ id: l.id, provider: l.provider, method: l.method })),
    };
  }

  // ---- signing in -----------------------------------------------------------
  function startLogin(provider, method) {
    if (!/^[\w.@:-]{1,64}$/.test(String(provider || ''))) throw new Error('Choose a provider');
    if (!['oauth', 'api_key'].includes(method)) throw new Error('Choose how to sign in');
    // One sign-in per provider at a time: a second start replaces the first.
    for (const l of logins.values()) if (l.provider === provider && l.status === 'running') cancel(l.id);
    const id = crypto.randomUUID();
    const login = { id, provider, method, status: 'running', events: [], prompt: null, error: null, result: null, startedAt: Date.now(), finishedAt: null };
    const w = runWorker(['login', provider, method], {
      onMessage: m => {
        if (m.t === 'event') login.events.push({ ...m.event, at: Date.now() });
        else if (m.t === 'prompt') login.prompt = { id: m.id, ...m.prompt, ...(m.prompt.type === 'select' ? { options: (m.prompt.options || []).map(o => ({ ...o, way: wayOf(o) })) } : {}) };
        else if (m.t === 'withdraw' && login.prompt && login.prompt.id === m.id) login.prompt = null;
      },
    });
    login.child = w.child;
    login.timer = setTimeout(() => cancel(id, 'The sign-in took too long and was stopped. Start again when ready.'), LOGIN_MAX_MS);
    w.done.then(async r => {
      login.result = { provider: r.provider, type: r.type };
      changed();
      try { login.default = await adoptDefault(provider); } catch (e) { login.default = null; login.note = e.message; }
      login.status = 'done';
    }, e => {
      login.status = login.status === 'cancelled' ? 'cancelled' : 'error';
      login.error = login.error || friendlyLoginError(e.message);
    }).finally(() => { clearTimeout(login.timer); login.prompt = null; login.finishedAt = Date.now(); prune(); });
    logins.set(id, login);
    return id;
  }
  // Since Pi 1.0 a plan sign-in (Anthropic, OpenAI, Radius) first asks how:
  // the provider's page sending this browser back to Pi ('browser', which
  // works only on the computer Chattering runs on), or a code the person
  // carries over ('code': Anthropic shows one to copy, OpenAI and Radius
  // take one typed on their page). The page chooses (ai-connect.js), and
  // the steps after it follow the choice.
  function wayOf(o) {
    const s = String(o.id) + ' ' + String(o.label || '');
    return /device|copy.?code|headless|another device/i.test(s) ? 'code' : /browser/i.test(s) ? 'browser' : null;
  }
  function prune() {
    for (const [id, l] of logins) if (l.finishedAt && Date.now() - l.finishedAt > KEEP_FINISHED_MS) logins.delete(id);
  }
  function loginState(id) {
    const l = logins.get(id);
    if (!l) throw Object.assign(new Error('That sign-in is over. Start again.'), { status: 404 });
    return { id: l.id, provider: l.provider, method: l.method, status: l.status, way: l.way || null, events: l.events, prompt: l.prompt, error: l.error, default: l.default || null };
  }
  function answer(id, promptId, value) {
    const l = logins.get(id);
    if (!l || l.status !== 'running') throw Object.assign(new Error('That sign-in is over. Start again.'), { status: 404 });
    if (!l.prompt || l.prompt.id !== promptId) throw Object.assign(new Error('That question was already answered.'), { status: 409 });
    if (typeof value !== 'string' || value.length > 16384) throw new Error('That answer is too long');
    const chosen = l.prompt.type === 'select' && (l.prompt.options || []).find(o => o.id === value);
    if (chosen && chosen.way) l.way = chosen.way;
    l.prompt = null;
    l.child.stdin.write(JSON.stringify({ t: 'answer', id: promptId, value }) + '\n');
    return loginState(id);
  }
  function cancel(id, why = null) {
    const l = logins.get(id);
    if (!l || l.status !== 'running') return false;
    l.status = 'cancelled';
    l.error = why;
    try { l.child.stdin.write(JSON.stringify({ t: 'cancel' }) + '\n'); } catch {}
    setTimeout(() => { try { l.child.kill(); } catch {} }, 3000).unref?.();
    return true;
  }
  async function logout(provider) {
    await runWorker(['logout', provider]).done;
    changed();
    const cur = piDefault();
    if (cur.provider === provider) {
      const other = ((await list(true)).available || [])[0];
      if (other) setDefault(other.provider, other.id);
    }
    return { ok: true };
  }

  // ---- model servers --------------------------------------------------------
  async function addServer({ baseUrl, apiKey = '' } = {}) {
    const base = normalizeBaseUrl(baseUrl);
    const key = String(apiKey || '').trim();
    if (key.length > 4096) throw new Error('That key is too long');
    const models = await listServerModels(base, key || null, { fetchImpl });
    const file = readJson(modelsPath, {});
    const providers = file.providers && typeof file.providers === 'object' ? file.providers : {};
    const existing = Object.entries(providers).find(([, p]) => { try { return normalizeBaseUrl(p.baseUrl) === base; } catch { return false; } });
    const name = existing ? existing[0] : serverName(base, new Set(Object.keys(providers)));
    // Pi needs some key to count a provider as usable; a server without one ignores it.
    providers[name] = { ...(existing ? existing[1] : {}), baseUrl: base, api: 'openai-completions', apiKey: key || 'none', models: models.map(id => ({ id })) };
    writeJsonAtomic(modelsPath, { ...file, providers });
    changed();
    const def = await adoptDefault(name);
    return { name, baseUrl: base, models, default: def };
  }
  function removeServer(name) {
    const file = readJson(modelsPath, {});
    if (!file.providers || !file.providers[name]) throw new Error('No model server by that name');
    delete file.providers[name];
    writeJsonAtomic(modelsPath, file);
    changed();
    return { ok: true };
  }

  async function test(provider, model) {
    if (!provider || !model) { const d = piDefault(); provider = provider || d.provider; model = model || d.model; }
    if (!provider || !model) throw new Error('No AI is connected yet');
    const r = await runWorker(['test', provider, model]).done;
    return { provider, model, text: r.text, ms: r.ms };
  }

  // ---- Google Cloud without a key (design/114) ----
  // Pi's `google-vertex` provider, on a Google sign-in kept in a file
  // (google-cloud-host.js makes it): Pi stores where the file is, the
  // project and the place. Then the Gemini models that project offers and
  // Pi's release does not list yet are added to Pi's models file.
  async function connectVertex({ project, location, credentials, priority = false }) {
    await runWorker(['vertex', project, location, credentials]).done;
    changed();
    let added = [], note = null;
    try { added = await refreshVertexModels({ project, location, credentials, priority }); }
    catch (e) {
      note = 'Connected. Google\u2019s list of models could not be read (' + e.message + '); the models Pi already knows are offered.';
      try { setVertexLane({ priority }); } catch {}
    }
    return { ok: true, added, note };
  }
  async function refreshVertexModels({ project, location, credentials, priority = false }) {
    const r = await runWorker(['vertex-models', project, location, credentials]).done;
    // What Pi knows of itself: not the models Chattering listed here before
    // (Pi reports those too; taken for its own they were dropped on the
    // next refresh, 2026-11-19).
    const before = readJson(modelsPath, {});
    const ours = new Set((((before.providers || {})['google-vertex'] || {}).models || []).filter(m => m && m.chatteringListed).map(m => m.id));
    // (A helper that reads Pi's own catalogue says so: `shipped`.)
    const known = new Set((r.known || []).filter(id => r.shipped || !ours.has(id)));
    // Text models only, newest generation first; never a model Pi lists.
    const fresh = [...new Set((r.models || []).map(m => m.id))].filter(id => !known.has(id) && !/(image|tts|audio|live|embedding|imagen|veo|robotics|computer-use|transcribe|banana)/.test(id));
    const file = readJson(modelsPath, {});
    const providers = file.providers && typeof file.providers === 'object' ? file.providers : {};
    const cur = providers['google-vertex'] && typeof providers['google-vertex'] === 'object' ? providers['google-vertex'] : {};
    const kept = (cur.models || []).filter(m => m && m.id && !m.chatteringListed);
    const have = new Set(kept.map(m => m.id));
    const listed = fresh.filter(id => !have.has(id)).map(id => ({ id, name: id, ...vertexThinking(id), input: ['text', 'image'], contextWindow: 1048576, maxTokens: 65536, chatteringListed: true }));
    providers['google-vertex'] = { ...cur, models: [...kept, ...listed] };
    writeJsonAtomic(modelsPath, { ...file, providers });
    setVertexLane({ priority, known: [...known] });
    return listed.map(m => m.id);
  }
  // Google's two lanes for Gemini 4 (design/114). Standard: billed at list
  // price, served first only up to the organisation's usage tier, which
  // starts at nothing for a new billing account and grows with 30 days of
  // spend; under it Gemini 4 is refused ("Resource exhausted") whenever
  // Google is busy. Priority: 1.8 times the price, served at once up to 10
  // million tokens a minute, falling back to standard when even that is
  // full. Asked for with two headers on each request. Off unless chosen: on
  // 2026-11-19 a new paid account (Tier 0) was refused Gemini 4 in both
  // lanes alike, so the higher price bought nothing then. Chattering keeps the
  // Gemini 4 entries of Pi's google-vertex provider: the ones it lists, and
  // overrides of the ones Pi ships (no other Gemini 4 override is expected
  // there; one that exists keeps its other fields).
  function setVertexLane({ priority, known = null }) {
    const file = readJson(modelsPath, {});
    const providers = file.providers && typeof file.providers === 'object' ? file.providers : {};
    const cur = providers['google-vertex'];
    if (!cur || typeof cur !== 'object') return { priority: !!priority, models: [] };
    const touched = [];
    const lane = id => {
      const price = vertexPrice(id, priority);
      return { ...(priority ? { headers: { ...PRIORITY_HEADERS } } : {}), ...(price ? { cost: price } : {}) };
    };
    const strip = o => { const out = { ...o }; delete out.headers; delete out.cost; return out; };
    cur.models = (cur.models || []).map(m => {
      if (!m || !m.chatteringListed || !isGemini4(m.id)) return m;
      touched.push(m.id);
      return { ...strip(m), ...lane(m.id) };
    });
    const builtIn = (known || Object.keys(cur.modelOverrides || {})).filter(isGemini4).filter(id => !(cur.models || []).some(m => m && m.id === id));
    if (builtIn.length) {
      cur.modelOverrides = { ...(cur.modelOverrides || {}) };
      for (const id of builtIn) {
        const rest = strip(cur.modelOverrides[id] || {});
        const next = { ...rest, ...lane(id) };
        if (Object.keys(next).length) cur.modelOverrides[id] = next; else delete cur.modelOverrides[id];
        touched.push(id);
      }
      if (!Object.keys(cur.modelOverrides).length) delete cur.modelOverrides;
    }
    providers['google-vertex'] = cur;
    writeJsonAtomic(modelsPath, { ...file, providers });
    changed();
    return { priority: !!priority, models: touched };
  }
  async function disconnectVertex() {
    await runWorker(['logout', 'google-vertex']).done.catch(() => {});
    const file = readJson(modelsPath, {});
    const cur = file.providers && file.providers['google-vertex'];
    if (cur && cur.modelOverrides) {
      for (const id of Object.keys(cur.modelOverrides)) if (isGemini4(id)) { const o = { ...cur.modelOverrides[id] }; delete o.headers; delete o.cost; if (Object.keys(o).length) cur.modelOverrides[id] = o; else delete cur.modelOverrides[id]; }
      if (!Object.keys(cur.modelOverrides).length) delete cur.modelOverrides;
    }
    if (cur && Array.isArray(cur.models)) {
      const kept = cur.models.filter(m => m && !m.chatteringListed);
      if (kept.length || Object.keys(cur).some(k => k !== 'models')) file.providers['google-vertex'] = { ...cur, models: kept };
      else delete file.providers['google-vertex'];
      writeJsonAtomic(modelsPath, file);
    }
    changed();
    return { ok: true };
  }

  return { summary, list, startLogin, loginState, answer, cancel, logout, addServer, removeServer, test, setDefault, piDefault, detectServers, connectVertex, refreshVertexModels, setVertexLane, disconnectVertex };
}

// ---- Gemini on Google Cloud (design/114) ----
const isGemini4 = id => /^gemini-4-/.test(String(id || ''));
// How Pi asks a Gemini model to think follows its name: a token budget up to
// Gemini 2.5, a level from Gemini 3 Pro/Flash on (Gemini 4 too since Pi 1.3;
// before it, Gemini 4 refused the budget Pi sent).
const THINKING_LEVELS = { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: null, max: null };
function vertexThinking(id) {
  if (/^gemini-[12]\./.test(id)) return { reasoning: true };
  if (/^gemini-3(?:\.\d+)?-(?:pro|flash)/.test(id) || isGemini4(id)) return { reasoning: true, thinkingLevelMap: THINKING_LEVELS };
  return { reasoning: false };
}
const PRIORITY_HEADERS = { 'X-Vertex-AI-LLM-Request-Type': 'shared', 'X-Vertex-AI-LLM-Shared-Request-Type': 'priority' };
// Google's list prices, US dollars per million tokens, global endpoint, read
// 2026-11-19 (cloud.google.com/vertex-ai/generative-ai/pricing). Argon and
// Carbon: the prices from December 1, 2026 (until then Google gives half
// back as credits). Priority is 1.8 times standard for each.
const VERTEX_PRICES = {
  'gemini-4-neon': { input: 3, output: 15, cacheRead: 0.15 },
  'gemini-4-hydrogen': { input: 1.5, output: 7.5, cacheRead: 0.075 },
  'gemini-4-argon': { input: 4, output: 20, cacheRead: 0.2 },
  'gemini-4-carbon': { input: 4, output: 20, cacheRead: 0.2 },
};
function vertexPrice(id, priority) {
  const base = VERTEX_PRICES[String(id).replace(/-cyber-permissive$/, '')];
  if (!base) return null;
  const k = priority ? 1.8 : 1, r = n => Math.round(n * k * 10000) / 10000;
  return { input: r(base.input), output: r(base.output), cacheRead: r(base.cacheRead), cacheWrite: 0 };
}

// Pi's messages are for a terminal; a newcomer gets what to do.
function friendlyLoginError(message) {
  const m = String(message || '');
  if (/cancelled/i.test(m)) return 'The sign-in was cancelled.';
  if (/EADDRINUSE/.test(m)) return 'Another sign-in is using the same port on this computer. Close other sign-in windows (or a terminal running a login) and try again.';
  if (/state mismatch|invalid.*code|invalid_grant/i.test(m)) return 'That code or address did not work. Start the sign-in again and paste the newest one.';
  return m;
}

module.exports = { createAiAccounts, normalizeBaseUrl, serverName, listServerModels, LOCAL_SERVERS, friendlyLoginError, vertexThinking, vertexPrice, PRIORITY_HEADERS };
