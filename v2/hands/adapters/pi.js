'use strict';
// Pi Translator Plug (`pi --mode rpc`).
//
// Full parity support in Chattering v2:
//   - Discovers all models configured in the person's Pi (Anthropic, OpenAI,
//     Google, local llama.cpp, etc.) via `pi --list-models`
//   - Runs turns over Pi's structured JSONL RPC protocol with live streaming,
//     thinking, partial tool output, and extension UI dialogs
//   - Clickable `Ask me first` permission cards via `extensions/ask-mode.ts`
//   - Turn-exact native JSONL branching (`forkPiSessionFile` by line count or entryId)
//   - Inline `delegate` subagent events + kernel `bwrap` read-only `Just look` mode

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const {
  makeAdapterDescriptor,
  capabilitySupported,
  mapEffortToNative,
} = require('../../protocol/schema.js');
const { buildPiImportLines } = require('../../protocol/handoff.js');
const { findBin, findBwrap, wrapCommand, cleanChildEnv, homeDir } = require('../sandbox.js');
const {
  summarizeArgs,
  resolveRealAndAlt,
  chatteringPiExtensionArgs,
  chatteringAskPiExtensionPath,
} = require('./base.js');

const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const PI_DIALOG_METHODS = new Set(['select', 'confirm', 'input', 'editor']);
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

function parseContextTokens(str) {
  const m = /^(\d+(?:\.\d+)?)\s*([kKmM])?$/.exec(String(str || '').trim());
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  const unit = (m[2] || '').toLowerCase();
  if (unit === 'm') return Math.round(n * 1_000_000);
  if (unit === 'k') return Math.round(n * 1000);
  return Math.round(n);
}

function parsePiListModels(stdout) {
  const models = [];
  const seen = new Set();
  for (const rawLine of String(stdout || '').split('\n')) {
    const line = rawLine.trim();
    if (!line || /^provider\s+model\b/i.test(line) || /^[-=]+/.test(line)) continue;
    const parts = line.split(/\s{2,}|\t+/).map(s => s.trim()).filter(Boolean);
    if (parts.length < 2) continue;
    const provider = parts[0];
    const modelId = parts[1];
    if (!provider || !modelId || provider.includes('(')) continue;
    const fullId = `${provider}/${modelId}`;
    if (seen.has(fullId)) continue;
    seen.add(fullId);
    const contextWindow = parseContextTokens(parts[2]);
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
      ...(contextWindow ? { contextWindow } : {}),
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
      ask: capabilitySupported('pi-ask-extension'),
      full: capabilitySupported('pi-rpc'),
      nativeContinue: capabilitySupported('pi-jsonl'),
      nativeFork: capabilitySupported('pi-jsonl-fork'),
    },
  })];
}

function sessionsStoreDir(env = process.env) {
  const base = env.CHATTERING_V2_DATA_DIR || path.join(homeDir(env), '.local', 'share', 'chattering-v2');
  const dir = path.join(base, 'pi-sessions');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function readPiFilePosition(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return { nativeLineCount: null, nativeEntryId: null };
    const lines = fs.readFileSync(filePath, 'utf8').split('\n').filter(l => l.trim());
    let lastEntryId = null;
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const rec = JSON.parse(lines[i]);
        if (rec && rec.id && rec.type !== 'session') {
          lastEntryId = rec.id;
          break;
        }
      } catch {}
    }
    return { nativeLineCount: lines.length, nativeEntryId: lastEntryId };
  } catch {
    return { nativeLineCount: null, nativeEntryId: null };
  }
}

