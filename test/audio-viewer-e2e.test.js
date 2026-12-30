'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { viewerBrowser } = require('./helpers/viewer-browser');

function sampleWAV(seconds = 1.5, sampleRate = 24000) {
  const count = Math.round(seconds * sampleRate), dataBytes = count * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + dataBytes, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24); buf.writeUInt32LE(sampleRate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < count; i++) {
    const env = Math.sin(Math.PI * i / count);
    buf.writeInt16LE(Math.round(env * Math.sin(2 * Math.PI * 440 * i / sampleRate) * 14000), 44 + i * 2);
  }
  return buf;
}

test('WAV audio viewer: full page, Beside, HTML preview, waveform seek, mobile and e-ink', { timeout: 90000 }, async t => {
  const b = await viewerBrowser(t);
  const { work, base, evaluate: run, until, open, command, size } = b;
  const wavPath = path.join(work, 'voice_sample.wav');
  fs.writeFileSync(wavPath, sampleWAV(1.5, 24000));
  fs.writeFileSync(path.join(work, 'broken.wav'), 'not a wav');
  fs.mkdirSync(path.join(work, 'html-audio'));
  fs.writeFileSync(path.join(work, 'html-audio/clip.wav'), sampleWAV(1.0, 16000));
  fs.writeFileSync(path.join(work, 'html-audio/index.html'), '<!doctype html><html><body><h1>Audio preview</h1><audio id="a" src="clip.wav"></audio></body></html>');

  const mediaURL = file => base + '/api/file/media?' + new URLSearchParams({ path: path.join(work, file) });
  const remote = { 'X-Forwarded-For': '100.100.100.100' }, signedIn = { ...remote, Cookie: 'chattering=viewer-test-token' };

  // 1) Auth + HTTP 206 byte ranges + security scope
  assert.equal((await fetch(mediaURL('voice_sample.wav'), { headers: remote })).status, 401, 'remote WAV needs login');
  const rangeRes = await fetch(mediaURL('voice_sample.wav'), { headers: { ...signedIn, Range: 'bytes=0-43' } });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get('content-type'), 'audio/wav');
  assert.equal(rangeRes.headers.get('accept-ranges'), 'bytes');
  assert.equal((await rangeRes.arrayBuffer()).byteLength, 44);

  const infoRes = await (await fetch(base + '/api/path/info?' + new URLSearchParams({ path: wavPath }), { headers: signedIn })).json();
  assert.equal(infoRes.preview, 'audio');
  assert.equal(infoRes.mime, 'audio/wav');

  // 2) Full-page WAV viewer: metadata, waveform decode, click-to-seek, speed, loop, play, teardown, corrupt error
  await open('voice_sample.wav');
  await until(`$('fileAudio')?.readyState >= 1 && $('fileAudio').duration >= 1.4`, 'WAV metadata loads');
  assert.equal(await run(`$('fileAudio').paused && $('fileAudio').controls`), true);
  await until(`!document.querySelector('.lf-audio-wave-wrap').hidden`, 'WAV waveform decodes and renders');
  assert.match(await run(`$('docStatus').textContent`), /24 kHz.*mono.*16-bit PCM/);

  // Click halfway across the waveform canvas to seek
  await run(`(() => {
    const c = document.querySelector('.lf-audio-wave');
    const r = c.getBoundingClientRect();
    c.dispatchEvent(new PointerEvent('pointerdown', { clientX: r.left + r.width * 0.5, clientY: r.top + r.height / 2, button: 0, bubbles: true }));
    c.dispatchEvent(new PointerEvent('pointerup', { clientX: r.left + r.width * 0.5, clientY: r.top + r.height / 2, button: 0, bubbles: true }));
  })()`);
  await until(`!$('fileAudio').seeking && $('fileAudio').currentTime >= 0.6 && $('fileAudio').currentTime <= 0.9`, 'waveform click seeks audio');

  // Speed & loop controls
  await run(`document.querySelector('.lf-audio-btn[data-rate="1.5"]').click(); document.querySelector('.lf-audio-loop').click()`);
  assert.equal(await run(`$('fileAudio').playbackRate === 1.5 && $('fileAudio').loop === true`), true);

  // Playback and clean teardown when navigating away
  await command('Runtime.evaluate', { expression: `window.prevAudio = $('fileAudio'); prevAudio.muted = true; prevAudio.play()`, userGesture: true, awaitPromise: true });
  await until(`!$('fileAudio').paused`, 'WAV plays');
  await open('broken.wav');
  await until(`$('mediaMessage').textContent.includes('could not play')`, 'corrupt WAV shows recovery message');
  assert.equal(await run(`prevAudio.paused && !prevAudio.getAttribute('src')`), true, 'navigation stops and detaches audio');

  // 3) Phone portrait & landscape layout bounds + binary e-ink mode
  await size(390, 844, true);
  await open('voice_sample.wav');
  await until(`$('fileAudio')?.readyState >= 1 && !document.querySelector('.lf-audio-wave-wrap').hidden`, 'WAV loads on phone');
  assert.equal(await run(`document.documentElement.scrollWidth <= innerWidth`), true, 'no horizontal overflow on phone portrait');
  assert.equal(await run(`$('mediaReload').getBoundingClientRect().height >= 44 && $('mediaDownload').getBoundingClientRect().height >= 44`), true);
  await run(`document.documentElement.dataset.themeMode = 'binary'`);
  await size(844, 390, true);
  assert.equal(await run(`document.documentElement.scrollWidth <= innerWidth`), true, 'no horizontal overflow on phone landscape / e-ink');
  await run(`delete document.documentElement.dataset.themeMode`);
  await size(1280, 900, false);

  // 4) Beside tab: opens as read-only audio reader with ♪ glyph and waveform, detaches cleanly on close
  await run(`Beside.open({ kind: 'document', path: ${JSON.stringify(wavPath)} }, { origin: 'middle' })`);
  await until(`Artifacts.state()?.kind === 'file' && document.querySelector('#artifactPane .bs-reader .lf-audio-card audio')?.readyState >= 1`, 'WAV opens in Beside reader');
  await until(`!document.querySelector('#artifactPane .bs-reader .lf-audio-wave-wrap').hidden`, 'Beside waveform renders');
  const tabInfo = await run(`(() => {
    const tab = document.querySelector('#artifactPane .bs-tab.on');
    return { glyph: tab?.querySelector('.bs-glyph')?.textContent || '', name: tab?.querySelector('.bs-name')?.textContent || '' };
  })()`);
  assert.equal(tabInfo.glyph, '♪');
  assert.equal(tabInfo.name, 'voice_sample.wav');
  await run(`window.besideAudio = document.querySelector('#artifactPane .bs-reader audio'); Beside.close()`);
  assert.equal(await run(`besideAudio.paused && !besideAudio.getAttribute('src')`), true, 'closing Beside stops and detaches audio');

  // 5) Sandboxed HTML preview can load sibling .wav via capability URL
  await open('html-audio/index.html');
  await until(`!!fileWs?.editor`, 'HTML editor mounts');
  await run(`$('htmlPreview').click()`);
  await until(`!!$('fileHTML') && $('fileHTML').parentElement.querySelector('[role=status]').hidden`, 'HTML preview loads');
  const htmlCtx = await b.frameContext('fileHTML');
  const htmlAudioOk = await run(`(() => { const a = document.querySelector('#a'); return Boolean(a && a.hasAttribute('controls')); })()`, htmlCtx);
  assert.equal(htmlAudioOk, true, 'HTML preview keeps audio controls');
  const grant = await run(`fileWs.htmlPreview.token`);
  const previewWav = await fetch(base + '/api/file/preview-assets/' + grant + '/clip.wav', { headers: remote });
  assert.equal(previewWav.status, 200);
  assert.equal(previewWav.headers.get('content-type'), 'audio/wav');

  assert.deepEqual(b.exceptions, []);
});
