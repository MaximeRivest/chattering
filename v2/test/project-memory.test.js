'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const {
  DEFAULT_MEMORY_BUDGET_CHARS,
  HARNESS_MAX_PROMPT_BYTES,
  utf8ByteLength,
  memoryBudgetForContextWindow,
  clipCleanMarkdown,
  splitIntentDocument,
  selectSpanIndices,
  assembleProjectMemory,
  fitProjectMemoryPart,
} = require('../protocol/project-memory.js');
const {
  DEFAULT_BUDGET_CHARS,
  handoffBudgetForContextWindow,
  buildHandoffContext,
  renderPromptWithHistory,
  renderUserPartsIntoPrompt,
} = require('../protocol/handoff.js');
const { makeAdapterDescriptor, capabilitySupported } = require('../protocol/schema.js');
const files = require('../hands/files.js');
const externalSessions = require('../hands/external-sessions.js');
const { MasterNotebook } = require('../brain/notebook.js');
const { AgentCoordinator } = require('../brain/coordinator.js');
const { createV2Bridge } = require('../brain/v1-bridge.js');

const piAdapter = require('../hands/adapters/pi.js');
const agyAdapter = require('../hands/adapters/agy.js');
const claudeAdapter = require('../hands/adapters/claude.js');
const codexAdapter = require('../hands/adapters/codex.js');
const museAdapter = require('../hands/adapters/muse.js');

function makeQuote(idx, tierTag, bodyLen = 900) {
  const day = String(1 + (idx % 28)).padStart(2, '0');
  const month = String(8 + Math.floor(idx / 28) % 5).padStart(2, '0');
  const filler = `detail-${tierTag}-${idx} `.repeat(Math.ceil(bodyLen / 22)).slice(0, bodyLen);
  return [
    `#### 2026-${month}-${day} — Quote #${idx} (${tierTag})`,
    '',
    `- **Kind:** principle · **Force:** ? · **Weighing:** Important ${tierTag} item #${idx}.`,
    `- **Session:** \`pi:sess-${idx}.jsonl\` · message #${idx}`,
    '',
    `> VERBATIM_${tierTag.toUpperCase()}_${idx}: ${filler} END_QUOTE_${idx}.`,
  ].join('\n');
}

function makeLargeIntentDoc({ coreN = 180, standingN = 320, patternN = 120, supersededN = 30 } = {}) {
  const synth = [
    '# Deep project intent: mega-proj',
    '',
    '## Core intent',
    '',
    'Build a sovereign, local-first workbench with zero silent truncation.',
    '',
    '## Durable principles',
    '',
    '- Fix root causes cleanly.',
    '- Never drop environment or status silently.',
  ].join('\n');

  const tiers = [
    ['Core drives', Array.from({ length: coreN }, (_, i) => makeQuote(i, 'core', 950))],
    ['Standing directions', Array.from({ length: standingN }, (_, i) => makeQuote(i, 'standing', 850))],
    ['Repeated patterns', Array.from({ length: patternN }, (_, i) => makeQuote(i, 'pattern', 700))],
    ['Superseded directions (historical)', Array.from({ length: supersededN }, (_, i) => makeQuote(i, 'superseded', 600))],
  ];

  const evParts = [
    '## Intent evidence',
    '',
    'Verbatim user quotes, weighed against the whole project span.',
  ];
  for (const [label, quotes] of tiers) {
    if (!quotes.length) continue;
    evParts.push('', `### ${label}`, '', quotes.join('\n\n'));
  }
  return `${synth}\n\n${evParts.join('\n')}\n`;
}

function writeExecutable(filePath, content) {
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  return filePath;
}

