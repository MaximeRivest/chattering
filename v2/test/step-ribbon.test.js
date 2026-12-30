'use strict';
// Comprehensive unit, integration, and real Chromium E2E tests for Step Ribbon
// (two-pass AI step narration, SQLite persistence, ground-truth classification,
// zero-cost fresh-install default, instant classic <-> ribbon toggle, zero-jitter
// layout invariants, Tufte margin-annotated diffs, dock-mounted AI checkup, and themes).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = fs.promises;
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const ROOT = path.join(__dirname, '..', '..');

const { MasterNotebook } = require('../brain/notebook.js');
const { AgentCoordinator } = require('../brain/coordinator.js');
const { createV2Server } = require('../brain/server.js');
const {
  classifyToolCategory,
  parseDiffLinesFromBlock,
  extractTurnTrace,
  validateAndRepairPass1,
  validateAndRepairPass2,
  createStepRibbonManager,
} = require('../brain/step-ribbon.js');
const { makeAdapterDescriptor, capabilitySupported } = require('../protocol/schema.js');
const settingsMod = require('../../settings.js');
const { createAiPrograms } = require('../../ai-programs.js');
const { chromiumBinary, chromiumAvailable, CHROMIUM_TEST_FLAGS } = require('../../test/helpers/chromium.js');

const skipBrowser = !chromiumAvailable() ? 'Chromium is required for browser E2E test' : false;

function buildSampleBlocks(workDir) {
  const fileA = path.join(workDir, 'v2', 'hands', 'adapter.js');
  return [
    { kind: 'thinking', text: 'Let us inspect adapter.js and search for skip-permission flags before patching.' },
    {
      kind: 'tool',
      callId: 'tc_read_1',
      name: 'read_file',
      args: { Path: fileA, StartLine: 1, EndLine: 60 },
      output: '1: function buildFlags(mode) {\n2:   return mode === "full" ? ["--yes"] : [];\n3: }\n',
      done: true,
    },
    {
      kind: 'tool',
      callId: 'tc_rg_2',
      name: 'run_command',
      args: { CommandLine: 'rg dangerouslySkipPermissions v2/' },
      output: 'v2/hands/adapter.js:42: args.push("--dangerously-skip-permissions");\n',
      done: true,
    },
    {
      kind: 'tool',
      callId: 'tc_test_fail_3',
      name: 'run_command',
      args: { CommandLine: 'node --test v2/test/adapters.test.js' },
      output: 'not ok 1 - full mode flag\nAssertionError: expected --yes\n',
      isError: true,
      done: true,
    },
    {
      kind: 'thinking',
      text: 'The flag name in the new CLI is --allow-all; update buildFlags accordingly.',
    },
    {
      kind: 'tool',
      callId: 'tc_edit_4',
      name: 'edit_file',
      args: {
        Path: fileA,
        oldText: 'function buildFlags(mode) {\n  return mode === "full" ? ["--yes"] : [];\n}',
        newText: 'function buildFlags(mode) {\n  return mode === "full" ? ["--allow-all", "--no-prompt"] : [];\n}',
      },
      diff: [
        '@@ -1,3 +1,3 @@',
        ' function buildFlags(mode) {',
        '-  return mode === "full" ? ["--yes"] : [];',
        '+  return mode === "full" ? ["--allow-all", "--no-prompt"] : [];',
        ' }',
      ].join('\n'),
      output: 'Updated v2/hands/adapter.js',
      done: true,
    },
    {
      kind: 'tool',
      callId: 'tc_slip_5',
      name: 'run_command',
      args: { CommandLine: 'node --test v2/test/wrong-file.test.js' },
      output: 'Error: Cannot find module wrong-file.test.js',
      isError: true,
      done: true,
    },
    {
      kind: 'tool',
      callId: 'tc_test_ok_6',
      name: 'run_command',
      args: { CommandLine: 'node --test v2/test/adapters.test.js' },
      output: '# tests 4\n# pass 4\n# fail 0\n',
      done: true,
    },
    { kind: 'text', text: 'Updated `buildFlags` to pass `--allow-all` and verified all 4 adapter tests pass.' },
  ];
}

function buildMockPass2Output() {
  return {
    glossary: [{ term: 'adapter flags', plain: 'command-line switches sent to the worker CLI' }],
    turnStory: 'The assistant found the outdated permission switch in the adapter, updated it to the new pair of flags, tripped briefly on a misspelled test path, and then confirmed all four adapter tests pass.',
    aiReview: {
      health: 'bumpy',
      verdict: 'The fix itself was clean, though the AI guessed a test filename instead of reusing the one it had just run.',
      lessons: [
        { kind: 'context', text: 'Listing the main test paths in `AGENTS.md` prevents guessed filenames.' },
        { kind: 'prompt', text: 'When asking for a flag update, name the exact test file you want re-run.' },
        { kind: 'system', text: 'Chattering passes adapter flags straight to the spawned CLI process.' },
      ],
    },
    steps: [
      { id: 'S1', category: 'read', status: 'ok', headline: 'Opened the adapter flag builder to see how full access is wired', why: 'Needed the current switch list before changing anything.' },
      // Deliberately misclassify S2 as 'read' in the mock LLM output to verify ground-truth override to 'run'!
      { id: 'S2', category: 'read', status: 'ok', headline: 'Searched the v2 folder for old skip-permission flags', why: 'Checked whether any other file still passed the legacy switch.' },
      { id: 'S3', category: 'run', status: 'ok', runOutcome: 'failed', headline: 'Ran the adapter tests to confirm the failure first', why: 'Reproduced the failing assertion before editing code.' },
      {
        id: 'S4',
        category: 'edit',
        status: 'ok',
        headline: 'Switched full-access mode to the new allow-all flag pair',
        why: 'The updated CLI expects `--allow-all` and `--no-prompt` instead of `--yes`.',
        diffNotes: [
          { startIdx: 1, endIdx: 2, tag: 'core', why: 'Replaces the retired `--yes` flag with the two flags the worker CLI now requires.' },
          // Deliberately out-of-bounds note to confirm sanitizer drops it cleanly
          { startIdx: 99, endIdx: 120, tag: 'fix', why: 'Should be filtered out.' },
        ],
      },
      {
        id: 'S5',
        category: 'run',
        status: 'ai-mistake',
        headline: 'Tried running a test file that does not exist',
        why: 'Typed `wrong-file.test.js` from memory instead of `adapters.test.js`.',
        aiMistake: {
          label: 'Wrong filename',
          whatTheAiDid: 'Guessed `wrong-file.test.js` instead of reusing the path from step 3.',
          howToPrevent: 'Pin the exact verification command in the project notes.',
          recoveredBy: 'S6',
        },
      },
      { id: 'S6', category: 'run', status: 'recovery', runOutcome: 'passed', headline: 'Re-ran the real adapter suite and all four tests passed', why: 'Confirmed the flag change works end to end.' },
    ],
  };
}

// ---------------------------------------------------------------------------
// 1. SQLite persistence & cascade delete
// ---------------------------------------------------------------------------
test('MasterNotebook persists step_narrations, includes them in snapshot, and cascades on delete', () => {
  const nb = new MasterNotebook(':memory:');
  try {
    const conv = nb.createConversation({ title: 'Narration DB test', cwd: '/tmp/proj' });
    const u = nb.createNode({ conversationId: conv.id, kind: 'user', status: 'completed', text: 'Fix flags', setHead: true });
    const a = nb.createNode({
      conversationId: conv.id,
      parentId: u.id,
      kind: 'assistant',
      status: 'completed',
      text: 'Done.',
      blocks: buildSampleBlocks('/tmp/proj'),
      setHead: true,
    });

    assert.equal(nb.getStepNarration(a.id), null);

    const saved = nb.upsertStepNarration({
      nodeId: a.id,
      conversationId: conv.id,
      pass: 'pass2',
      stepCount: 6,
      fingerprint: 'fp_abc',
      status: 'ready',
      model: 'openai/gpt-5',
      pass1: null,
      pass2: buildMockPass2Output(),
      stats: { pass2Ms: 420 },
    });
    assert.equal(saved.nodeId, a.id);
    assert.equal(saved.status, 'ready');
    assert.equal(saved.pass, 'pass2');
    assert.equal(saved.pass2.aiReview.health, 'bumpy');
    assert.equal(saved.stats.pass2Ms, 420);

    const fetched = nb.getStepNarration(a.id);
    assert.equal(fetched.fingerprint, 'fp_abc');
    assert.equal(fetched.pass2.steps.length, 6);

    const snap = nb.getConversationSnapshot(conv.id);
    assert.ok(snap.stepNarrations && snap.stepNarrations[a.id], 'snapshot includes stepNarrations map');
    assert.equal(snap.stepNarrations[a.id].pass2.aiReview.health, 'bumpy');

    // Cascade delete when conversation is removed
    nb.deleteConversation(conv.id);
    assert.equal(nb.getStepNarration(a.id), null);
  } finally {
    nb.close();
  }
});

// ---------------------------------------------------------------------------
// 2. Ground-truth classification, diff parser, coalesced chain extraction, validation
// ---------------------------------------------------------------------------
test('step-ribbon normalizer enforces shell=run ground truth, parses all diff formats, and walks coalesced chains', () => {
  // Shell tools must ALWAYS classify as 'run' regardless of the command inside
  for (const name of ['bash', 'run_command', 'default_api:run_command', 'shell', 'exec_command', 'command_execution']) {
    assert.equal(classifyToolCategory(name, { CommandLine: 'rg foo src/' }), 'run', `${name} -> run`);
  }
  assert.equal(classifyToolCategory('read_file', { Path: 'a.js' }), 'read');
  assert.equal(classifyToolCategory('edit_file', { Path: 'a.js' }), 'edit');
  assert.equal(classifyToolCategory('call_mcp_tool', { ToolName: 'artifact' }), 'deliver');

  // Diff parser: unified diff with multi-hunk gap
  const uni = parseDiffLinesFromBlock({
    diff: '@@ -1,2 +1,2 @@\n-old1\n+new1\n ctx\n@@ -20,2 +20,2 @@\n-old20\n+new20\n',
  });
  assert.equal(uni.diffLines.some(l => l.type === 'gap'), true);
  assert.equal(uni.diffStats.add, 2);
  assert.equal(uni.diffStats.del, 2);

  // Diff parser: Pi line-numbered diff
  const piLines = parseDiffLinesFromBlock({
    diff: ' 10 const a = 1;\n-11 const b = 2;\n+11 const b = 3;\n...\n+20 const c = 4;\n',
  }).diffLines;
  assert.equal(piLines[0].oldLine, 10);
  assert.equal(piLines[1].type, 'del');
  assert.equal(piLines[2].type, 'add');
  assert.equal(piLines[3].type, 'gap');

  // Diff parser: oldText/newText fallback when block.diff is absent
  const fallbackEdit = parseDiffLinesFromBlock({
    args: { oldText: 'a\nb\nc', newText: 'a\nB\nc' },
  });
  assert.equal(fallbackEdit.diffStats.del, 1);
  assert.equal(fallbackEdit.diffStats.add, 1);

  // Diff parser: write_file content fallback
  const writeFallback = parseDiffLinesFromBlock({
    name: 'write_file',
    args: { Content: 'line1\nline2\n' },
  });
  assert.equal(writeFallback.diffLines.length, 2);
  assert.equal(writeFallback.diffLines.every(l => l.type === 'add'), true);

  // Coalesced assistant chain extraction (u1 -> a1 -> a2)
  const nb = new MasterNotebook(':memory:');
  try {
    const conv = nb.createConversation({ title: 'Chain test', cwd: '/tmp/repo' });
    const u1 = nb.createNode({ conversationId: conv.id, kind: 'user', status: 'completed', text: 'Update flags', setHead: true });
    const blocks = buildSampleBlocks('/tmp/repo');
    const a1 = nb.createNode({
      conversationId: conv.id,
      parentId: u1.id,
      kind: 'assistant',
      status: 'completed',
      text: '',
      blocks: blocks.slice(0, 3),
      setHead: true,
    });
    const a2 = nb.createNode({
      conversationId: conv.id,
      parentId: a1.id,
      kind: 'assistant',
      status: 'completed',
      text: 'Updated flags.',
      blocks: blocks.slice(3),
      setHead: true,
    });

    const trace = extractTurnTrace(nb, conv, a2);
    assert.ok(trace);
    assert.equal(trace.steps.length, 6);
    assert.equal(trace.userPrompt, 'Update flags');
    assert.equal(trace.steps[1].id, 'S2');
    assert.equal(trace.steps[1].category, 'run', 'rg via run_command stays run');

    const repaired = validateAndRepairPass2(trace, buildMockPass2Output(), []);
    assert.equal(repaired.steps.length, 6);
    // S2 was deliberately returned as 'read' by mock LLM; validator MUST restore 'run'
    assert.equal(repaired.steps[1].category, 'run', 'shell command cannot be downgraded to read');
    // S4 diffNotes must drop the out-of-bounds note (99..120) and keep the valid one
    assert.equal(repaired.steps[3].diffNotes.length, 1);
    assert.equal(repaired.steps[3].diffNotes[0].tag, 'core');
    assert.ok(repaired.steps[3].diffNotes[0].why.includes('retired'));
    // S5 AI slip keeps validated recoveredBy = S6
    assert.equal(repaired.steps[4].status, 'ai-mistake');
    assert.equal(repaired.steps[4].aiMistake.recoveredBy, 'S6');
  } finally {
    nb.close();
  }
});

