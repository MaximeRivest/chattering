'use strict';
// Antigravity (`agy`) Translator Plug for Chattering v2.
//
// Highlights:
//   - Discovers main account + alternate accounts (~/.gemini-accounts/*)
//   - Groups flat `agy models` into clean model families (e.g. Gemini 4 Neon)
//     with real effort tiers (low/medium/high/xhigh/max) and live 5h/weekly quota
//   - Preserves native `--conversation <id>` continuity on same-branch turns
//   - High-water-marked dual-stream (fast stream-json stdout + 120ms `.db-wal`
//     thinking/command-output enricher): strictly prevents lagging WAL snapshots
//     from re-emitting earlier steps out of order or closing parallel tools!
//   - Honest capability reporting: `Just look` (kernel bubblewrap) & `Full access`
//     supported natively; `Ask me first` honestly reported unsupported until
//     Antigravity CLI adds headless approval RPC.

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
const { renderPromptWithHistory } = require('../../protocol/handoff.js');
const { findBin, findBwrap, wrapCommand, cleanChildEnv, homeDir } = require('../sandbox.js');
const { stageImages, summarizeArgs, resolveRealAndAlt } = require('./base.js');
const agyTranscript = require('./agy-transcript.js');
const agyInstructions = require('./agy-instructions.js');

const MODEL_CACHE_MS = 5 * 60 * 1000;
const USAGE_CACHE_MS = 45 * 1000;
const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];
const modelCache = new Map();
const usageCache = new Map();

function findAgy(env = process.env) {
  const override = env.CHATTERING_AGY || process.env.CHATTERING_AGY;
  if (override && fs.existsSync(override)) return override;
  return findBin('agy', env, [
    '/run/current-system/sw/bin/agy',
    path.join(homeDir(env), '.local', 'bin', 'agy'),
    '/usr/local/bin/agy',
  ]);
}

function agyHome(env = process.env) {
  return path.join(homeDir(env), '.gemini', 'antigravity-cli');
}

function listAccounts(env = process.env) {
  const accounts = ['default'];
  const root = path.join(homeDir(env), '.gemini-accounts');
  try {
    for (const e of fs.readdirSync(root, { withFileTypes: true })) {
      if (e.isDirectory() && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(e.name)) accounts.push(e.name);
    }
  } catch {}
  return accounts;
}

function accountBinds(account, env = process.env) {
  if (!account || account === 'default') return [];
  const src = path.join(homeDir(env), '.gemini-accounts', account);
  if (!fs.existsSync(src)) throw Object.assign(new Error(`Antigravity account "${account}" not found.`), { status: 404 });
  fs.mkdirSync(agyHome(env), { recursive: true });
  return [[src, agyHome(env)]];
}

function parsePlainModels(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    const m = /^([A-Za-z0-9][\w.:-]*)\t(.+)$/.exec(line.trimEnd());
    if (m) out.push({ id: m[1], label: m[2].trim() });
  }
  return out;
}

// Group flat `gemini-4-neon-high`, `gemini-4-neon-xhigh`, etc. into families.
function groupAgyModels(rawModels) {
  const families = new Map();
  for (const row of rawModels || []) {
    const id = String(row.id || row.model || '').trim();
    if (!id) continue;
    const rawLabel = String(row.label || row.name || id).trim();
    const effortMatch = /-(low|medium|high|xhigh|max)$/i.exec(id);
    const effort = effortMatch ? effortMatch[1].toLowerCase() : null;
    const familyId = effort ? id.slice(0, -effort.length - 1) : id;
    const familyLabel = rawLabel.replace(/\s*\((low|medium|high|xhigh|max)\)\s*$/i, '').trim() || familyId;
    let fam = families.get(familyId);
    if (!fam) {
      fam = {
        id: familyId,
        label: familyLabel,
        group: 'Antigravity',
        efforts: [],
        variantByEffort: {},
        defaultConcreteId: id,
        supportsImages: true,
      };
      families.set(familyId, fam);
    }
    if (effort) {
      if (!fam.efforts.includes(effort)) fam.efforts.push(effort);
      fam.variantByEffort[effort] = id;
    } else {
      fam.defaultConcreteId = id;
    }
  }
  for (const fam of families.values()) {
    fam.efforts.sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
    if (fam.variantByEffort.high) fam.defaultConcreteId = fam.variantByEffort.high;
    else if (fam.variantByEffort.medium) fam.defaultConcreteId = fam.variantByEffort.medium;
  }
  return [...families.values()];
}

