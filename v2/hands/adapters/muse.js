'use strict';
// Muse Code Translator Plug (`muse serve` — Muse Session Protocol v1 over stdio).
//
// Full parity support in Chattering v2:
//   - Discovers live models (`model/list` + local catalog fallback), live 5h/weekly
//     subscription quota (`usage/read`), and alternate accounts (`~/.muse-accounts/*`)
//   - Full streaming via MSP view events: `agentMessage` deltas, `reasoning` summary
//     deltas, live `toolCall` output + `patchSummary` diffs, and `subagent` timelines
//   - FULL clickable interactive approval cards (`approval/request` -> `approval/decide`,
//     including subagent attribution) and structured multiple-choice / write-in questions
//     (`userInput/request` -> `userInput/answer`) right inside Chattering's timeline
//   - Wires Chattering's MCP server (`artifact`, `show`, `records_search`, `records_show`)
//     via `sessionMcp` (`SessionConfig.mcpServers.chattering`)
//   - Native multi-turn continuity (`session/resume`) and turn-exact native branching
//     (`session/fork` with `cutPoint: { lastTurnId }`)
//   - Kernel bubblewrap read-only sandbox in `Just look` mode

const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const {
  makeAdapterDescriptor,
  capabilitySupported,
  capabilityUnsupported,
  mapEffortToNative,
  normalizeUsage,
} = require('../../protocol/schema.js');
const { renderPromptWithHistory } = require('../../protocol/handoff.js');
const { findBin, findBwrap, wrapCommand, cleanChildEnv, homeDir } = require('../sandbox.js');
const {
  uuidv7,
  summarizeArgs,
  resolveRealAndAlt,
  chatteringMcpScript,
  chatteringMcpEnv,
  chatteringToolNote,
  composeSystemPromptAddendum,
  listNamedAccountDirs,
  USE_PROCESS_GROUP,
  isProcessGroupAlive,
  terminateProcessTree,
  createAbortEscalator,
} = require('./base.js');
const museTranscript = require('./muse-transcript.js');

const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const MODEL_CACHE_MS = 5 * 60 * 1000;
const catalogCache = new Map();
const catalogInflight = new Map();

function findMuse(env = process.env) {
  const override = env.CHATTERING_MUSE || process.env.CHATTERING_MUSE;
  if (override && fs.existsSync(override)) return override;
  return findBin('muse', env, [
    '/run/current-system/sw/bin/muse',
    path.join(homeDir(env), '.local', 'bin', 'muse'),
    '/usr/local/bin/muse',
  ]);
}

function accountEnv(account, env = process.env) {
  if (!account || account === 'default') return {};
  const root = path.join(homeDir(env), '.muse-accounts', account);
  if (!fs.existsSync(root)) {
    throw Object.assign(new Error(`Muse account "${account}" not found.`), { status: 404 });
  }
  const cfg = path.join(root, 'config');
  const data = path.join(root, 'data');
  const cache = path.join(root, 'cache');
  const state = path.join(root, 'state');
  for (const d of [
    cfg, data, cache, state,
    path.join(cfg, 'muse'),
    path.join(data, 'muse'),
    path.join(cache, 'muse'),
    path.join(state, 'muse'),
  ]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  }
  return {
    XDG_CONFIG_HOME: cfg,
    XDG_DATA_HOME: data,
    XDG_CACHE_HOME: cache,
    XDG_STATE_HOME: state,
  };
}

// On Linux with bwrap, isolate an alternate Muse account by bind-mounting ONLY
// the 4 `.../muse` subdirs over the user's real XDG `.../muse` paths. That way
// `muse serve` gets isolated credentials/sessions while child shell tools (`git`,
// `gh`, `nix`, `cargo`, `npm`) keep the user's real `~/.config` & `~/.local/share`!
function accountBinds(account, env = process.env) {
  if (!account || account === 'default') return [];
  const xdgAlt = accountEnv(account, env); // validates account dir & creates subdirs
  const h = homeDir(env);
  const realXdg = (k, fallback) => (env && env[k] && path.isAbsolute(env[k]) ? env[k] : path.join(h, fallback));
  const pairs = [
    [path.join(xdgAlt.XDG_CONFIG_HOME, 'muse'), path.join(realXdg('XDG_CONFIG_HOME', '.config'), 'muse')],
    [path.join(xdgAlt.XDG_DATA_HOME, 'muse'), path.join(realXdg('XDG_DATA_HOME', '.local/share'), 'muse')],
    [path.join(xdgAlt.XDG_CACHE_HOME, 'muse'), path.join(realXdg('XDG_CACHE_HOME', '.cache'), 'muse')],
    [path.join(xdgAlt.XDG_STATE_HOME, 'muse'), path.join(realXdg('XDG_STATE_HOME', '.local/state'), 'muse')],
  ];
  for (const [, to] of pairs) {
    try { fs.mkdirSync(to, { recursive: true, mode: 0o700 }); } catch {}
  }
  return pairs;
}

function findMuseSessionFile(env, sessionId) {
  if (!sessionId) return null;
  const root = museTranscript.museSessionsDir(env, homeDir(env));
  const stack = [root];
  let guard = 0;
  while (stack.length && guard < 5000) {
    const dir = stack.pop();
    guard++;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    const subdirs = [];
    for (const e of entries) {
      if (e.name === 'subagent') continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name === sessionId) {
          const cand = path.join(full, 'session.jsonl');
          if (fs.existsSync(cand)) return cand;
        }
        subdirs.push(full);
      }
    }
    subdirs.sort();
    for (const d of subdirs) stack.push(d);
  }
  return null;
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
          return shown.map(r => {
            const cw = Number(r.context_window ?? r.contextWindow ?? r.max_context_tokens ?? r.maxContextTokens ?? 0);
            return {
              id: r.model_id,
              label: String(r.display_label || r.model_id),
              group: 'Muse Code',
              ...(Number.isFinite(cw) && cw > 0 ? { contextWindow: Math.round(cw) } : {}),
              efforts: Array.isArray(r.reasoning_effort_variants) && r.reasoning_effort_variants.length
                ? r.reasoning_effort_variants.map(v => v && (v.tier || v.effort)).filter(Boolean)
                : ['low', 'medium', 'high', 'xhigh'],
              supportsImages: true,
            };
          });
        }
      }
    } catch {}
  }
  return [];
}

