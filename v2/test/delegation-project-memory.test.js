'use strict';
// End-to-end test suite for automatic Project Memory injection across:
//   1. `core` vs `full` vs `none` assembly profile & tiny-window re-fitting
//   2. Real git worktree project-memory resolution in `v2/hands/files.js`
//   3. Universal cross-harness delegations (`POST /api/v2/delegations` via `v1-bridge.js` & `server.js`):
//      default `core`, explicit `full` / `none`, invalid mode 400, shared prompt-cache prefix
//      across parallel siblings, Turn 2 non-duplication, cross-harness `delegate_send` handoff
//      carry-over, clean `delegate_read` (no 40KB echo), recursive grandchild inheritance,
//      and cross-project delegation isolation (no parent focusArea leak!)
//   4. Real stdio MCP server (`harness/terminal/chattering-mcp.js`) `project_memory` schema & forwarding
//   5. Universal Goals & Autoresearch (`GoalManager`) competitors in isolated git worktrees,
//      independent read-only judges, and crossover synthesis workers
//   6. `sendProgrammatic` (new conversation auto-injection vs existing conversation follow-up)
//      and multi-user / guest project-memory visibility boundaries.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, execFileSync } = require('node:child_process');

const {
  PROJECT_MEMORY_MODES,
  normalizeProjectMemoryMode,
  assembleProjectMemory,
  fitProjectMemoryPart,
} = require('../protocol/project-memory.js');
const { makeAdapterDescriptor, capabilitySupported } = require('../protocol/schema.js');
const files = require('../hands/files.js');
const goalHands = require('../hands/goals.js');
const { MasterNotebook } = require('../brain/notebook.js');
const { AgentCoordinator } = require('../brain/coordinator.js');
const { DelegationManager } = require('../brain/delegation-manager.js');
const { createV2Server } = require('../brain/server.js');
const { createV2Bridge } = require('../brain/v1-bridge.js');

const ROOT = path.resolve(__dirname, '..', '..');

function makeQuote(idx, tierTag, bodyLen = 700) {
  const filler = `detail-${tierTag}-${idx} `.repeat(Math.ceil(bodyLen / 20)).slice(0, bodyLen);
  return [
    `#### 2026-10-${String(1 + (idx % 28)).padStart(2, '0')} — Quote #${idx} (${tierTag})`,
    '',
    `- **Kind:** principle · **Force:** ? · **Weighing:** Important ${tierTag} item #${idx}.`,
    `- **Session:** \`pi:sess-${idx}.jsonl\` · message #${idx}`,
    '',
    `> VERBATIM_${tierTag.toUpperCase()}_${idx}: ${filler} END_QUOTE_${idx}.`,
  ].join('\n');
}

function makeIntentWithEvidence({ coreN = 35, standingN = 45 } = {}) {
  const synth = [
    '# Deep project intent: alpha-app',
    '',
    '## Core intent',
    '',
    'CORE_INTENT_MARKER: Build a reliable local-first workspace.',
    '',
    '## Durable principles',
    '',
    '- PRINCIPLE_MARKER: Fix root causes structurally; state trade-offs explicitly.',
  ].join('\n');
  const coreQuotes = Array.from({ length: coreN }, (_, i) => makeQuote(i, 'core', 650));
  const standingQuotes = Array.from({ length: standingN }, (_, i) => makeQuote(i, 'standing', 600));
  return [
    synth,
    '',
    '## Intent evidence',
    '',
    'Verbatim user quotes across project span.',
    '',
    '### Core drives',
    '',
    coreQuotes.join('\n\n'),
    '',
    '### Standing directions',
    '',
    standingQuotes.join('\n\n'),
  ].join('\n');
}

function makeCatalog() {
  return [
    makeAdapterDescriptor({
      id: 'agy',
      name: 'Antigravity',
      account: 'default',
      accountLabel: 'Antigravity',
      available: true,
      defaultModelId: 'gemini-4-neon',
      models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', contextWindow: 512000 }],
      capabilities: { look: capabilitySupported(), ask: capabilitySupported(), full: capabilitySupported() },
    }),
    makeAdapterDescriptor({
      id: 'claude',
      name: 'Claude Code',
      account: 'default',
      accountLabel: 'Claude Code',
      available: true,
      defaultModelId: 'claude-opus-4-6',
      models: [{ id: 'claude-opus-4-6', label: 'Claude Opus 4.6', contextWindow: 200000 }],
      capabilities: { look: capabilitySupported(), ask: capabilitySupported(), full: capabilitySupported() },
    }),
    makeAdapterDescriptor({
      id: 'codex',
      name: 'Codex',
      account: 'default',
      accountLabel: 'Codex',
      available: true,
      defaultModelId: 'gpt-5.4',
      models: [{ id: 'gpt-5.4', label: 'GPT-5.4', contextWindow: 272000 }],
      capabilities: { look: capabilitySupported(), ask: capabilitySupported(), full: capabilitySupported() },
    }),
    makeAdapterDescriptor({
      id: 'pi',
      name: 'Pi',
      account: 'default',
      accountLabel: 'Pi',
      available: true,
      defaultModelId: 'anthropic/claude-sonnet-4-5',
      models: [{ id: 'anthropic/claude-sonnet-4-5', label: 'Sonnet 4.5', contextWindow: 200000 }],
      capabilities: { look: capabilitySupported(), ask: capabilitySupported(), full: capabilitySupported() },
    }),
  ];
}

