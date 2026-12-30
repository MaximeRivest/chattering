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
const {
  renderPromptWithHistory,
  renderUserPartsAsBlocks,
  renderUserPartsIntoPrompt,
  splitLeadingInjectedContext,
  stripInjectedContextWrappers,
  summarizeToolBlock,
} = require('../../protocol/handoff.js');
const { HARNESS_MAX_PROMPT_BYTES, utf8ByteLength } = require('../../protocol/project-memory.js');
const { findBin, findBwrap, wrapCommand, cleanChildEnv, homeDir } = require('../sandbox.js');
const {
  CHATTERING_MCP_TOOLS,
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
const agyWireFilter = require('./agy-wire-filter.js');
const agyLive = require('../../../harness/agy-live.js');

const MODEL_CACHE_MS = 5 * 60 * 1000;
const USAGE_CACHE_MS = 3 * 60 * 1000;
const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];
// Safe fallback when resolving a model with a cold worker cache: no current
// Antigravity model exposes a `max` effort tier (highest is `xhigh`), so never
// pass `--effort max` unless the discovered model explicitly advertises it.
const COLD_FALLBACK_EFFORTS = ['low', 'medium', 'high', 'xhigh'];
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
  const fam = families.find(f => f && (f.id === familyId || Object.values(f.variantByEffort || {}).includes(familyId)));
  if (!fam) {
    const nativeEffort = mapEffortToNative(unifiedEffort, COLD_FALLBACK_EFFORTS);
    return { modelArg: familyId, effortArg: nativeEffort };
  }
  if (Array.isArray(fam.efforts) && fam.efforts.length) {
    const nativeEffort = mapEffortToNative(unifiedEffort, fam.efforts);
    const concrete = (fam.variantByEffort && fam.variantByEffort[nativeEffort]) || fam.defaultConcreteId || familyId;
    return { modelArg: concrete, effortArg: nativeEffort };
  }
  return { modelArg: fam.defaultConcreteId || familyId, effortArg: null };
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

    const hasWireHydration = agyWireFilter.canUseWireFilter({ bin, env });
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
        images: capabilitySupported(hasWireHydration ? 'agy-wire-inline-data' : 'agy-staged-files'),
        thinking: capabilitySupported('agy-wal-live'),
        look: hasBwrap ? capabilitySupported('bwrap-ro') : capabilityUnsupported('Just look mode needs Linux bubblewrap (bwrap).'),
        ask: hasBwrap
          ? capabilitySupported('agy-bwrap-pretool-hook')
          : capabilityUnsupported('Ask me first for Antigravity requires Linux bubblewrap (bwrap) to isolate per-run hooks.'),
        full: capabilitySupported('agy-stream-json'),
        nativeContinue: capabilitySupported('agy-conversation-db'),
        nativeFork: capabilityUnsupported('Branching creates a fresh Antigravity session caught up from Chattering Master Notebook.'),
        steer: capabilityUnsupported('Antigravity waits for the active turn and subagents to finish before reading the next message.'),
        wireHydration: hasWireHydration
          ? capabilitySupported('agy-wire-hydration')
          : capabilityUnsupported('Wire context hydration requires mitmdump and a local interception CA.'),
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

// Compute incremental thinking delta from either full text or a legacy
// `…`-prefixed tail snapshot without ever re-emitting already-sent text.
function computeThinkingDelta(prev, next) {
  if (!next || typeof next !== 'string') return { delta: '', nextSent: prev };
  if (!prev) return { delta: next, nextSent: next };
  if (next.startsWith(prev)) {
    return { delta: next.slice(prev.length), nextSent: next };
  }
  if (next.startsWith('\u2026')) {
    const tailBody = next.slice(1);
    const maxOverlap = Math.min(prev.length, tailBody.length);
    for (let len = maxOverlap; len >= 16; len--) {
      if (prev.endsWith(tailBody.slice(0, len))) {
        const delta = tailBody.slice(len);
        return { delta, nextSent: prev + delta };
      }
    }
    return { delta: '', nextSent: prev };
  }
  return { delta: '', nextSent: prev };
}

// High-water-marked multi-stream translator (pure, unit-testable!).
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

function cleanWireToolName(name) {
  return String(name || '')
    .replace(/^default_api:/, '')
    .replace(/^mcp__chattering__/, '')
    .replace(/^mcp_chattering_/, '')
    .trim();
}

function normWireToolName(name) {
  return cleanWireToolName(name).toLowerCase();
}

function prepareWireToolPayload(rawName, rawArgs) {
  const name = cleanWireToolName(rawName) || String(rawName || 'tool');
  const argsObj = (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) ? rawArgs : {};
  const isFileWrite = FILE_WRITE_AGY_TOOLS.has(name);
  if (isFileWrite) {
    const change = summarizeFileToolChange(name, argsObj, '');
    const compact = {};
    for (const k of FILE_META_ARG_KEYS) {
      if (argsObj[k] !== undefined) compact[k] = argsObj[k];
    }
    if (argsObj.path !== undefined && compact.Path === undefined) compact.path = argsObj.path;
    if (argsObj.file_path !== undefined && compact.Path === undefined) compact.file_path = argsObj.file_path;
    return {
      name,
      isFileWrite: true,
      args: Object.keys(compact).length ? compact : argsObj,
      summary: summarizeArgs(name, argsObj),
      diff: change && change.diff ? change.diff : undefined,
      diffStats: change ? { add: change.add, del: change.del } : undefined,
    };
  }
  return {
    name,
    isFileWrite: false,
    args: argsObj,
    summary: summarizeArgs(name, argsObj),
    diff: undefined,
    diffStats: undefined,
  };
}

