'use strict';
// signal-connectors.js — Unified connector runner for all 5 pillars (design/118).
//
// Executed strictly as the person inside `person-ops.js 'connector'` so credentials,
// `gh` CLI config, `notmuch` maildir, `agent-browser` Unix sockets, and local
// check commands run under THAT person's OS account (design/106).
//
// Connectors supported:
//   - github:  `gh api` (logged-in gh CLI) OR fine-grained PAT; notifications + watched repos (PRs/issues/CI failures)
//   - email:   IMAP over TLS (zero-dep imap-client.js), Gmail REST API, or local `notmuch`
//   - slack:   Slack Web API (xoxp-/xoxb- polling), Socket Mode probe, OR zero-admin Web Watcher fallback
//   - web:     General arbitrary website/web-app harvester via `web-watcher.js` (Prolific, Shopify, X, anything!)
//   - check:   Local system check command runner for Autonomous Systems (`trigger.kind === 'check'`)

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { ImapClient } = require('./imap-client.js');
const webWatcher = require('./web-watcher.js');
const S = require('./signals.js');

function expandHome(p) {
  const s = String(p || '').trim();
  if (!s) return '';
  if (s === '~') return os.homedir();
  if (s.startsWith('~/')) return path.join(os.homedir(), s.slice(2));
  return s;
}

function readEnvKeyFromFile(filePath, keys) {
  const full = expandHome(filePath);
  if (!full) return '';
  let text = '';
  try { text = fs.readFileSync(full, 'utf8'); } catch { return ''; }
  for (const k of keys) {
    const re = new RegExp(`^\\s*(?:export\\s+)?${k}\\s*=\\s*(.+)$`, 'm');
    const m = re.exec(text);
    if (m) return m[1].trim().replace(/^["']|["']$/g, '').trim();
  }
  return '';
}

function parseGithubSlugFromRemote(url) {
  const s = String(url || '').trim();
  if (!s) return '';
  const m = /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?$/i.exec(s);
  return m ? m[1].toLowerCase() : '';
}

// Scan local project directories' .git/config files asynchronously (strictly as the person!)
// to build an exact `owner/repo -> chatteringProjectName` map with zero event-loop blocking.
async function discoverLocalRepoMap(projects = []) {
  const map = {};
  const list = Array.isArray(projects) ? projects : [];
  await Promise.all(list.map(async p => {
    if (!p || !p.name || !p.dir) return;
    try {
      const txt = await fs.promises.readFile(path.join(p.dir, '.git', 'config'), 'utf8');
      const re = /^\s*url\s*=\s*(.+)$/gm;
      let m;
      while ((m = re.exec(txt)) !== null) {
        const slug = parseGithubSlugFromRemote(m[1]);
        if (slug && !map[slug]) map[slug] = p.name;
      }
    } catch {}
  }));
  return map;
}

function runCmd(file, args, { cwd = undefined, timeout = 30000, maxBuffer = 16 * 1024 * 1024, env = null } = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args.map(String), {
      cwd,
      timeout,
      maxBuffer,
      encoding: 'utf8',
      windowsHide: true,
      ...(env ? { env: { ...process.env, ...env } } : {}),
    }, (err, stdout, stderr) => {
      if (err) {
        return reject(Object.assign(new Error(String(stderr || err.message).trim() || err.message), {
          code: err.code,
          exitCode: typeof err.code === 'number' ? err.code : 1,
          stdout: String(stdout || ''),
          stderr: String(stderr || ''),
        }));
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || ''), exitCode: 0 });
    });
  });
}

async function fetchJson(url, { method = 'GET', headers = {}, body = null, timeoutMs = 20000 } = {}) {
  const res = await fetch(url, {
    method,
    headers: {
      'User-Agent': 'Chattering-Signals/1.0',
      Accept: 'application/json',
      ...headers,
    },
    body: body ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  if (!res.ok) {
    const errVal = json && (json.message || (typeof json.error === 'string' ? json.error : (json.error && (json.error.detail || json.error.title))));
    const msg = errVal || text.slice(0, 200) || `HTTP ${res.status}`;
    throw Object.assign(new Error(`${url} failed (${res.status}): ${msg}`), { status: res.status, data: json });
  }
  return json;
}

// ============================================================================
// 1. GITHUB CONNECTOR (gh CLI or fine-grained PAT)
// ============================================================================

// Cache `gh auth token` in memory (15 min) so GitHub API calls use native keep-alive
// HTTP `fetch` instead of spawning dozens of `gh` Go binaries per poll.
const ghTokenCache = new Map(); // hostname -> { token, at }

async function resolveGhToken(hostname = 'github.com') {
  const host = String(hostname || 'github.com');
  const hit = ghTokenCache.get(host);
  if (hit && (Date.now() - hit.at) < 15 * 60 * 1000) return hit.token;
  try {
    const args = ['auth', 'token'];
    if (host && host !== 'github.com') args.push('--hostname', host);
    const { stdout } = await runCmd('gh', args, { timeout: 8000 });
    const tok = String(stdout || '').trim();
    if (tok) {
      ghTokenCache.set(host, { token: tok, at: Date.now() });
      return tok;
    }
  } catch {}
  return '';
}

async function githubApi(endpoint, cfg) {
  let token = String(cfg.token || '').trim();
  const host = String(cfg.hostname || 'github.com').trim();
  if (!token && !cfg.forceGhCli) {
    token = await resolveGhToken(host);
  }
  if (token) {
    const base = String(cfg.apiBase || (host && host !== 'github.com' ? `https://${host}/api/v3` : 'https://api.github.com')).replace(/\/+$/, '');
    const url = endpoint.startsWith('http') ? endpoint : `${base}/${endpoint.replace(/^\/+/, '')}`;
    return fetchJson(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
      },
    });
  }
  // Fallback to `gh api` CLI if token lookup unavailable
  const args = ['api', endpoint];
  if (host && host !== 'github.com') args.push('--hostname', host);
  const { stdout } = await runCmd('gh', args, { timeout: 25000 });
  return JSON.parse(stdout || 'null');
}

