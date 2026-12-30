'use strict';
// Base contract helpers for Chattering v2 Translator Plugs (Adapters).
//
// Every adapter implements:
//   id: string
//   discover({ cwd, refresh, env }) => Promise<Descriptor[]>
//   runTurn(req, emit) => { abort(), respondApproval(nativeRequestId, choiceId, extra), done: Promise<RunOutcome> }
//
// Canonical events emitted through `emit(ev)`:
//   { kind: 'native_session', sessionId, sessionPath?, altPaths? }
//   { kind: 'thinking_delta', delta }
//   { kind: 'text_delta', delta }
//   { kind: 'tool_start', callId, name, args, summary? }
//   { kind: 'tool_update', callId, output }
//   { kind: 'tool_end', callId, name, output, isError, diff? }
//   { kind: 'subagent_event', subagentId, parentCallId?, title?, role?, status?, textDelta?, thinkingDelta?, toolSummary?, summary?, sessionId? }
//   { kind: 'approval_request', nativeRequestId, approvalKind: 'permission'|'question', subject, detail, choices }
//   { kind: 'compaction', summary, beforeTokens?, afterTokens?, stepIdx?, preservedUserCount?, source? }
//   { kind: 'usage', usage }

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

// RFC 9562 UUIDv7 generator (monotonic millisecond prefix + random bits) for protocols like Muse MSP.
let lastV7Ms = 0;
let lastV7Seq = 0;
function uuidv7() {
  const b = crypto.randomBytes(16);
  let now = Date.now();
  if (now <= lastV7Ms) {
    now = lastV7Ms;
    lastV7Seq = (lastV7Seq + 1) & 0x0fff;
    if (lastV7Seq === 0) now++;
  } else {
    lastV7Seq = ((b[6] & 0x0f) << 8) | b[7];
  }
  lastV7Ms = now;
  const ts = BigInt(now);
  b[0] = Number((ts >> 40n) & 0xffn);
  b[1] = Number((ts >> 32n) & 0xffn);
  b[2] = Number((ts >> 24n) & 0xffn);
  b[3] = Number((ts >> 16n) & 0xffn);
  b[4] = Number((ts >> 8n) & 0xffn);
  b[5] = Number(ts & 0xffn);
  b[6] = 0x70 | ((lastV7Seq >> 8) & 0x0f);
  b[7] = lastV7Seq & 0xff;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// Stage base64 images to a private temp dir for CLIs that accept file paths.
function stageImages(images, prefix = 'chattering-v2-img') {
  if (!Array.isArray(images) || !images.length) return { dir: null, paths: [], cleanup: () => {} };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix + '-'));
  try { fs.chmodSync(dir, 0o700); } catch {}
  const paths = [];
  for (let i = 0; i < images.length; i++) {
    const img = images[i];
    if (!img || !img.data) continue;
    const ext = /png/i.test(img.mimeType) ? 'png'
      : /webp/i.test(img.mimeType) ? 'webp'
      : /gif/i.test(img.mimeType) ? 'gif'
      : 'jpg';
    const file = path.join(dir, `image-${i + 1}-${crypto.randomBytes(3).toString('hex')}.${ext}`);
    fs.writeFileSync(file, Buffer.from(String(img.data), 'base64'), { mode: 0o600 });
    paths.push(file);
  }
  return {
    dir,
    paths,
    cleanup: () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} },
  };
}

function summarizeArgs(name, args) {
  if (!args || typeof args !== 'object') return '';
  if (Array.isArray(args.changes) && args.changes.length) {
    const names = args.changes.map(c => c && c.path ? path.basename(String(c.path)) : '').filter(Boolean);
    if (names.length) return (names.slice(0, 3).join(', ') + (names.length > 3 ? ` +${names.length - 3}` : '')).slice(0, 160);
  }
  const val = args.command
    || args.CommandLine
    || args.cmd
    || args.path
    || args.Path
    || args.file_path
    || args.notebook_path
    || args.TargetFile
    || args.AbsolutePath
    || args.FilePath
    || args.DirectoryPath
    || args.SearchPath
    || args.query
    || args.Query
    || args.pattern
    || args.Pattern
    || args.url
    || args.Url
    || '';
  const s = String(val).replace(/\s+/g, ' ').trim();
  return s.length > 160 ? s.slice(0, 159) + '…' : s;
}

