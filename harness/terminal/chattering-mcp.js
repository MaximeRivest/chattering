#!/usr/bin/env node
'use strict';
// Chattering's own artifact tools for an agent's interactive program that
// speaks MCP (Claude Code), the same two Pi has (extensions/artifacts.ts):
//   artifact  files the agent wrote open in Chattering's panel beside the
//             conversation (a page or app, slides, a PDF, a document…)
//   show      a small HTML widget inline in the conversation
// Chattering reads both from the conversation's own file (the tool call and
// its result), so they show on every device and follow branches. This
// server only checks the files and asks Chattering to keep their versions.
//
// Started by the agent for one run (claude --mcp-config, design/91) with:
//   CHATTERING_SESSION     the conversation's file
//   CHATTERING_PORT        this Chattering's port
//   CHATTERING_TOKEN_FILE  where its access token is (never the token itself)
// Antigravity takes MCP servers only in its own settings, for every run
// (~/.gemini/config/mcp_config.json, server.js ensureAgyMcp; design/87):
// one server serves all its conversations, so the conversation is the one
// each call names (its _meta "antigravity.google/conversation_id"), its
// file where Antigravity keeps it. Its tools are listed always, in and out
// of Chattering: Antigravity keeps one copy of a server's tool list for
// all its runs, and a run listing none would take them from the others.
// MCP over stdio: one JSON-RPC message per line.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
let cgArtifacts = null;
try { cgArtifacts = require('../../compute-graph/artifacts.js'); } catch {}

const WIDGET_MAX = 256 * 1024;
// MCP clients (e.g. Antigravity) enforce a hard 180s transport deadline on tools/call.
// Cap blocking wait calls safely below that limit so long delegations return a clean
// progress checkpoint instead of a raw transport timeout error.
const MCP_MAX_WAIT_SEC = Math.max(10, Math.min(1800, Number(process.env.CHATTERING_MCP_MAX_WAIT_SEC) || 150));
const MCP_DEFAULT_WAIT_SEC = Math.min(120, MCP_MAX_WAIT_SEC);
const clampMcpWaitSec = raw => {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return MCP_DEFAULT_WAIT_SEC;
  return Math.max(1, Math.min(MCP_MAX_WAIT_SEC, Math.floor(n)));
};
const port = () => Number(process.env.CHATTERING_PORT || 7433);
const token = () => {
  if (process.env.CHATTERING_TOKEN) return process.env.CHATTERING_TOKEN;
  try { return fs.readFileSync(process.env.CHATTERING_TOKEN_FILE, 'utf8').trim(); } catch { return ''; }
};
const THEME = "Pages get Chattering's theme as the standard MCP Apps CSS variables — use them with a fallback, e.g. "
  + 'background: var(--color-background-primary, #fff); color: var(--color-text-primary, #111); font-family: var(--font-sans, system-ui). '
  + 'The reader may use a dark or a black-and-white e-ink theme: never hard-code a page colour you did not also theme.';

const RO_ANNOTATIONS = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});

const TOOLS = [
  {
    name: 'artifact',
    annotations: RO_ANNOTATIONS,
    description: "Open files you made in Chattering's artifact panel, beside this conversation, where the user is reading it (on their laptop, phone or e-ink tablet): "
      + 'a web page or app (a folder with index.html, or one .html file), a slide deck (a folder with deck.json), a PDF, a Markdown document, an image, SVG, video or audio file. '
      + 'The files stay where they are; Chattering keeps a version after each call. Write the files first, then call this once per artifact. ' + THEME,
    inputSchema: { type: 'object', required: ['path'], properties: {
      path: { type: 'string', description: 'The folder or file, relative to the working directory or absolute.' },
      title: { type: 'string', description: 'A short title for the panel and the card in the conversation.' },
      type: { type: 'string', enum: ['auto', 'web', 'slides', 'pdf', 'markdown', 'image', 'svg', 'video', 'audio'] },
    } },
  },
  {
    name: 'show',
    annotations: RO_ANNOTATIONS,
    description: 'Show a small, self-contained HTML widget inline in this conversation, where your answer is: a chart, a diagram, an interactive explanation, a tiny game or calculator. '
      + 'One HTML document (inline CSS and JavaScript; libraries from a CDN are fine), at most 256 KB, sized to its content. '
      + 'For anything larger, multi-file, or meant to be kept and reopened, write files and use artifact. ' + THEME,
    inputSchema: { type: 'object', required: ['html'], properties: {
      html: { type: 'string', description: 'A complete HTML document or fragment.' },
      title: { type: 'string', description: 'A short title, shown above the widget.' },
    } },
  },
  // design/110: the records, the same text as the `chattering` command and
  // Pi's chattering_search / chattering_show. A source the user attached as
  // a link names its id; these read it.
  {
    name: 'records_search',
    annotations: RO_ANNOTATIONS,
    description: 'Search the user\'s past AI conversations, distilled notes, project memory and epics on this computer (ranked passages, each with a conversation id). '
      + 'Use it before asking the user what was decided, tried or why. Records are AI transcripts and AI-written notes: what was said, not verified truth.',
    inputSchema: { type: 'object', required: ['q'], properties: {
      q: { type: 'string', description: 'Words to find; all must match; "quoted phrase" matches exactly. Operators: project: area: role: type: after: before: path:' },
      project: { type: 'string', description: 'Only this project' },
      area: { type: 'string', description: 'Only this declared area (relative folder inside the project)' },
      since: { type: 'string', description: '30d, 2w, 6m, 1y or a date' },
      limit: { type: 'integer', minimum: 1, maximum: 50 },
    } },
  },
  {
    name: 'records_show',
    annotations: RO_ANNOTATIONS,
    description: 'Read one past conversation by its id (from records_search or from a source the user linked). '
      + 'No position: an outline of every user turn. at: the messages around #N. from/to: a range. last: the tail. '
      + 'Pass full=true (and offset=N to page) to read a long message without the 4,000-char per-message clip.',
    inputSchema: { type: 'object', required: ['id'], properties: {
      id: { type: 'string', description: 'The conversation id (short id, full key, or session file path)' },
      at: { type: 'integer', minimum: 0 }, context: { type: 'integer', minimum: 0, maximum: 50 },
      from: { type: 'integer', minimum: 0 }, to: { type: 'integer', minimum: 0 }, last: { type: 'integer', minimum: 1, maximum: 500 },
      roles: { type: 'string', enum: ['chat', 'all'] },
      full: { type: 'boolean', description: 'Do not clip individual messages at 4,000 chars (bounded by max; page with offset).' },
      offset: { type: 'integer', minimum: 0, description: 'Character offset into the rendered message body when paging through long messages.' },
      max: { type: 'integer', minimum: 500, description: 'Max characters to return (default 12000, or 30000 when full=true / offset>0).' },
    } },
  },
  // design/118: Signals & Autonomous Persistent Systems tools.
  {
    name: 'signals_recent',
    annotations: RO_ANNOTATIONS,
    description: 'Read recent personal signals captured into Chattering (GitHub, email, Slack, Android/desktop notifications, Web Watchers like Prolific/Shopify, meetings, reading). Returns untrusted external content clearly tagged with provenance.',
    inputSchema: { type: 'object', properties: {
      source: { type: 'string', description: 'Optional filter: github, email, slack, android, desktop, web, meeting, reading, webhook' },
      project: { type: 'string', description: 'Optional project name filter' },
      kind: { type: 'string', enum: ['context', 'intention', 'command', 'noise', 'unclassified'] },
      q: { type: 'string', description: 'Optional search text' },
      limit: { type: 'integer', minimum: 1, maximum: 50 },
    } },
  },
  {
    name: 'systems_list',
    annotations: RO_ANNOTATIONS,
    description: 'List the user\'s saved Autonomous Persistent Systems (watchdogs, triggers, schedules, background monitors) and their latest run statuses.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'system_create',
    description: 'Draft and save a new Autonomous Persistent System in Chattering from a plain-English description (starts paused unless enable=true).',
    inputSchema: { type: 'object', required: ['prompt'], properties: {
      prompt: { type: 'string', description: 'Plain-English description of what to watch/trigger on and what to do.' },
      enable: { type: 'boolean', description: 'Enable immediately (default false so the user can review first).' },
    } },
  },
  {
    name: 'system_notify',
    description: 'Deliver an intentional, noteworthy notification to the user\'s Chattering UI, phone, and desktop during an Autonomous Persistent System run. Call ONLY when something genuinely deserves the user\'s attention.',
    inputSchema: { type: 'object', required: ['title', 'body'], properties: {
      title: { type: 'string', description: 'Short crisp alert title (<= 100 chars).' },
      body: { type: 'string', description: 'Concise 1-3 sentence summary of the noteworthy finding or action needed.' },
      urgency: { type: 'string', enum: ['normal', 'high'], description: 'Use high only for urgent issues.' },
    } },
  },
];

