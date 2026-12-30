'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const R = require('../agentread.js');

test('fresh state guards with since = now', () => {
  const s = R.createState(1000);
  assert.equal(s.since, 1000);
  assert.equal(R.unreadAt(s, 'a', 900), 0, 'activity before since is read');
  assert.equal(R.unreadAt(s, 'a', 1100), 1100, 'activity after since is unread');
});

test('normalize drops junk and keeps valid numbers', () => {
  const s = R.normalize({ since: '5', read: { a: 10, b: 'x', '': 3 }, finished: { c: -1, d: 7 } }, 99);
  assert.deepEqual(s, { since: 5, read: { a: 10 }, finished: { d: 7 }, opened: {}, flagged: {}, dismissed: {}, pinned: {}, groups: {}, member: {} });
  assert.deepEqual(R.normalize(null, 42), { since: 42, read: {}, finished: {}, opened: {}, flagged: {}, dismissed: {}, pinned: {}, groups: {}, member: {} });
  const marks = R.normalize({ opened: { o: 2, p: 'no' }, flagged: { a: 3, b: 0 }, dismissed: { c: '9' }, pinned: { d: 4, '': 5 } }, 1);
  assert.deepEqual([marks.opened, marks.flagged, marks.dismissed, marks.pinned], [{ o: 2 }, { a: 3 }, { c: 9 }, { d: 4 }]);
});

test('markRead uses the server clock and clears the finish marker', () => {
  const s = R.createState(1000);
  R.markFinished(s, 'a', 5000);
  assert.equal(R.unreadAt(s, 'a', 1200), 5000);
  // A device with a clock behind the server cannot leave the reply unread.
  const delta = R.markRead(s, 'a', { now: 2000, mtimeMs: 1200 });
  assert.deepEqual(delta, { read: { a: 5000 } });
  assert.equal('a' in s.finished, false);
  assert.equal(R.unreadAt(s, 'a', 1200), 0);
});

test('markRead never moves a read backwards and reports no change when idle', () => {
  const s = R.createState(1000);
  R.markRead(s, 'a', { now: 9000 });
  assert.equal(R.markRead(s, 'a', { now: 3000 }), null);
  assert.equal(s.read.a, 9000);
});

test('a later reply after a read is unread again on every device', () => {
  const s = R.createState(1000);
  R.markRead(s, 'a', { now: 2000, mtimeMs: 1500 });
  assert.equal(R.unreadAt(s, 'a', 1500), 0);
  assert.equal(R.unreadAt(s, 'a', 2500), 2500, 'new mtime after the read');
  R.markFinished(s, 'a', 2600);
  assert.equal(R.unreadAt(s, 'a', 1500), 2600, 'a finish with no file change still counts');
});

test('markFinished keeps the newest time and reports no change otherwise', () => {
  const s = R.createState(1000);
  assert.deepEqual(R.markFinished(s, 'a', 3000), { finished: { a: 3000 } });
  assert.equal(R.markFinished(s, 'a', 2500), null);
  assert.equal(R.markFinished(s, '', 2500), null);
});

test('import keeps original read times and takes the earliest since', () => {
  const s = R.createState(5000);
  const delta = R.importState(s, { since: 3000, read: { a: 3500, b: 100 }, finished: { c: 4000 } });
  assert.deepEqual(delta, { since: 3000, read: { a: 3500, b: 100 }, finished: { c: 4000 } });
  assert.equal(s.since, 3000);
  // A read at 3500 must NOT hide a reply at 4500 (a naive "read now" would).
  assert.equal(R.unreadAt(s, 'a', 4500), 4500);
  assert.equal(R.unreadAt(s, 'a', 3400), 0);
  assert.equal(R.unreadAt(s, 'c', 0), 4000);
});