function initGitRepo(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# Repo Rules\nBASE_AGENTS_RULE: always run tests.\n');
  fs.writeFileSync(path.join(dir, 'score.json'), JSON.stringify({ value: 10 }) + '\n');
  fs.writeFileSync(path.join(dir, 'bench.js'), "console.log('metric: 42');\n");
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@chattering.local'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Chattering Test'], { cwd: dir });
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
}

test('core profile omits raw Intent evidence while preserving all core docs + area docs + rules and survives small-window refit', () => {
  assert.deepEqual(PROJECT_MEMORY_MODES, ['core', 'full', 'none']);
  assert.equal(normalizeProjectMemoryMode(undefined), 'core');
  assert.equal(normalizeProjectMemoryMode(''), 'core');
  assert.equal(normalizeProjectMemoryMode('core'), 'core');
  assert.equal(normalizeProjectMemoryMode('FULL'), 'full');
  assert.equal(normalizeProjectMemoryMode('none'), 'none');
  assert.equal(normalizeProjectMemoryMode(false), 'none');
  assert.equal(normalizeProjectMemoryMode('off'), 'none');
  assert.equal(normalizeProjectMemoryMode('invalid-mode'), null);

  const intentText = makeIntentWithEvidence({ coreN: 40, standingN: 50 });
  const baseArgs = {
    projectName: 'alpha-app',
    areaName: 'v2/brain',
    areaDocs: [
      { kind: 'overview', text: '# Area overview\nAREA_OVERVIEW_MARKER', path: '/notes/alpha/areas/v2/overview.md' },
      { kind: 'intent', text: '# Area intent\nAREA_INTENT_MARKER', path: '/notes/alpha/areas/v2/intent.md' },
    ],
    hubDocs: [
      { kind: 'overview', text: '# Overview\nPROJECT_OVERVIEW_MARKER', path: '/notes/alpha/overview.md' },
      { kind: 'intent', text: intentText, path: '/notes/alpha/intent.md' },
      { kind: 'environment', text: '# Env\nENV_COMMAND_MARKER: node --test', path: '/notes/alpha/environment.md' },
      { kind: 'status', text: '# Status\nSTATUS_TODO_MARKER: ship delegation memory', path: '/notes/alpha/status.md' },
    ],
    localRules: [
      { name: 'AGENTS.md', text: '# Rules\nAGENTS_RULE_MARKER: design/106', path: '/repo/AGENTS.md' },
    ],
  };

  const full = assembleProjectMemory({ ...baseArgs, includeEvidence: true });
  const core = assembleProjectMemory({ ...baseArgs, includeEvidence: false });

  assert.equal(full.profile, 'full');
  assert.ok(full.text.includes('VERBATIM_CORE_0:'), 'full profile includes verbatim quotes');
  assert.ok(full.charCount > 60000);

  assert.equal(core.profile, 'core');
  assert.ok(core.charCount < 10000, `core profile stays compact (got ${core.charCount} chars)`);
  assert.ok(core.text.includes('AREA_OVERVIEW_MARKER'));
  assert.ok(core.text.includes('AREA_INTENT_MARKER'));
  assert.ok(core.text.includes('PROJECT_OVERVIEW_MARKER'));
  assert.ok(core.text.includes('CORE_INTENT_MARKER'));
  assert.ok(core.text.includes('PRINCIPLE_MARKER'));
  assert.ok(core.text.includes('ENV_COMMAND_MARKER: node --test'));
  assert.ok(core.text.includes('STATUS_TODO_MARKER: ship delegation memory'));
  assert.ok(core.text.includes('AGENTS_RULE_MARKER: design/106'));
  assert.equal(core.text.includes('VERBATIM_CORE_0:'), false, 'core profile must exclude verbatim evidence quotes');
  assert.equal(core.text.includes('VERBATIM_STANDING_0:'), false);
  assert.match(core.text, /Project memory \(core\): omitted 90 verbatim intent evidence quotes/);
  assert.match(core.text, /records_search.*alpha-app/);
  assert.match(core.text, /\/notes\/alpha\/intent\.md/);
  assert.equal(core.omitted.evidenceQuotesIncluded, 0);
  assert.equal(core.omitted.evidenceQuotesTotal, 90);
  assert.equal(core.omitted.evidenceQuotesOmitted, 90);
  assert.equal(core.omitted.reason, 'core-profile');

  // Re-fitting a core part with a huge environment doc for a tiny window keeps profile='core' and retrieval pointer!
  const bigCore = assembleProjectMemory({
    ...baseArgs,
    hubDocs: [
      ...baseArgs.hubDocs.filter(d => d.kind !== 'environment'),
      { kind: 'environment', text: '# Env\n' + 'ENV_DETAIL_LINE\n\n'.repeat(1200), path: '/notes/alpha/environment.md' },
    ],
    includeEvidence: false,
  });
  const refit = fitProjectMemoryPart(bigCore, 12000);
  assert.equal(refit.profile, 'core');
  assert.ok(refit.charCount <= 12000);
  assert.ok(refit.text.includes('PROJECT_OVERVIEW_MARKER'));
  assert.ok(refit.text.includes('AGENTS_RULE_MARKER: design/106'));
  assert.match(refit.text, /Project memory \(core\): omitted 90 verbatim intent evidence quotes/);
  assert.match(refit.text, /records_search.*alpha-app/);
  assert.equal(refit.omitted.evidenceQuotesOmitted, 90);
});

