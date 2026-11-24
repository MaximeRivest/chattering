'use strict';
// Muse Code Translator Plug (`muse exec --json`).
//
// Discovers models from Muse's local model catalog JSON, streams JSONL events
// (`run.output.delta`, `task.lifecycle.*`, `run.terminal.*`), supports images,
// reasoning effort, kernel read-only `Just look` mode, and honest capability
// reporting for `Ask me first`.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const {
  makeAdapterDescriptor,
  capabilitySupported,
  capabilityUnsupported,
  mapEffortToNative,
} = require('../../protocol/schema.js');
const { renderPromptWithHistory } = require('../../protocol/handoff.js');
const { findBin, findBwrap, wrapCommand, cleanChildEnv, homeDir } = require('../sandbox.js');
const { stageImages, resolveRealAndAlt } = require('./base.js');
const museTranscript = require('./muse-transcript.js');

function findMuseSessionFile(env, sessionId) {
  if (!sessionId) return null;
  const root = museTranscript.museSessionsDir(env, homeDir(env));
  const stack = [root];
  let guard = 0;
  while (stack.length && guard < 400) {
    const dir = stack.pop();
    guard++;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (e.name === 'subagent') continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name === sessionId) {
          const cand = path.join(full, 'session.jsonl');
          if (fs.existsSync(cand)) return cand;
        }
        stack.push(full);
      }
    }
  }
  return null;
}

const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
let cachedCatalog = null;

function findMuse(env = process.env) {
  const override = env.CHATTERING_MUSE || process.env.CHATTERING_MUSE;
  if (override && fs.existsSync(override)) return override;
  return findBin('muse', env, [
    '/run/current-system/sw/bin/muse',
    path.join(homeDir(env), '.local', 'bin', 'muse'),
    '/usr/local/bin/muse',
  ]);
}

function readMuseCatalog(env = process.env) {
  const h = homeDir(env);
  const dirs = [
    path.join(env.XDG_CACHE_HOME || path.join(h, '.cache'), 'muse', 'model-catalog'),
    path.join(env.XDG_DATA_HOME || path.join(h, '.local', 'share'), 'muse', 'model-catalog'),
    path.join(env.XDG_CONFIG_HOME || path.join(h, '.config'), 'muse', 'model-catalog'),
  ];
  for (const dir of dirs) {
    try {
      const files = fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort().reverse();
      for (const f of files) {
        const data = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
        const rows = Array.isArray(data && data.rows) ? data.rows : [];
        const shown = rows.filter(r => r && typeof r.model_id === 'string' && r.visibility !== 'hidden');
        if (shown.length) {
          shown.sort((a, b) => (b.is_default === true) - (a.is_default === true) || (Number(a.display_order) || 0) - (Number(b.display_order) || 0));
          return shown.map(r => ({
            id: r.model_id,
            label: String(r.display_label || r.model_id),
            group: 'Muse Code',
            efforts: Array.isArray(r.reasoning_effort_variants) && r.reasoning_effort_variants.length
              ? r.reasoning_effort_variants.map(v => v && (v.tier || v.effort)).filter(Boolean)
              : ['low', 'medium', 'high', 'xhigh'],
            supportsImages: true,
          }));
        }
      }
    } catch {}
  }
  return [];
}

async function discover({ env = process.env, refresh = false } = {}) {
  const bin = findMuse(env);
  if (!bin) {
    return [makeAdapterDescriptor({
      id: 'muse',
      name: 'Muse Code',
      maker: 'Meta',
      available: false,
      unavailableReason: 'Muse Code CLI (`muse`) is not installed on this machine.',
    })];
  }

  if (!cachedCatalog || refresh || Date.now() - cachedCatalog.at > 5 * 60 * 1000) {
    const version = await new Promise(res => execFile(bin, ['--version'], { env: cleanChildEnv(env), timeout: 6000 }, (e, so) => res(e ? null : String(so || '').trim().split('\n')[0]))).catch(() => null);
    let models = readMuseCatalog(env);
    if (!models.length) {
      models = [{ id: 'default', label: 'Muse Default', group: 'Muse Code', efforts: ['low', 'medium', 'high', 'xhigh'], supportsImages: true }];
    }
    cachedCatalog = { at: Date.now(), version, models };
  }

  const hasBwrap = !!findBwrap(env);
  return [makeAdapterDescriptor({
    id: 'muse',
    name: 'Muse Code',
    maker: 'Meta',
    available: true,
    version: cachedCatalog.version,
    models: cachedCatalog.models,
    defaultModelId: cachedCatalog.models[0].id,
    capabilities: {
      streaming: capabilitySupported('muse-exec-json'),
      images: capabilitySupported('muse-exec-image'),
      thinking: capabilityUnsupported('Muse exec JSON does not stream intermediate thinking tokens.'),
      look: hasBwrap ? capabilitySupported('bwrap-ro') : capabilityUnsupported('Just look mode needs Linux bubblewrap (bwrap).'),
      ask: capabilityUnsupported('Interactive approval cards for Muse Code are not wired yet. Use Just look, Full access, or the raw terminal fallback.'),
      full: capabilitySupported('muse-exec-yolo'),
      nativeContinue: capabilityUnsupported('Each Muse exec turn carries forward Chattering Master Notebook history automatically.'),
      nativeFork: capabilityUnsupported('Branching uses Chattering Master Notebook history.'),
    },
  })];
}

