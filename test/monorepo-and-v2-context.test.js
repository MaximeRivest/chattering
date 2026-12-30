'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { execFileSync } = require('node:child_process');

const areasLib = require('../areas.js');
const fileLedgerLib = require('../fileledger.js');
const searchLib = require('../searchindex.js');
const filesBrowser = require('../files-browser-server.js');
const { CheckpointStore } = require('../checkpoint-store.js');
const { call: runPersonOp } = require('../person-ops.js');
const handsFiles = require('../v2/hands/files.js');
const { assembleProjectMemory, fitProjectMemoryPart } = require('../v2/protocol/project-memory.js');
const { buildHandoffContext, renderUserPartsIntoPrompt } = require('../v2/protocol/handoff.js');
const { createV2Bridge } = require('../v2/brain/v1-bridge.js');

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

async function mkTmp(prefix) {
  return fsp.mkdtemp(path.join(os.tmpdir(), prefix));
}

test('Monorepo #18: checkpoint-store uses delta-from-HEAD on large git repos, skips build/generated noise, and diffs accurately', async t => {
  const dir = await mkTmp('ch-ckpt-delta-');
  const repo = path.join(dir, 'repo');
  const storeDir = path.join(dir, 'store');
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));

  await fsp.mkdir(path.join(repo, 'src'), { recursive: true });
  git(repo, ['init', '-b', 'main']);
  await fsp.writeFile(path.join(repo, '.gitignore'), '.next/\n');
  for (let i = 0; i < 20; i++) {
    await fsp.writeFile(path.join(repo, 'src', `mod-${i}.ts`), `export const v${i} = ${i};\n`);
  }
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'init']);

  // Add dirty edit, untracked file, and ignored/generated noise
  await fsp.writeFile(path.join(repo, 'src', 'mod-0.ts'), 'export const v0 = 999;\n');
  await fsp.writeFile(path.join(repo, 'src', 'new-file.ts'), 'export const fresh = true;\n');
  await fsp.mkdir(path.join(repo, '.next', 'cache'), { recursive: true });
  await fsp.writeFile(path.join(repo, '.next', 'cache', 'chunk.js'), 'noise');
  await fsp.writeFile(path.join(repo, 'spec-automated-do-not-edit.json'), '{"gen":true}');

  const store = new CheckpointStore(storeDir, { limits: { deltaThreshold: 10 } });
  t.after(() => store.close());

  const scan1 = await store.scan(repo);
  const snap1 = await store.snapshot(scan1.snapshot.id);
  assert.ok(snap1.deltaBase && /^[0-9a-f]{40}$/i.test(snap1.deltaBase), 'large git repo uses delta-from-HEAD format 3');
  const mPaths = snap1.manifest.map(x => x.path);
  assert.equal(mPaths.includes('src/mod-0.ts'), true, 'dirty modified file stored in delta');
  assert.equal(mPaths.includes('src/new-file.ts'), true, 'untracked file stored in delta');
  assert.equal(mPaths.includes('src/mod-5.ts'), false, 'clean committed file NOT re-copied into delta manifest');
  assert.equal(mPaths.some(p => p.includes('.next')), false, '.next skipped');
  assert.equal(mPaths.some(p => p.includes('automated-do-not-edit')), false, 'generated mirror skipped');

  // Verify content reads BOTH clean committed files (from git HEAD) and dirty/untracked files (from store blobs)
  const cleanRes = await store.content(snap1.id, 'src/mod-5.ts');
  assert.equal(cleanRes.text, 'export const v5 = 5;\n');
  const dirtyRes = await store.content(snap1.id, 'src/mod-0.ts');
  assert.equal(dirtyRes.text, 'export const v0 = 999;\n');
  const untrackedRes = await store.content(snap1.id, 'src/new-file.ts');
  assert.equal(untrackedRes.text, 'export const fresh = true;\n');

  // Modify another file and verify diff between snap1 and snap2
  await fsp.writeFile(path.join(repo, 'src', 'mod-5.ts'), 'export const v5 = 555;\n');
  const scan2 = await store.scan(repo);
  const diff = await store.diff(snap1.id, scan2.snapshot.id);
  const changed = diff.map(c => c.path);
  assert.deepEqual(changed, ['src/mod-5.ts']);
  assert.ok(diff[0].old && diff[0].next && diff[0].old.oid !== diff[0].next.oid);
});

