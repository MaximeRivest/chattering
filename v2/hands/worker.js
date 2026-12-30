'use strict';
// Chattering v2 Hands Worker — runs as the person's OS account, isolated from
// the Brain process. Every filesystem touch, project memory load, git diff,
// and AI CLI execution happens here.
//
// Protocol over Node IPC (`process.send` / `process.on('message')`):
//   Request:  { id, op, args }
//   Response: { id, ok: true, result } | { id, ok: false, error: { message, code, status } }
//   Events:   { type: 'run_event', runId, event }
//             { type: 'run_done', runId, outcome }
//             { type: 'run_error', runId, error: { message, code, status } }

const files = require('./files.js');
const goals = require('./goals.js');
const cgOps = require('./compute-graph-ops.js');
const projectEnvOps = require('./project-env-ops.js');
const { FORBIDDEN_ENV_KEYS } = require('../../project-env.js');
const registry = require('./adapters/registry.js');
const externalSessions = require('./external-sessions.js');
const contextInspector = require('./context-inspector.js');
const traceEngine = require('./trace-engine.js');

const activeRuns = new Map(); // runId -> { abort, respondApproval }
let turnCheckpointStore = null;

async function captureTurnCheckpoint(spec, phase, { isError = false } = {}) {
  if (!spec || !spec.cwd || spec.accessMode === 'look' || process.env.CHATTERING_NO_CHECKPOINTS === '1') return null;
  // Pi loads `extensions/checkpoints.ts` for exact per-tool before/after captures;
  // skip turn-level boundaries for Pi so we never mark Pi's own tools as overlapping.
  if (spec.agentId === 'pi') return null;
  try {
    const { isLooseCwd } = require('../../projectfolds.js');
    if (isLooseCwd(spec.cwd)) return null;
    const { CheckpointStore } = require('../../checkpoint-store.js');
    if (!turnCheckpointStore) turnCheckpointStore = new CheckpointStore({ autoMaintain: false });
    const budgetMs = phase === 'before' ? 2000 : 8000;
    const cpPhase = phase === 'before' ? 'before' : (isError ? 'after-error' : 'after');
    const res = await turnCheckpointStore.capture(spec.cwd, {
      session: spec.conversationId ? `v2:${spec.conversationId}` : '',
      run: spec.runId || '',
      call: spec.nodeId ? `turn:${spec.nodeId}` : '',
      phase: cpPhase,
      tool: spec.agentId || 'v2',
    }, { budget: budgetMs });
    return (res && res.id) || null;
  } catch {
    return null;
  }
}

function send(msg) {
  if (typeof process.send === 'function') {
    try { process.send(msg); } catch {}
  }
}

function serializeError(e) {
  return {
    message: String((e && e.message) || e || 'Unknown error'),
    code: (e && e.code) || null,
    status: (e && e.status) || 500,
  };
}

