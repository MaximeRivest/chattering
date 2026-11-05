'use strict';
// record-projects.js: a record's projects follow its conversations now, and
// who may read it follows who may read them.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createRecordProjects, noteHeader } = require('../record-projects.js');

function world() {
  const index = { k1: { p: 'alpha' }, k2: { p: 'alpha' }, k3: { p: 'beta' }, k4: { p: 'gamma' } };
  const epics = {
    e1: { sessionIds: ['k1', 'k2', 'k3'] },        // mostly alpha, a bit of beta
    e2: { sessionIds: ['k4'] },
    e3: { sessionIds: ['k1', 'gone'] },            // one conversation deleted
  };
  const rp = createRecordProjects({
    index: () => index, epics: () => epics, sep: '/',
    projectOf: k => (index[k] ? index[k].p : null),
    projectOfDir: dir => (/\/Projects\/([^/]+)/.exec(dir) || [])[1] || null,
    projectOfMemorySlug: slug => ({ 'alpha-1234': 'alpha', 'beta-5678': 'beta' })[slug] || null,
    memorySlugOf: p => ({ alpha: 'alpha-1234', beta: 'beta-5678' })[p] || p + '-0000',
  });
  rp.learn('2026-10-01-a.md', '# A\n\n- **Directory:** `/home/m/Projects/alpha`\n- **Date:** x\n- **Session:** k2\n\nbody');
  rp.learn('2026-10-02-orphan.md', '# Orphan\n\n- **Directory:** `/home/m/Projects/beta`\n- **Session:** deleted-key\n');
  rp.learn('2026-10-03-hand.md', '# Written by hand\n\nno header');
  return { index, epics, rp };
}

test('a note names the conversation it came from', () => {
  assert.deepEqual(noteHeader('# T\n\n- **Directory:** `/x/Projects/p`\n- **Session:** pi:abc/def.jsonl\n'), { session: 'pi:abc/def.jsonl', dir: '/x/Projects/p' });
  assert.deepEqual(noteHeader('# T\n- **Session id (Chattering):** `claude:k`\n'), { session: 'claude:k', dir: null });
  assert.equal(noteHeader('# T\n\nnothing'), null);
  // Only the header counts: a quoted header deep in the body does not.
  assert.equal(noteHeader('# T\n' + 'x\n'.repeat(60) + '- **Session:** late\n'), null);
});

test('projects: memory by folder, epics by their conversations (main one first), notes by theirs', () => {
  const { rp, index } = world();
  assert.deepEqual(rp.of('projects/alpha-1234/intent.md').projects, ['alpha']);
  assert.deepEqual(rp.of('projects/alpha-1234/areas/x/intent.md').projects, ['alpha']);
  assert.deepEqual(rp.of('epics/e1.md').projects, ['alpha', 'beta']);
  assert.deepEqual(rp.of('epics/e1-mem/overview.md').projects, ['alpha', 'beta']);
  assert.equal(rp.of('epics/e1-mem/overview.md').epicId, 'e1');
  assert.deepEqual(rp.of('2026-10-01-a.md').projects, ['alpha']);
  // Its conversation is gone: the folder it ran in still says.
  assert.deepEqual(rp.of('2026-10-02-orphan.md').projects, ['beta']);
  assert.deepEqual(rp.of('2026-10-03-hand.md').projects, []);
  assert.deepEqual(rp.of('epics/unknown.md').projects, []);
  // Asked now, not stored: a conversation that moves takes its records along.
  index.k2.p = 'beta';
  assert.deepEqual(rp.of('2026-10-01-a.md').projects, ['beta']);
  assert.deepEqual(rp.of('epics/e1.md').projects, ['beta', 'alpha']);
});

test('a project\u2019s records, as the index matches them', () => {
  const { rp, epics } = world();
  const a = rp.docsOf('alpha');
  assert.deepEqual(a.prefixes.sort(), ['epics/e1-mem/', 'epics/e3-mem/', 'projects/alpha-1234/']);
  assert.deepEqual(a.files.sort(), ['2026-10-01-a.md', 'epics/e1.md', 'epics/e3.md']);
  assert.deepEqual(rp.docsOf('gamma').files, ['epics/e2.md']);
  // An epic given a conversation of another project joins it.
  epics.e2.sessionIds.push('k1');
  assert.ok(rp.docsOf('alpha').files.includes('epics/e2.md'));
  rp.forget('2026-10-01-a.md');
  assert.ok(!rp.docsOf('alpha').files.includes('2026-10-01-a.md'));
});

test('who may read a record: whoever may read everything it was made from', () => {
  const { rp } = world();
  const as = (keys, projects) => ({ seesAll: false, keyVisible: k => keys.includes(k), projectVisible: p => projects.includes(p) });
  const all = { seesAll: true, keyVisible: () => false, projectVisible: () => false };
  const lilly = as(['k1', 'k2'], ['alpha']);
  assert.equal(rp.visible('projects/alpha-1234/intent.md', lilly), true);
  assert.equal(rp.visible('projects/beta-5678/intent.md', lilly), false);
  assert.equal(rp.visible('2026-10-01-a.md', lilly), true);
  // An epic needs every one of its conversations: e1 also tells k3's story.
  assert.equal(rp.visible('epics/e1.md', lilly), false);
  assert.equal(rp.visible('epics/e1-mem/intent.md', lilly), false);
  assert.equal(rp.visible('epics/e1.md', as(['k1', 'k2', 'k3'], [])), true);
  // Sources not all known here (a deleted conversation, a hand-written
  // note, an unknown memory folder): for those who see all only.
  assert.equal(rp.visible('epics/e3.md', as(['k1', 'gone'], [])), false);
  assert.equal(rp.visible('2026-10-02-orphan.md', as([], ['beta'])), false);
  assert.equal(rp.visible('2026-10-03-hand.md', lilly), false);
  assert.equal(rp.visible('projects/nobody-9999/intent.md', as([], ['nobody'])), false);
  assert.equal(rp.visible('mirrors/peer/x.md', lilly), false);
  for (const f of ['epics/e3.md', '2026-10-03-hand.md', 'projects/nobody-9999/intent.md']) assert.equal(rp.visible(f, all), true);
});

test('a found record says its projects, the one asked about first', () => {
  const { rp } = world();
  const g = rp.place({ kind: 'epic', file: 'epics/e1.md' }, 'beta');
  assert.deepEqual(g.projects, ['alpha', 'beta']);
  assert.equal(g.project, 'beta');
  assert.equal(rp.place({ kind: 'epic', file: 'epics/e1.md' }, 'gamma').project, 'alpha');
  const conv = { kind: 'conversation', key: 'k1', project: 'alpha' };
  assert.equal(rp.place(conv, 'beta'), conv);
  assert.equal(conv.projects, undefined);
});
