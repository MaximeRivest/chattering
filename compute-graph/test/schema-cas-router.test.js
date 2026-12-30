'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  VISION_PLAN_SCHEMA,
  validateSchema,
  normalizeRepoPath,
  pathsOverlap,
  analyzeGraph,
  validateGraphPreflight,
} = require('../schema.js');
const {
  canonicalJson,
  interfaceDigest,
  versionDigest,
  setupDigest,
  actionDigest,
  outputDigest,
  createMemoryCas,
} = require('../cas.js');
const {
  inferModelFamily,
  extractModelVersion,
  isNamedAlternateSeat,
  isSecondaryPiProvider,
  computeFamilyFrontiers,
  resolveNodeSeat,
  recommendFrontierSeats,
} = require('../router.js');
const { ComputeGraphEngine } = require('../engine.js');

const SAMPLE_DESCRIPTORS = [
  {
    id: 'agy',
    account: 'default',
    available: true,
    defaultModelId: 'gemini-4-neon',
    models: [{ id: 'gemini-4-neon' }, { id: 'gemini-4-flash' }],
    capabilities: {
      look: { state: 'supported' },
      ask: { state: 'supported' },
      full: { state: 'supported' },
      nativeFork: { state: 'unsupported' },
      steer: { state: 'unsupported' },
      images: { state: 'supported' },
    },
  },
  {
    id: 'claude',
    account: 'default',
    available: true,
    defaultModelId: 'claude-opus-5-6',
    models: [{ id: 'claude-opus-5-6' }, { id: 'claude-haiku-5-5' }],
    capabilities: {
      look: { state: 'supported' },
      ask: { state: 'supported' },
      full: { state: 'supported' },
      nativeFork: { state: 'supported' },
      steer: { state: 'unsupported' },
      images: { state: 'supported' },
    },
  },
  {
    id: 'codex',
    account: 'default',
    available: true,
    defaultModelId: 'gpt-6.3-astra',
    models: [{ id: 'gpt-6.3-astra' }, { id: 'gpt-6-luna' }],
    capabilities: {
      look: { state: 'supported' },
      ask: { state: 'supported' },
      full: { state: 'supported' },
      nativeFork: { state: 'supported' },
      steer: { state: 'supported' },
      images: { state: 'supported' },
    },
  },
  {
    id: 'pi',
    account: 'default',
    available: true,
    defaultModelId: 'openai-codex/gpt-6.3-astra',
    models: [
      { id: 'openai-codex/gpt-6.3-astra' },
      { id: 'claude-code/claude-opus-5-6' },
      { id: 'claude-code/claude-haiku-5-5' },
    ],
    capabilities: {
      look: { state: 'supported' },
      ask: { state: 'supported' },
      full: { state: 'supported' },
      nativeFork: { state: 'supported' },
      steer: { state: 'supported' },
      images: { state: 'supported' },
    },
  },
  {
    id: 'muse',
    account: 'default',
    available: true,
    defaultModelId: 'muse-1',
    models: [{ id: 'muse-1' }],
    capabilities: {
      look: { state: 'supported' },
      ask: { state: 'supported' },
      full: { state: 'supported' },
      nativeFork: { state: 'supported' },
      steer: { state: 'unsupported' },
      images: { state: 'supported' },
    },
  },
];

test('schema: zero-dep JSON Schema validator checks VISION_PLAN_SCHEMA cleanly', () => {
  const valid = {
    core_bet: 'Deterministic code owns the DAG while harnesses act as ephemeral compute nodes.',
    load_bearing: ['Capability matching prevents starving web search', 'Disjoint file ownership prevents merge corruption'],
    non_goals: ['Not a peer-to-peer multi-agent chatroom'],
    checks: [{ id: 'unit', description: 'Run pure core tests', command: 'node --test compute-graph/test/*.test.js' }],
    tasks: [{ id: 'core', title: 'Build core', kind: 'agent', role: 'implement', needs: ['repo_write'], writeAllowlist: ['compute-graph/'] }],
  };
  assert.equal(validateSchema(VISION_PLAN_SCHEMA, valid).ok, true);

  const bad = { ...valid, core_bet: 'short', checks: [] };
  const res = validateSchema(VISION_PLAN_SCHEMA, bad);
  assert.equal(res.ok, false);
  assert.ok(res.errors.some(e => e.path === '$.core_bet'));
  assert.ok(res.errors.some(e => e.path === '$.checks'));
});

