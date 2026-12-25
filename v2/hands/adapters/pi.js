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
  normalizeUsage,
  providerErrorText,
} = require('../../protocol/schema.js');
const { buildPiImportLines } = require('../../protocol/handoff.js');
const { findBin, findBwrap, wrapCommand, cleanChildEnv, homeDir } = require('../sandbox.js');
const {
  summarizeArgs,
  resolveRealAndAlt,
  chatteringMcpEnv,
  chatteringPiExtensionArgs,
  chatteringAskPiExtensionPath,
  USE_PROCESS_GROUP,
  isProcessGroupAlive,
  terminateProcessTree,
  createAbortEscalator,
} = require('./base.js');

const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const PI_DIALOG_METHODS = new Set(['select', 'confirm', 'input', 'editor']);
const MODEL_CACHE_MS = 5 * 60 * 1000;
let cachedCatalog = null;
let catalogInflight = null;

function readConfiguredPiContextWindow(modelId, env = process.env) {
  if (!modelId) return 0;
  try {
    const agentDir = (env && env.PI_CODING_AGENT_DIR) || path.join(homeDir(env), '.pi', 'agent');
    const modelsPath = path.join(agentDir, 'models.json');
    if (!fs.existsSync(modelsPath)) return 0;
    const raw = JSON.parse(fs.readFileSync(modelsPath, 'utf8'));
    const providers = raw && raw.providers && typeof raw.providers === 'object' ? raw.providers : null;
    if (!providers) return 0;
    const full = String(modelId);
    const slash = full.indexOf('/');
    const wantProv = slash > 0 ? full.slice(0, slash) : null;
    const wantId = slash > 0 ? full.slice(slash + 1) : full;
    const checkProvider = p => {
      if (!p || typeof p !== 'object') return 0;
      const ov = p.modelOverrides && p.modelOverrides[wantId];
      if (ov && Number(ov.contextWindow) > 0) return Math.round(Number(ov.contextWindow));
      if (Array.isArray(p.models)) {
        const hit = p.models.find(m => m && m.id === wantId && Number(m.contextWindow) > 0);
        if (hit) return Math.round(Number(hit.contextWindow));
      }
      return 0;
    };
    if (wantProv) return checkProvider(providers[wantProv]);
    for (const p of Object.values(providers)) {
      const cw = checkProvider(p);
      if (cw > 0) return cw;
    }
  } catch {}
  return 0;
}

function fmtCompactTok(n) {
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 1000) return `${Math.round(n / 1000)}K`;
  return String(Math.round(n));
}