const OPS = {
  async whoami() {
    return {
      pid: process.pid,
      uid: typeof process.getuid === 'function' ? process.getuid() : null,
      home: process.env.HOME || '',
    };
  },

  async discover(opts = {}) {
    return registry.discoverAll({ ...opts, env: process.env });
  },

  async projectsList() {
    return files.listProjects(process.env);
  },

  async foldersBrowse(dirPath) {
    return files.browseFolders(dirPath, process.env);
  },

  async ensureLooseDir(convId) {
    return files.ensureLooseDir(convId, process.env);
  },

  async projectMemory(cwd, opts = {}) {
    return files.loadProjectMemory(cwd, process.env, opts || {});
  },

  async filesList(cwd, relPath, opts) {
    return files.listDirectory(cwd, relPath, opts);
  },

  async filesSearch(cwd, query, opts) {
    return files.searchFiles(cwd, query, opts);
  },

  async filesRead(cwd, relPath, opts) {
    return files.readWorkspaceFile(cwd, relPath, opts);
  },

  async filesReadBatch(cwd, spec, opts) {
    return files.readWorkspaceBatch(cwd, spec, opts);
  },

  async filesWrite(cwd, relPath, content, opts) {
    return files.writeWorkspaceFile(cwd, relPath, content, opts);
  },

  async gitDiff(cwd, opts) {
    return files.gitDiff(cwd, opts);
  },

  async goalGitProbe(cwd) {
    return goals.goalGitProbe(cwd, process.env);
  },

  async goalWorktreeCreate(spec) {
    return goals.goalWorktreeCreate(spec, process.env);
  },

  async goalWorktreeSnapshot(spec) {
    return goals.goalWorktreeSnapshot(spec, process.env);
  },

  async goalVerifyCommand(spec) {
    return goals.goalVerifyCommand(spec, process.env);
  },

  async goalWorktreeApply(spec) {
    return goals.goalWorktreeApply(spec, process.env);
  },

  async goalWorktreeCleanup(spec) {
    return goals.goalWorktreeCleanup(spec, process.env);
  },

  async cgHarvestGroundTruth(spec) {
    return cgOps.cgHarvestGroundTruth(spec, process.env);
  },

  async cgReadFileSlice(spec) {
    return cgOps.cgReadFileSlice(spec);
  },

  async cgWorktreeCreate(spec) {
    return cgOps.cgWorktreeCreate(spec, process.env);
  },

  async cgWorktreeSnapshot(spec) {
    return cgOps.cgWorktreeSnapshot(spec, process.env);
  },

  async cgWorktreeMerge(spec) {
    return cgOps.cgWorktreeMerge(spec, process.env);
  },

  async cgWorktreePrune(spec) {
    return cgOps.cgWorktreePrune(spec, process.env);
  },

  async cgWorktreeApply(spec) {
    return cgOps.cgWorktreeApply(spec, process.env);
  },

  async cgRunVerifier(spec) {
    return cgOps.cgRunVerifier(spec, process.env);
  },

  async cgSpillContextFile(spec) {
    return cgOps.cgSpillContextFile(spec);
  },

  async projectEnvProbeDrivers() {
    return projectEnvOps.probeDrivers(process.env);
  },

  async projectEnvReadRecipes(spec) {
    return projectEnvOps.readProjectRecipeFiles(spec, process.env);
  },

  async projectEnvSnapshot(spec) {
    return projectEnvOps.snapshotCheckout(spec, process.env);
  },

  async projectEnvBwrapCreate(spec) {
    return projectEnvOps.bwrapCreate(spec, process.env);
  },

  async projectEnvBwrapExec(spec) {
    return projectEnvOps.bwrapExec(spec, process.env);
  },

  async projectEnvBwrapSleep(spec) {
    return projectEnvOps.bwrapSleep(spec, process.env);
  },

  async projectEnvBwrapWake(spec) {
    return projectEnvOps.bwrapWake(spec, process.env);
  },

  async projectEnvBwrapDestroy(spec) {
    return projectEnvOps.bwrapDestroy(spec, process.env);
  },

  async projectEnvContainerCreate(spec) {
    return projectEnvOps.containerCreate(spec, process.env);
  },

  async projectEnvContainerExec(spec) {
    return projectEnvOps.containerExec(spec, process.env);
  },

  async projectEnvContainerSleep(spec) {
    return projectEnvOps.containerSleep(spec, process.env);
  },

  async projectEnvContainerWake(spec) {
    return projectEnvOps.containerWake(spec, process.env);
  },

  async projectEnvContainerLogs(spec) {
    return projectEnvOps.containerLogs(spec, process.env);
  },

  async projectEnvContainerDestroy(spec) {
    return projectEnvOps.containerDestroy(spec, process.env);
  },

  async projectEnvContainerListManaged(spec) {
    return projectEnvOps.containerListManaged(spec, process.env);
  },

  async scanExternalSessions(opts = {}) {
    return externalSessions.scanExternalFiles(process.env, opts || {});
  },

  async statExternalSession(sourcePath) {
    return externalSessions.statExternalFile(sourcePath);
  },

  async parseExternalSession(harness, sourcePath, opts = {}) {
    return externalSessions.parseExternalSessionFile(harness, sourcePath, opts || {});
  },

  async resolveSubagentSession(agentId, sessionId) {
    return externalSessions.resolveSubagentSessionFile(agentId, sessionId, process.env);
  },

  async inspectConversationContext(spec = {}) {
    return contextInspector.inspectConversationContext({ ...spec, env: process.env });
  },

  async inspectConversationTrace(spec = {}) {
    return traceEngine.inspectConversationTrace({ ...spec, env: process.env });
  },

  async inspectConversationTraceWire(spec = {}) {
    return traceEngine.inspectConversationTraceWire({ ...spec, env: process.env });
  },

  // Start an AI turn via the requested adapter and stream canonical events back.
  async runStart(spec) {
    const adapter = registry.getAdapter(spec.agentId);
    if (!adapter) {
      throw Object.assign(new Error(`Unknown agent adapter: ${spec.agentId}`), { status: 400, code: 'UNKNOWN_AGENT' });
    }
    const runId = spec.runId;
    const extraEnv = {};
    if (spec.extraEnv && typeof spec.extraEnv === 'object') {
      for (const [k, v] of Object.entries(spec.extraEnv)) {
        if (!FORBIDDEN_ENV_KEYS.has(k) && typeof v === 'string') extraEnv[k] = v;
      }
    }
    const hasExtraEnv = Object.keys(extraEnv).length > 0;
    const runEnv = (spec.chatteringPort || spec.chatteringToken || hasExtraEnv)
      ? {
          ...process.env,
          ...extraEnv,
          ...(!process.env.CHATTERING_PORT && spec.chatteringPort ? { CHATTERING_PORT: String(spec.chatteringPort) } : {}),
          ...(!process.env.CHATTERING_TOKEN && !process.env.CHATTERING_TOKEN_FILE && spec.chatteringToken ? { CHATTERING_TOKEN: String(spec.chatteringToken) } : {}),
        }
      : process.env;
    const beforeCheckpointId = await captureTurnCheckpoint(spec, 'before');
    const handle = adapter.runTurn({ ...spec, env: runEnv }, ev => {
      send({ type: 'run_event', runId, event: ev });
    });
    activeRuns.set(runId, handle);
    handle.done.then(
      async outcome => {
        activeRuns.delete(runId);
        const isErr = Boolean(outcome && (outcome.status === 'failed' || outcome.status === 'cancelled'));
        const afterCheckpointId = await captureTurnCheckpoint(spec, 'after', { isError: isErr });
        const enriched = (beforeCheckpointId || afterCheckpointId)
          ? { ...(outcome || {}), checkpoints: { before: beforeCheckpointId, after: afterCheckpointId } }
          : outcome;
        send({ type: 'run_done', runId, outcome: enriched });
      },
      async err => {
        activeRuns.delete(runId);
        await captureTurnCheckpoint(spec, 'after', { isError: true });
        send({ type: 'run_error', runId, error: serializeError(err) });
      }
    );
    return { started: true, runId };
  },

  async runAbort(runId) {
    const h = activeRuns.get(runId);
    if (!h) return { ok: false };
    h.abort();
    return { ok: true };
  },

  async runRespondApproval(runId, nativeRequestId, choiceId, extra = {}) {
    const h = activeRuns.get(runId);
    if (!h) return { ok: false, reason: 'Run is no longer active.' };
    const ok = h.respondApproval(nativeRequestId, choiceId, extra);
    return { ok: !!ok };
  },

  async runSteer(runId, promptText, images = []) {
    const h = activeRuns.get(runId);
    if (!h) return { ok: false, reason: 'Run is no longer active.' };
    if (typeof h.steer !== 'function') return { ok: false, reason: 'This agent does not support mid-turn steering.' };
    const ok = await Promise.resolve(h.steer(promptText, images));
    return { ok: !!ok };
  },

  // Tucked-away fallback command generator (never opens a terminal automatically).
  async rawTerminalCommand({ agentId, accountId = 'default', cwd, nativeSessionId }) {
    const path = require('node:path');
    const home = process.env.HOME || '/';
    const safeCwd = cwd || home;
    const acct = String(accountId || 'default').trim() || 'default';
    const isAlt = acct !== 'default';
    let cmd = '';
    if (agentId === 'agy') {
      const base = nativeSessionId ? `agy --conversation ${nativeSessionId}` : 'agy';
      if (isAlt) {
        const from = path.join(home, '.gemini-accounts', acct);
        const to = path.join(home, '.gemini', 'antigravity-cli');
        cmd = `bwrap --dev-bind / / --bind ${JSON.stringify(from)} ${JSON.stringify(to)} -- ${base}`;
      } else {
        cmd = base;
      }
    } else if (agentId === 'claude') {
      const base = nativeSessionId ? `claude --resume ${nativeSessionId}` : 'claude';
      if (isAlt) {
        const acctRoot = process.env.CHATTERING_CLAUDE_ACCOUNTS_DIR || path.join(home, '.claude-accounts');
        cmd = `CLAUDE_CONFIG_DIR=${JSON.stringify(path.join(acctRoot, acct))} ${base}`;
      } else {
        cmd = base;
      }
    } else if (agentId === 'codex') {
      const base = nativeSessionId ? `codex resume ${nativeSessionId}` : 'codex';
      if (isAlt) {
        cmd = `CODEX_HOME=${JSON.stringify(path.join(home, '.codex-accounts', acct))} ${base}`;
      } else {
        cmd = base;
      }
    } else if (agentId === 'muse') {
      const base = nativeSessionId ? `muse resume ${nativeSessionId}` : 'muse';
      if (isAlt) {
        const root = path.join(home, '.muse-accounts', acct);
        cmd = `XDG_CONFIG_HOME=${JSON.stringify(path.join(root, 'config'))} XDG_DATA_HOME=${JSON.stringify(path.join(root, 'data'))} XDG_CACHE_HOME=${JSON.stringify(path.join(root, 'cache'))} XDG_STATE_HOME=${JSON.stringify(path.join(root, 'state'))} ${base}`;
      } else {
        cmd = base;
      }
    } else {
      cmd = nativeSessionId ? `pi --session ${nativeSessionId}` : 'pi';
    }
    return { cwd: safeCwd, accountId: acct, command: `cd ${JSON.stringify(safeCwd)} && ${cmd}` };
  },
};

process.on('message', async msg => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'shutdown') {
    for (const h of activeRuns.values()) { try { h.abort({ immediate: true }); } catch {} }
    process.exit(0);
  }
  const { id, op, args } = msg;
  const fn = Object.prototype.hasOwnProperty.call(OPS, op) ? OPS[op] : null;
  try {
    if (!fn) throw Object.assign(new Error(`Unknown Hands op: ${op}`), { code: 'ENOSYS', status: 400 });
    const result = await fn(...(Array.isArray(args) ? args : []));
    send({ id, ok: true, result });
  } catch (e) {
    send({ id, ok: false, error: serializeError(e) });
  }
});

process.on('disconnect', () => {
  for (const h of activeRuns.values()) { try { h.abort({ immediate: true }); } catch {} }
  process.exit(0);
});

send({ type: 'ready', pid: process.pid });
