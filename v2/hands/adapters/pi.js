'use strict';
// Pi Translator Plug (`pi --mode rpc`).
//
// Discovers all models configured in the person's Pi (Anthropic, OpenAI,
// Google, local llama.cpp, etc.) via `pi --list-models`, runs turns over
// Pi's structured JSONL RPC protocol, preserves native session continuity,
// supports images, reasoning effort, interactive extension dialogs, and
// real kernel read-only sandboxing in `Just look` mode.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const {
  makeAdapterDescriptor,
  capabilitySupported,
  capabilityUnsupported,
  mapEffortToNative,
} = require('../../protocol/schema.js');
const { buildPiImportLines } = require('../../protocol/handoff.js');
const { findBin, findBwrap, wrapCommand, cleanChildEnv, homeDir } = require('../sandbox.js');
const { summarizeArgs, resolveRealAndAlt, chatteringPiExtensionArgs } = require('./base.js');

const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const MODEL_CACHE_MS = 5 * 60 * 1000;
let cachedCatalog = null;

function resolvePiCommand(env = process.env) {
  const override = env.CHATTERING_PI || process.env.CHATTERING_PI;
  if (override && fs.existsSync(override)) return { file: override, prefixArgs: [] };
  const bin = findBin('pi', env, [
    path.join(homeDir(env), '.nix-profile', 'bin', 'pi'),
    '/run/current-system/sw/bin/pi',
    '/usr/local/bin/pi',
  ]);
  if (bin) return { file: bin, prefixArgs: [] };
  const pkgDir = env.CHATTERING_PI_PACKAGE_DIR;
  if (pkgDir) {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
      const relBin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin && pkg.bin.pi;
      if (relBin) {
        const cli = path.resolve(pkgDir, relBin);
        if (fs.existsSync(cli)) return { file: process.execPath, prefixArgs: [cli] };
      }
    } catch {}
  }
  return null;
}

function parsePiListModels(stdout) {
  const models = [];
  const seen = new Set();
  for (const rawLine of String(stdout || '').split('\n')) {
    const line = rawLine.trim();
    if (!line || /^provider\s+model\b/i.test(line) || /^[-=]+/.test(line)) continue;
    // Columns: provider  model  context  max-out  thinking  images
    const parts = line.split(/\s{2,}|\t+/).map(s => s.trim()).filter(Boolean);
    if (parts.length < 2) continue;
    const provider = parts[0];
    const modelId = parts[1];
    if (!provider || !modelId || provider.includes('(')) continue;
    const fullId = `${provider}/${modelId}`;
    if (seen.has(fullId)) continue;
    seen.add(fullId);
    const thinkingCol = parts[4] || '';
    const imagesCol = parts[5] || '';
    const supportsThinking = !/^(no|false|-)$/i.test(thinkingCol);
    const supportsImages = /^(yes|true|✓|vision)/i.test(imagesCol);
    models.push({
      id: fullId,
      provider,
      modelId,
      label: `${modelId}`,
      group: provider,
      efforts: supportsThinking ? ['low', 'medium', 'high', 'xhigh', 'max'] : [],
      supportsImages,
    });
  }
  return models;
}

function execPi(bin, args, env, timeout = 12000) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { env: cleanChildEnv(env), timeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) return reject(new Error(String(stderr || stdout || err.message).trim()));
      resolve(String(stdout || ''));
    });
  });
}