test('schema: path normalization and concurrent vs sequential write ownership', () => {
  assert.equal(normalizeRepoPath('../secret.js').ok, false);
  assert.equal(normalizeRepoPath('/etc/passwd').ok, false);
  assert.equal(normalizeRepoPath('C:\\foo\\bar.js').ok, false);
  assert.equal(normalizeRepoPath('./src//a.js').normalized, 'src/a.js');
  assert.equal(normalizeRepoPath('src/**').normalized, 'src/');

  assert.equal(pathsOverlap('src/', 'src/foo.js'), true);
  assert.equal(pathsOverlap('src/a.js', 'src/a.js'), true);
  assert.equal(pathsOverlap('src/a', 'src/ab.js'), false);
  assert.equal(pathsOverlap('src/a.js', 'src/b.js'), false);
  assert.equal(pathsOverlap('**', 'anywhere/file.js'), true);

  // Parallel writers touching overlapping files -> REJECTED
  const parallelOverlap = validateGraphPreflight({
    nodes: [
      { id: 'plan', kind: 'agent', role: 'plan', needs: ['repo_read'] },
      { id: 'w1', kind: 'agent', role: 'implement', deps: ['plan'], needs: ['repo_write'], writeAllowlist: ['src/'] },
      { id: 'w2', kind: 'agent', role: 'implement', deps: ['plan'], needs: ['repo_write'], writeAllowlist: ['src/sub/foo.js'] },
    ],
  });
  assert.equal(parallelOverlap.ok, false);
  assert.ok(parallelOverlap.errors.some(e => e.code === 'OVERLAPPING_WRITE_ALLOWLIST'));

  // Sequential writers (w1 -> w2) touching the same file -> ALLOWED
  const sequentialSame = validateGraphPreflight({
    nodes: [
      { id: 'w1', kind: 'agent', role: 'implement', needs: ['repo_write'], writeAllowlist: ['src/foo.js'] },
      { id: 'w2', kind: 'agent', role: 'simplify', deps: ['w1'], needs: ['repo_write'], writeAllowlist: ['src/foo.js'] },
    ],
  });
  assert.equal(sequentialSame.ok, true);

  // Concurrent writer omitting writeAllowlist -> REJECTED
  const missingAllowlist = validateGraphPreflight({
    nodes: [
      { id: 'w1', kind: 'agent', role: 'implement', needs: ['repo_write'], writeAllowlist: ['src/a.js'] },
      { id: 'w2', kind: 'agent', role: 'implement', needs: ['repo_write'] },
    ],
  });
  assert.equal(missingAllowlist.ok, false);
  assert.ok(missingAllowlist.errors.some(e => e.code === 'MISSING_WRITE_ALLOWLIST'));
});

test('schema: static preflight catches cycles, missing tools, capability mismatch, and budget overrun', () => {
  const cyc = analyzeGraph([
    { id: 'a', kind: 'mechanical', role: 'harvest', deps: ['b'] },
    { id: 'b', kind: 'mechanical', role: 'verify', deps: ['a'] },
  ]);
  assert.deepEqual(cyc.cycleNodes, ['a', 'b']);

  const missingTool = validateGraphPreflight(
    {
      nodes: [
        { id: 'v', kind: 'mechanical', role: 'verify', requiredTools: ['node', 'quint'] },
      ],
    },
    { installedTools: new Set(['node', 'git', 'rg']) }
  );
  assert.equal(missingTool.ok, false);
  assert.ok(missingTool.errors.some(e => e.code === 'MISSING_REQUIRED_TOOL' && e.detail.tool === 'quint'));

  const overBudget = validateGraphPreflight({
    budget: { maxUsd: 1.0 },
    nodes: [
      { id: 'n1', kind: 'agent', role: 'plan', estimatedCostUsd: 0.7 },
      { id: 'n2', kind: 'agent', role: 'implement', deps: ['n1'], estimatedCostUsd: 0.6 },
    ],
  });
  assert.equal(overBudget.ok, false);
  assert.ok(overBudget.errors.some(e => e.code === 'BUDGET_PREFLIGHT_EXCEEDED'));
});

