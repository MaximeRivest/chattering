'use strict';
// unprivileged-hub.js — Unprivileged Hub deployment mode & readiness probe
// (design/106, design/120).
//
// Evaluates whether a Chattering server is safely configured to run as a
// dedicated unprivileged system service user (e.g. `chattering` with access
// ONLY to /var/lib/chattering, never any person's $HOME), with every person
// (including the owner and admins) acting strictly through their isolated OS
// account host (`chattering-as` + `account-host.js`).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const platform = require('./platform.js');

const DEFAULT_GROUP = 'chattering-people';

function pathUnderAny(p, homes) {
  if (!p) return null;
  const resolved = path.resolve(String(p));
  for (const h of homes) {
    if (!h || !h.home) continue;
    const base = path.resolve(h.home);
    if (base === '/' || base === '/var/lib/chattering') continue;
    if (resolved === base || resolved.startsWith(base + path.sep)) return h;
  }
  return null;
}

// hub-own: checks whether a hub-owned directory exists and is writable by the hub, or its nearest existing ancestor is writable
function probeHubWritable(dir, { statSync = fs.statSync, accessSync = fs.accessSync } = {}) {
  if (!dir) return { ok: false, exists: false, reason: 'path is not configured' };
  const target = path.resolve(String(dir));
  try {
    const st = statSync(target);
    if (!st.isDirectory()) return { ok: false, exists: true, reason: 'exists but is not a directory' };
    accessSync(target, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
    return { ok: true, exists: true, uid: st.uid, mode: st.mode & 0o7777 };
  } catch (e) {
    if (e && e.code !== 'ENOENT') return { ok: false, exists: true, reason: e.code || e.message };
  }
  let cur = path.dirname(target);
  while (cur && cur !== path.dirname(cur)) {
    try {
      const st = statSync(cur);
      if (st.isDirectory()) {
        accessSync(cur, fs.constants.W_OK | fs.constants.X_OK);
        return { ok: true, exists: false, creatableUnder: cur };
      }
      return { ok: false, exists: false, reason: cur + ' is not a directory' };
    } catch (e) {
      if (e && e.code !== 'ENOENT') return { ok: false, exists: false, reason: `${cur} is not writable (${e.code || e.message})` };
    }
    cur = path.dirname(cur);
  }
  return { ok: false, exists: false, reason: 'no writable parent directory found' };
}

// hub-own: inspects the root-owned mediator binary and hub's own node executable
function safeStat(p, statSync) {
  try { return (statSync || fs.statSync)(p); } catch { return null; }
}

const serviceGroupsCache = new Map(); // user -> { at, groups }
// hub-own: reads the current service process's own group memberships via id -Gn (cached 60s to avoid hot-path sync stalls)
function currentUserGroups(serviceUser, execSync) {
  const key = String(serviceUser || '');
  if (!execSync) {
    const hit = serviceGroupsCache.get(key);
    if (hit && (Date.now() - hit.at) < 60000) return [...hit.groups];
  }
  try {
    const groups = String((execSync || execFileSync)('id', ['-Gn', ...(serviceUser ? [serviceUser] : [])], { encoding: 'utf8', timeout: 4000 })).trim().split(/\s+/).filter(Boolean);
    if (!execSync) serviceGroupsCache.set(key, { at: Date.now(), groups });
    return groups;
  } catch { return []; }
}

// Evaluate unprivileged-hub readiness. All OS probes are injectable for unit
// testing without touching the host system.
function unprivilegedHubStatus(opts = {}) {
  const env = opts.env || process.env;
  const hubEnv = platform.hubModeEnv(env);
  const dirs = opts.dirs || platform.appDirs(env);
  const hubDir = opts.hubDir !== undefined ? opts.hubDir : hubEnv.hubDir;
  const peopleDir = opts.peopleDir || (hubDir ? path.join(hubDir, 'people') : '/var/lib/chattering/people');
  const runtimeRoot = opts.runtimeRoot || (hubDir ? path.join(hubDir, 'runtime') : '/var/lib/chattering/runtime');
  const hubAgentDir = opts.hubAgentDir !== undefined ? opts.hubAgentDir : (platform.hubAgentDir(env, dirs) || null);
  const agentDir = opts.agentDir || hubAgentDir || null;
  const peopleGroup = opts.peopleGroup || env.CHATTERING_PEOPLE_GROUP || DEFAULT_GROUP;
  const platformName = opts.platform || process.platform;
  const uid = opts.uid !== undefined ? opts.uid : (typeof process.getuid === 'function' ? process.getuid() : null);
  const serviceUser = opts.serviceUser || (() => { try { return os.userInfo().username; } catch { return env.USER || ''; } })();
  const serviceHome = opts.serviceHome || (() => { try { return os.homedir(); } catch { return env.HOME || ''; } })();
  const modeActive = opts.unprivilegedHub !== undefined ? !!opts.unprivilegedHub : hubEnv.unprivileged;
  const envLocked = hubEnv.unprivileged;
  const sudo = opts.sudo !== undefined ? opts.sudo : null;
  const mediator = opts.mediator !== undefined ? opts.mediator : null;
  const nodePath = opts.nodePath || process.execPath;
  const statSync = opts.statSync;
  const accessSync = opts.accessSync;
  const serviceGroups = opts.serviceGroups || currentUserGroups(serviceUser, opts.execFileSync);
  const people = Array.isArray(opts.people) ? opts.people : [];
  const personalSources = Array.isArray(opts.personalSources) ? opts.personalSources : [];
  const keyProxyDelegateAccount = opts.keyProxyDelegateAccount || '';
  const cgroups = opts.cgroups;

  const checks = [];
  const push = (id, label, ok, severity, detail, remediation = null) => {
    checks.push({ id, label, ok: !!ok, severity: ok ? 'ok' : severity, detail, ...(remediation && !ok ? { remediation } : {}) });
  };

  // 1. Platform
  push(
    'platform',
    'Linux privilege separation support',
    platformName === 'linux',
    'blocker',
    platformName === 'linux' ? 'Running on Linux.' : `Running on ${platformName}; per-person OS accounts require Linux (sudo, POSIX ACLs, cgroups).`,
    'Deploy the unprivileged hub on a Linux host.'
  );

  // 2. Dedicated unprivileged service account
  const isRoot = uid === 0;
  const inPeopleGroup = serviceGroups.includes(peopleGroup);
  const looksHumanUid = Number.isInteger(uid) && uid >= 1000;
  if (isRoot) {
    push('service-account', 'Dedicated unprivileged service user', false, 'blocker',
      `Hub is running as root (uid 0). Never run Chattering as root.`,
      'Create a dedicated system user (e.g. `chattering`, uid < 1000) and run the hub systemd unit as User=chattering.');
  } else if (inPeopleGroup) {
    push('service-account', 'Dedicated unprivileged service user', false, 'blocker',
      `Service user "${serviceUser}" is a member of "${peopleGroup}". The sudo rule targets %${peopleGroup}, so the service account must NOT belong to it.`,
      `Remove "${serviceUser}" from group "${peopleGroup}".`);
  } else if (looksHumanUid) {
    push('service-account', 'Dedicated unprivileged service user', false, 'warning',
      `Running as "${serviceUser}" (uid ${uid}), which looks like a human login account rather than a dedicated system user (uid < 1000).`,
      'For full cutover, run Chattering as a dedicated system service user (e.g. `chattering`, uid < 1000) with no personal files.');
  } else {
    push('service-account', 'Dedicated unprivileged service user', true, 'ok',
      `Running as unprivileged service user "${serviceUser}" (uid ${uid}), outside group "${peopleGroup}".`);
  }

  // 3. Mediator (sudo + chattering-as)
  const medStat = mediator ? safeStat(mediator, statSync) : null;
  const medRootOwned = !!(medStat && medStat.uid === 0 && (medStat.mode & 0o022) === 0);
  if (!sudo || !mediator) {
    push('mediator', 'Account mediator (sudo + chattering-as)', false, 'blocker',
      !sudo ? 'sudo was not found on this machine.' : 'chattering-as mediator was not found.',
      'Install install/chattering-as root-owned (mode 0755) and configure the single sudoers rule targeting %' + peopleGroup + ' (see design/105, design/120).');
  } else if (medStat && !medRootOwned) {
    push('mediator', 'Account mediator (sudo + chattering-as)', false, 'blocker',
      `${mediator} is owned by uid ${medStat.uid} with mode 0${(medStat.mode & 0o7777).toString(8)}; it must be owned by root and not group/world writable.`,
      `chown root:root ${mediator} && chmod 0755 ${mediator}`);
  } else {
    push('mediator', 'Account mediator (sudo + chattering-as)', true, 'ok',
      `Found sudo (${sudo}) and root-owned chattering-as (${mediator}).`);
  }

  // 4. Hub state directories decoupled from user homes
  const userHomes = [];
  for (const p of people) {
    if (p && p.home) userHomes.push({ who: p.name || p.account || p.id, home: p.home });
  }
  if (looksHumanUid && serviceHome) userHomes.push({ who: serviceUser, home: serviceHome });
  const allDirs = { config: dirs.config, data: dirs.data, cache: dirs.cache, notes: dirs.notes, people: peopleDir, runtime: runtimeRoot, ...(agentDir ? { hubAgent: agentDir } : {}) };
  const homeLeaks = [];
  const unwritable = [];
  for (const [k, dirPath] of Object.entries(allDirs)) {
    const inside = pathUnderAny(dirPath, userHomes);
    if (inside) homeLeaks.push(`${k}=${dirPath} (inside ${inside.who}'s home)`);
    else if (/^\/home\/[^/]+(\/|$)/.test(path.resolve(String(dirPath || '')))) homeLeaks.push(`${k}=${dirPath} (inside /home/…)`);
    // People dir only needs to be readable/traversable; hub creates runtime/config/data/cache/notes
    if (k === 'people') {
      const st = safeStat(dirPath, statSync);
      if (!st || !st.isDirectory()) unwritable.push(`${k}=${dirPath} (missing directory)`);
    } else {
      const w = probeHubWritable(dirPath, { statSync, accessSync });
      if (!w.ok) unwritable.push(`${k}=${dirPath} (${w.reason})`);
    }
  }
  if (homeLeaks.length) {
    push('hub-dirs', 'Hub state decoupled from user homes', false, 'blocker',
      `Hub state paths still point inside a user home: ${homeLeaks.join('; ')}.`,
      'Set CHATTERING_HUB_DIR=/var/lib/chattering (and CHATTERING_UNPRIVILEGED_HUB=1) so config, data, cache, notes, people, runtime and hub credentials live under one dedicated service root.');
  } else if (unwritable.length) {
    push('hub-dirs', 'Hub state decoupled from user homes', false, 'blocker',
      `Hub state paths not accessible to "${serviceUser}": ${unwritable.join('; ')}.`,
      'Ensure /var/lib/chattering/{config,data,cache,notes,runtime,people} exist and are owned/accessible by ' + serviceUser + '.');
  } else {
    push('hub-dirs', 'Hub state decoupled from user homes', true, 'ok',
      `All hub state directories live outside user homes (${hubDir || dirs.data}).`);
  }

  // 5. Runtime publishing & world-executable node
  const nodeStat = safeStat(nodePath, statSync);
  const nodeWorldExec = !!(nodeStat && (nodeStat.mode & 0o005) === 0o005);
  const nodeInUserHome = !!pathUnderAny(nodePath, userHomes) || /^\/home\/[^/]+(\/|$)/.test(path.resolve(String(nodePath || '')));
  if (nodeInUserHome || (nodeStat && !nodeWorldExec)) {
    push('runtime-node', 'Shared Node.js runtime accessible to all accounts', false, 'blocker',
      `Node executable ${nodePath} ${nodeInUserHome ? 'is inside a user home directory' : 'is not world-readable/executable'}.`,
      'Use a system Node.js binary (e.g. /nix/store/.../bin/node or /usr/bin/node) readable and executable by every user account.');
  } else {
    push('runtime-node', 'Shared Node.js runtime accessible to all accounts', true, 'ok',
      `Node executable ${nodePath} is outside user homes and world-executable.`);
  }

  // 6. Accounts linked & ready (including owner!)
  const activeMembers = people.filter(p => p && !p.disabled && p.scope !== 'guest');
  const isLinkedAccount = p => Boolean(p && p.account && p.account !== serviceUser && p.linked !== false);
  const owner = activeMembers.find(p => p.role === 'owner');
  const unlinked = activeMembers.filter(p => !isLinkedAccount(p));
  const notReady = activeMembers.filter(p => isLinkedAccount(p) && p.status !== 'ready');
  if (activeMembers.length && (!owner || !isLinkedAccount(owner))) {
    push('owner-account', 'Owner linked to an isolated OS account', false, 'blocker',
      `Owner (${owner ? owner.name : 'unknown'}) is not linked to an isolated OS account separate from "${serviceUser}".`,
      'Link the owner in Settings → People to their Linux account (e.g. maxime) and verify status is ready.');
  } else if (unlinked.length) {
    push('owner-account', 'Every active member linked to an isolated OS account', false, 'blocker',
      `${unlinked.length} active member(s) have no isolated OS account: ${unlinked.map(u => u.name).join(', ')}.`,
      'Link every non-guest user to their own Linux account in Settings → People.');
  } else if (notReady.length) {
    push('owner-account', 'All linked OS accounts ready', false, 'blocker',
      `${notReady.length} linked account(s) are not ready: ${notReady.map(u => `${u.name} (${u.account}: ${u.status || 'unknown'})`).join(', ')}.`,
      'Resolve account setup issues shown in Settings → People.');
  } else {
    push('owner-account', 'All active members (including owner) linked and ready', true, 'ok',
      activeMembers.length
        ? `${activeMembers.length} active member(s), including owner, are linked to ready isolated OS accounts.`
        : 'No unlinked active members detected.');
  }

  // 7. Key-proxy & AI credential independence (design/106 #5)
  const credInUserHome = agentDir ? (!!pathUnderAny(agentDir, userHomes) || /^\/home\/[^/]+(\/|$)/.test(path.resolve(String(agentDir)))) : false;
  const delegatePerson = keyProxyDelegateAccount ? people.find(p => p && p.account === keyProxyDelegateAccount) : null;
  let keyProxyMode = 'hub-owned';
  if (keyProxyDelegateAccount) {
    keyProxyMode = 'delegated';
    const okDelegate = !!(delegatePerson && delegatePerson.status === 'ready');
    push('credentials', 'Key-proxy credential independence', okDelegate, 'blocker',
      okDelegate
        ? `Key proxy uses hub-owned store (${agentDir}) with rotating OAuth refresh delegated to ready account "${keyProxyDelegateAccount}".`
        : `Key proxy OAuth delegate account "${keyProxyDelegateAccount}" is not linked and ready.`,
      `Ensure "${keyProxyDelegateAccount}" is linked and ready, or clear keyProxyDelegateAccount to use hub-owned API keys only.`);
  } else if (credInUserHome || !hubAgentDir) {
    keyProxyMode = 'legacy-home';
    push('credentials', 'Key-proxy credential independence', false, 'blocker',
      `Key proxy currently reads credentials from ${agentDir || '~/.pi/agent'} instead of a hub-owned credential directory.`,
      'Set CHATTERING_HUB_DIR (or CHATTERING_HUB_AGENT_DIR=/var/lib/chattering/config/pi-agent) and add shared API keys via Settings → AI, or set keyProxyDelegateAccount for host-backed OAuth refresh.');
  } else {
    push('credentials', 'Key-proxy credential independence', true, 'ok',
      `Key proxy uses dedicated hub-owned credential store at ${agentDir} (zero reads of any user's ~/.pi/agent or ~/.claude).`);
  }

  // 8. Personal $HOME conversation sources disabled
  if (personalSources.length) {
    push('personal-sources', 'No personal $HOME conversation sources mounted on hub', false, modeActive ? 'blocker' : 'warning',
      `Personal hub-account conversation sources are still registered: ${personalSources.join(', ')}.`,
      'Boot with CHATTERING_UNPRIVILEGED_HUB=1 so every person’s conversations (including the owner’s) are read strictly through per-account sources (pi@<account>, claude@<account>, …).');
  } else {
    push('personal-sources', 'No personal $HOME conversation sources mounted on hub', true, 'ok',
      'Only mirror and per-account conversation sources are registered.');
  }

  // 9. Cgroups / process-tree termination
  if (cgroups === false) {
    push('cgroups', 'systemd user slices for cross-account process termination', false, 'warning',
      'systemd user cgroups are unavailable; stopping another account’s forked child processes relies on SIGTERM via sudo rather than cgroup.kill.',
      'Run the hub under systemd (with Delegate=yes or a user manager) so chattering-person-<account>.slice supports cgroup.kill.');
  } else {
    push('cgroups', 'systemd user slices for cross-account process termination', true, 'ok',
      cgroups === true ? 'systemd user slices available for per-person caps and cgroup.kill.' : 'systemd user slices not yet probed (available on demand).');
  }

  const blockers = checks.filter(c => !c.ok && c.severity === 'blocker');
  const warnings = checks.filter(c => !c.ok && c.severity === 'warning');

  return {
    mode: modeActive ? 'unprivileged' : 'household',
    envLocked,
    ready: blockers.length === 0,
    serviceUser,
    uid,
    hubDir,
    dirs: allDirs,
    keyProxy: {
      mode: keyProxyMode,
      agentDir,
      delegateAccount: keyProxyDelegateAccount || null,
    },
    checks,
    blockers,
    warnings,
  };
}

module.exports = { unprivilegedHubStatus, probeHubWritable };