async function discover({ env = process.env, refresh = false } = {}) {
  const cmd = resolvePiCommand(env);
  if (!cmd) {
    return [makeAdapterDescriptor({
      id: 'pi',
      name: 'Pi',
      maker: 'Multi-provider',
      available: false,
      unavailableReason: 'Pi CLI (`pi`) is not installed on this machine.',
    })];
  }

  const now = Date.now();
  if (!cachedCatalog || refresh || now - cachedCatalog.at > MODEL_CACHE_MS) {
    try {
      const [verOut, listOut] = await Promise.all([
        execPi(cmd.file, [...cmd.prefixArgs, '--version'], env, 8000).catch(() => ''),
        execPi(cmd.file, [...cmd.prefixArgs, '--list-models'], env, 15000).catch(() => ''),
      ]);
      const version = String(verOut).trim().split('\n')[0] || null;
      const models = parsePiListModels(listOut);
      cachedCatalog = { at: now, version, models, error: null };
    } catch (e) {
      cachedCatalog = { at: now, version: null, models: [], error: e.message };
    }
  }

  const hasBwrap = !!findBwrap(env);
  return [makeAdapterDescriptor({
    id: 'pi',
    name: 'Pi',
    maker: 'All configured providers',
    available: cachedCatalog.models.length > 0 || !cachedCatalog.error,
    unavailableReason: cachedCatalog.error || (cachedCatalog.models.length ? null : 'No models configured in Pi.'),
    version: cachedCatalog.version,
    models: cachedCatalog.models,
    defaultModelId: cachedCatalog.models[0] ? cachedCatalog.models[0].id : null,
    capabilities: {
      streaming: capabilitySupported('pi-rpc'),
      images: capabilitySupported('pi-rpc'),
      thinking: capabilitySupported('pi-rpc'),
      look: hasBwrap ? capabilitySupported('bwrap+tools') : capabilitySupported('read-only-tools'),
      ask: capabilityUnsupported('Pi executes its built-in tools directly without per-command approval prompts. Use Just look or Full access.'),
      full: capabilitySupported('pi-rpc'),
      nativeContinue: capabilitySupported('pi-jsonl'),
      nativeFork: capabilitySupported('pi-jsonl'),
    },
  })];
}

