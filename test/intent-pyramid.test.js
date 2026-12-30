'use strict';
// Comprehensive tests for Intent Pyramid v3:
//   - Stage 0 deterministic cleaning (force/situation preservation, wrapper stripping,
//     exact fork dedupe, automatic macro/mantra factoring, human seed preservation)
//   - Anchored taxonomy hysteresis & fp-verified atom cache partitioning
//   - Deterministic anti-drift verifier (citation integrity, >3 inline compaction,
//     verbatim signature-quote check, core-drive coverage audit + repair)
//   - Multi-zoom v2 assembly (Zoom 2 default in `full`, Zoom 1 brief in `core` / tight windows)
//   - End-to-end server.js extractLeaf + regenerateProjectDocs incremental & anti-drift flows
//   - FunctAI compilation + records.js + app.html wiring.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const fp = require('../memory-fingerprint.js');
const mp = require('../memory-pyramid.js');
const pm = require('../v2/protocol/project-memory.js');
const aiPrograms = require('../ai-programs.js');
const recordsLib = require('../records.js');

const MACRO_TEXT = 'For every decision, ask what the best expert in that field would do and why they would reject your current choice. Every trade-off you take must be stated to the user, never absorbed.';

test('Stage 0 prepareIntentQuotes restores force/situation, strips wrappers, deduplicates forks, and auto-factors macros', () => {
  const mkRow = (key, ts, quotes) => ({
    key,
    leaf: {
      title: `Session ${key}`,
      span: { firstTs: ts, lastTs: ts },
      intent: quotes,
    },
  });

  const rows = [
    mkRow('pi:sess_11111111-0000-0000-0000-000000000001.jsonl', '2026-08-10T10:00:00Z', [
      {
        messageIndex: 0, ts: '2026-08-10T10:00:00Z', kind: 'vision', force: 'core-drive',
        situation: 'initial architecture', point: 'Keep one authoritative history across harnesses.',
        anchor: 'one authoritative history',
        user: '<project_memory label="x">INJECTED_NOISE</project_memory>\n<!-- chattering-v2-history -->OLD<!-- /chattering-v2-history -->\n<!-- chattering-guest-history -->GUEST_CARRY<!-- /chattering-guest-history -->\nThe message below is the one to answer. Answer it yourself, in full, as you would had the conversation been with you.\n\nNow answer the user\'s new message below normally as yourself:\nWe need one authoritative history across all harnesses.',
      },
    ]),
    // Exact duplicate from a forked Pi session — weaker force should NOT downgrade core-drive
    mkRow('pi:sess_22222222-0000-0000-0000-000000000002.jsonl', '2026-08-10T10:05:00Z', [
      {
        messageIndex: 0, ts: '2026-08-10T10:05:00Z', kind: 'vision', force: 'local-preference',
        situation: 'fork copy',
        user: 'We need one authoritative history across all harnesses.',
      },
    ]),
    // 4 distinct sessions pasting the same >=70 char macro: 3 trivial approvals + 1 substantive message
    mkRow('v2:conv_aaaa111100000000', '2026-09-01T10:00:00Z', [
      { messageIndex: 2, ts: '2026-09-01T10:00:00Z', kind: 'principle', force: 'considered-direction', user: `Yes go!\n\n${MACRO_TEXT}` },
    ]),
    mkRow('v2:conv_bbbb222200000000', '2026-09-05T10:00:00Z', [
      { messageIndex: 4, ts: '2026-09-05T10:00:00Z', kind: 'principle', force: 'considered-direction', user: `Brilliant, implement it!\n\n${MACRO_TEXT}` },
    ]),
    mkRow('v2:conv_cccc333300000000', '2026-09-10T10:00:00Z', [
      { messageIndex: 6, ts: '2026-09-10T10:00:00Z', kind: 'principle', force: 'considered-direction', user: `Do all three!\n\n${MACRO_TEXT}` },
    ]),
    mkRow('v2:conv_dddd444400000000', '2026-09-15T10:00:00Z', [
      {
        messageIndex: 8, ts: '2026-09-15T10:00:00Z', kind: 'constraint', force: 'core-drive',
        situation: 'mobile usability', anchor: 'FABRICATED_ANCHOR_NOT_IN_TEXT',
        user: `Keep the frontend lightweight on 1-core 4GB Android and e-ink hardware even with huge transcripts.\n\n${MACRO_TEXT}`,
      },
    ]),
  ];

  const out = mp.prepareIntentQuotes(rows);
  assert.equal(out.stats.rawQuotes, 6);
  assert.equal(out.stats.exactDupsRemoved, 1, 'collapsed exact branch duplicate');
  assert.equal(out.stats.macrosFound, 1, 'auto-detected repeated macro across 4 distinct sessions');
  assert.equal(out.stats.macroOnlyDropped, 3, 'dropped 3 trivial macro-only approvals');
  assert.equal(out.quotes.length, 2, 'kept both substantive unique quotes');

  assert.equal(out.macros[0].sessionCount, 4);
  assert.match(out.macros[0].text, /best expert in that field/);

  const q1 = out.quotes[0];
  assert.equal(q1.force, 'core-drive', 'real force preserved');
  assert.equal(q1.situation, 'initial architecture', 'real situation preserved');
  assert.equal(q1.occurrences, 2, 'duplicate occurrence count tracked');
  assert.equal(q1.alsoIn.length, 1);
  assert.equal(q1.user, 'We need one authoritative history across all harnesses.', 'wrappers + carry-over tail stripped');
  assert.equal(q1.leafPoint, 'Keep one authoritative history across harnesses.');
  assert.equal(q1.leafAnchor, 'one authoritative history', 'verified leaf anchor preserved');

  const q2 = out.quotes[1];
  assert.equal(q2.leafAnchor, '', 'fabricated leaf anchor stripped deterministically');
  assert.equal(q2.user.includes('best expert in that field'), false, 'macro stripped from substantive quote');
  assert.ok(q2.user.includes('1-core 4GB Android'));
});

