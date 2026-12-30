'use strict';
// Tests for notebook-inspector.js and POST /api/doc/inspect against real rat
// Python and R kernels: structured tables (sort, filter, colFilter, paging,
// column stats), arrays (stats + N-D slice), lazy trees, JSON strings, safe
// path enforcement (no arbitrary calls), and zero namespace pollution.
const { registerConsole, consoleFetch: fetch } = require('./helpers/console-fetch.js');
const TEST_TOKEN = 'test-install-token';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const inspector = require('../notebook-inspector.js');
const explorer = require('../notebook-explorer.js');

const root = path.join(__dirname, '..');
const ratInstalled = !spawnSync('rat', ['version']).error;
const ratHelp = args => String(spawnSync('rat', [...args, '--help'], { encoding: 'utf8' }).stdout || '');
const haveRat = ratInstalled && /--doc\b/.test(ratHelp(['run']));
const haveR = haveRat && spawnSync('Rscript', ['-e', 'library(jsonlite)'], { stdio: 'ignore' }).status === 0;

test('normalizeRequest clamps paging bounds and rejects multiline/empty expressions', () => {
  assert.ok(inspector.normalizeRequest({ expr: '' }).error);
  assert.ok(inspector.normalizeRequest({ expr: 'x\ny' }).error);
  const n = inspector.normalizeRequest({ expr: 'df', offset: -5, limit: 9999, colLimit: 500, sortDir: 'desc', sliceIndices: [2, -1] });
  assert.equal(n.expr, 'df');
  assert.equal(n.offset, 0);
  assert.equal(n.limit, 200);
  assert.equal(n.colLimit, 80);
  assert.equal(n.sortDir, 'desc');
  assert.deepEqual(n.sliceIndices, [2, 0]);
});

test('parseBreadcrumbs splits Python dotted/subscript paths and R $/:: paths cleanly', () => {
  assert.deepEqual(explorer.parseBreadcrumbs("cfg['models'][0].weights", 'py'), [
    { label: 'cfg', path: 'cfg' },
    { label: "['models']", path: "cfg['models']" },
    { label: '[0]', path: "cfg['models'][0]" },
    { label: '.weights', path: "cfg['models'][0].weights" },
  ]);
  assert.deepEqual(explorer.parseBreadcrumbs('my.df$score', 'r'), [
    { label: 'my.df', path: 'my.df' },
    { label: '$score', path: 'my.df$score' },
  ]);
});

async function bootServer(t) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'notebook-inspect-')));
  const agent = path.join(home, '.pi', 'agent');
  fs.mkdirSync(path.join(agent, 'sessions'), { recursive: true });
  const socket = net.createServer(); await new Promise(r => socket.listen(0, '127.0.0.1', r));
  const port = socket.address().port; await new Promise(r => socket.close(r));
  registerConsole(port, TEST_TOKEN);
  let log = '';
  const isolated = {
    ...require('./helpers/home-env.js').homeEnv(home),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'),
  };
  const server = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: {
      ...process.env, ...isolated,
      PORT: String(port), CHATTERING_TOKEN: TEST_TOKEN, CHATTERING_TLS_PORT: '0',
      CHATTERING_HOST: '127.0.0.1', CHATTERING_NO_WATCH: '1', CHATTERING_NO_LEDGER: '1',
      CHATTERING_CACHE_DIR: path.join(home, 'cache'),
      CHATTERING_CHECKPOINT_DIR: path.join(home, 'checkpoints'),
      CHATTERING_DELEGATION_ROOT: path.join(home, 'delegations'),
      PI_CODING_AGENT_DIR: agent, PI_AGENT_DIR: agent,
      RAT_NOTEBOOK_REQUIREMENTS: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', b => log += b);
  server.stderr.on('data', b => log += b);
  const base = 'http://127.0.0.1:' + port;
  let up = false;
  for (let i = 0; i < 200 && !up; i++) {
    try { const r = await fetch(base + '/health'); if (r.ok) up = true; } catch {}
    if (!up) await new Promise(r => setTimeout(r, 80));
    if (server.exitCode != null) break;
  }
  assert.ok(up, 'server did not start:\n' + log);
  t.after(async () => {
    spawnSync('rat', ['stop', '--all'], { env: { ...process.env, ...isolated }, stdio: 'ignore' });
    server.kill('SIGTERM');
    await new Promise(r => server.on('exit', r));
    await require('./helpers/cleanup.js').stopAndRemove(null, home);
  });
  const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then(r => r.json());
  return { base, post, home };
}

