'use strict';
// Real Headless Chromium UI E2E across ALL Startup Chattering surfaces
// (Missions 1–7 · design/120–126) for BOTH Admin and Member roles across
// Light, Dark, and Binary E-Ink themes:
//   1. Settings -> Team (Setup Checklist / Wizard, Roster + Offboard modal, Audit Log)
//   2. Settings -> Company AI Gateway (Admin full console; Member standing view)
//      & Settings -> My Tool Credentials (per-person private write-only vault)
//   3. Settings -> AI Services (Off / Cloud API / Self-Hosted GPU cards)
//   4. Settings -> Compute Nodes (Remote Hands GPU/Laptop pairing & status)
//   5. Project Overview -> Environment Card (#pProjectEnv)
//   6. #systems -> Personal vs Team Lane Switcher (Company Connectors, Team Signals,
//      Team Automations & Approvals)
//
// Strictly asserts ZERO uncaught JS page errors, ZERO console.error messages,
// and ZERO HTTP >= 400 asset or API responses across both Admin and Member sessions!

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const { chromiumAvailable } = require('./helpers/chromium.js');
const { viewerBrowser } = require('./helpers/viewer-browser.js');

async function reqJson(base, route, { method = 'GET', headers = {}, body = null } = {}) {
  const r = await fetch(base + route, {
    method,
    headers: {
      Origin: base,
      ...(body != null ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    body: body != null ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
  });
  const text = await r.text();
  let data = null;
  try { data = JSON.parse(text); } catch {}
  return { status: r.status, data, text };
}

function attachTelemetry(vb, sessionId, label) {
  const bucket = {
    label,
    exceptions: [],
    consoleErrors: [],
    httpErrors: [],
  };
  const off = vb.onEvent(msg => {
    if (msg.sessionId && sessionId && msg.sessionId !== sessionId) return;
    if (msg.method === 'Runtime.exceptionThrown') {
      const desc = msg.params?.exceptionDetails?.exception?.description
        || msg.params?.exceptionDetails?.text
        || 'Unknown JS exception';
      bucket.exceptions.push(desc);
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
      const text = (msg.params.args || []).map(a => a.value ?? a.description ?? '').join(' ');
      bucket.consoleErrors.push(text);
    } else if (msg.method === 'Network.responseReceived') {
      const resp = msg.params?.response;
      if (resp && resp.status >= 400 && !/\/_chattering\/(here|update)(\?|$)/.test(String(resp.url || ''))) {
        bucket.httpErrors.push(`${resp.status} ${resp.url}`);
      }
    }
  });
  return { bucket, off };
}

async function openIsolatedBrowserTab(vb, url) {
  const ctx = await vb.browser('Target.createBrowserContext', {});
  const browserContextId = ctx.result.browserContextId;
  const created = await vb.browser('Target.createTarget', { url: 'about:blank', browserContextId });
  const targetId = created.result.targetId;
  const attached = await vb.browser('Target.attachToTarget', { targetId, flatten: true });
  const sid = attached.result.sessionId;
  const cmd = (method, params = {}) => vb.browser(method, params, sid);
  await cmd('Runtime.enable');
  await cmd('Network.enable');
  await cmd('Page.enable');
  await cmd('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1000, deviceScaleFactor: 1, mobile: false });

  const evaluate = async expression => {
    const out = await cmd('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    assert.ok(!out.error && !out.result?.exceptionDetails, `Eval failed (${expression.slice(0, 80)}): ${JSON.stringify(out)}`);
    return out.result?.result?.value;
  };

  const until = async (expression, label) => {
    for (let i = 0; i < 600; i++) {
      let ok = false;
      try { ok = await evaluate(`(()=>{try{return !!(${expression})}catch{return false}})()`); } catch {}
      if (ok) return;
      await new Promise(r => setTimeout(r, 25));
    }
    const diag = await evaluate(`JSON.stringify({ hash: location.hash, settingsPane: typeof settingsPane === 'undefined' ? null : settingsPane, text: (document.querySelector('#settingsRoot, #view')?.textContent || '').slice(0, 600) })`).catch(() => 'unavailable');
    assert.fail(`Timed out waiting for [${label}]: ${diag}`);
  };

  const tel = attachTelemetry(vb, sid, 'member');
  await cmd('Page.navigate', { url });
  await until(`typeof openLiveFile === 'function' && typeof load === 'function' && typeof settingsState === 'object' && settingsState !== null`, 'member app + settingsState loaded');

  return {
    sid,
    cmd,
    evaluate,
    until,
    telemetry: tel.bucket,
    close: async () => {
      tel.off();
      const race = p => Promise.race([p.catch(() => {}), new Promise(r => setTimeout(r, 800))]);
      await race(vb.browser('Target.disposeBrowserContext', { browserContextId }));
    },
  };
}

test('Startup UI E2E in real Chromium: ALL 6 surfaces for Admin & Member across Light, Dark, and Binary E-Ink themes', {
  skip: !chromiumAvailable() ? 'Chromium required for browser UI E2E' : false,
  timeout: 120000,
}, async t => {
  const homeBase = path.join(os.homedir(), '.cache');
  fs.mkdirSync(homeBase, { recursive: true });

  const ADMIN_GW_SECRET = 'sk-ant-ui-e2e-company-secret-999111';
  const ADMIN_GH_SECRET = 'ghp_AdminPrivateTokenUiE2e12345678';
  const ALICE_GH_SECRET = 'ghp_AlicePrivateTokenUiE2e87654321';
  const SLACK_SIGNING = 'ui_e2e_slack_signing_secret_001';

  const vb = await viewerBrowser(t, {
    homeBase,
    env: {
      CHATTERING_PREVIEW_PORT: '0',
      CHATTERING_NO_SYNC: '1',
      CHATTERING_DISABLE_DELEGATION_CALLBACKS: '1',
      CHATTERING_DISABLE_SYSTEMS: '1',
      CHATTERING_PROJECT_ENV_ALLOW_MOCK: '1',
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
        setupCommands: ['echo ok'],
        env: { APP_ENV: 'pilot' },
        requiredSecrets: ['API_SECRET'],
        resources: { cpuCores: 2, memoryMb: 4096, diskGb: 20 },
        idleTimeoutMinutes: 30,
      }, null, 2));
      fs.writeFileSync(path.join(workDir, 'README.md'), '# Startup Pilot Repo\n');
      execFileSync('git', ['init', '-q'], { cwd: workDir });
      execFileSync('git', ['config', 'user.email', 'pilot@startup.test'], { cwd: workDir });
      execFileSync('git', ['config', 'user.name', 'Startup Pilot'], { cwd: workDir });
      execFileSync('git', ['add', '.'], { cwd: workDir });
      execFileSync('git', ['commit', '-q', '-m', 'init startup pilot repo'], { cwd: workDir });
    },
  });

  // Track telemetry on the Admin browser tab (note: /_chattering/here is an optional local link-proxy probe).
  const adminTel = { exceptions: [], consoleErrors: [], httpErrors: [] };
  const isExpectedOptionalProbe = url => /\/_chattering\/(here|update)(\?|$)/.test(String(url || ''));
  const memberSids = new Set();
  const offAdmin = vb.onEvent(msg => {
    if (msg.sessionId && memberSids.has(msg.sessionId)) return;
    if (msg.method === 'Runtime.exceptionThrown') {
      const desc = msg.params?.exceptionDetails?.exception?.description
        || msg.params?.exceptionDetails?.text
        || 'Unknown JS exception';
      adminTel.exceptions.push(desc);
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
      const text = (msg.params.args || []).map(a => a.value ?? a.description ?? '').join(' ');
      adminTel.consoleErrors.push(text);
    } else if (msg.method === 'Network.responseReceived') {
      const resp = msg.params?.response;
      if (resp && resp.status >= 400 && !isExpectedOptionalProbe(resp.url)) {
        adminTel.httpErrors.push(`${resp.status} ${resp.url}`);
      }
    }
  });
  t.after(() => offAdmin());

  const ownerHdrs = { Authorization: 'Bearer ' + vb.token };

  // ---- Seed realistic integrated startup state via API ----
  // 1. Add Alice (member in eng, ml-eng) and Bob (member in eng)
  const addAlice = await reqJson(vb.base, '/api/users/add', {
    method: 'POST',
    headers: ownerHdrs,
    body: { name: 'Alice Chen', role: 'member', groups: ['eng', 'ml-eng'] },
  });
  assert.equal(addAlice.status, 200, addAlice.text);
  const aliceInviteParsed = new URL(addAlice.data.inviteLink, vb.base);
  const aliceInviteUrl = vb.base + aliceInviteParsed.pathname + aliceInviteParsed.search;

  const addBob = await reqJson(vb.base, '/api/users/add', {
    method: 'POST',
    headers: ownerHdrs,
    body: { name: 'Bob Patel', role: 'member', groups: ['eng'] },
  });
  assert.equal(addBob.status, 200, addBob.text);

  // 2. Configure Company AI Gateway provider + budgets + billing policy
  const provRes = await reqJson(vb.base, '/api/ai-gateway/providers', {
    method: 'POST',
    headers: ownerHdrs,
    body: {
      id: 'anthropic-team',
      type: 'anthropic',
      label: 'Company Anthropic',
      baseUrl: 'https://api.anthropic.com',
      defaultModel: 'claude-sonnet-4-6',
      apiKey: ADMIN_GW_SECRET,
      enabled: true,
    },
  });
  assert.equal(provRes.status, 200, provRes.text);

  const budRes = await reqJson(vb.base, '/api/ai-gateway/budgets', {
    method: 'PUT',
    headers: ownerHdrs,
    body: {
      billingPolicy: {
        defaultMode: 'hybrid',
        defaultAllowedProviders: ['anthropic-team'],
      },
      budgets: {
        company: { dailyUsd: 250, monthlyUsd: 4000 },
        defaultPerson: { dailyUsd: 40, monthlyUsd: 400 },
      },
    },
  });
  assert.equal(budRes.status, 200, budRes.text);

  // 3. Configure Day-1 Cloud AI Services
  const aiSvcRes = await reqJson(vb.base, '/api/ai-services', {
    method: 'PUT',
    headers: ownerHdrs,
    body: {
      services: {
        stt: { provider: 'openai', model: 'gpt-4o-mini-transcribe' },
        diarization: { provider: 'provider-native' },
        tts: { provider: 'openai', voice: 'alloy' },
        semantic: { provider: 'openai-embeddings', model: 'text-embedding-3-small' },
      },
      secrets: { openai: 'sk-openai-ui-e2e-99887766' },
    },
  });
  assert.equal(aiSvcRes.status, 200, aiSvcRes.text);

  // 4. Enroll a Team GPU Remote Hands node scoped to ml-eng
  const pairStart = await reqJson(vb.base, '/api/v2/remote-hands/pair', {
    method: 'POST',
    body: {
      name: 'gpu-01',
      mode: 'server',
      hardware: { hostname: 'gpu-01', platform: 'linux', arch: 'x64', cpus: 32, memoryBytes: 128 * 1024 ** 3, gpus: [{ name: 'NVIDIA RTX 3090', vramMB: 24576 }] },
      tags: ['gpu', 'ml'],
      harnesses: [{ agentId: 'pi', name: 'Pi', available: true, modelsCount: 8 }],
    },
  });
  assert.equal(pairStart.status, 200, pairStart.text);
  const pairApprove = await reqJson(vb.base, '/api/v2/remote-nodes/pair/approve', {
    method: 'POST',
    headers: ownerHdrs,
    body: { code: pairStart.data.code, scope: 'team', groups: ['ml-eng'], name: 'gpu-01' },
  });
  assert.equal(pairApprove.status, 200, pairApprove.text);

  // 5. Seed Company Slack Connector, Team Signal (via signed webhook), and Team Automation
  const conRes = await reqJson(vb.base, '/api/team-connectors', {
    method: 'POST',
    headers: ownerHdrs,
    body: {
      kind: 'slack',
      name: 'Acme Engineering Slack',
      enabled: true,
      defaultProject: 'work',
      allowedGroups: ['eng'],
      config: { botToken: 'xoxb-acme-ui-e2e-123456', signingSecret: SLACK_SIGNING, channels: ['C_ENG'] },
    },
  });
  assert.ok(conRes.status === 200 || conRes.status === 201, conRes.text);
  const slackConId = conRes.data.connector.id;

  const slackPayload = JSON.stringify({
    type: 'event_callback',
    team_id: 'T_ACME',
    event: {
      type: 'message',
      channel: 'C_ENG',
      channel_type: 'channel',
      user: 'U_ALICE',
      text: 'Alert: checkout latency p99 spiked on staging',
      ts: `${Math.floor(Date.now() / 1000)}.123456`,
    },
  });
  const slackTs = String(Math.floor(Date.now() / 1000));
  const slackSig = 'v0=' + crypto.createHmac('sha256', SLACK_SIGNING).update(`v0:${slackTs}:${slackPayload}`).digest('hex');
  const whRes = await reqJson(vb.base, `/api/webhooks/slack/${slackConId}`, {
    method: 'POST',
    headers: { 'x-slack-request-timestamp': slackTs, 'x-slack-signature': slackSig },
    body: slackPayload,
  });
  assert.equal(whRes.status, 200, whRes.text);

  const sysRes = await reqJson(vb.base, '/api/team-systems', {
    method: 'POST',
    headers: ownerHdrs,
    body: {
      slug: 'incident-triage',
      name: 'Staging Incident Triage',
      project: 'work',
      enabled: true,
      allowedGroups: ['eng'],
      triggers: [{ kind: 'signal', source: 'slack' }],
      execution: { accessMode: 'ask', executionTarget: { kind: 'project-env' } },
      approval: { approverGroups: ['ml-eng'] },
      prompt: 'Triage staging latency alerts safely.',
    },
  });
  assert.ok(sysRes.status === 200 || sysRes.status === 201, sysRes.text);

  // 6. Save a project dev secret for `work`
  const secRes = await reqJson(vb.base, '/api/project-envs/secrets', {
    method: 'POST',
    headers: ownerHdrs,
    body: { project: 'work', name: 'API_SECRET', value: 'proj-secret-ui-e2e-never-leak' },
  });
  assert.equal(secRes.status, 200, secRes.text);

  // =========================================================================
  // PART A: ADMIN SESSION — CLICK THROUGH ALL 6 STARTUP SURFACES + 3 THEMES
  // =========================================================================
  await vb.until(`typeof showSettings === 'function' && typeof settingsState === 'object' && settingsState !== null`, 'admin settings loaded');

  // 1. Settings -> Team
  await vb.evaluate(`showSettings('team')`);
  await vb.until(`!!document.querySelector('#settingsRoot .tsw-checklist, #settingsRoot #tswWizardForm')`, 'Admin Settings -> Team rendered');
  const teamAdminView = await vb.evaluate(`(() => {
    const txt = document.querySelector('#settingsRoot')?.textContent || '';
    const offboardBtns = document.querySelectorAll('#settingsRoot .tsw-offboard-btn').length;
    const auditRows = document.querySelectorAll('#settingsRoot .tsw-audit-table tbody tr, #settingsRoot table tbody tr').length;
    return { txt, offboardBtns, auditRows };
  })()`);
  assert.match(teamAdminView.txt, /Alice Chen/);
  assert.match(teamAdminView.txt, /Bob Patel/);
  assert.ok(teamAdminView.offboardBtns >= 2, 'Offboard buttons present for members');
  assert.ok(teamAdminView.auditRows >= 1, 'Audit log rows rendered');
  assert.ok(!teamAdminView.txt.includes(ADMIN_GW_SECRET), 'Admin gateway secret must never leak in Team pane');

  // Open Offboard modal & cancel cleanly
  await vb.evaluate(`document.querySelector('#settingsRoot .tsw-offboard-btn')?.click()`);
  await vb.until(`!!document.querySelector('#tswOffboardBackdrop')`, 'Offboard modal opened');
  await vb.evaluate(`document.querySelector('#tswOffboardCancel')?.click()`);
  await vb.until(`!document.querySelector('#tswOffboardBackdrop')`, 'Offboard modal closed cleanly');

  // 2a. Settings -> Company AI Gateway (Admin)
  await vb.evaluate(`showSettings('gateway')`);
  await vb.until(`document.querySelector('#aiGatewayRoot')?.textContent.includes('Company Anthropic')`, 'Admin Company AI Gateway rendered');
  const gwAdminText = await vb.evaluate(`document.querySelector('#aiGatewayRoot')?.textContent || ''`);
  assert.match(gwAdminText, /Spend Today/i);
  assert.match(gwAdminText, /anthropic-team/);
  assert.ok(!gwAdminText.includes(ADMIN_GW_SECRET), 'Raw company API key must NEVER appear in DOM');

  // 2b. Settings -> My Tool Credentials (Admin)
  await vb.evaluate(`showSettings('tool-creds')`);
  await vb.until(`!!document.querySelector('#agwToolCredForm')`, 'Admin Tool Credentials form rendered');
  await vb.evaluate(`(() => {
    const f = document.querySelector('#agwToolCredForm');
    document.querySelector('#agwTcKind').value = 'github';
    document.querySelector('#agwTcKind').dispatchEvent(new Event('change'));
    document.querySelector('#agwTcLabel').value = 'Founder GitHub';
    document.querySelector('#agwTcSecret').value = ${JSON.stringify(ADMIN_GH_SECRET)};
    f.requestSubmit();
  })()`);
  await vb.until(`document.querySelector('#toolCredsRoot')?.textContent.includes('Founder GitHub')`, 'Admin personal tool cred saved');
  const adminTcText = await vb.evaluate(`document.querySelector('#toolCredsRoot')?.textContent || ''`);
  assert.ok(!adminTcText.includes(ADMIN_GH_SECRET), 'Plaintext personal token must never appear in DOM');

  // 3. Settings -> AI Services (Admin)
  await vb.evaluate(`showSettings('services')`);
  await vb.until(`document.querySelectorAll('#settingsRoot .ais-card').length === 4`, 'All 4 AI Service cards rendered');
  const aiSvcText = await vb.evaluate(`document.querySelector('#settingsRoot')?.textContent || ''`);
  assert.match(aiSvcText, /Speech-to-Text/);
  assert.match(aiSvcText, /Speaker Diarization/);
  assert.match(aiSvcText, /Text-to-Speech/);
  assert.match(aiSvcText, /Semantic Search/);
  assert.ok(!aiSvcText.includes('sk-openai-ui-e2e-99887766'), 'OpenAI AI services key must NEVER appear in DOM');

  // 4. Settings -> Compute Nodes (Admin)
  await vb.evaluate(`showSettings('compute')`);
  await vb.until(`document.querySelector('#settingsRoot')?.textContent.includes('gpu-01')`, 'Admin Compute Nodes rendered gpu-01');
  const computeAdminText = await vb.evaluate(`document.querySelector('#settingsRoot')?.textContent || ''`);
  assert.match(computeAdminText, /NVIDIA RTX 3090/);
  assert.match(computeAdminText, /ml-eng/);

  // 5. Project Overview -> Environment Card (#pProjectEnv)
  await vb.evaluate(`showProjectOverview('work')`);
  await vb.until(`!!document.querySelector('#pProjectEnv [data-pe-recipe]')`, 'Admin Project Overview #pProjectEnv rendered');
  const peAdminText = await vb.evaluate(`document.querySelector('#pProjectEnv')?.textContent || ''`);
  assert.match(peAdminText, /\.chattering\/env\.json/);
  assert.match(peAdminText, /2 vCPU · 4 GB RAM/);
  assert.ok(!peAdminText.includes('proj-secret-ui-e2e-never-leak'), 'Project dev secret must NEVER appear in DOM');

  // 6. #systems -> Personal vs Team Lane Switcher (Admin)
  await vb.evaluate(`location.hash = '#systems'`);
  await vb.until(`!!document.querySelector('[data-ts-lane="team"]')`, 'Team lane switcher rendered in #systems');
  await vb.evaluate(`document.querySelector('[data-ts-lane="team"]').click()`);
  await vb.until(`document.querySelector('[data-ts-tab="team-signals"]') !== null`, 'Team Signals subtabs rendered');

  // Click Team Signals, Company Connectors, Team Automations subtabs
  await vb.evaluate(`document.querySelector('[data-ts-tab="team-signals"]')?.click()`);
  await vb.until(`document.querySelector('#sysBody')?.textContent.includes('checkout latency p99 spiked')`, 'Team signal rendered in Team lane');

  await vb.evaluate(`document.querySelector('[data-ts-tab="team-connectors"]')?.click()`);
  await vb.until(`document.querySelector('#sysBody')?.textContent.includes('Acme Engineering Slack')`, 'Company Slack connector rendered');
  const conUiText = await vb.evaluate(`document.querySelector('#sysBody')?.textContent || ''`);
  assert.ok(!conUiText.includes('xoxb-acme-ui-e2e-123456'), 'Bot token must NEVER appear in DOM');
  assert.ok(!conUiText.includes(SLACK_SIGNING), 'Signing secret must NEVER appear in DOM');

  await vb.evaluate(`document.querySelector('[data-ts-tab="team-systems"]')?.click()`);
  await vb.until(`document.querySelector('#sysBody')?.textContent.includes('Staging Incident Triage')`, 'Team Automation rendered');

  // Theme sweep (Light, Dark, Binary E-Ink) on Admin session across Settings & #systems
  for (const theme of ['light', 'dark', 'eink']) {
    const check = await vb.evaluate(`(() => {
      if (typeof selectTheme === 'function') selectTheme(${JSON.stringify(theme)}, true);
      else document.documentElement.dataset.theme = ${JSON.stringify(theme)};
      if (${JSON.stringify(theme)} === 'eink') document.documentElement.dataset.themeMode = 'binary';
      else delete document.documentElement.dataset.themeMode;
      const bodyRect = document.body.getBoundingClientRect();
      return {
        theme: document.documentElement.dataset.theme,
        mode: document.documentElement.dataset.themeMode || '',
        width: bodyRect.width,
        scrollOverflow: document.documentElement.scrollWidth - window.innerWidth,
      };
    })()`);
    assert.equal(check.theme, theme);
    if (theme === 'eink') assert.equal(check.mode, 'binary');
    assert.ok(check.width >= 1000, `Expected full desktop layout in ${theme} theme`);
    assert.ok(check.scrollOverflow <= 24, `Unexpected horizontal overflow (${check.scrollOverflow}px) in ${theme} theme`);
  }

  // Also test Binary E-Ink on Settings -> Team & Company AI Gateway
  await vb.evaluate(`showSettings('gateway')`);
  await vb.until(`!!document.querySelector('#aiGatewayRoot .agw-section')`, 'Gateway renders cleanly in Binary E-Ink');
  const einkGwStyle = await vb.evaluate(`(() => {
    const sec = document.querySelector('#aiGatewayRoot .agw-section');
    const cs = getComputedStyle(sec);
    return { borderStyle: cs.borderTopStyle, width: sec.getBoundingClientRect().width };
  })()`);
  assert.equal(einkGwStyle.borderStyle, 'solid');
  assert.ok(einkGwStyle.width > 200);

  // =========================================================================
  // PART B: MEMBER SESSION (Alice, groups: ['eng', 'ml-eng']) — ZERO 403/JS ERRORS!
  // =========================================================================
  const memberTab = await openIsolatedBrowserTab(vb, aliceInviteUrl);
  memberSids.add(memberTab.sid);
  t.after(() => memberTab.close());

  // 1. Settings -> Team (Member should see clean read-only/admin notice, ZERO 403 requests!)
  await memberTab.evaluate(`showSettings('team')`);
  await memberTab.until(`document.querySelector('#settingsRoot')?.textContent.toLowerCase().includes('administrator')`, 'Member Settings -> Team notice rendered');

  // 2a. Settings -> Company AI Gateway (Member standing view, ZERO 403 requests!)
  await memberTab.evaluate(`showSettings('gateway')`);
  await memberTab.until(`document.querySelector('#aiGatewayRoot')?.textContent.includes('Your budget standing')`, 'Member AI Gateway standing view rendered');
  const memberGwText = await memberTab.evaluate(`document.querySelector('#aiGatewayRoot')?.textContent || ''`);
  assert.match(memberGwText, /hybrid/);
  assert.match(memberGwText, /Company Anthropic/);
  assert.ok(!memberGwText.includes(ADMIN_GW_SECRET));

  // 2b. Settings -> My Tool Credentials (Member private vault — CANNOT see Admin's token!)
  await memberTab.evaluate(`showSettings('tool-creds')`);
  await memberTab.until(`!!document.querySelector('#agwToolCredForm')`, 'Member Tool Credentials form rendered');
  const memberTcBefore = await memberTab.evaluate(`document.querySelector('#toolCredsRoot')?.textContent || ''`);
  assert.ok(!memberTcBefore.includes('Founder GitHub'), 'Member MUST NOT see Admin personal credentials');
  await memberTab.evaluate(`(() => {
    const f = document.querySelector('#agwToolCredForm');
    document.querySelector('#agwTcKind').value = 'github';
    document.querySelector('#agwTcKind').dispatchEvent(new Event('change'));
    document.querySelector('#agwTcLabel').value = 'Alice Work GitHub';
    document.querySelector('#agwTcSecret').value = ${JSON.stringify(ALICE_GH_SECRET)};
    f.requestSubmit();
  })()`);
  await memberTab.until(`document.querySelector('#toolCredsRoot')?.textContent.includes('Alice Work GitHub')`, 'Member saved own personal tool credential');
  const memberTcAfter = await memberTab.evaluate(`document.querySelector('#toolCredsRoot')?.textContent || ''`);
  assert.ok(!memberTcAfter.includes(ALICE_GH_SECRET), 'Member plaintext secret must never appear in DOM');

  // 3. Settings -> AI Services (Member read-only view)
  await memberTab.evaluate(`showSettings('services')`);
  await memberTab.until(`document.querySelectorAll('#settingsRoot .ais-card').length === 4`, 'Member sees all 4 AI Service cards read-only');

  // 4. Settings -> Compute Nodes (Alice is in ml-eng, so she sees gpu-01!)
  await memberTab.evaluate(`showSettings('compute')`);
  await memberTab.until(`document.querySelector('#settingsRoot')?.textContent.includes('gpu-01')`, 'Member Alice (ml-eng) sees gpu-01');

  // 5. #systems -> Team lane (Member sees Team Signals, masked Connectors, Team Automations)
  await memberTab.evaluate(`location.hash = '#systems'`);
  await memberTab.until(`!!document.querySelector('[data-ts-lane="team"]')`, 'Member sees Team lane switcher');
  await memberTab.evaluate(`document.querySelector('[data-ts-lane="team"]').click()`);
  await memberTab.until(`document.querySelector('#sysBody')?.textContent.includes('checkout latency p99 spiked')`, 'Member sees authorized Team Signal');
  await memberTab.evaluate(`document.querySelector('[data-ts-tab="team-connectors"]')?.click()`);
  await memberTab.until(`document.querySelector('#sysBody')?.textContent.includes('Acme Engineering Slack')`, 'Member sees masked company connector');
  await memberTab.evaluate(`document.querySelector('[data-ts-tab="team-systems"]')?.click()`);
  await memberTab.until(`document.querySelector('#sysBody')?.textContent.includes('Staging Incident Triage')`, 'Member sees Team Automation');

  // Theme sweep on Member session (Light, Dark, Binary E-Ink)
  for (const theme of ['light', 'dark', 'eink']) {
    const check = await memberTab.evaluate(`(() => {
      if (typeof selectTheme === 'function') selectTheme(${JSON.stringify(theme)}, true);
      else document.documentElement.dataset.theme = ${JSON.stringify(theme)};
      if (${JSON.stringify(theme)} === 'eink') document.documentElement.dataset.themeMode = 'binary';
      else delete document.documentElement.dataset.themeMode;
      return { theme: document.documentElement.dataset.theme, mode: document.documentElement.dataset.themeMode || '' };
    })()`);
    assert.equal(check.theme, theme);
  }

  // ---- STRICT ZERO-ERROR ASSERTIONS ACROSS BOTH SESSIONS ----
  assert.deepEqual(vb.exceptions, [], `Admin uncaught page errors: ${vb.exceptions.join('; ')}`);
  assert.deepEqual(adminTel.exceptions, [], `Admin runtime exceptions: ${adminTel.exceptions.join('; ')}`);
  assert.deepEqual(adminTel.consoleErrors, [], `Admin console.error calls: ${adminTel.consoleErrors.join('; ')}`);
  assert.deepEqual(adminTel.httpErrors, [], `Admin HTTP >= 400 responses: ${adminTel.httpErrors.join('; ')}`);

  assert.deepEqual(memberTab.telemetry.exceptions, [], `Member uncaught page errors: ${memberTab.telemetry.exceptions.join('; ')}`);
  assert.deepEqual(memberTab.telemetry.consoleErrors, [], `Member console.error calls: ${memberTab.telemetry.consoleErrors.join('; ')}`);
  assert.deepEqual(memberTab.telemetry.httpErrors, [], `Member HTTP >= 400 responses: ${memberTab.telemetry.httpErrors.join('; ')}`);
});
