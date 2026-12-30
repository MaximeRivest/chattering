'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');

const { registerConsole, consoleFetch: fetch } = require('./helpers/console-fetch.js');
const { homeEnv } = require('./helpers/home-env.js');
const { chromiumAvailable, chromiumBinary } = require('./helpers/chromium.js');

const ROOT = path.join(__dirname, '..');
const TEST_TOKEN = 'test-acctvis-token';

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000004000000040802000000269309290000001c49444154789c63f8cfc0c000c20c0c0c40010c0c8cff1f03000000370804fd2a556a0000000049454e44ae426082',
  'hex'
);

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
    s.on('error', reject);
  });
}

function writePiSession(sessFile, { id, cwd, prompt, artifacts = [] }) {
  fs.mkdirSync(path.dirname(sessFile), { recursive: true });
  const toolCalls = artifacts.map((a, i) => ({
    type: 'toolCall',
    id: `call_${id}_${i}`,
    name: a.widget ? 'show' : 'artifact',
    arguments: a.widget
      ? { title: a.title, html: a.html || '<div>widget</div>' }
      : { path: a.path, title: a.title, type: a.type || 'auto' },
  }));
  const entries = [
    { type: 'session', version: 3, id, timestamp: '2026-12-28T12:00:00.000Z', cwd },
    { type: 'message', id: 'u1', parentId: null, timestamp: '2026-12-28T12:00:01.000Z', message: { role: 'user', content: [{ type: 'text', text: prompt }] } },
    { type: 'message', id: 'a1', parentId: 'u1', timestamp: '2026-12-28T12:00:05.000Z', message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }, ...toolCalls] } },
    ...toolCalls.map((tc, i) => ({
      type: 'message',
      id: `tr_${i}`,
      parentId: i === 0 ? 'a1' : `tr_${i - 1}`,
      timestamp: `2026-12-28T12:00:0${Math.min(9, i + 6)}.000Z`,
      message: { role: 'toolResult', toolCallId: tc.id, toolName: tc.name, content: [{ type: 'text', text: 'ok' }], isError: false },
    })),
  ];
  fs.writeFileSync(sessFile, entries.map(e => JSON.stringify(e)).join('\n') + '\n');
}

