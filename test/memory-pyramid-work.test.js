'use strict';
// Comprehensive tests for the 5th project memory lane (`work`: Agent work &
// trials), split dialogue/tools leaf freshness, full-span activity-spine
// compression, delegated/goal eligibility, marathon checkpoints, Layer 1.5
// work weighing, and v2 context assembly & budgeting.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const fp = require('../memory-fingerprint.js');
const mp = require('../memory-pyramid.js');
const pm = require('../v2/protocol/project-memory.js');
const files = require('../v2/hands/files.js');
const recordsLib = require('../records.js');

test('toolsFingerprint detects tool-only and aborted changes without affecting dialogue fingerprint', () => {
  const base = [
    { role: 'user', text: 'Run experiments', ts: '2026-12-27T10:00:00Z' },
  ];
  const withTools = [
    ...base,
    { role: 'tool', id: 't1', name: 'bash', text: 'pytest', ts: '2026-12-27T10:01:00Z' },
    { role: 'toolresult', tid: 't1', text: '1 failed', err: true, ts: '2026-12-27T10:01:05Z' },
    { role: 'abort', text: 'user cancelled', ts: '2026-12-27T10:02:00Z' },
  ];
  assert.equal(fp.fingerprint(base), fp.fingerprint(withTools), 'dialogue fingerprint ignores tool/abort rows');
  assert.notEqual(fp.toolsFingerprint(base), fp.toolsFingerprint(withTools), 'toolsFingerprint detects tool/abort activity');
});

test('split dialogue vs tools freshness preserves existing v2 dialogue leaves and enables delegated/goal runs', () => {
  // 1. Existing v2 leaf (dialogue fresh, toolsV missing): only tools/work needs extraction!
  const humanEntry = {
    realUserCount: 4, userCount: 4, assistantCount: 4, toolCount: 80,
    memoryHash: 'mh_same', toolsHash: 'th_1',
  };
  const oldV2Leaf = {
    v: 2, key: 'v2:conv_aaa', memoryHash: 'mh_same', builtAt: 1000,
    abstract: 'Existing dialogue abstract', intent: [{ messageIndex: 0, user: 'Keep it fast' }],
    environment: [], problems: [],
  };
  assert.equal(mp.isLeafEligible(humanEntry), true);
  assert.equal(mp.leafNeedsDialogue(humanEntry, oldV2Leaf), false, 'existing v2 dialogue stays fresh');
  assert.equal(mp.leafNeedsTools(humanEntry, oldV2Leaf), true, 'tools/work half needs upgrade to toolsV=3');
  assert.equal(mp.leafStateFor(humanEntry, oldV2Leaf), 'stale');

  // After tools-only upgrade:
  const upgradedLeaf = {
    ...oldV2Leaf, toolsV: mp.TOOLS_LEAF_VERSION, toolsHash: 'th_1', toolCount: 80,
    work: { summary: 'Did X.', attempts: [], mistakes: [] },
  };
  assert.equal(mp.leafNeedsDialogue(humanEntry, upgradedLeaf), false);
  assert.equal(mp.leafNeedsTools(humanEntry, upgradedLeaf), false);
  assert.equal(mp.leafStateFor(humanEntry, upgradedLeaf), 'fresh');

  // 2. Delegated / Goal-attempt conversation (realUserCount === 0, toolCount > 0):
  // Eligible for tools/work ONLY — NEVER runs dialogue/intent extraction!
  const delegatedEntry = {
    realUserCount: 0, userCount: 1, assistantCount: 1, toolCount: 265,
    memoryHash: 'mh_del', toolsHash: 'th_del',
  };
  assert.equal(mp.isDelegatedOnly(delegatedEntry), true);
  assert.equal(mp.isLeafEligible(delegatedEntry), true);
  assert.equal(mp.leafNeedsDialogue(delegatedEntry, null), false, 'delegated conv never triggers dialogue/intent');
  assert.equal(mp.leafNeedsTools(delegatedEntry, null), true);

  const delegatedLeaf = {
    v: 2, toolsV: mp.TOOLS_LEAF_VERSION, delegated: true,
    memoryHash: 'mh_del', toolsHash: 'th_del', toolCount: 265,
    abstract: '', intent: [], environment: [], problems: [],
    work: { summary: 'Benchmarked CUDA kernel.', attempts: [], mistakes: [] },
  };
  assert.equal(mp.leafStateFor(delegatedEntry, delegatedLeaf), 'fresh');

  // Empty stub or hidden fanout stays ineligible:
  assert.equal(mp.isLeafEligible({ realUserCount: 0, userCount: 0, assistantCount: 0, toolCount: 0 }), false);
  assert.equal(mp.isLeafEligible({ realUserCount: 1, hiddenFanout: true, toolCount: 10 }), false);
  assert.equal(mp.isLeafEligible({ realUserCount: 1, importCopyOf: 'x', toolCount: 10 }), false);

  // 3. Marathon checkpoint trigger (+150 tools AND >=10 min cooldown):
  const now = 10_000_000;
  const recentLeaf = { ...upgradedLeaf, toolCount: 80, toolsBuiltAt: now - 3 * 60 * 1000 };
  const grownEntry = { ...humanEntry, toolCount: 240, toolsHash: 'th_2' };
  assert.equal(mp.isMarathonCheckpointDue(grownEntry, recentLeaf, now), false, 'respects 10m cooldown');
  const olderLeaf = { ...upgradedLeaf, toolCount: 80, toolsBuiltAt: now - 11 * 60 * 1000 };
  assert.equal(mp.isMarathonCheckpointDue(grownEntry, olderLeaf, now), true, 'fires after +150 tools and >=10m');
  assert.equal(mp.isMarathonCheckpointDue({ ...humanEntry, toolCount: 150 }, olderLeaf, now), false, 'below +150 delta does not fire');
});

