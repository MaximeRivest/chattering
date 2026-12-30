'use strict';
// End-to-end HTTP API & RBAC verification for Standardized Cloud Project
// Environments (design/121) against a real isolated `server.js` instance:
//   - Isolated temp HOME/XDG/cache/data, random port, zero production touches
//   - /api/project-envs/drivers, /inspect, /workspaces, /:id/{wake,sleep,fork,exec,logs,destroy}
//   - /api/project-envs/secrets (write-only masking: plaintext NEVER echoed back!)
//   - /api/project-envs/approve-privileges (owner/admin ONLY)
//   - RBAC: Owner vs Member vs Guest enforcement (including teammate fork handoff!)
//   - /api/v2/conversations with executionTarget: { kind: 'project-env' } over real HTTP

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const { homeEnv } = require('./helpers/home-env.js');
const { answerFirstRun } = require('./helpers/first-run.js');
const { stopAndRemove } = require('./helpers/cleanup.js');
const projectEnvOps = require('../v2/hands/project-env-ops.js');

const ROOT = path.resolve(__dirname, '..');

async function freePort() {
  const s = net.createServer();
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  const p = s.address().port;
  await new Promise(r => s.close(r));
  return p;
}

function initProjectGitRepo(dir, files = {}) {
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'dev@chattering.local'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Chattering Dev'], { cwd: dir });
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'initial commit'], { cwd: dir });
}