// Copy an exact prefix/branch of an existing Pi JSONL file into a fresh session file
// without mutating the source session or leaking later turns.
function forkPiSessionFile(forkFrom, targetPath, newSessionId, cwd, writeOpts) {
  if (!forkFrom || !forkFrom.nativeSessionPath || !fs.existsSync(forkFrom.nativeSessionPath)) {
    return false;
  }
  try {
    const rawLines = fs.readFileSync(forkFrom.nativeSessionPath, 'utf8').split('\n').filter(l => l.trim());
    if (!rawLines.length) return false;
    const parsed = [];
    for (const l of rawLines) {
      try { parsed.push(JSON.parse(l)); } catch {}
    }
    if (!parsed.length) return false;

    let keptRecords = null;
    if (Number.isInteger(forkFrom.nativeLineCount) && forkFrom.nativeLineCount > 0) {
      keptRecords = parsed.slice(0, forkFrom.nativeLineCount);
    } else if (forkFrom.nativeEntryId) {
      // Walk tree ancestry up to `nativeEntryId` plus any toolResults directly parented to it.
      const byId = new Map();
      let prevId = null;
      for (const r of parsed) {
        if (r.type === 'session') continue;
        if (r.id) {
          const pid = Object.prototype.hasOwnProperty.call(r, 'parentId') ? r.parentId : prevId;
          byId.set(r.id, { r, parentId: pid });
          prevId = r.id;
        }
      }
      if (byId.has(forkFrom.nativeEntryId)) {
        const chainIds = new Set();
        let cur = forkFrom.nativeEntryId;
        while (cur && byId.has(cur) && !chainIds.has(cur)) {
          chainIds.add(cur);
          cur = byId.get(cur).parentId;
        }
        // Also include trailing toolResult entries directly attached to `nativeEntryId`
        for (const [id, info] of byId) {
          if (info.parentId && chainIds.has(info.parentId) && info.r.message && info.r.message.role === 'toolResult') {
            chainIds.add(id);
          }
        }
        keptRecords = parsed.filter(r => r.type === 'session' || (r.id && chainIds.has(r.id)));
      }
    } else if (forkFrom.isTip) {
      keptRecords = parsed;
    }

    if (!keptRecords || !keptRecords.length) return false;
    const nowIso = new Date().toISOString();
    const outLines = [];
    let wroteHeader = false;
    for (const r of keptRecords) {
      if (r.type === 'session') {
        outLines.push(JSON.stringify({
          ...r,
          id: newSessionId,
          cwd: r.cwd || cwd,
          timestamp: nowIso,
          forkedFrom: forkFrom.nativeSessionId || r.id || undefined,
        }));
        wroteHeader = true;
      } else {
        outLines.push(JSON.stringify(r));
      }
    }
    if (!wroteHeader) {
      outLines.unshift(JSON.stringify({ type: 'session', version: 3, id: newSessionId, timestamp: nowIso, cwd }));
    }
    fs.writeFileSync(targetPath, outLines.join('\n') + '\n', writeOpts);
    return true;
  } catch {
    return false;
  }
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

  if (!sessionPath || !fs.existsSync(sessionPath)) {
    const tsPrefix = new Date().toISOString().replace(/[:.]/g, '-');
    sessionPath = req.piSessionDir
      ? path.join(storeDir, `${tsPrefix}_${sessionId}.jsonl`)
      : path.join(storeDir, `${sessionId}.jsonl`);
    const writeOpts = req.piSessionDir ? undefined : { mode: 0o600 };
    const forkedOk = req.forkFrom
      ? forkPiSessionFile(req.forkFrom, sessionPath, sessionId, cwd, writeOpts)
      : false;
    if (!forkedOk && Array.isArray(req.handoffTurns) && req.handoffTurns.length > 0) {
      const lines = buildPiImportLines({ sessionId, cwd, turns: req.handoffTurns, targetAgentName: 'Pi' });
      fs.writeFileSync(sessionPath, lines.map(l => JSON.stringify(l)).join('\n') + '\n', writeOpts);
    }
  }

  const resolvedPath = resolveRealAndAlt(sessionPath);
  const canonicalSessionPath = resolvedPath.sessionPath || sessionPath;
  const altPaths = resolvedPath.altPaths;

  const extArgs = [...chatteringPiExtensionArgs(env)];
  if (req.accessMode === 'ask') {
    const askExt = chatteringAskPiExtensionPath();
    if (askExt) extArgs.push('-e', askExt);
  }

  const args = [...cmd.prefixArgs, '--mode', 'rpc', '--session', canonicalSessionPath, ...extArgs];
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
  const pendingDialogs = new Map(); // nativeRequestId -> rec

  const done = new Promise((resolve, reject) => {
    try {
      child = spawn(launch.file, launch.args, {
        cwd,
        env: cleanChildEnv(env, {
          CHATTERING_SESSION: req.chatteringKey || canonicalSessionPath,
          ...(req.accessMode === 'ask' ? { CHATTERING_PI_ASK: '1' } : {}),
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

    const buildOutcome = status => {
      const pos = readPiFilePosition(canonicalSessionPath);
      return {
        status,
        nativeSessionId: sessionId,
        nativeSessionPath: canonicalSessionPath,
        nativeLineCount: pos.nativeLineCount,
        nativeEntryId: pos.nativeEntryId,
        altPaths,
        text: finalText.trimEnd(),
        usage,
      };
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
        if (aborted) finish(buildOutcome('cancelled'));
        else if (code === 0) finish(buildOutcome('completed'));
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
        const tName = rec.toolName || 'tool';
        const args = rec.args || {};
        openTools.set(callId, { name: tName, args });
        emit({
          kind: 'tool_start',
          callId,
          name: tName,
          args,
          summary: summarizeArgs(tName, args),
        });
        if (tName === 'delegate') {
          emit({
            kind: 'subagent_event',
            subagentId: callId,
            parentCallId: callId,
            title: String(args.title || args.role || 'Delegated worker').slice(0, 120),
            role: String(args.role || 'delegate').slice(0, 80),
            status: 'running',
            summary: String(args.prompt || '').slice(0, 300),
          });
        }
        return;
      }
      if (rec.type === 'tool_execution_update') {
        const txt = extractToolText(rec.partialResult);
        if (txt) emit({ kind: 'tool_update', callId: rec.toolCallId, output: txt });
        return;
      }
      if (rec.type === 'tool_execution_end') {
        const callId = rec.toolCallId;
        const prev = openTools.get(callId) || { name: 'tool', args: {} };
        const name = rec.toolName || prev.name;
        openTools.delete(callId);
        const outText = extractToolText(rec.result);
        if (name === 'delegate') {
          let taskId = null;
          try {
            const parsed = JSON.parse(outText);
            taskId = parsed && parsed.id ? String(parsed.id) : null;
          } catch {}
          emit({
            kind: 'subagent_event',
            subagentId: callId,
            parentCallId: callId,
            title: String((prev.args && (prev.args.title || prev.args.role)) || 'Delegated worker').slice(0, 120),
            role: String((prev.args && prev.args.role) || 'delegate').slice(0, 80),
            status: rec.isError ? 'failed' : 'completed',
            summary: outText.slice(0, 600),
            sessionId: taskId,
          });
        }
        emit({
          kind: 'tool_end',
          callId,
          name,
          output: outText,
          isError: !!rec.isError,
        });
        return;
      }
      if (rec.type === 'extension_ui_request') {
        // Only select/confirm/input/editor wait for an answer. The rest
        // (notify, setStatus, setWidget, setTitle, set_editor_text) are
        // fire-and-forget status updates from extensions: Pi never reads a
        // reply, so they must not become cards or pause the run.
        if (!PI_DIALOG_METHODS.has(rec.method)) return;
        const reqId = String(rec.id || crypto.randomUUID());
        pendingDialogs.set(reqId, rec);
        const rawOpts = Array.isArray(rec.options) ? rec.options : null;
        const isAskGate = rawOpts && rawOpts.some(o => {
          const lbl = typeof o === 'string' ? o : String((o && (o.label || o.value)) || '');
          return lbl === 'Allow once' || lbl === 'Deny';
        });
        const choices = rawOpts
          ? rawOpts.map((o, i) => {
              const id = typeof o === 'string' ? o : String(o.value ?? o.label ?? i);
              const label = typeof o === 'string' ? o : String(o.label ?? o.value ?? `Option ${i + 1}`);
              const effect = /^allow\b/i.test(label) ? 'allow' : /^deny\b/i.test(label) ? 'deny' : 'other';
              const scope = /this session/i.test(label) ? 'session' : 'once';
              return { id, label, effect, scope };
            })
          : [
              { id: 'confirm', label: 'Confirm', effect: 'allow', scope: 'once' },
              { id: 'cancel', label: 'Cancel', effect: 'deny', scope: 'once' },
            ];
        const kind = (rec.method === 'confirm' || isAskGate) ? 'permission' : 'question';
        emit({
          kind: 'approval_request',
          nativeRequestId: reqId,
          approvalKind: kind,
          subject: rec.title || rec.message || 'Pi needs your input',
          detail: {
            message: rec.message || '',
            method: rec.method,
            ...(kind === 'question' ? { allowFreeText: true } : {}),
          },
          choices,
        });
        return;
      }
      if (rec.type === 'agent_settled' || rec.type === 'agent_end') {
        if (sawAssistantError) {
          finish(null, new Error(sawAssistantError));
        } else {
          finish(buildOutcome(aborted ? 'cancelled' : 'completed'));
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
      const freeText = typeof extra.freeText === 'string' && extra.freeText.trim() ? extra.freeText.trim() : null;
      if (freeText) resp.value = freeText;
      else if (choiceId === 'cancel' || extra.cancelled) resp.cancelled = true;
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
  forkPiSessionFile,
};
