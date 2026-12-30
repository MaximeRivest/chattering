'use strict';
// Tests for the v2 @ File & Folder Navigator, fuzzy autocomplete, and batch
// context dumping (both Hands backend + pure UI helpers + real Chromium E2E).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const handsFiles = require('../hands/files.js');
const { MasterNotebook } = require('../brain/notebook.js');
const { AgentCoordinator } = require('../brain/coordinator.js');
const { createV2Server } = require('../brain/server.js');
const { makeAdapterDescriptor, capabilitySupported } = require('../protocol/schema.js');
const { chromiumBinary, chromiumAvailable, CHROMIUM_TEST_FLAGS } = require('../../test/helpers/chromium.js');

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

async function createSampleRepo(t) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ch2-mention-repo-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));

  await fsp.mkdir(path.join(dir, 'src', 'ui'), { recursive: true });
  await fsp.mkdir(path.join(dir, 'src', 'core'), { recursive: true });
  await fsp.mkdir(path.join(dir, 'docs'), { recursive: true });

  git(dir, ['init', '-b', 'main']);
  await fsp.writeFile(path.join(dir, 'README.md'), '# Sample Repo\n');
  await fsp.writeFile(path.join(dir, 'package-lock.json'), '{"lockfileVersion":3}\n');
  await fsp.writeFile(path.join(dir, 'src', 'index.js'), 'export * from "./ui/composer.js";\n');
  await fsp.writeFile(path.join(dir, 'src', 'ui', 'composer.js'), 'export function compose() { return "compose"; }\n');
  await fsp.writeFile(path.join(dir, 'src', 'ui', 'composer-helper.js'), 'export const helper = 1;\n');
  await fsp.writeFile(path.join(dir, 'src', 'ui', 'styles.css'), '.box { display: flex; }\n');
  await fsp.writeFile(path.join(dir, 'src', 'ui', 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
  await fsp.writeFile(path.join(dir, 'src', 'core', 'engine.js'), 'export function runEngine() { return 42; }\n');
  await fsp.writeFile(path.join(dir, 'src', 'core', 'router.js'), 'export function route() { return "/"; }\n');
  await fsp.writeFile(path.join(dir, 'docs', 'guide.md'), '# Architecture Guide\n');

  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'init']);

  // Create one modified file and one untracked coding file for git status testing.
  await fsp.writeFile(path.join(dir, 'src', 'core', 'engine.js'), 'export function runEngine() { return 99; }\n');
  await fsp.writeFile(path.join(dir, 'src', 'ui', 'gamma.js'), 'export const gamma = "fresh";\n');
  handsFiles.invalidateRepoCache(dir);
  return dir;
}

