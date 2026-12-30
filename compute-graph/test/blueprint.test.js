'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  inferGraphSizing,
  resolveWebSearchPolicy,
  extractCommandRequiredTools,
  createInitialBuildGraph,
  visionPlanToSubgraphPatch,
  verifyResultToSubgraphPatch,
  formatDeliveryBriefInputs,
} = require('../blueprint.js');
const { ComputeGraphEngine } = require('../engine.js');
const { createMemoryCas } = require('../cas.js');
const { validateSchema } = require('../schema.js');
const { DELIVERY_BRIEF_SCHEMA } = require('../artifacts.js');
const { createAiPrograms } = require('../../ai-programs.js');

const FULL_DESCRIPTORS = [
  {
    id: 'claude',
    account: 'default',
    available: true,
    models: [{ id: 'claude-opus-4-6', name: 'Claude Opus' }],
    capabilities: { nativeFork: { state: 'supported' }, webSearch: { state: 'supported' } },
  },
  {
    id: 'codex',
    account: 'default',
    available: true,
    models: [{ id: 'gpt-5.4', name: 'GPT 5.4' }],
    capabilities: { nativeFork: { state: 'supported' }, steer: { state: 'supported' }, webSearch: { state: 'supported' } },
  },
  {
    id: 'pi',
    account: 'default',
    available: true,
    models: [{ id: 'anthropic/claude-sonnet-4-6', name: 'Sonnet' }],
    capabilities: { nativeFork: { state: 'supported' }, steer: { state: 'supported' } },
  },
];

const PI_ONLY_DESCRIPTORS = [FULL_DESCRIPTORS[2]];

function sampleVisionPlan(overrides = {}) {
  return {
    core_bet: 'Compile a pure zero-dep parser module with deterministic AST tests.',
    load_bearing: [
      'Pure zero-dep module with exact error positions',
      'Disjoint parallel build of lexer and parser',
    ],
    non_goals: ['No native binary dependencies'],
    assumptions_and_tradeoffs: ['Recursive descent over parser generator for readable errors'],
    checks: [
      { id: 'unit', description: 'Run unit tests', command: 'NODE_ENV=test node --test test/parser.test.js' },
    ],
    tasks: [
      {
        id: 'lexer',
        title: 'Build Lexer',
        kind: 'agent',
        role: 'implement',
        deps: [],
        writeAllowlist: ['src/lexer.js'],
        prompt: 'Write src/lexer.js',
      },
      {
        id: 'parser',
        title: 'Build Parser',
        kind: 'agent',
        role: 'implement',
        deps: [],
        writeAllowlist: ['src/parser.js'],
        prompt: 'Write src/parser.js',
      },
    ],
    ...overrides,
  };
}

test('blueprint: adaptive sizing and honest web_search capability resolution', () => {
  assert.equal(inferGraphSizing('Write a small helper function to parse ISO dates').sizing, 'light');
  assert.equal(inferGraphSizing('Add rate-limiting middleware and tests to the API router').sizing, 'standard');
  assert.equal(inferGraphSizing('Architect a distributed multi-account replication engine with formal verification').sizing, 'deep');
  assert.equal(inferGraphSizing('tiny script', { sizing: 'deep' }).sizing, 'deep');

  // Local standard task does not require web_search
  const localWs = resolveWebSearchPolicy({
    goal: 'Refactor the SQLite query helper inside store.js',
    sizing: 'standard',
    descriptors: FULL_DESCRIPTORS,
  });
  assert.equal(localWs.enabled, false);

  // Frontier/prior-art standard task enables web_search when a web-search harness is ready
  const frontierWs = resolveWebSearchPolicy({
    goal: 'Compare latest OAuth 2.1 RFC best practices and build a token verifier',
    sizing: 'standard',
    descriptors: FULL_DESCRIPTORS,
  });
  assert.equal(frontierWs.enabled, true);

  // Pi-only host degrades honestly when web_search is automatic
  const piOnlyAuto = resolveWebSearchPolicy({
    goal: 'Compare latest OAuth 2.1 RFC best practices and build a token verifier',
    sizing: 'standard',
    descriptors: PI_ONLY_DESCRIPTORS,
  });
  assert.equal(piOnlyAuto.enabled, false);
  assert.match(piOnlyAuto.reason, /degrading honestly/i);

  // Explicit webSearch=true on Pi-only host keeps need enabled so Static Preflight refuses loudly
  const piOnlyForced = createInitialBuildGraph({
    goal: 'Check latest library specs',
    descriptors: PI_ONLY_DESCRIPTORS,
    options: { webSearch: true },
  });
  assert.equal(piOnlyForced.webSearch.enabled, true);
  assert.ok(piOnlyForced.nodes.find(n => n.id === 'vision_plan').needs.includes('web_search'));
  assert.throws(() => new ComputeGraphEngine({
    graph: piOnlyForced,
    routerCtx: { descriptors: PI_ONLY_DESCRIPTORS },
    options: { installedTools: ['node', 'git'] },
    executor: async () => ({ output: {} }),
  }), err => err.code === 'CAPABILITY_MISMATCH' || err.code === 'NO_ELIGIBLE_SEAT' || /web_search/i.test(err.message));
});