test('POST /api/doc/inspect: Python nested objects, safe-path guard, zero namespace pollution, and DataFrame/ndarray if installed', { timeout: 90000, skip: !haveRat && 'rat missing' }, async t => {
  const { post } = await bootServer(t);
  const repo = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'inspect-py-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  spawnSync('git', ['init', '-q'], { cwd: repo });
  const nb = path.join(repo, 'nb.md');
  fs.writeFileSync(nb, '# Inspect\n\n```python\nx = 1\n```\n');

  // 1. Stopped kernel: never starts one.
  const stopped = await post('/api/doc/inspect', { doc: nb, lang: 'py', expr: 'x' });
  assert.equal(stopped.running, false);
  assert.equal(stopped.found, false);

  // 2. Seed rich Python state & preserve `_`.
  const setup = await post('/api/doc/run-cell', {
    doc: nb, lang: 'python', runId: 's1',
    code: [
      'class Box:',
      '    def __init__(self):',
      '        self.lr = 0.003',
      '        self.layers = [16, 32, 64]',
      'cfg = {"name": "demo", "nested": {"alpha": 1, "beta": [10, 20, 30]}, "box": Box()}',
      'payload = \'{"ok": true, "items": [1, 2, 3]}\'',
      '4242',
    ].join('\n'),
  });
  assert.equal(setup.code, 0, setup.out);

  // 3. Dict inspection + nested subscript + object attribute drill-down.
  const cfg = await post('/api/doc/inspect', { doc: nb, lang: 'py', expr: 'cfg' });
  assert.equal(cfg.found, true, JSON.stringify(cfg));
  assert.equal(cfg.kind, 'mapping');
  assert.equal(cfg.children.total, 3);
  assert.ok(cfg.children.items.some(i => i.key === 'nested' && i.path === "cfg['nested']" && i.expandable));

  const sub = await post('/api/doc/inspect', { doc: nb, lang: 'py', expr: "cfg['nested']['beta'][1]" });
  assert.equal(sub.found, true);
  assert.equal(sub.kind, 'scalar');
  assert.equal(sub.repr, '20');

  const boxLr = await post('/api/doc/inspect', { doc: nb, lang: 'py', expr: "cfg['box'].lr" });
  assert.equal(boxLr.found, true);
  assert.equal(boxLr.repr, '0.003');

  // 4. JSON string auto-detected as kind === 'text' with isJson === true.
  const jsonStr = await post('/api/doc/inspect', { doc: nb, lang: 'py', expr: 'payload' });
  assert.equal(jsonStr.found, true);
  assert.equal(jsonStr.kind, 'text');
  assert.equal(jsonStr.text.isJson, true);

  // 5. Security: arbitrary function calls are rejected cleanly.
  const unsafe = await post('/api/doc/inspect', { doc: nb, lang: 'py', expr: '__import__("os").getpid()' });
  assert.equal(unsafe.found, false);
  assert.match(unsafe.error || '', /only variable paths/i);

  // 6. Namespace cleanliness: `_` is still 4242 and no `_d`/`_req`/`_ns` leaked.
  const checkClean = await post('/api/doc/run-cell', {
    doc: nb, lang: 'python', runId: 's2',
    code: 'import json; print(json.dumps({"underscore": _, "leaked": [k for k in globals() if k in ("_d", "_req", "_ns", "_SENTINEL")]}))',
  });
  assert.equal(checkClean.code, 0, checkClean.out);
  const cleanLine = checkClean.out.split('\n').find(l => l.trim().startsWith('{'));
  assert.deepEqual(JSON.parse(cleanLine), { underscore: 4242, leaked: [] });

  // 7. Optional Pandas DataFrame + NumPy 3D array check (if available in env).
  const checkLibs = await post('/api/doc/run-cell', {
    doc: nb, lang: 'python', runId: 's3',
    code: [
      'try:',
      '    import pandas as pd, numpy as np',
      '    df = pd.DataFrame({"region": ["East", "West", "North", "East"], "rev": [100.0, 500.0, 250.0, 300.0]})',
      '    cube = np.arange(24, dtype=np.float32).reshape(2, 3, 4)',
      '    print("HAVE_PANDAS_NUMPY")',
      'except Exception as e:',
      '    print("NO_LIBS", e)',
    ].join('\n'),
  });
  if (checkLibs.out.includes('HAVE_PANDAS_NUMPY')) {
    const dfSorted = await post('/api/doc/inspect', { doc: nb, lang: 'py', expr: 'df', sortCol: 'rev', sortDir: 'desc', limit: 2, offset: 0 });
    assert.equal(dfSorted.found, true);
    assert.equal(dfSorted.kind, 'table');
    assert.equal(dfSorted.table.totalRows, 4);
    assert.equal(dfSorted.table.rows.length, 2);
    assert.equal(dfSorted.table.rows[0].cells[0], 'West');
    assert.equal(dfSorted.table.rows[1].cells[0], 'East');

    const dfFiltered = await post('/api/doc/inspect', { doc: nb, lang: 'py', expr: 'df', filter: 'east' });
    assert.equal(dfFiltered.table.filteredRows, 2);

    const arr3d = await post('/api/doc/inspect', { doc: nb, lang: 'py', expr: 'cube', sliceIndices: [1] });
    assert.equal(arr3d.found, true);
    assert.equal(arr3d.kind, 'array');
    assert.deepEqual(arr3d.array.shape, [2, 3, 4]);
    assert.equal(arr3d.array.slice.rows[0][0], '12');
    assert.equal(arr3d.array.stats.min, '0');
    assert.equal(arr3d.array.stats.max, '23');
  }
});