function resolveConcreteModel(familyId, unifiedEffort, families = []) {
  if (!familyId) return { modelArg: null, effortArg: null };
  const fam = families.find(f => f.id === familyId || Object.values(f.variantByEffort || {}).includes(familyId));
  if (!fam) {
    const nativeEffort = mapEffortToNative(unifiedEffort, EFFORT_ORDER);
    return { modelArg: familyId, effortArg: nativeEffort };
  }
  if (fam.efforts.length) {
    const nativeEffort = mapEffortToNative(unifiedEffort, fam.efforts);
    const concrete = fam.variantByEffort[nativeEffort] || fam.defaultConcreteId;
    return { modelArg: concrete, effortArg: nativeEffort };
  }
  return { modelArg: fam.defaultConcreteId, effortArg: null };
}

function execJson(file, args, env, timeout = 12000) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { env: cleanChildEnv(env), timeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      const text = String(stdout || '');
      const lines = text.split('\n').map(l => l.trim()).filter(l => l.startsWith('{'));
      for (let i = lines.length - 1; i >= 0; i--) {
        try { return resolve(JSON.parse(lines[i])); } catch {}
      }
      if (err) return reject(new Error(String(stderr || stdout || err.message).trim()));
      resolve({ raw: text });
    });
  });
}

function parseQuota(data) {
  if (!data || typeof data !== 'object') return null;
  const groups = Array.isArray(data.groups) ? data.groups : Array.isArray(data.buckets) ? [{ name: 'Antigravity', buckets: data.buckets }] : [];
  const buckets = [];
  for (const g of groups) {
    for (const b of g.buckets || []) {
      const used = b.usedPercent ?? (typeof b.remainingPercent === 'number' ? Math.round(100 - b.remainingPercent) : null);
      if (used != null) buckets.push({ window: b.window || b.label || g.name || 'plan', usedPercent: Math.round(used) });
    }
  }
  if (!buckets.length) return null;
  return {
    label: buckets.slice(0, 2).map(b => `${b.usedPercent}% of ${b.window}`).join(' · '),
    buckets,
  };
}

async function discover({ cwd = null, env = process.env, refresh = false } = {}) {
  const bin = findAgy(env);
  if (!bin) {
    return [makeAdapterDescriptor({
      id: 'agy',
      name: 'Antigravity',
      maker: 'Google',
      available: false,
      unavailableReason: 'Antigravity CLI (`agy`) is not installed on this machine.',
    })];
  }

  const accounts = listAccounts(env);
  const workDir = cwd && fs.existsSync(cwd) ? cwd : homeDir(env);
  const hasBwrap = !!findBwrap(env);
  const out = [];

  for (const account of accounts) {
    const slot = `${homeDir(env)}:${account}`;
    const now = Date.now();
    let hit = modelCache.get(slot);
    if (!hit || refresh || now - hit.at > MODEL_CACHE_MS) {
      try {
        const binds = accountBinds(account, env);
        const w = wrapCommand(bin, ['--output-format', 'json', 'models'], { agentId: 'agy', cwd: workDir, access: 'full', binds, env });
        const jsonOut = await execJson(w.file, w.args, env, 15000);
        let raw = jsonOut && jsonOut.command && jsonOut.command.data && Array.isArray(jsonOut.command.data.models)
          ? jsonOut.command.data.models
          : null;
        if (!raw) {
          const wPlain = wrapCommand(bin, ['models'], { agentId: 'agy', cwd: workDir, access: 'full', binds, env });
          const text = await new Promise((res, rej) => execFile(wPlain.file, wPlain.args, { env: cleanChildEnv(env), timeout: 15000 }, (e, so, se) => e ? rej(new Error(se || e.message)) : res(String(so || ''))));
          raw = parsePlainModels(text);
        }
        const version = await new Promise(res => execFile(bin, ['--version'], { env: cleanChildEnv(env), timeout: 5000 }, (e, so) => res(e ? null : String(so || '').trim().split('\n')[0]))).catch(() => null);
        hit = { at: now, models: groupAgyModels(raw), version, error: null };
        modelCache.set(slot, hit);
      } catch (e) {
        hit = { at: now, models: [], version: null, error: e.message };
        modelCache.set(slot, hit);
      }
    }

    let uHit = usageCache.get(slot);
    if (!uHit || refresh || now - uHit.at > USAGE_CACHE_MS) {
      try {
        const binds = accountBinds(account, env);
        const w = wrapCommand(bin, ['-p', '/usage', '--output-format', 'json'], { agentId: 'agy', cwd: workDir, access: 'full', binds, env });
        const uJson = await execJson(w.file, w.args, env, 8000);
        const quota = uJson && uJson.command && uJson.command.data ? parseQuota(uJson.command.data) : null;
        uHit = { at: now, quota };
        usageCache.set(slot, uHit);
      } catch {
        uHit = { at: now, quota: null };
        usageCache.set(slot, uHit);
      }
    }

    const neon = hit.models.find(m => /neon/i.test(m.id));
    out.push(makeAdapterDescriptor({
      id: 'agy',
      name: 'Antigravity',
      maker: 'Google',
      account,
      accountLabel: account === 'default' ? 'Antigravity' : `Antigravity (${account})`,
      available: hit.models.length > 0 && !hit.error,
      unavailableReason: hit.error || (hit.models.length ? null : 'Antigravity returned no models. Check sign-in.'),
      version: hit.version,
      models: hit.models,
      defaultModelId: (neon || hit.models[0] || {}).id || null,
      quota: uHit ? uHit.quota : null,
      capabilities: {
        streaming: capabilitySupported('agy-stream-json'),
        images: capabilitySupported('agy-staged-files'),
        thinking: capabilitySupported('agy-wal-live'),
        look: hasBwrap ? capabilitySupported('bwrap-ro') : capabilityUnsupported('Just look mode needs Linux bubblewrap (bwrap).'),
        ask: capabilityUnsupported('Antigravity CLI headless mode does not support interactive approval prompts yet. Use Just look, Full access, or the raw terminal fallback.'),
        full: capabilitySupported('agy-stream-json'),
        nativeContinue: capabilitySupported('agy-conversation-db'),
        nativeFork: capabilityUnsupported('Branching creates a fresh Antigravity session caught up from Chattering Master Notebook.'),
      },
    }));
  }

  return out;
}

