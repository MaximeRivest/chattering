'use strict';
// signal-dedupe.js — Cross-Source Canonical Deduplication & Hygiene Engine (design/126).
//
// Pure module: ZERO `fs` and ZERO `child_process` touches (100% disk-ratchet clean).
// Solves recurring duplicate-signal failure modes across BOTH team and personal lanes:
//   - Slack: collapses poll vs Events API webhook vs bot/thread re-polls onto
//     `canon:slack:<team>:<channelId>:<normalizedTs>` while preserving distinct replies.
//   - GitHub: collapses notifications, repo polls, and webhooks onto immutable IDs
//     (issue/PR number, comment ID, review ID, CI run+attempt), stripping volatile
//     `updated_at` timestamps and relative ages ("2 minutes ago").
//   - Email (Gmail / IMAP / Microsoft 365): normalizes RFC 5322 Message-ID, Gmail ID,
//     or Graph ID while preserving distinct replies in the same thread.
//   - Linear & Jira: immutable issue / comment keys without state-update spam.
//   - Calendar & Drive: stable event / file revision keys.
//   - Rolling notifications (Android, Desktop, X/Web): strips volatile relative ages
//     and collapses sliding-window near-duplicates without ever dropping distinct replies.
//   - Retroactive `compactDuplicates(store, opts)`: safely merges existing duplicate rows.

const crypto = require('node:crypto');

const ROLLING_SOURCES = new Set(['android', 'desktop', 'web']);
const DEFAULT_ROLLING_WINDOW_MS = 30 * 60 * 1000;
const DEFAULT_SIMILARITY_THRESHOLD = 0.85;

function sha256Hex(str, len = 24) {
  return crypto.createHash('sha256').update(String(str || ''), 'utf8').digest('hex').slice(0, len);
}

function normStr(v) {
  return String(v || '').normalize('NFKC').replace(/\0/g, '').trim();
}

function normLower(v) {
  return normStr(v).toLowerCase();
}

// Strip volatile relative time strings, ISO timestamps, and transient counters
// that cause identical notifications/events to look different across polls.
function stripVolatileText(text) {
  let s = normStr(text);
  if (!s) return '';
  // Remove ISO-8601 timestamps (e.g. 2026-12-30T10:24:00.000Z or 2026-12-30 10:24)
  s = s.replace(/\b\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?\b/gi, ' ');
  // Remove relative age expressions ("just now", "a moment ago", "2 minutes ago", "5h ago", "Updated 3d ago")
  s = s.replace(/\b(?:updated|edited|posted|sent|modified|created)?\s*(?:just\s+now|a\s+moment\s+ago|moments?\s+ago|less\s+than\s+a\s+minute\s+ago)\b/gi, ' ');
  s = s.replace(/\b(?:updated|edited|posted|sent|modified|created)?\s*(?:about\s+)?\d+\s*(?:s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|wk|wks|week|weeks|mo|mos|month|months|y|yr|yrs|year|years)\s+ago\b/gi, ' ');
  // Remove compact separator-prefixed ages ("· 5m", "• 2h", "| 12m", "— 3d", "(4m)")
  s = s.replace(/(?:[·•|—–-]\s*|\()\d+\s*(?:s|sec|m|min|h|hr|d|w)\b\)?/gi, ' ');
  // Remove trailing bare compact age token ("liked your post 5m")
  s = s.replace(/\s+\d+\s*(?:s|m|h|d|w)$/i, '');
  // Remove unread badge counters like "(3 unread)" or leading "[3] "
  s = s.replace(/^\s*\[\d+\]\s*/, '');
  s = s.replace(/\(\s*\d+\s+(?:unread|new)\s*\)/gi, ' ');
  // Collapse whitespace
  return s.replace(/\s+/g, ' ').trim();
}