// ---------------------------------------------------------------------------
// 3. Settings normalization (`stepRibbon`)
// ---------------------------------------------------------------------------
test('settings.js defaults stepRibbon.on=true, allows opt-out, and normalizes dedicated model selection', () => {
  const fresh = settingsMod.normalizeSettings({});
  assert.equal(fresh.stepRibbon.on, true, 'fresh installs enable Step Ribbon by default');
  assert.equal(fresh.stepRibbon.thinking, 'low');

  const offCfg = settingsMod.normalizeSettings({ stepRibbon: { on: false } });
  assert.equal(offCfg.stepRibbon.on, false, 'explicit stepRibbon.on=false disables Step Ribbon');

  const piCfg = settingsMod.normalizeSettings({
    stepRibbon: {
      on: true,
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      thinking: 'high',
    },
  });
  assert.equal(piCfg.stepRibbon.on, true);
  assert.equal(piCfg.stepRibbon.provider, 'anthropic');
  assert.equal(piCfg.stepRibbon.model, 'claude-sonnet-4-5');
  assert.equal(piCfg.stepRibbon.thinking, 'high');

  const nonPiCfg = settingsMod.normalizeSettings({
    stepRibbon: {
      on: true,
      harness: 'claude',
      account: 'work',
      model: 'claude-opus-4-6',
      thinking: 'medium',
    },
  });
  assert.equal(nonPiCfg.stepRibbon.on, true);
  assert.equal(nonPiCfg.stepRibbon.harness, 'claude');
  assert.equal(nonPiCfg.stepRibbon.account, 'work');
  assert.equal(nonPiCfg.stepRibbon.model, 'claude-opus-4-6');
  assert.equal(nonPiCfg.stepRibbon.thinking, 'medium');
});

// ---------------------------------------------------------------------------
// 3b. FunctAI program registration (`step_ribbon_live` & `step_ribbon_story`)
// ---------------------------------------------------------------------------
test('ai-programs registers step_ribbon_live and step_ribbon_story and FunctAI renders both cleanly', async t => {
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-srib-prog-'));
  t.after(() => fs.rmSync(logDir, { recursive: true, force: true }));
  const programs = createAiPrograms({
    piExec: async () => ({ role: 'assistant', content: [{ type: 'text', text: '' }] }),
    chatPost: async () => ({ status: 200, json: {} }),
    voiceEndpoint: () => ({ url: 'http://voice/v1/chat/completions', model: 'qwen', timeoutMs: 1000 }),
    lm: () => 'openai-codex/gpt-x',
    logFolder: () => logDir,
  });
  const { lib, defs, fns } = await programs.load();
  for (const name of ['step_ribbon_live', 'step_ribbon_story', 'step_ribbon_story_arc', 'step_ribbon_story_chunk']) {
    assert.ok(defs[name], `${name} definition present`);
    assert.ok(fns[name], `${name} FunctAI program compiled`);
    const inputs = Object.fromEntries(Object.keys(defs[name].inputs).map(k => [k, `sample ${k}`]));
    const rendered = lib.withSettings({ lm: 'openai-codex/gpt-x' }, () => fns[name].render(inputs));
    assert.equal(rendered.messages.length, 1, `${name} renders a single prompt message`);
    assert.match(fns[name].version, /^sha256:[0-9a-f]{64}$/, `${name} has deterministic version hash`);
  }
});

// ---------------------------------------------------------------------------
// 4. Manager + HTTP + WebSocket integration (zero-cost default, cache hit, auto-on)
// ---------------------------------------------------------------------------
test('StepRibbonManager respects on=false default, caches Pass 2, broadcasts WS updates, and auto-runs when on=true', async t => {
  const nb = new MasterNotebook(':memory:');
  t.after(() => nb.close());

  let aiCalls = 0;
  let autoEnabled = false;
  const mockRunAiProgram = async (_identity, programId, inputs, opts) => {
    aiCalls++;
    assert.equal(programId, 'step_ribbon_story');
    assert.ok(String(inputs.trace).includes('rg dangerouslySkipPermissions'));
    assert.equal(opts.thinking, 'low');
    return { outputs: buildMockPass2Output(), model: 'mock/story-1' };
  };

  const mockHands = {
    async call(op) {
      if (op === 'discover') return [];
      if (op === 'projectsList') return [];
      return null;
    },
    async startRun() {},
  };
  const coordinator = new AgentCoordinator({ notebook: nb, hands: mockHands });
  const srv = createV2Server({
    notebook: nb,
    hands: mockHands,
    coordinator,
    runAiProgram: mockRunAiProgram,
    getStepRibbonConfig: () => ({
      on: autoEnabled,
      model: null,
      modelLabel: 'mock/story-1',
      thinking: 'low',
      health: null,
    }),
  });
  await new Promise(r => srv.server.listen(0, '127.0.0.1', r));
  const addr = srv.server.address();
  t.after(() => srv.close());

  const conv = nb.createConversation({ title: 'API test', cwd: '/tmp/repo' });
  const u1 = nb.createNode({ conversationId: conv.id, kind: 'user', status: 'completed', text: 'Update flags', setHead: true });
  const a1 = nb.createNode({
    conversationId: conv.id,
    parentId: u1.id,
    kind: 'assistant',
    status: 'running',
    text: '',
    blocks: buildSampleBlocks('/tmp/repo'),
    setHead: true,
  });

  // Complete turn while autoEnabled === false -> ZERO background calls!
  nb.updateNode(a1.id, { status: 'completed', text: 'Done.' }, { eventType: 'node_status' });
  await new Promise(r => setTimeout(r, 80));
  assert.equal(aiCalls, 0, 'fresh default on=false makes zero background AI calls');

  // Connect WebSocket and subscribe to `conv.id` to observe transient `step_ribbon_updated` events
  const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws`);
  const wsEvents = [];
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', reject, { once: true });
  });
  ws.addEventListener('message', ev => {
    try { wsEvents.push(JSON.parse(String(ev.data))); } catch {}
  });
  ws.send(JSON.stringify({ type: 'subscribe', conversationId: conv.id }));
  await new Promise(r => setTimeout(r, 40));
  t.after(() => { try { ws.close(); } catch {} });

  // Explicit POST narrates Pass 2, saves to SQLite, broadcasts WS event
  const res1 = await fetch(`http://127.0.0.1:${addr.port}/api/v2/conversations/${encodeURIComponent(conv.id)}/step-ribbon`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ nodeId: a1.id }),
  });
  assert.equal(res1.status, 200);
  const body1 = await res1.json();
  assert.equal(body1.cached, false);
  assert.equal(body1.narration.status, 'ready');
  assert.equal(body1.narration.pass, 'pass2');
  assert.equal(body1.narration.pass2.steps[1].category, 'run');
  assert.equal(aiCalls, 1);

  // Second POST hits SQLite cache with zero extra LLM calls
  const res2 = await fetch(`http://127.0.0.1:${addr.port}/api/v2/conversations/${encodeURIComponent(conv.id)}/step-ribbon`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ nodeId: a1.id }),
  });
  const body2 = await res2.json();
  assert.equal(body2.cached, true);
  assert.equal(aiCalls, 1);

  // Confirm WS received transient `step_ribbon_updated` with ready narration
  await new Promise(r => setTimeout(r, 60));
  const readyEvt = wsEvents.find(m => m.type === 'event' && m.event?.type === 'step_ribbon_updated' && m.event?.payload?.narration?.status === 'ready');
  assert.ok(readyEvt, 'WS receives transient step_ribbon_updated ready event');

  // GET conversation snapshot exposes `stepRibbonConfig` and cached `stepNarrations`
  const snapRes = await fetch(`http://127.0.0.1:${addr.port}/api/v2/conversations/${encodeURIComponent(conv.id)}`);
  const snap = await snapRes.json();
  assert.equal(snap.stepRibbonConfig.available, true);
  assert.equal(snap.stepRibbonConfig.enabled, false);
  assert.ok(snap.stepNarrations[a1.id]);

  // Now enable automatic server-side narration and complete a new node
  autoEnabled = true;
  const u2 = nb.createNode({ conversationId: conv.id, parentId: a1.id, kind: 'user', status: 'completed', text: 'Second turn', setHead: true });
  const a2 = nb.createNode({
    conversationId: conv.id,
    parentId: u2.id,
    kind: 'assistant',
    status: 'running',
    text: '',
    blocks: buildSampleBlocks('/tmp/repo'),
    setHead: true,
  });
  nb.updateNode(a2.id, { status: 'completed', text: 'Second done.' }, { eventType: 'node_status' });

  const t0 = Date.now();
  while (Date.now() - t0 < 5000) {
    const rec = nb.getStepNarration(a2.id);
    if (rec && rec.status === 'ready') break;
    await new Promise(r => setTimeout(r, 40));
  }
  const autoRec = nb.getStepNarration(a2.id);
  assert.ok(autoRec && autoRec.status === 'ready', 'automatic Pass 2 runs when stepRibbon.on=true');
  assert.equal(aiCalls, 2);
});

// ---------------------------------------------------------------------------
// 5. Real Headless Chromium E2E: toggle classic <-> ribbon, 0px tick shift,
//    0px row-top jitter, Tufte margin diffs, dock-mounted checkup, themes
// ---------------------------------------------------------------------------
async function launchCdpPage(t, url) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-srib-chrome-'));
  t.after(() => fs.rmSync(userDataDir, { recursive: true, force: true }));

  const bin = chromiumBinary();
  const proc = spawn(bin, [
    ...CHROMIUM_TEST_FLAGS,
    '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`,
    '--window-size=1280,900',
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  t.after(() => { try { proc.kill('SIGKILL'); } catch {} });

  const wsUrl = await new Promise((resolve, reject) => {
    let stderr = '';
    const timer = setTimeout(() => reject(new Error('Timed out waiting for Chromium DevTools URL: ' + stderr)), 15000);
    proc.stderr.on('data', d => {
      stderr += d.toString('utf8');
      const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderr);
      if (m) { clearTimeout(timer); resolve(m[1]); }
    });
    proc.on('exit', code => { clearTimeout(timer); reject(new Error(`Chromium exited (${code}): ${stderr}`)); });
  });

  let target = null;
  const listUrl = wsUrl.replace(/^ws:/, 'http:').replace(/\/devtools\/browser\/.*$/, '/json/list');
  const tList = Date.now();
  while (Date.now() - tList < 8000) {
    const list = await (await fetch(listUrl)).json();
    target = list.find(x => x.type === 'page') || list[0];
    if (target && target.webSocketDebuggerUrl) break;
    await new Promise(r => setTimeout(r, 50));
  }
  if (!target || !target.webSocketDebuggerUrl) {
    throw new Error('Chromium DevTools exposed no page target');
  }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  t.after(() => { try { ws.close(); } catch {} });

  let seq = 1;
  const pending = new Map();
  const pageErrors = [];
  ws.onmessage = ev => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message));
      else p.resolve(msg.result);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      pageErrors.push(msg.params?.exceptionDetails?.text || 'Uncaught exception');
    }
  };
  const cdp = (method, params = {}) => new Promise((resolve, reject) => {
    const id = seq++;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
  await cdp('Page.enable');
  await cdp('Runtime.enable');
  await cdp('Page.navigate', { url });

  const evalJs = async expr => {
    const res = await cdp('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (res.exceptionDetails) {
      throw new Error('Page eval error: ' + (res.exceptionDetails.exception?.description || res.exceptionDetails.text));
    }
    return res.result ? res.result.value : undefined;
  };
  const waitFor = async (expr, label, timeoutMs = 12000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      if (await evalJs(`Boolean(${expr})`)) return true;
      await new Promise(r => setTimeout(r, 60));
    }
    throw new Error('Timed out waiting for ' + label);
  };
  return { evalJs, waitFor, pageErrors };
}

