'use strict';
// Antigravity CLI (`agy`), started and read as the person it answers for
// (design/106, design/108). Reached ONLY through person-ops.js ('agy.*'):
// the hub runs these in its own process for its own account, and each
// person's account-host runs the exact same functions as them, so `agy`
// uses their own OAuth sign-in, skills, hooks and Linux file permissions
// (and Maxime's `agy` wrapper continues to route through lm15-gateway).
//
// Capabilities hosted here:
//   - menus(spec): zero-model-call JSON queries (`models`, `/config`,
//     `/usage`, `/skills`, `/help`) cached per account/workspace;
//   - start(spec): starts a turn on a new or existing conversation
//     (`agy -p= --input-format stream-json --output-format stream-json`),
//     staging any attached images into a private per-session folder;
//   - read(id, from): returns new stdout NDJSON lines since `from` PLUS
//     the live `.db-wal` `liveStep` snapshot (streaming thoughts & live
//     command stdout!) in one atomic call;
//   - stop(id): interrupts the active turn cleanly (`SIGINT` -> `SIGTERM`);
//   - liveWithHook(file, liveDir): reads `liveStep(file)` together with the
//     account's own `chattering-live` hook state file.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const guests = require('./guests.js');
const agyTranscript = require('./agy-transcript.js');
const { modelsOfAgy, parseAgyUsage } = require('./agy-events.js');

const KEEP_DONE_MS = 10 * 60 * 1000;
const MODEL_CACHE_MS = 5 * 60 * 1000;
const USAGE_CACHE_MS = 30 * 1000;
const STDERR_KEEP = 8000;

const runs = new Map();        // runId → run record
const modelCache = new Map();  // account → { at, rawModels, defaultModel, defaultEffort }
const usageCache = new Map();  // account → { at, usage }
const skillsCache = new Map(); // cwd → { at, skills }

const home = (env = process.env) => (env && env.HOME) || process.env.HOME || os.homedir();
const agyHome = (env = process.env) => path.join(home(env), '.gemini', 'antigravity-cli');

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

function findAgy(env = process.env) {
  const override = env.CHATTERING_AGY || process.env.CHATTERING_AGY;
  if (override && fs.existsSync(override)) return override;
  return which('agy', env) || ['/run/current-system/sw/bin/agy', path.join(home(), '.local', 'bin', 'agy'), '/usr/local/bin/agy', '/usr/bin/agy'].find(p => fs.existsSync(p)) || null;
}

function findBwrap(env = process.env) {
  if (process.platform !== 'linux') return null;
  if (env.CHATTERING_BWRAP && fs.existsSync(env.CHATTERING_BWRAP)) return env.CHATTERING_BWRAP;
  return which('bwrap', env) || ['/run/current-system/sw/bin/bwrap', '/usr/bin/bwrap', '/usr/local/bin/bwrap'].find(p => fs.existsSync(p)) || null;
}

function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const k of Object.keys(env)) {
    if (k.startsWith('CHATTERING_') && !['CHATTERING_AGY', 'CHATTERING_BWRAP', 'CHATTERING_MODE_FILE', 'CHATTERING_AGY_LIVE', 'CHATTERING_PORT', 'CHATTERING_TOKEN_FILE'].includes(k)) {
      delete env[k];
    }
  }
  env.NO_COLOR = '1';
  env.TERM = 'dumb';
  return env;
}

function execJson(bin, args, { cwd, env, timeout = 15000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { cwd: cwd || home(), env: cleanEnv(env), timeout, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (err, stdout, stderr) => {
      const text = String(stdout || '');
      const lines = text.split('\n').map(l => l.trim()).filter(l => l.startsWith('{'));
      for (let i = lines.length - 1; i >= 0; i--) {
        try { return resolve(JSON.parse(lines[i])); } catch {}
      }
      if (err) return reject(new Error(String(stderr || stdout || err.message).trim() || err.message));
      resolve({ raw: text });
    });
  });
}