// High-water-marked dual-stream translator (pure, unit-testable!).
// Prevents lagging `.db-wal` snapshots from re-emitting earlier steps out of order
// and preserves parallel tool calls cleanly.
function createAgyStreamMerger(emit) {
  let highWaterIdx = -1;
  const closedSteps = new Set();
  const stepTextSent = new Map();     // idx -> chars emitted from stream-json
  const stepThinkingSent = new Map(); // idx -> text emitted from WAL
  const openTools = new Map();        // callId -> { idx, name, output }

  function markStep(idx) {
    if (typeof idx === 'number' && idx > highWaterIdx) highWaterIdx = idx;
  }

  function feedStreamLine(rawLine) {
    const trimmed = String(rawLine || '').trim();
    if (!trimmed.startsWith('{')) return null;
    let rec;
    try { rec = JSON.parse(trimmed); } catch { return null; }
    // The CLI nests payloads under step_update/result; the envelope only
    // carries the event name. Keep flat records readable for older fixtures.
    const event = rec.event;
    if (event === 'step_update' && rec.step_update) rec = { ...rec.step_update, event };
    if (event === 'result' && rec.result) rec = { ...rec.result, event };

    if (rec.event === 'init') {
      const cid = rec.conversation_id || (rec.state && rec.state.conversation_id) || null;
      if (cid) emit({ kind: 'native_session', sessionId: cid });
      return { conversationId: cid };
    }

    if (rec.event === 'step_update') {
      const idx = typeof rec.step_index === 'number' ? rec.step_index : null;
      if (idx != null) markStep(idx);

      const type = String(rec.step_type || rec.type || '').toUpperCase();
      const status = String(rec.state || rec.status || '').toUpperCase();
      const done = ['DONE', 'COMPLETED', 'ERROR', 'FAILED', 'CANCELED', 'CANCELLED'].includes(status);
      const streamDelta = rec.text_delta ?? rec.delta;

      if (typeof streamDelta === 'string' && streamDelta.length > 0) {
        // Strip trailing synthetic newline on final DONE chunk cleanly at finalization,
        // stream normal text immediately.
        const delta = done && streamDelta === '\n' ? '' : streamDelta;
        if (delta) {
          if (idx != null) stepTextSent.set(idx, (stepTextSent.get(idx) || 0) + delta.length);
          emit({ kind: 'text_delta', delta });
        }
      } else if (typeof rec.text === 'string' && rec.text.length > 0 && (type.includes('PLANNER') || type.includes('ASSISTANT') || !type)) {
        const prevLen = idx != null ? (stepTextSent.get(idx) || 0) : 0;
        if (rec.text.length > prevLen) {
          const slice = rec.text.slice(prevLen);
          if (idx != null) stepTextSent.set(idx, rec.text.length);
          emit({ kind: 'text_delta', delta: slice });
        }
      }

      if (typeof rec.thinking === 'string' && rec.thinking.length > 0) {
        const prev = idx != null ? (stepThinkingSent.get(idx) || '') : '';
        if (rec.thinking.startsWith(prev) && rec.thinking.length > prev.length) {
          const delta = rec.thinking.slice(prev.length);
          if (idx != null) stepThinkingSent.set(idx, rec.thinking);
          emit({ kind: 'thinking_delta', delta });
        }
      }

      // Tool events
      const toolInfo = rec.tool_info || {};
      const toolName = rec.tool_name || toolInfo.name || rec.toolName || (rec.tool && rec.tool.name) || null;
      const callId = rec.call_id || rec.tool_call_id || (idx != null ? `agy_s${idx}` : null);
      if (toolName && callId) {
        if (!openTools.has(callId)) {
          const args = toolInfo.parameters || rec.tool_args || rec.args || (rec.tool && rec.tool.args) || {};
          openTools.set(callId, { idx, name: toolName, output: '' });
          emit({ kind: 'tool_start', callId, name: toolName, args, summary: summarizeArgs(toolName, args) });
        }
        const toolError = toolInfo.error || rec.error;
        const out = toolInfo.output || rec.tool_output || rec.output || rec.stdout || (toolError && (toolError.message || String(toolError))) || '';
        if (out) {
          const cur = openTools.get(callId);
          if (cur && out !== cur.output) {
            cur.output = String(out);
            emit({ kind: 'tool_update', callId, output: cur.output });
          }
        }
        if (done) {
          const cur = openTools.get(callId) || { name: toolName, output: '' };
          openTools.delete(callId);
          emit({
            kind: 'tool_end',
            callId,
            name: cur.name,
            output: String(out || cur.output || ''),
            isError: status === 'ERROR' || status === 'FAILED' || !!toolError || !!rec.is_error,
          });
        }
      }

      if (done && idx != null) closedSteps.add(idx);
      return { conversationId: rec.conversation_id || null };
    }

    if (rec.event === 'result') {
      const denied = (rec.denied_actions || []).map(a => a.display_name || a.action).filter(Boolean);
      const error = rec.is_error || rec.error || (rec.status && rec.status !== 'SUCCESS')
        ? String((rec.error && rec.error.message) || rec.error || rec.message || `Antigravity ended as ${rec.status}`)
        : denied.length ? `Antigravity needs approval for: ${denied.join(', ')}. Open its own program to continue.` : null;
      // Some turns deliver only a final response. Never duplicate text that
      // already arrived as deltas, and never discard a result-only answer.
      if (!stepTextSent.size && typeof rec.response === 'string' && rec.response.trim()) {
        emit({ kind: 'text_delta', delta: rec.response.replace(/\n+$/, '') });
      }
      // Close any remaining open tools cleanly.
      for (const [callId, t] of openTools) {
        emit({ kind: 'tool_end', callId, name: t.name, output: t.output || '', isError: !!error });
      }
      openTools.clear();
      return {
        done: true,
        conversationId: rec.conversation_id || null,
        error,
        usage: rec.usage || null,
      };
    }

    return null;
  }

  // Enrich with `.db-wal` liveStep snapshot — ONLY for steps >= highWaterIdx and not already closed!
  function feedWalSnapshot(snap) {
    if (snap && Object.hasOwn(snap, 'step')) snap = snap.step;
    if (!snap || typeof snap !== 'object') return;
    const idx = typeof snap.idx === 'number' ? snap.idx : null;
    if (idx == null) return;
    // STRICT HIGH-WATER-MARK GUARD: never let a lagging WAL snapshot emit an older step!
    if (idx < highWaterIdx || closedSteps.has(idx)) return;
    markStep(idx);

    const thinking = snap.think ?? snap.thinking;
    if (thinking && typeof thinking === 'string') {
      const prev = stepThinkingSent.get(idx) || '';
      if (thinking.length > prev.length) {
        const delta = thinking.startsWith(prev) ? thinking.slice(prev.length) : thinking;
        stepThinkingSent.set(idx, thinking);
        if (delta) emit({ kind: 'thinking_delta', delta });
      }
    }

    const output = snap.out ?? snap.output;
    if (snap.tool && output) {
      const callId = `agy_s${idx}`;
      if (!openTools.has(callId)) {
        const name = snap.rawName || snap.tool.name || snap.tool;
        openTools.set(callId, { idx, name, output: '' });
        emit({ kind: 'tool_start', callId, name, args: snap.rawArgs || {}, summary: snap.tool.summary || snap.summary || '' });
      }
      const cur = openTools.get(callId);
      if (cur && output !== cur.output) {
        cur.output = String(output);
        emit({ kind: 'tool_update', callId, output: cur.output });
      }
    }
  }

  return { feedStreamLine, feedWalSnapshot };
}