async function pollGithub(connector, cursor = {}) {
  const cfg = connector.config || {};
  const signals = [];
  const lookbackHours = Math.max(1, Math.min(720, Number(cfg.initialLookbackHours) || 72));
  const since = cursor.lastPolledAt || new Date(Date.now() - lookbackHours * 3600 * 1000).toISOString();
  const includeNotifs = cfg.notifications !== false;
  const watchCiFailures = cfg.watchCiFailures !== false;
  const watchIssuesAndPrs = Boolean(cfg.watchIssuesAndPrs);
  const autoDiscover = cfg.autoDiscoverRepos !== undefined
    ? Boolean(cfg.autoDiscoverRepos)
    : !(Array.isArray(cfg.repos) && cfg.repos.length > 0);
  const activeWithinDays = Math.max(1, Math.min(180, Number(cfg.activeWithinDays) || 21));
  const maxRepos = Math.max(1, Math.min(40, Number(cfg.maxRepos) || 28));

  // Build repo watch list + track per-repo pushed_at/updated_at so unchanged repos need 0 extra API calls!
  const explicitRepos = Array.isArray(cfg.repos) ? cfg.repos.map(r => String(r).trim()).filter(Boolean) : [];
  let discoveredRepos = Array.isArray(cursor.discoveredRepos) ? cursor.discoveredRepos : [];
  let discoveredAt = cursor.discoveredAt || null;
  const prevRepoStamp = (cursor.repoStamp && typeof cursor.repoStamp === 'object') ? cursor.repoStamp : {};
  const nextRepoStamp = { ...prevRepoStamp };
  const changedRepos = new Set();

  const excludeRepos = new Set(
    (Array.isArray(cfg.excludeRepos) ? cfg.excludeRepos : []).map(r => String(r || '').trim().toLowerCase()).filter(Boolean)
  );
  if (autoDiscover) {
    try {
      const cutoffIso = new Date(Date.now() - activeWithinDays * 86400 * 1000).toISOString();
      const orgFilter = Array.isArray(cfg.orgs) && cfg.orgs.length
        ? new Set(cfg.orgs.map(o => String(o).toLowerCase()))
        : null;
      const list = await githubApi('user/repos?affiliation=owner,collaborator,organization_member&sort=pushed&per_page=60', cfg);
      if (Array.isArray(list)) {
        const active = list
          .filter(r => r && r.full_name && !r.archived && (!r.pushed_at || r.pushed_at >= cutoffIso))
          .filter(r => !excludeRepos.has(String(r.full_name).toLowerCase()))
          .filter(r => !orgFilter || orgFilter.has(String(r.owner && r.owner.login || '').toLowerCase()))
          .slice(0, maxRepos);
        discoveredRepos = active.map(r => r.full_name);
        discoveredAt = new Date().toISOString();
        for (const r of active) {
          const stamp = `${r.pushed_at || ''}|${r.updated_at || ''}|${r.open_issues_count ?? ''}`;
          if (!prevRepoStamp[r.full_name] || prevRepoStamp[r.full_name] !== stamp) {
            changedRepos.add(r.full_name);
          }
          nextRepoStamp[r.full_name] = stamp;
        }
      }
    } catch {}
  }
  const allRepos = [...new Set([...explicitRepos, ...discoveredRepos])]
    .filter(r => !excludeRepos.has(String(r).toLowerCase()))
    .slice(0, maxRepos);
  // Only query Actions/Issues for repos that actually changed since the last poll (or explicit repos when autoDiscover is off)
  const repos = autoDiscover
    ? allRepos.filter(r => changedRepos.has(r) || explicitRepos.includes(r))
    : allRepos;

  // 1. GitHub Notifications (enriched with actual comment / PR / issue body!)
  if (includeNotifs) {
    const qs = `notifications?all=${cfg.includeRead ? 'true' : 'false'}&participating=${cfg.participatingOnly ? 'true' : 'false'}&per_page=40&since=${encodeURIComponent(since)}`;
    const list = await githubApi(qs, cfg);
    if (Array.isArray(list)) {
      let enrichedCount = 0;
      for (const n of list) {
        if (!n || !n.subject) continue;
        const repo = (n.repository && n.repository.full_name) || '';
        const subjectUrl = String(n.subject.url || '');
        const commentUrl = String(n.subject.latest_comment_url || '');
        let htmlUrl = subjectUrl
          ? subjectUrl
              .replace('https://api.github.com/repos/', 'https://github.com/')
              .replace('/pulls/', '/pull/')
              .replace('/commits/', '/commit/')
          : (n.repository && n.repository.html_url) || '';
        let sender = (n.repository && n.repository.owner && n.repository.owner.login) || repo || 'GitHub';
        let detailBody = `Repository: ${repo}\nType: ${n.subject.type || ''}\nReason: ${n.reason || ''}`;
        if (enrichedCount < 12 && (commentUrl || subjectUrl)) {
          enrichedCount++;
          const targetEndpoint = commentUrl || subjectUrl;
          const detail = await githubApi(targetEndpoint, cfg).catch(() => null);
          if (detail && typeof detail === 'object') {
            if (detail.user && detail.user.login) sender = detail.user.login;
            if (detail.html_url) htmlUrl = detail.html_url;
            const excerpt = String(detail.body || detail.message || '').trim().slice(0, 4000);
            if (excerpt) detailBody = `${detailBody}\nAuthor: @${sender}\n\n${excerpt}`;
          }
        }
        signals.push({
          source: 'github',
          connectorId: connector.id,
          account: connector.account || cfg.username || 'github',
          ts: n.updated_at || new Date().toISOString(),
          sender,
          senderId: sender,
          channel: repo || 'github',
          threadId: `github:${repo}:${n.id}`,
          title: `[${n.reason || n.subject.type || 'notif'}] ${n.subject.title || '(untitled)'}`,
          body: `${detailBody}\n${htmlUrl}`.trim(),
          url: htmlUrl,
          trust: connector.defaultTrust || 'external',
          dedupeKey: `gh:notif:${n.id}:${n.updated_at}`,
          projects: connector.defaultProject ? [connector.defaultProject] : [],
          raw: { githubKind: 'notification', reason: n.reason, subjectType: n.subject.type, repo },
        });
      }
    }
  }

  // 2. Active repos: CI workflow failures (with failing job names!) + updated PRs & issues
  let jobFetches = 0;
  for (const repo of repos) {
    if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) continue;
    if (watchCiFailures) {
      const runs = await githubApi(`repos/${repo}/actions/runs?status=failure&per_page=8`, cfg).catch(() => null);
      const items = (runs && Array.isArray(runs.workflow_runs)) ? runs.workflow_runs : [];
      for (const r of items) {
        if (r.updated_at && r.updated_at < since) continue;
        let failedJobsText = '';
        if (jobFetches < 8) {
          jobFetches++;
          const jobs = await githubApi(`repos/${repo}/actions/runs/${r.id}/jobs?per_page=15`, cfg).catch(() => null);
          const badJobs = ((jobs && jobs.jobs) || []).filter(j => j && j.conclusion === 'failure');
          if (badJobs.length) {
            failedJobsText = '\nFailed jobs:\n' + badJobs.map(j => {
              const badSteps = (j.steps || []).filter(st => st && st.conclusion === 'failure').map(st => st.name).join(', ');
              return `- ${j.name}${badSteps ? ` (failed step: ${badSteps})` : ''}`;
            }).join('\n');
          }
        }
        signals.push({
          source: 'github',
          connectorId: connector.id,
          account: connector.account || 'github',
          ts: r.updated_at || r.created_at || new Date().toISOString(),
          sender: (r.actor && r.actor.login) || 'github-actions',
          senderId: (r.actor && r.actor.login) || '',
          channel: repo,
          threadId: `github:${repo}:ci:${r.head_branch || r.id}`,
          title: `CI failed: ${r.name || 'workflow'} on ${repo} (${r.head_branch || '?'})`,
          body: `Repository: ${repo}\nWorkflow: ${r.name}\nBranch: ${r.head_branch}\nCommit: ${(r.head_commit && r.head_commit.message) || r.head_sha || ''}${failedJobsText}\nURL: ${r.html_url || ''}`,
          url: r.html_url || '',
          trust: connector.defaultTrust || 'external',
          dedupeKey: `gh:ci:${r.id}:${r.run_attempt || 1}:${r.conclusion || r.status}`,
          projects: connector.defaultProject ? [connector.defaultProject] : [],
          raw: { githubKind: 'ci_failure', repo, branch: r.head_branch, sha: r.head_sha, runId: r.id },
        });
      }
    }
    if (watchIssuesAndPrs) {
      const issues = await githubApi(`repos/${repo}/issues?state=open&sort=updated&per_page=10&since=${encodeURIComponent(since)}`, cfg).catch(() => null);
      if (Array.isArray(issues)) {
        for (const it of issues) {
          if (it.updated_at && it.updated_at < since) continue;
          const isPr = Boolean(it.pull_request);
          const author = (it.user && it.user.login) || 'github';
          const isSelf = cfg.username && author.toLowerCase() === String(cfg.username).toLowerCase();
          signals.push({
            source: 'github',
            connectorId: connector.id,
            account: connector.account || 'github',
            ts: it.updated_at || it.created_at,
            sender: author,
            senderId: author,
            channel: repo,
            threadId: `github:${repo}:${isPr ? 'pr' : 'issue'}:${it.number}`,
            title: `${isPr ? 'PR' : 'Issue'} #${it.number} (${repo}): ${it.title || ''}`,
            body: String(it.body || '').slice(0, 6000),
            url: it.html_url || '',
            trust: isSelf ? 'self' : (connector.defaultTrust || 'external'),
            read: Boolean(isSelf),
            dedupeKey: `gh:issue:${repo}:${it.number}`,
            projects: connector.defaultProject ? [connector.defaultProject] : [],
            raw: { githubKind: isPr ? 'pr' : 'issue', repo, number: it.number, state: it.state },
          });
        }
      }
    }
  }

  return {
    signals,
    nextCursor: {
      ...cursor,
      discoveredRepos,
      discoveredAt,
      repoStamp: nextRepoStamp,
      watchedRepoCount: allRepos.length,
      polledRepoCount: repos.length,
      lastPolledAt: new Date().toISOString(),
      status: 'ok',
      lastCount: signals.length,
    },
  };
}