test('cas: interface ⊂ version ⊂ setup hierarchy and semantic early cutoff', () => {
  const node = {
    id: 'plan',
    kind: 'agent',
    role: 'plan',
    needs: ['repo_read'],
    prompt: 'Design cleanly.',
    writeAllowlist: [],
  };
  const i1 = interfaceDigest(node);
  const v1 = versionDigest(node);
  const sClaude = setupDigest(node, { executor: 'agent', harness: 'claude', account: 'default', model: 'claude-opus-5-6' });
  const sCodex = setupDigest(node, { executor: 'agent', harness: 'codex', account: 'default', model: 'gpt-6.3-astra' });

  assert.equal(v1, versionDigest({ ...node }));
  assert.notEqual(sClaude, sCodex); // Different setup MUST yield different setupDigest
  assert.equal(i1, interfaceDigest({ ...node, prompt: 'Reworded prompt.' })); // Same interface
  assert.notEqual(v1, versionDigest({ ...node, prompt: 'Reworded prompt.' })); // Different version

  // Canonical JSON ignores key order
  assert.equal(canonicalJson({ b: 1, a: [2, { y: 3, x: 4 }] }), '{"a":[2,{"x":4,"y":3}],"b":1}');

  // Output digest strips volatile timestamps/durations for early cutoff
  const outA = outputDigest({ core_bet: 'hello', ts: 1000, durationMs: 42, runId: 'r1' });
  const outB = outputDigest({ core_bet: 'hello', ts: 9999, durationMs: 999, runId: 'r2' });
  assert.equal(outA, outB);

  const a1 = actionDigest({ setupDigest: sClaude, inputDigests: { harvest: outA }, repoTreeSha: 'abc' });
  const a2 = actionDigest({ setupDigest: sClaude, inputDigests: { harvest: outB }, repoTreeSha: 'abc' });
  assert.equal(a1, a2);

  // Single-flight claim/release
  let nowMs = 1000;
  const cas = createMemoryCas({ leaseTtlMs: 5000, now: () => nowMs });
  assert.equal(cas.claim(a1, 'w1').acquired, true);
  assert.equal(cas.claim(a1, 'w2').acquired, false);
  nowMs += 6000;
  assert.equal(cas.claim(a1, 'w2').acquired, true); // Lease expired cleanly
  assert.equal(cas.release(a1, 'w2'), true);
});

