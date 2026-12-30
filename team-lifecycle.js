'use strict';
// team-lifecycle.js — Zero-touch SSO auto-provisioning, group sync,
// session revocation, and one-click instant offboarding (design/124).
//
// Coordinates cleanly across:
//   - oidc.js / users.js / settings.js (identity, SSO groups, credentials)
//   - account-manager.js / accounts.js (optional OS account provisioning)
//   - server SSE + collab.js + v2 EventBus (instant live connection termination)
//   - Classic headlessRuns + live terminals + v2 pools/goals/delegations
//   - v2/brain/remote-hands-registry.js (Mission 5 personal laptop revocation)
//   - project-env-manager.js (Mission 4 cloud workspace sleep or destroy)
//   - hotkeys.js + anywhere-home.js (paired desktop helpers & phones)
//   - audit-log.js (complete structured revocation & provisioning audit trail)

const { execFile } = require('node:child_process');
const oidcLib = require('./oidc.js');
const usersLib = require('./users.js');
const accountsLib = require('./accounts.js');
const settingsLib = require('./settings.js');

const DEFAULT_HELPER_TIMEOUT_MS = 15000;

function nowIso(now = () => Date.now()) {
  return new Date(now()).toISOString();
}

// hub-own: executes administrator-configured OS account provisioning helper (design/124)
function defaultExecFile(file, args, opts, input) {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, opts, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        return reject(err);
      }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
    if (input != null && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(String(input));
    }
  });
}

// Synchronizes OIDC groups claim into user.groups and roster.groups.
// Preserves locally-assigned groups that were not previously managed by SSO,
// while removing groups that were removed at the IdP.
function syncSsoGroups(roster, user, ssoConfig, claims, { now = () => Date.now() } = {}) {
  const cfg = ssoConfig || {};
  const before = [...(user.groups || [])];
  if (cfg.syncGroups === false) {
    return { synced: false, reason: 'disabled', before, after: before, added: [], removed: [] };
  }
  const claimKey = cfg.groupsClaim || 'groups';
  if (!claims || typeof claims !== 'object' || !(claimKey in claims) || claims[claimKey] === undefined || claims[claimKey] === null) {
    return { synced: false, reason: 'claim-absent', before, after: before, added: [], removed: [] };
  }

  const raw = Array.isArray(claims[claimKey]) ? claims[claimKey] : [claims[claimKey]];
  const incoming = usersLib.cleanGroups(raw);
  const incomingSet = new Set(incoming);
  const prevSynced = new Set(Array.isArray(user.sso && user.sso.syncedGroups) ? user.sso.syncedGroups : []);

  // Keep local groups that were never SSO-managed, plus all current incoming SSO groups.
  const keptLocal = before.filter(g => !prevSynced.has(g) && !incomingSet.has(g));
  const after = usersLib.cleanGroups([...keptLocal, ...incoming]);
  const beforeSet = new Set(before);
  const afterSet = new Set(after);
  const added = after.filter(g => !beforeSet.has(g));
  const removed = before.filter(g => !afterSet.has(g));

  user.groups = after;
  if (!user.sso) user.sso = { iss: cfg.issuer || '', sub: String(claims.sub || '') };
  user.sso.syncedGroups = incoming;
  user.sso.groupsSyncedAt = nowIso(now);

  // Ensure every synced group exists in roster.groups so Mission 5 team GPU nodes
  // and project access policies immediately display and enforce them.
  roster.groups = Array.isArray(roster.groups) ? roster.groups : [];
  for (const gid of incoming) {
    if (!roster.groups.some(g => g && g.id === gid)) {
      roster.groups.push({ id: gid, name: gid });
    }
  }

  return { synced: true, before, after, added, removed };
}