// ============================================================================
// 2. EMAIL CONNECTOR (IMAP TLS, Gmail REST API, or local notmuch)
// ============================================================================

async function pollEmailImap(connector, cursor = {}) {
  const cfg = connector.config || {};
  const host = String(cfg.host || '').trim();
  const user = String(cfg.user || cfg.email || '').trim();
  const password = String(cfg.password || '').trim();
  const accessToken = String(cfg.accessToken || '').trim();
  if (!host || !user || (!password && !accessToken)) {
    throw new Error('IMAP email connector requires host, user, and password (or accessToken)');
  }
  const mailboxes = Array.isArray(cfg.mailboxes) && cfg.mailboxes.length
    ? cfg.mailboxes.map(String)
    : [String(cfg.mailbox || 'INBOX')];
  const initialLookback = Math.max(1, Math.min(50, Number(cfg.initialLimit) || 15));
  const maxPerPoll = Math.max(1, Math.min(80, Number(cfg.maxPerPoll) || 30));

  const client = new ImapClient({
    host,
    port: Number(cfg.port) || 993,
    tls: cfg.tls !== false,
    rejectUnauthorized: cfg.rejectUnauthorized !== false,
  });

  const signals = [];
  const nextBoxes = { ...(cursor.mailboxes || {}) };

  try {
    await client.connect();
    if (accessToken && !password) await client.authenticateXoauth2(user, accessToken);
    else await client.login(user, password);

    for (const box of mailboxes.slice(0, 6)) {
      const info = await client.selectReadOnly(box);
      const prev = nextBoxes[box] || {};
      const validityChanged = prev.uidValidity && info.uidValidity && prev.uidValidity !== info.uidValidity;
      const lastUid = validityChanged ? 0 : (Number(prev.lastUid) || 0);

      let uids = [];
      if (lastUid > 0) {
        uids = (await client.uidSearchSince(lastUid + 1)).slice(-maxPerPoll);
      } else {
        const all = await client.uidSearchSince(1);
        uids = all.slice(-initialLookback);
      }

      if (uids.length) {
        const msgs = await client.fetchMessagesByUid(uids);
        let maxSeen = lastUid;
        for (const m of msgs) {
          if (m.uid > maxSeen) maxSeen = m.uid;
          const selfEmail = user.toLowerCase();
          const fromSelf = m.from && m.from.email && m.from.email.toLowerCase() === selfEmail;
          signals.push({
            source: 'email',
            connectorId: connector.id,
            account: connector.account || user,
            ts: m.internalDate || m.date || new Date().toISOString(),
            sender: (m.from && m.from.name) || 'Unknown',
            senderId: (m.from && m.from.email) || '',
            channel: `${connector.account || user} · ${box}`,
            threadId: `email:${connector.account || user}:${m.threadId}`,
            title: m.subject || '(no subject)',
            body: m.text || '',
            attachments: m.attachments || [],
            trust: fromSelf ? 'self' : (connector.defaultTrust || 'external'),
            read: Boolean(fromSelf),
            dedupeKey: `imap:${connector.id}:${box}:${info.uidValidity || 0}:${m.uid}`,
            projects: connector.defaultProject ? [connector.defaultProject] : [],
            raw: { mailbox: box, uid: m.uid, messageId: m.messageId, to: m.to, cc: m.cc },
          });
        }
        nextBoxes[box] = { uidValidity: info.uidValidity, lastUid: maxSeen };
      } else {
        nextBoxes[box] = { uidValidity: info.uidValidity, lastUid: Math.max(lastUid, (info.uidNext || 1) - 1) };
      }
    }
  } finally {
    await client.logout().catch(() => {});
  }

  return {
    signals,
    nextCursor: { ...cursor, mailboxes: nextBoxes, lastPolledAt: new Date().toISOString(), status: 'ok', lastCount: signals.length },
  };
}

