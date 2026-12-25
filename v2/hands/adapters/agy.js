'use strict';
// Antigravity (`agy`) Translator Plug for Chattering v2.
//
// Full parity support in Chattering v2:
//   - Discovers main account + alternate accounts (~/.gemini-accounts/*)
//   - Groups flat `agy models` into clean model families (e.g. Gemini 4 Neon)
//     with real effort tiers (low/medium/high/xhigh/max) and live 5h/weekly quota
//   - Preserves native `--conversation <id>` continuity on same-branch turns
//   - High-water-marked dual-stream (fast stream-json stdout + 150ms `.db-wal`
//     thinking/command-output enricher): strictly prevents lagging WAL snapshots
//     from re-emitting earlier steps out of order or closing parallel tools
//   - Clickable `Ask me first` permission cards + `ask_question` multiple-choice /
//     write-in cards via a per-run `bwrap` config overlay and Unix domain socket
//     (`harness/agy-ask-hook.js` — never touches shared `~/.gemini/config/hooks.json`!)
//   - Per-OS-account `CHATTERING_AGY_LIVE` hook tracking + inline `invoke_subagent` events

const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');
const {
  makeAdapterDescriptor,
  capabilitySupported,
  capabilityUnsupported,
  mapEffortToNative,
  normalizeUsage,
} = require('../../protocol/schema.js');
const { renderPromptWithHistory } = require('../../protocol/handoff.js');
const { HARNESS_MAX_PROMPT_BYTES, utf8ByteLength } = require('../../protocol/project-memory.js');
const { findBin, findBwrap, wrapCommand, cleanChildEnv, homeDir } = require('../sandbox.js');
const {
  stageImages,
  summarizeArgs,
  summarizeFileToolChange,
  resolveRealAndAlt,
  chatteringAppRoot,
  chatteringMcpScript,
  chatteringMcpEnv,
  USE_PROCESS_GROUP,
  isProcessGroupAlive,
  terminateProcessTree,
  createAbortEscalator,
} = require('./base.js');
const agyTranscript = require('./agy-transcript.js');
const agyInstructions = require('./agy-instructions.js');
const agyLive = require('../../../harness/agy-live.js');

const MODEL_CACHE_MS = 5 * 60 * 1000;
const USAGE_CACHE_MS = 3 * 60 * 1000;
const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];
const MUTATING_AGY_TOOLS = new Set([
  'run_command',
  'write_file',
  'edit_file',
  'create_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
]);
const modelCache = new Map();
const usageCache = new Map();
const modelInflight = new Map();
const usageInflight = new Map();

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

function agyLiveStateDir(env = process.env) {
  const stateRoot = (env && env.XDG_STATE_HOME && path.isAbsolute(env.XDG_STATE_HOME))
    ? env.XDG_STATE_HOME
    : path.join(homeDir(env), '.local', 'state');
  return path.join(stateRoot, 'chattering', 'agy-live');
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

  const fetchModels = (account, slot) => {
    const existing = modelInflight.get(slot);
    if (existing) return existing;
    const p = (async () => {
      const at = Date.now();
      try {
        const binds = accountBinds(account, env);
        const w = wrapCommand(bin, ['--output-format', 'json', 'models'], { agentId: 'agy', cwd: workDir, access: 'full', binds, env });
        const [jsonOut, version] = await Promise.all([
          execJson(w.file, w.args, env, 15000),
          new Promise(res => execFile(bin, ['--version'], { env: cleanChildEnv(env), timeout: 5000 }, (e, so) => res(e ? null : String(so || '').trim().split('\n')[0]))).catch(() => null),
        ]);
        let raw = jsonOut && jsonOut.command && jsonOut.command.data && Array.isArray(jsonOut.command.data.models)
          ? jsonOut.command.data.models
          : null;
        if (!raw) {
          const wPlain = wrapCommand(bin, ['models'], { agentId: 'agy', cwd: workDir, access: 'full', binds, env });
          const text = await new Promise((res, rej) => execFile(wPlain.file, wPlain.args, { env: cleanChildEnv(env), timeout: 15000 }, (e, so, se) => e ? rej(new Error(se || e.message)) : res(String(so || ''))));
          raw = parsePlainModels(text);
        }
        const entry = { at, models: groupAgyModels(raw), version, error: null };
        modelCache.set(slot, entry);
        return entry;
      } catch (e) {
        const prev = modelCache.get(slot);
        // Preserve previously discovered models on transient refresh failure.
        const entry = prev && prev.models && prev.models.length
          ? { ...prev, at }
          : { at, models: [], version: null, error: e.message };
        modelCache.set(slot, entry);
        return entry;
      } finally {
        if (modelInflight.get(slot) === p) modelInflight.delete(slot);
      }
    })();
    modelInflight.set(slot, p);
    return p;
  };

  const fetchUsage = (account, slot) => {
    const existing = usageInflight.get(slot);
    if (existing) return existing;
    const p = (async () => {
      const at = Date.now();
      try {
        const binds = accountBinds(account, env);
        const w = wrapCommand(bin, ['-p', '/usage', '--output-format', 'json'], { agentId: 'agy', cwd: workDir, access: 'full', binds, env });
        const uJson = await execJson(w.file, w.args, env, 8000);
        const quota = uJson && uJson.command && uJson.command.data ? parseQuota(uJson.command.data) : null;
        const entry = { at, quota };
        usageCache.set(slot, entry);
        return entry;
      } catch {
        const prev = usageCache.get(slot);
        const entry = { at, quota: prev ? prev.quota : null };
        usageCache.set(slot, entry);
        return entry;
      } finally {
        if (usageInflight.get(slot) === p) usageInflight.delete(slot);
      }
    })();
    usageInflight.set(slot, p);
    return p;
  };

  const out = await Promise.all(accounts.map(async account => {
    const slot = `${homeDir(env)}:${account}`;
    const now = Date.now();
    let hit = modelCache.get(slot);
    let uHit = usageCache.get(slot);

    const modelStale = !hit || now - hit.at > MODEL_CACHE_MS;
    const usageStale = !uHit || now - uHit.at > USAGE_CACHE_MS;

    // Stale-while-revalidate: if we already have cached entries and the caller
    // did not ask for an explicit refresh, return immediately (<2ms) and refresh
    // in the background so waking phones never stall 5-9s on `agy usage`/`models`.
    let modelP = null;
    let usageP = null;
    if (refresh || !hit) {
      modelP = fetchModels(account, slot);
    } else if (modelStale) {
      fetchModels(account, slot).catch(() => {});
    }
    if (refresh) {
      usageP = fetchUsage(account, slot);
    } else if (!uHit) {
      // On first cold discover, fetch usage in parallel with models if models are
      // also cold; otherwise don't block the model picker on quota polling.
      if (modelP) usageP = fetchUsage(account, slot);
      else fetchUsage(account, slot).catch(() => {});
    } else if (usageStale) {
      fetchUsage(account, slot).catch(() => {});
    }

    if (modelP || usageP) {
      const [mRes, uRes] = await Promise.all([
        modelP || Promise.resolve(hit),
        usageP || Promise.resolve(uHit),
      ]);
      hit = mRes;
      uHit = uRes;
    }

    const neon = hit.models.find(m => /neon/i.test(m.id));
    return makeAdapterDescriptor({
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
        ask: hasBwrap
          ? capabilitySupported('agy-bwrap-pretool-hook')
          : capabilityUnsupported('Ask me first for Antigravity requires Linux bubblewrap (bwrap) to isolate per-run hooks.'),
        full: capabilitySupported('agy-stream-json'),
        nativeContinue: capabilitySupported('agy-conversation-db'),
        nativeFork: capabilityUnsupported('Branching creates a fresh Antigravity session caught up from Chattering Master Notebook.'),
        steer: capabilityUnsupported('Antigravity waits for the active turn and subagents to finish before reading the next message.'),
      },
    });
  }));

  return out;
}