test('v2/hands/files.js: searchFilesRich browse, scoped folder + subfolders, fuzzy ranking, modified filter, and readWorkspaceBatch', async t => {
  const repo = await createSampleRepo(t);

  // 1. Empty query -> browse root (folders first, then files, with modified counts & file sizes)
  const rootBrowse = await handsFiles.searchFiles(repo, '', { rich: true, scope: 'repo' });
  assert.equal(rootBrowse.mode, 'browse');
  assert.equal(rootBrowse.dir, '');
  assert.equal(rootBrowse.parentDir, null);
  assert.equal(rootBrowse.modifiedCount, 2);
  const firstDirIdx = rootBrowse.items.findIndex(x => x.type === 'dir');
  const firstFileIdx = rootBrowse.items.findIndex(x => x.type === 'file');
  assert.ok(firstDirIdx >= 0 && firstFileIdx > firstDirIdx, 'folders appear before files in browse mode');
  const srcDir = rootBrowse.items.find(x => x.type === 'dir' && x.path === 'src');
  assert.ok(srcDir, 'src folder listed');
  assert.equal(srcDir.hasModified, true, 'src folder shows hasModified indicator');
  assert.ok(srcDir.fileCount >= 6);

  // 2. Trailing slash -> browse inside src/ui/
  const uiBrowse = await handsFiles.searchFiles(repo, 'src/ui/', { rich: true, scope: 'repo' });
  assert.equal(uiBrowse.mode, 'browse');
  assert.equal(uiBrowse.dir, 'src/ui');
  assert.equal(uiBrowse.parentDir, 'src');
  const compEntry = uiBrowse.items.find(x => x.path === 'src/ui/composer.js');
  const pngEntry = uiBrowse.items.find(x => x.path === 'src/ui/logo.png');
  const gammaEntry = uiBrowse.items.find(x => x.path === 'src/ui/gamma.js');
  assert.ok(compEntry && compEntry.size > 0 && compEntry.estTokens > 0);
  assert.ok(pngEntry && pngEntry.binary === true);
  assert.ok(gammaEntry && gammaEntry.gitStatus === '?');

  // 3. Scoped folder + tail -> immediate children in `items` + deeper descendants in `subItems` with path-relative hl!
  const scoped = await handsFiles.searchFiles(repo, 'src/comp', { rich: true, scope: 'repo' });
  assert.equal(scoped.mode, 'scoped');
  assert.equal(scoped.dir, 'src');
  assert.equal(scoped.items.length, 0, 'no direct child of src/ matches comp');
  assert.ok(scoped.subItems.some(x => x.path === 'src/ui/composer.js'), 'deeper descendant composer.js surfaced in subItems');
  const compSub = scoped.subItems.find(x => x.path === 'src/ui/composer.js');
  assert.ok(Array.isArray(compSub.hl) && compSub.hl.length >= 4);
  for (const idx of compSub.hl) {
    assert.ok(idx >= 'src/'.length && idx < compSub.path.length, 'hl indices are relative to full item.path');
  }

  // 4. Repo-wide fuzzy autocomplete -> finds both folders AND files, stem exact wins, fuzzy shorthand `@ui/comp` works!
  const stemHits = await handsFiles.searchFiles(repo, 'composer', { rich: true, scope: 'repo' });
  assert.equal(stemHits.mode, 'search');
  assert.equal(stemHits.items[0].path, 'src/ui/composer.js', 'exact stem composer.js beats composer-helper.js');

  const folderHits = await handsFiles.searchFiles(repo, 'core', { rich: true, scope: 'repo' });
  assert.ok(folderHits.items.some(x => x.type === 'dir' && x.path === 'src/core'), 'repo-wide search surfaces matching folders');

  const fuzzySlash = await handsFiles.searchFiles(repo, 'ui/comp', { rich: true, scope: 'repo' });
  assert.equal(fuzzySlash.mode, 'search', 'non-existent folder prefix falls back to repo-wide fuzzy path search');
  assert.equal(fuzzySlash.items[0].path, 'src/ui/composer.js');

  // 5. Subdirectory cwd defaults browse to cwdRel, and ../ climbs safely inside repo root!
  const subCwd = path.join(repo, 'src', 'core');
  const subBrowse = await handsFiles.searchFiles(subCwd, '', { rich: true, scope: 'repo' });
  assert.equal(subBrowse.dir, 'src/core');
  assert.equal(subBrowse.parentDir, 'src');
  const dotDot = await handsFiles.searchFiles(subCwd, '../ui/', { rich: true, scope: 'repo' });
  assert.equal(dotDot.dir, 'src/ui');

  // 6. Modified filter tab
  const modRes = await handsFiles.searchFiles(repo, '', { rich: true, scope: 'repo', filter: 'modified' });
  assert.equal(modRes.mode, 'modified');
  assert.deepEqual(modRes.items.map(x => x.path).sort(), ['src/core/engine.js', 'src/ui/gamma.js']);

  // 7. Batch folder read skips binary logo.png honestly and returns all coding files
  const batchDir = await handsFiles.readWorkspaceBatch(repo, { dir: 'src/ui' }, { scope: 'repo' });
  assert.deepEqual(
    batchDir.files.map(f => f.path).sort(),
    ['src/ui/composer-helper.js', 'src/ui/composer.js', 'src/ui/gamma.js', 'src/ui/styles.css']
  );
  assert.ok(batchDir.skipped.some(s => s.path === 'src/ui/logo.png' && s.reason === 'binary'), 'binary file reported in skipped');
  assert.ok(batchDir.totalEstTokens > 0);

  // 8. Batch modified read
  const batchMod = await handsFiles.readWorkspaceBatch(repo, { modified: true }, { scope: 'repo' });
  assert.deepEqual(batchMod.files.map(f => f.path).sort(), ['src/core/engine.js', 'src/ui/gamma.js']);

  // 8b. Recursive folder dump (`src/` including `src/core` and `src/ui`, skipping binary `logo.png`)
  const srcBrowse = await handsFiles.searchFiles(repo, 'src/', { rich: true, scope: 'repo' });
  assert.equal(srcBrowse.dirTotalCodeCount, 7, 'src/ reports all 7 recursive coding files');
  const batchRec = await handsFiles.readWorkspaceBatch(repo, { dir: 'src', recursive: true }, { scope: 'repo' });
  assert.equal(batchRec.files.length, 7);
  assert.ok(batchRec.files.some(f => f.path === 'src/core/engine.js') && batchRec.files.some(f => f.path === 'src/ui/composer.js'));

  // 8c. Glob & extension pattern matching (`src/**/*.js`, `src/ui/*.css`, `*.{css,md}`)
  const globRec = await handsFiles.searchFiles(repo, 'src/**/*.js', { rich: true, scope: 'repo' });
  assert.equal(globRec.mode, 'pattern');
  assert.equal(globRec.patternKind, 'glob');
  assert.equal(globRec.dir, 'src');
  assert.equal(globRec.attachablePaths.length, 6);
  assert.ok(globRec.attachablePaths.includes('src/index.js') && globRec.attachablePaths.includes('src/ui/composer.js'));
  assert.ok(!globRec.attachablePaths.includes('src/ui/styles.css'));

  const globBrace = await handsFiles.searchFiles(repo, 'src/ui/*.{css,js}', { rich: true, scope: 'repo' });
  assert.equal(globBrace.mode, 'pattern');
  assert.equal(globBrace.attachablePaths.length, 4);

  // 8d. Regex pattern matching (`src/~engine|gamma` and graceful invalid regex)
  const rxHits = await handsFiles.searchFiles(repo, 'src/~engine|gamma', { rich: true, scope: 'repo' });
  assert.equal(rxHits.mode, 'pattern');
  assert.equal(rxHits.patternKind, 'regex');
  assert.deepEqual(rxHits.attachablePaths.sort(), ['src/core/engine.js', 'src/ui/gamma.js']);

  const rxBad = await handsFiles.searchFiles(repo, 'src/~[unclosed', { rich: true, scope: 'repo' });
  assert.equal(rxBad.mode, 'pattern');
  assert.equal(rxBad.patternInvalid, true);
  assert.equal(rxBad.items.length, 0);

  // 9. Path traversal outside repo rejected cleanly
  await assert.rejects(
    () => handsFiles.readWorkspaceBatch(repo, { dir: '../../etc' }, { scope: 'repo' }),
    err => err && err.status === 403
  );
});