test('files.loadProjectMemory resolves main repo memory from detached git worktrees and respects includeEvidence=false', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-wt-pm-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const repoDir = path.join(tmp, 'Projects', 'alpha-app');
  const notesDir = path.join(tmp, 'notes', 'chattering');
  const memDir = path.join(notesDir, 'projects', 'alpha-app-1234abcd');
  fs.mkdirSync(memDir, { recursive: true });
  initGitRepo(repoDir);

  fs.writeFileSync(path.join(memDir, 'overview.md'), '# Overview\nWORKTREE_HUB_OVERVIEW');
  fs.writeFileSync(path.join(memDir, 'intent.md'), makeIntentWithEvidence({ coreN: 15, standingN: 15 }));
  fs.writeFileSync(path.join(memDir, 'environment.md'), '# Env\nWORKTREE_HUB_ENV');
  fs.writeFileSync(path.join(memDir, 'status.md'), '# Status\nWORKTREE_HUB_STATUS');

  // Create a real detached git worktree under a cache folder whose basename is NOT the repo name
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim();
  const wtDir = path.join(tmp, '.cache', 'chattering', 'goal-worktrees', 'goal_xyz', 'att_999');
  fs.mkdirSync(path.dirname(wtDir), { recursive: true });
  execFileSync('git', ['worktree', 'add', '--detach', wtDir, head], { cwd: repoDir, stdio: 'ignore' });
  t.after(() => {
    try { execFileSync('git', ['worktree', 'remove', '--force', wtDir], { cwd: repoDir, stdio: 'ignore' }); } catch {}
  });
  // Modify AGENTS.md inside the worktree to confirm local rules come from the worktree itself
  fs.writeFileSync(path.join(wtDir, 'AGENTS.md'), '# Worktree Rules\nWORKTREE_LOCAL_RULE_EDITED\n');

  const env = { ...process.env, HOME: tmp, CHATTERING_NOTES_DIR: notesDir, CHATTERING_PROJECTS_DIR: path.join(tmp, 'Projects') };
  const mem = await files.loadProjectMemory(wtDir, env, { includeEvidence: false });

  assert.ok(mem, 'memory loaded for detached worktree');
  assert.equal(mem.projectName, 'alpha-app');
  assert.equal(mem.profile, 'core');
  assert.ok(mem.text.includes('WORKTREE_HUB_OVERVIEW'));
  assert.ok(mem.text.includes('CORE_INTENT_MARKER'));
  assert.ok(mem.text.includes('WORKTREE_HUB_ENV'));
  assert.ok(mem.text.includes('WORKTREE_HUB_STATUS'));
  assert.ok(mem.text.includes('WORKTREE_LOCAL_RULE_EDITED'));
  assert.equal(mem.text.includes('VERBATIM_CORE_0:'), false, 'no raw evidence quotes in core profile');
});

