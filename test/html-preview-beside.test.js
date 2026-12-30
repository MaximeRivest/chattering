'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromiumAvailable } = require('./helpers/chromium.js');
const { viewerBrowser } = require('./helpers/viewer-browser.js');

const KEY = 'pi:fixture/media.jsonl';
const OTHER = 'pi:fixture/other.jsonl';

function setup(home) {
  const work = path.join(home, 'work');
  fs.mkdirSync(path.join(work, 'blog'), { recursive: true });
  fs.writeFileSync(path.join(work, 'blog', 'style.css'), 'h1 { color: rgb(22, 101, 52); }');
  fs.writeFileSync(path.join(work, 'blog', 'infographic.html'), '<!doctype html><html><head><link rel="stylesheet" href="style.css"></head><body><h1>Saved infographic</h1></body></html>');
  fs.writeFileSync(path.join(work, 'blog', 'notes.md'), '# Notes\n\nCompanion note.\n');
  fs.writeFileSync(path.join(home, '.pi/agent/sessions/fixture/other.jsonl'), [
    { type: 'session', version: 3, id: 'other', cwd: work },
    { type: 'message', id: 'u1', timestamp: '2026-09-02T12:00:00Z', message: { role: 'user', content: [{ type: 'text', text: 'Second conversation fixture' }] } },
  ].map(JSON.stringify).join('\n') + '\n');
}