async function pollEmailGmail(connector, cursor = {}) {
  const cfg = connector.config || {};
  let accessToken = String(cfg.accessToken || '').trim();
  let refreshToken = String(cfg.refreshToken || '').trim();
  let clientId = String(cfg.clientId || '').trim();
  let clientSecret = String(cfg.clientSecret || '').trim();
  let tokenUri = String(cfg.tokenUri || 'https://oauth2.googleapis.com/token').trim();
  let accountEmail = String(cfg.email || connector.account || '').trim();

  // Support reading an existing local Google OAuth credential file (e.g. gmailieer / mailroom)
  // strictly read-only as the person — zero secret duplication into connectors.json!
  if (cfg.credentialsFile) {
    const credPath = expandHome(cfg.credentialsFile);
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(credPath, 'utf8'));
    } catch (e) {
      throw new Error(`Unable to read Gmail credentialsFile (${credPath}): ${e.message}`);
    }
    if (!refreshToken && parsed.refresh_token) refreshToken = String(parsed.refresh_token);
    if (!clientId && parsed.client_id) clientId = String(parsed.client_id);
    if (!clientSecret && parsed.client_secret) clientSecret = String(parsed.client_secret);
    if (parsed.token_uri) tokenUri = String(parsed.token_uri);
    if (!accountEmail && parsed.account) accountEmail = String(parsed.account);
  }

  if (!accessToken && refreshToken && clientId && clientSecret) {
    const tok = await fetchJson(tokenUri, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
      }).toString(),
    });
    accessToken = tok && tok.access_token ? tok.access_token : '';
  }
  if (!accessToken) throw new Error('Gmail connector requires credentialsFile, accessToken, or OAuth refreshToken + clientId + clientSecret');

  const baseQuery = String(cfg.query || 'in:inbox').trim();
  const lastMs = cursor.lastPolledAt ? Date.parse(cursor.lastPolledAt) : 0;
  // On subsequent polls, scope Gmail search to recent window (15m overlap) so deltas stay fast
  const q = lastMs > 0
    ? `${baseQuery} after:${Math.max(0, Math.floor((lastMs - 15 * 60 * 1000) / 1000))}`
    : baseQuery;
  const maxResults = Math.max(1, Math.min(50, Number(lastMs > 0 ? cfg.maxPerPoll : (cfg.initialLimit || cfg.maxPerPoll)) || 25));
  const listed = await fetchJson(`https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=${maxResults}&q=${encodeURIComponent(q)}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const refs = Array.isArray(listed && listed.messages) ? listed.messages : [];
  const seenIds = new Set(Array.isArray(cursor.seenIds) ? cursor.seenIds : []);
  const signals = [];

  for (const ref of refs) {
    if (!ref || !ref.id || seenIds.has(ref.id)) continue;
    const msg = await fetchJson(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(ref.id)}?format=full`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    const headers = {};
    for (const h of ((msg.payload && msg.payload.headers) || [])) {
      if (h && h.name) headers[h.name.toLowerCase()] = h.value || '';
    }
    const attachments = [];
    const collectAttachments = (part) => {
      if (!part) return;
      if (part.filename && part.body && part.body.attachmentId) {
        attachments.push({
          name: part.filename,
          mime: part.mimeType || '',
          size: Number(part.body.size) || null,
        });
      }
      if (Array.isArray(part.parts)) part.parts.forEach(collectAttachments);
    };
    collectAttachments(msg.payload);

    const extractPartText = (part) => {
      if (!part) return '';
      if (part.mimeType === 'text/plain' && part.body && part.body.data) {
        return Buffer.from(part.body.data, 'base64url').toString('utf8');
      }
      if (Array.isArray(part.parts)) {
        for (const p of part.parts) {
          const t = extractPartText(p);
          if (t) return t;
        }
        for (const p of part.parts) {
          if (p.mimeType === 'text/html' && p.body && p.body.data) {
            return S.stripHtmlToText(Buffer.from(p.body.data, 'base64url').toString('utf8'));
          }
        }
      }
      if (part.mimeType === 'text/html' && part.body && part.body.data) {
        return S.stripHtmlToText(Buffer.from(part.body.data, 'base64url').toString('utf8'));
      }
      return '';
    };
    const body = extractPartText(msg.payload) || msg.snippet || '';
    const senderRaw = headers.from || 'Unknown';
    const senderEmail = (/<([^>]+)>/.exec(senderRaw)?.[1] || senderRaw).trim().toLowerCase();
    const isSelf = Boolean(accountEmail && senderEmail === accountEmail.toLowerCase());
    const labels = Array.isArray(msg.labelIds) ? msg.labelIds : [];
    const isNewsletter = Boolean(headers['list-unsubscribe'] || headers['list-id'] || labels.includes('CATEGORY_PROMOTIONS') || labels.includes('CATEGORY_UPDATES'));
    const authParam = accountEmail ? `?authuser=${encodeURIComponent(accountEmail)}` : '';

    signals.push({
      source: 'email',
      connectorId: connector.id,
      account: accountEmail || connector.account || 'gmail',
      ts: msg.internalDate ? Number(msg.internalDate) : new Date().toISOString(),
      sender: senderRaw,
      senderId: senderEmail,
      channel: `${accountEmail || connector.account || 'gmail'} · INBOX`,
      threadId: `gmail:${accountEmail || 'me'}:${msg.threadId || msg.id}`,
      title: headers.subject || '(no subject)',
      body,
      attachments,
      url: `https://mail.google.com/mail/u/0/${authParam}#all/${msg.threadId || msg.id}`,
      trust: isSelf ? 'self' : (connector.defaultTrust || 'external'),
      read: Boolean(isSelf),
      dedupeKey: `gmail:${connector.id}:${msg.id}`,
      projects: connector.defaultProject ? [connector.defaultProject] : [],
      raw: {
        gmailId: msg.id,
        threadId: msg.threadId || msg.id,
        labelIds: labels,
        to: headers.to || '',
        cc: headers.cc || '',
        isNewsletter,
        unread: labels.includes('UNREAD'),
      },
    });
    seenIds.add(ref.id);
  }

  const keepSeen = [...seenIds].slice(-500);
  return {
    signals,
    nextCursor: { ...cursor, seenIds: keepSeen, lastPolledAt: new Date().toISOString(), status: 'ok', lastCount: signals.length },
  };
}