const DELEGATION_TOOLS = [
  {
    name: 'delegate_agents',
    annotations: RO_ANNOTATIONS,
    description: 'List all available AI harnesses (agy/Antigravity, claude/Claude Code, codex, pi, muse), their accounts, models (grouped by provider for multi-provider harnesses like pi), and supported access modes (look, ask, full) that you can delegate subagent tasks to. Pass provider or filter to inspect all matching models.',
    inputSchema: { type: 'object', properties: {
      refresh: { type: 'boolean', description: 'Force fresh CLI model discovery (default false).' },
      provider: { type: 'string', description: 'Optional provider name/prefix to filter models (e.g. "openai-codex", "claude-code", "anthropic").' },
      filter: { type: 'string', description: 'Optional case-insensitive substring filter on model id, label, or provider.' },
    } },
  },
  {
    name: 'delegate',
    description: 'Delegate a task to ANY AI harness and model as a full, durable, user-inspectable subagent conversation in Chattering (supports recursive delegation across agy, claude, codex, pi, muse). ALWAYS runs detached by default (wait=false) AND automatically wakes you up with a callback message when finished — you do NOT need to call delegate_wait, so you and the user can keep chatting freely. Use favorite=1 for the user\'s #1 favorite model, or top_n=3 to fan out to their top 3 favorite models in parallel (configured in Settings → Delegation favorites). Core project memory is automatically injected by default (project_memory="core"). Child access_mode can never exceed your own.',
    inputSchema: { type: 'object', required: ['title', 'prompt'], properties: {
      title: { type: 'string', description: 'Short task title shown in the delegation graph and transcript.' },
      role: { type: 'string', description: 'Short role label (e.g. "Code Reviewer", "Rust Implementer", "Researcher").' },
      prompt: { type: 'string', description: 'Clear, actionable task brief with exact goals, file paths, and verification criteria.' },
      favorite: { type: 'integer', minimum: 1, maximum: 20, description: 'Use the Nth ranked favorite delegation model from Settings (1 = #1 best model, 2 = #2, etc.).' },
      top_n: { type: 'integer', minimum: 1, maximum: 10, description: 'Fan out in parallel to the top N favorite delegation models from Settings (e.g. top_n=3 for "our best 3 models").' },
      agent: { type: 'string', description: 'Target harness: agy, claude, codex, pi, or muse (call delegate_agents to see favorites and available harnesses/models; omit to inherit or use favorite).' },
      account: { type: 'string', description: 'Optional subscription account name on that harness (omit to inherit parent account on same harness, or "default").' },
      model: { type: 'string', description: 'Optional model id or label on the target harness.' },
      effort: { type: 'string', enum: ['quick', 'normal', 'deep', 'max'], description: 'Reasoning effort level (default "normal", or favorite\'s configured effort).' },
      access_mode: { type: 'string', enum: ['look', 'ask', 'full'], description: 'Workspace access: look (read-only sandbox), ask (clickable approvals in Chattering), full. Cannot exceed parent access_mode.' },
      cwd: { type: 'string', description: 'Optional working directory (defaults to parent conversation cwd).' },
      execution_target: {
        type: 'object',
        description: 'Optional execution target: { kind: "local" } | { kind: "project-env", envId?, workspaceId?, projectPath? } | { kind: "remote-node", nodeId, cwd? } (use delegate_agents to discover enrolled remote GPU servers or your own personal laptop node).',
        properties: {
          kind: { type: 'string', enum: ['local', 'project-env', 'remote-node'] },
          nodeId: { type: 'string' },
          envId: { type: 'string' },
          workspaceId: { type: 'string' },
          projectPath: { type: 'string' },
          cwd: { type: 'string' },
        },
      },
      node_id: { type: 'string', description: 'Shorthand for execution_target={ kind: "remote-node", nodeId } to delegate directly to an authorized remote GPU server or your own laptop node.' },
      project_memory: { type: 'string', enum: ['core', 'full', 'none'], description: 'Project memory injected on Turn 1: "core" (default — overview, intent synthesis, environment, status, dense agent work/trials log, area docs, AGENTS.md/CLAUDE.md, no raw evidence quotes), "full" (also includes budgeted verbatim intent evidence), or "none" (omit for isolated utility tasks).' },
      notify: { type: 'string', enum: ['batch', 'each', 'none'], description: 'Automatic parent wakeup when finished: "batch" (default — wakes you once when this delegation or parallel top_n batch completes), "each" (wake on each child completion), or "none" (silent).' },
      wait: { type: 'boolean', description: 'Opt-in blocking wait (default false — prefer detached + automatic parent wakeup so the user can keep chatting).' },
      timeout_sec: { type: 'integer', minimum: 1, maximum: 150, description: 'Max seconds to hold per wait checkpoint when wait=true (default 120, capped at 150s).' },
    } },
  },
  {
    name: 'delegate_status',
    annotations: RO_ANNOTATIONS,
    description: 'Inspect the live status and entire delegation graph (all harnesses, depths, step counts, files touched, live output size & tail, pending user approvals, review state, and latest outputs). Pass id to focus on one delegation.',
    inputSchema: { type: 'object', properties: {
      id: { type: 'string', description: 'Optional delegation id (del_...) to inspect one node and its direct children.' },
    } },
  },
  {
    name: 'delegate_wait',
    annotations: RO_ANNOTATIONS,
    description: 'Wait (event-driven, zero polling) for one or more delegated subagents to finish. Holds up to 150s per call (safely below MCP transport timeouts) and returns live progress (output chars, last activity, live tail) if still running — simply call delegate_wait again to continue waiting.',
    inputSchema: { type: 'object', properties: {
      ids: { type: 'array', items: { type: 'string' }, description: 'Delegation ids to wait for (omit to wait for all active direct children).' },
      mode: { type: 'string', enum: ['all', 'any'], description: '"all" waits until every listed delegation finishes; "any" returns as soon as one finishes (default "all").' },
      timeout_sec: { type: 'integer', minimum: 1, maximum: 150, description: 'Max seconds to hold this checkpoint (default 120, max 150 to avoid MCP transport timeouts).' },
    } },
  },
  {
    name: 'delegate_send',
    description: 'Send a follow-up message to an existing delegated subagent conversation (continuing its native session and history).',
    inputSchema: { type: 'object', required: ['id', 'message'], properties: {
      id: { type: 'string', description: 'Delegation id (del_...).' },
      message: { type: 'string', description: 'Follow-up instruction or question for the subagent.' },
      agent: { type: 'string', description: 'Optional harness override (can even hand off the child conversation to a different harness!).' },
      account: { type: 'string', description: 'Optional subscription account override on the target harness.' },
      model: { type: 'string', description: 'Optional model override.' },
      effort: { type: 'string', enum: ['quick', 'normal', 'deep', 'max'] },
      wait: { type: 'boolean', description: 'If true, block up to one checkpoint window until this follow-up turn finishes (default false).' },
      timeout_sec: { type: 'integer', minimum: 1, maximum: 150, description: 'Max seconds to hold when wait=true (default 120, max 150).' },
    } },
  },
  {
    name: 'delegate_read',
    annotations: RO_ANNOTATIONS,
    description: 'Read a delegated subagent conversation in detail — turns, tool calls, diffs, outputs, pending approvals, and nested subagents. Supports offset/max_chars paging for arbitrarily long outputs.',
    inputSchema: { type: 'object', required: ['id'], properties: {
      id: { type: 'string', description: 'Delegation id (del_...).' },
      include_tools: { type: 'boolean', description: 'Include tool calls, diffs, and outputs (default true).' },
      tail: { type: 'integer', minimum: 1, maximum: 200, description: 'Number of most recent turns to return (default 20; pass 1 with include_tools=false for just the final reply).' },
      offset: { type: 'integer', minimum: 0, description: 'Character offset into the formatted transcript for reading subsequent chunks of long outputs (default 0).' },
      max_chars: { type: 'integer', minimum: 1000, maximum: 200000, description: 'Maximum characters per chunk (default 40000).' },
    } },
  },
  {
    name: 'delegate_control',
    description: 'Control a delegated subagent subtree: cancel stops it and all descendants permanently; pause blocks new descendants; resume unblocks new descendants.',
    inputSchema: { type: 'object', required: ['id', 'action'], properties: {
      id: { type: 'string', description: 'Delegation id (del_...).' },
      action: { type: 'string', enum: ['cancel', 'pause', 'resume'] },
    } },
  },
  {
    name: 'delegate_review',
    description: 'Record your review decision ("accepted" or "rejected") on a completed delegation after inspecting its evidence. Distinct from human vouching.',
    inputSchema: { type: 'object', required: ['id', 'review'], properties: {
      id: { type: 'string', description: 'Delegation id (del_...).' },
      review: { type: 'string', enum: ['accepted', 'rejected'] },
      note: { type: 'string', description: 'Brief evidence or reason for your review decision.' },
    } },
  },
  {
    name: 'goal_get',
    annotations: RO_ANNOTATIONS,
    description: 'Inspect the active Chattering Universal Goal / Autoresearch loop for this conversation (objective, current Champion, metric target, budgets, and latest Cross-Pollination Digest of peer harness findings).',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'goal_progress',
    annotations: RO_ANNOTATIONS,
    description: 'Report your current hypothesis, progress, next steps, and distilled key insight to Chattering\'s Goal Ledger so the user sees live progress and peer harnesses can cross-pollinate from your findings next round.',
    inputSchema: { type: 'object', properties: {
      hypothesis: { type: 'string', description: 'Short hypothesis or architectural approach you are testing.' },
      key_insight: { type: 'string', description: 'Concise takeaway (what worked, what failed, or an idea other harnesses should steal).' },
      current_work: { type: 'string', description: 'What you are doing right now.' },
      next_work: { type: 'string', description: 'Next concrete verification or optimization step.' },
      percent_complete: { type: 'integer', minimum: 0, maximum: 100 },
      snooze_minutes: { type: 'integer', minimum: 0, maximum: 60 },
    } },
  },
  {
    name: 'goal_complete',
    annotations: RO_ANNOTATIONS,
    description: 'Signal to Chattering\'s Goal Manager that you verified the objective as complete ("complete") or hit an unrecoverable blocker ("blocked"). Provide concrete evidence (command outputs, metric values, file paths).',
    inputSchema: { type: 'object', required: ['status', 'summary'], properties: {
      status: { type: 'string', enum: ['complete', 'blocked'] },
      summary: { type: 'string', description: 'Summary of outcome and key insight.' },
      evidence: { type: 'string', description: 'Concrete verification evidence (test/benchmark output, metric value, commit/files).' },
    } },
  },
  {
    name: 'cg_submit_artifact',
    annotations: RO_ANNOTATIONS,
    description: 'Submit a structured JSON artifact for a Chattering Compute Graph node (e.g. "vision_proposal", "vision_plan", "task_result", "verification_report", "delivery_brief"). Validates the payload against its JSON Schema in-turn so any field errors can be fixed immediately.',
    inputSchema: { type: 'object', required: ['name', 'payload'], properties: {
      name: { type: 'string', description: 'Artifact name (e.g. "vision_proposal", "vision_plan", "task_result", "verification_report", "delivery_brief").' },
      payload: { description: 'Structured JSON object (or JSON string) matching the required artifact schema.' },
      run_id: { type: 'string', description: 'Optional Compute Graph run id (defaults to CHATTERING_CG_RUN_ID).' },
      node_id: { type: 'string', description: 'Optional Compute Graph node id (defaults to CHATTERING_CG_NODE_ID).' },
    } },
  },
];

