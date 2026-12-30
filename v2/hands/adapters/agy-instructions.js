'use strict';
// What Chattering gives Antigravity's own program, and how (design/87,
// "Attached context for Antigravity", "Chattering's tools in Antigravity"):
// a note on where it runs and what Chattering does with what it writes
// (once), the context a person attached to a conversation in Chattering
// (its project's purpose, instructions, notes, files, other conversations;
// once), and each prompt-mode switch.
//
// Antigravity has no option for a system prompt and reads no file of
// Chattering's. Its documented way in is a hook: Antigravity runs
// harness/agy-mode-hook.js before each model call, and what the hook
// answers as a system message is kept in the conversation's trajectory,
// across turns and restarts (its hook contract; verified 2026-11-20 with
// agy 1.3.4: given once, still read after `--conversation` resumed it).
// Its hooks fire only once the first message exists (a new conversation
// has no id before), so the context comes right after that message,
// before the first answer.
//
// The file Chattering keeps per conversation (CHATTERING_MODE_FILE):
//   { v: 2, steps: [{ slot: 'chattering' | 'context' | 'mode', id, text }] }
// (v1, until 2026-11-20: { id, text }, a mode only.) Beside it,
// <file>.sent records what was handed over, per slot: { chattering,
// context, mode } (v1: the mode's id alone). A step goes in when its
// slot's id differs from the one handed over, once. The note comes first,
// then the context, then the mode: the mode says how to work from now on,
// closest to the answer.
//
// Also the entries Chattering keeps in Antigravity's own settings (its
// hooks, its MCP server; person-ops.js 'agy.settings' writes them, as the
// account whose Antigravity it is).
//
// Pure functions: the hook, the server and person-ops share them; no file
// is read or written here.

const crypto = require('node:crypto');

const SLOTS = ['chattering', 'context', 'mode'];
const MARK = 'chattering-context';
const MARK_RE = /<!-- chattering-context (\{[^\n]*?\}) -->\n?/;

const isStep = s => s && SLOTS.includes(s.slot) && typeof s.id === 'string' && s.id && typeof s.text === 'string' && s.text;

// The steps a file holds, in SLOTS order (one per slot).
function stepsOf(file) {
  if (!file || typeof file !== 'object') return [];
  if (file.v === 2 && Array.isArray(file.steps)) return SLOTS.map(slot => file.steps.find(s => s && s.slot === slot)).filter(isStep);
  const v1 = { slot: 'mode', id: file.id, text: file.text };
  return isStep(v1) ? [v1] : [];
}
// What was handed over, per slot, from <file>.sent as written.
function sentOf(raw) {
  const t = String(raw == null ? '' : raw).trim();
  if (!t) return {};
  if (t.startsWith('{')) {
    try {
      const o = JSON.parse(t);
      return Object.fromEntries(SLOTS.filter(k => typeof o[k] === 'string').map(k => [k, o[k]]));
    } catch { return {}; }
  }
  return { mode: t };
}
// The steps still to hand over, and what .sent says once they are.
function pendingSteps(file, sentRaw) {
  const sent = sentOf(sentRaw);
  const steps = stepsOf(file).filter(s => sent[s.slot] !== s.id);
  const next = { ...sent };
  for (const s of steps) next[s.slot] = s.id;
  return { steps, sent: next };
}
// The file's contents: `context` and `mode` each { id, text } or null.
function hookFile({ chattering = null, context = null, mode = null } = {}) {
  return { v: 2, steps: [chattering && { slot: 'chattering', ...chattering }, context && { slot: 'context', ...context }, mode && { slot: 'mode', ...mode }].filter(isStep) };
}

// The words of the context as Antigravity is given them: a mark (what was
// given, for the page: agy-transcript.js), then the bundle as Pi gets it in
// its system prompt (server.js writeAttachedContextFile).
function contextText(bundle, { labels = [], tokens = null } = {}) {
  const info = { labels: labels.map(l => String(l).replace(/\s+/g, ' ').trim().slice(0, 80)).filter(Boolean).slice(0, 24), tokens: Number.isFinite(tokens) ? Math.round(tokens) : null };
  return `<!-- ${MARK} ${JSON.stringify(info)} -->\n`
    + 'Given by Chattering, the app this conversation runs in, at the start of this conversation and once only: it stays above for every later reply.\n\n'
    + String(bundle || '').trim() + '\n';
}
// A system message read back from the conversation: the context Chattering
// gave ({ labels, tokens, text: the words after the mark }), or undefined.
function contextOf(text) {
  const t = String(text || '');
  const m = MARK_RE.exec(t);
  if (!m) return undefined;
  let info = {};
  try { info = JSON.parse(m[1]) || {}; } catch {}
  return {
    labels: Array.isArray(info.labels) ? info.labels.map(String) : [],
    tokens: Number.isFinite(info.tokens) ? info.tokens : null,
    text: t.slice(m.index + m[0].length).trim(),
  };
}

