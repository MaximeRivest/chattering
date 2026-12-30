'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const { CheckpointStore } = require('../../checkpoint-store.js');
const { ChangeReviews } = require('../../change-reviews.js');
const { createStepChanges } = require('../../step-changes.js');
const taskLocations = require('../../task-locations.js');
const StreamingTool = require('../../streaming-tool.js');
const { chatteringPiExtensionArgs, summarizeArgs } = require('../../v2/hands/adapters/base.js');
const { MasterNotebook } = require('../../v2/brain/notebook.js');
const { AgentCoordinator } = require('../../v2/brain/coordinator.js');
const { makeAdapterDescriptor, capabilitySupported } = require('../../v2/protocol/schema.js');

async function loadToolSemantics() {
  return import(pathToFileURL(path.join(__dirname, '../ui/tool-semantics.js')).href);
}

test('tool-semantics classifies tools, extracts paths, computes Myers diffs, and linkifies safely across all 5 harnesses', async () => {
  const ts = await loadToolSemantics();

  // Shell names across Pi, Claude, Antigravity, Codex, Muse
  for (const nm of ['bash', 'Bash', 'run_command', 'shell', 'exec_command', 'shell_command', 'local_shell', 'mcp__chattering__run_command']) {
    assert.equal(ts.isShellToolName(nm), true, `expected shell: ${nm}`);
  }
  for (const nm of ['edit', 'Edit', 'edit_file', 'replace_file_content', 'multi_replace_file_content', 'MultiEdit']) {
    assert.equal(ts.isEditToolName(nm), true, `expected edit: ${nm}`);
    assert.equal(ts.isFileWriteToolName(nm), true, `expected file-write: ${nm}`);
  }
  for (const nm of ['write', 'Write', 'write_file', 'write_to_file', 'create_file']) {
    assert.equal(ts.isWriteToolName(nm), true, `expected write: ${nm}`);
    assert.equal(ts.isFileWriteToolName(nm), true, `expected file-write: ${nm}`);
  }
  assert.equal(ts.isPatchToolName('apply_patch'), true);
  assert.equal(ts.isFileWriteToolName('apply_patch'), true);

  // Path extraction across all harness conventions
  const cwd = '/home/alice/proj';
  assert.equal(ts.extractPrimaryToolPath({ name: 'edit_file', args: { Path: 'src/app.js' } }), 'src/app.js');
  assert.equal(ts.extractPrimaryToolPath({ name: 'replace_file_content', args: { TargetFile: '/home/alice/proj/a.ts' } }), '/home/alice/proj/a.ts');
  assert.equal(ts.extractPrimaryToolPath({ name: 'Edit', args: { file_path: 'lib/util.js' } }), 'lib/util.js');
  assert.equal(ts.extractPrimaryToolPath({ name: 'grep_search', args: { SearchPath: 'src', Query: 'TODO' } }), 'src');

  const patchPaths = ts.extractToolPaths({
    name: 'apply_patch',
    args: {
      changes: [
        { path: 'src/a.js', kind: 'update', diff: '@@ -1 +1 @@\n-a\n+b' },
        { path: '/home/alice/proj/src/b.js', kind: 'add', diff: '@@ -0,0 +1 @@\n+hi' },
      ],
    },
  }, cwd);
  assert.deepEqual(patchPaths.map(p => [p.abs, p.rel]), [
    ['/home/alice/proj/src/a.js', 'src/a.js'],
    ['/home/alice/proj/src/b.js', 'src/b.js'],
  ]);

  // Accurate Myers diff with context & line counts
  const oldText = ['line1', 'line2', 'line3', 'line4', 'line5', 'line6', 'line7'].join('\n');
  const newText = ['line1', 'line2', 'line3', 'LINE4', 'line4b', 'line5', 'line6', 'line7'].join('\n');
  const stats = ts.diffStatsPair(oldText, newText);
  assert.equal(stats.added, 2);
  assert.equal(stats.removed, 1);
  assert.equal(stats.add, 2);
  assert.equal(stats.del, 1);
  const ctxDiff = ts.buildContextDiffText(oldText, newText, 2, 100);
  assert.match(ctxDiff, /@@ -2,\d+ \+2,\d+ @@/);
  assert.match(ctxDiff, /-line4/);
  assert.match(ctxDiff, /\+LINE4/);
  assert.match(ctxDiff, /\+line4b/);
  const richHtml = ts.renderRichDiffHtml(ctxDiff);
  assert.match(richHtml, /v2-diff-l is-del/);
  assert.match(richHtml, /v2-diff-l is-add/);
  assert.match(richHtml, /v2-diff-l is-hunk/);

  // XSS-safe path linkification (must not break URLs or allow HTML injection)
  const linkified = ts.linkifyPathsInText('See <script>x</script> in src/foo.js:42 and https://example.com/a/b.js', cwd);
  assert.ok(!linkified.includes('<script>'), 'script tag must be escaped');
  assert.match(linkified, /data-transcript-path="\/home\/alice\/proj\/src\/foo\.js"/);
  assert.ok(!linkified.includes('data-transcript-path="https://example.com'), 'URL must not become a file link');
});

