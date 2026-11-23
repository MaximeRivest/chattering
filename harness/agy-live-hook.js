#!/usr/bin/env node
'use strict';
// Antigravity CLI's hooks for Chattering's live view (design/115).
// Antigravity runs this at four moments (its own, documented hooks) and
// hands it facts its screen and its database do not say plainly: which
// model answers, which model call of the turn this is, and why a turn
// ended.
//
//   node agy-live-hook.js <SessionStart|PreInvocation|PostInvocation|Stop>
//
// NEVER PreToolUse. That hook sits in the path of every tool: an answer
// without a decision ("{}", which is all this program ever says) makes
// Antigravity REFUSE the tool ("tool call denied by pre-tool hook"), in its
// own program and without its screen alike. Registered for a few minutes on
// 2026-11-20 it had every tool of a running conversation refused. The tool
// about to run, with its summary, is in the database a moment later anyway
// (agy-transcript.js liveStep).
//
// It does nothing unless Chattering started this `agy`
// (CHATTERING_AGY_LIVE: a folder), so `agy` used anywhere else is
// unchanged; the shell line in hooks.json answers "{}" itself then, and no
// program runs. It never decides anything: it always answers "{}", which
// for these four moments means "nothing to add", and any fault here is
// swallowed.
//
// What it keeps: <folder>/<conversation id>.json
//   { v, at, model, phase: 'model' | 'tools' | 'idle',
//     call,                      which model call of this turn (1, 2, …)
//     stop: { reason, error, idle, at },   the last turn's end
//     models: [[first step index, model], …] }   which model wrote which steps

const fs = require('node:fs');
const path = require('node:path');

const EVENTS = new Set(['SessionStart', 'PreInvocation', 'PostInvocation', 'Stop']);

function update(dir, event, p, now = Date.now()) {
  const id = String(p.conversationId || '');
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const file = path.join(dir, id + '.json');
  let st = {};
  try { st = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch {}
  st.v = 1; st.at = now;
  const model = typeof p.modelName === 'string' && p.modelName && p.modelName !== 'auto' ? p.modelName : null;
  if (model) st.model = model;
  if (!Array.isArray(st.models)) st.models = [];
  if (event === 'PreInvocation') {
    st.phase = 'model'; st.call = (Number(p.invocationNum) || 0) + 1; st.stop = null;
    // From this step on, this model writes (until another is named).
    const from = Number(p.initialNumSteps) || 0, last = st.models[st.models.length - 1];
    if (model && (!last || last[1] !== model)) st.models.push([from, model]);
    if (st.models.length > 200) st.models = st.models.slice(-200);
  } else if (event === 'PostInvocation') {
    st.phase = 'tools';
  } else if (event === 'Stop') {
    st.phase = 'idle';
    st.stop = { reason: String(p.terminationReason || '').slice(0, 60), error: String(p.error || '').slice(0, 500), idle: p.fullyIdle !== false, at: now };
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(st), { mode: 0o600 });
  fs.renameSync(tmp, file);
  return st;
}

function main() {
  const event = process.argv[2], dir = process.env.CHATTERING_AGY_LIVE;
  let raw = '';
  try { raw = fs.readFileSync(0, 'utf8'); } catch {}
  if (!dir || !EVENTS.has(event)) return; // (an event not listed here is never acted on)
  try { update(dir, event, JSON.parse(raw || '{}')); } catch {}
}

if (require.main === module) { try { main(); } catch {} process.stdout.write('{}\n'); }

module.exports = { update, EVENTS };