const ink = require('../../ink-tools.js');
const inkAccess = process.env.CHATTERING_ACCESS_MODE;
const inkTools = process.env.CHATTERING_CONV_ID && inkAccess ? ink.available(inkAccess) : [];
const delegationEnabled = () => process.env.CHATTERING_DELEGATION === '1' || Boolean(process.env.CHATTERING_CONV_ID);
const activeTools = () => delegationEnabled() ? [...TOOLS, ...DELEGATION_TOOLS, ...inkTools] : TOOLS;

// What the agent should know of these tools beyond their descriptions
// (MCP's own instructions; Antigravity reads them from a file it keeps).
const BASE_INSTRUCTIONS = 'Chattering is the app where the user reads this conversation and its agents (on a laptop, phone or e-ink tablet). '
  + 'To show the user something you made (a page, an app, slides, a document, a PDF, an image), write the files, then call artifact with their path: '
  + 'it opens them in the panel beside the conversation, and keeps a version each time. A file only linked or left in a scratch or artifacts folder is not shown there. '
  + 'A small visual that belongs in your answer (a chart, a diagram, a tiny interactive) goes inline with show. '
  + 'Before asking the user what was decided or tried before, search their past conversations and project memory with records_search, then read one with records_show.';
const DELEGATION_INSTRUCTIONS = ' You can also delegate subagent tasks to ANY available AI harness (Antigravity, Claude Code, Codex, Pi, Muse) via delegate_agents, delegate, delegate_wait, delegate_status, delegate_send, delegate_read, delegate_control, and delegate_review — every delegated run is a live, inspectable conversation in the user\'s delegation graph. When participating in a Chattering Goal or Autoresearch loop, use goal_get, goal_progress, and goal_complete to share hypotheses, key insights, and verified outcomes with the user and peer harnesses.';
const instructions = () => delegationEnabled() ? (BASE_INSTRUCTIONS + DELEGATION_INSTRUCTIONS + (inkAccess === 'full' && inkTools.length ? ' ' + ink.note : '')) : BASE_INSTRUCTIONS;

