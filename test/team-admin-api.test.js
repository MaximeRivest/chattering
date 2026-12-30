'use strict';
// End-to-end API & infrastructure tests for Mission 2 (design/124):
//   1. Real Chattering server.js with /api/team/* admin routes, live OIDC
//      discovery + JWKS verification, atomic setup wizard save, SSO group sync,
//      RBAC (members get 403), live SSE + Remote Hands WS + Project-Env
//      workspace instant offboarding, last-owner protection, audit JSON/CSV
//      export with zero secret leaks, and backup-info reporting.
//   2. Real deploy/server/backup-restore.sh online SQLite backup, integrity
//      verification, dry-run, corrupt archive rejection, and verified restore.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');
const { homeEnv } = require('./helpers/home-env.js');
const { registerConsole, consoleFetch } = require('./helpers/console-fetch.js');

const REPO_ROOT = path.join(__dirname, '..');

async function startStandInIdp() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'idp1', use: 'sig', alg: 'RS256' };
  const codes = new Map();
  const state = {
    issuer: '',
    claims: {
      sub: 'emp-42',
      email: 'grace@startup.test',
      email_verified: true,
      name: 'Grace Hopper',
      groups: ['ml-eng', 'platform'],
    },
  };

  const sign = payload => {
    const h = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'idp1', typ: 'JWT' })).toString('base64url');
    const b = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = crypto.sign('sha256', Buffer.from(h + '.' + b), privateKey).toString('base64url');
    return `${h}.${b}.${sig}`;
  };

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, state.issuer);
    if (u.pathname === '/.well-known/openid-configuration') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({
        issuer: state.issuer,
        authorization_endpoint: state.issuer + '/authorize',
        token_endpoint: state.issuer + '/token',
        jwks_uri: state.issuer + '/jwks',
        id_token_signing_alg_values_supported: ['RS256'],
      }));
    }
    if (u.pathname === '/jwks') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ keys: [jwk] }));
    }
    if (u.pathname === '/authorize') {
      const code = crypto.randomBytes(8).toString('hex');
      codes.set(code, {
        nonce: u.searchParams.get('nonce'),
        challenge: u.searchParams.get('code_challenge'),
        redirect: u.searchParams.get('redirect_uri'),
      });
      res.writeHead(302, { Location: u.searchParams.get('redirect_uri') + '?code=' + code + '&state=' + encodeURIComponent(u.searchParams.get('state')) });
      return res.end();
    }
    if (u.pathname === '/token') {
      let body = '';
      for await (const c of req) body += c;
      const f = new URLSearchParams(body);
      const saved = codes.get(f.get('code'));
      codes.delete(f.get('code'));
      const basic = Buffer.from(String(req.headers.authorization || '').replace(/^Basic /, ''), 'base64').toString();
      const verified = saved && crypto.createHash('sha256').update(f.get('code_verifier') || '').digest('base64url') === saved.challenge && f.get('redirect_uri') === saved.redirect;
      if (!verified || basic !== 'chattering-client:top-secret-client-val') {
        res.statusCode = 400;
        return res.end(JSON.stringify({ error: 'invalid_grant' }));
      }
      const nowSec = Math.floor(Date.now() / 1000);
      const idToken = sign({
        iss: state.issuer,
        aud: 'chattering-client',
        iat: nowSec,
        exp: nowSec + 300,
        nonce: saved.nonce,
        ...state.claims,
      });
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ id_token: idToken, access_token: 'at', token_type: 'Bearer' }));
    }
    res.statusCode = 404;
    res.end();
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  state.issuer = 'http://127.0.0.1:' + server.address().port;
  state.close = () => new Promise(resolve => server.close(resolve));
  return state;
}

async function freePort() {
  return new Promise(resolve => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
  });
}