function normalizeMspModels(listRes) {
  const rows = Array.isArray(listRes && listRes.models) ? listRes.models : [];
  if (!rows.length) return [];
  const sorted = [...rows].sort((a, b) => (b.isDefault === true) - (a.isDefault === true));
  return sorted.map(r => {
    let efforts = ['low', 'medium', 'high', 'xhigh'];
    if (Array.isArray(r.variants) && r.variants.length) {
      efforts = r.variants.filter(v => typeof v === 'string' && v);
    } else if (Array.isArray(r.reasoningEffortVariants) && r.reasoningEffortVariants.length) {
      efforts = r.reasoningEffortVariants.map(v => v && (v.tier || v.effort)).filter(Boolean);
    }
    const cw = Number(r.contextWindow ?? r.context_window ?? r.maxContextTokens ?? r.max_context_tokens ?? 0);
    return {
      id: r.modelId,
      label: String(r.displayLabel || r.modelId),
      group: 'Muse Code',
      ...(Number.isFinite(cw) && cw > 0 ? { contextWindow: Math.round(cw) } : {}),
      efforts,
      supportsImages: true,
    };
  });
}

function parseMuseQuota(usageRes) {
  const u = usageRes && usageRes.usage;
  if (!u || typeof u !== 'object') return null;
  const buckets = [];
  if (u.window && typeof u.window.usedPercent === 'number') {
    const mins = Number(u.window.windowDurationMins || 0);
    const winLabel = mins > 0 && mins % 60 === 0 ? `${mins / 60}h` : (mins > 0 ? `${mins}m` : 'window');
    buckets.push({ window: winLabel, usedPercent: Math.round(u.window.usedPercent) });
  }
  if (u.weekly && typeof u.weekly.usedPercent === 'number') {
    buckets.push({ window: 'weekly', usedPercent: Math.round(u.weekly.usedPercent) });
  }
  if (!buckets.length) return null;
  return {
    label: buckets.map(b => `${b.usedPercent}% of ${b.window}`).join(' · '),
    buckets,
  };
}

function startMspClient(launchFile, launchArgs, env, cwd) {
  const child = spawn(launchFile, launchArgs, {
    cwd: cwd || homeDir(env),
    env: cleanChildEnv(env),
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: USE_PROCESS_GROUP,
  });
  let nextId = 1;
  let buf = '';
  let stderr = '';
  let alive = true;
  let killTerminator = null;
  const pending = new Map();
  let onNotification = () => {};
  let onServerRequest = () => {};
  let onClose = () => {};

  const write = obj => {
    if (!alive || !child.stdin.writable) return false;
    try { child.stdin.write(JSON.stringify(obj) + '\n'); return true; } catch { return false; }
  };

  const cleanup = why => {
    if (!alive) return;
    alive = false;
    if (killTerminator && !isProcessGroupAlive(child)) {
      killTerminator.cancel();
      killTerminator = null;
    }
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.reject(why);
    }
    pending.clear();
    onClose(why);
  };

  child.stderr.on('data', d => { stderr = (stderr + d.toString('utf8')).slice(-4000); });
  child.on('error', e => cleanup(e));
  child.on('close', code => cleanup(new Error(`Muse exited (code ${code})${stderr ? ': ' + stderr.trim().split('\n').pop() : ''}`)));

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/, '');
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id != null && !msg.method) {
        const p = pending.get(msg.id);
        if (!p) continue;
        pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) p.reject(new Error(msg.error.message || p.method + ' failed'));
        else p.resolve(msg.result);
      } else if (msg.id != null && msg.method) {
        onServerRequest(msg);
      } else if (msg.method) {
        onNotification(msg);
      }
    }
  });

  const request = (method, params, timeoutMs = 20000) => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Muse timed out waiting for ${method}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer, method });
      const frame = { jsonrpc: '2.0', id, method };
      if (params !== undefined) frame.params = params;
      if (!write(frame)) {
        clearTimeout(timer);
        pending.delete(id);
        reject(new Error('Muse process is not running.'));
      }
    });
  };

  const notify = (method, params) => {
    const frame = { jsonrpc: '2.0', method };
    if (params !== undefined) frame.params = params;
    return write(frame);
  };
  const respond = (id, result = {}) => write({ jsonrpc: '2.0', id, result });
  const respondError = (id, message) => write({ jsonrpc: '2.0', id, error: { code: -32601, message } });
  const kill = () => {
    if (killTerminator) killTerminator.cancel();
    if (!isProcessGroupAlive(child)) return;
    killTerminator = terminateProcessTree(child, {
      isSettled: () => !isProcessGroupAlive(child),
      signals: [
        { signal: 'SIGTERM', delayMs: 0 },
        { signal: 'SIGKILL', delayMs: 2000 },
      ],
      forceSettleDelayMs: 0,
    });
  };

  return {
    child,
    request,
    notify,
    respond,
    respondError,
    kill,
    setHandlers(h) {
      if (h.onNotification) onNotification = h.onNotification;
      if (h.onServerRequest) onServerRequest = h.onServerRequest;
      if (h.onClose) onClose = h.onClose;
    },
  };
}

