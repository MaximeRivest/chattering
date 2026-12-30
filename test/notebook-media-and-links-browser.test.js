'use strict';
// End-to-end Chromium browser test verifying playable media & clickable
// hyperlinks inside Markdown notebooks and the Variable Explorer:
// 1. Printed paths in ```output blocks (e.g. `Saved: outputs/demo.wav`,
//    `outputs/spec.png`, `outputs/score.zscore`) become clickable links AND
//    automatically mount Chattering's waveform audio player + inline thumbnail
//    under the output block (resolving against ancestor project root too!).
// 2. Markdown `![Clip](outputs/demo.wav)` embeds a playable waveform player.
// 3. Clicking a `[Listen](outputs/demo.wav)` link plays in the side Explorer
//    without navigating away from the notebook.
// 4. Clicking an in-memory sound-wave variable (`wav_att`) opens the Explorer
//    directly on the Audio tab with Chattering's waveform player + rate picker;
//    clicking a 3-D array (`u96`) renders a live PNG Heatmap tab from memory.
const { registerConsole, consoleFetch: fetch } = require('./helpers/console-fetch.js');
const TEST_TOKEN = 'test-install-token';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const zlib = require('node:zlib');
const { spawn, spawnSync } = require('node:child_process');
const { chromiumBinary, chromiumAvailable } = require('./helpers/chromium.js');

const ratHelp = args => String(spawnSync('rat', [...args, '--help'], { encoding: 'utf8' }).stdout || '');
const haveRat = !spawnSync('rat', ['version']).error && /--doc\b/.test(ratHelp(['run']));
const SHOT_DIR = process.env.CHATTERING_SHOT_DIR || '';

function makeTestWav(sr = 24000, seconds = 0.6) {
  const frames = Math.round(sr * seconds);
  const pcm = Buffer.alloc(frames * 2);
  for (let i = 0; i < frames; i++) {
    const env = Math.sin(Math.PI * i / frames);
    const v = Math.round(env * 0.55 * 32767 * Math.sin(2 * Math.PI * 330 * i / sr));
    pcm.writeInt16LE(v, i * 2);
  }
  const hdr = Buffer.alloc(44);
  hdr.write('RIFF', 0); hdr.writeUInt32LE(36 + pcm.length, 4);
  hdr.write('WAVEfmt ', 8); hdr.writeUInt32LE(16, 16);
  hdr.writeUInt16LE(1, 20); hdr.writeUInt16LE(1, 22);
  hdr.writeUInt32LE(sr, 24); hdr.writeUInt32LE(sr * 2, 28);
  hdr.writeUInt16LE(2, 32); hdr.writeUInt16LE(16, 34);
  hdr.write('data', 36); hdr.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([hdr, pcm]);
}