test('full server E2E: setup wizard, SSO test & group sync, RBAC 403, live WS/SSE/workspace offboarding, audit export & backup-info', { timeout: 60000 }, async t => {
  const idp = await startStandInIdp();
  t.after(() => idp.close());

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-m2-e2e-'));
  const port = await freePort();
  registerConsole(port, 'owner-tok');

  const child = spawn(process.execPath, ['server.js'], {
    cwd: REPO_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      ...homeEnv(home),
      PORT: String(port),
      CHATTERING_HOST: '127.0.0.1',
      CHATTERING_TLS_PORT: '0',
      CHATTERING_PREVIEW_PORT: '0',
      CHATTERING_PREVIEW_TLS_PORT: '0',
      CHATTERING_PUBLIC_URL: '',
      CHATTERING_LAN: '',
      CHATTERING_TOKEN: 'owner-tok',
      CHATTERING_NO_WATCH: '1',
      CHATTERING_NO_LEDGER: '1',
      CHATTERING_NO_SYNC: '1',
      CHATTERING_DISABLE_DELEGATION_CALLBACKS: '1',
      CHATTERING_PROJECT_ENV_ALLOW_MOCK: '1',
      CHATTERING_DELEGATION: '',
      CHATTERING_CONV_ID: '',
      CHATTERING_NODE_ID: '',
      CHATTERING_SESSION: '',
    },
  });
  let logs = '';
  child.stdout.on('data', b => { logs += b; });
  child.stderr.on('data', b => { logs += b; });
  t.after(() => require('./helpers/cleanup.js').stopAndRemove(child, home));

  const base = `http://127.0.0.1:${port}`;
  let healthy = false;
  for (let i = 0; i < 150; i++) {
    try {
      const r = await fetch(base + '/health');
      if (r.ok) { healthy = true; break; }
    } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  assert.equal(healthy, true, 'server failed to boot:\n' + logs.slice(-2000));

  // 1. Setup status checklist works for owner
  const statusRes = await consoleFetch(base + '/api/team/setup-status');
  assert.equal(statusRes.status, 200);
  const status0 = await statusRes.json();
  assert.ok(Array.isArray(status0.checklist) && status0.checklist.length >= 5);
  assert.equal(status0.sso.configured, false);

  // 2. Live OIDC discovery + JWKS probe before saving
  const probeOk = await consoleFetch(base + '/api/team/sso/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ issuer: idp.issuer }),
  });
  assert.equal(probeOk.status, 200);
  const probeData = await probeOk.json();
  assert.equal(probeData.ok, true);
  assert.equal(probeData.keyCount, 1);

  const probeBad = await consoleFetch(base + '/api/team/sso/test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ issuer: 'http://127.0.0.1:1' }),
  });
  assert.equal(probeBad.status, 400);

  // 3. Atomic Setup Wizard rejects unreachable SSO issuer before saving
  const badSave = await consoleFetch(base + '/api/team/setup-wizard', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sso: { issuer: 'http://127.0.0.1:1', clientId: 'x' } }),
  });
  assert.equal(badSave.status, 400);
  assert.equal((await badSave.json()).code, 'SSO_PROBE_FAILED');

  // 4. Atomic Setup Wizard saves SSO + budgets + provisioning mode cleanly
  const wizardRes = await consoleFetch(base + '/api/team/setup-wizard', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      isolation: 'household',
      budgets: { monthlyPerPerson: 50 },
      sso: {
        name: 'Startup SSO',
        issuer: idp.issuer,
        clientId: 'chattering-client',
        clientSecret: 'top-secret-client-val',
        allowedDomains: ['startup.test'],
        autoProvision: true,
        syncGroups: true,
        groupsClaim: 'groups',
        adminGroups: ['chattering-admins'],
        sessionHours: 12,
        provisioningMode: 'workspace-only',
      },
    }),
  });
  assert.equal(wizardRes.status, 200, logs.slice(-1000));
  const wizardOut = await wizardRes.json();
  assert.equal(wizardOut.ok, true);
  assert.equal(wizardOut.ssoProbe.keyCount, 1);
  assert.equal(wizardOut.setupStatus.sso.configured, true);
  assert.equal(wizardOut.setupStatus.sso.hasClientSecret, true);
  assert.equal(wizardOut.setupStatus.budgets.monthlyPerPerson, 50);

  // 5. Teammate signs in via SSO -> auto-provisioned + groups synced!
  const step1 = await fetch(base + '/auth/sso?next=/', { redirect: 'manual' });
  const step2 = await fetch(step1.headers.get('location'), { redirect: 'manual' });
  const step3 = await fetch(step2.headers.get('location'), { redirect: 'manual' });
  assert.equal(step3.status, 302);
  const memberCookie = (step3.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(memberCookie.includes('='));

  const meRes = await fetch(base + '/api/users', { headers: { Cookie: memberCookie } });
  const meData = await meRes.json();
  assert.equal(meData.me.name, 'Grace Hopper');
  assert.deepEqual(meData.me.groups, ['ml-eng', 'platform']);
  const graceId = meData.me.id;

  // 6. RBAC: Member gets 403 on ALL /api/team/* admin routes!
  for (const [method, route] of [
    ['GET', '/api/team/setup-status'],
    ['POST', '/api/team/setup-wizard'],
    ['POST', '/api/team/sso/test'],
    ['POST', '/api/team/offboard'],
    ['POST', '/api/team/sessions/revoke'],
    ['GET', '/api/team/audit'],
    ['GET', '/api/team/audit/export?format=csv'],
    ['GET', '/api/team/backup-info'],
  ]) {
    const r = await fetch(base + route, {
      method,
      headers: {
        Cookie: memberCookie,
        Origin: base,
        ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(method === 'POST' ? { body: '{}' } : {}),
    });
    assert.equal(r.status, 403, `member must receive 403 on ${method} ${route}`);
  }

  // 7. Grace opens live SSE stream, launches a Mission 4 mock workspace, and pairs a live Mission 5 personal Remote Hands WS!
  const sseAbort = new AbortController();
  const sseRes = await fetch(base + '/api/events', {
    headers: { Cookie: memberCookie },
    signal: sseAbort.signal,
  });
  assert.equal(sseRes.status, 200);
  const sseReader = sseRes.body.getReader();
  const firstChunk = await sseReader.read();
  assert.equal(firstChunk.done, false);

  // Create a Mission 4 mock project-env workspace owned by Grace
  const wsProjectDir = path.join(home, 'grace-project');
  fs.mkdirSync(path.join(wsProjectDir, '.chattering'), { recursive: true });
  fs.writeFileSync(path.join(wsProjectDir, '.chattering', 'env.json'), JSON.stringify({ name: 'grace-env', driver: 'mock' }));
  const createWsRes = await fetch(base + '/api/project-envs/workspaces', {
    method: 'POST',
    headers: { Cookie: memberCookie, Origin: base, 'Content-Type': 'application/json' },
    body: JSON.stringify({ project: 'grace-project', projectPath: wsProjectDir, driver: 'mock' }),
  });
  assert.equal(createWsRes.status, 201, await createWsRes.clone().text());
  const createdWs = (await createWsRes.json()).workspace;
  assert.equal(createdWs.state, 'ready');

  // Pair & connect a real personal Remote Hands WebSocket node for Grace
  const pairStart = await (await fetch(base + '/api/v2/remote-hands/pair', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Grace Laptop', mode: 'laptop', allowedDirs: [wsProjectDir] }),
  })).json();
  const pairApproveRes = await fetch(base + '/api/v2/remote-nodes/pair/approve', {
    method: 'POST',
    headers: { Cookie: memberCookie, Origin: base, 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: pairStart.code, scope: 'personal' }),
  });
  assert.equal(pairApproveRes.status, 200);
  const pollOut = await (await fetch(base + '/api/v2/remote-hands/pair/poll', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ pairing: pairStart.pairing }),
  })).json();
  assert.equal(pollOut.state, 'enrolled');
  assert.ok(pollOut.token && pollOut.token.startsWith('chn_'));

  // Connect live WebSocket to /api/v2/remote-hands/ws
  const wsUrl = `ws://127.0.0.1:${port}/api/v2/remote-hands/ws`;
  const nodeWs = new WebSocket(wsUrl, { headers: { Authorization: 'Bearer ' + pollOut.token } });
  let nodeCloseCode = null;
  const nodeClosedPromise = new Promise(resolve => {
    nodeWs.addEventListener('close', ev => { nodeCloseCode = ev.code; resolve(ev.code); });
  });
  await new Promise((resolve, reject) => {
    nodeWs.addEventListener('open', () => {
      nodeWs.send(JSON.stringify({
        type: 'hello',
        protocolVersion: 1,
        mode: 'laptop',
        hardware: { platform: 'linux', arch: 'x64' },
        harnesses: ['pi'],
        allowedDirs: [wsProjectDir],
        maxAccess: 'ask',
        paused: false,
      }));
    });
    nodeWs.addEventListener('message', ev => {
      const msg = JSON.parse(String(ev.data));
      if (msg.type === 'hello_ack') resolve();
    });
    nodeWs.addEventListener('error', reject);
  });

  // 8. Owner attempts to offboard owner -> MUST be refused with 409!
  const usersNow = (await (await consoleFetch(base + '/api/users')).json()).users;
  const ownerUser = usersNow.find(u => u.role === 'owner');
  const offboardOwnerRes = await consoleFetch(base + '/api/team/offboard', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId: ownerUser.id }),
  });
  assert.equal(offboardOwnerRes.status, 409);

  // 9. Owner executes One-Click Instant Offboarding for Grace!
  const offRes = await consoleFetch(base + '/api/team/offboard', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ userId: graceId, reason: 'Contract ended', destroyWorkspaces: false }),
  });
  assert.equal(offRes.status, 200);
  const receipt = await offRes.json();
  assert.equal(receipt.ok, true);
  assert.equal(receipt.user.disabled, true);
  assert.ok(receipt.revoked.credentials >= 1);
  assert.ok(receipt.revoked.sseConnections >= 1);
  assert.equal(receipt.revoked.remoteNodes, 1);
  assert.equal(receipt.revoked.workspaces.length, 1);
  assert.equal(receipt.revoked.workspaces[0].state, 'sleeping');
  assert.ok(receipt.auditId);

  // Remote node WebSocket MUST have been closed immediately with 4003 REVOKED!
  await Promise.race([
    nodeClosedPromise,
    new Promise((_, reject) => setTimeout(() => reject(new Error('Remote node WS did not close on offboard')), 5000)),
  ]);
  assert.equal(nodeCloseCode, 4003);

  // SSE stream MUST close immediately on offboard!
  let sseEnded = false;
  for (let i = 0; i < 10; i++) {
    const nxt = await Promise.race([
      sseReader.read(),
      new Promise(r => setTimeout(() => r({ timeout: true }), 2000)),
    ]);
    if (nxt.done) { sseEnded = true; break; }
    if (nxt.timeout) break;
  }
  sseAbort.abort();
  assert.equal(sseEnded, true, 'SSE stream must close immediately upon offboarding');

  // Grace's existing cookie MUST immediately fail with 401!
  const afterCookieRes = await fetch(base + '/api/users', { headers: { Cookie: memberCookie } });
  assert.equal(afterCookieRes.status, 401);

  // Workspace is verified sleeping via owner API
  const wsAfter = await (await consoleFetch(base + '/api/project-envs/workspaces')).json();
  const graceWsAfter = wsAfter.workspaces.find(w => w.id === createdWs.id);
  assert.equal(graceWsAfter.state, 'sleeping');

  // 10. Audit query & JSON/CSV exports work and contain ZERO secrets!
  const auditRes = await consoleFetch(base + '/api/team/audit?limit=100');
  assert.equal(auditRes.status, 200);
  const auditOut = await auditRes.json();
  const actions = auditOut.entries.map(e => e.action);
  assert.ok(actions.includes('team.setup_wizard_saved'));
  assert.ok(actions.includes('sso.signin'));
  assert.ok(actions.includes('remote_node.enrolled'));
  assert.ok(actions.includes('user.offboarded'));

  const jsonExportRes = await consoleFetch(base + '/api/team/audit/export?format=json');
  assert.equal(jsonExportRes.status, 200);
  assert.match(jsonExportRes.headers.get('content-disposition') || '', /attachment; filename="chattering-audit-/);
  const jsonText = await jsonExportRes.text();
  assert.equal(jsonText.includes('top-secret-client-val'), false, 'OIDC client secret must never appear in audit export');
  assert.equal(jsonText.includes(pollOut.token), false, 'Remote node bearer token must never appear in audit export');

  const csvExportRes = await consoleFetch(base + '/api/team/audit/export?format=csv');
  assert.equal(csvExportRes.status, 200);
  assert.match(csvExportRes.headers.get('content-type') || '', /^text\/csv/);
  const csvText = await csvExportRes.text();
  assert.ok(csvText.startsWith('id,ts,action,actorId,actorName,targetType,targetId,ip,ok,detail\r\n'));
  assert.ok(csvText.includes('user.offboarded'));

  // 11. Backup info reports paths, SQLite DBs, and WAL health
  const backupInfoRes = await consoleFetch(base + '/api/team/backup-info');
  assert.equal(backupInfoRes.status, 200);
  const binfo = await backupInfoRes.json();
  assert.ok(binfo.paths.data);
  assert.ok(binfo.databases.some(d => d.relPath.endsWith('state.db')));
  assert.equal(binfo.walHealthy, true);
});