test('HTML Preview beside a v2 conversation keeps the conversation alive across toggles, tab switches, conversation switches and Beside/Page moves', { timeout: 120000 }, async t => {
  if (!chromiumAvailable()) return t.skip('chromium is not installed');
  const b = await viewerBrowser(t, { homeBase: os.homedir(), setup });
  const { work, evaluate: run, until, frameContext } = b;

  const htmlPath = path.join(work, 'blog', 'infographic.html');
  const notePath = path.join(work, 'blog', 'notes.md');

  await until(`sessions.some(s => s.key === ${JSON.stringify(KEY)}) && sessions.some(s => s.key === ${JSON.stringify(OTHER)})`, 'fixture conversations indexed');

  // Open the conversation in v2 (the default mode).
  await run(`open(${JSON.stringify(KEY)})`);
  await until(`viewKind === 'v2' && !!document.querySelector('#view .v2-chat-root') && /^#v2=conv_/.test(location.hash)`, 'v2 conversation mounted');
  const convHash = await run(`location.hash`);
  const convKey = await run(`activeRel`);

  // Open the HTML file in Beside (the right-hand panel).
  await run(`Pair.openFile(${JSON.stringify(htmlPath)}, { key: activeRel, project: 'work' })`);
  await until(`fileWs && fileWs.path === ${JSON.stringify(htmlPath)} && fileWs.placement === 'beside' && !!fileWs.editor && !!$('htmlPreview')`, 'HTML editor mounted beside conversation');
  assert.equal(await run(`viewKind`), 'v2');
  assert.equal(await run(`location.hash`), convHash);

  // Edit buffer without saving, then click Preview.
  await run(`fileWs.editor.setContent(fileWs.editor.getContent().replace('Saved infographic', 'Unsaved infographic')); $('htmlPreview').click()`);
  await until(`!!$('fileHTML') && $('fileHTML').srcdoc.includes('Unsaved infographic')`, 'HTML preview iframe mounted beside');
  await until(`$('fileHTML').parentElement.querySelector('[role=status]').hidden`, 'HTML preview finished loading');

  // Give microtasks (chattering:route -> Beside.placeChanged) a chance to settle.
  await new Promise(r => setTimeout(r, 150));

  // The v2 conversation must stay intact in the middle and the route must not change.
  assert.equal(await run(`viewKind`), 'v2', 'clicking Preview beside must not change viewKind to file');
  assert.equal(await run(`location.hash`), convHash, 'clicking Preview beside must not overwrite conversation hash');
  assert.equal(await run(`activeRel`), convKey, 'activeRel must stay on the conversation');
  assert.equal(await run(`document.body.classList.contains('v2-view') && document.body.classList.contains('conv')`), true, 'body conversation classes must remain');
  assert.equal(await run(`!!document.querySelector('#view .v2-chat-root') && document.querySelector('#view .v2-chat-root').getBoundingClientRect().width > 200`), true, 'v2 conversation must remain mounted and visible');
  assert.equal(await run(`fileWs.placement === 'beside' && fileWs.htmlPreviewOpen === true`), true, 'HTML file must stay beside in preview mode');
  assert.equal(await run(`Beside.active()?.spec.path === ${JSON.stringify(htmlPath)} && !!document.querySelector('#artifactPane #fileHTML')`), true, 'HTML preview must remain inside Beside');
  assert.equal(await run(`$('fileHTML').getBoundingClientRect().height > 100 && $('fileHTML').getBoundingClientRect().width > 100`), true, 'HTML preview iframe must have non-zero size inside Beside');

  // Verify the sandboxed preview actually rendered the unsaved content and local stylesheet.
  const ctx = await frameContext('fileHTML');
  await until(`document.querySelector('h1')?.textContent === 'Unsaved infographic' && getComputedStyle(document.querySelector('h1')).color === 'rgb(22, 101, 52)'`, 'sandboxed preview rendered buffer and local CSS', ctx);

  // Refresh preview while beside must also keep the conversation intact.
  await run(`$('htmlRefresh').click()`);
  await until(`!!$('fileHTML') && $('fileHTML').parentElement.querySelector('[role=status]').hidden`, 'Refresh preview reloads cleanly');
  await new Promise(r => setTimeout(r, 100));
  assert.equal(await run(`viewKind`), 'v2');
  assert.equal(await run(`location.hash`), convHash);
  assert.equal(await run(`!!document.querySelector('#view .v2-chat-root')`), true);

  // Switch back to Source while beside: conversation stays intact, unsaved edit remains.
  await run(`$('htmlSource').click()`);
  await until(`!$('fileHTML') && !$('ffCompare').querySelector('.code-host').hidden`, 'switched back to Source');
  await new Promise(r => setTimeout(r, 100));
  assert.equal(await run(`viewKind`), 'v2');
  assert.equal(await run(`location.hash`), convHash);
  assert.equal(await run(`!!document.querySelector('#view .v2-chat-root')`), true);
  assert.equal(await run(`fileWs.editor.getContent().includes('Unsaved infographic')`), true, 'unsaved edit survives Source/Preview toggle');

  // Switch back to Preview, open a second tab in Beside (parking the HTML editor), then switch back to the HTML tab.
  await run(`$('htmlPreview').click()`);
  await until(`!!$('fileHTML') && $('fileHTML').parentElement.querySelector('[role=status]').hidden`, 're-entered Preview');
  await run(`Pair.openFile(${JSON.stringify(notePath)}, { key: activeRel, project: 'work', newTab: true })`);
  await until(`fileWs && fileWs.path === ${JSON.stringify(notePath)} && fileWs.placement === 'beside'`, 'second tab opened beside');
  await run(`Beside.activate(Beside.visible().find(t => t.spec.path === ${JSON.stringify(htmlPath)}))`);
  await until(`fileWs && fileWs.path === ${JSON.stringify(htmlPath)} && !!$('fileHTML') && $('fileHTML').parentElement.querySelector('[role=status]').hidden`, 'resuming parked HTML tab restores Preview');
  await new Promise(r => setTimeout(r, 150));
  assert.equal(await run(`viewKind`), 'v2', 'resuming parked HTML preview tab must keep v2 conversation');
  assert.equal(await run(`location.hash`), convHash, 'resuming parked HTML preview tab must keep conversation hash');
  assert.equal(await run(`!!document.querySelector('#view .v2-chat-root')`), true);

  // Switch to another conversation and return: returning restores the HTML tab in Preview mode without breaking v2.
  await run(`open(${JSON.stringify(OTHER)})`);
  await until(`viewKind === 'v2' && location.hash !== ${JSON.stringify(convHash)} && /^#v2=conv_/.test(location.hash)`, 'switched to second conversation');
  await run(`open(${JSON.stringify(KEY)})`);
  await until(`viewKind === 'v2' && location.hash === ${JSON.stringify(convHash)} && !!document.querySelector('#artifactPane #fileHTML') && $('fileHTML').parentElement.querySelector('[role=status]').hidden`, 'returning to conversation restores HTML preview beside');
  await new Promise(r => setTimeout(r, 150));
  assert.equal(await run(`viewKind`), 'v2');
  assert.equal(await run(`location.hash`), convHash);
  assert.equal(await run(`!!document.querySelector('#view .v2-chat-root')`), true);

  // Move HTML preview from Beside -> Full page (middle), verify iframe renders, toggle Source/Preview, then send back Beside.
  await run(`Beside.toMiddle()`);
  await until(`viewKind === 'file' && fileWs && fileWs.placement === 'page' && !!document.querySelector('#view #fileHTML')`, 'moved HTML preview to full page');
  assert.match(await run(`location.hash`), /preview=1/, 'full-page route records preview=1');
  const fullCtx = await frameContext('fileHTML');
  await until(`document.querySelector('h1')?.textContent === 'Unsaved infographic'`, 'full-page moved iframe still renders content', fullCtx);
  await run(`$('htmlSource').click()`);
  await until(`!$('fileHTML') && !location.hash.includes('preview=1')`, 'full-page Source clears preview=1 from route');
  await run(`$('htmlPreview').click()`);
  await until(`!!$('fileHTML') && location.hash.includes('preview=1')`, 'full-page Preview sets preview=1 on route');

  // Send back to Beside: middle returns to v2 conversation, HTML preview stays beside.
  await run(`$('liveBeside').click()`);
  await until(`viewKind === 'v2' && !!document.querySelector('#view .v2-chat-root') && fileWs && fileWs.placement === 'beside' && !!document.querySelector('#artifactPane #fileHTML')`, 'returned HTML preview beside v2 conversation');
  const backCtx = await frameContext('fileHTML');
  await until(`document.querySelector('h1')?.textContent === 'Unsaved infographic'`, 'iframe still renders after returning beside', backCtx);
  await run(`$('htmlSource').click()`);
  await until(`!$('fileHTML') && viewKind === 'v2' && !!document.querySelector('#view .v2-chat-root')`, 'toggling Source after returning beside keeps v2 conversation');

  assert.deepEqual(b.exceptions, []);
});