function makeTestPng(w = 64, h = 48) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = buf => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (tag, data) => {
    const t = Buffer.from(tag, 'ascii');
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crc]);
  };
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    const row = y * (w * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < w; x++) {
      raw[row + 1 + x * 3] = Math.round((x / w) * 255);
      raw[row + 2 + x * 3] = Math.round((y / h) * 200);
      raw[row + 3 + x * 3] = 140;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 2;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

test('notebook playable audio/images, output hyperlinks, and in-memory waveform/heatmap explorer', { timeout: 150000, skip: !haveRat && 'rat is not installed' }, async t => {
  if (!chromiumAvailable()) return t.skip('chromium is not installed');
  const root = path.join(__dirname, '..');
  const home = fs.mkdtempSync(path.join(os.homedir(), '.notebook-media-test-'));
  let server, browser, ws;
  const stop = async child => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise(resolve => child.once('exit', resolve));
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
    try { await exited; } finally { clearTimeout(timer); }
  };
  const isolated = {
    ...require('./helpers/home-env.js').homeEnv(home),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'),
  };
  t.after(async () => {
    ws?.close();
    spawnSync('rat', ['stop', '--all'], { env: { ...process.env, ...isolated }, stdio: 'ignore' });
    await require('./helpers/cleanup.js').stopAndRemove(browser, null);
    await stop(server);
    await require('./helpers/cleanup.js').stopAndRemove(null, home);
  });

  const agent = path.join(home, '.pi/agent');
  const sessionDir = path.join(agent, 'sessions/fixture');
  const repo = path.join(home, 'voice_project');
  const nbDir = path.join(repo, 'tools', 'walkthrough');
  const outDir = path.join(repo, 'outputs', 'walkthrough');
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.mkdirSync(nbDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });

  fs.writeFileSync(path.join(outDir, 'attenborough.wav'), makeTestWav(24000, 0.7));
  fs.writeFileSync(path.join(outDir, 'general.wav'), makeTestWav(24000, 0.5));
  fs.writeFileSync(path.join(outDir, 'spec.png'), makeTestPng(80, 48));
  fs.writeFileSync(path.join(outDir, 'score.zscore'), '@zscore(v=2.0, fps=93.75)\n@ev(/b/, dur=43ms)\n');

  const haveR = haveRat && spawnSync('Rscript', ['-e', 'library(jsonlite)'], { stdio: 'ignore' }).status === 0;
  const notebook = path.join(nbDir, 'walkthrough.md');
  fs.writeFileSync(notebook, [
    '# Voice Walkthrough',
    '',
    'Listen via link: [Attenborough clip](outputs/walkthrough/attenborough.wav)',
    '',
    '```python',
    'import os',
    'from pathlib import Path',
    `os.chdir(${JSON.stringify(repo)})`,
    'wav_path = Path("outputs/walkthrough/attenborough.wav")',
    'print("PY_OK:", wav_path)',
    '```',
    '',
    '```output',
    'Saved: outputs/walkthrough/attenborough.wav | Duration: 0.7s',
    'Spectrogram: outputs/walkthrough/spec.png',
    'Score: outputs/walkthrough/score.zscore',
    '```',
    '',
    'Standalone Markdown audio embed:',
    '',
    '![General Voice](outputs/walkthrough/general.wav)',
    ...(haveR ? [
      '',
      '```r',
      't_vec <- seq(0, 0.7, length.out = 16800)',
      'wav_att <- 0.55 * sin(2 * pi * 220 * t_vec) * sin(pi * t_vec / 0.7)',
      'u96 <- outer(sin(seq(0, 6, length.out = 48)), cos(seq(0, 4, length.out = 96)))',
      'cat("R_MEDIA_READY\\n")',
      '```',
    ] : []),
    '',
  ].join('\n'));

  for (const args of [['init'], ['add', '.'], ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', 'commit', '-m', 'Initial']]) {
    const r = spawnSync('git', args, { cwd: repo });
    assert.equal(r.status, 0, String(r.stderr));
  }
  const msg = (id, parentId, role, text) => ({ type: 'message', id, parentId, timestamp: '2026-09-01T12:00:00Z', message: { role, content: [{ type: 'text', text }], model: 'fixture' } });
  fs.writeFileSync(path.join(sessionDir, 'chat.jsonl'), [{ type: 'session', version: 3, id: 'fixture', cwd: repo }, msg('p', null, 'user', 'Hello'), msg('a', 'p', 'assistant', 'Hi.')].map(JSON.stringify).join('\n') + '\n');

  const socket = net.createServer(); await new Promise(r => socket.listen(0, '127.0.0.1', r));
  const port = socket.address().port; await new Promise(r => socket.close(r));
  registerConsole(port, TEST_TOKEN);
  let serverLog = '';
  require('./helpers/first-run.js').answerFirstRun(home);
  server = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: {
      ...process.env, ...isolated,
      PORT: String(port), CHATTERING_TOKEN: TEST_TOKEN, CHATTERING_TLS_PORT: '0',
      CHATTERING_HOST: '127.0.0.1', CHATTERING_NO_WATCH: '0',
      CHATTERING_CACHE_DIR: path.join(home, 'cache'),
      CHATTERING_CHECKPOINT_DIR: path.join(home, 'checkpoints'),
      CHATTERING_DELEGATION_ROOT: path.join(home, 'delegations'),
      PI_CODING_AGENT_DIR: agent, PI_AGENT_DIR: agent,
      RAT_NOTEBOOK_REQUIREMENTS: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  server.stdout.on('data', b => serverLog += b);
  server.stderr.on('data', b => serverLog += b);
  const base = 'http://127.0.0.1:' + port;
  const key = 'pi:fixture/chat.jsonl';
  let indexed = false;
  for (let i = 0; i < 200; i++) {
    try { const rows = await (await fetch(base + '/api/sessions')).json(); if (rows.some(s => s.key === key)) { indexed = true; break; } } catch {}
    if (server.exitCode != null) break;
    await new Promise(r => setTimeout(r, 100));
  }
  assert.ok(indexed, serverLog);

  browser = spawn(chromiumBinary(), [...require('./helpers/chromium.js').CHROMIUM_TEST_FLAGS, '--no-sandbox', '--disable-gpu', '--disable-background-networking', '--disable-sync', '--no-first-run', '--user-data-dir=' + path.join(home, 'browser'), '--remote-debugging-port=0', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  const endpoint = await new Promise((resolve, reject) => {
    let log = ''; const timer = setTimeout(() => reject(Error(log)), 10000);
    browser.stderr.on('data', b => { log += b; const m = log.match(/DevTools listening on (ws:\/\/[^\s]+)/); if (m) { clearTimeout(timer); resolve(m[1]); } });
    browser.on('error', reject);
  });
  ws = new WebSocket(endpoint); await new Promise(r => ws.onopen = r);
  let id = 0; const pending = new Map(), exceptions = [];
  ws.onmessage = event => {
    const m = JSON.parse(event.data);
    if (m.method === 'Runtime.exceptionThrown') exceptions.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    if (pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  };
  const send = (method, params = {}, sessionId) => new Promise(r => { pending.set(++id, r); ws.send(JSON.stringify({ id, method, params, sessionId })); });
  const target = await send('Target.createTarget', { url: 'about:blank' });
  const sid = (await send('Target.attachToTarget', { targetId: target.result.targetId, flatten: true })).result.sessionId;
  const evaluate = async expression => {
    const out = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sid);
    assert.ok(!out.result?.exceptionDetails, JSON.stringify(out.result));
    return out.result?.result?.value;
  };
  const until = async (expr, what) => {
    for (let i = 0; i < 400; i++) {
      if (await evaluate(`(()=>{try{return !!(${expr})}catch{return false}})()`)) return;
      await new Promise(r => setTimeout(r, 50));
    }
    assert.fail(what + '\n' + exceptions.join('\n'));
  };
  const shot = async name => {
    if (!SHOT_DIR) return;
    fs.mkdirSync(SHOT_DIR, { recursive: true });
    const r = await send('Page.captureScreenshot', { format: 'png' }, sid);
    fs.writeFileSync(path.join(SHOT_DIR, name), Buffer.from(r.result.data, 'base64'));
  };

  await send('Runtime.enable', {}, sid);
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 960, deviceScaleFactor: 1, mobile: false }, sid);
  await send('Network.setCookie', { name: 'chattering', value: TEST_TOKEN, url: base }, sid);
  await send('Page.navigate', { url: base + '/#' + encodeURIComponent(key) }, sid);
  await until(`typeof NotebookExplorer !== 'undefined' && typeof openLiveFile === 'function' && (viewKind === 'conversation' || viewKind === 'v2')`, 'app did not load');

  await evaluate(`openLiveFile(${JSON.stringify(notebook)}, { project: 'voice_project' })`);
  await until(`!!(docState && docState.editor && docState.path === ${JSON.stringify(notebook)} && typeof docState.editor.refreshOutputMedia === 'function')`, 'notebook with mrmd-document 0.28.0 did not open');

  // 1. Printed paths in ```output are clickable links AND mount Chattering's waveform audio player + inline image thumbnail right under ```output!
  await until(`document.querySelectorAll('.cm-output-file-link').length >= 3`, 'output block file paths did not turn into clickable hyperlinks');
  await until(`!!document.querySelector('.cm-output-media-wrap .lf-audio-card audio') && document.querySelector('.cm-output-media-wrap .lf-audio-card audio').readyState >= 1`, 'output audio player did not load metadata');
  await until(`!!document.querySelector('.cm-output-media-wrap img.cm-md-media-img') && document.querySelector('.cm-output-media-wrap img.cm-md-media-img').naturalWidth === 80`, 'output image thumbnail did not load');

  // 2. Markdown embed `![General Voice](outputs/walkthrough/general.wav)` renders Chattering's waveform player inline!
  await until(`document.querySelector('.cm-md-media-wrap .lf-audio-card audio')?.readyState >= 1`, 'Markdown audio embed did not mount waveform player');

  // 3. Clicking the `[Attenborough clip](outputs/walkthrough/attenborough.wav)` hyperlink plays it in the side Explorer WITHOUT leaving the notebook!
  await evaluate(`document.querySelector('.cm-file-link[data-path="outputs/walkthrough/attenborough.wav"]')?.click(); 0`);
  await until(`document.querySelector('.doc-vars .nv-audio-wrap .lf-audio-card audio')?.readyState >= 1`, 'clicking Markdown audio link did not open audio player in side panel');
  assert.equal(await evaluate(`docState.path`), notebook, 'clicking audio hyperlink should keep notebook open');

  // 4. Run Python cell (partial snippet so saved ```output stays intact!) and inspect `wav_path` (Path -> inline audio player).
  await evaluate(`(() => {
    const c = docState.editor.listCells()[0];
    runDocSnippet({ kind: 'selection', lang: c.lang, code: c.code, from: c.from, to: c.to, startLine: 1, endLine: 2, cell: c, label: 'cell' }, { advance: false }).then(r => { window.pyRes = r; });
  })(); 0`);
  await until(`window.pyRes && !docState.running`, 'Python cell did not finish');
  await evaluate(`NotebookExplorer.inspect(docState, 'wav_path', { open: true, lang: 'py' }); 0`);
  await until(`document.querySelector('.doc-vars .nv-audio-wrap .lf-audio-card audio')?.readyState >= 1`, 'Python Path variable did not mount audio player');

  // 5. Run R cell to create live in-memory waveform `wav_att` and matrix `u96`, then explore them!
  if (haveR) {
    await evaluate(`runDocCell(docState.editor.listCells()[1], { advance: false }).then(r => { window.rRes = r; }); 0`);
    await until(`window.rRes && !docState.running`, 'R media cell did not finish');

    // Explore live in-memory `wav_att` -> auto-opens Audio tab with Chattering's waveform player!
    await evaluate(`NotebookExplorer.inspect(docState, 'wav_att', { open: true, lang: 'r' }); 0`);
    await until(`document.querySelector('.doc-vars .nv-audio-wrap .lf-audio-card audio')?.readyState >= 1 && !document.querySelector('.doc-vars .nv-audio-wrap .lf-audio-wave-wrap')?.hidden`, 'in-memory wav_att did not render waveform audio player');
    await shot('06-notebook-inline-audio-and-explorer-wav.png');

    // Explore live in-memory `u96` matrix -> switch to Heatmap tab -> renders live PNG!
    await evaluate(`NotebookExplorer.inspect(docState, 'u96', { open: true, lang: 'r' }); 0`);
    await until(`!!document.querySelector('.doc-vars [data-nv-atab="image"]')`, 'u96 did not offer Heatmap tab');
    await evaluate(`document.querySelector('.doc-vars [data-nv-atab="image"]')?.click(); 0`);
    await until(`document.querySelector('.doc-vars .nv-image')?.naturalWidth > 0`, 'u96 Heatmap PNG did not render');
    await shot('07-explorer-tensor-heatmap.png');
  } else {
    await shot('06-notebook-inline-audio-and-explorer-wav.png');
  }

  assert.deepEqual(exceptions, []);
});