test('Monorepo #19: files-browser-server uses io.gitFiles when provided and skips .next/dist noise', async t => {
  const dir = await mkTmp('ch-fb-git-');
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  await fsp.mkdir(path.join(dir, 'quiver', 'src'), { recursive: true });
  await fsp.mkdir(path.join(dir, '.next'), { recursive: true });
  await fsp.writeFile(path.join(dir, 'quiver', 'src', 'quiver.ts'), 'export const quiverMagic = 42;\n');
  await fsp.writeFile(path.join(dir, '.next', 'quiver-noise.js'), 'quiverMagic');

  let gitFilesCalled = false;
  const io = {
    realpath: p => fsp.realpath(p),
    stat: p => fsp.stat(p),
    readdir: p => fsp.readdir(p, { withFileTypes: true }),
    readFile: p => fsp.readFile(p),
    gitFiles: async () => {
      gitFilesCalled = true;
      return ['quiver/src/quiver.ts'];
    },
  };
  const out = await filesBrowser.browse(dir, { q: 'quiver', contents: false }, io);
  assert.equal(gitFilesCalled, true);
  assert.equal(out.entries.some(e => e.rel === 'quiver/src/quiver.ts'), true);
  assert.equal(out.entries.some(e => e.rel.includes('.next')), false);
});

test('Monorepo #20: fileledger unifies history across worktrees via (repo_id, repo_rel) and filters noisy paths', async t => {
  const dir = await mkTmp('ch-ledger-wt-');
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));

  assert.equal(fileLedgerLib.isNoisePath('.next/server/app.js'), true);
  assert.equal(fileLedgerLib.isNoisePath('docs/foo-automated-do-not-edit.json'), true);
  assert.equal(fileLedgerLib.isNoisePath('pnpm-lock.yaml'), true);
  assert.equal(fileLedgerLib.isNoisePath('logs/run.log'), true);
  assert.equal(fileLedgerLib.isNoisePath('custom/gen.txt', ['custom/*.txt']), true);
  assert.equal(fileLedgerLib.isNoisePath('quiver/src/index.ts'), false);

  const ledger = fileLedgerLib.openFileLedger(path.join(dir, 'files.db'));
  t.after(() => ledger.close());

  const wtA = '/mnt/fast/bigspin/wt-a/quiver/index.ts';
  const wtB = '/home/maxime/Projects/bigspin/bigspin-app/quiver/index.ts';
  const now = Date.now();
  ledger.put([
    {
      id: 'ev-a', ts: now - 5000, path: wtA, repo_root: '/mnt/fast/bigspin/wt-a',
      repo_id: 'repo123', repo_rel: 'quiver/index.ts', project: 'bigspin',
      producer: 'ai-edit', actor: 'ai', outcome: 'applied', added: 10, removed: 2, conv_key: 'conv-wt-a',
    },
    {
      id: 'ev-b', ts: now - 1000, path: wtB, repo_root: '/home/maxime/Projects/bigspin/bigspin-app',
      repo_id: 'repo123', repo_rel: 'quiver/index.ts', project: 'bigspin',
      producer: 'ai-edit', actor: 'ai', outcome: 'applied', added: 5, removed: 1, conv_key: 'conv-wt-b',
    },
  ]);

  const unified = ledger.touched(wtB, { repoId: 'repo123', repoRel: 'quiver/index.ts' });
  const convKeys = unified.sessions.map(s => s.convKey).sort();
  assert.deepEqual(convKeys, ['conv-wt-a', 'conv-wt-b']);

  const byConv = ledger.conversationPathsByProject('bigspin');
  assert.equal(byConv.get('conv-wt-a').includes(wtA), true);
  assert.equal(byConv.get('conv-wt-b').includes(wtB), true);
});

