'use strict';
// Single-turn, tool-less, ephemeral model calls through native agent harnesses
// (`agy`, `claude`, `codex`), run as the person they answer for (design/106,
// design/108). Reached ONLY through person-ops.js ('model.turn.*'), never
// required directly by server.js.
//
// Pull-streaming API (identical to harness/agy-host.js so account-host.js IPC
// streams text & thinking deltas in real time for every OS account):
//   - start(spec)    -> { id, pid }
//   - read(id, from) -> { events, next, done, message, error }
//   - stop(id)       -> true
//
// Resolves with a Pi-compatible assistant message shape:
//   { role: 'assistant', provider, model, content: [...], stopReason, usage, timestamp }
// so pirouter.js, ai-programs.js, FunctAI logs, and the internal usage ledger
// work uniformly across Pi, Antigravity, Claude Code, and Codex.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const agyHost = require('./agy-host.js');
const guests = require('./guests.js');
const { createAgyTranslator, resolveAgyModel } = require('./agy-events.js');

const KEEP_DONE_MS = 5 * 60 * 1000;
const STDERR_KEEP = 8000;
const EFFORT_RANK = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const ALLOWED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const MIME_EXT = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif' };
const MAX_IMAGES = 8;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const runs = new Map();

function normalizeImages(list) {
  if (!Array.isArray(list) || !list.length) return [];
  if (list.length > MAX_IMAGES) throw Object.assign(new Error('Too many images (max ' + MAX_IMAGES + ').'), { status: 400 });
  const out = [];
  let totalBytes = 0;
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const mime = String(item.mimeType || item.mime || 'image/png').toLowerCase();
    if (!ALLOWED_IMAGE_MIMES.has(mime)) throw Object.assign(new Error('Unsupported image type: ' + mime), { status: 400 });
    const raw = String(item.data || '').replace(/^data:[^;]+;base64,/, '').trim();
    if (!raw) continue;
    const buf = Buffer.from(raw, 'base64');
    totalBytes += buf.length;
    if (!buf.length || totalBytes > MAX_IMAGE_BYTES) throw Object.assign(new Error('Image payload is empty or too large.'), { status: 413 });
    out.push({ mimeType: mime, data: buf.toString('base64'), buf });
  }
  return out;
}

function stageImages(root, images) {
  const files = [];
  for (let i = 0; i < images.length; i++) {
    const f = path.join(root, `image-${i + 1}${MIME_EXT[images[i].mimeType] || '.png'}`);
    fs.writeFileSync(f, images[i].buf, { mode: 0o600 });
    files.push(f);
  }
  return files;
}

const home = (env = process.env) => (env && env.HOME) || process.env.HOME || os.homedir();

function which(name, env = process.env, extra = []) {
  if (!name) return null;
  if (name.includes('/')) {
    try { fs.accessSync(name, fs.constants.X_OK); return name; } catch { return null; }
  }
  for (const dir of String((env && env.PATH) || process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, name);
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch {}
  }
  for (const cand of extra) {
    if (!cand) continue;
    try { fs.accessSync(cand, fs.constants.X_OK); return cand; } catch {}
  }
  return null;
}

function findBwrap(env = process.env) {
  if (process.platform !== 'linux') return null;
  const ov = (env && env.CHATTERING_BWRAP) || process.env.CHATTERING_BWRAP;
  if (ov && fs.existsSync(ov)) return ov;
  return which('bwrap', env, ['/run/current-system/sw/bin/bwrap', '/usr/bin/bwrap', '/usr/local/bin/bwrap']);
}

function findClaude(env = process.env) {
  const ov = (env && env.CHATTERING_CLAUDE) || process.env.CHATTERING_CLAUDE;
  if (ov && fs.existsSync(ov)) return ov;
  return which('claude', env, [
    path.join(home(env), '.local', 'bin', 'claude'),
    '/run/current-system/sw/bin/claude',
    '/usr/local/bin/claude',
  ]);
}

function findCodex(env = process.env) {
  const ov = (env && env.CHATTERING_CODEX) || process.env.CHATTERING_CODEX;
  if (ov && fs.existsSync(ov)) return ov;
  return which('codex', env, [
    path.join(home(env), '.nix-profile', 'bin', 'codex'),
    '/run/current-system/sw/bin/codex',
    '/usr/local/bin/codex',
  ]);
}

