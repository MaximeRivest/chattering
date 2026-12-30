'use strict';
// Comprehensive tests for Official Company Connectors, Signed Webhooks & AES-256-GCM Vault (design/126).
// Uses real local HTTP stand-in servers for Slack, GitHub, Google Workspace, Microsoft 365, Linear, and Jira.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const CC = require('../company-connectors.js');
const { createTeamSignalsStore } = require('../team-signals-store.js');

async function startMockServer(handler) {
  const srv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let jsonBody = null;
    try { jsonBody = rawBody ? JSON.parse(rawBody) : null; } catch {}
    await handler(req, res, { rawBody, jsonBody });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  return {
    baseUrl,
    close: () => new Promise(r => srv.close(r)),
  };
}

test('AES-256-GCM connector vault: encrypted at rest (0600), zero plaintext leakage, AAD-bound, write-only redaction', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-con-vault-'));
  try {
    const store = createTeamSignalsStore({ dataDir: tmp });
    const botSecret = 'xoxb-super-secret-company-bot-token-9999';
    const signingSecret = 'slack-signing-secret-abcdef123456';

    const saved = store.saveConnector({
      kind: 'slack',
      name: 'Acme Slack App',
      account: 'Acme',
      defaultProject: 'core',
      allowedGroups: ['engineering'],
      config: {
        botToken: botSecret,
        signingSecret,
        projectMap: { '#billing': 'billing' },
      },
    }, { updatedBy: 'u_admin' });

    // API view MUST NEVER contain plaintext secrets
    assert.ok(saved.config.botToken.startsWith('••••'));
    assert.equal(saved.config.botTokenSet, true);
    assert.ok(saved.config.signingSecret.startsWith('••••'));
    assert.equal(saved.config.signingSecretSet, true);
    assert.ok(!JSON.stringify(saved).includes(botSecret), 'saved API object must not contain plaintext botToken');
    assert.ok(!JSON.stringify(saved).includes(signingSecret), 'saved API object must not contain plaintext signingSecret');

    // On-disk vault & SQLite must NEVER contain plaintext secrets
    const encRaw = fs.readFileSync(store.vault.storeFile, 'utf8');
    assert.ok(!encRaw.includes(botSecret), 'encrypted vault file must not contain plaintext botToken');
    assert.ok(!encRaw.includes(signingSecret), 'encrypted vault file must not contain plaintext signingSecret');
    const sqliteRaw = fs.readFileSync(store.dbPath);
    assert.ok(!sqliteRaw.includes(Buffer.from(botSecret)), 'SQLite DB must not contain plaintext botToken');

    // Permissions 0600 on key & vault file (Linux)
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(store.vault.storeFile).mode & 0o777, 0o600);
      assert.equal(fs.statSync(store.vault.keyFile).mode & 0o777, 0o600);
    }

    // Re-saving with masked placeholders preserves real secrets
    const resaved = store.saveConnector({ ...saved, name: 'Acme Slack App v2' }, { updatedBy: 'u_admin' });
    assert.equal(resaved.name, 'Acme Slack App v2');
    const internal = store.getConnectorWithSecrets(saved.id);
    assert.equal(internal.secrets.botToken, botSecret);
    assert.equal(internal.secrets.signingSecret, signingSecret);

    // Cross-connector ciphertext transplant MUST fail GCM AAD authentication!
    const other = store.saveConnector({ kind: 'slack', name: 'Other', config: { botToken: 'xoxb-other-token-1111' } });
    const parsedVault = JSON.parse(fs.readFileSync(store.vault.storeFile, 'utf8'));
    parsedVault.connectors[other.id].botToken = parsedVault.connectors[saved.id].botToken;
    fs.writeFileSync(store.vault.storeFile, JSON.stringify(parsedVault, null, 2), { mode: 0o600 });
    assert.throws(() => store.vault.resolveSecrets(other.id), /unable to authenticate|Unsupported state/i);

    store.close();
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Official Slack App connector: testConnection, paginated channel/thread poll, 429 Retry-After, chat.postMessage, DM block & HMAC webhooks', async () => {
  let historyCalls = 0;
  const postedMessages = [];
  const seenListTypes = [];

  const srv = await startMockServer((req, res, { jsonBody }) => {
    assert.equal(req.headers.authorization, 'Bearer xoxb-acme-bot');
    const u = new URL(req.url, 'http://127.0.0.1');
    res.setHeader('Content-Type', 'application/json');

    if (u.pathname === '/auth.test') {
      return res.end(JSON.stringify({ ok: true, team_id: 'T01ACME', team: 'Acme', user_id: 'U_BOT', url: 'https://acme.slack.com/' }));
    }
    if (u.pathname === '/conversations.list') {
      seenListTypes.push(u.searchParams.get('types'));
      const cur = u.searchParams.get('cursor');
      if (!cur) {
        return res.end(JSON.stringify({
          ok: true,
          channels: [
            { id: 'C01BUGS', name: 'customer-bugs', is_member: true, is_private: false },
            { id: 'D01PRIVDM', name: 'dm-alice', is_im: true, is_member: true }, // MUST be ignored!
          ],
          response_metadata: { next_cursor: 'page2' },
        }));
      }
      return res.end(JSON.stringify({
        ok: true,
        channels: [{ id: 'C02ENG', name: 'eng-alerts', is_member: true, is_private: true }],
        response_metadata: { next_cursor: '' },
      }));
    }
    if (u.pathname === '/conversations.history') {
      historyCalls++;
      // Simulate 429 rate limit on very first history call
      if (historyCalls === 1) {
        res.writeHead(429, { 'Retry-After': '0' });
        return res.end(JSON.stringify({ ok: false, error: 'ratelimited' }));
      }
      const ch = u.searchParams.get('channel');
      if (ch === 'C01BUGS') {
        return res.end(JSON.stringify({
          ok: true,
          messages: [
            { ts: '1735550000.123400', user: 'U_ALICE', text: 'Checkout fails on Safari 18', reply_count: 1 },
          ],
        }));
      }
      return res.end(JSON.stringify({ ok: true, messages: [] }));
    }
    if (u.pathname === '/conversations.replies') {
      return res.end(JSON.stringify({
        ok: true,
        messages: [
          { ts: '1735550000.123400', user: 'U_ALICE', text: 'Checkout fails on Safari 18' },
          { ts: '1735550045.999900', thread_ts: '1735550000.123400', user: 'U_BOB', text: 'Reproduced on staging!' },
        ],
      }));
    }
    if (u.pathname === '/users.info') {
      const uid = u.searchParams.get('user');
      return res.end(JSON.stringify({ ok: true, user: { id: uid, real_name: uid === 'U_ALICE' ? 'Alice Chen' : 'Bob Patel' } }));
    }
    if (u.pathname === '/chat.postMessage') {
      postedMessages.push(jsonBody);
      return res.end(JSON.stringify({ ok: true, channel: jsonBody.channel, ts: '1735550999.000100' }));
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ ok: false, error: 'not_found' }));
  });

  try {
    const connector = {
      id: 'tcon_slack1',
      kind: 'slack',
      name: 'Acme Slack',
      account: 'Acme',
      allowedGroups: ['engineering'],
      config: {
        apiBase: srv.baseUrl,
        projectMap: { '#customer-bugs': 'web-app' },
        channelGroups: { '#customer-bugs': ['support', 'engineering'] },
      },
    };
    const secrets = { botToken: 'xoxb-acme-bot', signingSecret: 'sec_slack_hmac_999' };
    const fetchOpts = { sleepImpl: async () => {} };

    // 1. Live testConnection probe
    const probe = await CC.testCompanyConnector(connector, secrets, { fetchOpts });
    assert.equal(probe.ok, true);
    assert.equal(probe.details.teamId, 'T01ACME');
    assert.equal(probe.details.webhookSigned, true);

    // 2. Paginated poll with 429 retry + thread replies + strict DM exclusion
    const polled = await CC.pollCompanyConnector(connector, secrets, {}, { fetchOpts });
    assert.equal(polled.rateLimited, true, '429 Retry-After must be handled and retried');
    assert.ok(seenListTypes.every(t => t === 'public_channel,private_channel'), 'must NEVER request im/mpim');
    assert.equal(polled.signals.length, 2, 'root message + thread reply');
    assert.equal(polled.signals[0].project, 'web-app', 'projectMap mapped #customer-bugs -> web-app');
    assert.deepEqual(polled.signals[0].allowedGroups, ['support', 'engineering']);
    assert.equal(polled.signals[0].scope, 'team');
    assert.notEqual(polled.signals[0].dedupeKey, polled.signals[1].dedupeKey, 'reply keeps distinct canonical key');

    // 3. chat.postMessage
    const posted = await CC.postSlackMessage(connector, secrets, { channel: 'C01BUGS', text: 'Approval requested' }, { fetchOpts });
    assert.equal(posted.ok, true);
    assert.equal(postedMessages.length, 1);

    // 4. Signed Events API webhooks: url_verification, valid event, tampered sig, stale replay, DM block
    const nowSec = Math.floor(Date.now() / 1000);
    const signSlack = (body, ts) => 'v0=' + crypto.createHmac('sha256', secrets.signingSecret).update(`v0:${ts}:${body}`).digest('hex');

    const challengeBody = JSON.stringify({ type: 'url_verification', challenge: 'chal_xyz_77' });
    const chalOk = CC.handleCompanyWebhook('slack', connector, secrets, {
      rawBody: challengeBody,
      headers: { 'x-slack-request-timestamp': String(nowSec), 'x-slack-signature': signSlack(challengeBody, nowSec) },
    });
    assert.equal(chalOk.ok, true);
    assert.equal(chalOk.responseBody.challenge, 'chal_xyz_77');

    // Tampered signature -> 401
    const chalBad = CC.handleCompanyWebhook('slack', connector, secrets, {
      rawBody: challengeBody,
      headers: { 'x-slack-request-timestamp': String(nowSec), 'x-slack-signature': 'v0=' + '0'.repeat(64) },
    });
    assert.equal(chalBad.ok, false);
    assert.equal(chalBad.status, 401);

    // Stale timestamp (>5 min replay) -> 401
    const staleTs = nowSec - 600;
    const chalStale = CC.handleCompanyWebhook('slack', connector, secrets, {
      rawBody: challengeBody,
      headers: { 'x-slack-request-timestamp': String(staleTs), 'x-slack-signature': signSlack(challengeBody, staleTs) },
    });
    assert.equal(chalStale.ok, false);
    assert.equal(chalStale.status, 401);
    assert.equal(chalStale.replayRejected, true);

    // Valid event matches polled canonical dedupeKey!
    const evBody = JSON.stringify({
      type: 'event_callback',
      team_id: 'T01ACME',
      event: { type: 'message', channel_type: 'channel', channel: 'C01BUGS', user: 'U_ALICE', text: 'Checkout fails on Safari 18', ts: '1735550000.123400' },
    });
    const evRes = CC.handleCompanyWebhook('slack', connector, secrets, {
      rawBody: evBody,
      headers: { 'x-slack-request-timestamp': String(nowSec), 'x-slack-signature': signSlack(evBody, nowSec) },
    });
    assert.equal(evRes.ok, true);
    assert.equal(evRes.signals.length, 1);
    assert.equal(evRes.signals[0].dedupeKey, polled.signals[0].dedupeKey, 'Slack webhook and poll produce identical dedupeKey');

    // Personal Slack DM event MUST be blocked!
    const dmBody = JSON.stringify({
      type: 'event_callback',
      team_id: 'T01ACME',
      event: { type: 'message', channel_type: 'im', channel: 'D01PRIVDM', user: 'U_ALICE', text: 'Private salary discussion', ts: '1735550555.000100' },
    });
    const dmRes = CC.handleCompanyWebhook('slack', connector, secrets, {
      rawBody: dmBody,
      headers: { 'x-slack-request-timestamp': String(nowSec), 'x-slack-signature': signSlack(dmBody, nowSec) },
    });
    assert.equal(dmRes.ok, true);
    assert.equal(dmRes.signals.length, 0, 'Slack DM must NEVER be ingested into team lane');
  } finally {
    await srv.close();
  }
});

