'use strict';
// Another agent's program, started and read as the person it answers for
// (design/114). Reached only through person-ops.js ('guest.*'): the hub
// runs these in its own process for its own account, each person's host
// runs the very same functions as them, so the program starts with that
// person's sign-in and Linux decides what it may touch.
//
// A run is a whole operation that takes a while, so it crosses the
// boundary as three plain calls: start → id, read(id, from) → the lines it
// wrote since, stop(id). Signing in is the same shape with one more call,
// write(id, text): what the person pastes back.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const guests = require('./guests.js');

const KEEP_DONE_MS = 10 * 60 * 1000;
const STDERR_KEEP = 8000;
const procs = new Map(); // id → { child, lines, base, stderr, done, code, signal, error, dir, at }

const home = () => os.homedir();
const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
function jwtClaims(token) {
  try { return JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8')); } catch { return null; }
}
function which(name, env = process.env) {
  if (!name) return null;
  if (name.includes('/')) return fs.existsSync(name) ? name : null;
  for (const dir of String(env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, name);
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch {}
  }
  return null;
}
function findBwrap(env = process.env) {
  if (process.platform !== 'linux') return null;
  if (env.CHATTERING_BWRAP && fs.existsSync(env.CHATTERING_BWRAP)) return env.CHATTERING_BWRAP;
  return which('bwrap', env) || ['/run/current-system/sw/bin/bwrap', '/usr/bin/bwrap', '/usr/local/bin/bwrap'].find(p => fs.existsSync(p)) || null;
}

// ---- Antigravity's other sign-ins ----
// Antigravity keeps one sign-in, in ~/.gemini/antigravity-cli. Another one
// is a folder of its own (~/.gemini-accounts/NAME) shown to the program in
// that place for one run (a bind mount, Linux only); the rest of ~/.gemini
// (its settings, hooks, skills) is shared.
const ACCOUNT_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const accountsRoot = () => path.join(home(), '.gemini-accounts');
const agyHome = () => path.join(home(), '.gemini', 'antigravity-cli');
function accountDir(name) {
  if (!ACCOUNT_NAME.test(String(name || '')) || name === 'default') throw Object.assign(new Error('An account name is lowercase letters, digits, - or _ (32 at most).'), { status: 400 });
  return path.join(accountsRoot(), name);
}
function agyDirOf(account) { return !account || account === 'default' ? agyHome() : accountDir(account); }
function listAccounts() {
  let names = [];
  try { names = fs.readdirSync(accountsRoot(), { withFileTypes: true }).filter(d => d.isDirectory() && ACCOUNT_NAME.test(d.name)).map(d => d.name); } catch {}
  return names.sort();
}
function addAccount(name) {
  const dir = accountDir(name);
  if (!findBwrap()) throw Object.assign(new Error('Another Antigravity sign-in needs Linux with bubblewrap (bwrap) on this computer.'), { status: 409 });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // What the main sign-in decided once (terms seen, trusted folders): not asked again.
  for (const f of ['settings.json']) { try { fs.copyFileSync(path.join(agyHome(), f), path.join(dir, f), fs.constants.COPYFILE_EXCL); } catch {} }
  return { id: name, dir };
}
function removeAccount(name) {
  const dir = accountDir(name);
  for (const p of procs.values()) if (!p.done && p.account === name) throw Object.assign(new Error('That sign-in is in use by a run. Stop it first.'), { status: 409 });
  fs.rmSync(dir, { recursive: true, force: true });
  return true;
}
// [source, destination] pairs for bubblewrap: that sign-in's folder in
// Antigravity's usual place.
function accountBinds(harness, account) {
  if (harness !== 'agy' || !account || account === 'default') return [];
  const dir = accountDir(account);
  if (!fs.existsSync(dir)) throw Object.assign(new Error('No Antigravity sign-in named ' + account + '.'), { status: 404 });
  fs.mkdirSync(agyHome(), { recursive: true });
  return [[dir, agyHome()]];
}

// ---- who is signed in ----
function agySignIn(account) {
  const j = readJson(path.join(agyDirOf(account), 'antigravity-oauth-token'));
  if (!j || !j.token || !(j.token.refresh_token || j.token.access_token)) return { signedIn: false };
  const claims = jwtClaims(j.id_token) || {};
  return { signedIn: true, email: typeof claims.email === 'string' ? claims.email : null };
}
function museDirs(env = process.env) {
  const xdg = (name, fallback) => (env[name] && path.isAbsolute(env[name]) ? env[name] : path.join(home(), fallback));
  return { config: path.join(xdg('XDG_CONFIG_HOME', '.config'), 'muse'), data: path.join(xdg('XDG_DATA_HOME', '.local/share'), 'muse') };
}
function museSignIn(env) {
  const j = readJson(path.join(museDirs(env).config, 'auth.json'));
  const m = j && j.providers && j.providers.meta;
  if (!m || !(m.access_token || m.api_key)) return { signedIn: !!(env || process.env).META_API_KEY, email: null, plan: (env || process.env).META_API_KEY ? 'API key (META_API_KEY)' : null };
  return { signedIn: true, email: typeof m.user_email === 'string' ? m.user_email : null, plan: m.subs_active === true ? 'subscription' : m.subs_active === false ? 'no active subscription' : null };
}

// ---- the models it offers ----
function run(file, args, { env, timeout = 30000, cwd } = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { env, timeout, cwd, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
      if (error) return reject(new Error(String(stderr || error.message).trim().split('\n').slice(-2).join(' ') || error.message));
      resolve(String(stdout));
    });
  });
}
// The command line for one program start: the program itself, or inside
// bubblewrap (the wall of "look only", another sign-in's folder).
function commandFor({ harness, account, access, bin, args, cwd, env, readable = [] }) {
  const binds = accountBinds(harness, account);
  const wall = access === 'look';
  if (!wall && !binds.length) return { file: bin, args };
  const bwrap = findBwrap(env);
  if (!bwrap) throw Object.assign(new Error(wall ? '"Look only" needs Linux with bubblewrap (bwrap) on this computer: the kernel keeps the agent from changing files. Without it, choose full access.' : 'Another Antigravity sign-in needs Linux with bubblewrap (bwrap).'), { status: 409 });
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  // What it must still see where the wall puts an empty /tmp: the folder
  // it works in, the program, what it was handed (the question, pictures).
  const pre = wall
    ? guests.wallArgs({ cwd, writable: guests.stateDirs(harness, { home: home(), env }), readable: [cwd, path.dirname(bin), ...readable].filter(Boolean), binds,
      runtimeDir: uid != null && fs.existsSync('/run/user/' + uid) ? '/run/user/' + uid : null, exists: fs.existsSync })
    : guests.accountArgs({ cwd, binds });
  return { file: bwrap, args: [...pre, '--', bin, ...args] };
}
const modelCache = new Map(); // harness:account → { at, models }
async function models({ harness, account = 'default', bin, env = process.env, fresh = false }) {
  const slot = harness + ':' + account;
  const had = modelCache.get(slot);
  if (!fresh && had && Date.now() - had.at < 10 * 60 * 1000) return had.models;
  let list = [];
  if (harness === 'agy') {
    const cmd = commandFor({ harness, account, access: 'full', bin, args: ['models'], env });
    list = guests.parseAgyModels(await run(cmd.file, cmd.args, { env, cwd: home() }));
  } else if (harness === 'muse') {
    const dir = path.join(museDirs(env).data, 'model-catalog');
    let files = [];
    try { files = fs.readdirSync(dir).filter(f => f.endsWith('.json')).map(f => path.join(dir, f)).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs); } catch {}
    const seen = new Set();
    for (const f of files) for (const m of guests.parseMuseCatalog(readJson(f))) if (!seen.has(m.id)) { seen.add(m.id); list.push(m); }
  }
  if (list.length) modelCache.set(slot, { at: Date.now(), models: list });
  return list;
}