test('v2/ui/composer.js pure helpers: mentionQueryAt and renderHighlightedSlice', async () => {
  const mod = await import(pathToFileURL(path.join(__dirname, '../ui/composer.js')).href);
  const { mentionQueryAt, renderHighlightedSlice, formatMentionPathToken } = mod;

  assert.deepEqual(mentionQueryAt('@', 1, 1), { start: 0, end: 1, query: '', quoted: false });
  assert.deepEqual(mentionQueryAt('Explain @src/ui/composer.js', 27, 27), { start: 8, end: 27, query: 'src/ui/composer.js', quoted: false });
  assert.deepEqual(mentionQueryAt('(see @a.js', 10, 10), { start: 5, end: 10, query: 'a.js', quoted: false });
  assert.equal(mentionQueryAt('user@example.com', 16, 16), null, 'ignores email addresses');
  assert.equal(mentionQueryAt('@foo', 1, 3), null, 'ignores non-collapsed selection');

  // Long path > 60 chars still works!
  const longPath = 'packages/frontend/src/components/ConversationTimeline/very-long-component-name.tsx';
  assert.deepEqual(mentionQueryAt('@' + longPath, longPath.length + 1, longPath.length + 1), {
    start: 0,
    end: longPath.length + 1,
    query: longPath,
    quoted: false,
  });

  // Quoted path with spaces
  assert.deepEqual(mentionQueryAt('@"my folder/a b.js', 18, 18), {
    start: 0,
    end: 18,
    query: 'my folder/a b.js',
    quoted: true,
  });

  assert.equal(formatMentionPathToken('src/ui', true), '@src/ui/');
  assert.equal(formatMentionPathToken('my folder/ui', true), '@"my folder/ui/');

  // Highlighting groups adjacent indices and escapes HTML safely
  assert.equal(
    renderHighlightedSlice('composer.js', [6, 7, 8, 9], 6),
    '<mark class="mention-hl">comp</mark>oser.js'
  );
  assert.equal(
    renderHighlightedSlice('<a&b>', [1, 3], 0),
    '&lt;<mark class="mention-hl">a</mark>&amp;<mark class="mention-hl">b</mark>&gt;'
  );
});