test('POST /api/doc/inspect: R data.frame sorting, filtering, paging, matrix stats, and safe-path guard', { timeout: 90000, skip: !haveR && 'R + jsonlite missing' }, async t => {
  const { post } = await bootServer(t);
  const repo = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'inspect-r-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  spawnSync('git', ['init', '-q'], { cwd: repo });
  const nb = path.join(repo, 'r_nb.md');
  fs.writeFileSync(nb, '# R\n\n```r\nx <- 1\n```\n');

  const seed = await post('/api/doc/run-cell', {
    doc: nb, lang: 'r', runId: 'r1',
    code: [
      'sales <- data.frame(region = c("East", "West", "North", "East"), rev = c(100, 500, 250, 300), stringsAsFactors = FALSE)',
      'm <- matrix(1:6, nrow = 2, ncol = 3)',
      'nested <- list(meta = list(version = 2), df = sales)',
    ].join('\n'),
  });
  assert.equal(seed.code, 0, seed.out);

  const tbl = await post('/api/doc/inspect', { doc: nb, lang: 'r', expr: 'sales', sortCol: 'rev', sortDir: 'desc', limit: 2, offset: 0 });
  assert.equal(tbl.found, true, JSON.stringify(tbl));
  assert.equal(tbl.kind, 'table');
  assert.equal(tbl.table.totalRows, 4);
  assert.equal(tbl.table.rows[0].cells[0], 'West');
  assert.equal(tbl.table.rows[1].cells[0], 'East');

  const flt = await post('/api/doc/inspect', { doc: nb, lang: 'r', expr: 'sales', filter: 'north' });
  assert.equal(flt.table.filteredRows, 1);
  assert.equal(flt.table.rows[0].cells[0], 'North');

  const mat = await post('/api/doc/inspect', { doc: nb, lang: 'r', expr: 'm' });
  assert.equal(mat.found, true);
  assert.equal(mat.kind, 'array');
  assert.deepEqual(mat.array.shape, [2, 3]);
  assert.equal(mat.array.stats.min, '1');
  assert.equal(mat.array.stats.max, '6');

  const sub = await post('/api/doc/inspect', { doc: nb, lang: 'r', expr: 'nested$meta$version' });
  assert.equal(sub.found, true);
  assert.match(sub.summary, /2/);

  // Security: arbitrary R call rejected.
  const unsafe = await post('/api/doc/inspect', { doc: nb, lang: 'r', expr: 'Sys.getpid()' });
  assert.equal(unsafe.found, false);

  // Namespace untouched: only sales, m, nested exist.
  const lsCheck = await post('/api/doc/run-cell', { doc: nb, lang: 'r', runId: 'r2', code: 'cat(paste(sort(ls(all.names = TRUE)), collapse = ","))' });
  assert.equal(lsCheck.code, 0, lsCheck.out);
  assert.ok(lsCheck.out.includes('m,nested,sales'), 'unexpected globals in R: ' + lsCheck.out);
});