// Resolve canonical realpath (even before the target file exists, by resolving
// its parent symlink directory such as ~/.gemini/antigravity-cli/conversations -> /var/lib/chattering/people/<user>/agy)
// alongside any alternate symlink path so Chattering's deduplicator and Made view always match.
function resolveRealAndAlt(filePath) {
  if (!filePath || typeof filePath !== 'string') return { sessionPath: null, altPaths: [] };
  const abs = path.resolve(filePath);
  let real = abs;
  try {
    real = fs.realpathSync(abs);
  } catch {
    try {
      const realDir = fs.realpathSync(path.dirname(abs));
      real = path.join(realDir, path.basename(abs));
    } catch {}
  }
  const altPaths = real !== abs ? [abs, real] : [real];
  return { sessionPath: real, altPaths };
}

function chatteringAppRoot() {
  return path.resolve(__dirname, '..', '..', '..');
}

function chatteringMcpScript() {
  const p = path.join(chatteringAppRoot(), 'harness', 'terminal', 'chattering-mcp.js');
  return fs.existsSync(p) ? p : null;
}

const CHATTERING_MCP_TOOLS = Object.freeze([
  'artifact',
  'show',
  'records_search',
  'records_show',
  'ink_view', 'ink_select', 'ink_draw', 'ink_preview', 'ink_apply',
  'delegate_agents',
  'delegate',
  'delegate_status',
  'delegate_wait',
  'delegate_send',
  'delegate_read',
  'delegate_control',
  'delegate_review',
  'goal_get',
  'goal_progress',
  'goal_complete',
  'cg_submit_artifact',
]);

function chatteringMcpAllowedTools(prefix = 'mcp__chattering__') {
  return CHATTERING_MCP_TOOLS.map(name => prefix + name).join(',');
}

function chatteringMcpEnv(req = {}, env = process.env, fallbackSession = '') {
  return {
    CHATTERING_SESSION: (req && req.chatteringKey) || fallbackSession || '',
    CHATTERING_DELEGATION: '1',
    ...(req && req.conversationId ? { CHATTERING_CONV_ID: String(req.conversationId) } : {}),
    ...(req && req.nodeId ? { CHATTERING_NODE_ID: String(req.nodeId) } : {}),
    ...(req && req.cgRunId ? { CHATTERING_CG_RUN_ID: String(req.cgRunId) } : {}),
    ...(req && req.cgNodeId ? { CHATTERING_CG_NODE_ID: String(req.cgNodeId) } : {}),
    ...(req && req.agentId ? { CHATTERING_AGENT_ID: String(req.agentId) } : {}),
    ...(req && req.accountId ? { CHATTERING_ACCOUNT_ID: String(req.accountId) } : {}),
    ...(req && req.accessMode ? { CHATTERING_ACCESS_MODE: String(req.accessMode) } : {}),
    ...(env && env.CHATTERING_PORT ? { CHATTERING_PORT: String(env.CHATTERING_PORT) } : {}),
    ...(env && env.CHATTERING_TOKEN ? { CHATTERING_TOKEN: String(env.CHATTERING_TOKEN) } : {}),
    ...(env && env.CHATTERING_TOKEN_FILE ? { CHATTERING_TOKEN_FILE: String(env.CHATTERING_TOKEN_FILE) } : {}),
  };
}

function chatteringToolNote(prefix = 'mcp__chattering__', { preferDelegate = true } = {}) {
  const lines = [
    'This session runs inside Chattering (read on laptop, phone or e-ink tablet).',
    `- To show a page, app, slides, PDF, image or document you wrote, save the files first and call \`${prefix}artifact\` with their path so it opens beside the conversation.`,
    `- For a small self-contained visual inline in your reply (chart, diagram, interactive), call \`${prefix}show\`.`,
    `- Before asking what was decided or tried earlier, search past conversations and project memory with \`${prefix}records_search\` and \`${prefix}records_show\`.`,
    `- To delegate subagent work to ANY available AI harness (Antigravity, Claude Code, Codex, Pi, or Muse) as a live, user-inspectable child conversation in Chattering's delegation graph, call \`${prefix}delegate_agents\`, \`${prefix}delegate\`, \`${prefix}delegate_wait\`, \`${prefix}delegate_status\`, \`${prefix}delegate_send\`, \`${prefix}delegate_read\`, \`${prefix}delegate_control\`, and \`${prefix}delegate_review\`.`,
  ];
  if (preferDelegate) {
    lines.push(`- Always use Chattering's \`${prefix}delegate\` tools for background or parallel subagents rather than any built-in in-process subagent tool, so child work runs in its own independent conversation and never blocks or dies with the parent turn.`);
  }
  lines.push(`- When participating in a Chattering Goal or Autoresearch loop, call \`${prefix}goal_get\`, \`${prefix}goal_progress\`, and \`${prefix}goal_complete\` to record hypotheses, distilled key insights for peer cross-pollination, and verified outcomes.`);
  return lines.join('\n');
}