test('router: enforces verified capabilities, agy 186KB cap, cross-family independence, and quota reserve', () => {
  // 1. tool_less (ai-programs.js) MUST loudly refuse web_search!
  const toolLessWeb = resolveNodeSeat(
    { id: 'search', kind: 'tool_less', role: 'research', needs: ['web_search'] },
    { descriptors: SAMPLE_DESCRIPTORS }
  );
  assert.equal(toolLessWeb.ok, false);
  assert.equal(toolLessWeb.code, 'CAPABILITY_MISMATCH');

  // 2. Pi MUST be rejected for web_search; agy/claude/codex qualify (agy preferred for research)
  const piWeb = resolveNodeSeat(
    { id: 'search', kind: 'agent', role: 'research', needs: ['web_search'], accessMode: 'look', pinSeat: { harness: 'pi' } },
    { descriptors: SAMPLE_DESCRIPTORS }
  );
  assert.equal(piWeb.ok, false);
  assert.equal(piWeb.code, 'NO_ELIGIBLE_SEAT');
  assert.ok(piWeb.rejections.some(r => r.candidate === 'pi:default' && r.code === 'CAPABILITY_MISMATCH'));

  const autoWeb = resolveNodeSeat(
    { id: 'search', kind: 'agent', role: 'research', needs: ['web_search'], accessMode: 'look' },
    { descriptors: SAMPLE_DESCRIPTORS }
  );
  assert.equal(autoWeb.ok, true);
  assert.equal(autoWeb.seat.harness, 'agy');
  assert.ok(autoWeb.seat.provides.includes('web_search'));

  // 3. Antigravity 186 KB prompt ceiling enforced strictly
  const agyTooBig = resolveNodeSeat(
    {
      id: 'big',
      kind: 'agent',
      role: 'plan',
      needs: ['repo_read'],
      accessMode: 'look',
      promptBytes: 220000,
      allowFileSpill: false,
      pinSeat: { harness: 'agy' },
    },
    { descriptors: SAMPLE_DESCRIPTORS }
  );
  assert.equal(agyTooBig.ok, false);
  assert.ok(agyTooBig.rejections.some(r => r.code === 'PROMPT_BYTES_EXCEEDED'));

  const agySpill = resolveNodeSeat(
    {
      id: 'big',
      kind: 'agent',
      role: 'plan',
      needs: ['repo_read'],
      accessMode: 'look',
      promptBytes: 220000,
      allowFileSpill: true,
      pinSeat: { harness: 'agy' },
    },
    { descriptors: SAMPLE_DESCRIPTORS }
  );
  assert.equal(agySpill.ok, true);
  assert.equal(agySpill.requiresFileSpill, true);

  // 4. Cross-family independence recognizes Pi's Anthropic model as `anthropic`!
  assert.equal(inferModelFamily('pi', 'claude-code/claude-opus-5-6'), 'anthropic');
  assert.equal(inferModelFamily('pi', 'openai-codex/gpt-6.3-astra'), 'openai');
  const auditRes = resolveNodeSeat(
    { id: 'audit', kind: 'agent', role: 'audit', needs: ['repo_read'], accessMode: 'look' },
    { descriptors: SAMPLE_DESCRIPTORS, excludeFamilies: ['anthropic'] }
  );
  assert.equal(auditRes.ok, true);
  assert.notEqual(auditRes.seat.family, 'anthropic');

  // 5. Quota exhaustion below reserve routes to warm seat or returns QUOTA_EXHAUSTED_WAITABLE
  const warmFallback = resolveNodeSeat(
    { id: 'research', kind: 'agent', role: 'research', needs: ['web_search'], accessMode: 'look' },
    {
      descriptors: SAMPLE_DESCRIPTORS,
      now: () => 1000,
      planLimits: { 'agy:default': { remainingPct: 5, resetAtMs: 50000 } },
    }
  );
  assert.equal(warmFallback.ok, true);
  assert.notEqual(warmFallback.seat.harness, 'agy');

  const allExhausted = resolveNodeSeat(
    { id: 'research', kind: 'agent', role: 'research', needs: ['web_search'], accessMode: 'look', pinSeat: { harness: 'agy' } },
    {
      descriptors: SAMPLE_DESCRIPTORS,
      now: () => 1000,
      planLimits: { 'agy:default': { exhausted: true, resetAtMs: 25000 } },
    }
  );
  assert.equal(allExhausted.ok, false);
  assert.equal(allExhausted.code, 'QUOTA_EXHAUSTED_WAITABLE');
  assert.equal(allExhausted.waitUntilMs, 25000);

  // 6. Non-Linux without bwrap marks agy `look` unsupported -> router automatically disqualifies agy
  const nonLinux = SAMPLE_DESCRIPTORS.map(d =>
    d.id === 'agy' ? { ...d, capabilities: { ...d.capabilities, look: { state: 'unsupported', reason: 'needs bwrap' } } } : d
  );
  const resNonLinux = resolveNodeSeat(
    { id: 'research', kind: 'agent', role: 'research', needs: ['web_search'], accessMode: 'look', pinSeat: { harness: 'agy' } },
    { descriptors: nonLinux }
  );
  assert.equal(resNonLinux.ok, false);
  assert.ok(resNonLinux.rejections.some(r => r.code === 'ACCESS_UNSUPPORTED'));
});

