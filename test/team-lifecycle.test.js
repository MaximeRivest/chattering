'use strict';
// Unit & integration tests for team-lifecycle.js:
//   - Live OIDC discovery + JWKS probe
//   - Zero-touch SSO auto-provisioning & group claim sync
//   - Provisioning modes (workspace-only, manual-link, os-account-helper)
//   - OIDC Back-Channel Logout 1.0 & manual session revocation
//   - Full end-to-end atomic & idempotent instant offboarding across
//     credentials, SSE, Collab WS, Classic & v2 runs, Mission 5 Remote Hands,
//     Mission 4 Project-Env workspaces, Hotkeys, Anywhere, and Audit Log.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

const usersLib = require('../users.js');
const oidcLib = require('../oidc.js');
const hotkeysLib = require('../hotkeys.js');
const { createAuditLog } = require('../audit-log.js');
const { createTeamLifecycle } = require('../team-lifecycle.js');
const { createRemoteHandsRegistry } = require('../v2/brain/remote-hands-registry.js');
const { createProjectEnvManager } = require('../project-env-manager.js');
const { createProjectEnvVault } = require('../project-env-vault.js');

async function startMockOidcIdp({ emptyJwks = false, mismatchIssuer = false } = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'k-test', use: 'sig', alg: 'RS256' };
  const state = { issuer: '' };

  const signJwt = payload => {
    const h = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'k-test', typ: 'JWT' })).toString('base64url');
    const b = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = crypto.sign('sha256', Buffer.from(h + '.' + b), privateKey).toString('base64url');
    return `${h}.${b}.${sig}`;
  };

  const server = http.createServer((req, res) => {
    const u = new URL(req.url, state.issuer);
    if (u.pathname === '/.well-known/openid-configuration') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({
        issuer: mismatchIssuer ? 'https://wrong-issuer.test' : state.issuer,
        authorization_endpoint: state.issuer + '/authorize',
        token_endpoint: state.issuer + '/token',
        jwks_uri: state.issuer + '/jwks',
        end_session_endpoint: state.issuer + '/logout',
        id_token_signing_alg_values_supported: ['RS256'],
        claims_supported: ['sub', 'email', 'name', 'groups'],
        backchannel_logout_supported: true,
      }));
    }
    if (u.pathname === '/jwks') {
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ keys: emptyJwks ? [] : [jwk] }));
    }
    res.statusCode = 404;
    res.end();
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  state.issuer = 'http://127.0.0.1:' + server.address().port;
  return {
    issuer: state.issuer,
    signJwt,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

function makeTmp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chattering-lifecycle-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('probeOidcProvider verifies discovery + JWKS and rejects bad providers', async t => {
  const good = await startMockOidcIdp();
  const empty = await startMockOidcIdp({ emptyJwks: true });
  const badIss = await startMockOidcIdp({ mismatchIssuer: true });
  t.after(() => Promise.all([good.close(), empty.close(), badIss.close()]));

  const dir = makeTmp(t);
  const auditLog = createAuditLog({ file: path.join(dir, 'audit.jsonl') });
  const lifecycle = createTeamLifecycle({
    getRoster: () => usersLib.createRoster({ ownerName: 'Owner' }),
    saveRoster: () => {},
    getSettings: () => ({ sso: {} }),
    recordAuditEvent: e => auditLog.record(e),
  });

  const ok = await lifecycle.probeOidcProvider(good.issuer);
  assert.equal(ok.ok, true);
  assert.equal(ok.issuer, good.issuer);
  assert.equal(ok.keyCount, 1);
  assert.ok(ok.supportedAlgorithms.includes('RS256'));
  assert.equal(ok.backchannelLogoutSupported, true);

  await assert.rejects(() => lifecycle.probeOidcProvider(empty.issuer), /empty JWKS/);
  await assert.rejects(() => lifecycle.probeOidcProvider(badIss.issuer), /says it is/);
  await assert.rejects(() => lifecycle.probeOidcProvider('http://example.com'), /https:\/\//);
});

test('SSO auto-provisioning syncs OIDC groups, role, and supports all 3 provisioning modes', async t => {
  const dir = makeTmp(t);
  const roster = usersLib.createRoster({ ownerName: 'Owner' });
  const auditLog = createAuditLog({ file: path.join(dir, 'audit.jsonl') });
  let settings = {
    accountsRequired: false,
    sso: {
      issuer: 'https://idp.acme.test',
      clientId: 'chattering',
      allowedDomains: ['acme.test'],
      autoProvision: true,
      syncGroups: true,
      groupsClaim: 'groups',
      adminGroups: ['platform-admins'],
      sessionHours: 8,
      provisioningMode: 'workspace-only',
      osProvisionHelper: '',
    },
  };

  let linkedCalls = [];
  const lifecycle = createTeamLifecycle({
    getRoster: () => roster,
    saveRoster: () => {},
    getSettings: () => settings,
    serviceUser: 'chattering',
    onAccountLinked: async (u, acct) => { linkedCalls.push({ userId: u.id, acct }); },
    recordAuditEvent: e => auditLog.record(e),
    execFileImpl: async (file, args, opts, input) => {
      const req = JSON.parse(input);
      if (req.email === 'fail@acme.test') throw new Error('LDAP unavailable');
      if (req.email === 'root@acme.test') return { stdout: JSON.stringify({ ok: true, account: 'root' }), stderr: '' };
      return { stdout: JSON.stringify({ ok: true, account: 'alice_dev', models: 'shared' }), stderr: '' };
    },
  });

  // 1. First SSO sign-in in workspace-only mode with OIDC groups
  const first = await lifecycle.handleSsoSignIn({
    sub: 'sub-alice',
    email: 'alice@acme.test',
    email_verified: true,
    name: 'Alice Eng',
    groups: ['ML-Eng', 'Platform-Admins', 'Backend'],
  }, { ip: '198.51.100.10' });

  assert.equal(first.created, true);
  assert.equal(first.user.role, 'admin');
  assert.deepEqual(first.user.groups, ['ml-eng', 'platform-admins', 'backend']);
  assert.equal(first.provisioning.status, 'workspace-only');
  assert.ok(roster.groups.some(g => g.id === 'ml-eng'), 'roster.groups synced for Mission 5 GPU nodes');

  // Add a manual local group not managed by SSO
  first.user.groups.push('local-special');

  // 2. Second SSO sign-in: removed from platform-admins & backend, added to research
  const second = await lifecycle.handleSsoSignIn({
    sub: 'sub-alice',
    email: 'alice@acme.test',
    email_verified: true,
    name: 'Alice Eng',
    groups: ['ml-eng', 'research'],
  }, { ip: '198.51.100.10' });

  assert.equal(second.created, false);
  assert.equal(second.user.role, 'member', 'demoted when removed from adminGroups');
  assert.deepEqual(second.user.groups, ['local-special', 'ml-eng', 'research'], 'dropped IdP groups removed while preserving manual local group');
  assert.deepEqual(second.groupsSync.removed.sort(), ['backend', 'platform-admins']);
  assert.deepEqual(second.groupsSync.added, ['research']);

  // 3. Provisioning mode: manual-link surfaces clear pending-os-account status
  settings.sso.provisioningMode = 'manual-link';
  const manual = await lifecycle.handleSsoSignIn({
    sub: 'sub-bob',
    email: 'bob@acme.test',
    email_verified: true,
    name: 'Bob Ops',
    groups: ['ops'],
  });
  assert.equal(manual.provisioning.status, 'pending-os-account');
  const pubBob = usersLib.publicUser(manual.user);
  assert.equal(pubBob.sso.provisioningStatus, 'pending-os-account');
  assert.match(pubBob.sso.provisioningMessage, /Settings → People/);

  // 4. Provisioning mode: os-account-helper invokes configured safe executable
  settings.sso.provisioningMode = 'os-account-helper';
  settings.sso.osProvisionHelper = '/usr/local/sbin/provision-user';
  const linked = await lifecycle.handleSsoSignIn({
    sub: 'sub-alice',
    email: 'alice@acme.test',
    email_verified: true,
    name: 'Alice Eng',
    groups: ['ml-eng'],
  });
  assert.equal(linked.provisioning.status, 'linked');
  assert.equal(linked.user.account, 'alice_dev');
  assert.equal(linked.user.models, 'shared');
  assert.equal(linkedCalls.length, 1);

  // Refuses root returned by helper (gracefully marks provision-failed)
  const rootAttempt = await lifecycle.handleSsoSignIn({
    sub: 'sub-root',
    email: 'root@acme.test',
    email_verified: true,
    name: 'Bad Helper',
  });
  assert.equal(rootAttempt.provisioning.status, 'provision-failed');
  assert.equal(rootAttempt.user.account, undefined);
  assert.match(rootAttempt.provisioning.message, /never return root/);

  // Disabled user stays refused on SSO sign-in
  linked.user.disabled = true;
  await assert.rejects(() => lifecycle.handleSsoSignIn({
    sub: 'sub-alice',
    email: 'alice@acme.test',
    email_verified: true,
    name: 'Alice Eng',
  }), /disabled/);
});

test('OIDC Back-Channel Logout 1.0 verifies signed logout_token and revokes active sessions', async t => {
  const idp = await startMockOidcIdp();
  t.after(() => idp.close());

  const dir = makeTmp(t);
  const roster = usersLib.createRoster({ ownerName: 'Owner' });
  const auditLog = createAuditLog({ file: path.join(dir, 'audit.jsonl') });
  const settings = {
    sso: {
      issuer: idp.issuer,
      clientId: 'chattering-app',
      allowedDomains: ['acme.test'],
      autoProvision: true,
      backchannelLogout: true,
      sessionHours: 12,
    },
  };

  let closedSse = 0;
  let closedCollab = 0;
  const oidc = oidcLib.createOidc();
  const lifecycle = createTeamLifecycle({
    getRoster: () => roster,
    saveRoster: () => {},
    getSettings: () => settings,
    getOidc: () => oidc,
    closeUserSse: () => { closedSse++; return 1; },
    closeUserCollab: () => { closedCollab++; return 1; },
    recordAuditEvent: e => auditLog.record(e),
  });

  const signedIn = await lifecycle.handleSsoSignIn({
    sub: 'sub-carol',
    sid: 'sid-carol-1',
    email: 'carol@acme.test',
    email_verified: true,
    name: 'Carol',
  });
  assert.ok(usersLib.identify({ roster, installToken: 'tok', isLocal: false, cookie: signedIn.secret }));

  const nowSec = Math.floor(Date.now() / 1000);
  const validLogoutJwt = idp.signJwt({
    iss: idp.issuer,
    aud: 'chattering-app',
    iat: nowSec,
    exp: nowSec + 120,
    jti: 'jti-1',
    sub: 'sub-carol',
    sid: 'sid-carol-1',
    events: { 'http://schemas.openid.net/event/backchannel-logout': {} },
  });

  const out = await lifecycle.handleBackchannelLogout(validLogoutJwt, { ip: '127.0.0.1' });
  assert.equal(out.matched, true);
  assert.equal(out.credentialsRevoked, 1);
  assert.equal(closedSse, 1);
  assert.equal(closedCollab, 1);
  assert.equal(usersLib.identify({ roster, installToken: 'tok', isLocal: false, cookie: signedIn.secret }), null, 'session revoked immediately');

  // Reject logout_token containing forbidden nonce claim
  const badJwt = idp.signJwt({
    iss: idp.issuer,
    aud: 'chattering-app',
    iat: nowSec,
    nonce: 'not-allowed',
    sub: 'sub-carol',
    events: { 'http://schemas.openid.net/event/backchannel-logout': {} },
  });
  await assert.rejects(() => lifecycle.handleBackchannelLogout(badJwt), /must not contain a nonce/);
});

test('offboardUser atomically revokes credentials, sockets, runs, remote nodes, hotkeys, anywhere, and sleeps/destroys workspaces', async t => {
  const dir = makeTmp(t);
  const roster = usersLib.createRoster({ ownerName: 'Maxime' });
  const owner = usersLib.ownerOf(roster);
  const departed = usersLib.addUser(roster, { name: 'Dave Departed', role: 'member', groups: ['ml-eng'] });
  const cred1 = usersLib.issueCredential(roster, departed.id, { kind: 'session', label: 'laptop' });
  const cred2 = usersLib.issueCredential(roster, departed.id, { kind: 'invite', label: 'phone' });
  const issuedInvite = usersLib.issueProjectInvite(roster, {
    projects: [{ id: 'p1', name: 'App', right: 'see' }],
    createdBy: departed.id,
  });

  // Real Audit Log
  const auditLog = createAuditLog({ file: path.join(dir, 'audit-log.jsonl') });

  // Real Hotkeys store with paired computer for departed
  const hotkeys = hotkeysLib.createHotkeys({ file: path.join(dir, 'hotkeys.json') });
  const hkPair = hotkeys.startPairing({ name: 'Dave Laptop', os: 'linux' });
  hotkeys.approve(hkPair.code, departed.id);
  assert.equal(hotkeys.computers(departed.id).length, 1);

  // Real Mission 5 Remote Hands Registry with enrolled personal laptop node
  const registry = createRemoteHandsRegistry({
    file: path.join(dir, 'remote-hands.json'),
    isOwnerTier: id => id && id.tier === 'owner',
    resolveUser: uid => usersLib.findUser(roster, uid),
  });
  t.after(() => registry.close());
  const pair = registry.startPairing({ name: 'Dave MacBook', mode: 'laptop', allowedDirs: ['/home/dave/app'] });
  const departedId = { user: departed, tier: 'member' };
  const approved = registry.approvePairing(departedId, { code: pair.code, scope: 'personal' });
  assert.ok(approved.node.id);
  assert.equal(registry.listNodesFor(departedId).length, 1);

  // Real Mission 4 ProjectEnvManager (mock driver) with an active workspace owned by departed
  const vault = createProjectEnvVault({ dataDir: dir });
  const envManager = createProjectEnvManager({
    dbPath: path.join(dir, 'project-envs.db'),
    vault,
    allowMockDriver: true,
    idleReaperMs: 0,
  });
  t.after(() => envManager.close());
  const ws = await envManager.createWorkspace({
    projectId: 'core-api',
    projectPath: path.join(dir, 'repo'),
    ownerId: departed.id,
    driver: 'mock',
    filesOverride: { '.chattering/env.json': JSON.stringify({ name: 'core', driver: 'mock' }) },
  });
  envManager.markWorkspaceRunning(ws.id, 'run-123');
  assert.equal(envManager.getWorkspace(ws.id).state, 'running');

  let sseClosedCount = 0;
  let collabClosedCount = 0;
  let classicStoppedCount = 0;
  let v2StoppedCount = 0;
  let anywherePrunedCount = 0;
  let accountHostForgotten = false;

  const lifecycle = createTeamLifecycle({
    getRoster: () => roster,
    saveRoster: () => {},
    getSettings: () => ({}),
    closeUserSse: uid => { assert.equal(uid, departed.id); sseClosedCount++; return 2; },
    closeUserCollab: uid => { assert.equal(uid, departed.id); collabClosedCount++; return 1; },
    stopClassicRunsForUser: async uid => { assert.equal(uid, departed.id); classicStoppedCount++; return 1; },
    stopUserProcesses: async uid => { assert.equal(uid, departed.id); v2StoppedCount++; return { stopped: 1, v2Stopped: 3 }; },
    forgetAccountHost: uid => { assert.equal(uid, departed.id); accountHostForgotten = true; },
    revokeRemoteNodesForUser: (uid, reason) => registry.revokeAllForUser(uid, reason),
    revokeHotkeysForUser: uid => hotkeys.forgetPerson(uid),
    revokeAnywhereForUser: () => { anywherePrunedCount++; return 1; },
    getProjectEnvManager: () => envManager,
    recordAuditEvent: e => auditLog.record(e),
  });

  // Guard 1: Refuses offboarding owner / last owner
  await assert.rejects(
    () => lifecycle.offboardUser(owner.id, { actor: owner }),
    err => err.status === 409 && err.code === 'LAST_OWNER_PROTECTED',
  );

  // Guard 2: Refuses self-offboarding
  const admin = usersLib.addUser(roster, { name: 'Admin', role: 'admin' });
  await assert.rejects(
    () => lifecycle.offboardUser(admin.id, { actor: admin }),
    err => err.status === 409 && err.code === 'SELF_OFFBOARD_FORBIDDEN',
  );

  // Execute offboarding (default: sleeps workspaces preserving uncommitted edits)
  const receipt = await lifecycle.offboardUser(departed.id, {
    actor: owner,
    ip: '10.1.2.3',
    reason: 'Left company',
    destroyWorkspaces: false,
  });

  assert.equal(receipt.ok, true);
  assert.equal(receipt.idempotent, false);
  assert.equal(receipt.user.disabled, true);
  assert.ok(receipt.user.offboardedAt);
  assert.equal(receipt.revoked.credentials, 2);
  assert.equal(receipt.revoked.invites, 1);
  assert.equal(receipt.revoked.sseConnections, 2);
  assert.equal(receipt.revoked.collabSockets, 1);
  assert.equal(receipt.revoked.classicRuns, 1);
  assert.equal(receipt.revoked.v2Stopped, 3);
  assert.equal(receipt.revoked.remoteNodes, 1);
  assert.equal(receipt.revoked.hotkeysDevices, 1);
  assert.equal(receipt.revoked.anywhereDevices, 1);
  assert.equal(receipt.revoked.workspaces.length, 1);
  assert.equal(receipt.revoked.workspaces[0].action, 'sleep');
  assert.equal(receipt.revoked.workspaces[0].state, 'sleeping');

  // Verify actual downstream state
  assert.equal(usersLib.identify({ roster, installToken: 'tok', isLocal: false, cookie: cred1.secret }), null);
  assert.equal(usersLib.identify({ roster, installToken: 'tok', isLocal: false, cookie: cred2.secret }), null);
  assert.equal(usersLib.inviteState(issuedInvite.invite), 'revoked');
  assert.equal(registry.listNodesFor(departedId).length, 0, 'remote node deleted');
  assert.equal(hotkeys.computers(departed.id).length, 0, 'hotkeys device deleted');
  assert.equal(envManager.getWorkspace(ws.id).state, 'sleeping', 'workspace put to sleep');
  assert.equal(accountHostForgotten, true);
  assert.equal(sseClosedCount, 1);
  assert.equal(collabClosedCount, 1);
  assert.equal(classicStoppedCount, 1);
  assert.equal(v2StoppedCount, 1);
  assert.equal(anywherePrunedCount, 1);

  // Idempotent second call with destroyWorkspaces: true cleanly destroys the sleeping workspace
  const secondReceipt = await lifecycle.offboardUser(departed.id, {
    actor: owner,
    ip: '10.1.2.3',
    reason: 'Cleanup workspace',
    destroyWorkspaces: true,
  });
  assert.equal(secondReceipt.ok, true);
  assert.equal(secondReceipt.idempotent, true);
  assert.equal(secondReceipt.revoked.credentials, 0);
  assert.equal(secondReceipt.revoked.workspaces[0].action, 'destroy');
  assert.equal(secondReceipt.revoked.workspaces[0].state, 'destroyed');
  assert.equal(envManager.getWorkspace(ws.id).state, 'destroyed');

  // Verify complete audit trail recorded both offboarding receipts
  const audits = auditLog.query({ action: 'user.offboarded' });
  assert.equal(audits.total, 2);
  assert.ok(receipt.auditId);
  assert.equal(audits.entries[1].id, receipt.auditId);
  assert.equal(audits.entries[1].targetId, departed.id);
});