function authHeaders(json = false) {
  const h = {};
  if (json) h['Content-Type'] = 'application/json';
  const tok = token();
  if (tok) h.Authorization = 'Bearer ' + tok;
  return h;
}

function parentContextOf(meta, session) {
  const nativeId = String((meta && meta['antigravity.google/conversation_id']) || '').trim();
  return {
    parentConversationId: process.env.CHATTERING_CONV_ID || undefined,
    parentNodeId: process.env.CHATTERING_NODE_ID || undefined,
    parentAgentId: process.env.CHATTERING_AGENT_ID || undefined,
    parentAccessMode: process.env.CHATTERING_ACCESS_MODE || undefined,
    session: session || undefined,
    nativeSessionId: nativeId || undefined,
  };
}

async function apiJson(method, urlPath, body = null) {
  const opts = { method, headers: authHeaders(body != null) };
  if (body != null) opts.body = JSON.stringify(body);
  const res = await fetch(`http://127.0.0.1:${port()}${urlPath}`, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || data.text || 'HTTP ' + res.status);
  return data;
}

function formatAgoBrief(isoTs) {
  if (!isoTs) return '';
  const ms = Date.parse(isoTs);
  if (!Number.isFinite(ms)) return '';
  const sec = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (sec < 60) return `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ${sec % 60}s ago`;
  return `${Math.floor(min / 60)}h ago`;
}

