'use strict';
// compute-graph/test/hands-compiler-mcp.test.js — End-to-end verification of
// Packet 1:
//   - `v2/hands/compute-graph-ops.js`: real git harvesting + vendored acorn AST
//     outlining + reference ranking, safe file slicing, worktree create/snapshot/
//     allowlist violation detection/multi-branch real merge/conflict/prune,
//     isolated verifier runner + timeout process-tree kill, context spill writer.
//   - `compute-graph/compiler.js`: byte-canonical shared prefix across parallel
//     siblings, agy 186KB file-spill enforcement & slash neutralization.
//   - `compute-graph/artifacts.js` + real stdio `chattering-mcp.js` JSON-RPC
//     `cg_submit_artifact` in-turn JSON Schema validation.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');

const cgOps = require('../../v2/hands/compute-graph-ops.js');
const { buildSharedPrefix, compileNodeContextPack } = require('../compiler.js');
const { validateArtifactSubmission, extractFallbackJsonArtifact, VISION_PLAN_SCHEMA } = require('../artifacts.js');
const { HandsClient } = require('../../v2/brain/hands-client.js');

function mkGitRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pkt1-repo-'));
  const git = (...args) => execFileSync('git', args, { cwd: root, stdio: 'pipe' }).toString('utf8').trim();
  git('init', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');

  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({
    name: 'demo-app',
    version: '1.0.0',
    engines: { node: '>=22' },
    scripts: { test: 'node --test' },
    dependencies: {},
  }, null, 2));
  fs.writeFileSync(path.join(root, 'src', 'core.js'), [
    'function add(a, b) { return a + b; }',
    'class Engine {}',
    'module.exports = { add, Engine };',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'src', 'app.js'), [
    "const { add } = require('./core.js');",
    'function run() { return add(2, 3); }',
    'module.exports = { run };',
  ].join('\n'));
  fs.writeFileSync(path.join(root, 'src', 'cli.js'), [
    "const { add } = require('./core.js');",
    "const { run } = require('./app.js');",
    'module.exports = { main: () => add(run(), 1) };',
  ].join('\n'));

  git('add', '-A');
  git('commit', '-m', 'initial');
  return { root, head: git('rev-parse', 'HEAD'), git };
}