test('import from a second device merges by max and ignores covered finishes', () => {
  const s = R.createState(5000);
  R.importState(s, { since: 3000, read: { a: 3500 } });
  const delta = R.importState(s, { since: 4000, read: { a: 3000, b: 4200 }, finished: { a: 3400 } });
  assert.deepEqual(delta, { read: { b: 4200 }, finished: {} });
  assert.equal(s.since, 3000, 'later since does not raise the guard');
  assert.equal(s.read.a, 3500, 'older read does not lower the newer one');
  assert.equal('a' in s.finished, false, 'finish before the read is not activity');
  assert.equal(R.importState(s, { since: 3000, read: { a: 3500 } }), null, 'no-op import reports null');
});

test('mark unread beats the since guard and any later read lifts it', () => {
  const s = R.createState(5000);
  assert.equal(R.unreadAt(s, 'old', 1000), 0, 'older than the guard: read');
  assert.deepEqual(R.markUnread(s, 'old', { now: 6000 }), { flagged: { old: 6000 }, opened: { old: 6000 } });
  assert.equal(R.unreadAt(s, 'old', 1000), 6000, 'flagged: unread, sorted at the flag time');
  const delta = R.markRead(s, 'old', { now: 7000, mtimeMs: 1000 });
  assert.deepEqual(delta, { read: { old: 7000 }, flagged: { old: 0 } });
  assert.equal(R.unreadAt(s, 'old', 1000), 0);
  assert.equal('old' in s.flagged, false);
});

test('mark unread lands after a read stamped in the future', () => {
  const s = R.createState(1000);
  R.markRead(s, 'a', { now: 2000, mtimeMs: 9000 }); // a skewed mtime pushed the read forward
  R.markUnread(s, 'a', { now: 3000 });
  assert.equal(s.flagged.a, 9001);
  assert.equal(R.unreadAt(s, 'a', 9000), 9001);
});

test('a close hides until newer activity arrives, touches nothing else, and restores exactly', () => {
  const s = R.createState(1000);
  R.markFinished(s, 'a', 3000);
  assert.equal(R.unreadAt(s, 'a', 2000), 3000);
  const delta = R.dismiss(s, 'a', { now: 2500, mtimeMs: 2000 });
  assert.deepEqual(delta, { dismissed: { a: 3000 } }, 'the closing time follows the clock rule: not below the finish');
  assert.equal(R.unreadAt(s, 'a', 2000), 3000, 'closing does not read');
  assert.equal(R.isDismissed(s, 'a', 2000), true);
  assert.equal(R.dismiss(s, 'a', { now: 2600, mtimeMs: 2000 }), null, 'closing again changes nothing');
  assert.equal(R.isDismissed(s, 'a', 4500), false, 'a newer transcript write brings it back');
  assert.equal(R.unreadAt(s, 'a', 4500), 4500, '...as unread');
  assert.deepEqual(R.restore(s, 'a'), { dismissed: { a: 0 } }, 'undo removes the mark');
  assert.equal(R.restore(s, 'a'), null, 'nothing to undo twice');
  assert.equal(R.isDismissed(s, 'a', 2000), false);
  assert.equal(R.unreadAt(s, 'a', 2000), 3000, 'back exactly as it was: still unread');
  R.dismiss(s, 'a', { now: 5000, mtimeMs: 2000 });
  R.markFinished(s, 'a', 5200);
  assert.equal(R.isDismissed(s, 'a', 2000), false, 'a newer finish brings it back too');
});

test('mark unread cancels a close; a close after a flag hides it', () => {
  const s = R.createState(1000);
  R.open(s, 'a', 1500);
  R.dismiss(s, 'a', { now: 2000 });
  assert.deepEqual(R.markUnread(s, 'a', { now: 3000 }), { flagged: { a: 3000 }, dismissed: { a: 0 } });
  assert.equal(R.isDismissed(s, 'a', 0), false);
  assert.equal(R.unreadAt(s, 'a', 0), 3000);
  const delta = R.dismiss(s, 'a', { now: 4000 });
  assert.deepEqual(delta, { dismissed: { a: 4000 } }, 'the flag is left alone');
  assert.equal(R.unreadAt(s, 'a', 0), 3000, 'still flagged unread underneath, at the flag\'s own time...');
  assert.equal(R.isDismissed(s, 'a', 0), true, '...but closed, so not listed');
  R.restore(s, 'a');
  assert.equal(R.unreadAt(s, 'a', 0), 3000, 'undo: the flag is intact');
});