test('Real Chromium E2E: classic <-> Step Ribbon toggle, 0px tick/row jitter, Tufte diff, dock checkup, shell=run, themes', { skip: skipBrowser, timeout: 60000 }, async t => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-srib-proj-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(workDir, 'v2', 'hands'), { recursive: true });
  fs.writeFileSync(path.join(workDir, 'v2', 'hands', 'adapter.js'), 'function buildFlags(mode) {\n  return mode === "full" ? ["--allow-all", "--no-prompt"] : [];\n}\n');

  const nb = new MasterNotebook(':memory:');
  t.after(() => nb.close());

  const conv = nb.createConversation({ title: 'Ribbon E2E check', cwd: workDir, projectId: 'demo-srib' });
  const u1 = nb.createNode({ conversationId: conv.id, kind: 'user', status: 'completed', text: 'Update full-access adapter flags', setHead: true });
  const a1 = nb.createNode({
    conversationId: conv.id,
    parentId: u1.id,
    kind: 'assistant',
    status: 'completed',
    agentId: 'pi',
    modelId: 'anthropic/claude-opus-4-6',
    modelLabel: 'Opus 4.6',
    text: 'Updated `buildFlags` to pass `--allow-all` and verified all 4 adapter tests pass.',
    blocks: buildSampleBlocks(workDir),
    setHead: true,
  });

  const mockHands = {
    async call(op) {
      if (op === 'discover') {
        return [makeAdapterDescriptor({
          id: 'pi', name: 'Pi', maker: 'Earendil', available: true,
          models: [{ id: 'anthropic/claude-opus-4-6', label: 'Opus 4.6', efforts: ['low', 'medium', 'high'] }],
          capabilities: { look: capabilitySupported(), ask: capabilitySupported(), full: capabilitySupported() },
        })];
      }
      if (op === 'projectsList') return [{ id: 'demo-srib', name: 'demo-srib', path: workDir, isGit: false, hasMemory: false, mtimeMs: Date.now() }];
      if (op === 'filesList') return [];
      if (op === 'gitDiff') return { isGit: false, branch: '', files: [], diff: '' };
      return null;
    },
    async startRun() {},
  };
  const coordinator = new AgentCoordinator({ notebook: nb, hands: mockHands });
  const srv = createV2Server({
    notebook: nb,
    hands: mockHands,
    coordinator,
    runAiProgram: async () => ({ outputs: buildMockPass2Output(), model: 'mock/opus' }),
    getStepRibbonConfig: () => ({ on: false, model: null, modelLabel: 'mock/opus', thinking: 'low', health: null }),
  });
  await new Promise(r => srv.server.listen(0, '127.0.0.1', r));
  const addr = srv.server.address();
  t.after(() => srv.close());

  const { evalJs, waitFor, pageErrors } = await launchCdpPage(t, `http://127.0.0.1:${addr.port}/`);

  // Wait for standalone v2 bootstrap & live WS, then open our seeded conversation
  await waitFor(`window.__chatteringV2 && window.__chatteringV2.store && window.__chatteringV2.store.wsState === 'live'`, 'v2 app bootstrap');
  await evalJs(`window.__chatteringV2.store.openConversation(${JSON.stringify(conv.id)})`);

  // 1) Default mode is Classic -> <details class="toolgroup v2-steps"> renders
  await waitFor(`document.querySelector('[data-node-id="${a1.id}"] details.v2-steps')`, 'classic details.v2-steps');
  const initialClassic = await evalJs(`Boolean(document.querySelector('[data-node-id="${a1.id}"] .v2-srib-host'))`);
  assert.equal(initialClassic, false, 'classic mode does not mount Step Ribbon');

  // 2) Flip to Step Ribbon via conversation ⋯ menu -> instant in-place swap!
  await evalJs(`(() => {
    const moreBtn = document.querySelector('#moreMenuBtn, [data-v2="moreMenuBtn"]');
    if (!moreBtn) throw new Error('missing moreMenuBtn');
    moreBtn.click();
    const item = document.querySelector('[data-action="toggle-step-display"]');
    if (!item) throw new Error('missing toggle-step-display menu item');
    item.click();
  })()`);

  await waitFor(`document.querySelector('[data-node-id="${a1.id}"] .v2-srib-host .v2-srib-health')`, 'Pass 2 Step Ribbon health tag');

  const afterFlip = await evalJs(`(() => {
    const host = document.querySelector('[data-node-id="${a1.id}"] .v2-srib-host');
    const ticks = [...host.querySelectorAll('.v2-srib-hit')];
    const tick0XCollapsed = ticks[0].getBoundingClientRect().left;
    const healthText = host.querySelector('.v2-srib-health')?.textContent.trim();
    const s2Kind = ticks[1]?.dataset.kind;
    const classicGone = !document.querySelector('[data-node-id="${a1.id}"] details.v2-steps');
    const pref = localStorage.getItem('ch2_step_display');
    return { tickCount: ticks.length, tick0XCollapsed, healthText, s2Kind, classicGone, pref };
  })()`);

  assert.equal(afterFlip.classicGone, true, 'classic details.v2-steps replaced in place');
  assert.equal(afterFlip.pref, 'ribbon');
  assert.equal(afterFlip.tickCount, 6);
  assert.equal(afterFlip.s2Kind, 'run', 'rg via run_command renders as run tick, never read');
  assert.equal(afterFlip.healthText, 'bumpy');

  // 3) Unfold ribbon -> verify 0px horizontal tick shift, story text, right metadata, no numbers/type words
  const unfoldMetrics = await evalJs(`(() => {
    const host = document.querySelector('[data-node-id="${a1.id}"] .v2-srib-host');
    const tick0Before = host.querySelector('.v2-srib-hit').getBoundingClientRect().left;
    host.querySelector('[data-srib-action="toggle-tree"]').click();
    const tick0After = host.querySelector('.v2-srib-hit').getBoundingClientRect().left;
    const story = host.querySelector('.v2-srib-story')?.textContent || '';
    const rows = [...host.querySelectorAll('.v2-srib-row')];
    const s2Right = rows[1]?.querySelector('.v2-srib-right')?.textContent.trim();
    const s3Right = rows[2]?.querySelector('.v2-srib-right')?.textContent.trim();
    const s4Right = rows[3]?.querySelector('.v2-srib-right')?.textContent.trim();
    const s6Right = rows[5]?.querySelector('.v2-srib-right')?.textContent.trim();
    return {
      tickShiftPx: Math.abs(tick0After - tick0Before),
      story,
      rowCount: rows.length,
      s2Kind: rows[1]?.dataset.kind,
      s2Right,
      s3Right,
      s4Right,
      s6Right,
    };
  })()`);

  assert.ok(unfoldMetrics.tickShiftPx <= 0.5, `0px horizontal tick shift on unfold (got ${unfoldMetrics.tickShiftPx}px)`);
  assert.ok(unfoldMetrics.story.includes('four adapter tests pass'), 'Pass 2 turnStory renders');
  assert.equal(unfoldMetrics.rowCount, 6);
  assert.equal(unfoldMetrics.s2Kind, 'run');
  assert.equal(unfoldMetrics.s2Right, 'rg');
  assert.ok(unfoldMetrics.s3Right.includes('failed'), `failed test shows failed outcome (${unfoldMetrics.s3Right})`);
  assert.ok(unfoldMetrics.s4Right.includes('+1') && (unfoldMetrics.s4Right.includes('−1') || unfoldMetrics.s4Right.includes('-1')), `edit shows +1/−1 (${unfoldMetrics.s4Right})`);
  assert.ok(unfoldMetrics.s6Right.includes('passed'), `passing test shows passed outcome (${unfoldMetrics.s6Right})`);

  // 4) Expand edit step (S4) -> 0px vertical row-top jump, no toolbar reflow, Tufte margin note + clickable path + evidence tabs
  const editExpand = await evalJs(`(() => {
    const host = document.querySelector('[data-node-id="${a1.id}"] .v2-srib-host');
    const row4 = host.querySelector('.v2-srib-row[data-srib-row="S4"]');
    const collapseBtnBefore = host.querySelector('[data-srib-action="collapse-all"]').getBoundingClientRect().left;
    const rowTopBefore = row4.getBoundingClientRect().top;
    row4.querySelector('.v2-srib-row-hdr').click();
    const row4After = host.querySelector('.v2-srib-row[data-srib-row="S4"]');
    const rowTopAfter = row4After.getBoundingClientRect().top;
    const collapseBtnAfter = host.querySelector('[data-srib-action="collapse-all"]').getBoundingClientRect().left;
    const marginText = row4After.querySelector('.v2-srib-diff-margin[data-tag]')?.textContent.trim() || '';
    const fileBtn = row4After.querySelector('.v2-srib-fname[data-transcript-path]');
    // Click evidence 'arguments' tab
    const argsTab = row4After.querySelector('[data-srib-ev-tab="args"]');
    if (argsTab) argsTab.click();
    const preText = host.querySelector('.v2-srib-row[data-srib-row="S4"] .v2-srib-ev-pane pre')?.textContent || '';
    return {
      rowJumpPx: Math.abs(rowTopAfter - rowTopBefore),
      toolbarShiftPx: Math.abs(collapseBtnAfter - collapseBtnBefore),
      marginText,
      filePath: fileBtn?.dataset.transcriptPath || '',
      hasArgsPre: preText.includes('--allow-all'),
    };
  })()`);

  assert.ok(editExpand.rowJumpPx <= 1, `0px vertical row-top jump on expand (got ${editExpand.rowJumpPx}px)`);
  assert.ok(editExpand.toolbarShiftPx <= 0.5, `0px toolbar reflow on expand (got ${editExpand.toolbarShiftPx}px)`);
  assert.ok(editExpand.marginText.includes('retired'), `Tufte margin note rendered (${editExpand.marginText})`);
  assert.ok(editExpand.filePath.endsWith('adapter.js'), `clickable diff file path (${editExpand.filePath})`);
  assert.equal(editExpand.hasArgsPre, true);

  // 5) Expand AI slip (S5) and click "see the fix ↓" -> opens S6
  const slipJump = await evalJs(`(() => {
    const host = document.querySelector('[data-node-id="${a1.id}"] .v2-srib-host');
    host.querySelector('.v2-srib-row[data-srib-row="S5"] .v2-srib-row-hdr').click();
    const slipText = host.querySelector('.v2-srib-row[data-srib-row="S5"] .v2-srib-snag')?.textContent || '';
    host.querySelector('[data-srib-jump="S6"]').click();
    const s6Open = host.querySelector('.v2-srib-row[data-srib-row="S6"]')?.classList.contains('is-open');
    return { slipText, s6Open };
  })()`);
  assert.ok(slipJump.slipText.includes('wrong-file.test.js'));
  assert.equal(slipJump.s6Open, true);

  // 6) Click `bumpy` health tag -> checkup drawer mounts directly INSIDE `.v2-srib-dock` right below the tag
  const checkup = await evalJs(`(() => {
    const host = document.querySelector('[data-node-id="${a1.id}"] .v2-srib-host');
    host.querySelector('[data-srib-action="toggle-checkup"]').click();
    const dock = host.querySelector('.v2-srib-dock');
    const drawer = dock.querySelector('.v2-srib-checkup');
    const labels = [...drawer.querySelectorAll('.v2-srib-lk')].map(el => el.textContent.trim());
    return { mountedInDock: Boolean(drawer), labels, verdict: drawer?.querySelector('.v2-srib-verdict')?.textContent || '' };
  })()`);
  assert.equal(checkup.mountedInDock, true, 'AI checkup grows directly inside sticky dock');
  assert.deepEqual(checkup.labels, ['Missing context', 'Next prompt', 'How it works']);
  assert.ok(checkup.verdict.includes('misspelled') || checkup.verdict.includes('guessed'));

  // 7) Expand all / Collapse all + Theme switch (Light -> Dark -> E-ink)
  const themeAndCollapse = await evalJs(`(() => {
    const host = document.querySelector('[data-node-id="${a1.id}"] .v2-srib-host');
    host.querySelector('[data-srib-action="expand-all"]').click();
    const openAfterAll = host.querySelectorAll('.v2-srib-row.is-open').length;
    host.querySelector('[data-srib-action="collapse-all"]').click();
    const openAfterCollapse = host.querySelectorAll('.v2-srib-row.is-open').length;
    const checkupAfterCollapse = Boolean(host.querySelector('.v2-srib-checkup'));

    document.documentElement.setAttribute('data-theme', 'dark');
    const darkBg = getComputedStyle(host.querySelector('.v2-srib-block')).backgroundColor;
    document.documentElement.setAttribute('data-theme', 'eink');
    const einkBorder = getComputedStyle(host.querySelector('.v2-srib-block')).borderTopStyle;
    document.documentElement.setAttribute('data-theme', 'light');
    return { openAfterAll, openAfterCollapse, checkupAfterCollapse, darkBg, einkBorder };
  })()`);
  assert.equal(themeAndCollapse.openAfterAll, 6);
  assert.equal(themeAndCollapse.openAfterCollapse, 0);
  assert.equal(themeAndCollapse.checkupAfterCollapse, false);
  assert.ok(themeAndCollapse.darkBg && themeAndCollapse.darkBg !== 'rgba(0, 0, 0, 0)');
  assert.equal(themeAndCollapse.einkBorder, 'solid');

  // 8) Toggle back to Classic via ⋯ menu -> instant in-place swap back to <details class="toolgroup v2-steps">
  await evalJs(`(() => {
    document.querySelector('#moreMenuBtn, [data-v2="moreMenuBtn"]').click();
    document.querySelector('[data-action="toggle-step-display"]').click();
  })()`);
  await waitFor(`document.querySelector('[data-node-id="${a1.id}"] details.v2-steps')`, 'flip back to classic details.v2-steps');
  const backClassic = await evalJs(`({
    hasClassic: Boolean(document.querySelector('[data-node-id="${a1.id}"] details.v2-steps')),
    hasRibbon: Boolean(document.querySelector('[data-node-id="${a1.id}"] .v2-srib-host')),
    pref: localStorage.getItem('ch2_step_display'),
  })`);
  assert.equal(backClassic.hasClassic, true);
  assert.equal(backClassic.hasRibbon, false);
  assert.equal(backClassic.pref, 'classic');

  assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
});
// ---------------------------------------------------------------------------
// 6. Embedded app.html + server.js Chromium E2E: static route, Settings →
//    Appearance (device toggle) & Settings → Model (server default + thinking),
//    live in-place Step Ribbon mount with cached SQLite narration
// ---------------------------------------------------------------------------
async function freePort() {
  const s = net.createServer();
  await new Promise(r => s.listen(0, '127.0.0.1', r));
  const port = s.address().port;
  await new Promise(r => s.close(r));
  return port;
}