// What the hub needs to offer an agent as an answerer: is it here, who is
// signed in, can "look only" be kept, which models. Never throws: a
// program that is absent or fails says so in the answer.
async function status({ harness, account = 'default', bin = null, env = null, fresh = false, withModels = true } = {}) {
  if (!guests.GUESTS[harness]) throw Object.assign(new Error('no such agent: ' + harness), { status: 400 });
  env = env || process.env;
  const program = which(bin || guests.GUESTS[harness].program, env);
  const out = { harness, account, installed: !!program, wall: !!findBwrap(env), signedIn: false, email: null, plan: null, models: [], modelsError: null };
  if (!program) return out;
  try { Object.assign(out, harness === 'agy' ? agySignIn(account) : museSignIn(env)); } catch (e) { out.modelsError = e.message; return out; }
  if (out.signedIn && withModels) {
    try { out.models = await models({ harness, account, bin: program, env, fresh }); }
    catch (e) { out.modelsError = e.message; }
  }
  return out;
}

// ---- a program that runs for a while ----
function track(child, extra = {}) {
  const id = crypto.randomUUID();
  const p = { child, lines: [], base: 0, partial: '', stderr: '', done: false, code: null, signal: null, error: null, at: Date.now(), ...extra };
  procs.set(id, p);
  const take = (chunk, toLines) => {
    if (!toLines) { p.stderr = (p.stderr + chunk).slice(-STDERR_KEEP); return; }
    p.partial += chunk;
    let i;
    while ((i = p.partial.indexOf('\n')) >= 0) { p.lines.push(p.partial.slice(0, i)); p.partial = p.partial.slice(i + 1); }
  };
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', d => take(d, true));
  child.stderr.on('data', d => take(d, !!extra.mergeStderr));
  child.stdin.on('error', () => {});
  const end = (code, signal, error) => {
    if (p.done) return;
    if (p.partial) { p.lines.push(p.partial); p.partial = ''; }
    Object.assign(p, { done: true, code, signal, error: error ? error.message : null, at: Date.now() });
    if (p.dir) fs.rm(p.dir, { recursive: true, force: true }, () => {});
    setTimeout(() => procs.delete(id), KEEP_DONE_MS).unref?.();
  };
  child.on('error', e => end(null, null, e));
  child.on('close', (code, signal) => end(code, signal, null));
  return id;
}
function get(id) {
  const p = procs.get(String(id));
  if (!p) throw Object.assign(new Error('That run is over.'), { status: 404 });
  return p;
}
// The lines since `from` (a count of lines already read). Lines before
// `from` are let go: each is read once.
function read(id, from = 0) {
  const p = get(id);
  from = Math.max(p.base, Number(from) || 0);
  if (from > p.base) { p.lines.splice(0, from - p.base); p.base = from; }
  return { lines: p.lines.slice(), next: p.base + p.lines.length, done: p.done, code: p.code, signal: p.signal, error: p.error, stderr: p.done ? p.stderr : '' , partial: p.mergeStderr ? p.partial.slice(-2000) : '' };
}
function killTree(p, sig) { try { process.kill(-p.child.pid, sig); } catch { try { p.child.kill(sig); } catch {} } }
function stop(id) {
  const p = procs.get(String(id));
  if (!p || p.done) return false;
  killTree(p, 'SIGTERM');
  setTimeout(() => { if (!p.done) killTree(p, 'SIGKILL'); }, 3000).unref?.();
  return true;
}
function write(id, text) {
  const p = get(id);
  if (p.done) throw Object.assign(new Error('That sign-in is over. Start again.'), { status: 409 });
  if (typeof text !== 'string' || text.length > 16384 || /[\0\r\n]/.test(text)) throw Object.assign(new Error('One line, please.'), { status: 400 });
  p.child.stdin.write(text + '\n');
  return true;
}