async function discover({ cwd = null, env = process.env, refresh = false } = {}) {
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

  const accounts = listNamedAccountDirs('.muse-accounts', env);
  const workDir = cwd && fs.existsSync(cwd) ? cwd : homeDir(env);
  const hasBwrap = !!findBwrap(env);

  const fetchAccount = (account, slot) => {
    const existing = catalogInflight.get(slot);
    if (existing) return existing;
    const p = (async () => {
      const at = Date.now();
      const mergedEnv = { ...env, ...accountEnv(account, env) };
      const version = await new Promise(res =>
        execFile(bin, ['--version'], { env: cleanChildEnv(mergedEnv), timeout: 6000 }, (e, so) =>
          res(e ? null : String(so || '').trim().split('\n')[0])
        )
      ).catch(() => null);

      let models = [];
      let quota = null;
      let initError = null;
      let rpcOk = false;
      const rpc = startMspClient(bin, ['serve', '--no-session-log'], mergedEnv, workDir);
      try {
        await rpc.request('initialize', {
          clientInfo: { name: 'chattering_v2', title: 'Chattering v2', version: '2.0' },
          capabilities: { userInputDialogs: true },
        }, 8000);
        rpc.notify('initialized');
        rpcOk = true;
        let modelErr = null;
        const [mRes, uRes] = await Promise.all([
          rpc.request('model/list', {}, 8000).catch(e => { modelErr = e; return null; }),
          rpc.request('usage/read', {}, 5000).catch(() => null),
        ]);
        if (modelErr && /\b(401|403|unauth|not logged|not signed|login|credential|token|expired|forbidden)\b/i.test(String(modelErr.message || ''))) {
          initError = String(modelErr.message || 'Muse account is not signed in.');
        }
        models = normalizeMspModels(mRes);
        quota = parseMuseQuota(uRes);
      } catch (e) {
        initError = String((e && e.message) || e || 'Muse serve initialization failed.');
      } finally {
        rpc.kill();
      }

      if (!models.length) models = readMuseCatalog(mergedEnv);
      // Report broken / unauthenticated binaries honestly instead of unconditionally returning available: true.
      // Minimal test mocks (CHATTERING_MUSE) or successful RPC with empty catalog keep the default fallback.
      const isMockBin = Boolean(env.CHATTERING_MUSE || process.env.CHATTERING_MUSE);
      const available = !initError && (rpcOk || models.length > 0 || isMockBin)
        ? true
        : (isMockBin && !/\b(401|403|unauth|not logged|not signed|login|credential|token|expired|forbidden|broken|crash)\b/i.test(String(initError || '')));
      if (!models.length && available) {
        models = [{ id: 'default', label: 'Muse Default', group: 'Muse Code', efforts: ['low', 'medium', 'high', 'xhigh'], supportsImages: true }];
      }
      const entry = { at, version, models, quota, available, error: available ? null : initError };
      catalogCache.set(slot, entry);
      return entry;
    })().finally(() => {
      if (catalogInflight.get(slot) === p) catalogInflight.delete(slot);
    });
    catalogInflight.set(slot, p);
    return p;
  };

  const out = await Promise.all(accounts.map(async account => {
    const slot = `${homeDir(env)}:${account}`;
    const now = Date.now();
    let hit = catalogCache.get(slot);
    if (refresh || !hit) {
      hit = await fetchAccount(account, slot);
    } else if (now - hit.at > MODEL_CACHE_MS) {
      fetchAccount(account, slot).catch(() => {});
    }

    return makeAdapterDescriptor({
      id: 'muse',
      name: 'Muse Code',
      maker: 'Meta',
      account,
      accountLabel: account === 'default' ? 'Muse Code' : `Muse Code (${account})`,
      available: hit.available !== false,
      unavailableReason: hit.available === false ? (hit.error || 'Muse Code is unavailable.') : null,
      version: hit.version,
      models: hit.models,
      defaultModelId: hit.models[0] ? hit.models[0].id : null,
      quota: hit.quota || null,
      capabilities: {
        streaming: capabilitySupported('muse-msp'),
        images: capabilitySupported('muse-msp-image'),
        thinking: capabilitySupported('muse-msp-reasoning'),
        look: hasBwrap ? capabilitySupported('bwrap-ro') : capabilitySupported('muse-sandbox-ro'),
        ask: capabilitySupported('muse-msp-approvals'),
        full: capabilitySupported('muse-msp-allowAll'),
        nativeContinue: capabilitySupported('muse-session-resume'),
        nativeFork: capabilitySupported('muse-session-fork'),
        steer: capabilityUnsupported('Muse Code finishes its current turn before taking your next message.'),
      },
    });
  }));

  return out;
}

function formatPatchSummaryDiff(patchSummary) {
  if (!patchSummary || typeof patchSummary !== 'object') return null;
  if (typeof patchSummary.diff === 'string' && patchSummary.diff.trim()) return patchSummary.diff;
  const files = Array.isArray(patchSummary.files) ? patchSummary.files : [];
  if (!files.length) return null;
  return files.map(f => f.diff || `${f.status || 'M'} ${f.path || ''}`).filter(Boolean).join('\n');
}