test('Official GitHub Org connector: testConnection, paginated org poll, projectMap & X-Hub-Signature-256 webhook', async () => {
  const srv = await startMockServer((req, res) => {
    assert.equal(req.headers.authorization, 'Bearer ghp_org_token');
    const u = new URL(req.url, 'http://127.0.0.1');
    res.setHeader('Content-Type', 'application/json');
    if (u.pathname === '/orgs/acme') return res.end(JSON.stringify({ login: 'acme', id: 1 }));
    if (u.pathname === '/orgs/acme/repos') {
      return res.end(JSON.stringify([{ full_name: 'acme/web', archived: false }]));
    }
    if (u.pathname === '/repos/acme/web/issues') {
      return res.end(JSON.stringify([
        { number: 12, title: 'Fix SSO redirect', body: 'Breaks on Safari', html_url: 'https://github.com/acme/web/issues/12', state: 'open', updated_at: new Date().toISOString(), user: { login: 'carol' } },
      ]));
    }
    if (u.pathname === '/repos/acme/web/issues/comments') {
      return res.end(JSON.stringify([
        { id: 8801, body: 'Patch incoming', html_url: 'https://github.com/acme/web/issues/12#issuecomment-8801', issue_url: 'https://api.github.com/repos/acme/web/issues/12', updated_at: new Date().toISOString(), user: { login: 'dave' } },
      ]));
    }
    if (u.pathname === '/repos/acme/web/actions/runs') {
      return res.end(JSON.stringify({
        workflow_runs: [
          { id: 5001, run_attempt: 1, name: 'CI', head_branch: 'main', conclusion: 'failure', html_url: 'https://github.com/acme/web/actions/runs/5001', updated_at: new Date().toISOString(), actor: { login: 'dave' } },
        ],
      }));
    }
    res.statusCode = 404; res.end('{}');
  });

  try {
    const connector = {
      id: 'tcon_gh1',
      kind: 'github',
      name: 'Acme GitHub',
      config: { apiBase: srv.baseUrl, org: 'acme', projectMap: { 'acme/web': 'web-app' } },
    };
    const secrets = { token: 'ghp_org_token', webhookSecret: 'gh_wh_secret_123' };

    const probe = await CC.testCompanyConnector(connector, secrets);
    assert.equal(probe.ok, true);
    assert.equal(probe.account, 'acme');

    const polled = await CC.pollCompanyConnector(connector, secrets, {});
    assert.equal(polled.signals.length, 3, 'issue + comment + CI failure');
    assert.ok(polled.signals.every(s => s.project === 'web-app'));

    // Signed GitHub webhook
    const payload = JSON.stringify({
      action: 'opened',
      repository: { full_name: 'acme/web' },
      sender: { login: 'carol' },
      issue: { number: 12, title: 'Fix SSO redirect', body: 'Breaks on Safari', html_url: 'https://github.com/acme/web/issues/12', updated_at: new Date().toISOString() },
    });
    const goodSig = 'sha256=' + crypto.createHmac('sha256', secrets.webhookSecret).update(payload).digest('hex');
    const okHook = CC.handleCompanyWebhook('github', connector, secrets, {
      rawBody: payload,
      headers: { 'x-github-event': 'issues', 'x-hub-signature-256': goodSig, 'x-github-delivery': 'deliv-1' },
    });
    assert.equal(okHook.ok, true);
    assert.equal(okHook.signals.length, 1);
    assert.equal(okHook.signals[0].dedupeKey, polled.signals[0].dedupeKey);

    // Tampered signature -> 401
    const badHook = CC.handleCompanyWebhook('github', connector, secrets, {
      rawBody: payload,
      headers: { 'x-github-event': 'issues', 'x-hub-signature-256': 'sha256=' + 'f'.repeat(64) },
    });
    assert.equal(badHook.ok, false);
    assert.equal(badHook.status, 401);
  } finally {
    await srv.close();
  }
});

