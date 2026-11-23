'use strict';
// Decisions for live-terminal reply notifications, busy state, and transcript
// activity timestamps. Pure functions, no file or timer I/O.
//
// Why this exists:
// - A live terminal program can flash "working" without ever writing a new
//   assistant reply (startup "Signing in...", tool-only turns, cancelled turns).
//   Notifications and chimes only fire when the conversation's last message is
//   a genuinely new non-empty assistant reply.
// - Antigravity pauses its own spinner while background commands, timers or
//   subagents run ("N task(s) · /tasks" on screen, Stop hook fullyIdle=false).
//   While those run, the conversation stays busy and quiet — unless the agent
//   wrote a brand-new message that asks the person a question.
// - SQLite WAL checkpointing / truncation bumps a conversation file's mtime
//   without adding or changing any message; `activityAt` holds the last real
//   message time so read/dismissed conversations do not flip back to unread.

// A comparable fingerprint of the conversation's newest assistant reply,
// or null when the last message is missing, empty, or from the user.
function assistantReplySnapshot(entry) {
  const last = entry && entry.last;
  if (!last || last.role !== 'assistant') return null;
  const text = String(last.text || '').trim();
  if (!text) return null;
  return {
    assistantCount: Number(entry.assistantCount) || 0,
    text,
    eid: last.eid != null && last.eid !== '' ? String(last.eid) : null,
    len: typeof last.len === 'number' && Number.isFinite(last.len) ? last.len : null,
  };
}

// Whether two snapshots describe the same assistant reply. Absent `eid` or
// `len` on either side (index entries saved before those fields existed) is
// treated as compatible so upgrading does not trigger false notifications.
function sameAssistantReply(a, b) {
  if (!a || !b) return false;
  if (a.assistantCount !== b.assistantCount) return false;
  if (a.text !== b.text) return false;
  if (a.eid != null && b.eid != null && a.eid !== b.eid) return false;
  if (a.len != null && b.len != null && a.len !== b.len) return false;
  return true;
}

// Whether indexing `next` over `prev` observed any real message change (new
// user/assistant turn or changed last message), as opposed to non-message
// file churn (SQLite WAL checkpoint/truncation, metadata, housekeeping).
function messagesActivityChanged(prev, next) {
  if (!prev) return true;
  if ((Number(prev.assistantCount) || 0) !== (Number(next && next.assistantCount) || 0)) return true;
  if ((Number(prev.userCount) || 0) !== (Number(next && next.userCount) || 0)) return true;
  const a = prev.last || null;
  const b = (next && next.last) || null;
  if (!a && !b) return false;
  if (!a || !b) return true;
  if (a.role !== b.role || a.text !== b.text) return true;
  if (a.eid != null && b.eid != null && String(a.eid) !== String(b.eid)) return true;
  if (typeof a.len === 'number' && typeof b.len === 'number' && a.len !== b.len) return true;
  return false;
}

// The timestamp that counts as unread/re-list activity for an index entry.
// Falls back to mtimeMs when no separate message-activity timestamp is held.
function entryActivityAt(entry) {
  if (!entry) return 0;
  return Number(entry.activityAt) || Number(entry.mtimeMs) || 0;
}

// The `activityAt` field to store on a freshly indexed entry (or undefined
// when `mtimeMs` itself reflects real message activity).
function nextActivityAt(prev, entry, mtimeMs) {
  if (!prev || messagesActivityChanged(prev, entry)) return undefined;
  const kept = entryActivityAt(prev);
  return kept > 0 && kept < mtimeMs ? kept : undefined;
}

// Whether a running live-terminal program should count as busy (shown as
// working in the list and excluded from unread counts). Background tasks keep
// it busy unless the agent's latest message explicitly asks a question.
function isLiveBusy(st, entry, { includeWaiting = false } = {}) {
  if (!st) return false;
  if (st.working) return true;
  if (includeWaiting && st.waiting) return true;
  if (st.background) {
    const asks = !!(entry && entry.last && entry.last.role === 'assistant' && entry.last.asks);
    if (!asks) return true;
  }
  return false;
}

// Decide whether a live terminal that just settled out of `working` should
// fire a reply notification and finished-run chime.
function decideLiveReply({ state, entry, lastSnap = null, hookBusy = false, stopped = false } = {}) {
  if (!state) return { notify: false, why: 'ended' };
  if (state.working) return { notify: false, why: 'working' };
  if (state.waiting) return { notify: false, why: 'waiting' };
  const snap = assistantReplySnapshot(entry);
  if (!snap) return { notify: false, why: 'no assistant reply' };
  if (sameAssistantReply(lastSnap, snap)) return { notify: false, why: 'already notified' };
  if (stopped) return { notify: false, why: 'stopped by user', advance: true, snap };
  const asks = !!(entry && entry.last && entry.last.asks);
  if ((state.background || hookBusy) && !asks) {
    return { notify: false, why: 'background tasks running' };
  }
  return { notify: true, why: asks ? 'asks' : 'new assistant reply', snap, text: snap.text, asks };
}

module.exports = {
  assistantReplySnapshot,
  sameAssistantReply,
  messagesActivityChanged,
  entryActivityAt,
  nextActivityAt,
  isLiveBusy,
  decideLiveReply,
};
