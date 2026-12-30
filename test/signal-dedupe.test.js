'use strict';
// Unit & storage compaction tests for signal-dedupe.js (design/126).
// Verifies canonical deduplication across Slack, GitHub, Email, Linear, Jira,
// Calendar, Drive, and rolling notifications (Android/Desktop/Web), plus
// retroactive compaction on pure arrays, personal signals-store, and team-signals-store.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const D = require('../signal-dedupe.js');
const { createTeamSignalsStore } = require('../team-signals-store.js');
const signalsStore = require('../signals-store.js');

test('Slack canonical dedupe collapses webhook, poll, connector, and ts-precision variants while preserving thread replies', () => {
  const fromPoll = {
    source: 'slack',
    connectorId: 'tcon_poll1',
    account: 'Acme',
    channel: 'Acme · #incidents',
    channelOrRepo: '#incidents',
    url: 'https://acme.slack.com/archives/C01INCIDENT/p1735550000123400',
    dedupeKey: 'slack:con_old:C01INCIDENT:1735550000.1234',
    raw: { teamId: 'T01ACME', channelId: 'C01INCIDENT', ts: '1735550000.1234' },
  };
  const fromWebhook = {
    source: 'slack',
    connectorId: 'tcon_hook2',
    account: 'Acme',
    channel: 'Acme · #incidents',
    url: 'https://app.slack.com/archives/C01INCIDENT/p1735550000123400',
    raw: { team_id: 'T01ACME', channel_id: 'C01INCIDENT', ts: '1735550000.123400', via: 'webhook' },
  };
  const fromUrlOnly = {
    source: 'slack',
    account: 'T01ACME',
    url: 'https://acme.slack.com/archives/C01INCIDENT/p1735550000123400',
  };
  const threadReply = {
    source: 'slack',
    connectorId: 'tcon_poll1',
    account: 'Acme',
    channel: 'Acme · #incidents',
    raw: { teamId: 'T01ACME', channelId: 'C01INCIDENT', ts: '1735550099.555500', threadTs: '1735550000.123400' },
  };

  const kPoll = D.canonicalDedupeKey(fromPoll);
  const kHook = D.canonicalDedupeKey(fromWebhook);
  const kUrl = D.canonicalDedupeKey(fromUrlOnly);
  const kReply = D.canonicalDedupeKey(threadReply);

  assert.equal(kPoll, 'canon:slack:t01acme:C01INCIDENT:1735550000.123400');
  assert.equal(kHook, kPoll, 'webhook and poll must share exact canonical key');
  assert.equal(kUrl, kPoll, 'permalink URL extraction must share exact canonical key');
  assert.notEqual(kReply, kPoll, 'distinct reply in same Slack thread MUST stay distinct');
});

