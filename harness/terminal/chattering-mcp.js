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

const WIDGET_MAX = 256 * 1024;
const port = () => Number(process.env.CHATTERING_PORT || 7433);
const token = () => {
  if (process.env.CHATTERING_TOKEN) return process.env.CHATTERING_TOKEN;
  try { return fs.readFileSync(process.env.CHATTERING_TOKEN_FILE, 'utf8').trim(); } catch { return ''; }
};
const THEME = "Pages get Chattering's theme as the standard MCP Apps CSS variables — use them with a fallback, e.g. "
  + 'background: var(--color-background-primary, #fff); color: var(--color-text-primary, #111); font-family: var(--font-sans, system-ui). '
  + 'The reader may use a dark or a black-and-white e-ink theme: never hard-code a page colour you did not also theme.';

const TOOLS = [
  {
    name: 'artifact',
    description: "Open files you made in Chattering's artifact panel, beside this conversation, where the user is reading it (on their laptop, phone or e-ink tablet): "
      + 'a web page or app (a folder with index.html, or one .html file), a slide deck (a folder with deck.json), a PDF, a Markdown document, an image, SVG or video. '
      + 'The files stay where they are; Chattering keeps a version after each call. Write the files first, then call this once per artifact. ' + THEME,
    inputSchema: { type: 'object', required: ['path'], properties: {
      path: { type: 'string', description: 'The folder or file, relative to the working directory or absolute.' },
      title: { type: 'string', description: 'A short title for the panel and the card in the conversation.' },
      type: { type: 'string', enum: ['auto', 'web', 'slides', 'pdf', 'markdown', 'image', 'svg', 'video'] },
    } },
  },
  {
    name: 'show',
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
    description: 'Search the user\'s past AI conversations, distilled notes, project memory and epics on this computer (ranked passages, each with a conversation id). '
      + 'Use it before asking the user what was decided, tried or why. Records are AI transcripts and AI-written notes: what was said, not verified truth.',
    inputSchema: { type: 'object', required: ['q'], properties: {
      q: { type: 'string', description: 'Words to find; all must match; "quoted phrase" matches exactly. Operators: project: role: type: after: before: path:' },
      project: { type: 'string', description: 'Only this project' },
      since: { type: 'string', description: '30d, 2w, 6m, 1y or a date' },
      limit: { type: 'integer', minimum: 1, maximum: 50 },
    } },
  },
  {
    name: 'records_show',
    description: 'Read one past conversation by its id (from records_search or from a source the user linked). '
      + 'No position: an outline of every user turn. at: the messages around #N. from/to: a range. last: the tail.',
    inputSchema: { type: 'object', required: ['id'], properties: {
      id: { type: 'string', description: 'The conversation id (short id, full key, or session file path)' },
      at: { type: 'integer', minimum: 0 }, context: { type: 'integer', minimum: 0, maximum: 50 },
      from: { type: 'integer', minimum: 0 }, to: { type: 'integer', minimum: 0 }, last: { type: 'integer', minimum: 1, maximum: 500 },
      roles: { type: 'string', enum: ['chat', 'all'] },
    } },
  },
];

