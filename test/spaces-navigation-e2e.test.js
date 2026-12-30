'use strict';
// Real Chromium E2E test for design/119 Spaces & Quiet Chrome architecture:
// verifies pure 2-row sidebar top (no crushed machine/project labels), machine
// switcher in footer with upward-opening popover, tucked "+ new here ▾", wide
// Space Strip (shown on Home/Spaces, hidden in conversations), collapsible
// Spaces dock with persistence & live ambient badges, unified Jump & Search
// palette (/), Project Overview deep-dive strip with pre-filtered Space links,
// Slim 216px / Compact 54px Rail / Folded corner clearance / 5-tab Phone shell
// / Binary e-ink theme, and zero uncaught page errors.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromiumAvailable } = require('./helpers/chromium.js');
const { viewerBrowser } = require('./helpers/viewer-browser.js');

test('design/119 spaces navigation & quiet chrome across desktop, slim, rail, folded, phone, and e-ink', { timeout: 120000, skip: !chromiumAvailable() }, async t => {
  const { home, base, evaluate: ev, until, size, command, screenshot, exceptions, auth } = await viewerBrowser(t, {
    homeBase: os.homedir(),
    env: { CHATTERING_DISABLE_SYSTEMS: '1' },
  });

  // Create a real named project "alpha" with one session so project scope & overview are populated.
  const projDir = path.join(home, 'Projects', 'alpha');
  fs.mkdirSync(projDir, { recursive: true });
  const piDir = path.join(home, '.pi', 'agent', 'sessions', 'alpha');
  fs.mkdirSync(piDir, { recursive: true });
  const now = new Date().toISOString();
  fs.writeFileSync(path.join(piDir, 'a1.jsonl'), [
    { type: 'session', version: 3, id: 'a1', cwd: projDir },
    { type: 'message', id: 'm1', parentId: null, timestamp: now, message: { role: 'user', content: [{ type: 'text', text: 'Alpha space check' }] } },
    { type: 'message', id: 'm2', parentId: 'm1', timestamp: now, message: { role: 'assistant', content: [{ type: 'text', text: 'Ready in alpha.' }] } },
  ].map(JSON.stringify).join('\n') + '\n');
  assert.equal((await fetch(base + '/api/rescan', { method: 'POST', headers: auth })).status, 200);
  await ev(`load()`);
  await until(`sessions.some(s => projectOf(s) === 'alpha')`, 'alpha session indexed');

  // Seed one signal in project alpha so Feed + Project Deep-Dive work end to end.
  const sigRes = await fetch(base + '/api/signals/ingest', {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      skipClassify: true,
      items: [
        { source: 'github', account: 'tester', sender: 'bot', channel: 'alpha/repo', title: 'Alpha release check', body: 'All green', projects: ['alpha'], dedupeKey: 'sp:gh:1' },
      ],
    }),
  });
  assert.equal(sigRes.status, 200);

  // 1. Desktop Full (288px): Pure Row 1, tucked Row 2, Machine in footer
  await size(1280, 860);
  await until(`document.body.classList.contains('side-layout') && !$('spaceStrip').hidden`, 'desktop home with Space Strip');
  assert.deepEqual(
    await ev(`[...document.querySelectorAll('.side-project-row button')].map(b => b.id)`),
    ['sideHome', 'sideProject', 'sideProjectMore', 'sideSearch'],
    'Row 1 holds only Home, Project pill, and Search',
  );

  // Scope to project "alpha" and verify full legibility (never crushed)
  await ev(`setWorkspaceScope('alpha')`);
  const geomFull = await ev(`(() => {
    const proj = $('sideProject').getBoundingClientRect();
    const mach = $('railMachine').getBoundingClientRect();
    const newBtn = $('sideNew').getBoundingClientRect();
    const newMore = $('sideNewMore').getBoundingClientRect();
    const rowBtns = [...document.querySelectorAll('.side-project-row button')].map(b => b.getBoundingClientRect());
    const singleRow = rowBtns.every(r => Math.abs(r.top - rowBtns[0].top) < 4);
    return {
      projText: $('sideProject').textContent.trim(),
      projW: Math.round(proj.width),
      machInFoot: !!$('railMachine').closest('#sideFootSlot'),
      machText: $('railMachine').querySelector('.rail-initials').textContent.trim(),
      machW: Math.round(mach.width),
      tuckedGap: Math.round(newMore.left - newBtn.right),
      singleRow,
      scrollOverflow: document.documentElement.scrollWidth > innerWidth,
    };
  })()`);
  assert.equal(geomFull.projText, 'alpha');
  assert.ok(geomFull.projW >= 95, `expected legible project width >= 95px, got ${geomFull.projW}px`);
  assert.equal(geomFull.machInFoot, true, 'machine pill lives in footer slot');
  assert.ok(geomFull.machText.length > 0 && !geomFull.machText.endsWith('..'), `machine label legible: ${geomFull.machText}`);
  assert.ok(geomFull.machW >= 40, `machine pill width >= 40px, got ${geomFull.machW}px`);
  assert.ok(geomFull.tuckedGap >= -2 && geomFull.tuckedGap <= 8, `caret tucked beside + new here (gap=${geomFull.tuckedGap}px)`);
  assert.equal(geomFull.singleRow, true, 'Row 1 stays on one clean row');
  assert.equal(geomFull.scrollOverflow, false, 'no horizontal overflow');

  // Machine popover opens upwards from footer without clipping off bottom
  await ev(`settingsState.machines = [{ name: 'spark', url: 'http://127.0.0.1:7433' }]; toggleMachinePop(true, $('railMachine'))`);
  const machPopGeom = await ev(`(() => {
    const p = $('machinePop').getBoundingClientRect();
    const m = $('railMachine').getBoundingClientRect();
    return { hidden: $('machinePop').hidden, bottom: Math.round(p.bottom), top: Math.round(p.top), anchorTop: Math.round(m.top), vh: innerHeight };
  })()`);
  assert.equal(machPopGeom.hidden, false);
  assert.ok(machPopGeom.bottom <= machPopGeom.anchorTop + 2 && machPopGeom.top >= 4, `machinePop opens upwards cleanly: ${JSON.stringify(machPopGeom)}`);
  await ev(`toggleMachinePop(false)`);

  // 2. Wide Space Strip: all 6 spaces reachable, active tab tracks route, hidden inside conversations
  assert.deepEqual(
    await ev(`[...document.querySelectorAll('#spaceStrip .space-tab')].map(b => b.dataset.space)`),
    ['home', 'feed', 'meetings', 'reading', 'artifacts', 'automations'],
  );
  assert.equal(await ev(`document.querySelector('#spaceStrip .space-tab.active')?.dataset.space`), 'home');

  await ev(`document.querySelector('#spaceStrip [data-space="home"]').click()`);
  await until(`document.body.classList.contains('home')`, 'back on Home');
  await screenshot('spaces-01-desktop-home.png');

  // Click through Feed -> Meetings -> Reading -> Gallery -> Automations -> AI Programs -> Compute Graphs
  await ev(`document.querySelector('#spaceStrip [data-space="feed"]').click()`);
  await until(`document.body.classList.contains('systems-page') && document.querySelector('#spaceStrip .space-tab.active')?.dataset.space === 'feed'`, 'Feed space active');
  assert.match(await ev(`document.querySelector('.sys-head h1')?.textContent || ''`), /Feed/);

  await ev(`document.querySelector('#spaceStrip [data-space="meetings"]').click()`);
  await until(`document.body.classList.contains('meetings-page') && document.querySelector('#spaceStrip .space-tab.active')?.dataset.space === 'meetings'`, 'Meetings space active');

  await ev(`document.querySelector('#spaceStrip [data-space="reading"]').click()`);
  await until(`document.body.classList.contains('reading-page') && document.querySelector('#spaceStrip .space-tab.active')?.dataset.space === 'reading'`, 'Reading space active');

  await ev(`document.querySelector('#spaceStrip [data-space="artifacts"]').click()`);
  await until(`document.body.classList.contains('artifacts-page') && document.querySelector('#spaceStrip .space-tab.active')?.dataset.space === 'artifacts'`, 'Gallery space active');

  await ev(`document.querySelector('#spaceStrip [data-space="automations"]').click()`);
  await until(`document.body.classList.contains('systems-page') && document.querySelector('#spaceStrip .space-tab.active')?.dataset.space === 'automations'`, 'Automations space active');
  assert.match(await ev(`document.querySelector('.sys-head h1')?.textContent || ''`), /Automations/);

  // Automations -> Compute Graphs sub-tab
  await ev(`document.querySelector('[data-sys-tab="graphs"]').click()`);
  await until(`location.hash.includes('systems=graphs') && document.querySelector('#spaceStrip .space-tab.active')?.dataset.space === 'automations'`, 'Compute Graphs sub-tab active inside Automations');

  // Automations -> AI Programs sub-tab keeps Automations active in Space Strip and shows matching sub-tabs
  await ev(`document.querySelector('[data-act="open-programs"]').click()`);
  await until(`viewKind === 'programs' && document.querySelector('#spaceStrip .space-tab.active')?.dataset.space === 'automations' && !!document.querySelector('[data-auto-go="#systems"]')`, 'AI Programs unified inside Automations');

  // Opening a conversation hides #spaceStrip completely (0px overhead while thinking/reading)
  await ev(`openPanelConversation(sessions.find(s => projectOf(s) === 'alpha').key)`);
  await until(`(viewKind === 'conversation' || viewKind === 'v2') && $('spaceStrip').hidden`, 'Space Strip hidden inside conversation');
  await screenshot('spaces-02-desktop-chat-quiet.png');

  // 3. Collapsible Spaces dock: folded by default, live ambient badges update in-place without renderAgentsPop, zero DOM churn on steady ticks
  assert.equal(await ev(`document.querySelector('#agentsLegacy details.ag-spaces')?.open`), false, 'Spaces dock starts folded');
  await ev(`window.updateSpaceBadges({ recording: true, unreadSignals: 5, readingTodo: 3, activeSystems: 2 })`);
  await until(`!$('sideHomeDot').hidden && document.querySelector('#agentsLegacy details.ag-spaces summary')?.textContent.includes('Rec')`, 'Live Rec badge surfaces in-place while folded without renderAgentsPop');
  const legacyChurn = await ev(`(async () => {
    renderAgentsPop(false);
    let muts = 0;
    const mo = new MutationObserver(ms => { muts += ms.length; });
    mo.observe($('agentsLegacy'), { childList: true, subtree: true, attributes: true });
    for (let i = 0; i < 10; i++) renderAgentsPop(false);
    await new Promise(r => setTimeout(r, 10));
    mo.disconnect();
    return muts;
  })()`);
  assert.equal(legacyChurn, 0, 'Repeated steady-state renderAgentsPop() causes 0 DOM mutations in #agentsLegacy');

  // Expand Spaces dock and verify waveform icon (no <rect rx="3"> mic collision!) and persistence across reload
  await ev(`document.querySelector('#agentsLegacy details.ag-spaces summary').click()`);
  await until(`document.querySelector('#agentsLegacy details.ag-spaces')?.open === true`, 'Spaces dock expands');
  await screenshot('spaces-03-dock-expanded.png');
  const meetingsSvgHasMicRect = await ev(`!!document.querySelector('#sideMeetings svg rect')`);
  assert.equal(meetingsSvgHasMicRect, false, 'Meetings uses distinct waveform icon, not mic rect');
  const dockRowsGeom = await ev(`[...document.querySelectorAll('#agentsLegacy .ag-space-row')].map(b => ({ id: b.id, w: Math.round(b.getBoundingClientRect().width), label: b.querySelector('.ag-sp-label')?.textContent.trim(), labelW: Math.round(b.querySelector('.ag-sp-label')?.getBoundingClientRect().width || 0) }))`);
  assert.equal(dockRowsGeom.length, 6, 'all 6 Space rows present in expanded dock');
  for (const r of dockRowsGeom) {
    assert.ok(r.w >= 200 && r.labelW >= 30, `Space dock row ${r.id} renders full width and visible label: ${JSON.stringify(r)}`);
  }
  await ev(`window.beforeSpacesReload = true`);
  await command('Page.reload');
  await until(`!window.beforeSpacesReload && document.querySelector('#agentsLegacy details.ag-spaces')?.open === true`, 'Spaces dock open state persists across reload');
  await ev(`document.querySelector('#agentsLegacy details.ag-spaces summary').click()`); // fold back cleanly

  // 4. Unified Search & Jump Palette (#sideSearch / /)
  await ev(`$('sideSearch').click()`);
  await until(`!$('searchOverlay').hidden && document.querySelectorAll('#searchModalResults [data-jump-space]').length >= 6`, 'Jump palette opens with Spaces immediately when empty');
  await screenshot('spaces-04-jump-palette.png');
  await ev(`(() => { const i = $('searchModalInput'); i.value = 'meet'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await until(`document.querySelectorAll('#searchModalResults [data-jump-space]').length === 1 && document.querySelector('#searchModalResults [data-jump-space]')?.dataset.jumpSpace === 'meetings'`, 'Typing "meet" narrows Spaces strictly to Meetings');
  await ev(`$('searchModalInput').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))`);
  await until(`$('searchOverlay').hidden && document.body.classList.contains('meetings-page')`, 'Enter jumps directly to Meetings');

  // 5. Project Overview Deep-Dive strip with pre-filtered Space links & accurate project counts (no 404 /api/artifacts)
  await ev(`performance.clearResourceTimings(); showProjectOverview('alpha')`);
  await until(`viewKind === 'project' && !!$('pDeepDive') && $('spaceStrip').hidden`, 'Project overview renders deep-dive strip without Space Strip');
  await until(`document.querySelector('#pDeepDive [data-pd-count="feed"]')?.textContent.trim() === '1'`, 'Project deep-dive surfaces accurate project-scoped Feed count');
  const badArtifactsReq = await ev(`performance.getEntriesByType('resource').some(e => /\\/api\\/artifacts\\?/.test(e.name))`);
  assert.equal(badArtifactsReq, false, 'Project overview reuses ArtifactGallery count without bogus /api/artifacts? 404 request');
  await ev(`document.querySelector('#pDeepDive [data-p-deep="feed"]').click()`);
  await until(`document.body.classList.contains('systems-page') && location.hash.includes('project=alpha') && document.querySelector('[data-act="clear-project-filter"]')?.textContent.includes('alpha')`, 'Project deep-dive opens Feed pre-filtered to alpha');
  await ev(`document.querySelector('[data-act="clear-project-filter"]').click()`);
  await until(`!document.querySelector('[data-act="clear-project-filter"]')`, 'Clearing project filter pill works');

  // 6. Slim 216px, Compact 54px Rail, and Folded corner clearance
  await ev(`goHome(); setSideMode('slim')`);
  await until(`document.body.classList.contains('side-slim')`, 'Slim mode active');
  const geomSlim = await ev(`(() => {
    const btns = [...document.querySelectorAll('.side-project-row button')].map(b => b.getBoundingClientRect());
    const proj = $('sideProject').getBoundingClientRect();
    return {
      singleRow: btns.every(r => Math.abs(r.top - btns[0].top) < 4),
      projW: Math.round(proj.width),
      overflow: document.documentElement.scrollWidth > innerWidth,
    };
  })()`);
  assert.equal(geomSlim.singleRow, true, 'Slim 216px keeps Row 1 on a single clean row');
  assert.ok(geomSlim.projW >= 60, `Slim project button stays legible (>= 60px), got ${geomSlim.projW}px`);
  assert.equal(geomSlim.overflow, false);

  await ev(`setSideMode('rail')`);
  await until(`document.body.classList.contains('side-rail') && $('compactRailSearch').checkVisibility()`, 'Compact 54px rail active with Search button');
  await ev(`$('compactRailSearch').click()`);
  await until(`!$('searchOverlay').hidden`, 'Compact rail Search opens Jump palette');
  await ev(`searchModalClose()`);

  await ev(`setSideMode('full'); setSideFold(true)`);
  await until(`document.body.classList.contains('side-fold') && $('sideUnfold').checkVisibility()`, 'Sidebar folded');
  const foldClearance = await ev(`(() => {
    const u = $('sideUnfold').getBoundingClientRect();
    const f = $('filesToggle').getBoundingClientRect();
    const first = document.querySelector('#spaceStrip .space-tab')?.getBoundingClientRect();
    const last = [...document.querySelectorAll('#spaceStrip .space-tab')].at(-1)?.getBoundingClientRect();
    return { unfoldR: Math.round(u.right), firstL: Math.round(first.left), filesL: Math.round(f.left), lastR: Math.round(last.right) };
  })()`);
  assert.ok(foldClearance.firstL >= foldClearance.unfoldR, `unfold button never covers first Space tab: ${JSON.stringify(foldClearance)}`);
  assert.ok(foldClearance.lastR <= foldClearance.filesL + 1, `files toggle never covers last Space tab: ${JSON.stringify(foldClearance)}`);
  await ev(`setSideFold(false)`);

  // 7. Phone Shell (390x844): clean 5 tabs + Space Strip on Home/Spaces, hidden in chat
  await size(390, 844, true);
  await until(`document.body.classList.contains('phone-shell')`, 'Phone shell active');
  assert.deepEqual(
    await ev(`[...document.querySelectorAll('#phoneBar [data-phone-tab]')].map(b => b.dataset.phoneTab)`),
    ['agents', 'gantt', 'new', 'files'],
    'Phone bottom bar restored to 5 clean thumb targets (+ You)',
  );
  assert.equal(await ev(`$('spaceStrip').checkVisibility()`), true, 'Space Strip visible on Phone Home');
  assert.equal(await ev(`[...document.querySelectorAll('#phoneBar > button, #phoneBar > .pb-slot')].every(b => b.getBoundingClientRect().width >= 60 && b.getBoundingClientRect().height >= 44)`), true, 'Every phone tab is spacious and finger-sized');
  await ev(`document.querySelector('#spaceStrip [data-space="feed"]').click()`);
  await until(`document.body.classList.contains('systems-page') && document.querySelector('#phoneBar [data-phone-tab="gantt"]').getAttribute('aria-pressed') === 'true'`, 'Feed reachable on Phone and lights Home tab');
  await screenshot('spaces-05-phone-feed.png');

  // 8. Binary e-ink theme check
  await size(1280, 860, false);
  await ev(`goHome(); selectTheme('eink')`);
  await until(`document.documentElement.dataset.themeMode === 'binary' && $('spaceStrip').checkVisibility()`, 'Binary e-ink renders Space Strip cleanly');
  assert.equal(await ev(`document.documentElement.scrollWidth <= innerWidth`), true, 'No overflow on e-ink');

  assert.deepEqual(exceptions, [], 'Zero uncaught browser errors');
});
