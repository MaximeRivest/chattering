'use strict';
// Claude Code Translator Plug (`claude -p --input-format stream-json
// --output-format stream-json --permission-prompt-tool stdio`).
//
// Full parity support in Chattering v2:
//   - Smooth word-by-word streaming + thinking + tool calls
//   - FULL clickable interactive approval cards (`can_use_tool` -> Allow Once /
//     Allow for Session / Deny) + `AskUserQuestion` structured question / write-in cards
//   - Native session continuity (`--session-id` / `--resume`) + turn-exact native
//     branching (`forkClaudeSessionFile` & `--fork-session`)
//   - Live inline subagent timelines (`parent_tool_use_id` -> `subagent_event`)
//   - Multiple Claude accounts (`~/.claude-accounts/<name>`) + kernel `bwrap` `Just look`

const fs = require('node:fs');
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
const { findBin, findBwrap, wrapCommand, cleanChildEnv, homeDir, managedHarnessBinCandidates } = require('../sandbox.js');
const { createClaudeAccounts } = require('../../../claude-accounts.js');
const {
  summarizeArgs,
  resolveRealAndAlt,
  chatteringMcpScript,
  chatteringMcpEnv,
  chatteringMcpAllowedTools,
  chatteringToolNote,
  composeSystemPromptAddendum,
  listNamedAccountDirs,
  USE_PROCESS_GROUP,
  isProcessGroupAlive,
  terminateProcessTree,
  createAbortEscalator,
} = require('./base.js');

function claudeAccountsRoot(env = process.env) {
  const h = homeDir(env);
  return (env && env.CHATTERING_CLAUDE_ACCOUNTS_DIR) || path.join(h, '.claude-accounts');
}

function claudeAccountsFor(env = process.env) {
  const h = homeDir(env);
  const mainDir = (env && env.CLAUDE_CONFIG_DIR) || path.join(h, '.claude');
  return createClaudeAccounts({
    home: h,
    root: claudeAccountsRoot(env),
    mainDir,
    mainState: path.join(h, '.claude.json'),
  });
}

function hasClaudeAuthState(dir, isDefault, env = process.env) {
  if (fs.existsSync(path.join(dir, '.credentials.json'))) return true;
  // Also check .claude.json for oauthAccount or primaryApiKey
  const statePath = isDefault ? path.join(homeDir(env), '.claude.json') : path.join(dir, '.claude.json');
  try {
    if (fs.existsSync(statePath)) {
      const raw = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      if (raw && (raw.oauthAccount || raw.primaryApiKey)) return true;
    }
  } catch {}
  if (isDefault) {
    if (env && (env.ANTHROPIC_API_KEY || env.CLAUDE_CODE_OAUTH_TOKEN || env.CHATTERING_CLAUDE)) return true;
  }
  return false;
}

function claudeSessionFileFor(cwd, sessionId, account, env) {
  if (!sessionId || !cwd) return null;
  const h = homeDir(env);
  const cfgRoot = account && account !== 'default'
    ? path.join(claudeAccountsRoot(env), account)
    : (env.CLAUDE_CONFIG_DIR || path.join(h, '.claude'));
  const projSlug = path.resolve(cwd).replace(/[^a-zA-Z0-9]/g, '-');
  return path.join(cfgRoot, 'projects', projSlug, `${sessionId}.jsonl`);
}

function readClaudeLineCount(filePath) {
  try {
    if (!filePath || !fs.existsSync(filePath)) return null;
    return fs.readFileSync(filePath, 'utf8').split('\n').filter(l => l.trim()).length;
  } catch {
    return null;
  }
}

