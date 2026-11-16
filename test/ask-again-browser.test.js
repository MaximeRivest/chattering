'use strict';
// A provider that accepts the request and then says nothing (2026-11-16:
// 8 min 20 s of keep-alive pings, no word). The page must say it is waiting
// for the model, with the time, not "streaming"; after the server's
// threshold it offers "ask again", and the same run then answers, with the
// question sent to the model once.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromiumAvailable } = require('./helpers/chromium');
const { viewerBrowser } = require('./helpers/viewer-browser');

test('a silent model call: honest waiting line, then ask again answers in the same run', { timeout: 90000 }, async t => {
  if (!chromiumAvailable() || !require('./helpers/pi-package').piPackageForTests()) return t.skip('Chromium and Pi are required');
  const fixture = path.join(__dirname, 'fixtures/pisdk-probe.ts');
  const b = await viewerBrowser(t, {
    env: { PI_OFFLINE: '1', JITI_FS_CACHE: 'false', NODE_NO_WARNINGS: '1', FIXTURE_SILENT_ONCE: '1', FIXTURE_ECHO_HISTORY: '1', CHATTERING_ASK_AGAIN_AFTER_MS: '2500' },
    setup(home) {
      fs.writeFileSync(path.join(home, '.pi/agent/settings.json'), JSON.stringify({ defaultProvider: 'fixture', defaultModel: 'one', defaultThinkingLevel: 'off',
        extensions: [fixture], retry: { enabled: true, baseDelayMs: 50 } }));
    },
  });
  const key = 'pi:fixture/media.jsonl';
  await b.evaluate(`location.hash = ${JSON.stringify('#' + encodeURIComponent(key))}`);
  await b.until(`!!document.querySelector('#agentRun') && !!document.querySelector('#agentText')`, 'composer');
  await b.evaluate(`(()=>{const t=document.querySelector('#agentText');t.value='where is my answer';t.dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('#agentRun').click();})()`);
  const line = () => b.evaluate(`document.querySelector('#lsSum')?.textContent || ''`);
  await b.until(`/waiting for the model · \\d+s/.test(document.querySelector('#lsSum')?.textContent || '')`, async () => 'waiting line: ' + await line());
  assert.doesNotMatch(await line(), /streaming/);
  assert.equal(await b.evaluate(`document.querySelector('#lsAgain').hidden`), true, 'no button before the threshold');
  await b.until(`!document.querySelector('#lsAgain').hidden`, async () => 'ask again never showed: ' + await line());
  assert.match(await line(), /no word yet/);
  await b.evaluate(`document.querySelector('#lsAgain').click()`);
  // The fixture conversation holds one question already: the model must see
  // two (that one and this one), not three (this one twice).
  await b.until(`/Fixture reply after 2 user messages\\./.test(document.querySelector('#view')?.textContent || '')`, async () => 'no answer after asking again: ' + await line());
  assert.equal(await b.evaluate(`document.querySelector('#lsAgain').hidden`), true);
  const file = fs.readFileSync(path.join(b.home, '.pi/agent/sessions/fixture/media.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(file.filter(e => e.type === 'message' && e.message.role === 'user' && /where is my answer/.test(JSON.stringify(e.message.content))).length, 1, 'asked once');
  assert.deepEqual(b.exceptions, []);
});
