'use strict';
// Other agents as answerers, through the page (design/114): the model menu
// offers Antigravity and Muse Code as providers of their own with what they
// may do on this computer; one message goes to a Pi model and both agents
// at once; the three answers are read under the one question. Real Pi (a
// fixture provider), real Chromium; the two agents are stand-ins that write
// the real programs' lines (test/fixtures/fake-guest.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromiumAvailable } = require('./helpers/chromium');
const { viewerBrowser } = require('./helpers/viewer-browser');

const FAKE = path.join(__dirname, 'fixtures', 'fake-guest.js');
const b64url = o => Buffer.from(JSON.stringify(o)).toString('base64url');

function guestSetup(home) {
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  for (const who of ['agy', 'muse', 'gcloud']) fs.writeFileSync(path.join(bin, who), `#!/bin/sh\nunset NODE_OPTIONS\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FAKE)} ${who} "$@"\n`, { mode: 0o755 });
  const agyDir = path.join(home, '.gemini', 'antigravity-cli');
  fs.mkdirSync(agyDir, { recursive: true });
  fs.writeFileSync(path.join(agyDir, 'antigravity-oauth-token'), JSON.stringify({ token: { access_token: 'a', refresh_token: 'r' }, id_token: 'x.' + b64url({ email: 'person@example.com' }) + '.y' }));
  fs.mkdirSync(path.join(home, '.config', 'muse'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'muse', 'auth.json'), JSON.stringify({ providers: { meta: { access_token: 'a', user_email: 'person@example.org', subs_active: true } } }));
  fs.mkdirSync(path.join(home, '.local', 'share', 'muse', 'model-catalog'), { recursive: true });
  fs.writeFileSync(path.join(home, '.local', 'share', 'muse', 'model-catalog', 'meta.json'), JSON.stringify({ rows: [{ model_id: 'fake-muse', display_label: 'fake-muse', visibility: 'visible', context_limit: 1000000, is_default: true, reasoning_effort_variants: [{ tier: 'high' }, { tier: 'max' }] }] }));
  return bin;
}