// Copy exact JSONL prefix `0..nativeLineCount` into a new Claude session file,
// rewriting `sessionId` fields so non-tip branches never mutate or leak later turns.
function forkClaudeSessionFile(forkFrom, targetPath, newSessionId) {
  if (!forkFrom || !forkFrom.nativeSessionPath || !targetPath || !fs.existsSync(forkFrom.nativeSessionPath)) {
    return false;
  }
  const count = forkFrom.nativeLineCount;
  if (!Number.isInteger(count) || count <= 0) {
    if (!forkFrom.isTip) return false;
  }
  try {
    const rawLines = fs.readFileSync(forkFrom.nativeSessionPath, 'utf8').split('\n').filter(l => l.trim());
    const sliced = Number.isInteger(count) && count > 0 ? rawLines.slice(0, count) : rawLines;
    if (!sliced.length) return false;
    const rewritten = sliced.map(line => {
      try {
        const obj = JSON.parse(line);
        if (obj && typeof obj === 'object' && obj.sessionId) obj.sessionId = newSessionId;
        return JSON.stringify(obj);
      } catch {
        return line;
      }
    });
    fs.mkdirSync(path.dirname(targetPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(targetPath, rewritten.join('\n') + '\n', { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const DEFAULT_CLAUDE_MODELS = [
  { id: 'claude-opus-4-6', label: 'Claude Opus 4.6', group: 'Claude Code', contextWindow: 1_000_000, efforts: EFFORTS, supportsImages: true },
  { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', group: 'Claude Code', contextWindow: 1_000_000, efforts: EFFORTS, supportsImages: true },
  { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5', group: 'Claude Code', contextWindow: 200_000, efforts: ['low', 'medium', 'high'], supportsImages: true },
];

let cachedVersion = null;

function findClaude(env = process.env) {
  const override = env.CHATTERING_CLAUDE || process.env.CHATTERING_CLAUDE;
  if (override && fs.existsSync(override)) return override;
  return findBin('claude', env, [
    ...managedHarnessBinCandidates('claude', env),
    path.join(homeDir(env), '.local', 'bin', 'claude'),
    '/run/current-system/sw/bin/claude',
    '/usr/local/bin/claude',
  ]);
}

function accountEnv(account, env = process.env) {
  if (!account || account === 'default') return {};
  const accts = claudeAccountsFor(env);
  const dir = path.join(claudeAccountsRoot(env), account);
  if (!fs.existsSync(dir)) throw Object.assign(new Error(`Claude account "${account}" not found.`), { status: 404 });
  // Always sync symlinks (projects/, CLAUDE.md, skills, hooks) and copy settings.json one-way before launching.
  try {
    return accts.envFor(account);
  } catch (e) {
    if (e && e.status === 404) throw e;
    // Fallback if folder name uses underscore (not in NAME_RE) while existing on disk
    return { CLAUDE_CONFIG_DIR: dir };
  }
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
  const acctsRoot = claudeAccountsRoot(env);
  const mainDir = (env && env.CLAUDE_CONFIG_DIR) || path.join(homeDir(env), '.claude');
  const seen = new Set(['default']);
  const accountIds = ['default'];
  try {
    for (const e of fs.readdirSync(acctsRoot, { withFileTypes: true })) {
      if (e.isDirectory() && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(e.name) && !seen.has(e.name)) {
        seen.add(e.name);
        accountIds.push(e.name);
      }
    }
  } catch {}
  accountIds.sort((a, b) => (a === 'default' ? -1 : b === 'default' ? 1 : a.localeCompare(b)));

  return accountIds.map(account => {
    const isDefault = account === 'default';
    const dir = isDefault ? mainDir : path.join(acctsRoot, account);
    const signedIn = hasClaudeAuthState(dir, isDefault, env);
    return makeAdapterDescriptor({
      id: 'claude',
      name: 'Claude Code',
      maker: 'Anthropic',
      account,
      accountLabel: isDefault ? 'Claude Code' : `Claude Code (${account})`,
      available: signedIn,
      unavailableReason: signedIn ? null : `Claude account "${account}" is not signed in. Sign in from Settings → AI accounts.`,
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
        steer: capabilityUnsupported('Claude Code finishes its current turn before taking your next message.'),
      },
    });
  });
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
  let extraEnv;
  try {
    extraEnv = accountEnv(account, env);
  } catch (e) {
    return { abort: () => {}, respondApproval: () => false, done: Promise.reject(e) };
  }

  let resumeId = req.nativeSessionId || null;
  let newSessionId = resumeId ? null : crypto.randomUUID();
  let useCliForkFlag = false;
  let usedNativeHistory = !!resumeId;

  if (!resumeId && req.forkFrom && req.forkFrom.nativeSessionId) {
    const forkUuid = crypto.randomUUID();
    const targetFile = claudeSessionFileFor(cwd, forkUuid, account, env);
    if (forkClaudeSessionFile(req.forkFrom, targetFile, forkUuid)) {
      resumeId = forkUuid;
      newSessionId = null;
      usedNativeHistory = true;
    } else if (req.forkFrom.isTip) {
      resumeId = req.forkFrom.nativeSessionId;
      newSessionId = forkUuid;
      useCliForkFlag = true;
      usedNativeHistory = true;
    }
  }

  let promptBody = String(req.promptText || '');
  if (!usedNativeHistory && Array.isArray(req.handoffTurns) && req.handoffTurns.length > 0) {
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
  if (resumeId && useCliForkFlag) {
    args.push('--resume', resumeId, '--fork-session');
    if (newSessionId) args.push('--session-id', newSessionId);
  } else if (resumeId) {
    args.push('--resume', resumeId);
  } else if (newSessionId) {
    args.push('--session-id', newSessionId);
  }
  if (req.modelId) args.push('--model', req.modelId);
  const supportedEfforts = (req.modelDescriptor && Array.isArray(req.modelDescriptor.efforts) && req.modelDescriptor.efforts.length)
    ? req.modelDescriptor.efforts
    : EFFORTS;
  const rawEffort = String(req.effort || '').toLowerCase();
  const thinkingDisabled = rawEffort === 'off' || rawEffort === 'none';
  if (thinkingDisabled) {
    args.push('--settings', JSON.stringify({ alwaysThinkingEnabled: false }));
  } else {
    const nativeEffort = mapEffortToNative(req.effort, supportedEfforts);
    if (nativeEffort) args.push('--effort', nativeEffort);
    // Override per-run without touching ~/.claude/settings.json: Claude Code
    // defaults/persists `alwaysThinkingEnabled: false` for many users, which
    // otherwise forces `thinking: { type: "disabled" }` even when `--effort` is set.
    args.push('--settings', JSON.stringify({ alwaysThinkingEnabled: true, showThinkingSummaries: true }));
  }

  if (req.accessMode === 'full') args.push('--permission-mode', 'bypassPermissions');
  else if (req.accessMode === 'look') args.push('--permission-mode', 'plan');
  else args.push('--permission-mode', 'default');

  const initialSessionId = newSessionId || resumeId;
  const initResolved = resolveRealAndAlt(claudeSessionFileFor(cwd, initialSessionId, account, env));
  const mcpScript = env && (env.CHATTERING_PORT || env.CHATTERING_TOKEN || env.CHATTERING_TOKEN_FILE)
    ? chatteringMcpScript()
    : null;
  if (mcpScript) {
    const mcpEnv = chatteringMcpEnv(req, env, initResolved.sessionPath);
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
      '--allowedTools=' + chatteringMcpAllowedTools('mcp__chattering__'),
      '--disallowedTools=Task,Agent'
    );
  }
  const sysAddendum = composeSystemPromptAddendum({
    prefix: 'mcp__chattering__',
    modeStep: req.modeStep,
    includeChatteringNote: Boolean(mcpScript),
  });
  if (sysAddendum) {
    args.push('--append-system-prompt=' + sysAddendum);
  }

  let launch = { file: bin, args };
  if (req.accessMode === 'look' && findBwrap(env)) {
    const extraW = extraEnv.CLAUDE_CONFIG_DIR ? [extraEnv.CLAUDE_CONFIG_DIR] : [];
    launch = wrapCommand(bin, args, { agentId: 'claude', cwd, access: 'look', extraWritable: extraW, env });
  }

  let child = null;
  let aborted = false;
  let settled = false;
  let forceCancel = null;
  const pendingPermissions = new Map(); // nativeRequestId -> { ctrlRec, kind }
  const sessionAllowedTools = new Set();
  const aborter = createAbortEscalator({
    getChild: () => child,
    isSettled: () => settled,
    onGraceful: () => {
      if (child && child.stdin && child.stdin.writable) {
        try {
          child.stdin.write(JSON.stringify({
            type: 'control_request',
            request_id: 'int-' + crypto.randomBytes(4).toString('hex'),
            request: { subtype: 'interrupt' },
          }) + '\n');
        } catch {}
      }
    },
    signals: [
      { signal: 'SIGTERM', delayMs: 800 },
      { signal: 'SIGKILL', delayMs: 2800 },
    ],
    forceSettleDelayMs: 3800,
    onForceSettle: () => { if (forceCancel) forceCancel(); },
  });

  const done = new Promise((resolve, reject) => {
    try {
      child = spawn(launch.file, launch.args, {
        cwd,
        env: cleanChildEnv(env, extraEnv),
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: USE_PROCESS_GROUP,
      });
    } catch (e) {
      return reject(e);
    }

    let sessionId = initialSessionId;
    let buf = '';
    let stderr = '';
    let finalText = '';
    let usage = null;
    let currentCallRawUsage = null;
    let lastCallNorm = null;
    let totalTurnOut = 0;
    let prevCallCtx = 0;
    let sawCompaction = false;
    const callTrail = [];
    const blocks = new Map();
    const childBlocks = new Map(); // `${parentId}:${index}` -> block
    const openTools = new Map();   // callId -> { name, args }
    let lastContentKind = null;
    let lastThinkingKey = null;
    let msgSeq = 0;

    const writeJson = obj => {
      if (!child || child.killed || !child.stdin.writable) return false;
      try { child.stdin.write(JSON.stringify(obj) + '\n'); return true; } catch { return false; }
    };

    const sendPermissionAnswer = (ctrlRec, allow, { rememberSession = false, updatedInput = null, message = 'Denied by user' } = {}) => {
      const reqBody = ctrlRec.request || {};
      const resp = allow
        ? {
            behavior: 'allow',
            updatedInput: updatedInput || reqBody.input || {},
            ...(rememberSession && Array.isArray(reqBody.permission_suggestions) ? { updatedPermissions: reqBody.permission_suggestions } : {}),
          }
        : { behavior: 'deny', message };
      return writeJson({
        type: 'control_response',
        response: { subtype: 'success', request_id: ctrlRec.request_id, response: resp },
      });
    };

    const buildOutcome = (status, overrideText = null, overrideUsage = null) => {
      const resPath = resolveRealAndAlt(claudeSessionFileFor(cwd, sessionId, account, env));
      return {
        status,
        nativeSessionId: sessionId,
        nativeSessionPath: resPath.sessionPath,
        nativeLineCount: readClaudeLineCount(resPath.sessionPath),
        altPaths: resPath.altPaths,
        text: (overrideText != null ? overrideText : finalText).trimEnd(),
        usage: overrideUsage || usage,
      };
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
        else if (code === 0) finish(buildOutcome('completed'));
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
      if (rec.type === 'system' && rec.subtype === 'compact_boundary') {
        sawCompaction = true;
        const preTok = Number((rec.compactMetadata && rec.compactMetadata.preTokens) || prevCallCtx || 0);
        emit({
          kind: 'compaction',
          summary: String(rec.summary || 'Claude Code compacted earlier conversation history.'),
          beforeTokens: preTok,
          source: 'claude-compact',
        });
        return;
      }

      if (rec.type === 'control_request' && rec.request) {
        if (rec.request.subtype === 'can_use_tool') {
          const toolName = rec.request.tool_name || 'tool';
          const toolInput = rec.request.input || {};
          const nativeRequestId = String(rec.request_id);

          if (toolName === 'AskUserQuestion') {
            const qs = Array.isArray(toolInput.questions) ? toolInput.questions : [];
            const firstQ = qs[0] || {};
            const opts = Array.isArray(firstQ.options) ? firstQ.options : [];
            pendingPermissions.set(nativeRequestId, { ctrlRec: rec, kind: 'question', qs });
            emit({
              kind: 'approval_request',
              nativeRequestId,
              approvalKind: 'question',
              subject: firstQ.question || 'Claude Code asks for your input',
              detail: { questions: qs, allowFreeText: true },
              choices: opts.length
                ? opts.map(o => ({
                    id: String(o.label || o),
                    label: o.description ? `${o.label} — ${o.description}` : String(o.label || o),
                    effect: 'other',
                    scope: 'once',
                  }))
                : [
                    { id: 'Proceed', label: 'Proceed', effect: 'allow', scope: 'once' },
                    { id: 'Cancel', label: 'Cancel', effect: 'deny', scope: 'once' },
                  ],
            });
            return;
          }

          if (req.accessMode === 'full' || sessionAllowedTools.has(toolName)) {
            sendPermissionAnswer(rec, true);
            return;
          }
          if (req.accessMode === 'look') {
            if (!/^(Read|Glob|Grep|LS|WebSearch|WebFetch)$/i.test(toolName)) {
              sendPermissionAnswer(rec, false, { message: 'Blocked by Just look (read-only) mode.' });
              return;
            }
            if (req.autoApproveReadTools) {
              sendPermissionAnswer(rec, true);
              return;
            }
          }
          pendingPermissions.set(nativeRequestId, { ctrlRec: rec, kind: 'permission' });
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

      // Route subagent events cleanly into `subagent_event` without polluting parent `finalText`!
      if (rec.parent_tool_use_id) {
        const pid = String(rec.parent_tool_use_id);
        if (rec.type === 'stream_event' && rec.event) {
          const e = rec.event;
          const bKey = `${pid}:${e.index}`;
          if (e.type === 'content_block_start' && e.content_block) {
            childBlocks.set(bKey, { type: e.content_block.type, name: e.content_block.name || null, json: '' });
          } else if (e.type === 'content_block_delta' && e.delta) {
            const cb = childBlocks.get(bKey) || { type: '', name: null, json: '' };
            childBlocks.set(bKey, cb);
            if (e.delta.type === 'text_delta' && e.delta.text) {
              emit({ kind: 'subagent_event', subagentId: pid, parentCallId: pid, status: 'running', textDelta: e.delta.text });
            } else if (e.delta.type === 'thinking_delta' && e.delta.thinking) {
              emit({ kind: 'subagent_event', subagentId: pid, parentCallId: pid, status: 'running', thinkingDelta: e.delta.thinking });
            } else if (e.delta.type === 'input_json_delta' && e.delta.partial_json) {
              cb.json += e.delta.partial_json;
            }
          } else if (e.type === 'content_block_stop') {
            const cb = childBlocks.get(bKey);
            if (cb && cb.type === 'tool_use' && cb.name) {
              let cArgs = {};
              try { cArgs = cb.json ? JSON.parse(cb.json) : {}; } catch {}
              const sum = summarizeArgs(cb.name, cArgs);
              emit({
                kind: 'subagent_event',
                subagentId: pid,
                parentCallId: pid,
                status: 'running',
                toolSummary: sum ? `${cb.name}: ${sum}` : cb.name,
              });
            }
          }
        } else if (rec.type === 'assistant' && rec.message && Array.isArray(rec.message.content)) {
          for (const c of rec.message.content) {
            if (c && c.type === 'tool_use' && c.name) {
              const sum = summarizeArgs(c.name, c.input || {});
              emit({
                kind: 'subagent_event',
                subagentId: pid,
                parentCallId: pid,
                status: 'running',
                toolSummary: sum ? `${c.name}: ${sum}` : c.name,
              });
            }
          }
        }
        return;
      }

      if (rec.type === 'stream_event' && rec.event) {
        const e = rec.event;
        if (e.type === 'message_start') msgSeq++;
        if (e.type === 'content_block_start' && e.content_block) {
          const cb = e.content_block;
          blocks.set(e.index, { type: cb.type, id: cb.id || null, name: cb.name || null, json: '', text: '', sentLen: 0, lastEmitAt: 0 });
          if (cb.type === 'tool_use' && cb.id && cb.name) {
            lastContentKind = 'tool';
            emit({ kind: 'tool_args_delta', callId: cb.id, name: cb.name, argsDelta: '', argsOffset: 0, phase: 'args' });
          }
        } else if (e.type === 'content_block_delta' && e.delta) {
          const b = blocks.get(e.index) || { type: '', json: '', text: '', lastEmitAt: 0 };
          blocks.set(e.index, b);
          if (e.delta.type === 'text_delta' && e.delta.text) {
            b.type = 'text';
            b.text += e.delta.text;
            finalText += e.delta.text;
            lastContentKind = 'text';
            emit({ kind: 'text_delta', delta: e.delta.text });
          } else if (e.delta.type === 'thinking_delta' && e.delta.thinking) {
            b.type = 'thinking';
            const tKey = `${msgSeq}:${e.index}`;
            if (lastContentKind === 'thinking' && lastThinkingKey && lastThinkingKey !== tKey) {
              emit({ kind: 'thinking_delta', delta: '\n\n' });
            }
            lastContentKind = 'thinking';
            lastThinkingKey = tKey;
            b.text += e.delta.thinking;
            emit({ kind: 'thinking_delta', delta: e.delta.thinking });
          } else if (e.delta.type === 'input_json_delta' && e.delta.partial_json) {
            b.json += e.delta.partial_json;
            if (b.type === 'tool_use' && b.id && b.name) {
              const nowMs = Date.now();
              const sent = b.sentLen || 0;
              const upto = Math.min(b.json.length, 262144);
              if ((nowMs - (b.lastEmitAt || 0) >= 50 || b.json.length <= 256) && upto > sent) {
                b.lastEmitAt = nowMs;
                // Only the new piece: what the model wrote since the last event.
                emit({
                  kind: 'tool_args_delta',
                  callId: b.id,
                  name: b.name,
                  argsDelta: b.json.slice(sent, upto),
                  argsOffset: sent,
                  argsTruncated: b.json.length > 262144,
                  phase: 'args',
                });
                b.sentLen = upto;
              }
            }
          }
        } else if (e.type === 'content_block_stop') {
          const b = blocks.get(e.index);
          if (b && b.type === 'tool_use') {
            let parsedArgs = {};
            try { parsedArgs = b.json ? JSON.parse(b.json) : {}; } catch {}
            openTools.set(b.id, { name: b.name, args: parsedArgs });
            lastContentKind = 'tool';
            emit({ kind: 'tool_start', callId: b.id, name: b.name, args: parsedArgs, summary: summarizeArgs(b.name, parsedArgs) });
            if (b.name === 'Task' || b.name === 'Agent') {
              emit({
                kind: 'subagent_event',
                subagentId: b.id,
                parentCallId: b.id,
                title: String(parsedArgs.description || parsedArgs.subagent_type || b.name).slice(0, 120),
                role: String(parsedArgs.subagent_type || 'subagent').slice(0, 80),
                status: 'running',
                summary: String(parsedArgs.prompt || '').slice(0, 300),
              });
            }
          }
        } else if (e.type === 'message_start' && e.message && e.message.usage) {
          currentCallRawUsage = { ...e.message.usage };
          const norm = normalizeUsage(currentCallRawUsage, {
            agentId: 'claude',
            modelId: e.message.model || req.modelId,
            prevContextTokens: prevCallCtx > 0 ? prevCallCtx : null,
            source: 'claude-stream',
          });
          if (norm) {
            lastCallNorm = norm;
            usage = {
              ...norm,
              output: totalTurnOut + norm.output,
              ...(sawCompaction ? { compacted: true } : {}),
              ...(callTrail.length ? { calls: callTrail.slice(-40) } : {}),
            };
            emit({ kind: 'usage', usage });
          }
        } else if (e.type === 'message_delta' && e.usage) {
          currentCallRawUsage = { ...(currentCallRawUsage || {}), ...e.usage };
          const norm = normalizeUsage(currentCallRawUsage, {
            agentId: 'claude',
            modelId: req.modelId,
            prevContextTokens: prevCallCtx > 0 ? prevCallCtx : null,
            source: 'claude-stream',
          });
          if (norm) {
            lastCallNorm = norm;
            usage = {
              ...norm,
              output: totalTurnOut + norm.output,
              ...(sawCompaction ? { compacted: true } : {}),
              ...(callTrail.length ? { calls: callTrail.slice(-40) } : {}),
            };
            emit({ kind: 'usage', usage });
          }
        } else if (e.type === 'message_stop') {
          if (lastCallNorm) {
            totalTurnOut += Number(lastCallNorm.output || 0);
            if (lastCallNorm.contextTokens > 0) {
              callTrail.push({
                idx: callTrail.length,
                contextTokens: lastCallNorm.contextTokens,
                inputNew: lastCallNorm.inputNew,
                cacheRead: lastCallNorm.cacheRead,
                cacheWrite: lastCallNorm.cacheWrite,
                output: lastCallNorm.output,
                ...(lastCallNorm.thinking ? { thinking: lastCallNorm.thinking } : {}),
                ...(lastCallNorm.contextDelta != null ? { delta: lastCallNorm.contextDelta } : {}),
              });
              prevCallCtx = lastCallNorm.contextTokens;
            }
            usage = {
              ...lastCallNorm,
              output: totalTurnOut || lastCallNorm.output,
              ...(sawCompaction ? { compacted: true } : {}),
              ...(callTrail.length ? { calls: callTrail.slice(-40) } : {}),
            };
          }
          currentCallRawUsage = null;
        }
        return;
      }

      if (rec.type === 'user' && rec.message && Array.isArray(rec.message.content)) {
        for (const b of rec.message.content) {
          if (b && b.type === 'tool_result' && b.tool_use_id) {
            const cur = openTools.get(b.tool_use_id) || { name: 'tool', args: {} };
            openTools.delete(b.tool_use_id);
            const outTxt = toolResultText(b.content);
            if (cur.name === 'Task' || cur.name === 'Agent') {
              emit({
                kind: 'subagent_event',
                subagentId: b.tool_use_id,
                parentCallId: b.tool_use_id,
                title: String((cur.args && (cur.args.description || cur.args.subagent_type)) || cur.name).slice(0, 120),
                role: String((cur.args && cur.args.subagent_type) || 'subagent').slice(0, 80),
                status: b.is_error ? 'failed' : 'completed',
                summary: outTxt.slice(0, 1000),
              });
            }
            emit({ kind: 'tool_end', callId: b.tool_use_id, name: cur.name, output: outTxt, isError: !!b.is_error });
          }
        }
        return;
      }

      if (rec.type === 'rate_limit_event' && rec.rate_limit_info) {
        emit({ kind: 'rate_limit', claudeEvent: rec.rate_limit_info });
        return;
      }

      if (rec.type === 'result') {
        if (rec.session_id) sessionId = rec.session_id;
        const failed = rec.is_error || (rec.subtype && rec.subtype !== 'success');
        let finalUsage = usage;
        let resultWin = 0;
        if (rec.modelUsage && typeof rec.modelUsage === 'object') {
          for (const mv of Object.values(rec.modelUsage)) {
            if (mv && Number(mv.contextWindow) > 0) { resultWin = Number(mv.contextWindow); break; }
          }
        }
        const resultCost = Number(rec.total_cost_usd || 0);
        if (finalUsage && finalUsage.contextTokens > 0) {
          finalUsage = {
            ...finalUsage,
            ...(resultWin > 0 ? { contextWindow: resultWin } : {}),
            ...(resultCost > 0 ? { cost: Math.round(resultCost * 1e6) / 1e6 } : {}),
          };
        } else if (rec.usage) {
          finalUsage = normalizeUsage({
            ...rec.usage,
            ...(resultWin > 0 ? { contextWindow: resultWin } : {}),
            ...(resultCost > 0 ? { total_cost_usd: resultCost } : {}),
            ...(rec.modelUsage ? { modelUsage: rec.modelUsage } : {}),
          }, { agentId: 'claude', modelId: req.modelId, source: 'claude-result' });
        }
        if (finalUsage) emit({ kind: 'usage', usage: finalUsage });
        if (failed && !aborted) {
          const msg = String(rec.result || (Array.isArray(rec.errors) && rec.errors.join('; ')) || rec.subtype || 'Claude Code stopped with an error');
          finish(null, new Error(msg));
        } else {
          finish(buildOutcome(aborted ? 'cancelled' : 'completed', finalText || String(rec.result || ''), finalUsage));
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
    abort(opts = {}) {
      aborted = true;
      aborter.trigger(opts);
    },
    respondApproval(nativeRequestId, choiceId, extra = {}) {
      const entry = pendingPermissions.get(String(nativeRequestId));
      if (!entry || aborted || settled || !child || child.killed) return false;
      pendingPermissions.delete(String(nativeRequestId));
      const { ctrlRec, kind, qs } = entry;
      const reqBody = ctrlRec.request || {};

      if (kind === 'question') {
        const freeText = typeof extra.freeText === 'string' && extra.freeText.trim() ? extra.freeText.trim() : null;
        const answerVal = freeText || String(choiceId);
        const answersMap = {};
        if (Array.isArray(qs) && qs[0] && qs[0].question) {
          answersMap[qs[0].question] = answerVal;
        }
        try {
          child.stdin.write(JSON.stringify({
            type: 'control_response',
            response: {
              subtype: 'success',
              request_id: ctrlRec.request_id,
              response: {
                behavior: 'allow',
                updatedInput: { ...(reqBody.input || {}), answers: answersMap },
              },
            },
          }) + '\n');
          return true;
        } catch {
          return false;
        }
      }

      const allow = choiceId === 'allow_once' || choiceId === 'allow_session';
      if (choiceId === 'allow_session' && reqBody.tool_name) {
        sessionAllowedTools.add(reqBody.tool_name);
      }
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
          response: { subtype: 'success', request_id: ctrlRec.request_id, response: resp },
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
  forkClaudeSessionFile,
};