async function runOsProvisionHelper({
  helperPath,
  payload,
  serviceUser = '',
  timeoutMs = DEFAULT_HELPER_TIMEOUT_MS,
  execFileImpl = defaultExecFile,
} = {}) {
  const safePath = settingsLib.normalizeHelperPath(helperPath);
  if (!safePath) {
    throw new Error('OS provisioning helper must be an absolute path without shell metacharacters or .. segments');
  }
  const { stdout } = await execFileImpl(
    safePath,
    ['--provision'],
    { timeout: timeoutMs, encoding: 'utf8', maxBuffer: 256 * 1024 },
    JSON.stringify(payload) + '\n',
  );
  const lastLine = String(stdout || '').trim().split('\n').filter(Boolean).pop() || '';
  let parsed;
  try {
    parsed = JSON.parse(lastLine);
  } catch {
    throw new Error('OS provisioning helper did not output valid JSON');
  }
  if (!parsed || parsed.ok === false) {
    throw new Error((parsed && parsed.error) || 'OS provisioning helper reported failure');
  }
  const acct = accountsLib.cleanAccountName(parsed.account);
  if (!acct) throw new Error('OS provisioning helper returned an invalid POSIX account name');
  if (acct === 'root') throw new Error('OS provisioning helper may never return root');
  if (serviceUser && acct === serviceUser) {
    throw new Error(`OS provisioning helper returned the hub service account "${serviceUser}"`);
  }
  const models = parsed.models === 'own' ? 'own' : 'shared';
  return { account: acct, models };
}