// One answer. spec: { harness, account, access, model, effort, prompt,
// images: [{ data (base64), mimeType }], cwd, bin, env }. The question goes
// in a private folder (Muse Code reads it from a file) or on stdin
// (Antigravity); pictures as files. Returns { id, pid, pictures }.
function start(spec) {
  const { harness, account = 'default', access = 'look', model = null, effort = null, cwd } = spec || {};
  if (!guests.GUESTS[harness]) throw Object.assign(new Error('no such agent: ' + harness), { status: 400 });
  if (!guests.ACCESS.includes(access)) throw Object.assign(new Error('unknown access: ' + access), { status: 400 });
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || !fs.existsSync(cwd)) throw Object.assign(new Error('folder not found: ' + cwd), { status: 404 });
  const env = spec.env && typeof spec.env === 'object' ? spec.env : process.env;
  const bin = which(spec.bin || guests.GUESTS[harness].program, env);
  if (!bin) throw Object.assign(new Error(guests.GUESTS[harness].name + ' is not installed for this account (' + guests.GUESTS[harness].program + ' is not on its PATH).'), { status: 409 });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-guest-'));
  try {
    const pictures = [];
    (Array.isArray(spec.images) ? spec.images : []).slice(0, 8).forEach((img, i) => {
      if (!img || typeof img.data !== 'string') return;
      const ext = /jpe?g/i.test(img.mimeType || '') ? 'jpg' : /webp/i.test(img.mimeType || '') ? 'webp' : /gif/i.test(img.mimeType || '') ? 'gif' : 'png';
      const file = path.join(dir, 'picture-' + (i + 1) + '.' + ext);
      fs.writeFileSync(file, Buffer.from(img.data, 'base64'), { mode: 0o600 });
      pictures.push(file);
    });
    const prompt = guests.guestPrompt({ ...(spec.prompt || {}), pictures: harness === 'agy' ? pictures : [] });
    let promptFile = null;
    if (harness === 'muse') { promptFile = path.join(dir, 'question.md'); fs.writeFileSync(promptFile, prompt, { mode: 0o600 }); }
    const args = guests.guestArgs(harness, { model, effort, promptFile, images: harness === 'muse' ? pictures : [] });
    const cmd = commandFor({ harness, account, access, bin, args, cwd, env, readable: [dir] });
    const child = spawn(cmd.file, cmd.args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], detached: true, windowsHide: true });
    const id = track(child, { dir, account, harness });
    child.stdin.end(guests.guestStdin(harness, prompt));
    return { id, pid: child.pid || null, pictures: pictures.length };
  } catch (e) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

