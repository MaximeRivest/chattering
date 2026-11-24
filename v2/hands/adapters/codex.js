'use strict';
// Codex Translator Plug (`codex app-server`, JSON-RPC 2.0 over stdio).
//
// Highlights:
//   - Discovers real models & rate limits via lock-free `codex app-server`
//   - Full streaming: thinking summaries, answer text, live command output, diffs
//   - FULL clickable interactive approval cards (`ask` mode: command execution,
//     file change, and tool user-input prompts) right inside Chattering's timeline!
//   - Seamless cross-agent catch-up via native `thread/inject_items`
//   - Releases the app-server process immediately after turn settlement so
//     Codex's single-writer thread lock never locks out desktop Codex!

const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const {
  makeAdapterDescriptor,
  capabilitySupported,
  mapEffortToNative,
} = require('../../protocol/schema.js');
const { findBin, cleanChildEnv, homeDir } = require('../sandbox.js');
const { resolveRealAndAlt, chatteringMcpScript, chatteringToolNote } = require('./base.js');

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
let cachedCatalog = null;

function findCodex(env = process.env) {
  const override = env.CHATTERING_CODEX || process.env.CHATTERING_CODEX;
  if (override && fs.existsSync(override)) return override;
  return findBin('codex', env, [
    path.join(homeDir(env), '.nix-profile', 'bin', 'codex'),
    '/run/current-system/sw/bin/codex',
    '/usr/local/bin/codex',
  ]);
}