test('assembleProjectMemory preserves all core docs + AGENTS.md before Intent evidence and cuts only on whole-quote boundaries', () => {
  const hugeIntent = makeLargeIntentDoc({ coreN: 180, standingN: 320, patternN: 120, supersededN: 30 });
  assert.ok(hugeIntent.length > 550000, `expected >550K intent doc, got ${hugeIntent.length}`);

  const res = assembleProjectMemory({
    projectName: 'mega-proj',
    hubDocs: [
      { kind: 'overview', text: '# Project overview: mega-proj\n\nOverview body.', path: '/notes/mega/overview.md' },
      { kind: 'intent', text: hugeIntent, path: '/notes/mega/intent.md' },
      { kind: 'environment', text: '# Environment\n\nUNIQUE_ENV_COMMAND: node --test', path: '/notes/mega/environment.md' },
      { kind: 'status', text: '# Status\n\nUNIQUE_STATUS_TODO: ship clean memory', path: '/notes/mega/status.md' },
    ],
    localRules: [
      { name: 'AGENTS.md', text: '# Working on mega-proj\n\nUNIQUE_AGENTS_RULE: always verify.', path: '/proj/AGENTS.md' },
    ],
    readme: { name: 'README.md', text: 'SHOULD_NOT_APPEAR_README', path: '/proj/README.md' },
  });

  assert.ok(res);
  assert.ok(res.charCount <= DEFAULT_MEMORY_BUDGET_CHARS, `charCount ${res.charCount} <= ${DEFAULT_MEMORY_BUDGET_CHARS}`);
  assert.ok(res.charCount > 350000, `uses ~100K-token budget generously (got ${res.charCount})`);
  assert.equal(res.truncated, true);

  // All 4 core docs + AGENTS.md MUST appear in full BEFORE `## Intent evidence`!
  const evPos = res.text.indexOf('## Intent evidence');
  assert.ok(evPos > 0);
  assert.ok(res.text.indexOf('Overview body.') < evPos);
  assert.ok(res.text.indexOf('Build a sovereign, local-first workbench') < evPos);
  assert.ok(res.text.indexOf('UNIQUE_ENV_COMMAND: node --test') > 0 && res.text.indexOf('UNIQUE_ENV_COMMAND: node --test') < evPos);
  assert.ok(res.text.indexOf('UNIQUE_STATUS_TODO: ship clean memory') > 0 && res.text.indexOf('UNIQUE_STATUS_TODO: ship clean memory') < evPos);
  assert.ok(res.text.indexOf('UNIQUE_AGENTS_RULE: always verify.') > 0 && res.text.indexOf('UNIQUE_AGENTS_RULE: always verify.') < evPos);
  // README fallback must NOT leak when hub docs / local rules exist!
  assert.equal(res.text.includes('SHOULD_NOT_APPEAR_README'), false);

  // Core drives (180 quotes) fit 100%; Standing directions trimmed cleanly across full span (oldest + newest present!).
  assert.ok(res.text.includes('VERBATIM_CORE_0:'));
  assert.ok(res.text.includes('VERBATIM_CORE_179:'));
  assert.ok(res.text.includes('VERBATIM_STANDING_0:'), 'oldest standing quote preserved');
  assert.ok(res.text.includes('VERBATIM_STANDING_319:'), 'newest standing quote preserved');
  assert.ok(res.text.includes('VERBATIM_STANDING_159:') || res.text.includes('VERBATIM_STANDING_160:'), 'middle standing quote preserved');

  // Every included quote ends cleanly (zero mid-quote slicing!)
  const quoteMatches = [...res.text.matchAll(/VERBATIM_(?:CORE|STANDING|PATTERN|SUPERSEDED)_(\d+):/g)];
  assert.ok(quoteMatches.length > 200);
  for (const m of quoteMatches) {
    assert.ok(res.text.includes(`END_QUOTE_${m[1]}.`), `quote #${m[1]} was not sliced mid-quote`);
  }

  // Honest omission footer + actionable retrieval pointer
  assert.match(res.text, /Project memory budget: included 180\/180 Core drives/);
  assert.match(res.text, /records_search.*mega-proj/);
  assert.match(res.text, /\/notes\/mega\/intent\.md/);
  assert.ok(res.omitted && res.omitted.evidenceQuotesOmitted > 0);
  assert.deepEqual(res.sources, [
    '/notes/mega/overview.md',
    '/notes/mega/intent.md',
    '/notes/mega/environment.md',
    '/notes/mega/status.md',
    '/proj/AGENTS.md',
  ]);
});