test('taxonomy hysteresis & fp-verified atom cache partition prevent daily churn and stale reuse', () => {
  const prevTax = {
    pillars: [
      { id: 'core-chat', title: 'Core Chat', scope: 'Conversations' },
      { id: 'memory', title: 'Memory', scope: 'Project memory' },
    ],
    atomCountAtDiscovery: 100,
  };

  assert.equal(mp.shouldRediscoverTaxonomy({ prevTaxonomy: null, atomCount: 10 }), true);
  assert.equal(mp.shouldRediscoverTaxonomy({ prevTaxonomy: prevTax, atomCount: 105, unfitCount: 2 }), false, 'stable under small growth & <5 unfit');
  assert.equal(mp.shouldRediscoverTaxonomy({ prevTaxonomy: prevTax, atomCount: 105, unfitCount: 5 }), true, 'triggers at >=5 unfit');
  assert.equal(mp.shouldRediscoverTaxonomy({ prevTaxonomy: prevTax, atomCount: 124, unfitCount: 0 }), false, '24 new (<25 min) stays anchored');
  assert.equal(mp.shouldRediscoverTaxonomy({ prevTaxonomy: prevTax, atomCount: 125, unfitCount: 0 }), true, '>=20% AND >=25 new triggers rediscovery');
  assert.equal(mp.shouldRediscoverTaxonomy({ prevTaxonomy: prevTax, atomCount: 101, forceTaxonomy: true }), true, 'explicit forceTaxonomy triggers');

  const validPillarIds = new Set(['core-chat', 'memory']);
  const quotes = [
    // 1. Exact fp match + valid pillar -> reusable (0 LLM calls)
    { id: 'k1:0', shortId: 's1#0', fp: 'fp_same1', date: '2026-12-01', kind: 'vision', force: 'core-drive', tier: 'core', user: 'Keep chat fast.', cleanRaw: 'Keep chat fast.' },
    // 2. Edited quote (fp changed) -> misses cache, but has leafPoint -> needAssign (no full distill needed!)
    { id: 'k2:0', shortId: 's2#0', fp: 'fp_new22', date: '2026-12-02', kind: 'outcome', force: 'considered-direction', tier: 'standing', leafPoint: 'New leaf point.', leafAnchor: 'fast memory', user: 'Build fast memory.', cleanRaw: 'Build fast memory.' },
    // 3. Brand new legacy leaf without leafPoint -> needDistill
    { id: 'k3:0', shortId: 's3#0', fp: 'fp_new33', date: '2026-12-03', kind: 'constraint', force: 'core-drive', tier: 'core', user: 'Never drop drafts.', cleanRaw: 'Never drop drafts.' },
  ];
  const prevAtoms = new Map([
    ['k1:0', { id: 'k1:0', shortId: 's1#0', fp: 'fp_same1', pillar: 'core-chat', signal: 'core', point: 'Keep chat fast.', anchor: 'Keep chat fast' }],
    ['k2:0', { id: 'k2:0', shortId: 's2#0', fp: 'fp_old22', pillar: 'memory', signal: 'standing', point: 'Stale point.', anchor: '' }],
  ]);

  const pAnchored = mp.partitionCachedIntentAtoms(quotes, prevAtoms, { taxonomyChanged: false, validPillarIds });
  assert.deepEqual(pAnchored.reusable.map(x => x.shortId), ['s1#0']);
  assert.deepEqual(pAnchored.needAssign.map(x => x.shortId), ['s2#0']);
  assert.deepEqual(pAnchored.needDistill.map(x => x.shortId), ['s3#0']);

  // When taxonomy changed, even fp-matched s1#0 moves to needAssign (preserving its verified point without full re-distill!)
  const pChanged = mp.partitionCachedIntentAtoms(quotes, prevAtoms, { taxonomyChanged: true, validPillarIds });
  assert.equal(pChanged.reusable.length, 0);
  assert.deepEqual(pChanged.needAssign.map(x => x.shortId), ['s1#0', 's2#0']);
  assert.equal(pChanged.needAssign[0].knownPoint, 'Keep chat fast.');
  assert.deepEqual(pChanged.needDistill.map(x => x.shortId), ['s3#0']);
});

