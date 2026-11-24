'use strict';
// Base contract helpers for Chattering v2 Translator Plugs (Adapters).
//
// Every adapter implements:
//   id: string
//   discover({ cwd, refresh, env }) => Promise<Descriptor[]>
//   runTurn(req, emit) => { abort(), respondApproval(nativeRequestId, choiceId, extra), done: Promise<RunOutcome> }
//
// Canonical events emitted through `emit(ev)`:
//   { kind: 'native_session', sessionId, sessionPath? }
//   { kind: 'thinking_delta', delta }
//   { kind: 'text_delta', delta }
//   { kind: 'tool_start', callId, name, args, summary? }
//   { kind: 'tool_update', callId, output }
//   { kind: 'tool_end', callId, name, output, isError, diff? }
//   { kind: 'approval_request', nativeRequestId, approvalKind: 'permission'|'question', subject, detail, choices }
//   { kind: 'usage', usage }

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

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
  const val = args.command || args.CommandLine || args.cmd || args.path || args.Path || args.file_path || args.TargetFile || args.query || args.pattern || '';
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

function chatteringToolNote(prefix = 'mcp__chattering__') {
  return [
    'This session runs inside Chattering (read on laptop, phone or e-ink tablet).',
    `- To show a page, app, slides, PDF, image or document you wrote, save the files first and call \`${prefix}artifact\` with their path so it opens beside the conversation.`,
    `- For a small self-contained visual inline in your reply (chart, diagram, interactive), call \`${prefix}show\`.`,
    `- Before asking what was decided or tried earlier, search past conversations and project memory with \`${prefix}records_search\` and \`${prefix}records_show\`.`,
  ].join('\n');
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
  const names = ['delegation.ts', 'records.ts', 'artifacts.ts', 'frog.ts', 'image-budget.ts', 'plan-limits.ts'];
  for (const name of names) {
    const extPath = path.join(root, 'extensions', name);
    if (fs.existsSync(extPath)) out.push('-e', extPath);
  }
  return out;
}

module.exports = {
  stageImages,
  summarizeArgs,
  resolveRealAndAlt,
  chatteringAppRoot,
  chatteringMcpScript,
  chatteringToolNote,
  chatteringPiExtensionArgs,
};