test('Official Google Workspace (Service Account RS256 + Gmail/Calendar/Drive) & Microsoft 365 (Graph) connectors', async () => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  let verifiedJwt = false;

  const googleSrv = await startMockServer((req, res, { rawBody }) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    res.setHeader('Content-Type', 'application/json');
    if (u.pathname === '/token') {
      const form = new URLSearchParams(rawBody);
      if (form.get('grant_type') === 'urn:ietf:params:oauth:grant-type:jwt-bearer') {
        const jwt = form.get('assertion');
        const [hdr, claim, sig] = jwt.split('.');
        const verify = crypto.createVerify('RSA-SHA256');
        verify.update(`${hdr}.${claim}`);
        assert.equal(verify.verify(publicKey, Buffer.from(sig, 'base64url')), true, 'RS256 service account JWT must verify');
        const parsedClaim = JSON.parse(Buffer.from(claim, 'base64url').toString('utf8'));
        assert.equal(parsedClaim.sub, 'support@acme.com');
        verifiedJwt = true;
      }
      return res.end(JSON.stringify({ access_token: 'ya29_test_google_tok', expires_in: 3600 }));
    }
    assert.equal(req.headers.authorization, 'Bearer ya29_test_google_tok');
    if (u.pathname === '/gmail/v1/users/me/profile') {
      return res.end(JSON.stringify({ emailAddress: 'support@acme.com', messagesTotal: 42 }));
    }
    if (u.pathname === '/gmail/v1/users/me/messages') {
      return res.end(JSON.stringify({ messages: [{ id: 'gm_101' }] }));
    }
    if (u.pathname === '/gmail/v1/users/me/messages/gm_101') {
      return res.end(JSON.stringify({
        id: 'gm_101',
        threadId: 'th_101',
        internalDate: String(Date.now()),
        payload: {
          mimeType: 'text/plain',
          headers: [
            { name: 'From', value: 'Customer <cust@buyer.io>' },
            { name: 'Subject', value: 'SSO setup help' },
            { name: 'Message-ID', value: '<cust-msg-101@buyer.io>' },
          ],
          body: { data: Buffer.from('Hello support, how do we enable OIDC?', 'utf8').toString('base64url') },
        },
      }));
    }
    if (u.pathname.includes('/calendars/primary/events')) {
      return res.end(JSON.stringify({
        items: [{ id: 'ev_1', summary: 'Customer Onboarding Call', start: { dateTime: new Date().toISOString() }, organizer: { email: 'ops@acme.com' } }],
      }));
    }
    if (u.pathname === '/changes/startPageToken') return res.end(JSON.stringify({ startPageToken: '10' }));
    if (u.pathname === '/changes') {
      return res.end(JSON.stringify({
        newStartPageToken: '11',
        changes: [{ fileId: 'drv_1', file: { id: 'drv_1', name: 'Q1 Roadmap.docx', mimeType: 'application/vnd.google-apps.document', modifiedTime: new Date().toISOString(), lastModifyingUser: { displayName: 'Alice' } } }],
      }));
    }
    res.statusCode = 404; res.end('{}');
  });

  const msSrv = await startMockServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    res.setHeader('Content-Type', 'application/json');
    if (u.pathname === '/oauth2/token') {
      return res.end(JSON.stringify({ access_token: 'ms_graph_tok', expires_in: 3600 }));
    }
    assert.equal(req.headers.authorization, 'Bearer ms_graph_tok');
    if (u.pathname === '/users/support%40acme.com') {
      return res.end(JSON.stringify({ displayName: 'Support Shared Mailbox', mail: 'support@acme.com' }));
    }
    if (u.pathname === '/users/support%40acme.com/mailFolders/inbox/messages') {
      return res.end(JSON.stringify({
        value: [{
          id: 'm365_1',
          internetMessageId: '<cust-msg-101@buyer.io>',
          subject: 'SSO setup help',
          receivedDateTime: new Date().toISOString(),
          from: { emailAddress: { name: 'Customer', address: 'cust@buyer.io' } },
          body: { contentType: 'html', content: '<p>Hello support, how do we enable OIDC?</p>' },
        }],
      }));
    }
    res.statusCode = 404; res.end('{}');
  });

  try {
    const gConn = {
      id: 'tcon_gws1',
      kind: 'google_workspace',
      name: 'Acme Support Workspace',
      config: {
        tokenUri: `${googleSrv.baseUrl}/token`,
        gmailApiBase: googleSrv.baseUrl,
        calendarApiBase: googleSrv.baseUrl,
        driveApiBase: googleSrv.baseUrl,
        serviceAccountEmail: 'chattering-bot@acme.iam.gserviceaccount.com',
        sharedEmail: 'support@acme.com',
        watchGmail: true,
        watchCalendar: true,
        calendarIds: ['primary'],
        watchDrive: true,
      },
    };
    const gSecrets = { privateKey: privPem };

    const gProbe = await CC.testCompanyConnector(gConn, gSecrets);
    assert.equal(gProbe.ok, true);
    assert.equal(verifiedJwt, true);

    const gPolled = await CC.pollCompanyConnector(gConn, gSecrets, {});
    assert.equal(gPolled.signals.length, 3, 'Gmail + Calendar + Drive');
    assert.ok(gPolled.signals.some(s => s.source === 'email'));
    assert.ok(gPolled.signals.some(s => s.source === 'calendar'));
    assert.ok(gPolled.signals.some(s => s.source === 'drive'));

    // Reusable Personal OAuth URL builder
    const authUrl = CC.buildGoogleOAuthAuthorizeUrl({ clientId: 'cid', redirectUri: 'https://chat.acme.com/cb', state: 'st1' });
    assert.match(authUrl, /client_id=cid/);
    assert.match(authUrl, /access_type=offline/);

    // Microsoft 365 Graph shared mailbox
    const mConn = {
      id: 'tcon_m365',
      kind: 'microsoft_365',
      name: 'Acme M365',
      config: {
        tokenUri: `${msSrv.baseUrl}/oauth2/token`,
        graphApiBase: msSrv.baseUrl,
        mailbox: 'support@acme.com',
        clientId: 'ms-client-id',
      },
    };
    const mSecrets = { clientSecret: 'ms-client-secret' };
    const mProbe = await CC.testCompanyConnector(mConn, mSecrets);
    assert.equal(mProbe.ok, true);
    const mPolled = await CC.pollCompanyConnector(mConn, mSecrets, {});
    assert.equal(mPolled.signals.length, 1);
    // Same RFC Message-ID across Gmail and M365 produces IDENTICAL canonical dedupeKey!
    const gmailSig = gPolled.signals.find(s => s.source === 'email');
    assert.equal(mPolled.signals[0].dedupeKey, gmailSig.dedupeKey);
  } finally {
    await googleSrv.close();
    await msSrv.close();
  }
});