test('backup-restore.sh round-trip: online WAL SQLite backup, verify, dry-run, and full restore', { timeout: 60000 }, t => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-backup-test-'));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));

  const script = path.join(REPO_ROOT, 'deploy', 'server', 'backup-restore.sh');
  const hubDir = path.join(work, 'hub');
  const backupDir = path.join(work, 'backups');
  const restoreDir = path.join(work, 'restored-hub');

  fs.mkdirSync(path.join(hubDir, 'config'), { recursive: true });
  fs.mkdirSync(path.join(hubDir, 'data', 'project-envs'), { recursive: true });
  fs.mkdirSync(path.join(hubDir, 'notes'), { recursive: true });
  fs.mkdirSync(path.join(hubDir, 'cache'), { recursive: true });

  fs.writeFileSync(path.join(hubDir, 'config', 'settings.json'), JSON.stringify({ isolation: 'per-person', publicUrl: 'https://team.test' }) + '\n', { mode: 0o600 });
  fs.writeFileSync(path.join(hubDir, 'config', 'users.json'), JSON.stringify({ v: 1, users: [{ id: 'u_1', name: 'Owner', role: 'owner' }] }) + '\n', { mode: 0o600 });
  fs.writeFileSync(path.join(hubDir, 'data', 'audit-log.jsonl'), '{"id":"aud_1","action":"sso.signin"}\n', { mode: 0o600 });
  fs.writeFileSync(path.join(hubDir, 'notes', 'mission.md'), '# Mission 2 durable note\n');
  fs.writeFileSync(path.join(hubDir, 'cache', 'transient-index.bin'), 'should-not-be-backed-up');

  // Create a live WAL-mode SQLite DB and keep an open connection while backing up!
  const dbPath = path.join(hubDir, 'data', 'v2-notebook.db');
  const liveDb = new DatabaseSync(dbPath);
  t.after(() => { try { liveDb.close(); } catch {} });
  liveDb.exec('PRAGMA journal_mode = WAL;');
  liveDb.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL);');
  liveDb.prepare('INSERT INTO items (label) VALUES (?)').run('alpha-wal-row');
  liveDb.prepare('INSERT INTO items (label) VALUES (?)').run('beta-wal-row');

  // 1. Dry-run backup creates nothing
  const dryOut = execFileSync('bash', [script, 'backup', '--hub-dir', hubDir, '--out', backupDir, '--dry-run'], { encoding: 'utf8' });
  assert.match(dryOut, /\[dry-run\].*v2-notebook\.db/);
  assert.equal(fs.existsSync(backupDir), false);

  // 2. Real online backup while liveDb stays open in WAL mode
  const archive = path.join(backupDir, 'chattering-test-backup.tar.gz');
  const bkOut = execFileSync('bash', [script, 'backup', '--hub-dir', hubDir, '--out', archive], { encoding: 'utf8' });
  assert.match(bkOut, /integrity=ok/);
  assert.equal(fs.existsSync(archive), true);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(archive).mode & 0o777, 0o600);
  }

  // Verify last-backup.json metadata was recorded in HUB_DIR/data
  const lastMeta = JSON.parse(fs.readFileSync(path.join(hubDir, 'data', 'last-backup.json'), 'utf8'));
  assert.equal(lastMeta.integrity, 'ok');
  assert.equal(lastMeta.databasesCount, 1);

  // 3. Verify command succeeds
  const verOut = execFileSync('bash', [script, 'verify', archive], { encoding: 'utf8' });
  assert.match(verOut, /SQLite DB integrity check\(s\) OK/);

  // 4. Restore into a fresh empty hub directory
  execFileSync('bash', [script, 'restore', archive, '--hub-dir', restoreDir], { encoding: 'utf8' });
  assert.equal(fs.existsSync(path.join(restoreDir, 'cache', 'transient-index.bin')), false, 'transient cache must be excluded from backup');
  assert.equal(fs.readFileSync(path.join(restoreDir, 'notes', 'mission.md'), 'utf8'), '# Mission 2 durable note\n');
  assert.equal(JSON.parse(fs.readFileSync(path.join(restoreDir, 'config', 'settings.json'), 'utf8')).publicUrl, 'https://team.test');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.join(restoreDir, 'config', 'users.json')).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(restoreDir, 'data', 'audit-log.jsonl')).mode & 0o777, 0o600);
  }

  // Open restored SQLite DB and verify exact WAL rows survived & PRAGMA integrity_check === ok
  const restoredDb = new DatabaseSync(path.join(restoreDir, 'data', 'v2-notebook.db'), { readOnly: true });
  t.after(() => { try { restoredDb.close(); } catch {} });
  const integrity = restoredDb.prepare('PRAGMA integrity_check;').get();
  assert.equal(Object.values(integrity)[0], 'ok');
  const rows = restoredDb.prepare('SELECT label FROM items ORDER BY id').all().map(r => r.label);
  assert.deepEqual(rows, ['alpha-wal-row', 'beta-wal-row']);

  // 5. Restore over non-empty target refuses without --force, succeeds with --force saving .pre-restore snapshot
  assert.throws(() => execFileSync('bash', [script, 'restore', archive, '--hub-dir', restoreDir], { stdio: 'pipe' }));
  execFileSync('bash', [script, 'restore', archive, '--hub-dir', restoreDir, '--force'], { encoding: 'utf8' });
  const preSnapshots = fs.readdirSync(restoreDir).filter(n => n.startsWith('.pre-restore-'));
  assert.equal(preSnapshots.length, 1, 'pre-restore safety snapshot must be preserved');
});