function startRpcClient(bin, env, cwd, extraArgs = [], extraEnv = {}) {
  const child = spawn(bin, [...extraArgs, 'app-server'], {
    cwd: cwd || homeDir(env),
    env: cleanChildEnv(env, extraEnv),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let nextId = 1;
  let buf = '';
  let stderr = '';
  let alive = true;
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
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.reject(why);
    }
    pending.clear();
    onClose(why);
  };

  child.stderr.on('data', d => { stderr = (stderr + d.toString('utf8')).slice(-4000); });
  child.on('error', e => cleanup(e));
  child.on('exit', code => cleanup(new Error(`Codex exited (code ${code})${stderr ? ': ' + stderr.trim().split('\n').pop() : ''}`)));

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
  const kill = () => { try { if (!child.killed) child.kill('SIGTERM'); } catch {} };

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

  const now = Date.now();
  if (!cachedCatalog || refresh || now - cachedCatalog.at > MODEL_CACHE_MS) {
    const version = await new Promise(res => execFile(bin, ['--version'], { env: cleanChildEnv(env), timeout: 5000 }, (e, so) => res(e ? null : String(so || '').trim().split('\n')[0]))).catch(() => null);
    let models = [];
    let quota = null;
    let error = null;
    const rpc = startRpcClient(bin, env, cwd);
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
        return {
          id,
          label: m.displayName || m.name || id,
          group: 'Codex',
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
    cachedCatalog = { at: now, version, models, quota, error };
  }

  return [makeAdapterDescriptor({
    id: 'codex',
    name: 'Codex',
    maker: 'OpenAI',
    available: cachedCatalog.models.length > 0 && !cachedCatalog.error,
    unavailableReason: cachedCatalog.error,
    version: cachedCatalog.version,
    models: cachedCatalog.models,
    defaultModelId: cachedCatalog.models[0] ? cachedCatalog.models[0].id : null,
    quota: cachedCatalog.quota,
    capabilities: {
      streaming: capabilitySupported('codex-app-server'),
      images: capabilitySupported('codex-app-server'),
      thinking: capabilitySupported('codex-app-server'),
      look: capabilitySupported('codex-read-only-sandbox'),
      ask: capabilitySupported('codex-jsonrpc-approvals'),
      full: capabilitySupported('codex-full-access'),
      nativeContinue: capabilitySupported('codex-thread-resume'),
      nativeFork: capabilitySupported('codex-thread-fork'),
    },
  })];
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
  // item/tool/requestUserInput
  const questions = Array.isArray(p.questions) ? p.questions : [];
  const firstQ = questions[0] || {};
  const opts = Array.isArray(firstQ.options) ? firstQ.options : [];
  return {
    approvalKind: 'question',
    subject: firstQ.question || p.prompt || 'Codex asks for your input',
    detail: { questions },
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
  const mcpScript = env && (env.CHATTERING_PORT || env.CHATTERING_TOKEN || env.CHATTERING_TOKEN_FILE)
    ? chatteringMcpScript()
    : null;
  const codexExtraArgs = [];
  const codexExtraEnv = {};
  if (mcpScript) {
    codexExtraEnv.CHATTERING_SESSION = req.chatteringKey || '';
    codexExtraArgs.push(
      '-c', `mcp_servers.chattering.command=${JSON.stringify(process.execPath)}`,
      '-c', `mcp_servers.chattering.args=[${JSON.stringify(mcpScript)}]`
    );
  }
  const rpc = startRpcClient(bin, env, cwd, codexExtraArgs, codexExtraEnv);
  const pendingApprovals = new Map(); // nativeRequestId -> rpcMsg
  let threadId = req.nativeSessionId || null;
  let threadPath = req.nativeSessionPath || null;
  let turnId = null;
  let aborted = false;
  let settled = false;
  let finalText = '';
  let usage = null;
  const toolOut = new Map();

  const sandbox = req.accessMode === 'look' ? 'read-only' : req.accessMode === 'full' ? 'danger-full-access' : 'workspace-write';
  const approvalPolicy = req.accessMode === 'ask' ? 'on-request' : 'never';

  const done = new Promise((resolve, reject) => {
    const finish = (outcome, err) => {
      if (settled) return;
      settled = true;
      rpc.kill();
      if (err) reject(err);
      else resolve(outcome);
    };

    rpc.setHandlers({
      onClose(why) {
        if (!settled) {
          if (aborted) finish({ status: 'cancelled', nativeSessionId: threadId, text: finalText.trimEnd(), usage });
          else finish(null, why);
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
              const rp = resolveRealAndAlt(threadPath || findCodexRolloutFile(env, threadId));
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
            } else if (item.type === 'mcpToolCall' || item.type === 'webSearch' || item.type === 'dynamicToolCall') {
              emit({ kind: 'tool_start', callId: item.id, name: item.tool || item.type, args: item.arguments || { query: item.query || '' }, summary: String(item.query || item.tool || '').slice(0, 160) });
            }
            break;
          }
          case 'item/completed': {
            const item = p.item || {};
            if (item.type === 'commandExecution' || item.type === 'fileChange' || item.type === 'mcpToolCall' || item.type === 'webSearch' || item.type === 'dynamicToolCall') {
              const out = item.type === 'commandExecution'
                ? String(item.aggregatedOutput || toolOut.get(item.id) || '')
                : item.type === 'fileChange'
                  ? (item.changes || []).map(c => c.diff || c.path).join('\n')
                  : String((item.result && typeof item.result === 'string' ? item.result : JSON.stringify(item.result || '')) || '');
              const isError = item.status === 'failed' || item.status === 'declined' || (typeof item.exitCode === 'number' && item.exitCode !== 0) || !!item.error;
              emit({
                kind: 'tool_end',
                callId: item.id,
                name: item.type === 'commandExecution' ? 'shell' : item.type === 'fileChange' ? 'apply_patch' : (item.tool || item.type),
                output: out,
                isError,
                diff: item.type === 'fileChange' ? out : null,
              });
              toolOut.delete(item.id);
            }
            break;
          }
          case 'thread/tokenUsage/updated':
            usage = p.tokenUsage || p.usage || usage;
            if (usage) emit({ kind: 'usage', usage });
            break;
          case 'turn/completed': {
            const turn = p.turn || {};
            const rp = resolveRealAndAlt(threadPath || findCodexRolloutFile(env, threadId));
            if (turn.status === 'interrupted' || aborted) {
              finish({ status: 'cancelled', nativeSessionId: threadId, nativeSessionPath: rp.sessionPath, altPaths: rp.altPaths, text: finalText.trimEnd(), usage });
            } else if (turn.status === 'failed' || turn.error) {
              const errMsg = String((turn.error && (turn.error.message || turn.error)) || 'Codex turn failed');
              finish(null, new Error(errMsg));
            } else {
              finish({ status: 'completed', nativeSessionId: threadId, nativeSessionPath: rp.sessionPath, altPaths: rp.altPaths, text: finalText.trimEnd(), usage });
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

        if (threadId) {
          const r = await rpc.request('thread/resume', { threadId, excludeTurns: true, ...baseOpts }, 20000);
          threadId = (r && r.thread && r.thread.id) || threadId;
          if (r && r.thread && (r.thread.path || r.thread.rolloutPath)) threadPath = r.thread.path || r.thread.rolloutPath;
        } else {
          const r = await rpc.request('thread/start', {
            ...baseOpts,
            ...(mcpScript ? { developerInstructions: chatteringToolNote('chattering:') } : {}),
          }, 20000);
          threadId = (r && r.thread && r.thread.id) || threadId;
          if (r && r.thread && (r.thread.path || r.thread.rolloutPath)) threadPath = r.thread.path || r.thread.rolloutPath;
          if (threadId) {
            const rp = resolveRealAndAlt(threadPath || findCodexRolloutFile(env, threadId));
            if (rp.sessionPath) threadPath = rp.sessionPath;
            emit({ kind: 'native_session', sessionId: threadId, sessionPath: rp.sessionPath, altPaths: rp.altPaths });
          }

          // Native handoff catch-up via `thread/inject_items` when switching into Codex!
          if (Array.isArray(req.handoffTurns) && req.handoffTurns.length > 0) {
            const items = req.handoffTurns.map(t => ({
              type: 'message',
              role: t.role === 'user' ? 'user' : 'assistant',
              content: [{ type: t.role === 'user' ? 'input_text' : 'output_text', text: t.text }],
            }));
            await rpc.request('thread/inject_items', { threadId, items }, 15000).catch(() => {});
          }
        }

        const input = [{ type: 'text', text: String(req.promptText || '') }];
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
        finish(null, e);
      }
    })();
  });

  return {
    abort() {
      aborted = true;
      if (threadId && turnId) {
        rpc.request('turn/interrupt', { threadId, turnId }, 4000).catch(() => {});
      }
      setTimeout(() => rpc.kill(), 800).unref();
    },
    respondApproval(nativeRequestId, choiceId) {
      const msg = pendingApprovals.get(String(nativeRequestId));
      if (!msg) return false;
      pendingApprovals.delete(String(nativeRequestId));
      if (msg.method === 'item/tool/requestUserInput') {
        const questions = (msg.params && msg.params.questions) || [];
        const answers = {};
        if (questions[0] && questions[0].id) answers[questions[0].id] = { answers: [String(choiceId)] };
        return rpc.respond(msg.id, { answers });
      }
      const decision = choiceId === 'acceptForSession' ? 'acceptForSession' : choiceId === 'accept' ? 'accept' : 'decline';
      return rpc.respond(msg.id, { decision });
    },
    done,
  };
}

module.exports = {
  id: 'codex',
  discover,
  runTurn,
};
