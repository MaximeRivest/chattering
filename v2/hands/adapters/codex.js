'use strict';
// Codex Translator Plug (`codex app-server`, JSON-RPC 2.0 over stdio).
//
// Full parity support in Chattering v2:
//   - Discovers real models, rate limits, and alternate accounts (`~/.codex-accounts/*`)
//   - Full streaming: thinking summaries, answer text, live command output, diffs,
//     and inline subagent / collab items (`subagent_event`)
//   - FULL clickable interactive approval cards (`ask` mode: command execution,
//     file change, and `requestUserInput` multiple-choice + write-in prompts)
//   - Turn-exact native branching via `thread/fork` (`lastTurnId`), seamless
//     cross-agent catch-up via `thread/inject_items`, and kernel `bwrap` `Just look`
//   - Releases the app-server process immediately after turn settlement so
//     Codex's single-writer thread lock never locks out desktop Codex

const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const {
  makeAdapterDescriptor,
  capabilitySupported,
  mapEffortToNative,
  normalizeUsage,
} = require('../../protocol/schema.js');
const { renderPromptWithHistory } = require('../../protocol/handoff.js');
const { findBin, findBwrap, wrapCommand, cleanChildEnv, homeDir } = require('../sandbox.js');
const {
  resolveRealAndAlt,
  chatteringMcpScript,
  chatteringMcpEnv,
  chatteringToolNote,
  listNamedAccountDirs,
  USE_PROCESS_GROUP,
  isProcessGroupAlive,
  terminateProcessTree,
  createAbortEscalator,
} = require('./base.js');

function accountEnv(account, env = process.env) {
  if (!account || account === 'default') return {};
  const dir = path.join(homeDir(env), '.codex-accounts', account);
  if (!fs.existsSync(dir)) {
    throw Object.assign(new Error(`Codex account "${account}" not found.`), { status: 404 });
  }
  return { CODEX_HOME: dir };
}

function findCodexRolloutFile(env, threadId) {
  if (!threadId) return null;
  const root = path.join(env.CODEX_HOME || path.join(homeDir(env), '.codex'), 'sessions');
  const stack = [root];
  let guard = 0;
  while (stack.length && guard < 400) {
    const dir = stack.pop();
    guard++;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile() && e.name.includes(threadId) && /\.(jsonl|json)$/.test(e.name)) return full;
    }
  }
  return null;
}

const EFFORTS = ['low', 'medium', 'high', 'xhigh'];
const MODEL_CACHE_MS = 5 * 60 * 1000;
const APPROVAL_METHODS = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/tool/requestUserInput',
]);
const catalogCache = new Map();
const catalogInflight = new Map();

function findCodex(env = process.env) {
  const override = env.CHATTERING_CODEX || process.env.CHATTERING_CODEX;
  if (override && fs.existsSync(override)) return override;
  return findBin('codex', env, [
    path.join(homeDir(env), '.nix-profile', 'bin', 'codex'),
    '/run/current-system/sw/bin/codex',
    '/usr/local/bin/codex',
  ]);
}

