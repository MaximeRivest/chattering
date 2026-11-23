'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const liveNotify = require('../harness/live-notify.js');
const { createLiveTerminals } = require('../harness/live-terminal.js');

test('assistantReplySnapshot ignores missing, user, and empty messages', () => {
  assert.equal(liveNotify.assistantReplySnapshot(null), null);
  assert.equal(liveNotify.assistantReplySnapshot({ assistantCount: 1, last: { role: 'user', text: 'hi' } }), null);
  assert.equal(liveNotify.assistantReplySnapshot({ assistantCount: 1, last: { role: 'assistant', text: '   ' } }), null);
  assert.deepEqual(
    liveNotify.assistantReplySnapshot({ assistantCount: 2, last: { role: 'assistant', text: 'Done.', eid: 's5', len: 5 } }),
    { assistantCount: 2, text: 'Done.', eid: 's5', len: 5 },
  );
});

test('sameAssistantReply matches upgraded index entries and distinguishes new or edited replies', () => {
  const legacy = liveNotify.assistantReplySnapshot({ assistantCount: 5, last: { role: 'assistant', text: 'Old answer' } });
  const indexed = liveNotify.assistantReplySnapshot({ assistantCount: 5, last: { role: 'assistant', text: 'Old answer', eid: 's12', len: 10 } });
  assert.equal(liveNotify.sameAssistantReply(legacy, indexed), true, 'adding eid/len to unchanged reply is not a new reply');

  const nextTurn = liveNotify.assistantReplySnapshot({ assistantCount: 6, last: { role: 'assistant', text: 'Old answer', eid: 's14', len: 10 } });
  assert.equal(liveNotify.sameAssistantReply(indexed, nextTurn), false, 'assistantCount increment is a new reply');

  const extended = liveNotify.assistantReplySnapshot({ assistantCount: 5, last: { role: 'assistant', text: 'Old answer', eid: 's12', len: 420 } });
  assert.equal(liveNotify.sameAssistantReply(indexed, extended), false, 'len change is updated content');

  const newEid = liveNotify.assistantReplySnapshot({ assistantCount: 5, last: { role: 'assistant', text: 'Old answer', eid: 's13', len: 10 } });
  assert.equal(liveNotify.sameAssistantReply(indexed, newEid), false, 'different eid is a different message');
});

test('messagesActivityChanged & nextActivityAt ignore WAL-only mtime bumps and advance on real messages', () => {
  const prev = { mtimeMs: 1000, assistantCount: 3, userCount: 3, last: { role: 'assistant', text: 'All set.', eid: 's9', len: 8 } };
  // SQLite WAL truncation bumps mtimeMs to 5000 with no message change.
  const walTouch = { mtimeMs: 5000, assistantCount: 3, userCount: 3, last: { role: 'assistant', text: 'All set.', eid: 's9', len: 8 } };
  assert.equal(liveNotify.messagesActivityChanged(prev, walTouch), false);
  assert.equal(liveNotify.nextActivityAt(prev, walTouch, 5000), 1000);
  walTouch.activityAt = liveNotify.nextActivityAt(prev, walTouch, 5000);
  assert.equal(liveNotify.entryActivityAt(walTouch), 1000);

  // A second WAL touch keeps preserving the original 1000 timestamp.
  const walTouch2 = { mtimeMs: 9000, assistantCount: 3, userCount: 3, last: { role: 'assistant', text: 'All set.', eid: 's9', len: 8 } };
  assert.equal(liveNotify.nextActivityAt(walTouch, walTouch2, 9000), 1000);

  // Upgrading a legacy index entry (without eid/len) during a WAL touch does not flip unread.
  const legacy = { mtimeMs: 1000, assistantCount: 3, userCount: 3, last: { role: 'assistant', text: 'All set.' } };
  assert.equal(liveNotify.messagesActivityChanged(legacy, walTouch), false);
  assert.equal(liveNotify.nextActivityAt(legacy, walTouch, 5000), 1000);

  // A real new assistant reply clears activityAt so mtimeMs governs again.
  const newReply = { mtimeMs: 12000, assistantCount: 4, userCount: 3, last: { role: 'assistant', text: 'New answer.', eid: 's11', len: 11 } };
  assert.equal(liveNotify.messagesActivityChanged(walTouch, newReply), true);
  assert.equal(liveNotify.nextActivityAt(walTouch, newReply, 12000), undefined);
  assert.equal(liveNotify.entryActivityAt(newReply), 12000);

  // A real new user message also counts as activity.
  const newUser = { mtimeMs: 15000, assistantCount: 4, userCount: 4, last: { role: 'user', text: 'Thanks', eid: 's12', len: 6 } };
  assert.equal(liveNotify.messagesActivityChanged(newReply, newUser), true);
  assert.equal(liveNotify.nextActivityAt(newReply, newUser, 15000), undefined);
});

test('isLiveBusy treats background tasks as busy unless the latest assistant message asks a question', () => {
  const update = { last: { role: 'assistant', text: 'GPU job running now.', asks: false } };
  const question = { last: { role: 'assistant', text: 'Should I also run GPU 1?', asks: true } };
  const userTurn = { last: { role: 'user', text: 'run it', asks: false } };

  assert.equal(liveNotify.isLiveBusy({ working: true, waiting: false, background: false }, update), true);
  assert.equal(liveNotify.isLiveBusy({ working: false, waiting: true, background: false }, update), false);
  assert.equal(liveNotify.isLiveBusy({ working: false, waiting: true, background: false }, update, { includeWaiting: true }), true);
  assert.equal(liveNotify.isLiveBusy({ working: false, waiting: false, background: true }, update), true);
  assert.equal(liveNotify.isLiveBusy({ working: false, waiting: false, background: true }, userTurn), true);
  assert.equal(liveNotify.isLiveBusy({ working: false, waiting: false, background: true }, question), false);
  assert.equal(liveNotify.isLiveBusy({ working: false, waiting: false, background: false }, update), false);
});