function createTeamLifecycle({
  getRoster,
  saveRoster,
  getSettings,
  getOidc = () => oidcLib.createOidc(),
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  env = process.env,
  serviceUser = '',
  isUnprivilegedHub = () => false,
  broadcastUsers = () => {},
  onAccountLinked = async () => {},
  closeUserSse = () => 0,
  closeUserCollab = () => 0,
  stopClassicRunsForUser = async () => 0,
  stopUserProcesses = async () => ({ stopped: 0, v2Stopped: 0 }),
  forgetAccountHost = () => {},
  revokeRemoteNodesForUser = () => 0,
  revokeGatewayGrantsForUser = () => 0,
  purgeToolCredentialsForUser = () => 0,
  revokeHotkeysForUser = () => 0,
  revokeAnywhereForUser = () => 0,
  revokeSyncPeersForUser = () => 0,
  revokePushForUser = () => 0,
  getProjectEnvManager = () => null,
  recordAuditEvent = () => null,
  execFileImpl = defaultExecFile,
} = {}) {

  async function probeOidcProvider(issuer) {
    const client = oidcLib.createOidc({ fetchImpl, now });
    return client.probeDiscovery(issuer);
  }

  // Zero-touch SSO sign-in lifecycle:
  //   1. Admission (domain & verified email check)
  //   2. Upsert roster person (when autoProvision enabled)
  //   3. Disabled re-check (disabled stays disabled)
  //   4. Admin group role sync (owner never demoted)
  //   5. OIDC group claim sync into user.groups + roster.groups
  //   6. Provisioning mode handling (workspace-only | manual-link | os-account-helper)
  //   7. Expiring session credential minting + audit event
  async function handleSsoSignIn(claims, { ip = '' } = {}) {
    const roster = getRoster();
    const settings = getSettings() || {};
    const cfg = settings.sso || {};
    const who = oidcLib.admission(cfg, claims);
    if (!who.ok) {
      recordAuditEvent({
        action: 'sso.signin_failed',
        targetType: 'sso',
        targetId: String((claims && claims.email) || (claims && claims.sub) || 'unknown'),
        ip,
        ok: false,
        detail: { reason: who.reason, issuer: cfg.issuer || '' },
      });
      throw Object.assign(new Error(who.reason), { status: 403 });
    }

    let user = usersLib.findUserBySso(roster, cfg.issuer, claims.sub);
    let created = false;
    if (!user) {
      if (!cfg.autoProvision) {
        const msg = (who.email || 'this account') + ' has no place here yet; ask an administrator to let company accounts in, or to invite you';
        recordAuditEvent({
          action: 'sso.signin_failed',
          targetType: 'sso',
          targetId: who.email || String(claims.sub || ''),
          ip,
          ok: false,
          detail: { reason: 'auto_provision_disabled', issuer: cfg.issuer || '' },
        });
        throw Object.assign(new Error(msg), { status: 403 });
      }
      user = usersLib.addUser(roster, { name: who.name, role: who.role });
      user.sso = {
        iss: cfg.issuer,
        sub: claims.sub,
        ...(who.email ? { email: who.email } : {}),
      };
      created = true;
    }

    if (user.disabled) {
      recordAuditEvent({
        action: 'sso.signin_failed',
        actorId: user.id,
        actorName: user.name,
        targetType: 'user',
        targetId: user.id,
        ip,
        ok: false,
        detail: { reason: 'user_disabled', issuer: cfg.issuer || '' },
      });
      throw Object.assign(new Error(user.name + ' is disabled here'), { status: 403 });
    }

    // Refresh SSO metadata
    if (!user.sso) user.sso = { iss: cfg.issuer, sub: claims.sub };
    if (who.email) user.sso.email = who.email;
    if (typeof claims.sid === 'string' && claims.sid) user.sso.sid = claims.sid.slice(0, 200);
    user.sso.lastSignInAt = nowIso(now);

    // Role sync when adminGroups is configured (owner is never demoted)
    const prevRole = user.role;
    if (Array.isArray(cfg.adminGroups) && cfg.adminGroups.length && user.role !== 'owner') {
      user.role = who.role;
    }
    const roleChanged = user.role !== prevRole;

    // Group sync from OIDC claims
    const groupsSync = syncSsoGroups(roster, user, cfg, claims, { now });

    // Configurable OS account / workspace provisioning mode
    const mode = settingsLib.SSO_PROVISIONING_MODES.includes(cfg.provisioningMode)
      ? cfg.provisioningMode
      : 'workspace-only';
    const provisioning = { mode, status: user.account ? 'linked' : 'workspace-only', account: user.account || null, message: null };

    if (user.account) {
      user.sso.provisioningStatus = 'linked';
      delete user.sso.provisioningMessage;
      provisioning.status = 'linked';
    } else if (mode === 'workspace-only') {
      if (isUnprivilegedHub() || settings.accountsRequired) {
        user.sso.provisioningStatus = 'pending-os-account';
        user.sso.provisioningMessage = 'This hub requires a linked Linux OS account for local file access. Cloud project environments remain available once configured, or an administrator can link an OS account in Settings → People.';
        provisioning.status = 'pending-os-account';
        provisioning.message = user.sso.provisioningMessage;
      } else {
        user.sso.provisioningStatus = 'workspace-only';
        delete user.sso.provisioningMessage;
        provisioning.status = 'workspace-only';
      }
    } else if (mode === 'manual-link') {
      user.sso.provisioningStatus = 'pending-os-account';
      user.sso.provisioningMessage = 'OS account not provisioned yet; an administrator must link a Linux account in Settings → People.';
      provisioning.status = 'pending-os-account';
      provisioning.message = user.sso.provisioningMessage;
    } else if (mode === 'os-account-helper') {
      const helperPath = cfg.osProvisionHelper || String(env.CHATTERING_OS_PROVISION_HELPER || '').trim();
      if (!helperPath) {
        user.sso.provisioningStatus = 'pending-os-account';
        user.sso.provisioningMessage = 'Provisioning mode is os-account-helper, but no helper executable is configured.';
        provisioning.status = 'pending-os-account';
        provisioning.message = user.sso.provisioningMessage;
      } else {
        try {
          const res = await runOsProvisionHelper({
            helperPath,
            serviceUser,
            execFileImpl,
            payload: {
              action: 'provision',
              userId: user.id,
              name: user.name,
              email: who.email || '',
              groups: [...(user.groups || [])],
              sub: claims.sub,
              issuer: cfg.issuer,
            },
          });
          usersLib.setAccount(roster, user.id, { account: res.account, models: res.models });
          user.sso.provisioningStatus = 'linked';
          delete user.sso.provisioningMessage;
          provisioning.status = 'linked';
          provisioning.account = res.account;
          try { await onAccountLinked(user, res.account); } catch {}
          recordAuditEvent({
            action: 'user.account_linked',
            actorId: 'sso-provisioner',
            actorName: 'SSO Provisioner',
            targetType: 'user',
            targetId: user.id,
            ip,
            ok: true,
            detail: { account: res.account, models: res.models, via: 'os-account-helper' },
          });
        } catch (err) {
          const reason = String((err && err.message) || err || 'helper failed').slice(0, 220);
          user.sso.provisioningStatus = 'provision-failed';
          user.sso.provisioningMessage = 'OS account provisioning failed: ' + reason;
          provisioning.status = 'provision-failed';
          provisioning.message = user.sso.provisioningMessage;
          recordAuditEvent({
            action: 'sso.os_provision_failed',
            actorId: user.id,
            actorName: user.name,
            targetType: 'user',
            targetId: user.id,
            ip,
            ok: false,
            detail: { mode, reason },
          });
        }
      }
    }

    const sessionHours = Number(cfg.sessionHours) || 12;
    const { secret, credential } = usersLib.issueCredential(roster, user.id, {
      kind: 'session',
      label: 'company sign-in',
      ttlMs: sessionHours * 3600e3,
    });

    saveRoster();
    broadcastUsers();

    if (created) {
      recordAuditEvent({
        action: 'user.created',
        actorId: user.id,
        actorName: user.name,
        targetType: 'user',
        targetId: user.id,
        ip,
        ok: true,
        detail: { via: 'sso', email: who.email || '', role: user.role, groups: [...(user.groups || [])], provisioningStatus: provisioning.status },
      });
    }
    if (roleChanged) {
      recordAuditEvent({
        action: 'user.role_changed',
        actorId: 'sso',
        actorName: 'SSO Sync',
        targetType: 'user',
        targetId: user.id,
        ip,
        ok: true,
        detail: { from: prevRole, to: user.role, via: 'sso' },
      });
    }
    recordAuditEvent({
      action: 'sso.signin',
      actorId: user.id,
      actorName: user.name,
      targetType: 'user',
      targetId: user.id,
      ip,
      ok: true,
      detail: {
        created,
        email: who.email || '',
        role: user.role,
        groups: [...(user.groups || [])],
        groupsSynced: groupsSync.synced,
        groupsAdded: groupsSync.added,
        groupsRemoved: groupsSync.removed,
        provisioningStatus: provisioning.status,
        sessionHours,
      },
    });

    return { user, created, secret, credential, groupsSync, roleChanged, provisioning };
  }

  // Revoke active browser sessions & close live connections without permanently disabling the user.
  async function revokeUserSessions(userId, { actor = null, ip = '', reason = 'manual session revocation', via = 'admin' } = {}) {
    const roster = getRoster();
    const user = usersLib.findUser(roster, userId);
    if (!user) throw Object.assign(new Error('no such user'), { status: 404 });

    const { count: credentialsRevoked } = usersLib.revokeAllCredentials(roster, user.id, { kinds: ['session'] });
    saveRoster();

    const sseClosed = Number(closeUserSse(user.id, reason) || 0);
    const collabSocketsClosed = Number(closeUserCollab(user.id, reason) || 0);
    let gatewayGrants = 0;
    try { gatewayGrants = Number(revokeGatewayGrantsForUser(user.id, reason) || 0); } catch {}
    let v2Stopped = 0;
    try {
      const proc = await stopUserProcesses(user.id, user.account || null, { sessionsOnly: true });
      v2Stopped = Number((proc && proc.v2Stopped) || 0);
    } catch {}

    broadcastUsers();
    const audit = recordAuditEvent({
      action: via === 'backchannel' ? 'sso.backchannel_logout' : 'user.sessions_revoked',
      actorId: (actor && actor.id) || (via === 'backchannel' ? 'sso-idp' : 'system'),
      actorName: (actor && actor.name) || (via === 'backchannel' ? 'OIDC Provider' : 'System'),
      targetType: 'user',
      targetId: user.id,
      ip,
      ok: true,
      detail: { targetName: user.name, reason, credentialsRevoked, sseClosed, collabSocketsClosed, gatewayGrants, v2Stopped },
    });

    return {
      ok: true,
      userId: user.id,
      credentialsRevoked,
      sseClosed,
      collabSocketsClosed,
      gatewayGrants,
      v2Stopped,
      auditId: audit ? audit.id : null,
    };
  }

  // OIDC Back-Channel Logout 1.0 endpoint handler.
  async function handleBackchannelLogout(logoutToken, { ip = '' } = {}) {
    const settings = getSettings() || {};
    const cfg = settings.sso || {};
    if (!cfg.issuer || !cfg.clientId) {
      throw Object.assign(new Error('company sign-in is not configured'), { status: 404 });
    }
    const oidc = getOidc();
    const verified = await oidc.verifyLogoutToken(cfg, logoutToken);
    const roster = getRoster();
    let user = verified.sub ? usersLib.findUserBySso(roster, cfg.issuer, verified.sub) : null;
    if (!user && verified.sid) {
      user = roster.users.find(u => u.sso && u.sso.iss === cfg.issuer && u.sso.sid === verified.sid) || null;
    }
    if (!user) {
      recordAuditEvent({
        action: 'sso.backchannel_logout',
        actorId: 'sso-idp',
        actorName: 'OIDC Provider',
        targetType: 'sso',
        targetId: verified.sub || verified.sid || 'unknown',
        ip,
        ok: true,
        detail: { matched: false },
      });
      return { ok: true, matched: false };
    }
    const res = await revokeUserSessions(user.id, {
      ip,
      reason: 'OIDC back-channel logout',
      via: 'backchannel',
    });
    return { ...res, matched: true };
  }

  // One-click atomic & idempotent instant offboarding (design/124).
  async function offboardUser(userId, {
    actor = null,
    ip = '',
    reason = '',
    destroyWorkspaces = false,
    revokeSyncPeers = true,
    purgeToolCredentials = false,
  } = {}) {
    const roster = getRoster();
    const user = usersLib.findUser(roster, userId);
    if (!user) throw Object.assign(new Error('no such user'), { status: 404, code: 'USER_NOT_FOUND' });

    // Never allow offboarding the owner or the last active owner.
    const activeOwners = roster.users.filter(u => u.role === 'owner' && !u.disabled);
    if (user.role === 'owner' || (activeOwners.length === 1 && activeOwners[0].id === user.id)) {
      throw Object.assign(
        new Error('Cannot offboard the owner — transfer ownership to another administrator first.'),
        { status: 409, code: 'LAST_OWNER_PROTECTED' },
      );
    }
    const actorCanonical = actor && actor.id ? usersLib.resolveId(roster, actor.id) : null;
    if (actorCanonical && actorCanonical === user.id) {
      throw Object.assign(
        new Error('Cannot offboard your own active administrator account.'),
        { status: 409, code: 'SELF_OFFBOARD_FORBIDDEN' },
      );
    }

    const alreadyDisabled = !!user.disabled;
    const warnings = [];
    const ts = nowIso(now);
    const cleanReason = String(reason || '').trim().slice(0, 300) || 'Offboarded by administrator';

    // 1. Atomically disable user, revoke ALL non-install credentials, and revoke open invites they issued.
    user.disabled = true;
    if (!user.offboardedAt) user.offboardedAt = ts;
    if (actor && actor.id) user.offboardedBy = actor.id;
    const { count: credentialsRevoked } = usersLib.revokeAllCredentials(roster, user.id, { kinds: ['session', 'invite'] });

    let invitesRevoked = 0;
    for (const inv of roster.invites || []) {
      if (inv && inv.createdBy === user.id && usersLib.inviteState(inv, now()) === 'open') {
        inv.revokedAt = ts;
        invitesRevoked++;
      }
    }
    // Persist roster IMMEDIATELY so all subsequent HTTP/WS auth checks reject the user before async cleanups finish.
    saveRoster();

    // 2. Immediately close live SSE and Yjs collaboration WebSocket connections.
    let sseConnections = 0;
    try { sseConnections = Number(closeUserSse(user.id, cleanReason) || 0); }
    catch (e) { warnings.push('sse: ' + e.message); }

    let collabSockets = 0;
    try { collabSockets = Number(closeUserCollab(user.id, cleanReason) || 0); }
    catch (e) { warnings.push('collab: ' + e.message); }

    // 3. Cancel/kill all active Classic runs, terminals, sandboxes, account hosts, and v2 runs/WS/delegations/goals.
    let classicRuns = 0;
    try { classicRuns = Number(await stopClassicRunsForUser(user.id, cleanReason) || 0); }
    catch (e) { warnings.push('classic-runs: ' + e.message); }

    let processesStopped = 0;
    let v2Stopped = 0;
    try {
      const procRes = await stopUserProcesses(user.id, user.account || null, { reason: cleanReason });
      if (typeof procRes === 'number') {
        processesStopped = procRes;
      } else if (procRes && typeof procRes === 'object') {
        processesStopped = Number(procRes.stopped || 0);
        v2Stopped = Number(procRes.v2Stopped || 0);
      }
    } catch (e) {
      warnings.push('processes: ' + e.message);
    }

    try { forgetAccountHost(user.id); }
    catch (e) { warnings.push('account-host: ' + e.message); }

    // 4. Immediately disconnect & revoke all Mission 5 Remote Hands personal laptop nodes
    //    AND all live Mission 6 Company AI Gateway cgw_... run grants (and optionally personal tool creds).
    let remoteNodes = 0;
    try { remoteNodes = Number(revokeRemoteNodesForUser(user.id, cleanReason) || 0); }
    catch (e) { warnings.push('remote-nodes: ' + e.message); }

    let gatewayGrants = 0;
    try { gatewayGrants = Number(revokeGatewayGrantsForUser(user.id, cleanReason) || 0); }
    catch (e) { warnings.push('ai-gateway: ' + e.message); }

    let toolCredentialsPurged = 0;
    if (purgeToolCredentials) {
      try { toolCredentialsPurged = Number(purgeToolCredentialsForUser(user.id) || 0); }
      catch (e) { warnings.push('tool-credentials: ' + e.message); }
    }

    // 5. Revoke all paired hotkeys computers, browser extensions, Anywhere phones, push & sync peers.
    let hotkeysDevices = 0;
    try { hotkeysDevices = Number(revokeHotkeysForUser(user.id) || 0); }
    catch (e) { warnings.push('hotkeys: ' + e.message); }

    let anywhereDevices = 0;
    try { anywhereDevices = Number(revokeAnywhereForUser(user.id) || 0); }
    catch (e) { warnings.push('anywhere: ' + e.message); }

    let pushDevices = 0;
    try { pushDevices = Number(revokePushForUser(user.id) || 0); }
    catch (e) { warnings.push('push: ' + e.message); }

    let syncPeers = 0;
    if (revokeSyncPeers) {
      try { syncPeers = Number(revokeSyncPeersForUser(user.id) || 0); }
      catch (e) { warnings.push('sync-peers: ' + e.message); }
    }

    // 6. Sleep (default) or Destroy Mission 4 cloud project-env workspaces owned by this user.
    const workspaceAction = destroyWorkspaces ? 'destroy' : 'sleep';
    const workspaces = [];
    let envMgr = null;
    try { envMgr = getProjectEnvManager(); } catch {}
    if (envMgr && typeof envMgr.listWorkspaces === 'function') {
      const owned = envMgr.listWorkspaces({ ownerId: user.id, includeDestroyed: false }) || [];
      for (const ws of owned) {
        const prevState = ws.state;
        try {
          if (destroyWorkspaces) {
            if (ws.state === 'running' && typeof envMgr.markWorkspaceIdle === 'function') {
              try { envMgr.markWorkspaceIdle(ws.id, null, { force: true }); } catch {}
            }
            const res = await envMgr.destroyWorkspace(ws.id, {
              actorId: (actor && actor.id) || 'offboard',
              reason: 'user-offboarded',
            });
            workspaces.push({ id: ws.id, projectId: ws.projectId, previousState: prevState, action: 'destroy', state: (res && res.state) || 'destroyed' });
          } else {
            if (ws.state === 'sleeping' || ws.state === 'stopped') {
              workspaces.push({ id: ws.id, projectId: ws.projectId, previousState: prevState, action: 'already-inactive', state: ws.state });
              continue;
            }
            if (ws.state === 'running' && typeof envMgr.markWorkspaceIdle === 'function') {
              try { envMgr.markWorkspaceIdle(ws.id, null, { force: true }); } catch {}
            }
            if (ws.state === 'ready' || ws.state === 'running') {
              const res = await envMgr.sleepWorkspace(ws.id, {
                actorId: (actor && actor.id) || 'offboard',
                reason: 'user-offboarded',
                force: true,
              });
              workspaces.push({ id: ws.id, projectId: ws.projectId, previousState: prevState, action: 'sleep', state: (res && res.state) || 'sleeping' });
            } else {
              workspaces.push({ id: ws.id, projectId: ws.projectId, previousState: prevState, action: 'skipped', state: ws.state });
            }
          }
        } catch (err) {
          const msg = (err && err.message) || String(err);
          warnings.push(`workspace ${ws.id}: ${msg}`);
          workspaces.push({ id: ws.id, projectId: ws.projectId, previousState: prevState, action: workspaceAction, state: ws.state, error: msg });
        }
      }
    }

    // 7. Broadcast roster change & write full audit receipt.
    broadcastUsers();

    const revoked = {
      credentials: credentialsRevoked,
      invites: invitesRevoked,
      sseConnections,
      collabSockets,
      classicRuns,
      processesStopped,
      v2Stopped,
      remoteNodes,
      gatewayGrants,
      toolCredentialsPurged,
      hotkeysDevices,
      anywhereDevices,
      pushDevices,
      syncPeers,
      workspaces,
    };

    const audit = recordAuditEvent({
      action: 'user.offboarded',
      actorId: (actor && actor.id) || 'system',
      actorName: (actor && actor.name) || 'System',
      targetType: 'user',
      targetId: user.id,
      ip,
      ok: true,
      detail: {
        targetName: user.name,
        targetEmail: (user.sso && user.sso.email) || '',
        reason: cleanReason,
        idempotent: alreadyDisabled,
        workspaceAction,
        revoked,
        warnings,
      },
    });

    return {
      ok: true,
      idempotent: alreadyDisabled,
      user: usersLib.publicUser(user),
      revoked,
      warnings,
      auditId: audit ? audit.id : null,
    };
  }

  return {
    probeOidcProvider,
    syncSsoGroups,
    handleSsoSignIn,
    revokeUserSessions,
    handleBackchannelLogout,
    offboardUser,
  };
}

module.exports = {
  createTeamLifecycle,
  syncSsoGroups,
  runOsProvisionHelper,
};