test('blueprint: extractCommandRequiredTools catches hallucinated tools at 0 tokens', async () => {
  assert.deepEqual(
    extractCommandRequiredTools('NODE_ENV=test timeout 30 node --test a.js && ./scripts/check.sh | rg foo'),
    ['node', 'rg']
  );
  assert.deepEqual(
    extractCommandRequiredTools('env -u FOO pytest -q && cargo test'),
    ['cargo', 'pytest']
  );

  // Converting a plan with `pytest` produces `verify_1.requiredTools = ['pytest']`,
  // which ComputeGraphEngine's Static Preflight rejects on a Node-only host!
  const badPlan = sampleVisionPlan({
    checks: [{ id: 'py', description: 'Run pytest', command: 'pytest -q' }],
  });
  const patch = visionPlanToSubgraphPatch(badPlan, { harvest: { isGit: true } });
  assert.equal(patch.ok, true);
  const verify = patch.subgraphPatch.nodes.find(n => n.id === 'verify_1');
  assert.deepEqual(verify.requiredTools, ['pytest']);

  const starter = createInitialBuildGraph({ goal: 'Build helper', sizing: 'light', descriptors: FULL_DESCRIPTORS });
  const eng = new ComputeGraphEngine({
    runId: 'run-missing-tool',
    graph: starter,
    routerCtx: { descriptors: FULL_DESCRIPTORS },
    options: { installedTools: ['node', 'git'] },
    executor: async ({ node }) => {
      if (node.id === 'harvest') return { output: { isGit: true, installedTools: ['node', 'git'] } };
      if (node.id === 'vision_plan') return { output: badPlan, subgraphPatch: patch.subgraphPatch };
      throw new Error('Should never reach downstream task when verify_1 requires uninstalled pytest');
    },
  });
  const res = await eng.start();
  assert.equal(res.status, 'failed');
  assert.match(eng.nodeState.get('vision_plan').error, /pytest/);
});

test('blueprint: visionPlanToSubgraphPatch enforces reserved IDs, task caps, and non-git serialization', () => {
  const reserved = visionPlanToSubgraphPatch(sampleVisionPlan({
    tasks: [{ id: 'merge', title: 'Bad', kind: 'agent', role: 'implement', writeAllowlist: ['a.js'] }],
  }));
  assert.equal(reserved.ok, false);
  assert.equal(reserved.code, 'RESERVED_TASK_ID');

  const tooMany = visionPlanToSubgraphPatch(sampleVisionPlan({
    tasks: Array.from({ length: 7 }, (_, i) => ({
      id: `t${i}`,
      title: `Task ${i}`,
      kind: 'agent',
      role: 'implement',
      writeAllowlist: [`src/f${i}.js`],
    })),
  }), { sizing: 'light' });
  assert.equal(tooMany.ok, false);
  assert.equal(tooMany.code, 'TOO_MANY_TASKS');

  // Non-git workspace serializes writers and skips worktrees + merge
  const nonGit = visionPlanToSubgraphPatch(sampleVisionPlan(), { harvest: { isGit: false } });
  assert.equal(nonGit.ok, true);
  assert.equal(nonGit.summary.hasMerge, false);
  const [lexer, parser, verify] = nonGit.subgraphPatch.nodes;
  assert.equal(lexer.useWorktree, false);
  assert.equal(parser.useWorktree, false);
  assert.ok(parser.deps.includes('lexer'), 'non-git writers must serialize to avoid filesystem races');
  assert.equal(verify.id, 'verify_1');
  assert.deepEqual(verify.deps, ['parser']);
});