function formatDelegationBrief(d) {
  if (!d) return '';
  const st = d.stats || {};
  const lines = [
    `Delegation ${d.id}: "${d.title}"${d.role ? ` [${d.role}]` : ''}`,
    `  Harness: ${d.agentId}${d.modelLabel && d.modelLabel !== d.agentId ? ` (${d.modelLabel})` : ''} · account:${d.accountId || 'default'} · effort:${d.effort} · access:${d.accessMode}`,
    `  Status: ${d.status} · review:${d.review}${d.paused ? ' · PAUSED' : ''} · depth:${d.depth} · conv:v2:${d.childConversationId}`,
  ];
  const workParts = [];
  if (st.toolCount || st.filesTouchedCount) {
    workParts.push(`${st.toolCount || 0} tools · ${st.filesTouchedCount || 0} files touched${st.filesTouched && st.filesTouched.length ? ' (' + st.filesTouched.slice(0, 8).join(', ') + ')' : ''}`);
  }
  if (st.outputChars) {
    workParts.push(`output: ${Number(st.outputChars).toLocaleString('en-US')} chars${st.thinkingChars ? ` (thinking: ${Number(st.thinkingChars).toLocaleString('en-US')} chars)` : ''}`);
  }
  if (d.status === 'running' && st.lastActivityAt) {
    const ago = formatAgoBrief(st.lastActivityAt);
    if (ago) workParts.push(`last activity: ${ago}`);
  }
  if (st.activeTool && st.activeTool.name) {
    workParts.push(`active tool: ${st.activeTool.name}${st.activeTool.summary ? ` (${st.activeTool.summary})` : ''}`);
  }
  if (workParts.length) lines.push(`  Work: ${workParts.join(' · ')}`);
  if (st.pendingApprovalCount) {
    lines.push(`  Waiting for user approval (${st.pendingApprovalCount}): ` + (st.pendingApprovals || []).map(a => a.subject).join('; '));
  }
  if (d.errorText) lines.push(`  Error: ${d.errorText}`);
  if (d.status === 'running' && st.outputChars > 600 && st.latestTail) {
    lines.push(`  Latest output (tail of ${Number(st.outputChars).toLocaleString('en-US')} chars):\n${st.latestTail}`);
  } else if (d.resultSummary) {
    lines.push(`  Result:\n${d.resultSummary}`);
    if (st.outputChars && st.outputChars > d.resultSummary.length) {
      lines.push(`  [Summary truncated at ${d.resultSummary.length.toLocaleString('en-US')} of ${Number(st.outputChars).toLocaleString('en-US')} chars — call delegate_read(id="${d.id}", tail=1, include_tools=false) to read in full]`);
    }
  }
  return lines.join('\n');
}

function formatAgentsList(agents) {
  if (!agents.length) return 'No AI harnesses discovered.';
  return agents.map(a => {
    const status = a.available ? 'available' : `unavailable (${a.unavailableReason || 'not installed'})`;
    const caps = a.capabilities ? `look:${a.capabilities.look} ask:${a.capabilities.ask} full:${a.capabilities.full}` : '';
    const quota = a.quota && a.quota.label ? ` · quota: ${a.quota.label}` : '';
    const total = Number(a.totalModels || (a.models ? a.models.length : 0));
    const providers = Array.isArray(a.providers) ? a.providers : [];
    const lines = [
      `- ${a.agentId}${a.account && a.account !== 'default' ? ` (account:${a.account})` : ''} [${status}] ${caps}${quota}`.trimEnd(),
    ];
    if (a.defaultModelId) lines.push(`    default: ${a.defaultModelId}`);
    if (a.filtered) {
      const models = (a.models || []).map(m => m.id).join(', ');
      lines.push(`    matching models (${(a.models || []).length}/${total}): ${models || '(none)'}`);
    } else if (providers.length > 1) {
      lines.push(`    providers (${total} models across ${providers.length} providers; pass provider/filter to list all):`);
      for (const p of providers) {
        const more = p.count > p.sample.length ? ` (+${p.count - p.sample.length} more)` : '';
        lines.push(`      - ${p.provider} (${p.count}): ${p.sample.join(', ')}${more}`);
      }
    } else if (a.models && a.models.length) {
      const shown = a.models.slice(0, 12).map(m => m.id).join(', ');
      const rest = Math.max(0, total - Math.min(12, a.models.length));
      lines.push(`    models: ${shown}${rest > 0 ? ` (+${rest} more)` : ''}`);
    }
    return lines.join('\n');
  }).join('\n');
}