test('Official Linear (GraphQL + Linear-Signature webhook) & Jira connectors', async () => {
  const linSrv = await startMockServer((req, res, { jsonBody }) => {
    assert.equal(req.headers.authorization, 'lin_api_test_key');
    res.setHeader('Content-Type', 'application/json');
    if (String(jsonBody && jsonBody.query).includes('TestConnection')) {
      return res.end(JSON.stringify({ data: { viewer: { id: 'v1', name: 'Bot' }, organization: { id: 'o1', name: 'Acme', urlKey: 'acme' } } }));
    }
    return res.end(JSON.stringify({
      data: {
        issues: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [{
            id: 'lin_uuid_1',
            identifier: 'ENG-77',
            title: 'Memory leak in worker pool',
            description: 'RSS grows 50MB/hour',
            url: 'https://linear.app/acme/issue/ENG-77',
            updatedAt: new Date().toISOString(),
            createdAt: new Date().toISOString(),
            priority: 1,
            state: { name: 'Triage', type: 'triage' },
            team: { key: 'ENG', name: 'Engineering' },
            creator: { name: 'Alice', email: 'alice@acme.com' },
            comments: { nodes: [] },
          }],
        },
      },
    }));
  });

  const jiraSrv = await startMockServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    const u = new URL(req.url, 'http://127.0.0.1');
    if (u.pathname === '/rest/api/3/myself') return res.end(JSON.stringify({ displayName: 'Jira Bot', emailAddress: 'bot@acme.com' }));
    if (u.pathname === '/rest/api/3/search/jql') {
      return res.end(JSON.stringify({
        issues: [{
          id: '10001',
          key: 'OPS-12',
          fields: {
            summary: 'Rotate staging TLS cert',
            description: 'Expires in 7 days',
            status: { name: 'Open' },
            project: { key: 'OPS' },
            reporter: { displayName: 'Ops' },
            updated: new Date().toISOString(),
          },
        }],
      }));
    }
    res.statusCode = 404; res.end('{}');
  });

  try {
    const lConn = {
      id: 'tcon_lin1',
      kind: 'linear',
      name: 'Acme Linear',
      config: { apiUrl: linSrv.baseUrl, teamKeys: ['ENG'], projectMap: { ENG: 'core' } },
    };
    const lSecrets = { apiKey: 'lin_api_test_key', webhookSecret: 'lin_wh_sec_456' };

    const lProbe = await CC.testCompanyConnector(lConn, lSecrets);
    assert.equal(lProbe.ok, true);
    const lPolled = await CC.pollCompanyConnector(lConn, lSecrets, {});
    assert.equal(lPolled.signals.length, 1);
    assert.equal(lPolled.signals[0].project, 'core');

    // Valid Linear webhook -> matches polled canonical key
    const linBody = JSON.stringify({
      type: 'Issue',
      action: 'create',
      webhookTimestamp: Date.now(),
      data: { id: 'lin_uuid_1', identifier: 'ENG-77', title: 'Memory leak in worker pool', team: { key: 'ENG' } },
    });
    const linSig = crypto.createHmac('sha256', lSecrets.webhookSecret).update(linBody).digest('hex');
    const lHookOk = CC.handleCompanyWebhook('linear', lConn, lSecrets, {
      rawBody: linBody,
      headers: { 'linear-signature': linSig },
    });
    assert.equal(lHookOk.ok, true);
    assert.equal(lHookOk.signals[0].dedupeKey, lPolled.signals[0].dedupeKey);

    // Tampered Linear signature -> 401
    const lHookBad = CC.handleCompanyWebhook('linear', lConn, lSecrets, {
      rawBody: linBody,
      headers: { 'linear-signature': '0'.repeat(64) },
    });
    assert.equal(lHookBad.ok, false);
    assert.equal(lHookBad.status, 401);

    // Stale Linear webhookTimestamp -> 401
    const staleBody = JSON.stringify({ type: 'Issue', webhookTimestamp: Date.now() - 600 * 1000, data: { id: 'x', identifier: 'ENG-99' } });
    const staleSig = crypto.createHmac('sha256', lSecrets.webhookSecret).update(staleBody).digest('hex');
    const lHookStale = CC.handleCompanyWebhook('linear', lConn, lSecrets, {
      rawBody: staleBody,
      headers: { 'linear-signature': staleSig },
    });
    assert.equal(lHookStale.ok, false);
    assert.equal(lHookStale.status, 401);

    // Jira probe + poll
    const jConn = { id: 'tcon_jira1', kind: 'jira', name: 'Acme Jira', config: { apiBase: jiraSrv.baseUrl, email: 'bot@acme.com' } };
    const jSecrets = { apiToken: 'jira-tok', webhookSecret: 'jira-wh-sec' };
    assert.equal((await CC.testCompanyConnector(jConn, jSecrets)).ok, true);
    const jPolled = await CC.pollCompanyConnector(jConn, jSecrets, {});
    assert.equal(jPolled.signals.length, 1);
    assert.equal(jPolled.signals[0].source, 'jira');
  } finally {
    await linSrv.close();
    await jiraSrv.close();
  }
});