test('router: frontier generation scoring, named-account isolation, subscription pool quota, and parallel swarm spreading', async () => {
  // 1. Version parsing across families, provider prefixes, and release date suffixes
  assert.equal(extractModelVersion('claude-code/claude-opus-5-6'), 5.6);
  assert.equal(extractModelVersion('claude-opus-4-6'), 4.6);
  assert.equal(extractModelVersion('anthropic/claude-opus-4-5-20251101'), 4.5);
  assert.equal(extractModelVersion('gpt-6.3-astra'), 6.3);
  assert.equal(extractModelVersion('gemini-4-neon'), 4);
  assert.equal(extractModelVersion('google-vertex/gemini-3.1-pro-preview'), 3.1);
  assert.equal(extractModelVersion('xai/grok-4.7'), 4.7);
  assert.equal(extractModelVersion('kimi-coding/k3.1-pro'), 3.1);
  assert.equal(extractModelVersion('gemini-helium'), null);

  assert.equal(isNamedAlternateSeat('claude', 'bigspin', 'claude-opus-4-6'), true);
  assert.equal(isNamedAlternateSeat('pi', 'default', 'claude-code-bigspin/claude-opus-5-6'), true);
  assert.equal(isNamedAlternateSeat('pi', 'default', 'claude-code/claude-opus-5-6'), false);
  assert.equal(isSecondaryPiProvider('pi', 'openrouter/~anthropic/claude-opus-latest'), true);
  assert.equal(isSecondaryPiProvider('pi', 'homelab/qwen/qwen3.8-27b'), true);
  assert.equal(isSecondaryPiProvider('pi', 'claude-code/claude-opus-5-6'), false);

  // 2. Realistic multi-account catalog mirroring production lambda
  const capsAll = {
    look: { state: 'supported' },
    ask: { state: 'supported' },
    full: { state: 'supported' },
    nativeFork: { state: 'supported' },
    steer: { state: 'supported' },
    images: { state: 'supported' },
  };
  const PROD_DESCRIPTORS = [
    {
      id: 'agy', account: 'default', available: true, defaultModelId: 'gemini-4-neon',
      models: [{ id: 'gemini-4-neon' }, { id: 'gemini-4-carbon' }, { id: 'gemini-helium' }, { id: 'claude-opus-5-5' }],
      capabilities: { ...capsAll, nativeFork: { state: 'unsupported' }, steer: { state: 'unsupported' } },
    },
    {
      id: 'agy', account: 'agy-bigspin', available: true, defaultModelId: 'gemini-helium',
      models: [{ id: 'gemini-helium' }, { id: 'gemini-4-hydrogen' }],
      capabilities: { ...capsAll, nativeFork: { state: 'unsupported' }, steer: { state: 'unsupported' } },
    },
    {
      id: 'claude', account: 'default', available: true, defaultModelId: 'claude-opus-4-6',
      models: [{ id: 'claude-opus-4-6' }, { id: 'claude-sonnet-4-6' }, { id: 'claude-haiku-4-5' }],
      capabilities: { ...capsAll, steer: { state: 'unsupported' } },
    },
    {
      id: 'claude', account: 'bigspin', available: true, defaultModelId: 'claude-opus-4-6',
      models: [{ id: 'claude-opus-4-6' }, { id: 'claude-sonnet-4-6' }],
      capabilities: { ...capsAll, steer: { state: 'unsupported' } },
    },
    {
      id: 'codex', account: 'default', available: true, defaultModelId: 'gpt-6.3-astra',
      models: [{ id: 'gpt-6.3-astra' }, { id: 'gpt-6.2-astra' }, { id: 'gpt-5.6-luna' }],
      capabilities: capsAll,
    },
    {
      id: 'pi', account: 'default', available: true, defaultModelId: 'anthropic/claude-opus-4-8',
      models: [
        { id: 'anthropic/claude-opus-4-8' },
        { id: 'anthropic/claude-opus-5-6' },
        { id: 'claude-code/claude-opus-5-6' },
        { id: 'claude-code-bigspin/claude-opus-5-6' },
        { id: 'openai-codex/gpt-6.3-astra' },
        { id: 'google-vertex/gemini-4-neon' },
        { id: 'xai/grok-4.7' },
        { id: 'openrouter/~anthropic/claude-opus-latest' },
        { id: 'homelab/qwen/qwen3.8-27b' },
      ],
      capabilities: capsAll,
    },
    {
      id: 'muse', account: 'default', available: true, defaultModelId: 'muse-wonder-1.0',
      models: [{ id: 'muse-wonder-1.0' }, { id: 'muse-wonder-full-1.0' }, { id: 'muse-spark-1.3' }],
      capabilities: { ...capsAll, steer: { state: 'unsupported' } },
    },
  ];

  // Verify google flagshipMax is 4 (gemini-4-neon must NEVER be misclassified as light via "mini"!)
  const frontiers = computeFamilyFrontiers(PROD_DESCRIPTORS);
  assert.equal(frontiers.get('google').flagshipMax, 4);
  assert.equal(frontiers.get('anthropic').flagshipMax, 5.6);
  assert.equal(frontiers.get('openai').flagshipMax, 6.3);

  // Vision plan with web_search picks latest frontier agy/gemini-4-neon (NEVER stale claude-opus-4-6 or bigspin!)
  const vp = resolveNodeSeat(
    { id: 'vision_plan', kind: 'agent', role: 'plan', needs: ['repo_read', 'web_search'], accessMode: 'look' },
    { descriptors: PROD_DESCRIPTORS }
  );
  assert.equal(vp.ok, true);
  assert.equal(vp.seat.harness, 'agy');
  assert.equal(vp.seat.account, 'default');
  assert.equal(vp.seat.model, 'gemini-4-neon');

  // Engine spreads 4 concurrent `implement` workers across 4 distinct frontier harnesses/families!
  const chosenSeats = [];
  const engine = new ComputeGraphEngine({
    runId: 'cgrun_frontier_spread',
    routerCtx: { descriptors: PROD_DESCRIPTORS },
    options: { maxConcurrency: 4 },
    graph: {
      nodes: [
        { id: 'w1', kind: 'agent', role: 'implement', needs: ['repo_read', 'repo_write'], writeAllowlist: ['src/a.js'] },
        { id: 'w2', kind: 'agent', role: 'implement', needs: ['repo_read', 'repo_write'], writeAllowlist: ['src/b.js'] },
        { id: 'w3', kind: 'agent', role: 'implement', needs: ['repo_read', 'repo_write'], writeAllowlist: ['src/c.js'] },
        { id: 'w4', kind: 'agent', role: 'implement', needs: ['repo_read', 'repo_write'], writeAllowlist: ['src/d.js'] },
      ],
    },
    executor: async ({ node, seat }) => {
      chosenSeats.push({ nodeId: node.id, harness: seat.harness, account: seat.account, model: seat.model, family: seat.family });
      await new Promise(r => setTimeout(r, 15));
      return { output: { ok: true }, costUsd: 0.1 };
    },
  });
  const summary = await engine.start();
  assert.equal(summary.status, 'completed');
  assert.equal(chosenSeats.length, 4);
  for (const s of chosenSeats) {
    assert.equal(s.account, 'default', `Must never leak named account: ${JSON.stringify(s)}`);
    assert.notEqual(s.model, 'claude-opus-4-6', 'Must never select stale claude-opus-4-6 when 5.6 exists');
    assert.ok(!s.model.startsWith('claude-code-bigspin/'), 'Must never select named Pi work provider');
    assert.ok(!s.model.startsWith('openrouter/'), 'Must never select openrouter when primary subscriptions exist');
  }
  const distinctFamilies = new Set(chosenSeats.map(s => s.family));
  assert.ok(distinctFamilies.size >= 3, `Expected >=3 distinct frontier families across 4 parallel workers, got: ${JSON.stringify(chosenSeats)}`);

  // Shared subscription pool quota: cooling down `claude:default` also excludes `pi/claude-code/claude-opus-5-6`
  const piClaudeBlocked = resolveNodeSeat(
    { id: 'impl_q', kind: 'agent', role: 'implement', needs: ['repo_write'], pinSeat: { harness: 'pi', model: 'claude-code/claude-opus-5-6' } },
    {
      descriptors: PROD_DESCRIPTORS,
      now: () => 1000,
      planLimits: { 'claude:default': { exhausted: true, resetAtMs: 50000 } },
    }
  );
  assert.equal(piClaudeBlocked.ok, false);
  assert.equal(piClaudeBlocked.code, 'QUOTA_EXHAUSTED_WAITABLE');

  // Explicit user roster unlocks named work account (`claude:bigspin`) and prioritizes chosen seats
  const explicitBigspin = resolveNodeSeat(
    { id: 'impl_work', kind: 'agent', role: 'implement', needs: ['repo_read', 'repo_write'] },
    {
      descriptors: PROD_DESCRIPTORS,
      roster: [{ agentId: 'claude', accountId: 'bigspin', modelId: 'claude-opus-4-6' }],
    }
  );
  assert.equal(explicitBigspin.ok, true);
  assert.equal(explicitBigspin.seat.harness, 'claude');
  assert.equal(explicitBigspin.seat.account, 'bigspin');
  assert.equal(explicitBigspin.seat.model, 'claude-opus-4-6');

  // Explicit 2-seat user roster spreads concurrent tasks strictly across those 2 seats
  const rosterSeats = [];
  const rosterEngine = new ComputeGraphEngine({
    runId: 'cgrun_user_roster',
    routerCtx: {
      descriptors: PROD_DESCRIPTORS,
      roster: [
        { agentId: 'codex', accountId: 'default', modelId: 'gpt-6.3-astra' },
        { agentId: 'pi', accountId: 'default', modelId: 'claude-code/claude-opus-5-6' },
      ],
    },
    options: { maxConcurrency: 2 },
    graph: {
      nodes: [
        { id: 'r1', kind: 'agent', role: 'implement', needs: ['repo_write'], writeAllowlist: ['a.js'] },
        { id: 'r2', kind: 'agent', role: 'implement', needs: ['repo_write'], writeAllowlist: ['b.js'] },
      ],
    },
    executor: async ({ seat }) => {
      rosterSeats.push(`${seat.harness}:${seat.model}`);
      await new Promise(r => setTimeout(r, 15));
      return { output: { ok: true }, costUsd: 0.1 };
    },
  });
  await rosterEngine.start();
  assert.deepEqual(rosterSeats.sort(), ['codex:gpt-6.3-astra', 'pi:claude-code/claude-opus-5-6']);

  // Single-source-of-truth Launch Modal recommendations match exact frontier seats
  const rec = recommendFrontierSeats({ descriptors: PROD_DESCRIPTORS });
  assert.deepEqual(
    rec.recommended.map(s => `${s.agentId}:${s.bestModelId}`),
    [
      'codex:gpt-6.3-astra',
      'agy:gemini-4-neon',
      'pi:claude-code/claude-opus-5-6',
      'muse:muse-wonder-full-1.0',
    ]
  );
  const piRec = rec.recommended.find(s => s.agentId === 'pi');
  assert.match(piRec.bestModelLabel, /claude-code\s*·\s*claude-opus-5-6/);
  assert.ok(rec.other.some(s => s.agentId === 'claude' && s.accountId === 'default' && /outdated/i.test(s.tag || '')));
  assert.ok(rec.other.some(s => s.agentId === 'claude' && s.accountId === 'bigspin' && /named/i.test(s.tag || '')));
  assert.ok(rec.other.some(s => s.agentId === 'agy' && s.accountId === 'agy-bigspin' && /named/i.test(s.tag || '')));
});