// What an Antigravity started by Chattering is told about Chattering, once
// per conversation (Claude Code gets the like in its system prompt,
// server.js liveClaudeTools). Its tools are Chattering's MCP server's, which
// Antigravity calls through call_mcp_tool, server "chattering".
const NOTE = [
  'This conversation runs in Chattering, the app where the user reads and steers it, on a laptop, phone or e-ink tablet. What Chattering does with what you write:',
  '- Files you made that the user should see (a page, an app, slides, a document, a PDF, an image, a video): write them, then call the `artifact` tool of the `chattering` MCP server with their path. It opens them in the panel beside this conversation and keeps a version each time. Files in your own artifacts folder do not show there by themselves: call `artifact` on one the user should read, or link it.',
  '- A small visual that belongs in your answer (a chart, a diagram, a tiny interactive): its `show` tool, inline.',
  '- Links: a Markdown link to a file (an absolute path, or a file:// link) opens the file here; #L12 or #L12-L30 opens it at that line. Web links open in the browser.',
  '- Past work: its `records_search` and `records_show` tools read the user\'s past conversations, notes and project memory on this computer. Use them before asking what was decided or tried.',
  '- Cross-harness delegation: its `delegate_agents`, `delegate`, `delegate_wait`, `delegate_status`, `delegate_send`, `delegate_read`, `delegate_control`, and `delegate_review` tools let you delegate work to ANY available AI harness (Antigravity, Claude Code, Codex, Pi, or Muse) as a live, inspectable child conversation in Chattering\'s delegation graph. ALWAYS use Chattering\'s `delegate` tools for background or parallel subagents instead of built-in `invoke_subagent`/`define_subagent`/`manage_subagents` (built-in subagents block the parent turn and are killed when the turn ends or is interrupted).',
  '- Universal goals & autoresearch: when participating in a Chattering Goal / Autoresearch loop, its `goal_get`, `goal_progress`, and `goal_complete` tools let you read peer cross-pollination digests, share hypotheses and key insights, and declare verified completion.',
  '- Scientific papers: put a number right after the claim it supports ([3], several: [3][4]) and end with a "## References" heading, one line per number, the DOI link first (- [3] https://doi.org/10.1056/nejmoa2032183 \u2014 Wilding 2021, NEJM; no DOI: the OpenAlex link). Chattering turns them into cards with the paper\'s real title, authors and summary, and flags a DOI that does not exist or a retracted paper. Copy every DOI from a record you read, never from memory.',
].join('\n');
const noteStep = () => ({ id: 'note-' + crypto.createHash('sha256').update(NOTE).digest('hex').slice(0, 16), text: NOTE });

// The entries in Antigravity's own settings. The hook is inert where
// Chattering did not start the program; the MCP server is for every run
// (see harness/terminal/chattering-mcp.js).
// hooks.json "chattering-modes": the hook that gives the steps above.
function modesHookGroup(node, script) {
  return { PreInvocation: [{ type: 'command', command: '[ -z "$CHATTERING_MODE_FILE" ] && echo "{}" || ' + JSON.stringify(node) + ' ' + JSON.stringify(script), timeout: 10 }] };
}
// mcp_config.json mcpServers.chattering: the token as a file's path, never
// the token itself.
function mcpServer({ node, script, port, tokenFile = null }) {
  return { command: node, args: [script], env: { CHATTERING_PORT: String(port), ...(tokenFile ? { CHATTERING_TOKEN_FILE: tokenFile } : {}) } };
}

module.exports = { SLOTS, MARK, NOTE, noteStep, stepsOf, sentOf, pendingSteps, hookFile, contextText, contextOf, modesHookGroup, mcpServer };
