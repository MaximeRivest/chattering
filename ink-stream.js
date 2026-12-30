'use strict';
// In full-access Pi sessions, a completed shape can be shown before the
// rest of the tool call has arrived. Never guess unfinished numbers or
// repair JSON. A transient draft is not applicable, even by its author.
const { execute } = require('./ink-tools');

function streamDrawings({ post, interval = 180 }) {
  const calls = new Map();
  async function send(s) {
    const next = s.next;
    s.next = null;
    try {
      const result = await execute(
        'ink_draw',
        {
          ...next,
          draft: s.draft,
          quick: true,
          revise: true,
        },
        { access: 'full', cwd: s.cwd, post, transient: true, snapshot: s.snapshot }
      );
      s.draft = result.details.draft;
    } catch (error) {
      // A rejected continuation includes a human pressing Stop. Never
      // turn it into a fresh drawing when the call finally executes.
      if (s.draft) s.failure = error;
      s.disabled = true;
    }
  }
  function schedule(s) {
    if (s.done || s.disabled || s.busy || s.timer || !s.next) return;
    s.timer = setTimeout(() => {
      s.timer = null;
      s.busy = send(s).finally(() => {
        s.busy = null;
        schedule(s);
      });
    }, interval);
    s.timer.unref?.();
  }
  function update(event, cwd) {
    if (event.type !== 'toolcall_delta' || typeof event.delta !== 'string') return;
    const part = event.partial?.content?.[event.contentIndex];
    if (part?.name !== 'ink_draw' || !part.id) return;
    let s = calls.get(part.id);
    if (!s) {
      if (calls.size >= 8) return;
      s = { cwd, raw: '', depth: 0, quoted: false, escape: false, snapshot: {} };
      calls.set(part.id, s);
    }
    if (s.disabled || s.done) return;
    if (s.raw.length + event.delta.length > 128000) {
      s.disabled = true;
      return;
    }
    const offset = s.raw.length;
    s.raw += event.delta;
    let end = 0;
    for (let i = offset; i < s.raw.length; i++) {
      const c = s.raw[i];
      if (s.escape) s.escape = false;
      else if (s.quoted && c === '\\') s.escape = true;
      else if (c === '"') s.quoted = !s.quoted;
      else if (s.quoted) continue;
      else if (c === '{' || c === '[') s.depth++;
      else if (c === '}' || c === ']') {
        if (--s.depth === 2 && c === '}') end = i + 1;
      }
    }
    if (!end) return;
    let args;
    try {
      args = JSON.parse(s.raw.slice(0, end) + ']}');
    } catch {
      return;
    }
    if (!args.path || args.draft || !Array.isArray(args.shapes) || (s.path && args.path !== s.path)) return;
    s.path = args.path;
    s.next = args;
    schedule(s);
  }
  async function finish(id, args) {
    const s = calls.get(id);
    if (!s) return args;
    calls.delete(id);
    s.done = true;
    clearTimeout(s.timer);
    await s.busy;
    if (s.failure) throw s.failure;
    if (!s.draft) return args;
    if (args.draft || args.path !== s.path) {
      await cancel(s);
      return args;
    }
    return { ...args, draft: s.draft, revise: true };
  }
  async function cancel(s) {
    s.done = true;
    clearTimeout(s.timer);
    await s.busy;
    if (s.draft)
      await post({ path: require('node:path').resolve(s.cwd, s.path), op: 'cancel', draft: s.draft }).catch(() => {});
  }
  function clear() {
    const pending = [...calls.values()].map(cancel);
    calls.clear();
    return Promise.all(pending);
  }
  return { update, finish, clear };
}
module.exports = { streamDrawings };