// design/59: the side list holds what a person opened, until closed.
test('the list starts empty; opening lists, closing hides, a later reply brings it back', () => {
  const s = R.createState(1000);
  assert.equal(R.isListed(s, 'a', 5000), false, 'activity alone never lists a conversation');
  assert.deepEqual(R.open(s, 'a', 2000), { opened: { a: 2000 } });
  assert.equal(R.open(s, 'a', 2500), null, 'opening again changes nothing');
  assert.equal(s.opened.a, 2000, 'the first opening time is kept');
  assert.equal(R.isListed(s, 'a', 1500), true);
  const closed = R.dismiss(s, 'a', { now: 3000, mtimeMs: 1500 });
  assert.deepEqual(closed, { dismissed: { a: 3000 } });
  assert.equal(R.isListed(s, 'a', 1500), false, 'closed: off the list');
  assert.equal(s.opened.a, 2000, 'closing keeps the opened mark');
  assert.equal(R.isListed(s, 'a', 3500), true, 'a newer transcript write lists it again');
  assert.equal(R.unreadAt(s, 'a', 3500), 3500, '...as unread');
  R.dismiss(s, 'a', { now: 4000, mtimeMs: 3500 });
  assert.equal(R.isListed(s, 'a', 3500), false);
  assert.deepEqual(R.open(s, 'a', 4500), { dismissed: { a: 0 } }, 'opening a closed conversation lists it again');
  assert.equal(R.isListed(s, 'a', 3500), true);
});

test('mark unread lists a conversation nobody opened', () => {
  const s = R.createState(1000);
  assert.deepEqual(R.markUnread(s, 'b', { now: 2000 }), { flagged: { b: 2000 }, opened: { b: 2000 } });
  assert.equal(R.isListed(s, 'b', 0), true);
  assert.equal(R.markUnread(s, 'b', { now: 2100 }).opened, undefined, 'already listed: no opened delta');
});

test('pins keep pin order and report no change when idle', () => {
  const s = R.createState(1000);
  assert.deepEqual(R.setPinned(s, 'a', true, 2000), { pinned: { a: 2000 }, opened: { a: 2000 } }, 'a pin lists it');
  assert.equal(R.isListed(s, 'a', 0), true);
  assert.equal(R.setPinned(s, 'a', true, 2500), null, 'already pinned');
  R.setPinned(s, 'b', true, 3000);
  assert.deepEqual(R.pinnedKeys(s), ['b', 'a'], 'newest pin first');
  assert.deepEqual(R.setPinned(s, 'a', false), { pinned: { a: 0 } });
  assert.equal(R.setPinned(s, 'a', false), null);
  assert.deepEqual(R.pinnedKeys(s), ['b']);
});

test('applyDelta mirrors the server on a browser copy, 0 removes a mark', () => {
  const local = R.createState(1000);
  const server = R.createState(1000);
  R.applyDelta(local, R.setPinned(server, 'a', true, 2000));
  R.applyDelta(local, R.open(server, 'd', 2050));
  R.applyDelta(local, R.markUnread(server, 'b', { now: 2100 }));
  R.applyDelta(local, R.markFinished(server, 'c', 2200));
  assert.deepEqual(local, server);
  R.applyDelta(local, R.setPinned(server, 'a', false));
  R.applyDelta(local, R.markRead(server, 'b', { now: 2300 }));
  R.applyDelta(local, R.dismiss(server, 'c', { now: 2400 }));
  R.applyDelta(local, R.dismiss(server, 'd', { now: 2500 }));
  R.applyDelta(local, R.open(server, 'd', 2600));
  assert.deepEqual(local, server);
  assert.equal(local.opened.d, 2050);
  assert.equal('d' in local.dismissed, false);
  assert.deepEqual(local.pinned, {});
  assert.deepEqual(local.flagged, {});
  assert.equal(local.dismissed.c, 2400);
});

