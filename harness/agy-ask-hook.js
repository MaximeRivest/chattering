#!/usr/bin/env node
'use strict';
// Antigravity CLI `PreToolUse` bridge for Chattering v2's interactive "Ask me first"
// permission cards and `ask_question` multiple-choice/write-in cards.
//
// SAFETY INVARIANTS (design/115):
//   1. Never registered in the user's shared `~/.gemini/config/hooks.json`!
//      Only mounted inside a private per-run `bwrap` config overlay by `v2/hands/adapters/agy.js`.
//   2. ALWAYS outputs an explicit `{"decision":"allow"}` or `{"decision":"deny",...}` —
//      NEVER outputs `{}` (which causes Antigravity to deny every tool).
//   3. If `CHATTERING_AGY_ASK_SOCK` is absent or unreachable, fails safe carefully:
//      allows when no socket was configured, or denies cleanly with reason if an
//      active ask-mode socket closed mid-run.

const fs = require('node:fs');
const net = require('node:net');

function writeDecision(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function main() {
  let raw = '';
  try { raw = fs.readFileSync(0, 'utf8'); } catch {}
  const sockPath = process.env.CHATTERING_AGY_ASK_SOCK;
  if (!sockPath) {
    writeDecision({ decision: 'allow' });
    return;
  }

  let payload = {};
  try { payload = JSON.parse(raw || '{}') || {}; } catch {}

  const client = net.createConnection(sockPath);
  let buf = '';
  let settled = false;

  const finish = obj => {
    if (settled) return;
    settled = true;
    try { client.destroy(); } catch {}
    writeDecision(obj && obj.decision ? obj : { decision: 'deny', reason: 'Approval canceled.' });
  };

  client.setEncoding('utf8');
  client.on('connect', () => {
    try {
      client.write(JSON.stringify(payload) + '\n');
    } catch (e) {
      finish({ decision: 'deny', reason: 'Approval socket write failed: ' + e.message });
    }
  });
  client.on('data', chunk => {
    buf += chunk;
    const nl = buf.indexOf('\n');
    if (nl >= 0) {
      const line = buf.slice(0, nl).trim();
      try {
        finish(JSON.parse(line));
      } catch {
        finish({ decision: 'deny', reason: 'Invalid approval decision payload.' });
      }
    }
  });
  client.on('error', err => {
    finish({ decision: 'deny', reason: 'Approval prompt closed (' + (err.code || err.message) + ').' });
  });
  client.on('end', () => {
    if (!settled) finish({ decision: 'deny', reason: 'Approval run ended before a decision was made.' });
  });
}

try {
  main();
} catch {
  writeDecision({ decision: 'allow' });
}
