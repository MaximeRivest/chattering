#!/usr/bin/env node
'use strict';
// Private hook used ONLY inside single-turn `agy` bwrap overlays
// (harness/single-turn.js). Never installed into a user's real ~/.gemini/config.
//
//   --deny-tool : PreToolUse hook — denies every tool call so single-turn AI
//                 commands and AI programs stay strictly text-only.
//   (no flag)   : PreInvocation hook — injects CHATTERING_SINGLE_TURN_SYSTEM_FILE
//                 once as a systemMessage step.

const fs = require('node:fs');

function main() {
  try { fs.readFileSync(0); } catch {}
  if (process.argv.includes('--deny-tool')) {
    return {
      decision: 'deny',
      reason: 'Single-turn text-only call: tools are disabled. Reply directly with the requested text.',
    };
  }
  const sysFile = process.env.CHATTERING_SINGLE_TURN_SYSTEM_FILE;
  if (!sysFile) return {};
  const sentFile = sysFile + '.sent';
  if (fs.existsSync(sentFile)) return {};
  let text = '';
  try { text = fs.readFileSync(sysFile, 'utf8'); } catch { return {}; }
  if (!text) return {};
  try { fs.writeFileSync(sentFile, '1', { mode: 0o600 }); } catch { return {}; }
  return { injectSteps: [{ systemMessage: { systemMessage: text } }] };
}

let out = {};
try { out = main(); } catch { out = {}; }
process.stdout.write(JSON.stringify(out) + '\n');