function accountBinds(account) {
  if (!account || account === 'default') return [];
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(String(account))) throw Object.assign(new Error('Bad Antigravity account name.'), { status: 400 });
  const dir = path.join(home(), '.gemini-accounts', account);
  if (!fs.existsSync(dir)) throw Object.assign(new Error('No Antigravity sign-in named ' + account + '.'), { status: 404 });
  fs.mkdirSync(agyHome(), { recursive: true });
  return [[dir, agyHome()]];
}

function wrapCommand(bin, args, { cwd, access = 'full', account = 'default', readable = [], writable = [] } = {}) {
  const binds = accountBinds(account);
  if (access === 'look') {
    const bwrap = findBwrap();
    if (!bwrap) throw Object.assign(new Error('Look-only mode needs Linux with bubblewrap (bwrap). Choose another access mode.'), { status: 409 });
    const stateWritable = [...guests.stateDirs('agy', { home: home(), env: process.env }), ...writable];
    return {
      file: bwrap,
      args: [...guests.wallArgs({ cwd, writable: stateWritable, readable: [cwd, path.dirname(bin), ...readable].filter(Boolean), binds, runtimeDir: process.env.XDG_RUNTIME_DIR || null, exists: p => fs.existsSync(p) }), '--', bin, ...args],
    };
  }
  if (binds.length) {
    const bwrap = findBwrap();
    if (!bwrap) throw Object.assign(new Error('Alternate Antigravity sign-ins need Linux with bubblewrap (bwrap).'), { status: 409 });
    return { file: bwrap, args: [...guests.accountArgs({ cwd, binds }), '--', bin, ...args] };
  }
  return { file: bin, args };
}