test('verifyAndNormalizePillar strips hallucinated citations, compacts >3 cites, verifies verbatim quotes, and flags uncovered core drives', () => {
  const atoms = [
    { shortId: 'aaa111#0', date: '2026-08-10', signal: 'core', force: 'core-drive', tier: 'core', point: 'Keep two-way voice natural.', anchor: 'interrupt each other, really organically' },
    { shortId: 'bbb222#2', date: '2026-09-10', signal: 'standing', force: 'considered-direction', tier: 'standing', point: 'Support headset button.', anchor: '' },
    { shortId: 'ccc333#4', date: '2026-10-10', signal: 'standing', force: 'considered-direction', tier: 'standing', point: 'Work with locked phone.', anchor: '' },
    { shortId: 'ddd444#6', date: '2026-11-10', signal: 'constraint', force: 'core-drive', tier: 'core', point: 'Ignore background voices.', anchor: 'other voices must not stop the frog' },
    { shortId: 'eee555#8', date: '2026-12-10', signal: 'core', force: 'core-drive', tier: 'core', point: 'Unmentioned core drive.', anchor: 'one active voice session owns the mic' },
  ];
  const rawById = new Map([
    ['aaa111#0', 'I want us to interrupt each other, really organically during voice calls.'],
    ['bbb222#2', 'Headset button should answer and hang up.'],
    ['ccc333#4', 'Keep listening even with locked phone.'],
    ['ddd444#6', 'In noisy places, other voices must not stop the frog.'],
    ['eee555#8', 'Rule: one active voice session owns the mic across all devices.'],
  ]);

  const rawPillar = {
    summary: 'Natural hands-free voice.',
    drive: 'Talk hands-free anywhere.',
    commitments: [
      // 4 valid IDs + 1 hallucinated ID -> strip fake + compact to earliest … latest, +2!
      '[hard] Hands-free voice works naturally across devices. [2026-08 aaa111#0, 2026-09 bbb222#2, 2026-10 ccc333#4, 2026-11 ddd444#6, 2026-12 fake9999#99]',
    ],
    evolution: [],
    nonGoals: ['No accidental submission on silence. [bogus000#1]'],
    signatureQuotes: [
      { quote: 'TOTALLY INVENTED QUOTE THAT NEVER HAPPENED', id: 'aaa111#0', date: '2026-08-10' },
      // Real quote with smart apostrophe / wrong id -> verified & ID repaired to aaa111#0!
      { quote: '“interrupt each other, really organically”', id: 'bbb222#2', date: '2026-09-10' },
    ],
    coveredIds: ['aaa111#0'],
  };

  const { pillar, audit } = mp.verifyAndNormalizePillar(
    rawPillar,
    { id: 'voice', title: 'Hands-Free Voice', scope: 'Voice & Frog' },
    atoms,
    rawById,
  );

  assert.equal(audit.strippedCitations, 2, 'stripped both fake9999#99 and bogus000#1');
  assert.equal(audit.droppedQuotes, 1, 'dropped fabricated signature quote');
  assert.ok(pillar.commitments[0].startsWith('[hard] '), '[hard] prefix preserved');
  assert.ok(pillar.commitments[0].includes('[2026-08 aaa111#0 … 2026-11 ddd444#6, +2]'), `compacted 4 citations cleanly: ${pillar.commitments[0]}`);
  assert.equal(pillar.commitments[0].includes('fake9999'), false);
  assert.equal(pillar.nonGoals[0].includes('bogus000'), false);
  assert.equal(pillar.signatureQuotes.length, 1);
  assert.equal(pillar.signatureQuotes[0].id, 'aaa111#0', 'misattributed real quote repaired to true source id');
  assert.deepEqual(audit.uncoveredCoreIds, ['eee555#8'], 'flagged uncovered core-drive eee555#8');
});