function composeSystemPromptAddendum({
  prefix = 'mcp__chattering__',
  modeStep = null,
  includeChatteringNote = true,
  preferDelegate = true,
} = {}) {
  const sections = [];
  if (includeChatteringNote) {
    sections.push(chatteringToolNote(prefix, { preferDelegate }));
  }
  const modeText = modeStep && typeof modeStep.text === 'string' ? modeStep.text.trim() : '';
  if (modeText) {
    sections.push(modeText);
  }
  return sections.join('\n\n');
}

function chatteringPiExtensionArgs(env = process.env) {
  if (!env || (!env.CHATTERING_PORT && !env.CHATTERING_TOKEN && !env.CHATTERING_TOKEN_FILE)) return [];
  const root = chatteringAppRoot();
  const out = [];
  const home = env.HOME || os.homedir();
  const claudeExtCandidates = [
    path.join(home, '.pi', 'agent', 'extensions', 'claude-code'),
    path.join(root, 'owner-extensions', 'claude-code'),
  ];
  for (const cand of claudeExtCandidates) {
    if (fs.existsSync(cand)) {
      out.push('-e', cand);
      break;
    }
  }
  const names = ['checkpoints.ts', 'v2-delegation.ts', 'records.ts', 'artifacts.ts', 'ink.ts', 'frog.ts', 'image-budget.ts', 'plan-limits.ts', 'prompt-capture.ts'];
  for (const name of names) {
    const extPath = path.join(root, 'extensions', name);
    if (fs.existsSync(extPath)) out.push('-e', extPath);
  }
  return out;
}

function chatteringAskPiExtensionPath() {
  const p = path.join(chatteringAppRoot(), 'extensions', 'ask-mode.ts');
  return fs.existsSync(p) ? p : null;
}

function chatteringContextPiExtensionPath() {
  const p = path.join(chatteringAppRoot(), 'extensions', 'v2-context.ts');
  return fs.existsSync(p) ? p : null;
}

function listNamedAccountDirs(dotDirName, env = process.env) {
  const accounts = ['default'];
  const h = (env && env.HOME) || process.env.HOME || os.homedir();
  const root = path.join(h, dotDirName);
  try {
    for (const e of fs.readdirSync(root, { withFileTypes: true })) {
      if (e.isDirectory() && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(e.name)) accounts.push(e.name);
    }
  } catch {}
  return accounts;
}

// Spawn agent processes in their own process group on POSIX so wrappers
// (`bwrap`, `lm15-gateway`, shell shims) cannot orphan the real agent when
// killed. Never enable `detached` on Windows (it pops up a console window).
const USE_PROCESS_GROUP = process.platform !== 'win32';

function isProcessGroupAlive(child) {
  if (!child) return false;
  if (USE_PROCESS_GROUP && typeof child.pid === 'number' && child.pid > 0) {
    try {
      process.kill(-child.pid, 0);
      return true;
    } catch (e) {
      if (e && e.code === 'EPERM') return true;
      return false;
    }
  }
  return child.exitCode === null && child.signalCode === null;
}

function signalProcessTree(child, signal) {
  if (!child) return false;
  if (USE_PROCESS_GROUP && typeof child.pid === 'number' && child.pid > 0) {
    try {
      process.kill(-child.pid, signal);
      return true;
    } catch {}
  }
  try {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill(signal);
      return true;
    }
  } catch {}
  return false;
}