async function pollEmailNotmuch(connector, cursor = {}) {
  const cfg = connector.config || {};
  const query = String(cfg.query || 'tag:inbox').trim();
  const limit = Math.max(1, Math.min(50, Number(cfg.maxPerPoll) || 20));
  const { stdout } = await runCmd('notmuch', ['search', '--format=json', `--limit=${limit}`, '--sort=newest-first', query]);
  const threads = JSON.parse(stdout || '[]');
  const signals = [];
  for (const t of (Array.isArray(threads) ? threads : [])) {
    if (!t || !t.thread) continue;
    signals.push({
      source: 'email',
      connectorId: connector.id,
      account: connector.account || 'notmuch',
      ts: t.timestamp ? Number(t.timestamp) * 1000 : new Date().toISOString(),
      sender: t.authors || 'Unknown',
      channel: `notmuch · ${(t.tags || []).slice(0, 3).join(',')}`,
      threadId: `notmuch:${t.thread}`,
      title: t.subject || '(no subject)',
      body: `Authors: ${t.authors || ''}\nTags: ${(t.tags || []).join(', ')}\nMatched: ${t.matched || 1}/${t.total || 1} messages`,
      trust: connector.defaultTrust || 'external',
      dedupeKey: `notmuch:${t.thread}:${t.timestamp}:${t.total || 1}`,
      projects: connector.defaultProject ? [connector.defaultProject] : [],
      raw: { notmuchThread: t.thread, tags: t.tags || [] },
    });
  }
  return {
    signals,
    nextCursor: { ...cursor, lastPolledAt: new Date().toISOString(), status: 'ok', lastCount: signals.length },
  };
}