test('decideLiveReply gates notifications on a genuinely new assistant reply and background state', () => {
  const idle = { mode: 'compose', working: false, waiting: false, background: false };
  const bg = { mode: 'compose', working: false, waiting: false, background: true };

  // Startup Signing in... flash: prior reply was seeded in lastSnap -> stay quiet.
  const prevEntry = { assistantCount: 2, last: { role: 'assistant', text: 'Earlier answer', eid: 's4', len: 14, asks: false } };
  const seeded = liveNotify.assistantReplySnapshot(prevEntry);
  assert.deepEqual(liveNotify.decideLiveReply({ state: idle, entry: prevEntry, lastSnap: seeded }), { notify: false, why: 'already notified' });

  // Tool-only / silent turn where last message is still from the user -> stay quiet.
  const userOnly = { assistantCount: 2, last: { role: 'user', text: 'check status', eid: 's5', len: 12, asks: false } };
  assert.deepEqual(liveNotify.decideLiveReply({ state: idle, entry: userOnly, lastSnap: seeded }), { notify: false, why: 'no assistant reply' });

  // Turn cancelled by user -> stay quiet, advance snapshot so partial text does not re-fire later.
  const partial = { assistantCount: 3, last: { role: 'assistant', text: 'Partial...', eid: 's6', len: 10, asks: false } };
  const cancelled = liveNotify.decideLiveReply({ state: idle, entry: partial, lastSnap: seeded, stopped: true });
  assert.equal(cancelled.notify, false);
  assert.equal(cancelled.why, 'stopped by user');
  assert.equal(cancelled.advance, true);

  // Background tasks running with progress update -> stay quiet (and do NOT advance lastSnap).
  const progress = { assistantCount: 3, last: { role: 'assistant', text: 'Running on GPU 0 now; will report back.', eid: 's7', len: 39, asks: false } };
  assert.deepEqual(liveNotify.decideLiveReply({ state: bg, entry: progress, lastSnap: seeded }), { notify: false, why: 'background tasks running' });
  assert.deepEqual(liveNotify.decideLiveReply({ state: idle, entry: progress, lastSnap: seeded, hookBusy: true }), { notify: false, why: 'background tasks running' });

  // Background tasks running, BUT agent wrote a brand-new message asking a question -> DO notify!
  const asksWhileBg = { assistantCount: 4, last: { role: 'assistant', text: 'GPU 0 is running. Want GPU 1 too?', eid: 's9', len: 33, asks: true } };
  const askRes = liveNotify.decideLiveReply({ state: bg, entry: asksWhileBg, lastSnap: seeded });
  assert.equal(askRes.notify, true);
  assert.equal(askRes.why, 'asks');
  assert.equal(askRes.asks, true);
  assert.equal(askRes.text, 'GPU 0 is running. Want GPU 1 too?');

  // Same question on a second transient pause -> do NOT duplicate.
  assert.deepEqual(liveNotify.decideLiveReply({ state: bg, entry: asksWhileBg, lastSnap: askRes.snap }), { notify: false, why: 'already notified' });

  // Final reply once background tasks are done -> DO notify!
  const finalEntry = { assistantCount: 5, last: { role: 'assistant', text: 'All runs finished cleanly.', eid: 's12', len: 26, asks: false } };
  const finalRes = liveNotify.decideLiveReply({ state: idle, entry: finalEntry, lastSnap: askRes.snap });
  assert.equal(finalRes.notify, true);
  assert.equal(finalRes.why, 'new assistant reply');
  assert.equal(finalRes.text, 'All runs finished cleanly.');
});

test('live-terminal reap() keeps sessions with active background tasks alive and reaps idle ones', () => {
  const lt = createLiveTerminals({ dataDir: os.tmpdir(), conf: () => ({ idleMinutes: 30 }), useHolder: false, onState: () => {}, log: () => {} });
  const killed = [];
  const makeSession = (key, st) => ({
    key,
    profile: { id: 'agy' },
    startedAt: 1000,
    host: { exited: false, snapshot: () => ({ lines: [], cols: 100, rows: 34, base: 0, cursor: { x: 0, y: 0 }, revision: 1 }), kill() { killed.push(key); } },
    hub: { state: () => ({ mode: 'compose', working: false, waiting: false, background: false, lastInputAt: 1000, ...st }), close() {} },
  });
  lt.sessions.set('agy:bg.db', makeSession('agy:bg.db', { background: true }));
  lt.sessions.set('agy:idle.db', makeSession('agy:idle.db', { background: false }));

  // 45 minutes later (> 30 min idle limit): idle session is reaped, background session survives.
  lt.reap(1000 + 45 * 60000);
  assert.deepEqual(killed, ['agy:idle.db']);
  assert.equal(lt.sessions.has('agy:bg.db'), true);
  assert.equal(lt.sessions.has('agy:idle.db'), false);
  lt.close();
});