// Discover models, effort variants, skills, and live 5h/weekly plan limits
// without making any model call.
async function menus(spec = {}) {
  const baseEnv = spec.env || process.env;
  const bin = spec.bin || findAgy(baseEnv);
  if (!bin) throw Object.assign(new Error('Antigravity CLI (`agy`) is not installed on this computer.'), { code: 'AGY_MISSING', status: 503 });
  const account = spec.account || 'default';
  const cacheSlot = home(baseEnv) + ':' + account;
  const cwd = spec.cwd && path.isAbsolute(spec.cwd) && fs.existsSync(spec.cwd) ? spec.cwd : home(baseEnv);
  const now = Date.now();

  const modelsOnly = spec.modelsOnly === true;
  let mHit = modelCache.get(cacheSlot);
  let modelsError = null;
  const needModels = !mHit || now - mHit.at > MODEL_CACHE_MS || spec.refresh;
  const needConfig = !modelsOnly && (!mHit || !mHit.hasConfig || now - mHit.at > MODEL_CACHE_MS || spec.refresh);
  if (needModels || needConfig) {
    try {
      const tasks = [];
      if (needModels) {
        const wrappedModels = wrapCommand(bin, ['--output-format', 'json', 'models'], { cwd, account });
        tasks.push(execJson(wrappedModels.file, wrappedModels.args, { cwd, env: baseEnv, timeout: 15000 }));
      } else {
        tasks.push(Promise.resolve(null));
      }
      if (needConfig) {
        const wrappedCfg = wrapCommand(bin, ['-p', '/config', '--output-format', 'json'], { cwd, account });
        tasks.push(execJson(wrappedCfg.file, wrappedCfg.args, { cwd, env: baseEnv, timeout: 10000 }).catch(() => null));
      } else {
        tasks.push(Promise.resolve(null));
      }
      const [mOut, cOut] = await Promise.all(tasks);
      let rawModels = mHit ? mHit.rawModels : null;
      if (needModels) {
        rawModels = mOut && mOut.command && mOut.command.data && Array.isArray(mOut.command.data.models)
          ? mOut.command.data.models
          : null;
        if (!rawModels) {
          // Fallback to plain `agy models` tab-separated output for older or stand-in binaries.
          const plainWrap = wrapCommand(bin, ['models'], { cwd, account });
          const text = await new Promise((res, rej) => execFile(plainWrap.file, plainWrap.args, { cwd, env: cleanEnv(baseEnv), timeout: 15000 }, (e, out, err) => e ? rej(new Error(err || e.message)) : res(String(out || ''))));
          rawModels = guests.parseAgyModels(text).map(x => ({ id: x.id, label: x.name }));
        }
      }
      const cfg = cOut && cOut.command && cOut.command.data && cOut.command.data.config ? cOut.command.data.config : null;
      mHit = {
        at: needModels ? now : (mHit ? mHit.at : now),
        rawModels: rawModels || [],
        defaultModel: needConfig ? (cfg && cfg.model) || null : (mHit ? mHit.defaultModel : null),
        toolPermission: needConfig ? (cfg && cfg.toolPermission) || null : (mHit ? mHit.toolPermission : null),
        hasConfig: needConfig || Boolean(mHit && mHit.hasConfig),
      };
      modelCache.set(cacheSlot, mHit);
    } catch (e) {
      modelsError = e.message;
    }
  }

  if (modelsOnly) {
    const families = mHit ? modelsOfAgy(mHit.rawModels, { defaultModelLabel: mHit.defaultModel }) : [];
    return { models: families, modelsError, usage: null, skills: [] };
  }

  let uHit = usageCache.get(cacheSlot);
  if (!uHit || now - uHit.at > USAGE_CACHE_MS || spec.refresh) {
    try {
      const wrappedUsage = wrapCommand(bin, ['-p', '/usage', '--output-format', 'json'], { cwd, account });
      const uOut = await execJson(wrappedUsage.file, wrappedUsage.args, { cwd, env: baseEnv, timeout: 10000 });
      const parsed = uOut && uOut.command && uOut.command.data ? parseAgyUsage(uOut.command.data) : null;
      if (parsed) {
        uHit = { at: now, usage: parsed };
        usageCache.set(cacheSlot, uHit);
      }
    } catch {}
  }

  let sHit = skillsCache.get(cwd);
  if (!sHit || now - sHit.at > MODEL_CACHE_MS) {
    try {
      const wrappedSkills = wrapCommand(bin, ['-p', '/skills', '--output-format', 'json'], { cwd, account });
      const sOut = await execJson(wrappedSkills.file, wrappedSkills.args, { cwd, env: baseEnv, timeout: 10000 });
      const skills = sOut && sOut.command && sOut.command.data && Array.isArray(sOut.command.data.skills)
        ? sOut.command.data.skills.map(s => ({ name: s.name, description: s.description || '', builtin: !!s.builtin }))
        : [];
      sHit = { at: now, skills };
      skillsCache.set(cwd, sHit);
    } catch { sHit = { at: now, skills: [] }; }
  }

  const families = mHit ? modelsOfAgy(mHit.rawModels, { defaultModelLabel: mHit.defaultModel }) : [];
  return {
    models: families,
    modelsError,
    usage: uHit ? uHit.usage : null,
    skills: sHit ? sHit.skills : [],
  };
}

function stageImages(sessionTag, images = [], env = process.env) {
  const list = (Array.isArray(images) ? images : []).filter(i => i && typeof i.data === 'string').slice(0, 8);
  if (!list.length) return [];
  const dir = path.join(agyHome(env), 'chattering-attachments', String(sessionTag || 'new').replace(/[^a-zA-Z0-9_-]/g, '_'));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const paths = [];
  const stamp = Date.now();
  list.forEach((img, i) => {
    const mime = String(img.mimeType || 'image/png');
    const ext = mime === 'image/jpeg' ? '.jpg' : mime === 'image/webp' ? '.webp' : mime === 'image/gif' ? '.gif' : '.png';
    const file = path.join(dir, `image-${stamp}-${i + 1}${ext}`);
    fs.writeFileSync(file, Buffer.from(img.data, 'base64'), { mode: 0o600 });
    paths.push(file);
  });
  return paths;
}