test('blueprint end-to-end on ComputeGraphEngine: light happy path, standard repair+simplify, deep cross-family audit, and Default-FAIL', async () => {
  // Helper running the adaptive blueprint on ComputeGraphEngine with scripted behaviors
  async function runScenario({ goal, sizing, verifyOutcomes, diffStats, descriptors = FULL_DESCRIPTORS }) {
    const starter = createInitialBuildGraph({ goal, sizing, descriptors });
    const executed = [];
    const seats = {};
    let verifyCall = 0;

    const eng = new ComputeGraphEngine({
      runId: `run-${sizing}-${Date.now()}`,
      graph: starter,
      routerCtx: { descriptors },
      options: { installedTools: ['node', 'git', 'rg'], assertInvariants: true },
      cas: createMemoryCas(),
      executor: async ({ node, seat, inputs }) => {
        executed.push(node.id);
        seats[node.id] = seat;

        if (node.id === 'harvest') {
          return { output: { isGit: true, installedTools: ['node', 'git', 'rg'], files: [] }, costUsd: 0 };
        }
        if (node.role === 'propose') {
          return {
            output: {
              core_bet: `Independent architectural bet proposed by ${seat.harness}/${seat.model}.`,
              architecture_and_primitives: ['Zero-dep recursive descent lexer/parser with span diagnostics'],
              prior_art_to_steal: ['Rust/Acorn span-carrying AST tokens'],
              sharpest_risks: ['Left-recursion stack overflow'],
              verification_strategy: ['Unit tests + malformed input fuzzing'],
            },
            costUsd: 0.05,
          };
        }
        if (node.id === 'vision_plan') {
          const plan = sampleVisionPlan();
          const expanded = visionPlanToSubgraphPatch(plan, {
            planNodeId: node.id,
            harvest: inputs.harvest,
            sizing: starter.sizing,
          });
          assert.equal(expanded.ok, true, expanded.message);
          return { output: plan, subgraphPatch: expanded.subgraphPatch, costUsd: 0.1 };
        }
        if (node.role === 'implement' || node.role === 'simplify') {
          return {
            output: {
              summary: `Completed ${node.id}`,
              files_changed: node.writeAllowlist.length ? node.writeAllowlist : ['src/parser.js'],
              checks_run: [{ command: 'node --test', passed: true }],
            },
            costUsd: 0.1,
          };
        }
        if (node.role === 'merge') {
          return {
            output: {
              mergedCommit: 'abc1234',
              changedFiles: (diffStats && diffStats.files) || ['src/lexer.js', 'src/parser.js'],
              diffStat: ' 2 files changed, 180 insertions(+)',
            },
            costUsd: 0,
          };
        }
        if (node.role === 'verify') {
          const passed = Boolean(verifyOutcomes[verifyCall++]);
          const report = {
            passed,
            summary: passed ? 'All checks passed.' : 'unit check failed on edge case.',
            checks: [{
              id: 'unit',
              command: 'NODE_ENV=test node --test test/parser.test.js',
              passed,
              exitCode: passed ? 0 : 1,
              durationMs: 42,
              stderrTail: passed ? '' : 'AssertionError: expected 2 to equal 3',
            }],
          };
          const plan = eng.nodeState.get('vision_plan').output;
          const harvest = eng.nodeState.get('harvest').output;
          const next = verifyResultToSubgraphPatch(report, {
            verifyNodeId: node.id,
            visionPlan: plan,
            harvest,
            sizing: starter.sizing,
            round: node.meta.round,
            stage: node.meta.stage,
            diffStats,
            builderNodeIds: node.meta.writerIds || ['lexer', 'parser'],
          });
          if (!next.ok) {
            throw Object.assign(new Error(next.message), { code: next.code, fatal: true });
          }
          return { output: report, subgraphPatch: next.subgraphPatch, costUsd: 0 };
        }
        if (node.role === 'audit') {
          return {
            output: {
              passed: true,
              summary: 'Independent audit verified all invariants.',
              checks: [{ id: 'invariants', passed: true, evidence: 'No boundary defects found.' }],
              defects: [],
            },
            costUsd: 0.08,
          };
        }
        if (node.role === 'present') {
          const brief = {
            headline: 'Built and verified zero-dep parser module.',
            what_changed: ['Added src/lexer.js and src/parser.js'],
            verification: ['[PASS] unit: node --test test/parser.test.js (exit=0)'],
            tradeoffs_and_limits: ['Recursive descent favors clarity over parser-generator speed'],
          };
          return { output: brief, costUsd: 0.01 };
        }
        throw new Error(`Unexpected node ${node.id}`);
      },
    });

    const summary = await eng.start();
    return { summary, executed, seats, eng };
  }

  // Scenario A: light happy path (no simplify, no audit, no repair)
  const light = await runScenario({
    goal: 'Build a small helper parser module',
    sizing: 'light',
    verifyOutcomes: [true],
  });
  assert.equal(light.summary.status, 'completed');
  assert.ok(!light.executed.includes('simplify'));
  assert.ok(!light.executed.includes('audit'));
  assert.ok(!light.executed.some(id => id.startsWith('repair_')));
  assert.equal(light.executed[light.executed.length - 1], 'present');
  assert.equal(light.seats.present.executor, 'tool_less');

  // Scenario B: standard fails verify_1 -> repair_1 gets exact stderr -> verify_2 passes -> simplify -> verify_post_simplify_1 -> present
  const std = await runScenario({
    goal: 'Build parser feature',
    sizing: 'standard',
    verifyOutcomes: [false, true, true],
    diffStats: { filesChanged: 2, linesChanged: 180, files: ['src/lexer.js', 'src/parser.js'] },
  });
  assert.equal(std.summary.status, 'completed');
  assert.ok(std.executed.includes('repair_1'));
  assert.ok(std.executed.includes('verify_2'));
  assert.ok(std.executed.includes('simplify'));
  assert.ok(std.executed.includes('verify_post_simplify_1'));
  assert.ok(!std.executed.includes('audit'));
  assert.match(std.eng.nodes.get('repair_1').prompt, /AssertionError: expected 2 to equal 3/);

  // Scenario C: deep mode runs fresh-context cross-family audit after simplify re-verify
  const deep = await runScenario({
    goal: 'Architect production parser engine',
    sizing: 'deep',
    verifyOutcomes: [true, true],
    diffStats: { filesChanged: 2, linesChanged: 180, files: ['src/lexer.js', 'src/parser.js'] },
    descriptors: [
      // Force implement tasks onto claude (anthropic) while codex (openai) is available for independent audit
      FULL_DESCRIPTORS[0],
      FULL_DESCRIPTORS[1],
    ],
  });
  assert.equal(deep.summary.status, 'completed');
  assert.ok(deep.executed.includes('audit'));
  assert.notEqual(
    deep.seats.audit.family,
    deep.seats.lexer.family,
    `audit (${deep.seats.audit.family}) should pick an independent model family from builder (${deep.seats.lexer.family})`
  );

  // Scenario D: Default-FAIL when checks keep failing past maxRepairRounds
  const failed = await runScenario({
    goal: 'Broken build',
    sizing: 'light', // maxRepairRounds = 1 -> verify_1 fails -> repair_1 -> verify_2 fails -> loud FAIL
    verifyOutcomes: [false, false],
  });
  assert.equal(failed.summary.status, 'failed');
  assert.ok(failed.executed.includes('repair_1'));
  assert.ok(failed.executed.includes('verify_2'));
  assert.ok(!failed.executed.includes('present'));
});