test('the model menu offers the other agents; one message is answered by a Pi model, Antigravity and Muse Code', { timeout: 120000 }, async t => {
  if (!chromiumAvailable() || !require('./helpers/pi-package').piPackageForTests()) return t.skip('Chromium and Pi are required');
  const fixture = path.join(__dirname, 'fixtures/pisdk-probe.ts');
  let bin;
  const b = await viewerBrowser(t, {
    env: { PI_OFFLINE: '1', JITI_FS_CACHE: 'false', NODE_NO_WARNINGS: '1', get CHATTERING_AGY() { return path.join(bin, 'agy'); }, get CHATTERING_MUSE() { return path.join(bin, 'muse'); } },
    setup(home) {
      bin = guestSetup(home);
      fs.writeFileSync(path.join(home, '.pi/agent/settings.json'), JSON.stringify({ defaultProvider: 'fixture', defaultModel: 'one', defaultThinkingLevel: 'off', extensions: [fixture] }));
    },
  });
  const key = 'pi:fixture/media.jsonl';
  await b.evaluate(`localStorage.setItem('chattering.chatV2', '0'); location.hash = ${JSON.stringify('#' + encodeURIComponent(key))}`);
  await b.until(`!!document.querySelector('#agentRun') && !!document.querySelector('#modelPick')`, 'composer');

  // The menu: each agent under its own name, with what it may do here.
  await b.evaluate(`document.querySelector('#modelPick').click()`);
  await b.until(`[...document.querySelectorAll('.mpick .mp-row')].some(r => r.dataset.mp === 'agy/fake-fast')`, async () => 'rows: ' + await b.evaluate(`[...document.querySelectorAll('.mpick .mp-row')].map(r => r.dataset.mp).join(', ')`));
  const heads = await b.evaluate(`[...document.querySelectorAll('.mpick .mp-provider')].map(e => e.textContent)`);
  assert.ok(heads.some(h => /Antigravity · Google/.test(h)), heads.join(' | '));
  assert.ok(heads.some(h => /Muse Code · Meta/.test(h)), heads.join(' | '));
  assert.equal(await b.evaluate(`document.querySelector('.mpick .mp-guest').hidden`), false, 'what the other agents may do is asked where they are offered');
  assert.equal(await b.evaluate(`document.querySelector('.mpick .mp-guest input[value=look]').checked`), true, 'look only unless chosen otherwise');
  // Found by the agent's name as well as by the model's.
  await b.evaluate(`(()=>{const f=document.querySelector('.mpick .mp-filter');f.value='antigravity deep';f.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  assert.deepEqual(await b.evaluate(`[...document.querySelectorAll('.mpick .mp-row')].map(r => r.dataset.mp)`), ['agy/fake-deep']);
  await b.evaluate(`(()=>{const f=document.querySelector('.mpick .mp-filter');f.value='';f.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  // Add the two agents beside the Pi model: the + of each row.
  const add = id => b.evaluate(`(()=>{const row=[...document.querySelectorAll('.mpick .mp-row')].find(r => r.dataset.mp === ${JSON.stringify(id)}); if (!row.classList.contains('on')) row.querySelector('.mp-addbtn').click(); return true;})()`);
  await add('fixture/one'); await add('agy/fake-fast'); await add('muse/fake-muse:max');
  await b.evaluate(`document.querySelector('.mpick .mp-guest input[value=full]').click()`);
  await b.screenshot('guest-answers-menu.png');
  await b.evaluate(`document.querySelector('.mpick .mp-use').click()`);
  await b.until(`/send ×3/.test(document.querySelector('#agentRun').textContent)`, async () => 'send button: ' + await b.evaluate(`document.querySelector('#agentRun').textContent`));
  assert.deepEqual(await b.evaluate(`fanModels()`), [{ provider: 'fixture', modelId: 'one' }, { provider: 'agy', modelId: 'fake-fast', access: 'full' }, { provider: 'muse', modelId: 'fake-muse:max', access: 'full' }]);

  await b.evaluate(`(()=>{const t=document.querySelector('#agentText');t.value='Three of you: what is the word?';t.dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('#agentRun').click();})()`);
  const text = () => b.evaluate(`document.querySelector('#view')?.textContent || ''`);
  await b.until(`/ANTIGRAVITY ANSWER/.test(document.body.textContent) && /MUSE ANSWER/.test(document.body.textContent) && /Fixture reply/.test(document.body.textContent)`, async () => 'answers on the page: ' + (await text()).slice(-1500));
  // Folded home: one question in the file, three answers under it.
  const file = path.join(b.home, '.pi/agent/sessions/fixture/media.jsonl');
  const entries = () => fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
  for (let i = 0; i < 200 && entries().filter(e => e.type === 'message' && e.message.role === 'assistant').length < 3; i++) await new Promise(r => setTimeout(r, 50));
  const list = entries();
  assert.equal(list.filter(e => e.type === 'message' && e.message.role === 'user' && /Three of you/.test(JSON.stringify(e.message.content))).length, 1, 'asked once in the conversation');
  const providers = list.filter(e => e.type === 'message' && e.message.role === 'assistant').map(e => e.message.provider);
  assert.deepEqual([...new Set(providers)].sort(), ['agy', 'fixture', 'muse']);
  assert.equal(providers.filter(p => p === 'agy').length, 1);
  assert.equal(providers.filter(p => p === 'muse').length, 1);
  const muse = list.find(e => e.type === 'message' && e.message.provider === 'muse');
  assert.match(muse.message.content[0].text, /effort=max/);
  assert.equal(muse.chatteringGuest.access, 'full');
  await b.until(`!document.querySelector('.run-card.running, [data-run-status="running"]')`, 'runs settle on the page');
  await new Promise(r => setTimeout(r, 800));
  await b.screenshot('guest-answers-settled.png');
  assert.deepEqual(b.exceptions, []);
});

test('settings \u2192 AI accounts: who is signed in with the other agents, signing in with a code, Google Cloud without a key', { timeout: 150000 }, async t => {
  if (!chromiumAvailable() || !require('./helpers/pi-package').piPackageForTests()) return t.skip('Chromium and Pi are required');
  if (process.platform !== 'linux' || !require('../platform.js').findOnPath('script')) return t.skip('a sign-in is given a terminal with script(1)');
  const fixture = path.join(__dirname, 'fixtures/pisdk-probe.ts');
  let bin;
  const b = await viewerBrowser(t, {
    env: { PI_OFFLINE: '1', JITI_FS_CACHE: 'false', NODE_NO_WARNINGS: '1', FAKE_AGY_EMAIL: 'work@example.com',
      get CHATTERING_AGY() { return path.join(bin, 'agy'); }, get CHATTERING_MUSE() { return path.join(bin, 'muse'); }, get CHATTERING_GCLOUD() { return path.join(bin, 'gcloud'); } },
    setup(home) {
      bin = guestSetup(home);
      fs.writeFileSync(path.join(home, '.pi/agent/settings.json'), JSON.stringify({ defaultProvider: 'fixture', defaultModel: 'one', defaultThinkingLevel: 'off', extensions: [fixture] }));
    },
  });
  await b.evaluate(`showSettings('ai')`);
  const rows = () => b.evaluate(`[...document.querySelectorAll('#agentAccountsHost [data-aa]')].map(r => r.querySelector('.ca-main').textContent.replace(/\\s+/g, ' ').trim())`);
  await b.until(`document.querySelectorAll('#agentAccountsHost [data-aa]').length >= 2`, async () => 'rows: ' + JSON.stringify(await rows()) + ' ' + await b.evaluate(`document.querySelector('#agentAccountsHost')?.textContent.slice(0, 300)`));
  let list = await rows();
  assert.ok(list.some(r => /^Antigravity .*signed in as person@example\.com · 2 models/.test(r)), list.join(' | '));
  assert.ok(list.some(r => /^Muse Code .*signed in as person@example\.org · subscription · 1 model/.test(r)), list.join(' | '));

  // Signed out, then in again: the program's address as a link, its code typed back.
  await b.evaluate(`(()=>{window.confirm=()=>true;document.querySelector('[data-aa-logout="agy"]').click();})()`);
  await b.until(`/not signed in/.test(document.querySelector('[data-aa="agy"] .ca-main').textContent)`, 'signed out');
  assert.equal(fs.existsSync(path.join(b.home, '.gemini/antigravity-cli/antigravity-oauth-token')), false);
  await b.evaluate(`document.querySelector('[data-aa-login="agy"]').click()`);
  await b.until(`!!document.querySelector('[data-aa="agy"] .aa-sign a[href^="https://accounts.example.test/"]') && !!document.querySelector('[data-aa="agy"] .aa-code')`, async () => 'sign-in box: ' + await b.evaluate(`document.querySelector('[data-aa="agy"]')?.textContent.slice(0, 600)`));
  // A wrong code: the program's own refusal is shown, and it can be started again.
  await b.evaluate(`(()=>{const i=document.querySelector('.aa-code');i.value='WRONG';document.querySelector('.aa-send').click();})()`);
  await b.until(`/Malformed auth code/.test(document.querySelector('.aa-said')?.textContent || '') && !!document.querySelector('.aa-again')`, async () => 'after a wrong code: ' + await b.evaluate(`document.querySelector('[data-aa="agy"]')?.textContent.slice(0, 600)`));
  await b.evaluate(`document.querySelector('.aa-again').click()`);
  await b.until(`!!document.querySelector('[data-aa="agy"] .aa-code')`, 'started again');
  await b.evaluate(`(()=>{const i=document.querySelector('.aa-code');i.value='GOOD-CODE';document.querySelector('.aa-send').click();})()`);
  await b.until(`/signed in as work@example\.com/.test(document.querySelector('[data-aa="agy"] .ca-main')?.textContent || '')`, async () => 'after the right code: ' + await b.evaluate(`document.querySelector('[data-aa="agy"]')?.textContent.slice(0, 600)`));

  // Google Cloud without a key: Google's own sign-in, then the project.
  await b.until(`!!document.querySelector('[data-aa-google-login]')`, 'the Google Cloud part');
  await b.evaluate(`document.querySelector('[data-aa-google-login]').click()`);
  await b.until(`!!document.querySelector('[data-aa="google"] .aa-sign a[href^="https://accounts.example.test/"]') && !!document.querySelector('[data-aa="google"] .aa-code')`, async () => 'google sign-in: ' + await b.evaluate(`document.querySelector('[data-aa="google"]')?.textContent.slice(0, 600)`));
  await b.evaluate(`(()=>{const i=document.querySelector('.aa-code');i.value='GOOD-CODE';document.querySelector('.aa-send').click();})()`);
  await b.until(`/signed in to Google/.test(document.querySelector('[data-aa="google"] .ca-main')?.textContent || '')`, async () => 'google signed in: ' + await b.evaluate(`document.querySelector('[data-aa="google"]')?.textContent.slice(0, 600)`));
  await b.evaluate(`(()=>{document.querySelector('#aaProject').value='demo-project-12345';document.querySelector('#aaService').value='asker@demo-project-12345.iam.gserviceaccount.com';document.querySelector('#aaConnect').click();})()`);
  await b.until(`/connected: project demo-project-12345, global, acting as asker@/.test(document.querySelector('[data-aa="google"] .ca-main')?.textContent || '')`, async () => 'google connected: ' + await b.evaluate(`document.querySelector('[data-aa="google"]')?.textContent.slice(0, 800)`));
  await b.screenshot('guest-answers-accounts.png');
  // Pi was given a file, a project and a place: never a key.
  const auth = JSON.parse(fs.readFileSync(path.join(b.home, '.pi/agent/auth.json'), 'utf8'))['google-vertex'];
  assert.equal(auth.key, undefined);
  assert.equal(auth.env.GOOGLE_CLOUD_PROJECT, 'demo-project-12345');
  assert.equal(auth.env.GOOGLE_CLOUD_LOCATION, 'global');
  const cred = JSON.parse(fs.readFileSync(auth.env.GOOGLE_APPLICATION_CREDENTIALS, 'utf8'));
  assert.equal(cred.type, 'impersonated_service_account');
  assert.match(cred.service_account_impersonation_url, /serviceAccounts\/asker@demo-project-12345\.iam\.gserviceaccount\.com:generateAccessToken$/);
  assert.match(cred.source_credentials.refresh_token, /^fake-refresh-\d+$/);
  // Signed in again later (an organisation asks for it every so often):
  // Pi is given the new sign-in, with no "connect" pressed.
  await b.evaluate(`document.querySelector('[data-aa-google-login]').click()`);
  await b.until(`!!document.querySelector('[data-aa="google"] .aa-code')`, 'second google sign-in');
  await b.evaluate(`(()=>{const i=document.querySelector('.aa-code');i.value='GOOD-CODE';document.querySelector('.aa-send').click();})()`);
  let renewed = null;
  for (let i = 0; i < 200; i++) {
    const now = JSON.parse(fs.readFileSync(auth.env.GOOGLE_APPLICATION_CREDENTIALS, 'utf8'));
    if (now.source_credentials.refresh_token !== cred.source_credentials.refresh_token) { renewed = now; break; }
    await new Promise(r => setTimeout(r, 50));
  }
  assert.ok(renewed, 'the file Pi reads holds the new sign-in');
  assert.equal(renewed.type, 'impersonated_service_account', 'with the choices already made');
  assert.equal(JSON.parse(fs.readFileSync(path.join(b.home, '.pi/agent/auth.json'), 'utf8'))['google-vertex'].env.GOOGLE_CLOUD_PROJECT, 'demo-project-12345');
  assert.equal(fs.statSync(auth.env.GOOGLE_APPLICATION_CREDENTIALS).mode & 0o077, 0, 'the sign-in is readable by its owner only');
  // The machine's everyday Google sign-in was not touched.
  assert.equal(fs.existsSync(path.join(b.home, '.config/gcloud')), false);
  // Its models are offered in the model menu.
  const cat = await (await fetch(b.base + '/api/models?refresh=1', { headers: b.auth })).json();
  assert.ok(cat.models.some(m => m.provider === 'google-vertex'), 'google-vertex models are listed');
  assert.ok(cat.readyProviders.includes('google-vertex'));
  assert.deepEqual(b.exceptions, []);
});
