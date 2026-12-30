'use strict';
// Live node patches: the compact, high-frequency half of v2 streaming.
//
// A running answer changes many times a second (text and thinking tokens, a
// tool's arguments while the model writes them, live command output). Sending
// the whole node on every change costs O(size) per update, so a long turn or a
// large file write cost megabytes per second for every open screen. Instead the
// coordinator keeps a cheap structural mirror of what clients already have and,
// at each streaming flush, sends only the difference:
//
//   { p: path, a, o }      append `a` to the string at `path` (old length `o`)
//   { p: path, w, s, o }   sliding window: drop `s` leading chars, append `w`
//   { p: path, v }         set the value at `path` (new keys, small changes)
//   { p: path, u: 1 }      remove the key at `path`
//   { p: path, n }         truncate the array at `path` to length `n`
//
// `o` lets the receiver prove it holds exactly the string the patch was made
// against; any mismatch means it missed something and must resync. The
// receiver is `applyLivePatch` in v2/ui/state.js. Mirrors hold strings by
// reference (JavaScript strings are immutable), so building one is O(number of
// keys), not O(bytes), even for megabyte-sized turns.

const MAX_DEPTH = 8;
const WINDOW_PROBE = 64;
const WINDOW_TRIES = 8;

// Structural mirror of a JSON-like value. Strings and primitives are kept as
// they are; containers become { a: [...] } / { o: {...} } so in-place
// mutations of the live objects can still be detected on the next diff.
function mirror(value, depth = 0) {
  if (value === null || typeof value !== 'object') return value;
  if (depth >= MAX_DEPTH) return { j: safeJson(value) };
  if (Array.isArray(value)) return { a: value.map(v => mirror(v, depth + 1)) };
  const o = {};
  for (const k of Object.keys(value)) {
    if (value[k] !== undefined) o[k] = mirror(value[k], depth + 1);
  }
  return { o };
}

function safeJson(v) {
  try { return JSON.stringify(v); } catch { return ''; }
}

function isMirrorContainer(m) {
  return m !== null && typeof m === 'object';
}

// Smallest operation turning string `prev` into string `next`.
function stringOp(prev, next) {
  if (prev === next) return null;
  if (next.length >= prev.length && next.startsWith(prev)) {
    return { a: next.slice(prev.length), o: prev.length };
  }
  const win = findWindow(prev, next);
  if (win) return { w: win.tail, s: win.drop, o: prev.length };
  return { v: next };
}

// Capped live buffers (command output, sub-agent text) keep only their last N
// characters: next === prev.slice(drop) + tail. Find the largest overlap.
function findWindow(prev, next) {
  if (!prev || !next) return null;
  const probe = next.slice(0, Math.min(WINDOW_PROBE, next.length));
  if (probe.length === WINDOW_PROBE) {
    let from = Math.max(1, prev.length - next.length);
    for (let tries = 0; tries < WINDOW_TRIES; tries++) {
      const drop = prev.indexOf(probe, from);
      if (drop < 0) break;
      const keep = prev.length - drop;
      if (keep <= next.length && next.startsWith(prev.slice(drop))) {
        return { drop, tail: next.slice(keep) };
      }
      from = drop + 1;
    }
  }
  // Overlap shorter than the probe: compare short suffixes directly.
  const maxKeep = Math.min(WINDOW_PROBE - 1, prev.length - 1, next.length);
  for (let keep = maxKeep; keep >= 1; keep--) {
    const drop = prev.length - keep;
    if (next.startsWith(prev.slice(drop))) return { drop, tail: next.slice(keep) };
  }
  return null;
}

// Diff `next` against mirror `prev`, appending ops to `ops`; returns the new
// mirror for `next`. `prev === undefined` means the key did not exist.
function diffValue(prev, next, path, ops, depth) {
  if (next === undefined) {
    if (prev !== undefined) ops.push({ p: path, u: 1 });
    return undefined;
  }
  if (typeof next === 'string') {
    if (typeof prev === 'string') {
      const op = stringOp(prev, next);
      if (op) ops.push({ p: path, ...op });
    } else {
      ops.push({ p: path, v: next });
    }
    return next;
  }
  if (next === null || typeof next !== 'object') {
    if (prev !== next) ops.push({ p: path, v: next });
    return next;
  }
  if (depth >= MAX_DEPTH) {
    const j = safeJson(next);
    if (!isMirrorContainer(prev) || prev.j !== j) ops.push({ p: path, v: next });
    return { j };
  }
  if (Array.isArray(next)) {
    if (!isMirrorContainer(prev) || !Array.isArray(prev.a)) {
      ops.push({ p: path, v: next });
      return mirror(next, depth);
    }
    const out = new Array(next.length);
    const shared = Math.min(prev.a.length, next.length);
    if (next.length < prev.a.length) ops.push({ p: path, n: next.length });
    for (let i = 0; i < shared; i++) out[i] = diffValue(prev.a[i], next[i], [...path, i], ops, depth + 1);
    for (let i = shared; i < next.length; i++) {
      ops.push({ p: [...path, i], v: next[i] });
      out[i] = mirror(next[i], depth + 1);
    }
    return { a: out };
  }
  if (!isMirrorContainer(prev) || !prev.o) {
    ops.push({ p: path, v: next });
    return mirror(next, depth);
  }
  const o = {};
  for (const k of Object.keys(next)) {
    if (next[k] === undefined) continue;
    o[k] = diffValue(prev.o[k], next[k], [...path, k], ops, depth + 1);
  }
  for (const k of Object.keys(prev.o)) {
    if (next[k] === undefined) ops.push({ p: [...path, k], u: 1 });
  }
  return { o };
}

// The live part of a running node: what streams. Everything else (status,
// bookmarks, errors) travels in durable snapshots.
function liveState({ text = '', blocks = [], usage = null } = {}) {
  return { text: String(text || ''), blocks: Array.isArray(blocks) ? blocks : [], usage: usage || null };
}

function mirrorLive(state) {
  const s = liveState(state);
  return { text: s.text, blocks: mirror(s.blocks), usage: mirror(s.usage) };
}

// Returns { ops, mirror } where `mirror` describes `state` for the next diff.
function diffLive(prevMirror, state) {
  const s = liveState(state);
  const ops = [];
  const prev = prevMirror || mirrorLive({});
  const textMirror = diffValue(prev.text, s.text, ['text'], ops, 0);
  const blocksMirror = diffValue(prev.blocks, s.blocks, ['blocks'], ops, 0);
  const usageMirror = diffValue(prev.usage, s.usage, ['usage'], ops, 0);
  return { ops, mirror: { text: textMirror, blocks: blocksMirror, usage: usageMirror } };
}

module.exports = { mirror, mirrorLive, diffLive, stringOp, findWindow };