// Normalize rolling notification text for similarity matching (also normalizes
// rolling aggregate counts like "3 new notifications" -> "<n> new notifications").
function normalizeRollingText(text) {
  let s = stripVolatileText(text).toLowerCase();
  s = s.replace(/\b\d+\s+(new\s+(?:messages?|notifications?|alerts?|likes?|replies?|comments?|emails?|items?))\b/g, '<n> $1');
  s = s.replace(/\b(?:and\s+)?\d+\s+others?\b/g, 'and <n> others');
  s = s.replace(/[^\p{L}\p{N}\s<>@#_-]+/gu, ' ');
  return s.replace(/\s+/g, ' ').trim();
}

function tokenizeNormalized(text) {
  const clean = normalizeRollingText(text);
  if (!clean) return new Set();
  const toks = clean.split(/\s+/).filter(Boolean);
  return new Set(toks);
}

// Dice / Jaccard hybrid token similarity for rolling notification updates.
function textSimilarity(a, b) {
  const normA = normalizeRollingText(a);
  const normB = normalizeRollingText(b);
  if (!normA && !normB) return 1;
  if (!normA || !normB) return 0;
  if (normA === normB) return 1;
  const setA = tokenizeNormalized(normA);
  const setB = tokenizeNormalized(normB);
  if (!setA.size || !setB.size) return 0;
  let inter = 0;
  for (const t of setA) if (setB.has(t)) inter++;
  const union = setA.size + setB.size - inter;
  return union > 0 ? inter / union : 0;
}

// ---- Per-Source Canonical Key Builders -------------------------------------

function normalizeSlackTs(rawTs) {
  const s = normStr(rawTs);
  if (!s) return '';
  const m = /^(\d{9,12})(?:\.(\d{1,6}))?$/.exec(s);
  if (!m) return '';
  const frac = (m[2] || '0').padEnd(6, '0').slice(0, 6);
  return `${m[1]}.${frac}`;
}

function extractSlackTs(sig) {
  const raw = sig.raw && typeof sig.raw === 'object' ? sig.raw : {};
  const candidates = [raw.ts, raw.messageTs, raw.message_ts, raw.eventTs, raw.event_ts];
  for (const c of candidates) {
    const n = normalizeSlackTs(c);
    if (n) return n;
  }
  const url = normStr(sig.url);
  // Slack permalink format: /archives/C12345/p1700000000123456
  const urlM = /\/p(\d{10})(\d{6})(?:[/?#]|$)/.exec(url);
  if (urlM) return `${urlM[1]}.${urlM[2]}`;
  const dk = normStr(sig.dedupeKey);
  const dkM = /(\d{10}\.\d{1,6})/.exec(dk);
  if (dkM) return normalizeSlackTs(dkM[1]);
  return '';
}

function extractSlackChannelId(sig) {
  const raw = sig.raw && typeof sig.raw === 'object' ? sig.raw : {};
  const explicitId = normStr(raw.channelId || raw.channel_id || '');
  if (explicitId) return explicitId.toUpperCase();
  const direct = normStr(raw.channel || '');
  if (/^[CGDW][A-Z0-9_-]{2,}$/i.test(direct)) return direct.toUpperCase();
  const urlM = /\/archives\/([CGDW][A-Z0-9_-]{2,})/i.exec(normStr(sig.url));
  if (urlM) return urlM[1].toUpperCase();
  const dkM = /(?:^|:)([CGD][A-Z0-9]{6,})(?::|$)/i.exec(normStr(sig.dedupeKey));
  if (dkM) return dkM[1].toUpperCase();
  const ch = normLower(sig.channelOrRepo || sig.channel || '').replace(/^.*·\s*/, '').replace(/^#/, '').trim();
  return ch ? ch.replace(/\s+/g, '-') : 'unknown';
}

function canonicalSlackKey(sig) {
  const raw = sig.raw && typeof sig.raw === 'object' ? sig.raw : {};
  const team = normLower(raw.teamId || raw.team_id || raw.team || sig.account || 'slack').replace(/[^a-z0-9._-]+/g, '-');
  const chId = extractSlackChannelId(sig);
  const msgTs = extractSlackTs(sig);
  if (msgTs) {
    return {
      key: `canon:slack:${team}:${chId}:${msgTs}`,
      immutable: true,
      kind: 'slack_message',
    };
  }
  // Legacy web-watcher unread / keyless Slack item: strip volatile hour/age suffix
  const cleanTitle = normalizeRollingText(sig.title || '');
  const cleanBody = normalizeRollingText((sig.body || '').slice(0, 240));
  const fp = sha256Hex(`${team}\u001f${chId}\u001f${normLower(sig.senderId || sig.sender)}\u001f${cleanTitle}\u001f${cleanBody}`, 20);
  return {
    key: `canon:slack:${team}:${chId}:fp:${fp}`,
    immutable: false,
    kind: 'slack_rolling',
  };
}

function extractGithubRepo(sig) {
  const raw = sig.raw && typeof sig.raw === 'object' ? sig.raw : {};
  const candidates = [raw.repo, raw.repository, sig.channelOrRepo, sig.channel];
  for (const c of candidates) {
    const s = normLower(c);
    const m = /^([a-z0-9_.-]+\/[a-z0-9_.-]+)$/.exec(s);
    if (m) return m[1];
  }
  const urlM = /github\.com\/([a-z0-9_.-]+\/[a-z0-9_.-]+)/i.exec(normStr(sig.url));
  if (urlM) return urlM[1].toLowerCase().replace(/\.git$/, '');
  const dkM = /gh:(?:issue|pr|comment|review|ci):([a-z0-9_.-]+\/[a-z0-9_.-]+):/i.exec(normStr(sig.dedupeKey));
  if (dkM) return dkM[1].toLowerCase();
  return normLower(sig.channel || sig.account || 'github').replace(/[^a-z0-9_./-]+/g, '-');
}

function canonicalGithubKey(sig) {
  const raw = sig.raw && typeof sig.raw === 'object' ? sig.raw : {};
  const repo = extractGithubRepo(sig);
  const url = normStr(sig.url);
  const dk = normStr(sig.dedupeKey);
  const kind = normLower(raw.githubKind || raw.eventKind || raw.kind || '');

  // 1. Comment (issue comment or PR review comment) — always distinct from the parent issue/PR
  const commentId = raw.commentId || raw.comment_id
    || (/#(?:issuecomment|discussion_r)-?(\d+)/i.exec(url)?.[1])
    || (/\/comments\/(\d+)/i.exec(url)?.[1])
    || (/^gh:comment:[^:]+:(\d+)/i.exec(dk)?.[1])
    || null;
  if (commentId) {
    return { key: `canon:github:${repo}:comment:${commentId}`, immutable: true, kind: 'github_comment' };
  }

  // 2. Pull Request Review
  const reviewId = raw.reviewId || raw.review_id
    || (/#pullrequestreview-(\d+)/i.exec(url)?.[1])
    || (/^gh:review:[^:]+:(\d+)/i.exec(dk)?.[1])
    || null;
  if (reviewId) {
    return { key: `canon:github:${repo}:review:${reviewId}`, immutable: true, kind: 'github_review' };
  }

  // 3. CI Workflow Run / Check Run (keyed by runId + attempt so re-polls never dupe, retries stay distinct)
  const ciRunId = raw.runId || raw.run_id || raw.checkRunId
    || (/\/actions\/runs\/(\d+)/i.exec(url)?.[1])
    || (/^gh:ci:(\d+)/i.exec(dk)?.[1])
    || null;
  if (ciRunId) {
    const attemptFromDk = /^gh:ci:\d+:(\d+)/i.exec(dk)?.[1];
    const attempt = Math.max(1, Number(raw.runAttempt || raw.run_attempt || attemptFromDk || 1) || 1);
    return { key: `canon:github:${repo}:ci:${ciRunId}:${attempt}`, immutable: true, kind: 'github_ci' };
  }

  // 4. Issue or Pull Request (strips volatile `updated_at` drift completely!)
  const prUrlM = /\/pull\/(\d+)(?:[/?#]|$)/i.exec(url);
  const issueUrlM = /\/issues\/(\d+)(?:[/?#]|$)/i.exec(url);
  const dkIssueM = /^gh:(issue|pr):[^:]+:(\d+)/i.exec(dk);
  const num = raw.number || raw.issueNumber || raw.prNumber
    || (prUrlM && prUrlM[1])
    || (issueUrlM && issueUrlM[1])
    || (dkIssueM && dkIssueM[2])
    || null;
  if (num) {
    const itemKind = (kind === 'pr' || kind === 'pull_request' || Boolean(prUrlM) || (dkIssueM && dkIssueM[1].toLowerCase() === 'pr') || /^PR\s*#/i.test(normStr(sig.title)))
      ? 'pr'
      : 'issue';
    return { key: `canon:github:${repo}:${itemKind}:${num}`, immutable: true, kind: `github_${itemKind}` };
  }

  // 5. Commit
  const sha = raw.sha || (/\/commit\/([0-9a-f]{7,40})/i.exec(url)?.[1]) || '';
  if (sha && (kind === 'commit' || /\/commit\//i.test(url))) {
    return { key: `canon:github:${repo}:commit:${String(sha).toLowerCase().slice(0, 12)}`, immutable: true, kind: 'github_commit' };
  }

  // 6. GitHub Notification thread without resolved issue/comment URL — strip volatile `:updated_at`!
  const notifM = /^gh:notif:([^:]+)/i.exec(dk);
  const notifId = raw.notificationId || raw.notifId || (notifM && notifM[1]) || null;
  if (notifId) {
    return { key: `canon:github:${repo}:notif:${notifId}`, immutable: true, kind: 'github_notif' };
  }

  // 7. Fallback stripped content hash (strips relative ages like "2 minutes ago"!)
  const cleanTitle = stripVolatileText(sig.title || '').toLowerCase();
  const cleanBody = stripVolatileText((sig.body || '').slice(0, 400)).toLowerCase();
  return {
    key: `canon:github:${repo}:fp:${sha256Hex(`${cleanTitle}\u001f${cleanBody}`, 20)}`,
    immutable: false,
    kind: 'github_fallback',
  };
}

function normalizeMessageId(rawId) {
  const s = normStr(rawId).replace(/^<+|>+$/g, '').replace(/\s+/g, '').toLowerCase();
  return s || '';
}

function canonicalEmailKey(sig) {
  const raw = sig.raw && typeof sig.raw === 'object' ? sig.raw : {};
  const headers = raw.headers && typeof raw.headers === 'object' ? raw.headers : {};
  const msgId = normalizeMessageId(
    raw.messageId || raw.internetMessageId || raw.message_id || headers['message-id'] || headers['Message-ID'] || ''
  );
  if (msgId) {
    return { key: `canon:email:msgid:${sha256Hex(msgId, 24)}`, immutable: true, kind: 'email_msgid' };
  }
  const dk = normStr(sig.dedupeKey);
  const gmailId = normStr(raw.gmailId || (/^gmail:[^:]+:([a-z0-9_-]+)$/i.exec(dk)?.[1]) || '');
  if (gmailId) {
    return { key: `canon:email:gmail:${gmailId}`, immutable: true, kind: 'email_gmail' };
  }
  const graphId = normStr(raw.graphId || raw.msGraphId || (/^msgraph:[^:]+:([^:]+)$/i.exec(dk)?.[1]) || '');
  if (graphId) {
    return { key: `canon:email:msgraph:${sha256Hex(graphId, 24)}`, immutable: true, kind: 'email_msgraph' };
  }
  // Content fallback preserves distinct replies in same thread (includes sender + full body head)
  const acct = normLower(sig.account || 'mail');
  const sender = normLower(sig.senderId || sig.sender || '');
  const subj = normLower(sig.title || '');
  const bodyHead = stripVolatileText((sig.body || '').slice(0, 600)).toLowerCase();
  return {
    key: `canon:email:fp:${sha256Hex(`${acct}\u001f${sender}\u001f${subj}\u001f${bodyHead}`, 24)}`,
    immutable: false,
    kind: 'email_fallback',
  };
}

function canonicalLinearKey(sig) {
  const raw = sig.raw && typeof sig.raw === 'object' ? sig.raw : {};
  const url = normStr(sig.url);
  const team = normLower(raw.teamKey || raw.team || sig.channelOrRepo || sig.channel || 'linear').replace(/[^a-z0-9._-]+/g, '-');
  const issueKey = normLower(
    raw.identifier || raw.issueKey || raw.issueId
    || (/\/issue\/([A-Z0-9]+-\d+)/i.exec(url)?.[1])
    || (/\b([A-Z]{2,10}-\d+)\b/.exec(normStr(sig.title))?.[1])
    || ''
  );
  const commentId = normStr(raw.commentId || raw.comment_id || (/#comment-([a-z0-9_-]+)/i.exec(url)?.[1]) || '');
  if (issueKey && commentId) {
    return { key: `canon:linear:${team}:${issueKey}:comment:${commentId.toLowerCase()}`, immutable: true, kind: 'linear_comment' };
  }
  if (issueKey) {
    return { key: `canon:linear:${team}:${issueKey}`, immutable: true, kind: 'linear_issue' };
  }
  const cleanTitle = stripVolatileText(sig.title || '').toLowerCase();
  return {
    key: `canon:linear:${team}:fp:${sha256Hex(`${cleanTitle}\u001f${stripVolatileText((sig.body || '').slice(0, 300)).toLowerCase()}`, 20)}`,
    immutable: false,
    kind: 'linear_fallback',
  };
}

function canonicalJiraKey(sig) {
  const raw = sig.raw && typeof sig.raw === 'object' ? sig.raw : {};
  const url = normStr(sig.url);
  const issueKey = normLower(
    raw.issueKey || raw.key || raw.issueId
    || (/\/browse\/([A-Z][A-Z0-9_]+-\d+)/i.exec(url)?.[1])
    || (/\b([A-Z][A-Z0-9_]+-\d+)\b/.exec(normStr(sig.title))?.[1])
    || ''
  );
  const proj = normLower(raw.projectKey || (issueKey.includes('-') ? issueKey.split('-')[0] : '') || sig.channelOrRepo || 'jira');
  const commentId = normStr(raw.commentId || raw.comment_id || (/focusedCommentId=([a-z0-9_-]+)/i.exec(url)?.[1]) || '');
  if (issueKey && commentId) {
    return { key: `canon:jira:${proj}:${issueKey}:comment:${commentId.toLowerCase()}`, immutable: true, kind: 'jira_comment' };
  }
  if (issueKey) {
    return { key: `canon:jira:${proj}:${issueKey}`, immutable: true, kind: 'jira_issue' };
  }
  const cleanTitle = stripVolatileText(sig.title || '').toLowerCase();
  return {
    key: `canon:jira:${proj}:fp:${sha256Hex(`${cleanTitle}\u001f${stripVolatileText((sig.body || '').slice(0, 300)).toLowerCase()}`, 20)}`,
    immutable: false,
    kind: 'jira_fallback',
  };
}

function canonicalCalendarKey(sig) {
  const raw = sig.raw && typeof sig.raw === 'object' ? sig.raw : {};
  const cal = normLower(raw.calendarId || raw.calendar || sig.account || 'cal').replace(/[^a-z0-9._@-]+/g, '-');
  const eventId = normStr(raw.eventId || raw.iCalUID || raw.uid || '');
  if (eventId) {
    return { key: `canon:calendar:${cal}:${sha256Hex(eventId, 20)}`, immutable: true, kind: 'calendar_event' };
  }
  const start = normStr(raw.start || sig.ts || '').slice(0, 16);
  const title = stripVolatileText(sig.title || '').toLowerCase();
  return { key: `canon:calendar:${cal}:${sha256Hex(`${start}\u001f${title}`, 20)}`, immutable: true, kind: 'calendar_slot' };
}

function canonicalDriveKey(sig) {
  const raw = sig.raw && typeof sig.raw === 'object' ? sig.raw : {};
  const fileId = normStr(raw.fileId || raw.file_id || '');
  const rev = normStr(raw.revisionId || raw.commentId || raw.changeId || raw.modifiedTime || '');
  if (fileId) {
    return { key: `canon:drive:${fileId}:${rev ? sha256Hex(rev, 12) : 'latest'}`, immutable: true, kind: 'drive_change' };
  }
  return {
    key: `canon:drive:fp:${sha256Hex(`${sig.url || ''}\u001f${stripVolatileText(sig.title || '').toLowerCase()}`, 20)}`,
    immutable: false,
    kind: 'drive_fallback',
  };
}

function computeRollingKey(sig) {
  const src = normLower(sig.source || 'webhook');
  const acct = normLower(sig.account || '');
  const ch = normLower(sig.channelOrRepo || sig.channel || '');
  const sender = normLower(sig.senderId || sig.sender || '');
  const title = normalizeRollingText(sig.title || '');
  const body = normalizeRollingText((sig.body || '').slice(0, 280));
  return `roll:${src}:${sha256Hex(`${acct}\u001f${ch}\u001f${sender}\u001f${title}\u001f${body}`, 24)}`;
}

// Compute canonical deduplication info for any Signal across all supported sources.
// Returns `{ key, rollingKey, immutable, kind }`.
function analyzeSignalDedupe(sig = {}) {
  const source = normLower(sig.source || 'webhook');
  const rollingKey = computeRollingKey(sig);

  if (source === 'slack') {
    const r = canonicalSlackKey(sig);
    return { ...r, rollingKey };
  }
  if (source === 'github') {
    const r = canonicalGithubKey(sig);
    return { ...r, rollingKey };
  }
  if (source === 'email') {
    const r = canonicalEmailKey(sig);
    return { ...r, rollingKey };
  }
  if (source === 'linear') {
    const r = canonicalLinearKey(sig);
    return { ...r, rollingKey };
  }
  if (source === 'jira') {
    const r = canonicalJiraKey(sig);
    return { ...r, rollingKey };
  }
  if (source === 'calendar') {
    const r = canonicalCalendarKey(sig);
    return { ...r, rollingKey };
  }
  if (source === 'drive') {
    const r = canonicalDriveKey(sig);
    return { ...r, rollingKey };
  }
  if (ROLLING_SOURCES.has(source)) {
    // Strip volatile ages/timestamps so re-observed notifications collapse cleanly
    return {
      key: `canon:${rollingKey}`,
      rollingKey,
      immutable: false,
      kind: `${source}_rolling`,
    };
  }

  // Generic source (prolific, meeting, reading, webhook, etc.)
  const explicit = normStr(sig.dedupeKey);
  if (explicit && !explicit.startsWith('h:')) {
    return { key: explicit, rollingKey, immutable: true, kind: 'explicit' };
  }
  return {
    key: `canon:${rollingKey}`,
    rollingKey,
    immutable: false,
    kind: 'generic_rolling',
  };
}

function canonicalDedupeKey(sig) {
  return analyzeSignalDedupe(sig).key;
}

// Determine if two rolling/non-immutable signals represent the same notification
// whose age or counter drifted within a sliding window (`windowMs`), while strictly
// preserving genuinely distinct messages or replies.
function areRollingDuplicates(a, b, {
  windowMs = DEFAULT_ROLLING_WINDOW_MS,
  similarityThreshold = DEFAULT_SIMILARITY_THRESHOLD,
} = {}) {
  if (!a || !b) return false;
  if (normLower(a.source) !== normLower(b.source)) return false;

  const infoA = analyzeSignalDedupe(a);
  const infoB = analyzeSignalDedupe(b);
  // If both have immutable source-native IDs (e.g. two Slack thread replies or two RFC Message-IDs),
  // trust exact canonical key equality ONLY — never fuzzy-merge distinct immutable messages!
  if (infoA.immutable && infoB.immutable) {
    return infoA.key === infoB.key;
  }
  if (infoA.key === infoB.key) return true;

  // Must share channel/sender context (for rolling notifications from same app/sender)
  const chA = normLower(a.channelOrRepo || a.channel || '');
  const chB = normLower(b.channelOrRepo || b.channel || '');
  const sndA = normLower(a.senderId || a.sender || '');
  const sndB = normLower(b.senderId || b.sender || '');
  if (chA !== chB || sndA !== sndB) return false;

  // Time window check
  const tsA = Date.parse(a.ts || a.ingestedAt || '');
  const tsB = Date.parse(b.ts || b.ingestedAt || '');
  if (Number.isFinite(tsA) && Number.isFinite(tsB)) {
    if (Math.abs(tsA - tsB) > windowMs) return false;
  }

  // Exact stripped-text rolling match
  if (infoA.rollingKey === infoB.rollingKey) return true;

  // High-similarity match for rolling notification updates (e.g. "2 new replies" -> "3 new replies")
  const textA = `${a.title || ''} ${(a.body || '').slice(0, 300)}`;
  const textB = `${b.title || ''} ${(b.body || '').slice(0, 300)}`;
  return textSimilarity(textA, textB) >= similarityThreshold;
}

// ---- Retroactive Compaction Engine -----------------------------------------

function survivorScore(sig) {
  let score = 0;
  const cls = sig.classification && typeof sig.classification === 'object' ? sig.classification : {};
  if (cls.by === 'human') score += 500;
  else if (cls.by === 'ai') score += 200;
  else if (cls.by === 'rule') score += 100;
  if (cls.kind && cls.kind !== 'unclassified') score += 50;
  if (Array.isArray(sig.projects) && sig.projects.length) score += 40;
  if (Array.isArray(sig.attachments) && sig.attachments.length) score += 30;
  if (sig.url) score += 20;
  if (sig.read) score += 10;
  score += Math.min(200, Math.floor(String(sig.body || '').length / 20));
  return score;
}

function mergeSignalCluster(cluster, canonicalKey) {
  const sorted = [...cluster].sort((a, b) => {
    const diff = survivorScore(b) - survivorScore(a);
    if (diff !== 0) return diff;
    return String(a.ts || '').localeCompare(String(b.ts || ''));
  });
  const winner = sorted[0];
  const losers = sorted.slice(1);

  const projects = [];
  const allowedGroups = [];
  const attachments = [];
  const seenAtt = new Set();
  let bestBody = String(winner.body || '');
  let bestUrl = String(winner.url || '');
  let anyRead = Boolean(winner.read);
  let allArchived = Boolean(winner.archived);

  for (const item of sorted) {
    for (const p of (Array.isArray(item.projects) ? item.projects : (item.project ? [item.project] : []))) {
      if (p && !projects.includes(p)) projects.push(p);
    }
    for (const g of (Array.isArray(item.allowedGroups) ? item.allowedGroups : [])) {
      if (g && !allowedGroups.includes(g)) allowedGroups.push(g);
    }
    for (const a of (Array.isArray(item.attachments) ? item.attachments : [])) {
      const k = `${a && a.name}|${a && a.url}`;
      if (a && !seenAtt.has(k)) { seenAtt.add(k); attachments.push(a); }
    }
    if (String(item.body || '').length > bestBody.length) bestBody = String(item.body || '');
    if (!bestUrl && item.url) bestUrl = String(item.url);
    if (item.read) anyRead = true;
    if (!item.archived) allArchived = false;
  }

  return {
    winner,
    losers,
    patch: {
      dedupeKey: canonicalKey,
      projects,
      ...(winner.project !== undefined || projects.length ? { project: projects[0] || winner.project || '' } : {}),
      ...(winner.allowedGroups !== undefined || allowedGroups.length ? { allowedGroups } : {}),
      body: bestBody,
      url: bestUrl,
      attachments,
      read: anyRead,
      archived: allArchived,
    },
  };
}

// Retroactively find and merge duplicate rows in ANY signal store (team or personal)
// or pure array of signals. Preserves genuinely distinct messages & replies.
//
// `store` may be:
//   - An array of signal objects (pure mode: returns `{ ..., items }`)
//   - An object implementing `{ listAll() | list(q), update(id, patch), remove(id), setDedupeKey?(id, key) }`
async function compactDuplicates(store, {
  dryRun = false,
  windowMs = DEFAULT_ROLLING_WINDOW_MS,
  similarityThreshold = DEFAULT_SIMILARITY_THRESHOLD,
  limit = 10000,
} = {}) {
  const isArray = Array.isArray(store);
  let rows;
  if (isArray) {
    rows = store.filter(Boolean);
  } else if (store && typeof store.listAll === 'function') {
    rows = await store.listAll({ limit, includeArchived: true });
  } else if (store && typeof store.list === 'function') {
    rows = await store.list({ limit, includeArchived: true });
  } else {
    throw new Error('compactDuplicates requires a signal store or array of signals');
  }

  // Group by canonical key first, then apply sliding-window rolling merge ONLY to non-immutable items.
  const exactBuckets = new Map(); // canonicalKey -> [sig, ...]
  const analyzed = new Map();     // sig.id -> analysis
  for (const sig of rows) {
    if (!sig || !sig.id) continue;
    const info = analyzeSignalDedupe(sig);
    analyzed.set(sig.id, info);
    if (!exactBuckets.has(info.key)) exactBuckets.set(info.key, []);
    exactBuckets.get(info.key).push(sig);
  }

  // Build final clusters: immutable keys never merge across keys; rolling clusters can merge within windowMs.
  const clusters = []; // [{ canonicalKey, immutable, items }]
  const rollingByBucket = new Map(); // `${source}:${channel}:${sender}` -> [cluster, ...]

  for (const [key, items] of exactBuckets.entries()) {
    const first = items[0];
    const info = analyzed.get(first.id);
    if (info.immutable) {
      clusters.push({ canonicalKey: key, immutable: true, items });
      continue;
    }
    const groupId = `${normLower(first.source)}|${normLower(first.channelOrRepo || first.channel)}|${normLower(first.senderId || first.sender)}`;
    const candidates = rollingByBucket.get(groupId) || [];
    let mergedInto = null;
    for (const c of candidates) {
      if (c.items.some(existing => areRollingDuplicates(existing, first, { windowMs, similarityThreshold }))) {
        c.items.push(...items);
        mergedInto = c;
        break;
      }
    }
    if (!mergedInto) {
      const c = { canonicalKey: key, immutable: false, items: [...items] };
      candidates.push(c);
      rollingByBucket.set(groupId, candidates);
      clusters.push(c);
    }
  }

  const merged = [];
  let removed = 0;
  let duplicateGroups = 0;
  const survivingItems = [];

  for (const c of clusters) {
    if (c.items.length <= 1) {
      survivingItems.push(c.items[0]);
      continue;
    }
    duplicateGroups++;
    const { winner, losers, patch } = mergeSignalCluster(c.items, c.canonicalKey);
    removed += losers.length;
    merged.push({
      canonicalKey: c.canonicalKey,
      keptId: winner.id,
      removedIds: losers.map(l => l.id),
    });

    if (isArray) {
      survivingItems.push({ ...winner, ...patch });
    } else {
      survivingItems.push({ ...winner, ...patch });
      if (!dryRun) {
        // Delete duplicates BEFORE updating winner's dedupeKey so UNIQUE(dedupe_key) never collides!
        for (const loser of losers) {
          await store.remove(loser.id);
        }
        if (typeof store.applyCompactMerge === 'function') {
          await store.applyCompactMerge(winner.id, patch);
        } else if (typeof store.update === 'function') {
          await store.update(winner.id, patch);
        }
      }
    }
  }

  return {
    scanned: rows.length,
    duplicateGroups,
    removed,
    kept: rows.length - removed,
    dryRun: Boolean(dryRun),
    merged,
    ...(isArray ? { items: survivingItems } : {}),
  };
}

module.exports = {
  ROLLING_SOURCES,
  DEFAULT_ROLLING_WINDOW_MS,
  DEFAULT_SIMILARITY_THRESHOLD,
  stripVolatileText,
  normalizeRollingText,
  textSimilarity,
  normalizeSlackTs,
  normalizeMessageId,
  computeRollingKey,
  analyzeSignalDedupe,
  canonicalDedupeKey,
  areRollingDuplicates,
  compactDuplicates,
};