function runTurn(req, emit) {
  const env = req.env || process.env;
  const bin = findMuse(env);
  if (!bin) {
    return {
      abort: () => {},
      respondApproval: () => false,
      done: Promise.reject(new Error('Muse Code CLI (`muse`) is not installed.')),
    };
  }
  if (req.accessMode === 'ask') {
    return {
      abort: () => {},
      respondApproval: () => false,
      done: Promise.reject(Object.assign(
        new Error('Muse Code interactive approval cards are not wired yet. Use Just look, Full access, or the raw terminal fallback.'),
        { status: 409, code: 'CAPABILITY_UNSUPPORTED' }
      )),
    };
  }

  const cwd = req.cwd && fs.existsSync(req.cwd) ? req.cwd : homeDir(env);
  const staged = stageImages(req.images, 'chattering-v2-muse');
  const promptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-v2-muse-p-'));
  const promptFile = path.join(promptDir, 'prompt.txt');
  const fullPrompt = Array.isArray(req.handoffTurns) && req.handoffTurns.length > 0
    ? renderPromptWithHistory(req.handoffTurns, req.promptText, 'Muse Code')
    : String(req.promptText || '');
  fs.writeFileSync(promptFile, fullPrompt, { mode: 0o600 });

  const args = ['exec', '--json', '--yolo'];
  if (req.modelId && req.modelId !== 'default') args.push('--model', req.modelId);
  const nativeEffort = mapEffortToNative(req.effort, EFFORTS);
  if (nativeEffort) args.push('--reasoning-effort', nativeEffort);
  for (const imgPath of staged.paths) args.push('--image', imgPath);
  args.push('--prompt-file', promptFile);

  const launch = wrapCommand(bin, args, {
    agentId: 'muse',
    cwd,
    access: req.accessMode === 'look' ? 'look' : 'full',
    extraReadable: [promptDir, staged.dir].filter(Boolean),
    env,
  });

  let child = null;
  let aborted = false;

  const done = new Promise((resolve, reject) => {
    try {
      child = spawn(launch.file, launch.args, {
        cwd,
        env: cleanChildEnv(env),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      staged.cleanup();
      try { fs.rmSync(promptDir, { recursive: true, force: true }); } catch {}
      return reject(e);
    }

    let buf = '';
    let stderr = '';
    let settled = false;
    let finalText = '';
    let terminalError = null;
    let sessionId = null;

    const cleanup = () => {
      staged.cleanup();
      try { fs.rmSync(promptDir, { recursive: true, force: true }); } catch {}
    };

    const finish = (outcome, err) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(outcome);
    };

    child.stderr.on('data', d => { stderr = (stderr + d.toString('utf8')).slice(-4000); });
    child.on('error', err => finish(null, err));

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, '');
        buf = buf.slice(nl + 1);
        if (!line.trim().startsWith('{')) continue;
        let rec;
        try { rec = JSON.parse(line); } catch { continue; }
        const kind = rec.type || rec.event || rec.payload_type || '';
        const p = rec.payload || rec;
        if (rec.session_id && !sessionId) {
          sessionId = rec.session_id;
          const rp = resolveRealAndAlt(findMuseSessionFile(env, sessionId));
          emit({ kind: 'native_session', sessionId, sessionPath: rp.sessionPath, altPaths: rp.altPaths });
        }
        if (kind === 'run.output.delta' || kind === 'output.delta') {
          const delta = p.delta || p.text || '';
          if (delta) {
            finalText += delta;
            emit({ kind: 'text_delta', delta });
          }
        } else if (kind === 'task.lifecycle.started' || kind === 'tool.started') {
          const cid = String(p.task_id || p.call_id || crypto.randomUUID());
          emit({ kind: 'tool_start', callId: cid, name: p.tool_name || p.name || 'task', args: p.args || {}, summary: String(p.summary || p.title || '').slice(0, 160) });
        } else if (kind === 'task.lifecycle.completed' || kind === 'task.lifecycle.failed' || kind === 'tool.completed') {
          const cid = String(p.task_id || p.call_id || '');
          if (cid) emit({ kind: 'tool_end', callId: cid, name: p.tool_name || p.name || 'task', output: String(p.output || p.summary || ''), isError: kind.endsWith('failed') || !!p.is_error });
        } else if (kind === 'run.terminal.failed' || kind === 'run.failed') {
          terminalError = String(p.error || p.message || 'Muse Code failed');
        }
      }
    });

    child.on('exit', code => {
      const rp = resolveRealAndAlt(findMuseSessionFile(env, sessionId));
      if (aborted) return finish({ status: 'cancelled', nativeSessionId: sessionId, nativeSessionPath: rp.sessionPath, altPaths: rp.altPaths, text: finalText.trimEnd() });
      if (terminalError) return finish(null, new Error(terminalError));
      if (code !== 0) return finish(null, new Error(`Muse Code exited (code ${code})${stderr ? ': ' + stderr.trim().split('\n').pop() : ''}`));
      finish({ status: 'completed', nativeSessionId: sessionId, nativeSessionPath: rp.sessionPath, altPaths: rp.altPaths, text: finalText.trimEnd() });
    });
  });

  return {
    abort() {
      aborted = true;
      if (child && !child.killed) {
        try { child.kill('SIGINT'); } catch {}
        setTimeout(() => { try { if (child && !child.killed) child.kill('SIGTERM'); } catch {} }, 800).unref();
      }
    },
    respondApproval: () => false,
    done,
  };
}

module.exports = {
  id: 'muse',
  discover,
  runTurn,
};