test('buildActivitySpine preserves start, exact middle, and end of an 800-tool-call run while coalescing reads & repeated edits', () => {
  const msgs = [
    {
      role: 'user',
      text: '<project_memory label="Proj">\nHUGE_INJECTED_MEMORY_SHOULD_STRIP\n</project_memory>\n\nOptimize the acoustic solver.',
      ts: '2026-12-27T10:00:00Z',
    },
  ];
  for (let i = 0; i < 800; i++) {
    const id = `call_${i}`;
    if (i === 10) {
      msgs.push({ role: 'tool', id, name: 'bash', text: 'pytest tests/early_marker.py', ts: '2026-12-27T10:01:00Z' });
      msgs.push({ role: 'toolresult', tid: id, text: 'Command exited with code 0.\n\nCommand output:\nEARLY_MARKER_METRIC=1.92', err: false });
    } else if (i === 400) {
      // Exact middle of an 800-tool-call run — previously amputated by toolLines.length > 500!
      msgs.push({ role: 'tool', id, name: 'run_command', text: 'python train_v5.py --cover-model', ts: '2026-12-27T11:30:00Z' });
      msgs.push({ role: 'toolresult', tid: id, text: 'Command exited with code 1.\nValueError: MIDDLE_MARKER_NEGATIVE_PRESSURE', err: true });
      msgs.push({ role: 'assistant', text: 'Cover model hit negative pressure at middle step; switching back to Classic folds.', ts: '2026-12-27T11:31:00Z' });
      msgs.push({ role: 'user', text: 'No, your pressure clamp had a sign bug — fix that first.', ts: '2026-12-27T11:32:00Z' });
    } else if (i >= 410 && i < 420) {
      // 10 consecutive edits to the same file -> should coalesce into 1 line!
      msgs.push({ role: 'tool', id, name: 'edit_file', path: 'v5/gestures.py', text: 'edit', summary: 'v5/gestures.py', ts: '2026-12-27T11:35:00Z' });
      msgs.push({ role: 'toolresult', tid: id, text: 'ok', err: false });
    } else if (i === 790) {
      msgs.push({ role: 'tool', id, name: 'bash', text: 'pytest tests/final_marker.py', ts: '2026-12-27T12:50:00Z' });
      msgs.push({ role: 'toolresult', tid: id, text: 'FINAL_MARKER_WER=6.8%', err: false });
    } else if (i % 3 === 0) {
      // Read-only shell with quoted pipe should STILL coalesce as inspect!
      msgs.push({ role: 'tool', id, name: 'bash', text: "rg -n 'foo|bar' src/ | head -n 20", ts: '2026-12-27T10:10:00Z' });
      msgs.push({ role: 'toolresult', tid: id, text: 'src/a.py:1:foo', err: false });
    } else {
      msgs.push({ role: 'tool', id, name: 'read_file', path: `src/mod_${i % 12}.py`, text: 'read', ts: '2026-12-27T10:11:00Z' });
      msgs.push({ role: 'toolresult', tid: id, text: 'code...', err: false });
    }
  }
  msgs.push({ role: 'tool', id: 'off1', name: 'bash', text: 'echo offbranch', off: true, ts: '2026-12-27T12:55:00Z' });
  msgs.push({ role: 'toolresult', tid: 'off1', text: 'Command exited with code 1\nFAIL offbranch', err: true, off: true });
  msgs.push({ role: 'assistant', text: 'FINAL_CONCLUSION: fixed sign bug and lowered WER to 6.8%.', ts: '2026-12-27T12:59:00Z' });

  const spine = mp.buildActivitySpine(msgs);
  const text = spine.join('\n');

  assert.equal(text.includes('HUGE_INJECTED_MEMORY_SHOULD_STRIP'), false, 'injected <project_memory> stripped');
  assert.ok(text.includes('Optimize the acoustic solver.'), 'opening user task preserved');
  assert.ok(text.includes('EARLY_MARKER_METRIC=1.92'), 'early substantive result preserved');
  assert.equal(text.includes('Command exited with code 0.'), false, 'boilerplate ok header stripped');
  assert.ok(text.includes('MIDDLE_MARKER_NEGATIVE_PRESSURE'), 'exact middle error preserved (zero amputation!)');
  assert.ok(text.includes('No, your pressure clamp had a sign bug'), 'mid-run user correction preserved');
  assert.match(text, /edit_file ×10 v5\/gestures\.py/, 'consecutive same-file edits coalesced');
  assert.ok(text.includes('FINAL_MARKER_WER=6.8%'), 'late substantive result preserved');
  assert.ok(text.includes('[off-branch] ERROR bash'), 'off-branch tool labeled');
  assert.ok(text.includes('FINAL ASSISTANT: FINAL_CONCLUSION:'), 'final assistant conclusion preserved');
  assert.ok(spine.length < 40, `800 mostly-read tool calls compressed tightly (got ${spine.length} lines)`);
});

test('buildDialogueItems captures final assistant reply for abstract without exposing it as a selectable user intent id', () => {
  const msgs = [
    { role: 'user', text: '<project_memory>SKIP</project_memory>\nBuild feature X.', ts: '2026-12-27T10:00:00Z' },
    { role: 'tool', name: 'bash', text: 'npm test' },
    { role: 'assistant', text: 'Built feature X and all 12 tests passed.', ts: '2026-12-27T10:05:00Z' },
  ];
  const { intentItems, finalAssistant } = mp.buildDialogueItems(msgs);
  assert.equal(intentItems.length, 1);
  assert.equal(intentItems[0].id, 0);
  assert.equal(intentItems[0].user, 'Build feature X.');
  assert.equal(finalAssistant, 'Built feature X and all 12 tests passed.');
});

