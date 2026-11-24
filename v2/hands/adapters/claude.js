'use strict';
// Claude Code Translator Plug (`claude -p --input-format stream-json
// --output-format stream-json --permission-prompt-tool stdio`).
//
// First-class native support in Chattering v2's unified chat box:
//   - Smooth word-by-word streaming + thinking + tool calls
//   - FULL clickable interactive approval cards (`can_use_tool` -> Allow Once /
//     Allow for Session / Deny -> `control_response`) right inside the timeline!
//   - Native session continuity (`--session-id` / `--resume`)
//   - Multiple Claude accounts (~/.claude-accounts/<name>)
//   - Kernel bubblewrap read-only sandbox in `Just look` mode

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
const { summarizeArgs, resolveRealAndAlt, chatteringMcpScript, chatteringToolNote } = require('./base.js');

function claudeSessionFileFor(cwd, sessionId, account, env) {
  if (!sessionId || !cwd) return null;
  const h = homeDir(env);
  const cfgRoot = account && account !== 'default'
    ? path.join(h, '.claude-accounts', account)
    : (env.CLAUDE_CONFIG_DIR || path.join(h, '.claude'));
  const projSlug = path.resolve(cwd).replace(/[^a-zA-Z0-9]/g, '-');
  return path.join(cfgRoot, 'projects', projSlug, `${sessionId}.jsonl`);
}