test('splitIntentDocument & assembleProjectMemory support legacy flat intent.md, minimal human seed, and tight budgets without breaking code fences', () => {
  // 1. Legacy pre-pyramid flat format (`### YYYY-MM-DD — ...`)
  const legacy = [
    '# Deep project intent: legacy-proj',
    '',
    '## Core intent',
    '',
    'Legacy synthesis.',
    '',
    '## Intent evidence',
    '',
    '### 2026-08-14 — First session',
    '',
    '> Keep it fast.',
    '',
    '### 2026-08-20 — Second session',
    '',
    '> Keep it simple.',
  ].join('\n');
  const split = splitIntentDocument(legacy);
  assert.equal(split.tiers.length, 1);
  assert.equal(split.tiers[0].quotes.length, 2);

  // 2. Human-written seed (no `## Intent evidence`)
  const seed = '# fresh — intent\n\nWritten by the user at project creation (2026-12-25).\n\nBuild an e-ink reader.';
  const seedRes = assembleProjectMemory({
    projectName: 'fresh',
    hubDocs: [{ kind: 'intent', text: seed, path: '/notes/fresh/intent.md' }],
  });
  assert.equal(seedRes.truncated, false);
  assert.ok(seedRes.text.includes('Build an e-ink reader.'));

  // 3. Code-fence safety in clipCleanMarkdown
  const fenced = 'Intro paragraph.\n\n```js\n' + 'const x = 1;\n'.repeat(200) + '```\n';
  const clipped = clipCleanMarkdown(fenced, 500, '> _[truncated]_');
  assert.ok(clipped.length <= 500);
  assert.equal((clipped.match(/^```/gm) || []).length % 2, 0, 'dangling code fence is cleanly closed');
  assert.ok(clipped.endsWith('> _[truncated]_'));

  // 4. Tight budget water-filling keeps small docs intact and never overflows
  const tight = assembleProjectMemory({
    projectName: 'tight',
    hubDocs: [
      { kind: 'overview', text: 'Short overview.', path: '/o.md' },
      { kind: 'intent', text: '## Core intent\n\n' + 'Intent line.\n\n'.repeat(600) + '\n## Intent evidence\n\n### Core drives\n\n' + makeQuote(0, 'core', 800), path: '/i.md' },
      { kind: 'environment', text: '## Env\n\n' + 'Env detail line.\n\n'.repeat(900), path: '/e.md' },
      { kind: 'status', text: 'Short status.', path: '/s.md' },
    ],
    localRules: [{ name: 'AGENTS.md', text: 'Short agents rule.', path: '/AGENTS.md' }],
    budgetChars: 12000,
  });
  assert.ok(tight.charCount <= 12000);
  assert.equal(tight.truncated, true);
  assert.ok(tight.text.includes('Short overview.'));
  assert.ok(tight.text.includes('Short status.'));
  assert.ok(tight.text.includes('Short agents rule.'));
  // When core docs are already trimmed, zero raw evidence quotes steal core doc budget:
  assert.equal(tight.text.includes('VERBATIM_CORE_0'), false);
  assert.match(tight.text, /Project memory budget:/);

  // 5. selectSpanIndices starts with oldest + newest and covers all unique indices
  const idx = selectSpanIndices(9);
  assert.equal(idx[0], 0);
  assert.equal(idx[1], 8);
  assert.equal(new Set(idx).size, 9);
});

test('loadProjectMemory (files.js) & v1-bridge /api/v2/projects/memory prevent README leak and serve full 400K budget', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-pm-bridge-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const projDir = path.join(tmp, 'demo-proj');
  const notesDir = path.join(tmp, 'notes');
  const memDir = path.join(notesDir, 'projects', 'demo-proj-deadbeef');
  fs.mkdirSync(projDir, { recursive: true });
  fs.mkdirSync(memDir, { recursive: true });

  const hugeIntent = makeLargeIntentDoc({ coreN: 40, standingN: 50, patternN: 10, supersededN: 5 });
  fs.writeFileSync(path.join(memDir, 'overview.md'), '# Overview\nStandalone overview.');
  fs.writeFileSync(path.join(memDir, 'intent.md'), hugeIntent);
  fs.writeFileSync(path.join(memDir, 'environment.md'), '# Env\nStandalone env.');
  fs.writeFileSync(path.join(memDir, 'status.md'), '# Status\nStandalone status.');
  fs.writeFileSync(path.join(projDir, 'README.md'), 'FALLBACK_README_ONLY');

  // 1. Standalone loadProjectMemory: full >100KB fits without 24K chop, and README is NOT added!
  const standalone = await files.loadProjectMemory(projDir, { ...process.env, CHATTERING_NOTES_DIR: notesDir });
  assert.ok(standalone);
  assert.ok(standalone.charCount > 80000, `expected >80KB without 24K chop (got ${standalone.charCount})`);
  assert.equal(standalone.truncated, false);
  assert.ok(standalone.text.includes('Standalone env.'));
  assert.ok(standalone.text.includes('Standalone status.'));
  assert.equal(standalone.text.includes('FALLBACK_README_ONLY'), false);

  // 2. Empty project with only README.md DOES get README fallback
  const bareDir = path.join(tmp, 'bare-proj');
  fs.mkdirSync(bareDir, { recursive: true });
  fs.writeFileSync(path.join(bareDir, 'README.md'), 'BARE_README_TEXT');
  const bareMem = await files.loadProjectMemory(bareDir, { ...process.env, CHATTERING_NOTES_DIR: notesDir });
  assert.ok(bareMem && bareMem.text.includes('BARE_README_TEXT'));

  // 3. Bridged v1-bridge `/api/v2/projects/memory`: hubDocs + raw local worker (no README leak, >24K preserved!)
  const bridge = createV2Bridge({
    dbPath: ':memory:',
    appDir: path.resolve(__dirname, '..', '..'),
    createHost: () => ({
      call: async (op, ...args) => {
        if (op === 'projectMemory') return files.loadProjectMemory(args[0], { ...process.env, CHATTERING_NOTES_DIR: notesDir }, args[1] || {});
        return null;
      },
      stop: () => {},
    }),
    principalFor: () => ({ account: 'owner', env: { ...process.env, CHATTERING_NOTES_DIR: notesDir } }),
    loadSharedProjectMemory: async (_id, { cwd }) => {
      if (cwd === bareDir) return null;
      return {
        projectName: 'demo-proj',
        docs: [
          { kind: 'overview', text: '# Hub overview', path: path.join(memDir, 'overview.md') },
          { kind: 'intent', text: hugeIntent, path: path.join(memDir, 'intent.md') },
          { kind: 'environment', text: '# Hub env\nHUB_ENV_MARKER', path: path.join(memDir, 'environment.md') },
          { kind: 'status', text: '# Hub status\nHUB_STATUS_MARKER', path: path.join(memDir, 'status.md') },
        ],
      };
    },
  });
  t.after(() => bridge.close());

  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    bridge.handleRequest(req, res, u, { user: { id: 'u1', name: 'Maxime' } }).then(handled => {
      if (!handled && !res.writableEnded) { res.writeHead(404); res.end(); }
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => { try { srv.closeAllConnections(); } catch {} srv.close(); });
  const base = `http://127.0.0.1:${srv.address().port}`;

  const r1 = await (await fetch(`${base}/api/v2/projects/memory?cwd=${encodeURIComponent(projDir)}&projectId=demo-proj`)).json();
  assert.ok(r1.memory && r1.memory.charCount > 80000);
  assert.ok(r1.memory.text.includes('HUB_ENV_MARKER'));
  assert.ok(r1.memory.text.includes('HUB_STATUS_MARKER'));
  assert.equal(r1.memory.text.includes('FALLBACK_README_ONLY'), false, 'bridged mode must not leak README.md when hub memory exists');

  const r2 = await (await fetch(`${base}/api/v2/projects/memory?cwd=${encodeURIComponent(bareDir)}&projectId=bare-proj`)).json();
  assert.ok(r2.memory && r2.memory.text.includes('BARE_README_TEXT'), 'bridged mode still falls back to README when hub memory and local rules are absent');
});

test('AgentCoordinator fits <project_memory> per target contextWindow on parallel fan-out and handoffs', async t => {
  const hugeIntent = makeLargeIntentDoc({ coreN: 160, standingN: 220, patternN: 0, supersededN: 0 });
  const bigMem = assembleProjectMemory({
    projectName: 'fanout-proj',
    hubDocs: [
      { kind: 'overview', text: '# Overview\nFANOUT_OVERVIEW', path: '/o.md' },
      { kind: 'intent', text: hugeIntent, path: '/i.md' },
      { kind: 'environment', text: '# Env\nFANOUT_ENV', path: '/e.md' },
      { kind: 'status', text: '# Status\nFANOUT_STATUS', path: '/s.md' },
    ],
    localRules: [{ name: 'AGENTS.md', text: 'FANOUT_AGENTS_RULE', path: '/AGENTS.md' }],
  });
  assert.ok(bigMem.charCount > 320000, `expected >320K bigMem, got ${bigMem.charCount}`);

  const launches = [];
  const mockHands = {
    async call(op) {
      if (op === 'discover') {
        return [
          makeAdapterDescriptor({
            id: 'agy', name: 'Antigravity', available: true,
            models: [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon' }], // inferred 512K
            capabilities: { full: capabilitySupported(), nativeContinue: capabilitySupported() },
          }),
          makeAdapterDescriptor({
            id: 'pi', name: 'Pi', available: true,
            models: [
              { id: 'claude-code/claude-opus-5-5', label: 'Opus 5.5', contextWindow: 1_000_000 },
              { id: 'homelab/qwen3.8-27b', label: 'Qwen 3.8 27B', contextWindow: 32_768 },
            ],
            capabilities: { full: capabilitySupported(), nativeContinue: capabilitySupported(), nativeFork: capabilitySupported() },
          }),
        ];
      }
      return null;
    },
    async startRun(spec, handlers) {
      const idx = launches.length + 1;
      launches.push({ agentId: spec.agentId, modelId: spec.modelId, promptText: spec.promptText, handoffTurns: spec.handoffTurns });
      setImmediate(() => {
        handlers.onDone({ status: 'completed', nativeSessionId: spec.nativeSessionId || `s-${idx}`, text: `Reply from ${spec.modelId}` });
      });
      return { started: true, runId: spec.runId };
    },
    async abortRun() { return { ok: true }; },
    async respondApproval() { return { ok: true }; },
  };

  const notebook = new MasterNotebook(':memory:');
  t.after(() => notebook.close());
  const coord = new AgentCoordinator({ notebook, hands: mockHands });
  const conv = notebook.createConversation({ title: 'Fanout mem', cwd: '/tmp', projectId: 'fanout-proj' });

  // Parallel fan-out across 512K Agy, 1M Pi Opus, and 32K homelab Qwen!
  const sent = await coord.sendMessage(conv.id, {
    text: 'Audit our architecture.',
    parts: [bigMem],
    accessMode: 'full',
    targets: [
      { agentId: 'agy', modelId: 'gemini-4-neon', modelLabel: 'Gemini 4 Neon' },
      { agentId: 'pi', modelId: 'claude-code/claude-opus-5-5', modelLabel: 'Opus 5.5' },
      { agentId: 'pi', modelId: 'homelab/qwen3.8-27b', modelLabel: 'Qwen 3.8 27B' },
    ],
  });
  await new Promise(r => setTimeout(r, 30));

  assert.equal(launches.length, 3);
  const agyL = launches.find(l => l.agentId === 'agy');
  const opusL = launches.find(l => l.modelId === 'claude-code/claude-opus-5-5');
  const qwenL = launches.find(l => l.modelId === 'homelab/qwen3.8-27b');

  // 1M Pi Opus gets full ~350K memory untouched!
  assert.ok(opusL.promptText.includes(bigMem.text), '1M Opus receives full project memory');

  // 512K Antigravity caps cleanly below its hard 192,000-byte TrajectoryTruncator cliff
  // (<= HARNESS_MAX_PROMPT_BYTES.agy = 186,000 UTF-8 bytes) so Antigravity NEVER truncates
  // the user's actual prompt at the tail, while preserving all core docs + AGENTS.md!
  assert.ok(
    utf8ByteLength(agyL.promptText) <= HARNESS_MAX_PROMPT_BYTES.agy,
    `Antigravity prompt (${utf8ByteLength(agyL.promptText)} bytes) stays <= ${HARNESS_MAX_PROMPT_BYTES.agy} bytes`,
  );
  assert.ok(utf8ByteLength(agyL.promptText) > 150000, 'Antigravity still receives rich ~180KB project memory');
  assert.ok(agyL.promptText.includes('FANOUT_OVERVIEW'));
  assert.ok(agyL.promptText.includes('FANOUT_ENV'));
  assert.ok(agyL.promptText.includes('FANOUT_STATUS'));
  assert.ok(agyL.promptText.includes('FANOUT_AGENTS_RULE'));
  assert.ok(agyL.promptText.includes('</project_memory>\n\nAudit our architecture.'), 'Antigravity preserves closing tag and user question');

  // 32K Qwen automatically gets cleanly downscaled <=45,875-char memory with all core docs intact!
  const qwenBudget = memoryBudgetForContextWindow(32_768);
  assert.ok(qwenL.promptText.length <= qwenBudget + 200, `32K Qwen prompt (${qwenL.promptText.length}) fits 32K budget (${qwenBudget})`);
  assert.ok(qwenL.promptText.includes('FANOUT_OVERVIEW'));
  assert.ok(qwenL.promptText.includes('FANOUT_ENV'));
  assert.ok(qwenL.promptText.includes('FANOUT_STATUS'));
  assert.ok(qwenL.promptText.includes('FANOUT_AGENTS_RULE'));
  assert.ok(qwenL.promptText.includes('Audit our architecture.'));

  // Stored user node retains the full original memory part untouched
  const storedUser = notebook.getNode(sent.userNode.id);
  assert.equal(storedUser.parts[0].text.length, bigMem.text.length);

  // Advance Antigravity once natively so agyReplyNode is no longer the session tip,
  // then branch from agyReplyNode (no nativeFork -> triggers buildHandoffContext!).
  // Must keep Turn 1 AND stay <= 186,000 UTF-8 bytes when flattened for Antigravity!
  const agyReplyNode = sent.assistantNodes[0];
  await coord.sendMessage(conv.id, {
    parentId: agyReplyNode.id,
    text: 'Linear follow-up to advance native tip.',
    accessMode: 'full',
    targets: [{ agentId: 'agy', modelId: 'gemini-4-neon', modelLabel: 'Gemini 4 Neon' }],
  });
  await new Promise(r => setTimeout(r, 30));
  assert.equal(launches[launches.length - 1].handoffTurns, null, 'linear follow-up uses native continue');

  await coord.sendMessage(conv.id, {
    parentId: agyReplyNode.id,
    intent: 'branch',
    text: 'Follow-up on branch.',
    accessMode: 'full',
    targets: [{ agentId: 'agy', modelId: 'gemini-4-neon', modelLabel: 'Gemini 4 Neon' }],
  });
  await new Promise(r => setTimeout(r, 30));

  const branchLaunch = launches[launches.length - 1];
  assert.ok(Array.isArray(branchLaunch.handoffTurns) && branchLaunch.handoffTurns.length === 2, 'Antigravity branch keeps Turn 1 instead of dropping it');
  assert.ok(branchLaunch.handoffTurns[0].text.includes('FANOUT_ENV'), 'Turn 1 project memory survives Antigravity branch');
  assert.ok(branchLaunch.handoffTurns[0].text.includes('Audit our architecture.'), 'Turn 1 user question survives Antigravity branch');
  const flattenedBranch = renderPromptWithHistory(branchLaunch.handoffTurns, branchLaunch.promptText, 'Antigravity');
  assert.ok(
    utf8ByteLength(flattenedBranch) <= HARNESS_MAX_PROMPT_BYTES.agy,
    `Antigravity flattened branch prompt (${utf8ByteLength(flattenedBranch)} bytes) stays <= ${HARNESS_MAX_PROMPT_BYTES.agy} bytes`,
  );

  // Multibyte UTF-8 + huge 140KB pasted attachment on Antigravity: memory shrinks cleanly
  // to make room so total UTF-8 bytes stay <= 186,000 and the user's question is never lost!
  const conv2 = notebook.createConversation({ title: 'Huge paste + agy', cwd: '/tmp', projectId: 'fanout-proj' });
  const bigPaste = { id: 'p1', kind: 'pasted', label: 'Big log', text: 'LOG_LINE — café → ✓\n'.repeat(6000) };
  await coord.sendMessage(conv2.id, {
    text: 'WHAT_IS_THIS_FOLDER_ABOUT_MUST_SURVIVE?',
    parts: [bigMem, bigPaste],
    accessMode: 'full',
    targets: [{ agentId: 'agy', modelId: 'gemini-4-neon', modelLabel: 'Gemini 4 Neon' }],
  });
  await new Promise(r => setTimeout(r, 30));
  const pasteLaunch = launches[launches.length - 1];
  assert.ok(
    utf8ByteLength(pasteLaunch.promptText) <= HARNESS_MAX_PROMPT_BYTES.agy,
    `Antigravity prompt with 140KB multibyte paste (${utf8ByteLength(pasteLaunch.promptText)} bytes) stays <= ${HARNESS_MAX_PROMPT_BYTES.agy} bytes`,
  );
  assert.ok(pasteLaunch.promptText.includes('FANOUT_OVERVIEW'), 'compact overview still fits alongside big paste');
  assert.ok(pasteLaunch.promptText.includes('WHAT_IS_THIS_FOLDER_ABOUT_MUST_SURVIVE?'), 'user prompt at tail is never truncated');
});

test('buildHandoffContext shrinks Turn 1 project-memory cleanly instead of dropping Turn 1 when later turns fill a tighter window', () => {
  const hugeIntent = makeLargeIntentDoc({ coreN: 160, standingN: 220, patternN: 0, supersededN: 0 });
  const bigMem = assembleProjectMemory({
    projectName: 'handoff-proj',
    hubDocs: [
      { kind: 'overview', text: '# Overview\nHO_OVERVIEW', path: '/o.md' },
      { kind: 'intent', text: hugeIntent, path: '/i.md' },
      { kind: 'environment', text: '# Env\nHO_ENV', path: '/e.md' },
      { kind: 'status', text: '# Status\nHO_STATUS', path: '/s.md' },
    ],
  });
  assert.ok(bigMem.charCount > 300000);

  const nodes = [
    { id: 'u1', kind: 'user', text: 'FIRST_QUESTION_MUST_SURVIVE', parts: [bigMem], blocks: [] },
    { id: 'a1', kind: 'assistant', agent_id: 'agy', text: 'A1 '.repeat(15000), blocks: [] },
    { id: 'u2', kind: 'user', text: 'Second question', parts: [], blocks: [] },
    { id: 'a2', kind: 'assistant', agent_id: 'agy', text: 'A2 '.repeat(15000), blocks: [] },
  ];

  // Switch to a 131K-window model (~288K handoff budget): Turn 1's 350K memory + 90K replies > 288K
  const win131kBudget = handoffBudgetForContextWindow(131_072);
  const h = buildHandoffContext(nodes, {
    targetAgentName: 'Qwen 131K',
    budgetChars: win131kBudget,
    projectMemoryBudgetChars: memoryBudgetForContextWindow(131_072),
  });

  assert.equal(h.turns.length, 4, 'both turns preserved rather than dropping Turn 1');
  assert.ok(h.turns[0].text.includes('FIRST_QUESTION_MUST_SURVIVE'), 'Turn 1 user question preserved');
  assert.ok(h.turns[0].text.includes('HO_ENV'), 'Turn 1 core memory docs preserved');
  assert.ok(h.receipt.omissions.some(o => o.includes('project memory trimmed')), 'receipt honestly reports trimmed project memory');
  assert.ok(DEFAULT_BUDGET_CHARS >= 600000);
});

test('All 5 harness adapters deliver >100K-char <project_memory> untruncated, and Codex falls back cleanly if thread/inject_items fails', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-all5-mem-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const bigMemText = 'MEM_START\n' + 'Project architecture fact line.\n'.repeat(3800) + 'MEM_END_MARKER';
  assert.ok(bigMemText.length > 120000);
  const promptText = renderUserPartsIntoPrompt('USER_ASK_TAIL', [
    { kind: 'project-memory', label: 'Project Memory · big', text: bigMemText },
  ]);

  const seen = {};

  // 1. Mock Pi (emulates `extensions/v2-context.ts` reading CHATTERING_PI_CONTEXT_FILE + clean RPC prompt)
  const piBin = writeExecutable(path.join(tmp, 'mock-pi'), `#!/usr/bin/env node
const fs = require('node:fs');
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'prompt') {
      const ctxPath = process.env.CHATTERING_PI_CONTEXT_FILE || '';
      const staged = ctxPath && fs.existsSync(ctxPath) ? fs.readFileSync(ctxPath, 'utf8') : '';
      fs.writeFileSync(${JSON.stringify(path.join(tmp, 'pi-prompt-msg.txt'))}, msg.message);
      fs.writeFileSync(${JSON.stringify(path.join(tmp, 'pi-got.txt'))}, staged ? (staged + '\\n\\n' + msg.message) : msg.message);
      process.stdout.write(JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'ok-pi' } }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'agent_settled' }) + '\\n');
    }
  }
});
`);

  // 2. Mock Agy
  const agyBin = writeExecutable(path.join(tmp, 'mock-agy'), `#!/usr/bin/env node
const fs = require('node:fs');
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { buf += chunk; });
process.stdin.on('end', () => {
  const msg = JSON.parse(buf.trim());
  const txt = msg.message.content[0].text;
  fs.writeFileSync(${JSON.stringify(path.join(tmp, 'agy-got.txt'))}, txt);
  process.stdout.write(JSON.stringify({ event: 'init', conversation_id: '11111111-1111-1111-1111-111111111111' }) + '\\n');
  process.stdout.write(JSON.stringify({ event: 'result', status: 'SUCCESS', response: 'ok-agy' }) + '\\n');
});
`);

  // 3. Mock Claude
  const claudeBin = writeExecutable(path.join(tmp, 'mock-claude'), `#!/usr/bin/env node
const fs = require('node:fs');
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'user') {
      const txt = msg.message.content.find(c => c.type === 'text').text;
      fs.writeFileSync(${JSON.stringify(path.join(tmp, 'claude-got.txt'))}, txt);
      process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'ok-claude', session_id: 'c1' }) + '\\n');
    }
  }
});
`);

  // 4. Mock Codex (also rejects thread/inject_items to verify renderPromptWithHistory fallback!)
  const codexBin = writeExecutable(path.join(tmp, 'mock-codex'), `#!/usr/bin/env node
const fs = require('node:fs');
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
    } else if (msg.method === 'thread/start') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'th-1' } } }) + '\\n');
    } else if (msg.method === 'thread/inject_items') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'inject_items rejected' } }) + '\\n');
    } else if (msg.method === 'turn/start') {
      const txt = msg.params.input[0].text;
      fs.writeFileSync(${JSON.stringify(path.join(tmp, 'codex-got.txt'))}, txt);
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'tu-1' } } }) + '\\n');
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { delta: 'ok-codex' } }) + '\\n');
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { id: 'tu-1', status: 'completed' } } }) + '\\n');
    }
  }
});
`);

  // 5. Mock Muse
  const museBin = writeExecutable(path.join(tmp, 'mock-muse'), `#!/usr/bin/env node
const fs = require('node:fs');
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { grantedCapabilities: [] } }) + '\\n');
    } else if (msg.method === 'session/start') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { session: { sessionId: 'ms-1' } } }) + '\\n');
    } else if (msg.method === 'turn/start') {
      const txt = msg.params.input.find(c => c.type === 'text').text;
      fs.writeFileSync(${JSON.stringify(path.join(tmp, 'muse-got.txt'))}, txt);
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turnId: 'mt-1' } }) + '\\n');
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'item/delta', params: { itemId: 'i1', delta: 'ok-muse' } }) + '\\n');
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { turnId: 'mt-1', terminal: 'completed' } }) + '\\n');
    }
  }
});
`);

  const baseEnv = {
    ...process.env,
    HOME: tmp,
    XDG_CACHE_HOME: path.join(tmp, 'cache'),
    XDG_STATE_HOME: path.join(tmp, 'state'),
    CHATTERING_V2_DATA_DIR: path.join(tmp, 'data'),
    CHATTERING_PI: piBin,
    CHATTERING_AGY: agyBin,
    CHATTERING_CLAUDE: claudeBin,
    CHATTERING_CODEX: codexBin,
    CHATTERING_MUSE: museBin,
    CHATTERING_PORT: '',
    CHATTERING_TOKEN: '',
    CHATTERING_TOKEN_FILE: '',
  };

  await piAdapter.runTurn({ cwd: tmp, promptText, accessMode: 'full', env: baseEnv }, () => {}).done;
  await agyAdapter.runTurn({ cwd: tmp, promptText, accessMode: 'full', env: baseEnv }, () => {}).done;
  await claudeAdapter.runTurn({ cwd: tmp, promptText, accessMode: 'full', env: baseEnv }, () => {}).done;
  await codexAdapter.runTurn({
    cwd: tmp,
    promptText,
    accessMode: 'full',
    handoffTurns: [{ role: 'user', text: 'EARLIER_HANDOFF_MEMORY_FACT' }, { role: 'assistant', text: 'Noted.' }],
    env: baseEnv,
  }, () => {}).done;
  await museAdapter.runTurn({ cwd: tmp, promptText, accessMode: 'full', env: baseEnv }, () => {}).done;

  for (const name of ['pi', 'agy', 'claude', 'codex', 'muse']) {
    seen[name] = fs.readFileSync(path.join(tmp, `${name}-got.txt`), 'utf8');
    assert.ok(seen[name].includes('MEM_START'), `${name} received start of >120K <project_memory>`);
    assert.ok(seen[name].includes('MEM_END_MARKER'), `${name} received end of >120K <project_memory> untruncated`);
    assert.ok(seen[name].includes('USER_ASK_TAIL'), `${name} received user question tail`);
  }
  assert.equal(
    fs.readFileSync(path.join(tmp, 'pi-prompt-msg.txt'), 'utf8'),
    'USER_ASK_TAIL',
    'Pi RPC prompt message receives only the human-authored tail while <project_memory> travels via v2-context extension',
  );
  // Codex specifically fell back to renderPromptWithHistory when thread/inject_items failed!
  assert.ok(seen.codex.includes('EARLIER_HANDOFF_MEMORY_FACT'), 'Codex falls back to prompt history when thread/inject_items rejects');
});

test('peekPiJsonl, peekClaudeJsonl, and MasterNotebook FTS5 handle >100KB Turn 1 <project_memory> lines cleanly', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-peek-pm-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const bigMem = 'P'.repeat(120000);
  const wrappedUser = `<project_memory label="Project Memory · big">\n${bigMem}\n</project_memory>\n\nHow do we fix the quantum flux capacitor?`;

  const piPath = path.join(tmp, 'pi-session.jsonl');
  fs.writeFileSync(piPath, [
    JSON.stringify({ type: 'session', version: 3, id: 'pi-s1', cwd: '/home/maxime/Projects/big' }),
    JSON.stringify({ type: 'message', id: 'm1', message: { role: 'user', content: [{ type: 'text', text: wrappedUser }] } }),
  ].join('\n') + '\n');

  const claudePath = path.join(tmp, 'claude-session.jsonl');
  fs.writeFileSync(claudePath, [
    JSON.stringify({ type: 'user', sessionId: 'cl-s1', cwd: '/home/maxime/Projects/big', message: { role: 'user', content: [{ type: 'text', text: wrappedUser }] } }),
  ].join('\n') + '\n');

  const piPeek = await externalSessions.peekPiJsonl(piPath);
  assert.equal(piPeek.cwd, '/home/maxime/Projects/big');
  assert.equal(piPeek.sessionId, 'pi-s1');
  assert.equal(piPeek.title, 'How do we fix the quantum flux capacitor?');
  assert.equal(piPeek.preview, 'How do we fix the quantum flux capacitor?');

  const clPeek = await externalSessions.peekClaudeJsonl(claudePath);
  assert.equal(clPeek.cwd, '/home/maxime/Projects/big');
  assert.equal(clPeek.sessionId, 'cl-s1');
  assert.equal(clPeek.title, 'How do we fix the quantum flux capacitor?');
  assert.equal(clPeek.preview, 'How do we fix the quantum flux capacitor?');

  // MasterNotebook FTS5 indexes the real message text past a 120KB inline `<project_memory>`!
  const nb = new MasterNotebook(':memory:');
  t.after(() => nb.close());
  const conv = nb.createConversation({ title: 'Imported', cwd: '/tmp', projectId: 'big' });
  nb.createNode({ conversationId: conv.id, kind: 'user', text: wrappedUser, setHead: true });
  const hits = nb.search('capacitor');
  assert.equal(hits.conversations.length, 1, 'FTS5 finds real user prompt past 120KB <project_memory>');
});

test('v2 UI state.js dehydrates 400KB project-memory text in localStorage snapshot cache without mutating live store', async () => {
  const storage = new Map();
  const prevLS = globalThis.localStorage;
  const prevFetch = globalThis.fetch;
  globalThis.localStorage = {
    getItem: k => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => { storage.set(k, String(v)); },
    removeItem: k => { storage.delete(k); },
  };
  const bigMemText = 'M'.repeat(400000);
  const snap = {
    conversation: { id: 'conv_bigmem', title: 'Big Mem Chat', headNodeId: 'n_a1', cwd: '/tmp', projectId: 'chattering' },
    nodes: [
      {
        id: 'n_u1',
        kind: 'user',
        parentId: null,
        text: 'Hello',
        parts: [{ id: 'mem_chattering', kind: 'project-memory', label: 'Project Memory · chattering', charCount: 400000, text: bigMemText }],
        blocks: [],
      },
      { id: 'n_a1', kind: 'assistant', parentId: 'n_u1', text: 'World', parts: [], blocks: [{ kind: 'text', text: 'World' }] },
    ],
    approvals: [],
    queue: [],
    latestSeq: 2,
    canAct: true,
  };
  globalThis.fetch = async (url) => ({
    ok: true,
    status: 200,
    async json() {
      if (String(url).includes('/api/v2/conversations/conv_bigmem')) return structuredClone(snap);
      return { agents: [] };
    },
  });
  try {
    const { Store, clearClientCaches } = await import('../ui/state.js');
    clearClientCaches();
    const store = new Store();
    await store.openConversation('conv_bigmem');

    // Live in-memory node still has the full 400KB text for modal inspection!
    assert.equal(store.nodes.get('n_u1').parts[0].text.length, 400000);

    // localStorage snapshot succeeded well under 512KB with deferred part text!
    const savedRaw = storage.get('ch2_snap_cache_v1');
    assert.ok(savedRaw, 'snapshot persisted to localStorage despite 400KB project-memory');
    assert.ok(savedRaw.length < 10000, `persisted snapshot stays tiny (${savedRaw.length} bytes)`);
    const saved = JSON.parse(savedRaw);
    assert.equal(saved._partialCached, true, 'deferred part marks persisted snapshot for background hydration');
    assert.equal(saved.nodes[0].parts[0]._deferredText, true);
    assert.equal(saved.nodes[0].parts[0].text, '');
    assert.equal(saved.nodes[0].parts[0].label, 'Project Memory · chattering');
    store.destroy();
  } finally {
    if (prevLS === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevLS;
    if (prevFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = prevFetch;
  }
});