test('renderProjectWorkDoc enforces epistemic warning and hard density caps, and project-memory.js bounds and prioritizes work cleanly', async t => {
  const rendered = mp.renderProjectWorkDoc('demo', {
    summary: 'Agents built the CUDA backend and debugged FTS5.',
    recentWork: Array.from({ length: 15 }, (_, i) => `Recent item ${i}`),
    triedAndOutcomes: ['2026-12-27 (15c030cb): tried Cover folds under preset -> lost blind test to Classic.'],
    mistakesAndTraps: ['Assumed Node 22 SQLite preserves NUL bytes -> actually truncates at NUL (977c86c9).'],
    majorPivots: ['Shifted from Stage 2 neural finisher back to Stage 1 physical fixes.'],
  }, Date.parse('2026-12-27T18:00:00Z'), 'abc123');

  assert.match(rendered, /Not a source of truth and not guidance/);
  assert.match(rendered, /## Recent work & trajectory/);
  assert.match(rendered, /## Approaches tried & observed outcomes/);
  assert.match(rendered, /## Agent mistakes & false leads/);
  assert.match(rendered, /## Major completed work & pivots/);
  // Hard cap on recentWork = 8 items:
  assert.ok(rendered.includes('Recent item 7'));
  assert.equal(rendered.includes('Recent item 8'), false);

  // project-memory.js: includes work in BOTH full and core profiles, caps oversized work, and survives fitProjectMemoryPart
  const oversizedWork = '# Agent work\n\n' + 'Work finding line.\n\n'.repeat(1200);
  assert.ok(oversizedWork.length > pm.WORK_DOC_MAX_CHARS);
  const assembled = pm.assembleProjectMemory({
    projectName: 'demo',
    hubDocs: [
      { kind: 'overview', text: '# Overview\nOVERVIEW_BODY', path: '/notes/demo/overview.md' },
      { kind: 'intent', text: '# Intent\nINTENT_BODY\n\n## Intent evidence\n\n### Core drives\n\n#### 2026-12-27 — Q\n\n> QUOTE_1', path: '/notes/demo/intent.md' },
      { kind: 'environment', text: '# Env\nENV_BODY', path: '/notes/demo/environment.md' },
      { kind: 'status', text: '# Status\nSTATUS_BODY', path: '/notes/demo/status.md' },
      { kind: 'work', text: oversizedWork, path: '/notes/demo/work.md' },
    ],
    localRules: [{ name: 'AGENTS.md', text: 'AGENTS_RULE_BODY', path: '/repo/AGENTS.md' }],
    includeEvidence: false,
  });
  assert.equal(assembled.profile, 'core');
  assert.ok(assembled.text.includes('## work\n'), 'core profile includes work section');
  assert.ok(assembled.text.includes('Truncated `work` cleanly'), 'oversized work doc capped at WORK_DOC_MAX_CHARS');
  assert.ok(assembled.sources.includes('/notes/demo/work.md'));

  // Re-fitting to a tiny 12K budget keeps overview/intent/status/AGENTS intact and preserves work section cleanly:
  const refit = pm.fitProjectMemoryPart(assembled, 12000);
  assert.ok(refit.charCount <= 12000);
  assert.ok(refit.text.includes('OVERVIEW_BODY'));
  assert.ok(refit.text.includes('INTENT_BODY'));
  assert.ok(refit.text.includes('AGENTS_RULE_BODY'));
  assert.ok(refit.text.includes('## work\n'));

  // Standalone files.loadProjectMemory reads work.md from disk:
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-work-pm-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const projDir = path.join(tmp, 'Projects', 'demo');
  const notesDir = path.join(tmp, 'notes', 'chattering');
  const memDir = path.join(notesDir, 'projects', 'demo-deadbeef');
  fs.mkdirSync(projDir, { recursive: true });
  fs.mkdirSync(memDir, { recursive: true });
  fs.writeFileSync(path.join(memDir, 'overview.md'), '# Overview\nDISK_OV');
  fs.writeFileSync(path.join(memDir, 'work.md'), '# Agent work\nDISK_WORK_MARKER');
  const loaded = await files.loadProjectMemory(projDir, { ...process.env, HOME: tmp, CHATTERING_NOTES_DIR: notesDir });
  assert.ok(loaded && loaded.text.includes('DISK_WORK_MARKER'));
  assert.ok(loaded.sources.some(s => s.endsWith('work.md')));
});

test('ai-programs.js compiles upgraded memory_tools, work_weigh, work_weigh_changes, and project_work with FunctAI', async () => {
  const aiPrograms = require('../ai-programs.js');
  const f = await aiPrograms.functai();
  const defs = aiPrograms.definitions(f.t);
  for (const name of ['memory_dialogue', 'memory_tools', 'work_weigh', 'work_weigh_changes', 'project_work']) {
    assert.ok(defs[name], `program definition ${name} exists`);
  }
  assert.ok(defs.memory_tools.outputs.workSummary);
  assert.ok(defs.memory_tools.outputs.attempts);
  assert.ok(defs.memory_tools.outputs.mistakes);
  for (const field of ['summary', 'recentWork', 'triedAndOutcomes', 'mistakesAndTraps', 'majorPivots']) {
    assert.ok(defs.project_work.outputs[field], `project_work output includes ${field}`);
  }
  // Compile every program through FunctAI's real loader to validate all schemas end-to-end.
  const runner = aiPrograms.createAiPrograms({
    piRun: async () => '',
    piModel: () => ({ provider: 'mock', model: 'mock', label: 'mock' }),
    voiceModel: () => null,
    logPath: () => null,
  });
  const loaded = await runner.load();
  for (const name of ['memory_dialogue', 'memory_tools', 'work_weigh', 'work_weigh_changes', 'project_work']) {
    assert.ok(loaded.fns[name], `FunctAI compiled ${name}`);
  }
});

test('server.js extractLeaf & regenerateDocsCore run end-to-end: reuse v2 dialogue, include delegated work, weigh >25 items, and preserve cached tiers', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-pyr-e2e-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const serverSrc = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  const start = serverSrc.indexOf('const PROJECT_MEMORY_DIR = path.join(NOTES_DIR');
  const end = serverSrc.indexOf('// Cheap catalog for the @ palette:', start);
  assert.ok(start > 0 && end > start, 'located project memory pyramid block in server.js');

  const notesDir = path.join(tmp, 'notes');
  const cacheDir = path.join(tmp, 'cache');
  const sessionsDir = path.join(cacheDir, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });

  const calls = [];
  const fakeAiProgram = async (name, inputs) => {
    calls.push({ name, inputs });
    if (name === 'memory_dialogue') {
      return {
        outputs: {
          abstract: 'Dialogue abstract built from conversation.',
          intent: [{ id: 0, kind: 'principle', force: 'core-drive', situation: 'start', confidence: 0.95, reason: 'durable' }],
        },
      };
    }
    if (name === 'memory_tools') {
      const isDel = String(inputs.activity || '').includes('DELEGATED TASK');
      return {
        outputs: {
          environment: [{ type: 'command', fact: isDel ? 'python bench_cuda.py' : 'node --test' }],
          problems: [{ state: 'resolved', fact: isDel ? 'CUDA warp sync fixed' : 'Fixed parser bug' }],
          workSummary: isDel ? 'Benchmarked CUDA v5 kernel across batch sizes.' : 'Built parser fix and verified tests.',
          attempts: Array.from({ length: 10 }, (_, i) => ({
            approach: `${isDel ? 'cuda' : 'parser'}-approach-${i}`,
            outcome: i % 2 === 0 ? 'worked' : 'failed',
            fact: `Observed metric ${i} on ${isDel ? 'RTX 3090' : 'unit suite'}`,
          })),
          mistakes: [{
            mistake: isDel ? 'Assumed FP32 matched finite diff' : 'Assumed single-pass regex handled quotes',
            reality: isDel ? 'Needed FP64 for gradcheck' : 'Quoted pipes needed stripping first',
            caughtBy: 'test',
          }],
        },
      };
    }
    if (name === 'project_overview') {
      return { outputs: { overview: { summary: 'Demo overview', identity: 'tool', evolution: [], purpose: 'Test', vision: 'Test', desiredOutcomes: [], principles: [], nonGoals: [] }, epicCandidates: [] } };
    }
    if (name === 'intent_weigh') {
      const ids = [...String(inputs.quotes || '').matchAll(/"id":"([^"]+)"/g)].map(m => m[1]);
      return { outputs: { tiers: ids.map(id => ({ id, tier: 'core', note: 'keep' })) } };
    }
    if (name === 'intent_weigh_changes') return { outputs: { changes: [] } };
    if (name === 'intent_taxonomy') {
      return { outputs: { pillars: [{ id: 'core-quality', title: 'Core Quality and Speed', scope: 'Fast, honest, well-tested engineering.' }] } };
    }
    if (name === 'intent_atoms') {
      const ids = [...String(inputs.quotes || '').matchAll(/"id":"([^"]+)"/g)].map(m => m[1]);
      return {
        outputs: {
          atoms: ids.map(id => ({ id, pillar: 'core-quality', signal: 'core', point: 'Keep the tool fast and honest.', anchor: 'fast and honest' })),
        },
      };
    }
    if (name === 'intent_pillar') {
      const ids = [...String(inputs.atoms || '').matchAll(/\[\d{4}-\d{2}-\d{2}\s+([a-zA-Z0-9_-]+#\d+)/g)].map(m => m[1]);
      return {
        outputs: {
          summary: 'Fast, honest tool with verified work scaling.',
          drive: 'Deliver fast, honest tooling verified end to end.',
          commitments: [`[hard] Keep the tool fast and honest. [${ids.join(', ')}]`],
          evolution: [],
          nonGoals: [],
          signatureQuotes: ids[0] ? [{ quote: 'fast and honest', id: ids[0], date: '2026-12-26' }] : [],
          coveredIds: ids,
        },
      };
    }
    if (name === 'intent_apex') {
      return {
        outputs: {
          identity: 'Demo tool under test.',
          coreIntent: 'Core intent: fast and honest tooling.',
          currentDirection: 'Now verifying work lane scaling.',
          keyTensions: [],
          globalNonGoals: [],
          openQuestions: [],
        },
      };
    }
    if (name === 'project_intent') {
      return { outputs: { coreIntent: 'Core intent', vision: 'Vision', currentDirection: 'Now', whatMatters: [], desiredOutcomes: [], principles: [], constraints: [], tensions: [], nonGoals: [], evolution: [], openIntentQuestions: [] } };
    }
    if (name === 'project_environment') {
      return { outputs: { summary: 'Env summary', project: { setup: [], commands: ['node --test'], services: [], locations: [], tooling: [], authentication: [], cautions: [] }, machines: [] } };
    }
    if (name === 'project_status') {
      return { outputs: { recentFocus: ['CUDA & parser'], unfinished: [], todos: [], openQuestions: [] } };
    }
    if (name === 'work_weigh') {
      const ids = [...String(inputs.items || '').matchAll(/"id":"([^"]+)"/g)].map(m => m[1]);
      return {
        outputs: {
          tiers: ids.map((id, i) => ({
            id,
            tier: i % 3 === 0 ? 'noise' : i % 3 === 1 ? 'active-finding' : 'recurring-mistake',
            note: i % 3 === 0 ? 'trivial' : 'useful scouting note',
          })),
        },
      };
    }
    if (name === 'work_weigh_changes') return { outputs: { changes: [] } };
    if (name === 'project_work') {
      return {
        outputs: {
          summary: 'Agents iterated on parser quote handling and CUDA benchmarks.',
          recentWork: ['2026-12-27 (aaaaaaaa): fixed parser quotes; (bbbbbbbb): benchmarked CUDA v5.'],
          triedAndOutcomes: ['2026-12-27 (bbbbbbbb): tried FP32 gradcheck on RTX 3090 -> needed FP64.'],
          mistakesAndTraps: ['Assumed naive pipe split works on quoted regexes -> strip quotes first (aaaaaaaa).'],
          majorPivots: ['Switched gradcheck to FP64 reference.'],
        },
      };
    }
    throw new Error('unexpected aiProgram: ' + name);
  };

  const index = {};
  const cachePathFor = k => path.join(sessionsDir, k.replace(/[:\/\\]/g, '__') + '.json');

  // Seed 3 sessions:
  // 1) Existing v2 human conversation (dialogue ALREADY fresh, needs tools/work upgrade only)
  // 2) Brand-new delegated subagent (realUserCount=0, 40 tool calls -> tools/work ONLY, never intent)
  // 3) Second human conversation (triggers >25 work candidates to exercise Layer 1.5 work_weigh!)
  const msgs1 = [
    { role: 'user', text: 'Keep the tool fast and honest.', ts: '2026-12-26T10:00:00Z' },
    { role: 'tool', id: 't1', name: 'bash', text: 'node --test', ts: '2026-12-26T10:01:00Z' },
    { role: 'toolresult', tid: 't1', text: 'ok', err: false },
    { role: 'assistant', text: 'Parser fixed and verified.', ts: '2026-12-26T10:02:00Z' },
  ];
  const msgs2 = [
    { role: 'user', origin: 'delegation', text: 'Benchmark CUDA v5 on RTX 3090.', ts: '2026-12-27T11:00:00Z' },
    { role: 'tool', id: 'd1', name: 'run_command', text: 'python bench_cuda.py', ts: '2026-12-27T11:01:00Z' },
    { role: 'toolresult', tid: 'd1', text: 'B=256 complete', err: false },
    { role: 'assistant', text: 'CUDA benchmark finished.', ts: '2026-12-27T11:05:00Z' },
  ];
  const msgs3 = [
    { role: 'user', text: 'Verify work lane scaling.', ts: '2026-12-27T12:00:00Z' },
    { role: 'tool', id: 'x1', name: 'bash', text: 'npm test', ts: '2026-12-27T12:01:00Z' },
    { role: 'toolresult', tid: 'x1', text: 'all green', err: false },
    { role: 'assistant', text: 'Scaling verified.', ts: '2026-12-27T12:02:00Z' },
  ];

  const k1 = 'v2:conv_aaaaaaaa11111111';
  const k2 = 'v2:conv_bbbbbbbb22222222';
  const k3 = 'v2:conv_cccccccc33333333';
  const seedSession = (k, msgs, title, realUserCount) => {
    const entry = {
      cwd: '/tmp/demo', title, firstTs: msgs[0].ts, lastTs: msgs[msgs.length - 1].ts,
      userCount: 1, realUserCount, assistantCount: 1,
      toolCount: msgs.filter(m => m.role === 'tool').length,
      memoryHash: fp.fingerprint(msgs), toolsHash: fp.toolsFingerprint(msgs),
      participants: [{ id: 'u1', name: 'Maxime' }],
    };
    index[k] = entry;
    fs.writeFileSync(cachePathFor(k), JSON.stringify({ key: k, ...entry, messages: msgs }));
  };
  seedSession(k1, msgs1, 'Parser work', 1);
  seedSession(k2, msgs2, 'CUDA delegated bench', 0);
  seedSession(k3, msgs3, 'Scaling check', 1);

  // Pre-seed k1 with an existing v2 leaf (dialogue already fresh, no toolsV yet)
  const leafDir = path.join(cacheDir, 'memory-leaves');
  fs.mkdirSync(leafDir, { recursive: true });
  fs.writeFileSync(path.join(leafDir, k1.replace(/[:\/\\]/g, '__') + '.json'), JSON.stringify({
    v: 2, key: k1, memoryHash: index[k1].memoryHash, builtAt: 1000,
    span: { firstTs: index[k1].firstTs, lastTs: index[k1].lastTs },
    title: 'Parser work', host: 'lambda', participants: [],
    abstract: 'PRESERVED_V2_ABSTRACT',
    intent: [{ messageIndex: 0, ts: msgs1[0].ts, kind: 'principle', force: 'core-drive', situation: 's', confidence: 0.9, reason: 'r', user: 'Keep the tool fast and honest.', assistantBefore: '' }],
    environment: [], problems: [],
  }));

  const sandbox = {
    fs, fsp: fs.promises, path, crypto: require('node:crypto'),
    NOTES_DIR: notesDir, CACHE_DIR: cacheDir, HOST_NAME: 'lambda',
    index, epics: {}, accessRules: { rules: {} }, accessLib: { conversationObject: k => 'c:' + k },
    memoryFingerprint: fp, memoryPyramid: mp,
    cachePathFor,
    projectNameOf: () => 'demo',
    projectMetaFor: p => p === 'demo' ? { entries: Object.entries(index).map(([key, entry]) => ({ key, entry })), epics: [] } : null,
    areaMemoryPaths: () => ({}), areaMetaFor: () => null,
    isBootstrapMessage: () => false,
    oneLine: (s, fallback = '') => String(s || fallback).replace(/\s+/g, ' ').trim(),
    estimateInputTokens: s => Math.ceil(String(s || '').length / 4),
    splitTextToTokenBudget: (s, b) => [s],
    piTargetTokens: () => 80000,
    mapLimit: async (arr, _lim, fn) => Promise.all(arr.map(fn)),
    aiProgram: fakeAiProgram,
    writeFileAtomic: async (p, data) => { await fs.promises.mkdir(path.dirname(p), { recursive: true }); await fs.promises.writeFile(p, data); },
    console, Date, Math, Set, Map, Array, Object, String, Number, Boolean, JSON, Promise, Error, RegExp,
  };
  vm.createContext(sandbox);
  vm.runInContext(serverSrc.slice(start, end) + '\nthis.__exports = { extractLeaf, regenerateProjectDocs, projectMemoryPaths, projectMemoryDocument };', sandbox);
  const { extractLeaf, regenerateProjectDocs, projectMemoryPaths, projectMemoryDocument } = sandbox.__exports;

  // 1. Upgrading k1 (v2 fresh dialogue) MUST NOT call memory_dialogue and MUST preserve PRESERVED_V2_ABSTRACT!
  const l1 = await extractLeaf(k1);
  assert.equal(calls.filter(c => c.name === 'memory_dialogue').length, 0, 'existing fresh v2 dialogue was reused without re-calling memory_dialogue');
  assert.equal(l1.abstract, 'PRESERVED_V2_ABSTRACT');
  assert.equal(l1.intent.length, 1);
  assert.equal(l1.toolsV, mp.TOOLS_LEAF_VERSION);
  assert.equal(l1.work.attempts.length, 10);

  // 2. Delegated conversation k2 MUST NOT call memory_dialogue, MUST set delegated=true, and MUST extract work!
  const beforeK2 = calls.length;
  const l2 = await extractLeaf(k2);
  const k2Calls = calls.slice(beforeK2);
  assert.equal(k2Calls.some(c => c.name === 'memory_dialogue'), false, 'delegated session never runs memory_dialogue');
  assert.equal(k2Calls.some(c => c.name === 'memory_tools'), true, 'delegated session runs memory_tools');
  assert.equal(l2.delegated, true);
  assert.equal(l2.intent.length, 0);
  assert.ok(l2.work.summary.includes('CUDA'));

  // 3. Human session k3 runs both dialogue (with FINAL ASSISTANT REPLY!) and tools:
  const beforeK3 = calls.length;
  const l3 = await extractLeaf(k3);
  const k3Dlg = calls.slice(beforeK3).find(c => c.name === 'memory_dialogue');
  assert.ok(k3Dlg && k3Dlg.inputs.conversation.includes('FINAL ASSISTANT REPLY'), 'memory_dialogue sees final assistant reply');
  assert.equal(l3.toolsV, mp.TOOLS_LEAF_VERSION);

  // 4. Regenerate docs -> runs work_weigh (>25 candidates) + project_work, writes work.md, excludes delegated k2 from overview!
  const beforeRegen = calls.length;
  const manifest = await regenerateProjectDocs('demo');
  const regenCalls = calls.slice(beforeRegen);
  const ovCall = regenCalls.find(c => c.name === 'project_overview');
  assert.ok(ovCall && !ovCall.inputs.evidence.includes(k2), 'delegated session excluded from overview abstracts');
  const stCall = regenCalls.find(c => c.name === 'project_status');
  assert.ok(stCall && stCall.inputs.evidence.includes('Dialogue: PRESERVED_V2_ABSTRACT'), 'project_status receives dialogue abstract for human session');
  assert.ok(stCall && stCall.inputs.evidence.includes('Observed work: Built parser fix and verified tests.'), 'project_status pairs Observed work alongside Dialogue for same session');
  assert.ok(stCall && stCall.inputs.evidence.includes('(bbbbbbbb [subagent])') && stCall.inputs.evidence.includes('Observed work: Benchmarked CUDA v5 kernel'), 'project_status receives delegated subagent Observed work with [subagent] tag');
  assert.ok(regenCalls.some(c => c.name === 'work_weigh'), 'Layer 1.5 work_weigh ran for >25 work items');
  const pwCall = regenCalls.find(c => c.name === 'project_work');
  assert.ok(pwCall && pwCall.inputs.evidence.includes('bbbbbbbb'), 'project_work receives delegated session findings with short id');
  assert.ok(manifest.paths.work && fs.existsSync(manifest.paths.work), 'work.md written and recorded in manifest');
  const workDoc = await projectMemoryDocument('demo', 'work');
  assert.match(workDoc.text, /Not a source of truth and not guidance/);
  assert.match(workDoc.text, /FP32 gradcheck/);

  // 5. Second regeneration with unchanged leaves skips all 5 lanes AND preserves cached tiers + workTiers (with fp & blank noise notes)!
  const beforeRegen2 = calls.length;
  await regenerateProjectDocs('demo');
  assert.equal(calls.length, beforeRegen2, 'unchanged second regeneration skips all 5 lanes (0 LLM calls)');
  const savedInputs = JSON.parse(fs.readFileSync(manifest.paths.inputs, 'utf8'));
  assert.ok(savedInputs.tiers.length > 0, 'cached intent tiers preserved across skipped regen');
  assert.ok(savedInputs.workTiers.length > 0, 'cached workTiers preserved across skipped regen');
  assert.ok(savedInputs.workTiers.every(wt => typeof wt.fp === 'string' && wt.fp.length === 8), 'every cached workTier carries an 8-char content fingerprint');
  assert.ok(savedInputs.workTiers.filter(wt => wt.tier === 'noise').every(wt => wt.note === ''), 'noise workTiers defensively drop note text');

  // 6. Incremental update: mutating attempt[0] in k1 invalidates ONLY that item by fp,
  // and deltaPass receives ONLY surviving rows with explicit dates (zero noise rows).
  const leaf1Path = path.join(leafDir, k1.replace(/[:\/\\]/g, '__') + '.json');
  const leaf1Disk = JSON.parse(fs.readFileSync(leaf1Path, 'utf8'));
  leaf1Disk.work.attempts[0] = { approach: 'parser-v2-rewrite', outcome: 'worked', fact: 'Brand-new approach replacing attempt 0' };
  fs.writeFileSync(leaf1Path, JSON.stringify(leaf1Disk));
  const beforeRegen3 = calls.length;
  await regenerateProjectDocs('demo');
  const regen3Calls = calls.slice(beforeRegen3);
  const ww3 = regen3Calls.filter(c => c.name === 'work_weigh');
  assert.equal(ww3.length, 1, 'incremental re-weigh ran 1 targeted call');
  assert.ok(ww3[0].inputs.items.includes('parser-v2-rewrite'), 'mutated attempt[0] missed cache by fp and was re-weighed');
  assert.ok(!ww3[0].inputs.items.includes('parser-approach-5'), 'unchanged attempts stayed cached');
  // Since fakeAiProgram classifies index 0 as 'noise', fresh had 0 surviving rows -> deltaPass MUST be skipped!
  assert.equal(regen3Calls.filter(c => c.name === 'work_weigh_changes').length, 0, 'deltaPass skipped when all fresh items weighed as noise');

  // 7. Now mutate 2 items so fresh includes a surviving tier -> deltaPass runs with surviving-only + date!
  leaf1Disk.work.attempts[1] = { approach: 'parser-v3-streaming', outcome: 'worked', fact: 'Streaming parser cut memory 50%' };
  leaf1Disk.work.attempts[2] = { approach: 'parser-v3-fallback', outcome: 'mixed', fact: 'Fallback handled legacy inputs' };
  fs.writeFileSync(leaf1Path, JSON.stringify(leaf1Disk));
  const beforeRegen4 = calls.length;
  await regenerateProjectDocs('demo');
  const regen4Calls = calls.slice(beforeRegen4);
  const delta4 = regen4Calls.filter(c => c.name === 'work_weigh_changes');
  assert.equal(delta4.length, 1, 'deltaPass ran when fresh items included surviving tiers');
  assert.ok(!delta4[0].inputs.tiers.includes('"tier":"noise"'), 'deltaPass never sends noise rows');
  assert.ok(delta4[0].inputs.tiers.includes('"date":"2026-12-26"'), 'deltaPass includes explicit dates');
});

test('pure status reconciliation, lastTs ordering, fp cache partition, chunking & delta batching', () => {
  // 1. Long-lived resumed conversation (old firstTs, newest lastTs) lands at latest activity end
  const rows = [
    {
      key: 'v2:conv_old0000111111111',
      leaf: {
        title: 'Resumed marathon thread',
        span: { firstTs: '2026-11-01T00:00:00Z', lastTs: '2026-12-27T18:00:00Z' },
        abstract: 'Started in Nov; requested full review.',
        work: { summary: 'Finished reading all 75 files in v5.', attempts: [{ approach: 'review', outcome: 'worked', fact: 'Read 75 files' }], mistakes: [] },
      },
    },
    {
      key: 'v2:conv_mid0000222222222',
      leaf: {
        title: 'Middle session',
        span: { firstTs: '2026-12-20T00:00:00Z', lastTs: '2026-12-20T01:00:00Z' },
        abstract: 'Middle work.',
        work: { summary: 'Middle work summary.', attempts: [{ approach: 'mid', outcome: 'worked', fact: 'Mid metric' }], mistakes: [] },
      },
    },
    {
      key: 'v2:conv_del0000333333333',
      leaf: {
        title: 'Delegated GPU run',
        delegated: true,
        span: { firstTs: '2026-12-27T15:00:00Z', lastTs: '2026-12-27T16:00:00Z' },
        abstract: '',
        work: { summary: 'Verified CUDA on Spark.', attempts: [], mistakes: [] },
      },
    },
    {
      key: 'v2:conv_empty00444444444',
      leaf: {
        title: 'Empty stub',
        span: { firstTs: '2026-12-27T19:00:00Z', lastTs: '2026-12-27T19:00:00Z' },
        abstract: '',
        work: { summary: '', attempts: [], mistakes: [] },
      },
    },
  ];
  const statusBlocks = mp.buildNewestStatusBlocks(rows, 12);
  assert.equal(statusBlocks.length, 3, 'skips empty stub without abstract or work summary');
  assert.ok(statusBlocks[0].includes('Middle session'), 'oldest by lastTs first');
  assert.ok(statusBlocks[1].includes('[subagent]') && statusBlocks[1].includes('Observed work: Verified CUDA on Spark.'));
  assert.ok(statusBlocks[2].includes('Resumed marathon thread') && statusBlocks[2].includes('Dialogue:') && statusBlocks[2].includes('Observed work: Finished reading all 75 files'), 'resumed conversation sorted to newest by lastTs with both channels paired');

  const workLane = mp.collectWorkLaneInputs(rows);
  assert.equal(workLane.recentSummaries[workLane.recentSummaries.length - 1].key, 'v2:conv_old0000111111111', 'recentSummaries ordered by lastTs');
  assert.equal(workLane.candidates[workLane.candidates.length - 1].key, 'v2:conv_old0000111111111', 'candidates ordered by lastTs');

  // 2. Content-fingerprinted cache partition: exact hit, shifted-index hit, mutated content miss, legacy no-fp miss
  const c0 = { id: 'v2:conv_s1:a:0', key: 'v2:conv_s1', kind: 'attempt', outcome: 'worked', approach: 'A', fact: 'F1' };
  const c1 = { id: 'v2:conv_s1:a:1', key: 'v2:conv_s1', kind: 'attempt', outcome: 'worked', approach: 'B', fact: 'F2' };
  const c2 = { id: 'v2:conv_s1:a:2', key: 'v2:conv_s1', kind: 'attempt', outcome: 'failed', approach: 'C', fact: 'F3-changed' };
  const c3 = { id: 'v2:conv_s2:a:0', key: 'v2:conv_s2', kind: 'attempt', outcome: 'worked', approach: 'Legacy', fact: 'Old' };
  for (const c of [c0, c1, c2, c3]) c.fp = mp.workCandidateFingerprint(c);
  const prevMap = new Map([
    ['v2:conv_s1:a:0', { tier: 'active-finding', note: 'exact match', fp: c0.fp }],
    ['v2:conv_s1:a:0_shifted_orig'.replace('_shifted_orig', '').replace(':0', ':9'), { tier: 'milestone', note: 'shifted index', fp: c1.fp }],
    ['v2:conv_s1:a:2', { tier: 'noise', note: '', fp: 'deadbeef' }], // different fp -> MUST miss!
    ['v2:conv_s2:a:0', { tier: 'active-finding', note: 'legacy no fp' }], // no fp -> MUST miss!
  ]);
  const part = mp.partitionCachedWorkCandidates([c0, c1, c2, c3], prevMap);
  assert.deepEqual(part.cachedRows.map(r => [r.id, r.tier]), [
    ['v2:conv_s1:a:0', 'active-finding'],
    ['v2:conv_s1:a:1', 'milestone'],
  ]);
  assert.deepEqual(part.fresh.map(c => c.id), ['v2:conv_s1:a:2', 'v2:conv_s2:a:0']);

  // 3. packWorkWeighChunks caps BOTH item count AND tokens
  const tinyItems = Array.from({ length: 185 }, (_, i) => `{"id":"x:${i}","fact":"short"}`);
  const chunks = mp.packWorkWeighChunks(tinyItems, { tokenBudget: 50000, maxItems: 80 });
  assert.deepEqual(chunks.map(c => c.length), [80, 80, 25]);

  // 4. formatWorkDeltaRow fills date & falls back to candidate text when note is empty
  const deltaJson = JSON.parse(mp.formatWorkDeltaRow({ id: 'k:a:0', tier: 'active-finding', note: '' }, { date: '2026-12-27', kind: 'attempt', approach: 'CUDA', fact: '2.13 utt/s' }));
  assert.equal(deltaJson.date, '2026-12-27');
  assert.match(deltaJson.note, /CUDA: 2\.13 utt\/s/);

  // 5. planWorkWeighDeltaBatches: skips noise/superseded, single batch when fits, disjoint anchored batches on overflow
  assert.equal(mp.planWorkWeighDeltaBatches([{ id: '1', tier: 'noise', note: '' }, { id: '2', tier: 'active-finding', note: 'only one' }]).length, 0);
  const bigRows = Array.from({ length: 140 }, (_, i) => ({
    id: `r:${i}`,
    date: '2026-12-27',
    tier: i % 4 === 0 ? 'noise' : 'active-finding',
    note: `Scouting finding number ${i} with concrete benchmark details and measurement text`,
  }));
  const singleBatch = mp.planWorkWeighDeltaBatches(bigRows.slice(0, 20), { tokenBudget: 5000, estimateTokens: s => Math.ceil(s.length / 4) });
  assert.equal(singleBatch.length, 1, 'fits in one global delta batch when within budget');
  assert.ok(singleBatch[0].rows.every(r => mp.SURVIVING_WORK_TIERS.has(r.tier)), 'single batch excludes noise/superseded');

  const batches = mp.planWorkWeighDeltaBatches(bigRows, { tokenBudget: 2000, estimateTokens: s => Math.ceil(s.length / 4) });
  assert.ok(batches.length >= 2, 'overflows into multiple anchored batches');
  const seenOwn = new Set();
  for (const b of batches) {
    assert.ok(b.rows.every(r => mp.SURVIVING_WORK_TIERS.has(r.tier)), 'only surviving rows in delta batches');
    for (const id of b.ownIds) {
      assert.ok(!seenOwn.has(id), 'ownIds strictly disjoint across batches');
      seenOwn.add(id);
    }
  }
  const totalSurviving = bigRows.filter(r => mp.SURVIVING_WORK_TIERS.has(r.tier)).length;
  assert.equal(seenOwn.size, totalSurviving, 'every surviving row is owned by exactly one batch');
  // Every older batch includes the newest surviving item as supersession anchor
  const newestId = bigRows.filter(r => mp.SURVIVING_WORK_TIERS.has(r.tier)).slice(-1)[0].id;
  assert.ok(batches.every(b => b.rows.some(r => r.id === newestId)), 'every batch sees the newest surviving item');
});

test('records.js and app.html wire the 5th work lane cleanly', async t => {
  assert.ok(recordsLib.MEMORY_KINDS.includes('work'));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-rec-work-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const workPath = path.join(tmp, 'work.md');
  fs.writeFileSync(workPath, '# Agent work & trials: alpha\n\nSCOUTING_NOTE_1\n');
  const rec = recordsLib.createRecords({
    index: () => ({}),
    epics: () => ({}),
    search: async () => ({ groups: [], total: 0 }),
    cachePathFor: () => '',
    keyForSessionPath: () => null,
    projectNameOf: () => 'alpha',
    projectMetaFor: () => ({ entries: [] }),
    projectMemoryIndex: () => [{ name: 'alpha', title: null, cwd: '/tmp/alpha', conversations: 1, docs: { overview: false, intent: false, environment: false, status: false, work: true } }],
    projectMemoryDocument: async (_proj, kind) => {
      if (kind !== 'work') throw new Error('missing');
      return { project: 'alpha', kind: 'work', path: workPath, text: fs.readFileSync(workPath, 'utf8') };
    },
    areaMemoryDocument: async () => { throw new Error('missing'); },
    epicMemoryDocument: async () => { throw new Error('missing'); },
    declaredAreasFor: () => ({}),
    trustLabel: () => '[unverified]',
    notesDir: tmp,
    epicsDir: tmp,
    evidenceForKey: () => null,
  });
  const res = await rec.run('memory', { project: 'alpha', kind: 'work' });
  assert.ok(res.text.includes('SCOUTING_NOTE_1'));
  assert.ok(res.text.includes('## work · '));

  // Verify app.html P_DOC_KINDS has work as an annex and inline JS parses cleanly
  const html = fs.readFileSync(path.join(__dirname, '../app.html'), 'utf8');
  assert.match(html, /const P_DOC_KINDS = \[.*'work', 'agent work', true/s);
  const scriptMatches = [...html.matchAll(/<script(?![^>]*\bsrc=)([^>]*)>([\s\S]*?)<\/script>/gi)];
  assert.ok(scriptMatches.length > 0);
  for (const [, attrs, code] of scriptMatches) {
    if (/type\s*=\s*["']application\//i.test(attrs)) continue;
    assert.doesNotThrow(() => new vm.Script(code), 'inline app.html script parses cleanly');
  }
});