test('Monorepo #5, #6, #12, #15: areas.js normalizes worktree mounts, multi-path areas, touched-path evidence, and suggestions', () => {
  const projectRoot = '/home/maxime/Projects/bigspin';
  const repoMounts = [
    { root: '/mnt/fast/bigspin/quiver-design', mountRel: 'bigspin-app' },
    { root: '/home/maxime/Projects/bigspin/bigspin-app', mountRel: 'bigspin-app' },
  ];
  assert.equal(
    areasLib.normalizePathInProject('/mnt/fast/bigspin/quiver-design/quiver/src/main.ts', { projectRoot, repoMounts }),
    'bigspin-app/quiver/src/main.ts'
  );
  assert.equal(
    areasLib.normalizePathInProject('/home/maxime/Projects/bigspin/bullseye/app.py', { projectRoot, repoMounts }),
    'bullseye/app.py'
  );

  const declared = {
    'bigspin-app/quiver': { title: 'Quiver' },
    'bigspin-app/experience-lab': {
      title: 'Experience Lab',
      paths: ['bigspin-app/experience-lab', 'bigspin-app/src/features/experience-lab', 'bigspin-app/docs/experience-lab'],
      epicIds: ['epic-exp'],
      excludeSessionIds: ['excluded-conv'],
    },
  };

  // Root-launched conversation that touched files in a quiver worktree!
  const rootConv = areasLib.classifyConversationAreas({
    key: 'c1',
    cwd: '/home/maxime/Projects/bigspin',
    touchedPaths: [
      '/mnt/fast/bigspin/quiver-design/quiver/src/a.ts',
      '/mnt/fast/bigspin/quiver-design/quiver/src/b.ts',
    ],
    declared,
    projectRoot,
    repoMounts,
  });
  assert.equal(rootConv.primary, 'bigspin-app/quiver');

  // Multi-path area match via secondary path
  const expConv = areasLib.classifyConversationAreas({
    key: 'c2',
    cwd: '/home/maxime/Projects/bigspin/bigspin-app',
    touchedPaths: ['/home/maxime/Projects/bigspin/bigspin-app/src/features/experience-lab/view.tsx'],
    declared,
    projectRoot,
    repoMounts,
  });
  assert.equal(expConv.primary, 'bigspin-app/experience-lab');

  // Explicit focusArea wins over unrelated cwd
  const focusConv = areasLib.classifyConversationAreas({
    key: 'c3',
    cwd: '/home/maxime/Projects/bigspin',
    explicitArea: 'bigspin-app/quiver',
    declared,
    projectRoot,
    repoMounts,
  });
  assert.equal(focusConv.primary, 'bigspin-app/quiver');

  // Excluded session is excluded
  const exclConv = areasLib.classifyConversationAreas({
    key: 'excluded-conv',
    cwd: '/home/maxime/Projects/bigspin/bigspin-app/experience-lab',
    declared,
    projectRoot,
    repoMounts,
  });
  assert.equal(exclConv.areas.includes('bigspin-app/experience-lab'), false);

  // Suggestions combine polyglot packages + edit clusters while skipping declared/dismissed
  const suggestions = areasLib.suggestAreas({
    packages: [
      { rel: 'bigspin-app/quiver', markers: ['package.json'] },
      { rel: 'bigspin-app/dspy-service', markers: ['pyproject.toml'] },
      { rel: 'bullseye', git: true, markers: ['pyproject.toml'] },
    ],
    touchedByRel: new Map([['bigspin-app/dspy-service', 8], ['bullseye', 4]]),
    declared,
    dismissed: ['bullseye'],
  });
  assert.equal(suggestions.some(s => s.rel === 'bigspin-app/dspy-service'), true);
  assert.equal(suggestions.some(s => s.rel === 'bigspin-app/quiver'), false, 'already declared');
  assert.equal(suggestions.some(s => s.rel === 'bullseye'), false, 'dismissed');
});