test('Embedded app.html + server.js Chromium E2E: Settings Appearance & Model controls + live Step Ribbon swap', { skip: skipBrowser, timeout: 90000 }, async t => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-srib-emb-'));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

  const xdgConfig = path.join(tmpHome, '.config');
  const xdgData = path.join(tmpHome, '.local', 'share');
  const xdgCache = path.join(tmpHome, '.cache');
  const workDir = path.join(tmpHome, 'demo-repo');
  const v2DbPath = path.join(xdgData, 'chattering', 'v2-notebook.db');
  await fsp.mkdir(xdgConfig, { recursive: true });
  await fsp.mkdir(path.join(xdgData, 'chattering'), { recursive: true });
  await fsp.mkdir(xdgCache, { recursive: true });
  await fsp.mkdir(path.join(workDir, 'v2', 'hands'), { recursive: true });
  await fsp.writeFile(path.join(workDir, 'v2', 'hands', 'adapter.js'), 'function buildFlags(mode) {\n  return mode === "full" ? ["--allow-all", "--no-prompt"] : [];\n}\n');

  // Seed v2 conversation + pre-cached Pass 2 narration directly in SQLite
  const nb = new MasterNotebook(v2DbPath);
  const conv = nb.createConversation({ title: 'Embedded Step Ribbon check', cwd: workDir, projectId: 'demo-repo' });
  const u1 = nb.createNode({ conversationId: conv.id, kind: 'user', status: 'completed', text: 'Update full-access adapter flags', setHead: true });
  const a1 = nb.createNode({
    conversationId: conv.id,
    parentId: u1.id,
    kind: 'assistant',
    status: 'completed',
    agentId: 'pi',
    modelId: 'anthropic/claude-opus-4-6',
    modelLabel: 'Opus 4.6',
    text: 'Updated `buildFlags` and verified tests.',
    blocks: buildSampleBlocks(workDir),
    setHead: true,
  });
  const trace = extractTurnTrace(nb, conv, a1);
  const pass2 = validateAndRepairPass2(trace, buildMockPass2Output(), []);
  nb.upsertStepNarration({
    nodeId: a1.id,
    conversationId: conv.id,
    pass: 'pass2',
    stepCount: trace.steps.length,
    fingerprint: trace.fingerprint,
    status: 'ready',
    model: 'anthropic/claude-opus-4-6',
    pass1: null,
    pass2,
    stats: { pass2Ms: 310 },
  });
  nb.close();

  const port = await freePort();
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOME: tmpHome,
      XDG_DATA_HOME: xdgData,
      XDG_CONFIG_HOME: xdgConfig,
      XDG_CACHE_HOME: xdgCache,
      PORT: String(port),
      CHATTERING_HOST: '127.0.0.1',
      CHATTERING_TLS_PORT: '0',
      CHATTERING_PREVIEW_PORT: '0',
      CHATTERING_PREVIEW_TLS_PORT: '0',
      CHATTERING_LAN: '0',
      CHATTERING_NO_SYNC: '1',
      CHATTERING_NO_WATCH: '1',
      CHATTERING_NO_FILE_HISTORY: '1',
      CHATTERING_NO_LEDGER: '1',
      CHATTERING_DISABLE_DELEGATION_CALLBACKS: '1',
      CHATTERING_V2_DB: v2DbPath,
      CHATTERING_TOKEN: 'emb-srib-tok',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  let serverErr = '';
  child.stderr.on('data', d => { serverErr += d.toString(); });
  t.after(() => {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
    try { child.stdout && child.stdout.destroy(); } catch {}
    try { child.stderr && child.stderr.destroy(); } catch {}
  });

  const t0 = Date.now();
  while (Date.now() - t0 < 20000) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`);
      if (r.ok) break;
    } catch {}
    await new Promise(r => setTimeout(r, 100));
  }

  // Verify static asset route is registered in server.js
  const assetRes = await fetch(`http://127.0.0.1:${port}/v2/ui/step-ribbon.js`, {
    headers: { Authorization: 'Bearer emb-srib-tok' },
  });
  assert.equal(assetRes.status, 200, '/v2/ui/step-ribbon.js served by server.js');
  assert.ok((assetRes.headers.get('content-type') || '').includes('javascript'));

  const { evalJs, waitFor, pageErrors } = await launchCdpPage(t, `http://127.0.0.1:${port}/?token=emb-srib-tok`);
  await waitFor(`typeof window.open === 'function' && typeof showSettings === 'function' && document.querySelector('#view')`, 'embedded app.html ready', 15000);

  // Open seeded conversation -> starts in Step Ribbon by default with cached SQLite Pass 2 narration!
  await evalJs(`window.open(${JSON.stringify('v2:' + conv.id)})`);
  await waitFor(`document.querySelector('[data-node-id="${a1.id}"] .v2-srib-host .v2-srib-health')`, 'embedded Step Ribbon default with cached Pass 2', 15000);

  const embRibbon = await evalJs(`(() => {
    const host = document.querySelector('[data-node-id="${a1.id}"] .v2-srib-host');
    const health = host.querySelector('.v2-srib-health')?.textContent.trim();
    const s2Kind = host.querySelectorAll('.v2-srib-hit')[1]?.dataset.kind;
    return { health, s2Kind, tickCount: host.querySelectorAll('.v2-srib-hit').length };
  })()`);
  assert.equal(embRibbon.health, 'bumpy');
  assert.equal(embRibbon.s2Kind, 'run');
  assert.equal(embRibbon.tickCount, 6);

  // Open Settings -> Appearance and switch to Classic, then back to Step Ribbon
  await evalJs(`showSettings('appearance')`);
  await waitFor(`document.querySelector('input[name="setStepDisplay"][value="classic"]')`, 'Settings Appearance step display picker', 10000);
  await evalJs(`(() => {
    const inp = document.querySelector('input[name="setStepDisplay"][value="classic"]');
    inp.click();
  })()`);
  assert.equal(await evalJs(`localStorage.getItem('ch2_step_display')`), 'classic', 'Settings -> Appearance saves ch2_step_display=classic');
  await evalJs(`window.open(${JSON.stringify('v2:' + conv.id)})`);
  await waitFor(`document.querySelector('[data-node-id="${a1.id}"] details.v2-steps')`, 'embedded classic steps after flip', 15000);

  await evalJs(`showSettings('appearance')`);
  await waitFor(`document.querySelector('input[name="setStepDisplay"][value="ribbon"]')`, 'Settings Appearance ribbon option', 10000);
  await evalJs(`(() => {
    const inp = document.querySelector('input[name="setStepDisplay"][value="ribbon"]');
    inp.click();
  })()`);
  assert.equal(await evalJs(`localStorage.getItem('ch2_step_display')`), 'ribbon', 'Settings -> Appearance saves ch2_step_display=ribbon');

  // Open Settings -> Model -> verify Step Ribbon defaults on, toggle off then back on -> verify PUT /api/settings persists!
  await evalJs(`showSettings('model')`);
  await waitFor(`document.querySelector('#setStepRibbon')`, 'Settings Model Step Ribbon checkbox', 10000);
  assert.equal(await evalJs(`document.querySelector('#setStepRibbon').checked`), true, '#setStepRibbon starts checked by default');
  await evalJs(`(() => {
    const cb = document.querySelector('#setStepRibbon');
    cb.checked = false;
    cb.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  let persistedOff = null;
  const t0Off = Date.now();
  while (Date.now() - t0Off < 6000) {
    const sr = await fetch(`http://127.0.0.1:${port}/api/settings`, {
      headers: { Authorization: 'Bearer emb-srib-tok' },
    });
    const sj = await sr.json();
    if (sj.settings && sj.settings.stepRibbon && sj.settings.stepRibbon.on === false) {
      persistedOff = sj.settings.stepRibbon;
      break;
    }
    await new Promise(r => setTimeout(r, 80));
  }
  assert.ok(persistedOff && persistedOff.on === false, 'PUT /api/settings persisted stepRibbon.on = false');

  await evalJs(`(() => {
    const cb = document.querySelector('#setStepRibbon');
    cb.checked = true;
    cb.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);

  // Wait for PUT /api/settings to persist on disk
  let persisted = null;
  const t1 = Date.now();
  while (Date.now() - t1 < 6000) {
    const sr = await fetch(`http://127.0.0.1:${port}/api/settings`, {
      headers: { Authorization: 'Bearer emb-srib-tok' },
    });
    const sj = await sr.json();
    if (sj.settings && sj.settings.stepRibbon && sj.settings.stepRibbon.on === true) {
      persisted = sj.settings.stepRibbon;
      break;
    }
    await new Promise(r => setTimeout(r, 80));
  }
  assert.ok(persisted && persisted.on === true, 'PUT /api/settings persisted stepRibbon.on = true');

  assert.deepEqual(pageErrors, [], `Unexpected embedded page errors: ${pageErrors.join('; ')} | stderr=${serverErr}`);
});