const DELEGATION_TOOLS = [
  {
    name: 'delegate_agents',
    description: 'List all available AI harnesses (agy/Antigravity, claude/Claude Code, codex, pi, muse), their accounts, models, and supported access modes (look, ask, full) that you can delegate subagent tasks to.',
    inputSchema: { type: 'object', properties: {
      refresh: { type: 'boolean', description: 'Force fresh CLI model discovery (default false).' },
    } },
  },
  {
    name: 'delegate',
    description: 'Delegate a task to ANY AI harness and model as a full, durable, user-inspectable subagent conversation in Chattering (supports recursive delegation across agy, claude, codex, pi, muse). Returns immediately by default (wait=false) so you can fan out parallel subagents and join with delegate_wait, or pass wait=true to block until finished. Child access_mode can never exceed your own.',
    inputSchema: { type: 'object', required: ['title', 'prompt'], properties: {
      title: { type: 'string', description: 'Short task title shown in the delegation graph and transcript.' },
      role: { type: 'string', description: 'Short role label (e.g. "Code Reviewer", "Rust Implementer", "Researcher").' },
      prompt: { type: 'string', description: 'Clear, actionable task brief with exact goals, file paths, and verification criteria.' },
      agent: { type: 'string', description: 'Target harness: agy, claude, codex, pi, or muse (call delegate_agents to see available harnesses/models; omit to inherit).' },
      account: { type: 'string', description: 'Optional account name on that harness (default "default").' },
      model: { type: 'string', description: 'Optional model id or label on the target harness.' },
      effort: { type: 'string', enum: ['quick', 'normal', 'deep', 'max'], description: 'Reasoning effort level (default "normal").' },
      access_mode: { type: 'string', enum: ['look', 'ask', 'full'], description: 'Workspace access: look (read-only sandbox), ask (clickable approvals in Chattering), full. Cannot exceed parent access_mode.' },
      cwd: { type: 'string', description: 'Optional working directory (defaults to parent conversation cwd).' },
      wait: { type: 'boolean', description: 'If true, wait for this subagent turn to complete before returning (default false).' },
      timeout_sec: { type: 'integer', minimum: 5, maximum: 1800, description: 'Max seconds to wait when wait=true (default 600).' },
    } },
  },
  {
    name: 'delegate_status',
    description: 'Inspect the live status and entire delegation graph (all harnesses, depths, step counts, files touched, pending user approvals, review state, and latest outputs). Pass id to focus on one delegation.',
    inputSchema: { type: 'object', properties: {
      id: { type: 'string', description: 'Optional delegation id (del_...) to inspect one node and its direct children.' },
    } },
  },
  {
    name: 'delegate_wait',
    description: 'Wait (event-driven, zero polling) for one or more delegated subagents to finish. Returns their statuses, summaries, files touched, and errors.',
    inputSchema: { type: 'object', properties: {
      ids: { type: 'array', items: { type: 'string' }, description: 'Delegation ids to wait for (omit to wait for all active direct children).' },
      mode: { type: 'string', enum: ['all', 'any'], description: '"all" waits until every listed delegation finishes; "any" returns as soon as one finishes (default "all").' },
      timeout_sec: { type: 'integer', minimum: 1, maximum: 1800, description: 'Max seconds to wait (default 600).' },
    } },
  },
  {
    name: 'delegate_send',
    description: 'Send a follow-up message to an existing delegated subagent conversation (continuing its native session and history).',
    inputSchema: { type: 'object', required: ['id', 'message'], properties: {
      id: { type: 'string', description: 'Delegation id (del_...).' },
      message: { type: 'string', description: 'Follow-up instruction or question for the subagent.' },
      agent: { type: 'string', description: 'Optional harness override (can even hand off the child conversation to a different harness!).' },
      model: { type: 'string', description: 'Optional model override.' },
      effort: { type: 'string', enum: ['quick', 'normal', 'deep', 'max'] },
      wait: { type: 'boolean', description: 'If true, block until this follow-up turn finishes (default false).' },
      timeout_sec: { type: 'integer', minimum: 5, maximum: 1800 },
    } },
  },
  {
    name: 'delegate_read',
    description: 'Read a delegated subagent conversation in detail — turns, tool calls, diffs, outputs, pending approvals, and nested subagents.',
    inputSchema: { type: 'object', required: ['id'], properties: {
      id: { type: 'string', description: 'Delegation id (del_...).' },
      include_tools: { type: 'boolean', description: 'Include tool calls, diffs, and outputs (default true).' },
      tail: { type: 'integer', minimum: 1, maximum: 200, description: 'Number of most recent turns to return (default 20).' },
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
];

const delegationEnabled = () => process.env.CHATTERING_DELEGATION === '1' || Boolean(process.env.CHATTERING_CONV_ID);
const activeTools = () => delegationEnabled() ? [...TOOLS, ...DELEGATION_TOOLS] : TOOLS;

// What the agent should know of these tools beyond their descriptions
// (MCP's own instructions; Antigravity reads them from a file it keeps).
const BASE_INSTRUCTIONS = 'Chattering is the app where the user reads this conversation and its agents (on a laptop, phone or e-ink tablet). '
  + 'To show the user something you made (a page, an app, slides, a document, a PDF, an image), write the files, then call artifact with their path: '
  + 'it opens them in the panel beside the conversation, and keeps a version each time. A file only linked or left in a scratch or artifacts folder is not shown there. '
  + 'A small visual that belongs in your answer (a chart, a diagram, a tiny interactive) goes inline with show. '
  + 'Before asking the user what was decided or tried before, search their past conversations and project memory with records_search, then read one with records_show.';
const DELEGATION_INSTRUCTIONS = ' You can also delegate subagent tasks to ANY available AI harness (Antigravity, Claude Code, Codex, Pi, Muse) via delegate_agents, delegate, delegate_wait, delegate_status, delegate_send, delegate_read, delegate_control, and delegate_review — every delegated run is a live, inspectable conversation in the user\'s delegation graph.';
const instructions = () => delegationEnabled() ? (BASE_INSTRUCTIONS + DELEGATION_INSTRUCTIONS) : BASE_INSTRUCTIONS;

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

function formatDelegationBrief(d) {
  if (!d) return '';
  const st = d.stats || {};
  const lines = [
    `Delegation ${d.id}: "${d.title}"${d.role ? ` [${d.role}]` : ''}`,
    `  Harness: ${d.agentId}${d.modelLabel && d.modelLabel !== d.agentId ? ` (${d.modelLabel})` : ''} · account:${d.accountId || 'default'} · effort:${d.effort} · access:${d.accessMode}`,
    `  Status: ${d.status} · review:${d.review}${d.paused ? ' · PAUSED' : ''} · depth:${d.depth} · conv:v2:${d.childConversationId}`,
  ];
  if (st.toolCount || st.filesTouchedCount) {
    lines.push(`  Work: ${st.toolCount || 0} tools · ${st.filesTouchedCount || 0} files touched${st.filesTouched && st.filesTouched.length ? ' (' + st.filesTouched.slice(0, 8).join(', ') + ')' : ''}`);
  }
  if (st.pendingApprovalCount) {
    lines.push(`  Waiting for user approval (${st.pendingApprovalCount}): ` + (st.pendingApprovals || []).map(a => a.subject).join('; '));
  }
  if (d.errorText) lines.push(`  Error: ${d.errorText}`);
  if (d.resultSummary) lines.push(`  Result:\n${d.resultSummary}`);
  return lines.join('\n');
}

async function handleDelegationTool(name, args, meta, session) {
  const ctx = parentContextOf(meta, session);
  if (name === 'delegate_agents') {
    const qs = new URLSearchParams();
    if (process.cwd()) qs.set('cwd', process.cwd());
    if (args.refresh) qs.set('refresh', '1');
    const data = await apiJson('GET', `/api/v2/delegations/agents?${qs}`);
    const agents = Array.isArray(data.agents) ? data.agents : [];
    if (!agents.length) return 'No AI harnesses discovered.';
    return agents.map(a => {
      const status = a.available ? 'available' : `unavailable (${a.unavailableReason || 'not installed'})`;
      const caps = a.capabilities ? `look:${a.capabilities.look} ask:${a.capabilities.ask} full:${a.capabilities.full}` : '';
      const models = (a.models || []).slice(0, 12).map(m => m.id).join(', ');
      return `- ${a.agentId}${a.account && a.account !== 'default' ? ` (account:${a.account})` : ''} [${status}] ${caps}`
        + (a.defaultModelId ? `\n    default: ${a.defaultModelId}` : '')
        + (models ? `\n    models: ${models}${a.models.length > 12 ? ` (+${a.models.length - 12} more)` : ''}` : '');
    }).join('\n');
  }
  if (name === 'delegate') {
    const data = await apiJson('POST', '/api/v2/delegations', {
      ...ctx,
      title: args.title,
      role: args.role || '',
      prompt: args.prompt,
      agent: args.agent || '',
      account: args.account || 'default',
      model: args.model || null,
      effort: args.effort || 'normal',
      access_mode: args.access_mode || '',
      cwd: args.cwd || undefined,
      wait: Boolean(args.wait),
      timeoutSec: args.timeout_sec,
    });
    const header = data.waited
      ? (data.timedOut ? 'Delegated subagent is still running (wait timed out):' : 'Delegated subagent finished:')
      : 'Delegated subagent launched in background (call delegate_wait or delegate_status to monitor):';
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
      timeoutSec: args.timeout_sec,
    });
    const list = Array.isArray(data.delegations) ? data.delegations : [];
    if (!list.length) return 'No matching delegations to wait for.';
    const head = data.timedOut ? 'Wait timed out (some delegations may still be running):' : 'Wait complete:';
    return head + '\n\n' + list.map(formatDelegationBrief).join('\n\n');
  }
  if (name === 'delegate_send') {
    const data = await apiJson('POST', `/api/v2/delegations/${encodeURIComponent(String(args.id))}/send`, {
      message: args.message,
      agent: args.agent || '',
      model: args.model || null,
      effort: args.effort || '',
      wait: Boolean(args.wait),
      timeoutSec: args.timeout_sec,
    });
    const head = data.waited
      ? (data.timedOut ? 'Follow-up sent (still running; wait timed out):' : 'Follow-up completed:')
      : 'Follow-up sent to delegated subagent:';
    return head + '\n' + formatDelegationBrief(data.delegation);
  }
  if (name === 'delegate_read') {
    const qs = new URLSearchParams();
    if (args.include_tools === false) qs.set('includeTools', '0');
    if (args.tail != null) qs.set('tail', String(args.tail));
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
  return null;
}

// The conversation a call belongs to: the one this server was started for,
// else the one the call names (Antigravity), as the file Chattering reads.
function sessionOf(meta) {
  if (process.env.CHATTERING_SESSION) return process.env.CHATTERING_SESSION;
  const id = String((meta && meta['antigravity.google/conversation_id']) || '');
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) return '';
  const file = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'conversations', id + '.db');
  // A person's folder is a link into the people folder (design/108):
  // the conversation where the server finds it.
  try { return fs.realpathSync(file); } catch { return file; }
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
      let text = name === 'artifact' ? await artifact(args, session) : name === 'show' ? show(args)
        : name === 'records_search' ? await records('search', args, session) : name === 'records_show' ? await records('show', args, session) : null;
      if (text == null && delegationEnabled() && String(name || '').startsWith('delegate')) {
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
