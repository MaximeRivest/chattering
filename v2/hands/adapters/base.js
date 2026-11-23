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

module.exports = {
  stageImages,
  summarizeArgs,
};