// Combines:
//   1. Real-time SSE wire tap from `agy-wire-filter` (`feedWireEvent`) when active
//   2. Fast `agy --output-format stream-json` stdout (`feedStreamLine`)
//   3. 150ms SQLite `.db` / `.db-wal` incremental poller (`feedDbSteps` / legacy
//      `feedWalSnapshot` / `opts.readStepThinking`), which also bypasses `agy`'s
//      sequential `stream-json` cursor when an earlier `run_command` is backgrounded.
function createAgyStreamMerger(emit, opts = {}) {
  const readStepThinking = typeof opts.readStepThinking === 'function' ? opts.readStepThinking : null;
  let highWaterIdx = -1;
  const closedSteps = new Set();
  const closedTools = new Set();      // callId -> already emitted tool_end
  const toolCallIdByIdx = new Map();  // stepIdx -> callId (shared across stream-json & DB)
  const stepTextSent = new Map();     // idx -> chars emitted from stream-json or DB
  const stepThinkingSent = new Map(); // idx -> text emitted from WAL / stream / DB backfill
  const openTools = new Map();        // callId -> { idx, name, args, output, diff, diffStats, backgrounded }
  const pendingWireTools = [];        // FIFO [{ wireCallId, name, normName, isFileWrite, args, summary, diff, diffStats }]
  let sawWireSse = false;
  let wireCallThoughtChars = 0;
  let lastContentKind = null;

  function emitTracked(ev) {
    if (ev && (ev.kind === 'thinking_delta' || ev.kind === 'text_delta' || ev.kind === 'tool_start' || ev.kind === 'tool_end')) {
      lastContentKind = ev.kind;
    }
    emit(ev);
  }

  function markStep(idx) {
    if (typeof idx === 'number' && idx > highWaterIdx) highWaterIdx = idx;
  }

  function hasEarlierOpenTool(stepIdx) {
    if (typeof stepIdx !== 'number') return false;
    for (const cur of openTools.values()) {
      if (cur && typeof cur.idx === 'number' && cur.idx < stepIdx) return true;
    }
    return false;
  }

  function markOpenToolsBackgroundedBefore(modelStepIdx) {
    if (typeof modelStepIdx !== 'number') return;
    for (const [cid, cur] of openTools) {
      if (cur && typeof cur.idx === 'number' && cur.idx < modelStepIdx && !cur.backgrounded) {
        cur.backgrounded = true;
        emitTracked({ kind: 'tool_update', callId: cid, phase: 'background' });
      }
    }
  }

  function markToolBackgrounded(callId) {
    const cur = openTools.get(callId);
    if (cur && !cur.backgrounded) {
      cur.backgrounded = true;
      emitTracked({ kind: 'tool_update', callId, phase: 'background' });
    }
  }

  function wireArgMatches(wireVal, stepVal) {
    if (wireVal == null || stepVal == null) return false;
    const w = String(wireVal);
    const s = String(stepVal);
    if (!w || !s) return false;
    if (w === s) return true;
    if (s.endsWith('…') && s.length > 8 && w.startsWith(s.slice(0, -1))) return true;
    return false;
  }

  function consumeWireToolMatch(toolName, stepArgs, nativeCallId = null) {
    if (!pendingWireTools.length) return null;
    const targetNorm = normWireToolName(toolName);
    let idx = -1;
    if (nativeCallId) {
      idx = pendingWireTools.findIndex(w => w.wireCallId === nativeCallId);
    }
    if (idx < 0) {
      const candidates = [];
      for (let i = 0; i < pendingWireTools.length; i++) {
        if (pendingWireTools[i].normName === targetNorm) candidates.push(i);
      }
      if (!candidates.length) return null;
      idx = candidates[0];
      if (candidates.length > 1 && stepArgs && typeof stepArgs === 'object' && !Array.isArray(stepArgs)) {
        const matchKeys = ['CommandLine', 'Path', 'TargetFile', 'AbsolutePath', 'FilePath', 'StartLine', 'Prompt', 'TaskId'];
        const activeKeys = matchKeys.filter(k => stepArgs[k] !== undefined && stepArgs[k] !== '');
        if (activeKeys.length) {
          const exact = candidates.find(ci => {
            const wa = pendingWireTools[ci].args || {};
            return activeKeys.every(k => wa[k] === undefined || wireArgMatches(wa[k], stepArgs[k]))
              && activeKeys.some(k => wireArgMatches(wa[k], stepArgs[k]));
          });
          if (exact !== undefined) idx = exact;
        }
      }
    }
    if (idx < 0) return null;
    const match = pendingWireTools.splice(idx, 1)[0];
    const base = (stepArgs && typeof stepArgs === 'object' && !Array.isArray(stepArgs)) ? stepArgs : {};
    let mergedArgs;
    if (match.isFileWrite) {
      mergedArgs = {};
      for (const k of FILE_META_ARG_KEYS) {
        if (base[k] !== undefined) mergedArgs[k] = base[k];
      }
      if (match.args && typeof match.args === 'object') {
        for (const [k, v] of Object.entries(match.args)) {
          if (v !== undefined) mergedArgs[k] = v;
        }
      }
      if (!Object.keys(mergedArgs).length) mergedArgs = base;
    } else {
      mergedArgs = {
        ...base,
        ...(match.args && typeof match.args === 'object' ? match.args : {}),
      };
    }
    return {
      wireCallId: match.wireCallId,
      args: mergedArgs,
      summary: match.summary || summarizeArgs(toolName, mergedArgs),
      diff: match.diff,
      diffStats: match.diffStats,
    };
  }

  function startToolStep({ idx = null, callId, toolName, rawArgs = {}, fallbackSummary = '', nativeCallId = null }) {
    if (!toolName || !callId) return null;
    if ((idx != null && closedSteps.has(idx)) || closedTools.has(callId)) return null;
    if (openTools.has(callId)) return openTools.get(callId);

    const wireMatch = consumeWireToolMatch(toolName, rawArgs, nativeCallId);
    let args;
    let summary;
    let diff;
    let diffStats;
    if (wireMatch) {
      args = wireMatch.args;
      summary = wireMatch.summary || fallbackSummary || summarizeArgs(toolName, args);
      diff = wireMatch.diff;
      diffStats = wireMatch.diffStats;
    } else if (FILE_WRITE_AGY_TOOLS.has(cleanWireToolName(toolName)) && rawArgs && typeof rawArgs === 'object' && Object.keys(rawArgs).length > 0) {
      const prep = prepareWireToolPayload(toolName, rawArgs);
      args = prep.args;
      summary = prep.summary || fallbackSummary || summarizeArgs(toolName, args);
      diff = prep.diff;
      diffStats = prep.diffStats;
    } else {
      args = (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) ? rawArgs : {};
      summary = fallbackSummary || summarizeArgs(toolName, args);
    }

    if (idx != null) toolCallIdByIdx.set(idx, callId);
    const entry = {
      idx,
      name: toolName,
      args,
      output: '',
      diff,
      diffStats,
      backgrounded: false,
    };
    openTools.set(callId, entry);
    emitTracked({
      kind: 'tool_start',
      callId,
      ...(wireMatch ? { tempCallId: wireMatch.wireCallId } : {}),
      name: toolName,
      args,
      summary,
      ...(diff ? { diff } : {}),
      ...(diffStats ? { diffStats } : {}),
    });
    if (toolName === 'invoke_subagent') {
      emitTracked({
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
    return entry;
  }

  function updateToolOutput(callId, out) {
    if (!out) return;
    const cur = openTools.get(callId);
    const text = String(out);
    if (cur && text !== cur.output) {
      cur.output = text;
      emitTracked({ kind: 'tool_update', callId, output: cur.output });
    }
  }

  function finishToolStep({ idx = null, callId, toolName, out = '', isError = false }) {
    if (!callId) return;
    if ((idx != null && closedSteps.has(idx)) || closedTools.has(callId)) return;
    const cur = openTools.get(callId) || { name: toolName || 'tool', args: {}, output: '' };
    openTools.delete(callId);
    closedTools.add(callId);
    if (idx != null) closedSteps.add(idx);
    const finalOut = String(out || cur.output || '');
    if (cur.name === 'invoke_subagent') {
      const childId = extractSubagentIdFromText(finalOut);
      // invoke_subagent is asynchronous: tool_end only means the subagent launched,
      // NOT that it finished. Keep status 'running' while its background DB runs.
      emitTracked({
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
    emitTracked({
      kind: 'tool_end',
      callId,
      name: cur.name,
      args: cur.args,
      output: finalOut,
      isError: Boolean(isError),
      ...(cur.diff ? { diff: cur.diff } : {}),
      ...(cur.diffStats ? { diffStats: cur.diffStats } : {}),
    });
  }

  function backfillStepThinking(idx) {
    if (sawWireSse || !readStepThinking || idx == null || closedSteps.has(idx) || stepTextSent.has(idx)) return;
    let full = '';
    try { full = readStepThinking(idx) || ''; } catch { return; }
    if (!full) return;
    const prev = stepThinkingSent.get(idx) || '';
    const { delta, nextSent } = computeThinkingDelta(prev, full);
    if (delta) {
      stepThinkingSent.set(idx, nextSent);
      emitTracked({ kind: 'thinking_delta', delta });
    }
  }

  function feedWireEvent(ev) {
    if (!ev || typeof ev !== 'object') return;
    if (ev.type === 'wire_request_start') {
      emitTracked({ kind: 'activity_hint', phase: 'request', model: ev.model || '' });
      return;
    }
    if (ev.type === 'sse_start') {
      sawWireSse = true;
      wireCallThoughtChars = 0;
      emitTracked({ kind: 'activity_hint', phase: 'buffering' });
      return;
    }
    if (ev.type === 'sse_keepalive') {
      sawWireSse = true;
      emitTracked({ kind: 'activity_hint', phase: 'buffering', keepalive: true });
      return;
    }
    if (ev.type === 'sse_end') {
      sawWireSse = true;
      emitTracked({ kind: 'activity_hint', phase: 'idle' });
      return;
    }
    if (ev.type === 'thought' && typeof ev.text === 'string' && ev.text.length > 0) {
      sawWireSse = true;
      if (wireCallThoughtChars === 0 && lastContentKind === 'thinking_delta') {
        emitTracked({ kind: 'thinking_delta', delta: '\n\n' });
      }
      wireCallThoughtChars += ev.text.length;
      emitTracked({ kind: 'thinking_delta', delta: ev.text });
      return;
    }
    if (ev.type === 'tool_args_delta' && ev.callId) {
      sawWireSse = true;
      const cleanName = cleanWireToolName(ev.name) || String(ev.name || 'tool');
      const normName = normWireToolName(cleanName);
      let entry = pendingWireTools.find(w => w.wireCallId === ev.callId);
      if (!entry) {
        entry = {
          wireCallId: ev.callId,
          name: cleanName,
          normName,
          isFileWrite: FILE_WRITE_AGY_TOOLS.has(cleanName),
          args: {},
          summary: '',
          diff: undefined,
          diffStats: undefined,
        };
        pendingWireTools.push(entry);
      } else if (cleanName && entry.name === 'tool') {
        entry.name = cleanName;
        entry.normName = normName;
        entry.isFileWrite = FILE_WRITE_AGY_TOOLS.has(cleanName);
      }
      emitTracked({
        kind: 'tool_args_delta',
        callId: ev.callId,
        name: entry.name,
        rawArgs: typeof ev.rawArgs === 'string' ? ev.rawArgs : '',
        phase: ev.phase || 'args',
      });
      return;
    }
    if (ev.type === 'wire_tool_call' && ev.callId && ev.name) {
      sawWireSse = true;
      const prep = prepareWireToolPayload(ev.name, ev.args);
      const normName = normWireToolName(prep.name);
      let entry = pendingWireTools.find(w => w.wireCallId === ev.callId);
      if (!entry) {
        entry = { wireCallId: ev.callId };
        pendingWireTools.push(entry);
      }
      entry.name = prep.name;
      entry.normName = normName;
      entry.isFileWrite = prep.isFileWrite;
      entry.args = prep.args;
      entry.summary = prep.summary;
      entry.diff = prep.diff;
      entry.diffStats = prep.diffStats;
      emitTracked({
        kind: 'tool_args_delta',
        callId: ev.callId,
        name: prep.name,
        args: prep.args,
        ...(prep.summary ? { summary: prep.summary } : {}),
        ...(prep.diff ? { diff: prep.diff } : {}),
        ...(prep.diffStats ? { diffStats: prep.diffStats } : {}),
        phase: 'ready',
      });
    }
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
      if (cid) emitTracked({ kind: 'native_session', sessionId: cid });
      return { conversationId: cid };
    }

    if (rec.event === 'step_update') {
      const idx = typeof rec.step_index === 'number' ? rec.step_index : null;
      const type = String(rec.step_type || rec.type || '').toUpperCase();
      if (idx != null) markStep(idx);

      // Already closed (for example via incremental DB polling while stream-json
      // was head-of-line blocked behind a backgrounded run_command): ignore replay.
      if (idx != null && closedSteps.has(idx)) {
        return {
          conversationId: rec.conversation_id || null,
          systemMessage: type === 'SYSTEM_MESSAGE',
        };
      }

      const status = String(rec.state || rec.status || '').toUpperCase();
      const done = ['DONE', 'COMPLETED', 'ERROR', 'FAILED', 'CANCELED', 'CANCELLED'].includes(status);
      const streamDelta = rec.text_delta ?? rec.delta;
      const toolInfo = rec.tool_info || {};
      const toolName = rec.tool_name || toolInfo.name || rec.toolName || (rec.tool && rec.tool.name) || null;
      const isPlannerStep = !toolName && (type.includes('PLANNER') || type.includes('AGENT') || type.includes('ASSISTANT') || !type);

      if (isPlannerStep && idx != null) {
        markOpenToolsBackgroundedBefore(idx);
      }

      if (!sawWireSse && typeof rec.thinking_delta === 'string' && rec.thinking_delta.length > 0) {
        if (idx != null) stepThinkingSent.set(idx, (stepThinkingSent.get(idx) || '') + rec.thinking_delta);
        emitTracked({ kind: 'thinking_delta', delta: rec.thinking_delta });
      } else if (!sawWireSse && typeof rec.thinking === 'string' && rec.thinking.length > 0) {
        const prev = idx != null ? (stepThinkingSent.get(idx) || '') : '';
        const { delta, nextSent } = computeThinkingDelta(prev, rec.thinking);
        if (delta) {
          if (idx != null) stepThinkingSent.set(idx, nextSent);
          emitTracked({ kind: 'thinking_delta', delta });
        }
      }

      if (typeof streamDelta === 'string' && streamDelta.length > 0) {
        const delta = done && streamDelta === '\n' ? '' : streamDelta;
        if (delta) {
          backfillStepThinking(idx);
          if (idx != null) stepTextSent.set(idx, (stepTextSent.get(idx) || 0) + delta.length);
          emitTracked({ kind: 'text_delta', delta });
        }
      } else if (typeof rec.text === 'string' && rec.text.length > 0 && isPlannerStep) {
        const prevLen = idx != null ? (stepTextSent.get(idx) || 0) : 0;
        if (rec.text.length > prevLen) {
          backfillStepThinking(idx);
          const slice = rec.text.slice(prevLen);
          if (idx != null) stepTextSent.set(idx, rec.text.length);
          emitTracked({ kind: 'text_delta', delta: slice });
        }
      }

      const callId = (idx != null && toolCallIdByIdx.get(idx))
        || rec.call_id
        || rec.tool_call_id
        || (idx != null ? `agy_s${idx}` : null);
      if (toolName && callId) {
        const rawStepArgs = toolInfo.parameters || rec.tool_args || rec.args || (rec.tool && rec.tool.args) || {};
        startToolStep({ idx, callId, toolName, rawArgs: rawStepArgs });
        const toolError = toolInfo.error || rec.error;
        const out = toolInfo.output || rec.tool_output || rec.output || rec.stdout || (toolError && (toolError.message || String(toolError))) || '';
        if (out) updateToolOutput(callId, out);
        if (done) {
          const isError = status === 'ERROR' || status === 'FAILED' || !!toolError || !!rec.is_error;
          finishToolStep({ idx, callId, toolName, out, isError });
        }
      }

      if (done && idx != null) {
        if (isPlannerStep) backfillStepThinking(idx);
        closedSteps.add(idx);
      }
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
        emitTracked({ kind: 'text_delta', delta: rec.response.replace(/\n+$/, '') });
      }
      for (const [callId, t] of [...openTools.entries()]) {
        finishToolStep({ idx: t.idx, callId, toolName: t.name, out: t.output || '', isError: !!error });
      }
      openTools.clear();
      // Close any unmatched wire_tool_call previews (e.g. denied/cancelled before step_update)
      // so no ghost `preparing…` block lingers after the turn ends.
      for (const w of pendingWireTools) {
        if (closedTools.has(w.wireCallId)) continue;
        closedTools.add(w.wireCallId);
        emitTracked({
          kind: 'tool_end',
          callId: w.wireCallId,
          name: w.name,
          args: w.args || {},
          output: '',
          isError: !!error,
        });
      }
      pendingWireTools.length = 0;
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

  function feedDbSteps(steps) {
    let hasSystemMessage = false;
    if (!Array.isArray(steps) || !steps.length) return { hasSystemMessage };
    for (const s of steps) {
      if (!s || typeof s !== 'object' || typeof s.idx !== 'number') continue;
      const idx = s.idx;
      markStep(idx);
      if (closedSteps.has(idx)) continue;

      if (s.kind === 'system') {
        hasSystemMessage = true;
        if (s.done) closedSteps.add(idx);
        continue;
      }
      if (s.kind === 'user' || s.kind === 'checkpoint' || s.kind === 'error') {
        if (s.done) closedSteps.add(idx);
        continue;
      }

      if (s.kind === 'model') {
        markOpenToolsBackgroundedBefore(idx);
        if (!sawWireSse && typeof s.think === 'string' && s.think) {
          const prev = stepThinkingSent.get(idx) || '';
          const { delta, nextSent } = computeThinkingDelta(prev, s.think);
          if (delta) {
            stepThinkingSent.set(idx, nextSent);
            emitTracked({ kind: 'thinking_delta', delta });
          }
        }
        const blocked = hasEarlierOpenTool(idx);
        const rawText = typeof s.text === 'string' ? s.text : '';
        const cleanText = s.done ? rawText.replace(/\n+$/, '') : rawText;
        if (cleanText && (blocked || (s.done && !(stepTextSent.get(idx) > 0) && idx < highWaterIdx))) {
          const prevLen = stepTextSent.get(idx) || 0;
          if (cleanText.length > prevLen) {
            const slice = cleanText.slice(prevLen);
            stepTextSent.set(idx, cleanText.length);
            emitTracked({ kind: 'text_delta', delta: slice });
          }
        }
        if (s.done) {
          const sentAllText = !cleanText || (stepTextSent.get(idx) || 0) >= cleanText.length;
          if (!cleanText || blocked || sentAllText) {
            closedSteps.add(idx);
          }
        }
        continue;
      }

      if (s.kind === 'tool' && s.name) {
        const callId = toolCallIdByIdx.get(idx) || `agy_s${idx}`;
        startToolStep({
          idx,
          callId,
          toolName: s.name,
          rawArgs: s.args || {},
          nativeCallId: s.nativeCallId || null,
        });
        if (!s.done) {
          if (s.isBackgroundStub) markToolBackgrounded(callId);
          else if (s.result) updateToolOutput(callId, s.result);
        } else {
          const finalOut = (s.result && !s.isBackgroundStub) ? s.result : (s.error || '');
          finishToolStep({
            idx,
            callId,
            toolName: s.name,
            out: finalOut,
            isError: Boolean(s.isError),
          });
        }
      }
    }
    return { hasSystemMessage };
  }

  function feedWalSnapshot(snap) {
    if (snap && Object.hasOwn(snap, 'step')) snap = snap.step;
    if (!snap || typeof snap !== 'object') return;
    const idx = typeof snap.idx === 'number' ? snap.idx : null;
    if (idx == null) return;
    if (idx < highWaterIdx || closedSteps.has(idx)) return;
    markStep(idx);

    if (!sawWireSse) {
      const thinking = (typeof snap.thinkFull === 'string' && snap.thinkFull) ? snap.thinkFull : (snap.think ?? snap.thinking);
      if (thinking && typeof thinking === 'string') {
        const prev = stepThinkingSent.get(idx) || '';
        const { delta, nextSent } = computeThinkingDelta(prev, thinking);
        if (delta) {
          stepThinkingSent.set(idx, nextSent);
          emitTracked({ kind: 'thinking_delta', delta });
        }
      }
    }

    const output = snap.out ?? snap.output;
    if (snap.tool && output) {
      const callId = toolCallIdByIdx.get(idx) || `agy_s${idx}`;
      const name = snap.rawName || snap.tool.name || snap.tool;
      startToolStep({
        idx,
        callId,
        toolName: name,
        rawArgs: snap.rawArgs || {},
        fallbackSummary: (snap.tool && snap.tool.summary) || snap.summary || '',
      });
      updateToolOutput(callId, output);
    }
  }

  return { feedStreamLine, feedWalSnapshot, feedDbSteps, feedWireEvent };
}

// Antigravity's stream-json `step_update` truncates string parameters at 512 chars
// (cutting Chattering's `show` widget HTML and long `run_command` scripts) and omits
// `Content`/`Target`/`Replacement` completely from `write_file`/`edit_file` (leaving
// only `Path`). Read the full call arguments and step result back from Antigravity's
// native SQLite `.db`.
function hydrateAgyToolEvent(ev, dbFile) {
  if (!ev || (ev.kind !== 'tool_start' && ev.kind !== 'tool_end') || !ev.callId || !dbFile) return ev;
  const nm = String(ev.name || '');
  const isChatteringMcp = nm === 'call_mcp_tool'
    || nm === 'show'
    || nm === 'mcp__chattering__show'
    || nm === 'artifact'
    || nm === 'mcp__chattering__artifact';
  const isFileWrite = FILE_WRITE_AGY_TOOLS.has(nm);
  const isRunCommand = nm === 'run_command';
  if (!isChatteringMcp && !isFileWrite && !isRunCommand) return ev;
  if (!fs.existsSync(dbFile)) return ev;
  const full = agyTranscript.agyToolArgs(dbFile, '', ev.callId);
  if (!full || !full.args || typeof full.args !== 'object') return ev;
  if (isRunCommand) {
    const mergedArgs = {
      ...(ev.args && typeof ev.args === 'object' ? ev.args : {}),
      ...full.args,
    };
    const nextSummary = summarizeArgs(nm, mergedArgs) || ev.summary || '';
    return {
      ...ev,
      args: mergedArgs,
      ...(nextSummary ? { summary: nextSummary } : {}),
      ...(ev.kind === 'tool_end' && !ev.output && full.result ? { output: full.result } : {}),
    };
  }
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

// Read the tail of an Antigravity `task-<stepIndex>.log` file in O(1) memory.
// Returns `{ size, text }` when the file has new bytes compared to `prevSize`,
// or `null` when missing, empty, or unchanged.
function readTaskLogTail(logPath, prevSize = -1, maxBytes = 24 * 1024) {
  let st;
  try { st = fs.statSync(logPath); } catch { return null; }
  if (!st.isFile() || st.size <= 0 || st.size === prevSize) return null;
  const start = Math.max(0, st.size - maxBytes);
  const len = st.size - start;
  const buf = Buffer.allocUnsafe(len);
  let fd;
  try {
    fd = fs.openSync(logPath, 'r');
    const n = fs.readSync(fd, buf, 0, len, start);
    let text = buf.subarray(0, n).toString('utf8');
    // If we sliced into the middle of a line/UTF-8 sequence, drop the partial first line.
    if (start > 0) {
      const nl = text.indexOf('\n');
      if (nl >= 0 && nl < 256) text = text.slice(nl + 1);
    }
    return { size: st.size, text };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
  }
}

function stepIndexFromCallId(callId) {
  const m = String(callId || '').match(/^agy_s(\d+)$/);
  return m ? Number(m[1]) : null;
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

// Antigravity CLI scans the entire USER_INPUT text for slash commands (/goal,
// /plan, /boost, /browser, etc.) unless `--disable-slash-commands` is passed.
// Injected context wrappers (`<project_memory>`, `<attached_*>`, handoff history)
// frequently quote slash-command names (e.g. "a Chattering-owned /goal loop"),
// which would otherwise hijack ordinary turns into `/goal` mode and emit
// `<!-- GOAL_COMPLETE -->`.
const SLASH_CMD_RE = /(?:^|\s)\/[a-z][a-z0-9_-]*(?=$|\s|[.,!?:;)])/i;
const INJECTED_WRAPPER_RE = /<(project_memory|earlier_user_messages|attached_context|attached_file|attached_note|parallel_answers_context|pasted_text)\b[^>]*>[\s\S]*?<\/\1>|<!--\s*chattering-v2-history\s*-->[\s\S]*?<!--\s*\/chattering-v2-history\s*-->/g;

function hasExplicitUserSlashCommand(promptText) {
  const userOnly = stripInjectedContextWrappers(promptText);
  return SLASH_CMD_RE.test(userOnly);
}

function neutralizeInjectedSlashCommands(promptBody) {
  return String(promptBody || '').replace(INJECTED_WRAPPER_RE, block =>
    block.replace(/(^|\s)\/([a-z][a-z0-9_-]*)(?=$|\s|[.,!?:;)])/gi, '$1/\u200B$2')
  );
}

const CHATTERING_MCP_TOOL_SET = new Set(CHATTERING_MCP_TOOLS);
const SKIP_THOUGHT_SIGNATURE = 'skip_thought_signature_validator';
const MAX_MAPPED_AGY_TOOLS_PER_TURN = 24;
const MAX_MAPPED_AGY_TOOL_OUTPUT_CHARS = 8000;
const MAX_MAPPED_AGY_TOOL_ARG_CHARS = 12000;

function clipToolOutputForWire(raw, max = MAX_MAPPED_AGY_TOOL_OUTPUT_CHARS) {
  const s = String(raw == null ? '' : raw);
  if (s.length <= max) return s;
  const head = Math.floor(max * 0.58);
  const tail = Math.max(120, max - head - 48);
  const omitted = s.length - head - tail;
  return `${s.slice(0, head)}\n… (${omitted.toLocaleString()} chars omitted) …\n${s.slice(-tail)}`;
}

// Map canonical cross-harness core tools to Antigravity's exact declared tool schemas.
// Returns `{ name, args }` ONLY when the mapping is exact and schema-valid; returns null
// for harness-exclusive tools (WebSearch, TodoWrite, apply_patch, custom MCPs, or oversized
// write/edit payloads) so we never forge undeclared tools or malformed args.
function mapToolBlockToAgyCall(block) {
  if (!block || typeof block !== 'object') return null;
  const rawName = String(block.name || '').trim();
  const low = rawName.toLowerCase();
  const args = (block.args && typeof block.args === 'object') ? block.args : {};

  // 1. Shell commands -> run_command
  if (/^(bash|shell|exec_command|run_command|local_shell|shell_command)$/.test(low)) {
    const cmd = args.CommandLine || args.command || args.cmd || '';
    if (typeof cmd !== 'string' || !cmd.trim() || cmd.length > MAX_MAPPED_AGY_TOOL_ARG_CHARS) return null;
    const summary = String(args.toolSummary || block.summary || 'Run command').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Run command';
    return {
      name: 'run_command',
      args: {
        CommandLine: cmd,
        WaitMsBeforeAsync: 5000,
        toolSummary: summary,
      },
    };
  }

  // 2. File reads -> read_file
  if (/^(read|read_file|view_file)$/.test(low)) {
    const p = args.Path || args.path || args.file_path || args.TargetFile || '';
    if (typeof p !== 'string' || !p.trim()) return null;
    const startLine = Number(args.StartLine ?? args.start_line ?? args.offset);
    const endLine = Number(args.EndLine ?? args.end_line);
    const limit = Number(args.limit);
    const out = { Path: p };
    if (Number.isInteger(startLine) && startLine > 0) out.StartLine = startLine;
    if (Number.isInteger(endLine) && endLine > 0) out.EndLine = endLine;
    else if (Number.isInteger(startLine) && startLine > 0 && Number.isInteger(limit) && limit > 0) {
      out.EndLine = startLine + limit - 1;
    }
    return { name: 'read_file', args: out };
  }

  // 3. File writes -> write_file (only when full string content is present & reasonably sized)
  if (/^(write|write_file|write_to_file|create_file)$/.test(low)) {
    const p = args.Path || args.path || args.file_path || args.TargetFile || '';
    const content = args.Content ?? args.content ?? args.CodeContent;
    if (typeof p !== 'string' || !p.trim() || typeof content !== 'string' || content.length > MAX_MAPPED_AGY_TOOL_ARG_CHARS) {
      return null;
    }
    return {
      name: 'write_file',
      args: {
        Path: p,
        Content: content,
        Overwrite: true,
      },
    };
  }

  // 4. File edits -> edit_file (only when exact Target + Replacement strings are present)
  if (/^(edit|edit_file|replace_file_content)$/.test(low)) {
    const p = args.Path || args.path || args.file_path || args.TargetFile || '';
    const target = args.Target ?? args.old_string ?? args.oldText ?? args.TargetContent;
    const replacement = args.Replacement ?? args.new_string ?? args.newText ?? args.ReplacementContent;
    if (
      typeof p !== 'string' || !p.trim()
      || typeof target !== 'string'
      || typeof replacement !== 'string'
      || (target.length + replacement.length) > MAX_MAPPED_AGY_TOOL_ARG_CHARS
    ) {
      return null;
    }
    return {
      name: 'edit_file',
      args: {
        Path: p,
        Target: target,
        Replacement: replacement,
      },
    };
  }

  // 5. Chattering's 16 MCP tools -> call_mcp_tool(ServerName: 'chattering', ...)
  if (low === 'call_mcp_tool' && args.ServerName === 'chattering' && CHATTERING_MCP_TOOL_SET.has(String(args.ToolName || ''))) {
    return {
      name: 'call_mcp_tool',
      args: {
        ServerName: 'chattering',
        ToolName: String(args.ToolName),
        Arguments: (args.Arguments && typeof args.Arguments === 'object') ? args.Arguments : {},
      },
    };
  }
  const mcpBare = rawName.replace(/^(?:mcp__chattering__|chattering[:/])/, '');
  if (CHATTERING_MCP_TOOL_SET.has(mcpBare)) {
    return {
      name: 'call_mcp_tool',
      args: {
        ServerName: 'chattering',
        ToolName: mcpBare,
        Arguments: args,
      },
    };
  }

  return null;
}

// Convert MasterNotebook handoff turns into structured Gemini `contents[]`
// (real alternating user/model turns + mapped functionCall/functionResponse + inlineData images).
function mapHandoffTurnsToAgyContents(handoffTurns) {
  if (!Array.isArray(handoffTurns) || !handoffTurns.length) return [];
  const contents = [];
  let seq = 0;

  for (let ti = 0; ti < handoffTurns.length; ti++) {
    const t = handoffTurns[ti];
    if (!t || typeof t !== 'object') continue;

    if (t.role === 'user') {
      const parts = [];
      if (typeof t.text === 'string' && t.text.trim()) {
        parts.push({ text: t.text });
      }
      for (const img of Array.isArray(t.images) ? t.images : []) {
        if (img && img.data) {
          parts.push({
            inlineData: {
              mimeType: img.mimeType || 'image/png',
              data: String(img.data),
            },
          });
        }
      }
      if (!parts.length) continue;
      const prev = contents[contents.length - 1];
      if (prev && prev.role === 'user' && !prev.parts.some(p => p.functionResponse)) {
        prev.parts.push(...parts);
      } else {
        contents.push({ role: 'user', parts });
      }
      continue;
    }

    // Assistant turn: emit mapped core tool calls as real functionCall + functionResponse
    // pairs (with Google's skip_thought_signature_validator sentinel), and keep unmappable
    // tools + prose text in the closing model turn.
    const toolBlocks = Array.isArray(t.toolBlocks) ? t.toolBlocks : [];
    const mappedCalls = [];
    const unmappedLines = [];
    for (const tb of toolBlocks) {
      const mapped = mappedCalls.length < MAX_MAPPED_AGY_TOOLS_PER_TURN ? mapToolBlockToAgyCall(tb) : null;
      if (mapped) {
        seq++;
        const id = `fc_h_${ti}_${seq}`;
        mappedCalls.push({
          id,
          name: mapped.name,
          args: mapped.args,
          output: clipToolOutputForWire(tb.output || (tb.diff ? `Applied diff:\n${tb.diff}` : '')),
          isError: Boolean(tb.isError),
        });
      } else {
        unmappedLines.push(summarizeToolBlock(tb, { detailed: Boolean(tb.detailed) }));
      }
    }

    if (mappedCalls.length) {
      // Ensure we never have model immediately after model without a user turn between.
      if (!contents.length || contents[contents.length - 1].role !== 'user') {
        contents.push({ role: 'user', parts: [{ text: '(Continuing earlier conversation.)' }] });
      }
      contents.push({
        role: 'model',
        parts: mappedCalls.map(mc => ({
          functionCall: {
            id: mc.id,
            name: mc.name,
            args: mc.args,
          },
          thoughtSignature: SKIP_THOUGHT_SIGNATURE,
        })),
      });
      contents.push({
        role: 'user',
        parts: mappedCalls.map(mc => ({
          functionResponse: {
            id: mc.id,
            name: mc.name,
            response: mc.isError
              ? { error: mc.output || 'Tool failed.' }
              : { output: mc.output || '(no output)' },
          },
        })),
      });
    }

    const answerPieces = [];
    if (unmappedLines.length) {
      const who = t.who || 'earlier AI';
      answerPieces.push(`(Additional earlier work by ${who} — historical record only, do not re-run:\n${unmappedLines.map(s => '- ' + s).join('\n')})`);
    }
    const prose = (typeof t.answerText === 'string' && t.answerText.trim())
      ? t.answerText.trim()
      : (mappedCalls.length ? '' : String(t.text || '').trim());
    if (prose) answerPieces.push(prose);
    const finalModelText = answerPieces.join('\n\n').trim() || (mappedCalls.length ? 'Completed the earlier tool steps above.' : '');
    if (finalModelText) {
      if (!contents.length || contents[contents.length - 1].role !== 'user') {
        contents.push({ role: 'user', parts: [{ text: '(Continuing earlier conversation.)' }] });
      }
      contents.push({ role: 'model', parts: [{ text: finalModelText }] });
    }
  }

  // Guarantee valid prefix ordering before splicing ahead of the current `role: "user"` turn:
  // must begin with `user` and end with `model`.
  while (contents.length && contents[0].role !== 'user') contents.shift();
  if (contents.length && contents[contents.length - 1].role !== 'model') {
    contents.push({ role: 'model', parts: [{ text: '(Earlier turn recorded.)' }] });
  }
  return contents;
}

// Extract structured context for wire hydration (or clean fallback):
// works both when `req.userParts` + `req.rawUserText` are provided by Coordinator
// and when a legacy caller supplies only `req.promptText`.
function extractAgyTurnContext(req) {
  let contextParts = [];
  let userText = '';

  if (Array.isArray(req.userParts)) {
    const rawText = req.rawUserText != null ? String(req.rawUserText) : '';
    const rendered = renderUserPartsAsBlocks(rawText, req.userParts);
    contextParts = rendered.blocks;
    userText = rendered.body;
  } else {
    const split = splitLeadingInjectedContext(String(req.promptText || ''));
    if (split.injectedContext) {
      // Split each leading XML wrapper into its own discrete part
      const re = new RegExp(INJECTED_WRAPPER_RE.source, 'g');
      let m;
      while ((m = re.exec(split.injectedContext)) !== null) {
        const chunk = m[0].trim();
        if (chunk) contextParts.push({ kind: m[1] || 'context', label: m[1] || 'context', text: chunk });
      }
      if (!contextParts.length && split.injectedContext.trim()) {
        contextParts.push({ kind: 'context', label: 'context', text: split.injectedContext.trim() });
      }
    }
    userText = split.userText;
  }

  const prefixContents = (!req.nativeSessionId && Array.isArray(req.handoffTurns) && req.handoffTurns.length > 0)
    ? mapHandoffTurnsToAgyContents(req.handoffTurns)
    : [];

  const inlineImages = [];
  for (const img of Array.isArray(req.images) ? req.images : []) {
    if (img && img.data) {
      inlineImages.push({
        mimeType: img.mimeType || 'image/png',
        data: String(img.data),
        label: img.label || 'image',
      });
    }
  }

  // If the raw user message itself is huge (e.g. a large pasted log or compaction
  // transcript), move it into contextParts too so agy's 192KB USER_INPUT truncator
  // can never chop it when wire hydration is active.
  if (utf8ByteLength(userText) > 160_000) {
    contextParts.push({ kind: 'user-input', label: 'User message', text: userText });
    userText = '';
  }

  const hasHydratableContext = prefixContents.length > 0 || contextParts.length > 0 || inlineImages.length > 0;
  return { prefixContents, contextParts, inlineImages, userText, hasHydratableContext };
}

function summarizeHydrationManifest({ prefixContents, contextParts, inlineImages }) {
  const bits = [];
  if (prefixContents.length) {
    const userTurns = prefixContents.filter(c => c.role === 'user' && !c.parts.some(p => p.functionResponse)).length;
    if (userTurns > 0) bits.push(`${userTurns} prior turn${userTurns === 1 ? '' : 's'}`);
  }
  const hasMem = contextParts.some(p => p.kind === 'project-memory');
  if (hasMem) bits.push('project memory');
  const files = contextParts.filter(p => p.kind === 'file');
  if (files.length) bits.push(`${files.length} file${files.length === 1 ? '' : 's'}`);
  const others = contextParts.length - (hasMem ? 1 : 0) - files.length;
  if (others > 0) bits.push(`${others} context block${others === 1 ? '' : 's'}`);
  if (inlineImages.length) bits.push(`${inlineImages.length} image${inlineImages.length === 1 ? '' : 's'}`);
  const totalBytes = contextParts.reduce((s, p) => s + utf8ByteLength(p.text), 0);
  const kb = totalBytes >= 1024 ? ` · ${Math.round(totalBytes / 1024)} KB` : '';
  return bits.length ? `[Chattering context: ${bits.join(', ')}${kb}]` : '[Chattering context]';
}

// Non-wire fallback prompt builder (when mitmdump/CA is unavailable or fails TLS):
// enforces Antigravity's 192KB TrajectoryTruncator limit (186KB budget) cleanly by
// demoting oversized `@` files to link-mode (`read_file`) instead of letting agy
// silently chop off files or the user's question at the tail.
function buildFallbackAgyPrompt(req, stagedPaths = [], allowSlashCommands = false) {
  let promptBody = '';
  if (Array.isArray(req.userParts)) {
    const rawText = req.rawUserText != null ? String(req.rawUserText) : '';
    let workingParts = req.userParts.map(p => (p && typeof p === 'object' ? { ...p } : p));
    promptBody = renderUserPartsIntoPrompt(rawText, workingParts);
    if (utf8ByteLength(promptBody) > HARNESS_MAX_PROMPT_BYTES.agy) {
      // Demote largest inlined file attachments that have a disk path to link-mode
      // so Antigravity reads them cleanly via `read_file` without hitting 192KB.
      const fileIndices = workingParts
        .map((p, i) => ({ i, p, bytes: p && p.kind === 'file' && p.mode !== 'link' && p.text && (p.absPath || p.path) ? utf8ByteLength(p.text) : 0 }))
        .filter(x => x.bytes > 0)
        .sort((a, b) => b.bytes - a.bytes);
      for (const item of fileIndices) {
        if (utf8ByteLength(promptBody) <= HARNESS_MAX_PROMPT_BYTES.agy) break;
        workingParts[item.i] = {
          ...workingParts[item.i],
          mode: 'link',
          text: '',
          linkReason: 'Not inlined (exceeds Antigravity 192KB single-message limit without wire proxy).',
        };
        promptBody = renderUserPartsIntoPrompt(rawText, workingParts);
      }
    }
  } else {
    promptBody = String(req.promptText || '');
  }

  if (stagedPaths && stagedPaths.length) {
    promptBody += '\n\nAttached images (inspect with read_file):\n' + stagedPaths.map(p => `- ${p}`).join('\n');
  }

  if (!req.nativeSessionId && Array.isArray(req.handoffTurns) && req.handoffTurns.length > 0) {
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

  if (allowSlashCommands) {
    promptBody = neutralizeInjectedSlashCommands(promptBody);
  }
  return promptBody;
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
  const families = [
    ...((cached && Array.isArray(cached.models)) ? cached.models : []),
    ...(req.modelDescriptor ? [req.modelDescriptor] : []),
  ];
  const { modelArg, effortArg } = resolveConcreteModel(req.modelId, req.effort, families);

  const turnCtx = extractAgyTurnContext(req);
  const allowSlashCommands = hasExplicitUserSlashCommand(
    req.rawUserText != null ? String(req.rawUserText) : String(req.promptText || '')
  );

  const args = ['-p=', '--input-format', 'stream-json', '--output-format', 'stream-json', '--dangerously-skip-permissions'];
  if (!allowSlashCommands) args.push('--disable-slash-commands');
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
      const convStem = String(req.conversationId || req.nativeSessionId || 'conv').replace(/[^a-zA-Z0-9_-]/g, '_');
      const runStem = String(req.runId || crypto.randomUUID()).replace(/[^a-zA-Z0-9_-]/g, '_');
      modeFile = path.join(modeDir, `${convStem}-${runStem}.json`);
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
  let staged = null;
  const ensureStagedImages = () => {
    if (!staged) staged = stageImages(req.images, 'chattering-v2-agy');
    return staged;
  };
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

  const buildLaunch = (targetBin) => wrapCommand(targetBin, args, {
    agentId: 'agy',
    cwd,
    access: req.accessMode === 'look' ? 'look' : 'full',
    binds,
    extraReadable: [staged && staged.dir, modeDir, sockDir, liveDir, cfgOverlay && cfgOverlay.overlayRoot, ...(wireFilter && wireFilter.readablePaths || [])].filter(Boolean),
    extraWritable: [modeDir, sockDir, liveDir].filter(Boolean),
    env,
  });

  let child = null;
  let wireFilter = null;
  let onWireEvent = null;
  let wireRetried = false;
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
      if (staged) { staged.cleanup(); staged = null; }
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
      onWireEvent = null;
      if (wireFilter) {
        try { wireFilter.release(); } catch {}
        wireFilter = null;
      }
      if (modeFile) {
        try { fs.unlinkSync(modeFile); } catch {}
        modeFile = null;
      }
    };

    const startProcess = async () => {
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
      const hasMcpBridge = Boolean(env && (env.CHATTERING_PORT || env.CHATTERING_TOKEN || env.CHATTERING_TOKEN_FILE));
      const wireFlag = (env && env.CHATTERING_AGY_WIRE_FILTER) ?? process.env.CHATTERING_AGY_WIRE_FILTER;
      const wantWireFilter = hasChatteringEnv || turnCtx.hasHydratableContext || Boolean(req.nativeSessionId) || wireFlag === '1' || wireFlag === 'true';
      if (wantWireFilter) {
        try {
          wireFilter = await agyWireFilter.acquireTurnFilter({
            bin,
            chatteringNote: hasMcpBridge ? agyInstructions.NOTE : '',
            modeText: req.modeStep && req.modeStep.text ? req.modeStep.text : '',
            stripSubagents: hasMcpBridge,
            convId: req.conversationId || '',
            nativeSessionId: req.nativeSessionId || '',
            ctxDir: agyWireFilter.hydrationDirFor(cacheRoot),
            traceDir: agyWireFilter.wireTraceDirFor(cacheRoot),
            onEvent: ev => {
              if (onWireEvent && !settled && !aborted) onWireEvent(ev);
            },
            cacheRoot,
            env,
          });
        } catch {
          wireFilter = null;
        }
      }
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

      // Decide stdin payload AFTER wireFilter status is known so an unexpanded sentinel
      // can NEVER reach Google (including on TLS-failure retry without wireFilter).
      let effectivePromptBody = '';
      if (wireFilter && turnCtx.hasHydratableContext) {
        try {
          const manifest = summarizeHydrationManifest(turnCtx);
          const saved = agyWireFilter.saveHydrationPayload({
            cacheRoot,
            convId: req.conversationId || '',
            prefixContents: turnCtx.prefixContents,
            contextParts: turnCtx.contextParts.map(cp => ({ kind: cp.kind, label: cp.label, ...(cp.path ? { path: cp.path } : {}), text: cp.text })),
            inlineImages: turnCtx.inlineImages.map(im => ({ mimeType: im.mimeType, data: im.data, label: im.label })),
            manifest,
            meta: {
              nodeId: req.nodeId || null,
              hasHandoff: turnCtx.prefixContents.length > 0,
              contextPartCount: turnCtx.contextParts.length,
              imageCount: turnCtx.inlineImages.length,
            },
          });
          wireFilter.registerCtx(saved.ctxId);
          effectivePromptBody = turnCtx.userText
            ? `${saved.sentinel}\n\n${turnCtx.userText}`
            : saved.sentinel;
        } catch {
          const s = ensureStagedImages();
          effectivePromptBody = buildFallbackAgyPrompt(req, s.paths, allowSlashCommands);
        }
      } else {
        const s = ensureStagedImages();
        effectivePromptBody = buildFallbackAgyPrompt(req, s.paths, allowSlashCommands);
      }

      const launch = buildLaunch(wireFilter ? wireFilter.rawBin : bin);
      try {
        child = spawn(launch.file, launch.args, {
          cwd,
          env: cleanChildEnv(env, {
            // When the wire filter is active, Chattering's note & mode live directly in
            // `systemInstruction` (no duplicate PreInvocation `<SYSTEM_MESSAGE>` needed).
            ...(!wireFilter && modeFile ? { CHATTERING_MODE_FILE: modeFile } : {}),
            ...(liveDir ? { CHATTERING_AGY_LIVE: liveDir } : {}),
            ...(sockPath ? { CHATTERING_AGY_ASK_SOCK: sockPath } : {}),
            ...(wireFilter ? wireFilter.proxyEnv : {}),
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

      const openRunCommands = new Map(); // callId -> { idx, hydrated, logSize, lastOutput, cmdLen }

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
        if (ev.kind === 'tool_start' && ev.name === 'run_command' && ev.callId) {
          const cmdStr = String((ev.args && ev.args.CommandLine) || '');
          const looksTruncated = !cmdStr || (cmdStr.length >= 510 && cmdStr.endsWith('…'));
          openRunCommands.set(ev.callId, {
            idx: stepIndexFromCallId(ev.callId),
            hydrated: !looksTruncated,
            logSize: -1,
            lastOutput: '',
            cmdLen: cmdStr.length,
          });
        } else if (ev.kind === 'tool_end' && ev.callId && openRunCommands.has(ev.callId)) {
          const entry = openRunCommands.get(ev.callId);
          openRunCommands.delete(ev.callId);
          if (!ev.output && entry && entry.lastOutput) {
            ev = { ...ev, output: entry.lastOutput };
          }
        }
        emit(ev);
      }, {
        readStepThinking: stepIdx => {
          if (!conversationId) return '';
          const dbFile = path.join(convDir, `${conversationId}.db`);
          return fs.existsSync(dbFile) ? agyTranscript.readStepThinking(dbFile, stepIdx) : '';
        },
      });
      onWireEvent = ev => merger.feedWireEvent(ev);

      const pollRunCommands = (dbFile) => {
        if (!openRunCommands.size || !conversationId) return;
        const tasksDir = path.join(path.dirname(convDir), 'brain', conversationId, '.system_generated', 'tasks');
        for (const [callId, entry] of openRunCommands) {
          if (!entry.hydrated && dbFile && fs.existsSync(dbFile)) {
            try {
              const full = agyTranscript.agyToolArgs(dbFile, '', callId);
              const fullCmd = String((full && full.args && full.args.CommandLine) || '');
              if (fullCmd && (fullCmd.length > entry.cmdLen || !fullCmd.endsWith('…'))) {
                entry.hydrated = true;
                entry.cmdLen = fullCmd.length;
                emit({ kind: 'tool_update', callId, args: full.args });
              }
            } catch {}
          }
          if (entry.idx != null) {
            const logPath = path.join(tasksDir, `task-${entry.idx}.log`);
            const tailed = readTaskLogTail(logPath, entry.logSize);
            if (tailed && tailed.text && tailed.text !== entry.lastOutput) {
              entry.logSize = tailed.size;
              entry.lastOutput = tailed.text;
              emit({ kind: 'tool_update', callId, output: tailed.text });
            }
          }
        }
      };

      let walTick = 0;
      let dbCursorIdx = turnStartStepIdx;
      const dbOpenIndices = new Set();
      const dbKnownMeta = new Map();
      let dbModel = null;
      let dbContextWindow = null;
      walTimer = setInterval(() => {
        if (!conversationId || settled || aborted) return;
        walTick++;
        const dbFile = path.join(convDir, `${conversationId}.db`);
        if (fs.existsSync(dbFile)) {
          try {
            const polled = agyTranscript.pollTurnDb(dbFile, {
              afterIdx: dbCursorIdx,
              openIndices: [...dbOpenIndices],
              knownMeta: dbKnownMeta,
              needGenMeta: !dbContextWindow,
            });
            if (polled) {
              if (polled.model) dbModel = polled.model;
              if (polled.contextWindow) dbContextWindow = polled.contextWindow;
              for (const r of polled.metaRows || []) {
                if (r.idx > dbCursorIdx) dbCursorIdx = r.idx;
                dbKnownMeta.set(r.idx, { status: r.status, len: r.len });
                if (agyTranscript.UNFINISHED.has(r.status)) dbOpenIndices.add(r.idx);
                else dbOpenIndices.delete(r.idx);
              }
              if (polled.steps && polled.steps.length) {
                const dbInfo = merger.feedDbSteps(polled.steps);
                if (dbInfo && dbInfo.hasSystemMessage && trackedSubagents.size) {
                  pollSubagents();
                }
              }
              for (const cp of polled.checkpoints || []) {
                emitWalTelemetry({ checkpoint: cp, model: dbModel, contextWindow: dbContextWindow });
              }
              if (polled.lastUsage) {
                emitWalTelemetry({ last: polled.lastUsage, model: dbModel, contextWindow: dbContextWindow });
              }
            }
          } catch {}
        }
        if (openRunCommands.size) {
          pollRunCommands(dbFile);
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
      child.stdin.on('error', err => {
        if (aborted || (err && (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED'))) return;
        finish(null, err);
      });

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
        // The wire filter's TLS/proxy leg failed before the model was reached
        // (agy's eligibility check runs before any step, so nothing happened):
        // switch the filter off for this worker and rerun the turn without it.
        if (
          wireFilter && !wireRetried && !finalText
          && (resultError || code !== 0)
          && agyWireFilter.isWireFilterFailure(`${resultError || ''}\n${stderr}`)
        ) {
          wireRetried = true;
          onWireEvent = null;
          agyWireFilter.disableWireFilter(`agy could not reach the model through it: ${String(resultError || stderr).trim().split('\n').pop().slice(0, 200)}`);
          try { wireFilter.release(); } catch {}
          wireFilter = null;
          clearInterval(walTimer);
          walTimer = null;
          child = null;
          return startProcess();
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

      const msg = JSON.stringify({ event: 'user', message: { role: 'user', content: [{ type: 'text', text: effectivePromptBody }] } }) + '\n';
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
  readTaskLogTail,
  createPrivateGeminiConfigOverlay,
  hasExplicitUserSlashCommand,
  neutralizeInjectedSlashCommands,
  mapToolBlockToAgyCall,
  mapHandoffTurnsToAgyContents,
  extractAgyTurnContext,
  summarizeHydrationManifest,
  buildFallbackAgyPrompt,
};