function cleanEnv(baseEnv, extra = {}) {
  const env = { ...(baseEnv || process.env), ...extra };
  for (const k of Object.keys(env)) {
    if (k.startsWith('CHATTERING_') && ![
      'CHATTERING_AGY', 'CHATTERING_CLAUDE', 'CHATTERING_CODEX', 'CHATTERING_BWRAP',
      'CHATTERING_PI_CLI', 'CHATTERING_PI_PACKAGE_DIR',
      'CHATTERING_SINGLE_TURN_SYSTEM_FILE',
    ].includes(k)) {
      delete env[k];
    }
  }
  env.NO_COLOR = '1';
  env.TERM = 'dumb';
  return env;
}

function mapThinkingToEffort(harness, thinking) {
  const t = String(thinking || '').trim().toLowerCase();
  if (!t) return null;
  if (harness === 'codex') {
    if (t === 'off' || t === 'minimal' || t === 'low') return 'low';
    if (t === 'medium') return 'medium';
    if (t === 'high') return 'high';
    if (t === 'xhigh' || t === 'max') return 'xhigh';
    return null;
  }
  if (harness === 'agy' || harness === 'claude') {
    if (t === 'off' || t === 'minimal' || t === 'low') return 'low';
    if (t === 'medium') return 'medium';
    if (t === 'high') return 'high';
    if (t === 'xhigh') return 'xhigh';
    if (t === 'max') return 'max';
    return null;
  }
  return null;
}

function nearestEffort(wanted, available) {
  const list = Array.isArray(available) ? available.filter(Boolean) : [];
  if (!list.length) return wanted || null;
  if (wanted && list.includes(wanted)) return wanted;
  const targetIdx = EFFORT_RANK.indexOf(wanted || 'medium');
  let best = list[0], bestDist = Infinity;
  for (const cand of list) {
    const idx = EFFORT_RANK.indexOf(cand);
    const d = idx < 0 || targetIdx < 0 ? 50 : Math.abs(idx - targetIdx);
    if (d < bestDist) { bestDist = d; best = cand; }
  }
  return best;
}

function resolveAgyTarget(families, requestedModel, thinking) {
  const wanted = mapThinkingToEffort('agy', thinking);
  const famList = Array.isArray(families) ? families : [];
  const raw = String(requestedModel || '').trim();
  const hit = famList.find(f => f.id === raw || (f.efforts || []).some(e => e.modelId === raw));
  const effort = hit && hit.efforts && hit.efforts.length
    ? nearestEffort(wanted, hit.efforts.map(e => e.effort))
    : wanted;
  return resolveAgyModel(famList, raw, effort);
}

function sweep() {
  const now = Date.now();
  for (const [id, rec] of runs) {
    if (rec.done && now - rec.finishedAt > KEEP_DONE_MS) runs.delete(id);
  }
}

function makeTempWorkRoot(prefix, env) {
  const cacheRoot = (env && env.XDG_CACHE_HOME && path.isAbsolute(env.XDG_CACHE_HOME))
    ? env.XDG_CACHE_HOME
    : path.join(home(env), '.cache');
  fs.mkdirSync(cacheRoot, { recursive: true, mode: 0o700 });
  const root = fs.mkdtempSync(path.join(cacheRoot, prefix));
  fs.chmodSync(root, 0o700);
  const cwd = path.join(root, 'cwd');
  fs.mkdirSync(cwd, { recursive: true, mode: 0o700 });
  return { root, cwd };
}

function foldPrompt(system, input) {
  const sys = String(system || '').trim();
  const body = String(input || '');
  if (!sys) return body;
  return `${sys}\n\n---\n\n${body}`;
}

function killTree(child, signal) {
  if (!child || !child.pid) return;
  try {
    if (process.platform !== 'win32') process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    try { child.kill(signal); } catch {}
  }
}

function createRunRecord(harness, model, workRoot) {
  const id = 'st:' + crypto.randomUUID();
  const rec = {
    id,
    harness,
    model: model || harness,
    child: null,
    workRoot,
    events: [],
    stderr: '',
    done: false,
    aborted: false,
    message: null,
    error: null,
    startedAt: Date.now(),
    finishedAt: 0,
    cleanupHooks: [],
  };
  runs.set(id, rec);
  return rec;
}

function finishRun(rec, { message = null, error = null } = {}) {
  if (rec.done) return;
  rec.done = true;
  rec.finishedAt = Date.now();
  rec.message = message;
  rec.error = error;
  for (const fn of rec.cleanupHooks.splice(0)) {
    try { fn(); } catch {}
  }
  if (rec.workRoot) {
    try { fs.rmSync(rec.workRoot, { recursive: true, force: true }); } catch {}
  }
}