test('hands ops: cgHarvestGroundTruth extracts real acorn AST symbols, reference rank, manifests, tools, and workspaceHash', async () => {
  const { root, head } = mkGitRepo();
  try {
    const h1 = await cgOps.cgHarvestGroundTruth({ cwd: root });
    assert.equal(h1.isGit, true);
    assert.equal(h1.headCommit, head);
    assert.equal(h1.dirty, false);
    assert.ok(h1.installedTools.includes('node'));
    assert.ok(h1.installedTools.includes('git'));
    assert.equal(h1.manifests.packageJson.name, 'demo-app');

    const core = h1.files.find(f => f.path === 'src/core.js');
    assert.ok(core, 'src/core.js must be harvested');
    assert.ok(core.exports.includes('add'));
    assert.ok(core.exports.includes('Engine'));
    assert.ok(core.symbols.some(s => s.includes('fn add')));
    assert.equal(core.rank, 2, 'src/core.js is imported by both app.js and cli.js -> rank 2');

    // Editing a file changes workspaceHash deterministically
    fs.writeFileSync(path.join(root, 'src', 'app.js'), "// dirty\nconst { add } = require('./core.js');\nmodule.exports = { run: () => add(1,1) };\n");
    const h2 = await cgOps.cgHarvestGroundTruth({ cwd: root });
    assert.equal(h2.dirty, true);
    assert.notEqual(h1.workspaceHash, h2.workspaceHash);

    // Safe file slice reader blocks path traversal
    const slice = await cgOps.cgReadFileSlice({ cwd: root, files: [{ path: 'src/core.js', startLine: 1, endLine: 2 }] });
    assert.equal(slice.files[0].missing, false);
    assert.ok(slice.files[0].content.includes('function add'));
    await assert.rejects(() => cgOps.cgReadFileSlice({ cwd: root, files: ['../etc/passwd'] }), /Invalid or escaping/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('hands ops: worktree lifecycle enforces writeAllowlist mechanically, merges disjoint parallel branches, catches conflicts, and prunes cleanly', async () => {
  const { root, head, git } = mkGitRepo();
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pkt1-cache-'));
  const env = { ...process.env, XDG_CACHE_HOME: cacheDir };
  const runId = 'cgrun_pkt1_wt';

  try {
    // 1. Two parallel worktrees editing disjoint files
    const wtA = await cgOps.cgWorktreeCreate({ repoRoot: root, runId, nodeId: 'wA', baseCommit: head }, env);
    const wtB = await cgOps.cgWorktreeCreate({ repoRoot: root, runId, nodeId: 'wB', baseCommit: head }, env);

    fs.writeFileSync(path.join(wtA.worktreePath, 'src', 'a.js'), 'module.exports = { a: 1 };\n');
    fs.writeFileSync(path.join(wtB.worktreePath, 'src', 'b.js'), 'module.exports = { b: 2 };\n');
    // wB also sneakily touches package.json outside its allowlist -> MUST be flagged mechanically!
    fs.writeFileSync(path.join(wtB.worktreePath, 'package.json'), '{"hacked":true}\n');

    const snapA = await cgOps.cgWorktreeSnapshot({ repoRoot: root, worktreePath: wtA.worktreePath, baseCommit: head, runId, nodeId: 'wA', writeAllowlist: ['src/a.js'] }, env);
    assert.equal(snapA.hasChanges, true);
    assert.equal(snapA.allowlistViolation, false);
    assert.deepEqual(snapA.changedFiles, ['src/a.js']);

    const snapBViolation = await cgOps.cgWorktreeSnapshot({ repoRoot: root, worktreePath: wtB.worktreePath, baseCommit: head, runId, nodeId: 'wB', writeAllowlist: ['src/b.js'] }, env);
    assert.equal(snapBViolation.allowlistViolation, true);
    assert.deepEqual(snapBViolation.unauthorizedFiles, ['package.json']);

    // 2. Clean disjoint worktree wC -> real multi-branch git merge succeeds!
    const wtC = await cgOps.cgWorktreeCreate({ repoRoot: root, runId, nodeId: 'wC', baseCommit: head }, env);
    fs.writeFileSync(path.join(wtC.worktreePath, 'src', 'c.js'), 'module.exports = { c: 3 };\n');
    const snapC = await cgOps.cgWorktreeSnapshot({ repoRoot: root, worktreePath: wtC.worktreePath, baseCommit: head, runId, nodeId: 'wC', writeAllowlist: ['src/c.js'] }, env);
    assert.equal(snapC.allowlistViolation, false);

    const merged = await cgOps.cgWorktreeMerge({
      repoRoot: root,
      runId,
      baseCommit: head,
      commits: [
        { nodeId: 'wA', commit: snapA.headCommit },
        { nodeId: 'wC', commit: snapC.headCommit },
      ],
      targetId: 'integrated',
    }, env);
    assert.equal(merged.ok, true);
    assert.deepEqual(merged.changedFiles, ['src/a.js', 'src/c.js']);
    assert.equal(fs.existsSync(path.join(merged.worktreePath, 'src', 'a.js')), true);
    assert.equal(fs.existsSync(path.join(merged.worktreePath, 'src', 'c.js')), true);

    // 3. Real merge conflict detected cleanly with conflicting file list
    const wtConf1 = await cgOps.cgWorktreeCreate({ repoRoot: root, runId, nodeId: 'c1', baseCommit: head }, env);
    const wtConf2 = await cgOps.cgWorktreeCreate({ repoRoot: root, runId, nodeId: 'c2', baseCommit: head }, env);
    fs.writeFileSync(path.join(wtConf1.worktreePath, 'src', 'core.js'), 'module.exports = { add: (a, b) => a + b + 1 };\n');
    fs.writeFileSync(path.join(wtConf2.worktreePath, 'src', 'core.js'), 'module.exports = { add: (a, b) => a + b + 999 };\n');
    const sc1 = await cgOps.cgWorktreeSnapshot({ repoRoot: root, worktreePath: wtConf1.worktreePath, baseCommit: head, runId, nodeId: 'c1' }, env);
    const sc2 = await cgOps.cgWorktreeSnapshot({ repoRoot: root, worktreePath: wtConf2.worktreePath, baseCommit: head, runId, nodeId: 'c2' }, env);

    const conflictMerge = await cgOps.cgWorktreeMerge({
      repoRoot: root,
      runId,
      baseCommit: head,
      commits: [{ nodeId: 'c1', commit: sc1.headCommit }, { nodeId: 'c2', commit: sc2.headCommit }],
      targetId: 'conflict_check',
    }, env);
    assert.equal(conflictMerge.ok, false);
    assert.equal(conflictMerge.code, 'MERGE_CONFLICT');
    assert.deepEqual(conflictMerge.conflictFiles, ['src/core.js']);

    // 4. Prune removes all worktrees and pinned refs for the run
    const pruned = await cgOps.cgWorktreePrune({ repoRoot: root, runId, removeAllForRun: true }, env);
    assert.equal(pruned.ok, true);
    const leftoverRefs = git('for-each-ref', `refs/chattering-cg/${runId}`);
    assert.equal(leftoverRefs, '');
    assert.equal(fs.existsSync(path.join(cacheDir, 'chattering', 'cg-worktrees', runId)), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('hands ops: cgRunVerifier runs isolated command, captures exit/output, and kills timed-out trees cleanly', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-verify-test-'));
  try {
    const pass = await cgOps.cgRunVerifier({ cwd: dir, command: 'echo "ISO=$CHATTERING_CG_ISOLATED TMP=$TMPDIR" && exit 0', timeoutSec: 10 });
    assert.equal(pass.passed, true);
    assert.equal(pass.exitCode, 0);
    assert.ok(pass.stdoutTail.includes('ISO=1'));

    const fail = await cgOps.cgRunVerifier({ cwd: dir, command: 'echo "broken" >&2 && exit 3', timeoutSec: 10 });
    assert.equal(fail.passed, false);
    assert.equal(fail.exitCode, 3);
    assert.ok(fail.stderrTail.includes('broken'));

    const slow = await cgOps.cgRunVerifier({ cwd: dir, command: 'sleep 10', timeoutSec: 1 });
    assert.equal(slow.passed, false);
    assert.equal(slow.timedOut, true);
    assert.equal(slow.exitCode, 124);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('compiler: byte-canonical shared prefix across parallel siblings, agy 186KB file spill, and slash neutralization', () => {
  const harvest = {
    isGit: true,
    branch: 'main',
    headCommit: 'abcdef1234567890',
    dirty: false,
    installedTools: ['git', 'node', 'rg'],
    manifests: { packageJson: { name: 'demo', version: '1.0.0', engines: { node: '>=22' }, dependencies: {}, scripts: { test: 'node --test' } } },
    files: [
      { path: 'src/b.js', bytes: 200, exports: ['b'], symbols: ['fn b:1'], rank: 1 },
      { path: 'src/a.js', bytes: 300, exports: ['a'], symbols: ['fn a:1'], rank: 5 },
    ],
  };

  // Identical inputs in different file/tool array order produce BYTE-IDENTICAL shared prefix!
  const p1 = buildSharedPrefix({ goal: 'Build X', projectMemory: 'Keep it simple.', harvest });
  const p2 = buildSharedPrefix({
    goal: 'Build X',
    projectMemory: 'Keep it simple.',
    harvest: { ...harvest, installedTools: ['rg', 'node', 'git'], files: [...harvest.files].reverse() },
  });
  assert.equal(p1.text, p2.text);
  assert.equal(p1.digest, p2.digest);

  // Two parallel sibling workers receive byte-identical leading prefix!
  const seatClaude = { executor: 'agent', harness: 'claude', model: 'claude-opus-5-6', maxPromptBytes: null };
  const pack1 = compileNodeContextPack({ node: { id: 'w1', title: 'W1', prompt: 'Do 1', writeAllowlist: ['src/a.js'] }, seat: seatClaude, sharedPrefix: p1 });
  const pack2 = compileNodeContextPack({ node: { id: 'w2', title: 'W2', prompt: 'Do 2', writeAllowlist: ['src/b.js'] }, seat: seatClaude, sharedPrefix: p1 });
  assert.equal(pack1.promptText.startsWith(p1.text), true);
  assert.equal(pack2.promptText.startsWith(p1.text), true);

  // Antigravity 186KB cap: rejects when allowFileSpill=false, spills cleanly when allowFileSpill=true, neutralizes /slash commands!
  const hugeContent = 'x'.repeat(200_000);
  const seatAgy = { executor: 'agent', harness: 'agy', model: 'gemini-4-neon', maxPromptBytes: 186_000 };

  assert.throws(
    () => compileNodeContextPack({
      node: { id: 'big', title: 'Big', prompt: '/plan do thing', allowFileSpill: false },
      seat: seatAgy,
      sharedPrefix: p1,
      targetFiles: [{ path: 'src/big.js', content: hugeContent }],
      maxSliceBytes: 250_000,
    }),
    err => err && err.code === 'PROMPT_BYTES_EXCEEDED'
  );

  const spilled = compileNodeContextPack({
    node: { id: 'big', title: 'Big', prompt: '/plan do thing', allowFileSpill: true },
    seat: seatAgy,
    sharedPrefix: p1,
    targetFiles: [{ path: 'src/big.js', content: hugeContent }],
    maxSliceBytes: 250_000,
  });
  assert.equal(spilled.spilled, true);
  assert.equal(spilled.mode, 'file_spill');
  assert.ok(spilled.promptBytes < 186_000);
  assert.ok(spilled.spillContent.includes(hugeContent));
  assert.ok(spilled.promptText.includes('\u200B/plan'), 'Leading /command on agy must be neutralized');
});

test('artifacts + real stdio chattering-mcp.js: cg_submit_artifact validates JSON Schema in-turn and rejects malformed payloads', async () => {
  const validPlan = {
    core_bet: 'Deterministic code orchestrates coding harnesses cleanly.',
    load_bearing: ['Verified capabilities match node needs'],
    non_goals: ['Not a multi-agent prose committee'],
    checks: [{ id: 'test', description: 'Run unit tests', command: 'node --test' }],
    tasks: [{ id: 't1', title: 'Build t1', kind: 'agent', role: 'implement', needs: ['repo_write'], writeAllowlist: ['src/t1.js'] }],
  };

  assert.equal(validateArtifactSubmission({ name: 'vision_plan', payload: validPlan }).ok, true);
  assert.equal(
    extractFallbackJsonArtifact('Here is the plan:\n```json\n' + JSON.stringify(validPlan) + '\n```', { name: 'vision_plan' }).ok,
    true
  );

  // Spawn REAL chattering-mcp.js over stdio and invoke `cg_submit_artifact`
  const mcpPath = path.resolve(__dirname, '..', '..', 'harness', 'terminal', 'chattering-mcp.js');
  const child = spawn(process.execPath, [mcpPath], {
    env: { ...process.env, CHATTERING_DELEGATION: '1', CHATTERING_PORT: '', CHATTERING_TOKEN: '', CHATTERING_TOKEN_FILE: '' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const rpc = (() => {
    let seq = 1;
    let buf = '';
    const waiting = new Map();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        const w = waiting.get(msg.id);
        if (w) { waiting.delete(msg.id); w(msg); }
      }
    });
    return (method, params) => new Promise(resolve => {
      const id = seq++;
      waiting.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  })();

  try {
    const listed = await rpc('tools/list', {});
    assert.ok(listed.result.tools.some(t => t.name === 'cg_submit_artifact'));

    // Bad vision_plan payload -> immediate isError=true with actionable field paths!
    const badRes = await rpc('tools/call', {
      name: 'cg_submit_artifact',
      arguments: { name: 'vision_plan', payload: { core_bet: 'too short' } },
    });
    assert.equal(badRes.result.isError, true);
    assert.ok(badRes.result.content[0].text.includes('$.load_bearing'));

    // Valid vision_plan payload -> validated cleanly with content digest!
    const okRes = await rpc('tools/call', {
      name: 'cg_submit_artifact',
      arguments: { name: 'vision_plan', payload: validPlan },
    });
    assert.ok(!okRes.result.isError);
    assert.ok(okRes.result.content[0].text.includes('sha256:'));
  } finally {
    child.kill('SIGTERM');
  }
});

test('HandsClient IPC end-to-end: worker.js exposes cgHarvestGroundTruth & cgRunVerifier cleanly over IPC', async () => {
  const { root } = mkGitRepo();
  const hands = new HandsClient();
  try {
    const harvest = await hands.call('cgHarvestGroundTruth', [{ cwd: root }], 20000);
    assert.equal(harvest.isGit, true);
    assert.equal(harvest.manifests.packageJson.name, 'demo-app');
    const ver = await hands.call('cgRunVerifier', [{ cwd: root, command: 'node -e "console.log(1+1)"', timeoutSec: 10 }], 20000);
    assert.equal(ver.passed, true);
    assert.equal(ver.stdoutTail.trim(), '2');
  } finally {
    hands.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