test('streaming-tool previews Claude Bash/Edit, Antigravity edit_file/write_file, Codex apply_patch, and precomputed diffs', () => {
  // Claude Code uppercase Bash & Edit
  const claudeBash = StreamingTool.preview('{"command":"npm test"}', 'Bash');
  assert.equal(claudeBash.kind, 'bash');
  assert.equal(claudeBash.command, 'npm test');

  const claudeEdit = StreamingTool.preview('{"file_path":"src/index.js","old_string":"a = 1","new_string":"a = 2"}', 'Edit');
  assert.equal(claudeEdit.kind, 'edit');
  assert.equal(claudeEdit.path, 'src/index.js');
  assert.equal(claudeEdit.edits[0].old, 'a = 1');
  assert.equal(claudeEdit.edits[0].new, 'a = 2');

  // Antigravity capitalized keys
  const agyEdit = StreamingTool.preview('{"Path":"/proj/app.js","Target":"old()","Replacement":"new()"}', 'edit_file');
  assert.equal(agyEdit.kind, 'edit');
  assert.equal(agyEdit.path, '/proj/app.js');
  assert.equal(agyEdit.edits[0].old, 'old()');
  assert.equal(agyEdit.edits[0].new, 'new()');

  const agyWrite = StreamingTool.preview('{"Path":"/proj/new.js","Content":"export const x = 1;\\n"}', 'write_file');
  assert.equal(agyWrite.kind, 'write');
  assert.equal(agyWrite.path, '/proj/new.js');
  assert.equal(agyWrite.content, 'export const x = 1;\n');

  const agyRun = StreamingTool.preview('{"CommandLine":"git status"}', 'run_command');
  assert.equal(agyRun.kind, 'bash');
  assert.equal(agyRun.command, 'git status');

  // Codex apply_patch changes[]
  const codexPatch = StreamingTool.preview('', 'apply_patch', {
    argsObj: {
      changes: [
        { path: 'a.js', kind: 'update', diff: '@@ -1 +1 @@\n-old\n+new' },
        { path: 'b.js', kind: 'add', diff: '@@ -0,0 +1 @@\n+fresh' },
      ],
    },
  });
  assert.equal(codexPatch.kind, 'patch');
  assert.equal(codexPatch.changes.length, 2);
  assert.equal(codexPatch.changes[0].path, 'a.js');

  // Other tools still return kind: null (existing contract)
  assert.equal(StreamingTool.preview('{"command":"echo hi"}', 'other_tool').kind, null);
});