// ---- Antigravity (`agy`) single-turn -----------------------------------------

async function startAgy(spec) {
  const images = normalizeImages(spec.images);
  if (images.length) {
    throw Object.assign(new Error('Antigravity single-turn does not accept inline images directly; use Pi, Claude, Codex, or a configured OCR endpoint.'), { status: 400, code: 'IMAGES_UNSUPPORTED' });
  }
  const baseEnv = spec.env || process.env;
  const bin = spec.bin || agyHost.findAgy(baseEnv);
  if (!bin) throw Object.assign(new Error('Antigravity CLI (`agy`) is not installed on this computer.'), { code: 'AGY_MISSING', status: 503 });

  const account = spec.account && spec.account !== 'default' ? String(spec.account) : 'default';
  if (account !== 'default' && !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(account)) {
    throw Object.assign(new Error('Bad Antigravity account name.'), { status: 400 });
  }

  let families = [];
  if (!spec.skipMenuLookup) {
    try {
      const m = await agyHost.menus({ account, env: baseEnv, bin, modelsOnly: true });
      families = (m && m.models) || [];
    } catch {}
  }
  const resolved = resolveAgyTarget(families, spec.model, spec.thinking);
  const modelArg = resolved.modelArg || (spec.model ? String(spec.model) : null);
  const effortArg = resolved.effortArg || null;

  const { root, cwd } = makeTempWorkRoot('ch-st-agy-', baseEnv);
  const rec = createRunRecord('agy', modelArg || spec.model || 'agy', root);

  const bwrap = spec.noBwrap ? null : findBwrap(baseEnv);
  const h = home(baseEnv);
  const agyDir = path.join(h, '.gemini', 'antigravity-cli');
  const realCfgDir = path.join(h, '.gemini', 'config');
  const systemText = String(spec.system || '').trim();
  const sysWithNoTools = systemText
    ? systemText + '\n\nDo not call any tools; reply directly with the requested text.'
    : 'Single-turn text-only call: do not call any tools; reply directly with the requested text.';

  let launch = null;
  let extraEnv = {};
  let userPrompt = String(spec.input || '');

  const args = ['-p=', '--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands'];
  if (modelArg) args.push('--model', modelArg);
  if (effortArg) args.push('--effort', effortArg);

  if (bwrap) {
    const cfgDir = path.join(root, 'cfg');
    const convDir = path.join(root, 'conversations');
    const brainDir = path.join(root, 'brain');
    const sysFile = path.join(root, 'system.txt');
    fs.mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(convDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(brainDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(sysFile, sysWithNoTools, { mode: 0o600 });

    const hookScript = path.join(__dirname, 'agy-single-turn-hook.js');
    const hooksJson = {
      'chattering-single-turn-sys': {
        PreInvocation: [{
          type: 'command',
          command: `${JSON.stringify(process.execPath)} ${JSON.stringify(hookScript)}`,
          timeout: 10,
        }],
      },
      'chattering-single-turn-deny': {
        PreToolUse: [{
          matcher: '.*',
          hooks: [{
            type: 'command',
            command: `${JSON.stringify(process.execPath)} ${JSON.stringify(hookScript)} --deny-tool`,
            timeout: 10,
          }],
        }],
      },
    };
    fs.writeFileSync(path.join(cfgDir, 'hooks.json'), JSON.stringify(hooksJson, null, 2) + '\n', { mode: 0o600 });
    fs.writeFileSync(path.join(cfgDir, 'mcp_config.json'), JSON.stringify({ mcpServers: {} }, null, 2) + '\n', { mode: 0o600 });

    // Ensure mount targets exist before bwrap binds over them.
    fs.mkdirSync(realCfgDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(agyDir, { recursive: true, mode: 0o700 });
    let acctDir = null;
    if (account !== 'default') {
      acctDir = path.join(h, '.gemini-accounts', account);
      if (!fs.existsSync(acctDir)) {
        finishRun(rec, { error: 'No Antigravity sign-in named ' + account + '.' });
        throw Object.assign(new Error('No Antigravity sign-in named ' + account + '.'), { status: 404 });
      }
      fs.mkdirSync(path.join(acctDir, 'conversations'), { recursive: true, mode: 0o700 });
      fs.mkdirSync(path.join(acctDir, 'brain'), { recursive: true, mode: 0o700 });
    } else {
      fs.mkdirSync(path.join(agyDir, 'conversations'), { recursive: true, mode: 0o700 });
      fs.mkdirSync(path.join(agyDir, 'brain'), { recursive: true, mode: 0o700 });
    }

    const bwrapArgs = ['--dev-bind', '/', '/', '--die-with-parent'];
    if (acctDir) bwrapArgs.push('--bind', acctDir, agyDir);
    bwrapArgs.push(
      '--bind', convDir, path.join(agyDir, 'conversations'),
      '--bind', brainDir, path.join(agyDir, 'brain'),
      '--bind', cfgDir, realCfgDir,
      '--chdir', cwd,
      '--', bin, ...args,
    );
    launch = { file: bwrap, args: bwrapArgs };
    extraEnv = { CHATTERING_SINGLE_TURN_SYSTEM_FILE: sysFile };
  } else {
    if (account !== 'default') {
      finishRun(rec, { error: 'Alternate Antigravity sign-ins need Linux with bubblewrap (bwrap).' });
      throw Object.assign(new Error('Alternate Antigravity sign-ins need Linux with bubblewrap (bwrap).'), { status: 409 });
    }
    launch = { file: bin, args };
    userPrompt = foldPrompt(sysWithNoTools, userPrompt);
  }

  const env = cleanEnv(baseEnv, extraEnv);
  const child = spawn(launch.file, launch.args, {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    windowsHide: true,
  });
  rec.child = child;

  const translator = createAgyTranslator({ model: modelArg || spec.model || 'agy', cwd });
  let buf = '';
  let text = '';
  let thinking = '';
  let sessionId = null;

  if (!bwrap) {
    rec.cleanupHooks.push(() => {
      if (!sessionId || !/^[0-9a-f-]{36}$/i.test(sessionId)) return;
      for (const ext of ['.db', '.db-wal', '.db-shm']) {
        try { fs.rmSync(path.join(agyDir, 'conversations', sessionId + ext), { force: true }); } catch {}
      }
      try { fs.rmSync(path.join(agyDir, 'brain', sessionId), { recursive: true, force: true }); } catch {}
    });
  }

  const processLine = line => {
    const evs = translator.feedLine(line);
    if (translator.info.sessionId) sessionId = translator.info.sessionId;
    for (const ev of evs) {
      if (ev.type === 'message_update' && ev.assistantMessageEvent) {
        const u = ev.assistantMessageEvent;
        if (u.type === 'text_delta' && u.delta) {
          text += u.delta;
          rec.events.push({ type: 'text_delta', delta: String(u.delta) });
        } else if (u.type === 'thinking_delta' && u.delta) {
          thinking += u.delta;
          rec.events.push({ type: 'thinking_delta', delta: String(u.delta) });
        }
      }
    }
  };

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/, '');
      buf = buf.slice(nl + 1);
      if (line.trim()) processLine(line);
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { rec.stderr = (rec.stderr + chunk).slice(-STDERR_KEEP); });
  child.on('error', err => finishRun(rec, { error: err.message }));
  child.on('close', code => {
    if (buf.trim()) { processLine(buf.trim()); buf = ''; }
    if (rec.aborted) {
      return finishRun(rec, {
        message: { role: 'assistant', provider: 'agy', model: translator.info.model || rec.model, content: [], stopReason: 'aborted', timestamp: Date.now() },
      });
    }
    const finalText = text || translator.info.response || '';
    if (translator.info.error) {
      return finishRun(rec, { error: translator.info.error });
    }
    if (code !== 0 && !finalText) {
      return finishRun(rec, { error: rec.stderr.trim() || `agy exited with code ${code}` });
    }
    if (!finalText) {
      return finishRun(rec, { error: rec.stderr.trim() || 'agy gave no answer' });
    }
    const content = [];
    if (thinking) content.push({ type: 'thinking', thinking });
    content.push({ type: 'text', text: finalText });
    finishRun(rec, {
      message: {
        role: 'assistant',
        provider: 'agy',
        model: translator.info.model || rec.model,
        content,
        stopReason: 'stop',
        ...(translator.info.usage ? { usage: translator.info.usage } : {}),
        timestamp: Date.now(),
      },
    });
  });

  try {
    child.stdin.write(guests.guestStdin('agy', userPrompt));
    child.stdin.end();
  } catch (e) {
    finishRun(rec, { error: e.message });
  }
  return { id: rec.id, pid: child.pid || null };
}

// ---- Claude Code (`claude`) single-turn --------------------------------------

function startClaude(spec) {
  const images = normalizeImages(spec.images);
  const baseEnv = spec.env || process.env;
  const bin = spec.bin || findClaude(baseEnv);
  if (!bin) throw Object.assign(new Error('Claude Code CLI (`claude`) is not installed on this computer.'), { code: 'CLAUDE_MISSING', status: 503 });

  const account = spec.account && spec.account !== 'default' ? String(spec.account) : 'default';
  const extraEnv = {};
  if (account !== 'default') {
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(account)) throw Object.assign(new Error('Bad Claude account name.'), { status: 400 });
    const dir = path.join(home(baseEnv), '.claude-accounts', account);
    if (!fs.existsSync(dir)) throw Object.assign(new Error('No Claude sign-in named ' + account + '.'), { status: 404 });
    extraEnv.CLAUDE_CONFIG_DIR = dir;
  }

  const { root, cwd } = makeTempWorkRoot('ch-st-claude-', baseEnv);
  const rec = createRunRecord('claude', spec.model || 'claude', root);

  const args = [
    '-p',
    '--no-session-persistence',
    '--tools', '',
    '--strict-mcp-config',
    '--disable-slash-commands',
    '--no-chrome',
    '--setting-sources', '',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
  ];
  if (spec.model) args.push('--model', String(spec.model));
  const effort = mapThinkingToEffort('claude', spec.thinking);
  if (effort) args.push('--effort', effort);

  const systemText = String(spec.system || '');
  let userText = String(spec.input || '');
  if (systemText && systemText.length <= 64000) {
    args.push('--system-prompt', systemText);
  } else if (systemText) {
    userText = foldPrompt(systemText, userText);
  }

  const child = spawn(bin, args, {
    cwd,
    env: cleanEnv(baseEnv, extraEnv),
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    windowsHide: true,
  });
  rec.child = child;

  let buf = '';
  let text = '';
  let thinking = '';
  let usage = null;
  let resultError = null;
  let actualModel = spec.model || 'claude';

  const toPiUsage = u => {
    if (!u || typeof u !== 'object') return null;
    const input = Number(u.input_tokens) || 0;
    const output = Number(u.output_tokens) || 0;
    const cacheRead = Number(u.cache_read_input_tokens) || 0;
    const cacheWrite = Number(u.cache_creation_input_tokens) || 0;
    return { input, output, cacheRead, cacheWrite, totalTokens: input + output + cacheRead + cacheWrite };
  };

  const processLine = line => {
    let d;
    try { d = JSON.parse(line); } catch { return; }
    if (!d || typeof d !== 'object') return;
    if (d.type === 'system' && d.subtype === 'init' && d.model) {
      actualModel = String(d.model);
    } else if (d.type === 'stream_event' && d.event) {
      const e = d.event;
      if (e.type === 'content_block_delta' && e.delta) {
        if (e.delta.type === 'text_delta' && e.delta.text) {
          text += e.delta.text;
          rec.events.push({ type: 'text_delta', delta: String(e.delta.text) });
        } else if (e.delta.type === 'thinking_delta' && e.delta.thinking) {
          thinking += e.delta.thinking;
          rec.events.push({ type: 'thinking_delta', delta: String(e.delta.thinking) });
        }
      } else if (e.type === 'message_delta' && e.usage) {
        usage = toPiUsage({ ...(usage || {}), ...e.usage });
      }
    } else if (d.type === 'assistant' && d.message) {
      if (d.message.model) actualModel = String(d.message.model);
      if (d.message.usage) usage = toPiUsage(d.message.usage) || usage;
      if (!text && Array.isArray(d.message.content)) {
        const joined = d.message.content.filter(c => c && c.type === 'text').map(c => c.text || '').join('');
        if (joined) {
          text = joined;
          rec.events.push({ type: 'text_delta', delta: joined });
        }
      }
    } else if (d.type === 'result') {
      if (d.usage) usage = toPiUsage(d.usage) || usage;
      if (d.is_error || (d.subtype && d.subtype !== 'success')) {
        resultError = String(d.result || (Array.isArray(d.errors) && d.errors.join('; ')) || d.subtype || 'Claude Code call failed');
      } else if (!text && typeof d.result === 'string' && d.result) {
        text = d.result;
        rec.events.push({ type: 'text_delta', delta: d.result });
      }
    }
  };

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/, '');
      buf = buf.slice(nl + 1);
      if (line.trim()) processLine(line);
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { rec.stderr = (rec.stderr + chunk).slice(-STDERR_KEEP); });
  child.on('error', err => finishRun(rec, { error: err.message }));
  child.on('close', code => {
    if (buf.trim()) { processLine(buf.trim()); buf = ''; }
    if (rec.aborted) {
      return finishRun(rec, {
        message: { role: 'assistant', provider: 'claude', model: actualModel, content: [], stopReason: 'aborted', timestamp: Date.now() },
      });
    }
    if (resultError) return finishRun(rec, { error: resultError });
    if (code !== 0 && !text) return finishRun(rec, { error: rec.stderr.trim() || `claude exited with code ${code}` });
    if (!text) return finishRun(rec, { error: rec.stderr.trim() || 'claude gave no answer' });
    const content = [];
    if (thinking) content.push({ type: 'thinking', thinking });
    content.push({ type: 'text', text });
    finishRun(rec, {
      message: {
        role: 'assistant',
        provider: 'claude',
        model: actualModel,
        content,
        stopReason: 'stop',
        ...(usage ? { usage } : {}),
        timestamp: Date.now(),
      },
    });
  });

  try {
    const content = [
      ...images.map(img => ({
        type: 'image',
        source: { type: 'base64', media_type: img.mimeType, data: img.data },
      })),
      { type: 'text', text: userText },
    ];
    child.stdin.write(JSON.stringify({
      type: 'user',
      message: { role: 'user', content },
    }) + '\n');
    child.stdin.end();
  } catch (e) {
    finishRun(rec, { error: e.message });
  }
  return { id: rec.id, pid: child.pid || null };
}