// ---------------------------------------------------------------------------
// 7. Embedded Chromium E2E: global scroll (no internal scrollbox), sticky dock
//    + live playhead, immediate command & short result on open, long-output
//    disclosure, clickable row & output file paths, and real PNG thumbnails
//    opening the media lightbox
// ---------------------------------------------------------------------------
test('Embedded Chromium E2E: Step Ribbon global scroll, immediate command/results, clickable paths, and PNG lightbox previews', { skip: skipBrowser, timeout: 90000 }, async t => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-srib-rich-'));
  t.after(() => fs.rmSync(tmpHome, { recursive: true, force: true }));

  const xdgConfig = path.join(tmpHome, '.config');
  const xdgData = path.join(tmpHome, '.local', 'share');
  const xdgCache = path.join(tmpHome, '.cache');
  const workDir = path.join(tmpHome, 'demo-repo');
  const v2DbPath = path.join(xdgData, 'chattering', 'v2-notebook.db');
  await fsp.mkdir(xdgConfig, { recursive: true });
  await fsp.mkdir(path.join(xdgData, 'chattering'), { recursive: true });
  await fsp.mkdir(xdgCache, { recursive: true });
  await fsp.mkdir(path.join(workDir, 'src'), { recursive: true });

  const sampleJs = path.join(workDir, 'src', 'app.js');
  await fsp.writeFile(sampleJs, 'export function greet() {\n  return "hi";\n}\n');
  // Valid 1x1 red PNG
  const pngBuf = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const shotPng = path.join(workDir, 'shot.png');
  await fsp.writeFile(shotPng, pngBuf);
  // Valid 1s 16 kHz mono 16-bit PCM WAV
  const wavSamples = 16000;
  const wavBuf = Buffer.alloc(44 + wavSamples * 2);
  wavBuf.write('RIFF', 0); wavBuf.writeUInt32LE(36 + wavSamples * 2, 4); wavBuf.write('WAVE', 8);
  wavBuf.write('fmt ', 12); wavBuf.writeUInt32LE(16, 16); wavBuf.writeUInt16LE(1, 20); wavBuf.writeUInt16LE(1, 22);
  wavBuf.writeUInt32LE(16000, 24); wavBuf.writeUInt32LE(32000, 28); wavBuf.writeUInt16LE(2, 32); wavBuf.writeUInt16LE(16, 34);
  wavBuf.write('data', 36); wavBuf.writeUInt32LE(wavSamples * 2, 40);
  for (let i = 0; i < wavSamples; i++) wavBuf.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 440 * i / 16000) * 10000), 44 + i * 2);
  const voiceWav = path.join(workDir, 'voice.wav');
  await fsp.writeFile(voiceWav, wavBuf);

  const longOut = Array.from({ length: 42 }, (_, i) => `match ${i + 1}: src/app.js:${i + 1}`).join('\n');
  const blocks = [
    {
      kind: 'tool',
      callId: 'tc_short_cmd',
      name: 'run_command',
      args: { CommandLine: 'export PATH=/usr/bin:$PATH\nadb shell ls src/app.js' },
      output: '\x1b[32mok\x1b[0m found src/app.js:2 and saved ' + shotPng + '\nAlso saw /tmp/nonexistent-deleted-999.png and /tmp/nonexistent-deleted-999.wav\n',
      done: true,
    },
    {
      kind: 'tool',
      callId: 'tc_long_cmd',
      name: 'run_command',
      args: { CommandLine: 'rg greet src/' },
      output: longOut,
      done: true,
    },
    {
      kind: 'tool',
      callId: 'tc_read_png',
      name: 'read_file',
      args: { Path: shotPng },
      output: 'Image read (1x1 PNG)',
      done: true,
    },
    {
      kind: 'tool',
      callId: 'tc_read_js',
      name: 'read_file',
      args: { Path: sampleJs, StartLine: 1, EndLine: 3 },
      output: '1: export function greet() {\n2:   return "hi";\n3: }\n',
      done: true,
    },
    {
      kind: 'tool',
      callId: 'tc_read_wav',
      name: 'read_file',
      args: { Path: voiceWav },
      output: 'Audio read (1.0s WAV)',
      done: true,
    },
  ];
  // Pad to 24 steps so the unfolded ribbon overflows the 900px viewport and exercises global scroll + sticky dock.
  for (let i = 6; i <= 24; i++) {
    blocks.push({
      kind: 'tool',
      callId: `tc_pad_${i}`,
      name: 'run_command',
      args: { CommandLine: `echo step ${i}` },
      output: `step ${i} ok`,
      done: true,
    });
  }
  blocks.push({ kind: 'text', text: 'All 24 steps finished cleanly.' });

  const nb = new MasterNotebook(v2DbPath);
  const conv = nb.createConversation({ title: 'Rich Step Ribbon E2E', cwd: workDir, projectId: 'demo-repo' });
  const u1 = nb.createNode({ conversationId: conv.id, kind: 'user', status: 'completed', text: 'Inspect app and screenshot', setHead: true });
  const a1 = nb.createNode({
    conversationId: conv.id,
    parentId: u1.id,
    kind: 'assistant',
    status: 'completed',
    agentId: 'pi',
    modelId: 'anthropic/claude-opus-4-6',
    modelLabel: 'Opus 4.6',
    text: 'All 24 steps finished cleanly.',
    blocks,
    setHead: true,
  });
  nb.close();

  const port = await freePort();
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: {
      ...process.env,
      HOME: tmpHome,
      XDG_DATA_HOME: xdgData,
      XDG_CONFIG_HOME: xdgConfig,
      XDG_CACHE_HOME: xdgCache,
      PORT: String(port),
      CHATTERING_HOST: '127.0.0.1',
      CHATTERING_TLS_PORT: '0',
      CHATTERING_PREVIEW_PORT: '0',
      CHATTERING_PREVIEW_TLS_PORT: '0',
      CHATTERING_LAN: '0',
      CHATTERING_NO_SYNC: '1',
      CHATTERING_NO_WATCH: '1',
      CHATTERING_NO_FILE_HISTORY: '1',
      CHATTERING_NO_LEDGER: '1',
      CHATTERING_DISABLE_DELEGATION_CALLBACKS: '1',
      CHATTERING_V2_DB: v2DbPath,
      CHATTERING_TOKEN: 'emb-rich-tok',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: true,
  });
  let serverErr = '';
  child.stderr.on('data', d => { serverErr += d.toString(); });
  t.after(() => {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} }
    try { child.stdout && child.stdout.destroy(); } catch {}
    try { child.stderr && child.stderr.destroy(); } catch {}
  });

  const t0 = Date.now();
  while (Date.now() - t0 < 20000) {
    try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) break; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }

  const { evalJs, waitFor, pageErrors } = await launchCdpPage(t, `http://127.0.0.1:${port}/?token=emb-rich-tok`);
  await waitFor(`typeof showSettings === 'function' && window.StepChanges && document.querySelector('#view')`, 'embedded app ready', 15000);
  await evalJs(`localStorage.setItem('ch2_step_display', 'ribbon')`);
  await evalJs(`open(${JSON.stringify('v2:' + conv.id)})`);
  await waitFor(`document.querySelector('[data-node-id="${a1.id}"] .v2-srib-host .v2-srib-toggle')`, 'Step Ribbon mounted', 15000);

  // 1) Unfold 24-step ribbon: NO internal scrollbox, dock is sticky, right-column labels fixed
  const layout = await evalJs(`(() => {
    const host = document.querySelector('[data-node-id="${a1.id}"] .v2-srib-host');
    host.querySelector('[data-srib-action="toggle-tree"]').click();
    const block = host.querySelector('.v2-srib-block');
    const dock = host.querySelector('.v2-srib-dock');
    const body = host.querySelector('.v2-srib-scroll');
    const csBlock = getComputedStyle(block);
    const csDock = getComputedStyle(dock);
    const csBody = getComputedStyle(body);
    const s1Right = host.querySelector('.v2-srib-row[data-srib-row="S1"] .v2-srib-right')?.textContent.trim();
    const s3FileBtn = host.querySelector('.v2-srib-row[data-srib-row="S3"] .v2-srib-file-btn');
    const s4FileBtn = host.querySelector('.v2-srib-row[data-srib-row="S4"] .v2-srib-file-btn');
    return {
      blockOverflow: csBlock.overflow,
      dockPos: csDock.position,
      bodyOverflowY: csBody.overflowY,
      bodyMaxHeight: csBody.maxHeight,
      bodyNoInternalScroll: body.scrollHeight <= body.clientHeight + 2,
      s1Right,
      s3IsImgBtn: Boolean(s3FileBtn && s3FileBtn.classList.contains('is-img') && s3FileBtn.dataset.transcriptPath.endsWith('shot.png')),
      s4HasPathBtn: Boolean(s4FileBtn && s4FileBtn.dataset.transcriptPath.endsWith('src/app.js')),
    };
  })()`);

  assert.notEqual(layout.blockOverflow, 'hidden', 'widget wrapper must not clip sticky dock');
  assert.equal(layout.dockPos, 'sticky', 'ribbon dock sticks inside global scroll');
  assert.equal(layout.bodyOverflowY, 'visible', 'no internal vertical overflow');
  assert.equal(layout.bodyMaxHeight, 'none', 'no internal max-height cap');
  assert.equal(layout.bodyNoInternalScroll, true, 'body renders at full natural height');
  assert.equal(layout.s1Right, 'adb shell', 'multiline export+adb command shows adb shell, not export');
  assert.equal(layout.s3IsImgBtn, true, 'PNG step row has clickable image file button');
  assert.equal(layout.s4HasPathBtn, true, 'read_file row has clickable file path button');

  // 2) Open S1 (short shell cmd): command + cleaned linkified output + real PNG thumbnail immediately visible!
  await evalJs(`document.querySelector('[data-node-id="${a1.id}"] .v2-srib-row[data-srib-row="S1"] .v2-srib-row-hdr').click()`);
  await waitFor(`(() => {
    const img = document.querySelector('[data-node-id="${a1.id}"] .v2-srib-row[data-srib-row="S1"] .v2-srib-img-card[data-transcript-path$="shot.png"] img');
    return Boolean(img && img.complete && img.naturalWidth > 0);
  })()`, 'S1 real PNG thumbnail loaded', 10000);

  // Also wait briefly for the nonexistent PNG & WAV cards to trigger error fallback cleanly
  await waitFor(`Boolean(document.querySelector('[data-node-id="${a1.id}"] .v2-srib-row[data-srib-row="S1"] .v2-srib-img-card[data-transcript-path*="nonexistent"].is-missing'))`, 'missing PNG card hidden gracefully', 8000);
  await waitFor(`Boolean(document.querySelector('[data-node-id="${a1.id}"] .v2-srib-row[data-srib-row="S1"] .v2-srib-audio-card[data-srib-audio-path*="nonexistent"].is-missing'))`, 'missing WAV card hidden gracefully', 8000);

  const s1Details = await evalJs(`(() => {
    const row = document.querySelector('[data-node-id="${a1.id}"] .v2-srib-row[data-srib-row="S1"]');
    const cmdText = row.querySelector('.v2-srib-cmd-pre')?.textContent || '';
    const outText = row.querySelector('.v2-srib-out-box .v2-srib-pre')?.textContent || '';
    const cmdLinks = [...row.querySelectorAll('.v2-srib-cmd-pre [data-transcript-path]')].map(b => b.dataset.transcriptPath);
    const outLinks = [...row.querySelectorAll('.v2-srib-out-box [data-transcript-path]')].map(b => b.dataset.transcriptPath);
    const hasAnsi = /\\x1b/.test(outText);
    return { cmdText, outText, cmdLinks, outLinks, hasAnsi };
  })()`);
  assert.ok(s1Details.cmdText.includes('adb shell ls src/app.js'), 'command shown immediately on open');
  assert.ok(s1Details.outText.includes('ok found src/app.js:2'), 'short output shown immediately on open');
  assert.equal(s1Details.hasAnsi, false, 'ANSI escape codes stripped from output');
  assert.ok(s1Details.cmdLinks.some(p => p.endsWith('src/app.js')), 'file path linkified inside command');
  assert.ok(s1Details.outLinks.some(p => p.endsWith('src/app.js')), 'file path linkified inside output');
  assert.ok(s1Details.outLinks.some(p => p.endsWith('shot.png')), 'PNG path linkified inside output');

  // Clicking the PNG thumbnail opens Chattering's media lightbox!
  await evalJs(`document.querySelector('[data-node-id="${a1.id}"] .v2-srib-row[data-srib-row="S1"] .v2-srib-img-card[data-transcript-path$="shot.png"]').click()`);
  await waitFor(`Boolean(document.querySelector('.media-lightbox img'))`, 'media lightbox opened from PNG thumbnail', 8000);
  await evalJs(`document.querySelector('.media-lightbox [data-media-act="close"]')?.click()`);

  // 2b) S5 (read_file voice.wav): audio icon in row, inline playable <audio>, click audio stays open,
  //     and clicking the WAV filename opens Beside's full waveform audio player!
  const s5RowCheck = await evalJs(`(() => {
    const row = document.querySelector('[data-node-id="${a1.id}"] .v2-srib-row[data-srib-row="S5"]');
    const btn = row && row.querySelector('.v2-srib-file-btn');
    row.querySelector('.v2-srib-row-hdr').click();
    return {
      isAudioBtn: Boolean(btn && btn.classList.contains('is-audio') && btn.dataset.transcriptPath.endsWith('voice.wav')),
    };
  })()`);
  assert.equal(s5RowCheck.isAudioBtn, true, 'WAV step row has clickable audio file button');
  await waitFor(`(() => {
    const au = document.querySelector('[data-node-id="${a1.id}"] .v2-srib-row[data-srib-row="S5"] audio.v2-srib-audio-el');
    return Boolean(au && au.readyState >= 1 && au.duration >= 0.9);
  })()`, 'S5 inline WAV audio loaded metadata', 10000);
  const s5Meta = await evalJs(`(() => {
    const row = document.querySelector('[data-node-id="${a1.id}"] .v2-srib-row[data-srib-row="S5"]');
    const au = row.querySelector('audio.v2-srib-audio-el');
    au.click();
    au.currentTime = 0.4;
    window.__s5AudioRef = au;
    return {
      stillOpen: row.classList.contains('is-open'),
      durText: row.querySelector('[data-srib-audio-meta]')?.textContent.trim() || '',
    };
  })()`);
  assert.equal(s5Meta.stillOpen, true, 'clicking inline audio controls does not collapse the step row');
  assert.match(s5Meta.durText, /^0:01/, 'inline audio card shows clip duration');
  // Toggling thinking triggers a full paintWidget repaint — the exact same <audio> DOM node must be preserved!
  const s5Preserved = await evalJs(`(() => {
    const host = document.querySelector('[data-node-id="${a1.id}"] .v2-srib-host');
    host.querySelector('[data-srib-action="toggle-think"]').click();
    const afterAu = host.querySelector('.v2-srib-row[data-srib-row="S5"] audio.v2-srib-audio-el');
    const sameNode = afterAu === window.__s5AudioRef;
    const keptTime = afterAu ? afterAu.currentTime : 0;
    host.querySelector('[data-srib-action="toggle-think"]').click();
    return { sameNode, keptTime };
  })()`);
  assert.equal(s5Preserved.sameNode, true, 'Step Ribbon repaint preserves live inline <audio> DOM element');
  assert.ok(s5Preserved.keptTime >= 0.35, 'preserved inline <audio> retains playback position across repaints');
  // Clicking the WAV link opens it in Beside's full waveform audio player (not text editor!)
  await evalJs(`document.querySelector('[data-node-id="${a1.id}"] .v2-srib-row[data-srib-row="S5"] .v2-srib-audio-open[data-transcript-path$="voice.wav"]').click()`);
  await waitFor(`Boolean(window.Artifacts && Artifacts.state()?.kind === 'file' && document.querySelector('#artifactPane .bs-reader .lf-audio-card audio')?.readyState >= 1)`, 'WAV opened Beside in audio reader', 10000);
  await waitFor(`Boolean(document.querySelector('#artifactPane .bs-reader .lf-audio-wave-wrap') && !document.querySelector('#artifactPane .bs-reader .lf-audio-wave-wrap').hidden)`, 'Beside WAV waveform rendered', 10000);
  await evalJs(`if (window.Beside) Beside.close()`);

  // 3) Open S2 (long 42-line output): command shown immediately, long output collapsed behind toggle, expands without hiding command
  const s2Check = await evalJs(`(() => {
    const row = document.querySelector('[data-node-id="${a1.id}"] .v2-srib-row[data-srib-row="S2"]');
    row.querySelector('.v2-srib-row-hdr').click();
    const rowOpen = document.querySelector('[data-node-id="${a1.id}"] .v2-srib-row[data-srib-row="S2"]');
    const hasCmdBefore = Boolean(rowOpen.querySelector('.v2-srib-cmd-pre'));
    const toggleBtn = rowOpen.querySelector('.v2-srib-out-toggle');
    const toggleText = toggleBtn?.textContent.replace(/\\s+/g, ' ').trim() || '';
    const hasOutBoxBefore = Boolean(rowOpen.querySelector('.v2-srib-out-box'));
    toggleBtn.click();
    const rowAfter = document.querySelector('[data-node-id="${a1.id}"] .v2-srib-row[data-srib-row="S2"]');
    const hasCmdAfter = Boolean(rowAfter.querySelector('.v2-srib-cmd-pre'));
    const hasOutBoxAfter = Boolean(rowAfter.querySelector('.v2-srib-out-box .v2-srib-pre'));
    const hasShowAllBtn = Boolean(rowAfter.querySelector('[data-srib-show-full="S2"]'));
    return { hasCmdBefore, toggleText, hasOutBoxBefore, hasCmdAfter, hasOutBoxAfter, hasShowAllBtn };
  })()`);
  assert.equal(s2Check.hasCmdBefore, true);
  assert.equal(s2Check.hasOutBoxBefore, false, '42-line output starts collapsed');
  assert.ok(s2Check.toggleText.includes('42 lines'), `long output disclosure shows line count (${s2Check.toggleText})`);
  assert.equal(s2Check.hasCmdAfter, true, 'expanding output keeps command visible');
  assert.equal(s2Check.hasOutBoxAfter, true, 'expanding output reveals result inline');
  assert.equal(s2Check.hasShowAllBtn, true, 'very long output offers inline show-all without nested scrollbox');

  // 4) Clicking S4 row-right filename button opens file without toggling S4 row open!
  const s4RowBtnClick = await evalJs(`(() => {
    const row = document.querySelector('[data-node-id="${a1.id}"] .v2-srib-row[data-srib-row="S4"]');
    const wasOpen = row.classList.contains('is-open');
    row.querySelector('.v2-srib-file-btn').click();
    const isOpenAfter = document.querySelector('[data-node-id="${a1.id}"] .v2-srib-row[data-srib-row="S4"]').classList.contains('is-open');
    return { wasOpen, isOpenAfter };
  })()`);
  assert.equal(s4RowBtnClick.wasOpen, false);
  assert.equal(s4RowBtnClick.isOpenAfter, false, 'clicking filename button does not toggle the step row');

  // 5) Global scroll down halfway through 24 steps -> sticky dock pins & playhead advances!
  const scrollPlayhead = await evalJs(`(async () => {
    const sc = document.querySelector('.v2-chat-root .timeline-scroll');
    const host = document.querySelector('[data-node-id="${a1.id}"] .v2-srib-host');
    const row14 = host.querySelector('.v2-srib-row[data-srib-row="S14"]');
    sc.scrollTop += Math.max(0, row14.getBoundingClientRect().top - sc.getBoundingClientRect().top - 90);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const dock = host.querySelector('.v2-srib-dock');
    const inView = host.querySelector('.v2-srib-hit.is-inview')?.dataset.sribStep || '';
    const isStuck = dock.classList.contains('is-stuck');
    // Close from stuck dock -> collapsed ribbon stays right in view!
    dock.querySelector('[data-srib-action="toggle-tree"]').click();
    const afterRect = host.querySelector('.v2-srib-dock').getBoundingClientRect();
    const scRect = sc.getBoundingClientRect();
    const inViewportAfterClose = afterRect.top >= scRect.top - 10 && afterRect.top <= scRect.bottom;
    return { inView, isStuck, inViewportAfterClose };
  })()`);
  assert.equal(scrollPlayhead.isStuck, true, 'dock sticks while scrolling through tall ribbon');
  assert.ok(scrollPlayhead.inView && scrollPlayhead.inView !== 'S1', `playhead advanced on global scroll (got ${scrollPlayhead.inView})`);
  assert.equal(scrollPlayhead.inViewportAfterClose, true, 'collapsing from stuck dock keeps ribbon anchored in viewport');

  assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')} | stderr=${serverErr}`);
});