test('Universal Delegation (v1-bridge + MCP + recursive + cross-project + delegate_send + delegate_read) injects project memory cleanly', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-del-pm-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const alphaDir = path.join(tmp, 'Projects', 'alpha-app');
  const betaDir = path.join(tmp, 'Projects', 'beta-lib');
  fs.mkdirSync(alphaDir, { recursive: true });
  fs.mkdirSync(betaDir, { recursive: true });
  fs.writeFileSync(path.join(alphaDir, 'AGENTS.md'), '# Alpha Rules\nALPHA_LOCAL_RULE\n');
  fs.writeFileSync(path.join(betaDir, 'AGENTS.md'), '# Beta Rules\nBETA_LOCAL_RULE\n');

  const alphaIntent = makeIntentWithEvidence({ coreN: 20, standingN: 20 });
  const catalog = makeCatalog();
  const capturedRuns = [];

  const bridge = createV2Bridge({
    dbPath: ':memory:',
    appDir: ROOT,
    createHost: (_walls, opts = {}) => ({
      async call(op, ...args) {
        if (op === 'discover') return catalog;
        if (op === 'statExternalSession') return { exists: false };
        if (op === 'projectMemory') {
          return files.loadProjectMemory(args[0], { ...process.env, HOME: tmp }, args[1] || {});
        }
        if (op === 'runStart') {
          const spec = args[0];
          capturedRuns.push(spec);
          setTimeout(() => {
            opts.onEvent && opts.onEvent({
              type: 'run_done',
              runId: spec.runId,
              outcome: { status: 'completed', text: `Done (${spec.agentId})`, nativeSessionId: 'ns_' + spec.runId },
            });
          }, 15);
          return { started: true, runId: spec.runId };
        }
        return null;
      },
      stop() {},
    }),
    principalFor: () => ({ id: 'owner', walls: null }),
    resolveProjectName: cwd => {
      if (cwd && cwd.startsWith(alphaDir)) return 'alpha-app';
      if (cwd && cwd.startsWith(betaDir)) return 'beta-lib';
      return '';
    },
    loadSharedProjectMemory: async (_identity, { projectId, area }) => {
      if (projectId === 'alpha-app') {
        return {
          projectName: 'alpha-app',
          areaName: area || null,
          areaDocs: area === 'v2' ? [{ kind: 'intent', text: '# v2 area intent\nALPHA_V2_AREA_MARKER', path: '/notes/alpha/areas/v2/intent.md' }] : [],
          docs: [
            { kind: 'overview', text: '# Alpha Overview\nALPHA_OVERVIEW_MARKER', path: '/notes/alpha/overview.md' },
            { kind: 'intent', text: alphaIntent, path: '/notes/alpha/intent.md' },
            { kind: 'environment', text: '# Alpha Env\nALPHA_ENV_MARKER', path: '/notes/alpha/environment.md' },
            { kind: 'status', text: '# Alpha Status\nALPHA_STATUS_MARKER', path: '/notes/alpha/status.md' },
          ],
        };
      }
      if (projectId === 'beta-lib') {
        return {
          projectName: 'beta-lib',
          areaName: area || null,
          areaDocs: [],
          docs: [
            { kind: 'overview', text: '# Beta Overview\nBETA_OVERVIEW_MARKER', path: '/notes/beta/overview.md' },
            { kind: 'environment', text: '# Beta Env\nBETA_ENV_MARKER', path: '/notes/beta/environment.md' },
          ],
        };
      }
      return null;
    },
  });
  t.after(() => bridge.close());

  const ownerId = { tier: 'owner', user: { id: 'owner', name: 'Maxime' } };
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    bridge.handleRequest(req, res, u, ownerId).then(() => {
      if (!res.writableEnded) { res.writeHead(404); res.end(); }
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => { try { srv.closeAllConnections(); } catch {} srv.close(); });
  const port = srv.address().port;
  const base = `http://127.0.0.1:${port}`;
  const post = (p, body) => fetch(`${base}${p}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

  // Create parent conversation in alpha-app with focusArea='v2'
  const parentConv = bridge.notebook.createConversation({
    title: 'Parent Orchestrator',
    cwd: alphaDir,
    projectId: 'alpha-app',
    ownerId: 'owner',
    meta: { focusArea: 'v2' },
  });

  // 1. Parallel fan-out with default project_memory ("core") -> both siblings share identical <project_memory> prefix BEFORE <!-- chattering-delegation -->!
  const [r1, r2] = await Promise.all([
    post('/api/v2/delegations', {
      parentConversationId: parentConv.id,
      title: 'Worker A',
      role: 'Implementer',
      prompt: 'Implement feature A cleanly.',
      agent: 'claude',
      wait: true,
    }).then(r => r.json()),
    post('/api/v2/delegations', {
      parentConversationId: parentConv.id,
      title: 'Worker B',
      role: 'Reviewer',
      prompt: 'Review feature B cleanly.',
      agent: 'claude',
      wait: true,
    }).then(r => r.json()),
  ]);

  assert.equal(r1.delegation.status, 'completed');
  assert.equal(r2.delegation.status, 'completed');
  assert.equal(r1.childConversation.meta.focusArea, 'v2', 'child inherits focusArea');
  assert.equal(r1.childConversation.meta.delegation.projectMemory, 'core');
  assert.equal(r1.childConversation.meta.delegation.projectMemoryLoaded, true);

  const runA = capturedRuns.find(r => r.conversationId === r1.delegation.childConversationId);
  const runB = capturedRuns.find(r => r.conversationId === r2.delegation.childConversationId);
  assert.ok(runA && runB);
  const memTagEndA = runA.promptText.indexOf('</project_memory>');
  const delTagStartA = runA.promptText.indexOf('<!-- chattering-delegation -->');
  assert.ok(memTagEndA > 0 && memTagEndA < delTagStartA, '<project_memory> precedes per-task delegation header for prompt-cache sharing');
  const prefixA = runA.promptText.slice(0, memTagEndA + '</project_memory>'.length);
  const prefixB = runB.promptText.slice(0, runB.promptText.indexOf('</project_memory>') + '</project_memory>'.length);
  assert.equal(prefixA, prefixB, 'parallel siblings share byte-identical <project_memory> prefix');

  assert.ok(prefixA.includes('ALPHA_V2_AREA_MARKER'));
  assert.ok(prefixA.includes('ALPHA_OVERVIEW_MARKER'));
  assert.ok(prefixA.includes('CORE_INTENT_MARKER'));
  assert.ok(prefixA.includes('ALPHA_ENV_MARKER'));
  assert.ok(prefixA.includes('ALPHA_STATUS_MARKER'));
  assert.ok(prefixA.includes('ALPHA_LOCAL_RULE'));
  assert.equal(prefixA.includes('VERBATIM_CORE_0:'), false, 'default delegation uses core profile (no raw quotes)');
  assert.match(runA.promptText, /Project memory \(core:.*attached above/);

  // 2. Follow-up delegate_send on same harness does NOT re-inject project memory; cross-harness handoff DOES carry it!
  const beforeSendLen = capturedRuns.length;
  const followSame = await post(`/api/v2/delegations/${r1.delegation.id}/send`, {
    message: 'Now add edge case tests.',
    wait: true,
  }).then(r => r.json());
  assert.equal(followSame.delegation.status, 'completed');
  const runFollowSame = capturedRuns[beforeSendLen];
  assert.equal(runFollowSame.promptText.includes('<project_memory'), false, 'Turn 2 on same harness does not re-inject <project_memory>');

  const beforeSwitchLen = capturedRuns.length;
  const followSwitch = await post(`/api/v2/delegations/${r1.delegation.id}/send`, {
    message: 'Double-check from Codex.',
    agent: 'codex',
    wait: true,
  }).then(r => r.json());
  assert.equal(followSwitch.delegation.status, 'completed');
  const runSwitch = capturedRuns[beforeSwitchLen];
  assert.ok(Array.isArray(runSwitch.handoffTurns) && runSwitch.handoffTurns.some(h => h.text.includes('ALPHA_OVERVIEW_MARKER')),
    'cross-harness delegate_send handoff carries Turn 1 project-memory automatically');

  // 3. delegate_read does NOT echo 40KB of project memory back into the parent's context!
  const readRes = await fetch(`${base}/api/v2/delegations/${r1.delegation.id}/transcript`).then(r => r.json());
  assert.ok(readRes.text.includes('Implement feature A cleanly.'));
  assert.equal(readRes.text.includes('ALPHA_OVERVIEW_MARKER'), false, 'delegate_read does not dump project memory back to parent');

  // 4. Explicit project_memory="full" includes verbatim quotes; "none" omits memory; invalid returns 400
  const rFull = await post('/api/v2/delegations', {
    parentConversationId: parentConv.id,
    title: 'Full Memory Research',
    prompt: 'Analyze full intent history.',
    agent: 'codex',
    project_memory: 'full',
    wait: true,
  }).then(r => r.json());
  const runFull = capturedRuns.find(r => r.conversationId === rFull.delegation.childConversationId);
  assert.ok(runFull.promptText.includes('VERBATIM_CORE_0:'), 'project_memory="full" includes verbatim intent quotes');

  const rNone = await post('/api/v2/delegations', {
    parentConversationId: parentConv.id,
    title: 'No Memory Utility',
    prompt: 'Count lines in foo.txt.',
    agent: 'codex',
    project_memory: 'none',
    wait: true,
  }).then(r => r.json());
  const runNone = capturedRuns.find(r => r.conversationId === rNone.delegation.childConversationId);
  assert.equal(runNone.promptText.includes('<project_memory'), false, 'project_memory="none" omits project memory');
  assert.equal(rNone.childConversation.meta.delegation.projectMemory, 'none');
  assert.equal(rNone.childConversation.meta.delegation.projectMemoryLoaded, false);

  const rBad = await post('/api/v2/delegations', {
    parentConversationId: parentConv.id,
    title: 'Bad mode',
    prompt: 'Hello',
    project_memory: 'bogus',
  });
  assert.equal(rBad.status, 400);

  // 5. Recursive grandchild (depth=2) inherits alpha-app + v2 area; cross-project child gets beta-lib WITHOUT alpha's focusArea!
  const rGrand = await post('/api/v2/delegations', {
    parentConversationId: r1.delegation.childConversationId,
    title: 'Grandchild',
    prompt: 'Verify grandchild memory.',
    agent: 'pi',
    wait: true,
  }).then(r => r.json());
  assert.equal(rGrand.delegation.depth, 2);
  const runGrand = capturedRuns.find(r => r.conversationId === rGrand.delegation.childConversationId);
  assert.ok(runGrand.promptText.includes('ALPHA_V2_AREA_MARKER'), 'grandchild inherits focusArea memory');
  assert.ok(runGrand.promptText.includes('ALPHA_ENV_MARKER'));

  const rCross = await post('/api/v2/delegations', {
    parentConversationId: parentConv.id,
    title: 'Cross-project beta',
    prompt: 'Inspect beta-lib.',
    cwd: betaDir,
    agent: 'codex',
    wait: true,
  }).then(r => r.json());
  assert.equal(rCross.childConversation.projectId, 'beta-lib');
  assert.equal(rCross.childConversation.meta.focusArea, undefined, 'cross-project delegation does not leak parent focusArea');
  const runCross = capturedRuns.find(r => r.conversationId === rCross.delegation.childConversationId);
  assert.ok(runCross.promptText.includes('BETA_OVERVIEW_MARKER'));
  assert.ok(runCross.promptText.includes('BETA_LOCAL_RULE'));
  assert.equal(runCross.promptText.includes('ALPHA_OVERVIEW_MARKER'), false, 'cross-project child does not receive parent project memory');

  // 6. Real stdio MCP server exposes project_memory schema & forwards project_memory="full"
  const mcp = spawn(process.execPath, [path.join(ROOT, 'harness', 'terminal', 'chattering-mcp.js')], {
    env: {
      ...process.env,
      CHATTERING_PORT: String(port),
      CHATTERING_DELEGATION: '1',
      CHATTERING_CONV_ID: parentConv.id,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => { try { mcp.kill(); } catch {} });

  let mcpBuf = '';
  const mcpPending = new Map();
  mcp.stdout.setEncoding('utf8');
  mcp.stdout.on('data', chunk => {
    mcpBuf += chunk;
    let nl;
    while ((nl = mcpBuf.indexOf('\n')) >= 0) {
      const line = mcpBuf.slice(0, nl).trim();
      mcpBuf = mcpBuf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const p = mcpPending.get(msg.id);
      if (p) { mcpPending.delete(msg.id); p(msg); }
    }
  });
  const mcpCall = (id, method, params = {}) => new Promise(resolve => {
    mcpPending.set(id, resolve);
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });

  const listRes = await mcpCall(1, 'tools/list');
  const delTool = listRes.result.tools.find(x => x.name === 'delegate');
  assert.ok(delTool && delTool.inputSchema.properties.project_memory, 'MCP delegate tool exposes project_memory parameter');
  assert.deepEqual(delTool.inputSchema.properties.project_memory.enum, ['core', 'full', 'none']);

  const beforeMcpLen = capturedRuns.length;
  const callRes = await mcpCall(2, 'tools/call', {
    name: 'delegate',
    arguments: { title: 'MCP Full', prompt: 'Check via MCP.', agent: 'claude', project_memory: 'full', wait: true },
  });
  assert.ok(!callRes.result.isError);
  const runMcp = capturedRuns[beforeMcpLen];
  assert.ok(runMcp.promptText.includes('VERBATIM_CORE_0:'), 'MCP forwarded project_memory="full"');
});

test('Universal GoalManager injects core project memory into worktree competitors, independent judges, and crossover workers', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-goal-pm-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const repoDir = path.join(tmp, 'Projects', 'alpha-app');
  const notesDir = path.join(tmp, 'notes', 'chattering');
  const memDir = path.join(notesDir, 'projects', 'alpha-app-cafebabe');
  fs.mkdirSync(memDir, { recursive: true });
  initGitRepo(repoDir);

  fs.writeFileSync(path.join(memDir, 'overview.md'), '# Overview\nGOAL_OVERVIEW_MARKER');
  fs.writeFileSync(path.join(memDir, 'intent.md'), makeIntentWithEvidence({ coreN: 18, standingN: 18 }));
  fs.writeFileSync(path.join(memDir, 'environment.md'), '# Env\nGOAL_ENV_MARKER: run bench.js');
  fs.writeFileSync(path.join(memDir, 'status.md'), '# Status\nGOAL_STATUS_MARKER');

  const workEnv = { ...process.env, HOME: tmp, XDG_CACHE_HOME: path.join(tmp, '.cache'), CHATTERING_NOTES_DIR: notesDir };
  const catalog = makeCatalog();
  const seenTurns = [];

  const hands = {
    async call(op, args = []) {
      const a = Array.isArray(args) ? args : [args];
      if (op === 'discover') return catalog;
      if (op === 'statExternalSession') return { exists: false };
      if (op === 'projectMemory') return files.loadProjectMemory(a[0], workEnv, a[1] || {});
      if (op === 'goalGitProbe') return goalHands.goalGitProbe(a[0], workEnv);
      if (op === 'goalWorktreeCreate') return goalHands.goalWorktreeCreate(a[0], workEnv);
      if (op === 'goalWorktreeSnapshot') return goalHands.goalWorktreeSnapshot(a[0], workEnv);
      if (op === 'goalVerifyCommand') return goalHands.goalVerifyCommand(a[0], workEnv);
      if (op === 'goalWorktreeApply') return goalHands.goalWorktreeApply(a[0], workEnv);
      if (op === 'goalWorktreeCleanup') return goalHands.goalWorktreeCleanup(a[0], workEnv);
      return null;
    },
    async startRun(spec, handlers) {
      seenTurns.push({
        role: spec.promptText.includes('chattering-goal-judge') ? 'judge'
          : spec.promptText.includes('chattering-goal-crossover') ? 'crossover'
          : 'candidate',
        cwd: spec.cwd,
        promptText: spec.promptText,
      });
      setTimeout(() => {
        const reply = spec.promptText.includes('chattering-goal-judge')
          ? '```json\n{"achieved": true, "verdict": "achieved", "score": 95, "strengths": ["clean"], "weaknesses": [], "ideas_to_steal": [], "summary": "solid"}\n```'
          : 'Implemented optimization.\nKey insight: cached hot path.';
        handlers.onDone({ status: 'completed', text: reply, nativeSessionId: 'ns_' + spec.runId });
      }, 20);
      return { started: true, runId: spec.runId };
    },
    abortRun: async () => ({ ok: true }),
    respondApproval: async () => ({ ok: true }),
  };

  const notebook = new MasterNotebook(':memory:');
  t.after(() => notebook.close());
  const coordinator = new AgentCoordinator({ notebook, hands });
  const srv = createV2Server({ notebook, hands, coordinator });
  await new Promise(r => srv.server.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.server.address().port}`;

  const conv = notebook.createConversation({
    title: 'Goal Host',
    cwd: repoDir,
    projectId: 'alpha-app',
  });

  // Start a 2-harness parallel Goal with an independent read-only Judge (runs inside isolated git worktrees!)
  const startRes = await fetch(`${base}/api/v2/conversations/${conv.id}/goal`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      objective: 'Speed up bench.js',
      mode: 'goal',
      strategy: 'compete',
      verifyCmd: 'node bench.js',
      roster: [{ agentId: 'claude' }, { agentId: 'codex' }],
      judge: { agentId: 'agy' },
      maxRounds: 1,
    }),
  }).then(r => r.json());

  assert.ok(startRes.goal && startRes.goal.id);
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const g = notebook.getGoal(startRes.goal.id);
    if (g && ['achieved', 'budget_exhausted', 'failed', 'paused', 'blocked'].includes(g.status)) break;
    await new Promise(r => setTimeout(r, 40));
  }
  const finalGoal = notebook.getGoal(startRes.goal.id);
  assert.equal(finalGoal.status, 'achieved');

  // Trigger an explicit Crossover synthesis turn too
  await fetch(`${base}/api/v2/goals/${finalGoal.id}/crossover`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ target: { agentId: 'pi' } }),
  });

  const candidates = seenTurns.filter(x => x.role === 'candidate');
  const judges = seenTurns.filter(x => x.role === 'judge');
  const crossovers = seenTurns.filter(x => x.role === 'crossover');
  assert.equal(candidates.length, 2, '2 parallel worktree competitors ran');
  assert.ok(judges.length >= 1, 'independent judge ran');
  assert.equal(crossovers.length, 1, 'crossover worker ran');

  for (const turn of [...candidates, ...judges, ...crossovers]) {
    assert.ok(turn.cwd.includes('goal-worktrees'), `${turn.role} executed inside isolated git worktree (${turn.cwd})`);
    assert.ok(turn.promptText.includes('GOAL_OVERVIEW_MARKER'), `${turn.role} received hub overview despite worktree cwd`);
    assert.ok(turn.promptText.includes('CORE_INTENT_MARKER'), `${turn.role} received intent synthesis`);
    assert.ok(turn.promptText.includes('GOAL_ENV_MARKER: run bench.js'), `${turn.role} received environment commands`);
    assert.ok(turn.promptText.includes('GOAL_STATUS_MARKER'), `${turn.role} received status`);
    assert.ok(turn.promptText.includes('BASE_AGENTS_RULE'), `${turn.role} received worktree AGENTS.md`);
    assert.equal(turn.promptText.includes('VERBATIM_CORE_0:'), false, `${turn.role} uses compact core profile (no raw quotes)`);
  }

  // Cleanup worktrees cleanly
  await fetch(`${base}/api/v2/goals/${finalGoal.id}`, { method: 'DELETE' });
});