// ---- Codex (`codex exec --ephemeral --json`) single-turn ---------------------

function startCodex(spec) {
  const images = normalizeImages(spec.images);
  const baseEnv = spec.env || process.env;
  const bin = spec.bin || findCodex(baseEnv);
  if (!bin) throw Object.assign(new Error('Codex CLI (`codex`) is not installed on this computer.'), { code: 'CODEX_MISSING', status: 503 });

  const account = spec.account && spec.account !== 'default' ? String(spec.account) : 'default';
  const extraEnv = {};
  if (account !== 'default') {
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(account)) throw Object.assign(new Error('Bad Codex account name.'), { status: 400 });
    const dir = path.join(home(baseEnv), '.codex-accounts', account);
    if (!fs.existsSync(dir)) throw Object.assign(new Error('No Codex sign-in named ' + account + '.'), { status: 404 });
    extraEnv.CODEX_HOME = dir;
  }

  const { root, cwd } = makeTempWorkRoot('ch-st-codex-', baseEnv);
  const rec = createRunRecord('codex', spec.model || 'codex', root);
  const imageFiles = stageImages(root, images);

  const systemText = String(spec.system || '').trim();
  const sysWithNoTools = systemText
    ? systemText + '\n\nDo not call any tools or run commands; reply directly with the requested text.'
    : 'Single-turn text-only call: do not call any tools or run commands; reply directly with the requested text.';
  const effort = mapThinkingToEffort('codex', spec.thinking);

  const args = [
    'exec',
    '--ephemeral',
    '--skip-git-repo-check',
    '--sandbox', 'read-only',
    '--json',
    '-C', cwd,
    '-c', 'mcp_servers={}',
  ];
  for (const imgPath of imageFiles) args.push('--image', imgPath);
  if (spec.model) args.push('-m', String(spec.model));
  if (effort) args.push('-c', `model_reasoning_effort=${JSON.stringify(effort)}`);

  let userText = String(spec.input || '');
  if (sysWithNoTools.length <= 32000) {
    args.push('-c', `developer_instructions=${JSON.stringify(sysWithNoTools)}`);
  } else {
    userText = foldPrompt(sysWithNoTools, userText);
  }
  args.push('-');

  const child = spawn(bin, args, {
    cwd,
    env: cleanEnv(baseEnv, extraEnv),
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    windowsHide: true,
  });
  rec.child = child;

  let buf = '';
  let text = '';
  let thinking = '';
  let usage = null;
  let resultError = null;
  const itemTextSent = new Map();

  const processLine = line => {
    let d;
    try { d = JSON.parse(line); } catch { return; }
    if (!d || typeof d !== 'object') return;
    if ((d.type === 'item.updated' || d.type === 'item.completed') && d.item) {
      const it = d.item;
      const itemId = String(it.id || 'msg');
      if (it.type === 'agent_message' && typeof it.text === 'string') {
        const prev = itemTextSent.get(itemId) || '';
        const delta = it.text.startsWith(prev) ? it.text.slice(prev.length) : (d.type === 'item.completed' ? it.text : '');
        if (delta) {
          itemTextSent.set(itemId, it.text);
          text += delta;
          rec.events.push({ type: 'text_delta', delta });
        }
      } else if (it.type === 'reasoning' && typeof it.text === 'string') {
        const prev = itemTextSent.get('r:' + itemId) || '';
        const delta = it.text.startsWith(prev) ? it.text.slice(prev.length) : '';
        if (delta) {
          itemTextSent.set('r:' + itemId, it.text);
          thinking += delta;
          rec.events.push({ type: 'thinking_delta', delta });
        }
      }
    } else if (d.type === 'turn.completed' && d.usage) {
      const input = Number(d.usage.input_tokens) || 0;
      const cacheRead = Number(d.usage.cached_input_tokens) || 0;
      const output = Number(d.usage.output_tokens) || 0;
      usage = { input, output, cacheRead, totalTokens: input + cacheRead + output };
    } else if (d.type === 'turn.failed' || d.type === 'error') {
      resultError = String((d.error && d.error.message) || d.message || 'Codex call failed');
    }
  };

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/, '');
      buf = buf.slice(nl + 1);
      if (line.trim()) processLine(line);
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { rec.stderr = (rec.stderr + chunk).slice(-STDERR_KEEP); });
  child.on('error', err => finishRun(rec, { error: err.message }));
  child.on('close', code => {
    if (buf.trim()) { processLine(buf.trim()); buf = ''; }
    if (rec.aborted) {
      return finishRun(rec, {
        message: { role: 'assistant', provider: 'codex', model: rec.model, content: [], stopReason: 'aborted', timestamp: Date.now() },
      });
    }
    if (resultError) return finishRun(rec, { error: resultError });
    if (code !== 0 && !text) return finishRun(rec, { error: rec.stderr.trim() || `codex exited with code ${code}` });
    if (!text) return finishRun(rec, { error: rec.stderr.trim() || 'codex gave no answer' });
    const content = [];
    if (thinking) content.push({ type: 'thinking', thinking });
    content.push({ type: 'text', text });
    finishRun(rec, {
      message: {
        role: 'assistant',
        provider: 'codex',
        model: rec.model,
        content,
        stopReason: 'stop',
        ...(usage ? { usage } : {}),
        timestamp: Date.now(),
      },
    });
  });

  try {
    child.stdin.end(userText);
  } catch (e) {
    finishRun(rec, { error: e.message });
  }
  return { id: rec.id, pid: child.pid || null };
}

