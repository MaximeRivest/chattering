/* reading-reader.js — the full-screen reader (design/113).

   The job: "on the tablet or the phone, give the whole screen to what I
   read, cut into pages made for this screen, and let me highlight it, write
   on it and note things as on paper."

   One reader over the whole app (ReadingReader.open), two kinds of content:

     an article   its text flows into pages of this screen's size, in the
                  reader's own type (size, face, margins: kept per device);
                  two pages side by side on a wide screen;
     a paper      the PDF's own pages, drawn sharp, never re-typeset: the
                  white margins are cut off and the page is walked in the
                  order it is read, in pieces this screen can show at a
                  size a person can read (the whole page on a tablet, a
                  column at a time on a phone).

   Turning: a tap on the right or left third, a swipe, the arrow keys, the
   volume keys (the app). A tap in the middle shows the tools.

   Marking, the same on both:
     - selecting words (a long press) offers Highlight, Note, Ask;
     - the highlighter drawn over words highlights those words (it becomes
       a mark on the text, not a drawing);
     - the pen writes anywhere. A pen always writes (a finger turns the
       pages); without a pen, choosing a tool lets the finger draw. On the
       e-ink tablet the line is the app's fast nib (design/99).
   A pen line on a paper is kept in the page's own units: exact on every
   screen. On an article it is kept by the word it was drawn at, in ems,
   and follows that word when another screen cuts the lines elsewhere.

   Where the reader is: an article's first word on the screen, a paper's
   page and height on it; every device opens there, whatever its pages.

   Built from the Reading page's own parts (ReadingUI.kit): its marks on
   words, its menus, its requests. */