const skipBrowser = !chromiumAvailable() ? 'Chromium is required for browser E2E test' : false;

async function launchCdpPage(t, url) {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch2-mention-chrome-'));
  t.after(() => fs.rmSync(userDataDir, { recursive: true, force: true }));

  const proc = spawn(chromiumBinary(), [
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

  const list = await (await fetch(wsUrl.replace(/^ws:/, 'http:').replace(/\/devtools\/browser\/.*$/, '/json/list'))).json();
  const target = list.find(x => x.type === 'page') || list[0];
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

  const waitFor = async (expr, label, timeoutMs = 10000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const val = await evalJs(`Boolean(${expr})`);
      if (val) return true;
      await new Promise(r => setTimeout(r, 50));
    }
    throw new Error(`Timed out waiting for: ${label}`);
  };

  return { evalJs, waitFor, pageErrors };
}

test('Real Chromium E2E: @ folder navigation, Backspace up, Tab multi-file attach, fuzzy highlight, folder batch dump, and full context delivery', { skip: skipBrowser, timeout: 60000 }, async t => {
  const repo = await createSampleRepo(t);
  const nb = new MasterNotebook(':memory:');
  t.after(() => nb.close());

  const sentPrompts = [];
  const realHands = {
    async call(op, args) {
      if (op === 'discover') {
        return [
          makeAdapterDescriptor({
            id: 'pi', name: 'Pi', maker: 'Local', available: true,
            models: [{ id: 'mock-coder', label: 'Mock Coder', efforts: ['low', 'medium', 'high'] }],
            capabilities: { look: capabilitySupported(), ask: capabilitySupported(), full: capabilitySupported() },
          }),
        ];
      }
      if (op === 'projectsList') return [{ id: 'sample-repo', name: 'sample-repo', path: repo, isGit: true, hasMemory: false, mtimeMs: Date.now() }];
      if (op === 'projectMemory') return null;
      if (op === 'filesList') return handsFiles.listDirectory(...args);
      if (op === 'filesSearch') return handsFiles.searchFiles(...args);
      if (op === 'filesRead') return handsFiles.readWorkspaceFile(...args);
      if (op === 'filesReadBatch') return handsFiles.readWorkspaceBatch(...args);
      if (op === 'gitDiff') return handsFiles.gitDiff(...args);
      return null;
    },
    async startRun(spec, handlers) {
      sentPrompts.push(spec.promptText || '');
      setTimeout(() => {
        handlers.onEvent({ kind: 'text_delta', delta: 'Got all attached files!' });
        handlers.onDone({ status: 'completed', nativeSessionId: 'pi-1', text: 'Got all attached files!' });
      }, 30);
      return { started: true, runId: spec.runId };
    },
  };

  const coordinator = new AgentCoordinator({ notebook: nb, hands: realHands });
  const srv = createV2Server({ notebook: nb, coordinator, hands: realHands });
  await new Promise(r => srv.server.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const url = `http://127.0.0.1:${srv.server.address().port}/`;

  const { evalJs, waitFor, pageErrors } = await launchCdpPage(t, url);
  await waitFor(`window.__chatteringV2 && window.__chatteringV2.store.wsState === 'live' && document.querySelectorAll('.proj-chip').length === 1`, 'app bootstrap');

  // Pick the sample repo project so cwd is set.
  await evalJs(`document.querySelector('.proj-chip').click()`);
  await waitFor(`window.__chatteringV2.store.draftCwd === ${JSON.stringify(repo)}`, 'project selected');

  const typeValue = async val => {
    await evalJs(`(() => {
      const ta = document.querySelector('.composer-textarea');
      ta.focus();
      ta.value = ${JSON.stringify(val)};
      ta.selectionStart = ta.selectionEnd = ta.value.length;
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
  };
  const pressKey = async (key, extra = {}) => {
    await evalJs(`(() => {
      const ta = document.querySelector('.composer-textarea');
      ta.focus();
      ta.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles: true, cancelable: true, ...${JSON.stringify(extra)} }));
    })()`);
  };

  // 1. Typing `@` opens folder browse mode showing `docs/` and `src/` folders + Modified (2) pill!
  await typeValue('@');
  await waitFor(`document.querySelector('.mention-popover:not([hidden]) [data-mention-dir="src"]')`, '@ opens browse view with src/');
  const modPillText = await evalJs(`document.querySelector('[data-mention-filter="modified"]')?.textContent?.trim()`);
  assert.equal(modPillText, 'Modified (2)');

  // 2. Navigate down to `src/` and press Enter -> descends to `@src/` with `core/` and `ui/` + `..` up row!
  await evalJs(`(() => {
    const btn = document.querySelector('[data-mention-dir="src"]');
    btn.click();
  })()`);
  await waitFor(`document.querySelector('.composer-textarea').value === '@src/' && document.querySelector('[data-mention-dir="src/ui"]')`, 'descended into @src/');
  assert.equal(await evalJs(`Boolean(document.querySelector('[data-mention-up]'))`), true, 'shows .. parent row');

  // 3. Press Backspace on `@src/` -> pops cleanly back up to `@`!
  await pressKey('Backspace');
  await waitFor(`document.querySelector('.composer-textarea').value === '@' && document.querySelector('[data-mention-dir="docs"]')`, 'Backspace on @src/ stepped up to root');

  // 4. Descend into `@src/core/` and use `Tab` twice to attach BOTH `engine.js` and `router.js` without closing popover!
  await typeValue('@src/core/');
  await waitFor(`document.querySelector('[data-mention-path="src/core/engine.js"]')`, 'src/core/ listed');
  await pressKey('Tab');
  await waitFor(`document.querySelectorAll('.composer-chips .ctx-chip').length === 1`, 'first Tab attached engine.js');
  assert.equal(await evalJs(`!document.querySelector('.mention-popover').hidden`), true, 'popover stays open after Tab');
  await pressKey('Tab');
  await waitFor(`document.querySelectorAll('.composer-chips .ctx-chip').length === 2`, 'second Tab attached router.js');
  const sumText = await evalJs(`document.querySelector('.mention-attached-sum')?.textContent?.trim()`);
  assert.match(sumText, /^2 files/);

  // 5. Press Space right after Tab-toggling -> strips leftover `@src/core/` and closes popover cleanly!
  await pressKey(' ');
  await waitFor(`document.querySelector('.mention-popover').hidden`, 'Space finished picking and closed popover');
  assert.equal(await evalJs(`document.querySelector('.composer-textarea').value`), '');

  // 6. Fuzzy autocomplete across repo with `<mark class="mention-hl">` highlight + Enter attaches `src/ui/composer.js`!
  await typeValue('Explain these files @ui/comp');
  await waitFor(`document.querySelector('.mention-popover:not([hidden]) [data-mention-path="src/ui/composer.js"] .mention-hl')`, 'fuzzy @ui/comp highlights src/ui/composer.js');
  await pressKey('Enter');
  await waitFor(`document.querySelector('.mention-popover').hidden && document.querySelectorAll('.composer-chips .ctx-chip').length === 3`, 'Enter attached 3rd file and closed');
  assert.equal(await evalJs(`document.querySelector('.composer-textarea').value`), 'Explain these files ');

  // 7. Folder `+ N` batch dump on `src/ui` attaches the remaining coding files while skipping binary `logo.png`!
  await typeValue('Explain these files @src/');
  await waitFor(`document.querySelector('[data-mention-add-dir="src/ui"]')`, '+ N folder dump button visible on src/ui');
  await evalJs(`document.querySelector('[data-mention-add-dir="src/ui"]').click()`);
  await waitFor(`document.querySelectorAll('.composer-chips .ctx-chip').length === 6`, 'folder dump added remaining 3 coding files (6 total)');
  await evalJs(`document.querySelector('[data-mention-done]').click()`);
  await waitFor(`document.querySelector('.mention-popover').hidden`, 'Done button closed popover and cleaned trigger');

  // 8. Verify glob pattern `@src/**/*.js` -> `+ all (6)` and recursive folder `+ all` inside `@src/`!
  await typeValue('Explain these files @src/**/*.js');
  await waitFor(`document.querySelector('[data-mention-attach-pattern]')?.textContent?.includes('+ all (6)')`, 'glob pattern shows + all (6)');
  await typeValue('Explain these files @src/');
  await waitFor(`document.querySelector('[data-mention-attach-dir-recursive="src"]')?.textContent?.includes('+ all (7)')`, 'folder browse shows recursive + all (7)');

  // 8b. Verify Modified pill -> + all and E-Ink theme layout before sending!
  await typeValue('Explain these files @');
  await waitFor(`document.querySelector('[data-mention-filter="modified"]')`, 'Modified pill visible');
  await evalJs(`document.querySelector('[data-mention-filter="modified"]').click()`);
  await waitFor(`document.querySelector('[data-mention-attach-modified]')`, 'Modified view shows + all');
  await evalJs(`document.documentElement.dataset.theme = 'eink'`);
  const popRect = await evalJs(`(() => {
    const r = document.querySelector('.mention-popover').getBoundingClientRect();
    return { w: r.width, h: r.height, left: r.left, top: r.top };
  })()`);
  assert.ok(popRect.w >= 320 && popRect.h >= 100 && popRect.top >= 0, 'mention popover has spacious readable geometry in e-ink mode');
  await evalJs(`document.documentElement.dataset.theme = ''`);
  await evalJs(`document.querySelector('[data-mention-done]').click()`);
  await waitFor(`document.querySelector('.mention-popover').hidden`, 'Done closed after Modified check');

  // 9. Submit message -> verify the agent receives ALL 6 coding files inlined in `<attached_file>` on turn 1!
  await evalJs(`document.querySelector('[data-send-btn]').click()`);
  await waitFor(`document.querySelector('.answer-card')?.textContent.includes('Got all attached files!')`, 'assistant replied');

  assert.equal(sentPrompts.length, 1);
  const prompt = sentPrompts[0];
  for (const expected of ['src/core/engine.js', 'src/core/router.js', 'src/ui/composer.js', 'src/ui/composer-helper.js', 'src/ui/gamma.js', 'src/ui/styles.css']) {
    assert.ok(prompt.includes(`<attached_file path="${expected}">`), `prompt includes full content of ${expected}`);
  }
  assert.ok(!prompt.includes('logo.png'), 'binary logo.png was never inlined');
  assert.ok(prompt.includes('runEngine() { return 99; }'), 'latest modified file contents delivered');
  assert.equal(pageErrors.length, 0, 'zero uncaught browser exceptions: ' + pageErrors.join('; '));
});