function runTurn(req, emit) {
  const env = req.env || process.env;
  const bin = findAgy(env);
  if (!bin) {
    return {
      abort: () => {},
      respondApproval: () => false,
      done: Promise.reject(new Error('Antigravity CLI (`agy`) is not installed.')),
    };
  }
  if (req.accessMode === 'ask') {
    return {
      abort: () => {},
      respondApproval: () => false,
      done: Promise.reject(Object.assign(
        new Error('Antigravity CLI does not support interactive "Ask me first" approvals in headless mode yet. Switch to Just look, Full access, or use the raw terminal fallback.'),
        { status: 409, code: 'CAPABILITY_UNSUPPORTED' }
      )),
    };
  }

  const cwd = req.cwd && fs.existsSync(req.cwd) ? req.cwd : homeDir(env);
  const account = req.accountId || 'default';
  const slot = `${homeDir(env)}:${account}`;
  const cached = modelCache.get(slot);
  const { modelArg, effortArg } = resolveConcreteModel(req.modelId, req.effort, cached ? cached.models : []);

  const staged = stageImages(req.images, 'chattering-v2-agy');
  let promptBody = String(req.promptText || '');
  if (staged.paths.length) {
    promptBody += '\n\nAttached images (inspect with read_file):\n' + staged.paths.map(p => `- ${p}`).join('\n');
  }
  if (!req.nativeSessionId && Array.isArray(req.handoffTurns) && req.handoffTurns.length > 0) {
    promptBody = renderPromptWithHistory(req.handoffTurns, promptBody, 'Antigravity');
  }

  const args = ['-p=', '--input-format', 'stream-json', '--output-format', 'stream-json', '--dangerously-skip-permissions'];
  if (req.nativeSessionId) args.push('--conversation', req.nativeSessionId);
  if (modelArg) args.push('--model', modelArg);
  if (effortArg) args.push('--effort', effortArg);

  // Wire `CHATTERING_MODE_FILE` so Antigravity's `PreInvocation` hook delivers
  // Chattering's MCP tool note (`artifact`, `show`, `records_search`, `records_show`)
  // once per conversation, plus any prompt mode switch (`agy-instructions.js`).
  let modeFile = null;
  let modeDir = null;
  if (env && (env.CHATTERING_PORT || env.CHATTERING_TOKEN || env.CHATTERING_TOKEN_FILE || req.modeStep)) {
    try {
      const cacheRoot = env.XDG_CACHE_HOME || path.join(homeDir(env), '.cache');
      modeDir = path.join(cacheRoot, 'chattering-v2-agy-modes');
      fs.mkdirSync(modeDir, { recursive: true, mode: 0o700 });
      const fileStem = String(req.conversationId || req.nativeSessionId || ('run-' + crypto.randomUUID())).replace(/[^a-zA-Z0-9_-]/g, '_');
      modeFile = path.join(modeDir, `${fileStem}.json`);
      const hookPayload = agyInstructions.hookFile({
        chattering: agyInstructions.noteStep(),
        mode: req.modeStep ? { id: req.modeStep.id, text: req.modeStep.text } : null,
      });
      fs.writeFileSync(modeFile, JSON.stringify(hookPayload), { mode: 0o600 });
    } catch {
      modeFile = null;
    }
  }

  const binds = accountBinds(account, env);
  const launch = wrapCommand(bin, args, {
    agentId: 'agy',
    cwd,
    access: req.accessMode === 'look' ? 'look' : 'full',
    binds,
    extraReadable: [staged.dir, modeDir].filter(Boolean),
    extraWritable: modeDir ? [modeDir] : [],
    env,
  });

  let child = null;
  let aborted = false;
  let walTimer = null;

  const done = new Promise((resolve, reject) => {
    try {
      child = spawn(launch.file, launch.args, {
        cwd,
        env: cleanChildEnv(env, {
          ...(modeFile ? { CHATTERING_MODE_FILE: modeFile } : {}),
          ...(req.chatteringKey ? { CHATTERING_SESSION: req.chatteringKey } : {}),
        }),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (e) {
      staged.cleanup();
      return reject(e);
    }

    let conversationId = req.nativeSessionId || null;
    let buf = '';
    let stderr = '';
    let settled = false;
    let finalText = '';
    let resultError = null;
    let usage = null;

    // Poll `.db-wal` every 150ms for live thinking / command stdout.
    const convDir = account === 'default'
      ? path.join(agyHome(env), 'conversations')
      : path.join(homeDir(env), '.gemini-accounts', account, 'conversations');

    const resolveAgyPaths = cid => {
      if (!cid) return { sessionPath: null, altPaths: [] };
      return resolveRealAndAlt(path.join(convDir, `${cid}.db`));
    };

    const merger = createAgyStreamMerger(ev => {
      if (ev.kind === 'text_delta') finalText += ev.delta;
      if (ev.kind === 'native_session' && ev.sessionId) {
        conversationId = ev.sessionId;
        const rp = resolveAgyPaths(conversationId);
        emit({ ...ev, sessionPath: rp.sessionPath, altPaths: rp.altPaths });
        return;
      }
      emit(ev);
    });

    walTimer = setInterval(() => {
      if (!conversationId || settled) return;
      const dbFile = path.join(convDir, `${conversationId}.db`);
      if (!fs.existsSync(dbFile)) return;
      try {
        const snap = agyTranscript.liveStep(dbFile);
        if (snap) merger.feedWalSnapshot(snap);
      } catch {}
    }, 150);
    if (walTimer.unref) walTimer.unref();

    const cleanup = () => {
      clearInterval(walTimer);
      staged.cleanup();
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
    child.stdin.on('error', err => finish(null, err));

    const feedLine = line => {
      const info = merger.feedStreamLine(line);
      if (info && info.conversationId) conversationId = info.conversationId;
      if (info && info.usage) {
        usage = info.usage;
        emit({ kind: 'usage', usage });
      }
      if (info && info.error) resultError = info.error;
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, '');
        buf = buf.slice(nl + 1);
        feedLine(line);
      }
    });

    // close follows stdout draining; exit can precede the final result bytes.
    child.on('close', code => {
      if (buf.trim()) feedLine(buf);
      if (aborted) {
        const rp = resolveAgyPaths(conversationId);
        return finish({
          status: 'cancelled',
          nativeSessionId: conversationId,
          nativeSessionPath: rp.sessionPath,
          altPaths: rp.altPaths,
          text: finalText.replace(/\n+$/, ''),
          usage,
        });
      }
      if (resultError) return finish(null, new Error(resultError));
      if (code !== 0) {
        return finish(null, new Error(`Antigravity exited (code ${code})${stderr ? ': ' + stderr.trim().split('\n').pop() : ''}`));
      }
      const rp = resolveAgyPaths(conversationId);
      finish({
        status: 'completed',
        nativeSessionId: conversationId,
        nativeSessionPath: rp.sessionPath,
        altPaths: rp.altPaths,
        text: finalText.replace(/\n+$/, ''),
        usage,
      });
    });

    // Write prompt JSON to stdin and close stdin cleanly.
    const msg = JSON.stringify({ event: 'user', message: { role: 'user', content: [{ type: 'text', text: promptBody }] } }) + '\n';
    try { child.stdin.end(msg); } catch (e) { finish(null, e); }
  });

  return {
    abort() {
      aborted = true;
      if (child && !child.killed) {
        try { child.kill('SIGINT'); } catch {}
        setTimeout(() => { try { if (child && !child.killed) child.kill('SIGTERM'); } catch {} }, 1000).unref();
      }
    },
    respondApproval: () => false,
    done,
  };
}

module.exports = {
  id: 'agy',
  discover,
  runTurn,
  groupAgyModels,
  resolveConcreteModel,
  createAgyStreamMerger,
};