async function pollEmail(connector, cursor = {}) {
  const mode = String((connector.config && connector.config.mode) || 'imap').toLowerCase();
  if (mode === 'gmail') return pollEmailGmail(connector, cursor);
  if (mode === 'notmuch') return pollEmailNotmuch(connector, cursor);
  if (mode === 'web') {
    const res = await webWatcher.pollWebWatcher(connector, { cursor });
    for (const s of (res.signals || [])) s.source = 'email';
    return res;
  }
  return pollEmailImap(connector, cursor);
}

// ============================================================================
// 3. SLACK CONNECTOR (Web API / Socket Mode / Zero-Admin Web Watcher)
// ============================================================================

async function slackApi(method, token, params = {}) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
  }
  const url = `https://slack.com/api/${method}${qs.toString() ? '?' + qs.toString() : ''}`;
  const data = await fetchJson(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!data || !data.ok) {
    throw new Error(`Slack ${method} error: ${(data && data.error) || 'unknown'}`);
  }
  return data;
}

async function pollSlack(connector, cursor = {}, { prevSnapshot = '' } = {}) {
  const cfg = connector.config || {};
  const mode = String(cfg.mode || (cfg.token || cfg.botToken || cfg.userToken ? 'api' : 'web')).toLowerCase();

  if (mode === 'web') {
    const webConn = {
      ...connector,
      config: {
        ...webWatcher.WEB_PRESETS.slack_web,
        ...cfg,
        url: cfg.url || webWatcher.WEB_PRESETS.slack_web.url,
      },
    };
    const res = await webWatcher.pollWebWatcher(webConn, { cursor, prevSnapshot });
    for (const s of res.signals) s.source = 'slack';
    return res;
  }

  const token = String(cfg.userToken || cfg.botToken || cfg.token || '').trim();
  if (!token) throw new Error('Slack API connector requires a User Token (xoxp-…) or Bot Token (xoxb-…)');

  const auth = await slackApi('auth.test', token);
  const selfUserId = auth.user_id || '';
  const teamName = connector.account || auth.team || 'slack';
  const teamUrl = String(auth.url || 'https://app.slack.com/').replace(/\/+$/, '');

  // Resolve channels to watch
  let channels = [];
  if (Array.isArray(cfg.channelIds) && cfg.channelIds.length) {
    channels = cfg.channelIds.map(id => ({ id: String(id).trim(), name: String(id).trim() }));
  } else {
    const types = cfg.types || 'public_channel,private_channel,im,mpim';
    const listed = await slackApi('conversations.list', token, { types, exclude_archived: 'true', limit: 60 });
    channels = (listed.channels || []).filter(c => c && (c.is_member || c.is_im || c.is_mpim)).slice(0, 25);
  }

  const userNames = { ...(cursor.userNames || {}) };
  async function resolveUser(uid) {
    if (!uid) return 'Slack';
    if (userNames[uid]) return userNames[uid];
    try {
      const info = await slackApi('users.info', token, { user: uid });
      const name = (info.user && (info.user.real_name || info.user.name)) || uid;
      userNames[uid] = name;
      return name;
    } catch {
      return uid;
    }
  }

  const channelCursors = { ...(cursor.channels || {}) };
  const signals = [];

  for (const ch of channels) {
    const oldest = channelCursors[ch.id] || String(Math.floor(Date.now() / 1000) - 6 * 3600);
    let hist;
    try {
      hist = await slackApi('conversations.history', token, { channel: ch.id, oldest, limit: 25 });
    } catch {
      continue;
    }
    const msgs = Array.isArray(hist.messages) ? [...hist.messages].reverse() : [];
    let latestTs = oldest;
    const chLabel = ch.name ? `#${ch.name}` : (ch.is_im ? `DM:${await resolveUser(ch.user)}` : ch.id);
    for (const m of msgs) {
      if (!m || !m.ts || m.ts === oldest) continue;
      if (Number(m.ts) > Number(latestTs)) latestTs = m.ts;
      if (!m.text && !(m.files && m.files.length)) continue;
      const senderName = m.user ? await resolveUser(m.user) : (m.username || 'Slack');
      const isSelf = Boolean(selfUserId && m.user === selfUserId);
      const tsCompact = String(m.ts).replace('.', '');
      const url = `${teamUrl}/archives/${ch.id}/p${tsCompact}`;
      signals.push({
        source: 'slack',
        connectorId: connector.id,
        account: teamName,
        ts: Number(m.ts) * 1000,
        sender: senderName,
        senderId: m.user || '',
        channel: `${teamName} · ${chLabel}`,
        threadId: `slack:${teamName}:${ch.id}:${m.thread_ts || m.ts}`,
        title: `${senderName} in ${chLabel}: ${String(m.text || '').slice(0, 90)}`,
        body: String(m.text || ''),
        url,
        attachments: (m.files || []).map(f => ({ name: f.name || f.title || 'file', mime: f.mimetype || '', size: f.size, url: f.permalink || '' })),
        trust: isSelf ? 'self' : (connector.defaultTrust || 'external'),
        read: Boolean(isSelf),
        dedupeKey: `slack:${connector.id}:${ch.id}:${m.ts}`,
        projects: connector.defaultProject ? [connector.defaultProject] : [],
        raw: { channelId: ch.id, ts: m.ts, threadTs: m.thread_ts || null, team: teamName },
      });
    }
    channelCursors[ch.id] = latestTs;
  }

  return {
    signals,
    nextCursor: {
      ...cursor,
      channels: channelCursors,
      userNames: Object.fromEntries(Object.entries(userNames).slice(-200)),
      lastPolledAt: new Date().toISOString(),
      status: 'ok',
      lastCount: signals.length,
    },
  };
}