test('extractHumanIntentSeed preserves creation seed idempotently and project-memory.js zooms Zoom 2 -> Zoom 1 in core / tight budgets', () => {
  const rawSeed = '# alpha — intent\n\nWritten by the user at project creation (2026-12-20).\n\nBuild a calm e-ink notebook.\n';
  const seed1 = mp.extractHumanIntentSeed(rawSeed);
  assert.match(seed1, /Build a calm e-ink notebook\./);

  // Build a large Zoom 2 Intent Pyramid (> CORE_INTENT_BRIEF_CHARS = 24K)
  const bigPillars = Array.from({ length: 8 }, (_, i) => ({
    id: `pillar-${i}`,
    title: `Pillar Number ${i}`,
    scope: `Scope ${i}`,
    atomCount: 25,
    coreCount: 8,
    firstDate: '2026-08-10',
    lastDate: '2026-12-27',
    summary: `Crisp summary for pillar ${i}.`,
    drive: `Detailed drive paragraph for pillar ${i}. `.repeat(12),
    commitments: [
      `[hard] Non-negotiable rule ${i} for pillar ${i}. [2026-12 s${i}a#0]`,
      ...Array.from({ length: 5 }, (_, j) => `Detailed commitment ${i}.${j}: ` + 'concrete requirement detail '.repeat(14) + `[2026-12 s${i}b#${j}]`),
    ],
    evolution: [`Old approach ${i} -> new approach ${i} [2026-11 s${i}c#1]`],
    nonGoals: [`Never do anti-pattern ${i}.`],
    signatureQuotes: [{ quote: `exact voice ${i}`, id: `s${i}a#0`, date: '2026-12-01' }],
  }));
  const pyramid = {
    apex: {
      identity: 'Local-first daily workspace.',
      coreIntent: 'Give people calm, deep control over many agents.',
      currentDirection: 'Unify around v2 and verified memory.',
      keyTensions: ['Autonomy vs inspection'],
      globalNonGoals: ['No silent context dropping.'],
      openQuestions: ['How to sync offline laptops?'],
    },
    pillars: bigPillars,
    macros: [{ text: MACRO_TEXT, sessionCount: 40, firstDate: '2026-09-01', lastDate: '2026-12-27' }],
    stats: { leaves: 120, weighedQuotes: 200, exactDupsRemoved: 10, macroOnlyDropped: 5, trivialAtoms: 2, substantiveAtoms: 183 },
  };

  const intentMd = mp.renderIntentPyramidDoc('alpha', pyramid, Date.parse('2026-12-28T00:00:00Z'), 'snap123', {
    humanSeed: seed1,
    atomsPath: '/notes/alpha/intent-atoms.md',
  });
  assert.ok(intentMd.length > pm.CORE_INTENT_BRIEF_CHARS, `expected >24K Zoom 2 doc (got ${intentMd.length})`);
  assert.equal(pm.isIntentPyramidDoc(intentMd), true);

  // Re-extracting human seed from rendered pyramid doc stays idempotent!
  const seed2 = mp.extractHumanIntentSeed(intentMd);
  assert.equal(seed2, seed1);

  // 1. Full profile (human UI chat): keeps FULL Zoom 2 pyramid intact!
  const fullAsm = pm.assembleProjectMemory({
    projectName: 'alpha',
    hubDocs: [
      { kind: 'overview', text: '# Overview\nCompact overview.', path: '/notes/alpha/overview.md' },
      { kind: 'intent', text: intentMd, path: '/notes/alpha/intent.md' },
      { kind: 'environment', text: '# Env\nCommands here.', path: '/notes/alpha/environment.md' },
    ],
    includeEvidence: true,
  });
  assert.equal(fullAsm.truncated, false);
  assert.ok(fullAsm.text.includes('Detailed commitment 7.4:'), 'full profile retains full Zoom 2 pillar bodies');
  assert.ok(fullAsm.text.includes('Build a calm e-ink notebook.'), 'human seed preserved');

  // 2. Core profile (delegations/goals): auto-compacts Zoom 2 -> Zoom 1 Ultra-Dense Brief!
  const coreAsm = pm.assembleProjectMemory({
    projectName: 'alpha',
    hubDocs: [
      { kind: 'overview', text: '# Overview\nCompact overview.', path: '/notes/alpha/overview.md' },
      { kind: 'intent', text: intentMd, path: '/notes/alpha/intent.md' },
      { kind: 'environment', text: '# Env\nCommands here.', path: '/notes/alpha/environment.md' },
    ],
    includeEvidence: false,
  });
  assert.ok(coreAsm.charCount < fullAsm.charCount * 0.45, `core Zoom 1 (${coreAsm.charCount}) is dramatically denser than Zoom 2 (${fullAsm.charCount})`);
  assert.ok(coreAsm.text.includes('Build a calm e-ink notebook.'), 'Zoom 1 preserves human seed');
  assert.ok(coreAsm.text.includes('Give people calm, deep control over many agents.'), 'Zoom 1 preserves Core intent');
  assert.ok(coreAsm.text.includes('## Pillar map'), 'Zoom 1 preserves Pillar map');
  assert.ok(coreAsm.text.includes('## Hard constraints'), 'Zoom 1 extracts [hard] constraints across pillars');
  assert.ok(coreAsm.text.includes('Non-negotiable rule 7'), 'Zoom 1 includes hard constraint from pillar 7');
  assert.ok(coreAsm.text.includes('No silent context dropping.'), 'Zoom 1 preserves global non-goals');
  assert.equal(coreAsm.text.includes('Detailed commitment 7.4:'), false, 'Zoom 1 drops verbose non-hard pillar prose');
  assert.match(coreAsm.text, /Intent pyramid \(Zoom 1 brief\):/);

  // 3. Tight budget refit on fullAsm gracefully zooms Zoom 2 -> Zoom 1 BEFORE paragraph slicing!
  const refit = pm.fitProjectMemoryPart(fullAsm, 14000);
  assert.ok(refit.charCount <= 14000);
  assert.ok(refit.text.includes('Intent pyramid (Zoom 1 brief):'), 'fitProjectMemoryPart cleanly zoomed Zoom 2 -> Zoom 1');
  assert.ok(refit.text.includes('Compact overview.'));
  assert.ok(refit.text.includes('Commands here.'));
});

