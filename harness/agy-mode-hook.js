#!/usr/bin/env node
'use strict';
// Antigravity CLI's PreInvocation hook: what Chattering gives its own
// program (harness/agy-instructions.js, design/87): the context a person
// attached to the conversation, once, and each prompt-mode switch.
// Antigravity runs it before every model call. It does nothing unless
// Chattering started this `agy` (CHATTERING_MODE_FILE set), so `agy` used
// anywhere else is unchanged. (Its name, and the "chattering-modes" entry
// in hooks.json, are from when it carried modes only: kept, because every
// account's hooks.json and every program already running names them.)
//
// The file Chattering keeps for the conversation holds the steps to give;
// what was given is recorded beside it (<file>.sent), before it is given:
// a step goes in once, and a later one (a new mode, say) at the very next
// model call, even in the middle of a reply.

const fs = require('node:fs');
const { pendingSteps } = require('./agy-instructions.js');

function main() {
  try { fs.readFileSync(0); } catch {} // the event, unused
  const file = process.env.CHATTERING_MODE_FILE;
  if (!file) return {};
  let want = null;
  try { want = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
  let sent = '';
  try { sent = fs.readFileSync(file + '.sent', 'utf8'); } catch {}
  const next = pendingSteps(want, sent);
  if (!next.steps.length) return {};
  // Recorded first: a step whose record cannot be written is not given (it
  // would be given again at every model call).
  try { fs.writeFileSync(file + '.sent', JSON.stringify(next.sent), { mode: 0o600 }); } catch { return {}; }
  return { injectSteps: next.steps.map(s => ({ systemMessage: { systemMessage: s.text } })) };
}

let out = {};
try { out = main(); } catch { out = {}; }
process.stdout.write(JSON.stringify(out) + '\n');
