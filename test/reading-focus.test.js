'use strict';
// reading-focus.js: what the person read of the reply before, as a note at
// the end of their next message (design/112).
const test = require('node:test');
const assert = require('node:assert/strict');
const RF = require('../reading-focus.js');

// Parts of a reply, and lines the gaze reader's OCR gave for them on
// 12 November 2026 (as read: "AI" comes back "Al", lines are cut at the
// edges of what was read, other windows' text is mixed in).
const blocks = [
  { text: 'Decisions for you', heading: true },
  { text: 'Where the note goes: at the end of your message, not in the AI\u2019s hidden standing instructions. If it changed the instructions on every turn, the AI service couldn\u2019t reuse its saved copy of the conversation, and every reply would be slower and cost more.' },
  { text: 'Keeping it out of project memory: the summaries Chattering builds about your intent, and its automatic conversation titles, should ignore these notes.' },
  { text: 'Should I build it this way?' },
  { text: 'References', heading: true },
  { text: '[1] https://doi.org/10.1145/3025453.3025916 \u2014 Grusky 2017' },
];
const lines = [
  { text: '\u2022 Where the note goes: at the end of your message, not in the Al\'s hidden standing instruc', seconds: 1.4 },
  { text: 'instructions on every turn, the Al service couldn\'t reuse its saved copy of the conversati', seconds: 0.9 },
  { text: 'e goes: at the end of your message, not in the Al\'s hidden standing instructions. If it ch', seconds: 2.0 },
  { text: 'GB10 #0 94% \u00b7 2483 MHz \u00b7 63\u00b0C\u00b7 shared', seconds: 1.0 },
  { text: 'maxime (Channel) - Bigspin - Slack', seconds: 3.0 },
];

test('a line read off the screen goes to the part that holds it, whatever OCR did to it', () => {
  const eyes = RF.attribute(blocks, lines);
  assert.ok(Math.abs(eyes[1] - 4.3) < 1e-9, 'all three lines of the first part: ' + eyes[1]);
  assert.deepEqual(eyes.filter((s, i) => i !== 1), [0, 0, 0, 0, 0], 'other windows match nothing');
});

test('text repeated in two parts is shared between them', () => {
  const twice = [{ text: 'The same sentence about calibration dots appears here.' }, { text: 'The same sentence about calibration dots appears here.' }];
  assert.deepEqual(RF.attribute(twice, [{ text: 'The same sentence about calibration dots', seconds: 2 }]), [1, 1]);
});

test('levels: read, skimmed, looked past, never on screen; headings have none', () => {
  const view = [0, 20, 20, 0, 0, 0];
  const eyes = [0, 10, 1.5, 0, 0, 0];
  assert.deepEqual(RF.assess(blocks, view, eyes), [null, 'read', 'skimmed', 'unseen', null, 'unseen']);
  assert.deepEqual(RF.assess(blocks, view, [0, 10, 0, 0, 0, 0]).slice(1, 3), ['read', 'missed']);
  // No tracker: only what the screen showed, said as such.
  assert.deepEqual(RF.assess(blocks, view, null), [null, 'shown', 'shown', 'unseen', null, 'unseen']);
});

test('the note: measured levels, whole sections by name, and the instruction; it splits back off', () => {
  const note = RF.noteText({ blocks, view: [0, 20, 20, 0, 0, 0], eyes: [0, 10, 0, 0, 0, 0], eyeSeconds: 10 });
  assert.match(note, /^<user-focus>\n/);
  assert.match(note, /Read: \u201cWhere the note goes: at the end\u2026\u201d\./);
  assert.match(note, /On screen, not looked at: \u201cKeeping it out of project memory: the\u2026\u201d\./);
  assert.match(note, /Never on screen: \u201cShould I build it this way\?\u201d; \u201c\[1\]/);
  assert.match(note, /Never mention this note/);
  const msg = 'why is it slow?\n\n' + note;
  const split = RF.splitNote(msg);
  assert.equal(split.text, 'why is it slow?');
  assert.equal(split.focus, note.replace(/^<user-focus>\n/, '').replace(/\n<\/user-focus>$/, ''));
});

test('a section read the same throughout is named by its heading', () => {
  const sec = [{ text: 'Options', heading: true }, { text: 'Report at passage level for now.' }, { text: 'Train your own model on sharper pictures.' }];
  const note = RF.noteText({ blocks: sec, view: [0, 0, 0], eyes: [0, 0, 0], eyeSeconds: 0 });
  assert.match(note, /Never on screen: section \u201cOptions\u201d \(2 parts\)\./);
});

test('only a note that ends the message is taken off; nothing measured, no note', () => {
  const quoted = 'here is the tag <user-focus>x</user-focus> in the middle, and more';
  assert.deepEqual(RF.splitNote(quoted), { text: quoted, focus: null });
  assert.deepEqual(RF.splitNote('plain'), { text: 'plain', focus: null });
  assert.equal(RF.noteText({ blocks: [{ text: 'Title', heading: true }], view: [5], eyes: null }), '');
});

test('the eyes count when the tracker saw them, even if it gave the camera away for a moment', () => {
  const lines = [{ text: 'x', seconds: 1 }];
  assert.equal(RF.eyesUsable({ tracking: { seconds_seen_well: 540, paused: true }, lines }), true);
  assert.equal(RF.eyesUsable({ tracking: { seconds_seen_well: 2 }, lines }), false);
  assert.equal(RF.eyesUsable({ loading: true, tracking: { seconds_seen_well: 540 }, lines: [] }), false);
  assert.equal(RF.eyesUsable(null), false);
});