function sessionsStoreDir(env = process.env) {
  const base = env.CHATTERING_V2_DATA_DIR || path.join(homeDir(env), '.local', 'share', 'chattering-v2');
  const dir = path.join(base, 'pi-sessions');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function runTurn(req, emit) {
  const env = req.env || process.env;
  const cmd = resolvePiCommand(env);
  if (!cmd) {
    return {
      abort: () => {},
      respondApproval: () => false,
      done: Promise.reject(new Error('Pi CLI (`pi`) is not installed.')),
    };
  }

  const cwd = req.cwd && fs.existsSync(req.cwd) ? req.cwd : homeDir(env);
  let storeDir = null;
  if (req.piSessionDir && path.isAbsolute(req.piSessionDir)) {
    try {
      fs.mkdirSync(req.piSessionDir, { recursive: true });
      storeDir = req.piSessionDir;
    } catch {}
  }
  if (!storeDir) storeDir = sessionsStoreDir(env);
  let sessionPath = req.nativeSessionPath || null;
  let sessionId = req.nativeSessionId || crypto.randomUUID();

  // If no existing native session, create one in the person's real Pi session folder
  // (using standard Pi naming so CLI `pi --resume` and v1 tooling recognize it too).
  if (!sessionPath || !fs.existsSync(sessionPath)) {
    const tsPrefix = new Date().toISOString().replace(/[:.]/g, '-');
    sessionPath = req.piSessionDir
      ? path.join(storeDir, `${tsPrefix}_${sessionId}.jsonl`)
      : path.join(storeDir, `${sessionId}.jsonl`);
    if (Array.isArray(req.handoffTurns) && req.handoffTurns.length > 0) {
      const lines = buildPiImportLines({ sessionId, cwd, turns: req.handoffTurns, targetAgentName: 'Pi' });
      const opts = req.piSessionDir ? undefined : { mode: 0o600 };
      fs.writeFileSync(sessionPath, lines.map(l => JSON.stringify(l)).join('\n') + '\n', opts);
    }
  }

  const resolvedPath = resolveRealAndAlt(sessionPath);
  const canonicalSessionPath = resolvedPath.sessionPath || sessionPath;
  const altPaths = resolvedPath.altPaths;

  const args = [...cmd.prefixArgs, '--mode', 'rpc', '--session', canonicalSessionPath, ...chatteringPiExtensionArgs(env)];
  if (req.modelId) {
    const slash = req.modelId.indexOf('/');
    if (slash > 0) {
      args.push('--provider', req.modelId.slice(0, slash), '--model', req.modelId.slice(slash + 1));
    } else {
      args.push('--model', req.modelId);
    }
  }
  const nativeEffort = mapEffortToNative(req.effort, THINKING_LEVELS);
  if (nativeEffort) args.push('--thinking', nativeEffort);
  if (req.accessMode === 'look') {
    args.push('--tools', 'read,grep,find,ls');
  }

  let launch = { file: cmd.file, args };
  if (req.accessMode === 'look' && findBwrap(env)) {
    launch = wrapCommand(cmd.file, args, {
      agentId: 'pi',
      cwd,
      access: 'look',
      extraWritable: [storeDir, path.dirname(canonicalSessionPath)],
      env,
    });
  }

  let child = null;
  let aborted = false;
  const pendingDialogs = new Map(); // nativeRequestId -> { id, method }

  const done = new Promise((resolve, reject) => {
    try {
      child = spawn(launch.file, launch.args, {
        cwd,
        env: cleanChildEnv(env, {
          CHATTERING_SESSION: req.chatteringKey || canonicalSessionPath,
        }),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (e) {
      return reject(e);
    }

    emit({ kind: 'native_session', sessionId, sessionPath: canonicalSessionPath, altPaths });

    let buf = '';
    let stderr = '';
    let settled = false;
    let finalText = '';
    let usage = null;
    let sawAssistantError = null;
    const openTools = new Map();

    const writeRpc = obj => {
      if (!child || child.killed || !child.stdin.writable) return false;
      try { child.stdin.write(JSON.stringify(obj) + '\n'); return true; } catch { return false; }
    };

    const finish = (outcome, err) => {
      if (settled) return;
      settled = true;
      try { if (child && !child.killed) child.kill('SIGTERM'); } catch {}
      if (err) reject(err);
      else resolve(outcome);
    };

    child.stderr.on('data', d => { stderr = (stderr + d.toString('utf8')).slice(-4000); });
    child.on('error', err => finish(null, err));
    child.on('exit', code => {
      if (!settled) {
        if (aborted) finish({ status: 'cancelled', nativeSessionId: sessionId, nativeSessionPath: sessionPath, text: finalText, usage });
        else if (code === 0) finish({ status: 'completed', nativeSessionId: sessionId, nativeSessionPath: sessionPath, text: finalText, usage });
        else finish(null, new Error(`Pi exited (code ${code})${stderr ? ': ' + stderr.trim().split('\n').pop() : ''}`));
      }
    });

    const handleRecord = rec => {
      if (!rec || typeof rec !== 'object') return;
      if (rec.type === 'response') {
        if (rec.success === false && rec.command === 'prompt') {
          finish(null, new Error(rec.error || 'Pi refused the prompt.'));
        }
        return;
      }
      if (rec.type === 'message_update' && rec.assistantMessageEvent) {
        const ae = rec.assistantMessageEvent;
        if (ae.type === 'text_delta' && ae.delta) {
          finalText += ae.delta;
          emit({ kind: 'text_delta', delta: ae.delta });
        } else if (ae.type === 'thinking_delta' && ae.delta) {
          emit({ kind: 'thinking_delta', delta: ae.delta });
        }
        return;
      }
      if (rec.type === 'message_end' && rec.message && rec.message.role === 'assistant') {
        if (rec.message.usage) {
          usage = rec.message.usage;
          emit({ kind: 'usage', usage });
        }
        if (rec.message.stopReason === 'error' && rec.message.errorMessage) {
          sawAssistantError = rec.message.errorMessage;
        }
        return;
      }
      if (rec.type === 'tool_execution_start') {
        const callId = rec.toolCallId || crypto.randomUUID();
        openTools.set(callId, rec.toolName || 'tool');
        emit({
          kind: 'tool_start',
          callId,
          name: rec.toolName || 'tool',
          args: rec.args || {},
          summary: summarizeArgs(rec.toolName, rec.args),
        });
        return;
      }
      if (rec.type === 'tool_execution_update') {
        const txt = extractToolText(rec.partialResult);
        if (txt) emit({ kind: 'tool_update', callId: rec.toolCallId, output: txt });
        return;
      }
      if (rec.type === 'tool_execution_end') {
        const callId = rec.toolCallId;
        const name = rec.toolName || openTools.get(callId) || 'tool';
        openTools.delete(callId);
        emit({
          kind: 'tool_end',
          callId,
          name,
          output: extractToolText(rec.result),
          isError: !!rec.isError,
        });
        return;
      }
      if (rec.type === 'extension_ui_request') {
        const reqId = String(rec.id || crypto.randomUUID());
        pendingDialogs.set(reqId, rec);
        const choices = Array.isArray(rec.options)
          ? rec.options.map((o, i) => ({
              id: typeof o === 'string' ? o : String(o.value ?? o.label ?? i),
              label: typeof o === 'string' ? o : String(o.label ?? o.value ?? `Option ${i + 1}`),
              effect: 'other',
              scope: 'once',
            }))
          : [
              { id: 'confirm', label: 'Confirm', effect: 'allow', scope: 'once' },
              { id: 'cancel', label: 'Cancel', effect: 'deny', scope: 'once' },
            ];
        emit({
          kind: 'approval_request',
          nativeRequestId: reqId,
          approvalKind: rec.method === 'confirm' ? 'permission' : 'question',
          subject: rec.title || rec.message || 'Pi needs your input',
          detail: { message: rec.message || '', method: rec.method },
          choices,
        });
        return;
      }
      if (rec.type === 'agent_settled' || rec.type === 'agent_end') {
        if (sawAssistantError) {
          finish(null, new Error(sawAssistantError));
        } else {
          finish({
            status: aborted ? 'cancelled' : 'completed',
            nativeSessionId: sessionId,
            nativeSessionPath: canonicalSessionPath,
            altPaths,
            text: finalText.trimEnd(),
            usage,
          });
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
        if (!line.trim()) continue;
        try { handleRecord(JSON.parse(line)); } catch {}
      }
    });

    // Send the user prompt immediately over RPC stdin.
    const rpcPrompt = {
      type: 'prompt',
      id: 'p-' + crypto.randomBytes(4).toString('hex'),
      message: String(req.promptText || ''),
    };
    if (Array.isArray(req.images) && req.images.length) {
      rpcPrompt.images = req.images.map(img => ({
        type: 'image',
        data: img.data,
        mimeType: img.mimeType || 'image/png',
      }));
    }
    writeRpc(rpcPrompt);
  });

  return {
    abort() {
      aborted = true;
      if (child && !child.killed) {
        try { child.stdin.write(JSON.stringify({ type: 'abort', id: 'abort' }) + '\n'); } catch {}
        setTimeout(() => { try { if (child && !child.killed) child.kill('SIGTERM'); } catch {} }, 600).unref();
      }
    },
    respondApproval(nativeRequestId, choiceId, extra = {}) {
      const dialog = pendingDialogs.get(nativeRequestId);
      if (!dialog || !child || child.killed) return false;
      pendingDialogs.delete(nativeRequestId);
      const resp = { type: 'extension_ui_response', id: dialog.id };
      if (choiceId === 'cancel' || extra.cancelled) resp.cancelled = true;
      else if (dialog.method === 'confirm') resp.confirmed = choiceId === 'confirm';
      else resp.value = extra.value !== undefined ? extra.value : choiceId;
      try { child.stdin.write(JSON.stringify(resp) + '\n'); return true; } catch { return false; }
    },
    done,
  };
}

function extractToolText(res) {
  if (!res) return '';
  if (typeof res === 'string') return res;
  if (Array.isArray(res.content)) {
    return res.content.map(c => (c && c.type === 'text' ? c.text : '')).filter(Boolean).join('\n');
  }
  return '';
}

module.exports = {
  id: 'pi',
  discover,
  runTurn,
  parsePiListModels,
};