// Escalate termination across a child's entire process group based on whether
// the turn has settled (NOT `child.signalCode === null` or `!child.killed`,
// which flip immediately when a wrapper like `bwrap` exits while its child
// keeps running). Optionally force-settle if a detached grandchild holds stdio
// pipes open past SIGKILL.
function terminateProcessTree(child, {
  isSettled = () => false,
  signals = [
    { signal: 'SIGINT', delayMs: 0 },
    { signal: 'SIGTERM', delayMs: 1000 },
    { signal: 'SIGKILL', delayMs: 3000 },
  ],
  forceSettleDelayMs = 4000,
  onForceSettle = null,
} = {}) {
  if (!child) return { cancel() {} };
  const timers = [];
  let cancelled = false;

  const runStep = signal => {
    if (cancelled || isSettled()) return;
    signalProcessTree(child, signal);
  };

  for (const step of signals) {
    if (!step || !step.signal) continue;
    const delay = Math.max(0, Number(step.delayMs) || 0);
    if (delay === 0) {
      runStep(step.signal);
    } else {
      const t = setTimeout(() => runStep(step.signal), delay);
      if (t.unref) t.unref();
      timers.push(t);
    }
  }

  if (typeof onForceSettle === 'function' && forceSettleDelayMs > 0) {
    const ft = setTimeout(() => {
      if (cancelled || isSettled()) return;
      signalProcessTree(child, 'SIGKILL');
      try { child.stdout && child.stdout.destroy(); } catch {}
      try { child.stderr && child.stderr.destroy(); } catch {}
      try { child.stdin && child.stdin.destroy(); } catch {}
      try { onForceSettle(); } catch {}
    }, forceSettleDelayMs);
    if (ft.unref) ft.unref();
    timers.push(ft);
  }

  return {
    cancel() {
      cancelled = true;
      for (const t of timers) clearTimeout(t);
      timers.length = 0;
    },
  };
}

// Monotonic repeat-abort escalator shared by all adapters:
// - 1st call: graceful interrupt + scheduled SIGTERM -> SIGKILL -> force-settle.
// - Rapid double-click (< debounceMs): ignored without pushing back pending timers.
// - 2nd call (>= debounceMs): immediately escalates to SIGTERM -> SIGKILL -> force-settle.
// - 3rd call (>= debounceMs): immediately escalates to SIGKILL -> quick force-settle.
function createAbortEscalator({
  getChild,
  isSettled,
  onGraceful = null,
  onForceSettle = null,
  signals = [
    { signal: 'SIGTERM', delayMs: 800 },
    { signal: 'SIGKILL', delayMs: 2800 },
  ],
  forceSettleDelayMs = 3800,
  debounceMs = 400,
}) {
  let terminator = null;
  let stage = 0; // 0=idle, 1=graceful, 2=sigterm, 3=sigkill
  let lastTriggerAt = 0;

  return {
    trigger(opts = {}) {
      const child = getChild();
      if (!child || isSettled()) return;
      if (opts && opts.immediate) {
        if (terminator) { terminator.cancel(); terminator = null; }
        signalProcessTree(child, 'SIGTERM');
        return;
      }
      const now = Date.now();
      if (stage === 0) {
        stage = 1;
        lastTriggerAt = now;
        if (typeof onGraceful === 'function') {
          try { onGraceful(); } catch {}
        }
        terminator = terminateProcessTree(child, {
          isSettled,
          signals,
          forceSettleDelayMs,
          onForceSettle,
        });
      } else if (stage === 1 && now - lastTriggerAt >= debounceMs) {
        stage = 2;
        lastTriggerAt = now;
        if (terminator) terminator.cancel();
        terminator = terminateProcessTree(child, {
          isSettled,
          signals: [
            { signal: 'SIGTERM', delayMs: 0 },
            { signal: 'SIGKILL', delayMs: 1000 },
          ],
          forceSettleDelayMs: 2000,
          onForceSettle,
        });
      } else if (stage === 2 && now - lastTriggerAt >= debounceMs) {
        stage = 3;
        lastTriggerAt = now;
        if (terminator) terminator.cancel();
        terminator = terminateProcessTree(child, {
          isSettled,
          signals: [
            { signal: 'SIGKILL', delayMs: 0 },
          ],
          forceSettleDelayMs: 500,
          onForceSettle,
        });
      }
    },
    cancel() {
      if (terminator) {
        terminator.cancel();
        terminator = null;
      }
    },
  };
}

// Compact, accurate diff + line-count summary for file-writing tool calls.
// Keeps v2-notebook.db free of multi-hundred-KB raw file payloads while
// preserving exact line counts (even for large files or multi-occurrence edits).
function splitFileLines(text) {
  if (typeof text !== 'string' || !text) return [];
  const norm = text.replace(/\r\n/g, '\n');
  return (norm.endsWith('\n') ? norm.slice(0, -1) : norm).split('\n');
}

