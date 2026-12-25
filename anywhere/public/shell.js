/* Chattering Anywhere, the phone's page (design/85).

   Pairs this phone with a computer (the code shown in Chattering's
   settings), connects to it through the relay, and runs Chattering from it
   in a frame. Everything the frame asks for comes here (from the service
   worker, or from inside.js for live connections) and goes through the
   encrypted tunnel.

   Kept on this phone (IndexedDB, this site only): per paired computer, its
   id and name, and this phone's key for it — a key the browser created and
   will not let any script read out. And, once notifications are turned on,
   the key this phone's notification address is bound to (design/100).
   Nothing else. */
(function () {
  'use strict';
  const P = window.AnywhereProtocol, C = window.AnywhereClient;
  const RELAY = location.origin;
  // What agents make shows at its own address, previews.<this relay> (below).
  const PREVIEW = P.previewOrigin(location.origin);
  const $ = id => document.getElementById(id);
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
  const standalone = () => matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  // Inside the Android app (it carries this page itself, design/86), or in
  // an Android browser that could have it.
  const APP = !!window.ChatteringApp;
  const ANDROID_WEB = !APP && /Android/.test(navigator.userAgent);
  const APK_URL = 'https://github.com/MaximeRivest/chattering/releases/download/android/Chattering-android.apk';
  const getApp = ANDROID_WEB ? `<p class="hint app-offer">On Android, the Chattering app does this more safely: <a href="${APK_URL}">get the app</a>, then scan the same code.</p>` : '';
  // "Use the Android app": an intent URL that opens the app with this code
  // when it is installed (the app's package, whatever handles links), and
  // downloads it when it is not. The code rides in the path (an intent URL
  // has no room for a # of its own); it goes from Chrome to the app on this
  // phone, never to a server.
  // (Its own scheme: Chrome hands an intent URL to an app for a scheme of
  // its own, not for https.)
  const appIntent = code => `intent://pair/${[code.homeId, code.id, code.secret].join('.')}?${code.name ? 'n=' + encodeURIComponent(code.name) + '&' : ''}${code.expires ? 'e=' + Math.floor(code.expires / 1000) + '&' : ''}r=${encodeURIComponent(location.host)}` +
    `#Intent;scheme=chattering;package=app.rockfrog.chattering;S.browser_fallback_url=${encodeURIComponent(APK_URL)};end`;

  /* ---- storage ---- */
  let dbp = null;
  const db = () => dbp || (dbp = new Promise((res, rej) => {
    const r = indexedDB.open('chattering-anywhere', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  }));
  const kv = async (mode, fn) => { const d = await db(); return new Promise((res, rej) => { const tx = d.transaction('kv', mode); const r = fn(tx.objectStore('kv')); tx.oncomplete = () => res(r && r.result); tx.onerror = () => rej(tx.error); }); };
  const kvGet = k => kv('readonly', s => s.get(k));
  const kvSet = (k, v) => kv('readwrite', s => s.put(v, k));

  let homes = [];          // [{ homeId, name, deviceId, key: { privateKey, spki }, user, pairedAt }]
  let active = null;       // homeId
  let tunnel = null;       // the live tunnel, or null
  let connecting = null;   // a connect() in flight
  let ctl = null;          // its AbortController
  let connectStartedAt = 0;
  let retryTimer = null, backoff = 0;
  let frame = null;        // the app's iframe
  let frameReady = false;  // true once the app frame actually loaded (not a 503 fallback)
  let frameLoadTimer = null;
  let frameRetries = 0;
  let lastWakeAt = 0;
  let retryHintTimer = null;
  const waiters = new Set();
  const homeOf = id => homes.find(h => h.homeId === id) || null;
  const saveHomes = () => kvSet('homes', homes.map(h => ({ ...h })));

  /* ---- screens ---- */
  const stage = $('stage');
  function show(html, cls = '') {
    clearTimeout(retryHintTimer); retryHintTimer = null;
    stage.className = 'stage ' + cls;
    stage.hidden = false;
    $('card').innerHTML = html;
    document.body.classList.remove('app-open');
  }
  const mark = '<div class="mark" aria-hidden="true"></div>';
  const link = (label, id, primary) => `<button type="button" class="${primary ? 'primary' : 'ghost'}" id="${id}">${label}</button>`;
  const PRIVACY = `<details class="about"><summary>How private is this?</summary>
    <p>Your phone and your computer talk to each other directly, encrypted from end to end. When they cannot reach each other directly, the relay passes the encrypted data along without being able to read it.</p>
    <p>The relay keeps no record of what passes through it. It cannot see your conversations, your files or your keys. It only sees that a phone and a computer are connecting, from which internet addresses, and how much data they exchange.</p>
    <p>This phone keeps one key per computer. The browser created that key and will not let any script read it out, and nothing else is stored here.</p></details>`;

  // The first screen: how to add this device. In the app, the scanner and a
  // code the browser left on the clipboard; anywhere, a box to paste a link.
  const DESKTOP = !APP && !IOS && !/Android/.test(navigator.userAgent);
  function showWelcome() {
    const IOS_ICON = IOS && standalone();
    const how = APP
      ? `<button type="button" class="primary big" id="scanCode">Scan the pairing code</button>
         <div id="clipOffer"></div>
         <p class="hint">On your computer: Chattering → <b>Settings → Machines → Add a device</b> shows the code.</p>`
      : DESKTOP
        ? `<ol class="how"><li>On the computer running Chattering: <b>Settings → Machines → Add a device</b>.</li><li>Press <b>Use this browser</b> there if you are looking at it from here, or copy its link.</li><li>Paste the link below.</li></ol>`
        // The home-screen icon on an iPhone: the Camera opens a code in
        // Safari, not here, and Safari's storage is not this icon's. Safari
        // copies the code (iosChoice); this icon pastes it.
        : IOS_ICON
        ? `<ol class="how"><li>On your computer, open Chattering → <b>Settings → Machines → Add a device</b>.</li><li>Scan the code with the Camera; in Safari choose <b>On the home screen</b> (that copies the code).</li><li>Come back to this icon and tap <b>Paste the code</b>.</li></ol>
           <button type="button" class="primary big" id="pasteCode">Paste the code</button>`
        : `<ol class="how"><li>On your computer, open Chattering → <b>Settings → Machines</b>.</li><li>Press <b>Add a device</b>.</li><li>Scan the code with this device's camera.</li></ol>`;
    show(`${mark}<h1>Chattering, anywhere</h1>
      <p class="lead">Use Chattering on this ${DESKTOP ? 'computer' : 'device'}, from anywhere, straight from your own computer.</p>
      ${how}
      ${homes.length ? `<div class="homes">${homes.map(h => `<button type="button" class="home" data-home="${esc(h.homeId)}"><span class="dot"></span>${esc(h.name)}</button>`).join('')}</div>` : ''}
      <form class="paste" id="pasteForm"><label for="pasteLink">${APP ? 'or paste the link shown under the code' : 'paste the link'}</label><div class="row"><input id="pasteLink" type="url" inputmode="url" autocomplete="off" spellcheck="false" placeholder="https://…#pair=…"><button type="submit" class="${DESKTOP ? 'primary' : ''}">Pair</button></div></form>
      ${APP ? `<button type="button" class="ghost small" id="useServer">Use a server address instead (Tailscale, home network)</button>` : getApp}
      ${PRIVACY}`, 'welcome');
    stage.dataset.screen = 'welcome';
    bindHomes();
    const form = $('pasteForm');
    if (form) form.onsubmit = e => {
      e.preventDefault();
      const v = $('pasteLink').value.trim();
      let u = null;
      try { u = new URL(v); } catch {}
      const code = u && (u.protocol === 'https:' || u.origin === location.origin) && P.readPairingLink(u.hash);
      if (!code) { $('pasteLink').setCustomValidity('This is not a pairing link.'); $('pasteLink').reportValidity(); return; }
      if (APP) return window.ChatteringApp.openLink(u.href);
      if (u.origin !== location.origin) { location.href = u.href; return; }
      history.replaceState(null, '', '/');
      if (ANDROID_WEB) androidChoice(code); else pair(code);
    };
    const pl = $('pasteLink'); if (pl) pl.oninput = () => pl.setCustomValidity('');
    const us = $('useServer'); if (us) us.onclick = () => window.ChatteringApp.useServerAddress();
    const sc = $('scanCode'); if (sc) sc.onclick = () => window.ChatteringApp.scanCode();
    const pc = $('pasteCode'); if (pc) pc.onclick = async () => {
      // Safari asks the person to confirm with its own Paste button; if
      // the clipboard cannot be read, the field below takes the link.
      let v = '';
      try { v = await navigator.clipboard.readText(); } catch {}
      const field = $('pasteLink');
      if (!field) return;
      field.value = String(v || '').trim();
      field.setCustomValidity(''); // an earlier empty try would block the form
      if (field.value) form.requestSubmit ? form.requestSubmit() : form.dispatchEvent(new Event('submit', { cancelable: true }));
      else { field.focus(); field.setCustomValidity('Nothing was copied. Copy the link shown under the code on your computer, then paste it here.'); field.reportValidity(); }
    };
    checkClipboard();
  }
  // A code the browser copied before the app was installed: offered here.
  function checkClipboard() {
    const box = $('clipOffer');
    if (!APP || !box || !window.ChatteringApp.clipboardPairingLink) return;
    let link = '';
    try { link = window.ChatteringApp.clipboardPairingLink() || ''; } catch {}
    let code = null;
    try { code = link && P.readPairingLink(new URL(link).hash); } catch {}
    if (!code || !usable(code) || (homeOf(code.homeId) && homeOf(code.homeId).deviceId)) { box.innerHTML = ''; if (code && !usable(code)) { try { window.ChatteringApp.clearClipboardLink(); } catch {} } return; }
    const mins = code.expires ? Math.max(1, Math.round((code.expires - Date.now()) / 60000)) : 0;
    box.innerHTML = `<div class="clip-offer"><p>Pair with <b>${esc(code.name || 'your computer')}</b>? You copied its code${mins ? `; it works for ${mins} more minute${mins === 1 ? '' : 's'}` : ' a moment ago'}.</p>
      <div class="row"><button type="button" class="primary" id="clipPair">Pair</button><button type="button" class="ghost" id="clipNo">Not now</button></div></div>`;
    $('clipPair').onclick = () => { try { window.ChatteringApp.clearClipboardLink(); } catch {} window.ChatteringApp.openLink(link); };
    $('clipNo').onclick = () => { try { window.ChatteringApp.clearClipboardLink(); } catch {} box.innerHTML = ''; };
  }
  // The app came to the front (the clipboard is readable only then).
  window.anywhereAppFocus = () => { if (stage.dataset.screen === 'welcome' && !stage.hidden) checkClipboard(); };

  const STEPS = [['relay', 'Finding'], ['connecting', 'Connecting'], ['securing', 'Securing'], ['ready', 'Ready']];
  function showConnecting(name, step, { pairing = false } = {}) {
    clearTimeout(retryHintTimer); retryHintTimer = null;
    const idx = Math.max(0, STEPS.findIndex(s => s[0] === step));
    const html = `<div class="link-art ${esc(step)}" aria-hidden="true"><span class="node phone"></span><span class="wire"><i></i><i></i><i></i></span><span class="node computer"></span><span class="lock"></span></div>
      <h1>${pairing ? 'Pairing with' : 'Connecting to'} <b>${esc(name || 'your computer')}</b></h1>
      <ol class="steps">${STEPS.map(([k, label], i) => `<li class="${i < idx ? 'done' : i === idx ? 'now' : ''}">${label}${k === 'relay' ? ' ' + esc(name || 'it') : ''}</li>`).join('')}</ol>
      ${!pairing ? `<button type="button" class="ghost small" id="retryConnect" hidden>Try again</button>` : ''}
      ${homes.length > 1 && !pairing ? `<button type="button" class="ghost small" id="switchHome">Another computer…</button>` : ''}
      ${pairing ? `<button type="button" class="ghost small" id="cancelPair">Cancel</button>` : ''}`;
    if (stage.dataset.screen === 'connecting' && !stage.hidden && !document.body.classList.contains('app-open')) {
      $('card').innerHTML = html;
    } else show(html, 'connecting');
    stage.dataset.screen = 'connecting';
    const rc = $('retryConnect');
    if (rc) {
      rc.onclick = () => reconnectFresh('manual');
      retryHintTimer = setTimeout(() => { const b = $('retryConnect'); if (b) b.hidden = false; }, 6000);
    }
    const sw = $('switchHome'); if (sw) sw.onclick = openSheet;
    const cp = $('cancelPair'); if (cp) cp.onclick = startOver;
  }
  function showWaiting(home, { pairing = false } = {}) {
    if (frameReady && !pairing) return pill(`Waiting for <b>${esc(home.name)}</b> to come online…`, 'wait');
    show(`<div class="link-art waiting" aria-hidden="true"><span class="node phone"></span><span class="wire"><i></i><i></i><i></i></span><span class="node computer asleep"></span></div>
      <h1><b>${esc(home.name)}</b> is not online</h1>
      <p class="lead">It may be asleep, turned off, or without internet. This page connects by itself the moment it is back.</p>
      <div class="actions">${homes.length > 1 ? link('Another computer…', 'switchHome') : ''}${link('Start over', 'startOver')}</div>`, 'waiting');
    stage.dataset.screen = 'waiting';
    const sw = $('switchHome'); if (sw) sw.onclick = openSheet;
    $('startOver').onclick = startOver;
  }
  // Every screen that stops has a way on: the actions it names, then (in the
  // app) scanning a new code, then starting over. Never a dead end.
  function showProblem(title, text, actions = [], cls = 'problem', { scan = false } = {}) {
    stage.dataset.screen = 'problem';
    const all = actions.slice();
    if (scan && APP) all.push(['Scan a new code', 'scanNew', !all.some(a => a[2]), () => window.ChatteringApp.scanCode()]);
    all.push(['Start over', 'startOver', !all.some(a => a[2]), startOver]);
    show(`${mark}<h1>${title}</h1><p class="lead">${text}</p><div class="actions">${all.map(a => link(a[0], a[1], a[2])).join('')}</div>`, cls);
    for (const a of all) { const b = $(a[1]); if (b) b.onclick = a[3]; }
  }
  function removeFrame() {
    clearTimeout(frameLoadTimer); frameLoadTimer = null;
    frameReady = false;
    frameRetries = 0;
    if (frame) { frame.remove(); frame = null; }
  }
  // Back to the beginning: the computer this device uses, or the first screen.
  function startOver() {
    if (pairCtl) { pairCtl.abort(); pairCtl = null; }
    drop();
    removeFrame();
    hidePill();
    try { history.replaceState(null, '', '/'); } catch {}
    const h = homeOf(active);
    if (h) connect(h); else showWelcome();
  }

  // Codes that cannot work again on this device: one that paired, or one the
  // computer refused (used, or expired). Kept to never offer them twice.
  const SPENT = 'anywhere-spent-codes';
  const spent = () => { try { return JSON.parse(localStorage.getItem(SPENT) || '[]'); } catch { return []; } };
  const markSpent = id => { try { localStorage.setItem(SPENT, JSON.stringify(spent().filter(x => x !== id).concat(id).slice(-50))); } catch {} };
  const expired = code => !!(code.expires && code.expires < Date.now() + 10000);
  const usable = code => !expired(code) && !spent().includes(code.id);
  const DEAD_CODE = ['This code does not work any more', 'Codes work once, for ten minutes. On your computer, press <b>Add a device</b> again for a new one, then scan it.'];

  let pillTimer = null;
  function pill(html, kind = '', ms = 0) {
    const p = $('pill');
    p.innerHTML = '<span class="pill-text">' + html + '</span>';
    p.className = 'pill show ' + kind;
    p.hidden = false;
    clearTimeout(pillTimer);
    if (ms) pillTimer = setTimeout(hidePill, ms);
  }
  function hidePill() { const p = $('pill'); p.classList.remove('show'); clearTimeout(pillTimer); pillTimer = setTimeout(() => { p.hidden = true; }, 400); }

  /* ---- the computers on this phone ---- */
  function openSheet() {
    const s = $('sheet');
    s.innerHTML = `<div class="sheet-card" role="dialog" aria-label="Your computers">
      <h2>Your computers</h2>
      <div class="homes">${homes.map(h => `<div class="home-row"><button type="button" class="home${h.homeId === active ? ' on' : ''}" data-home="${esc(h.homeId)}"><span class="dot"></span>${esc(h.name)}${h.user && h.user.name ? `<small>as ${esc(h.user.name)}</small>` : ''}</button><button type="button" class="ghost small" data-forget="${esc(h.homeId)}" title="Forget it on this phone">Forget</button></div>`).join('')}</div>
      <h3>Add a computer</h3>
      <p class="hint">On that computer's own screen: Chattering → <b>Settings → Machines → Add a device</b>.${APP ? '' : IOS && standalone()
        ? ' Scan its code with the Camera; in Safari choose <b>On the home screen</b> (that copies the code), then come back here.'
        : ' Copy the link under its code (or scan the code; it opens this page).'}</p>
      ${APP ? '<button type="button" class="primary" id="sheetScan">Scan the code</button>'
        : '<button type="button" class="primary" id="sheetPaste">Paste the code</button><form class="paste" id="sheetPasteForm" hidden><div class="row"><input id="sheetPasteLink" type="url" inputmode="url" autocomplete="off" spellcheck="false" placeholder="https://…#pair=…"><button type="submit">Pair</button></div></form>'}
      ${PRIVACY}
      <button type="button" class="ghost" id="sheetClose">Close</button></div>`;
    s.hidden = false;
    requestAnimationFrame(() => s.classList.add('show'));
    $('sheetClose').onclick = closeSheet;
    s.onclick = e => { if (e.target === s) closeSheet(); };
    const scan = $('sheetScan'); if (scan) scan.onclick = () => { closeSheet(); window.ChatteringApp.scanCode(); };
    // A code from another computer, pasted: the same as one in the address.
    const take = async v => {
      let code = null;
      try { const u = new URL(String(v || '').trim()); if (u.protocol === 'https:' || u.origin === location.origin) code = P.readPairingLink(u.hash); } catch {}
      if (!code) return false;
      closeSheet();
      if (await takeCode(code)) switchTo(active);
      return true;
    };
    const paste = $('sheetPaste');
    if (paste) paste.onclick = async () => {
      let v = '';
      try { v = await navigator.clipboard.readText(); } catch {}
      if (await take(v)) return;
      const f = $('sheetPasteForm'), field = $('sheetPasteLink');
      f.hidden = false; field.focus();
      field.setCustomValidity(v ? 'This is not a pairing link.' : 'Nothing was copied. Copy the link shown under the code on that computer, then paste it here.');
      field.reportValidity();
    };
    const form = $('sheetPasteForm');
    if (form) {
      $('sheetPasteLink').oninput = e => e.target.setCustomValidity('');
      form.onsubmit = async e => { e.preventDefault(); const field = $('sheetPasteLink'); if (!(await take(field.value))) { field.setCustomValidity('This is not a pairing link.'); field.reportValidity(); } };
    }
    bindHomes();
    s.querySelectorAll('[data-forget]').forEach(b => b.onclick = async () => {
      const h = homeOf(b.dataset.forget);
      if (!h || !confirm(`Forget ${h.name} on this phone? To use it again you will scan a new code.`)) return;
      homes = homes.filter(x => x !== h);
      await saveHomes();
      if (active === h.homeId) { closeSheet(); switchTo(homes[0] ? homes[0].homeId : null); }
      else openSheet();
    });
  }
  function closeSheet() { const s = $('sheet'); s.classList.remove('show'); s.style.pointerEvents = 'none'; setTimeout(() => { s.hidden = true; s.style.pointerEvents = ''; }, 250); }
  function bindHomes() {
    document.querySelectorAll('[data-home]').forEach(b => b.onclick = () => { closeSheet(); switchTo(b.dataset.home); });
  }
  async function switchTo(homeId) {
    if (homeId === active && (tunnel || connecting)) return;
    drop();
    active = homeId;
    await kvSet('active', active);
    removeFrame();
    if (!active) return showWelcome();
    const h = homeOf(active);
    history.replaceState(null, '', '/');
    connect(h);
  }
  function drop() {
    clearTimeout(retryTimer); retryTimer = null;
    clearTimeout(frameLoadTimer); frameLoadTimer = null;
    clearTimeout(retryHintTimer); retryHintTimer = null;
    if (ctl) { const c = ctl; ctl = null; c.abort(); }
    connecting = null;
    if (tunnel) { const t = tunnel; tunnel = null; t.close(); }
  }

  /* ---- connecting ---- */
  async function connect(home) {
    if (connecting) return connecting;
    clearTimeout(retryTimer); retryTimer = null;
    const myCtl = ctl = new AbortController();
    connectStartedAt = Date.now();
    if (!frameReady) showConnecting(home.name, 'relay');
    else pill(`Reconnecting to <b>${esc(home.name)}</b>…`, 'wait');
    const p = C.connect({
      relay: RELAY, homeId: home.homeId, name: P.deviceLabel(navigator.userAgent), signal: myCtl.signal,
      device: { id: home.deviceId, privateKey: home.key.privateKey, spki: home.key.spki },
      onStatus: s => { if (myCtl.signal.aborted) return; if (s === 'waiting') showWaiting(home); else if (!frameReady) showConnecting(home.name, s); },
    }).then(t => { adopt(t, home); return t; }, e => { failed(e, home); return null; })
      .finally(() => { if (connecting === p) connecting = null; if (ctl === myCtl) ctl = null; });
    connecting = p;
    return p;
  }
  function failed(e, home) {
    if (e.code === 'aborted' || home.homeId !== active) return;
    if (e.code === 'refused' && (e.why === 'removed' || e.why === 'unknown')) {
      homes = homes.filter(h => h !== home);
      saveHomes();
      removeFrame();
      hidePill();
      return showProblem(`This device was removed from <b>${esc(home.name)}</b>`, 'To use it again, press <b>Add a device</b> in Chattering on that computer (Settings → Machines) and scan the new code.', homes.length ? [['Your other computers', 'others', false, openSheet]] : [], 'problem', { scan: true });
    }
    if (e.code === 'refused' && e.why === 'bad-signature') {
      removeFrame();
      hidePill();
      return showProblem(`<b>${esc(home.name)}</b> did not recognise this device`, 'Its key here no longer matches. Forget the computer here, then press <b>Add a device</b> on it and scan the new code.', [['Your computers', 'others', false, openSheet]], 'problem', { scan: true });
    }
    if (e.code === 'forged') {
      removeFrame();
      hidePill();
      return showProblem('This connection could not be verified', `Something between this phone and <b>${esc(home.name)}</b> did not prove to be your computer, so nothing was sent. This can happen on a network that tampers with connections. Try again on another network.`, [['Try again', 'retry', true, () => connect(home)]], 'problem danger');
    }
    // Anything else passes: no internet, the relay restarting, no path yet.
    const why = e.code === 'relay' ? (navigator.onLine === false ? 'This phone is offline.' : 'The relay cannot be reached right now.') : e.code === 'refused' ? esc(e.message) : 'No network path to your computer yet.';
    if (frameReady) pill(`${why} Retrying…`, 'wait');
    else showProblem(`Cannot reach <b>${esc(home.name)}</b> yet`, `${why} This page keeps trying by itself.`, [['Try now', 'retry', true, () => connect(home)]].concat(homes.length > 1 ? [['Another computer…', 'others', false, openSheet]] : []));
    later(home);
  }
  function later(home) {
    if (document.hidden) return; // tried again when the phone shows the page
    backoff = Math.min(backoff ? backoff * 2 : 1000, 15000);
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => { if (active === home.homeId && !tunnel) connect(home); }, backoff);
  }
  function adopt(t, home) {
    if (home.homeId !== active) { t.close(); return; }
    tunnel = t;
    backoff = 0;
    let dirty = false;
    if (t.home && t.home.name && t.home.name !== home.name) { home.name = t.home.name; dirty = true; }
    if (t.user && (!home.user || home.user.name !== t.user.name)) { home.user = t.user; dirty = true; }
    if (dirty) saveHomes();
    t.onLost(why => {
      if (tunnel !== t) return;
      tunnel = null;
      if (/removed|turned off/.test(why)) return failed(Object.assign(new Error(why), { code: 'refused', why: /removed/.test(why) ? 'removed' : 'off' }), home);
      if (!document.hidden) connect(home);
    });
    for (const w of [...waiters]) w(t);
    waiters.clear();
    if (!frameReady) {
      showConnecting(home.name, 'ready');
      if (frame) { frame.remove(); frame = null; }
      clearTimeout(frameLoadTimer); frameLoadTimer = null;
      openApp(home);
    }
    t.path().then(p => {
      const how = p === 'relay' ? 'through the relay (encrypted)' : p === 'direct' ? 'directly' : '';
      pill(`Connected to <b>${esc(home.name)}</b>${how ? ' · ' + how : ''}${homes.length > 1 ? ' <button type="button" data-switch>switch</button>' : ''}`, 'ok', homes.length > 1 ? 5000 : 2600);
      const sw = document.querySelector('#pill [data-switch]'); if (sw) sw.onclick = () => { hidePill(); openSheet(); };
    });
  }
  // A request waits for the tunnel (a reconnection after the phone slept).
  function ready(ms = 45000) {
    if (tunnel) return Promise.resolve(tunnel);
    const h = homeOf(active);
    if (h && !connecting && !document.hidden) connect(h);
    return new Promise((res, rej) => {
      const w = t => { clearTimeout(timer); res(t); };
      const timer = setTimeout(() => { waiters.delete(w); rej(new Error('not connected to your computer')); }, ms);
      waiters.add(w);
    });
  }

  /* ---- the app ---- */
  function openApp(home) {
    clearTimeout(frameLoadTimer); frameLoadTimer = null;
    frameReady = false;
    const f = document.createElement('iframe');
    frame = f;
    f.id = 'app';
    f.title = 'Chattering';
    f.allow = 'microphone; camera; clipboard-read; clipboard-write; fullscreen; autoplay; screen-wake-lock; display-capture; web-share';
    f.setAttribute('allowfullscreen', '');
    const where = location.pathname.startsWith('/_anywhere/') ? '/' : location.pathname + location.search + location.hash;
    f.src = where || '/';
    // If the service worker fell back to its 503 error page while the tunnel
    // was reconnecting, reload once the tunnel is ready instead of hiding the
    // connecting screen over a broken error document.
    const isFallbackDoc = () => {
      try {
        const doc = f.contentDocument;
        if (!doc || !doc.body) return false;
        if (doc.getElementById('view') || doc.querySelector('script[src*="/_anywhere/inside.js"]')) return false;
        return /Not connected to your computer|One moment/i.test(doc.body.textContent || '');
      } catch { return false; }
    };
    const retryFrame = () => {
      if (frame !== f || frameReady) return;
      clearTimeout(frameLoadTimer); frameLoadTimer = null;
      const h = home || homeOf(active);
      if (!h || h.homeId !== active) return;
      if (frameRetries < 2) {
        frameRetries++;
        if (tunnel) {
          tunnel.ping(4000).then(() => {
            if (frame !== f || frameReady || active !== h.homeId) return;
            f.remove(); frame = null;
            openApp(h);
          }, () => { if (tunnel) tunnel.close(); });
        } else connect(h);
        return;
      }
      f.remove(); frame = null;
      frameRetries = 0;
      showProblem(`Could not open Chattering on <b>${esc(h.name)}</b>`, 'The connection opened, but the app did not finish loading.', [['Try again', 'retry', true, () => reconnectFresh('manual')]]);
    };
    frameLoadTimer = setTimeout(retryFrame, 15000);
    f.addEventListener('load', () => {
      if (frame !== f) return;
      if (isFallbackDoc()) { setTimeout(retryFrame, 500); return; }
      clearTimeout(frameLoadTimer); frameLoadTimer = null;
      clearTimeout(retryHintTimer); retryHintTimer = null;
      frameReady = true;
      frameRetries = 0;
      document.body.classList.add('app-open');
      stage.hidden = true;
      stage.dataset.screen = '';
    }, { once: true });
    f.addEventListener('load', fitFrame);
    document.body.appendChild(f);
    fitFrame();
  }
  // The safe area (the clock and camera above, the home indicator below).
  // This page has it; the frame may not (WebKit gives a frame none, Chromium
  // gives it the page's). Where the frame lacks a side, the app is told how
  // much to pad (--anywhere-inset-*, app.html), so it draws to the edges and
  // keeps its buttons clear. Measured, not guessed per browser.
  function safeArea(doc) {
    const d = doc.createElement('div');
    d.style.cssText = 'position:fixed;left:0;top:0;width:0;height:0;visibility:hidden;pointer-events:none;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)';
    (doc.body || doc.documentElement).appendChild(d);
    const c = doc.defaultView.getComputedStyle(d);
    const out = { top: parseFloat(c.paddingTop) || 0, right: parseFloat(c.paddingRight) || 0, bottom: parseFloat(c.paddingBottom) || 0, left: parseFloat(c.paddingLeft) || 0 };
    d.remove();
    return out;
  }
  // The frame's height. An iPhone's home-screen icon with a translucent
  // status bar lays the page out shorter than the screen by the status bar
  // (100% and innerHeight both), while drawing from the very top: an empty
  // band was left under the app. There the screen's own height is the
  // truth (the icon is always the whole screen); elsewhere the page's.
  function fullHeight() {
    const page = Math.max(innerHeight, document.documentElement.clientHeight);
    if (!(IOS && /iPhone|iPod/.test(navigator.userAgent) && standalone())) return page;
    const portrait = matchMedia('(orientation: portrait)').matches;
    const screenH = portrait ? Math.max(screen.width, screen.height) : Math.min(screen.width, screen.height);
    return Math.max(page, screenH);
  }
  function fitFrame() {
    if (!frame) return;
    document.documentElement.style.setProperty('--frame-h', fullHeight() + 'px');
    const own = safeArea(document);
    let inner = null, doc = null;
    try { doc = frame.contentDocument; if (doc && doc.body && doc.location.href !== 'about:blank') inner = safeArea(doc); } catch {}
    if (!inner) return; // not loaded yet: its load fits it
    const root = doc.documentElement;
    for (const side of ['top', 'right', 'bottom', 'left']) root.style.setProperty('--anywhere-inset-' + side, (inner[side] >= own[side] ? 0 : own[side]) + 'px');
    root.setAttribute('data-anywhere-inset', '');
    layoutReport(own, inner);
  }
  // TEMPORARY (2026-10-08, to be removed): on an iPhone's home-screen icon,
  // the layout numbers once per launch to the relay's journal (no person,
  // no address), to find why the app stops short of the bottom there.
  let reported = false;
  function layoutReport(own, inner) {
    if (reported || !(IOS && standalone())) return;
    reported = true;
    setTimeout(() => {
      try {
        const r = frame.getBoundingClientRect(), d = frame.contentDocument, w = frame.contentWindow;
        const bar = d && d.getElementById('phoneBar'), br = bar ? bar.getBoundingClientRect() : null;
        const vv = window.visualViewport;
        const ios = (/OS (\d+)_(\d+)/.exec(navigator.userAgent) || []).slice(1).join('.');
        fetch('/_anywhere/layout-report', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
          shell: 'anywhere-17', ios, dpr: devicePixelRatio, navStandalone: navigator.standalone === true, mqStandalone: matchMedia('(display-mode: standalone)').matches,
          innerH: innerHeight, innerW: innerWidth, clientH: document.documentElement.clientHeight, screenH: screen.height, screenW: screen.width,
          vvH: vv ? vv.height : -1, vvTop: vv ? vv.offsetTop : -1, frameTop: r.top, frameH: r.height, frameVar: getComputedStyle(document.documentElement).getPropertyValue('--frame-h').trim(),
          ownT: own.top, ownB: own.bottom, innerT: inner.top, innerB: inner.bottom,
          appInnerH: w ? w.innerHeight : -1, app100vh: d ? (() => { const x = d.createElement('div'); x.style.cssText = 'position:fixed;height:100vh;width:0'; d.body.appendChild(x); const h = x.getBoundingClientRect().height; x.remove(); return h; })() : -1,
          barTop: br ? br.top : -1, barBottom: br ? br.bottom : -1, bodyH: document.body.getBoundingClientRect().height,
        }) }).catch(() => {});
      } catch {}
    }, 2500);
  }
  addEventListener('resize', fitFrame);
  addEventListener('orientationchange', () => setTimeout(fitFrame, 300));

  // What the app's frame calls (inside.js): sockets and event streams.
  // Also app(): the app's window, for the Android app, whose native parts
  // (dictation, picked pictures, pen ink) call hooks of the app's page and
  // would otherwise reach only this shell (android/.../PageCall.kt).
  window.__anywhere = {
    app: () => { try { return frame && frame.contentWindow; } catch { return null; } },
    openSocket(path, protocols, h) {
      let link = null, closed = false;
      const queue = [];
      ready().then(t => {
        if (closed) return;
        link = t.socket(path, protocols, h);
        for (const f of queue.splice(0)) f(link);
      }, e => h.onClose(1006, e.message));
      const act = f => (link ? f(link) : queue.push(f));
      return {
        sendText: s => act(l => l.sendText(s)),
        sendBinary: b => act(l => l.sendBinary(b)),
        close: (code, reason) => { closed = true; act(l => l.close(code, reason)); },
      };
    },
    openStream(path, headers, h) {
      let req = null, cancelled = false;
      ready().then(t => {
        if (cancelled) return;
        req = t.request({ method: 'GET', path, headers }, {
          onHead: h.onHead,
          onChunk: b => { req && req.consumed(b.length); h.onChunk(b); },
          onEnd: h.onEnd, onError: h.onError,
        });
      }, e => h.onError(e));
      return { cancel: () => { cancelled = true; if (req) req.cancel(); } };
    },
    navigated(path, title) {
      // Never over a pairing code that is on its way in.
      try { if (path && !/[#&]pair=/.test(location.hash) && path !== location.pathname + location.search + location.hash) history.replaceState(null, '', path); } catch {}
      if (title) document.title = title;
    },
    themeColor(c) {
      const m = document.querySelector('meta[name="theme-color"]'); if (m && c) m.content = c;
      if (c) document.documentElement.style.setProperty('--app-bg', c); // anything beside the frame, in the app's colour
    },
    homes: () => homes.map(h => ({ id: h.homeId, name: h.name, active: h.homeId === active })),
    switchTo, openSheet,
    // Notifications (design/100): the key this device's one subscription is
    // bound to, made here once and given to each computer that should be
    // able to notify it (push-ui.js sends it through the tunnel).
    pushKey,
    // Where the app shows what agents make, and a promise that it can.
    preview: PREVIEW ? { origin: PREVIEW, ready: () => previewReady() } : null,
  };
  // Android's back key (the app asks the page first): a sheet closes, else
  // the app inside decides, else history moves.
  window.chatteringBack = () => {
    const sh = $('sheet');
    if (sh && !sh.hidden) { closeSheet(); return true; }
    if (!stage.hidden && !['welcome', ''].includes(stage.dataset.screen || '') && !(stage.dataset.screen === 'connecting' && homeOf(active))) { startOver(); return true; }
    try { const w = frame && frame.contentWindow; if (w && w.chatteringBack) return !!w.chatteringBack(); } catch {}
    return false;
  };

  /* ---- previews (design/67): their own site, through the same tunnel ----
     What agents make runs at previews.<this relay>, never at this site, so
     its scripts cannot act as the person in the app. A hidden carrier page
     there installs that site's worker and hands its requests here; they go
     through the tunnel marked 'preview', and the computer answers them from
     its preview server, with no credential. Made the first time the app
     shows a preview, kept for the visit. */
  let carrier = null, carrierUp = null;
  const PREVIEW_HEADERS = new Set(['accept', 'accept-language', 'range', 'if-range', 'if-none-match', 'if-modified-since']);
  function startCarrier() {
    if (carrierUp) return carrierUp;
    carrierUp = new Promise((resolve, reject) => {
      const frame = document.createElement('iframe');
      frame.className = 'carrier';
      frame.title = 'previews';
      frame.setAttribute('aria-hidden', 'true');
      frame.tabIndex = -1;
      frame.referrerPolicy = 'no-referrer';
      const timer = setTimeout(() => done(new Error(`this ${DESKTOP ? 'browser' : 'device'} could not reach ${new URL(PREVIEW).host}`)), 20000);
      const onMessage = e => {
        if (e.source !== frame.contentWindow || e.origin !== PREVIEW) return;
        const m = e.data;
        if (!m || m.type !== 'anywhere-carrier') return;
        if (m.ready && e.ports[0]) {
          e.ports[0].onmessage = ev => { const d = ev.data; if (d && d.type === 'anywhere-fetch' && ev.ports[0]) onFetch(d, ev.ports[0], { preview: true }); };
          done(null);
        } else if (m.failed) done(new Error(String(m.failed).slice(0, 200)));
      };
      function done(err) {
        clearTimeout(timer);
        if (!err) return resolve();
        removeEventListener('message', onMessage);
        frame.remove();
        if (carrier === frame) carrier = null;
        carrierUp = null; // the next preview tries again
        reject(err);
      }
      addEventListener('message', onMessage);
      carrier = frame;
      frame.src = PREVIEW + '/_anywhere/carrier.html';
      document.body.appendChild(frame);
    });
    return carrierUp;
  }
  async function previewReady() {
    if (!PREVIEW) throw new Error('Previews cannot open through this address.');
    let t;
    try { t = await ready(); } catch { throw new Error('Not connected to your computer.'); }
    if (!(t.can || []).includes('preview')) throw new Error(`Chattering on ${(homeOf(active) || {}).name || 'your computer'} is too old to show previews here. Update it there.`);
    try { await startCarrier(); } catch (e) { throw new Error('Previews could not start: ' + e.message + '.'); }
  }

  /* ---- requests from the service worker ---- */
  const INSIDE = '<script src="/_anywhere/inside.js"></script>';
  const enc = new TextEncoder();
  function inject(html) {
    const m = /<head[^>]*>/i.exec(html);
    if (m) return html.slice(0, m.index + m[0].length) + INSIDE + html.slice(m.index + m[0].length);
    const d = /<!doctype[^>]*>/i.exec(html);
    return d ? html.slice(0, d.index + d[0].length) + INSIDE + html.slice(d.index + d[0].length) : INSIDE + html;
  }
  // opts.preview: a request of the preview site, from its carrier: only
  // what a preview may ask (the computer checks again), with only the
  // headers a page needs, never cached here and never given inside.js.
  async function onFetch(m, port, opts = {}) {
    const post = (msg, transfer) => { try { port.postMessage(msg, transfer || []); } catch {} };
    const preview = !!opts.preview;
    if (preview && (!['GET', 'HEAD'].includes(m.method) || !P.previewPath(String(m.path || '')))) return post({ type: 'error', message: 'not something a preview may ask' });
    let t;
    try { t = await ready(); } catch (e) { return post({ type: 'error', message: e.message }); }
    if (preview && !(t.can || []).includes('preview')) return post({ type: 'error', message: 'your computer does not carry previews' });
    const headers = {};
    for (const [k, v] of Object.entries(m.headers || {})) if (!preview || PREVIEW_HEADERS.has(k.toLowerCase())) headers[k] = v;
    const own = Object.keys(headers).some(k => k.toLowerCase() === 'if-none-match');
    const cacheable = !preview && m.method === 'GET' && !m.path.startsWith('/api/') && !Object.keys(headers).some(k => k.toLowerCase() === 'range');
    const cache = cacheable && self.caches ? await caches.open('anywhere-app-' + t.homeId).catch(() => null) : null;
    const url = new URL(m.path, location.origin).href;
    const cached = cache ? await cache.match(url).catch(() => null) : null;
    if (cached && !own && cached.headers.get('etag')) headers['if-none-match'] = cached.headers.get('etag');
    const page = !preview && (m.dest === 'iframe' || m.dest === 'document' || m.dest === 'frame');
    let received = 0, credited = 0, skip = false, writer = null, keep = null, keepSize = 0, keepHeaders = null, html = null, done = false;
    const emit = bytes => {
      // The cache keeps the page as the computer sent it; the frame gets it
      // with inside.js in front.
      if (keep) { keep.push(bytes.slice()); keepSize += bytes.length; if (keepSize > 8 * 1024 * 1024) keep = null; }
      if (html) { html.push(bytes.slice()); return; }
      const c = bytes.slice();
      post({ type: 'chunk', bytes: c.buffer }, [c.buffer]);
    };
    const finish = () => {
      if (done) return;
      done = true;
      if (html) {
        const out = enc.encode(inject(new TextDecoder().decode(concat(html))));
        html = null;
        for (let at = 0; at < out.length; at += 256 * 1024) { const c = out.slice(at, at + 256 * 1024); post({ type: 'chunk', bytes: c.buffer }, [c.buffer]); }
      }
      post({ type: 'end' });
      if (keep && cache) cache.put(url, new Response(new Blob(keep), { status: 200, headers: keepHeaders })).catch(() => {});
    };
    let req;
    try { req = t.request({ method: m.method, path: m.path, headers, body: preview ? null : m.body ? new Uint8Array(m.body) : null, redirect: m.redirect, kind: preview ? 'preview' : undefined }, {
      onHead: head => {
        if (head.status === 304 && cached && !own) {
          // Unchanged since the last time: the copy on this phone.
          skip = true;
          const h = {};
          cached.headers.forEach((v, k) => { h[k] = v; });
          cached.arrayBuffer().then(b => {
            const bytes = new Uint8Array(b);
            const isHtml = page && /text\/html/i.test(h['content-type'] || '');
            post({ type: 'head', status: 200, headers: h });
            const out = isHtml ? enc.encode(inject(new TextDecoder().decode(bytes))) : bytes;
            for (let at = 0; at < out.length; at += 256 * 1024) { const c = out.slice(at, at + 256 * 1024); post({ type: 'chunk', bytes: c.buffer }, [c.buffer]); }
            post({ type: 'end' });
          });
          return;
        }
        const h = { ...head.headers };
        const gz = /gzip/i.test(h['content-encoding'] || '');
        delete h['content-encoding']; delete h['content-length'];
        if (page && head.status < 500 && /text\/html/i.test(h['content-type'] || '')) html = [];
        if (cacheable && head.status === 200 && h.etag && !/no-store/i.test(h['cache-control'] || '')) { keep = []; keepHeaders = h; }
        post({ type: 'head', status: head.status, headers: h });
        if (gz && typeof DecompressionStream !== 'undefined') {
          const ds = new DecompressionStream('gzip');
          writer = ds.writable.getWriter();
          (async () => {
            const r = ds.readable.getReader();
            try { for (;;) { const { done: d, value } = await r.read(); if (d) break; emit(value); } finish(); }
            catch { if (!done) { done = true; post({ type: 'error', message: 'the answer arrived damaged' }); } }
          })();
        }
      },
      onChunk: b => {
        received += b.length;
        if (skip) return;
        if (writer) writer.write(b.slice()).catch(() => {});
        else emit(b);
        // When buffering HTML to inject inside.js, the service worker stream
        // has not pulled any chunks yet; return credit directly so responses
        // larger than P.WINDOW do not stall waiting for a pull.
        if (html && req) { const owe = received - credited; if (owe > 0) { credited += owe; req.consumed(owe); } }
      },
      onEnd: () => { if (skip) return; if (writer) writer.close().catch(() => {}); else finish(); },
      onError: e => {
        if (skip || done) return;
        done = true;
        if (writer) { const w = writer; writer = null; w.abort(e).catch(() => {}); }
        post({ type: 'error', message: e.message });
      },
    }); } catch (e) { return post({ type: 'error', message: e.message }); }
    port.onmessage = ev => {
      const d = ev.data || {};
      if (d.type === 'pull') { const owe = received - credited; if (owe > 0) { credited += owe; req.consumed(owe); } }
      else if (d.type === 'cancel') req.cancel();
    };
  }
  function concat(parts) {
    let n = 0; for (const p of parts) n += p.length;
    const out = new Uint8Array(n); let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
  }

  /* ---- notifications (design/100) ---- */
  // A browser subscription is bound to one signing key, and this site's one
  // subscription serves every paired computer: the key is this device's,
  // kept here beside the pairings, readable by those computers' app only.
  let pushKeyP = null;
  function pushKey() {
    return pushKeyP || (pushKeyP = (async () => {
      let k = await kvGet('push-vapid');
      if (!k || !k.privateJwk || !k.publicKey) {
        const s = P.subtle();
        const pair = await s.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
        const jwk = await s.exportKey('jwk', pair.privateKey);
        const raw = new Uint8Array(await s.exportKey('raw', pair.publicKey));
        k = { privateJwk: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, d: jwk.d }, publicKey: P.b64u(raw) };
        await kvSet('push-vapid', k);
      }
      return k;
    })().catch(e => { pushKeyP = null; throw e; }));
  }

  /* ---- a tapped notification ---- */
  // Opens `path` (a conversation's address in the app) at computer
  // `homeId`: switching computers first when it is another one, else
  // moving the app already open, without reloading it.
  async function openAt(homeId, path) {
    path = typeof path === 'string' && path.startsWith('/') && !path.startsWith('//') ? path : '/';
    if (!$('sheet').hidden) closeSheet();
    if (homeId && homeOf(homeId) && homeId !== active) {
      await switchTo(homeId);
      history.replaceState(null, '', path); // the app opens there once connected
      return;
    }
    const target = new URL(path, location.origin);
    if (frame && frame.contentWindow) {
      try {
        const w = frame.contentWindow;
        if (w.location.pathname === target.pathname && target.hash) { if (w.location.hash !== target.hash) w.location.hash = target.hash; }
        else w.location.href = target.pathname + target.search + target.hash;
        return;
      } catch {}
    }
    history.replaceState(null, '', path);
  }
  // The Android app's notifications land here (MainActivity, onNewIntent).
  window.anywhereOpen = (homeId, path) => { openAt(homeId, path); return true; };

  /* ---- start ---- */
  async function worker() {
    if (!('serviceWorker' in navigator)) throw Object.assign(new Error('This browser cannot run Chattering here (no service workers). Chrome, Safari, Firefox and Edge can.'), { code: 'browser' });
    navigator.serviceWorker.addEventListener('message', ev => {
      const m = ev.data;
      if (m && m.type === 'anywhere-fetch') onFetch(m, ev.ports[0]);
      else if (m && m.type === 'chattering-open') openAt(m.home, m.url);
    });
    await navigator.serviceWorker.register('/sw.js', { scope: '/' });
    if (navigator.serviceWorker.controller) { sessionStorage.removeItem('anywhere-reloads'); return; }
    await new Promise(res => { navigator.serviceWorker.addEventListener('controllerchange', res, { once: true }); setTimeout(res, 5000); });
    if (navigator.serviceWorker.controller) return;
    // A hard reload bypasses the worker for this one page: once more, normally.
    const n = Number(sessionStorage.getItem('anywhere-reloads') || 0);
    if (n < 2) { sessionStorage.setItem('anywhere-reloads', String(n + 1)); location.reload(); return new Promise(() => {}); }
    throw Object.assign(new Error('The page could not start its connection helper. Close this tab and open Chattering again.'), { code: 'browser' });
  }

  // How the computer will list this phone. Chrome on Android hides the model
  // in its user agent ("Android 10; K"), so every Android phone read
  // "Android · Chrome"; it gives the model when asked (User-Agent Client Hints).
  async function deviceName() {
    const base = P.deviceLabel(navigator.userAgent);
    try {
      if (navigator.userAgentData && navigator.userAgentData.getHighEntropyValues) {
        const v = await navigator.userAgentData.getHighEntropyValues(['model']);
        const model = String(v.model || '').trim().slice(0, 30);
        if (model && /^Android · /.test(base)) return model + base.slice('Android'.length);
      }
    } catch {}
    return base;
  }

  let pairCtl = null;
  async function pair(code) {
    const known = homeOf(code.homeId);
    if (pairCtl) pairCtl.abort();
    const ctlHere = pairCtl = new AbortController();
    showConnecting(code.name || (known && known.name), 'relay', { pairing: true });
    const pairKey = await P.subtle().generateKey(P.ECDSA, false, ['sign', 'verify']);
    const key = { privateKey: pairKey.privateKey, spki: new Uint8Array(await P.subtle().exportKey('spki', pairKey.publicKey)) };
    try {
      const t = await C.connect({
        relay: RELAY, homeId: code.homeId, name: await deviceName(),
        device: key, pairing: { id: code.id, secret: code.secret }, signal: ctlHere.signal,
        onStatus: s => { if (ctlHere.signal.aborted) return; if (s === 'waiting') showWaiting({ name: code.name || 'your computer' }, { pairing: true }); else showConnecting(code.name, s, { pairing: true }); },
      });
      if (pairCtl === ctlHere) pairCtl = null;
      const home = { homeId: code.homeId, name: (t.home && t.home.name) || code.name || 'Computer', deviceId: t.device, key, user: t.user || null, pairedAt: Date.now() };
      homes = homes.filter(h => h.homeId !== home.homeId).concat(home);
      await saveHomes();
      markSpent(code.id);
      active = home.homeId;
      await kvSet('active', active);
      history.replaceState(null, '', '/');
      if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
      await celebrate(home);
      // Chattering may be open already (another computer, or this one paired
      // again): what it shows belongs to the old connection. A fresh view
      // for the one just paired.
      if (tunnel && tunnel !== t) { const old = tunnel; tunnel = null; old.close(); }
      removeFrame();
      adopt(t, home);
      installHint();
    } catch (e) {
      if (pairCtl === ctlHere) pairCtl = null;
      if (e.code === 'aborted') return; // Cancel, Start over: already elsewhere
      history.replaceState(null, '', '/');
      if (e.code === 'refused') { markSpent(code.id); return showProblem(DEAD_CODE[0], DEAD_CODE[1], homes.length ? [['Your computers', 'others', false, openSheet]] : [], 'problem', { scan: true }); }
      if (e.code === 'forged') return showProblem('This connection could not be verified', 'Something between this device and the computer that showed the code did not prove to be that computer, so nothing was sent. Try again on another network.', [], 'problem danger', { scan: true });
      showProblem('Pairing did not finish', esc(e.message) + '. Try again, or show a new code on your computer.', usable(code) ? [['Try again', 'again', true, () => pair(code)]] : [], 'problem', { scan: true });
    }
  }
  function celebrate(home) {
    show(`<div class="link-art ready" aria-hidden="true"><span class="node phone"></span><span class="wire"><i></i><i></i><i></i></span><span class="node computer"></span><span class="lock"></span></div>
      <h1>Paired with <b>${esc(home.name)}</b></h1><p class="lead">${APP ? 'From now on, open this app and Chattering is here, wherever you are.' : 'From now on, open this page (or its icon) and Chattering is here, wherever you are.'}</p>`, 'paired');
    stage.dataset.screen = 'paired';
    return new Promise(r => setTimeout(r, 1400));
  }
  // Once: how to put Chattering on the home screen.
  let installEvent = null;
  addEventListener('beforeinstallprompt', e => { e.preventDefault(); installEvent = e; });
  function installHint() {
    if (APP || standalone() || localStorage.getItem('anywhere-install-hint')) return;
    localStorage.setItem('anywhere-install-hint', '1');
    setTimeout(() => {
      if (installEvent) {
        pill('Put Chattering on your home screen? <button type="button" id="installNow">Install</button>', 'ok', 12000);
        const b = $('installNow'); if (b) b.onclick = () => { hidePill(); installEvent.prompt(); installEvent = null; };
      } else if (IOS) pill('Tip: tap <b>Share</b> → <b>Add to Home Screen</b> to keep Chattering one tap away.', 'ok', 9000);
    }, 3200);
  }
  // On Android in a browser: the app or here? The app is the better home
  // (it carries this page itself, has the microphone and notifications),
  // so it comes first; one button installs it or opens it.
  function androidChoice(code) {
    const name = esc(code.name || 'your computer');
    stage.dataset.screen = 'choice';
    show(`${mark}<h1>Pair with <b>${name}</b></h1>
      <p class="lead">Chattering works best on Android as an app.</p>
      <a class="primary big" id="useApp" href="${esc(appIntent(code))}">Use the Android app</a>
      <p class="hint steps-app">Not installed yet? This button downloads it (3 MB) and copies this code. Open the downloaded file and install it, then open the app: it offers to pair with ${name}. (Or come back here and tap the button again.)</p>
      <button type="button" class="ghost" id="inBrowser">Continue in the browser</button>
      <p class="hint">This code works for ten minutes, once.</p>`, 'choice');
    $('inBrowser').onclick = () => pair(code);
    // Back from installing: the page is still here, the button still works.
    $('useApp').onclick = () => {
      // The app, opened from the installer, finds the code here and offers it.
      // Copied at once, in step with the tap: the download dialog takes the
      // focus right after, and a page without focus may not write the
      // clipboard (the asynchronous way lost that race).
      copyNow(P.pairingLink(location.origin, { ...code, expires: code.expires }));
      setTimeout(() => { const h = $('useApp'); if (h) h.textContent = 'Open the Android app'; }, 1500);
    };
  }

  // Copied in step with the tap: a page that has just lost the focus (a
  // download dialog, the share sheet) may not write the clipboard, so the
  // synchronous way first. True when it was copied.
  function copyNow(text) {
    let copied = false;
    try {
      const ta = document.createElement('textarea');
      ta.value = text; ta.setAttribute('readonly', ''); ta.style.cssText = 'position:fixed;top:-100px;opacity:0';
      document.body.appendChild(ta); ta.select(); ta.setSelectionRange(0, text.length);
      copied = document.execCommand('copy');
      ta.remove();
    } catch {}
    if (!copied) { try { navigator.clipboard.writeText(text).then(() => {}, () => {}); copied = true; } catch {} }
    return copied;
  }

  // On an iPhone, a home-screen app keeps its own storage, apart from
  // Safari's: pairing in Safari would leave the icon unpaired. So first:
  // where do you want it? The icon may open at the manifest's start page,
  // without the code in the address, so the code is also copied for it to
  // paste (showWelcome).
  function iosChoice(code) {
    showProblem(`Pair with <b>${esc(code.name || 'your computer')}</b>`, 'Where do you want Chattering on this iPhone?', [
      ['On the home screen', 'homeScreen', true, () => {
        const copied = copyNow(P.pairingLink(location.origin, { ...code, expires: code.expires }));
        showProblem('Add it to your home screen', 'Tap <b>Share</b> <span class="share-glyph" aria-hidden="true"></span> then <b>Add to Home Screen</b>. Open Chattering from its new icon: it finishes pairing there.' +
          (copied ? '<br><br>The code is copied too: if the icon asks for it, tap <b>Paste the code</b>.' : ''), [['Use Safari instead', 'safari', false, () => pair(code)]], 'ios');
      }],
      ['Here in Safari', 'safari', false, () => pair(code)],
    ], 'ios');
  }

  // Wake / network-change / manual recovery: verify an existing tunnel, or
  // abort a stale connecting attempt from before sleep or a Wi-Fi/5G switch
  // instead of waiting out a dead 30 s timer.
  function reconnectFresh(reason) {
    if (document.hidden && reason !== 'manual') return;
    if (pairCtl && reason !== 'manual') return;
    const h = homeOf(active);
    if (!h) return;
    const now = Date.now();
    if (reason !== 'manual' && now - lastWakeAt < 1200) return;
    lastWakeAt = now;
    if (tunnel) {
      tunnel.ping(4000).then(() => {
        if (!frameReady && active === h.homeId && tunnel) {
          frameRetries = 0;
          if (frame) { frame.remove(); frame = null; }
          openApp(h);
        }
      }, () => { if (tunnel) tunnel.close(); });
      return;
    }
    if (connecting) {
      if (reason !== 'manual' && reason !== 'network' && now - connectStartedAt < 1500) return;
      const old = ctl;
      ctl = null;
      connecting = null;
      if (old) old.abort();
    }
    clearTimeout(retryTimer); retryTimer = null;
    backoff = 0;
    connect(h);
  }
  window.anywhereWake = reason => { reconnectFresh(reason || 'wake'); return true; };
  document.addEventListener('visibilitychange', () => { if (!document.hidden) reconnectFresh('visible'); });
  addEventListener('online', () => reconnectFresh('network'));

  (async function boot() {
    const code = P.readPairingLink(location.hash);
    try {
      homes = (await kvGet('homes')) || [];
      active = (await kvGet('active')) || null;
      if (!homeOf(active)) active = homes[0] ? homes[0].homeId : null;
      await worker();
      // A notification tapped with no window open (push-worker.js): it
      // names its computer; the address keeps only the conversation.
      const want = new URLSearchParams(location.search).get('home');
      if (want) {
        const u = new URL(location.href);
        u.searchParams.delete('home');
        history.replaceState(null, '', u.pathname + u.search + u.hash);
        if (homeOf(want) && want !== active) { active = want; await kvSet('active', active); }
      }
    } catch (e) {
      return showProblem('Chattering cannot start here', esc(e.message), [['Reload', 'reload', true, () => location.reload()]]);
    }
    if (code && !(await takeCode(code))) return;
    if (!active) return showWelcome();
    connect(homeOf(active));
  })();

  // A code for this page: from the address it opened with, or arriving later
  // as only a new "#pair=…" (the app's scanner and clipboard, a pasted link:
  // the same page with a new fragment, which does not load the page again).
  // False when the code took the screen (pairing, or asking where).
  async function takeCode(code) {
    const known = homeOf(code.homeId);
    if (!(known && known.deviceId) && !usable(code)) {
      try { history.replaceState(null, '', '/'); } catch {}
      showProblem(expired(code) ? 'This code has expired' : DEAD_CODE[0], DEAD_CODE[1], [], 'problem', { scan: true });
      return false;
    }
    if (known && known.deviceId) {
      // An old code (the home-screen icon keeps the address it was added
      // from): already paired, carry on.
      history.replaceState(null, '', '/');
      active = known.homeId; await kvSet('active', active);
      return true;
    }
    if (IOS && !standalone()) iosChoice(code);
    else if (ANDROID_WEB && !standalone()) androidChoice(code);
    else pair(code);
    return false;
  }
  addEventListener('hashchange', async e => {
    // The code from the event, not from the address bar: the app inside
    // reports its own address (navigated), which can replace it first.
    let code = null;
    try { code = P.readPairingLink(new URL(e.newURL).hash); } catch {}
    if (!code || !navigator.serviceWorker || !navigator.serviceWorker.controller) return;
    if (await takeCode(code)) switchTo(active);
  });
})();