async function handleDelegationTool(name, args, meta, session) {
  const ctx = parentContextOf(meta, session);
  if (name === 'delegate_agents') {
    const qs = new URLSearchParams();
    if (process.cwd()) qs.set('cwd', process.cwd());
    if (args.refresh) qs.set('refresh', '1');
    if (args.provider) qs.set('provider', String(args.provider));
    if (args.filter) qs.set('filter', String(args.filter));
    const data = await apiJson('GET', `/api/v2/delegations/agents?${qs}`);
    const agents = Array.isArray(data.agents) ? data.agents : [];
    const favorites = Array.isArray(data.favorites) ? data.favorites : [];
    const remoteNodes = Array.isArray(data.remoteNodes) ? data.remoteNodes : [];
    const favBlock = favorites.length
      ? 'Favorite delegation models (use favorite=N or top_n=N in delegate):\n'
        + favorites.map(f => {
          const acct = f.account && f.account !== 'default' ? `:${f.account}` : '';
          const lbl = f.label ? ` — ${f.label}` : '';
          return `  #${f.rank}: ${f.agent}${acct} · ${f.model} (effort: ${f.effort || 'normal'})${lbl}`;
        }).join('\n') + '\n\n'
      : 'Favorite delegation models: (none configured yet — user can set them in Settings → Delegation favorites)\n\n';
    const remoteBlock = remoteNodes.length
      ? '\n\nAuthorized remote compute nodes (pass execution_target={ kind: "remote-node", nodeId, cwd? } or node_id in delegate):\n'
        + remoteNodes.map(n => {
          const gpus = n.hardware && Array.isArray(n.hardware.gpus) && n.hardware.gpus.length
            ? ` · GPUs: ${n.hardware.gpus.map(g => g.name + (g.vramMB ? ` (${Math.round(g.vramMB / 1024)}GB)` : '')).join(', ')}`
            : '';
          const tags = Array.isArray(n.tags) && n.tags.length ? ` · tags: ${n.tags.join(',')}` : '';
          return `  - ${n.id} (${n.name}) [${n.status} · ${n.scope}/${n.mode}]${gpus}${tags}`;
        }).join('\n')
      : '';
    return favBlock + formatAgentsList(agents) + remoteBlock;
  }
  if (name === 'delegate') {
    const wait = Boolean(args.wait);
    const data = await apiJson('POST', '/api/v2/delegations', {
      ...ctx,
      title: args.title,
      role: args.role || '',
      prompt: args.prompt,
      ...(args.favorite != null ? { favorite: args.favorite } : {}),
      ...(args.top_n != null ? { top_n: args.top_n } : {}),
      ...(args.notify != null ? { notify: args.notify } : {}),
      agent: args.agent || '',
      account: args.account || '',
      model: args.model || null,
      effort: args.effort || 'normal',
      access_mode: args.access_mode || '',
      cwd: args.cwd || undefined,
      ...(args.execution_target ? { executionTarget: args.execution_target } : {}),
      ...(args.node_id ? { nodeId: String(args.node_id) } : {}),
      ...(args.project_memory !== undefined ? { project_memory: args.project_memory } : {}),
      wait,
      timeoutSec: wait ? clampMcpWaitSec(args.timeout_sec) : undefined,
    });
    if (Array.isArray(data.delegations) && data.delegations.length > 1) {
      const notifyNote = data.notifyParent === 'none'
        ? 'silent (notify=none)'
        : (data.notifyParent === 'each' ? 'you will be woken up automatically as each finishes' : 'you will be woken up automatically once all finish');
      return `Launched ${data.delegations.length} parallel favorite delegations (${notifyNote}):\n\n`
        + data.delegations.map(formatDelegationBrief).join('\n\n');
    }
    const notifyNote = (args.notify === 'none')
      ? 'call delegate_status to monitor'
      : 'you will be woken up automatically when it finishes — no need to wait';
    const header = data.waited
      ? (data.timedOut ? 'Delegated subagent is still running (wait checkpoint reached — call delegate_wait to continue waiting):' : 'Delegated subagent finished:')
      : `Delegated subagent launched in background (${notifyNote}):`;
    return header + '\n' + formatDelegationBrief(data.delegation);
  }
  if (name === 'delegate_status') {
    if (args.id) {
      const data = await apiJson('GET', `/api/v2/delegations/${encodeURIComponent(String(args.id))}`);
      return formatDelegationBrief(data.delegation) + (data.text ? '\n\n' + data.text : '');
    }
    const qs = new URLSearchParams();
    if (ctx.parentConversationId) qs.set('conversationId', ctx.parentConversationId);
    if (ctx.session) qs.set('session', ctx.session);
    if (ctx.nativeSessionId) qs.set('nativeSessionId', ctx.nativeSessionId);
    const data = await apiJson('GET', `/api/v2/delegations?${qs}`);
    return data.text || 'No delegations found.';
  }
  if (name === 'delegate_wait') {
    const data = await apiJson('POST', '/api/v2/delegations/wait', {
      ...ctx,
      ids: Array.isArray(args.ids) ? args.ids : [],
      mode: args.mode || 'all',
      timeoutSec: clampMcpWaitSec(args.timeout_sec),
    });
    const list = Array.isArray(data.delegations) ? data.delegations : [];
    if (!list.length) return 'No matching delegations to wait for.';
    const head = data.timedOut
      ? 'Still running (wait checkpoint reached — call delegate_wait again to continue waiting):'
      : 'Wait complete:';
    return head + '\n\n' + list.map(formatDelegationBrief).join('\n\n');
  }
  if (name === 'delegate_send') {
    const wait = Boolean(args.wait);
    const data = await apiJson('POST', `/api/v2/delegations/${encodeURIComponent(String(args.id))}/send`, {
      message: args.message,
      agent: args.agent || '',
      account: args.account || '',
      model: args.model || null,
      effort: args.effort || '',
      wait,
      timeoutSec: wait ? clampMcpWaitSec(args.timeout_sec) : undefined,
    });
    const head = data.waited
      ? (data.timedOut ? 'Follow-up sent (still running; wait checkpoint reached — call delegate_wait to continue waiting):' : 'Follow-up completed:')
      : 'Follow-up sent to delegated subagent:';
    return head + '\n' + formatDelegationBrief(data.delegation);
  }
  if (name === 'delegate_read') {
    const qs = new URLSearchParams();
    if (args.include_tools === false) qs.set('includeTools', '0');
    if (args.tail != null) qs.set('tail', String(args.tail));
    if (args.offset != null) qs.set('offset', String(args.offset));
    if (args.max_chars != null) qs.set('maxChars', String(args.max_chars));
    const data = await apiJson('GET', `/api/v2/delegations/${encodeURIComponent(String(args.id))}/transcript?${qs}`);
    return data.text || JSON.stringify(data, null, 2);
  }
  if (name === 'delegate_control') {
    const data = await apiJson('POST', `/api/v2/delegations/${encodeURIComponent(String(args.id))}/control`, {
      action: args.action,
    });
    return `Action "${args.action}" applied (${(data.affected || []).length} delegation(s) affected).\n` + formatDelegationBrief(data.delegation);
  }
  if (name === 'delegate_review') {
    const data = await apiJson('POST', `/api/v2/delegations/${encodeURIComponent(String(args.id))}/review`, {
      review: args.review,
      note: args.note || '',
    });
    return `Review recorded: ${args.review}.\n` + formatDelegationBrief(data.delegation);
  }
  if (name === 'goal_get') {
    const qs = new URLSearchParams();
    if (ctx.parentConversationId) qs.set('conversationId', ctx.parentConversationId);
    if (ctx.session) qs.set('session', ctx.session);
    if (ctx.nativeSessionId) qs.set('nativeSessionId', ctx.nativeSessionId);
    const data = await apiJson('GET', `/api/v2/goals/context?${qs}`);
    return data.text || 'No active Chattering goal.';
  }
  if (name === 'goal_progress') {
    const data = await apiJson('POST', '/api/v2/goals/progress', {
      conversationId: ctx.parentConversationId,
      session: ctx.session,
      nativeSessionId: ctx.nativeSessionId,
      hypothesis: args.hypothesis || '',
      key_insight: args.key_insight || args.keyInsight || '',
      current_work: args.current_work || args.currentWork || '',
      next_work: args.next_work || args.nextWork || '',
      percent_complete: args.percent_complete ?? args.percentComplete ?? null,
      snooze_minutes: args.snooze_minutes ?? args.snoozeMinutes ?? null,
    });
    const g = data.goal;
    return g
      ? `Goal progress recorded (Round ${g.currentRound}/${g.maxRounds} · ${g.percentComplete}%${g.bestMetric != null ? ` · best=${g.bestMetric}` : ''}).`
      : 'Goal progress recorded.';
  }
  if (name === 'goal_complete') {
    const data = await apiJson('POST', '/api/v2/goals/complete', {
      conversationId: ctx.parentConversationId,
      session: ctx.session,
      nativeSessionId: ctx.nativeSessionId,
      status: args.status || 'complete',
      summary: args.summary || '',
      evidence: args.evidence || '',
    });
    return `Goal outcome recorded: ${data.recorded || args.status || 'complete'}. Chattering will run any configured verifier/judge and update the Goal Ledger.`;
  }
  if (name === 'cg_submit_artifact') {
    const check = cgArtifacts
      ? cgArtifacts.validateArtifactSubmission({ name: args.name, payload: args.payload })
      : { ok: true, name: String(args.name || ''), payload: args.payload, digest: null };
    if (!check.ok) {
      throw new Error(check.message);
    }
    const runId = String(args.run_id || args.runId || process.env.CHATTERING_CG_RUN_ID || '').trim();
    const nodeId = String(args.node_id || args.nodeId || process.env.CHATTERING_CG_NODE_ID || '').trim();
    if (runId && (process.env.CHATTERING_PORT || process.env.CHATTERING_TOKEN || process.env.CHATTERING_TOKEN_FILE)) {
      try {
        const data = await apiJson('POST', `/api/v2/graphs/runs/${encodeURIComponent(runId)}/artifacts`, {
          runId,
          nodeId,
          name: check.name,
          payload: check.payload,
          digest: check.digest,
          conversationId: ctx.parentConversationId,
          session: ctx.session,
        });
        return `Artifact "${check.name}" validated and recorded (${(data && data.digest) || check.digest || 'ok'}).`;
      } catch (e) {
        // When tested standalone or before server route mounts, schema errors still fail hard
        if (e && /400|422|schema|invalid/i.test(String(e.message || ''))) throw e;
      }
    }
    return `Artifact "${check.name}" validated (${check.digest || 'ok'}).`;
  }
  return null;
}