function diffTextPair(oldStr, newStr, maxPerSide = 80) {
  const oldLines = splitFileLines(oldStr);
  const newLines = splitFileLines(newStr);
  let p = 0;
  while (p < oldLines.length && p < newLines.length && oldLines[p] === newLines[p]) p++;
  let oEnd = oldLines.length - 1;
  let nEnd = newLines.length - 1;
  while (oEnd >= p && nEnd >= p && oldLines[oEnd] === newLines[nEnd]) { oEnd--; nEnd--; }
  const del = Math.max(0, oEnd - p + 1);
  const add = Math.max(0, nEnd - p + 1);
  const diff = [
    ...oldLines.slice(p, oEnd + 1).slice(0, maxPerSide).map(l => '-' + l),
    ...newLines.slice(p, nEnd + 1).slice(0, maxPerSide).map(l => '+' + l),
  ].join('\n');
  return { add, del, diff };
}

function summarizeFileToolChange(name, args, resultText = '') {
  const nm = String(name || '').toLowerCase();
  const isWrite = nm === 'write' || nm === 'write_file' || nm === 'write_to_file' || nm === 'create_file';
  const isEdit = nm === 'edit' || nm === 'edit_file' || nm === 'replace' || nm === 'replace_file_content' || nm === 'multi_replace_file_content';
  if (!isWrite && !isEdit) return null;
  const a = (args && typeof args === 'object') ? args : {};
  let add = 0;
  let del = 0;
  let diff = '';
  let hasChange = false;

  const chunks = Array.isArray(a.edits)
    ? a.edits
    : (Array.isArray(a.ReplacementChunks) ? a.ReplacementChunks : null);
  if (chunks && chunks.length) {
    const parts = [];
    let previewLines = 0;
    for (const c of chunks) {
      if (!c || typeof c !== 'object') continue;
      const oldS = c.oldText ?? c.old_string ?? c.Target ?? c.TargetContent ?? null;
      const newS = c.newText ?? c.new_string ?? c.Replacement ?? c.ReplacementContent ?? null;
      if (typeof oldS !== 'string' || typeof newS !== 'string') continue;
      const d = diffTextPair(oldS, newS, Math.max(10, Math.floor((160 - previewLines) / 2)));
      add += d.add;
      del += d.del;
      hasChange = true;
      if (d.diff && previewLines < 160) {
        parts.push(d.diff);
        previewLines += d.diff.split('\n').length;
      }
    }
    diff = parts.join('\n');
  } else {
    const oldStr = a.old_string ?? a.oldText ?? a.Target ?? a.TargetContent ?? null;
    const newStr = a.new_string ?? a.newText ?? a.Replacement ?? a.ReplacementContent ?? a.content ?? a.Content ?? a.CodeContent ?? null;
    if (typeof oldStr === 'string' && typeof newStr === 'string') {
      const d = diffTextPair(oldStr, newStr, 80);
      add = d.add;
      del = d.del;
      diff = d.diff;
      hasChange = true;
    } else if (isWrite && (typeof newStr === 'string' || a.EmptyFile === true)) {
      const lines = typeof newStr === 'string' ? splitFileLines(newStr) : [];
      add = lines.length;
      del = 0;
      diff = lines.slice(0, 120).map(l => '+' + l).join('\n');
      hasChange = true;
    }
  }

  if (isEdit && typeof resultText === 'string' && resultText) {
    // Antigravity's edit_file result includes exact total line deltas across all
    // matched occurrences, e.g. "Made 2 replacements in ... (+2/-2 lines)."
    const m = /\(\+(\d+)\/-(\d+)\s+lines?\)/.exec(resultText);
    if (m) {
      add = Number(m[1]);
      del = Number(m[2]);
      hasChange = true;
    }
  }

  if (!hasChange) return null;
  if (diff.length > 16000) diff = diff.slice(0, 16000);
  return {
    add,
    del,
    diff,
    overwrite: Boolean(a.Overwrite ?? a.overwrite),
    append: Boolean(a.Append ?? a.append),
  };
}

module.exports = {
  uuidv7,
  stageImages,
  summarizeArgs,
  summarizeFileToolChange,
  resolveRealAndAlt,
  chatteringAppRoot,
  chatteringMcpScript,
  chatteringMcpEnv,
  chatteringMcpAllowedTools,
  CHATTERING_MCP_TOOLS,
  chatteringToolNote,
  composeSystemPromptAddendum,
  chatteringPiExtensionArgs,
  chatteringAskPiExtensionPath,
  chatteringContextPiExtensionPath,
  listNamedAccountDirs,
  USE_PROCESS_GROUP,
  isProcessGroupAlive,
  signalProcessTree,
  terminateProcessTree,
  createAbortEscalator,
};