test('ai-programs.js compiles Intent Pyramid v3 programs (memory_dialogue point/anchor, intent_taxonomy, intent_atoms, intent_pillar, intent_apex)', async () => {
  const f = await aiPrograms.functai();
  const defs = aiPrograms.definitions(f.t);
  for (const name of ['memory_dialogue', 'intent_taxonomy', 'intent_atoms', 'intent_pillar', 'intent_apex']) {
    assert.ok(defs[name], `program ${name} registered`);
  }
  const runner = aiPrograms.createAiPrograms({
    piRun: async () => '',
    piModel: () => ({ provider: 'mock', model: 'mock', label: 'mock' }),
    voiceModel: () => null,
    logPath: () => null,
  });
  const loaded = await runner.load();
  for (const name of ['memory_dialogue', 'intent_taxonomy', 'intent_atoms', 'intent_pillar', 'intent_apex']) {
    assert.ok(loaded.fns[name], `FunctAI compiled ${name}`);
  }
});

test('server.js Intent Pyramid end-to-end: human seed, force restoration, anti-drift repair, per-pillar caching, unfit rediscovery, and forceTaxonomy', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-int-pyr-e2e-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const serverSrc = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  const start = serverSrc.indexOf('const PROJECT_MEMORY_DIR = path.join(NOTES_DIR');
  const end = serverSrc.indexOf('// Cheap catalog for the @ palette:', start);
  assert.ok(start > 0 && end > start);

  const notesDir = path.join(tmp, 'notes');
  const cacheDir = path.join(tmp, 'cache');
  const sessionsDir = path.join(cacheDir, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });

  const calls = [];
  let dropCoreOnce = true;
  let routeUnfit = false;

  const fakeAiProgram = async (name, inputs) => {
    calls.push({ name, inputs });
    if (name === 'memory_dialogue') {
      const txt = String(inputs.conversation || '');
      const hasVoice = txt.includes('hands-free voice');
      const hasUnfit = txt.includes('3D CAD');
      return {
        outputs: {
          abstract: hasVoice ? 'Voice design session.' : hasUnfit ? '3D CAD spike.' : 'Core speed session.',
          intent: [{
            id: 0,
            kind: hasVoice ? 'outcome' : 'principle',
            force: 'core-drive',
            situation: hasVoice ? 'mobile audio' : 'architecture',
            confidence: 0.95,
            reason: 'durable drive',
            point: hasVoice ? 'Enable natural hands-free voice.' : hasUnfit ? 'Add 3D CAD viewer.' : 'Keep workspace ultra fast.',
            anchor: hasVoice ? 'hands-free voice' : hasUnfit ? '3D CAD' : 'ultra fast',
          }],
        },
      };
    }
    if (name === 'memory_tools') {
      return { outputs: { environment: [], problems: [], workSummary: '', attempts: [], mistakes: [] } };
    }
    if (name === 'project_overview') {
      return { outputs: { overview: { summary: 'Demo overview.', identity: 'daily tool', evolution: ['Started fast.'], purpose: 'Think with AI.', vision: 'Great.', desiredOutcomes: ['Duplicated item'], principles: ['Dup'], nonGoals: ['Dup'] }, epicCandidates: [] } };
    }
    if (name === 'intent_weigh') {
      const ids = [...String(inputs.quotes || '').matchAll(/"id":"([^"]+)"/g)].map(m => m[1]);
      return { outputs: { tiers: ids.map(id => ({ id, tier: 'core', note: 'enduring' })) } };
    }
    if (name === 'intent_weigh_changes') return { outputs: { changes: [] } };
    if (name === 'intent_taxonomy') {
      const hasCad = String(inputs.catalog || '').includes('3D CAD');
      return {
        outputs: {
          pillars: [
            { id: 'speed', title: 'Speed and Craft', scope: 'Performance and responsiveness.' },
            { id: 'voice', title: 'Hands-Free Voice', scope: 'Spoken interaction.' },
            ...(hasCad ? [{ id: 'cad', title: '3D CAD Workspace', scope: '3D modeling and CAD.' }] : []),
          ],
        },
      };
    }
    if (name === 'intent_atoms') {
      const rows = [];
      for (const line of String(inputs.quotes || '').split('\n')) {
        if (!line.startsWith('{')) continue;
        const obj = JSON.parse(line);
        const q = String(obj.quote || '');
        const pillar = q.includes('3D CAD')
          ? (routeUnfit && String(inputs.pillars || '').includes('_unfit') ? '_unfit' : 'cad')
          : q.includes('voice') ? 'voice' : 'speed';
        rows.push({
          id: obj.id,
          pillar,
          signal: 'core',
          point: obj.knownPoint || (q.includes('3D CAD') ? 'Add 3D CAD viewer.' : q.includes('voice') ? 'Enable hands-free voice.' : 'Keep workspace ultra fast.'),
          anchor: obj.knownAnchor || '',
        });
      }
      return { outputs: { atoms: rows } };
    }
    if (name === 'intent_pillar') {
      const ids = [...String(inputs.atoms || '').matchAll(/\[\d{4}-\d{2}-\d{2}\s+([a-zA-Z0-9_-]+#\d+)/g)].map(m => m[1]);
      const isSpeed = String(inputs.pillar || '').includes('(speed)');
      // Deliberately omit `ids[0]` once + inject fake citation & fake quote to verify deterministic anti-drift gate!
      const omitCore = isSpeed && dropCoreOnce;
      if (omitCore) dropCoreOnce = false;
      return {
        outputs: {
          summary: isSpeed ? 'Keep it ultra fast.' : 'Hands-free voice & emerging.',
          drive: isSpeed ? 'Zero lag everywhere.' : 'Talk naturally.',
          commitments: omitCore
            ? ['Stay snappy. [2026-12 fake9999#99]']
            : [`[hard] Honor pillar goals. [${ids.map(id => `2026-12 ${id}`).join(', ')}]`],
          evolution: [],
          nonGoals: [],
          signatureQuotes: omitCore
            ? [{ quote: 'INVENTED_FAKE_QUOTE', id: ids[0], date: '2026-12-26' }]
            : [],
          coveredIds: omitCore ? [] : ids,
        },
      };
    }
    if (name === 'intent_apex') {
      return {
        outputs: {
          identity: 'Fast personal workspace.',
          coreIntent: 'Think effortlessly with AI at full speed.',
          currentDirection: 'Hardening voice and speed.',
          keyTensions: ['Speed vs depth'],
          globalNonGoals: ['No bloat'],
          openQuestions: [],
        },
      };
    }
    if (name === 'project_environment') {
      return { outputs: { summary: 'Env', project: { setup: [], commands: [], services: [], locations: [], tooling: [], authentication: [], cautions: [] }, machines: [] } };
    }
    if (name === 'project_status') {
      return { outputs: { recentFocus: ['Speed'], unfinished: [], todos: [], openQuestions: [] } };
    }
    throw new Error('unexpected aiProgram: ' + name);
  };

  const index = {};
  const cachePathFor = k => path.join(sessionsDir, k.replace(/[:\/\\]/g, '__') + '.json');
  const addSession = (k, userText, ts) => {
    const msgs = [
      { role: 'user', text: userText, ts },
      { role: 'assistant', text: 'Understood.', ts },
    ];
    const entry = {
      cwd: '/tmp/alpha', title: userText.slice(0, 40), firstTs: ts, lastTs: ts,
      userCount: 1, realUserCount: 1, assistantCount: 1, toolCount: 0,
      memoryHash: fp.fingerprint(msgs), toolsHash: fp.toolsFingerprint(msgs),
      participants: [{ id: 'u1', name: 'Maxime' }],
    };
    index[k] = entry;
    fs.writeFileSync(cachePathFor(k), JSON.stringify({ key: k, ...entry, messages: msgs }));
  };

  const k1 = 'v2:conv_aaaa111100000001';
  const k2 = 'v2:conv_bbbb222200000002';
  addSession(k1, 'Keep the workspace ultra fast on weak hardware.', '2026-12-20T10:00:00Z');
  addSession(k2, 'Make hands-free voice feel natural on a walk.', '2026-12-21T10:00:00Z');

  const sandbox = {
    fs, fsp: fs.promises, path, crypto: require('node:crypto'),
    NOTES_DIR: notesDir, CACHE_DIR: cacheDir, HOST_NAME: 'lambda',
    index, epics: {}, accessRules: { rules: {} }, accessLib: { conversationObject: k => 'c:' + k },
    memoryFingerprint: fp, memoryPyramid: mp,
    cachePathFor,
    projectNameOf: () => 'alpha',
    projectMetaFor: p => p === 'alpha' ? { entries: Object.entries(index).map(([key, entry]) => ({ key, entry })), epics: [] } : null,
    areaMemoryPaths: () => ({}), areaMetaFor: () => null,
    isBootstrapMessage: () => false,
    oneLine: (s, fallback = '') => String(s || fallback).replace(/\s+/g, ' ').trim(),
    estimateInputTokens: s => Math.ceil(String(s || '').length / 4),
    splitTextToTokenBudget: s => [s],
    piTargetTokens: () => 80000,
    mapLimit: async (arr, _lim, fn) => Promise.all(arr.map(fn)),
    aiProgram: fakeAiProgram,
    writeFileAtomic: async (p, data) => { await fs.promises.mkdir(path.dirname(p), { recursive: true }); await fs.promises.writeFile(p, data); },
    console, Date, Math, Set, Map, Array, Object, String, Number, Boolean, JSON, Promise, Error, RegExp,
  };
  vm.createContext(sandbox);
  vm.runInContext(serverSrc.slice(start, end) + '\nthis.__exports = { extractLeaf, regenerateProjectDocs, projectMemoryPaths, projectMemoryDocument };', sandbox);
  const { extractLeaf, regenerateProjectDocs, projectMemoryPaths, projectMemoryDocument } = sandbox.__exports;

  // Seed human creation intent.md BEFORE first regeneration
  const memPaths = projectMemoryPaths('alpha');
  fs.mkdirSync(memPaths.dir, { recursive: true });
  fs.writeFileSync(memPaths.intent, '# alpha — intent\n\nWritten by the user at project creation (2026-12-19).\n\nMY_VOUCHED_HUMAN_SEED\n');

  const l1 = await extractLeaf(k1);
  assert.equal(l1.intent[0].point, 'Keep workspace ultra fast.', 'leaf stores native point');
  assert.equal(l1.intent[0].anchor, 'ultra fast', 'leaf stores verified verbatim anchor');
  await extractLeaf(k2);

  // 1. First build
  const c0 = calls.length;
  const m1 = await regenerateProjectDocs('alpha');
  const build1Calls = calls.slice(c0);

  // Verify `force` and `situation` reached `intent_weigh` (fixes Force: ? bug!)
  const weighCall = build1Calls.find(c => c.name === 'intent_weigh');
  assert.ok(weighCall && weighCall.inputs.quotes.includes('"force":"core-drive"'), 'real force flows into intent_weigh');
  assert.ok(weighCall && weighCall.inputs.quotes.includes('"situation":"architecture"'), 'real situation flows into intent_weigh');

  const intentDoc = (await projectMemoryDocument('alpha', 'intent')).text;
  const atomsDoc = (await projectMemoryDocument('alpha', 'intent-atoms')).text;
  const overviewDoc = (await projectMemoryDocument('alpha', 'overview')).text;

  assert.ok(intentDoc.includes('<!-- intent-pyramid:v3 -->'));
  assert.ok(intentDoc.includes('MY_VOUCHED_HUMAN_SEED'), 'human creation seed preserved verbatim');
  assert.equal(intentDoc.includes('fake9999'), false, 'hallucinated citation stripped');
  assert.equal(intentDoc.includes('INVENTED_FAKE_QUOTE'), false, 'fabricated signature quote dropped');
  assert.ok(intentDoc.includes('"ultra fast"'), 'deterministic fallback surfaced verified verbatim anchor');
  assert.ok(intentDoc.includes('aaaa1111#0'), 'uncovered core-drive was deterministically surfaced');
  assert.ok(atomsDoc.includes('# Intent atom ledger: alpha') && atomsDoc.includes('aaaa1111#0') && atomsDoc.includes('bbbb2222#0'));
  assert.equal(overviewDoc.includes('## Desired outcomes'), false, 'compact overview drops duplicated intent sections');
  assert.equal(m1.pyramid.intentV, mp.INTENT_PYRAMID_VERSION);

  // 2. Unchanged second regen -> ZERO LLM calls!
  const c1 = calls.length;
  await regenerateProjectDocs('alpha');
  assert.equal(calls.length, c1, 'unchanged second regen makes 0 LLM calls');

  // 3. Incremental addition of 1 voice session -> keeps taxonomy anchored & SKIPS untouched `speed` pillar!
  const k3 = 'v2:conv_cccc333300000003';
  addSession(k3, 'Add headset pause control for hands-free voice.', '2026-12-22T10:00:00Z');
  await extractLeaf(k3);

  const c2 = calls.length;
  await regenerateProjectDocs('alpha');
  const build3Calls = calls.slice(c2);
  assert.equal(build3Calls.filter(c => c.name === 'intent_taxonomy').length, 0, 'anchored taxonomy reused without churn');
  const pillarCalls3 = build3Calls.filter(c => c.name === 'intent_pillar');
  assert.equal(pillarCalls3.length, 1, 'ONLY the 1 touched pillar (voice) regenerated');
  assert.ok(pillarCalls3[0].inputs.pillar.includes('(voice)'), 'untouched speed pillar skipped completely');

  // 4. Add 5 `_unfit` 3D CAD sessions -> triggers automatic clean taxonomy rediscovery!
  routeUnfit = true;
  for (let i = 0; i < 5; i++) {
    const ku = `v2:conv_cad0000${i}0000000${i}`;
    addSession(ku, `Support 3D CAD mesh editing feature #${i}.`, `2026-12-2${3 + i % 5}T10:00:00Z`);
    await extractLeaf(ku);
  }
  const c3 = calls.length;
  await regenerateProjectDocs('alpha');
  const build4Calls = calls.slice(c3);
  assert.equal(build4Calls.filter(c => c.name === 'intent_taxonomy').length, 1, '>=5 _unfit atoms triggered clean taxonomy rediscovery');
  const intentDoc4 = (await projectMemoryDocument('alpha', 'intent')).text;
  assert.ok(intentDoc4.includes('## 3D CAD Workspace'), 'new pillar promoted automatically on rediscovery');

  // 5. Explicit `forceTaxonomy: true` re-runs taxonomy even with no leaf changes!
  const c4 = calls.length;
  await regenerateProjectDocs('alpha', () => {}, { forceTaxonomy: true });
  const build5Calls = calls.slice(c4);
  assert.equal(build5Calls.filter(c => c.name === 'intent_taxonomy').length, 1, 'forceTaxonomy bypasses skip cache');
});

test('records.js supports optional intent-atoms drill-down and app.html wires intent-atoms annex cleanly', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-rec-atoms-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const intentPath = path.join(tmp, 'intent.md');
  const atomsPath = path.join(tmp, 'intent-atoms.md');
  fs.writeFileSync(intentPath, '# Deep project intent: alpha\n\nZOOM2_MARKER\n');
  fs.writeFileSync(atomsPath, '# Intent atom ledger: alpha\n\nATOM_LEDGER_MARKER\n');

  const rec = recordsLib.createRecords({
    index: () => ({}),
    epics: () => ({}),
    search: async () => ({ groups: [], total: 0 }),
    cachePathFor: () => '',
    keyForSessionPath: () => null,
    projectNameOf: () => 'alpha',
    projectMetaFor: () => ({ entries: [] }),
    projectMemoryIndex: () => [{ name: 'alpha', title: null, cwd: '/tmp/alpha', conversations: 1, docs: { overview: false, intent: true, environment: false, status: false, work: false } }],
    projectMemoryDocument: async (_proj, kind) => {
      if (kind === 'intent') return { project: 'alpha', kind, path: intentPath, text: fs.readFileSync(intentPath, 'utf8') };
      if (kind === 'intent-atoms') return { project: 'alpha', kind, path: atomsPath, text: fs.readFileSync(atomsPath, 'utf8') };
      throw new Error('missing');
    },
    areaMemoryDocument: async () => { throw new Error('missing'); },
    epicMemoryDocument: async () => { throw new Error('missing'); },
    declaredAreasFor: () => ({}),
    trustLabel: () => '[unverified]',
    notesDir: tmp,
    epicsDir: tmp,
    evidenceForKey: () => null,
  });

  const defaultMem = await rec.run('memory', { project: 'alpha' });
  assert.ok(defaultMem.text.includes('ZOOM2_MARKER'));
  assert.equal(defaultMem.text.includes('ATOM_LEDGER_MARKER'), false, 'default memory dump excludes atom ledger');

  const atomsMem = await rec.run('memory', { project: 'alpha', kind: 'intent-atoms' });
  assert.ok(atomsMem.text.includes('ATOM_LEDGER_MARKER'), 'explicit kind=intent-atoms returns atom ledger');

  const html = fs.readFileSync(path.join(__dirname, '../app.html'), 'utf8');
  assert.match(html, /'intent-atoms', 'intent atoms', true, true/, 'intent-atoms annex is lazy-loaded');
  assert.match(html, /intent-pyramid:v/, 'cleanProjectDoc strips intent-pyramid marker');
  const scriptMatches = [...html.matchAll(/<script(?![^>]*\bsrc=)([^>]*)>([\s\S]*?)<\/script>/gi)];
  for (const [, attrs, code] of scriptMatches) {
    if (/type\s*=\s*["']application\//i.test(attrs)) continue;
    assert.doesNotThrow(() => new vm.Script(code), 'inline app.html script parses cleanly');
  }

  // Verify server.js wires intent-atoms cleanly into Context Finder & optional memory docs
  // without leaking it into default MEMORY_DOC_KINDS ('map' / Turn 1 auto-injection).
  const serverSrc = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  assert.match(serverSrc, /MEMORY_OPTIONAL_DOC_KINDS\s*=\s*\['intent-atoms'\]/);
  assert.match(serverSrc, /function memoryDocPathFor\(/);
  assert.equal(mp.MEMORY_DOC_KINDS.includes('intent-atoms'), false, 'MEMORY_DOC_KINDS stays compact (excludes intent-atoms)');
});