function formatLengthStopError({ hasText, lastOutputTokens, usage, knownWin }) {
  const ctx = usage && Number(usage.contextTokens) > 0 ? Number(usage.contextTokens) : 0;
  const win = (usage && Number(usage.contextWindow) > 0 ? Number(usage.contextWindow) : 0) || knownWin || 0;
  const bits = [];
  if (Number.isFinite(lastOutputTokens) && lastOutputTokens > 0) {
    bits.push(`${lastOutputTokens} output tokens`);
  }
  if (ctx > 0 && win > 0) {
    bits.push(`${fmtCompactTok(ctx)}/${fmtCompactTok(win)} context`);
  } else if (ctx > 0) {
    bits.push(`${fmtCompactTok(ctx)} context`);
  }
  const detail = bits.length ? ` (${bits.join(' at ')})` : '';
  if (hasText) {
    return `Response was cut off by the output token limit${detail}.`;
  }
  return `Response hit the output token limit before producing any text${detail}. If context is near the configured window, raise contextWindow in ~/.pi/agent/models.json, compact, or switch models.`;
}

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

  const fetchCatalog = () => {
    if (catalogInflight) return catalogInflight;
    const p = (async () => {
      const at = Date.now();
      try {
        const [verOut, listOut] = await Promise.all([
          execPi(cmd.file, [...cmd.prefixArgs, '--version'], env, 8000).catch(() => ''),
          execPi(cmd.file, [...cmd.prefixArgs, '--list-models'], env, 15000).catch(() => ''),
        ]);
        const version = String(verOut).trim().split('\n')[0] || null;
        const models = parsePiListModels(listOut);
        cachedCatalog = { at, version, models, error: null };
      } catch (e) {
        cachedCatalog = (cachedCatalog && cachedCatalog.models && cachedCatalog.models.length)
          ? { ...cachedCatalog, at }
          : { at, version: null, models: [], error: e.message };
      }
      return cachedCatalog;
    })().finally(() => {
      if (catalogInflight === p) catalogInflight = null;
    });
    catalogInflight = p;
    return p;
  };

  const now = Date.now();
  if (refresh || !cachedCatalog) {
    await fetchCatalog();
  } else if (now - cachedCatalog.at > MODEL_CACHE_MS) {
    fetchCatalog().catch(() => {});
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
      steer: capabilitySupported('pi-rpc-steer'),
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
    let lastMsgEntryId = null;
    let lastAnyEntryId = null;
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const rec = JSON.parse(lines[i]);
        if (rec && rec.id && rec.type !== 'session') {
          if (!lastAnyEntryId) lastAnyEntryId = rec.id;
          if (rec.type === 'message' && rec.message && (rec.message.role === 'assistant' || rec.message.role === 'user')) {
            lastMsgEntryId = rec.id;
            break;
          }
        }
      } catch {}
    }
    return { nativeLineCount: lines.length, nativeEntryId: lastMsgEntryId || lastAnyEntryId };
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
  let settled = false;
  let forceCancel = null;
  const pendingDialogs = new Map(); // nativeRequestId -> rec
  const aborter = createAbortEscalator({
    getChild: () => child,
    isSettled: () => settled,
    onGraceful: () => {
      if (child && child.stdin && child.stdin.writable) {
        try { child.stdin.write(JSON.stringify({ type: 'abort', id: 'abort' }) + '\n'); } catch {}
      }
    },
    signals: [
      { signal: 'SIGTERM', delayMs: 600 },
      { signal: 'SIGKILL', delayMs: 2500 },
    ],
    forceSettleDelayMs: 3500,
    onForceSettle: () => { if (forceCancel) forceCancel(); },
  });

  const done = new Promise((resolve, reject) => {
    try {
      child = spawn(launch.file, launch.args, {
        cwd,
        env: cleanChildEnv(env, {
          ...chatteringMcpEnv(req, env, canonicalSessionPath),
          ...(req.accessMode === 'ask' ? { CHATTERING_PI_ASK: '1' } : {}),
        }),
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: USE_PROCESS_GROUP,
      });
    } catch (e) {
      return reject(e);
    }

    emit({ kind: 'native_session', sessionId, sessionPath: canonicalSessionPath, altPaths });

    let buf = '';
    let stderr = '';
    let finalText = '';
    let usage = null;
    let totalTurnCost = 0;
    let totalTurnOut = 0;
    let prevCallCtx = 0;
    const callTrail = [];
    let sawCompaction = false;
    let sawAssistantError = null;
    let attemptTextStart = 0;
    let attemptThinkingChars = 0;
    let lastAssistantStopReason = null;
    let lastAssistantOutputTokens = 0;
    const openTools = new Map();
    const knownWin = (() => {
      const configured = readConfiguredPiContextWindow(req.modelId, env);
      if (configured > 0) return configured;
      if (!cachedCatalog || !Array.isArray(cachedCatalog.models) || !req.modelId) return 0;
      const hit = cachedCatalog.models.find(m => m && (m.id === req.modelId || m.modelId === req.modelId));
      return hit && Number(hit.contextWindow) > 0 ? Number(hit.contextWindow) : 0;
    })();

    const writeRpc = obj => {
      if (!child || child.killed || !child.stdin.writable) return false;
      try { child.stdin.write(JSON.stringify(obj) + '\n'); return true; } catch { return false; }
    };

    const buildOutcome = (status, errorText = null) => {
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
        ...(errorText ? { errorText } : {}),
      };
    };

    const settleTurn = () => {
      if (aborted) return finish(buildOutcome('cancelled'));
      if (sawAssistantError) return finish(null, new Error(sawAssistantError));
      if (lastAssistantStopReason === 'length') {
        const hasText = finalText.trim().length > 0;
        const msg = formatLengthStopError({
          hasText,
          lastOutputTokens: lastAssistantOutputTokens,
          usage,
          knownWin,
        });
        if (!hasText) return finish(null, new Error(msg));
        return finish(buildOutcome('incomplete', msg));
      }
      return finish(buildOutcome('completed'));
    };

    const finish = (outcome, err) => {
      if (settled) return;
      settled = true;
      aborter.cancel();
      if (child && isProcessGroupAlive(child)) {
        terminateProcessTree(child, {
          isSettled: () => !isProcessGroupAlive(child),
          signals: [
            { signal: 'SIGTERM', delayMs: 0 },
            { signal: 'SIGKILL', delayMs: 2000 },
          ],
          forceSettleDelayMs: 0,
        });
      }
      if (err) reject(err);
      else resolve(outcome);
    };

    forceCancel = () => finish(buildOutcome('cancelled'));

    child.stderr.on('data', d => { stderr = (stderr + d.toString('utf8')).slice(-4000); });
    child.on('error', err => { if (aborted) forceCancel(); else finish(null, err); });
    child.on('close', code => {
      if (buf.trim()) {
        try { handleRecord(JSON.parse(buf)); } catch {}
        buf = '';
      }
      if (!settled) {
        if (aborted) finish(buildOutcome('cancelled'));
        else if (code === 0) settleTurn();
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
      if (rec.type === 'message_start' && rec.message?.role === 'assistant') {
        attemptTextStart = finalText.length;
        attemptThinkingChars = 0;
        return;
      }
      if (rec.type === 'auto_retry_start') {
        // Pi retries only the failed model call, not earlier tool work.
        emit({ kind: 'retry', attempt: rec.attempt, maxAttempts: rec.maxAttempts,
          reason: providerErrorText(rec.errorMessage).slice(0, 160),
          textChars: finalText.length - attemptTextStart, thinkingChars: attemptThinkingChars });
        finalText = finalText.slice(0, attemptTextStart);
        attemptThinkingChars = 0;
        return;
      }
      if (rec.type === 'message_update' && rec.assistantMessageEvent) {
        const ae = rec.assistantMessageEvent;
        if (ae.type === 'text_delta' && ae.delta) {
          finalText += ae.delta;
          emit({ kind: 'text_delta', delta: ae.delta });
        } else if (ae.type === 'thinking_delta' && ae.delta) {
          attemptThinkingChars += ae.delta.length;
          emit({ kind: 'thinking_delta', delta: ae.delta });
        }
        return;
      }
      if (rec.type === 'message_end' && rec.message && rec.message.role === 'assistant') {
        if (rec.message.usage) {
          const norm = normalizeUsage(rec.message.usage, {
            agentId: 'pi',
            modelId: (rec.message.provider && rec.message.model ? `${rec.message.provider}/${rec.message.model}` : rec.message.model) || req.modelId,
            contextWindow: knownWin,
            prevContextTokens: prevCallCtx > 0 ? prevCallCtx : null,
            source: 'pi-rpc',
          });
          if (norm) {
            totalTurnCost += Number(norm.cost || 0);
            totalTurnOut += Number(norm.output || 0);
            if (norm.contextTokens > 0) {
              callTrail.push({
                idx: callTrail.length,
                contextTokens: norm.contextTokens,
                inputNew: norm.inputNew,
                cacheRead: norm.cacheRead,
                cacheWrite: norm.cacheWrite,
                output: norm.output,
                ...(norm.contextDelta != null ? { delta: norm.contextDelta } : {}),
              });
              prevCallCtx = norm.contextTokens;
            }
            usage = {
              ...norm,
              output: totalTurnOut || norm.output,
              ...(totalTurnCost > 0 ? { cost: Math.round(totalTurnCost * 1e6) / 1e6 } : {}),
              ...(sawCompaction ? { compacted: true } : {}),
              ...(callTrail.length ? { calls: callTrail.slice(-40) } : {}),
            };
            emit({ kind: 'usage', usage });
          }
        }
        lastAssistantStopReason = rec.message.stopReason || null;
        lastAssistantOutputTokens = Number((rec.message.usage && (rec.message.usage.output ?? rec.message.usage.output_tokens)) || 0);
        sawAssistantError = lastAssistantStopReason === 'error'
          ? providerErrorText(rec.message.errorMessage) || 'Model returned an error.' : null;
        return;
      }
      if (rec.type === 'auto_compaction_end' || rec.type === 'compaction') {
        sawCompaction = true;
        const summary = String((rec.result && rec.result.summary) || rec.summary || '').trim();
        const beforeTokens = Number((rec.result && rec.result.tokensBefore) || rec.tokensBefore || prevCallCtx || 0);
        emit({
          kind: 'compaction',
          summary: summary || 'Pi compacted earlier conversation history.',
          beforeTokens,
          source: 'pi-compaction',
        });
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
        const nativeDiff = rec.result && rec.result.details && typeof rec.result.details.diff === 'string' && rec.result.details.diff
          ? rec.result.details.diff.slice(0, 16000)
          : null;
        emit({
          kind: 'tool_end',
          callId,
          name,
          output: outText,
          isError: !!rec.isError,
          ...(nativeDiff ? { diff: nativeDiff } : {}),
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
      // agent_end ends one attempt. Killing Pi there cancels its backoff,
      // retries and overflow compaction. Only agent_settled ends the RPC turn.
      if (rec.type === 'agent_settled') {
        settleTurn();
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
    abort(opts = {}) {
      aborted = true;
      aborter.trigger(opts);
    },
    respondApproval(nativeRequestId, choiceId, extra = {}) {
      const dialog = pendingDialogs.get(nativeRequestId);
      if (!dialog || aborted || settled || !child || child.killed) return false;
      pendingDialogs.delete(nativeRequestId);
      const resp = { type: 'extension_ui_response', id: dialog.id };
      const freeText = typeof extra.freeText === 'string' && extra.freeText.trim() ? extra.freeText.trim() : null;
      if (freeText) resp.value = freeText;
      else if (choiceId === 'cancel' || extra.cancelled) resp.cancelled = true;
      else if (dialog.method === 'confirm') resp.confirmed = choiceId === 'confirm';
      else resp.value = extra.value !== undefined ? extra.value : choiceId;
      try { child.stdin.write(JSON.stringify(resp) + '\n'); return true; } catch { return false; }
    },
    steer(text, images = []) {
      if (aborted || settled || !child || child.killed || !child.stdin || !child.stdin.writable) return false;
      const msg = {
        type: 'steer',
        id: 'steer-' + crypto.randomBytes(4).toString('hex'),
        message: String(text || ''),
      };
      if (Array.isArray(images) && images.length) {
        msg.images = images.map(img => ({
          type: 'image',
          data: img.data,
          mimeType: img.mimeType || 'image/png',
        }));
      }
      try { child.stdin.write(JSON.stringify(msg) + '\n'); return true; } catch { return false; }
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