test('GitHub canonical dedupe strips updated_at & relative age drift while separating comments and CI attempts', () => {
  const notifT1 = {
    source: 'github',
    channel: 'acme/web',
    title: 'PR #42 (acme/web): Fix auth race · 2 minutes ago',
    url: 'https://github.com/acme/web/pull/42',
    dedupeKey: 'gh:notif:9876:2026-12-30T10:00:00Z',
    raw: { repo: 'acme/web', githubKind: 'notification' },
  };
  const notifT2 = {
    source: 'github',
    channel: 'acme/web',
    title: 'PR #42 (acme/web): Fix auth race · Updated 18 minutes ago',
    url: 'https://github.com/acme/web/pull/42',
    dedupeKey: 'gh:notif:9876:2026-12-30T10:18:00Z',
    raw: { repo: 'acme/web', githubKind: 'notification' },
  };
  const prPoll = {
    source: 'github',
    channel: 'acme/web',
    title: 'PR #42 (acme/web): Fix auth race',
    url: 'https://github.com/acme/web/pull/42',
    raw: { repo: 'acme/web', githubKind: 'pr', number: 42 },
  };
  const comment1 = {
    source: 'github',
    channel: 'acme/web',
    url: 'https://github.com/acme/web/pull/42#issuecomment-5551',
    raw: { repo: 'acme/web', githubKind: 'comment', number: 42, commentId: 5551 },
  };
  const comment2 = {
    source: 'github',
    channel: 'acme/web',
    url: 'https://github.com/acme/web/pull/42#issuecomment-5552',
    raw: { repo: 'acme/web', githubKind: 'comment', number: 42, commentId: 5552 },
  };
  const ciAttempt1Poll = {
    source: 'github',
    channel: 'acme/web',
    url: 'https://github.com/acme/web/actions/runs/777123',
    dedupeKey: 'gh:ci:777123:1:failure',
    raw: { repo: 'acme/web', githubKind: 'ci_failure', runId: 777123, runAttempt: 1 },
  };
  const ciAttempt1Hook = {
    source: 'github',
    channel: 'acme/web',
    url: 'https://github.com/acme/web/actions/runs/777123',
    raw: { repo: 'acme/web', githubKind: 'ci_failure', runId: 777123, runAttempt: 1, via: 'webhook' },
  };
  const ciAttempt2 = {
    source: 'github',
    channel: 'acme/web',
    url: 'https://github.com/acme/web/actions/runs/777123',
    raw: { repo: 'acme/web', githubKind: 'ci_failure', runId: 777123, runAttempt: 2 },
  };

  assert.equal(D.canonicalDedupeKey(notifT1), 'canon:github:acme/web:pr:42');
  assert.equal(D.canonicalDedupeKey(notifT2), 'canon:github:acme/web:pr:42');
  assert.equal(D.canonicalDedupeKey(prPoll), 'canon:github:acme/web:pr:42');
  assert.equal(D.canonicalDedupeKey(comment1), 'canon:github:acme/web:comment:5551');
  assert.notEqual(D.canonicalDedupeKey(comment1), D.canonicalDedupeKey(comment2));
  assert.equal(D.canonicalDedupeKey(ciAttempt1Poll), D.canonicalDedupeKey(ciAttempt1Hook));
  assert.notEqual(D.canonicalDedupeKey(ciAttempt1Poll), D.canonicalDedupeKey(ciAttempt2));

  // Volatile relative text stripping check
  assert.equal(D.stripVolatileText('Issue updated 5 minutes ago · 2h'), 'Issue');
  assert.equal(D.stripVolatileText('[3] @alice mentioned you (2 unread) just now'), '@alice mentioned you');
});

test('Email, Linear & Jira canonical dedupe collapses cross-connector duplicates while keeping replies distinct', () => {
  const imapEmail = {
    source: 'email',
    account: 'support@acme.com',
    title: 'Billing crash on checkout',
    dedupeKey: 'imap:con1:INBOX:77:101',
    raw: { messageId: '<Msg-XYZ-123@mail.customer.com>' },
  };
  const gmailEmail = {
    source: 'email',
    account: 'support@acme.com',
    title: 'Billing crash on checkout',
    dedupeKey: 'gmail:con2:18fa01b2',
    raw: { gmailId: '18fa01b2', messageId: '  <msg-xyz-123@mail.customer.com> ' },
  };
  const graphEmail = {
    source: 'email',
    account: 'support@acme.com',
    title: 'Billing crash on checkout',
    raw: { graphId: 'AAMkAD123', internetMessageId: '<MSG-XYZ-123@mail.customer.com>' },
  };
  const replyEmail = {
    source: 'email',
    account: 'support@acme.com',
    title: 'Re: Billing crash on checkout',
    raw: { messageId: '<msg-xyz-124@mail.customer.com>' },
  };

  assert.equal(D.canonicalDedupeKey(imapEmail), D.canonicalDedupeKey(gmailEmail));
  assert.equal(D.canonicalDedupeKey(gmailEmail), D.canonicalDedupeKey(graphEmail));
  assert.notEqual(D.canonicalDedupeKey(imapEmail), D.canonicalDedupeKey(replyEmail));

  // Linear issue poll vs webhook + distinct comment
  const linPoll = { source: 'linear', channel: 'Linear · ENG', raw: { teamKey: 'ENG', identifier: 'ENG-142', issueId: 'uuid-1' } };
  const linHook = { source: 'linear', url: 'https://linear.app/acme/issue/ENG-142/fix-bug', raw: { teamKey: 'ENG', identifier: 'ENG-142', via: 'webhook' } };
  const linComment = { source: 'linear', raw: { teamKey: 'ENG', identifier: 'ENG-142', commentId: 'cmt-99' } };
  assert.equal(D.canonicalDedupeKey(linPoll), D.canonicalDedupeKey(linHook));
  assert.notEqual(D.canonicalDedupeKey(linPoll), D.canonicalDedupeKey(linComment));

  // Jira issue + comment
  const jiraIssue = { source: 'jira', title: 'OPS-55: Disk full', raw: { projectKey: 'OPS', issueKey: 'OPS-55' } };
  const jiraComment = { source: 'jira', title: 'Comment on OPS-55', raw: { projectKey: 'OPS', issueKey: 'OPS-55', commentId: '1009' } };
  assert.equal(D.canonicalDedupeKey(jiraIssue), 'canon:jira:ops:ops-55');
  assert.equal(D.canonicalDedupeKey(jiraComment), 'canon:jira:ops:ops-55:comment:1009');
});