// ---------------------------------------------------------------------------
// 8. Summarization-stage tracking (raw vs Pass 1 draft vs Pass 2 final)
// ---------------------------------------------------------------------------
test('validateAndRepairPass1/Pass2 track summarized state accurately and retry omitted steps on next wave', async t => {
  const nb = new MasterNotebook(':memory:');
  t.after(() => nb.close());

  const conv = nb.createConversation({ title: 'Summarized tracking', cwd: '/tmp/repo' });
  const u1 = nb.createNode({ conversationId: conv.id, kind: 'user', status: 'completed', text: 'Inspect and fix', setHead: true });
  const a1 = nb.createNode({
    conversationId: conv.id,
    parentId: u1.id,
    kind: 'assistant',
    status: 'running',
    text: '',
    blocks: buildSampleBlocks('/tmp/repo'),
    setHead: true,
  });
  const trace = extractTurnTrace(nb, conv, a1);

  // Wave 1 returns S1 and S2, but omits S3 -> S3 must be marked summarized: false
  const p1Wave1 = validateAndRepairPass1(trace.steps.slice(0, 3), [], {
    currentActivity: 'Checking adapter flags',
    steps: [
      { id: 'S1', category: 'read', headline: 'Opened adapter flag builder', why: 'Checked existing flags.' },
      { id: 'S2', category: 'run', headline: 'Searched for old skip flags', why: 'Looked for legacy uses.' },
    ],
  });
  assert.equal(p1Wave1.steps[0].summarized, true);
  assert.equal(p1Wave1.steps[1].summarized, true);
  assert.equal(p1Wave1.steps[2].summarized, false, 'omitted Pass 1 step stays unsummarized');

  // Pass 2 covers S1 and S4, falls back to Pass 1 for S2, and leaves S3/S5/S6 raw
  const partialP2 = validateAndRepairPass2(trace, {
    turnStory: 'Partial rewrite.',
    aiReview: { health: 'smooth', verdict: 'Ok', lessons: [] },
    steps: [
      { id: 'S1', category: 'read', status: 'ok', headline: 'Final S1 note', why: 'Final S1 explanation.' },
      { id: 'S4', category: 'edit', status: 'ok', headline: 'Final S4 edit', why: 'Final S4 explanation.' },
    ],
  }, p1Wave1.steps);
  assert.equal(partialP2.steps[0].summarized, 'pass2');
  assert.equal(partialP2.steps[1].summarized, 'pass1', 'Pass 1 fallback stays marked as pass1');
  assert.equal(partialP2.steps[2].summarized, false, 'step missed by both passes stays unsummarized');
  assert.equal(partialP2.steps[3].summarized, 'pass2');
  assert.equal(partialP2.steps[4].summarized, false);

  // Manager wave 2 must automatically include S3 (omitted in wave 1) in new_steps!
  let waveCalls = 0;
  let wave2NewSteps = '';
  const mgr = createStepRibbonManager({
    notebook: nb,
    getConfig: () => ({ on: false, model: null, modelLabel: 'mock/p1', thinking: 'low', health: null }),
    runAiProgram: async (_id, progId, inputs) => {
      waveCalls++;
      assert.equal(progId, 'step_ribbon_live');
      if (waveCalls === 1) {
        return {
          outputs: {
            currentActivity: 'Wave 1',
            steps: [
              { id: 'S1', category: 'read', headline: 'Opened adapter', why: 'Inspecting.' },
              { id: 'S2', category: 'run', headline: 'Searched flags', why: 'Scanning.' },
            ],
          },
        };
      }
      wave2NewSteps = String(inputs.new_steps || '');
      return {
        outputs: {
          currentActivity: 'Wave 2',
          steps: [
            { id: 'S3', category: 'run', headline: 'Ran adapter tests', why: 'Verified failure.' },
          ],
        },
      };
    },
  });
  t.after(() => mgr.close());

  // First wave on S1..S3 (keep node with 3 done blocks)
  nb.updateNode(a1.id, { blocks: buildSampleBlocks('/tmp/repo').slice(0, 4) }, { eventType: 'node_updated' });
  await mgr.generateForNode(null, conv.id, a1.id, { pass: 'pass1' });
  // Add a 4th done block so wave 2 triggers and picks up BOTH omitted S3 and new S4!
  nb.updateNode(a1.id, { blocks: buildSampleBlocks('/tmp/repo').slice(0, 6) }, { eventType: 'node_updated' });
  const r2 = await mgr.generateForNode(null, conv.id, a1.id, { pass: 'pass1' });
  assert.ok(wave2NewSteps.includes('### S3'), 'omitted S3 from wave 1 is retried in wave 2');
  assert.equal(r2.narration.pass1.steps.find(s => s.id === 'S3').summarized, true);
});