function startRpcClient(launchFile, launchArgs, env, cwd, extraEnv = {}) {
  const child = spawn(launchFile, launchArgs, {
    cwd: cwd || homeDir(env),
    env: cleanChildEnv(env, extraEnv),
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
  child.on('close', code => cleanup(new Error(`Codex exited (code ${code})${stderr ? ': ' + stderr.trim().split('\n').pop() : ''}`)));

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

  const request = (method, params = {}, timeoutMs = 20000) => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Codex timed out waiting for ${method}`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer, method });
      if (!write({ jsonrpc: '2.0', id, method, params })) {
        clearTimeout(timer);
        pending.delete(id);
        reject(new Error('Codex process is not running.'));
      }
    });
  };

  const notify = (method, params) => write({ jsonrpc: '2.0', method, ...(params ? { params } : {}) });
  const respond = (id, result) => write({ jsonrpc: '2.0', id, result });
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
  const bin = findCodex(env);
  if (!bin) {
    return [makeAdapterDescriptor({
      id: 'codex',
      name: 'Codex',
      maker: 'OpenAI',
      available: false,
      unavailableReason: 'Codex CLI (`codex`) is not installed on this machine.',
    })];
  }

  const accounts = listNamedAccountDirs('.codex-accounts', env);
  const hasBwrap = !!findBwrap(env);

  const fetchAccount = (account, slot) => {
    const existing = catalogInflight.get(slot);
    if (existing) return existing;
    const p = (async () => {
      const at = Date.now();
      const mergedEnv = { ...env, ...accountEnv(account, env) };
      const version = await new Promise(res => execFile(bin, ['--version'], { env: cleanChildEnv(mergedEnv), timeout: 5000 }, (e, so) => res(e ? null : String(so || '').trim().split('\n')[0]))).catch(() => null);
      let models = [];
      let quota = null;
      let error = null;
      const rpc = startRpcClient(bin, ['app-server'], mergedEnv, cwd);
      try {
        await rpc.request('initialize', { clientInfo: { name: 'chattering-v2', title: 'Chattering v2', version: '2' } }, 10000);
        rpc.notify('initialized');
        const mRes = await rpc.request('model/list', {}, 12000).catch(() => null);
        const rawList = mRes && (Array.isArray(mRes.data) ? mRes.data : Array.isArray(mRes.models) ? mRes.models : []);
        models = rawList.filter(m => m && (m.id || m.model)).map(m => {
          const id = m.id || m.model;
          const efforts = Array.isArray(m.supportedReasoningEfforts) && m.supportedReasoningEfforts.length
            ? m.supportedReasoningEfforts.map(e => typeof e === 'string' ? e : (e && e.reasoningEffort) || '').filter(Boolean)
            : EFFORTS;
          const cw = Number(m.contextWindow ?? m.context_window ?? m.maxContextTokens ?? m.max_context_tokens ?? m.modelContextWindow ?? 0);
          return {
            id,
            label: m.displayName || m.name || id,
            group: 'Codex',
            ...(Number.isFinite(cw) && cw > 0 ? { contextWindow: Math.round(cw) } : {}),
            efforts,
            supportsImages: true,
          };
        });
        const rRes = await rpc.request('account/rateLimits/read', {}, 6000).catch(() => null);
        const rl = rRes && (rRes.rateLimits || rRes);
        if (rl && rl.primary && typeof rl.primary.usedPercent === 'number') {
          const bits = [`${Math.round(rl.primary.usedPercent)}% of primary`];
          if (rl.secondary && typeof rl.secondary.usedPercent === 'number') bits.push(`${Math.round(rl.secondary.usedPercent)}% of weekly`);
          quota = { label: bits.join(' · ') };
        }
      } catch (e) {
        error = e.message;
      } finally {
        rpc.kill();
      }
      if (!models.length && !error) {
        models = [{ id: 'gpt-5.4', label: 'GPT-5.4', group: 'Codex', efforts: EFFORTS, supportsImages: true }];
      }
      const prev = catalogCache.get(slot);
      const entry = (error && prev && prev.models && prev.models.length)
        ? { ...prev, at }
        : { at, version, models, quota, error };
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
      id: 'codex',
      name: 'Codex',
      maker: 'OpenAI',
      account,
      accountLabel: account === 'default' ? 'Codex' : `Codex (${account})`,
      available: hit.models.length > 0 && !hit.error,
      unavailableReason: hit.error,
      version: hit.version,
      models: hit.models,
      defaultModelId: hit.models[0] ? hit.models[0].id : null,
      quota: hit.quota,
      capabilities: {
        streaming: capabilitySupported('codex-app-server'),
        images: capabilitySupported('codex-app-server'),
        thinking: capabilitySupported('codex-app-server'),
        look: hasBwrap ? capabilitySupported('bwrap+codex-ro') : capabilitySupported('codex-read-only-sandbox'),
        ask: capabilitySupported('codex-jsonrpc-approvals'),
        full: capabilitySupported('codex-full-access'),
        nativeContinue: capabilitySupported('codex-thread-resume'),
        nativeFork: capabilitySupported('codex-thread-fork'),
        steer: capabilitySupported('codex-turn-steer'),
      },
    });
  }));

  return out;
}

function approvalFromCodexRequest(rpcMsg) {
  const p = rpcMsg.params || {};
  const method = rpcMsg.method;
  if (method === 'item/commandExecution/requestApproval') {
    const cmd = p.command || (Array.isArray(p.commandActions) && p.commandActions[0] && p.commandActions[0].command) || 'command';
    return {
      approvalKind: 'permission',
      subject: `Allow Codex to run: ${String(cmd).slice(0, 180)}`,
      detail: { command: cmd, cwd: p.cwd || '', reason: p.reason || '' },
      choices: [
        { id: 'accept', label: 'Allow once', effect: 'allow', scope: 'once' },
        { id: 'acceptForSession', label: 'Allow for this session', effect: 'allow', scope: 'session' },
        { id: 'decline', label: 'Deny', effect: 'deny', scope: 'once' },
      ],
    };
  }
  if (method === 'item/fileChange/requestApproval') {
    const files = Array.isArray(p.changes) ? p.changes.map(c => c.path).filter(Boolean).join(', ') : '';
    return {
      approvalKind: 'permission',
      subject: files ? `Allow Codex to edit ${files}` : 'Allow Codex to edit workspace files',
      detail: { changes: p.changes || [], reason: p.reason || '' },
      choices: [
        { id: 'accept', label: 'Allow edit', effect: 'allow', scope: 'once' },
        { id: 'acceptForSession', label: 'Allow edits this session', effect: 'allow', scope: 'session' },
        { id: 'decline', label: 'Deny', effect: 'deny', scope: 'once' },
      ],
    };
  }
  const questions = Array.isArray(p.questions) ? p.questions : [];
  const firstQ = questions[0] || {};
  const opts = Array.isArray(firstQ.options) ? firstQ.options : [];
  return {
    approvalKind: 'question',
    subject: firstQ.question || p.prompt || 'Codex asks for your input',
    detail: { questions, allowFreeText: true },
    choices: opts.length
      ? opts.map(o => ({ id: String(o.label || o.id || o), label: String(o.label || o), effect: 'other', scope: 'once' }))
      : [
          { id: 'accept', label: 'Continue', effect: 'allow', scope: 'once' },
          { id: 'cancel', label: 'Cancel', effect: 'deny', scope: 'once' },
        ],
  };
}

function runTurn(req, emit) {
  const env = req.env || process.env;
  const bin = findCodex(env);
  if (!bin) {
    return {
      abort: () => {},
      respondApproval: () => false,
      done: Promise.reject(new Error('Codex CLI (`codex`) is not installed.')),
    };
  }

  const cwd = req.cwd && fs.existsSync(req.cwd) ? req.cwd : homeDir(env);
  const account = req.accountId || 'default';
  let acctEnv;
  try {
    acctEnv = accountEnv(account, env);
  } catch (e) {
    return { abort: () => {}, respondApproval: () => false, done: Promise.reject(e) };
  }
  const mergedEnv = { ...env, ...acctEnv };

  const mcpScript = mergedEnv && (mergedEnv.CHATTERING_PORT || mergedEnv.CHATTERING_TOKEN || mergedEnv.CHATTERING_TOKEN_FILE)
    ? chatteringMcpScript()
    : null;
  const codexExtraArgs = [];
  const codexExtraEnv = {};
  if (mcpScript) {
    Object.assign(codexExtraEnv, chatteringMcpEnv(req, mergedEnv));
    codexExtraArgs.push(
      '-c', `mcp_servers.chattering.command=${JSON.stringify(process.execPath)}`,
      '-c', `mcp_servers.chattering.args=[${JSON.stringify(mcpScript)}]`
    );
  }

  const appServerArgs = [...codexExtraArgs, 'app-server'];
  let launch = { file: bin, args: appServerArgs };
  if (req.accessMode === 'look' && findBwrap(mergedEnv)) {
    const codexStateDir = mergedEnv.CODEX_HOME || path.join(homeDir(mergedEnv), '.codex');
    fs.mkdirSync(codexStateDir, { recursive: true, mode: 0o700 });
    launch = wrapCommand(bin, appServerArgs, {
      agentId: 'codex',
      cwd,
      access: 'look',
      extraWritable: [codexStateDir],
      env: mergedEnv,
    });
  }

  const rpc = startRpcClient(launch.file, launch.args, mergedEnv, cwd, codexExtraEnv);
  const pendingApprovals = new Map(); // nativeRequestId -> rpcMsg
  let threadId = req.nativeSessionId || null;
  let threadPath = req.nativeSessionPath || null;
  let turnId = null;
  let aborted = false;
  let settled = false;
  let forceCancel = null;
  let finalText = '';
  let usage = null;
  const toolOut = new Map();
  const aborter = createAbortEscalator({
    getChild: () => rpc.child,
    isSettled: () => settled,
    onGraceful: () => {
      if (threadId && turnId) {
        rpc.request('turn/interrupt', { threadId, turnId }, 4000).catch(() => {});
      }
    },
    signals: [
      { signal: 'SIGTERM', delayMs: 800 },
      { signal: 'SIGKILL', delayMs: 2800 },
    ],
    forceSettleDelayMs: 3800,
    onForceSettle: () => { if (forceCancel) forceCancel(); },
  });

  const sandbox = req.accessMode === 'look' ? 'read-only' : req.accessMode === 'full' ? 'danger-full-access' : 'workspace-write';
  const approvalPolicy = req.accessMode === 'ask' ? 'on-request' : 'never';

  const done = new Promise((resolve, reject) => {
    const finish = (outcome, err) => {
      if (settled) return;
      settled = true;
      aborter.cancel();
      rpc.kill();
      if (err) reject(err);
      else resolve(outcome);
    };

    forceCancel = () => {
      const rp = resolveRealAndAlt(threadPath || findCodexRolloutFile(mergedEnv, threadId));
      finish({
        status: 'cancelled',
        nativeSessionId: threadId,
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
          const rp = resolveRealAndAlt(threadPath || findCodexRolloutFile(mergedEnv, threadId));
          if (aborted) {
            finish({
              status: 'cancelled',
              nativeSessionId: threadId,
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
        if (!APPROVAL_METHODS.has(msg.method)) {
          rpc.respondError(msg.id, `Chattering v2 does not handle ${msg.method}.`);
          return;
        }
        if (req.accessMode === 'full') {
          rpc.respond(msg.id, { decision: 'accept' });
          return;
        }
        const nativeRequestId = String(msg.id);
        pendingApprovals.set(nativeRequestId, msg);
        const card = approvalFromCodexRequest(msg);
        emit({ kind: 'approval_request', nativeRequestId, ...card });
      },
      onNotification(msg) {
        const p = msg.params || {};
        switch (msg.method) {
          case 'thread/started':
            if (p.thread && p.thread.id) {
              threadId = p.thread.id;
              if (p.thread.path || p.thread.rolloutPath) threadPath = p.thread.path || p.thread.rolloutPath;
              const rp = resolveRealAndAlt(threadPath || findCodexRolloutFile(mergedEnv, threadId));
              if (rp.sessionPath) threadPath = rp.sessionPath;
              emit({ kind: 'native_session', sessionId: threadId, sessionPath: rp.sessionPath, altPaths: rp.altPaths });
            }
            break;
          case 'turn/started':
            if (p.turn && p.turn.id) turnId = p.turn.id;
            break;
          case 'item/agentMessage/delta':
            if (p.delta) {
              finalText += p.delta;
              emit({ kind: 'text_delta', delta: p.delta });
            }
            break;
          case 'item/reasoning/summaryTextDelta':
          case 'item/reasoning/textDelta':
            if (p.delta) emit({ kind: 'thinking_delta', delta: p.delta });
            break;
          case 'item/commandExecution/outputDelta':
          case 'item/fileChange/outputDelta': {
            const txt = ((toolOut.get(p.itemId) || '') + (p.delta || '')).slice(-8000);
            toolOut.set(p.itemId, txt);
            emit({ kind: 'tool_update', callId: p.itemId, output: txt });
            break;
          }
          case 'item/started': {
            const item = p.item || {};
            if (item.type === 'commandExecution') {
              const cmd = item.command || (Array.isArray(item.commandActions) && item.commandActions[0] && item.commandActions[0].command) || '';
              emit({ kind: 'tool_start', callId: item.id, name: 'shell', args: { command: cmd }, summary: String(cmd).slice(0, 160) });
            } else if (item.type === 'fileChange') {
              const files = (item.changes || []).map(c => c.path).filter(Boolean).join(', ');
              emit({ kind: 'tool_start', callId: item.id, name: 'apply_patch', args: { changes: item.changes || [] }, summary: files.slice(0, 160) });
            } else if (item.type === 'collabAgentToolCall' || item.type === 'subagent') {
              const title = String(item.agentRole || item.tool || 'Subagent').slice(0, 120);
              emit({ kind: 'tool_start', callId: item.id, name: 'subagent', args: { prompt: item.prompt || '' }, summary: title });
              emit({
                kind: 'subagent_event',
                subagentId: item.id,
                parentCallId: item.id,
                title,
                role: String(item.agentRole || 'subagent'),
                status: 'running',
                summary: String(item.prompt || '').slice(0, 300),
                sessionId: item.receiverThreadId || null,
              });
            } else if (item.type === 'mcpToolCall' || item.type === 'webSearch' || item.type === 'dynamicToolCall') {
              let parsedArgs = item.arguments;
              if (typeof parsedArgs === 'string') { try { parsedArgs = JSON.parse(parsedArgs); } catch {} }
              emit({ kind: 'tool_start', callId: item.id, name: item.tool || item.type, args: (parsedArgs && typeof parsedArgs === 'object') ? parsedArgs : { query: item.query || '' }, summary: String(item.query || item.tool || '').slice(0, 160) });
            }
            break;
          }
          case 'item/completed': {
            const item = p.item || {};
            if (item.type === 'collabAgentToolCall' || item.type === 'subagent') {
              const out = String(item.result || item.message || '');
              const isError = item.status === 'failed' || !!item.error;
              emit({
                kind: 'subagent_event',
                subagentId: item.id,
                parentCallId: item.id,
                title: String(item.agentRole || item.tool || 'Subagent').slice(0, 120),
                role: String(item.agentRole || 'subagent'),
                status: isError ? 'failed' : 'completed',
                summary: out.slice(0, 1000),
                sessionId: item.receiverThreadId || null,
              });
              emit({ kind: 'tool_end', callId: item.id, name: 'subagent', output: out, isError });
            } else if (item.type === 'commandExecution' || item.type === 'fileChange' || item.type === 'mcpToolCall' || item.type === 'webSearch' || item.type === 'dynamicToolCall') {
              const out = item.type === 'commandExecution'
                ? String(item.aggregatedOutput || toolOut.get(item.id) || '')
                : item.type === 'fileChange'
                  ? (item.changes || []).map(c => c.diff || c.path).join('\n')
                  : String((item.result && typeof item.result === 'string' ? item.result : JSON.stringify(item.result || '')) || '');
              const isError = item.status === 'failed' || item.status === 'declined' || (typeof item.exitCode === 'number' && item.exitCode !== 0) || !!item.error;
              let doneArgs = null;
              if (item.arguments != null) {
                let parsed = item.arguments;
                if (typeof parsed === 'string') { try { parsed = JSON.parse(parsed); } catch {} }
                if (parsed && typeof parsed === 'object') doneArgs = parsed;
              }
              emit({
                kind: 'tool_end',
                callId: item.id,
                name: item.type === 'commandExecution' ? 'shell' : item.type === 'fileChange' ? 'apply_patch' : (item.tool || item.type),
                ...(doneArgs ? { args: doneArgs } : {}),
                output: out,
                isError,
                diff: item.type === 'fileChange' ? out : null,
              });
              toolOut.delete(item.id);
            }
            break;
          }
          case 'thread/compacted':
            emit({
              kind: 'compaction',
              summary: String(p.summary || 'Codex compacted earlier conversation history.'),
              beforeTokens: Number((usage && usage.contextTokens) || 0),
              source: 'codex-compact',
            });
            break;
          case 'thread/tokenUsage/updated': {
            const rawUsage = p.tokenUsage || p.usage || null;
            const prevCtx = usage && usage.contextTokens ? usage.contextTokens : null;
            const norm = rawUsage ? normalizeUsage(rawUsage, {
              agentId: 'codex',
              modelId: req.modelId,
              prevContextTokens: prevCtx,
              source: 'codex-rpc',
            }) : null;
            if (norm) {
              usage = norm;
              emit({ kind: 'usage', usage });
            }
            break;
          }
          case 'turn/completed': {
            const turn = p.turn || {};
            if (turn.id) turnId = turn.id;
            const rp = resolveRealAndAlt(threadPath || findCodexRolloutFile(mergedEnv, threadId));
            if (turn.status === 'interrupted' || aborted) {
              finish({
                status: 'cancelled',
                nativeSessionId: threadId,
                nativeSessionPath: rp.sessionPath,
                nativeTurnId: turnId,
                altPaths: rp.altPaths,
                text: finalText.trimEnd(),
                usage,
              });
            } else if (turn.status === 'failed' || turn.error) {
              const errMsg = String((turn.error && (turn.error.message || turn.error)) || 'Codex turn failed');
              finish(null, new Error(errMsg));
            } else {
              finish({
                status: 'completed',
                nativeSessionId: threadId,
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
        await rpc.request('initialize', { clientInfo: { name: 'chattering-v2', title: 'Chattering v2', version: '2' } }, 12000);
        rpc.notify('initialized');

        const baseOpts = {
          cwd,
          sandbox,
          approvalPolicy,
          ...(req.modelId ? { model: req.modelId } : {}),
        };

        let usedNativeThread = false;
        if (req.forkFrom && req.forkFrom.nativeSessionId) {
          try {
            const r = await rpc.request('thread/fork', {
              threadId: req.forkFrom.nativeSessionId,
              ...(req.forkFrom.nativeTurnId ? { lastTurnId: req.forkFrom.nativeTurnId } : {}),
              excludeTurns: true,
              ...baseOpts,
            }, 20000);
            threadId = (r && r.thread && r.thread.id) || threadId;
            if (r && r.thread && (r.thread.path || r.thread.rolloutPath)) threadPath = r.thread.path || r.thread.rolloutPath;
            if (threadId) {
              usedNativeThread = true;
              const rp = resolveRealAndAlt(threadPath || findCodexRolloutFile(mergedEnv, threadId));
              if (rp.sessionPath) threadPath = rp.sessionPath;
              emit({ kind: 'native_session', sessionId: threadId, sessionPath: rp.sessionPath, altPaths: rp.altPaths });
            }
          } catch {
            threadId = null;
          }
        } else if (threadId) {
          const r = await rpc.request('thread/resume', { threadId, excludeTurns: true, ...baseOpts }, 20000);
          threadId = (r && r.thread && r.thread.id) || threadId;
          if (r && r.thread && (r.thread.path || r.thread.rolloutPath)) threadPath = r.thread.path || r.thread.rolloutPath;
          usedNativeThread = true;
        }

        let promptBody = String(req.promptText || '');
        if (!usedNativeThread) {
          const r = await rpc.request('thread/start', {
            ...baseOpts,
            ...(mcpScript ? { developerInstructions: chatteringToolNote('chattering:') } : {}),
          }, 20000);
          threadId = (r && r.thread && r.thread.id) || threadId;
          if (r && r.thread && (r.thread.path || r.thread.rolloutPath)) threadPath = r.thread.path || r.thread.rolloutPath;
          if (threadId) {
            const rp = resolveRealAndAlt(threadPath || findCodexRolloutFile(mergedEnv, threadId));
            if (rp.sessionPath) threadPath = rp.sessionPath;
            emit({ kind: 'native_session', sessionId: threadId, sessionPath: rp.sessionPath, altPaths: rp.altPaths });
          }

          if (Array.isArray(req.handoffTurns) && req.handoffTurns.length > 0) {
            const items = req.handoffTurns.map(t => ({
              type: 'message',
              role: t.role === 'user' ? 'user' : 'assistant',
              content: [{ type: t.role === 'user' ? 'input_text' : 'output_text', text: t.text }],
            }));
            let injectedOk = false;
            try {
              await rpc.request('thread/inject_items', { threadId, items }, 15000);
              injectedOk = true;
            } catch {}
            if (!injectedOk) {
              // Never silently drop handed-off history (or Turn 1 project memory) if
              // thread/inject_items is unsupported or rejects an oversized batch.
              promptBody = renderPromptWithHistory(req.handoffTurns, promptBody, 'Codex');
            }
          }
        }

        const input = [{ type: 'text', text: promptBody }];
        for (const img of req.images || []) {
          if (img && img.data) {
            input.push({ type: 'image', url: `data:${img.mimeType || 'image/png'};base64,${img.data}` });
          }
        }
        const nativeEffort = mapEffortToNative(req.effort, EFFORTS);
        const turnRes = await rpc.request('turn/start', {
          threadId,
          input,
          ...(req.modelId ? { model: req.modelId } : {}),
          ...(nativeEffort ? { effort: nativeEffort } : {}),
        }, 20000);
        if (turnRes && turnRes.turn && turnRes.turn.id) turnId = turnRes.turn.id;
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
      const msg = pendingApprovals.get(String(nativeRequestId));
      if (!msg) return false;
      pendingApprovals.delete(String(nativeRequestId));
      if (msg.method === 'item/tool/requestUserInput') {
        const questions = (msg.params && msg.params.questions) || [];
        const freeText = typeof extra.freeText === 'string' && extra.freeText.trim() ? extra.freeText.trim() : null;
        const answerVal = freeText || String(choiceId);
        const answers = {};
        if (questions[0] && questions[0].id) answers[questions[0].id] = { answers: [answerVal] };
        return rpc.respond(msg.id, { answers });
      }
      const decision = choiceId === 'acceptForSession' ? 'acceptForSession' : choiceId === 'accept' ? 'accept' : 'decline';
      return rpc.respond(msg.id, { decision });
    },
    async steer(text, images = []) {
      if (aborted || settled || !threadId || !turnId) return false;
      const input = [{ type: 'text', text: String(text || '') }];
      for (const img of images || []) {
        if (img && img.data) {
          input.push({ type: 'image', url: `data:${img.mimeType || 'image/png'};base64,${img.data}` });
        }
      }
      try {
        await rpc.request('turn/steer', { threadId, expectedTurnId: turnId, input }, 10000);
        return true;
      } catch {
        return false;
      }
    },
    done,
  };
}

module.exports = {
  id: 'codex',
  discover,
  runTurn,
};