// The conversation a call belongs to: the one this server was started for,
// else the one the call names (Antigravity), as the file Chattering reads.
function sessionOf(meta) {
  if (process.env.CHATTERING_SESSION) return process.env.CHATTERING_SESSION;
  const id = String((meta && meta['antigravity.google/conversation_id']) || '');
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) return '';
  const home = os.homedir();
  const acct = String(process.env.CHATTERING_ACCOUNT_ID || '').trim();
  const candidates = [];
  if (acct && acct !== 'default') {
    candidates.push(path.join(home, '.gemini-accounts', acct, 'conversations', id + '.db'));
  }
  candidates.push(path.join(home, '.gemini', 'antigravity-cli', 'conversations', id + '.db'));
  // A person's folder is a link into the people folder (design/108):
  // the conversation where the server finds it.
  for (const file of candidates) {
    if (fs.existsSync(file)) {
      try { return fs.realpathSync(file); } catch { return file; }
    }
  }
  // Check any alternate ~/.gemini-accounts/<name>/conversations/<id>.db as fallback.
  try {
    const acctRoot = path.join(home, '.gemini-accounts');
    for (const d of fs.readdirSync(acctRoot, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      const alt = path.join(acctRoot, d.name, 'conversations', id + '.db');
      if (fs.existsSync(alt)) {
        try { return fs.realpathSync(alt); } catch { return alt; }
      }
    }
  } catch {}
  try { return fs.realpathSync(candidates[0]); } catch { return candidates[0]; }
}

async function records(op, args, session) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(args || {})) if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
  if (op === 'search') { qs.set('dir', process.cwd()); qs.set('excludePath', session || ''); }
  const headers = token() ? { Authorization: 'Bearer ' + token() } : {};
  const res = await fetch(`http://127.0.0.1:${port()}/api/records/${op}?${qs}`, { headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.text || data.error || 'HTTP ' + res.status);
  return data.text || JSON.stringify(data);
}