test('HTTP API & RBAC: project-envs full lifecycle, write-only secrets, teammate fork, and owner/member/guest enforcement', async t => {
  const probe = await projectEnvOps.probeDrivers(process.env);
  if (!probe['worktree-bwrap'] || !probe['worktree-bwrap'].available) return;

  const tmpBase = path.join(os.homedir(), '.cache');
  fs.mkdirSync(tmpBase, { recursive: true });
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(tmpBase, 'ch-env-api-')));
  const projDir = path.join(home, 'Projects', 'acme-api');
  initProjectGitRepo(projDir, {
    '.chattering/env.json': JSON.stringify({
      name: 'acme-api',
      driver: 'worktree-bwrap',
      setupCommands: ['echo "bootstrapped" > .env-ready'],
      env: { ACME_ENV: 'staging-cloud' },
      requiredSecrets: ['DB_PASSWORD', 'STRIPE_KEY'],
      idleTimeoutMinutes: 20,
    }, null, 2),
    'server.txt': 'v1-main\n',
  });

  // Also seed a second repo with privileged host-networking to test admin approval API
  const privDir = path.join(home, 'Projects', 'priv-app');
  initProjectGitRepo(privDir, {
    '.chattering/env.json': JSON.stringify({
      name: 'priv-app',
      image: 'node:22-bookworm',
      networkMode: 'host',
    }),
    'README.md': '# Priv\n',
  });

  // Seed one fixture session so `acme-api` is indexed as a real project (for guest invite flow)
  const piAgentDir = path.join(home, '.pi', 'agent');
  const sessDir = path.join(piAgentDir, 'sessions', 'acme-api');
  fs.mkdirSync(sessDir, { recursive: true });
  fs.writeFileSync(path.join(sessDir, 'kickoff.jsonl'), [
    { type: 'session', version: 3, id: 'acme-kickoff', cwd: projDir },
    { type: 'message', id: 'u1', timestamp: '2026-10-01T12:00:00Z', message: { role: 'user', content: [{ type: 'text', text: 'Bootstrap acme-api' }] } },
  ].map(JSON.stringify).join('\n') + '\n');

  answerFirstRun(home);
  const port = await freePort();
  const token = 'env-api-test-token';
  const base = `http://127.0.0.1:${port}`;

  const childEnv = { ...process.env };
  for (const k of ['CHATTERING_DELEGATION', 'CHATTERING_CONV_ID', 'CHATTERING_NODE_ID', 'CHATTERING_SESSION']) {
    delete childEnv[k];
  }
  Object.assign(childEnv, homeEnv(home), {
    PORT: String(port),
    CHATTERING_HOST: '127.0.0.1',
    CHATTERING_TLS_PORT: '0',
    CHATTERING_PREVIEW_PORT: '0',
    CHATTERING_NO_SYNC: '1',
    CHATTERING_NO_WATCH: '1',
    CHATTERING_DISABLE_DELEGATION_CALLBACKS: '1',
    CHATTERING_PUBLIC_URL: '',
    CHATTERING_TOKEN: token,
    CHATTERING_CACHE_DIR: path.join(home, 'cache'),
    CHATTERING_CHECKPOINT_DIR: path.join(home, 'checkpoints'),
    CHATTERING_DELEGATION_ROOT: path.join(home, 'delegations'),
    PI_CODING_AGENT_DIR: piAgentDir,
    PI_AGENT_DIR: piAgentDir,
  });

  let serverLog = '';
  const srv = spawn(process.execPath, ['server.js'], { cwd: ROOT, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  srv.stdout.on('data', b => { serverLog += b; });
  srv.stderr.on('data', b => { serverLog += b; });

  t.after(async () => {
    await stopAndRemove(srv, null);
    await stopAndRemove(null, home);
  });

  const ownerHeaders = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  let ready = false;
  for (let i = 0; i < 150; i++) {
    try {
      const r = await fetch(base + '/api/sessions', { headers: ownerHeaders });
      if (r.status === 200) {
        const rows = await r.json();
        if (Array.isArray(rows) && rows.some(s => s.key === 'pi:acme-api/kickoff.jsonl')) {
          ready = true;
          break;
        }
      }
    } catch {}
    if (srv.exitCode !== null) break;
    await new Promise(r => setTimeout(r, 100));
  }
  assert.ok(ready, 'server failed to start:\n' + serverLog);

  const callAs = async (authHeaders, method, p, body) => {
    const r = await fetch(base + p, {
      method,
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
    return { status: r.status, data, text };
  };

  // 1. Drivers & inspect
  const driversRes = await callAs(ownerHeaders, 'GET', '/api/project-envs/drivers');
  assert.equal(driversRes.status, 200);
  assert.equal(driversRes.data.drivers['worktree-bwrap'].available, true);

  const inspectRes = await callAs(ownerHeaders, 'GET', `/api/project-envs/inspect?project=acme-api&path=${encodeURIComponent(projDir)}`);
  assert.equal(inspectRes.status, 200, inspectRes.text);
  assert.equal(inspectRes.data.valid, true);
  assert.equal(inspectRes.data.source, '.chattering/env.json');
  assert.equal(inspectRes.data.canManageSecrets, true);
  assert.equal(inspectRes.data.canApprovePrivileges, true);
  assert.deepEqual(inspectRes.data.secrets.missing, ['DB_PASSWORD', 'STRIPE_KEY']);

  // 2. Write-only Project Dev Secrets (NEVER echo plaintext!)
  const dbPass = 'pg_secret_password_never_echo_4242';
  const stripeKey = 'sk_test_never_echo_in_api_9876543210';
  const setSec1 = await callAs(ownerHeaders, 'POST', '/api/project-envs/secrets', {
    project: 'acme-api',
    projectPath: projDir,
    name: 'DB_PASSWORD',
    value: dbPass,
  });
  assert.equal(setSec1.status, 200, setSec1.text);
  assert.ok(!setSec1.text.includes(dbPass), 'POST /secrets must NEVER echo plaintext secret');
  assert.equal(setSec1.data.secret.name, 'DB_PASSWORD');
  assert.ok(setSec1.data.secret.masked.startsWith('••••••••'));

  const setSec2 = await callAs(ownerHeaders, 'POST', '/api/project-envs/secrets', {
    project: 'acme-api',
    projectPath: projDir,
    name: 'STRIPE_KEY',
    value: stripeKey,
  });
  assert.equal(setSec2.status, 200);
  assert.ok(!setSec2.text.includes(stripeKey));

  const listSec = await callAs(ownerHeaders, 'GET', `/api/project-envs/secrets?project=acme-api&path=${encodeURIComponent(projDir)}`);
  assert.equal(listSec.status, 200);
  assert.equal(listSec.data.secrets.length, 2);
  assert.ok(!listSec.text.includes(dbPass) && !listSec.text.includes(stripeKey), 'GET /secrets must NEVER leak plaintext');

  // 3. Create workspace -> exec (verifies secret injection & redaction) -> logs -> sleep -> wake
  const createdWs = await callAs(ownerHeaders, 'POST', '/api/project-envs/workspaces', {
    project: 'acme-api',
    projectPath: projDir,
    name: 'owner-main',
  });
  assert.equal(createdWs.status, 201, createdWs.text);
  const ws = createdWs.data.workspace;
  assert.equal(ws.state, 'ready');
  assert.equal(ws.driver, 'worktree-bwrap');
  assert.equal(createdWs.data.executionTarget.kind, 'project-env');
  assert.equal(createdWs.data.executionTarget.workspaceId, ws.id);

  const execRes = await callAs(ownerHeaders, 'POST', `/api/project-envs/workspaces/${ws.id}/exec`, {
    command: 'echo "env=$ACME_ENV dbLen=${#DB_PASSWORD} leak=$DB_PASSWORD"',
  });
  assert.equal(execRes.status, 200, execRes.text);
  assert.equal(execRes.data.exitCode, 0);
  assert.match(execRes.data.stdout, /env=staging-cloud/);
  assert.match(execRes.data.stdout, new RegExp(`dbLen=${dbPass.length}`));
  assert.ok(!execRes.data.stdout.includes(dbPass), 'secret echoed during exec must be redacted');
  assert.ok(execRes.data.stdout.includes('[REDACTED]'));

  const logsRes = await callAs(ownerHeaders, 'GET', `/api/project-envs/workspaces/${ws.id}/logs`);
  assert.equal(logsRes.status, 200);
  assert.ok(logsRes.data.logs.includes('worktree-bwrap'));
  assert.ok(Array.isArray(logsRes.data.events) && logsRes.data.events.length >= 2);

  // Edit a file inside Owner's workspace so Teammate Fork verifies exact snapshot capture
  fs.writeFileSync(path.join(ws.worktreePath, 'server.txt'), 'v2-owner-dirty-work\n');

  const sleepRes = await callAs(ownerHeaders, 'POST', `/api/project-envs/workspaces/${ws.id}/sleep`, {});
  assert.equal(sleepRes.status, 200);
  assert.equal(sleepRes.data.workspace.state, 'sleeping');

  const wakeRes = await callAs(ownerHeaders, 'POST', `/api/project-envs/workspaces/${ws.id}/wake`, {});
  assert.equal(wakeRes.status, 200);
  assert.equal(wakeRes.data.workspace.state, 'ready');

  // 4. Create Member (Alice) and Guest (Bob) to verify RBAC
  const addMember = await callAs(ownerHeaders, 'POST', '/api/users/add', { name: 'MemberAlice' });
  assert.equal(addMember.status, 200, addMember.text);
  const memberTok = new URL(addMember.data.inviteLink).searchParams.get('token');
  const memberSignIn = await fetch(base + '/?token=' + encodeURIComponent(memberTok), { redirect: 'manual' });
  const memberCookie = (memberSignIn.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(memberCookie);
  const memberHeaders = { Cookie: memberCookie };

  // Seed a v2 conversation in acme-api so the project exists in index for guest invite
  const seedConv = await callAs(ownerHeaders, 'POST', '/api/v2/conversations', {
    title: 'Acme cloud env',
    projectId: 'acme-api',
    cwd: projDir,
    executionTarget: { kind: 'project-env', workspaceId: ws.id, projectPath: projDir },
  });
  assert.equal(seedConv.status, 201, seedConv.text);
  assert.equal(seedConv.data.conversation.cwd, ws.worktreePath);
  assert.equal(seedConv.data.conversation.meta.executionTarget.workspaceId, ws.id);

  const invGuest = await callAs(ownerHeaders, 'POST', '/api/invites', { project: 'acme-api', right: 'see', name: 'GuestBob' });
  assert.equal(invGuest.status, 200, invGuest.text);
  const guestSecret = new URL(invGuest.data.link).searchParams.get('invite');
  const guestClaim = await fetch(base + '/invite/claim', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ invite: guestSecret, name: 'GuestBob' }).toString(),
    redirect: 'manual',
  });
  const guestCookie = (guestClaim.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(guestCookie);
  const guestHeaders = { Cookie: guestCookie };

  // Guest MUST be refused by policy.js (403)
  const guestBlocked = await callAs(guestHeaders, 'GET', '/api/project-envs');
  assert.equal(guestBlocked.status, 403, 'Guests must not access /api/project-envs');
  const guestSecBlocked = await callAs(guestHeaders, 'GET', `/api/project-envs/secrets?project=acme-api&path=${encodeURIComponent(projDir)}`);
  assert.equal(guestSecBlocked.status, 403);

  // Member CAN inspect project & see masked secrets metadata (NEVER plaintext), CANNOT set/delete secrets!
  const memberInspect = await callAs(memberHeaders, 'GET', `/api/project-envs/inspect?project=acme-api&path=${encodeURIComponent(projDir)}`);
  assert.equal(memberInspect.status, 200, memberInspect.text);
  assert.equal(memberInspect.data.canManageSecrets, false);
  assert.equal(memberInspect.data.canApprovePrivileges, false);

  const memberSetSecretDenied = await callAs(memberHeaders, 'POST', '/api/project-envs/secrets', {
    project: 'acme-api',
    projectPath: projDir,
    name: 'HACKED_KEY',
    value: 'nope',
  });
  assert.equal(memberSetSecretDenied.status, 403, 'Non-owner member must be refused setting project secrets');

  const memberDelSecretDenied = await callAs(memberHeaders, 'POST', '/api/project-envs/secrets/delete', {
    project: 'acme-api',
    projectPath: projDir,
    name: 'DB_PASSWORD',
  });
  assert.equal(memberDelSecretDenied.status, 403, 'Non-owner member must be refused deleting project secrets');

  // Member CANNOT approve privileged build options
  const privInspect = await callAs(ownerHeaders, 'GET', `/api/project-envs/inspect?project=priv-app&path=${encodeURIComponent(privDir)}`);
  assert.equal(privInspect.status, 200);
  assert.equal(privInspect.data.valid, false);
  const memberApproveDenied = await callAs(memberHeaders, 'POST', '/api/project-envs/approve-privileges', {
    project: 'priv-app',
    fingerprint: privInspect.data.fingerprint,
    flags: ['network:host'],
  });
  assert.equal(memberApproveDenied.status, 403, 'Non-admin member must be refused privilege approval');

  // Owner CAN approve privileged options for that exact fingerprint
  const ownerApprove = await callAs(ownerHeaders, 'POST', '/api/project-envs/approve-privileges', {
    project: 'priv-app',
    fingerprint: privInspect.data.fingerprint,
    flags: ['network:host'],
  });
  assert.equal(ownerApprove.status, 200);
  const privReinspect = await callAs(ownerHeaders, 'GET', `/api/project-envs/inspect?project=priv-app&path=${encodeURIComponent(privDir)}`);
  assert.equal(privReinspect.data.valid, true);

  // Member CANNOT sleep/destroy Owner's workspace
  const memberSleepDenied = await callAs(memberHeaders, 'POST', `/api/project-envs/workspaces/${ws.id}/sleep`, {});
  assert.equal(memberSleepDenied.status, 403, 'Member cannot sleep another person’s workspace');
  const memberDestroyDenied = await callAs(memberHeaders, 'POST', `/api/project-envs/workspaces/${ws.id}/destroy`, {});
  assert.equal(memberDestroyDenied.status, 403, 'Member cannot destroy another person’s workspace');

  // Member CAN fork Owner's workspace (teammate handoff!) and gets their own clean isolated workspace!
  const memberFork = await callAs(memberHeaders, 'POST', `/api/project-envs/workspaces/${ws.id}/fork`, {
    name: 'alice-handoff',
  });
  assert.equal(memberFork.status, 201, memberFork.text);
  const aliceWs = memberFork.data.workspace;
  assert.equal(aliceWs.forkedFromId, ws.id);
  assert.equal(aliceWs.canControl, true);
  assert.equal(fs.readFileSync(path.join(aliceWs.worktreePath, 'server.txt'), 'utf8'), 'v2-owner-dirty-work\n');

  // Member CAN destroy their own forked workspace
  const memberDestroyOwn = await callAs(memberHeaders, 'POST', `/api/project-envs/workspaces/${aliceWs.id}/destroy`, {});
  assert.equal(memberDestroyOwn.status, 200, memberDestroyOwn.text);

  // Owner destroys original workspace & removes secret cleanly
  const ownerDestroy = await callAs(ownerHeaders, 'POST', `/api/project-envs/workspaces/${ws.id}/destroy`, {});
  assert.equal(ownerDestroy.status, 200);
  const delSec = await callAs(ownerHeaders, 'POST', '/api/project-envs/secrets/delete', {
    project: 'acme-api',
    projectPath: projDir,
    name: 'STRIPE_KEY',
  });
  assert.equal(delSec.status, 200);
  assert.equal(delSec.data.removed, true);
  assert.equal(delSec.data.secrets.length, 1);
});
