'use strict';
// Real headless Chromium browser E2E test for Standardized Cloud Project
// Environments UI (design/121):
//   - Mounts #pProjectEnv inside Project Overview in real app.html
//   - Verifies recipe detection (.chattering/env.json), fingerprint hash, driver status
//   - Exercises write-only Project Dev Secrets editor (verifies plaintext NEVER in DOM)
//   - Exercises Launch -> Sleep -> Wake -> Logs -> Fork -> Binary E-Ink theme -> Destroy
//   - Asserts zero uncaught page errors

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { chromiumAvailable } = require('./helpers/chromium.js');
const { viewerBrowser } = require('./helpers/viewer-browser.js');
const projectEnvOps = require('../v2/hands/project-env-ops.js');

test('project environment UI browser E2E: recipe card, write-only secrets, workspace lifecycle, and E-Ink theme', {
  skip: !chromiumAvailable() ? 'Chromium required for browser E2E test' : false,
}, async t => {
  const probe = await projectEnvOps.probeDrivers(process.env);
  if (!probe['worktree-bwrap'] || !probe['worktree-bwrap'].available) return;

  const homeBase = path.join(os.homedir(), '.cache');
  fs.mkdirSync(homeBase, { recursive: true });

  const vb = await viewerBrowser(t, {
    homeBase,
    env: {
      CHATTERING_PREVIEW_PORT: '0',
      CHATTERING_NO_SYNC: '1',
      CHATTERING_DISABLE_DELEGATION_CALLBACKS: '1',
      CHATTERING_DELEGATION: '',
      CHATTERING_CONV_ID: '',
      CHATTERING_NODE_ID: '',
      CHATTERING_SESSION: '',
    },
    setup: home => {
      const workDir = path.join(home, 'work');
      fs.mkdirSync(path.join(workDir, '.chattering'), { recursive: true });
      fs.writeFileSync(path.join(workDir, '.chattering', 'env.json'), JSON.stringify({
        name: 'work',
        driver: 'worktree-bwrap',
        setupCommands: ['echo "ready_secret=$API_KEY" && echo ok > .boot'],
        env: { MODE: 'cloud' },
        requiredSecrets: ['API_KEY'],
        resources: { cpuCores: 2, memoryMb: 4096, diskGb: 20, pidsLimit: 512 },
        idleTimeoutMinutes: 25,
      }, null, 2));
      fs.writeFileSync(path.join(workDir, 'README.md'), '# Work Project\n');
      execFileSync('git', ['init', '-q'], { cwd: workDir });
      execFileSync('git', ['config', 'user.email', 'ui@chattering.local'], { cwd: workDir });
      execFileSync('git', ['config', 'user.name', 'Chattering UI'], { cwd: workDir });
      execFileSync('git', ['add', '.'], { cwd: workDir });
      execFileSync('git', ['commit', '-q', '-m', 'init work repo'], { cwd: workDir });
    },
  });

  // Navigate to the `work` project overview where #pProjectEnv mounts
  await vb.until(`typeof showProjectOverview === 'function' && typeof window.ProjectEnvUI === 'object'`, 'app + ProjectEnvUI loaded');
  await vb.evaluate(`showProjectOverview('work')`);
  await vb.until(`!!document.querySelector('#pProjectEnv [data-pe-recipe]')`, 'Environment panel inspected and rendered');

  const initial = await vb.evaluate(`({
    recipe: document.querySelector('#pProjectEnv [data-pe-recipe]')?.textContent.trim(),
    driver: document.querySelector('#pProjectEnv [data-pe-driver]')?.textContent.trim(),
    text: document.querySelector('#pProjectEnv')?.textContent || '',
    hasLaunch: !!document.querySelector('#pProjectEnv [data-pe-launch]'),
    launchDisabled: !!document.querySelector('#pProjectEnv [data-pe-launch]')?.disabled,
  })`);
  assert.equal(initial.recipe, '.chattering/env.json');
  assert.match(initial.driver, /worktree-bwrap/);
  assert.match(initial.text, /2 vCPU · 4 GB RAM · 20 GB disk/);
  assert.match(initial.text, /auto-sleep: 25m/);
  assert.match(initial.text, /1 missing/);
  assert.equal(initial.hasLaunch, true);
  assert.equal(initial.launchDisabled, false);

  // 1. Add a write-only Project Dev Secret via the UI form
  const secretPlain = 'sk_browser_never_leak_plaintext_987654';
  await vb.evaluate(`document.querySelector('#pProjectEnv .pe-secrets summary').click()`);
  await vb.until(`!!document.querySelector('#pProjectEnv [data-pe-secret-form]')`, 'secrets form visible');
  await vb.evaluate(`(() => {
    const f = document.querySelector('#pProjectEnv [data-pe-secret-form]');
    f.elements.name.value = 'API_KEY';
    f.elements.value.value = ${JSON.stringify(secretPlain)};
    f.requestSubmit();
  })()`);
  await vb.until(`!!document.querySelector('#pProjectEnv [data-pe-secret="API_KEY"]')`, 'secret saved and rendered');

  const afterSecret = await vb.evaluate(`({
    rowText: document.querySelector('#pProjectEnv [data-pe-secret="API_KEY"]')?.textContent || '',
    panelHtml: document.querySelector('#pProjectEnv')?.innerHTML || '',
    fullBodyText: document.body.textContent || '',
  })`);
  assert.match(afterSecret.rowText, /API_KEY/);
  assert.match(afterSecret.rowText, /••••••••/);
  assert.ok(!afterSecret.panelHtml.includes(secretPlain), 'plaintext secret MUST NEVER appear in panel HTML');
  assert.ok(!afterSecret.fullBodyText.includes(secretPlain), 'plaintext secret MUST NEVER appear in DOM text');
  assert.ok(!afterSecret.panelHtml.includes('1 missing'), 'missing required secret badge cleared');

  // 2. Launch a real workspace via UI button
  await vb.evaluate(`document.querySelector('#pProjectEnv [data-pe-launch]').click()`);
  await vb.until(`document.querySelectorAll('#pProjectEnv [data-pe-ws]').length === 1`, 'workspace card rendered after launch');

  const ws1 = await vb.evaluate(`(() => {
    const card = document.querySelector('#pProjectEnv [data-pe-ws]');
    return { id: card.dataset.peWs, text: card.textContent };
  })()`);
  assert.match(ws1.text, /ready/);
  assert.match(ws1.text, /worktree-bwrap/);

  // 3. Sleep -> Wake
  await vb.evaluate(`document.querySelector('#pProjectEnv [data-pe-act="sleep"]').click()`);
  await vb.until(`document.querySelector('#pProjectEnv [data-pe-ws]')?.textContent.includes('sleeping')`, 'workspace transitioned to sleeping');

  await vb.evaluate(`document.querySelector('#pProjectEnv [data-pe-act="wake"]').click()`);
  await vb.until(`document.querySelector('#pProjectEnv [data-pe-ws]')?.textContent.includes('ready')`, 'workspace woke back to ready');

  // 4. Open Logs -> verify setup output shown & secret redacted
  await vb.evaluate(`document.querySelector('#pProjectEnv [data-pe-logs]').click()`);
  await vb.until(`document.querySelector('#pProjectEnv .pe-ws-logs')?.textContent.includes('worktree-bwrap')`, 'logs drawer loaded');
  const logsText = await vb.evaluate(`document.querySelector('#pProjectEnv .pe-ws-logs').textContent`);
  assert.ok(logsText.includes('[REDACTED]'), 'echoed secret in setup logs must be redacted');
  assert.ok(!logsText.includes(secretPlain), 'plaintext secret must NEVER appear in UI logs');

  // 5. Fork workspace via UI
  await vb.evaluate(`document.querySelector('#pProjectEnv [data-pe-act="fork"]').click()`);
  await vb.until(`document.querySelectorAll('#pProjectEnv [data-pe-ws]').length === 2`, 'forked workspace card appeared');
  const panelAfterFork = await vb.evaluate(`document.querySelector('#pProjectEnv').textContent`);
  assert.ok(panelAfterFork.includes('forked from ' + ws1.id));

  // 6. Verify Binary E-Ink theme styling renders cleanly with solid borders
  const einkCheck = await vb.evaluate(`(() => {
    document.documentElement.setAttribute('data-theme', 'eink');
    document.documentElement.setAttribute('data-theme-mode', 'binary');
    const card = document.querySelector('#pProjectEnv');
    const cs = getComputedStyle(card);
    return { borderStyle: cs.borderTopStyle, width: card.getBoundingClientRect().width };
  })()`);
  assert.equal(einkCheck.borderStyle, 'solid');
  assert.ok(einkCheck.width > 200);

  // 7. Destroy both workspaces cleanly via UI (stub window.confirm for headless click)
  await vb.evaluate(`window.confirm = () => true;`);
  for (let i = 0; i < 2; i++) {
    const beforeCount = await vb.evaluate(`document.querySelectorAll('#pProjectEnv [data-pe-ws]').length`);
    await vb.evaluate(`document.querySelector('#pProjectEnv [data-pe-act="destroy"]').click()`);
    await vb.until(`document.querySelectorAll('#pProjectEnv [data-pe-ws]').length === ${beforeCount - 1}`, 'workspace removed after destroy');
  }

  assert.deepEqual(vb.exceptions, [], 'Zero uncaught page errors expected');
});