test('Real Chromium E2E: Step Ribbon distinguishes summarized (draft/final) vs unsummarized (raw) across themes and live updates', { skip: skipBrowser, timeout: 60000 }, async t => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-srib-stage-'));
  t.after(() => fs.rmSync(workDir, { recursive: true, force: true }));

  const nb = new MasterNotebook(':memory:');
  t.after(() => nb.close());

  const conv = nb.createConversation({ title: 'Summarization cue E2E', cwd: workDir, projectId: 'demo-stage' });
  const u1 = nb.createNode({ conversationId: conv.id, kind: 'user', status: 'completed', text: 'Update flags', setHead: true });
  const a1 = nb.createNode({
    conversationId: conv.id,
    parentId: u1.id,
    kind: 'assistant',
    status: 'running',
    agentId: 'pi',
    modelId: 'anthropic/claude-opus-4-6',
    modelLabel: 'Opus 4.6',
    text: '',
    blocks: buildSampleBlocks(workDir).slice(0, 8),
    setHead: true,
  });

  // Pre-seed Pass 1 covering S1..S3 while Pass 1 wave is actively pending for S4..S6
  nb.upsertStepNarration({
    nodeId: a1.id,
    conversationId: conv.id,
    pass: 'pass1',
    stepCount: 3,
    fingerprint: 'fp_live_1',
    status: 'pending',
    model: 'mock/live',
    pass1: {
      currentActivity: 'Checking adapter test failure',
      steps: [
        { id: 'S1', callId: 'tc_read_1', category: 'read', headline: 'Opened the adapter flag builder', why: 'Checked existing full-access flags.', summarized: true },
        { id: 'S2', callId: 'tc_rg_2', category: 'run', headline: 'Searched v2 for legacy flags', why: 'Confirmed no other files use it.', summarized: true },
        { id: 'S3', callId: 'tc_test_fail_3', category: 'run', runFailed: true, headline: 'Ran adapter tests and saw the failure', why: 'Reproduced the assertion error.', summarized: true },
      ],
    },
    pass2: null,
  });

  const mockHands = {
    async call(op) {
      if (op === 'discover') {
        return [makeAdapterDescriptor({
          id: 'pi', name: 'Pi', maker: 'Earendil', available: true,
          models: [{ id: 'anthropic/claude-opus-4-6', label: 'Opus 4.6', efforts: ['low'] }],
          capabilities: { look: capabilitySupported(), ask: capabilitySupported(), full: capabilitySupported() },
        })];
      }
      if (op === 'projectsList') return [{ id: 'demo-stage', name: 'demo-stage', path: workDir, isGit: false, hasMemory: false, mtimeMs: Date.now() }];
      if (op === 'filesList') return [];
      if (op === 'gitDiff') return { isGit: false, branch: '', files: [], diff: '' };
      return null;
    },
    async startRun() {},
  };
  const coordinator = new AgentCoordinator({ notebook: nb, hands: mockHands });
  const srv = createV2Server({
    notebook: nb,
    hands: mockHands,
    coordinator,
    runAiProgram: async () => new Promise(() => {}), // keep pending during initial inspection
    getStepRibbonConfig: () => ({ on: true, model: null, modelLabel: 'mock/live', thinking: 'low', health: null }),
  });
  await new Promise(r => srv.server.listen(0, '127.0.0.1', r));
  const addr = srv.server.address();
  t.after(() => srv.close());

  const { evalJs, waitFor, pageErrors } = await launchCdpPage(t, `http://127.0.0.1:${addr.port}/`);
  await waitFor(`window.__chatteringV2 && window.__chatteringV2.store && window.__chatteringV2.store.wsState === 'live'`, 'v2 bootstrap');
  await evalJs(`localStorage.setItem('ch2_step_display', 'ribbon')`);
  await evalJs(`window.__chatteringV2.store.openConversation(${JSON.stringify(conv.id)})`);
  await waitFor(`document.querySelector('[data-node-id="${a1.id}"] .v2-srib-host .v2-srib-nar-pill')`, 'collapsed narration pill');

  // 1) Collapsed ribbon shows 3 draft ticks, 3 raw ticks, compact `noting 3/6` pill, and 0px tick shift on open
  const collapsedCheck = await evalJs(`(() => {
    const host = document.querySelector('[data-node-id="${a1.id}"] .v2-srib-host');
    const ticks = [...host.querySelectorAll('.v2-srib-hit')];
    const stages = ticks.map(t => t.dataset.narration);
    const pillText = host.querySelector('.v2-srib-nar-pill')?.textContent.trim() || '';
    const tick0Before = ticks[0].getBoundingClientRect().left;
    host.querySelector('[data-srib-action="toggle-tree"]').click();
    const tick0After = host.querySelector('.v2-srib-hit').getBoundingClientRect().left;
    return { stages, pillText, tickShiftPx: Math.abs(tick0After - tick0Before) };
  })()`);
  assert.deepEqual(collapsedCheck.stages, ['draft', 'draft', 'draft', 'raw', 'raw', 'raw']);
  assert.equal(collapsedCheck.pillText, 'noting 3/6');
  assert.ok(collapsedCheck.tickShiftPx <= 0.5, `0px tick shift on open (got ${collapsedCheck.tickShiftPx}px)`);

  // 2) Open ribbon shows `writing live notes · 3/6`, distinct visual styling for raw vs draft across Light / Dark / E-ink
  const openVisuals = await evalJs(`(() => {
    const host = document.querySelector('[data-node-id="${a1.id}"] .v2-srib-host');
    const dockStatus = host.querySelector('.v2-srib-dock-sub .v2-srib-status')?.textContent.trim() || '';
    const row1 = host.querySelector('.v2-srib-row[data-srib-row="S1"]');
    const row4 = host.querySelector('.v2-srib-row[data-srib-row="S4"]');
    const row1H = row1.getBoundingClientRect().height;
    const row4H = row4.getBoundingClientRect().height;

    const readStyles = () => {
      const r1Hdr = host.querySelector('.v2-srib-row[data-srib-row="S1"] .v2-srib-row-hdr');
      const r4Hdr = host.querySelector('.v2-srib-row[data-srib-row="S4"] .v2-srib-row-hdr');
      const r1Hl = r1Hdr.querySelector('.v2-srib-hl');
      const r4Hl = r4Hdr.querySelector('.v2-srib-hl');
      const t4Bar = host.querySelector('.v2-srib-hit[data-srib-step="S4"] .v2-srib-bar');
      return {
        r1Style: getComputedStyle(r1Hl).fontStyle,
        r4Style: getComputedStyle(r4Hl).fontStyle,
        r1Color: getComputedStyle(r1Hl).color,
        r4Color: getComputedStyle(r4Hl).color,
        r4Bg: getComputedStyle(r4Hdr).backgroundColor,
        t4Shadow: getComputedStyle(t4Bar).boxShadow,
        t4BorderStyle: getComputedStyle(t4Bar).borderTopStyle,
      };
    };

    const light = readStyles();
    document.documentElement.setAttribute('data-theme', 'rockfrog-dark');
    const dark = readStyles();
    document.documentElement.setAttribute('data-theme', 'eink');
    document.documentElement.setAttribute('data-theme-mode', 'binary');
    const eink = readStyles();
    document.documentElement.setAttribute('data-theme', 'light');
    document.documentElement.removeAttribute('data-theme-mode');

    // Expand S1 (draft) and S4 (raw) to confirm subtle inline stage notes
    host.querySelector('.v2-srib-row[data-srib-row="S1"] .v2-srib-row-hdr').click();
    host.querySelector('.v2-srib-row[data-srib-row="S4"] .v2-srib-row-hdr').click();
    const s1StageNote = host.querySelector('.v2-srib-row[data-srib-row="S1"] .v2-srib-why-stage')?.textContent.trim() || '';
    const s4RawNote = host.querySelector('.v2-srib-row[data-srib-row="S4"] .v2-srib-why.is-raw-note')?.textContent.trim() || '';

    return {
      dockStatus,
      rowStages: [...host.querySelectorAll('.v2-srib-row')].map(r => r.dataset.narration),
      heightDiffPx: Math.abs(row4H - row1H),
      light,
      dark,
      eink,
      s1StageNote,
      s4RawNote,
    };
  })()`);

  assert.equal(openVisuals.dockStatus, 'writing live notes · 3/6');
  assert.deepEqual(openVisuals.rowStages, ['draft', 'draft', 'draft', 'raw', 'raw', 'raw']);
  assert.ok(openVisuals.heightDiffPx <= 1, `raw and draft rows share identical height (diff ${openVisuals.heightDiffPx}px)`);
  assert.equal(openVisuals.light.r1Style, 'normal');
  assert.equal(openVisuals.light.r4Style, 'italic');
  assert.notEqual(openVisuals.light.r1Color, openVisuals.light.r4Color, 'light theme tints raw headline distinctly');
  assert.notEqual(openVisuals.light.r4Bg, 'rgba(0, 0, 0, 0)', 'light theme applies soft background wash to raw rows');
  assert.notEqual(openVisuals.light.t4Shadow, 'none', 'raw ribbon tick renders outlined box-shadow');
  assert.equal(openVisuals.dark.r4Style, 'italic');
  assert.notEqual(openVisuals.dark.r4Bg, 'rgba(0, 0, 0, 0)', 'rockfrog-dark applies soft background wash to raw rows');
  assert.equal(openVisuals.eink.r4Style, 'italic', 'binary e-ink preserves italic non-color cue');
  assert.equal(openVisuals.eink.t4BorderStyle, 'dotted', 'binary e-ink renders raw tick with dotted outline');
  assert.ok(openVisuals.s1StageNote.includes('live note'));
  assert.ok(openVisuals.s4RawNote.includes('plain-language note coming'));

  // 3) Broadcast Pass 1 ready (all 6 drafted while turn still running) -> dock shows `live notes · final rewrite on finish`
  const readyP1 = nb.upsertStepNarration({
    nodeId: a1.id,
    conversationId: conv.id,
    pass: 'pass1',
    stepCount: 6,
    fingerprint: 'fp_live_2',
    status: 'ready',
    model: 'mock/live',
    pass1: {
      currentActivity: 'Wrapping up tests',
      steps: buildMockPass2Output().steps.map(s => ({ ...s, summarized: true })),
    },
    pass2: null,
  });
  nb.emitTransient(conv.id, 'step_ribbon_updated', { nodeId: a1.id, narration: readyP1 });
  await waitFor(`(document.querySelector('[data-node-id="${a1.id}"] .v2-srib-dock-sub .v2-srib-status')?.textContent || '').includes('final rewrite on finish')`, 'all-draft live status');

  // 4) Complete turn + broadcast Pass 2 final -> all rows settle to `final` with `bumpy` checkup and zero raw rows
  nb.updateNode(a1.id, { status: 'completed', text: 'Done.' }, { eventType: 'node_status' });
  const trace = extractTurnTrace(nb, conv, nb.getNode(a1.id));
  const pass2 = validateAndRepairPass2(trace, buildMockPass2Output(), readyP1.pass1.steps);
  const readyP2 = nb.upsertStepNarration({
    nodeId: a1.id,
    conversationId: conv.id,
    pass: 'pass2',
    stepCount: 6,
    fingerprint: trace.fingerprint,
    status: 'ready',
    model: 'mock/story',
    pass1: readyP1.pass1,
    pass2,
  });
  nb.emitTransient(conv.id, 'step_ribbon_updated', { nodeId: a1.id, narration: readyP2 });
  await waitFor(`Boolean(document.querySelector('[data-node-id="${a1.id}"] .v2-srib-host .v2-srib-health'))`, 'Pass 2 health checkup after live update');

  const finalCheck = await evalJs(`(() => {
    const host = document.querySelector('[data-node-id="${a1.id}"] .v2-srib-host');
    return {
      rowStages: [...host.querySelectorAll('.v2-srib-row')].map(r => r.dataset.narration),
      tickStages: [...host.querySelectorAll('.v2-srib-hit')].map(t => t.dataset.narration),
      health: host.querySelector('.v2-srib-health')?.dataset.health || '',
      hasStageNote: Boolean(host.querySelector('.v2-srib-why-stage, .v2-srib-why.is-raw-note')),
    };
  })()`);
  assert.deepEqual(finalCheck.rowStages, ['final', 'final', 'final', 'final', 'final', 'final']);
  assert.deepEqual(finalCheck.tickStages, ['final', 'final', 'final', 'final', 'final', 'final']);
  assert.equal(finalCheck.health, 'bumpy');
  assert.equal(finalCheck.hasStageNote, false, 'settled Pass 2 clears live-note and raw-pending cues');

  assert.deepEqual(pageErrors, [], `Unexpected page errors: ${pageErrors.join('; ')}`);
});