// A sign-in is made for a person at a terminal: Antigravity takes the code
// typed back only when its input is one (given a pipe it refuses and says
// to run its screen). `script` (util-linux; BSD's on a Mac) lends a
// terminal to one command, and passes what is written to it through.
// Without it the command runs on pipes, as it is.
function inTerminal(cmd, env = process.env) {
  const script = process.platform === 'win32' ? null : which('script', env);
  if (!script) return cmd;
  if (process.platform === 'darwin' || /bsd/.test(process.platform)) return { file: script, args: ['-q', '/dev/null', cmd.file, ...cmd.args] };
  const quote = a => "'" + String(a).replace(/'/g, "'\\''") + "'";
  return { file: script, args: ['-qfec', [cmd.file, ...cmd.args].map(quote).join(' '), '/dev/null'] };
}

// ---- signing in ----
// Each program signs in its own way, in its own words: it prints an
// address to open, and either waits for the browser or takes a code typed
// back. The page shows what it prints; read() gives the lines (stdout and
// stderr together), write() sends one line back.
//   agy   has no sign-in command: a headless question asks to sign in
//         first when nobody is (an address, then "paste the authorization
//         code"; it waits 60 seconds), then answers. The question is one
//         word long (its slash commands refuse instead of asking).
//   muse  `muse login` (a code approved in the browser).
function loginStart({ harness, account = 'default', bin = null, env = null } = {}) {
  if (!guests.GUESTS[harness]) throw Object.assign(new Error('no such agent: ' + harness), { status: 400 });
  env = env || process.env;
  const program = which(bin || guests.GUESTS[harness].program, env);
  if (!program) throw Object.assign(new Error(guests.GUESTS[harness].name + ' is not installed for this account.'), { status: 409 });
  for (const [id, p] of procs) if (!p.done && p.login === harness + ':' + account) stop(id);
  const args = harness === 'agy' ? ['-p=Reply with exactly: signed in'] : ['login'];
  const cmd = inTerminal(commandFor({ harness, account, access: 'full', bin: program, args, env }), env);
  const child = spawn(cmd.file, cmd.args, { cwd: home(), env: { ...env, NO_COLOR: '1', TERM: 'dumb' }, stdio: ['pipe', 'pipe', 'pipe'], detached: true, windowsHide: true });
  modelCache.delete(harness + ':' + account);
  return { id: track(child, { mergeStderr: true, login: harness + ':' + account, account, harness }) };
}
async function logout({ harness, account = 'default', bin = null, env = null } = {}) {
  env = env || process.env;
  modelCache.delete(harness + ':' + account);
  if (harness === 'muse') {
    const program = which(bin || 'muse', env);
    if (!program) throw Object.assign(new Error('Muse Code is not installed for this account.'), { status: 409 });
    await run(program, ['logout'], { env, cwd: home() });
    return true;
  }
  if (harness === 'agy') {
    // Its sign-in is one file; its /logout command exists only on its screen.
    fs.rmSync(path.join(agyDirOf(account), 'antigravity-oauth-token'), { force: true });
    return true;
  }
  throw Object.assign(new Error('no such agent: ' + harness), { status: 400 });
}

// Where its own record of a run is, for the readers (agy-transcript.js,
// muse-transcript.js): { file } or null.
function recordFile({ harness, account = 'default', sessionId, env = null }) {
  const id = String(sessionId || '');
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  if (harness === 'agy') {
    const file = path.join(agyDirOf(account), 'conversations', id + '.db');
    return fs.existsSync(file) ? { file } : null;
  }
  if (harness === 'muse') {
    const root = path.join(museDirs(env || process.env).data, 'sessions');
    // sessions/YYYY/MM/DD/<id>/session.jsonl: today's or yesterday's folder
    // (a run over midnight; clocks in UTC or local time).
    for (const back of [0, 1, -1]) {
      const d = new Date(Date.now() - back * 86400000);
      for (const [y, m, day] of [[d.getFullYear(), d.getMonth() + 1, d.getDate()], [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()]]) {
        const file = path.join(root, String(y), String(m).padStart(2, '0'), String(day).padStart(2, '0'), id, 'session.jsonl');
        if (fs.existsSync(file)) return { file };
      }
    }
  }
  return null;
}

module.exports = { status, models, start, read, stop, write, loginStart, logout, recordFile, listAccounts, addAccount, removeAccount, accountDir, commandFor, findBwrap, track, which };
