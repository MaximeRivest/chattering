#!/usr/bin/env node
'use strict';
// scripts/hub-status.js — CLI diagnostic for Unprivileged Hub readiness
// (design/106, design/120).
//
// Usage:
//   node scripts/hub-status.js [--json]
//   CHATTERING_UNPRIVILEGED_HUB=1 CHATTERING_HUB_DIR=/var/lib/chattering node scripts/hub-status.js
const path = require('path');
const fs = require('fs');
const accounts = require('../accounts.js');
const platform = require('../platform.js');
const runtime = require('../runtime.js');
const usersLib = require('../users.js');

const args = process.argv.slice(2);
const asJson = args.includes('--json');

const dirs = platform.appDirs();
const usersFile = path.join(dirs.config, 'users.json');
let people = [];
try {
  if (fs.existsSync(usersFile)) {
    const { roster } = usersLib.loadRoster(usersFile, { ownerName: 'Owner' });
    people = roster.users.map(u => ({
      id: u.id,
      name: u.name,
      role: u.role,
      scope: u.scope,
      disabled: !!u.disabled,
      linked: !!u.account,
      account: u.account || null,
      status: u.account ? 'unknown' : null,
    }));
  }
} catch {}

const hubEnv = platform.hubModeEnv();
const hubAgent = platform.hubAgentDir(process.env, dirs);
const status = accounts.unprivilegedHubStatus({
  dirs,
  hubDir: hubEnv.hubDir,
  hubAgentDir: hubAgent,
  agentDir: process.env.PI_CODING_AGENT_DIR || hubAgent || runtime.piAgentDir(),
  nodePath: runtime.nodePath(),
  people,
  personalSources: hubEnv.unprivileged ? [] : ['pi', 'claude', 'codex', 'agy', 'muse'],
});

if (asJson) {
  process.stdout.write(JSON.stringify(status, null, 2) + '\n');
} else {
  console.log(`Chattering Hub Status (${status.mode} mode · user=${status.serviceUser} uid=${status.uid})`);
  console.log(`Ready for unprivileged hub cutover: ${status.ready ? 'YES' : 'NO'} (${status.blockers.length} blocker(s), ${status.warnings.length} warning(s))`);
  console.log(`Key proxy credential mode: ${status.keyProxy.mode} (${status.keyProxy.agentDir || 'none'})`);
  console.log('');
  for (const c of status.checks) {
    const tag = c.ok ? '[ OK ]' : c.severity === 'blocker' ? '[FAIL]' : '[WARN]';
    console.log(`${tag} ${c.label}`);
    console.log(`       ${c.detail}`);
    if (c.remediation) console.log(`       Fix: ${c.remediation}`);
  }
}
if (!status.ready) process.exitCode = 1;