test('multi-model vision cross-pollination: parallel fan-out, quorum tolerance on partial failure, and clean opt-out', async () => {
  const caps = {
    look: { state: 'supported' },
    ask: { state: 'supported' },
    full: { state: 'supported' },
    nativeFork: { state: 'supported' },
    steer: { state: 'supported' },
    images: { state: 'supported' },
  };
  const FOUR_HARNESSES = [
    { id: 'codex', account: 'default', available: true, defaultModelId: 'gpt-6.3-astra', models: [{ id: 'gpt-6.3-astra', label: 'GPT-6.3-Astra' }], capabilities: caps },
    { id: 'agy', account: 'default', available: true, defaultModelId: 'gemini-4-neon', models: [{ id: 'gemini-4-neon', label: 'Gemini Neon' }], capabilities: { ...caps, nativeFork: { state: 'unsupported' }, steer: { state: 'unsupported' } } },
    { id: 'pi', account: 'default', available: true, defaultModelId: 'claude-code/claude-opus-5-6', models: [{ id: 'claude-code/claude-opus-5-6', label: 'claude-opus-5-6' }], capabilities: caps },
    { id: 'muse', account: 'default', available: true, defaultModelId: 'muse-wonder-full-1.0', models: [{ id: 'muse-wonder-full-1.0', label: 'muse-wonder-full-1.0' }], capabilities: { ...caps, steer: { state: 'unsupported' } } },
  ];

  // 1. Light & standard default to single planner (never forced!)
  const lightStarter = createInitialBuildGraph({ goal: 'Build helper', sizing: 'light', descriptors: FOUR_HARNESSES });
  assert.equal(lightStarter.multiModelVision.active, false);
  assert.equal(lightStarter.nodes.filter(n => n.role === 'propose').length, 0);

  const stdDefault = createInitialBuildGraph({ goal: 'Build feature', sizing: 'standard', descriptors: FOUR_HARNESSES });
  assert.equal(stdDefault.multiModelVision.active, false);

  // 2. Deep defaults to multi-model vision (and respects explicit multiModelVision: false opt-out!)
  const deepOptOut = createInitialBuildGraph({ goal: 'Build system', sizing: 'deep', descriptors: FOUR_HARNESSES, options: { multiModelVision: false } });
  assert.equal(deepOptOut.multiModelVision.active, false);

  // 3. Explicit opt-in on standard with web_search fans out across ALL 4 harnesses while
  //    giving `web_search` ONLY to harnesses that actually support it (codex, agy) and NOT pi/muse!
  const stdMulti = createInitialBuildGraph({
    goal: 'Build a next-gen Julia dataframe library better than dplyr with latest prior art',
    sizing: 'standard',
    descriptors: FOUR_HARNESSES,
    options: { multiModelVision: true, webSearch: true },
  });
  assert.equal(stdMulti.multiModelVision.active, true);
  const propNodes = stdMulti.nodes.filter(n => n.role === 'propose');
  assert.equal(propNodes.length, 4);
  const piProp = propNodes.find(n => n.pinSeat.harness === 'pi');
  const agyProp = propNodes.find(n => n.pinSeat.harness === 'agy');
  assert.ok(!piProp.needs.includes('web_search'), 'Pi proposer must NOT require unsupported web_search');
  assert.ok(agyProp.needs.includes('web_search'), 'Antigravity proposer gets live web_search');

  // 4. Quorum tolerance: 1 of 4 proposers fails -> vision_plan STILL synthesizes the 3 surviving proposals & run completes!
  let synthesizerInputs = null;
  const eng = new ComputeGraphEngine({
    runId: 'cgrun_quorum_ok',
    graph: stdMulti,
    routerCtx: { descriptors: FOUR_HARNESSES },
    options: { maxConcurrency: 4, assertInvariants: true },
    executor: async ({ node, seat, inputs }) => {
      if (node.id === 'harvest') return { output: { isGit: true, installedTools: ['node', 'git'], files: [] }, costUsd: 0 };
      if (node.role === 'propose') {
        if (seat.harness === 'muse') throw Object.assign(new Error('Simulated Muse timeout'), { fatal: true });
        return {
          output: {
            core_bet: `Bet from ${seat.harness}: crisp zero-overhead pipeline.`,
            architecture_and_primitives: [`${seat.harness} primitive`],
            prior_art_to_steal: ['dplyr + TidierData'],
            sharpest_risks: ['Macro hygiene'],
            verification_strategy: ['Run real Julia test suite'],
          },
          costUsd: 0.05,
        };
      }
      if (node.id === 'vision_plan') {
        synthesizerInputs = inputs;
        return { output: sampleVisionPlan(), costUsd: 0.1 };
      }
      throw new Error(`Unexpected node ${node.id}`);
    },
  });
  const res = await eng.start();
  assert.equal(res.status, 'completed', `Expected run to succeed with 3/4 quorum proposals, got ${res.status}: ${res.error}`);
  assert.equal(res.nodes.propose_muse.status, 'failed');
  assert.equal(res.nodes.vision_plan.status, 'completed');
  const receivedProposals = Object.keys(synthesizerInputs).filter(k => k.startsWith('propose_'));
  assert.equal(receivedProposals.length, 3, 'Synthesizer must receive all 3 surviving proposals');
  assert.ok(!receivedProposals.includes('propose_muse'));

  // 5. All 4 proposers fail -> vision_plan skipped -> loud run failure!
  const engAllFail = new ComputeGraphEngine({
    runId: 'cgrun_quorum_fail',
    graph: stdMulti,
    routerCtx: { descriptors: FOUR_HARNESSES },
    options: { maxConcurrency: 4, assertInvariants: true },
    executor: async ({ node }) => {
      if (node.id === 'harvest') return { output: { isGit: true, installedTools: ['node', 'git'], files: [] }, costUsd: 0 };
      if (node.role === 'propose') throw Object.assign(new Error('All providers down'), { fatal: true });
      throw new Error(`Should not launch ${node.id}`);
    },
  });
  const failRes = await engAllFail.start();
  assert.equal(failRes.status, 'failed');
  assert.equal(failRes.nodes.vision_plan.status, 'skipped');

  // 6. Single-harness machine degrades gracefully to 1 planner even when multiModelVision: true
  const singleMachine = createInitialBuildGraph({
    goal: 'Build package',
    sizing: 'deep',
    descriptors: [FOUR_HARNESSES[0]],
    options: { multiModelVision: true },
  });
  assert.equal(singleMachine.multiModelVision.active, false);
  assert.equal(singleMachine.nodes.filter(n => n.role === 'propose').length, 0);
});