function extractSubagentIdFromText(text) {
  const s = String(text || '');
  const m1 = /"conversationId"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i.exec(s);
  if (m1) return m1[1];
  const m2 = /conversation:\/\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(s);
  return m2 ? m2[1] : null;
}

// High-water-marked dual-stream translator (pure, unit-testable!).
function createAgyStreamMerger(emit) {
  let highWaterIdx = -1;
  const closedSteps = new Set();
  const stepTextSent = new Map();     // idx -> chars emitted from stream-json
  const stepThinkingSent = new Map(); // idx -> text emitted from WAL
  const openTools = new Map();        // callId -> { idx, name, args, output }

  function markStep(idx) {
    if (typeof idx === 'number' && idx > highWaterIdx) highWaterIdx = idx;
  }

  function feedStreamLine(rawLine) {
    const trimmed = String(rawLine || '').trim();
    if (!trimmed.startsWith('{')) return null;
    let rec;
    try { rec = JSON.parse(trimmed); } catch { return null; }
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

      const toolInfo = rec.tool_info || {};
      const toolName = rec.tool_name || toolInfo.name || rec.toolName || (rec.tool && rec.tool.name) || null;
      const callId = rec.call_id || rec.tool_call_id || (idx != null ? `agy_s${idx}` : null);
      if (toolName && callId) {
        if (!openTools.has(callId)) {
          const args = toolInfo.parameters || rec.tool_args || rec.args || (rec.tool && rec.tool.args) || {};
          openTools.set(callId, { idx, name: toolName, args, output: '' });
          emit({ kind: 'tool_start', callId, name: toolName, args, summary: summarizeArgs(toolName, args) });
          if (toolName === 'invoke_subagent') {
            emit({
              kind: 'subagent_event',
              subagentId: callId,
              parentCallId: callId,
              title: String(args.Role || args.TypeName || 'Subagent').slice(0, 120),
              role: String(args.TypeName || 'subagent').slice(0, 80),
              model: String(args.Model || '').slice(0, 80),
              status: 'running',
              summary: String(args.Prompt || '').slice(0, 300),
            });
          }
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
          const cur = openTools.get(callId) || { name: toolName, args: {}, output: '' };
          openTools.delete(callId);
          const finalOut = String(out || cur.output || '');
          const isError = status === 'ERROR' || status === 'FAILED' || !!toolError || !!rec.is_error;
          if (cur.name === 'invoke_subagent') {
            const childId = extractSubagentIdFromText(finalOut);
            // invoke_subagent is asynchronous: tool_end only means the subagent launched,
            // NOT that it finished. Keep status 'running' while its background DB runs.
            emit({
              kind: 'subagent_event',
              subagentId: callId,
              parentCallId: callId,
              title: String((cur.args && (cur.args.Role || cur.args.TypeName)) || 'Subagent').slice(0, 120),
              role: String((cur.args && cur.args.TypeName) || 'subagent').slice(0, 80),
              model: String((cur.args && cur.args.Model) || '').slice(0, 80),
              status: isError ? 'failed' : 'running',
              summary: isError ? finalOut.slice(0, 1000) : '',
              sessionId: childId,
            });
          }
          emit({
            kind: 'tool_end',
            callId,
            name: cur.name,
            args: cur.args,
            output: finalOut,
            isError,
          });
        }
      }

      if (done && idx != null) closedSteps.add(idx);
      return {
        conversationId: rec.conversation_id || null,
        systemMessage: type === 'SYSTEM_MESSAGE',
      };
    }

    if (rec.event === 'result') {
      const denied = (rec.denied_actions || []).map(a => a.display_name || a.action).filter(Boolean);
      const error = rec.is_error || rec.error || (rec.status && rec.status !== 'SUCCESS')
        ? String((rec.error && rec.error.message) || rec.error || rec.message || `Antigravity ended as ${rec.status}`)
        : denied.length ? `Antigravity needs approval for: ${denied.join(', ')}. Open its own program to continue.` : null;
      if (!stepTextSent.size && typeof rec.response === 'string' && rec.response.trim()) {
        emit({ kind: 'text_delta', delta: rec.response.replace(/\n+$/, '') });
      }
      for (const [callId, t] of openTools) {
        emit({ kind: 'tool_end', callId, name: t.name, args: t.args, output: t.output || '', isError: !!error });
      }
      openTools.clear();
      return {
        done: true,
        conversationId: rec.conversation_id || null,
        error,
        hasDeniedActions: denied.length > 0,
        usage: rec.usage || null,
      };
    }

    return null;
  }

  function feedWalSnapshot(snap) {
    if (snap && Object.hasOwn(snap, 'step')) snap = snap.step;
    if (!snap || typeof snap !== 'object') return;
    const idx = typeof snap.idx === 'number' ? snap.idx : null;
    if (idx == null) return;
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
        openTools.set(callId, { idx, name, args: snap.rawArgs || {}, output: '' });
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

const FILE_WRITE_AGY_TOOLS = new Set([
  'write_file',
  'edit_file',
  'create_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
]);
const FILE_META_ARG_KEYS = [
  'Path', 'TargetFile', 'AbsolutePath', 'FilePath',
  'Overwrite', 'Append', 'EmptyFile',
  'StartLine', 'EndLine', 'AllowMultiple', 'ArtifactMetadata',
];

// Antigravity's stream-json `step_update` truncates string parameters at 512 chars
// (cutting Chattering's `show` widget HTML) and omits `Content`/`Target`/`Replacement`
// completely from `write_file`/`edit_file` (leaving only `Path`). Read the full
// call arguments and step result back from Antigravity's native SQLite `.db`.
function hydrateAgyToolEvent(ev, dbFile) {
  if (!ev || (ev.kind !== 'tool_start' && ev.kind !== 'tool_end') || !ev.callId || !dbFile) return ev;
  const nm = String(ev.name || '');
  const isChatteringMcp = nm === 'call_mcp_tool'
    || nm === 'show'
    || nm === 'mcp__chattering__show'
    || nm === 'artifact'
    || nm === 'mcp__chattering__artifact';
  const isFileWrite = FILE_WRITE_AGY_TOOLS.has(nm);
  if (!isChatteringMcp && !isFileWrite) return ev;
  if (!fs.existsSync(dbFile)) return ev;
  const full = agyTranscript.agyToolArgs(dbFile, '', ev.callId);
  if (!full || !full.args || typeof full.args !== 'object') return ev;
  if (isFileWrite) {
    const resultText = full.result || ev.output || '';
    const change = summarizeFileToolChange(full.tool || nm, full.args, resultText);
    if (!change && !full.result) return ev;
    const nextArgs = {};
    if (ev.args && typeof ev.args === 'object') {
      for (const k of FILE_META_ARG_KEYS) {
        if (ev.args[k] !== undefined) nextArgs[k] = ev.args[k];
      }
    }
    for (const k of FILE_META_ARG_KEYS) {
      if (full.args[k] !== undefined) nextArgs[k] = full.args[k];
    }
    return {
      ...ev,
      args: Object.keys(nextArgs).length ? nextArgs : ev.args,
      ...(change && change.diff ? { diff: change.diff } : {}),
      ...(change ? { diffStats: { add: change.add, del: change.del } } : {}),
      ...(!ev.output && full.result ? { output: full.result } : {}),
    };
  }
  if (nm === 'call_mcp_tool') {
    if (full.server !== 'chattering') return ev;
    return {
      ...ev,
      args: {
        ServerName: full.server,
        ToolName: full.tool,
        Arguments: full.args,
      },
    };
  }
  return { ...ev, args: full.args };
}

// Build a private per-run copy of `~/.gemini/config` so Chattering's hooks
// (`chattering-modes`, `chattering-live`, and optional `chattering-ask`) and
// MCP server run for THIS process without ever mutating the user's real `~/.gemini/config/hooks.json`.
function createPrivateGeminiConfigOverlay({ env, cacheRoot, enableAsk, enableAskQuestion, req = null }) {
  const appRoot = chatteringAppRoot();
  const modeHookScript = path.join(appRoot, 'harness', 'agy-mode-hook.js');
  const liveHookScript = path.join(appRoot, 'harness', 'agy-live-hook.js');
  const askHookScript = path.join(appRoot, 'harness', 'agy-ask-hook.js');
  const mcpScript = chatteringMcpScript();

  const overlayRoot = fs.mkdtempSync(path.join(cacheRoot, 'ch2-agy-cfg-'));
  fs.chmodSync(overlayRoot, 0o700);
  const realCfgDir = path.join(homeDir(env), '.gemini', 'config');

  // Copy existing top-level JSON/config files (preserving user's own MCP servers, settings, etc.)
  try {
    if (fs.existsSync(realCfgDir)) {
      for (const e of fs.readdirSync(realCfgDir, { withFileTypes: true })) {
        if (e.isFile()) {
          try { fs.copyFileSync(path.join(realCfgDir, e.name), path.join(overlayRoot, e.name)); } catch {}
        }
      }
    }
  } catch {}

  // Merge hooks.json safely inside the private overlay
  let hooksData = {};
  try {
    const p = path.join(overlayRoot, 'hooks.json');
    if (fs.existsSync(p)) hooksData = JSON.parse(fs.readFileSync(p, 'utf8')) || {};
  } catch { hooksData = {}; }
  if (!hooksData || typeof hooksData !== 'object' || Array.isArray(hooksData)) hooksData = {};

  hooksData['chattering-modes'] = agyInstructions.modesHookGroup(process.execPath, modeHookScript);
  hooksData['chattering-live'] = agyLive.hooksGroup(process.execPath, liveHookScript);

  if (enableAsk || enableAskQuestion) {
    const matcher = enableAsk
      ? [...MUTATING_AGY_TOOLS, 'ask_question'].join('|')
      : 'ask_question';
    hooksData['chattering-ask'] = {
      PreToolUse: [
        {
          matcher,
          hooks: [
            {
              type: 'command',
              command: `[ -z "$CHATTERING_AGY_ASK_SOCK" ] && echo '{"decision":"allow"}' || ${JSON.stringify(process.execPath)} ${JSON.stringify(askHookScript)}`,
              timeout: 3600,
            },
          ],
        },
      ],
    };
  }
  fs.writeFileSync(path.join(overlayRoot, 'hooks.json'), JSON.stringify(hooksData, null, 2) + '\n', { mode: 0o600 });

  // Ensure Chattering MCP server is present in the overlay when Chattering port/token is active
  if (mcpScript && (env.CHATTERING_PORT || env.CHATTERING_TOKEN || env.CHATTERING_TOKEN_FILE)) {
    let mcpData = {};
    try {
      const mp = path.join(overlayRoot, 'mcp_config.json');
      if (fs.existsSync(mp)) mcpData = JSON.parse(fs.readFileSync(mp, 'utf8')) || {};
    } catch { mcpData = {}; }
    if (!mcpData || typeof mcpData !== 'object' || Array.isArray(mcpData)) mcpData = {};
    mcpData.mcpServers = {
      ...(mcpData.mcpServers && typeof mcpData.mcpServers === 'object' ? mcpData.mcpServers : {}),
      chattering: {
        command: process.execPath,
        args: [mcpScript],
        env: chatteringMcpEnv(req, env),
      },
    };
    fs.writeFileSync(path.join(overlayRoot, 'mcp_config.json'), JSON.stringify(mcpData, null, 2) + '\n', { mode: 0o600 });
  }

  return {
    overlayRoot,
    targetDir: realCfgDir,
    cleanup: () => { try { fs.rmSync(overlayRoot, { recursive: true, force: true }); } catch {} },
  };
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
  const hasBwrap = !!findBwrap(env);
  if (req.accessMode === 'ask' && !hasBwrap) {
    return {
      abort: () => {},
      respondApproval: () => false,
      done: Promise.reject(Object.assign(
        new Error('Ask me first for Antigravity requires Linux bubblewrap (bwrap) to isolate per-run hooks.'),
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
    // Antigravity hard-truncates any single USER_INPUT wire message at 192,000 UTF-8 bytes.
    // Drop oldest handoff turns if multibyte expansion ever pushes the flattened prompt
    // past HARNESS_MAX_PROMPT_BYTES.agy (186,000 bytes) so the current user prompt at the
    // tail is NEVER chopped off.
    let turns = req.handoffTurns;
    let rendered = renderPromptWithHistory(turns, promptBody, 'Antigravity');
    while (turns.length > 1 && utf8ByteLength(rendered) > HARNESS_MAX_PROMPT_BYTES.agy) {
      turns = turns.slice(1);
      rendered = renderPromptWithHistory(turns, promptBody, 'Antigravity');
    }
    if (turns.length === 1 && utf8ByteLength(rendered) > HARNESS_MAX_PROMPT_BYTES.agy) {
      const reserve = utf8ByteLength(promptBody) + 1024;
      const maxTurnBytes = HARNESS_MAX_PROMPT_BYTES.agy - reserve;
      if (maxTurnBytes > 2048) {
        const trimmedTurn = { ...turns[0], text: Buffer.from(String(turns[0].text || ''), 'utf8').subarray(0, maxTurnBytes - 120).toString('utf8').replace(/\uFFFD$/, '') + '\n…[earlier turn trimmed to fit Antigravity 192KB step limit]' };
        rendered = renderPromptWithHistory([trimmedTurn], promptBody, 'Antigravity');
      } else {
        rendered = promptBody;
      }
    }
    promptBody = rendered;
  }

  const args = ['-p=', '--input-format', 'stream-json', '--output-format', 'stream-json', '--dangerously-skip-permissions'];
  if (req.nativeSessionId) args.push('--conversation', req.nativeSessionId);
  if (modelArg) args.push('--model', modelArg);
  if (effortArg) args.push('--effort', effortArg);

  const cacheRoot = env.XDG_CACHE_HOME || path.join(homeDir(env), '.cache');
  fs.mkdirSync(cacheRoot, { recursive: true, mode: 0o700 });

  // Live hook state folder (records exact model name & stop reason per OS account!)
  const liveDir = agyLiveStateDir(env);
  try { fs.mkdirSync(liveDir, { recursive: true, mode: 0o700 }); } catch {}

  let modeFile = null;
  let modeDir = null;
  const hasChatteringEnv = Boolean(env && (env.CHATTERING_PORT || env.CHATTERING_TOKEN || env.CHATTERING_TOKEN_FILE || req.modeStep));
  if (hasChatteringEnv) {
    try {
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

  const enableAsk = req.accessMode === 'ask';
  const enableAskQuestion = req.accessMode !== 'look' && hasBwrap && (enableAsk || hasChatteringEnv);
  const useOverlay = hasBwrap && (enableAsk || hasChatteringEnv);

  let cfgOverlay = null;
  let sockServer = null;
  let sockDir = null;
  let sockPath = null;
  const pendingApprovals = new Map(); // nativeRequestId -> { kind: 'permission'|'question', toolName, resolve }
  const sessionAllowedTools = new Set();

  if (useOverlay) {
    cfgOverlay = createPrivateGeminiConfigOverlay({
      env,
      cacheRoot,
      enableAsk,
      enableAskQuestion,
      req,
    });
  }

  const binds = accountBinds(account, env);
  if (cfgOverlay) {
    binds.push([cfgOverlay.overlayRoot, cfgOverlay.targetDir]);
  }

  if (enableAsk || enableAskQuestion) {
    // Keep Unix domain socket path strictly under 100 bytes (`UNIX_PATH_MAX` = 108 on Linux).
    const shortBase = cacheRoot.length <= 62 ? cacheRoot : os.tmpdir();
    sockDir = fs.mkdtempSync(path.join(shortBase, 'ch2a-'));
    fs.chmodSync(sockDir, 0o700);
    sockPath = path.join(sockDir, 'ask.sock');
  }

  const launch = wrapCommand(bin, args, {
    agentId: 'agy',
    cwd,
    access: req.accessMode === 'look' ? 'look' : 'full',
    binds,
    extraReadable: [staged.dir, modeDir, sockDir, liveDir, cfgOverlay && cfgOverlay.overlayRoot].filter(Boolean),
    extraWritable: [modeDir, sockDir, liveDir].filter(Boolean),
    env,
  });

  let child = null;
  let aborted = false;
  let settled = false;
  let walTimer = null;
  let forceCancel = null;
  const aborter = createAbortEscalator({
    getChild: () => child,
    isSettled: () => settled,
    signals: [
      { signal: 'SIGINT', delayMs: 0 },
      { signal: 'SIGTERM', delayMs: 1000 },
      { signal: 'SIGKILL', delayMs: 3000 },
    ],
    forceSettleDelayMs: 4000,
    onForceSettle: () => { if (forceCancel) forceCancel(); },
  });

  const done = new Promise((resolve, reject) => {
    const cleanupAll = () => {
      clearInterval(walTimer);
      aborter.cancel();
      if (aborted && child && isProcessGroupAlive(child)) {
        terminateProcessTree(child, {
          isSettled: () => !isProcessGroupAlive(child),
          signals: [
            { signal: 'SIGTERM', delayMs: 0 },
            { signal: 'SIGKILL', delayMs: 2000 },
          ],
          forceSettleDelayMs: 0,
        });
      }
      staged.cleanup();
      for (const [, p] of pendingApprovals) {
        try { p.resolve({ decision: 'deny', reason: 'Turn ended.' }); } catch {}
      }
      pendingApprovals.clear();
      if (sockServer) {
        try { sockServer.close(); } catch {}
        sockServer = null;
      }
      if (sockDir) {
        try { fs.rmSync(sockDir, { recursive: true, force: true }); } catch {}
        sockDir = null;
      }
      if (cfgOverlay) {
        cfgOverlay.cleanup();
        cfgOverlay = null;
      }
    };

    const startProcess = () => {
      if (aborted) {
        settled = true;
        cleanupAll();
        return resolve({
          status: 'cancelled',
          nativeSessionId: req.nativeSessionId || null,
          nativeSessionPath: null,
          altPaths: [],
          text: '',
          usage: null,
        });
      }
      try {
        child = spawn(launch.file, launch.args, {
          cwd,
          env: cleanChildEnv(env, {
            ...(modeFile ? { CHATTERING_MODE_FILE: modeFile } : {}),
            ...(liveDir ? { CHATTERING_AGY_LIVE: liveDir } : {}),
            ...(sockPath ? { CHATTERING_AGY_ASK_SOCK: sockPath } : {}),
            ...chatteringMcpEnv(req, env),
          }),
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: USE_PROCESS_GROUP,
        });
      } catch (e) {
        settled = true;
        cleanupAll();
        return reject(e);
      }

      let conversationId = req.nativeSessionId || null;
      let buf = '';
      let stderr = '';
      let finalText = '';
      let resultError = null;
      let resultDenied = false;
      let lastTurnHealth = null;
      let usage = null;

      const convDir = account === 'default'
        ? path.join(agyHome(env), 'conversations')
        : path.join(homeDir(env), '.gemini-accounts', account, 'conversations');

      let turnStartStepIdx = -1;
      if (conversationId) {
        const initDb = path.join(convDir, `${conversationId}.db`);
        if (fs.existsSync(initDb)) {
          try {
            const pre = agyTranscript.liveStep(initDb);
            if (pre && Number.isFinite(pre.steps) && pre.steps > 0) turnStartStepIdx = pre.steps - 1;
          } catch {}
        }
      }
      let lastWalUsageIdx = turnStartStepIdx;
      let lastWalContextTokens = 0;
      const emittedCheckpoints = new Set();
      let hasDbUsage = false;

      const emitWalTelemetry = snap => {
        if (!snap || typeof snap !== 'object') return;
        if (snap.checkpoint && snap.checkpoint.idx > turnStartStepIdx && !emittedCheckpoints.has(snap.checkpoint.idx)) {
          emittedCheckpoints.add(snap.checkpoint.idx);
          emit({
            kind: 'compaction',
            summary: snap.checkpoint.summary || 'Antigravity compacted earlier conversation steps.',
            beforeTokens: snap.checkpoint.beforeTokens || lastWalContextTokens || 0,
            stepIdx: snap.checkpoint.idx,
            preservedUserCount: (snap.checkpoint.preservedUserIntents || []).length,
            tasksCount: snap.checkpoint.tasksCount || 0,
            fileDiffsCount: snap.checkpoint.fileDiffsCount || 0,
            source: 'agy-checkpoint',
          });
        }
        if (snap.last && snap.last.idx > lastWalUsageIdx) {
          lastWalUsageIdx = snap.last.idx;
          const prevCtx = lastWalContextTokens > 0 ? lastWalContextTokens : null;
          lastWalContextTokens = snap.last.contextTokens || (snap.last.input + snap.last.cacheRead);
          const norm = normalizeUsage({
            contextTokens: lastWalContextTokens,
            contextWindow: snap.contextWindow || snap.last.contextWindow || 0,
            inputNew: snap.last.input,
            cacheRead: snap.last.cacheRead,
            cacheWrite: 0,
            output: snap.last.output,
            thinking: snap.last.thinking || 0,
            compacted: emittedCheckpoints.size > 0,
          }, { agentId: 'agy', modelId: snap.model || req.modelId, prevContextTokens: prevCtx, source: 'agy-db' });
          if (norm) {
            usage = norm;
            hasDbUsage = true;
            emit({ kind: 'usage', usage });
          }
        }
      };

      const finalizeDbTelemetry = () => {
        if (!conversationId) return;
        const dbFile = path.join(convDir, `${conversationId}.db`);
        if (!fs.existsSync(dbFile)) return;
        try {
          const tel = agyTranscript.readTurnTelemetry(dbFile, turnStartStepIdx);
          if (!tel) return;
          if (tel.turnHealth) lastTurnHealth = tel.turnHealth;
          for (const cp of tel.compactions || []) {
            if (!emittedCheckpoints.has(cp.stepIdx)) {
              emittedCheckpoints.add(cp.stepIdx);
              emit({
                kind: 'compaction',
                summary: cp.summary || 'Antigravity compacted earlier conversation steps.',
                beforeTokens: cp.beforeTokens || 0,
                afterTokens: cp.afterTokens || 0,
                stepIdx: cp.stepIdx,
                preservedUserCount: cp.preservedUserCount || 0,
                tasksCount: cp.tasksCount || 0,
                fileDiffsCount: cp.fileDiffsCount || 0,
                source: 'agy-checkpoint',
              });
            }
          }
          if (tel.usage) {
            const norm = normalizeUsage(tel.usage, {
              agentId: 'agy',
              modelId: (tel.genMeta && (tel.genMeta.concreteModel || tel.genMeta.model)) || req.modelId,
              source: 'agy-db',
            });
            if (norm) {
              usage = norm;
              hasDbUsage = true;
              emit({ kind: 'usage', usage });
            }
          }
        } catch {}
      };

      const resolveAgyPaths = cid => {
        if (!cid) return { sessionPath: null, altPaths: [] };
        return resolveRealAndAlt(path.join(convDir, `${cid}.db`));
      };

      const trackedSubagents = new Map(); // callId -> { callId, title, role, model, childId, lastStepCount, lastTool, lastSummary, failed }
      const knownChildIds = new Set();

      const bindChildIdIfUnassigned = cid => {
        if (!cid || knownChildIds.has(cid)) return;
        for (const sub of trackedSubagents.values()) {
          if (!sub.childId && !sub.failed) {
            sub.childId = cid;
            knownChildIds.add(cid);
            emit({
              kind: 'subagent_event',
              subagentId: sub.callId,
              parentCallId: sub.callId,
              title: sub.title,
              role: sub.role,
              model: sub.model,
              sessionId: cid,
              status: 'running',
            });
            return;
          }
        }
      };

      const discoverMissingChildIdsFromParentDb = () => {
        if (!conversationId) return;
        let needAny = false;
        for (const sub of trackedSubagents.values()) {
          if (!sub.childId && !sub.failed) { needAny = true; break; }
        }
        if (!needAny) return;
        const parentDb = path.join(convDir, `${conversationId}.db`);
        if (!fs.existsSync(parentDb)) return;
        try {
          const parsed = agyTranscript.parseAgyConversation(parentDb);
          const msgs = (parsed && parsed.messages) || [];
          for (let i = 0; i < msgs.length; i++) {
            const m = msgs[i];
            if (!m) continue;
            if (m.role === 'tool' && m.name === 'invoke_subagent') {
              const next = msgs[i + 1];
              const cid = extractSubagentIdFromText(next && next.text);
              if (cid) bindChildIdIfUnassigned(cid);
            } else if (m.role === 'assistant' && m.text) {
              const cid = extractSubagentIdFromText(m.text);
              if (cid) bindChildIdIfUnassigned(cid);
            }
          }
        } catch {}
      };

      const pollSubagents = ({ finalize = false, finalStatus = 'completed' } = {}) => {
        if (!trackedSubagents.size) return;
        discoverMissingChildIdsFromParentDb();
        const parentDb = conversationId ? path.join(convDir, `${conversationId}.db`) : null;
        const reportedSenders = (parentDb && fs.existsSync(parentDb))
          ? agyTranscript.subagentReportSenders(parentDb)
          : new Set();
        for (const sub of trackedSubagents.values()) {
          if (sub.failed) continue;
          let stepCount = sub.lastStepCount || 0;
          let lastTool = sub.lastTool || '';
          let lastSummary = sub.lastSummary || '';
          let childLive = null;
          if (sub.childId) {
            const childDb = path.join(convDir, `${sub.childId}.db`);
            if (fs.existsSync(childDb)) {
              try {
                childLive = agyTranscript.liveStep(childDb);
                if (childLive && Number.isFinite(childLive.steps)) stepCount = Math.max(stepCount, childLive.steps);
                const parsed = agyTranscript.parseAgyConversation(childDb);
                const msgs = (parsed && parsed.messages) || [];
                let toolSteps = 0;
                for (const m of msgs) {
                  if (!m) continue;
                  if (m.role === 'tool') {
                    toolSteps++;
                    const nm = String(m.name || 'tool').replace(/^mcp__chattering__/, '');
                    const brief = String(m.text || '').replace(/\s+/g, ' ').trim().slice(0, 120);
                    lastTool = brief ? `${nm}: ${brief}` : nm;
                  } else if (m.role === 'assistant' && m.text && String(m.text).trim()) {
                    lastSummary = String(m.text).replace(/\s+/g, ' ').trim().slice(0, 500);
                  }
                }
                if (toolSteps > stepCount) stepCount = toolSteps;
              } catch {}
            }
          }
          const prevStatus = sub.status || 'running';
          let nextStatus = prevStatus;
          if (finalize) {
            nextStatus = sub.completed ? 'completed' : finalStatus;
          } else if (sub.childId) {
            if (childLive && childLive.step) {
              nextStatus = 'running';
            } else if (reportedSenders.has(String(sub.childId).toLowerCase())) {
              nextStatus = 'completed';
            } else {
              nextStatus = 'running';
            }
          } else {
            nextStatus = 'running';
          }
          sub.status = nextStatus;
          sub.completed = nextStatus === 'completed';

          const changed = finalize
            || nextStatus !== prevStatus
            || stepCount !== sub.lastStepCount
            || lastTool !== sub.lastTool
            || lastSummary !== sub.lastSummary;
          if (changed) {
            sub.lastStepCount = stepCount;
            sub.lastTool = lastTool;
            sub.lastSummary = lastSummary;
            emit({
              kind: 'subagent_event',
              subagentId: sub.callId,
              parentCallId: sub.callId,
              title: sub.title,
              role: sub.role,
              model: sub.model,
              sessionId: sub.childId || null,
              stepCount: stepCount || undefined,
              toolSummary: lastTool || undefined,
              summary: lastSummary || undefined,
              status: nextStatus,
            });
          }
        }
      };

      const merger = createAgyStreamMerger(ev => {
        if (ev.kind === 'text_delta') {
          finalText += ev.delta;
          if (trackedSubagents.size) {
            const cid = extractSubagentIdFromText(finalText);
            if (cid) bindChildIdIfUnassigned(cid);
          }
        }
        if (ev.kind === 'subagent_event' && ev.subagentId) {
          const prev = trackedSubagents.get(ev.subagentId) || {
            callId: ev.subagentId,
            title: ev.title || 'Subagent',
            role: ev.role || 'subagent',
            model: ev.model || '',
            childId: null,
            lastStepCount: 0,
            lastTool: '',
            lastSummary: '',
            failed: false,
          };
          if (ev.title) prev.title = ev.title;
          if (ev.role) prev.role = ev.role;
          if (ev.model) prev.model = ev.model;
          if (ev.sessionId) { prev.childId = ev.sessionId; knownChildIds.add(ev.sessionId); }
          if (ev.status === 'failed') prev.failed = true;
          trackedSubagents.set(ev.subagentId, prev);
        }
        if (ev.kind === 'native_session' && ev.sessionId) {
          conversationId = ev.sessionId;
          const rp = resolveAgyPaths(conversationId);
          emit({ ...ev, sessionPath: rp.sessionPath, altPaths: rp.altPaths });
          return;
        }
        if ((ev.kind === 'tool_start' || ev.kind === 'tool_end') && conversationId) {
          const dbFile = path.join(convDir, `${conversationId}.db`);
          ev = hydrateAgyToolEvent(ev, dbFile);
        }
        emit(ev);
      });

      let walTick = 0;
      walTimer = setInterval(() => {
        if (!conversationId || settled || aborted) return;
        walTick++;
        const dbFile = path.join(convDir, `${conversationId}.db`);
        if (fs.existsSync(dbFile)) {
          try {
            const snap = agyTranscript.liveStep(dbFile);
            if (snap) {
              merger.feedWalSnapshot(snap);
              emitWalTelemetry(snap);
            }
          } catch {}
        }
        if (trackedSubagents.size && (walTick === 1 || walTick % 8 === 0)) {
          pollSubagents();
        }
      }, 150);
      if (walTimer.unref) walTimer.unref();

      const finish = (outcome, err) => {
        if (settled) return;
        settled = true;
        cleanupAll();
        if (err) reject(err);
        else resolve(outcome);
      };

      forceCancel = () => {
        pollSubagents({ finalize: true, finalStatus: 'failed' });
        const rp = resolveAgyPaths(conversationId);
        finish({
          status: 'cancelled',
          nativeSessionId: conversationId,
          nativeSessionPath: rp.sessionPath,
          altPaths: rp.altPaths,
          text: finalText.replace(/\n+$/, ''),
          usage,
        });
      };

      child.stderr.on('data', d => { stderr = (stderr + d.toString('utf8')).slice(-4000); });
      child.on('error', err => { if (aborted) forceCancel(); else finish(null, err); });
      child.stdin.on('error', err => { if (!aborted) finish(null, err); });

      const feedLine = line => {
        const info = merger.feedStreamLine(line);
        if (info && info.conversationId) conversationId = info.conversationId;
        if (info && info.usage) {
          // Prefer exact per-call DB telemetry over stream-json's cumulative result.usage;
          // keep stream-json usage normalized as fallback when no native DB is present.
          if (!hasDbUsage) {
            usage = normalizeUsage(info.usage, { agentId: 'agy', modelId: req.modelId, source: 'agy-stream' }) || info.usage;
            emit({ kind: 'usage', usage });
          }
        }
        if (info && info.error) {
          resultError = info.error;
          resultDenied = !!info.hasDeniedActions;
        }
        if (info && info.systemMessage && trackedSubagents.size) {
          pollSubagents();
        }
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

      child.on('close', code => {
        if (buf.trim()) feedLine(buf);
        finalizeDbTelemetry();
        // Upstream agy CLI (1.3.4) bug workaround: `printmode.buildResultOutput`
        // runs `steps.BuildJSONOutput` -> `steps.LastStepError` across the entire
        // conversation's steps (0..N) instead of just the current turn, never
        // stopping at USER_INPUT or completed PLANNER_RESPONSE boundaries. Once
        // any single transient ERROR_MESSAGE step exists in a conversation DB,
        // every subsequent turn emits `result.status = "ERROR"` with that stale
        // error even when the turn completed cleanly and `agy` exited 0 without
        // `AGY_ERROR:`. Only clear the stale error when the DB affirmatively
        // proves this turn finished with a completed PLANNER_RESPONSE after any
        // error step in this turn.
        if (
          resultError
          && !aborted
          && code === 0
          && !resultDenied
          && !/\bAGY_ERROR:/.test(stderr)
          && lastTurnHealth
          && lastTurnHealth.cleanCompletion
        ) {
          resultError = null;
        }
        const failedOrAborted = aborted || !!resultError || code !== 0;
        pollSubagents({ finalize: true, finalStatus: failedOrAborted ? 'failed' : 'completed' });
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

      const msg = JSON.stringify({ event: 'user', message: { role: 'user', content: [{ type: 'text', text: promptBody }] } }) + '\n';
      try { child.stdin.end(msg); } catch (e) { finish(null, e); }
    };

    if (!sockPath) {
      startProcess();
      return;
    }

    sockServer = net.createServer(conn => {
      let sbuf = '';
      conn.setEncoding('utf8');
      const replyDecision = obj => {
        try { conn.end(JSON.stringify(obj) + '\n'); } catch {}
      };
      conn.on('data', chunk => {
        sbuf += chunk;
        const nl = sbuf.indexOf('\n');
        if (nl < 0) return;
        const raw = sbuf.slice(0, nl);
        sbuf = '';
        let payload = {};
        try { payload = JSON.parse(raw) || {}; } catch {}
        const tc = payload.toolCall || {};
        const toolName = String(tc.name || '');
        const toolArgs = (tc.args && typeof tc.args === 'object') ? tc.args : {};

        if (toolName === 'ask_question') {
          const qs = Array.isArray(toolArgs.questions) ? toolArgs.questions : [];
          const firstQ = qs[0] || {};
          const opts = Array.isArray(firstQ.options) ? firstQ.options : [];
          const reqId = 'agy-q-' + crypto.randomBytes(4).toString('hex');
          const choices = opts.length
            ? opts.map(o => ({ id: String(o), label: String(o), effect: 'other', scope: 'once' }))
            : [
                { id: 'Proceed', label: 'Proceed', effect: 'allow', scope: 'once' },
                { id: 'Cancel', label: 'Cancel', effect: 'deny', scope: 'once' },
              ];
          pendingApprovals.set(reqId, { kind: 'question', toolName, resolve: replyDecision });
          emit({
            kind: 'approval_request',
            nativeRequestId: reqId,
            approvalKind: 'question',
            subject: firstQ.question || 'Antigravity asks for your input',
            detail: { questions: qs, allowFreeText: true },
            choices,
          });
          return;
        }

        if (!enableAsk || !MUTATING_AGY_TOOLS.has(toolName) || sessionAllowedTools.has(toolName)) {
          replyDecision({ decision: 'allow' });
          return;
        }

        const reqId = 'agy-p-' + crypto.randomBytes(4).toString('hex');
        const summary = summarizeArgs(toolName, toolArgs);
        pendingApprovals.set(reqId, { kind: 'permission', toolName, resolve: replyDecision });
        emit({
          kind: 'approval_request',
          nativeRequestId: reqId,
          approvalKind: 'permission',
          subject: summary ? `Allow Antigravity to run ${toolName}: ${summary}` : `Allow Antigravity to use ${toolName}`,
          detail: {
            toolName,
            command: toolArgs.CommandLine || '',
            input: toolArgs,
          },
          choices: [
            { id: 'allow_once', label: 'Allow once', effect: 'allow', scope: 'once' },
            { id: 'allow_session', label: `Allow ${toolName} this session`, effect: 'allow', scope: 'session' },
            { id: 'deny', label: 'Deny', effect: 'deny', scope: 'once' },
          ],
        });
      });
      conn.on('error', () => {});
    });

    sockServer.on('error', err => {
      settled = true;
      cleanupAll();
      reject(err);
    });
    sockServer.listen(sockPath, () => {
      try { fs.chmodSync(sockPath, 0o600); } catch {}
      startProcess();
    });
  });

  return {
    abort(opts = {}) {
      aborted = true;
      clearInterval(walTimer);
      for (const [, p] of pendingApprovals) {
        try { p.resolve({ decision: 'deny', reason: 'Stopped by user.' }); } catch {}
      }
      pendingApprovals.clear();
      aborter.trigger(opts);
    },
    respondApproval(nativeRequestId, choiceId, extra = {}) {
      const pending = pendingApprovals.get(String(nativeRequestId));
      if (!pending) return false;
      pendingApprovals.delete(String(nativeRequestId));

      if (pending.kind === 'question') {
        const freeText = typeof extra.freeText === 'string' && extra.freeText.trim() ? extra.freeText.trim() : null;
        const answer = freeText || String(choiceId);
        pending.resolve({
          decision: 'deny',
          reason: `The user answered your question in Chattering: "${answer}". Proceed directly using this answer without calling ask_question again.`,
        });
        return true;
      }

      const allow = choiceId === 'allow_once' || choiceId === 'allow_session';
      if (choiceId === 'allow_session' && pending.toolName) {
        sessionAllowedTools.add(pending.toolName);
      }
      pending.resolve(
        allow
          ? { decision: 'allow' }
          : { decision: 'deny', reason: 'Denied by user in Chattering.' }
      );
      return true;
    },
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
  hydrateAgyToolEvent,
  createPrivateGeminiConfigOverlay,
};