test('Monorepo #11: searchindex supports area: operator, areaScope, and worktree pathAliases', async t => {
  const dir = await mkTmp('ch-search-area-');
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));

  const parsed = searchLib.parseQuery('area:quiver path:bigspin-app/quiver token');
  assert.equal(parsed.filters.area, 'quiver');
  assert.equal(parsed.filters.path, 'bigspin-app/quiver');
  assert.deepEqual(parsed.terms, ['token']);

  const idx = searchLib.openSearchIndex(path.join(dir, 'search.db'));
  t.after(() => idx.close());
  idx.putConversation('c-quiver', {
    project: 'bigspin',
    cwd: '/mnt/fast/bigspin/wt-q',
    title: 'Quiver worktree',
    source: 'pi',
    firstTs: '2026-12-20T10:00:00Z',
    lastTs: '2026-12-20T11:00:00Z',
    mtimeMs: 1000,
    size: 100,
  }, [
    { role: 'user', text: 'Investigate calibration token drift', i: 0 },
    { role: 'tool', path: '/mnt/fast/bigspin/wt-q/quiver/cal.ts', text: 'edit calibration logic in cal.ts', i: 1 },
  ]);
  idx.putConversation('c-other', {
    project: 'bigspin',
    cwd: '/home/maxime/Projects/bigspin/bullseye',
    title: 'Bullseye chat',
    source: 'pi',
    firstTs: '2026-12-20T10:00:00Z',
    lastTs: '2026-12-20T11:00:00Z',
    mtimeMs: 1000,
    size: 100,
  }, [
    { role: 'user', text: 'Investigate calibration token drift', i: 0 },
  ]);

  const byArea = idx.search('area:quiver calibration', {
    areaScope: { keys: ['c-quiver'], docs: [], pathPrefixes: ['bigspin-app/quiver'] },
  });
  assert.deepEqual(byArea.groups.map(g => g.key), ['c-quiver']);

  const byPathAlias = idx.search('path:bigspin-app/quiver cal', {
    pathAliases: [{ root: '/mnt/fast/bigspin/wt-q', mountRel: 'bigspin-app' }],
  });
  assert.deepEqual(byPathAlias.groups.map(g => g.key), ['c-quiver']);

  const touchedMap = idx.touchedPathsByProject('bigspin');
  assert.equal(touchedMap.get('c-quiver').includes('/mnt/fast/bigspin/wt-q/quiver/cal.ts'), true);
});