// ---- Pi (`pi -p --mode json`) single-turn (supports inline @image files) ----

function startPi(spec) {
  const images = normalizeImages(spec.images);
  const baseEnv = spec.env || process.env;
  const runtimeLib = require('../runtime.js');

  const { root, cwd } = makeTempWorkRoot('ch-st-pi-', baseEnv);
  const rec = createRunRecord('pi', spec.model || 'pi', root);
  const imageFiles = stageImages(root, images);

  const sysFile = path.join(root, 'system.md');
  const systemText = String(spec.system || '').trim();
  const sysWithNoTools = systemText
    ? systemText + '\n\nDo not call any tools; reply directly with the requested text.'
    : 'Single-turn tool-less call: reply directly with the requested text.';
  fs.writeFileSync(sysFile, sysWithNoTools, { mode: 0o600 });

  const piArgs = [
    '-p',
    '--no-session',
    '--no-tools',
    '--no-extensions',
    '--no-skills',
    '--no-prompt-templates',
    '--no-themes',
    '--no-context-files',
    '--no-mcp',
    '--mode', 'json',
    '--system-prompt', sysFile,
  ];
  if (spec.provider) piArgs.push('--provider', String(spec.provider));
  if (spec.model) piArgs.push('--model', String(spec.model));
  const thinking = String(spec.thinking || '').trim().toLowerCase();
  if (thinking && ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(thinking)) {
    piArgs.push('--thinking', thinking);
  }
  for (const imgPath of imageFiles) piArgs.push('@' + imgPath);

  let cmd;
  if (spec.bin) {
    cmd = { file: spec.bin, args: piArgs };
  } else {
    cmd = runtimeLib.piCommand(piArgs, { env: baseEnv });
  }

  const child = spawn(cmd.file, cmd.args, {
    cwd,
    env: cleanEnv(baseEnv),
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    windowsHide: true,
  });
  rec.child = child;

  let buf = '';
  let text = '';
  let thinkingText = '';
  let finalMsg = null;

  const processLine = line => {
    let d;
    try { d = JSON.parse(line); } catch { return; }
    if (!d || typeof d !== 'object') return;
    if (d.type === 'message_update' && d.assistantMessageEvent) {
      const u = d.assistantMessageEvent;
      if (u.type === 'text_delta' && u.delta) {
        text += u.delta;
        rec.events.push({ type: 'text_delta', delta: String(u.delta) });
      } else if (u.type === 'thinking_delta' && u.delta) {
        thinkingText += u.delta;
        rec.events.push({ type: 'thinking_delta', delta: String(u.delta) });
      }
    } else if (d.type === 'message_end' && d.message && d.message.role === 'assistant') {
      finalMsg = d.message;
    } else if (d.type === 'agent_end' && Array.isArray(d.messages)) {
      for (let i = d.messages.length - 1; i >= 0; i--) {
        if (d.messages[i] && d.messages[i].role === 'assistant') { finalMsg = d.messages[i]; break; }
      }
    }
  };

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/, '');
      buf = buf.slice(nl + 1);
      if (line.trim()) processLine(line);
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', chunk => { rec.stderr = (rec.stderr + chunk).slice(-STDERR_KEEP); });
  child.on('error', err => finishRun(rec, { error: err.message }));
  child.on('close', code => {
    if (buf.trim()) { processLine(buf.trim()); buf = ''; }
    if (rec.aborted) {
      return finishRun(rec, {
        message: { role: 'assistant', provider: spec.provider || 'pi', model: rec.model, content: [], stopReason: 'aborted', timestamp: Date.now() },
      });
    }
    if (finalMsg) {
      if (finalMsg.stopReason === 'error') {
        return finishRun(rec, { error: String(finalMsg.errorMessage || rec.stderr.trim() || 'pi call failed') });
      }
      return finishRun(rec, { message: finalMsg });
    }
    if (code !== 0 && !text) return finishRun(rec, { error: rec.stderr.trim() || `pi exited with code ${code}` });
    if (!text) return finishRun(rec, { error: rec.stderr.trim() || 'pi gave no answer' });
    const content = [];
    if (thinkingText) content.push({ type: 'thinking', thinking: thinkingText });
    content.push({ type: 'text', text });
    finishRun(rec, {
      message: {
        role: 'assistant',
        provider: spec.provider || 'pi',
        model: rec.model,
        content,
        stopReason: 'stop',
        timestamp: Date.now(),
      },
    });
  });

  try {
    child.stdin.end(String(spec.input || ''));
  } catch (e) {
    finishRun(rec, { error: e.message });
  }
  return { id: rec.id, pid: child.pid || null };
}