test('Pi extensions include checkpoints.ts and summarizeArgs handles all 5 harnesses', () => {
  const args = chatteringPiExtensionArgs();
  assert.ok(args.some(a => a.endsWith('checkpoints.ts')), 'Pi v2 runs must load extensions/checkpoints.ts');

  assert.equal(summarizeArgs('run_command', { CommandLine: 'npm test' }), 'npm test');
  assert.equal(summarizeArgs('edit_file', { TargetFile: '/a/b.js' }), '/a/b.js');
  assert.equal(summarizeArgs('apply_patch', { changes: [{ path: 'src/a.js' }, { path: 'src/b.js' }] }), 'a.js, b.js');
  assert.equal(summarizeArgs('grep_search', { Query: 'handleTurn' }), 'handleTurn');
});

test('Coordinator streams tool_args_delta preparing blocks, upgrades on tool_start, and strips rawArgs before DB persist', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'chattering-v2-args-'));
  const dbPath = path.join(tmpDir, 'notebook.db');
  const nb = new MasterNotebook(dbPath);
  let sawPreparingInLiveBlocks = false;
  const fakeHands = {
    async call(op) {
      if (op === 'discover') {
        return [makeAdapterDescriptor({
          id: 'pi', name: 'Pi', maker: 'Pi', available: true,
          models: [{ id: 'test/model', label: 'Test Model', efforts: ['normal'] }],
          capabilities: { look: capabilitySupported(), ask: capabilitySupported(), full: capabilitySupported() },
        })];
      }
      return null;
    },
    async startRun(spec, handlers) {
      setTimeout(() => {
        const first = '{"path":"foo.js",';
        handlers.onEvent({ kind: 'tool_args_delta', callId: 'tmp_1', name: 'edit', argsDelta: first, argsOffset: 0, phase: 'args' });
        handlers.onEvent({ kind: 'tool_args_delta', callId: 'tmp_1', name: 'edit', argsDelta: '"oldText":"a"', argsOffset: first.length, phase: 'args' });
        // A repeated piece (same offset) must not be appended twice.
        handlers.onEvent({ kind: 'tool_args_delta', callId: 'tmp_1', name: 'edit', argsDelta: '"oldText":"a"', argsOffset: first.length, phase: 'args' });
        setTimeout(() => {
          // Screens read the live state (SQLite follows within a second).
          const liveNodes = nb.getConversationSnapshot(spec.conversationId).nodes;
          const liveAns = liveNodes.find(n => n.id === spec.nodeId);
          const liveBlock = liveAns && liveAns.blocks.find(b => b.kind === 'tool');
          if (liveBlock && liveBlock.phase === 'args' && liveBlock.rawArgs === '{"path":"foo.js","oldText":"a"' && Number.isInteger(liveAns.liveSeq)) {
            sawPreparingInLiveBlocks = true;
          }
          handlers.onEvent({ kind: 'tool_start', callId: 'call_real_1', tempCallId: 'tmp_1', name: 'edit', args: { path: 'foo.js', oldText: 'a', newText: 'b' }, summary: 'foo.js' });
          handlers.onEvent({ kind: 'tool_end', callId: 'call_real_1', name: 'edit', output: 'Edited foo.js', isError: false });
          handlers.onEvent({ kind: 'text_delta', delta: 'Done.' });
          handlers.onDone({
            status: 'completed',
            text: 'Done.',
            checkpoints: { before: 'snap1', after: 'snap2', call: 'turn:' + spec.nodeId },
          });
        }, 80);
      }, 5);
      return { cancel: () => {} };
    },
  };

  const streamed = [];
  nb.onEvent(evt => { if (evt.type === 'node_stream') streamed.push(evt); });
  const coord = new AgentCoordinator({ notebook: nb, hands: fakeHands });
  const conv = nb.createConversation({ title: 'Args stream test', cwd: tmpDir });
  const { assistantNodes } = await coord.sendMessage(conv.id, {
    text: 'Edit foo.js',
    accessMode: 'full',
    targets: [{ agentId: 'pi', modelId: 'test/model' }],
  });
  const ansId = assistantNodes[0].id;
  for (let i = 0; i < 60; i++) {
    const n = nb.getNode(ansId);
    if (n && n.status !== 'running') break;
    await new Promise(r => setTimeout(r, 20));
  }
  const finalNode = nb.getNode(ansId);
  assert.equal(sawPreparingInLiveBlocks, true, 'live node must expose preparing tool block with rawArgs mid-stream');
  const argOps = streamed.flatMap(e => e.payload.ops).filter(op => op.p.join('.').endsWith('rawArgs') || (op.v && op.v.kind === 'tool'));
  assert.ok(argOps.length >= 1, 'the arguments being written reached screens as live patches');
  assert.ok(streamed.every(e => e.transient === true && e.seq === 0), 'live patches are never stored or numbered');
  assert.equal(finalNode.status, 'completed');
  const toolBlocks = finalNode.blocks.filter(b => b.kind === 'tool');
  assert.equal(toolBlocks.length, 1, 'preparing block must upgrade in place without duplicating');
  assert.equal(toolBlocks[0].callId, 'call_real_1');
  assert.equal(toolBlocks[0].done, true);
  assert.equal(toolBlocks[0].phase, 'done');
  assert.equal(toolBlocks[0].rawArgs, undefined, 'transient rawArgs must be stripped before final DB save');
  assert.deepEqual(finalNode.nativeBookmark?.checkpoint, { before: 'snap1', after: 'snap2', call: 'turn:' + ansId });
  nb.close();
  await fsp.rm(tmpDir, { recursive: true, force: true });
});