test('Monorepo #4, #7, #8, #15, #17, #21: hands/files.js, person-ops worktrees, area-first memory, and link handoff', async t => {
  const dir = await mkTmp('ch-mono-hands-');
  const projectsDir = path.join(dir, 'Projects');
  const umbrella = path.join(projectsDir, 'bigspin');
  const appRepo = path.join(umbrella, 'bigspin-app');
  const quiverDir = path.join(appRepo, 'quiver');
  const wtBase = path.join(dir, 'fast-wt');
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));

  await fsp.mkdir(path.join(quiverDir, 'src'), { recursive: true });
  await fsp.mkdir(path.join(appRepo, 'src', 'models'), { recursive: true });
  await fsp.mkdir(path.join(appRepo, 'dspy-service'), { recursive: true });
  await fsp.mkdir(wtBase, { recursive: true });

  // Umbrella git repo ignoring nested bigspin-app
  git(umbrella, ['init', '-b', 'main']);
  await fsp.writeFile(path.join(umbrella, '.gitignore'), 'bigspin-app/\n');
  await fsp.writeFile(path.join(umbrella, 'README.md'), '# Bigspin umbrella\n');
  git(umbrella, ['add', '.']);
  git(umbrella, ['commit', '-m', 'umbrella init']);

  // Nested app git repo with AGENTS.md at both root & quiver, polyglot packages, and ignored noise
  git(appRepo, ['init', '-b', 'main']);
  await fsp.writeFile(path.join(appRepo, '.gitignore'), '.next/\n');
  await fsp.writeFile(path.join(appRepo, 'AGENTS.md'), '# App-wide rules\nUse pnpm.\n');
  await fsp.writeFile(path.join(quiverDir, 'AGENTS.md'), '# Quiver rules\nKeep queries fast.\n');
  await fsp.writeFile(path.join(quiverDir, 'package.json'), '{"name":"quiver"}');
  await fsp.writeFile(path.join(quiverDir, 'src', 'quiver.ts'), 'export const q = 1;\n');
  await fsp.writeFile(path.join(appRepo, 'src', 'models', 'Schema.ts'), 'export type Row = { id: string };\n');
  await fsp.writeFile(path.join(appRepo, 'dspy-service', 'pyproject.toml'), '[project]\nname="dspy"\n');
  await fsp.writeFile(path.join(appRepo, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
  git(appRepo, ['add', '.']);
  git(appRepo, ['commit', '-m', 'app init']);

  // #8: upward AGENTS.md walk from quiverDir collects quiver/AGENTS.md AND appRepo/AGENTS.md nearest-first!
  const mem = await handsFiles.loadProjectMemory(quiverDir, { ...process.env, HOME: dir }, { raw: true, skipHubNotes: true });
  assert.equal(mem.localRules.length, 2);
  assert.match(mem.localRules[0].text, /Quiver rules/);
  assert.match(mem.localRules[1].text, /App-wide rules/);

  // #15: listProjects discovers depth-1 nested git repo inside umbrella!
  const listed = await handsFiles.listProjects({ ...process.env, HOME: dir });
  const nested = listed.find(p => p.path === appRepo);
  assert.ok(nested, 'nested git repo bigspin-app discovered');
  assert.equal(nested.nestedRepo, true);

  // #4: repo-root searchFiles from quiverDir finds sibling Schema.ts AND boosts quiver files!
  const qHits = await handsFiles.searchFiles(quiverDir, 'quiver.ts', { scope: 'repo' });
  assert.equal(qHits[0].path, 'quiver/src/quiver.ts');
  assert.equal(qHits[0].inArea, true);
  const schemaHits = await handsFiles.searchFiles(quiverDir, 'Schema.ts', { scope: 'repo' });
  assert.equal(schemaHits.some(f => f.path === 'src/models/Schema.ts'), true);

  // #21: rich repo-root listDirectory detects packages and reports cwdRel
  const richList = await handsFiles.listDirectory(quiverDir, '', { scope: 'repo', rich: true });
  assert.equal(richList.root, appRepo);
  assert.equal(richList.cwdRel, 'quiver');
  assert.equal(richList.packages.some(p => p.rel === 'quiver' && p.kind === 'node'), true);
  assert.equal(richList.packages.some(p => p.rel === 'dspy-service' && p.kind === 'python'), true);

  // #21: gitDiff working + branch modes + package grouping + noisy collapse
  git(appRepo, ['checkout', '-b', 'feat/quiver-test']);
  await fsp.writeFile(path.join(quiverDir, 'src', 'quiver.ts'), 'export const q = 2;\n');
  await fsp.writeFile(path.join(appRepo, 'pnpm-lock.yaml'), 'lockfileVersion: 9.1\n');
  git(appRepo, ['add', 'quiver/src/quiver.ts', 'pnpm-lock.yaml']);
  git(appRepo, ['commit', '-m', 'branch change']);
  await fsp.writeFile(path.join(appRepo, 'src', 'models', 'Schema.ts'), 'export type Row = { id: string; v: number };\n');

  const workDiff = await handsFiles.gitDiff(quiverDir, { mode: 'working' });
  assert.equal(workDiff.branch, 'feat/quiver-test');
  assert.equal(workDiff.files.some(f => f.path === 'src/models/Schema.ts'), true);

  const branchDiff = await handsFiles.gitDiff(quiverDir, { mode: 'branch' });
  assert.equal(branchDiff.baseRef, 'main');
  const qFile = branchDiff.files.find(f => f.path === 'quiver/src/quiver.ts');
  const lockFile = branchDiff.files.find(f => f.path === 'pnpm-lock.yaml');
  assert.ok(qFile && qFile.pkg === 'quiver' && !qFile.noisy);
  assert.ok(lockFile && lockFile.noisy === true);
  assert.match(branchDiff.diff, /export const q = 2/);
  assert.doesNotMatch(branchDiff.diff, /lockfileVersion: 9\.1/, 'noisy lockfile omitted from default combined diff');

  // #17 & #19: person-ops worktree lifecycle + git.listFiles + project.packages
  const gitList = await runPersonOp('git.listFiles', appRepo, 'quiver');
  assert.equal(gitList.includes('quiver/src/quiver.ts'), true);
  const pkgs = await runPersonOp('project.packages', umbrella);
  assert.equal(pkgs.some(p => p.rel === 'bigspin-app'), true);
  assert.equal(pkgs.some(p => p.rel === 'bigspin-app/quiver'), true);

  const wtPath = path.join(wtBase, 'wt-quiver-feat');
  await runPersonOp('git.worktreeCreate', appRepo, { destPath: wtPath, branch: 'feat/wt-check', newBranch: true });
  const wtList = await runPersonOp('git.worktreeStatus', appRepo);
  assert.equal(wtList.some(w => w.path === wtPath && w.branch === 'feat/wt-check'), true);
  await runPersonOp('git.worktreeRemove', appRepo, wtPath, { force: true });
  const wtAfter = await runPersonOp('git.worktreeStatus', appRepo);
  assert.equal(wtAfter.some(w => w.path === wtPath), false);

  // #7: assembleProjectMemory places areaDocs ahead of parent project docs and preserves them under re-budgeting
  const assembled = assembleProjectMemory({
    projectName: 'bigspin',
    areaName: 'bigspin-app/quiver',
    areaDocs: [{ kind: 'overview', text: 'Quiver is the workflow runtime.' }],
    hubDocs: [{ kind: 'overview', text: 'Bigspin is the whole company monorepo.' }],
    localRules: mem.localRules,
    budgetChars: 10000,
  });
  assert.equal(assembled.label, 'Project Memory · bigspin / bigspin-app/quiver');
  assert.ok(assembled.text.indexOf('Quiver is the workflow runtime.') < assembled.text.indexOf('Bigspin is the whole company monorepo.'));
  const refit = fitProjectMemoryPart({ kind: 'project-memory', text: assembled.text }, 8000);
  assert.match(refit.text, /Quiver is the workflow runtime/);

  // #4: link-mode file part renders compactly without body text (both prompt & handoff)
  const handoff = buildHandoffContext([
    { id: 'u1', kind: 'user', text: 'Check this', parts: [{ kind: 'file', mode: 'link', path: 'quiver/src/quiver.ts', text: '' }] },
    { id: 'a1', kind: 'assistant', text: 'Done.' },
  ]);
  assert.match(handoff.turns[0].text, /Linked File: quiver\/src\/quiver\.ts/);
  const rendered = renderUserPartsIntoPrompt('Check this', [{ kind: 'file', mode: 'link', path: 'quiver/src/quiver.ts' }]);
  assert.match(rendered, /<attached_file path="quiver\/src\/quiver\.ts" mode="link">/);
});