// ============================================================================
// 4. PROLIFIC REST API CONNECTOR (24/7 read-only participant messages & studies)
// ============================================================================

async function pollProlific(connector, cursor = {}) {
  const cfg = connector.config || {};
  let token = String(cfg.token || '').trim();
  if (!token && cfg.envFile) {
    token = readEnvKeyFromFile(cfg.envFile, ['PROLIFIC_TOKEN', 'PROLIFIC_API_KEY']);
  }
  if (!token) token = String(process.env.PROLIFIC_TOKEN || process.env.PROLIFIC_API_KEY || '').trim();
  if (!token) throw new Error('Prolific connector requires token or envFile with PROLIFIC_API_KEY');

  const apiBase = String(cfg.apiBase || 'https://api.prolific.com/api/v1').replace(/\/+$/, '');
  const headers = { Authorization: `Token ${token}` };

  // Resolve researcher ID + study names (cached 1h in cursor)
  let researcherId = cursor.researcherId || '';
  let studyNames = (cursor.studyNames && typeof cursor.studyNames === 'object') ? { ...cursor.studyNames } : {};
  const metaStale = !cursor.metaAt || (Date.now() - Date.parse(cursor.metaAt)) > 60 * 60 * 1000;
  let metaAt = cursor.metaAt || null;
  if (metaStale || !researcherId) {
    try {
      const me = await fetchJson(`${apiBase}/users/me/`, { headers });
      if (me && me.id) researcherId = String(me.id);
    } catch {}
    try {
      const st = await fetchJson(`${apiBase}/studies/`, { headers });
      for (const s of ((st && st.results) || [])) {
        if (s && s.id && s.name) studyNames[String(s.id)] = String(s.name);
      }
      metaAt = new Date().toISOString();
    } catch {}
  }

  const lookbackDays = Math.max(1, Math.min(28, Number(cfg.lookbackDays) || 14));
  const sinceIso = cursor.lastPolledAt
    ? new Date(Math.max(Date.now() - 28 * 86400 * 1000, Date.parse(cursor.lastPolledAt) - 3600 * 1000)).toISOString()
    : new Date(Date.now() - lookbackDays * 86400 * 1000).toISOString();
  const data = await fetchJson(`${apiBase}/messages/?created_after=${encodeURIComponent(sinceIso)}`, { headers });
  const list = Array.isArray(data && data.results) ? data.results : [];
  const signals = [];

  for (const m of list) {
    if (!m || !m.id) continue;
    const studyId = (m.data && m.data.study_id) || '';
    const studyName = (studyId && studyNames[studyId]) || studyId || 'Prolific';
    const senderId = String(m.sender_id || '');
    const isSelf = Boolean(researcherId && senderId === researcherId);
    const body = String(m.body || '').trim();
    if (!body) continue;
    // Skip automated "You have been asked to return your submission" noise from self if configured
    if (isSelf && cfg.skipOwnReturnNotices !== false && body.startsWith('You have been asked to return your submission')) {
      continue;
    }
    const senderLabel = isSelf ? 'You (Researcher)' : `Participant ${senderId.slice(0, 8)}`;
    signals.push({
      source: 'prolific',
      connectorId: connector.id,
      account: connector.account || 'prolific',
      ts: m.datetime_created || new Date().toISOString(),
      sender: senderLabel,
      senderId,
      channel: `Prolific · ${studyName.slice(0, 60)}`,
      threadId: `prolific:${studyId || 'general'}:${m.channel_id || senderId}`,
      title: `${senderLabel} · ${studyName.slice(0, 65)}`,
      body: body.slice(0, 8000),
      url: studyId
        ? `https://app.prolific.com/researcher/workspaces/studies/${studyId}`
        : 'https://app.prolific.com/messages',
      trust: isSelf ? 'self' : (connector.defaultTrust || 'external'),
      read: Boolean(isSelf),
      dedupeKey: `prolific:msg:${m.id}`,
      projects: connector.defaultProject ? [connector.defaultProject] : [],
      raw: { prolificMsgId: m.id, studyId, channelId: m.channel_id || '', category: (m.data && m.data.category) || '' },
    });
  }

  return {
    signals,
    nextCursor: {
      ...cursor,
      researcherId,
      studyNames,
      metaAt,
      lastPolledAt: new Date().toISOString(),
      status: 'ok',
      lastCount: signals.length,
    },
  };
}

// ============================================================================
// 5. LOCAL CALENDAR CONNECTOR (omarchy-calendar-sync / events.json)
// ============================================================================