// design/96: named groups in the side list.
test('groups: one change creates a group and fills it; updates carry only what changed', () => {
  const s = R.createState(1000);
  const d = R.applyGroups(s, { groups: { gLater1: { name: '  Later  ', order: 0 } }, member: { a: 'gLater1', b: 'gLater1' } });
  assert.deepEqual(d, { groups: { gLater1: { name: 'Later', order: 0, folded: false } }, member: { a: 'gLater1', b: 'gLater1' } });
  // A fold from one device keeps a rename from another.
  R.applyGroups(s, { groups: { gLater1: { name: 'Back burner' } } });
  const fold = R.applyGroups(s, { groups: { gLater1: { folded: true } } });
  assert.deepEqual(fold.groups.gLater1, { name: 'Back burner', order: 0, folded: true });
  assert.equal(R.applyGroups(s, { groups: { gLater1: { folded: true } } }), null, 'no change, no delta');
  // A new group needs a name; bad ids and members of unknown groups are refused.
  assert.equal(R.applyGroups(s, { groups: { gNoName: { order: 1 } }, member: { c: 'gNoName' } }), null);
  assert.equal(R.applyGroups(s, { groups: { 'bad id': { name: 'x' } } }), null);
  assert.equal(R.applyGroups(s, { member: { c: 'gMissing' } }), null);
  assert.equal(R.applyGroups(s, { groups: { gLong01: { name: 'x'.repeat(200) } }, member: { c: 'gLong01' } }).groups.gLong01.name.length, R.GROUP_NAME_MAX);
});

test('groups: taking the last conversation out removes the group; removing a group frees its conversations', () => {
  const s = R.createState(1000);
  R.applyGroups(s, { groups: { gOne01: { name: 'One' }, gTwo01: { name: 'Two' } }, member: { a: 'gOne01', b: 'gTwo01', c: 'gTwo01' } });
  assert.deepEqual(R.applyGroups(s, { member: { a: '' } }), { groups: { gOne01: 0 }, member: { a: '' } });
  assert.deepEqual(R.applyGroups(s, { groups: { gTwo01: 0 } }), { groups: { gTwo01: 0 }, member: { b: '', c: '' } });
  assert.deepEqual(s.groups, {});
  assert.deepEqual(s.member, {});
  // Moving between groups in one change.
  R.applyGroups(s, { groups: { gA0001: { name: 'A' }, gB0001: { name: 'B' } }, member: { a: 'gA0001', b: 'gB0001' } });
  assert.deepEqual(R.applyGroups(s, { member: { b: 'gA0001' } }), { groups: { gB0001: 0 }, member: { b: 'gA0001' } });
});

test('groups: a close keeps the membership; long-closed memberships are let go', () => {
  const day = 24 * 3600 * 1000, now = 100 * day;
  const s = R.createState(1000);
  R.applyGroups(s, { groups: { gOld001: { name: 'Old' } }, member: { a: 'gOld001', b: 'gOld001' } });
  R.open(s, 'a', 2000); R.open(s, 'b', 2000);
  R.dismiss(s, 'a', { now: now - 40 * day });
  R.dismiss(s, 'b', { now: now - 2 * day });
  assert.equal(s.member.a, 'gOld001', 'closing keeps the group');
  const d = R.pruneGroups(s, { now, listed: key => R.isListed(s, key) });
  assert.deepEqual(d, { groups: {}, member: { a: '' } }, 'only the membership closed for more than 30 days goes');
  // A conversation closed long ago that replied since is listed: it stays.
  R.applyGroups(s, { member: { c: 'gOld001' } });
  s.dismissed.c = now - 40 * day;
  assert.equal(R.pruneGroups(s, { now, listed: () => true }), null);
});