test('ai-programs.js: strictly tool-less cg_present and cg_prompt_detect render and execute cleanly', async t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-ai-programs-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));

  const replyMap = {
    cg_present: [
      '<headline>',
      'Implemented and verified the zero-dep parser module.',
      '</headline>',
      '<what_changed>',
      '["Added src/lexer.js for tokenization", "Added src/parser.js for AST parsing"]',
      '</what_changed>',
      '<verification>',
      '["[PASS] unit: node --test test/parser.test.js (exit=0)"]',
      '</verification>',
      '<tradeoffs_and_limits>',
      '["Recursive descent prioritizes error clarity over streaming throughput"]',
      '</tradeoffs_and_limits>',
    ].join('\n'),
    cg_prompt_detect: [
      '<mode>',
      'compute_graph',
      '</mode>',
      '<sizing>',
      'standard',
      '</sizing>',
      '<confidence>',
      '0.92',
      '</confidence>',
      '<reason>',
      'User asked to build a complete new module with automated tests.',
      '</reason>',
    ].join('\n'),
  };

  const programs = createAiPrograms({
    piExec: async m => {
      const fnName = (m.system.match(/^Function:\s*(\S+)/) || [])[1];
      return {
        role: 'assistant',
        content: [{ type: 'text', text: replyMap[fnName] || '' }],
        stopReason: 'stop',
        provider: 'openai-codex',
        model: 'gpt-x',
        usage: { input: 100, output: 40, cacheRead: 0, cacheWrite: 0, totalTokens: 140 },
      };
    },
    chatPost: async () => ({ status: 200, json: {} }),
    voiceEndpoint: () => ({ url: 'http://voice', model: 'qwen', timeoutMs: 1000 }),
    lm: () => 'openai-codex/gpt-x',
    logFolder: () => folder,
  });

  const inputs = formatDeliveryBriefInputs({
    goal: 'Build a zero-dep parser module',
    visionPlan: sampleVisionPlan(),
    mergeResult: { changedFiles: ['src/lexer.js', 'src/parser.js'], diffStat: '2 files changed' },
    verifyReport: { checks: [{ id: 'unit', command: 'node --test', passed: true, exitCode: 0, durationMs: 30 }] },
    runStats: { sizing: 'light', durationMs: 12500, spentUsd: 0.42, seatsUsed: ['claude/opus', 'tool_less/gpt-x'] },
  });

  const presented = await programs.run('cg_present', inputs, { caller: { purpose: 'cg_present' } });
  const schemaCheck = validateSchema(DELIVERY_BRIEF_SCHEMA, presented.outputs, '$');
  assert.equal(schemaCheck.ok, true, JSON.stringify(schemaCheck.errors));
  assert.equal(presented.outputs.headline, 'Implemented and verified the zero-dep parser module.');

  const detected = await programs.run('cg_prompt_detect', {
    prompt: 'Build a complete standalone webhook retry queue package with SQLite persistence and tests.',
    project_summary: 'Node.js API service',
    conversation_state: 'new',
  });
  assert.equal(detected.outputs.mode, 'compute_graph');
  assert.equal(detected.outputs.sizing, 'standard');
  assert.ok(detected.outputs.confidence > 0.8);
});