function buildCliArgs({ sessionId = null, model = null, effort = null, access = 'full', extraArgs = [] }) {
  const args = ['-p=', '--input-format', 'stream-json', '--output-format', 'stream-json'];
  if (sessionId) args.push('--conversation', String(sessionId));
  if (access === 'full' || access === 'look') {
    args.push('--dangerously-skip-permissions');
  } else if (access === 'accept-edits') {
    args.push('--mode', 'accept-edits');
  } else if (access === 'plan') {
    args.push('--mode', 'plan');
  } else if (access === 'sandbox') {
    args.push('--sandbox', '--dangerously-skip-permissions');
  }
  if (model) args.push('--model', String(model));
  if (effort) args.push('--effort', String(effort));
  if (Array.isArray(extraArgs)) {
    for (const a of extraArgs) if (typeof a === 'string' && a.length) args.push(a);
  }
  return args;
}

function sweep() {
  const now = Date.now();
  for (const [id, r] of runs) {
    if (r.done && now - r.finishedAt > KEEP_DONE_MS) runs.delete(id);
  }
}

function conversationDbPath(sessionId, account = 'default', env = process.env) {
  if (!sessionId || !/^[0-9a-f]{8}-[0-9a-f-]{27}$/i.test(String(sessionId))) return null;
  const root = (!account || account === 'default') ? agyHome(env) : path.join(home(env), '.gemini-accounts', account);
  const f = path.join(root, 'conversations', sessionId + '.db');
  return fs.existsSync(f) ? f : null;
}