test('OS-account visibility isolates Classic chats, projects, artifacts, thumbnails, notes, and memory + powers Gallery Mine/Everyone UI', { timeout: 90000 }, async t => {
  const baseTmp = path.join(os.homedir(), '.cache', `chattering-test-acctvis-${process.pid}-${Date.now()}`);
  const home = path.join(baseTmp, 'owner-home');
  const lillyHome = path.join(baseTmp, 'lilly-home');
  const tmpSharedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-acctvis-shared-'));
  fs.chmodSync(tmpSharedDir, 0o755);

  const bigspinDir = path.join(home, 'Projects', 'bigspin');
  const chatteringDir = path.join(home, 'Projects', 'chattering');
  const chatteringSub = path.join(chatteringDir, 'sub');
  const oldSegbenchDir = path.join(home, 'Projects', 'segbench');
  const movedSegbenchDir = path.join(lillyHome, 'Projects', 'segbench');
  const ownerBrainDir = path.join(home, '.gemini', 'antigravity-cli', 'brain', 'owner-brain-1');
  const loosePrivateDir = path.join(home, 'Projects', 'private-loose');

  for (const d of [bigspinDir, chatteringSub, movedSegbenchDir, ownerBrainDir, loosePrivateDir]) {
    fs.mkdirSync(d, { recursive: true });
  }

  const bigspinHtml = path.join(bigspinDir, 'secret-dash.html');
  const bigspinPng = path.join(bigspinDir, 'secret-plot.png');
  const sharedHtml = path.join(chatteringDir, 'shared-demo.html');
  const brainMd = path.join(ownerBrainDir, 'private-plan.md');
  const segbenchPng = path.join(movedSegbenchDir, 'segbench-curve.png');
  const loosePrivateMd = path.join(loosePrivateDir, 'land-sale.md');

  fs.writeFileSync(bigspinHtml, '<!doctype html><html><head><title>Bigspin Secret Dashboard</title></head><body><h1>BigspinSecretNeedle991</h1></body></html>');
  fs.writeFileSync(bigspinPng, TINY_PNG);
  fs.writeFileSync(sharedHtml, '<!doctype html><html><head><title>Chattering Shared Demo</title></head><body><h1>SharedDemoVisible442</h1></body></html>');
  fs.writeFileSync(brainMd, '# Owner Private Brain Plan\n\nNever readable by Lilly.\n');
  fs.writeFileSync(segbenchPng, TINY_PNG);
  fs.writeFileSync(loosePrivateMd, '# Private Land Sale\n\nOwner loose artifact.\n');

  // Seed Pi sessions for each project
  const piSessRoot = path.join(home, '.pi', 'agent', 'sessions');
  writePiSession(path.join(piSessRoot, '--bigspin--', '2026-12-28T10-00-00-000Z_bigspin-sess.jsonl'), {
    id: 'bigspin-sess',
    cwd: bigspinDir,
    prompt: 'Build bigspin secret dashboard',
    artifacts: [
      { path: bigspinHtml, title: 'Bigspin Secret Dashboard', type: 'web' },
      { path: bigspinPng, title: 'Bigspin Secret Plot', type: 'image' },
    ],
  });
  writePiSession(path.join(piSessRoot, '--chattering--', '2026-12-28T11-00-00-000Z_chattering-sess.jsonl'), {
    id: 'chattering-sess',
    cwd: chatteringSub,
    prompt: 'Build shared chattering demo',
    artifacts: [
      { path: sharedHtml, title: 'Chattering Shared Demo', type: 'web' },
      { path: brainMd, title: 'Owner Brain Private Plan', type: 'markdown' },
    ],
  });
  // Pre-move Classic session: cwd still points at oldSegbenchDir, moved to movedSegbenchDir via folder-moves.json
  writePiSession(path.join(piSessRoot, '--segbench--', '2026-11-15T10-00-00-000Z_segbench-sess.jsonl'), {
    id: 'segbench-sess',
    cwd: oldSegbenchDir,
    prompt: 'Run segbench curve plot',
    artifacts: [
      { path: path.join(oldSegbenchDir, 'segbench-curve.png'), title: 'Segbench Curve Plot', type: 'image' },
    ],
  });
  // Owner loose chat in owner's home directory
  writePiSession(path.join(piSessRoot, '--loose-owner--', '2026-12-20T10-00-00-000Z_owner-loose.jsonl'), {
    id: 'owner-loose',
    cwd: home,
    prompt: 'Yearly owner budget',
    artifacts: [
      { widget: true, title: 'Owner Yearly Budget Widget', html: '<div>Private Budget</div>' },
      { path: loosePrivateMd, title: 'Private Land Sale Doc', type: 'markdown' },
    ],
  });
  // Owner Classic session in world-readable /tmp (outside any person's home)
  writePiSession(path.join(piSessRoot, '--tmp-shared--', '2026-12-21T10-00-00-000Z_tmp-shared.jsonl'), {
    id: 'tmp-shared',
    cwd: tmpSharedDir,
    prompt: 'Tmp shared conversation',
  });

  // Record folder move oldSegbenchDir -> movedSegbenchDir
  const notesDir = path.join(home, 'notes', 'chattering');
  const projectsNotesDir = path.join(notesDir, 'projects');
  fs.mkdirSync(projectsNotesDir, { recursive: true });
  fs.writeFileSync(path.join(projectsNotesDir, 'folder-moves.json'), JSON.stringify({
    v: 1,
    moves: { [oldSegbenchDir]: { to: movedSegbenchDir, at: '2026-11-20T00:00:00.000Z' } },
  }, null, 2));

  // Pre-create project memory docs for bigspin and chattering
  const crypto = require('node:crypto');
  const slugOf = name => `${name}-${crypto.createHash('sha256').update(name).digest('hex').slice(0, 8)}`;
  const bigspinMemDir = path.join(projectsNotesDir, slugOf('bigspin'));
  const chatteringMemDir = path.join(projectsNotesDir, slugOf('chattering'));
  fs.mkdirSync(bigspinMemDir, { recursive: true });
  fs.mkdirSync(chatteringMemDir, { recursive: true });
  fs.writeFileSync(path.join(bigspinMemDir, 'overview.md'), '# Bigspin Overview\n\nPrivate bigspin memory.\n');
  fs.writeFileSync(path.join(chatteringMemDir, 'overview.md'), '# Chattering Overview\n\nShared chattering memory.\n');

  // Pre-create distilled notes + a hand-written owner note
  const bigspinKey = 'pi:--bigspin--/2026-12-28T10-00-00-000Z_bigspin-sess.jsonl';
  const chatteringKey = 'pi:--chattering--/2026-12-28T11-00-00-000Z_chattering-sess.jsonl';
  const segbenchKey = 'pi:--segbench--/2026-11-15T10-00-00-000Z_segbench-sess.jsonl';
  fs.writeFileSync(path.join(notesDir, '2026-12-28-bigspin.md'), `# Bigspin Secret Note\n- **Session:** \`${bigspinKey}\`\n\nSecret bigspin findings.\n`);
  fs.writeFileSync(path.join(notesDir, '2026-12-28-chattering.md'), `# Chattering Shared Note\n- **Session:** \`${chatteringKey}\`\n\nShared chattering notes.\n`);
  fs.writeFileSync(path.join(notesDir, '2026-11-15-segbench.md'), `# Segbench Note\n- **Session:** \`${segbenchKey}\`\n\nMoved project notes.\n`);
  fs.writeFileSync(path.join(notesDir, '2026-12-28-handwritten.md'), '# Private Owner Scratch Note\n\nNo session header.\n');

  const port = await freePort();
  const previewPort = await freePort();
  const base = `http://127.0.0.1:${port}`;
  registerConsole(port, TEST_TOKEN);

  let srvErr = '';
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    env: {
      ...process.env,
      ...homeEnv(home),
      PORT: String(port),
      CHATTERING_HOST: '127.0.0.1',
      CHATTERING_LAN: '',
      CHATTERING_PUBLIC_URL: '',
      CHATTERING_DATA_DIR: path.join(home, '.local', 'share', 'chattering'),
      CHATTERING_TOKEN_FILE: '',
      CHATTERING_PREVIEW_PORT: String(previewPort),
      CHATTERING_TLS_PORT: '0',
      AICONVO_TLS_PORT: '0',
      CHATTERING_TOKEN: TEST_TOKEN,
      CHATTERING_CACHE_DIR: path.join(home, '.cache', 'chattering'),
      CHATTERING_NO_SYNC: '1',
      AICONVO_NO_WATCH: '1',
      AICONVO_NO_LEDGER: '1',
      CHATTERING_NO_CHECKPOINTS: '1',
      AICONVO_DISABLE_DELEGATION_CALLBACKS: '1',
      AICONVO_DISABLE_NETWORK_RECOVERY: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr.on('data', d => { srvErr += d.toString(); });

  t.after(async () => {
    try { child.kill('SIGTERM'); } catch {}
    await new Promise(r => setTimeout(r, 300));
    fs.rmSync(baseTmp, { recursive: true, force: true });
    fs.rmSync(tmpSharedDir, { recursive: true, force: true });
  });

  // Wait for server + initial scan of all 5 seeded sessions
  let ownerSessions = [];
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`${base}/api/sessions`);
      if (r.ok) {
        const list = await r.json().catch(() => []);
        if (Array.isArray(list) && list.length >= 5) { ownerSessions = list; break; }
      }
    } catch {}
    await new Promise(r => setTimeout(r, 150));
  }
  assert.ok(ownerSessions.length >= 5, 'owner sees all 5 seeded sessions; stderr=' + srvErr.slice(-500));

  const post = (url, body, cookie) => fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(cookie ? { Cookie: cookie } : {}) },
    body: JSON.stringify(body),
  });
  const get = (url, cookie) => fetch(url, { headers: cookie ? { Cookie: cookie } : {} });

  // Add Lilly (will be linked to an OS account) and Bob (non-OS-account household member)
  const addLilly = await (await post(`${base}/api/users/add`, { name: 'Lilly' })).json();
  const lillyTok = new URL(addLilly.inviteLink).searchParams.get('token');
  const lillyIn = await fetch(`${base}/?token=${encodeURIComponent(lillyTok)}`, { redirect: 'manual' });
  const lillyCookie = (lillyIn.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(lillyCookie, 'Lilly signed in');

  const addBob = await (await post(`${base}/api/users/add`, { name: 'Bob' })).json();
  const bobTok = new URL(addBob.inviteLink).searchParams.get('token');
  const bobIn = await fetch(`${base}/?token=${encodeURIComponent(bobTok)}`, { redirect: 'manual' });
  const bobCookie = (bobIn.headers.get('set-cookie') || '').split(';')[0];
  assert.ok(bobCookie, 'Bob signed in');

  // Register segbench as owned by Lilly in createdProjects AND link Lilly to OS account 'lillyacct'
  // (written cleanly to users.json/projects.json via restart-free server routes + config).
  // Use /api/access to share project:chattering with Lilly explicitly.
  const shareChat = await fetch(`${base}/api/access`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      project: 'chattering',
      mode: 'listed',
      listed: { [`user:${addLilly.user.id}`]: 'act' },
    }),
  });
  assert.equal(shareChat.status, 200, 'explicit share on chattering');

  // Link Lilly to an OS account ('lillyacct') and register segbench under her account,
  // then restart the isolated server so roster + createdProjects load cleanly on boot.
  child.kill('SIGTERM');
  await new Promise(r => setTimeout(r, 350));

  const usersFile = path.join(home, '.config', 'chattering', 'users.json');
  const roster = JSON.parse(fs.readFileSync(usersFile, 'utf8'));
  const lillyRec = roster.users.find(u => u.id === addLilly.user.id);
  lillyRec.account = 'lillyacct';
  fs.writeFileSync(usersFile, JSON.stringify(roster, null, 2));

  fs.writeFileSync(path.join(notesDir, 'projects.json'), JSON.stringify({
    segbench: { name: 'segbench', cwd: movedSegbenchDir, createdAt: Date.now(), createdBy: addLilly.user.id },
  }, null, 2));

  const child2 = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    env: {
      ...process.env,
      ...homeEnv(home),
      PORT: String(port),
      CHATTERING_HOST: '127.0.0.1',
      CHATTERING_LAN: '',
      CHATTERING_PUBLIC_URL: '',
      CHATTERING_DATA_DIR: path.join(home, '.local', 'share', 'chattering'),
      CHATTERING_TOKEN_FILE: '',
      CHATTERING_PREVIEW_PORT: String(previewPort),
      CHATTERING_TLS_PORT: '0',
      AICONVO_TLS_PORT: '0',
      CHATTERING_TOKEN: TEST_TOKEN,
      CHATTERING_CACHE_DIR: path.join(home, '.cache', 'chattering'),
      CHATTERING_NO_SYNC: '1',
      AICONVO_NO_WATCH: '1',
      AICONVO_NO_LEDGER: '1',
      CHATTERING_NO_CHECKPOINTS: '1',
      AICONVO_DISABLE_DELEGATION_CALLBACKS: '1',
      AICONVO_DISABLE_NETWORK_RECOVERY: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let srv2Err = '';
  child2.stderr.on('data', d => { srv2Err += d.toString(); });
  t.after(async () => {
    try { child2.kill('SIGTERM'); } catch {}
    await new Promise(r => setTimeout(r, 250));
  });

  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(`${base}/api/sessions`);
      if (r.ok) {
        const list = await r.json().catch(() => []);
        if (Array.isArray(list) && list.length >= 5) break;
      }
    } catch {}
    await new Promise(r => setTimeout(r, 150));
  }

  // 1. Owner loads Gallery & caches the private bigspin PNG thumbnail on disk first!
  const ownerGal = await (await get(`${base}/api/artifacts/gallery`)).json();
  const bigspinPngItem = ownerGal.items.find(i => i.path === bigspinPng);
  const bigspinHtmlItem = ownerGal.items.find(i => i.path === bigspinHtml);
  const sharedHtmlItem = ownerGal.items.find(i => i.path === sharedHtml);
  const brainMdItem = ownerGal.items.find(i => i.path === brainMd);
  const segbenchPngItem = ownerGal.items.find(i => i.path === segbenchPng);
  assert.ok(bigspinPngItem && bigspinHtmlItem && sharedHtmlItem && brainMdItem && segbenchPngItem, 'owner sees all seeded artifacts: ' + JSON.stringify(ownerGal.items.map(i => i.title)));
  assert.equal(segbenchPngItem.sourceAccount, 'lillyacct', 'moved segbench artifact attributed to lillyacct');
  assert.equal(segbenchPngItem.ownerId, addLilly.user.id, 'moved segbench artifact carries Lilly ownerId');
  assert.equal(sharedHtmlItem.sourceAccount, 'owner', 'shared chattering artifact belongs to owner');

  const ownerThumb = await get(`${base}/api/artifacts/thumb?id=${encodeURIComponent(bigspinPngItem.id)}`);
  assert.equal(ownerThumb.status, 200, 'owner caches bigspin thumbnail on disk');

  // 2. Classic sessions isolation for Lilly (OS account) vs Bob (non-OS-account household member)
  const lillySessions = await (await get(`${base}/api/sessions`, lillyCookie)).json();
  const lillyKeys = lillySessions.map(s => s.key);
  assert.ok(lillyKeys.includes(chatteringKey), 'Lilly sees shared chattering session');
  assert.ok(lillyKeys.includes(segbenchKey), 'Lilly sees pre-move segbench session');
  assert.ok(lillyKeys.some(k => k.includes('tmp-shared')), 'Lilly still sees /tmp shared session');
  assert.equal(lillyKeys.includes(bigspinKey), false, 'Lilly does NOT see owner private bigspin session');
  assert.equal(lillyKeys.some(k => k.includes('owner-loose')), false, 'Lilly does NOT see owner loose session');

  assert.equal((await get(`${base}/api/session?id=${encodeURIComponent(bigspinKey)}`, lillyCookie)).status, 403, 'direct /api/session on bigspin is 403');
  assert.equal((await get(`${base}/api/project?name=bigspin`, lillyCookie)).status, 403, 'direct /api/project on bigspin is 403');
  assert.equal((await get(`${base}/api/project?name=segbench`, lillyCookie)).status, 200, 'moved segbench project is 200 for Lilly');
  assert.equal((await get(`${base}/api/project?name=chattering`, lillyCookie)).status, 200, 'shared chattering project is 200 for Lilly');

  // Non-OS-account household member Bob still gets normal household behavior (sees bigspin, hidden from listed-only chattering)
  const bobSessions = await (await get(`${base}/api/sessions`, bobCookie)).json();
  assert.ok(bobSessions.some(s => s.key === bigspinKey), 'non-OS-account household member keeps existing household visibility');
  assert.equal(bobSessions.some(s => s.key === chatteringKey), false, 'listed-only rule still hides chattering from Bob');

  // 3. Artifacts, Thumbnails, and Search isolation for Lilly
  const lillyGal = await (await get(`${base}/api/artifacts/gallery`, lillyCookie)).json();
  const lillyIds = new Set(lillyGal.items.map(i => i.id));
  assert.equal(lillyIds.has(bigspinPngItem.id), false, 'bigspin PNG absent from Lilly gallery');
  assert.equal(lillyIds.has(bigspinHtmlItem.id), false, 'bigspin HTML absent from Lilly gallery');
  assert.equal(lillyIds.has(brainMdItem.id), false, 'owner private .gemini brain file absent from Lilly gallery even inside shared project');
  assert.equal(lillyGal.items.some(i => i.title === 'Owner Yearly Budget Widget'), false, 'owner loose widget absent from Lilly gallery');
  assert.equal(lillyGal.items.some(i => i.path === loosePrivateMd), false, 'owner loose file absent from Lilly gallery');
  assert.ok(lillyIds.has(segbenchPngItem.id), 'moved segbench PNG visible to Lilly');
  assert.ok(lillyIds.has(sharedHtmlItem.id), 'shared chattering HTML visible to Lilly');
  assert.equal(lillyGal.viewer && lillyGal.viewer.id, addLilly.user.id);
  assert.equal(lillyGal.viewer && lillyGal.viewer.account, 'lillyacct');
  assert.ok(Array.isArray(lillyGal.people) && lillyGal.people.length >= 2);

  assert.equal((await get(`${base}/api/artifacts/gallery?project=bigspin`, lillyCookie)).status, 403, 'bigspin gallery API is 403 for Lilly');
  assert.equal((await get(`${base}/api/artifacts/thumb?id=${encodeURIComponent(bigspinPngItem.id)}`, lillyCookie)).status, 403, 'cached private owner thumbnail is 403 for Lilly');
  assert.equal((await get(`${base}/api/artifacts/thumb?id=${encodeURIComponent(brainMdItem.id)}`, lillyCookie)).status, 403, 'owner brain artifact thumb is 403 for Lilly');

  // Wait briefly for enrichment so FTS5 indexes BigspinSecretNeedle991, then confirm owner finds it and Lilly gets 0 hits
  let ownerSearch = { hits: [] };
  for (let i = 0; i < 20; i++) {
    ownerSearch = await (await get(`${base}/api/artifacts/search?q=BigspinSecretNeedle991`)).json();
    if (ownerSearch.hits && ownerSearch.hits.length) break;
    await new Promise(r => setTimeout(r, 150));
  }
  assert.equal(ownerSearch.hits.length, 1, 'owner FTS5 finds bigspin secret artifact');
  const lillySearch = await (await get(`${base}/api/artifacts/search?q=BigspinSecretNeedle991`, lillyCookie)).json();
  assert.equal(lillySearch.hits.length, 0, 'Lilly FTS5 search never leaks private bigspin artifact');

  // 4. Project Memory Index & Notes isolation for Lilly
  const memIdx = await (await get(`${base}/api/projects/memory-index`, lillyCookie)).json();
  const memNames = (memIdx.projects || []).map(p => p.name);
  assert.ok(memNames.includes('chattering'), 'Lilly sees shared chattering in memory-index');
  assert.ok(memNames.includes('segbench'), 'Lilly sees moved segbench in memory-index');
  assert.equal(memNames.includes('bigspin'), false, 'Lilly does NOT see bigspin in memory-index');

  const lillyNotes = await (await get(`${base}/api/notes`, lillyCookie)).json();
  const noteFiles = lillyNotes.map(n => n.file);
  assert.ok(noteFiles.includes('2026-12-28-chattering.md'), 'Lilly sees shared chattering note');
  assert.ok(noteFiles.includes('2026-11-15-segbench.md'), 'Lilly sees moved segbench note');
  assert.equal(noteFiles.includes('2026-12-28-bigspin.md'), false, 'Lilly does NOT see bigspin note');
  assert.equal(noteFiles.includes('2026-12-28-handwritten.md'), false, 'Lilly does NOT see unattributed owner note');

  assert.equal((await get(`${base}/api/notefile?f=2026-12-28-bigspin.md`, lillyCookie)).status, 403, 'direct /api/notefile on bigspin note is 403');
  assert.equal((await get(`${base}/api/notefile?f=${encodeURIComponent(`projects/${slugOf('bigspin')}/overview.md`)}`, lillyCookie)).status, 403, 'direct /api/notefile on bigspin memory is 403');
  assert.equal((await get(`${base}/api/notefile?f=2026-12-28-handwritten.md`, lillyCookie)).status, 403, 'direct /api/notefile on unattributed note is 403');
  assert.equal((await get(`${base}/api/notefile?f=2026-12-28-chattering.md`, lillyCookie)).status, 200, 'shared chattering note is 200');
  assert.equal((await get(`${base}/api/notefile?f=${encodeURIComponent(`projects/${slugOf('chattering')}/overview.md`)}`, lillyCookie)).status, 200, 'shared chattering memory is 200');

  // 5. Real Headless Chromium E2E: Gallery Mine / <Owner> / Everyone filter as Lilly
  if (!chromiumAvailable()) return;

  const bin = chromiumBinary();
  const cdpProf = path.join(baseTmp, 'cdp-lilly');
  fs.mkdirSync(cdpProf, { recursive: true });
  const br = spawn(bin, ['--headless=new', '--disable-gpu', '--no-first-run', '--remote-debugging-port=0', `--user-data-dir=${cdpProf}`, '--window-size=1360,880', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  t.after(() => { try { br.kill('SIGKILL'); } catch {} });

  const wsUrl = await new Promise((resolve, reject) => {
    let b = '';
    const tm = setTimeout(() => reject(new Error('browser timeout')), 10000);
    br.stderr.on('data', d => {
      b += d.toString();
      const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(b);
      if (m) { clearTimeout(tm); resolve(m[1]); }
    });
  });

  const ws = new WebSocket(wsUrl);
  t.after(() => { try { ws.close(); } catch {} });
  await new Promise(r => ws.addEventListener('open', r, { once: true }));
  let seq = 0;
  const pend = new Map();
  ws.addEventListener('message', ev => {
    const m = JSON.parse(ev.data);
    if (m.id && pend.has(m.id)) { const p = pend.get(m.id); pend.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); }
  });
  const send = (method, params = {}, sid) => new Promise((res, rej) => {
    const id = ++seq; pend.set(id, { res, rej });
    ws.send(JSON.stringify(sid ? { id, method, params, sessionId: sid } : { id, method, params }));
  });
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId: sid } = await send('Target.attachToTarget', { targetId, flatten: true });
  await send('Page.enable', {}, sid);
  await send('Network.enable', {}, sid);

  // Inject Lilly's session cookie into Chromium before navigating to the app
  const [cName, ...cRest] = lillyCookie.split('=');
  await send('Network.setCookie', { name: cName, value: cRest.join('='), url: base }, sid);
  await send('Page.navigate', { url: base + '/' }, sid);

  const evalJs = async expr => {
    const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, sid);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text || JSON.stringify(r.exceptionDetails));
    return r.result && r.result.value;
  };
  const until = async (expr, msg, ms = 10000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      try { if (await evalJs(expr)) return; } catch {}
      await new Promise(r => setTimeout(r, 80));
    }
    throw new Error('Timed out waiting for: ' + msg + ' (srv2Err=' + srv2Err.slice(-300) + ')');
  };

  await until(`typeof ArtifactGallery === 'object' && typeof peopleState === 'object' && peopleState.me && peopleState.me.name === 'Lilly'`, 'app booted as Lilly');

  // Open all-projects Mini-Gallery -> defaults to Mine -> only Lilly's segbench artifact shows!
  await evalJs(`ArtifactGallery.openModal({}); 1`);
  await until(`!document.querySelector('.ag-modal [data-ag-who-bar]')?.hidden`, 'Mine/Everyone bar visible on multi-user install');
  await until(`document.querySelectorAll('.ag-modal .ag-card').length === 1`, 'defaults to Mine (1 Lilly artifact)');
  const mineState = await evalJs(`({
    minePressed: document.querySelector('.ag-modal [data-ag-who="mine"]')?.getAttribute('aria-pressed'),
    title: document.querySelector('.ag-modal .ag-card-title')?.textContent,
    allChipCount: document.querySelector('.ag-modal [data-k=""] .ag-n')?.textContent,
  })`);
  assert.equal(mineState.minePressed, 'true');
  assert.match(mineState.title, /Segbench Curve Plot/);
  assert.equal(mineState.allChipCount, '1', 'facet count matches Mine filter');

  // Click Everyone -> both Segbench (hers) and Chattering Shared Demo (owner's) show, with owner's name on shared card only!
  await evalJs(`document.querySelector('.ag-modal [data-ag-who="all"]').click(); 1`);
  await until(`document.querySelectorAll('.ag-modal .ag-card').length === 2`, 'Everyone shows both own and shared artifacts');
  const allState = await evalJs(`({
    allChipCount: document.querySelector('.ag-modal [data-k=""] .ag-n')?.textContent,
    cards: [...document.querySelectorAll('.ag-modal .ag-card')].map(c => ({
      title: c.querySelector('.ag-card-title')?.textContent,
      meta: c.querySelector('.ag-card-meta')?.textContent,
    })),
    saved: localStorage.getItem('chattering.ag.who'),
  })`);
  assert.equal(allState.allChipCount, '2', 'facet count updates to 2 under Everyone');
  assert.equal(allState.saved, 'all', 'who preference persisted');
  const herCard = allState.cards.find(c => c.title.includes('Segbench'));
  assert.ok(herCard && !herCard.meta.includes('Lilly'), 'never echoes viewer own name on her own card: ' + JSON.stringify(herCard));

  // Switch back to Mine, then open scoped to shared project 'chattering' (0 of hers, 1 of owner's) -> friendly one-click Show everyone's button!
  await evalJs(`document.querySelector('.ag-modal [data-ag-who="mine"]').click(); ArtifactGallery.closeModal(); ArtifactGallery.openModal({ project: 'chattering' }); 1`);
  await until(`document.querySelector('.ag-modal .ag-empty [data-ag-who="all"]') !== null`, 'empty state offers Show everyone’s button in shared project');
  await evalJs(`document.querySelector('.ag-modal .ag-empty [data-ag-who="all"]').click(); 1`);
  await until(`document.querySelectorAll('.ag-modal .ag-card').length === 1 && document.querySelector('.ag-modal .ag-card-title')?.textContent.includes('Chattering Shared Demo')`, 'clicking Show everyone’s reveals shared project artifact');
});