test('sendProgrammatic auto-injects project memory on brand-new conversations only, and respects multi-user visibility', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-prog-pm-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const projDir = path.join(tmp, 'Projects', 'alpha-app');
  const privateDir = path.join(tmp, 'Projects', 'secret-proj');
  fs.mkdirSync(projDir, { recursive: true });
  fs.mkdirSync(privateDir, { recursive: true });
  fs.writeFileSync(path.join(projDir, 'AGENTS.md'), '# Alpha Rules\nPROG_AGENTS_RULE\n');

  const catalog = makeCatalog();
  const runs = [];

  const bridge = createV2Bridge({
    dbPath: ':memory:',
    appDir: ROOT,
    isOwnerTier: id => id && id.tier === 'owner',
    createHost: (_walls, opts = {}) => ({
      async call(op, ...args) {
        if (op === 'discover') return catalog;
        if (op === 'statExternalSession') return { exists: false };
        if (op === 'projectMemory') return files.loadProjectMemory(args[0], { ...process.env, HOME: tmp }, args[1] || {});
        if (op === 'runStart') {
          const spec = args[0];
          runs.push(spec);
          setTimeout(() => {
            opts.onEvent && opts.onEvent({
              type: 'run_done',
              runId: spec.runId,
              outcome: { status: 'completed', text: 'ok', nativeSessionId: 'ns_' + spec.runId },
            });
          }, 15);
          return { started: true, runId: spec.runId };
        }
        return null;
      },
      stop() {},
    }),
    principalFor: id => ({ id: id.user.id, walls: null }),
    loadSharedProjectMemory: async (identity, { projectId }) => {
      if (projectId === 'secret-proj' && identity.tier !== 'owner') return null;
      if (projectId === 'alpha-app') {
        return {
          projectName: 'alpha-app',
          docs: [
            { kind: 'overview', text: '# Alpha\nPROG_HUB_OVERVIEW', path: '/notes/alpha/overview.md' },
            { kind: 'intent', text: makeIntentWithEvidence({ coreN: 5, standingN: 5 }), path: '/notes/alpha/intent.md' },
          ],
        };
      }
      if (projectId === 'secret-proj') {
        return {
          projectName: 'secret-proj',
          docs: [{ kind: 'overview', text: 'TOP_SECRET_MEMORY', path: '/notes/secret/overview.md' }],
        };
      }
      return null;
    },
  });
  t.after(() => bridge.close());

  const owner = { tier: 'owner', user: { id: 'maxime', name: 'Maxime' } };
  const lilly = { tier: 'member', user: { id: 'lilly', name: 'Lilly' } };

  // 1. Brand-new conversation via sendProgrammatic (e.g. Frog start_conversation) gets full memory on Turn 1!
  const started = await bridge.sendProgrammatic(owner, {
    cwd: projDir,
    projectId: 'alpha-app',
    title: 'Frog Started Chat',
    text: 'Check the build',
    targetSpec: { agentId: 'claude' },
  });
  await new Promise(r => setTimeout(r, 50));
  assert.ok(runs[0].promptText.includes('PROG_HUB_OVERVIEW'));
  assert.ok(runs[0].promptText.includes('PROG_AGENTS_RULE'));
  assert.ok(runs[0].promptText.includes('VERBATIM_CORE_0:'), 'new programmatic top-level chat gets full memory by default');

  // 2. Follow-up sendProgrammatic to existing convId does NOT re-inject project memory!
  await bridge.sendProgrammatic(owner, {
    convId: started.conversation.id,
    text: 'Second voice message',
  });
  await new Promise(r => setTimeout(r, 50));
  assert.equal(runs[1].promptText.includes('<project_memory'), false, 'existing conversation follow-up does not re-inject memory');

  // 3. Multi-user visibility: Lilly delegating on a private project she cannot see gets ZERO secret memory!
  const lillyConv = bridge.notebook.createConversation({
    title: 'Lilly Chat',
    cwd: privateDir,
    projectId: 'secret-proj',
    ownerId: 'lilly',
  });
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    bridge.handleRequest(req, res, u, lilly).then(() => {
      if (!res.writableEnded) { res.writeHead(404); res.end(); }
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => { try { srv.closeAllConnections(); } catch {} srv.close(); });
  const beforeLilly = runs.length;
  const resLilly = await fetch(`http://127.0.0.1:${srv.address().port}/api/v2/delegations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      parentConversationId: lillyConv.id,
      title: 'Lilly Subagent',
      prompt: 'Check workspace.',
      agent: 'pi',
      wait: true,
    }),
  }).then(r => r.json());
  assert.equal(resLilly.delegation.status, 'completed');
  assert.equal(runs[beforeLilly].promptText.includes('TOP_SECRET_MEMORY'), false, 'private project memory never leaks across users');
});