async function artifact(args, session) {
  const p = String(args.path || '');
  if (!p) throw new Error('Name the file or folder to show (path).');
  const abs = path.resolve(process.cwd(), p.replace(/^~(?=\/|$)/, process.env.HOME || ''));
  if (!fs.existsSync(abs)) throw new Error('Nothing at ' + abs + '. Write the files first, then call artifact.');
  const headers = { 'Content-Type': 'application/json' };
  if (token()) headers.Authorization = 'Bearer ' + token();
  let data = null;
  try {
    const res = await fetch(`http://127.0.0.1:${port()}/api/artifacts/declare`, { method: 'POST', headers,
      body: JSON.stringify({ session: session || '', path: abs, title: args.title || '', type: args.type || 'auto' }) });
    data = await res.json().catch(() => ({}));
    // A conversation Chattering has not indexed yet still shows the
    // artifact: it is read from this call in the conversation's file.
    if (!res.ok && res.status !== 404) throw new Error(data.error || 'HTTP ' + res.status);
  } catch (e) {
    if (e.cause) data = { note: 'Chattering is not answering (' + (e.cause.code || e.message) + '); it shows the artifact once it reads this conversation.' };
    else throw e;
  }
  const lines = [`Opened ${args.title ? `"${args.title}" ` : ''}${abs} in Chattering's artifact panel, beside the conversation.`];
  if (data && data.urls && data.urls.length) lines.push('Preview addresses (live files, for testing): ' + data.urls.join('  '));
  if (data && data.note) lines.push(data.note);
  return lines.join('\n');
}
function show(args) {
  const html = String(args.html || '');
  if (!html.trim()) throw new Error('The widget has no HTML.');
  const size = Buffer.byteLength(html, 'utf8');
  if (size > WIDGET_MAX) throw new Error(`The widget is ${Math.round(size / 1024)} KB; the limit is 256 KB. Write files and use artifact for something this large.`);
  return `Shown inline in the conversation${args.title ? ': ' + args.title : ''} (${Math.round(size / 1024)} KB).`;
}

async function handleSignalsSystemsTool(name, args = {}) {
  if (name === 'signals_recent') {
    const qs = new URLSearchParams();
    for (const k of ['source', 'project', 'kind', 'q', 'limit']) {
      if (args[k] !== undefined && args[k] !== null && args[k] !== '') qs.set(k, String(args[k]));
    }
    const d = await apiJson('GET', '/api/signals' + (qs.toString() ? '?' + qs.toString() : ''));
    const items = d.items || [];
    if (!items.length) return 'No matching signals.';
    return items.map(s => {
      const cls = s.classification && s.classification.kind && s.classification.kind !== 'unclassified' ? ` · ${s.classification.kind}` : '';
      const snippet = String(s.body || '').replace(/\s+/g, ' ').slice(0, 220);
      return `- ${s.id} [${s.source}${s.account ? '/' + s.account : ''} · trust:${s.trust}${cls}] ${s.sender ? s.sender + ': ' : ''}${s.title}${s.projects.length ? ' (projects: ' + s.projects.join(', ') + ')' : ''}\n  ${snippet}${s.url ? '\n  ' + s.url : ''}`;
    }).join('\n');
  }
  if (name === 'systems_list') {
    const d = await apiJson('GET', '/api/systems');
    const list = d.systems || [];
    if (!list.length) return 'No autonomous systems configured yet.';
    return list.map(s => `- ${s.slug} [${s.enabled ? 'ON' : 'off'}] ${s.name} — ${s.summary} (folder: ${s.folderPath}${s.lastRun ? ', last: ' + s.lastRun.status : ''})`).join('\n');
  }
  if (name === 'system_create') {
    const drafted = await apiJson('POST', '/api/systems/draft', { prompt: String(args.prompt || '') });
    const saved = await apiJson('POST', '/api/systems/save', { ...(drafted.draft || {}), enabled: Boolean(args.enable) });
    const s = saved.system || drafted.draft;
    return `Saved autonomous system "${s.name}" (${s.slug}, ${s.enabled ? 'ON' : 'paused — review in #systems'}).\nFolder: ${s.folderPath || 'systems/' + s.slug}\nSummary: ${s.summary}`;
  }
  if (name === 'system_notify') {
    const d = await apiJson('POST', '/api/systems/notify', {
      conversationId: process.env.CHATTERING_CONV_ID || null,
      title: String(args.title || 'Chattering System'),
      body: String(args.body || ''),
      urgency: args.urgency === 'high' ? 'high' : 'normal',
    });
    return d && d.ok ? `Notification delivered (${args.title}).` : 'Notification queued.';
  }
  return null;
}

function reply(id, result, error) {
  if (id === undefined || id === null) return;
  process.stdout.write(JSON.stringify(error ? { jsonrpc: '2.0', id, error } : { jsonrpc: '2.0', id, result }) + '\n');
}
async function handle(m) {
  if (m.method === 'initialize') return reply(m.id, { protocolVersion: (m.params && m.params.protocolVersion) || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'chattering', version: '1' }, instructions: instructions() });
  if (m.method === 'tools/list') return reply(m.id, { tools: activeTools() });
  if (m.method === 'tools/call') {
    const { name, arguments: args = {}, _meta: meta } = m.params || {};
    const session = sessionOf(meta);
    try {
      if (inkTools.some(t => t.name === name)) {
        const { content } = await ink.execute(name, args, {
          access: inkAccess, cwd: process.cwd(), post: body => apiJson('POST', '/api/ink/drawing', body),
        });
        return reply(m.id, { content });
      }
      let text = name === 'artifact' ? await artifact(args, session) : name === 'show' ? show(args)
        : name === 'records_search' ? await records('search', args, session) : name === 'records_show' ? await records('show', args, session) : null;
      if (text == null && (name === 'signals_recent' || name === 'systems_list' || name === 'system_create' || name === 'system_notify')) {
        text = await handleSignalsSystemsTool(name, args);
      }
      if (text == null && delegationEnabled() && (String(name || '').startsWith('delegate') || String(name || '').startsWith('goal_') || String(name || '').startsWith('cg_'))) {
        text = await handleDelegationTool(name, args, meta, session);
      }
      if (text == null) return reply(m.id, null, { code: -32602, message: 'unknown tool ' + name });
      return reply(m.id, { content: [{ type: 'text', text }] });
    } catch (e) { return reply(m.id, { content: [{ type: 'text', text: e.message }], isError: true }); }
  }
  if (m.method === 'ping') return reply(m.id, {});
  if (m.id !== undefined && !String(m.method || '').startsWith('notifications/')) reply(m.id, null, { code: -32601, message: 'not supported: ' + m.method });
}
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    let m; try { m = JSON.parse(line); } catch { continue; }
    handle(m).catch(e => reply(m.id, null, { code: -32603, message: e.message }));
  }
});
process.stdin.on('end', () => process.exit(0));