test('groups: normalize drops broken entries; applyDelta mirrors the server', () => {
  const s = R.normalize({ since: 5, groups: { gGood01: { name: 'Good', order: 2, folded: true }, gEmpty1: { name: 'Nobody' }, x: { name: 'bad id' }, gNoNam1: {} }, member: { a: 'gGood01', b: 'gGone01', c: 7 } });
  assert.deepEqual(s.groups, { gGood01: { name: 'Good', order: 2, folded: true } });
  assert.deepEqual(s.member, { a: 'gGood01' });
  const copy = R.normalize(JSON.parse(JSON.stringify(s)));
  const d = R.applyGroups(s, { groups: { gNew001: { name: 'New', order: -1 } }, member: { a: 'gNew001', b: 'gNew001' } });
  R.applyDelta(copy, d);
  assert.deepEqual(copy.groups, s.groups);
  assert.deepEqual(copy.member, s.member);
});

test('migrateKey transfers open marks, pins, groups, and retires old key with applyDelta parity', () => {
  const s = R.createState(1000);
  R.open(s, 'pi:old', 2000);
  R.markRead(s, 'pi:old', { now: 2500 });
  R.setPinned(s, 'pi:old', true, 2600);
  R.applyGroups(s, { groups: { gWork01: { name: 'Work' } }, member: { 'pi:old': 'gWork01' } });
  const copy = R.normalize(JSON.parse(JSON.stringify(s)));
  const d = R.migrateKey(s, 'pi:old', 'v2:conv_1', { fromMtimeMs: 2200, toMtimeMs: 2400 });
  assert.ok(d, 'returns delta');
  assert.equal(R.isListed(s, 'v2:conv_1', 2400), true);
  assert.equal(R.isListed(s, 'pi:old', 2200), false);
  assert.equal('pi:old' in s.opened, false);
  assert.equal('pi:old' in s.read, false);
  assert.equal('pi:old' in s.pinned, false);
  assert.equal('pi:old' in s.member, false);
  assert.equal(s.pinned['v2:conv_1'], 2600);
  assert.equal(s.member['v2:conv_1'], 'gWork01');
  assert.equal(s.read['v2:conv_1'], 2500);
  R.applyDelta(copy, d);
  assert.deepEqual(copy, s, 'applyDelta reproduces migrated state bit-for-bit');
  assert.equal(R.migrateKey(s, 'pi:old', 'v2:conv_1', { fromMtimeMs: 2200, toMtimeMs: 2400 }), null, 'idempotent');
});

test('migrateKey keeps closed v1 conversations closed even when v2 mtimeMs is newer', () => {
  const s = R.createState(1000);
  R.open(s, 'pi:closed', 2000);
  R.dismiss(s, 'pi:closed', { now: 3000, mtimeMs: 2500 });
  assert.equal(R.isListed(s, 'pi:closed', 2500), false);
  const copy = R.normalize(JSON.parse(JSON.stringify(s)));
  const d = R.migrateKey(s, 'pi:closed', 'v2:conv_closed', { fromMtimeMs: 2500, toMtimeMs: 9000 });
  assert.ok(d);
  assert.equal(R.isListed(s, 'v2:conv_closed', 9000), false, 'closed chat must not reopen on migration');
  assert.equal(s.dismissed['v2:conv_closed'], 9000);
  assert.equal('pi:closed' in s.opened, false);
  assert.equal('pi:closed' in s.dismissed, false);
  R.applyDelta(copy, d);
  assert.deepEqual(copy, s);
});

test('migrateKey retires orphaned open v1 key without reopening an already-closed v2 conversation', () => {
  const s = R.createState(1000);
  // Orphaned v1 key left open from old buggy client migration, while v2 chat was explicitly closed.
  R.open(s, 'pi:orphan', 2000);
  R.open(s, 'v2:conv_2', 3000);
  R.dismiss(s, 'v2:conv_2', { now: 5000, mtimeMs: 4000 });
  const copy = R.normalize(JSON.parse(JSON.stringify(s)));
  const d = R.migrateKey(s, 'pi:orphan', 'v2:conv_2', { fromMtimeMs: 2000, toMtimeMs: 4000 });
  assert.ok(d);
  assert.equal(R.isListed(s, 'v2:conv_2', 4000), false, 'already-closed v2 stays closed');
  assert.equal('pi:orphan' in s.opened, false, 'orphaned v1 key is retired');
  R.applyDelta(copy, d);
  assert.deepEqual(copy, s);
});