// ---- Public pull-streaming entry points --------------------------------------

async function start(spec = {}) {
  sweep();
  const harness = String(spec.harness || '').trim().toLowerCase();
  if (harness === 'pi') return startPi(spec);
  if (harness === 'agy') return startAgy(spec);
  if (harness === 'claude') return startClaude(spec);
  if (harness === 'codex') return startCodex(spec);
  throw Object.assign(new Error('Unsupported single-turn harness: ' + harness), { status: 400 });
}

function read(id, from = 0) {
  const rec = runs.get(String(id || ''));
  if (!rec) return { missing: true, events: [], next: from, done: true, message: null, error: 'run not found' };
  const startIdx = Math.max(0, Number(from) || 0);
  const events = rec.events.slice(startIdx);
  return {
    events,
    next: rec.events.length,
    done: rec.done,
    message: rec.done ? rec.message : null,
    error: rec.done ? rec.error : null,
  };
}

function stop(id) {
  const rec = runs.get(String(id || ''));
  if (!rec) return false;
  rec.aborted = true;
  if (!rec.done && rec.child) {
    killTree(rec.child, 'SIGINT');
    const t1 = setTimeout(() => { if (!rec.done) killTree(rec.child, 'SIGTERM'); }, 800);
    const t2 = setTimeout(() => { if (!rec.done) killTree(rec.child, 'SIGKILL'); }, 2500);
    t1.unref();
    t2.unref();
  }
  return true;
}

module.exports = {
  start,
  read,
  stop,
  mapThinkingToEffort,
  nearestEffort,
  resolveAgyTarget,
};