// Start one turn on an Antigravity conversation (new or existing).
function start(spec = {}) {
  sweep();
  const baseEnv = spec.env || process.env;
  const bin = spec.bin || findAgy(baseEnv);
  if (!bin) throw Object.assign(new Error('Antigravity CLI (`agy`) is not installed on this computer.'), { code: 'AGY_MISSING', status: 503 });
  const cwd = spec.cwd && path.isAbsolute(spec.cwd) ? spec.cwd : home(baseEnv);
  if (!fs.existsSync(cwd)) throw Object.assign(new Error('Folder not found: ' + cwd), { status: 404 });
  const account = spec.account || 'default';
  const access = spec.access || 'full';
  const sessionId = spec.sessionId || null;

  const stagedImages = stageImages(sessionId || 'draft', spec.images || [], baseEnv);
  let promptText = String(spec.prompt || '');
  if (stagedImages.length) {
    const header = stagedImages.length === 1
      ? `Attached image (view it with read_file): ${stagedImages[0]}`
      : `Attached images (view them with read_file):\n${stagedImages.map(p => '- ' + p).join('\n')}`;
    promptText = promptText ? `${header}\n\n${promptText}` : header;
  }

  const cliArgs = buildCliArgs({
    sessionId,
    model: spec.model || null,
    effort: spec.effort || null,
    access,
    extraArgs: spec.extraArgs || [],
  });
  const extraWritable = [];
  if (spec.modeFile) extraWritable.push(path.dirname(spec.modeFile));
  if (spec.liveDir) {
    fs.mkdirSync(spec.liveDir, { recursive: true, mode: 0o700 });
    extraWritable.push(spec.liveDir);
  }
  const wrapped = wrapCommand(bin, cliArgs, {
    cwd,
    access,
    account,
    readable: stagedImages.map(p => path.dirname(p)),
    writable: extraWritable,
  });

  const env = cleanEnv({
    ...(baseEnv || {}),
    ...(spec.modeFile ? { CHATTERING_MODE_FILE: spec.modeFile } : {}),
    ...(spec.liveDir ? { CHATTERING_AGY_LIVE: spec.liveDir } : {}),
  });

  const id = 'agyrun:' + crypto.randomUUID();
  const child = spawn(wrapped.file, wrapped.args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const rec = {
    id,
    child,
    account,
    env,
    sessionId,
    lines: [],
    buf: '',
    stderr: '',
    done: false,
    code: null,
    signal: null,
    error: null,
    startedAt: Date.now(),
    finishedAt: 0,
    stagedImages,
  };
  runs.set(id, rec);

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    rec.buf += chunk;
    let nl;
    while ((nl = rec.buf.indexOf('\n')) >= 0) {
      const line = rec.buf.slice(0, nl).replace(/\r$/, '');
      rec.buf = rec.buf.slice(nl + 1);
      if (!line.trim()) continue;
      rec.lines.push(line);
      if (!rec.sessionId && line.startsWith('{')) {
        try {
          const parsed = JSON.parse(line);
          const cid = parsed.conversation_id || (parsed.step_update && parsed.step_update.conversation_id) || (parsed.result && parsed.result.conversation_id);
          if (cid && /^[0-9a-f-]{36}$/i.test(cid)) rec.sessionId = cid;
        } catch {}
      }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { rec.stderr = (rec.stderr + chunk).slice(-STDERR_KEEP); });
  child.on('error', err => {
    rec.error = err.message;
    rec.done = true;
    rec.finishedAt = Date.now();
  });
  child.on('close', (code, signal) => {
    if (rec.buf.trim()) { rec.lines.push(rec.buf.trim()); rec.buf = ''; }
    rec.code = code;
    rec.signal = signal;
    rec.done = true;
    rec.finishedAt = Date.now();
  });

  try {
    child.stdin.write(guests.guestStdin('agy', promptText));
    child.stdin.end();
  } catch (e) {
    rec.error = e.message;
  }

  return { id, pid: child.pid || null, stagedImages };
}

let procCache = { at: 0, list: [] };
function cachedProcesses() {
  const now = Date.now();
  if (now - procCache.at > 400) {
    try { procCache = { at: now, list: require('../processes.js').list() }; }
    catch { procCache = { at: now, list: [] }; }
  }
  return procCache.list;
}

function brainDirFor(sessionId, account = 'default', env = process.env) {
  if (!sessionId || !/^[0-9a-f-]{36}$/i.test(sessionId)) return null;
  const root = (!account || account === 'default')
    ? path.join(home(env), '.gemini')
    : guestAccounts.accountDir('agy', account);
  return root ? path.join(root, 'antigravity-cli', 'brain', sessionId) : null;
}

function latestTaskLogTail(sessionId, sinceMs, account = 'default', env = process.env) {
  const bdir = brainDirFor(sessionId, account, env);
  if (!bdir) return '';
  const tdir = path.join(bdir, '.system_generated', 'tasks');
  let entries = [];
  try { entries = fs.readdirSync(tdir); } catch { return ''; }
  let newest = null, newestMtime = 0;
  for (const name of entries) {
    if (!/^task-.*\.log$/i.test(name)) continue;
    const p = path.join(tdir, name);
    try {
      const st = fs.statSync(p);
      if (st.mtimeMs >= (sinceMs || 0) - 10000 && st.mtimeMs >= newestMtime) {
        newestMtime = st.mtimeMs;
        newest = { path: p, size: st.size };
      }
    } catch {}
  }
  if (!newest || !newest.size) return '';
  try {
    const fd = fs.openSync(newest.path, 'r');
    try {
      const take = Math.min(newest.size, 4000);
      const buf = Buffer.alloc(take);
      const n = fs.readSync(fd, buf, 0, take, Math.max(0, newest.size - take));
      return buf.subarray(0, n).toString('utf8');
    } finally { fs.closeSync(fd); }
  } catch { return ''; }
}

// Child commands currently running under `pid` (e.g. a backgrounded
// `WaitMsBeforeAsync` command, `IsDaemon` dev server, or long shell script),
// excluding Chattering's own MCP server and hook helpers.
function backgroundTasksOf(pid, sessionId, sinceMs = 0, account = 'default', env = process.env) {
  if (!pid) return [];
  const all = cachedProcesses();
  if (!all.length) return [];
  // If wrapped in bwrap, find the inner `agy` process first.
  const roots = new Set([Number(pid)]);
  for (const p of all) {
    if (roots.has(p.ppid) && p.argv && p.argv[0] && /(?:^|\/)agy$/.test(p.argv[0])) roots.add(p.pid);
  }
  const ignore = argv => {
    const joined = (argv || []).join(' ');
    if (!joined) return true;
    if (joined.includes('chattering-mcp.js') || joined.includes('agy-mode-hook.js') || joined.includes('agy-live-hook.js')) return true;
    if (/(?:^|\/)agy$/.test(argv[0] || '')) return true; // subagent agy processes have their own .dg-card
    return false;
  };
  const unwrapCmd = argv => {
    if ((argv[0] === 'bash' || argv[0] === '/bin/bash' || argv[0] === 'sh' || argv[0] === '/bin/sh') && argv[1] === '-c' && argv[2]) return argv[2];
    return argv.join(' ');
  };
  const children = all.filter(p => roots.has(p.ppid) && !roots.has(p.pid) && !ignore(p.argv));
  if (!children.length) return [];
  const logTail = latestTaskLogTail(sessionId, sinceMs, account, env);
  return children.map((c, idx) => ({
    pid: c.pid,
    command: unwrapCmd(c.argv).slice(0, 1200),
    out: idx === children.length - 1 ? logTail : '',
  }));
}

// Read new stdout NDJSON lines AND the current SQLite `.db-wal` liveStep
// snapshot in one call.
function read(id, from = 0) {
  const r = runs.get(String(id || ''));
  if (!r) return { missing: true, lines: [], next: 0, done: true };
  const startIdx = Math.max(0, Math.min(Number(from) || 0, r.lines.length));
  const lines = r.lines.slice(startIdx);
  const dbPath = conversationDbPath(r.sessionId, r.account, r.env);
  const live = !r.done && dbPath ? agyTranscript.liveStep(dbPath) : null;
  const background = !r.done && (!live || !live.step) && r.child && r.child.pid
    ? backgroundTasksOf(r.child.pid, r.sessionId, r.startedAt, r.account, r.env)
    : [];
  return {
    lines,
    next: r.lines.length,
    sessionId: r.sessionId || null,
    dbPath,
    live,
    background,
    done: r.done,
    code: r.code,
    signal: r.signal,
    error: r.error || (r.done && r.code && r.code !== 0 && !r.signal ? (r.stderr.trim().split('\n').pop() || `agy exited with code ${r.code}`) : null),
  };
}

function stop(id) {
  const r = runs.get(String(id || ''));
  if (!r || r.done || !r.child) return false;
  try { r.child.kill('SIGINT'); } catch {}
  const t1 = setTimeout(() => { if (!r.done) { try { r.child.kill('SIGTERM'); } catch {} } }, 1500);
  const t2 = setTimeout(() => { if (!r.done) { try { r.child.kill('SIGKILL'); } catch {} } }, 4000);
  t1.unref?.();
  t2.unref?.();
  return true;
}

// Read both `liveStep(absPath)` and the account's own hook state file in a
// single actor call (enables chattering-live hooks on separate OS accounts!).
function liveWithHook(absPath, liveDir = null, pid = null) {
  const snap = agyTranscript.liveStep(absPath);
  const sessionId = path.basename(absPath).replace(/\.db$/i, '');
  if (snap && !snap.step && pid && /^[0-9a-f-]{36}$/i.test(sessionId)) {
    const bg = backgroundTasksOf(pid, sessionId, 0, 'default');
    if (bg.length) snap.background = bg;
  }
  let hook = null;
  if (liveDir && typeof liveDir === 'string') {
    if (/^[0-9a-f-]{36}$/i.test(sessionId)) {
      try { hook = JSON.parse(fs.readFileSync(path.join(liveDir, sessionId + '.json'), 'utf8')); } catch {}
    }
  }
  return { snap, hook };
}

module.exports = { menus, start, read, stop, liveWithHook, backgroundTasksOf, findAgy, conversationDbPath, buildCliArgs };