test('Rolling notifications collapse changing ages & counts within window without dropping distinct messages', () => {
  const n1 = {
    id: 'sig_roll_1',
    source: 'android',
    channel: 'X',
    sender: 'X',
    ts: '2026-12-30T10:28:00.000Z',
    title: '@alice and 2 others liked your post · 2m ago',
    body: 'New voice diarization thread',
  };
  const n2 = {
    id: 'sig_roll_2',
    source: 'android',
    channel: 'X',
    sender: 'X',
    ts: '2026-12-30T10:33:00.000Z', // crosses the 10:30 clock boundary!
    title: '@alice and 5 others liked your post · 7m ago',
    body: 'New voice diarization thread',
  };
  const distinct = {
    id: 'sig_roll_3',
    source: 'android',
    channel: 'X',
    sender: 'X',
    ts: '2026-12-30T10:34:00.000Z',
    title: '@bob replied to your architecture post',
    body: 'Have you benchmarked SQLite WAL contention under 50 concurrent writers?',
  };

  assert.equal(D.areRollingDuplicates(n1, n2), true, 'changing age & like count within 30m must collapse');
  assert.equal(D.areRollingDuplicates(n1, distinct), false, 'genuinely distinct reply must NEVER collapse');
});

test('compactDuplicates cleans retroactive duplicates in team-signals-store and personal signals-store safely', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-dedupe-compact-'));
  try {
    // 1. Pure array compaction: merges duplicates, preserves distinct replies & unions projects
    const arrResult = await D.compactDuplicates([
      {
        id: 'sig_a1', source: 'github', channel: 'acme/api', ts: '2026-12-30T10:00:00Z',
        title: 'Issue #9: Timeout · 1m ago', body: 'short', url: 'https://github.com/acme/api/issues/9',
        dedupeKey: 'gh:notif:9:2026-12-30T10:00:00Z', projects: ['api'], allowedGroups: ['eng'],
      },
      {
        id: 'sig_a2', source: 'github', channel: 'acme/api', ts: '2026-12-30T10:05:00Z',
        title: 'Issue #9: Timeout · 6m ago', body: 'Much richer issue description with stack trace and reproduction steps.',
        url: 'https://github.com/acme/api/issues/9',
        dedupeKey: 'gh:notif:9:2026-12-30T10:05:00Z', projects: ['core'], allowedGroups: ['oncall'],
      },
      {
        id: 'sig_a3', source: 'github', channel: 'acme/api', ts: '2026-12-30T10:06:00Z',
        title: 'Comment on Issue #9', body: 'I reproduced this on staging.',
        url: 'https://github.com/acme/api/issues/9#issuecomment-801',
        raw: { repo: 'acme/api', commentId: 801 }, projects: ['api'],
      },
    ]);
    assert.equal(arrResult.scanned, 3);
    assert.equal(arrResult.duplicateGroups, 1);
    assert.equal(arrResult.removed, 1);
    assert.equal(arrResult.kept, 2);
    const mergedIssue = arrResult.items.find(s => s.id === 'sig_a2');
    assert.ok(mergedIssue, 'richer body row should survive');
    assert.ok(mergedIssue.projects.includes('api') && mergedIssue.projects.includes('core'), 'projects unioned');
    assert.ok(mergedIssue.allowedGroups.includes('eng') && mergedIssue.allowedGroups.includes('oncall'), 'groups unioned');
    assert.ok(arrResult.items.some(s => s.id === 'sig_a3'), 'distinct comment preserved');

    // 2. Real personal signals-store retroactive compaction (legacy duplicate rows with old dedupe keys)
    const personalDir = path.join(tmp, 'personal');
    signalsStore.ingest(personalDir, [
      {
        id: 'sig_p000001', source: 'slack', account: 'bigspin', channel: 'Bigspin · #dev',
        ts: '2026-12-30T09:00:00Z', sender: 'Alice', title: 'Deploy v2', body: 'Deploying v2',
        dedupeKey: 'slack:con_1:C1234567:1735550000.1234',
        raw: { team: 'bigspin', channelId: 'C1234567', ts: '1735550000.1234' },
      },
      {
        id: 'sig_p000002', source: 'slack', account: 'bigspin', channel: 'Bigspin · #dev',
        ts: '2026-12-30T09:00:00Z', sender: 'Alice', title: 'Deploy v2', body: 'Deploying v2 to production with migration notes',
        dedupeKey: 'slack:con_2:C1234567:1735550000.123400',
        raw: { team: 'bigspin', channelId: 'C1234567', ts: '1735550000.123400' },
      },
      {
        id: 'sig_p000003', source: 'slack', account: 'bigspin', channel: 'Bigspin · #dev',
        ts: '2026-12-30T09:02:00Z', sender: 'Bob', title: 'Reply: LGTM', body: 'Looks healthy in Grafana',
        dedupeKey: 'slack:con_1:C1234567:1735550120.000000',
        raw: { team: 'bigspin', channelId: 'C1234567', ts: '1735550120.000000', threadTs: '1735550000.123400' },
      },
    ]);
    assert.equal(signalsStore.list(personalDir).length, 3);

    const personalAdapter = {
      listAll: () => signalsStore.list(personalDir, { limit: 500, includeArchived: true }),
      update: (id, patch) => signalsStore.update(personalDir, id, patch),
      remove: id => signalsStore.remove(personalDir, id),
    };
    const dry = await D.compactDuplicates(personalAdapter, { dryRun: true });
    assert.equal(dry.removed, 1);
    assert.equal(signalsStore.list(personalDir).length, 3, 'dryRun must not delete rows');

    const compacted = await D.compactDuplicates(personalAdapter, { dryRun: false });
    assert.equal(compacted.removed, 1);
    assert.equal(compacted.kept, 2);
    assert.equal(signalsStore.list(personalDir).length, 2, 'duplicate Slack message merged, distinct reply kept');
    signalsStore.closeDb(personalDir);

    // 3. Team signals store canonical ingest deduplication
    const teamStore = createTeamSignalsStore({ dataDir: path.join(tmp, 'data') });
    try {
      const r = teamStore.ingestTeamSignals([
        {
          source: 'github', channelOrRepo: 'acme/web', url: 'https://github.com/acme/web/pull/7',
          title: 'PR #7: Update deps · 1m ago', body: 'Deps bump', raw: { repo: 'acme/web', number: 7, githubKind: 'pr' },
        },
        {
          source: 'github', channelOrRepo: 'acme/web', url: 'https://github.com/acme/web/pull/7',
          title: 'PR #7: Update deps · 10m ago', body: 'Deps bump', dedupeKey: 'gh:notif:999:2026-12-30T10:10:00Z',
          raw: { repo: 'acme/web', githubKind: 'notification' },
        },
      ]);
      assert.equal(r.insertedCount, 1);
      assert.equal(r.skipped, 1);
    } finally {
      teamStore.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