const EFFORTS = ['low', 'medium', 'high', 'max'];
const DEFAULT_CLAUDE_MODELS = [
  { id: 'claude-opus-4-6', label: 'Claude Opus 4.6', group: 'Claude Code', efforts: EFFORTS, supportsImages: true },
  { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', group: 'Claude Code', efforts: EFFORTS, supportsImages: true },
  { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5', group: 'Claude Code', efforts: ['low', 'medium', 'high'], supportsImages: true },
];

let cachedVersion = null;

function findClaude(env = process.env) {
  const override = env.CHATTERING_CLAUDE || process.env.CHATTERING_CLAUDE;
  if (override && fs.existsSync(override)) return override;
  return findBin('claude', env, [
    path.join(homeDir(env), '.local', 'bin', 'claude'),
    '/run/current-system/sw/bin/claude',
    '/usr/local/bin/claude',
  ]);
}

function listAccounts(env = process.env) {
  const accounts = ['default'];
  const root = path.join(homeDir(env), '.claude-accounts');
  try {
    for (const e of fs.readdirSync(root, { withFileTypes: true })) {
      if (e.isDirectory() && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(e.name)) accounts.push(e.name);
    }
  } catch {}
  return accounts;
}

function accountEnv(account, env = process.env) {
  if (!account || account === 'default') return {};
  const dir = path.join(homeDir(env), '.claude-accounts', account);
  if (!fs.existsSync(dir)) throw Object.assign(new Error(`Claude account "${account}" not found.`), { status: 404 });
  return { CLAUDE_CONFIG_DIR: dir };
}

async function discover({ env = process.env, refresh = false } = {}) {
  const bin = findClaude(env);
  if (!bin) {
    return [makeAdapterDescriptor({
      id: 'claude',
      name: 'Claude Code',
      maker: 'Anthropic',
      available: false,
      unavailableReason: 'Claude Code CLI (`claude`) is not installed on this machine.',
    })];
  }

  if (!cachedVersion || refresh) {
    cachedVersion = await new Promise(resolve => {
      execFile(bin, ['--version'], { env: cleanChildEnv(env), timeout: 6000 }, (err, stdout) => {
        resolve(err ? null : String(stdout || '').trim().split('\n')[0] || null);
      });
    });
  }

  const hasBwrap = !!findBwrap(env);
  return listAccounts(env).map(account => makeAdapterDescriptor({
    id: 'claude',
    name: 'Claude Code',
    maker: 'Anthropic',
    account,
    accountLabel: account === 'default' ? 'Claude Code' : `Claude Code (${account})`,
    available: true,
    version: cachedVersion,
    models: DEFAULT_CLAUDE_MODELS,
    defaultModelId: DEFAULT_CLAUDE_MODELS[0].id,
    capabilities: {
      streaming: capabilitySupported('claude-stream-json'),
      images: capabilitySupported('claude-stream-json'),
      thinking: capabilitySupported('claude-stream-json'),
      look: hasBwrap ? capabilitySupported('bwrap+plan') : capabilitySupported('plan-mode'),
      ask: capabilitySupported('claude-can-use-tool'),
      full: capabilitySupported('claude-bypass-permissions'),
      nativeContinue: capabilitySupported('claude-resume'),
      nativeFork: capabilitySupported('claude-fork-session'),
    },
  }));
}

function toolResultText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(b => (b && b.type === 'text' ? b.text : '')).filter(Boolean).join('\n');
}

function runTurn(req, emit) {
  const env = req.env || process.env;
  const bin = findClaude(env);
  if (!bin) {
    return {
      abort: () => {},
      respondApproval: () => false,
      done: Promise.reject(new Error('Claude Code CLI (`claude`) is not installed.')),
    };
  }

  const cwd = req.cwd && fs.existsSync(req.cwd) ? req.cwd : homeDir(env);
  const account = req.accountId || 'default';
  const extraEnv = accountEnv(account, env);
  const resumeId = req.nativeSessionId || null;
  const newSessionId = resumeId ? null : crypto.randomUUID();

  let promptBody = String(req.promptText || '');
  if (!resumeId && Array.isArray(req.handoffTurns) && req.handoffTurns.length > 0) {
    promptBody = renderPromptWithHistory(req.handoffTurns, promptBody, 'Claude Code');
  }

  const args = [
    '-p',
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--permission-prompt-tool', 'stdio',
  ];
  if (resumeId) args.push('--resume', resumeId);
  else if (newSessionId) args.push('--session-id', newSessionId);
  if (req.modelId) args.push('--model', req.modelId);
  const nativeEffort = mapEffortToNative(req.effort, EFFORTS);
  if (nativeEffort) args.push('--effort', nativeEffort);

  if (req.accessMode === 'full') args.push('--permission-mode', 'bypassPermissions');
  else if (req.accessMode === 'look') args.push('--permission-mode', 'plan');
  else args.push('--permission-mode', 'default');

  const initialSessionId = resumeId || newSessionId;
  const initResolved = resolveRealAndAlt(claudeSessionFileFor(cwd, initialSessionId, account, env));
  const mcpScript = env && (env.CHATTERING_PORT || env.CHATTERING_TOKEN || env.CHATTERING_TOKEN_FILE)
    ? chatteringMcpScript()
    : null;
  if (mcpScript) {
    const mcpEnv = {
      CHATTERING_SESSION: req.chatteringKey || initResolved.sessionPath || '',
      ...(env.CHATTERING_PORT ? { CHATTERING_PORT: String(env.CHATTERING_PORT) } : {}),
      ...(env.CHATTERING_TOKEN ? { CHATTERING_TOKEN: String(env.CHATTERING_TOKEN) } : {}),
      ...(env.CHATTERING_TOKEN_FILE ? { CHATTERING_TOKEN_FILE: String(env.CHATTERING_TOKEN_FILE) } : {}),
    };
    const mcpConfig = {
      mcpServers: {
        chattering: {
          type: 'stdio',
          command: process.execPath,
          args: [mcpScript],
          env: mcpEnv,
        },
      },
    };
    args.push(
      '--mcp-config=' + JSON.stringify(mcpConfig),
      '--allowedTools=mcp__chattering__artifact,mcp__chattering__show,mcp__chattering__records_search,mcp__chattering__records_show',
      '--append-system-prompt=' + chatteringToolNote('mcp__chattering__')
    );
  }

  let launch = { file: bin, args };
  if (req.accessMode === 'look' && findBwrap(env)) {
    const extraW = extraEnv.CLAUDE_CONFIG_DIR ? [extraEnv.CLAUDE_CONFIG_DIR] : [];
    launch = wrapCommand(bin, args, { agentId: 'claude', cwd, access: 'look', extraWritable: extraW, env });
  }

  let child = null;
  let aborted = false;
  const pendingPermissions = new Map(); // nativeRequestId -> control_request record
  const sessionAllowedTools = new Set();

  const done = new Promise((resolve, reject) => {
    try {
      child = spawn(launch.file, launch.args, {
        cwd,
        env: cleanChildEnv(env, extraEnv),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (e) {
      return reject(e);
    }

    let sessionId = resumeId || newSessionId;
    let buf = '';
    let stderr = '';
    let settled = false;
    let finalText = '';
    let usage = null;
    const blocks = new Map();
    const openTools = new Map();

    const writeJson = obj => {
      if (!child || child.killed || !child.stdin.writable) return false;
      try { child.stdin.write(JSON.stringify(obj) + '\n'); return true; } catch { return false; }
    };

    const sendPermissionAnswer = (ctrlRec, allow, { rememberSession = false, message = 'Denied by user' } = {}) => {
      const reqBody = ctrlRec.request || {};
      const resp = allow
        ? {
            behavior: 'allow',
            updatedInput: reqBody.input || {},
            ...(rememberSession && Array.isArray(reqBody.permission_suggestions) ? { updatedPermissions: reqBody.permission_suggestions } : {}),
          }
        : { behavior: 'deny', message };
      return writeJson({
        type: 'control_response',
        response: { subtype: 'success', request_id: ctrlRec.request_id, response: resp },
      });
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
        const resPath = resolveRealAndAlt(claudeSessionFileFor(cwd, sessionId, account, env));
        if (aborted) finish({ status: 'cancelled', nativeSessionId: sessionId, nativeSessionPath: resPath.sessionPath, altPaths: resPath.altPaths, text: finalText.trimEnd(), usage });
        else if (code === 0) finish({ status: 'completed', nativeSessionId: sessionId, nativeSessionPath: resPath.sessionPath, altPaths: resPath.altPaths, text: finalText.trimEnd(), usage });
        else finish(null, new Error(`Claude Code exited (code ${code})${stderr ? ': ' + stderr.trim().split('\n').pop() : ''}`));
      }
    });

    const handleRecord = rec => {
      if (!rec || typeof rec !== 'object') return;
      if (rec.type === 'system' && rec.subtype === 'init') {
        if (rec.session_id) {
          sessionId = rec.session_id;
          const resPath = resolveRealAndAlt(claudeSessionFileFor(cwd, sessionId, account, env));
          emit({ kind: 'native_session', sessionId, sessionPath: resPath.sessionPath, altPaths: resPath.altPaths });
        }
        return;
      }

      if (rec.type === 'control_request' && rec.request) {
        if (rec.request.subtype === 'can_use_tool') {
          const toolName = rec.request.tool_name || 'tool';
          const toolInput = rec.request.input || {};
          if (req.accessMode === 'full' || sessionAllowedTools.has(toolName)) {
            sendPermissionAnswer(rec, true);
            return;
          }
          if (req.accessMode === 'look' && !/^(Read|Glob|Grep|LS|WebSearch|WebFetch)$/i.test(toolName)) {
            sendPermissionAnswer(rec, false, { message: 'Blocked by Just look (read-only) mode.' });
            return;
          }
          const nativeRequestId = String(rec.request_id);
          pendingPermissions.set(nativeRequestId, rec);
          const summary = summarizeArgs(toolName, toolInput);
          emit({
            kind: 'approval_request',
            nativeRequestId,
            approvalKind: 'permission',
            subject: summary ? `Allow Claude Code to run ${toolName}: ${summary}` : `Allow Claude Code to use ${toolName}`,
            detail: { toolName, input: toolInput, reason: rec.request.decision_reason || '' },
            choices: [
              { id: 'allow_once', label: 'Allow once', effect: 'allow', scope: 'once' },
              { id: 'allow_session', label: `Allow ${toolName} this session`, effect: 'allow', scope: 'session' },
              { id: 'deny', label: 'Deny', effect: 'deny', scope: 'once' },
            ],
          });
        } else {
          writeJson({
            type: 'control_response',
            response: { subtype: 'error', request_id: rec.request_id, error: `Unsupported control request: ${rec.request.subtype}` },
          });
        }
        return;
      }

      if (rec.type === 'control_cancel_request') {
        pendingPermissions.delete(String(rec.request_id));
        return;
      }

      if (rec.type === 'stream_event' && rec.event && !rec.parent_tool_use_id) {
        const e = rec.event;
        if (e.type === 'content_block_start' && e.content_block) {
          const cb = e.content_block;
          blocks.set(e.index, { type: cb.type, id: cb.id || null, name: cb.name || null, json: '', text: '' });
        } else if (e.type === 'content_block_delta' && e.delta) {
          const b = blocks.get(e.index) || { type: '', json: '', text: '' };
          blocks.set(e.index, b);
          if (e.delta.type === 'text_delta' && e.delta.text) {
            b.type = 'text';
            b.text += e.delta.text;
            finalText += e.delta.text;
            emit({ kind: 'text_delta', delta: e.delta.text });
          } else if (e.delta.type === 'thinking_delta' && e.delta.thinking) {
            b.type = 'thinking';
            b.text += e.delta.thinking;
            emit({ kind: 'thinking_delta', delta: e.delta.thinking });
          } else if (e.delta.type === 'input_json_delta' && e.delta.partial_json) {
            b.json += e.delta.partial_json;
          }
        } else if (e.type === 'content_block_stop') {
          const b = blocks.get(e.index);
          if (b && b.type === 'tool_use') {
            let parsedArgs = {};
            try { parsedArgs = b.json ? JSON.parse(b.json) : {}; } catch {}
            openTools.set(b.id, b.name);
            emit({ kind: 'tool_start', callId: b.id, name: b.name, args: parsedArgs, summary: summarizeArgs(b.name, parsedArgs) });
          }
        } else if (e.type === 'message_delta' && e.usage) {
          usage = { ...(usage || {}), ...e.usage };
          emit({ kind: 'usage', usage });
        }
        return;
      }

      if (rec.type === 'user' && rec.message && Array.isArray(rec.message.content) && !rec.parent_tool_use_id) {
        for (const b of rec.message.content) {
          if (b && b.type === 'tool_result' && b.tool_use_id) {
            const name = openTools.get(b.tool_use_id) || 'tool';
            openTools.delete(b.tool_use_id);
            emit({ kind: 'tool_end', callId: b.tool_use_id, name, output: toolResultText(b.content), isError: !!b.is_error });
          }
        }
        return;
      }

      if (rec.type === 'result') {
        if (rec.session_id) sessionId = rec.session_id;
        const failed = rec.is_error || (rec.subtype && rec.subtype !== 'success');
        if (failed && !aborted) {
          const msg = String(rec.result || (Array.isArray(rec.errors) && rec.errors.join('; ')) || rec.subtype || 'Claude Code stopped with an error');
          finish(null, new Error(msg));
        } else {
          const resPath = resolveRealAndAlt(claudeSessionFileFor(cwd, sessionId, account, env));
          finish({
            status: aborted ? 'cancelled' : 'completed',
            nativeSessionId: sessionId,
            nativeSessionPath: resPath.sessionPath,
            altPaths: resPath.altPaths,
            text: (finalText || String(rec.result || '')).trimEnd(),
            usage: rec.usage || usage,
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

    // Send initialize handshake + user turn over stream-json stdin.
    writeJson({ type: 'control_request', request_id: 'init-' + crypto.randomBytes(4).toString('hex'), request: { subtype: 'initialize' } });

    const content = [];
    for (const img of req.images || []) {
      if (img && img.data) {
        content.push({ type: 'image', source: { type: 'base64', media_type: img.mimeType || 'image/png', data: img.data } });
      }
    }
    content.push({ type: 'text', text: promptBody });
    writeJson({ type: 'user', message: { role: 'user', content } });
  });

  return {
    abort() {
      aborted = true;
      if (child && !child.killed) {
        try {
          child.stdin.write(JSON.stringify({
            type: 'control_request',
            request_id: 'int-' + crypto.randomBytes(4).toString('hex'),
            request: { subtype: 'interrupt' },
          }) + '\n');
        } catch {}
        setTimeout(() => { try { if (child && !child.killed) child.kill('SIGTERM'); } catch {} }, 800).unref();
      }
    },
    respondApproval(nativeRequestId, choiceId) {
      const rec = pendingPermissions.get(String(nativeRequestId));
      if (!rec || !child || child.killed) return false;
      pendingPermissions.delete(String(nativeRequestId));
      const allow = choiceId === 'allow_once' || choiceId === 'allow_session';
      if (choiceId === 'allow_session' && rec.request && rec.request.tool_name) {
        sessionAllowedTools.add(rec.request.tool_name);
      }
      const reqBody = rec.request || {};
      const resp = allow
        ? {
            behavior: 'allow',
            updatedInput: reqBody.input || {},
            ...(choiceId === 'allow_session' && Array.isArray(reqBody.permission_suggestions) ? { updatedPermissions: reqBody.permission_suggestions } : {}),
          }
        : { behavior: 'deny', message: 'Denied by user in Chattering' };
      try {
        child.stdin.write(JSON.stringify({
          type: 'control_response',
          response: { subtype: 'success', request_id: rec.request_id, response: resp },
        }) + '\n');
        return true;
      } catch {
        return false;
      }
    },
    done,
  };
}

module.exports = {
  id: 'claude',
  discover,
  runTurn,
};
