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
const registry = require('./adapters/registry.js');
const externalSessions = require('./external-sessions.js');
const contextInspector = require('./context-inspector.js');
const traceEngine = require('./trace-engine.js');

const activeRuns = new Map(); // runId -> { abort, respondApproval }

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

  async filesList(cwd, relPath) {
    return files.listDirectory(cwd, relPath);
  },

  async filesSearch(cwd, query, opts) {
    return files.searchFiles(cwd, query, opts);
  },

  async filesRead(cwd, relPath, opts) {
    return files.readWorkspaceFile(cwd, relPath, opts);
  },

  async filesWrite(cwd, relPath, content) {
    return files.writeWorkspaceFile(cwd, relPath, content);
  },

  async gitDiff(cwd) {
    return files.gitDiff(cwd);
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
    const runEnv = (spec.chatteringPort || spec.chatteringToken)
      ? {
          ...process.env,
          ...(!process.env.CHATTERING_PORT && spec.chatteringPort ? { CHATTERING_PORT: String(spec.chatteringPort) } : {}),
          ...(!process.env.CHATTERING_TOKEN && !process.env.CHATTERING_TOKEN_FILE && spec.chatteringToken ? { CHATTERING_TOKEN: String(spec.chatteringToken) } : {}),
        }
      : process.env;
    const handle = adapter.runTurn({ ...spec, env: runEnv }, ev => {
      send({ type: 'run_event', runId, event: ev });
    });
    activeRuns.set(runId, handle);
    handle.done.then(
      outcome => {
        activeRuns.delete(runId);
        send({ type: 'run_done', runId, outcome });
      },
      err => {
        activeRuns.delete(runId);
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
  async rawTerminalCommand({ agentId, cwd, nativeSessionId }) {
    const safeCwd = cwd || process.env.HOME || '/';
    let cmd = '';
    if (agentId === 'agy') cmd = nativeSessionId ? `agy --conversation ${nativeSessionId}` : 'agy';
    else if (agentId === 'claude') cmd = nativeSessionId ? `claude --resume ${nativeSessionId}` : 'claude';
    else if (agentId === 'codex') cmd = nativeSessionId ? `codex resume ${nativeSessionId}` : 'codex';
    else if (agentId === 'muse') cmd = nativeSessionId ? `muse resume ${nativeSessionId}` : 'muse';
    else cmd = nativeSessionId ? `pi --session ${nativeSessionId}` : 'pi';
    return { cwd: safeCwd, command: `cd ${JSON.stringify(safeCwd)} && ${cmd}` };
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