test('StepChanges & ChangeReviews support native v2: conversations across Pi per-tool, non-Pi turn checkpoints, Codex apply_patch, and failed edits', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'chattering-v2-sc-'));
  const workDir = path.join(tmpDir, 'repo');
  const cpDir = path.join(tmpDir, 'checkpoints');
  await fsp.mkdir(workDir, { recursive: true });
  await fsp.writeFile(path.join(workDir, 'alpha.js'), 'const a = 1;\nconst b = 2;\n');
  await fsp.writeFile(path.join(workDir, 'beta.js'), 'export const beta = "old";\n');

  const cp = new CheckpointStore(cpDir, { owner: true });
  const reviews = new ChangeReviews(cp);

  const convKey = 'v2:conv_multi';
  const piNativePath = path.join(tmpDir, 'pi-session.jsonl');

  // 1) Pi per-tool checkpoint on alpha.js (stored under bound Pi native session path)
  await cp.capture(workDir, { session: piNativePath, run: 'r_pi', call: 'c_pi_edit', tool: 'edit', phase: 'before' });
  await fsp.writeFile(path.join(workDir, 'alpha.js'), 'const a = 10;\nconst b = 2;\nconst c = 3;\n');
  await cp.capture(workDir, { session: piNativePath, run: 'r_pi', call: 'c_pi_edit', tool: 'edit', phase: 'after' });

  // 2) Non-Pi (Antigravity / Claude) turn-level checkpoint stored under 'v2:conv_multi' with call 'turn:n_agy'
  //    Modifies beta.js via edit_file AND creates generated.txt via run_command (bash side effect)!
  await cp.capture(workDir, { session: convKey, run: 'r_agy', call: 'turn:n_agy', tool: 'turn', phase: 'before' });
  await fsp.writeFile(path.join(workDir, 'beta.js'), 'export const beta = "new";\n');
  await fsp.writeFile(path.join(workDir, 'generated.txt'), 'hello from shell\nline 2\n');
  await cp.capture(workDir, { session: convKey, run: 'r_agy', call: 'turn:n_agy', tool: 'turn', phase: 'after' });

  // 3) Codex apply_patch without checkpoints (Tier-2 unified diff fallback) + failed edit (must be excluded)
  await fsp.writeFile(path.join(workDir, 'gamma.js'), 'const g = 2;\n');

  const now = Date.now();
  const toolsMap = new Map([
    ['c_pi_edit', { id: 'c_pi_edit', call: 'c_pi_edit', name: 'edit', args: { path: 'alpha.js', oldText: 'const a = 1;', newText: 'const a = 10;' }, input: { path: 'alpha.js', oldText: 'const a = 1;', newText: 'const a = 10;' }, start: now - 5000, end: now - 4000, done: true, success: true, ts: new Date(now - 5000).toISOString(), endTs: new Date(now - 4000).toISOString() }],
    ['c_agy_edit', { id: 'c_agy_edit', call: 'c_agy_edit', name: 'edit_file', args: { Path: 'beta.js', Target: '"old"', Replacement: '"new"' }, input: { Path: 'beta.js', Target: '"old"', Replacement: '"new"' }, start: now - 3000, end: now - 2500, done: true, success: true, turnCall: 'turn:n_agy', ts: new Date(now - 3000).toISOString(), endTs: new Date(now - 2500).toISOString() }],
    ['c_agy_sh', { id: 'c_agy_sh', call: 'c_agy_sh', name: 'run_command', args: { CommandLine: 'printf "hello from shell\\nline 2\\n" > generated.txt' }, input: { CommandLine: 'printf "hello from shell\\nline 2\\n" > generated.txt' }, start: now - 2400, end: now - 2000, done: true, success: true, turnCall: 'turn:n_agy', ts: new Date(now - 2400).toISOString(), endTs: new Date(now - 2000).toISOString() }],
    ['turn:n_agy', { id: 'turn:n_agy', call: 'turn:n_agy', name: 'turn', args: {}, input: {}, start: now - 3000, end: now - 2000, done: true, success: true, ts: new Date(now - 3000).toISOString(), endTs: new Date(now - 2000).toISOString() }],
    ['c_codex_patch', { id: 'c_codex_patch', call: 'c_codex_patch', name: 'apply_patch', args: { changes: [{ path: 'gamma.js', kind: 'update', diff: '@@ -1 +1 @@\n-const g = 1;\n+const g = 2;' }] }, input: { changes: [{ path: 'gamma.js', kind: 'update', diff: '@@ -1 +1 @@\n-const g = 1;\n+const g = 2;' }] }, start: now - 1000, end: now - 500, done: true, success: true, ts: new Date(now - 1000).toISOString(), endTs: new Date(now - 500).toISOString() }],
    ['c_failed_edit', { id: 'c_failed_edit', call: 'c_failed_edit', name: 'edit_file', args: { Path: 'gamma.js', Target: 'missing', Replacement: 'bad' }, input: { Path: 'gamma.js', Target: 'missing', Replacement: 'bad' }, start: now - 400, end: now - 300, done: true, success: false, isError: true, ts: new Date(now - 400).toISOString(), endTs: new Date(now - 300).toISOString() }],
  ]);

  const recordedEvents = [
    { path: path.join(workDir, 'alpha.js'), kind: 'edit', callId: 'c_pi_edit', oldText: 'const a = 1;', newText: 'const a = 10;', outcome: 'ok', ts: new Date(now - 4000).toISOString() },
    { path: path.join(workDir, 'beta.js'), kind: 'edit', callId: 'c_agy_edit', oldText: '"old"', newText: '"new"', outcome: 'ok', ts: new Date(now - 2500).toISOString() },
    { path: path.join(workDir, 'gamma.js'), kind: 'edit', callId: 'c_codex_patch', oldText: '', newText: '', diff: '@@ -1 +1 @@\n-const g = 1;\n+const g = 2;', outcome: 'ok', ts: new Date(now - 500).toISOString() },
    { path: path.join(workDir, 'gamma.js'), kind: 'edit', callId: 'c_failed_edit', oldText: 'missing', newText: 'bad', outcome: 'error', ts: new Date(now - 300).toISOString() },
  ];

  const sc = createStepChanges({
    store: () => cp,
    readSession: async () => '',
    readV2Tools: () => toolsMap,
    session: () => ({ file: convKey, nativeFiles: [piNativePath], cwd: workDir, source: 'v2' }),
    recorded: async () => recordedEvents,
  });

  const out = await sc.changes(convKey, [
    ['c_pi_edit'],
    ['c_agy_edit', 'c_agy_sh', 'turn:n_agy'],
    ['c_codex_patch', 'c_failed_edit'],
  ]);

  // Group 0: Pi per-tool observed checkpoint
  assert.equal(out.groups[0].files.length, 1);
  assert.equal(out.groups[0].files[0].rel, 'alpha.js');
  assert.equal(out.groups[0].files[0].add, 2);
  assert.equal(out.groups[0].files[0].del, 1);
  assert.ok(!out.groups[0].files[0].approx, 'observed Pi checkpoint is exact (not approx)');

  // Group 1: Non-Pi turn-level checkpoint catches BOTH beta.js edit AND bash-created generated.txt!
  const g1Names = out.groups[1].files.map(f => f.rel).sort();
  assert.deepEqual(g1Names, ['beta.js', 'generated.txt']);
  const betaFile = out.groups[1].files.find(f => f.rel === 'beta.js');
  const genFile = out.groups[1].files.find(f => f.rel === 'generated.txt');
  assert.ok(!betaFile.approx, 'observed turn checkpoint is exact (not approx)');
  assert.equal(betaFile.add, 1);
  assert.equal(betaFile.del, 1);
  assert.equal(genFile.kind, 'added');
  assert.equal(genFile.add, 2);

  // Group 2: Codex apply_patch unified diff fallback works & failed edit is ignored!
  assert.equal(out.groups[2].files.length, 1);
  assert.equal(out.groups[2].files[0].rel, 'gamma.js');
  const gammaContent = await sc.content(convKey, ['c_codex_patch', 'c_failed_edit'], path.join(workDir, 'gamma.js'));
  assert.ok(Array.isArray(gammaContent.hunks) && gammaContent.hunks.length === 1);
  assert.equal(gammaContent.hunks[0].old, 'const g = 1;');
  assert.equal(gammaContent.hunks[0].next, 'const g = 2;');

  // Verify full ChangeReviews (`± changes`) task review works on multi-harness v2: conversation!
  const taskLocs = taskLocations.gather([...toolsMap.values()].filter(t => t.name !== 'turn'), workDir, 'local');
  const locPaths = taskLocs.locations.map(l => path.basename(l.path || '')).sort();
  assert.ok(locPaths.includes('alpha.js'), 'Pi edit located');
  assert.ok(locPaths.includes('beta.js'), 'Antigravity edit_file located');
  assert.ok(locPaths.includes('generated.txt'), 'Antigravity run_command redirect located');
  assert.ok(locPaths.includes('gamma.js'), 'Codex apply_patch located');

  const review = await reviews.createTask({
    key: convKey,
    session: convKey,
    sessions: [convKey, piNativePath],
    cwd: workDir,
    project: 'testproj',
    title: 'Multi-harness v2 review',
    tools: [...toolsMap.values()].filter(t => t.name !== 'turn' && t.id !== 'c_failed_edit'),
    contextTools: [toolsMap.get('c_agy_sh')],
    calls: ['c_pi_edit', 'c_agy_edit', 'c_agy_sh'],
  });
  const revPaths = review.files.map(f => f.path).sort();
  assert.ok(revPaths.includes('alpha.js'), 'review includes Pi edited file');
  assert.ok(revPaths.includes('beta.js'), 'review includes Antigravity edited file with turn checkpoint');
  const revBeta = review.files.find(f => f.path === 'beta.js');
  assert.ok(revBeta.oldRef && revBeta.nextRef, 'Antigravity file has complete before/after turn checkpoint refs');
  assert.equal(revBeta.provenance, 'Turn-level workspace observation');

  cp.close();
  await fsp.rm(tmpDir, { recursive: true, force: true });
});