// ---------------------------------------------------------------------------
// 9. Parallel Pass 1 chunking, non-clobbering out-of-order merges, step-1
//    background trigger across conversations, and two-stage parallel Pass 2
// ---------------------------------------------------------------------------
test('Parallel Step Ribbon engine: concurrent Pass 1 chunks, out-of-order merge, background multi-conv, and two-stage parallel Pass 2', async t => {
  const nb = new MasterNotebook(':memory:');
  t.after(() => nb.close());

  function makeNToolBlocks(n, prefix = 'tc') {
    const out = [];
    for (let i = 1; i <= n; i++) {
      out.push({
        kind: 'tool',
        callId: `${prefix}_${i}`,
        name: i % 3 === 0 ? 'read_file' : 'run_command',
        args: i % 3 === 0 ? { Path: `/tmp/repo/file_${i}.js` } : { CommandLine: `echo step_${i}` },
        output: `out_${i}`,
        isError: i === 5,
        done: true,
      });
    }
    return out;
  }

  // A) Burst of 12 steps -> 3 parallel 4-step Pass 1 chunks finishing out-of-order (chunk 3 -> chunk 1 -> chunk 2)
  const convA = nb.createConversation({ title: 'Parallel Pass 1', cwd: '/tmp/repo' });
  const uA = nb.createNode({ conversationId: convA.id, kind: 'user', status: 'completed', text: 'Run checks', setHead: true });
  const aA = nb.createNode({
    conversationId: convA.id,
    parentId: uA.id,
    kind: 'assistant',
    status: 'running',
    text: '',
    blocks: makeNToolBlocks(12, 'pa'),
    setHead: true,
  });

  let activeP1 = 0;
  let peakP1 = 0;
  const p1Events = [];
  const unsubEvents = nb.onEvent(e => {
    if (e.transient && e.type === 'step_ribbon_updated' && e.payload?.nodeId === aA.id) {
      p1Events.push({
        status: e.payload.narration.status,
        stepCount: e.payload.narration.stepCount,
        activity: e.payload.narration.pass1?.currentActivity || '',
      });
    }
  });
  t.after(unsubEvents);

  const mgrA = createStepRibbonManager({
    notebook: nb,
    pass1ChunkSize: 4,
    maxPass1Concurrency: 4,
    getConfig: () => ({ on: false, model: null, modelLabel: 'mock/fast', thinking: 'low', health: null }),
    runAiProgram: async (_id, progId, inputs) => {
      assert.equal(progId, 'step_ribbon_live');
      activeP1++;
      if (activeP1 > peakP1) peakP1 = activeP1;
      const ids = [...String(inputs.new_steps).matchAll(/^### (S\d+)/gm)].map(m => m[1]);
      // Deliberately finish S9..S12 first, S1..S4 second, S5..S8 last!
      const delay = ids[0] === 'S9' ? 20 : ids[0] === 'S1' ? 55 : 90;
      await new Promise(r => setTimeout(r, delay));
      activeP1--;
      return {
        outputs: {
          currentActivity: `Working around ${ids[ids.length - 1]}`,
          steps: ids.map(id => ({
            id,
            category: 'run',
            headline: `Live summary for ${id}`,
            why: `Explained ${id} cleanly.`,
          })),
        },
        model: 'mock/fast',
      };
    },
  });
  t.after(() => mgrA.close());

  const resA = await mgrA.generateForNode(null, convA.id, aA.id, { pass: 'pass1' });
  assert.equal(peakP1, 3, 'all 3 Pass 1 chunks ran concurrently in parallel');
  assert.equal(resA.narration.status, 'ready');
  assert.equal(resA.narration.stepCount, 12);
  assert.equal(resA.narration.pass1.steps.length, 12);
  assert.equal(resA.narration.pass1.steps.every(s => s.summarized === true), true);
  // Newer chunk's currentActivity (`S12`) must NOT be overwritten by slower earlier chunks (`S4`, `S8`)!
  assert.equal(resA.narration.pass1.currentActivity, 'Working around S12');
  // Progressive updates arrived as each chunk completed (4 -> 8 -> 12)
  const counts = p1Events.map(e => e.stepCount);
  assert.ok(counts.includes(4) && counts.includes(8) && counts.includes(12), `progressive chunk counts emitted (${counts.join(',')})`);

  // B) Overlapping live waves + multi-conversation background trigger on step 1 + Pass 2 aborting Pass 1
  const convB1 = nb.createConversation({ title: 'BG Conv 1', cwd: '/tmp/repo' });
  const uB1 = nb.createNode({ conversationId: convB1.id, kind: 'user', status: 'completed', text: 'Task 1', setHead: true });
  const aB1 = nb.createNode({ conversationId: convB1.id, parentId: uB1.id, kind: 'assistant', status: 'running', text: '', blocks: [], setHead: true });

  const convB2 = nb.createConversation({ title: 'BG Conv 2', cwd: '/tmp/repo' });
  const uB2 = nb.createNode({ conversationId: convB2.id, kind: 'user', status: 'completed', text: 'Task 2', setHead: true });
  const aB2 = nb.createNode({ conversationId: convB2.id, parentId: uB2.id, kind: 'assistant', status: 'running', text: '', blocks: [], setHead: true });

  let bgActive = 0;
  let bgPeak = 0;
  let sawBackgroundFlag = false;
  const seenStepClaims = new Map(); // convId -> Set of claimed step IDs
  const mgrB = createStepRibbonManager({
    notebook: nb,
    pass1ChunkSize: 2,
    pass1DebounceMs: 30,
    maxPass1Concurrency: 4,
    getConfig: () => ({ on: true, model: null, modelLabel: 'mock/bg', thinking: 'low', health: null }),
    runAiProgram: async (_id, progId, inputs, opts) => {
      if (opts.background === 'step-ribbon') sawBackgroundFlag = true;
      bgActive++;
      if (bgActive > bgPeak) bgPeak = bgActive;
      const ids = [...String(inputs.new_steps || '').matchAll(/^### (S\d+)/gm)].map(m => m[1]);
      const titleMatch = /Conversation title: (.+)/.exec(String(inputs.context || ''));
      const key = titleMatch ? titleMatch[1] : 'unknown';
      if (!seenStepClaims.has(key)) seenStepClaims.set(key, []);
      seenStepClaims.get(key).push(...ids);
      await new Promise(r => setTimeout(r, 70));
      bgActive--;
      return {
        outputs: {
          currentActivity: `BG ${ids[ids.length - 1] || ''}`,
          steps: ids.map(id => ({ id, category: 'run', headline: `BG note ${id}`, why: `BG why ${id}.` })),
        },
        model: 'mock/bg',
      };
    },
  });
  t.after(() => mgrB.close());

  // Just ONE finished tool in BOTH unopened conversations launches both in parallel after 30ms debounce!
  nb.updateNode(aB1.id, { blocks: makeNToolBlocks(1, 'b1') }, { eventType: 'node_updated' });
  nb.updateNode(aB2.id, { blocks: makeNToolBlocks(1, 'b2') }, { eventType: 'node_updated' });
  await new Promise(r => setTimeout(r, 55));
  // While S1 is STILL in flight on Conv 1, S2 & S3 finish -> claims ONLY S2 & S3 in parallel (no duplicate S1!)
  nb.updateNode(aB1.id, { blocks: makeNToolBlocks(3, 'b1') }, { eventType: 'node_updated' });

  const tWait = Date.now();
  while (Date.now() - tWait < 3000) {
    const r1 = nb.getStepNarration(aB1.id);
    const r2 = nb.getStepNarration(aB2.id);
    if (r1 && r1.status === 'ready' && r1.stepCount === 3 && r2 && r2.status === 'ready' && r2.stepCount === 1) break;
    await new Promise(r => setTimeout(r, 25));
  }
  const bgRec1 = nb.getStepNarration(aB1.id);
  const bgRec2 = nb.getStepNarration(aB2.id);
  assert.equal(bgRec1.stepCount, 3, 'all 3 overlapping steps in Conv 1 summarized');
  assert.equal(bgRec2.stepCount, 1, 'single step in Conv 2 summarized automatically in background');
  assert.ok(bgPeak >= 2, `background narrations ran concurrently (peak=${bgPeak})`);
  assert.equal(sawBackgroundFlag, true, 'automatic calls pass background=step-ribbon');
  assert.deepEqual(seenStepClaims.get('BG Conv 1').sort(), ['S1', 'S2', 'S3'], 'overlapping wave never duplicated S1');

  // C) Large turn (> pass2ParallelThreshold): Phase 2A arc + parallel Phase 2B chunks with shared glossary,
  //    cross-chunk recoveredBy link, transient chunk retry, and Pass 2 aborting in-flight Pass 1!
  const convC = nb.createConversation({ title: 'Parallel Pass 2', cwd: '/tmp/repo' });
  const uC = nb.createNode({ conversationId: convC.id, kind: 'user', status: 'completed', text: 'Big migration', setHead: true });
  const aC = nb.createNode({
    conversationId: convC.id,
    parentId: uC.id,
    kind: 'assistant',
    status: 'running',
    text: '',
    blocks: makeNToolBlocks(24, 'pc'),
    setHead: true,
  });

  let p1Aborted = false;
  let arcCalls = 0;
  let activeP2Chunks = 0;
  let peakP2Chunks = 0;
  let transientFailInjected = false;
  const chunkPromptChecks = [];

  const mgrC = createStepRibbonManager({
    notebook: nb,
    pass1ChunkSize: 12,
    pass2ParallelThreshold: 10,
    pass2ChunkSize: 8,
    maxPass2Concurrency: 4,
    getConfig: () => ({ on: false, model: null, modelLabel: 'mock/p2', thinking: 'low', health: null }),
    runAiProgram: async (_id, progId, inputs, opts) => {
      if (progId === 'step_ribbon_live') {
        await new Promise((resolve, reject) => {
          const timer = setTimeout(resolve, 4000);
          if (opts.signal) {
            opts.signal.addEventListener('abort', () => {
              clearTimeout(timer);
              p1Aborted = true;
              reject(Object.assign(new Error('aborted'), { code: 'ABORTED' }));
            }, { once: true });
          }
        });
        return { outputs: { currentActivity: 'stale', steps: [] } };
      }
      if (progId === 'step_ribbon_story_arc') {
        arcCalls++;
        assert.ok(String(inputs.trace_overview).includes('S24'), 'Phase 2A sees full turn overview');
        await new Promise(r => setTimeout(r, 20));
        return {
          outputs: {
            glossary: [{ sourceTerm: 'file_3.js', plainTerm: 'routing table', explanation: 'Maps requests.' }],
            turnStory: 'Migrated all 24 steps cleanly after recovering from an early misstep on step 5.',
            aiReview: {
              health: 'smooth',
              verdict: 'Steady execution with one self-corrected slip.',
              lessons: [{ kind: 'system', text: 'The routing table owns every path.' }],
            },
          },
          model: 'mock/p2',
        };
      }
      assert.equal(progId, 'step_ribbon_story_chunk');
      activeP2Chunks++;
      if (activeP2Chunks > peakP2Chunks) peakP2Chunks = activeP2Chunks;
      const ids = [...String(inputs.target_steps).matchAll(/^### (S\d+)/gm)].map(m => m[1]);
      chunkPromptChecks.push({
        ids,
        hasGlossary: String(inputs.turn_arc).includes('routing table'),
        hasAfterSteps: ids.includes('S1') ? String(inputs.surrounding_steps).includes('S20') : true,
      });
      await new Promise(r => setTimeout(r, 45));
      activeP2Chunks--;

      // Inject 1 transient error on the S9..S16 slice to verify automatic single retry!
      if (ids.includes('S9') && !transientFailInjected) {
        transientFailInjected = true;
        throw new Error('transient gateway hiccup');
      }

      return {
        outputs: {
          steps: ids.map(id => {
            if (id === 'S5') {
              return {
                id,
                category: 'run',
                status: 'ai-mistake',
                runOutcome: 'failed',
                headline: 'Hit a bad flag on step 5',
                why: 'Guessed a flag before checking the routing table.',
                aiMistake: {
                  label: 'Guessed flag',
                  whatTheAiDid: 'Used wrong flag on step 5.',
                  howToPrevent: 'Check help first.',
                  recoveredBy: 'S18', // Cross-chunk reference into slice 3!
                },
              };
            }
            return {
              id,
              category: 'run',
              status: 'ok',
              runOutcome: 'passed',
              headline: `Final story note for ${id}`,
              why: `Connected explanation for ${id} using the routing table.`,
            };
          }),
        },
        model: 'mock/p2',
      };
    },
  });
  t.after(() => mgrC.close());

  // Launch slow Pass 1 first, then immediately complete turn and launch parallel Pass 2
  const slowP1 = mgrC.generateForNode(null, convC.id, aC.id, { pass: 'pass1' }).catch(() => {});
  await new Promise(r => setTimeout(r, 20));
  nb.updateNode(aC.id, { status: 'completed', text: 'All 24 done.' }, { eventType: 'node_status' });
  const resC = await mgrC.generateForNode(null, convC.id, aC.id, { pass: 'pass2' });
  await slowP1;

  assert.equal(p1Aborted, true, 'starting Pass 2 aborted in-flight Pass 1 cleanly');
  assert.equal(arcCalls, 1, 'Phase 2A ran once for the whole turn');
  assert.equal(peakP2Chunks, 3, 'all 3 Phase 2B step chunks ran in parallel');
  assert.equal(transientFailInjected, true, 'transient chunk failure was exercised and recovered via auto-retry');
  assert.equal(chunkPromptChecks.every(c => c.hasGlossary && c.hasAfterSteps), true, 'every chunk received shared glossary and surrounding timeline');
  assert.equal(resC.narration.status, 'ready');
  assert.equal(resC.narration.pass, 'pass2');
  assert.equal(resC.narration.pass2.steps.length, 24);
  assert.equal(resC.narration.pass2.steps.every(s => s.summarized === 'pass2'), true, 'all 24 steps finalized by Pass 2');
  assert.equal(resC.narration.pass2.steps[4].status, 'ai-mistake');
  assert.equal(resC.narration.pass2.steps[4].aiMistake.recoveredBy, 'S18', 'cross-chunk recoveredBy link validated cleanly');
  assert.equal(resC.narration.stats.pass2Chunks, 3);
});
