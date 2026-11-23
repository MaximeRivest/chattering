'use strict';
// What Chattering makes of Antigravity's hooks (design/115): the entry in
// its hooks.json, and reading what the hook kept (harness/agy-live-hook.js
// writes it, inside the person's own Antigravity). No file is touched here.

// Why a turn ended, in words (Antigravity's ExecutorTerminationReason).
// NO_TOOL_CALL is the ordinary end: nothing to say.
const STOP_WORDS = {
  MAX_INVOCATIONS: 'it reached its limit of model calls for one turn',
  MAX_FORCED_INVOCATIONS: 'it reached its limit of forced continuations',
  MAX_TOKEN_BUDGET_EXCEEDED: 'it used up its token budget for this turn',
  ERROR: 'an error ended the turn',
  USER_CANCELED: 'stopped by you',
};
function stopWords(stop) {
  if (!stop || !stop.reason) return '';
  const words = STOP_WORDS[stop.reason];
  if (!words) return '';
  return words + (stop.reason === 'ERROR' && stop.error ? ': ' + stop.error : '');
}
// The model that wrote step `idx`, from the ranges the hook kept.
function modelOfStep(st, idx) {
  let model = null;
  for (const [from, name] of (st && st.models) || []) { if (from <= idx) model = name; else break; }
  return model;
}
// The hooks.json entry: one named group, inert outside Chattering (the
// shell answers "{}" itself, and again if the program cannot be run).
// Four moments. Not PreToolUse: an answer without a decision there makes
// Antigravity refuse the tool (see agy-live-hook.js).
function hooksGroup(nodePath, scriptPath) {
  const cmd = event => '[ -z "$CHATTERING_AGY_LIVE" ] && echo "{}" || ' + JSON.stringify(nodePath) + ' ' + JSON.stringify(scriptPath) + ' ' + event + ' 2>/dev/null || echo "{}"';
  const flat = event => [{ type: 'command', command: cmd(event), timeout: 10 }];
  return { SessionStart: flat('SessionStart'), PreInvocation: flat('PreInvocation'), PostInvocation: flat('PostInvocation'), Stop: flat('Stop') };
}

// What the page is told: the step in progress (from Antigravity's database,
// agy-transcript.js liveStep) joined with what the hook kept. `phase`:
// the step's state, 'between' (working, no step being written this
// second), or 'idle'.
function compose(snap, hook) {
  const step = snap && snap.step || null;
  const tool = step && step.kind === 'tool' ? step.tool : null;
  const bg = snap && Array.isArray(snap.background) && snap.background.length ? snap.background : null;
  return {
    model: hook && hook.model || null, call: hook && hook.phase !== 'idle' && hook.call || null,
    phase: step ? step.state : bg ? 'running' : hook && hook.phase && hook.phase !== 'idle' ? 'between' : 'idle',
    step: step ? { idx: step.idx, state: step.state, kind: step.kind, think: (step.think || '').slice(-3000), text: (step.text || '').slice(-3000), calls: step.calls || [], out: (step.out || '').slice(-3000), startedAt: step.startedAt || null } : null,
    tool, last: snap && snap.last || null, steps: snap && snap.steps || 0,
    ...(bg ? { background: bg } : {}),
    stop: hook && hook.phase === 'idle' && !bg ? stopWords(hook.stop) : '',
  };
}

module.exports = { stopWords, modelOfStep, hooksGroup, compose };