test('GET /api/doc/inspect/media & /api/doc/asset: in-memory audio WAV, heatmap PNG, Path ref, and nested-notebook ranged WAV', { timeout: 90000, skip: !haveRat && 'rat missing' }, async t => {
  const { base, post, home } = await bootServer(t);
  const repo = path.join(home, 'Projects', 'audio_repo');
  const sub = path.join(repo, 'tools', 'walkthrough');
  fs.mkdirSync(sub, { recursive: true });
  spawnSync('git', ['init', '-q'], { cwd: repo });
  const nb = path.join(sub, 'demo.md');
  fs.writeFileSync(nb, '# Audio Demo\n\n```python\nx = 1\n```\n');
  // Seed a session in `repo` and trigger rescan so `repo` is an indexed project.
  fs.writeFileSync(path.join(home, '.pi', 'agent', 'sessions', 'audio.jsonl'), JSON.stringify({ type: 'session', version: 3, id: 'audio', cwd: repo }) + '\n');
  await post('/api/rescan', {});

  const run = await post('/api/doc/run-cell', {
    doc: nb, lang: 'python', runId: 'm1',
    code: [
      'import os, math, wave, struct',
      'from pathlib import Path',
      `os.chdir(${JSON.stringify(repo)})`,
      'sr = 24000',
      'out_dir = Path("outputs")',
      'out_dir.mkdir(exist_ok=True)',
      'wav_path = out_dir / "tone.wav"',
      'samples = [int(round(0.4 * 32767 * math.sin(2 * math.pi * 440 * i / sr))) for i in range(4800)]',
      'with wave.open(str(wav_path), "wb") as wf:',
      '    wf.setnchannels(1); wf.setsampwidth(2); wf.setframerate(sr)',
      '    wf.writeframes(struct.pack("<" + "h" * len(samples), *samples))',
      'try:',
      '    import numpy as np',
      '    wav_att = np.sin(2 * np.pi * 440 * np.arange(12000, dtype=np.float32) / 24000).astype(np.float32) * 0.5',
      '    u96 = np.linspace(-1.0, 1.0, 1 * 48 * 64, dtype=np.float32).reshape(1, 48, 64)',
      '    print("HAVE_NP")',
      'except Exception as e:',
      '    print("NO_NP", e)',
    ].join('\n'),
  });
  assert.equal(run.code, 0, run.out);

  // 1. Path variable resolves to kind === 'file', mediaKind === 'audio'.
  const pInfo = await post('/api/doc/inspect', { doc: nb, lang: 'py', expr: 'wav_path' });
  assert.equal(pInfo.found, true, JSON.stringify(pInfo));
  assert.equal(pInfo.kind, 'file');
  assert.equal(pInfo.file.mediaKind, 'audio');
  assert.equal(pInfo.file.name, 'tone.wav');

  // 2. /api/doc/asset resolves project-root-relative `outputs/tone.wav` from nested `tools/walkthrough/demo.md` with HTTP Range 206!
  const assetUrl = base + '/api/doc/asset?' + new URLSearchParams({ doc: nb, src: 'outputs/tone.wav' });
  const aFull = await fetch(assetUrl);
  assert.equal(aFull.status, 200, await aFull.clone().text().catch(() => ''));
  assert.equal(aFull.headers.get('content-type'), 'audio/wav');
  assert.equal(aFull.headers.get('accept-ranges'), 'bytes');
  const aBytes = Buffer.from(await aFull.arrayBuffer());
  assert.equal(aBytes.subarray(0, 4).toString('ascii'), 'RIFF');
  assert.equal(aBytes.subarray(8, 12).toString('ascii'), 'WAVE');

  const aRange = await fetch(assetUrl, { headers: { Range: 'bytes=0-43' } });
  assert.equal(aRange.status, 206);
  assert.equal((await aRange.arrayBuffer()).byteLength, 44);

  // 3. In-memory NumPy audio + heatmap PNG streaming via /api/doc/inspect/media (if NumPy is installed).
  if (run.out.includes('HAVE_NP')) {
    const wavMeta = await post('/api/doc/inspect', { doc: nb, lang: 'py', expr: 'wav_att' });
    assert.equal(wavMeta.found, true);
    assert.equal(wavMeta.kind, 'array');
    assert.equal(wavMeta.array.audioCapable, true);
    assert.equal(wavMeta.array.audioSuggested, true);
    assert.equal(wavMeta.array.suggestedSampleRate, 24000);

    const medWavUrl = base + '/api/doc/inspect/media?' + new URLSearchParams({ doc: nb, lang: 'py', expr: 'wav_att', mode: 'audio', sr: '24000' });
    const wRes = await fetch(medWavUrl);
    assert.equal(wRes.status, 200, await wRes.clone().text().catch(() => ''));
    assert.equal(wRes.headers.get('content-type'), 'audio/wav');
    assert.equal(wRes.headers.get('accept-ranges'), 'bytes');
    const wBuf = Buffer.from(await wRes.arrayBuffer());
    assert.equal(wBuf.subarray(0, 4).toString('ascii'), 'RIFF');
    assert.equal(wBuf.subarray(8, 12).toString('ascii'), 'WAVE');
    const wRange = await fetch(medWavUrl, { headers: { Range: 'bytes=0-43' } });
    assert.equal(wRange.status, 206);
    assert.equal((await wRange.arrayBuffer()).byteLength, 44);

    const uMeta = await post('/api/doc/inspect', { doc: nb, lang: 'py', expr: 'u96' });
    assert.equal(uMeta.array.imageCapable, true);
    const imgUrl = base + '/api/doc/inspect/media?' + new URLSearchParams({ doc: nb, lang: 'py', expr: 'u96', mode: 'image', cmap: 'viridis', transpose: '1' });
    const iRes = await fetch(imgUrl);
    assert.equal(iRes.status, 200);
    assert.equal(iRes.headers.get('content-type'), 'image/png');
    const iBuf = Buffer.from(await iRes.arrayBuffer());
    assert.deepEqual([...iBuf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  }
});