test('v2 Context Finder & Workspace Resolve (#1, #2, #7, #9, #16): v1-bridge materializes contextItems, strips placeholders, resolves canonical project/area, and persists focusArea', async t => {
  const dir = await mkTmp('ch-v2-ctx-');
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));

  const capturedContextCalls = [];

  const bridge = createV2Bridge({
    dbPath: path.join(dir, 'notebook.db'),
    appDir: path.join(__dirname, '..'),
    createHost: () => ({
      async call(op) {
        if (op === 'discover') return [{ agentId: 'pi', account: 'default', accountLabel: 'Pi', available: true, models: [{ id: 'mock-m', label: 'Mock' }] }];
        if (op === 'projectMemory') return { projectName: 'bigspin', localRules: [], hubDocs: [] };
        if (op === 'runStart') return { ok: true };
        return {};
      },
      stop() {},
    }),
    principalFor: () => ({ user: { id: 'owner' }, walls: null }),
    getAttachedContextParts: async (key, _identity, explicitItems) => {
      capturedContextCalls.push({ key, explicitItems });
      if (!explicitItems || !explicitItems.length) return [];
      return [{
        id: 'v1_attached_ctx',
        kind: 'context-bundle',
        label: `Attached context (${explicitItems.length})`,
        text: `# Chattering attached context\n\nIncluded ${explicitItems.map(i => i.title || i.key || i.kind).join(', ')}`,
      }];
    },
    loadSharedProjectMemory: async (_identity, { projectId, area }) => ({
      projectName: projectId || 'bigspin',
      areaName: area || 'bigspin-app/quiver',
      areaDocs: [{ kind: 'overview', text: 'Area Quiver Overview Content' }],
      docs: [{ kind: 'overview', text: 'Parent Bigspin Overview Content' }],
    }),
    resolveWorkspaceContext: async (_identity, cwd) => ({
      cwd,
      project: 'bigspin',
      projectRoot: '/home/maxime/Projects/bigspin',
      area: 'bigspin-app/quiver',
      areas: [{ rel: 'bigspin-app/quiver', title: 'Quiver', paths: ['bigspin-app/quiver'] }],
      repoRoot: '/home/maxime/Projects/bigspin/bigspin-app',
      mainRoot: '/home/maxime/Projects/bigspin/bigspin-app',
      branch: 'main',
      worktrees: [],
      worktreeBaseDir: '/mnt/fast/bigspin',
    }),
    resolveProjectName: () => 'bigspin',
  });
  t.after(() => bridge.close());

  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    bridge.handleRequest(req, res, u, { user: { id: 'owner', role: 'owner' }, tier: 'owner' });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.address().port}`;
  const reqJson = async (p, opts = {}) => {
    const r = await fetch(base + p, {
      method: opts.method || 'GET',
      headers: opts.body ? { 'Content-Type': 'application/json' } : {},
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    return { status: r.status, body: await r.json() };
  };

  // #16: /api/v2/projects/resolve resolves subfolder quiver -> canonical project 'bigspin' + area 'bigspin-app/quiver'
  const resolved = await reqJson('/api/v2/projects/resolve?cwd=' + encodeURIComponent('/home/maxime/Projects/bigspin/bigspin-app/quiver'));
  assert.equal(resolved.status, 200);
  assert.equal(resolved.body.project, 'bigspin');
  assert.equal(resolved.body.area, 'bigspin-app/quiver');

  // #7: /api/v2/projects/memory loads areaDocs ahead of parent project docs
  const memRes = await reqJson('/api/v2/projects/memory?cwd=' + encodeURIComponent('/home/maxime/Projects/bigspin/bigspin-app/quiver') + '&area=' + encodeURIComponent('bigspin-app/quiver'));
  assert.equal(memRes.status, 200);
  assert.match(memRes.body.memory.label, /bigspin \/ bigspin-app\/quiver/);
  assert.ok(memRes.body.memory.text.indexOf('Area Quiver Overview Content') < memRes.body.memory.text.indexOf('Parent Bigspin Overview Content'));

  // #9: POST + PATCH persist focusArea independently of cwd
  const created = await reqJson('/api/v2/conversations', {
    method: 'POST',
    body: {
      title: 'Quiver worktree task',
      cwd: '/mnt/fast/bigspin/wt-1',
      projectId: 'bigspin',
      focusArea: 'bigspin-app/quiver',
    },
  });
  assert.equal(created.status, 201);
  const convId = created.body.conversation.id;
  assert.equal(created.body.conversation.meta.focusArea, 'bigspin-app/quiver');

  const patched = await reqJson(`/api/v2/conversations/${encodeURIComponent(convId)}`, {
    method: 'PATCH',
    body: { focusArea: 'bullseye' },
  });
  assert.equal(patched.status, 200);
  assert.equal(patched.body.conversation.meta.focusArea, 'bullseye');

  // #1: Sending with context-ref placeholder + contextItems strips placeholder & materializes real context-bundle!
  const sent = await reqJson(`/api/v2/conversations/${encodeURIComponent(convId)}/send`, {
    method: 'POST',
    body: {
      text: 'Summarize prior architecture discussion',
      parts: [
        { id: 'cfref_1', kind: 'context-ref', label: 'Prior chat', text: '' },
        { id: 'file_1', kind: 'file', mode: 'link', path: 'quiver/src/quiver.ts', text: '' },
      ],
      contextItems: [{ type: 'chat', key: 'pi:prior-1', title: 'Prior architecture chat', depth: 'summary' }],
      targets: [{ agentId: 'pi', accountId: 'default', modelId: 'mock-m' }],
    },
  });
  assert.equal(sent.status, 200);
  assert.equal(capturedContextCalls.length, 1);
  assert.equal(capturedContextCalls[0].key, 'v2:' + convId);
  assert.equal(capturedContextCalls[0].explicitItems[0].key, 'pi:prior-1');

  // Check stored user node in MasterNotebook: NO empty context-ref, YES real context-bundle + linked file!
  const snap = bridge.notebook.getConversationSnapshot(convId);
  const userNode = snap.nodes.find(n => n.kind === 'user');
  assert.ok(userNode, 'user node created');
  assert.equal(userNode.parts.some(p => p.kind === 'context-ref'), false, 'empty placeholder stripped');
  const bundle = userNode.parts.find(p => p.kind === 'context-bundle');
  assert.ok(bundle && bundle.text.includes('Prior architecture chat'), 'real non-empty context-bundle materialized');
  const linkPart = userNode.parts.find(p => p.kind === 'file' && p.mode === 'link');
  assert.ok(linkPart && linkPart.path === 'quiver/src/quiver.ts', 'link-mode file part preserved');
});