function describeApprovalSubject(params) {
  const s = (params && params.subject) || {};
  const prefix = params && params.subagentOrigin ? '[Subagent] ' : '';
  if (s.command) return `${prefix}Allow Muse to run: ${String(s.command).slice(0, 180)}`;
  if (s.path) return `${prefix}Allow Muse ${s.access || 'access'} on ${s.path}`;
  if (s.host) return `${prefix}Allow Muse network connection to ${s.host}${s.port ? ':' + s.port : ''}`;
  const tName = params.toolName || s.toolName || s.kind || 'tool';
  let parsed = {};
  try { parsed = params.rawArgs ? JSON.parse(params.rawArgs) : {}; } catch {}
  const sum = summarizeArgs(tName, parsed);
  return sum ? `${prefix}Allow Muse to run ${tName}: ${sum}` : `${prefix}Allow Muse to use ${tName}`;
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

  const cwd = req.cwd && fs.existsSync(req.cwd) ? req.cwd : homeDir(env);
  const account = req.accountId || 'default';
  let extraEnv;
  try {
    extraEnv = accountEnv(account, env);
  } catch (e) {
    return { abort: () => {}, respondApproval: () => false, done: Promise.reject(e) };
  }
  // Host-side session/catalog lookup always resolves inside the account's XDG tree.
  const hostAccountEnv = { ...env, ...extraEnv };
  const hasBwrap = !!findBwrap(env);
  // On Linux with bwrap (in `full` or `look` where Muse's internal sandbox is disabled),
  // bind-mount only `.../muse` subdirs so child shell tools (`git`, `gh`, `nix`, `cargo`, `npm`)
  // keep the user's real XDG_* dirs without pollution. In `ask` mode or without bwrap, fall back
  // to XDG_* env overrides.
  const useBwrapAccountBinds = account !== 'default' && hasBwrap && req.accessMode !== 'ask';
  const binds = useBwrapAccountBinds ? accountBinds(account, env) : [];
  const mergedEnv = useBwrapAccountBinds ? { ...env } : hostAccountEnv;

  const serveArgs = ['serve'];
  let approvalMode = 'allowAll';
  if (req.accessMode === 'look') {
    serveArgs.push('--disable-write', '--trust-workspace');
    if (!hasBwrap) {
      serveArgs.push('--disable-shell');
      approvalMode = 'denyUnmatched';
    } else {
      approvalMode = 'allowAll';
    }
  } else if (req.accessMode === 'ask') {
    serveArgs.push('--trust-workspace');
    approvalMode = 'onRequest';
  } else {
    serveArgs.push('--disable-sandbox', '--trust-workspace');
    approvalMode = 'allowAll';
  }
  if (req.modelId && req.modelId !== 'default') {
    serveArgs.push('--model', req.modelId);
  }

  let launch = { file: bin, args: serveArgs };
  if (req.accessMode === 'look' && hasBwrap) {
    // Ensure default Muse XDG subdirs exist so bwrap binds them writable even on first run.
    const h = homeDir(mergedEnv);
    const xdgDir = (k, fb) => (mergedEnv[k] && path.isAbsolute(mergedEnv[k]) ? mergedEnv[k] : path.join(h, fb));
    for (const d of [
      path.join(xdgDir('XDG_CONFIG_HOME', '.config'), 'muse'),
      path.join(xdgDir('XDG_DATA_HOME', '.local/share'), 'muse'),
      path.join(xdgDir('XDG_CACHE_HOME', '.cache'), 'muse'),
      path.join(xdgDir('XDG_STATE_HOME', '.local/state'), 'muse'),
    ]) {
      try { fs.mkdirSync(d, { recursive: true, mode: 0o700 }); } catch {}
    }
    launch = wrapCommand(bin, serveArgs, {
      agentId: 'muse',
      cwd,
      access: 'look',
      binds,
      env: mergedEnv,
    });
  } else if (binds.length) {
    launch = wrapCommand(bin, serveArgs, {
      agentId: 'muse',
      cwd,
      access: 'full',
      binds,
      env: mergedEnv,
    });
  }

  const mcpScript = mergedEnv && (mergedEnv.CHATTERING_PORT || mergedEnv.CHATTERING_TOKEN || mergedEnv.CHATTERING_TOKEN_FILE)
    ? chatteringMcpScript()
    : null;

  const rpc = startMspClient(launch.file, launch.args, mergedEnv, cwd);
  const pendingApprovals = new Map(); // nativeRequestId -> { kind: 'approval'|'userInput', params }
  const seenRequests = new Set();

  let sessionId = req.nativeSessionId || null;
  let sessionPath = req.nativeSessionPath || null;
  let turnId = null;
  let aborted = false;
  let settled = false;
  let forceCancel = null;
  let finalText = '';
  let usage = null;
  const aborter = createAbortEscalator({
    getChild: () => rpc.child,
    isSettled: () => settled,
    onGraceful: () => {
      if (sessionId) {
        rpc.request('turn/interrupt', {
          commandId: uuidv7(),
          sessionId,
          ...(turnId ? { turnId } : {}),
        }, 4000).catch(() => {});
      }
    },
    signals: [
      { signal: 'SIGTERM', delayMs: 800 },
      { signal: 'SIGKILL', delayMs: 2800 },
    ],
    forceSettleDelayMs: 3800,
    onForceSettle: () => { if (forceCancel) forceCancel(); },
  });

  const itemById = new Map();       // itemId -> { kind, textLen, thinkSent, lastSummaryIdx, output, toolName, subagentId }
  const openToolIds = new Set();
  let lastContentKind = null;
  let lastReasoningItemId = null;

  const emitPendingApproval = params => {
    if (!params || !params.approvalId) return;
    const key = `apr:${params.approvalId}:${params.currentRequirementId ? params.currentRequirementId.sourceIndex : 0}`;
    if (seenRequests.has(key)) return;
    seenRequests.add(key);

    if (req.accessMode === 'full') {
      const allowChoice = (params.availableChoices || []).find(c => /approv/i.test(c.decision || '')) || (params.availableChoices || [])[0];
      if (allowChoice) {
        rpc.request('approval/decide', {
          commandId: uuidv7(),
          sessionId: params.sessionId || sessionId,
          approvalId: params.approvalId,
          choiceId: allowChoice.choiceId,
          requirementId: params.currentRequirementId,
        }, 10000).catch(() => {});
        return;
      }
    }

    const nativeRequestId = `apr:${params.approvalId}`;
    pendingApprovals.set(nativeRequestId, { kind: 'approval', params });
    const rawChoices = Array.isArray(params.availableChoices) && params.availableChoices.length
      ? params.availableChoices
      : [
          { choiceId: 'approve', label: 'Allow once', decision: 'approved', scope: 'once' },
          { choiceId: 'deny', label: 'Deny', decision: 'denied', scope: 'once' },
        ];
    const choices = rawChoices.map(c => ({
      id: String(c.choiceId),
      label: String(c.label || c.choiceId),
      effect: /approv/i.test(String(c.decision || c.choiceId)) ? 'allow' : 'deny',
      scope: c.scope || 'once',
    }));
    let parsedInput = null;
    try { parsedInput = params.rawArgs ? JSON.parse(params.rawArgs) : null; } catch {}
    emit({
      kind: 'approval_request',
      nativeRequestId,
      approvalKind: 'permission',
      subject: describeApprovalSubject(params),
      detail: {
        toolName: params.toolName || (params.subject && params.subject.toolName) || '',
        command: (params.subject && params.subject.command) || '',
        input: parsedInput,
        subagentOrigin: params.subagentOrigin || null,
      },
      choices,
    });
  };

  const emitPendingUserInput = params => {
    if (!params || !params.userInputId) return;
    const key = `ui:${params.userInputId}`;
    if (seenRequests.has(key)) return;
    seenRequests.add(key);

    const nativeRequestId = `ui:${params.userInputId}`;
    pendingApprovals.set(nativeRequestId, { kind: 'userInput', params });
    const qs = Array.isArray(params.questions) ? params.questions : [];
    const firstQ = qs[0] || {};
    const opts = Array.isArray(firstQ.options) ? firstQ.options : [];
    const choices = opts.length
      ? opts.map(o => ({
          id: String(o.label),
          label: o.description ? `${o.label} — ${o.description}` : String(o.label),
          effect: 'other',
          scope: 'once',
        }))
      : [
          { id: 'Continue', label: 'Continue', effect: 'allow', scope: 'once' },
          { id: 'Cancel', label: 'Cancel', effect: 'deny', scope: 'once' },
        ];
    emit({
      kind: 'approval_request',
      nativeRequestId,
      approvalKind: 'question',
      subject: firstQ.question || firstQ.header || 'Muse Code asks for your input',
      detail: { questions: qs, allowFreeText: true },
      choices,
    });
  };

  const done = new Promise((resolve, reject) => {
    const finish = (outcome, err) => {
      if (settled) return;
      settled = true;
      aborter.cancel();
      rpc.kill();
      if (err) reject(err);
      else resolve(outcome);
    };

    const translateHostPath = rawPath => {
      if (!rawPath || typeof rawPath !== 'string' || !binds.length) return rawPath || null;
      const abs = path.resolve(rawPath);
      for (const [from, to] of binds) {
        const toAbs = path.resolve(to);
        if (abs === toAbs || abs.startsWith(toAbs + path.sep)) {
          return path.join(from, abs.slice(toAbs.length));
        }
      }
      return rawPath;
    };
    const resolveMusePaths = (rawPath, sid) =>
      resolveRealAndAlt(translateHostPath(rawPath) || findMuseSessionFile(hostAccountEnv, sid));

    forceCancel = () => {
      const rp = resolveMusePaths(sessionPath, sessionId);
      finish({
        status: 'cancelled',
        nativeSessionId: sessionId,
        nativeSessionPath: rp.sessionPath,
        nativeTurnId: turnId,
        altPaths: rp.altPaths,
        text: finalText.trimEnd(),
        usage,
      });
    };

    rpc.setHandlers({
      onClose(why) {
        if (!settled) {
          const rp = resolveMusePaths(sessionPath, sessionId);
          if (aborted) {
            finish({
              status: 'cancelled',
              nativeSessionId: sessionId,
              nativeSessionPath: rp.sessionPath,
              nativeTurnId: turnId,
              altPaths: rp.altPaths,
              text: finalText.trimEnd(),
              usage,
            });
          } else {
            finish(null, why);
          }
        }
      },
      onServerRequest(msg) {
        // SS5.3.3: respond `{}` immediately as presentation receipt; actual decision travels via command.
        if (msg.method === 'approval/request') {
          rpc.respond(msg.id, {});
          emitPendingApproval(msg.params || {});
        } else if (msg.method === 'userInput/request') {
          rpc.respond(msg.id, {});
          emitPendingUserInput(msg.params || {});
        } else {
          rpc.respondError(msg.id, `Unsupported server request: ${msg.method}`);
        }
      },
      onNotification(msg) {
        const p = msg.params || {};
        switch (msg.method) {
          case 'session/started':
            if (p.session && p.session.sessionId) {
              sessionId = p.session.sessionId;
              if (p.session.path) sessionPath = translateHostPath(p.session.path);
              const rp = resolveMusePaths(sessionPath, sessionId);
              if (rp.sessionPath) sessionPath = rp.sessionPath;
              emit({ kind: 'native_session', sessionId, sessionPath: rp.sessionPath, altPaths: rp.altPaths });
            }
            break;
          case 'turn/started':
            if (p.turnId) turnId = p.turnId;
            break;
          case 'approval/requested':
          case 'approval/updated':
            emitPendingApproval(p);
            break;
          case 'userInput/requested':
            emitPendingUserInput(p);
            break;
          case 'item/started':
          case 'item/updated': {
            const it = p.item || {};
            if (!it.itemId) break;
            const prev = itemById.get(it.itemId) || { kind: it.kind, textLen: 0, thinkSent: '', lastSummaryIdx: null, output: '' };
            prev.kind = it.kind || prev.kind;
            itemById.set(it.itemId, prev);

            if (it.kind === 'toolCall') {
              let parsedArgs = {};
              try { parsedArgs = it.args ? JSON.parse(it.args) : {}; } catch {}
              const callId = it.callId || it.itemId;
              prev.callId = callId;
              prev.toolName = it.tool || 'tool';
              if (!openToolIds.has(callId)) {
                openToolIds.add(callId);
                lastContentKind = 'tool';
                emit({
                  kind: 'tool_start',
                  callId,
                  name: prev.toolName,
                  args: parsedArgs,
                  summary: it.statusLine || summarizeArgs(prev.toolName, parsedArgs),
                });
              } else if (it.visibleOutput && it.visibleOutput !== prev.output) {
                prev.output = it.visibleOutput;
                emit({ kind: 'tool_update', callId, output: prev.output });
              }
            } else if (it.kind === 'subagent' || it.kind === 'workflow') {
              const callId = it.subagentId || it.itemId;
              prev.callId = callId;
              const title = it.role ? `${it.role}${it.objective ? ': ' + String(it.objective).slice(0, 80) : ''}` : String(it.objective || it.fallbackText || 'Subagent').slice(0, 100);
              if (!openToolIds.has(callId)) {
                openToolIds.add(callId);
                lastContentKind = 'tool';
                emit({
                  kind: 'tool_start',
                  callId,
                  name: it.kind,
                  args: { role: it.role || '', objective: it.objective || '' },
                  summary: title,
                });
              }
              emit({
                kind: 'subagent_event',
                subagentId: callId,
                parentCallId: callId,
                title,
                role: it.role || it.kind,
                status: it.status === 'inProgress' ? 'running' : 'completed',
                sessionId: it.childSessionId || null,
              });
            }
            break;
          }
          case 'item/delta': {
            const delta = typeof p.delta === 'string' ? p.delta : '';
            if (!delta || !p.itemId) break;
            const field = p.field || 'text';
            const rec = itemById.get(p.itemId) || { kind: null, textLen: 0, thinkSent: '', lastSummaryIdx: null, output: '' };
            itemById.set(p.itemId, rec);

            if (rec.kind === 'reasoning' || String(field).startsWith('summary')) {
              rec.kind = rec.kind || 'reasoning';
              const sumMatch = /^summary\.(\d+)$/.exec(String(field));
              const partIdx = sumMatch ? Number(sumMatch[1]) : null;
              if (!rec.thinkSent && lastContentKind === 'thinking' && lastReasoningItemId && lastReasoningItemId !== p.itemId) {
                emit({ kind: 'thinking_delta', delta: '\n\n' });
              } else if (rec.thinkSent && partIdx != null && rec.lastSummaryIdx != null && partIdx !== rec.lastSummaryIdx && !rec.thinkSent.endsWith('\n\n')) {
                const sep = rec.thinkSent.endsWith('\n') ? '\n' : '\n\n';
                rec.thinkSent += sep;
                emit({ kind: 'thinking_delta', delta: sep });
              }
              if (partIdx != null) rec.lastSummaryIdx = partIdx;
              rec.thinkSent += delta;
              lastContentKind = 'thinking';
              lastReasoningItemId = p.itemId;
              emit({ kind: 'thinking_delta', delta });
            } else if (rec.kind === 'toolCall' || field === 'output') {
              rec.kind = rec.kind || 'toolCall';
              rec.output = (rec.output + delta).slice(-12000);
              emit({ kind: 'tool_update', callId: rec.callId || p.itemId, output: rec.output });
            } else {
              rec.kind = rec.kind || 'agentMessage';
              rec.textLen += delta.length;
              finalText += delta;
              lastContentKind = 'text';
              emit({ kind: 'text_delta', delta });
            }
            break;
          }
          case 'item/completed': {
            const it = p.item || {};
            if (!it.itemId) break;
            const rec = itemById.get(it.itemId) || { kind: it.kind, textLen: 0, thinkSent: '', lastSummaryIdx: null, output: '' };
            itemById.set(it.itemId, rec);

            if (it.kind === 'agentMessage' && typeof it.text === 'string' && it.text.length > rec.textLen) {
              const tail = it.text.slice(rec.textLen);
              rec.textLen = it.text.length;
              finalText += tail;
              lastContentKind = 'text';
              emit({ kind: 'text_delta', delta: tail });
            } else if (it.kind === 'reasoning') {
              const fullThink = Array.isArray(it.summary) && it.summary.length
                ? it.summary.filter(Boolean).join('\n\n')
                : (typeof it.text === 'string' ? it.text : '');
              if (fullThink) {
                if (!rec.thinkSent) {
                  const sep = (lastContentKind === 'thinking' && lastReasoningItemId && lastReasoningItemId !== it.itemId) ? '\n\n' : '';
                  rec.thinkSent = fullThink;
                  lastContentKind = 'thinking';
                  lastReasoningItemId = it.itemId;
                  emit({ kind: 'thinking_delta', delta: sep + fullThink });
                } else if (fullThink.startsWith(rec.thinkSent) && fullThink.length > rec.thinkSent.length) {
                  const slice = fullThink.slice(rec.thinkSent.length);
                  rec.thinkSent = fullThink;
                  lastContentKind = 'thinking';
                  lastReasoningItemId = it.itemId;
                  emit({ kind: 'thinking_delta', delta: slice });
                }
              }
            } else if (it.kind === 'compaction') {
              if (!it.outcome || it.outcome === 'compacted') {
                emit({
                  kind: 'compaction',
                  summary: String(it.summary || it.fallbackText || 'Compacted earlier conversation history.'),
                  beforeTokens: Number(it.tokensBefore || 0),
                  afterTokens: Number(it.tokensAfter || 0),
                  source: 'muse-compact',
                });
              }
            } else if (it.kind === 'toolCall') {
              const callId = rec.callId || it.callId || it.itemId;
              const name = rec.toolName || it.tool || 'tool';
              const out = String(it.visibleOutput || it.failureReason || rec.output || '');
              const isErr = it.status === 'failed' || it.status === 'rejected' || !!it.failureReason;
              const diff = formatPatchSummaryDiff(it.patchSummary);
              let parsedArgs = null;
              if (it.args) {
                try {
                  const pArgs = typeof it.args === 'string' ? JSON.parse(it.args) : it.args;
                  if (pArgs && typeof pArgs === 'object') parsedArgs = pArgs;
                } catch {}
              }
              openToolIds.delete(callId);
              emit({ kind: 'tool_end', callId, name, ...(parsedArgs ? { args: parsedArgs } : {}), output: out, isError: isErr, diff });
            } else if (it.kind === 'subagent' || it.kind === 'workflow') {
              const callId = rec.callId || it.subagentId || it.itemId;
              const resText = (it.result && (it.result.summary || it.result.text)) || it.finalSummary || it.message || it.failureReason || '';
              const isErr = it.status === 'failed' || it.status === 'rejected' || !!it.failureReason;
              openToolIds.delete(callId);
              emit({
                kind: 'subagent_event',
                subagentId: callId,
                parentCallId: callId,
                title: it.role || it.kind,
                role: it.role || it.kind,
                status: isErr ? 'failed' : 'completed',
                summary: String(resText).slice(0, 2000),
                sessionId: it.childSessionId || null,
              });
              emit({ kind: 'tool_end', callId, name: it.kind, output: String(resText), isError: isErr });
            }
            break;
          }
          case 'session/tokenUsage': {
            const u = p.usage || {};
            const prevCtx = usage && usage.contextTokens ? usage.contextTokens : null;
            const norm = normalizeUsage({
              promptTokens: p.promptTokens ?? u.inputTokens ?? u.input_tokens ?? 0,
              cacheRead: u.cacheReadTokens ?? u.cache_read_tokens ?? u.cachedTokens ?? u.cached_tokens ?? 0,
              cacheWrite: u.cacheWriteTokens ?? u.cache_write_tokens ?? 0,
              output: u.outputTokens ?? u.output_tokens ?? 0,
              thinking: u.reasoningTokens ?? u.reasoning_tokens ?? 0,
              contextWindow: p.contextWindow ?? p.maxContextTokens ?? u.contextWindow ?? 0,
            }, {
              agentId: 'muse',
              modelId: req.modelId,
              prevContextTokens: prevCtx,
              source: 'muse-msp',
            });
            if (norm) {
              usage = norm;
              emit({ kind: 'usage', usage });
            }
            break;
          }
          case 'turn/completed': {
            const rp = resolveMusePaths(sessionPath, sessionId);
            if (p.turnId) turnId = p.turnId;
            if (p.usage && !usage) {
              usage = normalizeUsage(p.usage, { agentId: 'muse', modelId: req.modelId, source: 'muse-msp' });
            }
            for (const cid of openToolIds) {
              emit({ kind: 'tool_end', callId: cid, name: 'tool', output: '', isError: p.terminal === 'failed' });
            }
            openToolIds.clear();

            if (p.terminal === 'cancelled' || p.terminal === 'interrupted' || aborted) {
              finish({
                status: 'cancelled',
                nativeSessionId: sessionId,
                nativeSessionPath: rp.sessionPath,
                nativeTurnId: turnId,
                altPaths: rp.altPaths,
                text: finalText.trimEnd(),
                usage,
              });
            } else if (p.terminal === 'failed' || p.error) {
              const errMsg = String((p.error && (p.error.message || p.error.reason)) || p.reason || 'Muse Code turn failed');
              finish(null, new Error(errMsg));
            } else {
              finish({
                status: 'completed',
                nativeSessionId: sessionId,
                nativeSessionPath: rp.sessionPath,
                nativeTurnId: turnId,
                altPaths: rp.altPaths,
                text: finalText.trimEnd(),
                usage,
              });
            }
            break;
          }
        }
      },
    });

    (async () => {
      try {
        const initRes = await rpc.request('initialize', {
          clientInfo: { name: 'chattering_v2', title: 'Chattering v2', version: '2.0' },
          capabilities: { requestedCapabilities: ['sessionMcp'], userInputDialogs: true },
        }, 12000);
        rpc.notify('initialized');

        const granted = new Set((initRes && initRes.grantedCapabilities) || []);
        const canSessionMcp = granted.has('sessionMcp') && !!mcpScript;
        const sessionConfig = canSessionMcp ? {
          mcpServers: {
            chattering: {
              transport: 'stdio',
              command: process.execPath,
              args: [mcpScript],
              mode: 'optional',
              env: chatteringMcpEnv(req, mergedEnv),
            },
          },
        } : undefined;

        let usedNativeHistory = false;
        let isFreshSession = false;

        if (req.forkFrom && req.forkFrom.nativeSessionId) {
          try {
            const forkParams = {
              commandId: uuidv7(),
              sessionId: req.forkFrom.nativeSessionId,
              excludeItems: true,
              ...(req.forkFrom.nativeTurnId ? { cutPoint: { lastTurnId: req.forkFrom.nativeTurnId } } : {}),
            };
            const fRes = await rpc.request('session/fork', forkParams, 20000);
            if (fRes && fRes.session && fRes.session.sessionId) {
              sessionId = fRes.session.sessionId;
              sessionPath = translateHostPath(fRes.session.path) || sessionPath;
              usedNativeHistory = true;
              // MSP `session/fork` schema omits `config?: SessionConfig`; attach `chattering`
              // MCP server immediately via `session/resume` so forked sessions keep delegation tools!
              if (sessionConfig) {
                await rpc.request('session/resume', {
                  commandId: uuidv7(),
                  sessionId,
                  excludeItems: true,
                  config: sessionConfig,
                }, 10000).catch(() => {});
              }
              const rp = resolveMusePaths(sessionPath, sessionId);
              if (rp.sessionPath) sessionPath = rp.sessionPath;
              emit({ kind: 'native_session', sessionId, sessionPath: rp.sessionPath, altPaths: rp.altPaths });
            }
          } catch {
            sessionId = null;
          }
        } else if (sessionId) {
          try {
            const rRes = await rpc.request('session/resume', {
              commandId: uuidv7(),
              sessionId,
              excludeItems: true,
              ...(sessionConfig ? { config: sessionConfig } : {}),
            }, 20000);
            if (rRes && rRes.session && rRes.session.sessionId) {
              sessionId = rRes.session.sessionId;
              sessionPath = translateHostPath(rRes.session.path) || sessionPath;
              usedNativeHistory = true;
              const rp = resolveMusePaths(sessionPath, sessionId);
              if (rp.sessionPath) sessionPath = rp.sessionPath;
              emit({ kind: 'native_session', sessionId, sessionPath: rp.sessionPath, altPaths: rp.altPaths });
            }
          } catch {
            sessionId = null;
          }
        }

        if (usedNativeHistory && sessionId) {
          await rpc.request('session/setApprovalMode', {
            commandId: uuidv7(),
            sessionId,
            mode: approvalMode,
          }, 8000).catch(() => {});
          if (req.modelId && req.modelId !== 'default') {
            await rpc.request('session/setModel', {
              commandId: uuidv7(),
              sessionId,
              modelId: req.modelId,
            }, 8000).catch(() => {});
          }
        } else {
          isFreshSession = true;
          const sRes = await rpc.request('session/start', {
            commandId: uuidv7(),
            workspaceRoot: cwd,
            approvalMode,
            ...(req.modelId && req.modelId !== 'default' ? { modelId: req.modelId } : {}),
            ...(sessionConfig ? { config: sessionConfig } : {}),
          }, 20000);
          if (sRes && sRes.session && sRes.session.sessionId) {
            sessionId = sRes.session.sessionId;
            sessionPath = translateHostPath(sRes.session.path) || sessionPath;
            const rp = resolveMusePaths(sessionPath, sessionId);
            if (rp.sessionPath) sessionPath = rp.sessionPath;
            emit({ kind: 'native_session', sessionId, sessionPath: rp.sessionPath, altPaths: rp.altPaths });
          }
        }

        let promptBody = String(req.promptText || '');
        if (!usedNativeHistory && Array.isArray(req.handoffTurns) && req.handoffTurns.length > 0) {
          promptBody = renderPromptWithHistory(req.handoffTurns, promptBody, 'Muse Code');
        }
        const museAddendum = composeSystemPromptAddendum({
          prefix: 'chattering:',
          modeStep: (isFreshSession || (req.modeStep && req.modeStep.changed)) ? req.modeStep : null,
          includeChatteringNote: Boolean(isFreshSession && canSessionMcp),
        });
        if (museAddendum) {
          promptBody = museAddendum + '\n\n' + promptBody;
        }

        const input = [];
        for (const img of req.images || []) {
          if (img && img.data) {
            input.push({
              type: 'image',
              mediaType: img.mimeType || 'image/png',
              base64Data: String(img.data),
            });
          }
        }
        input.push({ type: 'text', text: promptBody, ...(isFreshSession && canSessionMcp ? {} : {}) });

        const supportedEfforts = (req.modelDescriptor && Array.isArray(req.modelDescriptor.efforts) && req.modelDescriptor.efforts.length)
          ? req.modelDescriptor.efforts
          : EFFORTS;
        const nativeEffort = mapEffortToNative(req.effort, supportedEfforts);
        const turnRes = await rpc.request('turn/start', {
          commandId: uuidv7(),
          sessionId,
          input,
          ...(req.promptText && promptBody !== req.promptText ? { displayText: String(req.promptText) } : {}),
          ...(nativeEffort ? { reasoningEffort: nativeEffort } : {}),
        }, 20000);
        if (turnRes && turnRes.turnId) turnId = turnRes.turnId;
      } catch (e) {
        if (aborted) forceCancel();
        else finish(null, e);
      }
    })();
  });

  return {
    abort(opts = {}) {
      aborted = true;
      aborter.trigger(opts);
    },
    respondApproval(nativeRequestId, choiceId, extra = {}) {
      const pending = pendingApprovals.get(String(nativeRequestId));
      if (!pending) return false;
      pendingApprovals.delete(String(nativeRequestId));

      if (pending.kind === 'approval') {
        const p = pending.params;
        rpc.request('approval/decide', {
          commandId: uuidv7(),
          sessionId: p.sessionId || sessionId,
          approvalId: p.approvalId,
          choiceId: String(choiceId),
          requirementId: p.currentRequirementId,
          ...(typeof extra.feedback === 'string' && extra.feedback ? { feedback: extra.feedback } : {}),
        }, 10000).catch(() => {});
        return true;
      }

      if (pending.kind === 'userInput') {
        const p = pending.params;
        const qs = Array.isArray(p.questions) ? p.questions : [];
        const freeText = typeof extra.freeText === 'string' && extra.freeText.trim() ? extra.freeText.trim() : null;
        if (!freeText && choiceId === 'Cancel' && (!qs.length || !(qs[0].options || []).some(o => o.label === 'Cancel'))) {
          rpc.request('userInput/cancel', {
            commandId: uuidv7(),
            sessionId: p.sessionId || sessionId,
            userInputId: p.userInputId,
          }, 10000).catch(() => {});
          return true;
        }
        const answers = qs.length
          ? qs.map((q, idx) => ({
              questionId: q.id,
              ...(idx === 0 && freeText ? { freeText } : { selectedLabel: String(choiceId) }),
            }))
          : [{ questionId: 'default', ...(freeText ? { freeText } : { selectedLabel: String(choiceId) }) }];
        rpc.request('userInput/answer', {
          commandId: uuidv7(),
          sessionId: p.sessionId || sessionId,
          userInputId: p.userInputId,
          answers,
        }, 10000).catch(() => {});
        return true;
      }

      return false;
    },
    done,
  };
}

module.exports = {
  id: 'muse',
  discover,
  runTurn,
};