(function () {
  'use strict';
  const K = () => window.ReadingUI.kit;
  const F = () => window.InkFormat;
  const PDF_ROOT = '/vendor/pdfjs/6.3.289';
  const PREF = 'chattering.reader.';
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
  const uid = () => [...crypto.getRandomValues(new Uint8Array(8))].map(b => b.toString(16).padStart(2, '0')).join('');
  const pref = (k, d) => { try { const v = localStorage.getItem(PREF + k); return v == null ? d : JSON.parse(v); } catch { return d; } };
  const setPref = (k, v) => { try { localStorage.setItem(PREF + k, JSON.stringify(v)); } catch {} };
  const form = () => document.documentElement.dataset.form || '';
  const eink = () => K().eink();
  const raf2 = fn => requestAnimationFrame(() => requestAnimationFrame(fn));
  // A pen was used on this device (the handwritten notes keep the same word).
  const penKnown = () => { try { return localStorage.getItem('chattering.ink.pen') === '1' || form() === 'eink'; } catch { return form() === 'eink'; } };
  const TOOLS = { read: ['☝', 'Turn pages'], pen: ['✎', 'Pen'], hl: ['▮', 'Highlighter'], erase: ['◌', 'Eraser'] };
  const HL = { yellow: '#ffe04a', green: '#8ee08e', pink: '#ffa3cf', blue: '#8fd2ff' };

  let R = null; // the reader on screen

  // ---- opening and closing -----------------------------------------------------
  function open(d, opts = {}) {
    if (R) close();
    const root = el('div', 'rr');
    root.dataset.kind = d.item.kind;
    root.innerHTML = `<div class="rr-stage"><canvas class="rr-ink"></canvas><canvas class="rr-live"></canvas><p class="rr-wait">Opening…</p></div>
      <div class="rr-foot"><span class="rr-foot-l"></span><span class="rr-foot-r"></span></div>
      <div class="rr-top"><button type="button" class="rr-b" data-b="close" aria-label="Close the reader">‹</button><span class="rr-title"></span>
        <button type="button" class="rr-b" data-b="over" title="Overview: pages, contents, your marks">▦</button>
        <button type="button" class="rr-b" data-b="view" title="How it is shown on this screen">${d.item.kind === 'pdf' ? '▭' : 'Aa'}</button>
        <button type="button" class="rr-b" data-b="marks" title="Your highlights and notes">marks</button>
        <button type="button" class="rr-b" data-b="note" title="Write a note about it">✎＋</button>
        <button type="button" class="rr-b" data-b="done" title="Read: move it to Done">✓</button>
        <button type="button" class="rr-b" data-b="more" aria-haspopup="menu" title="More">⋯</button></div>
      <div class="rr-bottom"><div class="rr-scrub"><button type="button" class="rr-b rr-pg" data-pg="-1" aria-label="The page before">‹</button><input type="range" min="1" max="1" value="1" step="1" aria-label="Go to a page"><button type="button" class="rr-b rr-pg" data-pg="1" aria-label="The next page">›</button><span class="rr-scrub-l"></span></div></div>
      <div class="rr-prog"><i></i></div><div class="rr-pen"><button type="button" class="rr-pen-b" data-pen="toggle"></button><div class="rr-pen-more" hidden></div></div><button type="button" class="rr-backpill" hidden></button><canvas class="rr-mini" hidden></canvas><div class="rr-over" hidden></div>
      <span class="rr-safe"></span>`;
    document.body.append(root);
    document.body.classList.add('rr-open');
    const stage = root.querySelector('.rr-stage');
    const pen = penKnown();
    R = { id: d.id, root, stage, inkC: root.querySelector('.rr-ink'), liveC: root.querySelector('.rr-live'), onClose: opts.onClose || null,
      // The Reading page's own shape of an open item: its marks on words work on it.
      r: { id: d.id, item: d.item, marks: d.marks || { article: [], pdf: { list: [] } }, html: d.html || '', el: root, article: null, disposed: false, lost: [] },
      ink: (d.ink || []).slice(), q: { add: [], remove: [] }, undo: [], penDevice: pen, tool: pen ? 'pen' : 'read', lastTool: 'pen', penOpen: false, chrome: false, lastPen: 0, cleanups: [] };
    root.querySelector('.rr-title').textContent = d.item.title || '';
    const cs = getComputedStyle(root.querySelector('.rr-safe'));
    R.safe = { top: parseFloat(cs.paddingTop) || 0, bottom: parseFloat(cs.paddingBottom) || 0 };
    R.inkColor = d.item.kind === 'pdf' ? '#141414' : getComputedStyle(root).color;
    R.dark = d.item.kind !== 'pdf' && luminance(getComputedStyle(root).backgroundColor) < 0.4;
    wire();
    try { window.ChatteringApp?.setReading?.(true); } catch {}
    paintTools(); paintFoot();
    R.view = d.item.kind === 'pdf' ? pdfView(R) : articleView(R);
    const me = R;
    R.view.init().then(() => { if (R === me) { root.querySelector('.rr-wait')?.remove(); shown(); syncNative(); } })
      .catch(e => { if (R === me) { const w = root.querySelector('.rr-wait'); if (w) { w.textContent = 'This could not be opened: ' + (e && e.message || e); w.classList.add('rl-bad'); } setChrome(true); } });
    return R;
  }
  function close() {
    const me = R;
    if (!me) return;
    try { savePlace(true); } catch {}
    flush();
    R = null;
    me.r.disposed = true;
    for (const c of me.cleanups) { try { c(); } catch {} }
    try { me.view && me.view.dispose(); } catch {}
    nativeOff(me);
    try { window.ChatteringApp?.setReading?.(false); } catch {}
    K().closePopover(); K().hideSelBar(); hideBar();
    me.root.remove();
    document.body.classList.remove('rr-open');
    if (me.onClose) { try { me.onClose(); } catch {} }
  }
  function luminance(css) {
    const m = /rgba?\(([\d.]+)[, ]+([\d.]+)[, ]+([\d.]+)/.exec(css || '');
    return m ? (0.299 * m[1] + 0.587 * m[2] + 0.114 * m[3]) / 255 : 1;
  }

  // ---- the frame: tools, the line at the foot, where the reader is ---------------
  function setChrome(on) {
    if (!R || R.chrome === !!on) return;
    R.chrome = !!on; R.root.dataset.chrome = on ? '1' : '';
    if (on) { paintScrub(); paintMini(); } else { K().closePopover(); R.root.querySelector('.rr-mini').hidden = true; }
    syncNative();
  }
  // The pen, always in the same corner (bottom left, in the page's own margin):
  //   without a stylus, one tap takes the pen (the finger draws; a tap on a
  //   side still turns the page) and one more puts it down; while it is in
  //   hand the other tools sit beside it;
  //   with a stylus, the pen writes without asking: the corner only says
  //   which tool it is, and a tap opens the choice.
  function paintTools() {
    R.root.dataset.tool = R.tool;
    // A finger that draws must not select the words under it.
    R.root.dataset.finger = !R.penDevice && R.tool !== 'read' ? '1' : '';
    const on = R.tool !== 'read', b = R.root.querySelector('.rr-pen-b'), more = R.root.querySelector('.rr-pen-more');
    b.textContent = TOOLS[on ? R.tool : R.lastTool || 'pen'][0];
    b.setAttribute('aria-pressed', String(on && !R.penDevice));
    b.title = b.ariaLabel = R.penDevice ? 'The pen\u2019s tools: ' + TOOLS[R.tool][1] : on ? 'Put the ' + TOOLS[R.tool][1].toLowerCase() + ' down: back to turning pages' : 'Take the pen: draw with a finger';
    more.hidden = !R.penOpen;
    R.root.dataset.pen = R.penOpen ? '1' : '';
    more.innerHTML = ['pen', 'hl', 'erase'].map(t => `<button type="button" class="rr-tool" data-t="${t}" aria-pressed="${R.tool === t}" title="${TOOLS[t][1]}" aria-label="${TOOLS[t][1]}">${TOOLS[t][0]}</button>`).join('')
      + `<button type="button" class="rr-tool" data-t="undo" title="Undo the last mark" aria-label="Undo"${R.undo.length ? '' : ' disabled'}>↶</button>`;
  }
  function setTool(t) { R.tool = t; if (t !== 'read') R.lastTool = t; paintTools(); paintFoot(); syncNative(); }
  function paintFoot() {
    if (!R) return;
    const pos = R.view && R.view.ready ? R.view.label() : '';
    R.root.querySelector('.rr-foot-l').textContent = (R.tool !== 'read' && !(R.penDevice && R.tool === 'pen') ? TOOLS[R.tool][0] + ' ' : '') + (R.r.item.title || '');
    R.root.querySelector('.rr-foot-r').textContent = pos;
    const done = R.root.querySelector('[data-b="done"]');
    done.classList.toggle('on', R.r.item.state === 'done');
    const n = (R.r.item.kind === 'pdf' ? ((R.r.marks.pdf && R.r.marks.pdf.list) || []) : (R.r.marks.article || [])).length;
    R.root.querySelector('[data-b="marks"]').textContent = 'marks' + (n ? ' ' + n : '');
    if (R.view && R.view.ready) R.root.querySelector('.rr-prog i').style.width = (clamp(R.view.progress(), 0, 1) * 100).toFixed(2) + '%';
  }
  // A leap (the overview, the slider, a mark): the way back stays at hand for a few pages.
  function jump(go) {
    if (!R || !R.view || !R.view.ready) return;
    const from = R.view.mark();
    if (go() === false) return;
    R.back = { from, turns: 0 };
    paintBack();
  }
  function paintBack() {
    const b = R.root.querySelector('.rr-backpill');
    b.hidden = !R.back;
    if (R.back) b.textContent = '↩ back to ' + R.back.from.label;
  }
  // Where this piece is on its page: the page small, its pieces outlined, this one filled. A tap on a piece goes to it.
  async function paintMini() {
    const c = R.root.querySelector('.rr-mini'), v = R.view;
    if (!v || !v.ready || !v.thumb || !R.chrome || v.steps.length < 2) { c.hidden = true; return; }
    const n = v.n, dpr = Math.min(2, devicePixelRatio || 1), w = 104;
    const t = await v.thumb(n, w * dpr).catch(() => null);
    if (!R || R.view !== v || v.n !== n || !R.chrome || !t) return;
    c.width = t.c.width; c.height = t.c.height; c.style.width = w + 'px'; c.style.height = Math.round(t.c.height / dpr) + 'px';
    const ctx = c.getContext('2d');
    ctx.drawImage(t.c, 0, 0);
    v.steps.forEach((s, i) => {
      const x = s.x0 * t.s, y = s.y0 * t.s, sw = (s.x1 - s.x0) * t.s, sh = (s.y1 - s.y0) * t.s;
      if (i === v.step) { ctx.fillStyle = 'rgba(0,0,0,.16)'; ctx.fillRect(x, y, sw, sh); }
      ctx.strokeStyle = i === v.step ? '#000' : 'rgba(0,0,0,.35)'; ctx.lineWidth = i === v.step ? 2 * dpr : dpr; ctx.strokeRect(x, y, sw, sh);
    });
    c.hidden = false;
    c.onclick = e => { const r = c.getBoundingClientRect(), px = (e.clientX - r.left) / r.width * c.width / t.s, py = (e.clientY - r.top) / r.height * c.height / t.s;
      const i = v.steps.findIndex(s => px >= s.x0 && px <= s.x1 && py >= s.y0 && py <= s.y1); if (i >= 0) v.goStep(i); };
    if (R.nativeOn) syncNative();
  }
  function paintScrub() {
    if (!R || !R.view || !R.view.ready) return;
    const input = R.root.querySelector('.rr-scrub input'), [i, n] = R.view.position();
    input.max = String(n); input.value = String(i + 1); input.disabled = n < 2;
    R.root.querySelector('.rr-scrub-l').textContent = `${R.r.item.kind === 'pdf' ? 'page' : 'screen'} ${i + 1} of ${n}`;
  }
  // A page is on screen: its pen lines, the foot, the place kept a moment later.
  function shown() {
    if (!R) return;
    fitCanvas(R.inkC); fitCanvas(R.liveC);
    paintInk(); paintFoot();
    if (R.chrome) { paintScrub(); paintMini(); }
    try { nativeInk()?.clearLive?.(); } catch {}
    // The app keeps a phone's screen on while pages keep turning.
    try { window.ChatteringApp?.setReading?.(true); } catch {}
    clearTimeout(R.placeTimer);
    R.placeTimer = setTimeout(() => savePlace(false), 1200);
  }
  function savePlace(now) {
    if (!R || !R.view || !R.view.ready) return;
    clearTimeout(R.placeTimer);
    const p = R.view.place();
    const sig = JSON.stringify(p);
    if (sig === R.placeSent) return;
    R.placeSent = sig;
    const patch = { place: { ...p, device: K().deviceName() } };
    if (R.r.item.state === 'unread') patch.state = 'reading';
    K().update(R.id, patch).then(it => { if (R && R.id === it.id) R.r.item = it; }).catch(() => { if (!now && R) R.placeSent = null; });
  }
  function turn(dir) {
    if (!R || !R.view || !R.view.ready) return;
    hideBar(); K().hideSelBar();
    if (R.back && ++R.back.turns > 8) { R.back = null; paintBack(); }
    const moved = dir > 0 ? R.view.next() : R.view.prev();
    if (!moved && dir > 0 && R.r.item.state !== 'done' && !R.ended) { R.ended = true; K().toast('The end. ✓ moves it to Done.'); setChrome(true); }
  }

  // ---- the pen's lines, drawn ---------------------------------------------------
  function fitCanvas(c) {
    const dpr = Math.min(3, devicePixelRatio || 1), w = Math.round(R.stage.clientWidth * dpr), h = Math.round(R.stage.clientHeight * dpr);
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    const ctx = c.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return ctx;
  }
  function fillStroke(ctx, v) {
    const s = { pts: v.pts, w: v.w, pen: v.s.pen };
    const path = new Path2D();
    F().trace(path, s);
    ctx.save();
    if (F().penOf(s).fill === 'highlight') {
      ctx.fillStyle = eink() ? '#c8c8c8' : (v.s.color || HL.yellow);
      if (R.dark) ctx.globalAlpha = 0.4; else ctx.globalCompositeOperation = 'multiply';
    } else ctx.fillStyle = v.s.color || R.inkColor;
    ctx.fill(path, 'nonzero');
    ctx.restore();
  }
  function paintInk() {
    if (!R || !R.view || !R.view.ready) return;
    const ctx = fitCanvas(R.inkC);
    ctx.clearRect(0, 0, R.stage.clientWidth, R.stage.clientHeight);
    R.visible = R.view.strokes();
    for (const v of R.visible) fillStroke(ctx, v);
  }
  function clearLive() {
    if (!R) return;
    const ctx = R.liveC.getContext('2d');
    ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, R.liveC.width, R.liveC.height); ctx.restore();
  }

  // ---- keeping the pen's lines ----------------------------------------------------
  function queue(add, remove) {
    for (const s of add || []) R.q.add.push(s);
    for (const id of remove || []) { const i = R.q.add.findIndex(s => s.id === id); if (i >= 0) R.q.add.splice(i, 1); else R.q.remove.push(id); }
    clearTimeout(R.qTimer);
    R.qTimer = setTimeout(flush, 700);
  }
  async function flush() {
    const me = R;
    if (!me || me.flushing || (!me.q.add.length && !me.q.remove.length)) return;
    clearTimeout(me.qTimer);
    const op = { add: me.q.add.splice(0), remove: me.q.remove.splice(0) };
    me.flushing = true;
    try { await K().post('/api/reading/ink', { id: me.id, op }); me.failed = false; }
    catch (e) {
      me.q.add.unshift(...op.add); me.q.remove.unshift(...op.remove);
      if (!me.failed) { me.failed = true; K().errToast('Your pen marks are not saved yet (' + e.message + '). Trying again.'); }
      me.qTimer = setTimeout(flush, 5000);
    } finally { me.flushing = false; }
  }
  function pushUndo(u) { R.undo.push(u); if (R.undo.length > 100) R.undo.shift(); paintTools(); }
  async function undo() {
    const u = R && R.undo.pop();
    if (!u) return;
    paintTools();
    if (u.added) { const ids = new Set(u.added); R.ink = R.ink.filter(s => !ids.has(s.id)); queue([], u.added); paintInk(); }
    if (u.erased) { R.ink.push(...u.erased); queue(u.erased, []); paintInk(); }
    if (u.mark) {
      try {
        const out = await K().post('/api/reading/mark', { id: R.id, op: R.r.item.kind === 'pdf' ? { pdfRemove: u.mark } : { remove: u.mark } });
        R.r.marks = out.marks; marksChanged();
      } catch (e) { K().errToast(e.message); }
    }
  }
  // The marks on the words changed (here, or on another device).
  function marksChanged() {
    if (!R) return;
    if (R.r.item.kind === 'pdf') R.view.paintMarks(); else K().applyMarks(R.r);
    paintFoot();
  }

  // ---- the hand: pen, finger, mouse ------------------------------------------------
  function wire() {
    const { root, stage } = R;
    const on = (t, type, fn, o) => { t.addEventListener(type, fn, o); R.cleanups.push(() => t.removeEventListener(type, fn, o)); };
    on(stage, 'pointerdown', down);
    on(stage, 'pointermove', move);
    on(stage, 'pointerup', e => up(e, false));
    on(stage, 'pointercancel', e => up(e, true));
    on(stage, 'contextmenu', e => { if (R.draw) e.preventDefault(); });
    on(stage, 'wheel', e => { if (e.ctrlKey || performance.now() - (R.wheelAt || 0) < 220 || Math.abs(e.deltaY) + Math.abs(e.deltaX) < 12) return; R.wheelAt = performance.now(); turn(e.deltaY + e.deltaX > 0 ? 1 : -1); }, { passive: true });
    on(window, 'keydown', key, true);
    // A touch that only closes a menu (the menu closes itself, before this page hears of it) is not a tap on the page.
    on(window, 'pointerdown', () => { R.menuAtDown = !!document.querySelector('.rl-pop, .rl-selbar'); }, true);
    // Asking an agent, opening a note: the app goes elsewhere, and the reader with it.
    on(window, 'chattering:route', () => { if (typeof viewKind !== 'undefined' && viewKind !== 'reading') close(); });
    let rs = 0;
    on(window, 'resize', () => { clearTimeout(rs); rs = setTimeout(() => { if (R && R.view && R.view.ready) { R.view.layout(); syncNative(); } }, 160); });
    on(document, 'visibilitychange', () => { if (document.visibilityState === 'hidden') { flush(); savePlace(true); } });
    let sel = 0;
    on(document, 'selectionchange', () => { clearTimeout(sel); sel = setTimeout(() => R && offerSelection(), 350); });
    root.querySelector('.rr-top').onclick = e => {
      const b = e.target.closest('[data-b]');
      if (!b) return;
      const a = b.dataset.b, it = R.r.item;
      if (a === 'close') return close();
      if (a === 'view') return R.view.settings(b);
      if (a === 'marks') return openOverview('marks');
      if (a === 'over') return openOverview();
      if (a === 'note') { const item = it; close(); return K().writeNote(item); }
      if (a === 'more') return K().moreMenu(it.id, b);
      if (a === 'done') return K().update(it.id, { state: it.state === 'done' ? 'reading' : 'done' }).then(x => { if (!R) return; R.r.item = x; paintFoot(); if (x.state === 'done') { K().toast('Done: it moved to Done.'); close(); } }).catch(err => K().errToast(err.message));
    };
    root.querySelector('.rr-pen').onclick = e => {
      if (e.target.closest('.rr-pen-b')) {
        if (R.penDevice) R.penOpen = !R.penOpen;
        else { const take = R.tool === 'read'; R.penOpen = take; R.tool = take ? R.lastTool || 'pen' : 'read'; }
        return setTool(R.tool);
      }
      const b = e.target.closest('[data-t]');
      if (!b || b.disabled) return;
      if (b.dataset.t === 'undo') return undo();
      // With a stylus the choice is made and steps aside; a finger keeps its tools at hand.
      if (R.penDevice) R.penOpen = false;
      setTool(b.dataset.t);
    };
    const scrub = root.querySelector('.rr-scrub input');
    scrub.oninput = () => { root.querySelector('.rr-scrub-l').textContent = `${R.r.item.kind === 'pdf' ? 'page' : 'screen'} ${scrub.value} of ${scrub.max}`; };
    scrub.onchange = () => jump(() => R.view.go(Number(scrub.value) - 1));
    root.querySelector('.rr-scrub').onclick = e => { const b = e.target.closest('[data-pg]'); if (b) R.view.go(R.view.position()[0] + Number(b.dataset.pg)); };
    root.querySelector('.rr-backpill').onclick = () => { const b = R.back; R.back = null; paintBack(); if (b) R.view.restore(b.from); };
    // The app's hooks while the reader is open: its pen's lines, its two-finger tap.
    const hooks = { fileInkAcceptPacked: window.fileInkAcceptPacked, fileInkGesture: window.fileInkGesture };
    window.fileInkAcceptPacked = acceptPacked;
    window.fileInkGesture = kind => { if (kind === 'undo') undo(); };
    R.cleanups.push(() => { window.fileInkAcceptPacked = hooks.fileInkAcceptPacked; window.fileInkGesture = hooks.fileInkGesture; });
    // Menus over the page are the page's, not the pen's: the app is told.
    const mo = new MutationObserver(() => { if (R && R.nativeOn) syncNative(); });
    mo.observe(document.body, { childList: true });
    R.cleanups.push(() => mo.disconnect());
  }
  function key(e) {
    if (!R) return;
    const typing = e.target.closest && e.target.closest('input:not([type=range]), textarea, select, [contenteditable]');
    if (typing) { if (e.key !== 'Escape') e.stopPropagation(); return; }
    const k = e.key;
    const act = k === 'Escape' ? () => { if (document.querySelector('.rl-pop')) K().closePopover(); else if (R.over) closeOverview(); else if (R.chrome) setChrome(false); else close(); }
      : R.over ? null
      : k === 'o' ? () => openOverview()
      : ['ArrowRight', 'PageDown', ' ', 'j', 'l', 'ArrowDown'].includes(k) ? () => turn(1)
      : ['ArrowLeft', 'PageUp', 'k', 'h', 'ArrowUp'].includes(k) ? () => turn(-1)
      : k === 'Home' ? () => R.view.go(0) : k === 'End' ? () => R.view.go(1e9)
      : k === 'z' && (e.ctrlKey || e.metaKey) ? undo : null;
    // The reader has the keyboard: no key reaches the app under it.
    if (!(e.ctrlKey || e.metaKey) || act) e.stopPropagation();
    if (act) { e.preventDefault(); act(); }
  }
  const stagePoint = e => { const r = R.stage.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  function down(e) {
    if (!R || !R.view || !R.view.ready || e.target.closest('.rr-top, .rr-bottom, button, input')) return;
    const type = e.pointerType;
    if (type === 'pen') { R.lastPen = performance.now(); if (!R.penDevice) { R.penDevice = true; R.penOpen = false; try { localStorage.setItem('chattering.ink.pen', '1'); } catch {} if (R.tool === 'read') R.tool = 'pen'; paintTools(); } }
    // A hand resting on the screen while the pen is near is not a tap.
    if (type === 'touch' && R.penDevice && performance.now() - R.lastPen < 1500 && Math.max(e.width || 0, e.height || 0) > 46) return;
    const draws = type === 'pen' || (R.tool !== 'read' && (type === 'mouse' ? e.button === 0 : !R.penDevice));
    const [x, y] = stagePoint(e);
    if (!draws) { R.tap = { id: e.pointerId, x, y, t: performance.now(), sel: !!String(getSelection()).trim(), target: e.target, type }; return; }
    if (R.draw) return;
    e.preventDefault();
    try { R.stage.setPointerCapture(e.pointerId); } catch {}
    hideBar(); K().hideSelBar(); getSelection().removeAllRanges();
    const tool = (e.buttons & 32) || e.button === 5 ? 'erase' : R.tool === 'read' ? 'pen' : R.tool;
    R.draw = { id: e.pointerId, tool, type, pts: [x, y, pressure(e)], t0: Date.now(), start: performance.now(), x0: x, y0: y, far: 0, erased: [], target: e.target };
    if (tool === 'erase') eraseAt(x, y);
  }
  const pressure = e => (e.pointerType === 'pen' && e.pressure > 0 ? clamp(e.pressure, 0.05, 1) : 0.5);
  function move(e) {
    const d = R && R.draw;
    if (!d || e.pointerId !== d.id) return;
    e.preventDefault();
    if (e.pointerType === 'pen') R.lastPen = performance.now();
    const list = typeof e.getCoalescedEvents === 'function' ? e.getCoalescedEvents() : [];
    const ctx = R.liveC.getContext('2d');
    for (const c of (list.length ? list : [e])) {
      const [x, y] = stagePoint(c), n = d.pts.length, lx = d.pts[n - 3], ly = d.pts[n - 2];
      if ((x - lx) ** 2 + (y - ly) ** 2 < 0.36) continue;
      d.far = Math.max(d.far, Math.hypot(x - d.x0, y - d.y0));
      d.pts.push(x, y, pressure(c));
      if (d.tool === 'erase') { eraseAt(x, y, lx, ly); continue; }
      // The line while it is drawn: plain and at once; its pen's shape when it lifts.
      ctx.save();
      ctx.lineCap = 'round'; ctx.lineWidth = R.view.penWidth(d.tool);
      if (d.tool === 'hl') { ctx.strokeStyle = eink() ? '#c8c8c8' : HL.yellow; ctx.globalAlpha = 0.45; ctx.lineCap = 'butt'; } else ctx.strokeStyle = R.inkColor;
      ctx.beginPath(); ctx.moveTo(lx, ly); ctx.lineTo(x, y); ctx.stroke();
      ctx.restore();
    }
  }
  function up(e, cancelled) {
    if (!R) return;
    const d = R.draw;
    if (d && e.pointerId === d.id) {
      R.draw = null;
      const dur = performance.now() - d.start;
      // A touch that did not move is a tap, whatever the tool in hand.
      // (A fingertip rolls: up to 12 px is still a tap; a stylus or a mouse, 6.)
      if (d.far < (d.type === 'touch' ? 12 : 6) && dur < 350) { clearLive(); if (d.erased.length) finishErase(d.erased); else if (!cancelled) tapped(d.x0, d.y0, d.target, false); return; }
      if (cancelled) { clearLive(); return; }
      if (d.tool === 'erase') return finishErase(d.erased);
      return finishStroke(d.pts, d.tool, d.t0);
    }
    const t = R.tap;
    if (!t || e.pointerId !== t.id) return;
    R.tap = null;
    if (cancelled) return;
    const [x, y] = stagePoint(e), dx = x - t.x, dy = y - t.y, dt = performance.now() - t.t;
    if (Math.hypot(dx, dy) < 10 && dt < 500) return tapped(x, y, t.target, t.sel);
    if (t.type === 'touch' && Math.abs(dx) > 45 && Math.abs(dx) > 1.6 * Math.abs(dy) && dt < 700 && !String(getSelection()).trim()) turn(dx < 0 ? 1 : -1);
    else setTimeout(() => R && offerSelection(), 10);
  }
  function tapped(x, y, target, hadSelection) {
    // A tap that lets go of selected words, or closes a menu, is only that.
    if (hadSelection || R.menuAtDown || String(getSelection()).trim()) return;
    const t = target && target.closest ? target : R.stage;
    const m = t.closest('mark.rl-mark');
    if (m) return K().markMenu(R.r, m.dataset.mark, m);
    if (t.closest('a[href], button, input, select, summary')) return;
    const hit = R.view.markAt && R.view.markAt(x, y);
    if (hit) return pdfMarkMenu(hit);
    if (document.querySelector('.rl-pop')) return K().closePopover();
    if (R.chrome) return setChrome(false);
    // The line at the foot (where the reader is) opens the overview.
    if (y > R.stage.clientHeight - 30 - R.safe.bottom) return openOverview();
    const w = R.stage.clientWidth;
    if (x < w * 0.28) turn(-1); else if (x > w * 0.72) turn(1); else setChrome(true);
  }
  async function finishStroke(pts, tool, t0) {
    const me = R;
    const settled = F().settle(pts, { minStep: 0.6 });
    if (tool === 'hl') {
      // Over words, the highlighter marks the words; elsewhere it is a line.
      let id = null;
      try { id = await R.view.highlightFromStroke(settled); } catch {}
      if (R !== me) return;
      if (id) { clearLive(); pushUndo({ mark: id }); return; }
    }
    const s = R.view.anchor(settled, tool);
    if (!s) { clearLive(); return; }
    s.id = uid(); s.t0 = t0 || Date.now(); s.pen = tool === 'hl' ? 'highlighter' : 'fineliner';
    R.ink.push(s);
    R.lastStroke = { ...R.view.groupOf(s, settled), at: performance.now() };
    queue([s], []);
    pushUndo({ added: [s.id] });
    paintInk();
    raf2(() => { if (R === me && !R.draw) clearLive(); });
  }
  function eraseAt(x, y, lx = x, ly = y) {
    const d = R.draw, radius = 9;
    const steps = Math.max(1, Math.ceil(Math.hypot(x - lx, y - ly) / (radius * 0.8)));
    let hit = false;
    for (let k = 1; k <= steps; k++) {
      const px = lx + (x - lx) * k / steps, py = ly + (y - ly) * k / steps;
      for (const v of R.visible || []) {
        if (v.gone || !F().hits({ pts: v.pts, w: v.w }, px, py, radius)) continue;
        v.gone = true; hit = true;
        (d ? d.erased : R.erasing).push(v.s);
      }
    }
    if (hit) { const gone = new Set((d ? d.erased : R.erasing).map(s => s.id)); R.ink = R.ink.filter(s => !gone.has(s.id)); paintInk(); }
  }
  function finishErase(erased) {
    if (!erased.length) return;
    queue([], erased.map(s => s.id));
    pushUndo({ erased });
  }

  // ---- the app's own pen (the e-ink fast nib, design/99) --------------------------
  // The app draws the live line itself and hands each finished line here
  // (fileInkAcceptPacked), in the window's css pixels; through the encrypted
  // link this page is a frame of the app's shell, so places go out and come
  // back shifted by the frame's corner (ink-editor.js tells the story).
  function frameOffset() {
    let x = 0, y = 0, w = window;
    try {
      while (w !== w.top) {
        const f = w.frameElement;
        if (!f) return null;
        const r = f.getBoundingClientRect(), cs = w.parent.getComputedStyle(f);
        x += r.left + (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.paddingLeft) || 0);
        y += r.top + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.paddingTop) || 0);
        w = w.parent;
      }
    } catch { return null; }
    return [x, y];
  }
  function nativeInk() {
    const n = window.ChatteringInk;
    return n && typeof n.setRegion === 'function' && typeof n.setHoles === 'function' && frameOffset() ? n : null;
  }
  function syncNative() {
    const n = nativeInk();
    if (!R || !n) return;
    try {
      const on = R.penDevice && R.view && R.view.ready;
      R.nativeOn = on;
      if (!on) { n.setEnabled(false); return; }
      const [ox, oy] = frameOffset(), r = R.stage.getBoundingClientRect();
      n.setPixelRatio?.(devicePixelRatio);
      n.setRegion(Math.round(r.left + ox), Math.round(r.top + oy), Math.round(r.right + ox), Math.round(r.bottom + oy));
      const covers = [...document.querySelectorAll('.rl-pop, .rl-selbar, .rr-selbar, .rr-pen, .rr-over:not([hidden]), .rr-backpill:not([hidden]), .rr-mini:not([hidden])')];
      if (R.chrome) covers.push(R.root.querySelector('.rr-top'), R.root.querySelector('.rr-bottom'));
      n.setHoles(covers.map(c => { const b = c.getBoundingClientRect(); return [b.left + ox - 4, b.top + oy - 4, b.right + ox + 4, b.bottom + oy + 4].map(Math.round).join(','); }).join(';'));
      n.setErase(R.tool === 'erase');
      const tool = R.tool === 'read' ? 'pen' : R.tool;
      n.setWidth?.(R.view.penWidth(tool));
      if (typeof n.setPen === 'function') n.setPen(tool === 'hl' ? 'highlighter' : 'fineliner', tool === 'hl' ? 4 : 0, tool === 'hl' ? 0x66ffe04a | 0 : 0xff000000 | 0);
      n.setEnabled(true);
    } catch {}
  }
  function nativeOff(me) {
    const n = window.ChatteringInk;
    if (!n || !me.nativeOn) return;
    try { n.setEnabled(false); n.setHoles?.(''); } catch {}
  }
  function acceptPacked(packed, erase) {
    if (!R || !R.view || !R.view.ready) return;
    const [ox, oy] = frameOffset() || [0, 0], r = R.stage.getBoundingClientRect();
    const pts = [];
    let dur = 0;
    for (const part of String(packed || '').split(' ')) {
      const v = part.split(',').map(Number);
      if (v.length < 2 || !Number.isFinite(v[0]) || !Number.isFinite(v[1])) continue;
      pts.push(v[0] - ox - r.left, v[1] - oy - r.top, Number.isFinite(v[2]) && v[2] > 0 ? Math.min(1, v[2]) : 0.5);
      if (Number.isFinite(v[3])) dur = v[3];
    }
    if (!pts.length) return;
    R.lastPen = performance.now();
    const done = () => raf2(() => { const n = nativeInk(); try { if (n && typeof n.strokeDrawn === 'function') n.strokeDrawn(); else n?.clearAll(); } catch {} });
    let far = 0;
    for (let i = 3; i < pts.length; i += 3) far = Math.max(far, Math.hypot(pts[i] - pts[0], pts[i + 1] - pts[1]));
    // The pen touched and left: a tap (it turns the page like a finger).
    if (far < 4 && dur < 350 && !erase && R.tool !== 'erase') {
      try { nativeInk()?.clearLive?.(); } catch {}
      return tapped(pts[0], pts[1], document.elementFromPoint(pts[0] + r.left, pts[1] + r.top), false);
    }
    if (erase || R.tool === 'erase') {
      R.erasing = [];
      eraseAt(pts[0], pts[1]);
      for (let i = 3; i < pts.length; i += 3) eraseAt(pts[i], pts[i + 1], pts[i - 3], pts[i - 2]);
      finishErase(R.erasing); R.erasing = null;
      return done();
    }
    Promise.resolve(finishStroke(pts, R.tool === 'read' ? 'pen' : R.tool, Date.now() - dur)).then(done, done);
  }

  // The words in a range of a paper's text: its lines end in line breaks, not spaces
  // (a word cut by a hyphen at the end of a line stays one word).
  function rangeText(range) {
    const f = range.cloneContents();
    for (const br of f.querySelectorAll('br')) br.replaceWith(/-$/.test((br.previousSibling && br.previousSibling.textContent) || '') ? '' : ' ');
    return f.textContent.replace(/\s+/g, ' ').trim();
  }

  // ---- marks on words: the bar on a selection, a mark's menu, the list -------------
  let bar = null;
  function hideBar() { if (bar) { bar.remove(); bar = null; if (R && R.nativeOn) syncNative(); } }
  function offerSelection() {
    if (!R || !R.view || !R.view.ready || R.draw) return;
    if (R.r.item.kind !== 'pdf') return K().offerOnSelection(R.r, { quiet: true });
    const sel = getSelection();
    const range = sel && !sel.isCollapsed && sel.rangeCount ? sel.getRangeAt(0) : null;
    if (!range || !R.view.textEl || !R.view.textEl.contains(range.commonAncestorContainer) || !String(sel).trim()) return hideBar();
    if (bar) return;
    bar = el('div', 'rl-selbar rr-selbar', '<button type="button" data-s="mark">Highlight</button><button type="button" data-s="note">Note</button><button type="button" data-s="ask">Ask</button>');
    document.body.append(bar);
    const rect = range.getBoundingClientRect(), w = bar.offsetWidth, hgt = bar.offsetHeight;
    let top = matchMedia('(pointer: coarse)').matches ? rect.bottom + 10 : rect.top - hgt - 8;
    if (top < 8) top = rect.bottom + 10;
    if (top + hgt > innerHeight - 8) top = Math.max(8, rect.top - hgt - 8);
    bar.style.top = top + 'px';
    bar.style.left = clamp(rect.left + rect.width / 2 - w / 2, 8, innerWidth - w - 8) + 'px';
    bar.onpointerdown = e => e.preventDefault();
    bar.onclick = async e => {
      const b = e.target.closest('[data-s]');
      const s = getSelection(), rg = s && s.rangeCount && !s.isCollapsed ? s.getRangeAt(0) : range;
      if (!b) return;
      const text = rangeText(rg);
      hideBar();
      if (b.dataset.s === 'ask') { const it = R.r.item, page = R.view.n; close(); return K().askAgent(it, [{ quote: text, page }]); }
      const mark = await R.view.markRange(rg);
      getSelection().removeAllRanges();
      if (mark) { pushUndo({ mark: mark.id }); if (b.dataset.s === 'note') { const hit = R.view.markEl(mark.id); if (hit) pdfMarkMenu({ mark, el: hit }, true); } }
    };
    if (R.nativeOn) syncNative();
  }
  // A highlight on a paper's page: its note, its colour, asking, removing.
  function pdfMarkMenu({ mark: m, el: anchor }, focus = false) {
    const h = K().h;
    const pop = K().openPopover(anchor, `<div class="rl-pop-title">“${h(m.text.length > 120 ? m.text.slice(0, 120) + '…' : m.text)}”</div>
      <textarea class="rl-note" rows="4" placeholder="Your note on this (saved as you go)">${h(m.note || '')}</textarea>
      <div class="rl-pop-foot"><span class="rl-colors">${Object.keys(HL).map(c => `<button type="button" class="rl-swatch rl-c-${c}${m.color === c ? ' on' : ''}" data-color="${c}" aria-label="${c}"></button>`).join('')}</span>
        <span><button type="button" class="rl-small" data-ask>Ask</button> <button type="button" class="rl-small rl-danger" data-remove>Remove</button></span></div>`, 'rl-pop-mark');
    const ta = pop.querySelector('.rl-note');
    const send = async op => { const out = await K().post('/api/reading/mark', { id: R.id, op }); if (R) { R.r.marks = out.marks; marksChanged(); } return out; };
    let saved = m.note || '', timer = 0;
    const saveNote = async () => { clearTimeout(timer); if (!R || ta.value === saved) return; const note = ta.value; try { await send({ pdfChange: { id: m.id, note } }); saved = note; } catch (e) { K().errToast('Note not saved: ' + e.message); } };
    ta.oninput = () => { clearTimeout(timer); timer = setTimeout(saveNote, 800); };
    ta.onblur = saveNote;
    const obs = new MutationObserver(() => { if (!pop.isConnected) { obs.disconnect(); saveNote(); } });
    obs.observe(document.body, { childList: true });
    pop.onclick = async e => {
      const c = e.target.closest('[data-color]');
      try {
        if (c) { await send({ pdfChange: { id: m.id, color: c.dataset.color } }); for (const s of pop.querySelectorAll('.rl-swatch')) s.classList.toggle('on', s === c); return; }
        if (e.target.closest('[data-ask]')) { await saveNote(); const it = R.r.item; close(); return K().askAgent(it, [{ quote: m.text, note: ta.value, page: m.page }]); }
        if (e.target.closest('[data-remove]')) { K().closePopover(); await send({ pdfRemove: m.id }); }
      } catch (err) { K().errToast(err.message); }
    };
    if (focus) ta.focus();
  }
  // ---- the overview: the pages at a glance, the contents, the marks ------------------
  function closeOverview() {
    if (!R || !R.over) return;
    try { R.over.io && R.over.io.disconnect(); } catch {}
    R.over = null;
    const o = R.root.querySelector('.rr-over');
    o.hidden = true; o.replaceChildren();
    syncNative();
  }
  async function openOverview(want) {
    if (!R || !R.view || !R.view.ready) return;
    setChrome(false); K().closePopover(); hideBar(); K().hideSelBar();
    const me = R, v = R.view, h = K().h, pdf = R.r.item.kind === 'pdf', o = R.root.querySelector('.rr-over');
    const toc = await v.outline().catch(() => []);
    if (R !== me) return;
    const marks = pdf ? ((R.r.marks.pdf && R.r.marks.pdf.list) || []) : v.marksInOrder();
    const tabs = [...(pdf ? [['pages', 'Pages']] : []), ...(toc.length ? [['contents', 'Contents']] : []), ['marks', 'Marks' + (marks.length ? ' ' + marks.length : '')]];
    const state = R.over = { tab: tabs.some(t => t[0] === want) ? want : tabs[0][0], io: null };
    const [at, total] = v.position();
    // Which pages carry marks, for the pages at a glance.
    const marked = new Map();
    if (pdf) { for (const m of marks) marked.set(m.page, (marked.get(m.page) || 0) + 1); for (const x of R.ink) if (x.page && !marked.has(x.page)) marked.set(x.page, 0); }
    const body = () => {
      if (state.tab === 'pages') return `<div class="rr-thumbs">${Array.from({ length: total }, (_, i) => `<button type="button" class="rr-thumb" data-n="${i + 1}"${i === at ? ' aria-current="page"' : ''}><canvas></canvas><span>${i + 1}${marked.has(i + 1) ? ' <em>' + (marked.get(i + 1) ? '▮' + marked.get(i + 1) : '✎') + '</em>' : ''}</span></button>`).join('')}</div>`;
      if (state.tab === 'contents') {
        let cur = -1;
        toc.forEach((t, i) => { if (t.n - 1 <= at) cur = i; });
        return `<ol class="rr-toc">${toc.map((t, i) => `<li><button type="button" data-toc="${i}" style="padding-left:${12 + t.depth * 18}px"${i === cur ? ' aria-current="true"' : ''}><span>${h(t.title)}</span><i>${t.n}</i></button></li>`).join('')}</ol>`;
      }
      return marks.length ? `<ol class="rl-marks-list rr-marks">${marks.map((m, i) => `<li data-i="${i}" tabindex="0">${pdf ? `<span class="rl-dim">page ${m.page}</span>` : ''}
          ${m.quote || m.text ? `<q class="rl-c-${h(m.color || 'yellow')}">${h(m.quote || m.text)}</q>` : ''}${m.note ? `<p>${h(m.note)}</p>` : ''}</li>`).join('')}</ol>
          <p class="rr-over-foot"><button type="button" class="rl-small" data-ask>Ask an agent about these</button></p>`
        : '<p class="rl-dim rr-over-none">Nothing marked yet. Select words (a long press) to highlight them or write a note; draw over words with the highlighter; write anywhere with the pen.</p>';
    };
    const paint = () => {
      try { state.io && state.io.disconnect(); } catch {}
      o.innerHTML = `<div class="rr-over-head"><div class="rr-over-tabs" role="tablist">${tabs.map(([k, l]) => `<button type="button" role="tab" aria-selected="${state.tab === k}" data-tab="${k}">${l}</button>`).join('')}</div>
        <span class="rr-over-pos">${h(v.label())}</span><button type="button" class="rr-b" data-over-close aria-label="Close">✕</button></div><div class="rr-over-body">${body()}</div>`;
      o.hidden = false;
      const cur = o.querySelector('[aria-current]');
      if (cur) cur.scrollIntoView({ block: 'center' });
      if (state.tab === 'pages') thumbs(o, state, v);
      syncNative();
    };
    o.onclick = e => {
      if (e.target.closest('[data-over-close]')) return closeOverview();
      const tab = e.target.closest('[data-tab]');
      if (tab) { state.tab = tab.dataset.tab; return paint(); }
      if (e.target.closest('[data-ask]')) { const it = R.r.item; close(); return K().askAgent(it, marks.map(m => ({ quote: m.quote || m.text, note: m.note, page: m.page }))); }
      const th = e.target.closest('[data-n]'), tc = e.target.closest('[data-toc]'), li = e.target.closest('li[data-i]');
      if (!th && !tc && !li) return;
      closeOverview();
      jump(() => (th ? v.go(Number(th.dataset.n) - 1) : tc ? v.goOutline(toc[Number(tc.dataset.toc)]) : v.goMark(marks[Number(li.dataset.i)])));
    };
    paint();
  }
  // The small pages, drawn as they come into view, two at a time, with the marks on them.
  function thumbs(o, state, v) {
    const dpr = Math.min(2, devicePixelRatio || 1), queue = [];
    let busy = 0;
    const pump = () => {
      while (busy < 2 && queue.length) {
        const cell = queue.shift(), n = Number(cell.dataset.n), c = cell.querySelector('canvas');
        busy++;
        v.thumb(n, Math.round(c.clientWidth * dpr)).then(t => {
          if (!R || R.over !== state || !c.isConnected) return;
          c.width = t.c.width; c.height = t.c.height;
          const ctx = c.getContext('2d');
          ctx.drawImage(t.c, 0, 0);
          ctx.save(); ctx.globalCompositeOperation = 'multiply';
          for (const m of (R.r.marks.pdf && R.r.marks.pdf.list) || []) if (m.page === n && m.rects) { ctx.fillStyle = HL[m.color] || HL.yellow; for (const [x0, y0, x1, y1] of m.rects) ctx.fillRect(x0 * t.s, y0 * t.s - 1, (x1 - x0) * t.s, (y1 - y0) * t.s + 2); }
          ctx.restore();
          for (const x of R.ink) if (x.page === n) fillStroke(ctx, { s: x, pts: x.pts.map((p, i) => (i % 3 === 2 ? p : p * t.s)), w: Math.max(1.2, x.w * t.s) });
          cell.classList.add('rr-thumb-on');
        }).catch(() => {}).finally(() => { busy--; pump(); });
      }
    };
    state.io = new IntersectionObserver(entries => { for (const e of entries) if (e.isIntersecting) { state.io.unobserve(e.target); queue.push(e.target); } pump(); }, { root: o.querySelector('.rr-over-body'), rootMargin: '300px' });
    for (const cell of o.querySelectorAll('.rr-thumb')) state.io.observe(cell);
  }

  // ---- an article: its text in pages of this screen ---------------------------------
  const TYPE = () => ({ size: form() === 'eink' ? 21 : form() === 'phone' ? 18 : 19, face: 'serif', lh: 1.6, margin: 1, justify: false, ...pref('type', {}) });
  function articleView(R) {
    const v = { ready: false, page: 0, pages: 1, per: 1, gen: 0 };
    const stage = R.stage, it = R.r.item, h = K().h;
    const wrap = el('div', 'rr-art', `<article class="md rl-article rr-flow" lang="${h(it.lang || '')}">
      <h1 class="rl-article-title">${h(it.title)}</h1>${K().metaWords(it) ? `<p class="rl-article-meta">${h(K().metaWords(it))}</p>` : ''}
      <div class="rl-article-body"></div>
      <p class="rr-end"><button type="button" class="rl-small" data-end-done>✓ Done with it</button></p></article>`);
    const flow = wrap.querySelector('.rr-flow'), body = wrap.querySelector('.rl-article-body');
    let type = TYPE(), W = 0, G = 0, mx = 0, index = null, starts = null, rects = new Map(), wanted = (it.place && it.place.offset) || null;

    v.init = async () => {
      const clean = await K().cleanArticle(it, R.r.html);
      for (const img of clean.querySelectorAll('img')) img.setAttribute('loading', 'eager');
      body.append(clean);
      stage.prepend(wrap);
      R.r.article = body;
      K().applyMarks(R.r);
      wrap.querySelector('[data-end-done]').onclick = () => K().update(it.id, { state: 'done' }).then(() => { K().toast('Done: it moved to Done.'); close(); }).catch(e => K().errToast(e.message));
      // Pictures arriving and marks wrapping words move the lines: the pages are counted again, the place kept.
      let t = 0;
      const again = () => { clearTimeout(t); t = setTimeout(() => { if (v.ready && !R.draw) v.layout(); }, 120); };
      body.addEventListener('load', again, true);
      v.mo = new MutationObserver(() => { index = null; again(); });
      v.mo.observe(body, { childList: true, subtree: true });
      if (document.fonts && document.fonts.ready) await Promise.race([document.fonts.ready, new Promise(r => setTimeout(r, 800))]);
      v.ready = true;
      v.layout();
      if (wanted == null && it.place && it.place.fraction > 0.01) v.go(Math.round(it.place.fraction * (v.pages - 1)));
    };
    v.dispose = () => { v.mo && v.mo.disconnect(); };

    // The text as one run of characters (the marks' own count), and where each is on screen.
    const idx = () => {
      if (!index) { index = K().textIndex(body); starts = new Map(index.nodes.map(x => [x.node, x.start])); rects = new Map(); v.gen++; }
      return index;
    };
    function nodeAt(o) {
      const nodes = idx().nodes;
      let a = 0, b = nodes.length - 1;
      while (a < b) { const m = (a + b + 1) >> 1; if (nodes[m].start <= o) a = m; else b = m - 1; }
      return nodes[a] || null;
    }
    // The box of the character at o (in the flow's own frame, so a turned page does not move it).
    function rectAt(o) {
      if (rects.has(o)) return rects.get(o);
      const total = idx().text.length, base = flow.getBoundingClientRect(), range = document.createRange();
      let out = null;
      for (let k = o, tries = 0; k < total && tries < 300 && !out; k++, tries++) {
        const n = nodeAt(k);
        if (!n) break;
        const at = k - n.start;
        if (at >= n.node.data.length) continue;
        range.setStart(n.node, at); range.setEnd(n.node, at + 1);
        const r = [...range.getClientRects()].find(x => x.width > 0 || x.height > 0);
        if (r) out = { x: r.left - base.left, y: r.top - base.top, h: r.height };
      }
      rects.set(o, out);
      return out;
    }
    const colOf = r => Math.max(0, Math.floor((r.x + 1) / (W + G)));
    const pageOf = o => { const r = rectAt(o); return r ? Math.floor(colOf(r) / v.per) : v.pages - 1; };
    // The first character on the page now on screen.
    function offsetNow() {
      if (v.page === 0) return 0;
      let a = 0, b = idx().text.length - 1;
      while (a < b) { const m = (a + b) >> 1; if (pageOf(m) >= v.page) b = m; else a = m + 1; }
      return a;
    }

    v.layout = () => {
      const keep = wanted != null ? wanted : v.laid ? offsetNow() : 0;
      wanted = null;
      type = TYPE();
      const SW = stage.clientWidth, SH = stage.clientHeight, fs = type.size;
      const top = Math.round(clamp(SH * 0.035, 26, 56)) + R.safe.top, bottom = Math.round(clamp(SH * 0.03, 22, 44)) + 26 + R.safe.bottom;
      const two = SW >= 860 && SW > SH * 1.15;
      v.per = two ? 2 : 1;
      // White around the words: a share of the screen, never a sliver (three choices under Aa).
      const edge = Math.round(clamp(SW * [0.045, 0.07, 0.1][type.margin], [16, 28, 40][type.margin], 96));
      if (two) { mx = edge; G = 2 * mx; W = Math.floor((SW - 4 * mx) / 2); }
      else { W = Math.floor(Math.min(SW - 2 * edge, fs * [44, 37, 31][type.margin])); mx = (SW - W) / 2; G = SW - W; }
      v.H = SH - top - bottom; v.top = top; v.step = v.per * (W + G);
      flow.style.cssText = `transition:none;font-size:${fs}px;line-height:${type.lh};font-family:var(--rr-${type.face});text-align:${type.justify ? 'justify' : 'start'};hyphens:${type.justify ? 'auto' : 'manual'};`
        + `width:${two ? 2 * W + G : W}px;height:${v.H}px;column-width:${W}px;column-gap:${G}px;margin:${top}px 0 0 ${mx}px;--rr-h:${v.H}px;`;
      index = null; idx();
      const cols = Math.max(1, Math.round((flow.scrollWidth + G) / (W + G)));
      v.pages = Math.ceil(cols / v.per);
      v.laid = true;
      v.page = clamp(keep ? pageOf(keep) : 0, 0, v.pages - 1);
      flow.style.transform = `translate3d(${-v.page * v.step}px,0,0)`;
      void flow.offsetWidth;
      flow.style.transition = '';
      shown();
    };
    v.go = i => { const p = clamp(i, 0, v.pages - 1); if (p === v.page) return false; v.page = p; flow.style.transform = `translate3d(${-p * v.step}px,0,0)`; shown(); return true; };
    v.next = () => v.go(v.page + 1);
    v.prev = () => v.go(v.page - 1);
    v.position = () => [v.page, v.pages];
    v.label = () => `${v.page + 1} / ${v.pages}`;
    v.progress = () => (v.page + 1) / v.pages;
    v.mark = () => ({ offset: offsetNow(), label: 'screen ' + (v.page + 1) });
    v.restore = pos => v.go(pos.offset ? pageOf(pos.offset) : 0);
    const pageOfEl = e => { const r = e.getClientRects()[0], base = flow.getBoundingClientRect(); return r ? Math.floor(colOf({ x: r.left - base.left }) / v.per) : 0; };
    // The headings, as the contents: each with the screen it is on here.
    v.outline = async () => {
      const hs = [...body.querySelectorAll('h1, h2, h3, h4')].filter(e => e.textContent.trim()).slice(0, 300);
      const least = Math.min(6, ...hs.map(e => Number(e.tagName[1])));
      return hs.map(e => ({ title: e.textContent.trim().slice(0, 200), depth: Math.min(3, Number(e.tagName[1]) - least), n: pageOfEl(e) + 1, el: e }));
    };
    v.goOutline = t => v.go(pageOfEl(t.el));
    v.place = () => ({ fraction: v.pages > 1 ? Math.round(v.page / (v.pages - 1) * 1000) / 1000 : 1, offset: offsetNow() });
    v.penWidth = tool => (tool === 'hl' ? 0.75 : 0.085) * type.size;

    // The character nearest a point of the stage: the text's own, or the line beside a margin.
    function caret(x, y) {
      const sr = stage.getBoundingClientRect(), fromPoint = (cx, cy) => {
        if (document.caretRangeFromPoint) { const r = document.caretRangeFromPoint(cx, cy); return r ? [r.startContainer, r.startOffset] : null; }
        const p = document.caretPositionFromPoint && document.caretPositionFromPoint(cx, cy); return p ? [p.offsetNode, p.offset] : null;
      };
      const c = clamp(Math.floor((x - mx + G / 2) / (W + G)), 0, v.per - 1), left = mx + c * (W + G);
      const cx = clamp(x, left + 2, left + W - 2), lh = type.size * type.lh;
      idx();
      for (const dy of [0, -lh * 0.6, lh * 0.6, -lh * 1.4, lh * 1.4, -lh * 3, lh * 3]) {
        const cy = clamp(y + dy, v.top + 2, v.top + v.H - 2);
        const hit = fromPoint(cx + sr.left, cy + sr.top);
        if (hit && hit[0].nodeType === 3 && starts.has(hit[0])) return starts.get(hit[0]) + Math.min(hit[1], hit[0].data.length);
      }
      return null;
    }
    // A pen line, kept by the word it was drawn at: its points in ems from that word.
    v.anchor = (pts, tool) => {
      const last = R.lastStroke, em = type.size;
      let o = null;
      // Writing goes on: the lines of one word or one sketch share their word, and move as one.
      if (last && last.gen === v.gen && last.page === v.page && performance.now() - last.at < 2500 && Math.hypot(pts[0] - last.x, pts[1] - last.y) < 7 * em) o = last.o;
      if (o == null) o = caret(pts[0], pts[1]);
      if (o == null) o = offsetNow();
      const a = rectAt(o);
      if (!a) return null;
      const ax = a.x - v.page * v.step + mx, ay = a.y + v.top, out = [];
      for (let i = 0; i < pts.length; i += 3) out.push((pts[i] - ax) / em, (pts[i + 1] - ay) / em, pts[i + 2]);
      return { o, q: idx().text.slice(o, o + 32), pts: out, w: tool === 'hl' ? 0.75 : 0.085 };
    };
    v.groupOf = (s, pts) => ({ o: s.o, gen: v.gen, page: v.page, x: pts[pts.length - 3], y: pts[pts.length - 2] });
    v.strokes = () => {
      const out = [], em = type.size, text = idx().text;
      for (const s of R.ink) {
        if (s.o == null) continue;
        // The words moved (the article was taken out of its page again): found by what they say.
        let o = s.o;
        if (s.q && text.substr(o, s.q.length) !== s.q) { const i = text.indexOf(s.q); if (i >= 0) o = i; }
        const a = rectAt(o);
        if (!a || Math.floor(colOf(a) / v.per) !== v.page) continue;
        const ax = a.x - v.page * v.step + mx, ay = a.y + v.top, pts = new Array(s.pts.length);
        for (let i = 0; i < s.pts.length; i += 3) { pts[i] = ax + s.pts[i] * em; pts[i + 1] = ay + s.pts[i + 1] * em; pts[i + 2] = s.pts[i + 2]; }
        out.push({ s, pts, w: s.w * em });
      }
      return out;
    };
    // The highlighter over words: those words, whole, become a highlight.
    v.highlightFromStroke = async pts => {
      const n = pts.length, text = idx().text;
      let a = caret(pts[0], pts[1]), b = caret(pts[n - 3], pts[n - 2]);
      if (a == null || b == null) return null;
      if (a > b) [a, b] = [b, a];
      while (a > 0 && /\S/.test(text[a - 1]) && /\S/.test(text[a])) a--;
      while (b < text.length && /\S/.test(text[b]) && b > 0 && /\S/.test(text[b - 1])) b++;
      const quote = text.slice(a, b);
      if (quote.trim().length < 2) return null;
      const mark = await K().addMark(R.r, { quote, prefix: text.slice(Math.max(0, a - 32), a), suffix: text.slice(b, b + 32), color: 'yellow' });
      return mark ? mark.id : null;
    };
    v.marksInOrder = () => {
      const order = new Map([...body.querySelectorAll('mark.rl-mark')].map((e, i) => [e.dataset.mark, i]).reverse());
      return (R.r.marks.article || []).slice().sort((a, b) => (order.get(a.id) ?? 1e9) - (order.get(b.id) ?? 1e9));
    };
    v.goMark = m => {
      const e = body.querySelector(`mark[data-mark="${m.id}"]`);
      if (!e) { K().toast('These words are no longer in the article.'); return false; }
      return v.go(pageOfEl(e));
    };
    v.settings = anchor => {
      const paint = () => `<div class="rl-pop-title">How it reads on this screen</div>
        <div class="rr-set"><span>Size</span><span><button type="button" class="rl-small" data-k="size" data-d="-1">A−</button> <b>${type.size}</b> <button type="button" class="rl-small" data-k="size" data-d="1">A+</button></span></div>
        <div class="rr-set"><span>Type</span><span>${[['serif', 'Serif'], ['sans', 'Sans']].map(([k, l]) => `<button type="button" class="rl-small${type.face === k ? ' on' : ''}" data-k="face" data-v="${k}">${l}</button>`).join(' ')}</span></div>
        <div class="rr-set"><span>Lines</span><span>${[[1.4, 'Close'], [1.6, 'Normal'], [1.85, 'Open']].map(([k, l]) => `<button type="button" class="rl-small${type.lh === k ? ' on' : ''}" data-k="lh" data-v="${k}">${l}</button>`).join(' ')}</span></div>
        <div class="rr-set"><span>Margins</span><span>${['Narrow', 'Normal', 'Wide'].map((l, k) => `<button type="button" class="rl-small${type.margin === k ? ' on' : ''}" data-k="margin" data-v="${k}">${l}</button>`).join(' ')}</span></div>
        <div class="rr-set"><span>Edges</span><span>${[[false, 'Ragged'], [true, 'Justified']].map(([k, l]) => `<button type="button" class="rl-small${type.justify === k ? ' on' : ''}" data-k="justify" data-v="${k}">${l}</button>`).join(' ')}</span></div>`;
      const pop = K().openPopover(anchor, paint(), 'rr-pop-type');
      pop.onclick = e => {
        const b = e.target.closest('[data-k]');
        if (!b) return;
        const k = b.dataset.k, t = { ...type };
        if (k === 'size') t.size = clamp(type.size + Number(b.dataset.d), 13, 34);
        else if (k === 'face') t.face = b.dataset.v;
        else if (k === 'justify') t.justify = b.dataset.v === 'true';
        else t[k] = Number(b.dataset.v);
        setPref('type', t);
        v.layout();
        pop.innerHTML = paint();
      };
    };
    return v;
  }

  // ---- a paper: its own pages, walked in pieces this screen can show ---------------
  let pdfLib = null;
  function loadPdf() {
    return pdfLib ||= import(PDF_ROOT + '/build/pdf.mjs').then(lib => { lib.GlobalWorkerOptions.workerSrc = PDF_ROOT + '/build/pdf.worker.mjs'; return lib; });
  }
  /**
   * What is on a page and in which order it is read, from a small picture
   * of it: the box of everything printed, and its regions (a run across
   * the whole width, or the columns of a part set in columns), top to
   * bottom, left to right. No words are read: a figure, an equation, a
   * table are ink like any other. In the page's own units.
   */
  function analyse(data, W, H, unit) {
    const ink = new Uint8Array(W * H);
    for (let i = 0, p = 0; i < W * H; i++, p += 4) ink[i] = data[p + 3] > 40 && (0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]) < 185 ? 1 : 0;
    const colSum = (x0, x1, y0, y1) => { const out = new Int32Array(x1 - x0); for (let y = y0; y < y1; y++) for (let x = x0, o = y * W + x0; x < x1; x++, o++) out[x - x0] += ink[o]; return out; };
    const rowSum = (x0, x1, y0, y1) => { const out = new Int32Array(y1 - y0); for (let y = y0; y < y1; y++) { let n = 0; for (let x = x0, o = y * W + x0; x < x1; x++, o++) n += ink[o]; out[y - y0] = n; } return out; };
    // Runs of lines with ink ([from, to)), a gap shorter than `join` not counting as one.
    const runs = (sums, floor, join) => {
      const out = [];
      let from = -1, last = -1;
      for (let i = 0; i < sums.length; i++) {
        if (sums[i] <= floor) continue;
        if (from < 0) from = i; else if (i - last - 1 > join) { out.push([from, last + 1]); from = i; }
        last = i;
      }
      if (from >= 0) out.push([from, last + 1]);
      return out;
    };
    const box = (x0, x1, y0, y1) => {
      const cs = colSum(x0, x1, y0, y1), rs = rowSum(x0, x1, y0, y1);
      let a = 0, b = cs.length - 1, c = 0, d = rs.length - 1;
      while (a < b && !cs[a]) a++; while (b > a && !cs[b]) b--; while (c < d && !rs[c]) c++; while (d > c && !rs[d]) d--;
      return cs[a] ? { x0: x0 + a, x1: x0 + b + 1, y0: y0 + c, y1: y0 + d + 1 } : null;
    };
    const page = box(0, W, 0, H);
    if (!page) return { blank: true, bbox: { x0: 0, y0: 0, x1: W * unit, y1: H * unit }, regions: [], gaps: () => [] };
    // A thin strip down one side, well apart from the text (a stamp, line numbers): not what is read.
    const strips = runs(colSum(page.x0, page.x1, page.y0, page.y1), 0, Math.max(3, Math.round(W * 0.02)));
    if (strips.length > 1) {
      const base = page.x0, thin = r => r[1] - r[0] <= W * 0.035, first = thin(strips[0]);
      if (first) page.x0 = base + strips[1][0];
      if (strips.length > (first ? 2 : 1) && thin(strips[strips.length - 1])) page.x1 = base + strips[strips.length - 2][1];
    }
    const bw = page.x1 - page.x0;
    // Bands: parts of the page with white right across between them.
    const rough = runs(rowSum(page.x0, page.x1, page.y0, page.y1), Math.max(0, Math.floor(bw * 0.003)), Math.max(3, Math.round(H * 0.0055)))
      .map(([a, b]) => ({ y0: page.y0 + a, y1: page.y0 + b }));
    // A band set in columns has a white gutter down its middle.
    const gutterOf = (y0, y1) => {
      if (y1 - y0 < H * 0.06) return null;
      const cols = runs(colSum(page.x0, page.x1, y0, y1), Math.floor((y1 - y0) * 0.004), 0);
      let best = null;
      for (let i = 0; i + 1 < cols.length; i++) {
        const g0 = cols[i][1], g1 = cols[i + 1][0], mid = (g0 + g1) / 2;
        if (g1 - g0 < Math.max(5, W * 0.013) || mid < bw * 0.3 || mid > bw * 0.7) continue;
        if (!best || g1 - g0 > best[1] - best[0]) best = [g0, g1];
      }
      return best && [page.x0 + best[0], page.x0 + best[1]];
    };
    // A band without one may be a figure or a table across the page with
    // columns right under it (or over it), no clear white between: it is
    // cut at the thin white line that leaves the tallest part in columns.
    const refine = (b, depth) => {
      b.gutter = gutterOf(b.y0, b.y1);
      if (b.gutter || depth >= 3 || b.y1 - b.y0 < H * 0.15) return [b];
      const rs = rowSum(page.x0, page.x1, b.y0, b.y1), floor = Math.floor(bw * 0.003), white = [];
      for (let i = 0; i < rs.length; i++) {
        if (rs[i] > floor) continue;
        let k = i; while (k + 1 < rs.length && rs[k + 1] <= floor) k++;
        if (k - i >= 1) white.push([b.y0 + i, b.y0 + k + 1]);
        i = k;
      }
      let best = null;
      for (const [a, z] of white.sort((p, q) => (q[1] - q[0]) - (p[1] - p[0])).slice(0, 8)) {
        for (const [y0, y1] of [[b.y0, a], [z, b.y1]]) if ((!best || y1 - y0 > best.tall) && gutterOf(y0, y1)) best = { a, z, tall: y1 - y0 };
      }
      return best ? [...refine({ y0: b.y0, y1: best.a }, depth + 1), ...refine({ y0: best.z, y1: b.y1 }, depth + 1)] : [b];
    };
    const bands = rough.flatMap(b => refine(b, 0));
    // Neighbours with the same gutter are one part in columns; the rest run across.
    const parts = [];
    for (const b of bands) {
      const last = parts[parts.length - 1];
      if (last && !!last.gutter === !!b.gutter && (!b.gutter || Math.min(last.gutter[1], b.gutter[1]) - Math.max(last.gutter[0], b.gutter[0]) >= 3)) {
        last.y1 = b.y1;
        if (b.gutter) last.gutter = [Math.max(last.gutter[0], b.gutter[0]), Math.min(last.gutter[1], b.gutter[1])];
      } else parts.push({ ...b });
    }
    const regions = [];
    for (const p of parts) {
      const sides = p.gutter ? [[page.x0, p.gutter[0]], [p.gutter[1], page.x1]] : [[page.x0, page.x1]];
      for (const [a, b] of sides) { const r = box(a, b, p.y0, p.y1); if (r) regions.push(r); }
    }
    // What rides at the very top or bottom (a running head, a page number, a
    // publisher's tab bleeding off the sheet) is not walked through; the
    // whole page still shows it.
    const edge = r => { const w = r.x1 - r.x0, h = r.y1 - r.y0; return ((r.y1 <= H * 0.07 || r.y0 >= H * 0.94) && (h < H * 0.04 || w < W * 0.25)) || ((r.x0 <= 1 || r.y0 <= 1 || r.x1 >= W - 1 || r.y1 >= H - 1) && w * h < W * H * 0.02); };
    const read = regions.filter(r => !edge(r));
    if (read.length) { regions.length = 0; regions.push(...read); }
    const core = regions.reduce((o, r) => ({ x0: Math.min(o.x0, r.x0), y0: Math.min(o.y0, r.y0), x1: Math.max(o.x1, r.x1), y1: Math.max(o.y1, r.y1) }), { x0: W, y0: H, x1: 0, y1: 0 });
    const scale = r => ({ x0: r.x0 * unit, y0: r.y0 * unit, x1: r.x1 * unit, y1: r.y1 * unit });
    // White lines across a region (between its lines of text): where a screen may end.
    const gaps = r => {
      const x0 = Math.round(r.x0 / unit), x1 = Math.round(r.x1 / unit), y0 = Math.round(r.y0 / unit), y1 = Math.round(r.y1 / unit);
      const rs = rowSum(x0, x1, y0, y1), floor = Math.floor((x1 - x0) * 0.01), out = [];
      for (let i = 0; i < rs.length; i++) {
        if (rs[i] > floor) continue;
        let j = i; while (j + 1 < rs.length && rs[j + 1] <= floor) j++;
        out.push((y0 + (i + j + 1) / 2) * unit);
        i = j;
      }
      return out;
    };
    return { bbox: scale(regions.length ? core : page), sheet: scale(page), regions: regions.map(scale), gaps };
  }
  function pdfView(R) {
    const v = { ready: false, n: 1, count: 1, step: 0, steps: [], token: 0, pages: new Map(), mode: pref('pdf', 'auto'), z: 1, tx: 0, ty: 0 };
    const stage = R.stage, it = R.r.item;
    const wrap = el('div', 'rr-pdf', '<canvas class="rr-page"></canvas><div class="rr-hl"></div><div class="rr-textbox"></div><i class="rr-mask"></i><i class="rr-mask"></i><i class="rr-mask"></i><i class="rr-mask"></i>');
    const hl = wrap.querySelector('.rr-hl'), textBox = wrap.querySelector('.rr-textbox'), masks = [...wrap.querySelectorAll('.rr-mask')];
    let lib = null, chain = Promise.resolve();

    v.init = async () => {
      stage.prepend(wrap);
      lib = await loadPdf();
      v.loading = lib.getDocument({ url: K().fileUrl(it.id, 'paper.pdf'), disableAutoFetch: true, disableStream: true, rangeChunkSize: 262144, isEvalSupported: false, enableXfa: false,
        cMapUrl: PDF_ROOT + '/web/cmaps/', standardFontDataUrl: PDF_ROOT + '/web/standard_fonts/', wasmUrl: PDF_ROOT + '/web/wasm/', iccUrl: PDF_ROOT + '/web/iccs/' });
      v.doc = await v.loading.promise;
      v.count = v.doc.numPages;
      const p = it.place || {};
      await show(clamp(p.page || 1, 1, v.count), p.top != null ? [p.top, p.fraction || 0] : 0);
      v.ready = true;
    };
    v.dispose = () => { v.token++; try { v.task && v.task.cancel(); } catch {} try { v.loading && v.loading.destroy(); } catch {} };

    // A page, with what is on it (analyse): kept for the pages around the reader.
    async function pageInfo(n) {
      if (v.pages.has(n)) return v.pages.get(n);
      const promise = (async () => {
        const page = await v.doc.getPage(n), vp = page.getViewport({ scale: 1 });
        const AW = 640, s = AW / vp.width, AH = Math.round(vp.height * s);
        const c = el('canvas'); c.width = AW; c.height = AH;
        const ctx = c.getContext('2d', { willReadFrequently: true });
        await page.render({ canvas: c, canvasContext: ctx, viewport: page.getViewport({ scale: s }), background: '#ffffff' }).promise;
        const a = analyse(ctx.getImageData(0, 0, AW, AH).data, AW, AH, 1 / s);
        c.width = c.height = 0;
        return { page, w: vp.width, h: vp.height, ...a };
      })();
      v.pages.set(n, promise);
      if (v.pages.size > 8) for (const k of v.pages.keys()) { if (Math.abs(k - n) > 3) v.pages.delete(k); if (v.pages.size <= 8) break; }
      return promise;
    }
    // The pieces of a page for this screen, in reading order: each a box of
    // the page and the size it is shown at. A size is readable when print
    // comes out at three quarters of its size on paper or more (a css pixel is
    // about 1/160 inch on these devices). The whole page if that is readable;
    // else the full width, a screen's height at a time; else region by
    // region (a column at a time), each as wide as the screen.
    function stepsFor(a) {
      const SW = stage.clientWidth, SH = stage.clientHeight;
      // White around the print, as a sheet has: a share of the screen, never a sliver.
      const padX = Math.round(clamp(SW * 0.04, 16, 48)), top = Math.round(clamp(SH * 0.025, 16, 44)) + R.safe.top, bottom = Math.round(clamp(SH * 0.02, 12, 36)) + 34 + R.safe.bottom;
      const aw = SW - 2 * padX, ah = SH - top - bottom, b = a.bbox, readable = z => z * 72 / 160 >= 0.8;
      const piece = (r, z, y0, y1, middle) => ({ x0: r.x0, x1: r.x1, y0, y1, z, tx: padX + (aw - (r.x1 - r.x0) * z) / 2 - r.x0 * z, ty: top - y0 * z + (middle ? (ah - (y1 - y0) * z) / 2 : 0) });
      const zPage = Math.min(aw / (b.x1 - b.x0), ah / (b.y1 - b.y0)), zWide = aw / (b.x1 - b.x0);
      const mode = v.mode !== 'auto' ? v.mode : a.blank || readable(zPage) ? 'page' : readable(zWide) ? 'width' : 'column';
      v.modeNow = mode;
      if (mode === 'page' || !a.regions.length) return [piece(b, zPage, b.y0, b.y1, true)];
      const out = [];
      for (const r of mode === 'width' ? [b] : a.regions) {
        // As wide as the screen, but print never much larger than on paper.
        const z = mode === 'width' ? zWide : Math.max(zWide, Math.min(aw / (r.x1 - r.x0), 2.78));
        const win = ah / z, gaps = a.gaps(r);
        for (let y = r.y0; y < r.y1 - 0.5;) {
          const rest = r.y1 - y;
          // What is left nearly fits: shown whole, a little smaller, not one line on a screen of its own.
          if (rest <= win * 1.12) { out.push(piece(r, Math.min(z, ah / rest), y, r.y1, false)); break; }
          // Two even screens rather than a full one and a sliver.
          const reach = rest < win * 1.4 ? rest * 0.56 : win;
          // The screen ends on white between two lines, as low as one is.
          let cut = 0;
          for (const g of gaps) if (g > y + reach * 0.55 && g <= y + reach) cut = g;
          out.push(piece(r, z, y, cut || y + reach, false));
          y = cut || y + reach * 0.9;
        }
      }
      return out;
    }
    const move = job => (chain = chain.then(job, job));
    // pick: a step's number (negative: from the end), [top, left] of where the reader was
    // (shares of the page), or { x, y }: a point of the page the piece must hold.
    async function show(n, pick) {
      const token = ++v.token;
      const a = await pageInfo(n);
      if (token !== v.token) return;
      v.n = n; v.info = a; v.steps = stepsFor(a);
      if (pick && typeof pick === 'object' && !Array.isArray(pick)) {
        const i = v.steps.findIndex(s => pick.x >= s.x0 - 2 && pick.x <= s.x1 + 2 && pick.y >= s.y0 - 2 && pick.y < s.y1);
        pick = i >= 0 ? i : [pick.y / a.h, pick.x / a.w];
      }
      if (Array.isArray(pick)) {
        let best = 0, bd = Infinity;
        v.steps.forEach((s, i) => { const d = Math.abs(s.y0 / a.h - pick[0]) + Math.abs(s.x0 / a.w - pick[1]) * 0.5; if (d < bd - 1e-6) { bd = d; best = i; } });
        v.step = best;
      } else v.step = clamp(pick < 0 ? v.steps.length + pick : pick, 0, v.steps.length - 1);
      await render(token);
      // The next page is looked at while this one is read.
      if (n < v.count) setTimeout(() => { if (token === v.token) pageInfo(n + 1).catch(() => {}); }, 300);
    }
    async function render(token) {
      const s = v.steps[v.step], a = v.info, SW = stage.clientWidth, SH = stage.clientHeight, dpr = Math.min(3, devicePixelRatio || 1);
      const canvas = el('canvas', 'rr-page');
      canvas.width = Math.round(SW * dpr); canvas.height = Math.round(SH * dpr);
      try { v.task && v.task.cancel(); } catch {}
      v.task = a.page.render({ canvas, canvasContext: canvas.getContext('2d', { alpha: false }), viewport: a.page.getViewport({ scale: s.z * dpr, offsetX: s.tx * dpr, offsetY: s.ty * dpr }), background: '#ffffff' });
      try { await v.task.promise; } catch (e) { if (e && e.name === 'RenderingCancelledException') return; throw e; }
      if (token !== v.token) return;
      wrap.querySelector('.rr-page').replaceWith(canvas);
      v.z = s.z; v.tx = s.tx; v.ty = s.ty;
      // Only this piece shows: what is around it on the page is covered.
      const X0 = s.x0 * s.z + s.tx - 6, X1 = s.x1 * s.z + s.tx + 6, Y0 = s.y0 * s.z + s.ty - 4, Y1 = s.y1 * s.z + s.ty + 4;
      const boxes = [[0, 0, SW, Math.max(0, Y0)], [0, Y1, SW, Math.max(0, SH - Y1)], [0, Y0, Math.max(0, X0), Y1 - Y0], [X1, Y0, Math.max(0, SW - X1), Y1 - Y0]];
      masks.forEach((m, i) => { const [x, y, w, h] = boxes[i]; m.style.cssText = `left:${x}px;top:${y}px;width:${w}px;height:${h}px`; });
      textBox.replaceChildren(); v.textEl = null; v.spans = null;
      v.paintMarks();
      if (v.ready) shown();
      text(token, a, s).catch(() => {});
    }
    // The page's words, laid over its picture: what a finger selects and the highlighter finds.
    async function text(token, a, s) {
      a.words ||= await a.page.getTextContent();
      if (token !== v.token) return;
      const div = el('div', 'textLayer rr-text');
      div.style.setProperty('--total-scale-factor', String(s.z));
      div.style.setProperty('--scale-round-x', '1px'); div.style.setProperty('--scale-round-y', '1px');
      div.style.left = s.tx + 'px'; div.style.top = s.ty + 'px';
      await new lib.TextLayer({ textContentSource: a.words, container: div, viewport: a.page.getViewport({ scale: s.z }) }).render();
      if (token !== v.token) return;
      textBox.replaceChildren(div);
      v.textEl = div; v.spans = null;
    }
    v.layout = () => move(() => { const s = v.steps[v.step], a = v.info; return show(v.n, s && a ? [s.y0 / a.h, s.x0 / a.w] : 0); });
    v.next = () => {
      if (v.step >= v.steps.length - 1 && v.n >= v.count) return false;
      move(() => (v.step < v.steps.length - 1 ? (v.step++, render(++v.token)) : v.n < v.count ? show(v.n + 1, 0) : null));
      return true;
    };
    v.prev = () => {
      if (v.step <= 0 && v.n <= 1) return false;
      move(() => (v.step > 0 ? (v.step--, render(++v.token)) : v.n > 1 ? show(v.n - 1, -1) : null));
      return true;
    };
    v.go = i => { const n = clamp(i + 1, 1, v.count); if (n === v.n && v.step === 0) return false; move(() => show(n, 0)); return true; };
    v.position = () => [v.n - 1, v.count];
    v.label = () => `p. ${v.n} / ${v.count}` + (v.steps.length > 1 ? ` · ${v.step + 1}/${v.steps.length}` : '');
    v.place = () => { const s = v.steps[v.step], a = v.info; return { page: v.n, pages: v.count, top: s && a ? s.y0 / a.h : 0, fraction: s && a ? Math.round(s.x0 / a.w * 1000) / 1000 : 0 }; };
    v.penWidth = tool => (tool === 'hl' ? 9 : 1.1) * v.z;
    v.anchor = (pts, tool) => {
      const out = [];
      for (let i = 0; i < pts.length; i += 3) out.push((pts[i] - v.tx) / v.z, (pts[i + 1] - v.ty) / v.z, pts[i + 2]);
      return { page: v.n, pts: out, w: tool === 'hl' ? 9 : 1.1 };
    };
    v.groupOf = () => ({});
    v.strokes = () => R.ink.filter(s => s.page === v.n).map(s => {
      const pts = new Array(s.pts.length);
      for (let i = 0; i < s.pts.length; i += 3) { pts[i] = s.pts[i] * v.z + v.tx; pts[i + 1] = s.pts[i + 1] * v.z + v.ty; pts[i + 2] = s.pts[i + 2]; }
      return { s, pts, w: s.w * v.z };
    });
    const list = () => ((R.r.marks.pdf && R.r.marks.pdf.list) || []).filter(m => m.page === v.n && m.rects);
    v.paintMarks = () => {
      hl.innerHTML = list().map(m => m.rects.map(([x0, y0, x1, y1]) => `<i class="rl-c-${m.color || 'yellow'}${m.note ? ' rr-noted' : ''}" data-id="${m.id}" style="left:${x0 * v.z + v.tx}px;top:${y0 * v.z + v.ty}px;width:${(x1 - x0) * v.z}px;height:${(y1 - y0) * v.z}px"></i>`).join('')).join('');
    };
    v.markEl = id => hl.querySelector(`[data-id="${id}"]`);
    v.markAt = (x, y) => {
      const px = (x - v.tx) / v.z, py = (y - v.ty) / v.z;
      const m = list().find(m => m.rects.some(([x0, y0, x1, y1]) => px >= x0 - 2 && px <= x1 + 2 && py >= y0 - 2 && py <= y1 + 2));
      return m ? { mark: m, el: v.markEl(m.id) } : null;
    };
    // The words in a range of the page's text, as a highlight: one box a line, in the page's units.
    v.markRange = async range => {
      const sr = stage.getBoundingClientRect();
      const raw = [...range.getClientRects()].filter(r => r.width > 0.5 && r.height > 2 && r.height < 200).map(r => ({ x0: r.left - sr.left, y0: r.top - sr.top, x1: r.right - sr.left, y1: r.bottom - sr.top }))
        .sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
      const lines = [];
      for (const r of raw) {
        const l = lines.find(l => Math.min(l.y1, r.y1) - Math.max(l.y0, r.y0) > 0.5 * Math.min(l.y1 - l.y0, r.y1 - r.y0) && r.x0 - l.x1 < 2.5 * (r.y1 - r.y0) && l.x0 - r.x1 < 2.5 * (r.y1 - r.y0));
        if (l) { l.x0 = Math.min(l.x0, r.x0); l.x1 = Math.max(l.x1, r.x1); l.y0 = Math.min(l.y0, r.y0); l.y1 = Math.max(l.y1, r.y1); } else lines.push({ ...r });
      }
      const text = rangeText(range);
      if (!lines.length || !text) return null;
      const rects = lines.map(l => [(l.x0 - v.tx) / v.z, (l.y0 - v.ty) / v.z, (l.x1 - v.tx) / v.z, (l.y1 - v.ty) / v.z]);
      try {
        const out = await K().post('/api/reading/mark', { id: R.id, op: { pdfAdd: { page: v.n, kind: 'highlight', text, rects, color: 'yellow' } } });
        R.r.marks = out.marks; marksChanged();
        return out.mark;
      } catch (e) { K().errToast('Not saved: ' + e.message); return null; }
    };
    // The character of the page's text nearest a point: [its text node, its place in it].
    function caret(x, y) {
      if (!v.textEl) return null;
      const sr = stage.getBoundingClientRect(), cx = x + sr.left, cy = y + sr.top;
      v.spans ||= [...v.textEl.querySelectorAll('span')].filter(s => s.firstChild && s.firstChild.nodeType === 3 && s.textContent.trim()).map(s => ({ s, r: s.getBoundingClientRect() }));
      let best = null, bd = Infinity;
      for (const c of v.spans) {
        const dx = cx < c.r.left ? c.r.left - cx : cx > c.r.right ? cx - c.r.right : 0, dy = cy < c.r.top ? c.r.top - cy : cy > c.r.bottom ? cy - c.r.bottom : 0;
        const d = dx + dy * 4;
        if (d < bd) { bd = d; best = c; }
      }
      if (!best || bd > 60) return null;
      const node = best.s.firstChild, len = node.data.length, range = document.createRange();
      let a = 0, b = len;
      while (a < b) { const m = (a + b) >> 1; range.setStart(node, 0); range.setEnd(node, m + 1); if (range.getBoundingClientRect().right >= cx) b = m; else a = m + 1; }
      return [node, a];
    }
    v.highlightFromStroke = async pts => {
      const n = pts.length, a = caret(pts[0], pts[1]), b = caret(pts[n - 3], pts[n - 2]);
      if (!a || !b) return null;
      const range = document.createRange();
      range.setStart(a[0], a[1]); range.setEnd(b[0], b[1]);
      if (range.collapsed) { range.setStart(b[0], b[1]); range.setEnd(a[0], a[1]); }
      // Whole words: the ends go out to the nearest space.
      let [sn, so] = [range.startContainer, range.startOffset], [en, eo] = [range.endContainer, range.endOffset];
      while (so > 0 && /\S/.test(sn.data[so - 1])) so--;
      while (eo < en.data.length && /\S/.test(en.data[eo])) eo++;
      range.setStart(sn, so); range.setEnd(en, eo);
      if (String(range).trim().length < 2) return null;
      const mark = await v.markRange(range);
      return mark ? mark.id : null;
    };
    v.goMark = m => { move(() => show(m.page, m.rects && m.rects[0] ? { x: m.rects[0][0] + 1, y: m.rects[0][1] + 1 } : 0)); return true; };
    v.goStep = i => move(() => { v.step = clamp(i, 0, v.steps.length - 1); return render(++v.token); });
    v.progress = () => (v.n - 1 + (v.step + 1) / Math.max(1, v.steps.length)) / v.count;
    v.mark = () => ({ n: v.n, step: v.step, label: 'p. ' + v.n });
    v.restore = pos => move(() => show(pos.n, pos.step));
    // A page, small: for the overview and for "where am I on this page".
    const small = new Map();
    v.thumb = (n, w) => {
      const key = n + ':' + Math.round(w);
      if (!small.has(key)) {
        small.set(key, (async () => {
          const page = await v.doc.getPage(n), vp = page.getViewport({ scale: 1 }), k = w / vp.width;
          const c = el('canvas'); c.width = Math.round(w); c.height = Math.round(vp.height * k);
          await page.render({ canvas: c, canvasContext: c.getContext('2d'), viewport: page.getViewport({ scale: k }), background: '#ffffff' }).promise;
          return { c, s: k };
        })());
        if (small.size > 80) small.delete(small.keys().next().value);
      }
      return small.get(key);
    };
    // The paper's own contents (its bookmarks), each with its page and the point it leads to.
    v.outline = async () => {
      if (v.toc) return v.toc;
      const out = [];
      const walk = async (items, depth) => {
        for (const it of items || []) {
          if (out.length >= 400) return;
          try {
            let d = it.dest;
            if (typeof d === 'string') d = await v.doc.getDestination(d);
            if (Array.isArray(d) && d[0] != null) {
              const n = (typeof d[0] === 'object' ? await v.doc.getPageIndex(d[0]) : Number(d[0])) + 1, kind = d[1] && d[1].name;
              out.push({ title: String(it.title || '').replace(/\s+/g, ' ').trim().slice(0, 200), depth, n,
                left: kind === 'XYZ' && typeof d[2] === 'number' ? d[2] : null, up: kind === 'XYZ' && typeof d[3] === 'number' ? d[3] : /^FitB?H$/.test(kind || '') && typeof d[2] === 'number' ? d[2] : null });
            }
          } catch {}
          if (depth < 2) await walk(it.items, depth + 1);
        }
      };
      await walk(await v.doc.getOutline().catch(() => null), 0);
      return (v.toc = out.filter(t => t.title && t.n >= 1 && t.n <= v.count));
    };
    v.goOutline = t => { move(async () => {
      const a = await pageInfo(t.n);
      // A bookmark's point counts from the bottom of the sheet, as a PDF does.
      const at = t.up != null ? a.page.getViewport({ scale: 1 }).convertToViewportPoint(t.left != null ? t.left : 0, t.up) : null;
      return show(t.n, at ? { x: Math.max(at[0], a.bbox.x0) + 4, y: Math.max(at[1], a.bbox.y0) + 6 } : 0);
    }); return true; };
    v.settings = anchor => {
      const modes = [['auto', 'Best for this screen', 'the whole page if it can be read, else the width, else a column at a time'], ['page', 'Whole page', ''], ['width', 'Full width', 'a screen’s height at a time'], ['column', 'Column by column', 'in the order it is read']];
      const paint = () => `<div class="rl-pop-title">How the paper is shown here</div><div class="rl-menu">${modes.map(([k, l, d]) => `<button type="button" role="menuitemradio" aria-checked="${v.mode === k}" data-mode="${k}">${v.mode === k ? '● ' : '○ '}${l}${d ? ` <span class="rl-dim">· ${d}</span>` : ''}</button>`).join('')}</div>`;
      const pop = K().openPopover(anchor, paint(), 'rr-pop-type');
      pop.onclick = e => { const b = e.target.closest('[data-mode]'); if (!b) return; v.mode = b.dataset.mode; setPref('pdf', v.mode); v.layout(); pop.innerHTML = paint(); };
    };
    return v;
  }

  // ---- another device marked it ---------------------------------------------------
  let changedTimer = 0;
  function changed(ev) {
    if (!R || (ev && ev.id && ev.id !== R.id)) return;
    clearTimeout(changedTimer);
    changedTimer = setTimeout(async () => {
      const me = R;
      if (!me) return;
      if (me.draw || me.flushing || me.q.add.length || me.q.remove.length || document.querySelector('.rl-pop-mark')) return changed(ev);
      try {
        const d = await K().api('/api/reading/item?' + K().q({ id: me.id }));
        if (R !== me || me.draw || me.q.add.length || me.q.remove.length) return;
        const sig = x => JSON.stringify(x);
        const marksMoved = sig(d.marks) !== sig(me.r.marks), inkMoved = sig((d.ink || []).map(s => s.id)) !== sig(me.ink.map(s => s.id));
        me.r.item = d.item;
        if (marksMoved && !String(getSelection()).trim()) { me.r.marks = d.marks; marksChanged(); }
        if (inkMoved) { me.ink = d.ink || []; paintInk(); }
        paintFoot();
      } catch {}
    }, 500);
  }

  window.ReadingReader = {
    open, close, changed, isOpen: () => !!R,
    /** The app's Back: a menu closes, else the reader does. */
    back() { if (!R) return false; if (document.querySelector('.rl-pop')) K().closePopover(); else if (R.over) closeOverview(); else close(); return true; },
    /** The app's volume keys. */
    key(which) { if (!R) return false; turn(which === 'prev' ? -1 : 1); return true; },
    get current() { return R; }, analyse,
  };
})();