async function pollCalendar(connector, cursor = {}) {
  const cfg = connector.config || {};
  const filePath = expandHome(cfg.eventsFile || '~/.cache/omarchy/calendar/events.json');
  if (!fs.existsSync(filePath)) {
    throw new Error(`Calendar file not found: ${filePath}`);
  }
  const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const calendars = Array.isArray(data.calendars) ? data.calendars : [];
  const events = Array.isArray(data.events) ? data.events : [];
  const nowMs = Date.now();
  const lookbackMs = Math.max(0, Number(cfg.lookbackHours) || 12) * 3600 * 1000;
  const lookaheadMs = Math.max(1, Math.min(336, Number(cfg.lookaheadHours) || 48)) * 3600 * 1000;
  const signals = [];

  for (const ev of events) {
    if (!ev || !ev.start || !ev.title) continue;
    const startMs = Date.parse(ev.start);
    if (!Number.isFinite(startMs)) continue;
    if (startMs < nowMs - lookbackMs || startMs > nowMs + lookaheadMs) continue;
    const cal = calendars[ev.calendar] || {};
    const calName = cal.name || 'Calendar';
    const when = String(ev.start).replace('T', ' ');
    const endPart = ev.end ? ` → ${String(ev.end).replace('T', ' ')}` : '';
    const locPart = ev.location ? `\nLocation: ${ev.location}` : '';
    const descPart = ev.description ? `\n\n${String(ev.description).slice(0, 2000)}` : '';
    signals.push({
      source: 'calendar',
      connectorId: connector.id,
      account: connector.account || calName,
      ts: new Date(startMs).toISOString(),
      sender: calName,
      channel: `Calendar · ${calName}`,
      threadId: `cal:${calName}:${ev.start}:${ev.title.slice(0, 40)}`,
      title: `${ev.title} (${when})`,
      body: `Calendar: ${calName}\nWhen: ${when}${endPart}${locPart}${descPart}`.trim(),
      url: data.open || '',
      trust: 'self',
      dedupeKey: `cal:${cal.key || calName}:${ev.start}:${ev.end || ''}:${ev.title}`,
      projects: connector.defaultProject ? [connector.defaultProject] : [],
      raw: { calendar: calName, start: ev.start, end: ev.end || '', allDay: Boolean(ev.allDay), location: ev.location || '' },
    });
  }

  return {
    signals,
    nextCursor: { ...cursor, digest: data.digest || '', lastPolledAt: new Date().toISOString(), status: 'ok', lastCount: signals.length },
  };
}

// ============================================================================
// 6. UNIFIED DISPATCHER + LOCAL SYSTEM CHECK PROBE
// ============================================================================

async function pollConnector(connector, { cursor = {}, prevSnapshot = '' } = {}) {
  if (!connector || !connector.kind) throw new Error('connector.kind required');
  switch (connector.kind) {
    case 'github':
      return pollGithub(connector, cursor);
    case 'email':
      return pollEmail(connector, cursor);
    case 'slack':
      return pollSlack(connector, cursor, { prevSnapshot });
    case 'prolific':
      return pollProlific(connector, cursor);
    case 'calendar':
      return pollCalendar(connector, cursor);
    case 'web':
      return webWatcher.pollWebWatcher(connector, { cursor, prevSnapshot });
    case 'android':
    case 'desktop':
      // Push-based collectors: nothing to pull
      return { signals: [], nextCursor: { ...cursor, status: 'push', updatedAt: new Date().toISOString() } };
    default:
      throw new Error(`Unsupported connector kind: ${connector.kind}`);
  }
}

async function testConnector(connector) {
  const started = Date.now();
  const res = await pollConnector(connector, { cursor: {}, prevSnapshot: '' });
  return {
    ok: !res.needsSignIn,
    needsSignIn: Boolean(res.needsSignIn),
    signinUrl: res.signinUrl || null,
    sampleCount: (res.signals || []).length,
    samples: (res.signals || []).slice(0, 5),
    ms: Date.now() - started,
  };
}

// Run a local system check command as the person (for Systems with `trigger.kind === 'check'`).
async function runLocalCheck({ command, cwd = null, timeoutMs = 20000 } = {}) {
  const cmd = String(command || '').trim();
  if (!cmd) throw new Error('check command is required');
  const timeout = Math.max(1000, Math.min(120000, Number(timeoutMs) || 20000));
  const started = Date.now();
  try {
    const out = await runCmd('/bin/sh', ['-c', cmd], { cwd: cwd || undefined, timeout });
    return {
      ok: true,
      exitCode: 0,
      stdout: out.stdout.slice(0, 16000),
      stderr: out.stderr.slice(0, 4000),
      ms: Date.now() - started,
    };
  } catch (e) {
    return {
      ok: false,
      exitCode: typeof e.exitCode === 'number' ? e.exitCode : 1,
      stdout: String(e.stdout || '').slice(0, 16000),
      stderr: String(e.stderr || e.message || '').slice(0, 4000),
      ms: Date.now() - started,
    };
  }
}

async function dispatch(method, ...args) {
  switch (method) {
    case 'poll': return pollConnector(...args);
    case 'test': return testConnector(...args);
    case 'check': return runLocalCheck(...args);
    case 'repoMap': return discoverLocalRepoMap(args[0] || []);
    case 'browserHosts': return webWatcher.discoverBrowserHosts();
    case 'browserTabs': return webWatcher.browserRequest(args[0] || 'spark', 'tabs', {});
    case 'inspectWebPage': return webWatcher.inspectWebPage(args[0] || {});
    default: throw new Error('unknown connector op: ' + method);
  }
}

module.exports = {
  pollConnector,
  testConnector,
  pollGithub,
  pollEmail,
  pollSlack,
  pollProlific,
  pollCalendar,
  discoverLocalRepoMap,
  runLocalCheck,
  dispatch,
};
